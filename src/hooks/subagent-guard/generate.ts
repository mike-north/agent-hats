/**
 * Generates the subagent guard for one host: the script, its rules file, the hook entry for
 * the host's settings, and findings. Pure except for reading the bundled script sources.
 */
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import type { ContributorResult, Finding, HostId, LoadedLayer } from '../../types.ts';
import { HOST_ROOT_DIR, HOST_ROOT_ENV } from '../../types.ts';
import { LOCAL_FILES } from '../../core/load.ts';
import type { MergedSubagentLimits } from './limits.ts';
import type { GuardEvent, GuardRules } from './runtime.mjs';
import { RULES_FILENAME } from './runtime.mjs';

export const GUARD_DIR = 'agent-hats';
export const GUARD_SCRIPT = 'subagent-guard.mjs';
export const CAPTURE_SCRIPT = 'hook-capture.mjs';
/** Seconds. Short on purpose: the script reads one small file and decides. */
export const GUARD_TIMEOUT_SECONDS = 10;

let runtimeSource: string | undefined;
let captureSource: string | undefined;
/** The hook script, exactly as shipped in runtime.mjs. */
export function guardRuntimeSource(): string {
  runtimeSource ??= readFileSync(new URL('./runtime.mjs', import.meta.url), 'utf8');
  return runtimeSource;
}
export function captureRuntimeSource(): string {
  captureSource ??= readFileSync(new URL('./capture.mjs', import.meta.url), 'utf8');
  return captureSource;
}

/**
 * Agent types each host ships with. When the guard is on, these are blocked like any other
 * undeclared type, so a profile that wants them lists them (the baseline hat is the natural
 * place). Used only for a soft finding; not a source of truth.
 */
export const HOST_BUILTIN_AGENT_TYPES: Readonly<Record<HostId, readonly { type: string; evidence: string }[]>> = {
  'claude-code': [
    { type: 'general-purpose', evidence: 'Claude Code docs (subagents); default when no type is given' },
    { type: 'Explore', evidence: 'Claude Code docs (subagents)' },
    { type: 'Plan', evidence: 'Claude Code docs (subagents)' },
    { type: 'statusline-setup', evidence: 'listed by the Agent tool on Claude Code 2.1.353 (agent-hats e2e, Dec 18)' },
    { type: 'claude', evidence: 'listed by the Agent tool on Claude Code 2.1.353 (agent-hats e2e, Dec 18): "catch-all" type' },
  ],
  codex: [
    { type: 'default', evidence: 'observed Dec 18 on Codex 0.178.0: a subagent spawned with no type reports "default"' },
    { type: 'explorer', evidence: 'listed in spawn_agent agent_type roles on Codex 0.179.0 (agent-hats e2e, Dec 18)' },
    { type: 'worker', evidence: 'listed in spawn_agent agent_type roles on Codex 0.179.0 (agent-hats e2e, Dec 18)' },
  ],
};

/** Dropped-field canary defaults (see README). */
export const CANARY_DEFAULTS = { graceSeconds: 45, maxLiveSeconds: 1800 } as const;

/** Hook events the guard registers on, per host. Claude also cleans up on SessionEnd. */
export const GUARD_EVENTS: Readonly<Record<HostId, readonly GuardEvent[]>> = {
  'claude-code': ['PreToolUse', 'SubagentStart', 'SubagentStop', 'SessionEnd'],
  codex: ['PreToolUse', 'SubagentStart', 'SubagentStop'],
};

/**
 * The command the host runs for one event. The env var is set by the launcher; if it is wrong
 * the script is missing and a PreToolUse call is blocked.
 */
export function guardCommand(host: HostId, event: GuardEvent = 'PreToolUse', script = GUARD_SCRIPT): string {
  const base = `node "$${HOST_ROOT_ENV[host]}/${GUARD_DIR}/${script}" ${event}`;
  if (event !== 'PreToolUse') {
    // Recording only: never let a failure block, since a failing SubagentStop can keep a subagent running.
    return host === 'codex' ? `${base} || true` : base;
  }
  // Claude: onFailure "block" covers node missing, a crash and a timeout.
  // Codex documents no fail-closed option, so any non-zero exit is turned into exit 2.
  return host === 'claude-code' ? base : `${base} || exit 2`;
}

/** The settings fragment that registers the guard. Merged under the layers; arrays concatenate. */
export function guardHookSettings(host: HostId): Record<string, unknown> {
  const hooks: Record<string, unknown> = {};
  for (const event of GUARD_EVENTS[host]) {
    const handler: Record<string, unknown> = { type: 'command', command: guardCommand(host, event), timeout: GUARD_TIMEOUT_SECONDS };
    if (host === 'claude-code' && event === 'PreToolUse') handler.onFailure = 'block';
    hooks[event] = [{ matcher: '*', hooks: [handler] }];
  }
  return { hooks };
}

export function buildRules(host: HostId, profile: string, inputsHash: string | undefined, merged: MergedSubagentLimits): GuardRules {
  const types: GuardRules['types'] = {};
  for (const [type, deny] of Object.entries(merged.types[host])) {
    Object.defineProperty(types, type, { value: { deny: [...deny] }, enumerable: true, writable: true, configurable: true });
  }
  const rules: GuardRules = { schema: 1, host, profile, types, canary: { ...CANARY_DEFAULTS } };
  if (inputsHash !== undefined) rules.inputsHash = inputsHash;
  return rules;
}

/** Says which file to edit when a session set it. */
function fromSession(layer: Pick<LoadedLayer, 'sessionSettings'>, host: HostId, read: (settings: Readonly<Record<string, unknown>>) => unknown): string {
  const session = layer.sessionSettings?.[host];
  return session !== undefined && read(session) !== undefined ? ` (a session did; it is in ${LOCAL_FILES[host].settings})` : '';
}

/** A layer that turns hooks off would silently turn the guard off too: that is a hard finding. */
export function hooksDisabledFindings(host: HostId, layers: readonly Pick<LoadedLayer, 'name' | 'settings' | 'sessionSettings'>[]): Finding[] {
  const findings: Finding[] = [];
  for (const layer of layers) {
    const settings = layer.settings[host] as Record<string, unknown>;
    if (host === 'claude-code' && settings.disableAllHooks === true) {
      findings.push({
        severity: 'hard',
        code: 'subagent-guard-hooks-disabled',
        message: `${layer.name} sets disableAllHooks${fromSession(layer, host, (s) => s.disableAllHooks)}, which would switch off the subagent tool limits this profile declares.`,
        host,
        layer: layer.name,
        path: 'disableAllHooks',
      });
    }
    if (host === 'codex') {
      const features = settings.features as Record<string, unknown> | undefined;
      for (const key of ['hooks', 'codex_hooks']) {
        if (features?.[key] === false) {
          findings.push({
            severity: 'hard',
            code: 'subagent-guard-hooks-disabled',
            message: `${layer.name} sets features.${key} = false${fromSession(layer, host, (s) => (s.features as Record<string, unknown> | undefined)?.[key])}, which would switch off the subagent tool limits this profile declares.`,
            host,
            layer: layer.name,
            path: `features.${key}`,
          });
        }
      }
    }
  }
  return findings;
}

export interface GenerateGuardInput {
  host: HostId;
  profile: string;
  inputsHash?: string;
  merged: MergedSubagentLimits;
  layers: readonly Pick<LoadedLayer, 'name' | 'settings' | 'sessionSettings'>[];
  /** Also install the payload capture hook (for refreshing contract fixtures after a host upgrade). */
  capture?: boolean;
}

/** Everything the guard adds to one host build. Returns {} when no layer declares subagent types. */
export function generateSubagentGuard(input: GenerateGuardInput): ContributorResult {
  const { host } = input;
  const rootDir = HOST_ROOT_DIR[host];
  const captureResult = input.capture ? generateCaptureHook(host) : undefined;
  if (input.merged.declaredBy.length === 0) return captureResult ?? {};

  const rules = buildRules(host, input.profile, input.inputsHash, input.merged);
  const findings: Finding[] = [...hooksDisabledFindings(host, input.layers)];

  const undeclared = HOST_BUILTIN_AGENT_TYPES[host].filter((b) => !Object.hasOwn(rules.types, b.type)).map((b) => b.type);
  if (undeclared.length > 0) {
    findings.push({
      severity: 'soft',
      code: 'subagent-guard-builtins-blocked',
      message:
        `Subagent limits are on (declared by ${input.merged.declaredBy.join(', ')}), so undeclared types are blocked. ` +
        `These built-in ${host} types are not declared and will be blocked: ${undeclared.join(', ')}.`,
      host,
      path: 'subagents.json',
    });
  }
  if (host === 'codex') {
    findings.push({
      severity: 'soft',
      code: 'subagent-guard-needs-codex-trust',
      message:
        'Codex skips hooks it has not trusted, and an untrusted guard enforces nothing. Trust it once in /hooks ' +
        '(the command stays the same across rebuilds; the rules live in a data file), or launch with the opt-in hook trust bypass.',
      host,
    });
  }

  const dir = posix.join(rootDir, GUARD_DIR);
  const settings = guardHookSettings(host);
  const changes: NonNullable<ContributorResult['changes']>[number][] = [
    { type: 'write', path: posix.join(dir, GUARD_SCRIPT), content: guardRuntimeSource() },
    { type: 'write', path: posix.join(dir, RULES_FILENAME), content: `${JSON.stringify(rules, null, 2)}\n` },
  ];
  if (captureResult) {
    changes.push(...(captureResult.changes ?? []));
    const ours = settings.hooks as Record<string, unknown[]>;
    for (const [event, groups] of Object.entries((captureResult.settings as { hooks: Record<string, unknown[]> }).hooks)) {
      ours[event] = [...(ours[event] ?? []), ...groups];
    }
  }
  return { changes, settings, findings };
}

/** The capture hook alone: copies PreToolUse and SubagentStart payloads to $AGENT_HATS_HOOK_CAPTURE_DIR when it is set. */
export function generateCaptureHook(host: HostId): ContributorResult {
  const rootDir = HOST_ROOT_DIR[host];
  const base = `node "$${HOST_ROOT_ENV[host]}/${GUARD_DIR}/${CAPTURE_SCRIPT}" ${host}`;
  const command = host === 'codex' ? `${base} || true` : base;
  const group = [{ matcher: '*', hooks: [{ type: 'command', command, timeout: GUARD_TIMEOUT_SECONDS }] }];
  return {
    changes: [{ type: 'write', path: posix.join(rootDir, GUARD_DIR, CAPTURE_SCRIPT), content: captureRuntimeSource() }],
    settings: { hooks: { PreToolUse: group, SubagentStart: group } },
  };
}
