/**
 * Where each host keeps an installed plugin, and how agent-hats enables it there.
 *
 * Codex (checked against openai/codex rust-v0.179.0):
 * - Installed plugins live at `$CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/`
 *   (`codex-core-plugin-common/src/installed.rs`, `PLUGINS_CACHE_DIR`). Codex loads an enabled
 *   plugin from there without consulting a registered marketplace.
 * - It is enabled by `[plugins."<plugin>@<marketplace>"] enabled = true` in `config.toml`
 *   (`codex-config/src/plugin_edit.rs`).
 * - The manifest is the root `plugin.json` when it states an Agent Plugins `$schema`, otherwise the
 *   first of `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`
 *   (`codex-utils-plugins/src/plugin_namespace.rs`). The first kind is the "agent plugin" format.
 * - `<version>` is the manifest's `version`; without one, `1.0.0` for an agent plugin and `local`
 *   otherwise. An agent plugin's version that is not a safe path segment becomes
 *   `agent-plugins-<first 12 bytes of its sha256, hex>`; a legacy plugin's is an install error
 *   (`codex-plugin-materialization/src/store.rs`).
 * - The manifest `name` must equal the plugin's name in the marketplace (same file).
 * - Of several version folders, `local` wins, else the highest semver, so a stale version left in
 *   the cache could shadow a new one. agent-hats removes the plugin's cache entry before writing.
 *
 * Claude Code (docs, code.claude.com, Dec 2026): a plugin loaded with `--plugin-dir <folder>` is
 * active for that session only; the flag repeats; the folder holds `.claude-plugin/plugin.json`
 * (optional: without it the folder name is the plugin name). `CLAUDE_CODE_PLUGIN_DIRS` (2.1.280+)
 * is the same list as an environment variable. agent-hats copies each plugin under
 * `.claude/agent-hats/plugins/<marketplace>/<plugin>/` (outside Claude's own `plugins/`, which
 * Claude manages) and records the folders for the launcher.
 */

import { createHash } from 'node:crypto';

import type { HostId } from '../types.ts';
import { treeText, type Tree } from './tree.ts';

export const AGENT_PLUGIN_SCHEMA_PREFIX = 'https://agent-plugins.org/schemas/';
export const SUPPORTED_AGENT_PLUGIN_SCHEMAS: readonly string[] = [
  'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
];
const CODEX_LEGACY_MANIFESTS = ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json'];

/** Folder (relative to out/<profile>/) where agent-hats keeps Claude plugins. */
export const CLAUDE_PLUGINS_DIR = '.claude/agent-hats/plugins';
/** Codex's plugin cache (relative to out/<profile>/). */
export const CODEX_CACHE_DIR = '.codex/plugins/cache';
/** Per-root record of what was installed, for people, the curator and freshness checks. */
export const LOCK_FILE: Readonly<Record<HostId, string>> = {
  'claude-code': '.claude/agent-hats/plugins.lock.json',
  codex: '.codex/agent-hats/plugins.lock.json',
};

/** Codex's rule for a plugin or marketplace name segment. */
export function codexSegmentError(segment: string, kind: 'plugin name' | 'marketplace name'): string | undefined {
  if (segment === '') return `${kind} must not be empty`;
  const allowDots = kind === 'plugin name';
  if (allowDots && (segment.startsWith('.') || segment.endsWith('.') || segment.includes('..'))) {
    return `${kind} "${segment}": dots must separate non-empty name segments`;
  }
  const ok = allowDots ? /^[A-Za-z0-9._-]+$/ : /^[A-Za-z0-9_-]+$/;
  if (!ok.test(segment)) {
    return `${kind} "${segment}": only ASCII letters, digits, ${allowDots ? '".", ' : ''}"_" and "-" are allowed`;
  }
  return undefined;
}

function validVersionSegment(version: string): boolean {
  return version !== '' && version !== '.' && version !== '..' && /^[A-Za-z0-9.+_-]+$/.test(version);
}

export interface CodexManifest {
  /** Manifest file inside the plugin, relative path. */
  path: string;
  format: 'agent-plugin' | 'legacy';
  name: string | undefined;
  version: string;
  /** The parsed manifest. */
  json: Record<string, unknown>;
}

export type CodexManifestResult = { ok: true; manifest: CodexManifest } | { ok: false; message: string };

/** Picks the manifest Codex would read and the version folder it would install into. */
export function codexManifest(tree: Tree): CodexManifestResult {
  let path: string | undefined;
  let format: CodexManifest['format'] = 'legacy';
  let json: Record<string, unknown> | undefined;

  const root = treeText(tree, 'plugin.json');
  if (root !== undefined) {
    const parsed = parseObject(root);
    const schema = parsed && typeof parsed['$schema'] === 'string' ? parsed['$schema'] : undefined;
    if (schema !== undefined && schema.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX)) {
      path = 'plugin.json';
      json = parsed;
      format = SUPPORTED_AGENT_PLUGIN_SCHEMAS.includes(schema) ? 'agent-plugin' : 'legacy';
    }
  }
  if (path === undefined) {
    for (const candidate of CODEX_LEGACY_MANIFESTS) {
      const text = treeText(tree, candidate);
      if (text === undefined) continue;
      path = candidate;
      json = parseObject(text);
      break;
    }
  }
  if (path === undefined) return { ok: false, message: 'no plugin.json that Codex reads (root Agent Plugins manifest or .codex-plugin/.claude-plugin/.cursor-plugin)' };
  if (json === undefined) return { ok: false, message: `${path} is not a JSON object` };

  const raw = json['version'];
  let version: string;
  if (raw === undefined || raw === null) {
    version = format === 'agent-plugin' ? '1.0.0' : 'local';
  } else if (typeof raw !== 'string') {
    return { ok: false, message: `${path}: version must be a string` };
  } else if (format === 'agent-plugin') {
    const trimmed = raw.trim();
    version = trimmed === '' ? '1.0.0' : trimmed;
    if (!validVersionSegment(version)) {
      version = `agent-plugins-${createHash('sha256').update(version).digest('hex').slice(0, 24)}`;
    }
  } else {
    version = raw.trim();
    if (version === '') return { ok: false, message: `${path}: version must not be blank` };
    if (!validVersionSegment(version)) {
      return { ok: false, message: `${path}: version "${version}" is not a valid folder name for Codex` };
    }
  }
  const name = typeof json['name'] === 'string' ? json['name'] : undefined;
  return { ok: true, manifest: { path, format, name, version, json } };
}

/** The manifest name Claude Code namespaces a `--plugin-dir` plugin by. */
export function claudeManifestName(tree: Tree): string | undefined {
  const text = treeText(tree, '.claude-plugin/plugin.json');
  if (text === undefined) return undefined;
  const parsed = parseObject(text);
  return parsed && typeof parsed['name'] === 'string' ? parsed['name'] : undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function codexPluginKey(plugin: string, marketplace: string): string {
  return `${plugin}@${marketplace}`;
}
