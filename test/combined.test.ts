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
      enabledPlugins: { 'p@m': true }, extraKnownMarketplaces: { m: { source: { source: 'github', repo: 'a/b' } } }, deniedMcpServers: [{ serverName: 's' }], skillOverrides: { s: 'off' }, maxEffortLevel: 'high',
    },
    codex: {
      model: 'gpt-6.1-sol', model_reasoning_effort: 'low', mcp_servers: { s: { command: 'c' } }, plugins: { 'p@m': { enabled: true } }, agents: { max_threads: 2, a: { description: 'd' } },
      shell_environment_policy: { set: { A: '1' } }, skills: { config: [{ path: '/x', enabled: false }] },
    },
  };
  const rest = {
    'claude-code': { theme: 'dark', statusLine: { type: 'command', command: 's' }, sandbox: { enabled: true }, permissions: { defaultMode: 'plan', deny: ['Read(x)'] } },
    codex: { sandbox_mode: 'read-only', approval_policy: 'never', tui: { theme: 'x' }, features: { a: true, b: false }, shell_environment_policy: { inherit: 'none' }, model_provider: 'p', model_providers: { p: { name: 'P' } } },
  };
  const merged = (host: 'claude-code' | 'codex') => ({ ...rest[host], ...combined[host] });
  const both = {
    'claude-code': merged('claude-code'),
    codex: { ...merged('codex'), shell_environment_policy: { ...rest.codex.shell_environment_policy, ...combined.codex.shell_environment_policy } },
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
    for (const key of ['sandbox_mode', 'approval_policy', 'tui.theme', 'features.a', 'features.b', 'shell_environment_policy.inherit', 'model_provider', 'model_providers.p']) expect(forCodex!.message).toContain(key);
    expect(forCodex!.message).toContain('its default provider');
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

  it('need no note for a list the hat has all of, or an output style its system prompt replaces', async () => {
    const sandbox = (...denyRead: string[]) => ({ settings: { 'claude-code': { sandbox: { filesystem: { denyRead } } } } });
    expect(notes(await build({ baseline: sandbox('a'), pm: pm(sandbox('b', 'a')) }))).toEqual([]);
    expect(notes(await build({ baseline: sandbox('a', 'c'), pm: pm(sandbox('a')) }))).toHaveLength(1);
    expect(notes(await build({ baseline: { settings: { 'claude-code': { outputStyle: 'x' }, codex: { developer_instructions: 'x' } } }, pm: pm({ systemPrompt: 'p' }) }))).toEqual([]);
    expect(notes(await build({ baseline: { settings: { codex: { windows: { sandbox: 'elevated' } } } }, pm: pm() }))[0]!.message).toContain('sandbox rules');
  });

  it("leave out the hat's part of a setting that works only whole, also when a session set either part", async () => {
    const half = JSON.stringify({ statusLine: { command: 'b' }, permissions: { deny: ['Read(y)'] } });
    const whole = { statusLine: { type: 'command', command: 'a' } };
    for (const r of [
      await build({ baseline: { settings: { 'claude-code': whole } }, pm: pm() }, { 'pm/settings.claude-code.local.json': half }),
      await build({ baseline: { hat: true }, pm: pm() }, { 'baseline/settings.claude-code.local.json': JSON.stringify(whole), 'pm/settings.claude-code.local.json': half }),
    ]) {
      expect(claude(r)).toEqual({ permissions: { deny: ['Read(y)'] } });
      expect(r.build.findings).toContainEqual(expect.objectContaining({ code: 'setting-incomplete', path: 'statusLine', layer: 'pm' }));
      expect(notes(r)).toEqual([]);
    }
    // Also when nothing below has the rest any more, or the hat omits it.
    for (const r of [
      await build({ baseline: {}, pm: pm() }, { 'pm/settings.claude-code.local.json': half }),
      await build({ baseline: { settings: { 'claude-code': whole } }, pm: pm({ omit: { settings: { 'claude-code': [['statusLine']] } } }) }, { 'pm/settings.claude-code.local.json': half }),
    ]) {
      expect(claude(r)).not.toHaveProperty('statusLine');
      expect(r.build.findings.map((f) => f.code)).toEqual(['setting-incomplete']);
      expect(r.build.findings[0]!.message).toContain('without type.');
    }
    const own = { statusLine: { type: 'command', command: 'mine' } };
    expect(claude(await build({ baseline: { settings: { 'claude-code': whole } }, pm: pm({ settings: { 'claude-code': own } }) }))).toEqual(own);
  });

  it("leave no part of a Codex table that Codex would refuse, and say when Codex won't start", async () => {
    const r = await build({
      baseline: { settings: { codex: { model_providers: { p: { name: 'P' } }, otel: { exporter: { 'otlp-http': { endpoint: 'e', protocol: 'json' } } } } } },
      pm: pm({ settings: { codex: { model_provider: 'p', model_providers: { p: { base_url: 'https://x.test' }, q: { name: 'Q' } }, otel: { environment: 'x', exporter: { 'otlp-http': { protocol: 'binary' } } } } } }),
    });
    expect(codex(r)).toEqual({ model_provider: 'p', model_providers: { q: { name: 'Q' } }, otel: { environment: 'x' } });
    const aws = { model_provider: 'amazon-bedrock-runtime', model_providers: { 'amazon-bedrock-runtime': { aws: { region: 'r' } }, 'amazon-bedrock': { aws: { region: 'r' } } } };
    expect(codex(await build({ pm: { hat: true, settings: { codex: aws } } }))).toEqual(aws);
    const needs = r.build.findings.filter((f) => ['setting-incomplete', 'codex-needs-layer-setting'].includes(f.code));
    expect(needs.map((f) => f.path)).toEqual(['model_providers.p', 'otel.exporter.otlp-http', 'model_provider']);
    expect(needs[2]!.message).toBe("Codex won't start with pm: it sets model_provider to p, but model_providers.p is in baseline, and taking that from a layer isn't supported yet. Set model_providers.p in pm too.");
    const split = async (base: object, own: object) => (await build({ baseline: { settings: { codex: base } }, pm: pm({ settings: { codex: own } }) })).build.findings.filter((f) => f.code === 'codex-needs-layer-setting').map((f) => f.path);
    const profile = { permissions: { dev: { filesystem: { '/x': 'read' } } } };
    expect(await split({ default_permissions: 'dev' }, profile)).toEqual(['permissions']);
    expect(await split(profile, { default_permissions: 'dev' })).toEqual(['default_permissions']);
    expect(await split(profile, { default_permissions: 'dev', ...profile })).toEqual([]);
    expect(await split(profile, { default_permissions: 'x', permissions: { x: { extends: 'dev' } } })).toEqual(['permissions.x']);
    const granular = { sandbox_approval: true, rules: true, mcp_elicitations: true };
    expect(await split({ approval_policy: { granular } }, { approval_policy: { granular: { ...granular, rules: undefined } } })).toEqual(['approval_policy.granular']);
  });

  it("aren't said to stay when one layer omits them and another path brings them", async () => {
    const r = await build({ baseline: { settings: { 'claude-code': { theme: 'dark', env: { A: '1' } } } }, mid: { layers: ['baseline'], omit: { settings: { 'claude-code': [['theme'], ['env', 'A']] } } }, pm: pm({ layers: ['baseline', 'mid'] }) });
    expect(r.build.findings.filter((f) => f.code.startsWith('omit')).map((f) => f.message)).toEqual([expect.stringContaining('env.A')]);
  });
});
