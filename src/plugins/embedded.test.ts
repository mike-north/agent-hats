import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadLayer } from '../core/load.ts';
import type { ContributorResult, HostId, LoadedLayer, MarketplaceSource } from '../types.ts';
import { createPluginsContributor } from './contributor.ts';

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'agent-hats-embedded-test-'));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

async function put(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  }
}

const skill = (name: string, extra = ''): string => `---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\n\nDo it.\n`;
const manifest = (name: string): string => JSON.stringify({ name, version: '1.2.3' });
const layer = (name: string, definition: object = {}): Promise<LoadedLayer> => loadLayer('layer', join(repo, 'layers', name), { name, ...definition });

async function contribute(host: HostId, layers: LoadedLayer[], marketplaces: Record<string, MarketplaceSource> = {}): Promise<ContributorResult> {
  return createPluginsContributor().contribute({
    host,
    hat: { name: 'p', layers, inputsHash: 'x', repoDir: repo, repoConfig: { marketplaces } },
    model: { model: 'm' },
    hatOutDir: join(repo, 'out', 'p'),
    rootDir: host === 'claude-code' ? '.claude' : '.codex',
  });
}

const content = (result: ContributorResult, path: string): string | undefined => {
  const change = result.changes?.find((c) => c.type === 'write' && c.path === path);
  if (change?.type !== 'write') return undefined;
  return typeof change.content === 'string' ? change.content : new TextDecoder().decode(change.content);
};
const codes = (result: ContributorResult): string[] => (result.findings ?? []).map((f) => `${f.severity} ${f.code}`);

describe('plugins embedded in a layer', () => {
  it('sit next to plugins from several marketplaces, each under its own name', async () => {
    const market = (name: string) => ({
      [`${name}/.claude-plugin/marketplace.json`]: JSON.stringify({ name, plugins: [{ name: `${name}-tool`, source: `./${name}-tool` }] }),
      [`${name}/${name}-tool/.claude-plugin/plugin.json`]: manifest(`${name}-tool`),
    });
    await put({
      ...market('one'),
      ...market('two'),
      'layers/kit/skills/own/SKILL.md': skill('own'),
      'layers/kit/plugins/alpha/.claude-plugin/plugin.json': manifest('alpha'),
      'layers/kit/plugins/alpha/skills/a/SKILL.md': skill('a', 'disable-model-invocation: true\n'),
      'layers/kit/plugins/beta/.codex-plugin/plugin.json': manifest('beta'),
      'layers/kit/plugins/beta/hooks/claude.yaml': 'hooks:\n  PostToolUse:\n    - matcher: Write\n      hooks:\n        - type: command\n          command: echo hi\n',
    });
    const layers = [await layer('kit', { plugins: ['one-tool@one', 'two-tool@two'] })];
    const markets = { one: { kind: 'local', path: 'one' }, two: { kind: 'local', path: 'two' } } as const;

    const claude = await contribute('claude-code', layers, markets);
    expect(codes(claude)).toEqual([]);
    const base = '.claude/agent-hats/plugins';
    expect(claude.launch?.pluginDirs).toEqual([
      `${base}/one/one-tool`,
      `${base}/two/two-tool`,
      `${base}/agent-hats/alpha`,
      `${base}/agent-hats/beta`,
    ]);
    expect(JSON.parse(content(claude, `${base}/agent-hats/alpha/.claude-plugin/plugin.json`)!)).toEqual({ name: 'alpha', version: '1.2.3' });
    // The layer's own skill is src/content/'s business.
    expect(claude.changes?.filter((c) => c.path.includes('/own/'))).toEqual([]);
    expect(JSON.parse(content(claude, `${base}/agent-hats/beta/hooks/hooks.json`)!)).toMatchObject({ hooks: { PostToolUse: [{ matcher: 'Write' }] } });

    const codex = await contribute('codex', layers, markets);
    expect(codes(codex)).toEqual([]);
    expect(Object.keys((codex.settings as { plugins: object }).plugins)).toEqual([
      'one-tool@one', 'two-tool@two', 'alpha@agent-hats', 'beta@agent-hats',
    ]);
    expect(content(codex, '.codex/plugins/cache/agent-hats/alpha/1.2.3/skills/a/SKILL.md')).not.toContain('disable-model-invocation');
    const lock = JSON.parse(content(codex, '.codex/agent-hats/plugins.lock.json')!);
    expect(lock.plugins.map((p: { kind: string }) => p.kind)).toEqual(['marketplace', 'marketplace', 'embedded', 'embedded']);
  });

  it('lets the nearest layer win a plugin name and says so', async () => {
    await put({
      'layers/a/plugins/x/.claude-plugin/plugin.json': manifest('x'),
      'layers/b/plugins/x/.claude-plugin/plugin.json': JSON.stringify({ name: 'x', version: '2.0.0' }),
    });
    const result = await contribute('claude-code', [await layer('a'), await layer('b')]);
    expect(result.findings).toEqual([expect.objectContaining({ severity: 'soft', code: 'plugin-shadowed', layer: 'b' })]);
    expect(content(result, '.claude/agent-hats/plugins/agent-hats/x/.claude-plugin/plugin.json')).toContain('2.0.0');
  });

  it('refuses a missing manifest, a different name, and a link out of the layer', async () => {
    await put({
      'layers/a/plugins/bare/skills/s/SKILL.md': skill('s'),
      'layers/b/plugins/x/.claude-plugin/plugin.json': manifest('y'),
      'elsewhere/.claude-plugin/plugin.json': manifest('linked'),
      'layers/c/plugins/README.md': 'Loose files are not plugins.\n',
    });
    await symlink(join(repo, 'elsewhere'), join(repo, 'layers/c/plugins/linked'));
    for (const [name, code] of [['a', 'embedded-plugin-manifest-invalid'], ['b', 'plugin-name-mismatch'], ['c', 'embedded-plugin-unreadable']] as const) {
      for (const host of ['claude-code', 'codex'] as const) expect(codes(await contribute(host, [await layer(name)]))).toEqual([`hard ${code}`]);
    }
  });

  it('counts every file toward the layer\'s hash, a build in out/ included', async () => {
    await put({ 'layers/a/plugins/x/.claude-plugin/plugin.json': manifest('x'), 'layers/a/plugins/x/out/server.js': '1' });
    const before = (await layer('a')).hash;
    await put({ 'layers/a/plugins/x/out/server.js': '2' });
    expect((await layer('a')).hash).not.toBe(before);
  });
});

describe('content an embedded plugin would lose', () => {
  it('is reported: node_modules, and a hooks.json its YAML replaces', async () => {
    const yaml = 'hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: echo hi\n';
    await put({
      'layers/a/plugins/x/.claude-plugin/plugin.json': manifest('x'),
      'layers/a/plugins/x/server/node_modules/dep/index.js': '1',
      'layers/a/plugins/x/hooks/claude.yaml': yaml,
      'layers/a/plugins/x/hooks/hooks.json': '{"hooks":{}}',
    });
    const first = await contribute('claude-code', [await layer('a')]);
    expect(codes(first).sort()).toEqual(['soft embedded-plugin-node-modules-skipped', 'soft plugin-hooks-json-replaced']);
    // A hooks.json built from the same YAML is no conflict.
    await put({ 'layers/a/plugins/x/hooks/hooks.json': content(first, '.claude/agent-hats/plugins/agent-hats/x/hooks/hooks.json')! });
    expect(codes(await contribute('claude-code', [await layer('a')]))).toEqual(['soft embedded-plugin-node-modules-skipped']);
  });
});

describe('a plugin\'s subagents on Codex', () => {
  it('are reported unless the layers declare them in Codex settings', async () => {
    const plugin = { 'layers/a/plugins/x/.claude-plugin/plugin.json': manifest('x'), 'layers/b/plugins/x/.claude-plugin/plugin.json': manifest('x') };
    await put({ ...plugin, 'layers/a/plugins/x/agents/reviewer.md': skill('reviewer') });
    const report = expect.objectContaining({ severity: 'soft', code: 'codex-agents-not-loaded', path: 'x@agent-hats' });
    expect((await contribute('codex', [await layer('a')])).findings).toEqual([report]);
    expect((await contribute('claude-code', [await layer('a')])).findings).toEqual([]);
    await put({ 'layers/b/plugins/x/agents/deep/file.md': skill('"other"') });
    expect((await contribute('codex', [await layer('b')])).findings?.[0]?.message).toContain('folder: other.');
    const declared = await layer('a', { settings: { codex: { agents: { reviewer: { description: 'Reviews.' } } } } });
    expect((await contribute('codex', [declared])).findings).toEqual([]);
  });
});
