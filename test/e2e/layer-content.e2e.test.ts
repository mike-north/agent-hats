/**
 * A layer's own content in the real hosts, next to a project that uses the same names. The point is that
 * a layer behaves like user-level configuration: Claude Code runs a user's skill over the project's, and
 * uses the project's subagent and MCP server over the user's. Skipped like hats.e2e.test.ts.
 */
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE, CODEX, readLog, run, startWorld, type World } from './world.ts';

const skill = (name: string, from: string) => `---\nname: ${name}\ndescription: ${from} ${name} description\n---\n${from} ${name} body\n`;

/** An MCP server with one tool, named by its first argument. */
const SERVER = `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' } }
    : m.method === 'tools/list' ? { tools: [{ name: process.argv[2], description: 'd', inputSchema: { type: 'object', properties: {} } }] } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
});
`;

for (const { host, bin } of [{ host: 'claude' as const, bin: CLAUDE }, { host: 'codex' as const, bin: CODEX }]) {
  describe.skipIf(!bin)(`a layer's own content on ${host}`, () => {
    let world: World;
    let repo: string;
    beforeAll(async () => {
      world = await startWorld();
      repo = join(world.base, 'repo');
      const server = (tool: string) => ({ command: 'node', args: ['${LAYER_ROOT}/scripts/server.mjs', tool] });
      const files: Record<string, string> = {
        'repo/layers/p/layer.json': JSON.stringify({ name: 'p', hat: true, layers: ['kit'], modelBand: [{ model: 'claude-sonnet-5-5', effort: 'medium' }, { model: 'gpt-6.1-sol', effort: 'medium' }] }),
        'repo/layers/kit/layer.json': '{"name":"kit"}',
        'repo/layers/kit/AGENTS.md': 'KIT for both.\n',
        'repo/layers/kit/rules/style.md': 'KIT rule.\n',
        'repo/layers/p/CLAUDE.md': '@AGENTS.md\n\nONLY claude.\n',
        'repo/layers/p/AGENTS.codex.md': 'ONLY codex.\n',
        'repo/layers/p/AGENTS.added.md': 'ADDED in a session.\n',
        'repo/layers/kit/skills/review/SKILL.md': skill('review', 'LAYER'),
        'repo/layers/kit/skills/hatonly/SKILL.md': skill('hatonly', 'LAYER'),
        // Claude Code calls a user's skill by its folder.
        'repo/layers/kit/skills/cr/SKILL.md': skill('Code Review', 'LAYER'),
        // Partial tables for Codex add to the layer's own subagent and server.
        'repo/layers/kit/settings.codex.toml': '[agents.hathelper]\ndescription = "TABLE description"\n\n[mcp_servers.hatserver]\nstartup_timeout_sec = 20\n',
        'repo/layers/kit/agents/helper.md': skill('helper', 'LAYER'),
        'repo/layers/kit/agents/hathelper.md': skill('hathelper', 'LAYER'),
        'repo/layers/kit/commands/ship-it.md': 'LAYER command body\n',
        'repo/layers/kit/.mcp.json': JSON.stringify({ mcpServers: { shared: server('layer_shared'), hatserver: server('layer_only') } }),
        'repo/layers/kit/scripts/server.mjs': SERVER,
        'repo/layers/kit/scripts/mark.sh': '#!/bin/sh\necho ran >> "$AGENT_HATS_E2E_MARKERS/own-hook.log"\n',
        'repo/layers/kit/hooks/claude.yaml': 'hooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: sh "${LAYER_ROOT}/scripts/mark.sh"\n',
        'work/.claude/skills/review/SKILL.md': skill('review', 'PROJECT'),
        'work/.claude/agents/helper.md': skill('helper', 'PROJECT'),
        'work/.claude/settings.json': '{"enableAllProjectMcpServers":true}',
        'work/server.mjs': SERVER,
        'work/.mcp.json': JSON.stringify({ mcpServers: { shared: { command: 'node', args: [join(world.work, 'server.mjs'), 'project_shared'] } } }),
        'home/.claude.json': JSON.stringify({ projects: { [world.work]: { hasTrustDialogAccepted: true } } }),
      };
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(world.base, path)), { recursive: true });
        await writeFile(join(world.base, path), content);
      }
    }, 30_000);
    afterAll(async () => {
      world?.stub.kill();
      if (world && !process.env.AGENT_HATS_E2E_KEEP) await rm(world.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('loads under plain names, and its hook and MCP servers run', async () => {
      const res = run(world, host, 'p', { steps: [{ spawn: 'hathelper', task: { steps: [] } }, { bash: 'echo hi' }] }, [], repo);
      expect(res.code, res.output).toBe(0);
      const log = JSON.stringify(await readLog(world));
      expect(log).toContain('hatonly');
      expect(log).not.toContain('kit:hatonly');
      expect(log).toContain(host === 'claude' ? 'LAYER hathelper description' : 'TABLE description');
      expect(log).toContain('LAYER hathelper body'); // The subagent ran with its own instructions.
      expect(log).toContain(host === 'claude' ? 'mcp__hatserver__layer_only' : 'mcp__hatserver');
      expect(await readFile(join(world.markers, 'own-hook.log'), 'utf8')).toContain('ran');
    }, 120_000);

    it('gives the host its instructions: the shared ones, its own, and what sessions added, each once', async () => {
      const main = JSON.stringify((await readLog(world))[0]!.body);
      for (const text of ['KIT for both.', 'KIT rule.', `ONLY ${host}.`, 'ADDED in a session.']) expect(main.split(text), text).toHaveLength(2);
      expect(main).not.toContain(host === 'claude' ? 'ONLY codex.' : 'ONLY claude.');
    });

    it.runIf(host === 'claude')('has a user\'s precedence against the project: its skill wins, the project\'s subagent and server win', async () => {
      const before = (await readLog(world)).length;
      for (const prompt of ['/review', '/ship-it', '/cr']) {
        const res = run(world, host, 'p', prompt, [], repo);
        expect(res.code, res.output).toBe(0);
      }
      const log = JSON.stringify((await readLog(world)).slice(before));
      expect(log).toContain('LAYER review body');
      expect(log).not.toContain('PROJECT review body');
      expect(log).toContain('LAYER command body');
      expect(log).toContain('LAYER Code Review body');
      expect(log).toContain('PROJECT helper description');
      expect(log).not.toContain('LAYER helper description');
      expect(log).toContain('mcp__shared__project_shared');
      expect(log).not.toContain('mcp__shared__layer_shared');
    }, 120_000);
  });
}
