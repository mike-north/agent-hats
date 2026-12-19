import type { BuildContributor } from '../../types.ts';
import { generateSubagentGuard } from './generate.ts';
import { collectSubagentLimits } from './limits.ts';

export interface SubagentGuardOptions {
  /** Also install the payload capture hook, to refresh contract fixtures after a host upgrade. */
  capture?: boolean;
}

/**
 * Pass to compile({ contributors }). For each built host, reads every layer's subagents.json,
 * and when any layer declares subagent types, adds the guard script, its rules file and a
 * PreToolUse hook on every tool. Invalid declarations and layers that disable hooks are hard
 * findings, so a profile never builds with its limits quietly missing.
 */
export function createSubagentGuardContributor(options: SubagentGuardOptions = {}): BuildContributor {
  return {
    name: 'subagent-guard',
    async contribute(ctx) {
      const { merged, findings } = await collectSubagentLimits(ctx.profile.layers);
      const result = generateSubagentGuard({
        host: ctx.host,
        profile: ctx.profile.name,
        inputsHash: ctx.profile.inputsHash,
        merged,
        layers: ctx.profile.layers,
        capture: options.capture ?? false,
      });
      return { ...result, findings: [...findings.map((f) => ({ ...f, host: f.host ?? ctx.host })), ...(result.findings ?? [])] };
    },
  };
}
