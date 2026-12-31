/**
 * Trust watcher in temp homes only: a temp "real" config and a temp profile file, changed the
 * way the hosts change them (temp file + rename), with a short poll so tests stay quick.
 */
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyFixtureRepo, FIXTURE_CATALOG } from '../../test/helpers.ts';
import { readTrust } from '../sync/codex-trust.ts';
import { runProfile, type SpawnHost } from '../launcher/run.ts';
import { casUpdate, reconcileClaude, startTrustWatcher } from './trust-watcher.ts';

async function temp(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

/** Write the way Claude and Codex do: a temp file, then rename over the target. */
async function hostWrite(file: string, text: string): Promise<void> {
  const tmp = `${file}.host-tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

async function readJson(file: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function until(check: () => Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condition not met in time');
}

const FAST = { pollMs: 40, debounceMs: 15 } as const;

describe('reconcileClaude', () => {
  it('writes only the trust key back and brings only the allowlist in', async () => {
    const dir = await temp('hats-watch-');
    const realFile = join(dir, 'real.claude.json');
    const profileFile = join(dir, 'profile.claude.json');
    await writeFile(
      realFile,
      JSON.stringify({ mcpServers: { secret: {} }, oauthAccount: { emailAddress: 'real@example.com' }, projects: { '/a': { hasTrustDialogAccepted: true, mcpServers: { x: {} } } } }),
    );
    await writeFile(profileFile, JSON.stringify({ oauthAccount: { emailAddress: 'p@example.com' }, projects: { '/b': { hasTrustDialogAccepted: true, allowedTools: ['Bash'], lastCost: 3 } } }));

    const r = await reconcileClaude(realFile, profileFile);
    expect(r).toEqual({ back: ['/b'], in: ['/a'] });

    const real = await readJson(realFile);
    expect(real.projects['/b']).toEqual({ hasTrustDialogAccepted: true });
    expect(real.oauthAccount.emailAddress).toBe('real@example.com');
    expect(real.mcpServers).toEqual({ secret: {} });
    const profile = await readJson(profileFile);
    expect(profile.projects['/a']).toEqual({ hasTrustDialogAccepted: true });
    expect(profile.mcpServers).toBeUndefined();
    expect(profile.oauthAccount.emailAddress).toBe('p@example.com');

    // A second round finds nothing to do.
    expect(await reconcileClaude(realFile, profileFile)).toEqual({ back: [], in: [] });
  });

  it('never lowers trust in either direction', async () => {
    const dir = await temp('hats-watch-');
    const realFile = join(dir, 'real.json');
    const profileFile = join(dir, 'profile.json');
    await writeFile(realFile, JSON.stringify({ projects: { '/a': { hasTrustDialogAccepted: true } } }));
    await writeFile(profileFile, JSON.stringify({ projects: { '/a': { hasTrustDialogAccepted: false } } }));
    await reconcileClaude(realFile, profileFile);
    expect((await readJson(realFile)).projects['/a'].hasTrustDialogAccepted).toBe(true);
    expect((await readJson(profileFile)).projects['/a'].hasTrustDialogAccepted).toBe(true);
  });
});

describe('casUpdate', () => {
  it('starts over when the file changes between read and write, keeping the other writer', async () => {
    const dir = await temp('hats-cas-');
    const file = join(dir, 'f.json');
    await writeFile(file, '{"n":1}');
    let calls = 0;
    const wrote = await casUpdate(file, async (text) => {
      calls++;
      const json = JSON.parse(text as string);
      if (calls === 1) await writeFile(file, '{"n":1,"other":"kept"}'); // another writer sneaks in
      return JSON.stringify({ ...json, mine: true });
    });
    expect(wrote).toBe(true);
    expect(calls).toBe(2);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ n: 1, other: 'kept', mine: true });
  });
});

describe('startTrustWatcher (Claude)', () => {
  it('writes a grant made in the profile back while running, and brings a real grant in', async () => {
    const dir = await temp('hats-watch-');
    const realFile = join(dir, 'home', '.claude.json');
    const profileFile = join(dir, 'root', '.claude.json');
    await mkdir(join(dir, 'home'));
    await mkdir(join(dir, 'root'));
    await writeFile(realFile, JSON.stringify({ mcpServers: { secret: {} }, projects: {} }));
    await writeFile(profileFile, JSON.stringify({ projects: {} }));

    const watcher = startTrustWatcher({ host: 'claude-code', realFile, profileFile, ...FAST });
    await hostWrite(profileFile, JSON.stringify({ projects: { '/work/new': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] } } }));
    await until(async () => (await readJson(realFile)).projects?.['/work/new']?.hasTrustDialogAccepted === true);

    await hostWrite(realFile, JSON.stringify({ ...(await readJson(realFile)), projects: { ...(await readJson(realFile)).projects, '/work/mine': { hasTrustDialogAccepted: true } } }));
    await until(async () => (await readJson(profileFile)).projects?.['/work/mine']?.hasTrustDialogAccepted === true);

    const report = await watcher.stop();
    expect(report.trustWrittenBack).toEqual(['/work/new']);
    expect(report.trustBroughtIn).toEqual(['/work/mine']);
    expect(report.errors).toEqual([]);
    const real = await readJson(realFile);
    expect(real.projects['/work/new']).toEqual({ hasTrustDialogAccepted: true });
    expect(real.mcpServers).toEqual({ secret: {} });
    expect((await readJson(profileFile)).mcpServers).toBeUndefined();
  });

  it('works with the poll alone and keeps a dotfiles symlink a symlink', async () => {
    const dir = await temp('hats-watch-');
    await mkdir(join(dir, 'dotfiles'));
    await mkdir(join(dir, 'home'));
    await mkdir(join(dir, 'root'));
    const target = join(dir, 'dotfiles', 'claude.json');
    const realFile = join(dir, 'home', '.claude.json');
    const profileFile = join(dir, 'root', '.claude.json');
    await writeFile(target, '{}');
    await symlink(target, realFile);
    await writeFile(profileFile, '{}');

    const watcher = startTrustWatcher({ host: 'claude-code', realFile, profileFile, ...FAST, pollOnly: true });
    await hostWrite(profileFile, JSON.stringify({ projects: { '/p': { hasTrustDialogAccepted: true } } }));
    await until(async () => (await readJson(target)).projects?.['/p']?.hasTrustDialogAccepted === true);
    await watcher.stop();
    expect((await lstat(realFile)).isSymbolicLink()).toBe(true);
  });

  it('reports a file it cannot parse and recovers on the next change', async () => {
    const dir = await temp('hats-watch-');
    const realFile = join(dir, 'real.json');
    const profileFile = join(dir, 'profile.json');
    await writeFile(realFile, '{}');
    await writeFile(profileFile, '{}');
    const watcher = startTrustWatcher({ host: 'claude-code', realFile, profileFile, ...FAST });
    await hostWrite(profileFile, '{"primaryApiKey": hunter2');
    await until(async () => {
      await watcher.reconcileNow();
      return true;
    });
    await hostWrite(profileFile, JSON.stringify({ projects: { '/q': { hasTrustDialogAccepted: true } } }));
    await until(async () => (await readJson(realFile)).projects?.['/q']?.hasTrustDialogAccepted === true);
    const report = await watcher.stop();
    expect(report.errors.some((e) => /JSON/i.test(e))).toBe(true);
    expect(report.errors.join()).not.toContain('hunter2');
    expect(report.trustWrittenBack).toEqual(['/q']);
  });

  it('settles: its own writes cause no further writes', async () => {
    const dir = await temp('hats-watch-');
    const realFile = join(dir, 'real.json');
    const profileFile = join(dir, 'profile.json');
    await writeFile(realFile, JSON.stringify({ projects: { '/r': { hasTrustDialogAccepted: true } } }));
    await writeFile(profileFile, '{}');
    const watcher = startTrustWatcher({ host: 'claude-code', realFile, profileFile, ...FAST });
    await watcher.reconcileNow();
    await new Promise((r) => setTimeout(r, 300));
    const report = await watcher.stop();
    expect(report.rounds).toBeLessThanOrEqual(3);
  });
});

describe('startTrustWatcher (Codex)', () => {
  it('writes a folder trusted in the profile back to the real config.toml, line by line', async () => {
    const dir = await temp('hats-watch-');
    const realFile = join(dir, 'real-config.toml');
    const profileFile = join(dir, 'profile-config.toml');
    await writeFile(realFile, '# my config\nmodel = "gpt-6.1-sol"\n\n[projects."/mine"]\ntrust_level = "trusted"\n');
    await writeFile(profileFile, 'model = "gpt-6.1-sol"\n');
    const watcher = startTrustWatcher({ host: 'codex', realFile, profileFile, ...FAST });
    await until(async () => {
      await watcher.reconcileNow();
      return readTrust(await readFile(profileFile, 'utf8')).get('/mine') === 'trusted';
    });
    await hostWrite(profileFile, `${await readFile(profileFile, 'utf8')}\n[projects."/work/x"]\ntrust_level = "trusted"\n`);
    await until(async () => readTrust(await readFile(realFile, 'utf8')).get('/work/x') === 'trusted');
    const report = await watcher.stop();
    expect(report.trustWrittenBack).toEqual(['/work/x']);
    expect(await readFile(realFile, 'utf8')).toContain('# my config');
  });
});

describe('runProfile with the watcher', () => {
  it('writes trust back while the host is still running, not only at exit', async () => {
    const base = await temp('hats-watch-run-');
    const repo = await copyFixtureRepo();
    const home = join(base, 'home');
    const work = join(base, 'work');
    await mkdir(join(home, '.claude'), { recursive: true });
    await mkdir(work);
    await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { secret: {} } }));
    const logs: string[] = [];
    let seenWhileRunning = false;
    const spawnHost: SpawnHost = async (_command, _args, { env }) => {
      const file = join(env.CLAUDE_CONFIG_DIR as string, '.claude.json');
      const config = JSON.parse((await readFile(file, 'utf8').catch(() => '{}')) || '{}');
      config.projects = { ...(config.projects ?? {}), [work]: { hasTrustDialogAccepted: true } };
      await hostWrite(file, JSON.stringify(config));
      // The host keeps running until the grant shows up in the real file.
      await until(async () => (await readJson(join(home, '.claude.json'))).projects?.[work]?.hasTrustDialogAccepted === true, 5000);
      seenWhileRunning = true;
      return 0;
    };
    const code = await runProfile({
      repoDir: repo,
      out: join(base, 'out'),
      catalog: FIXTURE_CATALOG,
      contributors: [],
      env: { HOME: home, PATH: process.env.PATH ?? '' },
      cwd: work,
      stateDir: join(base, 'state'),
      log: (line) => logs.push(line),
      profile: 'code-reviewer',
      host: 'claude-code',
      home: 'shared',
      spawnHost,
    });
    expect(code).toBe(0);
    expect(seenWhileRunning).toBe(true);
    expect(logs.some((l) => l.includes(`trusted in your own Claude Code config too: ${work}`))).toBe(true);
    expect((await readJson(join(home, '.claude.json'))).mcpServers).toEqual({ secret: {} });
  });
});
