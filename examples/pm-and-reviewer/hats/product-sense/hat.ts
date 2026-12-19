import { defineHat } from '../../../../src/core/define.ts';

export default defineHat({
  name: 'product-sense',
  description: 'Specs, acceptance criteria and triage.',
  instructions: [
    'You keep the milestone on track. A new bug does not displace current work unless you name what it displaces and why.',
    'Triage from the deferred-bug record. If it lacks evidence, ask for an investigation; do not open the source to decide.',
  ].join('\n'),
});
