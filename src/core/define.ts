import type { HatDefinition, HatsRepoConfig, ProfileDefinition } from '../types.ts';

/** Identity helpers for typed hat, profile and repo files (same style as aipm.repo.ts). */
export function defineHat<const T extends HatDefinition>(hat: T): T {
  return hat;
}

export function defineProfile<const T extends ProfileDefinition>(profile: T): T {
  return profile;
}

export function defineRepo<const T extends HatsRepoConfig>(config: T): T {
  return config;
}
