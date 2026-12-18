import { spawn } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createMatcher, normalizePatterns } from './patterns.js';

const MAX_GIT_OUTPUT = 64 * 1024;
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

export class GitInstallError extends Error {
  constructor(message, { code = 'GIT_INSTALL_FAILED', cause, details } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'GitInstallError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class DestinationConflictError extends GitInstallError {
  constructor(destination, conflicts) {
    const shown = conflicts.slice(0, 12).join(', ');
    const extra = conflicts.length > 12 ? `, and ${conflicts.length - 12} more` : '';
    super(
      `Refusing to overwrite existing paths in "${destination}": ${shown}${extra}. Nothing was written. Use --force to replace conflicting entries.`,
      { code: 'DESTINATION_CONFLICT' },
    );
    this.name = 'DestinationConflictError';
    this.conflicts = conflicts;
  }
}

export class ManifestError extends GitInstallError {
  constructor(message, { cause } = {}) {
    super(`Invalid git-install manifest: ${message}`, { code: 'INVALID_MANIFEST', cause });
    this.name = 'ManifestError';
  }
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePathsByDepth(left, right) {
  return left.split('/').length - right.split('/').length || compareNames(left, right);
}

function isSameOrInside(relativePath, ancestor) {
  return relativePath === ancestor || relativePath.startsWith(`${ancestor}/`);
}

function targetPath(root, relativePath) {
  return path.join(root, ...relativePath.split('/'));
}

function createAbortError(signal) {
  const error = new Error('Installation cancelled.');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  if (signal?.reason !== undefined) error.cause = signal.reason;
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError(signal);
}

/**
 * Remove credentials embedded in an HTTP(S) URL before showing it in output.
 */
export function redactUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '';
      return parsed.toString();
    }
    return url;
  } catch {
    return url.replace(/\/\/[^/@\s]+@/g, '//***@');
  }
}

function captureOutput(current, chunk) {
  const next = current + chunk.toString('utf8');
  return next.length > MAX_GIT_OUTPUT ? next.slice(-MAX_GIT_OUTPUT) : next;
}

function cloneFailure({ url, branch, code, stdout, stderr }) {
  const shownUrl = redactUrl(url);
  const detail = (stderr || stdout || '')
    .replace(ANSI_ESCAPE, '')
    .trim()
    .split(/\r?\n/)
    .slice(-14)
    .join('\n')
    .replaceAll(url, shownUrl);

  let message;
  if (/remote branch .* not found|not found in upstream origin|couldn't find remote ref|could not find remote ref/i.test(detail)) {
    message = `Branch "${branch}" was not found in ${shownUrl}.`;
  } else if (/could not read username|terminal prompts disabled|authentication failed|repository not found|access denied|permission denied/i.test(detail)) {
    message = `Git could not access ${shownUrl}. Check that the repository exists and that your Git credentials allow access.`;
  } else if (/not a git repository|does not appear to be a git repository/i.test(detail)) {
    message = `${shownUrl} does not appear to be a Git repository.`;
  } else if (/could not resolve host|unable to access|failed to connect|could not resolve proxy|timed out/i.test(detail)) {
    message = `Could not reach ${shownUrl}. Check your network connection.`;
  } else {
    message = `Git clone failed while installing ${shownUrl}@${branch}${code === null ? '' : ` (exit code ${code})`}.`;
  }

  if (detail.length > 0) message += `\n${detail}`;
  return new GitInstallError(message, { code: 'CLONE_FAILED', details: detail });
}

function runGitClone({ url, branch, repoDir, gitPath, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(
        gitPath,
        ['clone', '--depth', '1', '--branch', branch, '--no-tags', '--', url, repoDir],
        {
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
    } catch (error) {
      reject(new GitInstallError(`Could not start Git: ${error.message}`, { code: 'GIT_UNAVAILABLE', cause: error }));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (callback) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      callback();
    };

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // The close/error handler reports the final result.
      }
    };

    child.stdout.on('data', (chunk) => {
      stdout = captureOutput(stdout, chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr = captureOutput(stderr, chunk);
    });

    child.on('error', (error) => {
      if (signal?.aborted) {
        finish(() => reject(createAbortError(signal)));
        return;
      }
      if (error.code === 'ENOENT') {
        finish(() => reject(new GitInstallError(
          `Git was not found (${JSON.stringify(gitPath)}). Install Git and make sure it is on PATH.`,
          { code: 'GIT_UNAVAILABLE', cause: error },
        )));
        return;
      }
      finish(() => reject(new GitInstallError(`Could not start Git: ${error.message}`, { code: 'GIT_UNAVAILABLE', cause: error })));
    });

    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(() => reject(createAbortError(signal)));
      } else if (code === 0) {
        finish(resolve);
      } else {
        finish(() => reject(cloneFailure({ url, branch, code, stdout, stderr })));
      }
    });

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function sortedEntries(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.sort((left, right) => compareNames(left.name, right.name));
}

/**
 * Remove every `.git` entry and every matched path from a staged checkout.
 * Symlinks are never followed.
 */
export async function pruneCheckout(repoDir, matcher = () => false) {
  const removed = { git: [], patterns: [] };

  async function visit(directory, relativeDirectory) {
    for (const entry of await sortedEntries(directory)) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const absolutePath = path.join(directory, entry.name);

      if (entry.name === '.git') {
        await fs.rm(absolutePath, { recursive: true, force: true });
        removed.git.push(relativePath);
        continue;
      }

      if (matcher(relativePath)) {
        await fs.rm(absolutePath, { recursive: true, force: true });
        removed.patterns.push(relativePath);
        continue;
      }

      if (entry.isDirectory()) await visit(absolutePath, relativePath);
    }
  }

  await visit(repoDir, '');
  return removed;
}

async function scanPayload(stageRoot) {
  const directories = [];
  const leaves = [];

  async function visit(directory, relativeDirectory) {
    for (const entry of await sortedEntries(directory)) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        directories.push(relativePath);
        await visit(path.join(directory, entry.name), relativePath);
      } else {
        leaves.push(relativePath);
      }
    }
  }

  await visit(stageRoot, '');
  return { directories, leaves };
}

async function lstatIfExists(candidate) {
  try {
    return await fs.lstat(candidate);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function preflightDestination(destination, plan) {
  const rootStat = await lstatIfExists(destination);
  if (rootStat && !rootStat.isDirectory()) {
    throw new GitInstallError(
      `Destination "${destination}" exists and is not an ordinary directory.`,
      { code: 'DESTINATION_NOT_DIRECTORY' },
    );
  }

  const existingDirectories = new Set();
  const rawConflicts = [];

  for (const relativePath of plan.directories) {
    const target = targetPath(destination, relativePath);
    const stat = await lstatIfExists(target);
    if (!stat) continue;
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      existingDirectories.add(relativePath);
    } else {
      rawConflicts.push({ rel: relativePath, target });
    }
  }

  for (const relativePath of plan.leaves) {
    const target = targetPath(destination, relativePath);
    if (await lstatIfExists(target)) rawConflicts.push({ rel: relativePath, target });
  }

  rawConflicts.sort((left, right) => comparePathsByDepth(left.rel, right.rel));
  const conflicts = [];
  for (const conflict of rawConflicts) {
    if (!conflicts.some((parent) => isSameOrInside(conflict.rel, parent.rel))) {
      conflicts.push(conflict);
    }
  }

  return {
    destinationExisted: rootStat !== null,
    existingDirectories,
    conflicts,
  };
}

async function copyRegularFile(source, target) {
  const stat = await fs.lstat(source);
  await fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
  await fs.chmod(target, stat.mode).catch(() => {});
  await fs.utimes(target, stat.atime, stat.mtime).catch(() => {});
}

async function copyLeaf(source, target) {
  const stat = await fs.lstat(source);
  if (stat.isSymbolicLink()) {
    await fs.symlink(await fs.readlink(source), target);
    return;
  }
  if (!stat.isFile()) {
    throw new GitInstallError(
      `Unsupported checkout entry "${source}". Only files, directories, and symbolic links are supported.`,
      { code: 'UNSUPPORTED_ENTRY' },
    );
  }
  await copyRegularFile(source, target);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMarkerId(value, fallback = 'package') {
  const seed = typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : (typeof fallback === 'string' && fallback.trim().length > 0 ? fallback.trim() : 'package');
  const normalized = seed
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80);
  return normalized || 'package';
}

function repoNameFromUrl(url) {
  const leaf = url.replace(/[\\/]+$/g, '').split(/[\\/:]/).filter(Boolean).at(-1) || 'package';
  const withoutGit = leaf.replace(/\.git$/i, '');
  try {
    return decodeURIComponent(withoutGit) || 'package';
  } catch {
    return withoutGit || 'package';
  }
}

function normalizeManifestPath(value, label, { allowRoot = false, destination = false } = {}) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ManifestError(`${label} must be a non-empty relative path.`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw new ManifestError(`${label} contains invalid characters.`);
  }

  let normalized = value.replaceAll('\\', '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+$/g, '');

  if (normalized === '' || normalized === '.') {
    if (allowRoot) return '.';
    throw new ManifestError(`${label} must name a path below the repository root, not the root itself.`);
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new ManifestError(`${label} must be relative, got ${JSON.stringify(value)}.`);
  }

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new ManifestError(`${label} cannot contain empty, "." or ".." path segments.`);
    }
    if (segment.replace(/[. ]+$/g, '').toLowerCase() === '.git') {
      throw new ManifestError(`${label} cannot reference a .git path.`);
    }
  }

  if (destination && /[:*?"<>|]/.test(normalized)) {
    throw new ManifestError(`${label} contains a character that is not portable in a destination path.`);
  }

  return segments.join('/');
}

async function readCheckoutText(repoDir, relativePath, label) {
  const absolutePath = targetPath(repoDir, relativePath);
  const stat = await lstatIfExists(absolutePath);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new ManifestError(`${label} "${relativePath}" must be a regular file inside the repository.`);
  }
  return fs.readFile(absolutePath, 'utf8');
}

function parseManifestJson(text, label) {
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new ManifestError(`${label} is not valid JSON: ${error.message}`, { cause: error });
  }
  if (!isPlainObject(parsed)) {
    throw new ManifestError(`${label} must contain a JSON object.`);
  }
  return parsed;
}

/**
 * Read a repository-owned install manifest. `package.json#gitInstall` wins;
 * `.git-install.json` is the fallback for repositories without a package
 * manifest. Returns null when neither declares installation instructions.
 */
export async function loadInstallManifest(repoDir, url = '') {
  const packageText = await readCheckoutText(repoDir, 'package.json', 'manifest file');
  const packageJson = packageText === null ? null : parseManifestJson(packageText, 'package.json');

  let rawManifest = null;
  let source = null;
  if (packageJson && Object.hasOwn(packageJson, 'gitInstall')) {
    rawManifest = packageJson.gitInstall;
    source = 'package.json#gitInstall';
  } else {
    const standaloneText = await readCheckoutText(repoDir, '.git-install.json', 'manifest file');
    if (standaloneText !== null) {
      rawManifest = parseManifestJson(standaloneText, '.git-install.json');
      source = '.git-install.json';
    }
  }

  if (rawManifest === null) return null;
  if (!isPlainObject(rawManifest)) {
    throw new ManifestError(`${source} must be a JSON object.`);
  }
  if (rawManifest.version !== undefined && rawManifest.version !== 1) {
    throw new ManifestError(`${source}.version must be 1 when present.`);
  }
  if (rawManifest.id !== undefined && typeof rawManifest.id !== 'string') {
    throw new ManifestError(`${source}.id must be a string when present.`);
  }

  const rawMappings = rawManifest.mappings === undefined ? [] : rawManifest.mappings;
  const rawAppends = rawManifest.appends === undefined ? [] : rawManifest.appends;
  if (!Array.isArray(rawMappings)) throw new ManifestError(`${source}.mappings must be an array.`);
  if (!Array.isArray(rawAppends)) throw new ManifestError(`${source}.appends must be an array.`);
  if (rawMappings.length === 0 && rawAppends.length === 0) {
    throw new ManifestError(`${source} must define at least one mapping or append.`);
  }

  const fallbackId = typeof packageJson?.name === 'string' && packageJson.name.trim().length > 0
    ? packageJson.name
    : repoNameFromUrl(url);
  const defaultId = normalizeMarkerId(rawManifest.id, fallbackId);

  const mappings = rawMappings.map((mapping, index) => {
    const label = `${source}.mappings[${index}]`;
    if (!isPlainObject(mapping)) throw new ManifestError(`${label} must be an object.`);
    return {
      from: normalizeManifestPath(mapping.from, `${label}.from`, { allowRoot: true }),
      to: normalizeManifestPath(mapping.to, `${label}.to`, { allowRoot: true, destination: true }),
    };
  });

  const seenMarkerBlocks = new Set();
  const appends = [];
  for (const [index, entry] of rawAppends.entries()) {
    const label = `${source}.appends[${index}]`;
    if (!isPlainObject(entry)) throw new ManifestError(`${label} must be an object.`);
    if (entry.id !== undefined && typeof entry.id !== 'string') {
      throw new ManifestError(`${label}.id must be a string when present.`);
    }

    const to = normalizeManifestPath(entry.to, `${label}.to`, { destination: true });
    const id = normalizeMarkerId(entry.id, defaultId);
    const blockKey = `${to}\0${id}`;
    if (seenMarkerBlocks.has(blockKey)) {
      throw new ManifestError(`${label} reuses the same append target and id ("${to}", "${id}").`);
    }
    seenMarkerBlocks.add(blockKey);

    const hasContent = Object.hasOwn(entry, 'content');
    const hasFrom = Object.hasOwn(entry, 'from');
    if (hasContent === hasFrom) {
      throw new ManifestError(`${label} must define exactly one of "content" or "from".`);
    }

    let content;
    if (hasContent) {
      if (typeof entry.content !== 'string') throw new ManifestError(`${label}.content must be a string.`);
      content = entry.content;
    } else {
      const from = normalizeManifestPath(entry.from, `${label}.from`);
      const snippet = await readCheckoutText(repoDir, from, `${label}.from`);
      if (snippet === null) throw new ManifestError(`${label}.from "${from}" does not exist.`);
      content = snippet;
    }

    content = content.replace(/\r\n?/g, '\n').trim();
    if (content.length === 0) throw new ManifestError(`${label} produces an empty append block.`);
    const markers = appendMarkers(id);
    if (content.includes(markers.start) || content.includes(markers.end)) {
      throw new ManifestError(`${label}.content cannot contain its own managed-block markers.`);
    }
    appends.push({ to, id, content });
  }

  return { id: defaultId, source, mappings, appends };
}

export function appendMarkers(id) {
  return {
    start: `<!-- git-install:${id}:start -->`,
    end: `<!-- git-install:${id}:end -->`,
  };
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

/**
 * Insert or replace one marker-delimited append block. Existing content
 * outside the markers is preserved byte-for-byte.
 */
export function renderManagedAppend(existingText, append) {
  if (existingText !== null && typeof existingText !== 'string') {
    throw new TypeError('existingText must be a string or null.');
  }
  const { start, end } = appendMarkers(append.id);
  const newline = existingText !== null && existingText.includes('\r\n') ? '\r\n' : '\n';
  const block = `${start}${newline}${append.content.replaceAll('\n', newline)}${newline}${end}`;

  if (existingText === null) return `${block}${newline}`;

  const startCount = countOccurrences(existingText, start);
  const endCount = countOccurrences(existingText, end);

  if (startCount === 0 && endCount === 0) {
    if (existingText.length === 0) return `${block}${newline}`;
    let prefix = existingText;
    if (prefix.endsWith(`${newline}${newline}`)) {
      // A blank line is already present before the managed block.
    } else if (prefix.endsWith('\n')) {
      prefix += newline;
    } else {
      prefix += `${newline}${newline}`;
    }
    return `${prefix}${block}${newline}`;
  }

  if (startCount !== 1 || endCount !== 1) {
    throw new GitInstallError(
      `Cannot update the managed append block "${append.id}" in "${append.to}": expected exactly one start and one end marker, found ${startCount} and ${endCount}.`,
      { code: 'APPEND_MARKER_CONFLICT' },
    );
  }

  const startIndex = existingText.indexOf(start);
  const endIndex = existingText.indexOf(end);
  if (endIndex < startIndex + start.length) {
    throw new GitInstallError(
      `Cannot update the managed append block "${append.id}" in "${append.to}": the end marker appears before the start marker.`,
      { code: 'APPEND_MARKER_CONFLICT' },
    );
  }

  return existingText.slice(0, startIndex) + block + existingText.slice(endIndex + end.length);
}

function mappingCollision(label, destinationPath, cause) {
  return new ManifestError(
    `${label} collides at destination path "${destinationPath}" with another mapped path or file.`,
    { cause },
  );
}

async function mergeMappingSource(sourceAbsolute, composedRoot, targetRelative, label) {
  const stat = await fs.lstat(sourceAbsolute);
  const destinationAbsolute = targetRelative ? targetPath(composedRoot, targetRelative) : composedRoot;

  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    try {
      await fs.mkdir(destinationAbsolute, { recursive: true });
    } catch (error) {
      throw mappingCollision(label, targetRelative || '.', error);
    }

    for (const entry of await sortedEntries(sourceAbsolute)) {
      if (entry.name === '.git') continue;
      const childRelative = targetRelative ? `${targetRelative}/${entry.name}` : entry.name;
      await mergeMappingSource(
        path.join(sourceAbsolute, entry.name),
        composedRoot,
        childRelative,
        label,
      );
    }
    return;
  }

  if (!targetRelative) {
    throw new ManifestError(`${label}: a single file cannot be mapped onto the destination root.`);
  }

  try {
    await fs.mkdir(path.dirname(destinationAbsolute), { recursive: true });
    await copyLeaf(sourceAbsolute, destinationAbsolute);
  } catch (error) {
    if (error instanceof GitInstallError) throw error;
    throw mappingCollision(label, targetRelative, error);
  }
}

async function composeMappedPayload(repoDir, composedRoot, mappings) {
  await fs.mkdir(composedRoot, { recursive: true });
  for (const [index, mapping] of mappings.entries()) {
    const sourceAbsolute = targetPath(repoDir, mapping.from);
    if (!await lstatIfExists(sourceAbsolute)) {
      throw new ManifestError(
        `mappings[${index}].from "${mapping.from}" does not exist after --rm exclusions.`,
      );
    }
    await mergeMappingSource(
      sourceAbsolute,
      composedRoot,
      mapping.to === '.' ? '' : mapping.to,
      `mappings[${index}]`,
    );
  }
}

async function preflightAppends(destination, plan, appends) {
  if (appends.length === 0) return;
  const leafSet = new Set(plan.leaves);
  const directorySet = new Set(plan.directories);

  for (const append of appends) {
    const targetRelative = append.to;
    if (leafSet.has(targetRelative) || directorySet.has(targetRelative)) {
      throw new ManifestError(
        `appends target "${targetRelative}" collides with a mapped path at the same destination.`,
      );
    }

    const segments = targetRelative.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const prefix = segments.slice(0, index).join('/');
      if (leafSet.has(prefix)) {
        throw new ManifestError(
          `appends target "${targetRelative}" is inside mapped file "${prefix}".`,
        );
      }
      if (directorySet.has(prefix)) continue;
      const stat = await lstatIfExists(targetPath(destination, prefix));
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
        throw new GitInstallError(
          `Cannot append to "${targetRelative}": "${prefix}" exists in the destination and is not an ordinary directory.`,
          { code: 'APPEND_PATH_CONFLICT' },
        );
      }
    }

    const targetAbsolute = targetPath(destination, targetRelative);
    const stat = await lstatIfExists(targetAbsolute);
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new GitInstallError(
          `Cannot append to "${targetRelative}" because it exists in the destination and is not an ordinary file.`,
          { code: 'APPEND_PATH_CONFLICT' },
        );
      }
      renderManagedAppend(await fs.readFile(targetAbsolute, 'utf8'), append);
    } else {
      renderManagedAppend(null, append);
    }
  }
}

async function copyBackupEntry(source, target) {
  const stat = await fs.lstat(source);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    await fs.cp(source, target, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      dereference: false,
    });
  } else {
    await copyLeaf(source, target);
  }
}

async function rollbackCopy({
  destination,
  plan,
  preflight,
  destinationExisted,
  copiedLeaves,
  backups,
}) {
  const conflictPaths = new Set(backups.map((entry) => entry.rel));
  const underConflict = (relativePath) =>
    [...conflictPaths].some((conflict) => isSameOrInside(relativePath, conflict));

  for (const relativePath of copiedLeaves) {
    if (underConflict(relativePath)) continue;
    await fs.rm(targetPath(destination, relativePath), { force: true });
  }

  const directories = [...plan.directories].sort((left, right) => comparePathsByDepth(right, left));
  for (const relativePath of directories) {
    if (preflight.existingDirectories.has(relativePath) || underConflict(relativePath)) continue;
    try {
      await fs.rmdir(targetPath(destination, relativePath));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }

  for (const entry of backups) {
    await fs.rm(entry.target, { recursive: true, force: true });
    await fs.mkdir(path.dirname(entry.target), { recursive: true });
    await copyBackupEntry(entry.backup, entry.target);
  }

  if (!destinationExisted) {
    try {
      await fs.rmdir(destination);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
}

async function rollbackAppendedFiles(changes) {
  for (let index = changes.length - 1; index >= 0; index -= 1) {
    const change = changes[index];
    if (change.oldRaw === null) {
      await fs.rm(change.target, { force: true });
    } else {
      await fs.writeFile(change.target, change.oldRaw, 'utf8');
    }
  }
}

async function copyIntoDestination({
  stageRoot,
  destination,
  plan,
  preflight,
  backupRoot,
  appendOps = [],
  onFileCopied,
  onFileAppended,
  signal,
}) {
  const { destinationExisted, existingDirectories, conflicts } = preflight;
  const backups = [];
  const copiedLeaves = [];
  const appendedChanges = [];
  let modified = false;

  try {
    for (const conflict of conflicts) {
      const backup = targetPath(backupRoot, conflict.rel);
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await copyBackupEntry(conflict.target, backup);
      backups.push({ ...conflict, backup });
    }

    throwIfAborted(signal);

    if (conflicts.length > 0) {
      modified = true;
      for (const conflict of conflicts) {
        await fs.rm(conflict.target, { recursive: true, force: true });
      }
    }

    modified = true;
    await fs.mkdir(destination, { recursive: true });

    for (const relativePath of plan.directories) {
      throwIfAborted(signal);
      const target = targetPath(destination, relativePath);
      try {
        await fs.mkdir(target);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const stat = await fs.lstat(target);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw new GitInstallError(
            `Destination path "${target}" changed type while installing.`,
            { code: 'DESTINATION_CHANGED', cause: error },
          );
        }
      }
    }

    let copiedCount = 0;
    for (const relativePath of plan.leaves) {
      throwIfAborted(signal);
      // Record the attempt before copying so rollback can remove a partially
      // written target if the copy itself throws.
      copiedLeaves.push(relativePath);
      await copyLeaf(targetPath(stageRoot, relativePath), targetPath(destination, relativePath));
      copiedCount += 1;
      if (onFileCopied) await onFileCopied(relativePath, copiedCount);
    }

    for (const append of appendOps) {
      throwIfAborted(signal);
      const target = targetPath(destination, append.to);
      const prior = await lstatIfExists(target);
      if (prior && (!prior.isFile() || prior.isSymbolicLink())) {
        throw new GitInstallError(
          `Cannot append to "${append.to}" because it exists in the destination and is not an ordinary file.`,
          { code: 'APPEND_PATH_CONFLICT' },
        );
      }

      const oldRaw = prior ? await fs.readFile(target, 'utf8') : null;
      const nextRaw = renderManagedAppend(oldRaw, append);
      if (nextRaw === oldRaw) continue;
      if (!prior) await fs.mkdir(path.dirname(target), { recursive: true });
      // Record the previous content before writing so a failed write, abort,
      // or later copy rollback can restore this file too.
      appendedChanges.push({ target, oldRaw });
      await fs.writeFile(target, nextRaw, 'utf8');
      if (onFileAppended) await onFileAppended(append.to, appendedChanges.length);
    }

    return {
      overwritten: conflicts.map((entry) => entry.rel),
      appended: [...new Set(appendOps.map((entry) => entry.to))],
    };
  } catch (error) {
    if (!modified) throw error;

    try {
      await rollbackAppendedFiles(appendedChanges);
      await rollbackCopy({
        destination,
        plan,
        preflight,
        destinationExisted,
        copiedLeaves,
        backups,
      });
    } catch (rollbackError) {
      const wrapped = new GitInstallError(
        `Installation failed and rollback was incomplete. A backup was kept at "${backupRoot}". `
          + `Rollback error: ${rollbackError.message}. Original error: ${error.message}`,
        { code: 'ROLLBACK_FAILED', cause: error },
      );
      wrapped.keepTemp = true;
      throw wrapped;
    }

    throw error;
  }
}

/**
 * Clone a Git branch, remove Git metadata/excluded paths, and install the
 * remaining tree into `folder` (resolved against `options.cwd`).
 *
 * Existing destination entries are never deleted unless they conflict with a
 * payload entry AND `force` is true. Matching exclusions are applied to the
 * incoming checkout only, never to unrelated files already in the destination.
 *
 * @param {{url: string, branch?: string, folder?: string, rm?: string[], force?: boolean}} input
 * @param {{cwd?: string, signal?: AbortSignal, gitPath?: string, onFileCopied?: (path: string, count: number) => unknown, onFileAppended?: (path: string, count: number) => unknown}} options
 */
export async function installFromGit(input = {}, options = {}) {
  if (!input || typeof input !== 'object') {
    throw new GitInstallError('Install options must be an object.', { code: 'INVALID_OPTIONS' });
  }

  const { url } = input;
  const branch = input.branch ?? 'main';
  const folder = input.folder ?? '.';
  const force = input.force === true;

  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new GitInstallError('A repository URL is required.', { code: 'INVALID_URL' });
  }
  if (/[\0\r\n]/.test(url)) {
    throw new GitInstallError('The repository URL contains invalid characters.', { code: 'INVALID_URL' });
  }
  if (typeof branch !== 'string' || branch.trim().length === 0 || /[\0\r\n]/.test(branch) || branch.startsWith('-')) {
    throw new GitInstallError('--branch must be a non-empty branch or tag name and cannot start with "-".', { code: 'INVALID_BRANCH' });
  }
  if (typeof folder !== 'string' || folder.length === 0 || folder.includes('\0')) {
    throw new GitInstallError('--folder must be a non-empty path without null characters.', { code: 'INVALID_FOLDER' });
  }

  let patterns;
  try {
    patterns = normalizePatterns(input.rm ?? []);
  } catch (error) {
    throw new GitInstallError(error.message, { code: 'INVALID_PATTERN', cause: error });
  }

  let matcher;
  try {
    matcher = createMatcher(patterns);
  } catch (error) {
    throw new GitInstallError(error.message, { code: 'INVALID_PATTERN', cause: error });
  }
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const destination = path.resolve(cwd, folder);
  const gitPath = options.gitPath ?? 'git';
  const signal = options.signal;

  throwIfAborted(signal);
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'git-install-'));
  let keepTemp = false;

  try {
    const repoDir = path.join(tempRoot, 'repo');
    await runGitClone({ url, branch, repoDir, gitPath, signal });
    throwIfAborted(signal);

    // The manifest and append snippets are repository-owned instructions, so
    // read them before --rm filters the files that will be installed.
    const manifest = await loadInstallManifest(repoDir, url);
    const removed = await pruneCheckout(repoDir, matcher);
    let stageRoot = repoDir;
    if (manifest) {
      const composedRoot = path.join(tempRoot, 'payload');
      await composeMappedPayload(repoDir, composedRoot, manifest.mappings);
      stageRoot = composedRoot;
    }

    const plan = await scanPayload(stageRoot);
    const preflight = await preflightDestination(destination, plan);

    if (preflight.conflicts.length > 0 && !force) {
      throw new DestinationConflictError(
        destination,
        preflight.conflicts.map((entry) => entry.rel).sort(compareNames),
      );
    }
    if (manifest) await preflightAppends(destination, plan, manifest.appends);

    const applied = await copyIntoDestination({
      stageRoot,
      destination,
      plan,
      preflight,
      backupRoot: path.join(tempRoot, 'backup'),
      appendOps: manifest?.appends ?? [],
      onFileCopied: options.onFileCopied,
      onFileAppended: options.onFileAppended,
      signal,
    });

    return {
      url: redactUrl(url),
      branch,
      destination,
      fileCount: plan.leaves.length,
      files: plan.leaves,
      removed: [...removed.git, ...removed.patterns],
      removedGit: removed.git,
      removedByPattern: removed.patterns,
      overwritten: applied.overwritten,
      appended: applied.appended,
      manifest: manifest ? { id: manifest.id, source: manifest.source } : null,
    };
  } catch (error) {
    if (error && error.keepTemp) keepTemp = true;
    if (signal?.aborted) throw createAbortError(signal);
    throw error;
  } finally {
    if (!keepTemp) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }
}
