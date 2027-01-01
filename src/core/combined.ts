import type { Finding, HostId, LeftOutSetting, LoadedLayer } from '../types.ts';
import { HOST_IDS } from '../types.ts';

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
    ...['mcpServers', 'allowedMcpServers', 'deniedMcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'enableAllProjectMcpServers'],
    ...['model', 'effortLevel', 'modelSettings'],
    ...['env', 'skillOverrides'],
  ]),
  codex: new Set(['hooks', 'plugins', 'marketplaces', 'mcp_servers', 'skills', 'model', 'model_reasoning_effort']),
};

function isCombined(host: HostId, path: readonly string[], value: unknown): boolean {
  if (COMBINED[host].has(path[0]!)) return true;
  if (host !== 'codex') return false;
  // `agents` also holds limits for all subagents, and `shell_environment_policy` what a command inherits.
  return (path[0] === 'agents' && (path.length > 2 || isRecord(value))) || (path[0] === 'shell_environment_policy' && path[1] === 'set');
}

const SANDBOX: Readonly<Record<HostId, ReadonlySet<string>>> = {
  'claude-code': new Set(['sandbox']),
  codex: new Set(['sandbox_mode', 'sandbox_workspace_write', 'permissions', 'default_permissions']),
};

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
      if (!isRecord(value) || Object.keys(value).length === 0) return isCombined(host, path, value) ? [[key, value]] : [];
      const kept = combinedPart(host, value, path);
      return Object.keys(kept).length > 0 ? [[key, kept]] : [];
    }),
  );
}

const isSingle = (value: unknown): boolean => value !== undefined && !isRecord(value) && !Array.isArray(value);

/**
 * Takes what isn't combined out of every layer below the worn hat, which is the last of `layers`. `leftOut` lists
 * all of it. The findings skip what a session saved in a lower hat, and a single value that the worn hat sets anyway.
 */
export function combinedSettings(layers: readonly LoadedLayer[]): { layers: LoadedLayer[]; leftOut: LeftOutSetting[]; findings: Finding[] } {
  const leftOut: LeftOutSetting[] = [];
  const findings: Finding[] = [];
  const worn = layers.at(-1);
  const result = layers.map((layer) => {
    if (layer === worn) return layer;
    const settings = { ...layer.settings };
    const session = { ...layer.sessionSettings };
    for (const host of HOST_IDS) {
      const found = new Map<string, { path: string; session: boolean; told: boolean }>();
      for (const { path, value } of leaves(layer.settings[host])) {
        if (isCombined(host, path, value)) continue;
        const name = path.slice(0, 2).join('.');
        const bySession = valueAt(layer.sessionSettings?.[host], path) !== undefined && valueAt(layer.writtenSettings?.[host], path) === undefined;
        const told = !bySession && !(isSingle(value) && isSingle(valueAt(worn?.settings[host], path)));
        const prior = found.get(name);
        found.set(name, { path: name, session: bySession && prior?.session !== false, told: told || prior?.told === true });
      }
      if (found.size === 0) continue;
      const all = [...found.values()];
      leftOut.push(...all.map(({ path, session: saved }) => ({ host, layer: layer.name, path, ...(saved ? { session: true as const } : {}) })));
      const told = all.filter((entry) => entry.told).map((entry) => entry.path);
      if (told.length > 0) {
        const sandbox = told.some((path) => SANDBOX[host].has(path.split('.')[0]!)) ? ` So sandbox rules from ${layer.name} don't apply.` : '';
        findings.push({
          severity: 'soft',
          code: 'setting-not-combined',
          message: `${layer.name} sets ${told.join(', ')} for ${host}, which ${worn!.name} doesn't get: taking ${told.length === 1 ? 'this setting' : 'these settings'} from a layer isn't supported yet.${sandbox} To have ${told.length === 1 ? 'it' : 'them'}, set ${told.length === 1 ? 'it' : 'them'} in ${worn!.name}.`,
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
