import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

export async function git(directory, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: directory,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

export async function makeTemp(prefix = 'git-install-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, ...relativePath.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
}

async function commitAll(directory, message) {
  await git(directory, ['add', '-A', '--force']);
  await git(directory, ['commit', '-m', message]);
}

/**
 * Build a real repository with a default branch and optional extra branches.
 * extraBranches: { dev: { files, delete: ['old.txt'] } }
 */
export async function makeRepository({ defaultBranch = 'main', files = {}, extraBranches = {} } = {}) {
  const directory = await makeTemp('git-install-repo-');
  await git(directory, ['init', '-b', defaultBranch]);
  await git(directory, ['config', 'user.name', 'Git Install Tests']);
  await git(directory, ['config', 'user.email', 'git-install-tests@example.invalid']);
  await git(directory, ['config', 'commit.gpgsign', 'false']);
  await writeFiles(directory, files);
  await commitAll(directory, 'Initial test fixture');

  for (const [branch, change] of Object.entries(extraBranches)) {
    await git(directory, ['checkout', '-b', branch, defaultBranch]);
    await writeFiles(directory, change.files ?? {});
    for (const relativePath of change.delete ?? []) {
      await unlink(path.join(directory, ...relativePath.split('/')));
    }
    await commitAll(directory, `Test fixture branch ${branch}`);
  }

  await git(directory, ['checkout', defaultBranch]);
  return {
    directory,
    url: pathToFileURL(directory).href,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}
