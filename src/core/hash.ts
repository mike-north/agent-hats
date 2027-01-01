import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const SKIP = new Set(['node_modules', '.git', '.DS_Store']);

/** The record src/keep/ keeps in a profile's folder. It describes the profile and isn't an input of a build. */
export const CHANGES_FILE = 'changes.local.json';
/** A file another process is about to rename into place. */
const TEMPORARY = /\.tmp-\d+-[a-z0-9]+$/;
const NOT_INPUTS = new Set([CHANGES_FILE, '.gitignore']);

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** JSON with object keys sorted, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** Every regular file under dir, relative POSIX paths, sorted. Skips node_modules, .git, and a top-level out, .gitignore or record of changes. */
export async function listFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      // Deeper down, out/ is content: a plugin may ship its build there.
      if (SKIP.has(entry.name) || TEMPORARY.test(entry.name) || (current === dir && (entry.name === 'out' || NOT_INPUTS.has(entry.name)))) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.push(relative(dir, full).split(sep).join('/'));
    }
  }
  await walk(dir);
  return found.sort();
}

/** sha256 over a folder: for each file in sorted order, its path, a NUL, its length, a NUL, its bytes, and a mark when it is executable. */
export async function hashDir(dir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of await listFiles(dir)) {
    const bytes = await readFile(join(dir, file));
    hash.update(file).update('\0').update(String(bytes.length)).update('\0').update(bytes);
    if (((await stat(join(dir, file))).mode & 0o111) !== 0) hash.update('\0x');
  }
  return hash.digest('hex');
}

/** sha256 over parts joined with NUL. */
export function hashParts(parts: readonly string[]): string {
  return sha256(parts.join('\0'));
}
