/**
 * Where real sessions go: into the hats' own home, where another hat can resume them, with
 * nothing written to the person's own homes. Skipped like hats.e2e.test.ts.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listSessions } from '../../src/launcher/state.ts';
import { CLAUDE, CODEX, readLog, run, startWorld, type World } from './world.ts';

const HOSTS = [
  { host: 'claude' as const, bin: CLAUDE, own: '.claude', kept: 'claude-code', transcripts: 'projects', resume: (id: string) => ['--resume', id] },
  { host: 'codex' as const, bin: CODEX, own: '.codex', kept: 'codex', transcripts: 'sessions', resume: (id: string) => ['resume', id] },
];

for (const { host, bin, own, kept, transcripts, resume } of HOSTS) {
  describe.skipIf(!bin)(`the session home on ${host}`, () => {
    let world: World;
    beforeAll(async () => {
      world = await startWorld();
      await mkdir(join(world.home, own));
      await writeFile(join(world.home, '.claude.json'), JSON.stringify({ projects: { [world.work]: { hasTrustDialogAccepted: true } } }));
      const skill = join(world.home, '.agents', 'skills', 'my-own-skill');
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, 'SKILL.md'), '---\nname: my-own-skill\ndescription: Mine\n---\nMine\n');
    }, 30_000);
    afterAll(async () => {
      world?.stub.kill();
      if (world && !process.env.AGENT_HATS_E2E_KEEP) await rm(world.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    const ids = async (home: string) =>
      (await readdir(join(home, transcripts), { recursive: true })).filter((f) => f.endsWith('.jsonl') && !f.includes('subagents'));
    /** What the model was sent with this prompt. */
    const sent = async (prompt: string) => JSON.stringify((await readLog(world)).findLast((e) => JSON.stringify(e.body).includes(prompt))?.body);
    const launch = async (hat: string | string[], prompt: string, flags: string[] = [], args: string[] = []) => {
      const res = run(world, host, hat, prompt, flags, undefined, args);
      expect(res.code, res.output).toBe(0);
      return (await listSessions(join(world.state, 'agent-hats')))[0]?.hostSessionId as string;
    };

    it('resumes a session in another hat and writes nothing to your own homes', async () => {
      const before = await readFile(join(world.home, '.claude.json'), 'utf8');
      const id = await launch('code-reviewer', 'remember the word ALPHA');
      expect(await sent('ALPHA')).not.toContain('my-own-skill');
      await launch('pm', 'what was the word', [], resume(id));
      expect(await sent('what was the word')).toContain('remember the word ALPHA');
      expect(await sent('what was the word')).toContain('## Hat: pm');
      expect(await ids(join(world.state, 'agent-hats', 'home', kept))).toEqual([expect.stringContaining(id)]);
      expect(await readdir(join(world.home, own))).toEqual([]);
      expect(await readFile(join(world.home, '.claude.json'), 'utf8')).toBe(before);
    }, 60_000);

    // Codex's `resume` has no headless form to pass through.
    it.skipIf(host === 'codex')('opens a session in another hat with hats resume --hat, on a model that hat accepts', async () => {
      const id = await launch('code-reviewer', 'remember the word CHARLIE');
      await launch(['resume', id, '--hat', 'pm'], 'what was the third word');
      const body = await sent('what was the third word');
      expect(body).toContain('remember the word CHARLIE');
      expect(body).toContain('## Hat: pm');
      // The first hat's instructions stay in the conversation. Claude Code says which ones replace them.
      expect(body.lastIndexOf('## Hat: pm')).toBeGreaterThan(body.lastIndexOf('## Hat: code-reviewer'));
      expect(body).toContain('replaces its earlier copy');
      expect(JSON.parse(body).model).toBe('claude-sonnet-5-5');
    }, 60_000);

    it('still resumes, in any hat, a session kept in your own home', async () => {
      const id = await launch('code-reviewer', 'remember the word BRAVO', ['--home', 'shared']);
      if (host === 'codex') expect(await sent('BRAVO')).toContain('my-own-skill');
      await launch('pm', 'what was the other word', [], resume(id));
      expect(await sent('what was the other word')).toContain('remember the word BRAVO');
      expect(await ids(join(world.home, own))).toEqual([expect.stringContaining(id)]);
    }, 60_000);
  });
}
