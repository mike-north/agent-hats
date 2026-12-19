import { describe, expect, it } from 'vitest';
import { build } from '../src/core/build.ts';
import { checkFreshness, type GitRunner } from '../src/core/freshness.ts';
import type { BuildContributor, ExternalSource } from '../src/types.ts';
import { copyFixtureRepo, tempDir, testCatalog } from './helpers.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

function reporting(source: ExternalSource): BuildContributor {
  return { name: 'fake-plugins', contribute: () => ({ sources: [source] }) };
}

describe('marketplace commits', () => {
  it('are recorded in build.json from contributor sources', async () => {
    const source: ExternalSource = { kind: 'git-marketplace', name: 'example-plugins', url: 'https://example.test/m.git', ref: 'main', commit: A };
    const result = await build({ repoDir: await copyFixtureRepo(), outDir: await tempDir(), profile: 'pm', catalog: await testCatalog(), contributors: [reporting(source)] });
    expect(result.build.inputs.marketplaces).toEqual({ 'example-plugins': source });
  });

  it('make the build stale when the ref moves, and stay fresh when it has not', async () => {
    const repo = await copyFixtureRepo();
    const out = await tempDir();
    const catalog = await testCatalog();
    const source: ExternalSource = { kind: 'git-marketplace', name: 'example-plugins', url: 'https://example.test/m.git', ref: 'main', commit: A };
    await build({ repoDir: repo, outDir: out, profile: 'pm', catalog, contributors: [reporting(source)] });

    const calls: (readonly string[])[] = [];
    const gitAt = (sha: string): GitRunner => async (args) => {
      calls.push(args);
      return `${sha}\trefs/heads/main\n${'c'.repeat(40)}\trefs/tags/main\n`;
    };
    const same = await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog, git: gitAt(A) });
    expect(same.fresh).toBe(true);
    expect(calls[0]).toEqual(['ls-remote', 'https://example.test/m.git', 'main']);

    const moved = await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog, git: gitAt(B) });
    expect(moved.fresh).toBe(false);
    expect(moved.reasons).toEqual([`Marketplace example-plugins: moved from ${A.slice(0, 12)} to ${B.slice(0, 12)}.`]);
  });

  it('report an unreachable marketplace as unverified, not stale', async () => {
    const repo = await copyFixtureRepo();
    const out = await tempDir();
    const catalog = await testCatalog();
    await build({ repoDir: repo, outDir: out, profile: 'pm', catalog, contributors: [reporting({ kind: 'git-marketplace', name: 'm', url: 'u', commit: A })] });
    const failing: GitRunner = () => Promise.reject(new Error('Could not resolve host'));
    const result = await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog, git: failing });
    expect(result.fresh).toBe(true);
    expect(result.marketplaces[0]).toMatchObject({ status: 'unverified', detail: "m: couldn't check (Could not resolve host)." });
    const offline = await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog, offline: true, git: failing });
    expect(offline.marketplaces[0]?.status).toBe('unverified');
  });

  it('check a local checkout with rev-parse in its folder', async () => {
    const repo = await copyFixtureRepo();
    const out = await tempDir();
    const catalog = await testCatalog();
    await build({ repoDir: repo, outDir: out, profile: 'pm', catalog, contributors: [reporting({ kind: 'local-marketplace', name: 'm', path: '../marketplace', commit: A })] });
    let seen: { args: readonly string[]; cwd?: string } | undefined;
    const git: GitRunner = async (args, cwd) => ((seen = { args, ...(cwd ? { cwd } : {}) }), `${B}\n`);
    const result = await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog, git });
    expect(seen?.args).toEqual(['rev-parse', 'HEAD']);
    expect(seen?.cwd?.endsWith('/test/fixtures/marketplace')).toBe(true);
    expect(result.fresh).toBe(false);
  });

  it('flags two hosts that read one marketplace at different commits', async () => {
    const contributor: BuildContributor = {
      name: 'fake-plugins',
      contribute: (ctx) => ({ sources: [{ kind: 'git-marketplace', name: 'm', url: 'u', commit: ctx.host === 'codex' ? B : A }] }),
    };
    const result = await build({ repoDir: await copyFixtureRepo(), outDir: await tempDir(), profile: 'pm', catalog: await testCatalog(), contributors: [contributor], dryRun: true });
    expect(result.build.findings).toContainEqual(expect.objectContaining({ code: 'marketplace-commit-differs' }));
  });
});
