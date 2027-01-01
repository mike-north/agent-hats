/**
 * Holds a launch to the models and efforts the profile accepts (its model band), whatever a repo's
 * settings, the environment or the host's own flags ask for. Only the start is held: a switch during
 * the session is the person's. What the profile accepts and someone asks for is used as it would be
 * without agent-hats.
 *
 * Which setting wins was tried with Claude Code 2.1.358 and Codex 0.180.0:
 * - Claude's --model beats settings, ANTHROPIC_MODEL and an agent's own model, from a project too.
 *   CLAUDE_CODE_EFFORT_LEVEL beats --effort, and only --settings beats one in a project's `env`.
 * - Codex's -c beats a project's config.toml and -p, on `codex resume` too; -m, --effort and a later -c beat it.
 *   A review runs on `review_model` when something sets it, and --oss on a local default unless -m is given.
 * - Claude reads settings.json only in the folder it runs in, and settings.local.json there and, stronger, at
 *   the repository's root. In a linked worktree that root is the main checkout's. With --worktree it reads the
 *   settings.json checked out at the new worktree's root, which can't be known before.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { bandEffort, baseModel, describeEntry, inBand } from '../core/band.ts';
import type { BuildJson, Effort, HostId, ModelBand, ModelChoice } from '../types.ts';
import { claudeArgsRunSubcommand, codexArgsRunSubcommand } from './hosts.ts';
import type { Env } from './paths.ts';

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

/** One place that asks for a model or an effort. */
export interface ModelAsk {
  /** Names the place in a message. */
  from: string;
  model?: string | undefined;
  /** An effort, or one for each model. */
  effort?: Effort | ((model: string) => Effort | undefined) | undefined;
  /** Given for this launch. Then one that isn't accepted stops the launch, where others are passed over. */
  explicit?: boolean;
}

/**
 * The model and effort to start with. `asks` go from the strongest to the weakest. undefined when the
 * profile accepts any model, or has no build for the host.
 */
export function chooseForLaunch(build: BuildJson, host: HostId, asks: readonly ModelAsk[]): { use: ModelChoice; notes: string[] } | undefined {
  const band = build.effectiveBand;
  const status = build.hosts[host];
  if (band === undefined || status.status !== 'built') return undefined;
  // A build from before the band counted here can hold a pick it doesn't accept.
  const pick = (status.model && inBand(status.model, band)) ?? band.find((entry) => isFor(host, entry));
  if (pick === undefined) return undefined;
  const passedOver: { from: string; what: string }[] = [];
  const refuse = (ask: ModelAsk, what: string): void => {
    if (ask.explicit) throw refusal(build, host, what, ask.from);
    passedOver.push({ from: ask.from, what });
  };
  let model: string | undefined;
  for (const ask of asks) {
    if (ask.model === undefined || model !== undefined) continue;
    const accepted = inBand({ model: ask.model }, band);
    if (!accepted) refuse(ask, ask.model);
    else model = accepted.model;
  }
  model ??= pick.model;
  let effort: Effort | undefined;
  for (const ask of asks) {
    const asked = typeof ask.effort === 'function' ? ask.effort(baseModel(model)) : ask.effort;
    if (asked === undefined || effort !== undefined) continue;
    if (inBand({ model, effort: asked }, band)) effort = asked;
    else refuse(ask, describeEntry({ model, effort: asked }));
  }
  effort ??= bandEffort(model, pick, band);
  const use = effort === undefined ? { model } : { model, effort };
  return { use, notes: passedOver.map(({ from, what }) => `"${build.profile}" doesn't accept ${what}, which ${from} asks for; starting with ${describeEntry(use)}`) };
}

/** Whether an entry can be meant for this host. */
const isFor = (host: HostId, entry: ModelChoice): boolean => entry.model.startsWith('claude-') === (host === 'claude-code');
const acceptedText = (band: ModelBand, host: HostId): string => band.filter((entry) => isFor(host, entry)).map(describeEntry).join(', ');
const refusal = (build: BuildJson, host: HostId, what: string, from: string): Error =>
  new Error(`"${build.profile}" doesn't accept ${what} (${from}). It accepts ${acceptedText(build.effectiveBand ?? [], host)}. Nothing was started.`);

export interface ModelArgs {
  /** For the host, before the person's own. */
  args: string[];
  /** The person's own, without those that `args` replaces. */
  userArgs: string[];
  /** For Claude's --settings, which reads only the last one. `secret` when it holds a file of the person's, so it can't go on the command line. */
  settings?: { json: string; secret: boolean };
  /** Variables to leave out of the session. */
  dropEnv: string[];
  notes: string[];
}

export interface ModelArgsOptions {
  build: BuildJson;
  host: HostId;
  /** The config root, for settings the profile itself has. */
  root: string;
  cwd: string;
  env: Env;
  args: readonly string[];
  /** What the launcher itself passes to Claude with --settings. */
  launcherSettings?: Readonly<Record<string, unknown>>;
}

/** The host's arguments for the model and effort that chooseForLaunch() gives. Reads settings, writes nothing. */
export async function modelArgs(options: ModelArgsOptions): Promise<ModelArgs> {
  const unchanged: ModelArgs = { args: [], userArgs: [...options.args], dropEnv: [], notes: [] };
  if (options.build.effectiveBand === undefined) return unchanged;
  // By its real path, as the hosts see it.
  options = { ...options, cwd: await realpath(options.cwd).catch(() => options.cwd) };
  if (options.host === 'claude-code') return claudeArgsRunSubcommand(options.args) ? unchanged : claudeModelArgs(options, unchanged);
  return codexArgsRunSubcommand(options.args) ? unchanged : codexModelArgs(options, unchanged);
}

/** Takes the named options out of `args`, up to a `--`. `names` maps each spelling to a key; short ones may have the value attached. */
function takeOptions(args: readonly string[], names: Readonly<Record<string, string>>, keep: (key: string, value: string) => boolean = () => false): { rest: string[]; values: [string, string][] } {
  const rest: string[] = [];
  const values: [string, string][] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return { rest: [...rest, ...args.slice(i)], values };
    const name = Object.keys(names).find((n) => arg === n || (n.startsWith('--') ? arg.startsWith(`${n}=`) : arg.startsWith(n) && !arg.startsWith('--')));
    const attached = name === undefined || arg === name ? undefined : arg.slice(name.length).replace(/^=/, '');
    const value = attached ?? args[i + 1];
    // `--model=x is a flag` is text for another option, such as a system prompt.
    const text = attached !== undefined && ['model', 'effort'].includes(names[name!]!) && /\s/.test(attached.trim());
    if (name === undefined || value === undefined || text) {
      rest.push(arg);
      continue;
    }
    if (attached === undefined) i++;
    if (keep(names[name]!, value)) rest.push(...(attached === undefined ? [arg, value] : [arg]));
    else values.push([names[name]!, value]);
  }
  return { rest, values };
}

const last = (values: readonly [string, string][], key: string): string | undefined => str(values.findLast(([k]) => k === key)?.[1]);

/** `start` and the folders above it, up to the repository's root. Only `start` outside a repository. Nearest first. */
async function projectFolders(start: string): Promise<string[]> {
  const folders: string[] = [];
  for (let dir = start; ; dir = dirname(dir)) {
    folders.push(dir);
    if (await stat(join(dir, '.git')).catch(() => undefined)) return folders;
    if (dirname(dir) === dir) return [start];
  }
}

/** The main checkout of a linked worktree whose `.git` is this file. None for a bare repository. */
async function mainCheckout(gitFile: string): Promise<string | undefined> {
  try {
    const gitDir = /^gitdir: (.+)$/m.exec(await readFile(gitFile, 'utf8'))?.[1];
    if (gitDir === undefined) return undefined;
    const own = resolve(dirname(gitFile), gitDir.trim());
    const common = resolve(own, (await readFile(join(own, 'commondir'), 'utf8')).trim());
    return basename(common) === '.git' ? dirname(common) : undefined;
  } catch {
    return undefined; // A plain repository, or a submodule.
  }
}

/** The project settings files Claude reads for a session in `cwd`, strongest first. `sources` is --setting-sources. */
async function claudeProjectFiles(cwd: string, sources: string | undefined, newWorktree: boolean): Promise<string[]> {
  const reads = (name: string): boolean => sources === undefined || sources.split(',').some((s) => s.trim() === name);
  const root = (await projectFolders(cwd)).at(-1)!;
  const local = [...new Set([(await mainCheckout(join(root, '.git'))) ?? root, cwd])].map((dir) => join(dir, '.claude', 'settings.local.json'));
  return [...(reads('local') ? local : []), ...(reads('project') ? [join(newWorktree ? root : cwd, '.claude', 'settings.json')] : [])];
}

/** A settings file that can't be used is left to the host to complain about. */
async function readObj(file: string, parse: (text: string) => unknown): Promise<Obj | undefined> {
  try {
    const value = parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); // The hosts accept a byte order mark.
    return isObj(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

const EFFORT_ENV = 'CLAUDE_CODE_EFFORT_LEVEL';
/** Values of the variable that leave the effort to the model. */
const NO_EFFORT = new Set(['auto', 'unset']);

async function claudeModelArgs(options: ModelArgsOptions, unchanged: ModelArgs): Promise<ModelArgs> {
  const { build, cwd, env } = options;
  const band = build.effectiveBand!;
  const { rest, values } = takeOptions(options.args, { '--model': 'model', '--effort': 'effort', '--fallback-model': 'fallback' });
  const settingsArg = takeOptions(rest, { '--settings': 'settings' });
  const given = last(settingsArg.values, 'settings');
  const own = given === undefined ? undefined : await readSettingsArg(given, cwd);
  // From the strongest to the weakest.
  const layers: { from: string; settings: Obj; explicit?: boolean }[] = own === undefined ? [] : [{ from: '--settings', settings: own, explicit: true }];
  const sources = last(takeOptions(rest, { '--setting-sources': 'sources' }).values, 'sources');
  const end = rest.indexOf('--');
  const flags = end === -1 ? rest : rest.slice(0, end);
  const newWorktree = flags.some((arg) => /^(--worktree(=|$)|-[a-zA-Z]*w)/.test(arg));
  for (const file of await claudeProjectFiles(cwd, sources, newWorktree)) {
    const settings = await readObj(file, JSON.parse);
    if (settings) layers.push({ from: file, settings });
  }
  const envOf = (settings: Obj, name: string): string | undefined => (isObj(settings.env) ? str(settings.env[name]) : undefined);
  const effortOf = (value: string | undefined): string | undefined => (value === undefined || NO_EFFORT.has(value) ? undefined : value);

  const asks: ModelAsk[] = [
    { from: '--model', model: last(values, 'model'), explicit: true },
    { from: '--effort', effort: last(values, 'effort'), explicit: true },
    ...layers.map(({ from, settings, explicit }) => ({ from, model: envOf(settings, 'ANTHROPIC_MODEL'), effort: effortOf(envOf(settings, EFFORT_ENV)), ...(explicit ? { explicit } : {}) })),
    { from: 'ANTHROPIC_MODEL', model: str(env.ANTHROPIC_MODEL) },
    { from: EFFORT_ENV, effort: effortOf(str(env[EFFORT_ENV])) },
    ...layers.map(({ from, settings, explicit }) => ({
      from,
      model: str(settings.model),
      effort: (model: string) => {
        const entry = isObj(settings.modelSettings) ? settings.modelSettings[model] : undefined;
        return (isObj(entry) ? str(entry.effortLevel) : undefined) ?? str(settings.effortLevel);
      },
      ...(explicit ? { explicit } : {}),
    })),
  ];
  const chosen = chooseForLaunch(build, options.host, asks);
  if (chosen === undefined) return unchanged;
  const { use, notes } = chosen;

  const all = [...layers, { from: 'the profile', settings: (await readObj(join(options.root, 'settings.json'), JSON.parse)) ?? {} }];
  const overlay: Obj = {};
  const strongest = all.map(({ settings }) => envOf(settings, EFFORT_ENV)).find((value) => value !== undefined);
  if (use.effort !== undefined && (newWorktree || (strongest !== undefined && strongest !== use.effort))) overlay.env = { ...(isObj(own?.env) ? own.env : {}), [EFFORT_ENV]: use.effort };

  // What Claude turns to when the model is overloaded.
  const accepted = (model: string): string | undefined => inBand({ model }, band)?.model;
  const fallback: string[] = [];
  for (const model of (last(values, 'fallback') ?? '').split(',').map((m) => m.trim()).filter(Boolean)) {
    const known = accepted(model);
    if (known === undefined) throw refusal(build, options.host, model, '--fallback-model');
    fallback.push(known);
  }
  if (fallback.length === 0) {
    const source = all.find(({ settings }) => settings.fallbackModel !== undefined);
    const listed = [source?.settings.fallbackModel].flat().filter((m): m is string => typeof m === 'string');
    const kept = listed.map(accepted).filter((m) => m !== undefined);
    if (listed.length !== kept.length || listed.some((m, i) => m !== kept[i])) {
      overlay.fallbackModel = kept;
      const out = listed.filter((m) => accepted(m) === undefined);
      if (out.length > 0) notes.push(`"${build.profile}" doesn't accept ${out.join(', ')}, which ${source!.from} sets as a fallback; left out`);
    }
  }

  const dropEnv = use.effort === undefined ? [] : [EFFORT_ENV];
  const args = ['--model', use.model, ...(use.effort === undefined ? [] : ['--effort', use.effort])];
  if (fallback.length > 0) args.push('--fallback-model', fallback.join(','));
  const id = baseModel(use.model);
  const mapped = layers.map(({ from, settings, explicit }) => ({ from, explicit, to: isObj(settings.modelOverrides) ? str(settings.modelOverrides[id]) : undefined })).find(({ to }) => to !== undefined);
  // A provider's own id for the model usually has its name in it.
  if (mapped?.to !== undefined && !mapped.to.includes(id)) {
    if (!mapped.to.startsWith('claude-')) notes.push(`${mapped.from} maps ${id} to another id (modelOverrides); hats can't tell whether "${build.profile}" accepts it`);
    else if (accepted(mapped.to) === undefined) {
      if (mapped.explicit) throw refusal(build, options.host, mapped.to, 'modelOverrides in --settings');
      overlay.modelOverrides = { ...(isObj(own?.modelOverrides) ? own.modelOverrides : {}), [id]: id };
      notes.push(`"${build.profile}" doesn't accept ${mapped.to}, which ${mapped.from} maps ${id} to; starting with ${describeEntry(use)}`);
    }
  }
  // One that can't be read is left for Claude to complain about.
  if (Object.keys(overlay).length === 0 || (given !== undefined && own === undefined)) return { args, userArgs: rest, dropEnv, notes };
  // These hand the session to another process, which reads the file after hats has exited and removed it.
  const detached = flags.find((arg) => /^--(bg|background|tmux)(=|$)/.test(arg))?.replace(/=.*/, '');
  if (given !== undefined && !isInlineJson(given) && detached !== undefined) {
    throw new Error(`"${build.profile}" has to add the effort or models it accepts to your --settings file, and can't with ${detached}. Pass the settings as JSON text instead, or leave out ${detached}. Nothing was started.`);
  }
  const settings = { json: JSON.stringify({ ...options.launcherSettings, ...own, ...overlay }), secret: given !== undefined && !isInlineJson(given) };
  return { args, settings, userArgs: settingsArg.rest, dropEnv, notes };
}

const isInlineJson = (value: string): boolean => value.trimStart().startsWith('{');

async function readSettingsArg(value: string, cwd: string): Promise<Obj | undefined> {
  if (!isInlineJson(value)) return readObj(resolve(cwd, value), JSON.parse);
  try {
    const parsed: unknown = JSON.parse(value);
    return isObj(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

const CODEX_KEYS = ['model', 'model_reasoning_effort', 'review_model'];

async function codexModelArgs(options: ModelArgsOptions, unchanged: ModelArgs): Promise<ModelArgs> {
  const { build, cwd } = options;
  const keyOf = (setting: string): string => setting.slice(0, Math.max(setting.indexOf('='), 0)).trim();
  const { rest, values } = takeOptions(
    options.args,
    { '--model': 'model', '-m': 'model', '--effort': 'effort', '--config': 'config', '-c': 'config' },
    (key, value) => key === 'config' && !CODEX_KEYS.includes(keyOf(value)),
  );
  const config = (key: string): string | undefined => {
    const setting = values.findLast(([k, v]) => k === 'config' && keyOf(v) === key)?.[1];
    return setting === undefined ? undefined : tomlValue(setting.slice(setting.indexOf('=') + 1));
  };
  const asks: ModelAsk[] = [
    { from: '--model', model: last(values, 'model'), explicit: true },
    { from: '--effort', effort: last(values, 'effort'), explicit: true },
    { from: '-c model', model: config('model'), explicit: true },
    { from: '-c model_reasoning_effort', effort: config('model_reasoning_effort'), explicit: true },
  ];
  const { values: places } = takeOptions(options.args, { '--cd': 'cd', '-C': 'cd', '--profile': 'profile', '-p': 'profile' });
  const at = resolve(cwd, last(places, 'cd') ?? '.');
  const files = (await projectFolders(await realpath(at).catch(() => at))).map((dir) => join(dir, '.codex', 'config.toml'));
  const profile = last(places, 'profile');
  if (profile !== undefined && /^[\w.-]+$/.test(profile)) files.push(join(options.root, `${profile}.config.toml`));
  const review: { from: string; model: string; explicit?: boolean }[] = [];
  const reviewArg = config('review_model');
  if (reviewArg !== undefined) review.push({ from: '-c review_model', model: reviewArg, explicit: true });
  for (const file of [...files, join(options.root, 'config.toml')]) {
    const settings = await readObj(file, parseToml);
    const model = str(settings?.review_model);
    if (model !== undefined) review.push({ from: file, model });
    if (settings && files.includes(file)) asks.push({ from: file, model: str(settings.model), effort: str(settings.model_reasoning_effort) });
  }
  const chosen = chooseForLaunch(build, options.host, asks);
  if (chosen === undefined) return unchanged;
  const { use, notes } = chosen;
  const band = build.effectiveBand!;
  const end = rest.indexOf('--');
  const flags = end === -1 ? rest : rest.slice(0, end);
  if (flags.includes('--oss') && last(values, 'model') === undefined) throw refusal(build, options.host, "Codex's default local model", '--oss');
  const args = ['-c', `model=${JSON.stringify(use.model)}`, ...(use.effort === undefined ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(use.effort)}`])];
  // -c doesn't reach --oss.
  if (flags.includes('--oss')) args.push('-m', use.model);
  const wanted = review[0];
  if (wanted !== undefined || rest.includes('review')) {
    const accepted = wanted && inBand({ ...use, model: wanted.model }, band)?.model;
    if (wanted && accepted === undefined) {
      if (wanted.explicit) throw refusal(build, options.host, describeEntry({ ...use, model: wanted.model }), wanted.from);
      notes.push(`"${build.profile}" doesn't accept ${describeEntry({ ...use, model: wanted.model })}, which ${wanted.from} asks for in reviews; they use ${describeEntry(use)}`);
    }
    args.push('-c', `review_model=${JSON.stringify(accepted ?? use.model)}`);
  }
  return { args, userArgs: rest, dropEnv: [], notes };
}

/** Codex takes a value that isn't TOML as plain text. */
function tomlValue(text: string): string | undefined {
  try {
    return str(parseToml(`v = ${text}`).v);
  } catch {
    return str(text);
  }
}
