import { mkdir, readFile, rm, symlink, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { build } from '../src/core/build.ts';
import { copyFixtureRepo, readTree, tempDir, testCatalog } from './helpers.ts';

const exists = (p: string) => access(p).then(() => true, () => false);

describe('writeBuild', () => {
  it('leaves files it does not own alone, and removes files it no longer produces', async () => {
    const repo = await copyFixtureRepo();
    const out = await tempDir();
    const catalog = await testCatalog();
    await build({ repoDir: repo, outDir: out, profile: 'pm', catalog });
    const codex = join(out, 'pm', '.codex');

    // what a launcher and a running host would leave in the root
    const realHome = await tempDir('home-');
    await mkdir(join(realHome, 'sessions'));
    await writeFile(join(realHome, 'sessions', 'keep.jsonl'), 'transcript');
    await symlink(join(realHome, 'sessions'), join(codex, 'sessions'));
    await writeFile(join(codex, 'history.jsonl'), 'state');

    // drop the only codex rules, so rules/agent-hats.rules is no longer produced
    await writeFile(
      join(repo, 'hats', 'baseline', 'hat.ts'),
      (await readFile(join(repo, 'hats', 'baseline', 'hat.ts'), 'utf8')).replace(/codex: 'prefix_rule[^\n]*\n/, ''),
    );
    const second = await build({ repoDir: repo, outDir: out, profile: 'pm', catalog });

    expect(second.changes).toContainEqual({ type: 'remove', path: '.codex/rules/agent-hats.rules' });
    expect(await exists(join(codex, 'rules'))).toBe(false); // emptied folder pruned
    expect(await readFile(join(codex, 'history.jsonl'), 'utf8')).toBe('state');
    expect(await readFile(join(codex, 'sessions', 'keep.jsonl'), 'utf8')).toBe('transcript');
  });

  it('removes a host folder that is no longer built, unlinking symlinks without following them', async () => {
    const repo = await copyFixtureRepo();
    const out = await tempDir();
    const catalog = await testCatalog();
    await build({ repoDir: repo, outDir: out, profile: 'pm', catalog });
    const realHome = await tempDir('home-');
    await writeFile(join(realHome, 'auth.json'), 'secret');
    await symlink(join(realHome, 'auth.json'), join(out, 'pm', '.codex', 'auth.json'));

    // narrow pm to Claude only
    await writeFile(join(repo, 'hats', 'opus-only', 'hat.json'), JSON.stringify({ name: 'opus-only', modelBand: [{ model: 'claude-sonnet-5-5' }] }));
    const profileFile = join(repo, 'profiles', 'pm', 'profile.ts');
    await writeFile(profileFile, (await readFile(profileFile, 'utf8')).replace("'product-manager']", "'product-manager', 'opus-only']"));
    const result = await build({ repoDir: repo, outDir: out, profile: 'pm', catalog });

    expect(result.build.hosts.codex).toMatchObject({ status: 'skipped', reason: 'no-acceptable-model' });
    expect(await exists(join(out, 'pm', '.codex'))).toBe(false);
    expect(await readFile(join(realHome, 'auth.json'), 'utf8')).toBe('secret');
    expect(await exists(join(out, 'pm', '.claude', 'settings.json'))).toBe(true);
  });

  it('writes nothing on a dry run', async () => {
    const out = await tempDir();
    await rm(out, { recursive: true });
    const result = await build({ repoDir: await copyFixtureRepo(), outDir: out, profile: 'pm', catalog: await testCatalog(), dryRun: true });
    expect(result.changes.length).toBeGreaterThan(0);
    expect(await exists(out)).toBe(false);
  });

  it('writes build.json for a profile that fails, so the launcher can say why', async () => {
    const out = await tempDir();
    const result = await build({ repoDir: await copyFixtureRepo(), outDir: out, profile: 'broken', catalog: await testCatalog() });
    expect(result.failed).toBe(true);
    expect(Object.keys(await readTree(join(out, 'broken')))).toEqual(['build.json']);
  });
});
