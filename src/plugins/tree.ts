/**
 * Reading a plugin folder into memory, safely.
 *
 * A plugin's files become `FileChange` writes under a compiled root, so the tree is read once and
 * checked: no link may point outside the plugin, and nothing that is not a regular file or folder is
 * copied. Executable bits are kept, because hook scripts are run directly.
 */

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** One file of a plugin, path relative to the plugin root (POSIX). */
export interface TreeFile {
  path: string;
  content: Uint8Array;
  /** Set only for files with an executable bit, so the writer can keep it. */
  mode?: number;
}

/** A plugin tree as files, sorted by path. */
export type Tree = TreeFile[];

/** Folders never copied into an installed plugin. */
const SKIP_DIRS = new Set(['.git', 'node_modules']);

export class TreeError extends Error {
  readonly path: string;
  constructor(message: string, path: string) {
    super(message);
    this.name = 'TreeError';
    this.path = path;
  }
}

/** True when `child` is `parent` or inside it. Both must be absolute and normalised. */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..' && !/^[a-zA-Z]:/.test(rel));
}

/**
 * Reads every regular file under `root`. A link is followed only when it resolves inside `root`
 * (as Codex and Claude require of plugin content); any other link, and any special file, is a
 * `TreeError`. `.git` and `node_modules` are skipped.
 */
export async function readTree(root: string, options: { skip?: (rel: string) => boolean; onSkipDir?: (rel: string) => void } = {}): Promise<Tree> {
  const realRoot = await realpath(root);
  const files: Tree = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (options.skip?.(rel)) continue;
      let info = await lstat(full);
      if (info.isSymbolicLink()) {
        const target = await realpath(full).catch(() => undefined);
        if (target === undefined || !isInside(realRoot, target)) {
          throw new TreeError(`${rel} is a link that leads outside the plugin`, rel);
        }
        info = await stat(full);
      }
      if (info.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          options.onSkipDir?.(rel);
          continue;
        }
        await walk(full);
      } else if (info.isFile()) {
        const content = new Uint8Array(await readFile(full));
        const file: TreeFile = { path: rel, content };
        if ((info.mode & 0o111) !== 0) file.mode = info.mode & 0o777;
        files.push(file);
      } else {
        throw new TreeError(`${rel} is not a regular file or folder`, rel);
      }
    }
  }
  await walk(root);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/** Looks up one file of a tree. */
export function treeGet(tree: Tree, path: string): TreeFile | undefined {
  return tree.find((file) => file.path === path);
}

export function treeText(tree: Tree, path: string): string | undefined {
  const file = treeGet(tree, path);
  return file === undefined ? undefined : new TextDecoder().decode(file.content);
}
