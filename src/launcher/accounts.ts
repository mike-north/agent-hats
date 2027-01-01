/**
 * Which Claude account a launch signs in with (`--account`).
 *
 * Only for hats that need Remote Control (LayerContent.remoteControl); the rest keep one
 * sign-in each. An account is only a name. Each hat and account pair gets its own config root and login
 * files, and Claude Code keeps one login per config folder, so every pair has its own sign-in to make
 * and renew. That is Claude's documented way to use several accounts:
 * https://code.claude.com/docs/en/authentication#log-in-with-multiple-accounts
 *
 * Names and defaults live in $XDG_CONFIG_HOME/agent-hats/accounts.json on the person's machine,
 * never in a hats repo, and hold no credentials.
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { readTextIfExists } from '../sync/fsutil.ts';
import type { Env } from './paths.ts';
import { ACCOUNTS_DIR } from '../keep/index.ts';

export const ACCOUNT_ENV = 'AGENT_HATS_ACCOUNT';

/** Same shape as hat names. Lower case only, because macOS folders ignore case. */
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

export interface AccountsConfig {
  /** Every account name this machine uses. */
  accounts: readonly string[];
  /** Used when nothing more specific names one. */
  default?: string;
  /** Default account per hat. */
  hats: Readonly<Record<string, string>>;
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
    hats: Object.fromEntries(Object.entries(hats).map(([hat, name]) => [hat, listed(name, `"hats.${hat}"`)])),
  };
}

/**
 * The account for a new Claude launch: --account, then AGENT_HATS_ACCOUNT, then the hat's
 * default, then the overall default. Undefined means the hat's own login, as without accounts.
 */
export async function chooseAccount(options: { requested?: string; hat: string; env: Env; home?: string }): Promise<string | undefined> {
  const { requested, hat, env } = options;
  const file = accountsFile(env, options.home);
  const config = await readAccounts(file);
  const named = requested ?? (env[ACCOUNT_ENV] || undefined);
  if (named === undefined) return Object.hasOwn(config.hats, hat) ? config.hats[hat] : config.default;
  if (!config.accounts.includes(named)) {
    const have = config.accounts.length ? `It lists: ${config.accounts.join(', ')}.` : 'For example: {"accounts": ["work", "personal"]}';
    const from = requested === undefined ? ` (from ${ACCOUNT_ENV})` : '';
    throw new Error(`Unknown account "${named}"${from}. Add it to "accounts" in ${file}. ${have}`);
  }
  return named;
}

/** Build output for one account. The dot keeps it apart from hats, whose names can't start with one. */
export function accountOutDir(outDir: string, account: string | undefined): string {
  return account === undefined ? outDir : join(outDir, ACCOUNTS_DIR, account);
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
