/**
 * Per-host facts the launcher needs: which bookkeeping to link from the real home, which binary
 * to run, how to start, resume and identify a session.
 *
 * Checked Dec 18, 2026 against Claude Code 2.1.353 and Codex 0.179 (both run in temp homes) and
 * their docs:
 * - Claude, in its config folder: transcripts and auto memory in projects/, prompt history in
 *   history.jsonl, checkpoint snapshots in file-history/, large pastes in paste-cache/. The
 *   sessions/ folder holds one file per *running* session (crash detection), so it stays per root.
 * - Codex, in CODEX_HOME: rollouts in sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl (first line
 *   is session_meta with id and cwd), archived_sessions/, history.jsonl, and SQLite state
 *   (state_5, thread_history_1, logs_2, memories_1, goals_1, queue_1, turn_metadata_1). The SQLite
 *   files move as a set with CODEX_SQLITE_HOME / sqlite_home (tested), so we point that at the real
 *   one instead of linking WAL-mode database files one by one.
 */
import { join } from 'node:path';
import type { HostId } from '../types.ts';
import type { LinkSpec } from './links.ts';
import type { HostHomes } from './home.ts';
import type { Env } from './paths.ts';

export type CliHost = 'claude' | 'codex';

export function hostFromCli(value: string | undefined): HostId {
  if (value === 'claude' || value === 'claude-code') return 'claude-code';
  if (value === 'codex') return 'codex';
  throw new Error(`--host must be claude or codex${value ? `, not "${value}"` : ''}.`);
}

export const HOST_LABEL: Readonly<Record<HostId, string>> = { 'claude-code': 'Claude Code', codex: 'Codex' };

/** Whether the root links to a session home (home.ts). The blind-subject recipe links none. */
export type BookkeepingPolicy = 'link' | 'none';

export function bookkeepingLinks(host: HostId, home: HostHomes): LinkSpec[] {
  const link = (name: string, kind: 'file' | 'dir', base: string): LinkSpec => ({
    name,
    target: join(base, name),
    kind,
    purpose: 'bookkeeping',
  });
  if (host === 'claude-code') {
    return [
      link('projects', 'dir', home.claudeDir),
      link('file-history', 'dir', home.claudeDir),
      link('paste-cache', 'dir', home.claudeDir),
      link('history.jsonl', 'file', home.claudeDir),
    ];
  }
  return [
    link('sessions', 'dir', home.codexHome),
    link('archived_sessions', 'dir', home.codexHome),
    link('history.jsonl', 'file', home.codexHome),
  ];
}

/** Env added for bookkeeping that isn't a link. */
export function bookkeepingEnv(host: HostId, home: HostHomes | undefined): Record<string, string> {
  if (host === 'codex' && home) return { CODEX_SQLITE_HOME: home.codexSqliteHome };
  return {};
}

/** Binary to run: AGENT_HATS_CLAUDE_BIN / AGENT_HATS_CODEX_BIN, else the name on PATH. */
export function hostBinary(host: HostId, env: Env): string {
  return host === 'claude-code' ? env.AGENT_HATS_CLAUDE_BIN || 'claude' : env.AGENT_HATS_CODEX_BIN || 'codex';
}

/** Env vars from the ambient shell that must not leak into a profile session. */
export const SCRUBBED_ENV: readonly string[] = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CODEX_SQLITE_HOME'];

const CLAUDE_SESSION_FLAGS = new Set(['--resume', '-r', '--continue', '-c', '--session-id', '--fork-session']);

/**
 * Claude subcommands that start no conversation (from `claude --help`, 2.1.353). A first
 * passthrough arg that isn't one of these is a prompt, which does start one.
 */
const CLAUDE_SUBCOMMANDS = new Set([
  'accept-program', 'agents', 'attach', 'auth', 'auto-mode', 'doctor', 'gateway', 'import', 'install', 'logs',
  'mcp', 'plugin', 'plugins', 'purge', 'respawn', 'rm', 'setup-token', 'stop', 'kill', 'ultrareview', 'update',
  'upgrade', 'remote-control',
]);

/**
 * True when the args run a Claude subcommand instead of starting a conversation. With -p, Claude
 * takes the same words as a prompt (tested with `stop -p` and `agents -p`). A -p after `--` belongs
 * to something else, as in `mcp add web -- npx -p pkg bin`.
 */
export function claudeArgsRunSubcommand(args: readonly string[]): boolean {
  if (args[0] === undefined || !CLAUDE_SUBCOMMANDS.has(args[0])) return false;
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  return !options.some((a) => a === '--print' || /^-[A-Za-z]*p[A-Za-z]*$/.test(a)); // -p, or in a cluster such as -pd
}

/** Codex subcommands that start no conversation. Any other first word is a prompt or one that does. */
const CODEX_SUBCOMMANDS = new Set([
  'login', 'logout', 'mcp', 'plugin', 'completion', 'update', 'doctor', 'sandbox', 'debug', 'queue', 'archive', 'delete',
  'migrate-rollouts', 'migrate-nfs-db', 'unarchive', 'features', 'help',
]);

/** True when the args run a Codex subcommand instead of starting a conversation. */
export function codexArgsRunSubcommand(args: readonly string[]): boolean {
  return args[0] !== undefined && CODEX_SUBCOMMANDS.has(args[0]);
}

/** True when the person's own args already choose a Claude session, or start none. */
export function claudeArgsChooseSession(args: readonly string[]): boolean {
  if (args[0] !== undefined && CLAUDE_SUBCOMMANDS.has(args[0])) return true;
  return args.some((a) => CLAUDE_SESSION_FLAGS.has(a.split('=')[0] ?? a));
}

const CLAUDE_CONTINUE_FLAGS = new Set(['--continue', '-c', '--resume', '-r', '--from-pr']);

/** True when the person's own args carry on a conversation that already exists. */
export function claudeArgsContinue(args: readonly string[]): boolean {
  return args.some((a) => CLAUDE_CONTINUE_FLAGS.has(a.split('=')[0] ?? a));
}

/** The Codex flag the launcher may pass through, opt-in per launch (crawl decision 6). */
export const CODEX_BYPASS_HOOK_TRUST_FLAG = '--dangerously-bypass-hook-trust';
