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
    ...['model', 'effortLevel', 'modelSettings', 'maxEffortLevel', 'availableModels', 'modelOverrides'],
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

/** The built-in providers that Codex (0.180.0) lets a config adjust. They take no `name`. */
export const ADJUSTABLE_PROVIDERS: ReadonlySet<string> = new Set(['amazon-bedrock', 'amazon-bedrock-runtime']);

/**
 * Settings that work only whole, with the keys they need (`*` is any name). Over one without, Claude ignores the
 * whole settings file, permission rules included, and Codex doesn't start. A session that changes part of a
 * layer's leaves the hat with just that part. compile.ts has the same for Codex tables that do combine.
 */
const WHOLE: Readonly<Record<HostId, readonly { at: readonly string[]; needs: readonly string[] }[]>> = {
  'claude-code': [
    { at: ['statusLine'], needs: ['type', 'command'] },
    { at: ['fileSuggestion'], needs: ['type', 'command'] },
    { at: ['spinnerVerbs'], needs: ['mode', 'verbs'] },
    { at: ['modelPicker'], needs: ['options'] },
    { at: ['sandbox', 'ripgrep'], needs: ['command'] },
  ],
  codex: [
    { at: ['model_providers', '*', 'auth'], needs: ['command'] },
    { at: ['model_providers', '*'], needs: ['name'] },
    ...['exporter', 'trace_exporter', 'metrics_exporter'].flatMap((kind) => [
      { at: ['otel', kind, 'otlp-http'], needs: ['endpoint', 'protocol'] },
      { at: ['otel', kind, 'otlp-grpc'], needs: ['endpoint'] },
    ]),
  ],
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

/**
 * The worn hat's settings without a part of one that works only whole, wherever the rest is or was; `dropped` has their
 * paths. Settings that stop Codex because what they need is in a layer stay, since they can be about the sandbox.
 */
function needingLayers(host: HostId, worn: LoadedLayer, lower: readonly LoadedLayer[]): { settings: Obj; dropped: string[][]; findings: Finding[] } {
  let settings: Obj = { ...worn.settings[host] };
  const dropped: string[][] = [];
  const findings: Finding[] = [];
  /** The nearest layer with something at a path that isn't combined. */
  const source = (path: readonly string[]): string | undefined => lower.findLast((layer) => valueAt(layer.settings[host], path) !== undefined)?.name;
  for (const { at, needs } of WHOLE[host]) {
    for (const path of matches(settings, at)) {
      if (path[0] === 'model_providers' && path.length === 2 && ADJUSTABLE_PROVIDERS.has(path[1]!)) continue;
      const missing = needs.filter((key) => valueAt(settings, [...path, key]) === undefined);
      if (missing.length === 0) continue;
      const from = missing.map((key) => source([...path, key])).find((name) => name !== undefined);
      const name = path.join('.');
      const rest = from === undefined ? `without ${missing.join(' and ')}` : `and the rest is in ${from}, which it can't be taken from yet`;
      settings = without(settings, path);
      dropped.push(path);
      findings.push({
        severity: 'soft',
        code: 'setting-incomplete',
        message: `${worn.name} sets only part of ${name} for ${host}, ${rest}. ${host === 'codex' ? "Codex doesn't start" : 'Claude ignores all its settings'} over a part, so ${name} is left out. To have it, set all of it in ${worn.name}.`,
        host,
        layer: worn.name,
        path: name,
      });
    }
  }
  if (host !== 'codex') return { settings, dropped, findings };

  const needs = (path: string, set: string, needed: readonly string[]): void => {
    const from = valueAt(settings, needed) === undefined ? source(needed) : undefined;
    if (from === undefined) return;
    const name = needed.join('.');
    findings.push({
      severity: 'soft',
      code: 'codex-needs-layer-setting',
      message: `Codex won't start with ${worn.name}: it sets ${set}, but ${name} is in ${from}, and taking that from a layer isn't supported yet. Set ${name} in ${worn.name} too.`,
      host,
      layer: worn.name,
      path,
    });
  };
  const { model_provider: provider, default_permissions: profile, permissions, approval_policy: approval } = settings;
  if (typeof provider === 'string') needs('model_provider', `model_provider to ${provider}`, ['model_providers', provider]);
  if (typeof profile === 'string') needs('default_permissions', `default_permissions to ${profile}`, ['permissions', profile]);
  if (isRecord(permissions)) {
    needs('permissions', 'permissions', ['default_permissions']);
    for (const [name, entry] of Object.entries(permissions)) {
      if (isRecord(entry) && typeof entry.extends === 'string') needs(`permissions.${name}`, `permissions.${name} to extend ${entry.extends}`, ['permissions', entry.extends]);
    }
  }
  if (isRecord(approval) && isRecord(approval.granular)) {
    for (const key of ['sandbox_approval', 'rules', 'mcp_elicitations']) needs('approval_policy.granular', 'only part of approval_policy.granular', ['approval_policy', 'granular', key]);
  }
  return { settings, dropped, findings };
}

/** Whether layers combine anything at a settings path as `omit` has it, which can be a whole table. */
export const canCombine = (host: HostId, path: readonly string[]): boolean =>
  isCombined(host, path) || (path.length === 1 && path[0] === 'shell_environment_policy') || (host === 'claude-code' && path[0] === 'permissions' && (path.length === 1 || ['allow', 'ask', 'deny'].includes(path[1]!)));

/**
 * Takes what isn't combined out of every layer below the worn hat, which is the last of `layers`. `leftOut` lists
 * all of it. The findings skip what a session saved in a lower hat, and what the worn hat has or replaces anyway.
 */
export function combinedSettings(layers: readonly LoadedLayer[]): { layers: LoadedLayer[]; leftOut: LeftOutSetting[]; findings: Finding[] } {
  const leftOut: LeftOutSetting[] = [];
  const findings: Finding[] = [];
  const worn = layers.at(-1)!;
  const hasPrompt = (host: HostId): boolean => layers.some(({ systemPrompt: text }) => `${text?.shared ?? ''}${text?.[host] ?? ''}`.trim() !== '');
  const own = Object.fromEntries(HOST_IDS.map((host) => [host, needingLayers(host, worn, layers.slice(0, -1))])) as Record<HostId, ReturnType<typeof needingLayers>>;
  const result = layers.map((layer) => {
    if (layer === worn) return { ...layer, settings: { 'claude-code': own['claude-code'].settings, codex: own.codex.settings } };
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
        // The finding about the hat's part says it all.
        const said = own[host].dropped.some((part) => part.every((key, i) => path[i] === key));
        const told = !bySession && !replaced && !said && !covers(valueAt(worn.settings[host], path), value);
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
          message: `${layer.name} sets ${told.join(', ')} for ${host}, which ${worn.name} doesn't get: taking ${told.length === 1 ? 'this setting' : 'these settings'} from a layer isn't supported yet.${sandbox}${provider} To have ${told.length === 1 ? 'it' : 'them'}, set ${told.length === 1 ? 'it' : 'them'} in ${worn.name}.`,
          host,
          layer: layer.name,
        });
      }
      settings[host] = combinedPart(host, layer.settings[host]);
      if (session[host] !== undefined) session[host] = combinedPart(host, session[host]);
    }
    return { ...layer, settings, ...(layer.sessionSettings === undefined ? {} : { sessionSettings: session }) };
  });
  return { layers: result, leftOut, findings: [...findings, ...HOST_IDS.flatMap((host) => own[host].findings)] };
}
