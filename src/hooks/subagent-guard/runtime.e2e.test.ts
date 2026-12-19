/** Runs the real script the way a host does: JSON on stdin, decision in the exit code. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HostId } from '../../types.ts';
import { captureRuntimeSource, guardCommand, guardRuntimeSource, GUARD_DIR, GUARD_SCRIPT } from './generate.ts';
import { RULES_FILENAME } from './runtime.mjs';
import { fixture, rules } from './test-helpers.ts';

const ENV_VAR: Record<HostId, string> = { 'claude-code': 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };

function compiledRoot(host: HostId, rulesText?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'guard-root-'));
  const dir = join(root, GUARD_DIR);
  mkdirSync(dir);
  writeFileSync(join(dir, GUARD_SCRIPT), guardRuntimeSource());
  const r = rules(host, { reviewer: { deny: ['Bash'] }, default: { deny: [] } });
  writeFileSync(join(dir, RULES_FILENAME), rulesText ?? JSON.stringify(r));
  return root;
}

/** Runs the exact command the generated hook entry holds, through sh, as both hosts do. */
function runHook(host: HostId, root: string, stdin: string) {
  const res = spawnSync('sh', ['-c', guardCommand(host)], {
    input: stdin,
    env: { ...process.env, [ENV_VAR[host]]: root },
    encoding: 'utf8',
  });
  return { code: res.status, stderr: res.stderr };
}

describe.each(['claude-code', 'codex'] as const)('guard script on %s', (host) => {
  const main = JSON.stringify(fixture(host, 'pretooluse-main').payload);
  const sub = JSON.stringify(fixture(host, 'pretooluse-subagent-reviewer').payload);

  it('exits 0 with no output for the main agent', () => {
    const res = runHook(host, compiledRoot(host), main);
    expect(res).toEqual({ code: 0, stderr: '' });
  });
  it('exits 2 with the reason on stderr for a denied subagent tool', () => {
    const res = runHook(host, compiledRoot(host), sub);
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/subagent type "reviewer" may not use Bash/);
  });
  it('exits 2 on input that is not JSON', () => {
    expect(runHook(host, compiledRoot(host), 'not json').code).toBe(2);
  });
  it('exits 2 when the rules file is unreadable or wrong', () => {
    expect(runHook(host, compiledRoot(host, '{"schema":1'), main).code).toBe(2);
    expect(runHook(host, compiledRoot(host, '{"schema":9,"host":"codex","types":{}}'), main).code).toBe(2);
  });
});

describe('when the script cannot run at all', () => {
  const main = JSON.stringify(fixture('codex', 'pretooluse-main').payload);
  it('Codex: `|| exit 2` turns a missing script into a block', () => {
    const empty = mkdtempSync(join(tmpdir(), 'guard-empty-'));
    expect(runHook('codex', empty, main).code).toBe(2);
  });
  it('Claude: node exits non-zero, which onFailure "block" turns into a block (host side)', () => {
    const empty = mkdtempSync(join(tmpdir(), 'guard-empty-'));
    const res = runHook('claude-code', empty, main);
    expect(res.code).not.toBe(0);
  });
});

describe('capture script', () => {
  it('copies the payload to the capture folder and never blocks', () => {
    const root = mkdtempSync(join(tmpdir(), 'capture-root-'));
    const out = join(root, 'captures');
    const script = join(root, 'hook-capture.mjs');
    writeFileSync(script, captureRuntimeSource());
    const payload = fixture('codex', 'pretooluse-main').payload;
    const res = spawnSync(process.execPath, [script, 'codex'], {
      input: JSON.stringify(payload),
      env: { ...process.env, AGENT_HATS_HOOK_CAPTURE_DIR: out },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    const files = readdirSync(out);
    expect(files).toHaveLength(1);
    const saved = JSON.parse(readFileSync(join(out, files[0]!), 'utf8'));
    expect(saved.host).toBe('codex');
    expect(saved.payload).toEqual(payload);
  });
  it('does nothing without AGENT_HATS_HOOK_CAPTURE_DIR', () => {
    const root = mkdtempSync(join(tmpdir(), 'capture-root-'));
    const script = join(root, 'hook-capture.mjs');
    writeFileSync(script, captureRuntimeSource());
    const env = { ...process.env };
    delete env.AGENT_HATS_HOOK_CAPTURE_DIR;
    const res = spawnSync(process.execPath, [script, 'codex'], { input: '{}', env, encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(readdirSync(root)).toEqual(['hook-capture.mjs']);
  });
});
