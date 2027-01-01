/**
 * Changes made through the real hosts while a profile is worn: they work, they outlive a rebuild, and another
 * profile doesn't get them. Skipped like profiles.e2e.test.ts.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE, CLI, CODEX, PKG, readLog, run, startWorld, type World } from './world.ts';

const BAND = [{ model: 'claude-sonnet-5-5', effort: 'medium' }, { model: 'gpt-6.1-sol', effort: 'medium' }];

for (const { host, bin } of [{ host: 'claude' as const, bin: CLAUDE }, { host: 'codex' as const, bin: CODEX }]) {
  describe.skipIf(!bin)(`changes made while wearing a profile on ${host}`, () => {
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
      await put('hats/base/hat.json', '{"name":"base"}');
      for (const name of ['p', 'q']) await put(`profiles/${name}/profile.json`, JSON.stringify({ name, hats: ['base'], modelBand: BAND }));
    }, 30_000);
    afterAll(async () => {
      world?.stub.kill();
      if (world && !process.env.AGENT_HATS_E2E_KEEP) await rm(world.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('a plugin from a marketplace and a skill written in the session load after a rebuild, in this profile only', async () => {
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

      await put('hats/base/instructions.md', 'The hats changed, so this rebuilds.');
      const before = (await readLog(world)).length;
      const p = run(world, host, 'p', { steps: [] }, [], repo);
      expect(p.code, p.output).toBe(0);
      const seen = JSON.stringify((await readLog(world)).slice(before));
      expect(seen.includes('The hats changed'), 'The hats changed').toBe(true);
      expect(seen.includes('wornskill'), 'wornskill').toBe(true);
      expect(seen.includes('file-deferred-bug'), 'file-deferred-bug').toBe(true);
      expect(await readFile(join(repo, 'profiles/p/skills/wornskill/SKILL.md'), 'utf8')).toContain('WORN body');

      const other = (await readLog(world)).length;
      const q = run(world, host, 'q', { steps: [] }, [], repo);
      expect(q.code, q.output).toBe(0);
      const theirs = JSON.stringify((await readLog(world)).slice(other));
      expect(theirs.includes('wornskill'), 'wornskill').toBe(false);
      expect(theirs.includes('file-deferred-bug'), 'file-deferred-bug').toBe(false);
    }, 120_000);

    it('starts with the model and effort that were picked, also after a rebuild', async () => {
      // What /model saves, as seen with Claude Code 2.1.358 and Codex 0.180.0.
      const file = join(world.out, host === 'claude' ? 'p/.claude/settings.json' : 'p/.codex/config.toml');
      const text = await readFile(file, 'utf8');
      const [model, effort] = host === 'claude' ? ['claude-opus-5-5', 'high'] : ['gpt-6.1-astra', 'high'];
      if (host === 'claude') await writeFile(file, JSON.stringify({ ...JSON.parse(text), model, modelSettings: { ...JSON.parse(text).modelSettings, [model]: { effortLevel: effort } } }));
      else await writeFile(file, text.replace(/^model = .*$/m, `model = "${model}"`).replace(/^model_reasoning_effort = .*$/m, `model_reasoning_effort = "${effort}"`));
      await put('hats/base/instructions.md', 'The hats changed again.');
      const before = (await readLog(world)).length;
      const p = run(world, host, 'p', { steps: [] }, [], repo);
      expect(p.code, p.output).toBe(0);
      expect(p.output).toContain("outside the profile's model band");
      const main = (await readLog(world)).slice(before).find((entry) => JSON.stringify(entry).includes('The hats changed again'));
      expect(main?.model).toBe(model);
      expect(JSON.stringify(main?.body)).toMatch(new RegExp(`"effort":"${effort}"`));
    }, 60_000);
  });
}
