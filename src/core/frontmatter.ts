/** Frontmatter of rules, skills and subagents, read the way Claude Code reads it. */
import { parse as parseYaml } from 'yaml';

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Splits a markdown file. `front` is absent when there is no frontmatter block; `body` is trimmed. */
export function splitFrontmatter(content: string): { front?: string; body: string } {
  const match = FRONTMATTER.exec(content);
  if (!match) return { body: content.trim() };
  return { front: match[1] ?? '', body: content.slice(match[0].length).trim() };
}

/**
 * Parses frontmatter as Claude Code does: when strict YAML fails, plain top-level values such as
 * `paths: **\/*.ts` or `description: Style: be strict` are quoted and tried again.
 * Which values count was matched to Claude Code 2.1.358 by running it: anything it would load unscoped
 * must still fail here.
 */
export function parseFrontmatter(text: string): unknown {
  try {
    return parseYaml(text);
  } catch (error) {
    const quoted = text.replace(/^([A-Za-z_-]+):[ \t]+(.+?)[ \t]*$/gm, (line, key: string, value: string) =>
      /^(".*"|'.*')$/.test(value) || !/[{}[\]*&#!|>%@`]|: /.test(value) ? line : `${key}: ${JSON.stringify(value)}`,
    );
    try {
      return parseYaml(quoted);
    } catch {
      throw error;
    }
  }
}
