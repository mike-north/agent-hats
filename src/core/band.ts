import type { Effort, HarnessCatalog, HostId, LoadedLayer, ModelBand, ModelBandEntry, ModelChoice } from '../types.ts';
import { findModel } from './catalog.ts';

/** True when a narrowing entry accepts a profile entry. A narrowing entry without effort accepts any effort. */
function accepts(narrowing: ModelBandEntry, entry: ModelBandEntry): boolean {
  if (narrowing.model !== entry.model) return false;
  if (narrowing.effort === undefined) return true;
  return narrowing.effort === entry.effort;
}

/**
 * The profile's band, in the profile's preference order, keeping only entries that every
 * narrowing band accepts. Layers without a band don't narrow.
 */
export function intersectBand(declared: ModelBand, layers: readonly LoadedLayer[]): ModelBand {
  let band: ModelBandEntry[] = [...declared];
  for (const layer of layers) {
    if (!layer.modelBand) continue;
    const narrowing = layer.modelBand;
    band = band.filter((entry) => narrowing.some((n) => accepts(n, entry)));
  }
  return band;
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
    detail: `${host} offers none of the profile's band (${wanted}); it offers ${offered}.`,
  };
}

export function describeEntry(entry: ModelBandEntry): string {
  return entry.effort === undefined ? entry.model : `${entry.model} at ${entry.effort}`;
}

type Obj = Readonly<Record<string, unknown>>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);
/** `claude-opus-5-6[1m]` is the same model with a longer context. */
const baseModel = (model: string): string => model.replace(/\[1m\]$/, '');
/** Claude's menu saves `opus` and the like, which stand for the newest version. */
const isVersionOf = (alias: string, model: string): boolean => /^[a-z]+$/.test(alias) && model.startsWith(`claude-${alias}-`);

/** Claude's model when its settings name none. */
export const HOST_DEFAULT_MODEL = 'default';

/**
 * What the host uses: the band's choice, or what was picked in a session (`session` is the profile's
 * settings.*.local file). null in Claude's file stands for going back to the host's own default.
 */
export function pickedModel(host: HostId, session: Obj | undefined, choice: ModelChoice, band: ModelBand): ModelChoice {
  if (session === undefined) return choice;
  const model = session.model === null && host === 'claude-code' ? HOST_DEFAULT_MODEL : typeof session.model === 'string' ? session.model : choice.model;
  const base = baseModel(model);
  let effort: unknown;
  if (host === 'codex') effort = session.model_reasoning_effort;
  else {
    const perModel = isObj(session.modelSettings) ? session.modelSettings : {};
    const versions = Object.keys(perModel).filter((name) => isVersionOf(base, name));
    const own = perModel[Object.hasOwn(perModel, base) || versions.length !== 1 ? base : versions[0]!];
    if (isObj(own)) effort = own.effortLevel;
  }
  if (effort === undefined) effort = base === choice.model ? choice.effort : band.find((entry) => entry.model === base)?.effort;
  return typeof effort === 'string' ? { model, effort: effort as Effort } : { model };
}

export const describePick = (pick: ModelChoice): string => (pick.model === HOST_DEFAULT_MODEL ? "Claude's default model" : describeEntry(pick));

/** How a pick relates to the band when it isn't in it; undefined when it is. Ends a sentence. */
export function outsideBand(pick: ModelChoice, band: ModelBand): string | undefined {
  if (pick.model === HOST_DEFAULT_MODEL) return "may be outside the profile's model band, because the host chooses the model";
  const base = baseModel(pick.model);
  const exact = band.filter((entry) => entry.model === base);
  const entries = exact.length > 0 ? exact : band.filter((entry) => isVersionOf(base, entry.model));
  const fits = (entry: ModelBandEntry): boolean => pick.effort === undefined || entry.effort === undefined || entry.effort === pick.effort;
  if (!entries.some(fits)) return "is outside the profile's model band";
  return exact.length > 0 ? undefined : "may be outside the profile's model band, because it stands for the newest version";
}
