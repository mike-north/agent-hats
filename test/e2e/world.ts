/** A throwaway home, project and scripted model server for launching hats in the real hosts. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const PKG = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const CLI = join(PKG, 'src', 'cli.ts');
export const REPO = join(PKG, 'examples', 'pm-and-reviewer');
export const STUB = join(PKG, 'test', 'e2e', 'stub-model.mjs');
export const CLAUDE = process.env.AGENT_HATS_E2E_CLAUDE_BIN;
export const CODEX = process.env.AGENT_HATS_E2E_CODEX_BIN;

export interface Logged {
  api: string;
  model?: string;
  body: Record<string, unknown> & { messages?: unknown[]; input?: unknown[]; output_config?: { effort?: string }; reasoning?: { effort?: string } };
}

export interface World {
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

export async function startWorld(): Promise<World> {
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

export async function readLog(world: World): Promise<Logged[]> {
  const text = await readFile(world.log, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Logged);
}

export async function markerCount(world: World): Promise<number> {
  const text = await readFile(join(world.markers, 'review-kit-hook.log'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).length;
}

/** `hat` is the hat to run, or a whole `hats` command. `script` is the stub's step list, or a prompt to send as it is. `extraHostArgs` go right before the prompt. */
export function run(world: World, host: 'claude' | 'codex', hat: string | string[], script: unknown, launcherFlags: string[] = [], repo = REPO, extraHostArgs: string[] = []) {
  const prompt = typeof script === 'string' ? script : `E2E ${JSON.stringify(script)}`;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: world.home,
    XDG_STATE_HOME: world.state,
    AGENT_HATS_E2E_MARKERS: world.markers,
  };
  let hostArgs: string[];
  const launcher = [...(typeof hat === 'string' ? ['run', hat] : hat), '--host', host, '--repo', repo, '--out', world.out, ...launcherFlags];
  if (host === 'claude') {
    Object.assign(env, {
      AGENT_HATS_CLAUDE_BIN: CLAUDE!,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${world.port}`,
      ANTHROPIC_API_KEY: 'sk-e2e-stub',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    // Bash is pre-approved for the test; deny rules and hooks still apply (deny beats allow).
    hostArgs = ['--allowedTools', 'Bash', '--output-format', 'text', ...extraHostArgs, '-p', prompt];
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
      ...extraHostArgs,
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
export function toolOutputs(entry: Logged): string[] {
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

