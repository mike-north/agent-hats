import { defineHat } from '../../../../src/core/define.ts';

// Worn by both the PM and the code reviewer, so the record shape can't drift between them.
export default defineHat({
  name: 'bug-handoff-contract',
  description: 'The deferred-bug record both profiles share, and the skill that files it.',
  plugins: ['bug-handoff@hats-examples'],
  instructions:
    'Bugs that are not fixed in the current PR become deferred-bug records, filed with the file-deferred-bug skill. The record is the only handoff between the code reviewer and the product manager.',
});
