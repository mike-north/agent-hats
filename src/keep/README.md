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

A hat can have several copies in an output folder, one for each account. Settings changed in another copy may still wait
there, because its session is open or crashed. A launch, a build and the end of a session take those in too, in the
order the settings files were written, so that an older one can't undo a newer one later.

The rest of what changed there, such as files and MCP servers, waits for that copy's own launch, build or session end.
So does a hook or other setting that names the copy's own folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` or its path),
because it may run a file from there, and with it all settings of a file that looks like it was reset. If two copies
changed the same one of these, no order is promised: of a server or setting, the one compared last counts; of a skill,
the first, and the other is copied to `replaced/`. Copies in other output folders aren't looked at.

| Changed in the root | Lands in `layers/<name>/` |
| --- | --- |
| a new skill, subagent, command or rules file | `skills/`, `agents/`, `commands/`, `rules/` |
| an edit to one of those that a layer brought | the same, as the hat's own version |
| text added to CLAUDE.md or AGENTS.md, in either host | `AGENTS.added.md`, which both hosts get in AGENTS.md |
| an edit of other text in them | the hat's own `AGENTS.md`, `CLAUDE.md` or `AGENTS.codex.md`, or its template |
| Claude's MCP servers (`claude mcp add --scope user`) and hooks | `settings.local.json`, which both hosts get |
| `settings.json`: settings, permissions, plugins, marketplaces | `settings.claude-code.local.json` |
| `config.toml`: settings, MCP servers, plugins, marketplaces | `settings.codex.local.toml` |
| Codex's `rules/default.rules` | `rules.codex.local.rules`, put back under its own name |
| any of these removed, when a layer brought it | `omit.local.json` |

Settings are compared key by key. Lists of what is allowed, blocked or extra (permissions, hooks,
sandbox lists, allowed and denied MCP servers, writable folders, tool lists, `skills.config`) are
compared entry by entry, and add to what the hat has without them, now and later. Any other list, such as a server's arguments,
is one value: a session's replaces the layers'. An MCP server or plugin is kept as a whole or not at all.
An edited hook takes the original's place: the original is omitted and the edited one added.

`settings.local.json` holds `mcpServers` as in `.mcp.json` and `hooks` as in `hooks/hooks.json`, and adds to those files.
A server there takes the place of one of the same name. These stay with Claude Code alone:

- a server or hook that names a `CLAUDE_...` variable, and one in a form agent-hats doesn't accept
- a server Codex can't have, such as an `sse` one, or one with a variable that Codex doesn't expand
- a hook with `if`, `once`, `args`, `shell`, `async` or `asyncRewake`, which Codex ignores, so it would run when or how it
  shouldn't
- an edit of a hook that Codex didn't have

A server that stays is still in `.claude.json` and works there. The hat has one server for each name, which all its
accounts and the hats built on it get. So if an account adds one of a name the hat already has, with other values, that
one stays with the account, which is said once; changing the one the hat brought changes it for all. If it is changed to one Codex can't have, Codex keeps the one the hat
had, which is said too, and removing it removes both. A server's values,
secrets included, are in `settings.local.json`, in `out/` and in the hosts' own files, each readable only by you. Keep
`out/` out of git, as the hats repo's `.gitignore` should. Nothing converts what is added in Codex to a form
both hosts can have, so that stays with Codex. The record says so for each (`only`).

What a session set on a server or marketplace that the layers later drop or change so that it no
longer works is left out of the build and reported (`session-setting-unused`), and so is
a part of a setting that works only whole, such as a status line or a Codex provider (`setting-incomplete`).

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
replaces nothing. (Before 0.0.5 it went in `instructions.<host>.md`. If a session wrote that file, rename it to
`AGENTS.added.md`.)

An edit inside CLAUDE.md or AGENTS.md goes in the file that the text came from, if that is the hat's own. If it is a
layer's, the hat gets a template under that file's name, such as `AGENTS.md.tmpl`. The text of the edited layer is
written out in it, and that of the others is included, so it still follows them. (A file that starts with a part between
`---` lines is written out as well, because an include leaves that part out.) Later changes to the edited layer's
file don't reach the hat, which the build says (`instructions-replaced`). Likewise, an include in the hat's template is
written out when the text in it is edited. An edit of text that both hosts have reaches both, and one of CLAUDE.md or
`AGENTS.codex.md` only that host. What was in the hat's file before is copied to `out/<hat>/replaced/hat/`.

Any other file compiled from a template can't take an edit, since the source holds another form of it.

## Removals

Something removed in a session stays out of this hat, deny rules included, until it is added back. Other hats
keep it.

- What a layer brings is written to `omit.local.json`, in the form `omit` has in a definition. Skills, subagents,
  commands, rules files, MCP servers, plugins and marketplaces are omitted by name, so on both hosts.
  Settings and permissions are omitted for the host they were removed in, and so is a hook removed in Codex. One removed
  in Claude Code goes from both.
- What the hat itself has is taken out of its folder: files move to `out/<hat>/replaced/hat/`, and
  `settings.claude-code.json`, `permissions.claude-code.json` and `.mcp.json` are copied there before they are
  edited. One written there again since the build isn't what the session removed, so it stays, and that is said.
- An omit that matches nothing in the layers isn't written.
- `claude mcp remove` takes a server out of the hat's `.claude.json`, which counts the same.

These don't count as removals:

- a file that can't be read, which stops the build or launch with the error
- what is missing from a settings file that is missing, broken, ends in the middle of a line, or looks like it was reset
  and used again. What was added to it is kept. The next launch rebuilds the hat, and with `--no-rebuild` it refuses to
  start
- one of two equal entries in a list
- a permission rule in a form Claude Code doesn't accept, such as `WebFetch(https://x.com/*)`. Claude takes it out
  whenever it saves settings. This is said once for each rule
- a whole `skills/`, `agents/`, `commands/` or `rules/` folder that is gone, or the whole CLAUDE.md or AGENTS.md
- a server missing from a `.claude.json` that is broken, was reset, or was restored from an older backup. The launcher
  puts `agentHatsServers` in the file, which says which servers it put there last

How a reset is told: it also takes out the transcript period that the launcher puts in `settings.json`, and the comment at
the top of `config.toml`. While those are there, whatever is missing was removed, unless the period is all
that is left. The launcher writes a file that looks reset again before it starts, or doesn't start, so
it never puts the period in one. Where neither is there to tell, as in a
root used without `hats run` or after `codex mcp remove` of the last server:

- permissions, hooks, the sandbox and the approval policy count as removed only when that shows: their list is there,
  empty or with another of its entries, or has an edited entry in place of the old one while
  something else is still as the build wrote it
- anything else counts as removed when something else is still as the build wrote it, when an empty list or table is
  left in its place, or when it was the only thing

So a removal made by hand can come back, with a line that says so, and can be made again after the next launch. A deny
rule doesn't go without anyone taking it out. Not told apart from a removal: a whole root put back from an older copy.

A root that something was kept from is built again at the next launch even if the hat is back to what it was, so what was
taken out of the hat in another copy, such as another account's, goes from there too.

## The record

`changes.local.json` has one entry for each thing that differs: what it is, whether it was added,
changed or removed, whether it is kept, the file it landed in, whether only one host gets it, the layer whose version it replaces, and
the layers the hat was made of. It is there so that moving a change to one of those layers can be
offered later. Nothing reads it yet.

## Not kept

These hold until the next rebuild. Each is said once and recorded with `kept: false`.

- **Editing what no instructions file holds**: in AGENTS.md the first line, a heading with a layer's name or a rule; in
  CLAUDE.md the line `@AGENTS.md`; in either, text from a definition. Also an edit made after the hat or a layer changed
  but before it was rebuilt, one that leaves nothing of what the layers say, one that takes out all of the hat's own file
  while that stands in for the layers' (theirs would come back; to get them, delete the hat's file), and the second of two different edits of
  the same file, one in each host.
- **Removing what the hat's definition sets, what the build adds, or what is in one of the hat's own files in another
  form**: a template, TOML, YAML, a hook with `${LAYER_ROOT}` or a linked file. Take it out there.
- **Removing the hat's model**, when it has a model band.
- **A model or effort the hat's model band doesn't accept.**
- **The setting the hat's system prompt uses.**
- **`cleanupPeriodDays`**, which the launcher sets so that no session deletes shared history. Nothing is said.
- **A setting that would stop the hat from building.**
- **Editing a file the build converted**, such as a skill with `${LAYER_ROOT}` or a Codex subagent: the
  layer holds another form of it.

## Stays in the root

Builds never touch these, so they last, but only in that output folder:

- Claude's MCP servers that can't go in the hat (above). Another account of the hat doesn't get them.
- A plugin's downloaded files. In a new output folder, or on another account, the hat's settings name
  the plugin but the host has to download it again. With Claude Code 2.1.358, a `-p` session didn't, and
  `claude plugin install` asked for the marketplace to be added first.
- New files in a layer's own skill, such as caches or output, unless a file of the skill was edited too.
- New skills that are links or contain one, Claude output styles, subagents written as Codex `.toml` files, and anything
  else not in the table.

An "always allow" that Claude saves for a project goes to the project's own `.claude/settings.local.json`,
as it does without agent-hats. Only one saved for the user lands in the hat. `hats blind` keeps nothing.
