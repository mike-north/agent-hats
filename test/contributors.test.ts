import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { build } from '../src/core/build.ts';
import { compile } from '../src/core/compile.ts';
import type { BuildContributor, ContributorContext } from '../src/types.ts';
import { FIXTURE_REPO, tempDir, testCatalog } from './helpers.ts';

describe('build contributors', () => {
  it('get each built host with its model, and add files, base settings, permissions and launch hints', async () => {
    const seen: ContributorContext[] = [];
    const contributor: BuildContributor = {
      name: 'fake-plugins',
      contribute(ctx) {
        seen.push(ctx);
        if (ctx.host === 'claude-code') {
          return {
            changes: [{ type: 'write', path: '.claude/plugins/p/plugin.json', content: '{}\n' }],
            settings: { cleanupPeriodDays: 99, enabledPlugins: { 'p@m': true } },
            permissions: { 'claude-code': { deny: ['Bash(curl:*)'] } },
            launch: { pluginDirs: ['.claude/plugins/p'] },
          };
        }
        return { settings: { plugins: { 'p@m': { enabled: true } } }, permissions: { codex: 'prefix_rule(pattern = ["curl"], decision = "forbidden")' } };
      },
    };
    const out = await tempDir();
    const result = await build({ repoDir: FIXTURE_REPO, outDir: out, hat: 'pm', catalog: await testCatalog(), contributors: [contributor] });

    expect(seen.map((c) => [c.host, c.rootDir, c.model?.model])).toEqual([
      ['claude-code', '.claude', 'claude-sonnet-5-5'],
      ['codex', '.codex', 'gpt-6.1-sol'],
    ]);
    const claude = JSON.parse(await readFile(join(out, 'pm', '.claude', 'settings.json'), 'utf8'));
    expect(claude.cleanupPeriodDays).toBe(7); // layers win over contributor base settings
    expect(claude.enabledPlugins).toEqual({ 'p@m': true });
    expect(claude.permissions.deny).toEqual(['Read(./.env)', 'Read(./secrets/**)', 'Bash(curl:*)']);
    expect(result.build.hosts['claude-code']).toMatchObject({
      status: 'built',
      files: ['.claude/AGENTS.md', '.claude/CLAUDE.md', '.claude/output-styles/agent-hats-pm.md', '.claude/plugins/p/plugin.json', '.claude/settings.json'],
      launch: { pluginDirs: ['.claude/plugins/p'] },
    });
    expect(await readFile(join(out, 'pm', '.codex', 'config.toml'), 'utf8')).toContain('[plugins."p@m"]');
    expect(await readFile(join(out, 'pm', '.codex', 'rules', 'agent-hats.rules'), 'utf8')).toContain('# --- contributor fake-plugins ---');
  });

  it("fails only that host when a contributor reports a hard finding", async () => {
    const contributor: BuildContributor = {
      name: 'fake-plugins',
      contribute: (ctx) =>
        ctx.host === 'codex'
          ? { findings: [{ severity: 'hard', code: 'plugin-missing', message: 'linear-triage@example-plugins has no Codex build.' }] }
          : {},
    };
    const result = await compile({ repoDir: FIXTURE_REPO, outDir: await tempDir(), hat: 'pm', catalog: await testCatalog(), contributors: [contributor] });
    expect(result.build.hosts.codex).toEqual({ status: 'skipped', reason: 'hard-finding', detail: 'linear-triage@example-plugins has no Codex build.' });
    expect(result.build.hosts['claude-code'].status).toBe('built');
    expect(result.build.findings).toContainEqual(expect.objectContaining({ code: 'plugin-missing', host: 'codex' }));
    expect(result.changes.every((c) => c.path.startsWith('.claude/'))).toBe(true);
  });

  it('refuses a contributor file outside its host root', async () => {
    const contributor: BuildContributor = {
      name: 'sloppy',
      contribute: () => ({ changes: [{ type: 'write', path: '.claude/../escape.txt', content: 'x' }] }),
    };
    const result = await compile({ repoDir: FIXTURE_REPO, outDir: await tempDir(), hat: 'pm', catalog: await testCatalog(), contributors: [contributor] });
    expect(result.build.hosts['claude-code']).toMatchObject({ status: 'skipped', reason: 'hard-finding' });
    expect(result.build.findings).toContainEqual(expect.objectContaining({ code: 'contributor-bad-path' }));
  });

  it('turns a contributor that throws into a hard finding for that host', async () => {
    const contributor: BuildContributor = { name: 'boom', contribute: () => Promise.reject(new Error('network down')) };
    const result = await compile({ repoDir: FIXTURE_REPO, outDir: await tempDir(), hat: 'pm', catalog: await testCatalog(), contributors: [contributor] });
    expect(result.build.findings).toContainEqual(
      expect.objectContaining({ severity: 'hard', code: 'contributor-failed', message: 'boom failed for claude-code: network down' }),
    );
  });
});

describe('contributor removes', () => {
  it('apply in order, delete whole folders, and treat an absent path as a no-op', async () => {
    const { mkdir, writeFile, access } = await import('node:fs/promises');
    const out = await tempDir();
    const stale = join(out, 'pm', '.codex', 'plugins', 'cache', 'm', 'p', '0.1.0');
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, 'old.txt'), 'old');
    const contributor: BuildContributor = {
      name: 'fake-plugins',
      contribute: (ctx) =>
        ctx.host === 'codex'
          ? {
              changes: [
                { type: 'remove', path: '.codex/plugins/cache/m/p' },
                { type: 'remove', path: '.codex/plugins/cache/never/there' },
                { type: 'write', path: '.codex/plugins/cache/m/p/local/plugin.json', content: '{}' },
              ],
            }
          : {},
    };
    const result = await build({ repoDir: FIXTURE_REPO, outDir: out, hat: 'pm', catalog: await testCatalog(), contributors: [contributor] });
    await expect(access(stale)).rejects.toThrow();
    expect(await readFile(join(out, 'pm', '.codex', 'plugins', 'cache', 'm', 'p', 'local', 'plugin.json'), 'utf8')).toBe('{}');
    const codex = result.build.hosts.codex;
    expect(codex.status === 'built' && codex.files).toContain('.codex/plugins/cache/m/p/local/plugin.json');
    expect(codex.status === 'built' && codex.files.some((f) => f.endsWith('/m/p'))).toBe(false);
  });
});
