/**
 * Edits inside CLAUDE.md or AGENTS.md. The file is made of parts, each from one file of a layer. An edit goes in the
 * hat's own file when it has one there. Text of a layer below is written out in a template of the hat, which takes
 * the place of that file of every layer below and includes the parts nobody edited.
 */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ADDED_INSTRUCTIONS, AGENTS_IMPORT, composeInstructions, importLines, INSTRUCTION_FILES, withoutImport } from '../core/instructions.ts';
import { splitFrontmatter } from '../core/frontmatter.ts';
import type { ResolveOutcome } from '../core/load.ts';
import { codexRulesText } from '../core/rules.ts';
import { escapeIncludes, TEMPLATE_SUFFIX, type TemplatePart } from '../core/templates.ts';
import type { HostId } from '../types.ts';

/** One file's text in the composed one. Without `file` it is a heading, rules, or what a definition says: nothing to edit. */
interface Part {
  text: string;
  layer?: string;
  file?: string;
}

interface Hunk {
  from: number;
  to: number;
  lines: string[];
}

/** What one file of the hat becomes, and the text that changed with it in the composed file. */
export interface FileEdit {
  file: string;
  /** Null takes the file out. */
  source: string | null;
  /** Written beside it, with the same text. */
  twin?: string;
  /** Taken out, because `file` takes its place. */
  instead?: string;
  was: string;
  is: string;
}

export type Edits = { files: FileEdit[] } | { reason: string };

const NO_PLACE = 'it changes a heading, a rule or other text that no instructions file holds';

/** `path` is the composed file's name, `was` what the build wrote and `is` what it says now. */
export async function editedInstructions(options: { resolved: ResolveOutcome; hatDir: string; host: HostId; path: string; was: string; is: string }): Promise<Edits> {
  const { resolved, hatDir, host, path } = options;
  const { hat, templates } = resolved;
  const isClaudeMd = path === INSTRUCTION_FILES['claude-code'];
  // The first line of AGENTS.md names the inputs, which other changes move. CLAUDE.md has none.
  const body = (file: string): string => (isClaudeMd ? file : file.slice(file.indexOf('\n') + 1)).trim();
  const [was, is] = [body(options.was), body(options.is)];
  if (body(composeInstructions(hat, host).get(path) ?? '') !== was) return { reason: 'the hat or a layer changed since this build, so there is no telling where the edit belongs' };
  if (!isClaudeMd && options.is.split('\n')[0] !== options.was.split('\n')[0]) return { reason: 'its first line, which agent-hats writes, was changed' };
  const parts = partsFor(resolved, host, isClaudeMd);
  const next = newTexts(parts, was, is);
  if (next === undefined) return { reason: `${NO_PLACE}, or runs across two files` };

  const edited = new Map(parts.flatMap((part, i): [Part, string][] => (next.texts[i] === part.text ? [] : [[part, next.texts[i]!]])));
  if ([...edited.keys()].some((part) => part.file === undefined)) return { reason: NO_PLACE };
  const files: FileEdit[] = [];
  const below = new Map<string, Part[]>();
  let added = { was: '', is: '' };
  for (const [part, text] of edited) {
    if (part.layer !== hat.name) {
      // What sessions added to a layer is replaced together with its AGENTS.md.
      const kind = part.file === ADDED_INSTRUCTIONS ? INSTRUCTION_FILES.shared : part.file!;
      below.set(kind, [...(below.get(kind) ?? []), part]);
    } else if (part.file === ADDED_INSTRUCTIONS) added = { was: part.text, is: text };
    else {
      if (text === '' && replaces(resolved, part.file!)) {
        const file = `${part.file}${templates.parts.has(`${hat.name}/${part.file}`) ? TEMPLATE_SUFFIX : ''}`;
        return { reason: `without text of its own there, the hat would get its layers' back. If that is what you want, delete ${join(hatDir, file)}` };
      }
      const own = await ownSource(hatDir, part, text, resolved);
      if (typeof own === 'string') return { reason: own };
      files.push({ ...own, was: part.text, is: text });
    }
  }
  for (const [kind, changed] of below) {
    const all = parts.filter((part) => part.layer !== undefined && part.layer !== hat.name && (part.file === kind || (kind === INSTRUCTION_FILES.shared && part.file === ADDED_INSTRUCTIONS)));
    // An include leaves out what stands between --- lines at the top. A part with that is written out too, or it would go.
    const whole = (part: Part): boolean => splitFrontmatter(part.text).body.trim() === part.text;
    const source = all.map((part) => (edited.has(part) || !whole(part) ? escapeIncludes(edited.get(part) ?? part.text) : `{{ include ${part.layer}/${part.file} }}`)).filter(Boolean).join('\n\n');
    // With nothing in it the layers' own would come back.
    if (source === '') return { reason: `all that the layers' ${kind} files say is gone, which is not taken as a wish to remove all of it` };
    const there = await blankSource(hatDir, kind);
    if (there === undefined) return { reason: `the hat's own ${kind} is a link, or has the text of its ${INSTRUCTION_FILES.shared}` };
    files.push({ file: `${kind}${TEMPLATE_SUFFIX}`, source: `${[there.text, source].filter(Boolean).join('\n\n')}\n`, ...(there.instead === undefined ? {} : { instead: there.instead }), was: changed.map((part) => part.text).join('\n'), is: changed.map((part) => edited.get(part)!).join('\n') });
  }
  if (next.after !== '' || added.was !== added.is) {
    const before = templates.instructions.get(`${hat.name}/${ADDED_INSTRUCTIONS}`)?.trim() ?? '';
    const now = [added.was === added.is ? before : added.is, next.after].filter(Boolean).join('\n\n');
    files.push({ file: ADDED_INSTRUCTIONS, source: now === '' ? null : `${now}\n`, was: added.was, is: now });
  }
  return { files };
}

/** Whether a file of the hat keeps out text of the layers below it. */
function replaces({ hat, templates }: ResolveOutcome, file: string): boolean {
  return hat.layers.some(({ name }) => {
    if (name === hat.name || hat.omits?.drops(name, 'instructions', name)) return false;
    const text = (of: string): string => templates.instructions.get(`${name}/${of}`)?.trim() ?? '';
    if (file === INSTRUCTION_FILES.shared) return text(file) !== '' || text(ADDED_INSTRUCTIONS) !== '';
    return text(file) !== '' && (file !== INSTRUCTION_FILES['claude-code'] || text(file) !== text(INSTRUCTION_FILES.shared));
  });
}

/** What the composed file is made of, in order. Between two parts there is one empty line. */
function partsFor({ hat, templates }: ResolveOutcome, host: HostId, isClaudeMd: boolean): Part[] {
  const parts: Part[] = [];
  const push = (text: string, from: Omit<Part, 'text'> = {}): void => void (text.trim() !== '' && parts.push({ text: text.trim(), ...from }));
  if (isClaudeMd && composeInstructions(hat, host).has(INSTRUCTION_FILES.shared)) push(AGENTS_IMPORT);
  for (const layer of hat.layers) {
    const before = parts.length;
    const own = (kind: keyof typeof INSTRUCTION_FILES): void => push(layer.instructions[kind], { layer: layer.name, file: INSTRUCTION_FILES[kind] });
    if (isClaudeMd) own('claude-code');
    else {
      own('shared');
      if (host === 'codex') {
        own('codex');
        push(codexRulesText(layer));
      }
      push(layer.addedInstructions ?? '', { layer: layer.name, file: ADDED_INSTRUCTIONS });
    }
    if (parts.length > before) parts.splice(before, 0, { text: `## ${layer.kind === 'layer' ? 'Layer' : 'Hat'}: ${layer.name}` });
  }
  return parts;
}

/** Each part's text after the edit, and what follows the last. Undefined when that can't be told. */
function newTexts(parts: readonly Part[], was: string, is: string): { texts: string[]; after: string } | undefined {
  const [old, all] = [was.split('\n'), is.split('\n')];
  const at = matches(old, all);
  // What follows the last line was added. After added text it is more of that.
  const end = at[old.length - 1] === undefined || parts.at(-1)!.file === ADDED_INSTRUCTIONS ? all.length : at[old.length - 1]! + 1;
  const [now, after] = [all.slice(0, end), all.slice(end).join('\n').trim()];
  const texts: string[] = [];
  let line = 0;
  let start = 0;
  for (const [i, part] of parts.entries()) {
    const gap = line + part.text.split('\n').length;
    let [end, next]: [number, number] = [now.length, now.length];
    if (i < parts.length - 1) {
      if (at[gap] !== undefined) [end, next] = [at[gap]!, at[gap]! + 1];
      else if (at[gap - 1] !== undefined) end = next = at[gap - 1]! + 1;
      else if (at[gap + 1] !== undefined) end = next = at[gap + 1]!;
      else return undefined;
    }
    texts.push(now.slice(start, end).join('\n').trim());
    [line, start] = [gap + 1, next];
  }
  // Text put right under a heading belongs to what is under it.
  for (const [i, part] of parts.entries()) {
    const text = texts[i]!;
    if (part.file !== undefined || parts[i + 1]?.file === undefined || !text.startsWith(`${part.text}\n`)) continue;
    texts[i + 1] = [text.slice(part.text.length).trim(), texts[i + 1]!].filter(Boolean).join('\n\n');
    texts[i] = part.text;
  }
  return { texts, after };
}

/** The hat's own file with a part's new text, or why it can't have that. */
async function ownSource(hatDir: string, part: Part, text: string, { hat, templates }: ResolveOutcome): Promise<Pick<FileEdit, 'file' | 'source' | 'twin'> | string> {
  const template = templates.parts.get(`${hat.name}/${part.file}`);
  const file = template === undefined ? part.file! : `${part.file}${TEMPLATE_SUFFIX}`;
  const plain = async (name: string): Promise<string | undefined> => ((await lstat(join(hatDir, name)).catch(() => undefined))?.isFile() ? readFile(join(hatDir, name), 'utf8') : undefined);
  const now = await plain(file);
  if (now === undefined) return `${part.file} in the hat can't be edited from here: it is a link, or its definition has that text`;
  const pieces = part.file === INSTRUCTION_FILES['claude-code'] ? importsApart(template ?? [{ text: now }]) : (template ?? [{ text: now }]);
  const compiled = pieces?.map((piece) => piece.text).join('');
  if (pieces === undefined || compiled!.trim() !== part.text) return `part of that text is in the hat's definition, or ${file} brings it in a way that can't be edited from here`;
  const source = rewrite(pieces, compiled!, text, template === undefined ? (value) => value : escapeIncludes);
  // A CLAUDE.md with the same text counts once. Edited apart, Claude would get the old text beside the new.
  const other = INSTRUCTION_FILES['claude-code'];
  if (part.file !== INSTRUCTION_FILES.shared || templates.instructions.get(`${hat.name}/${other}`)?.trim() !== part.text) return { file, source };
  const twin = template === undefined ? other : `${other}${TEMPLATE_SUFFIX}`;
  if ((await lstat(join(hatDir, twin)).catch(() => undefined))?.isSymbolicLink()) return { file, source };
  return (await plain(twin)) === now ? { file, source, twin } : `the hat's ${other} has the same text in another form; change both there`;
}

/** What the hat has under a name that gave no text of its own, such as a CLAUDE.md that only imports AGENTS.md. Undefined when that can't be replaced. */
async function blankSource(hatDir: string, kind: string): Promise<{ text: string; instead?: string } | undefined> {
  for (const name of [kind, `${kind}${TEMPLATE_SUFFIX}`]) {
    const info = await lstat(join(hatDir, name)).catch(() => undefined);
    if (info === undefined) continue;
    const text = info.isFile() ? (await readFile(join(hatDir, name), 'utf8')).trim() : undefined;
    if (text === undefined || withoutImport(text) !== '') return undefined;
    return { text, ...(name === kind ? { instead: kind } : {}) };
  }
  return { text: '' };
}

/** The pieces of a CLAUDE.md with each line that imports AGENTS.md as a piece of its own, which compiles to nothing. */
function importsApart(pieces: readonly TemplatePart[]): TemplatePart[] | undefined {
  const all = pieces.map((piece) => piece.text).join('');
  const imports = importLines(all);
  const ranges: { from: number; to: number }[] = [];
  let at = 0;
  for (const [i, line] of all.split('\n').entries()) {
    const to = Math.min(at + line.length + 1, all.length);
    if (imports.has(i)) ranges.push({ from: at, to });
    at = to;
  }
  const out: TemplatePart[] = [];
  at = 0;
  for (const piece of pieces) {
    const [start, end] = [at, at + piece.text.length];
    at = end;
    const inside = ranges.filter(({ from, to }) => from < end && to > start);
    if (inside.length === 0) {
      out.push(piece);
      continue;
    }
    if (piece.include !== undefined || inside.some(({ from, to }) => from < start || to > end)) return undefined;
    let done = start;
    for (const { from, to } of inside) {
      out.push({ text: all.slice(done, from) }, { text: '', include: all.slice(from, to) });
      done = to;
    }
    out.push({ text: all.slice(done, end) });
  }
  return out;
}

/** A source whose compiled text is `to`. An include stays when nothing in it was edited, else its text is written out. */
function rewrite(pieces: readonly TemplatePart[], compiled: string, to: string, written: (text: string) => string): string {
  const lead = compiled.length - compiled.trimStart().length;
  const old = compiled.trim();
  const tail = compiled.slice(lead + old.length).indexOf('\n');
  const all = tail < 0 ? `${compiled}\n` : compiled;
  const starts = [lead];
  for (const line of old.split('\n')) starts.push(starts.at(-1)! + line.length + 1);
  // Spaces after the last line go with it.
  starts[starts.length - 1] = tail < 0 ? all.length : lead + old.length + tail + 1;
  const hunks = hunksOf(old.split('\n'), to === '' ? [] : to.split('\n')).map(({ from, to, lines }) => ({ from: starts[from]!, to: starts[to]!, text: lines.map((line) => `${line}\n`).join('') }));

  const kept: { from: number; to: number; source: string }[] = [];
  let at = 0;
  for (const piece of pieces) {
    const [from, to] = [at, at + piece.text.length];
    at = to;
    if (piece.include !== undefined && !hunks.some((h) => (h.from < to && h.to > from) || (h.from > from && h.to < to) || (from === to && h.from < from && h.to > from))) kept.push({ from, to, source: piece.include });
  }
  let out = '';
  let done = 0;
  const copy = (to: number): void => {
    while (kept[0] !== undefined && kept[0].to <= to) {
      const { from, to: end, source } = kept.shift()!;
      out += written(all.slice(done, from)) + source;
      done = end;
    }
    out += written(all.slice(done, to));
    done = to;
  };
  for (const hunk of hunks) {
    copy(hunk.from);
    out += written(hunk.text);
    done = hunk.to;
  }
  copy(all.length);
  return `${out.trimEnd()}\n`;
}

/** For each old line, the new line it became, when it is the same one. */
function matches(old: readonly string[], now: readonly string[]): (number | undefined)[] {
  const at: (number | undefined)[] = Array.from({ length: old.length });
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) at[start] = start++;
  let [a, b] = [old.length, now.length];
  while (a > start && b > start && old[a - 1] === now[b - 1]) at[--a] = --b;
  const [n, m] = [a - start, b - start];
  if (n * m > 4_000_000) return at; // Then all between counts as one edit.
  const longest = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) longest[i]![j] = old[start + i] === now[start + j] ? longest[i + 1]![j + 1]! + 1 : Math.max(longest[i + 1]![j]!, longest[i]![j + 1]!);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (old[start + i] === now[start + j]) at[start + i++] = start + j++;
    else if (longest[i + 1]![j]! >= longest[i]![j + 1]!) i++;
    else j++;
  }
  return at;
}

function hunksOf(old: readonly string[], now: readonly string[]): Hunk[] {
  const at = matches(old, now);
  const hunks: Hunk[] = [];
  let [from, next] = [0, 0];
  for (let i = 0; i <= old.length; i++) {
    const to = i === old.length ? now.length : at[i];
    if (to === undefined) continue;
    if (i > from || to > next) hunks.push({ from, to: i, lines: now.slice(next, to) });
    [from, next] = [i + 1, to + 1];
  }
  return hunks;
}

/** Whether a build has the new lines of an edit, and not those it took out of the file as it was. Other changes can add more. */
export function hasEdit(built: string, file: string, edit: Pick<FileEdit, 'was' | 'is'>): boolean {
  const count = (text: string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const line of text.split('\n').map((l) => l.trim())) if (line !== '') counts.set(line, (counts.get(line) ?? 0) + 1);
    return counts;
  };
  const [has, before, old, now] = [count(built), count(file), count(edit.was), count(edit.is)];
  const of = (counts: Map<string, number>, line: string): number => counts.get(line) ?? 0;
  return [...now].every(([line, n]) => of(has, line) >= n) && [...old].every(([line, n]) => of(now, line) >= n || of(has, line) <= of(before, line) - n + of(now, line));
}
