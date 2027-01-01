import { join, resolve } from 'node:path';
import { keepChanges, saveUncomparable } from '../keep/index.ts';
import type { BuildResult } from '../types.ts';
import { compile, type CompileOptions } from './compile.ts';
import { listProfiles } from './load.ts';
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
  const profileOutDir = join(resolve(options.outDir), options.profile);
  const kept = await keepChanges({ repoDir: resolve(options.repoDir), profile: options.profile, profileOutDir });
  const result = await compile(options);
  kept.push(...(await saveUncomparable(profileOutDir)));
  const written = await writeBuild(result);
  return kept.length === 0 ? written : { ...written, kept };
}

export async function buildAll(options: BuildOptions): Promise<BuildResult[]> {
  const names = options.profiles?.length ? options.profiles : await listProfiles(options.repoDir);
  const results: BuildResult[] = [];
  for (const profile of names) results.push(await build({ ...options, profile }));
  return results;
}
