/**
 * Turning an authored plugin folder into each host's form, with the normalizer: hooks YAML to JSON
 * (plus the payload adapter), skills projected per host (audience and other frontmatter keys), and
 * the result validated. Used for plugins embedded in a layer (embedded.ts). src/content/ uses the same
 * steps, without the plugin validation, for the layer's own skills and hooks.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  PAYLOAD_ADAPTER_FILENAME,
  PAYLOAD_ADAPTER_SOURCE,
  convertClaudeHooksYamlToJson,
  projectPluginForHosts,
  validateClaudePlugin,
  validateCodexPlugin,
} from '@ai-plugin-marketplace/normalizer';
import type { Finding as NormalizerFinding, HostFileChange, HostTarget } from '@ai-plugin-marketplace/normalizer';

import type { Finding, HostId } from '../types.ts';
import type { Tree, TreeFile } from './tree.ts';

const TARGET_FOR: Readonly<Record<HostId, HostTarget>> = { 'claude-code': 'claude', codex: 'codex' };

export interface ProjectedPlugin {
  name: string;
  layer: string;
  version: string;
  /** Per host: the plugin's files in that host's form, or undefined when the host can't have it. */
  hosts: Readonly<Record<HostId, Tree | undefined>>;
  findings: readonly Finding[];
}

export interface ProjectPluginInput {
  name: string;
  version: string;
  layer: string;
  /** The plugin's files by path, manifests included. */
  files: Map<string, TreeFile>;
  hosts: readonly HostId[];
  /** Findings so far; more are added to it. */
  findings: Finding[];
  /** Check the result against each host's plugin rules. Off for content that won't be a plugin. */
  validate?: boolean;
}

/**
 * Never throws for problems in the content: they come back as findings, and a host with a hard one
 * gets no tree.
 */
export async function projectPlugin(input: ProjectPluginInput): Promise<ProjectedPlugin> {
  const { name, version, layer, files, hosts, findings } = input;
  const label = input.validate === false ? layer : `${layer}: plugin ${name}`;
  const none = { 'claude-code': undefined, codex: undefined } as Record<HostId, Tree | undefined>;
  const fail = (code: string, message: string, host?: HostId): void => {
    for (const h of host ? [host] : hosts) findings.push({ severity: 'hard', code, message, host: h, layer, path: name });
  };
  const hooksYaml = files.get('hooks/claude.yaml') ?? files.get('hooks/claude.yml');
  if (hooksYaml !== undefined) {
    files.delete('hooks/claude.yaml');
    files.delete('hooks/claude.yml');
    let json: string;
    try {
      json = convertClaudeHooksYamlToJson(decode(hooksYaml.content));
    } catch (error) {
      fail('plugin-hooks-invalid', `${label}: ${hooksYaml.path} is not a valid hooks file: ${firstLine(error)}`);
      return { name, layer, version, hosts: none, findings };
    }
    const authored = files.get('hooks/hooks.json');
    if (authored !== undefined && !sameJson(decode(authored.content), json)) {
      const message = `${label}: hooks/hooks.json differs from ${hooksYaml.path} and is replaced by it; keep one of them`;
      for (const host of hosts) findings.push({ severity: 'soft', code: 'plugin-hooks-json-replaced', message, host, layer, path: name });
    }
    files.set('hooks/hooks.json', { path: 'hooks/hooks.json', content: encode(json) });
    const parsed = JSON.parse(json) as { hooks?: Record<string, unknown> };
    if (parsed.hooks && Object.keys(parsed.hooks).length > 0) {
      const adapter = `hooks/${PAYLOAD_ADAPTER_FILENAME}`;
      files.set(adapter, { path: adapter, content: encode(PAYLOAD_ADAPTER_SOURCE), mode: 0o755 });
    }
  }
  const common = [...files.values()].sort(byPath);

  const scratch = await mkdtemp(join(tmpdir(), 'agent-hats-gen-'));
  try {
    // The normalizer reads a folder and names the plugin after it, so stage under the plugin's name.
    const stage = join(scratch, 'source', name);
    await writeTree(stage, common);
    const projection = projectPluginForHosts({ pluginDir: stage, targets: hosts.map((h) => TARGET_FOR[h]), plugin: name });
    for (const finding of projection.findings) findings.push(...mapFinding(finding, layer, name, hosts));
    const sourceBroken = projection.findings.some((f) => f.severity === 'hard');

    const result = { ...none };
    for (const projected of projection.hosts) {
      const host = hosts.find((h) => TARGET_FOR[h] === projected.target);
      if (host === undefined) continue;
      findings.push(...projected.findings.flatMap((f) => mapFinding(f, layer, name, [host])));
      if (sourceBroken || projected.findings.some((f) => f.severity === 'hard')) continue;
      let tree: Tree;
      try {
        tree = applyChanges(common, projected.changes);
      } catch (error) {
        fail('plugin-projection-failed', `${label}: ${firstLine(error)}`, host);
        continue;
      }
      if (input.validate === false) {
        result[host] = tree;
        continue;
      }
      const check = join(scratch, host, name);
      await writeTree(check, tree);
      const validation = host === 'claude-code' ? validateClaudePlugin(check) : validateCodexPlugin(check);
      const mapped = validation.flatMap((f) => mapFinding(f, layer, name, [host]));
      findings.push(...mapped);
      if (mapped.some((f) => f.severity === 'hard')) continue;
      result[host] = tree;
    }
    return { name, layer, version, hosts: result, findings };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Applies the normalizer's ordered changes to an in-memory tree. Unknown kinds are rejected. */
export function applyChanges(tree: Tree, changes: readonly HostFileChange[]): Tree {
  const files = new Map<string, TreeFile>(tree.map((f) => [f.path, f]));
  const under = (path: string): string[] => [...files.keys()].filter((p) => p === path || p.startsWith(`${path}/`));
  for (const change of changes) {
    switch (change.kind) {
      case 'write': {
        const existing = files.get(change.path);
        const file: TreeFile = { path: change.path, content: encode(change.content) };
        const mode = change.mode ?? existing?.mode;
        if (mode !== undefined) file.mode = mode;
        files.set(change.path, file);
        break;
      }
      case 'remove': {
        const hit = under(change.path);
        if (hit.length === 0) throw new Error(`projection removes ${change.path}, which does not exist`);
        for (const p of hit) files.delete(p);
        break;
      }
      case 'move': {
        if (under(change.to).length > 0) throw new Error(`projection moves onto ${change.to}, which exists`);
        const hit = under(change.from);
        if (hit.length === 0) throw new Error(`projection moves ${change.from}, which does not exist`);
        for (const p of hit) {
          const file = files.get(p)!;
          files.delete(p);
          const to = change.to + p.slice(change.from.length);
          files.set(to, { ...file, path: to });
        }
        break;
      }
      default: {
        const unknown: { kind?: unknown } = change;
        throw new Error(`unknown projection change kind ${String(unknown.kind)}`);
      }
    }
  }
  return [...files.values()].sort(byPath);
}

function mapFinding(finding: NormalizerFinding, layer: string, plugin: string, hosts: readonly HostId[]): Finding[] {
  const message = `${plugin}: ${finding.message}${finding.hint ? ` (${finding.hint})` : ''}`;
  return hosts.map((host) => ({ severity: finding.severity, code: finding.code, message, host, layer, path: plugin }));
}

async function writeTree(root: string, tree: Tree): Promise<void> {
  for (const file of tree) {
    const full = join(root, ...file.path.split('/'));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, file.content, file.mode === undefined ? undefined : { mode: file.mode });
  }
}

function byPath(a: TreeFile, b: TreeFile): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function sameJson(a: string, b: string): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
}
