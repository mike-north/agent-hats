import type { Effort, HarnessCatalog, HostId, LoadedLayer, ModelBand, ModelBandEntry, ModelChoice, ResolvedHat } from '../types.ts';
import { findModel } from './catalog.ts';

/**
 * The models and efforts a hat accepts: the band of the layer nearest to the session that states
 * one, which is the hat's own, else that of the last layer with one. undefined: it accepts anything.
 */
export function acceptedBand(hat: Pick<ResolvedHat, 'layers'>): ModelBand | undefined {
  return hat.layers.findLast((layer) => layer.modelBand !== undefined)?.modelBand;
}

/**
 * The model settings sessions left in the hat and in the hats it builds on, the nearest winning, down to
 * the layer whose band counts: a pick further down was made under a band this one replaces. `near` names those
 * layers, and `from` gives the one that holds the pick of a model.
 */
export function sessionPick(hat: Pick<ResolvedHat, 'layers'>, host: HostId, choice: ModelChoice): { settings: Obj; near: ReadonlySet<string>; from: (model: string) => LoadedLayer | undefined } {
  const from = Math.max(0, hat.layers.findLastIndex((layer) => layer.modelBand !== undefined));
  const settings: Record<string, unknown> = {};
  const efforts: Record<string, unknown> = {};
  let modelFrom: LoadedLayer | undefined;
  let effortFrom: LoadedLayer | undefined;
  const effortsFrom = new Map<string, LoadedLayer>();
  const layers = hat.layers.slice(from);
  for (const layer of layers) {
    const session = layer.sessionSettings?.[host] ?? {};
    if (session.model !== undefined) [settings.model, modelFrom] = [session.model, layer];
    if (session.model_reasoning_effort !== undefined) [settings.model_reasoning_effort, effortFrom] = [session.model_reasoning_effort, layer];
    // One written in this layer is nearer than a pick in a lower hat. Not for the band's choice, where the band replaces what is written.
    const written = layer.settings[host].modelSettings;
    for (const [name, entry] of Object.entries(isObj(written) ? written : {})) {
      if (name !== choice.model && isObj(entry) && entry.effortLevel !== undefined && isObj(efforts[name])) delete (efforts[name] as Record<string, unknown>).effortLevel;
    }
    if (!isObj(session.modelSettings)) continue;
    for (const [name, entry] of Object.entries(session.modelSettings)) {
      if (isObj(entry) && entry.effortLevel !== undefined) effortsFrom.set(name, layer);
      efforts[name] = { ...(isObj(efforts[name]) ? efforts[name] : {}), ...(isObj(entry) ? entry : {}) };
    }
  }
  if (Object.keys(efforts).length > 0) settings.modelSettings = efforts;
  return { settings, near: new Set(layers.map((l) => l.name)), from: (model) => modelFrom ?? effortFrom ?? effortsFrom.get(baseModel(model)) };
}

export type HostModelResult =
  | { ok: true; choice: ModelChoice }
  | { ok: false; detail: string };

/** First band entry the host offers (model present, and effort offered when one is given). */
export function chooseModel(band: ModelBand, catalog: HarnessCatalog, host: HostId): HostModelResult {
  for (const entry of band) {
    const model = findModel(catalog, host, entry.model);
    if (!model) continue;
    if (entry.effort !== undefined && !model.efforts.includes(entry.effort)) continue;
    return { ok: true, choice: entry.effort === undefined ? { model: entry.model } : { model: entry.model, effort: entry.effort } };
  }
  const wanted = band.map(describeEntry).join(', ');
  const offered = catalog.hosts[host].models.map((m) => m.id).join(', ') || 'none';
  return {
    ok: false,
    detail: `${host} offers none of the hat's band (${wanted}); it offers ${offered}.`,
  };
}

export function describeEntry(entry: ModelBandEntry): string {
  return entry.effort === undefined ? entry.model : `${entry.model} at ${entry.effort}`;
}

type Obj = Readonly<Record<string, unknown>>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);

/** `claude-opus-5-6[1m]` is the same model with a longer context. */
export const baseModel = (model: string): string => model.replace(/\[1m\]$/, '');

/**
 * What to use for a model and effort someone asks for, or undefined when the band doesn't accept them.
 * Claude's `opus` and the like stand for its newest version, which the band may not have, so such a name
 * becomes the band's own model of that family.
 */
export function inBand(ask: ModelChoice, band: ModelBand): ModelChoice | undefined {
  const base = baseModel(ask.model);
  const family = /^[a-z]+$/i.test(base) ? `claude-${base.toLowerCase()}-` : undefined;
  const model = band.find((entry) => entry.model === base)?.model ?? (family && band.find((entry) => entry.model.startsWith(family))?.model);
  if (!model) return undefined;
  const named = `${model}${ask.model.slice(base.length)}`;
  if (ask.effort === undefined) return { model: named };
  const fits = band.some((entry) => entry.model === model && (entry.effort === undefined || entry.effort === ask.effort));
  return fits ? { model: named, effort: ask.effort } : undefined;
}

/** The effort for a model of the band when nothing asks for one. */
export function bandEffort(model: string, choice: ModelChoice, band: ModelBand): Effort | undefined {
  const base = baseModel(model);
  return base === baseModel(choice.model) ? choice.effort : band.find((entry) => entry.model === base)?.effort;
}

/**
 * The band's choice, or what a session picked instead and the band accepts. `session` is from
 * sessionPick(). `refused` names what it holds that the band doesn't accept.
 */
export function pickedModel(host: HostId, session: Obj | undefined, choice: ModelChoice, band: ModelBand): { pick: ModelChoice; refused: string[] } {
  const asked = typeof session?.model === 'string' ? session.model : undefined;
  const accepted = asked === undefined ? undefined : inBand({ model: asked }, band);
  const model = accepted?.model ?? choice.model;
  const refused = asked !== undefined && !accepted ? [asked] : [];
  let effort: unknown;
  if (host === 'claude-code') {
    const own = isObj(session?.modelSettings) ? session.modelSettings[baseModel(model)] : undefined;
    effort = isObj(own) ? own.effortLevel : undefined;
  } else if (refused.length === 0) effort = session?.model_reasoning_effort; // Codex picks them as a pair.
  if (typeof effort === 'string') {
    if (inBand({ model, effort }, band)) return { pick: { model, effort }, refused };
    refused.push(describeEntry({ model, effort }));
  }
  const usual = bandEffort(model, choice, band);
  return { pick: usual === undefined ? { model } : { model, effort: usual }, refused };
}
