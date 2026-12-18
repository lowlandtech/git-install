import { createMatcher, normalizePatterns } from './patterns.js';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.code = 'USAGE';
  }
}

function parseRmValue(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new UsageError(
        `--rm value ${JSON.stringify(value)} starts with "[" but is not valid JSON. Pass a JSON string array such as '["xx","ab"]'.`,
      );
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
      throw new UsageError('--rm must be a JSON array of strings, for example \'["xx","ab"]\'.');
    }
    return parsed;
  }
  return [value];
}

function takeValue(argv, index, option) {
  if (index + 1 >= argv.length || argv[index + 1].startsWith('-')) {
    throw new UsageError(`${option} needs a value.`);
  }
  return argv[index + 1];
}

/**
 * Parse `git-install` arguments. Defaults match the documented command:
 * branch main, folder ".", and no exclusions.
 */
export function parseArgv(argv = []) {
  const options = {
    url: undefined,
    branch: 'main',
    folder: '.',
    rm: [],
    force: false,
    json: false,
    help: false,
    version: false,
  };

  let optionsEnded = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (!optionsEnded && argument === '--') {
      optionsEnded = true;
      continue;
    }

    if (!optionsEnded) {
      if (argument === '--help' || argument === '-h') {
        options.help = true;
        continue;
      }
      if (argument === '--version' || argument === '-v') {
        options.version = true;
        continue;
      }
      if (argument === '--force' || argument === '-f') {
        options.force = true;
        continue;
      }
      if (argument === '--json') {
        options.json = true;
        continue;
      }

      if (argument === '--branch' || argument.startsWith('--branch=')) {
        const value = argument === '--branch'
          ? takeValue(argv, index, '--branch')
          : argument.slice('--branch='.length);
        if (argument === '--branch') index += 1;
        if (value.length === 0) throw new UsageError('--branch cannot be empty.');
        options.branch = value;
        continue;
      }

      if (argument === '--folder' || argument.startsWith('--folder=')) {
        const value = argument === '--folder'
          ? takeValue(argv, index, '--folder')
          : argument.slice('--folder='.length);
        if (argument === '--folder') index += 1;
        if (value.length === 0) throw new UsageError('--folder cannot be empty.');
        options.folder = value;
        continue;
      }

      if (argument === '--rm' || argument.startsWith('--rm=')) {
        const value = argument === '--rm'
          ? takeValue(argv, index, '--rm')
          : argument.slice('--rm='.length);
        if (argument === '--rm') index += 1;
        if (value.length === 0) throw new UsageError('--rm needs one pattern or a JSON array of patterns.');
        options.rm.push(...parseRmValue(value));
        continue;
      }

      if (argument.startsWith('-') && argument !== '-') {
        throw new UsageError(`Unknown option ${argument}.`);
      }
    }

    if (options.url !== undefined) {
      throw new UsageError(`Unexpected extra argument ${JSON.stringify(argument)}.`);
    }
    options.url = argument;
  }

  if (options.help || options.version) return options;
  if (options.url === undefined || options.url.length === 0) {
    throw new UsageError('A repository URL is required.');
  }

  if (options.branch.trim().length === 0) throw new UsageError('--branch cannot be blank.');
  if (options.branch.startsWith('-')) throw new UsageError('--branch cannot start with "-".');
  if (/[\0\r\n]/.test(options.branch)) throw new UsageError('--branch contains invalid characters.');
  if (options.folder.includes('\0')) throw new UsageError('--folder contains an invalid character.');

  try {
    options.rm = normalizePatterns(options.rm);
    createMatcher(options.rm);
  } catch (error) {
    throw new UsageError(error.message);
  }

  return options;
}
