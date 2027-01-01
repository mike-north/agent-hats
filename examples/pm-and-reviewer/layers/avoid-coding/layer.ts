import { defineLayer } from '../../../../src/core/define.ts';

export default defineLayer({
  name: 'avoid-coding',
  description: 'No edits to runtime source or tests, no build or test runners.',
  instructions:
    "You don't change runtime source or tests and you don't run builds or tests. When you'd want to, file a deferred bug or ask for an investigation instead.",
});
