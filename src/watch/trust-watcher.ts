/**
 * Trust watcher (crawl step 9): keeps folder trust in step while a profile session runs.
 *
 * At launch the launcher copies the allowlist in, and at exit it writes trust grants back. In
 * between, two things can happen that a launch-time sync misses:
 * - you trust a folder inside the profile session: the grant should reach your real config now,
 *   so other sessions (your own, other profiles) don't ask again;
 * - you trust a folder in your normal setup: it should reach the running profile's file.
 *
 * Both directions run as one idempotent "reconcile": write trust grants back (the trust key only,
 * false -> true only), then copy the allowlist in. Our own writes trigger another reconcile that
 * finds nothing to do, so it settles after one round.
 *
 * Every write is a compare-and-swap: read, compute, read again just before the atomic rename, and
 * start over if the file changed in between. Claude rewrites its file while running and other
 * Claude sessions rewrite the real one, so a plain read-modify-write could undo their change.
 *
 * Change detection: fs.watch on each file's folder (and on a symlink's target folder), plus a
 * stat poll as the safety net, because fs.watch misses events on network file systems and after
 * a rename replaces the file. Events are debounced.
 */
import { type FSWatcher, watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { HostId } from '../types.ts';
import { applyTrustGrants, extractAllowlisted, mergeAllowlisted, parseClaudeJson, trustGrants } from '../sync/claude-json.ts';
import { carryCodexTrustIn, writeBackCodexTrust } from '../sync/codex-trust.ts';
import { atomicWriteFollowingLinks, readTextIfExists, resolveWriteTarget } from '../sync/fsutil.ts';

type Json = Record<string, unknown>;

export interface TrustWatcherOptions {
  host: HostId;
  /** Claude: the real .claude.json. Codex: the real config.toml. */
  realFile: string;
  /** Claude: the profile root's .claude.json. Codex: the compiled config.toml. */
  profileFile: string;
  /** Folders the profile trusted before the session: not grants, so not written back. */
  before?: ReadonlySet<string>;
  /** Stat poll interval (default 1000 ms). */
  pollMs?: number;
  /** Quiet time after a change before reconciling (default 250 ms). */
  debounceMs?: number;
  /** Turn off fs.watch and rely on the poll alone (tests, odd file systems). */
  pollOnly?: boolean;
}

export interface TrustWatchReport {
  /** Folders whose trust was written back to the real config while the session ran. */
  trustWrittenBack: string[];
  /** Folders whose trust came in from the real config while the session ran. */
  trustBroughtIn: string[];
  /** Problems met along the way, deduplicated, for the launcher to print after the session. */
  errors: string[];
  /** How many reconcile rounds ran. */
  rounds: number;
}

export interface TrustWatcher {
  /** Run one reconcile now and wait for it (tests; also safe to call any time). */
  reconcileNow(): Promise<void>;
  /** Stop watching, wait for a round in flight, and return what happened. */
  stop(): Promise<TrustWatchReport>;
}

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function render(json: Json): string {
  return `${JSON.stringify(json, null, 2)}\n`;
}

/**
 * Compare-and-swap update of a text file. `compute` gets the current text and returns the new
 * text, or undefined for "nothing to write". Returns true when it wrote.
 */
export async function casUpdate(file: string, compute: (text: string | undefined) => Promise<string | undefined> | string | undefined, tries = 5): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt++) {
    const before = await readTextIfExists(file);
    const next = await compute(before);
    if (next === undefined || next === before) return false;
    const again = await readTextIfExists(file);
    if (again !== before) continue; // someone wrote in between: start over from their version
    await atomicWriteFollowingLinks(file, next);
    return true;
  }
  throw new Error(`${file} kept changing; gave up after ${tries} tries (will retry on the next change)`);
}

function trustedFolders(json: Json | undefined): Set<string> {
  const set = new Set<string>();
  if (!json || !isObject(json.projects)) return set;
  for (const [path, entry] of Object.entries(json.projects)) if (isObject(entry) && entry.hasTrustDialogAccepted === true) set.add(path);
  return set;
}

/** One Claude round: grants back to the real file, then the allowlist in. */
export async function reconcileClaude(realFile: string, profileFile: string, trustedBefore?: ReadonlySet<string>): Promise<{ back: string[]; in: string[] }> {
  const back: string[] = [];
  const brought: string[] = [];
  const profile = parseClaudeJson(await readTextIfExists(profileFile), profileFile);
  if (profile) {
    await casUpdate(realFile, (text) => {
      const real = parseClaudeJson(text, realFile) ?? {};
      const grants = trustGrants(profile, real, trustedBefore);
      back.length = 0;
      back.push(...grants);
      return grants.length ? render(applyTrustGrants(real, grants)) : undefined;
    });
  }
  const real = parseClaudeJson(await readTextIfExists(realFile), realFile);
  if (real) {
    const slice = extractAllowlisted(real);
    await casUpdate(profileFile, (text) => {
      const current = parseClaudeJson(text, profileFile) ?? {};
      const { result, changed } = mergeAllowlisted(current, slice);
      const before = trustedFolders(current);
      brought.length = 0;
      for (const path of trustedFolders(result)) if (!before.has(path)) brought.push(path);
      return changed ? render(result) : undefined;
    });
  }
  return { back, in: brought.sort() };
}

/** One Codex round, with the line-level editors the launcher uses at launch and exit. */
export async function reconcileCodex(realFile: string, profileFile: string, trustedBefore?: ReadonlySet<string>): Promise<{ back: string[]; in: string[]; refused: string[] }> {
  const out = await writeBackCodexTrust({ realConfig: realFile, profileConfig: profileFile, before: trustedBefore });
  const into = await carryCodexTrustIn({ realConfig: realFile, profileConfig: profileFile });
  const refused = [...out.refused, ...into.refused].map((r) => `${r.path}: ${r.reason}`);
  return { back: out.changed, in: into.changed, refused };
}

async function signature(file: string): Promise<string> {
  try {
    const s = await stat(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

export function startTrustWatcher(options: TrustWatcherOptions): TrustWatcher {
  const pollMs = options.pollMs ?? 1000;
  const debounceMs = options.debounceMs ?? 250;
  const files = [options.realFile, options.profileFile];
  const report: TrustWatchReport = { trustWrittenBack: [], trustBroughtIn: [], errors: [], rounds: 0 };
  const back = new Set<string>();
  const brought = new Set<string>();
  const errors = new Set<string>();
  const watchers: FSWatcher[] = [];
  const signatures = new Map<string, string>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;

  const round = async (): Promise<void> => {
    report.rounds++;
    try {
      if (options.host === 'claude-code') {
        const r = await reconcileClaude(options.realFile, options.profileFile, options.before);
        for (const p of r.back) back.add(p);
        for (const p of r.in) brought.add(p);
      } else {
        const r = await reconcileCodex(options.realFile, options.profileFile, options.before);
        for (const p of r.back) back.add(p);
        for (const p of r.in) brought.add(p);
        for (const e of r.refused) errors.add(e);
      }
    } catch (error) {
      errors.add((error as Error).message);
    }
    for (const file of files) signatures.set(file, await signature(file));
  };

  const run = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await round();
      } while (again && !stopped);
    })().finally(() => {
      running = undefined;
    });
    return running;
  };

  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, debounceMs);
  };

  // Baseline signatures, so the first poll doesn't fire for files nobody touched.
  const ready = (async () => {
    for (const file of files) signatures.set(file, await signature(file));
    if (options.pollOnly) return;
    const dirs = new Map<string, Set<string>>();
    const add = (path: string) => {
      const dir = dirname(path);
      const names = dirs.get(dir) ?? new Set<string>();
      names.add(basename(path));
      dirs.set(dir, names);
    };
    for (const file of files) {
      add(file);
      try {
        add(await resolveWriteTarget(file));
      } catch {
        // a broken link chain: the poll still covers it
      }
    }
    for (const [dir, names] of dirs) {
      if (stopped) return;
      try {
        const w = watch(dir, { persistent: false }, (_event, name) => {
          if (!name || names.has(name.toString())) schedule();
        });
        w.on('error', () => {}); // the poll is the fallback
        watchers.push(w);
      } catch {
        // folder missing or not watchable: the poll covers it
      }
    }
  })();

  const poll = setInterval(() => {
    void (async () => {
      for (const file of files) {
        const now = await signature(file);
        if (signatures.get(file) !== now) {
          signatures.set(file, now);
          schedule();
        }
      }
    })();
  }, pollMs);
  poll.unref();

  return {
    async reconcileNow() {
      await ready;
      await run();
    },
    async stop() {
      stopped = true;
      clearInterval(poll);
      if (timer) clearTimeout(timer);
      await ready;
      for (const w of watchers) w.close();
      if (running) await running;
      report.trustWrittenBack = [...back].sort();
      report.trustBroughtIn = [...brought].sort();
      report.errors = [...errors];
      return report;
    },
  };
}
