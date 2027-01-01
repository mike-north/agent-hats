import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { syncHatMcpServers } from './hat-mcp.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agent-hats-mcp-test-'));
  // As in a real launch: the file lives with the hat's login and is linked into the root.
  await mkdir(join(dir, 'login'));
  await mkdir(join(dir, 'root'));
  await symlink(join(dir, 'login', '.claude.json'), join(dir, 'root', '.claude.json'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const hatFile = () => join(dir, 'root', '.claude.json');
const read = async () => JSON.parse(await readFile(hatFile(), 'utf8'));
const write = (json: unknown) => writeFile(join(dir, 'login', '.claude.json'), JSON.stringify(json));
async function sync(mcpServers: object | undefined): Promise<string[]> {
  const serversFile = join(dir, 'servers.json');
  if (mcpServers === undefined) await rm(serversFile, { force: true });
  else await writeFile(serversFile, JSON.stringify({ mcpServers }));
  return syncHatMcpServers({ serversFile, hatFile: hatFile() });
}

it('adds, updates and removes the layers\' servers and leaves everything else', async () => {
  await write({ theme: 'dark', mcpServers: { mine: { command: 'mine' } } });
  expect(await sync({ a: { command: '1' }, b: { command: 'b' } })).toEqual([]);
  expect(await read()).toEqual({ theme: 'dark', agentHatsServers: expect.any(String), mcpServers: { mine: { command: 'mine' }, a: { command: '1' }, b: { command: 'b' } } });
  expect(await sync({ a: { command: '2' } })).toEqual([]);
  expect((await read()).mcpServers).toEqual({ mine: { command: 'mine' }, a: { command: '2' } });
  // The record survives a wiped output folder, because it sits beside the real file.
  await sync(undefined);
  expect(await read()).toEqual({ theme: 'dark', mcpServers: { mine: { command: 'mine' } } });
});

it("puts the session's own server back when no layer replaces it any more", async () => {
  const own = { command: 'x', env: { TOKEN: 'mine' } };
  await write({ mcpServers: { a: own, same: { command: 's' } } });
  const notes = await sync({ a: { command: '1' }, same: { command: 's' } });
  expect(notes).toEqual([expect.stringContaining('"a" is used instead of the one saved')]);
  expect(notes.join()).not.toContain('mine');
  expect((await stat(join(dir, 'login', 'hat-mcp-servers.json'))).mode & 0o777).toBe(0o600);
  await sync({ a: { command: '2' }, same: { command: 's' } });
  expect((await read()).mcpServers).toEqual({ a: { command: '2' }, same: { command: 's' } });
  // Even when the layer's was removed in a session.
  await write({ mcpServers: { same: { command: 's' } } });
  await sync({});
  // The same one in a layer is the session's, which is kept in the hat, so it goes when the hat drops it.
  expect((await read()).mcpServers).toEqual({ a: own });
});

it('says what to do about a record it cannot read', async () => {
  await writeFile(join(dir, 'login', 'hat-mcp-servers.json'), '{');
  await expect(sync({})).rejects.toThrow(/hat-mcp-servers.json is not valid JSON.*repair it, or delete it/);
});

it('keeps a layer\'s server that was changed in a session', async () => {
  await sync({ a: { command: '1' } });
  await write({ mcpServers: { a: { command: 'edited' } } });
  await sync({});
  expect((await read()).mcpServers).toEqual({ a: { command: 'edited' } });
});

it('writes nothing when no layer has a server', async () => {
  await sync(undefined);
  await expect(readFile(hatFile())).rejects.toThrow();
});
