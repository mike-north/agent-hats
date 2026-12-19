// agent-hats subagent guard: a PreToolUse hook for Claude Code and Codex.
//
// Copied as-is into a compiled profile at <root>/agent-hats/subagent-guard.mjs, next to the
// rules file subagent-guard.rules.json that agent-hats writes for that host. Plain ESM with
// no dependencies, because it runs from the compiled root under whatever `node` is on PATH.
//
// Contract with the host: exit 0 with no output means "no decision" (the normal permission
// flow applies; this hook never approves anything). Exit 2 with the reason on stderr blocks
// the call in both hosts. Every failure path (bad input, missing or bad rules file, a bug)
// ends in exit 2, so the guard fails closed. The generated hook command adds the rest:
// Claude's `onFailure: "block"`, and `|| exit 2` in Codex, for when node itself can't run.
//
// Who is calling (fields observed Dec 18, 2026 with Claude Code 2.1.351 and Codex 0.178.0):
// - A subagent's call carries agent_id and agent_type in both hosts. Codex does not document
//   them on PreToolUse.
// - The main agent's call carries neither (Claude: agent_type alone appears when the session
//   was started with --agent; that is still the main agent).
// - Codex fallback when both are missing: main agent only if the transcript file name holds
//   the session_id. This does not work in Claude, where a subagent's call reports the main
//   agent's transcript_path, so it has no such fallback.
// - Dropped-field canary (both hosts): the same script, run on SubagentStart / SubagentStop /
//   SessionEnd, records which subagents are live per session. A call with no agent fields is
//   blocked when a subagent has been live longer than the grace period and no call in the
//   session has ever carried agent_id: then the host is probably not sending the fields, and
//   the call can't be told apart from a subagent's. See the module README for what it misses.
//
// Usage: node subagent-guard.mjs <PreToolUse|SubagentStart|SubagentStop|SessionEnd>
// Only PreToolUse ever exits non-zero. The others record state and always exit 0, because a
// non-zero SubagentStop can keep a subagent from stopping.

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

export const RULES_FILENAME = 'subagent-guard.rules.json';

/** Codex matcher aliases (Codex docs: apply_patch also matches Edit and Write, spawn_agent matches Agent). */
const CODEX_ALIASES = { apply_patch: ['Edit', 'Write'], spawn_agent: ['Agent'] };

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deny(reason) {
  return { allow: false, reason: `agent-hats subagent guard: ${reason}` };
}

const ALLOW = Object.freeze({ allow: true });

/** Reads an optional string field. Returns { ok, value }; ok is false when present but not a non-empty string. */
function optionalString(input, key) {
  const value = input[key];
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value === 'string' && value.length > 0) return { ok: true, value };
  return { ok: false, value: undefined };
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** True when a deny pattern covers this tool name. `*` is a wildcard; anything else is exact. */
export function patternMatches(pattern, toolName, host) {
  const names = [toolName];
  if (host === 'codex' && Object.hasOwn(CODEX_ALIASES, toolName)) names.push(...CODEX_ALIASES[toolName]);
  const test = pattern.includes('*') ? (name) => globToRegExp(pattern).test(name) : (name) => name === pattern;
  return names.some(test);
}

function fileName(path) {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

/** Checks the rules object written by agent-hats. Returns an error message, or undefined. */
export function checkRules(rules) {
  if (!isObject(rules)) return 'rules file does not hold a JSON object';
  if (rules.schema !== 1) return `rules file has schema ${JSON.stringify(rules.schema)}, expected 1`;
  if (rules.host !== 'claude-code' && rules.host !== 'codex') return `rules file names unknown host ${JSON.stringify(rules.host)}`;
  if (!isObject(rules.types)) return 'rules file has no "types" object';
  if (rules.canary !== undefined) {
    const c = rules.canary;
    const okNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (!isObject(c) || !okNumber(c.graceSeconds) || !okNumber(c.maxLiveSeconds)) {
      return 'rules "canary" must be { "graceSeconds": number, "maxLiveSeconds": number }';
    }
  }
  for (const [type, entry] of Object.entries(rules.types)) {
    if (!isObject(entry) || !Array.isArray(entry.deny) || !entry.deny.every((p) => typeof p === 'string' && p.length > 0)) {
      return `rules for agent type "${type}" must be { "deny": [non-empty strings] }`;
    }
  }
  return undefined;
}

function applyTypeRules(rules, agentType, toolName) {
  if (!Object.hasOwn(rules.types, agentType)) {
    return deny(`subagent type "${agentType}" is not declared by profile "${rules.profile}", so all its tool calls are blocked.`);
  }
  for (const pattern of rules.types[agentType].deny) {
    if (patternMatches(pattern, toolName, rules.host)) {
      return deny(`subagent type "${agentType}" may not use ${toolName} in profile "${rules.profile}" (rule "${pattern}").`);
    }
  }
  return ALLOW;
}

/**
 * The field-based decision, plus who the call was taken to come from: 'main' or 'subagent'
 * (undefined when the input was rejected before that). Pure.
 */
export function classify(input, rules) {
  const rulesError = checkRules(rules);
  if (rulesError) return deny(rulesError);
  if (!isObject(input)) return deny('hook input is not a JSON object.');
  if (input.hook_event_name !== 'PreToolUse') return deny(`expected a PreToolUse event, got ${JSON.stringify(input.hook_event_name)}.`);
  if (typeof input.tool_name !== 'string' || input.tool_name.length === 0) return deny('hook input has no tool_name.');
  if (typeof input.session_id !== 'string' || input.session_id.length === 0) return deny('hook input has no session_id.');

  const agentId = optionalString(input, 'agent_id');
  const agentType = optionalString(input, 'agent_type');
  if (!agentId.ok) return deny('hook input has an agent_id that is not a non-empty string.');
  if (!agentType.ok) return deny('hook input has an agent_type that is not a non-empty string.');
  const tool = input.tool_name;
  const asSubagent = (decision) => ({ ...decision, caller: 'subagent' });
  const asMain = { allow: true, caller: 'main' };

  if (rules.host === 'claude-code') {
    // agent_id marks a subagent (or teammate). agent_type alone is the main session's --agent.
    if (agentId.value === undefined) return asMain;
    if (agentType.value === undefined) return asSubagent(deny('a subagent call carries agent_id but no agent_type, so its tool limits cannot be applied.'));
    return asSubagent(applyTypeRules(rules, agentType.value, tool));
  }

  // Codex.
  if (agentType.value !== undefined) return asSubagent(applyTypeRules(rules, agentType.value, tool));
  if (agentId.value !== undefined) return asSubagent(deny('a subagent call carries agent_id but no agent_type, so its tool limits cannot be applied.'));
  const transcript = input.transcript_path;
  if (typeof transcript !== 'string' || transcript.length === 0) {
    return deny('the call has no agent_type and no transcript_path, so it cannot be confirmed as the main agent.');
  }
  if (!fileName(transcript).includes(input.session_id)) {
    return deny("the call has no agent_type and its transcript is not the session's own, so it cannot be confirmed as the main agent.");
  }
  return asMain;
}

/**
 * The whole field-based decision. Pure: hook input (parsed stdin) and the rules object in,
 * { allow } or { allow: false, reason } out. Allow means "no decision", never an approval.
 * The canary (session state) is applied on top of this by main().
 */
export function decide(input, rules) {
  const { caller: _caller, ...decision } = classify(input, rules);
  return decision;
}

// ---------------------------------------------------------------------------
// Dropped-field canary: per-session records of live subagents
// ---------------------------------------------------------------------------

/** Short stable file-safe key for an id the host gave us (never used as a path as-is). */
export function keyOf(id) {
  return createHash('sha256').update(String(id)).digest('hex').slice(0, 32);
}

/** Root of the guard's state: $AGENT_HATS_STATE_DIR, else $XDG_STATE_HOME/agent-hats, else ~/.local/state/agent-hats. */
export function stateRoot(env = process.env) {
  if (env.AGENT_HATS_STATE_DIR) return join(env.AGENT_HATS_STATE_DIR, 'subagent-guard');
  const base = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(base, 'agent-hats', 'subagent-guard');
}

export function sessionDir(root, host, profile, sessionId) {
  return join(root, keyOf(`${host}\0${profile}`), keyOf(sessionId));
}

/**
 * Reads one session's records. Throws on any error except a missing folder.
 * Files: start-<key>.json, stop-<key>.json, proven (a call carried agent_id).
 * Starts with no agent_id are start-anon-<random>.json and are paired with stop-anon-* by count.
 */
export function readSessionState(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { proven: false, live: [] };
    throw error;
  }
  const proven = names.includes('proven');
  const stops = new Set(names.filter((n) => n.startsWith('stop-') && !n.startsWith('stop-anon-')).map((n) => n.slice(5)));
  const starts = [];
  const anonStarts = [];
  for (const name of names) {
    if (!name.startsWith('start-')) continue;
    const record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    const entry = { agentType: typeof record.agentType === 'string' ? record.agentType : undefined, startedAt: Number(record.startedAt) || 0 };
    if (name.startsWith('start-anon-')) anonStarts.push(entry);
    else if (!stops.has(name.slice(6))) starts.push(entry);
  }
  const anonStops = names.filter((n) => n.startsWith('stop-anon-')).length;
  anonStarts.sort((a, b) => a.startedAt - b.startedAt);
  return { proven, live: [...starts, ...anonStarts.slice(anonStops)] };
}

/**
 * Canary decision for a call the fields say is the main agent's. Pure.
 * state: { proven, live: [{ agentType?, startedAt }] }; now in ms.
 */
export function canaryDecision(state, rules, now) {
  if (!rules.canary || state.proven) return ALLOW;
  const graceMs = rules.canary.graceSeconds * 1000;
  const maxLiveMs = rules.canary.maxLiveSeconds * 1000;
  // Past maxLive a record is taken as stale (a subagent whose stop was never recorded).
  const suspects = state.live.filter((s) => now - s.startedAt >= graceMs && now - s.startedAt < maxLiveMs);
  if (suspects.length === 0) return ALLOW;
  const oldest = suspects.reduce((a, b) => (a.startedAt <= b.startedAt ? a : b));
  const secs = Math.round((now - oldest.startedAt) / 1000);
  const what = oldest.agentType ? `a "${oldest.agentType}" subagent` : 'a subagent';
  return deny(
    `${what} has been running for ${secs}s in this session and no tool call has carried agent_id yet, ` +
      "so this call can't be told apart from a subagent's. Retry once the subagent has made a tool call or finished. " +
      'If this keeps happening, the host may have stopped sending agent_id; run the contract check.',
  );
}

function writeOnce(path, content) {
  try {
    writeFileSync(path, content, { flag: 'wx' });
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error;
  }
}

/** Records a lifecycle event. Never throws. */
export function recordLifecycle(event, input, { root, profile, host, now = Date.now() }) {
  try {
    if (!isObject(input) || typeof input.session_id !== 'string' || input.session_id.length === 0) return;
    const dir = sessionDir(root, host, profile, input.session_id);
    if (event === 'SessionEnd') {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    mkdirSync(dir, { recursive: true });
    const id = optionalString(input, 'agent_id');
    const type = optionalString(input, 'agent_type');
    const name = id.ok && id.value !== undefined ? keyOf(id.value) : `anon-${now}-${randomBytes(4).toString('hex')}`;
    if (event === 'SubagentStart') {
      writeOnce(join(dir, `start-${name}.json`), JSON.stringify({ agentType: type.ok ? type.value : undefined, startedAt: now }));
      pruneOldSessions(root, now);
    } else if (event === 'SubagentStop') {
      writeOnce(join(dir, `stop-${name}.json`), JSON.stringify({ stoppedAt: now }));
    }
  } catch {
    // Recording must never get in the way of the session.
  }
}

const PRUNE_AFTER_MS = 7 * 24 * 3600 * 1000;
function pruneOldSessions(root, now) {
  try {
    for (const profileKey of readdirSync(root)) {
      for (const sessionKey of readdirSync(join(root, profileKey))) {
        const dir = join(root, profileKey, sessionKey);
        if (now - statSync(dir).mtimeMs > PRUNE_AFTER_MS) rmSync(dir, { recursive: true, force: true });
      }
    }
  } catch {
    // Best effort.
  }
}

/** PreToolUse with the canary: field decision, then session records. Any state error is a block. */
export function decideWithState(input, rules, { root, now = Date.now() }) {
  const { caller, ...base } = classify(input, rules);
  if (!rules.canary || caller === undefined) return base;
  let dir;
  try {
    dir = sessionDir(root, rules.host, rules.profile, input.session_id);
    // Making the folder here proves the state root is writable, so a broken root can't hide
    // subagent starts (SubagentStart can't block, so it can't report a failed write).
    mkdirSync(dir, { recursive: true });
    if (caller === 'subagent') {
      // Any call carrying the agent fields shows the host sends them in this session.
      writeOnce(join(dir, 'proven'), '');
      return base;
    }
    if (!base.allow) return base;
    return canaryDecision(readSessionState(dir), rules, now);
  } catch (error) {
    return deny(`cannot use the guard's session records in ${dir ?? root}: ${error && error.message ? error.message : String(error)}`);
  }
}

export const EVENTS = ['PreToolUse', 'SubagentStart', 'SubagentStop', 'SessionEnd'];

/**
 * Runs the hook: stdin in, exit code out. For PreToolUse every error is a block; the other
 * events record state and always return 0.
 */
export function main({ rulesPath, mode = 'PreToolUse', readStdin = () => readFileSync(0, 'utf8'), env = process.env, now = Date.now() } = {}) {
  if (mode !== 'PreToolUse') {
    try {
      if (EVENTS.includes(mode)) {
        const rules = JSON.parse(readFileSync(rulesPath, 'utf8'));
        if (!checkRules(rules)) {
          recordLifecycle(mode, JSON.parse(readStdin()), { root: stateRoot(env), profile: rules.profile, host: rules.host, now });
        }
      }
    } catch {
      // Never block a lifecycle event.
    }
    return { code: 0, stderr: '' };
  }
  let result;
  try {
    let rules;
    try {
      rules = JSON.parse(readFileSync(rulesPath, 'utf8'));
    } catch (error) {
      result = deny(`cannot read rules file ${rulesPath}: ${error.message}`);
    }
    if (!result) {
      let input;
      try {
        input = JSON.parse(readStdin());
      } catch (error) {
        result = deny(`hook input is not valid JSON: ${error.message}`);
      }
      if (!result) result = decideWithState(input, rules, { root: stateRoot(env), now });
    }
  } catch (error) {
    result = deny(`unexpected error: ${error && error.message ? error.message : String(error)}`);
  }
  if (result.allow) return { code: 0, stderr: '' };
  return { code: 2, stderr: `${result.reason}\n` };
}

function runningAsScript() {
  try {
    return import.meta.url.startsWith('file:') && process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (runningAsScript()) {
  const here = dirname(fileURLToPath(import.meta.url));
  const { code, stderr } = main({ rulesPath: join(here, RULES_FILENAME), mode: process.argv[2] ?? 'PreToolUse' });
  if (stderr) process.stderr.write(stderr);
  process.exitCode = code;
}
