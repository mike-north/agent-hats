import { readFile } from 'node:fs/promises';
import type { CatalogModel, HarnessCatalog, HostId } from '../types.ts';
import { HOST_IDS } from '../types.ts';
import { HatsError } from './errors.ts';
import { canonicalJson, sha256 } from './hash.ts';

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const CLAUDE_EVIDENCE =
  'Claude Code docs, model-config "Adjust effort level" (read Dec 18 2026): Fable models and Opus/Sonnet/Haiku 5.5 take low, medium, high, xhigh, max.';

/**
 * Hand-kept harness catalog. Edit it as hosts change; every model carries its evidence.
 * Pass `--catalog <file.json>` to `hats build` to use another one.
 */
export const DEFAULT_CATALOG: HarnessCatalog = {
  schema: 1,
  hosts: {
    'claude-code': {
      host: 'claude-code',
      notes:
        'Model written to settings.json `model`. Effort low..xhigh goes to `modelSettings.<model>.effortLevel` (a top-level `effortLevel` is ignored in user settings for these models); `max` is not accepted in settings, so it goes to the launcher as CLAUDE_CODE_EFFORT_LEVEL.',
      models: [
        { id: 'claude-fable-5-2', efforts: CLAUDE_EFFORTS, evidence: CLAUDE_EVIDENCE },
        { id: 'claude-opus-5-5', efforts: CLAUDE_EFFORTS, evidence: CLAUDE_EVIDENCE },
        { id: 'claude-sonnet-5-5', efforts: CLAUDE_EFFORTS, evidence: CLAUDE_EVIDENCE },
        { id: 'claude-haiku-5-5', efforts: CLAUDE_EFFORTS, evidence: CLAUDE_EVIDENCE },
      ],
    },
    codex: {
      host: 'codex',
      notes:
        'Model written to config.toml `model`, effort to `model_reasoning_effort`. Codex docs say supported efforts are advertised by each model.',
      models: [
        {
          id: 'gpt-6.1-sol',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          evidence:
            'Model id from the Codex sample config; efforts from the OpenAI model page for gpt-6.1-sol (low, medium default, high, xhigh, max), read Dec 18 2026. Codex says the client may offer fewer.',
        },
      ],
    },
  },
};

export function catalogHash(catalog: HarnessCatalog): string {
  return sha256(canonicalJson(catalog));
}

export function findModel(catalog: HarnessCatalog, host: HostId, model: string): CatalogModel | undefined {
  return catalog.hosts[host].models.find((m) => m.id === model);
}

export async function loadCatalog(file: string): Promise<HarnessCatalog> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new HatsError('catalog-unreadable', `Can't read catalog ${file}: ${(error as Error).message}`, file);
  }
  return validateCatalog(parsed, file);
}

export function validateCatalog(value: unknown, where = 'catalog'): HarnessCatalog {
  const fail = (msg: string): never => {
    throw new HatsError('catalog-invalid', `${where}: ${msg}`, where);
  };
  if (!value || typeof value !== 'object') fail('not an object');
  const v = value as { schema?: unknown; hosts?: unknown };
  if (v.schema !== 1) fail('schema must be 1');
  if (!v.hosts || typeof v.hosts !== 'object') fail('hosts missing');
  const hosts = v.hosts as Record<string, unknown>;
  for (const host of HOST_IDS) {
    const entry = hosts[host] as { host?: unknown; models?: unknown } | undefined;
    if (!entry) fail(`hosts.${host} missing`);
    if (entry!.host !== host) fail(`hosts.${host}.host must be "${host}"`);
    if (!Array.isArray(entry!.models)) fail(`hosts.${host}.models must be an array`);
    for (const [i, m] of (entry!.models as unknown[]).entries()) {
      const model = m as Partial<CatalogModel>;
      if (typeof model.id !== 'string' || !model.id) fail(`hosts.${host}.models[${i}].id must be a string`);
      if (!Array.isArray(model.efforts)) fail(`hosts.${host}.models[${i}].efforts must be an array`);
      if (typeof model.evidence !== 'string') fail(`hosts.${host}.models[${i}].evidence must be a string`);
    }
  }
  return value as HarnessCatalog;
}
