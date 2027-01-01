/**
 * Launcher end to end with a fake host: a copy of the fixture repo, a temp HOME standing in for
 * the person's real home, and a spawn seam that plays the host. Never touches a real home.
 */
import { appendFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyFixtureRepo, FIXTURE_CATALOG } from '../../test/helpers.ts';
import { readTrust } from '../sync/codex-trust.ts';
import { launcherMain } from './cli.ts';
import { EXIT_HISTORY_AT_RISK, KEEP_ALL_DAYS } from './retention.ts';
import { EXIT_NO_BUILD, MissingBuildError, prepareLaunch, runHat, type SpawnHost } from './run.ts';
import { listSessions } from './state.ts';

interface World {
  repo: string;
  out: string;
  home: string;
  work: string;
  env: Record<string, string>;
  logs: string[];
}

async function world(): Promise<World> {
  const base = await mkdtemp(join(tmpdir(), 'hats-run-'));
  const repo = await copyFixtureRepo();
  const home = join(base, 'home');
  const work = join(base, 'work', 'app');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(work, { recursive: true });
  return {
    repo,
    out: join(base, 'out'),
    home,
    work: await realpath(work),
    env: { HOME: home, PATH: process.env.PATH ?? '' },
    logs: [],
  };
}

function options(w: World, extra: Record<string, unknown> = {}) {
  return {
    repoDir: w.repo,
    out: w.out,
    catalog: FIXTURE_CATALOG,
    contributors: [],
    env: w.env,
    cwd: w.work,
    log: (line: string) => w.logs.push(line),
    ...extra,
  };
}

describe('hats run --host claude', () => {
  it('with --home shared: builds a stale hat, links bookkeeping and login, syncs trust both ways and records the session', async () => {
    const w = await world();
    await writeFile(
      join(w.home, '.claude.json'),
      JSON.stringify({
        oauthAccount: { emailAddress: 'real@example.com' },
        mcpServers: { secret: { command: 'secret' } },
        hasCompletedOnboarding: true,
        projects: { [w.work]: { hasTrustDialogAccepted: true, mcpServers: { local: {} } } },
      }),
    );
    w.env.CODEX_HOME = join(w.home, '.codex');

    let seen: { command: string; args: readonly string[]; env: Record<string, string> } | undefined;
    const spawnHost: SpawnHost = async (command, args, { env }) => {
      seen = { command, args, env };
      const root = env.CLAUDE_CONFIG_DIR as string;
      // The host signs in (writes through the link) and trusts a new folder.
      await writeFile(join(root, '.credentials.json'), '{"claudeAiOauth":"token"}');
      const config = JSON.parse(await readFile(join(root, '.claude.json'), 'utf8'));
      config.oauthAccount = { emailAddress: 'hat@example.com' };
      config.projects['/work/other'] = { hasTrustDialogAccepted: true, allowedTools: ['Bash'] };
      await writeFile(join(root, '.claude.json'), JSON.stringify(config));
      // It writes history with temp file + rename, which replaces the link.
      await writeFile(join(root, 'history.jsonl.tmp'), '{"display":"hi"}\n');
      await rename(join(root, 'history.jsonl.tmp'), join(root, 'history.jsonl'));
      await appendFile(join(root, 'projects', 'transcript.jsonl'), '{}\n');
      return 0;
    };

    const code = await runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', home: 'shared', args: ['--verbose'], spawnHost });
    expect(code).toBe(0);
    expect(w.logs.some((l) => l.includes("isn't built in"))).toBe(true);

    const root = await realpath(join(w.out, 'code-reviewer', '.claude'));
    expect(seen?.command).toBe('claude');
    expect(seen?.env.CLAUDE_CONFIG_DIR).toBe(root);
    expect(seen?.env.CODEX_HOME).toBeUndefined();
    expect(seen?.env.AGENT_HATS_HAT).toBe('code-reviewer');
    expect(seen?.env.AGENT_HATS_REAL_CLAUDE_DIR).toBe(join(w.home, '.claude'));
    const sessionIdAt = seen?.args.indexOf('--session-id') ?? -1;
    expect(sessionIdAt).toBeGreaterThanOrEqual(0);
    expect(seen?.args.at(-1)).toBe('--verbose');
    expect(seen?.args.join(' ')).toContain('--model claude-opus-5-5 --effort high');

    // Bookkeeping lives in the real home.
    expect(await readlink(join(root, 'projects'))).toBe(join(w.home, '.claude', 'projects'));
    expect(await readFile(join(w.home, '.claude', 'projects', 'transcript.jsonl'), 'utf8')).toBe('{}\n');
    expect((await lstat(join(root, 'history.jsonl'))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(w.home, '.claude', 'history.jsonl'), 'utf8')).toBe('{"display":"hi"}\n');

    // Login lives in the state dir, outside the compiled cache.
    const loginDir = join(w.home, '.local', 'state', 'agent-hats', 'login', 'code-reviewer', 'claude-code');
    expect(await readFile(join(loginDir, '.credentials.json'), 'utf8')).toContain('token');
    const hatJson = JSON.parse(await readFile(join(loginDir, '.claude.json'), 'utf8'));
    expect(hatJson.mcpServers).toBeUndefined();
    expect(hatJson.hasCompletedOnboarding).toBe(true);
    expect(hatJson.projects[w.work]).toEqual({ hasTrustDialogAccepted: true });

    // Trust went back; nothing else did.
    const real = JSON.parse(await readFile(join(w.home, '.claude.json'), 'utf8'));
    expect(real.oauthAccount).toEqual({ emailAddress: 'real@example.com' });
    expect(real.projects['/work/other']).toEqual({ hasTrustDialogAccepted: true });
    expect(w.logs.some((l) => l.includes('/work/other'))).toBe(true);

    const [record] = await listSessions(join(w.home, '.local', 'state', 'agent-hats'));
    expect(record?.hat).toBe('code-reviewer');
    expect(record?.hostSessionId).toBe(record?.id);
    expect(record?.hostSessionId).toBe(seen?.args[sessionIdAt + 1]);
    expect(record?.exitCode).toBe(0);
  });

  it('rebuilds instead of starting without the settings when their file is missing', async () => {
    const w = await world();
    const launch = () => runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', spawnHost: async () => 0 });
    const settings = join(w.out, 'code-reviewer/.claude/settings.json');
    await launch();
    const built = JSON.parse(await readFile(settings, 'utf8'));
    await writeFile(settings, '{}');
    await launch();
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual(built);
    await rm(join(w.out, 'code-reviewer/.claude'), { recursive: true });
    await expect(runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', rebuild: 'never', spawnHost: async () => 0 })).rejects.toThrow(/settings file is missing.*without --no-rebuild/);
    await launch();
    await launch();
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual(built);
    expect(w.logs.join('\n')).toContain('a settings file is missing from the build');
    // Nor on the earlier build that stands in for a hat that can't be read.
    await rm(settings);
    await writeFile(join(w.repo, 'layers/code-reviewer/layer.json'), '{"name":"code-reviewer","hat":true,"oops":1}');
    await expect(launch()).rejects.toThrow('next launch that can build the hat');
  });

  it('does not start on a reset file it cannot write again, so its own period never makes that look whole', async () => {
    const w = await world();
    const run = (rebuild: 'auto' | 'never') => runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', rebuild, spawnHost: async () => 0 });
    const settings = join(w.out, 'code-reviewer/.claude/settings.json');
    await run('auto');
    const built = JSON.parse(await readFile(settings, 'utf8'));
    for (const left of [{}, { model: built.model }]) {
      await writeFile(settings, JSON.stringify(left));
      await expect(run('never')).rejects.toThrow(/was reset/);
      expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual(left);
      await run('auto');
      expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual(built);
    }
    // One the person changed by hand starts.
    await writeFile(settings, JSON.stringify({ ...built, language: 'fr' }));
    await run('never');
  });

  it('drops what was kept from a build and then taken out of the hat elsewhere', async () => {
    const w = await world();
    const launch = () => runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', spawnHost: async () => 0 });
    const settings = join(w.out, 'code-reviewer/.claude/settings.json');
    await launch();
    const json = JSON.parse(await readFile(settings, 'utf8'));
    await runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', spawnHost: async () => {
      await writeFile(settings, JSON.stringify({ ...json, permissions: { ...json.permissions, allow: [...(json.permissions?.allow ?? []), 'Bash(danger:*)'] } }));
      return 0;
    } });
    await rm(join(w.repo, 'layers/code-reviewer/settings.claude-code.local.json')); // As a session in another copy does.
    await launch();
    expect(await readFile(settings, 'utf8')).not.toContain('danger');
    const before = w.logs.length;
    await launch();
    expect(w.logs.slice(before).join('\n')).not.toContain('rebuilding');
  });

  it('keeps the login across a rebuild', async () => {
    const w = await world();
    const play: SpawnHost = async (_c, _a, { env }) => {
      await writeFile(join(env.CLAUDE_CONFIG_DIR as string, '.credentials.json'), 'signed-in');
      return 0;
    };
    await runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', spawnHost: play });
    await appendFile(join(w.repo, 'layers', 'code-reviewer', 'instructions.md'), '\nChanged.\n');

    let credentials = '';
    const check: SpawnHost = async (_c, _a, { env }) => {
      credentials = await readFile(join(env.CLAUDE_CONFIG_DIR as string, '.credentials.json'), 'utf8');
      return 0;
    };
    w.logs.length = 0;
    await runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', spawnHost: check });
    expect(w.logs.some((l) => l.includes('rebuilding'))).toBe(true);
    expect(credentials).toBe('signed-in');
  });

  it("reports what the session changed in the hat's .claude.json, without values, and copies none of it back", async () => {
    const w = await world();
    const realText = JSON.stringify({ projects: { [w.work]: { hasTrustDialogAccepted: true } } });
    await writeFile(join(w.home, '.claude.json'), realText);
    const play: SpawnHost = async (_c, _a, { env }) => {
      const file = join(env.CLAUDE_CONFIG_DIR as string, '.claude.json');
      const config = JSON.parse(await readFile(file, 'utf8'));
      config.numStartups = 1;
      config.mcpServers = { gh: { command: 'npx', env: { TOKEN: 'hunter2' } } };
      await writeFile(file, JSON.stringify(config));
      return 0;
    };
    const run = { ...options(w), hat: 'code-reviewer', host: 'claude-code' as const, spawnHost: play };
    await runHat(run);
    const at = w.logs.findIndex((l) => l.includes("changed in this hat's .claude.json"));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(w.logs.slice(at + 1)).toEqual(['hats:   configuration: MCP server "gh" added for all folders']);
    expect(w.logs.join('\n')).not.toContain('hunter2');
    expect(await readFile(join(w.home, '.claude.json'), 'utf8')).toBe(realText);

    // The next session leaves the same server in place: nothing to report.
    w.logs.length = 0;
    await runHat(run);
    expect(w.logs.filter((l) => l.includes('.claude.json'))).toEqual([]);

    // Works without the trust sync, and can be turned off.
    const remove: SpawnHost = async (_c, _a, { env }) => {
      await writeFile(join(env.CLAUDE_CONFIG_DIR as string, '.claude.json'), '{}');
      return 0;
    };
    await runHat({ ...run, spawnHost: play, reportChanges: false });
    w.logs.length = 0;
    await runHat({ ...run, spawnHost: remove, bookkeeping: 'none', syncTrust: false });
    expect(w.logs.some((l) => l.includes('MCP server "gh" removed'))).toBe(true);
  });

  it("keeps the host's exit code and error when the .claude.json report can't be made", async () => {
    const w = await world();
    const note = (l: string) => l.includes("couldn't tell what the session changed");
    const write = (text: string, then: () => number): SpawnHost => async (_c, _a, { env }) => {
      await writeFile(join(env.CLAUDE_CONFIG_DIR as string, '.claude.json'), text);
      return then();
    };
    const run = { ...options(w), hat: 'code-reviewer', host: 'claude-code' as const, bookkeeping: 'none' as const, syncTrust: false };
    const deep = `{"x":${'['.repeat(20000)}${']'.repeat(20000)}}`; // parses, but overflows the comparison
    const fail = () => {
      throw new Error('host failure');
    };
    expect(await runHat({ ...run, spawnHost: write(deep, () => 7) })).toBe(7);
    expect(w.logs.filter(note)).toHaveLength(1);
    await writeFile(join(w.home, '.local', 'state', 'agent-hats', 'login', 'code-reviewer', 'claude-code', '.claude.json'), '{}');
    await expect(runHat({ ...run, spawnHost: write(deep, fail) })).rejects.toThrow('host failure');

    await writeFile(join(w.home, '.local', 'state', 'agent-hats', 'login', 'code-reviewer', 'claude-code', '.claude.json'), '{}');
    w.logs.length = 0;
    expect(await runHat({ ...run, spawnHost: write('{"primaryApiKey": hunter2}', () => 5) })).toBe(5);
    expect(w.logs.filter(note)).toHaveLength(1);
    // The next launch starts from the broken file: a note again, and still no content.
    expect(await runHat({ ...run, spawnHost: async () => 0 })).toBe(0);
    expect(w.logs.filter(note)).toHaveLength(2);
    expect(w.logs.join('\n')).not.toContain('hunter2');
  });

  it('keeps the exit code when your own config is the corrupted one, and leaves that file alone', async () => {
    const w = await world();
    const real = join(w.home, '.claude.json');
    const play: SpawnHost = async (_c, _a, { env }) => {
      await writeFile(join(env.CLAUDE_CONFIG_DIR as string, '.claude.json'), JSON.stringify({ projects: { '/x': { hasTrustDialogAccepted: true } } }));
      await writeFile(real, '{"primaryApiKey": hunter2}');
      return 5;
    };
    expect(await runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', spawnHost: play })).toBe(5);
    expect(await readFile(real, 'utf8')).toBe('{"primaryApiKey": hunter2}');
    expect(w.logs.join('\n')).not.toContain('hunter2');
  });

  it.each([
    { host: 'claude-code' as const, rootVar: 'CLAUDE_CONFIG_DIR', name: '.claude.json', broken: '{"primaryApiKey": hunter2}' },
    { host: 'codex' as const, rootVar: 'CODEX_HOME', name: 'config.toml', broken: 'token = hunter2\n' },
  ])("keeps the exit code, the host's error and the session record when $name is corrupted ($host)", async ({ host, rootVar, name, broken }) => {
    const corrupt = (then: () => number): SpawnHost => async (_c, _a, { env }) => {
      await writeFile(join(env[rootVar] as string, name), broken);
      return then();
    };
    const w = await world();
    expect(await runHat({ ...options(w), hat: 'code-reviewer', host, spawnHost: corrupt(() => 5) })).toBe(5);
    expect(w.logs.filter((l) => l.includes("couldn't write trust granted in the session back"))).toHaveLength(1);
    expect(w.logs.join('\n')).not.toContain('hunter2');
    const [record] = await listSessions(join(w.home, '.local', 'state', 'agent-hats'));
    expect(record?.exitCode).toBe(5);

    const other = await world();
    const fail = corrupt(() => {
      throw new Error('host failure');
    });
    await expect(runHat({ ...options(other), hat: 'code-reviewer', host, spawnHost: fail })).rejects.toThrow('host failure');
  });

  it("doesn't add --session-id when the person's args already pick a session", async () => {
    const w = await world();
    const prepared = await prepareLaunch({ ...options(w), hat: 'code-reviewer', host: 'claude-code', args: ['--continue'] });
    expect(prepared.args).not.toContain('--session-id');
    expect(prepared.record.hostSessionIdSource).toBe('unknown');
  });

  it('explains a missing host build and exits 3', async () => {
    const w = await world();
    await expect(prepareLaunch({ ...options(w), hat: 'security-reviewer', host: 'claude-code' })).rejects.toThrow(MissingBuildError);
    const logs: string[] = [];
    const code = await launcherMain(
      ['run', 'security-reviewer', '--host', 'claude', '--repo', w.repo, '--out', w.out, '--catalog', FIXTURE_CATALOG],
      { env: w.env, cwd: w.work, contributors: [], log: (l) => logs.push(l) },
    );
    expect(code).toBe(EXIT_NO_BUILD);
    expect(logs.join('\n')).toMatch(/has no Claude Code build: claude-code offers none of the hat's band .*\(no-acceptable-model\)\. It is built for Codex\./);
  });

  it("never lets the hat's own transcript period reach the host, also after a rebuild", async () => {
    const w = await world();
    await writeFile(join(w.home, '.claude', 'settings.json'), '{"cleanupPeriodDays":3650}');
    const seen: unknown[] = [];
    const spawnHost: SpawnHost = async (_command, _args, { env }) => {
      seen.push(JSON.parse(await readFile(join(env.CLAUDE_CONFIG_DIR as string, 'settings.json'), 'utf8')).cleanupPeriodDays);
      return 0;
    };
    const launch = () => runHat({ ...options(w), hat: 'code-reviewer', host: 'claude-code', spawnHost });
    await launch();
    await writeFile(join(w.repo, 'layers', 'code-reviewer', 'instructions.md'), 'Changed.\n');
    await launch();
    expect(w.logs.filter((l) => l.includes('building'))).toHaveLength(2);
    expect(seen).toEqual([KEEP_ALL_DAYS, KEEP_ALL_DAYS]);
  });

  it("stops with its own exit code, starting nothing, when --settings would hide the launcher's period", async () => {
    const w = await world();
    let started = false;
    const spawnHost: SpawnHost = async () => {
      started = true;
      return 0;
    };
    const argv = ['run', 'code-reviewer', '--host', 'claude', '--repo', w.repo, '--out', w.out, '--catalog', FIXTURE_CATALOG];
    const seams = { env: w.env, cwd: w.work, contributors: [], log: (l: string) => w.logs.push(l), spawnHost };
    expect(await launcherMain([...argv, '--', '--settings', '{"theme":"dark"}'], seams)).toBe(EXIT_HISTORY_AT_RISK);
    expect(started).toBe(false);
    expect(w.logs.join('\n')).toContain('"cleanupPeriodDays": 36500');
    expect(await launcherMain([...argv, '--', '--settings', `{"cleanupPeriodDays":${KEEP_ALL_DAYS}}`], seams)).toBe(0);
    expect(started).toBe(true);
  });

  it("passes a period that outranks project settings to every conversation, and to no subcommand", async () => {
    const w = await world();
    await writeFile(join(w.home, '.claude', 'settings.json'), '{"cleanupPeriodDays":90}');
    let args: readonly string[] = [];
    const spawnHost: SpawnHost = async (_command, given) => {
      args = given;
      return 0;
    };
    const seams = { env: w.env, cwd: w.work, contributors: [], log: (l: string) => w.logs.push(l), spawnHost };
    const run = ['run', 'code-reviewer', '--host', 'claude', '--repo', w.repo, '--out', w.out, '--catalog', FIXTURE_CATALOG];
    const period = async (argv: string[]) => {
      expect(await launcherMain(argv, seams)).toBe(0);
      const at = args.indexOf('--settings');
      return at === -1 ? undefined : JSON.parse(args[at + 1] as string).cleanupPeriodDays;
    };
    expect(await period(run)).toBe(KEEP_ALL_DAYS);
    expect(await period([...run, '--home', 'shared', '--allow-history-cleanup'])).toBe(90);
    // The layers' own home keeps its own period, whatever the normal one is.
    await writeFile(join(w.home, '.local', 'state', 'agent-hats', 'home', 'claude-code', 'settings.json'), '{"cleanupPeriodDays":45}');
    expect(await period([...run, '--allow-history-cleanup'])).toBe(45);
    expect(await period([...run, '--', 'stop', '-p'])).toBe(KEEP_ALL_DAYS); // a prompt, despite the word
    // On resume Claude takes a subcommand's name as the next prompt.
    expect(await period(['resume', '--catalog', FIXTURE_CATALOG, '--', 'doctor'])).toBe(KEEP_ALL_DAYS);
    expect(await period([...run, '--', 'mcp', 'list'])).toBeUndefined();
    // A repo's effort variable takes a --settings of ours too. Claude reads only the last one.
    await mkdir(join(w.work, '.claude'), { recursive: true });
    await writeFile(join(w.work, '.claude/settings.json'), '{"env":{"CLAUDE_CODE_EFFORT_LEVEL":"low"}}');
    expect(await period(run)).toBe(KEEP_ALL_DAYS);
    expect(JSON.parse(args[args.lastIndexOf('--settings') + 1]!)).toEqual({ cleanupPeriodDays: KEEP_ALL_DAYS, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' } });
    // A settings file of the person's can hold secrets, so its content stays off the command line.
    const mine = { cleanupPeriodDays: KEEP_ALL_DAYS, env: { TOKEN: 'sk-mine' } };
    await writeFile(join(w.work, 'mine.json'), JSON.stringify(mine));
    let file = '';
    const reading: SpawnHost = async (_command, given) => {
      expect(given.join(' ')).not.toContain('sk-mine');
      file = given[given.lastIndexOf('--settings') + 1]!;
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...mine, env: { ...mine.env, CLAUDE_CODE_EFFORT_LEVEL: 'high' } });
      expect((await stat(file)).mode & 0o077).toBe(0);
      return 0;
    };
    expect(await launcherMain([...run, '--', '--settings', 'mine.json'], { ...seams, spawnHost: reading })).toBe(0);
    await expect(stat(file)).rejects.toThrow('ENOENT');
    // This -p is npx's. The extra period does no harm, but a session id would name a session that never starts.
    await period([...run, '--', 'mcp', 'add', 'web', 'npx', '-p', 'pkg']);
    expect(args).not.toContain('--session-id');
  });

});

describe('hats run --host codex', () => {
  it('with --home shared: points SQLite state at the real home, carries trust in and out, and finds the session id', async () => {
    const w = await world();
    await writeFile(join(w.home, '.codex', 'config.toml'), `# mine\n[projects."${w.work}"]\ntrust_level = "trusted"\n`);
    let seen: { args: readonly string[]; env: Record<string, string> } | undefined;
    const sessionId = '01900000-0000-7000-8000-000000000001';
    const spawnHost: SpawnHost = async (_c, args, { env }) => {
      seen = { args, env };
      const root = env.CODEX_HOME as string;
      const config = await readFile(join(root, 'config.toml'), 'utf8');
      expect(readTrust(config).get(w.work)).toBe('trusted');
      await writeFile(join(root, 'config.toml'), `${config}\n[projects."/work/codex-new"]\ntrust_level = "trusted"\n`);
      const now = new Date();
      const day = join(root, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
      await mkdir(day, { recursive: true });
      const meta = { timestamp: now.toISOString(), type: 'session_meta', payload: { id: sessionId, timestamp: now.toISOString(), cwd: w.work } };
      await writeFile(join(day, `rollout-x-${sessionId}.jsonl`), `${JSON.stringify(meta)}\n`);
      return 0;
    };
    await runHat({ ...options(w), hat: 'code-reviewer', host: 'codex', home: 'shared', codexBypassHookTrust: true, spawnHost });

    const root = await realpath(join(w.out, 'code-reviewer', '.codex'));
    expect(seen?.env.CODEX_HOME).toBe(root);
    expect(seen?.env.CODEX_SQLITE_HOME).toBe(join(w.home, '.codex'));
    expect(seen?.args).toContain('--dangerously-bypass-hook-trust');
    expect(await readlink(join(root, 'sessions'))).toBe(join(w.home, '.codex', 'sessions'));
    expect(await readlink(join(root, 'auth.json'))).toBe(
      join(w.home, '.local', 'state', 'agent-hats', 'login', 'code-reviewer', 'codex', 'auth.json'),
    );

    const real = await readFile(join(w.home, '.codex', 'config.toml'), 'utf8');
    expect(real.startsWith('# mine\n')).toBe(true);
    expect(readTrust(real).get('/work/codex-new')).toBe('trusted');

    const [record] = await listSessions(join(w.home, '.local', 'state', 'agent-hats'));
    expect(record?.hostSessionId).toBe(sessionId);
    expect(record?.hostSessionIdSource).toBe('discovered');

    // hats resume picks it up for this folder and passes `resume <id>`.
    let resumeArgs: readonly string[] = [];
    const code = await launcherMain(['resume', '--catalog', FIXTURE_CATALOG], {
      env: w.env,
      cwd: w.work,
      contributors: [],
      log: (l) => w.logs.push(l),
      spawnHost: async (_c, args) => {
        resumeArgs = args;
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(resumeArgs.slice(-2)).toEqual(['resume', sessionId]);
    expect(resumeArgs).not.toContain('--dangerously-bypass-hook-trust');
  });

  it('links the real auth.json with --login link-real', async () => {
    const w = await world();
    const prepared = await prepareLaunch({ ...options(w), hat: 'code-reviewer', host: 'codex', login: 'link-real' });
    expect(await readlink(join(prepared.root, 'auth.json'))).toBe(join(w.home, '.codex', 'auth.json'));
  });

  it('refuses the bypass flag for Claude and an unknown login strategy', async () => {
    const w = await world();
    await expect(prepareLaunch({ ...options(w), hat: 'code-reviewer', host: 'claude-code', codexBypassHookTrust: true })).rejects.toThrow(/codex only/);
    await expect(prepareLaunch({ ...options(w), hat: 'code-reviewer', host: 'claude-code', login: 'shared-store' })).rejects.toThrow(/doesn't apply/);
  });
});

describe('nested launches', () => {
  it("inside a hat session, uses the real homes the launcher recorded, not the hat's", async () => {
    const w = await world();
    const first = await prepareLaunch({ ...options(w), hat: 'code-reviewer', host: 'claude-code' });
    const nestedEnv = { ...first.env };
    const second = await prepareLaunch({ ...options(w), env: nestedEnv, hat: 'code-reviewer', host: 'codex' });
    expect(second.real.claudeDir).toBe(join(w.home, '.claude'));
    expect(second.real.codexHome).toBe(join(w.home, '.codex'));
    expect(second.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });
});

describe('Claude subcommands', () => {
  it("doesn't assign a session id to `claude auth status`, but does to a prompt", async () => {
    const w = await world();
    const sub = await prepareLaunch({ ...options(w), hat: 'code-reviewer', host: 'claude-code', args: ['auth', 'status'] });
    expect(sub.args).not.toContain('--session-id');
    const prompt = await prepareLaunch({ ...options(w), hat: 'code-reviewer', host: 'claude-code', args: ['fix the bug'] });
    expect(prompt.args).toContain('--session-id');
  });
});
