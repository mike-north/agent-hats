# src/plugins/ (crawl step 5)

Resolves each hat's `<plugin>@<marketplace>` against an aipm marketplace and installs it, together
with each layer's own plugin-shaped content, into the compiled Claude Code and Codex roots.

Wire it in with `createPluginsContributor({ cacheDir?, offline?, git? })` as a `BuildContributor`.

## What it does per host

| | Claude Code | Codex |
| --- | --- | --- |
| Registry read | `.claude-plugin/marketplace.json` | first of `.agents/plugins/marketplace.json`, `.agents/plugins/api_marketplace.json`, `.claude-plugin/marketplace.json`, `.cursor-plugin/marketplace.json` |
| Installed at | `.claude/agent-hats/plugins/<marketplace>/<plugin>/` | `.codex/plugins/cache/<marketplace>/<plugin>/<version>/` |
| Enabled by | `launch.pluginDirs` (launcher passes each as `--plugin-dir`) | `[plugins."<plugin>@<marketplace>"] enabled = true` (contributed settings) |
| Record | `.claude/agent-hats/plugins.lock.json` | `.codex/agent-hats/plugins.lock.json` |

Marketplaces come from `hats.config` `marketplaces`: `{ kind: 'local', path }` (relative to the hats
repo) or `{ kind: 'git', url, ref? }`, checked out under `$XDG_CACHE_HOME/agent-hats/marketplaces`.
The lock records the commit. `offline: true` uses the cached checkout as it is.

Generated plugins: a layer folder with `skills/`, `agents/`, `commands/`, `.mcp.json` or
`hooks/claude.yaml` (plus `hooks/` and `scripts/` alongside) becomes plugin `<hat>` or
`<profile>-profile` at marketplace `agent-hats`, version `0.0.0-h<layer hash 12>`. Hooks go through
the normalizer's `convertClaudeHooksYamlToJson` plus its payload adapter; skills go through
`projectPluginForHosts`; each host's result is checked with `validateClaudePlugin` /
`validateCodexPlugin`.

Embedded plugins: a layer's `plugins/<name>/` is a whole plugin that belongs to the hat. It keeps its
own manifest, name and version, and installs at marketplace `agent-hats` beside the generated ones. It
is source rather than a marketplace build, so it goes through the same hooks conversion, projection
and validation as a generated plugin. Hard findings: no manifest
(`embedded-plugin-manifest-invalid`), a manifest name that isn't the folder's
(`plugin-name-mismatch`), a link that leaves the hat (`embedded-plugin-unreadable`), and a name the
layer's own generated plugin already has (`embedded-plugin-name-taken`).

Merge: union in layer order; the nearest layer wins a plugin name (soft `plugin-shadowed`). Any
problem with one plugin is a hard finding for that host only.

## Checked against the hosts (Dec 18, 2026), and where it differs from crawl-design.md

1. **Codex version folder is not always `local`.** In Codex 0.179 (openai/codex `rust-v0.179.0`,
   `codex-utils-plugins/src/plugin_namespace.rs`, `codex-plugin-materialization/src/store.rs`) a root
   `plugin.json` with the Agent Plugins `$schema` wins over `.codex-plugin/plugin.json`. aipm writes
   one, so an aipm plugin installs under its manifest version (e.g. `0.1.0`; `1.0.0` if absent).
   `local` is only for legacy manifests without a version. The design's `.../local/` came from the
   0.171 eval scaffolding. Implemented as Codex does it.
2. **Codex ignores an aipm plugin's `hooks/hooks.json`.** In that Agent Plugins format Codex loads
   hooks only from the root manifest's `extensions["com.openai"].hooks` (a `hooks` field in
   `.codex-plugin/plugin.json` is dropped), and MCP servers only from `mcp.json`. Legacy plugins get
   `hooks/hooks.json` found by default. aipm's root `plugin.json` declares no extension, so hooks in
   aipm plugins don't run in Codex 0.179. Reported as soft `codex-hooks-not-declared` (and
   `codex-mcp-not-loaded`). From Codex's source and its loader tests; not run. The fix is one line in
   the root manifest: `"extensions": { "com.openai": { "hooks": "./hooks/hooks.json" } }`. A
   normalizer patch that makes `validateCodexPlugin` (and so `aipm validate`) report this is in
   `agent-hats/aipm-patches/`. Generated plugins have no root manifest, so they're unaffected.
3. **Codex's own install turns `commands/` into skills** for legacy plugins; installing by copying
   skips that. Soft `codex-commands-not-migrated`.
4. **aipm's build doesn't run `projectPluginForHosts`**, so a marketplace skill's `audience` (and,
   on Codex, `disable-model-invocation`) arrives unprojected. Decision 8 says install aipm's copy as
   it is, so this is reported (soft `marketplace-skill-unprojected`), not fixed here.
5. **Claude `--plugin-dir`** repeats and also takes a folder of plugins (2.1.265+);
   `CLAUDE_CODE_PLUGIN_DIRS` does the same from the environment (2.1.280+). Managed settings can turn
   both off, which fits decision 9 (enterprise wins) but means a managed machine may load none of
   these plugins. Plugins go under `.claude/agent-hats/plugins/`, not Claude's own `plugins/`.
6. **Codex also reads `.claude-plugin/marketplace.json`** when a marketplace has no Codex registry;
   the lookup mirrors that order.
7. **Codex offers no subagent for a plugin's `agents/*.md`.** Soft `codex-agents-not-loaded`, unless a
   layer declares the same name under `[agents.<name>]` in its Codex settings.
8. Not in crawl: registry entries with remote sources (github, url, git-subdir, npm) are a hard
   `plugin-source-unsupported` finding.

## Checked by running the hosts (Dec 18, sandbox)

- `hats build` on the fixture (`fixtures/hats-repo` + `fixtures/demo-market`) through core's CLI.
- Codex 0.179.0: `codex plugin add` into a scratch `CODEX_HOME` produced the same cache tree as
  agent-hats, byte for byte (`code-review/0.3.0`, `legacy-tool/local`), except Codex's
  `.codex-plugin/migrated-command-skills/` (item 3). `codex debug prompt-input` against the
  compiled `.codex` lists `code-review:review` and `legacy-tool:lint`; the generated
  `reviewer:notes` is hidden because its `disable-model-invocation` was projected to
  `allow_implicit_invocation: false`, and appears once that file is removed. `legacy-tool:lint`
  shows although it says `disable-model-invocation: true` (item 4).
- Claude Code 2.1.353: `claude --plugin-dir ... plugin list` with `CLAUDE_CONFIG_DIR` at the
  compiled `.claude` shows all three plugins loaded (as `<name>@inline`).
- Not run: whether Codex skips the aipm plugin's hooks (item 2 is from Codex source).

## Checked by running the hosts (Dec 31, sandbox)

Claude Code 2.1.358 and Codex 0.180.0, launched with `hats run` against the scripted model server, on
one hat with its own skill, subagent and MCP server, two embedded plugins (one with only a Claude
manifest, one with only a Codex manifest) and a plugin from each of two marketplaces:

- Both hosts offered every skill, and both the hat's and the embedded plugin's MCP tools.
- Claude Code offered both subagents (`<plugin>:<agent>`). Codex offered neither (item 7).
- Claude Code started one server for two plugins whose MCP entries had the same command and arguments.

## What this module expects of core

- Dependency `@ai-plugin-marketplace/normalizer ^0.3.0`.
- `remove` changes: this module emits them for folders it owns entirely (Claude plugin folder,
  each Codex plugin's cache entry) before its writes, and expects a remove to be recursive and a
  no-op when the path is absent.
- A git marketplace can move without any hat changing; the commit is in the lock but not in
  `inputsHash`.
