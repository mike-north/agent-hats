/**
 * Puts the profile's hat MCP servers into its .claude.json, under `mcpServers`: the one place Claude
 * Code keeps a user's own servers. There a project's server of the same name wins, as it does over
 * yours. (`--mcp-config` would beat the project instead.)
 *
 * Claude rewrites this file and a session may add servers to it, so we touch only servers a hat
 * brought. A record beside the file says which those are, by name and hash. A server the hats no longer
 * bring is removed unless it was changed since; everything else stays.
 */
import { dirname, join } from 'node:path';
import { canonicalJson, sha256 } from '../core/hash.ts';
import { readClaudeJson } from './claude-json.ts';
import { atomicWriteFollowingLinks, resolveWriteTarget } from './fsutil.ts';

export const HAT_MCP_RECORD = 'hat-mcp-servers.json';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: unknown): string => sha256(canonicalJson(value));

/** Returns one line per server of the session's own that a hat's replaced. */
export async function syncHatMcpServers(options: { serversFile: string; profileFile: string }): Promise<string[]> {
  const wanted = (await readClaudeJson(options.serversFile))?.['mcpServers'];
  const servers = isObject(wanted) ? wanted : {};
  const recordFile = join(dirname(await resolveWriteTarget(options.profileFile)), HAT_MCP_RECORD);
  // A record that can't be read costs only the clean-up of old servers.
  const applied = (await readClaudeJson(recordFile).catch(() => undefined)) ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(applied).length === 0) return [];

  const profile = (await readClaudeJson(options.profileFile)) ?? {};
  const before = isObject(profile['mcpServers']) ? profile['mcpServers'] : {};
  const next: Json = { ...before };
  const notes: string[] = [];
  for (const [name, hash] of Object.entries(applied)) {
    if (!Object.hasOwn(servers, name) && Object.hasOwn(next, name) && digest(next[name]) === hash) delete next[name];
  }
  for (const [name, server] of Object.entries(servers)) {
    if (Object.hasOwn(next, name)) {
      const now = digest(next[name]);
      if (now !== digest(server) && now !== applied[name]) {
        notes.push(`the hats' MCP server "${name}" replaced a different one saved in this profile's .claude.json`);
      }
    }
    next[name] = server;
  }
  const record = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, digest(server)]));
  // The record goes first: a crash between the two writes must not leave a hat's server looking like the session's own.
  await atomicWriteFollowingLinks(recordFile, `${JSON.stringify({ ...applied, ...record }, null, 2)}\n`);
  if (canonicalJson(next) !== canonicalJson(before)) {
    const result: Json = { ...profile, mcpServers: next };
    await atomicWriteFollowingLinks(options.profileFile, `${JSON.stringify(result, null, 2)}\n`);
  }
  await atomicWriteFollowingLinks(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  return notes;
}
