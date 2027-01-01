import { stringify as stringifyToml } from 'smol-toml';
import type { Finding, HostId, ModelChoice, PermissionFragments, ResolvedProfile } from '../types.ts';
import { HOST_DEFAULT_MODEL } from './band.ts';
import { canonicalJson } from './hash.ts';

type Obj = Record<string, unknown>;

function isRecord(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/** Lists of what is allowed, blocked or left out. Replacing one would hide what a hat adds to it later. */
const ENTRY_LISTS: ReadonlySet<string> = new Set([
  ...['allowedMcpServers', 'deniedMcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'strictKnownMarketplaces', 'blockedMarketplaces', 'allowedHttpHookUrls', 'httpHookAllowedEnvVars', 'claudeMdExcludes'],
  ...['writable_roots', 'enabled_tools', 'disabled_tools', 'exclude'],
]);

/**
 * Lists whose entries stand on their own, so entries from several places add up. Any other list, such as a
 * command's arguments, is one value to a session: it replaces what was there.
 */
export function isEntryList(path: readonly string[]): boolean {
  return ['permissions', 'sandbox', 'hooks'].includes(path[0]!) || path.join('.') === 'skills.config' || ENTRY_LISTS.has(path.at(-1)!);
}

/** Lists in a session's settings that replace the ones below them, as dotted paths. */
function replacingLists(settings: Readonly<Obj> | undefined, prefix: string[] = []): string[] {
  return Object.entries(settings ?? {}).flatMap(([key, value]) => {
    const path = [...prefix, key];
    if (isRecord(value)) return replacingLists(value, path);
    return Array.isArray(value) && !isEntryList(path) ? [path.join('.')] : [];
  });
}

/** One settings source, in merge order. */
export interface SettingsSource {
  /** Label for messages: "hat baseline", "profile pm", "contributor plugins". Unique per merge. */
  name: string;
  /** Layer name recorded on findings (absent for contributors). */
  layer?: string;
  settings: Readonly<Obj>;
  /** The part of `settings` that a session set. */
  session?: Readonly<Obj>;
}

/**
 * Deep merge in order. Objects merge, arrays concatenate (so hooks and lists from every layer all
 * apply), later scalars win. When a later source changes a scalar an earlier one set, that is a
 * soft `setting-conflict` finding for the curator; the compiler doesn't judge which is right.
 * A clash whose final value comes from `settledBy` (the profile's top layer) counts as settled.
 */
export function mergeSettings(
  host: HostId,
  sources: readonly SettingsSource[],
  options: { settledBy?: string } = {},
): { settings: Obj; findings: Finding[] } {
  const findings: Finding[] = [];
  const setBy = new Map<string, string>();
  const layerOf = new Map(sources.map((s) => [s.name, s.layer] as const));
  const replaces = new Map(sources.map((s) => [s.name, new Set(replacingLists(s.session))] as const));
  const merge = (base: Obj, overlay: Readonly<Obj>, source: string, prefix: string): Obj => {
    const out: Obj = { ...base };
    for (const [key, value] of Object.entries(overlay)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const prior = Object.hasOwn(out, key) ? out[key] : undefined;
      if (prior === undefined) {
        out[key] = isRecord(value) ? merge({}, value, source, path) : Array.isArray(value) ? [...value] : value;
        if (!isRecord(value) && !Array.isArray(value)) setBy.set(path, source);
      } else if (isRecord(prior) && isRecord(value)) {
        out[key] = merge(prior, value, source, path);
      } else if (Array.isArray(prior) && Array.isArray(value)) {
        out[key] = replaces.get(source)?.has(path) ? [...value] : [...prior, ...value];
      } else {
        if (canonicalJson(prior) !== canonicalJson(value)) {
          const earlier = setBy.get(path) ?? 'an earlier layer';
          findings.push({
            severity: 'soft',
            code: 'setting-conflict',
            message: `${source} sets ${path} to ${canonicalJson(value)}, over ${canonicalJson(prior)} from ${earlier}. The later value is used.`,
            host,
            ...(layerOf.get(source) === undefined ? {} : { layer: layerOf.get(source)! }),
            path,
          });
        }
        out[key] = isRecord(value) ? merge({}, value, source, path) : Array.isArray(value) ? [...value] : value;
        setBy.set(path, source);
      }
    }
    return out;
  };
  let settings: Obj = {};
  for (const source of sources) settings = merge(settings, source.settings, source.name, '');
  // The profile's top layer is where a clash is settled: when it set the final value, the clash is resolved.
  const open = options.settledBy === undefined ? findings : findings.filter((f) => setBy.get(f.path ?? '') !== options.settledBy);
  return { settings, findings: open };
}

/**
 * Claude Code effort levels a settings file accepts. In user settings (which a compiled root is),
 * Claude ignores a top-level `effortLevel` for Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2 and newer,
 * so the level goes under `modelSettings.<model>.effortLevel`. `max` isn't accepted in settings at
 * all, so it goes to the launcher as CLAUDE_CODE_EFFORT_LEVEL. Source: code.claude.com/docs/en
 * settings-reference (effortLevel, modelSettings) and model-config, read Dec 18 2026.
 */
const CLAUDE_SETTINGS_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

export interface ModelApplication {
  findings: Finding[];
  /** Env vars the launcher must set for the choice to hold. */
  env: Record<string, string>;
}

/**
 * Writes the band's choice into the merged settings, first in the file. A layer that set the keys
 * the band owns gets a soft `model-set-in-settings` finding and its value is replaced. `pick` is what a
 * session chose instead (pickedModel in band.ts).
 */
export function applyModel(host: HostId, settings: Obj, choice: ModelChoice, sources: readonly SettingsSource[], pick: ModelChoice = choice): ModelApplication {
  const findings: Finding[] = [];
  const env: Record<string, string> = {};
  const flag = (source: SettingsSource, path: string, why: string) =>
    findings.push({
      severity: 'soft',
      code: 'model-set-in-settings',
      message: `${source.name} sets ${path} in its ${host} settings; ${why}`,
      host,
      ...(source.layer === undefined ? {} : { layer: source.layer }),
      path,
    });

  if (host === 'codex') {
    for (const source of sources) {
      for (const key of ['model', 'model_reasoning_effort']) {
        if (source.settings[key] !== undefined && source.session?.[key] === undefined) flag(source, key, "the profile's model band decides it, so that value is replaced.");
      }
    }
    const rest = { ...settings };
    delete rest.model;
    delete rest.model_reasoning_effort;
    clear(settings);
    settings.model = pick.model;
    if (pick.effort !== undefined) settings.model_reasoning_effort = pick.effort;
    Object.assign(settings, rest);
    return { findings, env };
  }

  // Claude keeps an effort for each model. What a session set there stands, for whichever model it is.
  const picked = Object.assign({}, ...sources.map((s) => s.session?.modelSettings).filter(isRecord)) as Obj;
  const sessionEffort = (model: string): unknown => (isRecord(picked[model]) ? (picked[model] as Obj).effortLevel : undefined);
  const sessionTop = sources.map((s) => s.session?.effortLevel).findLast((level) => typeof level === 'string');
  for (const source of sources) {
    if (source.settings.model !== undefined && source.session?.model === undefined) flag(source, 'model', "the profile's model band decides it, so that value is replaced.");
    if (source.settings.effortLevel !== undefined && source.session?.effortLevel === undefined) {
      flag(source, 'effortLevel', "Claude ignores a top-level effortLevel in user settings for current models, and the band sets effort, so it is dropped.");
    }
    const ms = source.settings.modelSettings;
    if (isRecord(ms) && isRecord(ms[choice.model]) && (ms[choice.model] as Obj).effortLevel !== undefined && sessionEffort(choice.model) === undefined) {
      flag(source, `modelSettings.${choice.model}.effortLevel`, "the profile's model band decides it, so that value is replaced.");
    }
  }
  const rest = { ...settings };
  delete rest.model;
  delete rest.effortLevel;
  clear(settings);
  if (pick.model !== HOST_DEFAULT_MODEL) settings.model = pick.model;
  if (sessionTop !== undefined) settings.effortLevel = sessionTop;
  Object.assign(settings, rest);
  const modelSettings: Obj = isRecord(settings.modelSettings) ? { ...settings.modelSettings } : {};
  const setEffort = (model: string, effort: string | undefined): void => {
    const entry: Obj = isRecord(modelSettings[model]) ? { ...(modelSettings[model] as Obj) } : {};
    delete entry.effortLevel;
    if (effort !== undefined) entry.effortLevel = effort;
    if (Object.keys(entry).length > 0) modelSettings[model] = entry;
    else delete modelSettings[model];
  };
  const inSettings = (effort: string | undefined): string | undefined => (effort !== undefined && CLAUDE_SETTINGS_EFFORTS.has(effort) ? effort : undefined);
  setEffort(choice.model, inSettings(choice.effort));
  const model = pick.model.replace(/\[1m\]$/, '');
  if (pick.effort !== undefined && (Object.hasOwn(picked, model) || model.startsWith('claude-'))) setEffort(model, inSettings(pick.effort));
  for (const name of Object.keys(picked)) {
    const effort = sessionEffort(name);
    if (effort !== undefined) setEffort(name, typeof effort === 'string' ? effort : undefined);
  }
  // Only for an effort the settings can't hold. It would win over anything picked in a session.
  if (pick.effort !== undefined && inSettings(pick.effort) === undefined) env.CLAUDE_CODE_EFFORT_LEVEL = pick.effort;
  if (Object.keys(modelSettings).length > 0) settings.modelSettings = modelSettings;
  else delete settings.modelSettings;
  return { findings, env };
}

function clear(obj: Obj): void {
  for (const key of Object.keys(obj)) delete obj[key];
}

export interface ClaudePermissionSource {
  list: 'allow' | 'ask' | 'deny';
  rule: string;
  layer: string;
}

/** Concatenates every source's Claude permission lists as-is (no dedupe, no flattening). */
export function concatClaudePermissions(
  sources: readonly { name: string; permissions: PermissionFragments['claude-code'] }[],
): { allow: string[]; ask: string[]; deny: string[]; provenance: ClaudePermissionSource[] } {
  const out = { allow: [] as string[], ask: [] as string[], deny: [] as string[], provenance: [] as ClaudePermissionSource[] };
  for (const list of ['allow', 'ask', 'deny'] as const) {
    for (const source of sources) {
      for (const rule of source.permissions?.[list] ?? []) {
        out[list].push(rule);
        out.provenance.push({ list, rule, layer: source.name });
      }
    }
  }
  return out;
}

/** Concatenates Codex rules text, each block under a comment naming its layer. */
export function concatCodexRules(
  profile: ResolvedProfile,
  sources: readonly { name: string; layer?: string; rules: string }[],
): { text: string | undefined; provenance: { layer: string; lines: number }[] } {
  const blocks: string[] = [];
  const provenance: { layer: string; lines: number }[] = [];
  for (const source of sources) {
    const text = source.rules.trim();
    if (!text) continue;
    blocks.push(`# --- ${source.name} ---\n${text}`);
    provenance.push({ layer: source.layer ?? source.name, lines: text.split('\n').length });
  }
  if (blocks.length === 0) return { text: undefined, provenance };
  const header =
    `# Generated by agent-hats for profile "${profile.name}" (inputs ${profile.inputsHash.slice(0, 12)}).\n` +
    `# Every hat's rules, concatenated in wearing order. Codex evaluates them; agent-hats doesn't flatten them.`;
  return { text: `${header}\n\n${blocks.join('\n\n')}\n`, provenance };
}

export function renderClaudeSettings(settings: Obj): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

export function renderCodexConfig(profile: ResolvedProfile, settings: Obj): string {
  const header = `# Generated by agent-hats for profile "${profile.name}" (inputs ${profile.inputsHash.slice(0, 12)}). Changes made while the profile is worn are kept in the profile.\n`;
  return `${header}${stringifyToml(settings)}\n`;
}
