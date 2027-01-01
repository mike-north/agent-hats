/**
 * `profiles/<name>/changes.local.json`: what sessions changed in a profile, found by comparing files. It
 * is the list a later "move this to one of the profile's hats?" can start from, so each entry says what it
 * is, where it landed and which hats were worn. Nothing reads it yet, and it isn't part of a build.
 *
 * It is a list of what differs now, not a log: undoing a change takes its entry out.
 */
import { join } from 'node:path';
import { canonicalJson } from '../core/hash.ts';
import type { HostId } from '../types.ts';
import { atomicWriteFollowingLinks, readTextIfExists } from '../sync/fsutil.ts';

export { CHANGES_FILE } from '../core/hash.ts';
import { CHANGES_FILE } from '../core/hash.ts';

export type ChangeKind = 'skill' | 'subagent' | 'command' | 'rule' | 'instructions' | 'permission' | 'plugin' | 'marketplace' | 'mcp-server' | 'hook' | 'setting' | 'other';

export interface ChangeEntry {
  host: HostId;
  kind: ChangeKind;
  /** What it is called: a skill's folder, a setting's path, a permission list. */
  name: string;
  /** For one entry of a list, such as a permission rule: the entry. */
  entry?: unknown;
  action: 'added' | 'changed' | 'removed';
  /** False when the next build undoes it. `reason` says why. */
  kept: boolean;
  /** Where it landed, relative to the profile's folder, or "host" when it stays in the host's own state. */
  in?: string;
  /** The hat whose version this one stands in for. */
  replaces?: string;
  reason?: string;
  firstSeen: string;
  lastSeen: string;
  /** The layers under the profile then, in wearing order: the places it could move to. */
  layers: string[];
}

export type NewEntry = Omit<ChangeEntry, 'firstSeen' | 'lastSeen' | 'layers'>;

const keyOf = (e: Pick<ChangeEntry, 'host' | 'kind' | 'name' | 'entry'>): string => canonicalJson([e.host, e.kind, e.name, e.entry ?? null]);

/** Empty when there is none or it can't be read. */
export async function readChanges(profileDir: string): Promise<ChangeEntry[]> {
  try {
    const parsed = JSON.parse((await readTextIfExists(join(profileDir, CHANGES_FILE))) ?? '{}') as { changes?: unknown };
    return Array.isArray(parsed.changes) ? (parsed.changes as ChangeEntry[]) : [];
  } catch {
    return [];
  }
}

export async function recordChanges(profileDir: string, entries: readonly NewEntry[], layers: string[], now: Date): Promise<void> {
  const byKey = new Map((await readChanges(profileDir)).map((e) => [keyOf(e), e]));
  const at = now.toISOString();
  for (const entry of entries) {
    const key = keyOf(entry);
    const prior = byKey.get(key);
    if (entry.action === 'removed' && entry.kept) {
      byKey.delete(key);
      continue;
    }
    const action = prior?.kept && prior.action === 'added' && entry.action === 'changed' ? 'added' : entry.action;
    const replaces = entry.replaces ?? prior?.replaces;
    byKey.set(key, { ...entry, action, ...(replaces === undefined ? {} : { replaces }), firstSeen: prior?.firstSeen ?? at, lastSeen: at, layers });
  }
  await atomicWriteFollowingLinks(join(profileDir, CHANGES_FILE), `${JSON.stringify({ schema: 1, changes: [...byKey.values()] }, null, 2)}\n`);
}
