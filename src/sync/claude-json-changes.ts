/**
 * What a session changed in a profile's .claude.json, for the launcher to report. Report only:
 * nothing here writes a file.
 *
 * Claude keeps four kinds of thing in this one file, so a plain diff would be mostly noise:
 * - configuration: MCP servers (user scope at the top level, local scope per project) and the
 *   "global config" keys `/config` writes here instead of settings.json;
 * - approvals: folder trust, CLAUDE.md imports, allowed tools, .mcp.json servers;
 * - account: who is signed in, and API keys;
 * - state: counters, tips, caches, last-session numbers. Every session changes some.
 *
 * Values can be secret (MCP `env`, `headers`, `args` and URLs; API key fragments under
 * `customApiKeyResponses`; a command inside an allowed-tool rule), so a change never carries one.
 * It names keys, servers and folders, says which fields of a server differ, and counts entries
 * whose text could hold a secret. The only values it carries are booleans of known config keys.
 */
import { CLAUDE_PROJECT_ALLOW, CLAUDE_TOP_LEVEL_ALLOW } from './claude-json.ts';

type Json = Record<string, unknown>;

export type ClaudeJsonChangeKind = 'configuration' | 'approval' | 'account' | 'state' | 'unrecognized';

export interface ClaudeJsonChange {
  kind: ClaudeJsonChangeKind;
  change: 'added' | 'removed' | 'changed';
  /** The key in the file, e.g. "mcpServers" or "copyOnSelect". */
  key: string;
  /** The folder, for a key under `projects`. */
  project?: string;
  /** One server's name, for a key that holds servers. */
  name?: string;
  /** Names of the fields that differ, for a changed MCP server. Never their values. */
  fields?: string[];
  /** How many entries were added or removed, for lists whose entries could hold a secret. */
  count?: number;
  /** New value of a boolean config key. */
  value?: boolean;
  /** Your own config has this key too, and the next launch copies its value over this one. */
  replacedAtLaunch?: true;
}

/** Keys the settings reference scopes to "Global config", i.e. this file, plus the older `theme`. */
export const CLAUDE_GLOBAL_CONFIG_KEYS: readonly string[] = [
  'autoConnectIde',
  'autoInstallIdeExtension',
  'claudeInChromeDefaultEnabled',
  'copyFullResponse',
  'copyOnSelect',
  'defaultToAgentsView',
  'diffTool',
  'externalEditorContext',
  'leftArrowOpensAgents',
  'permissionExplainerEnabled',
  'prStatusFooterEnabled',
  'showNotificationPreviews',
  'teammateDefaultModel',
  'theme',
];

/** Lists of MCP server names, per project. */
const SERVER_LISTS: ReadonlyMap<string, ClaudeJsonChangeKind> = new Map([
  ['enabledMcpServers', 'configuration'],
  ['disabledMcpServers', 'configuration'],
  ['enabledMcpjsonServers', 'approval'],
  ['disabledMcpjsonServers', 'approval'],
]);

/** Lists reported as a count, because an entry's text could hold a secret. */
const COUNTED_LISTS: ReadonlyMap<string, ClaudeJsonChangeKind> = new Map([
  ['allowedTools', 'approval'],
  ['mcpContextUris', 'configuration'],
]);

/** Yes/no approvals; missing means no. */
const APPROVAL_FLAGS: readonly string[] = [
  'hasTrustDialogAccepted',
  'hasClaudeMdExternalIncludesApproved',
  'enableAllProjectMcpServers',
  'bypassPermissionsModeAccepted',
];

const API_KEYS: readonly string[] = ['customApiKeyResponses', 'primaryApiKey'];

/** The parts of `oauthAccount` that say who is signed in; the rest is refreshed in the background. */
const ACCOUNT_IDENTITY: readonly string[] = ['accountUuid', 'organizationUuid', 'emailAddress'];

const STATE_KEYS: ReadonlySet<string> = new Set([
  'autoDefaultNoticeOnAccount',
  'autoUpdatesProtectedForNative',
  'changelogLastFetched',
  'claudeCodeFirstTokenDate',
  'exampleFilesGeneratedAt',
  'firstStartTime',
  'firstStartVersion',
  'githubRepoPaths',
  'hasClaudeMdExternalIncludesWarningShown',
  'hasCompletedOnboarding',
  'hasCompletedProjectOnboarding',
  'hasVisitedPasses',
  'installMethod',
  'keyExchangesTriedAt',
  'lowerAutoWindowAskedOf',
  'machineID',
  'migrationVersion',
  'numStartups',
  'otherHostRepoPaths',
  'seenNotifications',
  'shiftEnterKeyBindingInstalled',
  'startupPrefetchedAt',
  'userID',
]);

/** Naming habits of Claude's own state, so a new counter in the next release isn't news. */
const STATE_PATTERN = /^(last|tip|cached|hasSeen|hasReset|officialMarketplace)|(Count|Counts|Usage|History|Cache)$/;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function object(value: unknown): Json {
  return isObject(value) ? value : {};
}

/** An own property only: a server can be called "constructor". */
function get(from: Json, key: string): unknown {
  return Object.hasOwn(from, key) ? from[key] : undefined;
}

/** JSON text with sorted keys, so a rewrite in another key order is not a change. */
function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, v: unknown) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
}

function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function direction(before: unknown, after: unknown): ClaudeJsonChange['change'] {
  if (before === undefined) return 'added';
  return after === undefined ? 'removed' : 'changed';
}

function keysOf(a: Json, b: Json): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** True when both readings are missing or have the shape this module knows how to compare. */
function shaped(a: unknown, b: unknown, is: (value: unknown) => boolean): boolean {
  return [a, b].every((v) => v === undefined || is(v));
}

function diffServers(before: Json, after: Json, where: { project?: string }): ClaudeJsonChange[] {
  const out: ClaudeJsonChange[] = [];
  for (const name of keysOf(before, after)) {
    const was = get(before, name);
    const is = get(after, name);
    if (same(was, is)) continue;
    const change = direction(was, is);
    const a = object(was);
    const b = object(is);
    const fields = change === 'changed' ? keysOf(a, b).filter((f) => !same(get(a, f), get(b, f))) : [];
    out.push({ kind: 'configuration', change, key: 'mcpServers', ...where, name, ...(fields.length ? { fields } : {}) });
  }
  return out;
}

function diffKey(key: string, before: unknown, after: unknown, where: { project?: string }): ClaudeJsonChange[] {
  if (same(before, after)) return [];
  const change = direction(before, after);
  // A known key in a shape this module doesn't know is still a change: name it, without details.
  if (key === 'mcpServers') {
    if (!shaped(before, after, isObject)) return [{ kind: 'configuration', change, key, ...where }];
    return diffServers(object(before), object(after), where);
  }

  const serverList = SERVER_LISTS.get(key);
  const countedList = COUNTED_LISTS.get(key);
  if (serverList || countedList) {
    if (!shaped(before, after, isStrings)) return [{ kind: (serverList ?? countedList) as ClaudeJsonChangeKind, change, key, ...where }];
    const a = (before ?? []) as string[];
    const b = (after ?? []) as string[];
    const added = b.filter((v) => !a.includes(v));
    const removed = a.filter((v) => !b.includes(v));
    if (serverList) {
      return [
        ...added.map((name) => ({ kind: serverList, change: 'added' as const, key, ...where, name })),
        ...removed.map((name) => ({ kind: serverList, change: 'removed' as const, key, ...where, name })),
      ];
    }
    const kind = countedList as ClaudeJsonChangeKind;
    return [
      ...(added.length ? [{ kind, change: 'added' as const, key, ...where, count: added.length }] : []),
      ...(removed.length ? [{ kind, change: 'removed' as const, key, ...where, count: removed.length }] : []),
    ];
  }

  if (APPROVAL_FLAGS.includes(key)) {
    if (!shaped(before, after, (v) => typeof v === 'boolean')) return [{ kind: 'unrecognized', change, key, ...where }];
    if ((before === true) === (after === true)) return [];
    return [{ kind: 'approval', change: after === true ? 'added' : 'removed', key, ...where }];
  }
  if (key === 'oauthAccount') {
    const a = object(before);
    const b = object(after);
    const moved = ACCOUNT_IDENTITY.some((k) => !same(a[k], b[k]));
    return [{ kind: moved ? 'account' : 'state', change, key, ...where }];
  }

  if (API_KEYS.includes(key)) return [{ kind: 'account', change, key, ...where }];
  if (CLAUDE_GLOBAL_CONFIG_KEYS.includes(key) && !where.project) {
    return [{ kind: 'configuration', change, key, ...(typeof after === 'boolean' ? { value: after } : {}) }];
  }
  return [{ kind: STATE_KEYS.has(key) || STATE_PATTERN.test(key) ? 'state' : 'unrecognized', change, key, ...where }];
}

/**
 * True when an allowlisted key is in step with the real file because the sync carried it. The sync
 * only grants, so matching on false or missing is no sign of it: that would hide a withdrawal.
 */
function inStep(value: unknown, real: unknown): boolean {
  return value !== undefined && value !== false && same(value, real);
}

/**
 * Every difference between two readings of a profile's .claude.json, classified. Pure.
 *
 * `real` is your own .claude.json when trust syncs. An allowlisted key that now has the same value
 * there is in step already (the sync carried it one way or the other), so it is left out. One
 * with another value there is marked: the next launch replaces it.
 */
export function diffClaudeJson(before: Json, after: Json, real?: Json): ClaudeJsonChange[] {
  const out: ClaudeJsonChange[] = [];
  for (const key of keysOf(before, after)) {
    if (key === 'projects') continue;
    const allowed = real !== undefined && CLAUDE_TOP_LEVEL_ALLOW.includes(key);
    if (allowed && inStep(get(after, key), get(real, key))) continue;
    const changes = diffKey(key, get(before, key), get(after, key), {});
    out.push(...(allowed && get(real, key) !== undefined ? changes.map((c) => ({ ...c, replacedAtLaunch: true as const })) : changes));
  }
  if (!shaped(before.projects, after.projects, isObject) && !same(before.projects, after.projects)) {
    out.push({ kind: 'unrecognized', change: direction(before.projects, after.projects), key: 'projects' });
  }
  const a = object(before.projects);
  const b = object(after.projects);
  const realProjects = object(real?.projects);
  for (const project of keysOf(a, b)) {
    const was = get(a, project);
    const is = get(b, project);
    if (!shaped(was, is, isObject) && !same(was, is)) out.push({ kind: 'unrecognized', change: direction(was, is), key: 'projects', project });
    const from = object(was);
    const to = object(is);
    const mine = object(get(realProjects, project));
    for (const key of keysOf(from, to)) {
      if (real && CLAUDE_PROJECT_ALLOW.includes(key) && inStep(get(to, key), get(mine, key))) continue;
      out.push(...diffKey(key, get(from, key), get(to, key), { project }));
    }
  }
  return out;
}

const NAMES_SHOWN = 8;

/** Names come from files and repos: escape anything a terminal would act on, and keep them short. */
function show(name: string): string {
  const short = name.length > 200 ? `${name.slice(0, 200)}...` : name;
  return short.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u${(c.codePointAt(0) as number).toString(16).padStart(4, '0')}`);
}

const APPROVAL_TEXT: Readonly<Record<string, string>> = {
  hasTrustDialogAccepted: 'folder trust',
  hasClaudeMdExternalIncludesApproved: 'CLAUDE.md imports from outside the folder',
  enableAllProjectMcpServers: 'all .mcp.json servers',
  bypassPermissionsModeAccepted: 'bypass-permissions mode',
};

const LIST_TEXT: Readonly<Record<string, string>> = {
  enabledMcpServers: 'enabled MCP servers',
  disabledMcpServers: 'disabled MCP servers',
  enabledMcpjsonServers: 'approved .mcp.json servers',
  disabledMcpjsonServers: 'rejected .mcp.json servers',
};

function describeOne(c: ClaudeJsonChange): string {
  const where = c.project ? ` in ${show(c.project)}` : '';
  if (c.key === 'mcpServers' && c.name !== undefined) {
    const fields = c.fields ? ` (${c.fields.map(show).join(', ')})` : '';
    return `MCP server "${show(c.name)}" ${c.change}${fields}${where || ' for all folders'}`;
  }
  if (c.name !== undefined) return `"${show(c.name)}" ${c.change === 'added' ? 'added to' : 'removed from'} ${LIST_TEXT[c.key] ?? c.key}${where}`;
  if (c.count !== undefined) return `${c.key}: ${c.count} ${c.count === 1 ? 'entry' : 'entries'} ${c.change}${where}`;
  if (c.kind === 'approval' && c.key in APPROVAL_TEXT) return `${APPROVAL_TEXT[c.key] ?? c.key} ${c.change === 'added' ? 'granted' : 'withdrawn'}${where}`;
  if (c.key === 'oauthAccount') return c.change === 'added' ? 'signed in' : c.change === 'removed' ? 'signed out' : 'account details changed';
  if (c.kind === 'account') return `API key details ${c.change} (${c.key})`;
  if (c.value !== undefined) return `${c.key} set to ${c.value}`;
  return `${c.key} ${c.change}${where}${c.replacedAtLaunch ? " (the next launch puts your own config's value back)" : ''}`;
}

/**
 * Lines for the person, or none when only Claude's own state moved. Never prints a value other
 * than a config key's true or false.
 */
export function describeClaudeJsonChanges(changes: readonly ClaudeJsonChange[]): string[] {
  const lines: string[] = [];
  for (const kind of ['configuration', 'approval', 'account'] as const) {
    for (const c of changes) if (c.kind === kind) lines.push(`${kind}: ${describeOne(c)}`);
  }
  const unknown = [...new Set(changes.filter((c) => c.kind === 'unrecognized').map((c) => c.key))].sort();
  if (unknown.length) {
    const more = unknown.length > NAMES_SHOWN ? ` and ${unknown.length - NAMES_SHOWN} more` : '';
    lines.push(`not recognized, may be configuration or Claude's own state: ${unknown.slice(0, NAMES_SHOWN).map(show).join(', ')}${more}`);
  }
  return lines;
}
