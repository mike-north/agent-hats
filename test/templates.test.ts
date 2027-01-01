import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createContentContributor } from '../src/content/index.ts';
import { compile } from '../src/core/compile.ts';
import { escapeIncludes } from '../src/core/templates.ts';
import type { BuildResult } from '../src/types.ts';
import { testCatalog } from './helpers.ts';

const BAND = [{ model: 'claude-opus-5-5', effort: 'high' }, { model: 'gpt-6.1-sol', effort: 'high' }];
const GUIDE = 'Intro.\n\n## Testing\n\nRun tests.\n\n### Fast\n\nOnly some.\n\n```\n# not a heading\n```\n\n## Style\n\nBe brief.\n\n## Twice\n\n## Twice\n';
const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: d\n---\n\n${body}\n`;

async function build(files: Record<string, string>, options: { pm?: object; mid?: object; raw?: Record<string, string>; links?: Record<string, string> } = {}): Promise<BuildResult> {
  const repoDir = await mkdtemp(join(tmpdir(), 'hats-templates-'));
  const layers = { base: {}, other: {}, mid: { layers: ['base'], ...options.mid }, pm: { hat: true, layers: ['mid'], modelBand: BAND, ...options.pm } };
  const all = { 'layers/base/AGENTS.md': GUIDE, ...files, ...Object.fromEntries(Object.entries(layers).map(([name, rest]) => [`layers/${name}/layer.json`, JSON.stringify({ name, ...rest })])) };
  for (const [path, content] of Object.entries(all)) {
    await mkdir(dirname(join(repoDir, path)), { recursive: true });
    await writeFile(join(repoDir, path), content);
  }
  for (const [name, content] of Object.entries(options.raw ?? {})) await writeFile(join(repoDir, `layers/${name}/layer.json`), content);
  for (const [path, target] of Object.entries(options.links ?? {})) await symlink(target, join(repoDir, path));
  return compile({ repoDir, hat: 'pm', outDir: join(repoDir, 'out'), catalog: await testCatalog(), contributors: [createContentContributor()] });
}
const paths = (r: BuildResult) => r.changes.flatMap((c) => (c.type === 'write' ? [c.path] : []));
const text = (r: BuildResult, path: string): string => {
  const change = r.changes.find((c) => c.type === 'write' && c.path === path);
  return change?.type === 'write' ? (typeof change.content === 'string' ? change.content : new TextDecoder().decode(change.content)) : '';
};
const hard = (r: BuildResult) => r.build.findings.filter((f) => f.severity === 'hard');
const replaced = (r: BuildResult) => r.build.findings.filter((f) => f.code === 'instructions-replaced').map((f) => [f.layer, /apply: (.*?)\. To/.exec(f.message)![1]]);
const codes = (r: BuildResult) => r.build.findings.map((f) => f.code).filter((code) => /template|include/.test(code));

describe('templates', () => {
  it("put part of a layer's instructions in the hat's, without the rest", async () => {
    const r = await build({ 'layers/pm/AGENTS.md.tmpl': 'Mine.\n\n{{ include base/AGENTS.md#testing }}\n\nEnd.\n' });
    expect(hard(r)).toEqual([]);
    for (const file of ['.claude/AGENTS.md', '.codex/AGENTS.md']) {
      expect(text(r, file)).toContain('## Hat: pm\n\nMine.\n\n## Testing\n\nRun tests.\n\n### Fast\n\nOnly some.\n\n```\n# not a heading\n```\n\nEnd.\n');
      expect(text(r, file)).not.toMatch(/Intro|Be brief|Layer: base|tmpl/);
    }
    expect(r.build.findings.filter((f) => f.code === 'instructions-replaced')).toEqual([]);
  });

  it('work in skills, subagents, commands, rules and system prompts, and through another template', async () => {
    const r = await build({
      'layers/base/skills/review/SKILL.md': skill('review', '# Steps\n\nRun ${LAYER_ROOT}/scripts/a.sh'),
      'layers/base/scripts/a.sh': 'x',
      'layers/mid/skills/review/SKILL.md.tmpl': skill('review', 'Mid.\n{{ include base/skills/review/SKILL.md#Steps }}'),
      'layers/pm/skills/review/SKILL.md.tmpl': skill('review', 'Pm.\n{{include mid/skills/review/SKILL.md}}'),
      'layers/pm/skills/review/own.md.tmpl.tmpl': 'asset {{ name }}',
      'layers/pm/skills/review/x.json.tmpl': '{{ include }}',
      'layers/pm/agents/scout.md.tmpl': skill('scout', '{{ include base/AGENTS.md#Style }}'),
      'layers/pm/commands/go.md.tmpl': '{{ include base/AGENTS.md#Style }}',
      'layers/pm/rules/style.md.tmpl': '---\npaths: ["*.ts"]\n---\n{{ include base/AGENTS.md#Style }}',
      'layers/pm/system-prompt.md.tmpl': '{{ include base/AGENTS.md#Style }}',
    });
    expect(hard(r)).toEqual([]);
    expect(text(r, '.claude/skills/review/SKILL.md')).toBe(skill('review', 'Pm.\nMid.\n# Steps\n\nRun ${CLAUDE_CONFIG_DIR}/agent-hats/content/base/scripts/a.sh'));
    expect(text(r, '.codex/skills/review/SKILL.md')).toContain('${CODEX_HOME}/agent-hats/content/base/scripts/a.sh');
    expect(text(r, '.claude/skills/review/own.md.tmpl')).toBe('asset {{ name }}');
    expect(text(r, '.claude/skills/review/x.json.tmpl')).toBe('{{ include }}');
    expect(text(r, '.claude/rules/agent-hats/03-pm/style.md')).toContain('## Style\n\nBe brief.');
    for (const path of ['.claude/agents/scout.md', '.claude/commands/go.md', '.codex/agents/scout.toml', '.codex/AGENTS.md', '.codex/config.toml', '.claude/output-styles/agent-hats-pm.md']) expect(text(r, path), path).toContain('Be brief.');
    expect(paths(r).filter((p) => p.endsWith('.tmpl')).sort()).toEqual(['.claude/skills/review/own.md.tmpl', '.claude/skills/review/x.json.tmpl', '.codex/skills/review/own.md.tmpl', '.codex/skills/review/x.json.tmpl']);
    expect(codes(r)).toEqual([]);
  });

  it('stop the build when an include cannot be followed', async () => {
    const cases: [string, RegExp][] = [
      ['base/gone.md', /base has no gone\.md/],
      ['base/AGENTS.md#Gone', /no heading "Gone"; it has "Testing", "Fast", "Style"/],
      ['base/AGENTS.md#Twice', /"Twice" 2 times/],
      ['other/AGENTS.md', /doesn't build on a layer "other"; it can include from base, mid/],
      ['pm/AGENTS.codex.md', /doesn't build on a layer "pm"/],
      ['base', /isn't <layer>/],
      ['base/../pm/layer.md', /isn't a path in the layer/],
      ['base/layer.json', /only markdown/],
      ['base/link.md', /is a link/],
      ['mid/t.md.tmpl', /without|compiles to, t\.md/],
    ];
    for (const [target, message] of cases) {
      await expect(build({ 'layers/pm/AGENTS.md.tmpl': `{{ include ${target} }}` }, { links: { 'layers/base/link.md': 'AGENTS.md' } }), target).rejects.toThrow(message);
    }
    await expect(build({ 'layers/pm/rules/a.md': 'x', 'layers/pm/rules/a.md.tmpl': 'x' })).rejects.toThrow('has both rules/a.md and rules/a.md.tmpl');
    await expect(build({ 'layers/pm/settings.codex.toml.tmpl': 'x' })).rejects.toThrow("settings.codex.toml.tmpl can't be a template");
    await expect(build({}, { links: { 'layers/pm/AGENTS.md.tmpl': '../base/AGENTS.md' } })).rejects.toThrow('is a link');
    const lower = await build({ 'layers/mid/AGENTS.md.tmpl': '{{ include base/gone.md }}' });
    expect(hard(lower)).toEqual([expect.objectContaining({ code: 'invalid-template', layer: 'mid' })]);
  });

  it('end when layers build on each other in a loop', async () => {
    const r = await build({ 'layers/mid/rules/a.md.tmpl': '{{ include pm/rules/a.md }}', 'layers/pm/rules/a.md.tmpl': '{{ include mid/rules/a.md }}' }, { mid: { layers: ['pm'] } });
    expect(hard(r).map((f) => f.code)).toEqual(['layer-loop']);
  });

  it('read headings as markdown does', async () => {
    const r = await build({
      'layers/base/rules/h.md': 'One\n===\n\na\n\n---\n\n- item\n---\n\nTwo\n---\n\nb\n\n<!--\n# Not one\n-->\n\n# Three\n\nc',
      'layers/pm/rules/a.md.tmpl': '{{ include base/rules/h.md#Two }}',
      'layers/pm/rules/b.md.tmpl': '{{ include base/rules/h.md#One }}',
    });
    expect(text(r, '.claude/rules/agent-hats/03-pm/a.md')).toBe('Two\n---\n\nb\n\n<!--\n# Not one\n-->');
    const body = '# A\n\n- item\n  more\n---\n\n> quote\non\n---\n\n</details>\n---\n\nWrite `<!--` to start.\n\n<!--\n```\n-->\n\nEnd of A.';
    const odd = await build({ 'layers/base/rules/h.md': `${body}\n\n# B\n\nb`, 'layers/pm/rules/a.md.tmpl': '{{ include base/rules/h.md#A }}' });
    expect(text(odd, '.claude/rules/agent-hats/03-pm/a.md')).toBe(body);
    expect(text(r, '.claude/rules/agent-hats/03-pm/b.md')).toMatch(/^One\n===[^]*Not one\n-->$/);
  });

  it('do not hide what is wrong with a definition', async () => {
    for (const [bad, message] of [['null', 'must be an object'], ['{"name":"mid","layers":["base"],"bogus":1}', 'unknown field "bogus"']] as const) {
      const r = await build({ 'layers/pm/rules/a.md.tmpl': '{{ include base/AGENTS.md }}' }, { raw: { mid: bad } });
      expect(hard(r).map((f) => f.message).join(), bad).toContain(message);
    }
  });

  it('leave other text as it is, and note what was probably meant as an include', async () => {
    const r = await build({
      'layers/pm/rules/a.md.tmpl': 'Use {{ name }} and \\{{ include base/x.md }}.',
      'layers/pm/rules/b.md.tmpl': '{{include}} or {% include "x" %}',
      'layers/pm/rules/c.md': '{{ include base/AGENTS.md }}',
      'layers/pm/rules/d.md': 'Jinja has {{ include foo }}.',
      'layers/pm/NOTES.md.tmpl': 'x',
    });
    expect(text(r, '.claude/rules/agent-hats/03-pm/a.md')).toBe('Use {{ name }} and {{ include base/x.md }}.');
    expect(text(r, '.claude/rules/agent-hats/03-pm/c.md')).toBe('{{ include base/AGENTS.md }}');
    expect(codes(r).sort()).toEqual(['include-not-in-template', 'include-not-recognized', 'template-ignored']);
    expect(escapeIncludes('{{ x }} {{ include a/b.md }} \\{{ include a/b.md }}')).toBe('{{ x }} \\{{ include a/b.md }} \\\\{{ include a/b.md }}');
  });
});

describe('instructions of its own', () => {
  const inline = (shared: string, codex?: string) => ({ instructions: { shared, ...(codex === undefined ? {} : { codex }) } });

  it("take the place of every layer's below in the same file, and the build names what is lost", async () => {
    const none = await build({});
    expect(text(none, '.claude/AGENTS.md')).toContain('Intro.');
    expect(text(none, '.claude/CLAUDE.md')).toBe('@AGENTS.md\n');
    expect(replaced(none)).toEqual([]);

    const r = await build({ 'layers/pm/AGENTS.md': 'Mine.' }, { mid: inline('Mid.', 'Mid for Codex.') });
    expect(text(r, '.claude/AGENTS.md')).not.toMatch(/Intro|Mid/);
    expect(text(r, '.codex/AGENTS.md')).not.toMatch(/Intro|Mid\./);
    expect(text(r, '.codex/AGENTS.md')).toContain('Mid for Codex.');
    // mid had replaced base's already.
    expect(replaced(r)).toEqual([['pm', 'mid/AGENTS.md']]);
  });

  it("for one host leave the layers' shared text alone, and replace only the layers' for that host", async () => {
    const r = await build({
      'layers/base/CLAUDE.md': 'Base for Claude.',
      'layers/pm/CLAUDE.md': '@AGENTS.md\n\nMine for Claude.\n',
      'layers/pm/AGENTS.codex.md': 'Mine for Codex.',
      'layers/pm/rules/a.md': 'A rule.',
    });
    expect(text(r, '.claude/CLAUDE.md')).toBe('@AGENTS.md\n\n## Hat: pm\n\nMine for Claude.\n');
    expect(text(r, '.claude/AGENTS.md')).toContain('Intro.');
    expect(text(r, '.claude/AGENTS.md')).not.toMatch(/Mine|A rule/); // Claude Code reads rules/ itself.
    expect(text(r, '.codex/AGENTS.md')).toMatch(/Intro\.[^]*Mine for Codex\.[^]*A rule\./);
    expect(text(r, '.codex/AGENTS.md')).not.toContain('for Claude');
    expect(replaced(r)).toEqual([['pm', 'base/CLAUDE.md']]);
    // The other way round, shared text leaves the layers' text for one host alone.
    const shared = await build({ 'layers/base/CLAUDE.md': 'Base for Claude.', 'layers/pm/AGENTS.md': 'Mine.' });
    expect(text(shared, '.claude/CLAUDE.md')).toContain('Base for Claude.');
    expect(text(shared, '.claude/AGENTS.md')).not.toContain('Intro.');
  });

  it('go in once when CLAUDE.md is a copy of AGENTS.md or only points to it', async () => {
    for (const claude of ['Mine.\n', '@AGENTS.md\n', '@./AGENTS.md']) {
      const r = await build({ 'layers/pm/AGENTS.md': 'Mine.\n', 'layers/pm/CLAUDE.md': claude });
      expect(text(r, '.claude/CLAUDE.md')).toBe('@AGENTS.md\n');
      expect(text(r, '.claude/AGENTS.md')).toContain('Mine.');
    }
    const example = 'Write:\n\n```\n@AGENTS.md\n```';
    expect(text(await build({ 'layers/pm/CLAUDE.md': `${example}\n\n@AGENTS.md\n` }), '.claude/CLAUDE.md')).toBe(`@AGENTS.md\n\n## Hat: pm\n\n${example}\n`);
    const inline = '```npm test``` runs them.\n\n@AGENTS.md\n\n```\n@AGENTS.md\n```'.replaceAll('\n', '\r\n');
    expect(text(await build({ 'layers/pm/CLAUDE.md': inline }), '.claude/CLAUDE.md').match(/@AGENTS/g)).toHaveLength(2);
    const copied = await build({ 'layers/base/CLAUDE.md': GUIDE, 'layers/pm/CLAUDE.md.tmpl': '{{ include base/CLAUDE.md#Style }}' });
    expect(text(copied, '.claude/CLAUDE.md')).toContain('Be brief.');
  });

  it('in the files of before, stop the build with the new names, all at once', async () => {
    const failed = await build({
      'layers/base/instructions.md': 'x', 'layers/base/instructions.added.md': 'x', 'layers/mid/instructions.md.tmpl': 'x',
      'layers/mid/instructions.claude-code.md': 'x', 'layers/pm/instructions.codex.md.tmpl': 'x',
    }).catch((e) => e);
    expect(failed).toMatchObject({ code: 'old-instructions' });
    for (const line of ['base/instructions.md to AGENTS.md', 'base/instructions.added.md to AGENTS.added.md', 'mid/instructions.md.tmpl to AGENTS.md.tmpl', 'mid/instructions.claude-code.md to CLAUDE.md', 'pm/instructions.codex.md.tmpl to AGENTS.codex.md.tmpl']) expect(failed.message).toContain(line);
    // A shared layer's folder can be a link. A folder that is no layer can have any files.
    const elsewhere = await mkdtemp(join(tmpdir(), 'hats-elsewhere-'));
    for (const [file, content] of [['layer.json', '{"name":"linked"}'], ['instructions.md', 'x']] as const) await writeFile(join(elsewhere, file), content);
    await expect(build({}, { pm: { layers: ['mid', 'linked'] }, links: { 'layers/linked': elsewhere } })).rejects.toThrow('linked/instructions.md to AGENTS.md');
    expect(hard(await build({ 'layers/notes/instructions.md': 'x' }))).toEqual([]);
    await expect(build({ 'layers/pm/AGENTS.md.tmpl': '{{ include base/instructions.md }}' })).rejects.toThrow('is called AGENTS.md now');
  });

  it("can include what a layer's definition says inline, and say what it leaves out on purpose", async () => {
    const r = await build({ 'layers/pm/AGENTS.md.tmpl': '{{ include mid/AGENTS.md }}\nMine.' }, { mid: inline('Mid.', 'Mid for Codex.') });
    expect(text(r, '.codex/AGENTS.md')).toContain('Mid.\nMine.');
    expect(text(r, '.codex/AGENTS.md')).toContain('Mid for Codex.');
    expect(replaced(r)).toEqual([]);
    const quiet = await build({ 'layers/pm/AGENTS.md.tmpl': 'Mine.' }, { mid: inline('Mid.'), pm: { omit: { instructions: ['mid'] } } });
    expect(quiet.build.findings.filter((f) => /omit|replaced/.test(f.code))).toEqual([]);
    const bare = await build({}, { pm: { omit: { instructions: ['base'] } } });
    expect(paths(bare).filter((path) => /\/(CLAUDE|AGENTS)\.md$/.test(path))).toEqual([]);
  });

  it('are not what a session added, which replaces nothing and reaches both hosts', async () => {
    const r = await build({ 'layers/pm/AGENTS.added.md': 'Added.', 'layers/mid/AGENTS.added.md': 'Mid added.', 'layers/pm/rules/a.md': 'A rule.' });
    for (const file of ['.claude/AGENTS.md', '.codex/AGENTS.md']) {
      for (const part of ['Intro.', '## Layer: mid\n\nMid added.']) expect(text(r, file)).toContain(part);
      expect(text(r, file).trimEnd()).toMatch(/Added\.$/);
    }
    expect(replaced(r)).toEqual([]);
  });
});
