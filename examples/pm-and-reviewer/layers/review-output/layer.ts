import { defineLayer } from '../../../../src/core/define.ts';

export default defineLayer({
  name: 'review-output',
  description: 'How review findings are labelled and handed off.',
  instructions: [
    'Every finding gets one label: fixed-in-PR, filed-for-PM, or nit.',
    'You say whether a bug blocks this PR. You never set its priority.',
  ].join('\n'),
});
