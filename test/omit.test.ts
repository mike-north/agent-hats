import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createContentContributor } from '../src/content/index.ts';
import { compile } from '../src/core/compile.ts';
import { splitCodexRules } from '../src/core/omit.ts';
import { createPluginsContributor } from '../src/plugins/index.ts';
import type { BuildResult, OmitInput } from '../src/types.ts';
import { testCatalog } from './helpers.ts';

const BAND = [{ model: 'claude-opus-5-5', effort: 'high' }, { model: 'gpt-6.1-sol', effort: 'high' }];
const skill = (name: string, body = name) => `---\nname: ${name}\ndescription: d\n---\n${body}\n`;
const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });

async function build(layers: Record<string, object>, files: Record<string, string>, hat = 'pm', links: Record<string, string> = {}): Promise<BuildResult> {
  const repoDir = await mkdtemp(join(tmpdir(), 'hats-omit-'));
  const all = { ...files, ...Object.fromEntries(Object.entries(layers).map(([name, rest]) => [`layers/${name}/layer.json`, JSON.stringify({ name, ...rest })])) };
  for (const [path, content] of Object.entries(all)) {
    await mkdir(dirname(join(repoDir, path)), { recursive: true });
    await writeFile(join(repoDir, path), content);
  }
  for (const [path, target] of Object.entries(links)) await symlink(target, join(repoDir, path));
  return compile({ repoDir, hat, outDir: join(repoDir, 'out'), catalog: await testCatalog(), contributors: [createContentContributor(), createPluginsContributor()] });
}
const files = (r: BuildResult): string[] => r.changes.flatMap((c) => (c.type === 'write' ? [c.path] : []));
const text = (r: BuildResult, path: string): string => {
  const change = r.changes.find((c) => c.type === 'write' && c.path === path);
  return change?.type === 'write' ? (typeof change.content === 'string' ? change.content : new TextDecoder().decode(change.content)) : '';
};
const notes = (r: BuildResult, prefix: string) => r.build.findings.filter((f) => f.code.startsWith(prefix));
const pm = (omit: OmitInput, rest: object = {}) => ({ hat: true, layers: ['base'], modelBand: BAND, omit, ...rest });

const BASE: Record<string, string> = {
  'layers/base/skills/review/SKILL.md': skill('review'),
  'layers/base/skills/plan/SKILL.md': skill('plan'),
  'layers/base/skills/folder/SKILL.md': skill('other-name'),
  'layers/base/agents/scout.md': '---\nname: scout\ndescription: d\n---\nx\n',
  'layers/base/commands/go/fast.md': 'fast',
  'layers/base/.mcp.json': JSON.stringify({ mcpServers: { tools: { command: 'node' }, docs: { command: 'node' } } }),
  'layers/base/hooks/hooks.json': JSON.stringify({ hooks: { Stop: [hook('${LAYER_ROOT}/scripts/a.sh'), hook('b')] } }),
  'layers/base/rules/style.md': 'Base style.',
  'layers/base/rules/tone.md': 'Base tone. See @./style.md',
  'layers/base/plugins/notes/skills/note/SKILL.md': skill('note'),
  'layers/base/plugins/notes/.claude-plugin/plugin.json': JSON.stringify({ name: 'notes', version: '1.0.0', description: 'd' }),
  'layers/base/settings.claude-code.json': JSON.stringify({ theme: 'dark', env: { A: '1', B: '2' }, hooks: { Stop: [hook('c')] }, enabledPlugins: { 'x@market': true, 'y@other': true }, extraKnownMarketplaces: { market: { source: { source: 'github', repo: 'a/b' } } } }),
  'layers/base/settings.codex.toml': '[tui]\ntheme = "x"\n[mcp_servers.tools]\nstartup_timeout_sec = 3\n',
  'layers/base/permissions.claude-code.json': JSON.stringify({ allow: ['Read', 'Bash(ls)'], deny: ['Bash(rm:*)'] }),
  'layers/base/rules.codex.rules': '# Listing\nprefix_rule(\n  pattern = ["ls", "-l"], # (all\n  decision = "allow",\n)\nprefix_rule(pattern=["rm"], decision="forbidden")\n',
};

describe('omit', () => {
  it('leaves out each kind of item, for both hosts, and nothing else', async () => {
    const r = await build({
      base: {},
      pm: pm({
        skills: ['review', 'other-name'],
        agents: ['scout'],
        commands: ['go/fast'],
        mcpServers: ['tools'],
        plugins: ['notes@agent-hats'],
        marketplaces: ['market'],
        rules: ['style.md'],
        permissions: { 'claude-code': { allow: ['Bash(ls)'], deny: ['Bash(rm:*)'] }, codex: ['prefix_rule(pattern=["ls", "-l"], decision="allow")'] },
        settings: { 'claude-code': [['theme'], ['env', 'A']], codex: [['tui', 'theme']] },
        entries: { 'claude-code': [{ at: ['hooks', 'Stop'], value: hook('${LAYER_ROOT}/scripts/a.sh') }, { at: ['hooks', 'Stop'], value: hook('c') }] },
      }),
    }, BASE);
    expect(r.build.findings.filter((f) => f.severity === 'hard')).toEqual([]);
    const all = files(r);
    for (const gone of ['skills/review/', 'skills/folder/', 'skills/other-name/', 'agents/scout', 'commands/go/', 'style.md', 'plugins/notes', '/notes/']) expect(all.filter((p) => p.includes(gone)), gone).toEqual([]);
    for (const kept of ['.claude/skills/plan/SKILL.md', '.codex/skills/plan/SKILL.md', '.claude/rules/agent-hats/01-base/tone.md']) expect(all).toContain(kept);
    const claude = JSON.parse(text(r, '.claude/settings.json'));
    expect(claude.theme).toBeUndefined();
    expect(claude.env).toEqual({ B: '2' });
    expect(claude.hooks.Stop).toEqual([hook('b')]);
    expect(claude.enabledPlugins).toEqual({ 'y@other': true });
    expect(claude.extraKnownMarketplaces).toBeUndefined();
    expect(claude.permissions).toMatchObject({ allow: ['Read'] });
    expect(claude.permissions.deny ?? []).toEqual([]);
    expect(Object.keys(JSON.parse(text(r, '.claude/agent-hats/mcp-servers.json')).mcpServers)).toEqual(['docs']);
    const codex = text(r, '.codex/config.toml');
    expect(codex).toContain('[mcp_servers.docs]');
    expect(codex).not.toMatch(/mcp_servers\.tools|tui/);
    expect(codex).toContain('a.sh'); // Only Claude's was named.
    expect(text(r, '.codex/rules/agent-hats.rules')).toContain('"rm"');
    expect(text(r, '.codex/rules/agent-hats.rules')).not.toContain('"ls"');
    expect(text(r, '.codex/AGENTS.md')).not.toContain('Base style.');
    expect(notes(r, 'omit')).toEqual([]);
    expect(notes(r, 'rule-import-lost')).toEqual([expect.objectContaining({ layer: 'base', path: 'rules/tone.md' })]);
  });

  it("names a Codex hook by the layer's entry or the built one", async () => {
    for (const command of ['${LAYER_ROOT}/scripts/a.sh', '${CODEX_HOME}/agent-hats/content/base/scripts/a.sh']) {
      const r = await build({ base: {}, pm: pm({ entries: { codex: [{ at: ['hooks', 'Stop'], value: hook(command) }] } }) }, BASE);
      expect(text(r, '.codex/config.toml'), command).not.toContain('a.sh');
      expect(text(r, '.claude/settings.json')).toContain('a.sh');
    }
  });

  it("keeps the layer's own item, and what a layer above brings", async () => {
    const r = await build(
      { base: {}, mid: { layers: ['base'], omit: { skills: ['review', 'plan'] } }, pm: pm({}, { layers: ['mid'] }) },
      { ...BASE, 'layers/mid/skills/review/SKILL.md': skill('review', 'mid'), 'layers/pm/skills/plan/SKILL.md': skill('plan', 'pm') },
    );
    expect(text(r, '.claude/skills/review/SKILL.md')).toContain('mid');
    expect(text(r, '.claude/skills/plan/SKILL.md')).toContain('pm');
    expect(notes(r, 'omit')).toEqual([]);
    expect(notes(r, 'layer-content-replaced')).toEqual([]);
  });

  it('keeps an item the hat also gets another way, and says so; the hat itself can leave it out', async () => {
    const layers = { base: {}, mid: { layers: ['base'], omit: { skills: ['review'] } }, side: { layers: ['base'] } };
    const r = await build({ ...layers, pm: pm({}, { layers: ['mid', 'side'] }) }, BASE);
    expect(files(r)).toContain('.claude/skills/review/SKILL.md');
    expect(notes(r, 'omit')).toEqual([expect.objectContaining({ code: 'omit-still-there', severity: 'soft', layer: 'mid' })]);
    const all = await build({ ...layers, pm: pm({ skills: ['review'] }, { layers: ['mid', 'side'] }) }, BASE);
    expect(files(all)).not.toContain('.claude/skills/review/SKILL.md');
  });

  it("says so when a layer beside it brings its own of what it omits", async () => {
    const r = await build(
      { base: {}, mid: { layers: ['base'], omit: { skills: ['review'], rules: ['style.md'], permissions: { 'claude-code': { allow: ['Read'] } }, settings: { 'claude-code': [['theme']] } } }, side: {}, pm: pm({}, { layers: ['mid', 'side'] }) },
      { ...BASE, 'layers/side/skills/review/SKILL.md': skill('review', 'side'), 'layers/side/rules/style.md': 'Side.', 'layers/side/settings.claude-code.json': JSON.stringify({ theme: 'light', permissions: { allow: ['Read'] } }) },
    );
    expect(text(r, '.claude/skills/review/SKILL.md')).toContain('side');
    expect(notes(r, 'omit').map((f) => f.code)).toEqual(Array(4).fill('omit-still-there'));
  });

  it('leaves out what every path omits, each in its own words', async () => {
    const hooks = (command: string) => ({ 'claude-code': [{ at: ['hooks', 'Stop'], value: hook(command) }] });
    const r = await build({
      base: {},
      mid: { layers: ['base'], omit: { skills: ['folder'], plugins: ['x@market'], settings: { 'claude-code': [['env']] }, entries: hooks('${LAYER_ROOT}/scripts/a.sh') } },
      mid2: { layers: ['base'], omit: { skills: ['OTHER-name'], marketplaces: ['market'], settings: { 'claude-code': [['env', 'A']] }, entries: hooks('${CLAUDE_CONFIG_DIR}/agent-hats/content/base/scripts/a.sh') } },
      pm: pm({}, { layers: ['mid', 'mid2'] }),
    }, BASE);
    const claude = JSON.parse(text(r, '.claude/settings.json'));
    expect(claude.env).toEqual({ B: '2' });
    expect(claude.enabledPlugins).toEqual({ 'y@other': true });
    expect(claude.hooks.Stop.map((h: ReturnType<typeof hook>) => h.hooks[0]!.command).sort()).toEqual(['b', 'c']);
    expect(files(r).filter((p) => p.includes('other-name') || p.includes('skills/folder'))).toEqual([]);
    // mid's env stays for B, and base's marketplace for mid.
    expect(notes(r, 'omit').map((f) => [f.code, f.layer])).toEqual(expect.arrayContaining([['omit-still-there', 'mid']]));
  });

  it('takes a settings path for what comes from other files too, for that host alone', async () => {
    const r = await build({ base: {}, pm: pm({ settings: { 'claude-code': [['hooks', 'Stop'], ['permissions', 'allow'], ['env'], ['env', 'A']], codex: [['mcp_servers', 'docs'], ['plugins', 'notes@agent-hats'], ['agents', 'scout']] }, entries: { 'claude-code': [{ at: ['permissions', 'deny'], value: 'Bash(rm:*)' }] } }) }, BASE);
    const claude = JSON.parse(text(r, '.claude/settings.json'));
    expect(claude.hooks).toBeUndefined();
    expect(claude.env).toBeUndefined();
    expect([...(claude.permissions?.allow ?? []), ...(claude.permissions?.deny ?? [])]).toEqual([]);
    expect(text(r, '.claude/agent-hats/mcp-servers.json')).toContain('docs');
    expect(files(r)).toContain('.claude/agents/scout.md');
    expect(text(r, '.codex/config.toml')).not.toMatch(/docs|notes/);
    expect(text(r, '.codex/config.toml')).toContain('a.sh');
    expect(files(r).filter((p) => p.startsWith('.codex/agents/') || /^\.codex\/.*notes/.test(p))).toEqual([]);
    expect(notes(r, 'omit')).toEqual([]);
  });

  it("leaves no half of an omitted server in Codex's config", async () => {
    const r = await build({ base: {}, pm: pm({ mcpServers: ['docs'] }) }, { ...BASE, 'layers/pm/settings.codex.toml': '[mcp_servers.docs]\nenabled = false\n' });
    expect(text(r, '.codex/config.toml')).not.toContain('docs');
    expect(notes(r, 'omitted-settings-unused')).toHaveLength(1);
  });

  it('takes part of the built-in provider, and leaves the rest and what the hat sets', async () => {
    const bedrock = (aws: string) => `model_provider = "amazon-bedrock"\n[model_providers.amazon-bedrock.aws]\n${aws}\n`;
    const r = await build({ base: {}, pm: pm({ settings: { codex: [['model_providers', 'amazon-bedrock', 'aws', 'region']] } }) }, { ...BASE, 'layers/base/settings.codex.toml': bedrock('profile = "p"\nregion = "r"') });
    expect(text(r, '.codex/config.toml')).toContain('profile = "p"');
    expect(text(r, '.codex/config.toml')).not.toContain('region');
  });

  it('says nothing stays when one path omits a plugin by name and the other for each host', async () => {
    const id = 'notes@agent-hats';
    const r = await build({ base: {}, mid: { layers: ['base'], omit: { plugins: [id] } }, mid2: { layers: ['base'], omit: { settings: { 'claude-code': [['enabledPlugins', id]], codex: [['plugins', id]] } } }, pm: pm({}, { layers: ['mid', 'mid2'] }) }, BASE);
    expect(files(r).filter((p) => p.includes('notes'))).toEqual([]);
    expect(notes(r, 'omit')).toEqual([]);
  });

  it('notes what matches nothing, and does not fail', async () => {
    const r = await build({ base: {}, pm: pm({ skills: ['gone'], rules: ['gone.md'], settings: { codex: [['gone']] } }) }, BASE);
    expect(r.build.findings.filter((f) => f.severity === 'hard')).toEqual([]);
    expect(notes(r, 'omit').map((f) => f.code)).toEqual(['omit-unused', 'omit-unused', 'omit-unused']);
  });

  it('adds up with omit.local.json, which stops the build when it cannot be used', async () => {
    const local = (content: string) => build({ base: {}, pm: pm({ skills: ['plan'] }) }, { ...BASE, 'layers/pm/omit.local.json': content });
    const r = await local(JSON.stringify({ skills: ['review'] }));
    expect(files(r).filter((p) => /skills\/(plan|review)\//.test(p))).toEqual([]);
    for (const bad of ['{ secret', '{"skill":["x"]}', '{"permissions":{"claude-code":{"Bash(curl secret)":[]}}}', '{"skills":"x"}', '{"permissions":{"claude-code":{"allowed":[]}}}', '{"settings":{"claude-code":["theme"]}}', '{"entries":{"codex":[{"at":["hooks"]}]}}', '[]']) {
      const error: Error = await local(bad).then(() => new Error('built'), (e: Error) => e);
      expect(error.message, bad).toContain('omit.local.json');
      expect(error.message).not.toContain('secret');
    }
    await expect(build({ base: {}, pm: pm({}) }, { ...BASE, 'layers/pm/omit.local.json/x': '' })).rejects.toThrow('omit.local.json');
    for (const target of ['/nowhere', '/dev/null']) await expect(build({ base: {}, pm: pm({}) }, BASE, 'pm', { 'layers/pm/omit.local.json': target })).rejects.toThrow(/omit\.local\.json.*link/);
  });
});

describe('a rules file at the same path', () => {
  it('replaces the earlier one in both hosts, with a note unless a layer settles it', async () => {
    const own = { ...BASE, 'layers/side/rules/Style.md': 'Side style.' };
    const r = await build({ base: {}, side: {}, pm: pm({}, { layers: ['base', 'side'] }) }, own);
    expect(files(r).filter((p) => /style\.md$/i.test(p))).toEqual(['.claude/rules/agent-hats/02-side/Style.md']);
    expect(text(r, '.codex/AGENTS.md')).not.toContain('Base style.');
    expect(notes(r, 'layer-content-replaced')).toEqual([expect.objectContaining({ layer: 'side', path: 'rules/Style.md' })]);
    const settled = await build({ base: {}, side: {}, pm: pm({}, { layers: ['base', 'side'] }) }, { ...own, 'layers/pm/rules/style.md': 'Hat style.' });
    expect(files(settled).filter((p) => /style\.md$/i.test(p))).toEqual(['.claude/rules/agent-hats/03-pm/style.md']);
    expect(notes(settled, 'layer-content-replaced')).toEqual([]);
  });
});

it('splits Codex rules into statements without losing text', () => {
  const source = BASE['layers/base/rules.codex.rules'] + 'x = """a\n(b"""\nprefix_rule(pattern=["a)", \'(\'])  # end\n';
  const parts = splitCodexRules(source);
  expect(parts.map((p) => p.text).join('')).toBe(source);
  expect(parts.filter((p) => p.rule)).toHaveLength(4);
  expect(splitCodexRules('def f():\n  prefix_rule(pattern=["ls"])\n\n  f2()\nf()\n').filter((p) => p.rule).map((p) => p.text)).toEqual(['def f():\n  prefix_rule(pattern=["ls"])\n\n  f2()', 'f()']);
});
