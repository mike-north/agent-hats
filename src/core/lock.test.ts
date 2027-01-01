import { readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { tempDir } from '../../test/helpers.ts';
import { ProfileBusyError, withProfileLock } from './lock.ts';

const locks = () => readdir(join(tmpdir(), `agent-hats-locks-${process.getuid?.() ?? 'user'}`));

it('lets one in at a time, gives up after the wait, and takes over from a holder that is gone', async () => {
  const repo = await tempDir();
  let inside = 0;
  let most = 0;
  const task = async () => {
    most = Math.max(most, ++inside);
    await new Promise((done) => setTimeout(done, 5));
    inside--;
  };
  await Promise.all(Array.from({ length: 10 }, () => withProfileLock(repo, 'p', task)));
  expect(most).toBe(1);

  const before = new Set(await locks());
  let file = '';
  await withProfileLock(repo, 'p', async () => {
    file = join(tmpdir(), `agent-hats-locks-${process.getuid?.() ?? 'user'}`, (await locks()).find((name) => !before.has(name))!);
    await expect(withProfileLock(repo, 'p', task, 60)).rejects.toThrow(ProfileBusyError);
  });
  await writeFile(file, JSON.stringify({ pid: 2 ** 30 }));
  await withProfileLock(repo, 'p', task, 1000);
  await writeFile(file, JSON.stringify({ pid: process.pid })); // A process id that was given out again.
  await utimes(file, 0, 0);
  await withProfileLock(repo, 'p', task, 1000);
});
