import { access } from 'node:fs/promises';
import type { BuildContributor } from './types.ts';

/**
 * Contributors the CLI runs by default, in this order. A sibling module joins by exporting either a
 * factory (`create...Contributor()`, called with { offline } at most) or a ready BuildContributor under one
 * of the names listed for its file. Until the file exists it is skipped.
 */
const KNOWN: readonly { file: string; exports: readonly string[] }[] = [
  { file: './plugins/index.ts', exports: ['createPluginsContributor', 'pluginsContributor'] },
  { file: './hooks/subagent-guard/index.ts', exports: ['createSubagentGuardContributor', 'subagentGuardContributor'] },
  // After the guard, so layers' own hooks don't move the guard's place in the hook list, which Codex's trust may be tied to.
  { file: './content/index.ts', exports: ['createContentContributor', 'contentContributor'] },
];

function isContributor(value: unknown): value is BuildContributor {
  return !!value && typeof (value as BuildContributor).contribute === 'function' && typeof (value as BuildContributor).name === 'string';
}

/** `offline` uses marketplaces as they were last fetched. */
export async function defaultContributors(options: { offline?: boolean } = {}): Promise<BuildContributor[]> {
  const found: BuildContributor[] = [];
  for (const { file, exports } of KNOWN) {
    const url = new URL(file, import.meta.url);
    try {
      await access(url);
    } catch {
      continue;
    }
    const mod = (await import(url.href)) as Record<string, unknown>;
    let contributor: unknown;
    for (const name of exports) {
      const value = mod[name];
      if (value === undefined) continue;
      contributor = typeof value === 'function' && !isContributor(value) ? await (value as (options: { offline?: boolean }) => unknown)(options) : value;
      break;
    }
    if (!isContributor(contributor)) {
      throw new Error(`${file} exists but exports no BuildContributor as ${exports.join(' or ')}`);
    }
    found.push(contributor);
  }
  return found;
}
