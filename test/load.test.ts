import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarize } from '../src/cli.ts';
import { compile } from '../src/core/compile.ts';
import { HatsError } from '../src/core/errors.ts';
import { loadLayer, parsePluginRef, resolveProfile } from '../src/core/load.ts';
import { copyFixtureRepo, FIXTURE_REPO, testCatalog } from './helpers.ts';

describe('resolveProfile', () => {
  it('loads hats in wearing order with the profile top layer last, from ts, json and mjs files', async () => {
    const { profile, findings } = await resolveProfile({ repoDir: FIXTURE_REPO, profile: 'pm', catalog: await testCatalog() });
    expect(profile.layers.map((l) => `${l.kind}:${l.name}`)).toEqual([
      'hat:baseline',
      'hat:avoid-coding',
      'hat:product-manager',
      'profile:pm',
    ]);
    expect(findings).toEqual([]);
    expect(profile.repoConfig.marketplaces?.['example-plugins']).toEqual({ kind: 'local', path: '../marketplace' });
  });

  it('reads the conventional files and parses plugin references', async () => {
    const { profile } = await resolveProfile({ repoDir: FIXTURE_REPO, profile: 'pm', catalog: await testCatalog() });
    const pm = profile.layers.find((l) => l.name === 'product-manager')!;
    expect(pm.plugins).toEqual([{ plugin: 'linear-triage', marketplace: 'example-plugins', raw: 'linear-triage@example-plugins' }]);
    expect(pm.instructions.shared).toContain('Shape problems');
    expect(pm.instructions['claude-code']).toContain('linear-triage skill');
    expect(pm.settings.codex).toEqual({ features: { web_search: true } });
    // permission lists are pulled out of settings.json fragments; other permission keys stay
    expect(pm.permissions['claude-code'].allow).toEqual(['WebFetch(domain:linear.app)']);
    expect(pm.settings['claude-code'].permissions).toEqual({ defaultMode: 'default' });
  });

  it('needs Remote Control when any one layer does, and names it in the build', async () => {
    const repo = await copyFixtureRepo();
    const catalog = await testCatalog();
    const hat = join(repo, 'hats', 'avoid-coding', 'hat.json');
    const compiled = async () => (await compile({ repoDir: repo, profile: 'pm', catalog, outDir: join(repo, 'out') })).build;
    expect(await compiled()).not.toHaveProperty('remoteControl');
    await writeFile(hat, JSON.stringify({ ...JSON.parse(await readFile(hat, 'utf8')), remoteControl: true }));
    const build = await compiled();
    expect(build.remoteControl).toEqual(['avoid-coding']);
    expect(summarize({ profile: 'pm', outDir: '/o', build, changes: [], failed: false })).toContain('needed by avoid-coding, so it takes a separate Claude sign-in');
  });

  it('turns a missing hat into a hard profile-level finding', async () => {
    const { findings } = await resolveProfile({ repoDir: FIXTURE_REPO, profile: 'broken', catalog: await testCatalog() });
    expect(findings).toEqual([expect.objectContaining({ severity: 'hard', code: 'hat-not-found', layer: 'no-such-hat' })]);
    expect(findings[0]!.host).toBeUndefined();
  });

  it('throws for a profile that does not exist', async () => {
    await expect(resolveProfile({ repoDir: FIXTURE_REPO, profile: 'nope', catalog: await testCatalog() })).rejects.toThrow(HatsError);
  });

  it('changes only the touched layer hash, and the inputs hash, when a hat file changes', async () => {
    const repo = await copyFixtureRepo();
    const catalog = await testCatalog();
    const before = await resolveProfile({ repoDir: repo, profile: 'pm', catalog });
    await appendFile(join(repo, 'hats', 'product-manager', 'instructions.md'), '\nOne more line.\n');
    const after = await resolveProfile({ repoDir: repo, profile: 'pm', catalog });
    const hashes = (r: typeof before) => Object.fromEntries(r.profile.layers.map((l) => [l.name, l.hash]));
    const [b, a] = [hashes(before), hashes(after)];
    expect(a['product-manager']).not.toBe(b['product-manager']);
    expect(a.baseline).toBe(b.baseline);
    expect(a.pm).toBe(b.pm);
    expect(after.profile.inputsHash).not.toBe(before.profile.inputsHash);
  });

  it('changes the inputs hash when the catalog changes', async () => {
    const catalog = await testCatalog();
    const a = await resolveProfile({ repoDir: FIXTURE_REPO, profile: 'pm', catalog });
    const changed = structuredClone(catalog);
    (changed.hosts.codex.models as { id: string; efforts: string[]; evidence: string }[]).push({ id: 'x', efforts: [], evidence: 't' });
    const b = await resolveProfile({ repoDir: FIXTURE_REPO, profile: 'pm', catalog: changed });
    expect(b.profile.inputsHash).not.toBe(a.profile.inputsHash);
  });

  it('flags a profile that does not wear baseline first, and a hat worn twice', async () => {
    const repo = await copyFixtureRepo();
    await mkdir(join(repo, 'profiles', 'odd'));
    await writeFile(
      join(repo, 'profiles', 'odd', 'profile.json'),
      JSON.stringify({ name: 'odd', hats: ['avoid-coding', 'avoid-coding'], modelBand: [{ model: 'claude-opus-5-5' }] }),
    );
    const { findings, profile } = await resolveProfile({ repoDir: repo, profile: 'odd', catalog: await testCatalog() });
    expect(findings.map((f) => f.code).sort()).toEqual(['baseline-not-first', 'duplicate-hat']);
    expect(profile.layers.map((l) => l.name)).toEqual(['avoid-coding', 'odd']);
  });
});

describe('loadLayer validation', () => {
  async function layerDir(name: string): Promise<string> {
    const repo = await copyFixtureRepo();
    const dir = join(repo, 'hats', name);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  it('rejects a name that does not match the folder', async () => {
    const dir = await layerDir('alpha');
    await expect(loadLayer('hat', dir, { name: 'beta' })).rejects.toMatchObject({ code: 'name-mismatch' });
  });

  it('rejects unknown fields, so typos do not silently do nothing', async () => {
    const dir = await layerDir('alpha');
    await expect(loadLayer('hat', dir, { name: 'alpha', instruction: 'x' })).rejects.toMatchObject({ code: 'invalid-definition' });
  });

  it('takes remoteControl as a boolean, and keeps it only when true', async () => {
    const dir = await layerDir('alpha');
    expect((await loadLayer('hat', dir, { name: 'alpha', remoteControl: true })).remoteControl).toBe(true);
    expect(await loadLayer('hat', dir, { name: 'alpha', remoteControl: false })).not.toHaveProperty('remoteControl');
    await expect(loadLayer('hat', dir, { name: 'alpha', remoteControl: 'yes' })).rejects.toMatchObject({ code: 'invalid-definition' });
  });

  it('rejects a hats field on a hat (only profiles wear hats)', async () => {
    const dir = await layerDir('alpha');
    await expect(loadLayer('hat', dir, { name: 'alpha', hats: [] })).rejects.toMatchObject({ code: 'invalid-definition' });
  });

  it('rejects bad TOML in settings.codex.toml', async () => {
    const dir = await layerDir('alpha');
    await writeFile(join(dir, 'settings.codex.toml'), 'this is = = not toml');
    await expect(loadLayer('hat', dir, { name: 'alpha' })).rejects.toMatchObject({ code: 'invalid-toml' });
  });

  it('accepts codex settings as TOML text', async () => {
    const dir = await layerDir('alpha');
    const layer = await loadLayer('hat', dir, { name: 'alpha', settings: { codex: 'a = 1\n[b]\nc = "d"\n' } });
    expect(layer.settings.codex).toEqual({ a: 1, b: { c: 'd' } });
  });

  it('turns a broken hat into a hard finding naming it', async () => {
    const repo = await copyFixtureRepo();
    await writeFile(join(repo, 'hats', 'avoid-coding', 'hat.json'), '{ not json');
    const { findings } = await resolveProfile({ repoDir: repo, profile: 'pm', catalog: await testCatalog() });
    expect(findings).toEqual([expect.objectContaining({ severity: 'hard', code: 'definition-unreadable', layer: 'avoid-coding' })]);
  });

  it('refuses two definition files in one folder', async () => {
    const repo = await copyFixtureRepo();
    await writeFile(join(repo, 'hats', 'avoid-coding', 'hat.mjs'), 'export default { name: "avoid-coding" }');
    const { findings } = await resolveProfile({ repoDir: repo, profile: 'pm', catalog: await testCatalog() });
    expect(findings[0]).toMatchObject({ code: 'ambiguous-definition' });
  });
});

describe('parsePluginRef', () => {
  it('splits at the last @, so scoped plugin names work', () => {
    expect(parsePluginRef('@scope/tool@market', 'x')).toEqual({ plugin: '@scope/tool', marketplace: 'market', raw: '@scope/tool@market' });
  });
  it.each(['nomarket', '@market', 'plugin@', 'plugin@a/b'])('rejects %s', (raw) => {
    expect(() => parsePluginRef(raw, 'x')).toThrow(HatsError);
  });
});
