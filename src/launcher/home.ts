/**
 * The session home: where the folders every profile shares (transcripts, prompt history,
 * checkpoints, Codex's SQLite state) and the folder trust granted in profile sessions are kept.
 *
 * - separate (default): one home for all profiles, in the launcher's state folder. Sessions resume
 *   across profiles, and nothing is written to the person's own Claude or Codex home.
 * - a folder: the same, somewhere else.
 * - shared: the person's own homes, so their sessions and the profiles' sessions see each other.
 * - isolated: one per root.
 *
 * Every root links to its session home, so choosing another one only moves links, never data.
 */
import { access, mkdir, readdir, readFile, readlink, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { HostId } from '../types.ts';
import { claudeGlobalConfigPath } from '../sync/claude-json.ts';
import { sha256 } from '../core/hash.ts';
import { accountStateDir } from './accounts.ts';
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

const separateDir = (state: string) => join(state, 'home');

/** One folder per root, so per account and output folder too: isolated sessions share with nothing. */
function isolatedDir(state: string, root: RootId): string {
  return join(accountStateDir(state, root.account), 'isolated', `${root.profile}-${sha256(resolve(root.outDir)).slice(0, 8)}`);
}

/** Which root a launch uses. A session record has these too. */
export type RootId = Pick<SessionRecord, 'profile' | 'outDir' | 'account'>;

/** `home`: separate, shared, isolated or an absolute folder. */
export function resolveSessionHome(home: string, ctx: { real: RealHomes; stateDir: string; root: RootId }): SessionHome {
  const { real } = ctx;
  if (home === 'shared') {
    return { shared: true, isolated: false, id: 'shared', claudeDir: real.claudeDir, codexHome: real.codexHome, codexSqliteHome: real.codexSqliteHome };
  }
  const isolated = home === 'isolated';
  const dir = isolated ? isolatedDir(ctx.stateDir, ctx.root) : home === 'separate' ? separateDir(ctx.stateDir) : home;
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

/** The recorded session that the person's own args name (`-- --resume <id>`). Only an arg that is exactly a known id counts. */
export function sessionNamedByArgs(records: readonly SessionRecord[], host: HostId, args: readonly string[]): SessionRecord | undefined {
  return records.find((r) => r.host === host && r.hostSessionId && args.some((a) => a === r.hostSessionId || a === `--resume=${r.hostSessionId}`));
}

/** Launched with --isolated before session homes existed. */
export function isLegacyIsolated(record: SessionRecord): boolean {
  return record.home === undefined && record.bookkeeping === 'none';
}

export interface FoundSession {
  home: string;
  isolated: boolean;
  /** The account it began on. */
  account: string | undefined;
}

/**
 * Where a recorded session is, and whether it began isolated. Looks for its transcript in the homes
 * its records name, because a resume that was pointed at the wrong home leaves a record too. When
 * none has it, the first record decides.
 */
export async function homeOfSession(
  records: readonly SessionRecord[],
  session: SessionRecord,
  ctx: { real: RealHomes; stateDir: string },
): Promise<FoundSession> {
  const { host, hostSessionId } = session;
  const mine = hostSessionId === undefined ? [] : records.filter((r) => r.host === host && r.hostSessionId === hostSessionId);
  const first = mine.at(-1) ?? session;
  // Before session homes existed, --isolated recorded into the root, or into the person's own home
  // when an earlier launch had linked it.
  const homesOf = (r: SessionRecord) => (r.home !== undefined ? [r.home] : isLegacyIsolated(r) ? [isolatedDir(ctx.stateDir, r), 'shared', separateDir(ctx.stateDir)] : ['shared']);
  const isolated = first.isolated === true || isLegacyIsolated(first);
  for (const home of new Set(mine.flatMap(homesOf))) {
    if (hostSessionId !== undefined && (await holdsSession(resolveSessionHome(home, { ...ctx, root: first }), host, hostSessionId))) return { home, isolated, account: first.account };
  }
  return { home: homesOf(first)[0] as string, isolated, account: first.account };
}

async function holdsSession(home: HostHomes, host: HostId, hostSessionId: string): Promise<boolean> {
  if (host === 'claude-code') {
    const projects = join(home.claudeDir, 'projects');
    for (const project of await readdir(projects).catch(() => [])) {
      if (await access(join(projects, project, `${hostSessionId}.jsonl`)).then(() => true, () => false)) return true;
    }
    return false;
  }
  for (const folder of ['sessions', 'archived_sessions']) {
    const files = await readdir(join(home.codexHome, folder), { recursive: true }).catch(() => []);
    if (files.some((f) => f.includes(hostSessionId))) return true;
  }
  return false;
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
  if (current !== undefined && resolve(dirname(at), current) === resolve(spec.target)) return;
  // No link: a real folder is moved or set aside, which matters just as much.
  if (current === undefined && !(await stat(at).catch(() => undefined))) return;
  const now = current === undefined ? root : dirname(resolve(dirname(at), current));
  for (const name of await readdir(join(root, 'sessions')).catch(() => [])) {
    const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
    if (!pid || !(await isRunning(pid, join(root, 'sessions', name)))) continue;
    throw new Error(
      `a Claude session of this profile (process ${pid}) is still open and keeps its transcripts in ${now}. Close it before starting one that keeps them in ${dirname(spec.target)}.`,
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
