/**
 * Seats for blind subjects: blind/<profile>/slot-<n>/, each held by one running session through a
 * lock file. Several subjects can run at once, one per seat, and a seat keeps its path (and so its
 * login) from one launch to the next.
 */
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface SlotLock {
  slot: number;
  file: string;
  release(): Promise<void>;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function tryLock(file: string): Promise<boolean> {
  const body = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;
  try {
    await writeFile(file, body, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // Held: free it only when the holder is gone.
  let pid: number | undefined;
  try {
    pid = (JSON.parse(await readFile(file, 'utf8')) as { pid?: number }).pid;
  } catch {
    pid = undefined;
  }
  if (typeof pid === 'number' && alive(pid)) return false;
  await unlink(file).catch(() => {});
  try {
    await writeFile(file, body, { flag: 'wx' });
    return true;
  } catch {
    return false; // someone else took it first
  }
}

/** Takes the pinned seat, or the first free one up to `max`. */
export async function acquireSlot(options: { dir: string; slot?: number; max: number }): Promise<SlotLock> {
  const candidates = options.slot !== undefined ? [options.slot] : Array.from({ length: options.max }, (_, i) => i + 1);
  for (const slot of candidates) {
    if (!Number.isInteger(slot) || slot < 1) throw new Error(`a seat number is a whole number from 1, not ${slot}.`);
    const seatDir = join(options.dir, `slot-${slot}`);
    await mkdir(seatDir, { recursive: true });
    const file = join(seatDir, 'lock');
    if (await tryLock(file)) {
      return {
        slot,
        file,
        release: async () => {
          await unlink(file).catch(() => {});
        },
      };
    }
  }
  throw new Error(options.slot !== undefined ? `seat ${options.slot} is in use by another blind subject.` : `all ${options.max} seats are in use.`);
}
