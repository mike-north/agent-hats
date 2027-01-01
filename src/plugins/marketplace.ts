/**
 * Marketplaces: where a layer's `<plugin>@<marketplace>` points.
 *
 * A marketplace is a repository built with the aipm toolkit (ai-plugin-marketplace/tools), named in
 * the hats repo's `hats.config` as a local checkout or a git URL. aipm's build writes one registry per
 * host, and for Claude Code and Codex the plugin folder it lists is already in that host's shape
 * (aipm builds those hosts in place). So resolving a reference means: find the marketplace on disk,
 * read the host's registry, and take the folder its entry names.
 *
 * Registry lookup mirrors each host:
 * - Claude Code reads `.claude-plugin/marketplace.json`. A string `source` is a path from the
 *   marketplace root; `metadata.pluginRoot` is prefixed to a source without `./`.
 * - Codex (0.179) reads the first of `.agents/plugins/marketplace.json`,
 *   `.agents/plugins/api_marketplace.json`, `.claude-plugin/marketplace.json`,
 *   `.cursor-plugin/marketplace.json`. A local source (a string or `{ source: "local", path }`)
 *   must start with `./` and stay inside the root.
 *
 * Remote plugin sources inside a registry (github, url, git-subdir, npm) are not installed in crawl.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { HostId, MarketplaceSource } from '../types.ts';
import { isInside } from './tree.ts';

const execFileAsync = promisify(execFile);

/** Registry files each host reads, in the order the host tries them. */
export const HOST_REGISTRY_PATHS: Readonly<Record<HostId, readonly string[]>> = {
  'claude-code': ['.claude-plugin/marketplace.json'],
  codex: [
    '.agents/plugins/marketplace.json',
    '.agents/plugins/api_marketplace.json',
    '.claude-plugin/marketplace.json',
    '.cursor-plugin/marketplace.json',
  ],
};

/** A marketplace found on disk. */
export interface ResolvedMarketplace {
  name: string;
  /** Absolute, real path of the marketplace root. */
  root: string;
  source: MarketplaceSource;
  /** For a git marketplace: the commit checked out. */
  commit?: string;
}

/** Runs git. Injected in tests; defaults to the `git` on PATH. */
export type GitRunner = (args: readonly string[], cwd?: string) => Promise<string>;

export const defaultGit: GitRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      // Only ordinary transports; no ext:: or other helpers named by a URL.
      GIT_ALLOW_PROTOCOL: 'file:git:http:https:ssh',
    },
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
};

export interface MarketplaceResolverOptions {
  /** Hats repo root: local marketplace paths are relative to it. */
  repoDir: string;
  marketplaces: Readonly<Record<string, MarketplaceSource>>;
  /** Where git marketplaces are checked out. Default: $XDG_CACHE_HOME/agent-hats/marketplaces. */
  cacheDir?: string;
  /** Use cached git checkouts as they are; fail if one is missing. */
  offline?: boolean;
  git?: GitRunner;
}

export class MarketplaceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MarketplaceError';
    this.code = code;
  }
}

export function defaultCacheDir(): string {
  const base = process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache');
  return join(base, 'agent-hats', 'marketplaces');
}

/** Finds marketplaces on disk, once per name per build. */
export class MarketplaceResolver {
  readonly #options: MarketplaceResolverOptions;
  readonly #cache = new Map<string, Promise<ResolvedMarketplace>>();

  constructor(options: MarketplaceResolverOptions) {
    this.#options = options;
  }

  resolve(name: string): Promise<ResolvedMarketplace> {
    let pending = this.#cache.get(name);
    if (pending === undefined) {
      pending = this.#resolve(name);
      this.#cache.set(name, pending);
    }
    return pending;
  }

  async #resolve(name: string): Promise<ResolvedMarketplace> {
    const source = Object.hasOwn(this.#options.marketplaces, name) ? this.#options.marketplaces[name] : undefined;
    if (source === undefined) {
      throw new MarketplaceError(
        'unknown-marketplace',
        `marketplace "${name}" is not listed in hats.config marketplaces`,
      );
    }
    if (source.kind === 'local') {
      const dir = isAbsolute(source.path) ? source.path : resolve(this.#options.repoDir, source.path);
      const info = await stat(dir).catch(() => undefined);
      if (!info?.isDirectory()) {
        throw new MarketplaceError('marketplace-missing', `marketplace "${name}": ${source.path} is not a folder`);
      }
      return { name, root: await realpath(dir), source };
    }
    return this.#resolveGit(name, source);
  }

  async #resolveGit(name: string, source: Extract<MarketplaceSource, { kind: 'git' }>): Promise<ResolvedMarketplace> {
    const git = this.#options.git ?? defaultGit;
    const cacheDir = this.#options.cacheDir ?? defaultCacheDir();
    const key = createHash('sha256').update(`${source.url}\0${source.ref ?? ''}`).digest('hex').slice(0, 16);
    const dir = join(cacheDir, `${safeSegment(name)}-${key}`);
    const ref = source.ref ?? 'HEAD';
    const exists = await access(join(dir, '.git')).then(
      () => true,
      () => false,
    );
    if (this.#options.offline) {
      if (!exists) {
        throw new MarketplaceError('marketplace-offline', `marketplace "${name}" has no cached checkout and offline is set`);
      }
    } else {
      try {
        if (!exists) {
          // Fetch into a fresh folder, then move it into place, so a failed fetch leaves no half checkout.
          const staging = `${dir}.tmp-${process.pid}-${Date.now()}`;
          await mkdir(staging, { recursive: true });
          try {
            await git(['init', '--quiet'], staging);
            await git(['remote', 'add', 'origin', '--', source.url], staging);
            await git(['fetch', '--quiet', '--depth', '1', 'origin', '--', ref], staging);
            await git(['checkout', '--quiet', '--detach', 'FETCH_HEAD'], staging);
            await mkdir(cacheDir, { recursive: true });
            await rename(staging, dir);
          } catch (error) {
            await rm(staging, { recursive: true, force: true });
            throw error;
          }
        } else {
          await git(['fetch', '--quiet', '--depth', '1', 'origin', '--', ref], dir);
          await git(['checkout', '--quiet', '--force', '--detach', 'FETCH_HEAD'], dir);
          await git(['clean', '--quiet', '-ffdx'], dir);
        }
      } catch (error) {
        throw new MarketplaceError(
          'marketplace-fetch-failed',
          `marketplace "${name}": could not fetch ${source.url}${source.ref ? ` at ${source.ref}` : ''}: ${firstLine(error)}`,
        );
      }
    }
    const commit = await git(['rev-parse', 'HEAD'], dir);
    return { name, root: await realpath(dir), source, commit };
  }
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? ((error as { stderr?: string }).stderr || error.message) : String(error);
  return text.trim().split('\n')[0] ?? '';
}

function safeSegment(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '-');
}

// ---------------------------------------------------------------------------
// Registry lookup
// ---------------------------------------------------------------------------

export type PluginLookup =
  | {
      ok: true;
      /** Absolute, real path of the plugin folder. */
      dir: string;
      /** The folder relative to the marketplace root (POSIX). */
      relPath: string;
      /** Registry file used, relative to the marketplace root. */
      registry: string;
      /** The registry's own `name`. */
      registryName: string | undefined;
    }
  | { ok: false; code: string; message: string };

/** Finds a plugin's folder in the registry a host would read. */
export async function lookupPlugin(
  marketplace: ResolvedMarketplace,
  host: HostId,
  plugin: string,
): Promise<PluginLookup> {
  let registryPath: string | undefined;
  let text: string | undefined;
  for (const candidate of HOST_REGISTRY_PATHS[host]) {
    text = await readFile(join(marketplace.root, candidate), 'utf8').catch(() => undefined);
    if (text !== undefined) {
      registryPath = candidate;
      break;
    }
  }
  if (registryPath === undefined || text === undefined) {
    return {
      ok: false,
      code: 'marketplace-registry-missing',
      message: `marketplace "${marketplace.name}" has no registry for ${host} (looked for ${HOST_REGISTRY_PATHS[host].join(', ')})`,
    };
  }
  let registry: unknown;
  try {
    registry = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      code: 'marketplace-registry-invalid',
      message: `marketplace "${marketplace.name}": ${registryPath} is not valid JSON (${(error as Error).message})`,
    };
  }
  if (!isRecord(registry) || !Array.isArray(registry['plugins'])) {
    return {
      ok: false,
      code: 'marketplace-registry-invalid',
      message: `marketplace "${marketplace.name}": ${registryPath} has no plugins list`,
    };
  }
  const registryName = typeof registry['name'] === 'string' ? registry['name'] : undefined;
  const entry = registry['plugins'].find((item) => isRecord(item) && item['name'] === plugin);
  if (!isRecord(entry)) {
    return {
      ok: false,
      code: 'plugin-not-found',
      message: `plugin "${plugin}" is not listed in ${registryPath} of marketplace "${marketplace.name}"`,
    };
  }
  const pluginRoot =
    isRecord(registry['metadata']) && typeof registry['metadata']['pluginRoot'] === 'string'
      ? registry['metadata']['pluginRoot']
      : undefined;
  const relPath = localSourcePath(entry['source'], host, registryPath, pluginRoot);
  if (!relPath.ok) {
    return {
      ok: false,
      code: relPath.code,
      message: `plugin "${plugin}" in marketplace "${marketplace.name}" (${registryPath}): ${relPath.message}`,
    };
  }
  const joined = resolve(marketplace.root, relPath.path);
  const real = await realpath(joined).catch(() => undefined);
  if (real === undefined || !(await stat(real)).isDirectory()) {
    return {
      ok: false,
      code: 'plugin-folder-missing',
      message: `plugin "${plugin}" in marketplace "${marketplace.name}": ${relPath.path} is not a folder`,
    };
  }
  if (!isInside(marketplace.root, real)) {
    return {
      ok: false,
      code: 'plugin-source-outside-marketplace',
      message: `plugin "${plugin}" in marketplace "${marketplace.name}": ${relPath.path} leads outside the marketplace`,
    };
  }
  return { ok: true, dir: real, relPath: relPath.path, registry: registryPath, registryName };
}

type SourcePath = { ok: true; path: string } | { ok: false; code: string; message: string };

/** The local folder a registry entry's `source` names, as the host would read it. */
export function localSourcePath(
  source: unknown,
  host: HostId,
  registryPath: string,
  pluginRoot: string | undefined,
): SourcePath {
  let raw: string | undefined;
  if (typeof source === 'string') raw = source;
  else if (isRecord(source) && source['source'] === 'local' && typeof source['path'] === 'string') raw = source['path'];
  else {
    const kind = isRecord(source) && typeof source['source'] === 'string' ? source['source'] : typeof source;
    return {
      ok: false,
      code: 'plugin-source-unsupported',
      message: `source kind "${kind}" is not installed by agent-hats yet; only local folders in the marketplace are`,
    };
  }
  if (raw === '') return { ok: false, code: 'plugin-source-invalid', message: 'source path is empty' };
  if (raw === '.' || raw === './') return { ok: true, path: '.' };

  let rel: string;
  if (host === 'codex') {
    // Codex: `./` is required (Cursor's registry excepted) and every component must be a plain name.
    if (raw.startsWith('./')) rel = raw.slice(2);
    else if (registryPath.endsWith('.cursor-plugin/marketplace.json')) rel = raw;
    else return { ok: false, code: 'plugin-source-invalid', message: `source "${raw}" must start with "./" for Codex` };
  } else {
    rel = raw.startsWith('./') ? raw.slice(2) : pluginRoot !== undefined ? posix.join(pluginRoot, raw) : raw;
  }
  const normalized = posix.normalize(rel);
  if (isAbsolute(rel) || normalized === '..' || normalized.startsWith('../') || rel.split('/').some((part) => part === '..')) {
    return { ok: false, code: 'plugin-source-invalid', message: `source "${raw}" must stay inside the marketplace` };
  }
  return { ok: true, path: normalized.replace(/^\.\//, '').replace(/\/$/, '') };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
