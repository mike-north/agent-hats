/**
 * Per-subagent tool limits as hats declare them, and how layers combine.
 *
 * A hat or profile declares the subagent types it allows, and optionally the tools each type
 * may not use, in `subagents.json` in its folder:
 *
 *   {
 *     "types": {
 *       "reviewer": {
 *         "claude-code": { "deny": ["Bash", "Edit", "Write"] },
 *         "codex": { "deny": ["Bash", "apply_patch"] }
 *       },
 *       "Explore": {},
 *       "default": {}
 *     }
 *   }
 *
 * Tool names are each host's own (decision 3: host formats, no shared tool vocabulary). `*` is a
 * wildcard (`mcp__github__*`, or `*` for every tool). In Codex, `Edit` and `Write` also cover
 * `apply_patch`, and `Agent` covers `spawn_agent`, as Codex's own matchers do.
 *
 * Hats only add: types are a union in wearing order and each type's deny list is a union.
 * Once any layer declares a type, the guard is on for the profile and every undeclared type is
 * blocked outright (fail closed).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Finding, HostId, LoadedLayer } from '../../types.ts';
import { HOST_IDS } from '../../types.ts';

export const SUBAGENTS_FILENAME = 'subagents.json';

export interface SubagentHostLimits {
  deny?: readonly string[];
}

export type SubagentTypeLimits = Partial<Record<HostId, SubagentHostLimits>>;

/** What one layer declares: agent type -> limits. */
export interface SubagentDeclaration {
  types: Readonly<Record<string, SubagentTypeLimits>>;
}

/** After merging every layer, per host: agent type -> deny patterns, in first-seen order. */
export interface MergedSubagentLimits {
  /** Layers that declared anything, in wearing order. Empty means the guard is off. */
  declaredBy: readonly string[];
  types: Readonly<Record<HostId, Readonly<Record<string, readonly string[]>>>>;
  /** For each host and type, the layer that brought each deny pattern, for the curator. */
  sources: Readonly<Record<HostId, Readonly<Record<string, readonly { pattern: string; layer: string }[]>>>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates a parsed declaration. Problems are hard findings: a wrong limit must not build quietly. */
export function parseDeclaration(value: unknown, layer: string): { declaration?: SubagentDeclaration; findings: Finding[] } {
  const findings: Finding[] = [];
  const bad = (message: string, path?: string): void => {
    findings.push({ severity: 'hard', code: 'subagent-limits-invalid', message: `${layer}: ${message}`, layer, path: path ?? SUBAGENTS_FILENAME });
  };
  if (!isRecord(value)) {
    bad(`${SUBAGENTS_FILENAME} must hold a JSON object with a "types" object.`);
    return { findings };
  }
  for (const key of Object.keys(value)) {
    if (key !== 'types' && key !== '$schema') bad(`${SUBAGENTS_FILENAME} has unknown key "${key}"; only "types" is read.`);
  }
  const types = value.types;
  if (!isRecord(types)) {
    bad(`${SUBAGENTS_FILENAME} needs a "types" object (agent type -> limits).`);
    return { findings };
  }
  const out: Record<string, SubagentTypeLimits> = {};
  for (const [type, limits] of Object.entries(types)) {
    const path = `${SUBAGENTS_FILENAME}#types.${type}`;
    if (type.trim() === '' || type !== type.trim()) {
      bad(`agent type ${JSON.stringify(type)} must be a non-empty name with no surrounding spaces.`, path);
      continue;
    }
    if (!isRecord(limits)) {
      bad(`limits for "${type}" must be an object keyed by host ("claude-code", "codex").`, path);
      continue;
    }
    const entry: SubagentTypeLimits = {};
    for (const [host, hostLimits] of Object.entries(limits)) {
      if (!(HOST_IDS as readonly string[]).includes(host)) {
        const hint = host === 'claude' ? ' Did you mean "claude-code"?' : '';
        bad(`limits for "${type}" name unknown host "${host}".${hint}`, path);
        continue;
      }
      if (!isRecord(hostLimits)) {
        bad(`limits for "${type}" on ${host} must be { "deny": [...] }.`, path);
        continue;
      }
      for (const key of Object.keys(hostLimits)) {
        if (key !== 'deny') bad(`limits for "${type}" on ${host} have unknown key "${key}"; only "deny" is read.`, path);
      }
      const deny = hostLimits.deny;
      if (deny !== undefined && (!Array.isArray(deny) || !deny.every((p) => typeof p === 'string' && p.trim() !== ''))) {
        bad(`"deny" for "${type}" on ${host} must be a list of tool names or patterns.`, path);
        continue;
      }
      entry[host as HostId] = deny === undefined ? {} : { deny: deny as string[] };
    }
    out[type] = entry;
  }
  return { declaration: { types: out }, findings };
}

/**
 * Reads a layer's declaration from `subagents.json` in its folder. A layer object that already
 * carries a `subagents` field (requested from core as an inline LayerContent field) is used
 * instead, so this keeps working once the loader reads it.
 */
export async function readLayerDeclaration(layer: LoadedLayer): Promise<{ declaration?: SubagentDeclaration; findings: Finding[] }> {
  const inline = (layer as LoadedLayer & { subagents?: unknown }).subagents;
  if (inline !== undefined) return parseDeclaration(inline, layer.name);
  let text: string;
  try {
    text = await readFile(join(layer.dir, SUBAGENTS_FILENAME), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { findings: [] };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      findings: [
        {
          severity: 'hard',
          code: 'subagent-limits-invalid',
          message: `${layer.name}: ${SUBAGENTS_FILENAME} is not valid JSON: ${(error as Error).message}`,
          layer: layer.name,
          path: SUBAGENTS_FILENAME,
        },
      ],
    };
  }
  return parseDeclaration(parsed, layer.name);
}

/** Union in wearing order. Pure. */
export function mergeDeclarations(layers: readonly { layer: string; declaration: SubagentDeclaration }[]): MergedSubagentLimits {
  const types: Record<HostId, Record<string, string[]>> = { 'claude-code': {}, codex: {} };
  const sources: Record<HostId, Record<string, { pattern: string; layer: string }[]>> = { 'claude-code': {}, codex: {} };
  const declaredBy: string[] = [];
  for (const { layer, declaration } of layers) {
    if (Object.keys(declaration.types).length === 0) continue;
    declaredBy.push(layer);
    for (const [type, limits] of Object.entries(declaration.types)) {
      for (const host of HOST_IDS) {
        // Object.hasOwn: a type named "constructor" or "__proto__" must not hit the prototype.
        if (!Object.hasOwn(types[host], type)) {
          Object.defineProperty(types[host], type, { value: [], enumerable: true, writable: true, configurable: true });
          Object.defineProperty(sources[host], type, { value: [], enumerable: true, writable: true, configurable: true });
        }
        const list = types[host][type]!;
        for (const pattern of limits[host]?.deny ?? []) {
          if (!list.includes(pattern)) {
            list.push(pattern);
            sources[host][type]!.push({ pattern, layer });
          }
        }
      }
    }
  }
  return { declaredBy, types, sources };
}

/** Reads and merges every layer of a profile. */
export async function collectSubagentLimits(layers: readonly LoadedLayer[]): Promise<{ merged: MergedSubagentLimits; findings: Finding[] }> {
  const findings: Finding[] = [];
  const declared: { layer: string; declaration: SubagentDeclaration }[] = [];
  for (const layer of layers) {
    const read = await readLayerDeclaration(layer);
    findings.push(...read.findings);
    if (read.declaration) declared.push({ layer: layer.name, declaration: read.declaration });
  }
  return { merged: mergeDeclarations(declared), findings };
}
