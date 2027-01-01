/**
 * One process at a time per profile of a hats repo, for building it and keeping what sessions changed.
 * Otherwise two sessions that end together each write the other's change away.
 */
import { link, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256 } from './hash.ts';

const WAIT_MS = 60_000;
/** Longer than any build. A lock this old was left behind, whoever has its process id now. */
const STALE_MS = 30 * 60_000;

export class ProfileBusyError extends Error {}

/** Runs `task` while holding the profile's lock. Not reentrant. Throws ProfileBusyError when the lock stays taken. */
export async function withProfileLock<T>(repoDir: string, profile: string, task: () => Promise<T>, waitMs = WAIT_MS): Promise<T> {
  // Not in the repo, which can be read-only, and not in an output folder, because a profile can have several.
  const dir = join(tmpdir(), `agent-hats-locks-${process.getuid?.() ?? 'user'}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, sha256(join(await realpath(repoDir).catch(() => resolve(repoDir)), 'profiles', profile)).slice(0, 32));
  const body = JSON.stringify({ pid: process.pid, id: Math.random().toString(36).slice(2) });
  const deadline = Date.now() + waitMs;
  while (!(await take(file, body))) {
    if (Date.now() > deadline) throw new ProfileBusyError(`another hats process is still working on profile "${profile}" (lock: ${file})`);
    await sleep(25);
  }
  try {
    return await task();
  } finally {
    await unlink(file).catch(() => {});
  }
}

async function take(file: string, body: string): Promise<boolean> {
  try {
    await writeFile(file, body, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const held = await readFile(file, 'utf8').catch(() => undefined);
  if (held === undefined || (await isHeld(file, held))) return false;
  // Its holder is gone. Moved rather than deleted, so a lock someone took meanwhile can be put back.
  const stale = `${file}.${process.pid}-${Math.random().toString(36).slice(2)}`;
  if (!(await rename(file, stale).then(() => true, () => false))) return false;
  if ((await readFile(stale, 'utf8').catch(() => held)) !== held) await link(stale, file).catch(() => {});
  await unlink(stale).catch(() => {});
  return false;
}

async function isHeld(file: string, body: string): Promise<boolean> {
  const age = await stat(file).then((info) => Date.now() - info.mtimeMs, () => 0);
  if (age > STALE_MS) return false;
  let pid: unknown;
  try {
    pid = (JSON.parse(body) as { pid?: unknown }).pid;
  } catch {
    // Just created and not written yet, unless it stays that way.
    return age < 10_000;
  }
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
