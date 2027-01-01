# agent-hats

Everything you put together here is a **layer**: a folder of instructions, skills, settings and
plugins. A **hat** is a layer you marked for direct use, the one you launch and wear. A hat can stand
alone, build on shared layers, or build on another hat. agent-hats compiles each hat, with everything
it builds on, into config roots for Claude Code (`.claude`) and Codex (`.codex`). A harness gets a root unless the
hat accepts none of its models; `build.json` says why when it doesn't.

For making skills and plugins work across hosts, see aipm (`ai-plugin-marketplace/tools`).
agent-hats composes those plugins, with root-level config, into per-role config roots.

## A hats repo

```
hats.config.ts                 optional: marketplaces for plugin references, where sessions are kept
layers/<name>/layer.ts           defineLayer({...}) (or layer.json / layer.mjs / layer.js)
layers/<name>/AGENTS.md          the layer's instructions, for both hosts
layers/<name>/CLAUDE.md, AGENTS.codex.md  more for Claude Code alone, and for Codex alone
layers/<name>/AGENTS.added.md    what sessions added to either host's instructions; replaces nothing
layers/<name>/settings.claude-code.json, settings.codex.toml
layers/<name>/permissions.claude-code.json, rules.codex.rules
layers/<name>/rules/**/*.md      rules files in Claude Code's format, optionally scoped with `paths`
layers/<name>/skills/, agents/, commands/, hooks/claude.yaml or hooks/hooks.json, scripts/, .mcp.json
                               the layer's own content, loaded like your user-level configuration
layers/<name>/plugins/<plugin>/  whole plugins that are part of the layer, each under its own name
layers/<name>/**/*.md.tmpl       a template for the file without `.tmpl`, which can include text of other layers
layers/<name>/settings.local.json  MCP servers and hooks added in Claude Code sessions, for both hosts
layers/<name>/omit.local.json    more to leave out of the layers below, in the form of `omit`
```

```ts
import { defineLayer } from 'agent-hats';

export default defineLayer({
  name: 'pm',
  hat: true,
  layers: ['baseline', 'avoid-coding', 'product-manager'],
  modelBand: [
    { model: 'claude-sonnet-5-5', effort: 'medium' },
    { model: 'gpt-6.1-sol', effort: 'medium' },
  ],
});
```

`hat: true` is what makes a layer launchable; `hats run` and `hats build` refuse one without it.
`layers` lists what this one builds on, and any layer can have it. This hat has no instructions of its own, so it
gets those of its layers; see "Reuse part of what a layer brings" for adding some.

### A hat built on another hat

List the hat like any other layer:

```ts
export default defineLayer({ name: 'release-pm', hat: true, layers: ['pm'] });
```

`release-pm` gets everything `pm` has: what it builds on, what you wrote in its folder, and the
changes your sessions made while wearing it, saved approvals included, once `hats run` or `hats build`
has kept them in `pm`. Some settings, such as a theme or the sandbox, work only in the hat that sets them (see
Merge rules). Nothing goes the other way.

Each layer comes after everything it builds on, and once, however many layers list it. The hat you
launch is always last. Where that means a list can't be kept in the order you wrote it, the build says
so; layers that build on each other in a loop stop it.

### Leave out or replace what a layer brings

A layer gets what the layers it builds on bring, apart from some settings (see Merge rules). To leave something out, name it in `omit`:

```ts
export default defineLayer({
  name: 'release-pm',
  hat: true,
  layers: ['pm'],
  omit: {
    skills: ['draft-spec'],
    plugins: ['figma@team', 'notes@agent-hats'],
    rules: ['style.md'],
    permissions: { 'claude-code': { deny: ['Bash(git push:*)'] } },
    settings: { 'claude-code': [['env', 'TEAM']], codex: [['mcp_servers', 'docs', 'env']] },
  },
});
```

| Key | Names |
| --- | --- |
| `skills`, `agents`, `commands`, `mcpServers` | the item, as the host names it |
| `plugins` | `name@marketplace`; one from a layer's `plugins/` folder is `name@agent-hats` |
| `marketplaces` | the marketplace; its plugins go with it |
| `rules` | the file's path under `rules/` |
| `instructions` | the layer whose instructions to leave out, all of them |
| `permissions` | `claude-code`: `allow`, `ask` and `deny` lists; `codex`: a list; each rule as it is written |
| `settings` | for each host, a list of key paths; everything under one goes, from any file of a layer |
| `entries` | for each host, one entry of a list: `{ at: ['hooks', 'Stop'], value: <the entry as written> }` |

- Names of items count for both hosts. For one host only, use the item's place in that host's settings:
  `settings: { codex: [['mcp_servers', 'docs']] }`, `agents` or `plugins` there, or `mcpServers` or
  `enabledPlugins` for Claude Code. A part of an `.mcp.json` server goes by its name there. Skills can only be
  left out for both hosts.
- It takes the item out of every layer below the one that has the `omit`, never out of that layer itself
  or the ones that build on it.
- If the hat also gets the item from a layer that isn't below the `omit`, or such a layer has its own, it stays, and the
  build says so. An `omit` in the hat itself covers everything.
- One that matches nothing gets a soft `omit-unused` finding. An unknown key stops the build.
- `omit.local.json` in the layer's folder has the same form and adds to `omit`. If it can't be read or is a
  link, the build stops, because what it leaves out would come back.

To replace something, give the layer its own under the same name: a skill, subagent, command or MCP
server, or a rules file at the same path. The later layer's is used whole.

### Reuse part of what a layer brings

A markdown file with `.tmpl` at the end of its name is a template: `AGENTS.md.tmpl` compiles to
`AGENTS.md`. Every other file is used exactly as it is. A template has one instruction, which puts in
text from a layer below:

```
{{ include baseline/AGENTS.md }}
{{ include baseline/skills/review/SKILL.md#Checklist }}
```

With a heading, it is that heading and all that is under it; without one, the whole file. Frontmatter is
left out either way.

**Instructions.** A hat with no instructions of its own gets those of all its layers. Once it has its own, they
take the place of the others', and it includes what it wants to keep. The same goes for any layer
that builds on others. Here `pm` keeps all of `repo-map`'s instructions and the testing part of `baseline`'s:

```
layers/pm/AGENTS.md.tmpl

You shape specs and plans.

{{ include repo-map/AGENTS.md }}

{{ include baseline/AGENTS.md#Testing }}
```

- The build and `hats run` name the files it replaces and takes nothing from (`instructions-replaced`). To leave
  something out on purpose without that, add `omit: { instructions: ['<layer>'] }`.
- Each file takes the place only of the same file below it. A hat with only a `CLAUDE.md` still gets its layers'
  `AGENTS.md`, and a hat with its own `AGENTS.md` still gets their `CLAUDE.md`. What such a file should keep of those it
  replaces, it includes from the file of the same name.
- `<layer>/AGENTS.md` also gives what that layer's `layer.ts` has in `instructions`. Text there isn't a
  template, so an include has to be in a file.

In the same way, a `skills/review/SKILL.md.tmpl` takes the place of `baseline`'s `review` and can include the
parts to keep.

- Templates work for `AGENTS.md`, `CLAUDE.md`, `AGENTS.codex.md`, `system-prompt.md` and the system prompt for one host, and the markdown files in `rules/`, `skills/`,
  `agents/` and `commands/`. Embedded plugins are taken as they are.
- Name the file as it is in the other layer's folder, without `.tmpl` if it is a template there too; what that
  one compiles to is used. Only `.md` files can be included, and only from layers that this one builds on.
  What a hat omits can still be included.
- An include isn't written `@path`, Claude Code's own import, because Claude Code resolves that itself when it runs, from the
  file it is in, and it can't take one heading. An `@path` line in your text is passed on as it is.
- A file, heading or layer that isn't there stops the build, and so does a layer with both `x.md` and
  `x.md.tmpl`. Headings match in any case; one that occurs twice in the file can't be used.
- Something that looks like an include but isn't one stays as text, with a note. To write one out, put a
  backslash before it: `\{{ include ... }}`.
- In a skill, subagent or command, `${LAYER_ROOT}` in included text still means the folder of the layer it
  comes from. Elsewhere it stays as text, as it does without a template. Relative links in it
  aren't changed.
- To ship a file named `x.md.tmpl` in a skill, name it `x.md.tmpl.tmpl`. Files such as `x.json.tmpl` are left alone there.

## What a layer can contain

A layer looks like a user-level configuration folder: its skills, rules, subagents, commands, hooks,
MCP servers and settings sit in its root, and a session treats them as it treats the ones in
`~/.claude` or `~/.codex`. A skill in `skills/review/` is `/review`. It can bring whole plugins as well.

| Ingredient | Where | Claude Code | Codex |
| --- | --- | --- | --- |
| Skills | `skills/` | yes | yes |
| Rules files | `rules/**/*.md` | yes; a rule with `paths` loads when a matching file is used | as text in AGENTS.md, always loaded, with any scope in words |
| Subagents | `agents/*.md` | yes | yes, with name, description and instructions; other fields such as `tools` and `model` are dropped with a soft finding |
| Commands | `commands/` | yes | no; Codex has none (soft finding) |
| Hooks | `hooks/claude.yaml` or `hooks/hooks.json` | yes | yes, once trusted; what Codex doesn't have is dropped with a soft finding |
| MCP servers | `.mcp.json` | yes, with `hats run` | yes; `${VAR}` works only as a whole `env` value of the same name or a whole header |
| Settings | `settings.claude-code.json`, `settings.codex.toml` | yes; only some from a layer below the hat (see Merge rules) | the same |
| Embedded plugins | `plugins/<plugin>/` | yes | yes |
| Marketplace plugins | `plugins: ['<plugin>@<marketplace>']` | yes | yes |

A hat folder can hold all of these too.

Against the project you work in, a layer's content has the precedence yours would. In Claude Code a
layer's skill beats a project skill of the same name, and a project's subagent or MCP server beats the
layer's.

Hooks, MCP servers, skills, subagents and commands can point at the layer's own `hooks/` and `scripts/`
with `${LAYER_ROOT}`, for example `sh "${LAYER_ROOT}/scripts/check.sh"`. `${CLAUDE_PLUGIN_ROOT}` works
only inside a plugin. It isn't replaced in settings files. For Codex, `settings.codex.toml` can
add to a translated subagent or server (`[agents.<name>]`, `[mcp_servers.<name>]`), or replace it with
a table of its own that has a `config_file`, `command` or `url`.

An embedded plugin needs a manifest
(`.claude-plugin/plugin.json` or `.codex-plugin/plugin.json`) whose `name` is its folder's name.
Marketplaces are listed once for the repo, as many as you like:

```ts
// hats.config.ts
export default {
  marketplaces: {
    'my-plugins': { kind: 'git', url: 'https://github.com/me/my-plugins.git', ref: 'main' },
    'local-plugins': { kind: 'local', path: '../local-plugins' },
  },
};
```

Only plugins stored in the marketplace's own repository install. An entry that points somewhere else
(github, url, git-subdir, npm) is a hard finding. Claude Code starts one server when two plugins
declare MCP servers with the same command and arguments.

Only the `.md` files under `rules/` are copied, so anything else a rule pulls in with a relative
`@import` is lost, and `node_modules` in an embedded plugin isn't installed. Both are soft findings. Links under `rules/`
are refused.

`rules/` holds instructions. Approval rules are separate: `permissions.claude-code.json` and
`rules.codex.rules`.

## Build

```
node src/cli.ts build [hat ...] --repo <hats repo> [--out <dir>] [--account <name>] [--catalog <file>] [--dry-run] [--json]
```

Output, per hat: `out/<hat>/.claude/{CLAUDE.md,AGENTS.md,settings.json,rules/agent-hats/,skills/,agents/,commands/}`,
`out/<hat>/.codex/{AGENTS.md,config.toml,rules/agent-hats.rules,skills/,agents/}` and `out/<hat>/build.json`.

Both hosts get the instructions in `AGENTS.md`. Claude Code reads `CLAUDE.md`, so the one built for it has the line
`@AGENTS.md`, which loads that file, and below it only what the layers' own `CLAUDE.md` files say. Usually that is nothing.
If yours has that line too, it isn't repeated. Codex's `AGENTS.md` also has the text of the layers'
`AGENTS.codex.md` and rules files; Claude Code reads the rules from `rules/`.

These files used to be called `instructions.md`, `instructions.claude-code.md`, `instructions.codex.md` and
`instructions.added.md`. A build that finds one stops and says what to call it.

## Changes you make while wearing a hat

Add a skill, install a plugin, save an approval or change a setting in Claude Code or Codex as you
always do. It works right away, and agent-hats keeps it in the hat you are wearing: the next build
has it, and hats built on this one get it too. No other hat or layer does, and nothing asks you about it.

`hats run` finds these changes by comparing the config root with what the last build wrote, after the
session and before each build. `hats build` does too.

- Skills, subagents, commands, rules files and text added to CLAUDE.md or AGENTS.md go into the
  hat's folder, beside what you wrote there. Added text goes to both hosts. Editing a layer's skill, subagent, command or rules file gives the
  hat a version of its own.
- MCP servers (`claude mcp add --scope user`) and hooks you add in Claude Code go into `settings.local.json` there, and
  Codex gets them at its next launch. What you add in Codex stays with Codex for now.
- Settings, plugins, approvals and Codex's MCP servers go into `settings.claude-code.local.json`,
  `settings.codex.local.toml` and `rules.codex.local.rules` there. They can hold secrets, so agent-hats
  adds them, and `.env` files, to a `.gitignore` in that folder.
- So does a model or effort you pick with `/model`, if the hat's model band accepts it. One it
  doesn't accept lasts for that session and isn't saved; `hats run` says so.
- Removing something a layer brings, such as a skill, a permission or an MCP server, leaves it out of this hat from then on. That goes into
  `omit.local.json`; delete the line there to get it back. Something the hat itself had moves to `out/<hat>/replaced/hat/`.
- `changes.local.json` lists what was changed, where it landed and which layers it could move to.

**Not kept past the next rebuild:** editing a layer's instructions in place, and removing what the hat's own
definition sets. `hats run` says so, and an edited file is copied to `out/<hat>/replaced/` first.
Details: `src/keep/README.md`.

## Run

```
hats run <hat> --host claude|codex [--account name] [--repo dir] [--out dir] [--home where] [--codex-bypass-hook-trust] [-- host args]
hats resume [session] [--hat <other hat>] [-- host args]      hats resume --list
```

Rebuilds when the layers changed, points the host at the compiled root (`CLAUDE_CONFIG_DIR` /
`CODEX_HOME`), links its login and session home, then starts `claude` or `codex` with
the plugin dirs and launch args from `build.json`. Hats keep their sessions in one home of their
own, so you can resume a session in another hat while your normal Claude and Codex history stays
as it is; `--home shared` or `home: 'shared'` in `hats.config` uses your normal homes instead. Pick `--out` (or `AGENT_HATS_OUT`) once and
keep it: Claude keys its login to the config folder's path. After a Claude session, `hats run` lists
the MCP servers, settings and approvals the session changed in the hat's `.claude.json`. Details: `src/launcher/README.md`.

### Switch hats in the same session

You wear one hat at a time, and a session can outlive it. Leave the session, then open it again under
another hat, with the conversation so far:

```
hats resume --hat code-reviewer
```

That opens the newest session of the folder you are in; name another with an id from
`hats resume --list`. Claude or Codex starts again with the other hat's instructions, skills, settings,
permissions and sign-in. What the first hat said stays in the conversation, and Claude Code tells the
model that the new instructions replace it. If the hat has a model band, the session goes on with a model it accepts.
Without one, Claude keeps the model the session had; pass `--model` and `--effort` after a `--` to
change that.

### Claude accounts

If you have more than one Claude account, choose one when you launch. List your names for them in
`~/.config/agent-hats/accounts.json`, on your machine only. It holds no credentials:

```json
{ "accounts": ["work", "personal"], "default": "personal", "hats": { "pm": "work" } }
```

```
hats run pm --host claude --account work
```

Claude keeps one sign-in for each config folder, so each hat and account has its own, on each machine.
Sign in with `/login` the first time you use a pair. Without `--account` and without a default, a hat
uses its own single sign-in. A default covers every Claude hat, so to keep one on its own sign-in, set it
to `null` in `hats`, or pass `--no-account` for one launch. Each account has its own build too: `hats run` makes it when
it's missing or out of date, or make it ahead of time with `hats build pm --account work`.

### Remote Control

A layer can say that its Claude sessions need
[Remote Control](https://code.claude.com/docs/en/remote-control), which steers a running session
from claude.ai or the Claude app:

```ts
export default defineLayer({ name: 'orchestrated', remoteControl: true });
```

It's off by default, and one layer saying `true` is enough for the hat. It states a need; you
still start Remote Control yourself. **It costs sign-ins:** Remote Control only works with a
`/login` sign-in, and Claude keeps one for each config folder, so you sign in separately
for each hat, account and machine. Two such hats on two accounts and two machines are eight
sign-ins. Each one expires, and you then make it again.

## Example: PM and code reviewer

`examples/pm-and-reviewer/` is a complete hats repo: eight layers, the `pm` and `code-reviewer`
hats from the pressure test, and a local aipm-shaped marketplace with two plugins. Both
hats build for both hosts:

```
node src/cli.ts build --repo examples/pm-and-reviewer --out /tmp/hats-out
node src/cli.ts run code-reviewer --host claude --repo examples/pm-and-reviewer --out /tmp/hats-out
```

`test/e2e/hats.e2e.test.ts` launches each hat in real Claude Code and Codex against a
scripted local model server (`test/e2e/stub-model.mjs`, no credentials) and checks what the hosts
send: model and effort, instructions, plugin skills, approval rules, and the subagent guard
blocking Bash for the reviewer subagent.

## Merge rules (crawl)

- Layers apply in wearing order: each after everything it builds on, the hat you launch last.
- Instructions: a layer's own take the place of those of the layers it builds on, file by file (`AGENTS.md`, `CLAUDE.md`,
  `AGENTS.codex.md`). Those that are
  left go under a `## Layer: <name>` heading each, and the worn hat's own under `## Hat: <name>`. A hat it
  builds on counts as a layer here.
- Rules files: every layer's, side by side, in folders numbered by wearing order
  (`rules/agent-hats/02-<layer>/`). One at the same path as an earlier layer's replaces it, with a
  `layer-content-replaced` finding as below. The numbers only keep layers apart: Claude
  Code loads the folders in no set order, so don't rely on a later rule beating an earlier one.
- What a layer omits is taken out of the layers below it first, so it neither merges nor clashes.
- Skills, subagents, commands and MCP servers: a union; when two layers bring the same name, the later
  layer's is used as a whole and a soft `layer-content-replaced` finding says so, unless a layer
  that builds on both has its own.
- Plugins: a union; when two layers bring the same plugin name, the later layer's wins and a soft
  `plugin-shadowed` finding says so.
- Settings: each host's own format. From the layers below it a hat gets those for hooks, plugins and
  marketplaces, MCP servers, skills, subagents, model and effort, and environment variables. Any other setting, such
  as a theme, a status line, the sandbox, the default permission mode or a Codex feature, works only in the hat you
  launch. Below it the setting is left out: a soft `setting-not-combined` finding names the layer and the keys,
  unless the hat has the same itself (its own single value, or every entry of the list) or omits them. A
  part of a setting that works only whole, such as the command of a layer's status line changed in a session, is
  left out of the hat too, with a `setting-incomplete` finding. `build.json` lists them all under `leftOutSettings`, also those
  that only a session saved in a lower hat, which get no finding. The keys are in `src/core/combined.ts`.
- What is combined merges this way: objects deep merge, arrays concatenate (hooks from every layer all
  run), later scalars win. A scalar clash between layers is a soft `setting-conflict` finding for the
  curator; a clash is not reported when a layer that builds on both sides sets the value.
- Permissions: every rule concatenated as written (Claude `permissions.allow/ask/deny`, Codex
  `rules/agent-hats.rules`), never flattened. `build.json` `permissionSources` says which layer
  added each one.
- Model band (`modelBand`): the models and efforts to accept, in order of preference; the first entry
  a host offers is the one to start with. It is optional. The hat's own band counts; without one,
  that of the last layer, in wearing order, that has one; without any, every model is accepted and settings decide as usual.
  `hats run` holds each launch to it, whatever the repo you work in asks for (`src/launcher/README.md`).
  Codex: `model` + `model_reasoning_effort` in config.toml. Claude: `model` in settings.json and the
  effort under `modelSettings.<model>.effortLevel`, because Claude ignores a top-level `effortLevel`
  in user settings for current models. `max` isn't accepted in any Claude settings file, so
  only `hats run` sets it.
- System prompt (`systemPrompt`, `system-prompt*.md`): added to the host's own prompt, never
  replacing it. Claude: a custom output style `output-styles/agent-hats-<hat>.md` selected with
  `outputStyle`, with `keep-coding-instructions` from the hat (default true). Codex:
  `developer_instructions` in config.toml.
- Freshness: `checkFreshness()` compares the inputs hash and, for each marketplace a contributor
  reported (`build.json` `inputs.marketplaces`), where its ref points now (`git ls-remote`, or
  `git rev-parse HEAD` for a local checkout). An unreachable marketplace is "unverified", not stale.

## What a config root can't do

A compiled root is Claude's user scope and Codex's user layer, so:

- Claude: a repo's own `.claude/settings.json` or `settings.local.json` sits above the root and can
  override `outputStyle`, `model`, `modelSettings` and other single values (`hats run` holds the model
  and effort to the model band); lists such as
  permissions merge. Output styles don't reach subagents other than forks. Claude doesn't publish
  its system prompt, so the hat can add to it but not replace it from a root.
- Codex: a trusted project's `.codex/` layer can override root values the same way. Replacing
  Codex's built-in instructions (`model_instructions_file`) is possible but not used.
- Managed (enterprise) settings win over everything, by design.
- Rebuilds only touch files the compiler wrote (listed in `build.json`) or that were kept in the hat. A file of yours at a path a
  layer needs is moved to `out/<hat>/replaced/`, with a soft finding; anything else in a root,
  like the launcher's bookkeeping links, stays. A host that is no longer built loses its folder; what no build wrote in
  it is moved there too. Nothing moves back by itself.
