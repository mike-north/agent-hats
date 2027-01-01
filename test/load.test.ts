import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarize } from '../src/cli.ts';
import { compile } from '../src/core/compile.ts';
import { HatsError } from '../src/core/errors.ts';
import { loadLayer, parsePluginRef, resolveHat } from '../src/core/load.ts';
import { copyFixtureRepo, FIXTURE_REPO, testCatalog } from './helpers.ts';

describe('resolveHat', () => {
  it('loads layers in wearing order with the worn hat last, from ts, json and mjs files', async () => {
    const { hat, findings } = await resolveHat({ repoDir: FIXTURE_REPO, hat: 'pm', catalog: await testCatalog() });
    expect(hat.layers.map((l) => `${l.kind}:${l.name}`)).toEqual([
      'layer:baseline',
      'layer:avoid-coding',
      'layer:product-manager',
      'hat:pm',
    ]);
    expect(findings.filter((f) => f.code !== 'setting-not-combined')).toEqual([]);
    expect(hat.repoConfig.marketplaces?.['example-plugins']).toEqual({ kind: 'local', path: '../marketplace' });
  });

  it('reads the conventional files and parses plugin references', async () => {
    const { hat } = await resolveHat({ repoDir: FIXTURE_REPO, hat: 'pm', catalog: await testCatalog() });
    const pm = hat.layers.find((l) => l.name === 'product-manager')!;
    expect(pm.plugins).toEqual([{ plugin: 'linear-triage', marketplace: 'example-plugins', raw: 'linear-triage@example-plugins' }]);
    // The hat's own template includes them.
    expect(hat.layers.at(-1)!.instructions.shared).toContain('Shape problems');
    expect(hat.layers.at(-1)!.instructions['claude-code']).toContain('linear-triage skill');
    // permission lists are pulled out of settings.json fragments; other permission keys stay
    expect(pm.permissions['claude-code'].allow).toEqual(['WebFetch(domain:linear.app)']);
    const alone = await loadLayer('layer', join(FIXTURE_REPO, 'layers/product-manager'), { name: 'product-manager' });
    expect(alone.settings.codex).toEqual({ features: { web_search: true } });
    expect(alone.settings['claude-code'].permissions).toEqual({ defaultMode: 'default' });
  });

  it('needs Remote Control when any one layer does, and names it in the build', async () => {
    const repo = await copyFixtureRepo();
    const catalog = await testCatalog();
    const layer = join(repo, 'layers', 'avoid-coding', 'layer.json');
    const compiled = async () => (await compile({ repoDir: repo, hat: 'pm', catalog, outDir: join(repo, 'out') })).build;
    expect(await compiled()).not.toHaveProperty('remoteControl');
    await writeFile(layer, JSON.stringify({ ...JSON.parse(await readFile(layer, 'utf8')), remoteControl: true }));
    const build = await compiled();
    expect(build.remoteControl).toEqual(['avoid-coding']);
    expect(summarize({ hat: 'pm', outDir: '/o', build, changes: [], failed: false })).toContain('needed by avoid-coding, so it takes a separate Claude sign-in');
  });

  it('turns a missing layer into a hard hat-level finding', async () => {
    const { findings } = await resolveHat({ repoDir: FIXTURE_REPO, hat: 'broken', catalog: await testCatalog() });
    expect(findings.filter((f) => f.severity === 'hard')).toEqual([expect.objectContaining({ code: 'layer-not-found', layer: 'no-such-layer' })]);
    expect(findings[0]!.host).toBeUndefined();
  });

  it('throws for a hat that does not exist', async () => {
    await expect(resolveHat({ repoDir: FIXTURE_REPO, hat: 'nope', catalog: await testCatalog() })).rejects.toThrow(HatsError);
  });

  it('changes only the touched layer hash, and the inputs hash, when a layer file changes', async () => {
    const repo = await copyFixtureRepo();
    const catalog = await testCatalog();
    const before = await resolveHat({ repoDir: repo, hat: 'pm', catalog });
    await appendFile(join(repo, 'layers', 'product-manager', 'instructions.md'), '\nOne more line.\n');
    const after = await resolveHat({ repoDir: repo, hat: 'pm', catalog });
    const hashes = (r: typeof before) => Object.fromEntries(r.hat.layers.map((l) => [l.name, l.hash]));
    const [b, a] = [hashes(before), hashes(after)];
    expect(a['product-manager']).not.toBe(b['product-manager']);
    expect(a.baseline).toBe(b.baseline);
    expect(a.pm).toBe(b.pm);
    expect(after.hat.inputsHash).not.toBe(before.hat.inputsHash);
  });

  it('changes the inputs hash when the catalog changes', async () => {
    const catalog = await testCatalog();
    const a = await resolveHat({ repoDir: FIXTURE_REPO, hat: 'pm', catalog });
    const changed = structuredClone(catalog);
    (changed.hosts.codex.models as { id: string; efforts: string[]; evidence: string }[]).push({ id: 'x', efforts: [], evidence: 't' });
    const b = await resolveHat({ repoDir: FIXTURE_REPO, hat: 'pm', catalog: changed });
    expect(b.hat.inputsHash).not.toBe(a.hat.inputsHash);
  });

  it('flags a hat that does not wear baseline first, and a layer worn twice', async () => {
    const repo = await copyFixtureRepo();
    await mkdir(join(repo, 'layers', 'odd'));
    await writeFile(
      join(repo, 'layers', 'odd', 'layer.json'),
      JSON.stringify({ name: 'odd', hat: true, layers: ['avoid-coding', 'avoid-coding'], modelBand: [{ model: 'claude-opus-5-5' }] }),
    );
    const { findings, hat } = await resolveHat({ repoDir: repo, hat: 'odd', catalog: await testCatalog() });
    expect(findings.map((f) => f.code).sort()).toEqual(['baseline-not-first', 'duplicate-layer']);
    expect(hat.layers.map((l) => l.name)).toEqual(['avoid-coding', 'odd']);
  });
});

describe('loadLayer validation', () => {
  async function layerDir(name: string): Promise<string> {
    const repo = await copyFixtureRepo();
    const dir = join(repo, 'layers', name);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  it('rejects a name that does not match the folder', async () => {
    const dir = await layerDir('alpha');
    await expect(loadLayer('layer', dir, { name: 'beta' })).rejects.toMatchObject({ code: 'name-mismatch' });
  });

  it('rejects unknown fields, so typos do not silently do nothing', async () => {
    const dir = await layerDir('alpha');
    await expect(loadLayer('layer', dir, { name: 'alpha', instruction: 'x' })).rejects.toMatchObject({ code: 'invalid-definition' });
  });

  it('takes remoteControl as a boolean, and keeps it only when true', async () => {
    const dir = await layerDir('alpha');
    expect((await loadLayer('layer', dir, { name: 'alpha', remoteControl: true })).remoteControl).toBe(true);
    expect(await loadLayer('layer', dir, { name: 'alpha', remoteControl: false })).not.toHaveProperty('remoteControl');
    await expect(loadLayer('layer', dir, { name: 'alpha', remoteControl: 'yes' })).rejects.toMatchObject({ code: 'invalid-definition' });
  });

  it('rejects bad TOML in settings.codex.toml', async () => {
    const dir = await layerDir('alpha');
    await writeFile(join(dir, 'settings.codex.toml'), 'this is = = not toml');
    await expect(loadLayer('layer', dir, { name: 'alpha' })).rejects.toMatchObject({ code: 'invalid-toml' });
  });

  it('accepts codex settings as TOML text', async () => {
    const dir = await layerDir('alpha');
    const layer = await loadLayer('layer', dir, { name: 'alpha', settings: { codex: 'a = 1\n[b]\nc = "d"\n' } });
    expect(layer.settings.codex).toEqual({ a: 1, b: { c: 'd' } });
  });

  it('turns a broken layer into a hard finding naming it', async () => {
    const repo = await copyFixtureRepo();
    await writeFile(join(repo, 'layers', 'avoid-coding', 'layer.json'), '{ not json');
    await writeFile(join(repo, 'layers', 'code-reviewer', 'layer.json'), JSON.stringify({ name: 'code-reviewer', hat: true, layers: ['baseline', 'avoid-coding'] }));
    const { findings } = await resolveHat({ repoDir: repo, hat: 'code-reviewer', catalog: await testCatalog() });
    expect(findings.filter((f) => f.severity === 'hard')).toEqual([expect.objectContaining({ code: 'definition-unreadable', layer: 'avoid-coding' })]);
  });

  it('refuses two definition files in one folder', async () => {
    const repo = await copyFixtureRepo();
    await writeFile(join(repo, 'layers', 'avoid-coding', 'layer.mjs'), 'export default { name: "avoid-coding" }');
    const { findings } = await resolveHat({ repoDir: repo, hat: 'pm', catalog: await testCatalog() });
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
