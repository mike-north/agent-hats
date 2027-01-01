/**
 * Resume state: one small JSON file per launched session in $XDG_STATE_HOME/agent-hats/sessions/.
 * One file each means two launches at once never fight over a shared file.
 */
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostId } from '../types.ts';
import { atomicWriteFollowingLinks } from '../sync/fsutil.ts';

export interface SessionRecord {
  schema: 1;
  /** The launcher's id. For Claude it is also the host session id (passed as --session-id). */
  id: string;
  hat: string;
  host: HostId;
  cwd: string;
  repoDir: string;
  /** Output folder as given; an account's builds sit in a folder below it. */
  outDir: string;
  /** Account name (accounts.ts); absent when the hat's own login was used. */
  account?: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  /** The host's own session id, when known. */
  hostSessionId?: string;
  /** How hostSessionId was found. */
  hostSessionIdSource?: 'assigned' | 'discovered' | 'ambiguous' | 'unknown';
  /** Args after `--`, as given. Not replayed on resume. */
  args: readonly string[];
  login: string;
  bookkeeping: 'link' | 'none';
  /** The session home: 'shared' or a folder. Missing in older records, which used the person's own home. */
  home?: string;
  /** Launched with --isolated: no folder trust is synced on resume either. */
  isolated?: true;
}

export function sessionsDir(state: string): string {
  return join(state, 'sessions');
}

export async function saveSession(state: string, record: SessionRecord): Promise<void> {
  await mkdir(sessionsDir(state), { recursive: true });
  await atomicWriteFollowingLinks(join(sessionsDir(state), `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
}

/** All records, newest first. Unreadable files are skipped. */
export async function listSessions(state: string): Promise<SessionRecord[]> {
  let names: string[];
  try {
    names = await readdir(sessionsDir(state));
  } catch {
    return [];
  }
  const out: SessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const { profile, ...rest } = JSON.parse(await readFile(join(sessionsDir(state), name), 'utf8')) as SessionRecord & { profile?: string };
      // Older records call the hat `profile`.
      const record: SessionRecord = { ...rest, hat: rest.hat ?? profile };
      if (record.schema === 1 && record.id) out.push(record);
    } catch {
      // skip
    }
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * Finds the record to resume. `query` may be the launcher id, the host session id, or a unique
 * prefix of either. With no query: the newest record for this cwd.
 */
export function findSession(records: readonly SessionRecord[], query: string | undefined, cwd: string): SessionRecord {
  if (!query) {
    const here = records.find((r) => r.cwd === cwd);
    if (!here) throw new Error(`No hats session recorded for ${cwd}. Give a session id (hats resume --list shows them).`);
    return here;
  }
  const exact = records.filter((r) => r.id === query || r.hostSessionId === query);
  if (exact.length) return exact[0] as SessionRecord;
  const prefixed = records.filter((r) => r.id.startsWith(query) || r.hostSessionId?.startsWith(query));
  if (prefixed.length === 1) return prefixed[0] as SessionRecord;
  if (prefixed.length > 1) throw new Error(`"${query}" matches ${prefixed.length} sessions; give more of the id.`);
  throw new Error(`No hats session matches "${query}".`);
}
