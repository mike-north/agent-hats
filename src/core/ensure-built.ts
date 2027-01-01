/**
 * A ready build of one hat in one output folder. Launching needs nothing else from building: this
 * returns the build that is there, and makes one first when it is missing or out of date.
 * `hats build` makes the same build without launching.
 */
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canCompare, hasSettings, keepChanges, looksReset } from '../keep/index.ts';
import type { BuildContributor, BuildJson, HostId } from '../types.ts';
import { readAsBuilt } from './as-built.ts';
import { buildLocked } from './build.ts';
import { DEFAULT_CATALOG, loadCatalog } from './catalog.ts';
import { checkFreshness, readBuildJson } from './freshness.ts';
import { assertIsHat } from './load.ts';
import { HatBusyError, withHatLock } from './lock.ts';

/** Exit code when the hat has no build for the requested host. */
export const EXIT_NO_BUILD = 3;

/** There is no build to start a session on. */
export class MissingBuildError extends Error {
  readonly exitCode = EXIT_NO_BUILD;
}

export interface EnsureBuiltOptions {
  hat: string;
  /** The host about to start on it. A build without that host's settings file is refused. */
  host?: HostId;
  repoDir: string;
  outDir: string;
  /** Other output folders that hold a build of this hat. What sessions changed there is kept too, oldest first, so that it can't replace something newer later. */
  otherOutDirs?: readonly string[];
  /** Harness catalog file. */
  catalog?: string;
  /** 'never' returns the build as it is, if there is one. */
  rebuild?: 'auto' | 'never';
  /** Don't look up git marketplaces. */
  offline?: boolean;
  /** Default: the CLI's defaultContributors(). */
  contributors?: readonly BuildContributor[];
  log: (line: string) => void;
}

export async function ensureBuilt(options: EnsureBuiltOptions): Promise<BuildJson | undefined> {
  const build = await readyBuild(options);
  const hatOut = join(options.outDir, options.hat);
  // Also for a build used because the hat was busy, or couldn't be read or compared.
  if (build && options.host !== undefined && (!(await hasSettings(hatOut, build, [options.host])) || (await looksReset(hatOut, options.host)))) {
    throw new MissingBuildError(`A settings file is missing from the build of hat "${options.hat}" in ${options.outDir}, or was reset, so a session would start without what its layers set. ${options.rebuild === 'never' ? 'Launch it once without --no-rebuild.' : 'It is written again at the next launch that can build the hat.'}`);
  }
  return build;
}

async function readyBuild(options: EnsureBuiltOptions): Promise<BuildJson | undefined> {
  const { outDir, log } = options;
  if (options.rebuild === 'never') return readBuildJson(join(outDir, options.hat));
  try {
    return await withHatLock(options.repoDir, options.hat, () => ensureBuiltLocked(options), 20_000);
  } catch (error) {
    const existing = error instanceof HatBusyError ? await readBuildJson(join(outDir, options.hat)) : undefined;
    if (!existing) throw error;
    log(`hats: ${(error as Error).message}; using the existing build.`);
    return existing;
  }
}

/** Output folders by when a settings file in the hat's build was last written. */
async function oldestFirst(outDirs: readonly string[], hat: string): Promise<string[]> {
  const written = (dir: string, file: string) => stat(join(dir, hat, file)).then((s) => s.mtimeMs, () => 0);
  const dated = await Promise.all(outDirs.map(async (dir) => ({ dir, at: Math.max(await written(dir, '.claude/settings.json'), await written(dir, '.codex/config.toml')) })));
  return dated.sort((a, b) => a.at - b.at).map(({ dir }) => dir);
}

/** Soft findings that change what the person gets, or what happened to something of theirs. */
const SAID: ReadonlySet<string> = new Set(['session-setting-unused', 'your-file-replaced', 'root-set-aside', 'instructions-replaced', 'setting-not-combined', 'setting-incomplete', 'codex-needs-layer-setting', 'edited-file-copied']);

async function ensureBuiltLocked(options: EnsureBuiltOptions): Promise<BuildJson | undefined> {
  const { outDir, log } = options;
  const hatOut = join(outDir, options.hat);
  const catalog = options.catalog ? await loadCatalog(resolve(options.catalog)) : DEFAULT_CATALOG;
  await assertIsHat(options.repoDir, options.hat);
  // Before the freshness check: what is kept goes into the hat, so the hat is then newer than its build.
  const said: string[] = [];
  for (const dir of await oldestFirst([outDir, ...(options.otherOutDirs ?? [])], options.hat)) {
    try {
      const { lines } = await keepChanges({ repoDir: resolve(options.repoDir), hat: options.hat, hatOutDir: join(dir, options.hat), catalog });
      for (const line of lines) log(`hats: ${line}`);
      said.push(...lines);
    } catch (error) {
      if (dir !== outDir) {
        log(`hats: couldn't keep what was changed in ${join(dir, options.hat)}: ${(error as Error).message}`);
        continue;
      }
      log(`hats: couldn't compare this build with what was changed in it (${(error as Error).message}), so it is used as it is, without a rebuild.`);
      return readBuildJson(hatOut);
    }
  }
  let fresh: boolean;
  let isBuilt = false;
  let reasons: string[] = [];
  try {
    const check = await checkFreshness({ repoDir: options.repoDir, hat: options.hat, outDir, catalog, offline: options.offline });
    fresh = check.fresh && (check.recorded === undefined || (await canCompare(hatOut)));
    isBuilt = check.recorded !== undefined;
    reasons = check.reasons ?? [];
    const existing = await readBuildJson(hatOut);
    const asBuilt = await readAsBuilt(hatOut);
    if (existing && (!(await hasSettings(hatOut, existing)) || asBuilt?.reset)) {
      fresh = false;
      reasons = [...reasons, 'a settings file is missing from the build, or was reset'];
    } else if (fresh && asBuilt?.kept) {
      fresh = false;
      reasons = ['what was kept from this build may have been changed or removed since'];
    }
  } catch (error) {
    const existing = await readBuildJson(hatOut);
    if (!existing) throw error;
    log(`hats: couldn't check whether "${options.hat}" is up to date (${(error as Error).message}); using the existing build.`);
    return existing;
  }
  if (fresh) return readBuildJson(hatOut);
  if (isBuilt) {
    log(`hats: "${options.hat}" changed since its last build; rebuilding.`);
    for (const reason of reasons) log(`hats:   ${reason}`);
  } else log(`hats: "${options.hat}" isn't built in ${outDir} yet; building it.`);
  const contributors = options.contributors ?? (await (await import('../contributors.ts')).defaultContributors());
  const result = await buildLocked({ repoDir: options.repoDir, hat: options.hat, outDir, catalog, contributors });
  for (const line of result.kept ?? []) if (!said.includes(line)) log(`hats: ${line}`);
  for (const f of result.build.findings) {
    if (SAID.has(f.code)) log(`hats: ${f.message}`);
    if (f.severity === 'hard') log(`hats: error [${f.code}]${f.host ? ` ${f.host}` : ''}: ${f.message}`);
  }
  return result.build;
}
