import { defineLayer } from '../../../../src/core/define.ts';

// Every hat wears this first. It also lists the host built-in subagent types every hat
// keeps, because once any layer declares a subagent type the guard blocks undeclared ones.
export default defineLayer({
  name: 'baseline',
  description: 'House style and the subagent types every hat keeps.',
  instructions: [
    'Write in plain sentences. Say what you did and what is left.',
    'When you are unsure whether something is in your remit, say so and ask, rather than guessing.',
  ].join('\n'),
  settings: {
    'claude-code': { cleanupPeriodDays: 30 },
  },
});
