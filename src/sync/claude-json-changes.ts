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
const SERVER_LISTS: Readonly<Record<string, ClaudeJsonChangeKind>> = {
  enabledMcpServers: 'configuration',
  disabledMcpServers: 'configuration',
  enabledMcpjsonServers: 'approval',
  disabledMcpjsonServers: 'approval',
};

/** Lists reported as a count, because an entry's text could hold a secret. */
const COUNTED_LISTS: Readonly<Record<string, ClaudeJsonChangeKind>> = {
  allowedTools: 'approval',
  mcpContextUris: 'configuration',
};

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
  'firstStartTime',
  'firstStartVersion',
  'hasClaudeMdExternalIncludesWarningShown',
  'hasCompletedOnboarding',
  'hasCompletedProjectOnboarding',
  'lowerAutoWindowAskedOf',
  'machineID',
  'migrationVersion',
  'numStartups',
  'seenNotifications',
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

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function diffServers(before: Json, after: Json, where: { project?: string }): ClaudeJsonChange[] {
  const out: ClaudeJsonChange[] = [];
  for (const name of keysOf(before, after)) {
    if (same(before[name], after[name])) continue;
    const change = direction(before[name], after[name]);
    const a = object(before[name]);
    const b = object(after[name]);
    const fields = change === 'changed' ? keysOf(a, b).filter((f) => !same(a[f], b[f])) : [];
    out.push({ kind: 'configuration', change, key: 'mcpServers', ...where, name, ...(fields.length ? { fields } : {}) });
  }
  return out;
}

function diffKey(key: string, before: unknown, after: unknown, where: { project?: string }): ClaudeJsonChange[] {
  if (same(before, after)) return [];
  if (key === 'mcpServers') return diffServers(object(before), object(after), where);

  const serverList = SERVER_LISTS[key];
  const countedList = COUNTED_LISTS[key];
  if (serverList || countedList) {
    const a = strings(before);
    const b = strings(after);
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
    if ((before === true) === (after === true)) return [];
    return [{ kind: 'approval', change: after === true ? 'added' : 'removed', key, ...where }];
  }
  if (key === 'oauthAccount') {
    const a = object(before);
    const b = object(after);
    const moved = ACCOUNT_IDENTITY.some((k) => !same(a[k], b[k]));
    return [{ kind: moved ? 'account' : 'state', change: direction(before, after), key, ...where }];
  }

  const change = direction(before, after);
  if (API_KEYS.includes(key)) return [{ kind: 'account', change, key, ...where }];
  if (CLAUDE_GLOBAL_CONFIG_KEYS.includes(key) && !where.project) {
    return [{ kind: 'configuration', change, key, ...(typeof after === 'boolean' ? { value: after } : {}) }];
  }
  return [{ kind: STATE_KEYS.has(key) || STATE_PATTERN.test(key) ? 'state' : 'unrecognized', change, key, ...where }];
}

/**
 * Every difference between two readings of a profile's .claude.json, classified. Pure.
 *
 * `real` is your own .claude.json when trust syncs. An allowlisted key that now has the same value
 * there is in step already (the sync carried it one way or the other), so it is left out.
 */
export function diffClaudeJson(before: Json, after: Json, real?: Json): ClaudeJsonChange[] {
  const out: ClaudeJsonChange[] = [];
  for (const key of keysOf(before, after)) {
    if (key === 'projects') continue;
    if (real && CLAUDE_TOP_LEVEL_ALLOW.includes(key) && same(after[key], real[key])) continue;
    out.push(...diffKey(key, before[key], after[key], {}));
  }
  const a = object(before.projects);
  const b = object(after.projects);
  const realProjects = object(real?.projects);
  for (const project of keysOf(a, b)) {
    const from = object(a[project]);
    const to = object(b[project]);
    const mine = object(realProjects[project]);
    for (const key of keysOf(from, to)) {
      if (real && CLAUDE_PROJECT_ALLOW.includes(key) && same(to[key], mine[key])) continue;
      out.push(...diffKey(key, from[key], to[key], { project }));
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
  if (c.key === 'mcpServers') {
    const fields = c.fields ? ` (${c.fields.map(show).join(', ')})` : '';
    return `MCP server "${show(c.name ?? '')}" ${c.change}${fields}${where || ' for all folders'}`;
  }
  if (c.name !== undefined) return `"${show(c.name)}" ${c.change === 'added' ? 'added to' : 'removed from'} ${LIST_TEXT[c.key] ?? c.key}${where}`;
  if (c.count !== undefined) return `${c.key}: ${c.count} ${c.count === 1 ? 'entry' : 'entries'} ${c.change}${where}`;
  if (c.kind === 'approval') return `${APPROVAL_TEXT[c.key] ?? c.key} ${c.change === 'added' ? 'granted' : 'withdrawn'}${where}`;
  if (c.key === 'oauthAccount') return c.change === 'added' ? 'signed in' : c.change === 'removed' ? 'signed out' : 'signed in to a different account';
  if (c.kind === 'account') return `API key details ${c.change} (${c.key})`;
  if (c.value !== undefined) return `${c.key} set to ${c.value}`;
  return `${c.key} ${c.change}${where}`;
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
