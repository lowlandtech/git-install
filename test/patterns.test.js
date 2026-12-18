import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createMatcher,
  globToRegExpSource,
  normalizePatterns,
  PatternError,
} from '../lib/patterns.js';

test('normalizes slashes and leading dot-slash, deduplicates, and keeps valid globs', () => {
  assert.deepEqual(
    normalizePatterns(['xx', './xx', '/docs/*.md/', 'cache\\*.tmp']),
    ['xx', 'docs/*.md', 'cache/*.tmp'],
  );
  assert.deepEqual(normalizePatterns([]), []);
});

test('rejects malformed or escaping patterns', () => {
  for (const pattern of ['', '.', '..', './', '/', 'a//b', '../secret', 'a/../b', 'C:/secret', 'a/\0b']) {
    assert.throws(() => normalizePatterns([pattern]), PatternError, JSON.stringify(pattern));
  }
  assert.throws(() => normalizePatterns('xx'), PatternError);
  assert.throws(() => normalizePatterns(['xx', 42]), PatternError);
  assert.throws(() => createMatcher(['[z-a]']), PatternError);
});

test('patterns without a slash match any path segment', () => {
  const matcher = createMatcher(['xx', 'ab', '*.log']);
  assert.equal(matcher('xx'), true);
  assert.equal(matcher('deep/xx'), true);
  assert.equal(matcher('deep/xx/inside.txt'), true);
  assert.equal(matcher('ab/file.txt'), true);
  assert.equal(matcher('notes/error.log'), true);
  assert.equal(matcher('README.md'), false);
});

test('patterns with a slash are anchored at the checkout root', () => {
  const matcher = createMatcher(['docs/*.md', 'cache/[ab]?', 'only/here.txt']);
  assert.equal(matcher('docs/guide.md'), true);
  assert.equal(matcher('docs/nested/guide.md'), false);
  assert.equal(matcher('other/docs/guide.md'), false);
  assert.equal(matcher('cache/a1'), true);
  assert.equal(matcher('deep/cache/a1'), false);
  assert.equal(matcher('only/here.txt'), true);
});

test('double-star patterns cross directories and also match the root', () => {
  const matcher = createMatcher(['**/*.tmp', 'assets/**/generated-*.js', '**/node_modules']);
  assert.equal(matcher('scratch.tmp'), true);
  assert.equal(matcher('a/b/scratch.tmp'), true);
  assert.equal(matcher('assets/generated-a.js'), true);
  assert.equal(matcher('assets/icons/large/generated-a.js'), true);
  assert.equal(matcher('node_modules'), true);
  assert.equal(matcher('packages/web/node_modules'), true);
});

test('question marks and character classes do not cross a slash', () => {
  const matcher = createMatcher(['file?.txt', 'docs/[ab].md', 'docs/[!ab].md']);
  assert.equal(matcher('file1.txt'), true);
  assert.equal(matcher('file12.txt'), false);
  assert.equal(matcher('docs/a.md'), true);
  assert.equal(matcher('docs/b.md'), true);
  assert.equal(matcher('docs/c.md'), true, 'matched by the negated class rule');
  assert.equal(matcher('docs/a.txt'), false);
});

test('regex conversion is anchored and escapes literal syntax', () => {
  assert.equal(globToRegExpSource('a+b.txt'), '^a\\+b\\.txt$');
  const expression = new RegExp(globToRegExpSource('a/**/b'));
  assert.equal(expression.test('a/b'), true);
  assert.equal(expression.test('a/x/y/b'), true);
  assert.equal(expression.test('a/x/y/bc'), false);
});
