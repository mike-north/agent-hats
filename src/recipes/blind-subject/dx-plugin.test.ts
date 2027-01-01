/** The DX plugin (pkg/dx-plugin/) installs through the plugins contributor for both hosts. */
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FIXTURE_CATALOG } from '../../../test/helpers.ts';
import { build } from '../../core/build.ts';
import { loadCatalog } from '../../core/catalog.ts';
import { createPluginsContributor } from '../../plugins/index.ts';

const MARKET = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dx-plugin');

describe('dx-research plugin', () => {
  it('puts the launch-blind-subject skill into an investigator hat on both hosts', async () => {
    const base = await mkdtemp(join(tmpdir(), 'hats-dx-'));
    const repo = join(base, 'repo');
    await mkdir(join(repo, 'layers', 'dx-research'), { recursive: true });
    await mkdir(join(repo, 'layers', 'investigator'), { recursive: true });
    await writeFile(join(repo, 'hats.config.json'), JSON.stringify({ marketplaces: { 'agent-hats-dx': { kind: 'local', path: MARKET } } }));
    await writeFile(join(repo, 'layers', 'dx-research', 'layer.json'), JSON.stringify({ name: 'dx-research', plugins: ['dx-research@agent-hats-dx'] }));
    await writeFile(
      join(repo, 'layers', 'investigator', 'layer.json'),
      JSON.stringify({ name: 'investigator', hat: true, layers: ['dx-research'], modelBand: [{ model: 'claude-opus-5-5', effort: 'high' }, { model: 'gpt-6.1-sol', effort: 'high' }] }),
    );
    const out = join(base, 'out');
    const result = await build({ repoDir: repo, hat: 'investigator', outDir: out, catalog: await loadCatalog(FIXTURE_CATALOG), contributors: [createPluginsContributor({ offline: true })] });
    const hard = result.build.findings.filter((f) => f.severity === 'hard');
    expect(hard).toEqual([]);
    expect(result.build.hosts['claude-code'].status).toBe('built');
    expect(result.build.hosts.codex.status).toBe('built');
    const claudeSkill = join(out, 'investigator', '.claude', 'agent-hats', 'plugins', 'agent-hats-dx', 'dx-research', 'skills', 'launch-blind-subject', 'SKILL.md');
    expect(await readFile(claudeSkill, 'utf8')).toContain('hats blind');
    const codexSkill = join(out, 'investigator', '.codex', 'plugins', 'cache', 'agent-hats-dx', 'dx-research', '0.1.0', 'skills', 'launch-blind-subject', 'SKILL.md');
    expect(await readFile(codexSkill, 'utf8')).toContain('hats blind');
  });
});
