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
import { access, lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import type { Finding, HostId, LoadedLayer, ResolvedHat, RuleFile } from '../types.ts';
import { HOST_FILES, HOST_ROOT_DIR } from '../types.ts';
import { HatsError } from './errors.ts';
import { parseFrontmatter, splitFrontmatter } from './frontmatter.ts';

/** Reads every `.md` file under `<layer dir>/rules/`, sorted by path; `templates` has the text of those that are templates. Other files are ignored, as Claude Code does. */
export async function loadRules(layerDir: string, where: string, templates: ReadonlyMap<string, string> = new Map()): Promise<RuleFile[]> {
  const rules: RuleFile[] = [];
  // Links aren't part of the layer's hash, so a change behind one would go unnoticed.
  const refuseLink = (path: string): never => {
    throw new HatsError('invalid-rule', `${where}: ${path} is a link; put the rule files themselves in the folder`, layerDir);
  };
  const top = await lstat(join(layerDir, 'rules')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (top === undefined) return rules;
  if (top.isSymbolicLink()) refuseLink('rules');
  if (!top.isDirectory()) throw new HatsError('invalid-rule', `${where}: rules must be a folder of .md files`, layerDir);
  async function walk(rel: string): Promise<void> {
    for (const entry of await readdir(join(layerDir, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) refuseLink(path);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.md(\.tmpl)?$/.test(entry.name)) {
        await add(path.replace(/\.tmpl$/, ''));
      }
    }
  }
  async function add(path: string): Promise<void> {
    const content = templates.get(path) ?? (await readFile(join(layerDir, path), 'utf8'));
    const parsed = parseRule(content, `${where}: ${path}`);
    const { lost: imports, rules: importsRules } = await relativeImports(parsed.body, join(layerDir, 'rules'), dirname(join(layerDir, path)), templates);
    rules.push({ path: path.slice('rules/'.length), content, ...parsed, ...(imports.length > 0 ? { imports } : {}), ...(importsRules.length > 0 ? { importsRules } : {}) });
  }
  await walk('rules');
  return rules.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * `@file` imports that name a real file beside the rule. Checking the file exists rules out
 * @mentions and package names. Another rule of the same layer is copied too, so it isn't lost.
 */
async function relativeImports(body: string, rulesDir: string, dir: string, templates: ReadonlyMap<string, string>): Promise<{ lost: string[]; rules: string[] }> {
  const found: string[] = [];
  const rules: string[] = [];
  for (const [, target] of body.matchAll(/(?:^|\s)@([^\s`~/][^\s`]*)/g)) {
    const path = target!.replace(/[.,;:)]+$/, '');
    const full = join(dir, path);
    if (full.endsWith('.md') && full.startsWith(rulesDir + sep)) {
      rules.push(relative(rulesDir, full).split(sep).join('/'));
      continue;
    }
    if (path !== '' && !templates.has(relative(dirname(rulesDir), full).split(sep).join('/')) && (await access(full).then(() => true, () => false))) found.push(path);
  }
  return { lost: [...new Set(found)], rules: [...new Set(rules)] };
}

function parseRule(content: string, where: string): Pick<RuleFile, 'body' | 'scope'> {
  const { front, body } = splitFrontmatter(content);
  if (front === undefined) return { body };
  let data: unknown;
  try {
    data = parseFrontmatter(front);
  } catch (error) {
    // Claude Code would load the rule with no scope at all; say so at build time instead.
    const reason = (error as Error).message.split('\n')[0];
    throw new HatsError('invalid-rule', `${where}: frontmatter is not valid YAML (${reason}). Quote list items that start with "*".`);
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
 * Where a hat's rules go in the Claude root. Each layer gets a folder numbered by wearing order,
 * which keeps files of the same name apart. The numbers don't set load order: Claude Code reads the folders in whatever order the disk lists them.
 */
export function claudeRuleFiles(hat: ResolvedHat): { path: string; content: string }[] {
  const width = Math.max(2, String(hat.layers.length).length);
  return hat.layers.flatMap((layer, i) =>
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
export function codexRulesText(layer: { rules?: LoadedLayer['rules'] | undefined }): string {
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

/** Rules files that import one of their own layer's that an omit or a replacement took out. `built` is what is left of `layers`. */
export function lostRuleImports(layers: readonly LoadedLayer[], built: readonly LoadedLayer[]): Finding[] {
  return built.flatMap((layer, i) => {
    const has = (rules: LoadedLayer['rules'], path: string): boolean => rules?.some((rule) => rule.path === path) === true;
    return (layer.rules ?? []).flatMap((rule) => {
      const lost = (rule.importsRules ?? []).filter((path) => has(layers[i]!.rules, path) && !has(layer.rules, path));
      if (lost.length === 0) return [];
      const message = `${layer.name}: rules/${rule.path} imports ${lost.map((path) => `rules/${path}`).join(', ')}, which the hat leaves out or replaces, so nothing is imported there.`;
      return [{ severity: 'soft' as const, code: 'rule-import-lost', message, layer: layer.name, path: `rules/${rule.path}` }];
    });
  });
}

/** Only rules files are copied, so any other file a rule imports by relative path isn't there to load. */
export function ruleImportFindings(hat: ResolvedHat, host: HostId): Finding[] {
  return hat.layers.flatMap((layer) =>
    (layer.rules ?? [])
      .filter((rule) => rule.imports !== undefined)
      .map((rule) => ({
        severity: 'soft' as const,
        code: 'rule-import-not-copied',
        message: `${layer.name}: rules/${rule.path} imports ${rule.imports!.map((p) => `@${p}`).join(', ')}, which isn't copied with it, so that text is lost. Put it in the rule itself.`,
        host,
        layer: layer.name,
        path: `rules/${rule.path}`,
      })),
  );
}

/** Codex can't load a rule by path, so a scoped rule costs context in every session there. */
export function codexRuleFindings(hat: ResolvedHat): Finding[] {
  return hat.layers.flatMap((layer) =>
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
