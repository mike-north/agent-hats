/**
 * Crawl step 8: the PM and code reviewer example profiles, built and launched with `hats run` in
 * real Claude Code and Codex, against a scripted local model server (test/e2e/stub-model.mjs).
 * No credentials and nothing in your real home: every launch gets a temp HOME and XDG_STATE_HOME.
 *
 * Skipped unless the host binaries are named:
 *   AGENT_HATS_E2E_CLAUDE_BIN=$(which claude) AGENT_HATS_E2E_CODEX_BIN=$(which codex) \
 *     pnpm vitest run test/e2e/profiles.e2e.test.ts
 * Checked with Claude Code 2.1.353 and Codex 0.179.0 (Dec 18, 2026).
 *
 * What each launch proves, from the requests the hosts send to the stub:
 * - the band's model and effort reached the host (settings.json / config.toml)
 * - composed instructions (CLAUDE.md / AGENTS.md) and the profile's system-prompt text loaded
 * - marketplace plugins, the generated plugin's skills and a plugin embedded in a hat are offered to the model
 * - a hat's rules file loaded (Claude rules/, Codex AGENTS.md)
 * - a main-agent shell call runs, and the review-kit plugin's hook ran on it (both hosts)
 * - the subagent guard blocks Bash for the code reviewer's `reviewer` subagent, and lets a
 *   built-in subagent through for the PM
 * - a Claude profile session deletes no shared history unless the launch allows it
 * - the PM's approval rules deny `pnpm test` (Claude permissions, Codex rules file)
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PKG = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI = join(PKG, 'src', 'cli.ts');
const REPO = join(PKG, 'examples', 'pm-and-reviewer');
const STUB = join(PKG, 'test', 'e2e', 'stub-model.mjs');
const CLAUDE = process.env.AGENT_HATS_E2E_CLAUDE_BIN;
const CODEX = process.env.AGENT_HATS_E2E_CODEX_BIN;

interface Logged {
  api: string;
  model?: string;
  body: Record<string, unknown> & { messages?: unknown[]; input?: unknown[]; output_config?: { effort?: string }; reasoning?: { effort?: string } };
}

interface World {
  base: string;
  home: string;
  state: string;
  work: string;
  out: string;
  markers: string;
  log: string;
  port: number;
  stub: ChildProcess;
}

async function startWorld(): Promise<World> {
  // Codex refuses helper binaries under the system temp folder, so the homes go in /var/tmp.
  const base = await realpath(await mkdtemp('/var/tmp/hats-e2e-'));
  const world = { base, home: join(base, 'home'), state: join(base, 'state'), work: join(base, 'work'), out: join(base, 'out'), markers: join(base, 'markers'), log: join(base, 'model.jsonl') };
  for (const dir of [world.home, world.state, world.work, world.markers]) await mkdir(dir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: world.work });
  const stub = spawn(process.execPath, [STUB, world.log], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((done, fail) => {
    const lines = createInterface({ input: stub.stdout! });
    lines.once('line', (line) => done(Number(/listening (\d+)/.exec(line)?.[1])));
    stub.once('exit', (code) => fail(new Error(`stub exited ${code}`)));
  });
  return { ...world, port, stub };
}

async function readLog(world: World): Promise<Logged[]> {
  const text = await readFile(world.log, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Logged);
}

async function markerCount(world: World): Promise<number> {
  const text = await readFile(join(world.markers, 'review-kit-hook.log'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).length;
}

function run(world: World, host: 'claude' | 'codex', profile: string, script: unknown, launcherFlags: string[] = []) {
  const prompt = `E2E ${JSON.stringify(script)}`;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: world.home,
    XDG_STATE_HOME: world.state,
    AGENT_HATS_E2E_MARKERS: world.markers,
  };
  let hostArgs: string[];
  const launcher = ['run', profile, '--host', host, '--repo', REPO, '--out', world.out, ...launcherFlags];
  if (host === 'claude') {
    Object.assign(env, {
      AGENT_HATS_CLAUDE_BIN: CLAUDE!,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${world.port}`,
      ANTHROPIC_API_KEY: 'sk-e2e-stub',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    // Bash is pre-approved for the test; deny rules and hooks still apply (deny beats allow).
    hostArgs = ['-p', prompt, '--allowedTools', 'Bash', '--output-format', 'text'];
  } else {
    env.AGENT_HATS_CODEX_BIN = CODEX!;
    // The guard and plugin hooks only run once trusted (crawl decision 6): opt in for this launch.
    launcher.push('--codex-bypass-hook-trust');
    hostArgs = [
      'exec',
      '--skip-git-repo-check',
      '-c',
      'model_provider=e2e',
      '-c',
      `model_providers.e2e={name="e2e",base_url="http://127.0.0.1:${world.port}/v1",wire_api="responses"}`,
      prompt,
    ];
  }
  const result = spawnSync(process.execPath, [CLI, ...launcher, '--', ...hostArgs], {
    cwd: world.work,
    env,
    encoding: 'utf8',
    input: '',
    timeout: 170_000,
  });
  return { code: result.status, output: `${result.stdout}\n${result.stderr}` };
}

/** Text of every tool result the model saw, per request. */
function toolOutputs(entry: Logged): string[] {
  const out: string[] = [];
  for (const m of (entry.body.messages ?? []) as { role: string; content: unknown }[]) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content as { type: string; content?: unknown }[]) if (b.type === 'tool_result') out.push(JSON.stringify(b.content));
  }
  for (const item of (entry.body.input ?? []) as { type: string; output?: unknown }[]) {
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') out.push(JSON.stringify(item.output));
  }
  return out;
}

const allOutputs = (log: Logged[]) => log.flatMap(toolOutputs).join('\n');
const firstScripted = (log: Logged[], profile: string) =>
  log.find((e) => JSON.stringify(e.body).includes(`## Profile: ${profile}`) && JSON.stringify(e.body).includes('E2E {'));

const HOSTS = [
  { host: 'claude' as const, bin: CLAUDE, models: { pm: ['claude-sonnet-5-5', 'medium'], 'code-reviewer': ['claude-opus-5-5', 'high'] } },
  { host: 'codex' as const, bin: CODEX, models: { pm: ['gpt-6.1-sol', 'medium'], 'code-reviewer': ['gpt-6.1-sol', 'high'] } },
];

for (const { host, bin, models } of HOSTS) {
  describe.skipIf(!bin)(`example profiles on ${host}`, () => {
    let world: World;
    beforeAll(async () => {
      world = await startWorld();
    }, 30_000);
    afterAll(async () => {
      world?.stub.kill();
      if (world && !process.env.AGENT_HATS_E2E_KEEP) await rm(world.base, { recursive: true, force: true });
    });

    const effortOf = (e: Logged) => e.body.output_config?.effort ?? e.body.reasoning?.effort;
    const reviewerType = host === 'claude' ? 'code-review:reviewer' : 'reviewer';
    const builtinType = host === 'claude' ? 'general-purpose' : 'default';

    it('code reviewer: compiled root loads, reviewer subagent may not run Bash', async () => {
      const before = (await readLog(world)).length;
      const res = run(world, host, 'code-reviewer', {
        steps: [{ bash: 'echo main-ran' }, { spawn: reviewerType, task: { steps: [{ bash: 'echo sub-ran' }] } }],
      });
      expect(res.code, res.output).toBe(0);
      const log = (await readLog(world)).slice(before);
      const main = firstScripted(log, 'code-reviewer');
      expect(main, 'no scripted request reached the stub').toBeDefined();
      const body = JSON.stringify(main!.body);
      expect([main!.model, effortOf(main!)]).toEqual(models['code-reviewer']);
      for (const text of ['## Hat: baseline', '## Hat: code-review', '## Profile: code-reviewer', 'You are the code reviewer for this repo', 'Label every review finding as fixed-in-PR']) expect(body).toContain(text);
      for (const skill of ['review-kit:review-checklist', 'bug-handoff:file-deferred-bug', 'pr-summary:summarize-pr']) expect(body).toContain(skill);
      const outputs = allOutputs(log);
      expect(outputs).toContain('main-ran');
      expect(outputs).toMatch(new RegExp(`subagent type \\\\?"${reviewerType}\\\\?" may not use Bash`));
      expect(outputs.replace(/echo sub-ran/g, '')).not.toContain('sub-ran');
      // The plugin hook ran for the main agent's call (and for the subagent's attempt).
      expect(await markerCount(world)).toBeGreaterThanOrEqual(1);
    }, 180_000);

    it('pm: built-in subagent allowed, test runner denied', async () => {
      const before = (await readLog(world)).length;
      const res = run(world, host, 'pm', {
        steps: [{ bash: 'echo pm-ran' }, { bash: 'pnpm test' }, { spawn: builtinType, task: { steps: [{ bash: 'echo builtin-ran' }] } }],
      });
      expect(res.code, res.output).toBe(0);
      const log = (await readLog(world)).slice(before);
      const main = firstScripted(log, 'pm');
      expect(main).toBeDefined();
      const body = JSON.stringify(main!.body);
      expect([main!.model, effortOf(main!)]).toEqual(models.pm);
      for (const text of ['## Hat: avoid-coding', '## Profile: pm', 'You are the product manager for this repo']) expect(body).toContain(text);
      for (const skill of ['product-sense:write-spec', 'bug-handoff:file-deferred-bug']) expect(body).toContain(skill);
      expect(body).not.toContain('review-kit:review-checklist');
      const outputs = allOutputs(log);
      expect(outputs).toContain('pm-ran');
      expect(outputs).toContain('builtin-ran');
      expect(outputs).toMatch(host === 'claude' ? /Permission to use Bash with command pnpm test has been denied/ : /policy forbids commands starting with `pnpm test`/);
    }, 180_000);

    it.runIf(host === 'claude')('a profile session deletes shared history only with --allow-history-cleanup', async () => {
      const claudeDir = join(world.home, '.claude');
      const other = join(claudeDir, 'projects', '-some-other-project');
      await mkdir(other, { recursive: true });
      await mkdir(join(world.work, '.claude'), { recursive: true });
      await writeFile(join(claudeDir, 'settings.json'), '{"cleanupPeriodDays":365}');
      // The project's own settings outrank the profile's; both would delete everything here.
      await writeFile(join(world.work, '.claude', 'settings.json'), '{"cleanupPeriodDays":7}');
      for (const days of [40, 400]) {
        const file = join(other, `${days}-days-old.jsonl`);
        await writeFile(file, '{"type":"user","message":{"role":"user","content":"old"}}\n');
        const at = new Date(Date.now() - days * 86_400_000);
        await utimes(file, at, at);
      }
      // The cleanup starts a few seconds into a session.
      const script = { steps: [{ bash: 'sleep 12' }] };
      // Claude notes each cleanup here and skips it for a while afterwards. Its return shows one ran.
      const marker = join(world.out, 'pm', '.claude', '.last-cleanup');
      await rm(marker, { force: true });
      const kept = run(world, host, 'pm', script);
      expect(kept.code, kept.output).toBe(0);
      expect(await readFile(marker, 'utf8').catch(() => undefined), 'no cleanup ran').toBeDefined();
      expect((await readdir(other)).sort()).toEqual(['40-days-old.jsonl', '400-days-old.jsonl']);
      await rm(marker);
      const cleaned = run(world, host, 'pm', script, ['--allow-history-cleanup']);
      expect(cleaned.code, cleaned.output).toBe(0);
      expect(await readdir(other)).toEqual(['40-days-old.jsonl']);
    }, 90_000);

    it('records the top-level session, not a subagent, for hats resume', async () => {
      const sessions = join(world.state, 'agent-hats', 'sessions');
      const records = await Promise.all((await readdir(sessions)).map(async (f) => JSON.parse(await readFile(join(sessions, f), 'utf8'))));
      expect(records.length).toBeGreaterThanOrEqual(2);
      for (const r of records) {
        expect(r.exitCode).toBe(0);
        if (host === 'codex') expect(r.hostSessionIdSource).toBe('discovered');
      }
    });
  });
}
