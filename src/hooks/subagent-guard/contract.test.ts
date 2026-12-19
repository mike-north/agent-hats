/**
 * Early warning for host upgrades. The fixture half pins down what the guard assumes; the
 * capture half runs the same checks on real payloads when AGENT_HATS_HOOK_CAPTURES points at a
 * folder written by the capture hook (see README). Run it after every Claude Code or Codex
 * upgrade: if a host drops agent_id / agent_type from PreToolUse, it fails.
 */
import { describe, expect, it } from 'vitest';
import { checkCaptureSet, checkPayloadContract, PROBE_AGENT_TYPE, type PayloadEnvelope } from './contract.ts';
import { decide } from './runtime.mjs';
import { loadCaptures, loadFixtures, rules } from './test-helpers.ts';

const fixtures = loadFixtures();

describe('hook payload contract: fixtures', () => {
  it('has a main and a subagent fixture for each host', () => {
    for (const host of ['claude-code', 'codex'] as const) {
      expect(fixtures.filter((f) => f.host === host && f.role === 'main').length).toBeGreaterThan(0);
      expect(fixtures.filter((f) => f.host === host && f.role === 'subagent').length).toBeGreaterThan(0);
    }
  });

  it.each(fixtures.map((f) => [f.source!, f] as const))('%s meets the contract', (_name, env) => {
    expect(checkPayloadContract(env)).toEqual([]);
  });

  it.each(fixtures.map((f) => [f.source!, f] as const))('%s gets the decision its role implies', (_name, env) => {
    const type = env.payload.agent_type as string | undefined;
    const r = rules(env.host, type ? { [type]: { deny: ['*'] } } : {});
    expect(decide(env.payload, r).allow).toBe(env.role === 'main');
  });

  it('documents why the Codex fallback does not carry over to Claude', () => {
    const main = fixtures.find((f) => f.host === 'claude-code' && f.role === 'main')!;
    const sub = fixtures.find((f) => f.host === 'claude-code' && f.role === 'subagent')!;
    expect(sub.payload.transcript_path).toBe(main.payload.transcript_path);
  });
});

describe('hook payload contract: checks catch an upgrade that drops the fields', () => {
  const strip = (env: PayloadEnvelope, ...keys: string[]): PayloadEnvelope => {
    const payload = { ...env.payload };
    for (const k of keys) delete payload[k];
    return { ...env, payload };
  };
  for (const env of fixtures.filter((f) => f.role === 'subagent')) {
    it(`${env.source} without agent_type fails`, () => {
      expect(checkPayloadContract(strip(env, 'agent_type'))).not.toEqual([]);
    });
    it(`${env.source} without agent_id fails`, () => {
      expect(checkPayloadContract(strip(env, 'agent_id'))).not.toEqual([]);
    });
  }
  it('a capture set with no probe subagent fails', () => {
    const mains = fixtures.filter((f) => f.role === 'main').map(({ role: _r, ...rest }) => rest);
    expect(checkCaptureSet(mains).map((p) => p.problem).join('\n')).toMatch(/contract-probe/);
  });
  it('a capture set whose probe lost its fields fails', () => {
    const probe = fixtures.find((f) => f.host === 'codex' && f.role === 'subagent')!;
    const dropped = strip({ ...probe, payload: { ...probe.payload, agent_type: PROBE_AGENT_TYPE } }, 'agent_type', 'agent_id');
    expect(checkCaptureSet([{ ...dropped, role: undefined }])).not.toEqual([]);
  });
  it('a capture from an unknown host is reported, not a crash', () => {
    const env = fixtures[0]!;
    expect(checkCaptureSet([{ ...env, host: 'unknown' as never, role: undefined }])[0]?.problem).toMatch(/unknown host/);
  });
  it('a good capture set passes', () => {
    const set = fixtures.map((f) => ({
      ...f,
      role: undefined,
      payload: f.role === 'subagent' ? { ...f.payload, agent_type: PROBE_AGENT_TYPE } : f.payload,
    }));
    expect(checkCaptureSet(set)).toEqual([]);
  });
});

const capturesDir = process.env.AGENT_HATS_HOOK_CAPTURES;
describe.skipIf(!capturesDir)('hook payload contract: captured payloads', () => {
  it(`payloads in ${capturesDir} meet the contract`, () => {
    const captures = loadCaptures(capturesDir!);
    expect(captures.length).toBeGreaterThan(0);
    expect(checkCaptureSet(captures)).toEqual([]);
  });
});
