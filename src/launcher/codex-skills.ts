/**
 * Codex reads your own skills from ~/.agents/skills whatever CODEX_HOME is, so they would show up in
 * every hat. Its documented switch is one `[[skills.config]]` entry per SKILL.md; there is none for
 * the folder. The launcher passes those entries with -c, for one session, and writes nothing.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Codex itself looks fewer levels down than this. */
const MAX_DEPTH = 10;

const SKILLS = join('.agents', 'skills');

/** Every SKILL.md below `dir`, by real path, through links to folders. Hidden folders are skipped, as Codex does. */
async function skillFiles(dir: string, depth = 0, seen = new Set<string>()): Promise<string[]> {
  const real = await realpath(dir).catch(() => undefined);
  if (real === undefined || seen.has(real) || depth > MAX_DEPTH) return [];
  seen.add(real);
  const found: string[] = [];
  for (const name of (await readdir(real).catch(() => [])).sort()) {
    const at = join(real, name);
    if (name === 'SKILL.md') found.push(await realpath(at).catch(() => at));
    else if (!name.startsWith('.') && (await stat(at).catch(() => undefined))?.isDirectory()) found.push(...(await skillFiles(at, depth + 1, seen)));
  }
  return found;
}

/** The skill folders Codex reads for the project: from `cwd` up to the repository root. */
async function projectSkillDirs(cwd: string): Promise<string[]> {
  const dirs = [cwd];
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (dir !== cwd) dirs.push(dir);
    if (await stat(join(dir, '.git')).catch(() => undefined)) break;
    if (dirname(dir) === dir) return [join(cwd, SKILLS)]; // not in a repository
  }
  return dirs.map((dir) => join(dir, SKILLS));
}

export interface OwnSkillsOff {
  args: string[];
  notes: string[];
}

/** Codex args that turn the person's own skills off. A skill the project offers too stays on. */
export async function ownSkillsOff(options: { userHome: string; cwd: string; platform: NodeJS.Platform }): Promise<OwnSkillsOff> {
  const own = await skillFiles(join(options.userHome, SKILLS));
  if (!own.length) return { args: [], notes: [] };
  const project = new Set((await Promise.all((await projectSkillDirs(options.cwd)).map((dir) => skillFiles(dir)))).flat());
  const off = [...new Set(own)].filter((file) => !project.has(file));
  if (!off.length) return { args: [], notes: [] };
  const value = `skills.config=[${off.map((file) => `{path=${JSON.stringify(file)},enabled=false}`).join(',')}]`;
  // The longest argument the system takes: 128 KiB on Linux, and 32,767 characters in all on Windows.
  if (Buffer.byteLength(value) > (options.platform === 'win32' ? 28_000 : 120_000)) {
    return { args: [], notes: [`you have too many skills in ${join(options.userHome, SKILLS)} (${off.length}) to turn off for one session, so Codex shows them in this one.`] };
  }
  return { args: ['-c', value], notes: [] };
}
