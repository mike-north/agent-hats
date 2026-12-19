import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const ROLLOUT = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

async function firstLine(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const end = text.indexOf('\n');
    return end === -1 ? text : text.slice(0, end);
  } finally {
    await handle.close();
  }
}

function dayDirs(from: Date, to: Date): string[] {
  const out: string[] = [];
  const day = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  // Codex names day folders by local date; cover a day either side for time zones.
  day.setUTCDate(day.getUTCDate() - 1);
  const last = new Date(to.getTime() + 86_400_000);
  while (day <= last) {
    const y = String(day.getUTCFullYear());
    const m = String(day.getUTCMonth() + 1).padStart(2, '0');
    const d = String(day.getUTCDate()).padStart(2, '0');
    out.push(join(y, m, d));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return out;
}

function isSubagentRollout(payload: { parent_thread_id?: string; thread_source?: string; source?: unknown }): boolean {
  if (payload.thread_source === 'subagent' || typeof payload.parent_thread_id === 'string') return true;
  const source = payload.source;
  return typeof source === 'object' && source !== null && 'subagent' in source;
}

export interface CodexSessionMatch {
  id: string | undefined;
  source: 'discovered' | 'ambiguous' | 'unknown';
  candidates: string[];
}

/**
 * After a Codex session ends: find the rollout it wrote, by a session_meta timestamp inside the
 * session's time window and a matching cwd. Codex has no flag to choose a session id up front.
 * Since sessions/ is shared with the real home, another Codex in the same folder at the same
 * time makes this ambiguous; then the newest is kept and marked as a guess.
 */
export async function discoverCodexSession(options: {
  sessionsDir: string;
  cwd: string;
  startedAt: Date;
  endedAt: Date;
}): Promise<CodexSessionMatch> {
  const slack = 5_000;
  const found: { id: string; started: number }[] = [];
  for (const rel of dayDirs(options.startedAt, options.endedAt)) {
    const dir = join(options.sessionsDir, rel);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const match = ROLLOUT.exec(name);
      if (!match) continue;
      const file = join(dir, name);
      try {
        if ((await stat(file)).mtimeMs < options.startedAt.getTime() - slack) continue;
        const meta = JSON.parse(await firstLine(file)) as {
          type?: string;
          payload?: { id?: string; cwd?: string; timestamp?: string; parent_thread_id?: string; thread_source?: string; source?: unknown };
        };
        if (meta.type !== 'session_meta' || meta.payload?.cwd !== options.cwd) continue;
        // A subagent writes its own rollout in the same folder and window (Codex 0.179: thread_source
        // "subagent", parent_thread_id set). Only the top-level thread is the session to resume.
        if (isSubagentRollout(meta.payload)) continue;
        const started = Date.parse(meta.payload.timestamp ?? '');
        if (!Number.isFinite(started)) continue;
        if (started < options.startedAt.getTime() - slack || started > options.endedAt.getTime() + slack) continue;
        found.push({ id: meta.payload.id ?? (match[1] as string), started });
      } catch {
        // a rollout being written, or not ours
      }
    }
  }
  found.sort((a, b) => b.started - a.started);
  const candidates = [...new Set(found.map((f) => f.id))];
  if (candidates.length === 0) return { id: undefined, source: 'unknown', candidates };
  if (candidates.length === 1) return { id: candidates[0], source: 'discovered', candidates };
  // The slack catches a session that ended just before this launch in the same folder. A thread
  // Codex started after the launcher did is ours, so when exactly one did, that's no guess.
  const after = [...new Set(found.filter((f) => f.started >= options.startedAt.getTime()).map((f) => f.id))];
  if (after.length === 1) return { id: after[0], source: 'discovered', candidates };
  return { id: candidates[0], source: 'ambiguous', candidates };
}
