import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { BuildJson, BuildResult, FileChange, Finding, HostId } from '../types.ts';
import { AS_BUILT, type AsBuilt, comparedPaths, readAsBuilt } from './as-built.ts';
import { sha256 } from './hash.ts';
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

/** Where writeBuild puts files of yours that were in the way of a build, under out/<profile>/. */
export const REPLACED_DIR = 'replaced';

/**
 * What stands where `abs` has to be written, if anything: `abs` itself, or a parent below `rootAbs` that
 * isn't a plain folder. A linked parent counts, because writing through it would change files elsewhere.
 */
async function inTheWay(rootAbs: string, abs: string): Promise<string | undefined> {
  let at = rootAbs;
  for (const part of relative(rootAbs, abs).split(sep)) {
    at = join(at, part);
    const info = await lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (info === undefined) return undefined;
    if (at === abs || !info.isDirectory()) return at;
  }
  return undefined;
}

/** `base`, or `base.2` and so on when something is there already. Relative to `out`. */
export async function freePath(out: string, base: string): Promise<string> {
  let to = base;
  for (let n = 2; (await lstat(join(out, to)).catch(() => undefined)) !== undefined; n++) to = `${base}.${n}`;
  return to;
}

/** Moves `abs` to out/<profile>/replaced/, never over an earlier one. Returns the new path, relative to `out`. */
async function setAside(out: string, abs: string): Promise<string> {
  const to = await freePath(out, join(REPLACED_DIR, relative(out, abs)));
  await mkdir(dirname(join(out, to)), { recursive: true });
  await rename(abs, join(out, to));
  return to.split(sep).join('/');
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
 * - A skipped host: its root folder goes, because a missing folder means "no build for that harness".
 *   What the compiler wrote is removed and links at the top are unlinked, never followed. Anything
 *   left, such as files of yours, moves to out/<profile>/replaced/ with a soft `root-set-aside` finding.
 * - Changes apply in order. A `remove` deletes a file or a whole folder (an absent path is a no-op),
 *   so a contributor can clear a folder it owns before writing into it.
 * - Something of yours at a path the build needs is moved to out/<profile>/replaced/, with a soft
 *   `your-file-replaced` finding. Only what the last build wrote is overwritten in place.
 * - build.json is written last, so a reader never sees a record newer than the files.
 *
 * Returns the result with `changes` set to everything applied, removals included.
 */
export async function writeBuild(result: BuildResult): Promise<BuildResult> {
  const out = result.outDir;
  await mkdir(out, { recursive: true });
  const previous = await readPreviousBuild(out);
  // Gone while files change: with half of them written, the next comparison would take ours for yours.
  const asBuilt = await readAsBuilt(out);
  await rm(join(out, AS_BUILT), { force: true });
  const before = (host: HostId): readonly string[] => {
    const kept = Object.keys(asBuilt?.files ?? {}).filter((path) => path.startsWith(`${HOST_ROOT_DIR[host]}/`));
    return [...new Set([...previousFiles(previous, host), ...kept])];
  };
  const applied: FileChange[] = [];
  const findings: Finding[] = [];
  const compared = new Set(HOST_IDS.flatMap(comparedPaths));
  // src/keep/ has taken what it could from the root just before this. What changed in the moment since, or
  // can't be compared (broken, or from a build that recorded nothing), is copied before it is overwritten.
  const copyIfEdited = async (path: string, next?: string | Uint8Array): Promise<void> => {
    const now = await readFile(join(out, ...path.split('/'))).catch(() => undefined);
    if (now === undefined) return;
    const hash = sha256(now);
    const expected = asBuilt?.files[path];
    const unknown = asBuilt === undefined && previous !== undefined && compared.has(path);
    if (!(unknown || (expected !== undefined && expected !== hash)) || (next !== undefined && sha256(next) === hash)) return;
    const to = await freePath(out, join(REPLACED_DIR, ...path.split('/')));
    await atomicWrite(join(out, to), now, 0o600);
    const host = HOST_IDS.find((id) => path.startsWith(`${HOST_ROOT_DIR[id]}/`));
    findings.push({ severity: 'soft', code: 'edited-file-copied', message: `${path} was edited and couldn't be compared with the last build, so your version was copied to ${join(out, to)}`, ...(host === undefined ? {} : { host }), path });
  };

  for (const host of HOST_IDS) {
    const status = result.build.hosts[host];
    const rootAbs = join(out, HOST_ROOT_DIR[host]);
    const built = status.status === 'built';
    const now = new Set(built ? status.files : []);
    for (const old of before(host)) {
      if (now.has(old) || !old.startsWith(`${HOST_ROOT_DIR[host]}/`)) continue;
      const abs = join(out, ...old.split('/'));
      const found = await inTheWay(rootAbs, abs);
      if (found !== undefined && found !== abs) continue; // A parent became a link, so this isn't ours any more.
      await copyIfEdited(old);
      await rm(abs, { force: true });
      await pruneEmptyDirs(dirname(abs), rootAbs);
      applied.push({ type: 'remove', path: old });
    }
    if (built) {
      await mkdir(rootAbs, { recursive: true });
      continue;
    }
    const left = await readdir(rootAbs, { withFileTypes: true }).catch(() => []);
    for (const entry of left) if (entry.isSymbolicLink()) await unlink(join(rootAbs, entry.name));
    if (left.some((entry) => !entry.isSymbolicLink())) {
      const to = await setAside(out, rootAbs);
      findings.push({ severity: 'soft', code: 'root-set-aside', message: `${HOST_ROOT_DIR[host]} is no longer built; the files in it that no build wrote were moved to ${to}`, host, path: HOST_ROOT_DIR[host] });
    } else await rm(rootAbs, { recursive: true, force: true });
  }

  const ours = new Set(HOST_IDS.flatMap(before));
  for (const change of result.changes) {
    const abs = join(out, ...change.path.split('/'));
    const host = HOST_IDS.find((id) => change.path.startsWith(`${HOST_ROOT_DIR[id]}/`));
    if (change.type === 'write' && host !== undefined) {
      const found = await inTheWay(join(out, HOST_ROOT_DIR[host]), abs);
      if (found !== undefined && !(found === abs && ours.has(change.path))) {
        const from = relative(out, found).split(sep).join('/');
        const to = await setAside(out, found);
        findings.push({ severity: 'soft', code: 'your-file-replaced', message: `${from} wasn't written by a build and was in the way of one, so it was moved to ${to}`, host, path: from });
      }
      if (found === abs && ours.has(change.path)) await copyIfEdited(change.path, change.content);
      ours.add(change.path);
    }
    if (change.type === 'write') await atomicWrite(abs, change.content, change.mode);
    else await rm(abs, { recursive: true, force: true }); // folders too; absent is a no-op; links are unlinked, not followed
    applied.push(change);
  }

  const build = findings.length === 0 ? result.build : { ...result.build, findings: [...result.build.findings, ...findings] };
  await atomicWrite(join(out, BUILD_JSON), renderBuildJson(build), 0o600); // It lists permission rules, which can hold a secret.
  await atomicWrite(join(out, AS_BUILT), `${JSON.stringify(asBuiltNow(applied, asBuilt), null, 2)}\n`, 0o600);
  applied.push({ type: 'write', path: BUILD_JSON, content: renderBuildJson(build) });
  return { ...result, build, changes: applied };
}

function asBuiltNow(applied: readonly FileChange[], last: AsBuilt | undefined): AsBuilt {
  const compared = new Set(HOST_IDS.flatMap(comparedPaths));
  const files: Record<string, string> = {};
  const text: Record<string, string> = {};
  for (const change of applied) {
    if (change.type !== 'write' || change.path === BUILD_JSON) continue;
    files[change.path] = sha256(change.content);
    if (compared.has(change.path)) text[change.path] = typeof change.content === 'string' ? change.content : new TextDecoder().decode(change.content);
  }
  return { schema: 1, files, text, ...(last?.mcpServers === undefined ? {} : { mcpServers: last.mcpServers }) };
}

function previousFiles(previous: BuildJson | undefined, host: HostId): readonly string[] {
  const status = previous?.hosts?.[host];
  return status && status.status === 'built' && Array.isArray(status.files) ? status.files : [];
}

export function renderBuildJson(build: BuildJson): string {
  return `${JSON.stringify(build, null, 2)}\n`;
}

