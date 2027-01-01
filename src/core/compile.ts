import { join, posix, resolve } from 'node:path';
import type {
  BuildContributor,
  BuildJson,
  BuildResult,
  ContributorResult,
  ExternalSource,
  FileChange,
  Finding,
  HarnessCatalog,
  HostBuildStatus,
  HostId,
  LaunchHints,
  ModelBand,
  ModelChoice,
  ResolvedHat,
} from '../types.ts';
import { HOST_FILES, HOST_IDS, HOST_ROOT_DIR } from '../types.ts';
import { acceptedBand, chooseModel, describeEntry, pickedModel, sessionPick } from './band.ts';
import { catalogHash, DEFAULT_CATALOG } from './catalog.ts';
import { composeInstructions } from './instructions.ts';
import { applySystemPrompt } from './system-prompt.ts';
import { LOCAL_FILES, resolveHat, settles } from './load.ts';
import { claudeRuleFiles, codexRuleFindings, ruleImportFindings } from './rules.ts';
import {
  applyModel,
  dropPickedDefaults,
  concatClaudePermissions,
  concatCodexRules,
  mergeSettings,
  renderClaudeSettings,
  renderCodexConfig,
  type SettingsSource,
} from './settings.ts';
import { COMPILER_NAME, COMPILER_VERSION } from './version.ts';

export interface CompileOptions {
  /** The hats repo (holds layers/). */
  repoDir: string;
  /** Hat name (folder under layers/). */
  hat: string;
  /** Base output folder; the hat is written to <outDir>/<hat>/. */
  outDir: string;
  catalog?: HarnessCatalog;
  /** See ResolveOptions. */
  hatFrom?: string;
  /** Sibling modules (plugins, hooks) that add to each built host. Run in order. */
  contributors?: readonly BuildContributor[];
}

/**
 * Pure compile: resolves the hat and returns build.json plus the files to write.
 * Nothing touches disk except reading the hats repo. Apply with writeBuild().
 */
export async function compile(options: CompileOptions): Promise<BuildResult> {
  const catalog = options.catalog ?? DEFAULT_CATALOG;
  const { hat, findings: resolveFindings } = await resolveHat({
    repoDir: options.repoDir,
    hat: options.hat,
    catalog,
    ...(options.hatFrom === undefined ? {} : { hatFrom: options.hatFrom }),
  });
  const hatOutDir = join(resolve(options.outDir), hat.name);
  const findings: Finding[] = [...resolveFindings];
  const band = acceptedBand(hat);
  const changes: FileChange[] = [];
  const hosts = {} as Record<HostId, HostBuildStatus>;
  const permissionSources: BuildJson['permissionSources'] = { 'claude-code': [], codex: [] };
  const marketplaces: Record<string, ExternalSource> = {};

  const hatError = findings.find((f) => f.severity === 'hard' && f.host === undefined);
  if (!hatError && band?.length === 0) {
    findings.push({
      severity: 'hard',
      code: 'empty-model-band',
      message: `The hat's model band is an empty list, so it accepts no model and nothing is built. Leave modelBand out to accept any.`,
      layer: hat.name,
    });
  }

  for (const host of HOST_IDS) {
    if (hatError) {
      hosts[host] = { status: 'skipped', reason: 'hat-error', detail: hatError.message };
      continue;
    }
    if (band?.length === 0) {
      hosts[host] = { status: 'skipped', reason: 'empty-model-band', detail: "The hat's model band is empty." };
      continue;
    }
    let model: { choice: ModelChoice; pick: ModelChoice; band: ModelBand } | undefined;
    if (band !== undefined) {
      const chosen = chooseModel(band, catalog, host);
      if (!chosen.ok) {
        hosts[host] = { status: 'skipped', reason: 'no-acceptable-model', detail: chosen.detail };
        continue;
      }
      const session = sessionPick(hat, host, chosen.choice);
      const { pick, refused } = pickedModel(host, session.settings, chosen.choice, band);
      const from = session.from(pick.model);
      const file = `${LOCAL_FILES[host].settings}${from === undefined || from.kind === 'hat' ? '' : ` in layers/${from.name}`}`;
      model = { choice: chosen.choice, pick, band };
      const found = (code: string, message: string) => findings.push({ severity: 'soft', code, message: `${message} It is in ${file}.`, host, layer: hat.name });
      if (describeEntry(pick) !== describeEntry(chosen.choice)) found('model-picked-in-session', `${describeEntry(pick)} was picked in a session and is used instead of ${describeEntry(chosen.choice)}.`);
      if (refused.length > 0) found('picked-model-not-accepted', `${refused.join(' and ')} was picked in a session, but the hat's model band doesn't accept it, so ${describeEntry(pick)} is used.`);
    }
    const built = await buildHost(host, hat, model, hatOutDir, options.contributors ?? []);
    findings.push(...built.findings);
    const hard = built.findings.find((f) => f.severity === 'hard');
    if (hard) {
      hosts[host] = { status: 'skipped', reason: 'hard-finding', detail: hard.message };
      continue;
    }
    changes.push(...built.changes);
    permissionSources[host] = built.permissionSources as never;
    for (const source of built.sources) {
      const prior = marketplaces[source.name];
      if (!prior) marketplaces[source.name] = source;
      else if (prior.commit !== source.commit) {
        findings.push({
          severity: 'soft',
          code: 'marketplace-commit-differs',
          message: `Marketplace ${source.name} was read at ${prior.commit ?? 'no commit'} for one host and ${source.commit ?? 'no commit'} for ${host}.`,
          host,
        });
      }
    }
    hosts[host] = {
      status: 'built',
      root: HOST_ROOT_DIR[host],
      ...(model === undefined ? {} : { model: model.pick }),
      files: built.changes.filter((c) => c.type === 'write').map((c) => c.path).sort(),
      launch: built.launch,
    };
  }

  if (!findings.some((f) => f.severity === 'hard') && HOST_IDS.every((h) => hosts[h].status === 'skipped')) {
    findings.push({
      severity: 'hard',
      code: 'no-host-built',
      message: 'No harness offers a model in this hat\'s band, so the hat has no build at all.',
      layer: hat.name,
    });
  }

  if (!hatError) findings.push(...(hat.omits?.findings() ?? []));

  const remoteControl = hat.layers.filter((l) => l.remoteControl).map((l) => l.name);
  const build: BuildJson = {
    schema: 2,
    compiler: { name: COMPILER_NAME, version: COMPILER_VERSION },
    hat: hat.name,
    inputsHash: hat.inputsHash,
    inputs: {
      catalog: catalogHash(catalog),
      layers: hat.layers.map((l) => ({ kind: l.kind, name: l.name, hash: l.hash })),
      marketplaces: Object.fromEntries(Object.entries(marketplaces).sort(([a], [b]) => a.localeCompare(b))),
    },
    ...(band === undefined ? {} : { effectiveBand: band }),
    hosts,
    ...(remoteControl.length ? { remoteControl } : {}),
    permissionSources,
    ...(hat.leftOut?.length ? { leftOutSettings: hat.leftOut } : {}),
    findings,
  };
  return {
    hat: hat.name,
    outDir: hatOutDir,
    build,
    changes,
    failed: findings.some((f) => f.severity === 'hard'),
  };
}

interface HostBuild {
  changes: FileChange[];
  findings: Finding[];
  launch: LaunchHints;
  permissionSources: unknown;
  sources: ExternalSource[];
}

async function buildHost(
  host: HostId,
  hat: ResolvedHat,
  model: { choice: ModelChoice; pick: ModelChoice; band: ModelBand } | undefined,
  hatOutDir: string,
  contributors: readonly BuildContributor[],
): Promise<HostBuild> {
  const rootDir = HOST_ROOT_DIR[host];
  const findings: Finding[] = [];
  const changes: FileChange[] = [];
  const launch: { pluginDirs: string[]; args: string[]; env: Record<string, string> } = { pluginDirs: [], args: [], env: {} };
  const sources: ExternalSource[] = [];

  // Contributors first, so their settings sit under every layer.
  const contributed: { name: string; result: ContributorResult }[] = [];
  for (const contributor of contributors) {
    let result: ContributorResult;
    try {
      result = await contributor.contribute({ host, hat, ...(model === undefined ? {} : { model: model.pick }), hatOutDir, rootDir });
    } catch (error) {
      findings.push({
        severity: 'hard',
        code: 'contributor-failed',
        message: `${contributor.name} failed for ${host}: ${(error as Error).message}`,
        host,
      });
      continue;
    }
    contributed.push({ name: contributor.name, result });
    findings.push(...(result.findings ?? []).map((f) => ({ ...f, host: f.host ?? host })));
    for (const change of result.changes ?? []) {
      const problem = checkChangePath(change.path, rootDir);
      if (problem) {
        findings.push({ severity: 'hard', code: 'contributor-bad-path', message: `${contributor.name}: ${problem}`, host, path: change.path });
      } else changes.push(change);
    }
    sources.push(...(result.sources ?? []));
    launch.pluginDirs.push(...(result.launch?.pluginDirs ?? []));
    launch.args.push(...(result.launch?.args ?? []));
    Object.assign(launch.env, result.launch?.env ?? {});
  }

  // Settings: contributors, then layers in wearing order (the hat last).
  const settingsSources: SettingsSource[] = [
    ...contributed.filter((c) => c.result.settings).map((c) => ({ name: `contributor ${c.name}`, settings: c.result.settings! })),
    ...hat.layers.map((l) => ({
      name: `${l.kind} ${l.name}`,
      layer: l.name,
      settings: l.settings[host],
      over: new Set([
        ...hat.layers.filter((other) => other !== l && settles(l, other)).map((other) => `${other.kind} ${other.name}`),
        ...(l.kind === 'hat' ? contributed.map((c) => `contributor ${c.name}`) : []),
      ]),
      ...(l.sessionSettings?.[host] === undefined ? {} : { session: l.sessionSettings[host] }),
    })),
  ];
  const merged = mergeSettings(host, settingsSources);
  findings.push(...merged.findings);
  const settings = merged.settings;
  if (host === 'codex') findings.push(...dropStranded(hat, settings));
  if (model === undefined) dropPickedDefaults(settings);
  else findings.push(...applyModel(host, settings, model.choice, settingsSources, model.pick, model.band, sessionPick(hat, host, model.choice).near));
  const prompt = applySystemPrompt(host, hat, settings, settingsSources);
  findings.push(...prompt.findings);
  if (prompt.file) changes.push({ type: 'write', path: prompt.file.path, content: prompt.file.content });

  let permissionSources: unknown;
  if (host === 'claude-code') {
    const perms = concatClaudePermissions([
      ...hat.layers.map((l) => ({ name: l.name, permissions: l.permissions['claude-code'] })),
      ...contributed.map((c) => ({ name: `contributor ${c.name}`, permissions: c.result.permissions?.['claude-code'] })),
    ]);
    const existing = (settings.permissions ?? {}) as Record<string, unknown>;
    const lists: Record<string, string[]> = {};
    for (const list of ['allow', 'ask', 'deny'] as const) if (perms[list].length > 0) lists[list] = perms[list];
    if (Object.keys(lists).length > 0 || Object.keys(existing).length > 0) settings.permissions = { ...lists, ...existing };
    permissionSources = perms.provenance;
    changes.push({ type: 'write', path: posix.join(rootDir, HOST_FILES['claude-code'].settings), content: renderClaudeSettings(settings), mode: 0o600 });
  } else {
    const rules = concatCodexRules(hat, [
      ...hat.layers.map((l) => ({ name: `${l.kind} ${l.name}`, layer: l.name, rules: l.permissions.codex })),
      ...contributed.map((c) => ({ name: `contributor ${c.name}`, rules: c.result.permissions?.codex ?? '' })),
    ]);
    permissionSources = rules.provenance;
    if (rules.text) changes.push({ type: 'write', path: posix.join(rootDir, HOST_FILES.codex.rules), content: rules.text, mode: 0o600 });
    const session = hat.layers.at(-1)?.codexSessionRules;
    if (session !== undefined) changes.push({ type: 'write', path: posix.join(rootDir, HOST_FILES.codex.sessionRules), content: session, mode: 0o600 });
    changes.push({ type: 'write', path: posix.join(rootDir, HOST_FILES.codex.settings), content: renderCodexConfig(hat, settings), mode: 0o600 });
  }

  const instructions = composeInstructions(hat, host);
  if (instructions !== undefined) {
    changes.push({ type: 'write', path: posix.join(rootDir, HOST_FILES[host].instructions), content: instructions });
  }

  findings.push(...ruleImportFindings(hat, host));
  if (host === 'claude-code') {
    for (const file of claudeRuleFiles(hat)) changes.push({ type: 'write', ...file });
  } else findings.push(...codexRuleFindings(hat));

  // Two writers of one path: the later wins, flagged.
  const byPath = new Map<string, FileChange>();
  for (const change of changes) {
    if (byPath.has(change.path)) {
      findings.push({ severity: 'soft', code: 'file-written-twice', message: `${change.path} is produced twice; the later one is kept.`, host, path: change.path });
    }
    byPath.set(change.path, change);
  }

  const hints: LaunchHints = {};
  if (launch.pluginDirs.length) (hints as { pluginDirs?: string[] }).pluginDirs = launch.pluginDirs;
  if (launch.args.length) (hints as { args?: string[] }).args = launch.args;
  if (Object.keys(launch.env).length) (hints as { env?: Record<string, string> }).env = launch.env;
  return { changes: [...byPath.values()], findings, launch: hints, permissionSources, sources };
}

/**
 * What a Codex table needs one of. Codex refuses its whole config, or a command, over one without.
 * `amazon-bedrock` is the only built-in provider that Codex (0.180.0) lets a config adjust, and it takes no name.
 */
const NEEDED: Readonly<Record<string, readonly string[]>> = { mcp_servers: ['command', 'url'], model_providers: ['name'], marketplaces: ['source'] };

const works = (table: string, name: string, entry: Record<string, unknown>): boolean =>
  (table === 'model_providers' && name === 'amazon-bedrock') || NEEDED[table]!.some((key) => entry[key] !== undefined);

/**
 * A session can turn off or adjust a layer's MCP server. When the layer later drops the server, only what the
 * session set is left, which Codex can't use. The same goes for the other tables in NEEDED, and for
 * what a layer wrote about a server that is omitted, or a table whose rest isn't taken from a layer.
 */
function dropStranded(hat: ResolvedHat, settings: Record<string, unknown>): Finding[] {
  const findings: Finding[] = [];
  for (const layer of hat.layers) {
    for (const table of Object.keys(NEEDED)) {
      const [set, all] = [layer.sessionSettings?.codex?.[table], settings[table]];
      if (!isObject(set) || !isObject(all)) continue;
      const kept = { ...all };
      for (const name of Object.keys(set)) {
        const entry = kept[name];
        if (!isObject(entry) || works(table, name, entry)) continue;
        delete kept[name];
        findings.push({ severity: 'soft', code: 'session-setting-unused', message: `A session changed ${table}.${name}, which no layer brings to Codex any more, so that change is left out.`, host: 'codex', layer: layer.name, path: `${table}.${name}` });
      }
      if (Object.keys(kept).length > 0) settings[table] = kept;
      else delete settings[table];
    }
  }
  for (const table of Object.keys(NEEDED)) {
    const all = settings[table];
    if (!isObject(all)) continue;
    const leftOut = (name: string): boolean => hat.leftOut?.some((l) => l.host === 'codex' && l.path === `${table}.${name}`) === true;
    const kept = Object.fromEntries(Object.entries(all).filter(([name, entry]) => !isObject(entry) || works(table, name, entry) || !(hat.omits?.cut(table, name) || leftOut(name))));
    for (const name of Object.keys(all)) {
      if (Object.hasOwn(kept, name)) continue;
      const why = hat.omits?.cut(table, name) ? 'is omitted' : 'comes from a layer, which is not supported yet';
      findings.push({ severity: 'soft', code: 'omitted-settings-unused', message: `${table}.${name} ${why}, so what is still set for it is left out too.`, host: 'codex', path: `${table}.${name}` });
    }
    if (Object.keys(kept).length > 0) settings[table] = kept;
    else delete settings[table];
  }
  return findings;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A contributor's file must sit inside this host's root, with a clean relative POSIX path. */
function checkChangePath(path: string, rootDir: string): string | undefined {
  if (path.includes('\\')) return `path "${path}" must use "/"`;
  if (posix.isAbsolute(path)) return `path "${path}" must be relative to the hat folder`;
  const normal = posix.normalize(path);
  if (normal !== path || path.split('/').includes('..')) return `path "${path}" must be normalized with no ".."`;
  if (!path.startsWith(`${rootDir}/`)) return `path "${path}" must be inside ${rootDir}/`;
  return undefined;
}

