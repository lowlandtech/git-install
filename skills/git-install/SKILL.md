---
name: git-install
description: Install a GitHub repository branch into a folder without Git metadata, with repo-defined manifest mappings and managed file appends. Use for fetching or scaffolding repository files without keeping history.
---

# Git install

Use `git install` to copy the files of one Git branch into a folder, leaving out
Git metadata and paths that match exclusion globs.

## Command

```sh
git install <github-url> \
  --branch <branch> \
  --folder <destination> \
  --rm '["xx","ab"]'
```

All flags are optional except the URL:

| Flag | Default | Meaning |
|---|---|---|
| `--branch <name>` | `main` | Branch or tag to clone. |
| `--folder <path>` | `.` | **Destination root**, resolved from the current directory. The repository manifest maps files beneath it. This is not a subfolder selector inside the repository. |
| `--rm <patterns>` | none | A JSON array of glob strings, or one plain pattern. Repeat the flag to add more. |
| `--force` | off | Replace conflicting files/directories in the destination. |
| `--json` | off | Print a machine-readable result. |

Examples:

```sh
# Install the main branch into the current directory.
git install https://github.com/owner/repo

# Install another branch into an existing project folder; extra files are kept.
git install https://github.com/owner/repo --branch dev --folder packages/repo

# Remove every basename xx or ab, plus all JavaScript test files.
git install https://github.com/owner/repo --rm '["xx","ab","*.test.js"]'
```

The examples above work in PowerShell as well as POSIX shells because the JSON
array is single-quoted. In `cmd.exe`, use repeated flags (`--rm xx --rm ab`) or
`--rm "[\"xx\",\"ab\"]"`. A value passed to `--rm` that starts with `[` is
parsed as JSON; wrap a bracket-character glob as `'["[ab]"]'`.

## What it does

1. Clones only the requested branch tip into a private temporary directory.
2. Reads an install manifest from `package.json#gitInstall`, or from
   `.git-install.json` when that field is absent. Append snippets are read now.
3. Removes every `.git` directory or file anywhere in that checkout. It keeps
   `.gitignore`, `.gitattributes`, and other similarly named files.
4. Removes paths matching `--rm` and records them.
5. If a manifest exists, composes only its mapped paths at their declared
   destination locations. Otherwise copies the whole remaining tree as before.
6. Copies files and inserts or updates managed append blocks in destination
   files.

`--rm` matches paths in the incoming checkout only. It never deletes an existing
file already in the destination. Existing unrelated destination files are kept.
If an incoming file would replace an existing file or directory, the command
fails before writing anything unless `--force` is supplied. With `--force`,
conflicting entries are backed up while copying and restored if copying fails.

The destination's own `.git` is left alone, so installing into the root of an
existing Git repository is safe.

## Repository install manifest

`--folder` is only the install root; the repository controls its own layout:

```json
{
  "name": "my-agent-pack",
  "gitInstall": {
    "version": 1,
    "mappings": [
      { "from": "skills", "to": ".skills" },
      { "from": "tools", "to": "tools" }
    ],
    "appends": [
      { "to": "AGENT.md", "from": "agent-instructions.md" }
    ]
  }
}
```

- `mappings` are literal relative paths, not globs. Mapping a directory copies
  its contents beneath `to`; mapping a file copies it to the exact `to` path.
  `{ "from": ".", "to": "." }` installs the whole filtered checkout.
- When `gitInstall` or `.git-install.json` exists, **unmapped files are not
  installed**. Without a manifest, all non-`.git`, non-`--rm` files are copied.
- `appends` takes `to` plus exactly one of `from` (a text file in the repo) or
  `content` (inline text). An optional `id` selects a separate managed block
  in the same target. Without `id`, the namespace is the manifest `id`, package
  `name`, or repository name.
- Appends preserve all text outside their markers. Reinstalling the same block
  updates its content in place instead of duplicating it. A target with broken
  or duplicate markers fails before writing.
- Append targets cannot collide with mapped files/directories and must be
  ordinary files or not exist. Missing parent directories are created.
- `--rm` filters mapped payload files first. Manifest and append snippet
  content are read before filtering, so excluding a snippet file from
  installation does not disable its append.
- Manifest paths must be relative, remain below the destination root, avoid
  `.`/`..` segments, and cannot target `.git` or pass through symlinked parent
  directories. Mapping collisions and missing mapping sources fail before
  writing.
- Use `--force` to update mapped files that already exist. Managed append
  blocks update in place without `--force`.

## Pattern rules

- A pattern without `/` matches a basename at any depth. `node_modules` removes
  every directory named `node_modules`; `*.md` removes Markdown files at every
  depth.
- A pattern containing `/` is anchored at the checkout root. `docs/*.md` only
  matches Markdown directly under `docs/`.
- `*` matches within one path segment, `**` crosses directories, `?` matches one
  non-slash character, and `[abc]` / `[!abc]` are character classes.
- `*` also matches a leading dot. Matching is case-sensitive.
- A matching directory is removed recursively, so `dist` or `docs/**` removes
  that whole subtree.
- Use `/` in patterns on every platform; backslashes are normalized to `/`.
- Patterns cannot be empty or contain `.` or `..` path segments. Patterns are
  relative: a leading `./` or `/` is stripped; use a slash-containing relative
  path such as `docs/*.md` when you need a rooted pattern.

## Safety and errors

- The command never clones directly into the destination and never runs
  repository code. Keep in mind that text files, editor configuration, and
  package scripts from the installed files are still untrusted input.
- A missing branch, inaccessible repository, or non-fast path fails without
  changing the destination.
- Manifest validation, mapping collisions, marker conflicts, and append path
  conflicts fail before destination writes. A failed copy or append rolls back
  both copied files and managed append edits.
- Exit code `0` means success, `1` an install or Git failure, `2` a usage error,
  and `130` cancellation.
- Private repositories use the Git credentials already configured for `git`.
  Interactive credential prompts are disabled.
- Fetching uses Git; Git must be installed and on `PATH`.

## Native DSH tool

When the `git_install` tool is available, use it instead of shelling out for
repository installs inside the current workspace. It accepts `url`, `branch`,
`folder`, `rm` (an array), and `force`. Its `folder` is resolved inside the
session working directory; use the CLI for an arbitrary destination. The tool
uses the same repository-owned manifest and append behavior. It requires local
Git and does not support remote execution hosts. It reports `appended` paths in
addition to installed, removed, and replaced paths.
