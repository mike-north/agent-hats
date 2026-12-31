/**
 * Codex trust carry-over and write-back (crawl design, section 5).
 *
 * Codex keeps per-folder trust as `[projects."<path>"] trust_level = "trusted" | "untrusted"` in
 * `$CODEX_HOME/config.toml` (config reference, Dec 2026). At launch we copy the real home's
 * entries into the compiled config.toml; at exit we copy trust grants made inside the profile
 * back to the real file, `trust_level` only.
 *
 * The real config.toml is the user's own file, with comments and layout they care about, so we
 * never re-serialize it. Edits are line-level, and every edit is checked by parsing the result and
 * comparing it with the intended data. An edit we can't make that way is refused, not forced.
 */
import { parse } from 'smol-toml';
import { atomicWriteFollowingLinks, readTextIfExists } from './fsutil.ts';

export type TrustLevel = 'trusted' | 'untrusted';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Parses config.toml text. The error names the file only: the parser's own message quotes lines, which can hold a secret. */
export function parseCodexConfig(text: string | undefined, file = 'config.toml'): Json {
  if (!text?.trim()) return {};
  try {
    return parse(text) as Json;
  } catch {
    throw new Error(`${file} is not valid TOML`);
  }
}

/** path -> trust_level, from config.toml text. Entries without a valid trust_level are ignored. */
export function readTrust(text: string | undefined, file?: string): Map<string, TrustLevel> {
  const out = new Map<string, TrustLevel>();
  const data = parseCodexConfig(text, file);
  if (!isObject(data.projects)) return out;
  for (const [path, entry] of Object.entries(data.projects)) {
    if (!isObject(entry)) continue;
    const level = entry.trust_level;
    if (level === 'trusted' || level === 'untrusted') out.set(path, level);
  }
  return out;
}

async function readTrustFile(file: string): Promise<Map<string, TrustLevel>> {
  return readTrust(await readTextIfExists(file), file);
}

function tomlBasicString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

const HEADER = /^\s*\[\s*projects\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const TRUST_LINE = /^\s*trust_level\s*=/;

function decodeKey(raw: string): string | undefined {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  try {
    return JSON.parse(raw) as string;
  } catch {
    return undefined;
  }
}

function stripDates(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

export class TrustEditError extends Error {}

/**
 * Sets `projects."<path>".trust_level` in TOML text with a line-level edit. Throws TrustEditError
 * when the result wouldn't parse to exactly the intended data (for example when the file declares
 * projects some other way, such as an inline table).
 */
export function setTrustInText(text: string, path: string, level: TrustLevel): string {
  const before = parseCodexConfig(text);
  const lines = text.split('\n');
  let headerAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const match = HEADER.exec(lines[i] ?? '');
    if (match && match[1] && decodeKey(match[1]) === path) {
      headerAt = i;
      break;
    }
  }
  const line = `trust_level = ${tomlBasicString(level)}`;
  let next: string;
  if (headerAt >= 0) {
    let replaced = false;
    for (let i = headerAt + 1; i < lines.length && !ANY_HEADER.test(lines[i] ?? ''); i++) {
      if (TRUST_LINE.test(lines[i] ?? '')) {
        lines[i] = line;
        replaced = true;
        break;
      }
    }
    if (!replaced) lines.splice(headerAt + 1, 0, line);
    next = lines.join('\n');
  } else {
    const base = text.length && !text.endsWith('\n') ? `${text}\n` : text;
    next = `${base}${base.trim() ? '\n' : ''}[projects.${tomlBasicString(path)}]\n${line}\n`;
  }

  const expected = structuredClone(stripDates(before)) as Json;
  const projects = (isObject(expected.projects) ? expected.projects : (expected.projects = {})) as Json;
  const entry = (isObject(projects[path]) ? projects[path] : (projects[path] = {})) as Json;
  entry.trust_level = level;
  let after: unknown;
  try {
    after = stripDates(parse(next));
  } catch {
    throw new TrustEditError(`editing trust for ${path} would break the file`);
  }
  if (JSON.stringify(sortKeys(after)) !== JSON.stringify(sortKeys(expected))) {
    throw new TrustEditError(`couldn't edit trust for ${path} without changing anything else in the file`);
  }
  return next;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
}

export interface CodexTrustResult {
  /** Folders whose entry was written. */
  changed: string[];
  /** Folders we couldn't edit, with the reason. Nothing was written for them. */
  refused: { path: string; reason: string }[];
}

async function applyEntries(file: string, entries: readonly [string, TrustLevel][]): Promise<CodexTrustResult> {
  const result: CodexTrustResult = { changed: [], refused: [] };
  if (!entries.length) return result;
  let text = (await readTextIfExists(file)) ?? '';
  for (const [path, level] of entries) {
    try {
      text = setTrustInText(text, path, level);
      result.changed.push(path);
    } catch (error) {
      if (!(error instanceof TrustEditError)) throw error;
      result.refused.push({ path, reason: error.message });
    }
  }
  if (result.changed.length) await atomicWriteFollowingLinks(file, text);
  return result;
}

/**
 * At launch: copy the real home's trust entries into the profile's config.toml. A real entry
 * fills a folder the profile has no entry for, and a real "trusted" lifts a profile "untrusted".
 * A profile's own "trusted" is never lowered.
 */
export async function carryCodexTrustIn(options: { realConfig: string; profileConfig: string }): Promise<CodexTrustResult> {
  const real = await readTrustFile(options.realConfig);
  const profile = await readTrustFile(options.profileConfig);
  const todo: [string, TrustLevel][] = [];
  for (const [path, level] of [...real].sort(([a], [b]) => a.localeCompare(b))) {
    const mine = profile.get(path);
    if (mine === undefined || (mine === 'untrusted' && level === 'trusted')) todo.push([path, level]);
  }
  return applyEntries(options.profileConfig, todo);
}

/** At exit: copy "trusted" entries made inside the profile back to the real config.toml. `before`: folders trusted when the session started. */
export async function writeBackCodexTrust(options: { realConfig: string; profileConfig: string; before?: ReadonlySet<string> }): Promise<CodexTrustResult> {
  const profile = await readTrustFile(options.profileConfig);
  const real = await readTrustFile(options.realConfig);
  const todo: [string, TrustLevel][] = [];
  for (const [path, level] of [...profile].sort(([a], [b]) => a.localeCompare(b))) {
    if (level === 'trusted' && real.get(path) !== 'trusted' && !options.before?.has(path)) todo.push([path, 'trusted']);
  }
  return applyEntries(options.realConfig, todo);
}
