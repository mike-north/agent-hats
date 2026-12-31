/**
 * Keeps a profile's transcript cleanup from deleting history the real home means to keep.
 *
 * Claude deletes transcripts, checkpoints and pastes older than `cleanupPeriodDays` (default 30)
 * soon after a session starts. A root shares those folders with the real home but has its own
 * settings.json, so without this every launch would apply the profile's period to all of the
 * person's history. While the folders are shared, the longer of the two periods applies.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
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
  let value: unknown;
  try {
    value = (JSON.parse(text) as { cleanupPeriodDays?: unknown } | null)?.cleanupPeriodDays;
  } catch {
    return { problem: "isn't valid JSON" };
  }
  if (value === undefined) return { days: CLAUDE_DEFAULT_CLEANUP_DAYS };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return { problem: `has cleanupPeriodDays ${JSON.stringify(value)}, which Claude doesn't accept` };
  return { days: value };
}

/** True when the root's projects/ is a link, whatever this launch asked for: an earlier launch may have made it. */
async function sharesTranscripts(root: string): Promise<boolean> {
  try {
    return (await lstat(join(root, 'projects'))).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Raises `cleanupPeriodDays` in the root's settings.json to the real home's period when that is
 * longer. Never lowers it: a raised value stays until the next rebuild, which errs towards keeping
 * history. Run after the links are in place and before the host starts.
 */
export async function protectSharedHistory(root: string, realClaudeDir: string): Promise<RetentionResult> {
  if (!(await sharesTranscripts(root))) return { notes: [] };
  const realFile = join(realClaudeDir, 'settings.json');
  const real = periodOf(await readTextIfExists(realFile));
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
