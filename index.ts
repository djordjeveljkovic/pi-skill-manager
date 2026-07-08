/**
 * Skill Manager Extension
 *
 * Centralizes discovery and lifecycle of all skills stored in
 * `~/.pi/agent/skills-library/`. By default, NO library skills are auto-enabled.
 * The extension uses the `resources_discover` event to expose only the
 * currently-enabled subset to pi's runtime.
 *
 * Slash commands:
 *   /skills                       List enabled skills (compact)
 *   /skills:list                  Custom TUI: browse + toggle + filter (styled)
 *   /skills:manage                Interactive toggle UI
 *   /skills:enable <name>         Enable a skill by directory name
 *   /skills:disable <name>        Disable a skill by directory name
 *   /skills:reset                 Disable all library skills
 *   /skills:enable-all            Enable every skill in the library
 *   /skills:status                Show counts (enabled/disabled/total)
 *
 * State: ~/.pi/agent/skill-state.json
 *   { enabled: ["playwright", "docmd", ...], disabled: [...] }
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ListPicker, type ListPickerItem, type ListPickerResult } from "pi-list-picker";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const AGENT_DIR = process.env.PI_AGENT_DIR || join(process.env.HOME || "", ".pi", "agent");
const LIBRARY_DIR = join(AGENT_DIR, "skills-library");
const STATE_FILE = join(AGENT_DIR, "skill-state.json");

// Defaults: a curated starter set so the user has working skills on day 1
const DEFAULT_ENABLED = [
	"playwright",
	"docmd",
	"find-skills",
	"ui-ux-pro-max",
	"axi",
	"toon-format",
];

interface SkillState {
	enabled: string[];
	disabled: string[];
	lastModified?: string;
}

interface SkillInfo {
	id: string; // Stable: directory basename (e.g. "playwright")
	name: string; // Display: frontmatter name (e.g. "playwright-best-practices")
	description: string;
	path: string;
	source: string; // 'library' | 'built-in'
}

function ensureDirs(): void {
	for (const dir of [AGENT_DIR, LIBRARY_DIR]) {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	}
}

function loadState(): SkillState {
	if (!existsSync(STATE_FILE)) {
		return { enabled: [...DEFAULT_ENABLED], disabled: [] };
	}
	try {
		const raw = readFileSync(STATE_FILE, "utf-8");
		const parsed = JSON.parse(raw) as Partial<SkillState>;
		const enabled = Array.isArray(parsed.enabled) ? parsed.enabled : [...DEFAULT_ENABLED];
		const disabled = Array.isArray(parsed.disabled) ? parsed.disabled : [];
		return { enabled, disabled };
	} catch {
		return { enabled: [...DEFAULT_ENABLED], disabled: [] };
	}
}

function saveState(state: SkillState): void {
	state.lastModified = new Date().toISOString();
	writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
}

function parseFrontmatter(content: string): { name?: string; description?: string } {
	const match = content.match(/^---\n([\s\S]*?)\n---/);
	if (!match) {
		// No frontmatter - fall back to first H1 title and first paragraph
		const h1 = content.match(/^#\s+(.+)$/m);
		const firstPara = content.match(/\n\n(.+?)(?:\n|$)/);
		return {
			name: h1 ? h1[1]!.trim() : undefined,
			description: firstPara ? firstPara[1]!.trim().slice(0, 200) : "No description available",
		};
	}
	const fm = match[1]!;
	const nameMatch = fm.match(/^name:\s*(.+)$/m);
	const description = extractDescription(fm);
	return {
		name: nameMatch ? nameMatch[1]!.trim().replace(/^["']|["']$/g, "") : undefined,
		description: description || "No description available",
	};
}

/**
 * Extracts the description field from frontmatter, handling YAML folded scalars
 * (`>`, `>-`, `>+`, `|`, `|-`, `|+`) that span multiple lines.
 *
 * Example:
 *   description: >-
 *     Line one of the
 *     folded scalar description.
 *     Third line.
 *
 * Returns: "Line one of the folded scalar description. Third line."
 */
function extractDescription(fm: string): string | undefined {
	// Match the description header line, optionally with a folded-scalar marker
	const headerMatch = fm.match(/^description:\s*(.*)$/m);
	if (!headerMatch) return undefined;

	const header = headerMatch[1] ?? "";
	const foldedMarker = header.match(/^([>|][-+]?)\s*(.*)$/);

	if (!foldedMarker) {
		// Simple single-line description: strip optional quotes
		return stripQuotes(header.trim());
	}

	// Folded scalar: read indented continuation lines and join
	const lines = fm.split("\n");
	const headerIdx = lines.findIndex((l) => /^description:\s*/.test(l));
	if (headerIdx < 0) return undefined;

	const inline = (foldedMarker[2] ?? "").trim();
	const parts: string[] = [];
	if (inline) parts.push(inline);

	for (let i = headerIdx + 1; i < lines.length; i++) {
		const line = lines[i] ?? "";
		// Continuation lines start with whitespace and aren't a new top-level key
		if (line.startsWith(" ") || line.startsWith("\t")) {
			parts.push(line.trim());
			continue;
		}
		// Empty line - terminate (folded scalars fold one blank to space)
		if (line.trim() === "") {
			parts.push("");
			continue;
		}
		// New top-level key (no leading whitespace) - stop
		break;
	}

	// Join and collapse whitespace: folded scalars turn newlines into spaces
	let joined = parts.join(" ").replace(/\s+/g, " ").trim();
	return stripQuotes(joined);
}

function stripQuotes(s: string): string {
	if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
		return s.slice(1, -1);
	}
	return s;
}

export function discoverLibrarySkills(): SkillInfo[] {
	if (!existsSync(LIBRARY_DIR)) return [];
	const skills: SkillInfo[] = [];

	const walk = (dir: string, prefix: string = "") => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}

		for (const entry of entries) {
			const full = join(dir, entry);
			let st;
			try { st = statSync(full); } catch { continue; }
			if (!st.isDirectory()) continue;

			const skillMd = join(full, "SKILL.md");
			if (existsSync(skillMd)) {
				const skillId = prefix ? `${prefix}/${entry}` : entry;
				let name = skillId;
				let description = "";
				try {
					const content = readFileSync(skillMd, "utf-8");
					const fm = parseFrontmatter(content);
					if (fm.name) name = fm.name;
					if (fm.description) description = fm.description;
				} catch { /* ignore */ }

				skills.push({
					id: skillId,
					name,
					description: description.slice(0, 200),
					path: full,
					source: "library",
				});
			} else {
				// Recurse for nested SKILL.md (one level deeper is enough)
				walk(full, prefix ? `${prefix}/${entry}` : entry);
			}
		}
	};

	walk(LIBRARY_DIR);
	return skills;
}

function getEnabledSkillPaths(state: SkillState): string[] {
	const all = discoverLibrarySkills();
	const enabledSet = new Set(state.enabled);
	const paths: string[] = [];
	const seenDirs = new Set<string>();
	for (const s of all) {
		if (!enabledSet.has(s.id)) continue;
		// Avoid duplicates if both folder name and frontmatter name collide
		const dirKey = resolve(s.path);
		if (seenDirs.has(dirKey)) continue;
		seenDirs.add(dirKey);
		paths.push(s.path);
	}
	return paths;
}

function findSkill(state: SkillState, query: string): SkillInfo | undefined {
	const all = discoverLibrarySkills();
	// Match by id (folder basename), frontmatter name, or path basename
	return all.find(
		(s) => s.id === query || s.name === query || basename(s.path) === query,
	);
}

function toggleSkill(state: SkillState, query: string, enable: boolean): { ok: boolean; reason?: string } {
	const skill = findSkill(state, query);
	if (!skill) return { ok: false, reason: `Skill not found: ${query}. Use /skills:list to see available skills.` };

	if (enable) {
		if (!state.enabled.includes(skill.id)) state.enabled.push(skill.id);
		state.disabled = state.disabled.filter((d) => d !== skill.id && d !== query);
	} else {
		state.enabled = state.enabled.filter((e) => e !== skill.id && e !== query);
		if (!state.disabled.includes(skill.id)) state.disabled.push(skill.id);
	}
	return { ok: true };
}

function formatSkillLine(s: SkillInfo, enabled: boolean): string {
	const status = enabled ? "[x]" : "[ ]";
	const desc = s.description ? ` - ${s.description.slice(0, 100)}` : "";
	const nameField = s.name !== s.id ? `${s.name} (${s.id})` : s.name;
	return `${status} ${nameField}${desc}${desc.length === 100 ? "..." : ""}`;
}

function pickSkillInteractive(skills: SkillInfo[], title: string): Promise<SkillInfo | undefined> {
	// We can't do multi-select; we expose a flat list and rely on follow-up commands.
	// For richer UX, the agent is the orchestrator and reads the state directly.
	return Promise.resolve(undefined);
}

export default function skillManagerExtension(pi: ExtensionAPI) {
	ensureDirs();

	// Persist enabled skill paths to the runtime via resources_discover
	pi.on("resources_discover", (_event, _ctx) => {
		const state = loadState();
		const paths = getEnabledSkillPaths(state);
		return { skillPaths: paths };
	});

	// Re-emit discovery on reload
	pi.on("session_start", (event, ctx) => {
		if (event.reason === "startup" || event.reason === "reload") {
			const state = loadState();
			const total = discoverLibrarySkills().length;
			if (ctx.hasUI && event.reason === "startup" && total > 0) {
				ctx.ui.setStatus(
					"skills",
					`${state.enabled.length}/${total} skills enabled`,
				);
			}
		}
	});

	// --- /skills (compact enabled list) ---
	pi.registerCommand("skills", {
		description: "List enabled skills (compact)",
		handler: async (_args, ctx) => {
			const state = loadState();
			const all = discoverLibrarySkills();
			const enabledSet = new Set(state.enabled);
			const enabled = all.filter((s) => enabledSet.has(s.id));
			const total = all.length;

			if (ctx.hasUI) {
				ctx.ui.setStatus("skills", `${enabled.length}/${total} skills enabled`);
			}

			if (total === 0) {
				ctx.ui.notify(`Skill library empty: ${LIBRARY_DIR}`, "warning");
				return;
			}

			const header = `Skills enabled: ${enabled.length}/${total}\n`;
			const body = enabled.length === 0
				? "(none - use /skills:enable <name> or /skills:enable-all)"
				: enabled.map((s) => `  - ${s.id}: ${s.description.slice(0, 80)}`).join("\n");
			ctx.ui.notify(header + body, "info");
		},
	});

	// Custom TUI: /skills:list
	pi.registerCommand("skills:list", {
		description: "Styled TUI: browse, toggle, filter, and search library skills",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				// Fallback for non-interactive mode
				const state = loadState();
				const all = discoverLibrarySkills();
				const enabledSet = new Set(state.enabled);
				const lines = all.map((s) => formatSkillLine(s, enabledSet.has(s.id)));
				ctx.ui.notify(
					`Skills (${state.enabled.length}/${all.length} enabled):\n` +
						lines.join("\n"),
					"info",
				);
				return;
			}

			const all = discoverLibrarySkills();
			if (all.length === 0) {
				ctx.ui.notify(`Skill library empty: ${LIBRARY_DIR}`, "warning");
				return;
			}

			let stateChanged = false;
			let savedSelectedId = "";

			// Outer loop: re-open after Enter (details notification). Toggles happen in-place.
			while (true) {
				const result = await ctx.ui.custom<ListPickerResult | null>(
					(tui, theme, _kb, done) => {
						const buildItems = (): ListPickerItem[] => {
							const state = loadState();
							const enabledSet = new Set(state.enabled);
							return all.map((s) => ({
								id: s.id,
								label: s.name,
								description: s.description,
								checked: enabledSet.has(s.id),
							}));
						};

						const items = buildItems();
						const initialId = savedSelectedId || items[0]?.id || "";
						const enabledCount = items.filter((i) => i.checked).length;

						const picker = new ListPicker({
							title: "Library Skills",
							subtitle: `${enabledCount} / ${items.length} enabled`,
							items,
							mode: "browse",
							actions: [
								{ key: "e", label: "enable" },
								{ key: "d", label: "disable" },
							],
							initialSelectedId: initialId,
							theme,
							onToggle: (id, checked) => {
								const cur = loadState();
								toggleSkill(cur, id, checked);
								saveState(cur);
								stateChanged = true;
								// Rebuild items so checkbox state reflects new value
								const newItems = buildItems();
								picker.updateItems(newItems);
							},
							refresh: () => tui.requestRender(),
							done: (r) => {
								savedSelectedId = picker.getSelectedId();
								done(r);
							},
						});
						return picker;
					},
					{
						overlay: true,
						overlayOptions: {
							anchor: "center",
							width: "min(96, 95%)",
							maxHeight: "85%",
						},
					},
				);

				if (!result || result.kind === "close") break;

				if (result.kind === "view") {
					const skill = all.find((s) => s.id === result.id);
					if (skill) {
						ctx.ui.notify(
							`${skill.name} (id: ${skill.id})\n${skill.description.slice(0, 200)}\nPath: ${skill.path}`,
							"info",
						);
					}
					continue;
				}

				if (result.kind === "action") {
					const cur = loadState();
					const want = result.action === "enable";
					toggleSkill(cur, result.id, want);
					saveState(cur);
					stateChanged = true;
					continue;
				}

				if (result.kind === "toggle") {
					// onToggle already handled persistence; just continue
					continue;
				}
			}

			// After the selector closes, refresh the status bar and reload if state changed
			const finalState = loadState();
			if (ctx.hasUI) {
				ctx.ui.setStatus("skills", `${finalState.enabled.length}/${all.length} skills enabled`);
			}
			if (stateChanged) {
				ctx.ui.notify("Skill state changed - reloading to apply", "info");
				await ctx.reload();
			}
		},
	});

	// --- /skills:manage - interactive toggle UI ---
	pi.registerCommand("skills:manage", {
		description: "Interactive skill manager: enable/disable library skills",
		handler: async (_args, ctx) => {
			const all = discoverLibrarySkills();
			if (all.length === 0) {
				ctx.ui.notify(`Skill library empty: ${LIBRARY_DIR}`, "warning");
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Run /skills:manage in interactive mode", "info");
				return;
			}

			let stateChanged = false;

			while (true) {
				const state = loadState();
				const enabledCount = state.enabled.length;

				// Build menu items
				const menuItems: ListPickerItem[] = [
					{
						id: "view",
						label: "View all skills",
						description: "Browse the library with toggle, enable, disable, filter",
						hint: `${enabledCount}/${all.length} on`,
					},
					{
						id: "enable",
						label: "Enable a skill",
						description: "Pick one to enable from the disabled list",
						hint: `${all.length - enabledCount} off`,
					},
					{
						id: "disable",
						label: "Disable a skill",
						description: "Pick one to disable from the enabled list",
						hint: `${enabledCount} on`,
					},
					{
						id: "enable-all",
						label: "Enable ALL library skills",
						description: "Loads every skill into the system prompt (heavy)",
					},
					{
						id: "disable-all",
						label: "Disable ALL skills",
						description: "Clears the enabled list",
					},
					{
						id: "reset",
						label: "Reset to defaults",
						description: `Restore the ${DEFAULT_ENABLED.length} starter skills`,
					},
				];

				const menuResult = await ctx.ui.custom<ListPickerResult | null>(
					(tui, theme, _kb, done) => new ListPicker({
						title: "Skill Manager",
						subtitle: `${enabledCount} / ${all.length} enabled`,
						items: menuItems,
						mode: "single",
						theme,
						refresh: () => tui.requestRender(),
						done,
					}),
					{
						overlay: true,
						overlayOptions: { anchor: "center", width: "min(90, 95%)", maxHeight: "85%" },
					},
				);

				if (!menuResult || menuResult.kind === "close") break;
				if (menuResult.kind !== "select") continue;
				const choice = menuResult.id;

				if (choice === "view") {
					// Open the same styled list as /skills:list, then return to menu
					const listResult = await openSkillListPicker(ctx, all);
					if (listResult) stateChanged = true;
					continue;
				}

				if (choice === "enable" || choice === "disable") {
					const wantEnable = choice === "enable";
					const candidates = wantEnable
						? all.filter((s) => !state.enabled.includes(s.id))
						: all.filter((s) => state.enabled.includes(s.id));
					if (candidates.length === 0) {
						ctx.ui.notify(
							wantEnable ? "All skills are already enabled" : "No skills are currently enabled",
							"info",
						);
						continue;
					}
					const pickerItems: ListPickerItem[] = candidates.map((s) => ({
						id: s.id,
						label: s.name,
						description: s.description,
					}));
					const pickResult = await ctx.ui.custom<ListPickerResult | null>(
						(tui, theme, _kb, done) => new ListPicker({
							title: wantEnable ? "Enable a skill" : "Disable a skill",
							items: pickerItems,
							mode: "single",
							theme,
							refresh: () => tui.requestRender(),
							done,
						}),
						{
							overlay: true,
							overlayOptions: { anchor: "center", width: "min(90, 95%)", maxHeight: "85%" },
						},
					);
					if (pickResult?.kind === "select") {
						const cur = loadState();
						toggleSkill(cur, pickResult.id, wantEnable);
						saveState(cur);
						stateChanged = true;
						ctx.ui.notify(`${wantEnable ? "Enabled" : "Disabled"}: ${pickResult.id}`, "info");
					}
					continue;
				}

				if (choice === "enable-all" || choice === "disable-all" || choice === "reset") {
					const labels: Record<string, [string, string, () => void]> = {
						"enable-all": [
							"Enable ALL",
							`Enable all ${all.length} library skills? Many will load into the system prompt.`,
							() => {
								const cur = loadState();
								cur.enabled = all.map((s) => s.id);
								cur.disabled = [];
								saveState(cur);
							},
						],
						"disable-all": [
							"Disable ALL",
							`Disable all ${enabledCount} currently enabled skills?`,
							() => {
								const cur = loadState();
								cur.disabled = [...cur.disabled, ...cur.enabled];
								cur.enabled = [];
								saveState(cur);
							},
						],
						"reset": [
							"Reset",
							`Reset to default enabled set (${DEFAULT_ENABLED.length} skills)?`,
							() => {
								const cur = loadState();
								cur.enabled = [...DEFAULT_ENABLED];
								cur.disabled = all.filter((s) => !DEFAULT_ENABLED.includes(s.id)).map((s) => s.id);
								saveState(cur);
							},
						],
					};
					const [title, msg, apply] = labels[choice]!;
					const ok = await ctx.ui.confirm(title, msg);
					if (ok) {
						apply();
						stateChanged = true;
						ctx.ui.notify(`${title}: applied`, "info");
					}
					continue;
				}
			}

			const finalState = loadState();
			if (ctx.hasUI) {
				ctx.ui.setStatus("skills", `${finalState.enabled.length}/${all.length} skills enabled`);
			}
			if (stateChanged) {
				ctx.ui.notify("Skill state changed - reloading to apply", "info");
				await ctx.reload();
			}
		},
	});

	// Helper: open the styled skill list picker (used by /skills:list and /skills:manage -> "view")
	async function openSkillListPicker(
		ctx: { ui: { custom: <T,>(...args: unknown[]) => Promise<T>; hasUI: boolean; notify: (msg: string, kind: string) => void } },
		all: ReturnType<typeof discoverLibrarySkills>,
	): Promise<boolean> {
		let stateChanged = false;
		let savedSelectedId = "";

		while (true) {
			const result = await ctx.ui.custom<ListPickerResult | null>(
				(tui: { requestRender: () => void }, theme: unknown, _kb: unknown, done: (r: ListPickerResult) => void) => {
					const state = loadState();
					const enabledSet = new Set(state.enabled);
					const items: ListPickerItem[] = all.map((s) => ({
						id: s.id,
						label: s.name,
						description: s.description,
						checked: enabledSet.has(s.id),
					}));
					const picker = new ListPicker({
						title: "Library Skills",
						subtitle: `${items.filter((i) => i.checked).length} / ${items.length} enabled`,
						items,
						mode: "browse",
						actions: [
							{ key: "e", label: "enable" },
							{ key: "d", label: "disable" },
						],
						initialSelectedId: savedSelectedId || items[0]?.id,
						theme: theme as never,
						onToggle: (id, checked) => {
							const cur = loadState();
							toggleSkill(cur, id, checked);
							saveState(cur);
							stateChanged = true;
							const newItems = buildItems();
							picker.updateItems(newItems);
						},
						refresh: () => tui.requestRender(),
						done: (r) => {
							savedSelectedId = picker.getSelectedId();
							done(r);
						},
					});
					function buildItems(): ListPickerItem[] {
						const s = loadState();
						const set = new Set(s.enabled);
						return all.map((sk) => ({
							id: sk.id,
							label: sk.name,
							description: sk.description,
							checked: set.has(sk.id),
						}));
					}
					return picker;
				},
				{
					overlay: true,
					overlayOptions: { anchor: "center", width: "min(96, 95%)", maxHeight: "85%" },
				},
			);

			if (!result || result.kind === "close") break;
			if (result.kind === "view") {
				const skill = all.find((s) => s.id === result.id);
				if (skill) {
					ctx.ui.notify(
						`${skill.name} (id: ${skill.id})\n${skill.description.slice(0, 200)}\nPath: ${skill.path}`,
						"info",
					);
				}
				continue;
			}
			if (result.kind === "action") {
				const cur = loadState();
				toggleSkill(cur, result.id, result.action === "enable");
				saveState(cur);
				stateChanged = true;
				continue;
			}
			if (result.kind === "toggle") continue;
		}
		return stateChanged;
	}

	// --- /skills:enable <name> ---
	pi.registerCommand("skills:enable", {
		description: "Enable a library skill by name: /skills:enable playwright",
		handler: async (args, ctx) => {
			const name = args.trim();
			if (!name) {
				ctx.ui.notify("Usage: /skills:enable <skill-name>", "warning");
				return;
			}
			const state = loadState();
			const r = toggleSkill(state, name, true);
			if (r.ok) {
				saveState(state);
				ctx.ui.notify(`Enabled: ${name} - reloading to apply`, "info");
				await ctx.reload();
			} else {
				ctx.ui.notify(r.reason || "Failed", "warning");
			}
		},
	});

	// --- /skills:disable <name> ---
	pi.registerCommand("skills:disable", {
		description: "Disable a library skill by name: /skills:disable playwright",
		handler: async (args, ctx) => {
			const name = args.trim();
			if (!name) {
				ctx.ui.notify("Usage: /skills:disable <skill-name>", "warning");
				return;
			}
			const state = loadState();
			const r = toggleSkill(state, name, false);
			if (r.ok) {
				saveState(state);
				ctx.ui.notify(`Disabled: ${name} - reloading to apply`, "info");
				await ctx.reload();
			} else {
				ctx.ui.notify(r.reason || "Failed", "warning");
			}
		},
	});

	// --- /skills:reset ---
	pi.registerCommand("skills:reset", {
		description: "Reset to default enabled skill set",
		handler: async (_args, ctx) => {
			const all = discoverLibrarySkills();
			const state: SkillState = {
				enabled: [...DEFAULT_ENABLED],
				disabled: all.filter((s) => !DEFAULT_ENABLED.includes(s.id)).map((s) => s.id),
			};
			saveState(state);
			ctx.ui.notify(`Reset to ${DEFAULT_ENABLED.length} default skills`, "info");
			await ctx.reload();
		},
	});

	// --- /skills:enable-all ---
	pi.registerCommand("skills:enable-all", {
		description: "Enable every library skill (warning: many skills loaded)",
		handler: async (_args, ctx) => {
			const all = discoverLibrarySkills();
			if (all.length === 0) {
				ctx.ui.notify(`Skill library empty: ${LIBRARY_DIR}`, "warning");
				return;
			}
			const ok = await ctx.ui.confirm(
				"Enable ALL skills",
				`This will load ${all.length} skills into the system prompt. Continue?`,
			);
			if (!ok) return;
			const state = loadState();
			state.enabled = all.map((s) => s.id);
			state.disabled = [];
			saveState(state);
			ctx.ui.notify(`Enabled ${all.length} skills`, "info");
			await ctx.reload();
		},
	});

	// --- /skills:status ---
	pi.registerCommand("skills:status", {
		description: "Show skill manager status: enabled/total counts and library path",
		handler: async (_args, ctx) => {
			const state = loadState();
			const all = discoverLibrarySkills();
			const msg = [
				`Library: ${LIBRARY_DIR}`,
				`State:   ${STATE_FILE}`,
				`Enabled: ${state.enabled.length} / ${all.length}`,
				`Default set on reset: ${DEFAULT_ENABLED.join(", ")}`,
			].join("\n");
			ctx.ui.notify(msg, "info");
		},
	});

	// --- Tool: skill_list for the LLM ---
	pi.registerTool({
		name: "skill_list",
		label: "Skill List",
		description: "List all library skills and their enabled state. Use to discover what skills exist before recommending or enabling them.",
		promptSnippet: "List all library skills with their enabled/disabled status and descriptions",
		parameters: Type.Object({
			filter: Type.Optional(
				Type.Union([
					Type.Literal("all"),
					Type.Literal("enabled"),
					Type.Literal("disabled"),
				], { description: "Which skills to list (default: all)" }),
			),
			search: Type.Optional(
				Type.String({ description: "Optional substring filter on skill name or description" }),
			),
		}),
		async execute(_id, params) {
			const state = loadState();
			const all = discoverLibrarySkills();
			const enabledSet = new Set(state.enabled);
			const filter = params.filter || "all";
			const search = (params.search || "").toLowerCase();

			let filtered = all;
			if (filter === "enabled") filtered = all.filter((s) => enabledSet.has(s.id));
			if (filter === "disabled") filtered = all.filter((s) => !enabledSet.has(s.id));
			if (search) {
				filtered = filtered.filter(
					(s) =>
						s.id.toLowerCase().includes(search) ||
						s.name.toLowerCase().includes(search) ||
						s.description.toLowerCase().includes(search),
				);
			}

			const lines = filtered.map((s) => {
				const st = enabledSet.has(s.id) ? "ENABLED " : "DISABLED";
				const nameField = s.name !== s.id ? `${s.name} (id: ${s.id})` : s.name;
				return `[${st}] ${nameField}\n   ${s.description.slice(0, 150)}`;
			});

			const summary = `Total: ${all.length} | Enabled: ${state.enabled.length} | Showing: ${filtered.length} (${filter}${search ? `, search="${search}"` : ""})`;
			return {
				content: [{ type: "text", text: summary + "\n\n" + lines.join("\n\n") }],
				details: { total: all.length, enabled: state.enabled.length, showing: filtered.length },
			};
		},
	});

	// --- Tool: skill_toggle for the LLM ---
	pi.registerTool({
		name: "skill_toggle",
		label: "Skill Toggle",
		description: "Enable or disable a library skill. Changes apply on next /reload. Use to expose additional capabilities or hide noisy ones based on the user's task.",
		promptSnippet: "Enable or disable a library skill by name (changes apply on /reload)",
		parameters: Type.Object({
			name: Type.String({ description: "Skill name as listed by skill_list" }),
			action: Type.Union([
				Type.Literal("enable"),
				Type.Literal("disable"),
			], { description: "Whether to enable or disable" }),
		}),
		async execute(_id, params) {
			const state = loadState();
			const r = toggleSkill(state, params.name, params.action === "enable");
			if (!r.ok) {
				return {
					content: [{ type: "text", text: `Error: ${r.reason}` }],
					isError: true,
				};
			}
			saveState(state);
			const found = findSkill(state, params.name);
			return {
				content: [{
					type: "text",
					text: `Skill ${params.action}d: ${found?.id || params.name}. Tell the user to run /reload (or call skill_reload) for changes to take effect.`,
				}],
				details: {
					id: found?.id,
					name: found?.name,
					action: params.action,
					enabledList: state.enabled,
				},
			};
		},
	});

	// --- Tool: skill_reload for the LLM ---
	pi.registerTool({
		name: "skill_reload",
		label: "Skill Reload",
		description: "Trigger a runtime reload so skill enable/disable changes take effect. Use after skill_toggle.",
		promptSnippet: "Trigger runtime reload to apply pending skill state changes",
		parameters: Type.Object({}),
		async execute() {
			// Defer to the command system
			pi.sendUserMessage("/reload", { deliverAs: "followUp" });
			return {
				content: [{ type: "text", text: "Reload queued. Skill changes will be active in the next turn." }],
			};
		},
	});
}

function enableOrDisable(state: SkillState, query: string, enable: boolean): SkillState {
	toggleSkill(state, query, enable);
	return state;
}