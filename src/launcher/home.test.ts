/**
 * Where hat sessions are kept, launched end to end with a fake host and temp homes.
 * "The person's own home" is a temp HOME; no test touches a real one.
 */
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, stat, unlink, writeFile } from 'node:fs/promises';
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

  /** Runs `layers <command> <flags> -- <args>` with a host that saves a line to `transcript`. */
  const hats = async (command: string[], args: string[] = [], play?: (root: string) => Promise<void>): Promise<number> => {
    const spawnHost: SpawnHost = async (_command, given, { env }) => {
      const root = (env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME) as string;
      seen.push({ root, args: given, env });
      await play?.(root);
      return 0;
    };
    logs.length = 0;
    const flags = ['--catalog', FIXTURE_CATALOG, ...(command[0] === 'run' ? ['--repo', repo, ...(command.includes('--out') ? [] : ['--out', join(base, 'out')])] : [])];
    return launcherMain([...command, ...flags, '--', ...args], {
      env: { HOME: home, PATH: process.env.PATH ?? '' },
      cwd: work,
      contributors: [],
      log: (line) => logs.push(line),
      spawnHost,
    });
  };
  const run = (hat: string, flags: string[] = [], args: string[] = [], play?: (root: string) => Promise<void>) =>
    hats(['run', hat, '--host', 'claude', ...flags], args, play);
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

/** A host that trusts a folder in the hat's .claude.json. */
const trust = (folder: string) => async (root: string) => {
  const file = join(root, '.claude.json');
  const config = JSON.parse((await readFile(file, 'utf8').catch(() => '')) || '{}');
  config.projects = { ...config.projects, [folder]: { hasTrustDialogAccepted: true } };
  await writeFile(file, JSON.stringify(config));
};

const CLAUDE_HOME = ['home', 'claude-code'];

describe('the separate home (default)', () => {
  it("keeps Claude sessions and new folder trust for every hat, and leaves the person's own home as it was", async () => {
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
    expect(w.logs.slice(-1)).toEqual(['hats: trusted for your other hats too: /work/new']);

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
    expect(w.logs.join('\n')).toContain(`couldn't read folder trust from ${w.home}/.claude.json`);
    expect(await readFile(join(w.home, '.claude.json'), 'utf8')).toBe('{oops');
    await writeFile(join(w.state, ...CLAUDE_HOME, '.claude.json'), '{oops'); // the same for the layers' own file
    expect(await w.run('code-reviewer')).toBe(0);
  });
});

describe('hats resume --hat', () => {
  it('opens the session in the other hat from then on, in the folder it began in', async () => {
    const w = await world();
    await w.run('code-reviewer');
    const id = (await w.latest()).id;
    expect(await w.hats(['resume', '--hat', 'pm'])).toBe(0);
    expect(w.seen[1]?.root).toContain(join('out', 'pm'));
    expect(w.seen[1]?.args).toEqual(expect.arrayContaining(['--resume', id]));
    expect(w.logs.join('\n')).toContain('ran in "code-reviewer"; opening it in "pm"');
    expect(await w.latest()).toMatchObject({ hat: 'pm', hostSessionId: id, cwd: w.work });
    await w.hats(['resume']);
    expect(w.seen[2]?.root).toBe(w.seen[1]?.root);
  });

  it('refuses an isolated session, a layer that is no hat, and hats run', async () => {
    const w = await world();
    await w.run('code-reviewer', ['--isolated']);
    expect(await w.hats(['resume', '--hat', 'pm'])).toBe(1);
    expect(w.logs.join('\n')).toContain('keeps it to "code-reviewer"');
    await w.run('code-reviewer');
    expect(await w.hats(['resume', '--hat', 'baseline'])).toBe(1);
    expect(w.logs.join('\n')).toContain('hat: true');
    expect(await w.run('code-reviewer', ['--hat', 'pm'])).toBe(1);
    expect(w.seen).toHaveLength(2);
  });
});

describe('sessions from before the separate home', () => {
  /** A hat that ran while its sessions still went to the person's own home. */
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
    ['hats resume --hat', (id: string) => [['resume', id, '--hat', 'pm'], []]],
    ['--resume <id> in another hat', (id: string) => [['run', 'pm', '--host', 'claude'], ['--resume', id]]],
    ['--resume=<id> in another hat', (id: string) => [['run', 'pm', '--host', 'claude'], [`--resume=${id}`]]],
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

describe('--isolated sessions from before the separate home', () => {
  /** Turns the latest record into one an older version wrote. */
  async function asOldIsolated(w: Awaited<ReturnType<typeof world>>) {
    const { home: _, isolated: __, ...record } = await w.latest();
    await saveSession(w.state, { ...record, bookkeeping: 'none' });
    return record.id;
  }
  const saveOwn = async (root: string, id: string) => {
    await mkdir(join(root, 'projects', '-work'), { recursive: true });
    await writeFile(join(root, 'projects', '-work', `${id}.jsonl`), '{}\n');
  };
  const holds = (_id: string, seen: { found?: string[] }) => async (root: string) => void (seen.found = await readdir(join(root, 'projects', '-work')).catch(() => []));

  it('resume from your own home when an earlier launch had linked the hat there', async () => {
    const w = await world();
    await w.run('code-reviewer', ['--home', 'shared']);
    const id = await asOldIsolated(w);
    await saveOwn(join(w.home, '.claude'), id);
    const seen: { found?: string[] } = {};
    expect(await w.hats(['resume', id], [], holds(id, seen))).toBe(0);
    expect(seen.found).toEqual([`${id}.jsonl`]);
  });

  it('move from the root to the isolated home, not to the one all hats share', async () => {
    const w = await world();
    await w.run('code-reviewer', ['--home', 'shared']);
    const id = await asOldIsolated(w);
    const root = w.seen[0]!.root;
    await unlink(join(root, 'projects'));
    await saveOwn(root, id);
    const seen: { found?: string[] } = {};
    await w.run('pm', [], [], holds(id, seen));
    await w.run('code-reviewer', [], [], holds(id, seen));
    expect(seen.found).toEqual([]);
    expect(w.logs.join('\n')).toContain('earlier --isolated sessions');
    expect(await w.hats(['resume', id], [], holds(id, seen))).toBe(0);
    expect(seen.found).toEqual([`${id}.jsonl`]);
  });

  it('are all found when the hat has more than one output folder', async () => {
    const w = await world();
    const ids: string[] = [];
    const run = (out: string) => w.run('code-reviewer', ['--out', join(w.base, out)]);
    for (const out of ['o1', 'o2']) {
      await run(out);
      const root = w.seen.at(-1)!.root;
      await unlink(join(root, 'projects'));
      await saveOwn(root, await asOldIsolated(w));
      ids.push((await w.latest()).id);
    }
    for (const out of ['o1', 'o2']) await run(out);
    for (const id of ids) {
      const seen: { found?: string[] } = {};
      expect(await w.hats(['resume', id], [], holds(id, seen))).toBe(0);
      expect(seen.found).toEqual([`${id}.jsonl`]);
    }
  });

  it('are not moved while Claude is open in one', async () => {
    const w = await world();
    await w.run('code-reviewer');
    const id = await asOldIsolated(w);
    const root = w.seen[0]!.root;
    await unlink(join(root, 'projects'));
    await saveOwn(root, id);
    await mkdir(join(root, 'sessions'), { recursive: true });
    await writeFile(join(root, 'sessions', `${process.pid}.json`), '{}');
    expect(await w.run('code-reviewer')).toBe(1);
    expect(await readdir(join(root, 'projects', '-work'))).toEqual([`${id}.jsonl`]);
  });
});

describe('choosing the home', () => {
  it("records a Codex session's own id when another home's session started meanwhile", async () => {
    const w = await world();
    const rollout = (id: string) => async (root: string) => {
      const now = new Date();
      const day = join(root, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
      await mkdir(day, { recursive: true });
      await writeFile(join(day, `rollout-x-${id}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id, timestamp: now.toISOString(), cwd: w.work } })}\n`);
    };
    const [a, b] = ['01900000-0000-7000-8000-00000000000a', '01900000-0000-7000-8000-00000000000b'];
    await w.hats(['run', 'code-reviewer', '--host', 'codex'], [], async (root) => {
      await rollout(a)(root);
      await w.hats(['run', 'code-reviewer', '--host', 'codex', '--home', 'shared'], [], rollout(b));
    });
    const ids = Object.fromEntries((await listSessions(w.state)).map((r) => [r.home, r.hostSessionId]));
    expect(ids).toEqual({ [join(w.state, 'home')]: a, shared: b });
  });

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

  it('resumes a session whose id was never found in the home it ran in', async () => {
    const w = await world();
    await w.hats(['run', 'code-reviewer', '--host', 'codex', '--home', 'shared']); // writes no rollout to find an id in
    expect((await w.latest()).hostSessionId).toBeUndefined();
    await w.hats(['resume']);
    expect((await w.latest()).home).toBe('shared');
  });

  it('a resume pointed at the wrong home does not hide the session afterwards', async () => {
    const w = await world();
    await w.run('code-reviewer', ['--home', 'shared']);
    const { id } = await w.latest();
    await w.hats(['resume', id, '--home', 'separate']);
    await w.hats(['resume', id]);
    expect((await w.latest()).home).toBe('shared');
    // The transcript decides over the records.
    await mkdir(join(w.state, ...CLAUDE_HOME, 'projects', '-work'), { recursive: true });
    await writeFile(join(w.state, ...CLAUDE_HOME, 'projects', '-work', `${id}.jsonl`), '');
    await w.hats(['resume', id]);
    expect((await w.latest()).home).toBe(join(w.state, 'home'));
  });

  it("an ending session leaves the links of one that started in another home", async () => {
    const w = await world();
    let root = '';
    await w.run('code-reviewer', [], [], async (at) => {
      root = at;
      await w.run('code-reviewer', ['--home', 'shared']);
    });
    expect(await readlink(join(root, 'projects'))).toBe(join(w.home, '.claude', 'projects'));
  });

  it('says where earlier sessions are even when the launch then stops', async () => {
    const w = await world();
    await w.run('code-reviewer', ['--home', 'shared']);
    expect(await w.run('code-reviewer', [], ['--settings', '{}'])).toBe(4);
    expect(w.logs.join('\n')).toContain('Its earlier sessions are untouched in');
  });

  it("a trust grant goes only to the home of the session that made it", async () => {
    const w = await world();
    const before = await readFile(join(w.home, '.claude.json'), 'utf8');
    await w.run('code-reviewer', ['--home', 'shared']);
    const { id } = await w.latest();
    await w.run('pm', [], [], trust('/work/hats-only'));
    await w.run('code-reviewer');
    await w.hats(['resume', id]);
    expect(JSON.parse(await readFile(join(w.home, '.claude.json'), 'utf8'))).toEqual(JSON.parse(before));
    // Trust from your own setup is read each time, not copied, so revoking it there still counts for new hats.
    expect(JSON.parse(await readFile(join(w.state, ...CLAUDE_HOME, '.claude.json'), 'utf8')).projects).toEqual({ '/work/hats-only': { hasTrustDialogAccepted: true } });
  });

  it('refuses a word it does not know, and --isolated with --home', async () => {
    expect(() => parseHome('share', '/repo', '/me')).toThrow('not "share"');
    expect(parseHome('./x', '/repo', '/me')).toBe('/repo/x');
    expect(parseHome('~/x', '/repo', '/me')).toBe('/me/x');
    const w = await world();
    expect(await w.run('code-reviewer', ['--home', 'share'])).toBe(1);
    expect(await w.run('code-reviewer', ['--home', ''])).toBe(1);
    expect(await w.run('code-reviewer', ['--home', 'shared', '--isolated'])).toBe(1);
    expect(w.seen).toEqual([]);
  });

  it("won't move a hat's sessions to another home while Claude is open in it", async () => {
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
      await trust('/work/secret')(root);
    });
    const { id, home: isolatedHome } = await w.latest();
    expect(await ownFiles(w.home)).toEqual(before);

    // A normal launch in between neither sees nor loses it.
    await w.run('code-reviewer', [], [], async (root) => expect(await readdir(join(root, 'projects'))).toEqual([]));
    let found: string[] = [];
    expect(await w.hats(['resume', id], [], async (root) => void (found = await readdir(join(root, 'projects'))))).toBe(0);
    expect(found).toEqual(['alone.jsonl']);
    expect((await w.latest()).isolated).toBe(true);
    // Named by id in another hat, it is still isolated; and its grant went to no other hat.
    await w.run('pm', [], ['--resume', id], trust('/work/secret-too'));
    expect(await w.latest()).toMatchObject({ isolated: true, home: isolatedHome });
    expect(w.logs.join('\n')).not.toContain('trusted');
    await w.run('code-reviewer', ['--home', 'shared']);
    expect(await readFile(join(w.state, ...CLAUDE_HOME, '.claude.json'), 'utf8').catch(() => '')).not.toContain('secret');
    expect(await ownFiles(w.home)).toEqual(before);
    expect((await lstat(join(isolatedHome as string, 'claude-code', 'projects'))).isDirectory()).toBe(true);
  });
});
