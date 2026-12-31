import { describe, expect, it } from 'vitest';
import { describeClaudeJsonChanges, diffClaudeJson } from './claude-json-changes.ts';

const lines = (before: Record<string, unknown>, after: Record<string, unknown>, real?: Record<string, unknown>) => describeClaudeJsonChanges(diffClaudeJson(before, after, real));

describe('diffClaudeJson', () => {
  it('names MCP servers added, removed and changed, with the fields that differ, at both scopes', () => {
    const before = { mcpServers: { old: { command: 'a' }, db: { command: 'db', env: { PASSWORD: 'one' } }, same: { command: 's', args: [] } } };
    const after = {
      mcpServers: { same: { args: [], command: 's' }, db: { command: 'db', env: { PASSWORD: 'two' }, args: ['-v'] } },
      projects: { '/work': { mcpServers: { local: { command: 'l' } } } },
    };
    expect(diffClaudeJson(before, after)).toEqual([
      { kind: 'configuration', change: 'changed', key: 'mcpServers', name: 'db', fields: ['args', 'env'] },
      { kind: 'configuration', change: 'removed', key: 'mcpServers', name: 'old' },
      { kind: 'configuration', change: 'added', key: 'mcpServers', project: '/work', name: 'local' },
    ]);
    expect(lines(before, after)).toEqual([
      'configuration: MCP server "db" changed (args, env) for all folders',
      'configuration: MCP server "old" removed for all folders',
      'configuration: MCP server "local" added in /work',
    ]);
  });

  it('prints nothing for what an ordinary session writes', () => {
    // Keys a real interactive session wrote (Claude Code 2.1.358, a fresh profile).
    const after = {
      numStartups: 1,
      tipsHistory: { 'new-user-warmup': 1 },
      firstStartTime: '2026-12-31T17:39:35.846Z',
      firstStartVersion: '2.1.358',
      machineID: 'm',
      seenNotifications: {},
      hasResetAutoModeOptInForDefaultOffer: true,
      migrationVersion: 15,
      hasCompletedOnboarding: true,
      lastOnboardingVersion: '2.1.358',
      userID: 'u',
      pluginUsage: { a: { usageCount: 1 } },
      lastClawdEntranceVersion: '2.1.358',
      lastReleaseNotesSeen: '2.1.358',
      hasSeenAutoDefaultNotice: true,
      autoDefaultNoticeOnAccount: false,
      officialMarketplaceAutoInstallAttempted: true,
      officialMarketplaceAutoInstalled: true,
      tipLifetimeShownCounts: {},
      lowerAutoWindowAskedOf: ['u'],
      tipsHistoryByCommand: {},
      projects: {
        '/work': {
          allowedTools: [],
          mcpContextUris: [],
          mcpServers: {},
          enabledMcpjsonServers: [],
          disabledMcpjsonServers: [],
          hasTrustDialogAccepted: false,
          hasClaudeMdExternalIncludesApproved: false,
          hasClaudeMdExternalIncludesWarningShown: false,
          lastGracefulShutdown: true,
          lastCost: 0.1,
          lastModelUsage: {},
          lastSessionId: 's',
        },
      },
    };
    expect(lines({}, after)).toEqual([]);
  });

  it('never carries or prints a secret', () => {
    const secret = 'hunter2';
    const server = (n: string) => ({ command: `run-${secret}${n}`, args: [`--key=${secret}${n}`], env: { TOKEN: secret + n }, headers: { Authorization: secret + n }, url: `https://u:${secret}${n}@x.test/?k=${secret}` });
    const state = (n: string) => ({
      mcpServers: { a: server(n), [`only${n}`]: server(n) },
      primaryApiKey: secret + n,
      customApiKeyResponses: { approved: [secret + n] },
      oauthAccount: { accountUuid: secret + n, emailAddress: `${secret}${n}@x.test` },
      diffTool: secret + n,
      brandNewKey: { token: secret + n },
      projects: { '/w': { allowedTools: [`Bash(curl -H ${secret}${n})`], mcpContextUris: [`x://${secret}${n}`], mcpServers: { b: server(n) }, brandNewProjectKey: secret + n } },
    });
    const changes = diffClaudeJson(state('1'), state('2'));
    expect(changes.map((c) => c.key)).toEqual(expect.arrayContaining(['mcpServers', 'primaryApiKey', 'customApiKeyResponses', 'oauthAccount', 'diffTool', 'brandNewKey', 'allowedTools', 'mcpContextUris', 'brandNewProjectKey']));
    expect(JSON.stringify(changes)).not.toContain(secret);
    expect(describeClaudeJsonChanges(changes).join('\n')).not.toContain(secret);
  });

  it('tells configuration, approvals, account and unknown keys apart', () => {
    const after = {
      copyOnSelect: false,
      oauthAccount: { accountUuid: 'x' },
      somethingNew: 1,
      projects: { '/w': { allowedTools: ['Read', 'Edit'], disabledMcpServers: ['gh'], enabledMcpjsonServers: ['db'], hasClaudeMdExternalIncludesApproved: true } },
    };
    expect(lines({}, after)).toEqual([
      'configuration: copyOnSelect set to false',
      'configuration: "gh" added to disabled MCP servers in /w',
      'approval: allowedTools: 2 entries added in /w',
      'approval: "db" added to approved .mcp.json servers in /w',
      'approval: CLAUDE.md imports from outside the folder granted in /w',
      'account: signed in',
      "not recognized, may be configuration or Claude's own state: somethingNew",
    ]);
  });

  it('treats a background refresh of the account record as state', () => {
    const account = { accountUuid: 'a', organizationUuid: 'o', emailAddress: 'e' };
    expect(lines({ oauthAccount: { ...account, profileFetchedAt: 1 } }, { oauthAccount: { ...account, profileFetchedAt: 2 } })).toEqual([]);
    expect(lines({ oauthAccount: account }, { oauthAccount: { ...account, accountUuid: 'b' } })).toEqual(['account: account details changed']);
  });

  it('leaves out allowlisted keys that match the real file, and only those', () => {
    const trusted = { projects: { '/w': { hasTrustDialogAccepted: true } } };
    expect(diffClaudeJson({}, trusted, trusted)).toEqual([]);
    expect(lines({}, trusted)).toEqual(['approval: folder trust granted in /w']);
    const server = { mcpServers: { gh: { command: 'x' } } };
    expect(diffClaudeJson({}, server, server)).toHaveLength(1);
  });

  it('reports a withdrawal even when the real file never had the grant', () => {
    const granted = { projects: { '/w': { hasClaudeMdExternalIncludesApproved: true } } };
    const line = ['approval: CLAUDE.md imports from outside the folder withdrawn in /w'];
    expect(lines(granted, { projects: { '/w': { hasClaudeMdExternalIncludesApproved: false } } }, { projects: { '/w': { hasClaudeMdExternalIncludesApproved: false } } })).toEqual(line);
    expect(lines(granted, {}, {})).toEqual(line);
  });

  it("marks a theme the next launch replaces with the real file's", () => {
    expect(lines({ theme: 'dark' }, { theme: 'light' }, { theme: 'dark' })).toEqual(["configuration: theme changed (the next launch puts your own config's value back)"]);
    expect(lines({ theme: 'dark' }, { theme: 'light' }, {})).toEqual(['configuration: theme changed']);
    expect(lines({ theme: 'dark' }, { theme: 'light' }, { theme: 'light' })).toEqual([]);
  });

  it('handles names that are also Object.prototype properties', () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      const servers = JSON.parse(`{"mcpServers":{"${name}":{}}}`);
      expect(lines({ mcpServers: {} }, servers)).toEqual([`configuration: MCP server "${name}" added for all folders`]);
      expect(lines(servers, {})).toEqual([`configuration: MCP server "${name}" removed for all folders`]);
      expect(lines({}, JSON.parse(`{"${name}":1}`))).toEqual([expect.stringContaining(`: ${name}`)]);
    }
  });

  it('names a known key whose value has an unexpected shape, without the value', () => {
    const odd = { mcpServers: ['hunter2'], projects: { '/w': { allowedTools: [{ rule: 'hunter2' }], enabledMcpjsonServers: 'hunter2', hasTrustDialogAccepted: 'hunter2' } } };
    expect(lines({}, odd)).toEqual([
      'configuration: mcpServers added',
      'approval: allowedTools added in /w',
      'approval: enabledMcpjsonServers added in /w',
      "not recognized, may be configuration or Claude's own state: hasTrustDialogAccepted",
    ]);
    expect(lines({}, { projects: [1] })).toEqual([expect.stringContaining(': projects')]);
  });

  it('escapes control characters in names it prints', () => {
    const [line] = lines({}, { mcpServers: { 'a\u001b[2Jb\nc\u202e': {} } });
    expect(line).toBe('configuration: MCP server "a\\u001b[2Jb\\u000ac\\u202e" added for all folders');
  });
});
