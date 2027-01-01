import { defineLayer } from '../../../../../src/core/define.ts';

export default defineLayer({
  name: 'review-duty',
  description: 'Reviews diffs for correctness.',
  instructions: 'Review the diff for correctness first, style last.',
  modelBand: [{ model: 'claude-opus-5-5' }, { model: 'gpt-6.1-sol', effort: 'high' }],
});
