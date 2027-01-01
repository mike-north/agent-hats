/**
 * `hats run` and `hats resume`. The core CLI (src/cli.ts) dispatches these two commands here;
 * this file also runs on its own: `node src/launcher/cli.ts run pm --host claude`.
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chooseAccount } from './accounts.ts';
import { HOST_LABEL, hostFromCli } from './hosts.ts';
import { LOGIN_STRATEGIES } from './login.ts';
import { homeOfSession, isLegacyIsolated, parseHome } from './home.ts';
import { resolveRealHomes, stateDir } from './paths.ts';
import { HistoryAtRiskError } from './retention.ts';
import { isolatedStays, MissingBuildError, type RunOptions, runHat } from './run.ts';
import { findSession, listSessions } from './state.ts';

export const LAUNCHER_HELP = `Usage:
  hats run <hat> --host claude|codex [options] [-- host args...]
  hats resume [session] [--hat <other hat>] [options] [-- host args...]
  hats resume --list

Run options:
  --repo <dir>              Hats repo (default: current folder)
  --out <dir>               Build output (default: $AGENT_HATS_OUT, then <repo>/out)
  --catalog <file>          Harness catalog for a rebuild
  --cwd <dir>               Folder to run the session in (default: current folder)
  --login <strategy>        ${LOGIN_STRATEGIES.join(' | ')} (default: per-root;
                            env AGENT_HATS_LOGIN_CLAUDE / AGENT_HATS_LOGIN_CODEX)
  --home <where>            Where sessions are kept: separate (default; one home for all hats),
                            shared (your own Claude and Codex homes) or a folder.
                            Default comes from home in hats.config
  --isolated                Keep this hat's sessions to itself and sync no trust
  --account <name>          Claude account to sign in with, listed in
                            ~/.config/agent-hats/accounts.json. You sign in separately for
                            each hat, account and machine (default: AGENT_HATS_ACCOUNT, then
                            the defaults in that file, then the hat's own login)
  --no-account              Use the hat's own login, whatever the defaults say
  --no-watch                Sync trust at launch and exit only, not while the session runs
  --no-rebuild              Use build.json as it is, even when the layers changed
  --offline                 Check freshness without looking up git marketplaces
  --allow-history-cleanup   Let Claude delete old transcripts as your normal setup would
                            (a hat session deletes none by default)
  --codex-bypass-hook-trust Pass --dangerously-bypass-hook-trust to Codex (opt-in, this launch only)

Resume: [session] is a hats session id, a host session id, or a unique prefix. With none, the
newest session recorded for the current folder. It keeps the session's account; --account or --no-account changes it.
--hat opens the session in another hat: the host starts again with that hat's instructions, skills,
settings and sign-in, and the conversation so far.
`;

const RUN_OPTIONS = {
  host: { type: 'string' },
  repo: { type: 'string' },
  out: { type: 'string' },
  catalog: { type: 'string' },
  cwd: { type: 'string' },
  login: { type: 'string' },
  home: { type: 'string' },
  account: { type: 'string' },
  'no-account': { type: 'boolean', default: false },
  hat: { type: 'string' },
  isolated: { type: 'boolean', default: false },
  'no-rebuild': { type: 'boolean', default: false },
  'no-watch': { type: 'boolean', default: false },
  offline: { type: 'boolean', default: false },
  'allow-history-cleanup': { type: 'boolean', default: false },
  'codex-bypass-hook-trust': { type: 'boolean', default: false },
  list: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

function splitPassthrough(argv: readonly string[]): { own: string[]; passthrough: string[] } {
  const at = argv.indexOf('--');
  return at === -1 ? { own: [...argv], passthrough: [] } : { own: argv.slice(0, at), passthrough: argv.slice(at + 1) };
}

export async function launcherMain(argv: readonly string[], seams: Partial<RunOptions> = {}): Promise<number> {
  const [command, ...rest] = argv;
  const { own, passthrough } = splitPassthrough(rest);
  const { values, positionals } = parseArgs({ args: own, allowPositionals: true, options: RUN_OPTIONS });
  if (values.help || (command !== 'run' && command !== 'resume')) {
    process.stdout.write(LAUNCHER_HELP);
    return values.help ? 0 : 2;
  }
  const env = seams.env ?? process.env;
  const log = seams.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  let home: string | undefined;
  try {
    if (values['no-account'] && values.account !== undefined) throw new Error('--account and --no-account choose different logins; pass one.');
    if (values.isolated && values.home !== undefined) throw new Error('--isolated and --home choose different places; pass one.');
    if (values.isolated) home = 'isolated';
    else if (values.home !== undefined) home = parseHome(values.home, seams.cwd ?? process.cwd(), (await resolveRealHomes(env)).home);
  } catch (error) {
    log(`hats: ${(error as Error).message}`);
    return 1;
  }
  const common = {
    out: values.out,
    catalog: values.catalog,
    login: values.login,
    rebuild: values['no-rebuild'] ? ('never' as const) : ('auto' as const),
    offline: values.offline,
    allowHistoryCleanup: values['allow-history-cleanup'],
    codexBypassHookTrust: values['codex-bypass-hook-trust'],
    ...(values['no-watch'] ? { watchTrust: false } : {}),
    args: passthrough,
    ...(home === undefined ? {} : { home }),
  };

  try {
    if (command === 'run') {
      const [hat] = positionals;
      if (!hat) throw new Error('hats run needs a hat name.');
      if (values.hat !== undefined) throw new Error('--hat is for hats resume. hats run takes the hat as its first argument.');
      const host = hostFromCli(values.host);
      // Codex has no accounts here: runHat ignores a default and refuses an explicit one.
      const account = values.account !== undefined && host === 'claude-code' ? await chooseAccount({ requested: values.account, hat, env }) : values.account;
      return await runHat({
        ...seams,
        ...common,
        hat,
        host,
        account,
        ...(values['no-account'] ? {} : { defaultAccount: () => chooseAccount({ hat, env }) }),
        repoDir: resolve(values.repo ?? '.'),
        cwd: values.cwd ? resolve(values.cwd) : seams.cwd,
      });
    }

    const real = await resolveRealHomes(env);
    const state = seams.stateDir ?? stateDir(env, real.home);
    const records = await listSessions(state);
    if (values.list) {
      for (const r of records) {
        // An old --isolated record doesn't say which home it ended up in.
        const home = isLegacyIsolated(r) ? (await homeOfSession(records, r, { real, stateDir: state })).home : (r.home ?? 'shared');
        process.stdout.write(`${r.id}  ${r.startedAt}  ${r.hat}${r.account ? ` (${r.account})` : ''}  ${HOST_LABEL[r.host]}  ${r.cwd}${r.hostSessionId && r.hostSessionId !== r.id ? `  (host id ${r.hostSessionId})` : ''}${home === 'shared' ? '  (in your own home)' : ''}\n`);
      }
      return 0;
    }
    const cwd = values.cwd ? resolve(values.cwd) : (seams.cwd ?? process.cwd());
    const record = findSession(records, positionals[0], cwd);
    if (values.host && hostFromCli(values.host) !== record.host) throw new Error(`Session ${record.id} ran on ${HOST_LABEL[record.host]}.`);
    if (record.hostSessionIdSource === 'ambiguous') log(`hats: the ${HOST_LABEL[record.host]} session id for ${record.id} was a best guess; check it's the right conversation.`);
    if (!record.hostSessionId) log(`hats: no ${HOST_LABEL[record.host]} session id was recorded for ${record.id}; resuming the most recent one in ${record.cwd}.`);
    const hat = values.hat ?? record.hat;
    const switched = hat !== record.hat;
    if (switched) {
      const found = await homeOfSession(records, record, { real, stateDir: state });
      if (found.isolated) throw new Error(`Session ${record.id} ran with --isolated, which keeps it to "${record.hat}", so it can't be opened in "${hat}".`);
      log(`hats: this session ran in "${record.hat}"; opening it in "${hat}" sends the conversation so far to that hat's sign-in.`);
    }
    let account = record.account;
    const moves = values['no-account'] ? record.account !== undefined : values.account !== undefined && values.account !== record.account;
    if (moves) {
      if ((await homeOfSession(records, record, { real, stateDir: state })).isolated) throw new Error(isolatedStays(positionals[0] ?? record.id));
      account = values.account !== undefined && record.host === 'claude-code' ? await chooseAccount({ requested: values.account, hat, env }) : values.account;
      log(`hats: this session ran on ${record.account ? `account ${record.account}` : "the hat's own login"}; resuming on ${account ?? "the hat's own login"} sends the whole conversation to that account.`);
    }
    return await runHat({
      ...seams,
      ...common,
      account,
      // A session without an account goes to the sign-in the other hat normally uses.
      ...(switched && !values['no-account'] ? { defaultAccount: () => chooseAccount({ hat, env }) } : {}),
      out: values.out ?? record.outDir,
      hat,
      host: record.host,
      repoDir: resolve(values.repo ?? record.repoDir),
      cwd: record.cwd,
      login: values.login ?? (switched ? undefined : record.login),
      resume: { hostSessionId: record.hostSessionId, from: record },
    });
  } catch (error) {
    if (error instanceof MissingBuildError || error instanceof HistoryAtRiskError) {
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
  launcherMain(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`hats: ${(error as Error).stack ?? String(error)}\n`);
      process.exit(3);
    },
  );
}
