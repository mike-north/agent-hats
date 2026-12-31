import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureLink, type LinkSpec } from './links.ts';

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'hats-links-'));
  const root = join(dir, 'root');
  const real = join(dir, 'real');
  await mkdir(root, { recursive: true });
  await mkdir(real, { recursive: true });
  return { dir, root, real };
}

const file = (real: string, name = 'history.jsonl'): LinkSpec => ({ name, target: join(real, name), kind: 'file', purpose: 'bookkeeping' });
const dir = (real: string, name = 'projects'): LinkSpec => ({ name, target: join(real, name), kind: 'dir', purpose: 'bookkeeping' });

describe('ensureLink', () => {
  it('links, then reports ok, then relinks a link pointing elsewhere', async () => {
    const { root, real } = await setup();
    expect((await ensureLink(root, dir(real), 'launch')).action).toBe('linked');
    expect(await readlink(join(root, 'projects'))).toBe(join(real, 'projects'));
    expect((await ensureLink(root, dir(real), 'launch')).action).toBe('ok');
    const other = { ...dir(real), target: join(real, 'elsewhere') };
    expect((await ensureLink(root, other, 'launch')).action).toBe('relinked');
    expect(await readlink(join(root, 'projects'))).toBe(join(real, 'elsewhere'));
  });

  it('creates the target folder for a dir link, and leaves a file target for the host to create', async () => {
    const { root, real } = await setup();
    await ensureLink(root, dir(real), 'launch');
    await ensureLink(root, file(real), 'launch');
    expect((await lstat(join(real, 'projects'))).isDirectory()).toBe(true);
    await writeFile(join(root, 'history.jsonl'), 'line\n', { flag: 'a' });
    expect(await readFile(join(real, 'history.jsonl'), 'utf8')).toBe('line\n');
    expect((await lstat(join(root, 'history.jsonl'))).isSymbolicLink()).toBe(true);
  });

  it('adopts a real file or folder when the target does not exist', async () => {
    const { root, real } = await setup();
    await writeFile(join(root, 'history.jsonl'), 'old\n');
    await mkdir(join(root, 'projects', 'p'), { recursive: true });
    await writeFile(join(root, 'projects', 'p', 's.jsonl'), '{}');
    expect((await ensureLink(root, file(real), 'launch')).action).toBe('adopted');
    expect((await ensureLink(root, dir(real), 'launch')).action).toBe('adopted');
    expect(await readFile(join(real, 'history.jsonl'), 'utf8')).toBe('old\n');
    expect(await readFile(join(real, 'projects', 'p', 's.jsonl'), 'utf8')).toBe('{}');
  });

  it('sets a real file aside at launch when the target exists, deleting nothing', async () => {
    const { root, real } = await setup();
    await writeFile(join(real, 'history.jsonl'), 'real\n');
    await writeFile(join(root, 'history.jsonl'), 'root\n');
    const outcome = await ensureLink(root, file(real), 'launch');
    expect(outcome.action).toBe('set-aside');
    expect(await readFile(join(real, 'history.jsonl'), 'utf8')).toBe('real\n');
    const names = await readdir(root);
    const aside = names.find((n) => n.startsWith('history.jsonl.agent-hats-set-aside-'));
    expect(aside).toBeDefined();
    expect(await readFile(join(root, aside as string), 'utf8')).toBe('root\n');
  });

  it('at exit, keeps the copy a host wrote over the link and backs up the old one', async () => {
    const { root, real } = await setup();
    const spec: LinkSpec = { name: '.credentials.json', target: join(real, '.credentials.json'), kind: 'file', purpose: 'login' };
    await writeFile(join(real, '.credentials.json'), 'old-token');
    await symlink(join(real, '.credentials.json'), join(root, '.credentials.json'));
    // A host that writes with temp file + rename replaces the link with a regular file:
    const { rename } = await import('node:fs/promises');
    await writeFile(join(root, '.tmp'), 'new-token');
    await rename(join(root, '.tmp'), join(root, '.credentials.json'));

    const outcome = await ensureLink(root, spec, 'exit');
    expect(outcome.action).toBe('healed');
    expect(await readFile(join(real, '.credentials.json'), 'utf8')).toBe('new-token');
    expect((await lstat(join(root, '.credentials.json'))).isSymbolicLink()).toBe(true);
    if (outcome.action === 'healed') expect(await readFile(outcome.backup as string, 'utf8')).toBe('old-token');
  });
});

/** A second file system, where this machine has one. */
const OTHER_FS = await Promise.all(['/dev/shm', tmpdir()].map((d) => stat(d).catch(() => undefined))).then(([a, b]) => (a && b && a.dev !== b.dev ? '/dev/shm' : undefined));

describe.skipIf(!OTHER_FS)('when the target is on another file system', () => {
  it('copies a folder and keeps the original, and moves a file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hats-links-'));
    const other = await mkdtemp(join(OTHER_FS as string, 'hats-links-'));
    try {
      await mkdir(join(root, 'projects', 'a'), { recursive: true });
      await writeFile(join(root, 'projects', 'a', 's.jsonl'), 'x');
      await writeFile(join(root, 'history.jsonl'), 'h');
      const spec = (name: string, kind: 'file' | 'dir') => ({ name, kind, target: join(other, name), purpose: 'bookkeeping' as const });
      const outcome = await ensureLink(root, spec('projects', 'dir'), 'launch');
      expect(outcome).toMatchObject({ action: 'adopted' });
      expect(await readFile(join((outcome as { kept: string }).kept, 'a', 's.jsonl'), 'utf8')).toBe('x');
      expect(await readFile(join(root, 'projects', 'a', 's.jsonl'), 'utf8')).toBe('x');
      expect(await ensureLink(root, spec('history.jsonl', 'file'), 'launch')).toEqual({ name: 'history.jsonl', action: 'adopted' });
      expect((await readdir(other)).sort()).toEqual(['history.jsonl', 'projects']);
    } finally {
      await rm(other, { recursive: true });
    }
  });
});
