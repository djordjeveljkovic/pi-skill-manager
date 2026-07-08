# pi-skill-manager

Skill manager extension for [pi](https://github.com/badlogic/pi) (the coding agent). Browse, toggle, and filter skills in a library of curated SKILL.md files.

Depends on **[pi-list-picker](https://github.com/djordjeveljkovic/pi-list-picker)** for the TUI overlay.

## Features

- Library of SKILL.md files in `~/.pi/agent/skills-library/`
- Custom TUI list with:
  - In-place toggle (Space) — no flicker
  - Filter mode (/) — substring search
  - Disabled items skip (↓ ↓)
  - Per-item actions: enable (`e`), disable (`d`)
  - Vim navigation (j/k) and arrow keys
- LLM tools so the agent can manage skills itself
- `/reload` integration — state changes apply immediately

## Slash commands

| Command | Purpose |
|---------|---------|
| `/skills` | List enabled skills (compact) |
| `/skills:list` | Styled TUI: browse + toggle + filter |
| `/skills:manage` | Interactive menu (enable/disable/all/reset) |
| `/skills:enable <name>` | Enable one skill |
| `/skills:disable <name>` | Disable one skill |
| `/skills:enable-all` | Enable everything |
| `/skills:reset` | Restore default starter set |
| `/skills:status` | Show library path, state file, counts |

## LLM tools

| Tool | Use |
|------|-----|
| `skill_list` | List library skills, optional filter/search |
| `skill_toggle` | Enable or disable a skill by id |
| `skill_reload` | Trigger runtime reload to apply state changes |

## Install

```bash
# Clone the three repos
git clone https://github.com/djordjeveljkovic/pi-list-picker.git ~/.pi/agent/extensions/list-picker
git clone https://github.com/djordjeveljkovic/pi-skill-manager.git ~/.pi/agent/extensions/skill-manager
git clone https://github.com/djordjeveljkovic/pi-skills-library.git ~/.pi/agent/skills-library

# Install dependencies
cd ~/.pi/agent/extensions/skill-manager
npm install    # pulls pi-list-picker from local sibling
```

Or, if you publish pi-list-picker to npm:

```bash
cd ~/.pi/agent/extensions/skill-manager
# package.json will be updated to use npm:pi-list-picker
npm install
```

Add to `~/.pi/agent/settings.json`:

```json
{
  "extensions": [
    "extensions/skill-manager",
    "extensions/list-picker/extension.ts"
  ]
}
```

## State

`~/.pi/agent/skill-state.json`:

```json
{
  "enabled": ["playwright", "docmd", ...],
  "disabled": [],
  "lastModified": "2026-07-08T11:12:21.720Z"
}
```

The extension's `resources_discover` event reads this file and tells pi which skills to load into the system prompt. Only enabled skills consume context budget.

## How it works

```
STARTUP:
  pi loads the extension
       ↓
  on('resources_discover')
       ↓
  loadState() → skill-state.json
       ↓
  discoverLibrarySkills() → scans skills-library/
       ↓
  filter by state.enabled
       ↓
  return enabled paths → pi loads only those SKILL.md files

USER ACTION:
  /skills:list
       ↓
  open ListPicker overlay (pi-list-picker)
       ↓
  user presses Space / e / d
       ↓
  onToggle callback → saveState → requestRender (in-place)
       ↓
  user presses Esc
       ↓
  if state changed → ctx.reload() to apply
```

## License

MIT