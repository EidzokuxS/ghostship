import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { entryPin, inspectRun, readLedger } from '../lib/gate.mjs';
import { jsonLine, readJson, sha256 } from '../lib/platform.mjs';
import { briefSpec, buildCli, cli, commit, fixture, gitTest, kitDirectory, repoFixture, write } from './helpers.mjs';

const idea = 'Keep the original invariant. Adopt the corrected invariant.';
const probeScript = `
import { existsSync } from 'node:fs';
import { join } from 'node:path';
const [axis] = process.argv.slice(2);
if (axis === 'fault') {
  if (!process.env.TMPDIR || process.env.TMPDIR !== process.env.TEMP || process.env.PYTHONDONTWRITEBYTECODE !== '1') {
    process.exitCode = 4;
  }
}
console.log(axis + ' observed');
if (!existsSync(join('results', axis))) {
  console.error(axis + ' open');
  process.exitCode = 3;
}
`;
const rings = [['core', 'main'], ['ring2', 'neighbor'], ['failure', 'fault']];
const commandAxis = ([ring, id], script = 'probe.mjs') => ({
  id, ring, target: 'Resolve ' + id, probe: { kind: 'command', argv: [process.execPath, script, id] },
});
const data = (overrides = {}) => ({ schema: 1, outcome: 'Close the three axes.', rules: [], axes: rings.map((row) => commandAxis(row)), ...overrides });
const getCode = ({ blockers }) => blockers[0]?.code;
const questions = [
  { id: 'output', question: 'Which output?', options: ['first', 'second'] },
  { id: 'detail', question: 'Which detail?', options: ['small', 'large'] },
];
const revise = ['--approve', '--reason', 'Update the loop spec'];
const backupLedger = (run) => readFileSync(join(run, 'ledger.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
const writeLedger = (run, events) => write(join(run, 'ledger.jsonl'), events.map(jsonLine).join(''));
async function setup(t, flags = ['--loop', '--no-kit'], { probe = true, zeroDiff = true } = {}) {
  const dir = fixture(t), app = repoFixture(join(dir, 'app'));
  if (probe) write(join(app.dir, 'probe.mjs'), probeScript);
  if (probe) commit(app.dir, 'Record the executable probes');
  if (zeroDiff) gitTest(app.dir, 'branch', '-f', 'baseline', 'HEAD');
  const args = ['start', '--workspace', dir, '--repo', app.spec, '--idea', write(join(dir, 'idea.md'), idea), '--vendor', 'author'];
  const call = (command, extra = [], exit = 0) => cli([...command, '--run', run, ...extra], exit);
  const { run } = await cli([...args, ...flags]);
  const file = (name, value) => write(join(dir, name), value);
  const init = (spec = data(), exit = 0, extra = []) => call(['loop', 'init'], ['--file', file('loop.json', spec), ...extra], exit);
  const orbit = (extra = [], exit = 0) => call(['loop', 'orbit'], extra, exit);
  const ref = (id, source, extra = [], exit = 0) => call(['loop', 'ref'], ['--id', id, '--topic', 'Comparison', '--file', source, ...extra], exit);
  const close = (...ids) => {
    for (const id of ids) write(join(app.dir, 'results', id), 'Observed\n');
    return commit(app.dir, 'Close ' + ids.join(', '));
  };
  const lens = (overrides = {}, name = 'lens.json') => file(name, {
    schema: 1, lens: { vendor: 'observer', model: 'reviewer', kind: 'cross-domain' },
    verdict: 'PASS', blockers: [], missingAxes: [], missingRules: [], ...overrides,
  });
  return { dir, app, run, args, call, file, init, orbit, ref, close, lens };
}

test('optional Kit resolution and CLI usage remain deterministic', async (t) => {
  const f = await setup(t);
  const { init } = await inspectRun(f.run);
  assert.equal(init.kit, null);
  assert.equal(init.loop, true);
  assert.equal(init.maxOrbits, 12);
  assert.match((await f.call(['status'])).next[0], /loop init .+inputs.+loop\.json/);
  await f.call(['next']);
  const env = process.env.GHOSTSHIP_REVIEW_KIT;
  try {
    process.env.GHOSTSHIP_REVIEW_KIT = join(f.dir, 'invalid-kit');
    assert.equal((await inspectRun((await cli([...f.args, '--loop', '--no-kit'])).run)).init.kit, null);
    assert.equal(getCode(await cli([...f.args, '--loop'], 2)), 'KIT_UNAVAILABLE');
    delete process.env.GHOSTSHIP_REVIEW_KIT;
    const optional = await cli([...f.args, '--loop', '--max-orbits', '30']);
    assert.equal((await inspectRun(optional.run)).init.kit, null);
    assert.equal((await inspectRun(optional.run)).init.maxOrbits, 30);
    const layer = join(f.dir, 'layer');
    write(join(layer, 'ghostship.json'), { engine: { reviewKit: kitDirectory() } });
    const configured = await cli([...f.args, '--loop', '--project', layer]);
    assert.equal((await inspectRun(configured.run)).init.kit.absPath, kitDirectory());
  } finally {
    if (env === undefined) delete process.env.GHOSTSHIP_REVIEW_KIT;
    else process.env.GHOSTSHIP_REVIEW_KIT = env;
  }
  for (const flags of [['--no-kit', '--kit', f.dir], ['--max-orbits', '2'], ['--loop', '--max-orbits', '31'],
    ['--loop', '--max-orbits', '1'], ['--loop', '--max-orbits', '2.0'], ['--require-lens']]) {
    assert.equal(getCode(await cli([...f.args, ...flags], 2)), 'CLI_USAGE');
  }
  for (const command of [['review', 'prep'], ['qa', 'prep']]) {
    const blocked = await f.call(command, [], 1);
    assert.equal(getCode(blocked), 'KIT_REQUIRED');
    assert.equal(blocked.blockers[0].message, 'AI Review Kit is not attached to this run. Pass --kit at start to run review or qa.');
  }
  const plain = (await cli([...f.args, '--no-kit'])).run;
  assert.equal(getCode(await cli(['verify', '--run', plain], 1)), 'KIT_REQUIRED');
  for (const stage of ['init', 'orbit', 'reinject']) assert.equal(getCode(await cli(['loop', stage, '--run', plain], 1)), 'LOOP_MODE_REQUIRED');
  assert.equal(getCode(await cli(['loop', 'ref', '--run', plain, '--id', 'example', '--topic', 'Comparison',
    '--file', f.file('reference.txt', 'External evidence')], 1)), 'LOOP_MODE_REQUIRED');
});

test('loop and strict stages are isolated in the CLI and the ledger', async (t) => {
  const f = await setup(t);
  assert.equal(getCode(await cli([...f.args, '--world', '--loop', '--no-kit'], 2)), 'CLI_USAGE');
  const file = f.file('strict.json', {});
  for (const args of [['brief'], ['amend'], ['contract', '--file', file], ['plan', '--file', file],
    ['world', 'spec', '--file', file], ['world', 'check'], ['world', 'reinject'], ['build-gate'], ['build-gate', '--slice', 'first']]) {
    assert.equal(getCode(await f.call(args, [], 1)), 'STRICT_STAGE_IN_LOOP', args.join(' '));
  }
  await f.init();
  const [init, attempt] = backupLedger(f.run);
  writeLedger(f.run, [{ ...init, world: true }, attempt]);
  assert.equal(getCode(await f.call(['status'], [], 2)), 'CORRUPT_LEDGER');
  writeLedger(f.run, [init, attempt, { ...attempt, stage: 'brief', outcome: 'fail' }]);
  assert.equal(getCode(await f.call(['status'], [], 2)), 'CORRUPT_LEDGER');
});

test('cross-vendor lenses require an identified implementing vendor', async (t) => {
  const f = await setup(t);
  const args = [...f.args.slice(0, -2), '--loop', '--no-kit'];
  for (const flags of [['--require-lens'], ['--profile', 'critical']]) {
    assert.equal(getCode(await cli([...args, ...flags], 1)), 'LOOP_VENDOR_REQUIRED');
  }
  const { run } = await cli(args);
  const { axes } = data();
  axes[1].probe = { kind: 'perceptual', description: 'Check the neighboring behavior.' };
  const file = f.file('no-vendor.json', data({ axes }));
  const init = ['loop', 'init', '--run', run, '--file', file];
  assert.equal(getCode(await cli(init, 1)), 'LOOP_VENDOR_REQUIRED');
  axes[1].probe.lensRequired = false;
  f.file('no-vendor.json', data({ axes }));
  const lens = f.lens({ loopSha256: sha256(readFileSync(file)) });
  assert.equal(getCode(await cli([...init, '--lens', lens], 1)), 'LOOP_LENS_REQUIRED');
  await cli(init);
});

test('loop init validates rings, source anchors, supersession, guards and product answers', async (t) => {
  const f = await setup(t);
  const old = { id: 'old', polarity: 'forbid', statement: 'Keep the original invariant.', source: { kind: 'idea', text: 'original invariant' } };
  const active = { id: 'new', polarity: 'forbid', statement: 'Adopt the corrected invariant.',
    source: { path: 'value.mjs', text: 'const value' }, supersedes: ['old'] };
  const axes = data().axes;
  assert.equal(getCode(await f.init(data({ axes: axes.slice(0, 2) }), 1)), 'LOOP_COVERAGE_UNKNOWN');
  assert.equal(getCode(await f.init(data({ axes: [], rules: [] }), 1)), 'LOOP_COVERAGE_UNKNOWN');
  assert.equal(getCode(await f.init(data({ rules: [old] }), 1)), 'LOOP_UNGUARDED_PROHIBITION');
  assert.equal(getCode(await f.init(data({ rules: [active, old] }), 1)), 'INVALID_LOOP');
  assert.equal(getCode(await f.init(data({ rules: [old, { ...active, source: { path: 'value.mjs', text: 'absent' } }] }), 1)),
    'LOOP_RULE_ANCHOR_MISSING');
  axes[0].guards = ['old', 'new'];
  assert.equal(getCode(await f.init(data({ rules: [old, active], axes }), 1)), 'LOOP_GUARD_REVOKED');
  axes[0].guards = ['new'];
  for (const argv of [['echo', 'yes'], ['true'], [':'], ['REM.cmd', 'yes'], [process.execPath, '-e', 'process.exit(0)']]) {
    const bad = [{ ...axes[0], probe: { kind: 'command', argv } }, ...axes.slice(1)];
    assert.equal(getCode(await f.init(data({ rules: [old, active], axes: bad }), 1)), 'LOOP_PROBE_TRIVIAL');
  }
  const spec = data({ maxOrbits: 8, rules: [old, active], axes, openQuestions: questions });
  const pending = await f.init(spec, 1);
  assert.equal(getCode(pending), 'OPEN_QUESTIONS_PENDING');
  assert.deepEqual(pending.blockers[0].options, ['first', 'second']);
  assert.match((await f.call(['next'], [], 1)).next[0], /--answer .*output/);
  assert.equal(getCode(await f.call(['loop', 'init'], ['--answer', 'output=other'], 1)), 'INVALID_LOOP');
  assert.equal(getCode(await f.call(['loop', 'init'], ['--answer', 'output=second', '--authority', 'Operator decision'], 1)),
    'OPEN_QUESTIONS_PENDING');
  const resolved = await f.call(['loop', 'init'], ['--answer', 'detail=small']);
  assert.equal(resolved.engine.maxOrbits, 8);
  const pinned = await readJson(resolved.engine.artifacts.loopSpec.file);
  assert.equal(pinned.openQuestions[0].authority, 'Operator decision');
  assert.deepEqual(pinned.revokedIds, ['old']);
  assert.match(resolved.next[0], /--kind baseline/);
  assert.equal(getCode(await f.init(spec, 1)), 'LOOP_SPEC_LOCKED');
  assert.equal((await inspectRun(f.run)).latest['loop-init'].attempt, resolved.attempt);
});

test('only the final pending answer asks for a lens and a failed replacement abandons old questions', async (t) => {
  const f = await setup(t, ['--loop', '--no-kit', '--require-lens']);
  const pending = await f.init(data({ openQuestions: questions }), 1);
  assert.match(pending.next[0], /output=/);
  assert.doesNotMatch(pending.next[0], /--lens/);
  const last = await f.call(['loop', 'init'], ['--answer', 'output=first'], 1);
  assert.match(last.next[0], /detail=.*--lens/);
  const replacement = data({ outOfScopePaths: [{ path: '../invalid' }] });
  assert.equal(getCode(await f.init(replacement, 1)), 'INVALID_LOOP');
  assert.match((await f.call(['next'], [], 1)).next[0], /--file/);
  assert.equal(getCode(await f.call(['loop', 'init'], ['--answer', 'detail=small'], 1)), 'INVALID_LOOP');
});

test('required initialization and pivot lenses bind the exact input and counted observation', async (t) => {
  const f = await setup(t, ['--loop', '--no-kit', '--profile', 'critical']);
  const spec = data(), file = f.file('loop.json', spec);
  const digest = sha256(readFileSync(file));
  assert.equal(getCode(await f.init(spec, 1)), 'LOOP_LENS_REQUIRED');
  assert.equal(getCode(await f.init(spec, 1, ['--lens', f.lens({ loopSha256: 'wrong' })])), 'LOOP_LENS_HASH_MISMATCH');
  const same = { vendor: ' AUTHOR ', model: 'reviewer', kind: 'cross-domain' };
  for (const extra of [{ nextHypothesis: 'Unexpected pivot field' }, { attestations: [] }, { unknownField: true }]) {
    assert.equal(getCode(await f.init(spec, 1, ['--lens', f.lens({ loopSha256: digest, ...extra })])), 'INVALID_LOOP');
  }
  for (const extras of [{ lens: same }, { missingAxes: ['main'] }, { missingRules: ['rule'] }, { blockers: ['open'] }, { verdict: 'FAIL' }]) {
    assert.equal(getCode(await f.init(spec, 1, ['--lens', f.lens({ loopSha256: digest, ...extras })])), 'LOOP_LENS_REQUIRED');
  }
  await f.init(spec, 0, ['--lens', f.lens({ loopSha256: digest })]);
  await f.orbit([], 1);
  await f.orbit([], 1);
  const previous = await f.orbit([], 1);
  assert.equal(previous.engine.stagnantCount, 2);
  assert.match(previous.next.at(-1), /--kind pivot .*--lens/);
  f.close('main', 'neighbor', 'fault');
  const flags = ['--pivot', 'Close the outstanding axes', '--hypothesis', 'New path'];
  assert.equal(getCode(await f.orbit(flags, 1)), 'LOOP_PIVOT_LENS_REQUIRED');
  const binding = { observationAttempt: previous.attempt, observationSha256: previous.engine.artifacts.observation.sha256,
    nextHypothesis: 'New path' };
  for (const wrong of [{ observationAttempt: '3' }, { observationSha256: false }, { nextHypothesis: [] }, { unknownField: true }]) {
    assert.equal(getCode(await f.orbit([...flags, '--lens', f.lens({ ...binding, ...wrong })], 1)), 'INVALID_LOOP');
  }
  for (const wrong of [{ observationAttempt: previous.attempt - 1 }, { observationSha256: 'wrong' }, { nextHypothesis: 'wrong' }]) {
    assert.equal(getCode(await f.orbit([...flags, '--lens', f.lens({ ...binding, ...wrong })], 1)), 'LOOP_PIVOT_LENS_REQUIRED');
  }
  assert.equal((await f.orbit([...flags, '--lens', f.lens(binding)])).engine.stagnantCount, 0);
  await f.call(['verify']);
});

test('zero-diff baseline is uncounted and native verify requires clean current closure', async (t) => {
  const f = await setup(t);
  const spec = await f.init();
  const baseline = await f.orbit(['--kind', 'baseline']);
  assert.equal(baseline.engine.pointA, true);
  assert.equal(baseline.engine.counted, false);
  assert.equal(baseline.engine.orbits, 0);
  assert.equal(baseline.engine.stagnantCount, 0);
  assert.equal(baseline.inputs.repos[0].headSha, baseline.inputs.repos[0].baseSha);
  assert.deepEqual(baseline.engine.openAxes, ['fault', 'main', 'neighbor']);
  assert.equal(baseline.inputs.logs.length, 6);
  for (const pin of baseline.inputs.logs) assert.equal(pin.sha256, sha256(readFileSync(pin.file)));
  assert.equal(getCode(await f.call(['verify'], [], 1)), 'STAGE_PREREQUISITE');
  const head = f.close('main', 'neighbor', 'fault');
  const passed = await f.orbit();
  assert.equal(passed.engine.counted, true);
  assert.equal(passed.engine.orbits, 1);
  assert.deepEqual(passed.engine.openAxes, []);
  assert.match(passed.next[0], /^ghostship verify /);
  const dirty = write(join(f.app.dir, 'untracked.txt'), 'A pending change\n');
  assert.equal(getCode(await f.call(['verify'], [], 1)), 'LOOP_WORKTREE_DIRTY');
  assert.equal(existsSync(join(f.run, 'ship-receipt.json')), false);
  unlinkSync(dirty);
  const verify = await f.call(['verify']);
  const receipt = await readJson(verify.engine.artifacts.receipt.file);
  assert.deepEqual([receipt.schema, receipt.mode, receipt.reviewKit, receipt.runId], [1, 'loop', null, basename(f.run)]);
  assert.equal(receipt.repos[0].headSha, head);
  assert.equal(receipt.evidence['loop-init'].attempt, spec.attempt);
  assert.deepEqual(receipt.evidence['loop-orbit'].artifacts.observation, passed.engine.artifacts.observation);
  assert.deepEqual((await f.call(['next'])).next, []);
  write(dirty, 'After verification\n');
  for (const stage of ['status', 'next']) {
    const stale = await f.call([stage], [], 1);
    assert.ok(stale.staleReasons.includes('LOOP_WORKTREE_DIRTY'));
    assert.match(stale.next[0], /^ghostship verify /);
  }
  unlinkSync(dirty);
  assert.deepEqual((await f.call(['next'])).next, []);
  gitTest(f.app.dir, 'commit', '--allow-empty', '-m', 'Move the source revision');
  assert.ok((await f.call(['status'], [], 1)).staleReasons.includes('HEAD_CHANGED:app'));
  assert.equal(getCode(await f.call(['verify'], [], 1)), 'STAGE_PREREQUISITE');
});

test('a pending revision blocks verification until the draft is replaced', async (t) => {
  const f = await setup(t);
  await f.init();
  f.close('main', 'neighbor', 'fault');
  await f.orbit();
  const verified = await f.call(['verify']);
  await f.init(data({ openQuestions: questions }), 1, revise);
  for (const stage of [['review', 'prep'], ['verify']]) {
    assert.equal(getCode(await f.call(stage, [], 1)), 'OPEN_QUESTIONS_PENDING');
  }
  const stale = await f.call(['status'], [], 1);
  assert.equal(stale.attempt, verified.attempt);
  assert.deepEqual(stale.staleReasons, ['OPEN_QUESTIONS_PENDING']);
  assert.match(stale.next[0], /--answer .*output/);
  const replacement = await f.call(['loop', 'init'], ['--file', join(f.dir, 'missing-input.json'), ...revise], 2);
  assert.match(replacement.blockers[0].message, /ENOENT/);
  assert.deepEqual((await f.call(['next'])).next, []);
});

test('replay requires a pinned step observation with one passing result for every spec axis', async (t) => {
  const f = await setup(t);
  await f.init();
  f.close('main', 'neighbor', 'fault');
  const orbit = await f.orbit();
  await f.call(['verify']);
  const original = backupLedger(f.run);
  const { file } = orbit.engine.artifacts.observation;
  const evidence = await readJson(file);
  for (const change of [{ pointA: true }, { results: evidence.results.slice(1) },
    { results: [{ ...evidence.results[0], status: 'fail' }, ...evidence.results.slice(1)] }]) {
    write(file, { ...evidence, ...change });
    const events = structuredClone(original);
    const replay = events.at(-2);
    replay.engine.artifacts.observation.sha256 = sha256(readFileSync(file));
    events.at(-1).inputs.upstream['loop-orbit'] = entryPin(replay);
    writeLedger(f.run, events);
    const state = await inspectRun(f.run);
    assert.deepEqual(state.stages['loop-orbit'].staleReasons, ['LOOP_OBSERVATION_OPEN']);
    assert.ok((await f.call(['next'], [], 1)).staleReasons.includes('LOOP_REQUIRED'));
    assert.equal(getCode(await f.call(['verify'], [], 1)), 'STAGE_PREREQUISITE');
  }
});

test('scope is adaptive and a protected rename or new descendant is blocked', async (t) => {
  const f = await setup(t, ['--loop', '--no-kit'], { probe: false });
  await f.init(data({ outOfScopePaths: [{ path: 'value.mjs' }, { path: 'protected/' }] }));
  await f.orbit(['--kind', 'baseline']);
  write(join(f.app.dir, 'probe.mjs'), probeScript);
  f.close('main');
  assert.deepEqual((await f.orbit([], 1)).engine.openAxes, ['fault', 'neighbor']);
  write(join(f.app.dir, 'other', 'new.txt'), 'Independent work');
  f.close('neighbor', 'fault');
  gitTest(f.app.dir, 'mv', 'value.mjs', 'relocated.mjs');
  commit(f.app.dir, 'Rename a protected file');
  assert.equal(getCode(await f.orbit([], 1)), 'OUT_OF_SCOPE_WRITE');
  gitTest(f.app.dir, 'mv', 'relocated.mjs', 'value.mjs');
  const blocked = write(join(f.app.dir, 'protected', 'new.txt'), 'Protected prefix');
  commit(f.app.dir, 'Write under a protected prefix');
  assert.equal(getCode(await f.orbit([], 1)), 'OUT_OF_SCOPE_WRITE');
  unlinkSync(blocked);
  commit(f.app.dir, 'Restore the protected prefix');
  const after = await f.orbit();
  assert.equal(after.engine.orbits, 2);
  assert.deepEqual(after.engine.openAxes, []);
});

test('protected paths are compared from the merge base of divergent branches', async (t) => {
  const f = await setup(t);
  gitTest(f.app.dir, 'switch', 'baseline');
  write(join(f.app.dir, 'value.mjs'), 'export const value = 42;\n');
  commit(f.app.dir, 'Change a protected path only on the base branch');
  gitTest(f.app.dir, 'switch', 'main');
  await f.init(data({ outOfScopePaths: [{ path: 'value.mjs' }] }));
  await f.orbit(['--kind', 'baseline']);
  write(join(f.app.dir, 'value.mjs'), 'export const value = 42;\n');
  commit(f.app.dir, 'Make the same protected change locally');
  assert.equal(getCode(await f.orbit([], 1)), 'OUT_OF_SCOPE_WRITE');
});

test('loop worktree and scope checks include ignored submodules', async (t) => {
  const f = await setup(t);
  const sub = repoFixture(join(f.dir, 'child'));
  gitTest(f.app.dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub.dir, 'module');
  gitTest(f.app.dir, 'config', '-f', '.gitmodules', 'submodule.module.ignore', 'all');
  commit(f.app.dir, 'Pin the submodule and its ignore setting');
  gitTest(f.app.dir, 'branch', '-f', 'baseline', 'HEAD');
  await f.init(data({ outOfScopePaths: [{ path: 'module' }] }));
  f.close('main', 'neighbor', 'fault');
  await f.orbit();
  await f.call(['verify']);
  const module = join(f.app.dir, 'module');
  const dirty = write(join(module, 'extra.txt'), 'Untracked submodule content');
  assert.equal(gitTest(f.app.dir, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok((await f.call(['status'], [], 1)).staleReasons.includes('LOOP_WORKTREE_DIRTY'));
  unlinkSync(dirty);
  gitTest(module, 'checkout', '--detach', sub.base);
  gitTest(f.app.dir, 'add', '--force', 'module');
  gitTest(f.app.dir, 'commit', '-m', 'Change the protected submodule revision');
  assert.equal(getCode(await f.orbit([], 1)), 'OUT_OF_SCOPE_WRITE');
});

test('perceptual closure pins exact binary artifacts and rejects self-certification', async (t) => {
  const f = await setup(t);
  const spec = data();
  spec.axes[1].probe = { kind: 'perceptual', description: 'Compare the live result.', refRequired: true };
  spec.rules = [{ id: 'preserve', polarity: 'forbid', statement: 'Keep the original invariant.' }];
  spec.axes[0].guards = ['preserve'];
  const init = await f.init(spec);
  assert.ok(init.next.some((command) => /loop ref .*--axis neighbor/.test(command)));
  const binary = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 255, 0]), text = Buffer.from('Reference\r\ntext\n');
  const png = f.file('reference.png', binary), note = f.file('note.txt', text);
  const first = await f.ref('binary', png, ['--axis', 'neighbor', '--url', 'https://example.invalid/reference']);
  const other = await f.ref('text', note);
  for (const [result, bytes] of [[first, binary], [other, text]]) {
    const { ref, artifacts } = result.engine;
    assert.deepEqual(readFileSync(artifacts.refArtifact.file), bytes);
    assert.equal(ref.sha256, sha256(bytes));
    assert.equal(ref.bytes, bytes.length);
  }
  assert.equal(getCode(await f.ref('binary', png, [], 1)), 'INVALID_LOOP');
  assert.equal(getCode(await f.ref('unknown-axis', png, ['--axis', 'missing'], 1)), 'INVALID_LOOP');
  assert.equal(getCode(await f.ref('internal', join(f.run, 'idea.bin'), [], 1)), 'LOOP_REF_INVALID_SOURCE');
  const sibling = (await cli([...f.args, '--loop', '--no-kit'])).run;
  const siblingAlias = join(f.dir, 'sibling-alias');
  symlinkSync(sibling, siblingAlias, 'junction');
  const externalAlias = join(sibling, 'external-alias');
  symlinkSync(f.dir, externalAlias, 'junction');
  const blockedSources = [join(f.run, 'idea.bin'), join(sibling, 'ledger.jsonl'), join(siblingAlias, 'idea.bin'),
    join(externalAlias, basename(note))];
  for (const source of blockedSources) {
    assert.equal(getCode(await f.ref('internal', source, [], 1)), 'LOOP_REF_INVALID_SOURCE');
  }
  const live = f.file('live.bin', Buffer.from([0, 255, 13, 10, 10]));
  const row = { axisId: 'neighbor', status: 'pass', liveFile: live, refId: 'binary', summary: 'Live result observed' };
  const observe = (observations) => f.file('observe.json', { schema: 1, observations });
  const baseline = await f.orbit(['--kind', 'baseline', '--observe', observe([{ ...row, status: 'open' }])]);
  assert.deepEqual(readFileSync(baseline.inputs.live[0].file), readFileSync(live));
  const evidence = await readJson(baseline.engine.artifacts.observation.file);
  assert.equal(evidence.results[0].livePin.sha256, sha256(readFileSync(live)));
  const ledger = readFileSync(join(f.run, 'ledger.jsonl')), files = readdirSync(f.run);
  const reinject = await f.call(['loop', 'reinject']);
  const lines = reinject.engine.reinjectLines.join('\n');
  for (const heading of ['FORBID', 'REVOKED', 'OUT OF SCOPE', 'OPEN AXES', 'PINNED REFS', 'BUDGET']) assert.ok(lines.includes(heading));
  assert.ok(lines.includes(evidence.results[0].livePin.sha256));
  assert.match(lines, /binary \[neighbor\]/);
  assert.match(lines, /unknown 0\/3/);
  assert.deepEqual(readFileSync(join(f.run, 'ledger.jsonl')), ledger);
  assert.deepEqual(readdirSync(f.run), files);
  f.close('main', 'fault');
  assert.deepEqual((await f.orbit([], 1)).engine.openAxes, ['neighbor']);
  const runObserve = (...rows) => ['--observe', observe(rows)];
  const reinjectLines = async () => (await f.call(['loop', 'reinject'])).engine.reinjectLines;
  assert.ok(!(await reinjectLines()).some((line) => line.startsWith('main |')));
  assert.equal(getCode(await f.orbit(runObserve({ ...row, axisId: 'main' }), 1)), 'LAZY_ABSTENTION_BLOCKED');
  assert.ok((await reinjectLines()).some((line) => line.startsWith('main |')));
  assert.equal(getCode(await f.orbit(runObserve({ ...row, liveFile: join(f.run, 'ledger.jsonl') }), 1)), 'INVALID_LOOP');
  assert.equal(getCode(await f.orbit(runObserve({ ...row, liveFile: baseline.inputs.live[0].file }), 1)), 'INVALID_LOOP');
  assert.equal(getCode(await f.orbit(runObserve({ ...row, liveFile: join(f.dir, 'observe.json') }), 1)), 'INVALID_LOOP');
  for (const liveFile of [...blockedSources, undefined, join(f.dir, 'missing.bin'), f.dir]) {
    assert.equal(getCode(await f.orbit(runObserve({ ...row, liveFile }), 1)), 'INVALID_LOOP');
  }
  assert.equal(getCode(await f.orbit(runObserve({ ...row, refId: undefined }), 1)), 'LOOP_REF_REQUIRED');
  assert.equal(getCode(await f.orbit(runObserve(row), 1)), 'LOOP_PERCEPTUAL_LENS_REQUIRED');
  const attestation = { axisId: 'neighbor', liveSha256: sha256(readFileSync(live)), refSha256: first.engine.ref.sha256 };
  assert.equal(getCode(await f.orbit([...runObserve(row), '--lens', f.lens(attestation)], 1)), 'INVALID_LOOP');
  for (const overrides of [{ verdict: 'PASS_WITH_CHANGES' }, { lens: { vendor: 'author', model: 'reviewer', kind: 'cost' } },
    { attestations: [{ ...attestation, liveSha256: 'wrong' }] }, { attestations: [{ ...attestation, refSha256: 'wrong' }] }]) {
    const lens = f.lens({ attestations: [attestation], ...overrides });
    assert.equal(getCode(await f.orbit([...runObserve(row), '--lens', lens], 1)), 'LOOP_PERCEPTUAL_LENS_REQUIRED');
  }
  const lens = f.lens({ attestations: [attestation] });
  write(first.engine.ref.file, Buffer.from('modified'));
  assert.equal(getCode(await f.orbit([...runObserve(row), '--lens', lens], 1)), 'LOOP_REF_CHANGED');
  write(first.engine.ref.file, binary);
  const closed = await f.orbit([...runObserve(row), '--lens', lens]);
  assert.deepEqual(closed.engine.openAxes, []);
  assert.equal(closed.inputs.refs[0].sha256, attestation.refSha256);
  write(closed.inputs.live[0].file, 'modified');
  assert.equal(getCode(await f.call(['verify'], [], 1)), 'STAGE_PREREQUISITE');
});

test('axis expansion preserves stagnation and an empty commit or reused reference cannot pivot', async (t) => {
  const f = await setup(t);
  await f.init();
  const reference = f.file('external.txt', 'A different approach');
  await f.ref('first', reference);
  for (const [i, expected] of [0, 1, 2].entries()) {
    const verdict = await f.orbit(['--hypothesis', 'Attempt ' + i, '--ref', 'first'], 1);
    assert.equal(verdict.engine.stagnantCount, expected);
    assert.equal(getCode(verdict), expected === 2 ? 'LOOP_PIVOT_REQUIRED' : 'LOOP_AXES_OPEN');
  }
  const extra = { id: 'extra', ring: 'core', target: 'Observe the added path',
    probe: { kind: 'perceptual', description: 'Inspect the added path.', lensRequired: false } };
  const expanded = data({ axes: [...data().axes, extra] });
  await f.init(expanded, 0, ['--approve', '--reason', 'Cover the added path']);
  const reinjected = (await f.call(['loop', 'reinject'])).engine.reinjectLines;
  assert.equal(reinjected.filter((line) => line.endsWith('Unobserved')).length, 4);
  assert.match((await f.call(['next'], [], 1)).next.at(-1), /--kind pivot/);
  assert.equal(getCode(await f.orbit([], 1)), 'LOOP_PIVOT_REQUIRED');
  gitTest(f.app.dir, 'commit', '--allow-empty', '-m', 'Unchanged tree');
  const pivot = ['--kind', 'pivot', '--pivot', 'Try an alternative'];
  assert.equal(getCode(await f.orbit([...pivot, '--hypothesis', 'Attempt 0'], 1)), 'LOOP_PIVOT_REQUIRED');
  const fresh = [...pivot, '--hypothesis', 'New hypothesis'];
  assert.equal(getCode(await f.orbit([...fresh, '--ref', 'first'], 1)), 'LOOP_PIVOT_NO_CHANGE');
  const observeRef = (refId) => ['--observe', f.file('pivot-observe.json', {
    schema: 1, observations: [{ axisId: 'extra', status: 'open', summary: 'Compare the alternative', refId }],
  })];
  assert.equal(getCode(await f.orbit([...fresh, ...observeRef('unknown')], 1)), 'INVALID_LOOP');
  await f.ref('alias', reference);
  assert.equal(getCode(await f.orbit([...fresh, '--ref', 'alias'], 1)), 'LOOP_PIVOT_NO_CHANGE');
  await f.ref('second', f.file('new-reference.txt', 'A newly observed alternative'));
  const updated = await f.orbit([...fresh, '--ref', 'first', ...observeRef('second')], 1);
  assert.equal(getCode(updated), 'LOOP_AXES_OPEN');
  assert.equal(updated.engine.orbits, 4);
  assert.equal(updated.engine.stagnantCount, 0);
  assert.deepEqual(updated.engine.refs, ['first', 'second']);
  assert.equal(updated.inputs.refs.length, 2);
  assert.deepEqual(updated.engine.openAxes, ['extra', 'fault', 'main', 'neighbor']);
});

test('exhausted budget retains exact open axes and probe errors cap free retries', async (t) => {
  const f = await setup(t, ['--loop', '--no-kit', '--max-orbits', '2']);
  await f.init();
  f.close('main');
  assert.equal(getCode(await f.orbit([], 1)), 'LOOP_AXES_OPEN');
  const exhausted = await f.orbit([], 1);
  assert.equal(getCode(exhausted), 'LOOP_BUDGET_EXHAUSTED');
  assert.match(exhausted.blockers[0].message, /fault, neighbor$/);
  gitTest(f.app.dir, 'commit', '--allow-empty', '-m', 'Move the source revision');
  const repeated = await f.orbit([], 1);
  assert.equal(getCode(repeated), 'LOOP_BUDGET_EXHAUSTED');
  assert.equal(repeated.engine.orbits, 2);
  assert.equal(repeated.engine.counted, false);
  const axes = data().axes;
  axes[0].probe.argv = [join(f.dir, 'missing-executable'), 'probe.mjs'];
  await f.init(data({ axes, maxOrbits: 8 }), 0, ['--approve', '--reason', 'Replace the probe']);
  for (const n of [1, 2, 3]) {
    const unknown = await f.orbit([], 2);
    assert.equal(getCode(unknown), 'LOOP_PROBE_ERROR');
    assert.equal(unknown.engine.unknownStreak, n);
    assert.equal(unknown.engine.orbits, 2);
    assert.equal(unknown.engine.counted, false);
  }
  assert.equal(getCode(await f.orbit([], 1)), 'LOOP_PROBE_UNAVAILABLE');
  assert.equal(getCode(await f.orbit(['--kind', 'baseline'], 1)), 'LOOP_BASELINE_CLOSED');
  await f.init(data({ maxOrbits: 8 }), 0, revise);
  assert.match((await f.call(['next'], [], 1)).next.at(-1), /--kind step/);
  const recovered = await f.orbit([], 1);
  assert.equal(recovered.engine.unknownStreak, 0);
  assert.equal(recovered.engine.orbits, 3);
});

test('baseline failures use the retry budget and a revised spec restores probe availability', async (t) => {
  const f = await setup(t);
  const { axes } = data();
  axes[0].probe.argv[0] = join(f.dir, 'missing-executable');
  await f.init(data({ axes }));
  const baseline = ['--kind', 'baseline'];
  for (const n of [1, 2, 3]) {
    const attempt = await f.orbit(baseline, 2);
    assert.equal(getCode(attempt), 'LOOP_PROBE_ERROR');
    assert.deepEqual([attempt.engine.pointA, attempt.engine.counted, attempt.engine.orbits, attempt.engine.unknownStreak],
      [true, false, 0, n]);
  }
  const cap = await f.orbit(baseline, 1);
  assert.equal(getCode(cap), 'LOOP_PROBE_UNAVAILABLE');
  assert.equal(cap.inputs.logs, undefined);
  const blocked = (await f.call(['loop', 'reinject'])).engine;
  assert.equal(blocked.budget.unknownStreak, 3);
  assert.match(blocked.reinjectLines.at(-1), /unknown 3\/3/);
  await f.init(data(), 0, revise);
  const reinject = (await f.call(['loop', 'reinject'])).engine;
  assert.equal(reinject.budget.unknownStreak, 0);
  assert.ok(reinject.reinjectLines.some((line) => line.startsWith('main |') && line.endsWith('Unobserved')));
  assert.match((await f.call(['next'], [], 1)).next.at(-1), /--kind step/);
  const recovered = await f.orbit(baseline);
  assert.equal(recovered.engine.unknownStreak, 0);
  assert.equal(recovered.engine.orbits, 0);
});

test('reinject bounds axis summaries and the number of displayed rows', async (t) => {
  const f = await setup(t);
  const { axes } = data();
  axes[0].probe = { kind: 'perceptual', description: 'Read the live result.', lensRequired: false };
  await f.init(data({ axes, outOfScopePaths: Array.from({ length: 20 }, (_, i) => ({ path: 'protected/' + i })) }));
  await f.orbit(['--kind', 'baseline', '--observe', f.file('long-observation.json', { schema: 1,
    observations: [{ axisId: 'main', status: 'open', summary: 'Long summary '.repeat(400) }],
  })]);
  const { engine } = await f.call(['loop', 'reinject']);
  assert.ok(engine.reinjectLines.length <= 21);
  assert.ok(engine.reinjectLines.every((line) => line.length <= 320));
  assert.ok(engine.reinjectLines.some((line) => /^OUT OF SCOPE \(\+\d+ more\)$/.test(line)));
  assert.ok(engine.reinjectLines.some((line) => line.startsWith('main |') && line.includes('Long summary')));
});

test('only an unseen strict subset breaks stagnation', async (t) => {
  const f = await setup(t);
  const { axes } = data();
  axes[1].probe = { kind: 'perceptual', description: 'Observe the neighboring behavior.', lensRequired: false };
  await f.init(data({ axes }));
  const liveFile = f.file('live.txt', 'Neighboring behavior observed');
  const observe = (status) => ['--observe', f.file('observation.json', { schema: 1,
    observations: [{ axisId: 'neighbor', liveFile, status, summary: 'Neighboring behavior' }] })];
  assert.equal((await f.orbit([], 1)).engine.stagnantCount, 0);
  const reduced = await f.orbit(observe('pass'), 1);
  assert.deepEqual(reduced.engine.openAxes, ['fault', 'main']);
  assert.equal(reduced.engine.stagnantCount, 0);
  const regressed = await f.orbit(observe('fail'), 1);
  assert.deepEqual(regressed.engine.openAxes, ['fault', 'main', 'neighbor']);
  assert.equal(regressed.engine.stagnantCount, 1);
  const repeated = await f.orbit(observe('pass'), 1);
  assert.equal(getCode(repeated), 'LOOP_PIVOT_REQUIRED');
  assert.equal(repeated.engine.stagnantCount, 2);
  f.close('main', 'fault');
  const resolved = await f.orbit(['--pivot', 'Address both remaining axes', '--hypothesis', 'Change the committed behavior', ...observe('pass')]);
  assert.equal(resolved.engine.stagnantCount, 0);
  assert.deepEqual(resolved.engine.openAxes, []);
});

test('native world verification keeps strict prerequisites and records a world receipt', async (t) => {
  const f = await setup(t, ['--world', '--no-kit', '--workers', '2'], { zeroDiff: false });
  const spec = briefSpec({ writeSet: [
    { path: 'value.mjs', action: 'modify', kind: 'production' }, { path: 'probe.mjs', action: 'create', kind: 'test' },
    ...rings.map(([, id]) => ({ path: 'results/' + id, action: 'create', kind: 'test' })),
  ] });
  const world = { schema: 1, rules: [], axes: data().axes };
  await f.call(['brief'], ['--file', f.file('brief.json', spec)]);
  await f.call(['world', 'spec'], ['--file', f.file('world.json', world)]);
  f.close('main', 'neighbor', 'fault');
  assert.equal(getCode(await buildCli(f.run, 1)), 'STAGE_PREREQUISITE');
  await f.call(['plan'], ['--file', f.file('plan.json', { schema: 1, slices: [
    { id: 'check', title: 'Verify the behavior', writeSet: spec.writeSet.map(({ path }) => ({ path })) },
  ] })]);
  await buildCli(f.run);
  assert.equal(getCode(await f.call(['verify'], [], 1)), 'STAGE_PREREQUISITE');
  const checked = await f.call(['world', 'check']);
  assert.match(checked.next[0], /^ghostship verify /);
  const verify = await f.call(['verify']);
  const receipt = await readJson(verify.engine.artifacts.receipt.file);
  assert.equal(receipt.mode, 'world');
  assert.equal(receipt.reviewKit, null);
  assert.deepEqual(Object.keys(receipt.evidence), ['brief', 'build-gate', 'plan', 'world-spec', 'world-check']);
  const dirt = write(join(f.app.dir, 'pending.txt'), 'Changed after verification');
  assert.ok((await f.call(['next'], [], 1)).staleReasons.includes('WORLD_WORKTREE_DIRTY'));
  unlinkSync(dirt);
  assert.deepEqual((await f.call(['next'])).next, []);
});

test('attached Kit prepares review from the passing loop promises bridge', async (t) => {
  const f = await setup(t, ['--loop', '--kit', kitDirectory()]);
  const init = await f.init();
  f.close('main', 'neighbor', 'fault');
  const closed = await f.orbit();
  assert.match(closed.next[0], /^ghostship review prep /);
  assert.equal(getCode(await f.call(['verify'], [], 1)), 'STAGE_PREREQUISITE');
  const prepared = await f.call(['review', 'prep']);
  assert.deepEqual(prepared.inputs.mrDesc, init.engine.artifacts.bridge);
  assert.equal(basename(prepared.inputs.mrDesc.file), 'loop-promises.md');
  assert.deepEqual(Object.keys(prepared.inputs.upstream), ['loop-init', 'loop-orbit']);
  const bridge = init.engine.artifacts.bridge.file, bytes = readFileSync(bridge);
  write(bridge, 'Changed promises');
  assert.equal(getCode(await f.call(['review', 'prep'], [], 1)), 'LOOP_PROMISES_CHANGED');
  assert.equal(getCode(await f.call(['review', 'prep'], ['--mr-desc', bridge], 1)), 'STAGE_PREREQUISITE');
  write(bridge, bytes);
  const records = backupLedger(f.run);
  records[0].kit.sha = '0'.repeat(40);
  writeLedger(f.run, records);
  assert.match((await f.call(['status'])).next[0], /review gate/);
  await f.call(['loop', 'reinject']);
  assert.equal(getCode(await f.call(['review', 'prep'], [], 1)), 'KIT_SHA_CHANGED');
  assert.equal((await readLedger(f.run)).ok, true);
});
