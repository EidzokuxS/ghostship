import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureDir, runCommand } from '../lib/platform.mjs';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const cli = join(checkout, 'cli.mjs');
const marker = '<!-- ghostship-skill -->';
const forbiddenDashes = /[\u2013\u2014]/u;

async function fixture(t, ghostshipHome = '') {
  const home = await mkdtemp(join(tmpdir(), 'ghostship-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, GHOSTSHIP_HOME: ghostshipHome };
  return {
    home,
    cli: (...args) => runCommand([process.execPath, cli, ...args], { cwd: home, env }),
  };
}

function results(result, exitCode = 0) {
  assert.equal(result.exitCode, exitCode, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

async function directoryLink(target, path) {
  await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

test('install discovers only existing hosts and previews without creating directories', async (t) => {
  const { home, cli: run } = await fixture(t);
  const codex = join(home, '.codex');
  const claude = join(home, '.claude');
  const agents = join(home, '.agents');
  const providers = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  const configured = join(providers, 'configured', 'config');
  const missingConfig = join(providers, 'missing-config');
  await Promise.all([codex, configured, missingConfig].map(ensureDir));
  const target = (host) => join(host, 'skills', 'ghostship');

  assert.deepEqual(results(await run('install', '--dry-run', '--json')), [
    { path: target(codex), status: 'would_install' },
    { path: target(configured), status: 'would_install' },
  ]);
  await assert.rejects(lstat(join(codex, 'skills')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(configured, 'skills')), { code: 'ENOENT' });

  assert.deepEqual(results(await run('install', '--json')), [
    { path: target(codex), status: 'installed' },
    { path: target(configured), status: 'installed' },
  ]);
  await assert.rejects(lstat(claude), { code: 'ENOENT' });
  await assert.rejects(lstat(agents), { code: 'ENOENT' });
  assert.deepEqual(await readdir(missingConfig), []);

  await Promise.all([claude, agents].map(ensureDir));
  assert.deepEqual(results(await run('install', '--json')), [
    { path: target(codex), status: 'unchanged' },
    { path: target(claude), status: 'installed' },
    { path: target(agents), status: 'installed' },
    { path: target(configured), status: 'unchanged' },
  ]);
  for (const host of [codex, claude, agents, configured]) {
    assert.ok((await lstat(target(host))).isDirectory());
    const stub = await readFile(join(target(host), 'SKILL.md'), 'utf8');
    assert.match(stub, /^---\nname: ghostship\ndescription: .+\n---\n/);
    assert.ok(stub.includes(marker));
    assert.ok(stub.includes(checkout.split(sep).join('/') + 'SKILL.md'));
    assert.ok(stub.includes('~/.ghostship/worlds/<project>/<task>.md'));
    assert.ok(stub.includes('ghostship sense'));
    assert.ok(stub.includes('node "' + checkout.split(sep).join('/') + 'cli.mjs" sense'));
    assert.doesNotMatch(stub, forbiddenDashes);
  }
});

test('explicit skill roots support comma lists, repeated flags, and a Ghostship home override', async (t) => {
  const { home, cli: run } = await fixture(t, 'portable kit');
  const codex = join(home, '.codex');
  await ensureDir(codex);
  const dirs = ['custom/skills', 'another path/skills', 'third/skills'];
  const targets = dirs.map((dir) => join(home, dir, 'ghostship'));
  const flags = ['--dir', dirs.slice(0, 2).join(','), '--dir', dirs[2], '--dir', dirs[0], '--json'];

  assert.deepEqual(results(await run('install', ...flags)), targets.map((path) => ({ path, status: 'installed' })));
  assert.deepEqual(await readdir(codex), []);
  const stub = await readFile(join(targets[0], 'SKILL.md'), 'utf8');
  const kit = join(home, 'portable kit').split(sep).join('/');
  assert.ok(stub.includes(kit + '/SKILL.md'));
  assert.ok(stub.includes('node "' + kit + '/cli.mjs" sense'));
  assert.deepEqual(results(await run('uninstall', ...flags)), targets.map((path) => ({ path, status: 'removed' })));
  for (const target of targets) await assert.rejects(lstat(target), { code: 'ENOENT' });
});

test('install replaces a legacy directory link and uninstall only unlinks Ghostship links', async (t) => {
  const { home, cli: run } = await fixture(t);
  const skills = join(home, '.codex', 'skills');
  const otherSkills = join(home, '.agents', 'skills');
  const target = join(skills, 'ghostship');
  const otherTarget = join(otherSkills, 'ghostship');
  const kit = join(home, 'another clone');
  const foreign = join(home, 'foreign skill');
  await Promise.all([skills, otherSkills, kit, foreign].map(ensureDir));
  const sourceSkill = await readFile(join(checkout, 'SKILL.md'));
  await writeFile(join(kit, 'SKILL.md'), sourceSkill);
  await writeFile(join(kit, 'package.json'), await readFile(join(checkout, 'package.json')));
  await writeFile(join(kit, 'cli.mjs'), 'clone placeholder');
  await writeFile(join(foreign, 'SKILL.md'), 'foreign skill');
  await directoryLink(kit, target);

  assert.deepEqual(results(await run('install', '--dry-run', '--json'))[0], { path: target, status: 'would_install' });
  assert.ok((await lstat(target)).isSymbolicLink());
  assert.equal(results(await run('install', '--json'))[0].status, 'installed');
  assert.ok((await lstat(target)).isDirectory());
  assert.deepEqual(await readFile(join(kit, 'SKILL.md')), sourceSkill);

  assert.equal(results(await run('uninstall', '--json'))[0].status, 'removed');
  await directoryLink(kit, target);
  await directoryLink(foreign, otherTarget);
  const preview = results(await run('uninstall', '--dry-run', '--json'), 1);
  assert.deepEqual(preview.map(({ status }) => status), ['would_remove', 'skipped_unowned']);
  assert.ok((await lstat(target)).isSymbolicLink());
  const uninstalled = results(await run('uninstall', '--json'), 1);
  assert.deepEqual(uninstalled.map(({ status }) => status), ['removed', 'skipped_unowned']);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
  assert.ok((await lstat(otherTarget)).isSymbolicLink());
  assert.deepEqual(await readFile(join(kit, 'SKILL.md')), sourceSkill);
  assert.equal(await readFile(join(kit, 'cli.mjs'), 'utf8'), 'clone placeholder');
  assert.equal(await readFile(join(foreign, 'SKILL.md'), 'utf8'), 'foreign skill');
});

test('force replaces an unowned skill while uninstall preserves unowned files and directory contents', async (t) => {
  const { home, cli: run } = await fixture(t);
  const target = join(home, 'skills', 'ghostship');
  const stub = join(target, 'SKILL.md');
  const notes = join(target, 'personal.md');
  const foreign = 'Someone else owns this skill.\n';
  await ensureDir(target);
  await writeFile(stub, foreign);
  await writeFile(notes, 'keep these notes');
  const flags = ['--dir', 'skills', '--json'];

  assert.equal(results(await run('install', ...flags), 1)[0].status, 'skipped_unowned');
  assert.equal(results(await run('uninstall', ...flags), 1)[0].status, 'skipped_unowned');
  assert.equal(await readFile(stub, 'utf8'), foreign);
  assert.equal(results(await run('install', '--force', '--dry-run', ...flags))[0].status, 'would_install');
  assert.equal(await readFile(stub, 'utf8'), foreign);
  assert.equal(results(await run('install', '--force', ...flags))[0].status, 'installed');
  const installed = await readFile(stub, 'utf8');
  assert.ok(installed.includes(marker));
  assert.equal(results(await run('install', ...flags))[0].status, 'unchanged');
  assert.equal(results(await run('uninstall', '--dry-run', ...flags))[0].status, 'would_remove');
  assert.equal(await readFile(stub, 'utf8'), installed);
  assert.equal(results(await run('uninstall', ...flags))[0].status, 'removed');
  assert.deepEqual(await readdir(target), ['personal.md']);
  assert.equal(await readFile(notes, 'utf8'), 'keep these notes');
  assert.equal(results(await run('uninstall', ...flags))[0].status, 'not_installed');
});

test('installer source, docs and tests contain no en dashes or em dashes', async () => {
  for (const path of ['cli.mjs', 'lib/install.mjs', 'README.md', 'test/install.test.mjs']) {
    assert.doesNotMatch(await readFile(join(checkout, path), 'utf8'), forbiddenDashes, path);
  }
});
