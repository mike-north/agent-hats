# Developing agent-hats (crawl)

- TypeScript, ESM only, Node 22.18+ (runs `.ts` directly through Node's type stripping), pnpm.
- Relative imports use the `.ts` extension (`import { x } from './y.ts'`). Erasable syntax only:
  no enums, namespaces or parameter properties (`tsconfig` enforces `erasableSyntaxOnly`).
- From a clean copy of this folder: `pnpm install --frozen-lockfile && pnpm test && pnpm typecheck`.
  `pnpm-lock.yaml` is committed here; node_modules never is. A dependency change updates package.json and the
  lockfile together.
- `pnpm test` runs Vitest. `pnpm typecheck` runs `tsc --noEmit`. `pnpm golden:update` rewrites
  golden files under `test/golden/`.
- `node src/cli.ts build --repo <hats repo> --out <dir>` runs the compiler; `node src/cli.ts run ...`
  the launcher.
- End to end against real hosts (skipped unless the binaries are named; no credentials, temp homes,
  a scripted local model server):
  `AGENT_HATS_E2E_CLAUDE_BIN=$(which claude) AGENT_HATS_E2E_CODEX_BIN=$(which codex) pnpm vitest run test/e2e/`
  Set `AGENT_HATS_E2E_KEEP=1` to keep the temp folders and the model request log.

## Modules

| Path | What it is |
| --- | --- |
| src/types.ts, src/core/, src/cli.ts, src/index.ts | the compiler (load, merge, write) and CLI |
| src/content/ | a layer's own skills, subagents, commands, hooks and MCP servers, placed as user-level content |
| src/keep/ | keeps what a session changed in a compiled root in the hat's folder, and records it |
| src/plugins/ | plugins: from aipm marketplaces and embedded in a layer |
| src/launcher/, src/sync/ | `hats run` / `hats resume` and state sync with the real home |
| src/hooks/subagent-guard/ | per-subagent tool limits as a generated PreToolUse hook |
| src/watch/ | trust watcher: carries host trust decisions back to the real home |
| src/recipes/blind-subject/ | `hats blind`: launch a hat in an empty home with memory off |
| dx-plugin/ | the dx-research plugin (blind-subject launch skill) |

Sibling modules plug into a build as a `BuildContributor` (see `src/types.ts`); `compile()` takes
`contributors: BuildContributor[]`.

## Layer folder conventions

Core reads `instructions.md`, `instructions.<host>.md`, `instructions.added.md`, `system-prompt.md`, `system-prompt.<host>.md`,
`settings.claude-code.json`, `settings.codex.toml`, `permissions.claude-code.json`, `rules.codex.rules`,
`rules/**/*.md` and `subagents.json` (carried raw on `LoadedLayer.subagents` for the subagent guard). src/content/ reads
`skills/`, `agents/`, `commands/`, `hooks/`, `scripts/` and `.mcp.json`; src/plugins/ reads `plugins/<name>/`. Every file in the folder counts
toward the layer's hash, except `.gitignore` and `changes.local.json`. Core also reads what sessions
changed: `settings.claude-code.local.json`, `settings.codex.local.toml` and `rules.codex.local.rules`, each last in its kind,
and `omit.local.json`. `src/core/omit.ts` applies omits: core to what a `LoadedLayer` holds, and a contributor asks
`ctx.hat.omits` about what it reads from the layer's folder itself.
`src/core/templates.ts` compiles `*.md.tmpl` files when a layer is loaded; `LoadedLayer.templates` has the results.

## Contributors

`src/contributors.ts` lists the sibling entry files the CLI loads. Each exports a factory
(`createPluginsContributor`, `createSubagentGuardContributor`, `createContentContributor`) or a ready contributor
(`pluginsContributor`, `subagentGuardContributor`).
