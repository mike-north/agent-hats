import { defineLayer } from '../../../../src/core/define.ts';

// Crawl: one repo layout, written as prose. Walk binds named areas to paths per project.
export default defineLayer({
  name: 'repo-map',
  description: 'Where runtime source, tests, docs and specs live in this repo.',
  instructions: [
    'Areas in this repo:',
    '- runtime-source: src/',
    '- tests: test/',
    '- docs: docs/',
    '- specs: specs/',
    'Name areas by these words when you file or triage a bug.',
  ].join('\n'),
});
