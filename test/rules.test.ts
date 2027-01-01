import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRules } from '../src/core/rules.ts';
import { build } from '../src/core/build.ts';
import { copyFixtureRepo, readTree, tempDir, testCatalog } from './helpers.ts';

const SCOPED = '---\npaths:\n  - "src/**/*.{ts,tsx}"\n  - "/*.md"\n---\n\nUse strict types.\n';

async function repoWith(files: Record<string, string>): Promise<string> {
  const repo = await copyFixtureRepo();
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  return repo;
}

const buildPm = async (repo: string, out: string) => build({ repoDir: repo, outDir: out, hat: 'pm', catalog: await testCatalog() });

describe('rules files', () => {
  it('copies each layer\'s rules into the Claude root as written, in wearing order', async () => {
    const out = await tempDir();
    const repo = await repoWith({
      'layers/baseline/rules/tone.md': 'Be brief.\n',
      'layers/product-manager/rules/code/types.md': SCOPED,
      'layers/product-manager/rules/notes.txt': 'not a rule',
      'layers/pm/rules/voice.md': 'Be warm.\n',
    });
    const result = await buildPm(repo, out);
    expect(result.failed).toBe(false);
    expect(await readTree(join(out, 'pm', '.claude', 'rules'))).toEqual({
      'agent-hats/01-baseline/tone.md': 'Be brief.\n',
      'agent-hats/03-product-manager/code/types.md': SCOPED,
      'agent-hats/04-pm/voice.md': 'Be warm.\n',
    });
  });

  it('puts rules in AGENTS.md for Codex, stating a scope Codex cannot enforce', async () => {
    const out = await tempDir();
    const repo = await repoWith({ 'layers/baseline/rules/tone.md': 'Be brief.\n', 'layers/product-manager/rules/code/types.md': SCOPED });
    const result = await buildPm(repo, out);
    const agents = await readFile(join(out, 'pm', '.codex', 'AGENTS.md'), 'utf8');
    expect(agents).toContain('### Rule: tone\n\nBe brief.');
    expect(agents).toContain(
      '### Rule: code/types\n\nThis rule applies only when you work with files matching `src/**/*.{ts,tsx}`, `/*.md`.\n\nUse strict types.',
    );
    expect(agents.indexOf('Be brief.')).toBeLessThan(agents.indexOf('## Layer: product-manager'));
    expect(agents).not.toContain('paths:');
    expect(result.build.findings.filter((f) => f.code === 'rule-scope-advisory')).toEqual([
      expect.objectContaining({ severity: 'soft', host: 'codex', layer: 'product-manager', path: 'rules/code/types.md' }),
    ]);
  });

  it('removes a deleted rule from the root on the next build', async () => {
    const out = await tempDir();
    const repo = await repoWith({ 'layers/baseline/rules/tone.md': 'Be brief.\n' });
    await buildPm(repo, out);
    await rm(join(repo, 'layers/baseline/rules'), { recursive: true });
    await buildPm(repo, out);
    expect(Object.keys(await readTree(join(out, 'pm', '.claude'))).filter((p) => p.startsWith('rules/'))).toEqual([]);
  });

  it.each([
    ['frontmatter that is not YAML', '---\npaths:\n  - **/*.ts\n---\nx\n'],
    ['a value Claude Code cannot parse', '---\ndescription: Use when editing:\npaths: "src/**"\n---\nx\n'],
    ['paths that are not strings', '---\npaths: [1]\n---\nx\n'],
  ])('refuses %s instead of loading the rule unscoped', async (_, content) => {
    const repo = await repoWith({ 'layers/baseline/rules/bad.md': content });
    const result = await buildPm(repo, await tempDir());
    expect(result.build.findings).toContainEqual(expect.objectContaining({ severity: 'hard', code: 'invalid-rule', layer: 'baseline' }));
  });

  it.each([
    ['paths: **/*.ts', ['**/*.ts']],
    ['paths: {src,lib}/**/*.ts', ['{src,lib}/**/*.ts']],
    ['description: Style: be strict\npaths:\n  - "src/**"', ['src/**']],
  ])('reads the loose YAML Claude Code accepts: %s', async (front, scope) => {
    const repo = await repoWith({ 'layers/baseline/rules/a.md': `---\n${front}\n---\nx\n` });
    expect((await loadRules(join(repo, 'layers/baseline'), 'layer baseline'))[0]).toMatchObject({ scope, body: 'x' });
  });

  it('refuses rules that is itself a link or a file', async () => {
    const repo = await repoWith({ 'shared/s.md': 'x\n', 'layers/avoid-coding/rules': 'x\n' });
    await symlink(join(repo, 'shared'), join(repo, 'layers/baseline/rules'));
    const result = await buildPm(repo, await tempDir());
    for (const layer of ['baseline', 'avoid-coding']) {
      expect(result.build.findings).toContainEqual(expect.objectContaining({ severity: 'hard', code: 'invalid-rule', layer }));
    }
  });

  it('reports an imported file that is left behind, but not a mention', async () => {
    const repo = await repoWith({ 'layers/baseline/rules/a.md': 'See @../notes.txt. Ask @someone about @scope/pkg. Also @b.md.\n', 'layers/baseline/rules/b.md': 'y\n', 'layers/baseline/notes.txt': 'n' });
    const result = await buildPm(repo, await tempDir());
    const found = result.build.findings.filter((f) => f.code === 'rule-import-not-copied');
    expect(found.map((f) => f.host)).toEqual(['claude-code', 'codex']);
    expect(found[0]!.message).toContain('imports @../notes.txt, which');
  });

  it('refuses a linked rule, whose changes the layer hash would miss', async () => {
    const repo = await repoWith({ 'layers/baseline/rules/a.md': 'x\n' });
    await symlink('a.md', join(repo, 'layers/baseline/rules/b.md'));
    const result = await buildPm(repo, await tempDir());
    expect(result.build.findings).toContainEqual(expect.objectContaining({ severity: 'hard', code: 'invalid-rule' }));
  });
});
