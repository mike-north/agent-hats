import { describe, expect, it } from 'vitest';
import { collectSubagentLimits, mergeDeclarations, parseDeclaration } from './limits.ts';
import { layer } from './test-helpers.ts';


describe('parseDeclaration', () => {
  it('accepts types with per-host deny lists and empty entries', () => {
    const { declaration, findings } = parseDeclaration(
      { types: { reviewer: { 'claude-code': { deny: ['Bash'] }, codex: {} }, Explore: {} } },
      'layer-a',
    );
    expect(findings).toEqual([]);
    expect(declaration?.types).toEqual({ reviewer: { 'claude-code': { deny: ['Bash'] }, codex: {} }, Explore: {} });
  });
  it.each([
    ['not an object', []],
    ['no types', {}],
    ['unknown top key', { types: {}, agents: {} }],
    ['unknown host, with a hint', { types: { r: { claude: { deny: ['Bash'] } } } }],
    ['deny not a list', { types: { r: { codex: { deny: 'Bash' } } } }],
    ['blank pattern', { types: { r: { codex: { deny: [' '] } } } }],
    ['unknown key in host limits', { types: { r: { codex: { allow: ['Bash'] } } } }],
    ['blank type name', { types: { ' ': {} } }],
  ])('gives a hard finding for %s', (_label, value) => {
    const { findings } = parseDeclaration(value, 'layer-a');
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.severity === 'hard' && f.code === 'subagent-limits-invalid')).toBe(true);
  });
  it('suggests claude-code for "claude"', () => {
    const { findings } = parseDeclaration({ types: { r: { claude: {} } } }, 'layer-a');
    expect(findings[0]?.message).toMatch(/Did you mean "claude-code"/);
  });
});

describe('mergeDeclarations', () => {
  it('unions types and deny lists in wearing order, without duplicates', () => {
    const merged = mergeDeclarations([
      { layer: 'a', declaration: { types: { reviewer: { codex: { deny: ['Bash'] } }, default: {} } } },
      { layer: 'b', declaration: { types: { reviewer: { codex: { deny: ['apply_patch', 'Bash'] }, 'claude-code': { deny: ['Edit'] } } } } },
      { layer: 'c', declaration: { types: {} } },
    ]);
    expect(merged.declaredBy).toEqual(['a', 'b']);
    expect(merged.types.codex).toEqual({ reviewer: ['Bash', 'apply_patch'], default: [] });
    expect(merged.types['claude-code']).toEqual({ reviewer: ['Edit'], default: [] });
    expect(merged.sources.codex.reviewer).toEqual([
      { pattern: 'Bash', layer: 'a' },
      { pattern: 'apply_patch', layer: 'b' },
    ]);
  });
  it('keeps odd type names as own properties', () => {
    const merged = mergeDeclarations([{ layer: 'a', declaration: { types: JSON.parse('{"__proto__": {}, "constructor": {}}') } }]);
    expect(Object.keys(merged.types.codex).sort()).toEqual(['__proto__', 'constructor']);
  });
});

describe('collectSubagentLimits', () => {
  it('reads subagents.json from each layer folder', async () => {
    const { merged, findings } = await collectSubagentLimits([
      layer('baseline', { types: { 'general-purpose': {}, default: {} } }),
      layer('no-subagents'),
      layer('code-reviewer', { types: { reviewer: { 'claude-code': { deny: ['Bash'] } } } }),
    ]);
    expect(findings).toEqual([]);
    expect(merged.declaredBy).toEqual(['baseline', 'code-reviewer']);
    expect(Object.keys(merged.types['claude-code'])).toEqual(['general-purpose', 'default', 'reviewer']);
  });
  it('reports invalid JSON as a hard finding', async () => {
    const { findings } = await collectSubagentLimits([layer('bad', '{ nope')]);
    expect(findings[0]).toMatchObject({ severity: 'hard', code: 'subagent-limits-invalid', layer: 'bad' });
  });
  it('prefers an inline subagents field when the loader provides one', async () => {
    const l = { ...layer('inline'), subagents: { types: { x: {} } } };
    const { merged } = await collectSubagentLimits([l]);
    expect(Object.keys(merged.types.codex)).toEqual(['x']);
  });
});
