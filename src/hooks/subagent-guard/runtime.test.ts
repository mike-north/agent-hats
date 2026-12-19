import { describe, expect, it } from 'vitest';
import { checkRules, decide, patternMatches } from './runtime.mjs';
import { fixture, rules } from './test-helpers.ts';

const reviewerOnly = (host: 'claude-code' | 'codex', deny: string[]) => rules(host, { reviewer: { deny }, default: { deny: [] } });

describe('decide: Claude Code', () => {
  const main = fixture('claude-code', 'pretooluse-main').payload;
  const sub = fixture('claude-code', 'pretooluse-subagent-reviewer').payload;
  const r = reviewerOnly('claude-code', ['Bash', 'mcp__github__*']);

  it('leaves the main agent alone', () => {
    expect(decide(main, r)).toEqual({ allow: true });
  });
  it('treats agent_type without agent_id as the main session started with --agent', () => {
    expect(decide({ ...main, agent_type: 'reviewer' }, r)).toEqual({ allow: true });
  });
  it("blocks a denied tool for the subagent's type", () => {
    const d = decide(sub, r);
    expect(d.allow).toBe(false);
    expect(!d.allow && d.reason).toMatch(/"reviewer" may not use Bash/);
  });
  it('lets the subagent use other tools', () => {
    expect(decide({ ...sub, tool_name: 'Read' }, r)).toEqual({ allow: true });
  });
  it('matches wildcard patterns', () => {
    expect(decide({ ...sub, tool_name: 'mcp__github__create_pull_request' }, r).allow).toBe(false);
    expect(decide({ ...sub, tool_name: 'mcp__gitlab__x' }, r).allow).toBe(true);
  });
  it('blocks an undeclared subagent type outright', () => {
    const d = decide({ ...sub, agent_type: 'general-purpose', tool_name: 'Read' }, r);
    expect(!d.allow && d.reason).toMatch(/not declared/);
  });
  it('fails closed on agent_id without agent_type', () => {
    const { agent_type: _t, ...rest } = sub;
    expect(decide(rest, r).allow).toBe(false);
  });
  it('does not resolve type names through the prototype', () => {
    for (const t of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(decide({ ...sub, agent_type: t }, r).allow).toBe(false);
    }
  });
});

describe('decide: Codex', () => {
  const main = fixture('codex', 'pretooluse-main').payload;
  const sub = fixture('codex', 'pretooluse-subagent-reviewer').payload;
  const dflt = fixture('codex', 'pretooluse-subagent-default').payload;
  const r = reviewerOnly('codex', ['Bash', 'Edit']);

  it('allows the main agent when its transcript is named after the session', () => {
    expect(decide(main, r)).toEqual({ allow: true });
  });
  it("blocks a denied tool for the subagent's type", () => {
    expect(decide(sub, r).allow).toBe(false);
  });
  it('applies Codex aliases: Edit covers apply_patch, Agent covers spawn_agent', () => {
    expect(decide({ ...sub, tool_name: 'apply_patch' }, r).allow).toBe(false);
    expect(decide({ ...sub, tool_name: 'spawn_agent' }, reviewerOnly('codex', ['Agent'])).allow).toBe(false);
    expect(patternMatches('Write', 'apply_patch', 'claude-code')).toBe(false);
  });
  it('allows a declared type with no limits', () => {
    expect(decide(dflt, r)).toEqual({ allow: true });
  });
  it('blocks the untyped "default" subagent when the profile does not declare it', () => {
    expect(decide(dflt, rules('codex', { reviewer: { deny: [] } })).allow).toBe(false);
  });
  it('applies type rules even when agent_id is missing', () => {
    const { agent_id: _id, ...rest } = sub;
    expect(decide(rest, r).allow).toBe(false);
    expect(decide({ ...rest, tool_name: 'Read' }, r).allow).toBe(true);
  });
  it('fails closed on agent_id without agent_type', () => {
    const { agent_type: _t, ...rest } = sub;
    expect(decide(rest, r).allow).toBe(false);
  });
  it('fails closed when the fields are missing and the transcript is not the session one', () => {
    const { agent_type: _t, agent_id: _id, ...rest } = sub;
    const d = decide(rest, r);
    expect(!d.allow && d.reason).toMatch(/cannot be confirmed as the main agent/);
  });
  it('fails closed when the transcript path is null or missing', () => {
    expect(decide({ ...main, transcript_path: null }, r).allow).toBe(false);
    const { transcript_path: _tp, ...rest } = main;
    expect(decide(rest, r).allow).toBe(false);
  });
  it('only looks at the file name, not the folders, for the session id', () => {
    const tp = `/tmp/${main.session_id as string}/rollout-other.jsonl`;
    expect(decide({ ...main, transcript_path: tp }, r).allow).toBe(false);
  });
});

describe('decide: bad input and bad rules', () => {
  const main = fixture('claude-code', 'pretooluse-main').payload;
  const r = reviewerOnly('claude-code', []);
  it.each([
    ['not an object', 'x'],
    ['an array', []],
    ['wrong event', { ...main, hook_event_name: 'PostToolUse' }],
    ['no tool_name', { ...main, tool_name: undefined }],
    ['empty tool_name', { ...main, tool_name: '' }],
    ['no session_id', { ...main, session_id: undefined }],
    ['non-string agent_id', { ...main, agent_id: 7 }],
    ['empty agent_type', { ...main, agent_type: '' }],
  ])('blocks on %s', (_label, input) => {
    expect(decide(input, r).allow).toBe(false);
  });
  it.each([
    ['null', null],
    ['wrong schema', { ...r, schema: 2 }],
    ['unknown host', { ...r, host: 'cursor' }],
    ['no types', { ...r, types: undefined }],
    ['deny not a list', { ...r, types: { reviewer: { deny: 'Bash' } } }],
    ['empty pattern', { ...r, types: { reviewer: { deny: [''] } } }],
  ])('blocks when the rules are %s', (_label, bad) => {
    expect(checkRules(bad)).toBeTypeOf('string');
    expect(decide(main, bad).allow).toBe(false);
  });
  it('a lone * denies every tool', () => {
    expect(patternMatches('*', 'Anything', 'codex')).toBe(true);
  });
  it('escapes regex characters in patterns', () => {
    expect(patternMatches('mcp__a.b__*', 'mcp__aXb__x', 'claude-code')).toBe(false);
    expect(patternMatches('mcp__a.b__*', 'mcp__a.b__x', 'claude-code')).toBe(true);
  });
});
