import { describe, expect, it } from 'vitest';
import { acceptedBand, chooseModel, describeEntry, inBand } from '../src/core/band.ts';
import type { ModelBand, ResolvedProfile } from '../src/types.ts';
import { testCatalog } from './helpers.ts';

describe('acceptedBand', () => {
  const opus: ModelBand = [{ model: 'claude-opus-5-5' }];
  const sonnet: ModelBand = [{ model: 'claude-sonnet-5-5' }];
  const profile = (declaredBand: ModelBand | undefined, ...bands: (ModelBand | undefined)[]) =>
    ({ declaredBand, layers: bands.map((modelBand) => ({ modelBand })) }) as unknown as ResolvedProfile;

  it("is the profile's own, else the last hat's, else none", () => {
    expect(acceptedBand(profile(opus, sonnet))).toBe(opus);
    expect(acceptedBand(profile(undefined, opus, sonnet, undefined))).toBe(sonnet);
    expect(acceptedBand(profile(undefined, undefined))).toBeUndefined();
  });
});

describe('inBand', () => {
  const band: ModelBand = [{ model: 'claude-opus-5-5', effort: 'high' }, { model: 'claude-opus-5-5', effort: 'max' }, { model: 'claude-sonnet-5-5' }];
  it.each([
    ['claude-opus-5-5', undefined, 'claude-opus-5-5'],
    ['claude-opus-5-5', 'max', 'claude-opus-5-5 at max'],
    ['claude-opus-5-5', 'low', undefined],
    ['claude-sonnet-5-5', 'low', 'claude-sonnet-5-5 at low'],
    ['opus', 'high', 'claude-opus-5-5 at high'],
    ['Opus[1m]', undefined, 'claude-opus-5-5[1m]'],
    ['claude-haiku-5-5', undefined, undefined],
    ['haiku', undefined, undefined],
    ['default', undefined, undefined],
    ['opusplan', undefined, undefined],
    ['', undefined, undefined],
  ])('%s at %s gives %s', (model, effort, expected) => {
    const found = inBand(effort === undefined ? { model } : { model, effort }, band);
    expect(found && describeEntry(found)).toBe(expected);
  });
});

describe('chooseModel', () => {
  it('picks the first entry the host offers, checking effort', async () => {
    const catalog = await testCatalog();
    const band: ModelBand = [
      { model: 'claude-sonnet-5-5', effort: 'high' }, // sonnet has no high in the fixture catalog
      { model: 'claude-opus-5-5', effort: 'high' },
    ];
    expect(chooseModel(band, catalog, 'claude-code')).toEqual({ ok: true, choice: { model: 'claude-opus-5-5', effort: 'high' } });
  });

  it('explains a skip with what the band wanted and what the host offers', async () => {
    const result = chooseModel([{ model: 'gpt-6.1-sol', effort: 'xhigh' }], await testCatalog(), 'claude-code');
    expect(result).toEqual({
      ok: false,
      detail: "claude-code offers none of the profile's band (gpt-6.1-sol at xhigh); it offers claude-opus-5-5, claude-sonnet-5-5.",
    });
  });
});
