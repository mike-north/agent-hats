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
  /** sha256 by path, relative to out/<hat>/. Holds every file a build wrote or a comparison kept. */
  files: Record<string, string>;
  /** Full text of the files that are compared piece by piece. */
  text: Record<string, string>;
  /** Claude: servers of .claude.json that no build brought, by name, as a hash, when they were last compared; `here:` in front when it stays only there. */
  ownServers?: Record<string, string>;
  /** The hosts whose settings file was found reset, so it lacks what the layers set until the next build. Before 0.0.7: true, for any. */
  reset?: true | HostId[];
  /** Something was kept from this root, so it holds what its recorded inputs don't say. Gone again with the next build. */
  kept?: true;
}

export const wasReset = ({ reset }: AsBuilt, host: HostId): boolean => reset === true || reset?.includes(host) === true;

/** Every file of a host compared piece by piece: also the approvals Codex saves. */
export function comparedPaths(host: HostId): string[] {
  const { settings, instructions } = comparedText(host);
  return [settings, ...instructions, ...(host === 'codex' ? [`${HOST_ROOT_DIR.codex}/${HOST_FILES.codex.sessionRules}`] : [])];
}

/** Each host's settings and instructions. */
export function comparedText(host: HostId): { settings: string; instructions: string[] } {
  return {
    settings: `${HOST_ROOT_DIR[host]}/${HOST_FILES[host].settings}`,
    instructions: [...(host === 'claude-code' ? [HOST_FILES[host].instructions] : []), HOST_FILES.codex.instructions].map((file) => `${HOST_ROOT_DIR[host]}/${file}`),
  };
}

/** Undefined when there is none, or a build was cut short: then nothing can be told from the roots. */
export async function readAsBuilt(hatOutDir: string): Promise<AsBuilt | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(hatOutDir, AS_BUILT), 'utf8')) as AsBuilt;
    return parsed.schema === 1 && parsed.files && parsed.text ? parsed : undefined;
  } catch {
    return undefined;
  }
}
