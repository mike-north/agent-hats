/** Which of the person's own skills a Codex launch turns off, and which stay. Temp homes only. */
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { copyFixtureRepo, FIXTURE_CATALOG } from '../../test/helpers.ts';
import { ownSkillsOff } from './codex-skills.ts';
import { prepareLaunch } from './run.ts';
import { saveSession } from './state.ts';

async function world(...skills: string[]) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'hats-skills-')));
  const home = join(base, 'home');
  const cwd = join(base, 'repo', 'app');
  await mkdir(cwd, { recursive: true });
  await mkdir(join(base, 'repo', '.git'));
  const write = async (path: string) => {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), '---\nname: x\ndescription: x\n---\n');
  };
  for (const skill of skills) await write(join('home/.agents/skills', skill, 'SKILL.md'));
  const root = join(base, 'root');
  const off = async (options: { platform?: NodeJS.Platform; cwd?: string; resumedCwd?: string; args?: string[] } = {}) => {
    const { args, notes } = await ownSkillsOff({ userHome: home, root, cwd, args: [], platform: 'linux', ...options });
    const config = args.length ? (parse(args[1] as string) as { skills: { config: { path: string; enabled: boolean }[] } }).skills.config : [];
    expect(config.every((c) => !c.enabled)).toBe(true);
    return { paths: config.map((c) => c.path), notes, flag: args[0] };
  };
  return { base, home, cwd, write, off };
}

describe('ownSkillsOff', () => {
  it('names every skill file, nested and linked ones too, and survives a loop', async () => {
    const w = await world('plain', 'group/nested', 'say "hi"', 'del\x7f');
    await w.write('elsewhere/linked/SKILL.md');
    await symlink(join(w.base, 'elsewhere/linked'), join(w.home, '.agents/skills/linked'));
    await symlink(join(w.home, '.agents/skills'), join(w.home, '.agents/skills/loop'));
    const { paths, flag } = await w.off();
    expect(flag).toBe('-c');
    expect(paths.sort()).toEqual(
      [join(w.base, 'elsewhere/linked'), ...['plain', 'group/nested', 'say "hi"', 'del\x7f'].map((s) => join(w.home, '.agents/skills', s))].map((d) => join(d, 'SKILL.md')).sort(),
    );
  });

  it('adds nothing when you have no skills', async () => {
    expect(await (await world()).off()).toEqual({ paths: [], notes: [], flag: undefined });
  });

  /** Links `target` from the person's own skills, next to one of their own, and returns what is turned off. */
  async function linked(target: string, options?: (w: Awaited<ReturnType<typeof world>>) => Promise<{ cwd?: string; resumedCwd?: string; args?: string[] }>) {
    const w = await world('mine');
    await w.write(`${target}/SKILL.md`);
    await symlink(join(w.base, target), join(w.home, '.agents/skills/linked'));
    return (await w.off(await options?.(w))).paths.map((p) => p.slice(w.base.length + 1));
  }
  const MINE = 'home/.agents/skills/mine/SKILL.md';

  it.each(['repo/app/.agents/skills/x', 'repo/.agents/skills/x', 'repo/.codex/skills/x', 'root/skills/x', 'root/agent-hats/plugins/p/skills/x'])(
    'leaves a skill on that is also the project\'s or the profile\'s: %s',
    async (target) => expect(await linked(target)).toEqual([MINE]),
  );

  it('knows the project by the real folder, and by the one given to Codex', async () => {
    const elsewhere = async (w: Awaited<ReturnType<typeof world>>) => {
      const link = join(w.base, 'link');
      await symlink(w.cwd, link);
      return link;
    };
    const target = 'repo/.agents/skills/x';
    expect(await linked(target, async (w) => ({ cwd: await elsewhere(w) }))).toEqual([MINE]);
    for (const flag of [['-C', 'repo/app'], ['--cd', 'repo/app'], ['--cd=repo/app'], ['-Crepo/app']]) {
      expect(await linked(target, async (w) => ({ cwd: w.base, args: ['exec', ...flag] })), flag.join(' ')).toEqual([MINE]);
    }
    // Codex takes a relative -C from the real folder.
    expect(await linked(target, async (w) => ({ cwd: await elsewhere(w), args: ['-C', '../app'] }))).toEqual([MINE]);
    expect(await linked(target, async (w) => ({ cwd: w.base, resumedCwd: w.cwd }))).toEqual([MINE]);
    expect(await linked(target, async (w) => ({ cwd: w.home }))).toHaveLength(2); // another project
  });

  it('turns them off in your home folder too, linked into ~/.codex/skills or not', async () => {
    const w = await world('mine');
    await mkdir(join(w.home, '.git'));
    await mkdir(join(w.home, '.codex'));
    await symlink(join(w.home, '.agents/skills'), join(w.home, '.codex/skills'));
    expect((await w.off({ cwd: w.home })).paths).toHaveLength(1);
  });

  it('says so when a linked folder is too big to look through', async () => {
    const w = await world('zzz');
    for (let i = 0; i < 50; i++) for (let j = 0; j < 101; j++) await mkdir(join(w.base, 'big', String(i), String(j)), { recursive: true });
    await symlink(join(w.base, 'big'), join(w.home, '.agents/skills/big'));
    const { paths, notes } = await w.off();
    expect(paths).toEqual([]);
    expect(notes.join()).toContain('more than 5000 folders');
  });

  it('says so when the list is too long for the system', async () => {
    const w = await world(...Array.from({ length: 300 }, (_, i) => `a-skill-with-quite-a-long-name-for-this-test-${i}`));
    expect((await w.off()).paths).toHaveLength(300);
    const windows = await w.off({ platform: 'win32' });
    expect(windows.paths).toEqual([]);
    expect(windows.notes.join()).toContain('(300)');
  });
});

describe('hats run --host codex', () => {
  it('keeps the skills of the project whose session it resumes', async () => {
    const w = await world('mine');
    await w.write('repo/.agents/skills/x/SKILL.md');
    await symlink(join(w.base, 'repo/.agents/skills/x'), join(w.home, '.agents/skills/x'));
    const options = { repoDir: await copyFixtureRepo(), out: join(w.base, 'out'), catalog: FIXTURE_CATALOG, contributors: [], env: { HOME: w.home, PATH: '' }, log: () => {}, profile: 'code-reviewer', host: 'codex' as const };
    const state = join(w.home, '.local', 'state', 'agent-hats');
    const { record } = await prepareLaunch({ ...options, cwd: w.cwd });
    await saveSession(state, { ...record, hostSessionId: 'abc' });
    const skills = async (args: string[]) => (await prepareLaunch({ ...options, cwd: w.base, args })).args.find((a) => a.startsWith('skills.config='));
    expect(await skills([])).toContain('repo/.agents/skills/x');
    expect(await skills(['resume', 'abc'])).not.toContain('repo/.agents/skills/x');
  });

  it('turns your own skills off, ahead of your args, unless your home is shared', async () => {
    const w = await world('mine');
    const launch = async (home: string) =>
      (await prepareLaunch({ repoDir: await copyFixtureRepo(), out: join(w.base, 'out'), catalog: FIXTURE_CATALOG, contributors: [], env: { HOME: w.home, PATH: '' }, cwd: w.cwd, log: () => {}, profile: 'code-reviewer', host: 'codex', home, args: ['exec', 'hi'] })).args;
    for (const home of ['separate', 'isolated']) {
      const args = await launch(home);
      expect(args.findIndex((a) => a.startsWith('skills.config='))).toBeGreaterThan(0);
      expect(args.slice(-2)).toEqual(['exec', 'hi']);
    }
    expect((await launch('shared')).join()).not.toContain('skills.config');
  });
});
