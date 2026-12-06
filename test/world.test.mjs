import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectRun } from '../lib/gate.mjs';
import { readJson, runNode, sha256 } from '../lib/platform.mjs';
import { readRun } from '../lib/run.mjs';
import { briefSpec, buildCli, cli, commit, contractCli, contractSpec, criticSpec, fixture, gitTest,
  kitDirectory, repoFixture, root, write } from './helpers.mjs';

const idea = 'Return the revised value.';
const probeScript = `
import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { value } from './value.mjs';
const [axis, mode, trace] = process.argv.slice(2);
if (trace) appendFileSync(trace, axis + '\\n');
if (mode === 'timeout') await new Promise((resolve) => setTimeout(resolve, 60000));
if (mode === 'dirty') writeFileSync('untracked.txt', 'created by the probe');
if (mode === 'clean') unlinkSync('untracked.txt');
if (mode === 'head') execFileSync('git', ['commit', '--allow-empty', '-m', 'Moved during probe']);
if (mode === 'restore-head') execFileSync('git', ['reset', '--soft', 'HEAD^']);
console.log(axis + ' observed ' + value);
if ((value & ({ a: 1, b: 2 }[axis] ?? 0)) !== 0) {
  console.error('open axis ' + axis);
  process.exitCode = 2;
}
`;

const ruleSource = { kind: 'idea', text: idea };
const oldRule = { id: 'old', polarity: 'forbid', statement: 'Do not return the old value.', source: ruleSource };
const currentRule = { id: 'current', polarity: 'forbid', statement: 'Do not omit the value.', source: { path: 'value.mjs', text: 'value = 8' } };
const requiredRule = { id: 'return', polarity: 'require', statement: 'Return the stored value.' };
const commandProbe = (axis) => ({ kind: 'command', argv: [process.execPath, 'probe.mjs', axis] });
const axis = (id, ring) => ({ id, ring, target: 'Resolve ' + id, probe: commandProbe(id) });
const worldData = () => ({ schema: 1, rules: [], axes: [axis('a', 'core'), axis('b', 'ring2'), axis('c', 'failure')] });

async function setup(t, flags = ['--world'], open = 0) {
  const dir = fixture(t);
  const app = repoFixture(join(dir, 'app'));
  gitTest(app.dir, 'checkout', 'baseline');
  write(join(app.dir, 'value.mjs'), 'export const value = 8;\n');
  write(join(app.dir, 'probe.mjs'), probeScript);
  commit(app.dir, 'Add executable probe to baseline');
  gitTest(app.dir, 'checkout', '-B', 'main', 'baseline');
  const change = (value) => {
    write(join(app.dir, 'value.mjs'), 'export const value = ' + value + ';\n');
    return commit(app.dir, 'Observe value ' + value);
  };
  change(open);
  const args = ['start', '--workspace', dir, '--repo', app.spec, '--kit', kitDirectory(), '--profile', 'quick',
    '--idea', write(join(dir, 'idea.md'), idea)];
  const { run } = await cli([...args, ...flags]);
  const brief = await cli(['brief', '--run', run, '--file', write(join(dir, 'brief.json'), briefSpec())]);
  const file = (name, data) => write(join(dir, name + '.json'), data);
  const spec = (worldFile, flags = [], exit = 0) => cli(['world', 'spec', '--run', run, '--file', worldFile, ...flags], exit);
  const check = (flags = [], exit = 0) => cli(['world', 'check', '--run', run, ...flags], exit);
  const reinject = (exit = 0) => cli(['world', 'reinject', '--run', run], exit);
  const receipt = (worldFile, overrides = {}) => file('lens', {
    schema: 1, worldSha256: sha256(readFileSync(worldFile)), lens: { vendor: 'other', model: 'reviewer', kind: 'cross-domain' },
    verdict: 'PASS', missingRules: [], missingAxes: [], blockers: [], ...overrides,
  });
  return { dir, app, run, args, brief, change, file, spec, check, reinject, receipt };
}

const code = ({ blockers }) => blockers[0]?.code;
const observation = (verdict) => readJson(verdict.engine.artifacts.observation.file);

async function review(run, finding) {
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const prep = await cli(['review', 'prep', '--run', run]);
    const packet = await readJson(prep.engine.artifacts.packet.file);
    const flags = packet.expectedPasses.flatMap((pass, index) => ['--findings', write(join(run, 'inputs', pass + '.json'),
      { pass, packetId: packet.packetId, findings: finding && index === 0 ? [finding] : [] })]);
    if (finding) flags.push('--filter', write(join(run, 'inputs', 'filter.json'), [{ id: finding.id, verdict: 'KEEP' }]));
    const gate = await cli(['review', 'gate', '--run', run, ...flags], finding ? 1 : 0);
    if (finding) return { prep, gate };
    const verify = await cli(['verify', '--run', run]);
    return { prep, verify };
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
}

test('default runs and v0.1 init records elide world stages until voluntary opt-in', async (t) => {
  const f = await setup(t, []);
  const file = join(f.run, 'ledger.jsonl');
  const [init, ...events] = readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse);
  assert.equal(init.world, false);
  delete init.world;
  delete init.requireLens;
  delete init.vendor;
  write(file, [init, ...events].map((event) => JSON.stringify(event)).join('\n') + '\n');
  assert.equal(code(await cli([...f.args, '--require-lens'], 2)), 'CLI_USAGE');
  assert.equal(code(await f.reinject(1)), 'WORLD_SPEC_REQUIRED');
  assert.match(f.brief.next[0], /ghostship build-gate/);
  await buildCli(f.run);
  await review(f.run);
  assert.equal((await inspectRun(f.run)).events.some(({ stage }) => stage?.startsWith('world-')), false);
  const spec = await f.spec(f.file('world', worldData()));
  const state = await inspectRun(f.run);
  for (const stage of ['build-gate', 'review-prep', 'verify']) assert.ok(state.stages[stage].staleReasons.includes('FRONT_HALF_REQUIRED'));
  assert.match(spec.next[0], /ghostship build-gate/);
  const escalated = await cli(['status', '--run', f.run, '--profile', 'critical', '--reason', 'Additional risk'], 1);
  assert.match(escalated.next[0], /ghostship contract/);
  assert.ok((await inspectRun(f.run)).stages['world-spec'].staleReasons.includes('PROFILE_ESCALATED'));
  const contractFile = f.file('contract', contractSpec());
  const contract = await contractCli(f.run, contractFile, f.file('critic', criticSpec(contractFile)));
  assert.match(contract.next[0], /ghostship world spec .*--lens/);
  const world = f.file('world', worldData());
  const critical = await f.spec(world, ['--lens', f.receipt(world)]);
  assert.deepEqual(critical.inputs.upstream.contract.attempt, contract.attempt);
  assert.ok(readFileSync(critical.engine.artifacts.bridge.file, 'utf8')
    .startsWith(readFileSync(contract.engine.artifacts.bridge.file, 'utf8').trimEnd()));
});

test('world spec enforces rule lineage, anchors, coverage and command probe floors', async (t) => {
  const f = await setup(t);
  const invalid = async (change, expected) => {
    const world = worldData();
    change(world);
    assert.equal(code(await f.spec(f.file('world', world), [], 1)), expected);
  };
  assert.match(f.brief.next[0], /ghostship world spec .*--file/);
  assert.equal(code(await buildCli(f.run, 1)), 'STAGE_PREREQUISITE');
  for (const source of [{ path: 'missing.txt', text: 'value' }, { kind: 'idea', text: 'not in idea' }]) {
    await invalid((world) => { world.rules = [{ ...oldRule, source }]; }, 'WORLD_RULE_ANCHOR_MISSING');
  }
  await invalid((world) => { world.rules = [{ ...oldRule, supersedes: ['current'] }, currentRule]; }, 'INVALID_WORLD');
  await invalid((world) => { world.rules = [oldRule, { ...currentRule, supersedes: ['old', 'old'] }]; }, 'INVALID_WORLD');
  await invalid((world) => { world.rules = [{ ...oldRule, source: undefined }, { ...currentRule, supersedes: ['old'] }]; }, 'INVALID_WORLD');
  await invalid((world) => {
    world.rules = [oldRule, { ...currentRule, supersedes: ['old'] }];
    world.axes[0].guards = ['old'];
  }, 'WORLD_GUARD_REVOKED');
  await invalid((world) => { world.rules = [currentRule]; }, 'WORLD_UNGUARDED_PROHIBITION');
  for (const ring of ['ring2', 'failure']) {
    await invalid((world) => { world.axes = world.axes.filter((axis) => axis.ring !== ring); }, 'WORLD_COVERAGE_UNKNOWN');
  }
  for (const argv of [['true', 'probe.mjs'], ['echo', 'probe.mjs'], [process.execPath, '-e', 'process.exit(0)', 'probe.mjs'],
    [process.execPath, 'unreferenced.mjs'], [process.execPath, 'not-probe.mjs']]) {
    await invalid((world) => { world.axes[0].probe.argv = argv; }, 'WORLD_PROBE_TRIVIAL');
  }
  await invalid((world) => { world.axes[0].probe = { kind: 'manual', manualReason: 'Need a human.' }; }, 'WORLD_COMMAND_PROBE_REQUIRED');
  await invalid((world) => {
    world.rules = [currentRule];
    world.axes[1].guards = ['current'];
    world.axes[1].probe = { kind: 'manual' };
  }, 'WORLD_COMMAND_PROBE_REQUIRED');
});

test('a later optional contract requires a new world spec and reaches the review packet', async (t) => {
  const f = await setup(t);
  const file = f.file('world', worldData());
  const old = await f.spec(file);
  await buildCli(f.run);
  await f.check();
  const contract = await contractCli(f.run, f.file('contract', contractSpec()));
  assert.deepEqual((await inspectRun(f.run)).stages['world-spec'].staleReasons, ['UPSTREAM_CHANGED:contract']);
  write(old.engine.artifacts.bridge.file, 'Also tampered\n');
  assert.equal(code(await cli(['review', 'prep', '--run', f.run], 1)), 'STAGE_PREREQUISITE');
  const spec = await f.spec(file);
  assert.equal(spec.inputs.upstream.contract.attempt, contract.attempt);
  await buildCli(f.run);
  await f.check();
  const { prep } = await review(f.run);
  assert.equal(prep.inputs.mrDesc.file, spec.engine.artifacts.bridge.file);
  assert.match(readFileSync(prep.inputs.mrDesc.file, 'utf8'), /## Pre-Code Contract/);
});

test('lenses attest exact bytes and another vendor, and rejected revisions preserve the locked spec', async (t) => {
  const f = await setup(t, ['--world', '--require-lens', '--vendor', 'codex']);
  const world = f.file('world', { ...worldData(), maxAttempts: 4 });
  assert.match(f.brief.next[0], /--lens/);
  assert.equal(code(await f.spec(world, [], 1)), 'WORLD_LENS_REQUIRED');
  assert.equal(code(await f.spec(world, ['--approve'], 1)), 'INVALID_WORLD');
  for (const [overrides, expected] of [
    [{ worldSha256: 'wrong' }, 'WORLD_LENS_HASH_MISMATCH'],
    [{ lens: { vendor: ' Codex ', model: 'reviewer', kind: 'cost' } }, 'WORLD_LENS_SAME_VENDOR'],
    [{ verdict: 'FAIL' }, 'WORLD_LENS_FAILED'],
    [{ verdict: 'PASS_WITH_CHANGES', missingRules: ['current'] }, 'WORLD_LENS_FAILED'],
    [{ missingAxes: ['c'] }, 'WORLD_LENS_FAILED'],
    [{ blockers: ['missing evidence'] }, 'WORLD_LENS_FAILED'],
    [{ observationAttempt: 1 }, 'INVALID_WORLD_LENS'],
    [{ observationSha256: 'a'.repeat(64) }, 'INVALID_WORLD_LENS'],
    [{ nextHypothesis: 'Invented pivot' }, 'INVALID_WORLD_LENS'],
  ]) assert.equal(code(await f.spec(world, ['--lens', f.receipt(world, overrides)], 1)), expected);
  const lens = ['--lens', f.receipt(world)];
  const first = await f.spec(world, lens);
  assert.equal(first.engine.maxAttempts, 4);
  assert.equal(code(await f.spec(world, lens, 1)), 'WORLD_SPEC_LOCKED');
  for (const flags of [['--approve'], ['--reason', 'Change the world'], ['--reason', '  '], ['--approve', '--reason', '  ']]) {
    assert.equal(code(await f.spec(world, [...lens, ...flags], 1)), 'INVALID_WORLD');
  }
  assert.equal((await inspectRun(f.run)).stages['world-spec'].attempt, first.attempt);
  const revised = f.file('revised-world', { ...worldData(), maxAttempts: 9 });
  write(first.inputs.file.file, 'changed snapshot\n');
  assert.equal((await f.spec(revised, ['--lens', f.receipt(revised)])).engine.maxAttempts, 4);
  const updated = await f.spec(revised, ['--lens', f.receipt(revised), '--approve', '--reason', 'New budget']);
  assert.equal(updated.engine.maxAttempts, 9);
  assert.equal(updated.engine.approved, true);
  await cli(['amend', '--run', f.run, '--add-write', 'later.mjs', '--reason', 'Expand scope']);
  assert.equal(code(await f.spec(world, ['--approve'], 1)), 'INVALID_WORLD');
  assert.equal(code(await f.spec(world, ['--reason', 'Expand scope'], 1)), 'INVALID_WORLD');
  assert.equal((await f.spec(world, ['--lens', f.receipt(world)])).engine.maxAttempts, 9);
});

test('manual evidence cannot replace commands and must quote a file within the run or checkout', async (t) => {
  const f = await setup(t);
  const world = worldData();
  world.axes[0].probe = { kind: 'manual', manualReason: 'Needs operator inspection.' };
  const file = f.file('world', world);
  const spec = await f.spec(file, ['--lens', f.receipt(file)]);
  await buildCli(f.run);
  const quoteFile = write(join(f.run, 'evidence.txt'), 'Interface uses the persisted value.\n');
  const outside = write(join(f.dir, 'outside.txt'), 'Interface uses the persisted value.\n');
  const ledger = join(f.run, 'ledger.jsonl'), observeFile = join(f.run, 'observe.json');
  const row = { axisId: 'a', status: 'pass', file: quoteFile, quote: 'persisted value' };
  for (const [rows, expected] of [
    [[{ ...row, axisId: 'b' }], 'LAZY_ABSTENTION_BLOCKED'],
    [[], 'WORLD_EVIDENCE_REQUIRED'],
    [[{ ...row, quote: 'missing text' }], 'WORLD_EVIDENCE_REQUIRED'],
    [[{ ...row, file: outside }], 'WORLD_EVIDENCE_REQUIRED'],
    [[{ ...row, file: observeFile, quote: 'persisted value' }], 'WORLD_EVIDENCE_REQUIRED'],
    [[{ ...row, file: ledger, quote: 'run-init' }], 'WORLD_EVIDENCE_REQUIRED'],
    [[{ ...row, file: spec.engine.artifacts.bridge.file, quote: 'Problem-World Constraints' }], 'WORLD_EVIDENCE_REQUIRED'],
    [[row, row], 'WORLD_EVIDENCE_REQUIRED'],
  ]) {
    const check = await f.check(['--observe', write(observeFile, { schema: 1, observations: rows })], 1);
    assert.equal(code(check), expected);
    assert.equal(check.engine.counted, false);
    assert.equal(check.engine.epochAttempts, 0);
  }
  assert.equal(code(await f.check([], 1)), 'WORLD_EVIDENCE_REQUIRED');
  const pass = await f.check(['--observe', f.file('observe', { schema: 1, observations: [{ ...row, file: 'evidence.txt' }] }),
    '--lens', f.receipt(file)]);
  assert.equal(pass.engine.epochAttempts, 1);
  assert.equal((await observation(pass)).results[0].evidence.sha256, sha256(readFileSync(quoteFile)));
  const entries = readFileSync(ledger, 'utf8').trimEnd().split('\n').map(JSON.parse);
  for (const tamper of [
    (event) => { delete event.inputs.upstream.brief; },
    (event) => { event.engine.counted = false; },
    (event) => { event.inputs.observe.file = join(f.dir, 'observe.json'); },
    (event) => { event.inputs.lens[0].file = join(f.dir, 'lens.json'); },
  ]) {
    const event = structuredClone(entries.at(-1));
    tamper(event);
    write(ledger, [...entries.slice(0, -1), event].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    assert.equal((await inspectRun(f.run)).error?.code, 'CORRUPT_LEDGER');
  }
  write(ledger, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  write(quoteFile, 'Different evidence.\n');
  assert.ok((await inspectRun(f.run)).stages['world-check'].staleReasons.includes('INPUT_CHANGED:evidence'));
});

test('probe exits, log digests, spawn errors, timeouts and workspace changes have distinct evidence', async (t) => {
  const f = await setup(t, ['--world'], 1);
  const world = worldData(), file = (world) => f.file('world', world);
  const approve = ['--approve', '--reason', 'Exercise command process outcomes'];
  await f.spec(file(world));
  await buildCli(f.run);
  const dirtyFile = write(join(f.app.dir, 'untracked.txt'), 'dirty before probe');
  const dirty = await f.check([], 1);
  assert.equal(code(dirty), 'WORLD_WORKTREE_DIRTY');
  assert.equal(dirty.engine.counted, false);
  assert.equal(existsSync(join(f.run, 'logs')), false);
  unlinkSync(dirtyFile);
  const open = await f.check([], 1);
  const results = (await observation(open)).results;
  assert.equal(results.length, 3);
  assert.deepEqual(results.map(({ status, exitCode }) => [status, exitCode]), [['fail', 2], ['pass', 0], ['pass', 0]]);
  assert.equal(results[0].summary, 'open axis a');
  assert.equal(open.engine.counted, true);
  for (const { logs } of results) for (const { file, sha256: digest } of Object.values(logs)) {
    assert.equal(digest, sha256(readFileSync(file)));
  }
  for (const [mode, expected] of [
    ['spawn', 'WORLD_PROBE_ERROR'], ['timeout', 'WORLD_PROBE_ERROR'],
    ['dirty', 'WORLD_WORKTREE_DIRTY'], ['head', 'WORLD_HEAD_CHANGED'],
  ]) {
    world.axes[0].probe = commandProbe('a');
    if (mode === 'dirty' || mode === 'head') {
      world.axes[1].probe = commandProbe('b');
      world.axes[1].probe.argv.push(mode === 'dirty' ? 'clean' : 'restore-head');
    }
    if (mode === 'timeout') world.axes[0].probe.timeoutMs = 1000;
    if (mode === 'spawn') world.axes[0].probe.argv[0] = join(f.dir, 'missing-executable');
    else world.axes[0].probe.argv.push(mode);
    await f.spec(file(world), approve);
    await buildCli(f.run);
    const verdict = await f.check([], expected === 'WORLD_PROBE_ERROR' ? 2 : 1);
    assert.equal(code(verdict), expected);
    assert.equal(verdict.engine.counted, false);
    assert.equal(verdict.engine.epochAttempts, 0);
    if (expected === 'WORLD_PROBE_ERROR') {
      const [result] = (await observation(verdict)).results;
      assert.equal(result.status, 'unknown');
      assert.equal(result.summary, mode === 'timeout' ? 'Timed out' : 'ENOENT');
    } else {
      assert.equal(verdict.inputs.logs.length, 2);
      assert.match(readFileSync(verdict.inputs.logs[0].file, 'utf8'), /^a observed /);
    }
    if (mode === 'dirty') unlinkSync(dirtyFile);
  }
});

test('strict progress closes axes across commits, with stable epoch and a fresh zero-stagnation verdict', async (t) => {
  const f = await setup(t, ['--world'], 3);
  await f.spec(f.file('world', worldData()));
  let epoch;
  for (const [index, value] of [3, 2, 0].entries()) {
    if (index) f.change(value);
    await buildCli(f.run);
    const result = await f.check(['--hypothesis', 'Step ' + index], value ? 1 : 0);
    epoch ??= result.engine.epochKey;
    assert.equal(result.engine.epochKey, epoch);
    assert.equal(result.engine.epochAttempts, index + 1);
    assert.equal(result.engine.stagnantCount, 0);
    assert.deepEqual(result.engine.openAxes, [['a', 'b'], ['b'], []][index]);
  }
});

test('repeated open sets require a changed head, fresh hypothesis and a lens bound to the last attempt', async (t) => {
  const f = await setup(t, ['--world', '--require-lens', '--vendor', 'codex'], 3);
  const world = f.file('world', worldData());
  await f.spec(world, ['--lens', f.receipt(world)]);
  let prev;
  for (const [index, value] of [3, 2, 1, 2].entries()) {
    if (index) f.change(value);
    await buildCli(f.run);
    prev = await f.check(['--hypothesis', 'Hypothesis ' + index], 1);
    assert.equal(prev.engine.epochAttempts, index + 1);
    assert.equal(prev.engine.stagnantCount, Math.max(0, index - 1));
  }
  const pivot = ['--pivot', 'Revise the command behavior'];
  const binding = { observationAttempt: prev.attempt, observationSha256: prev.engine.artifacts.observation.sha256, nextHypothesis: 'Fresh' };
  const blocked = await f.check([...pivot, '--hypothesis', 'Fresh'], 1);
  assert.equal(code(blocked), 'STAGNATION_PIVOT_REQUIRED');
  for (const flag of ['--pivot', '--hypothesis', '--lens']) assert.ok(blocked.next[0].includes(flag));
  assert.equal(blocked.engine.counted, false);
  gitTest(f.app.dir, 'commit', '--allow-empty', '-m', 'Keep the same tree');
  await buildCli(f.run);
  const empty = await f.check([...pivot, '--hypothesis', 'Fresh', '--lens', f.receipt(world, binding)], 1);
  assert.deepEqual(empty.blockers.map(({ code }) => code), ['STAGNATION_PIVOT_REQUIRED']);
  assert.equal(empty.engine.counted, false);
  f.change(0);
  const build = await buildCli(f.run);
  assert.ok((await inspectRun(f.run)).stages['world-check'].stale);
  for (const flag of ['--pivot', '--hypothesis', '--lens']) assert.ok(build.next[0].includes(flag), build.next[0]);
  const duplicate = await f.check([...pivot, '--hypothesis', 'Hypothesis 3'], 1);
  assert.equal(duplicate.engine.epochAttempts, 4);
  assert.equal(code(duplicate), 'STAGNATION_PIVOT_REQUIRED');
  const fresh = [...pivot, '--hypothesis', 'Fresh'];
  for (const overrides of [{ observationAttempt: blocked.attempt }, { observationSha256: undefined }, { observationSha256: '0'.repeat(64) }]) {
    const wrongLens = await f.check([...fresh, '--lens', f.receipt(world, { ...binding, ...overrides })], 1);
    assert.ok(wrongLens.blockers.some(({ code }) => code === 'WORLD_PIVOT_LENS_REQUIRED'));
  }
  const missing = await f.check([...fresh, '--lens', join(f.dir, 'missing.json')], 2);
  assert.match(missing.blockers[0].message, /ENOENT/);
  for (const [overrides, expected] of [[{ worldSha256: 'wrong' }, 'WORLD_LENS_HASH_MISMATCH'],
    [{ lens: { vendor: 'codex', model: 'reviewer', kind: 'cost' } }, 'WORLD_LENS_SAME_VENDOR'],
    [{ verdict: 'FAIL' }, 'WORLD_LENS_FAILED']]) {
    assert.equal(code(await f.check([...fresh, '--lens', f.receipt(world, { ...binding, ...overrides })], 1)), expected);
  }
  const accepted = await f.check([...fresh, '--lens', f.receipt(world, binding)]);
  assert.equal(accepted.engine.epochAttempts, 5);
  assert.equal(accepted.engine.stagnantCount, 0);
  assert.equal(accepted.engine.pivot, pivot[1]);
});

test('budget exhaustion records exact open axes and preflights later attempts without running probes', async (t) => {
  const f = await setup(t, ['--world'], 3);
  const trace = join(f.dir, 'calls.txt'), world = { ...worldData(), maxAttempts: 2 };
  for (const { probe } of world.axes) probe.argv.push('trace', trace);
  const first = await f.spec(f.file('world', world));
  await buildCli(f.run);
  assert.equal(code(await f.check([], 1)), 'WORLD_AXES_OPEN');
  const exhausted = await f.check([], 1);
  assert.equal(code(exhausted), 'WORLD_BUDGET_EXHAUSTED');
  assert.equal(exhausted.engine.counted, true);
  assert.deepEqual(exhausted.engine.openAxes, ['a', 'b']);
  assert.match(exhausted.next[0], /Escalate open axes \(a, b\)/);
  f.change(0);
  await buildCli(f.run);
  const calls = readFileSync(trace, 'utf8');
  const logs = readdirSync(join(f.run, 'logs'));
  const blocked = await f.check([], 1);
  assert.equal(blocked.engine.counted, false);
  assert.equal(blocked.engine.epochAttempts, 2);
  assert.deepEqual(blocked.blockers, exhausted.blockers);
  assert.deepEqual(readdirSync(join(f.run, 'logs')), logs);
  assert.equal(readFileSync(trace, 'utf8'), calls);

  f.change(3);
  const revise = async (previous, target) => {
    write(previous.inputs.file.file, 'invalidated snapshot\n');
    world.axes[0].target = target;
    const revision = await f.spec(f.file('world', world));
    await buildCli(f.run);
    return revision;
  };
  const second = await revise(first, 'Revised target');
  const newEpoch = await f.check([], 1);
  assert.notEqual(newEpoch.engine.epochKey, blocked.engine.epochKey);
  assert.equal(newEpoch.engine.epochAttempts, 1);
  assert.equal(code(await f.check([], 1)), 'WORLD_BUDGET_EXHAUSTED');
  await revise(second, 'Another target');
  const crossEpoch = await f.check([], 1);
  assert.equal(code(crossEpoch), 'WORLD_BUDGET_EXHAUSTED');
  assert.equal(crossEpoch.engine.epochAttempts, 0);
  assert.equal(crossEpoch.engine.counted, false);
  world.axes[0].target = 'Approved target';
  await f.spec(f.file('world', world), ['--approve', '--reason', 'Operator allows a new epoch']);
  await buildCli(f.run);
  assert.equal(code(await f.check([], 1)), 'WORLD_AXES_OPEN');
});

test('a repeated final-budget pass preserves review evidence and its remediation sequence', async (t) => {
  const f = await setup(t, ['--world'], 1);
  await f.spec(f.file('world', { ...worldData(), maxAttempts: 2 }));
  await buildCli(f.run);
  assert.equal(code(await f.check([], 1)), 'WORLD_AXES_OPEN');
  f.change(0);
  await buildCli(f.run);
  const pass = await f.check();
  assert.equal(pass.engine.epochAttempts, 2);
  const ledger = join(f.run, 'ledger.jsonl'), saved = readFileSync(ledger);
  assert.equal(code(await f.check([], 1)), 'WORLD_CHECK_ALREADY_PASSED');
  assert.deepEqual(readFileSync(ledger), saved);
  const { prep, gate } = await review(f.run, {
    id: 'value-contract', repo: 'app', file: 'value.mjs', line: 1, class: 'entry_contract', severity: 'P1',
    title: 'The exported value changed', trigger: 'Read the exported value from a caller expecting 8.',
    baseVsHead: 'The base exports 8 while the head exports 0.', evidence: 'The exported value is 0.',
    recommendationText: 'Keep 8 for callers that depend on the old contract.',
  });
  assert.equal(prep.inputs.upstream['world-check'].attempt, pass.attempt);
  assert.equal(code(gate), 'REVIEW_BLOCKING');
  assert.match(gate.next[0], /ghostship build-gate .* then ghostship world check .* then ghostship review prep .*--delta/);
});

test('reinject is read-only and the review and verify journeys pin current world evidence', async (t) => {
  const f = await setup(t, ['--world', '--require-lens', '--vendor', 'codex']);
  const world = worldData();
  world.rules = [oldRule, { ...currentRule, supersedes: ['old'] }, requiredRule];
  world.axes[0].guards = ['current'];
  const file = f.file('world', world);
  const spec = await f.spec(file, ['--lens', f.receipt(file)]);
  const ledger = join(f.run, 'ledger.jsonl'), lock = join(f.run, '.write-lock');
  const bytes = readFileSync(ledger);
  mkdirSync(lock);
  try {
    const unprobed = await f.reinject();
    assert.equal(unprobed.stage, 'world-reinject');
    assert.equal(unprobed.attempt, null);
    assert.equal(unprobed.engine.checkState, 'unprobed');
    assert.equal(unprobed.engine.openAxes.length, 3);
    assert.deepEqual(unprobed.engine.revoked[0].supersededBy, ['current']);
    const programmatic = await readRun('world-reinject', { run: f.run, profile: 'critical', reason: 'Extra checks' });
    assert.equal(programmatic.profile, 'quick');
    assert.equal(programmatic.outcome, 'pass');
    const human = await runNode(join(root, 'cli.mjs'), ['world', 'reinject', '--run', f.run]);
    assert.equal(human.exitCode, 0);
    const headings = human.stdout.split('\n').filter((line) => /^(FORBID|REVOKED|OPEN AXES|REQUIRE|BUDGET)/.test(line));
    assert.deepEqual(headings.map((line) => line.split(/[: (]/)[0]), ['FORBID', 'REVOKED', 'OPEN', 'REQUIRE', 'BUDGET']);
    assert.ok(unprobed.engine.reinjectLines.length <= 20);
    assert.deepEqual(readFileSync(ledger), bytes);
    assert.ok(existsSync(lock));
  } finally { rmdirSync(lock); }
  await buildCli(f.run);
  assert.equal(code(await cli(['review', 'prep', '--run', f.run], 1)), 'STAGE_PREREQUISITE');
  const check = await f.check();
  const bridge = spec.engine.artifacts.bridge.file, bridgeBytes = readFileSync(bridge);
  write(bridge, 'tampered bridge\n');
  assert.equal(code(await cli(['review', 'prep', '--run', f.run], 1)), 'WORLD_PROMISES_CHANGED');
  write(bridge, bridgeBytes);
  const { prep, verify } = await review(f.run);
  const { argv } = await readJson(prep.engine.logs.meta);
  assert.equal(argv[argv.indexOf('--mr-desc') + 1], bridge);
  assert.match(bridgeBytes.toString(), /## Problem-World Constraints\n- Forbid current/);
  for (const stage of [prep, verify]) {
    assert.equal(stage.inputs.upstream['world-spec'].attempt, spec.attempt);
    assert.equal(stage.inputs.upstream['world-check'].attempt, check.attempt);
  }
  assert.equal((await f.reinject()).engine.checkState, 'pass');
  f.change(1);
  const stale = await f.reinject();
  assert.equal(stale.engine.checkState, 'stale');
  assert.equal(stale.engine.openAxes.length, 3);
  await buildCli(f.run);
  write(join(f.app.dir, 'untracked.txt'), 'This preflight must fail');
  assert.equal(code(await f.check([], 1)), 'WORLD_WORKTREE_DIRTY');
  const preflight = await f.reinject();
  assert.equal(preflight.engine.checkState, 'fail');
  assert.equal(preflight.engine.openAxes.length, 3);
  assert.equal(preflight.engine.closedAxisCount, 0);
  write(spec.engine.artifacts.worldSpec.file, 'tampered normalized spec\n');
  const blocked = await readRun('world-reinject', { run: f.run });
  assert.equal(code(blocked), 'WORLD_INPUT_CHANGED');
  assert.equal(blocked.profile, 'quick');
});
