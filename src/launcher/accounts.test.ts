/** Accounts: the names file, which account a launch gets, and that each pair keeps its own login. */
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyFixtureRepo, FIXTURE_CATALOG } from '../../test/helpers.ts';
import { accountsFile, chooseAccount, OVERRIDING_AUTH_ENV, readAccounts, remoteControlBlockers } from './accounts.ts';
import { launcherMain } from './cli.ts';
import type { SpawnHost } from './run.ts';
import { listSessions } from './state.ts';

async function home(config?: unknown): Promise<Record<string, string>> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hats-accounts-')));
  const env = { HOME: dir, PATH: process.env.PATH ?? '' };
  if (config !== undefined) {
    await mkdir(join(dir, '.config', 'agent-hats'), { recursive: true });
    await writeFile(accountsFile(env), typeof config === 'string' ? config : JSON.stringify(config));
  }
  return env;
}

const CONFIG = { accounts: ['work', 'personal', 'client'], default: 'personal', hats: { pm: 'work' } };

describe('accounts.json', () => {
  it('sits in XDG_CONFIG_HOME, and no file means no accounts', async () => {
    expect(accountsFile({ HOME: '/h', XDG_CONFIG_HOME: '/x' })).toBe('/x/agent-hats/accounts.json');
    expect(accountsFile({ HOME: '/h' })).toBe('/h/.config/agent-hats/accounts.json');
    expect(await chooseAccount({ hat: 'pm', env: await home() })).toBeUndefined();
  });

  it.each([
    ['{', "isn't valid JSON"],
    [[], 'expected an object'],
    [{}, '"accounts" must be a list'],
    [{ accounts: ['../work'] }, "isn't an account name"],
    [{ accounts: ['Work'] }, "isn't an account name"],
    [{ accounts: ['work'], default: 'home' }, '"default" names "home"'],
    [{ accounts: ['work'], hats: { pm: 'home' } }, '"hats.pm" names "home"'],
    [{ accounts: ['work'], hat: {} }, 'unknown key "hat"'],
    [{ accounts: ['work'], profiles: { pm: 'work' } }, '"profiles" is called "hats" now'],
  ])('refuses %j', async (config, message) => {
    await expect(readAccounts(accountsFile(await home(config)))).rejects.toThrow(message);
  });
});

describe('what replaces the sign-in or turns Remote Control off', () => {
  // From Claude's docs: authentication precedence, and Remote Control's requirements and errors.
  it('drops every credential and provider variable that outranks /login', () => {
    expect([...OVERRIDING_AUTH_ENV].sort()).toEqual([
      'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_PROFILE',
      'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES', 'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_VERTEX',
    ]);
  });

  it.each<[Record<string, string>, Record<string, unknown>, string[]]>([
    [{}, {}, []],
    [{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_GROWTHBOOK: '1' }, {}, ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_GROWTHBOOK']],
    [{ CLAUDE_CODE_DISABLE_FEATURE_FLAGS: '1', ANTHROPIC_UNIX_SOCKET: '/s' }, {}, ['CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'ANTHROPIC_UNIX_SOCKET']],
    [{ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, {}, []],
    [{ ANTHROPIC_BASE_URL: 'https://api.anthropic.com.evil.example' }, {}, ['ANTHROPIC_BASE_URL']],
    [{}, { env: { ANTHROPIC_API_KEY: 'k' }, apiKeyHelper: 'x', disableRemoteControl: true }, ['ANTHROPIC_API_KEY', 'apiKeyHelper', 'disableRemoteControl']],
  ])('finds blockers in %j and settings %j', (env, settings, expected) => {
    expect(remoteControlBlockers(env, settings)).toEqual(expected);
  });
});

describe('chooseAccount', () => {
  it('takes --account, then AGENT_HATS_ACCOUNT, then the hat default, then the overall default', async () => {
    const env = await home(CONFIG);
    const inShell = { ...env, AGENT_HATS_ACCOUNT: 'client' };
    expect(await chooseAccount({ requested: 'personal', hat: 'pm', env: inShell })).toBe('personal');
    expect(await chooseAccount({ hat: 'pm', env: inShell })).toBe('client');
    expect(await chooseAccount({ hat: 'pm', env })).toBe('work');
    expect(await chooseAccount({ hat: 'reviewer', env })).toBe('personal');
    expect(await chooseAccount({ hat: 'constructor', env })).toBe('personal');
  });

  it('refuses a name the file does not list', async () => {
    const env = await home(CONFIG);
    await expect(chooseAccount({ requested: 'wrok', hat: 'pm', env })).rejects.toThrow(/Unknown account "wrok"\. .*work, personal, client/);
    await expect(chooseAccount({ hat: 'pm', env: { ...env, AGENT_HATS_ACCOUNT: 'x' } })).rejects.toThrow('(from AGENT_HATS_ACCOUNT)');
  });
});

/** Turns the option on in the code-reviewer hat. */
async function needRemoteControl(repo: string): Promise<void> {
  const file = join(repo, 'layers', 'code-reviewer', 'layer.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), remoteControl: true }));
}

describe('hats run --account', () => {
  async function world(config: unknown = { accounts: ['work', 'personal'] }, remoteControl = true) {
    const env = await home(config);
    const work = join(env.HOME as string, 'app');
    await mkdir(work, { recursive: true });
    const repo = await copyFixtureRepo();
    if (remoteControl) await needRemoteControl(repo);
    const out = join(env.HOME as string, 'out');
    const logs: string[] = [];
    const seen: { root: string; env: Record<string, string>; args: readonly string[]; credentials: string | undefined }[] = [];
    /** Plays Claude: notes what it was given, then signs in as `email`. */
    const claude = (email: string): SpawnHost => async (_c, args, { env: child }) => {
      const root = (child.CLAUDE_CONFIG_DIR ?? child.CODEX_HOME) as string;
      seen.push({ root, env: child, args, credentials: await readFile(join(root, '.credentials.json'), 'utf8').catch(() => undefined) });
      await writeFile(join(root, '.credentials.json'), email);
      await writeFile(join(root, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email } }));
      return 0;
    };
    const hats = (argv: string[], email = 'x@example.com', extra: Record<string, string> = {}) => {
      logs.length = 0;
      const dirs = argv[0] === 'run' ? ['--repo', repo, '--out', out] : [];
      const split = argv.includes('--') ? argv.indexOf('--') : argv.length;
      return launcherMain([...argv.slice(0, split), ...dirs, '--catalog', FIXTURE_CATALOG, ...argv.slice(split)], { env: { ...env, ...extra }, cwd: work, contributors: [], spawnHost: claude(email), log: (l) => logs.push(l) });
    };
    return { env, repo, out, logs, seen, hats, state: join(env.HOME as string, '.local', 'state', 'agent-hats') };
  }

  const RUN = ['run', 'code-reviewer', '--host', 'claude'];

  it('keeps a root and a login per hat and account, next to the plain login', async () => {
    const w = await world();
    expect(await w.hats([...RUN, '--account', 'work'], 'me@work.example')).toBe(0);
    expect(w.logs.join('\n')).toContain('code-reviewer on account work (no sign-in recorded yet');
    expect(await w.hats([...RUN, '--account', 'personal'], 'me@home.example')).toBe(0);
    expect(await w.hats(RUN, 'plain@example.com')).toBe(0);
    expect(new Set(w.seen.map((s) => s.root)).size).toBe(3);
    expect(w.seen.map((s) => s.credentials)).toEqual([undefined, undefined, undefined]);

    await w.hats([...RUN, '--account', 'work'], 'me@work.example');
    expect(w.logs.join('\n')).toContain('code-reviewer on account work (last signed in as me@work.example)');
    expect(w.seen[3]?.root).toBe(w.seen[0]?.root);
    expect(w.seen[3]?.credentials).toBe('me@work.example');
    await w.hats(RUN);
    expect(w.seen[4]?.credentials).toBe('plain@example.com');
  });

  it('leaves out shell credentials that would replace the sign-in, without printing them', async () => {
    const w = await world();
    const shell = { ANTHROPIC_API_KEY: 'hunter2', CLAUDE_CODE_OAUTH_TOKEN: 'hunter3', ANTHROPIC_MODEL: 'm' };
    await w.hats([...RUN, '--account', 'work'], 'a@b.example', shell);
    expect(w.seen[0]?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(w.seen[0]?.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(w.seen[0]?.env).toMatchObject({ ANTHROPIC_MODEL: 'm' });
    expect(w.logs.join('\n')).toContain('left ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN out of the session');
    expect(w.logs.join('\n')).not.toMatch(/hunter/);
    await w.hats(RUN, 'a@b.example', shell);
    expect(w.seen[1]?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  it('says what the option costs until there is a sign-in, and what still turns Remote Control off', async () => {
    const w = await world();
    const cost = 'takes a separate /login sign-in for each hat, account and machine';
    await w.hats(RUN, 'a@b.example', { ANTHROPIC_BASE_URL: 'https://gateway.example' });
    expect(w.logs.join('\n')).toContain('needs Remote Control (set by code-reviewer)');
    expect(w.logs.join('\n')).toContain(cost);
    expect(w.logs.join('\n')).toContain("won't be available in this session while ANTHROPIC_BASE_URL is set");
    await w.hats(RUN);
    expect(w.logs.join('\n')).not.toMatch(/Remote Control/);
    await w.hats([...RUN, '--account', 'work']);
    expect(w.logs.join('\n')).toContain(cost);
  });

  it('keeps one sign-in, and the shell credentials, for a hat without the option', async () => {
    const w = await world({ accounts: ['work'], default: 'work' }, false);
    const run = () => w.hats(RUN, 'a@b.example', { ANTHROPIC_API_KEY: 'k', AGENT_HATS_ACCOUNT: 'gone' });
    expect(await w.hats([...RUN, '--account', 'work'])).toBe(1);
    expect(w.logs.join('\n')).toContain('set remoteControl: true in one of its layers');
    expect(w.seen).toHaveLength(0);

    expect(await run()).toBe(0);
    expect(w.logs.join('\n')).not.toMatch(/account (work|gone)|sign-in/);
    expect(w.seen[0]?.root).not.toContain('.accounts');
    expect(w.seen[0]?.env.ANTHROPIC_API_KEY).toBe('k');
    expect((await listSessions(w.state))[0]).not.toHaveProperty('account');
    await writeFile(accountsFile(w.env), '{ broken');
    expect(await run()).toBe(0);
  });

  it("doesn't pass the account on, so a hat launched inside a session keeps its own default", async () => {
    const w = await world({ accounts: ['work', 'personal'], hats: { 'code-reviewer': 'work' } });
    await w.hats([...RUN, '--account', 'personal']);
    await w.hats(RUN, 'x@example.com', w.seen[0]?.env);
    expect(w.seen[1]?.root).toContain(join('.accounts', 'work'));
  });

  it.each([['--continue'], ['-c'], ['--resume=abc'], ['-r', 'abc']])('warns that %s takes an earlier conversation to the account', async (...flags) => {
    const w = await world();
    const warning = 'goes to account work whichever account it began on';
    await w.hats([...RUN, '--account', 'work']);
    expect(w.logs.join('\n')).not.toContain(warning);
    await w.hats([...RUN, '--account', 'work', '--', ...flags]);
    expect(w.logs.join('\n')).toContain(warning);
    // No session id was recorded, so this resumes the newest conversation in the folder.
    await w.hats(['resume']);
    expect(w.logs.join('\n')).toContain(warning);
    await w.hats([...RUN, '--', ...flags]);
    expect(w.logs.join('\n')).toContain("goes to the hat's own sign-in whichever account it began on");
  });

  it('refuses --no-rebuild when the account has no build, or not the plain one', async () => {
    const w = await world();
    const asIs = [...RUN, '--account', 'work', '--no-rebuild'];
    await w.hats(RUN);
    expect(await w.hats(asIs)).toBe(3);
    await w.hats([...RUN, '--account', 'work']);
    expect(await w.hats(asIs)).toBe(0);
    await writeFile(join(w.repo, 'layers', 'baseline', 'instructions.md'), 'A new rule.');
    await w.hats(RUN);
    expect(await w.hats(asIs)).toBe(3);
    expect(w.logs.join('\n')).toContain('Launch it on work once without --no-rebuild');
  });

  it("won't move an isolated session, or show it to another account", async () => {
    const w = await world();
    await w.hats([...RUN, '--account', 'work', '--isolated']);
    const id = (await listSessions(w.state))[0]?.id as string;
    expect(await w.hats(['resume', '--account', 'personal'])).toBe(1);
    expect(await w.hats([...RUN, '--account', 'personal', '--', '--resume', id])).toBe(1);
    expect(w.seen).toHaveLength(1);
    // A resume pointed at another home doesn't make it movable.
    await w.hats(['resume', id, '--home', 'separate']);
    expect(await w.hats(['resume', id, '--account', 'personal'])).toBe(1);
    expect(w.seen).toHaveLength(2);
    await w.hats([...RUN, '--account', 'personal', '--isolated']);
    await w.hats([...RUN, '--account', 'work', '--isolated']);
    const homes = (await listSessions(w.state)).filter((r) => r.isolated).map((r) => [r.account, r.home]);
    expect(new Set(homes.map(String)).size).toBe(2);
    expect(new Set(homes.map(([, home]) => home)).size).toBe(2);
  });

  it("won't resume an account's session on another sign-in after the option is turned off", async () => {
    const w = await world();
    await w.hats([...RUN, '--account', 'work']);
    const file = join(w.repo, 'layers', 'code-reviewer', 'layer.json');
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), remoteControl: false }));
    expect(await w.hats(['resume'])).toBe(1);
    expect(w.logs.join('\n')).toContain("Can't use account work");
    expect(w.seen).toHaveLength(1);
  });

  it('resumes on the recorded account whatever the defaults say, and warns before moving a session', async () => {
    const w = await world({ accounts: ['work', 'personal'], default: 'personal' });
    await w.hats([...RUN, '--account', 'work']);
    const [record] = await listSessions(w.state);
    expect(record).toMatchObject({ account: 'work', outDir: w.out });

    await w.hats(['resume'], 'x@example.com', { AGENT_HATS_ACCOUNT: 'personal' });
    expect(w.seen[1]?.root).toBe(w.seen[0]?.root);
    expect(w.logs.join('\n')).not.toContain('whole conversation');

    await w.hats(['resume', record?.id as string, '--account', 'personal']);
    expect(w.seen[2]?.root).toContain(join('.accounts', 'personal'));
    expect(w.seen[2]?.args).toContain(record?.id);
    expect(w.logs.join('\n')).toContain('ran on account work; resuming on personal sends the whole conversation');
  });

  it.each([[true, 'work'], [false, undefined]])('keeps the account of a session that moves to another hat only if that hat uses accounts (%s)', async (uses, account) => {
    const w = await world({ accounts: ['work', 'personal'], default: 'personal' });
    await writeFile(join(w.repo, 'layers', 'baseline', 'layer.ts'), `export default { name: 'baseline', instructions: 'x', remoteControl: ${uses} };`);
    await w.hats([...RUN, '--account', 'work']);
    expect(await w.hats(['resume', '--hat', 'pm'])).toBe(0);
    expect((await listSessions(w.state))[0]).toMatchObject({ hat: 'pm' });
    expect((await listSessions(w.state))[0]?.account).toBe(account);
    // And back in the first hat, also after one without accounts.
    await w.hats(['resume', '--hat', 'code-reviewer']);
    expect((await listSessions(w.state))[0]).toMatchObject({ hat: 'code-reviewer', account: 'work' });
    expect(await w.hats(['resume', '--hat', 'pm', '--account', 'work'])).toBe(uses ? 0 : 1);
  });

  it("uses the other hat's own way to sign in, not the one the session ran with", async () => {
    const w = await world({ accounts: ['work'] }, false);
    await w.hats([...RUN, '--login', 'link-real']);
    await w.hats(['resume', '--hat', 'pm']);
    expect((await listSessions(w.state)).map((r) => r.login)).toEqual(['per-root', 'link-real']);
  });

  it('keeps a session from before accounts on its own login', async () => {
    const w = await world({ accounts: ['work'] });
    await w.hats(RUN);
    await writeFile(accountsFile(w.env), JSON.stringify({ accounts: ['work'], default: 'work' }));
    await w.hats(['resume']);
    expect(w.seen[1]?.root).toBe(w.seen[0]?.root);
  });

  it('refuses what an account cannot apply to, and ignores a default for Codex', async () => {
    const w = await world({ accounts: ['work'], default: 'work' });
    expect(await w.hats([...RUN, '--account', 'nope'])).toBe(1);
    expect(await w.hats([...RUN, '--account', 'work', '--login', 'link-real'])).toBe(1);
    expect(w.logs.join('\n')).toContain('needs the per-root login strategy');
    expect(await w.hats(['run', 'code-reviewer', '--host', 'codex', '--account', 'work'])).toBe(1);
    expect(w.logs.join('\n')).toContain('--account applies to --host claude only');
    expect(w.seen).toHaveLength(0);
    expect(await w.hats(['run', 'code-reviewer', '--host', 'codex'], 'x@example.com', { AGENT_HATS_ACCOUNT: 'work' })).toBe(0);
    expect(w.seen[0]?.root).not.toContain('.accounts');
  });
});
