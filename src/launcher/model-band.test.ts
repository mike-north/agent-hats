import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../test/helpers.ts';
import type { BuildJson, HostId, ModelBand } from '../types.ts';
import { modelArgs } from './model-band.ts';

const BAND: ModelBand = [
  { model: 'claude-sonnet-5-5', effort: 'medium' },
  { model: 'claude-sonnet-5-5', effort: 'high' },
  { model: 'claude-opus-5-5' },
  { model: 'gpt-6.1-sol', effort: 'medium' },
  { model: 'gpt-6.2-sol', effort: 'high' },
];
const PICK = { 'claude-code': BAND[0]!, codex: BAND[3]! };

let base: string;
let cwd: string;
const put = async (path: string, content: unknown) => {
  const file = join(base, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
};
const launch = (host: HostId, args: string[] = [], env: Record<string, string> = {}, band: ModelBand | undefined = BAND, launcherSettings?: Record<string, unknown>) => {
  const built = (id: HostId) => ({ status: 'built', ...(band ? { model: PICK[id] } : {}) });
  const build = { hat: 'pm', ...(band ? { effectiveBand: band } : {}), hosts: { 'claude-code': built('claude-code'), codex: built('codex') } } as unknown as BuildJson;
  return modelArgs({ build, host, root: join(base, 'root'), cwd, env, args, ...(launcherSettings ? { launcherSettings } : {}) });
};

beforeEach(async () => {
  base = await realpath(await tempDir('hats-band-'));
  cwd = join(base, 'repo/packages/a');
  await mkdir(cwd, { recursive: true });
  await mkdir(join(base, 'repo/.git'));
});

describe('holding Claude to the model band', () => {
  const USUAL = ['--model', 'claude-sonnet-5-5', '--effort', 'medium'];

  it("passes the hat's model, and changes nothing without a band or for a subcommand", async () => {
    expect(await launch('claude-code', ['-p', 'hi'])).toMatchObject({ args: USUAL, userArgs: ['-p', 'hi'], notes: [] });
    for (const args of [await launch('claude-code', ['--model', 'haiku'], {}, null as never), await launch('claude-code', ['mcp', 'add', 'x', '--', 'y', '--model', 'haiku'])]) expect(args.args).toEqual([]);
  });

  it('passes over what a repo or the environment asks for outside the band, with a note', async () => {
    await put('repo/packages/a/.claude/settings.json', { model: 'claude-haiku-5-5', modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'low' } } });
    const { args, notes, dropEnv } = await launch('claude-code', [], { ANTHROPIC_MODEL: 'haiku', CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    expect(args).toEqual(USUAL);
    expect(dropEnv).toEqual(['CLAUDE_CODE_EFFORT_LEVEL']);
    expect(notes).toHaveLength(4);
    expect(notes.join('\n')).toContain(`"pm" doesn't accept claude-haiku-5-5, which ${join(base, 'repo/packages/a/.claude/settings.json')} asks for; starting with claude-sonnet-5-5 at medium`);
  });

  it('uses what they ask for inside the band', async () => {
    await put('repo/packages/a/.claude/settings.json', { model: 'claude-sonnet-5-5' });
    await put('repo/packages/a/.claude/settings.local.json', { model: 'opus', modelSettings: { 'claude-opus-5-5': { effortLevel: 'max' } } });
    expect(await launch('claude-code')).toMatchObject({ args: ['--model', 'claude-opus-5-5', '--effort', 'max'], notes: [] });
    expect((await launch('claude-code', ['--model=sonnet', '--effort', 'high', '-p', 'hi']))).toMatchObject({ args: ['--model', 'claude-sonnet-5-5', '--effort', 'high'], userArgs: ['-p', 'hi'] });
  });

  it("doesn't start when the launch itself asks for something outside the band", async () => {
    await put('repo/packages/a/mine.json', { model: 'haiku' });
    for (const args of [['--model', 'haiku'], ['--model=claude-haiku-5-5'], ['--effort', 'low'], ['--fallback-model', 'opus,haiku'], ['--settings', '{"model":"haiku"}'], ['--settings', 'mine.json']]) {
      await expect(launch('claude-code', args), args.join(' ')).rejects.toThrow(/"pm" doesn't accept .*Nothing was started/);
    }
  });

  it("overrides a repo's effort variable and fallback models with one --settings that keeps the others", async () => {
    await put('repo/packages/a/.claude/settings.json', { env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' }, fallbackModel: ['opus', 'haiku'] });
    const { settings, userArgs } = await launch('claude-code', ['--settings', '{"env":{"A":"1"},"theme":"dark"}', 'hi'], {}, BAND, { cleanupPeriodDays: 9 });
    expect(userArgs).toEqual(['hi']);
    expect(settings?.secret).toBe(false);
    expect(JSON.parse(settings!.json)).toEqual({ cleanupPeriodDays: 9, theme: 'dark', env: { A: '1', CLAUDE_CODE_EFFORT_LEVEL: 'medium' }, fallbackModel: ['claude-opus-5-5'] });
    await put('repo/packages/a/mine.json', { theme: 'dark' });
    expect((await launch('claude-code', ['--settings', 'mine.json'])).settings?.secret).toBe(true);
    await put('repo/packages/a/.claude/settings.json', { env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' } });
    expect(await launch('claude-code', ['--settings', '{"theme":"dark"}'])).toMatchObject({ args: ['--model', 'claude-sonnet-5-5', '--effort', 'high'], userArgs: ['--settings', '{"theme":"dark"}'] });
  });
});

describe('the settings files Claude reads', () => {
  const effort = (level: string, mark = '') => `${mark}${JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: level } })}`;
  const asked = async (args: string[] = []) => (await launch('claude-code', args)).args.at(-1);

  it("takes the root's local file over the folder's own, and no shared file from above", async () => {
    await put('repo/.claude/settings.json', effort('high'));
    await put('repo/packages/.claude/settings.local.json', effort('high'));
    expect(await asked()).toBe('medium');
    await put('repo/packages/a/.claude/settings.local.json', effort('medium'));
    await put('repo/.claude/settings.local.json', effort('high', '\uFEFF'));
    expect(await asked()).toBe('high');
    expect(await asked(['--setting-sources', 'user,project'])).toBe('medium');
  });

  it('follows a symlinked folder and a linked worktree to the local file', async () => {
    await put('repo/.claude/settings.local.json', effort('high'));
    await symlink(cwd, join(base, 'link'));
    cwd = join(base, 'link');
    expect(await asked()).toBe('high');
    await put('wt/.git', `gitdir: ${join(base, 'repo/.git/worktrees/wt')}\n`);
    await put('repo/.git/worktrees/wt/commondir', '../..\n');
    cwd = join(base, 'wt');
    expect(await asked()).toBe('high');
    await rm(join(base, 'repo/.git/worktrees/wt/commondir'));
    expect(await asked()).toBe('medium');
  });

  it('holds the effort in a new worktree, whatever is checked out there', async () => {
    await put('repo/.claude/settings.json', effort('low'));
    for (const args of [['--worktree', 'x'], ['--worktree=x'], ['-w', 'x'], ['-pw', 'x']]) {
      const { settings, notes } = await launch('claude-code', args);
      expect(JSON.parse(settings!.json), args[0]).toEqual({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'medium' } });
      expect(notes).toHaveLength(1);
    }
    expect((await launch('claude-code', ['--', '-w'])).settings).toBeUndefined();
  });

  it("doesn't start a background session that would need a copy of the person's settings file", async () => {
    await put('repo/packages/a/mine.json', { theme: 'dark' });
    expect((await launch('claude-code', ['--bg', '--settings', 'mine.json'])).settings).toBeUndefined();
    await put('repo/packages/a/.claude/settings.json', effort('low'));
    await expect(launch('claude-code', ['--bg', '--settings', 'mine.json'])).rejects.toThrow(/can't with --bg.*Nothing was started/);
    await expect(launch('claude-code', ['-w', 'x', '--tmux=classic', '--settings', 'mine.json'])).rejects.toThrow(/can't with --tmux\..*Nothing was started/);
    expect((await launch('claude-code', ['--bg', '--settings', '{"theme":"dark"}'])).settings?.secret).toBe(false);
  });

  it("notes a model mapped to another id, and leaves text that looks like a flag alone", async () => {
    await put('repo/packages/a/.claude/settings.json', { modelOverrides: { 'claude-sonnet-5-5': 'some-id' } });
    const { notes, userArgs } = await launch('claude-code', ['--append-system-prompt', '--model=x is a flag']);
    expect(notes).toEqual([expect.stringContaining('maps claude-sonnet-5-5 to another id')]);
    expect(userArgs).toEqual(['--append-system-prompt', '--model=x is a flag']);
    const mapped = { modelOverrides: { 'claude-sonnet-5-5': 'claude-haiku-5-5' } };
    await put('repo/packages/a/.claude/settings.json', mapped);
    expect(JSON.parse((await launch('claude-code')).settings!.json)).toEqual({ modelOverrides: { 'claude-sonnet-5-5': 'claude-sonnet-5-5' } });
    await expect(launch('claude-code', ['--settings', JSON.stringify(mapped)])).rejects.toThrow(/Nothing was started/);
  });
});

describe('holding Codex to the model band', () => {
  const USUAL = ['-c', 'model="gpt-6.1-sol"', '-c', 'model_reasoning_effort="medium"'];

  it("passes the hat's model, over a repo that asks for another, and nothing for a subcommand", async () => {
    await put('repo/.codex/config.toml', 'model = "gpt-6-luna"\n');
    const { args, notes } = await launch('codex', ['exec', 'hi']);
    expect(args).toEqual(USUAL);
    expect(notes).toHaveLength(1);
    expect((await launch('codex', ['mcp', 'list'])).args).toEqual([]);
  });

  it('uses what is asked for inside the band', async () => {
    const wanted = ['-c', 'model="gpt-6.2-sol"', '-c', 'model_reasoning_effort="high"'];
    for (const args of [['-m', 'gpt-6.2-sol'], ['-mgpt-6.2-sol'], ['--model=gpt-6.2-sol'], ['-c', 'model=gpt-6.2-sol'], ['-c', 'model = "gpt-6.2-sol"']]) {
      expect(await launch('codex', ['exec', ...args, '-c', 'tui.x=1', 'hi']), args.join(' ')).toMatchObject({ args: wanted, userArgs: ['exec', '-c', 'tui.x=1', 'hi'] });
    }
    await put('repo/.codex/config.toml', 'model = "gpt-6.2-sol"\n');
    expect((await launch('codex')).args).toEqual(wanted);
    expect((await launch('codex', ['-C', '../../..'])).args).toEqual(USUAL);
  });

  it("doesn't start when the launch itself asks for something outside the band", async () => {
    await expect(launch('codex', ['-m', 'gpt-6-luna'])).rejects.toThrow('It accepts gpt-6.1-sol at medium, gpt-6.2-sol at high.');
    for (const args of [ ['exec', '-c', 'model="gpt-6-luna"'], ['-c', 'model_reasoning_effort=low'], ['exec', '--effort', 'high']]) {
      await expect(launch('codex', args), args.join(' ')).rejects.toThrow(/Nothing was started/);
    }
  });

  it('holds reviews and local models too', async () => {
    const review = (model: string) => ['-c', `review_model=${JSON.stringify(model)}`];
    expect((await launch('codex', ['review', '--uncommitted'])).args).toEqual([...USUAL, ...review('gpt-6.1-sol')]);
    await put('repo/.codex/config.toml', 'review_model = "gpt-6-luna"\n');
    const { args, notes } = await launch('codex', ['review', '--uncommitted']);
    expect(args).toEqual([...USUAL, ...review('gpt-6.1-sol')]);
    expect(notes).toEqual([expect.stringContaining('asks for in reviews; they use gpt-6.1-sol at medium')]);
    await put('repo/.codex/config.toml', '');
    await put('root/deep.config.toml', 'review_model = "gpt-6-luna"\n');
    for (const named of [['--profile', 'deep'], ['--profile=deep'], ['-p', 'deep']]) expect((await launch('codex', named)).notes, named.join(' ')).toEqual([expect.stringContaining('deep.config.toml asks for in reviews')]);
    await expect(launch('codex', ['review', '-c', 'review_model="gpt-6-luna"'])).rejects.toThrow(/-c review_model.*Nothing was started/);
    await expect(launch('codex', ['exec', '--oss', 'hi'])).rejects.toThrow(/--oss.*Nothing was started/);
    expect((await launch('codex', ['exec', '--oss', '-m', 'gpt-6.1-sol', 'hi'])).args).toEqual(expect.arrayContaining(['-m', 'gpt-6.1-sol']));
  });

  it("passes over a pick the band doesn't accept, from an older build", async () => {
    const build = { hat: 'pm', effectiveBand: BAND, hosts: { 'claude-code': { status: 'built', model: { model: 'default', effort: 'high' } } } } as unknown as BuildJson;
    expect((await modelArgs({ build, host: 'claude-code', root: base, cwd, env: {}, args: [] })).args).toEqual(['--model', 'claude-sonnet-5-5', '--effort', 'medium']);
  });
});
