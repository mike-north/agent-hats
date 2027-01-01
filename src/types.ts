/**
 * agent-hats shared types.
 *
 * Sibling modules (src/plugins/, src/launcher/, src/sync/, src/hooks/subagent-guard/)
 * code against these. Keep them stable.
 *
 * Vocabulary:
 * - layer: a folder of configuration under layers/. It can build on other layers.
 * - hat: a layer marked `hat: true`, the kind you launch. One hat is worn at a time.
 * - compiled hat: out/<hat>/{.claude,.codex,build.json}, a throwaway cache.
 * - agent: a compiled hat running in a session (launcher's concern).
 */

import type { Omits } from './core/omit.ts';

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

/** Host identity, matching the normalizer's `hostForTarget('claude') -> 'claude-code'`. */
export type HostId = 'claude-code' | 'codex';

export const HOST_IDS: readonly HostId[] = ['claude-code', 'codex'] as const;

/** Folder name of each host's config root inside a compiled hat. */
export const HOST_ROOT_DIR: Readonly<Record<HostId, '.claude' | '.codex'>> = {
  'claude-code': '.claude',
  codex: '.codex',
};

/** Environment variable that points each host at its config root. */
export const HOST_ROOT_ENV: Readonly<Record<HostId, 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'>> = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
};

/** Fixed file names the compiler writes inside each root. Claude's also has an AGENTS.md, which its CLAUDE.md imports. */
export const HOST_FILES = {
  'claude-code': { instructions: 'CLAUDE.md', settings: 'settings.json', outputStylesDir: 'output-styles', rulesDir: 'rules/agent-hats' },
  codex: { instructions: 'AGENTS.md', settings: 'config.toml', rules: 'rules/agent-hats.rules', sessionRules: 'rules/default.rules' },
} as const;

// ---------------------------------------------------------------------------
// Model band
// ---------------------------------------------------------------------------

/**
 * Effort level. Free string on purpose: hosts name levels differently
 * (Claude: low..max, Codex: minimal..xhigh). The harness catalog says which exist.
 */
export type Effort = string;

/**
 * One acceptable (model, effort) pair. `effort` omitted means "the host's default
 * effort for this model", and accepts that model at any effort.
 */
export interface ModelBandEntry {
  model: string;
  effort?: Effort;
}

/** Acceptable pairs in preference order. */
export type ModelBand = readonly ModelBandEntry[];

// ---------------------------------------------------------------------------
// Harness catalog (hand-kept data with evidence)
// ---------------------------------------------------------------------------

export interface CatalogModel {
  /** Model id as written into the host's settings (`model`). */
  id: string;
  /** Effort levels the host offers for this model. Empty means the host takes no effort setting. */
  efforts: readonly Effort[];
  /** Where the fact came from ("docs URL", "observed in Codex 0.178", "unverified"). */
  evidence: string;
}

export interface HarnessCatalogEntry {
  host: HostId;
  models: readonly CatalogModel[];
  /** Free-form notes, for people. */
  notes?: string;
}

export interface HarnessCatalog {
  schema: 1;
  hosts: Readonly<Record<HostId, HarnessCatalogEntry>>;
}

// ---------------------------------------------------------------------------
// Layers, hats included
// ---------------------------------------------------------------------------

/** `<plugin>@<marketplace>`, for example `"code-review@my-plugins"`. */
export type PluginRefString = `${string}@${string}`;

export interface PluginRef {
  plugin: string;
  marketplace: string;
  /** The string as written in the layer. */
  raw: string;
}

/** Claude Code permission lists, as in settings.json `permissions`. Concatenated as-is. */
export interface ClaudePermissions {
  allow?: readonly string[];
  ask?: readonly string[];
  deny?: readonly string[];
}

/** Settings fragments, each in its host's own format. */
export interface SettingsFragments {
  /** A settings.json fragment (JSON object). */
  'claude-code'?: Readonly<Record<string, unknown>>;
  /** A config.toml fragment, as a parsed object or as TOML text. */
  codex?: Readonly<Record<string, unknown>> | string;
}

/** Approval / permission rules, each in its host's own format. Concatenated, never flattened. */
export interface PermissionFragments {
  'claude-code'?: ClaudePermissions;
  /** Codex execpolicy rules text (Starlark `prefix_rule(...)` lines), written to rules/agent-hats.rules. */
  codex?: string;
}

/** Instruction text. A plain string is shared by every host (AGENTS.md); the object form adds text for one host alone. */
export type InstructionsInput =
  | string
  | {
      shared?: string;
      'claude-code'?: string;
      codex?: string;
    };

/**
 * What a layer may hold.
 *
 * File conventions inside a layer's folder, read in addition to the inline fields
 * (inline text comes first, then the file):
 * - AGENTS.md for every host, CLAUDE.md and AGENTS.codex.md for one alone
 * - settings.claude-code.json, settings.codex.toml
 * - permissions.claude-code.json ({allow, ask, deny}), rules.codex.rules
 * - system-prompt.md, system-prompt.claude-code.md, system-prompt.codex.md
 * - subagents.json (read by src/hooks/subagent-guard/)
 * - rules/**\/*.md, in Claude Code's rules format (optional `paths` frontmatter)
 *
 * src/content/ puts these where a person's own would be in the host's root; the core loader doesn't
 * read them: skills/, agents/, commands/, hooks/, scripts/, .mcp.json.
 *
 * plugins/<name>/ holds whole plugins that belong to the layer. src/plugins/ installs each under its
 * own name.
 */
export interface LayerContent {
  /** Plugin references at aipm marketplaces. Resolved and installed by src/plugins/. */
  plugins?: readonly PluginRefString[];
  instructions?: InstructionsInput;
  settings?: SettingsFragments;
  permissions?: PermissionFragments;
  /**
   * The models and efforts to accept, in preference order. The band of the layer nearest to the session
   * counts: the hat's own, else that of the last layer, in wearing order, that has one. Without any, every model is accepted.
   */
  modelBand?: ModelBand;
  /**
   * Text added to the host's system prompt (Claude: a custom output style in the root;
   * Codex: `developer_instructions` in config.toml). Additive on both hosts.
   */
  systemPrompt?: InstructionsInput;
  /** Per-subagent limits, raw; validated by src/hooks/subagent-guard/. Same shape as subagents.json. */
  subagents?: unknown;
  /**
   * Claude only: this layer's sessions need Remote Control (steering them from claude.ai or the
   * Claude app). Default false. One layer saying true is enough for the hat.
   *
   * It costs sign-ins. Remote Control only works with a `/login` sign-in, and Claude Code keeps one
   * per config folder, so you sign in separately for each hat, account and machine, and again when a sign-in
   * expires. In return the
   * hat can use `hats run --account`. It states a need: it doesn't start Remote Control.
   */
  remoteControl?: boolean;
  /**
   * Claude only: keep Claude Code's built-in software engineering instructions alongside the
   * hat's system prompt (output style `keep-coding-instructions`). The last layer to say decides. Default true.
   */
  keepCodingInstructions?: boolean;
}

/** One entry of a list in a host's settings, such as a hook: where the list is, and the entry as it is written. */
export interface OmitEntry {
  at: readonly string[];
  value: unknown;
}

/**
 * What a layer leaves out of the layers it builds on. Each item is named as the host names it; a rules
 * file by its path under rules/, a plugin or marketplace as in settings (`name@marketplace`, `marketplace`).
 */
export interface OmitInput {
  skills?: readonly string[];
  agents?: readonly string[];
  commands?: readonly string[];
  mcpServers?: readonly string[];
  plugins?: readonly string[];
  marketplaces?: readonly string[];
  rules?: readonly string[];
  /** Names of layers whose instructions to leave out. */
  instructions?: readonly string[];
  /** Rules as they are written. */
  permissions?: { 'claude-code'?: ClaudePermissions; codex?: readonly string[] };
  /** Paths of keys, such as `['env', 'NAME']`. */
  settings?: Readonly<Partial<Record<HostId, readonly (readonly string[])[]>>>;
  /** Hooks, and entries of any other list. */
  entries?: Readonly<Partial<Record<HostId, readonly OmitEntry[]>>>;
}

export interface LayerDefinition extends LayerContent {
  /** Must equal the layer's folder name under layers/. */
  name: string;
  description?: string;
  /** Marks a hat: a layer you can launch. Default false, a layer that others build on. */
  hat?: boolean;
  /**
   * The layers this one builds on, hats included, in wearing order. Each comes with what it builds on
   * in turn, and is put on once. Convention: `baseline` first.
   */
  layers?: readonly string[];
  /** What to leave out of those layers. What sessions removed is in omit.local.json beside it, in the same form. */
  omit?: OmitInput;
}

/** Optional repo-level config: `hats.config.{ts,mjs,js,json}` at the hats repo root. */
export interface HatsRepoConfig {
  /** Marketplace name -> source. Read by src/plugins/. */
  marketplaces?: Readonly<Record<string, MarketplaceSource>>;
  /**
   * Where hat sessions are kept: `separate` (default, one home for all hats, apart from your
   * own Claude and Codex homes), `shared` (your own homes), or a folder, relative to the hats repo.
   */
  home?: string;
}

export type MarketplaceSource =
  | { kind: 'local'; path: string }
  | { kind: 'git'; url: string; ref?: string };

// ---------------------------------------------------------------------------
// Loaded and resolved forms (what the compiler and contributors see)
// ---------------------------------------------------------------------------

/** Instructions after reading inline text and files, per host. */
export interface ResolvedInstructions {
  shared: string;
  'claude-code': string;
  codex: string;
}

/** One of a layer's rules files. */
export interface RuleFile {
  /** Relative to the layer's rules/ folder, POSIX separators. */
  path: string;
  /** The file as written. */
  content: string;
  /** Other rules files of the layer that it imports, by path. */
  importsRules?: readonly string[];
  /** The text after any frontmatter, trimmed. */
  body: string;
  /** The `paths` patterns that scope it. Absent means it always applies. */
  scope?: readonly string[];
  /** Relative `@file` imports that name a real file. They aren't copied, so the build reports them. */
  imports?: readonly string[];
}

/** A layer after loading: inline fields merged with its files, plugin refs parsed, hashed. */
export interface LoadedLayer {
  /** Its part in this build. `hat`: the hat being built, always last. `layer`: what it builds on, other hats included. */
  kind: 'layer' | 'hat';
  name: string;
  /** Every layer this one builds on, directly or not. Optional so hand-built layers stay valid. */
  below?: readonly string[];
  /** Absolute folder of the layer. */
  dir: string;
  /** sha256 hex over the folder's files (sorted path + bytes). */
  hash: string;
  description?: string;
  plugins: readonly PluginRef[];
  instructions: ResolvedInstructions;
  settings: {
    'claude-code': Readonly<Record<string, unknown>>;
    codex: Readonly<Record<string, unknown>>;
  };
  permissions: {
    'claude-code': Required<ClaudePermissions>;
    codex: string;
  };
  modelBand?: ModelBand;
  /** System prompt text after reading inline text and files, per host. Optional so hand-built layers stay valid. */
  systemPrompt?: ResolvedInstructions;
  /** Inline `subagents`, or the parsed subagents.json when there is no inline value. */
  subagents?: unknown;
  /** Rules files, sorted by path. Optional so hand-built layers stay valid. */
  rules?: readonly RuleFile[];
  /** On the hat being built: the approvals Codex saved in rules/default.rules, put back there as they were. Another layer's are in `permissions`. */
  codexSessionRules?: string;
  /** Settings that came from a session, per host. `settings` has them merged in already. */
  sessionSettings?: Readonly<Partial<Record<HostId, Readonly<Record<string, unknown>>>>>;
  /** `settings` without what came from a session. Only there when `sessionSettings` is. */
  writtenSettings?: LoadedLayer['settings'];
  /** What sessions added to CLAUDE.md or AGENTS.md. It comes after the layer's instructions and isn't a version of its own. */
  addedInstructions?: string;
  /** What it leaves out of the layers below it: the definition's `omit`, then omit.local.json. */
  omits?: readonly OmitInput[];
  /** Its template files, compiled, by the path each stands for. */
  templates?: ReadonlyMap<string, string>;
  /** Set only when the layer needs Remote Control. */
  remoteControl?: true;
  keepCodingInstructions?: boolean;
}

export interface ResolvedHat {
  name: string;
  /** In wearing order: each after everything it builds on, and the hat last. */
  layers: readonly LoadedLayer[];
  /** What layers left out. Core has applied it to what a LoadedLayer holds; a contributor asks about what it reads itself. */
  omits?: Omits;
  /** Settings of lower layers that hats don't get from a layer (src/core/combined.ts). Already out of `layers`. */
  leftOut?: readonly LeftOutSetting[];
  /** Absent means true. */
  keepCodingInstructions?: boolean;
  /** sha256 over: compiler version, catalog hash, every layer hash in order. */
  inputsHash: string;
  repoDir: string;
  repoConfig: HatsRepoConfig;
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

/**
 * hard: the host (or, with no host, the whole hat) is not built.
 * soft: built, but the role-curator agent should look.
 */
export type FindingSeverity = 'hard' | 'soft';

export interface Finding {
  severity: FindingSeverity;
  /** Stable kebab-case code, e.g. `empty-model-band`, `setting-conflict`. */
  code: string;
  message: string;
  /** Absent means the finding is about the whole hat. */
  host?: HostId;
  /** The layer the finding is about. */
  layer?: string;
  /** Settings key path or file path the finding is about. */
  path?: string;
}

// ---------------------------------------------------------------------------
// File changes (same spirit as the normalizer's HostFileChange)
// ---------------------------------------------------------------------------

/**
 * Paths are relative to the compiled hat folder (out/<hat>/), POSIX separators.
 * Changes apply in order. `remove` deletes a file or a whole folder; an absent path is a no-op.
 */
export type FileChange =
  | { type: 'write'; path: string; content: string | Uint8Array; mode?: number }
  | { type: 'remove'; path: string };

// ---------------------------------------------------------------------------
// Contributors: how sibling modules add to a host build without editing core
// ---------------------------------------------------------------------------

export interface ModelChoice {
  model: string;
  effort?: Effort;
}

export interface ContributorContext {
  host: HostId;
  hat: ResolvedHat;
  /** The band entry chosen for this host, or what a session picked instead. Absent when the hat accepts any model. */
  model?: ModelChoice;
  /** Absolute path of out/<hat>/ (may not exist yet; do not write directly). */
  hatOutDir: string;
  /** '.claude' or '.codex'. FileChange paths for this host start with it. */
  rootDir: '.claude' | '.codex';
}

/** Hints the launcher needs that are not files, recorded in build.json per host. */
export interface LaunchHints {
  /** Claude: plugin folders (relative to out/<hat>/) to pass as --plugin-dir. */
  pluginDirs?: readonly string[];
  /** Extra CLI args for the host binary. */
  args?: readonly string[];
  /** Extra env vars. */
  env?: Readonly<Record<string, string>>;
}

/**
 * An input outside the hats repo that a build used, so the launcher can tell when it moved.
 * A contributor reports one for each marketplace it read.
 */
export type ExternalSource =
  | { kind: 'git-marketplace'; name: string; url: string; ref?: string; commit: string }
  | { kind: 'local-marketplace'; name: string; path: string; commit?: string };

export interface ContributorResult {
  changes?: readonly FileChange[];
  /** External inputs used (marketplace commits). Recorded in build.json and checked for freshness. */
  sources?: readonly ExternalSource[];
  /** Host-format settings fragment, merged as the base under every layer (layers win scalars). */
  settings?: Readonly<Record<string, unknown>>;
  /** Extra permission rules, concatenated after the layers' rules. */
  permissions?: PermissionFragments;
  findings?: readonly Finding[];
  launch?: LaunchHints;
}

export interface BuildContributor {
  /** Short id, e.g. 'plugins', 'subagent-guard'. Shown in findings and build.json. */
  name: string;
  contribute(ctx: ContributorContext): ContributorResult | Promise<ContributorResult>;
}

// ---------------------------------------------------------------------------
// Build output: build.json
// ---------------------------------------------------------------------------

export type SkipReason =
  | 'no-acceptable-model' // the host offers no model in the hat's band
  | 'empty-model-band' // the band is an empty list (whole hat)
  | 'hard-finding' // a hard finding for this host (e.g. missing plugin)
  | 'hat-error'; // a hard finding with no host (whole hat)

export type HostBuildStatus =
  | {
      status: 'built';
      root: '.claude' | '.codex';
      /** What a session starts with. Absent when the hat accepts any model; then the settings or the host decide. */
      model?: ModelChoice;
      /** Files the compiler owns inside out/<hat>/, sorted. Anything else in the root is left alone. */
      files: readonly string[];
      launch: LaunchHints;
    }
  | {
      status: 'skipped';
      reason: SkipReason;
      /** One line a person can read, for the launcher's "why is there no build" message. */
      detail: string;
    };

export interface BuildJson {
  schema: 2;
  compiler: { name: 'agent-hats'; version: string };
  hat: string;
  /** Compare with a fresh resolve to decide whether to rebuild (launcher freshness check). */
  inputsHash: string;
  inputs: {
    catalog: string;
    /** In wearing order, the hat itself last. */
    layers: readonly { kind: 'layer' | 'hat'; name: string; hash: string }[];
    /** Marketplaces the contributors read, by name. Not part of inputsHash; checked by checkFreshness. */
    marketplaces: Readonly<Record<string, ExternalSource>>;
  };
  /** The models and efforts the hat accepts. Absent: any. The launcher holds a session to it. */
  effectiveBand?: ModelBand;
  hosts: Readonly<Record<HostId, HostBuildStatus>>;
  /** The layers that need Remote Control (LayerContent.remoteControl). Absent when none does. */
  remoteControl?: readonly string[];
  /** Where each permission rule came from, so the curator can find buried allows. */
  permissionSources: {
    'claude-code': readonly { list: 'allow' | 'ask' | 'deny'; rule: string; layer: string }[];
    codex: readonly { layer: string; lines: number }[];
  };
  /** Settings of lower layers that the hat doesn't get, because layers don't combine them. Absent when there are none. */
  leftOutSettings?: readonly LeftOutSetting[];
  findings: readonly Finding[];
}

export interface LeftOutSetting {
  host: HostId;
  layer: string;
  /** The key, or a table and one key in it: `theme`, `tui.theme`. */
  path: string;
  /** Set when only a session saved it, in a hat this one builds on. The build has no finding for it then. */
  session?: true;
}

/** Name of the build record inside out/<hat>/. */
export const BUILD_JSON = 'build.json';

export interface BuildResult {
  hat: string;
  outDir: string;
  build: BuildJson;
  /** Every change applied (or that would be applied, with dryRun). */
  changes: readonly FileChange[];
  /** True when any hard finding exists. */
  failed: boolean;
  /** Of the hat's own omits, those that matched nothing. */
  unusedOmits?: OmitInput;
  /** What build() first kept from the roots it replaced (src/keep/), as lines to show. */
  kept?: readonly string[];
}
