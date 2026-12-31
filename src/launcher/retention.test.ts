import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KEEP_ALL_DAYS, protectSharedHistory } from './retention.ts';

/** A root and a real home; `undefined` leaves that settings.json out. */
async function setup(own: string | undefined, real: string | undefined, shared = true) {
  const base = await mkdtemp(join(tmpdir(), 'hats-retention-'));
  const root = join(base, 'root');
  const home = join(base, 'real');
  await mkdir(join(home, 'projects'), { recursive: true });
  await mkdir(root);
  if (shared) await symlink(join(home, 'projects'), join(root, 'projects'));
  else await mkdir(join(root, 'projects'));
  if (own !== undefined) await writeFile(join(root, 'settings.json'), own);
  if (real !== undefined) await writeFile(join(home, 'settings.json'), real);
  const settings = async () => JSON.parse(await readFile(join(root, 'settings.json'), 'utf8')) as Record<string, unknown>;
  return { root, home, settings };
}

describe('protectSharedHistory', () => {
  it.each([
    ['the real period is longer', '{"cleanupPeriodDays":30}', '{"cleanupPeriodDays":3650}', 3650],
    ['the profile sets none', '{}', '{"cleanupPeriodDays":3650}', 3650],
    ['the real home uses the default and the profile is shorter', '{"cleanupPeriodDays":7}', '{}', 30],
    ['the real home has no settings file and the profile is shorter', '{"cleanupPeriodDays":7}', undefined, 30],
    ['the profile is already longer', '{"cleanupPeriodDays":365}', '{"cleanupPeriodDays":60}', 365],
    ['neither sets one', '{}', undefined, undefined],
  ])('keeps the longer period when %s', async (_name, own, real, expected) => {
    const w = await setup(own, real);
    expect((await protectSharedHistory(w.root)).notes).toEqual([]);
    expect((await w.settings()).cleanupPeriodDays).toBe(expected);
  });

  it('changes nothing else in the settings', async () => {
    const w = await setup('{"model":"m","cleanupPeriodDays":30,"permissions":{"deny":["Bash(x)"]}}', '{"cleanupPeriodDays":90}');
    await protectSharedHistory(w.root);
    expect(await w.settings()).toEqual({ model: 'm', cleanupPeriodDays: 90, permissions: { deny: ['Bash(x)'] } });
  });

  it.each([['broken JSON', '{"cleanupPeriodDays":'], ['a value Claude rejects', '{"cleanupPeriodDays":0}'], ['no object', '[]'], ['null', 'null']])(
    'keeps everything, and says so, when the real settings have %s',
    async (_name, real) => {
      const w = await setup('{"cleanupPeriodDays":30}', real);
      const result = await protectSharedHistory(w.root);
      expect((await w.settings()).cleanupPeriodDays).toBe(KEEP_ALL_DAYS);
      expect(result.notes.join()).toContain(join(w.home, 'settings.json'));
    },
  );

  it('keeps everything when the real settings.json exists but cannot be read', async () => {
    const w = await setup('{"cleanupPeriodDays":30}', undefined);
    await mkdir(join(w.home, 'settings.json'));
    expect((await protectSharedHistory(w.root)).notes.join()).toContain("can't be read (EISDIR)");
    expect((await w.settings()).cleanupPeriodDays).toBe(KEEP_ALL_DAYS);
  });

  it('reads settings that start with a byte order mark', async () => {
    const w = await setup('{}', '\uFEFF{"cleanupPeriodDays":90}');
    expect(await protectSharedHistory(w.root)).toEqual({ raisedTo: 90, notes: [] });
  });

  it("leaves a root alone when it keeps its own transcripts", async () => {
    const w = await setup('{"cleanupPeriodDays":7}', '{"cleanupPeriodDays":3650}', false);
    await protectSharedHistory(w.root);
    expect((await w.settings()).cleanupPeriodDays).toBe(7);
  });
});
