/**
 * The content contributor: a layer's own skills, subagents, commands, hooks and MCP servers, put in the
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
 * When layers bring the same name, the merge rule every other part of a layer follows applies: the later
 * layer wins, whole item, with a soft finding unless the winner builds on the other. Hooks add up.
 */
import { join } from 'node:path';
import type { BuildContributor, ContributorContext, ContributorResult, FileChange, Finding, HostId, LoadedLayer } from '../types.ts';
import { HOST_ROOT_ENV } from '../types.ts';
import type { Omits } from '../core/omit.ts';
import { settles } from '../core/load.ts';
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
      for (const layer of ctx.hat.layers) {
        let pending = read.get(layer);
        if (pending === undefined) {
          pending = readLayerItems(layer);
          read.set(layer, pending);
        }
        const items = await pending;
        findings.push(...(items?.findings ?? []).filter((f) => f.host === ctx.host));
        const own = items?.hosts[ctx.host];
        if (own !== undefined) layers.push(ctx.hat.omits?.any ? leaveOut(own, ctx.hat.omits, ctx.host) : own);
      }
      ctx.hat.omits?.looked('skills', 'agents', 'commands', 'mcpServers', `hooks:${ctx.host}`);
      const result = placeContent(ctx, layers);
      return { ...result, findings: [...findings, ...(result.findings ?? [])] };
    },
  };
}

/** A layer's items without those that a layer above it omits. */
function leaveOut(items: LayerItems, omits: Omits, host: HostId): LayerItems {
  const { name } = items.layer;
  return {
    ...items,
    skills: items.skills.filter((s) => !omits.drops(name, 'skills', ...new Set([s.name, s.alias ?? s.name, s.folder ?? s.name]))),
    commands: items.commands.filter((c) => !omits.drops(name, 'commands', c.name)),
    agents: items.agents.filter((a) => !omits.drops(name, 'agents', a.name)),
    mcpServers: Object.fromEntries(Object.entries(items.mcpServers).filter(([server]) => !omits.drops(name, 'mcpServers', server))),
    hooks: withoutHooks(items.hooks, items.layer, omits, host),
  };
}

/** A hook is named by its entry, as the layer has it or as the built settings do. */
function withoutHooks(hooks: LayerItems['hooks'], layer: LoadedLayer, omits: Omits | undefined, host: HostId): LayerItems['hooks'] {
  if (!omits?.any) return hooks;
  const placed = `\${${HOST_ROOT_ENV[host]}}/${contentDir(layer)}`;
  const asWritten = (group: unknown): unknown => JSON.parse(JSON.stringify(group).replaceAll(placed, '${LAYER_ROOT}'));
  return Object.fromEntries(
    Object.entries(hooks)
      .map(([event, groups]) => [event, groups.filter((group) => ![group, asWritten(group)].map((g) => omits.dropsEntry(layer.name, host, ['hooks', event], g)).includes(true))] as const)
      .filter(([, groups]) => groups.length > 0),
  );
}

interface Worn<T> {
  item: T;
  layer: LoadedLayer;
  what: string;
}

/** Items by name, the later layer winning. Names that differ only in case share a file on some disks, so they clash too. */
class Wardrobe<T extends { name: string }> {
  readonly #items = new Map<string, Worn<T>>();
  readonly #clashes: { key: string; winner: Worn<T>; loser: Worn<T> }[] = [];

  add(what: string, item: T, layer: LoadedLayer): void {
    const key = item.name.toLowerCase();
    const next = { item, layer, what };
    const previous = this.#items.get(key);
    if (previous !== undefined) this.#clashes.push({ key, winner: next, loser: previous });
    this.#items.delete(key);
    this.#items.set(key, next);
  }

  get worn(): Worn<T>[] {
    return [...this.#items.values()];
  }

  /** Clashes to report: between layers, leaving out those that a layer built on both settled in the end. */
  get clashes(): { winner: Worn<T>; loser: Worn<T> }[] {
    return this.#clashes.filter(({ key, winner, loser }) => {
      const final = this.#items.get(key)!.layer;
      return winner.layer === loser.layer || !(settles(final, winner.layer) && settles(final, loser.layer));
    });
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
      soft(winner.layer, winner.item.name)('layer-content-duplicate', `has ${loser.what} ${loser.item.name} and ${winner.what} ${winner.item.name}; only one can load, and the second is used`);
    } else {
      soft(winner.layer, winner.item.name)('layer-content-replaced', `its ${winner.what} ${winner.item.name} replaces the ${loser.what} ${loser.item.name} from ${loser.layer.name}, which was put on earlier`);
    }
  };
  const write = (path: string, content: string | Uint8Array, mode?: number): void => {
    changes.push({ type: 'write', path: `${rootDir}/${path}`, content, ...(mode === undefined ? {} : { mode }) });
  };

  const skills = new Wardrobe<NamedItem>();
  const agents = new Wardrobe<AgentItem>();
  const servers = new Wardrobe<{ name: string; server: Readonly<Record<string, unknown>> }>();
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
    const own = host === 'codex' ? withoutHooks(codexHooks(items.hooks, soft(layer, 'hooks')), layer, ctx.hat.omits, host) : items.hooks;
    for (const [event, groups] of Object.entries(own)) (hooks[event] ??= []).push(...groups);
    for (const file of items.support) write(`${contentDir(layer)}/${file.path}`, file.content, file.mode);
  }

  for (const wardrobe of [skills, agents, servers]) for (const { winner, loser } of wardrobe.clashes) clash(winner, loser);

  const answersTo = new Map<string, Worn<NamedItem>>();
  for (const worn of skills.worn) {
    for (const name of new Set([worn.item.name.toLowerCase(), (worn.item.alias ?? worn.item.name).toLowerCase()])) {
      const other = answersTo.get(name);
      if (other !== undefined) soft(worn.layer, worn.item.name)('skill-name-shared', `/${name} means both its ${worn.what} ${worn.item.name} and the ${other.what} ${other.item.name} from ${other.layer.name}; Claude Code picks one`);
      answersTo.set(name, worn);
    }
  }
  const tooLong = (kind: string, name: string, layer: LoadedLayer): boolean => {
    if (segment(name).length <= 200) return false;
    findings.push({ severity: 'hard', code: 'layer-content-name-too-long', message: `${layer.name}: ${kind} name ${name.slice(0, 40)}... is too long for a file name`, host, layer: layer.name, path: kind });
    return true;
  };

  for (const { item, what, layer } of skills.worn) {
    // Claude Code calls a skill by its folder, so there the name is the folder as authored.
    if (what === 'skill' && host === 'codex' && tooLong('skill', item.name, layer)) continue;
    const base = what === 'command' ? 'commands' : `skills/${host === 'claude-code' ? item.name : segment(item.name)}`;
    for (const file of item.files) write(`${base}/${file.path}`, file.content, file.mode);
  }

  const settings: Record<string, unknown> = {};
  if (Object.keys(hooks).length > 0) settings['hooks'] = hooks;

  if (host === 'claude-code') {
    for (const { item, layer } of agents.worn) if (!tooLong('subagent', item.name, layer)) write(`agents/${segment(item.name)}.md`, item.files[0]!.content);
    if (servers.worn.length > 0) {
      const mcpServers = Object.fromEntries(servers.worn.map(({ item }) => [item.name, item.server]));
      write(CLAUDE_MCP_FILE, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
    }
  } else {
    // A table in settings.codex.toml is written for Codex. One that says where to find the subagent or
    // server (`decides`) stands in for ours; any other only adds to ours, and its values win.
    const declared = (table: string, name: string, decides: readonly string[], own: LoadedLayer): { stands: boolean; adds: Record<string, unknown>[] } => {
      const adds: Record<string, unknown>[] = [];
      let stands = false;
      for (const layer of ctx.hat.layers) {
        const tables = layer.settings.codex[table];
        const value = isRecord(tables) && Object.hasOwn(tables, name) ? tables[name] : undefined;
        if (!isRecord(value)) continue;
        adds.push(value);
        if (!decides.some((key) => value[key] !== undefined)) continue;
        stands = true;
        if (ctx.hat.layers.indexOf(layer) < ctx.hat.layers.indexOf(own)) {
          soft(own, name)('codex-table-used', `Codex gets [${table}.${name}] from ${layer.name}'s settings.codex.toml instead of this layer's ${name}, though this layer was put on later`);
        }
      }
      return { stands, adds };
    };
    const agentTables: Record<string, unknown> = {};
    for (const { item, layer } of agents.worn) {
      const { stands, adds } = declared('agents', item.name, ['config_file'], layer);
      if (stands || tooLong('subagent', item.name, layer)) continue;
      // With a table of its own, Codex no longer looks for the file by itself and would run without instructions.
      if (adds.length > 0) agentTables[item.name] = { config_file: `agents/${segment(item.name)}.toml` };
      // The file's description would beat the table's, so the table's goes in the file.
      const described = adds.findLast((table) => typeof table['description'] === 'string');
      const agent = described === undefined ? item : { ...item, frontmatter: { ...item.frontmatter, description: described['description'] } };
      write(`agents/${segment(item.name)}.toml`, codexAgentToml(agent, soft(layer, `agents/${item.files[0]!.path}`)));
    }
    if (Object.keys(agentTables).length > 0) settings['agents'] = agentTables;
    const table: Record<string, unknown> = {};
    for (const { item, layer } of servers.worn) {
      const { stands, adds } = declared('mcp_servers', item.name, ['command', 'url'], layer);
      if (stands) continue;
      const server = codexMcpServer(item.name, item.server, join(ctx.hatOutDir, rootDir), soft(layer, '.mcp.json'));
      if (server !== undefined) table[item.name] = adds.reduce(without, server);
      else if (ctx.hat.layers.some((l) => declares(l, item.name))) {
        const message = `${layer.name}: [mcp_servers.${item.name}] in settings.codex.toml has no command or url, and Codex can't take ${item.name} from .mcp.json, so Codex would refuse to start. Remove that table or complete it`;
        findings.push({ severity: 'hard', code: 'codex-mcp-incomplete', message, host, layer: layer.name, path: item.name });
      }
    }
    if (Object.keys(table).length > 0) settings['mcp_servers'] = table;
  }

  return { changes, findings, ...(Object.keys(settings).length > 0 ? { settings } : {}) };
}


/** Whether a layer as written has a table for the server. What only a session set is left out of the build when it can't work. */
function declares(layer: LoadedLayer, server: string): boolean {
  const tableIn = (settings: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> => {
    const servers = settings?.['mcp_servers'];
    const table = isRecord(servers) && Object.hasOwn(servers, server) ? servers[server] : undefined;
    return isRecord(table) ? table : {};
  };
  const session = tableIn(layer.sessionSettings?.codex);
  return Object.keys(tableIn(layer.settings.codex)).some((key) => !Object.hasOwn(session, key));
}

/** `ours` minus what `theirs` sets, so merging the two never overrides or doubles a value of theirs. */
function without(ours: Record<string, unknown>, theirs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ours)) {
    if (!Object.hasOwn(theirs, key)) out[key] = value;
    else if (isRecord(value) && isRecord(theirs[key])) out[key] = without(value, theirs[key]);
  }
  return out;
}
