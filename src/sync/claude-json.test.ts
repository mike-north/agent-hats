import { lstat, mkdtemp, readFile, readlink, stat, symlink, writeFile, mkdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_NEVER_COPY,
  claudeGlobalConfigPath,
  extractAllowlisted,
  mergeAllowlisted,
  syncClaudeJsonIn,
  trustGrants,
  writeBackClaudeTrust,
} from './claude-json.ts';

const temp = () => mkdtemp(join(tmpdir(), 'hats-sync-'));

/** Shaped like a real ~/.claude.json: account, MCP, approvals and per-folder state. */
function realFixture() {
  return {
    numStartups: 412,
    theme: 'dark',
    hasCompletedOnboarding: true,
    lastOnboardingVersion: '2.1.300',
    userID: 'real-user-id',
    oauthAccount: { emailAddress: 'someone@example.com', organizationUuid: 'org' },
    customApiKeyResponses: { approved: ['abc'], rejected: [] },
    mcpServers: { secret: { command: 'secret-mcp' } },
    projects: {
      '/work/a': {
        hasTrustDialogAccepted: true,
        hasCompletedProjectOnboarding: true,
        projectOnboardingSeenCount: 3,
        allowedTools: ['Bash(rm -rf:*)'],
        mcpServers: { local: { command: 'x' } },
        enabledMcpjsonServers: ['db'],
        disabledMcpjsonServers: [],
        enableAllProjectMcpServers: true,
        lastCost: 1.23,
      },
      '/work/untrusted': { hasTrustDialogAccepted: false, allowedTools: [] },
      '/work/no-trust-keys': { allowedTools: [], lastCost: 0 },
    },
  };
}

function keysDeep(value: unknown, out = new Set<string>()): Set<string> {
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysDeep(v, out);
    }
  }
  return out;
}

describe('extractAllowlisted', () => {
  it('keeps trust and first-run flags and nothing on the never-copy list', () => {
    const slice = extractAllowlisted(realFixture());
    expect(slice).toEqual({
      theme: 'dark',
      hasCompletedOnboarding: true,
      lastOnboardingVersion: '2.1.300',
      projects: {
        '/work/a': { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 3 },
        '/work/untrusted': { hasTrustDialogAccepted: false },
      },
    });
    const keys = keysDeep(slice);
    for (const banned of CLAUDE_NEVER_COPY) expect(keys.has(banned), banned).toBe(false);
  });
});

describe('mergeAllowlisted', () => {
  it("leaves the profile's own keys and its own login alone, and trust only grows", () => {
    const profile = {
      oauthAccount: { emailAddress: 'profile-login@example.com' },
      userID: 'profile-user',
      projects: { '/work/untrusted': { hasTrustDialogAccepted: true, lastCost: 9 } },
    };
    const { result, changed } = mergeAllowlisted(profile, extractAllowlisted(realFixture()));
    expect(changed).toBe(true);
    expect(result.oauthAccount).toEqual({ emailAddress: 'profile-login@example.com' });
    expect(result.userID).toBe('profile-user');
    const projects = result.projects as Record<string, Record<string, unknown>>;
    expect(projects['/work/untrusted']).toEqual({ hasTrustDialogAccepted: true, lastCost: 9 });
    expect(projects['/work/a']?.hasTrustDialogAccepted).toBe(true);
    expect(result.mcpServers).toBeUndefined();
  });

  it('reports no change when everything is already there', () => {
    const slice = extractAllowlisted(realFixture());
    const once = mergeAllowlisted({}, slice).result;
    expect(mergeAllowlisted(once, slice).changed).toBe(false);
  });
});

describe('syncClaudeJsonIn', () => {
  it('writes through a link whose target does not exist yet, and the link survives', async () => {
    const dir = await temp();
    const realFile = join(dir, 'home', '.claude.json');
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(realFile, JSON.stringify(realFixture()));
    const stateFile = join(dir, 'state', 'login', 'pm', 'claude-code', '.claude.json');
    await mkdir(join(dir, 'root'), { recursive: true });
    await mkdir(join(dir, 'state', 'login', 'pm', 'claude-code'), { recursive: true });
    const profileFile = join(dir, 'root', '.claude.json');
    await symlink(stateFile, profileFile);

    const result = await syncClaudeJsonIn({ realFile, profileFile });
    expect(result.wrote).toBe(true);
    expect(result.trustedFolders).toEqual(['/work/a']);
    expect((await lstat(profileFile)).isSymbolicLink()).toBe(true);
    expect(await readlink(profileFile)).toBe(stateFile);
    const written = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(written.projects['/work/a'].hasTrustDialogAccepted).toBe(true);
    expect(written.mcpServers).toBeUndefined();
    expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
  });

  it('does nothing when there is no real file', async () => {
    const dir = await temp();
    const result = await syncClaudeJsonIn({ realFile: join(dir, 'missing.json'), profileFile: join(dir, 'p.json') });
    expect(result).toEqual({ wrote: false, trustedFolders: [] });
  });
});

describe('writeBackClaudeTrust', () => {
  it('adds only the trust key for new grants, keeps the rest of the real file, its link and its mode', async () => {
    const dir = await temp();
    await mkdir(join(dir, 'dotfiles'), { recursive: true });
    const realTarget = join(dir, 'dotfiles', 'claude.json');
    const real = realFixture();
    await writeFile(realTarget, JSON.stringify(real, null, 2));
    await chmod(realTarget, 0o640);
    const realFile = join(dir, '.claude.json');
    await symlink(realTarget, realFile);

    const profileFile = join(dir, 'profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        oauthAccount: { emailAddress: 'profile-login@example.com' },
        mcpServers: { profileOnly: { command: 'p' } },
        projects: {
          '/work/new': { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, allowedTools: ['Bash'] },
          '/work/untrusted': { hasTrustDialogAccepted: true },
          '/work/a': { hasTrustDialogAccepted: true },
          '/work/declined': { hasTrustDialogAccepted: false },
        },
      }),
    );

    const grants = await writeBackClaudeTrust({ realFile, profileFile });
    expect(grants).toEqual(['/work/new', '/work/untrusted']);
    expect((await lstat(realFile)).isSymbolicLink()).toBe(true);
    expect((await stat(realTarget)).mode & 0o777).toBe(0o640);

    const after = JSON.parse(await readFile(realTarget, 'utf8'));
    const expected = structuredClone(real) as Record<string, any>;
    expected.projects['/work/new'] = { hasTrustDialogAccepted: true };
    expected.projects['/work/untrusted'].hasTrustDialogAccepted = true;
    expect(after).toEqual(expected);
  });

  it('writes nothing when there is nothing new', async () => {
    const dir = await temp();
    const realFile = join(dir, 'real.json');
    const text = JSON.stringify(realFixture());
    await writeFile(realFile, text);
    const profileFile = join(dir, 'p.json');
    await writeFile(profileFile, JSON.stringify({ projects: { '/work/a': { hasTrustDialogAccepted: true } } }));
    expect(await writeBackClaudeTrust({ realFile, profileFile })).toEqual([]);
    expect(await readFile(realFile, 'utf8')).toBe(text);
  });

  it('finds grants with a pure helper', () => {
    expect(trustGrants({ projects: { '/x': { hasTrustDialogAccepted: true } } }, {})).toEqual(['/x']);
  });
});

describe('claudeGlobalConfigPath', () => {
  it('is ~/.claude.json by default and <dir>/.claude.json with a config folder', async () => {
    const home = await temp();
    expect(await claudeGlobalConfigPath(undefined, home)).toBe(join(home, '.claude.json'));
    expect(await claudeGlobalConfigPath(join(home, 'cfg'), home)).toBe(join(home, 'cfg', '.claude.json'));
  });

  it('prefers a non-empty legacy .config.json in the folder', async () => {
    const home = await temp();
    await mkdir(join(home, '.claude'));
    await writeFile(join(home, '.claude', '.config.json'), '');
    expect(await claudeGlobalConfigPath(undefined, home)).toBe(join(home, '.claude.json'));
    await writeFile(join(home, '.claude', '.config.json'), '{}');
    expect(await claudeGlobalConfigPath(undefined, home)).toBe(join(home, '.claude', '.config.json'));
  });
});
