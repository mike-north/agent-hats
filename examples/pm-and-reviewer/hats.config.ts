import { defineRepo } from '../../src/core/define.ts';

// One local aipm-shaped marketplace, checked in beside the layers. A git marketplace works the same
// way: { kind: 'git', url: 'https://github.com/<owner>/<marketplace>.git', ref: 'main' }.
export default defineRepo({
  marketplaces: {
    'hats-examples': { kind: 'local', path: './marketplace' },
  },
});
