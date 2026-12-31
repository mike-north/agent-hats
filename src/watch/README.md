# Trust watcher (crawl step 9)

While a `hats run` session is up, the launcher watches two files and keeps folder trust in step:

| Host | Shared file (separate home, the default) | With `--home shared` | Profile file |
| --- | --- | --- | --- |
| Claude | `<session home>/claude-code/.claude.json` | `~/.claude.json` (or `<real CLAUDE_CONFIG_DIR>/.claude.json`) | `<root>/.claude.json` |
| Codex | `<session home>/codex/config.toml` | `<real CODEX_HOME>/config.toml` | `<root>/config.toml` |

Each change runs one round: **trust grants back** (Claude `projects[<path>].hasTrustDialogAccepted`,
Codex `trust_level = "trusted"`; grants only, never a revoke, nothing else), then **the allowlist in**
(the same keys `hats run` copies at launch). The round is idempotent, so the watcher's own writes
settle after one more round that writes nothing. With a separate home your own file is read at launch
only, never watched or written.

- **Compare-and-swap writes (Claude).** Read, compute, read again just before the atomic rename,
  start over if the file moved. Claude rewrites both files while running. Codex edits go through the
  launcher's line-level editor, which refuses an edit that would change anything else.
- **Detection.** `fs.watch` on each file's folder (and a symlink target's folder) plus a 1 s stat
  poll, debounced 250 ms. The poll covers network file systems and renames that `fs.watch` misses.
- **Quiet during the session.** Problems (a file that doesn't parse, a refused Codex edit) are
  collected and printed after the host exits, with the folders written back, so nothing is printed
  over the host's screen.
- **Off switches.** `hats run --no-watch` keeps the launch/exit sync only. `--isolated` and
  `hats blind` sync no trust, so no watcher runs.

Not confirmed: whether a running Claude session picks up a trust entry that arrives in its file
mid-session, or keeps its in-memory copy until restart. If Claude writes its copy back without the
entry, the next round adds it again; a dialog may still show once in that session.
