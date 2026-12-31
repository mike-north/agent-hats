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

## Build

```
node src/cli.ts build [profile ...] --repo <hats repo> [--out <dir>] [--catalog <file>] [--dry-run] [--json]
```

Output, per profile: `out/<profile>/.claude/{CLAUDE.md,settings.json}`,
`out/<profile>/.codex/{AGENTS.md,config.toml,rules/agent-hats.rules}` and `out/<profile>/build.json`.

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
- Settings: each host's own format. Objects deep merge, arrays concatenate (hooks from every hat all
  run), later scalars win. A scalar clash between hats is a soft `setting-conflict` finding for the
  curator; a clash the profile's top layer settles is not reported.
- Permissions: every rule concatenated as written (Claude `permissions.allow/ask/deny`, Codex
  `rules/agent-hats.rules`), never flattened. `build.json` `permissionSources` says which layer
  added each one.
- Model band: the profile's band intersected with each hat's; the first entry a host offers wins.
  Codex: `model` + `model_reasoning_effort` in config.toml. Claude: `model` in settings.json and the
  effort under `modelSettings.<model>.effortLevel`, because Claude ignores a top-level `effortLevel`
  in user settings for current models. `max` isn't accepted in any Claude settings file, so it goes
  to the launcher as `CLAUDE_CODE_EFFORT_LEVEL` (`build.json` `hosts.claude-code.launch.env`).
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
  override `model`, `outputStyle`, `modelSettings` and other single values; lists such as
  permissions merge. Output styles don't reach subagents other than forks. Claude doesn't publish
  its system prompt, so the profile can add to it but not replace it from a root.
- Codex: a trusted project's `.codex/` layer can override root values the same way. Replacing
  Codex's built-in instructions (`model_instructions_file`) is possible but not used.
- Managed (enterprise) settings win over everything, by design.
- Rebuilds only touch files the compiler wrote (listed in `build.json`); anything else in a root,
  like the launcher's bookkeeping links, stays. A host that is no longer built loses its folder.
