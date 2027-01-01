/** The guard wired into the real compiler, on a small hats repo in a temp folder. */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { compile } from '../../core/compile.ts';
import type { HarnessCatalog } from '../../types.ts';
import { createSubagentGuardContributor } from './contributor.ts';

const catalog: HarnessCatalog = {
  schema: 1,
  hosts: {
    'claude-code': { host: 'claude-code', models: [{ id: 'claude-model', efforts: ['high'], evidence: 'test' }] },
    codex: { host: 'codex', models: [{ id: 'codex-model', efforts: ['high'], evidence: 'test' }] },
  },
};

function repo(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'guard-repo-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const band = [{ model: 'claude-model', effort: 'high' }, { model: 'codex-model', effort: 'high' }];
const baseRepo = {
  'layers/baseline/layer.json': { name: 'baseline' },
  'layers/baseline/subagents.json': { types: { default: {}, 'general-purpose': {}, Explore: {}, Plan: {}, 'statusline-setup': {}, claude: {}, explorer: {}, worker: {} } },
  'layers/review-duty/layer.json': { name: 'review-duty' },
  'layers/review-duty/subagents.json': {
    types: { reviewer: { 'claude-code': { deny: ['Bash'] }, codex: { deny: ['Bash', 'apply_patch'] } } },
  },
  'layers/plain/layer.json': { name: 'plain', settings: { 'claude-code': { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] } } } },
  'layers/code-reviewer/layer.json': { name: 'code-reviewer', hat: true, layers: ['baseline', 'plain', 'review-duty'], modelBand: band },
  'layers/pm/layer.json': { name: 'pm', hat: true, layers: ['plain'], modelBand: band },
};

function file(result: Awaited<ReturnType<typeof compile>>, path: string): string {
  const change = result.changes.find((c) => c.path === path);
  if (!change || change.type !== 'write') throw new Error(`no write for ${path}`);
  return String(change.content);
}

describe('subagent guard contributor in compile()', () => {
  it('adds the guard to both roots and keeps the layers own hooks', async () => {
    const result = await compile({
      repoDir: repo(baseRepo),
      hat: 'code-reviewer',
      outDir: mkdtempSync(join(tmpdir(), 'guard-out-')),
      catalog,
      contributors: [createSubagentGuardContributor()],
    });
    expect(result.failed).toBe(false);
    expect(result.build.hosts['claude-code'].status).toBe('built');
    expect(result.build.hosts.codex.status).toBe('built');

    const claude = JSON.parse(file(result, '.claude/settings.json'));
    const commands = claude.hooks.PreToolUse.flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command));
    expect(commands).toEqual(['node "$CLAUDE_CONFIG_DIR/agent-hats/subagent-guard.mjs" PreToolUse', 'true']);

    const codex = parseToml(file(result, '.codex/config.toml')) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
    expect(codex.hooks.PreToolUse[0]!.hooks[0]!.command).toBe('node "$CODEX_HOME/agent-hats/subagent-guard.mjs" PreToolUse || exit 2');

    const rules = JSON.parse(file(result, '.codex/agent-hats/subagent-guard.rules.json'));
    expect(rules.types.reviewer.deny).toEqual(['Bash', 'apply_patch']);
    expect(rules.inputsHash).toBe(result.build.inputsHash);
    expect(file(result, '.claude/agent-hats/subagent-guard.mjs')).toContain('export function decide');

    const codes = result.build.findings.map((f) => f.code);
    expect(codes).not.toContain('subagent-guard-builtins-blocked');
    expect(codes).toContain('subagent-guard-needs-codex-trust');
  });

  it('changes nothing for a hat that declares no subagent types', async () => {
    const result = await compile({
      repoDir: repo(baseRepo),
      hat: 'pm',
      outDir: mkdtempSync(join(tmpdir(), 'guard-out-')),
      catalog,
      contributors: [createSubagentGuardContributor()],
    });
    expect(result.changes.some((c) => c.path.includes('subagent-guard'))).toBe(false);
    expect(result.build.findings.some((f) => f.code.startsWith('subagent-guard'))).toBe(false);
  });

  it('does not build a host whose layers would switch the guard off', async () => {
    const result = await compile({
      repoDir: repo({
        ...baseRepo,
        'layers/quiet/layer.json': { name: 'quiet', settings: { 'claude-code': { disableAllHooks: true } } },
        'layers/code-reviewer/layer.json': { name: 'code-reviewer', hat: true, layers: ['baseline', 'review-duty', 'quiet'], modelBand: band },
      }),
      hat: 'code-reviewer',
      outDir: mkdtempSync(join(tmpdir(), 'guard-out-')),
      catalog,
      contributors: [createSubagentGuardContributor()],
    });
    expect(result.build.hosts['claude-code']).toMatchObject({ status: 'skipped', reason: 'hard-finding' });
    expect(result.build.hosts.codex.status).toBe('built');
  });

  it('does not build a host with an invalid declaration', async () => {
    const result = await compile({
      repoDir: repo({ ...baseRepo, 'layers/review-duty/subagents.json': { types: { reviewer: { claude: { deny: ['Bash'] } } } } }),
      hat: 'code-reviewer',
      outDir: mkdtempSync(join(tmpdir(), 'guard-out-')),
      catalog,
      contributors: [createSubagentGuardContributor()],
    });
    expect(result.build.hosts['claude-code'].status).toBe('skipped');
    expect(result.build.hosts.codex.status).toBe('skipped');
    expect(result.build.findings).toContainEqual(expect.objectContaining({ code: 'subagent-limits-invalid', host: 'claude-code' }));
  });
});
