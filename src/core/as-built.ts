/**
 * `as-built.json`: what the compiled roots held when a build finished, or when agent-hats last compared
 * them. src/keep/ compares the roots with it to see what was changed in a session.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostId } from '../types.ts';
import { HOST_FILES, HOST_ROOT_DIR } from '../types.ts';

export const AS_BUILT = 'as-built.json';

export interface AsBuilt {
  schema: 1;
  /** The hats repo the roots were built from. */
  repoDir: string;
  /** sha256 by path, relative to out/<profile>/. Holds every file a build wrote or a comparison kept. */
  files: Record<string, string>;
  /** Full text of the files that are compared piece by piece. */
  text: Record<string, string>;
  /** Claude: servers the session's own .claude.json had, by name, as a hash. */
  mcpServers?: Record<string, string>;
}

/** The files compared piece by piece: each host's settings and instructions. */
export function comparedText(host: HostId): { settings: string; instructions: string } {
  return {
    settings: `${HOST_ROOT_DIR[host]}/${HOST_FILES[host].settings}`,
    instructions: `${HOST_ROOT_DIR[host]}/${HOST_FILES[host].instructions}`,
  };
}

/** Undefined when there is none, or a build was cut short: then nothing can be told from the roots. */
export async function readAsBuilt(profileOutDir: string): Promise<AsBuilt | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(profileOutDir, AS_BUILT), 'utf8')) as AsBuilt;
    return parsed.schema === 1 && parsed.files && parsed.text ? parsed : undefined;
  } catch {
    return undefined;
  }
}
