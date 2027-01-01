import { access, readdir, readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import type {
  Finding,
  HarnessCatalog,
  HatsRepoConfig,
  HostId,
  InstructionsInput,
  LoadedLayer,
  ModelBand,
  PluginRef,
  ResolvedInstructions,
  ResolvedHat,
} from '../types.ts';
import { catalogHash } from './catalog.ts';
import { combinedSettings } from './combined.ts';
import { HatsError } from './errors.ts';
import { hashDir, hashParts, sha256 } from './hash.ts';
import { ADDED_INSTRUCTIONS, INSTRUCTION_FILES, OLD_INSTRUCTION_FILES, withoutImport } from './instructions.ts';
import { Omits, readOmits } from './omit.ts';
import { loadRules, lostRuleImports } from './rules.ts';
import { isEntryList } from './settings.ts';
import { TEMPLATE_SUFFIX, Templates } from './templates.ts';
import { COMPILER_VERSION } from './version.ts';

const MODULE_EXTENSIONS = ['ts', 'mts', 'mjs', 'js', 'json'] as const;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Finds `<base>.{ts,mts,mjs,js,json}` in dir. More than one is an error. */
export async function findDefinitionFile(dir: string, base: string): Promise<string | undefined> {
  const found: string[] = [];
  for (const ext of MODULE_EXTENSIONS) {
    const file = join(dir, `${base}.${ext}`);
    if (await exists(file)) found.push(file);
  }
  if (found.length > 1) {
    throw new HatsError('ambiguous-definition', `More than one ${base} file in ${dir}: ${found.join(', ')}`, dir);
  }
  return found[0];
}

/** Loads a definition module's default export (JSON is parsed). Cache-busted by content hash. */
export async function loadDefinitionModule(file: string): Promise<unknown> {
  const text = await readFile(file);
  if (file.endsWith('.json')) {
    try {
      return JSON.parse(text.toString('utf8'));
    } catch (error) {
      throw new HatsError('definition-unreadable', `${file}: ${(error as Error).message}`, file);
    }
  }
  const url = `${pathToFileURL(file).href}?v=${sha256(text).slice(0, 16)}`;
  let mod: { default?: unknown };
  try {
    mod = (await import(url)) as { default?: unknown };
  } catch (error) {
    throw new HatsError('definition-unreadable', `${file}: ${(error as Error).message}`, file);
  }
  if (mod.default === undefined) {
    throw new HatsError('definition-unreadable', `${file} has no default export`, file);
  }
  return mod.default;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkStringArray(value: unknown, where: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new HatsError('invalid-definition', `${where} must be an array of strings`);
  }
  return value as string[];
}

function checkBand(value: unknown, where: string): ModelBand | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new HatsError('invalid-definition', `${where} must be an array`);
  return value.map((entry, i) => {
    if (!isRecord(entry) || typeof entry.model !== 'string' || !entry.model) {
      throw new HatsError('invalid-definition', `${where}[${i}] needs a "model" string`);
    }
    if (entry.effort !== undefined && typeof entry.effort !== 'string') {
      throw new HatsError('invalid-definition', `${where}[${i}].effort must be a string`);
    }
    return entry.effort === undefined ? { model: entry.model } : { model: entry.model, effort: entry.effort };
  });
}

export function parsePluginRef(raw: string, where: string): PluginRef {
  const at = raw.lastIndexOf('@');
  const plugin = raw.slice(0, at);
  const marketplace = raw.slice(at + 1);
  if (at <= 0 || !plugin || !marketplace || marketplace.includes('/')) {
    throw new HatsError('invalid-plugin-ref', `${where}: "${raw}" is not <plugin>@<marketplace>`);
  }
  return { plugin, marketplace, raw };
}

function parseTomlText(text: string, where: string): Record<string, unknown> {
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch (error) {
    throw new HatsError('invalid-toml', `${where}: ${(error as Error).message}`);
  }
}

function parseJsonObject(text: string, where: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new HatsError('invalid-json', `${where}: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new HatsError('invalid-json', `${where} must hold a JSON object`);
  return parsed;
}

function joinText(...parts: (string | undefined)[]): string {
  return parts
    .map((p) => (p ?? '').trim())
    .filter((p) => p.length > 0)
    .join('\n\n');
}

function resolveInstructionsInput(input: unknown, where: string): ResolvedInstructions {
  if (input === undefined) return { shared: '', 'claude-code': '', codex: '' };
  if (typeof input === 'string') return { shared: input, 'claude-code': '', codex: '' };
  if (!isRecord(input)) throw new HatsError('invalid-definition', `${where} must be a string or an object`);
  const out = { shared: '', 'claude-code': '', codex: '' };
  for (const key of Object.keys(input)) {
    if (key !== 'shared' && key !== 'claude-code' && key !== 'codex') {
      throw new HatsError('invalid-definition', `${where} has unknown key "${key}"`);
    }
    const value = input[key];
    if (typeof value !== 'string') throw new HatsError('invalid-definition', `${where}.${key} must be a string`);
    out[key] = value;
  }
  return out;
}

const PERMISSION_LISTS = ['allow', 'ask', 'deny'] as const;

function emptyPermissions(): Required<{ allow: string[]; ask: string[]; deny: string[] }> {
  return { allow: [], ask: [], deny: [] };
}

function assertDefinition(value: unknown, name: string, dir: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new HatsError('invalid-definition', `layer ${name}: default export must be an object`, dir);
}

function addClaudePermissions(target: ReturnType<typeof emptyPermissions>, value: unknown, where: string): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw new HatsError('invalid-definition', `${where} must be an object`);
  for (const list of PERMISSION_LISTS) target[list].push(...checkStringArray(value[list], `${where}.${list}`));
}

/** Pulls permissions.allow/ask/deny out of a settings.json fragment, so every rule flows one way. */
function splitClaudeSettings(
  settings: Record<string, unknown>,
  permissions: ReturnType<typeof emptyPermissions>,
  where: string,
): Record<string, unknown> {
  const perms = settings.permissions;
  if (perms === undefined) return settings;
  if (!isRecord(perms)) throw new HatsError('invalid-definition', `${where}.permissions must be an object`);
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(perms)) {
    if ((PERMISSION_LISTS as readonly string[]).includes(key)) {
      permissions[key as 'allow'].push(...checkStringArray(value, `${where}.permissions.${key}`));
    } else rest[key] = value;
  }
  const out = { ...settings };
  if (Object.keys(rest).length > 0) out.permissions = rest;
  else delete out.permissions;
  return out;
}

/**
 * What sessions changed in the host's settings while a hat was worn (src/keep/). Kept apart from the files people
 * write, and out of git. They come last, so they win over the rest of the hat.
 */
export const LOCAL_FILES = {
  'claude-code': { settings: 'settings.claude-code.local.json' },
  codex: { settings: 'settings.codex.local.toml', rules: 'rules.codex.local.rules' },
} as const;

const LAYER_KEYS = new Set(['name', 'description', 'plugins', 'instructions', 'settings', 'permissions', 'modelBand', 'systemPrompt', 'subagents', 'remoteControl', 'keepCodingInstructions', 'hat', 'layers', 'omit']);

/**
 * Turns a layer's definition plus the conventional files in its folder into a LoadedLayer. `kind` is its
 * part in the build (LoadedLayer.kind). Throws HatsError for anything malformed.
 */
export async function loadLayer(kind: 'layer' | 'hat', dir: string, value: unknown, templates = new Templates()): Promise<LoadedLayer> {
  const folderName = dir.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const where = `layer ${folderName}`;
  assertDefinition(value, folderName, dir);
  for (const key of Object.keys(value)) {
    if (!LAYER_KEYS.has(key)) throw new HatsError('invalid-definition', `${where}: unknown field "${key}"`, dir);
  }
  if (value.name !== folderName) {
    throw new HatsError('name-mismatch', `${where}: name is "${String(value.name)}" but the folder is "${folderName}"`, dir);
  }
  if (!NAME_PATTERN.test(folderName)) {
    throw new HatsError('invalid-name', `${where}: names use lowercase letters, digits, ".", "_" and "-"`, dir);
  }
  // Before reading: if a file changes meanwhile, the build looks out of date, not fresh.
  const hash = await hashDir(dir);
  for (const key of ['hat', 'remoteControl', 'keepCodingInstructions']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new HatsError('invalid-definition', `${where}: ${key} must be true or false`, dir);
  }
  checkStringArray(value.layers, `${where}: layers`);
  const omits = await readOmits(dir, value.omit, where);
  if (value.description !== undefined && typeof value.description !== 'string') {
    throw new HatsError('invalid-definition', `${where}: description must be a string`, dir);
  }

  // resolveHat has checked the whole repo already; this is for other callers.
  const old = await oldInstructions(dir);
  if (old.length > 0) throw new HatsError('old-instructions', `${where}: instruction files have new names; rename ${old.join(', ')}`, dir);
  const plugins = checkStringArray(value.plugins, `${where}: plugins`).map((raw) => parsePluginRef(raw, where));

  const compiled = await templates.compile({ name: folderName, dir });
  const markdown = async (file: string): Promise<string | undefined> => compiled.get(file) ?? (await readOptional(join(dir, file)));

  // Instructions: inline first, then files.
  const inline = resolveInstructionsInput(value.instructions as InstructionsInput | undefined, `${where}: instructions`);
  const instructions: ResolvedInstructions = {
    shared: joinText(inline.shared, await markdown(INSTRUCTION_FILES.shared)),
    'claude-code': withoutImport(joinText(inline['claude-code'], await markdown(INSTRUCTION_FILES['claude-code']))),
    codex: joinText(inline.codex, await markdown(INSTRUCTION_FILES.codex)),
  };

  const added = (await readOptional(join(dir, ADDED_INSTRUCTIONS)))?.trim() ?? '';
  for (const [file, text] of [
    [INSTRUCTION_FILES.shared, instructions.shared],
    [INSTRUCTION_FILES['claude-code'], instructions['claude-code']],
    [INSTRUCTION_FILES.codex, instructions.codex],
    [ADDED_INSTRUCTIONS, added],
  ] as const) {
    if (text.trim() !== '') templates.instructions.set(`${folderName}/${file}`, text);
  }
  // A link or a copy, as repos have for hosts that read only one of the two.
  if (instructions['claude-code'] === instructions.shared) instructions['claude-code'] = '';

  const inlinePrompt = resolveInstructionsInput(value.systemPrompt as InstructionsInput | undefined, `${where}: systemPrompt`);
  const systemPrompt: ResolvedInstructions = {
    shared: joinText(inlinePrompt.shared, await markdown('system-prompt.md')),
    'claude-code': joinText(inlinePrompt['claude-code'], await markdown('system-prompt.claude-code.md')),
    codex: joinText(inlinePrompt.codex, await markdown('system-prompt.codex.md')),
  };

  let subagents: unknown = value.subagents;
  const subagentsFile = await readOptional(join(dir, 'subagents.json'));
  if (subagentsFile !== undefined) {
    if (subagents !== undefined) {
      throw new HatsError('invalid-definition', `${where}: set subagents inline or in subagents.json, not both`, dir);
    }
    try {
      subagents = JSON.parse(subagentsFile);
    } catch (error) {
      throw new HatsError('invalid-json', `${where}: subagents.json: ${(error as Error).message}`, dir);
    }
  }

  // Settings and permissions.
  const settingsIn = value.settings;
  if (settingsIn !== undefined && !isRecord(settingsIn)) {
    throw new HatsError('invalid-definition', `${where}: settings must be an object`, dir);
  }
  for (const key of Object.keys(settingsIn ?? {})) {
    if (key !== 'claude-code' && key !== 'codex') {
      throw new HatsError('invalid-definition', `${where}: settings has unknown host "${key}"`, dir);
    }
  }
  const permissionsIn = value.permissions;
  if (permissionsIn !== undefined && !isRecord(permissionsIn)) {
    throw new HatsError('invalid-definition', `${where}: permissions must be an object`, dir);
  }
  for (const key of Object.keys(permissionsIn ?? {})) {
    if (key !== 'claude-code' && key !== 'codex') {
      throw new HatsError('invalid-definition', `${where}: permissions has unknown host "${key}"`, dir);
    }
  }

  const claudePermissions = emptyPermissions();
  addClaudePermissions(claudePermissions, permissionsIn?.['claude-code'], `${where}: permissions.claude-code`);
  const permFile = await readOptional(join(dir, 'permissions.claude-code.json'));
  if (permFile !== undefined) {
    addClaudePermissions(claudePermissions, parseJsonObject(permFile, `${where}: permissions.claude-code.json`), `${where}: permissions.claude-code.json`);
  }

  let claudeSettings: Record<string, unknown> = {};
  const inlineClaude = settingsIn?.['claude-code'];
  if (inlineClaude !== undefined) {
    if (!isRecord(inlineClaude)) throw new HatsError('invalid-definition', `${where}: settings.claude-code must be an object`, dir);
    claudeSettings = layerMerge(claudeSettings, splitClaudeSettings(inlineClaude, claudePermissions, `${where}: settings.claude-code`));
  }
  const claudeFile = await readOptional(join(dir, 'settings.claude-code.json'));
  if (claudeFile !== undefined) {
    const parsed = parseJsonObject(claudeFile, `${where}: settings.claude-code.json`);
    claudeSettings = layerMerge(claudeSettings, splitClaudeSettings(parsed, claudePermissions, `${where}: settings.claude-code.json`));
  }

  const session: Partial<Record<HostId, Record<string, unknown>>> = {};
  const writtenClaude = claudeSettings;
  const claudeLocal = await readOptional(join(dir, LOCAL_FILES['claude-code'].settings));
  if (claudeLocal !== undefined) {
    const at = `${where}: ${LOCAL_FILES['claude-code'].settings}`;
    const own = splitClaudeSettings(parseJsonObject(claudeLocal, at), claudePermissions, at);
    session['claude-code'] = own;
    claudeSettings = sessionMerge(claudeSettings, own);
  }

  let codexSettings: Record<string, unknown> = {};
  const inlineCodex = settingsIn?.codex;
  if (typeof inlineCodex === 'string') codexSettings = parseTomlText(inlineCodex, `${where}: settings.codex`);
  else if (inlineCodex !== undefined) {
    if (!isRecord(inlineCodex)) throw new HatsError('invalid-definition', `${where}: settings.codex must be an object or TOML text`, dir);
    codexSettings = { ...inlineCodex };
  }
  const codexFile = await readOptional(join(dir, 'settings.codex.toml'));
  if (codexFile !== undefined) codexSettings = layerMerge(codexSettings, parseTomlText(codexFile, `${where}: settings.codex.toml`));

  const writtenCodex = codexSettings;
  const codexLocal = await readOptional(join(dir, LOCAL_FILES.codex.settings));
  if (codexLocal !== undefined) {
    session.codex = parseTomlText(codexLocal, `${where}: ${LOCAL_FILES.codex.settings}`);
    codexSettings = sessionMerge(codexSettings, session.codex);
  }

  const inlineRules = permissionsIn?.codex;
  if (inlineRules !== undefined && typeof inlineRules !== 'string') {
    throw new HatsError('invalid-definition', `${where}: permissions.codex must be rules text`, dir);
  }
  // The worn hat's go back into the file Codex saves them in. A lower hat's are rules like any other.
  const sessionRules = await readOptional(join(dir, LOCAL_FILES.codex.rules));
  const codexRules = joinText(inlineRules, await readOptional(join(dir, 'rules.codex.rules')), kind === 'hat' ? undefined : sessionRules);

  const layer: LoadedLayer = {
    kind,
    name: folderName,
    dir,
    hash,
    plugins,
    instructions,
    settings: { 'claude-code': claudeSettings, codex: codexSettings },
    permissions: { 'claude-code': claudePermissions, codex: codexRules },
    systemPrompt,
  };
  if (added !== '') layer.addedInstructions = added;
  if (compiled.size > 0) layer.templates = compiled;
  if (omits.length > 0) layer.omits = omits;
  if (Object.keys(session).length > 0) {
    layer.sessionSettings = session;
    layer.writtenSettings = { 'claude-code': writtenClaude, codex: writtenCodex };
  }
  if (kind === 'hat' && sessionRules !== undefined) layer.codexSessionRules = sessionRules;
  const rules = await loadRules(dir, where, compiled);
  if (rules.length > 0) layer.rules = rules;
  if (subagents !== undefined) layer.subagents = subagents;
  if (value.remoteControl) layer.remoteControl = true;
  if (typeof value.keepCodingInstructions === 'boolean') layer.keepCodingInstructions = value.keepCodingInstructions;
  if (typeof value.description === 'string') layer.description = value.description;
  const band = checkBand(value.modelBand, `${where}: modelBand`);
  if (band) layer.modelBand = band;
  return layer;
}

/** Merge inside one layer (inline then file). Arrays concatenate, later scalars win, no findings. */
function layerMerge(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const prior = out[key];
    if (isRecord(prior) && isRecord(value)) out[key] = layerMerge(prior, value);
    else if (Array.isArray(prior) && Array.isArray(value)) out[key] = [...prior, ...value];
    else out[key] = value;
  }
  return out;
}

/** layerMerge for what a session set: a list that is one value replaces the layer's (isEntryList). */
function sessionMerge(base: Record<string, unknown>, overlay: Readonly<Record<string, unknown>>, prefix: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const prior = out[key];
    const path = [...prefix, key];
    if (isRecord(prior) && isRecord(value)) out[key] = sessionMerge(prior, value, path);
    else if (Array.isArray(prior) && Array.isArray(value) && isEntryList(path)) out[key] = [...prior, ...value];
    else out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Repo
// ---------------------------------------------------------------------------

export interface RepoConfigLoad {
  config: HatsRepoConfig;
  hash: string;
}

export async function loadRepoConfig(repoDir: string): Promise<RepoConfigLoad> {
  const file = await findDefinitionFile(repoDir, 'hats.config');
  if (!file) return { config: {}, hash: 'none' };
  const value = await loadDefinitionModule(file);
  if (!isRecord(value)) throw new HatsError('invalid-definition', `${file}: default export must be an object`, file);
  for (const key of Object.keys(value)) {
    if (key !== 'marketplaces' && key !== 'home') throw new HatsError('invalid-definition', `${file}: unknown field "${key}"`, file);
  }
  if (value.home !== undefined && typeof value.home !== 'string') throw new HatsError('invalid-definition', `${file}: home must be a string`, file);
  if (value.marketplaces !== undefined) {
    if (!isRecord(value.marketplaces)) throw new HatsError('invalid-definition', `${file}: marketplaces must be an object`, file);
    for (const [name, source] of Object.entries(value.marketplaces)) {
      const ok =
        isRecord(source) &&
        ((source.kind === 'local' && typeof source.path === 'string') ||
          (source.kind === 'git' && typeof source.url === 'string' && (source.ref === undefined || typeof source.ref === 'string')));
      if (!ok) {
        throw new HatsError('invalid-definition', `${file}: marketplaces.${name} must be {kind:'local',path} or {kind:'git',url,ref?}`, file);
      }
    }
  }
  return { config: value as HatsRepoConfig, hash: sha256(await readFile(file)) };
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Every layer in the repo, hats included. */
export async function listLayers(repoDir: string): Promise<string[]> {
  await refuseOldLayout(resolve(repoDir));
  return listDirs(join(resolve(repoDir), 'layers'));
}

/** The layers marked `hat: true`. */
export async function listHats(repoDir: string): Promise<string[]> {
  const hats: string[] = [];
  for (const name of await listLayers(repoDir)) {
    const file = await findDefinitionFile(join(resolve(repoDir), 'layers', name), 'layer');
    if (file === undefined) continue;
    // One that doesn't load is listed, so that building everything names it and doesn't skip a hat.
    const marked = await loadDefinitionModule(file).then((value) => isRecord(value) && value.hat === true, () => true);
    if (marked) hats.push(name);
  }
  return hats;
}

/**
 * Throws when the repo has the old layout or `name` isn't marked as a hat. Call it before anything
 * that would use or update an earlier build of it. Says nothing about a definition that is missing or broken.
 */
export async function assertIsHat(repoDir: string, name: string): Promise<void> {
  await refuseOldLayout(resolve(repoDir));
  const file = await findDefinitionFile(join(resolve(repoDir), 'layers', name), 'layer');
  const value = file === undefined ? undefined : await loadDefinitionModule(file).catch(() => undefined);
  if (isRecord(value)) checkMarked(name, value, file!);
}

function checkMarked(name: string, value: Record<string, unknown>, file: string): void {
  if (value.hat === true) return;
  throw new HatsError('not-a-hat', `"${name}" is a layer that isn't marked as a hat, so it can't be launched. To launch it, add hat: true in ${file}.`, file);
}

const OLD_TO_NEW =
  'defineHat and defineProfile are now defineLayer, and a hat you launch has hat: true and lists what it builds on in layers, not hats. ' +
  "In a layer's files, ${HAT_ROOT} is now ${LAYER_ROOT}.";

/** The renames a layer's folder needs, such as `layers/base/instructions.md to AGENTS.md`. */
async function oldInstructions(dir: string, prefix = ''): Promise<string[]> {
  const entries = new Set(await readdir(dir).catch(() => []));
  return Object.entries(OLD_INSTRUCTION_FILES).flatMap(([from, to]) =>
    ['', TEMPLATE_SUFFIX].filter((end) => entries.has(from + end)).map((end) => `${prefix}${from}${end} to ${to}${end}`),
  );
}

/**
 * Instruction files were named by what was in them, and are now named by what they build. Looks at the whole repo, so
 * that one message has every file and no hat is taken apart because a layer below it can't be used.
 */
async function refuseOldInstructions(repoDir: string): Promise<void> {
  const old: string[] = [];
  // A layer's folder can be a link.
  for (const name of (await readdir(join(repoDir, 'layers')).catch(() => [])).sort()) {
    const dir = join(repoDir, 'layers', name);
    if (await findDefinitionFile(dir, 'layer').catch(() => dir)) old.push(...(await oldInstructions(dir, `layers/${name}/`)));
  }
  if (old.length === 0) return;
  const oneHost = old.some((line) => /\/instructions\.(claude-code|codex)\.md/.test(line))
    ? ` A file for one host now adds to ${INSTRUCTION_FILES.shared} and no longer takes its place. If a session wrote it, call it ${ADDED_INSTRUCTIONS} instead.`
    : '';
  throw new HatsError('old-instructions', `instruction files have new names. In ${repoDir}, rename ${old.join(', ')}, and change includes of these files to match.${oneHost}`, repoDir);
}

/** Before layers/, shared pieces were hats/<name>/hat.* and what you launch was profiles/<name>/profile.*. */
async function refuseOldLayout(repoDir: string): Promise<void> {
  await refuseOldInstructions(repoDir);
  for (const name of await listDirs(join(repoDir, 'layers'))) {
    const dir = join(repoDir, 'layers', name);
    // Several layer files are for the build that uses them to report.
    if (await findDefinitionFile(dir, 'layer').catch(() => dir)) continue;
    const old = (await findDefinitionFile(dir, 'profile')) ?? (await findDefinitionFile(dir, 'hat'));
    if (old !== undefined) throw new HatsError('old-layout', `${old} uses the old layout. Rename it to layer${extname(old)}; ${OLD_TO_NEW}`, old);
  }
  for (const [folder, base] of [['hats', 'hat'], ['profiles', 'profile']] as const) {
    for (const name of await listDirs(join(repoDir, folder))) {
      if ((await findDefinitionFile(join(repoDir, folder, name), base)) === undefined) continue;
      throw new HatsError(
        'old-layout',
        `${join(folder, name)} uses the old layout. Everything is a layer now, in layers/<name>/layer.*. ` +
          `Move hats/<name>/hat.* and profiles/<name>/profile.* there, each with the rest of its folder. If a hat and a profile share a name, rename one. ${OLD_TO_NEW}`,
        join(repoDir, folder, name),
      );
    }
  }
}

export interface ResolveOptions {
  repoDir: string;
  hat: string;
  catalog: HarnessCatalog;
  /** Read the hat's files from this copy of its folder, to try a change. Its definition module still loads from the repo. */
  hatFrom?: string;
}

export interface ResolveOutcome {
  hat: ResolvedHat;
  /** Hard findings here have no host: they stop the whole hat. */
  findings: Finding[];
  /** What the layers' instructions were made of. */
  templates: Templates;
}

/** A rules file takes the place of one at the same path in an earlier layer. Changes `layers`; returns what to report. */
function replaceRules(layers: LoadedLayer[]): Finding[] {
  const findings: { finding: Finding; path: string; sides: LoadedLayer[] }[] = [];
  const last = new Map<string, number>();
  for (const [i, layer] of layers.entries()) {
    for (const { path } of layer.rules ?? []) {
      const key = path.toLowerCase();
      const at = last.get(key);
      last.set(key, i);
      if (at === undefined || at === i) continue;
      const earlier = layers[at]!;
      layers[at] = { ...earlier, rules: earlier.rules!.filter((rule) => rule.path.toLowerCase() !== key) };
      const message = `${layer.name}: its rules/${path} replaces the one from ${earlier.name}, which was put on earlier`;
      findings.push({ finding: { severity: 'soft', code: 'layer-content-replaced', message, layer: layer.name, path: `rules/${path}` }, path: key, sides: [earlier, layer] });
    }
  }
  return findings.filter(({ path, sides }) => !sides.every((side) => settles(layers[last.get(path)!]!, side))).map(({ finding }) => finding);
}

/** Every layer `layer` builds on counts as settled by it, and the hat being built settles all. */
export function settles(layer: LoadedLayer, other: LoadedLayer): boolean {
  return layer.name === other.name || layer.kind === 'hat' || layer.below?.includes(other.name) === true;
}

/**
 * Loads a hat and every layer it builds on, in wearing order, and hashes every input.
 *
 * The order is depth first: what a layer builds on comes before it, in the order it lists them, and a
 * layer reached twice keeps its first place. So a layer always comes after everything it builds on.
 *
 * Throws HatsError when the hat itself is missing, malformed or not marked as one. A missing or broken
 * layer below it, or a loop, becomes a hard hat-level finding instead, so build.json can say why.
 */
export async function resolveHat(options: ResolveOptions): Promise<ResolveOutcome> {
  const repoDir = resolve(options.repoDir);
  await refuseOldLayout(repoDir);
  const findings: Finding[] = [];
  const dirOf = (name: string): string => join(repoDir, 'layers', name);
  const hatFile = await findDefinitionFile(dirOf(options.hat), 'layer');
  if (!hatFile) {
    throw new HatsError('hat-not-found', `No hat "${options.hat}" (looked for ${join(dirOf(options.hat), 'layer.*')})`, dirOf(options.hat));
  }
  const hatValue = await loadDefinitionModule(hatFile);

  const repoConfig = await loadRepoConfig(repoDir);

  const layers: LoadedLayer[] = [];
  const hashInputs: string[] = [];
  /** What each layer visited so far builds on. */
  const below = new Map<string, string[]>();
  const lists: { layer: string; names: string[] }[] = [];
  const templates = new Templates(dirOf, below);

  const putOnBelow = async (layer: string, value: unknown, path: readonly string[]): Promise<string[]> => {
    const listed = checkStringArray((value as Record<string, unknown>).layers, `layer ${layer}: layers`);
    const names = [...new Set(listed)];
    for (const name of names) {
      if (listed.indexOf(name) !== listed.lastIndexOf(name)) {
        findings.push({ severity: 'soft', code: 'duplicate-layer', message: `${layer} lists layer "${name}" more than once; it is put on once.`, layer: name });
      }
      await putOn(name, [...path, layer]);
    }
    lists.push({ layer, names });
    return [...new Set(names.flatMap((name) => [...(below.get(name) ?? []), name]))];
  };
  const putOn = async (name: string, path: readonly string[]): Promise<void> => {
    if (path.includes(name)) {
      templates.broken.add(name);
      findings.push({ severity: 'hard', code: 'layer-loop', message: `Layers build on each other in a loop: ${[...path.slice(path.indexOf(name)), name].join(' -> ')}.`, layer: name });
      return;
    }
    if (below.has(name)) return;
    try {
      const file = NAME_PATTERN.test(name) ? await findDefinitionFile(dirOf(name), 'layer') : undefined;
      if (!file) {
        findings.push({ severity: 'hard', code: 'layer-not-found', message: `${path.at(-1)} builds on layer "${name}", but layers/${name}/layer.* doesn't exist.`, layer: name });
        hashInputs.push(`missing:${name}`);
        templates.broken.add(name);
        below.set(name, []);
        return;
      }
      const value = await loadDefinitionModule(file);
      assertDefinition(value, name, dirOf(name));
      // A template takes text from what its layer builds on, so that comes first.
      const builtOn = await putOnBelow(name, value, path);
      below.set(name, [...builtOn]);
      const layer = await loadLayer('layer', dirOf(name), value, templates);
      layer.below = builtOn;
      layers.push(layer);
      hashInputs.push(`layer:${name}:${layer.hash}`);
    } catch (error) {
      if (!(error instanceof HatsError)) throw error;
      findings.push({ severity: 'hard', code: error.code, message: error.message, layer: name });
      hashInputs.push(`broken:${name}`);
      templates.broken.add(name);
      if (!below.has(name)) below.set(name, []);
    }
  };
  assertDefinition(hatValue, options.hat, dirOf(options.hat));
  checkMarked(options.hat, hatValue, hatFile);
  const builtOn = await putOnBelow(options.hat, hatValue, []);
  below.set(options.hat, builtOn);
  const top = await loadLayer('hat', options.hatFrom ?? dirOf(options.hat), hatValue, templates);
  top.below = builtOn;
  findings.push(...templates.notes);
  layers.push(top);
  hashInputs.push(`hat:${top.name}:${top.hash}`);

  const place = new Map(layers.map((layer, i) => [layer.name, i]));
  for (const { layer, names } of lists) {
    const known = names.filter((name) => place.has(name));
    const i = known.findIndex((name, at) => at > 0 && place.get(name)! < place.get(known[at - 1]!)!);
    if (i < 0) continue;
    const [first, second] = [known[i - 1], known[i]];
    findings.push({
      severity: 'soft',
      code: 'layer-order-changed',
      message: `${layer} lists "${first}" before "${second}", but "${second}" goes on first here, because a layer before it builds on it. Where both set the same thing, "${first}" wins.`,
      layer,
    });
  }

  if (layers.length > 1 && layers[0]!.name !== 'baseline') {
    findings.push({
      severity: 'soft',
      code: 'baseline-not-first',
      message: 'By convention a hat puts on the "baseline" layer first, so its starting point shows in the hash and report.',
      layer: top.name,
    });
  }

  const inputsHash = hashParts([COMPILER_VERSION, catalogHash(options.catalog), `repo:${repoConfig.hash}`, ...hashInputs]);
  const omits = new Omits(layers, new Map(lists.map(({ layer, names }) => [layer, names])));
  const shown = omits.instructions(layers.map((layer) => omits.apply(layer)), templates.included);
  // After the omits, so that one for a setting that isn't combined finds it, and nothing is said about it.
  const combined = combinedSettings(shown.layers);
  const worn = combined.layers;
  findings.push(...shown.findings, ...combined.findings);
  findings.push(...replaceRules(worn), ...lostRuleImports(layers, worn));
  const hat: ResolvedHat = {
    name: top.name,
    layers: worn,
    omits,
    leftOut: combined.leftOut,
    keepCodingInstructions: layers.findLast((l) => l.keepCodingInstructions !== undefined)?.keepCodingInstructions ?? true,
    inputsHash,
    repoDir,
    repoConfig: repoConfig.config,
  };
  return { hat, findings, templates };
}
