import { join, resolve } from 'node:path';
import { keepChanges } from '../keep/index.ts';
import type { BuildResult } from '../types.ts';
import { compile, type CompileOptions } from './compile.ts';
import { listProfiles } from './load.ts';
import { withProfileLock } from './lock.ts';
import { writeBuild } from './write.ts';

export interface BuildOptions extends Omit<CompileOptions, 'profile'> {
  /** Profiles to build; all profiles in the repo when omitted or empty. */
  profiles?: readonly string[];
  /** Compute without writing. */
  dryRun?: boolean;
}

/** Keeps what was changed in the roots since the last build (src/keep/), then compile() and writeBuild() for one profile. */
export async function build(options: CompileOptions & { dryRun?: boolean }): Promise<BuildResult> {
  if (options.dryRun) return compile(options);
  return withProfileLock(options.repoDir, options.profile, () => buildLocked(options));
}

/** build() for a caller that holds the profile's lock. */
export async function buildLocked(options: CompileOptions): Promise<BuildResult> {
  const profileOutDir = join(resolve(options.outDir), options.profile);
  const keep = () => keepChanges({ repoDir: resolve(options.repoDir), profile: options.profile, profileOutDir, ...(options.catalog === undefined ? {} : { catalog: options.catalog }) });
  const kept = (await keep()).lines;
  let result = await compile(options);
  // A session may still be open and save something while this compiles.
  for (let i = 0; i < 3; i++) {
    const more = await keep();
    kept.push(...more.lines.filter((line) => !kept.includes(line)));
    if (!more.landed) break;
    result = await compile(options);
  }
  const written = await writeBuild(result);
  return kept.length === 0 ? written : { ...written, kept };
}

export async function buildAll(options: BuildOptions): Promise<BuildResult[]> {
  const names = options.profiles?.length ? options.profiles : await listProfiles(options.repoDir);
  const results: BuildResult[] = [];
  for (const profile of names) results.push(await build({ ...options, profile }));
  return results;
}
