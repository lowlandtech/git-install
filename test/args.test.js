import assert from 'node:assert/strict';
import test from 'node:test';

import { parseArgv, UsageError } from '../lib/args.js';

test('applies the documented defaults', () => {
  assert.deepEqual(parseArgv(['https://github.com/acme/example']), {
    url: 'https://github.com/acme/example',
    branch: 'main',
    folder: '.',
    rm: [],
    force: false,
    json: false,
    help: false,
    version: false,
  });
});

test('parses branch, destination folder, rm JSON arrays, plain rm values, and force', () => {
  const options = parseArgv([
    'https://github.com/acme/example',
    '--branch', 'dev',
    '--folder=packages/tool',
    '--rm', '["xx","ab"]',
    '--rm', '*.test.js',
    '--force',
    '--json',
  ]);
  assert.equal(options.branch, 'dev');
  assert.equal(options.folder, 'packages/tool');
  assert.deepEqual(options.rm, ['xx', 'ab', '*.test.js']);
  assert.equal(options.force, true);
  assert.equal(options.json, true);
});

test('supports equals forms and repeated rm flags', () => {
  const options = parseArgv([
    '--branch=release',
    '--folder=out',
    '--rm=one',
    '--rm=["two","three"]',
    'https://github.com/acme/example',
  ]);
  assert.equal(options.url, 'https://github.com/acme/example');
  assert.equal(options.branch, 'release');
  assert.equal(options.folder, 'out');
  assert.deepEqual(options.rm, ['one', 'two', 'three']);
});

test('allows help and version without a URL', () => {
  assert.equal(parseArgv(['--help']).help, true);
  assert.equal(parseArgv(['-v']).version, true);
});

test('rejects missing values, invalid arrays, bad globs, and extra arguments', () => {
  const cases = [
    [],
    ['https://github.com/a/b', '--branch'],
    ['https://github.com/a/b', '--folder'],
    ['https://github.com/a/b', '--rm'],
    ['https://github.com/a/b', '--rm', '["unclosed"'],
    ['https://github.com/a/b', '--rm', '[1,2]'],
    ['https://github.com/a/b', '--rm', '["../escape"]'],
    ['https://github.com/a/b', '--rm', '["[z-a]"]'],
    ['https://github.com/a/b', '--unknown'],
    ['https://github.com/a/b', 'extra'],
    ['https://github.com/a/b', '--branch', '-main'],
    ['https://github.com/a/b', '--rm', '--force'],
  ];
  for (const argv of cases) {
    assert.throws(() => parseArgv(argv), UsageError, JSON.stringify(argv));
  }
});
