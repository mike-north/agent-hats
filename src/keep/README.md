# src/keep/

Keeps a change made in a session in the hat that was worn, and records it. It follows one rule: the
change works as it would in user-level configuration, and reaches nothing but the hat, and hats
built on it, until someone says so.

## How

A build writes `out/<hat>/as-built.json`: a hash of each file it wrote, and the full text of the
settings and instructions. `keepChanges()` compares the roots with it after a session, before the
launcher's freshness check and before every build. What differs goes into the hat's folder, and
`as-built.json` then describes the root as it is now, so nothing is found twice. A change made without
`hats run`, or in a session that crashed, is found at the next launch or build.

| Changed in the root | Lands in `layers/<name>/` |
| --- | --- |
| a new skill, subagent, command or rules file | `skills/`, `agents/`, `commands/`, `rules/` |
| an edit to one of those that a layer brought | the same, as the hat's own version (not for rules files) |
| text added to CLAUDE.md or AGENTS.md | `instructions.added.md`, which both hosts get |
| an edit of the hat's own text for one host | `instructions.claude-code.md`, `instructions.codex.md` |
| `settings.json`: settings, permissions, hooks, plugins, marketplaces | `settings.claude-code.local.json` |
| `config.toml`: settings, MCP servers, plugins, marketplaces | `settings.codex.local.toml` |
| Codex's `rules/default.rules` | `rules.codex.local.rules`, put back under its own name |

Settings are compared key by key. Lists of what is allowed, blocked or extra (permissions, hooks,
sandbox lists, allowed and denied MCP servers, writable folders, tool lists, `skills.config`) are
compared entry by entry, and add to what the hat has without them, now and later. Any other list, such as a server's arguments,
is one value: a session's replaces the layers'. An MCP server or plugin is kept as a whole or not at all.
What a session set on a server, provider or marketplace that the layers later drop or change so that it no
longer works is left out of the build and reported (`session-setting-unused`).

A model or effort picked with `/model` or `/effort` is kept when the hat's model band accepts it,
and is then what the hat starts with (`model-picked-in-session` in each build). Claude saves names
such as `opus`; that becomes the band's own model of the family. One the band doesn't accept isn't kept,
and neither is Claude's "Default", which could be any model. If the band changes later and no longer
accepts a kept pick, the build passes it over (`picked-model-not-accepted`). A hat without a band
keeps every pick; there, "Default" and the effort "auto" are written down as `null`. Claude doesn't save
the effort `max`, or a pick for one session only, so those end with the session.

The hat is compiled with the changes on a copy before they land, using marketplaces as last
fetched. A new file that would stop the build stays in the root, where the host deals with it as it
would for a user. A setting that would is left out, and the others are kept.

Comparing and building hold one lock per hat of a hats repo, so sessions that end together don't
undo each other. A session that is still open doesn't take part in it: what it saves during a build is
taken in the same build or the next, or copied to `out/<hat>/replaced/`.

A new rules file with the path of one a layer brings is kept under another name (`style-2.md`), because in
the session both loaded, and at the same path the hat's would replace the layer's.

Added text has a file of its own because instructions a hat has written take the place of the layers'; added text
replaces nothing. (Before 0.0.5 it went in `instructions.<host>.md`. If the build says that file replaces the layers'
instructions and a session wrote it, rename it to `instructions.added.md`.) A file compiled from a template can't take an edit, since the source holds another form of it.

Undoing a change, such as uninstalling the plugin, takes it out of the hat again. A skill,
subagent or command leaves the hat's folder only if a session put it there, and then moves to
`out/<hat>/replaced/hat/`.

## The record

`changes.local.json` has one entry for each thing that differs: what it is, whether it was added,
changed or removed, whether it is kept, the file it landed in, the layer whose version it replaces, and
the layers the hat was made of. It is there so that moving a change to one of those layers can be
offered later. Nothing reads it yet.

## Not kept

These hold until the next rebuild. Each is said once and recorded with `kept: false`.

- **Removing what a layer brings**, or what you wrote in the hat by hand: a skill, a permission, a
  setting. Turning something off is a setting of its own, so that is kept.
- **Editing a layer's instructions, rules file or hook in place.** For a rules file, put your version in
  the hat's `rules/` at the same path; it replaces the layer's.
- **A model or effort the hat's model band doesn't accept.**
- **The setting the hat's system prompt uses.**
- **`cleanupPeriodDays`**, which the launcher sets so that no session deletes shared history. Nothing is said.
- **A setting that would stop the hat from building.**
- **Editing a file the build converted**, such as a skill with `${LAYER_ROOT}` or a Codex subagent: the
  layer holds another form of it.

## Stays in the root

Builds never touch these, so they last, but only in that output folder:

- Claude's MCP servers from `claude mcp add --scope user`. They are in the hat's `.claude.json`, can
  hold secrets, and are recorded but not copied. Another account of the hat doesn't get them.
- A plugin's downloaded files. In a new output folder, or on another account, the hat's settings name
  the plugin but the host has to download it again. With Claude Code 2.1.358, a `-p` session didn't, and
  `claude plugin install` asked for the marketplace to be added first.
- New files in a layer's own skill, such as caches or output, unless a file of the skill was edited too.
- New skills that are links or contain one, Claude output styles, subagents written as Codex `.toml` files, and anything
  else not in the table.

An "always allow" that Claude saves for a project goes to the project's own `.claude/settings.local.json`,
as it does without agent-hats. Only one saved for the user lands in the hat. `hats blind` keeps nothing.
