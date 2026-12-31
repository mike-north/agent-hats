import { cp, lstat, mkdir, readdir, readlink, rename, rmdir, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/** One symlink the launcher keeps inside a compiled root. */
export interface LinkSpec {
  /** Path inside the root, POSIX separators (e.g. "projects", "history.jsonl"). */
  name: string;
  /** Absolute path the link points at. */
  target: string;
  kind: 'file' | 'dir';
  /** Why the link exists, for messages. */
  purpose: 'bookkeeping' | 'login';
}

export type LinkOutcome =
  | { name: string; action: 'ok' | 'linked' }
  /** The link pointed somewhere else. */
  | { name: string; action: 'relinked'; from: string }
  /** A real file or folder sat where the link goes and the target didn't exist: moved into place. `kept`: the original, when a folder had to be copied. */
  | { name: string; action: 'adopted'; kept?: string }
  /** At exit: the host replaced the link with a file during the session; its copy is newest. */
  | { name: string; action: 'healed'; backup: string | undefined }
  /** A real file or folder and an existing target: the root's copy was set aside, nothing deleted. */
  | { name: string; action: 'set-aside'; aside: string };

async function lstatOrUndefined(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

/**
 * Makes `root/spec.name` a symlink to `spec.target`, never deleting anyone's data.
 *
 * `phase: 'launch'` (before a session): a real file in the link's place is adopted when the target
 * is missing, and otherwise set aside next to itself.
 * `phase: 'exit'` (after a session): a real file in the link's place means the host replaced the
 * link during this session (an atomic rename does that), so that file is the newest copy: it is
 * moved over the target (whose old copy is kept as a backup) and the link is restored. A real
 * folder is never assumed newer; it is set aside.
 */
export async function ensureLink(root: string, spec: LinkSpec, phase: 'launch' | 'exit', now = new Date()): Promise<LinkOutcome> {
  const at = join(root, ...spec.name.split('/'));
  const target = resolve(spec.target);
  await mkdir(dirname(at), { recursive: true });
  await mkdir(spec.kind === 'dir' ? target : dirname(target), { recursive: true });

  const current = await lstatOrUndefined(at);
  if (!current) {
    await symlink(target, at, spec.kind === 'dir' ? 'dir' : 'file');
    return { name: spec.name, action: 'linked' };
  }
  if (current.isSymbolicLink()) {
    const points = resolve(dirname(at), await readlink(at));
    // At exit, a link to somewhere else belongs to a launch that has since chosen another home.
    if (points === target || phase === 'exit') return { name: spec.name, action: 'ok' };
    await unlink(at);
    await symlink(target, at, spec.kind === 'dir' ? 'dir' : 'file');
    return { name: spec.name, action: 'relinked', from: points };
  }

  const targetExists = spec.kind === 'dir' ? (await readdirSafe(target)).length > 0 : await exists(target);
  if (!targetExists) {
    if (spec.kind === 'dir' && (await exists(target))) await rmdirEmpty(target);
    const kept = await move(at, target, now);
    await symlink(target, at, spec.kind === 'dir' ? 'dir' : 'file');
    return { name: spec.name, action: 'adopted', ...(kept ? { kept } : {}) };
  }
  if (phase === 'exit' && spec.kind === 'file' && current.isFile()) {
    const backup = `${target}.agent-hats-backup-${stamp(now)}`;
    await rename(target, backup);
    await move(at, target, now);
    await symlink(target, at, 'file');
    return { name: spec.name, action: 'healed', backup };
  }
  const aside = `${at}.agent-hats-set-aside-${stamp(now)}`;
  await rename(at, aside);
  await symlink(target, at, spec.kind === 'dir' ? 'dir' : 'file');
  return { name: spec.name, action: 'set-aside', aside };
}

/** Renames, or copies when the target is on another file system. A copied folder's original is set aside; returns where. */
async function move(from: string, to: string, now: Date): Promise<string | undefined> {
  try {
    await rename(from, to);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  // Under another name first: an interrupted copy must not look complete.
  const partial = `${to}.agent-hats-copying-${stamp(now)}`;
  await cp(from, partial, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  await rename(partial, to);
  if ((await lstat(from)).isFile()) {
    await unlink(from);
    return undefined;
  }
  const aside = `${from}.agent-hats-set-aside-${stamp(now)}`;
  await rename(from, aside);
  return aside;
}

async function readdirSafe(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function rmdirEmpty(dir: string): Promise<void> {
  await rmdir(dir);
}

export async function ensureLinks(root: string, specs: readonly LinkSpec[], phase: 'launch' | 'exit'): Promise<LinkOutcome[]> {
  const out: LinkOutcome[] = [];
  for (const spec of specs) out.push(await ensureLink(root, spec, phase));
  return out;
}

/** One line per outcome worth telling a person about. */
export function describeLinkOutcomes(outcomes: readonly LinkOutcome[]): string[] {
  const lines: string[] = [];
  for (const o of outcomes) {
    if (o.action === 'adopted') lines.push(`moved ${o.name} out of the profile root into its shared location and linked it${o.kept ? ` (the original stays at ${o.kept})` : ''}`);
    if (o.action === 'healed') lines.push(`the host replaced the ${o.name} link during the session; kept its new copy${o.backup ? ` (previous copy: ${o.backup})` : ''}`);
    if (o.action === 'set-aside') lines.push(`${o.name} in the profile root was set aside as ${o.aside}; the link to the shared copy is back`);
  }
  return lines;
}
