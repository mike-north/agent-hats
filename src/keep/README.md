# src/keep/

Keeps a change made in a session in the profile that was worn, and records it. It follows one rule: the
change works as it would in user-level configuration, and reaches nothing wider than the profile until
someone says so.

## How

A build writes `out/<profile>/as-built.json`: a hash of each file it wrote, and the full text of the
settings and instructions. `keepChanges()` compares the roots with it after a session, before the
launcher's freshness check and before every build. What differs goes into the profile's folder, and
`as-built.json` then describes the root as it is now, so nothing is found twice. A change made without
`hats run`, or in a session that crashed, is found at the next launch or build.

| Changed in the root | Lands in `profiles/<name>/` |
| --- | --- |
| a new skill, subagent, command or rules file | `skills/`, `agents/`, `commands/`, `rules/` |
| an edit to one of those that a hat brought | the same, as the profile's own version (not for rules files) |
| text added to CLAUDE.md or AGENTS.md, or an edit to the profile's own last part | `instructions.claude-code.md`, `instructions.codex.md` |
| `settings.json`: settings, permissions, hooks, plugins, marketplaces | `settings.claude-code.local.json` |
| `config.toml`: settings, MCP servers, plugins, marketplaces | `settings.codex.local.toml` |
| Codex's `rules/default.rules` | `rules.codex.local.rules`, put back under its own name |

Settings are compared key by key and lists entry by entry. Every new file is tried on a copy of the
profile first. One that would stop the build stays in the root, where the host deals with it as it
would for a user.

Undoing a change, such as uninstalling the plugin, takes it out of the profile again. A skill,
subagent or command leaves the profile's folder only if a session put it there, and then moves to
`out/<profile>/replaced/profile/`.

## The record

`changes.local.json` has one entry for each thing that differs: what it is, whether it was added,
changed or removed, whether it is kept, the file it landed in, the layer whose version it replaces, and
the layers the profile was made of. It is there so that moving a change to one of those layers can be
offered later. Nothing reads it yet.

## Not kept

These hold until the next rebuild. Each is said once and recorded with `kept: false`.

- **Removing what a hat brings**, or what you wrote in the profile by hand: a skill, a permission, a
  setting. Hats only add. Turning something off is a setting of its own, so that is kept.
- **Editing a hat's instructions, rules file or hook in place.** A profile's version would load beside it.
- **Model and effort**, which the model band decides, and the setting the profile's system prompt uses.
- **Editing a file the build converted**, such as a skill with `${HAT_ROOT}` or a Codex subagent: the
  hat holds another form of it.

## Stays in the root

Builds never touch these, so they last, but only in that output folder:

- Claude's MCP servers from `claude mcp add --scope user`. They are in the profile's `.claude.json`, can
  hold secrets, and are recorded but not copied. Another account of the profile doesn't get them.
- A plugin's downloaded files. In a new output folder, or on another account, the profile's settings name
  the plugin but the host has to download it again. With Claude Code 2.1.358, a `-p` session didn't, and
  `claude plugin install` asked for the marketplace to be added first.
- Skills that are links, Claude output styles, subagents written as Codex `.toml` files, and anything
  else not in the table.

An "always allow" that Claude saves for a project goes to the project's own `.claude/settings.local.json`,
as it does without agent-hats. Only one saved for the user lands in the profile. `hats blind` keeps nothing.
