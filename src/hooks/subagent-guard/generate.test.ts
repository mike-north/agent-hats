import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { generateSubagentGuard, guardHookSettings, HOST_BUILTIN_AGENT_TYPES } from './generate.ts';
import { mergeDeclarations } from './limits.ts';

const merged = mergeDeclarations([
  { layer: 'baseline', declaration: { types: { default: {}, 'general-purpose': {}, Explore: {}, Plan: {}, 'statusline-setup': {}, claude: {}, explorer: {}, worker: {} } } },
  { layer: 'code-reviewer', declaration: { types: { reviewer: { 'claude-code': { deny: ['Bash'] }, codex: { deny: ['Bash', 'apply_patch'] } } } } },
]);
const noLayers = [{ name: 'baseline', settings: { 'claude-code': {}, codex: {} } }];

describe('generateSubagentGuard', () => {
  it('adds nothing when no layer declares subagent types', () => {
    const none = mergeDeclarations([]);
    expect(generateSubagentGuard({ host: 'codex', profile: 'pm', merged: none, layers: noLayers })).toEqual({});
  });

  it.each(['claude-code', 'codex'] as const)('writes the script and rules inside the %s root', (host) => {
    const result = generateSubagentGuard({ host, profile: 'code-reviewer', inputsHash: 'abc', merged, layers: noLayers });
    const root = host === 'claude-code' ? '.claude' : '.codex';
    expect(result.changes?.map((c) => c.path)).toEqual([`${root}/agent-hats/subagent-guard.mjs`, `${root}/agent-hats/subagent-guard.rules.json`]);
    const rulesChange = result.changes?.[1];
    const rules = JSON.parse(rulesChange?.type === 'write' ? String(rulesChange.content) : '');
    expect(rules.host).toBe(host);
    expect(rules.profile).toBe('code-reviewer');
    expect(rules.inputsHash).toBe('abc');
    expect(rules.types.reviewer.deny).toEqual(host === 'codex' ? ['Bash', 'apply_patch'] : ['Bash']);
    expect(rules.types.default.deny).toEqual([]);
  });

  it('Claude hook: every tool, blocks on failure; lifecycle events only record', () => {
    const settings = guardHookSettings('claude-code') as { hooks: Record<string, { matcher: string; hooks: Record<string, unknown>[] }[]> };
    expect(Object.keys(settings.hooks)).toEqual(['PreToolUse', 'SubagentStart', 'SubagentStop', 'SessionEnd']);
    expect(settings.hooks.PreToolUse).toEqual([
      {
        matcher: '*',
        hooks: [{ type: 'command', command: 'node "$CLAUDE_CONFIG_DIR/agent-hats/subagent-guard.mjs" PreToolUse', timeout: 10, onFailure: 'block' }],
      },
    ]);
    for (const event of ['SubagentStart', 'SubagentStop', 'SessionEnd']) {
      const handler = settings.hooks[event]![0]!.hooks[0]!;
      expect(handler.command).toBe(`node "$CLAUDE_CONFIG_DIR/agent-hats/subagent-guard.mjs" ${event}`);
      expect(handler.onFailure).toBeUndefined();
    }
  });

  it('Codex lifecycle hooks can never fail', () => {
    const settings = guardHookSettings('codex') as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    expect(Object.keys(settings.hooks)).toEqual(['PreToolUse', 'SubagentStart', 'SubagentStop']);
    expect(settings.hooks.SubagentStop![0]!.hooks[0]!.command).toBe('node "$CODEX_HOME/agent-hats/subagent-guard.mjs" SubagentStop || true');
  });

  it('turns the dropped-field canary on in the rules', () => {
    const result = generateSubagentGuard({ host: 'claude-code', profile: 'p', merged, layers: noLayers });
    const change = result.changes?.[1];
    const rules = JSON.parse(change?.type === 'write' ? String(change.content) : '');
    expect(rules.canary).toEqual({ graceSeconds: 45, maxLiveSeconds: 1800 });
  });

  it('Codex hook: every tool, non-zero exits become blocks, renders as config.toml', () => {
    const settings = guardHookSettings('codex');
    const toml = stringifyToml(settings);
    expect(toml).toContain('[[hooks.PreToolUse]]');
    expect(toml).toContain('[[hooks.PreToolUse.hooks]]');
    expect(parseToml(toml)).toEqual(settings);
    const handler = (settings.hooks as { PreToolUse: { hooks: { command: string }[] }[] }).PreToolUse[0]!.hooks[0]!;
    expect(handler.command).toBe('node "$CODEX_HOME/agent-hats/subagent-guard.mjs" PreToolUse || exit 2');
  });

  it('flags built-in types the profile did not declare', () => {
    const partial = mergeDeclarations([{ layer: 'code-reviewer', declaration: { types: { reviewer: {} } } }]);
    const claude = generateSubagentGuard({ host: 'claude-code', profile: 'p', merged: partial, layers: noLayers });
    const finding = claude.findings?.find((f) => f.code === 'subagent-guard-builtins-blocked');
    expect(finding?.severity).toBe('soft');
    for (const { type } of HOST_BUILTIN_AGENT_TYPES['claude-code']) expect(finding?.message).toContain(type);
    const full = generateSubagentGuard({ host: 'claude-code', profile: 'p', merged, layers: noLayers });
    expect(full.findings?.some((f) => f.code === 'subagent-guard-builtins-blocked')).toBe(false);
  });

  it('reminds that Codex skips untrusted hooks', () => {
    const codex = generateSubagentGuard({ host: 'codex', profile: 'p', merged, layers: noLayers });
    expect(codex.findings?.map((f) => f.code)).toContain('subagent-guard-needs-codex-trust');
  });

  it('is a hard finding when a layer disables hooks', () => {
    const claude = generateSubagentGuard({
      host: 'claude-code',
      profile: 'p',
      merged,
      layers: [{ name: 'quiet', settings: { 'claude-code': { disableAllHooks: true }, codex: {} } }],
    });
    expect(claude.findings).toContainEqual(expect.objectContaining({ severity: 'hard', code: 'subagent-guard-hooks-disabled', layer: 'quiet' }));
    const codex = generateSubagentGuard({
      host: 'codex',
      profile: 'p',
      merged,
      layers: [{ name: 'quiet', settings: { 'claude-code': {}, codex: { features: { hooks: false } } } }],
    });
    expect(codex.findings).toContainEqual(expect.objectContaining({ severity: 'hard', code: 'subagent-guard-hooks-disabled', path: 'features.hooks' }));
  });

  it('adds the capture hook next to the guard when asked', () => {
    const result = generateSubagentGuard({ host: 'codex', profile: 'p', merged, layers: noLayers, capture: true });
    expect(result.changes?.map((c) => c.path)).toContain('.codex/agent-hats/hook-capture.mjs');
    const hooks = (result.settings as { hooks: Record<string, unknown[]> }).hooks;
    expect(hooks.PreToolUse).toHaveLength(2);
    expect(hooks.SubagentStart).toHaveLength(2);
  });
});
