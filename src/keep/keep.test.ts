import { access, chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { tempDir } from '../../test/helpers.ts';
import { createContentContributor } from '../content/index.ts';
import { build } from '../core/build.ts';
import { ownInstructions } from './keep.ts';
import { readChanges } from './record.ts';
import { applyChange, diffSettings } from './settings-diff.ts';

const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`;
const agent = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} agent\n---\n${body}\n`;
const BAND = [{ model: 'claude-sonnet-5-5', effort: 'medium' }, { model: 'gpt-6.1-sol', effort: 'medium' }];

let repo: string;
let out: string;
const put = async (file: string, content: string) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
};
const inRepo = (path: string) => readFile(join(repo, path), 'utf8');
const inOut = (path: string) => readFile(join(out, path), 'utf8');
const exists = (path: string) => access(path).then(() => true, () => false);
const buildOne = (profile = 'pm', to = out) => build({ repoDir: repo, outDir: to, profile, contributors: [createContentContributor()] });
const editJson = async (path: string, edit: (json: any) => void) => {
  const json = JSON.parse(await inOut(path));
  edit(json);
  await writeFile(join(out, path), JSON.stringify(json));
};
/** Changes a layer, so the next build has other inputs. */
const touchLayer = () => put(join(repo, 'hats/base/instructions.md'), `Base text ${Math.random()}.`);
const entry = async (name: string) => (await readChanges(join(repo, 'profiles/pm'))).find((e) => e.name === name);

beforeEach(async () => {
  repo = await tempDir('hats-keep-');
  out = join(repo, 'out');
  await put(join(repo, 'hats/base/hat.json'), JSON.stringify({ name: 'base', settings: { 'claude-code': { theme: 'dark', permissions: { allow: ['Read'] } }, codex: { tui: { theme: 'x' } } } }));
  await put(join(repo, 'hats/base/instructions.md'), 'Base text.');
  await put(join(repo, 'hats/base/skills/review/SKILL.md'), skill('review', 'base review'));
  await put(join(repo, 'hats/base/skills/review/notes.txt'), 'notes');
  await put(join(repo, 'hats/base/agents/helper.md'), agent('helper', 'base helper'));
  await put(join(repo, 'hats/base/rules/style.md'), 'Base rule.');
  for (const name of ['pm', 'dev']) await put(join(repo, `profiles/${name}/profile.json`), JSON.stringify({ name, hats: ['base'], modelBand: BAND, instructions: `You are ${name}.` }));
  await buildOne();
});

describe('a change made in a session', () => {
  it('lands in the worn profile, survives builds, and reaches no hat and no other profile', async () => {
    await editJson('pm/.claude/settings.json', (s) => {
      s.permissions.allow.push('Bash(ls:*)');
      s.enabledPlugins = { 'x@market': true };
      s.theme = 'light';
    });
    await put(join(out, 'pm/.claude/skills/mine/SKILL.md'), skill('mine', 'my skill'));
    await put(join(out, 'pm/.claude/agents/scout.md'), agent('scout', 'my agent'));
    await put(join(out, 'pm/.claude/commands/go/fast.md'), 'my command');
    await put(join(out, 'pm/.claude/rules/mine.md'), 'my rule');
    await writeFile(join(out, 'pm/.claude/CLAUDE.md'), `${await inOut('pm/.claude/CLAUDE.md')}\nRemember this.\n`);
    await writeFile(join(out, 'pm/.codex/config.toml'), `${await inOut('pm/.codex/config.toml')}\n[mcp_servers.bar]\ncommand = "node"\n\n[mcp_servers.bar.env]\nT = "secret"\n`);
    await put(join(out, 'pm/.codex/rules/default.rules'), 'prefix_rule(pattern=["ls"], decision="allow")\n');
    await put(join(out, 'pm/.codex/skills/cx/SKILL.md'), skill('cx', 'codex-made'));
    const hatBefore = await inRepo('hats/base/hat.json');

    for (let i = 0; i < 3; i++) {
      await touchLayer();
      const result = await buildOne();
      expect(result.failed).toBe(false);
      expect(result.build.findings.filter((f) => f.code === 'your-file-replaced')).toEqual([]);
      if (i > 0) expect(result.kept).toBeUndefined();
      const settings = JSON.parse(await inOut('pm/.claude/settings.json'));
      expect(settings.permissions.allow).toEqual(['Read', 'Bash(ls:*)']);
      expect(settings.enabledPlugins).toEqual({ 'x@market': true });
      expect(settings.theme).toBe('light');
      expect(await inOut('pm/.claude/skills/mine/SKILL.md')).toContain('my skill');
      expect(await inOut('pm/.claude/agents/scout.md')).toContain('my agent');
      expect(await inOut('pm/.claude/commands/go/fast.md')).toBe('my command');
      expect(await inOut('pm/.claude/rules/agent-hats/02-pm/mine.md')).toBe('my rule');
      expect(await exists(join(out, 'pm/.claude/rules/mine.md'))).toBe(false); // Not loaded twice.
      expect((await inOut('pm/.claude/CLAUDE.md')).match(/Remember this\./g)).toHaveLength(1);
      expect((parseToml(await inOut('pm/.codex/config.toml')) as any).mcp_servers.bar).toEqual({ command: 'node', env: { T: 'secret' } });
      expect(await inOut('pm/.codex/rules/default.rules')).toContain('"ls"');
      expect(await inOut('pm/.codex/skills/cx/SKILL.md')).toContain('codex-made');
    }
    expect(await inRepo('hats/base/hat.json')).toBe(hatBefore);
    expect(await exists(join(repo, 'hats/base/skills/mine'))).toBe(false);
    await buildOne('dev');
    expect(await inOut('dev/.claude/settings.json')).not.toContain('x@market');
    expect(await exists(join(out, 'dev/.claude/skills/mine'))).toBe(false);
  });

  it('is recorded with where it landed and the layers it could move to, and keeps secrets out of git and out of messages', async () => {
    await put(join(out, 'pm/.claude/skills/mine/SKILL.md'), skill('mine', 'x'));
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.push('Bash(curl -H "token: hunter2")'));
    const { kept } = await buildOne();
    expect(kept?.join('\n')).toContain('skill mine, permission allow');
    expect(kept?.join('\n')).not.toContain('hunter2');
    expect(await entry('mine')).toMatchObject({ host: 'claude-code', kind: 'skill', action: 'added', kept: true, in: 'skills/mine', layers: ['base'] });
    expect(await entry('allow')).toMatchObject({ kind: 'permission', action: 'added', in: 'settings.claude-code.local.json' });
    expect(await inRepo('profiles/pm/.gitignore')).toContain('/*.local.json\n/*.local.toml\n/*.local.rules\n');
    for (const file of ['settings.claude-code.local.json', 'changes.local.json']) expect((await (await import('node:fs/promises')).stat(join(repo, 'profiles/pm', file))).mode & 0o077).toBe(0);
  });

  it('can be undone the same way, which takes it out of the profile and the record', async () => {
    await put(join(out, 'pm/.claude/skills/mine/SKILL.md'), skill('mine', 'x'));
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.push('Bash'));
    await buildOne();
    await rm(join(out, 'pm/.claude/skills/mine'), { recursive: true });
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.pop());
    await buildOne();
    expect(await exists(join(repo, 'profiles/pm/skills'))).toBe(false);
    expect(await exists(join(repo, 'profiles/pm/settings.claude-code.local.json'))).toBe(false);
    expect(await readChanges(join(repo, 'profiles/pm'))).toEqual([]);
    expect(await inOut('pm/replaced/profile/skills/mine/SKILL.md')).toContain('mine'); // Moved, not deleted.
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).permissions.allow).toEqual(['Read']);
  });

  it("to a hat's skill or subagent gives the profile a version of its own", async () => {
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'my review'));
    await writeFile(join(out, 'pm/.claude/agents/helper.md'), agent('helper', 'my helper'));
    await touchLayer();
    await buildOne();
    expect(await inOut('pm/.claude/skills/review/SKILL.md')).toContain('my review');
    expect(await inOut('pm/.claude/skills/review/notes.txt')).toBe('notes');
    expect(await inOut('pm/.claude/agents/helper.md')).toContain('my helper');
    expect(await inRepo('hats/base/skills/review/SKILL.md')).toContain('base review');
    expect(await entry('review')).toMatchObject({ action: 'changed', replaces: 'base', in: 'skills/review' });
  });

  it('made in two output folders ends up in both', async () => {
    const other = join(repo, 'out2');
    await buildOne('pm', other);
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.push('A'));
    await writeFile(join(other, 'pm/.claude/settings.json'), (await readFile(join(other, 'pm/.claude/settings.json'), 'utf8')).replace('"Read"', '"Read", "B"'));
    await buildOne();
    await buildOne('pm', other);
    await buildOne();
    for (const dir of [out, other]) expect(JSON.parse(await readFile(join(dir, 'pm/.claude/settings.json'), 'utf8')).permissions.allow).toEqual(['Read', 'A', 'B']);
  });
});

describe('what a session cannot change in the profile', () => {
  it('comes back on a rebuild, is said and recorded, and an edited file is copied first', async () => {
    await editJson('pm/.claude/settings.json', (s) => {
      s.permissions.allow = [];
      s.model = 'claude-opus-5-5';
    });
    await rm(join(out, 'pm/.claude/skills/review'), { recursive: true });
    await writeFile(join(out, 'pm/.claude/rules/agent-hats/01-base/style.md'), 'My rule.');
    await writeFile(join(out, 'pm/.claude/CLAUDE.md'), (await inOut('pm/.claude/CLAUDE.md')).replace('Base text.', 'My text.'));
    await touchLayer();
    const { kept } = await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json'))).toMatchObject({ model: 'claude-sonnet-5-5', permissions: { allow: ['Read'] } });
    expect(await inOut('pm/.claude/skills/review/SKILL.md')).toContain('base review');
    expect(await inOut('pm/replaced/.claude/rules/agent-hats/01-base/style.md')).toBe('My rule.');
    expect(await inOut('pm/replaced/.claude/CLAUDE.md')).toContain('My text.');
    const said = kept!.join('\n');
    for (const name of ['permission allow removed', 'setting model', 'skill review removed', 'rule style', 'CLAUDE.md']) expect(said).toContain(name);
    expect(await entry('review')).toMatchObject({ action: 'removed', kept: false });
    expect((await buildOne()).kept).toBeUndefined(); // Said once.
  });

  it("is never deleted from the profile when a person wrote it there", async () => {
    await put(join(repo, 'profiles/pm/skills/own/SKILL.md'), skill('own', 'by hand'));
    await buildOne();
    await rm(join(out, 'pm/.claude/skills/own'), { recursive: true });
    await buildOne();
    expect(await inRepo('profiles/pm/skills/own/SKILL.md')).toContain('by hand');
  });

  it("does not run an edited hook of a hat's beside the original", async () => {
    await put(join(repo, 'hats/base/settings.claude-code.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a', timeout: 5 }] }] } }));
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => (s.hooks.Stop[0].hooks[0].timeout = 9));
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).hooks.Stop).toHaveLength(1);
    expect(await inOut('pm/replaced/.claude/settings.json')).toContain('"timeout":9');
  });
});

describe('safety', () => {
  it("leaves what would stop the build, or is a link, where it is", async () => {
    const elsewhere = await tempDir('elsewhere-');
    await put(join(elsewhere, 'SKILL.md'), skill('linked', 'x'));
    await symlink(elsewhere, join(out, 'pm/.claude/skills/linked'));
    await put(join(out, 'pm/.claude/rules/broken.md'), '---\npaths:\n  - *.unclosed\n---\nx');
    await put(join(out, 'pm/.claude/agents/note.md'), 'just a note');
    const result = await buildOne();
    expect(result.failed).toBe(false);
    expect(await inOut('pm/.claude/rules/broken.md')).toContain('unclosed');
    expect(await inOut('pm/.claude/agents/note.md')).toBe('just a note');
    expect(await inOut('pm/.claude/skills/linked/SKILL.md')).toContain('linked');
    expect(await exists(join(repo, 'profiles/pm/rules'))).toBe(false);
  });

  it('takes nothing from a root that is gone or from a build cut short, and copies broken settings', async () => {
    await rm(join(out, 'pm/.claude'), { recursive: true });
    expect((await buildOne()).kept).toBeUndefined();
    await writeFile(join(out, 'pm/.claude/settings.json'), '{"half":');
    await rm(join(out, 'pm/as-built.json'));
    await buildOne();
    expect(await inOut('pm/replaced/.claude/settings.json')).toBe('{"half":');
    expect(await exists(join(repo, 'profiles/pm/changes.local.json'))).toBe(false);
  });

  it("copies the edit aside when the profile can't take it", async () => {
    await writeFile(join(repo, 'profiles/pm/skills'), 'a file, not a folder');
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'my review'));
    const { kept } = await buildOne();
    expect(kept?.join('\n')).toContain('not kept');
    expect(await inOut('pm/replaced/.claude/skills/review/SKILL.md')).toContain('my review');
  });

  it.skipIf(process.getuid?.() === 0)('copies the edit aside when the profile folder is read-only', async () => {
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'my review'));
    await chmod(join(repo, 'profiles/pm'), 0o555);
    await buildOne();
    await chmod(join(repo, 'profiles/pm'), 0o755);
    expect(await inOut('pm/replaced/.claude/skills/review/SKILL.md')).toContain('my review');
  });
});

describe('pieces', () => {
  it('ownInstructions tells added text and own edits from edits to inherited text', () => {
    expect(ownInstructions('A\n\nB\n', 'A\n\nB\nnew\n', '')).toBe('new');
    expect(ownInstructions('A\n\nmine\n', 'A\n\nmine, edited\n', 'mine')).toBe('mine, edited');
    expect(ownInstructions('A\n\nmine\n', 'A\n', 'mine')).toBeUndefined();
    expect(ownInstructions('A\nB\n', 'A\nnew\nB\n', '')).toBe('new');
    expect(ownInstructions('A\nB\n', 'A\n', '')).toBeUndefined();
    expect(ownInstructions('A\nB\n', 'X\nB\nC\n', '')).toBeUndefined();
  });

  it('applying a diff twice is the same as once', () => {
    const before = { a: 1, list: ['x'], deep: { k: true, gone: 1 } };
    const after = { a: 2, list: ['x', 'y'], deep: { k: false }, more: { n: [1] } };
    const target = { deep: { gone: 1 } };
    const changes = diffSettings(before, after);
    for (let i = 0; i < 2; i++) for (const change of changes) applyChange(target, change);
    expect(target).toEqual({ a: 2, list: ['y'], deep: { k: false }, more: { n: [1] } });
  });
});
