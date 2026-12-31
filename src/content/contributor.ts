/**
 * The content contributor: a hat's own skills, subagents, commands, hooks and MCP servers, put in the
 * compiled root where a person's own would be. A session treats them exactly like user-level
 * configuration, plain names and the host's own precedence against the project included.
 *
 * | | Claude Code | Codex |
 * | --- | --- | --- |
 * | skills/ | skills/<name>/ | skills/<name>/ |
 * | agents/*.md | agents/<name>.md | agents/<name>.toml |
 * | commands/ | commands/ | none (soft finding) |
 * | hooks/ | settings.json `hooks` | config.toml `[hooks]` |
 * | .mcp.json | agent-hats/mcp-servers.json, copied into .claude.json at launch | config.toml `[mcp_servers]` |
 *
 * When layers bring the same name, the merge rule every other part of a hat follows applies: the later
 * layer wins, whole item, with a soft finding unless the profile's own folder settled it. Hooks add up.
 */
import { join } from 'node:path';
import type { BuildContributor, ContributorContext, ContributorResult, FileChange, Finding, LoadedLayer } from '../types.ts';
import { codexAgentToml, codexHooks, codexMcpServer } from './codex.ts';
import { isRecord, readLayerItems, type AgentItem, type LayerItems, type LayerItemsByHost, type NamedItem } from './items.ts';
import { CLAUDE_MCP_FILE, contentDir, segment } from './paths.ts';

export function createContentContributor(): BuildContributor {
  // Reading covers both hosts at once, so each layer is read once per build.
  const read = new WeakMap<LoadedLayer, Promise<LayerItemsByHost | undefined>>();
  return {
    name: 'content',
    async contribute(ctx) {
      const findings: Finding[] = [];
      const layers: LayerItems[] = [];
      for (const layer of ctx.profile.layers) {
        let pending = read.get(layer);
        if (pending === undefined) {
          pending = readLayerItems(layer);
          read.set(layer, pending);
        }
        const items = await pending;
        findings.push(...(items?.findings ?? []).filter((f) => f.host === ctx.host));
        const own = items?.hosts[ctx.host];
        if (own !== undefined) layers.push(own);
      }
      const result = placeContent(ctx, layers);
      return { ...result, findings: [...findings, ...(result.findings ?? [])] };
    },
  };
}

interface Worn<T> {
  item: T;
  layer: LoadedLayer;
  what: string;
}

/** Items by name, the later layer winning. Names that differ only in case share a file on some disks, so they clash too. */
class Wardrobe<T extends { name: string }> {
  readonly #items = new Map<string, Worn<T>>();
  readonly #clash: (winner: Worn<T>, loser: Worn<T>) => void;

  constructor(clash: (winner: Worn<T>, loser: Worn<T>) => void) {
    this.#clash = clash;
  }

  add(what: string, item: T, layer: LoadedLayer): void {
    const key = item.name.toLowerCase();
    const next = { item, layer, what };
    const previous = this.#items.get(key);
    if (previous !== undefined) this.#clash(next, previous);
    this.#items.delete(key);
    this.#items.set(key, next);
  }

  get worn(): Worn<T>[] {
    return [...this.#items.values()];
  }
}

function placeContent(ctx: ContributorContext, layers: readonly LayerItems[]): ContributorResult {
  const { host, rootDir } = ctx;
  const findings: Finding[] = [];
  const changes: FileChange[] = [];
  const soft = (layer: LoadedLayer, path: string) => (code: string, message: string): void => {
    findings.push({ severity: 'soft', code, message: `${layer.name}: ${message}`, host, layer: layer.name, path });
  };
  const clash = (winner: Worn<{ name: string }>, loser: Worn<{ name: string }>): void => {
    if (winner.layer === loser.layer) {
      soft(winner.layer, winner.item.name)('hat-content-duplicate', `has ${loser.what} ${loser.item.name} and ${winner.what} ${winner.item.name}; only one can load, and the second is used`);
    } else if (winner.layer.kind !== 'profile') {
      soft(winner.layer, winner.item.name)('hat-content-replaced', `its ${winner.what} ${winner.item.name} replaces the ${loser.what} ${loser.item.name} from ${loser.layer.name}, which was put on earlier`);
    }
  };
  const write = (path: string, content: string | Uint8Array, mode?: number): void => {
    changes.push({ type: 'write', path: `${rootDir}/${path}`, content, ...(mode === undefined ? {} : { mode }) });
  };

  const skills = new Wardrobe<NamedItem>(clash);
  const agents = new Wardrobe<AgentItem>(clash);
  const servers = new Wardrobe<{ name: string; server: Readonly<Record<string, unknown>> }>(clash);
  const hooks: Record<string, unknown[]> = {};
  for (const items of layers) {
    const { layer } = items;
    // Commands first: Claude Code runs a skill over a command of the same name, so within a layer the skill stays.
    if (host === 'claude-code') for (const command of items.commands) skills.add('command', command, layer);
    else if (items.commands.length > 0) {
      soft(layer, 'commands')('codex-commands-not-loaded', `Codex has no custom commands, so ${items.commands.map((c) => c.name).join(', ')} won't be there. Make them skills to have them in both`);
    }
    for (const skill of items.skills) {
      if (host === 'claude-code' && /^(synced|anthropic-skills(:.*)?)$/i.test(skill.name)) {
        soft(layer, `skills/${skill.name}`)('skill-name-reserved', `Claude Code keeps the skill name ${skill.name} for itself and won't load this one; rename it`);
      }
      skills.add('skill', skill, layer);
    }
    for (const agent of items.agents) agents.add('subagent', agent, layer);
    for (const [name, server] of Object.entries(items.mcpServers)) servers.add('MCP server', { name, server }, layer);
    const own = host === 'codex' ? codexHooks(items.hooks, soft(layer, 'hooks')) : items.hooks;
    for (const [event, groups] of Object.entries(own)) (hooks[event] ??= []).push(...groups);
    for (const file of items.support) write(`${contentDir(layer)}/${file.path}`, file.content, file.mode);
  }

  for (const { item, what } of skills.worn) {
    const base = what === 'command' ? 'commands' : `skills/${segment(item.name)}`;
    for (const file of item.files) write(`${base}/${file.path}`, file.content, file.mode);
  }

  const settings: Record<string, unknown> = {};
  if (Object.keys(hooks).length > 0) settings['hooks'] = hooks;

  if (host === 'claude-code') {
    for (const { item } of agents.worn) write(`agents/${segment(item.name)}.md`, item.files[0]!.content);
    if (servers.worn.length > 0) {
      const mcpServers = Object.fromEntries(servers.worn.map(({ item }) => [item.name, item.server]));
      write(CLAUDE_MCP_FILE, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
    }
  } else {
    // A table in settings.codex.toml is written for Codex, so it stands and ours stays out of its way.
    const declared = (table: string, name: string): boolean =>
      ctx.profile.layers.some((layer) => {
        const value = layer.settings.codex[table];
        return isRecord(value) && Object.hasOwn(value, name);
      });
    for (const { item, layer } of agents.worn) {
      if (declared('agents', item.name)) continue;
      write(`agents/${segment(item.name)}.toml`, codexAgentToml(item, soft(layer, `agents/${item.files[0]!.path}`)));
    }
    const table: Record<string, unknown> = {};
    for (const { item, layer } of servers.worn) {
      if (declared('mcp_servers', item.name)) continue;
      const server = codexMcpServer(item.name, item.server, join(ctx.profileOutDir, rootDir), soft(layer, '.mcp.json'));
      if (server !== undefined) table[item.name] = server;
    }
    if (Object.keys(table).length > 0) settings['mcp_servers'] = table;
  }

  return { changes, findings, ...(Object.keys(settings).length > 0 ? { settings } : {}) };
}

