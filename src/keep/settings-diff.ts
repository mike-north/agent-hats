/** What changed between two versions of a settings file, and putting that on top of another one. */
import { canonicalJson } from '../core/hash.ts';
import { isEntryList } from '../core/settings.ts';

export type Obj = Record<string, unknown>;

/** One change. In a list whose entries stand on their own (isEntryList), each entry is a change. Any other list is one value. */
export type SettingChange = { path: string[] } & (
  | { type: 'set'; value: unknown; had: boolean }
  | { type: 'unset' }
  | { type: 'add'; entry: unknown }
  /** `emptied`: the list is still there with nothing in it, which for a list of what is allowed isn't the same as no list. */
  | { type: 'drop'; entry: unknown; emptied: boolean }
);

export function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

export function diffSettings(before: Obj, after: Obj, prefix: string[] = []): SettingChange[] {
  const changes: SettingChange[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === '__proto__') continue;
    const path = [...prefix, key];
    const was = Object.hasOwn(before, key) ? before[key] : undefined;
    const is = Object.hasOwn(after, key) ? after[key] : undefined;
    if (isObj(is) && (was === undefined || isObj(was))) {
      if (was === undefined && Object.keys(is).length === 0) changes.push({ path, type: 'set', value: {}, had: false });
      else changes.push(...diffSettings(was ?? {}, is, path));
    } else if (is === undefined && isObj(was)) {
      changes.push(...(Object.keys(was).length === 0 ? [{ path, type: 'unset' as const }] : diffSettings(was, {}, path)));
    } else if (isEntryList(path) && (Array.isArray(is) || is === undefined) && (Array.isArray(was) || was === undefined)) {
      const added = minus(is ?? [], was ?? []);
      const dropped = minus(was ?? [], is ?? []);
      if (is !== undefined && is.length === 0 && was === undefined) changes.push({ path, type: 'set', value: [], had: false });
      for (const entry of added) changes.push({ path, type: 'add', entry });
      for (const entry of dropped) changes.push({ path, type: 'drop', entry, emptied: is !== undefined && is.length === 0 });
      if (is === undefined && was !== undefined && was.length === 0) changes.push({ path, type: 'unset' });
    } else if (is === undefined) changes.push({ path, type: 'unset' });
    else if (was === undefined || canonicalJson(was) !== canonicalJson(is)) changes.push({ path, type: 'set', value: is, had: was !== undefined });
  }
  return changes;
}

/** Entries of `a` that `b` lacks, counting repeats. */
function minus(a: readonly unknown[], b: readonly unknown[]): unknown[] {
  const left = b.map(canonicalJson);
  return a.filter((entry) => {
    const at = left.indexOf(canonicalJson(entry));
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
}

export function valueAt(settings: Obj, path: readonly string[]): unknown {
  let at: unknown = settings;
  for (const key of path) at = isObj(at) && Object.hasOwn(at, key) ? at[key] : undefined;
  return at;
}

/** An empty list was taken out, but the target's has entries by now, from a session in another output folder. They stay. */
const isOthersList = (change: SettingChange, now: unknown): boolean => change.type === 'unset' && isEntryList(change.path) && Array.isArray(now) && now.length > 0;

/** Whether `target` has what a change takes away. True for a change that takes nothing away. */
export function canApply(target: Obj, change: SettingChange): boolean {
  if (change.type === 'set' || change.type === 'add') return true;
  const now = valueAt(target, change.path);
  if (isOthersList(change, now)) return true;
  return change.type === 'unset' ? now !== undefined : Array.isArray(now) && now.some((entry) => canonicalJson(entry) === canonicalJson(change.entry));
}

/**
 * Applies a change to `target`. Returns false for taking away something `target` doesn't have: then it
 * came from elsewhere, and only adding is possible here. Applying a change twice is the same as once.
 */
export function applyChange(target: Obj, change: SettingChange): boolean {
  const key = change.path.at(-1)!;
  const parents: Obj[] = [target];
  for (const name of change.path.slice(0, -1)) {
    const at = parents.at(-1)!;
    if (!Object.hasOwn(at, name) || !isObj(at[name])) {
      if (change.type === 'unset' || change.type === 'drop') return false;
      at[name] = {};
    }
    parents.push(at[name] as Obj);
  }
  const parent = parents.at(-1)!;
  const now = Object.hasOwn(parent, key) ? parent[key] : undefined;
  if (change.type === 'set') parent[key] = change.value;
  else if (change.type === 'add') {
    const list = Array.isArray(now) ? now : [];
    if (!list.some((entry) => canonicalJson(entry) === canonicalJson(change.entry))) parent[key] = [...list, change.entry];
  } else {
    if (change.type === 'unset') {
      if (now === undefined) return false;
      if (isOthersList(change, now)) return true;
      delete parent[key];
    } else {
      const at = Array.isArray(now) ? now.findIndex((entry) => canonicalJson(entry) === canonicalJson(change.entry)) : -1;
      if (at < 0) return false;
      const rest = (now as unknown[]).filter((_, i) => i !== at);
      if (rest.length > 0 || change.emptied) parent[key] = rest;
      else delete parent[key];
    }
    // No empty tables left behind.
    for (let i = parents.length - 1; i > 0 && Object.keys(parents[i]!).length === 0; i--) delete parents[i - 1]![change.path[i - 1]!];
  }
  return true;
}
