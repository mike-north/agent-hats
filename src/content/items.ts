/**
 * A layer's own content, one item at a time: which skills, commands, subagents, hooks, MCP servers and
 * supporting files a hat or profile folder holds, in one host's form.
 */
import { HAT_ROOT_REF, PLUGIN_ROOT_REF, contentDir } from './paths.ts';
import { parseFrontmatter, splitFrontmatter } from '../core/frontmatter.ts';
import { projectPlugin } from '../plugins/project.ts';
import { readTree, TreeError, treeText, type Tree, type TreeFile } from '../plugins/tree.ts';
import type { Finding, HostId, LoadedLayer } from '../types.ts';
import { HOST_ROOT_ENV } from '../types.ts';

/** Top-level entries of a layer folder that this module reads. */
export const CONTENT_ENTRIES: readonly string[] = ['skills', 'agents', 'commands', 'hooks', 'scripts', '.mcp.json'];

export interface NamedItem {
  /** The name the host knows it by. */
  name: string;
  /** Files, with paths relative to the item's own folder (skills) or its kind's folder (the rest). */
  files: Tree;
}

export interface AgentItem extends NamedItem {
  frontmatter: Readonly<Record<string, unknown>>;
  body: string;
}

export interface LayerItems {
  layer: LoadedLayer;
  skills: readonly NamedItem[];
  commands: readonly NamedItem[];
  agents: readonly AgentItem[];
  /** Hook groups by event, as in Claude Code's settings.json. */
  hooks: Readonly<Record<string, readonly unknown[]>>;
  mcpServers: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** hooks/ and scripts/, which hooks and servers run. */
  support: Tree;
}

export interface LayerItemsByHost {
  hosts: Readonly<Record<HostId, LayerItems | undefined>>;
  findings: readonly Finding[];
}

const BOTH_HOSTS: readonly HostId[] = ['claude-code', 'codex'];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reads a layer's content for both hosts. Problems come back as findings, never thrown. */
export async function readLayerItems(layer: LoadedLayer): Promise<LayerItemsByHost | undefined> {
  const findings: Finding[] = [];
  const hosts: Record<HostId, LayerItems | undefined> = { 'claude-code': undefined, codex: undefined };
  const hard = (code: string, message: string, path: string, only: readonly HostId[] = BOTH_HOSTS): void => {
    for (const host of only) findings.push({ severity: 'hard', code, message: `${layer.name}: ${message}`, host, layer: layer.name, path });
  };

  let tree: Tree;
  try {
    tree = await readTree(layer.dir, {
      skip: (rel) => !CONTENT_ENTRIES.some((top) => rel === top || rel.startsWith(`${top}/`)),
    });
  } catch (error) {
    if (!(error instanceof TreeError)) throw error;
    hard('hat-content-unreadable', error.message, error.path);
    return { hosts, findings };
  }
  if (tree.length === 0) return undefined;

  const projected = await projectPlugin({
    name: layer.name,
    version: '',
    layer: layer.name,
    files: new Map(tree.map((file) => [file.path, file])),
    hosts: BOTH_HOSTS,
    findings,
    validate: false,
  });

  for (const host of BOTH_HOSTS) {
    const files = projected.hosts[host];
    if (files === undefined) continue;
    const problem = (code: string, message: string, path: string): void => hard(code, message, path, [host]);
    const placed = files.map((file) => resolveHatRoot(file, layer, host));
    for (const file of placed) {
      if (!isText(file.path) || !PLUGIN_ROOT_REF.test(decode(file.content))) continue;
      const runs = file.path === 'hooks/hooks.json' || file.path === '.mcp.json';
      const message = `${file.path} uses CLAUDE_PLUGIN_ROOT, which isn't set for a hat's own content; use \${HAT_ROOT}, the folder that holds this hat's hooks/ and scripts/`;
      if (runs) problem('plugin-root-in-hat', message, file.path);
      else findings.push({ severity: 'soft', code: 'plugin-root-in-hat', message: `${layer.name}: ${message}`, host, layer: layer.name, path: file.path });
    }
    hosts[host] = {
      layer,
      skills: skillItems(placed),
      commands: under(placed, 'commands')
        .filter((file) => file.path.endsWith('.md'))
        .map((file) => ({ name: file.path.slice(0, -'.md'.length).replaceAll('/', ':'), files: [file] })),
      agents: agentItems(placed, problem),
      hooks: hookGroups(placed, problem),
      mcpServers: mcpServers(placed, problem),
      support: placed.filter((file) => /^(hooks|scripts)\//.test(file.path) && file.path !== 'hooks/hooks.json'),
    };
  }
  return { hosts, findings };
}

/** `${HAT_ROOT}` becomes the folder that holds the layer's hooks/ and scripts/ in the compiled root. */
function resolveHatRoot(file: TreeFile, layer: LoadedLayer, host: HostId): TreeFile {
  if (!isText(file.path)) return file;
  const text = decode(file.content);
  const next = text.replace(HAT_ROOT_REF, () => `\${${HOST_ROOT_ENV[host]}}/${contentDir(layer)}`);
  return next === text ? file : { ...file, content: new TextEncoder().encode(next) };
}

function isText(path: string): boolean {
  return path === '.mcp.json' || path === 'hooks/hooks.json' || (path.endsWith('.md') && /^(skills|agents|commands)\//.test(path));
}

function under(tree: Tree, top: string): Tree {
  return tree.filter((file) => file.path.startsWith(`${top}/`)).map((file) => ({ ...file, path: file.path.slice(top.length + 1) }));
}

function frontmatterOf(text: string): { data: Record<string, unknown>; body: string } | undefined {
  const { front, body } = splitFrontmatter(text);
  if (front === undefined) return undefined;
  const data = parseFrontmatter(front);
  return { data: isRecord(data) ? data : {}, body };
}

function skillItems(tree: Tree): NamedItem[] {
  const folders = new Map<string, TreeFile[]>();
  for (const file of under(tree, 'skills')) {
    const slash = file.path.indexOf('/');
    if (slash < 0) continue;
    const folder = file.path.slice(0, slash);
    const files = folders.get(folder) ?? [];
    files.push({ ...file, path: file.path.slice(slash + 1) });
    folders.set(folder, files);
  }
  return [...folders].map(([folder, files]) => {
    // Both hosts call a skill by its frontmatter name, and by its folder when it has none.
    let name = folder;
    try {
      const declared = frontmatterOf(treeText(files, 'SKILL.md') ?? '')?.data['name'];
      if (typeof declared === 'string' && declared.trim() !== '') name = declared.trim();
    } catch {
      // The projection has already reported frontmatter it can't read.
    }
    return { name, files };
  });
}

function agentItems(tree: Tree, problem: (code: string, message: string, path: string) => void): AgentItem[] {
  const items: AgentItem[] = [];
  for (const file of under(tree, 'agents')) {
    if (!file.path.endsWith('.md')) continue;
    const path = `agents/${file.path}`;
    let parsed;
    try {
      parsed = frontmatterOf(decode(file.content));
    } catch (error) {
      problem('hat-agent-invalid', `${path}: frontmatter is not valid YAML (${(error as Error).message.split('\n')[0]})`, path);
      continue;
    }
    if (parsed === undefined) continue; // Notes beside the agents, which both hosts ignore.
    const { name, description } = parsed.data;
    if (typeof name !== 'string' || name.trim() === '' || typeof description !== 'string' || description.trim() === '') {
      problem('hat-agent-invalid', `${path} needs a name and a description in its frontmatter`, path);
      continue;
    }
    items.push({ name: name.trim(), files: [file], frontmatter: parsed.data, body: parsed.body });
  }
  return items;
}

function hookGroups(tree: Tree, problem: (code: string, message: string, path: string) => void): Record<string, readonly unknown[]> {
  const path = 'hooks/hooks.json';
  const parsed = parseObject(tree, path, problem);
  if (parsed === undefined) return {};
  const hooks = parsed['hooks'] ?? {};
  if (!isRecord(hooks) || Object.values(hooks).some((groups) => !Array.isArray(groups))) {
    problem('hat-hooks-invalid', `${path}: "hooks" must map each event to a list`, path);
    return {};
  }
  return hooks as Record<string, readonly unknown[]>;
}

function mcpServers(tree: Tree, problem: (code: string, message: string, path: string) => void): LayerItems['mcpServers'] {
  const path = '.mcp.json';
  const parsed = parseObject(tree, path, problem);
  if (parsed === undefined) return {};
  const servers = parsed['mcpServers'];
  if (!isRecord(servers) || Object.values(servers).some((server) => !isRecord(server))) {
    problem('hat-mcp-invalid', `${path} must hold {"mcpServers": {"<name>": {...}}}`, path);
    return {};
  }
  return servers as Record<string, Record<string, unknown>>;
}

function parseObject(tree: Tree, path: string, problem: (code: string, message: string, path: string) => void): Record<string, unknown> | undefined {
  const text = treeText(tree, path);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Reported below. The parser's own message can quote a secret from the file.
  }
  problem(path === '.mcp.json' ? 'hat-mcp-invalid' : 'hat-hooks-invalid', `${path} is not a JSON object`, path);
  return undefined;
}

export function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
