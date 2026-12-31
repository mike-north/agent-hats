import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadLayer } from '../core/load.ts';
import type { ContributorResult, HostId, LoadedLayer } from '../types.ts';
import { createContentContributor } from './contributor.ts';

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'agent-hats-content-test-'));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const md = (name: string, body = 'Do it.', extra = ''): string => `---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\n\n${body}\n`;

async function layer(name: string, files: Record<string, string>, definition: object = {}, kind: 'hat' | 'profile' = 'hat'): Promise<LoadedLayer> {
  const dir = join(repo, `${kind}s`, name);
  await mkdir(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return loadLayer(kind, dir, { name, ...definition });
}

async function place(host: HostId, ...layers: LoadedLayer[]) {
  const result: ContributorResult = await createContentContributor().contribute({
    host,
    profile: { name: 'p', layers, declaredBand: [], inputsHash: 'x', repoDir: repo, repoConfig: {} },
    model: { model: 'm' },
    profileOutDir: '/out/p',
    rootDir: host === 'claude-code' ? '.claude' : '.codex',
  });
  const files: Record<string, string> = {};
  for (const change of result.changes ?? []) {
    if (change.type === 'write') files[change.path] = typeof change.content === 'string' ? change.content : new TextDecoder().decode(change.content);
  }
  return { files, settings: result.settings ?? {}, codes: (result.findings ?? []).map((f) => `${f.severity} ${f.code}`), findings: result.findings ?? [] };
}

describe("a hat's own content", () => {
  const everything = {
    'skills/review/SKILL.md': md('review', 'Run ${HAT_ROOT}/scripts/x.sh.', 'disable-model-invocation: true\n'),
    'skills/review/notes.md': 'More.\n',
    'agents/deep/reader.md': md('reader', 'Read closely.'),
    'commands/git/tidy.md': 'Tidy up.\n',
    'scripts/x.sh': 'echo x\n',
    'hooks/claude.yaml': 'hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: sh "${HAT_ROOT}/scripts/x.sh"\n',
    '.mcp.json': JSON.stringify({ mcpServers: { files: { command: 'node', args: ['$HAT_ROOT/scripts/s.mjs'], env: { TOKEN: '${TOKEN}' } } } }),
  };

  it('goes where a user would keep it in Claude Code', async () => {
    const { files, settings, codes } = await place('claude-code', await layer('kit', everything));
    const root = '${CLAUDE_CONFIG_DIR}/agent-hats/content/hat-kit';
    expect(codes).toEqual([]);
    expect(Object.keys(files).sort()).toEqual([
      '.claude/agent-hats/content/hat-kit/hooks/payload-adapter',
      '.claude/agent-hats/content/hat-kit/scripts/x.sh',
      '.claude/agent-hats/mcp-servers.json',
      '.claude/agents/reader.md',
      '.claude/commands/git/tidy.md',
      '.claude/skills/review/SKILL.md',
      '.claude/skills/review/notes.md',
    ]);
    expect(files['.claude/skills/review/SKILL.md']).toContain(`Run ${root}/scripts/x.sh.`);
    expect(settings).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `sh "${root}/scripts/x.sh"` }] }] } });
    expect(JSON.parse(files['.claude/agent-hats/mcp-servers.json']!).mcpServers.files).toEqual({
      command: 'node', args: [`${root}/scripts/s.mjs`], env: { TOKEN: '${TOKEN}' },
    });
  });

  it("goes into Codex's own user-level forms, with commands reported", async () => {
    const { files, settings, codes } = await place('codex', await layer('kit', everything));
    expect(codes).toEqual(['soft codex-commands-not-loaded']);
    expect(files['.codex/skills/review/SKILL.md']).not.toContain('disable-model-invocation');
    expect(files['.codex/skills/review/agents/openai.yaml']).toContain('allow_implicit_invocation: false');
    expect(files['.codex/agents/reader.toml']).toBe('name = "reader"\ndescription = "Does reader."\ndeveloper_instructions = "Read closely."\n\n');
    expect(settings).toEqual({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'sh "${CODEX_HOME}/agent-hats/content/hat-kit/scripts/x.sh"' }] }] },
      // Codex expands no variables here, so the path is absolute and the token is passed by name.
      mcp_servers: { files: { command: 'node', args: ['/out/p/.codex/agent-hats/content/hat-kit/scripts/s.mjs'], env_vars: ['TOKEN'] } },
    });
  });
});

describe('the same name in two layers', () => {
  const kit = (text: string) => ({
    'skills/s/SKILL.md': md('s', text),
    'agents/a.md': md('a', text),
    '.mcp.json': JSON.stringify({ mcpServers: { m: { command: text, args: [text] } } }),
    'hooks/hooks.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: text }] }] } }),
  });

  it.each(['claude-code', 'codex'] as const)('goes to the later hat as a whole, hooks add up, and the build says so (%s)', async (host) => {
    const { files, settings, findings } = await place(host, await layer('one', { ...kit('first'), 'skills/s/extra.md': 'only in one\n' }), await layer('two', kit('second')));
    const all = JSON.stringify(files) + JSON.stringify({ ...settings, hooks: undefined });
    expect(all).toContain('second');
    expect(all).not.toMatch(/first|only in one/);
    expect(JSON.stringify(settings['hooks'])).toMatch(/first.*second/);
    expect(findings.map((f) => [f.severity, f.code, f.layer, f.path])).toEqual(['s', 'a', 'm'].map((n) => ['soft', 'hat-content-replaced', 'two', n]));
  });

  it("is settled without a note by the profile's own folder", async () => {
    const { files, codes } = await place('claude-code', await layer('one', kit('first')), await layer('one', kit('second'), { hats: [], modelBand: [] }, 'profile'));
    expect(files['.claude/agents/a.md']).toContain('second');
    expect(codes).toEqual([]);
  });

  it('counts a later command against an earlier skill, which Claude Code would otherwise prefer', async () => {
    const { files } = await place('claude-code', await layer('one', { 'skills/go/SKILL.md': md('go') }), await layer('two', { 'commands/go.md': 'Go.\n' }));
    expect(Object.keys(files)).toEqual(['.claude/commands/go.md']);
  });

  it('keeps items apart that share a file name but not a name', async () => {
    const { files, codes } = await place('claude-code', await layer('one', { 'skills/x/SKILL.md': md('first'), 'agents/x.md': md('ana') }), await layer('two', { 'skills/x/SKILL.md': md('second'), 'agents/x.md': md('bo/b') }));
    expect(codes).toEqual([]);
    expect(Object.keys(files).sort()).toEqual(['.claude/agents/ana.md', '.claude/agents/bo%2Fb.md', '.claude/skills/first/SKILL.md', '.claude/skills/second/SKILL.md']);
  });
});

describe('what a host cannot take', () => {
  it('accepts a comma-separated tools list, and tells Codex users it is dropped', async () => {
    const hat = await layer('kit', { 'agents/a.md': md('a', 'x', 'tools: Read, Grep\npermissionMode: plan\n'), 'agents/README.md': 'Notes.\n' });
    expect((await place('claude-code', hat)).codes).toEqual([]);
    const { findings } = await place('codex', hat);
    expect(findings).toEqual([expect.objectContaining({ code: 'codex-agent-fields-dropped', message: expect.stringContaining('tools, permissionMode') })]);
  });

  it('leaves a table written for Codex in place of its own', async () => {
    const hat = await layer('kit', { 'agents/a.md': md('a'), '.mcp.json': '{"mcpServers":{"m":{"command":"shared"}}}' }, { settings: { codex: { agents: { a: { description: 'x' } }, mcp_servers: { m: { command: 'own' } } } } });
    const { files, settings } = await place('codex', hat);
    expect({ files, settings }).toEqual({ files: {}, settings: {} });
  });

  it('translates HTTP servers for Codex and reports what has no equivalent', async () => {
    const mcpServers = {
      web: { type: 'http', url: 'https://x.example', headers: { Authorization: 'Bearer ${T}', 'X-Key': '${K}', 'X-Plain': 'p' } },
      old: { type: 'sse', url: 'https://y.example' },
      odd: { command: 'x', args: ['${UNSET:-y}'], timeout: 5 },
    };
    const { settings, codes } = await place('codex', await layer('kit', { '.mcp.json': JSON.stringify({ mcpServers }) }));
    expect(settings['mcp_servers']).toEqual({
      web: { url: 'https://x.example', bearer_token_env_var: 'T', env_http_headers: { 'X-Key': 'K' }, http_headers: { 'X-Plain': 'p' } },
      odd: { command: 'x', args: ['${UNSET:-y}'] },
    });
    expect(codes.sort()).toEqual(['soft codex-mcp-fields-dropped', 'soft codex-mcp-unsupported', 'soft codex-mcp-variable']);
  });

  it('drops a hook type that would stop Codex from starting', async () => {
    const hooks = { Stop: [{ hooks: [{ type: 'http', url: 'x' }, { type: 'command', command: 'y' }] }], PreToolUse: [{ hooks: [{ type: 'http', url: 'x' }] }] };
    const { settings, codes } = await place('codex', await layer('kit', { 'hooks/hooks.json': JSON.stringify({ hooks }) }));
    expect(settings).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'y' }] }] } });
    expect(codes).toEqual(['soft codex-hook-dropped', 'soft codex-hook-dropped']);
  });

  it.each([
    ['a subagent without a description', { 'agents/a.md': '---\nname: a\n---\nx\n' }, 'hat-agent-invalid'],
    ['a broken .mcp.json', { '.mcp.json': '{"mcpServers": SECRET' }, 'hat-mcp-invalid'],
    ['CLAUDE_PLUGIN_ROOT in a hook', { 'hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"$CLAUDE_PLUGIN_ROOT/x"}]}]}}' }, 'plugin-root-in-hat'],
  ])('refuses %s', async (_, files, code) => {
    const { findings } = await place('claude-code', await layer('kit', files));
    expect(findings).toEqual([expect.objectContaining({ severity: 'hard', code, layer: 'kit' })]);
    expect(findings[0]!.message).not.toContain('SECRET');
  });
});
