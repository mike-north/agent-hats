/** Where a layer's own content lands in a compiled root. */
import type { LoadedLayer } from '../types.ts';

/** Written `${LAYER_ROOT}` or `$LAYER_ROOT` in a layer's hooks, MCP servers, skills, subagents and commands. */
export const LAYER_ROOT_REF = /\$\{LAYER_ROOT\}|\$LAYER_ROOT\b/g;
/** The same for another layer, which a template's included text can name. */
export const LAYER_ROOT_OF_REF = /\$\{LAYER_ROOT:([A-Za-z0-9._-]+)\}/g;
export const PLUGIN_ROOT_REF = /\$\{?CLAUDE_PLUGIN_ROOT\b/;

/** The Claude root's file of layer MCP servers. The launcher copies them into .claude.json, where Claude keeps a user's own. */
export const CLAUDE_MCP_FILE = 'agent-hats/mcp-servers.json';

/**
 * In a layer's folder: the `mcpServers` and `hooks` sessions added, in the form of .mcp.json and hooks/hooks.json, so
 * both hosts get them. They can hold secrets, so the file is kept out of git.
 */
export const SHARED_LOCAL_FILE = 'settings.local.json';

/** A layer's hooks/ and scripts/, relative to the root. */
export function contentDir(layer: Pick<LoadedLayer, 'name'>): string {
  return `agent-hats/content/${layer.name}`;
}

/** A host name as one safe path segment. Distinct names stay distinct. */
export function segment(name: string): string {
  const safe = encodeURIComponent(name);
  return safe === '.' || safe === '..' ? safe.replaceAll('.', '%2E') : safe;
}
