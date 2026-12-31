import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { syncHatMcpServers } from './hat-mcp.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agent-hats-mcp-test-'));
  // As in a real launch: the file lives with the profile's login and is linked into the root.
  await mkdir(join(dir, 'login'));
  await mkdir(join(dir, 'root'));
  await symlink(join(dir, 'login', '.claude.json'), join(dir, 'root', '.claude.json'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const profileFile = () => join(dir, 'root', '.claude.json');
const read = async () => JSON.parse(await readFile(profileFile(), 'utf8'));
const write = (json: unknown) => writeFile(join(dir, 'login', '.claude.json'), JSON.stringify(json));
async function sync(mcpServers: object | undefined): Promise<string[]> {
  const serversFile = join(dir, 'servers.json');
  if (mcpServers === undefined) await rm(serversFile, { force: true });
  else await writeFile(serversFile, JSON.stringify({ mcpServers }));
  return syncHatMcpServers({ serversFile, profileFile: profileFile() });
}

it('adds, updates and removes the hats\' servers and leaves everything else', async () => {
  await write({ theme: 'dark', mcpServers: { mine: { command: 'mine' } } });
  expect(await sync({ a: { command: '1' }, b: { command: 'b' } })).toEqual([]);
  expect(await read()).toEqual({ theme: 'dark', mcpServers: { mine: { command: 'mine' }, a: { command: '1' }, b: { command: 'b' } } });
  expect(await sync({ a: { command: '2' } })).toEqual([]);
  expect((await read()).mcpServers).toEqual({ mine: { command: 'mine' }, a: { command: '2' } });
  // The record survives a wiped output folder, because it sits beside the real file.
  await sync(undefined);
  expect(await read()).toEqual({ theme: 'dark', mcpServers: { mine: { command: 'mine' } } });
});

it('keeps a server that was changed in a session after the hats drop it, and says when a hat replaces one', async () => {
  await sync({ a: { command: '1' } });
  await write({ mcpServers: { a: { command: 'edited' } } });
  expect(await sync({ a: { command: '1' } })).toEqual([expect.stringContaining('"a" replaced a different one')]);
  await write({ mcpServers: { a: { command: 'edited' } } });
  await sync({});
  expect((await read()).mcpServers).toEqual({ a: { command: 'edited' } });
});

it('writes nothing when no hat has a server', async () => {
  await sync(undefined);
  await expect(readFile(profileFile())).rejects.toThrow();
});
