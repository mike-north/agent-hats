import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { BuildJson, ExternalSource, HarnessCatalog } from '../types.ts';
import { BUILD_JSON } from '../types.ts';
import { DEFAULT_CATALOG } from './catalog.ts';
import { resolveHat } from './load.ts';

/** Runs git with args (and an optional cwd) and returns stdout. Injectable for tests. */
export type GitRunner = (args: readonly string[], cwd?: string) => Promise<string>;

const execFileAsync = promisify(execFile);

export const defaultGit: GitRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', [...args], {
    ...(cwd === undefined ? {} : { cwd }),
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
};

export interface MarketplaceCheck {
  name: string;
  recorded: string | undefined;
  current?: string;
  /** moved: the ref now points elsewhere. unverified: couldn't look (offline, no access, no commit recorded). */
  status: 'same' | 'moved' | 'unverified';
  detail: string;
}

export interface Freshness {
  /**
   * True when the inputs hash matches and no marketplace was seen to move. A marketplace that
   * couldn't be checked doesn't make the build stale; it is listed in `marketplaces` as unverified.
   */
  fresh: boolean;
  /** The inputs hash a build made now would record. */
  current: string;
  /** The inputs hash in out/<hat>/build.json, if any. */
  recorded: string | undefined;
  marketplaces: MarketplaceCheck[];
  /** One line per reason the build is stale, for the launcher's message. */
  reasons: string[];
}

const SHA = /^[0-9a-f]{40}$/;

/** Current commit of a recorded marketplace, or the reason it can't be read. */
async function currentCommit(source: ExternalSource, repoDir: string, git: GitRunner): Promise<{ commit?: string; error?: string }> {
  try {
    if (source.kind === 'git-marketplace') {
      const ref = source.ref ?? 'HEAD';
      if (SHA.test(ref)) return { commit: ref };
      const out = await git(['ls-remote', source.url, ref]);
      const lines = out
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => l.split(/\s+/));
      // Exact ref, then branch, then peeled tag (the commit an annotated tag points at), then tag.
      const pick =
        lines.find(([, name]) => name === ref) ??
        lines.find(([, name]) => name === `refs/heads/${ref}`) ??
        lines.find(([, name]) => name === `refs/tags/${ref}^{}`) ??
        lines.find(([, name]) => name === `refs/tags/${ref}`) ??
        lines[0];
      if (!pick?.[0]) return { error: `ref ${ref} not found at ${source.url}` };
      return { commit: pick[0] };
    }
    const dir = isAbsolute(source.path) ? source.path : resolve(repoDir, source.path);
    return { commit: (await git(['rev-parse', 'HEAD'], dir)).trim() };
  } catch (error) {
    return { error: (error as Error).message.split('\n')[0] ?? 'git failed' };
  }
}

/** Compares each marketplace recorded in build.json with where it points now. */
export async function checkMarketplaces(
  build: BuildJson,
  repoDir: string,
  options: { git?: GitRunner; offline?: boolean } = {},
): Promise<MarketplaceCheck[]> {
  const git = options.git ?? defaultGit;
  const checks: MarketplaceCheck[] = [];
  for (const source of Object.values(build.inputs.marketplaces ?? {})) {
    const recorded = source.commit;
    if (recorded === undefined) {
      checks.push({ name: source.name, recorded, status: 'unverified', detail: `${source.name}: no commit was recorded (not a git checkout).` });
      continue;
    }
    if (options.offline) {
      checks.push({ name: source.name, recorded, status: 'unverified', detail: `${source.name}: not checked (offline).` });
      continue;
    }
    const now = await currentCommit(source, repoDir, git);
    if (now.commit === undefined) {
      checks.push({ name: source.name, recorded, status: 'unverified', detail: `${source.name}: couldn't check (${now.error}).` });
    } else if (now.commit === recorded) {
      checks.push({ name: source.name, recorded, current: now.commit, status: 'same', detail: `${source.name}: unchanged at ${recorded.slice(0, 12)}.` });
    } else {
      checks.push({
        name: source.name,
        recorded,
        current: now.commit,
        status: 'moved',
        detail: `${source.name}: moved from ${recorded.slice(0, 12)} to ${now.commit.slice(0, 12)}.`,
      });
    }
  }
  return checks;
}

/** For the launcher: is out/<hat>/build.json built from the hats repo and marketplaces as they are now? */
export async function checkFreshness(options: {
  repoDir: string;
  hat: string;
  outDir: string;
  catalog?: HarnessCatalog;
  git?: GitRunner;
  /** Skip marketplace lookups (they are reported as unverified). */
  offline?: boolean;
}): Promise<Freshness> {
  const { hat } = await resolveHat({
    repoDir: options.repoDir,
    hat: options.hat,
    catalog: options.catalog ?? DEFAULT_CATALOG,
  });
  const build = await readBuildJson(join(resolve(options.outDir), hat.name));
  const reasons: string[] = [];
  if (!build) reasons.push(`${hat.name} has never been built.`);
  else if (build.inputsHash !== hat.inputsHash) {
    reasons.push(`${hat.name}'s layers, repo config, catalog or compiler changed since the last build.`);
  }
  const marketplaces = build
    ? await checkMarketplaces(build, hat.repoDir, {
        ...(options.git === undefined ? {} : { git: options.git }),
        ...(options.offline === undefined ? {} : { offline: options.offline }),
      })
    : [];
  for (const check of marketplaces) if (check.status === 'moved') reasons.push(`Marketplace ${check.detail}`);
  return { fresh: reasons.length === 0, current: hat.inputsHash, recorded: build?.inputsHash, marketplaces, reasons };
}

/** build.json before layers: a shared piece was a `hat`, and what you launched a `profile`. */
type Schema1 = Omit<BuildJson, 'schema' | 'hat' | 'inputs'> & {
  schema: 1;
  profile: string;
  inputs: Omit<BuildJson['inputs'], 'layers'> & { layers: readonly { kind: 'hat' | 'profile'; name: string; hash: string }[] };
};

/** So that what was changed in a root since an older version built it is still found and kept. */
function fromSchema1(build: BuildJson | Schema1): BuildJson {
  if (build.schema !== 1) return build;
  const { profile, inputs, ...rest } = build;
  return { ...rest, schema: 2, hat: profile, inputs: { ...inputs, layers: inputs.layers.map((l) => ({ ...l, kind: l.kind === 'profile' ? 'hat' : 'layer' })) } };
}

export async function readBuildJson(hatOutDir: string): Promise<BuildJson | undefined> {
  try {
    return fromSchema1(JSON.parse(await readFile(join(hatOutDir, BUILD_JSON), 'utf8')) as BuildJson | Schema1);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
