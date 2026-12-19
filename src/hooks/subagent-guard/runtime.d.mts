/** Types for runtime.mjs, the hook script copied into each compiled root. */

export declare const RULES_FILENAME: 'subagent-guard.rules.json';
export declare const EVENTS: readonly ['PreToolUse', 'SubagentStart', 'SubagentStop', 'SessionEnd'];
export type GuardEvent = (typeof EVENTS)[number];
export type GuardHost = 'claude-code' | 'codex';

export interface GuardTypeRules {
  /** Tool name patterns this agent type may not use. `*` is a wildcard. */
  deny: string[];
}

/** Dropped-field canary settings. Absent means the canary is off. */
export interface GuardCanary {
  /** A subagent may run this long with no call carrying agent_id before field-less calls are blocked. */
  graceSeconds: number;
  /** Records older than this are taken as stale (a stop that was never recorded) and ignored. */
  maxLiveSeconds: number;
}

/** The rules file agent-hats writes next to the script, one per host. */
export interface GuardRules {
  schema: 1;
  host: GuardHost;
  profile: string;
  /** The compiled profile's inputsHash, for people reading the file. */
  inputsHash?: string;
  /** Every agent type the profile allows. A subagent of any other type is blocked outright. */
  types: Record<string, GuardTypeRules>;
  canary?: GuardCanary;
}

export type GuardDecision = { allow: true } | { allow: false; reason: string };
export type GuardClassification = GuardDecision & { caller?: 'main' | 'subagent' };

export interface SessionState {
  proven: boolean;
  live: { agentType?: string; startedAt: number }[];
}

export declare function patternMatches(pattern: string, toolName: string, host: GuardHost): boolean;
export declare function checkRules(rules: unknown): string | undefined;
export declare function classify(input: unknown, rules: unknown): GuardClassification;
export declare function decide(input: unknown, rules: unknown): GuardDecision;
export declare function keyOf(id: string): string;
export declare function stateRoot(env?: Record<string, string | undefined>): string;
export declare function sessionDir(root: string, host: GuardHost, profile: string, sessionId: string): string;
export declare function readSessionState(dir: string): SessionState;
export declare function canaryDecision(state: SessionState, rules: GuardRules, now: number): GuardDecision;
export declare function recordLifecycle(
  event: GuardEvent,
  input: unknown,
  options: { root: string; profile: string; host: GuardHost; now?: number },
): void;
export declare function decideWithState(input: unknown, rules: GuardRules, options: { root: string; now?: number }): GuardDecision;
export declare function main(options: {
  rulesPath: string;
  mode?: string;
  readStdin?: () => string;
  env?: Record<string, string | undefined>;
  now?: number;
}): { code: 0 | 2; stderr: string };
