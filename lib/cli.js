import { readFile } from 'node:fs/promises';

import { parseArgv, UsageError } from './args.js';
import { installFromGit } from './install.js';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `Usage: git install <url> [options]
       git-install <url> [options]

Install the files from a Git branch into a folder, without Git metadata.

Arguments:
  url                  GitHub repository URL (or another git-clone URL)

Options:
  --branch <name>      Branch or tag to install (default: main)
  --folder <path>      Destination folder (default: .)
  --rm <patterns>      JSON array of glob patterns to remove; repeatable
                       Example: --rm '["xx","ab","docs/**"]'
  --force              Replace conflicting destination entries
  --json               Print the install result as JSON
  -h, --help           Show this help
  -v, --version        Show the version

Examples:
  git install https://github.com/owner/repo
  git install https://github.com/owner/repo --branch dev --folder packages/tool
  git install https://github.com/owner/repo --rm '["xx","ab","*.test.js"]'

The incoming checkout loses every .git entry and every path matching --rm.
If the repository declares package.json#gitInstall (or .git-install.json),
its mappings decide where selected files land under the destination root and
its appends maintain marker-delimited blocks in destination files.
Existing unrelated destination files are kept. Existing conflicts stop the
install before any write unless --force is given. --rm never deletes existing
files already in the destination.
`;

function formatSummary(summary) {
  const lines = [
    `Installed ${summary.url}@${summary.branch} into ${summary.destination}`,
    `  ${summary.fileCount} file${summary.fileCount === 1 ? '' : 's'} installed; ${summary.removed.length} path${summary.removed.length === 1 ? '' : 's'} removed.`,
  ];

  if (summary.manifest) {
    lines.push(`  Manifest: ${summary.manifest.source} (id: ${summary.manifest.id})`);
  }
  if (summary.removed.length > 0) {
    const shown = summary.removed.slice(0, 20);
    const suffix = summary.removed.length > shown.length
      ? `, and ${summary.removed.length - shown.length} more`
      : '';
    lines.push(`  Removed: ${shown.join(', ')}${suffix}`);
  }
  if (summary.overwritten.length > 0) {
    const shown = summary.overwritten.slice(0, 20);
    const suffix = summary.overwritten.length > shown.length
      ? `, and ${summary.overwritten.length - shown.length} more`
      : '';
    lines.push(`  Replaced: ${shown.join(', ')}${suffix}`);
  }
  if (summary.appended.length > 0) {
    const shown = summary.appended.slice(0, 20);
    const suffix = summary.appended.length > shown.length
      ? `, and ${summary.appended.length - shown.length} more`
      : '';
    lines.push(`  Appended: ${shown.join(', ')}${suffix}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Run the human/agent CLI. Returns an exit code instead of terminating the
 * process, which keeps it straightforward to test and embed.
 */
export async function runCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd(), signal } = {},
) {
  let options;
  try {
    options = parseArgv(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`git install: ${error.message}\nTry 'git install -h' for usage.\n`);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    stdout.write(HELP);
    return 0;
  }
  if (options.version) {
    stdout.write(`${packageJson.version}\n`);
    return 0;
  }

  try {
    const summary = await installFromGit(options, { cwd, signal });
    if (options.json) {
      stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      stdout.write(formatSummary(summary));
    }
    return 0;
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      stderr.write('git install: cancelled.\n');
      return 130;
    }
    stderr.write(`git install: ${error?.message ?? String(error)}\n`);
    return 1;
  }
}

export { HELP, formatSummary };
