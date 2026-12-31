import { join } from 'node:path';
import type { PreparedLaunch } from '../launcher/run.ts';
import { startTrustWatcher, type TrustWatcher, type TrustWatcherOptions } from './trust-watcher.ts';

export { casUpdate, reconcileClaude, reconcileCodex, startTrustWatcher, type TrustWatcher, type TrustWatcherOptions, type TrustWatchReport } from './trust-watcher.ts';

/** The two files a launch syncs trust between: the session home's (the person's own when shared) and the profile's. */
export function trustFilesFor(prepared: { record: Pick<PreparedLaunch['record'], 'host'>; root: string; trustFile: string }): { realFile: string; profileFile: string } {
  return { realFile: prepared.trustFile, profileFile: join(prepared.root, prepared.record.host === 'claude-code' ? '.claude.json' : 'config.toml') };
}

/**
 * Starts the trust watcher for a prepared launch, or returns undefined when the launch syncs no
 * trust (an isolated or blind-subject launch).
 */
export async function startLaunchTrustWatcher(
  prepared: Pick<PreparedLaunch, 'record' | 'root' | 'trustFile' | 'trustedBefore'>,
  options: Pick<TrustWatcherOptions, 'pollMs' | 'debounceMs' | 'pollOnly'> = {},
): Promise<TrustWatcher | undefined> {
  if (prepared.trustFile === undefined) return undefined;
  const files = trustFilesFor({ ...prepared, trustFile: prepared.trustFile });
  return startTrustWatcher({ host: prepared.record.host, ...files, before: prepared.trustedBefore, ...options });
}
