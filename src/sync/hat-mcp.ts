/**
 * Puts the hat's layer MCP servers into its .claude.json, under `mcpServers`: the one place Claude
 * Code keeps a user's own servers. There a project's server of the same name wins, as it does over
 * yours. (`--mcp-config` would beat the project instead.)
 *
 * Claude rewrites this file and a session may add servers to it, so we touch only servers a layer
 * brought. A record beside the file says which those are, by name and hash, and keeps the server of the
 * session's own that one replaced. When the layers no longer bring it, theirs goes and the session's own
 * comes back, unless it was changed since. Everything else stays.
 *
 * A mark in .claude.json says which servers were last put there. A file that was reset, or restored from a
 * backup, lacks it or has an older one, so the servers it misses don't look removed by someone.
 */
import { dirname, join } from 'node:path';
import { canonicalJson, sha256 } from '../core/hash.ts';
import { readClaudeJson } from './claude-json.ts';
import { atomicWriteFollowingLinks, resolveWriteTarget } from './fsutil.ts';

export const HAT_MCP_RECORD = 'hat-mcp-servers.json';
const MARK = 'agentHatsServers';

type Json = Record<string, unknown>;

interface Applied {
  /** What we wrote. Two while a write is under way, so a crash can't make either look like the session's own. */
  hashes: string[];
  /** The session's own server of that name, from before. */
  displaced?: unknown;
}

const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: unknown): string => sha256(canonicalJson(value));

const markOf = (record: unknown): string => sha256(canonicalJson(record)).slice(0, 16);

/** Whether .claude.json is the one the recorded servers were put in, with whatever was changed in it since. */
export function hasRecordedServers(hat: Json, record: unknown): boolean {
  return isObject(hat['mcpServers']) && hat[MARK] === markOf(record);
}

/** In front of the hash of a server that stays only in this .claude.json, in as-built.json's `ownServers`. */
export const ONLY_HERE = 'here:';

/** `own` has the servers src/keep/ has looked at: one that stays here isn't replaced. Returns one line per server of the session's own that was replaced or put back. */
export async function syncHatMcpServers(options: { serversFile: string; hatFile: string; own?: Readonly<Record<string, string>> }): Promise<string[]> {
  const wanted = (await readClaudeJson(options.serversFile))?.['mcpServers'];
  const servers = isObject(wanted) ? wanted : {};
  const recordFile = join(dirname(await resolveWriteTarget(options.hatFile)), HAT_MCP_RECORD);
  const recorded = await readClaudeJson(recordFile).catch((error: Error) => {
    throw new Error(`${error.message}. It keeps the MCP servers of yours that layers replaced; repair it, or delete it to go on without them`);
  });
  const applied = readRecord(recorded);
  if (Object.keys(servers).length === 0 && applied.size === 0) return [];

  const hat = (await readClaudeJson(options.hatFile)) ?? {};
  const before = new Map(Object.entries(isObject(hat['mcpServers']) ? hat['mcpServers'] : {}));
  const next = new Map(before);
  const notes: string[] = [];
  const underWay = new Map(applied);
  const record = new Map<string, Applied>();
  for (const [name, entry] of applied) {
    if (Object.hasOwn(servers, name)) continue;
    // Absent means the session removed the layer's; one that differs is the session's own by now.
    if (next.has(name) && !entry.hashes.includes(digest(next.get(name)))) continue;
    if ('displaced' in entry) {
      next.set(name, entry.displaced);
      notes.push(`put back this hat's own MCP server "${name}", which no layer replaces any more`);
    } else next.delete(name);
  }
  for (const [name, server] of Object.entries(servers)) {
    const hash = digest(server);
    const old = applied.get(name);
    if (next.has(name) && options.own?.[name] === `${ONLY_HERE}${digest(next.get(name))}`) {
      if (old !== undefined) record.set(name, old); // Changed from the hat's, so taking it out takes the hat's out.
      continue;
    }
    let displaced: Pick<Applied, 'displaced'> = old !== undefined && 'displaced' in old ? { displaced: old.displaced } : {};
    // The same one is the session's, kept in the hat since.
    const theirs = next.has(name) ? digest(next.get(name)) : undefined;
    if (theirs !== undefined && theirs !== hash && !old?.hashes.includes(theirs)) {
      displaced = { displaced: next.get(name) };
      notes.push(`the layers' MCP server "${name}" is used instead of the one saved in this hat's .claude.json, which comes back when no layer brings "${name}"`);
    }
    record.set(name, { hashes: [hash], ...displaced });
    underWay.set(name, { hashes: [...(old?.hashes ?? []), hash], ...displaced });
    next.set(name, server);
  }
  await atomicWriteFollowingLinks(recordFile, toJson(underWay));
  const { [MARK]: oldMark, ...rest } = hat;
  const mark = record.size === 0 ? undefined : markOf(Object.fromEntries(record));
  const mcpServers = Object.fromEntries(next);
  if (mark !== oldMark || canonicalJson(mcpServers) !== canonicalJson(Object.fromEntries(before))) {
    await atomicWriteFollowingLinks(options.hatFile, `${JSON.stringify({ ...rest, ...(mark === undefined ? {} : { [MARK]: mark }), mcpServers }, null, 2)}\n`);
  }
  await atomicWriteFollowingLinks(recordFile, toJson(record));
  return notes;
}

function readRecord(json: Json | undefined): Map<string, Applied> {
  const record = new Map<string, Applied>();
  for (const [name, entry] of Object.entries(json ?? {})) {
    if (isObject(entry) && Array.isArray(entry['hashes'])) record.set(name, entry as unknown as Applied);
  }
  return record;
}

function toJson(record: Map<string, Applied>): string {
  return `${JSON.stringify(Object.fromEntries(record), null, 2)}\n`;
}
