import { join } from 'node:path';
import type { PreparedLaunch } from '../launcher/run.ts';
import { claudeGlobalConfigPath } from '../sync/claude-json.ts';
import { startTrustWatcher, type TrustWatcher, type TrustWatcherOptions } from './trust-watcher.ts';

export { casUpdate, reconcileClaude, reconcileCodex, startTrustWatcher, type TrustWatcher, type TrustWatcherOptions, type TrustWatchReport } from './trust-watcher.ts';

/** The real and profile files a launch syncs trust between. */
export async function trustFilesFor(prepared: Pick<PreparedLaunch, 'record' | 'real' | 'root'>): Promise<{ realFile: string; profileFile: string }> {
  if (prepared.record.host === 'claude-code') {
    const realFile = await claudeGlobalConfigPath(prepared.real.claudeDirIsDefault ? undefined : prepared.real.claudeDir, prepared.real.home);
    return { realFile, profileFile: join(prepared.root, '.claude.json') };
  }
  return { realFile: join(prepared.real.codexHome, 'config.toml'), profileFile: join(prepared.root, 'config.toml') };
}

/**
 * Starts the trust watcher for a prepared launch, or returns undefined when the launch syncs no
 * trust (an isolated or blind-subject launch).
 */
export async function startLaunchTrustWatcher(
  prepared: Pick<PreparedLaunch, 'record' | 'real' | 'root' | 'syncTrust'>,
  options: Pick<TrustWatcherOptions, 'pollMs' | 'debounceMs' | 'pollOnly'> = {},
): Promise<TrustWatcher | undefined> {
  if (!prepared.syncTrust) return undefined;
  const files = await trustFilesFor(prepared);
  return startTrustWatcher({ host: prepared.record.host, ...files, ...options });
}
