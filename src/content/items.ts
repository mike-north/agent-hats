/**
 * A layer's own content, one item at a time: which skills, commands, subagents, hooks, MCP servers and
 * supporting files a layer folder holds, in one host's form.
 */
import { LAYER_ROOT_OF_REF, LAYER_ROOT_REF, PLUGIN_ROOT_REF, SHARED_LOCAL_FILE, contentDir } from './paths.ts';
import { isTemplate, TEMPLATE_SUFFIX } from '../core/templates.ts';
import { parseFrontmatter, splitFrontmatter } from '../core/frontmatter.ts';
import { projectPlugin } from '../plugins/project.ts';
import { readTree, TreeError, treeText, type Tree, type TreeFile } from '../plugins/tree.ts';
import type { Finding, HostId, LoadedLayer } from '../types.ts';
import { HOST_ROOT_ENV } from '../types.ts';

/** Top-level entries of a layer folder that this module reads. */
export const CONTENT_ENTRIES: readonly string[] = ['skills', 'agents', 'commands', 'hooks', 'scripts', '.mcp.json', SHARED_LOCAL_FILE];

export interface NamedItem {
  /** The name the host knows it by. Two items of one name can't both load. */
  name: string;
  /** A second name the host answers to (Claude Code: a skill's frontmatter name, when its folder has another). */
  alias?: string;
  /** A skill's folder, when that isn't its name. */
  folder?: string;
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

  const soft = (code: string, message: string, path: string, only: readonly HostId[] = BOTH_HOSTS): void => {
    for (const host of only) findings.push({ severity: 'soft', code, message: `${layer.name}: ${message}`, host, layer: layer.name, path });
  };

  let tree: Tree;
  try {
    tree = await readTree(layer.dir, {
      onSkipDir: (rel) => {
        if (rel.endsWith('/node_modules')) soft('layer-dependencies-not-installed', `${rel} is not installed; bundle what needs it into one file`, rel);
      },
      skip: (rel) => !CONTENT_ENTRIES.some((top) => rel === top || rel.startsWith(`${top}/`)),
    });
  } catch (error) {
    if (!(error instanceof TreeError)) throw error;
    hard('layer-content-unreadable', error.message, error.path);
    return { hosts, findings };
  }
  const compiled = new Set([...(layer.templates?.keys() ?? [])].map((path) => `${path}${TEMPLATE_SUFFIX}`));
  tree = tree.map((file) => {
    if (!compiled.has(file.path)) {
      if (isTemplate(file.path) && /^(skills|agents|commands)\//.test(file.path)) hard('template-not-compiled', `${file.path} is in a linked folder, where templates aren't compiled; put the folder itself in the layer`, file.path);
      return file;
    }
    const path = file.path.slice(0, -TEMPLATE_SUFFIX.length);
    return { ...file, path, content: new TextEncoder().encode(layer.templates!.get(path)!) };
  });
  let added: Record<string, unknown> | undefined;
  const local = tree.find((file) => file.path === SHARED_LOCAL_FILE);
  if (local !== undefined) {
    tree = tree.filter((file) => file !== local);
    added = jsonObject(decode(local.content));
    const wrong = localProblem(added);
    if (wrong !== undefined) {
      hard('layer-local-invalid', `${SHARED_LOCAL_FILE} ${wrong}; repair it, or delete it to lose what sessions added there`, SHARED_LOCAL_FILE);
      return { hosts, findings };
    }
    tree = withLocal(tree, '.mcp.json', 'mcpServers', added!);
  }
  if (tree.length === 0 && added === undefined) return findings.length > 0 ? { hosts, findings } : undefined;
  for (const path of ignoredFiles(tree)) soft('layer-content-ignored', `${path} is not something either host loads from there, so it is left out`, path);

  // With nothing but what sessions added there is no plugin to project.
  const projected = tree.length === 0 ? { hosts: { 'claude-code': [], codex: [] } as Record<HostId, Tree | undefined> } : await projectPlugin({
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
    // After the projection, which makes hooks.json from hooks/claude.yaml.
    const placed = withLocal(files, 'hooks/hooks.json', 'hooks', added ?? {}).map((file) => resolveLayerRoot(file, layer, host));
    for (const file of placed) {
      if (!isTextFile(file.path) || !PLUGIN_ROOT_REF.test(decode(file.content))) continue;
      const runs = file.path === 'hooks/hooks.json' || file.path === '.mcp.json';
      const message = `${file.path} uses CLAUDE_PLUGIN_ROOT, which isn't set for a layer's own content; use \${LAYER_ROOT}, the folder that holds this layer's hooks/ and scripts/`;
      if (runs) problem('plugin-root-in-layer', message, file.path);
      else soft('plugin-root-in-layer', message, file.path, [host]);
    }
    if (JSON.stringify(layer.settings[host]).search(LAYER_ROOT_REF) >= 0) {
      const instead = host === 'claude-code' ? `\${CLAUDE_CONFIG_DIR}/${contentDir(layer)}` : `\${CODEX_HOME}/${contentDir(layer)}`;
      soft('layer-root-in-settings', `LAYER_ROOT isn't replaced in settings; in a command, write ${instead}`, 'settings', [host]);
    }
    hosts[host] = {
      layer,
      skills: skillItems(placed, host, (code, message, path) => soft(code, message, path, [host])),
      commands: under(placed, 'commands')
        .filter((file) => file.path.endsWith('.md'))
        .map((file) => ({ name: file.path.slice(0, -'.md'.length).replaceAll('/', ':'), files: [file] })),
      agents: agentItems(placed, problem),
      hooks: hookGroups(placed, problem, (code, message, path) => soft(code, message, path, [host])),
      mcpServers: mcpServers(placed, problem),
      support: placed.filter((file) => /^(hooks|scripts)\//.test(file.path) && file.path !== 'hooks/hooks.json'),
    };
  }
  return { hosts, findings };
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined; // The parser's own message can quote a secret from the file.
  }
}

function localProblem(added: Record<string, unknown> | undefined): string | undefined {
  if (added === undefined) return 'is not a JSON object';
  const { mcpServers: servers = {}, hooks = {} } = added;
  if (!isRecord(servers) || !isRecord(hooks) || Object.values(hooks).some((groups) => !Array.isArray(groups))) return 'must hold "mcpServers" by name and lists of "hooks" by event';
  for (const [name, server] of Object.entries(servers)) {
    const wrong = isRecord(server) ? serverProblem(name, server) : 'is not an object';
    if (wrong !== undefined) return `has a server ${name} that ${wrong}`;
  }
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown[]>)) {
    const wrong = groups.map(hookGroupProblem).find((message) => message !== undefined);
    if (wrong !== undefined) return `has a ${event} entry that ${wrong}`;
  }
  return undefined;
}

/** The tree with what sessions added put into one of the files someone writes: a server takes the place of one of its name, hooks add up. */
function withLocal(tree: Tree, path: string, key: 'mcpServers' | 'hooks', added: Record<string, unknown>): Tree {
  if (!isRecord(added[key])) return tree;
  const file = tree.find((f) => f.path === path);
  const json = file === undefined ? {} : jsonObject(decode(file.content));
  if (json === undefined || (json[key] !== undefined && !isRecord(json[key]))) return tree; // Reported when that file is read.
  const all: Record<string, unknown> = { ...(json[key] as Record<string, unknown> | undefined) };
  for (const [name, value] of Object.entries(added[key])) {
    const prior = all[name];
    all[name] = key === 'hooks' && Array.isArray(prior) && Array.isArray(value) ? [...prior, ...value] : value;
  }
  const content = new TextEncoder().encode(JSON.stringify({ ...json, [key]: all }));
  return [...tree.filter((f) => f !== file), { ...file, path, content }];
}

/** `${LAYER_ROOT}` becomes the folder that holds the layer's hooks/ and scripts/ in the compiled root. */
function resolveLayerRoot(file: TreeFile, layer: LoadedLayer, host: HostId): TreeFile {
  if (!isTextFile(file.path)) return file;
  const text = decode(file.content);
  const root = (name: string): string => `\${${HOST_ROOT_ENV[host]}}/${contentDir({ name })}`;
  const next = text.replace(LAYER_ROOT_REF, () => root(layer.name)).replace(LAYER_ROOT_OF_REF, (_, name: string) => root(name));
  return next === text ? file : { ...file, content: new TextEncoder().encode(next) };
}

function isTextFile(path: string): boolean {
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

/** Files of a content folder that no host loads. Notes and dotfiles are expected there, so they aren't listed. */
function ignoredFiles(tree: Tree): string[] {
  return tree
    .filter(({ path, content }) => {
      const base = path.slice(path.lastIndexOf('/') + 1);
      if (base.startsWith('.') || /^readme(\.\w+)?$/i.test(base)) return false;
      if (path.startsWith('skills/')) return !path.slice('skills/'.length).includes('/');
      if (path.startsWith('commands/')) return !path.endsWith('.md');
      if (path.startsWith('agents/')) return !path.endsWith('.md') || splitFrontmatter(decode(content)).front === undefined;
      return false;
    })
    .map((file) => file.path);
}

/** Codex skips a skill whose name is longer. */
const CODEX_SKILL_NAME_LIMIT = 64;

function skillItems(tree: Tree, host: HostId, soft: (code: string, message: string, path: string) => void): NamedItem[] {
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
    const text = treeText(files, 'SKILL.md');
    const path = `skills/${folder}`;
    if (text === undefined) soft('layer-skill-incomplete', `${path} has no SKILL.md, so it isn't a skill`, path);
    let data: Record<string, unknown> = {};
    try {
      data = frontmatterOf(text ?? '')?.data ?? {};
    } catch {
      // The projection has already reported frontmatter it can't read.
    }
    const declared = typeof data['name'] === 'string' && data['name'].trim() !== '' ? data['name'].trim() : folder;
    // Claude Code calls a user's skill by its folder, and by its frontmatter name too when that differs.
    if (host === 'claude-code') return declared === folder ? { name: folder, files } : { name: folder, alias: declared, files };
    // Codex knows only the frontmatter name.
    if (text !== undefined && (typeof data['description'] !== 'string' || data['description'].trim() === '')) {
      soft('codex-skill-not-loaded', `Codex won't load ${path}, because its SKILL.md has no description in its frontmatter`, path);
    } else if ([...declared].length > CODEX_SKILL_NAME_LIMIT) {
      soft('codex-skill-not-loaded', `Codex won't load ${path}, because its name is longer than ${CODEX_SKILL_NAME_LIMIT} characters`, path);
    }
    return { name: declared, ...(declared === folder ? {} : { folder }), files };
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
      problem('layer-agent-invalid', `${path}: frontmatter is not valid YAML (${(error as Error).message.split('\n')[0]})`, path);
      continue;
    }
    if (parsed === undefined) continue; // Notes beside the agents, which both hosts ignore.
    const { name, description } = parsed.data;
    if (typeof name !== 'string' || name.trim() === '' || typeof description !== 'string' || description.trim() === '') {
      problem('layer-agent-invalid', `${path} needs a name and a description in its frontmatter`, path);
      continue;
    }
    items.push({ name: name.trim(), files: [file], frontmatter: parsed.data, body: parsed.body });
  }
  return items;
}

function hookGroups(tree: Tree, problem: (code: string, message: string, path: string) => void, soft: typeof problem): Record<string, readonly unknown[]> {
  const path = 'hooks/hooks.json';
  const parsed = parseObject(tree, path, problem);
  if (parsed === undefined) return {};
  const hooks = parsed['hooks'] ?? {};
  if (!isRecord(hooks) || Object.values(hooks).some((groups) => !Array.isArray(groups))) {
    problem('layer-hooks-invalid', `${path}: "hooks" must map each event to a list`, path);
    return {};
  }
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown[]>)) {
    const wrong = groups.map(hookGroupProblem).find((message) => message !== undefined);
    if (wrong !== undefined) {
      problem('layer-hooks-invalid', `${path}: a ${event} entry ${wrong}`, path);
      return {};
    }
    const handlers = (groups as { hooks: Record<string, unknown>[] }[]).flatMap((group) => group.hooks);
    const unknown = new Set(handlers.flatMap((handler) => Object.keys(handler).filter((key) => !KNOWN_HOOK_FIELDS.has(key))));
    if (unknown.size > 0) soft('layer-hook-field-unknown', `${path}: a ${event} hook sets ${[...unknown].join(', ')}, which agent-hats can't check. If the host rejects it, the hook or the host's whole settings file is ignored`, path);
  }
  return hooks as Record<string, readonly unknown[]>;
}

/** The shapes both hosts insist on. One wrong hook can stop a host from reading the whole settings file. */
export function hookGroupProblem(group: unknown): string | undefined {
  if (!isRecord(group) || !Array.isArray(group['hooks'])) return 'needs a "hooks" list';
  if (group['matcher'] !== undefined && typeof group['matcher'] !== 'string') return 'has a matcher that is not text';
  for (const handler of group['hooks']) {
    if (!isRecord(handler) || typeof handler['type'] !== 'string') return 'has a hook without a type';
    const type = handler['type'];
    const required = Object.hasOwn(REQUIRED_BY_HOOK_TYPE, type) ? REQUIRED_BY_HOOK_TYPE[type]! : undefined;
    if (required === undefined) return `has a hook of type ${type}, which is not one of ${Object.keys(REQUIRED_BY_HOOK_TYPE).join(', ')}`;
    for (const key of required) if (typeof handler[key] !== 'string') return `has a ${type} hook without a ${key}`;
    for (const [key, [fits, what]] of Object.entries(HOOK_FIELDS)) {
      if (handler[key] !== undefined && !fits(handler[key])) return `has a hook with a ${key} that is not ${what}`;
    }
  }
  return undefined;
}

const isText = (value: unknown): boolean => typeof value === 'string';
const isFlag = (value: unknown): boolean => typeof value === 'boolean';
const isTextList = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
const isTextMap = (value: unknown): boolean => isRecord(value) && Object.values(value).every(isText);

/**
 * What Claude Code 2.1.358 insists on. For a PreToolUse or PermissionRequest hook that breaks one of
 * these it ignores the whole settings file, deny rules included; for other events, only that hook.
 * Found by trying values, so a field that isn't here gets a soft finding.
 */
const HOOK_FIELDS: Readonly<Record<string, readonly [(value: unknown) => boolean, string]>> = {
  timeout: [(value) => typeof value === 'number' && value > 0, 'a number of seconds above 0'],
  shell: [(value) => value === 'bash' || value === 'powershell', 'bash or powershell'],
  if: [isText, 'text'],
  statusMessage: [isText, 'text'],
  model: [isText, 'text'],
  rewakeMessage: [isText, 'text'],
  rewakeSummary: [isText, 'text'],
  url: [(value) => typeof value === 'string' && URL.canParse(value), 'a full URL (a variable can follow https://, not replace it)'],
  async: [isFlag, 'true or false'],
  continueOnBlock: [isFlag, 'true or false'],
  asyncRewake: [isFlag, 'true or false'],
  once: [isFlag, 'true or false'],
  args: [isTextList, 'a list of text values'],
  allowedEnvVars: [isTextList, 'a list of text values'],
  headers: [isTextMap, 'an object of text values'],
  input: [isRecord, 'an object'],
};

const REQUIRED_BY_HOOK_TYPE: Readonly<Record<string, readonly string[]>> = {
  command: ['command'],
  http: ['url'],
  prompt: ['prompt'],
  agent: ['prompt'],
  mcp_tool: ['server', 'tool'],
};

const KNOWN_HOOK_FIELDS: ReadonlySet<string> = new Set(['type', ...Object.keys(HOOK_FIELDS), ...Object.values(REQUIRED_BY_HOOK_TYPE).flat()]);

/** What keeps a server from starting in either host. Codex would refuse its whole config over it. */
export function serverProblem(name: string, server: Record<string, unknown>): string | undefined {
  if (name === '__proto__') return 'has a name that can\'t be used';
  const { command, url, type } = server;
  if (type !== undefined && typeof type !== 'string') return 'has a type that is not text';
  if (typeof command !== 'string' && typeof url !== 'string') return 'needs a command or a url';
  if (command !== undefined && url !== undefined) return 'has both a command and a url';
  if (server['args'] !== undefined && !(Array.isArray(server['args']) && server['args'].every((arg) => typeof arg === 'string'))) return 'has args that are not a list of text values';
  if (server['cwd'] !== undefined && typeof server['cwd'] !== 'string') return 'has a cwd that is not text';
  for (const key of ['env', 'headers']) {
    const value = server[key];
    if (value === undefined) continue;
    if (!isRecord(value)) return `has ${key} that is not an object`;
    const wrong = Object.keys(value).find((inner) => typeof value[inner] !== 'string');
    if (wrong !== undefined) return `has a value for ${wrong} in ${key} that is not text; put it in quotes`;
  }
  return undefined;
}

function mcpServers(tree: Tree, problem: (code: string, message: string, path: string) => void): LayerItems['mcpServers'] {
  const path = '.mcp.json';
  const parsed = parseObject(tree, path, problem);
  if (parsed === undefined) return {};
  const servers = parsed['mcpServers'];
  if (!isRecord(servers) || Object.values(servers).some((server) => !isRecord(server))) {
    problem('layer-mcp-invalid', `${path} must hold {"mcpServers": {"<name>": {...}}}`, path);
    return {};
  }
  for (const [name, server] of Object.entries(servers as Record<string, Record<string, unknown>>)) {
    const wrong = serverProblem(name, server);
    if (wrong !== undefined) {
      problem('layer-mcp-invalid', `${path}: server ${name} ${wrong}`, path);
      return {};
    }
  }
  return servers as Record<string, Record<string, unknown>>;
}

function parseObject(tree: Tree, path: string, problem: (code: string, message: string, path: string) => void): Record<string, unknown> | undefined {
  const text = treeText(tree, path);
  if (text === undefined) return undefined;
  const parsed = jsonObject(text);
  if (parsed !== undefined) return parsed;
  problem(path === '.mcp.json' ? 'layer-mcp-invalid' : 'layer-hooks-invalid', `${path} is not a JSON object`, path);
  return undefined;
}

export function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
