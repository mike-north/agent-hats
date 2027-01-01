import type { HatsRepoConfig, LayerDefinition } from '../types.ts';

/** Identity helpers for typed layer and repo files (same style as aipm.repo.ts). */
export function defineLayer<const T extends LayerDefinition>(layer: T): T {
  return layer;
}

export function defineRepo<const T extends HatsRepoConfig>(config: T): T {
  return config;
}
