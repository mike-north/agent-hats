/**
 * The .claude.json allowlist sync (crawl design, section 5).
 *
 * Claude Code keeps config and state in one JSON file. With CLAUDE_CONFIG_DIR set it reads
 * `<dir>/.claude.json` (checked on Claude Code 2.1.353: `claude auth status` with a temp
 * CLAUDE_CONFIG_DIR creates the file there and nothing in $HOME). Without it, `~/.claude.json`
 * beside the folder. An older `.config.json` inside the folder wins when it exists and isn't empty.
 *
 * Into a profile's file we copy an allowlist only: per-folder trust and the first-run flags.
 * Never MCP servers, MCP approvals, tool allowlists, or the account keys (each profile root keeps
 * its own login, so its account keys come from its own sign-in). We never replace the file
 * wholesale: Claude rewrites it while running, so we read, set our keys, and rename atomically.
 *
 * Write-back carries one key, `projects[<path>].hasTrustDialogAccepted`, and only grants
 * (false -> true). Nothing else goes back to the real file.
 */
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFollowingLinks, readTextIfExists } from './fsutil.ts';

/** Top-level keys copied from the real file: first-run screens only. */
export const CLAUDE_TOP_LEVEL_ALLOW: readonly string[] = ['hasCompletedOnboarding', 'lastOnboardingVersion', 'theme'];

/**
 * Per-project keys copied from the real file. `hasTrustDialogAccepted` is the trust dialog;
 * the onboarding pair stops the per-folder tips; `hasClaudeMdExternalIncludesApproved` is the
 * folder-level approval for CLAUDE.md imports from outside the repo (a property of the folder,
 * like trust; drop it here if you'd rather each profile asks).
 */
export const CLAUDE_PROJECT_ALLOW: readonly string[] = [
  'hasTrustDialogAccepted',
  'hasCompletedProjectOnboarding',
  'projectOnboardingSeenCount',
  'hasClaudeMdExternalIncludesApproved',
];

/** The only key written back to the real file. */
export const CLAUDE_TRUST_KEY = 'hasTrustDialogAccepted';

/**
 * Keys we deliberately never copy, listed so tests can prove they stay out. The allowlist is what
 * decides; this list is documentation with teeth.
 */
export const CLAUDE_NEVER_COPY: readonly string[] = [
  'mcpServers',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers',
  'enableAllProjectMcpServers',
  'mcpContextUris',
  'allowedTools',
  'oauthAccount',
  'userID',
  'customApiKeyResponses',
  'bypassPermissionsModeAccepted',
];

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Path of Claude's global config file for a config folder.
 * `configDir` undefined means the default layout (~/.claude, with the file beside it).
 */
export async function claudeGlobalConfigPath(configDir: string | undefined, home = homedir()): Promise<string> {
  const dir = configDir ?? join(home, '.claude');
  const legacy = join(dir, '.config.json');
  try {
    if ((await stat(legacy)).size > 0) return legacy;
  } catch {
    // no legacy file
  }
  return configDir ? join(configDir, '.claude.json') : join(home, '.claude.json');
}

export async function readClaudeJson(file: string): Promise<Json | undefined> {
  return parseClaudeJson(await readTextIfExists(file), file);
}

/** Parses the file's text. The error names the file only: Node's own message can quote a secret from it. */
export function parseClaudeJson(text: string | undefined, file: string): Json | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  if (!isObject(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

/** Combines one allowlisted value: booleans only grant, counters only grow, anything else takes the source. */
function combine(existing: unknown, incoming: unknown): unknown {
  if (typeof incoming === 'boolean' && typeof existing === 'boolean') return existing || incoming;
  if (typeof incoming === 'number' && typeof existing === 'number') return Math.max(existing, incoming);
  return incoming;
}

/** The allowlisted slice of a real .claude.json. Pure. */
export function extractAllowlisted(real: Json): Json {
  const out: Json = {};
  for (const key of CLAUDE_TOP_LEVEL_ALLOW) if (key in real) out[key] = real[key];
  const projects = real.projects;
  if (isObject(projects)) {
    const slice: Json = {};
    for (const [path, entry] of Object.entries(projects)) {
      if (!isObject(entry)) continue;
      const kept: Json = {};
      for (const key of CLAUDE_PROJECT_ALLOW) if (key in entry) kept[key] = entry[key];
      if (Object.keys(kept).length) slice[path] = kept;
    }
    if (Object.keys(slice).length) out.projects = slice;
  }
  return out;
}

/**
 * Merges the allowlisted slice into a profile's .claude.json object, leaving every other key as
 * Claude wrote it. Pure; returns a new object and whether anything changed.
 */
export function mergeAllowlisted(profile: Json, slice: Json): { result: Json; changed: boolean } {
  const result: Json = { ...profile };
  let changed = false;
  for (const key of CLAUDE_TOP_LEVEL_ALLOW) {
    if (!(key in slice)) continue;
    const next = combine(result[key], slice[key]);
    if (JSON.stringify(next) !== JSON.stringify(result[key])) {
      result[key] = next;
      changed = true;
    }
  }
  if (isObject(slice.projects)) {
    const projects: Json = isObject(result.projects) ? { ...result.projects } : {};
    for (const [path, keys] of Object.entries(slice.projects)) {
      if (!isObject(keys)) continue;
      const entry: Json = isObject(projects[path]) ? { ...(projects[path] as Json) } : {};
      for (const [key, value] of Object.entries(keys)) {
        const next = combine(entry[key], value);
        if (JSON.stringify(next) !== JSON.stringify(entry[key])) {
          entry[key] = next;
          changed = true;
        }
      }
      projects[path] = entry;
    }
    result.projects = projects;
  }
  return { result, changed };
}

/** Folders the profile file trusts and the real file doesn't, leaving out `before`. Pure. */
export function trustGrants(profile: Json, real: Json, before: ReadonlySet<string> = new Set()): string[] {
  const grants: string[] = [];
  const pp = isObject(profile.projects) ? profile.projects : {};
  const rp = isObject(real.projects) ? real.projects : {};
  for (const [path, entry] of Object.entries(pp)) {
    if (!isObject(entry) || entry[CLAUDE_TRUST_KEY] !== true || before.has(path)) continue;
    const realEntry = rp[path];
    if (isObject(realEntry) && realEntry[CLAUDE_TRUST_KEY] === true) continue;
    grants.push(path);
  }
  return grants.sort();
}

/** Sets the trust key for each folder in the real object, touching nothing else. Pure. */
export function applyTrustGrants(real: Json, folders: readonly string[]): Json {
  if (!folders.length) return real;
  const projects: Json = isObject(real.projects) ? { ...real.projects } : {};
  for (const path of folders) {
    const entry: Json = isObject(projects[path]) ? { ...(projects[path] as Json) } : {};
    entry[CLAUDE_TRUST_KEY] = true;
    projects[path] = entry;
  }
  return { ...real, projects };
}

function render(json: Json): string {
  return `${JSON.stringify(json, null, 2)}\n`;
}

export interface ClaudeSyncResult {
  /** True when the profile file was written. */
  wrote: boolean;
  /** Folders whose trust came from the real file this time. */
  trustedFolders: string[];
}

/** At launch: copy the allowlist from the real file into the profile's file. */
export async function syncClaudeJsonIn(options: { realFile: string; profileFile: string }): Promise<ClaudeSyncResult> {
  const real = await readClaudeJson(options.realFile);
  if (!real) return { wrote: false, trustedFolders: [] };
  const slice = extractAllowlisted(real);
  const profile = (await readClaudeJson(options.profileFile)) ?? {};
  const before = trustedSet(profile);
  const { result, changed } = mergeAllowlisted(profile, slice);
  if (changed) await atomicWriteFollowingLinks(options.profileFile, render(result));
  const after = trustedSet(result);
  return { wrote: changed, trustedFolders: [...after].filter((p) => !before.has(p)).sort() };
}

/** At exit: copy trust grants made inside the profile session back to the real file. `before`: folders trusted when it started. */
export async function writeBackClaudeTrust(options: { realFile: string; profileFile: string; before?: ReadonlySet<string> }): Promise<string[]> {
  const profile = await readClaudeJson(options.profileFile);
  if (!profile) return [];
  // Read the real file as late as possible: Claude sessions on the real config rewrite it too.
  const real = (await readClaudeJson(options.realFile)) ?? {};
  const grants = trustGrants(profile, real, options.before);
  if (grants.length) await atomicWriteFollowingLinks(options.realFile, render(applyTrustGrants(real, grants)));
  return grants;
}

/** Folders the file trusts. */
export function trustedSet(json: Json): Set<string> {
  const set = new Set<string>();
  if (!isObject(json.projects)) return set;
  for (const [path, entry] of Object.entries(json.projects)) {
    if (isObject(entry) && entry[CLAUDE_TRUST_KEY] === true) set.add(path);
  }
  return set;
}
