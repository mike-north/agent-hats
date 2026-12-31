/**
 * Where profile sessions are kept, launched end to end with a fake host and temp homes.
 * "The person's own home" is a temp HOME; no test touches a real one.
 */
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { copyFixtureRepo, FIXTURE_CATALOG } from '../../test/helpers.ts';
import { readTrust } from '../sync/codex-trust.ts';
import { launcherMain } from './cli.ts';
import { parseHome } from './home.ts';
import type { SpawnHost } from './run.ts';
import { listSessions, saveSession } from './state.ts';

async function world() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'hats-home-')));
  const repo = await copyFixtureRepo();
  const home = join(base, 'user');
  const work = join(base, 'work');
  for (const dir of [join(home, '.claude'), join(home, '.codex'), work]) await mkdir(dir, { recursive: true });
  await writeFile(join(home, '.claude.json'), JSON.stringify({ projects: { [work]: { hasTrustDialogAccepted: true } } }));
  await writeFile(join(home, '.codex', 'config.toml'), `[projects."${work}"]\ntrust_level = "trusted"\n`);
  const state = join(home, '.local', 'state', 'agent-hats');
  const logs: string[] = [];
  const seen: { root: string; args: readonly string[]; env: Record<string, string> }[] = [];

  /** Runs `hats <command> <flags> -- <args>` with a host that saves a line to `transcript`. */
  const hats = async (command: string[], args: string[] = [], play?: (root: string) => Promise<void>): Promise<number> => {
    const spawnHost: SpawnHost = async (_command, given, { env }) => {
      const root = (env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME) as string;
      seen.push({ root, args: given, env });
      await play?.(root);
      return 0;
    };
    logs.length = 0;
    const flags = ['--catalog', FIXTURE_CATALOG, ...(command[0] === 'run' ? ['--repo', repo, '--out', join(base, 'out')] : [])];
    return launcherMain([...command, ...flags, '--', ...args], {
      env: { HOME: home, PATH: process.env.PATH ?? '' },
      cwd: work,
      contributors: [],
      log: (line) => logs.push(line),
      spawnHost,
    });
  };
  const run = (profile: string, flags: string[] = [], args: string[] = [], play?: (root: string) => Promise<void>) =>
    hats(['run', profile, '--host', 'claude', ...flags], args, play);
  const say = (name: string) => async (root: string) => appendFile(join(root, 'projects', name), '{}\n');
  const latest = async () => (await listSessions(state))[0]!;
  return { base, repo, home, work, state, logs, seen, hats, run, say, latest };
}

/** Every file under the person's own homes, with its content. */
async function ownFiles(home: string): Promise<Record<string, string>> {
  const files: Record<string, string> = { '.claude.json': await readFile(join(home, '.claude.json'), 'utf8') };
  for (const dir of ['.claude', '.codex']) {
    for (const entry of await readdir(join(home, dir), { recursive: true, withFileTypes: true })) {
      const at = join(entry.parentPath, entry.name);
      files[at] = entry.isFile() ? await readFile(at, 'utf8') : 'folder';
    }
  }
  return files;
}

const CLAUDE_HOME = ['home', 'claude-code'];

describe('the separate home (default)', () => {
  it("keeps Claude sessions and new folder trust for every profile, and leaves the person's own home as it was", async () => {
    const w = await world();
    const before = await ownFiles(w.home);
    await w.run('code-reviewer', [], [], async (root) => {
      const file = join(root, '.claude.json');
      const config = JSON.parse(await readFile(file, 'utf8'));
      expect(config.projects[w.work]).toEqual({ hasTrustDialogAccepted: true }); // granted in the person's own setup
      config.projects['/work/new'] = { hasTrustDialogAccepted: true };
      await writeFile(file, JSON.stringify(config));
      await w.say('one.jsonl')(root);
      await writeFile(join(root, 'history.jsonl'), 'typed\n');
    });
    // Said once, and not again as a change to .claude.json.
    expect(w.logs.slice(-1)).toEqual(['hats: trusted for your other profiles too: /work/new']);

    let trusted: unknown;
    await w.run('pm', [], [], async (root) => {
      expect(await readdir(join(root, 'projects'))).toEqual(['one.jsonl']);
      trusted = JSON.parse(await readFile(join(root, '.claude.json'), 'utf8')).projects['/work/new'];
    });
    expect(trusted).toEqual({ hasTrustDialogAccepted: true });
    expect(await readFile(join(w.state, ...CLAUDE_HOME, 'history.jsonl'), 'utf8')).toBe('typed\n');
    expect((await stat(join(w.state, ...CLAUDE_HOME))).mode & 0o777).toBe(0o700);
    expect(await ownFiles(w.home)).toEqual(before);
  });

  it('does the same for Codex, SQLite state included', async () => {
    const w = await world();
    const before = await ownFiles(w.home);
    const codex = join(w.state, 'home', 'codex');
    await w.hats(['run', 'code-reviewer', '--host', 'codex'], [], async (root) => {
      const config = await readFile(join(root, 'config.toml'), 'utf8');
      expect(readTrust(config).get(w.work)).toBe('trusted');
      await writeFile(join(root, 'config.toml'), `${config}\n[projects."/work/new"]\ntrust_level = "trusted"\n`);
      await writeFile(join(root, 'sessions', 'one.jsonl'), '{}\n');
    });
    expect(w.seen[0]?.env.CODEX_SQLITE_HOME).toBe(codex);
    expect(await readdir(join(codex, 'sessions'))).toEqual(['one.jsonl']);
    expect(readTrust(await readFile(join(codex, 'config.toml'), 'utf8')).get('/work/new')).toBe('trusted');
    expect(await ownFiles(w.home)).toEqual(before);
  });

  it("starts with a note when the person's own config can't be parsed", async () => {
    const w = await world();
    await writeFile(join(w.home, '.claude.json'), '{oops');
    expect(await w.run('code-reviewer')).toBe(0);
    expect(w.logs.join('\n')).toContain("couldn't read folder trust from your own Claude Code config");
    expect(await readFile(join(w.home, '.claude.json'), 'utf8')).toBe('{oops');
  });
});

describe('sessions from before the separate home', () => {
  /** A profile that ran while its sessions still went to the person's own home. */
  async function earlier() {
    const w = await world();
    await w.run('code-reviewer', ['--home', 'shared'], [], w.say('old.jsonl'));
    const { home: _, ...record } = await w.latest();
    await saveSession(w.state, record);
    return { ...w, record, own: join(w.home, '.claude') };
  }

  it('stay where they are, and the next launch says where and how to reach them, once', async () => {
    const w = await earlier();
    await w.run('code-reviewer', [], [], w.say('new.jsonl'));
    expect(w.logs.join('\n')).toContain(`Its earlier sessions are untouched in ${w.own}`);
    expect(await readdir(join(w.own, 'projects'))).toEqual(['old.jsonl']);
    expect(await readdir(join(w.state, ...CLAUDE_HOME, 'projects'))).toEqual(['new.jsonl']);
    await w.run('code-reviewer');
    expect(w.logs.join('\n')).not.toContain('earlier sessions');
  });

  it.each([
    ['hats resume', (id: string) => [['resume', id], []]],
    ['--resume <id> in another profile', (id: string) => [['run', 'pm', '--host', 'claude'], ['--resume', id]]],
    ['--resume=<id> in another profile', (id: string) => [['run', 'pm', '--host', 'claude'], [`--resume=${id}`]]],
  ])('are found in the own home by %s, and stay found the next time', async (_, command) => {
    const w = await earlier();
    await w.run('code-reviewer');
    for (let i = 0; i < 2; i++) {
      const [hats, args] = command(w.record.id) as [string[], string[]];
      let found: string[] = [];
      expect(await w.hats(hats, args, async (root) => void (found = await readdir(join(root, 'projects'))))).toBe(0);
      expect(found).toEqual(['old.jsonl']);
      expect((await w.latest()).home).toBe('shared');
    }
  });

  it('are marked in hats resume --list', async () => {
    const w = await earlier();
    await w.run('code-reviewer');
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((line) => out.push(String(line)) > 0);
    try {
      await w.hats(['resume', '--list']);
    } finally {
      spy.mockRestore();
    }
    expect(out).toHaveLength(2);
    expect(out.filter((l) => l.includes('(in your own home)'))).toEqual([expect.stringContaining(w.record.id)]);
  });
});

describe('choosing the home', () => {
  const config = (value: string) => `export default { home: ${JSON.stringify(value)} };\n`;

  it('hats.config can share the own home or name a folder, and --home outranks it', async () => {
    const w = await world();
    await writeFile(join(w.repo, 'hats.config.ts'), config('shared'));
    await w.run('code-reviewer', [], [], w.say('a.jsonl'));
    expect(await readdir(join(w.home, '.claude', 'projects'))).toEqual(['a.jsonl']);
    await writeFile(join(w.repo, 'hats.config.ts'), config('../kept'));
    await w.run('code-reviewer');
    expect((await w.latest()).home).toBe(join(w.repo, '..', 'kept'));
    await w.run('code-reviewer', ['--home', 'separate']);
    expect((await w.latest()).home).toBe(join(w.state, 'home'));
  });

  it('refuses a word it does not know, and --isolated with --home', async () => {
    expect(() => parseHome('share', '/repo', '/me')).toThrow('not "share"');
    expect(parseHome('./x', '/repo', '/me')).toBe('/repo/x');
    expect(parseHome('~/x', '/repo', '/me')).toBe('/me/x');
    const w = await world();
    expect(await w.run('code-reviewer', ['--home', 'share'])).toBe(1);
    expect(await w.run('code-reviewer', ['--home', 'shared', '--isolated'])).toBe(1);
    expect(w.seen).toEqual([]);
  });

  it("won't move a profile's sessions to another home while Claude is open in it", async () => {
    const w = await world();
    let inner: number | undefined;
    await w.run('code-reviewer', [], [], async (root) => {
      await mkdir(join(root, 'sessions'), { recursive: true });
      await writeFile(join(root, 'sessions', `${process.pid}.json`), '{}');
      inner = await w.run('code-reviewer', ['--home', 'shared']);
      expect(w.logs.join('\n')).toContain('is still open and keeps its transcripts in');
      expect(await readlink(join(root, 'projects'))).toBe(join(w.state, ...CLAUDE_HOME, 'projects'));
      expect(await w.run('code-reviewer')).toBe(0); // the same home is fine
    });
    expect(inner).toBe(1);
  });
});

describe('--isolated', () => {
  it('records nowhere else after a normal launch, syncs no trust, and resumes', async () => {
    const w = await world();
    await w.run('code-reviewer', ['--home', 'shared'], [], w.say('normal.jsonl'));
    const before = await ownFiles(w.home);
    await w.run('code-reviewer', ['--isolated'], [], async (root) => {
      expect(await readdir(join(root, 'projects'))).toEqual([]);
      await w.say('alone.jsonl')(root);
      const file = join(root, '.claude.json');
      const config = JSON.parse((await readFile(file, 'utf8')) || '{}');
      await writeFile(file, JSON.stringify({ ...config, projects: { '/work/secret': { hasTrustDialogAccepted: true } } }));
    });
    const { id } = await w.latest();
    expect(await ownFiles(w.home)).toEqual(before);

    // A normal launch in between neither sees nor loses it.
    await w.run('code-reviewer', [], [], async (root) => expect(await readdir(join(root, 'projects'))).toEqual([]));
    let found: string[] = [];
    expect(await w.hats(['resume', id], [], async (root) => void (found = await readdir(join(root, 'projects'))))).toBe(0);
    expect(found).toEqual(['alone.jsonl']);
    expect((await w.latest()).isolated).toBe(true);
    expect((await lstat(join(w.state, 'isolated', 'code-reviewer', 'claude-code', 'projects'))).isDirectory()).toBe(true);
  });
});
