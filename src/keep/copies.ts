import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { comparedText, readAsBuilt } from '../core/as-built.ts';
import { readTextIfExists } from '../sync/fsutil.ts';
import { HOST_IDS, type HostId } from '../types.ts';
import { keepChanges, type KeepOptions } from './keep.ts';

/** Folder in an output folder that has one more output folder per account. */
export const ACCOUNTS_DIR = '.accounts';

/** Every out/<hat>/ beside this one and itself: the plain one and one per account. */
async function copiesOf(hatOutDir: string): Promise<string[]> {
  const [hat, outDir] = [basename(hatOutDir), dirname(hatOutDir)];
  const base = basename(dirname(outDir)) === ACCOUNTS_DIR ? dirname(dirname(outDir)) : outDir;
  const accounts = await readdir(join(base, ACCOUNTS_DIR)).catch(() => []);
  return [...new Set([join(base, hat), ...accounts.sort().map((name) => join(base, ACCOUNTS_DIR, name, hat)), hatOutDir])];
}

/** Lines of settings that name the root they are in. */
const namingRoot = (settings: string, hatOutDir: string): string[] => settings.split('\n').filter((line) => /CLAUDE_CONFIG_DIR|CODEX_HOME/.test(line) || line.includes(hatOutDir)).map((line) => line.trim().replace(/,$/, ''));

/** When a host's settings were written in a copy, if they differ from what was last compared, and whether what is new there may need a file of that copy. */
async function waitingSince(hatOutDir: string, host: HostId): Promise<{ at: number; needsFiles: boolean } | undefined> {
  const path = comparedText(host).settings;
  const was = (await readAsBuilt(hatOutDir))?.text[path];
  try {
    const file = join(hatOutDir, path);
    const now = was === undefined ? undefined : await readTextIfExists(file);
    return now === undefined || now === was ? undefined : { at: (await stat(file)).mtimeMs, needsFiles: namingRoot(now, hatOutDir).some((line) => !namingRoot(was!, hatOutDir).includes(line)) };
  } catch {
    return undefined; // Nothing to keep from there. For the copy asked for, keepChanges() says why.
  }
}

/**
 * keepChanges() for a copy of the hat, after the settings that were changed earlier in its other copies. Those wait
 * there when a session is open or crashed, and would undo newer ones later. Only settings have a file whose time says
 * when they were changed (Claude writes .claude.json all the time), so the rest waits for that copy's own turn.
 * `failed` is why this copy couldn't be compared; then no build should replace it.
 */
export async function keepAllCopies(options: KeepOptions): Promise<{ lines: string[]; failed?: Error }> {
  const { periodWritten, hatOutDir, ...rest } = options;
  const own = { ...rest, hatOutDir, ...(periodWritten === undefined ? {} : { periodWritten }) };
  const lines: string[] = [];
  const copies = await copiesOf(hatOutDir);
  try {
    for (const host of HOST_IDS) {
      const waiting: { dir: string; at: number }[] = [];
      for (const dir of copies) {
        const since = await waitingSince(dir, host);
        // A hook and the script it runs go in together, at that copy's own turn.
        if (since !== undefined && (dir === hatOutDir || !since.needsFiles)) waiting.push({ dir, at: since.at });
      }
      if (!waiting.some(({ dir }) => dir !== hatOutDir)) continue;
      for (const { dir } of waiting.sort((a, b) => a.at - b.at)) {
        if (dir === hatOutDir) {
          lines.push(...(await keepChanges({ ...own, settingsOf: host })).lines);
          continue;
        }
        try {
          lines.push(...(await keepChanges({ ...rest, hatOutDir: dir, settingsOf: host })).lines.map((line) => `${line} (changed in ${dir})`));
        } catch (error) {
          const line = `couldn't keep what was changed in ${dir} yet: ${(error as Error).message}`;
          if (!lines.includes(line)) lines.push(line);
        }
      }
    }
    lines.push(...(await keepChanges(own)).lines);
  } catch (error) {
    return { lines, failed: error as Error };
  }
  return { lines };
}
