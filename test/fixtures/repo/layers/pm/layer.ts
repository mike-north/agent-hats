import { defineLayer } from '../../../../../src/core/define.ts';

export default defineLayer({
  name: 'pm',
  description: 'Product manager.',
  hat: true,
  layers: ['baseline', 'avoid-coding', 'product-manager'],
  modelBand: [
    { model: 'claude-sonnet-5-5', effort: 'medium' },
    { model: 'gpt-6.1-sol', effort: 'medium' },
  ],
  instructions: 'You work for the user on agent-hats.',
  systemPrompt: { shared: 'You are the product manager for agent-hats.', codex: 'Answer in plain prose.' },
  settings: {
    'claude-code': { cleanupPeriodDays: 7 },
    codex: 'model = "ignored-by-band"\n',
  },
});
