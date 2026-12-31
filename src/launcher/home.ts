/**
 * The session home: where the folders every profile shares (transcripts, prompt history,
 * checkpoints, Codex's SQLite state) and the folder trust granted in profile sessions are kept.
 *
 * - separate (default): one home for all profiles, in the launcher's state folder. Sessions resume
 *   across profiles, and nothing is written to the person's own Claude or Codex home.
 * - a folder: the same, somewhere else.
 * - shared: the person's own homes, so their sessions and the profiles' sessions see each other.
 * - isolated: one per profile.
 *
 * Every root links to its session home, so choosing another one only moves links, never data.
 */
import { mkdir, readdir, readFile, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { HostId } from '../types.ts';
import { claudeGlobalConfigPath } from '../sync/claude-json.ts';
import type { LinkSpec } from './links.ts';
import type { RealHomes } from './paths.ts';
import type { SessionRecord } from './state.ts';

/** The folders bookkeeping links point into, per host. */
export type HostHomes = Pick<RealHomes, 'claudeDir' | 'codexHome' | 'codexSqliteHome'>;

export interface SessionHome extends HostHomes {
  /** True when these are the person's own homes. */
  shared: boolean;
  isolated: boolean;
  /** What a session record keeps to find this home again: 'shared' or the folder. */
  id: string;
}

/**
 * Checks a `home` value from the command line or hats.config and makes a folder absolute.
 * A folder needs a slash or a leading ~, so a misspelled word isn't taken for one.
 */
export function parseHome(value: string, base: string, userHome: string): string {
  if (value === 'separate' || value === 'shared') return value;
  if (value === '~') return userHome;
  if (value.startsWith('~/')) return join(userHome, value.slice(2));
  if (value.includes('/') || value.includes('\\')) return resolve(base, value);
  throw new Error(`home must be separate, shared or a folder path (such as ./hats-home), not "${value}".`);
}

/** `home`: separate, shared, isolated or an absolute folder. */
export function resolveSessionHome(home: string, ctx: { real: RealHomes; stateDir: string; profile: string }): SessionHome {
  const { real } = ctx;
  if (home === 'shared') {
    return { shared: true, isolated: false, id: 'shared', claudeDir: real.claudeDir, codexHome: real.codexHome, codexSqliteHome: real.codexSqliteHome };
  }
  const isolated = home === 'isolated';
  const dir = isolated ? join(ctx.stateDir, 'isolated', ctx.profile) : home === 'separate' ? join(ctx.stateDir, 'home') : home;
  if (!isAbsolute(dir)) throw new Error(`the session home must be an absolute path, not "${dir}".`);
  const codexHome = join(dir, 'codex');
  return { shared: false, isolated, id: dir, claudeDir: join(dir, 'claude-code'), codexHome, codexSqliteHome: codexHome };
}

/** Creates the host's folder. Transcripts can hold anything, so only the person can read a new one. */
export async function createSessionHome(home: SessionHome, host: HostId): Promise<void> {
  if (!home.shared) await mkdir(hostHome(home, host), { recursive: true, mode: 0o700 });
}

function hostHome(home: HostHomes, host: HostId): string {
  return host === 'claude-code' ? home.claudeDir : home.codexHome;
}

/** The person's own config file that holds folder trust. */
export async function realTrustFile(real: RealHomes, host: HostId): Promise<string> {
  if (host === 'codex') return join(real.codexHome, 'config.toml');
  return claudeGlobalConfigPath(real.claudeDirIsDefault ? undefined : real.claudeDir, real.home);
}

/** The file trust granted in a profile session is written to. Only a shared home makes it the person's own. */
export async function trustFileOf(home: SessionHome, real: RealHomes, host: HostId): Promise<string> {
  if (home.shared) return realTrustFile(real, host);
  return join(hostHome(home, host), host === 'codex' ? 'config.toml' : '.claude.json');
}

/**
 * The home of a session the person's own args name (`-- --resume <id>`), so a session recorded in
 * another home can still be picked up in any profile. Only an arg that is exactly a known id counts.
 */
export function homeNamedByArgs(records: readonly SessionRecord[], host: HostId, args: readonly string[]): string | undefined {
  const hit = records.find((r) => r.host === host && r.hostSessionId && args.some((a) => a === r.hostSessionId || a === `--resume=${r.hostSessionId}`));
  return hit && recordedHome(hit);
}

/** Where a recorded session lives. Records from before session homes existed used the person's own. */
export function recordedHome(record: SessionRecord): string | undefined {
  return record.home ?? (record.bookkeeping === 'none' ? undefined : 'shared');
}

/**
 * Refuses to move a root's links while a Claude session runs in it: that session would write the
 * rest of its transcript to the other home. Claude keeps a <pid>.json per running session.
 */
export async function assertLinksNotInUse(root: string, links: readonly LinkSpec[]): Promise<void> {
  const spec = links.find((l) => l.name === 'projects');
  if (!spec) return;
  const at = join(root, 'projects');
  const current = await readlink(at).catch(() => undefined);
  if (current === undefined || resolve(dirname(at), current) === resolve(spec.target)) return;
  for (const name of await readdir(join(root, 'sessions')).catch(() => [])) {
    const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
    if (!pid || !(await isRunning(pid, join(root, 'sessions', name)))) continue;
    throw new Error(
      `a Claude session of this profile (process ${pid}) is still open and keeps its transcripts in ${dirname(resolve(dirname(at), current))}. Close it before starting one that keeps them in ${dirname(spec.target)}.`,
    );
  }
}

async function isRunning(pid: number, marker: string): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  // A crash leaves the marker behind; on Linux, tell a reused pid by its start time.
  try {
    const { procStart } = JSON.parse(await readFile(marker, 'utf8')) as { procStart?: string };
    const fields = (await readFile(`/proc/${pid}/stat`, 'utf8')).replace(/^.*\) /s, '').split(' ');
    return procStart === undefined || fields[19] === procStart;
  } catch {
    return true;
  }
}
