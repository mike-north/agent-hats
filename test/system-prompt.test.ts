import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { build } from '../src/core/build.ts';
import { compile } from '../src/core/compile.ts';
import { loadLayer } from '../src/core/load.ts';
import { copyFixtureRepo, FIXTURE_REPO, tempDir, testCatalog } from './helpers.ts';

describe('system prompt', () => {
  it('becomes a Claude output style selected in settings.json, keeping coding instructions by default', async () => {
    const out = await tempDir();
    await build({ repoDir: FIXTURE_REPO, outDir: out, profile: 'pm', catalog: await testCatalog() });
    const style = await readFile(join(out, 'pm', '.claude', 'output-styles', 'agent-hats-pm.md'), 'utf8');
    expect(style).toMatch(/^---\nname: agent-hats-pm\n/);
    expect(style).toContain('keep-coding-instructions: true');
    expect(style.indexOf('## Hat: product-manager')).toBeLessThan(style.indexOf('## Profile: pm'));
    expect(style).not.toContain('Answer in plain prose.'); // Codex-only text
    const settings = JSON.parse(await readFile(join(out, 'pm', '.claude', 'settings.json'), 'utf8'));
    expect(settings.outputStyle).toBe('agent-hats-pm');
  });

  it('becomes developer_instructions in Codex config.toml', async () => {
    const out = await tempDir();
    await build({ repoDir: FIXTURE_REPO, outDir: out, profile: 'pm', catalog: await testCatalog() });
    const config = parseToml(await readFile(join(out, 'pm', '.codex', 'config.toml'), 'utf8')) as Record<string, string>;
    expect(config.developer_instructions).toContain('Lead with the user problem.');
    expect(config.developer_instructions).toContain('Answer in plain prose.');
  });

  it('follows keepCodingInstructions: false', async () => {
    const repo = await copyFixtureRepo();
    const file = join(repo, 'profiles', 'security-reviewer', 'profile.json');
    const profile = JSON.parse(await readFile(file, 'utf8'));
    profile.modelBand.unshift({ model: 'claude-opus-5-5', effort: 'max' });
    await writeFile(file, JSON.stringify(profile));
    const result = await compile({ repoDir: repo, outDir: await tempDir(), profile: 'security-reviewer', catalog: await testCatalog() });
    const style = result.changes.find((c) => c.path.endsWith('agent-hats-security-reviewer.md'));
    expect(style && style.type === 'write' && String(style.content)).toContain('keep-coding-instructions: false');
    // max isn't accepted in settings files, so it travels as an env var for the launcher
    expect(result.build.hosts['claude-code']).toMatchObject({ status: 'built', launch: { env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } } });
  });

  it('writes nothing and sets no key when no layer has a system prompt', async () => {
    const result = await compile({ repoDir: FIXTURE_REPO, outDir: await tempDir(), profile: 'code-reviewer', catalog: await testCatalog() });
    expect(result.changes.some((c) => c.path.includes('output-styles'))).toBe(false);
    const config = result.changes.find((c) => c.path === '.codex/config.toml');
    expect(config && config.type === 'write' && String(config.content)).not.toContain('developer_instructions');
  });

  it('flags a layer that sets outputStyle itself when the profile has a system prompt', async () => {
    const repo = await copyFixtureRepo();
    await writeFile(join(repo, 'hats', 'avoid-coding', 'settings.claude-code.json'), JSON.stringify({ outputStyle: 'Concise' }));
    const result = await compile({ repoDir: repo, outDir: await tempDir(), profile: 'pm', catalog: await testCatalog() });
    expect(result.build.findings).toContainEqual(expect.objectContaining({ code: 'system-prompt-key-set', layer: 'avoid-coding', path: 'outputStyle' }));
  });
});

describe('subagents field', () => {
  async function hatDir(): Promise<string> {
    const dir = join(await copyFixtureRepo(), 'hats', 'alpha');
    await mkdir(dir, { recursive: true });
    return dir;
  }

  it('carries the inline value raw', async () => {
    const layer = await loadLayer('hat', await hatDir(), { name: 'alpha', subagents: { reviewer: { deny: ['Bash'] } } });
    expect(layer.subagents).toEqual({ reviewer: { deny: ['Bash'] } });
  });

  it('reads subagents.json when there is no inline value', async () => {
    const dir = await hatDir();
    await writeFile(join(dir, 'subagents.json'), '{"explorer":{"deny":["Edit"]}}');
    expect((await loadLayer('hat', dir, { name: 'alpha' })).subagents).toEqual({ explorer: { deny: ['Edit'] } });
  });

  it('refuses both at once', async () => {
    const dir = await hatDir();
    await writeFile(join(dir, 'subagents.json'), '{}');
    await expect(loadLayer('hat', dir, { name: 'alpha', subagents: {} })).rejects.toMatchObject({ code: 'invalid-definition' });
  });
});
