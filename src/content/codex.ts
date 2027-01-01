/** A layer's subagents, hooks and MCP servers in Codex's own user-level form. */
import { stringify as stringifyToml } from 'smol-toml';
import { isRecord, type AgentItem } from './items.ts';

type Report = (code: string, message: string) => void;

/** An `agents/*.md` file as a Codex agent file (`$CODEX_HOME/agents/<name>.toml`). */
export function codexAgentToml(agent: AgentItem, report: Report): string {
  const dropped = Object.keys(agent.frontmatter).filter((key) => key !== 'name' && key !== 'description');
  if (dropped.length > 0) {
    report(
      'codex-agent-fields-dropped',
      `subagent ${agent.name}: Codex has no equivalent for ${dropped.join(', ')}, so it runs there without ${dropped.length === 1 ? 'it' : 'them'}. Limit its tools with subagents.json`,
    );
  }
  return `${stringifyToml({ name: agent.name, description: String(agent.frontmatter['description']).trim(), developer_instructions: agent.body })}\n`;
}

/** Handler types Codex 0.180 parses. Any other makes it refuse the whole config.toml. */
const CODEX_HOOK_TYPES = new Set(['command', 'mcp_tool', 'prompt', 'agent']);

/** Fields that change when or how a hook runs in Claude Code. Codex ignores fields it doesn't know. */
export const CLAUDE_ONLY_HOOK_FIELDS = ['if', 'once', 'args', 'shell'];

/** Drops hook handlers that would stop Codex from starting. items.ts has checked the shapes. */
export function codexHooks(hooks: Readonly<Record<string, readonly unknown[]>>, report: Report): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const kept = groups.flatMap((group) => {
      if (!isRecord(group) || !Array.isArray(group['hooks'])) return [];
      const handlers = group['hooks'].flatMap((handler: unknown) => {
        if (!isRecord(handler) || !CODEX_HOOK_TYPES.has(String(handler['type']))) {
          report('codex-hook-dropped', `a ${event} hook of type ${isRecord(handler) ? String(handler['type']) : 'unknown'} is left out, because Codex doesn't have that type`);
          return [];
        }
        const ignored = CLAUDE_ONLY_HOOK_FIELDS.filter((key) => handler[key] !== undefined);
        if (ignored.length > 0) report('codex-hook-fields-ignored', `a ${event} hook sets ${ignored.join(', ')}, which Codex ignores, so it runs without ${ignored.length === 1 ? 'it' : 'them'} there`);
        // Codex takes whole seconds only.
        return [typeof handler['timeout'] === 'number' ? { ...handler, timeout: Math.ceil(handler['timeout']) } : handler];
      });
      return handlers.length > 0 ? [{ ...group, hooks: handlers }] : [];
    });
    if (kept.length > 0) out[event] = kept;
  }
  return out;
}

const VARIABLE = /\$\{/;
const WHOLE_VARIABLE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/**
 * One `.mcp.json` server as a `[mcp_servers.<name>]` table, or undefined when Codex can't have it.
 * Codex doesn't expand `${VAR}`, so a variable moves to the field that names one, where there is such a
 * field. `codexRoot` replaces `${CODEX_HOME}`, which items.ts wrote for `${LAYER_ROOT}`.
 */
export function codexMcpServer(name: string, server: Readonly<Record<string, unknown>>, codexRoot: string, report: Report): Record<string, unknown> | undefined {
  const text = (value: unknown): unknown => (typeof value === 'string' ? value.replaceAll('${CODEX_HOME}', codexRoot) : value);
  const out: Record<string, unknown> = {};
  const unexpanded: string[] = [];
  const dropped: string[] = [];
  const plain = (key: string, value: unknown): unknown => {
    const next = text(value);
    if (typeof next === 'string' && VARIABLE.test(next)) unexpanded.push(key);
    return next;
  };
  const type = server['type'];
  if (type !== undefined && type !== 'stdio' && type !== 'http' && type !== 'streamable-http') {
    report('codex-mcp-unsupported', `MCP server ${name} is left out, because Codex has no "${String(type)}" servers`);
    return undefined;
  }
  // Codex refuses its whole config over a field the other kind of server has.
  const fields = typeof server['url'] === 'string' ? ['url', 'headers'] : ['command', 'args', 'env', 'cwd'];
  for (const [key, value] of Object.entries(server)) {
    if (key === 'type') continue;
    if (!fields.includes(key)) dropped.push(key);
    else if (key === 'command' || key === 'url' || key === 'cwd') out[key] = plain(key, value);
    else if (key === 'args' && Array.isArray(value)) out[key] = value.map((arg) => plain(key, arg));
    else if (key === 'env' && isRecord(value)) {
      const env: Record<string, unknown> = {};
      const passed: string[] = [];
      for (const [variable, setting] of Object.entries(value)) {
        if (typeof setting === 'string' && WHOLE_VARIABLE.exec(setting)?.[1] === variable) passed.push(variable);
        else env[variable] = plain(`env.${variable}`, setting);
      }
      if (Object.keys(env).length > 0) out['env'] = env;
      if (passed.length > 0) out['env_vars'] = passed;
    } else if (key === 'headers' && isRecord(value)) {
      const headers: Record<string, unknown> = {};
      const fromEnv: Record<string, string> = {};
      for (const [header, setting] of Object.entries(value)) {
        const bearer = header.toLowerCase() === 'authorization' && typeof setting === 'string' ? /^Bearer (\$\{.+\})$/.exec(setting)?.[1] : undefined;
        const bearerVariable = WHOLE_VARIABLE.exec(bearer ?? '')?.[1];
        const variable = typeof setting === 'string' ? WHOLE_VARIABLE.exec(setting)?.[1] : undefined;
        if (bearerVariable !== undefined) out['bearer_token_env_var'] = bearerVariable;
        else if (variable !== undefined) fromEnv[header] = variable;
        else headers[header] = plain(`headers.${header}`, setting);
      }
      if (Object.keys(headers).length > 0) out['http_headers'] = headers;
      if (Object.keys(fromEnv).length > 0) out['env_http_headers'] = fromEnv;
    }
  }
  if (unexpanded.length > 0) {
    report('codex-mcp-variable', `MCP server ${name}: Codex doesn't expand the variable in ${unexpanded.join(', ')}. Set the server under [mcp_servers.${name}] in settings.codex.toml instead`);
  }
  if (dropped.length > 0) report('codex-mcp-fields-dropped', `MCP server ${name}: ${dropped.join(', ')} not carried to Codex`);
  return out;
}
