/**
 * Codex reads your own skills from ~/.agents/skills whatever CODEX_HOME is, so they would show up in
 * every hat. Its documented switch is one `[[skills.config]]` entry per SKILL.md; there is none for
 * the folder. The launcher passes those entries with -c, for one session, and writes nothing.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

/** Codex itself looks fewer levels down than this. */
const MAX_DEPTH = 10;
/** Linked-in folders can be any size; past this many the launch would become slow. */
const MAX_FOLDERS = 5_000;

const OWN = join('.agents', 'skills');

/** Every SKILL.md below `dir`, by real path, through links to folders. Hidden folders are skipped, as Codex does. */
async function skillFiles(dir: string, seen = new Set<string>(), depth = 0): Promise<string[]> {
  const real = await realpath(dir).catch(() => undefined);
  if (real === undefined || seen.has(real) || depth > MAX_DEPTH || seen.size >= MAX_FOLDERS) return [];
  seen.add(real);
  const found: string[] = [];
  for (const name of (await readdir(real).catch(() => [])).sort()) {
    const at = join(real, name);
    if (name === 'SKILL.md') found.push(await realpath(at).catch(() => at));
    else if (!name.startsWith('.') && (await stat(at).catch(() => undefined))?.isDirectory()) found.push(...(await skillFiles(at, seen, depth + 1)));
  }
  return found;
}

/** The folders the session may run in: the launch's, and any the args give Codex with -C or --cd, which Codex takes from the real one. */
async function workingDirs(cwd: string, args: readonly string[]): Promise<string[]> {
  const starts = [cwd, await realpath(cwd).catch(() => cwd)];
  const dirs = [...starts];
  args.forEach((arg, i) => {
    const value = arg === '-C' || arg === '--cd' ? args[i + 1] : /^(?:--cd=|-C=?)(.+)$/s.exec(arg)?.[1];
    if (value) dirs.push(...starts.map((start) => resolve(start, value)));
  });
  return dirs;
}

/**
 * Every folder that could hold skills for the project. Codex stops at the project's root, which
 * settings can change; going all the way up can only leave a skill on that Codex wouldn't have read.
 * The person's home is left out: skills there are theirs, even when the home is a repository.
 */
async function projectSkillDirs(dirs: readonly string[], userHome: string): Promise<string[]> {
  const home = await realpath(userHome).catch(() => userHome);
  const folders = new Set<string>();
  for (const start of dirs) {
    for (let dir of [start, await realpath(start).catch(() => start)]) {
      for (; !folders.has(dir); dir = dirname(dir)) folders.add(dir);
    }
  }
  return [...folders].filter((dir) => dir !== home && dir !== userHome).flatMap((dir) => [join(dir, OWN), join(dir, '.codex', 'skills')]);
}

/** A TOML string. JSON's escapes are the same, except that it leaves DEL as it is. */
const tomlString = (text: string) => JSON.stringify(text).replaceAll('\x7f', '\\u007F');

export interface OwnSkillsOff {
  args: string[];
  notes: string[];
}

/** Codex args that turn the person's own skills off. One that is also the project's or the profile's stays on. */
export async function ownSkillsOff(options: { userHome: string; root: string; cwd: string; /** Where the session being resumed ran: Codex goes back there. */ resumedCwd?: string; args: readonly string[]; platform: NodeJS.Platform }): Promise<OwnSkillsOff> {
  const folder = join(options.userHome, OWN);
  const seen = new Set<string>();
  const own = [...new Set(await skillFiles(folder, seen))].filter((file) => !file.startsWith(options.root + sep));
  const notes = seen.size >= MAX_FOLDERS ? [`${folder} leads to more than ${MAX_FOLDERS} folders; Codex may show skills from the rest of them in this session.`] : [];
  if (!own.length) return { args: [], notes };
  const project = new Set<string>();
  const dirs = await workingDirs(options.cwd, options.args);
  if (options.resumedCwd !== undefined) dirs.push(options.resumedCwd);
  for (const dir of await projectSkillDirs(dirs, options.userHome)) {
    for (const file of await skillFiles(dir)) project.add(file);
  }
  const off = own.filter((file) => !project.has(file));
  if (!off.length) return { args: [], notes };
  const value = `skills.config=[${off.map((file) => `{path=${tomlString(file)},enabled=false}`).join(',')}]`;
  // The longest argument the system takes: 128 KiB on Linux, and 32,767 characters in all on Windows.
  if (Buffer.byteLength(value) > (options.platform === 'win32' ? 28_000 : 120_000)) {
    return { args: [], notes: [`you have too many skills in ${folder} (${off.length}) to turn off for one session, so Codex shows them in this one.`] };
  }
  return { args: ['-c', value], notes };
}
