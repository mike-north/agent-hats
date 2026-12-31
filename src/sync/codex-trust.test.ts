import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { carryCodexTrustIn, readTrust, setTrustInText, TrustEditError, writeBackCodexTrust } from './codex-trust.ts';

const temp = () => mkdtemp(join(tmpdir(), 'hats-codex-trust-'));

const REAL = `# my codex config
model = "gpt-6.1-sol" # keep this comment

[projects."/work/a"]
trust_level = "trusted"

[projects."/work/b"]
# reviewed by hand
trust_level = "untrusted"

[mcp_servers.db]
command = "db-mcp"
`;

describe('setTrustInText', () => {
  it('never quotes a file it cannot parse', () => {
    expect(() => setTrustInText('token = hunter2\n', '/x', 'trusted')).toThrow(/^config\.toml is not valid TOML$/);
  });

  it('appends a new table and keeps every other line, comments included', () => {
    const next = setTrustInText(REAL, '/work/c', 'trusted');
    expect(next.startsWith(REAL)).toBe(true);
    expect(next.slice(REAL.length)).toBe('\n[projects."/work/c"]\ntrust_level = "trusted"\n');
  });

  it('changes the existing line in place', () => {
    const next = setTrustInText(REAL, '/work/b', 'trusted');
    expect(next).toBe(REAL.replace('trust_level = "untrusted"', 'trust_level = "trusted"'));
  });

  it('adds the line to a table that lacks it', () => {
    const text = '[projects."/work/d"]\nother = 1\n';
    expect(setTrustInText(text, '/work/d', 'trusted')).toBe('[projects."/work/d"]\ntrust_level = "trusted"\nother = 1\n');
  });

  it('escapes quotes and backslashes in paths', () => {
    const path = 'C:\\Users\\me\\"odd" dir';
    const next = setTrustInText('', path, 'trusted');
    expect(readTrust(next).get(path)).toBe('trusted');
    expect(readTrust(setTrustInText(next, path, 'untrusted')).get(path)).toBe('untrusted');
  });

  it('finds tables written with literal-string keys', () => {
    const text = "[projects.'/work/e']\ntrust_level = \"untrusted\"\n";
    expect(setTrustInText(text, '/work/e', 'trusted')).toBe("[projects.'/work/e']\ntrust_level = \"trusted\"\n");
  });

  it('refuses a file that declares projects as an inline table, rather than corrupting it', () => {
    const text = 'projects = { "/work/f" = { trust_level = "untrusted" } }\n';
    expect(() => setTrustInText(text, '/work/f', 'trusted')).toThrow(TrustEditError);
  });
});

describe('carryCodexTrustIn', () => {
  it("copies the real entries into the profile's config without lowering the profile's own trust", async () => {
    const dir = await temp();
    const realConfig = join(dir, 'real.toml');
    const profileConfig = join(dir, 'profile.toml');
    await writeFile(realConfig, REAL);
    await writeFile(profileConfig, 'model = "gpt-6.1-sol"\n\n[projects."/work/b"]\ntrust_level = "trusted"\n');
    const result = await carryCodexTrustIn({ realConfig, profileConfig });
    expect(result).toEqual({ changed: ['/work/a'], refused: [] });
    const trust = readTrust(await readFile(profileConfig, 'utf8'));
    expect(Object.fromEntries(trust)).toEqual({ '/work/a': 'trusted', '/work/b': 'trusted' });
  });

  it('lifts a profile "untrusted" when the real config trusts the folder', async () => {
    const dir = await temp();
    const realConfig = join(dir, 'real.toml');
    const profileConfig = join(dir, 'profile.toml');
    await writeFile(realConfig, REAL);
    await writeFile(profileConfig, '[projects."/work/a"]\ntrust_level = "untrusted"\n');
    await carryCodexTrustIn({ realConfig, profileConfig });
    expect(readTrust(await readFile(profileConfig, 'utf8')).get('/work/a')).toBe('trusted');
  });
});

describe('writeBackCodexTrust', () => {
  it('writes only new "trusted" entries back, leaving the rest of the file as it was', async () => {
    const dir = await temp();
    const realConfig = join(dir, 'real.toml');
    const profileConfig = join(dir, 'profile.toml');
    await writeFile(realConfig, REAL);
    await writeFile(
      profileConfig,
      [
        'model = "other"',
        'approval_policy = "never"',
        '[projects."/work/a"]',
        'trust_level = "trusted"',
        '[projects."/work/b"]',
        'trust_level = "trusted"',
        '[projects."/work/new"]',
        'trust_level = "trusted"',
        '[projects."/work/declined"]',
        'trust_level = "untrusted"',
        '',
      ].join('\n'),
    );
    const result = await writeBackCodexTrust({ realConfig, profileConfig });
    expect(result.changed).toEqual(['/work/b', '/work/new']);
    const after = await readFile(realConfig, 'utf8');
    expect(after).toContain('# my codex config');
    expect(after).toContain('model = "gpt-6.1-sol" # keep this comment');
    expect(after).not.toContain('approval_policy');
    expect(Object.fromEntries(readTrust(after))).toEqual({ '/work/a': 'trusted', '/work/b': 'trusted', '/work/new': 'trusted' });
  });

  it('creates the real config when there is none', async () => {
    const dir = await temp();
    const realConfig = join(dir, 'codex', 'config.toml');
    const profileConfig = join(dir, 'profile.toml');
    await writeFile(profileConfig, '[projects."/x"]\ntrust_level = "trusted"\n');
    expect((await writeBackCodexTrust({ realConfig, profileConfig })).changed).toEqual(['/x']);
    expect(await readFile(realConfig, 'utf8')).toBe('[projects."/x"]\ntrust_level = "trusted"\n');
  });
});
