import assert from 'node:assert/strict';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectRun, readLedger } from '../lib/gate.mjs';
import { git, readJson, runCommand, shellCommand } from '../lib/platform.mjs';
import { briefSpec, buildCli, cli, commit, fixture, frontHalf, gitTest, repoFixture, write } from './helpers.mjs';

const row = (path, action = 'create') => ({ path, action, kind: 'production' });
const blocker = (verdict, code) => assert.ok(verdict.blockers.some((item) => item.code === code), JSON.stringify(verdict));
const saveBrief = (run, data, exit = 0, cwd = run) =>
  cli(['brief', '--run', run, '--file', write(join(cwd, 'brief-spec.json'), data)], exit);
const amend = (run, paths, flags = [], exit = 0) => cli(['amend', '--run', run,
  ...paths.flatMap((path) => ['--add-write', path]), '--reason', 'The caller needs this path.', ...flags], exit);

function setup(t) {
  const dir = fixture(t);
  const app = repoFixture(join(dir, 'app'));
  const kit = repoFixture(join(dir, 'kit')).dir;
  write(join(kit, 'cli.mjs'), 'console.log("AI Review Kit v2.6.4");\n');
  commit(kit, 'Fake Kit accepts help');
  const idea = write(join(dir, 'idea.md'), 'Get a verified revision.\n');
  const start = async (project, specs = [app.spec]) => (await cli(['start', '--workspace', dir, '--idea', idea,
    '--kit', kit, ...specs.flatMap((spec) => ['--repo', spec]), ...(project ? ['--project', project] : [])])).run;
  return { dir, app, kit, start };
}

test('brief rejects invalid scope and anchors mutations and reuse to the base', async (t) => {
  const { app, start } = setup(t);
  const run = await start();
  write(join(app.dir, 'new.mjs'), 'export const brandNew = 1;\n');
  commit(app.dir, 'Introduce new file after base');
  for (const patch of [
    { sourceNetLines: 5 }, { schema: 2 }, { acceptance: [] }, { budget: { prodLinesHard: 0 } },
    ...['', '../value.mjs', 'a/../value.mjs', '/value.mjs', 'R:/value.mjs', 'a\\b', 'a*b', 'a?b', 'a[b'].map((path) => ({ writeSet: [row(path)] })),
    { writeSet: [row('new.mjs', 'modify')] }, { writeSet: [row('new.mjs', 'delete')] },
    { reusePins: [{ path: 'new.mjs', symbol: 'brandNew' }] }, { reusePins: [{ path: 'value.mjs', symbol: 'brandNew' }] },
    { outOfScopePaths: [{ path: 'value.mjs' }] }, { writeSet: [row('dir/new.mjs')], outOfScopePaths: [{ path: 'dir/' }] },
    { openQuestions: [{ id: 'a', question: 'Choose', options: ['one', 'two'], answer: 'three' }] },
  ]) blocker(await saveBrief(run, briefSpec(patch), 1), 'INVALID_BRIEF');
  gitTest(app.dir, 'config', 'core.ignorecase', 'false');
  blocker(await saveBrief(run, briefSpec({ writeSet: [row('VALUE.mjs', 'modify')] }), 1), 'INVALID_BRIEF');
  gitTest(app.dir, 'config', 'core.ignorecase', 'true');
  const valid = await saveBrief(run, briefSpec({ writeSet: [row('./VALUE.mjs', 'delete')] }));
  assert.equal((await readJson(valid.engine.artifacts.brief.file)).writeSet[0].path, 'value.mjs');
});

test('questions survive attempts and a passing brief locks the file route', async (t) => {
  const { dir, app, kit, start } = setup(t);
  const run = await start();
  unlinkSync(join(kit, 'cli.mjs'));
  const file = write(join(dir, 'brief.json'), briefSpec({
    outcome: 'A dash \u2014 normalized only in the promises.',
    openQuestions: ['first', 'second'].map((id) => ({ id, question: id, options: ['one', 'two words'] })),
  }));
  const pending = await cli(['brief', '--run', run, '--file', 'brief.json'], 1, dir);
  blocker(pending, 'OPEN_QUESTIONS_PENDING');
  assert.equal(pending.inputs.file.file, file);
  assert.deepEqual(pending.next, [shellCommand(['ghostship', 'brief', '--run', run, '--answer', 'first=one'])]);
  blocker(await buildCli(run, 1), 'STAGE_PREREQUISITE');
  blocker(await cli(['brief', '--run', run, '--answer', 'first=invalid'], 1), 'INVALID_BRIEF');
  const partial = await cli(['brief', '--run', run, '--answer', 'first=two words', '--authority', 'Operator decision'], 1);
  assert.equal(partial.inputs.priorBrief.attempt, pending.attempt);
  assert.match(partial.next[0], /--answer second=one/);
  const pass = await cli(['brief', '--run', run, '--answer', 'second=one']);
  const saved = await readJson(pass.engine.artifacts.brief.file);
  assert.equal(saved.openQuestions[0].authority, 'Operator decision');
  assert.equal(readFileSync(pass.engine.artifacts.promises.file, 'utf8'), readFileSync(join(run, 'brief-promises.md'), 'utf8'));
  assert.doesNotMatch(readFileSync(join(run, 'brief-promises.md'), 'utf8'), /[\u2013\u2014]/);
  blocker(await cli(['brief', '--run', run, '--file', file], 1), 'BRIEF_ALREADY_LOCKED');
  write(join(app.dir, 'value.mjs'), 'export const value = 3;\n');
  gitTest(app.dir, 'branch', '-f', 'baseline', app.head);
  commit(app.dir, 'Implement after both repository references moved');
  assert.equal((await inspectRun(run)).stages.brief.stale, false);
  await buildCli(run);
});

test('port budgets come from committed source ranges and blobs', async (t) => {
  const { app, start } = setup(t);
  for (const sourceRef of [app.head, app.base + '..' + app.head]) {
    const run = await start();
    const verdict = await saveBrief(run, briefSpec({ taskKind: 'port', port: { sourceRef, adapterLines: 1 } }));
    const saved = await readJson(verdict.engine.artifacts.brief.file);
    assert.equal(saved.port.sourceProdLines, 2);
    assert.equal(saved.effectiveProdLinesHard, 4);
    blocker(await amend(run, ['next.mjs'], [], 1), 'AMEND_APPROVAL_REQUIRED');
    const accepted = await amend(run, ['next.mjs'], ['--approve']);
    assert.equal((await readJson(accepted.engine.artifacts.brief.file)).effectiveProdLinesHard, 4);
  }
  const run = await start();
  const port = await saveBrief(run, briefSpec({ taskKind: 'port', writeSet: [row('target.mjs')], port: { sourcePath: 'value.mjs' } }));
  const saved = await readJson(port.engine.artifacts.brief.file);
  assert.equal(saved.effectiveProdLinesHard, 2);
  assert.deepEqual(saved.outOfScopePaths, [{ repo: 'app', path: 'value.mjs' }]);
  blocker(await buildCli(run, 1), 'OUT_OF_SCOPE_TOUCHED');
  const bad = await start();
  blocker(await saveBrief(bad, briefSpec({ taskKind: 'port', port: { sourceRef: app.head, sourceNetLines: 1 } }), 1), 'INVALID_BRIEF');
});

test('amend limits are cumulative and a rejection cannot supersede the accepted scope', async (t) => {
  const { app, start } = setup(t);
  const run = await start();
  const built = await frontHalf(run, { outOfScopePaths: [{ path: 'private/' }] });
  const first = await amend(run, ['app:a.mjs', 'b.mjs', 'c.mjs'], ['--budget', '23']);
  assert.equal(first.engine.unapproved, 1);
  assert.equal((await inspectRun(run)).stages['build-gate'].stale, true);
  blocker(await amend(run, ['d.mjs', 'e.mjs', 'f.mjs'], [], 1), 'AMEND_APPROVAL_REQUIRED');
  blocker(await amend(run, [], ['--budget', '25'], 1), 'AMEND_APPROVAL_REQUIRED');
  blocker(await amend(run, ['private/no.mjs'], ['--approve'], 1), 'OUT_OF_SCOPE_AMENDMENT');
  const second = await amend(run, ['d.mjs'], ['--budget', '24']);
  assert.equal(second.inputs.priorAmend.attempt, first.attempt);
  write(join(app.dir, 'a.mjs'), 'export const a = 1;\n');
  write(join(app.dir, 'extra.mjs'), 'export const extra = 1;\n');
  commit(app.dir, 'Add a declared file and an extra file');
  assert.equal((await inspectRun(run)).stages.amend.stale, false);
  blocker(await buildCli(run, 1), 'WRITESET_DRIFT');
  blocker(await amend(run, ['extra.mjs'], [], 1), 'AMEND_APPROVAL_REQUIRED');
  unlinkSync(join(app.dir, 'extra.mjs'));
  commit(app.dir, 'Remove unwanted file');
  const current = await buildCli(run);
  assert.equal(current.inputs.upstream.amend.attempt, second.attempt);
  assert.ok(current.attempt > built.attempt);
  assert.match((await cli(['status', '--run', run])).next[0], /ghostship review prep/);
  const amendment = write(join(run, 'amend.json'), { adds: [{ path: 'extra.mjs', reason: 'Finish the scope.' }] });
  assert.equal((await cli(['amend', '--run', run, '--file', amendment, '--approve'])).engine.approved, true);
});

test('build gate checks committed scope, ignored test neighbors, binary paths and whitespace', async (t) => {
  const { app, start } = setup(t);
  const run = await start();
  await saveBrief(run, briefSpec({ writeSet: [...briefSpec().writeSet, row('asset.bin')], outOfScopePaths: [{ path: 'private/' }] }));
  write(join(app.dir, 'asset.bin'), Buffer.from([0, 1, 2]));
  blocker(await buildCli(run, 1), 'BUILD_WORKTREE_DIRTY');
  write(join(app.dir, 'lib', '__tests__', 'value.spec.ts'), 'test("value", () => {});\n');
  commit(app.dir, 'Add binary asset and sibling test');
  const pass = await buildCli(run);
  assert.equal(pass.engine.prodLines, 2);
  assert.equal(pass.engine.files, 3);
  assert.equal(pass.engine.repos[0].mergeBase, app.base);
  write(join(app.dir, 'other.mjs'), 'export const n = 2;\n');
  commit(app.dir, 'Introduce unapproved drift');
  const drift = await buildCli(run, 1);
  blocker(drift, 'WRITESET_DRIFT');
  assert.match(drift.next[0], /ghostship amend --run .*--add-write app:other\.mjs/);
  write(join(app.dir, 'private', 'README.md'), 'Protected.\n');
  commit(app.dir, 'Touch protected document');
  blocker(await buildCli(run, 1), 'OUT_OF_SCOPE_TOUCHED');
  write(join(app.dir, 'value.mjs'), 'export const value = 5;  \n');
  commit(app.dir, 'Introduce trailing whitespace');
  blocker(await buildCli(run, 1), 'DIFF_CHECK_FAILED');
});

test('configured paths and excessive production lines escalate the ledger before the stage attempt', async (t) => {
  const { dir, app, start } = setup(t);
  const layer = join(dir, 'layer');
  write(join(layer, 'project.json'), { moneyPaths: ['^special/'] });
  const ghostship = write(join(layer, 'ghostship.json'), { riskPaths: ['^high/'] });
  const riskRun = await start(layer);
  await frontHalf(riskRun);
  write(join(app.dir, 'special', 'notes.md'), 'Risk applies to documentation too.\n');
  commit(app.dir, 'Add an undeclared risk path');
  const risk = await buildCli(riskRun, 1);
  blocker(risk, 'UNDECLARED_RISK_PATH');
  assert.equal(risk.profile, 'critical');
  assert.match(risk.next[0], /--approve/);
  blocker(await amend(riskRun, ['special/notes.md'], [], 1), 'AMEND_APPROVAL_REQUIRED');
  await amend(riskRun, ['special/notes.md'], ['--approve']);
  await buildCli(riskRun);
  const declared = await start(layer);
  assert.equal((await saveBrief(declared, briefSpec({ writeSet: [row('high/example.mjs')] }))).profile, 'critical');
  write(ghostship, {});
  blocker(await buildCli(riskRun, 1), 'LAYER2_CHANGED');
  write(ghostship, { riskPaths: ['^high/'] });
  const large = await start();
  await saveBrief(large, briefSpec({ budget: { prodLinesHard: 300 }, writeSet: [...briefSpec().writeSet, row('special/notes.md')] }));
  write(join(app.dir, 'value.mjs'), Array.from({ length: 301 }, (_, i) => '// Line ' + i + '\n').join(''));
  commit(app.dir, 'Exceed the production line budget');
  const verdict = await buildCli(large, 1);
  blocker(verdict, 'BUDGET_EXCEEDED');
  assert.equal(verdict.profile, 'critical');
  assert.equal(verdict.engine.prodLines, 302);
  const { entries } = await readLedger(large);
  assert.equal(entries.at(-2).kind, 'profile-escalation');
  assert.equal(entries.at(-1).profile, 'critical');
});

test('reuse requires a bound identifier used by an added line, including pre-existing imports', async (t) => {
  const { app, start } = setup(t);
  write(join(app.dir, 'helper.mjs'), 'export const make = () => 1;\n');
  write(join(app.dir, 'consumer.mjs'), 'import { make as existing } from "./helper.mjs";\nexport const prior = 1;\n');
  gitTest(app.dir, 'branch', '-f', 'baseline', commit(app.dir, 'Anchor helper and pre-existing import'));
  const run = await start();
  await saveBrief(run, briefSpec({ writeSet: [row('consumer.mjs', 'modify')], reusePins: [{ path: 'helper.mjs', symbol: 'make' }] }));
  blocker(await buildCli(run, 1), 'EMPTY_DIFF');
  write(join(app.dir, 'consumer.mjs'), 'import { make as existing } from "./helper";\n// existing()\nexport const prior = { existing: "existing" }.existing;\n');
  commit(app.dir, 'Add fake references');
  blocker(await buildCli(run, 1), 'REUSE_PIN_UNUSED');
  write(join(app.dir, 'consumer.mjs'), 'import { make as existing } from "./helper.mjs";\nexport const prior = existing();\n');
  commit(app.dir, 'Use the existing binding');
  await buildCli(run);
});

test('external checks capture each stream and distinguish pass, fail, unknown and untouched repositories', async (t) => {
  const { dir, app, start } = setup(t);
  const peer = repoFixture(join(dir, 'peer'));
  gitTest(peer.dir, 'branch', '-f', 'baseline', peer.head);
  for (const exit of [0, 1, 2]) {
    const layer = join(dir, 'layer' + exit);
    const argv = [process.execPath, '-e', 'console.log(process.cwd());console.error("stderr");process.exit(' + exit + ')'];
    write(join(layer, 'ghostship.json'), { checks: [{ id: 'check', argv }, { id: 'skip', repo: 'peer', argv }] });
    const run = await start(layer, [app.spec, peer.spec.replace(/^app=/, 'peer=')]);
    await saveBrief(run, briefSpec({ writeSet: [{ ...briefSpec().writeSet[0], repo: 'app' }] }));
    const verdict = await buildCli(run, exit);
    assert.equal(verdict.checks.length, 1);
    assert.equal(verdict.checks[0].status, ['pass', 'fail', 'unknown'][exit]);
    assert.equal(readFileSync(verdict.checks[0].logs.stdout, 'utf8').trim(), app.dir);
    assert.equal(readFileSync(verdict.checks[0].logs.stderr, 'utf8').trim(), 'stderr');
    if (exit) blocker(verdict, exit === 1 ? 'LAYER2_CHECK_FAILED' : 'LAYER2_CHECK_UNKNOWN');
  }
});

test('external timeout stops the process tree and read-only Git rejects diff output switches', async (t) => {
  const dir = fixture(t);
  const marker = join(dir, 'descendant.txt');
  const child = 'setTimeout(() => require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "ran"), 900)';
  const parent = 'require("node:child_process").spawn(process.execPath, ["-e", ' + JSON.stringify(child) + ']);setTimeout(() => {}, 4000)';
  const result = await runCommand([process.execPath, '-e', parent], { cwd: dir, timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
  for (const option of ['-o', '--output=test', '--output-indicator-new=X']) {
    assert.throws(() => git(dir, ['diff', option]), /Unsupported Git option/);
  }
});
