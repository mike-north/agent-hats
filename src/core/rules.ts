/**
 * Rules files: a layer's `rules/**\/*.md`, in Claude Code's rules format.
 *
 * - Claude Code reads them natively from `$CLAUDE_CONFIG_DIR/rules/`, so they're copied as written.
 *   A rule with `paths` loads only when Claude touches a matching file.
 * - Codex has no equivalent, so instructions.ts puts each rule's text in AGENTS.md, with a path scope
 *   stated in words.
 *
 * Not to be confused with `rules.codex.rules`, which holds Codex approval rules.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Finding, LoadedLayer, ResolvedProfile, RuleFile } from '../types.ts';
import { HOST_FILES, HOST_ROOT_DIR } from '../types.ts';
import { HatsError } from './errors.ts';

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Reads every `.md` file under `<layer dir>/rules/`, sorted by path. Other files are ignored, as Claude Code does. */
export async function loadRules(layerDir: string, where: string): Promise<RuleFile[]> {
  const rules: RuleFile[] = [];
  async function walk(rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(join(layerDir, rel), { withFileTypes: true });
    } catch (error) {
      if (rel === 'rules' && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        // Links aren't part of the layer's hash, so a change behind one would go unnoticed.
        throw new HatsError('invalid-rule', `${where}: ${path} is a link; put the rule file itself in the folder`, layerDir);
      }
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const content = await readFile(join(layerDir, path), 'utf8');
        rules.push({ path: path.slice('rules/'.length), content, ...parseRule(content, `${where}: ${path}`) });
      }
    }
  }
  await walk('rules');
  return rules.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function parseRule(content: string, where: string): Pick<RuleFile, 'body' | 'scope'> {
  const match = FRONTMATTER.exec(content);
  if (!match) return { body: content.trim() };
  const body = content.slice(match[0].length).trim();
  let data: unknown;
  try {
    data = parseYaml(match[1] ?? '');
  } catch (error) {
    // Claude Code would load the rule with no scope at all; say so at build time instead.
    const reason = (error as Error).message.split('\n')[0];
    throw new HatsError('invalid-rule', `${where}: frontmatter is not valid YAML (${reason}). Quote glob patterns that start with "*".`);
  }
  const paths = data !== null && typeof data === 'object' ? (data as Record<string, unknown>).paths : undefined;
  if (paths === undefined || paths === null) return { body };
  const scope = typeof paths === 'string' ? [paths] : paths;
  if (!Array.isArray(scope) || scope.some((p) => typeof p !== 'string')) {
    throw new HatsError('invalid-rule', `${where}: paths must be a string or a list of strings`);
  }
  const patterns = (scope as string[]).filter((p) => p.trim() !== '');
  return patterns.length > 0 ? { body, scope: patterns } : { body };
}

/**
 * Where a profile's rules go in the Claude root. Each layer gets a folder numbered by wearing order,
 * which keeps layers of the same name apart (a hat and a profile may share one).
 */
export function claudeRuleFiles(profile: ResolvedProfile): { path: string; content: string }[] {
  const width = Math.max(2, String(profile.layers.length).length);
  return profile.layers.flatMap((layer, i) =>
    (layer.rules ?? []).map((rule) => ({
      path: posix.join(
        HOST_ROOT_DIR['claude-code'],
        HOST_FILES['claude-code'].rulesDir,
        `${String(i + 1).padStart(width, '0')}-${layer.name}`,
        rule.path,
      ),
      content: rule.content,
    })),
  );
}

/** A layer's rules as AGENTS.md text, or '' when it has none. */
export function codexRulesText(layer: LoadedLayer): string {
  return (layer.rules ?? [])
    .filter((rule) => rule.body !== '')
    .map((rule) => {
      const scope = rule.scope
        ? `This rule applies only when you work with files matching ${rule.scope.map((p) => `\`${p}\``).join(', ')}.\n\n`
        : '';
      return `### Rule: ${rule.path.replace(/\.md$/, '')}\n\n${scope}${rule.body}`;
    })
    .join('\n\n');
}

/** Codex can't load a rule by path, so a scoped rule costs context in every session there. */
export function codexRuleFindings(profile: ResolvedProfile): Finding[] {
  return profile.layers.flatMap((layer) =>
    (layer.rules ?? [])
      .filter((rule) => rule.scope && rule.body !== '')
      .map((rule) => ({
        severity: 'soft' as const,
        code: 'rule-scope-advisory',
        message: `${layer.name}: Codex can't load rules/${rule.path} only for matching files, so its text is always in AGENTS.md with the scope in words.`,
        host: 'codex' as const,
        layer: layer.name,
        path: `rules/${rule.path}`,
      })),
  );
}
