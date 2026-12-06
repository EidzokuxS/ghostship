import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { entryPin, inspectRun, planRequired, planTriggers } from '../lib/gate.mjs';
import { partitionSlices } from '../lib/plan.mjs';
import { readJson, runNode, sha256, shellCommand } from '../lib/platform.mjs';
import { briefSpec, buildCli, cli, commit, contractCli, contractSpec, criticSpec, fixture,
  gitTest, kitDirectory, repoFixture, root, write } from './helpers.mjs';

const row = (path, repo) => ({ path, repo });
const change = (path, action = 'create', kind = 'production', repo) => ({ path, action, kind, repo });
const slice = (id, writeSet, dependsOn) => ({ id, title: 'Implement ' + id, writeSet, dependsOn });
const key = ({ repo, path }) => repo + ':' + path;
const blocker = (verdict, code) => assert.ok(verdict.blockers.some((item) => item.code === code), JSON.stringify(verdict));
const reviewPrep = (run, exit = 0) => cli(['review', 'prep', '--run', run], exit);
const next = (run, exit = 0) => cli(['next', '--run', run], exit);
const sliceGate = (run, id, flags = [], exit = 0) => cli(['build-gate', '--run', run, '--slice', id, ...flags], exit);
const ledger = (run) => join(run, 'ledger.jsonl');
const saveBrief = (run, overrides) => cli(['brief', '--run', run, '--file',
  write(join(run, 'inputs', 'brief.json'), briefSpec(overrides))]);
const savePlan = (run, slices, exit = 0) => cli(['plan', '--run', run, '--file',
  write(join(run, 'inputs', 'plan.json'), { schema: 1, slices })], exit);

function setup(t, { multi = false } = {}) {
  const dir = fixture(t), app = repoFixture(join(dir, 'app'));
  const peer = multi ? repoFixture(join(dir, 'peer')) : null;
  const repos = peer ? [app.spec, 'peer=' + peer.dir + '@baseline'] : [app.spec];
  const idea = write(join(dir, 'idea.md'), 'Deliver the declared changes.\n');
  const args = ['start', '--workspace', dir, '--idea', idea, '--kit', kitDirectory(), ...repos.flatMap((repo) => ['--repo', repo])];
  return { dir, app, peer, args, start: async (flags = []) => (await cli([...args, ...flags])).run };
}

function worktree(dir, repo, name, ref = repo.base) {
  const path = join(dir, name);
  gitTest(repo.dir, 'worktree', 'add', '--detach', path, ref);
  return path;
}

const valueSlice = slice('value', [row('value.mjs')]);
const testSlice = slice('tests', [row('test/value.test.mjs')]);
const testWrite = change('test/value.test.mjs', 'create', 'test');

test('partitioner groups independent files and orders dependent and overlapping slices stably', () => {
  const file = (path) => row(path, 'app');
  assert.deepEqual(partitionSlices([
    slice('dependent', [file('new.mjs')], ['second']),
    slice('first', [file('state.mjs')]),
    slice('second', [file('state.mjs')]),
    slice('third', [file('other.mjs')]),
    slice('fourth', [file('state.mjs')]),
  ], key), [
    { wave: 0, slices: ['first', 'third'], parallel: true, files: ['app:state.mjs', 'app:other.mjs'] },
    { wave: 1, slices: ['second'], parallel: false, files: ['app:state.mjs'] },
    { wave: 2, slices: ['dependent', 'fourth'], parallel: true, files: ['app:new.mjs', 'app:state.mjs'] },
  ]);
  assert.throws(() => partitionSlices([
    slice('a', [file('a.mjs')], ['b']), slice('b', [file('b.mjs')], ['a']),
  ], key), { code: 'PLAN_CYCLE' });
});

test('manifest and barrel conflicts use repository and directory scope', () => {
  const entries = [
    ['manifest', 'package.json', 'app'], ['lock', 'sub/package-lock.json', 'app'], ['tool-lock', 'foo.lock', 'app'],
    ['peer-lock', 'pnpm-lock.yaml', 'peer'], ['peer-manifest', 'yarn.lock', 'peer'],
    ['barrel', 'src/index.js', 'app'], ['module', 'src/app.module.js', 'app'], ['exports', 'src/exports.js', 'app'],
    ['other-barrel', 'other/index.js', 'app'], ['peer-barrel', 'src/index.js', 'peer'],
  ];
  assert.deepEqual(partitionSlices(entries.map(([id, path, repo]) => slice(id, [row(path, repo)])), key)
    .map(({ slices }) => slices), [
    ['manifest', 'peer-lock', 'barrel', 'other-barrel', 'peer-barrel'],
    ['lock', 'peer-manifest', 'module'],
    ['tool-lock', 'exports'],
  ]);
});

test('file and directory conflicts separate waves in either order without serializing siblings', () => {
  const file = slice('file', [row('value.mjs', 'app')]);
  const descendant = slice('descendant', [row('value.mjs/nested/index.mjs', 'app')]);
  const siblings = ['a', 'b'].map((id) => slice(id, [row('src/' + id + '.mjs', 'app')]));
  const peer = slice('peer', [row('value.mjs/nested/index.mjs', 'peer')]);
  for (const [first, second] of [[file, descendant], [descendant, file]]) {
    assert.deepEqual(partitionSlices([first, second, ...siblings, peer], key).map(({ slices }) => slices),
      [[first.id, 'a', 'b', 'peer'], [second.id]]);
  }
});

test('paired ecosystem manifests and lockfiles occupy separate waves', () => {
  for (const [manifest, lock] of [
    ['package.json', 'npm-shrinkwrap.json'], ['Cargo.toml', 'Cargo.lock'], ['pyproject.toml', 'poetry.lock'],
    ['go.mod', 'go.sum'], ['Gemfile', 'Gemfile.lock'],
  ]) {
    assert.deepEqual(partitionSlices([slice('manifest', [row(manifest, 'app')]), slice('lock', [row(lock, 'app')])], key)
      .map(({ slices }) => slices), [['manifest'], ['lock']]);
  }
});

test('one worker elides the plan, while parallel workers require it before the full gate', async (t) => {
  const { args, start } = setup(t);
  for (const workers of ['', '0', '01', '-1', '1.5', ' 2', '9007199254740992']) {
    const invalid = await cli([...args, '--workers=' + workers], 2);
    blocker(invalid, 'CLI_USAGE');
    assert.equal(invalid.blockers[0].message, 'Supply a positive integer for --workers.');
  }
  const serial = await start();
  assert.match((await saveBrief(serial)).next[0], /ghostship build-gate/);
  assert.equal((await inspectRun(serial)).init.workers, 1);
  const [init, briefEntry] = readFileSync(ledger(serial), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  delete init.workers;
  delete briefEntry.engine.plan;
  delete briefEntry.engine.contract;
  write(ledger(serial), [init, briefEntry].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  await buildCli(serial);
  const serialState = await inspectRun(serial);
  assert.equal(serialState.legacyPlan, false);
  assert.equal(planRequired(serialState), false);
  assert.deepEqual(serialState.events.map(({ stage }) => stage), ['brief', 'build-gate']);
  assert.equal(existsSync(join(serial, 'stages', 'plan')), false);

  const parallel = await start(['--workers', '2']);
  const brief = await saveBrief(parallel);
  assert.match(brief.next[0], /ghostship plan .*--file .*plan\.json/);
  assert.equal(planRequired(await inspectRun(parallel)), true);
  blocker(await buildCli(parallel, 1), 'STAGE_PREREQUISITE');
  blocker(await cli(['plan', '--run', parallel], 2), 'CLI_USAGE');
  const plan = await savePlan(parallel, [valueSlice]);
  assert.match(plan.next[0], /ghostship build-gate/);
  assert.deepEqual(plan.inputs.upstream.brief, entryPin((await inspectRun(parallel)).latest.brief));
  assert.equal(plan.inputs.file.sha256, sha256(readFileSync(join(parallel, 'inputs', 'plan.json'))));
  assert.equal((await buildCli(parallel)).inputs.upstream.plan.attempt, plan.attempt);
});

test('multi-repo and worker plans bind the real full build, review preparation and verification', async (t) => {
  for (const multi of [false, true]) await t.test(multi ? 'multi-repo with legacy replay' : 'parallel workers', async (t) => {
    const { app, start } = setup(t, { multi });
    const run = await start(multi ? [] : ['--workers', '2']);
    const writes = multi ? ['app', 'peer'].map((repo) => change('value.mjs', 'modify', 'production', repo)) : briefSpec().writeSet;
    const brief = await saveBrief(run, { writeSet: writes });
    assert.equal(brief.engine.plan, multi);
    if (multi) {
      assert.equal(brief.profile, 'critical');
      assert.match(brief.next[0], /ghostship contract/);
      assert.equal(planTriggers({ writeSet: [change('a.md', 'create', 'migration', 'app'), change('b.md', 'create', 'production', 'peer')] }), true);
      const entries = readFileSync(ledger(run), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
      delete entries[0].workers;
      const oldBrief = entries.find(({ stage }) => stage === 'brief');
      delete oldBrief.engine.plan;
      write(ledger(run), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      const legacy = await inspectRun(run);
      assert.equal(legacy.legacyPlan, true);
      assert.equal(planRequired(legacy), true);
      const file = write(join(run, 'inputs', 'contract.json'), contractSpec({ ...row('value.mjs', 'app'), symbol: 'value' }));
      const contract = await contractCli(run, file, write(join(run, 'inputs', 'critic.json'), criticSpec(file)));
      assert.match(contract.next[0], /ghostship plan/);
    }
    const planned = await savePlan(run, writes.map(({ repo, path }) => slice(repo ?? 'value', [row(path, repo)])));
    const planPin = entryPin((await inspectRun(run)).latest.plan);
    assert.equal(planned.engine.waveCount, 1);
    if (multi) {
      blocker(await sliceGate(run, 'app', ['--head', app.head], 2), 'CLI_USAGE');
      assert.equal((await sliceGate(run, 'app', ['--head', 'app=' + app.head])).inputs.repos.length, 1);
      blocker(await sliceGate(run, 'app', ['--head', 'peer=HEAD'], 1), 'PARALLEL_WRITESET_BREACH');
    }
    assert.deepEqual((await buildCli(run)).inputs.upstream.plan, planPin);
    const prepared = await reviewPrep(run);
    assert.deepEqual(prepared.inputs.upstream.plan, planPin);
    const packet = await readJson(prepared.engine.artifacts.packet.file);
    await cli(['review', 'gate', '--run', run, ...packet.expectedPasses.flatMap((pass) =>
      ['--findings', write(join(run, 'inputs', pass + '.json'), { pass, packetId: packet.packetId, findings: [] })])]);
    const verified = await cli(['verify', '--run', run]);
    assert.deepEqual(verified.inputs.upstream.plan, planPin);
    assert.equal((await readJson(verified.engine.artifacts.receipt.file)).verified, true);
    assert.deepEqual(verified.next, []);
  });
});

test('accepted amendments and pinned input changes stale plan evidence', async (t) => {
  const { app, start } = setup(t);
  const run = await start(['--workers', '2']);
  await saveBrief(run);
  const planned = await savePlan(run, [valueSlice]);
  await buildCli(run);
  write(join(app.dir, 'value.mjs'), 'export const value = 3;\n');
  commit(app.dir, 'Refresh the implementation');
  assert.equal((await inspectRun(run)).stages.plan.stale, false);
  const original = readFileSync(planned.inputs.file.file);
  write(planned.inputs.file.file, '{}\n');
  assert.deepEqual((await inspectRun(run)).stages.plan.staleReasons, ['INPUT_CHANGED:file']);
  write(planned.inputs.file.file, original);
  const amended = await cli(['amend', '--run', run, '--add-write', 'note.md', '--reason', 'Document the change.']);
  assert.match(amended.next[0], /ghostship plan/);
  const state = await inspectRun(run);
  assert.deepEqual(state.stages.plan.staleReasons, ['UPSTREAM_CHANGED:amend']);
  assert.ok(state.stages['build-gate'].staleReasons.includes('UPSTREAM_CHANGED:plan'));
  blocker(await sliceGate(run, 'value', [], 1), 'STAGE_PREREQUISITE');
  const recovered = await savePlan(run, [valueSlice, slice('note', [row('note.md')])]);
  assert.equal(recovered.inputs.upstream.amend.attempt, amended.attempt);
  await buildCli(run);
});

test('voluntary unknown plans remain actionable and full-bundle build blockers keep precedence', async (t) => {
  const { dir, app, start } = setup(t);
  const run = await start();
  await saveBrief(run);
  const missing = await cli(['plan', '--run', run, '--file', join(dir, 'missing.json')], 2);
  assert.match(missing.next[0], /ghostship plan/);
  assert.match((await next(run, 2)).next[0], /ghostship plan/);
  write(join(app.dir, 'extra.mjs'), 'export const extra = 1;\n');
  commit(app.dir, 'Add a file outside the brief');
  const full = await buildCli(run, 1);
  blocker(full, 'WRITESET_DRIFT');
  assert.match(full.next[0], /ghostship amend/);
  assert.deepEqual((await next(run, 1)).next, full.next);
});

test('voluntary slice checks point to the missing plan and label a pass before the full gate', async (t) => {
  const { start } = setup(t);
  const run = await start();
  await saveBrief(run);
  const missing = await sliceGate(run, 'value', [], 1);
  blocker(missing, 'STAGE_PREREQUISITE');
  assert.deepEqual(missing.next, [shellCommand(['ghostship', 'plan', '--run', run, '--file', join(run, 'inputs', 'plan.json')])]);
  await savePlan(run, [valueSlice]);
  const fullCommand = shellCommand(['ghostship', 'build-gate', '--run', run]);
  assert.deepEqual((await sliceGate(run, 'value')).next, [fullCommand]);
  const result = await runNode(join(root, 'cli.mjs'), ['build-gate', '--run', run, '--slice', 'value']);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, 'build-gate (slice value): PASS ' + run + '\n' + fullCommand + '\n');
  await buildCli(run);
  assert.deepEqual((await sliceGate(run, 'value')).next, []);
});

test('replay rejects a plan input pin outside its attempt directory even with a matching digest', async (t) => {
  const { start } = setup(t);
  const run = await start(['--workers', '2']);
  await saveBrief(run);
  await savePlan(run, [valueSlice]);
  const entries = readFileSync(ledger(run), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const plan = entries.at(-1);
  const input = plan.inputs.file;
  input.file = write(join(run, 'inputs', 'input.json'), readFileSync(input.file));
  assert.equal(sha256(readFileSync(input.file)), input.sha256);
  write(ledger(run), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  blocker(await cli(['status', '--run', run], 2), 'CORRUPT_LEDGER');
});

test('replay also requires an optional contract critic to belong to its attempt', async (t) => {
  const { dir, start } = setup(t);
  const run = await start();
  await saveBrief(run);
  const file = write(join(dir, 'contract.json'), contractSpec());
  const critic = write(join(dir, 'critic.json'), criticSpec(file));
  await contractCli(run, file, critic);
  const entries = readFileSync(ledger(run), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  entries.at(-1).inputs.critic.file = critic;
  write(ledger(run), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  blocker(await cli(['status', '--run', run], 2), 'CORRUPT_LEDGER');
});

test('plan validation rejects invalid dependencies, paths, coverage and schemas', async (t) => {
  const { start } = setup(t);
  const run = await start(['--workers', '2']);
  await saveBrief(run, { writeSet: [...briefSpec().writeSet, testWrite], outOfScopePaths: [row('private/')] });
  const cases = [
    ['PLAN_UNDECLARED_PATH', [valueSlice, testSlice, slice('other', [row('other.mjs')])]],
    ['PLAN_OUT_OF_SCOPE', [valueSlice, testSlice, slice('other', [row('private/value.mjs')])]],
    ['PLAN_UNCOVERED_WRITESET', [valueSlice]],
    ['PLAN_CYCLE', [{ ...valueSlice, dependsOn: ['tests'] }, { ...testSlice, dependsOn: ['value'] }]],
    ['INVALID_PLAN', [{ ...valueSlice, dependsOn: ['missing'] }, testSlice]],
    ['INVALID_PLAN', [{ ...valueSlice, dependsOn: ['value'] }, testSlice]],
    ['INVALID_PLAN', [{ ...valueSlice, dependsOn: ['tests', 'tests'] }, testSlice]],
    ['INVALID_PLAN', [valueSlice, { ...testSlice, id: 'value' }]],
    ['INVALID_PLAN', [{ ...valueSlice, repo: 'missing' }, testSlice]],
    ['INVALID_PLAN', [slice('value', [row('../value.mjs')]), testSlice]],
    ['INVALID_PLAN', [slice('value', [row('value.mjs'), row('./value.mjs')]), testSlice]],
    ['INVALID_PLAN', [{ ...valueSlice, extra: true }, testSlice]],
  ];
  for (const [code, slices] of cases) blocker(await savePlan(run, slices, 1), code);
  const valid = await savePlan(run, [{ ...valueSlice, repo: 'app', writeSet: [row('./value.mjs')] }, testSlice,
    slice('revisit', [row('value.mjs')])]);
  const plan = await readJson(valid.engine.artifacts.plan.file);
  assert.deepEqual(plan.slices[0].writeSet, [row('value.mjs', 'app')]);
  assert.deepEqual(plan.waves.map(({ slices }) => slices), [['value', 'tests'], ['revisit']]);
});

test('parallel worktree checks write only distinct logs and cannot satisfy or replace the full gate', async (t) => {
  const { dir, app, start } = setup(t);
  const layer = join(dir, 'layer');
  write(join(layer, 'ghostship.json'), { checks: [{ id: 'cwd', argv: [process.execPath, '-e', 'console.log(process.cwd())'] }] });
  const run = await start(['--workers', '2', '--project', layer]);
  await saveBrief(run, { writeSet: [...briefSpec().writeSet, testWrite] });
  await savePlan(run, [valueSlice, testSlice]);
  const first = worktree(dir, app, 'state worktree', app.head), second = worktree(dir, app, 'test worktree');
  write(join(second, testWrite.path), 'export const tested = true;\n');
  const testsHead = commit(second, 'Add the slice test');
  const before = readFileSync(ledger(run));
  const lock = join(run, '.write-lock');
  mkdirSync(lock);
  const results = await Promise.all([
    sliceGate(run, 'value', ['--checkout', 'app=' + first]),
    sliceGate(run, 'tests', ['--checkout', second]),
    sliceGate(run, 'value', ['--checkout', 'app=' + first]),
  ]);
  assert.equal(new Set(results.map(({ checks }) => checks[0].logs.stdout)).size, 3);
  for (const [index, verdict] of results.entries()) {
    assert.equal(verdict.attempt, null);
    assert.equal(verdict.engine.wave, 0);
    assert.equal(verdict.checks.length, 1);
    assert.equal(readFileSync(verdict.checks[0].logs.stdout, 'utf8').trim(), index === 1 ? second : first);
    assert.match(basename(verdict.checks[0].logs.stdout), /^slice-(?:value|tests)-[0-9a-f]+-0\.stdout\.log$/);
  }
  assert.ok(existsSync(lock));
  rmdirSync(lock);
  write(join(first, testWrite.path), 'export const sibling = true;\n');
  commit(first, 'Touch the sibling test');
  const breach = await sliceGate(run, 'value', ['--checkout', first], 1);
  blocker(breach, 'PARALLEL_WRITESET_BREACH');
  assert.deepEqual(breach.next, []);
  gitTest(first, 'config', 'diff.relative', 'true');
  blocker(await sliceGate(run, 'tests', ['--checkout', join(first, 'test')], 1), 'PARALLEL_WRITESET_BREACH');
  blocker(await reviewPrep(run, 1), 'STAGE_PREREQUISITE');
  assert.deepEqual(readFileSync(ledger(run)), before);
  assert.equal(existsSync(join(run, 'stages', 'build-gate')), false);
  gitTest(app.dir, 'merge', '--no-ff', '-m', 'Combine parallel slices', testsHead);
  const full = await buildCli(run);
  assert.equal(full.engine.files, 2);
  const fullLedger = readFileSync(ledger(run));
  await sliceGate(run, 'tests', ['--checkout', second]);
  await sliceGate(run, 'value', ['--checkout', first], 1);
  assert.deepEqual(readFileSync(ledger(run)), fullLedger);
  assert.deepEqual(readdirSync(join(run, 'stages', 'build-gate')), ['attempt-1']);
  assert.equal((await inspectRun(run)).latest['build-gate'].attempt, full.attempt);
  await reviewPrep(run);
});

test('slice refs require the matching worktree only when a configured check applies', async (t) => {
  const { dir, app, peer, start } = setup(t, { multi: true });
  const other = worktree(dir, app, 'other head');
  write(join(other, 'value.mjs'), 'export const value = 7;\n');
  const head = commit(other, 'Implement a separate revision');
  for (const repo of ['peer', 'app']) {
    const layer = join(dir, 'layer-' + repo);
    write(join(layer, 'ghostship.json'), { checks: [{ id: 'cwd', repo, argv: [process.execPath, '-e', 'console.log(process.cwd())'] }] });
    const run = await start(['--workers', '2', '--project', layer]);
    await saveBrief(run, { writeSet: [change('value.mjs', 'modify', 'production', 'app')] });
    await savePlan(run, [slice('value', [row('value.mjs', 'app')])]);
    const byHead = await sliceGate(run, 'value', ['--head', 'app=' + head], repo === 'app' ? 2 : 0);
    assert.equal(byHead.engine.repos[0].headSha, head);
    if (repo === 'app') blocker(byHead, 'SLICE_CHECKOUT_REQUIRED');
    else assert.deepEqual(byHead.checks, []);
    write(join(app.dir, 'untracked.txt'), 'Pending local work.\n');
    const sameHead = await sliceGate(run, 'value', ['--head', 'app=' + app.head], repo === 'app' ? 2 : 0);
    assert.equal(sameHead.engine.repos[0].headSha, app.head);
    if (repo === 'app') blocker(sameHead, 'SLICE_CHECKOUT_REQUIRED');
    else assert.deepEqual(sameHead.checks, []);
    const checked = await sliceGate(run, 'value', ['--checkout', 'app=' + other]);
    assert.equal(checked.checks.length, repo === 'app' ? 1 : 0);
    blocker(await sliceGate(run, 'value', ['--checkout', 'app=' + peer.dir], 1), 'SLICE_CHECKOUT_MISMATCH');
    blocker(await sliceGate(run, 'value', ['--head', 'app=--help'], 1), 'SLICE_REF_INVALID');
    blocker(await sliceGate(run, 'missing', [], 1), 'SLICE_NOT_FOUND');
    for (const flags of [['--head', 'absent=HEAD'], ['--head', 'app='], ['--base', 'app=HEAD', '--base', 'app=HEAD'],
      ['--checkout', 'app=' + other, '--head', 'app=HEAD']]) {
      blocker(await sliceGate(run, 'value', flags, 2), 'CLI_USAGE');
    }
    for (const flag of ['checkout', 'head', 'base']) {
      blocker(await cli(['build-gate', '--run', run, '--' + flag, 'app=HEAD'], 2), 'CLI_USAGE');
    }
  }
});

test('slice checkout normalizes subdirectories and aliases, and rejects Git metadata and non-worktrees', async (t) => {
  const { dir, app, start } = setup(t);
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; });
  write(join(app.dir, 'test', 'root.test.mjs'), 'throw new Error("Root test ran");\n');
  write(join(app.dir, 'src', 'fixture.mjs'), 'export const fixture = true;\n');
  gitTest(app.dir, 'branch', '-f', 'baseline', commit(app.dir, 'Add root and nested fixtures'));
  write(join(app.dir, 'value.mjs'), 'export const value = 3;\n');
  const tree = worktree(dir, app, 'slice worktree', commit(app.dir, 'Revise the value'));
  const link = join(dir, 'worktree alias');
  symlinkSync(tree, link, process.platform === 'win32' ? 'junction' : 'dir');
  const layer = join(dir, 'layer');
  write(join(layer, 'ghostship.json'), { checks: [{ id: 'tests', argv: [process.execPath, '--test'] }] });
  const run = await start(['--workers', '2', '--project', layer]);
  await saveBrief(run);
  await savePlan(run, [valueSlice]);
  for (const checkout of [join(tree, 'src'), link]) {
    const result = await sliceGate(run, 'value', ['--checkout', checkout], 1);
    blocker(result, 'LAYER2_CHECK_FAILED');
    assert.match(readFileSync(result.checks[0].logs.stdout, 'utf8'), /Root test ran/);
  }
  for (const checkout of [join(app.dir, '.git'), dir]) {
    blocker(await sliceGate(run, 'value', ['--checkout', checkout], 1), 'SLICE_CHECKOUT_MISMATCH');
  }
});

test('slice checks fail if a successful check leaves a clean worktree at a different HEAD', async (t) => {
  const { dir, app, start } = setup(t);
  const tree = worktree(dir, app, 'slice worktree', app.head);
  const layer = join(dir, 'layer');
  const script = 'require("node:child_process").execFileSync("git", ["checkout", "--detach", process.argv[1]])';
  write(join(layer, 'ghostship.json'), { checks: [{ id: 'move-head', argv: [process.execPath, '-e', script, app.base] }] });
  const run = await start(['--workers', '2', '--project', layer]);
  await saveBrief(run);
  await savePlan(run, [valueSlice]);
  const result = await sliceGate(run, 'value', ['--checkout', tree], 1);
  assert.equal(result.checks[0].status, 'pass');
  assert.deepEqual(result.checks[1], { id: 'worktree', repo: 'app', status: 'fail', code: 'BUILD_HEAD_CHANGED' });
  blocker(result, 'BUILD_HEAD_CHANGED');
  assert.equal(gitTest(tree, 'status', '--porcelain'), '');
  assert.equal(gitTest(tree, 'rev-parse', 'HEAD'), app.base);
});

test('a later wave may subtract only an ancestral base with changes covered by earlier waves', async (t) => {
  const { dir, app, start } = setup(t);
  const run = await start(['--workers', '2']);
  const feature = 'extra.mjs';
  await saveBrief(run, { writeSet: [...briefSpec().writeSet, change(feature)] });
  await savePlan(run, [valueSlice, slice('extra', [row(feature)], ['value'])]);
  const good = worktree(dir, app, 'wave one', app.head);
  write(join(good, feature), 'export const extra = 1;\n');
  const goodHead = commit(good, 'Implement the later wave');
  const pass = await sliceGate(run, 'extra', ['--head', goodHead, '--base', app.head]);
  assert.equal(pass.engine.wave, 1);
  assert.equal(pass.engine.repos[0].mergeBase, app.head);
  assert.equal(pass.engine.files, 1);
  blocker(await sliceGate(run, 'extra', ['--checkout', good], 1), 'PARALLEL_WRITESET_BREACH');
  blocker(await sliceGate(run, 'extra', ['--checkout', good, '--base', goodHead], 1), 'SLICE_BASE_UNDECLARED');
  const bad = worktree(dir, app, 'bad base', app.head);
  write(join(bad, 'outside.md'), 'Scope violation.\n');
  const badBase = commit(bad, 'Hide an undeclared document');
  write(join(bad, feature), 'export const extra = 2;\n');
  commit(bad, 'Implement above an invalid base');
  blocker(await sliceGate(run, 'extra', ['--checkout', bad, '--base', badBase], 1), 'SLICE_BASE_UNDECLARED');
  blocker(await sliceGate(run, 'extra', ['--checkout', good, '--base', badBase], 1), 'SLICE_BASE_INVALID');
  blocker(await sliceGate(run, 'extra', ['--checkout', good, '--base', 'missing'], 1), 'SLICE_REF_INVALID');
});

test('slice reuse pins apply only to explicit in-slice targets and full build enforces every pin', async (t) => {
  const { dir, app, start } = setup(t);
  write(join(app.dir, 'helper.mjs'), 'export const make = () => 1;\n');
  gitTest(app.dir, 'branch', '-f', 'baseline', commit(app.dir, 'Add the reusable helper'));
  write(join(app.dir, 'value.mjs'), 'export const value = 8;\n');
  write(join(app.dir, 'consumer.mjs'), 'export const consumed = 1;\n');
  commit(app.dir, 'Introduce two slice changes');
  const run = await start(['--workers', '2']);
  const pin = { path: 'helper.mjs', symbol: 'make', target: 'consumer.mjs' };
  await saveBrief(run, { writeSet: [...briefSpec().writeSet, change('consumer.mjs')], reusePins: [pin] });
  await savePlan(run, [valueSlice, slice('consumer', [row('consumer.mjs')])]);
  blocker(await sliceGate(run, 'consumer', [], 1), 'REUSE_PIN_UNUSED');
  blocker(await buildCli(run, 1), 'REUSE_PIN_UNUSED');

  const split = worktree(dir, app, 'value-only', 'baseline');
  write(join(split, 'value.mjs'), 'export const value = 8;\n');
  commit(split, 'Update the slice alone');
  assert.equal((await sliceGate(run, 'value', ['--checkout', split])).engine.files, 1);
  write(join(app.dir, 'consumer.mjs'), 'import { make } from "./helper.mjs";\nexport const consumed = make();\n');
  commit(app.dir, 'Use the pinned helper');
  await buildCli(run);
});
