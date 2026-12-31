/**
 * Where real Claude Code sessions go: into the profiles' own home, where another profile can resume
 * them, with nothing written to the person's own. Skipped like profiles.e2e.test.ts.
 */
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE, readLog, run, startWorld, type World } from './world.ts';

describe.skipIf(!CLAUDE)('the session home on claude', () => {
  let world: World;
  beforeAll(async () => {
    world = await startWorld();
    await mkdir(join(world.home, '.claude'));
    await writeFile(join(world.home, '.claude.json'), JSON.stringify({ projects: { [world.work]: { hasTrustDialogAccepted: true } } }));
  }, 30_000);
  afterAll(async () => {
    world?.stub.kill();
    if (world && !process.env.AGENT_HATS_E2E_KEEP) await rm(world.base, { recursive: true, force: true });
  });

  const transcripts = async (claudeDir: string) => (await readdir(join(claudeDir, 'projects'), { recursive: true })).filter((f) => f.endsWith('.jsonl') && !f.includes('subagents'));
  const newest = async (known: string[]) => {
    const ids = (await readdir(join(world.state, 'agent-hats', 'sessions'))).map((f) => f.replace('.json', ''));
    return ids.find((id) => !known.includes(id)) as string;
  };
  /** Resumes `id` in the pm profile and returns what the model was sent. */
  const resumeInPm = async (id: string, prompt: string) => {
    const res = run(world, 'claude', 'pm', prompt, [], undefined, ['--resume', id]);
    expect(res.code, res.output).toBe(0);
    return JSON.stringify((await readLog(world)).findLast((e) => JSON.stringify(e.body).includes(prompt))?.body);
  };

  it('resumes a session in another profile and writes nothing to your own Claude home', async () => {
    const first = run(world, 'claude', 'code-reviewer', 'remember the word ALPHA');
    expect(first.code, first.output).toBe(0);
    const id = await newest([]);
    const sent = await resumeInPm(id, 'what was the word');
    expect(sent).toContain('remember the word ALPHA');
    expect(sent).toContain('## Profile: pm');
    expect(await transcripts(join(world.state, 'agent-hats', 'home', 'claude-code'))).toEqual([expect.stringContaining(id)]);
    expect(await readdir(join(world.home, '.claude'))).toEqual([]);
  }, 60_000);

  it('still resumes, in any profile, a session kept in your own home', async () => {
    const known = (await readdir(join(world.state, 'agent-hats', 'sessions'))).map((f) => f.replace('.json', ''));
    const first = run(world, 'claude', 'code-reviewer', 'remember the word BRAVO', ['--home', 'shared']);
    expect(first.code, first.output).toBe(0);
    const id = await newest(known);
    expect(await resumeInPm(id, 'what was the other word')).toContain('remember the word BRAVO');
    expect(await transcripts(join(world.home, '.claude'))).toEqual([expect.stringContaining(id)]);
  }, 60_000);
});
