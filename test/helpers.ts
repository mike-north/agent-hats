import { cp, lstat, mkdtemp, readdir, readFile, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../src/core/catalog.ts';
import type { HarnessCatalog } from '../src/types.ts';

export const TEST_DIR = dirname(fileURLToPath(import.meta.url));
export const FIXTURE_REPO = join(TEST_DIR, 'fixtures', 'repo');
export const FIXTURE_CATALOG = join(TEST_DIR, 'fixtures', 'catalog.json');
export const GOLDEN_DIR = join(TEST_DIR, 'golden');

export function testCatalog(): Promise<HarnessCatalog> {
  return loadCatalog(FIXTURE_CATALOG);
}

export function tempDir(prefix = 'layers-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/**
 * A copy of the fixture repo in a temp folder, so tests can change it. It sits next to a copy of
 * src/ at the same relative depth, so the fixtures' relative imports of define.ts still resolve.
 */
export async function copyFixtureRepo(): Promise<string> {
  const root = await tempDir('hats-repo-');
  await cp(join(TEST_DIR, '..', 'src'), join(root, 'src'), { recursive: true });
  const repo = join(root, 'test', 'fixtures', 'repo');
  await cp(FIXTURE_REPO, repo, { recursive: true });
  return repo;
}

/** path -> content for every file under dir; symlinks as "-> target". */
export async function readTree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const rel = relative(dir, full).split(sep).join('/');
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) out[rel] = `-> ${await readlink(full)}`;
      else if (stat.isDirectory()) await walk(full);
      else out[rel] = await readFile(full, 'utf8');
    }
  }
  await walk(dir);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}
