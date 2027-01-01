import { defineLayer } from '../../../../src/core/define.ts';

export default defineLayer({
  name: 'code-review',
  description: 'Reviews pull requests; delegates deep reads to a read-only reviewer subagent.',
  plugins: ['review-kit@hats-examples'],
  instructions: [
    'Review the diff with the review-checklist skill.',
    'For a deep read of one file, hand it to the reviewer subagent. It reads; it never runs commands or edits.',
    'Fix a bug in the PR only when it is trivial: it touches files the PR already changes and stays under 10 changed lines. Otherwise file it.',
  ].join('\n'),
});
