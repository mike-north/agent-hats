/**
 * `hats blind <profile> --host claude|codex --cwd <workspace>`: one blind-subject session.
 * Runs on its own until the core CLI dispatches `blind` here: `node src/recipes/blind-subject/cli.ts ...`.
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { hostFromCli } from '../../launcher/hosts.ts';
import { MissingBuildError } from '../../launcher/run.ts';
import { type BlindOptions, runBlindSubject } from './recipe.ts';

export const BLIND_HELP = `Usage:
  hats blind <profile> --host claude|codex --cwd <workspace> [options] [-- host args...]

Starts the profile as a blind subject: a fresh config root in a seat, an empty HOME, memory off,
only basic env vars, and nothing linked or synced from your own home. The run's transcripts and
home are kept in $XDG_STATE_HOME/agent-hats/blind/<profile>/runs/<session>/ afterwards.

Options:
  --cwd <dir>           The study workspace (required)
  --repo <dir>          Hats repo (default: current folder)
  --out <dir>           Your build output (default: $AGENT_HATS_OUT, then <repo>/out)
  --catalog <file>      Harness catalog for a rebuild
  --slot <n>            Use seat n (default: the first free seat); each seat signs in once
  --pass-env <NAME>     Pass one env var through as it is (repeatable), e.g. ANTHROPIC_API_KEY
  --trust-cwd           Mark the workspace trusted in the fresh root
  --login <strategy>    per-root (default) | shared-store (Codex). link-real is refused.
  --no-rebuild          Use build.json as it is
  --offline             Check freshness without looking up git marketplaces
`;

const OPTIONS = {
  host: { type: 'string' },
  cwd: { type: 'string' },
  repo: { type: 'string' },
  out: { type: 'string' },
  catalog: { type: 'string' },
  slot: { type: 'string' },
  'pass-env': { type: 'string', multiple: true },
  'trust-cwd': { type: 'boolean', default: false },
  login: { type: 'string' },
  'no-rebuild': { type: 'boolean', default: false },
  offline: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

/** argv starts at the command: ['blind', 'subject', '--host', 'claude', ...]. */
export async function blindMain(argv: readonly string[], seams: Partial<BlindOptions> = {}): Promise<number> {
  const rest = argv[0] === 'blind' ? argv.slice(1) : [...argv];
  const at = rest.indexOf('--');
  const own = at === -1 ? rest : rest.slice(0, at);
  const passthrough = at === -1 ? [] : rest.slice(at + 1);
  const log = seams.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    const { values, positionals } = parseArgs({ args: own, allowPositionals: true, options: OPTIONS });
    if (values.help) {
      process.stdout.write(BLIND_HELP);
      return 0;
    }
    const [profile] = positionals;
    if (!profile) throw new Error('hats blind needs a profile name.');
    if (!values.cwd) throw new Error('hats blind needs --cwd <workspace>: the folder the subject works in.');
    const slot = values.slot !== undefined ? Number(values.slot) : undefined;
    const result = await runBlindSubject({
      ...seams,
      profile,
      host: hostFromCli(values.host),
      cwd: resolve(values.cwd),
      repoDir: resolve(values.repo ?? '.'),
      out: values.out,
      catalog: values.catalog,
      slot,
      passEnv: values['pass-env'] ?? [],
      trustCwd: values['trust-cwd'],
      login: values.login,
      rebuild: values['no-rebuild'] ? 'never' : 'auto',
      offline: values.offline,
      args: passthrough,
      log,
    });
    return result.exitCode;
  } catch (error) {
    if (error instanceof MissingBuildError) {
      log(`hats: ${error.message}`);
      return error.exitCode;
    }
    log(`hats: ${(error as Error).message}`);
    return 1;
  }
}

function isMain(): boolean {
  try {
    return process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}
if (isMain()) {
  blindMain(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`hats: ${(error as Error).stack ?? String(error)}\n`);
      process.exit(3);
    },
  );
}
