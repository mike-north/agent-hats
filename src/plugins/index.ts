/** src/plugins/: resolve `<plugin>@<marketplace>` against aipm marketplaces and install into compiled roots. */
export { EMBEDDED_DIR, EMBEDDED_MARKETPLACE, buildEmbeddedPlugin, listEmbeddedPlugins } from './embedded.ts';
export { createPluginsContributor, planPlugins } from './contributor.ts';
export type { LockEntry, PlannedPlugin, PluginKind, PluginsContributorOptions, PluginsLock } from './contributor.ts';
export { CLAUDE_PLUGINS_DIR, CODEX_CACHE_DIR, LOCK_FILE, codexManifest } from './hosts.ts';
export { HOST_REGISTRY_PATHS, MarketplaceResolver, lookupPlugin } from './marketplace.ts';
export type { GitRunner, ResolvedMarketplace } from './marketplace.ts';
