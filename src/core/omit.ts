/**
 * What a layer leaves out of the layers it builds on: `omit` in its definition, and omit.local.json for
 * what sessions removed. An omit never touches the layer's own items.
 *
 * It follows the same path as the items do. A layer that omits something passes it on no further, so an
 * item is left out of a hat when every way from the hat down to the layer that brings it goes through
 * one that omits it. What another layer still brings stays.
 */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClaudePermissions, Finding, HostId, LoadedLayer, OmitEntry, OmitInput } from '../types.ts';
import { HOST_IDS } from '../types.ts';
import { canCombine } from './combined.ts';
import { HatsError } from './errors.ts';
import { canonicalJson } from './hash.ts';

export const OMIT_FILE = 'omit.local.json';

const NAMED = ['skills', 'agents', 'commands', 'mcpServers', 'plugins', 'marketplaces', 'rules', 'instructions'] as const;
export type NamedKind = (typeof NAMED)[number];
const WHAT: Readonly<Record<NamedKind, string>> = {
  skills: 'skill',
  agents: 'subagent',
  commands: 'command',
  mcpServers: 'MCP server',
  plugins: 'plugin',
  marketplaces: 'marketplace',
  rules: 'rules file',
  instructions: 'instructions of',
};
const LISTS = ['allow', 'ask', 'deny'] as const;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * Checks an `omit` value. An unknown key is an error, because ignoring it would leave the item in.
 * `quote`: whether the error may name that key. What sessions wrote can hold a secret anywhere.
 */
export function checkOmit(value: unknown, where: string, quote = true): OmitInput {
  const bad = (message: string): never => {
    throw new HatsError('invalid-omit', `${where}: ${message}`);
  };
  const keysOf = (obj: unknown, at: string, allowed: readonly string[]): Obj => {
    if (!isObj(obj)) return bad(`${at} must be an object`);
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) bad(`${at} has an unknown key${quote ? ` "${key}"` : ''}; it takes ${allowed.join(', ')}`);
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
    // A link's target isn't part of the layer's hash, so a change there would go unnoticed.
    if ((await lstat(file)).isSymbolicLink()) throw new Error('it is a link; put the file itself in the folder');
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
  return [...omits, checkOmit(value, file, false)];
}

/** All of them as one, each thing once. */
export function mergeOmits(...omits: readonly OmitInput[]): OmitInput {
  return omits.reduce<OmitInput>((all, omit) => combine(all, omit, (a, b) => [...a, ...b.filter((item) => !has(a, item))]), {});
}

/** `omit` without what `other` has. */
export function withoutOmits(omit: OmitInput, other: OmitInput): OmitInput {
  return combine(omit, other, (a, b) => a.filter((item) => !has(b, item)));
}

const has = (list: readonly unknown[], item: unknown): boolean => list.some((other) => canonicalJson(other) === canonicalJson(item));

/** Combines two omits list by list. Empty lists and objects are left out. */
function combine(a: OmitInput, b: OmitInput, lists: (a: readonly unknown[], b: readonly unknown[]) => unknown[]): OmitInput {
  const walk = (left: unknown, right: unknown): unknown => {
    if (!isObj(left) && !isObj(right)) {
      const list = lists((left ?? []) as unknown[], (right ?? []) as unknown[]);
      return list.length > 0 ? list : undefined;
    }
    const [one, two] = [(left ?? {}) as Obj, (right ?? {}) as Obj];
    const entries = [...new Set([...Object.keys(one), ...Object.keys(two)])].map((key) => [key, walk(one[key], two[key])] as const).filter(([, value]) => value !== undefined);
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  };
  return (walk(a, b) ?? {}) as OmitInput;
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

interface Omit {
  /** The layer that omits. */
  by: string;
  /** This one alone, in the form it is written in. */
  part: OmitInput;
  /** For a message. Never a value, which can be a secret. */
  what: string;
  /** Set when it names a setting that layers don't combine, so it can't come another way (combined.ts). */
  neverCombined?: true;
  /** Set when something it names was found in another layer: left out, or still there by another way. */
  found?: 'dropped' | 'kept';
  /** The contributor that has to have looked before "nothing has it" can be said. */
  lookedAtBy?: string;
}

type Table = { host: HostId; key: string; kind: NamedKind };
/** Settings tables whose keys are names of items. */
const TABLES: readonly Table[] = [
  { host: 'codex', key: 'mcp_servers', kind: 'mcpServers' },
  { host: 'codex', key: 'agents', kind: 'agents' },
  { host: 'codex', key: 'plugins', kind: 'plugins' },
  { host: 'codex', key: 'marketplaces', kind: 'marketplaces' },
  { host: 'claude-code', key: 'mcpServers', kind: 'mcpServers' },
  { host: 'claude-code', key: 'enabledPlugins', kind: 'plugins' },
  { host: 'claude-code', key: 'extraKnownMarketplaces', kind: 'marketplaces' },
];
const tableOf = (host: HostId, key: string | undefined): Table | undefined => TABLES.find((t) => t.host === host && t.key === key);

/** The omits of one build, and what came of each. */
export class Omits {
  readonly #byKey = new Map<string, Omit[]>();
  readonly #looked = new Set<string>();
  readonly #below: ReadonlyMap<string, readonly string[]>;
  readonly #lists: ReadonlyMap<string, readonly string[]>;
  readonly #hat: string;
  /** Codex tables that lost something, as `table.name`. */
  readonly #cut = new Set<string>();

  /** `lists` has each layer's own `layers`. The hat is the last of `layers`. */
  constructor(layers: readonly LoadedLayer[], lists: ReadonlyMap<string, readonly string[]>) {
    this.#below = new Map(layers.map((l) => [l.name, l.below ?? []]));
    this.#lists = lists;
    this.#hat = layers.at(-1)!.name;
    for (const layer of layers) for (const omit of layer.omits ?? []) this.#add(layer.name, omit);
  }

  #add(by: string, omit: OmitInput): void {
    const add = (key: string, part: OmitInput, what: string, lookedAtBy?: string, combined = true): void => {
      const all = this.#byKey.get(key) ?? [];
      if (!all.some((o) => o.by === by)) all.push({ by, part, what, ...(lookedAtBy === undefined ? {} : { lookedAtBy }), ...(combined ? {} : { neverCombined: true }) });
      this.#byKey.set(key, all);
    };
    /** Who reads what is at a settings path, besides core. */
    const reader = (host: HostId, top: string): string | undefined => {
      const kind = tableOf(host, top)?.kind;
      return top === 'hooks' || kind === 'mcpServers' || kind === 'agents' ? `content:${host}` : kind === 'plugins' ? `plugins:${host}` : undefined;
    };
    for (const kind of NAMED) {
      for (const name of omit[kind] ?? []) add(nameKey(kind, name), { [kind]: [name] }, `${WHAT[kind]} ${name}`, kind === 'rules' || kind === 'instructions' ? undefined : kind === 'plugins' || kind === 'marketplaces' ? 'plugins' : 'content');
    }
    for (const list of LISTS) for (const rule of omit.permissions?.['claude-code']?.[list] ?? []) add(permissionKey(list, rule), { permissions: { 'claude-code': { [list]: [rule] } } }, `a Claude Code ${list} rule`);
    for (const rule of omit.permissions?.codex ?? []) add(`codex-rule:${codexRuleKey(rule)}`, { permissions: { codex: [rule] } }, 'a Codex rule');
    for (const host of HOST_IDS) {
      for (const path of omit.settings?.[host] ?? []) add(settingKey(host, path), { settings: { [host]: [path] } }, `the ${host} setting ${path.join('.')}`, reader(host, path[0]!), canCombine(host, path));
      for (const { at, value } of omit.entries?.[host] ?? []) add(entryKey(host, at, value), { entries: { [host]: [{ at, value }] } }, `an entry of ${at.join('.')} for ${host}`, reader(host, at[0]!), canCombine(host, at));
    }
  }

  get any(): boolean {
    return this.#byKey.size > 0;
  }

  /** Whether the hat still gets something from a layer: reached without going through one that omits it. */
  #reaches(layer: string, omits: readonly { by: string }[], from = [this.#hat]): boolean {
    const seen = new Set<string>();
    const next = [...from];
    while (next.length > 0) {
      const name = next.pop()!;
      if (name === layer) return true;
      if (seen.has(name)) continue;
      seen.add(name);
      if (!omits.some((o) => o.by === name)) next.push(...(this.#lists.get(name) ?? []));
    }
    return false;
  }

  /** Whether an item of `layer` is left out. `keys` are all the ways to name it, since each layer can use another. */
  #drops(layer: string, keys: readonly string[]): boolean {
    const omits = [...new Set(keys)].flatMap((key) => this.#byKey.get(key) ?? []);
    if (omits.length === 0) return false;
    const dropped = !this.#reaches(layer, omits);
    for (const omit of omits) {
      // A layer's own item, or one of a layer built on it, isn't what it omits.
      if (omit.by === layer || this.#below.get(layer)?.includes(omit.by)) continue;
      if (!dropped) omit.found = 'kept';
      else if (this.#below.get(omit.by)?.includes(layer)) omit.found ??= 'dropped';
    }
    return dropped;
  }

  /** Whether this item of `layer` is left out of the build. Every item is asked about, and several names can mean one. */
  drops(layer: string, kind: NamedKind, ...names: string[]): boolean {
    return this.#drops(layer, names.flatMap((name) => itemKeys(kind, name)));
  }

  /** The same for an item one host gets, which can also be omitted as a key of that host's settings. */
  dropsFor(host: HostId, layer: string, kind: NamedKind, name: string): boolean {
    const table = TABLES.find((t) => t.host === host && t.kind === kind);
    const dropped = this.#drops(layer, [...itemKeys(kind, name), ...(table === undefined ? [] : [settingKey(host, [table.key]), settingKey(host, [table.key, name])])]);
    if (dropped && table !== undefined && host === 'codex') this.#cut.add(`${table.key}.${name}`);
    return dropped;
  }

  /** Whether something was left out of this Codex table. */
  cut(table: string, name: string): boolean {
    return this.#cut.has(`${table}.${name}`);
  }

  /** Says that a contributor has asked about everything it reads for a host. */
  looked(contributor: 'content' | 'plugins', host: HostId): void {
    this.#looked.add(contributor).add(`${contributor}:${host}`);
  }

  /** A layer without the parts that core reads: settings, permissions and rules files. */
  apply(layer: LoadedLayer): LoadedLayer {
    if (!this.any) return layer;
    const { name } = layer;
    const settings = { ...layer.settings };
    const session = { ...layer.sessionSettings };
    for (const host of HOST_IDS) {
      settings[host] = this.settings(name, host, settings[host]);
      if (session[host] !== undefined) session[host] = this.settings(name, host, session[host]);
    }
    const { permissions = {} } = this.settings(name, 'claude-code', { permissions: layer.permissions['claude-code'] }) as { permissions?: ClaudePermissions };
    return {
      ...layer,
      settings,
      ...(layer.sessionSettings === undefined ? {} : { sessionSettings: session }),
      permissions: { 'claude-code': { allow: [], ask: [], deny: [], ...permissions }, codex: this.#codexRules(name, layer.permissions.codex) },
      ...(layer.rules === undefined ? {} : { rules: layer.rules.filter((rule) => !this.drops(name, 'rules', rule.path)) }),
    };
  }

  /** A layer's settings, or content in the form of settings, without what is omitted. `forms` gives the other ways to write an entry. */
  settings(layer: string, host: HostId, settings: Readonly<Obj>, forms: (entry: unknown) => unknown[] = () => []): Obj {
    /** Undefined when nothing is left of it. An omit of a key is asked about at everything under it. */
    const walk = (value: unknown, at: readonly string[], above: readonly string[]): unknown => {
      const table = at.length === 2 ? tableOf(host, at[0]) : undefined;
      const keys = at.length === 0 ? [] : [...above, settingKey(host, at), ...(table === undefined ? [] : itemKeys(table.kind, at[1]!))];
      const drops = (more: readonly string[] = []): boolean => {
        const dropped = this.#drops(layer, [...keys, ...more]);
        if (dropped && host === 'codex' && at.length > 1) this.#cut.add(`${at[0]}.${at[1]}`);
        return dropped;
      };
      if (Array.isArray(value) && value.length > 0) {
        const kept = value.filter((entry: unknown) => {
          const list = at.length === 2 && at[0] === 'permissions' && host === 'claude-code' && typeof entry === 'string' ? [permissionKey(at[1]!, entry)] : [];
          return !drops([...list, ...[entry, ...forms(entry)].map((form) => entryKey(host, at, form))]);
        });
        return kept.length > 0 ? kept : undefined;
      }
      if (isObj(value) && Object.keys(value).length > 0) {
        const kept = Object.entries(value).flatMap(([key, item]) => {
          const left = walk(item, [...at, key], keys);
          return left === undefined ? [] : [[key, left] as const];
        });
        return kept.length > 0 ? Object.fromEntries(kept) : undefined;
      }
      return at.length > 0 && drops() ? undefined : value;
    };
    return (walk(settings, [], []) ?? {}) as Obj;
  }

  /**
   * Instructions go one step further than omits: a layer that has its own for a host takes the place of those
   * of every layer below it there, and its template includes the parts it wants. `layers` is changed and returned.
   */
  instructions(layers: LoadedLayer[], included: ReadonlySet<string>): { layers: LoadedLayer[]; findings: Finding[] } {
    const has = (layer: LoadedLayer, host: HostId): boolean => `${layer.instructions.shared}${layer.instructions[host]}`.trim() !== '';
    const result = [...layers];
    const replaced = new Map<string, Set<string>>();
    for (const host of HOST_IDS) {
      const owners = layers.filter((layer) => has(layer, host)).map((layer) => ({ by: layer.name }));
      for (const [i, layer] of layers.entries()) {
        const added = layer.addedInstructions?.[host];
        if (!has(layer, host) && added === undefined) continue;
        const omitted = this.drops(layer.name, 'instructions', layer.name);
        if (!omitted && this.#reaches(layer.name, owners)) continue;
        const now = result[i]!;
        // Each host has its own copy from here on, since another host may still show it.
        const text = { shared: '', 'claude-code': '', codex: '' };
        for (const other of HOST_IDS) text[other] = other === host ? '' : [now.instructions.shared, now.instructions[other]].filter((t) => t.trim() !== '').join('\n\n');
        result[i] = { ...now, instructions: text, addedInstructions: { ...now.addedInstructions, [host]: '' } };
        if (omitted) continue;

        const files = [['instructions.md', layer.instructions.shared], [`instructions.${host}.md`, layer.instructions[host]], ['instructions.added.md', added ?? '']] as const;
        for (const { by } of owners) {
          // The nearest that replaces it says so, if its own text is still there to read.
          if (!this.#below.get(by)?.includes(layer.name) || !this.#reaches(by, owners) || !this.#reaches(layer.name, owners, [...(this.#lists.get(by) ?? [])])) continue;
          for (const [file, content] of files) {
            if (content.trim() === '' || ['instructions.md', `instructions.${host}.md`].some((own) => included.has(`${by}/${own} ${layer.name}/${file}`))) continue;
            replaced.set(by, (replaced.get(by) ?? new Set()).add(`${layer.name}/${file}`));
          }
        }
      }
    }
    /** Where sessions put added text before it had a file of its own. */
    const onlyForHost = (by: string): string =>
      layers.find((l) => l.name === by)!.instructions.shared.trim() === '' ? ` If sessions wrote the text in ${by}'s instructions.<host>.md, rename that file to instructions.added.md, which replaces nothing.` : '';
    const findings = [...replaced].map(([by, files]): Finding => ({
      severity: 'soft',
      code: 'instructions-replaced',
      message: `${by} has instructions of its own, so these don't apply: ${[...files].sort().join(', ')}. To keep them, include them in ${by}'s instructions.md.tmpl, or instructions.<host>.md.tmpl for what one host gets, such as {{ include ${[...files].sort()[0]} }}.${onlyForHost(by)}`,
      layer: by,
    }));
    return { layers: result, findings };
  }

  #codexRules(layer: string, text: string): string {
    let out = '';
    let dropped = false;
    for (const part of splitCodexRules(text)) {
      if (part.rule && this.#drops(layer, [`codex-rule:${codexRuleKey(part.text)}`])) dropped = true;
      else out += part.text;
    }
    return dropped ? out.trim() : text;
  }

  #unmatched(omit: Omit): boolean {
    return omit.found === undefined && (omit.lookedAtBy === undefined || this.#looked.has(omit.lookedAtBy));
  }

  /** Of a layer's omits, those that matched nothing it builds on. Asked after a build. */
  unused(by: string): OmitInput {
    return mergeOmits(...[...this.#byKey.values()].flat().filter((omit) => omit.by === by && this.#unmatched(omit)).map((omit) => omit.part));
  }

  /** Omits that did nothing, or not all they name. */
  findings(): Finding[] {
    const findings: Finding[] = [];
    for (const omit of [...this.#byKey.values()].flat()) {
      if (omit.found === 'kept' ? omit.neverCombined : !this.#unmatched(omit)) continue;
      const message =
        omit.found === 'kept'
          ? `${omit.by} omits ${omit.what}, but the hat also gets it from a layer that ${omit.by} doesn't build on, or by another way, so it stays. Omit it in ${this.#hat} to leave it out.`
          : `${omit.by} omits ${omit.what}, but nothing it builds on has it.`;
      findings.push({ severity: 'soft', code: omit.found === 'kept' ? 'omit-still-there' : 'omit-unused', message, layer: omit.by });
    }
    return findings;
  }
}

/** Claude Code calls commands/go/fast.md `go:fast`. Names that differ only in case clash everywhere else in a build, so they are one name here too. */
const nameKey = (kind: NamedKind, name: string): string => `${kind}:${(kind === 'commands' ? name.replaceAll('/', ':') : name).toLowerCase()}`;
/** A plugin goes with its marketplace, as it does when a marketplace is removed in the host. */
const itemKeys = (kind: NamedKind, name: string): string[] => [nameKey(kind, name), ...(kind === 'plugins' ? [nameKey('marketplaces', name.slice(name.lastIndexOf('@') + 1))] : [])];
const permissionKey = (list: string, rule: string): string => `permission:${list}:${rule}`;
const settingKey = (host: HostId, path: readonly string[]): string => `setting:${host}:${JSON.stringify(path)}`;
/** By its JSON form, since that is how omit.local.json can write it. */
const entryKey = (host: HostId, at: readonly string[], value: unknown): string => `entry:${host}:${JSON.stringify(at)}:${canonicalJson(JSON.parse(JSON.stringify(value) ?? 'null'))}`;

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
    const last = parts.at(-1);
    // An indented line belongs to the `def` or `if` above it.
    const inside = last !== undefined && /\n[ \t]+$/.test(between);
    if (inside) last.text += between;
    else if (between !== '') parts.push({ rule: false, text: between });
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
    if (inside) last.text += text.slice(start, at);
    else parts.push({ rule: true, text: text.slice(start, at) });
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
