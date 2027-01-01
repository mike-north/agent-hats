/**
 * The blind-subject launch recipe ("an empty home plus memory off").
 *
 * A blind subject is a profile session that must not see anything a previous session, another
 * profile, or the person's own setup left behind. So each launch gets:
 * - a fresh config root: the compiled files from build.json copied into a seat ("slot") folder
 *   that is emptied first, so transcripts, auto memory and caches of the last subject are gone;
 * - an empty HOME (and XDG folders and TMPDIR inside it), so the host and the subject's shell find
 *   no dotfiles, no ~/.claude.json, no user skills, no git or gh config;
 * - an environment allowlist: only what a shell needs to run, plus vars you pass by name;
 * - memory off: Claude `autoMemoryEnabled: false` / `autoDreamEnabled: false` in settings and
 *   CLAUDE_CODE_DISABLE_AUTO_MEMORY / CLAUDE_CODE_DISABLE_ORG_MEMORY; Codex `[features] memories`
 *   and `external_agent_memory_import` off and `[memories]` generate/use off;
 * - no bookkeeping links and no trust sync with the real home.
 *
 * The seat's path stays the same between launches, because Claude keys its Keychain login to the
 * config folder's path and Codex may key a keyring entry the same way: a seat signs in once. The
 * login files live in the seat's own state folder, never in the real home. A seat's .claude.json
 * is cut back to account and first-run keys before each launch, so no folder history carries over.
 *
 * After the session the root (transcripts) and the subject's HOME move to runs/<session>/ for the
 * investigator, out of the next subject's reach.
 *
 * What this does not do: stop a subject with a shell from reading absolute paths elsewhere on the
 * machine. That is the environment's job (DX research write-up, finding 1): run seats as their own
 * OS user, container or VM when blindness has to hold against a determined subject.
 */
import { copyFile, lstat, mkdir, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stringify as stringifyToml } from 'smol-toml';
import type { BuildJson, HostId } from '../../types.ts';
import { HOST_ROOT_DIR } from '../../types.ts';
import { parseClaudeJson } from '../../sync/claude-json.ts';
import { parseCodexConfig, setTrustInText } from '../../sync/codex-trust.ts';
import { atomicWriteFollowingLinks, readTextIfExists } from '../../sync/fsutil.ts';
import { freshBuild, type RunOptions, runProfile } from '../../launcher/run.ts';
import { loginStateDir, resolveOutDir, stateDir as defaultStateDir, type Env } from '../../launcher/paths.ts';
import { listSessions } from '../../launcher/state.ts';
import { acquireSlot, type SlotLock } from './slots.ts';

export const BLIND_RECIPE = 'blind-subject';

/** Env vars a blind session keeps from the launching shell. Everything else is dropped. */
export const BLIND_ENV_ALLOW: readonly string[] = [
  'PATH',
  'TERM',
  'COLORTERM',
  'LANG',
  'LANGUAGE',
  'TZ',
  'USER',
  'LOGNAME',
  'SHELL',
  // Network plumbing some machines need to reach the model at all (values are paths or URLs).
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  // Which host binary to run.
  'AGENT_HATS_CLAUDE_BIN',
  'AGENT_HATS_CODEX_BIN',
];
export const BLIND_ENV_ALLOW_PREFIXES: readonly string[] = ['LC_'];

/** Memory switches set in every blind launch. */
export const BLIND_CLAUDE_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_ORG_MEMORY: '1',
};
export const BLIND_CLAUDE_SETTINGS: Readonly<Record<string, boolean>> = { autoMemoryEnabled: false, autoDreamEnabled: false };
export const BLIND_CODEX_CONFIG = {
  features: { memories: false, external_agent_memory_import: false },
  memories: { generate_memories: false, use_memories: false },
} as const;

/**
 * Keys a seat's .claude.json keeps between launches: the sign-in and first-run screens. No
 * `projects` (folder history and trust), no MCP servers, no tool approvals, no tips or counters.
 */
export const BLIND_CLAUDE_KEEP: readonly string[] = [
  'oauthAccount',
  'userID',
  'primaryApiKey',
  'customApiKeyResponses',
  'hasCompletedOnboarding',
  'lastOnboardingVersion',
  'theme',
];

export interface BlindOptions {
  profile: string;
  host: HostId;
  repoDir: string;
  /** The person's build output (where `hats build` writes); see resolveOutDir. */
  out?: string;
  catalog?: string;
  /** The study workspace the subject runs in. */
  cwd: string;
  /** Pin a seat number (1-based); default: the first free seat. */
  slot?: number;
  /** Most seats per profile when picking one (default 16). */
  maxSlots?: number;
  /** Env var names to pass through as they are, e.g. ANTHROPIC_API_KEY. */
  passEnv?: readonly string[];
  /** Mark the workspace trusted in the fresh root (off by default). */
  trustCwd?: boolean;
  /** per-root (default) or, for Codex, shared-store. link-real is refused: it links the real home. */
  login?: string;
  /** Args after `--`, passed to the host. */
  args?: readonly string[];
  rebuild?: 'auto' | 'never';
  offline?: boolean;
  /** Where seats and runs live (default $XDG_STATE_HOME/agent-hats/blind). */
  blindDir?: string;
  /** The launching shell's env (default process.env). */
  env?: Env;
  /** Test seams, passed to runProfile. */
  spawnHost?: RunOptions['spawnHost'];
  contributors?: RunOptions['contributors'];
  log?: (line: string) => void;
  now?: () => Date;
}

export interface BlindSeat {
  slot: number;
  /** blind/<profile>/slot-<n>/ */
  dir: string;
  /** Stands in for the build output: <dir>/out, holding <profile>/build.json and the root. */
  out: string;
  /** The fresh config root. */
  root: string;
  /** The subject's empty HOME. */
  home: string;
  /** Seat state: login files and session records. Kept between launches. */
  state: string;
}

export interface BlindResult {
  exitCode: number;
  slot: number;
  /** Where this run's root and HOME were moved, for the investigator. */
  runDir: string | undefined;
  sessionId: string | undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function blindBaseDir(env: Env): string {
  return join(defaultStateDir(env, env.HOME ?? homedir()), 'blind');
}

/** Refuses any path that isn't strictly inside `base`, so a wipe can't reach outside the seat. */
export function assertInside(base: string, path: string): void {
  const rel = relative(resolve(base), resolve(path));
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw new Error(`refusing to touch ${path}: not inside ${base}`);
  }
}

/** The env a blind session starts from: the allowlist, the passed names, an empty HOME. */
export function blindEnv(source: Env, seat: Pick<BlindSeat, 'home'>, passEnv: readonly string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (BLIND_ENV_ALLOW.includes(key) || BLIND_ENV_ALLOW_PREFIXES.some((p) => key.startsWith(p)) || passEnv.includes(key)) env[key] = value;
  }
  env.HOME = seat.home;
  env.XDG_CONFIG_HOME = join(seat.home, '.config');
  env.XDG_DATA_HOME = join(seat.home, '.local', 'share');
  env.XDG_CACHE_HOME = join(seat.home, '.cache');
  env.XDG_STATE_HOME = join(seat.home, '.local', 'state');
  env.TMPDIR = join(seat.home, 'tmp');
  return env;
}

/** Cuts a seat's .claude.json back to BLIND_CLAUDE_KEEP. Pure. */
export function sanitizeSeatClaudeJson(json: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of BLIND_CLAUDE_KEEP) if (key in json) out[key] = json[key];
  return out;
}

/** Adds the memory switches to a Claude settings.json object. Pure; reports keys it turned off. */
export function claudeSettingsMemoryOff(settings: Record<string, unknown>): { settings: Record<string, unknown>; overrode: string[] } {
  const overrode = Object.keys(BLIND_CLAUDE_SETTINGS).filter((k) => settings[k] === true);
  return { settings: { ...settings, ...BLIND_CLAUDE_SETTINGS }, overrode };
}

/** Adds the memory switches to Codex config.toml text (the seat's own copy, so re-serializing is fine). */
export function codexConfigMemoryOff(text: string, file?: string): { text: string; overrode: string[] } {
  const config = parseCodexConfig(text, file);
  const overrode: string[] = [];
  for (const [table, values] of Object.entries(BLIND_CODEX_CONFIG)) {
    const current = isObject(config[table]) ? { ...(config[table] as Record<string, unknown>) } : {};
    for (const [key, value] of Object.entries(values)) {
      if (current[key] === true) overrode.push(`${table}.${key}`);
      current[key] = value;
    }
    config[table] = current;
  }
  return { text: `${stringifyToml(config)}\n`, overrode };
}

export function seatPaths(blindDir: string, profile: string, host: HostId, slot: number): BlindSeat {
  const dir = join(blindDir, profile, `slot-${slot}`);
  const out = join(dir, 'out');
  return { slot, dir, out, root: join(out, profile, HOST_ROOT_DIR[host]), home: join(dir, 'home'), state: join(dir, 'state') };
}

/**
 * Empties the seat and fills it from the person's build: build.json and the compiled files for
 * this host only, then the memory switches. Returns lines for the person.
 */
export async function fillSeat(options: { seat: BlindSeat; build: BuildJson; buildOut: string; profile: string; host: HostId; cwd: string; trustCwd: boolean; blindDir: string }): Promise<string[]> {
  const { seat, build, host } = options;
  const notes: string[] = [];
  for (const path of [seat.out, seat.home]) {
    assertInside(options.blindDir, path);
    await rm(path, { recursive: true, force: true });
  }
  await mkdir(join(seat.home, 'tmp'), { recursive: true });
  for (const sub of ['.config', '.cache', join('.local', 'share'), join('.local', 'state')]) await mkdir(join(seat.home, sub), { recursive: true });
  const profileOut = join(seat.out, options.profile);
  await mkdir(profileOut, { recursive: true });
  // A blind subject isn't steered from elsewhere, and may run on a key you passed by name.
  const { remoteControl: _, ...seatBuild } = build;
  await writeFile(join(profileOut, 'build.json'), `${JSON.stringify(seatBuild, null, 2)}\n`, { mode: 0o600 });

  const status = build.hosts[host];
  if (!status || status.status !== 'built') return notes; // runProfile explains the missing build
  const from = join(options.buildOut, options.profile);
  const rootDir = HOST_ROOT_DIR[host];
  for (const rel of status.files) {
    if (rel !== rootDir && !rel.startsWith(`${rootDir}/`)) continue;
    const src = join(from, rel);
    const info = await lstat(src).catch(() => undefined);
    if (!info?.isFile()) continue;
    const dest = join(profileOut, rel);
    assertInside(seat.out, dest);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(src, dest);
  }
  await mkdir(seat.root, { recursive: true });

  const cwd = await realpath(options.cwd);
  if (host === 'claude-code') {
    const file = join(seat.root, 'settings.json');
    const text = await readTextIfExists(file);
    const { settings, overrode } = claudeSettingsMemoryOff(parseClaudeJson(text, file) ?? {});
    await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`);
    if (overrode.length) notes.push(`the blind-subject recipe turned off ${overrode.join(', ')} that the profile turned on.`);

    // The seat's login copy of .claude.json, which per-root login links into the root.
    const seatClaudeJson = join(loginStateDir(seat.state, options.profile, host), '.claude.json');
    const existing = await readTextIfExists(seatClaudeJson);
    const kept = sanitizeSeatClaudeJson(parseClaudeJson(existing, seatClaudeJson) ?? {});
    if (options.trustCwd) kept.projects = { [cwd]: { hasTrustDialogAccepted: true } };
    await atomicWriteFollowingLinks(seatClaudeJson, `${JSON.stringify(kept, null, 2)}\n`);
  } else {
    const file = join(seat.root, 'config.toml');
    // A hat's MCP servers name their files in the build by full path; the seat has its own copy.
    const compiled = (await readTextIfExists(file)) ?? '';
    const { text, overrode } = codexConfigMemoryOff(compiled.replaceAll(join(from, rootDir), join(profileOut, rootDir)), file);
    await writeFile(file, options.trustCwd ? setTrustInText(text, cwd, 'trusted') : text);
    if (overrode.length) notes.push(`the blind-subject recipe turned off ${overrode.join(', ')} that the profile turned on.`);
  }
  return notes;
}

/** Moves the run's root and HOME to runs/<session>/ and drops the login links from the copy. */
async function archiveRun(seat: BlindSeat, blindDir: string, profile: string, name: string): Promise<string | undefined> {
  const info = await lstat(seat.root).catch(() => undefined);
  if (!info?.isDirectory()) return undefined;
  for (const entry of await readdir(seat.root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) await unlink(join(seat.root, entry.name)); // login links into the seat's state
  }
  const runDir = join(blindDir, profile, 'runs', name);
  assertInside(blindDir, runDir);
  await mkdir(runDir, { recursive: true });
  await rename(seat.root, join(runDir, 'root'));
  await rm(join(seat.home, 'tmp'), { recursive: true, force: true });
  await rename(seat.home, join(runDir, 'home'));
  return runDir;
}

/** `hats blind`: one blind-subject session. */
export async function runBlindSubject(options: BlindOptions): Promise<BlindResult> {
  const env: Env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const login = options.login ?? 'per-root';
  if (login === 'link-real') throw new Error('the blind-subject recipe never links your real login; use per-root (sign in once per seat) or, for Codex, shared-store.');
  if (!(await lstat(options.cwd).catch(() => undefined))?.isDirectory()) throw new Error(`the study workspace ${options.cwd} isn't a folder.`);

  const repoDir = resolve(options.repoDir);
  const buildOut = resolveOutDir({ out: options.out, repoDir, env });
  const build = await freshBuild(
    { profile: options.profile, host: options.host, repoDir, catalog: options.catalog, rebuild: options.rebuild, offline: options.offline, contributors: options.contributors },
    buildOut,
    log,
  );
  if (!build) throw new Error(`Profile "${options.profile}" has no build in ${buildOut}. Run \`hats build ${options.profile}\` and check its findings.`);

  const blindDir = resolve(options.blindDir ?? blindBaseDir(env));
  let lock: SlotLock | undefined;
  try {
    lock = await acquireSlot({ dir: join(blindDir, options.profile), slot: options.slot, max: options.maxSlots ?? 16 });
    const seat = seatPaths(blindDir, options.profile, options.host, lock.slot);
    const notes = await fillSeat({ seat, build, buildOut, profile: options.profile, host: options.host, cwd: options.cwd, trustCwd: !!options.trustCwd, blindDir });
    for (const note of notes) log(`hats: ${note}`);
    log(`hats: blind subject in seat ${lock.slot}: empty home, memory off, nothing linked from your home.`);

    const childEnv = blindEnv(env, seat, options.passEnv ?? []);
    if (options.host === 'claude-code') Object.assign(childEnv, BLIND_CLAUDE_ENV);
    const before = new Set((await listSessions(seat.state)).map((r) => r.id));
    const exitCode = await runProfile({
      profile: options.profile,
      host: options.host,
      repoDir,
      out: seat.out,
      args: options.args,
      cwd: options.cwd,
      env: childEnv,
      login,
      bookkeeping: 'none',
      syncTrust: false,
      watchTrust: false,
      reportChanges: false, // the seat's .claude.json is cut back before the next launch anyway
      rebuild: 'never',
      stateDir: seat.state,
      spawnHost: options.spawnHost,
      log,
      now: options.now,
    });
    const record = (await listSessions(seat.state)).find((r) => !before.has(r.id));
    const stamp = (options.now ?? (() => new Date()))().toISOString().replace(/[:.]/g, '-');
    const runDir = await archiveRun(seat, blindDir, options.profile, record?.id ?? `${stamp}-slot-${lock.slot}`);
    if (runDir && record) await writeFile(join(runDir, 'session.json'), `${JSON.stringify(record, null, 2)}\n`);
    if (runDir) log(`hats: the subject's transcripts and home are in ${runDir}`);
    return { exitCode, slot: lock.slot, runDir, sessionId: record?.id };
  } finally {
    await lock?.release();
  }
}

