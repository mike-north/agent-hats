import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverCodexSession } from './codex-sessions.ts';

const MAIN = '01a28aff-7fc7-70a3-9cac-fef53e571e2a';
const SUB = '01a28aff-80dc-78a3-b06a-ec387c53e3ba';

async function rollout(dir: string, id: string, extra: Record<string, unknown>, at: string): Promise<void> {
  const meta = { type: 'session_meta', payload: { id, session_id: MAIN, timestamp: at, cwd: '/work', ...extra } };
  await writeFile(join(dir, `rollout-2026-12-18T21-12-10-${id}.jsonl`), `${JSON.stringify(meta)}\n`);
}

describe('discoverCodexSession', () => {
  // Shapes from a Codex 0.179.0 run in which the main agent spawned a `reviewer` subagent.
  it('ignores a subagent rollout written in the same window', async () => {
    const sessions = await mkdtemp(join(tmpdir(), 'codex-sessions-'));
    const day = join(sessions, '2026', '12', '18');
    await mkdir(day, { recursive: true });
    await rollout(day, MAIN, { source: 'exec', thread_source: 'user' }, '2026-12-18T21:12:09.934Z');
    await rollout(
      day,
      SUB,
      { parent_thread_id: MAIN, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: MAIN, agent_role: 'reviewer' } } } },
      '2026-12-18T21:12:10.210Z',
    );
    const match = await discoverCodexSession({
      sessionsDir: sessions,
      cwd: '/work',
      startedAt: new Date('2026-12-18T21:12:09.800Z'),
      endedAt: new Date('2026-12-18T21:12:11.000Z'),
    });
    expect(match).toEqual({ id: MAIN, source: 'discovered', candidates: [MAIN] });
  });
});

describe('discoverCodexSession, back-to-back sessions', () => {
  it('prefers the only thread that started after the launch over one inside the slack', async () => {
    const sessions = await mkdtemp(join(tmpdir(), 'codex-sessions-'));
    const day = join(sessions, '2026', '12', '18');
    await mkdir(day, { recursive: true });
    await rollout(day, SUB, { source: 'exec', thread_source: 'user' }, '2026-12-18T21:12:07.000Z');
    await rollout(day, MAIN, { source: 'exec', thread_source: 'user' }, '2026-12-18T21:12:09.934Z');
    const match = await discoverCodexSession({
      sessionsDir: sessions,
      cwd: '/work',
      startedAt: new Date('2026-12-18T21:12:09.800Z'),
      endedAt: new Date('2026-12-18T21:12:11.000Z'),
    });
    expect(match.id).toBe(MAIN);
    expect(match.source).toBe('discovered');
  });
});
