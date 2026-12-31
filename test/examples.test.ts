/** The example hats repo (examples/pm-and-reviewer) builds for both hosts with every contributor. */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildAll } from '../src/core/build.ts';
import { DEFAULT_CATALOG } from '../src/core/catalog.ts';
import { defaultContributors } from '../src/contributors.ts';
import { tempDir } from './helpers.ts';

const REPO = resolve(fileURLToPath(new URL('../examples/pm-and-reviewer', import.meta.url)));

describe('example profiles', () => {
  it('builds pm and code-reviewer for Claude Code and Codex', async () => {
    const out = await tempDir();
    const results = await buildAll({ repoDir: REPO, outDir: out, catalog: DEFAULT_CATALOG, contributors: await defaultContributors(), profiles: [] });
    expect(results.map((r) => r.profile).sort()).toEqual(['code-reviewer', 'pm']);
    for (const r of results) {
      expect(r.failed, JSON.stringify(r.build.findings)).toBe(false);
      expect(r.build.hosts['claude-code'].status).toBe('built');
      expect(r.build.hosts.codex.status).toBe('built');
      // Codex runs the guard only once its hooks are trusted (decision 6), and has no `tools` for a subagent.
      expect(r.build.findings.map((f) => f.code)).toEqual([
        'subagent-guard-needs-codex-trust',
        ...(r.profile === 'code-reviewer' ? ['codex-agent-fields-dropped'] : []),
      ]);
      expect(Object.keys(r.build.inputs.marketplaces)).toEqual(['hats-examples']);
    }

    const pm = JSON.parse(await readFile(join(out, 'pm', '.claude', 'settings.json'), 'utf8'));
    expect(pm.permissions.deny).toContain('Bash(pnpm test:*)');
    expect(pm.permissions.allow).toEqual(['Edit(/docs/**)', 'Edit(/specs/**)']);
    expect(await readFile(join(out, 'pm', '.codex', 'rules', 'agent-hats.rules'), 'utf8')).toContain('decision="forbidden"');

    const reviewer = await readFile(join(out, 'code-reviewer', '.codex', 'config.toml'), 'utf8');
    expect(reviewer).toContain('[plugins."review-kit@hats-examples"]');
    expect(await readFile(join(out, 'code-reviewer', '.codex', 'agents', 'reviewer.toml'), 'utf8')).toContain('developer_instructions');
    expect(await readFile(join(out, 'pm', '.codex', 'skills', 'write-spec', 'SKILL.md'), 'utf8')).toBe(await readFile(join(out, 'pm', '.claude', 'skills', 'write-spec', 'SKILL.md'), 'utf8'));
    const rules = JSON.parse(await readFile(join(out, 'code-reviewer', '.claude', 'agent-hats', 'subagent-guard.rules.json'), 'utf8'));
    expect(Object.keys(rules.types)).toContain('reviewer');
    // The code-review hat's rules file: native in Claude Code, part of AGENTS.md in Codex.
    const severity = 'Label every review finding as fixed-in-PR';
    const ruleFile = results.find((r) => r.profile === 'code-reviewer')!.changes.find((c) => c.path.endsWith('-code-review/severity.md'));
    expect(ruleFile?.path).toMatch(/^\.claude\/rules\/agent-hats\/\d\d-code-review\/severity\.md$/);
    expect(await readFile(join(out, 'code-reviewer', '.codex', 'AGENTS.md'), 'utf8')).toContain(severity);
    const build = results.find((r) => r.profile === 'code-reviewer')!.build;
    const claude = build.hosts['claude-code'];
    expect(claude.status === 'built' && claude.launch.pluginDirs).toEqual([
      '.claude/agent-hats/plugins/hats-examples/bug-handoff',
      '.claude/agent-hats/plugins/hats-examples/review-kit',
      '.claude/agent-hats/plugins/agent-hats/pr-summary',
    ]);
  });
});
