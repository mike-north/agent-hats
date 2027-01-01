#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildAll } from './core/build.ts';
import { DEFAULT_CATALOG, loadCatalog } from './core/catalog.ts';
import { describeEntry } from './core/band.ts';
import { HatsError } from './core/errors.ts';
import { COMPILER_VERSION } from './core/version.ts';
import { defaultContributors } from './contributors.ts';
import type { BuildResult, HostId } from './types.ts';
import { HOST_IDS, HOST_ROOT_DIR } from './types.ts';

const HELP = `hats ${COMPILER_VERSION}

Usage:
  hats build [hat ...] [options]   Compile hats into out/<hat>/{.claude,.codex,build.json}
  hats catalog [--catalog file]    Print the harness catalog in use
  hats run <hat> --host claude|codex [options] [-- host args...]
                                   Start a session on a compiled hat (rebuilds when stale)
  hats resume [session] [--hat <other hat>] [-- host args...] | hats resume --list
                                   Resume a session the launcher recorded, in the same hat or another

Build options:
  --repo <dir>        Hats repo with layers/ (default: current folder)
  --out <dir>         Output folder (default: $AGENT_HATS_OUT, then <repo>/out). Pick it once: Claude
                      keys its login to the config folder's path, so moving out signs you out.
  --account <name>    Build the copy used by \`hats run --account <name>\` (Claude accounts are
                      listed in ~/.config/agent-hats/accounts.json). Without it, the plain copy
  --catalog <file>    Harness catalog JSON (default: the built-in catalog)
  --no-contributors   Skip sibling contributors (plugins, hooks)
  --dry-run           Compute and report without writing
  --json              Print the build records as JSON
  -h, --help          Show this help

\`hats run --help\` lists the launcher's options.
`;

export async function main(argv: readonly string[]): Promise<number> {
  // The launcher owns its own flags (and `--` passthrough), so hand it the argv untouched.
  if (argv[0] === 'run' || argv[0] === 'resume') {
    const { launcherMain } = await import('./launcher/cli.ts');
    return launcherMain(argv);
  }
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      out: { type: 'string' },
      catalog: { type: 'string' },
      account: { type: 'string' },
      'no-contributors': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return command || values.help ? 0 : 2;
  }
  const catalog = values.catalog ? await loadCatalog(resolve(values.catalog)) : DEFAULT_CATALOG;
  if (command === 'catalog') {
    process.stdout.write(`${JSON.stringify(catalog, null, 2)}\n`);
    return 0;
  }
  if (command !== 'build') {
    process.stderr.write(`Unknown command "${command}".\n\n${HELP}`);
    return 2;
  }
  const repoDir = resolve(values.repo ?? '.');
  let outDir = resolve(values.out ?? process.env.AGENT_HATS_OUT ?? resolve(repoDir, 'out'));
  if (values.account !== undefined) {
    const { accountOutDir, checkAccount } = await import('./launcher/accounts.ts');
    try {
      outDir = accountOutDir(outDir, await checkAccount(values.account, process.env));
    } catch (error) {
      process.stderr.write(`hats: ${(error as Error).message}\n`);
      return 1;
    }
  }
  const contributors = values['no-contributors'] ? [] : await defaultContributors();
  const results = await buildAll({ repoDir, outDir, catalog, contributors, hats: rest, dryRun: values['dry-run'] });
  if (values.json) process.stdout.write(`${JSON.stringify(results.map((r) => r.build), null, 2)}\n`);
  else for (const result of results) process.stdout.write(summarize(result, values['dry-run']));
  if (values.account === undefined && !values.json) {
    const { chooseAccount } = await import('./launcher/accounts.ts');
    const elsewhere = new Map<string, string[]>();
    for (const { hat, build } of results) {
      if (build.hosts['claude-code'].status !== 'built') continue;
      const account = await chooseAccount({ hat, env: process.env }).catch(() => undefined);
      if (account !== undefined) elsewhere.set(account, [...(elsewhere.get(account) ?? []), hat]);
    }
    for (const [account, hats] of elsewhere) {
      process.stderr.write(`hats: Claude launches of ${hats.join(', ')} use another copy, for your default account ${account}. Add --account ${account} to build that one.\n`);
    }
  }
  if (results.length === 0) process.stderr.write(`No hats found under ${resolve(repoDir, 'layers')}.\n`);
  return results.some((r) => r.failed) ? 1 : 0;
}

export function summarize(result: BuildResult, dryRun = false): string {
  const lines: string[] = [`${result.hat}${dryRun ? ' (dry run)' : ''} -> ${result.outDir}`];
  lines.push(`  band: ${result.build.effectiveBand?.map(describeEntry).join(', ') ?? 'any model'}`);
  for (const host of HOST_IDS as readonly HostId[]) {
    const status = result.build.hosts[host];
    const root = HOST_ROOT_DIR[host];
    if (status.status === 'built') lines.push(`  ${root}: built${status.model === undefined ? '' : ` with ${describeEntry(status.model)}`} (${status.files.length} files)`);
    else lines.push(`  ${root}: not built (${status.reason}). ${status.detail}`);
  }
  if (result.build.remoteControl) {
    lines.push(`  Remote Control: needed by ${result.build.remoteControl.join(', ')}, so it takes a separate Claude sign-in for each hat, account and machine`);
  }
  for (const line of result.kept ?? []) lines.push(`  ${line}`);
  for (const f of result.build.findings) {
    lines.push(`  ${f.severity === 'hard' ? 'error' : 'note'} [${f.code}]${f.host ? ` ${f.host}` : ''}: ${f.message}`);
  }
  return `${lines.join('\n')}\n`;
}

function isMain(): boolean {
  try {
    return process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}
const invokedDirectly = isMain();
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      if (error instanceof HatsError) process.stderr.write(`hats: ${error.message}\n`);
      else process.stderr.write(`hats: ${(error as Error).stack ?? String(error)}\n`);
      process.exit(error instanceof HatsError ? 1 : 3);
    },
  );
}
