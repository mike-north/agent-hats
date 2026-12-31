/**
 * Keeps a profile's transcript cleanup from deleting history the real home means to keep.
 *
 * Claude deletes transcripts, checkpoints and pastes older than `cleanupPeriodDays` (default 30)
 * soon after a session starts. A root shares those folders with the real home but has its own
 * settings.json, so without this every launch would apply the profile's period to all of the
 * person's history. While the folders are shared, the longer of the two periods applies.
 */
import { readlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFollowingLinks, readTextIfExists } from '../sync/fsutil.ts';

/** Claude's own default when no settings file says otherwise. */
export const CLAUDE_DEFAULT_CLEANUP_DAYS = 30;

/** Used when the real period can't be read: keep everything (about 100 years). */
export const KEEP_ALL_DAYS = 36_500;

export interface RetentionResult {
  /** The period the launcher wrote into the root's settings.json, when it had to change it. */
  raisedTo?: number;
  notes: string[];
}

type Period = { days: number } | { problem: string };

function periodOf(text: string | undefined): Period {
  if (text === undefined || text.trim() === '') return { days: CLAUDE_DEFAULT_CLEANUP_DAYS };
  let settings: unknown;
  try {
    settings = JSON.parse(text.replace(/^\uFEFF/, '')); // Claude accepts a byte order mark
  } catch {
    return { problem: "isn't valid JSON" };
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return { problem: "isn't a JSON object" };
  const value = (settings as { cleanupPeriodDays?: unknown }).cleanupPeriodDays;
  if (value === undefined) return { days: CLAUDE_DEFAULT_CLEANUP_DAYS };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return { problem: `has cleanupPeriodDays ${JSON.stringify(value)}, which Claude doesn't accept` };
  return { days: value };
}

/**
 * The Claude home whose transcripts the root shares, or undefined when it keeps its own. Read from
 * the link itself, because an earlier launch may have made it, with another home in the environment.
 */
async function sharedHome(root: string): Promise<string | undefined> {
  try {
    return dirname(resolve(root, await readlink(join(root, 'projects'))));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EINVAL') return undefined; // missing, or a real folder
    throw error;
  }
}

async function periodIn(file: string): Promise<Period> {
  try {
    return periodOf(await readTextIfExists(file));
  } catch (error) {
    return { problem: `can't be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
  }
}

/**
 * Raises `cleanupPeriodDays` in the root's settings.json to the real home's period when that is
 * longer. Never lowers it: a raised value stays until the next rebuild, which errs towards keeping
 * history. Run after the links are in place and before the host starts.
 */
export async function protectSharedHistory(root: string): Promise<RetentionResult> {
  const home = await sharedHome(root);
  if (home === undefined) return { notes: [] };
  const realFile = join(home, 'settings.json');
  const real = await periodIn(realFile);
  const notes: string[] = [];
  let wanted: number;
  if ('problem' in real) {
    wanted = KEEP_ALL_DAYS;
    notes.push(`${realFile} ${real.problem}, so this profile won't clean up old Claude transcripts.`);
  } else wanted = real.days;

  const file = join(root, 'settings.json');
  const text = await readTextIfExists(file);
  const own = periodOf(text);
  if ('days' in own && own.days >= wanted) return { notes };
  let settings: Record<string, unknown>;
  try {
    settings = text?.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new Error(`${file} isn't valid JSON, so the launcher can't protect your Claude history from cleanup. Run \`hats build\` to write it again.`);
  }
  await atomicWriteFollowingLinks(file, `${JSON.stringify({ ...settings, cleanupPeriodDays: wanted }, null, 2)}\n`);
  return { raisedTo: wanted, notes };
}
