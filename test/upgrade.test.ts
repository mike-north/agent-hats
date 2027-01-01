/** What versions before layers left on disk still works: session records and built roots. */
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createContentContributor } from '../src/content/index.ts';
import { build } from '../src/core/build.ts';
import { readBuildJson } from '../src/core/freshness.ts';
import { freshBuild, type RunOptions } from '../src/launcher/run.ts';
import { findSession, listSessions, saveSession } from '../src/launcher/state.ts';
import { testCatalog } from './helpers.ts';

const tempDir = () => mkdtemp(join(tmpdir(), 'hats-upgrade-'));

describe('files from before layers', () => {
  it('reads a session record that names its hat `profile`, and writes `hat`', async () => {
    const state = await tempDir();
    await mkdir(join(state, 'sessions'));
    const old = { schema: 1, id: 'abc', profile: 'pm', host: 'claude-code', cwd: '/w', repoDir: '/r', outDir: '/o', startedAt: '2026-12-30T00:00:00Z', args: [], login: 'link', bookkeeping: 'link' };
    await writeFile(join(state, 'sessions/abc.json'), JSON.stringify(old));
    const record = findSession(await listSessions(state), 'abc', '/w');
    expect(record.hat).toBe('pm');
    await saveSession(state, record);
    const saved = JSON.parse(await readFile(join(state, 'sessions/abc.json'), 'utf8'));
    expect(saved.hat).toBe('pm');
    expect(saved).not.toHaveProperty('profile');
  });

  it('keeps what a session changed in a root an older version built, and cleans up what that build wrote', async () => {
    const repoDir = await tempDir();
    const outDir = join(repoDir, 'out');
    const put = async (path: string, content: string) => {
      await mkdir(join(repoDir, path, '..'), { recursive: true });
      await writeFile(join(repoDir, path), content);
    };
    await put('layers/base/layer.json', JSON.stringify({ name: 'base' }));
    await put('layers/base/skills/review/SKILL.md', '---\nname: review\ndescription: r\n---\nx');
    await put('layers/pm/layer.json', JSON.stringify({ name: 'pm', hat: true, layers: ['base'], modelBand: [{ model: 'claude-opus-5-5', effort: 'high' }] }));
    const once = async () => build({ repoDir, outDir, hat: 'pm', catalog: await testCatalog(), contributors: [createContentContributor()] });
    await once();

    // Rewrite build.json the way the older version did.
    const file = join(outDir, 'pm/build.json');
    const { hat, ...rest } = JSON.parse(await readFile(file, 'utf8'));
    rest.inputs.layers = rest.inputs.layers.map((l: { kind: string }) => ({ ...l, kind: l.kind === 'hat' ? 'profile' : 'hat' }));
    await writeFile(file, JSON.stringify({ ...rest, schema: 1, profile: hat }));
    expect(await readBuildJson(join(outDir, 'pm'))).toMatchObject({ schema: 2, hat: 'pm', inputs: { layers: [{ kind: 'layer', name: 'base' }, { kind: 'hat', name: 'pm' }] } });

    const settings = join(outDir, 'pm/.claude/settings.json');
    // Until the repo is moved to layers/, nothing is launched or given up as not kept.
    const move = (from: string, to: string) => rename(join(repoDir, from), join(repoDir, to));
    await move('layers/pm', 'pm');
    await put('profiles/pm/profile.json', '{}');
    await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, 'utf8')), theme: 'light' }));
    const launch = () => freshBuild({ repoDir, outDir, hat: 'pm', host: 'claude-code' } as RunOptions, outDir, () => {});
    await expect(launch()).rejects.toMatchObject({ code: 'old-layout' });
    await expect(once()).rejects.toMatchObject({ code: 'old-layout' });
    await rm(join(repoDir, 'profiles'), { recursive: true });
    await put('layers/pm/layer.json', JSON.stringify({ name: 'pm' }));
    await expect(launch()).rejects.toMatchObject({ code: 'not-a-hat' });
    await rm(join(repoDir, 'layers/pm'), { recursive: true });
    await move('pm', 'layers/pm');
    await put('layers/pm/layer.json', JSON.stringify({ name: 'pm', hat: true, modelBand: [{ model: 'claude-opus-5-5', effort: 'high' }] }));
    const result = await once();
    expect(result.failed).toBe(false);
    expect(JSON.parse(await readFile(settings, 'utf8')).theme).toBe('light');
    await expect(readFile(join(outDir, 'pm/.claude/skills/review/SKILL.md'), 'utf8')).rejects.toThrow();
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ schema: 2, hat: 'pm' });
  });
});
