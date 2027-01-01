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
import { CLAUDE_MCP_FILE, LAYER_ROOT_REF, segment, SHARED_LOCAL_FILE } from '../content/paths.ts';
import { CLAUDE_ONLY_HOOK_FIELDS, codexHooks, codexMcpServer } from '../content/codex.ts';
import { hookGroupProblem, readLayerItems, serverProblem } from '../content/items.ts';
import { AS_BUILT, type AsBuilt, comparedPaths, comparedText, readAsBuilt, wasReset } from '../core/as-built.ts';
import { DEFAULT_CATALOG } from '../core/catalog.ts';
import { inBand } from '../core/band.ts';
import { compile } from '../core/compile.ts';
import { readBuildJson } from '../core/freshness.ts';
import { parseFrontmatter, splitFrontmatter } from '../core/frontmatter.ts';
import { canonicalJson, sha256 } from '../core/hash.ts';
import { escapeIncludes, isTemplate, literalText, TEMPLATE_SUFFIX } from '../core/templates.ts';
import { HatsError } from '../core/errors.ts';
import { assertIsHat, findDefinitionFile, loadDefinitionModule, loadLayer, resolveHat, LOCAL_FILES } from '../core/load.ts';
import { ADDED_INSTRUCTIONS, INSTRUCTION_FILES, withoutImport } from '../core/instructions.ts';
import { freePath, REPLACED_DIR } from '../core/write.ts';
import { mergeOmits, OMIT_FILE, readOmits, withoutOmits } from '../core/omit.ts';
import type { BuildJson, BuildResult, FileChange, HarnessCatalog, HostId, ModelBand, OmitInput } from '../types.ts';
import { HOST_FILES, HOST_IDS, HOST_ROOT_DIR } from '../types.ts';
import { atomicWriteFollowingLinks, readTextIfExists } from '../sync/fsutil.ts';
import { editedInstructions, hasEdit } from './instructions.ts';
import { hasRecordedServers, HAT_MCP_RECORD, ONLY_HERE } from '../sync/hat-mcp.ts';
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
  /** After a session: whether the launcher had put a transcript period in Claude's settings.json. */
  periodWritten?: boolean;
  /** Only this host's settings file. */
  settingsOf?: HostId;
  /** With `settingsOf`: the copy's files aren't taken in yet, so a hook or other setting that may run one of them isn't either. */
  withoutFiles?: true;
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
  /** What to leave out of the layers below. Each is dropped again when nothing there has it. `entry` is the removal it stands for. */
  omits?: { omit: OmitInput; entry?: NewEntry }[];
  /** The settings file was reset, so the next launch rebuilds the hat. */
  reset?: boolean;
  /** Removals to make in the JSON files someone wrote in the hat. An omit doesn't reach the hat's own. */
  takes?: { host: HostId; change: SettingChange }[];
  /** What goes in SHARED_LOCAL_FILE, for both hosts. */
  shares?: SettingChange[];
  /** It works where it is without a place in the hat, so a refusal undoes nothing. */
  staysInHost?: boolean;
  /** Given a build of the hat as it is now: which parts would take out something written in the hat since the compared build. */
  rewritten?: (built: BuildResult) => string[];
  /** Whether a build with this in it still has something that was removed, or why else it can't be kept. */
  stillThere?: (built: BuildResult) => boolean | string;
}

interface Ctx {
  out: string;
  hatDir: string;
  repoDir: string;
  asBuilt: AsBuilt;
  band: ModelBand | undefined;
  periodWritten: boolean;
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

/** For reading a root: undefined when it isn't there. Any other failure is thrown, or what can't be read would look removed. */
const ifThere = (error: NodeJS.ErrnoException): undefined => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
  throw error;
};
const listRoot = async (ctx: Ctx, rel: string) => (await readdir(join(ctx.out, rel), { withFileTypes: true }).catch(ifThere)) ?? [];

/** Whether the settings file of each built root is there. Without it, a session would start without what the layers set. */
export async function hasSettings(hatOutDir: string, build: BuildJson, hosts: readonly HostId[] = HOST_IDS): Promise<boolean> {
  for (const host of hosts) {
    if (build.hosts[host].status === 'built' && !(await stat(join(hatOutDir, comparedText(host).settings)).catch(ifThere))) return false;
  }
  return true;
}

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
    periodWritten: options.periodWritten === true,
    layers: build.inputs.layers,
    added: new Set((await readChanges(hatDir)).filter((e) => e.kept && e.action === 'added').map((e) => `${e.kind}:${e.in}`)),
    seen: new Map(),
  };

  if (options.withoutFiles && options.settingsOf !== undefined && !(await holdBack(ctx, options.settingsOf))) return { lines: [], landed: false };

  const groups: Group[] = [];
  for (const host of HOST_IDS) {
    if (build.hosts[host].status !== 'built') continue;
    // Every build writes settings, so without them the root was wiped, which isn't a wish to remove everything.
    if ((await rootBytes(ctx, comparedText(host).settings)) === undefined) continue;
    if (options.settingsOf === undefined) {
      groups.push(...(await changedFiles(ctx, host)));
      for (const path of comparedText(host).instructions) {
        groups.push(...(await changedInstructions(ctx, host, path, { hat: options.hat, catalog: options.catalog ?? DEFAULT_CATALOG })));
      }
    } else if (host !== options.settingsOf) continue;
    const settings = await changedSettings(ctx, host);
    if (settings) groups.push(settings);
  }
  const servers: Awaited<ReturnType<typeof ownMcpServers>> = options.settingsOf === undefined ? await ownMcpServers(ctx) : { groups: [] };
  groups.push(...servers.groups);
  if (groups.length === 0) return { lines: [], landed: false };

  const { kept, refused } = await settle(ctx, await joinAdded(ctx, groups), { hat: options.hat, catalog: options.catalog ?? DEFAULT_CATALOG });
  const lines: string[] = [];
  const entries: NewEntry[] = [];
  const done: string[] = [];
  const copies = new Map<string, string[]>();
  const notKept = async (group: Group, reason: string | undefined): Promise<void> => {
    if (group.staysInHost) {
      entries.push(...group.entries.map((e) => ({ ...e, in: 'host' })));
      for (const { name } of group.entries) if (servers.now?.[name] !== undefined) servers.now[name] = `${ONLY_HERE}${servers.now[name]}`;
      return;
    }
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
  // Claude does it again after each build, and once is enough to hear of it.
  const known = new Set((await readChanges(hatDir)).filter((e) => e.reason === NOT_ACCEPTED).map((e) => canonicalJson([e.name, e.entry])));
  const unsaid = entries.filter((e) => e.reason !== NOT_ACCEPTED || !known.has(canonicalJson([e.name, e.entry])));

  for (const path of done) remember(ctx, path, await rootBytes(ctx, path));
  if (servers.now) asBuilt.ownServers = servers.now;
  const reset = HOST_IDS.filter((host) => wasReset(asBuilt, host) || groups.some((group) => group.reset && group.entries.some((e) => e.host === host)));
  if (reset.length > 0) asBuilt.reset = reset;
  // Taking it out again elsewhere brings the old inputs back, and with them a build that looks up to date.
  if (entries.some((e) => e.kept && e.in !== 'host')) asBuilt.kept = true;
  await atomicWriteFollowingLinks(join(out, AS_BUILT), `${JSON.stringify(asBuilt, null, 2)}\n`);
  if (entries.length > 0) {
    await ensureIgnored(hatDir)
      .then(() => recordChanges(hatDir, entries.map(withOnly), ctx.layers.filter((l) => l.kind === 'layer').map((l) => l.name), options.now ?? new Date()))
      .catch((error: unknown) => lines.push(`couldn't record the changes in ${join(hatDir, CHANGES_FILE)} (${errorLine(error)})`));
  }

  for (const reason of [ANOTHER, NOT_CODEX, HATS_COMES]) {
    const here = entries.filter((e) => e.in === 'host' && e.reason === reason);
    if (here.length > 0) lines.push(`only in this .claude.json: ${describe(here)}: ${reason}`);
  }
  const landed = unsaid.filter((e) => e.kept && e.in !== 'host');
  if (landed.length > 0) lines.unshift(`kept in hat "${options.hat}": ${describe(landed)} (in ${hatDir})`);
  for (const reason of new Set(unsaid.filter((e) => !e.kept).map((e) => e.reason))) {
    const where = copies.get(reason ?? '') ?? [];
    lines.push(`not kept past the next rebuild of "${options.hat}": ${describe(unsaid.filter((e) => !e.kept && e.reason === reason))}: ${reason?.replace(/\.$/, '')}${where.length > 0 ? `. Your version is in ${where.join(', ')}` : ''}`);
  }
  return { lines, landed: landed.length > 0 };
}

/** Says which host alone gets what was kept, so that the other can once something converts it. */
function withOnly(entry: NewEntry): NewEntry {
  const { in: at = '' } = entry;
  const alone = at === 'host' || at.replace(TEMPLATE_SUFFIX, '') === INSTRUCTION_FILES[entry.host] || (Object.values(LOCAL_FILES[entry.host]) as string[]).includes(at);
  return entry.kept && entry.action !== 'removed' && alone ? { ...entry, only: entry.host } : entry;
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

const RESET = "it looks like it was reset or cut short, so what the build had put there comes back; if you did take something out, do it again after the next launch";
const isSilent = (owner: ReturnType<typeof settingOwner>): boolean => owner !== undefined && 'silent' in owner;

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

/**
 * Compares a settings file as if new settings that name its root weren't there. They stay new, so that the copy's own
 * turn finds them, together with the files they may run. False when such a file looks like it was reset: taken apart,
 * the second half would no longer show that, so all of it has to wait.
 */
async function holdBack(ctx: Ctx, host: HostId): Promise<boolean> {
  const path = comparedText(host).settings;
  const was = ctx.asBuilt.text[path];
  const now = await rootBytes(ctx, path);
  if (was === undefined || now === undefined) return true;
  let before: Obj;
  let after: Obj;
  try {
    [before, after] = [parseSettings(host, was), parseSettings(host, text(now))];
  } catch {
    return true; // changedSettings() deals with it.
  }
  // A text in a list, such as a permission or a folder, runs nothing.
  const names = (value: unknown): boolean => /CLAUDE_CONFIG_DIR|CODEX_HOME/.test(JSON.stringify(value)) || JSON.stringify(value).includes(ctx.out);
  const held = diffSettings(before, after).filter((c) => (c.type === 'set' && names(c.value)) || (c.type === 'add' && isObj(c.entry) && names(c.entry)));
  if (held.length === 0) return true;
  if (wasReset(ctx.asBuilt, host) || doubtful(host, before, after, settingChanges(before, after), ctx.periodWritten, hasComment(was, text(now))).size > 0) return false;
  for (const { path: at } of held) {
    // All of one hook event, server or the like, since an edit also took the old one out.
    const [top, name] = at as [string, string | undefined];
    const table = after[top];
    const [parent, was, key] = name !== undefined && isObj(table) && !WHOLE.includes(top) ? [table, valueAt(before, [top]), name] : [after, before, top];
    const old = valueAt(isObj(was) ? was : {}, [key]);
    if (old === undefined) delete parent[key];
    else parent[key] = old;
    if (isEmpty(table) && before[top] === undefined) delete after[top];
  }
  const [comment] = was.split('\n') as [string];
  const rest = host === 'claude-code' ? JSON.stringify(after, null, 2) : `${hasComment(was, text(now)) ? `${comment}\n` : ''}${stringifyToml(after)}`;
  ctx.seen.set(path, bytes(`${rest}\n`));
  return true;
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
  // An end in the middle of a line means it was cut short. Codex leaves an empty line when it takes out the last thing.
  const brought = Object.keys(before).filter((key) => !isSilent(settingOwner(host, [key], before)));
  if (was.startsWith(text(now)) && !text(now).endsWith('\n')) {
    if (brought.length > 0) return { ...refusal(host, 'setting', path, [path], RESET), reset: true };
  }
  const written = await writtenJson(ctx.hatDir, host);

  const found = settingChanges(before, after);
  const gone = doubtful(host, before, after, found, ctx.periodWritten, hasComment(was, text(now)));
  const reset = gone.size > 0;
  const local = LOCAL_FILES[host].settings;
  const own = (await readTextIfExists(join(ctx.hatDir, local))) ?? '';
  try {
    parseSettings(host, own);
  } catch {
    return { ...refusal(host, 'setting', path, [path], `${join(ctx.hatDir, local)} can't be read`), ...(reset ? { reset } : {}) };
  }
  const changes = pickChanges(host, found.filter((c) => !gone.has(c)), after, ctx.band);
  // An edited object in a list, such as a hook, shows as one dropped and one added. Apart, both could run.
  const edited = new Set(changes.filter((c) => c.type === 'drop' && isObj(c.entry) && changes.some((d) => d.type === 'add' && isObj(d.entry) && samePath(c, d))).map((c) => c.path.join('\0')));
  const items = new Map<string, { entries: NewEntry[]; changes: SettingChange[] }>();
  for (const change of changes) {
    const owner =
      settingOwner(host, change.path, before) ??
      (host === 'claude-code' ? droppedByClaude(change) : undefined) ??
      (!acceptsPick(host, change, after, ctx.band) ? { reason: OUTSIDE_BAND } : change.type === 'unset' && ctx.band !== undefined && isModelPick(host, change.path) ? { reason: "the hat's model band sets it" } : undefined);
    if (owner && 'silent' in owner) continue;
    const entry = settingEntry(host, change, before);
    const together = edited.has(change.path.join('\0'));
    if (host === 'claude-code' && WHOLE.includes(change.path[0]!)) entry.name = change.path[0]!; // Half of one makes Claude ignore the whole file.
    const key = canonicalJson(together ? [change.path] : [entry.kind, entry.name, entry.entry ?? null, owner?.reason ?? null]);
    const item = items.get(key) ?? { entries: [], changes: [] };
    if (together || item.entries.length === 0) item.entries.push(owner ? { ...entry, kept: false, reason: owner.reason } : entry);
    item.changes.push(change);
    items.set(key, item);
  }

  const without = (reasons: ReadonlyMap<string, string>): Group => {
    const group: Group = { entries: [], writes: new Map(), covers: [path], isNew: false, copyAside: reasons.size > 0 || reset, omits: [] };
    if (reset) Object.assign(group, { reset, entries: [{ host, kind: 'setting', name: path, action: 'changed', kept: false, reason: RESET }] });
    const target = parseSettings(host, own);
    const takenAway: SettingChange[] = [];
    const omit = (part: OmitInput, entry?: NewEntry): void => void group.omits!.push({ omit: part, ...(entry === undefined ? {} : { entry }) });
    for (const [key, { entries, changes: wanted }] of items) {
      const [first] = entries as [NewEntry];
      const table = isTable(first) ? wanted[0]!.path.slice(0, 2) : undefined;
      const gone = table !== undefined && valueAt(after, table) === undefined;
      const reason = reasons.get(key) ?? first.reason;
      const named = gone ? [{ ...first, action: 'removed' as const }] : table === undefined ? pairEdits(entries) : entries;
      if (reason !== undefined) {
        group.entries.push(...named.map((entry) => ({ ...entry, kept: false, reason })));
        continue;
      }
      const toShare = host === 'claude-code' && wanted.every((c) => c.type !== 'drop' || inCodex(ctx, c)) ? wanted.filter(isSharedHook) : [];
      const landed: NewEntry[] = named.map((entry) => ({ ...entry, in: toShare.length > 0 ? SHARED_LOCAL_FILE : local }));
      if (toShare.length > 0) (group.shares ??= []).push(...toShare);
      group.entries.push(...landed);
      if (first.kind === 'mcp-server' && !gone && wanted.some(takesAway)) {
        // Half of one server and half of another can keep the host from starting, so the hat's replaces it whole.
        applyChange(target, { path: table!, type: 'set', value: valueAt(after, table!), had: true });
        omit({ settings: { [host]: [table!] } });
        continue;
      }
      for (const change of gone ? [{ path: table!, type: 'unset' as const }] : wanted.filter((c) => !toShare.includes(c))) {
        applyChange(target, change);
        if (!takesAway(change)) continue;
        takenAway.push(change);
        const stands = landed.find((entry) => entry.action === 'removed' && (entry.entry === undefined || ('entry' in change && canonicalJson(entry.entry) === canonicalJson(change.entry))));
        if (!gone) omit(omitOf(host, change), stands);
        // For a list of what is allowed, nothing in it isn't the same as no list.
        if (change.type === 'drop' && change.emptied && change.path[0] !== 'permissions' && valueAt(target, change.path) === undefined) applyChange(target, { path: change.path, type: 'set', value: [], had: true });
      }
      if (gone) omit({ [NAMED_OMIT[first.kind as keyof typeof NAMED_OMIT]]: [first.name] }, landed[0]);
    }
    const render = (json: Obj): string => (host === 'claude-code' ? `${JSON.stringify(json, null, 2)}\n` : `${LOCAL_TOML_HEADER}${stringifyToml(json)}\n`);
    if (canonicalJson(target) !== canonicalJson(parseSettings(host, own))) group.writes.set(local, Object.keys(target).length === 0 ? null : { content: bytes(render(target)), mode: 0o600 });
    if (takenAway.length > 0) {
      group.takes = takenAway.map((change) => ({ host, change }));
      group.stillThere = (built) => {
        const change = built.changes.find((c) => c.type === 'write' && c.path === path);
        if (change?.type !== 'write') return false; // Not built for this host, which is reported by itself.
        const settings = parseSettings(host, typeof change.content === 'string' ? change.content : text(change.content));
        return takenAway.some((c) => (c.type === 'drop' ? countIn(settings, c) > countIn(after, c) : valueAt(settings, c.path) !== undefined));
      };
    }
    return group;
  };
  const rewritten = (built: BuildResult): string[] => {
    // The build left these out of its files by itself, so that they aren't there says nothing about the hat's.
    const incomplete = built.build.findings.filter((f) => f.code === 'setting-incomplete' && f.host === host).map((f) => `${f.path}.`);
    return [...items].filter(([, { entries: [entry], changes: wanted }]) => {
      const gone = isTable(entry!) && valueAt(after, wanted[0]!.path.slice(0, 2)) === undefined;
      const paths = gone ? [wanted[0]!.path.slice(0, 2)] : wanted.filter((c) => c.type === 'unset').map((c) => c.path);
      return paths.some((at) => !incomplete.some((path) => `${at.join('.')}.`.startsWith(path)) && isWritten(written, at) && !sameIn(built, path, (content) => parseSettings(host, content), at, valueAt(before, at)));
    }).map(([key]) => key);
  };
  return { ...without(new Map()), parts: { keys: [...items.keys()], without }, rewritten };
}

/** Whether one of the files someone wrote in the hat has something at a settings path. */
const isWritten = (files: readonly WrittenFile[], path: string[]): boolean => files.some((file) => valueAt(file.json, file.at(path) ?? ['']) !== undefined);

/** Whether a build has this value at a path of one of its files. */
function sameIn(built: BuildResult, file: string, parse: (content: string) => Obj, path: string[], value: unknown): boolean {
  const change = built.changes.find((c) => c.type === 'write' && c.path === file);
  if (change?.type !== 'write') return true; // Not built for this host, so there is nothing to compare.
  return canonicalJson(valueAt(parse(typeof change.content === 'string' ? change.content : text(change.content)), path) ?? null) === canonicalJson(value ?? null);
}

const NOT_ACCEPTED = "Claude Code doesn't accept a rule of this form and takes it out itself, so it has no effect there; correct it where it is written";

/**
 * Claude takes some things out whenever it saves settings.json: a notice's key, and permission rules in a form it
 * doesn't accept (seen with 2.1.358). Nobody removed those.
 */
function droppedByClaude(change: SettingChange): { silent: true } | { reason: string } | undefined {
  if (change.type === 'unset' && change.path[0] === 'skipAutoPermissionPrompt') return { silent: true };
  if (change.type !== 'drop' || change.path[0] !== 'permissions' || typeof change.entry !== 'string') return undefined;
  const list = change.path[1];
  const [, tool, inside] = /^([^(]*)(?:\((.*)\))?$/s.exec(change.entry) ?? [];
  const accepted =
    tool !== undefined &&
    inside !== '' &&
    !(list === 'allow' && tool.includes('*') && !/^mcp__[^*]+__/.test(tool)) &&
    !(tool.startsWith('mcp__') && inside !== undefined) &&
    !(/^[a-z]/.test(tool) && !tool.startsWith('mcp_')) &&
    !(tool === 'WebFetch' && inside !== undefined && inside !== '*' && !/^domain:(?!.*:\/\/)/.test(inside)) &&
    !(tool === 'WebSearch' && inside !== undefined && inside !== '*' && /[*?]/.test(inside)) &&
    !(tool === 'Bash' && inside === ':*') &&
    !(['Read', 'Edit', 'Write', 'Glob', 'NotebookEdit', 'NotebookRead'].includes(tool) && inside?.includes(':*'));
  return accepted ? undefined : { reason: NOT_ACCEPTED };
}

/** One of two equal entries taken out changes nothing. */
const settingChanges = (before: Obj, after: Obj): SettingChange[] => diffSettings(before, after).filter((c) => c.type !== 'drop' || countIn(after, c) === 0);
const hasComment = (was: string, now: string): boolean => now.includes(was.split('\n')[0]!);

/**
 * Whether a session on this root would start without things the build set, because its settings file looks like it was
 * reset. Asked before the launcher writes its period there, which would make that file look whole.
 */
export async function looksReset(hatOutDir: string, host: HostId): Promise<boolean> {
  const asBuilt = await readAsBuilt(hatOutDir);
  const path = comparedText(host).settings;
  const was = asBuilt?.text[path];
  if (asBuilt && wasReset(asBuilt, host)) return true;
  const now = await readTextIfExists(join(hatOutDir, path));
  if (was === undefined || now === undefined || was === now) return false;
  try {
    const [before, after] = [parseSettings(host, was), parseSettings(host, now)];
    return doubtful(host, before, after, settingChanges(before, after), false, hasComment(was, now)).size > 0;
  } catch {
    return false; // Broken, which the launcher or the host says.
  }
}

/**
 * The removals that may come from a file that was reset and then used again. Nobody asked for those, so they aren't
 * made. What tells: the launcher's transcript period in settings.json, or the comment in config.toml, goes with a reset.
 *
 * Without either (Codex drops the comment with the first table, and a root can be used without `hats run`),
 * something that protects must show that it was taken out: its list is left, empty or with another of its entries,
 * or with an edited one in its place while something else is still as it was. The rest counts as removed when
 * something else the build wrote is still as it was (not a model or effort: those get picked again), or an emptied
 * list or table is left, or when it was the only thing.
 */
function doubtful(host: HostId, before: Obj, after: Obj, found: readonly SettingChange[], periodWritten: boolean, comment: boolean): Set<SettingChange> {
  const gone = found.filter((c) => takesAway(c) && !isSilent(settingOwner(host, c.path, before)));
  if (host === 'codex' && comment) return new Set();

  const all = diffSettings(before, {}).filter((c) => !isSilent(settingOwner(host, c.path, before)));
  const same = (c: SettingChange): boolean => (c.type === 'drop' ? countIn(after, c) > 0 : canonicalJson(valueAt(after, c.path) ?? null) === canonicalJson(valueAt(before, c.path)));
  const emptied = (c: SettingChange): boolean => c.path.some((_, i) => isEmpty(valueAt(after, c.path.slice(0, i + 1))));
  const things = new Set(all.map((c) => (isModelPick(host, c.path) ? 'pick' : canonicalJson('entry' in c ? [c.path, c.entry] : c.path.slice(0, c.path[0] === 'env' || isTable(settingEntry(host, c, before)) ? 2 : 1)))));
  const whole = all.some((c) => emptied(c) || (same(c) && !isModelPick(host, c.path)));
  const shows = things.size === 1 || whole;
  if (host === 'claude-code') {
    // With nothing at all beside it, it was written to a file that had been reset.
    if (after['cleanupPeriodDays'] !== undefined) return new Set(Object.keys(after).length > 1 || things.size === 1 ? [] : gone);
    if (periodWritten || before['cleanupPeriodDays'] !== undefined) return new Set(gone);
  }
  const taken = (c: SettingChange): boolean => {
    const list = valueAt(after, c.path);
    if (c.type !== 'drop' || !Array.isArray(list)) return false;
    return list.length === 0 || all.some((other) => other.type === 'drop' && samePath(other, c) && countIn(after, other) > 0) || (whole && isObj(c.entry) && found.some((other) => other.type === 'add' && isObj(other.entry) && samePath(other, c)));
  };
  return new Set(gone.filter((c) => (PROTECTS[host].includes(c.path[0]!) ? !taken(c) : !shows)));
}
const isEmpty = (value: unknown): boolean => (Array.isArray(value) && value.length === 0) || (isObj(value) && Object.keys(value).length === 0);
const WHOLE: readonly string[] = ['statusLine', 'fileSuggestion', 'spinnerVerbs', 'modelPicker'];
const PROTECTS: Record<HostId, readonly string[]> = {
  'claude-code': ['permissions', 'sandbox', 'hooks', 'deniedMcpServers'],
  codex: ['approval_policy', 'sandbox_mode', 'sandbox_workspace_write', 'permissions', 'default_permissions', 'hooks'],
};

/** Something that names a variable or file of Claude Code's can't work in Codex. */
const isClaudes = (value: unknown): boolean => /CLAUDE_/.test(JSON.stringify(value));
/** Whether Codex had the hook too. An edit of one that is for Claude Code alone stays that. */
function inCodex(ctx: Ctx, { path, entry }: SettingChange & { type: 'drop' }): boolean {
  const built = ctx.asBuilt.text[comparedText('codex').settings];
  const has = built === undefined ? undefined : valueAt(parseSettings('codex', built), path);
  const forms = path[0] === 'hooks' && hookGroupProblem(entry) === undefined ? Object.values(codexHooks({ [path[1]!]: [entry] }, () => {})).flat().map(canonicalJson) : [];
  return Array.isArray(has) && forms.length > 0 && forms.every((form) => has.some((other) => canonicalJson(other) === form));
}
/** A hook that goes to both hosts. */
const isSharedHook = (c: SettingChange): boolean => c.type === 'add' && c.path.length === 2 && c.path[0] === 'hooks' && hookGroupProblem(c.entry) === undefined && !isClaudes(c.entry) && !limited(c.entry as { hooks: Obj[] });
/** Codex would run it without what limits it, such as `if`, so a hook that blocks one command would block all. */
const limited = (group: { hooks: Obj[] }): boolean => group.hooks.some((hook) => [...CLAUDE_ONLY_HOOK_FIELDS, 'async', 'asyncRewake'].some((field) => hook[field] !== undefined));

/** Of entries dropped from and added to one list, as many as can be are one edited entry. */
function pairEdits(entries: readonly NewEntry[]): NewEntry[] {
  const edits = Math.min(...(['removed', 'added'] as const).map((action) => entries.filter((e) => e.action === action).length));
  const nth = { removed: 0, added: 0, changed: 0 };
  return entries.flatMap((entry) => (nth[entry.action]++ >= edits || entry.action === 'changed' ? [entry] : entry.action === 'added' ? [{ ...entry, action: 'changed' as const }] : []));
}

const samePath = (a: SettingChange, b: SettingChange): boolean => a.path.join('\0') === b.path.join('\0');
const takesAway = (change: SettingChange): boolean => change.type === 'unset' || change.type === 'drop';

/** How often a list has the entry of a change. */
function countIn(settings: Obj, change: SettingChange & { type: 'drop' }): number {
  const list = valueAt(settings, change.path);
  return Array.isArray(list) ? list.filter((entry) => canonicalJson(entry) === canonicalJson(change.entry)).length : 0;
}

const NAMED_OMIT = { plugin: 'plugins', marketplace: 'marketplaces', 'mcp-server': 'mcpServers' } as const;

/** What a layer writes to leave out what a change took away. */
function omitOf(host: HostId, change: SettingChange): OmitInput {
  const { path } = change;
  if (change.type !== 'drop') return { settings: { [host]: [path] } };
  if (host === 'claude-code' && path.length === 2 && path[0] === 'permissions' && ['allow', 'ask', 'deny'].includes(path[1]!) && typeof change.entry === 'string') {
    return { permissions: { 'claude-code': { [path[1]!]: [change.entry] } } };
  }
  const entry = [{ at: path, value: change.entry }];
  // A hook of a layer's .json goes to both hosts, so it leaves both. An omit that matches nothing is dropped.
  return { entries: host === 'claude-code' && path[0] === 'hooks' ? { 'claude-code': entry, codex: entry } : { [host]: entry } };
}

interface WrittenFile {
  name: string;
  json: Obj;
  indent: string | number;
  mode: number;
  /** Where a settings path is in this file, if it can be. */
  at: (path: string[]) => string[] | undefined;
}

/** Makes a removal in the file's JSON. False when it isn't there. */
function takeOut(file: WrittenFile, change: SettingChange): boolean {
  const at = file.at(change.path);
  if (at === undefined || !canApply(file.json, { ...change, path: at }) || !applyChange(file.json, { ...change, path: at })) return false;
  if (at[0] === 'mcpServers' && file.name === '.mcp.json') file.json['mcpServers'] ??= {}; // .mcp.json isn't valid without.
  return true;
}

/** The JSON files with settings that someone wrote in the hat, and the one of sessions that has the same form. */
async function writtenJson(dir: string, host: HostId): Promise<WrittenFile[]> {
  const hooks: WrittenFile['at'] = (path) => (path[0] === 'hooks' ? path : undefined);
  const server: WrittenFile['at'] = (path) => (path[0] === 'mcp_servers' && path.length === 2 ? ['mcpServers', path[1]!] : undefined);
  const places: Record<string, WrittenFile['at']> =
    host === 'claude-code'
      ? { 'settings.claude-code.json': (path) => path, 'permissions.claude-code.json': (path) => (path[0] === 'permissions' ? path.slice(1) : undefined), 'hooks/hooks.json': hooks, [SHARED_LOCAL_FILE]: hooks }
      : { '.mcp.json': server, [SHARED_LOCAL_FILE]: server };
  const files: WrittenFile[] = [];
  for (const [name, at] of Object.entries(places)) {
    const info = await lstat(join(dir, name)).catch(() => undefined);
    if (!info?.isFile()) continue; // A link leads to a file that others may use.
    const content = await readFile(join(dir, name), 'utf8');
    try {
      const json: unknown = JSON.parse(content);
      if (isObj(json)) files.push({ name, json, indent: /^([ \t]+)\S/m.exec(content)?.[1] ?? 2, mode: info.mode & 0o777, at });
    } catch {
      // The build that follows says so.
    }
  }
  return files;
}

const isTable = (entry: NewEntry): boolean => ['plugin', 'marketplace', 'mcp-server'].includes(entry.kind);

const LOCAL_TOML_HEADER = '# Settings Codex sessions on this hat changed. agent-hats rewrites this file.\n';
const WRITTEN_SINCE = "it was written in the hat's folder again since this build, so it stays";
const STILL_THERE = "the hat's own files bring it in a way that can't be edited from here, or the build adds it itself; take it out in the hat's folder";

// ---------------------------------------------------------------------------
// Instructions
// ---------------------------------------------------------------------------

/**
 * Text a session adds goes in a file of its own, which both hosts get and which replaces nothing. (Instructions
 * of the hat's own would take the place of the layers'.) An edit of the hat's own file for one host goes there:
 * CLAUDE.md, or AGENTS.codex.md, which is part of Codex's AGENTS.md. For any other edit see instructions.ts.
 */
async function changedInstructions(ctx: Ctx, host: HostId, path: string, options: { hat: string; catalog: HarnessCatalog }): Promise<Group[]> {
  const was = ctx.asBuilt.text[path] ?? '';
  if (await isLink(ctx, path)) return [];
  const now = await rootBytes(ctx, path);
  const is = now === undefined ? undefined : text(now);
  if (is === was || (is === undefined && was === '')) return [];
  const isClaudeMd = basename(path) === INSTRUCTION_FILES['claude-code'];
  const hosts = isClaudeMd || host === 'codex' ? INSTRUCTION_FILES[host] : undefined;
  const entry: NewEntry = { host, kind: 'instructions', name: basename(path), action: 'changed', kept: true, in: ADDED_INSTRUCTIONS };
  const group: Group = { entries: [entry], writes: new Map(), covers: [path], isNew: was === '' };
  // For a change that says nothing, such as an empty line: it is only taken as seen.
  const nothing: Group = { ...group, entries: [] };
  if (is === undefined) {
    Object.assign(entry, { action: 'removed', kept: false, reason: 'the whole file is gone, which is not taken as a wish to remove all of it' });
    return [group];
  }
  const read = async (file: string): Promise<string> => ((await readTextIfExists(join(ctx.hatDir, file))) ?? '').trim();
  const added = await read(ADDED_INSTRUCTIONS);
  if (was.trim() === '') {
    // A hat and layers with nothing to say: no file was built, and all of this one is new.
    const all = [added, isClaudeMd ? withoutImport(is) : is.trim()].filter(Boolean).join('\n\n');
    if (all === added) return [nothing];
    group.writes.set(ADDED_INSTRUCTIONS, { content: bytes(`${all}\n`) });
    return [group];
  }
  const source = hosts === undefined ? '' : await read(hosts);
  const own = isClaudeMd ? withoutImport(source) : source;
  const at = lastWholeLines(source, own);
  // What sessions added is in AGENTS.md, which CLAUDE.md only imports. Before 0.0.7 it was in CLAUDE.md, at the end.
  const edited = own === '' || at < 0 ? undefined : ((isClaudeMd ? editedPart(was, is, own, '') : undefined) ?? editedPart(was, is, own, added));
  const file = edited === undefined ? ADDED_INSTRUCTIONS : hosts!;
  const [before, next] = edited === undefined ? [added, ownInstructions(was, is, added)] : [source, source.slice(0, at) + edited + source.slice(at + own.length)];
  entry.in = file;
  if (next !== undefined && edited !== '') {
    if (next === before) return [nothing];
    group.writes.set(file, next === '' ? null : { content: bytes(`${next}\n`) });
    return [group];
  }

  const edits = await editedInstructions({ resolved: await resolveHat({ repoDir: ctx.repoDir, ...options }), hatDir: ctx.hatDir, host, path: basename(path), was, is });
  if ('reason' in edits) return [{ ...group, entries: [{ ...entry, kept: false, reason: edits.reason }] }];
  if (edits.files.length === 0) return [nothing];
  return edits.files.map((edit) => ({
    ...group,
    entries: [{ ...entry, in: edit.file }],
    writes: new Map<string, FileWrite | null>([
      ...[edit.file, edit.twin].flatMap((name): [string, FileWrite | null][] => (name === undefined ? [] : [[name, edit.source === null ? null : { content: bytes(edit.source) }]])),
      ...(edit.instead === undefined ? [] : ([[edit.instead, null]] as const)),
    ]),
    // Added text can land in the other file, and both hosts' is put together.
    ...(edit.file === ADDED_INSTRUCTIONS ? {} : { stillThere: (built: BuildResult) => !hasEdit(builtText(built, path), was, edit) && "a build with the edit in the hat's files doesn't have it as it was made" }),
  }));
}

const EDITED_ELSEWHERE = 'the same text was edited in another file';
const isInstructions = (path: string): boolean => [ADDED_INSTRUCTIONS, ...Object.values(INSTRUCTION_FILES)].includes(path.replace(TEMPLATE_SUFFIX, ''));
const isOwnInstructions = (path: string): boolean => isInstructions(path) && path !== ADDED_INSTRUCTIONS;
const builtText = (built: BuildResult, path: string): string => {
  const change = built.changes.find((c) => c.type === 'write' && c.path === path);
  return change?.type !== 'write' ? '' : typeof change.content === 'string' ? change.content : text(change.content);
};

/** Both hosts have an AGENTS.md. The same edit in both is one; of two different ones of a file, the first is kept. */
function joinEdits(groups: readonly Group[]): Group[] {
  const taken = new Map<string, string>();
  return groups.map((group) => {
    const own = [...group.writes].filter((write): write is [string, FileWrite] => isOwnInstructions(write[0]) && write[1] !== null);
    if (own.some(([path, write]) => taken.has(path) && taken.get(path) !== text(write.content))) return { ...group, writes: new Map(), entries: group.entries.map((e) => ({ ...e, kept: false, reason: EDITED_ELSEWHERE })) };
    const writes = new Map([...group.writes].filter(([path]) => !taken.has(path)));
    for (const [path, write] of own) taken.set(path, text(write.content));
    return { ...group, writes };
  });
}

/** Text added since the last build, in either host or file, goes in the one file, so it is one change. */
async function joinAdded(ctx: Ctx, all: readonly Group[]): Promise<Group[]> {
  const groups = joinEdits(all);
  // The two AGENTS.md first: they hold the same text, so the same change is often in both.
  const inClaudeMd = (g: Group): boolean => g.covers.some((path) => basename(path) === INSTRUCTION_FILES['claude-code']);
  const [first, ...others] = groups.filter((g) => g.writes.has(ADDED_INSTRUCTIONS)).sort((a, b) => Number(inClaudeMd(a)) - Number(inClaudeMd(b)));
  if (first === undefined || others.length === 0) return [...groups];
  const was = ((await readTextIfExists(join(ctx.hatDir, ADDED_INSTRUCTIONS))) ?? '').trim();
  const textOf = (group: Group): string => text(group.writes.get(ADDED_INSTRUCTIONS)?.content ?? new Uint8Array()).trim();
  const onlyAdds = (next: string): boolean => was === '' || next === was || next.startsWith(`${was}\n`);
  const addedBy = (next: string): string => (onlyAdds(next) ? next.slice(was.length).trim() : '');
  const startsWith = (one: string, other: string): boolean => one === other || one.startsWith(`${other}\n`);
  /** `to` with what `from` adds, whole unless one begins with the other: a part put elsewhere could land under another heading. */
  const more = (to: string, from: string): string => {
    const [theirs, ours] = [addedBy(to), addedBy(from)];
    if (ours === '' || startsWith(theirs, ours)) return to;
    return theirs !== '' && startsWith(ours, theirs) ? from : [to, ours].filter(Boolean).join('\n\n');
  };
  let joined = first;
  const taken = new Set([textOf(first)]);
  const refused: Group[] = [];
  for (const group of others) {
    const [a, b] = [textOf(joined), textOf(group)];
    const both = taken.has(b) ? a : onlyAdds(b) ? more(a, b) : onlyAdds(a) ? more(b, a) : undefined;
    // Two different edits of the same text. The first is kept, and the other is said to be refused.
    if (both === undefined) refused.push({ ...group, writes: new Map(), entries: group.entries.map((e) => ({ ...e, kept: false, reason: EDITED_ELSEWHERE })) });
    else taken.add(b);
    if (both !== undefined) joined = { entries: [...joined.entries, ...group.entries], writes: new Map([[ADDED_INSTRUCTIONS, both === '' ? null : { content: bytes(`${both}\n`) }]]), covers: [...joined.covers, ...group.covers], isNew: joined.isNew && group.isNew };
  }
  return [...groups.filter((g) => g !== first && !others.includes(g)), joined, ...refused];
}

/** Where `part` last stands in `text` as whole lines, or -1. */
function lastWholeLines(text: string, part: string): number {
  let at = text.lastIndexOf(part);
  while (at > 0 && !(text[at - 1] === '\n' && /^\r?(\n|$)/.test(text.slice(at + part.length)))) at = text.lastIndexOf(part, at - 1);
  return at === 0 && !/^\r?(\n|$)/.test(text.slice(part.length)) ? -1 : at;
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
  for (const entry of await listRoot(ctx, rel)) {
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
  const info = await stat(join(ctx.out, path)).catch(ifThere);
  if (content === undefined || info === undefined) return undefined;
  return { path, content, ...((info.mode & 0o111) !== 0 ? { mode: info.mode & 0o777 } : {}) };
}

/** A regular file of the root, as first read in this comparison. Undefined when there is none. */
async function rootBytes(ctx: Ctx, path: string): Promise<Uint8Array | undefined> {
  if (ctx.seen.has(path)) return ctx.seen.get(path);
  const full = join(ctx.out, path);
  let content: Uint8Array | undefined;
  if ((await lstat(full).catch(ifThere))?.isFile()) content = await readFile(full).then((b) => new Uint8Array(b), ifThere);
  ctx.seen.set(path, content);
  return content;
}

const isLink = async (ctx: Ctx, path: string): Promise<boolean> => (await lstat(join(ctx.out, path)).catch(ifThere))?.isSymbolicLink() === true;

/** Whether a folder that held what a build wrote is gone as a whole. That says more about the root than about each thing in it. */
const folderGone = async (ctx: Ctx, rel: string): Promise<boolean> => !(await lstat(join(ctx.out, rel)).catch(ifThere))?.isDirectory();
const FOLDER_GONE = 'the whole folder is gone, which is not taken as a wish to remove everything in it';

async function changedFiles(ctx: Ctx, host: HostId): Promise<Group[]> {
  const root = HOST_ROOT_DIR[host];
  const groups: Group[] = [];
  const handled = new Set<string>(comparedPaths(host));
  const known = Object.keys(ctx.asBuilt.files).filter((path) => path.startsWith(`${root}/`));

  // Skills, a folder at a time.
  const skills = `${root}/skills`;
  const names = new Set(known.filter((p) => p.startsWith(`${skills}/`)).map((p) => p.split('/')[2]!));
  for (const entry of await listRoot(ctx, skills)) if (entry.isDirectory()) names.add(entry.name);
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

  if (host === 'codex') {
    // A subagent written for Codex. Nothing converts one, so it stays there, where no build touches it.
    const recorded = new Set((await readChanges(ctx.hatDir)).filter((e) => e.host === 'codex' && e.kind === 'subagent' && e.in === 'host').map((e) => e.name));
    const there = new Set((await listRoot(ctx, `${root}/agents`)).filter((e) => e.isFile() && e.name.endsWith('.toml')).map((e) => e.name.slice(0, -'.toml'.length)));
    for (const name of new Set([...recorded, ...there])) {
      if (ctx.asBuilt.files[`${root}/agents/${name}.toml`] !== undefined || recorded.has(name) === there.has(name)) continue;
      groups.push({ entries: [{ host, kind: 'subagent', name, action: there.has(name) ? 'added' : 'removed', kept: true, in: 'host' }], writes: new Map(), covers: [], isNew: false });
    }
  }

  // Anything else a build wrote has no place of its own in a hat's folder.
  for (const path of known) {
    if (handled.has(path)) continue;
    const now = await rootBytes(ctx, path);
    const agent = now === undefined && host === 'codex' ? /^[^/]+\/agents\/([^/]+)\.toml$/.exec(path)?.[1] : undefined;
    if (agent !== undefined && !(await isLink(ctx, path)) && !(await folderGone(ctx, `${root}/agents`))) {
      const name = fromSegment(agent);
      groups.push(removal({ host, kind: 'subagent', name, action: 'removed', kept: true, in: OMIT_FILE }, [path], new Map(), { agents: [name] }, (change) => change.path === path));
      continue;
    }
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
  for (const entry of await listRoot(ctx, rel)) {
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
    if (await folderGone(ctx, `${HOST_ROOT_DIR[host]}/skills`)) return refusal(host, 'skill', name, covers, FOLDER_GONE, 'removed');
    const own = source !== undefined && source.from === undefined ? source : undefined;
    const writes = new Map<string, null>(own === undefined ? [] : [[own.rel, null]]); // The folder as it is, and nothing its links lead to.
    // The one in the hat was written since the build, so it isn't what the session removed.
    if (own !== undefined && !ctx.added.has(`skill:${own.rel}`) && sha256(await readFile(join(own.folder, 'SKILL.md')).catch(() => '')) !== ctx.asBuilt.files[`${base}SKILL.md`]) return refusal(host, 'skill', name, covers, CONVERTED, 'removed');
    return removal({ host, kind: 'skill', name, action: 'removed', kept: true, in: own?.rel ?? OMIT_FILE }, covers, writes, { skills: [fromSegment(name)] }, (change) => change.path.startsWith(base));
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

/** Something a session removed: it goes out of the hat's own folder, and is left out of the layers below. */
function removal(entry: NewEntry, covers: string[], writes: Group['writes'], omit: OmitInput, isIt: (change: FileChange & { type: 'write' }) => boolean): Group {
  return { entries: [entry], writes, covers, isNew: false, omits: [{ omit, entry }], stillThere: (built) => built.changes.some((change) => change.type === 'write' && isIt(change)) };
}

/** The name that segment() made a file name of. */
function fromSegment(name: string): string {
  try {
    const plain = decodeURIComponent(name);
    return segment(plain) === name ? plain : name;
  } catch {
    return name;
  }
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
    const folders = [rel.slice(0, rel.indexOf('/')), ...(ruleLayer ? ['rules/agent-hats'] : [])];
    for (const folder of folders) if (await folderGone(ctx, `${HOST_ROOT_DIR[host]}/${folder}`)) return refusal(host, kind, name, [path], FOLDER_GONE, 'removed');
    const own = source !== undefined && source.from === undefined ? source : undefined;
    if (own !== undefined && !ctx.added.has(`${kind}:${own.rel}`) && sha256(await readFile(own.file)) !== was) return refusal(host, kind, name, [path], CONVERTED, 'removed');
    const omit: OmitInput = kind === 'rule' ? { rules: [rel.slice('rules/'.length)] } : kind === 'subagent' ? { agents: [fromSegment(basename(path, '.md'))] } : { commands: [name] };
    const same = kind === 'rule' ? (other: string) => other.toLowerCase().replace(/^([^/]+\/rules\/)agent-hats\/\d+-[^/]+\//, '$1') === `${HOST_ROOT_DIR[host]}/${rel}`.toLowerCase() : (other: string) => other === path;
    return removal({ host, kind, name, action: 'removed', kept: true, in: own?.rel ?? OMIT_FILE }, [path], new Map(own === undefined ? [] : [[own.rel, null]]), omit, (change) => same(change.path));
  }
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
 * `claude mcp add --scope user` writes to .claude.json, which no build touches. Such a server goes in the hat too, so
 * that Codex and the hat's other accounts get it. One that can't stays where it is, which is recorded. A server that a
 * build brought and that is gone from there was removed (`claude mcp remove`).
 */
async function ownMcpServers(ctx: Ctx): Promise<{ groups: Group[]; now?: Record<string, string> }> {
  const root = join(ctx.out, HOST_ROOT_DIR['claude-code']);
  const groups: Group[] = [];
  try {
    const file = await readTextIfExists(join(root, '.claude.json'));
    if (file === undefined) return { groups };
    const record: unknown = JSON.parse((await readTextIfExists(join(dirname(await realpath(join(root, '.claude.json'))), HAT_MCP_RECORD))) ?? '{}');
    const parsed: unknown = JSON.parse(file);
    const servers = isObj(parsed) && isObj(parsed['mcpServers']) ? parsed['mcpServers'] : {};
    const was = ctx.asBuilt.ownServers ?? {};
    const json = async (path: string): Promise<Obj> => parseSettings('claude-code', (await readTextIfExists(path)) ?? '');
    const built = await json(join(root, CLAUDE_MCP_FILE));
    const shared = await json(join(ctx.hatDir, SHARED_LOCAL_FILE));
    const now: Record<string, string> = {};
    for (const [name, server] of Object.entries(servers)) {
      const hash = sha256(canonicalJson(server));
      const fromLayer = isObj(record) && Object.hasOwn(record, name) ? record[name] : undefined;
      if (isObj(fromLayer) && Array.isArray(fromLayer['hashes']) && fromLayer['hashes'].includes(hash)) continue;
      if (was[name] === hash || was[name] === `${ONLY_HERE}${hash}`) {
        now[name] = was[name]!;
        continue;
      }
      now[name] = hash;
      // Changing the one the hat brought changes it in the hat. One that was here by itself doesn't take its place.
      const another = fromLayer === undefined && [valueAt(shared, ['mcpServers', name]), valueAt(built, ['mcpServers', name])].some((other) => other !== undefined && canonicalJson(other) !== canonicalJson(server));
      const stays = another || !fitsCodex(name, server);
      const entry: NewEntry = { host: 'claude-code', kind: 'mcp-server', name, action: fromLayer === undefined ? 'added' : 'changed', kept: true, in: stays ? 'host' : SHARED_LOCAL_FILE, ...(another ? { reason: ANOTHER } : stays && fromLayer !== undefined ? { reason: NOT_CODEX } : {}) };
      const change: SettingChange = { path: ['mcpServers', name], type: 'set', value: server, had: false };
      groups.push({ entries: [entry], writes: new Map(), covers: [], isNew: false, staysInHost: true, shares: stays ? [] : [change] });
      if (stays) now[name] = `${ONLY_HERE}${hash}`;
    }
    for (const [name, last] of Object.entries(was)) {
      if (!last.startsWith(ONLY_HERE) || Object.hasOwn(servers, name) || (isObj(record) && Object.hasOwn(record, name))) continue;
      const comes = [shared, built].some((json) => valueAt(json, ['mcpServers', name]) !== undefined);
      groups.push({ entries: [{ host: 'claude-code', kind: 'mcp-server', name, action: 'removed', kept: true, in: 'host', ...(comes ? { reason: HATS_COMES } : {}) }], writes: new Map(), covers: [], isNew: false });
    }
    if (isObj(parsed) && isObj(record) && hasRecordedServers(parsed, record)) {
      for (const name of new Set([...Object.keys(record), ...Object.keys(was)])) {
        const brought = valueAt(built, ['mcpServers', name]);
        // One that was added, kept and removed again since the last launch isn't in a build yet.
        if (was[name]?.startsWith(ONLY_HERE) && !Object.hasOwn(record, name)) continue; // Above.
        if (Object.hasOwn(servers, name) || (brought === undefined && (was[name] ?? REMOVED) === REMOVED)) continue;
        now[name] = REMOVED;
        if (was[name] !== REMOVED) groups.push(removedServer(name, brought, await writtenJson(ctx.hatDir, 'codex')));
      }
    }
    return { groups, now };
  } catch {
    return { groups: [] }; // The launcher has its own note for a .claude.json that can't be read.
  }
}

/** In as-built.json's list of servers, for one that was taken out. */
const REMOVED = 'removed';
const ANOTHER = 'the hat already has another server of that name, from another account or output folder or its own files. Give yours another name to have it in the hat too';

const NOT_CODEX = "Codex can't have it like this, so it keeps the one the hat had";
const HATS_COMES = "the hat's own server of that name is used there from the next launch. Remove that one too if you don't want it";

/** Whether Codex gets all of a server: it has that kind, and no variable is left that it doesn't expand. */
function fitsCodex(name: string, server: unknown): boolean {
  if (!isObj(server) || serverProblem(name, server) !== undefined || isClaudes(server)) return false;
  let fits = true;
  codexMcpServer(name, server, '', (code) => (fits &&= code === 'codex-mcp-fields-dropped'));
  return fits;
}

function removedServer(name: string, was: unknown, written: readonly WrittenFile[]): Group {
  const path = `${HOST_ROOT_DIR['claude-code']}/${CLAUDE_MCP_FILE}`;
  const group = removal({ host: 'claude-code', kind: 'mcp-server', name, action: 'removed', kept: true, in: '.mcp.json' }, [], new Map(), { mcpServers: [name] }, (change) => {
    if (change.path !== path) return false;
    return valueAt(JSON.parse(typeof change.content === 'string' ? change.content : text(change.content)) as Obj, ['mcpServers', name]) !== undefined;
  });
  // Codex's path for it, which is .mcp.json too.
  const at = ['mcp_servers', name];
  return {
    ...group,
    takes: [{ host: 'codex', change: { path: at, type: 'unset' } }],
    rewritten: (built) => (was !== undefined && isWritten(written, at) && !sameIn(built, path, (content) => JSON.parse(content) as Obj, ['mcpServers', name], was) ? [name] : []),
  };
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
    if (group.entries.length > 0 && !group.entries.some((e) => e.kept) && !changesHat(group)) refused.push({ group, reason: '' });
    else wanted.push(group);
  }
  if (!wanted.some(changesHat)) return { kept: wanted, refused };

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
    let result: BuildResult;
    const problemsIn = async (dir: string): Promise<Set<string>> => {
      result = await compile({ repoDir: ctx.repoDir, hat: options.hat, outDir: dirname(ctx.out), catalog: options.catalog, contributors, hatFrom: dir });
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
    const asItIs = result!;
    const fresh = async (): Promise<string | undefined> => [...(await problemsIn(copy))].find((p) => !before.has(p));
    const taken = new Map<string, FileWrite | null>();
    const possible: Group[] = [];
    for (let group of wanted) {
      const since = new Map((group.rewritten?.(asItIs) ?? []).map((key) => [key, WRITTEN_SINCE]));
      if (since.size > 0) {
        if (group.parts === undefined) {
          refused.push({ group, reason: WRITTEN_SINCE });
          continue;
        }
        const { keys, without } = group.parts;
        const rest = (reasons: ReadonlyMap<string, string>): Group => without(new Map([...since, ...reasons]));
        group = { ...rest(new Map()), parts: { keys: keys.filter((key) => !since.has(key)), without: rest } };
      }
      const clash = group.isNew ? await firstClash(ctx.hatDir, group) : undefined;
      const repeat = [...group.writes.keys()].find((path) => [...taken].some(([other, write]) => (path === other && !(write === null && group.writes.get(path) === null)) || path.startsWith(`${other}/`) || other.startsWith(`${path}/`)));
      if (clash !== undefined || repeat !== undefined) {
        refused.push({ group, reason: `the hat already has another ${clash ?? repeat}` });
        continue;
      }
      possible.push(group);
      for (const [path, write] of group.writes) taken.set(path, write);
    }
    /** Puts a group on the copy, and takes it off again unless the hat builds with it. */
    const tryOut = async (groupsToTry: readonly Group[]): Promise<string | undefined> => {
      const undos: (() => Promise<void>)[] = [];
      let problem: string | undefined;
      try {
        for (const group of groupsToTry) undos.unshift(await stage(copy, group));
        problem = await fresh();
        const wrong = groupsToTry.map((group) => group.stillThere?.(result)).find(Boolean);
        problem ??= wrong === true ? STILL_THERE : wrong || (groupsToTry.some((group) => !hasShared(result, group)) ? NOT_BUILT : undefined);
      } catch (error) {
        problem = errorLine(error);
      }
      if (problem !== undefined) for (const undo of undos) await undo();
      else for (const group of groupsToTry) group.omits = (group.omits ?? []).map(({ omit, entry }) => ({ omit: withoutOmits(omit, result.unusedOmits ?? {}), ...(entry === undefined ? {} : { entry }) })).filter(({ omit }) => Object.keys(omit).length > 0);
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
          // All of it is on the copy by now. This leaves out the omits that match nothing.
          if (changesHat(best) && (await tryOut([best])) === undefined) kept.push(best);
          else refused.push({ group: best, reason: problem });
        }
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { kept, refused };
}

/** Whether a build has what goes to both hosts, at least for Claude Code, where it came from. */
function hasShared(built: BuildResult, group: Group): boolean {
  return (group.shares ?? []).every((change) => {
    const inServers = change.path[0] === 'mcpServers';
    const file = built.changes.find((c) => c.type === 'write' && c.path === (inServers ? `${HOST_ROOT_DIR['claude-code']}/${CLAUDE_MCP_FILE}` : comparedText('claude-code').settings));
    const json = file?.type !== 'write' ? {} : parseSettings('claude-code', typeof file.content === 'string' ? file.content : text(file.content));
    const now = valueAt(json, change.path);
    return change.type === 'set' ? canonicalJson(now ?? null) === canonicalJson(change.value) : Array.isArray(now) && change.type === 'add' && now.some((entry) => canonicalJson(entry) === canonicalJson(change.entry));
  });
}
const NOT_BUILT = "a build with it doesn't have it, because something else in the hat takes its place";

const changesHat = (group: Group): boolean => group.writes.size > 0 || (group.omits ?? []).length > 0 || (group.takes ?? []).length > 0 || (group.shares ?? []).length > 0;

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
    if (write === null || path === LOCAL_FILES.codex.rules || isInstructions(path)) continue;
    const there = await readFile(join(hatDir, path)).catch(() => undefined);
    if (there !== undefined && sha256(there) !== sha256(write.content)) return path;
  }
  return undefined;
}

async function stage(dir: string, group: Group): Promise<() => Promise<void>> {
  const writes = await allWrites(dir, group);
  const old = new Map<string, FileWrite | null>();
  const folders: [string, string][] = [];
  for (const path of writes.keys()) {
    if ((await lstat(join(dir, path)).catch(() => undefined))?.isDirectory()) {
      const aside = await mkdtemp(`${dir}-`);
      folders.push([join(aside, 'was'), join(dir, path)]);
      await rename(join(dir, path), join(aside, 'was'));
      continue;
    }
    const content = await readFile(join(dir, path)).catch(() => undefined);
    old.set(path, content === undefined ? null : { content: new Uint8Array(content) });
  }
  await applyWrites(dir, writes);
  return async () => {
    await applyWrites(dir, old);
    for (const [from, to] of folders) {
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to);
    }
  };
}

/** A group's writes with its omits added to what the folder's omit.local.json has by now. */
async function allWrites(dir: string, group: Group): Promise<Group['writes']> {
  const writes = new Map(group.writes);
  for (const host of new Set((group.takes ?? []).map((take) => take.host))) {
    const changes = group.takes!.filter((take) => take.host === host).map((take) => take.change);
    for (const file of await writtenJson(dir, host)) {
      if (changes.filter((change) => takeOut(file, change)).length === 0) continue;
      if (file.name === SHARED_LOCAL_FILE && Object.keys(file.json).length === 0) writes.set(file.name, null);
      else writes.set(file.name, { content: bytes(`${JSON.stringify(file.json, null, file.indent)}\n`), mode: file.mode });
    }
  }
  if ((group.shares ?? []).length > 0) {
    const taken = writes.get(SHARED_LOCAL_FILE);
    const now = taken === undefined ? await readTextIfExists(join(dir, SHARED_LOCAL_FILE)) : taken === null ? undefined : text(taken.content);
    const json: unknown = JSON.parse(now ?? '{}');
    if (!isObj(json)) throw new Error(`${join(dir, SHARED_LOCAL_FILE)} is not a JSON object`);
    for (const change of group.shares!) applyChange(json, change);
    writes.set(SHARED_LOCAL_FILE, { content: bytes(`${JSON.stringify(json, null, 2)}\n`), mode: 0o600 });
  }
  const more = (group.omits ?? []).map(({ omit }) => omit);
  if (more.length === 0) return writes;
  const now = mergeOmits(...(await readOmits(dir, undefined, dir)));
  const next = mergeOmits(now, ...more);
  if (canonicalJson(next) !== canonicalJson(now)) writes.set(OMIT_FILE, { content: bytes(`${JSON.stringify(next, null, 2)}\n`), mode: 0o600 });
  return writes;
}

async function applyWrites(dir: string, writes: ReadonlyMap<string, FileWrite | null>): Promise<void> {
  for (const [path, write] of writes) {
    const full = join(dir, path);
    if (write === null) {
      await rm(full, { recursive: true, force: true });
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
  const writes = await allWrites(ctx.hatDir, group);
  for (const { entry } of group.omits ?? []) if (entry !== undefined) entry.in = OMIT_FILE;
  if ([...writes.keys()].some((path) => path.includes('.local.'))) await ensureIgnored(ctx.hatDir);
  // What a session takes out of the hat's folder is moved, not deleted, and settings files and instructions are copied before they are edited.
  for (const [path, write] of writes) {
    if (path.includes('.local.') || (write !== null && !path.endsWith('.json') && !isOwnInstructions(path))) continue;
    const to = await freePath(ctx.out, join(REPLACED_DIR, 'hat', path));
    await mkdir(dirname(join(ctx.out, to)), { recursive: true });
    await cp(join(ctx.hatDir, path), join(ctx.out, to), { recursive: true }).catch(ifThere); // Gone already when it was removed in both hosts.
  }
  await applyWrites(ctx.hatDir, writes);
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
