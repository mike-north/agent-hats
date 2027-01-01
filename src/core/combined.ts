import type { Finding, HostId, LeftOutSetting, LoadedLayer } from '../types.ts';
import { HOST_IDS } from '../types.ts';
import { canonicalJson } from './hash.ts';

type Obj = Record<string, unknown>;

const isRecord = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/**
 * The settings a hat gets from the layers it builds on: those that hold something layers combine. Permission
 * rules aren't here, because loadLayer takes them out of the settings first. Any other setting only
 * works in the worn hat itself.
 */
const COMBINED: Readonly<Record<HostId, ReadonlySet<string>>> = {
  'claude-code': new Set([
    ...['hooks', 'allowedHttpHookUrls', 'httpHookAllowedEnvVars'],
    ...['enabledPlugins', 'pluginConfigs', 'extraKnownMarketplaces', 'strictKnownMarketplaces', 'blockedMarketplaces'],
    ...['remoteControlAtStartup', 'disableRemoteControl'],
    ...['mcpServers', 'allowedMcpServers', 'deniedMcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'enableAllProjectMcpServers'],
    ...['model', 'effortLevel', 'modelSettings', 'maxEffortLevel', 'availableModels', 'fallbackModel', 'modelOverrides'],
    ...['skillOverrides', 'disableBundledSkills', 'disableSkillShellExecution'],
    'env',
  ]),
  codex: new Set([
    ...['hooks', 'plugins', 'marketplaces', 'skills', 'agents'],
    ...['mcp_servers', 'mcp_oauth_credentials_store', 'mcp_oauth_callback_port', 'mcp_oauth_callback_url'],
    ...['model', 'model_reasoning_effort', 'plan_mode_reasoning_effort'],
  ]),
};

/** `shell_environment_policy` also says what a command inherits, which isn't a variable. */
const isCombined = (host: HostId, path: readonly string[]): boolean =>
  COMBINED[host].has(path[0]!) || (host === 'codex' && path[0] === 'shell_environment_policy' && path[1] === 'set');

const SANDBOX: Readonly<Record<HostId, ReadonlySet<string>>> = {
  'claude-code': new Set(['sandbox']),
  codex: new Set(['sandbox_mode', 'sandbox_workspace_write', 'permissions', 'default_permissions', 'windows.sandbox']),
};

/**
 * Settings that work only whole, with the keys they need (`*` is any name). Over one without, Claude ignores the
 * whole settings file, permission rules included, and Codex doesn't start. A session that changes part of a
 * layer's leaves the hat with just that part.
 */
const WHOLE: Readonly<Record<HostId, readonly { at: readonly string[]; needs: readonly string[] }[]>> = {
  'claude-code': [
    { at: ['statusLine'], needs: ['type', 'command'] },
    { at: ['subagentStatusLine'], needs: ['type', 'command'] },
    { at: ['fileSuggestion'], needs: ['type', 'command'] },
    { at: ['spinnerVerbs'], needs: ['mode', 'verbs'] },
    { at: ['sandbox', 'ripgrep'], needs: ['command'] },
  ],
  codex: [
    { at: ['model_providers', '*', 'auth'], needs: ['command'] },
    { at: ['model_providers', '*'], needs: ['name'] },
    ...['exporter', 'trace_exporter', 'metrics_exporter'].map((kind) => ({ at: ['otel', kind, '*'], needs: ['endpoint', 'protocol'] })),
  ],
};

/** Codex settings that name an entry of a table. Codex doesn't start when the entry isn't there. */
const NAMES_ENTRY = { model_provider: 'model_providers', default_permissions: 'permissions', profile: 'profiles' } as const;

interface Leaf {
  path: string[];
  value: unknown;
}

/** Every value that isn't a table with something in it. */
function leaves(settings: Readonly<Obj>, at: readonly string[] = []): Leaf[] {
  return Object.entries(settings).flatMap(([key, value]) => {
    const path = [...at, key];
    return isRecord(value) && Object.keys(value).length > 0 ? leaves(value, path) : [{ path, value }];
  });
}

function valueAt(settings: Readonly<Obj> | undefined, path: readonly string[]): unknown {
  let value: unknown = settings;
  for (const key of path) value = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  return value;
}

/** The settings without what isn't combined. A table that is empty after that goes too. */
function combinedPart(host: HostId, settings: Readonly<Obj>, at: readonly string[] = []): Obj {
  return Object.fromEntries(
    Object.entries(settings).flatMap(([key, value]) => {
      const path = [...at, key];
      if (!isRecord(value) || Object.keys(value).length === 0) return isCombined(host, path) ? [[key, value]] : [];
      const kept = combinedPart(host, value, path);
      return Object.keys(kept).length > 0 ? [[key, kept]] : [];
    }),
  );
}

const isSingle = (value: unknown): boolean => value !== undefined && !isRecord(value) && !Array.isArray(value);

/** Whether the worn hat has all a layer's value would bring: a single value of its own, the same value, or every entry of the list. */
function covers(own: unknown, value: unknown): boolean {
  if (isSingle(value) && isSingle(own)) return true;
  if (Array.isArray(value) && Array.isArray(own)) {
    const has = new Set(own.map(canonicalJson));
    return value.every((entry) => has.has(canonicalJson(entry)));
  }
  return own !== undefined && canonicalJson(own) === canonicalJson(value);
}

function without(settings: Readonly<Obj>, [key, ...rest]: readonly string[]): Obj {
  const { [key!]: value, ...others } = settings;
  const kept = rest.length > 0 && isRecord(value) ? without(value, rest) : {};
  return Object.keys(kept).length > 0 ? { ...others, [key!]: kept } : others;
}

/** The paths in `settings` that fit one with `*` in it. */
function matches(settings: Readonly<Obj>, pattern: readonly string[]): string[][] {
  return pattern.reduce<string[][]>((paths, part) => paths.flatMap((path) => {
    const at = valueAt(settings, path);
    return (part === '*' ? Object.keys(isRecord(at) ? at : {}) : [part]).map((key) => [...path, key]);
  }), [[]]).filter((path) => isRecord(valueAt(settings, path)));
}

/** What the worn hat sets that needs something left out of a layer: a part of a setting is dropped, and the rest is reported. */
function needingLayers(host: HostId, worn: LoadedLayer, lower: readonly LoadedLayer[]): { settings: Obj; findings: Finding[] } {
  let settings: Obj = { ...worn.settings[host] };
  const findings: Finding[] = [];
  /** The nearest layer with something at a path that isn't combined. */
  const source = (path: readonly string[]): string | undefined => lower.findLast((layer) => valueAt(layer.settings[host], path) !== undefined)?.name;
  const say = (path: string, message: string) => findings.push({ severity: 'soft', code: 'setting-needs-layer', message, host, layer: worn.name, path });
  for (const { at, needs } of WHOLE[host]) {
    for (const path of matches(settings, at)) {
      // The only built-in provider that Codex lets a config adjust. It takes no name.
      if (host === 'codex' && path.length === 2 && path[1] === 'amazon-bedrock') continue;
      const from = needs.filter((key) => valueAt(settings, [...path, key]) === undefined).map((key) => source([...path, key])).find((name) => name !== undefined);
      if (from === undefined) continue;
      const name = path.join('.');
      settings = without(settings, path);
      say(name, `${worn.name} sets only part of ${name} for ${host}, and the rest is in ${from}. Taking it from a layer isn't supported yet, and ${host === 'codex' ? "Codex doesn't start" : 'Claude ignores all its settings'} over a part, so ${name} is left out. To have it, set all of it in ${worn.name}.`);
    }
  }
  if (host === 'codex') {
    const stops = (path: string, from: string, set: string, needed: string) =>
      say(path, `Codex won't start with ${worn.name}: it sets ${set}, but ${needed} is in ${from}, and taking that from a layer isn't supported yet. Set ${needed} in ${worn.name} too.`);
    for (const [key, table] of Object.entries(NAMES_ENTRY)) {
      const name = settings[key];
      if (typeof name !== 'string' || valueAt(settings, [table, name]) !== undefined) continue;
      const from = source([table, name]);
      if (from !== undefined) stops(key, from, `${key} to ${name}`, `${table}.${name}`);
    }
    const from = settings.permissions !== undefined && settings.default_permissions === undefined ? source(['default_permissions']) : undefined;
    if (from !== undefined) stops('permissions', from, 'permissions', 'default_permissions');
  }
  return { settings, findings };
}

/**
 * Takes what isn't combined out of every layer below the worn hat, which is the last of `layers`. `leftOut` lists
 * all of it. The findings skip what a session saved in a lower hat, and what the worn hat has or replaces anyway.
 */
export function combinedSettings(layers: readonly LoadedLayer[]): { layers: LoadedLayer[]; leftOut: LeftOutSetting[]; findings: Finding[] } {
  const leftOut: LeftOutSetting[] = [];
  const findings: Finding[] = [];
  const worn = layers.at(-1);
  const hasPrompt = (host: HostId): boolean => layers.some(({ systemPrompt: text }) => `${text?.shared ?? ''}${text?.[host] ?? ''}`.trim() !== '');
  const result = layers.map((layer) => {
    if (layer === worn) {
      const own = { ...layer.settings };
      for (const host of HOST_IDS) {
        const needing = needingLayers(host, layer, layers.slice(0, -1));
        own[host] = needing.settings;
        findings.push(...needing.findings);
      }
      return { ...layer, settings: own };
    }
    const settings = { ...layer.settings };
    const session = { ...layer.sessionSettings };
    for (const host of HOST_IDS) {
      const found = new Map<string, { path: string; session: boolean; told: boolean }>();
      for (const { path, value } of leaves(layer.settings[host])) {
        if (isCombined(host, path)) continue;
        const name = path.slice(0, 2).join('.');
        const bySession = valueAt(layer.sessionSettings?.[host], path) !== undefined && valueAt(layer.writtenSettings?.[host], path) === undefined;
        // A system prompt takes the place of these, whoever sets them (system-prompt.ts).
        const replaced = (name === 'outputStyle' || name === 'developer_instructions') && hasPrompt(host);
        const told = !bySession && !replaced && !covers(valueAt(worn?.settings[host], path), value);
        const prior = found.get(name);
        found.set(name, { path: name, session: bySession && prior?.session !== false, told: told || prior?.told === true });
      }
      if (found.size === 0) continue;
      const all = [...found.values()];
      leftOut.push(...all.map(({ path, session: saved }) => ({ host, layer: layer.name, path, ...(saved ? { session: true as const } : {}) })));
      const told = all.filter((entry) => entry.told).map((entry) => entry.path);
      if (told.length > 0) {
        const sandbox = told.some((path) => SANDBOX[host].has(path) || SANDBOX[host].has(path.split('.')[0]!)) ? ` So sandbox rules from ${layer.name} don't apply.` : '';
        const provider = told.includes('model_provider') ? ' So Codex asks its default provider for the model.' : '';
        findings.push({
          severity: 'soft',
          code: 'setting-not-combined',
          message: `${layer.name} sets ${told.join(', ')} for ${host}, which ${worn!.name} doesn't get: taking ${told.length === 1 ? 'this setting' : 'these settings'} from a layer isn't supported yet.${sandbox}${provider} To have ${told.length === 1 ? 'it' : 'them'}, set ${told.length === 1 ? 'it' : 'them'} in ${worn!.name}.`,
          host,
          layer: layer.name,
        });
      }
      settings[host] = combinedPart(host, layer.settings[host]);
      if (session[host] !== undefined) session[host] = combinedPart(host, session[host]);
    }
    return { ...layer, settings, ...(layer.sessionSettings === undefined ? {} : { sessionSettings: session }) };
  });
  return { layers: result, leftOut, findings };
}
