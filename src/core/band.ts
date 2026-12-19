import type { HarnessCatalog, HostId, LoadedLayer, ModelBand, ModelBandEntry, ModelChoice } from '../types.ts';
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
