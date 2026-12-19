import { chmod, lstat, mkdir, readFile, readlink, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/** Reads a file as text, or undefined when it doesn't exist. */
export async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Writes `content` to `file` atomically (temp file + rename in the same folder).
 *
 * When `file` is a symlink, the write goes to the link's target, so a dotfiles-managed
 * ~/.claude.json stays a link. The target's mode is kept; a new file gets `mode` (default 0600,
 * because both hosts' config files can hold account details).
 */
export async function atomicWriteFollowingLinks(file: string, content: string, mode = 0o600): Promise<void> {
  const target = await resolveWriteTarget(file);
  let keepMode = mode;
  try {
    keepMode = (await stat(target)).mode & 0o7777;
  } catch {
    // new file
  }
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, content, { mode: keepMode });
  await chmod(tmp, keepMode);
  await rename(tmp, target);
}

/**
 * Where a write to `file` should land: the file itself, or, for a symlink (even one whose target
 * doesn't exist yet), the end of the link chain, so the link survives the write.
 */
export async function resolveWriteTarget(file: string, depth = 0): Promise<string> {
  if (depth > 20) throw new Error(`too many symlinks at ${file}`);
  try {
    return await realpath(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return resolveWriteTarget(resolve(dirname(file), await readlink(file)), depth + 1);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return file;
}
