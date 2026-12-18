import { readFileSync } from 'node:fs';
import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { installFromGit } from './lib/install.js';

export const name = 'git-install';
export const inject = ['tools', 'skills'];

const SKILL_NAME = 'git-install';
const SKILL_DIRECTORY = fileURLToPath(new URL('./skills/git-install/', import.meta.url));
const SKILL_FILE = new URL('./skills/git-install/SKILL.md', import.meta.url);
const SKILL_DESCRIPTION =
  'Install a GitHub repository branch into a folder without Git metadata, with glob exclusions. Use for fetching or scaffolding repository files without keeping history.';
const SKILL_WHEN_TO_USE =
  'Use when the user wants repository files copied into a local folder while removing .git and selected files or directories.';

function readSkillBody() {
  const raw = readFileSync(SKILL_FILE, 'utf8');
  const withoutFrontMatter = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  return `${withoutFrontMatter.trim()}\n`;
}

function compactList(items, limit = 12) {
  if (items.length <= limit) return items.join(', ');
  return `${items.slice(0, limit).join(', ')}, and ${items.length - limit} more`;
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['url', 'branch', 'destination', 'fileCount', 'removed', 'overwritten', 'appended'],
  properties: {
    url: { type: 'string' },
    branch: { type: 'string' },
    destination: { type: 'string' },
    fileCount: { type: 'integer' },
    removed: { type: 'array', items: { type: 'string' } },
    overwritten: { type: 'array', items: { type: 'string' } },
    appended: { type: 'array', items: { type: 'string' } },
  },
};

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function resolvePotentialPath(candidate) {
  let current = path.resolve(candidate);
  const missingTail = [];

  for (;;) {
    try {
      const resolved = await realpath(current);
      return path.join(resolved, ...missingTail.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(candidate);
      missingTail.push(path.basename(current));
      current = parent;
    }
  }
}

async function sessionDirectory(ctx, exec) {
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined;
  if (workingDirectory && exec.agent) {
    if (typeof workingDirectory.host === 'function') {
      const remote = workingDirectory.host(exec.agent.session);
      if (remote) {
        throw new Error(
          `git_install only supports local session workspaces; this session uses execution host "${remote.id}".`,
        );
      }
    }
    if (typeof workingDirectory.get === 'function') {
      const directory = workingDirectory.get(exec.agent.session);
      if (typeof directory === 'string' && directory.length > 0) return directory;
    }
  }

  const headerDirectory = exec.agent?.session?.header?.cwd;
  return typeof headerDirectory === 'string' && headerDirectory.length > 0 ? headerDirectory : process.cwd();
}

/**
 * Ensure `folder` resolves inside the session workspace, including through
 * existing symlinks in its parent chain. The tool is deliberately narrower
 * than the CLI because it writes directly as a Host plugin.
 */
async function resolveWorkspaceDestination(ctx, exec, folder) {
  const cwd = await sessionDirectory(ctx, exec);
  const root = await realpath(cwd);
  const destination = path.resolve(cwd, folder);
  const realized = await resolvePotentialPath(destination);

  if (!isInside(root, realized)) {
    throw new Error(
      `folder "${folder}" must resolve inside the session working directory "${cwd}". `
        + 'Use the git install CLI for destinations outside the workspace.',
    );
  }

  const destinationStat = await lstat(destination).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (destinationStat && destinationStat.isSymbolicLink()) {
    throw new Error(`folder "${folder}" is a symbolic link; choose a real directory inside the workspace.`);
  }

  return { cwd, destination };
}

function validateToolArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('git_install expects an arguments object.');
  }
  if (typeof args.url !== 'string' || args.url.trim().length === 0) {
    throw new Error('url must be a non-empty repository URL.');
  }
  if (args.branch !== undefined && typeof args.branch !== 'string') {
    throw new Error('branch must be a string.');
  }
  if (args.folder !== undefined && typeof args.folder !== 'string') {
    throw new Error('folder must be a string.');
  }
  if (args.rm !== undefined) {
    if (!Array.isArray(args.rm) || args.rm.some((pattern) => typeof pattern !== 'string')) {
      throw new Error('rm must be an array of glob strings.');
    }
  }
  if (args.force !== undefined && typeof args.force !== 'boolean') {
    throw new Error('force must be a boolean.');
  }
}

export function createTool(ctx) {
  return {
    name: 'git_install',
    host: 'independent',
    description:
      'Install the files from a Git repository branch into a folder without Git metadata. '
      + 'The incoming checkout always loses every .git entry and paths matching rm. '
      + 'If the checkout declares a gitInstall manifest in package.json (or .git-install.json), its mappings control the destination layout, unmapped files are skipped, and marker-managed append blocks are inserted or updated in destination files. '
      + 'Without a manifest, all remaining files are copied as-is. Unrelated existing destination files are kept. '
      + 'Existing conflicts fail without writing unless force is true. '
      + 'Requires local Git and access to the repository. The destination must stay inside the session working directory. '
      + 'Load the git-install skill for the standalone CLI and detailed pattern rules.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          description: 'GitHub repository URL, or another URL or local path accepted by git clone.',
        },
        branch: {
          type: 'string',
          default: 'main',
          description: 'Branch or tag to clone. Defaults to main.',
        },
        folder: {
          type: 'string',
          default: '.',
          description: 'Root destination folder, relative to the session working directory. Defaults to "." and must resolve inside the workspace. Repository mappings add paths beneath this root.',
        },
        rm: {
          type: 'array',
          items: { type: 'string' },
          default: [],
          description:
            'Glob patterns to remove from the incoming checkout before manifest mappings are composed. Patterns without / match a basename at any depth; patterns with / are anchored at the checkout root. Supports *, **, ?, and character classes. Matching directories are removed recursively.',
        },
        force: {
          type: 'boolean',
          default: false,
          description: 'Replace conflicting destination entries. Defaults to false; without it, conflicts fail before any write.',
        },
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        const lines = [
          `Installed ${value.url}@${value.branch} into ${value.destination} (${value.fileCount} file${value.fileCount === 1 ? '' : 's'}).`,
        ];
        if (value.removed.length > 0) lines.push(`Removed: ${compactList(value.removed)}`);
        if (value.overwritten.length > 0) lines.push(`Replaced: ${compactList(value.overwritten)}`);
        if (value.appended.length > 0) lines.push(`Appended: ${compactList(value.appended)}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      validateToolArgs(args);
      const folder = args.folder ?? '.';
      const { cwd, destination } = await resolveWorkspaceDestination(ctx, exec, folder);
      const summary = await installFromGit(
        {
          url: args.url,
          branch: args.branch ?? 'main',
          // Pass the verified absolute path so installFromGit resolves the same entry.
          folder: path.relative(cwd, destination) || '.',
          rm: args.rm ?? [],
          force: args.force ?? false,
        },
        { cwd, signal: exec.signal },
      );

      return {
        url: summary.url,
        branch: summary.branch,
        destination: summary.destination,
        fileCount: summary.fileCount,
        removed: summary.removed,
        overwritten: summary.overwritten,
        appended: summary.appended,
      };
    },
    presentCall(args) {
      const branch = typeof args?.branch === 'string' ? args.branch : 'main';
      const folder = typeof args?.folder === 'string' ? args.folder : '.';
      return {
        card: 'generic',
        title: `Install ${typeof args?.url === 'string' ? args.url : 'repository'}@${branch} into ${folder}`,
        kind: 'execute',
        rawInput: args,
      };
    },
  };
}

export function createSkill() {
  return {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    whenToUse: SKILL_WHEN_TO_USE,
    source: 'bundled',
    content: readSkillBody(),
    resourceBase: { kind: 'directory', path: SKILL_DIRECTORY },
    invocation: { modelInvocable: true, userInvocable: true },
  };
}

/**
 * Register the native git_install tool and the bundled git-install skill.
 */
export function apply(ctx) {
  ctx.effect(() => {
    const unregisterTool = ctx.tools.register(createTool(ctx));
    let unregisterSkill;
    try {
      unregisterSkill = ctx.skills.register(createSkill());
    } catch (error) {
      unregisterTool();
      throw error;
    }
    return () => {
      unregisterSkill();
      unregisterTool();
    };
  });
}
