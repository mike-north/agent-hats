/**
 * The check before Claude starts that keeps a hat session from deleting shared history.
 *
 * Claude deletes transcripts, checkpoints and pastes older than `cleanupPeriodDays` (default 30)
 * soon after a session starts, for every project, without asking. A root shares those folders with
 * the real home, and the period can come from the root's settings.json, the settings of the project
 * the session runs in, or `--settings`. So while the folders are shared a launch cleans up nothing,
 * unless the person passes --allow-history-cleanup; then the real home's period applies.
 *
 * Checked against Claude Code 2.1.358: `--settings` beats user and project settings, and when it is
 * given twice only the last one counts. Managed settings beat it; they apply to every Claude on the
 * machine, so they are left alone.
 */
import { readdir, readlink, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFollowingLinks, readTextIfExists } from '../sync/fsutil.ts';

/** Claude's own default when no settings file says otherwise. */
export const CLAUDE_DEFAULT_CLEANUP_DAYS = 30;

/** Keep everything (about 100 years). Claude rejects 0, and has no "never". */
export const KEEP_ALL_DAYS = 36_500;

/** Exit code when the launch was stopped because it could delete shared history. */
export const EXIT_HISTORY_AT_RISK = 4;

export class HistoryAtRiskError extends Error {
  readonly exitCode = EXIT_HISTORY_AT_RISK;
}

export interface HistoryPreflightOptions {
  /** The compiled root, with its links in place. */
  root: string;
  /** True when the root shares the person's own Claude home. */
  ownHome: boolean;
  /** Folder the session runs in; a relative --settings path starts here. */
  cwd: string;
  /** The person's own args for Claude. */
  args: readonly string[];
  /** False for subcommands such as `claude mcp`, which start no session. */
  startsSession: boolean;
  /** Clean up with the period in the session home's settings.json, or Claude's default. */
  allowCleanup: boolean;
  now: Date;
}

export interface HistoryPreflight {
  /** Args to put before the person's own. */
  args: string[];
  /** What those args pass with --settings. */
  settings?: { cleanupPeriodDays: number };
  notes: string[];
  /** Whether the root's settings.json has a period by now. */
  written?: true;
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
 * Every value in the args that could be a `--settings`. Claude uses only the last real one, but which
 * are real depends on how it reads the options around them, so the caller checks them all.
 */
function settingsArgs(args: readonly string[]): string[] {
  const found: string[] = [];
  args.forEach((arg, i) => {
    if (arg === '--settings') found.push(args[i + 1] ?? '');
    else if (arg.startsWith('--settings=')) found.push(arg.slice('--settings='.length));
  });
  return found;
}

async function settingsArgPeriod(value: string, cwd: string): Promise<number | undefined> {
  try {
    const text = value.trim().startsWith('{') ? value : ((await readTextIfExists(resolve(cwd, value))) ?? '{}');
    const days = (JSON.parse(text) as { cleanupPeriodDays?: unknown }).cleanupPeriodDays;
    return typeof days === 'number' ? days : undefined;
  } catch {
    return undefined; // unreadable or not JSON: treated as setting no period
  }
}

/** Session transcripts in the shared folder last touched more than `days` ago. */
async function countOlderThan(projects: string, days: number, now: Date): Promise<number> {
  const cutoff = now.getTime() - days * 86_400_000;
  let count = 0;
  // Only for a message, so a folder that is gone or can't be read is skipped, never an error.
  for (const project of await readdir(projects).catch(() => [])) {
    const dir = join(projects, project);
    for (const name of await readdir(dir).catch(() => [])) {
      if (!name.endsWith('.jsonl')) continue;
      const info = await stat(join(dir, name)).catch(() => undefined);
      if (info && info.mtimeMs < cutoff) count++;
    }
  }
  return count;
}

async function writePeriod(root: string, days: number): Promise<void> {
  const file = join(root, 'settings.json');
  const text = await readTextIfExists(file);
  let settings: unknown;
  try {
    settings = text?.trim() ? JSON.parse(text) : {};
  } catch {
    // reported below
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    throw new HistoryAtRiskError(`${file} isn't a JSON object, so your Claude history can't be protected from cleanup. Run \`hats build\` to write it again.`);
  }
  if ((settings as Record<string, unknown>).cleanupPeriodDays === days) return;
  await atomicWriteFollowingLinks(file, `${JSON.stringify({ ...settings, cleanupPeriodDays: days }, null, 2)}\n`);
}

/**
 * Run after the links are in place and before Claude starts. Throws HistoryAtRiskError, so nothing
 * starts, when the launch could delete shared history and the launcher can't prevent it.
 */
export async function historyPreflight(options: HistoryPreflightOptions): Promise<HistoryPreflight> {
  const { root, allowCleanup } = options;
  const home = await sharedHome(root);
  if (home === undefined) return { args: [], notes: [] };
  const realFile = join(home, 'settings.json');
  const real = await periodIn(realFile);
  if (allowCleanup && 'problem' in real) {
    throw new HistoryAtRiskError(`${realFile} ${real.problem}, so --allow-history-cleanup can't tell how long to keep your Claude history. Fix the file or drop the flag.`);
  }
  const days = allowCleanup && 'days' in real ? real.days : KEEP_ALL_DAYS;
  // Also covers sessions Claude starts from this root on its own, without our args.
  await writePeriod(root, days);
  if (!options.startsSession) return { args: [], notes: [], written: true };

  // Always passed: text in the person's args can look like --settings without being the option.
  const args = ['--settings', JSON.stringify({ cleanupPeriodDays: days })];
  for (const own of settingsArgs(options.args)) {
    if (((await settingsArgPeriod(own, options.cwd)) ?? 0) >= days) continue;
    // Theirs replaces ours, and a project's settings could then shorten the period.
    throw new HistoryAtRiskError(
      `not starting Claude: with your own --settings, this session could delete Claude history ${options.ownHome ? 'this hat shares with your normal setup' : 'kept from earlier sessions'}. Add "cleanupPeriodDays": ${days} to those settings.`,
    );
  }

  const notes: string[] = [];
  if ('days' in real) {
    const old = await countOlderThan(join(root, 'projects'), real.days, options.now);
    const what = `${old} Claude transcript${old === 1 ? ' is' : 's are'} older than ${options.ownHome ? `the ${real.days} days your normal setup keeps` : `${real.days} days`}`;
    if (old && allowCleanup) notes.push(`${what}; this session may delete ${old === 1 ? 'it' : 'them'}.`);
    else if (old && options.ownHome) notes.push(`${what}. This session leaves ${old === 1 ? 'it' : 'them'} alone, but your normal Claude may delete ${old === 1 ? 'it' : 'them'}. To prevent that, raise cleanupPeriodDays in ${realFile}.`);
  }
  return { args, settings: { cleanupPeriodDays: days }, notes, written: true };
}
