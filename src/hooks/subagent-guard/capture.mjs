// agent-hats hook payload capture, for the subagent guard's contract test.
//
// A PreToolUse hook that never decides anything: it copies its stdin to a file and exits 0.
// It writes only when AGENT_HATS_HOOK_CAPTURE_DIR is set, so leaving it installed is harmless.
// Usage: node capture.mjs <host>   (host is "claude-code" or "codex")
// Each file holds { host, capturedAt, payload }. Feed the folder to the contract test with
// AGENT_HATS_HOOK_CAPTURES=<dir> pnpm test (see the module README).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

try {
  const dir = process.env.AGENT_HATS_HOOK_CAPTURE_DIR;
  if (dir) {
    const host = process.argv[2] ?? 'unknown';
    const raw = readFileSync(0, 'utf8');
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { unparsed: raw };
    }
    mkdirSync(dir, { recursive: true });
    const name = `${host}-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
    writeFileSync(join(dir, name), `${JSON.stringify({ host, capturedAt: new Date().toISOString(), payload }, null, 2)}\n`);
  }
} catch {
  // Capture must never get in the way of the session.
}
process.exitCode = 0;
