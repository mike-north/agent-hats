# subagent-guard

A generated PreToolUse hook that applies per-subagent tool limits in Claude Code and Codex. Fails
closed.

## Declaring limits

A hat or profile adds `subagents.json` to its folder:

```json
{
  "types": {
    "reviewer": {
      "claude-code": { "deny": ["Bash", "Edit", "Write"] },
      "codex": { "deny": ["Bash", "apply_patch"] }
    },
    "default": {},
    "general-purpose": {}
  }
}
```

- Keys are agent types as the host reports them in `agent_type` (a hat's own `agents/reviewer.md` is `reviewer`; Claude plugin agents look like
  `my-plugin:reviewer`). An empty entry means "allowed, no limits".
- Tool names are each host's own. `*` is a wildcard (`mcp__github__*`, or `*` for everything). In
  Codex, `Edit`/`Write` also cover `apply_patch` and `Agent` covers `spawn_agent`, like Codex matchers.
- Hats only add: types and deny lists are unions in wearing order.
- **Once any layer declares a type, every undeclared type is blocked outright.** The build gives a
  soft `subagent-guard-builtins-blocked` finding naming host built-ins (`general-purpose`, `Explore`,
  `Plan`, `statusline-setup`; Codex `default`) the profile left out. The baseline hat is the place
  to list the ones every profile should keep.
- A profile with no `subagents.json` anywhere gets no guard at all.

## What gets built

Per host root: `agent-hats/subagent-guard.mjs` (this folder's `runtime.mjs`, unchanged),
`agent-hats/subagent-guard.rules.json`, a PreToolUse hook on every tool (`matcher: "*"`), and
recording hooks for the canary below:

| | Claude Code (`settings.json`) | Codex (`config.toml`, `[[hooks.PreToolUse]]`) |
| --- | --- | --- |
| Command | `node "$CLAUDE_CONFIG_DIR/agent-hats/subagent-guard.mjs" PreToolUse` | `node "$CODEX_HOME/agent-hats/subagent-guard.mjs" PreToolUse \|\| exit 2` |
| Recording hooks | SubagentStart, SubagentStop, SessionEnd; never block | SubagentStart, SubagentStop with `\|\| true` |
| Script crash, node missing, timeout | `onFailure: "block"` (Claude 2.1.295+) | `\|\| exit 2` covers crash and missing node; timeout behavior undocumented |
| Block | exit 2, reason on stderr | exit 2, reason on stderr |
| Allow | exit 0, no output: no decision, normal permission flow | same |

The guard never approves anything. Rules live in a data file so the hook command stays the same
across rebuilds (Codex asks to trust a hook again when it changes).

## Who is calling, and what fail closed means

Fields observed Dec 18 on Claude Code 2.1.351 and Codex 0.178.0: a subagent's PreToolUse carries
`agent_id` and `agent_type` in both hosts (undocumented in Codex); the main agent's carries neither.

**Codex**
1. `agent_type` present: apply that type's rules; unknown type is blocked.
2. `agent_id` without `agent_type`: blocked.
3. Neither: main agent only if the transcript file name contains `session_id`; otherwise blocked
   (also when `transcript_path` is null). This fallback is untested against a real host; the
   capture check below tests it.

**Claude Code**
1. `agent_id` present: a subagent (or teammate). `agent_type` must be present and declared, or it's blocked.
2. No `agent_id`: main agent. A lone `agent_type` is the session's `--agent`, still the main agent.
3. There is no transcript fallback: a subagent's call reports the main agent's `transcript_path`.
   The dropped-field canary below covers that case at runtime instead.

Bad input in either host (not JSON, wrong event, no `tool_name` or `session_id`, a non-string
agent field) and an unreadable or invalid rules file are blocks.

## Dropped-field canary (both hosts)

The same script also runs on `SubagentStart` and `SubagentStop` (and `SessionEnd` in Claude) and
records per session which subagents are live, as small files under
`$AGENT_HATS_STATE_DIR` or `$XDG_STATE_HOME/agent-hats/subagent-guard/` (default
`~/.local/state/agent-hats/...`). Ids are hashed before they become file names. Those events only
record and always exit 0, because a failing `SubagentStop` can keep a subagent from stopping.

A PreToolUse call the fields say is the main agent's is then blocked when:
- a subagent in the session has been live for more than `graceSeconds` (45), and
- no call in the session has ever carried the agent fields.

The first subagent call that carries them marks the session as proven and the canary stands down
for it. In the normal case a background subagent makes its first tool call within seconds, so the
main agent keeps working. A start with no `agent_id` is still recorded and paired with a stop by
count. If the state folder can't be made or read, the PreToolUse call is blocked, so a broken
folder can't hide subagent starts. Records older than `maxLiveSeconds` (1800) count as stale.

What it still can't catch, or gets wrong:
- **Grace window:** in a session where no call has carried the fields yet, a field-less subagent
  call in its first 45 seconds passes as the main agent's.
- **No SubagentStart at all:** if a host stops firing it, or the hook is skipped (Codex trust),
  nothing is recorded and the canary is blind.
- **Quiet background subagent:** one that runs past 45 seconds without a tool call blocks the main
  agent's tool calls until it makes one or stops. The block message asks the model to retry.
- **Lost stop:** a subagent whose stop was never recorded (crash, interrupt) can block the main
  agent for up to 30 minutes, only in a session where no call has carried the fields.
- **Wrong fields:** a host that sends the fields but mislabels a call isn't detected.

In Codex the canary runs after the transcript check, as a second independent signal.

## Gaps that stay open

- **Codex hook trust.** Codex skips hooks it hasn't trusted, so an untrusted guard enforces nothing.
  Each Codex build carries a soft `subagent-guard-needs-codex-trust` finding. Hook trust is out of
  scope (crawl decision 6); trust it once in `/hooks`, or use the launcher's opt-in bypass.
- Hooks switched off by a layer (`disableAllHooks`, `features.hooks = false`) are a hard finding, so
  that host isn't built. Managed settings can still switch hooks off; that's the admin's call.
- Codex hosted tools (web search) and MCP Apps' direct calls don't go through PreToolUse.
- Codex timeout handling for PreToolUse is undocumented.

## Contract check (early warning for host upgrades)

`contract.test.ts` checks the fixtures in `fixtures/` (synthetic, shaped from the experiment) and,
when `AGENT_HATS_HOOK_CAPTURES` is set, real captured payloads. After a Claude Code or Codex upgrade:

1. Build a probe profile with `createSubagentGuardContributor({ capture: true })`. It needs a
   subagent type named `contract-probe` defined for each host and declared in `subagents.json`.
2. Run a session with `AGENT_HATS_HOOK_CAPTURE_DIR=<dir>` set. Have the main agent run one shell
   command, then spawn a `contract-probe` subagent that runs one.
3. `AGENT_HATS_HOOK_CAPTURES=<dir> pnpm test src/hooks/subagent-guard/contract.test.ts`

It fails if no `contract-probe` payload carries its fields, if a main-agent payload carries them,
or if the Codex transcript naming the fallback relies on stops holding. Copy good captures into
`fixtures/` (as `{ host, hostVersion, role, payload }`) to pin the new version.
