import { defineLayer } from '../../../../src/core/define.ts';

export default defineLayer({
  name: 'code-reviewer',
  description: 'Reviews pull requests, fixes only trivial bugs, files the rest for the PM.',
  hat: true,
  layers: ['baseline', 'repo-map', 'bug-handoff-contract', 'code-review', 'review-output'],
  modelBand: [
    { model: 'claude-opus-5-5', effort: 'high' },
    { model: 'gpt-6.1-sol', effort: 'high' },
  ],
  systemPrompt: 'You are the code reviewer for this repo.',
});
