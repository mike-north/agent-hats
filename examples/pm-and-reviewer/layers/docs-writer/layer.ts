import { defineLayer } from '../../../../src/core/define.ts';

export default defineLayer({
  name: 'docs-writer',
  description: 'May write docs and specs, code snippets included.',
  instructions: 'You may write and edit docs/ and specs/. Code snippets in docs are fine; implementing is not.',
  // Claude: Edit(path) rules cover every file-editing tool; Write(path) rules are ignored (2.1.353 says so at launch).
  permissions: { 'claude-code': { allow: ['Edit(/docs/**)', 'Edit(/specs/**)'] } },
});
