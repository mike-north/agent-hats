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

async function layer(name: string, files: Record<string, string>, definition: object = {}, kind: 'layer' | 'hat' = 'layer'): Promise<LoadedLayer> {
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
    hat: { name: 'p', layers, inputsHash: 'x', repoDir: repo, repoConfig: {} },
    model: { model: 'm' },
    hatOutDir: '/out/p',
    rootDir: host === 'claude-code' ? '.claude' : '.codex',
  });
  const files: Record<string, string> = {};
  for (const change of result.changes ?? []) {
    if (change.type === 'write') files[change.path] = typeof change.content === 'string' ? change.content : new TextDecoder().decode(change.content);
  }
  return { files, settings: result.settings ?? {}, codes: (result.findings ?? []).map((f) => `${f.severity} ${f.code}`), findings: result.findings ?? [] };
}

describe("a layer's own content", () => {
  const everything = {
    'skills/review/SKILL.md': md('review', 'Run ${LAYER_ROOT}/scripts/x.sh.', 'disable-model-invocation: true\n'),
    'skills/review/notes.md': 'More.\n',
    'agents/deep/reader.md': md('reader', 'Read closely.'),
    'commands/git/tidy.md': 'Tidy up.\n',
    'scripts/x.sh': 'echo x\n',
    'hooks/claude.yaml': 'hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: sh "${LAYER_ROOT}/scripts/x.sh"\n',
    '.mcp.json': JSON.stringify({ mcpServers: { files: { command: 'node', args: ['$LAYER_ROOT/scripts/s.mjs'], env: { TOKEN: '${TOKEN}' } } } }),
  };

  it('goes where a user would keep it in Claude Code', async () => {
    const { files, settings, codes } = await place('claude-code', await layer('kit', everything));
    const root = '${CLAUDE_CONFIG_DIR}/agent-hats/content/kit';
    expect(codes).toEqual([]);
    expect(Object.keys(files).sort()).toEqual([
      '.claude/agent-hats/content/kit/hooks/payload-adapter',
      '.claude/agent-hats/content/kit/scripts/x.sh',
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
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'sh "${CODEX_HOME}/agent-hats/content/kit/scripts/x.sh"' }] }] },
      // Codex expands no variables here, so the path is absolute and the token is passed by name.
      mcp_servers: { files: { command: 'node', args: ['/out/p/.codex/agent-hats/content/kit/scripts/s.mjs'], env_vars: ['TOKEN'] } },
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

  it.each(['claude-code', 'codex'] as const)('goes to the later layer as a whole, hooks add up, and the build says so (%s)', async (host) => {
    const { files, settings, findings } = await place(host, await layer('one', { ...kit('first'), 'skills/s/extra.md': 'only in one\n' }), await layer('two', kit('second')));
    const all = JSON.stringify(files) + JSON.stringify({ ...settings, hooks: undefined });
    expect(all).toContain('second');
    expect(all).not.toMatch(/first|only in one/);
    expect(JSON.stringify(settings['hooks'])).toMatch(/first.*second/);
    expect(findings.map((f) => [f.severity, f.code, f.layer, f.path])).toEqual(['s', 'a', 'm'].map((n) => ['soft', 'layer-content-replaced', 'two', n]));
  });

  it("is settled without a note by the hat's own folder", async () => {
    const { files, codes } = await place('claude-code', await layer('one', kit('first')), await layer('one', kit('second'), { hat: true, layers: [], modelBand: [] }, 'hat'));
    expect(files['.claude/agents/a.md']).toContain('second');
    expect(codes).toEqual([]);
  });

  it('counts a later command against an earlier skill, which Claude Code would otherwise prefer', async () => {
    const { files } = await place('claude-code', await layer('one', { 'skills/go/SKILL.md': md('go') }), await layer('two', { 'commands/go.md': 'Go.\n' }));
    expect(Object.keys(files)).toEqual(['.claude/commands/go.md']);
  });

  it("is settled by the hat's folder even when two layers clash first", async () => {
    const { codes } = await place('claude-code', await layer('one', kit('1')), await layer('two', kit('2')), await layer('p', kit('3'), { hat: true, layers: [], modelBand: [] }, 'hat'));
    expect(codes).toEqual([]);
  });

  it('means what each host means by a name: a skill is its folder in Claude Code and its frontmatter name in Codex', async () => {
    const layers = [await layer('one', { 'skills/x/SKILL.md': md('first'), 'agents/x.md': md('ana') }), await layer('two', { 'skills/x/SKILL.md': md('second'), 'agents/x.md': md('bo/b') })];
    const claude = await place('claude-code', ...layers);
    expect(claude.codes).toEqual(['soft layer-content-replaced']);
    expect(Object.keys(claude.files).sort()).toEqual(['.claude/agents/ana.md', '.claude/agents/bo%2Fb.md', '.claude/skills/x/SKILL.md']);
    const codex = await place('codex', ...layers);
    expect(codex.codes).toEqual([]);
    expect(Object.keys(codex.files).sort()).toEqual(['.codex/agents/ana.toml', '.codex/agents/bo%2Fb.toml', '.codex/skills/first/SKILL.md', '.codex/skills/second/SKILL.md']);
  });

  it('reports two Claude Code skills that answer to one name from different folders', async () => {
    const { files, codes } = await place('claude-code', await layer('one', { 'skills/a/SKILL.md': md('Go') }), await layer('two', { 'skills/go/SKILL.md': md('go') }));
    expect(Object.keys(files)).toHaveLength(2);
    expect(codes).toEqual(['soft skill-name-shared']);
  });
});

describe('what a host cannot take', () => {
  it('accepts a comma-separated tools list, and tells Codex users it is dropped', async () => {
    const own = await layer('kit', { 'agents/a.md': md('a', 'x', 'tools: Read, Grep\npermissionMode: plan\n'), 'agents/README.md': 'Notes.\n' });
    expect((await place('claude-code', own)).codes).toEqual([]);
    const { findings } = await place('codex', own);
    expect(findings).toEqual([expect.objectContaining({ code: 'codex-agent-fields-dropped', message: expect.stringContaining('tools, permissionMode') })]);
  });

  it('leaves a whole table written for Codex in place of its own, and says so when a later layer had the item', async () => {
    const content = { 'agents/a.md': md('a'), '.mcp.json': '{"mcpServers":{"m":{"command":"shared"}}}' };
    const settings = { settings: { codex: { agents: { a: { config_file: 'x' } }, mcp_servers: { m: { command: 'own' } } } } };
    const same = await place('codex', await layer('kit', content, settings));
    expect({ files: same.files, settings: same.settings, codes: same.codes }).toEqual({ files: {}, settings: {}, codes: [] });
    const later = await place('codex', await layer('one', {}, settings), await layer('two', content));
    expect(later).toMatchObject({ files: {}, settings: {}, codes: ['soft codex-table-used', 'soft codex-table-used'] });
  });

  it('adds to a partial Codex table without overriding it', async () => {
    const own = await layer('kit', { 'agents/a.md': md('a'), '.mcp.json': '{"mcpServers":{"m":{"command":"c","args":["x"],"env":{"A":"1","B":"2"}}}}' }, { settings: { codex: { agents: { a: { description: 'x' } }, mcp_servers: { m: { startup_timeout_sec: 20, args: ['y'], env: { A: '3' } } } } } });
    const { files, settings } = await place('codex', own);
    expect(files['.codex/agents/a.toml']).toContain('description = "x"');
    expect(settings).toEqual({ agents: { a: { config_file: 'agents/a.toml' } }, mcp_servers: { m: { command: 'c', env: { B: '2' } } } });
  });

  it('refuses a partial Codex table for a server Codex cannot have, which would stop it from starting', async () => {
    const own = await layer('kit', { '.mcp.json': '{"mcpServers":{"old":{"type":"sse","url":"https://y"}}}' }, { settings: { codex: { mcp_servers: { old: { enabled: false } } } } });
    expect((await place('codex', own)).codes).toEqual(['soft codex-mcp-unsupported', 'hard codex-mcp-incomplete']);
  });

  it('keeps fields of the other transport out of a Codex server, which would stop Codex from starting', async () => {
    const mcpServers = { web: { url: 'https://x', env: { A: '1' }, args: ['a'] }, local: { command: 'c', headers: { A: '1' } } };
    const { settings, codes } = await place('codex', await layer('kit', { '.mcp.json': JSON.stringify({ mcpServers }) }));
    expect(settings).toEqual({ mcp_servers: { web: { url: 'https://x' }, local: { command: 'c' } } });
    expect(codes).toEqual(['soft codex-mcp-fields-dropped', 'soft codex-mcp-fields-dropped']);
  });

  it('rounds a hook timeout up for Codex and reports fields it ignores', async () => {
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'y', timeout: 1.5, if: 'Bash(x)' }] }] };
    const { settings, codes } = await place('codex', await layer('kit', { 'hooks/hooks.json': JSON.stringify({ hooks }) }));
    expect(settings).toMatchObject({ hooks: { Stop: [{ hooks: [{ timeout: 2 }] }] } });
    expect(codes).toEqual(['soft codex-hook-fields-ignored']);
  });

  it('reports skills Codex would skip, and files no host loads', async () => {
    const own = await layer('kit', {
      'skills/plain/SKILL.md': 'No frontmatter.\n',
      'skills/long/SKILL.md': md('n'.repeat(65)),
      'skills/empty/x.txt': 'x',
      'skills/loose.md': 'x',
      'commands/helper.sh': 'x',
      'agents/notes.md': 'x',
      'agents/README.md': 'x',
      'scripts/node_modules/z/index.js': 'x',
    });
    const shared = ['layer-dependencies-not-installed', 'layer-content-ignored', 'layer-content-ignored', 'layer-content-ignored', 'layer-skill-incomplete'];
    const sorted = (codes: string[]) => codes.map((c) => c.replace('soft ', '')).sort();
    expect(sorted((await place('claude-code', own)).codes)).toEqual([...shared].sort());
    expect(sorted((await place('codex', own)).codes)).toEqual([...shared, 'codex-skill-not-loaded', 'codex-skill-not-loaded'].sort());
  });

  it('says that LAYER_ROOT stays as it is in settings', async () => {
    const own = await layer('kit', { 'scripts/s.sh': 'x' }, { settings: { 'claude-code': { statusLine: { type: 'command', command: '${LAYER_ROOT}/scripts/s.sh' } } } });
    const { findings } = await place('claude-code', own);
    expect(findings).toEqual([expect.objectContaining({ code: 'layer-root-in-settings', message: expect.stringContaining('${CLAUDE_CONFIG_DIR}/agent-hats/content/kit') })]);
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

  it('says so when it cannot check a hook field', async () => {
    const { settings, codes } = await place('claude-code', await layer('kit', { 'hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"y","brandNew":1}]}]}}' }));
    expect(settings).toMatchObject({ hooks: { Stop: [{ hooks: [{ brandNew: 1 }] }] } });
    expect(codes).toEqual(['soft layer-hook-field-unknown']);
  });

  it('drops a hook type that would stop Codex from starting', async () => {
    const hooks = { Stop: [{ hooks: [{ type: 'http', url: 'https://x' }, { type: 'command', command: 'y' }] }], PreToolUse: [{ hooks: [{ type: 'http', url: 'https://x' }] }] };
    const { settings, codes } = await place('codex', await layer('kit', { 'hooks/hooks.json': JSON.stringify({ hooks }) }));
    expect(settings).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'y' }] }] } });
    expect(codes).toEqual(['soft codex-hook-dropped', 'soft codex-hook-dropped']);
  });

  it.each([
    ['a subagent without a description', { 'agents/a.md': '---\nname: a\n---\nx\n' }, 'layer-agent-invalid'],
    ['a broken .mcp.json', { '.mcp.json': '{"mcpServers": SECRET' }, 'layer-mcp-invalid'],
    ['a number where a server needs text', { '.mcp.json': '{"mcpServers":{"m":{"command":"x","env":{"PORT":3000}}}}' }, 'layer-mcp-invalid'],
    ['a hook without its command', { 'hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command"}]}]}}' }, 'layer-hooks-invalid'],
    ['a hook type Claude Code lacks', { 'hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"Command","command":"x"}]}]}}' }, 'layer-hooks-invalid'],
    ['a hook URL that is only a variable', { 'hooks/hooks.json': '{"hooks":{"PreToolUse":[{"hooks":[{"type":"http","url":"${HOOK_URL}"}]}]}}' }, 'layer-hooks-invalid'],
    ['a text continueOnBlock', { 'hooks/hooks.json': '{"hooks":{"PreToolUse":[{"hooks":[{"type":"prompt","prompt":"p","continueOnBlock":"yes"}]}]}}' }, 'layer-hooks-invalid'],
    ['a hook timeout of 0', { 'hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x","timeout":0}]}]}}' }, 'layer-hooks-invalid'],
    ['wrong shapes in settings.local.json', { 'settings.local.json': '{"mcpServers":[],"hooks":"SECRET"}' }, 'layer-local-invalid'],
    ['a broken server in settings.local.json', { 'settings.local.json': '{"mcpServers":{"m":{"args":["SECRET"]}}}' }, 'layer-local-invalid'],
    ['a broken hook in settings.local.json', { 'settings.local.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","x":"SECRET"}]}]}}' }, 'layer-local-invalid'],
    ['a name too long for a file', { 'agents/a.md': md('n'.repeat(300)) }, 'layer-content-name-too-long'],
    ['CLAUDE_PLUGIN_ROOT in a hook', { 'hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"$CLAUDE_PLUGIN_ROOT/x"}]}]}}' }, 'plugin-root-in-layer'],
  ])('refuses %s', async (_, files, code) => {
    const { findings } = await place('claude-code', await layer('kit', files));
    expect(findings).toEqual([expect.objectContaining({ severity: 'hard', code, layer: 'kit' })]);
    expect(findings[0]!.message).not.toContain('SECRET');
  });
});
