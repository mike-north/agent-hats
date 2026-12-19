import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BuildJson, BuildResult, FileChange, HostId } from '../types.ts';
import { BUILD_JSON, HOST_IDS, HOST_ROOT_DIR } from '../types.ts';

async function readPreviousBuild(profileOutDir: string): Promise<BuildJson | undefined> {
  try {
    return JSON.parse(await readFile(join(profileOutDir, BUILD_JSON), 'utf8')) as BuildJson;
  } catch {
    return undefined;
  }
}

async function atomicWrite(file: string, content: string | Uint8Array, mode?: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, content, mode === undefined ? undefined : { mode });
  await rename(tmp, file);
}

/** Removes now-empty parent folders of a removed file, up to (not including) stopAt. */
async function pruneEmptyDirs(start: string, stopAt: string): Promise<void> {
  let dir = start;
  while (dir.startsWith(stopAt) && dir !== stopAt) {
    try {
      if ((await readdir(dir)).length > 0) return;
      await rmdir(dir);
    } catch {
      return;
    }
    dir = dirname(dir);
  }
}

/**
 * Applies a compile result to out/<profile>/.
 *
 * - A built host: files the compiler wrote last time and no longer produces are removed; new files
 *   are written atomically. Anything else in the root (the launcher's bookkeeping links, the synced
 *   .claude.json, state the host writes) is left alone.
 * - A skipped host: its root folder is removed, because a missing folder means "no build for that
 *   harness". Symlinks inside are unlinked, never followed.
 * - Changes apply in order. A `remove` deletes a file or a whole folder (an absent path is a no-op),
 *   so a contributor can clear a folder it owns before writing into it.
 * - build.json is written last, so a reader never sees a record newer than the files.
 *
 * Returns the result with `changes` set to everything applied, removals included.
 */
export async function writeBuild(result: BuildResult): Promise<BuildResult> {
  const out = result.outDir;
  await mkdir(out, { recursive: true });
  const previous = await readPreviousBuild(out);
  const applied: FileChange[] = [];

  for (const host of HOST_IDS) {
    const status = result.build.hosts[host];
    const rootAbs = join(out, HOST_ROOT_DIR[host]);
    if (status.status === 'skipped') {
      await rm(rootAbs, { recursive: true, force: true });
      continue;
    }
    const now = new Set(status.files);
    for (const old of previousFiles(previous, host)) {
      if (now.has(old) || !old.startsWith(`${HOST_ROOT_DIR[host]}/`)) continue;
      const abs = join(out, ...old.split('/'));
      await rm(abs, { force: true });
      await pruneEmptyDirs(dirname(abs), rootAbs);
      applied.push({ type: 'remove', path: old });
    }
    await mkdir(rootAbs, { recursive: true });
  }

  for (const change of result.changes) {
    const abs = join(out, ...change.path.split('/'));
    if (change.type === 'write') await atomicWrite(abs, change.content, change.mode);
    else await rm(abs, { recursive: true, force: true }); // folders too; absent is a no-op; links are unlinked, not followed
    applied.push(change);
  }

  await atomicWrite(join(out, BUILD_JSON), renderBuildJson(result.build));
  applied.push({ type: 'write', path: BUILD_JSON, content: renderBuildJson(result.build) });
  return { ...result, changes: applied };
}

function previousFiles(previous: BuildJson | undefined, host: HostId): readonly string[] {
  const status = previous?.hosts?.[host];
  return status && status.status === 'built' && Array.isArray(status.files) ? status.files : [];
}

export function renderBuildJson(build: BuildJson): string {
  return `${JSON.stringify(build, null, 2)}\n`;
}

