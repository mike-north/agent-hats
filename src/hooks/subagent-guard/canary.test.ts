/**
 * The dropped-field canary: SubagentStart / SubagentStop records per session, so a field-less
 * call is blocked when a subagent has been live past the grace period and no call in the session
 * has ever carried agent_id. Runs main() with a temp state folder and a controlled clock.
 */
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HostId } from '../../types.ts';
import { canaryDecision, main, readSessionState, sessionDir, stateRoot, type GuardRules } from './runtime.mjs';
import { fixture } from './test-helpers.ts';

const S = 1000;

function setup(host: HostId, canary: GuardRules['canary'] | null = { graceSeconds: 45, maxLiveSeconds: 1800 }) {
  const dir = mkdtempSync(join(tmpdir(), 'canary-'));
  const rulesPath = join(dir, 'rules.json');
  const rules: GuardRules = { schema: 1, host, profile: 'p', types: { reviewer: { deny: ['Bash'] }, default: { deny: [] } } };
  if (canary) rules.canary = canary;
  writeFileSync(rulesPath, JSON.stringify(rules));
  const env = { AGENT_HATS_STATE_DIR: join(dir, 'state') };
  const mainCall = fixture(host, 'pretooluse-main').payload;
  const subCall = { ...fixture(host, 'pretooluse-subagent-reviewer').payload, tool_name: 'Read' };
  const run = (mode: string, payload: unknown, now: number) => main({ rulesPath, mode, readStdin: () => JSON.stringify(payload), env, now });
  const lifecycle = (event: string, extra: Record<string, unknown> = {}) => ({
    session_id: mainCall.session_id,
    hook_event_name: event,
    transcript_path: mainCall.transcript_path,
    cwd: mainCall.cwd,
    ...extra,
  });
  const stripped = { ...subCall };
  delete (stripped as Record<string, unknown>).agent_id;
  delete (stripped as Record<string, unknown>).agent_type;
  // In Claude a field-less subagent call reports the main transcript; for Codex use the main transcript too,
  // the case the transcript check alone would miss.
  (stripped as Record<string, unknown>).transcript_path = mainCall.transcript_path;
  return { run, lifecycle, mainCall, subCall, stripped, env, dir, sessionId: mainCall.session_id as string };
}

describe.each(['claude-code', 'codex'] as const)('canary on %s', (host) => {
  it('normal case: the main agent keeps working while a background subagent runs', () => {
    const t = setup(host);
    expect(t.run('SubagentStart', t.lifecycle('SubagentStart', { agent_id: 'sub-1', agent_type: 'reviewer' }), 0).code).toBe(0);
    expect(t.run('PreToolUse', t.mainCall, 5 * S).code).toBe(0); // inside the grace period
    expect(t.run('PreToolUse', t.subCall, 20 * S).code).toBe(0); // the subagent's first call carries the fields
    expect(t.run('PreToolUse', t.mainCall, 600 * S).code).toBe(0); // proven: no more checks this session
    expect(t.run('PreToolUse', { ...t.subCall, tool_name: 'Bash' }, 601 * S).code).toBe(2); // limits still apply
  });

  it('dropped fields: field-less calls are blocked once a subagent is past the grace period', () => {
    const t = setup(host);
    t.run('SubagentStart', t.lifecycle('SubagentStart', { agent_id: 'sub-1', agent_type: 'reviewer' }), 0);
    expect(t.run('PreToolUse', t.stripped, 10 * S).code).toBe(0); // the grace-period leak
    const blocked = t.run('PreToolUse', t.stripped, 50 * S);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toMatch(/"reviewer" subagent has been running for 50s/);
    expect(t.run('PreToolUse', t.mainCall, 51 * S).code).toBe(2); // the main agent is blocked too: it can't be told apart
    t.run('SubagentStop', t.lifecycle('SubagentStop', { agent_id: 'sub-1', agent_type: 'reviewer' }), 60 * S);
    expect(t.run('PreToolUse', t.mainCall, 61 * S).code).toBe(0); // no live subagent, nothing to confuse it with
  });

  it('still arms when SubagentStart itself lost the fields, pairing anonymous starts and stops', () => {
    const t = setup(host);
    t.run('SubagentStart', t.lifecycle('SubagentStart'), 0);
    t.run('SubagentStart', t.lifecycle('SubagentStart'), 1 * S);
    expect(t.run('PreToolUse', t.mainCall, 50 * S).code).toBe(2);
    t.run('SubagentStop', t.lifecycle('SubagentStop'), 55 * S);
    expect(t.run('PreToolUse', t.mainCall, 56 * S).code).toBe(2); // one still live
    t.run('SubagentStop', t.lifecycle('SubagentStop'), 57 * S);
    expect(t.run('PreToolUse', t.mainCall, 58 * S).code).toBe(0);
  });

  it('ignores a record past maxLive as stale', () => {
    const t = setup(host, { graceSeconds: 45, maxLiveSeconds: 120 });
    t.run('SubagentStart', t.lifecycle('SubagentStart', { agent_id: 'sub-1', agent_type: 'reviewer' }), 0);
    expect(t.run('PreToolUse', t.mainCall, 100 * S).code).toBe(2);
    expect(t.run('PreToolUse', t.mainCall, 121 * S).code).toBe(0);
  });

  it('blocks when the state folder cannot be used', () => {
    const t = setup(host);
    writeFileSync(join(t.dir, 'state'), 'not a folder');
    const res = t.run('PreToolUse', t.mainCall, 0);
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/session records/);
  });

  it('lifecycle events never fail, whatever the input', () => {
    const t = setup(host);
    expect(main({ rulesPath: '/nonexistent', mode: 'SubagentStop', readStdin: () => '{}', env: t.env }).code).toBe(0);
    expect(main({ rulesPath: join(t.dir, 'rules.json'), mode: 'SubagentStart', readStdin: () => 'not json', env: t.env }).code).toBe(0);
    writeFileSync(join(t.dir, 'state'), 'not a folder');
    expect(t.run('SubagentStart', t.lifecycle('SubagentStart', { agent_id: 'x' }), 0).code).toBe(0);
  });

  it('keeps sessions apart and cleans up', () => {
    const t = setup(host);
    t.run('SubagentStart', t.lifecycle('SubagentStart', { agent_id: 'sub-1' }), 0);
    expect(t.run('PreToolUse', { ...t.mainCall, session_id: 'other-session', transcript_path: '/x/other-session.jsonl' }, 100 * S).code).toBe(0);
    t.run('SessionEnd', t.lifecycle('SessionEnd'), 101 * S);
    const dir = sessionDir(stateRoot(t.env), host, 'p', t.sessionId);
    if (host === 'claude-code') expect(() => readdirSync(dir)).toThrow();
  });

  it('is off without a canary block in the rules', () => {
    const t = setup(host, null);
    t.run('SubagentStart', t.lifecycle('SubagentStart', { agent_id: 'sub-1' }), 0);
    expect(t.run('PreToolUse', t.stripped, 100 * S).code).toBe(0);
  });
});

describe('canaryDecision', () => {
  const rules: GuardRules = { schema: 1, host: 'claude-code', profile: 'p', types: {}, canary: { graceSeconds: 10, maxLiveSeconds: 100 } };
  it.each([
    ['proven', { proven: true, live: [{ startedAt: 0 }] }, 50, true],
    ['no live subagent', { proven: false, live: [] }, 50, true],
    ['inside grace', { proven: false, live: [{ startedAt: 45 * S }] }, 50 * S, true],
    ['past grace', { proven: false, live: [{ startedAt: 0 }] }, 50 * S, false],
    ['stale', { proven: false, live: [{ startedAt: 0 }] }, 100 * S, true],
  ])('%s', (_l, state, now, allow) => {
    expect(canaryDecision(state, rules, now).allow).toBe(allow);
  });
  it('reads a session folder with no records as empty', () => {
    expect(readSessionState(join(tmpdir(), 'no-such-canary-dir'))).toEqual({ proven: false, live: [] });
  });
});
