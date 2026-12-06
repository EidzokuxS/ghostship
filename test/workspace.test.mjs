import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkWorkspaceIgnore, loadLayer2, parseRepoSpec, resolveAndPinKit, resolveRepos } from '../lib/workspace.mjs';
import { pathKey, readJson, sha256 } from '../lib/platform.mjs';
import { briefSpec, buildCli, cli, commit, fixture, gitTest, kitDirectory, repoFixture, write } from './helpers.mjs';

test('repo specifications split at the first equals and the last at sign', (t) => {
  const dir = fixture(t);
  const path = join(dir, 'mail@work=tree');
  assert.deepEqual(parseRepoSpec('App-1=' + path + '@refs/heads/main'), { id: 'App-1', path, baseRef: 'refs/heads/main' });
  for (const spec of ['bad id=' + path + '@main', 'app=' + path + '@', 'app=@main', 'app=relative@main',
    'app=' + path + '@main@{1}', 'app=' + path + '@{1}']) {
    assert.throws(() => parseRepoSpec(spec), { code: 'INVALID_REPO_SPEC' });
  }
});

test('start with @HEAD pins the base for build-gate after a commit on main', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'app'));
  const idea = write(join(dir, 'idea.md'), 'Update the value.\n');
  const start = await cli(['start', '--workspace', dir, '--idea', idea, '--kit', kitDirectory(),
    '--repo', 'app=' + repo.dir + '@HEAD']);
  const ledger = join(start.run, 'ledger.jsonl');
  const init = JSON.parse(readFileSync(ledger, 'utf8'));
  const brief = write(join(dir, 'brief.json'), briefSpec());
  await cli(['brief', '--run', start.run, '--file', brief]);

  write(join(repo.dir, 'value.mjs'), 'export const value = 3;\n');
  const headSha = commit(repo.dir, 'Revise the value');
  const build = await buildCli(start.run);
  assert.equal(build.engine.files, 1);
  assert.equal(build.inputs.repos[0].headSha, headSha);
  assert.equal(build.inputs.repos[0].baseSha, repo.head);
  assert.equal(build.baseDrift, false);
  assert.equal(init.repos[0].baseRef, repo.head);
  assert.equal(Object.hasOwn(init.repos[0], 'pinnedHead'), false);
  assert.ok(start.warnings.includes('BASE_HEAD_PINNED: app pinned @HEAD to ' + repo.head));
});

test('non-Git workspace passes and Git metadata directory blocks', async (t) => {
  const dir = fixture(t);
  assert.deepEqual(await checkWorkspaceIgnore(dir), { skip: true });
  const repo = repoFixture(join(dir, 'repo')).dir;
  await assert.rejects(checkWorkspaceIgnore(join(repo, '.git')), { code: 'INSIDE_GIT_DIR' });
});

test('linked worktree ignore guard reports the shared exclude file and checks tracked files', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'repo')).dir;
  const linked = join(dir, 'other');
  gitTest(repo, 'worktree', 'add', '-b', 'linked', linked);
  const workspace = join(linked, 'nested dir');
  mkdirSync(workspace);
  const exclude = gitTest(linked, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
  await assert.rejects(checkWorkspaceIgnore(workspace), (error) => {
    assert.equal(error.code, 'RUN_DIR_NOT_IGNORED');
    assert.deepEqual(error.next, ['Add /nested\\ dir/.ghostship/ to ' + exclude]);
    return true;
  });
  assert.equal(pathKey(exclude), pathKey(join(repo, '.git', 'info', 'exclude')));
  write(exclude, '/nested\\ dir/.ghostship/\n');
  assert.deepEqual(await checkWorkspaceIgnore(workspace), { skip: false });
  write(join(workspace, '.ghostship', 'tracked.txt'), 'legacy\n');
  gitTest(linked, 'add', '-f', 'nested dir/.ghostship/tracked.txt');
  await assert.rejects(checkWorkspaceIgnore(workspace), { code: 'RUN_DIR_NOT_IGNORED' });
});

test('unborn remediation is explicit and preserves the index, HEAD and workspace', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'unborn repo'), { unborn: true });
  const staged = write(join(repo.dir, 'staged.txt'), 'pre-existing\n');
  gitTest(repo.dir, 'add', 'staged.txt');
  const index = readFileSync(join(repo.dir, '.git', 'index'));
  const head = readFileSync(join(repo.dir, '.git', 'HEAD'));
  const err = await resolveRepos([repo.spec]).catch((error) => error);
  assert.equal(err.code, 'UNBORN_REPO');
  assert.match(err.next[0], /^git -C .+ commit --allow-empty --only -m "chore: init baseline"$/);
  assert.deepEqual(readFileSync(join(repo.dir, '.git', 'index')), index);
  assert.deepEqual(readFileSync(join(repo.dir, '.git', 'HEAD')), head);
  assert.equal(readFileSync(staged, 'utf8'), 'pre-existing\n');
  assert.equal(existsSync(join(dir, '.ghostship')), false);
  await assert.rejects(resolveRepos([]), { code: 'NO_REPOS' });
});

test('duplicate IDs and common Git directories are rejected', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'repo'));
  const linked = join(dir, 'linked');
  gitTest(repo.dir, 'worktree', 'add', '-b', 'other', linked);
  await assert.rejects(resolveRepos([repo.spec, repo.spec]), { code: 'DUPLICATE_REPO_ID' });
  await assert.rejects(resolveRepos([repo.spec, 'linked=' + linked + '@baseline']), { code: 'DUPLICATE_COMMON_DIR' });
  const [mapped] = await resolveRepos(['linked=' + linked + '@baseline'], { repos: { application: repo.dir } });
  assert.equal(mapped.kitId, 'application');
});

test('Layer 2 maps aliases and resolves a sibling relative Kit without writing to it', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'repo'));
  const kit = repoFixture(join(dir, 'kit')).dir;
  write(join(kit, 'cli.mjs'), 'console.log("AI Review Kit v2.6.4");\n');
  const sha = commit(kit, 'Kit CLI');
  const layer = join(dir, 'config');
  const projectFile = write(join(layer, 'project.json'), '\uFEFF{"repos":{"application":"../repo"}}\n');
  const ghostshipFile = write(join(layer, 'ghostship.json'), { engine: { reviewKit: '../kit' } });
  const config = await loadLayer2(layer);
  assert.equal(config.ghostship.engine.reviewKit, kit);
  assert.equal((await resolveRepos([repo.spec], config))[0].kitId, 'application');
  const previous = process.env.GHOSTSHIP_REVIEW_KIT;
  delete process.env.GHOSTSHIP_REVIEW_KIT;
  try {
    assert.deepEqual(await resolveAndPinKit({ projectConfig: config, projectDir: layer }),
      { path: pathKey(kit), absPath: kit, sha, version: '2.6.4' });
  } finally {
    if (previous !== undefined) process.env.GHOSTSHIP_REVIEW_KIT = previous;
  }
  assert.equal(readFileSync(projectFile, 'utf8'), '\uFEFF{"repos":{"application":"../repo"}}\n');
  assert.deepEqual(await readJson(ghostshipFile), { engine: { reviewKit: '../kit' } });
  write(join(kit, 'dirty.txt'), 'dirty\n');
  await assert.rejects(resolveAndPinKit({ kitFlag: kit }), { code: 'KIT_DIRTY' });
});

test('the CLI emits a single dash-safe verdict for usage and invalid configuration errors', async (t) => {
  const dir = fixture(t);
  assert.equal((await cli(['status'], 2)).blockers[0].code, 'CLI_USAGE');
  assert.equal((await cli(['status', '--bad\u2013flag'], 2)).blockers[0].code, 'CLI_USAGE');
  assert.equal((await cli(['start', '--idea', 'idea.md', '--project', dirnameForInvalidConfig(dir)], 2)).outcome, 'unknown');
});

test('explicit Layer 2 paths must exist and initialized projects cannot disappear', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'app'));
  const kit = repoFixture(join(dir, 'kit')).dir;
  write(join(kit, 'cli.mjs'), 'console.log("AI Review Kit v2.6.4");\n');
  commit(kit, 'Kit command');
  const idea = write(join(dir, 'idea.md'), 'Check the layer.\n');
  const start = ['start', '--workspace', dir, '--idea', idea, '--kit', kit, '--repo', repo.spec];
  for (const project of [join(dir, 'missing'), dir, idea]) {
    assert.equal((await cli([...start, '--project', project], 1)).blockers[0].code, 'INVALID_LAYER2');
  }
  const invalid = await cli([...start, '--profile', 'whatever'], 2);
  assert.equal(invalid.blockers[0].code, 'INVALID_PROFILE');
  assert.equal(invalid.profile, null);
  const layer = join(dir, 'layer');
  const ghostship = write(join(layer, 'ghostship.json'), {});
  const kitOnly = await cli([...start, '--project', layer]);
  assert.equal(JSON.parse(readFileSync(join(kitOnly.run, 'ledger.jsonl'), 'utf8')).hasProject, false);
  const project = write(join(layer, 'project.json'), { qa: { docRef: 'check.md' } });
  const run = (await cli([...start, '--project', layer])).run;
  const init = JSON.parse(readFileSync(join(run, 'ledger.jsonl'), 'utf8'));
  assert.equal(init.hasProject, true);
  for (const [pin, file] of [[init.projectPin, project], [init.ghostshipPin, ghostship]]) {
    assert.equal(pathKey(pin.file), pathKey(file));
    assert.equal(pin.sha256, sha256(readFileSync(file)));
  }
  unlinkSync(project);
  for (const stage of [['status'], ['review', 'prep']]) {
    const blocked = await cli([...stage, '--run', run], 1);
    assert.equal(blocked.blockers[0].code, 'LAYER2_MISSING');
  }
});

function dirnameForInvalidConfig(dir) {
  write(join(dir, 'project.json'), '{invalid');
  return dir;
}
