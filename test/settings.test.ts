import { describe, expect, it } from 'vitest';
import { applyModel, concatClaudePermissions, mergeSettings } from '../src/core/settings.ts';

describe('mergeSettings', () => {
  it('deep merges objects, concatenates arrays and lets later scalars win with a soft finding', () => {
    const { settings, findings } = mergeSettings('claude-code', [
      { name: 'layer a', layer: 'a', settings: { x: 1, env: { A: '1' }, list: ['a'], hooks: { PreToolUse: [{ m: 'a' }] } } },
      { name: 'layer b', layer: 'b', settings: { x: 2, env: { B: '2' }, list: ['b'], hooks: { PreToolUse: [{ m: 'b' }] } } },
    ]);
    expect(settings).toEqual({ x: 2, env: { A: '1', B: '2' }, list: ['a', 'b'], hooks: { PreToolUse: [{ m: 'a' }, { m: 'b' }] } });
    expect(findings).toEqual([
      expect.objectContaining({ severity: 'soft', code: 'setting-conflict', layer: 'b', path: 'x', host: 'claude-code' }),
    ]);
  });

  it('does not flag a later layer that sets the same value', () => {
    const { findings } = mergeSettings('codex', [
      { name: 'layer a', settings: { x: { y: true } } },
      { name: 'layer b', settings: { x: { y: true } } },
    ]);
    expect(findings).toEqual([]);
  });

  it('counts a clash as settled only by a layer that builds on both sides', () => {
    const over = (...names: string[]) => new Set(names.map((name) => `layer ${name}`));
    const sources = [
      { name: 'layer a', layer: 'a', settings: { x: 1, y: 1, z: 1 } },
      { name: 'layer b', layer: 'b', over: over('a'), settings: { x: 2 } }, // builds on a
      { name: 'layer c', layer: 'c', over: over(), settings: { y: 2, z: 2 } }, // builds on neither
      { name: 'hat p', layer: 'p', over: over('a', 'b', 'c'), settings: { z: 3 } },
    ];
    const { settings, findings } = mergeSettings('claude-code', sources);
    expect(settings).toEqual({ x: 2, y: 2, z: 3 });
    expect(findings.map((f) => f.path)).toEqual(['y']);
  });

  it('counts everyone whose part a replaced table or list held', () => {
    const over = (...names: string[]) => new Set(names.map((name) => `layer ${name}`));
    const paths = (...sources: Parameters<typeof mergeSettings>[1][number][]) => mergeSettings('codex', sources).findings.map((f) => f.path);
    const a = { name: 'layer a', settings: { t: { x: 1 }, l: [1] }, over: over() };
    const b = { name: 'layer b', settings: { t: { y: 1 }, l: [2] }, over: over() };
    const flat = { t: 'flat', l: 'flat' };
    expect(paths(a, { name: 'layer c', settings: flat, over: over() })).toEqual(['t', 'l']);
    expect(paths(a, b, { name: 'layer c', settings: flat, over: over('b') })).toEqual(['t', 'l']);
    expect(paths(a, b, { name: 'layer c', settings: flat, over: over('a', 'b') })).toEqual([]);
  });

  it('flags a type clash (object replaced by a scalar)', () => {
    const { settings, findings } = mergeSettings('codex', [
      { name: 'layer a', settings: { x: { y: 1 } } },
      { name: 'layer b', settings: { x: 'flat' } },
    ]);
    expect(settings).toEqual({ x: 'flat' });
    expect(findings).toHaveLength(1);
  });

  it('does not mutate its inputs', () => {
    const a = { env: { A: '1' }, list: ['a'] };
    mergeSettings('codex', [{ name: 'a', settings: a }, { name: 'b', settings: { env: { B: '1' }, list: ['b'] } }]);
    expect(a).toEqual({ env: { A: '1' }, list: ['a'] });
  });
});

describe('applyModel', () => {
  it('writes the band choice first and flags layers that set model keys themselves', () => {
    const settings: Record<string, unknown> = { other: 1, model: 'x', model_reasoning_effort: 'low' };
    const findings = applyModel('codex', settings, { model: 'gpt-6.1-sol', effort: 'high' }, [
      { name: 'layer a', layer: 'a', settings: { model: 'x', model_reasoning_effort: 'low' } },
    ]);
    expect(Object.entries(settings)).toEqual([
      ['model', 'gpt-6.1-sol'],
      ['model_reasoning_effort', 'high'],
      ['other', 1],
    ]);
    expect(findings.map((f) => f.path)).toEqual(['model', 'model_reasoning_effort']);
  });

  it('leaves effort out when the band entry has none', () => {
    const settings: Record<string, unknown> = { effortLevel: 'max' };
    applyModel('claude-code', settings, { model: 'claude-opus-5-5' }, []);
    expect(settings).toEqual({ model: 'claude-opus-5-5' });
  });

  it('puts Claude effort under modelSettings, since user settings ignore a top-level effortLevel', () => {
    const settings: Record<string, unknown> = { modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' } } };
    const findings = applyModel('claude-code', settings, { model: 'claude-opus-5-5', effort: 'high' }, [
      { name: 'layer a', layer: 'a', settings: { effortLevel: 'low' } },
    ]);
    expect(settings).toEqual({
      model: 'claude-opus-5-5',
      modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' }, 'claude-opus-5-5': { effortLevel: 'high' } },
    });
    expect(findings.map((f) => f.path)).toEqual(['effortLevel']);
  });

  it('leaves max to the launcher, since settings files refuse it', () => {
    const settings: Record<string, unknown> = {};
    applyModel('claude-code', settings, { model: 'claude-opus-5-5', effort: 'max' }, []);
    expect(settings).toEqual({ model: 'claude-opus-5-5' });
  });
});

describe('concatClaudePermissions', () => {
  it('keeps every rule in layer order, duplicates and clashes included, with provenance', () => {
    const out = concatClaudePermissions([
      { name: 'a', permissions: { allow: ['Bash(git:*)'], deny: ['Bash(git push:*)'] } },
      { name: 'b', permissions: { allow: ['Bash(git:*)', 'Bash(git push:*)'] } },
      { name: 'c', permissions: undefined },
    ]);
    expect(out.allow).toEqual(['Bash(git:*)', 'Bash(git:*)', 'Bash(git push:*)']);
    expect(out.deny).toEqual(['Bash(git push:*)']);
    expect(out.ask).toEqual([]);
    expect(out.provenance.filter((p) => p.layer === 'b')).toHaveLength(2);
  });
});
