import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { build } from '../src/core/build.ts';
import { listProfiles } from '../src/core/load.ts';
import { FIXTURE_REPO, GOLDEN_DIR, readTree, tempDir, testCatalog } from './helpers.ts';

const UPDATE = process.env.UPDATE_GOLDEN === '1';
const profiles = await listProfiles(FIXTURE_REPO);

describe('golden builds of the fixture repo', () => {
  it('has the expected fixture profiles', () => {
    expect(profiles).toEqual(['broken', 'code-reviewer', 'empty-band', 'pm', 'security-reviewer']);
  });

  for (const profile of profiles) {
    it(`builds ${profile} exactly as the golden files`, async () => {
      const out = await tempDir();
      const result = await build({ repoDir: FIXTURE_REPO, outDir: out, profile, catalog: await testCatalog() });
      const tree = await readTree(join(out, profile));
      delete tree['as-built.json']; // Holds the repo's path.
      const goldenDir = join(GOLDEN_DIR, profile);
      if (UPDATE) {
        await rm(goldenDir, { recursive: true, force: true });
        for (const [path, content] of Object.entries(tree)) {
          const file = join(goldenDir, ...path.split('/'));
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, content);
        }
      }
      expect(tree).toEqual(await readTree(goldenDir));
      expect(result.failed).toBe(['broken', 'empty-band'].includes(profile));
    });
  }

  it('is deterministic: two builds give the same bytes', async () => {
    const catalog = await testCatalog();
    const [a, b] = [await tempDir(), await tempDir()];
    await build({ repoDir: FIXTURE_REPO, outDir: a, profile: 'pm', catalog });
    await build({ repoDir: FIXTURE_REPO, outDir: b, profile: 'pm', catalog });
    expect(await readTree(join(a, 'pm'))).toEqual(await readTree(join(b, 'pm')));
  });
});
