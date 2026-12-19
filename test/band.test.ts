import { describe, expect, it } from 'vitest';
import { chooseModel, intersectBand } from '../src/core/band.ts';
import type { LoadedLayer, ModelBand } from '../src/types.ts';
import { testCatalog } from './helpers.ts';

const layer = (modelBand?: ModelBand) => ({ modelBand }) as unknown as LoadedLayer;

describe('intersectBand', () => {
  const declared: ModelBand = [
    { model: 'claude-sonnet-5-5', effort: 'high' },
    { model: 'claude-opus-5-5', effort: 'high' },
    { model: 'claude-opus-5-5' },
    { model: 'gpt-6.1-sol', effort: 'medium' },
  ];

  it('keeps the profile order and drops what a hat does not accept', () => {
    expect(intersectBand(declared, [layer([{ model: 'claude-opus-5-5' }])])).toEqual([
      { model: 'claude-opus-5-5', effort: 'high' },
      { model: 'claude-opus-5-5' },
    ]);
  });

  it('treats a hat entry without effort as any effort, and one with effort as exact', () => {
    expect(intersectBand(declared, [layer([{ model: 'claude-opus-5-5', effort: 'high' }])])).toEqual([
      { model: 'claude-opus-5-5', effort: 'high' },
    ]);
  });

  it('ignores layers without a band and can end empty', () => {
    expect(intersectBand(declared, [layer(undefined)])).toEqual(declared);
    expect(intersectBand(declared, [layer([{ model: 'claude-opus-5-5' }]), layer([{ model: 'gpt-6.1-sol' }])])).toEqual([]);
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
