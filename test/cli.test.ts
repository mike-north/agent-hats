import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.ts';
import { checkFreshness } from '../src/core/freshness.ts';
import { build } from '../src/core/build.ts';
import { copyFixtureRepo, FIXTURE_CATALOG, FIXTURE_REPO, tempDir, testCatalog } from './helpers.ts';
import { appendFile } from 'node:fs/promises';

function capture() {
  let out = '';
  let err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((err += String(chunk)), true));
  return { out: () => out, err: () => err };
}

afterEach(() => vi.restoreAllMocks());

describe('hats build', () => {
  it('builds the named profiles and explains a missing host build', async () => {
    const out = await tempDir();
    const io = capture();
    const code = await main(['build', 'security-reviewer', 'pm', '--repo', FIXTURE_REPO, '--out', out, '--catalog', FIXTURE_CATALOG, '--no-contributors']);
    expect(code).toBe(0);
    expect(io.out()).toContain('.claude: not built (no-acceptable-model). claude-code offers none of the profile');
    expect(io.out()).toContain('.codex: built with gpt-6.1-sol at xhigh');
    await access(join(out, 'pm', '.claude', 'settings.json'));
  });

  it('exits 1 when a profile has a hard finding', async () => {
    capture();
    const code = await main(['build', 'broken', '--repo', FIXTURE_REPO, '--out', await tempDir(), '--catalog', FIXTURE_CATALOG, '--no-contributors']);
    expect(code).toBe(1);
  });

  it('prints build records as JSON', async () => {
    const io = capture();
    await main(['build', 'pm', '--repo', FIXTURE_REPO, '--out', await tempDir(), '--catalog', FIXTURE_CATALOG, '--json', '--dry-run', '--no-contributors']);
    const parsed = JSON.parse(io.out());
    expect(parsed[0].profile).toBe('pm');
  });

  it('sends run and resume to the launcher', async () => {
    const io = capture();
    expect(await main(['run', '--help'])).toBe(0);
    expect(io.out()).toContain('hats run <profile> --host claude|codex');
    expect(await main(['resume', '--help'])).toBe(0);
    expect(await main(['--help'])).toBe(0);
    expect(io.out()).toContain('hats resume [session]');
  });

  it('prints help and rejects unknown commands', async () => {
    const io = capture();
    expect(await main(['--help'])).toBe(0);
    expect(io.out()).toContain('hats build');
    expect(await main(['bogus'])).toBe(2);
  });
});

describe('checkFreshness', () => {
  it('is fresh right after a build and stale after a hat changes', async () => {
    const repo = await copyFixtureRepo();
    const out = await tempDir();
    const catalog = await testCatalog();
    expect((await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog })).fresh).toBe(false);
    await build({ repoDir: repo, outDir: out, profile: 'pm', catalog });
    expect((await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog })).fresh).toBe(true);
    await appendFile(join(repo, 'hats', 'baseline', 'hat.ts'), '\n// touched\n');
    const after = await checkFreshness({ repoDir: repo, profile: 'pm', outDir: out, catalog });
    expect(after.fresh).toBe(false);
    expect(after.recorded).not.toBe(after.current);
  });
});
