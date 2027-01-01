/**
 * Changes made through the real hosts while a hat is worn: they work, they outlive a rebuild, and another
 * hat doesn't get them. Skipped like hats.e2e.test.ts.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE, CLI, CODEX, PKG, readLog, run, startWorld, type World } from './world.ts';

const BAND = [{ model: 'claude-sonnet-5-5', effort: 'medium' }, { model: 'gpt-6.1-sol', effort: 'medium' }];

for (const { host, bin } of [{ host: 'claude' as const, bin: CLAUDE }, { host: 'codex' as const, bin: CODEX }]) {
  describe.skipIf(!bin)(`changes made while wearing a hat on ${host}`, () => {
    let world: World;
    let repo: string;
    const put = async (path: string, content: string) => {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), content);
    };
    /** A host subcommand, such as `plugin install`, through `hats run`. */
    const command = (...args: string[]) => {
      const env = { PATH: process.env.PATH ?? '', HOME: world.home, XDG_STATE_HOME: world.state, AGENT_HATS_CLAUDE_BIN: CLAUDE ?? '', AGENT_HATS_CODEX_BIN: CODEX ?? '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
      const res = spawnSync(process.execPath, [CLI, 'run', 'p', '--host', host, '--repo', repo, '--out', world.out, '--', ...args], { cwd: world.work, env, encoding: 'utf8' });
      expect(res.status, res.stdout + res.stderr).toBe(0);
    };
    beforeAll(async () => {
      world = await startWorld();
      repo = join(world.base, 'repo');
      await put('layers/base/layer.json', '{"name":"base"}');
      for (const name of ['p', 'q']) await put(`layers/${name}/layer.json`, JSON.stringify({ name, hat: true, layers: ['base'], modelBand: BAND }));
    }, 30_000);
    afterAll(async () => {
      world?.stub.kill();
      if (world && !process.env.AGENT_HATS_E2E_KEEP) await rm(world.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('a plugin from a marketplace and a skill written in the session load after a rebuild, in this hat only', async () => {
      command('plugin', 'marketplace', 'add', join(PKG, 'examples', 'pm-and-reviewer', 'marketplace'));
      command('plugin', host === 'claude' ? 'install' : 'add', 'bug-handoff@hats-examples');
      const SKILL = '---\nname: wornskill\ndescription: WORN description\n---\nWORN body\n';
      if (host === 'claude') {
        // The session itself writes a skill, where Claude keeps a user's.
        const write = `mkdir -p "$CLAUDE_CONFIG_DIR/skills/wornskill" && printf -- '${SKILL.replaceAll('\n', '\\n')}' > "$CLAUDE_CONFIG_DIR/skills/wornskill/SKILL.md"`;
        const made = run(world, host, 'p', { steps: [{ bash: write }] }, [], repo);
        expect(made.code, made.output).toBe(0);
      } else {
        // Codex's sandbox keeps a session out of its own config folder, so this stands in for an installer.
        await mkdir(join(world.out, 'p/.codex/skills/wornskill'), { recursive: true });
        await writeFile(join(world.out, 'p/.codex/skills/wornskill/SKILL.md'), SKILL);
      }

      await put('layers/base/instructions.md', 'The layers changed, so this rebuilds.');
      const before = (await readLog(world)).length;
      const p = run(world, host, 'p', { steps: [] }, [], repo);
      expect(p.code, p.output).toBe(0);
      const seen = JSON.stringify((await readLog(world)).slice(before));
      expect(seen.includes('The layers changed'), 'The layers changed').toBe(true);
      expect(seen.includes('wornskill'), 'wornskill').toBe(true);
      expect(seen.includes('file-deferred-bug'), 'file-deferred-bug').toBe(true);
      expect(await readFile(join(repo, 'layers/p/skills/wornskill/SKILL.md'), 'utf8')).toContain('WORN body');

      const other = (await readLog(world)).length;
      const q = run(world, host, 'q', { steps: [] }, [], repo);
      expect(q.code, q.output).toBe(0);
      const theirs = JSON.stringify((await readLog(world)).slice(other));
      expect(theirs.includes('wornskill'), 'wornskill').toBe(false);
      expect(theirs.includes('file-deferred-bug'), 'file-deferred-bug').toBe(false);
    }, 120_000);

    it('leaves out what was removed with the host, on both hosts after a rebuild', async () => {
      await put('layers/base/.mcp.json', JSON.stringify({ mcpServers: { 'layer-one': { command: 'true' }, 'layer-two': { command: 'true' } } }));
      command('mcp', 'list');
      command('mcp', 'remove', ...(host === 'claude' ? ['--scope', 'user'] : []), 'layer-one');
      if (host === 'claude') command('mcp', 'add', '--scope', 'user', 'mine', '--', 'true');
      command('plugin', host === 'claude' ? 'uninstall' : 'remove', 'bug-handoff@hats-examples');
      await put('layers/base/instructions.md', 'The layers changed once more.');
      command('mcp', 'list');
      expect(JSON.parse(await readFile(join(repo, 'layers/p/omit.local.json'), 'utf8'))).toEqual({ mcpServers: ['layer-one'] });
      const built = host === 'claude' ? 'p/.claude/.claude.json' : 'p/.codex/config.toml';
      for (const file of [built, 'p/.claude/agent-hats/mcp-servers.json', 'p/.codex/config.toml']) {
        const text = await readFile(join(world.out, file), 'utf8');
        expect(text.includes('layer-two'), file).toBe(true);
        expect(text.includes('layer-one'), file).toBe(false);
        expect(text.includes('mine'), file).toBe(host === 'claude');
      }
      const before = (await readLog(world)).length;
      expect(run(world, host, 'p', { steps: [] }, [], repo).code).toBe(0);
      expect(JSON.stringify((await readLog(world)).slice(before)).includes('file-deferred-bug')).toBe(false);
    }, 120_000);

    it('starts with what was picked when the hat accepts it, and with that instead of what the repo asks for outside the band', async () => {
      // What /model saves, as seen with Claude Code 2.1.358 and Codex 0.180.0.
      const file = join(world.out, host === 'claude' ? 'p/.claude/settings.json' : 'p/.codex/config.toml');
      const text = await readFile(file, 'utf8');
      const [model, effort] = host === 'claude' ? ['claude-opus-5-5', 'high'] : ['gpt-6.1-astra', 'high'];
      await put('layers/p/layer.json', JSON.stringify({ name: 'p', hat: true, layers: ['base'], modelBand: [...BAND, { model, effort }] }));
      expect(run(world, host, 'p', { steps: [] }, [], repo).code).toBe(0);
      if (host === 'claude') await writeFile(file, JSON.stringify({ ...JSON.parse(text), model: 'opus', modelSettings: { ...JSON.parse(text).modelSettings, [model!]: { effortLevel: effort } } }));
      else await writeFile(file, text.replace(/^model = .*$/m, `model = "${model}"`).replace(/^model_reasoning_effort = .*$/m, `model_reasoning_effort = "${effort}"`));

      await mkdir(join(world.work, '.claude'), { recursive: true });
      await mkdir(join(world.work, '.codex'), { recursive: true });
      await mkdir(join(world.home, '.codex'), { recursive: true });
      await writeFile(join(world.home, '.codex/config.toml'), `[projects.${JSON.stringify(world.work)}]\ntrust_level = "trusted"\n`);
      await writeFile(join(world.work, '.claude/settings.json'), '{"model":"claude-haiku-5-5","env":{"CLAUDE_CODE_EFFORT_LEVEL":"low"}}');
      await writeFile(join(world.work, '.codex/config.toml'), 'model = "gpt-6-luna"\nmodel_reasoning_effort = "low"\n');
      await put('layers/base/instructions.md', 'The layers changed again.');
      const before = (await readLog(world)).length;
      const p = run(world, host, 'p', { steps: [] }, [], repo);
      expect(p.code, p.output).toBe(0);
      expect(p.output).toContain("doesn't accept");
      const main = (await readLog(world)).slice(before).find((entry) => JSON.stringify(entry).includes('The layers changed again'));
      expect(main?.model).toBe(model);
      expect(JSON.stringify(main?.body)).toMatch(new RegExp(`"effort":"${effort}"`));

      const asked = (await readLog(world)).length;
      const refused = run(world, host, 'p', { steps: [] }, [], repo, ['--model', host === 'claude' ? 'haiku' : 'gpt-6-luna']);
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain('Nothing was started');
      expect((await readLog(world)).length).toBe(asked);
    }, 60_000);
  });
}
