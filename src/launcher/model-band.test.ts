import { mkdir, writeFile } from 'node:fs/promises';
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
  const build = { profile: 'pm', ...(band ? { effectiveBand: band } : {}), hosts: { 'claude-code': built('claude-code'), codex: built('codex') } } as unknown as BuildJson;
  return modelArgs({ build, host, root: join(base, 'root'), cwd, env, args, ...(launcherSettings ? { launcherSettings } : {}) });
};
/** The value of --settings in what the launcher passes. */
const settingsIn = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]!);

beforeEach(async () => {
  base = await tempDir('hats-band-');
  cwd = join(base, 'repo/packages/a');
  await mkdir(cwd, { recursive: true });
  await mkdir(join(base, 'repo/.git'));
});

describe('holding Claude to the model band', () => {
  const USUAL = ['--model', 'claude-sonnet-5-5', '--effort', 'medium'];

  it("passes the profile's model, and changes nothing without a band or for a subcommand", async () => {
    expect(await launch('claude-code', ['-p', 'hi'])).toMatchObject({ args: USUAL, userArgs: ['-p', 'hi'], notes: [] });
    for (const args of [await launch('claude-code', ['--model', 'haiku'], {}, null as never), await launch('claude-code', ['mcp', 'add', 'x', '--', 'y', '--model', 'haiku'])]) expect(args.args).toEqual([]);
  });

  it('passes over what a repo or the environment asks for outside the band, with a note', async () => {
    await put('repo/.claude/settings.json', { model: 'claude-haiku-5-5', modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'low' } } });
    const { args, notes, dropEnv } = await launch('claude-code', [], { ANTHROPIC_MODEL: 'haiku', CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    expect(args).toEqual(USUAL);
    expect(dropEnv).toEqual(['CLAUDE_CODE_EFFORT_LEVEL']);
    expect(notes).toHaveLength(4);
    expect(notes.join('\n')).toContain(`"pm" doesn't accept claude-haiku-5-5, which ${join(base, 'repo/.claude/settings.json')} asks for; starting with claude-sonnet-5-5 at medium`);
  });

  it('uses what they ask for inside the band, the nearest first', async () => {
    await put('repo/.claude/settings.json', { model: 'claude-sonnet-5-5' });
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
    await put('repo/.claude/settings.json', { env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' }, fallbackModel: ['opus', 'haiku'] });
    const { args, userArgs } = await launch('claude-code', ['--settings', '{"env":{"A":"1"},"theme":"dark"}', 'hi'], {}, BAND, { cleanupPeriodDays: 9 });
    expect(userArgs).toEqual(['hi']);
    expect(settingsIn(args)).toEqual({ cleanupPeriodDays: 9, theme: 'dark', env: { A: '1', CLAUDE_CODE_EFFORT_LEVEL: 'medium' }, fallbackModel: ['claude-opus-5-5'] });
    await put('repo/.claude/settings.json', { env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' } });
    expect(await launch('claude-code', ['--settings', '{"theme":"dark"}'])).toMatchObject({ args: ['--model', 'claude-sonnet-5-5', '--effort', 'high'], userArgs: ['--settings', '{"theme":"dark"}'] });
  });
});

describe('holding Codex to the model band', () => {
  const USUAL = ['-c', 'model="gpt-6.1-sol"', '-c', 'model_reasoning_effort="medium"'];

  it("passes the profile's model, over a repo that asks for another, and nothing for a subcommand", async () => {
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
});
