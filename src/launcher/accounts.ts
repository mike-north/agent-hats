/**
 * Which Claude account a launch signs in with (`--account`).
 *
 * Without one, a hat uses its own single sign-in. An account is only a name. Each hat and account pair gets its own config root and login
 * files, and Claude Code keeps one login per config folder, so every pair has its own sign-in to make
 * and renew. That is Claude's documented way to use several accounts:
 * https://code.claude.com/docs/en/authentication#log-in-with-multiple-accounts
 *
 * Names and defaults live in $XDG_CONFIG_HOME/agent-hats/accounts.json on the person's machine,
 * never in a hats repo, and hold no credentials.
 */
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { readTextIfExists } from '../sync/fsutil.ts';
import type { Env } from './paths.ts';

export const ACCOUNT_ENV = 'AGENT_HATS_ACCOUNT';

/** Same shape as hat names. Lower case only, because macOS folders ignore case. */
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

export interface AccountsConfig {
  /** Every account name this machine uses. */
  accounts: readonly string[];
  /** Used when nothing more specific names one. */
  default?: string;
  /** Default account per hat. Null: the hat's own login, also when there is a `default`. */
  hats: Readonly<Record<string, string | null>>;
}

/** $XDG_CONFIG_HOME/agent-hats/accounts.json (default ~/.config/agent-hats/accounts.json). */
export function accountsFile(env: Env, home = env.HOME ?? homedir()): string {
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
  return join(base, 'agent-hats', 'accounts.json');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readAccounts(file: string): Promise<AccountsConfig> {
  const text = await readTextIfExists(file);
  if (text === undefined) return { accounts: [], hats: {} };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${file} isn't valid JSON.`);
  }
  const bad = (what: string) => new Error(`${file}: ${what}`);
  if (!isObject(json)) throw bad('expected an object such as {"accounts": ["work"]}.');
  if (Object.hasOwn(json, 'profiles')) throw bad('"profiles" is called "hats" now; rename that key.');
  for (const key of Object.keys(json)) if (!['accounts', 'default', 'hats'].includes(key)) throw bad(`unknown key "${key}".`);
  const { accounts, default: fallback, hats = {} } = json;
  if (!Array.isArray(accounts)) throw bad('"accounts" must be a list of names.');
  for (const name of accounts) {
    if (typeof name !== 'string' || !NAME.test(name)) throw bad(`${JSON.stringify(name)} isn't an account name (lower-case letters, digits, ".", "_" and "-").`);
  }
  if (!isObject(hats)) throw bad('"hats" must map hat names to account names.');
  const listed = (value: unknown, where: string): string => {
    if (typeof value !== 'string' || !accounts.includes(value)) throw bad(`${where} names ${JSON.stringify(value)}, which isn't in "accounts".`);
    return value;
  };
  return {
    accounts: accounts as string[],
    ...(fallback === undefined ? {} : { default: listed(fallback, '"default"') }),
    hats: Object.fromEntries(Object.entries(hats).map(([hat, name]) => [hat, name === null ? null : listed(name, `"hats.${hat}"`)])),
  };
}

/**
 * The account for a new Claude launch: --account, then AGENT_HATS_ACCOUNT, then the hat's
 * default, then the overall default. Undefined means the hat's own login, as without accounts.
 */
export async function chooseAccount(options: { requested?: string; hat: string; env: Env; home?: string }): Promise<string | undefined> {
  const { requested, hat, env } = options;
  if (requested !== undefined) return checkAccount(requested, env, { home: options.home });
  if (env[ACCOUNT_ENV]) return checkAccount(env[ACCOUNT_ENV], env, { home: options.home, from: ` (from ${ACCOUNT_ENV})` });
  const config = await readAccounts(accountsFile(env, options.home));
  return Object.hasOwn(config.hats, hat) ? (config.hats[hat] ?? undefined) : config.default;
}

/** Returns `name` when accounts.json lists it, and throws when it doesn't, so that a typo doesn't start a new sign-in. */
export async function checkAccount(name: string, env: Env, options: { home?: string; from?: string } = {}): Promise<string> {
  const file = accountsFile(env, options.home);
  const { accounts } = await readAccounts(file);
  if (accounts.includes(name)) return name;
  const have = accounts.length ? `It lists: ${accounts.join(', ')}.` : 'For example: {"accounts": ["work", "personal"]}';
  throw new Error(`Unknown account "${name}"${options.from ?? ''}. Add it to "accounts" in ${file}. ${have}`);
}

/** Build output for one account. The dot keeps it apart from hats, whose names can't start with one. */
export function accountOutDir(outDir: string, account: string | undefined): string {
  return account === undefined ? outDir : join(outDir, '.accounts', account);
}

/** Every output folder that can hold a copy of a hat: the plain one, then one per account. */
export async function outDirsOfAccounts(outDir: string): Promise<string[]> {
  const names = await readdir(join(outDir, '.accounts')).catch(() => []);
  return [outDir, ...names.sort().map((name) => accountOutDir(outDir, name))];
}

/** Login state for one account. Session records stay in the shared state folder. */
export function accountStateDir(state: string, account: string | undefined): string {
  return account === undefined ? state : join(state, 'accounts', account);
}

/**
 * Variables Claude Code puts ahead of a `/login` sign-in. Left in place, they would quietly
 * replace it, and with it the chosen account and Remote Control:
 * https://code.claude.com/docs/en/authentication#authentication-precedence
 */
export const OVERRIDING_AUTH_ENV: readonly string[] = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  // `claude auth login` signs in with these instead of opening a browser.
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
];

/** What in a session's environment and compiled settings.json Claude would use instead of the `/login` sign-in. */
export function signInOverrides(childEnv: Env, settings: Record<string, unknown> | undefined): string[] {
  const env: Env = { ...childEnv, ...(isObject(settings?.env) ? (settings.env as Env) : {}) };
  return [...OVERRIDING_AUTH_ENV.filter((key) => env[key]), ...(settings?.apiKeyHelper ? ['apiKeyHelper'] : [])];
}

/**
 * What would keep Remote Control off in a session with this environment and compiled settings.json.
 * The launcher only says so, because the layer or the person set these on purpose:
 * https://code.claude.com/docs/en/remote-control#requirements
 */
export function remoteControlBlockers(childEnv: Env, settings: Record<string, unknown> | undefined): string[] {
  const env: Env = { ...childEnv, ...(isObject(settings?.env) ? (settings.env as Env) : {}) };
  const found = [...OVERRIDING_AUTH_ENV, 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'DISABLE_GROWTHBOOK', 'ANTHROPIC_UNIX_SOCKET'].filter((key) => env[key]);
  for (const key of ['apiKeyHelper', 'disableRemoteControl']) if (settings?.[key]) found.push(key);
  const base = env.ANTHROPIC_BASE_URL;
  if (base && !(URL.canParse(base) && new URL(base).hostname === 'api.anthropic.com')) found.push('ANTHROPIC_BASE_URL');
  return found;
}

/**
 * The email Claude last recorded for this root, for messages only. Claude doesn't document the field,
 * and it can outlive the sign-in, so nothing is decided from it.
 */
export function signedInEmail(claudeJson: Record<string, unknown> | undefined): string | undefined {
  const account = claudeJson?.oauthAccount;
  return isObject(account) && typeof account.emailAddress === 'string' ? account.emailAddress : undefined;
}
