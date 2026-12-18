import assert from 'node:assert/strict';
import { access, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { runCli } from '../lib/cli.js';
import { makeRepository, makeTemp } from './helpers.js';

function capture() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { write: (chunk) => { stderr += chunk; } },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

async function exists(candidate) {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

test('CLI help and version return zero without needing a URL', async () => {
  const help = capture();
  assert.equal(await runCli(['--help'], help.io), 0);
  assert.match(help.stdout(), /^Usage: git install <url> \[options\]/);
  assert.match(help.stdout(), /--rm <patterns>/);
  assert.equal(help.stderr(), '');

  const version = capture();
  assert.equal(await runCli(['--version'], version.io), 0);
  assert.equal(version.stdout(), '0.2.0\n');
});

test('CLI usage errors return two and explain the mistake', async () => {
  const missing = capture();
  assert.equal(await runCli([], missing.io), 2);
  assert.match(missing.stderr(), /repository URL is required/);
  assert.match(missing.stderr(), /git install -h/);
  assert.equal(missing.stdout(), '');

  const badRm = capture();
  assert.equal(await runCli(['https://github.com/a/b', '--rm', '["broken"'], badRm.io), 2);
  assert.match(badRm.stderr(), /not valid JSON/);
});

test('CLI installs a repository, applies rm, and supports JSON output', async (t) => {
  const repo = await makeRepository({
    files: {
      'README.md': 'hello\n',
      'nested/keep.txt': 'keep\n',
      'xx/remove.txt': 'remove\n',
      'ab': 'remove\n',
    },
    extraBranches: {
      dev: { files: { 'README.md': 'dev\n', 'dev.txt': 'dev\n' } },
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const human = capture();
  const code = await runCli(
    [repo.url, '--branch', 'dev', '--folder', 'out', '--rm', '["xx","ab"]'],
    { ...human.io, cwd },
  );
  assert.equal(code, 0);
  assert.match(human.stdout(), /Installed file:.*@dev into .*out/);
  assert.match(human.stdout(), /3 files installed; 3 paths removed/);
  assert.match(human.stdout(), /Removed: \.git, ab, xx/);
  assert.equal(human.stderr(), '');
  assert.equal(await exists(path.join(cwd, 'out/.git')), false);
  assert.equal(await exists(path.join(cwd, 'out/xx')), false);
  assert.equal(await exists(path.join(cwd, 'out/ab')), false);
  assert.equal(await exists(path.join(cwd, 'out/dev.txt')), true);

  const machine = capture();
  const jsonCode = await runCli(
    [repo.url, '--folder', 'json-out', '--rm', 'nested/keep.txt', '--json'],
    { ...machine.io, cwd },
  );
  assert.equal(jsonCode, 0);
  const parsed = JSON.parse(machine.stdout());
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.destination, path.join(cwd, 'json-out'));
  assert.equal(parsed.fileCount, 3);
  assert.ok(parsed.removed.includes('.git'));
  assert.ok(parsed.removed.includes('nested/keep.txt'));
  assert.ok(!parsed.files.includes('nested/keep.txt'));
  assert.equal(machine.stderr(), '');
});

test('CLI reports clone failures and conflicts with exit code one', async (t) => {
  const repo = await makeRepository({ files: { 'README.md': 'incoming\n' } });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'README.md'), 'local\n', 'utf8');

  const conflict = capture();
  assert.equal(await runCli([repo.url], { ...conflict.io, cwd }), 1);
  assert.match(conflict.stderr(), /Refusing to overwrite existing paths/);
  assert.match(conflict.stderr(), /README\.md/);
  assert.match(conflict.stderr(), /Nothing was written/);
  assert.equal(conflict.stdout(), '');

  const branch = capture();
  assert.equal(await runCli([repo.url, '--branch', 'missing', '--folder', 'elsewhere'], { ...branch.io, cwd }), 1);
  assert.match(branch.stderr(), /Branch "missing" was not found/);
  assert.equal(await exists(path.join(cwd, 'elsewhere')), false);
});
