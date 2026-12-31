/**
 * Embedded plugins: whole plugins kept inside a hat or profile folder, at `plugins/<name>/`.
 *
 * Unlike the layer's own `skills/`, `agents/` and so on, which go straight into the root like a user's
 * own (src/content/), each embedded plugin stays a plugin: it keeps its name, manifest and version, and
 * its skills are `<plugin>:<skill>`. It installs at marketplace `agent-hats`.
 *
 * It's source, not a marketplace build, so it gets the same treatment as a layer's own content:
 * `hooks/claude.yaml` is converted, skills are projected per host, and the result is validated.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Finding, HostId, LoadedLayer } from '../types.ts';
import { projectPlugin, type ProjectedPlugin } from './project.ts';
import { codexManifest } from './hosts.ts';
import { readTree, TreeError, type Tree } from './tree.ts';

export const EMBEDDED_DIR = 'plugins';
/** The marketplace name embedded plugins install under. */
export const EMBEDDED_MARKETPLACE = 'agent-hats';

/** Names of the plugins embedded in a layer, sorted. A linked folder is listed too; building it reports the link. */
export async function listEmbeddedPlugins(layer: Pick<LoadedLayer, 'dir'>): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(layer.dir, EMBEDDED_DIR), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map((e) => e.name)
    .sort();
}

/** Builds one embedded plugin for every host. Problems in it come back as hard findings. */
export async function buildEmbeddedPlugin(layer: LoadedLayer, name: string, hosts: readonly HostId[]): Promise<ProjectedPlugin> {
  const at = `${EMBEDDED_DIR}/${name}`;
  const findings: Finding[] = [];
  const failed = (code: string, message: string): ProjectedPlugin => {
    for (const host of hosts) findings.push({ severity: 'hard', code, message: `${layer.name}: ${at}: ${message}`, host, layer: layer.name, path: name });
    return { name, layer: layer.name, version: '', hosts: { 'claude-code': undefined, codex: undefined }, findings };
  };

  let tree: Tree;
  const dependencies: string[] = [];
  try {
    // Read from the layer folder, so a plugin folder that is itself a link outside it is refused.
    const all = await readTree(layer.dir, {
      skip: (rel) => rel !== EMBEDDED_DIR && rel !== at && !rel.startsWith(`${at}/`),
      onSkipDir: (rel) => {
        if (rel.endsWith('/node_modules')) dependencies.push(rel);
      },
    });
    tree = all.map((file) => ({ ...file, path: file.path.slice(at.length + 1) }));
  } catch (error) {
    if (!(error instanceof TreeError)) throw error;
    return failed('embedded-plugin-unreadable', error.message);
  }
  // The same manifests Codex accepts; Claude Code reads .claude-plugin/plugin.json and can do without.
  const manifest = codexManifest(tree);
  if (!manifest.ok) return failed('embedded-plugin-manifest-invalid', manifest.message);
  if (manifest.manifest.name !== name) {
    return failed('plugin-name-mismatch', `${manifest.manifest.path} names it "${manifest.manifest.name ?? ''}"; the folder and the manifest must agree`);
  }
  for (const path of dependencies) {
    const message = `${layer.name}: ${path} is not installed; bundle what the plugin needs into its own files`;
    for (const host of hosts) findings.push({ severity: 'soft', code: 'embedded-plugin-node-modules-skipped', message, host, layer: layer.name, path: name });
  }
  return projectPlugin({
    name,
    version: manifest.manifest.version,
    layer: layer.name,
    files: new Map(tree.map((file) => [file.path, file])),
    hosts,
    findings,
  });
}
