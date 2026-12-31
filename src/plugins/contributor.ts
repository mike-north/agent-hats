/**
 * The plugins contributor: installs every plugin a profile's hats name, plus each layer's embedded
 * plugins (embedded.ts) and generated plugin (generated.ts), into the compiled Claude Code and Codex roots.
 *
 * Merge rule: hats only add, and the config nearest to execution wins. Plugins are a
 * union in layer order. When two layers bring a plugin of the same name (from two marketplaces, or a
 * marketplace plugin and a layer's own content), the later layer's wins and a soft finding names the
 * one it replaced, since both would claim the same skill namespace.
 *
 * Install, per host (see hosts.ts for the layouts and where they were checked):
 * - Claude Code: copy to `.claude/agent-hats/plugins/<marketplace>/<plugin>/`, and list each folder in
 *   `launch.pluginDirs` for the launcher's `--plugin-dir`.
 * - Codex: copy to `.codex/plugins/cache/<marketplace>/<plugin>/<version>/` and contribute
 *   `[plugins."<plugin>@<marketplace>"] enabled = true` to `config.toml`.
 * - Both: `agent-hats/plugins.lock.json` in the root records what was installed and from where.
 *
 * Any problem with one plugin is a hard finding for that host only; the other host still builds.
 */

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';

import type {
  BuildContributor,
  ContributorContext,
  ContributorResult,
  ExternalSource,
  FileChange,
  Finding,
  HostId,
  LoadedLayer,
  PluginRef,
} from '../types.ts';
import { buildEmbeddedPlugin, listEmbeddedPlugins } from './embedded.ts';
import { GENERATED_MARKETPLACE, buildGeneratedPlugin, type GeneratedPlugin } from './generated.ts';
import {
  CLAUDE_PLUGINS_DIR,
  CODEX_CACHE_DIR,
  LOCK_FILE,
  claudeManifestName,
  codexManifest,
  codexPluginKey,
  codexSegmentError,
} from './hosts.ts';
import { MarketplaceError, MarketplaceResolver, defaultGit, lookupPlugin, type GitRunner, type ResolvedMarketplace } from './marketplace.ts';
import { readTree, treeText, TreeError, type Tree } from './tree.ts';

export interface PluginsContributorOptions {
  /** Where git marketplaces are checked out. Default: $XDG_CACHE_HOME/agent-hats/marketplaces. */
  cacheDir?: string;
  /** Use cached git marketplaces as they are, without fetching. */
  offline?: boolean;
  /** Injected git runner (tests). */
  git?: GitRunner;
}

/**
 * Where a plugin comes from: a marketplace reference, a layer's own skills/, agents/ and so on, or a
 * whole plugin in the layer's plugins/ folder.
 */
export type PluginKind = 'marketplace' | 'generated' | 'embedded';

/** One plugin as a profile wears it, after the merge rule. */
export interface PlannedPlugin {
  plugin: string;
  marketplace: string;
  /** The layer that brought it (the nearest one, if several did). */
  layer: string;
  kind: PluginKind;
  ref?: PluginRef;
  /** For a plugin made from a layer's folder (generated or embedded): the build, for every host. */
  built?: GeneratedPlugin;
}

export interface LockEntry {
  plugin: string;
  marketplace: string;
  kind: PluginKind;
  layer: string;
  /** Where it was installed, relative to out/<profile>/. */
  installedAt: string;
  /** sha256 over the installed files (sorted path, mode, bytes). */
  contentHash: string;
  version?: string;
  source?: {
    marketplace: { kind: 'local'; path: string } | { kind: 'git'; url: string; ref?: string; commit?: string };
    registry: string;
    path: string;
  };
}

export interface PluginsLock {
  schema: 1;
  host: HostId;
  plugins: LockEntry[];
}

export function createPluginsContributor(options: PluginsContributorOptions = {}): BuildContributor {
  const resolvers = new WeakMap<object, MarketplaceResolver>();
  const built = new Map<string, Promise<LayerPlugins>>();

  const resolverFor = (ctx: ContributorContext): MarketplaceResolver => {
    let resolver = resolvers.get(ctx.profile);
    if (resolver === undefined) {
      resolver = new MarketplaceResolver({
        repoDir: ctx.profile.repoDir,
        marketplaces: ctx.profile.repoConfig.marketplaces ?? {},
        ...(options.cacheDir === undefined ? {} : { cacheDir: options.cacheDir }),
        ...(options.offline === undefined ? {} : { offline: options.offline }),
        ...(options.git === undefined ? {} : { git: options.git }),
      });
      resolvers.set(ctx.profile, resolver);
    }
    return resolver;
  };

  // Projection covers both hosts in one call, so a layer's plugins are built once per build.
  const layerPlugins = (layer: LoadedLayer): Promise<LayerPlugins> => {
    const key = `${layer.kind}:${layer.name}:${layer.hash}:${layer.dir}`;
    let pending = built.get(key);
    if (pending === undefined) {
      pending = buildLayerPlugins(layer);
      built.set(key, pending);
    }
    return pending;
  };

  return {
    name: 'plugins',
    async contribute(ctx) {
      return contributePlugins(ctx, resolverFor(ctx), layerPlugins, options.git ?? defaultGit);
    },
  };
}

/** The plugins made from one layer's own folder. */
export interface LayerPlugins {
  embedded: readonly GeneratedPlugin[];
  generated?: GeneratedPlugin;
}

const BOTH_HOSTS: readonly HostId[] = ['claude-code', 'codex'];

export async function buildLayerPlugins(layer: LoadedLayer): Promise<LayerPlugins> {
  const embedded: GeneratedPlugin[] = [];
  for (const name of await listEmbeddedPlugins(layer)) embedded.push(await buildEmbeddedPlugin(layer, name, BOTH_HOSTS));
  const generated = await buildGeneratedPlugin(layer, BOTH_HOSTS);
  return generated === undefined ? { embedded } : { embedded, generated };
}

/** Applies the merge rule: union in layer order, the nearest layer wins a name. */
export async function planPlugins(
  layers: readonly LoadedLayer[],
  layerPlugins: (layer: LoadedLayer) => Promise<LayerPlugins>,
): Promise<{ plan: PlannedPlugin[]; findings: Finding[] }> {
  const byName = new Map<string, PlannedPlugin>();
  const findings: Finding[] = [];
  const add = (next: PlannedPlugin): void => {
    const previous = byName.get(next.plugin);
    // The same reference in two hats is one plugin. Two plugins made from layer folders never are,
    // though they share a marketplace name.
    if (previous !== undefined && (previous.marketplace !== next.marketplace || previous.kind !== 'marketplace' || next.kind !== 'marketplace')) {
      findings.push({
        severity: 'soft',
        code: 'plugin-shadowed',
        message: `${next.layer} brings ${next.plugin}@${next.marketplace}, which replaces ${previous.plugin}@${previous.marketplace} from ${previous.layer} (same plugin name)${previous.kind === 'generated' ? `, so ${previous.layer}'s own skills, agents, commands, hooks and MCP servers are not installed` : ''}`,
        layer: next.layer,
        path: next.plugin,
      });
    }
    // Delete first so the entry takes the nearest layer's position.
    byName.delete(next.plugin);
    byName.set(next.plugin, next);
  };
  for (const layer of layers) {
    for (const ref of layer.plugins) {
      add({ plugin: ref.plugin, marketplace: ref.marketplace, layer: layer.name, kind: 'marketplace', ref });
    }
    const { embedded, generated } = await layerPlugins(layer);
    for (const built of embedded) {
      add({ plugin: built.name, marketplace: GENERATED_MARKETPLACE, layer: layer.name, kind: 'embedded', built });
    }
    if (generated === undefined) continue;
    if (embedded.some((e) => e.name === generated.name)) {
      findings.push({
        severity: 'hard',
        code: 'embedded-plugin-name-taken',
        message: `${layer.name}: plugins/${generated.name} has the name of the plugin generated from this folder's own skills, agents, commands, hooks or .mcp.json; rename it or move that content into it`,
        layer: layer.name,
        path: generated.name,
      });
      continue;
    }
    add({ plugin: generated.name, marketplace: GENERATED_MARKETPLACE, layer: layer.name, kind: 'generated', built: generated });
  }
  return { plan: [...byName.values()], findings };
}

async function contributePlugins(
  ctx: ContributorContext,
  resolver: MarketplaceResolver,
  layerPlugins: (layer: LoadedLayer) => Promise<LayerPlugins>,
  git: GitRunner = defaultGit,
): Promise<ContributorResult> {
  const { host } = ctx;
  // Every marketplace read for this host, for build.json inputs.marketplaces and checkFreshness().
  const sources = new Map<string, ExternalSource>();
  const { plan, findings: planFindings } = await planPlugins(ctx.profile.layers, layerPlugins);
  const findings: Finding[] = planFindings.map((f) => ({ ...f, host }));
  const changes: FileChange[] = [];
  const lock: PluginsLock = { schema: 1, host, plugins: [] };
  const pluginDirs: string[] = [];
  const enabled: Record<string, { enabled: true }> = {};
  const claudeNames = new Map<string, string>();

  const hard = (planned: PlannedPlugin, code: string, message: string): void => {
    findings.push({ severity: 'hard', code, message, host, layer: planned.layer, path: `${planned.plugin}@${planned.marketplace}` });
  };
  const soft = (planned: PlannedPlugin, code: string, message: string): void => {
    findings.push({ severity: 'soft', code, message, host, layer: planned.layer, path: `${planned.plugin}@${planned.marketplace}` });
  };

  if (host === 'claude-code' && plan.length > 0) changes.push({ type: 'remove', path: CLAUDE_PLUGINS_DIR });

  for (const planned of plan) {
    const id = `${planned.plugin}@${planned.marketplace}`;
    let tree: Tree | undefined;
    let source: LockEntry['source'];

    if (planned.built !== undefined) {
      const own = planned.built.findings.filter((f) => f.host === host);
      findings.push(...own);
      tree = planned.built.hosts[host];
      if (tree === undefined) {
        if (!own.some((f) => f.severity === 'hard')) {
          hard(planned, `${planned.kind}-plugin-failed`, `${id}: the ${planned.kind} plugin could not be built for ${host}`);
        }
        continue;
      }
    } else {
      let marketplace;
      try {
        marketplace = await resolver.resolve(planned.marketplace);
      } catch (error) {
        if (!(error instanceof MarketplaceError)) throw error;
        hard(planned, error.code, `${id}: ${error.message}`);
        continue;
      }
      if (!sources.has(marketplace.name)) {
        const recorded = await externalSource(marketplace, git);
        if (recorded !== undefined) sources.set(marketplace.name, recorded);
      }
      const found = await lookupPlugin(marketplace, host, planned.plugin);
      if (!found.ok) {
        hard(planned, found.code, found.message);
        continue;
      }
      try {
        tree = await readTree(found.dir);
      } catch (error) {
        if (!(error instanceof TreeError)) throw error;
        hard(planned, 'plugin-unreadable', `${id}: ${error.message}`);
        continue;
      }
      if (found.registryName !== undefined && found.registryName !== planned.marketplace) {
        soft(
          planned,
          'marketplace-name-differs',
          `${id}: the hats repo calls this marketplace "${planned.marketplace}", its registry calls itself "${found.registryName}"; installs use "${planned.marketplace}"`,
        );
      }
      source = {
        marketplace:
          marketplace.source.kind === 'local'
            ? { kind: 'local', path: marketplace.source.path }
            : {
                kind: 'git',
                url: marketplace.source.url,
                ...(marketplace.source.ref === undefined ? {} : { ref: marketplace.source.ref }),
                ...(marketplace.commit === undefined ? {} : { commit: marketplace.commit }),
              },
        registry: found.registry,
        path: found.relPath,
      };
      checkUnprojectedSkills(tree, host, (code, message) => soft(planned, code, `${id}: ${message}`));
    }

    let installedAt: string;
    let version: string | undefined;
    if (host === 'codex') {
      const segmentError =
        codexSegmentError(planned.plugin, 'plugin name') ?? codexSegmentError(planned.marketplace, 'marketplace name');
      if (segmentError !== undefined) {
        hard(planned, 'codex-name-invalid', `${id}: ${segmentError}`);
        continue;
      }
      const manifest = codexManifest(tree);
      if (!manifest.ok) {
        hard(planned, 'codex-manifest-invalid', `${id}: ${manifest.message}`);
        continue;
      }
      if (manifest.manifest.name !== planned.plugin) {
        hard(
          planned,
          'plugin-name-mismatch',
          `${id}: ${manifest.manifest.path} names the plugin "${manifest.manifest.name ?? ''}", Codex requires "${planned.plugin}"`,
        );
        continue;
      }
      checkCodexFormat(tree, manifest.manifest.format, manifest.manifest.json, (code, message) => soft(planned, code, `${id}: ${message}`));
      checkCodexAgents(tree, ctx.profile.layers, (code, message) => soft(planned, code, `${id}: ${message}`));
      version = manifest.manifest.version;
      const base = `${CODEX_CACHE_DIR}/${planned.marketplace}/${planned.plugin}`;
      installedAt = `${base}/${version}`;
      changes.push({ type: 'remove', path: base });
      enabled[codexPluginKey(planned.plugin, planned.marketplace)] = { enabled: true };
    } else {
      const namespace = claudeManifestName(tree) ?? planned.plugin;
      const other = claudeNames.get(namespace);
      if (other !== undefined) {
        hard(planned, 'claude-plugin-name-collision', `${id}: Claude Code would load it as "${namespace}", like ${other}`);
        continue;
      }
      claudeNames.set(namespace, id);
      if (namespace !== planned.plugin) {
        soft(planned, 'claude-plugin-namespace-differs', `${id}: its manifest names it "${namespace}", so Claude Code shows its skills as ${namespace}:<skill>`);
      }
      installedAt = `${CLAUDE_PLUGINS_DIR}/${safeDir(planned.marketplace)}/${safeDir(planned.plugin)}`;
      pluginDirs.push(installedAt);
    }

    for (const file of tree) {
      changes.push({
        type: 'write',
        path: `${installedAt}/${file.path}`,
        content: file.content,
        ...(file.mode === undefined ? {} : { mode: file.mode }),
      });
    }
    lock.plugins.push({
      plugin: planned.plugin,
      marketplace: planned.marketplace,
      kind: planned.kind,
      layer: planned.layer,
      installedAt,
      contentHash: treeHash(tree),
      ...(version === undefined ? {} : { version }),
      ...(source === undefined ? {} : { source }),
    });
  }

  if (plan.length > 0) changes.push({ type: 'write', path: LOCK_FILE[host], content: `${JSON.stringify(lock, null, 2)}\n` });

  const result: ContributorResult = { changes, findings };
  if (sources.size > 0) result.sources = [...sources.values()];
  if (host === 'codex' && Object.keys(enabled).length > 0) result.settings = { plugins: enabled };
  if (host === 'claude-code' && pluginDirs.length > 0) result.launch = { pluginDirs };
  return result;
}

/**
 * A marketplace as core records it. A local marketplace gets a commit only when its folder is the
 * top of its own git checkout; a folder inside another repo (or no repo) has none, and freshness
 * reports it as unverified rather than guessing from the outer repo's HEAD.
 */
async function externalSource(marketplace: ResolvedMarketplace, git: GitRunner): Promise<ExternalSource | undefined> {
  const { source, name } = marketplace;
  if (source.kind === 'git') {
    if (marketplace.commit === undefined) return undefined;
    return { kind: 'git-marketplace', name, url: source.url, ...(source.ref === undefined ? {} : { ref: source.ref }), commit: marketplace.commit };
  }
  let commit: string | undefined;
  try {
    const top = (await git(['rev-parse', '--show-toplevel'], marketplace.root)).trim();
    if (top !== '' && (await realpath(top)) === marketplace.root) commit = (await git(['rev-parse', 'HEAD'], marketplace.root)).trim() || undefined;
  } catch {
    // Not a git checkout.
  }
  return { kind: 'local-marketplace', name, path: source.path, ...(commit === undefined ? {} : { commit }) };
}

/**
 * aipm builds a plugin in place but does not run the normalizer's skill projection yet, so a
 * marketplace skill's audience keys reach the host as written. agent-hats installs the copy aipm
 * built (decision 8) and flags what was left for the host to ignore.
 */
function checkUnprojectedSkills(tree: Tree, host: HostId, report: (code: string, message: string) => void): void {
  for (const file of tree) {
    if (!/^skills\/[^/]+\/SKILL\.md$/.test(file.path)) continue;
    const keys = frontmatterKeys(new TextDecoder().decode(file.content));
    const unprojected: string[] = keys.filter((key) => key === 'audience' || key === 'audience-fallback');
    if (host === 'codex' && keys.includes('disable-model-invocation')) unprojected.push('disable-model-invocation');
    if (unprojected.length > 0) {
      report(
        'marketplace-skill-unprojected',
        `${file.path} keeps ${unprojected.join(', ')}, which ${host} does not read; the marketplace build did not project it`,
      );
    }
  }
}

/** Codex format checks for things Codex's own install would have done or found. */
function checkCodexFormat(
  tree: Tree,
  format: 'agent-plugin' | 'legacy',
  manifest: Record<string, unknown>,
  report: (code: string, message: string) => void,
): void {
  const has = (prefix: string): boolean => tree.some((f) => f.path === prefix || f.path.startsWith(`${prefix}/`));
  if (format === 'agent-plugin') {
    // Codex 0.179 loads an Agent Plugins manifest's hooks only from extensions["com.openai"].hooks,
    // and its MCP servers only from mcp.json (codex-plugin-materialization/src/agent_plugin_manifest.rs).
    const extensions = manifest['extensions'];
    const codexExtension =
      extensions !== null && typeof extensions === 'object' ? (extensions as Record<string, unknown>)['com.openai'] : undefined;
    const declaresHooks =
      codexExtension !== null && typeof codexExtension === 'object' && (codexExtension as Record<string, unknown>)['hooks'] !== undefined;
    if (!declaresHooks && treeText(tree, 'hooks/hooks.json') !== undefined) {
      report(
        'codex-hooks-not-declared',
        'Codex reads the root plugin.json (Agent Plugins format) and loads hooks only from its extensions["com.openai"].hooks, so hooks/hooks.json will not run in Codex',
      );
    }
    if (treeText(tree, '.mcp.json') !== undefined && treeText(tree, 'mcp.json') === undefined) {
      report(
        'codex-mcp-not-loaded',
        'Codex reads the root plugin.json (Agent Plugins format) and loads MCP servers only from mcp.json, so .mcp.json is ignored in Codex',
      );
    }
  }
  if (format === 'legacy' && has('commands')) {
    report(
      'codex-commands-not-migrated',
      "commands/ is copied as is; Codex's own install turns commands into skills, which agent-hats does not do yet",
    );
  }
}

/**
 * Codex offers no subagent type for a plugin's agents/*.md (run on 0.180: neither the type nor its
 * description reaches the model). A layer that declares the same name under `[agents.<name>]` in its
 * Codex settings has handled it.
 */
function checkCodexAgents(tree: Tree, layers: readonly LoadedLayer[], report: (code: string, message: string) => void): void {
  const declared = new Set(
    layers.flatMap((layer) => {
      const agents = layer.settings.codex['agents'];
      return agents !== null && typeof agents === 'object' ? Object.keys(agents) : [];
    }),
  );
  const missing = tree
    .map((file) => {
      const base = /^agents\/(?:.*\/)?([^/]+)\.md$/.exec(file.path)?.[1];
      if (base === undefined) return undefined;
      // The frontmatter name is what Claude Code calls it, so it's the one to declare.
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(new TextDecoder().decode(file.content))?.[1];
      return /^name:[ \t]*(["']?)(.+?)\1[ \t]*$/m.exec(front ?? '')?.[2] ?? base;
    })
    .filter((name): name is string => name !== undefined && !declared.has(name));
  if (missing.length > 0) {
    report(
      'codex-agents-not-loaded',
      `Codex does not load subagents from a plugin's agents/ folder: ${missing.join(', ')}. Declare each as [agents.<name>] in settings.codex.toml to have it in Codex`,
    );
  }
}

function frontmatterKeys(text: string): string[] {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match?.[1]) return [];
  return match[1]
    .split(/\r?\n/)
    .map((line) => /^([A-Za-z0-9_-]+)\s*:/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
}

function treeHash(tree: Tree): string {
  const hash = createHash('sha256');
  for (const file of tree) {
    hash.update(file.path).update('\0').update(String(file.mode ?? 0)).update('\0').update(file.content).update('\0');
  }
  return hash.digest('hex');
}

function safeDir(name: string): string {
  return name.replace(/[^A-Za-z0-9._@-]/g, '-');
}
