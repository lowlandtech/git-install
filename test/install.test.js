import assert from 'node:assert/strict';
import { access, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  DestinationConflictError,
  installFromGit,
  pruneCheckout,
} from '../lib/install.js';
import { createMatcher } from '../lib/patterns.js';
import { git, makeRepository, makeTemp, writeFiles } from './helpers.js';

async function exists(candidate) {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function readText(candidate) {
  return (await readFile(candidate, 'utf8')).replaceAll('\r\n', '\n');
}

async function hasGitEntry(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name === '.git') return true;
    if (entry.isDirectory() && await hasGitEntry(path.join(root, entry.name))) return true;
  }
  return false;
}

test('installs the default branch into the current directory, strips git metadata and rm matches', async (t) => {
  const repo = await makeRepository({
    files: {
      'README.md': 'main readme\n',
      'src/index.js': 'export const ok = true;\n',
      'xx/remove.txt': 'remove this directory\n',
      'docs/xx/nested.txt': 'remove this nested directory\n',
      'ab': 'remove this file\n',
      'keep/ab/keep.txt': 'remove this directory at any depth\n',
      'keep/me.txt': 'keep me\n',
      'docs/guide.md': 'remove this root-relative doc\n',
      'docs/nested/guide.md': 'keep this deeper doc\n',
      'test/a.test.js': 'remove test\n',
      '.gitignore': '*.ignored\n',
      '.hidden.tmp': 'remove dotfile\n',
    },
    extraBranches: {
      dev: {
        files: {
          'README.md': 'dev readme\n',
          'dev-only.txt': 'only on dev\n',
        },
      },
    },
  });
  t.after(repo.cleanup);

  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const result = await installFromGit(
    {
      url: repo.url,
      rm: ['xx', 'ab', '*.test.js', 'docs/*.md', '*.tmp'],
    },
    { cwd },
  );

  assert.equal(result.branch, 'main');
  assert.equal(result.destination, cwd);
  assert.deepEqual(
    [...result.files].sort(),
    ['README.md', '.gitignore', 'docs/nested/guide.md', 'keep/me.txt', 'src/index.js'].sort(),
  );
  assert.equal(await readText(path.join(cwd, 'README.md')), 'main readme\n');
  assert.equal(await readText(path.join(cwd, '.gitignore')), '*.ignored\n');
  assert.equal(await readText(path.join(cwd, 'docs/nested/guide.md')), 'keep this deeper doc\n');
  assert.equal(await exists(path.join(cwd, 'xx')), false);
  assert.equal(await exists(path.join(cwd, 'docs/xx')), false);
  assert.equal(await exists(path.join(cwd, 'keep/ab')), false);
  assert.equal(await exists(path.join(cwd, 'docs/guide.md')), false);
  assert.equal(await exists(path.join(cwd, 'test/a.test.js')), false);
  assert.equal(await exists(path.join(cwd, '.hidden.tmp')), false);
  assert.equal(await exists(path.join(cwd, '.git')), false);
  assert.equal(await hasGitEntry(cwd), false);

  assert.equal(result.removed[0], '.git');
  for (const removedPath of ['xx', 'docs/xx', 'ab', 'keep/ab', 'test/a.test.js', 'docs/guide.md', '.hidden.tmp']) {
    assert.ok(result.removed.includes(removedPath), `expected removed list to include ${removedPath}`);
  }
});

test('installs another branch into a new nested destination folder', async (t) => {
  const repo = await makeRepository({
    files: { 'README.md': 'main\n', 'main-only.txt': 'main\n' },
    extraBranches: {
      dev: {
        files: { 'README.md': 'dev\n', 'dev-only.txt': 'dev\n' },
        delete: ['main-only.txt'],
      },
    },
  });
  t.after(repo.cleanup);

  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const result = await installFromGit(
    { url: repo.url, branch: 'dev', folder: 'packages/tool' },
    { cwd },
  );

  const destination = path.join(cwd, 'packages', 'tool');
  assert.equal(result.destination, destination);
  assert.equal(result.branch, 'dev');
  assert.equal(await readText(path.join(destination, 'README.md')), 'dev\n');
  assert.equal(await exists(path.join(destination, 'dev-only.txt')), true);
  assert.equal(await exists(path.join(destination, 'main-only.txt')), false);
  assert.equal(await exists(path.join(destination, '.git')), false);
});

test('removes .git directories and files at every depth without touching .gitignore', async (t) => {
  const root = await makeTemp('git-install-prune-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFiles(root, {
    '.git/HEAD': 'ref: refs/heads/main\n',
    'sub/.git': 'gitdir: ../somewhere\n',
    'sub/nested/.git/config': '[core]\n',
    '.gitignore': 'keep\n',
    'xx/a.txt': 'remove\n',
    'keep.txt': 'keep\n',
  });

  const removed = await pruneCheckout(root, createMatcher(['xx']));

  assert.equal(await exists(path.join(root, '.git')), false);
  assert.equal(await exists(path.join(root, 'sub/.git')), false);
  assert.equal(await exists(path.join(root, 'sub/nested/.git')), false);
  assert.equal(await readText(path.join(root, '.gitignore')), 'keep\n');
  assert.equal(await exists(path.join(root, 'xx')), false);
  assert.equal(await exists(path.join(root, 'keep.txt')), true);
  assert.deepEqual(removed.git.sort(), ['.git', 'sub/.git', 'sub/nested/.git'].sort());
  assert.deepEqual(removed.patterns, ['xx']);
});

test('merges non-conflicting files, refuses conflicts before writing, and supports force', async (t) => {
  const repo = await makeRepository({
    files: { 'README.md': 'incoming\n', 'nested/new.txt': 'nested\n' },
  });
  t.after(repo.cleanup);

  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFiles(cwd, {
    'README.md': 'original\n',
    'existing.txt': 'unrelated\n',
    'nested/existing.txt': 'nested unrelated\n',
  });

  await assert.rejects(
    installFromGit({ url: repo.url, folder: '.', force: false }, { cwd }),
    (error) => error instanceof DestinationConflictError && error.conflicts.join(',') === 'README.md',
  );
  assert.equal(await readText(path.join(cwd, 'README.md')), 'original\n');
  assert.equal(await exists(path.join(cwd, 'nested/new.txt')), false);

  // Excluding README.md makes the merge conflict-free and leaves all existing files alone.
  const merged = await installFromGit(
    { url: repo.url, folder: '.', rm: ['README.md'], force: false },
    { cwd },
  );
  assert.deepEqual(merged.files, ['nested/new.txt']);
  assert.equal(await readText(path.join(cwd, 'README.md')), 'original\n');
  assert.equal(await readText(path.join(cwd, 'nested/existing.txt')), 'nested unrelated\n');
  assert.equal(await readText(path.join(cwd, 'nested/new.txt')), 'nested\n');

  const forced = await installFromGit({ url: repo.url, folder: '.', force: true }, { cwd });
  assert.deepEqual([...forced.overwritten].sort(), ['README.md', 'nested/new.txt'].sort());
  assert.equal(await readText(path.join(cwd, 'README.md')), 'incoming\n');
  assert.equal(await readText(path.join(cwd, 'existing.txt')), 'unrelated\n');
});

test('keeps the destination repository metadata when installing into an existing Git project', async (t) => {
  const repo = await makeRepository({ files: { 'added.txt': 'added\n' } });
  t.after(repo.cleanup);

  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await git(cwd, ['init', '-b', 'main']);
  await writeFiles(cwd, { 'project.txt': 'mine\n' });

  await installFromGit({ url: repo.url, folder: '.' }, { cwd });

  assert.equal(await exists(path.join(cwd, '.git')), true);
  assert.equal((await stat(path.join(cwd, '.git'))).isDirectory(), true);
  assert.equal(await readText(path.join(cwd, 'added.txt')), 'added\n');
  assert.equal(await readText(path.join(cwd, 'project.txt')), 'mine\n');
});

test('force mode handles file-versus-directory conflicts and restores both on rollback', async (t) => {
  const repo = await makeRepository({
    files: {
      'bar/inner.txt': 'incoming inside a directory\n',
      'foo': 'incoming file replacing a directory\n',
    },
  });
  t.after(repo.cleanup);

  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFiles(cwd, {
    'bar': 'original file replacing an incoming directory\n',
    'foo/original.txt': 'original directory replacing an incoming file\n',
  });

  await assert.rejects(
    installFromGit({ url: repo.url, folder: '.', force: false }, { cwd }),
    (error) => error instanceof DestinationConflictError
      && error.conflicts.join(',') === 'bar,foo',
  );
  assert.equal((await stat(path.join(cwd, 'bar'))).isFile(), true);
  assert.equal((await stat(path.join(cwd, 'foo'))).isDirectory(), true);

  const installed = await installFromGit({ url: repo.url, folder: '.', force: true }, { cwd });
  assert.deepEqual([...installed.overwritten].sort(), ['bar', 'foo']);
  assert.equal((await stat(path.join(cwd, 'bar'))).isDirectory(), true);
  assert.equal(await readText(path.join(cwd, 'bar/inner.txt')), 'incoming inside a directory\n');
  assert.equal((await stat(path.join(cwd, 'foo'))).isFile(), true);
  assert.equal(await readText(path.join(cwd, 'foo')), 'incoming file replacing a directory\n');

  // Recreate the original layout and force a failure after both replacements.
  await rm(path.join(cwd, 'bar'), { recursive: true, force: true });
  await rm(path.join(cwd, 'foo'), { force: true });
  await writeFiles(cwd, {
    'bar': 'original file replacing an incoming directory\n',
    'foo/original.txt': 'original directory replacing an incoming file\n',
  });

  await assert.rejects(
    installFromGit(
      { url: repo.url, folder: '.', force: true },
      {
        cwd,
        onFileCopied(_relativePath, count) {
          if (count === 2) throw new Error('simulated type-conflict failure');
        },
      },
    ),
    /simulated type-conflict failure/,
  );

  assert.equal((await stat(path.join(cwd, 'bar'))).isFile(), true);
  assert.equal(await readText(path.join(cwd, 'bar')), 'original file replacing an incoming directory\n');
  assert.equal((await stat(path.join(cwd, 'foo'))).isDirectory(), true);
  assert.equal(await readText(path.join(cwd, 'foo/original.txt')), 'original directory replacing an incoming file\n');
  assert.equal(await exists(path.join(cwd, 'foo/bar')), false);
});

test('fails without changing the destination when the branch is missing', async (t) => {
  const repo = await makeRepository({ files: { 'main.txt': 'main\n' } });
  t.after(repo.cleanup);

  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'keep.txt'), 'keep\n', 'utf8');

  await assert.rejects(
    installFromGit({ url: repo.url, branch: 'does-not-exist', folder: '.' }, { cwd }),
    /Branch "does-not-exist" was not found/,
  );
  assert.equal(await readText(path.join(cwd, 'keep.txt')), 'keep\n');
  assert.equal(await exists(path.join(cwd, 'main.txt')), false);
  assert.equal(await exists(path.join(cwd, '.git')), false);
});

test('rolls back newly copied files when copying fails', async (t) => {
  const repo = await makeRepository({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' } });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'existing.txt'), 'existing\n', 'utf8');

  await assert.rejects(
    installFromGit(
      { url: repo.url, folder: 'out' },
      {
        cwd,
        onFileCopied(_relativePath, count) {
          if (count === 2) throw new Error('simulated copy failure');
        },
      },
    ),
    /simulated copy failure/,
  );

  assert.equal(await readText(path.join(cwd, 'existing.txt')), 'existing\n');
  assert.equal(await exists(path.join(cwd, 'out/a.txt')), false);
  assert.equal(await exists(path.join(cwd, 'out/b.txt')), false);
  assert.equal(await exists(path.join(cwd, 'out/c.txt')), false);
});

test('force mode restores overwritten conflicts and removes partial copies after a failed copy', async (t) => {
  const repo = await makeRepository({ files: { 'a.txt': 'incoming a\n', 'b.txt': 'incoming b\n' } });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFiles(cwd, { 'a.txt': 'original a\n', 'unrelated.txt': 'unrelated\n' });

  await assert.rejects(
    installFromGit(
      { url: repo.url, folder: '.', force: true },
      {
        cwd,
        onFileCopied(_relativePath, count) {
          if (count === 2) throw new Error('simulated forced-copy failure');
        },
      },
    ),
    /simulated forced-copy failure/,
  );

  assert.equal(await readText(path.join(cwd, 'a.txt')), 'original a\n');
  assert.equal(await readText(path.join(cwd, 'unrelated.txt')), 'unrelated\n');
  assert.equal(await exists(path.join(cwd, 'b.txt')), false);
});

test('abort signal prevents destination changes', async (t) => {
  const repo = await makeRepository({ files: { 'a.txt': 'a\n' } });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    installFromGit({ url: repo.url, folder: '.' }, { cwd, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
  assert.equal(await exists(path.join(cwd, 'a.txt')), false);
});

test('rejects an invalid destination root file without modifying it', async (t) => {
  const repo = await makeRepository({ files: { 'a.txt': 'a\n' } });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, 'not-a-folder'), 'file\n', 'utf8');

  await assert.rejects(
    installFromGit({ url: repo.url, folder: 'not-a-folder' }, { cwd }),
    /exists and is not an ordinary directory/,
  );
  assert.equal(await readText(path.join(cwd, 'not-a-folder')), 'file\n');
});
