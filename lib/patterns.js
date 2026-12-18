/**
 * Glob matching for `--rm` patterns.
 *
 * A pattern without a slash is matched against every path segment ("basename"
 * style). A pattern containing a slash is matched against the complete path,
 * relative to the root of the staged checkout. Directories are pruned as soon
 * as they match, which removes their whole subtree.
 */

export class PatternError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PatternError';
    this.code = 'INVALID_PATTERN';
  }
}

function escapeRegex(character) {
  return /[\\^$.*+?()[\]{}|]/.test(character) ? `\\${character}` : character;
}

/**
 * Convert a normalized glob to an anchored regular-expression source string.
 * Supported syntax: `*`, `**`, `?`, and character classes (`[ab]`, `[!ab]`).
 */
export function globToRegExpSource(glob) {
  let source = '^';

  for (let index = 0; index < glob.length; ) {
    const character = glob[index];

    if (character === '*') {
      let end = index;
      while (glob[end] === '*') end += 1;

      if (end - index >= 2 && glob[end] === '/') {
        // `**/` also matches zero directories, so `**/*.md` includes root files.
        source += '(?:[^/]+/)*';
        index = end + 1;
      } else if (end - index >= 2) {
        source += '.*';
        index = end;
      } else {
        source += '[^/]*';
        index += 1;
      }
      continue;
    }

    if (character === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }

    if (character === '[') {
      const end = glob.indexOf(']', index + 1);
      if (end === -1) {
        source += '\\[';
        index += 1;
        continue;
      }

      let body = glob.slice(index + 1, end);
      let negated = false;
      if (body[0] === '!' || body[0] === '^') {
        negated = true;
        body = body.slice(1);
      }

      // Slashes never participate in a glob segment; treat a class that tries
      // to include one as a literal opening bracket.
      if (body.length === 0 || body.includes('/')) {
        source += '\\[';
        index += 1;
        continue;
      }

      source += `[${negated ? '^' : ''}${body.replaceAll('\\', '\\\\')}]`;
      index = end + 1;
      continue;
    }

    source += escapeRegex(character);
    index += 1;
  }

  return `${source}$`;
}

/**
 * Validate and normalize a list of patterns.
 * @param {readonly string[]} patterns
 * @returns {string[]}
 */
export function normalizePatterns(patterns = []) {
  if (!Array.isArray(patterns)) {
    throw new PatternError('--rm must be an array of glob strings.');
  }

  const normalized = [];
  const seen = new Set();

  for (const original of patterns) {
    if (typeof original !== 'string') {
      throw new PatternError('Every --rm pattern must be a string.');
    }
    if (original.includes('\0')) {
      throw new PatternError('A --rm pattern cannot contain a null character.');
    }

    let pattern = original.replaceAll('\\', '/');
    pattern = pattern.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');

    if (
      pattern.length === 0 ||
      pattern === '.' ||
      /^[A-Za-z]:\//.test(pattern) ||
      pattern.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new PatternError(
        `Invalid --rm pattern ${JSON.stringify(original)}. Use a relative glob such as "*.md", "node_modules", or "docs/**".`,
      );
    }

    if (!seen.has(pattern)) {
      seen.add(pattern);
      normalized.push(pattern);
    }
  }

  return normalized;
}

/**
 * Create a predicate over slash-separated relative paths.
 * @param {readonly string[]} patterns
 * @returns {(relativePath: string) => boolean}
 */
export function createMatcher(patterns = []) {
  const rules = normalizePatterns(patterns).map((pattern) => {
    let expression;
    try {
      expression = new RegExp(globToRegExpSource(pattern), 'u');
    } catch (error) {
      throw new PatternError(`Invalid --rm pattern ${JSON.stringify(pattern)}: ${error.message}`);
    }
    if (pattern.includes('/')) {
      return (relativePath) => expression.test(relativePath);
    }
    return (relativePath) => relativePath.split('/').some((segment) => expression.test(segment));
  });

  return (relativePath) => rules.some((rule) => rule(relativePath));
}
