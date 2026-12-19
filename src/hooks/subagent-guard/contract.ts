/**
 * The hook payload contract the guard relies on, as a checker. It is the early warning for a
 * host upgrade: if a new Claude Code or Codex version drops agent_id / agent_type from
 * PreToolUse (Codex never documented them there), these checks fail before a profile quietly
 * loses its limits.
 *
 * Two inputs:
 * - Labelled envelopes (fixtures/): role "main" or "subagent" is known.
 * - A capture set (files written by capture.mjs): no labels, so the capture procedure spawns
 *   one subagent of the probe type ("contract-probe") and the checker requires that type to
 *   show up with its fields.
 */
import type { HostId } from '../../types.ts';

export interface PayloadEnvelope {
  host: HostId;
  hostVersion?: string;
  /** Known for fixtures; absent for raw captures. */
  role?: 'main' | 'subagent';
  payload: Record<string, unknown>;
  /** Where the envelope came from, for messages. */
  source?: string;
}

export interface ContractProblem {
  source: string;
  problem: string;
}

/** Fields every PreToolUse payload must carry, per host (from the Dec 18 experiment and each host's docs). */
export const REQUIRED_FIELDS: Readonly<Record<HostId, readonly string[]>> = {
  'claude-code': ['session_id', 'transcript_path', 'cwd', 'hook_event_name', 'permission_mode', 'tool_name', 'tool_input', 'tool_use_id'],
  codex: ['session_id', 'turn_id', 'transcript_path', 'cwd', 'hook_event_name', 'model', 'permission_mode', 'tool_name', 'tool_input', 'tool_use_id'],
};

export const PROBE_AGENT_TYPE = 'contract-probe';

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? '';
}

function label(env: PayloadEnvelope): string {
  return env.source ?? `${env.host}${env.hostVersion ? ` ${env.hostVersion}` : ''} ${env.role ?? 'capture'}`;
}

/** Fields that do not depend on who is calling. */
function checkCommon(env: PayloadEnvelope): string[] {
  const problems: string[] = [];
  const p = env.payload;
  if (p.hook_event_name !== 'PreToolUse') problems.push(`hook_event_name is ${JSON.stringify(p.hook_event_name)}, not "PreToolUse"`);
  for (const field of REQUIRED_FIELDS[env.host]) {
    if (!(field in p)) problems.push(`missing ${field}`);
  }
  if (!nonEmptyString(p.session_id)) problems.push('session_id is not a non-empty string');
  if (!nonEmptyString(p.tool_name)) problems.push('tool_name is not a non-empty string');
  return problems;
}

/** Codex's main-agent fallback rests on this: the main agent's transcript is named after the session, a subagent's is not. */
function codexTranscriptProblems(env: PayloadEnvelope, role: 'main' | 'subagent'): string[] {
  const p = env.payload;
  if (!nonEmptyString(p.transcript_path) || !nonEmptyString(p.session_id)) {
    return role === 'main' ? ['main agent has no transcript_path; the guard will block every main-agent call'] : [];
  }
  const holds = fileName(p.transcript_path).includes(p.session_id);
  if (role === 'main' && !holds) return ["main agent's transcript file name does not contain session_id; the guard will block every main-agent call"];
  if (role === 'subagent' && holds) {
    return ["subagent's transcript file name contains session_id, so if the agent fields were ever dropped the guard could not tell it from the main agent"];
  }
  return [];
}

/** Checks one labelled envelope. */
export function checkPayloadContract(env: PayloadEnvelope): ContractProblem[] {
  const problems = checkCommon(env);
  const p = env.payload;
  if (env.role === 'subagent') {
    if (!nonEmptyString(p.agent_id)) problems.push('subagent call has no agent_id (host may have dropped it)');
    if (!nonEmptyString(p.agent_type)) problems.push('subagent call has no agent_type (host may have dropped it)');
  }
  if (env.role === 'main') {
    if (p.agent_id !== undefined && p.agent_id !== null) problems.push('main agent call carries agent_id; the guard would treat it as a subagent');
    if (env.host === 'codex' && p.agent_type !== undefined && p.agent_type !== null) {
      problems.push('main agent call carries agent_type; the guard would apply subagent rules to it');
    }
  }
  if (env.host === 'codex' && env.role) problems.push(...codexTranscriptProblems(env, env.role));
  return problems.map((problem) => ({ source: label(env), problem }));
}

/**
 * Checks raw captures for one or both hosts. For each host present, at least one payload must
 * come from a subagent of the probe type with both fields; every payload is classified the way
 * the guard classifies it and checked as such.
 */
export function checkCaptureSet(allCaptures: readonly PayloadEnvelope[], probeType = PROBE_AGENT_TYPE): ContractProblem[] {
  const problems: ContractProblem[] = [];
  const hosts = new Set(allCaptures.map((c) => c.host));
  // The dropped-field canary needs SubagentStart to fire with agent_id; check that when captured.
  for (const host of hosts) {
    const starts = allCaptures.filter((c) => c.host === host && c.payload.hook_event_name === 'SubagentStart');
    if (starts.length > 0 && !starts.some((c) => c.payload.agent_type === probeType && nonEmptyString(c.payload.agent_id))) {
      problems.push({ source: `${host} captures`, problem: `no SubagentStart payload for "${probeType}" carries agent_id; the dropped-field canary can't pair starts with stops` });
    }
  }
  const captures = allCaptures.filter((c) => c.payload.hook_event_name !== 'SubagentStart');
  for (const host of hosts) {
    if (!Object.hasOwn(REQUIRED_FIELDS, host)) {
      problems.push({ source: `${String(host)} captures`, problem: `unknown host ${JSON.stringify(host)}; the capture hook takes "claude-code" or "codex" as its argument` });
      continue;
    }
    const mine = captures.filter((c) => c.host === host);
    const probes = mine.filter((c) => c.payload.agent_type === probeType);
    if (probes.length === 0) {
      problems.push({
        source: `${host} captures`,
        problem: `no PreToolUse payload has agent_type "${probeType}". Either no ${probeType} subagent made a tool call, or ${host} stopped sending agent_type.`,
      });
    }
    for (const env of mine) {
      const p = env.payload;
      const hasId = nonEmptyString(p.agent_id);
      const hasType = nonEmptyString(p.agent_type);
      let role: 'main' | 'subagent';
      if (host === 'claude-code') role = hasId ? 'subagent' : 'main';
      else role = hasId || hasType ? 'subagent' : 'main';
      const classified = { ...env, role };
      if (host === 'claude-code' && !hasId && hasType && p.agent_type === probeType) {
        problems.push({ source: label(env), problem: `${probeType} call has agent_type but no agent_id; the guard would treat it as the main agent` });
      }
      problems.push(...checkPayloadContract(classified));
    }
  }
  return problems;
}
