/** Which settings a hat gets from the layers it builds on (src/core/combined.ts). */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { compile } from '../src/core/compile.ts';
import type { BuildResult } from '../src/types.ts';
import { testCatalog } from './helpers.ts';

async function build(layers: Record<string, object>, files: Record<string, string> = {}): Promise<BuildResult> {
  const repoDir = await mkdtemp(join(tmpdir(), 'hats-combined-'));
  for (const [path, content] of [...Object.entries(files), ...Object.entries(layers).map(([name, rest]) => [`${name}/layer.json`, JSON.stringify({ name, ...rest })] as const)]) {
    await mkdir(dirname(join(repoDir, 'layers', path)), { recursive: true });
    await writeFile(join(repoDir, 'layers', path), content);
  }
  return compile({ repoDir, hat: 'pm', outDir: join(repoDir, 'out'), catalog: await testCatalog() });
}
const read = (r: BuildResult, path: string): string => {
  const change = r.changes.find((c) => c.type === 'write' && c.path === path);
  return change?.type === 'write' ? String(change.content) : '';
};
const claude = (r: BuildResult) => JSON.parse(read(r, '.claude/settings.json'));
const codex = (r: BuildResult) => parse(read(r, '.codex/config.toml'));
const notes = (r: BuildResult) => r.build.findings.filter((f) => f.code === 'setting-not-combined');
const pm = (rest: object = {}) => ({ hat: true, layers: ['baseline'], ...rest });

describe('settings from lower layers', () => {
  const combined = {
    'claude-code': {
      env: { A: '1' }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] }, model: 'claude-opus-5-5', modelSettings: { 'claude-opus-5-5': { effortLevel: 'low' } },
      enabledPlugins: { 'p@m': true }, extraKnownMarketplaces: { m: { source: { source: 'github', repo: 'a/b' } } }, deniedMcpServers: [{ serverName: 's' }], skillOverrides: { s: 'off' },
    },
    codex: {
      model: 'gpt-6.1-sol', model_reasoning_effort: 'low', mcp_servers: { s: { command: 'c' } }, plugins: { 'p@m': { enabled: true } }, agents: { a: { description: 'd' } },
      shell_environment_policy: { set: { A: '1' } }, skills: { config: [{ path: '/x', enabled: false }] },
    },
  };
  const rest = {
    'claude-code': { theme: 'dark', statusLine: { type: 'command', command: 's' }, sandbox: { enabled: true }, permissions: { defaultMode: 'plan', deny: ['Read(x)'] } },
    codex: { sandbox_mode: 'read-only', approval_policy: 'never', tui: { theme: 'x' }, features: { a: true, b: false }, agents: { max_threads: 2 }, shell_environment_policy: { inherit: 'none' }, model_provider: 'p', model_providers: { p: { name: 'P' } } },
  };
  const merged = (host: 'claude-code' | 'codex') => ({ ...rest[host], ...combined[host] });
  const both = {
    'claude-code': merged('claude-code'),
    codex: { ...merged('codex'), agents: { ...rest.codex.agents, ...combined.codex.agents }, shell_environment_policy: { ...rest.codex.shell_environment_policy, ...combined.codex.shell_environment_policy } },
  };

  it('are only those that layers combine; the rest is left out with a note, and the build goes on', async () => {
    const r = await build({ baseline: { settings: both }, pm: pm() });
    expect(r.build.hosts).toMatchObject({ 'claude-code': { status: 'built' }, codex: { status: 'built' } });
    expect(claude(r)).toEqual({ ...combined['claude-code'], permissions: { deny: ['Read(x)'] } });
    expect(codex(r)).toEqual(combined.codex);
    const [forClaude, forCodex] = notes(r);
    expect(forClaude!.message).toBe(
      "baseline sets theme, statusLine.type, statusLine.command, sandbox.enabled, permissions.defaultMode for claude-code, which pm doesn't get: taking these settings from a layer isn't supported yet. So sandbox rules from baseline don't apply. To have them, set them in pm.",
    );
    for (const key of ['sandbox_mode', 'approval_policy', 'tui.theme', 'features.a', 'features.b', 'agents.max_threads', 'shell_environment_policy.inherit', 'model_provider', 'model_providers.p']) expect(forCodex!.message).toContain(key);
    expect(r.build.leftOutSettings).toContainEqual({ host: 'codex', layer: 'baseline', path: 'features.a' });
  });

  it('all work when the worn hat sets them, and nothing is noted', async () => {
    const r = await build({ pm: { hat: true, settings: both } });
    expect(claude(r)).toEqual({ ...both['claude-code'] });
    expect(codex(r)).toEqual(both.codex);
    expect(notes(r)).toEqual([]);
    expect(r.build).not.toHaveProperty('leftOutSettings');
  });

  it("need no note when the hat sets the value itself or omits it, and say nothing of the sandbox when it isn't about that", async () => {
    const r = await build({ baseline: { settings: { 'claude-code': { theme: 'dark', outputStyle: 'x', cleanupPeriodDays: 9 } } }, pm: pm({ settings: { 'claude-code': { theme: 'light' } }, omit: { settings: { 'claude-code': [['outputStyle']] } } }) });
    expect(claude(r)).toEqual({ theme: 'light' });
    expect(notes(r).map((f) => f.message)).toEqual(["baseline sets cleanupPeriodDays for claude-code, which pm doesn't get: taking this setting from a layer isn't supported yet. To have it, set it in pm."]);
    expect(r.build.findings.map((f) => f.code)).toEqual(['setting-not-combined']);
  });

  it('that a session saved in a lower hat are left out without a note, and listed in the build', async () => {
    const r = await build(
      { baseline: { hat: true, settings: { codex: { tui: { theme: 'x' } } } }, pm: pm() },
      { 'baseline/settings.claude-code.local.json': JSON.stringify({ theme: 'dark', env: { A: '1' } }), 'baseline/settings.codex.local.toml': 'personality = "p"\n[tui]\ntheme = "y"\n' },
    );
    expect(claude(r)).toEqual({ env: { A: '1' } });
    expect(notes(r).map((f) => f.message)).toEqual([expect.stringMatching(/^baseline sets tui\.theme for codex/)]);
    expect(r.build.leftOutSettings).toEqual([
      { host: 'claude-code', layer: 'baseline', path: 'theme', session: true },
      { host: 'codex', layer: 'baseline', path: 'tui.theme' },
      { host: 'codex', layer: 'baseline', path: 'personality', session: true },
    ]);
  });

  it("leave no part of a Codex provider that Codex would refuse", async () => {
    const r = await build({ baseline: { settings: { codex: { model_providers: { p: { name: 'P' } } } } }, pm: pm({ settings: { codex: { model_providers: { p: { base_url: 'https://x.test' } } } } }) });
    expect(codex(r)).not.toHaveProperty('model_providers');
    expect(r.build.findings.map((f) => f.code)).toEqual(['setting-not-combined', 'omitted-settings-unused']);
  });
});
