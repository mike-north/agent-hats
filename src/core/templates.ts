/**
 * Template files: a layer's markdown file named `<file>.md.tmpl` is compiled to `<file>.md`; any other is
 * taken as it is. There is one instruction, which puts in text of a layer below:
 *
 *   {{ include <layer>/<path> }}            the whole file, without its frontmatter
 *   {{ include <layer>/<path>#<Heading> }}  that heading and what is under it
 *
 * `\{{ include ... }}` is the same text, written out. Anything else in braces is text too.
 */
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { Finding } from '../types.ts';
import { LAYER_ROOT_REF } from '../content/paths.ts';
import { HatsError } from './errors.ts';
import { splitFrontmatter } from './frontmatter.ts';
import { OLD_INSTRUCTION_FILES } from './instructions.ts';

export const TEMPLATE_SUFFIX = '.tmpl';
/** `x.md.tmpl.tmpl` is for a layer that ships a template of its own: it compiles to `x.md.tmpl`. */
const TEMPLATE = /\.(md|tmpl)\.tmpl$/;
export const isTemplate = (path: string): boolean => TEMPLATE.test(path);

/** What can hold templates. An embedded plugin is taken whole, and hooks/ and scripts/ hold programs. */
const FOLDERS = ['rules', 'skills', 'agents', 'commands'];
const CONTENT = /^(skills|agents|commands)\//;
const TOP = /^(AGENTS(\.codex)?|CLAUDE|system-prompt(\.(claude-code|codex))?)\.md$/;
const INSTRUCTIONS = /^(AGENTS(\.(codex|added))?|CLAUDE)\.md$/;
/** Files a layer is read from that can't be templates. Skipping one silently would lose it. */
const NOT_MARKDOWN = /^(layer\..*|settings\..*|permissions\..*|rules\.codex\..*|subagents\.json|omit\.local\.json|\.mcp\.json|hooks\/(hooks\.json|claude\.yaml))\.tmpl$/;

const INCLUDE = /(\\?)\{\{[ \t]*include[ \t]+([^{}\r\n]*?)[ \t]*\}\}/g;
/** Text written so that a template has it as it is. */
export const escapeIncludes = (text: string): string => text.replace(INCLUDE, (match) => match.replace('{{', '\\{{'));

/** What a template compiles to when it includes nothing, else undefined. */
export function literalText(text: string): string | undefined {
  return [...text.matchAll(INCLUDE)].every((match) => match[1] === '\\') ? text.replace(INCLUDE, (match) => match.slice(1)) : undefined;
}

/** Something in braces that was probably meant as one. */
const NEARLY = /\{\{[^{}\r\n]*\binclude[sd]?\b[^{}\r\n]*(?:\}\}?)?|\{%[^\r\n]*\binclude\b/i;

/** A piece of a template: what it compiles to and, for an include, how that is written. */
export interface TemplatePart {
  text: string;
  include?: string;
}

interface From {
  name: string;
  dir: string;
}

/** Compiles the templates of a hat's layers. */
export class Templates {
  /** What to report once the layers are loaded. */
  readonly notes: Finding[] = [];
  /**
   * Each layer's instructions by file, such as `base/AGENTS.md`, with what its definition says inline.
   * An include of one of these gives all of it, wherever it was written.
   */
  readonly instructions = new Map<string, string>();
  /** The pieces of each layer's instructions that are templates, by `<layer>/<file>`. */
  readonly parts = new Map<string, TemplatePart[]>();
  /** The instructions that a layer's own include, as `<layer>/<its file> <other layer>/<file>`. */
  readonly included = new Set<string>();
  /** Layers that couldn't be loaded. That stops the build by itself, so an include from one says nothing more. */
  readonly broken = new Set<string>();
  readonly #others: boolean;
  readonly #dirOf: (layer: string) => string;
  readonly #below: ReadonlyMap<string, readonly string[]>;

  /** `below` has everything each layer builds on, by the time the layer is compiled. Without other layers, an include is left out unchecked. */
  constructor(dirOf?: (layer: string) => string, below: ReadonlyMap<string, readonly string[]> = new Map()) {
    this.#others = dirOf !== undefined;
    this.#dirOf = dirOf ?? String;
    this.#below = below;
  }

  #note(layer: string, code: string, path: string, message: string): void {
    this.notes.push({ severity: 'soft', code, message: `${layer}: ${message}`, layer, path });
  }

  /** Every template of a layer, compiled, by the path it stands for. */
  async compile(layer: From): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const files = await markdownFiles(layer);
    for (const entry of await readdir(layer.dir)) {
      if (isTemplate(entry) && !files.includes(entry)) this.#note(layer.name, 'template-ignored', entry, `${entry} isn't a file a layer is read from`);
    }
    const plain = new Set(files.filter((path) => !isTemplate(path)).map((path) => path.toLowerCase()));
    for (const path of files) {
      if (!isTemplate(path)) {
        // Only a note when it names a layer it could take from: a skill can be about includes.
        for (const [, literal, target] of (await readFile(join(layer.dir, path), 'utf8')).matchAll(INCLUDE)) {
          if (literal === '' && this.#below.get(layer.name)?.includes(target!.split('/')[0]!)) {
            this.#note(layer.name, 'include-not-in-template', path, `${path} has {{ include ${target} }}, which stays as text because the file isn't a template; name it ${path}${TEMPLATE_SUFFIX}`);
          }
        }
        continue;
      }
      const to = path.slice(0, -TEMPLATE_SUFFIX.length);
      if (plain.has(to.toLowerCase())) throw bothForms(layer, to);
      if (path.startsWith('skills/') && to.endsWith('.md') && [...(await readFile(join(layer.dir, path), 'utf8')).matchAll(INCLUDE)].length === 0) {
        this.#note(layer.name, 'template-without-include', path, `${path} has no include, so all that changes is its name; to ship a file with that name, call it ${path}${TEMPLATE_SUFFIX}`);
      }
      out.set(to, await this.#compile(layer, to, CONTENT.test(path), []));
    }
    return out;
  }

  async #compile(layer: From, path: string, content: boolean, chain: readonly string[]): Promise<string> {
    const source = `${path}${TEMPLATE_SUFFIX}`;
    const here = `${layer.name}/${path}`;
    const text = await readFile(join(layer.dir, source), 'utf8');
    const fail = (message: string): never => {
      throw new HatsError('invalid-template', `layer "${layer.name}": ${source}: ${message}`, layer.dir);
    };
    if (chain.includes(here)) return fail(`includes itself: ${[...chain.slice(chain.indexOf(here)), here].join(' -> ')}`);
    const parts: TemplatePart[] = [];
    let rest = '';
    let at = 0;
    for (const match of text.matchAll(INCLUDE)) {
      const between = text.slice(at, match.index);
      parts.push({ text: between });
      rest += `${between} `;
      at = match.index + match[0].length;
      if (match[1] === '\\') parts.push({ text: match[0].slice(1) });
      else if (this.#others) parts.push({ text: await this.#include(layer, match[2]!, content, [...chain, here], fail), include: match[0] });
    }
    parts.push({ text: text.slice(at) });
    if (chain.length === 0 && INSTRUCTIONS.test(path)) this.parts.set(here, parts);
    rest += text.slice(at);
    const nearly = chain.length === 0 ? NEARLY.exec(rest)?.[0] : undefined;
    if (nearly !== undefined) {
      this.#note(layer.name, 'include-not-recognized', source, `${source} has "${nearly.slice(0, 80)}", which stays as text. An include is written {{ include <layer>/<path>#<Heading> }}`);
    }
    return parts.map((part) => part.text).join('');
  }

  async #include(layer: From, target: string, content: boolean, chain: readonly string[], fail: (message: string) => never): Promise<string> {
    const [, name, path, heading] = /^([^/#]+)\/([^#]+?)[ \t]*(?:#(.*))?$/.exec(target) ?? fail(`"${target}" isn't <layer>/<path>#<Heading>, with the heading optional`);
    const below = this.#below.get(layer.name) ?? [];
    if (!below.includes(name!)) {
      // What a broken layer builds on isn't always known.
      if (below.some((layer) => this.broken.has(layer))) return '';
      const can = below.length > 0 ? `it can include from ${below.join(', ')}` : 'it builds on none';
      fail(`includes ${target}, but ${layer.name} doesn't build on a layer "${name}"; ${can}`);
    }
    if (this.broken.has(name!)) return '';
    if (path!.endsWith(TEMPLATE_SUFFIX) && !path!.endsWith(`.md${TEMPLATE_SUFFIX}`)) fail(`includes ${target}; only markdown files can be included`);
    if (path!.endsWith(TEMPLATE_SUFFIX)) fail(`includes ${target}; name it by what it compiles to, ${path!.slice(0, -TEMPLATE_SUFFIX.length)}`);
    if (!path!.endsWith('.md')) fail(`includes ${target}; only markdown files can be included`);
    // These aren't part of the layer's hash, so a change there would go unnoticed.
    if (posix.normalize(path!) !== path || path!.startsWith('/') || path!.includes('\\') || /^\.\.(\/|$)|^out\/|(^|\/)(node_modules|\.git)\//.test(path!)) fail(`includes ${target}, which isn't a path in the layer`);

    const renamed = OLD_INSTRUCTION_FILES[path!];
    if (renamed !== undefined) fail(`includes ${target}; that file is called ${renamed} now`);
    if (INSTRUCTIONS.test(path!)) {
      const [by, file] = [chain[0]!.slice(0, chain[0]!.indexOf('/')), chain[0]!.slice(chain[0]!.indexOf('/') + 1)];
      if (INSTRUCTIONS.test(file)) this.included.add(`${by}/${file} ${name}/${path}`);
      const text = this.instructions.get(`${name}/${path}`) ?? fail(`includes ${target}, but ${name} has no ${path}`);
      return this.#part(name!, splitFrontmatter(text).body, content, chain, heading, (message) => fail(`includes ${target}, but ${message}`));
    }

    const from = { name: name!, dir: this.#dirOf(name!) };
    const [asIs, template] = [await isOwnFile(from, path!, fail), await isOwnFile(from, `${path}${TEMPLATE_SUFFIX}`, fail)];
    if (asIs && template) throw bothForms(from, path!);
    if (!asIs && !template) fail(`includes ${target}, but ${name} has no ${path}`);
    const text = template ? await this.#compile(from, path!, content, chain) : await readFile(join(from.dir, path!), 'utf8');
    return this.#part(name!, splitFrontmatter(text).body, content, chain, heading, (message) => fail(`includes ${target}, but ${message}`));
  }

  #part(from: string, text: string, content: boolean, chain: readonly string[], heading: string | undefined, fail: (message: string) => never): string {
    // It means the folder of the layer that wrote it.
    const own = content ? text.replace(LAYER_ROOT_REF, () => `\${LAYER_ROOT:${from}}`) : text;
    const part = heading === undefined ? own.trim() : section(own, heading.trim(), fail);
    if (!content && part.search(LAYER_ROOT_REF) >= 0) {
      const [, by, path] = /^([^/]+)\/(.*)$/.exec(chain[0]!)!;
      this.#note(by!, 'layer-root-not-replaced', path!, `${path} includes text from ${from} with \${LAYER_ROOT}, which is replaced only in skills, subagents and commands, so it stays as text`);
    }
    return part;
  }
}

const bothForms = (layer: From, path: string): HatsError =>
  new HatsError('invalid-template', `layer "${layer.name}": has both ${path} and ${path}${TEMPLATE_SUFFIX}; keep one`, layer.dir);

/** A regular file of the layer, reached through no link. */
async function isOwnFile(layer: From, path: string, fail: (message: string) => never): Promise<boolean> {
  const full = join(layer.dir, path);
  const info = await lstat(full).catch(() => undefined);
  if (info === undefined) return false;
  if (!info.isFile() || (await realpath(full)) !== join(await realpath(layer.dir), path)) fail(`includes ${layer.name}/${path}, which is a link, a folder, or written in another case`);
  return true;
}

/** A layer's markdown files that can be templates, and its templates. */
async function markdownFiles(layer: From): Promise<string[]> {
  const files: string[] = [];
  const refuse = (path: string, why: string): never => {
    throw new HatsError('invalid-template', `layer "${layer.name}": ${path} ${why}`, layer.dir);
  };
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(layer.dir, rel), { withFileTypes: true })) {
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const top = rel === '';
      if (NOT_MARKDOWN.test(path)) refuse(path, "can't be a template; only markdown files can");
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git' && (!top || FOLDERS.includes(entry.name))) await walk(path);
        else if (path === 'hooks') for (const name of await readdir(join(layer.dir, path))) if (NOT_MARKDOWN.test(`hooks/${name}`)) refuse(`hooks/${name}`, "can't be a template; only markdown files can");
      } else if (isTemplate(path) ? !top || TOP.test(path.slice(0, -TEMPLATE_SUFFIX.length)) : path.endsWith('.md') && (!top || TOP.test(path))) {
        if (entry.isFile()) files.push(path);
        else if (isTemplate(path)) refuse(path, 'is a link; put the template itself in the folder');
      } else if (!top && isTemplate(`${path}${TEMPLATE_SUFFIX}`) && entry.isFile()) files.push(path); // x.md.tmpl.tmpl's other form.
    }
  };
  await walk('');
  return files.sort();
}

/** A heading's line and everything up to the next heading of its level or above. */
function section(text: string, heading: string, fail: (message: string) => never): string {
  const lines = text.split(/\r?\n/);
  const headings: { line: number; level: number; title: string }[] = [];
  let fence: string | undefined;
  let comment = false;
  for (const [line, content] of lines.entries()) {
    if (fence === undefined && (comment || /^ {0,3}<!--/.test(content))) {
      comment = !content.includes('-->');
      continue;
    }
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    if (mark) {
      if (fence === undefined) fence = mark[1];
      else if (mark[1]!.startsWith(fence) && mark[2]!.trim() === '') fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const before = lines[line - 1] ?? '';
    const under = /^ {0,3}(=+|-+)[ \t]*$/.exec(content);
    // One line of text by itself, underlined. Under anything else, dashes are a rule, a table or part of a list.
    if (under && (lines[line - 2] ?? '').trim() === '' && /^ {0,3}\S/.test(before) && !/^ {0,3}([#>|<]|[*+-][ \t]|\d+[.)][ \t]|`{3}|~{3}|[-=*_]+[ \t]*$)/.test(before)) {
      headings.push({ line: line - 1, level: under[1]!.startsWith('=') ? 1 : 2, title: before.trim() });
      continue;
    }
    const found = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(content);
    if (found) headings.push({ line, level: found[1]!.length, title: (found[2] ?? '').trim() });
  }
  const named = headings.filter((h) => h.title.toLowerCase() === heading.toLowerCase());
  if (named.length === 0) fail(`that file has no heading "${heading}"${headings.length > 0 ? `; it has ${headings.map((h) => `"${h.title}"`).join(', ')}` : ''}`);
  if (named.length > 1) fail(`that file has the heading "${heading}" ${named.length} times`);
  const start = named[0]!;
  const end = headings.find((h) => h.line > start.line && h.level <= start.level)?.line;
  return lines.slice(start.line, end).join('\n').trim();
}
