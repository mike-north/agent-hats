import { stringify as stringifyToml } from 'smol-toml';
import type { Finding, HostId, ModelBand, ModelChoice, PermissionFragments, ResolvedHat } from '../types.ts';
import { bandEffort, baseModel, inBand } from './band.ts';
import { canonicalJson } from './hash.ts';

type Obj = Record<string, unknown>;

function isRecord(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/** Lists of what is allowed, blocked or left out. Replacing one would hide what a layer adds to it later. */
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
  /** Label for messages: "layer baseline", "hat pm", "contributor plugins". Unique per merge. */
  name: string;
  /** Layer name recorded on findings (absent for contributors). */
  layer?: string;
  settings: Readonly<Obj>;
  /** Names of the sources below this one, whose values it may override without a finding. Absent for contributors. */
  over?: ReadonlySet<string>;
  /** The part of `settings` that a session set. */
  session?: Readonly<Obj>;
}

/**
 * Deep merge in order. Objects merge, arrays concatenate (so hooks and lists from every layer all
 * apply), later scalars win. When a later source changes a scalar an earlier one set, that is a
 * soft `setting-conflict` finding for the curator; the compiler doesn't judge which is right.
 * A clash counts as settled when the final value comes from a layer that builds on both sides, or is one
 * of them and builds on the other.
 */
export function mergeSettings(
  host: HostId,
  sources: readonly SettingsSource[],
): { settings: Obj; findings: Finding[] } {
  const clashes: { finding: Finding; sides: string[] }[] = [];
  const setBy = new Map<string, string>();
  /** Everyone whose part is in the value at a path: several for a table or a list. */
  const partsOf = new Map<string, Set<string>>();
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
        partsOf.set(path, new Set([source]));
      } else if (isRecord(prior) && isRecord(value)) {
        out[key] = merge(prior, value, source, path);
        partsOf.get(path)?.add(source);
      } else if (Array.isArray(prior) && Array.isArray(value)) {
        out[key] = replaces.get(source)?.has(path) ? [...value] : [...prior, ...value];
        partsOf.get(path)?.add(source);
      } else {
        if (canonicalJson(prior) !== canonicalJson(value)) {
          const parts = [...(partsOf.get(path) ?? [])];
          const earlier = setBy.get(path) ?? parts.at(-1);
          const finding: Finding = {
            severity: 'soft',
            code: 'setting-conflict',
            message: `${source} sets ${path} to ${canonicalJson(value)}, over ${canonicalJson(prior)} from ${earlier ?? 'an earlier layer'}. The later value is used.`,
            host,
            ...(layerOf.get(source) === undefined ? {} : { layer: layerOf.get(source)! }),
            path,
          };
          clashes.push({ finding, sides: [source, ...parts] });
        }
        out[key] = isRecord(value) ? merge({}, value, source, path) : Array.isArray(value) ? [...value] : value;
        setBy.set(path, source);
        partsOf.set(path, new Set([source]));
      }
    }
    return out;
  };
  let settings: Obj = {};
  for (const source of sources) settings = merge(settings, source.settings, source.name, '');
  const byName = new Map(sources.map((s) => [s.name, s] as const));
  const settled = ({ finding, sides }: (typeof clashes)[number]): boolean => {
    const final = byName.get(setBy.get(finding.path ?? '') ?? '');
    return final?.over !== undefined && sides.every((side) => side === final.name || final.over!.has(side));
  };
  return { settings, findings: clashes.filter((clash) => !settled(clash)).map((clash) => clash.finding) };
}

/**
 * Claude Code effort levels a settings file accepts. In user settings (which a compiled root is),
 * Claude ignores a top-level `effortLevel` for Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2 and newer,
 * so the level goes under `modelSettings.<model>.effortLevel`. `max` isn't accepted in settings at
 * all, so only the launcher can set it, with `--effort`. Source: code.claude.com/docs/en
 * settings-reference (effortLevel, modelSettings) and model-config, read Dec 18 2026.
 */
const CLAUDE_SETTINGS_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

/**
 * Writes the band's choice into the merged settings, first in the file. A layer that set the keys
 * the band owns gets a soft `model-set-in-settings` finding and its value is replaced. `pick` is what a
 * session chose instead (pickedModel in band.ts), and `near` the layers whose picks count (sessionPick there).
 */
export function applyModel(host: HostId, settings: Obj, choice: ModelChoice, sources: readonly SettingsSource[], pick: ModelChoice = choice, band: ModelBand = [choice], near?: ReadonlySet<string>): Finding[] {
  const findings: Finding[] = [];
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
        if (source.settings[key] !== undefined && source.session?.[key] === undefined) flag(source, key, "the hat's model band decides it, so that value is replaced.");
      }
    }
    const rest = { ...settings };
    delete rest.model;
    delete rest.model_reasoning_effort;
    clear(settings);
    settings.model = pick.model;
    if (pick.effort !== undefined) settings.model_reasoning_effort = pick.effort;
    Object.assign(settings, rest);
    return findings;
  }

  // Claude keeps an effort for each model, so a session may have set some for models other than the pick.
  const effortIn = (all: unknown, model: string): unknown => (isRecord(all) && isRecord(all[model]) ? all[model].effortLevel : undefined);
  /** The nearest effort for a model the band's choice isn't about, passing over sessions' picks from below the band. */
  const nearest = (model: string): { effort: unknown; session: boolean } | undefined => {
    for (const source of [...sources].reverse()) {
      const session = effortIn(source.session?.modelSettings, model);
      if (session !== undefined && near !== undefined && !near.has(source.layer ?? '')) continue;
      const effort = session ?? effortIn(source.settings.modelSettings, model);
      if (effort !== undefined) return { effort, session: session !== undefined };
    }
    return undefined;
  };
  const inSessions = new Set(sources.flatMap(({ session }) => Object.keys(isRecord(session?.modelSettings) ? session.modelSettings : {}).filter((model) => effortIn(session?.modelSettings, model) !== undefined)));
  for (const source of sources) {
    if (source.settings.model !== undefined && source.session?.model === undefined) flag(source, 'model', "the hat's model band decides it, so that value is replaced.");
    if (source.settings.effortLevel !== undefined) {
      flag(source, 'effortLevel', "Claude ignores a top-level effortLevel in user settings for current models, and the band sets effort, so it is dropped.");
    }
    const ms = source.settings.modelSettings;
    if (isRecord(ms) && isRecord(ms[choice.model]) && (ms[choice.model] as Obj).effortLevel !== undefined && effortIn(source.session?.modelSettings, choice.model) === undefined) {
      flag(source, `modelSettings.${choice.model}.effortLevel`, "the hat's model band decides it, so that value is replaced.");
    }
  }
  const rest = { ...settings };
  delete rest.model;
  delete rest.effortLevel;
  clear(settings);
  settings.model = pick.model;
  Object.assign(settings, rest);
  const setEffort = (model: string, effort: unknown): void => {
    const all: Obj = isRecord(settings.modelSettings) ? { ...settings.modelSettings } : {};
    const entry: Obj = isRecord(all[model]) ? { ...(all[model] as Obj) } : {};
    delete entry.effortLevel;
    // `max` can't be in settings. The launcher passes every pick as flags, that one too.
    if (typeof effort === 'string' && CLAUDE_SETTINGS_EFFORTS.has(effort)) entry.effortLevel = effort;
    if (Object.keys(entry).length > 0) all[model] = entry;
    else delete all[model];
    if (Object.keys(all).length > 0) settings.modelSettings = all;
    else delete settings.modelSettings;
  };
  for (const model of inSessions) {
    const found = nearest(model);
    const effort = found?.effort;
    const kept = typeof effort === 'string' && (!found!.session || inBand({ model, effort }, band));
    setEffort(model, kept ? effort : bandEffort(model, choice, band));
  }
  setEffort(choice.model, choice.effort);
  if (pick.effort !== undefined || nearest(baseModel(pick.model))?.session) setEffort(baseModel(pick.model), pick.effort);
  return findings;
}

/**
 * For a hat that accepts any model: the layers' settings decide, and a session's pick is one of them.
 * null in Claude's local file stands for a key that a session took out, to use the host's own default.
 */
export function dropPickedDefaults(settings: Obj): void {
  for (const key of ['model', 'effortLevel']) if (settings[key] === null) delete settings[key];
  if (!isRecord(settings.modelSettings)) return;
  const all: Obj = {};
  for (const [model, entry] of Object.entries(settings.modelSettings)) {
    if (!isRecord(entry) || entry.effortLevel !== null) all[model] = entry;
    else if (Object.keys(entry).length > 1) all[model] = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'effortLevel'));
  }
  if (Object.keys(all).length > 0) settings.modelSettings = all;
  else delete settings.modelSettings;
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
  hat: ResolvedHat,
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
    `# Generated by agent-hats for hat "${hat.name}" (inputs ${hat.inputsHash.slice(0, 12)}).\n` +
    `# Every layer's rules, concatenated in wearing order. Codex evaluates them; agent-hats doesn't flatten them.`;
  return { text: `${header}\n\n${blocks.join('\n\n')}\n`, provenance };
}

export function renderClaudeSettings(settings: Obj): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

export function renderCodexConfig(hat: ResolvedHat, settings: Obj): string {
  const header = `# Generated by agent-hats for hat "${hat.name}" (inputs ${hat.inputsHash.slice(0, 12)}). Changes made while the hat is worn are kept in the hat.\n`;
  return `${header}${stringifyToml(settings)}\n`;
}
