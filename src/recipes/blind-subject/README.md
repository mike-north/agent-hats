# Blind-subject recipe (crawl step 9)

```
hats blind <profile> --host claude|codex --cwd <study workspace> [--slot n] [--pass-env NAME]...
           [--trust-cwd] [--login per-root|shared-store] [--repo dir] [--out dir] [--no-rebuild] [--offline] [-- host args]
```

Until `src/cli.ts` dispatches `blind` here: `node src/recipes/blind-subject/cli.ts <profile> ...`.

Blind subjects = an empty home plus memory off. Each launch:

1. **Freshness** as `hats run` does, against your normal build output.
2. **A seat.** `$XDG_STATE_HOME/agent-hats/blind/<profile>/slot-<n>/`, the first free one (a lock
   file per seat; a dead holder's lock is taken over). Subjects can run side by side, one per seat.
3. **A fresh root.** The seat's `out/` and `home/` are emptied, then filled with `build.json` and
   the host's compiled files only (from `build.json` `files`), so no transcript, auto memory, cache
   or link from an earlier session is there.
4. **Memory off.** Claude: `autoMemoryEnabled: false` and `autoDreamEnabled: false` in the root's
   `settings.json`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `CLAUDE_CODE_DISABLE_ORG_MEMORY=1`.
   Codex: `[features] memories = false`, `external_agent_memory_import = false` (on by default in
   Codex 0.179) and `[memories] generate_memories = false`, `use_memories = false`. A profile that
   turned one of these on is overridden, with a line saying so.
5. **An empty HOME and a small env.** `HOME`, the XDG folders and `TMPDIR` point into the seat.
   From your shell only `PATH`, terminal and locale vars, proxy and CA-bundle vars and the
   `AGENT_HATS_*_BIN` pins pass, plus each `--pass-env NAME`. No bookkeeping links, no trust sync,
   no Codex SQLite home shared.
6. **Login per seat.** `per-root` login with the seat's own state folder: sign in once per seat;
   the seat path never changes, so Claude's Keychain entry (keyed to the config folder) holds.
   Before each launch the seat's `.claude.json` is cut back to account and first-run keys
   (`oauthAccount`, `userID`, `primaryApiKey`, `customApiKeyResponses`, onboarding, theme): no
   `projects`, no MCP servers, no approvals. `link-real` is refused. Or sign in with a key:
   `--pass-env ANTHROPIC_API_KEY`.
7. **After the session** the root and the subject's HOME move to
   `blind/<profile>/runs/<session>/{root,home,session.json}` for the investigator. Login links are
   dropped from the copy.

`--trust-cwd` marks the workspace trusted in the fresh root (off by default; trust lets the
workspace's own settings and hooks load).

## Checked on real hosts (Dec 18, this sandbox, Linux)

- Claude Code 2.1.353, `hats blind code-reviewer --host claude ... -- auth status`: config folder is
  the seat root, "not logged in" (nothing came from the real home), the real home unchanged.
  Claude's first-run keys (`firstStartTime`, `machineID`, ...) went into the seat's `.claude.json`
  and are dropped at the next launch.
- Codex 0.179, `hats blind security-reviewer --host codex ... -- features list`:
  `memories false`, `external_agent_memory_import false`.
- The memory setting and env names are in the Claude 2.1.353 binary; that they stop every kind of
  memory is not tested (it also has a "cloud memory" opt-in prompt, which a fresh seat hasn't
  accepted).

## Not confirmed

- **macOS with HOME moved.** Claude's Keychain lookup may not find the login keychain when `HOME`
  points elsewhere; Claude then keeps the login in the seat's `.credentials.json` (plaintext, mode
  0600, in the seat's state folder). One check on the Mac:
  `hats blind <profile> --host claude --cwd /tmp/ws -- auth status` twice, signing in between.
- What a subject with a shell can still reach: absolute paths elsewhere on the machine. Blindness
  that has to hold needs the seat to run as its own OS user, container or VM (DX write-up,
  finding 1).

## DX plugin

`pkg/dx-plugin/` is a local marketplace (`agent-hats-dx`) with one plugin, `dx-research`, whose
skill `launch-blind-subject` tells an investigator how to start subjects with this recipe and where
their transcripts land. A hat wears it with `plugins: ['dx-research@agent-hats-dx']` and a
`hats.config` marketplace entry `{ kind: 'local', path: '<path to pkg/dx-plugin>' }`;
`dx-plugin.test.ts` builds it for both hosts.
