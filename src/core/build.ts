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

/** compile() then writeBuild() for one profile. */
export async function build(options: CompileOptions & { dryRun?: boolean }): Promise<BuildResult> {
  const result = await compile(options);
  return options.dryRun ? result : writeBuild(result);
}

export async function buildAll(options: BuildOptions): Promise<BuildResult[]> {
  const names = options.profiles?.length ? options.profiles : await listProfiles(options.repoDir);
  const results: BuildResult[] = [];
  for (const profile of names) results.push(await build({ ...options, profile }));
  return results;
}
