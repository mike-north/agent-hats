import { defineHat } from '../../../../../src/core/define.ts';

export default defineHat({
  name: 'baseline',
  description: 'The deliberate starting point every profile wears first.',
  instructions: 'Work in small steps and say what you changed.',
  settings: {
    'claude-code': { cleanupPeriodDays: 30, env: { DISABLE_TELEMETRY: '1' } },
    codex: { approval_policy: 'on-request', sandbox_mode: 'workspace-write' },
  },
  permissions: {
    'claude-code': { deny: ['Read(./.env)', 'Read(./secrets/**)'] },
    codex: 'prefix_rule(pattern = ["rm", "-rf"], decision = "forbidden")',
  },
});
