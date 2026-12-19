import { describe, expect, it } from 'vitest';
import { applyModel, concatClaudePermissions, mergeSettings } from '../src/core/settings.ts';

describe('mergeSettings', () => {
  it('deep merges objects, concatenates arrays and lets later scalars win with a soft finding', () => {
    const { settings, findings } = mergeSettings('claude-code', [
      { name: 'hat a', layer: 'a', settings: { x: 1, env: { A: '1' }, list: ['a'], hooks: { PreToolUse: [{ m: 'a' }] } } },
      { name: 'hat b', layer: 'b', settings: { x: 2, env: { B: '2' }, list: ['b'], hooks: { PreToolUse: [{ m: 'b' }] } } },
    ]);
    expect(settings).toEqual({ x: 2, env: { A: '1', B: '2' }, list: ['a', 'b'], hooks: { PreToolUse: [{ m: 'a' }, { m: 'b' }] } });
    expect(findings).toEqual([
      expect.objectContaining({ severity: 'soft', code: 'setting-conflict', layer: 'b', path: 'x', host: 'claude-code' }),
    ]);
  });

  it('does not flag a later layer that sets the same value', () => {
    const { findings } = mergeSettings('codex', [
      { name: 'hat a', settings: { x: { y: true } } },
      { name: 'hat b', settings: { x: { y: true } } },
    ]);
    expect(findings).toEqual([]);
  });

  it('counts a clash as settled when the profile top layer sets the final value', () => {
    const { settings, findings } = mergeSettings(
      'claude-code',
      [
        { name: 'hat a', layer: 'a', settings: { x: 1, y: 1 } },
        { name: 'hat b', layer: 'b', settings: { x: 2, y: 2 } },
        { name: 'profile p', layer: 'p', settings: { x: 3 } },
      ],
      { settledBy: 'profile p' },
    );
    expect(settings).toEqual({ x: 3, y: 2 });
    expect(findings.map((f) => f.path)).toEqual(['y']);
  });

  it('flags a type clash (object replaced by a scalar)', () => {
    const { settings, findings } = mergeSettings('codex', [
      { name: 'hat a', settings: { x: { y: 1 } } },
      { name: 'hat b', settings: { x: 'flat' } },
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
    const { findings } = applyModel('codex', settings, { model: 'gpt-6.1-sol', effort: 'high' }, [
      { name: 'hat a', layer: 'a', settings: { model: 'x', model_reasoning_effort: 'low' } },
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
    expect(applyModel('claude-code', settings, { model: 'claude-opus-5-5' }, []).env).toEqual({});
    expect(settings).toEqual({ model: 'claude-opus-5-5' });
  });

  it('puts Claude effort under modelSettings, since user settings ignore a top-level effortLevel', () => {
    const settings: Record<string, unknown> = { modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' } } };
    const { env, findings } = applyModel('claude-code', settings, { model: 'claude-opus-5-5', effort: 'high' }, [
      { name: 'hat a', layer: 'a', settings: { effortLevel: 'low' } },
    ]);
    expect(settings).toEqual({
      model: 'claude-opus-5-5',
      modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' }, 'claude-opus-5-5': { effortLevel: 'high' } },
    });
    expect(env).toEqual({});
    expect(findings.map((f) => f.path)).toEqual(['effortLevel']);
  });

  it('sends max to the launcher as CLAUDE_CODE_EFFORT_LEVEL, since settings files refuse it', () => {
    const settings: Record<string, unknown> = {};
    const { env } = applyModel('claude-code', settings, { model: 'claude-opus-5-5', effort: 'max' }, []);
    expect(env).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: 'max' });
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
