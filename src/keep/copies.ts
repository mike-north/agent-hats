import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { comparedText } from '../core/as-built.ts';
import { HOST_IDS } from '../types.ts';
import { keepChanges, type KeepOptions } from './keep.ts';

/** Folder in an output folder that has one more output folder per account. */
export const ACCOUNTS_DIR = '.accounts';

/** Every out/<hat>/ next to this one: the plain one and one per account. By when their settings were last written, oldest first. */
async function copiesOf(hatOutDir: string): Promise<string[]> {
  const [hat, outDir] = [basename(hatOutDir), dirname(hatOutDir)];
  const base = basename(dirname(outDir)) === ACCOUNTS_DIR ? dirname(dirname(outDir)) : outDir;
  const accounts = await readdir(join(base, ACCOUNTS_DIR)).catch(() => []);
  const copies = [...new Set([join(base, hat), ...accounts.sort().map((name) => join(base, ACCOUNTS_DIR, name, hat)), hatOutDir])];
  const written = (file: string): Promise<number> => stat(file).then((s) => s.mtimeMs, () => 0);
  const dated = await Promise.all(copies.map(async (dir) => ({ dir, at: Math.max(...(await Promise.all(HOST_IDS.map((host) => written(join(dir, comparedText(host).settings)))))) })));
  return dated.sort((a, b) => a.at - b.at).map(({ dir }) => dir);
}

/**
 * keepChanges() for every copy of the hat. An older change that is still waiting in another copy, because its session
 * is open or crashed, goes in first, so that it can't undo a newer one later. Throws only for the copy asked for.
 */
export async function keepAllCopies(options: KeepOptions): Promise<{ lines: string[] }> {
  const lines: string[] = [];
  let failed: { error: unknown } | undefined;
  for (const dir of await copiesOf(options.hatOutDir)) {
    const asked = dir === options.hatOutDir;
    try {
      const { periodWritten, ...rest } = options;
      lines.push(...(await keepChanges({ ...rest, hatOutDir: dir, ...(asked && periodWritten !== undefined ? { periodWritten } : {}) })).lines);
    } catch (error) {
      if (asked) failed = { error };
      else lines.push(`couldn't keep what was changed in ${dir} yet: ${(error as Error).message}`);
    }
  }
  if (failed) throw failed.error;
  return { lines: [...new Set(lines)] };
}
