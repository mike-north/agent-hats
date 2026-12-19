import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse } from 'smol-toml';
import type { HostId } from '../types.ts';
import { HOST_ROOT_DIR } from '../types.ts';
import { readTextIfExists } from '../sync/fsutil.ts';

export type Env = Readonly<Record<string, string | undefined>>;

/**
 * Env vars the launcher sets in every session so a nested `hats run` (from inside a profile
 * session, or from an orchestrator) still finds the person's real homes, not the profile root it runs in.
 */
export const REAL_CLAUDE_DIR_ENV = 'AGENT_HATS_REAL_CLAUDE_DIR';
export const REAL_CODEX_HOME_ENV = 'AGENT_HATS_REAL_CODEX_HOME';
export const PROFILE_ENV = 'AGENT_HATS_PROFILE';
export const HOST_ENV = 'AGENT_HATS_HOST';
export const SESSION_ENV = 'AGENT_HATS_SESSION';

/** The person's own homes, which bookkeeping links and trust sync point at. */
export interface RealHomes {
  home: string;
  /** Real Claude config folder (~/.claude unless CLAUDE_CONFIG_DIR said otherwise). */
  claudeDir: string;
  /** True when claudeDir is the default ~/.claude, so its .claude.json sits beside it. */
  claudeDirIsDefault: boolean;
  /** Real CODEX_HOME (~/.codex unless CODEX_HOME said otherwise). */
  codexHome: string;
  /** Where the real Codex keeps its SQLite state (CODEX_SQLITE_HOME, sqlite_home, or CODEX_HOME). */
  codexSqliteHome: string;
  /** The real config.toml's cli_auth_credentials_store, when set. */
  codexCredentialsStore: string | undefined;
}

function absolute(path: string, home: string): string {
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

/**
 * Resolves the person's real homes. Inside a profile session the ambient CLAUDE_CONFIG_DIR /
 * CODEX_HOME are the profile's, so the AGENT_HATS_REAL_* vars the launcher set win.
 */
export async function resolveRealHomes(env: Env, home = env.HOME ?? homedir()): Promise<RealHomes> {
  const insideProfile = !!env[PROFILE_ENV];
  const claudeRaw = env[REAL_CLAUDE_DIR_ENV] ?? (insideProfile ? undefined : env.CLAUDE_CONFIG_DIR);
  const codexRaw = env[REAL_CODEX_HOME_ENV] ?? (insideProfile ? undefined : env.CODEX_HOME);
  const claudeDir = claudeRaw ? absolute(claudeRaw, home) : join(home, '.claude');
  const codexHome = codexRaw ? absolute(codexRaw, home) : join(home, '.codex');

  let sqliteHome: string | undefined = insideProfile ? undefined : env.CODEX_SQLITE_HOME;
  let store: string | undefined;
  const configText = await readTextIfExists(join(codexHome, 'config.toml'));
  if (configText?.trim()) {
    try {
      const config = parse(configText) as Record<string, unknown>;
      if (!sqliteHome && typeof config.sqlite_home === 'string') sqliteHome = config.sqlite_home;
      if (typeof config.cli_auth_credentials_store === 'string') store = config.cli_auth_credentials_store;
    } catch {
      // A config.toml we can't parse: Codex will complain itself; we fall back to defaults.
    }
  }
  return {
    home,
    claudeDir,
    claudeDirIsDefault: !claudeRaw,
    codexHome,
    codexSqliteHome: sqliteHome ? absolute(sqliteHome, home) : codexHome,
    codexCredentialsStore: store,
  };
}

/** $XDG_STATE_HOME/agent-hats (default ~/.local/state/agent-hats). */
export function stateDir(env: Env, home = env.HOME ?? homedir()): string {
  const base = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, '.local', 'state');
  return join(base, 'agent-hats');
}

/**
 * Where a profile's per-root login lives, outside the compiled cache, so a rebuild (or a host that
 * stops being built) never signs it out. Linked into the root at every launch.
 */
export function loginStateDir(state: string, profile: string, host: HostId): string {
  return join(state, 'login', profile, host);
}

/** Output folder: --out, then AGENT_HATS_OUT, then <repo>/out (the compiler CLI's default). */
export function resolveOutDir(options: { out?: string; repoDir: string; env: Env }): string {
  return resolve(options.out ?? options.env.AGENT_HATS_OUT ?? join(options.repoDir, 'out'));
}

export function profileRoot(outDir: string, profile: string, host: HostId): string {
  return join(outDir, profile, HOST_ROOT_DIR[host]);
}
