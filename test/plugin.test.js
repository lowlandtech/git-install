import assert from 'node:assert/strict';
import { access, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { apply, createSkill, createTool, inject, name } from '../index.js';
import { makeRepository, makeTemp, writeFiles } from './helpers.js';

function fakeContext(cwd) {
  const tools = new Map();
  const skills = new Map();
  const disposers = [];

  const toolsService = {
    register(definition) {
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
  };
  const skillsService = {
    register(skill) {
      skills.set(skill.name, skill);
      return () => skills.delete(skill.name);
    },
  };

  return {
    tools,
    skills,
    toolsService,
    skillsService,
    effect(callback) {
      const disposer = callback();
      disposers.push(disposer);
      return disposer;
    },
    get(serviceName) {
      if (serviceName === 'workingDirectory') {
        return {
          get: () => cwd,
          host: () => undefined,
        };
      }
      return undefined;
    },
    dispose() {
      while (disposers.length > 0) disposers.pop()();
    },
  };
}

async function exists(candidate) {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

test('plugin exports its name and injected services without a default export', async () => {
  const plugin = await import('../index.js');
  assert.equal(name, 'git-install');
  assert.deepEqual(inject, ['tools', 'skills']);
  assert.equal('default' in plugin, false);
});

test('apply registers both the native tool and bundled skill, and disposes both', async () => {
  const cwd = await makeTemp();
  try {
    const context = fakeContext(cwd);
    apply({
      ...context,
      tools: context.toolsService,
      skills: context.skillsService,
    });

    assert.equal(context.tools.has('git_install'), true);
    assert.equal(context.skills.has('git-install'), true);
    assert.match(context.skills.get('git-install').content, /# Git install/);
    assert.doesNotMatch(context.skills.get('git-install').content, /^---/);
    assert.equal(context.skills.get('git-install').invocation.modelInvocable, true);

    context.dispose();
    assert.equal(context.tools.size, 0);
    assert.equal(context.skills.size, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('skill registration reads its metadata, body, and resource directory from the packaged skill', () => {
  const skill = createSkill();
  assert.equal(skill.name, 'git-install');
  assert.match(skill.description, /GitHub repository branch/);
  assert.match(skill.whenToUse, /removing \.git/i);
  assert.match(skill.content, /--folder <destination>/);
  assert.equal(skill.resourceBase.kind, 'directory');
  assert.match(skill.resourceBase.path.replaceAll('\\', '/'), /skills\/git-install\/?$/);
});

test('native tool parses its documented arguments, installs, and renders a concise result', async (t) => {
  const repo = await makeRepository({
    files: {
      'README.md': 'hello\n',
      'src/index.js': 'export {};\n',
      'skip.txt': 'skip\n',
      'xx/remove.txt': 'remove\n',
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const tool = createTool(fakeContext(cwd));
  assert.equal(tool.name, 'git_install');
  assert.equal(tool.host, 'independent');
  assert.deepEqual(tool.parameters.required, ['url']);
  assert.equal(tool.output.schema.required.includes('appended'), true);

  const result = await tool.execute(
    { url: repo.url, folder: 'installed', rm: ['skip.txt', 'xx'] },
    { signal: new AbortController().signal, agent: { session: {} } },
  );

  assert.equal(result.branch, 'main');
  assert.equal(result.destination, path.join(cwd, 'installed'));
  assert.equal(result.fileCount, 2);
  assert.deepEqual(result.removed, ['.git', 'skip.txt', 'xx']);
  assert.deepEqual(result.overwritten, []);
  assert.equal((await readFile(path.join(cwd, 'installed/README.md'), 'utf8')).replaceAll('\r\n', '\n'), 'hello\n');
  assert.equal(await exists(path.join(cwd, 'installed/.git')), false);
  assert.equal(await exists(path.join(cwd, 'installed/xx')), false);
  assert.equal(await exists(path.join(cwd, 'installed/skip.txt')), false);

  const rendered = tool.output.render({}, result);
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'text');
  assert.match(rendered[0].text, /Installed .*@main/);
  assert.match(rendered[0].text, /2 files/);
  assert.match(rendered[0].text, /Removed: \.git, skip\.txt, xx/);
});

test('native tool applies a repository manifest and reports managed appends', async (t) => {
  const repo = await makeRepository({
    files: {
      'package.json': JSON.stringify({
        name: 'native-manifest-pack',
        gitInstall: {
          mappings: [{ from: 'bundle/skills', to: '.skills' }],
          appends: [{ to: 'AGENT.md', content: '## Installed skill\nRead `.skills`.' }],
        },
      }, null, 2),
      'bundle/skills/example/SKILL.md': '# Native example\n',
      'bundle/unmapped.txt': 'skip\n',
    },
  });
  t.after(repo.cleanup);
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFiles(cwd, { 'workspace/AGENT.md': '# Local\nKeep this.\n' });

  const tool = createTool(fakeContext(cwd));
  const result = await tool.execute(
    { url: repo.url, folder: 'workspace' },
    { signal: new AbortController().signal, agent: { session: {} } },
  );
  const destination = path.join(cwd, 'workspace');

  assert.equal(result.destination, destination);
  assert.equal(result.fileCount, 1);
  assert.deepEqual(result.removed, ['.git']);
  assert.deepEqual(result.overwritten, []);
  assert.deepEqual(result.appended, ['AGENT.md']);
  assert.equal('manifest' in result, false);
  assert.equal(await exists(path.join(destination, '.skills/example/SKILL.md')), true);
  assert.equal(await exists(path.join(destination, 'bundle/unmapped.txt')), false);
  assert.equal(await exists(path.join(destination, 'package.json')), false);
  const agent = (await readFile(path.join(destination, 'AGENT.md'), 'utf8')).replaceAll('\r\n', '\n');
  assert.equal(agent.startsWith('# Local\nKeep this.\n\n'), true);
  assert.match(agent, /<!-- git-install:native-manifest-pack:start -->\n## Installed skill\nRead `\.skills`\.\n<!-- git-install:native-manifest-pack:end -->/);

  const rendered = tool.output.render({}, result);
  assert.match(rendered[0].text, /Appended: AGENT\.md/);
});

test('native tool keeps relative folders inside the session workspace, including symlinked parents', async (t) => {
  const cwd = await makeTemp('git-install-workspace-');
  const outside = await makeTemp('git-install-outside-');
  t.after(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  await writeFiles(outside, { 'marker.txt': 'outside\n' });

  let linkCreated = true;
  try {
    await import('node:fs/promises').then(({ symlink }) => symlink(outside, path.join(cwd, 'escape'), 'junction'));
  } catch {
    linkCreated = false;
  }

  const tool = createTool(fakeContext(cwd));
  const exec = { signal: new AbortController().signal, agent: { session: {} } };

  await assert.rejects(
    tool.execute({ url: 'https://example.invalid/owner/repo', folder: '../outside' }, exec),
    /must resolve inside the session working directory/,
  );
  await assert.rejects(
    tool.execute({ url: 'https://example.invalid/owner/repo', folder: outside }, exec),
    /must resolve inside the session working directory/,
  );
  await assert.rejects(
    tool.execute({ url: 'https://example.invalid/owner/repo', folder: path.join(cwd, 'a', '..', '..', 'outside') }, exec),
    /must resolve inside the session working directory/,
  );

  if (linkCreated) {
    await assert.rejects(
      tool.execute({ url: 'https://example.invalid/owner/repo', folder: 'escape/inside' }, exec),
      /must resolve inside the session working directory/,
    );
  }
  assert.equal(await exists(path.join(outside, 'inside')), false);
});

test('native tool rejects malformed arguments before running Git', async (t) => {
  const cwd = await makeTemp();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const tool = createTool(fakeContext(cwd));
  const exec = { signal: new AbortController().signal, agent: { session: {} } };

  await assert.rejects(tool.execute({}, exec), /url must be a non-empty/);
  await assert.rejects(tool.execute({ url: 'https://github.com/a/b', rm: 'xx' }, exec), /rm must be an array/);
  await assert.rejects(tool.execute({ url: 'https://github.com/a/b', folder: 12 }, exec), /folder must be a string/);
  await assert.rejects(tool.execute({ url: 'https://github.com/a/b', force: 'yes' }, exec), /force must be a boolean/);
});
