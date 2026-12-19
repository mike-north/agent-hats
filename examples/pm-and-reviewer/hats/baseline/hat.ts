import { defineHat } from '../../../../src/core/define.ts';

// Every profile wears this first. It also lists the host built-in subagent types every profile
// keeps, because once any layer declares a subagent type the guard blocks undeclared ones.
export default defineHat({
  name: 'baseline',
  description: 'House style and the subagent types every profile keeps.',
  instructions: [
    'Write in plain sentences. Say what you did and what is left.',
    'When you are unsure whether something is in your remit, say so and ask, rather than guessing.',
  ].join('\n'),
  settings: {
    'claude-code': { cleanupPeriodDays: 30 },
  },
});
