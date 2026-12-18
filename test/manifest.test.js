import assert from 'node:assert/strict';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { runCli } from '../lib/cli.js';
import {
  appendMarkers,
  GitInstallError,
  installFromGit,
  ManifestError,
  renderManagedAppend,
} from '../lib/install.js';
import { git, makeRepository, makeTemp, writeFiles } from './helpers.js';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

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

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test('package.json#gitInstall maps files into the destination root and manages AGENT.md appends', async (t) => {
  const manifest = {
    name: '@acme/agent-pack',
    version: '1.0.0',
    gitInstall: {
      version: 1,
      mappings: [
        { from: 'skills', to: '.skills' },
        { from: 'tools', to: 'tools' },
        { from: 'README.md', to: 'docs/agent-pack/README.md' },
      ],
      appends: [
        { to: 'AGENT.md', from: 'agent-instructions.md' },
      ],
    },
  };
  const repo = await makeRepository({
    files: {
      'package.json': json(manifest),
      'skills/example/SKILL.md': '# Example skill\n',
      'skills/example/reference.md': 'Reference\n',
      'tools/lint.js': 'export const lint = true;\n',
      'README.md': '# Agent pack\n',
      'agent-instructions.md': '## Agent pack v1\nUse the example skill.\n',
      'unmapped/secret.txt': 'do not install\n',
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'AGENT.md'), '# Local agents\nKeep this local line.\n', 'utf8');

  const expectedFiles = [
    '.skills/example/SKILL.md',
    '.skills/example/reference.md',
    'docs/agent-pack/README.md',
    'tools/lint.js',
  ];
  const first = await installFromGit({ url: repo.url, folder: '.' }, { cwd });

  assert.equal(first.manifest.id, 'acme-agent-pack');
  assert.equal(first.manifest.source, 'package.json#gitInstall');
  assert.deepEqual([...first.files].sort(), [...expectedFiles].sort());
  assert.equal(first.fileCount, 4);
  assert.deepEqual(first.appended, ['AGENT.md']);
  assert.deepEqual(first.overwritten, []);
  assert.equal(await exists(path.join(cwd, '.skills/example/SKILL.md')), true);
  assert.equal(await exists(path.join(cwd, 'tools/lint.js')), true);
  assert.equal(await exists(path.join(cwd, 'docs/agent-pack/README.md')), true);
  for (const absent of ['package.json', 'agent-instructions.md', 'unmapped/secret.txt', 'skills', '.git']) {
    assert.equal(await exists(path.join(cwd, absent)), false, `${absent} should not be installed`);
  }

  const agentPath = path.join(cwd, 'AGENT.md');
  const firstAgent = await readText(agentPath);
  const markers = appendMarkers('acme-agent-pack');
  assert.equal(firstAgent.startsWith('# Local agents\nKeep this local line.\n'), true);
  assert.equal(count(firstAgent, markers.start), 1);
  assert.equal(count(firstAgent, markers.end), 1);
  assert.match(firstAgent, /## Agent pack v1\nUse the example skill\./);

  // A second install updates mapped files and the managed block without
  // duplicating it or disturbing local text before or after the block.
  await writeFile(agentPath, `${firstAgent}\n## Local tail\nKeep this too.\n`, 'utf8');
  await writeFiles(repo.directory, {
    'agent-instructions.md': '## Agent pack v2\nUse the example and reference skills.\n',
  });
  await git(repo.directory, ['add', '-A']);
  await git(repo.directory, ['commit', '-m', 'Update agent instructions']);

  const second = await installFromGit({ url: repo.url, folder: '.', force: true }, { cwd });
  assert.deepEqual(second.appended, ['AGENT.md']);
  assert.deepEqual([...second.overwritten].sort(), [...expectedFiles].sort());
  const secondAgent = await readText(agentPath);
  assert.equal(count(secondAgent, markers.start), 1);
  assert.equal(count(secondAgent, markers.end), 1);
  assert.equal(secondAgent.includes('Agent pack v1'), false);
  assert.match(secondAgent, /## Agent pack v2\nUse the example and reference skills\./);
  assert.equal(secondAgent.includes('# Local agents\nKeep this local line.'), true);
  assert.equal(secondAgent.includes('## Local tail\nKeep this too.'), true);
  assert.ok(secondAgent.indexOf('# Local agents') < secondAgent.indexOf(markers.start));
  assert.ok(secondAgent.indexOf(markers.end) < secondAgent.indexOf('## Local tail'));
});

test('.git-install.json is the fallback manifest and supports inline append content', async (t) => {
  const manifest = {
    version: 1,
    id: 'portable-pack',
    mappings: [{ from: 'payload/skills', to: '.agents/skills' }],
    appends: [
      {
        to: 'AGENTS.md',
        content: '## Portable skills\nRead `.agents/skills` before starting work.',
      },
    ],
  };
  const repo = await makeRepository({
    files: {
      '.git-install.json': json(manifest),
      'payload/skills/demo/SKILL.md': '# Demo skill\n',
      'other.txt': 'not mapped\n',
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const result = await installFromGit({ url: repo.url, folder: 'install-root' }, { cwd });
  const root = path.join(cwd, 'install-root');
  const markers = appendMarkers('portable-pack');

  assert.equal(result.manifest.source, '.git-install.json');
  assert.equal(result.manifest.id, 'portable-pack');
  assert.deepEqual(result.files, ['.agents/skills/demo/SKILL.md']);
  assert.deepEqual(result.appended, ['AGENTS.md']);
  assert.equal(result.fileCount, 1);
  assert.equal(await readText(path.join(root, '.agents/skills/demo/SKILL.md')), '# Demo skill\n');
  assert.equal(await exists(path.join(root, 'other.txt')), false);
  assert.equal(await exists(path.join(root, '.git-install.json')), false);
  assert.equal(await exists(path.join(root, '.git')), false);

  const agents = await readText(path.join(root, 'AGENTS.md'));
  assert.equal(agents, `${markers.start}\n## Portable skills\nRead \`.agents/skills\` before starting work.\n${markers.end}\n`);
});

test('--rm filters mapped files, but append snippets are read from the repository before filtering', async (t) => {
  const manifest = {
    id: 'filtered-pack',
    mappings: [{ from: 'skills', to: '.skills' }],
    appends: [{ to: 'AGENTS.md', from: 'notes/snippet.md' }],
  };
  const repo = await makeRepository({
    files: {
      'package.json': json({ name: 'filtered-source', gitInstall: manifest }),
      'skills/keep/SKILL.md': '# Keep\n',
      'skills/drop/SKILL.md': '# Drop\n',
      'skills/secret.env': 'SECRET=1\n',
      'notes/snippet.md': '## From the append snippet\nThis comes from notes/snippet.md.\n',
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const result = await installFromGit(
    { url: repo.url, folder: '.', rm: ['*.env', 'skills/drop', 'notes'] },
    { cwd },
  );

  assert.deepEqual(result.files, ['.skills/keep/SKILL.md']);
  assert.equal(await exists(path.join(cwd, '.skills/keep/SKILL.md')), true);
  assert.equal(await exists(path.join(cwd, '.skills/drop')), false);
  assert.equal(await exists(path.join(cwd, '.skills/secret.env')), false);
  assert.equal(await exists(path.join(cwd, 'notes')), false);
  assert.ok(result.removed.includes('notes'));
  assert.ok(result.removed.includes('skills/drop'));
  assert.ok(result.removed.includes('skills/secret.env'));
  assert.match(await readText(path.join(cwd, 'AGENTS.md')), /## From the append snippet/);

  const blocked = await makeTemp();
  t.after(() => rm(blocked, { recursive: true, force: true }));
  await writeFile(path.join(blocked, 'existing.txt'), 'keep\n', 'utf8');
  await assert.rejects(
    installFromGit({ url: repo.url, folder: '.', rm: ['skills'] }, { cwd: blocked }),
    (error) => error instanceof ManifestError
      && /mappings\[0\]\.from "skills" does not exist after --rm exclusions/.test(error.message),
  );
  assert.equal(await readText(path.join(blocked, 'existing.txt')), 'keep\n');
  assert.equal(await exists(path.join(blocked, 'AGENTS.md')), false);
});

test('rejects unsafe manifest paths and mapping collisions before writing files', async (t) => {
  const cases = [
    {
      name: 'git metadata destination',
      gitInstall: { mappings: [{ from: 'payload.txt', to: '.git/hooks/pre-commit' }] },
      pattern: /cannot reference a \.git path/,
    },
    {
      name: 'escaping destination',
      gitInstall: { mappings: [{ from: 'payload.txt', to: '../escape.txt' }] },
      pattern: /cannot contain empty, "\." or "\.\." path segments/,
    },
    {
      name: 'absolute destination',
      gitInstall: { mappings: [{ from: 'payload.txt', to: 'C:/outside.txt' }] },
      pattern: /must be relative/,
    },
    {
      name: 'two sources mapped to one file',
      gitInstall: {
        mappings: [
          { from: 'a.txt', to: 'same.txt' },
          { from: 'b.txt', to: 'same.txt' },
        ],
      },
      pattern: /collides at destination path "same\.txt"/,
    },
    {
      name: 'a file mapped to the destination root',
      gitInstall: { mappings: [{ from: 'a.txt', to: '.' }] },
      pattern: /single file cannot be mapped onto the destination root/,
    },
    {
      name: 'append target colliding with a mapped file',
      gitInstall: {
        mappings: [{ from: 'a.txt', to: 'AGENTS.md' }],
        appends: [{ to: 'AGENTS.md', content: 'nope' }],
      },
      pattern: /appends target "AGENTS\.md" collides with a mapped path/,
    },
  ];

  for (const testCase of cases) {
    const repo = await makeRepository({
      files: {
        'package.json': json({ name: 'unsafe-pack', gitInstall: testCase.gitInstall }),
        'payload.txt': 'payload\n',
        'a.txt': 'a\n',
        'b.txt': 'b\n',
      },
    });
    t.after(repo.cleanup);
    const cwd = await makeTemp();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(path.join(cwd, 'keep.txt'), 'keep\n', 'utf8');

    await assert.rejects(
      installFromGit({ url: repo.url, folder: '.' }, { cwd }),
      (error) => error instanceof ManifestError && testCase.pattern.test(error.message),
      testCase.name,
    );
    assert.equal(await readText(path.join(cwd, 'keep.txt')), 'keep\n', testCase.name);
    assert.equal(await exists(path.join(cwd, '.git')), false, testCase.name);
    assert.equal(await exists(path.join(cwd, 'payload.txt')), false, testCase.name);
    assert.equal(await exists(path.join(cwd, 'same.txt')), false, testCase.name);
  }
});

test('rejects malformed package manifests and incomplete append markers without partial installs', async (t) => {
  const malformed = await makeRepository({
    files: { 'package.json': '{ "name": "broken", ' },
  });
  t.after(malformed.cleanup);
  const malformedCwd = await makeTemp();
  t.after(() => rm(malformedCwd, { recursive: true, force: true }));
  await assert.rejects(
    installFromGit({ url: malformed.url, folder: '.' }, { cwd: malformedCwd }),
    (error) => error instanceof ManifestError && /package\.json is not valid JSON/.test(error.message),
  );

  const repo = await makeRepository({
    files: {
      'package.json': json({
        name: 'marker-pack',
        gitInstall: {
          mappings: [{ from: 'payload.txt', to: 'tools/marker.txt' }],
          appends: [{ to: 'AGENTS.md', content: 'managed content' }],
        },
      }),
      'payload.txt': 'payload\n',
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { start, end } = appendMarkers('marker-pack');
  const originalAgent = `# Local\n${start}\nunfinished block\n`;
  await writeFile(path.join(cwd, 'AGENTS.md'), originalAgent, 'utf8');

  await assert.rejects(
    installFromGit({ url: repo.url, folder: '.' }, { cwd }),
    (error) => error instanceof GitInstallError && error.code === 'APPEND_MARKER_CONFLICT',
  );
  assert.equal(await readFile(path.join(cwd, 'AGENTS.md'), 'utf8'), originalAgent);
  assert.equal(await exists(path.join(cwd, 'tools/marker.txt')), false);
  assert.equal(originalAgent.includes(end), false);
});

test('rolls back managed append edits and mapped files when appending fails', async (t) => {
  const repo = await makeRepository({
    files: {
      'package.json': json({
        name: 'rollback-pack',
        gitInstall: {
          mappings: [{ from: 'payload', to: 'tools/rollback' }],
          appends: [{ to: 'AGENTS.md', content: 'managed line' }],
        },
      }),
      'payload/run.js': 'export {};\n',
    },
  });
  t.after(repo.cleanup);

  const existingCwd = await makeTemp();
  t.after(() => rm(existingCwd, { recursive: true, force: true }));
  await writeFile(path.join(existingCwd, 'AGENTS.md'), 'local before\n', 'utf8');
  await assert.rejects(
    installFromGit(
      { url: repo.url, folder: '.' },
      {
        cwd: existingCwd,
        onFileAppended() {
          throw new Error('simulated append failure');
        },
      },
    ),
    /simulated append failure/,
  );
  assert.equal(await readFile(path.join(existingCwd, 'AGENTS.md'), 'utf8'), 'local before\n');
  assert.equal(await exists(path.join(existingCwd, 'tools/rollback/run.js')), false);

  const newCwd = await makeTemp();
  t.after(() => rm(newCwd, { recursive: true, force: true }));
  await assert.rejects(
    installFromGit(
      { url: repo.url, folder: '.' },
      {
        cwd: newCwd,
        onFileAppended() {
          throw new Error('simulated new-file append failure');
        },
      },
    ),
    /simulated new-file append failure/,
  );
  assert.equal(await exists(path.join(newCwd, 'AGENTS.md')), false);
  assert.equal(await exists(path.join(newCwd, 'tools/rollback/run.js')), false);
});

test('renderManagedAppend is idempotent, preserves surrounding content and newline style, and detects broken markers', () => {
  const append = {
    to: 'AGENTS.md',
    id: 'demo',
    content: '## Skills\n- one\n- two',
  };
  const { start, end } = appendMarkers('demo');
  const created = renderManagedAppend(null, append);
  assert.equal(created, `${start}\n## Skills\n- one\n- two\n${end}\n`);
  assert.equal(renderManagedAppend(created, append), created);

  const withoutTrailingNewline = renderManagedAppend('Local instructions', append);
  assert.equal(withoutTrailingNewline.startsWith('Local instructions\n\n'), true);
  assert.equal(withoutTrailingNewline.endsWith(`${end}\n`), true);

  const crlf = renderManagedAppend('Local\r\n\r\n', append);
  assert.equal(crlf.includes(`${start}\r\n## Skills\r\n- one\r\n- two\r\n${end}\r\n`), true);
  assert.equal(/(?<!\r)\n/.test(crlf), false);

  const v2 = { ...append, content: '## Skills v2\n- three' };
  const withTail = `${created}\n## Tail\nKeep me.\n`;
  const replaced = renderManagedAppend(withTail, v2);
  assert.equal(count(replaced, start), 1);
  assert.equal(count(replaced, end), 1);
  assert.equal(replaced.includes('- three'), true);
  assert.equal(replaced.includes('- one'), false);
  assert.equal(replaced.endsWith(`\n## Tail\nKeep me.\n`), true);

  const other = { to: 'AGENTS.md', id: 'other', content: 'Other block' };
  const twoBlocks = renderManagedAppend(replaced, other);
  assert.equal(twoBlocks.includes(start), true);
  assert.equal(twoBlocks.includes(appendMarkers('other').start), true);
  assert.equal(renderManagedAppend(twoBlocks, v2), twoBlocks);

  for (const broken of [`before\n${start}\n`, `before\n${end}\n`, `${start}\n${end}\n${start}\n${end}\n`]) {
    assert.throws(
      () => renderManagedAppend(broken, append),
      (error) => error instanceof GitInstallError && error.code === 'APPEND_MARKER_CONFLICT',
    );
  }
});

test('CLI reports the manifest and appended targets in human and JSON output', async (t) => {
  const repo = await makeRepository({
    files: {
      'package.json': json({
        name: 'cli-manifest-pack',
        gitInstall: {
          mappings: [{ from: 'tool.js', to: 'tools/tool.js' }],
          appends: [{ to: 'AGENTS.md', content: 'CLI manifest block' }],
        },
      }),
      'tool.js': 'export {};\n',
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const capture = () => {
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
  };

  const human = capture();
  assert.equal(await runCli([repo.url, '--folder', 'out'], { ...human.io, cwd }), 0);
  assert.match(human.stdout(), /Manifest: package\.json#gitInstall \(id: cli-manifest-pack\)/);
  assert.match(human.stdout(), /Appended: AGENTS\.md/);
  assert.equal(human.stderr(), '');

  const machine = capture();
  assert.equal(await runCli([repo.url, '--folder', 'json-out', '--json'], { ...machine.io, cwd }), 0);
  const parsed = JSON.parse(machine.stdout());
  assert.deepEqual(parsed.manifest, { id: 'cli-manifest-pack', source: 'package.json#gitInstall' });
  assert.deepEqual(parsed.appended, ['AGENTS.md']);
  assert.deepEqual(parsed.files, ['tools/tool.js']);
});
