/**
 * `hats run <hat> --host claude|codex` and `hats resume`.
 *
 * Order of a launch: freshness check (rebuild when the layers changed) -> read build.json (explain a
 * missing host build) -> links for login and the session home -> check that Claude won't delete shared
 * history -> trust sync in -> the layers' MCP servers into .claude.json (Claude) -> start the host with its root env var -> on exit: restore links a host
 * replaced, write trust grants back, keep what the session changed in the hat (src/keep/), record the session for resume, report what else changed in the
 * hat's .claude.json.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BuildContributor, BuildJson, HostBuildStatus, HostId } from '../types.ts';
import { HOST_ROOT_DIR, HOST_ROOT_ENV } from '../types.ts';
import { buildLocked } from '../core/build.ts';
import { HatBusyError, withHatLock } from '../core/lock.ts';
import { DEFAULT_CATALOG, loadCatalog } from '../core/catalog.ts';
import { readAsBuilt } from '../core/as-built.ts';
import { canCompare, hasSettings, keepAllCopies, looksReset } from '../keep/index.ts';
import { assertIsHat, loadRepoConfig } from '../core/load.ts';
import { checkFreshness, readBuildJson } from '../core/freshness.ts';
import { extractAllowlisted, mergeAllowlisted, readClaudeJson, syncClaudeJsonIn, trustedSet, writeBackClaudeTrust } from '../sync/claude-json.ts';
import { syncHatMcpServers } from '../sync/hat-mcp.ts';
import { CLAUDE_MCP_FILE } from '../content/paths.ts';
import { describeClaudeJsonChanges, diffClaudeJson } from '../sync/claude-json-changes.ts';
import { carryCodexTrustIn, readTrust, writeBackCodexTrust } from '../sync/codex-trust.ts';
import { assertLinksNotInUse, createSessionHome, type HostHomes, homeOfSession, isLegacyIsolated, parseHome, realTrustFile, resolveSessionHome, sessionNamedByArgs, trustFileOf } from './home.ts';
import { accountOutDir, accountStateDir, OVERRIDING_AUTH_ENV, remoteControlBlockers, signedInEmail } from './accounts.ts';
import { ownSkillsOff } from './codex-skills.ts';
import { modelArgs } from './model-band.ts';
import { discoverCodexSession } from './codex-sessions.ts';
import {
  type BookkeepingPolicy,
  bookkeepingEnv,
  bookkeepingLinks,
  CODEX_BYPASS_HOOK_TRUST_FLAG,
  claudeArgsChooseSession,
  claudeArgsContinue,
  claudeArgsRunSubcommand,
  HOST_LABEL,
  hostBinary,
  SCRUBBED_ENV,
} from './hosts.ts';
import { describeLinkOutcomes, ensureLinks, type LinkOutcome, type LinkSpec } from './links.ts';
import { LOGIN_ENV, type LoginPlan, pickLoginStrategy } from './login.ts';
import {
  type Env,
  HOST_ENV,
  HAT_ENV,
  REAL_CLAUDE_DIR_ENV,
  REAL_CODEX_HOME_ENV,
  type RealHomes,
  resolveOutDir,
  resolveRealHomes,
  SESSION_ENV,
  stateDir as defaultStateDir,
} from './paths.ts';
import { historyPreflight } from './retention.ts';
import { listSessions, saveSession, type SessionRecord } from './state.ts';
import { startLaunchTrustWatcher } from '../watch/index.ts';

/** Exit code when the hat has no build for the requested host. */
export const EXIT_NO_BUILD = 3;

export class MissingBuildError extends Error {
  readonly exitCode = EXIT_NO_BUILD;
}

export type SpawnHost = (command: string, args: readonly string[], options: { env: Record<string, string>; cwd: string }) => Promise<number | null>;

export interface RunOptions {
  hat: string;
  host: HostId;
  /** Hats repo (default: cwd). */
  repoDir: string;
  /** Output folder; see resolveOutDir. */
  out?: string;
  /** Harness catalog file. */
  catalog?: string;
  /** Args after `--`, passed to the host as given. */
  args?: readonly string[];
  /** Folder the session runs in (default: process.cwd()). */
  cwd?: string;
  env?: Env;
  /** Login strategy name; default from AGENT_HATS_LOGIN_CLAUDE / _CODEX, then per-root. */
  login?: string;
  /**
   * Claude only: the account asked for by name, for hats that need Remote Control. It gets its
   * own root and login. The launch is refused when it can't be used.
   */
  account?: string;
  /** Claude only: the account when none is asked for. Called only for hats that need Remote Control. */
  defaultAccount?: () => Promise<string | undefined>;
  /** 'none' links nothing from the real home (isolated / blind-subject launches). */
  bookkeeping?: BookkeepingPolicy;
  /** Where sessions are kept: separate, shared, isolated or an absolute folder (home.ts). Default: hats.config's `home`, then separate. */
  home?: string;
  /** Trust sync in at launch and write-back at exit (default true, false for an isolated home). */
  syncTrust?: boolean;
  /** Watch trust while the session runs (default true when trust syncs; src/watch/). */
  watchTrust?: boolean;
  /** Claude only: after the session, report what changed in the hat's .claude.json (default true). */
  reportChanges?: boolean;
  /** 'auto' rebuilds a stale hat; 'never' uses build.json as it is. */
  rebuild?: 'auto' | 'never';
  /** Freshness check without marketplace lookups (they count as unverified, not stale). */
  offline?: boolean;
  /** Codex only, opt-in: pass --dangerously-bypass-hook-trust. */
  codexBypassHookTrust?: boolean;
  /** Claude only, opt-in: let this session clean up shared history as the real home would. */
  allowHistoryCleanup?: boolean;
  /** Set by `hats resume`. */
  resume?: { hostSessionId: string | undefined; from: SessionRecord };
  /** Contributors for a rebuild (default: the CLI's defaultContributors()). */
  contributors?: readonly BuildContributor[];
  /** Test seams. */
  spawnHost?: SpawnHost;
  stateDir?: string;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface PreparedLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  root: string;
  real: RealHomes;
  login: LoginPlan;
  links: LinkSpec[];
  linkOutcomes: LinkOutcome[];
  record: SessionRecord;
  /** The file folder trust is written back to; undefined when this launch syncs none. */
  trustFile: string | undefined;
  /** Whether the launcher wrote a transcript period in the root's settings.json, which a file that is reset loses. */
  periodWritten: boolean;
  /** Folders the hat trusted when the session started; only later grants are written back. */
  trustedBefore: ReadonlySet<string>;
  notes: string[];
  build: BuildJson;
  /** Removed when the session ends. */
  tempDir?: string;
}

function missingBuildMessage(hat: string, host: HostId, build: BuildJson | undefined, outDir: string): string {
  if (!build) return `Hat "${hat}" has no build in ${outDir}. Run \`hats build ${hat}\` and check its findings.`;
  const status = build.hosts[host];
  const others = (Object.keys(build.hosts) as HostId[]).filter((h) => h !== host && build.hosts[h].status === 'built');
  const reason = status && status.status === 'skipped' ? `${status.detail} (${status.reason})` : 'no record for this host';
  const tail = others.length ? ` It is built for ${others.map((h) => HOST_LABEL[h]).join(', ')}.` : '';
  return `Hat "${hat}" has no ${HOST_LABEL[host]} build: ${reason}.${tail}`;
}

export async function freshBuild(options: RunOptions, outDir: string, log: (line: string) => void): Promise<BuildJson | undefined> {
  const build = await readyBuild(options, outDir, log);
  const hatOut = join(outDir, options.hat);
  // Also for a build used because the hat was busy, or couldn't be read or compared.
  if (build && (!(await hasSettings(hatOut, build, [options.host])) || (await looksReset(hatOut, options.host)))) {
    throw new MissingBuildError(`A settings file is missing from the build of hat "${options.hat}" in ${outDir}, or was reset, so a session would start without what its layers set. ${options.rebuild === 'never' ? 'Launch it once without --no-rebuild.' : 'It is written again at the next launch that can build the hat.'}`);
  }
  return build;
}

async function readyBuild(options: RunOptions, outDir: string, log: (line: string) => void): Promise<BuildJson | undefined> {
  if (options.rebuild === 'never') return readBuildJson(join(outDir, options.hat));
  try {
    return await withHatLock(options.repoDir, options.hat, () => freshBuildLocked(options, outDir, log), 20_000);
  } catch (error) {
    const existing = error instanceof HatBusyError ? await readBuildJson(join(outDir, options.hat)) : undefined;
    if (!existing) throw error;
    log(`hats: ${(error as Error).message}; using the existing build.`);
    return existing;
  }
}

/** Soft findings that change what the person gets, or what happened to something of theirs. */
const SAID: ReadonlySet<string> = new Set(['session-setting-unused', 'your-file-replaced', 'root-set-aside', 'instructions-replaced', 'setting-not-combined', 'setting-incomplete', 'codex-needs-layer-setting', 'edited-file-copied']);

async function freshBuildLocked(options: RunOptions, outDir: string, log: (line: string) => void): Promise<BuildJson | undefined> {
  const hatOut = join(outDir, options.hat);
  const catalog = options.catalog ? await loadCatalog(resolve(options.catalog)) : DEFAULT_CATALOG;
  await assertIsHat(options.repoDir, options.hat);
  // Before the freshness check: what it keeps goes into the hat, so the hat is then newer than its build.
  let said: string[] = [];
  try {
    const kept = await keepAllCopies({ repoDir: resolve(options.repoDir), hat: options.hat, hatOutDir: hatOut, catalog });
    said = kept.lines;
    for (const line of said) log(`hats: ${line}`);
    if (kept.failed) throw kept.failed;
  } catch (error) {
    log(`hats: couldn't compare this build with what was changed in it (${(error as Error).message}), so it is used as it is, without a rebuild.`);
    return readBuildJson(hatOut);
  }
  let fresh: boolean;
  let reasons: string[] = [];
  try {
    const check = await checkFreshness({ repoDir: options.repoDir, hat: options.hat, outDir, catalog, offline: options.offline });
    fresh = check.fresh && (check.recorded === undefined || (await canCompare(hatOut)));
    reasons = check.reasons ?? [];
    const existing = await readBuildJson(hatOut);
    const asBuilt = await readAsBuilt(hatOut);
    if (existing && (!(await hasSettings(hatOut, existing)) || asBuilt?.reset)) {
      fresh = false;
      reasons = [...reasons, 'a settings file is missing from the build, or was reset'];
    } else if (fresh && asBuilt?.kept) {
      fresh = false;
      reasons = ['what was kept from this build may have been changed or removed since'];
    }
  } catch (error) {
    const existing = await readBuildJson(hatOut);
    if (!existing) throw error;
    log(`hats: couldn't check whether "${options.hat}" is up to date (${(error as Error).message}); using the existing build.`);
    return existing;
  }
  if (fresh) return readBuildJson(hatOut);
  log(`hats: "${options.hat}" changed since its last build; rebuilding.`);
  for (const reason of reasons) log(`hats:   ${reason}`);
  const contributors = options.contributors ?? (await (await import('../contributors.ts')).defaultContributors());
  const result = await buildLocked({ repoDir: options.repoDir, hat: options.hat, outDir, catalog, contributors });
  for (const line of result.kept ?? []) if (!said.includes(line)) log(`hats: ${line}`);
  for (const f of result.build.findings) {
    if (SAID.has(f.code)) log(`hats: ${f.message}`);
    if (f.severity === 'hard') log(`hats: error [${f.code}]${f.host ? ` ${f.host}` : ''}: ${f.message}`);
  }
  return result.build;
}

function hostArgs(options: RunOptions, status: Extract<HostBuildStatus, { status: 'built' }>, hatOut: string, sessionId: string, hostOnlyArgs: readonly string[], user: readonly string[]) {
  const launchArgs = [...(status.launch.args ?? [])];
  let hostSessionId: string | undefined;
  let source: SessionRecord['hostSessionIdSource'] = 'unknown';
  const args: string[] = [];
  if (options.host === 'claude-code') {
    for (const dir of status.launch.pluginDirs ?? []) args.push('--plugin-dir', resolve(hatOut, dir));
    args.push(...launchArgs, ...hostOnlyArgs);
    if (options.resume) {
      hostSessionId = options.resume.hostSessionId;
      if (hostSessionId) args.push('--resume', hostSessionId);
      else args.push('--continue');
      source = hostSessionId ? 'assigned' : 'unknown';
    } else if (!claudeArgsChooseSession(user)) {
      hostSessionId = sessionId;
      source = 'assigned';
      args.push('--session-id', sessionId);
    }
  } else {
    args.push(...launchArgs, ...hostOnlyArgs);
    if (options.codexBypassHookTrust) args.push(CODEX_BYPASS_HOOK_TRUST_FLAG);
    if (options.resume) {
      hostSessionId = options.resume.hostSessionId;
      args.push('resume', ...(hostSessionId ? [hostSessionId] : ['--last']));
      source = hostSessionId ? 'assigned' : 'unknown';
    }
  }
  args.push(...user);
  return { args, hostSessionId, source };
}

/** Why a session can't be resumed on another account. */
export const isolatedStays = (id: string) => `Session ${id} ran with --isolated, so it can't move to another account.`;

/** The session home for this launch: what the caller asked for, the home of the session being resumed, hats.config, then separate. */
async function chooseHome(options: RunOptions, records: readonly SessionRecord[], ctx: { repoDir: string; state: string; real: RealHomes; account: string | undefined; notes: string[] }): Promise<{ home: string; isolated: boolean }> {
  const resumed = options.resume?.from ?? sessionNamedByArgs(records, options.host, options.args ?? []);
  const found = resumed && (await homeOfSession(records, resumed, { real: ctx.real, stateDir: ctx.state }));
  if (found?.isolated && found.account !== ctx.account) throw new Error(isolatedStays(resumed?.id ?? ''));
  if (options.home !== undefined) return { home: options.home, isolated: options.home === 'isolated' };
  if (found) return found;
  let configured: string | undefined;
  try {
    configured = (await loadRepoConfig(ctx.repoDir)).config.home;
  } catch (error) {
    ctx.notes.push(`couldn't read the home setting from hats.config (${(error as Error).message}); keeping this session in the separate home.`);
  }
  return { home: configured === undefined ? 'separate' : parseHome(configured, ctx.repoDir, ctx.real.home), isolated: false };
}

/**
 * Before session homes existed, --isolated kept its sessions in the root. Moves them to the hat's
 * isolated home, so that linking the root to another home doesn't put them there.
 */
async function moveIsolatedOut(host: HostId, root: string, home: HostHomes): Promise<string[]> {
  const at = join(root, host === 'claude-code' ? 'projects' : 'sessions');
  if (!(await lstat(at).catch(() => undefined))?.isDirectory()) return [];
  const outcomes = await ensureLinks(root, bookkeepingLinks(host, home), 'launch');
  const main = outcomes[0];
  if (main?.action !== 'adopted') return describeLinkOutcomes(outcomes);
  return [`moved this hat's earlier --isolated sessions to ${host === 'claude-code' ? home.claudeDir : home.codexHome}; \`hats resume <id>\` still opens them.${main.kept ? ` The originals stay at ${main.kept}.` : ''}`, ...describeLinkOutcomes(outcomes.slice(1))];
}

/** Tells someone whose hat used their own home where the earlier sessions are and how to reach them. */
function movedAwayNotes(outcomes: readonly LinkOutcome[], host: HostId, real: RealHomes, home: HostHomes): string[] {
  const own = host === 'claude-code' ? real.claudeDir : real.codexHome;
  const name = host === 'claude-code' ? 'projects' : 'sessions';
  if (!outcomes.some((o) => o.name === name && o.action === 'relinked' && o.from === join(own, name))) return [];
  return [
    `this hat now keeps sessions in ${host === 'claude-code' ? home.claudeDir : home.codexHome}, apart from your own ${HOST_LABEL[host]} home.`,
    `  Its earlier sessions are untouched in ${own}: \`hats resume --list\` shows them and \`hats resume <id>\` opens them there.`,
    `  One the list doesn't show: \`hats run <hat> --host ${host === 'claude-code' ? 'claude' : 'codex'} --home shared -- ${host === 'claude-code' ? '--resume' : 'resume'} <id>\`.`,
    `  To keep using your own home, pass --home shared or set home: 'shared' in hats.config.`,
  ];
}

/** Copies folder trust from `source` into the hat's config. Returns notes. */
async function carryTrustIn(host: HostId, source: string, root: string): Promise<string[]> {
  if (host === 'claude-code') {
    await syncClaudeJsonIn({ realFile: source, hatFile: join(root, '.claude.json') });
    return [];
  }
  const result = await carryCodexTrustIn({ realConfig: source, hatConfig: join(root, 'config.toml') });
  return result.refused.map((r) => `couldn't carry trust for ${r.path} into the hat: ${r.reason}`);
}

/** Folders the hat's own config trusts. */
async function trustedFolders(host: HostId, root: string): Promise<Set<string>> {
  if (host === 'claude-code') return trustedSet((await readClaudeJson(join(root, '.claude.json'))) ?? {});
  const trust = readTrust((await readFile(join(root, 'config.toml'), 'utf8').catch(() => '')));
  return new Set([...trust].filter(([, level]) => level === 'trusted').map(([path]) => path));
}

/** Writes folder trust granted in the session to `target`. */
async function carryTrustOut(host: HostId, target: string, root: string, before: ReadonlySet<string>): Promise<{ changed: string[]; refused: { path: string; reason: string }[] }> {
  if (host === 'claude-code') return { changed: await writeBackClaudeTrust({ realFile: target, hatFile: join(root, '.claude.json'), before }), refused: [] };
  return writeBackCodexTrust({ realConfig: target, hatConfig: join(root, 'config.toml'), before });
}

/** Everything up to starting the host. Writes links, synced files and nothing else. */
export async function prepareLaunch(options: RunOptions): Promise<PreparedLaunch> {
  const env: Env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  if (options.codexBypassHookTrust && options.host !== 'codex') throw new Error('--codex-bypass-hook-trust applies to --host codex only.');
  if (options.account !== undefined && options.host !== 'claude-code') throw new Error('--account applies to --host claude only.');

  const repoDir = resolve(options.repoDir);
  const baseOutDir = resolveOutDir({ out: options.out, repoDir, env });
  const builtIn = async (dir: string) => {
    const json = await freshBuild({ ...options, repoDir }, dir, log);
    const hostStatus = json?.hosts?.[options.host];
    if (!json || !hostStatus || hostStatus.status !== 'built') {
      throw new MissingBuildError(missingBuildMessage(options.hat, options.host, json, dir));
    }
    return { buildJson: json, status: hostStatus };
  };
  // The plain build says whether the hat needs Remote Control, which decides if an account applies.
  let outDir = baseOutDir;
  let { buildJson, status } = await builtIn(outDir);
  const remoteControl = options.host === 'claude-code' ? buildJson.remoteControl : undefined;
  if (options.account !== undefined && !remoteControl) {
    throw new Error(
      `Can't use account ${options.account}: "${options.hat}" doesn't need Remote Control, so it has one sign-in of its own. To choose accounts for it, set remoteControl: true in one of its layers or in the hat. You then sign in separately for each hat, account and machine.`,
    );
  }
  const account = remoteControl ? (options.account ?? (await options.defaultAccount?.())) : undefined;
  const strategy = pickLoginStrategy(options.host, options.login ?? env[LOGIN_ENV[options.host]]);
  if (account !== undefined && strategy.name !== 'per-root') {
    const from = options.account === undefined ? ' (your default)' : '';
    throw new Error(`Account ${account}${from} needs the per-root login strategy, not ${strategy.name}: each account keeps its own sign-in.`);
  }
  if (account !== undefined) {
    outDir = accountOutDir(baseOutDir, account);
    if (options.rebuild === 'never') {
      // Only a launch on the account rebuilds its root, so "as it is" can be older than the plain build.
      const existing = await readBuildJson(join(outDir, options.hat));
      const isCurrent = existing?.inputsHash === buildJson.inputsHash && isDeepStrictEqual(existing.inputs, buildJson.inputs);
      if (!isCurrent) {
        throw new MissingBuildError(`Hat "${options.hat}" has ${existing ? `a build for account ${account} that doesn't match its plain one` : `no build for account ${account}`}. Launch it on ${account} once without --no-rebuild.`);
      }
    }
    ({ buildJson, status } = await builtIn(outDir));
  }

  const hatOut = join(outDir, options.hat);
  const cwd = resolve(options.cwd ?? process.cwd());
  const heldModel = (root: string, launcherSettings?: Readonly<Record<string, unknown>>) =>
    modelArgs({ build: buildJson, host: options.host, root, cwd, env, args: options.args ?? [], ...(launcherSettings === undefined ? {} : { launcherSettings }) });
  await heldModel(join(hatOut, HOST_ROOT_DIR[options.host])); // Before anything is written, because it can refuse the launch.
  const rootPath = join(hatOut, HOST_ROOT_DIR[options.host]);
  await mkdir(rootPath, { recursive: true });
  // The same real path every time: Claude keys its Keychain entry to the config folder.
  const root = await realpath(rootPath);
  const real = await resolveRealHomes(env);
  const state = options.stateDir ?? defaultStateDir(env, real.home);
  const policy: BookkeepingPolicy = options.bookkeeping ?? 'link';
  const homeNotes: string[] = [];
  const rootId = { hat: options.hat, outDir: baseOutDir, account };
  const homeCtx = { real, stateDir: state, root: rootId };
  const records = policy === 'link' ? await listSessions(state) : [];
  const chosen = policy === 'link' ? await chooseHome(options, records, { repoDir, state, real, account, notes: homeNotes }) : undefined;
  const home = chosen && resolveSessionHome(chosen.home, homeCtx);
  const isolated = chosen?.isolated === true;
  const syncTrust = options.syncTrust ?? (home !== undefined && !isolated);

  const login = strategy.plan({ host: options.host, hat: options.hat, real, stateDir: accountStateDir(state, account), platform: options.platform ?? process.platform });
  const links = [...login.links, ...(home ? bookkeepingLinks(options.host, home) : [])];
  if (options.host === 'claude-code') await assertLinksNotInUse(root, links);
  if (home) await createSessionHome(home, options.host);
  if (home && records.some((r) => isLegacyIsolated(r) && r.host === options.host && r.hat === options.hat && r.account === account && resolve(r.outDir) === resolve(baseOutDir))) {
    homeNotes.push(...(await moveIsolatedOut(options.host, root, resolveSessionHome('isolated', homeCtx))));
  }
  const linkOutcomes = await ensureLinks(root, links, 'launch');
  const notes = [...homeNotes, ...login.notes, ...describeLinkOutcomes(linkOutcomes)];
  // Printed now: the links have moved, so if something below stops the launch, the next one can't tell.
  if (home && !home.shared) for (const note of movedAwayNotes(linkOutcomes, options.host, real, home)) log(`hats: ${note}`);
  let hostOnlyArgs: string[] = [];
  let periodWritten = false;
  let launcherSettings: Readonly<Record<string, unknown>> | undefined;
  if (options.host === 'claude-code') {
    const history = await historyPreflight({
      root,
      ownHome: home?.shared === true,
      cwd,
      args: options.args ?? [],
      startsSession: options.resume !== undefined || !claudeArgsRunSubcommand(options.args ?? []),
      allowCleanup: options.allowHistoryCleanup ?? false,
      now: now(),
    });
    hostOnlyArgs = history.args;
    launcherSettings = history.settings;
    notes.push(...history.notes);
    periodWritten = history.written === true;
  } else if (!home?.shared) {
    const skills = await ownSkillsOff({ userHome: real.home, root, cwd, resumedCwd: sessionNamedByArgs(records, 'codex', options.args ?? [])?.cwd, args: options.args ?? [], platform: options.platform ?? process.platform });
    hostOnlyArgs = skills.args;
    notes.push(...skills.notes);
  }

  const model = await heldModel(root, launcherSettings);
  notes.push(...model.notes);

  let trustFile: string | undefined;
  if (syncTrust) {
    const own = await realTrustFile(real, options.host);
    trustFile = home ? await trustFileOf(home, real, options.host) : own;
    for (const file of new Set([own, trustFile])) {
      // A file that can't be used costs a note, except the shared one, where the person should fix it first.
      try {
        notes.push(...(await carryTrustIn(options.host, file, root)));
      } catch (error) {
        if (home?.shared !== false) throw error;
        notes.push(`couldn't read folder trust from ${file}: ${(error as Error).message}`);
      }
    }
  }
  const trustedBefore = trustFile === undefined ? new Set<string>() : await trustedFolders(options.host, root);

  // Not part of trust sync: these come from the layers, not from your own config.
  if (options.host === 'claude-code') {
    const own = (await readAsBuilt(hatOut))?.ownServers ?? {};
    notes.push(...(await syncHatMcpServers({ serversFile: join(root, CLAUDE_MCP_FILE), hatFile: join(root, '.claude.json'), own })));
  }

  if (remoteControl) {
    const email = signedInEmail(await readClaudeJson(join(root, '.claude.json')).catch(() => undefined));
    if (account !== undefined) notes.push(`${options.hat} on account ${account} (${email ? `last signed in as ${email}` : 'no sign-in recorded yet'})`);
    if (!email && strategy.name === 'per-root') {
      notes.push(`${options.hat} needs Remote Control (set by ${remoteControl.join(', ')}), which takes a separate /login sign-in for each hat, account and machine, and again when one expires. None is recorded here yet.`);
    }
    const args = options.args ?? [];
    if ((options.resume && !options.resume.hostSessionId) || claudeArgsContinue(args)) {
      notes.push(`this carries on an earlier conversation, which goes to ${account === undefined ? "the hat's own sign-in" : `account ${account}`} whichever account it began on`);
    }
  }

  let tempDir: string | undefined;
  let settingsArgs: string[] = [];
  if (model.settings?.secret) {
    tempDir = await mkdtemp(join(tmpdir(), 'agent-hats-launch-'));
    settingsArgs = ['--settings', join(tempDir, 'settings.json')];
    await writeFile(settingsArgs[1]!, model.settings.json, { mode: 0o600 });
  } else if (model.settings) settingsArgs = ['--settings', model.settings.json];

  const id = randomUUID();
  const { args, hostSessionId, source } = hostArgs(options, status, hatOut, id, [...hostOnlyArgs, ...model.args, ...settingsArgs], model.userArgs);
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && !SCRUBBED_ENV.includes(key) && !model.dropEnv.includes(key)) childEnv[key] = value;
  if (remoteControl) {
    const dropped = OVERRIDING_AUTH_ENV.filter((key) => childEnv[key]);
    for (const key of OVERRIDING_AUTH_ENV) delete childEnv[key];
    if (dropped.length) notes.push(`left ${dropped.join(', ')} out of the session: Remote Control needs the /login sign-in, and ${dropped.length > 1 ? 'they' : 'it'} would replace it`);
  }
  Object.assign(childEnv, status.launch.env ?? {}, bookkeepingEnv(options.host, home));
  if (remoteControl) {
    const blocking = remoteControlBlockers(childEnv, await readClaudeJson(join(root, 'settings.json')).catch(() => undefined));
    if (blocking.length) notes.push(`Remote Control won't be available in this session while ${blocking.join(', ')} is set`);
  }
  childEnv[HOST_ROOT_ENV[options.host]] = root;
  childEnv[HAT_ENV] = options.hat;
  childEnv[HOST_ENV] = options.host;
  childEnv[SESSION_ENV] = id;
  childEnv[REAL_CLAUDE_DIR_ENV] = real.claudeDir;
  childEnv[REAL_CODEX_HOME_ENV] = real.codexHome;

  const record: SessionRecord = {
    schema: 1,
    id,
    hat: options.hat,
    host: options.host,
    cwd,
    repoDir,
    outDir: baseOutDir,
    ...(account !== undefined ? { account } : {}),
    startedAt: now().toISOString(),
    ...(hostSessionId ? { hostSessionId } : {}),
    hostSessionIdSource: source,
    args: [...(options.args ?? [])],
    login: login.strategy,
    bookkeeping: policy,
    ...(home ? { home: home.id } : {}),
    ...(isolated ? { isolated: true as const } : {}),
  };
  return { command: hostBinary(options.host, env), args, env: childEnv, cwd, root, real, login, links, linkOutcomes, record, trustFile, trustedBefore, notes, build: buildJson, periodWritten, ...(tempDir === undefined ? {} : { tempDir }) };
}

export interface FinishResult {
  record: SessionRecord;
  notes: string[];
  trustWrittenBack: string[];
}

/** After the host exits: restore links, write trust back, record the session. */
export async function finishLaunch(prepared: PreparedLaunch, exitCode: number | null, options: Pick<RunOptions, 'stateDir' | 'env' | 'now' | 'catalog'> = {}): Promise<FinishResult> {
  const env: Env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const notes: string[] = [];
  const outcomes = await ensureLinks(prepared.root, prepared.links, 'exit');
  notes.push(...describeLinkOutcomes(outcomes));

  let trustWrittenBack: string[] = [];
  if (prepared.trustFile !== undefined) {
    const realFile = prepared.trustFile;
    try {
      const result = await carryTrustOut(prepared.record.host, realFile, prepared.root, prepared.trustedBefore);
      trustWrittenBack = result.changed;
      for (const r of result.refused) notes.push(`couldn't write trust for ${r.path} back to ${realFile}: ${r.reason}`);
    } catch (error) {
      // The session is over: a config file that can't be parsed, read or written costs a note, not
      // the host's exit code or the session record.
      notes.push(`couldn't write trust granted in the session back to ${realFile}: ${(error as Error).message}`);
    }
  }

  // A blind subject's root is thrown away, and what happens there says nothing about the hat.
  if (prepared.record.bookkeeping !== 'none') {
    try {
      const { repoDir, hat } = prepared.record;
      const catalog = options.catalog ? await loadCatalog(resolve(options.catalog)) : DEFAULT_CATALOG;
      const kept = await withHatLock(repoDir, hat, () => keepAllCopies({ repoDir, hat, hatOutDir: dirname(prepared.root), now: now(), catalog, periodWritten: prepared.periodWritten }));
      notes.push(...kept.lines);
      if (kept.failed) throw kept.failed;
    } catch (error) {
      notes.push(`couldn't keep what the session changed yet; the next launch tries again: ${(error as Error).message}`);
    }
  }

  const endedAt = now();
  const record: SessionRecord = { ...prepared.record, endedAt: endedAt.toISOString(), exitCode };
  if (record.host === 'codex' && !record.hostSessionId) {
    const match = await discoverCodexSession({
      // Not through the root: its link may belong to a later launch by now.
      sessionsDir: prepared.links.find((l) => l.name === 'sessions')?.target ?? join(prepared.root, 'sessions'),
      cwd: record.cwd,
      startedAt: new Date(record.startedAt),
      endedAt,
    });
    if (match.id) record.hostSessionId = match.id;
    record.hostSessionIdSource = match.source;
  }
  const state = options.stateDir ?? defaultStateDir(env, prepared.real.home);
  await saveSession(state, record);
  return { record, notes, trustWrittenBack };
}

export const defaultSpawnHost: SpawnHost = (command, args, options) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args], { env: options.env, cwd: options.cwd, stdio: 'inherit' });
    // The terminal sends Ctrl-C to the host itself; the launcher waits so it can finish up.
    const ignore = () => {};
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
    const onTerm = forward('SIGTERM');
    const onHup = forward('SIGHUP');
    process.on('SIGINT', ignore);
    process.on('SIGQUIT', ignore);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    const cleanup = () => {
      process.off('SIGINT', ignore);
      process.off('SIGQUIT', ignore);
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
    };
    child.on('error', (error: NodeJS.ErrnoException) => {
      cleanup();
      if (error.code === 'ENOENT') {
        const variable = command.includes('codex') ? 'AGENT_HATS_CODEX_BIN' : 'AGENT_HATS_CLAUDE_BIN';
        reject(new Error(`couldn't start "${command}": not found on PATH. Install it or set ${variable}.`));
      } else reject(error);
    });
    child.on('exit', (code, signal) => {
      cleanup();
      resolvePromise(code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : null));
    });
  });

function signalNumber(signal: NodeJS.Signals): number | undefined {
  const table: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return table[signal];
}

/**
 * Reads the hat's .claude.json before the host starts and returns a function that reads it
 * again after the exit steps and describes the difference. Nothing is written, and a file that
 * can't be read or compared costs a note, never the launch or the host's exit code. Error text is
 * left out of the note, because a parse error can quote the file.
 */
async function watchClaudeJson(prepared: PreparedLaunch): Promise<() => Promise<string[]>> {
  const hatFile = join(prepared.root, '.claude.json');
  const failed = [`couldn't tell what the session changed in ${hatFile}.`];
  const before = await readClaudeJson(hatFile).then((json) => json ?? {}, () => undefined);
  return async () => {
    if (!before) return failed;
    try {
      const after = (await readClaudeJson(hatFile)) ?? {};
      let real: Record<string, unknown> | undefined;
      if (prepared.trustFile !== undefined) {
        // What the next launch carries in: your own file, plus folder trust kept in the hats' home.
        const read = (file: string) => readClaudeJson(file).catch(() => undefined);
        const own = await read(await realTrustFile(prepared.real, 'claude-code'));
        const kept = await read(prepared.trustFile);
        real = own || kept ? mergeAllowlisted(own ?? {}, extractAllowlisted(kept ?? {})).result : undefined;
      }
      const lines = describeClaudeJsonChanges(diffClaudeJson(before, after, real));
      if (!lines.length) return [];
      return [`changed in this hat's .claude.json while the session ran (apart from MCP servers the hat keeps, none of it was copied to your layers or your own config):`, ...lines.map((l) => `  ${l}`)];
    } catch {
      return failed;
    }
  };
}

/** The whole launch. Returns the host's exit code. */
export async function runHat(options: RunOptions): Promise<number> {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const prepared = await prepareLaunch(options);
  try {
    return await runPrepared(prepared, options, log);
  } finally {
    if (prepared.tempDir) await rm(prepared.tempDir, { recursive: true, force: true });
  }
}

async function runPrepared(prepared: PreparedLaunch, options: RunOptions, log: (line: string) => void): Promise<number> {
  for (const note of prepared.notes) log(`hats: ${note}`);
  let code: number | null = null;
  let failure: unknown;
  const changes = prepared.record.host === 'claude-code' && options.reportChanges !== false ? await watchClaudeJson(prepared) : undefined;
  // Trust granted on either side while the session runs (src/watch/); quiet until the host exits.
  const watcher = options.watchTrust === false ? undefined : await startLaunchTrustWatcher(prepared);
  try {
    code = await (options.spawnHost ?? defaultSpawnHost)(prepared.command, prepared.args, { env: prepared.env, cwd: prepared.cwd });
  } catch (error) {
    failure = error;
  }
  const watched = await watcher?.stop();
  const finished = await finishLaunch(prepared, code, options);
  for (const note of finished.notes) log(`hats: ${note}`);
  for (const problem of watched?.errors ?? []) log(`hats: trust watcher: ${problem}`);
  const writtenBack = [...new Set([...(watched?.trustWrittenBack ?? []), ...finished.trustWrittenBack])].sort();
  if (writtenBack.length) log(`hats: ${prepared.record.home === 'shared' ? `trusted in your own ${HOST_LABEL[options.host]} config too` : 'trusted for your other hats too'}: ${writtenBack.join(', ')}`);
  for (const line of (await changes?.()) ?? []) log(`hats: ${line}`);
  if (failure) throw failure;
  return code ?? 1;
}
