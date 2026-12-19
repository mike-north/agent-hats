import { defineRepo } from '../../../src/core/define.ts';

export default defineRepo({
  marketplaces: {
    'example-plugins': { kind: 'local', path: '../marketplace' },
  },
});
