/**
 * Keeps what a session changed in a compiled root: compares the root with what the last build wrote
 * and puts the difference in the hat's own folder, the layer nearest to the session, so the next
 * build has it, and of the others only hats built on this one do. README.md here has the table of what lands where.
 *
 * Nothing here asks a question or stops a launch. What can't be kept is named in one line, and an edited
 * file is copied to out/<hat>/replaced/ before a build can overwrite it.
 */
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { LAYER_ROOT_REF, segment } from '../content/paths.ts';
import { readLayerItems } from '../content/items.ts';
import { AS_BUILT, type AsBuilt, comparedPaths, comparedText, readAsBuilt } from '../core/as-built.ts';
import { DEFAULT_CATALOG } from '../core/catalog.ts';
import { inBand } from '../core/band.ts';
import { compile } from '../core/compile.ts';
import { readBuildJson } from '../core/freshness.ts';
import { parseFrontmatter, splitFrontmatter } from '../core/frontmatter.ts';
import { canonicalJson, sha256 } from '../core/hash.ts';
import { escapeIncludes, isTemplate, literalText, TEMPLATE_SUFFIX } from '../core/templates.ts';
import { HatsError } from '../core/errors.ts';
import { assertIsHat, findDefinitionFile, loadDefinitionModule, loadLayer, ADDED_INSTRUCTIONS, LOCAL_FILES } from '../core/load.ts';
import { freePath, REPLACED_DIR } from '../core/write.ts';
import type { BuildJson, HarnessCatalog, HostId, ModelBand } from '../types.ts';
import { HOST_FILES, HOST_IDS, HOST_ROOT_DIR } from '../types.ts';
import { atomicWriteFollowingLinks, readTextIfExists } from '../sync/fsutil.ts';
import { HAT_MCP_RECORD } from '../sync/hat-mcp.ts';
import { CHANGES_FILE, type ChangeKind, type NewEntry, readChanges, recordChanges } from './record.ts';
import { applyChange, canApply, diffSettings, isObj, type Obj, type SettingChange, valueAt } from './settings-diff.ts';

export interface KeepOptions {
  /** The hats repo: changes go to layers/<hat>/ there. */
  repoDir: string;
  hat: string;
  /** out/<hat>/, or an account's. */
  hatOutDir: string;
  now?: Date;
  /** For checking that the hat still builds. Default: the built-in one. */
  catalog?: HarnessCatalog;
}

interface FileWrite {
  content: Uint8Array;
  mode?: number;
}

/** Changes that are kept or not as one: a skill, a subagent, the settings file. */
interface Group {
  entries: NewEntry[];
  /** What to write in the hat's folder, by path there; null takes the file out. */
  writes: Map<string, FileWrite | null>;
  /** The files of the root this accounts for, relative to out/<hat>/. */
  covers: string[];
  /** Nothing in the root came from a build, so if it can't be kept it can stay where it is. */
  isNew: boolean;
  /** Keep a copy of the root's files when part of it isn't kept. Default: when none of it is. */
  copyAside?: boolean;
  /** For the settings file: the same group with the named changes left out, so one bad setting doesn't cost the rest. */
  parts?: { keys: string[]; without: (reasons: ReadonlyMap<string, string>) => Group };
}

interface Ctx {
  out: string;
  hatDir: string;
  repoDir: string;
  asBuilt: AsBuilt;
  band: ModelBand | undefined;
  /** Layers of the last build, in wearing order. */
  layers: BuildJson['inputs']['layers'];
  /** Skills and the like that an earlier session added here. */
  added: ReadonlySet<string>;
  /** Each root file as it was compared. Read once: a session that is still open may write it again meanwhile. */
  seen: Map<string, Uint8Array | undefined>;
}

const IGNORED = new Set(['node_modules', '.git', '.DS_Store', '__pycache__', '.venv', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
const isIgnored = (name: string): boolean => IGNORED.has(name) || /\.pyc$|\.tmp-\d+-[a-z0-9]+$/.test(name);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const errorLine = (error: unknown): string => (error as Error).message.split('\n')[0] ?? '';

/** True when this hat was built by a version that keeps changes, and the build finished. */
export async function canCompare(hatOutDir: string): Promise<boolean> {
  return (await readAsBuilt(hatOutDir)) !== undefined;
}

/** For a caller that holds the hat's lock (core/lock.ts). `lines` are to be shown; `landed` says whether the hat now has something its last compile didn't. Throws only when files can't be read or the comparison can't be saved; then no build should replace the root. */
export async function keepChanges(options: KeepOptions): Promise<{ lines: string[]; landed: boolean }> {
  const out = options.hatOutDir;
  const asBuilt = await readAsBuilt(out);
  const build = await readBuildJson(out).catch(() => undefined);
  if (asBuilt === undefined || build === undefined) return { lines: [], landed: false };
  const { repoDir } = options;
  // Nothing could be kept there, and saying so would mark the changes as dealt with.
  await assertIsHat(repoDir, options.hat);
  const hatDir = join(repoDir, 'layers', options.hat);
  const ctx: Ctx = {
    out,
    hatDir,
    repoDir,
    asBuilt,
    band: build.effectiveBand,
    layers: build.inputs.layers,
    added: new Set((await readChanges(hatDir)).filter((e) => e.kept && e.action === 'added').map((e) => `${e.kind}:${e.in}`)),
    seen: new Map(),
  };

  const groups: Group[] = [];
  for (const host of HOST_IDS) {
    if (build.hosts[host].status !== 'built') continue;
    // Every build writes settings, so without them the root was wiped, which isn't a wish to remove everything.
    if ((await rootBytes(ctx, comparedText(host).settings)) === undefined) continue;
    groups.push(...(await changedFiles(ctx, host)));
    const instructions = await changedInstructions(ctx, host);
    if (instructions) groups.push(instructions);
    const settings = await changedSettings(ctx, host);
    if (settings) groups.push(settings);
  }
  const servers = await ownMcpServers(ctx);
  if (groups.length === 0 && servers.entries.length === 0) return { lines: [], landed: false };

  const { kept, refused } = await settle(ctx, await joinAdded(ctx, groups), { hat: options.hat, catalog: options.catalog ?? DEFAULT_CATALOG });
  const lines: string[] = [];
  const entries: NewEntry[] = [];
  const done: string[] = [];
  const copies = new Map<string, string[]>();
  const notKept = async (group: Group, reason: string | undefined): Promise<void> => {
    const aside = group.copyAside === false ? [] : await copyAside(ctx, group.covers);
    for (const e of group.entries) {
      const why = e.reason ?? reason ?? '';
      entries.push({ host: e.host, kind: e.kind, name: e.name, ...(e.entry === undefined ? {} : { entry: e.entry }), action: e.action, kept: false, reason: why });
      copies.set(why, [...new Set([...(copies.get(why) ?? []), ...aside])]);
    }
    done.push(...group.covers);
  };
  for (const group of kept) {
    try {
      await land(ctx, group);
      if (group.copyAside) {
        const aside = await copyAside(ctx, group.covers);
        for (const e of group.entries) if (e.reason !== undefined) copies.set(e.reason, aside);
      }
      entries.push(...group.entries);
      done.push(...group.covers);
    } catch (error) {
      const reason = `couldn't write to ${hatDir} (${errorLine(error)})`;
      if (!group.isNew) await notKept({ ...group, copyAside: true }, reason);
      else lines.push(`${describe(group.entries)} stays only in this build: ${reason}`);
    }
  }
  for (const { group, reason } of refused) if (!group.isNew) await notKept(group, reason);
  entries.push(...servers.entries);

  for (const path of done) remember(ctx, path, await rootBytes(ctx, path));
  if (servers.now) asBuilt.mcpServers = servers.now;
  await atomicWriteFollowingLinks(join(out, AS_BUILT), `${JSON.stringify(asBuilt, null, 2)}\n`);
  if (entries.length > 0) {
    await ensureIgnored(hatDir)
      .then(() => recordChanges(hatDir, entries, ctx.layers.filter((l) => l.kind === 'layer').map((l) => l.name), options.now ?? new Date()))
      .catch((error: unknown) => lines.push(`couldn't record the changes in ${join(hatDir, CHANGES_FILE)} (${errorLine(error)})`));
  }

  const landed = entries.filter((e) => e.kept && e.in !== 'host');
  if (landed.length > 0) lines.unshift(`kept in hat "${options.hat}": ${describe(landed)} (in ${hatDir})`);
  for (const reason of new Set(entries.filter((e) => !e.kept).map((e) => e.reason))) {
    const where = copies.get(reason ?? '') ?? [];
    lines.push(`not kept past the next rebuild of "${options.hat}": ${describe(entries.filter((e) => !e.kept && e.reason === reason))}: ${reason?.replace(/\.$/, '')}${where.length > 0 ? `. Your version is in ${where.join(', ')}` : ''}`);
  }
  return { lines, landed: landed.length > 0 };
}

/** Names, never values: a permission rule or a server can hold a secret. */
function describe(entries: readonly NewEntry[]): string {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const list = e.entry !== undefined;
    const label = `${e.kind === 'instructions' ? e.name : `${e.kind} ${e.name}`}${e.action === 'removed' ? ' removed' : ''}`;
    counts.set(label, (counts.get(label) ?? 0) + (list ? 1 : 0));
  }
  return [...counts].map(([label, n]) => (n > 1 ? `${label} (${n} entries)` : label)).join(', ');
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const parseSettings = (host: HostId, value: string): Obj => {
  const parsed: unknown = host === 'claude-code' ? (value.trim() ? JSON.parse(value) : {}) : parseToml(value);
  if (!isObj(parsed)) throw new Error('not an object');
  return parsed;
};

/** Whether a setting picks a model or an effort. */
function isModelPick(host: HostId, path: readonly string[]): boolean {
  const [top, , leaf] = path;
  return host === 'codex' ? CODEX_PICK.includes(top ?? '') : top === 'model' || top === 'effortLevel' || (top === 'modelSettings' && leaf === 'effortLevel');
}
const CODEX_PICK = ['model', 'model_reasoning_effort'];

const OUTSIDE_BAND = "the hat's model band doesn't accept it";

/** Whether the hat accepts a model or effort that was picked. True for every other change. */
function acceptsPick(host: HostId, change: SettingChange, after: Obj, band: ModelBand | undefined): boolean {
  if (band === undefined || !isModelPick(host, change.path) || change.type !== 'set') return true;
  const [top, second] = change.path as [string, string | undefined];
  const { value } = change;
  if (top === 'model') return typeof value === 'string' && inBand({ model: value }, band) !== undefined; // null leaves it to the host.
  const model = top === 'modelSettings' ? second : after.model;
  if (typeof model !== 'string') return false;
  if (value === null) return band.some((entry) => entry.model === model && entry.effort === undefined);
  return typeof value === 'string' && inBand({ model, effort: value }, band) !== undefined;
}

/** A pick as it is kept. */
function pickChanges(host: HostId, changes: readonly SettingChange[], after: Obj, band: ModelBand | undefined): SettingChange[] {
  if (host === 'claude-code') {
    // Claude takes the key out for "Default", and for the effort "auto". That is a pick too, so it is written down as null.
    return changes.map((c) => (c.type === 'unset' && isModelPick(host, c.path) ? { path: c.path, type: 'set', value: null, had: true } : c));
  }
  // Codex picks both at once. The one that stayed the same counts as picked too: a later band may have another.
  if (!changes.some((c) => c.type === 'set' && isModelPick(host, c.path))) return [...changes];
  const same = CODEX_PICK.filter((key) => after[key] !== undefined && !changes.some((c) => c.path[0] === key));
  return [...changes, ...same.map((key): SettingChange => ({ path: [key], type: 'set', value: after[key], had: true })).filter((c) => acceptsPick(host, c, after, band))];
}

/** Settings that aren't the session's to change: written by the launcher (nothing said), or decided elsewhere in the hat. */
function settingOwner(host: HostId, path: readonly string[], before: Obj): { silent: true } | { reason: string } | undefined {
  const [top] = path;
  if (host === 'claude-code') {
    if (top === 'cleanupPeriodDays') return { silent: true };
    if (top === 'outputStyle' && String(before['outputStyle'] ?? '').startsWith('agent-hats-')) return { reason: "the hat's system prompt uses this setting" };
  } else {
    if (top === 'projects') return { silent: true }; // Folder trust, which the launcher syncs.
    if (top === 'developer_instructions' && before['developer_instructions'] !== undefined) return { reason: "the hat's system prompt uses this setting" };
  }
  return undefined;
}

function settingEntry(host: HostId, change: SettingChange, before: Obj): NewEntry {
  const [top, second] = change.path as [string, string | undefined];
  const entry = 'entry' in change ? { entry: change.entry } : {};
  const named: Record<string, ChangeKind> = host === 'claude-code' ? { enabledPlugins: 'plugin', extraKnownMarketplaces: 'marketplace' } : { plugins: 'plugin', marketplaces: 'marketplace', mcp_servers: 'mcp-server' };
  const kind = Object.hasOwn(named, top) ? named[top] : undefined;
  if (kind !== undefined && second !== undefined) {
    // One entry for the whole table, however many of its keys changed.
    const existed = valueAt(before, [top, second]) !== undefined;
    return { host, kind, name: second, action: existed ? 'changed' : 'added', kept: true };
  }
  const action = change.type === 'set' ? (change.had ? 'changed' : 'added') : change.type === 'add' ? 'added' : 'removed';
  if (top === 'permissions' && second !== undefined && 'entry' in change) return { host, kind: 'permission', name: second, ...entry, action, kept: true };
  return { host, kind: top === 'hooks' && second !== 'state' ? 'hook' : 'setting', name: change.path.join('.'), ...entry, action, kept: true };
}

async function changedSettings(ctx: Ctx, host: HostId): Promise<Group | undefined> {
  const path = comparedText(host).settings;
  const was = ctx.asBuilt.text[path];
  const now = await rootBytes(ctx, path);
  if (was === undefined || now === undefined || was === text(now)) return undefined;
  const before = parseSettings(host, was);
  let after: Obj;
  try {
    after = parseSettings(host, text(now));
  } catch {
    return undefined; // Broken, maybe half written. The launcher says so, and a build copies it aside first.
  }
  const local = LOCAL_FILES[host].settings;
  const own = (await readTextIfExists(join(ctx.hatDir, local))) ?? '';
  try {
    parseSettings(host, own);
  } catch {
    return refusal(host, 'setting', path, [path], `${join(ctx.hatDir, local)} can't be read`);
  }

  const items = new Map<string, { entry: NewEntry; changes: SettingChange[] }>();
  for (const change of pickChanges(host, diffSettings(before, after), after, ctx.band)) {
    const owner = settingOwner(host, change.path, before) ?? (acceptsPick(host, change, after, ctx.band) ? undefined : { reason: OUTSIDE_BAND });
    if (owner && 'silent' in owner) continue;
    const entry = settingEntry(host, change, before);
    const key = canonicalJson([entry.kind, entry.name, entry.entry ?? null, owner?.reason ?? null]);
    const item = items.get(key) ?? { entry: owner ? { ...entry, kept: false, reason: owner.reason } : entry, changes: [] };
    item.changes.push(change);
    items.set(key, item);
  }

  const without = (reasons: ReadonlyMap<string, string>): Group => {
    const group: Group = { entries: [], writes: new Map(), covers: [path], isNew: false, copyAside: reasons.size > 0 };
    const target = parseSettings(host, own);
    const refuse = (entry: NewEntry, reason: string, copy = false): void => {
      group.entries.push({ ...entry, kept: false, reason });
      group.copyAside ||= copy;
    };
    let wrote = false;
    for (const [key, { entry, changes }] of items) {
      const reason = reasons.get(key) ?? entry.reason;
      const gone = changes[0]!.type !== 'set' && entry.entry === undefined && valueAt(after, changes[0]!.path.slice(0, isTable(entry) ? 2 : undefined)) === undefined;
      const named: NewEntry = gone ? { ...entry, action: 'removed' } : entry;
      if (reason !== undefined) refuse(named, reason);
      else if (!changes.every((change) => canApply(target, change))) {
        // All of a server or none of it: half of one can keep the host from starting.
        if (gone || named.action === 'removed') refuse({ ...named, action: 'removed' }, REMOVED_INHERITED);
        else refuse(named, "part of it comes from one of the layers, and a session can't take that away", true);
      } else if (changes.some((change) => editsTheirs(change, items, target))) refuse(named, 'it edits an entry one of the layers brings, and a hat can only add to those', true);
      else {
        for (const change of changes) applyChange(target, change);
        wrote = true;
        group.entries.push({ ...named, in: local });
      }
    }
    if (wrote) {
      const empty = Object.keys(target).length === 0;
      const rendered = host === 'claude-code' ? `${JSON.stringify(target, null, 2)}\n` : `${LOCAL_TOML_HEADER}${stringifyToml(target)}\n`;
      group.writes.set(local, empty ? null : { content: bytes(rendered), mode: 0o600 });
    }
    return group;
  };
  return { ...without(new Map()), parts: { keys: [...items.keys()], without } };
}

const isTable = (entry: NewEntry): boolean => ['plugin', 'marketplace', 'mcp-server'].includes(entry.kind);

/**
 * An edited object in a list, such as a hook, shows as one dropped and one added. Unless the old one is the
 * session's own, adding the new one would run both.
 */
function editsTheirs(change: SettingChange, items: ReadonlyMap<string, { changes: SettingChange[] }>, own: Obj): boolean {
  if (change.type !== 'add' || !isObj(change.entry)) return false;
  return [...items.values()].some((item) => item.changes.some((c) => c.type === 'drop' && c.path.join('\0') === change.path.join('\0') && !canApply(own, c)));
}

const LOCAL_TOML_HEADER = '# Settings Codex sessions on this hat changed. agent-hats rewrites this file.\n';
const REMOVED_INHERITED = 'it comes from one of the layers or from the hat as written, and a session can add to those but not take away';

// ---------------------------------------------------------------------------
// Instructions
// ---------------------------------------------------------------------------

/**
 * Text a session adds goes in a file of its own, which both hosts get and which replaces nothing. (Instructions
 * of the hat's own would take the place of the layers'.) An edit of the hat's own file for the host goes there.
 */
async function changedInstructions(ctx: Ctx, host: HostId): Promise<Group | undefined> {
  const path = comparedText(host).instructions;
  const was = ctx.asBuilt.text[path] ?? '';
  if (await isLink(ctx, path)) return undefined;
  const now = await rootBytes(ctx, path);
  const is = now === undefined ? undefined : text(now);
  if (is === was || (is === undefined && was === '')) return undefined;
  const hosts = `instructions.${host}.md`;
  const entry: NewEntry = { host, kind: 'instructions', name: basename(path), action: 'changed', kept: true, in: ADDED_INSTRUCTIONS };
  const group: Group = { entries: [entry], writes: new Map(), covers: [path], isNew: was === '' };
  if (is === undefined) {
    Object.assign(entry, { action: 'removed', kept: false, reason: REMOVED_INHERITED });
    return group;
  }
  const read = async (file: string): Promise<string> => ((await readTextIfExists(join(ctx.hatDir, file))) ?? '').trim();
  const [added, own] = [await read(ADDED_INSTRUCTIONS), await read(hosts)];
  const edited = own === '' ? undefined : editedPart(was, is, own, added);
  const file = edited === undefined ? ADDED_INSTRUCTIONS : hosts;
  const [before, next] = edited === undefined ? [added, ownInstructions(was, is, added)] : [own, edited];
  entry.in = file;
  if (next === undefined) Object.assign(entry, { kept: false, reason: "it edits text from the layers or the hat as written; only added text and edits to the hat's own last part are kept" });
  else if (next !== before) group.writes.set(file, next === '' ? null : { content: bytes(`${next}\n`) });
  return group;
}

/** Text added in both hosts since the last build goes in the one file, so it is one change. */
async function joinAdded(ctx: Ctx, groups: readonly Group[]): Promise<Group[]> {
  const [first, second, ...rest] = groups.filter((g) => g.writes.has(ADDED_INSTRUCTIONS));
  if (first === undefined || second === undefined || rest.length > 0) return [...groups];
  const was = ((await readTextIfExists(join(ctx.hatDir, ADDED_INSTRUCTIONS))) ?? '').trim();
  const [a, b] = [first, second].map((g) => text(g.writes.get(ADDED_INSTRUCTIONS)?.content ?? new Uint8Array()).trim());
  const onlyAdds = (next: string): boolean => was === '' || next === was || next.startsWith(`${was}\n`);
  const addedBy = (next: string): string[] => (onlyAdds(next) ? next.slice(was.length).trim().split(/\n{2,}/).filter(Boolean) : []);
  /** `to` with what `from` adds, without what both add first. A paragraph found anywhere else can belong to another heading, so it stays. */
  const more = (to: string, from: string): string => {
    const [theirs, ours] = [addedBy(to), addedBy(from)];
    let same = 0;
    while (same < ours.length && ours[same] === theirs[same]) same++;
    return [to, ...ours.slice(same)].filter(Boolean).join('\n\n');
  };
  const both = a === b ? a! : onlyAdds(b!) ? more(a!, b!) : onlyAdds(a!) ? more(b!, a!) : undefined;
  // Two different edits of the same text. The first is kept, and the other is said to be refused.
  if (both === undefined) return groups.map((g) => (g === second ? { ...g, writes: new Map(), entries: g.entries.map((e) => ({ ...e, kept: false, reason: 'the other host edited the same text' })) } : g));
  const joined: Group = { entries: [...first.entries, ...second.entries], writes: new Map([[ADDED_INSTRUCTIONS, both === '' ? null : { content: bytes(`${both}\n`) }]]), covers: [...first.covers, ...second.covers], isNew: first.isNew && second.isNew };
  return [...groups.filter((g) => g !== first && g !== second), joined];
}

/** The hat's own text for a host after an edit of it, when all that is around it is as it was. */
function editedPart(was: string, is: string, own: string, added: string): string | undefined {
  const end = added === '' ? '' : `\n\n${added}`;
  const [built, now] = [was.trimEnd(), is.trimEnd()];
  if (!built.endsWith(`${own}${end}`)) return undefined;
  const start = built.slice(0, built.length - own.length - end.length);
  // What only follows it was added, not edited.
  if (now.startsWith(`${built}\n`) || !now.startsWith(start) || !now.endsWith(end) || now.length < start.length + end.length) return undefined;
  const part = now.slice(start.length, now.length - end.length).trim();
  return part === own || part.startsWith(`${own}\n`) ? undefined : part;
}

/**
 * The hat's own text after an edit to the composed file, or undefined when other layers' text was
 * edited. `own` is the end of the file, so what follows the rest is its own.
 */
export function ownInstructions(was: string, is: string, own: string): string | undefined {
  const built = was.trimEnd();
  // Without text of its own, more on the last line is an edit of someone else's.
  if (built.endsWith(own) && (own !== '' || !is.startsWith(built) || /^\s*(\n|$)/.test(is.slice(built.length)))) {
    const inherited = built.slice(0, built.length - own.length);
    if (is.startsWith(inherited)) return is.slice(inherited.length).trim();
  }
  const old = built.split('\n');
  const inserted: string[] = [];
  let at = 0;
  for (const line of is.trimEnd().split('\n')) {
    if (at < old.length && line === old[at]) at++;
    else inserted.push(line);
  }
  if (at < old.length) return undefined;
  return [own, inserted.join('\n').trim()].filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------------------
// Files: skills, subagents, commands, rules
// ---------------------------------------------------------------------------

interface RootFile {
  /** Relative to out/<hat>/. */
  path: string;
  content: Uint8Array;
  mode?: number;
}

/** Regular files under a folder of the root, and the links in it, which are left as they are. */
async function readFolder(ctx: Ctx, rel: string): Promise<{ files: RootFile[]; links: string[] }> {
  const files: RootFile[] = [];
  const links: string[] = [];
  for (const entry of await readdir(join(ctx.out, rel), { withFileTypes: true }).catch(() => [])) {
    if (isIgnored(entry.name)) continue;
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      const inner = await readFolder(ctx, path);
      files.push(...inner.files);
      links.push(...inner.links);
    } else if (entry.isFile()) {
      const file = await readRootFile(ctx, path);
      if (file) files.push(file);
    } else links.push(path);
  }
  return { files, links };
}

/** Undefined when it is gone by now. */
async function readRootFile(ctx: Ctx, path: string): Promise<RootFile | undefined> {
  const content = await rootBytes(ctx, path);
  const info = await stat(join(ctx.out, path)).catch(() => undefined);
  if (content === undefined || info === undefined) return undefined;
  return { path, content, ...((info.mode & 0o111) !== 0 ? { mode: info.mode & 0o777 } : {}) };
}

/** A regular file of the root, as first read in this comparison. Undefined when there is none. */
async function rootBytes(ctx: Ctx, path: string): Promise<Uint8Array | undefined> {
  if (ctx.seen.has(path)) return ctx.seen.get(path);
  const full = join(ctx.out, path);
  let content: Uint8Array | undefined;
  if ((await lstat(full).catch(() => undefined))?.isFile()) {
    content = await readFile(full).then((b) => new Uint8Array(b), (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
  }
  ctx.seen.set(path, content);
  return content;
}

const isLink = async (ctx: Ctx, path: string): Promise<boolean> => (await lstat(join(ctx.out, path)).catch(() => undefined))?.isSymbolicLink() === true;

async function changedFiles(ctx: Ctx, host: HostId): Promise<Group[]> {
  const root = HOST_ROOT_DIR[host];
  const groups: Group[] = [];
  const handled = new Set<string>(comparedPaths(host));
  const known = Object.keys(ctx.asBuilt.files).filter((path) => path.startsWith(`${root}/`));

  // Skills, a folder at a time.
  const skills = `${root}/skills`;
  const names = new Set(known.filter((p) => p.startsWith(`${skills}/`)).map((p) => p.split('/')[2]!));
  for (const entry of await readdir(join(ctx.out, skills), { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) names.add(entry.name);
  if (host === 'codex') names.delete('.system'); // Codex's own.
  for (const name of names) {
    const before = known.filter((p) => p.startsWith(`${skills}/${name}/`));
    for (const path of before) handled.add(path);
    if (await isLink(ctx, `${skills}/${name}`)) continue;
    const { files, links } = await readFolder(ctx, `${skills}/${name}`);
    if (links.length > 0 && before.length === 0) continue; // A copy would be another skill than the one that works here.
    const group = await changedSkill(ctx, host, name, before.filter((p) => !links.some((link) => p === link || p.startsWith(`${link}/`))), files);
    if (group) groups.push(group);
  }

  // One file each.
  const single: { kind: ChangeKind; dir: string }[] =
    host === 'claude-code' ? [{ kind: 'subagent', dir: 'agents' }, { kind: 'command', dir: 'commands' }, { kind: 'rule', dir: 'rules' }] : [];
  for (const { kind, dir } of single) {
    const found = new Map((await readMarkdown(ctx, `${root}/${dir}`)).map((f) => [f.path, f]));
    const before = known.filter((p) => p.startsWith(`${root}/${dir}/`) && p.endsWith('.md'));
    for (const path of new Set([...before, ...found.keys()])) {
      handled.add(path);
      const group = await changedFile(ctx, host, kind, path, found.get(path));
      if (group) groups.push(group);
    }
  }
  if (host === 'codex') {
    const approvals = await changedApprovals(ctx);
    if (approvals) groups.push(approvals);
  }

  // Anything else a build wrote has no place of its own in a hat's folder.
  for (const path of known) {
    if (handled.has(path)) continue;
    const now = await rootBytes(ctx, path);
    if (now === undefined || sha256(now) === ctx.asBuilt.files[path]) continue;
    groups.push(refusal(host, 'other', path.slice(root.length + 1), [path], 'it is generated from the layers, so edit it there'));
  }
  return groups;
}

/** What Codex saves when someone allows a command from now on: a line for each. */
async function changedApprovals(ctx: Ctx): Promise<Group | undefined> {
  const path = `${HOST_ROOT_DIR.codex}/${HOST_FILES.codex.sessionRules}`;
  if (await isLink(ctx, path)) return undefined;
  const was = ctx.asBuilt.text[path];
  const bytesNow = await rootBytes(ctx, path);
  const now = bytesNow === undefined ? undefined : text(bytesNow);
  if (now === was) return undefined;
  const file = LOCAL_FILES.codex.rules;
  const own = await readTextIfExists(join(ctx.hatDir, file));
  let next = now ?? '';
  if (own !== was) {
    // Another output folder of this hat, or a person, changed it since: take over only what changed here.
    const lines = (value: string): string[] => value.split('\n').filter((line) => line.trim() !== '');
    const [before, after, theirs] = [lines(was ?? ''), lines(now ?? ''), lines(own ?? '')];
    const merged = [...theirs.filter((line) => after.includes(line) || !before.includes(line)), ...after.filter((line) => !before.includes(line) && !theirs.includes(line))];
    next = merged.length > 0 ? `${merged.join('\n')}\n` : '';
  }
  const entry: NewEntry = { host: 'codex', kind: 'permission', name: HOST_FILES.codex.sessionRules, action: now === undefined ? 'removed' : was === undefined ? 'added' : 'changed', kept: true, in: file };
  return { entries: [entry], writes: new Map([[file, next === '' ? null : { content: bytes(next), mode: 0o600 }]]), covers: [path], isNew: was === undefined };
}

async function readMarkdown(ctx: Ctx, rel: string): Promise<RootFile[]> {
  const files: RootFile[] = [];
  for (const entry of await readdir(join(ctx.out, rel), { withFileTypes: true }).catch(() => [])) {
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory() && !isIgnored(entry.name)) files.push(...(await readMarkdown(ctx, path)));
    else if (entry.isFile() && entry.name.endsWith('.md')) {
      const file = await readRootFile(ctx, path);
      if (file) files.push(file);
    }
  }
  return files;
}

function refusal(host: HostId, kind: ChangeKind, name: string, covers: string[], reason: string, action: NewEntry['action'] = 'changed'): Group {
  return { entries: [{ host, kind, name, action, kept: false, reason }], writes: new Map(), covers, isNew: false };
}

const CONVERTED = "the file it was made from has another form, or changed since the build, so the edit can't be carried over";

/** A layer's folder, the nearest to the session first. */
function layerDirs(ctx: Ctx): { dir: string; from?: string }[] {
  return [...ctx.layers].reverse().map((l) => (l.kind === 'hat' ? { dir: ctx.hatDir } : { dir: join(ctx.repoDir, 'layers', l.name), from: l.name }));
}

async function frontmatterName(file: string): Promise<string | undefined> {
  return frontmatterText(await readFile(file, 'utf8').catch(() => ''), 'name');
}

/** A frontmatter field's text. Undefined when it is missing, empty or can't be read. */
function frontmatterText(content: string, field: string): string | undefined {
  try {
    const { front } = splitFrontmatter(content);
    const data = front === undefined ? undefined : parseFrontmatter(front);
    const value = isObj(data) ? data[field] : undefined;
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

const isSubagent = (content: Uint8Array): boolean => ['name', 'description'].every((field) => frontmatterText(text(content), field) !== undefined);

/** The layer folder a compiled skill was made from: the hat's own, else the nearest whose SKILL.md is the built one, since a nearer one can be omitted. Else the nearest. */
async function findSkill(ctx: Ctx, host: HostId, name: string): Promise<{ folder: string; rel: string; from?: string } | undefined> {
  const was = ctx.asBuilt.files[`${HOST_ROOT_DIR[host]}/skills/${name}/SKILL.md`];
  let nearest: { folder: string; rel: string; from?: string } | undefined;
  for (const { dir, from } of layerDirs(ctx)) {
    for (const entry of await readdir(join(dir, 'skills'), { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const folder = join(dir, 'skills', entry.name);
      const called = host === 'claude-code' ? entry.name : segment((await frontmatterName(join(folder, 'SKILL.md'))) ?? entry.name);
      if (called.toLowerCase() !== name.toLowerCase()) continue;
      const found = { folder, rel: `skills/${entry.name}`, ...(from === undefined ? {} : { from }) };
      const content = await readFile(join(folder, 'SKILL.md')).catch(() => undefined);
      // The hat's own can't be omitted. If it isn't the built one, it was written since, and no edit may land on it.
      if (from === undefined || (content !== undefined && sha256(content) === was)) return found;
      nearest ??= found;
    }
  }
  return nearest;
}

async function sourceFiles(folder: string, rel = ''): Promise<Map<string, FileWrite>> {
  const files = new Map<string, FileWrite>();
  for (const entry of await readdir(join(folder, rel), { withFileTypes: true })) {
    if (isIgnored(entry.name)) continue;
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    const info = await stat(join(folder, path));
    if (info.isDirectory()) for (const [p, file] of await sourceFiles(folder, path)) files.set(p, file);
    else if (info.isFile()) files.set(path, { content: new Uint8Array(await readFile(join(folder, path))), ...((info.mode & 0o111) !== 0 ? { mode: info.mode & 0o777 } : {}) });
  }
  return files;
}

async function changedSkill(ctx: Ctx, host: HostId, name: string, before: readonly string[], files: readonly RootFile[]): Promise<Group | undefined> {
  const base = `${HOST_ROOT_DIR[host]}/skills/${name}/`;
  const now = new Map(files.map((f) => [f.path, f]));
  const changed = files.filter((f) => ctx.asBuilt.files[f.path] !== sha256(f.content));
  const gone = before.filter((p) => !now.has(p));
  if (changed.length === 0 && gone.length === 0) return undefined;
  const covers = [...changed.map((f) => f.path), ...gone];

  if (before.length === 0) {
    if (!now.has(`${base}SKILL.md`)) return undefined; // Not a skill yet.
    const writes = new Map<string, FileWrite | null>(files.map((f) => [`skills/${name}/${inSource(f.path.slice(base.length))}`, { content: asSource(f.path, f.content), ...(f.mode === undefined ? {} : { mode: f.mode }) }]));
    return { entries: [{ host, kind: 'skill', name, action: 'added', kept: true, in: `skills/${name}` }], writes, covers, isNew: true };
  }

  const source = await findSkill(ctx, host, name);
  const removed = gone.includes(`${base}SKILL.md`);
  if (removed) {
    if (source === undefined || source.from !== undefined || !ctx.added.has(`skill:${source.rel}`)) return refusal(host, 'skill', name, covers, REMOVED_INHERITED, 'removed');
    const writes = new Map<string, null>([...(await sourceFiles(source.folder)).keys()].map((p) => [`${source.rel}/${p}`, null]));
    return { entries: [{ host, kind: 'skill', name, action: 'removed', kept: true, in: source.rel }], writes, covers, isNew: false };
  }
  if (source === undefined) return refusal(host, 'skill', name, covers, CONVERTED);
  // Files a layer's skill writes in its own folder aren't an edit of it. They stay in the root.
  if (source.from !== undefined && gone.length === 0 && changed.every((f) => ctx.asBuilt.files[f.path] === undefined)) return undefined;
  const theirs = await sourceFiles(source.folder);
  const writes = new Map<string, FileWrite | null>();
  const to = source.from === undefined ? source.rel : `skills/${basename(source.folder)}`;
  if (source.from !== undefined) {
    // The hat's version replaces the layer's as a whole, so it starts as a copy of it. LAYER_ROOT would mean another folder there.
    if ([...theirs.values()].some((f) => usesLayerRoot(f.content))) return refusal(host, 'skill', name, covers, CONVERTED);
    for (const [path, file] of theirs) writes.set(`${to}/${path}`, file);
  }
  for (const path of covers) {
    const rel = path.slice(base.length);
    const built = ctx.asBuilt.files[path];
    const target = `${to}/${inSource(rel)}`;
    const original = builtFrom(theirs, rel);
    // Only a file the build copied as it was can take the edit.
    if (built === undefined ? original !== undefined && sha256(original.content) !== sha256(now.get(path)!.content) : original === undefined || sha256(original.content) !== built) {
      return refusal(host, 'skill', name, covers, CONVERTED);
    }
    const file = now.get(path);
    if (file === undefined && source.from !== undefined) writes.delete(target);
    else writes.set(target, file === undefined ? null : { content: asSource(rel, file.content), ...(file.mode === undefined ? {} : { mode: file.mode }) });
  }
  return { entries: [{ host, kind: 'skill', name, action: 'changed', kept: true, in: to, ...(source.from === undefined ? {} : { replaces: source.from }) }], writes, covers, isNew: false };
}

// A session's file is text, also when it is named like a template. In the hat's folder it is written so that it compiles to itself.
const inSource = (path: string): string => (isTemplate(path) ? `${path}${TEMPLATE_SUFFIX}` : path);
const asSource = (path: string, content: Uint8Array): Uint8Array => (isTemplate(path) ? bytes(escapeIncludes(text(content))) : content);
/** The source of a built file as it was built, when only its includes were written out. */
function builtFrom(files: ReadonlyMap<string, FileWrite>, path: string): FileWrite | undefined {
  const file = files.get(inSource(path));
  if (file === undefined || !isTemplate(path)) return file;
  const literal = literalText(text(file.content));
  return literal === undefined ? undefined : { ...file, content: bytes(literal) };
}

const usesLayerRoot = (content: Uint8Array): boolean => text(content).search(LAYER_ROOT_REF) >= 0;

/** A subagent, command or rules file. */
async function changedFile(ctx: Ctx, host: HostId, kind: ChangeKind, path: string, file: RootFile | undefined): Promise<Group | undefined> {
  const was = ctx.asBuilt.files[path];
  if (file === undefined && (await isLink(ctx, path))) return undefined;
  if (file ? sha256(file.content) === was : was === undefined) return undefined;
  let rel = path.slice(HOST_ROOT_DIR[host].length + 1);
  // Compiled rules are in one folder per layer, numbered by wearing order.
  const ruleLayer = /^rules\/agent-hats\/(\d+)-[^/]+\/(.+)$/.exec(rel);
  const layer = ruleLayer ? ctx.layers[Number(ruleLayer[1]) - 1] : undefined;
  if (ruleLayer) rel = `rules/${ruleLayer[2]}`;
  const name = rel.slice(rel.indexOf('/') + 1).replace(/\.md$/, '');

  if (was === undefined) {
    if (rel.startsWith('rules/agent-hats/')) return undefined;
    const write: FileWrite = { content: file!.content };
    if (kind === 'subagent' && !isSubagent(file!.content)) return undefined; // A note, which the host ignores too.
    const to = kind === 'rule' ? await freeRule(ctx, rel, file!.content) : rel;
    return { entries: [{ host, kind, name, action: 'added', kept: true, in: to }], writes: new Map([[to, write]]), covers: [path], isNew: true };
  }

  let source: { file: string; rel: string; from?: string } | undefined;
  for (const { dir, from } of layerDirs(ctx)) {
    if (layer && (layer.kind === 'hat' ? from !== undefined : from !== layer.name)) continue;
    const at = kind === 'subagent' ? await findAgent(dir, basename(path, '.md')) : (await stat(join(dir, rel)).catch(() => undefined))?.isFile() ? rel : undefined;
    if (at === undefined) continue;
    const found = { file: join(dir, at), rel: at, ...(from === undefined ? {} : { from }) };
    source ??= found;
    // A layer's nearer one can be omitted. The hat's own can't, and no edit may land on one written since the build.
    if (from !== undefined && sha256(await readFile(found.file)) !== was) continue;
    source = found;
    break;
  }
  if (file === undefined) {
    if (!source || source.from !== undefined || !ctx.added.has(`${kind}:${source.rel}`)) return refusal(host, kind, name, [path], REMOVED_INHERITED, 'removed');
    return { entries: [{ host, kind, name, action: 'removed', kept: true, in: source.rel }], writes: new Map([[source.rel, null]]), covers: [path], isNew: false };
  }
  if (kind === 'rule' && source?.from !== undefined) return refusal(host, kind, name, [path], "an edit of a layer's rules file isn't carried over; edit it in the layer, or give the hat a file of the same path under rules/, which replaces it");
  if (source === undefined || sha256(await readFile(source.file)) !== was) return refusal(host, kind, name, [path], CONVERTED);
  const entry: NewEntry = { host, kind, name, action: 'changed', kept: true, in: source.rel, ...(source.from === undefined ? {} : { replaces: source.from }) };
  return { entries: [entry], writes: new Map([[source.rel, { content: file.content }]]), covers: [path], isNew: false };
}

/** Where a new rules file goes. In the session it loaded beside a layer's of the same path, and in the hat it would replace that one, so it gets another name. */
async function freeRule(ctx: Ctx, rel: string, content: Uint8Array): Promise<string> {
  const brought = new Set<string>();
  for (const path of Object.keys(ctx.asBuilt.files)) {
    const [, number, rule] = /^[^/]+\/rules\/agent-hats\/(\d+)-[^/]+\/(.+)$/.exec(path) ?? [];
    if (rule !== undefined && ctx.layers[Number(number) - 1]?.kind !== 'hat') brought.add(`rules/${rule}`.toLowerCase());
  }
  if (!brought.has(rel.toLowerCase())) return rel;
  for (let n = 2; ; n++) {
    const to = rel.replace(/\.md$/, `-${n}.md`);
    if (brought.has(to.toLowerCase())) continue;
    const there = await readFile(join(ctx.hatDir, to)).catch(() => undefined);
    if (there === undefined || sha256(there) === sha256(content)) return to;
  }
}

async function findAgent(dir: string, name: string, rel = 'agents'): Promise<string | undefined> {
  for (const entry of await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      const inner = await findAgent(dir, name, path);
      if (inner !== undefined) return inner;
    } else if (entry.name.endsWith('.md') && segment((await frontmatterName(join(dir, path))) ?? '').toLowerCase() === name.toLowerCase()) return path;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Claude's own MCP servers
// ---------------------------------------------------------------------------

/**
 * `claude mcp add --scope user` writes to .claude.json, which no build touches and which is this
 * hat's own. So a server is already kept, and it can hold a secret: it is recorded, not copied.
 */
async function ownMcpServers(ctx: Ctx): Promise<{ entries: NewEntry[]; now?: Record<string, string> }> {
  const root = join(ctx.out, HOST_ROOT_DIR['claude-code']);
  const entries: NewEntry[] = [];
  try {
    const file = await readTextIfExists(join(root, '.claude.json'));
    if (file === undefined) return { entries };
    const record: unknown = JSON.parse((await readTextIfExists(join(dirname(await realpath(join(root, '.claude.json'))), HAT_MCP_RECORD))) ?? '{}');
    const parsed: unknown = JSON.parse(file);
    const servers = isObj(parsed) && isObj(parsed['mcpServers']) ? parsed['mcpServers'] : {};
    const now: Record<string, string> = {};
    for (const [name, server] of Object.entries(servers)) {
      const hash = sha256(canonicalJson(server));
      const fromLayer = isObj(record) && Object.hasOwn(record, name) ? record[name] : undefined;
      if (isObj(fromLayer) && Array.isArray(fromLayer['hashes']) && fromLayer['hashes'].includes(hash)) continue;
      now[name] = hash;
    }
    const was = ctx.asBuilt.mcpServers ?? {};
    for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (was[name] === now[name]) continue;
      const action = was[name] === undefined ? 'added' : now[name] === undefined ? 'removed' : 'changed';
      entries.push({ host: 'claude-code', kind: 'mcp-server', name, action, kept: true, in: 'host' });
    }
    return { entries, now };
  } catch {
    return { entries: [] }; // The launcher has its own note for a .claude.json that can't be read.
  }
}

// ---------------------------------------------------------------------------
// Landing
// ---------------------------------------------------------------------------

/**
 * Decides which groups the hat can take. Each is tried on a copy of its folder, because a file the
 * host merely ignores, such as a subagent without a description, can stop a whole build here.
 */
async function settle(ctx: Ctx, groups: readonly Group[], options: { hat: string; catalog: HarnessCatalog }): Promise<{ kept: Group[]; refused: { group: Group; reason: string }[] }> {
  const kept: Group[] = [];
  const refused: { group: Group; reason: string }[] = [];
  const wanted: Group[] = [];
  for (const group of groups) {
    if (group.entries.length > 0 && !group.entries.some((e) => e.kept) && group.writes.size === 0) refused.push({ group, reason: '' });
    else wanted.push(group);
  }
  if (!wanted.some((g) => g.writes.size > 0)) return { kept: wanted, refused };

  const scratch = await mkdtemp(join(tmpdir(), 'agent-hats-keep-'));
  try {
    const copy = join(scratch, basename(ctx.hatDir));
    const from = await realpath(ctx.hatDir);
    await cp(from, copy, { recursive: true, verbatimSymlinks: true, filter: (path) => path === from || !isIgnored(basename(path)) });
    await makeWritable(copy);
    await relink(from, ctx.hatDir, copy);
    const definition = await findDefinitionFile(ctx.hatDir, 'layer');
    const value = definition === undefined ? undefined : await loadDefinitionModule(definition);
    // The layers and contributors count too: a setting can be fine by itself and not with what a layer brings.
    const contributors = await (await import('../contributors.ts')).defaultContributors({ offline: true });
    const problemsIn = async (dir: string): Promise<Set<string>> => {
      const result = await compile({ repoDir: ctx.repoDir, hat: options.hat, outDir: dirname(ctx.out), catalog: options.catalog, contributors, hatFrom: dir });
      const whole = [
        ...result.build.findings.filter((f) => f.severity === 'hard').map((f) => f.message),
        ...HOST_IDS.flatMap((host) => (result.build.hosts[host].status === 'built' ? [] : [`the hat would no longer build for ${host}`])),
      ];
      const items = await readLayerItems(await loadLayer('hat', dir, value));
      const long = HOST_IDS.flatMap((host) => [...(items?.hosts[host]?.skills ?? []), ...(items?.hosts[host]?.agents ?? [])]).filter((item) => segment(item.name).length > 200);
      return new Set([...whole, ...(items?.findings ?? []).filter((f) => f.severity === 'hard').map((f) => f.message), ...long.map((item) => `name too long: ${item.name.slice(0, 40)}`)]);
    };
    // Throws when the hat itself is broken: one error can hide another, so nothing can be tried. The
    // next comparison finds the same changes again, and a build of it fails before it writes anything.
    const before = await problemsIn(copy).catch((error: unknown) => {
      if (!(error instanceof HatsError)) throw error;
      throw new HatsError(error.code, error.message.replaceAll(copy, ctx.hatDir), error.path?.replaceAll(copy, ctx.hatDir));
    });
    if (before.size > 0) {
      const real = new Set([...(await problemsIn(ctx.hatDir))].map((p) => p.replaceAll(ctx.hatDir, copy)));
      const odd = [...before].find((p) => !real.has(p));
      if (odd !== undefined) {
        const reason = `the hat's folder couldn't be copied to try it out (${odd.replaceAll(copy, ctx.hatDir)})`;
        return { kept, refused: [...refused, ...wanted.map((group) => ({ group: { ...group, copyAside: true }, reason }))] };
      }
    }
    const fresh = async (): Promise<string | undefined> => [...(await problemsIn(copy))].find((p) => !before.has(p));
    const taken = new Set<string>();
    const possible: Group[] = [];
    for (const group of wanted) {
      const clash = group.isNew ? await firstClash(ctx.hatDir, group) : undefined;
      const repeat = [...group.writes.keys()].find((path) => taken.has(path));
      if (clash !== undefined || repeat !== undefined) {
        refused.push({ group, reason: `the hat already has another ${clash ?? repeat}` });
        continue;
      }
      possible.push(group);
      for (const path of group.writes.keys()) taken.add(path);
    }
    /** Puts a group on the copy, and takes it off again unless the hat builds with it. */
    const tryOut = async (groupsToTry: readonly Group[]): Promise<string | undefined> => {
      const undos: (() => Promise<void>)[] = [];
      let problem: string | undefined;
      try {
        for (const group of groupsToTry) undos.unshift(await stage(copy, group.writes));
        problem = await fresh();
      } catch (error) {
        problem = errorLine(error);
      }
      if (problem !== undefined) for (const undo of undos) await undo();
      return problem?.replaceAll(copy, ctx.hatDir);
    };
    if ((await tryOut(possible)) === undefined) kept.push(...possible);
    else {
      for (const group of possible) {
        const problem = await tryOut([group]);
        if (problem === undefined) kept.push(group);
        else if (group.parts === undefined) refused.push({ group: { ...group, copyAside: true }, reason: problem });
        else {
          // One at a time: each setting stays out unless the hat builds with it and the ones before.
          const out = new Map(group.parts.keys.map((key) => [key, problem]));
          let best = group.parts.without(out);
          for (const key of group.parts.keys) {
            const reason = out.get(key)!;
            out.delete(key);
            const next = group.parts.without(out);
            const wrong = await tryOut([next]);
            if (wrong === undefined) best = next;
            else out.set(key, wrong ?? reason);
          }
          best = group.parts.without(out);
          if (best.writes.size > 0) kept.push(best);
          else refused.push({ group: best, reason: problem });
        }
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { kept, refused };
}

/** The copy of a read-only folder is read-only too. */
async function makeWritable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isDirectory()) await makeWritable(join(dir, entry.name));
}

/** Makes the copy's links lead where the folder's own do: into the copy for what was copied, else to the same place as before. */
async function relink(from: string, named: string, copy: string, rel = ''): Promise<void> {
  for (const entry of await readdir(join(copy, rel), { withFileTypes: true })) {
    const at = join(rel, entry.name);
    if (entry.isDirectory()) await relink(from, named, copy, at);
    if (!entry.isSymbolicLink()) continue;
    // As the system follows it, which isn't the same as reading the path when a folder on the way is a link.
    const target = await realpath(join(from, at)).catch(async () => resolve(join(from, rel), await readlink(join(copy, at))));
    const base = [from, resolve(named)].find((dir) => target === dir || target.startsWith(dir + sep));
    const inside = base === undefined ? undefined : join(copy, relative(base, target));
    if (inside !== undefined && !(await lstat(inside).catch(() => undefined))) {
      // Something the copy skips, such as node_modules. Only what is linked to is needed.
      await mkdir(dirname(inside), { recursive: true })
        .then(() => cp(target, inside, { recursive: true, dereference: true }))
        .catch(() => undefined);
    }
    await rm(join(copy, at));
    await symlink(inside ?? target, join(copy, at));
  }
}

/** A file the hat has under the same path with other content. */
async function firstClash(hatDir: string, group: Group): Promise<string | undefined> {
  for (const [path, write] of group.writes) {
    if (write === null || path === LOCAL_FILES.codex.rules || path.startsWith('instructions.')) continue;
    const there = await readFile(join(hatDir, path)).catch(() => undefined);
    if (there !== undefined && sha256(there) !== sha256(write.content)) return path;
  }
  return undefined;
}

async function stage(dir: string, writes: Group['writes']): Promise<() => Promise<void>> {
  const old = new Map<string, FileWrite | null>();
  for (const path of writes.keys()) {
    const content = await readFile(join(dir, path)).catch(() => undefined);
    old.set(path, content === undefined ? null : { content: new Uint8Array(content) });
  }
  await applyWrites(dir, writes);
  return () => applyWrites(dir, old);
}

async function applyWrites(dir: string, writes: ReadonlyMap<string, FileWrite | null>): Promise<void> {
  for (const [path, write] of writes) {
    const full = join(dir, path);
    if (write === null) {
      await rm(full, { force: true });
      await removeEmpty(dir, dirname(path));
      continue;
    }
    await mkdir(dirname(full), { recursive: true });
    const tmp = `${full}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, write.content);
    await chmod(tmp, write.mode ?? 0o644);
    await rename(tmp, full);
  }
}

async function removeEmpty(dir: string, rel: string): Promise<void> {
  for (let at = rel; at !== '.' && at !== ''; at = dirname(at)) {
    if (!(await rmdir(join(dir, at)).then(() => true, () => false))) return;
  }
}

async function land(ctx: Ctx, group: Group): Promise<void> {
  if (Object.values(LOCAL_FILES).some((files) => Object.values(files).some((file) => group.writes.has(file)))) await ensureIgnored(ctx.hatDir);
  // What a session takes out of the hat's folder is moved, not deleted.
  for (const [path, write] of group.writes) {
    if (write !== null || path.includes('.local.')) continue;
    const to = await freePath(ctx.out, join(REPLACED_DIR, 'hat', path));
    await mkdir(dirname(join(ctx.out, to)), { recursive: true });
    await copyFile(join(ctx.hatDir, path), join(ctx.out, to));
  }
  await applyWrites(ctx.hatDir, group.writes);
}

/** Copies the root's present files to out/<hat>/replaced/. Returns where, relative to out/<hat>/. */
async function copyAside(ctx: Ctx, paths: readonly string[]): Promise<string[]> {
  const copies: string[] = [];
  for (const path of paths) {
    const content = await rootBytes(ctx, path);
    if (content === undefined) continue;
    const to = await freePath(ctx.out, join(REPLACED_DIR, path));
    await mkdir(dirname(join(ctx.out, to)), { recursive: true });
    await writeFile(join(ctx.out, to), content, { mode: 0o600 });
    copies.push(join(ctx.out, to));
  }
  return copies;
}

/** Takes a root file as it was compared for the one to compare with from now on. */
function remember(ctx: Ctx, path: string, content: Uint8Array | undefined): void {
  delete ctx.asBuilt.files[path];
  delete ctx.asBuilt.text[path];
  if (content === undefined) return;
  ctx.asBuilt.files[path] = sha256(content);
  if (HOST_IDS.some((host) => comparedPaths(host).includes(path))) ctx.asBuilt.text[path] = text(content);
}

const IGNORE_LINES = ['/*.local.json', '/*.local.toml', '/*.local.rules', '.env', '.env.*'];

/** Approvals and server settings can hold secrets, so the files they land in stay out of git. */
async function ensureIgnored(hatDir: string): Promise<void> {
  const file = join(hatDir, '.gitignore');
  const now = (await readTextIfExists(file)) ?? '';
  const missing = IGNORE_LINES.filter((line) => !now.split(/\r?\n/).includes(line));
  if (missing.length === 0) return;
  const start = now === '' ? '# Written by agent-hats: what sessions changed on this machine. It can hold secrets.\n' : now.endsWith('\n') ? now : `${now}\n`;
  await writeFile(file, `${start}${missing.join('\n')}\n`);
}
