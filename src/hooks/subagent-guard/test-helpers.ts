import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostId, LoadedLayer } from '../../types.ts';
import type { PayloadEnvelope } from './contract.ts';
import type { GuardRules } from './runtime.mjs';

export const FIXTURES_DIR = new URL('./fixtures/', import.meta.url);

export function loadFixtures(): PayloadEnvelope[] {
  const out: PayloadEnvelope[] = [];
  for (const host of ['claude-code', 'codex'] as const) {
    const dir = new URL(`${host}/`, FIXTURES_DIR);
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
      const env = JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as PayloadEnvelope;
      out.push({ ...env, source: `fixtures/${host}/${name}` });
    }
  }
  return out;
}

export function fixture(host: HostId, name: string): PayloadEnvelope {
  const env = loadFixtures().find((f) => f.source === `fixtures/${host}/${name}.json`);
  if (!env) throw new Error(`no fixture ${host}/${name}`);
  return env;
}

export function rules(host: HostId, types: GuardRules['types']): GuardRules {
  return { schema: 1, host, profile: 'test-profile', types };
}

/** Reads capture files (written by capture.mjs) from a folder. */
export function loadCaptures(dir: string): PayloadEnvelope[] {
  return readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()
    .map((name) => {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { host: HostId; payload: Record<string, unknown> };
      return { host: raw.host, payload: raw.payload, source: join(dir, name) };
    });
}

/** A LoadedLayer in a temp folder, with an optional subagents.json. */
export function layer(name: string, subagents?: unknown, settings: Partial<LoadedLayer['settings']> = {}): LoadedLayer {
  const dir = mkdtempSync(join(tmpdir(), `layer-${name}-`));
  if (subagents !== undefined) writeFileSync(join(dir, 'subagents.json'), typeof subagents === 'string' ? subagents : JSON.stringify(subagents));
  return {
    kind: 'hat',
    name,
    dir,
    hash: name,
    plugins: [],
    instructions: { shared: '', 'claude-code': '', codex: '' },
    settings: { 'claude-code': {}, codex: {}, ...settings },
    permissions: { 'claude-code': { allow: [], ask: [], deny: [] }, codex: '' },
  };
}
