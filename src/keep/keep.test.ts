import { access, chmod, cp, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { tempDir } from '../../test/helpers.ts';
import { createContentContributor } from '../content/index.ts';
import { CLAUDE_MCP_FILE } from '../content/paths.ts';
import { defaultContributors } from '../contributors.ts';
import { build } from '../core/build.ts';
import { syncHatMcpServers } from '../sync/hat-mcp.ts';
import { keepAllCopies } from './copies.ts';
import { keepChanges, looksReset, ownInstructions } from './keep.ts';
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
const buildOne = (hat = 'pm', to = out) => build({ repoDir: repo, outDir: to, hat, contributors: [createContentContributor()] });
const editJson = async (path: string, edit: (json: any) => void) => {
  const json = JSON.parse(await inOut(path));
  edit(json);
  await writeFile(join(out, path), JSON.stringify(json));
};
/** Changes a layer, so the next build has other inputs. */
const touchLayer = () => put(join(repo, 'layers/base/AGENTS.md'), `Base text ${Math.random()}.`);
const entry = async (name: string) => (await readChanges(join(repo, 'layers/pm'))).find((e) => e.name === name);

beforeEach(async () => {
  repo = await tempDir('hats-keep-');
  out = join(repo, 'out');
  await put(join(repo, 'layers/base/layer.json'), JSON.stringify({ name: 'base', settings: { 'claude-code': { env: { TONE: 'dark' }, permissions: { allow: ['Read'] } }, codex: { shell_environment_policy: { set: { TONE: 'x' } } } } }));
  await put(join(repo, 'layers/base/AGENTS.md'), 'Base text.');
  await put(join(repo, 'layers/base/skills/review/SKILL.md'), skill('review', 'base review'));
  await put(join(repo, 'layers/base/skills/review/notes.txt'), 'notes');
  await put(join(repo, 'layers/base/agents/helper.md'), agent('helper', 'base helper'));
  await put(join(repo, 'layers/base/rules/style.md'), 'Base rule.');
  for (const name of ['pm', 'dev']) await put(join(repo, `layers/${name}/layer.json`), JSON.stringify({ name, hat: true, layers: ['base'], modelBand: BAND }));
  for (const name of ['pm', 'dev']) await put(join(repo, `layers/${name}/AGENTS.md.tmpl`), `{{ include base/AGENTS.md }}\n\nYou are ${name}.`);
  await buildOne();
});

describe('a change made in a session', () => {
  it('lands in the worn hat, survives builds, and reaches no layer and no other hat', async () => {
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
    const layerBefore = await inRepo('layers/base/layer.json');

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
      expect((await inOut('pm/.claude/AGENTS.md')).match(/Remember this\./g)).toHaveLength(1);
      expect((parseToml(await inOut('pm/.codex/config.toml')) as any).mcp_servers.bar).toEqual({ command: 'node', env: { T: 'secret' } });
      expect(await inOut('pm/.codex/rules/default.rules')).toContain('"ls"');
      expect(await inOut('pm/.codex/skills/cx/SKILL.md')).toContain('codex-made');
    }
    expect(await inRepo('layers/base/layer.json')).toBe(layerBefore);
    expect(await exists(join(repo, 'layers/base/skills/mine'))).toBe(false);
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
    expect(await inRepo('layers/pm/.gitignore')).toContain('/*.local.json\n/*.local.toml\n/*.local.rules\n');
    for (const file of ['settings.claude-code.local.json', 'changes.local.json']) expect((await stat(join(repo, 'layers/pm', file))).mode & 0o077).toBe(0);
  });

  it('can be undone the same way, which takes it out of the hat and the record', async () => {
    await put(join(out, 'pm/.claude/skills/mine/SKILL.md'), skill('mine', 'x'));
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.push('Bash'));
    await buildOne();
    await rm(join(out, 'pm/.claude/skills/mine'), { recursive: true });
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.pop());
    await buildOne();
    expect(await exists(join(repo, 'layers/pm/skills'))).toBe(false);
    expect(await exists(join(repo, 'layers/pm/settings.claude-code.local.json'))).toBe(false);
    expect(await readChanges(join(repo, 'layers/pm'))).toEqual([]);
    expect(await inOut('pm/replaced/hat/skills/mine/SKILL.md')).toContain('mine'); // Moved, not deleted.
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).permissions.allow).toEqual(['Read']);
  });

  it("to a layer's skill or subagent gives the hat a version of its own", async () => {
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'my review'));
    await writeFile(join(out, 'pm/.claude/agents/helper.md'), agent('helper', 'my helper'));
    await touchLayer();
    await buildOne();
    expect(await inOut('pm/.claude/skills/review/SKILL.md')).toContain('my review');
    expect(await inOut('pm/.claude/skills/review/notes.txt')).toBe('notes');
    expect(await inOut('pm/.claude/agents/helper.md')).toContain('my helper');
    expect(await inRepo('layers/base/skills/review/SKILL.md')).toContain('base review');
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

describe('a model or effort picked in a session', () => {
  const claude = async () => JSON.parse(await inOut('pm/.claude/settings.json'));
  const pick = async (edit: (s: any) => void) => {
    await editJson('pm/.claude/settings.json', edit);
    await touchLayer();
    return buildOne();
  };

  /** Changes the hat, so the next build has other inputs. */
  const accept = async (modelBand: unknown) => {
    await put(join(repo, 'layers/pm/layer.json'), JSON.stringify({ name: 'pm', hat: true, layers: ['base'], modelBand }));
    return buildOne();
  };
  const WIDE = [{ model: 'claude-sonnet-5-5', effort: 'medium' }, { model: 'claude-sonnet-5-5', effort: 'high' }, { model: 'claude-opus-5-5', effort: 'max' }, { model: 'gpt-6.1-sol', effort: 'medium' }, { model: 'gpt-6.2-sol' }];
  const codes = (result: Awaited<ReturnType<typeof buildOne>>) => result.build.findings.map((f) => f.code);

  it('stays picked when the hat accepts it', async () => {
    await accept(WIDE);
    let result = await pick((s) => (s.modelSettings['claude-sonnet-5-5'].effortLevel = 'high'));
    expect((await claude()).modelSettings).toEqual({ 'claude-sonnet-5-5': { effortLevel: 'high' } });
    expect(codes(result)).toContain('model-picked-in-session');
    result = await pick((s) => (s.model = 'opus'));
    expect(await claude()).toMatchObject({ model: 'claude-opus-5-5' }); // Of the family, the one the hat accepts.
    expect(result.build.hosts['claude-code']).toMatchObject({ model: { model: 'claude-opus-5-5', effort: 'max' } });
    expect((await buildOne()).kept).toBeUndefined();
  });

  it("isn't saved when the hat doesn't accept it, and that is said once", async () => {
    const result = await pick((s) => Object.assign(s, { model: 'haiku', theme: 'light', modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'low' }, 'claude-haiku-5-5': { effortLevel: 'low' } } }));
    expect(result.kept!.join('\n')).toMatch(/not kept.*setting model.*setting modelSettings\.claude-sonnet-5-5\.effortLevel.*the hat's model band doesn't accept it/);
    expect(await claude()).toMatchObject({ model: 'claude-sonnet-5-5', theme: 'light', modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'medium' } } });
    expect(await inRepo('layers/pm/settings.claude-code.local.json')).not.toMatch(/haiku|low/);
    expect((await buildOne()).kept).toBeUndefined();
    // Claude's "Default" could be any model.
    await pick((s) => delete s.model);
    expect((await claude()).model).toBe('claude-sonnet-5-5');
  });

  it('is passed over, and said, once the hat no longer accepts it', async () => {
    await accept(WIDE);
    await pick((s) => Object.assign(s, { model: 'claude-opus-5-5' }));
    const result = await accept(BAND);
    expect((await claude()).model).toBe('claude-sonnet-5-5');
    expect(codes(result)).toContain('picked-model-not-accepted');
  });

  it("goes with what a layer accepts when the hat doesn't say, and with anything when none does", async () => {
    await accept(undefined);
    expect(await claude()).not.toHaveProperty('model');
    await pick((s) => Object.assign(s, { model: 'haiku', modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' } } }));
    expect(await claude()).toMatchObject({ model: 'haiku', modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' } } });
    await put(join(repo, 'layers/base/settings.claude-code.json'), '{"model":"opus"}');
    await pick((s) => {
      delete s.model;
      s.modelSettings['claude-haiku-5-5'] = {};
    });
    await buildOne();
    expect(await claude()).not.toHaveProperty('model');
    expect(await claude()).not.toHaveProperty('modelSettings');
    await put(join(repo, 'layers/base/layer.json'), JSON.stringify({ name: 'base', modelBand: BAND }));
    await buildOne();
    expect((await claude()).model).toBe('claude-sonnet-5-5');
  });

  it('keeps both of what Codex picked, also when only one changed', async () => {
    await accept(WIDE);
    const config = join(out, 'pm/.codex/config.toml');
    await writeFile(config, (await inOut('pm/.codex/config.toml')).replace('gpt-6.1-sol', 'gpt-6.2-sol'));
    await buildOne();
    await accept([{ model: 'gpt-6.1-sol', effort: 'high' }, { model: 'gpt-6.2-sol' }]);
    expect(parseToml(await inOut('pm/.codex/config.toml'))).toMatchObject({ model: 'gpt-6.2-sol', model_reasoning_effort: 'medium' });
    await writeFile(config, (await inOut('pm/.codex/config.toml')).replace('gpt-6.2-sol', 'gpt-6-luna').replace('"medium"', '"low"'));
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toContain('setting model, setting model_reasoning_effort');
    expect(parseToml(await inOut('pm/.codex/config.toml'))).toMatchObject({ model: 'gpt-6.2-sol', model_reasoning_effort: 'medium' });
  });
});

it("keeps a new rules file beside a layer's of the same path", async () => {
  await put(join(out, 'pm/.claude/rules/style.md'), 'My style.');
  await buildOne();
  expect(await inRepo('layers/pm/rules/style-2.md')).toBe('My style.');
  expect(await inOut('pm/.claude/rules/agent-hats/01-base/style.md')).toBe('Base rule.');
  expect(await inOut('pm/.claude/rules/agent-hats/02-pm/style-2.md')).toBe('My style.');
});

it('keeps an edit of a skill that a nearer layer has too but another omits, and names the real folder in an error', async () => {
  await put(join(repo, 'layers/side/layer.json'), JSON.stringify({ name: 'side' }));
  await put(join(repo, 'layers/side/skills/review/SKILL.md'), skill('review', 'side review'));
  await put(join(repo, 'layers/side/rules/style.md'), 'Side rule.');
  await put(join(repo, 'layers/mid/layer.json'), JSON.stringify({ name: 'mid', layers: ['side'], omit: { skills: ['review'] } }));
  await put(join(repo, 'layers/pm/layer.json'), JSON.stringify({ name: 'pm', hat: true, layers: ['base', 'mid'], modelBand: BAND }));
  await buildOne();
  const built = join(out, 'pm/.claude/skills/review/SKILL.md');
  await writeFile(built, (await readFile(built, 'utf8')).replace('base review', 'my review'));
  await buildOne();
  expect(await inRepo('layers/pm/skills/review/SKILL.md')).toContain('my review');

  await writeFile(built, (await readFile(built, 'utf8')).replace('my review', 'mine again'));
  await put(join(repo, 'layers/pm/omit.local.json'), '{');
  await expect(buildOne()).rejects.toThrow(join(repo, 'layers/pm/omit.local.json'));
});

it("never writes over what a person put in the hat since the build", async () => {
  await put(join(repo, 'layers/pm/skills/review/SKILL.md'), skill('review', 'by hand'));
  await put(join(repo, 'layers/pm/agents/helper.md'), agent('helper', 'by hand'));
  for (const path of ['pm/.claude/skills/review/SKILL.md', 'pm/.claude/agents/helper.md']) await writeFile(join(out, path), (await inOut(path)).replace(/base (review|helper)/, 'from session'));
  await buildOne();
  for (const path of ['skills/review/SKILL.md', 'agents/helper.md']) {
    expect(await inRepo(`layers/pm/${path}`)).toContain('by hand');
    expect(await inOut(`pm/replaced/.claude/${path}`)).toContain('from session');
  }
});

it("keeps text added to CLAUDE.md beside a hat's instructions template, and takes no edit of another compiled file", async () => {
  await put(join(repo, 'layers/pm/CLAUDE.md.tmpl'), 'Mine.\n{{ include base/AGENTS.md }}\n');
  await put(join(repo, 'layers/pm/agents/scout.md.tmpl'), agent('scout', '{{ include base/AGENTS.md }}'));
  await buildOne();
  await writeFile(join(out, 'pm/.claude/CLAUDE.md'), `${await inOut('pm/.claude/CLAUDE.md')}\nAdded {{ include x }}.\n`);
  await writeFile(join(out, 'pm/.claude/agents/scout.md'), agent('scout', 'edited'));
  for (let i = 0; i < 2; i++) {
    await buildOne();
    expect(await inRepo('layers/pm/CLAUDE.md.tmpl')).toBe('Mine.\n{{ include base/AGENTS.md }}\n');
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Added {{ include x }}.\n');
    expect((await inOut('pm/.claude/CLAUDE.md')).trimEnd()).toMatch(/^@AGENTS\.md\n[^]*Mine\.\nBase text\.$/);
    expect((await inOut('pm/.claude/AGENTS.md')).trimEnd()).toMatch(/Added \{\{ include x \}\}\.$/);
  }
  expect(await inOut('pm/.claude/agents/scout.md')).toContain('Base text.');
  expect(await inOut('pm/replaced/.claude/agents/scout.md')).toContain('edited');
});

describe('text added to CLAUDE.md and AGENTS.md', () => {
  const add = async (path: string, more: string) => writeFile(join(out, path), `${(await inOut(path)).trimEnd()}\n\n${more}\n`);

  it('goes in one file for both hosts, and can be edited and taken out again', async () => {
    await rm(join(repo, 'layers/pm/AGENTS.md.tmpl'));
    await buildOne();
    await add('pm/.claude/CLAUDE.md', 'From Claude.');
    await add('pm/.codex/AGENTS.md', 'From Codex.');
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('From Codex.\n\nFrom Claude.\n');
    for (const path of ['pm/.claude/AGENTS.md', 'pm/.codex/AGENTS.md']) expect(await inOut(path)).toMatch(/Base text\.[^]*From Codex\.\n\nFrom Claude\.\n$/);
    await writeFile(join(out, 'pm/.codex/AGENTS.md'), (await inOut('pm/.codex/AGENTS.md')).replace('From Claude.', 'Better.'));
    await buildOne();
    expect(await inOut('pm/.claude/AGENTS.md')).toMatch(/From Codex\.\n\nBetter\.\n$/);
    await writeFile(join(out, 'pm/.claude/AGENTS.md'), (await inOut('pm/.claude/AGENTS.md')).replace('From Codex.\n\nBetter.\n', ''));
    await buildOne();
    expect(await exists(join(repo, 'layers/pm/AGENTS.added.md'))).toBe(false);
    expect(await inOut('pm/.codex/AGENTS.md')).not.toContain('From Codex.');
  });

  it("keeps what is added to either of Claude's files, and to both at once", async () => {
    await add('pm/.claude/AGENTS.md', 'In AGENTS.');
    await add('pm/.claude/CLAUDE.md', 'In CLAUDE.');
    await add('pm/.codex/AGENTS.md', 'In Codex.');
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('In AGENTS.\n\nIn Codex.\n\nIn CLAUDE.\n');
    expect(await inOut('pm/.claude/CLAUDE.md')).toBe('@AGENTS.md\n');
    for (const host of ['.claude', '.codex']) expect(await inOut(`pm/${host}/AGENTS.md`)).toMatch(/In AGENTS\.\n\nIn Codex\.\n\nIn CLAUDE\.\n$/);
    expect((await buildOne()).kept).toBeUndefined();
  });

  it('takes the same change in both hosts once, beside one to CLAUDE.md', async () => {
    await put(join(repo, 'layers/pm/AGENTS.added.md'), 'Use npm\n');
    await buildOne();
    for (const path of ['pm/.claude/AGENTS.md', 'pm/.codex/AGENTS.md']) await writeFile(join(out, path), (await inOut(path)).replace('Use npm', 'Use pnpm'));
    await add('pm/.claude/CLAUDE.md', 'Only here.');
    expect((await buildOne()).kept!.join('\n')).not.toContain('not kept');
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Use pnpm\n\nOnly here.\n');
    for (const path of ['pm/.claude/AGENTS.md', 'pm/.codex/AGENTS.md']) await add(path, 'Same.');
    await add('pm/.claude/CLAUDE.md', 'Other.');
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Use pnpm\n\nOnly here.\n\nSame.\n\nOther.\n');
    await add('pm/.claude/CLAUDE.md', 'Twice.');
    await add('pm/.codex/AGENTS.md', 'Twice.');
    await add('pm/.claude/AGENTS.md', 'Once.');
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toMatch(/Other\.\n\nOnce\.\n\nTwice\.\n$/);
  });

  it('leaves the root and what a session changed there alone while a layer below has an old file name', async () => {
    await put(join(repo, 'layers/base/skills/k/SKILL.md'), agent('k', 'x'));
    await buildOne();
    await rm(join(out, 'pm/.claude/skills/k'), { recursive: true });
    await add('pm/.claude/AGENTS.md', 'Pending.');
    await writeFile(join(out, 'pm/.claude/history.jsonl'), 'mine');
    const text = await inRepo('layers/base/AGENTS.md');
    await rm(join(repo, 'layers/base/AGENTS.md'));
    await put(join(repo, 'layers/base/instructions.md'), text);
    await expect(buildOne()).rejects.toThrow('layers/base/instructions.md to AGENTS.md');
    expect(await inOut('pm/.claude/history.jsonl')).toBe('mine');
    expect(await inOut('pm/.claude/AGENTS.md')).toContain('Pending.');
    await rm(join(repo, 'layers/base/instructions.md'));
    await put(join(repo, 'layers/base/AGENTS.md'), text);
    await buildOne();
    expect(await inOut('pm/.claude/history.jsonl')).toBe('mine');
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Pending.\n');
    expect(await exists(join(out, 'pm/.claude/skills/k'))).toBe(false);
  });

  it('keeps one edit when the same text was edited in two ways, and says so of the other', async () => {
    await put(join(repo, 'layers/pm/AGENTS.added.md'), 'Use npm\n');
    await buildOne();
    await writeFile(join(out, 'pm/.claude/AGENTS.md'), (await inOut('pm/.claude/AGENTS.md')).replace('Use npm', 'Use pnpm'));
    await writeFile(join(out, 'pm/.codex/AGENTS.md'), (await inOut('pm/.codex/AGENTS.md')).replace('Use npm', 'Use yarn'));
    await add('pm/.claude/CLAUDE.md', 'Also this.');
    const { kept } = await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Use pnpm\n\nAlso this.\n');
    expect(kept!.join('\n')).toMatch(/not kept.*AGENTS\.md.*edited in another file/);
    expect(await inOut('pm/replaced/.codex/AGENTS.md')).toContain('Use yarn');
  });

  it("doesn't keep the removal of the line that loads AGENTS.md", async () => {
    await writeFile(join(out, 'pm/.claude/CLAUDE.md'), 'Instead.\n');
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toMatch(/not kept.*CLAUDE\.md/);
    expect(await inOut('pm/.claude/CLAUDE.md')).toBe('@AGENTS.md\n');
    expect(await inOut('pm/replaced/.claude/CLAUDE.md')).toBe('Instead.\n');
  });

  it("edits the hat's own CLAUDE.md around its own import line, and its AGENTS.codex.md", async () => {
    await put(join(repo, 'layers/pm/CLAUDE.md'), '@AGENTS.md\n\nOwn line.\n');
    await put(join(repo, 'layers/pm/AGENTS.codex.md'), 'Codex line.\n');
    await buildOne();
    await writeFile(join(out, 'pm/.claude/CLAUDE.md'), (await inOut('pm/.claude/CLAUDE.md')).replace('Own line.', () => 'Own $& line.'));
    await writeFile(join(out, 'pm/.codex/AGENTS.md'), (await inOut('pm/.codex/AGENTS.md')).replace('Codex line.', 'Better Codex line.'));
    await buildOne();
    expect(await inRepo('layers/pm/CLAUDE.md')).toBe('@AGENTS.md\n\nOwn $& line.\n');
    expect(await inRepo('layers/pm/AGENTS.codex.md')).toBe('Better Codex line.\n');
    await put(join(repo, 'layers/pm/CLAUDE.md'), '@AGENTS.md\n\nAGENTS\n');
    await buildOne();
    await writeFile(join(out, 'pm/.claude/CLAUDE.md'), (await inOut('pm/.claude/CLAUDE.md')).replace(/AGENTS\n$/, 'Agents rule\n'));
    await buildOne();
    expect(await inRepo('layers/pm/CLAUDE.md')).toBe('@AGENTS.md\n\nAgents rule\n');
    await put(join(repo, 'layers/pm/CLAUDE.md'), 'AGENTS\n\n@AGENTS.md\n');
    await buildOne();
    await writeFile(join(out, 'pm/.claude/CLAUDE.md'), (await inOut('pm/.claude/CLAUDE.md')).replace(/AGENTS\n$/, 'Agents rule\n'));
    await buildOne();
    expect(await inRepo('layers/pm/CLAUDE.md')).toBe('Agents rule\n\n@AGENTS.md\n');
    expect(await exists(join(repo, 'layers/pm/AGENTS.added.md'))).toBe(false);
  });

  it('adds up what both hosts added or edited, without garbling it', async () => {
    await put(join(repo, 'layers/pm/AGENTS.added.md'), 'Use npm\n');
    await buildOne();
    await add('pm/.claude/CLAUDE.md', 'X para.\n\nShared.');
    await writeFile(join(out, 'pm/.codex/AGENTS.md'), (await inOut('pm/.codex/AGENTS.md')).replace('Use npm', 'Use npm or pnpm'));
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Use npm or pnpm\n\nX para.\n\nShared.\n');
    await add('pm/.claude/CLAUDE.md', 'Both.');
    await add('pm/.codex/AGENTS.md', 'Both.\n\nMore.');
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Use npm or pnpm\n\nX para.\n\nShared.\n\nBoth.\n\nMore.\n');
    await add('pm/.claude/CLAUDE.md', '## Lint\n\nRun it.');
    await add('pm/.codex/AGENTS.md', '## Build\n\nRun it.\n\n## Last\n\nShared.');
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toContain('## Build\n\nRun it.\n\n## Last\n\nShared.\n\n## Lint\n\nRun it.\n');
  });

  it("leaves the hat's own file to edits of its text", async () => {
    await put(join(repo, 'layers/pm/CLAUDE.md'), 'Own line.\n');
    await buildOne();
    await add('pm/.claude/CLAUDE.md', 'Added.');
    await buildOne();
    expect(await inRepo('layers/pm/CLAUDE.md')).toBe('Own line.\n');
    await writeFile(join(out, 'pm/.claude/CLAUDE.md'), (await inOut('pm/.claude/CLAUDE.md')).replace('Own line.', 'Own line, edited.'));
    await buildOne();
    expect(await inRepo('layers/pm/CLAUDE.md')).toBe('Own line, edited.\n');
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Added.\n');
    for (const more of [' And more', ' Again']) {
      await writeFile(join(out, 'pm/.claude/CLAUDE.md'), (await inOut('pm/.claude/CLAUDE.md')).replace(/(Own line, .*)/, `$1${more}`));
      await buildOne();
      if (more === ' And more') await rm(join(repo, 'layers/pm/AGENTS.added.md'));
      await buildOne();
    }
    expect(await inRepo('layers/pm/CLAUDE.md')).toBe('Own line, edited. And more Again\n');
    expect(await exists(join(repo, 'layers/pm/AGENTS.added.md'))).toBe(false);
  });
});

describe('an edit inside CLAUDE.md or AGENTS.md', () => {
  const CLAUDE = 'pm/.claude/CLAUDE.md';
  const AGENTS = 'pm/.claude/AGENTS.md';
  const CODEX = 'pm/.codex/AGENTS.md';
  const edit = async (path: string, from: string | RegExp, to: string) => {
    const now = await inOut(path);
    expect(now).toMatch(from);
    await writeFile(join(out, path), now.replace(from, () => to));
  };
  /** Builds twice, and once more with another input, so what was kept is what the sources say. */
  const keep = async () => {
    const { kept = [] } = await buildOne();
    await put(join(repo, 'layers/base/rules/style.md'), `Rule ${Math.random()}.`);
    expect((await buildOne()).kept).toBeUndefined();
    return kept.join('\n');
  };
  const files = async () => (await readdir(join(repo, 'layers/pm'))).filter((name) => /^(AGENTS|CLAUDE)/.test(name)).sort();
  const LONG = '# Base\n\nUse npm.\n\n## Tests\n\nRun them.\nAlways.\n';
  beforeEach(async () => {
    await put(join(repo, 'layers/base/AGENTS.md'), LONG);
    await put(join(repo, 'layers/base/AGENTS.added.md'), 'Base added.');
    await put(join(repo, 'layers/base/CLAUDE.md'), '@AGENTS.md\n\nBase for Claude.');
    await put(join(repo, 'layers/more/layer.json'), JSON.stringify({ name: 'more' }));
    await put(join(repo, 'layers/more/AGENTS.md'), 'More text.');
    await put(join(repo, 'layers/more/AGENTS.codex.md'), 'Codex only.');
    await put(join(repo, 'layers/more/CLAUDE.md'), 'More for Claude.');
    await put(join(repo, 'layers/pm/layer.json'), JSON.stringify({ name: 'pm', hat: true, layers: ['base', 'more'] }));
    await rm(join(repo, 'layers/pm/AGENTS.md.tmpl'));
  });

  it("of a layer's text gives the hat its own version, and includes the rest", async () => {
    await buildOne();
    await edit(AGENTS, 'Use npm.', 'Use pnpm, not {{ include x }}.');
    expect(await keep()).toMatch(/^kept in hat "pm": AGENTS\.md/);
    expect(await files()).toEqual(['AGENTS.md.tmpl']);
    expect(await inRepo('layers/pm/AGENTS.md.tmpl')).toBe(`${LONG.replace('Use npm.', 'Use pnpm, not \\{{ include x }}.').trim()}\n\n{{ include base/AGENTS.added.md }}\n\n{{ include more/AGENTS.md }}\n`);
    for (const path of [AGENTS, CODEX]) {
      expect(await inOut(path)).toContain('Use pnpm, not {{ include x }}.');
      expect(await inOut(path)).not.toContain('Use npm.');
      for (const once of ['More text.', 'Base added.']) expect((await inOut(path)).split(once)).toHaveLength(2);
    }
    expect(await inOut(CODEX)).toContain('Codex only.');
    expect(await inOut(CLAUDE)).toContain('Base for Claude.');
    expect(await inRepo('layers/base/AGENTS.md')).toBe(LONG);
    expect(await entry('AGENTS.md')).toMatchObject({ kept: true, in: 'AGENTS.md.tmpl' });
    expect(await entry('AGENTS.md')).not.toHaveProperty('only');

    // The next one is in the hat's own template. What it includes still follows its layer.
    await put(join(repo, 'layers/more/AGENTS.md'), 'More text, newer.');
    await buildOne();
    await edit(CODEX, 'Always.', 'Never.');
    await keep();
    expect(await inRepo('layers/pm/AGENTS.md.tmpl')).toMatch(/Never\.\n\n\{\{ include base\/AGENTS\.added\.md \}\}\n\n\{\{ include more\/AGENTS\.md \}\}\n$/);
    expect(await inOut(AGENTS)).toMatch(/Never\.\n\nBase added\.\n\nMore text, newer\./);
    expect(await readdir(join(out, 'pm/replaced/hat'))).toContain('AGENTS.md.tmpl');
  });

  it('of text one host has stays with that host', async () => {
    await put(join(repo, 'layers/pm/CLAUDE.md'), '@AGENTS.md\n');
    await buildOne();
    await edit(CODEX, 'Codex only.', 'Only here.');
    await edit(CLAUDE, 'Base for Claude.', 'For Claude.');
    await keep();
    expect(await files()).toEqual(['AGENTS.codex.md.tmpl', 'CLAUDE.md.tmpl']);
    expect(await inRepo('layers/pm/AGENTS.codex.md.tmpl')).toBe('Only here.\n');
    expect(await inRepo('layers/pm/CLAUDE.md.tmpl')).toBe('@AGENTS.md\n\nFor Claude.\n\n{{ include more/CLAUDE.md }}\n');
    expect(await inOut(CLAUDE)).toMatch(/^@AGENTS\.md\n[^]*For Claude\.\n\nMore for Claude\.\n$/);
    expect(await entry('AGENTS.md')).toMatchObject({ only: 'codex' });
    expect(await entry('CLAUDE.md')).toMatchObject({ only: 'claude-code' });
  });

  it("of the hat's own file or template goes there, and an edited include is written out", async () => {
    await put(join(repo, 'layers/pm/AGENTS.md.tmpl'), '\nMine \\{{ include y }}.\n\n{{ include more/AGENTS.md }}\n\nBetween.\n\n{{ include base/AGENTS.md#Tests }}\n\nEnd.\n');
    await put(join(repo, 'layers/pm/CLAUDE.md'), '  Indented.\n\n@AGENTS.md\n\nFor Claude.\n\nLast.  \n\n@./AGENTS.md\n');
    await buildOne();
    await edit(AGENTS, 'Between.', 'In between.');
    await edit(AGENTS, 'Run them.', 'Run some.');
    await writeFile(join(out, AGENTS), `${await inOut(AGENTS)}\nAdded too.\n`);
    await edit(CLAUDE, 'For Claude.', 'For Claude Code.');
    expect(await keep()).not.toContain('not kept');
    expect(await inRepo('layers/pm/AGENTS.md.tmpl')).toBe('\nMine \\{{ include y }}.\n\n{{ include more/AGENTS.md }}\n\nIn between.\n\n## Tests\n\nRun some.\nAlways.\n\nEnd.\n');
    expect(await inRepo('layers/pm/CLAUDE.md')).toBe('  Indented.\n\n@AGENTS.md\n\nFor Claude Code.\n\nLast.  \n\n@./AGENTS.md\n');
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Added too.\n');
    expect(await inOut(CODEX)).toMatch(/Run some\.[^]*Added too\./);
  });

  it("changes what sessions added to the hat along with a layer's text", async () => {
    await put(join(repo, 'layers/pm/AGENTS.added.md'), 'One.\nTwo.\n');
    await buildOne();
    await edit(AGENTS, 'Use npm.', 'Use pnpm.');
    await edit(AGENTS, 'One.', 'Changed.');
    expect(await keep()).not.toContain('not kept');
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('Changed.\nTwo.\n');
    expect(await inOut(CODEX)).toMatch(/Use pnpm\.[^]*Changed\.\nTwo\./);
  });

  it('leaves the text of other layers whole, also what an include would leave out', async () => {
    await put(join(repo, 'layers/more/AGENTS.md'), '---\nNever push. {{ include x }}\n\n---\n\nMore text.\n');
    await buildOne();
    await edit(AGENTS, 'Use npm.', 'Use pnpm.');
    await keep();
    expect(await inRepo('layers/pm/AGENTS.md.tmpl')).toMatch(/added\.md \}\}\n\n---\nNever push\. \\\{\{ include x \}\}\n\n---\n\nMore text\.\n$/);
    for (const path of [AGENTS, CODEX]) expect(await inOut(path)).toContain('---\nNever push. {{ include x }}\n\n---\n\nMore text.');
  });

  it("isn't kept when it empties the hat's own file and the layers' text would come back", async () => {
    const own = { 'AGENTS.md': 'Mine.\n', 'CLAUDE.md': 'Mine for Claude.\n', 'AGENTS.codex.md': 'Mine for Codex.\n' };
    for (const [file, content] of Object.entries(own)) await put(join(repo, 'layers/pm', file), content);
    for (const [path, line] of [[AGENTS, 'Mine.'], [CLAUDE, 'Mine for Claude.'], [CODEX, 'Mine for Codex.']] as const) {
      await buildOne();
      await edit(path, line, '');
      const said = await keep();
      expect(said).toMatch(/^not kept.*get its layers' back/);
      expect(said).toContain(`delete ${join(repo, 'layers/pm', path === CODEX ? 'AGENTS.codex.md' : path === CLAUDE ? 'CLAUDE.md' : 'AGENTS.md')}`);
    }
    for (const [file, content] of Object.entries(own)) expect(await inRepo(`layers/pm/${file}`)).toBe(content);
    await put(join(repo, 'layers/pm/layer.json'), JSON.stringify({ name: 'pm', hat: true, layers: ['base', 'more'], omit: { instructions: ['base', 'more'] } }));
    await buildOne();
    await edit(CLAUDE, 'Mine for Claude.', '');
    await keep();
    expect((await inRepo('layers/pm/CLAUDE.md').catch(() => '')).trim()).toBe('');
  });

  it('says nothing of one that only changes empty lines', async () => {
    await buildOne();
    await edit(AGENTS, 'Use npm.\n', 'Use npm.\n\n');
    expect(await keep()).toBe('');
    expect(await files()).toEqual([]);
  });

  it('keeps a CLAUDE.md that copies AGENTS.md a copy', async () => {
    for (const file of ['AGENTS.md', 'CLAUDE.md']) await put(join(repo, `layers/pm/${file}`), 'First.\n\nSame.\n');
    await buildOne();
    await edit(AGENTS, 'First.', 'Better.');
    await keep();
    for (const file of ['AGENTS.md', 'CLAUDE.md']) expect(await inRepo(`layers/pm/${file}`)).toBe('Better.\n\nSame.\n');
    expect(await inOut(CLAUDE)).not.toContain('Same.');
  });

  it('made in both hosts is kept once, and of two different ones the first', async () => {
    await buildOne();
    for (const path of [AGENTS, CODEX]) await edit(path, 'Use npm.', 'Use pnpm.');
    expect(await keep()).not.toContain('not kept');
    await edit(AGENTS, 'Use pnpm.', 'Use yarn.');
    await edit(CODEX, 'Use pnpm.', 'Use bun.');
    expect(await keep()).toMatch(/not kept.*AGENTS\.md: the same text was edited in another file/);
    expect(await inOut(CODEX)).toContain('Use yarn.');
    expect(await inOut('pm/replaced/.codex/AGENTS.md')).toContain('Use bun.');
  });

  it("isn't kept when there is no place for it, and is said and copied first", async () => {
    for (const [path, from, to] of [
      [AGENTS, '## Layer: base', '## Mine'],
      [CLAUDE, '@AGENTS.md', 'Nothing.'],
      [CODEX, /Rule 0[.\d]*|Base rule\./, 'My rule.'],
      [AGENTS, /# Base[^]*More text\./, ''],
    ] as const) {
      await buildOne();
      await edit(path, from, to);
      expect(await keep()).toMatch(/^not kept/);
      expect(await files()).toEqual([]);
    }
    await edit(AGENTS, 'Use npm.', 'Use pnpm.');
    await put(join(repo, 'layers/base/AGENTS.md'), 'Changed since.');
    expect((await buildOne()).kept!.join()).toMatch(/not kept.*changed since this build/);
    const copies = (await readdir(join(out, 'pm/replaced/.claude'))).filter((name) => name.startsWith('AGENTS'));
    expect((await Promise.all(copies.map((name) => inOut(`pm/replaced/.claude/${name}`)))).join()).toContain('Use pnpm.');
  });

  it('keeps the first CLAUDE.md of a hat that had no instructions', async () => {
    await put(join(repo, 'layers/pm/layer.json'), JSON.stringify({ name: 'pm', hat: true }));
    await buildOne();
    expect(await exists(join(out, CLAUDE))).toBe(false);
    await writeFile(join(out, CLAUDE), '# Mine\n\nAll new.\n');
    await buildOne();
    expect(await inRepo('layers/pm/AGENTS.added.md')).toBe('# Mine\n\nAll new.\n');
    expect(await inOut(CODEX)).toContain('All new.');
    expect(await inOut(CLAUDE)).toBe('@AGENTS.md\n');
  });
});

it('keeps a new skill as it was made, a file named like a template too, and takes an edit of it', async () => {
  const asset = 'pm/.claude/skills/mk/ticket.md.tmpl';
  await put(join(out, 'pm/.claude/skills/mk/SKILL.md'), skill('mk', 'Copy ticket.md.tmpl'));
  await put(join(out, asset), 'A {{ include base/AGENTS.md }}\n');
  await buildOne();
  expect(await inOut(asset)).toBe('A {{ include base/AGENTS.md }}\n');
  expect(await inOut('pm/.codex/skills/mk/ticket.md.tmpl')).toBe('A {{ include base/AGENTS.md }}\n');
  await writeFile(join(out, asset), 'B {{ include base/AGENTS.md }}\n');
  await touchLayer();
  await buildOne();
  expect(await inOut(asset)).toBe('B {{ include base/AGENTS.md }}\n');
  expect(await inRepo('layers/pm/skills/mk/ticket.md.tmpl.tmpl')).toBe('B \\{{ include base/AGENTS.md }}\n');
});

const editToml = async (from: string | RegExp, to: string) => writeFile(join(out, 'pm/.codex/config.toml'), (await inOut('pm/.codex/config.toml')).replace(from, to));

describe('something a session removed', () => {
  const claude = async () => JSON.parse(await inOut('pm/.claude/settings.json'));
  const omitted = async () => JSON.parse(await inRepo('layers/pm/omit.local.json'));

  it("can be the hat's part of a setting whose rest was in a layer, which the new build leaves out", async () => {
    await put(join(repo, 'layers/pm/settings.claude-code.json'), '{"statusLine":{"command":"z"},"language":"fr"}');
    await buildOne();
    // As an older build left it, when the rest still came from the layer.
    const record = join(out, 'pm/as-built.json');
    const old = { type: 'command', command: 'z' };
    const text = { ...(await claude()), statusLine: old };
    const built = JSON.parse(await readFile(record, 'utf8'));
    built.text['.claude/settings.json'] = JSON.stringify(text);
    await writeFile(record, JSON.stringify(built));
    const { kept } = await buildOne(); // settings.json has no status line, so a session removed it.
    expect((kept ?? []).join('\n')).not.toContain('not kept');
    expect(JSON.parse(await inRepo('layers/pm/settings.claude-code.json'))).toEqual({ language: 'fr' });
    expect(await claude()).not.toHaveProperty('statusLine');
  });

  it('from a layer stays out of this hat on every host, and out of no other', async () => {
    await editJson('pm/.claude/settings.json', (s) => {
      s.permissions.allow = [];
      delete s.env.TONE;
    });
    for (const path of ['skills/review', 'agents/helper.md', 'rules/agent-hats/01-base/style.md']) await rm(join(out, 'pm/.claude', path), { recursive: true });
    await writeFile(join(out, 'pm/.codex/config.toml'), (await inOut('pm/.codex/config.toml')).replace(/\[shell_environment_policy\.set\]\nTONE = "x"/, ''));
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toMatch(/^kept in hat "pm".*skill review removed/);
    expect(kept!.join('\n')).not.toContain('not kept');
    expect(await omitted()).toEqual({
      skills: ['review'],
      agents: ['helper'],
      rules: ['style.md'],
      permissions: { 'claude-code': { allow: ['Read'] } },
      settings: { 'claude-code': [['env', 'TONE']], codex: [['shell_environment_policy', 'set', 'TONE']] },
    });
    expect((await stat(join(repo, 'layers/pm/omit.local.json'))).mode & 0o077).toBe(0);
    await touchLayer();
    const again = await buildOne();
    expect(again.kept).toBeUndefined();
    expect(again.build.findings.filter((f) => f.code.startsWith('omit'))).toEqual([]);
    expect(await claude()).not.toHaveProperty('env');
    expect(JSON.stringify(await claude())).not.toContain('Read');
    for (const path of ['.claude/skills/review', '.codex/skills/review', '.claude/agents/helper.md', '.codex/agents/helper.toml', '.claude/rules/agent-hats']) expect(await exists(join(out, 'pm', path)), path).toBe(false);
    expect(await inOut('pm/.codex/AGENTS.md')).not.toContain('Base rule.');
    expect(await entry('review')).toMatchObject({ action: 'removed', kept: true, in: 'omit.local.json' });
    await buildOne('dev');
    expect(await inOut('dev/.claude/skills/review/SKILL.md')).toContain('base review');
  });

  it("and that only the hat had leaves the hat's own files, which are copied first, and no omit", async () => {
    await put(join(repo, 'layers/pm/skills/own/SKILL.md'), skill('own', 'by hand'));
    await put(join(repo, 'layers/pm/common/c.txt'), 'shared');
    await symlink('../../common', join(repo, 'layers/pm/skills/own/lib'));
    await put(join(repo, 'layers/pm/skills/own/node_modules/x.js'), 'x');
    await put(join(repo, 'layers/pm/settings.claude-code.json'), '{\n    "env": { "A": "1", "B": "2" },\n    "permissions": { "deny": ["Bash(rm:*)"] }\n}\n');
    await put(join(repo, 'layers/pm/permissions.claude-code.json'), '{"deny": ["WebFetch"]}');
    await buildOne();
    for (const root of ['.claude', '.codex']) await rm(join(out, 'pm', root, 'skills/own'), { recursive: true });
    await editJson('pm/.claude/settings.json', (s) => {
      s.cleanupPeriodDays = 36500; // The launcher's, so the file wasn't reset.
      delete s.env.A;
      delete s.permissions.deny;
    });
    await buildOne();
    expect(await exists(join(repo, 'layers/pm/skills/own'))).toBe(false);
    expect(await inOut('pm/replaced/hat/skills/own/SKILL.md')).toContain('by hand');
    expect(await inRepo('layers/pm/common/c.txt')).toBe('shared');
    expect(await inRepo('layers/pm/settings.claude-code.json')).toBe('{\n    "env": {\n        "B": "2"\n    }\n}\n');
    expect(await inOut('pm/replaced/hat/settings.claude-code.json')).toContain('"A": "1"');
    expect(await exists(join(repo, 'layers/pm/omit.local.json'))).toBe(false);
    expect(await claude()).toMatchObject({ env: { B: '2' }, permissions: { allow: ['Read'] } });
    expect((await claude()).permissions).not.toHaveProperty('deny');
  });

  it("but that the hat's definition or the build brings is said once and comes back", async () => {
    await put(join(repo, 'layers/pm/layer.json'), JSON.stringify({ name: 'pm', hat: true, layers: ['base'], modelBand: BAND, permissions: { 'claude-code': { deny: ['WebFetch'] } } }));
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => {
      s.cleanupPeriodDays = 36500;
      s.permissions = {};
      s.language = 'fr';
    });
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toMatch(/not kept.*permission deny removed: the hat's own files bring it/);
    expect(await claude()).toMatchObject({ permissions: { deny: ['WebFetch'] }, language: 'fr' });
    expect(await omitted()).toEqual({ permissions: { 'claude-code': { allow: ['Read'] } } }); // Nothing for the hat's own.
    expect((await claude()).permissions).not.toHaveProperty('allow'); // The rest is kept.
    expect((await buildOne()).kept).toBeUndefined();
  });

  it('and added back is there again', async () => {
    const without = async (edit: (s: any) => void) => {
      await editJson('pm/.claude/settings.json', (s) => edit(Object.assign(s, { cleanupPeriodDays: 36500 })));
      await buildOne();
    };
    await without((s) => delete s.permissions);
    await without((s) => (s.permissions = { allow: ['Read'] }));
    expect((await claude()).permissions.allow).toEqual(['Read']);
    await without((s) => delete s.permissions);
    expect(await claude()).not.toHaveProperty('permissions');
  });

  it('leaves the same thing of another kind, and what the layer adds later', async () => {
    await put(join(repo, 'layers/base/settings.claude-code.json'), '{"permissions":{"deny":["Bash","Edit"]},"deniedMcpServers":[{"serverName":"a"}]}');
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => {
      s.permissions.deny = ['Edit'];
      s.deniedMcpServers = [];
    });
    await buildOne();
    expect(await claude()).toMatchObject({ permissions: { deny: ['Edit'] }, deniedMcpServers: [] });
    await put(join(repo, 'layers/base/settings.claude-code.json'), '{"permissions":{"deny":["Bash","Edit","Write"]},"deniedMcpServers":[{"serverName":"a"},{"serverName":"b"}]}');
    await buildOne();
    expect(await claude()).toMatchObject({ permissions: { deny: ['Edit', 'Write'] }, deniedMcpServers: [{ serverName: 'b' }] });
  });

  it("as an MCP server with claude mcp remove stays removed, also from the hat's .mcp.json", async () => {
    await put(join(repo, 'layers/base/.mcp.json'), '{"mcpServers":{"a":{"command":"a"},"b":{"command":"b"}}}');
    await put(join(repo, 'layers/pm/.mcp.json'), '{"mcpServers":{"c":{"command":"c"},"d":{"command":"d"},"e":{"command":"e"}}}');
    await buildOne();
    const launch = () => syncHatMcpServers({ serversFile: join(out, 'pm/.claude', CLAUDE_MCP_FILE), hatFile: join(out, 'pm/.claude/.claude.json') });
    await launch();
    const first = await inOut('pm/.claude/.claude.json');
    await editJson('pm/.claude/.claude.json', (s) => (s.mcpServers = { b: s.mcpServers.b }));
    await editToml(/\[mcp_servers\.e\]\n.*\n/, '');
    const { kept } = await buildOne();
    expect(kept).toHaveLength(1);
    for (const name of 'acde') expect(kept![0]).toContain(`mcp-server ${name} removed`);
    await launch();
    expect(JSON.parse(await inOut('pm/.claude/.claude.json')).mcpServers).toEqual({ b: { command: 'b' } });
    expect(await omitted()).toEqual({ mcpServers: ['a'] });
    expect(await inRepo('layers/pm/.mcp.json')).toContain('"mcpServers": {}');
    expect(Object.keys((parseToml(await inOut('pm/.codex/config.toml')) as any).mcp_servers)).toEqual(['b']);
    expect((await buildOne()).kept).toBeUndefined();
    // A file that was reset, which has no table of servers, says nothing about them.
    await put(join(out, 'pm/.claude/.claude.json'), '{"numStartups":1}');
    expect((await buildOne()).kept).toBeUndefined();
    // Nor does one that was reset and had a server added, or an older one put back.
    await put(join(out, 'pm/.claude/.claude.json'), '{"mcpServers":{"new":{"command":"n"}}}');
    expect((await buildOne()).kept).toEqual([expect.stringMatching(/^kept in hat "pm": mcp-server new \(/)]);
    await launch();
    await put(join(repo, 'layers/base/.mcp.json'), '{"mcpServers":{"b":{"command":"b"},"later":{"command":"l"}}}');
    await buildOne();
    await launch();
    await put(join(out, 'pm/.claude/.claude.json'), first);
    await buildOne();
    expect(await omitted()).toEqual({ mcpServers: ['a'] });
  });
});

describe('what a session added in Claude reaches Codex too', () => {
  const shared = async () => JSON.parse(await inRepo('layers/pm/settings.local.json'));
  const config = async () => parseToml(await inOut('pm/.codex/config.toml')) as any;
  const launch = () => syncHatMcpServers({ serversFile: join(out, 'pm/.claude', CLAUDE_MCP_FILE), hatFile: join(out, 'pm/.claude/.claude.json') });
  const servers = (edit: (s: any) => void) => editJson('pm/.claude/.claude.json', (s) => edit((s.mcpServers ??= {})));

  it('an MCP server, also when it is changed and taken out again', async () => {
    await put(join(repo, 'layers/base/.mcp.json'), '{"mcpServers":{"b":{"command":"b"}}}');
    await buildOne();
    await launch();
    await servers((s) => {
      s.gh = { type: 'stdio', command: 'gh', args: [], env: { T: 'secret' } };
      s.dir = { command: '${CLAUDE_PROJECT_DIR}/x' };
      s.bad = { command: 'x', args: 'no' };
    });
    const { kept } = await buildOne();
    expect(kept).toEqual([expect.stringMatching(/^kept in hat "pm": mcp-server gh \(/)]);
    expect(await shared()).toEqual({ mcpServers: { gh: { type: 'stdio', command: 'gh', args: [], env: { T: 'secret' } } } });
    for (const file of [join(repo, 'layers/pm/settings.local.json'), join(out, 'pm/.claude', CLAUDE_MCP_FILE)]) expect((await stat(file)).mode & 0o077, file).toBe(0);
    expect(await inRepo('layers/pm/.gitignore')).toContain('/*.local.json');
    expect((await config()).mcp_servers.gh).toMatchObject({ command: 'gh', env: { T: 'secret' } });
    expect(await entry('gh')).not.toHaveProperty('only');
    for (const name of ['dir', 'bad']) expect(await entry(name)).toMatchObject({ in: 'host', only: 'claude-code', kept: true });
    expect(await launch()).toEqual([]);
    expect((await buildOne()).kept).toBeUndefined();

    await servers((s) => {
      s.gh.command = 'gh2';
      s.b = { command: 'mine' };
    });
    await buildOne();
    expect(await launch()).toEqual([]);
    expect((await config()).mcp_servers).toMatchObject({ gh: { command: 'gh2' }, b: { command: 'mine' } });
    await servers((s) => {
      delete s.gh;
      delete s.b;
    });
    await buildOne();
    await launch();
    expect(Object.keys(JSON.parse(await inOut('pm/.claude/.claude.json')).mcpServers)).toEqual(['dir', 'bad']);
    expect(await config()).not.toHaveProperty('mcp_servers');
    expect(await exists(join(repo, 'layers/pm/settings.local.json'))).toBe(false);
    expect(JSON.parse(await inRepo('layers/pm/omit.local.json'))).toEqual({ mcpServers: ['b'] });
  });

  it('and one changed to what Codex cannot have is still taken out of both', async () => {
    await put(join(repo, 'layers/base/.mcp.json'), '{"mcpServers":{"b":{"command":"b"}}}');
    const launchHere = async () => syncHatMcpServers({ serversFile: join(out, 'pm/.claude', CLAUDE_MCP_FILE), hatFile: join(out, 'pm/.claude/.claude.json'), own: JSON.parse(await inOut('pm/as-built.json')).ownServers });
    await buildOne();
    await launchHere();
    await servers((s) => (s.k = { command: 'k' }));
    await buildOne();
    await launchHere();
    const sse = { type: 'sse', url: 'https://x.test/sse' };
    await servers((s) => Object.assign(s, { k: sse, b: sse }));
    expect((await buildOne()).kept).toEqual([expect.stringMatching(/mcp-server b, mcp-server k: Codex can't have it|mcp-server k, mcp-server b: Codex can't have it/)]);
    for (let i = 0; i < 2; i++) {
      expect(await launchHere()).toEqual([]);
      expect(JSON.parse(await inOut('pm/.claude/.claude.json')).mcpServers).toEqual({ k: sse, b: sse });
      await touchLayer();
      expect((await buildOne()).kept).toBeUndefined();
    }
    await servers((s) => {
      delete s.k;
      delete s.b;
    });
    await buildOne();
    await launchHere();
    expect(JSON.parse(await inOut('pm/.claude/.claude.json')).mcpServers).toEqual({});
    expect(await config()).not.toHaveProperty('mcp_servers');
  });

  it('but not in place of a server of the same name from another account, or one Codex cannot have', async () => {
    await put(join(repo, 'layers/base/.mcp.json'), '{"mcpServers":{"b":{"command":"b"}}}');
    await buildOne();
    await launch();
    await servers((s) => (s.gh = { command: 'gh', env: { T: 'one' } }));
    await buildOne();
    // Another account's root: its .claude.json has its own server of that name, which never came from the hat.
    const other = join(out, '.accounts/work');
    const buildOther = () => buildOne('pm', other);
    const file = join(other, 'pm/.claude/.claude.json');
    const launchOther = async () => syncHatMcpServers({ serversFile: join(other, 'pm/.claude', CLAUDE_MCP_FILE), hatFile: file, own: JSON.parse(await readFile(join(other, 'pm/as-built.json'), 'utf8')).ownServers });
    await buildOther();
    const mine = { gh: { command: 'gh', env: { T: 'two' } }, b: { command: 'mine' }, old: { type: 'sse', url: 'https://x.test/sse' } };
    await put(file, JSON.stringify({ mcpServers: mine }));
    const { kept } = await buildOther();
    expect(kept).toEqual([expect.stringMatching(/^only in this \.claude\.json: mcp-server gh, mcp-server b: the hat already has another/)]);
    expect(kept!.join()).not.toContain('two');
    for (let i = 0; i < 2; i++) {
      expect(await launchOther()).toEqual([]);
      expect(JSON.parse(await readFile(file, 'utf8')).mcpServers).toEqual(mine);
      await touchLayer();
      expect((await buildOther()).kept).toBeUndefined();
    }
    expect(await shared()).toEqual({ mcpServers: { gh: { command: 'gh', env: { T: 'one' } } } });
    expect(await entry('old')).toMatchObject({ in: 'host', only: 'claude-code' });
    // Taken out there, the hat's comes instead, and stays everywhere else.
    await put(file, '{"mcpServers":{}}');
    expect((await buildOther()).kept).toEqual([expect.stringMatching(/mcp-server gh removed, mcp-server b removed: the hat's own/)]);
    await launchOther();
    expect(JSON.parse(await readFile(file, 'utf8')).mcpServers).toEqual({ gh: { command: 'gh', env: { T: 'one' } }, b: { command: 'b' } });
    expect(await exists(join(repo, 'layers/pm/omit.local.json'))).toBe(false);
  });

  it('a hook beside the hat\'s own hooks/claude.yaml', async () => {
    await put(join(repo, 'layers/pm/hooks/claude.yaml'), 'hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: yaml\n');
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => s.hooks.Stop.push({ hooks: [{ type: 'command', command: 'new' }] }));
    await buildOne();
    await touchLayer();
    expect((await buildOne()).kept).toBeUndefined();
    for (const hooks of [JSON.parse(await inOut('pm/.claude/settings.json')).hooks, (await config()).hooks]) expect(hooks.Stop.map((g: any) => g.hooks[0].command)).toEqual(['yaml', 'new']);
  });

  it('a hook, unless it is only for Claude', async () => {
    const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });
    await put(join(repo, 'layers/base/settings.claude-code.json'), JSON.stringify({ hooks: { Stop: [hook('claude-only')] } }));
    await put(join(repo, 'layers/base/hooks/hooks.json'), JSON.stringify({ hooks: { Stop: [hook('both')] } }));
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => s.hooks.Stop.push(hook('new'), hook('$CLAUDE_PROJECT_DIR/x')));
    await editJson('pm/.claude/settings.json', (s) => (s.hooks.PreToolUse = [{ hooks: [{ type: 'command', command: 'block', if: 'Bash(rm:*)' }] }]));
    await buildOne();
    expect((await config()).hooks).not.toHaveProperty('PreToolUse');
    expect(await inOut('pm/.claude/settings.json')).toContain('block');
    const commands = async () => [JSON.parse(await inOut('pm/.claude/settings.json')).hooks.Stop, (await config()).hooks?.Stop ?? []].map((list) => list.map((g: any) => g.hooks[0].command).sort());
    expect(await commands()).toEqual([['$CLAUDE_PROJECT_DIR/x', 'both', 'claude-only', 'new'], ['both', 'new']]);
    await editJson('pm/.claude/settings.json', (s) => {
      s.hooks.Stop = s.hooks.Stop.filter((g: any) => !['both', 'new'].includes(g.hooks[0].command));
    });
    await buildOne();
    expect(await commands()).toEqual([['$CLAUDE_PROJECT_DIR/x', 'claude-only'], []]);
    await editJson('pm/.claude/settings.json', (s) => (s.hooks.Stop.find((g: any) => g.hooks[0].command === 'claude-only').hooks[0].command = 'edited'));
    await buildOne();
    expect(await commands()).toEqual([['$CLAUDE_PROJECT_DIR/x', 'edited'], []]);
  });

  it('and what stays in Codex is recorded as such', async () => {
    await writeFile(join(out, 'pm/.codex/config.toml'), `${await inOut('pm/.codex/config.toml')}\n[mcp_servers.bar]\ncommand = "node"\n`);
    await put(join(out, 'pm/.codex/agents/mine.toml'), 'name = "mine"\n');
    await buildOne();
    await buildOne();
    expect(await entry('bar')).toMatchObject({ host: 'codex', only: 'codex', kept: true });
    expect(await entry('mine')).toMatchObject({ host: 'codex', kind: 'subagent', only: 'codex', in: 'host' });
    expect(await exists(join(out, 'pm/.codex/agents/mine.toml'))).toBe(true);
  });
});

describe('copies of one hat', () => {
  it('leaves a hook that may need a file of its copy for that copy', async () => {
    const other = join(out, '.accounts/work');
    await buildOne('pm', other);
    const hook = (command: string) => ({ Stop: [{ hooks: [{ type: 'command', command }] }] });
    await editJson('pm/.claude/settings.json', (s) => (s.hooks = hook('"$CLAUDE_CONFIG_DIR/skills/z/g.sh"')));
    await put(join(out, 'pm/.claude/skills/z/SKILL.md'), skill('z', 'x'));
    expect((await buildOne('pm', other)).kept).toBeUndefined();
    expect((await buildOne()).kept!.join()).toMatch(/skill z.*hook|hook.*skill z/);
    await buildOne('pm', other);
    // Also when one takes the place of another. The rest goes in by its time: what comes after it is newer.
    await editJson('pm/.claude/settings.json', (s) => Object.assign(s, { hooks: hook('"$CLAUDE_CONFIG_DIR/skills/z/new.sh"'), env: { TONE: 'older' } }));
    await utimes(join(out, 'pm/.claude/settings.json'), new Date(), new Date(Date.now() + 5_000));
    await editJson('.accounts/work/pm/.claude/settings.json', (s) => (s.env.TONE = 'newer'));
    await utimes(join(other, 'pm/.claude/settings.json'), new Date(), new Date(Date.now() + 10_000));
    await buildOne('pm', other);
    const now = async (to: string) => JSON.parse(await readFile(join(to, 'pm/.claude/settings.json'), 'utf8'));
    expect(JSON.stringify((await now(other)).hooks)).toContain('g.sh');
    for (const to of [out, other]) {
      await buildOne('pm', to);
      expect((await now(to)).env.TONE).toBe('newer');
      expect(JSON.stringify((await now(to)).hooks)).toMatch(/new\.sh/);
      expect(JSON.stringify((await now(to)).hooks)).not.toContain('g.sh');
    }
  });

  it.each(['claude-code', 'codex'] as const)('keeps what the layers set when such a hook was saved in a reset file of %s', async (host) => {
    const hook = (command: string) => ({ Stop: [{ hooks: [{ type: 'command', command }] }] });
    await put(join(repo, 'layers/base/hooks/hooks.json'), JSON.stringify({ hooks: hook('guard') }));
    await put(join(repo, 'layers/base/settings.claude-code.json'), '{"env":{"A":"1"},"permissions":{"deny":["WebFetch"]}}');
    const other = join(out, '.accounts/work');
    await buildOne();
    await buildOne('pm', other);
    const file = host === 'codex' ? 'pm/.codex/config.toml' : 'pm/.claude/settings.json';
    await writeFile(join(out, file), host === 'codex' ? '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "$CODEX_HOME/skills/z/g.sh"\n' : JSON.stringify({ hooks: hook('$CLAUDE_CONFIG_DIR/skills/z/g.sh') }));
    expect((await buildOne('pm', other)).kept).toBeUndefined();
    expect((await buildOne()).kept!.join()).toContain('looks like it was reset');
    for (const to of [out, other]) {
      await buildOne('pm', to);
      const now = await readFile(join(to, file), 'utf8');
      for (const part of ['guard', 'g.sh', ...(host === 'codex' ? ['TONE'] : ['WebFetch', '"A"'])]) expect(now).toContain(part);
    }
    expect(await exists(join(repo, 'layers/pm/omit.local.json'))).toBe(false);
  });

  it('lets a reset file of one host hold back nothing of the other', async () => {
    const other = join(out, '.accounts/work');
    await buildOne('pm', other);
    await writeFile(join(out, 'pm/.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '$CLAUDE_CONFIG_DIR/g.sh' }] }] } }));
    await writeFile(join(out, 'pm/.codex/config.toml'), (await inOut('pm/.codex/config.toml')).replace('"x"', '"older"'));
    expect((await buildOne('pm', other)).kept!.join()).toContain('TONE');
  });

  it('leaves servers to the copy they were changed in, since no file says when that was', async () => {
    const other = join(out, '.accounts/work');
    await buildOne('pm', other);
    const server = (command: string) => JSON.stringify({ mcpServers: { x: { command } } });
    await put(join(other, 'pm/.claude/.claude.json'), server('newer'));
    await put(join(out, 'pm/.claude/.claude.json'), server('older'));
    await buildOne();
    expect(await inRepo('layers/pm/settings.local.json')).toContain('older');
    expect(await readFile(join(other, 'pm/as-built.json'), 'utf8')).not.toContain('ownServers');
  });

  it('orders each host by its own file, and says where a change was made', async () => {
    const other = join(out, '.accounts/work');
    await buildOne('pm', other);
    const at = (file: string, seconds: number) => utimes(file, new Date(), new Date(Date.now() + seconds * 1000));
    await editJson('pm/.claude/settings.json', (s) => (s.env.TONE = 'older'));
    await at(join(out, 'pm/.claude/settings.json'), 5);
    await writeFile(join(out, 'pm/.codex/config.toml'), `${await inOut('pm/.codex/config.toml')}\n[projects."/x"]\ntrust_level = "trusted"\n`);
    await at(join(out, 'pm/.codex/config.toml'), 20);
    await editJson('.accounts/work/pm/.claude/settings.json', (s) => (s.env.TONE = 'newer'));
    await at(join(other, 'pm/.claude/settings.json'), 10);
    expect((await buildOne('pm', other)).kept!.join('\n')).toContain(`(changed in ${join(out, 'pm')})`);
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).env.TONE).toBe('newer');
  });

  it.each(['pm', '.accounts/work/pm'])('compares the one that was changed first before %s', async (ended) => {
    await put(join(repo, 'layers/base/settings.claude-code.json'), '{"env":{"A":"1"},"permissions":{"deny":["Bash(rm:*)","WebFetch"]}}');
    const older = ended === 'pm' ? '.accounts/work/pm' : 'pm';
    await buildOne();
    await buildOne('pm', join(out, '.accounts/work'));
    await editJson(`${older}/.claude/settings.json`, (s) => {
      delete s.env.A;
      s.permissions.deny = ['WebFetch'];
    });
    await utimes(join(out, older, '.claude/settings.json'), new Date(), new Date(Date.now() + 5_000));
    await editJson(`${ended}/.claude/settings.json`, (s) => (s.env.A = 'newer'));
    await utimes(join(out, ended, '.claude/settings.json'), new Date(), new Date(Date.now() + 10_000));
    await keepAllCopies({ repoDir: repo, hat: 'pm', hatOutDir: join(out, ended) });
    for (const to of [join(out, '.accounts/work'), out]) {
      await buildOne('pm', to);
      expect(JSON.parse(await readFile(join(to, 'pm/.claude/settings.json'), 'utf8'))).toMatchObject({ env: { A: 'newer' }, permissions: { deny: ['WebFetch'] } });
    }
  });
});

describe('what looks removed but only went missing', () => {
  it("comes back once the hat's own file can be read again", async () => {
    await put(join(repo, 'layers/base/settings.claude-code.json'), '{"permissions":{"deny":["WebFetch"]}}');
    await buildOne();
    const local = join(repo, 'layers/pm/settings.claude-code.local.json');
    await put(local, '{ broken');
    await writeFile(join(out, 'pm/.claude/settings.json'), '{}');
    await keepAllCopies({ repoDir: repo, hat: 'pm', hatOutDir: join(out, 'pm') });
    expect(await looksReset(join(out, 'pm'), 'claude-code')).toBe(true); // So nothing starts on it, and it is built again.
    expect(await looksReset(join(out, 'pm'), 'codex')).toBe(false);
    await rm(local);
    await buildOne();
    expect(await looksReset(join(out, 'pm'), 'claude-code')).toBe(false);
    expect(await inOut('pm/.claude/settings.json')).toContain('WebFetch');
  });

  it('comes back when a file was reset and then saved again, deny rules first of all', async () => {
    const DENY = ['Bash(rm:*)', 'WebFetch'];
    await put(join(repo, 'layers/base/settings.claude-code.json'), JSON.stringify({ env: { A: '1' }, permissions: { deny: DENY } }));
    const save = async (next: object, options: object = {}) => {
      await buildOne();
      const settings = JSON.parse(await inOut('pm/.claude/settings.json'));
      await writeFile(join(out, 'pm/.claude/settings.json'), JSON.stringify(typeof next === 'function' ? next(settings) : next));
      const { lines } = await keepChanges({ repoDir: repo, hat: 'pm', hatOutDir: join(out, 'pm'), ...options });
      await touchLayer();
      await buildOne();
      return lines.join('\n');
    };
    const now = async () => JSON.parse(await inOut('pm/.claude/settings.json'));
    const LOOKS = 'looks like it was reset';
    // Without the launcher's period there is no telling, so what protects stays unless it shows that it was taken out.
    expect(await save({ permissions: { allow: ['Bash(ls)'] } })).toContain(LOOKS);
    expect(await now()).toMatchObject({ env: { A: '1' }, permissions: { allow: expect.arrayContaining(['Bash(ls)']), deny: DENY } });
    expect(await save({ model: (await now()).model, language: 'fr' })).toContain(LOOKS);
    expect(await save((s: any) => ({ ...s, permissions: { allow: s.permissions.allow } }))).toContain(LOOKS);
    // One that was there is missing now: a reset for sure, even with a list that looks edited.
    expect(await save({ permissions: { deny: ['WebFetch'] } }, { periodWritten: true })).toContain(LOOKS);
    expect((await now()).permissions.deny).toEqual(DENY);
    expect(await exists(join(repo, 'layers/pm/omit.local.json'))).toBe(false);
    // And these are removals.
    expect(await save((s: any) => ({ ...s, permissions: { ...s.permissions, deny: ['WebFetch'] } }))).not.toContain(LOOKS);
    expect((await now()).permissions.deny).toEqual(['WebFetch']);
    expect(await save((s: any) => ({ ...s, cleanupPeriodDays: 36500, permissions: { allow: s.permissions.allow } }), { periodWritten: true })).not.toContain(LOOKS);
    expect((await now()).permissions).not.toHaveProperty('deny');
  });

  it('but not when everything was edited in one launched session', async () => {
    const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });
    await put(join(repo, 'layers/base/settings.claude-code.json'), JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] }, hooks: { Stop: [hook('a1'), hook('b1')] } }));
    await buildOne();
    const settings = join(out, 'pm/.claude/settings.json');
    await writeFile(settings, JSON.stringify({ cleanupPeriodDays: 36500, permissions: { deny: ['Bash(rm -rf:*)'] }, hooks: { Stop: [hook('a2'), hook('b2')] } }));
    expect((await buildOne()).kept!.join()).not.toContain('reset');
    const now = JSON.parse(await readFile(settings, 'utf8'));
    expect(now.permissions).toEqual({ deny: ['Bash(rm -rf:*)'] });
    expect(now.hooks.Stop.map((g: any) => g.hooks[0].command)).toEqual(['a2', 'b2']);
  });

  it('comes back when Claude takes out a rule it does not accept, and is said once', async () => {
    const good = ['WebFetch(*)', 'WebSearch(*)', '*', 'mcp__srv__*'];
    const bad = ['WebFetch(domain:https://x.com/a)', 'Bash(:*)', 'WebFetch(https://x.com/*)', 'Write(src/*:*)', 'mcp__srv__tool(arg)', 'WebSearch(foo *)', 'Bash()', 'webFetch'];
    await put(join(repo, 'layers/base/settings.claude-code.json'), JSON.stringify({ permissions: { deny: ['Bash(rm:*)', ...bad, ...good] } }));
    await buildOne();
    const save = () => editJson('pm/.claude/settings.json', (s) => (s.permissions.deny = ['Bash(rm:*)']));
    await save();
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toContain("permission deny removed (8 entries): Claude Code doesn't accept");
    await touchLayer();
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).permissions.deny).toEqual(['Bash(rm:*)', ...bad]);
    await save();
    expect((await buildOne()).kept ?? []).toEqual([]);
    expect(JSON.parse(await inRepo('layers/pm/omit.local.json'))).toEqual({ permissions: { 'claude-code': { deny: good } } });
  });

  it('comes back when only what something else wrote is in the file, and when an equal entry is left', async () => {
    await put(join(repo, 'layers/base/settings.claude-code.json'), '{"permissions":{"deny":["Bash(rm:*)","Bash(rm:*)"]}}');
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => (s.permissions.deny = ['Bash(rm:*)']));
    await writeFile(join(out, 'pm/.codex/config.toml'), '[projects."/x"]\ntrust_level = "trusted"\n');
    await buildOne();
    await writeFile(join(out, 'pm/.claude/settings.json'), '{"cleanupPeriodDays":36500}');
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).permissions.deny).toContain('Bash(rm:*)');
    expect(await inOut('pm/.codex/config.toml')).toContain('TONE = "x"');
    expect(await exists(join(repo, 'layers/pm/omit.local.json'))).toBe(false);
  });

  it('loses only the removals when the file was reset, and nothing when it held one thing', async () => {
    await editJson('pm/.claude/settings.json', (s) => {
      for (const key of Object.keys(s)) delete s[key];
      s.language = 'fr';
    });
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toMatch(/setting language[^]*not kept[^]*it was reset/);
    expect(JSON.parse(await inOut('pm/.claude/settings.json'))).toMatchObject({ permissions: { allow: ['Read'] }, env: { TONE: 'dark' }, language: 'fr' });

    await put(join(repo, 'layers/few/layer.json'), '{"name":"few","hat":true}');
    await put(join(repo, 'layers/few/settings.claude-code.json'), '{"theme":"dark"}');
    await put(join(repo, 'layers/few/.mcp.json'), '{"mcpServers":{"a":{"command":"a"}}}');
    await buildOne('few');
    await writeFile(join(out, 'few/.claude/settings.json'), '{"permissions":{"allow":["Bash(ls)"]}}');
    await writeFile(join(out, 'few/.codex/config.toml'), '\n'); // As Codex leaves it after `codex mcp remove a`.
    await buildOne('few');
    expect(JSON.parse(await inOut('few/.claude/settings.json'))).toEqual({ permissions: { allow: ['Bash(ls)'] } });
    expect(await inOut('few/.codex/config.toml')).not.toContain('mcp_servers');
  });

  it("leaves what was written in the hat's folder since the build, and keeps the rest", async () => {
    await put(join(repo, 'layers/pm/settings.claude-code.json'), '{"language":"fr","env":{"A":"1"}}');
    await put(join(repo, 'layers/pm/.mcp.json'), '{"mcpServers":{"c":{"command":"c"}}}');
    await buildOne();
    await syncHatMcpServers({ serversFile: join(out, 'pm/.claude', CLAUDE_MCP_FILE), hatFile: join(out, 'pm/.claude/.claude.json') });
    await editJson('pm/.claude/.claude.json', (s) => (s.mcpServers = {}));
    await editJson('pm/.claude/settings.json', (s) => {
      delete s.language;
      delete s.env;
    });
    await put(join(repo, 'layers/pm/settings.claude-code.json'), '{"language":"de","env":{"A":"1"}}');
    await put(join(repo, 'layers/pm/.mcp.json'), '{"mcpServers":{"c":{"command":"mine"}}}');
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toMatch(/setting language removed.*mcp-server c removed: it was written in the hat's folder again|mcp-server c removed.*setting language removed: it was written/);
    expect(JSON.parse(await inRepo('layers/pm/settings.claude-code.json'))).toEqual({ language: 'de' });
    expect(await inRepo('layers/pm/.mcp.json')).toContain('mine');
  });
  it('comes back', async () => {
    await rm(join(out, 'pm/.claude/skills'), { recursive: true });
    await rm(join(out, 'pm/.claude/rules'), { recursive: true });
    await writeFile(join(out, 'pm/.claude/settings.json'), '{}');
    await writeFile(join(out, 'pm/.codex/config.toml'), '');
    await rm(join(out, 'pm/.claude/CLAUDE.md'));
    await buildOne();
    expect(await exists(join(repo, 'layers/pm/omit.local.json'))).toBe(false);
    expect(await inOut('pm/.claude/skills/review/SKILL.md')).toContain('base review');
    expect(JSON.parse(await inOut('pm/.claude/settings.json'))).toMatchObject({ env: { TONE: 'dark' }, permissions: { allow: ['Read'] } });
    expect(await inOut('pm/.codex/config.toml')).toContain('TONE = "x"');
    const config = await inOut('pm/.codex/config.toml');
    await writeFile(join(out, 'pm/.codex/config.toml'), config.slice(0, config.indexOf('[shell_environment_policy.set]') + 30)); // Cut short, and still TOML.
    await buildOne();
    expect(await inOut('pm/.codex/config.toml')).toContain('TONE = "x"');
    expect(await exists(join(repo, 'layers/pm/omit.local.json'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("stops a build that can't read it", async () => {
    await chmod(join(out, 'pm/.claude/skills'), 0o000);
    await expect(buildOne()).rejects.toThrow('EACCES');
    await chmod(join(out, 'pm/.claude/skills'), 0o755);
  });
});

describe("an edit of something a layer brings", () => {
  it('takes its place, for a rules file and a hook', async () => {
    const hook = (command: string, timeout: number) => ({ hooks: [{ type: 'command', command, timeout }] });
    await put(join(repo, 'layers/base/settings.claude-code.json'), JSON.stringify({ hooks: { Stop: [hook('a', 5), hook('b', 5)] } }));
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => (s.hooks.Stop[0].hooks[0].timeout = 9));
    await writeFile(join(out, 'pm/.claude/rules/agent-hats/01-base/style.md'), 'My rule.');
    const { kept } = await buildOne();
    expect(kept!.join('\n')).toBe(`kept in hat "pm": rule style, hook hooks.Stop (in ${join(repo, 'layers/pm')})`);
    await touchLayer();
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).hooks.Stop).toEqual(expect.arrayContaining([hook('b', 5), hook('a', 9)]));
    expect(await inOut('pm/.claude/rules/agent-hats/02-pm/style.md')).toBe('My rule.');
    expect(await exists(join(out, 'pm/.claude/rules/agent-hats/01-base/style.md'))).toBe(false);
    expect(await entry('style')).toMatchObject({ replaces: 'base' });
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
    expect(await exists(join(repo, 'layers/pm/rules'))).toBe(false);
  });

  it('takes nothing from a root that is gone or from a build cut short, and copies broken settings', async () => {
    await rm(join(out, 'pm/.claude'), { recursive: true });
    expect((await buildOne()).kept).toBeUndefined();
    await writeFile(join(out, 'pm/.claude/settings.json'), '{"half":');
    await rm(join(out, 'pm/as-built.json'));
    await buildOne();
    expect(await inOut('pm/replaced/.claude/settings.json')).toBe('{"half":');
    expect(await exists(join(repo, 'layers/pm/changes.local.json'))).toBe(false);
  });

  it("copies the edit aside when the hat can't take it", async () => {
    await writeFile(join(repo, 'layers/pm/skills'), 'a file, not a folder');
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'my review'));
    const { kept } = await buildOne();
    expect(kept?.join('\n')).toContain('not kept');
    expect(await inOut('pm/replaced/.claude/skills/review/SKILL.md')).toContain('my review');
  });

  it.skipIf(process.getuid?.() === 0)('copies the edit aside when the hat folder is read-only', async () => {
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'my review'));
    await chmod(join(repo, 'layers/pm'), 0o555);
    await buildOne();
    await chmod(join(repo, 'layers/pm'), 0o755);
    expect(await inOut('pm/replaced/.claude/skills/review/SKILL.md')).toContain('my review');
  });
});

describe('cases that lost or broke something once', () => {
  const addToml = async (text: string) => writeFile(join(out, 'pm/.codex/config.toml'), `${await inOut('pm/.codex/config.toml')}\n${text}`);
  const codex = async () => parseToml(await inOut('pm/.codex/config.toml')) as any;

  it('keeps the order and repeats of a list that is one value', async () => {
    const args = ['run', '-e', 'A', '-e', 'B', 'img'];
    await addToml(`[mcp_servers.gh]\ncommand = "docker"\nargs = ${JSON.stringify(args)}\n`);
    await buildOne();
    expect((await codex()).mcp_servers.gh.args).toEqual(args);
    await editToml('"run"', '"-y", "run"');
    await buildOne();
    await touchLayer();
    await buildOne();
    expect((await codex()).mcp_servers.gh.args).toEqual(['-y', ...args]);
  });

  it("replaces a layer's list that is one value instead of adding to it", async () => {
    await put(join(repo, 'layers/pm/settings.codex.toml'), 'notify = ["a", "b"]\n');
    await buildOne();
    await editToml(/notify = .*/, 'notify = ["a", "c"]');
    await buildOne();
    expect((await codex()).notify).toEqual(['a', 'c']);
  });

  it("doesn't take files a layer's skill writes for an edit of it", async () => {
    await put(join(out, 'pm/.claude/skills/review/__pycache__/a.pyc'), 'x');
    await put(join(out, 'pm/.claude/skills/review/out.log'), 'x');
    expect((await buildOne()).kept).toBeUndefined();
    await put(join(repo, 'layers/base/skills/review/SKILL.md'), skill('review', 'v2'));
    await buildOne();
    expect(await inOut('pm/.claude/skills/review/SKILL.md')).toContain('v2');
    expect(await inOut('pm/.claude/skills/review/out.log')).toBe('x');
  });

  it('refuses only the setting that would stop the build', async () => {
    await put(join(repo, 'layers/base/subagents.json'), await readFile(new URL('../../examples/pm-and-reviewer/layers/code-review/subagents.json', import.meta.url), 'utf8'));
    await put(join(repo, 'layers/base/agents/reviewer.md'), agent('reviewer', 'r'));
    const all = { repoDir: repo, outDir: out, hat: 'pm', contributors: await defaultContributors() };
    expect((await build(all)).build.findings.filter((f) => f.severity === 'hard')).toEqual([]);
    await editJson('pm/.claude/settings.json', (s) => Object.assign(s, { disableAllHooks: true, theme: 'light' }));
    const result = await build(all);
    expect(result.failed).toBe(false);
    const settings = JSON.parse(await inOut('pm/.claude/settings.json'));
    expect(settings.disableAllHooks).toBeUndefined();
    expect(settings.theme).toBe('light');
    expect(await entry('disableAllHooks')).toMatchObject({ kept: false });
  });

  it("keeps a layer's server as a whole when part of it was taken out, and drops what is left when the layer drops it", async () => {
    await put(join(repo, 'layers/base/settings.codex.toml'), '[mcp_servers.foo]\ncommand = "node"\nargs = ["a"]\n');
    await buildOne();
    await editToml(/command = "node"\nargs = .*/, 'url = "https://x.test/mcp"');
    await buildOne();
    expect((await codex()).mcp_servers.foo).toEqual({ url: 'https://x.test/mcp' });
    await rm(join(repo, 'layers/pm/settings.codex.local.toml'));
    await rm(join(repo, 'layers/pm/omit.local.json'));
    await buildOne();
    await editToml('command = "node"', 'enabled = false\ncommand = "node"');
    await buildOne();
    expect((await codex()).mcp_servers.foo.enabled).toBe(false);
    await rm(join(repo, 'layers/base/settings.codex.toml'));
    const result = await buildOne();
    expect((await codex()).mcp_servers).toBeUndefined();
    expect(result.build.findings.map((f) => f.code)).toContain('session-setting-unused');
  });

  it("leaves out what a session set on a server or provider the layer later changes or drops", async () => {
    await put(join(repo, 'layers/base/.mcp.json'), JSON.stringify({ mcpServers: { foo: { command: 'node' } } }));
    await put(join(repo, 'layers/pm/settings.codex.toml'), '[model_providers.p]\nname = "P"\nbase_url = "https://a.test"\n');
    await buildOne();
    await editToml('command = "node"', 'enabled = false\ncommand = "node"');
    await editToml('https://a.test', 'https://b.test');
    await buildOne();
    expect((await codex()).mcp_servers.foo.enabled).toBe(false);
    expect((await codex()).model_providers.p).toEqual({ name: 'P', base_url: 'https://b.test' });
    await put(join(repo, 'layers/base/.mcp.json'), JSON.stringify({ mcpServers: { foo: { type: 'sse', url: 'https://x.test' } } }));
    await rm(join(repo, 'layers/pm/settings.codex.toml'));
    expect((await buildOne()).failed).toBe(false);
    expect(await codex()).not.toHaveProperty('mcp_servers');
    expect(await codex()).not.toHaveProperty('model_providers');
  });

  it('finds a skill that would stop the build also when the hat has links inside it', async () => {
    await put(join(repo, 'layers/pm/skills/b/SKILL.md'), skill('b', 'b'));
    await put(join(repo, 'layers/pm/skills/b/docs/r.md'), 'r');
    await symlink('docs/r.md', join(repo, 'layers/pm/skills/b/ref.md'));
    await symlink(join(repo, 'layers/pm/skills/b/docs/r.md'), join(repo, 'layers/pm/skills/b/abs.md'));
    await put(join(repo, 'layers/pm/skills/b/node_modules/p/doc.md'), 'doc');
    await symlink('node_modules/p/doc.md', join(repo, 'layers/pm/skills/b/skipped.md'));
    await put(join(repo, 'layers/pm/skills/b/deep/er/x.md'), 'x');
    await symlink('layer.json/x', join(repo, 'layers/pm/weird'));
    await symlink('deep/er', join(repo, 'layers/pm/skills/b/short'));
    await symlink('short/../../docs/r.md', join(repo, 'layers/pm/skills/b/up.md'));
    expect((await buildOne()).failed).toBe(false);
    await put(join(out, 'pm/.claude/skills/n/SKILL.md'), '---\nname: n\ndescription: Use when: the user asks\n---\nx\n');
    await put(join(out, 'pm/.claude/skills/ok/SKILL.md'), skill('ok', 'x'));
    for (let i = 0; i < 2; i++) expect((await buildOne()).failed).toBe(false);
    expect(await inOut('pm/.claude/skills/n/SKILL.md')).toContain('name: n');
    expect(await exists(join(repo, 'layers/pm/skills/ok/SKILL.md'))).toBe(true);
  });

  it("doesn't hide what a layer adds later to a list of what is blocked", async () => {
    const deny = (...names: string[]) => put(join(repo, 'layers/base/settings.claude-code.json'), JSON.stringify({ deniedMcpServers: names.map((serverName) => ({ serverName })) }));
    await deny('evil');
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => s.deniedMcpServers.push({ serverName: 'mine' }));
    await buildOne();
    await deny('evil', 'evil2');
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).deniedMcpServers.map((s: any) => s.serverName)).toEqual(['evil', 'evil2', 'mine']);
  });

  it('sees a linked file that leads out of the hat when it tries a change out', async () => {
    await put(join(repo, 'shared/subagents.json'), JSON.stringify({ types: { reviewer: { 'claude-code': { deny: ['Bash'] } } } }));
    await symlink('../../shared/subagents.json', join(repo, 'layers/pm/subagents.json'));
    const contributors = await defaultContributors({ offline: true });
    const all = () => build({ repoDir: repo, outDir: out, hat: 'pm', contributors });
    expect((await all()).failed).toBe(false);
    await editJson('pm/.claude/settings.json', (s) => (s.disableAllHooks = true));
    expect((await all()).failed).toBe(false);
    expect((await entry('disableAllHooks'))?.kept).toBe(false);
  });

  it('keeps a list that a session emptied, and drops it when the session removes it', async () => {
    await editJson('pm/.claude/settings.json', (s) => (s.allowedMcpServers = [{ serverName: 'x' }]));
    await buildOne();
    await editJson('pm/.claude/settings.json', (s) => (s.allowedMcpServers = []));
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).allowedMcpServers).toEqual([]);
    await editJson('pm/.claude/settings.json', (s) => delete s.allowedMcpServers);
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json'))).not.toHaveProperty('allowedMcpServers');
  });

  it("leaves another output folder's entry when an empty list is taken out", async () => {
    const other = join(repo, 'out2');
    await editJson('pm/.claude/settings.json', (s) => (s.deniedMcpServers = []));
    await buildOne();
    await buildOne('pm', other);
    const file = join(other, 'pm/.claude/settings.json');
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), deniedMcpServers: [{ serverName: 'evil' }] }));
    await buildOne('pm', other);
    await editJson('pm/.claude/settings.json', (s) => delete s.deniedMcpServers);
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).deniedMcpServers).toEqual([{ serverName: 'evil' }]);
  });

  it("keeps an adjustment of Codex's built-in Bedrock provider, which has no name", async () => {
    const config = join(out, 'pm/.codex/config.toml');
    await put(config, `${await inOut('pm/.codex/config.toml')}\n[model_providers.amazon-bedrock.aws]\nregion = "eu-west-1"\n`);
    await buildOne();
    expect((await codex()).model_providers['amazon-bedrock']).toEqual({ aws: { region: 'eu-west-1' } });
  });

  it('builds with a second approval saved while the first was compiled', async () => {
    const approve = (rule: string) => editJson('pm/.claude/settings.json', (s) => s.permissions.allow.push(rule));
    await approve('Bash(one)');
    const content = createContentContributor();
    let late = true;
    const contributor: typeof content = { ...content, contribute: async (ctx) => {
      if (late) await approve('Bash(two)');
      late = false;
      return content.contribute(ctx);
    } };
    await build({ repoDir: repo, outDir: out, hat: 'pm', contributors: [contributor] });
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).permissions.allow).toEqual(expect.arrayContaining(['Bash(one)', 'Bash(two)']));
  });

  it("doesn't bring back approvals whose file was deleted", async () => {
    await buildOne();
    const approvals = join(out, 'pm/.codex/rules/default.rules');
    const rule = (name: string) => `prefix_rule(pattern=["${name}"], decision="allow")\n`;
    await put(approvals, rule('ls'));
    await buildOne();
    await rm(join(repo, 'layers/pm/rules.codex.local.rules'));
    await put(approvals, rule('ls') + rule('pwd'));
    await buildOne();
    const kept = await inRepo('layers/pm/rules.codex.local.rules');
    expect(kept).toContain('"pwd"');
    expect(kept).not.toContain('"ls"');
  });

  it('keeps both changes when two output folders are compared at once', async () => {
    const other = join(repo, 'out2');
    await buildOne('pm', other);
    for (const [dir, rule] of [[out, 'one'], [other, 'two']] as const) {
      const file = join(dir, 'pm/.claude/settings.json');
      await writeFile(file, (await readFile(file, 'utf8')).replace('"Read"', `"Read", "${rule}"`));
      await put(join(dir, 'pm/.codex/rules/default.rules'), `${rule}\n`);
    }
    await Promise.all([buildOne(), buildOne('pm', other)]);
    await buildOne();
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).permissions.allow.sort()).toEqual(['Read', 'one', 'two']);
    expect((await inRepo('layers/pm/rules.codex.local.rules')).split('\n').filter(Boolean).sort()).toEqual(['one', 'two']);
  });

  it.each([0, 5, 15, 30, 60])('loses nothing a session saves %dms into a build', async (ms) => {
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.push('first'));
    await touchLayer();
    const building = buildOne();
    await new Promise((done) => setTimeout(done, ms));
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'late edit'));
    await building;
    await buildOne();
    const copied = await inOut('pm/replaced/.claude/skills/review/SKILL.md').catch(() => '');
    expect(`${await inOut('pm/.claude/skills/review/SKILL.md')}${copied}`).toContain('late edit');
    expect(JSON.parse(await inOut('pm/.claude/settings.json')).permissions.allow).toEqual(['Read', 'first']);
  });

  it('writes the files that can hold secrets readable only by their owner', async () => {
    await put(join(out, 'pm/.codex/rules/default.rules'), 'x\n');
    await buildOne();
    for (const file of ['.claude/settings.json', '.codex/config.toml', '.codex/rules/default.rules', 'as-built.json', 'build.json']) expect((await stat(join(out, 'pm', file))).mode & 0o077, file).toBe(0);
  });

  it('keeps an edit to a skill whose folder also holds a link', async () => {
    await writeFile(join(out, 'pm/.claude/skills/review/SKILL.md'), skill('review', 'mine'));
    await symlink('/tmp', join(out, 'pm/.claude/skills/review/link'));
    await touchLayer();
    await buildOne();
    expect(await inOut('pm/.claude/skills/review/SKILL.md')).toContain('mine');
  });

  it('lands in the repo in use, and takes an emptied root for no wish to remove anything', async () => {
    await put(join(out, 'pm/.claude/skills/mine/SKILL.md'), skill('mine', 'x'));
    await buildOne();
    await rm(join(out, 'pm/.claude'), { recursive: true });
    await mkdir(join(out, 'pm/.claude'));
    await buildOne();
    expect(await inOut('pm/.claude/skills/mine/SKILL.md')).toContain('mine');

    const copy = await tempDir('hats-moved-');
    await cp(repo, copy, { recursive: true });
    await editJson('pm/.claude/settings.json', (s) => s.permissions.allow.push('B'));
    await build({ repoDir: copy, outDir: out, hat: 'pm' });
    expect(await readFile(join(copy, 'layers/pm/settings.claude-code.local.json'), 'utf8')).toContain('"B"');
    expect(await exists(join(repo, 'layers/pm/settings.claude-code.local.json'))).toBe(false);
  });
});

describe('pieces', () => {
  it('ownInstructions tells added text and own edits from edits to inherited text', () => {
    expect(ownInstructions('A\n\nB\n', 'A\n\nB\nnew\n', '')).toBe('new');
    expect(ownInstructions('A\n\nB\n', 'A\n\nB and more\n', '')).toBeUndefined();
    expect(ownInstructions('A\n\nmine\n', 'A\n\nmine, edited\n', 'mine')).toBe('mine, edited');
    expect(ownInstructions('A\n\nmine\n', 'A\n', 'mine')).toBeUndefined();
    expect(ownInstructions('A\nB\n', 'A\nnew\nB\n', '')).toBe('new');
    expect(ownInstructions('A\nB\n', 'A\n', '')).toBeUndefined();
    expect(ownInstructions('A\nB\n', 'X\nB\nC\n', '')).toBeUndefined();
  });

  it('applying a diff twice is the same as once', () => {
    const before = { a: 1, permissions: { allow: ['x'] }, deep: { k: true, gone: 1 } };
    const after = { a: 2, permissions: { allow: ['x', 'y'] }, deep: { k: false }, more: { n: [1] } };
    const target = { deep: { gone: 1 } };
    const changes = diffSettings(before, after);
    for (let i = 0; i < 2; i++) for (const change of changes) applyChange(target, change);
    expect(target).toEqual({ a: 2, permissions: { allow: ['y'] }, deep: { k: false }, more: { n: [1] } });
  });
});
