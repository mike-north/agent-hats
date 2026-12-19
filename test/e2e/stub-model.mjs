#!/usr/bin/env node
/**
 * A scripted model server for end-to-end tests. Speaks just enough of the Anthropic Messages API
 * (Claude Code, via ANTHROPIC_BASE_URL) and the OpenAI Responses API (Codex, via a custom
 * model_provider) to drive a session through tool calls. No credentials, no network.
 *
 * The script is in the prompt: a user message holding `E2E {"steps": [...]}`. Steps:
 *   { "bash": "<command>" }                         run a shell command
 *   { "spawn": "<agent type>", "task": { steps } }  start a subagent whose prompt is `E2E <task>`
 * The server answers step N once N tool results follow the script message, then ends the turn
 * with `E2E DONE` and the tool outputs it saw. Requests without tools (titles, summaries) get "ok".
 *
 * Every request is appended to the log file as one JSON line: { api, model, body }.
 *
 *   node stub-model.mjs <log.jsonl> [port]     prints `listening <port>` once ready
 */
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const [logFile, portArg] = process.argv.slice(2);
if (!logFile) {
  process.stderr.write('usage: stub-model.mjs <log.jsonl> [port]\n');
  process.exit(2);
}

const SCRIPT = /E2E (\{[\s\S]*\})/;

function findScript(texts) {
  for (let i = texts.length - 1; i >= 0; i--) {
    const m = SCRIPT.exec(texts[i].text);
    if (!m) continue;
    try {
      return { index: texts[i].index, script: JSON.parse(m[1]) };
    } catch {
      // Not our JSON (for example a truncated echo); keep looking.
    }
  }
  return undefined;
}

let seq = 0;
const nextId = (prefix) => `${prefix}_${Date.now().toString(36)}_${++seq}`;

// ---------------------------------------------------------------- Anthropic Messages (Claude Code)

function claudeTexts(messages) {
  const out = [];
  messages.forEach((m, index) => {
    if (m.role !== 'user') return;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
    for (const b of blocks) if (b.type === 'text') out.push({ index, text: b.text });
  });
  return out;
}

function claudeToolOutputs(messages, after) {
  const outputs = [];
  messages.forEach((m, index) => {
    if (index <= after || m.role !== 'user' || typeof m.content === 'string') return;
    for (const b of m.content ?? []) {
      if (b.type !== 'tool_result') continue;
      const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text ?? '').join('');
      outputs.push({ isError: !!b.is_error, text });
    }
  });
  return outputs;
}

function claudeReply(body) {
  const tools = new Set((body.tools ?? []).map((t) => t.name));
  const found = tools.has('Bash') ? findScript(claudeTexts(body.messages ?? [])) : undefined;
  if (!found) return { text: 'ok' };
  const outputs = claudeToolOutputs(body.messages, found.index);
  const step = found.script.steps?.[outputs.length];
  if (!step) return { text: `E2E DONE ${JSON.stringify(outputs)}` };
  if (step.bash !== undefined) return { tool: { name: 'Bash', input: { command: step.bash, description: 'e2e step' } } };
  if (step.spawn !== undefined) {
    const agentTool = tools.has('Agent') ? 'Agent' : 'Task';
    return { tool: { name: agentTool, input: { subagent_type: step.spawn, description: 'e2e subagent', prompt: `E2E ${JSON.stringify(step.task ?? { steps: [] })}`, run_in_background: false } } };
  }
  return { text: `E2E BAD STEP ${JSON.stringify(step)}` };
}

function sendClaude(res, body, reply) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send('message_start', {
    message: { id: nextId('msg'), type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
  });
  if (reply.tool) {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: nextId('toolu'), name: reply.tool.name, input: {} } });
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.tool.input) } });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.text } });
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: reply.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
  send('message_stop', {});
  res.end();
}

// ---------------------------------------------------------------- OpenAI Responses (Codex)

/** User messages, and messages from other agents (a subagent's task arrives as an agent_message). */
function codexTexts(input) {
  const out = [];
  input.forEach((item, index) => {
    if (!((item.type === 'message' && item.role === 'user') || item.type === 'agent_message')) return;
    for (const c of item.content ?? []) {
      const text = typeof c.text === 'string' ? c.text : typeof c.encrypted_content === 'string' ? c.encrypted_content : undefined;
      if (text !== undefined) out.push({ index, text });
    }
  });
  return out;
}

function codexOutputs(input, after) {
  const outputs = [];
  input.forEach((item, index) => {
    if (index <= after) return;
    if (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') return;
    const raw = item.output;
    const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((c) => c.text ?? '').join('') : JSON.stringify(raw);
    outputs.push({ text });
  });
  return outputs;
}

/** Codex tools, flattened to names. Recent Codex sends them as namespaces inside an input item. */
function codexToolNames(body) {
  const names = new Set();
  const visit = (tools, ns) => {
    for (const t of tools ?? []) {
      if (t.type === 'namespace') visit(t.tools, t.name);
      else if (t.name) names.add(ns ? `${ns}.${t.name}` : t.name);
    }
  };
  visit(body.tools);
  for (const item of body.input ?? []) if (item.type === 'additional_tools') visit(item.tools);
  return names;
}

function codexReply(body) {
  const input = body.input ?? [];
  const tools = codexToolNames(body);
  const found = tools.size > 0 ? findScript(codexTexts(input)) : undefined;
  if (!found) return { text: 'ok' };
  // Codex needs two calls per spawn: spawn_agent, then wait_agent for the subagent to finish.
  const expanded = [];
  for (const step of found.script.steps ?? []) {
    expanded.push(step);
    if (step.spawn !== undefined) expanded.push({ wait: true });
  }
  const outputs = codexOutputs(input, found.index);
  const step = expanded[outputs.length];
  if (!step) return { text: `E2E DONE ${JSON.stringify(outputs)}` };
  if (step.bash !== undefined) {
    if (tools.has('functions.exec')) {
      // Code mode: shell commands run through the `exec` JavaScript tool.
      const code = `const r = await tools.exec_command({ cmd: ${JSON.stringify(step.bash)} });\ntext(typeof r === 'string' ? r : JSON.stringify(r));`;
      return { custom: { name: 'exec', namespace: 'functions', input: code } };
    }
    const shell = ['exec_command', 'shell_command', 'shell'].find((n) => tools.has(n) || tools.has(`functions.${n}`)) ?? 'shell';
    return { call: { name: shell, args: shell === 'exec_command' ? { cmd: step.bash } : { command: step.bash } } };
  }
  if (step.spawn !== undefined) {
    return {
      call: {
        name: 'spawn_agent',
        namespace: 'collaboration',
        args: { task_name: `e2e_${outputs.length}`, agent_type: step.spawn, fork_turns: 'none', message: `E2E ${JSON.stringify(step.task ?? { steps: [] })}` },
      },
    };
  }
  if (step.wait) return { call: { name: 'wait_agent', namespace: 'collaboration', args: { timeout_ms: 60000 } } };
  return { text: `E2E BAD STEP ${JSON.stringify(step)}` };
}

function sendCodex(res, reply) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  const responseId = nextId('resp');
  let item;
  if (reply.call) {
    item = {
      type: 'function_call',
      id: nextId('fc'),
      call_id: nextId('call'),
      name: reply.call.name,
      ...(reply.call.namespace ? { namespace: reply.call.namespace } : {}),
      arguments: JSON.stringify(reply.call.args),
      status: 'completed',
    };
  } else if (reply.custom) {
    item = { type: 'custom_tool_call', id: nextId('ctc'), call_id: nextId('call'), name: reply.custom.name, ...(reply.custom.namespace ? { namespace: reply.custom.namespace } : {}), input: reply.custom.input, status: 'completed' };
  } else {
    item = { type: 'message', id: nextId('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] };
  }
  send({ type: 'response.created', response: { id: responseId } });
  send({ type: 'response.output_item.added', output_index: 0, item });
  send({ type: 'response.output_item.done', output_index: 0, item });
  send({
    type: 'response.completed',
    response: {
      id: responseId,
      usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 },
    },
  });
  res.end();
}

// ---------------------------------------------------------------- server

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    let body;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { unparsed: raw.slice(0, 2000) };
    }
    const path = (req.url ?? '').split('?')[0];
    const api = path.endsWith('/messages') ? 'anthropic' : path.endsWith('/responses') ? 'openai' : 'other';
    appendFileSync(logFile, `${JSON.stringify({ api, path, model: body.model, body })}\n`);
    try {
      if (api === 'anthropic') return sendClaude(res, body, claudeReply(body));
      if (api === 'openai') return sendCodex(res, codexReply(body));
      if (path.endsWith('/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"input_tokens":10}');
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"type":"not_found","message":"stub"}}');
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'stub_error', message: String(error) } }));
    }
  });
});

server.listen(portArg ? Number(portArg) : 0, '127.0.0.1', () => {
  process.stdout.write(`listening ${server.address().port}\n`);
});
