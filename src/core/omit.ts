/**
 * What a layer leaves out of the layers it builds on: `omit` in its definition, and omit.local.json for
 * what sessions removed. An omit never touches the layer's own items.
 *
 * It follows the same path as the items do. A layer that omits something passes it on no further, so an
 * item is left out of a hat when every way from the hat down to the layer that brings it goes through
 * one that omits it. What another layer still brings stays.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClaudePermissions, Finding, HostId, LoadedLayer, OmitEntry, OmitInput } from '../types.ts';
import { HOST_IDS } from '../types.ts';
import { HatsError } from './errors.ts';
import { canonicalJson } from './hash.ts';

export const OMIT_FILE = 'omit.local.json';

const NAMED = ['skills', 'agents', 'commands', 'mcpServers', 'plugins', 'marketplaces', 'rules'] as const;
export type NamedKind = (typeof NAMED)[number];
const WHAT: Readonly<Record<NamedKind, string>> = {
  skills: 'skill',
  agents: 'subagent',
  commands: 'command',
  mcpServers: 'MCP server',
  plugins: 'plugin',
  marketplaces: 'marketplace',
  rules: 'rules file',
};
const LISTS = ['allow', 'ask', 'deny'] as const;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Checks an `omit` value. An unknown key is an error, because ignoring it would leave the item in. */
export function checkOmit(value: unknown, where: string): OmitInput {
  const bad = (message: string): never => {
    throw new HatsError('invalid-omit', `${where}: ${message}`);
  };
  const keysOf = (obj: unknown, at: string, allowed: readonly string[]): Obj => {
    if (!isObj(obj)) return bad(`${at} must be an object`);
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) bad(`${at} has an unknown key "${key}"; it takes ${allowed.join(', ')}`);
    return obj;
  };
  const list = (items: unknown, at: string, fits: (item: unknown) => boolean, what: string): void => {
    if (items !== undefined && !(Array.isArray(items) && items.every(fits))) bad(`${at} must be a list of ${what}`);
  };
  const isPath = (path: unknown): boolean => Array.isArray(path) && path.length > 0 && path.every(isText);
  const omit = keysOf(value, 'omit', [...NAMED, 'permissions', 'settings', 'entries']);
  for (const kind of NAMED) list(omit[kind], kind, isText, 'names');
  if (omit.permissions !== undefined) {
    const permissions = keysOf(omit.permissions, 'permissions', HOST_IDS);
    if (permissions['claude-code'] !== undefined) {
      const lists = keysOf(permissions['claude-code'], 'permissions.claude-code', LISTS);
      for (const name of LISTS) list(lists[name], `permissions.claude-code.${name}`, isText, 'rules');
    }
    list(permissions.codex, 'permissions.codex', isText, 'rules, each as it is written');
  }
  if (omit.settings !== undefined) {
    const settings = keysOf(omit.settings, 'settings', HOST_IDS);
    for (const host of HOST_IDS) list(settings[host], `settings.${host}`, isPath, `key paths, such as ["env", "NAME"]`);
  }
  if (omit.entries !== undefined) {
    const entries = keysOf(omit.entries, 'entries', HOST_IDS);
    const isEntry = (entry: unknown): boolean => isObj(entry) && isPath(entry.at) && entry.value !== undefined && Object.keys(entry).length === 2;
    for (const host of HOST_IDS) list(entries[host], `entries.${host}`, isEntry, '{ at: [keys], value } objects');
  }
  return omit as OmitInput;
}

/** A layer's omits, from its definition and its omit.local.json. No file means none; one that can't be used is an error. */
export async function readOmits(dir: string, definition: unknown, where: string): Promise<OmitInput[]> {
  const omits = definition === undefined ? [] : [checkOmit(definition, where)];
  const file = join(dir, OMIT_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return omits;
    throw new HatsError('invalid-omit', `${file} can't be read (${(error as Error).message}), so it isn't known what to leave out.`, file);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message can quote the file, which can hold a secret.
    throw new HatsError('invalid-omit', `${file} isn't valid JSON, so it isn't known what to leave out.`, file);
  }
  return [...omits, checkOmit(value, file)];
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

interface Omit {
  /** The layer that omits. */
  by: string;
  /** For a message. Never a value, which can be a secret. */
  what: string;
  /** Set when something it names was found below it: left out, or still there by another way. */
  found?: 'dropped' | 'kept';
  /** What has to have looked before "nothing has it" can be said. */
  lookedAtBy: string;
}

/** The omits of one build, and what came of each. */
export class Omits {
  readonly #byKey = new Map<string, Omit[]>();
  readonly #gets = new Map<string, ReadonlySet<string>>();
  readonly #looked = new Set<string>();
  readonly #layers: readonly LoadedLayer[];
  readonly #lists: ReadonlyMap<string, readonly string[]>;
  readonly #hat: string;

  /** `lists` has each layer's own `layers`. The hat is the last of `layers`. */
  constructor(layers: readonly LoadedLayer[], lists: ReadonlyMap<string, readonly string[]>) {
    this.#layers = layers;
    this.#lists = lists;
    this.#hat = layers.at(-1)!.name;
    for (const layer of layers) for (const omit of layer.omits ?? []) this.#add(layer.name, omit);
  }

  #add(by: string, omit: OmitInput): void {
    const add = (key: string, what: string, lookedAtBy = 'core'): void => {
      const all = this.#byKey.get(key) ?? [];
      if (!all.some((o) => o.by === by)) all.push({ by, what, lookedAtBy });
      this.#byKey.set(key, all);
    };
    for (const kind of NAMED) {
      for (const name of omit[kind] ?? []) add(nameKey(kind, name), `${WHAT[kind]} ${name}`, kind === 'rules' ? 'core' : kind === 'marketplaces' ? 'plugins' : kind);
    }
    for (const list of LISTS) for (const rule of omit.permissions?.['claude-code']?.[list] ?? []) add(`permission:${list}:${rule}`, `a Claude Code ${list} rule`);
    for (const rule of omit.permissions?.codex ?? []) add(`codex-rule:${codexRuleKey(rule)}`, 'a Codex rule');
    for (const host of HOST_IDS) {
      for (const path of omit.settings?.[host] ?? []) add(settingKey(host, path), `the ${host} setting ${path.join('.')}`);
      for (const { at, value } of omit.entries?.[host] ?? []) add(entryKey(host, at, value), `an entry of ${at.join('.')} for ${host}`, at[0] === 'hooks' ? `hooks:${host}` : 'core');
    }
  }

  get any(): boolean {
    return this.#byKey.size > 0;
  }

  /** The layers that the hat still gets this from: reached without going through one that omits it. */
  #reached(key: string, omits: readonly Omit[]): ReadonlySet<string> {
    let reached = this.#gets.get(key) as Set<string> | undefined;
    if (reached !== undefined) return reached;
    reached = new Set();
    const next = [this.#hat];
    while (next.length > 0) {
      const name = next.pop()!;
      if (reached.has(name)) continue;
      reached.add(name);
      if (!omits.some((o) => o.by === name)) next.push(...(this.#lists.get(name) ?? []));
    }
    this.#gets.set(key, reached);
    return reached;
  }

  #drops(layer: string, key: string): boolean {
    const omits = this.#byKey.get(key);
    if (omits === undefined) return false;
    const dropped = !this.#reached(key, omits).has(layer);
    for (const omit of omits) {
      if (!this.#layers.find((l) => l.name === omit.by)?.below?.includes(layer)) continue;
      if (dropped) omit.found ??= 'dropped';
      else omit.found = 'kept';
    }
    return dropped;
  }

  /** Whether this item of `layer` is left out of the build. Every item is asked about, and several names can mean one. */
  drops(layer: string, kind: NamedKind, ...names: string[]): boolean {
    return names.map((name) => this.#drops(layer, nameKey(kind, name))).includes(true);
  }

  /** A plugin goes with its marketplace, as it does when a marketplace is removed in the host. */
  dropsPlugin(layer: string, id: string): boolean {
    const byName = this.drops(layer, 'plugins', id);
    return this.drops(layer, 'marketplaces', id.slice(id.lastIndexOf('@') + 1)) || byName;
  }

  dropsEntry(layer: string, host: HostId, at: readonly string[], value: unknown): boolean {
    return this.#drops(layer, entryKey(host, at, value));
  }

  /** Says that every item of a kind, or `hooks:<host>`, has been asked about. */
  looked(...kinds: string[]): void {
    for (const kind of kinds) this.#looked.add(kind);
  }

  /** A layer without the parts that core reads: settings, permissions, plugin references and rules files. */
  apply(layer: LoadedLayer): LoadedLayer {
    if (!this.any) return layer;
    const { name } = layer;
    const settings = { ...layer.settings };
    const session = { ...layer.sessionSettings };
    for (const host of HOST_IDS) {
      settings[host] = this.#settings(layer, host, settings[host]);
      if (session[host] !== undefined) session[host] = this.#settings(layer, host, session[host]);
    }
    const claude = layer.permissions['claude-code'];
    const keep = (list: (typeof LISTS)[number]): string[] => claude[list].filter((rule) => !this.#drops(name, `permission:${list}:${rule}`));
    return {
      ...layer,
      settings,
      ...(layer.sessionSettings === undefined ? {} : { sessionSettings: session }),
      permissions: { 'claude-code': { allow: keep('allow'), ask: keep('ask'), deny: keep('deny') } satisfies Required<ClaudePermissions>, codex: this.#codexRules(name, layer.permissions.codex) },
      plugins: layer.plugins.filter((ref) => !this.dropsPlugin(name, `${ref.plugin}@${ref.marketplace}`)),
      ...(layer.rules === undefined ? {} : { rules: layer.rules.filter((rule) => !this.drops(name, 'rules', rule.path)) }),
    };
  }

  #settings(layer: LoadedLayer, host: HostId, settings: Readonly<Obj>): Obj {
    const tables: Readonly<Record<string, NamedKind>> =
      host === 'codex' ? { mcp_servers: 'mcpServers', agents: 'agents', plugins: 'plugins', marketplaces: 'marketplaces' } : { enabledPlugins: 'plugins', extraKnownMarketplaces: 'marketplaces' };
    const walk = (value: Readonly<Obj>, at: readonly string[]): Obj => {
      const out: Obj = {};
      for (const [key, item] of Object.entries(value)) {
        const path = [...at, key];
        const kind = at.length === 1 && Object.hasOwn(tables, at[0]!) ? tables[at[0]!] : undefined;
        const named = kind !== undefined && (kind === 'plugins' ? this.dropsPlugin(layer.name, key) : this.drops(layer.name, kind, key));
        if (this.#drops(layer.name, settingKey(host, path)) || named) continue;
        if (Array.isArray(item)) {
          const kept = item.filter((entry) => !this.dropsEntry(layer.name, host, path, entry));
          if (kept.length > 0 || item.length === 0) out[key] = kept;
        } else if (isObj(item) && Object.keys(item).length > 0 && !(item instanceof Date)) {
          const kept = walk(item, path);
          if (Object.keys(kept).length > 0) out[key] = kept;
        } else out[key] = item;
      }
      return out;
    };
    return walk(settings, []);
  }

  #codexRules(layer: string, text: string): string {
    let out = '';
    let dropped = false;
    for (const part of splitCodexRules(text)) {
      if (part.rule && this.#drops(layer, `codex-rule:${codexRuleKey(part.text)}`)) dropped = true;
      else out += part.text;
    }
    return dropped ? out.trim() : text;
  }

  /** Omits that did nothing. */
  findings(): Finding[] {
    const findings: Finding[] = [];
    for (const omit of [...this.#byKey.values()].flat()) {
      if (omit.found === 'dropped' || (omit.found === undefined && omit.lookedAtBy !== 'core' && !this.#looked.has(omit.lookedAtBy))) continue;
      const message =
        omit.found === 'kept'
          ? `${omit.by} omits ${omit.what}, but the hat also gets it from another layer, so it stays. Omit it in ${this.#hat} to leave it out.`
          : `${omit.by} omits ${omit.what}, but nothing it builds on has it.`;
      findings.push({ severity: 'soft', code: omit.found === 'kept' ? 'omit-still-there' : 'omit-unused', message, layer: omit.by });
    }
    return findings;
  }
}

/** Claude Code calls commands/go/fast.md `go:fast`. */
const nameKey = (kind: NamedKind, name: string): string => `${kind}:${kind === 'commands' ? name.replaceAll('/', ':') : name}`;
const settingKey = (host: HostId, path: readonly string[]): string => `setting:${host}:${JSON.stringify(path)}`;
const entryKey = (host: HostId, at: readonly string[], value: unknown): string => `entry:${host}:${JSON.stringify(at)}:${canonicalJson(value)}`;

/** Rules text as its statements and what is between them. Joined, the parts are the text again. */
export function splitCodexRules(text: string): { rule: boolean; text: string }[] {
  const parts: { rule: boolean; text: string }[] = [];
  let between = '';
  let at = 0;
  while (at < text.length) {
    const gap = /^(?:\s+|#[^\n]*)/.exec(text.slice(at))?.[0];
    if (gap !== undefined) {
      between += gap;
      at += gap.length;
      continue;
    }
    if (between !== '') parts.push({ rule: false, text: between });
    between = '';
    let depth = 0;
    const start = at;
    while (at < text.length) {
      const token = TOKEN.exec(text.slice(at))![0];
      if (/^[([{]$/.test(token)) depth++;
      else if (/^[)\]}]$/.test(token)) depth--;
      else if (depth <= 0 && (token === '\n' || token.startsWith('#'))) break;
      at += token.length;
    }
    parts.push({ rule: true, text: text.slice(start, at) });
  }
  if (between !== '') parts.push({ rule: false, text: between });
  return parts;
}

/** A string, a comment, or one character. */
const TOKEN = /^(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#[^\n]*|[\s\S])/;

/** The same for two rules that differ only in spacing, comments and trailing commas. */
function codexRuleKey(rule: string): string {
  let key = '';
  for (let at = 0; at < rule.length; ) {
    const token = TOKEN.exec(rule.slice(at))![0];
    at += token.length;
    if (/^\s$/.test(token) || token.startsWith('#')) continue;
    if (/^[)\]}]$/.test(token)) key = key.replace(/,$/, '');
    key += token;
  }
  return key;
}
