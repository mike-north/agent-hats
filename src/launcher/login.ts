/**
 * Login handling per host, as a small swappable strategy.
 *
 * What we know (Dec 18, 2026):
 * - Claude Code ties its login to the config folder. Docs (Authentication > Credential management):
 *   with CLAUDE_CONFIG_DIR set, `.credentials.json` lives under that folder, and the macOS
 *   Keychain entry is keyed to that folder, "so a session with a different CLAUDE_CONFIG_DIR reads
 *   a different entry". Docs (Log in with multiple accounts): each folder "has its own settings,
 *   session history, and claude.ai login". This matches running two Claude desktop
 *   instances from two config folders. Two cautions follow from it: the login is keyed to the
 *   folder's path, so the root path must stay the same; and on Linux, and on macOS when the
 *   Keychain refuses a write, the login is a file inside the folder, so wiping the folder signs
 *   it out. `per-root` handles both: a stable root path, and the file kept outside the cache.
 * - Codex: `cli_auth_credentials_store` is file | keyring | auto | ephemeral; file mode keeps
 *   `auth.json` under CODEX_HOME. Tested on Codex 0.179 (Linux, file mode): `login status`,
 *   `login` and `logout` all work through a symlinked auth.json; login writes through the link to
 *   its target, logout removes the link only. Whether the macOS keyring entry is keyed to
 *   CODEX_HOME is not confirmed: see the throwaway CODEX_HOME test in README.md.
 */
import { join } from 'node:path';
import type { HostId } from '../types.ts';
import type { LinkSpec } from './links.ts';
import type { RealHomes } from './paths.ts';
import { loginStateDir } from './paths.ts';

export type LoginStrategyName = 'per-root' | 'link-real' | 'shared-store';

export const LOGIN_STRATEGIES: readonly LoginStrategyName[] = ['per-root', 'link-real', 'shared-store'];

export interface LoginContext {
  host: HostId;
  profile: string;
  real: RealHomes;
  /** $XDG_STATE_HOME/agent-hats */
  stateDir: string;
  platform: NodeJS.Platform;
}

export interface LoginPlan {
  strategy: LoginStrategyName;
  /** Links the launcher keeps in the root for login state. */
  links: LinkSpec[];
  /** Lines for the person (warnings, first-run hints). */
  notes: string[];
}

export interface LoginStrategy {
  name: LoginStrategyName;
  hosts: readonly HostId[];
  summary: string;
  plan(ctx: LoginContext): LoginPlan;
}

/**
 * Each profile root signs in once and keeps its own login. The files that hold it live in
 * $XDG_STATE_HOME/agent-hats/login/<profile>/<host>/ and are linked into the root, so a rebuild
 * (or a host that stops and starts being built) keeps the login. A Keychain or keyring entry keyed
 * to the root's path survives anyway, because the launcher always passes the same real path.
 */
export const perRoot: LoginStrategy = {
  name: 'per-root',
  hosts: ['claude-code', 'codex'],
  summary: 'each profile root signs in once and keeps its own login across rebuilds',
  plan(ctx) {
    const dir = loginStateDir(ctx.stateDir, ctx.profile, ctx.host);
    const files = ctx.host === 'claude-code' ? ['.credentials.json', '.claude.json'] : ['auth.json'];
    return {
      strategy: 'per-root',
      links: files.map((name) => ({ name, target: join(dir, name), kind: 'file' as const, purpose: 'login' as const })),
      notes: [],
    };
  },
};

/**
 * Link the credential file from the real home. Works only where the login is a file: Codex with
 * cli_auth_credentials_store = "file" (or "auto" that fell back to a file), Claude on Linux or
 * Windows, or Claude on macOS only when its Keychain write failed. Claude's .claude.json stays
 * per root even here, because the real one carries user MCP servers.
 */
export const linkReal: LoginStrategy = {
  name: 'link-real',
  hosts: ['claude-code', 'codex'],
  summary: "link the real home's credential file into the root (file-based logins only)",
  plan(ctx) {
    const notes: string[] = [];
    let links: LinkSpec[];
    if (ctx.host === 'claude-code') {
      links = [
        { name: '.credentials.json', target: join(ctx.real.claudeDir, '.credentials.json'), kind: 'file', purpose: 'login' },
        {
          name: '.claude.json',
          target: join(loginStateDir(ctx.stateDir, ctx.profile, ctx.host), '.claude.json'),
          kind: 'file',
          purpose: 'login',
        },
      ];
      if (ctx.platform === 'darwin') {
        notes.push(
          'link-real on macOS: Claude keeps the login in a Keychain entry keyed to the config folder, so linking .credentials.json shares nothing unless that file is where your login is. per-root is the usual choice on a Mac.',
        );
      }
    } else {
      links = [{ name: 'auth.json', target: join(ctx.real.codexHome, 'auth.json'), kind: 'file', purpose: 'login' }];
      const store = ctx.real.codexCredentialsStore;
      if (store === 'keyring' || store === 'ephemeral') {
        notes.push(`link-real: your real Codex config sets cli_auth_credentials_store = "${store}", so there is no auth.json to share.`);
      }
    }
    return { strategy: 'link-real', links, notes };
  },
};

/**
 * Codex only: the OS keyring entry is shared by every CODEX_HOME, so the launcher does nothing.
 * Choose this only if a throwaway CODEX_HOME reports "Logged in" with nothing linked.
 */
export const sharedStore: LoginStrategy = {
  name: 'shared-store',
  hosts: ['codex'],
  summary: 'the OS keyring entry is shared by every CODEX_HOME, so nothing is linked',
  plan() {
    return { strategy: 'shared-store', links: [], notes: [] };
  },
};

const BY_NAME: Readonly<Record<LoginStrategyName, LoginStrategy>> = {
  'per-root': perRoot,
  'link-real': linkReal,
  'shared-store': sharedStore,
};

/** Defaults until the throwaway CODEX_HOME test says otherwise. Env AGENT_HATS_LOGIN_CLAUDE / _CODEX overrides. */
export const DEFAULT_LOGIN: Readonly<Record<HostId, LoginStrategyName>> = {
  'claude-code': 'per-root',
  codex: 'per-root',
};

export const LOGIN_ENV: Readonly<Record<HostId, string>> = {
  'claude-code': 'AGENT_HATS_LOGIN_CLAUDE',
  codex: 'AGENT_HATS_LOGIN_CODEX',
};

export function pickLoginStrategy(host: HostId, requested: string | undefined): LoginStrategy {
  const name = (requested ?? DEFAULT_LOGIN[host]) as LoginStrategyName;
  const strategy = BY_NAME[name];
  if (!strategy) throw new Error(`Unknown login strategy "${requested}". Use one of: ${LOGIN_STRATEGIES.join(', ')}.`);
  if (!strategy.hosts.includes(host)) throw new Error(`Login strategy "${name}" doesn't apply to ${host}.`);
  return strategy;
}
