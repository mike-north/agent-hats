import { mkdir, mkdtemp, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeArgsRunSubcommand } from './hosts.ts';
import { HistoryAtRiskError, historyPreflight, KEEP_ALL_DAYS } from './retention.ts';

const NOW = new Date('2026-12-31T00:00:00Z');

interface Setup {
  /** settings.json in the root and the real home; undefined leaves the file out. */
  own?: string;
  real?: string;
  shared?: boolean;
  /** Ages in days of transcripts in the real home. */
  ages?: number[];
}

async function setup({ own = '{"cleanupPeriodDays":30}', real, shared = true, ages = [] }: Setup = {}) {
  const base = await mkdtemp(join(tmpdir(), 'hats-retention-'));
  const root = join(base, 'root');
  const home = join(base, 'real');
  await mkdir(join(home, 'projects', '-app'), { recursive: true });
  await mkdir(root);
  if (shared) await symlink(join(home, 'projects'), join(root, 'projects'));
  else await mkdir(join(root, 'projects'));
  await writeFile(join(root, 'settings.json'), own);
  if (real !== undefined) await writeFile(join(home, 'settings.json'), real);
  for (const age of ages) {
    const file = join(home, 'projects', '-app', `${age}.jsonl`);
    const at = new Date(NOW.getTime() - age * 86_400_000);
    await writeFile(file, '{}\n');
    await utimes(file, at, at);
  }
  const check = (args: string[] = [], extra: { allowCleanup?: boolean; startsSession?: boolean; ownHome?: boolean } = {}) =>
    historyPreflight({ root, ownHome: true, cwd: base, args, startsSession: true, allowCleanup: false, now: NOW, ...extra });
  const settings = async () => JSON.parse(await readFile(join(root, 'settings.json'), 'utf8')) as Record<string, unknown>;
  return { base, home, check, settings };
}

/** The period in the --settings the preflight adds. */
const passed = (args: string[]) => {
  expect(args[0]).toBe('--settings');
  return (JSON.parse(args[1] as string) as { cleanupPeriodDays: number }).cleanupPeriodDays;
};

describe('claudeArgsRunSubcommand', () => {
  it.each([
    [['mcp', 'list'], true],
    [['mcp', 'add', 'web', '--', 'npx', '-p', 'pkg', 'bin'], true],
    [['stop', '-p', 'x'], false],
    [['stop', '-pd', 'x'], false],
    [['agents', '--print'], false],
    [['fix the bug'], false],
    [[], false],
  ])('%j -> %s', (args, expected) => expect(claudeArgsRunSubcommand(args)).toBe(expected));
});

describe('historyPreflight', () => {
  it.each([undefined, '{}', '{"cleanupPeriodDays":7}', '{"cleanupPeriodDays":', '{"cleanupPeriodDays":0}', '[]', 'null'])(
    'keeps everything, in the root and in the args, when the real settings are %s',
    async (real) => {
      const w = await setup({ real });
      expect(passed((await w.check()).args)).toBe(KEEP_ALL_DAYS);
      expect((await w.settings()).cleanupPeriodDays).toBe(KEEP_ALL_DAYS);
    },
  );

  it('changes nothing else in the settings', async () => {
    const w = await setup({ own: '{"model":"m","cleanupPeriodDays":30,"permissions":{"deny":["Bash(x)"]}}' });
    await w.check();
    expect(await w.settings()).toEqual({ model: 'm', cleanupPeriodDays: KEEP_ALL_DAYS, permissions: { deny: ['Bash(x)'] } });
  });

  it("uses the real home's period with --allow-history-cleanup, even after a launch that kept everything", async () => {
    const w = await setup({ real: '{"cleanupPeriodDays":90}' });
    await w.check();
    expect(passed((await w.check([], { allowCleanup: true })).args)).toBe(90);
    expect((await w.settings()).cleanupPeriodDays).toBe(90);
  });

  it("refuses --allow-history-cleanup when the real period can't be read", async () => {
    const w = await setup({ real: '{"cleanupPeriodDays":' });
    await expect(w.check([], { allowCleanup: true })).rejects.toThrow(HistoryAtRiskError);
    const dir = await setup();
    await mkdir(join(dir.home, 'settings.json'));
    await expect(dir.check([], { allowCleanup: true })).rejects.toThrow("can't be read (EISDIR)");
  });

  it("with --allow-history-cleanup, the person's --settings must keep what the real home keeps", async () => {
    const w = await setup({ real: '{"cleanupPeriodDays":90}' });
    await expect(w.check(['--settings', '{"model":"x"}'], { allowCleanup: true })).rejects.toThrow('"cleanupPeriodDays": 90');
    await expect(w.check(['--settings', '{"cleanupPeriodDays":90}'], { allowCleanup: true })).resolves.toBeDefined();
  });

  it('still passes its own period when prompt text looks like --settings', async () => {
    const w = await setup();
    const text = `--settings={"cleanupPeriodDays":${KEEP_ALL_DAYS}}`;
    for (const args of [['-p', '--', 'hi', text], ['--append-system-prompt', text]]) {
      expect(passed((await w.check(args)).args), args.join(' ')).toBe(KEEP_ALL_DAYS);
    }
  });

  it("stops when the root's settings.json isn't an object", async () => {
    for (const own of ['null', '[]', '{']) await expect((await setup({ own })).check()).rejects.toThrow(HistoryAtRiskError);
  });

  it("stops when the person's --settings would replace the launcher's without keeping everything", async () => {
    const w = await setup();
    await writeFile(join(w.base, 'mine.json'), '{"model":"x"}');
    const keep = `{"cleanupPeriodDays":${KEEP_ALL_DAYS}}`;
    for (const args of [
      ['--settings', '{"cleanupPeriodDays":7}'],
      ['--settings={"model":"x"}'],
      ['--settings', 'mine.json'],
      ['--settings', 'missing.json'],
      ['--settings', '.'], // a folder
      ['--settings', keep, '--settings', '{"model":"x"}'], // Claude uses the last one only
      ['--settings', '{"model":"x"}', '--append-system-prompt', `--settings=${keep}`], // the last one is text
      ['--append-system-prompt', '--', '--settings', '{"model":"x"}'], // `--` is text
    ]) {
      await expect(w.check(args), args.join(' ')).rejects.toThrow(HistoryAtRiskError);
    }
    await writeFile(join(w.base, 'keeps.json'), keep);
    for (const args of [['--settings', keep], ['--settings', 'keeps.json']]) await expect(w.check(args)).resolves.toBeDefined();
  });

  it('says how many transcripts are due for cleanup, and who would delete them', async () => {
    const w = await setup({ real: '{"cleanupPeriodDays":60}', ages: [10, 40, 70, 400] });
    const kept = (await w.check()).notes.join();
    expect(kept).toContain('2 Claude transcripts are older than the 60 days');
    expect(kept).toContain('your normal Claude may delete them');
    expect((await w.check([], { allowCleanup: true })).notes.join()).toContain('this session may delete them');
    // No normal Claude cleans up a home that only profiles use.
    expect((await w.check([], { ownHome: false })).notes).toEqual([]);
    expect((await w.check([], { ownHome: false, allowCleanup: true })).notes.join()).toContain('older than 60 days; this session may delete them');
    // A link to nowhere and a plain file among the project folders don't matter.
    await symlink(join(w.base, 'gone'), join(w.home, 'projects', '-gone'));
    await writeFile(join(w.home, 'projects', 'note.txt'), '');
    expect((await w.check()).notes).toHaveLength(1);
    expect((await (await setup({ ages: [10] })).check()).notes).toEqual([]);
  });

  it('adds no args to a subcommand, but still sets the root', async () => {
    const w = await setup();
    expect((await w.check(['mcp', 'list'], { startsSession: false })).args).toEqual([]);
    expect((await w.settings()).cleanupPeriodDays).toBe(KEEP_ALL_DAYS);
  });

  it('leaves a root alone when it keeps its own transcripts', async () => {
    const w = await setup({ own: '{"cleanupPeriodDays":7}', shared: false });
    expect(await w.check()).toEqual({ args: [], notes: [] });
    expect((await w.settings()).cleanupPeriodDays).toBe(7);
  });
});
