import { join, resolve } from 'node:path';
import { keepAllCopies, keepChanges } from '../keep/index.ts';
import type { BuildResult } from '../types.ts';
import { compile, type CompileOptions } from './compile.ts';
import { DEFAULT_CATALOG } from './catalog.ts';
import { listHats, resolveHat } from './load.ts';
import { withHatLock } from './lock.ts';
import { writeBuild } from './write.ts';

export interface BuildOptions extends Omit<CompileOptions, 'hat'> {
  /** Hats to build; all hats in the repo when omitted or empty. */
  hats?: readonly string[];
  /** Compute without writing. */
  dryRun?: boolean;
}

/** Keeps what was changed in the roots since the last build (src/keep/), then compile() and writeBuild() for one hat. */
export async function build(options: CompileOptions & { dryRun?: boolean }): Promise<BuildResult> {
  if (options.dryRun) return compile(options);
  return withHatLock(options.repoDir, options.hat, async () => {
    const { lines, failed } = await keepAllCopies({ repoDir: resolve(options.repoDir), hat: options.hat, hatOutDir: join(resolve(options.outDir), options.hat), ...(options.catalog === undefined ? {} : { catalog: options.catalog }) });
    if (failed) throw failed;
    const result = await buildLocked(options);
    const kept = [...lines, ...(result.kept ?? []).filter((line) => !lines.includes(line))];
    return kept.length === 0 ? result : { ...result, kept };
  });
}

/** build() for a caller that holds the hat's lock. */
export async function buildLocked(options: CompileOptions): Promise<BuildResult> {
  const hatOutDir = join(resolve(options.outDir), options.hat);
  const keep = () => keepChanges({ repoDir: resolve(options.repoDir), hat: options.hat, hatOutDir, ...(options.catalog === undefined ? {} : { catalog: options.catalog }) });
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

/** A hat after the hats it builds on, so that what was changed in their roots is kept before it is built. */
async function lowerFirst(names: readonly string[], options: BuildOptions): Promise<string[]> {
  const order = new Set<string>();
  for (const name of names) {
    // One that can't be resolved says why when it is built.
    const layers = await resolveHat({ repoDir: options.repoDir, hat: name, catalog: options.catalog ?? DEFAULT_CATALOG }).then(({ hat }) => hat.layers.map((l) => l.name), () => []);
    for (const hat of [...layers, name]) if (names.includes(hat)) order.add(hat);
  }
  return [...order];
}

export async function buildAll(options: BuildOptions): Promise<BuildResult[]> {
  const names = options.hats?.length ? options.hats : await listHats(options.repoDir);
  const results: BuildResult[] = [];
  for (const hat of await lowerFirst(names, options)) results.push(await build({ ...options, hat }));
  return results;
}
