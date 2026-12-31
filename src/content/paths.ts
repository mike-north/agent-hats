/** Where a layer's own content lands in a compiled root. */
import type { LoadedLayer } from '../types.ts';

/** Written `${HAT_ROOT}` or `$HAT_ROOT` in a hat's hooks, MCP servers, skills, subagents and commands. */
export const HAT_ROOT_REF = /\$\{HAT_ROOT\}|\$HAT_ROOT\b/g;
export const PLUGIN_ROOT_REF = /\$\{?CLAUDE_PLUGIN_ROOT\b/;

/** The Claude root's file of hat MCP servers. The launcher copies them into .claude.json, where Claude keeps a user's own. */
export const CLAUDE_MCP_FILE = 'agent-hats/mcp-servers.json';

/** A layer's hooks/ and scripts/, relative to the root. A hat and a profile may share a name. */
export function contentDir(layer: Pick<LoadedLayer, 'kind' | 'name'>): string {
  return `agent-hats/content/${layer.kind}-${layer.name}`;
}

/** A host name as one safe path segment. Distinct names stay distinct. */
export function segment(name: string): string {
  const safe = encodeURIComponent(name);
  return safe === '.' || safe === '..' ? safe.replaceAll('.', '%2E') : safe;
}
