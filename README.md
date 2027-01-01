# agent-hats

Compose **hats** (mixins that only add) into an **agent profile**, and compile each profile into
config roots for Claude Code (`.claude`) and Codex (`.codex`). A harness gets a root only when it
offers a model in the profile's model band; `build.json` says why when it doesn't.

For making skills and plugins work across hosts, see aipm (`ai-plugin-marketplace/tools`).
agent-hats composes those plugins, with root-level config, into per-role config roots.

## A hats repo

```
hats.config.ts                 optional: marketplaces for plugin references, where sessions are kept
hats/<name>/hat.ts             defineHat({...}) (or hat.json / hat.mjs / hat.js)
hats/<name>/instructions.md    optional fragment; also instructions.claude-code.md, instructions.codex.md
hats/<name>/settings.claude-code.json, settings.codex.toml
hats/<name>/permissions.claude-code.json, rules.codex.rules
hats/<name>/rules/**/*.md      rules files in Claude Code's format, optionally scoped with `paths`
hats/<name>/skills/, agents/, commands/, hooks/claude.yaml or hooks/hooks.json, scripts/, .mcp.json
                               the hat's own content, loaded like your user-level configuration
hats/<name>/plugins/<plugin>/  whole plugins that are part of the hat, each under its own name
profiles/<name>/profile.ts     defineProfile({ hats: ['baseline', ...], modelBand: [...], ...top layer })
```

```ts
import { defineProfile } from 'agent-hats';

export default defineProfile({
  name: 'pm',
  hats: ['baseline', 'avoid-coding', 'product-manager'],
  modelBand: [
    { model: 'claude-sonnet-5-5', effort: 'medium' },
    { model: 'gpt-6.1-sol', effort: 'medium' },
  ],
  instructions: 'You shape specs and plans for the agent-hats repo.',
});
```

## What a hat can contain

A hat looks like a user-level configuration folder: its skills, rules, subagents, commands, hooks,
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
| Settings | `settings.claude-code.json`, `settings.codex.toml` | yes | yes |
| Embedded plugins | `plugins/<plugin>/` | yes | yes |
| Marketplace plugins | `plugins: ['<plugin>@<marketplace>']` | yes | yes |

A profile folder can hold all of these too.

Against the project you work in, a hat's content has the precedence yours would. In Claude Code a
hat's skill beats a project skill of the same name, and a project's subagent or MCP server beats the
hat's.

Hooks, MCP servers, skills, subagents and commands can point at the hat's own `hooks/` and `scripts/`
with `${HAT_ROOT}`, for example `sh "${HAT_ROOT}/scripts/check.sh"`. `${CLAUDE_PLUGIN_ROOT}` works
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
node src/cli.ts build [profile ...] --repo <hats repo> [--out <dir>] [--catalog <file>] [--dry-run] [--json]
```

Output, per profile: `out/<profile>/.claude/{CLAUDE.md,settings.json,rules/agent-hats/,skills/,agents/,commands/}`,
`out/<profile>/.codex/{AGENTS.md,config.toml,rules/agent-hats.rules,skills/,agents/}` and `out/<profile>/build.json`.

## Changes you make while wearing a profile

Add a skill, install a plugin, save an approval or change a setting in Claude Code or Codex as you
always do. It works right away, and agent-hats keeps it in the profile you are wearing: the next build
has it, and no hat and no other profile does. Nothing asks you about it.

`hats run` finds these changes by comparing the config root with what the last build wrote, after the
session and before each build. `hats build` does too.

- Skills, subagents, commands, rules files and text added to CLAUDE.md or AGENTS.md go into the
  profile's folder, beside what you wrote there. Editing a hat's skill, subagent or command gives the
  profile a version of its own.
- Settings, plugins, approvals and Codex's MCP servers go into `settings.claude-code.local.json`,
  `settings.codex.local.toml` and `rules.codex.local.rules` there. They can hold secrets, so agent-hats
  adds them, and `.env` files, to a `.gitignore` in that folder.
- So does a model or effort you pick with `/model`, if the profile's model band accepts it. One it
  doesn't accept lasts for that session and isn't saved; `hats run` says so.
- `changes.local.json` lists what was changed, where it landed and which hats it could move to.

**Not kept past the next rebuild:** removing something a hat brings (hats only add; turning a plugin
off does work), and editing a hat's instructions or rules in place. `hats run` says so, and an edited
file is copied to `out/<profile>/replaced/` first.
Details: `src/keep/README.md`.

## Run

```
hats run <profile> --host claude|codex [--account name] [--repo dir] [--out dir] [--home where] [--codex-bypass-hook-trust] [-- host args]
hats resume [session] [-- host args]      hats resume --list
```

Rebuilds when the hats changed, points the host at the compiled root (`CLAUDE_CONFIG_DIR` /
`CODEX_HOME`), links its login and session home, then starts `claude` or `codex` with
the plugin dirs and launch args from `build.json`. Profiles keep their sessions in one home of their
own, so you can resume a session in another profile while your normal Claude and Codex history stays
as it is; `--home shared` or `home: 'shared'` in `hats.config` uses your normal homes instead. Pick `--out` (or `AGENT_HATS_OUT`) once and
keep it: Claude keys its login to the config folder's path. After a Claude session, `hats run` lists
the MCP servers, settings and approvals the session changed in the profile's `.claude.json`. Details: `src/launcher/README.md`.

### Remote Control and Claude accounts

A hat, or a profile's own layer, can say that its Claude sessions need
[Remote Control](https://code.claude.com/docs/en/remote-control), which steers a running session
from claude.ai or the Claude app:

```ts
export default defineHat({ name: 'orchestrated', remoteControl: true });
```

It's off by default, and one layer saying `true` is enough for the profile. It states a need; you
still start Remote Control yourself. **It costs sign-ins:** Remote Control only works with a
`/login` sign-in, and Claude keeps one for each config folder, so you sign in separately
for each profile, account and machine. Two such profiles on two accounts and two machines are eight
sign-ins. Each one expires, and you then make it again.

In return, you can choose the account when you launch. List your names for them in
`~/.config/agent-hats/accounts.json`, on your machine only. It holds no credentials:

```json
{ "accounts": ["work", "personal"], "default": "personal", "profiles": { "pm": "work" } }
```

```
hats run pm --host claude --account work
```

A profile without the option keeps one sign-in of its own, and `--account` refuses it.

## Example: PM and code reviewer

`examples/pm-and-reviewer/` is a complete hats repo: eight hats, the `pm` and `code-reviewer`
profiles from the pressure test, and a local aipm-shaped marketplace with two plugins. Both
profiles build for both hosts:

```
node src/cli.ts build --repo examples/pm-and-reviewer --out /tmp/hats-out
node src/cli.ts run code-reviewer --host claude --repo examples/pm-and-reviewer --out /tmp/hats-out
```

`test/e2e/profiles.e2e.test.ts` launches each profile in real Claude Code and Codex against a
scripted local model server (`test/e2e/stub-model.mjs`, no credentials) and checks what the hosts
send: model and effort, instructions, plugin skills, approval rules, and the subagent guard
blocking Bash for the reviewer subagent.

## Merge rules (crawl)

- Hats only add. Layers apply in wearing order; the profile's top layer is last.
- Instructions: each layer's fragment under a `## Hat: <name>` / `## Profile: <name>` heading.
- Rules files: every layer's, side by side, in folders numbered by wearing order
  (`rules/agent-hats/02-<hat>/`). None replaces another. The numbers only keep layers apart: Claude
  Code loads the folders in no set order, so don't rely on a later rule beating an earlier one.
- Skills, subagents, commands and MCP servers: a union; when two layers bring the same name, the later
  layer's is used as a whole and a soft `hat-content-replaced` finding says so, unless the profile's own
  folder settled it.
- Plugins: a union; when two layers bring the same plugin name, the later layer's wins and a soft
  `plugin-shadowed` finding says so.
- Settings: each host's own format. Objects deep merge, arrays concatenate (hooks from every hat all
  run), later scalars win. A scalar clash between hats is a soft `setting-conflict` finding for the
  curator; a clash the profile's top layer settles is not reported.
- Permissions: every rule concatenated as written (Claude `permissions.allow/ask/deny`, Codex
  `rules/agent-hats.rules`), never flattened. `build.json` `permissionSources` says which layer
  added each one.
- Model band (`modelBand`): the models and efforts to accept, in order of preference; the first entry
  a host offers is the one to start with. It is optional. The profile's own band counts; without one,
  that of the last hat that has one; without any, every model is accepted and settings decide as usual.
  `hats run` holds each launch to it, whatever the repo you work in asks for (`src/launcher/README.md`).
  Codex: `model` + `model_reasoning_effort` in config.toml. Claude: `model` in settings.json and the
  effort under `modelSettings.<model>.effortLevel`, because Claude ignores a top-level `effortLevel`
  in user settings for current models. `max` isn't accepted in any Claude settings file, so
  only `hats run` sets it.
- System prompt (`systemPrompt`, `system-prompt*.md`): added to the host's own prompt, never
  replacing it. Claude: a custom output style `output-styles/agent-hats-<profile>.md` selected with
  `outputStyle`, with `keep-coding-instructions` from the profile (default true). Codex:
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
  its system prompt, so the profile can add to it but not replace it from a root.
- Codex: a trusted project's `.codex/` layer can override root values the same way. Replacing
  Codex's built-in instructions (`model_instructions_file`) is possible but not used.
- Managed (enterprise) settings win over everything, by design.
- Rebuilds only touch files the compiler wrote (listed in `build.json`) or that were kept in the profile. A file of yours at a path a
  hat needs is moved to `out/<profile>/replaced/`, with a soft finding; anything else in a root,
  like the launcher's bookkeeping links, stays. A host that is no longer built loses its folder; what no build wrote in
  it is moved there too. Nothing moves back by itself.
