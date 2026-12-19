/**
 * Against a real Codex binary, in temp homes. Skipped unless AGENT_HATS_E2E_CODEX_BIN names one:
 *   AGENT_HATS_E2E_CODEX_BIN=$(which codex) pnpm test src/launcher/codex.e2e.test.ts
 * Uses an API-key login with a fake key (no network): `codex login status` only reads auth.
 * Codex refuses helper binaries under the system temp folder, so the homes go in /var/tmp.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyFixtureRepo, FIXTURE_CATALOG } from '../../test/helpers.ts';
import { prepareLaunch } from './run.ts';

const BIN = process.env.AGENT_HATS_E2E_CODEX_BIN;

describe.skipIf(!BIN)('real Codex login strategies', () => {
  async function setup() {
    const base = await mkdtemp('/var/tmp/hats-codex-e2e-');
    const home = join(base, 'home');
    await mkdir(join(home, '.codex'), { recursive: true });
    const work = join(base, 'work');
    await mkdir(work);
    execFileSync(BIN as string, ['login', '--with-api-key'], {
      input: 'sk-e2e-fake\n',
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, '.codex') },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const repo = await copyFixtureRepo();
    return { home, work: await realpath(work), repo, out: join(base, 'out') };
  }

  function loginStatus(prepared: Awaited<ReturnType<typeof prepareLaunch>>): { code: number; text: string } {
    const run = spawnSync(BIN as string, ['login', 'status'], { env: prepared.env, cwd: prepared.cwd, encoding: 'utf8' });
    return { code: run.status ?? -1, text: `${run.stdout}${run.stderr}` };
  }

  it('link-real: the profile sees the real login', async () => {
    const s = await setup();
    const prepared = await prepareLaunch({
      repoDir: s.repo, out: s.out, catalog: FIXTURE_CATALOG, contributors: [], cwd: s.work,
      env: { HOME: s.home, PATH: process.env.PATH ?? '' }, profile: 'code-reviewer', host: 'codex', login: 'link-real', log: () => {},
    });
    const status = loginStatus(prepared);
    expect(status.code).toBe(0);
    expect(status.text).toMatch(/API key configured/);
  });

  it('per-root: the profile starts signed out', async () => {
    const s = await setup();
    const prepared = await prepareLaunch({
      repoDir: s.repo, out: s.out, catalog: FIXTURE_CATALOG, contributors: [], cwd: s.work,
      env: { HOME: s.home, PATH: process.env.PATH ?? '' }, profile: 'code-reviewer', host: 'codex', log: () => {},
    });
    const status = loginStatus(prepared);
    expect(status.code).toBe(1);
    expect(status.text).toMatch(/Not logged in/);
  });
});
