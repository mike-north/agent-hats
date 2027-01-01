import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildAll } from '../src/core/build.ts';
import { compile } from '../src/core/compile.ts';
import { listHats, listLayers, resolveHat } from '../src/core/load.ts';
import type { BuildResult } from '../src/types.ts';
import { testCatalog } from './helpers.ts';

const BAND = [{ model: 'claude-opus-5-5', effort: 'high' }, { model: 'gpt-6.1-sol', effort: 'high' }];

/** A hats repo with these layer definitions, and any other files. */
async function repoOf(layers: Record<string, object>, files: Record<string, string> = {}): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'hats-layers-'));
  const all = { ...files, ...Object.fromEntries(Object.entries(layers).map(([name, rest]) => [`layers/${name}/layer.json`, JSON.stringify({ name, ...rest })])) };
  for (const [path, content] of Object.entries(all)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  return repo;
}
const resolved = async (repoDir: string, hat: string) => resolveHat({ repoDir, hat, catalog: await testCatalog() });
const compiled = async (repoDir: string, hat: string): Promise<BuildResult> => compile({ repoDir, hat, outDir: join(repoDir, 'out'), catalog: await testCatalog() });
const fileOf = (result: BuildResult, path: string): string => {
  const change = result.changes.find((c) => c.type === 'write' && c.path === path);
  return change?.type === 'write' ? String(change.content) : '';
};
const order = (r: Awaited<ReturnType<typeof resolved>>) => r.hat.layers.map((l) => l.name);

describe('what a hat builds on', () => {
  it('can be nothing, with no advice about a baseline', async () => {
    const r = await resolved(await repoOf({ solo: { hat: true, modelBand: BAND } }), 'solo');
    expect(order(r)).toEqual(['solo']);
    expect(r.findings).toEqual([]);
  });

  it('can be another hat, which brings everything it builds on, each put on once', async () => {
    const repo = await repoOf({
      baseline: {},
      tools: { layers: ['baseline'] },
      pm: { hat: true, layers: ['baseline', 'tools'], modelBand: BAND },
      extra: { layers: ['tools'] },
      lead: { hat: true, layers: ['pm', 'extra'], modelBand: BAND },
    });
    const r = await resolved(repo, 'lead');
    expect(order(r)).toEqual(['baseline', 'tools', 'pm', 'extra', 'lead']);
    expect(r.hat.layers.map((l) => l.kind)).toEqual(['layer', 'layer', 'layer', 'layer', 'hat']);
    expect(r.hat.layers.find((l) => l.name === 'extra')?.below).toEqual(['baseline', 'tools']);
    expect(r.findings).toEqual([]);
  });

  it('says so when a listed order cannot be kept', async () => {
    const r = await resolved(await repoOf({ baseline: {}, mid: { layers: ['last'] }, last: {}, pm: { hat: true, layers: ['baseline', 'mid', 'last'], modelBand: BAND } }), 'pm');
    expect(order(r)).toEqual(['baseline', 'last', 'mid', 'pm']);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'soft', code: 'layer-order-changed', layer: 'pm' })]);
  });

  it('stops the build on a loop, and names it', async () => {
    const r = await resolved(await repoOf({ a: { layers: ['b'] }, b: { layers: ['a'] }, pm: { hat: true, layers: ['a'], modelBand: BAND } }), 'pm');
    expect(r.findings).toContainEqual(expect.objectContaining({ severity: 'hard', code: 'layer-loop', message: expect.stringContaining('a -> b -> a') }));
    const self = await resolved(await repoOf({ pm: { hat: true, layers: ['pm'], modelBand: BAND } }), 'pm');
    expect(self.findings).toContainEqual(expect.objectContaining({ severity: 'hard', code: 'layer-loop' }));
  });

  it('is rebuilt when a layer two steps down changes', async () => {
    const layers = { baseline: {}, pm: { hat: true, layers: ['baseline'], modelBand: BAND }, lead: { hat: true, layers: ['pm'], modelBand: BAND } };
    const repo = await repoOf(layers);
    const before = (await resolved(repo, 'lead')).hat.inputsHash;
    await writeFile(join(repo, 'layers/baseline/instructions.md'), 'New.');
    expect((await resolved(repo, 'lead')).hat.inputsHash).not.toBe(before);
  });
});

describe('a hat built on another hat', () => {
  it('names only itself as the hat in the instructions', async () => {
    const repo = await repoOf({
      pm: { hat: true, modelBand: BAND, instructions: 'You are pm.' },
      lead: { hat: true, layers: ['pm'], modelBand: BAND },
    });
    expect(fileOf(await compiled(repo, 'lead'), '.claude/CLAUDE.md')).toContain('## Layer: pm\n\nYou are pm.');
    expect(fileOf(await compiled(repo, 'pm'), '.claude/CLAUDE.md')).toContain('## Hat: pm\n\nYou are pm.');
  });

  it('gets what sessions kept in the lower hat, approvals included, and the lower hat gets nothing back', async () => {
    const repo = await repoOf(
      { pm: { hat: true, modelBand: BAND }, lead: { hat: true, layers: ['pm'], modelBand: BAND } },
      {
        'layers/pm/settings.claude-code.local.json': JSON.stringify({ env: { A: '1' }, permissions: { allow: ['Bash(ls)'] } }),
        'layers/pm/rules.codex.local.rules': 'prefix_rule(pattern=["ls"], decision="allow")\n',
        'layers/lead/settings.claude-code.local.json': JSON.stringify({ permissions: { allow: ['Bash(pwd)'] } }),
        'layers/lead/rules.codex.local.rules': 'prefix_rule(pattern=["pwd"], decision="allow")\n',
      },
    );
    const lead = await compiled(repo, 'lead');
    expect(JSON.parse(fileOf(lead, '.claude/settings.json'))).toMatchObject({ env: { A: '1' }, permissions: { allow: ['Bash(ls)', 'Bash(pwd)'] } });
    expect(fileOf(lead, '.codex/rules/agent-hats.rules')).toContain('"ls"');
    expect(lead.changes).toContainEqual(expect.objectContaining({ path: '.codex/rules/agent-hats.rules', mode: 0o600 }));
    // The file Codex itself writes to holds only the worn hat's, so the next comparison sees no change.
    expect(fileOf(lead, '.codex/rules/default.rules')).toBe('prefix_rule(pattern=["pwd"], decision="allow")\n');
    expect(JSON.stringify((await compiled(repo, 'pm')).changes)).not.toContain('pwd');
  });

  it('needs no model range, and takes the nearest one without narrowing it', async () => {
    const opus = [{ model: 'claude-opus-5-5', effort: 'high' }];
    const sonnet = [{ model: 'claude-sonnet-5-5' }];
    const repo = await repoOf({
      narrow: { modelBand: sonnet },
      pm: { hat: true, layers: ['narrow'], modelBand: opus },
      lead: { hat: true, layers: ['pm'] },
      own: { hat: true, layers: ['pm'], modelBand: sonnet },
      any: { hat: true },
    });
    const band = async (hat: string) => (await compiled(repo, hat)).build.effectiveBand;
    expect(await band('pm')).toEqual(opus);
    expect(await band('lead')).toEqual(opus);
    expect(await band('own')).toEqual(sonnet);
    expect(await band('any')).toBeUndefined();
  });

  it("starts on the model a session picked in the lower hat, unless a nearer pick or range says otherwise", async () => {
    const picked = (model: string) => JSON.stringify({ model });
    const both = [{ model: 'claude-opus-5-5', effort: 'high' }, { model: 'claude-sonnet-5-5', effort: 'medium' }];
    const repo = await repoOf(
      {
        pm: { hat: true, modelBand: both },
        lead: { hat: true, layers: ['pm'] },
        picky: { hat: true, layers: ['pm'] },
        own: { hat: true, layers: ['pm'], modelBand: both },
      },
      { 'layers/pm/settings.claude-code.local.json': picked('claude-sonnet-5-5'), 'layers/picky/settings.claude-code.local.json': picked('claude-opus-5-5') },
    );
    const start = async (hat: string) => {
      const { build } = await compiled(repo, hat);
      const host = build.hosts['claude-code'];
      return host.status === 'built' ? host.model : host;
    };
    expect(await start('lead')).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(await start('picky')).toEqual({ model: 'claude-opus-5-5', effort: 'high' });
    expect(await start('own')).toEqual({ model: 'claude-opus-5-5', effort: 'high' });
    expect(JSON.stringify((await compiled(repo, 'lead')).build.findings)).toContain('in layers/pm.');
  });

  it("leaves out efforts picked in a lower hat under a range this one replaces, and passes no null on", async () => {
    const both = [{ model: 'claude-opus-5-5', effort: 'high' }, { model: 'claude-sonnet-5-5' }];
    const efforts = (entry: object) => JSON.stringify({ modelSettings: { 'claude-sonnet-5-5': entry } });
    const repo = await repoOf(
      { pm: { hat: true, modelBand: both }, own: { hat: true, layers: ['pm'], modelBand: both }, lead: { hat: true, layers: ['pm'] }, base: { hat: true, modelBand: both }, top: { hat: true, layers: ['base'] } },
      {
        'layers/pm/settings.claude-code.local.json': efforts({ effortLevel: 'low' }),
        'layers/base/settings.claude-code.local.json': efforts({ effortLevel: null }),
        'layers/top/settings.claude-code.local.json': efforts({ other: 1 }),
      },
    );
    const sonnet = async (hat: string) => JSON.parse(fileOf(await compiled(repo, hat), '.claude/settings.json')).modelSettings['claude-sonnet-5-5'];
    expect(await sonnet('lead')).toEqual({ effortLevel: 'low' });
    expect(await sonnet('own')).toBeUndefined();
    await writeFile(join(repo, 'layers/own/settings.claude-code.json'), efforts({ effortLevel: 'medium' }));
    await writeFile(join(repo, 'layers/lead/settings.claude-code.json'), efforts({ effortLevel: 'medium' }));
    expect(await sonnet('own')).toEqual({ effortLevel: 'medium' });
    expect(await sonnet('lead')).toEqual({ effortLevel: 'medium' });
    const opus = (effortLevel: string) => JSON.stringify({ modelSettings: { 'claude-opus-5-5': { effortLevel } } });
    const any = await repoOf(
      { pm: { hat: true, modelBand: [{ model: 'claude-opus-5-5' }] }, lead: { hat: true, layers: ['pm'] } },
      { 'layers/pm/settings.claude-code.local.json': opus('low'), 'layers/lead/settings.claude-code.json': opus('medium') },
    );
    expect(fileOf(await compiled(any, 'lead'), '.claude/settings.json')).toContain('"effortLevel": "low"'); // The band decides its own choice, so what is written doesn't count.
    await writeFile(join(repo, 'layers/lead/settings.claude-code.local.json'), JSON.stringify({ model: 'claude-sonnet-5-5' }));
    expect(await sonnet('lead')).toEqual({ effortLevel: 'medium' }); // The same once a session picks that model.
    expect(await sonnet('top')).toEqual({ other: 1 });
  });

  it('is built after the lower hat, so what was changed in that one is in both', async () => {
    const repo = await repoOf({ pm: { hat: true }, lead: { hat: true, layers: ['pm'] } });
    const all = async () => buildAll({ repoDir: repo, outDir: join(repo, 'out'), catalog: await testCatalog() });
    expect((await all()).map((r) => r.hat)).toEqual(['pm', 'lead']);
    await writeFile(join(repo, 'out/pm/.claude/settings.json'), JSON.stringify({ env: { TONE: 'dark' } }));
    await all();
    expect(await readFile(join(repo, 'out/lead/.claude/settings.json'), 'utf8')).toContain('dark');
  });

  it('takes keepCodingInstructions from the nearest layer that says', async () => {
    const pm = { hat: true, modelBand: BAND, keepCodingInstructions: false };
    const repo = await repoOf({ pm, lead: { hat: true, layers: ['pm'], modelBand: BAND }, own: { hat: true, layers: ['pm'], modelBand: BAND, keepCodingInstructions: true } });
    expect((await resolved(repo, 'lead')).hat.keepCodingInstructions).toBe(false);
    expect((await resolved(repo, 'own')).hat.keepCodingInstructions).toBe(true);
  });
});

describe('which layers are hats', () => {
  it('lists the marked ones, and refuses to build another', async () => {
    const repo = await repoOf({ baseline: {}, pm: { hat: true, modelBand: BAND } });
    expect(await listLayers(repo)).toEqual(['baseline', 'pm']);
    expect(await listHats(repo)).toEqual(['pm']);
    await expect(resolved(repo, 'baseline')).rejects.toMatchObject({ code: 'not-a-hat', message: expect.stringContaining('hat: true') });
  });

  it.each(['hats/base/hat.ts', 'profiles/pm/profile.json', 'layers/half/profile.json'])('points a repo with %s to the new layout', async (file) => {
    const repo = await repoOf({ pm: { hat: true, modelBand: BAND } }, { [file]: '{}' });
    await expect(listHats(repo)).rejects.toMatchObject({ code: 'old-layout' });
    await expect(resolved(repo, 'pm')).rejects.toMatchObject({ code: 'old-layout', message: expect.stringContaining('${LAYER_ROOT}') });
  });
});
