# Launcher and sync (crawl steps 6 and 7)

```
hats run <hat> --host claude|codex [--account name | --no-account] [--login per-root|link-real|shared-store] [--home separate|shared|<folder>] [--isolated]
         [--no-rebuild] [--offline] [--allow-history-cleanup] [--codex-bypass-hook-trust] [--repo dir] [--out dir] [--cwd dir] [-- host args]
hats resume [session] [--hat <other hat>] [--account name] [-- host args]      hats resume --list
```

`src/cli.ts` dispatches `run` and `resume` here (`hats run ...`); `node src/launcher/cli.ts run ...`
also works.

## What a launch does

1. **A ready build** (`src/core/ensure-built.ts`, the launcher's only tie to building). What was changed in the root since its build is kept in the hat first (`src/keep/README.md`). Then `checkFreshness`; when the layers changed, `build()` with the default contributors.
   If the repo can't be read but a build exists, it uses the build and says so. `--no-rebuild`
   skips the check.
2. **Missing build.** No root for the host: one line from `build.json` and exit code 3, e.g.
   `Hat "security-reviewer" has no Claude Code build: claude-code offers none of the hat's
   band (gpt-6.1-sol at xhigh) ... (no-acceptable-model). It is built for Codex.`
3. **Links** (login first, then the session home, below), never deleting data: a real file in a link's place
   is adopted when the target is missing and set aside otherwise. After the session, a file a host
   wrote over its link (temp file + rename) is treated as newest, moved to the target, and the link
   restored.
4. **Trust in**, from your own config, then from the session home's. Claude: an allowlist from
   `.claude.json` into the hat's. Codex: `[projects."<path>"] trust_level` entries into the
   compiled `config.toml`.
5. **The layers' MCP servers** (Claude). Written into the hat's `.claude.json`, where Claude keeps a
   user's own, so a project's server of the same name still wins. `hat-mcp-servers.json` beside that
   file records which ones came from layers. One the layers drop is removed unless it was changed since.
   One you save there yourself goes in the hat after the session (`src/keep/README.md`), so the next build
   brings it. One that can't go there, such as another account's
   server of the same name, stays as it is. One that was never compared is kept in that record and put back when the
   layers drop theirs, with a note each time. Claude started on the
   root without `hats run` doesn't get later changes to them.
6. **Start the host** with `CLAUDE_CONFIG_DIR` / `CODEX_HOME` set to the root's real path (same
   string every time: Claude keys its Keychain entry to it). Ambient `CLAUDE_CONFIG_DIR`,
   `CODEX_HOME`, `CODEX_SQLITE_HOME` are scrubbed. Also set: `AGENT_HATS_HAT`, `_HOST`,
   `_SESSION`, `_REAL_CLAUDE_DIR`, `_REAL_CODEX_HOME` (so a nested `hats run` finds the real homes).
   Claude gets `--plugin-dir` per `launch.pluginDirs`, then `launch.args`, then `--session-id <uuid>`
   unless your args pick a session or run a subcommand. Codex gets `launch.args`, then
   `--dangerously-bypass-hook-trust` only with `--codex-bypass-hook-trust`. A hat with a model band
   also gets a model and effort (below).
7. **On exit.** Restore links, keep what the session changed in the hat (`src/keep/README.md`), write trust granted in this session back to the session home (trust key only, false -> true only), find
   the Codex session id (rollout whose `session_meta` cwd and time match), save the record to
   `$XDG_STATE_HOME/agent-hats/sessions/<id>.json`. A config file that can't be parsed, read or
   written by then costs a note; `hats run` still returns the host's exit code. For Claude, print what else changed in the
   hat's `.claude.json` (below).

`hats resume` reruns the same hat and host in the recorded folder with `--resume <id>`
(Claude) or `resume <id>` (Codex). It doesn't replay your old args or the bypass flag.
`--hat` takes another hat instead, with its own root and sign-in. A session's account carries over;
one without an account goes to the other hat's usual sign-in. It refuses an `--isolated` session.

## Holding a launch to the model band

A hat can state the models and efforts it accepts (`modelBand`). Then every conversation, a resumed
one too, starts on one of them (`model-band.ts`):

- **Asked for on the command line** (`--model`, `--effort`, `--fallback-model`, `--settings`; Codex's
  `-m`, `--effort`, `-c model=...`, `-c model_reasoning_effort=...`, `-c review_model=...`, `--oss`): used when accepted. Otherwise
  nothing starts, and the line says what the hat accepts. These go after `--`.
- **Asked for by the repo's settings or your environment:** used when accepted, as the host would.
  Otherwise passed over, with a note.
- **Else** the hat's own: what was last picked in a session, or the band's first entry the host offers.

`opus` and the like stand for the band's model of that family. The result is passed as `--model` and
`--effort`, or `-c` for Codex, which beat a repo's settings. Claude gets one `--settings` as well when
settings hold an effort variable (`CLAUDE_CODE_EFFORT_LEVEL`), fallback models or a model mapping
(`modelOverrides`) outside the band, and for `--worktree`, whose settings aren't known yet; it
includes your own `--settings`; when that was a file, it goes in a private temporary file that is
removed when the session ends, so a session handed to another process
(`--bg`, `--tmux`) that needs one isn't started.

Only the start is held. `/model` and `/effort` work as usual during a session. Not covered: subagents
with a model of their own, managed settings, a provider's own model id that
`modelOverrides` maps to (a repo's gets a note), fallback models or a mapping that only
a new worktree's checkout has, and sessions that a host's subcommand starts, such as
`claude remote-control`.

## Where sessions are kept

Every hat links to a **session home**, so a session started in one hat resumes in another.

| `--home`, or `home` in `hats.config` | Sessions are in | Your own Claude and Codex homes |
| --- | --- | --- |
| `separate` (default) | `$XDG_STATE_HOME/agent-hats/home/{claude-code,codex}`, for all hats | read for folder trust and onboarding, never written |
| a folder: `./x`, `~/x`, `/x` | `<folder>/{claude-code,codex}`; a relative one starts at the hats repo in `hats.config`, at your folder on the command line | the same |
| `shared` | your own homes: hats see your sessions and you see theirs | written: sessions, history, folder trust |
| `--isolated` | a folder per hat, account and output folder: `$XDG_STATE_HOME/agent-hats/isolated/…`, or `accounts/<account>/isolated/…` there | not read or written; no folder trust is synced, and what it grants stays in the hat |

The first of these decides: `--home` or `--isolated`, the home of the session you resume, `hats.config`,
`separate`. "The session you resume" includes `hats run <other hat> -- --resume <id>`, when `<id>`
is a session `hats` recorded. A recorded session is looked up by its transcript, so one resumed with the
wrong `--home` is still found the next time.

| Host | In the session home | Per root |
| --- | --- | --- |
| Claude | `projects/` (transcripts and auto memory), `history.jsonl`, `file-history/`, `paste-cache/` | `sessions/` (running-session markers), `backups/`, everything else Claude writes |
| Codex | `sessions/`, `archived_sessions/`, `history.jsonl`; SQLite state (memories too) via `CODEX_SQLITE_HOME` | `log/`, `shell_snapshots/`, `installation_id`, `skills/.system`, everything else |

- **Changing the home moves no data.** Sessions stay where they were written and `hats resume` opens
  them there. The first launch after a hat moves away from your own homes says where its earlier
  sessions are; `hats resume --list` marks them "(in your own home)". Claude's `/resume` picker shows
  only the current home, and auto memory written in the other home isn't loaded.
- **Earlier `--isolated` sessions** that were kept in the root move to the hat's isolated home at
  its next launch; ones that went to your own homes stay there. `hats resume` finds both.
- **One home at a time per hat.** A launch that would switch the home of a hat stops while a
  Claude session of that hat is open. This isn't checked for Codex. A session that ends doesn't move
  the links of one started since in another home.
- **Trust that couldn't be written back** (a broken config file, a killed launcher) stays in the hat
  that granted it; other hats ask again.
- **Your own Codex skills.** Codex reads `~/.agents/skills` in every root. Unless the home is `shared`, the
  launcher turns each skill there off for the session, with Codex's `skills.config` setting passed as
  `-c`; your folder isn't changed. A skill that is also the project's or the hat's (a link to the
  same file) stays on; the launcher takes the project from the folder you start in, `-C`, and the folder
  of a session `hats` recorded when you resume it by id. Skills in your home folder count as yours even when it is a git repository. One
  you add during the session shows up in it, a `-c skills.config=…` of your own replaces the launcher's,
  and with more skills than fit in one argument (about 1,000) or more than 5,000 folders, a note says
  that yours may be shown.
- `--login link-real` is the exception to "never written": it exists to use, and renew, your own login.

### Check before Claude starts

Claude deletes transcripts, checkpoints and pastes older than `cleanupPeriodDays` (default 30) soon
after a session starts, in every project. Those folders are shared, so a hat session deletes
none of them:

- The launcher sets the period to 36,500 days in the root's `settings.json` and passes it with
  `--settings`, which also beats the settings of the project you run in.
- With your own `--settings`, Claude would ignore the launcher's. The launch stops with exit code 4
  unless yours sets `cleanupPeriodDays` to at least 36500 (with `--allow-history-cleanup`, to at
  least the session home's period).
- If the session home's `settings.json` can't be read, `--allow-history-cleanup` stops the launch too.
- With `--home shared` it says how many transcripts your normal Claude is due to delete, so you can
  raise the period first.
- `--allow-history-cleanup` lets the session clean up with the period in the session home's
  `settings.json` (Claude's 30 days when it sets none).

Not covered: managed settings, which outrank everything here, and sessions you start with a Claude
subcommand such as `claude agents` in a project whose own settings shorten the period.

## Login strategies

Login is per host and swappable (`--login`, or `AGENT_HATS_LOGIN_CLAUDE` / `AGENT_HATS_LOGIN_CODEX`).

| Strategy | Claude | Codex |
| --- | --- | --- |
| `per-root` (default) | Login files kept in `$XDG_STATE_HOME/agent-hats/login/<hat>/claude-code/` (`.credentials.json`, `.claude.json`) and linked in; Keychain entry keyed to the root's stable path. Sign in once per hat. | `auth.json` kept in `.../login/<hat>/codex/` and linked in. With the keyring store, an entry per CODEX_HOME if Codex keys it that way. Sign in once per hat. |
| `link-real` | Links the real `.credentials.json`. Only shares a login that is a file (Linux, Windows, or macOS after a Keychain write failure). | Links the real `auth.json`. Works with `cli_auth_credentials_store = "file"`. Tested on 0.179. |
| `shared-store` | Not offered: Claude keys its Keychain entry per config folder. | Links nothing; for a keyring entry every CODEX_HOME shares. |

### Claude accounts

- **`--account name`** picks the account: first the flag, then `AGENT_HATS_ACCOUNT`, then
  `hats.<name>` and `default` in `$XDG_CONFIG_HOME/agent-hats/accounts.json`. With none of them,
  the hat's own sign-in is used. The file lists every name, so a typo is refused. A default applies
  to every Claude hat, so one you signed in to before you set it asks for a new sign-in; the old one
  stays. `--no-account`, or `null` for the hat in `hats`, uses the hat's own. A file that can't be
  read stops new Claude launches, because the launcher then can't tell which account you meant.
- **Sign-ins.** Claude keeps one sign-in per config folder, so there is one for each hat, account and
  machine. Each expires on its own, and using Claude doesn't extend it
  (`hats run <hat> --host claude -- auth status --text` shows when).
- **Where it lives.** An account gets its own root, `<out>/.accounts/<account>/<hat>/`, and its
  own login files, `$XDG_STATE_HOME/agent-hats/accounts/<account>/login/<hat>/claude-code/`.
  `hats build <hat> --account <name>` builds that root ahead of time; a launch builds it when it is
  missing or stale. `hats build` without it builds the plain root, whatever the defaults say.
  `--no-rebuild` uses the account's root as it is, even when the layers changed.
- **Shell credentials.** With an account, variables Claude puts ahead of `/login` (`ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, the cloud provider switches and the rest of
  `OVERRIDING_AUTH_ENV` in `accounts.ts`) are left out of the session, and named. The same set by the
  hat itself, or `apiKeyHelper`, is named and left as it is.
- **Resume** stays on the account the session ran on, whatever the defaults say now. `--account`
  or `--no-account` moves it, after a warning that the whole conversation goes to that account. Transcripts are
  shared, so this works across accounts. An `--isolated` session can't move.
- **Claude's own ways to resume** see every account's transcripts, because those are shared. With
  `-- --continue` or `-- --resume`, the launcher warns that the conversation goes to the sign-in you
  launched on, if `accounts.json` lists any account. It can't warn about `/resume` inside a session.

A name is only a label: the launcher can't tell whether you signed in to the account you meant, so
it prints the email Claude last recorded there. It needs the `per-root` strategy. On a Mac, Claude keeps each
folder's sign-in in the Keychain, keyed to the folder's path; that is from Claude's docs, not
tested here. Codex has no accounts here: `--account` is refused and defaults are ignored.

### Remote Control

`remoteControl: true` on a layer says its Claude sessions need Remote
Control. The build lists the layers that asked in `build.json` (`remoteControl`). For those hats:

- **Sign-in.** Remote Control needs a claude.ai `/login` sign-in; API keys and `claude setup-token`
  tokens don't work. The launcher says what that costs whenever it finds no sign-in recorded.
- **Shell credentials** are left out as above, even with no account named.
- **Other settings that turn Remote Control off** are named, not changed: a custom
  `ANTHROPIC_BASE_URL`, `ANTHROPIC_UNIX_SOCKET`, the variables that stop feature-flag fetching, and
  in the layers' own settings any of these, `apiKeyHelper` or `disableRemoteControl`. It doesn't look
  at the project's settings, your own `--settings`, managed settings or `~/.config/anthropic`.

`hats blind` ignores accounts and this option.

### Picking a Codex login strategy: the throwaway CODEX_HOME test

Run on a Mac where Codex signs in with a hardware key:

```
mkdir -p ~/hats-test/codex-home
CODEX_HOME=~/hats-test/codex-home codex login status
ls ~/.codex/auth.json
grep cli_auth_credentials_store ~/.codex/config.toml
```

- **Throwaway home says "Logged in" with nothing in it** -> the keyring entry is shared by every
  CODEX_HOME: `shared-store`.
- **"Not logged in", and `~/.codex/auth.json` exists** -> your login is a file: `link-real`
  (confirm with `ln -s ~/.codex/auth.json ~/hats-test/codex-home/auth.json` and the same status
  command).
- **"Not logged in", and no `~/.codex/auth.json`** -> the keyring entry is keyed per CODEX_HOME:
  keep `per-root` and sign in once per hat, like Claude. The alternative,
  `cli_auth_credentials_store = "file"` plus `link-real`, puts a plaintext token on disk.
- **macOS asks to allow Keychain access** -> that is the Keychain item's access list, which names
  the app that created it (your belief that it's bound to the signed Codex executable fits this).
  It's about which `codex` binary runs, not about CODEX_HOME, so the launcher can't change it:
  run the same `codex` the login was made with (`AGENT_HATS_CODEX_BIN` pins it), or allow it once.

Then a `codex exec "say hi"` in the throwaway home confirms a request goes through, not only the
status line.

## Sync details

- Claude reads `<CLAUDE_CONFIG_DIR>/.claude.json` (an older non-empty `.config.json` in the folder
  wins). Without `CLAUDE_CONFIG_DIR`, `~/.claude.json` beside `~/.claude`.
- Copied in: `hasCompletedOnboarding`, `lastOnboardingVersion`, `theme`, and per project
  `hasTrustDialogAccepted`, `hasCompletedProjectOnboarding`, `projectOnboardingSeenCount`,
  `hasClaudeMdExternalIncludesApproved`. Booleans only grant, counters only grow.
- Never copied from your real file: `mcpServers` (top level and per project), `enabledMcpjsonServers`,
  `disabledMcpjsonServers`, `enableAllProjectMcpServers`, `allowedTools`, `oauthAccount`, `userID`,
  `customApiKeyResponses`, `bypassPermissionsModeAccepted`, and anything else not listed above.
- Writes go through symlinks (a dotfiles-managed `~/.claude.json` stays a link) and keep the
  file's mode. The real Codex `config.toml` is edited line by line, never re-serialized; each edit
  is checked by parsing, and an edit that would change anything else is refused and reported.
- Trust syncs at launch and exit, and while the session runs: the trust watcher
  (`src/watch/README.md`) writes a grant made in the session to the session home right away and
  brings in one made in another hat (or, with `--home shared`, in your normal setup). `--no-watch` turns the watcher off for one launch.
- **Changes a session makes to `.claude.json`** (`src/sync/claude-json-changes.ts`). Claude keeps
  configuration, approvals, account details and its own state in this one file. The launcher reads
  the hat's copy before the host starts and again after it exits, and prints the net difference
  by kind, for example:

  ```
  hats: changed in this hat's .claude.json while the session ran (apart from MCP servers the hat keeps, none of it was copied to your layers or your own config):
  hats:   configuration: MCP server "github" added for all folders
  hats:   configuration: leftArrowOpensAgents set to false
  hats:   approval: allowedTools: 2 entries added in /work/app
  ```

  It is a report only: the file stays as Claude left it, and nothing is written to your layers or
  your own config beyond the trust grants above and the MCP servers that `src/keep/` puts in the hat. State (counters, tips, caches, last-session
  numbers) is not printed, so an ordinary session prints nothing. A key it doesn't know is named as
  not recognized. Values are never printed, apart from true/false for the documented global config
  keys: a changed MCP server shows which fields differ (`env`, `headers`, ...), and lists whose
  entries could hold a secret show a count. Allowlisted keys that match your own file are left out.
  A `theme` that differs from your own is marked, because the next launch copies yours back in.
  Two sessions of one hat share the file, so each can report the other's changes. This runs
  with `--no-watch` and `--isolated` too, and not for `hats blind`.
- `hats blind` (`src/recipes/blind-subject/README.md`) is the stronger `--isolated`: a fresh root
  per launch in a seat, an empty HOME, memory off, a small env, transcripts archived per run.
