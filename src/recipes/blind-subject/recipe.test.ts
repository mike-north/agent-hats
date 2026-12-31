/**
 * The blind-subject recipe with a fake host, in temp homes only: a temp "real" home full of
 * things a subject must not see, and a spawn seam that plays the host and looks around.
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContentContributor } from '../../content/index.ts';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { copyFixtureRepo, FIXTURE_CATALOG } from '../../../test/helpers.ts';
import { readTrust } from '../../sync/codex-trust.ts';
import type { SpawnHost } from '../../launcher/run.ts';
import { blindMain } from './cli.ts';
import { blindEnv, codexConfigMemoryOff, runBlindSubject } from './recipe.ts';
import { acquireSlot } from './slots.ts';

interface World {
  base: string;
  repo: string;
  out: string;
  home: string;
  work: string;
  blindDir: string;
  env: Record<string, string>;
  logs: string[];
  realClaudeJson: string;
}

async function world(): Promise<World> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'hats-blind-')));
  const repo = await copyFixtureRepo();
  const home = join(base, 'home');
  const work = join(base, 'study', 'workspace');
  await mkdir(join(home, '.claude', 'projects', 'old'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(work, { recursive: true });
  const realClaudeJson = JSON.stringify({
    oauthAccount: { emailAddress: 'user@example.com' },
    mcpServers: { secret: { command: 'secret' } },
    projects: { [work]: { hasTrustDialogAccepted: true } },
  });
  await writeFile(join(home, '.claude.json'), realClaudeJson);
  await writeFile(join(home, '.claude', 'projects', 'old', 'memory.md'), 'the answer is in src/secret.ts');
  await writeFile(join(home, '.claude', '.credentials.json'), '{"real":"token"}');
  await writeFile(join(home, '.gitconfig'), '[user]\nname = Example User\n');
  await writeFile(join(home, '.codex', 'config.toml'), '[projects."/x"]\ntrust_level = "trusted"\n');
  return {
    base,
    repo,
    out: join(base, 'out'),
    home,
    work: await realpath(work),
    blindDir: join(base, 'state', 'agent-hats', 'blind'),
    env: { HOME: home, PATH: process.env.PATH ?? '', GITHUB_TOKEN: 'ghp_secret', ANTHROPIC_API_KEY: 'sk-test', LC_ALL: 'C.UTF-8' },
    logs: [],
    realClaudeJson,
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
    blindDir: w.blindDir,
    log: (line: string) => w.logs.push(line),
    ...extra,
  };
}

async function listAll(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, prefix: string) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(current, entry.name), rel);
      else out.push(rel);
    }
  }
  await walk(dir, '');
  return out.sort();
}

describe('hats blind --host claude', () => {
  it('starts with an empty home, a fresh root, memory off and nothing from the real home', async () => {
    const w = await world();
    let seen: { env: Record<string, string>; rootFiles: string[]; homeFiles: string[]; claudeJson: any; settings: any; projectsIsLink: boolean } | undefined;
    const spawnHost: SpawnHost = async (_command, _args, { env }) => {
      const root = env.CLAUDE_CONFIG_DIR as string;
      seen = {
        env,
        rootFiles: await listAll(root),
        homeFiles: await listAll(env.HOME as string),
        claudeJson: JSON.parse((await readFile(join(root, '.claude.json'), 'utf8').catch(() => '')) || '{}'),
        settings: JSON.parse(await readFile(join(root, 'settings.json'), 'utf8')),
        projectsIsLink: !!(await lstat(join(root, 'projects')).catch(() => undefined))?.isSymbolicLink(),
      };
      // The subject signs in, works, and leaves a transcript and an auto-memory note behind.
      await writeFile(join(root, '.credentials.json'), '{"seat":"token"}');
      const cj = { ...seen.claudeJson, oauthAccount: { emailAddress: 'subject@example.com' }, projects: { [w.work]: { lastCost: 1, exampleFiles: ['a.ts'] } } };
      await writeFile(join(root, '.claude.json'), JSON.stringify(cj));
      await mkdir(join(root, 'projects', 'ws', 'memory'), { recursive: true });
      await writeFile(join(root, 'projects', 'ws', 'session.jsonl'), '{"said":"the docs were confusing"}\n');
      await writeFile(join(root, 'projects', 'ws', 'memory', 'MEMORY.md'), 'install needs node 22');
      await writeFile(join(env.HOME as string, 'notes.txt'), 'subject scratch');
      return 0;
    };

    const result = await runBlindSubject({ ...options(w), profile: 'code-reviewer', host: 'claude-code', spawnHost });
    expect(result.exitCode).toBe(0);
    expect(result.slot).toBe(1);
    if (!seen) throw new Error('host never started');

    // Env: allowlist only, an empty HOME, memory switches.
    expect(seen.env.HOME).toBe(join(w.blindDir, 'code-reviewer', 'slot-1', 'home'));
    expect(seen.env.GITHUB_TOKEN).toBeUndefined();
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen.env.LC_ALL).toBe('C.UTF-8');
    expect(seen.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(seen.env.AGENT_HATS_REAL_CLAUDE_DIR).toBe(join(seen.env.HOME as string, '.claude'));
    expect(seen.homeFiles).toEqual([]);

    // Root: the compiled files, memory off, no bookkeeping links, a .claude.json without the real one's keys.
    expect(seen.rootFiles).toContain('CLAUDE.md');
    expect(seen.rootFiles.some((f) => f.startsWith('projects'))).toBe(false);
    expect(seen.projectsIsLink).toBe(false);
    expect(seen.settings.autoMemoryEnabled).toBe(false);
    expect(seen.settings.autoDreamEnabled).toBe(false);
    expect(seen.claudeJson.mcpServers).toBeUndefined();
    expect(seen.claudeJson.projects).toBeUndefined();
    expect(seen.claudeJson.oauthAccount).toBeUndefined();

    // After: the run is archived for the investigator, the real home is untouched.
    expect(result.runDir).toBeDefined();
    const runDir = result.runDir as string;
    expect(await readFile(join(runDir, 'root', 'projects', 'ws', 'session.jsonl'), 'utf8')).toContain('confusing');
    expect(await readFile(join(runDir, 'home', 'notes.txt'), 'utf8')).toBe('subject scratch');
    expect(JSON.parse(await readFile(join(runDir, 'session.json'), 'utf8')).profile).toBe('code-reviewer');
    expect((await readdir(join(runDir, 'root'))).includes('.credentials.json')).toBe(false); // login links dropped
    expect(await readFile(join(w.home, '.claude.json'), 'utf8')).toBe(w.realClaudeJson);
    expect(await readFile(join(w.home, '.claude', '.credentials.json'), 'utf8')).toBe('{"real":"token"}');

    // Second subject in the same seat: still signed in, but no trace of the first one.
    let second: { rootFiles: string[]; claudeJson: any; credentials: string; homeFiles: string[] } | undefined;
    const spawnAgain: SpawnHost = async (_command, _args, { env }) => {
      const root = env.CLAUDE_CONFIG_DIR as string;
      second = {
        rootFiles: await listAll(root),
        claudeJson: JSON.parse(await readFile(join(root, '.claude.json'), 'utf8')),
        credentials: await readFile(join(root, '.credentials.json'), 'utf8'),
        homeFiles: await listAll(env.HOME as string),
      };
      return 0;
    };
    const again = await runBlindSubject({ ...options(w), profile: 'code-reviewer', host: 'claude-code', spawnHost: spawnAgain });
    expect(again.slot).toBe(1);
    if (!second) throw new Error('host never started');
    expect(second.credentials).toBe('{"seat":"token"}');
    expect(second.claudeJson.oauthAccount).toEqual({ emailAddress: 'subject@example.com' });
    expect(second.claudeJson.projects).toBeUndefined();
    expect(second.rootFiles.some((f) => f.startsWith('projects'))).toBe(false);
    expect(second.homeFiles).toEqual([]);
    expect(again.runDir).not.toBe(result.runDir);
  });

  it('picks the next free seat when one is taken, and passes named env vars only', async () => {
    const w = await world();
    const held = await acquireSlot({ dir: join(w.blindDir, 'code-reviewer'), max: 4 });
    expect(held.slot).toBe(1);
    let env: Record<string, string> | undefined;
    const result = await runBlindSubject({
      ...options(w),
      profile: 'code-reviewer',
      host: 'claude-code',
      passEnv: ['ANTHROPIC_API_KEY'],
      spawnHost: async (_c, _a, o) => {
        env = o.env;
        return 0;
      },
    });
    await held.release();
    expect(result.slot).toBe(2);
    expect(env?.ANTHROPIC_API_KEY).toBe('sk-test');
    expect(env?.GITHUB_TOKEN).toBeUndefined();
  });

  it('ignores a need for Remote Control, so a key passed by name still works', async () => {
    const w = await world();
    const file = join(w.repo, 'profiles', 'code-reviewer', 'profile.json');
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), remoteControl: true }));
    let key: string | undefined;
    const spawnHost: SpawnHost = async (_command, _args, { env }) => {
      key = env.ANTHROPIC_API_KEY;
      return 0;
    };
    await runBlindSubject(options(w, { profile: 'code-reviewer', host: 'claude-code', passEnv: ['ANTHROPIC_API_KEY'], spawnHost }) as never);
    expect(key).toBe('sk-test');
    expect(w.logs.join('\n')).not.toContain('Remote Control');
  });

  it('takes over a seat whose holder is gone', async () => {
    const w = await world();
    const seatDir = join(w.blindDir, 'code-reviewer', 'slot-1');
    await mkdir(seatDir, { recursive: true });
    await writeFile(join(seatDir, 'lock'), JSON.stringify({ pid: 2 ** 22 + 17, startedAt: 'long ago' }));
    const result = await runBlindSubject({ ...options(w), profile: 'code-reviewer', host: 'claude-code', spawnHost: async () => 0 });
    expect(result.slot).toBe(1);
  });

  it('refuses link-real, which would share the real login', async () => {
    const w = await world();
    await expect(runBlindSubject({ ...options(w), profile: 'code-reviewer', host: 'claude-code', login: 'link-real', spawnHost: async () => 0 })).rejects.toThrow(/never links your real login/);
  });

  it('trusts the workspace in the fresh root only with --trust-cwd', async () => {
    const w = await world();
    let claudeJson: any;
    await runBlindSubject({
      ...options(w),
      profile: 'code-reviewer',
      host: 'claude-code',
      trustCwd: true,
      spawnHost: async (_c, _a, { env }) => {
        claudeJson = JSON.parse(await readFile(join(env.CLAUDE_CONFIG_DIR as string, '.claude.json'), 'utf8'));
        return 0;
      },
    });
    expect(claudeJson.projects).toEqual({ [w.work]: { hasTrustDialogAccepted: true } });
    expect(await readFile(join(w.home, '.claude.json'), 'utf8')).toBe(w.realClaudeJson);
  });
});

describe('hats blind --host codex', () => {
  it('turns Codex memories off, keeps SQLite state in the fresh root and links nothing', async () => {
    const w = await world();
    await mkdir(join(w.repo, 'profiles', 'security-reviewer', 'scripts'), { recursive: true });
    await writeFile(join(w.repo, 'profiles', 'security-reviewer', 'scripts', 's.mjs'), '');
    await writeFile(join(w.repo, 'profiles', 'security-reviewer', '.mcp.json'), '{"mcpServers":{"m":{"command":"node","args":["${HAT_ROOT}/scripts/s.mjs"]}}}');
    let seen: { env: Record<string, string>; config: any; text: string; rootFiles: string[] } | undefined;
    const result = await runBlindSubject({
      ...options(w, { contributors: [createContentContributor()] }),
      profile: 'security-reviewer',
      host: 'codex',
      trustCwd: true,
      spawnHost: async (_c, _a, { env }) => {
        const text = await readFile(join(env.CODEX_HOME as string, 'config.toml'), 'utf8');
        seen = { env, text, config: parse(text), rootFiles: await listAll(env.CODEX_HOME as string) };
        await mkdir(join(env.CODEX_HOME as string, 'sessions'), { recursive: true });
        await writeFile(join(env.CODEX_HOME as string, 'sessions', 'rollout.jsonl'), '{}\n');
        return 0;
      },
    });
    expect(result.exitCode).toBe(0);
    if (!seen) throw new Error('host never started');
    expect(seen.config.features).toMatchObject({ memories: false, external_agent_memory_import: false });
    expect(seen.config.memories).toEqual({ generate_memories: false, use_memories: false });
    expect(readTrust(seen.text).get(w.work)).toBe('trusted');
    expect(readTrust(seen.text).has('/x')).toBe(false); // no trust from the real config
    expect(seen.text).not.toContain(w.out); // a hat's server runs from the seat's copy
    expect(seen.rootFiles.some((f) => seen!.config.mcp_servers.m.args[0] === join(seen!.env.CODEX_HOME as string, f))).toBe(true);
    expect(seen.env.CODEX_SQLITE_HOME).toBeUndefined();
    expect(seen.rootFiles).toContain('AGENTS.md');
    expect(seen.rootFiles.some((f) => f.startsWith('sessions'))).toBe(false);
    expect(await readFile(join(result.runDir as string, 'root', 'sessions', 'rollout.jsonl'), 'utf8')).toBe('{}\n');
    expect(await readFile(join(w.home, '.codex', 'config.toml'), 'utf8')).toBe('[projects."/x"]\ntrust_level = "trusted"\n');
  });

  it('explains a missing host build the same way hats run does', async () => {
    const w = await world();
    const argv = ['blind', 'security-reviewer', '--host', 'claude', '--cwd', w.work, '--repo', w.repo, '--out', w.out, '--catalog', FIXTURE_CATALOG];
    const code = await blindMain(argv, { contributors: [], env: w.env, blindDir: w.blindDir, log: (l) => w.logs.push(l), spawnHost: async () => 0 });
    expect(code).toBe(3);
    expect(w.logs.some((l) => l.includes('has no Claude Code build'))).toBe(true);
  });
});

describe('pieces', () => {
  it('codexConfigMemoryOff keeps other tables and reports what it overrode', () => {
    const { text, overrode } = codexConfigMemoryOff('model = "m"\n\n[features]\nmemories = true\nfast_mode = true\n\n[projects."/a"]\ntrust_level = "trusted"\n');
    const config = parse(text) as any;
    expect(config.model).toBe('m');
    expect(config.features).toEqual({ memories: false, fast_mode: true, external_agent_memory_import: false });
    expect(config.projects['/a'].trust_level).toBe('trusted');
    expect(overrode).toEqual(['features.memories']);
  });

  it('names a corrupted config file without quoting it', async () => {
    const w = await world();
    const run = { ...options(w), profile: 'code-reviewer', spawnHost: async () => 0 };
    const cases = [
      { host: 'codex' as const, file: join('.codex', 'config.toml'), text: 'token = hunter2\n', says: /config\.toml is not valid TOML$/ },
      { host: 'claude-code' as const, file: join('.claude', 'settings.json'), text: '{"env": hunter2}', says: /settings\.json is not valid JSON$/ },
    ];
    for (const { host, file, text, says } of cases) {
      await runBlindSubject({ ...run, host });
      await writeFile(join(w.out, 'code-reviewer', file), text);
      await expect(runBlindSubject({ ...run, host })).rejects.toThrow(says);
    }

    const other = await world();
    const claude = { ...run, ...options(other), host: 'claude-code' as const };
    await runBlindSubject(claude);
    const seat = join(other.blindDir, 'code-reviewer', 'slot-1', 'state', 'login', 'code-reviewer', 'claude-code', '.claude.json');
    await writeFile(seat, '{"primaryApiKey": hunter2}');
    await expect(runBlindSubject(claude)).rejects.toThrow(/\.claude\.json is not valid JSON$/);
  });

  it('blindEnv keeps only the allowlist and names passed in', () => {
    const env = blindEnv({ PATH: '/bin', HOME: '/real', AWS_SECRET_ACCESS_KEY: 'x', LC_CTYPE: 'UTF-8', OPENAI_API_KEY: 'k' }, { home: '/seat/home' }, ['OPENAI_API_KEY']);
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/seat/home', LC_CTYPE: 'UTF-8', OPENAI_API_KEY: 'k', TMPDIR: '/seat/home/tmp' });
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it('the CLI needs a workspace', async () => {
    const logs: string[] = [];
    expect(await blindMain(['blind', 'pm', '--host', 'claude'], { log: (l) => logs.push(l) })).toBe(1);
    expect(logs[0]).toContain('--cwd');
  });
});
