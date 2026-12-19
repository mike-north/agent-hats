import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type {
  ContributorContext,
  ContributorResult,
  FileChange,
  HostId,
  LoadedLayer,
  MarketplaceSource,
  ResolvedProfile,
} from '../types.ts';
import { createPluginsContributor } from './contributor.ts';
import { codexManifest } from './hosts.ts';
import { localSourcePath } from './marketplace.ts';
import type { Tree } from './tree.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
let work: string;
let market: string;
let hatsRepo: string;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'agent-hats-plugins-test-'));
  market = join(work, 'demo-market');
  hatsRepo = join(work, 'hats-repo');
  await cp(join(FIXTURES, 'demo-market'), market, { recursive: true });
  await cp(join(FIXTURES, 'hats-repo'), hatsRepo, { recursive: true });
  // Shared folders may drop executable bits; the fixture's hook script needs one.
  await chmod(join(market, 'plugins/code-review/hooks/check.sh'), 0o755);
});

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

function layer(kind: 'hat' | 'profile', name: string, dir: string, plugins: string[] = []): LoadedLayer {
  return {
    kind,
    name,
    dir,
    hash: `${name.padEnd(12, '0')}abcdef`.replace(/[^a-z0-9]/g, '0').slice(0, 12) + 'ffff',
    plugins: plugins.map((raw) => {
      const at = raw.lastIndexOf('@');
      return { plugin: raw.slice(0, at), marketplace: raw.slice(at + 1), raw };
    }),
    instructions: { shared: '', 'claude-code': '', codex: '' },
    settings: { 'claude-code': {}, codex: {} },
    permissions: { 'claude-code': { allow: [], ask: [], deny: [] }, codex: '' },
  };
}

function profile(layers: LoadedLayer[], marketplaces: Record<string, MarketplaceSource>): ResolvedProfile {
  return {
    name: 'pm',
    layers,
    declaredBand: [{ model: 'opus' }],
    inputsHash: 'x',
    repoDir: hatsRepo,
    repoConfig: { marketplaces },
  };
}

function ctx(host: HostId, p: ResolvedProfile): ContributorContext {
  return {
    host,
    profile: p,
    model: { model: 'opus' },
    profileOutDir: join(work, 'out', p.name),
    rootDir: host === 'claude-code' ? '.claude' : '.codex',
  };
}

function writes(result: ContributorResult): Map<string, Extract<FileChange, { type: 'write' }>> {
  const map = new Map<string, Extract<FileChange, { type: 'write' }>>();
  for (const change of result.changes ?? []) if (change.type === 'write') map.set(change.path, change);
  return map;
}

function text(change: FileChange | undefined): string {
  if (change === undefined || change.type !== 'write') throw new Error('no such write');
  return typeof change.content === 'string' ? change.content : new TextDecoder().decode(change.content);
}

/** Applies changes the way a writer would: removes, then writes, in order. */
async function apply(outDir: string, result: ContributorResult): Promise<void> {
  for (const change of result.changes ?? []) {
    const full = join(outDir, change.path);
    if (change.type === 'remove') await rm(full, { recursive: true, force: true });
    else {
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, change.content, change.mode === undefined ? undefined : { mode: change.mode });
    }
  }
}

describe('plugins contributor with a local aipm-style marketplace', () => {
  const build = async () => {
    const p = profile(
      [
        layer('hat', 'baseline', join(hatsRepo, 'hats/baseline')),
        layer('hat', 'reviewer', join(hatsRepo, 'hats/reviewer'), [
          'code-review@demo-market',
          'claude-only@demo-market',
          'legacy-tool@demo-market',
        ]),
        layer('profile', 'pm', join(hatsRepo, 'hats/baseline')),
      ],
      { 'demo-market': { kind: 'local', path: '../demo-market' } },
    );
    const contributor = createPluginsContributor();
    return {
      claude: await contributor.contribute(ctx('claude-code', p)),
      codex: await contributor.contribute(ctx('codex', p)),
    };
  };

  it('installs marketplace and generated plugins for Claude Code as --plugin-dir folders', async () => {
    const { claude } = await build();
    expect(claude.findings?.filter((f) => f.severity === 'hard')).toEqual([]);
    expect(claude.launch?.pluginDirs).toEqual([
      '.claude/agent-hats/plugins/demo-market/code-review',
      '.claude/agent-hats/plugins/demo-market/claude-only',
      '.claude/agent-hats/plugins/demo-market/legacy-tool',
      '.claude/agent-hats/plugins/agent-hats/reviewer',
    ]);
    expect(claude.settings).toBeUndefined();
    const files = writes(claude);
    // The copy aipm built is taken as is, every host's files included.
    expect(text(files.get('.claude/agent-hats/plugins/demo-market/code-review/skills/review/SKILL.md'))).toContain(
      'name: review',
    );
    expect(files.get('.claude/agent-hats/plugins/demo-market/code-review/hooks/check.sh')?.mode).toBe(0o755);
    // Generated plugin: manifest, converted hooks, payload adapter, Claude keeps disable-model-invocation.
    const gen = '.claude/agent-hats/plugins/agent-hats/reviewer';
    expect(JSON.parse(text(files.get(`${gen}/.claude-plugin/plugin.json`)))).toMatchObject({ name: 'reviewer' });
    expect(JSON.parse(text(files.get(`${gen}/hooks/hooks.json`)))).toMatchObject({
      hooks: { PostToolUse: [{ matcher: 'Write' }] },
    });
    expect(files.get(`${gen}/hooks/payload-adapter`)?.mode).toBe(0o755);
    expect(files.has(`${gen}/hooks/claude.yaml`)).toBe(false);
    expect(text(files.get(`${gen}/skills/notes/SKILL.md`))).toContain('disable-model-invocation: true');
    // The whole plugin folder is replaced on every build, and a lock records sources.
    expect(claude.changes?.[0]).toEqual({ type: 'remove', path: '.claude/agent-hats/plugins' });
    const lock = JSON.parse(text(files.get('.claude/agent-hats/plugins.lock.json')));
    expect(lock.plugins.map((p: { plugin: string }) => p.plugin)).toEqual([
      'code-review',
      'claude-only',
      'legacy-tool',
      'reviewer',
    ]);
    expect(lock.plugins[0].source).toEqual({
      marketplace: { kind: 'local', path: '../demo-market' },
      registry: '.claude-plugin/marketplace.json',
      path: 'plugins/code-review',
    });
  });

  it('flags a marketplace skill whose audience the marketplace build left unprojected', async () => {
    const { claude } = await build();
    expect(claude.findings).toContainEqual(
      expect.objectContaining({ severity: 'soft', code: 'marketplace-skill-unprojected', path: 'claude-only@demo-market' }),
    );
  });

  it('installs into the Codex plugin cache and enables each plugin in config.toml', async () => {
    const { codex } = await build();
    const files = writes(codex);
    // Agent Plugins root manifest wins in Codex 0.179, so its version names the folder.
    expect(files.has('.codex/plugins/cache/demo-market/code-review/0.2.0/skills/review/SKILL.md')).toBe(true);
    // Legacy manifest without a version installs as `local`.
    expect(files.has('.codex/plugins/cache/demo-market/legacy-tool/local/skills/lint/SKILL.md')).toBe(true);
    // Generated plugin: version from the layer hash; disable-model-invocation relocated for Codex.
    const genBase = [...files.keys()].find((p) => p.startsWith('.codex/plugins/cache/agent-hats/reviewer/'));
    expect(genBase).toMatch(/^\.codex\/plugins\/cache\/agent-hats\/reviewer\/0\.0\.0-h[0-9a-z]{12}\//);
    const genRoot = genBase!.split('/').slice(0, 6).join('/');
    expect(text(files.get(`${genRoot}/skills/notes/SKILL.md`))).not.toContain('disable-model-invocation');
    expect(text(files.get(`${genRoot}/skills/notes/agents/openai.yaml`))).toContain('allow_implicit_invocation: false');
    expect(codex.settings).toEqual({
      plugins: {
        'code-review@demo-market': { enabled: true },
        'legacy-tool@demo-market': { enabled: true },
        'reviewer@agent-hats': { enabled: true },
      },
    });
    expect(codex.changes).toContainEqual({ type: 'remove', path: '.codex/plugins/cache/demo-market/code-review' });
    expect(codex.launch).toBeUndefined();
  });

  it('fails only the host whose registry lacks a plugin, and reports Codex gaps as soft findings', async () => {
    const { claude, codex } = await build();
    const hard = codex.findings?.filter((f) => f.severity === 'hard') ?? [];
    expect(hard).toEqual([
      expect.objectContaining({ code: 'plugin-not-found', host: 'codex', path: 'claude-only@demo-market', layer: 'reviewer' }),
    ]);
    expect(claude.findings?.some((f) => f.code === 'plugin-not-found')).toBe(false);
    const codes = (codex.findings ?? []).filter((f) => f.severity === 'soft').map((f) => `${f.code} ${f.path}`);
    expect(codes).toContain('codex-hooks-not-declared code-review@demo-market');
    expect(codes).toContain('codex-commands-not-migrated legacy-tool@demo-market');
    expect(codes).toContain('marketplace-skill-unprojected legacy-tool@demo-market');
  });

  it('writes a tree Codex and Claude can load from', async () => {
    const { claude, codex } = await build();
    const out = join(work, 'applied');
    await apply(out, claude);
    await apply(out, codex);
    const mode = (await stat(join(out, '.codex/plugins/cache/demo-market/code-review/0.2.0/hooks/check.sh'))).mode & 0o777;
    expect(mode).toBe(0o755);
    const manifest = await readFile(join(out, '.claude/agent-hats/plugins/demo-market/code-review/.claude-plugin/plugin.json'), 'utf8');
    expect(JSON.parse(manifest).name).toBe('code-review');
  });
});

describe('merge rule and failures', () => {
  it('lets the nearest layer win a plugin name and says so', async () => {
    const alt = join(work, 'alt-market');
    await cp(join(FIXTURES, 'demo-market'), alt, { recursive: true });
    const p = profile(
      [
        layer('hat', 'reviewer-a', join(hatsRepo, 'hats/baseline'), ['code-review@demo-market']),
        layer('hat', 'reviewer-b', join(hatsRepo, 'hats/baseline'), ['code-review@alt-market']),
      ],
      { 'demo-market': { kind: 'local', path: '../demo-market' }, 'alt-market': { kind: 'local', path: '../alt-market' } },
    );
    const result = await createPluginsContributor().contribute(ctx('claude-code', p));
    expect(result.launch?.pluginDirs).toEqual(['.claude/agent-hats/plugins/alt-market/code-review']);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ severity: 'soft', code: 'plugin-shadowed', layer: 'reviewer-b' }),
    );
    expect(result.findings).toContainEqual(expect.objectContaining({ severity: 'soft', code: 'marketplace-name-differs' }));
  });

  it('makes an unknown marketplace or remote plugin source a hard finding for the host', async () => {
    const p = profile(
      [layer('hat', 'x', join(hatsRepo, 'hats/baseline'), ['code-review@nowhere', 'remote-thing@demo-market'])],
      { 'demo-market': { kind: 'local', path: '../demo-market' } },
    );
    const result = await createPluginsContributor().contribute(ctx('claude-code', p));
    expect(result.findings?.map((f) => `${f.severity} ${f.code}`)).toEqual([
      'hard unknown-marketplace',
      'hard plugin-source-unsupported',
    ]);
  });
});

describe('Codex Agent Plugins manifest', () => {
  it('accepts hooks declared through the com.openai extension', async () => {
    const fixed = join(work, 'fixed-market');
    await cp(join(FIXTURES, 'demo-market'), fixed, { recursive: true });
    const manifestPath = join(fixed, 'plugins/code-review/plugin.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.extensions = { 'com.openai': { hooks: './hooks/hooks.json' } };
    await writeFile(manifestPath, JSON.stringify(manifest));
    const p = profile([layer('hat', 'x', join(hatsRepo, 'hats/baseline'), ['code-review@demo-market'])], {
      'demo-market': { kind: 'local', path: '../fixed-market' },
    });
    const result = await createPluginsContributor().contribute(ctx('codex', p));
    expect(result.findings).toEqual([]);
  });
});

describe('git marketplaces', () => {
  it('checks out a git marketplace into the cache, records the commit, and reuses it offline', async () => {
    const repo = join(work, 'git-market');
    await cp(join(FIXTURES, 'demo-market'), repo, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '--quiet', '--initial-branch', 'main');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    const cacheDir = join(work, 'cache');
    const p = profile([layer('hat', 'x', join(hatsRepo, 'hats/baseline'), ['code-review@remote'])], {
      remote: { kind: 'git', url: `file://${repo}`, ref: 'main' },
    });
    const online = await createPluginsContributor({ cacheDir }).contribute(ctx('codex', p));
    expect(online.findings?.filter((f) => f.severity === 'hard')).toEqual([]);
    const lock = JSON.parse(text(writes(online).get('.codex/agent-hats/plugins.lock.json')));
    expect(lock.plugins[0].source.marketplace).toEqual({ kind: 'git', url: `file://${repo}`, ref: 'main', commit });
    const offline = await createPluginsContributor({ cacheDir, offline: true }).contribute(ctx('codex', p));
    expect(writes(offline).has('.codex/plugins/cache/remote/code-review/0.2.0/plugin.json')).toBe(true);
    const missing = await createPluginsContributor({ cacheDir: join(work, 'empty-cache'), offline: true }).contribute(
      ctx('codex', p),
    );
    expect(missing.findings?.[0]).toMatchObject({ severity: 'hard', code: 'marketplace-offline' });
  });
});

describe('host rules', () => {
  const tree = (files: Record<string, string>): Tree =>
    Object.entries(files).map(([path, content]) => ({ path, content: new TextEncoder().encode(content) }));

  it("picks Codex's manifest and version folder as Codex 0.179 does", () => {
    const agent = '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"a"';
    expect(codexManifest(tree({ 'plugin.json': `${agent}}` }))).toMatchObject({ ok: true, manifest: { format: 'agent-plugin', version: '1.0.0' } });
    expect(codexManifest(tree({ 'plugin.json': `${agent},"version":"1 2"}` }))).toMatchObject({
      ok: true,
      manifest: { version: expect.stringMatching(/^agent-plugins-[0-9a-f]{24}$/) },
    });
    expect(codexManifest(tree({ 'plugin.json': '{"name":"a"}', '.claude-plugin/plugin.json': '{"name":"a"}' }))).toMatchObject({
      ok: true,
      manifest: { path: '.claude-plugin/plugin.json', format: 'legacy', version: 'local' },
    });
    expect(
      codexManifest(tree({ '.codex-plugin/plugin.json': '{"name":"a","version":"2.0.0"}', '.claude-plugin/plugin.json': '{"name":"b"}' })),
    ).toMatchObject({ ok: true, manifest: { path: '.codex-plugin/plugin.json', version: '2.0.0', name: 'a' } });
    expect(codexManifest(tree({ '.codex-plugin/plugin.json': '{"name":"a","version":"1 0"}' }))).toMatchObject({ ok: false });
    expect(codexManifest(tree({ 'skills/x/SKILL.md': '' }))).toMatchObject({ ok: false });
  });

  it('reads registry sources the way each host does', () => {
    const claude = '.claude-plugin/marketplace.json';
    const codex = '.agents/plugins/marketplace.json';
    expect(localSourcePath('./plugins/a', 'claude-code', claude, undefined)).toEqual({ ok: true, path: 'plugins/a' });
    expect(localSourcePath('a', 'claude-code', claude, './plugins')).toEqual({ ok: true, path: 'plugins/a' });
    expect(localSourcePath('plugins/a', 'codex', codex, undefined)).toMatchObject({ ok: false, code: 'plugin-source-invalid' });
    expect(localSourcePath({ source: 'local', path: './plugins/a' }, 'codex', codex, undefined)).toEqual({ ok: true, path: 'plugins/a' });
    expect(localSourcePath('./../escape', 'claude-code', claude, undefined)).toMatchObject({ ok: false });
    expect(localSourcePath({ source: 'npm', package: 'x' }, 'codex', codex, undefined)).toMatchObject({
      ok: false,
      code: 'plugin-source-unsupported',
    });
  });
});
