# Git install

[Repository](https://github.com/lowlandtech/git-install) ·
[Issues](https://github.com/lowlandtech/git-install/issues) ·
[npm](https://www.npmjs.com/package/@lowlandtech/git-install) ·
[MIT license](LICENSE)

`git install` copies the files of a GitHub repository branch into a folder
without keeping Git history. The incoming checkout loses every `.git` directory
or file and every path matched by the `--rm` globs. It is available as:

- a standalone CLI: `git install <url> ...` (also `git-install <url> ...`)
- a native DSH tool: `git_install`
- a DSH skill: `git-install`

The CLI and the DSH tool share the same staging, exclusion, conflict, and copy
logic. `--folder` is the **destination root**, not a subfolder selector.
The repository being installed owns the layout: its `package.json#gitInstall`
manifest (or `.git-install.json` fallback) maps its files and directories into
that root and can append marker-managed instructions to files such as
`AGENTS.md`.

## Install

Requirements: Node.js 20 or newer and Git on `PATH`. The package has no npm
dependencies.

### CLI

Install from npm:

```sh
npm install --global @lowlandtech/git-install
git install --version
```

Or install from this package directory:

```sh
npm install --global .
git install --version
```

An npm install of this package creates the `git-install` executable. Git runs
that executable when you type `git install`. To use a packed release instead,
run `npm pack` and install the generated tarball with
`npm install --global ./lowlandtech-git-install-0.2.0.tgz`.

### DSH bundle

This package is also a DeepSeek Harness bundle named
`@lowlandtech/git-install`. Install this local directory through
**Plugins → Add plugin**, or use the plugin manager's `install_bundle` action
with the absolute directory path. It adds one plugin row, `git-install`, which
registers:

- the `git_install` tool
- the `git-install` skill

The bundle declares compatibility with DSH `^0.3.0-rc.4`. Restart or start a
fresh session if your DSH host does not hot-reload profile bundles.

The same `skills/git-install/SKILL.md` also works as a conventional skill
directory for agents that load skills from disk. Copy or link that directory
into the agent's skills directory.

## CLI usage

```text
git install <url> [--branch <name>] [--folder <path>] [--rm <patterns>]
```

```sh
# Main branch into the current directory.
git install https://github.com/owner/repo

# Another branch into a new or existing folder.
git install https://github.com/owner/repo --branch dev --folder packages/tool

# The syntax from the original request (quote the JSON array).
git install https://github.com/owner/repo --branch main --folder . --rm '["xx","ab"]'
```

In PowerShell, pass the JSON array as a single quoted string:

```powershell
git install https://github.com/owner/repo --rm '["xx","ab"]'
```

### Options

| Option | Default | Behavior |
|---|---|---|
| `--branch <name>` | `main` | Branch or tag to fetch. |
| `--folder <path>` | `.` | Root destination, resolved from the current directory. Repository mappings add paths beneath it. |
| `--rm <value>` | none | A JSON array of glob strings, or one plain glob string. Repeat the flag to add more patterns. |
| `--force` | off | Replace entries in the destination that conflict with incoming files. |
| `--json` | off | Print the complete structured result. |
| `-h`, `--help` | | Print help. Through `git install`, use `-h`; Git itself intercepts `--help` before the subcommand runs. |
| `-v`, `--version` | | Print the package version. |

`--branch=dev`, `--folder=out`, and `--rm=["xx"]` are accepted too. Any `--rm`
value whose first non-space character is `[` is parsed as JSON, so wrap a
bracket-character glob in an array string (`'["[ab]"]'`).

Use `git install -h` (or `git-install --help`) for help. Git reserves
`git install --help` for its own documentation lookup and never passes it to
the subcommand.

Examples:

```sh
# Remove every basename xx or ab, all JS test files, and docs/*.md at the root.
git install https://github.com/owner/repo \
  --rm '["xx","ab","*.test.js","docs/*.md"]'

# Equivalent using repeated options.
git install https://github.com/owner/repo --rm xx --rm ab

# Copy scripts into an existing repository, replacing only conflicting files.
git install https://github.com/owner/repo --folder scripts --force
```

The URL can be any repository location accepted by `git clone`, including
GitHub HTTPS and SSH URLs, `file://` URLs, and local repository paths. For
GitHub branches, use a normal clone URL:
`https://github.com/owner/repo.git` or `git@github.com:owner/repo.git`.

## What gets installed

`git install` performs these steps:

1. Shallow-clones the requested branch or tag tip into a private temporary
   directory with a non-interactive Git process.
2. Reads a repo-owned install manifest if one exists: `package.json#gitInstall`
   first, otherwise `.git-install.json`. Append snippets are read now so
   `--rm` can exclude files without disabling append instructions.
3. Removes every `.git` directory or file anywhere in the staged checkout.
   `.gitignore`, `.gitattributes`, and similar names are retained.
4. Walks the staged checkout and removes paths matching any `--rm` glob. A
   matched directory is removed with its entire subtree. Paths removed by a
   pattern are reported separately from `.git` metadata.
5. Composes the install payload. With a manifest, only the declared mappings
   are copied and they are placed at their declared destination paths. Without
   a manifest, the whole remaining tree is copied to the destination root.
6. Preflights destination conflicts and managed append targets.
7. Copies files, symbolic links, and empty directories, then inserts or
   updates managed append blocks. On a copy failure, both copied files and
   edits to appended files are rolled back. The temporary clone is removed
   afterward.

With no `--rm` and no manifest, the result is the branch tip minus all Git
metadata. Submodules are not initialized, tags are not fetched, and Git LFS
files follow the normal `git clone` smudge behavior for the local Git
configuration.

## Repository install manifest

The repository being installed decides where its files belong. This is
repository-owned data, not a global configuration in the installer.

### `package.json#gitInstall`

```json
{
  "name": "my-agent-pack",
  "gitInstall": {
    "version": 1,
    "mappings": [
      { "from": "skills", "to": ".skills" },
      { "from": "tools", "to": "tools" },
      { "from": "README.md", "to": "docs/my-agent-pack/README.md" }
    ],
    "appends": [
      { "to": "AGENTS.md", "from": "agent-instructions.md" }
    ]
  }
}
```

Installing that repository with `--folder .` places `skills/` contents under
`./.skills/`, `tools/` contents under `./tools/`, the README under
`./docs/my-agent-pack/README.md`, and a managed instruction block in
`./AGENTS.md`. `AGENT.md`, `CLAUDE.md`, or any other relative file path works
as an append target.

The manifest uses these fields:

| Field | Required | Meaning |
|---|---|---|
| `version` | no | Manifest version. Only `1` is accepted when present. |
| `id` | no | Namespace for managed append markers. Defaults to the package `name`, then the repository name. Characters outside letters, digits, `.`, `_`, and `-` become `-`; the result is limited to 80 characters. |
| `mappings` | when no `appends` | Array of `{ "from": "<repo path>", "to": "<destination path>" }`. |
| `appends` | when no `mappings` | Array of managed append instructions. Each has `"to"` and exactly one of `"from"` (a repository text file) or `"content"` (inline text). An optional `"id"` gives that block its own marker namespace. |

The same object can be stored in `.git-install.json` when a repository has no
`package.json` or does not want to add `gitInstall` to it. `gitInstall` in
`package.json` takes precedence. If neither exists, the repository has no
manifest and the legacy copy-all behavior applies.

### Mapping rules

- Paths are literal relative file or directory paths, not globs.
- A directory mapping copies the **contents** of that source directory beneath
  the mapped destination. `{ "from": "skills", "to": ".skills" }` puts
  `skills/foo/SKILL.md` at `.skills/foo/SKILL.md`.
- A file mapping copies that file to the exact destination. `{ "from": "bin/x",
  "to": "tools/x" }` creates `tools/x`.
- `"."` is allowed as a source or destination root. Mapping
  `{ "from": ".", "to": "." }` installs the whole filtered checkout as before.
- When a manifest exists, **unmapped paths are not installed**. This keeps
  template repos, package manifests, tests, and maintainer-only files out of
  the destination. Map them explicitly if they should be installed.
- Mappings are composed before destination preflight. Two mappings that write
  different files to the same destination fail with an invalid-manifest error.
  A file cannot be mapped onto the destination root itself.
- `--rm` filters the staged checkout before mappings are composed. If a
  mapping's source no longer exists after exclusions, installation fails
  without writing. Append snippets are read before `--rm`, so excluding their
  source file from installation does not disable the append instruction.
- Manifest paths must be relative, cannot contain `.` or `..` segments, and
  cannot reference `.git` anywhere. Destination paths also reject characters
  that are not portable across Windows and POSIX filesystems.

### Managed appends

An append adds repository instructions to a destination file while preserving
the file's existing content:

```json
{
  "appends": [
    { "to": "AGENTS.md", "from": "agent-instructions.md" },
    { "to": "AGENTS.md", "content": "## Local skills\nRead `.skills` before work." }
  ]
}
```

The first append is written under this default marker namespace:

```md
<!-- git-install:my-agent-pack:start -->
## Agent pack
Use the installed `.skills`.
<!-- git-install:my-agent-pack:end -->
```

Existing content before and after the block is preserved. On a later install,
the same target and id replaces only that block, so reinstalling updates the
instructions instead of duplicating them. A file may contain multiple blocks
with different ids. If an existing file has only one of the two markers,
duplicate markers, or reversed markers, installation fails before writing.

An append target must be an ordinary file (or not exist yet); directories and
symlinks at the target path are rejected. Append targets cannot collide with a
mapped file or directory. Missing parent directories are created. `"from"`
reads a regular text file from the staged repository; symlinked append sources
are rejected. Both `"from"` snippets and inline `"content"` are trimmed and
written with LF or CRLF to match the existing target file's newline style.

Reinstalling a mapped payload still follows the normal conflict rules: use
`--force` when mapped files already exist and should be updated. The managed
append block is updated in place without duplicating even when the file
already exists; `--force` is needed only for conflicting mapped files.

## `--rm` pattern rules

Patterns match slash-separated paths relative to the root of the staged
checkout:

- **No slash → any basename.** `xx` matches `xx`, `src/xx`, and everything
  below a directory named `xx`. `*.log` matches logs at every depth.
- **Contains a slash → rooted at the checkout root.** `docs/*.md` matches
  `docs/guide.md` but not `docs/nested/guide.md` or `other/docs/guide.md`.
  `docs/**` matches all contents below `docs/`.
- `*` matches zero or more characters within one segment. `**` crosses
  directories; `**/*.tmp` also matches `scratch.tmp` at the root.
- `?` matches one non-slash character. `[ab]` matches one listed character and
  `[!ab]` matches one character not listed.
- `*` matches leading dots too, so `*.tmp` also matches `.scratch.tmp`.
- Matching is case-sensitive on every platform.
- Use `/` in patterns on every platform. Backslashes are normalized to `/`.
- A pattern cannot be empty or contain `.` or `..` segments. Patterns are
  relative: a leading `./` or `/` is stripped; use a slash-containing relative
  path such as `docs/*.md` when you need a rooted pattern.

Exclusions apply to the incoming checkout only. If the destination already has
a file named `xx` and the incoming repository also has one, `--rm xx` drops the
incoming copy; it does not delete the existing destination file.

## Existing destinations and safety

Installing into an existing project is a merge, not a wipe:

- Existing unrelated files and directories are kept.
- Existing directories can be merged with incoming directories.
- If an incoming file or directory conflicts with a different existing entry,
  the command fails before writing anything. The error lists the conflicts.
- `--force` replaces only conflicting entries; unrelated files remain.
  Conflicts are copied to a private backup before replacement. If any copy
  fails, already-written files are removed and the original conflicting
  entries are restored. Changes made by managed appends are restored too.
- The destination's own `.git` is never considered an incoming `.git` and is
  preserved. You can install into the root of an existing Git repository.
- `--rm` never removes pre-existing destination files.

The clone and all removals happen in the staged temporary directory. Copying
and managed append updates are the only steps that write to the destination.
Symbolic links in a mapped payload are copied as links and are not followed by
exclusion traversal. Destination `.git` paths are forbidden as manifest
targets, and append targets inside symlinked parent directories are rejected.

Exit codes: `0` success, `1` clone/install failure, `2` invalid arguments,
`130` cancellation. Git credential prompts are disabled, so private
repositories work when credentials are already configured for non-interactive
Git use. Cancellation with Ctrl+C aborts the clone or copy and rolls back a
partially applied copy.

## DSH tool

The `git_install` tool mirrors the CLI with JSON arguments:

| Field | Type | Default | Notes |
|---|---|---|---|
| `url` | string, required | | GitHub URL or another `git clone` target. |
| `branch` | string | `main` | Branch or tag. |
| `folder` | string | `.` | Resolved against the session working directory. |
| `rm` | string array | `[]` | Same pattern semantics as the CLI. |
| `force` | boolean | `false` | Replace conflicting destination entries. |

The DSH tool is deliberately narrower than the CLI: `folder` must resolve
inside the session working directory, including through existing parent
symlinks. Absolute paths outside the workspace and `..` escapes are rejected.
Use the CLI for an arbitrary destination. The tool runs on the local DSH host,
requires local Git, and reports an error for sessions using a remote execution
host.

The tool result contains the redacted URL, branch, absolute destination,
installed file count, removed paths, replaced paths, and appended paths. Its
rendered text is a short summary. Tool failures become normal failed tool
results; no destination write occurs for validation, manifest, clone, staging,
or conflict failures. CLI `--json` output additionally includes the applied
manifest source and id.

The bundled `git-install` skill contains the operational instructions for
agents. It is registered as both model-invocable and user-invocable with the
`bundled` source and a resource directory pointing at `skills/git-install/`.

## Development

```sh
npm test
```

The suite uses the Node test runner and real local Git repositories. It covers
argument parsing, glob semantics, branch selection, nested `.git` removal,
basename and rooted exclusions, destination merging, conflict refusal,
`--force`, rollback on simulated copy and append failures, manifest mappings,
unmapped-file exclusion, managed append replacement, collision and path-safety
errors, CLI behavior, DSH tool registration, workspace containment, and skill
loading. No network access is needed for the tests.

Main files:

- `bin/git-install.js` — executable shim for `git install`
- `lib/cli.js`, `lib/args.js` — CLI parsing and output
- `lib/install.js` — clone, prune, preflight, copy, backup, and rollback
- `lib/patterns.js` — dependency-free glob compilation and matching
- `index.js` — DSH plugin registering `git_install` and `git-install`
- `skills/git-install/SKILL.md` — installable skill instructions
- `cordis.patch.yml`, `locale/en.json`, `icon.png` — DSH bundle metadata

## License

[MIT](LICENSE) © 2026 LowlandTech.
