import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendLedger, artifactPin, createVerdict, entryPin, inspectRun } from '../lib/gate.mjs';
import { readJson, sha256 } from '../lib/platform.mjs';
import { briefSpec, buildCli, cli, commit, contractCli, contractSpec, criticSpec, fixture, frontHalf, gitTest,
  kitDirectory, repoFixture, write } from './helpers.mjs';

const nextContract = /ghostship contract --run .*--file .*contract\.json/;
const performanceRisk = { risks: [{ kind: 'performance', note: 'Bound storage reads.' }] };
const status = (run, exit = 0) => cli(['status', '--run', run], exit);
const next = (run, exit = 0) => cli(['next', '--run', run], exit);
const escalate = (run, exit) => cli(['status', '--run', run, '--profile', 'critical', '--reason', 'Added release risk.'], exit);
const verify = (run, exit = 0) => cli(['verify', '--run', run], exit);
const reviewPrep = (run, exit = 0) => cli(['review', 'prep', '--run', run], exit);
const blocker = (verdict, code) => assert.equal(verdict.blockers[0]?.code, code, JSON.stringify(verdict));

function setup(t) {
  const dir = fixture(t), repo = repoFixture(join(dir, 'app'));
  const idea = write(join(dir, 'idea.md'), 'Check the revised value.\n');
  const start = async (profile = 'standard') => (await cli(['start', '--workspace', dir, '--repo', repo.spec,
    '--idea', idea, '--kit', kitDirectory(), '--profile', profile])).run;
  return { dir, repo, start };
}

async function gateReview(run, prep) {
  const packet = await readJson(prep.engine.artifacts.packet.file);
  return cli(['review', 'gate', '--run', run, ...packet.expectedPasses.flatMap((pass) =>
    ['--findings', write(join(run, 'inputs', pass + '.json'), { pass, packetId: packet.packetId, findings: [] })])]);
}

test('quick and plain standard runs elide the contract stage without a skip record', async (t) => {
  const { start } = setup(t);
  for (const profile of ['quick', 'standard']) {
    const run = await start(profile);
    const build = await frontHalf(run);
    assert.match(build.next[0], /ghostship review prep/);
    const state = await inspectRun(run);
    assert.equal(state.latest.brief.engine.contract, false);
    assert.deepEqual(state.events.map(({ stage, outcome }) => [stage, outcome]), [['brief', 'pass'], ['build-gate', 'pass']]);
    assert.equal(existsSync(join(run, 'stages', 'contract')), false);
  }
});

test('required contracts lead pre-code retries and resume after an approved amendment', async (t) => {
  const { dir, repo, start } = setup(t);
  for (const profile of ['standard', 'critical']) {
    const run = await start(profile);
    const data = briefSpec(profile === 'standard' ? performanceRisk : {});
    const brief = await cli(['brief', '--run', run, '--file', write(join(dir, 'brief.json'), data)]);
    assert.match(brief.next[0], nextContract);
    assert.equal(brief.next[0].includes('--critic'), profile === 'critical');
    const failed = await contractCli(run, write(join(dir, 'invalid.json'), {}), undefined, 1);
    assert.deepEqual(failed.next, brief.next);
    assert.deepEqual((await next(run, 1)).next, failed.next);
  }

  const run = await start();
  await frontHalf(run, performanceRisk);
  const file = write(join(dir, 'plan.json'), contractSpec());
  await contractCli(run, file);
  const amendment = await cli(['amend', '--run', run, '--add-write', 'added.mjs', '--reason', 'Declare the addition.']);
  assert.match(amendment.next[0], nextContract);
  write(join(repo.dir, 'billing.mjs'), 'export const limit = 1;\n');
  commit(repo.dir, 'Add a risk path');
  const blocked = await buildCli(run, 1);
  blocker(blocked, 'UNDECLARED_RISK_PATH');
  assert.match(blocked.next[0], /ghostship amend .*--add-write .*billing\.mjs.*--approve/);
  for (const read of [status, next]) {
    const verdict = await read(run, 1);
    blocker(verdict, 'UNDECLARED_RISK_PATH');
    assert.deepEqual(verdict.next, blocked.next);
  }
  const approved = await cli(['amend', '--run', run, '--add-write', 'billing.mjs', '--reason', 'Declare the risk path.', '--approve']);
  assert.match(approved.next[0], /ghostship contract .*--critic/);

  const unrelated = gitTest(repo.dir, 'commit-tree', repo.base + '^{tree}', '-m', 'Unrelated base');
  gitTest(repo.dir, 'branch', '-f', 'baseline', unrelated);
  const unknown = await buildCli(run, 2);
  blocker(unknown, 'BUILD_GIT_FAILED');
  for (const read of [status, next]) {
    const verdict = await read(run, 2);
    blocker(verdict, 'BUILD_GIT_FAILED');
    assert.match(verdict.next[0], /ghostship build-gate --run /);
  }
});

test('replay rejects passing contract attempts without their required input pins', async (t) => {
  const { dir, start } = setup(t);
  const run = await start('critical');
  await frontHalf(run);
  const file = write(join(dir, 'plan.json'), contractSpec());
  await contractCli(run, file, write(join(dir, 'critic.json'), criticSpec(file)));
  const ledger = join(run, 'ledger.jsonl');
  const lines = readFileSync(ledger, 'utf8').trimEnd().split('\n');
  const accepted = JSON.parse(lines.pop());
  for (const overrides of [
    { file: undefined }, { file: { ...accepted.inputs.file, file } }, { upstream: {} },
    { critic: undefined }, { critic: { ...accepted.inputs.critic, file } },
  ]) {
    const forged = { ...accepted, inputs: { ...accepted.inputs, ...overrides } };
    write(ledger, [...lines, JSON.stringify(forged), ''].join('\n'));
    blocker(await status(run, 2), 'CORRUPT_LEDGER');
  }
});

test('legacy M2 brief and amend artifacts enforce performance contracts during replay', async (t) => {
  const { dir, start } = setup(t);
  const run = await start();
  const ledger = join(run, 'ledger.jsonl');
  const stripContractFlag = () => {
    const entries = readFileSync(ledger, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    delete entries.at(-1).engine.contract;
    write(ledger, entries.map((entry) => JSON.stringify(entry) + '\n').join(''));
  };
  await cli(['brief', '--run', run, '--file', write(join(dir, 'brief.json'), briefSpec(performanceRisk))]);
  stripContractFlag();
  assert.match((await next(run)).next[0], nextContract);
  await cli(['amend', '--run', run, '--add-write', 'added.mjs', '--reason', 'Declare the addition.']);
  stripContractFlag();
  assert.match((await buildCli(run)).next[0], nextContract);
  blocker(await reviewPrep(run, 1), 'STAGE_PREREQUISITE');

  const { latest, repos, profile } = await inspectRun(run);
  const receipt = await artifactPin(write(join(run, 'ship-receipt.json'), {}));
  const reviewFinal = await artifactPin(write(join(run, 'final.json'), {}));
  await appendLedger(run, { kind: 'stage-attempt', ...createVerdict({
    stage: 'verify', outcome: 'pass', profile, attempt: 1, engine: { artifacts: { receipt } },
    inputs: { repos, reviewFinal, upstream: {
      brief: entryPin(latest.brief), 'build-gate': entryPin(latest['build-gate']),
    } },
  }) });
  assert.deepEqual((await status(run, 1)).staleReasons, ['FRONT_HALF_REQUIRED']);
});

test('a voluntary pre-verify unknown keeps status and next aligned', async (t) => {
  const { dir, repo, start } = setup(t);
  const run = await start();
  await cli(['brief', '--run', run, '--file', write(join(dir, 'brief.json'), briefSpec())]);
  const unknown = await contractCli(run, join(dir, 'missing.json'), undefined, 2);
  assert.match(unknown.next[0], nextContract);
  for (const read of [status, next]) assert.deepEqual((await read(run, 2)).next, unknown.next);
  assert.deepEqual((await buildCli(run)).next, unknown.next);
  write(join(repo.dir, 'value.mjs'), 'export const value = 3;\n');
  const blocked = await buildCli(run, 1);
  blocker(blocked, 'BUILD_WORKTREE_DIRTY');
  for (const read of [status, next]) {
    const verdict = await read(run, 1);
    blocker(verdict, 'BUILD_WORKTREE_DIRTY');
    assert.deepEqual(verdict.next, blocked.next);
  }
});

test('performance requires a contract and escalation requires a critic receipt', async (t) => {
  const { dir, start } = setup(t);
  const file = write(join(dir, 'plan.json'), contractSpec());
  const critic = write(join(dir, 'critic.json'), criticSpec(file));
  for (const withCritic of [false, true]) {
    const run = await start();
    const build = await frontHalf(run, performanceRisk);
    assert.match(build.next[0], nextContract);
    assert.ok(!build.next[0].includes('--critic'));
    blocker(await reviewPrep(run, 1), 'STAGE_PREREQUISITE');
    const first = await contractCli(run, file, withCritic ? critic : undefined);
    assert.match(first.next[0], /ghostship review prep/);
    const escalated = await escalate(run, withCritic ? 0 : 1);
    const state = await inspectRun(run);
    assert.equal(state.latest.brief.engine.contract, true);
    assert.equal(state.stages.contract.stale, !withCritic);
    if (withCritic) {
      assert.match(escalated.next[0], /ghostship review prep/);
      assert.equal(state.stages.contract.attempt, first.attempt);
    } else {
      assert.deepEqual(escalated.staleReasons, ['PROFILE_ESCALATED']);
      assert.match(escalated.next[0], nextContract);
      assert.match(escalated.next[0], /--critic .*critic\.json/);
      const retried = await contractCli(run, file, critic);
      assert.equal(retried.attempt, first.attempt + 1);
    }
  }
});

test('critical money contracts enforce lock order and bind a passing critic to raw bytes', async (t) => {
  const { dir, start } = setup(t);
  const run = await start();
  const build = await frontHalf(run, { risks: [{ kind: 'money', note: 'Apply the credit once.' }] });
  assert.equal(build.profile, 'critical');
  const file = join(dir, 'plan.json'), critic = join(dir, 'critic.json');
  const data = contractSpec(), concurrency = [{ resource: 'balance', lockOrder: ['account', 'balance'] }];
  for (const invalid of [undefined, [], [{ resource: 'balance', lockOrder: [] }], [{ resource: 'balance', lockOrder: [' '] }]]) {
    write(file, { ...data, concurrency: invalid });
    write(critic, criticSpec(file));
    blocker(await contractCli(run, file, critic, 1), 'INVALID_CONTRACT');
  }
  const bytes = Buffer.from('\uFEFF' + JSON.stringify({ ...data, concurrency }, null, 2).split('\n').join('\r\n') + '\r\n');
  write(file, bytes);
  blocker(await contractCli(run, file, undefined, 1), 'CONTRACT_CRITIC_REQUIRED');
  for (const [overrides, code] of [
    [{ contractSha256: sha256(JSON.stringify({ ...data, concurrency })) }, 'CONTRACT_CRITIC_HASH_MISMATCH'],
    [{ verdict: 'FAIL' }, 'CONTRACT_CRITIC_FAILED'],
    [{ blockers: ['Resolve duplicate credit.'] }, 'CONTRACT_CRITIC_FAILED'],
    [{ verdict: 'PASS_WITH_CHANGES', blockers: ['Resolve duplicate credit.'] }, 'CONTRACT_CRITIC_FAILED'],
    [{ critic: { vendor: 'example', model: 'reviewer', extra: true } }, 'INVALID_CONTRACT_CRITIC'],
  ]) {
    write(critic, criticSpec(file, overrides));
    blocker(await contractCli(run, file, critic, 1), code);
  }
  write(critic, criticSpec(file));
  const accepted = await contractCli(run, 'plan.json', 'critic.json', 0, dir);
  assert.deepEqual(accepted.warnings, []);
  assert.deepEqual(readFileSync(accepted.inputs.file.file), bytes);
  assert.deepEqual(readFileSync(accepted.inputs.critic.file), readFileSync(critic));
  assert.equal(accepted.inputs.file.sha256, sha256(bytes));
  assert.equal(accepted.inputs.file.file, join(accepted.engine.out, 'input.json'));
  assert.equal(accepted.inputs.critic.file, join(accepted.engine.out, 'critic.json'));
  write(critic, criticSpec(file, { verdict: 'PASS_WITH_CHANGES' }));
  const advisory = await contractCli(run, file, critic);
  assert.deepEqual(advisory.warnings, ['CONTRACT_CRITIC_ADVISORY: PASS_WITH_CHANGES accepted with zero blockers.']);
});

test('contract anchors verify base blobs and declared creates, including index text', async (t) => {
  const { dir, repo, start } = setup(t);
  gitTest(repo.dir, 'config', 'core.ignorecase', 'true');
  write(join(repo.dir, 'nested', 'example.mjs'), 'export const present = true;\n');
  const base = commit(repo.dir, 'Add a base tree');
  gitTest(repo.dir, 'branch', '-f', 'baseline', base);
  write(join(repo.dir, 'nested', 'example.mjs'), 'export const headOnly = true;\n');
  commit(repo.dir, 'Add a head-only symbol');
  const run = await start(), file = join(dir, 'plan.json');
  const brief = briefSpec({ writeSet: [...briefSpec().writeSet, { path: 'new.mjs', action: 'create', kind: 'production' }] });
  await cli(['brief', '--run', run, '--file', write(join(dir, 'brief.json'), brief)]);
  const planned = { path: './new.mjs', symbol: 'plannedValue', planned: true };
  const data = { ...contractSpec(planned), queryCacheBudget: [{ route: '/values',
    maxSqlPage1: 1, maxSqlPage2: 0, isolation: 'read-committed', indexAnchor: { path: 'value.mjs', text: 'export const' } }] };
  const accepted = await contractCli(run, write(file, data));
  const artifact = await readJson(accepted.engine.artifacts.contract.file);
  assert.deepEqual(artifact.generalization.authorityAnchor, { ...planned, repo: 'app', path: 'new.mjs' });
  assert.equal(artifact.queryCacheBudget[0].indexAnchor.repo, 'app');
  for (const [anchor, code] of [
    [{ path: 'nested', symbol: 'example.mjs' }, 'CONTRACT_ANCHOR_MISSING'],
    [{ path: 'value.mjs', symbol: 'missing' }, 'CONTRACT_ANCHOR_MISSING'],
    [{ path: 'nested/example.mjs', symbol: 'headOnly' }, 'CONTRACT_ANCHOR_MISSING'],
    [{ ...planned, path: 'unlisted.mjs' }, 'CONTRACT_ANCHOR_UNPLANNED'],
    [{ ...planned, path: 'value.mjs' }, 'CONTRACT_ANCHOR_UNPLANNED'],
    [{ path: 'value.mjs', symbol: 'export const' }, 'INVALID_CONTRACT'],
  ]) {
    blocker(await contractCli(run, write(file, contractSpec(anchor)), undefined, 1), code);
  }
  blocker(await contractCli(run, write(file, { ...data, extra: true }), undefined, 1), 'INVALID_CONTRACT');
  data.queryCacheBudget[0].indexAnchor = { path: 'nested', text: 'example.mjs' };
  blocker(await contractCli(run, write(file, data), undefined, 1), 'CONTRACT_ANCHOR_MISSING');
  const folded = await contractCli(run, write(file, contractSpec({ path: 'NESTED/Example.mjs', symbol: 'present', planned: false })));
  const canonical = await readJson(folded.engine.artifacts.contract.file);
  assert.equal(canonical.generalization.authorityAnchor.path, 'nested/example.mjs');
  const missing = await contractCli(run, write(file, contractSpec({ path: 'NESTED/Missing.mjs', symbol: 'value' })), undefined, 1);
  blocker(missing, 'CONTRACT_ANCHOR_MISSING');
  assert.match(missing.blockers[0].message, /app:NESTED\/Missing\.mjs/);
});

test('brief and amend reject creates that already exist in the base tree', async (t) => {
  const { dir, repo, start } = setup(t);
  const existing = 'existing.mjs';
  gitTest(repo.dir, 'config', 'core.ignorecase', 'true');
  write(join(repo.dir, existing), 'export const present = true;\n');
  const base = commit(repo.dir, 'Add a base file');
  gitTest(repo.dir, 'branch', '-f', 'baseline', base);
  const run = await start(), file = join(dir, 'brief.json');
  for (const path of [existing, 'Existing.mjs']) {
    const data = briefSpec({ writeSet: [...briefSpec().writeSet, { path, action: 'create', kind: 'production' }] });
    const verdict = await cli(['brief', '--run', run, '--file', write(file, data)], 1);
    blocker(verdict, 'INVALID_BRIEF');
    assert.match(verdict.blockers[0].message, /create path already exists at base app:/);
  }
  await cli(['brief', '--run', run, '--file', write(file, briefSpec())]);
  const adds = [{ path: 'Existing.mjs', action: 'create', reason: 'Declare the base file.' }];
  const amend = (exit = 0) => cli(['amend', '--run', run, '--file', write(file, { adds })], exit);
  const rejected = await amend(1);
  blocker(rejected, 'INVALID_BRIEF');
  assert.match(rejected.blockers[0].message, /create path already exists at base app:Existing\.mjs/);
  delete adds[0].action;
  const accepted = await amend();
  assert.deepEqual((await readJson(accepted.engine.artifacts.brief.file)).writeSet.at(-1),
    { repo: 'app', path: existing, action: 'modify', kind: 'production' });
});

test('contract snapshots survive source deletion and Git movement, and accepted amendments require a rerun', async (t) => {
  const { dir, repo, start } = setup(t);
  const run = await start();
  await frontHalf(run, performanceRisk);
  const file = write(join(dir, 'plan.json'), contractSpec());
  const critic = write(join(dir, 'critic.json'), criticSpec(file));
  const saved = await contractCli(run, file, critic);
  unlinkSync(file);
  unlinkSync(critic);
  assert.equal((await status(run)).stale, false);
  const copied = readFileSync(saved.inputs.critic.file);
  write(saved.inputs.critic.file, '{}\n');
  assert.deepEqual((await status(run, 1)).staleReasons, ['INPUT_CHANGED:critic']);
  write(saved.inputs.critic.file, copied);
  write(join(repo.dir, 'value.mjs'), 'export const value = 3;\n');
  const head = commit(repo.dir, 'Advance the implementation');
  gitTest(repo.dir, 'branch', '-f', 'baseline', repo.head);
  const moved = await inspectRun(run);
  assert.equal(moved.repos[0].headSha, head);
  assert.equal(moved.baseDrift, true);
  assert.deepEqual(moved.stages.contract.staleReasons, []);
  assert.match((await buildCli(run)).next[0], /ghostship review prep/);
  const amended = await cli(['amend', '--run', run, '--add-write', 'added.mjs', '--reason', 'Declare planned entry.']);
  assert.equal(amended.engine.contract, true);
  assert.deepEqual((await status(run, 1)).staleReasons, ['UPSTREAM_CHANGED:amend']);
  const build = await buildCli(run);
  assert.match(build.next[0], nextContract);
  assert.deepEqual(Object.keys(build.inputs.upstream), ['brief', 'amend']);
  const planned = contractSpec({ path: 'added.mjs', symbol: 'added', planned: true });
  const retried = await contractCli(run, write(file, planned));
  const state = await inspectRun(run);
  assert.deepEqual(retried.inputs.upstream.amend, entryPin(state.acceptedAmend));
  assert.deepEqual(Object.keys(retried.inputs.upstream), ['brief', 'amend']);
  assert.match(readFileSync(retried.engine.artifacts.bridge.file, 'utf8'), /- app:added\.mjs \(create, production\)/);
});

test('real Kit consumes the pinned bridge and verify binds the current required contract', async (t) => {
  const { dir, start } = setup(t);
  const run = await start();
  await frontHalf(run, performanceRisk);
  const rootPromises = join(run, 'brief-promises.md'), original = readFileSync(rootPromises);
  const data = contractSpec();
  data.invariants[0].statement += ' Use one value ' + String.fromCharCode(0x2014) + ' always.';
  const file = write(join(dir, 'plan.json'), data);
  const saved = await contractCli(run, file);
  const bridge = saved.engine.artifacts.bridge;
  const bytes = readFileSync(bridge.file);
  assert.deepEqual(readFileSync(rootPromises), original);
  assert.deepEqual(bytes.subarray(0, original.length), original);
  assert.match(bytes.toString(), /## Pre-Code Contract/);
  for (const section of ['generalization', 'invariants', 'concurrency', 'queryCacheBudget', 'failures', 'rollout']) {
    assert.ok(bytes.includes('### ' + section));
  }
  assert.match(bytes.toString(), /value - always/);
  assert.doesNotMatch(bytes.toString(), /[\r\u2013\u2014]/);
  write(bridge.file, 'Modified evidence.\n');
  blocker(await reviewPrep(run, 1), 'CONTRACT_PROMISES_CHANGED');
  write(bridge.file, bytes);
  const prep = await reviewPrep(run);
  assert.deepEqual(prep.inputs.mrDesc, bridge);
  assert.deepEqual(Object.keys(prep.inputs.upstream), ['brief', 'build-gate']);
  const { argv } = await readJson(prep.engine.logs.meta);
  assert.equal(argv[argv.indexOf('--mr-desc') + 1], bridge.file);
  await gateReview(run, prep);
  const first = await verify(run);
  assert.deepEqual(first.inputs.upstream.contract, entryPin((await inspectRun(run)).latest.contract));
  assert.deepEqual(first.next, []);
  const canonical = saved.engine.artifacts.contract.file;
  write(canonical, '{}\n');
  blocker(await verify(run, 1), 'STAGE_PREREQUISITE');
  const rerun = await contractCli(run, file);
  assert.equal(rerun.attempt, saved.attempt + 1);
  assert.equal((await inspectRun(run)).stages['review-prep'].stale, false);
  assert.equal((await verify(run)).inputs.upstream.contract.attempt, rerun.attempt);
});

test('review prep falls back to effective promises for stale and failed voluntary contracts', async (t) => {
  const { dir, start } = setup(t);
  const run = await start();
  await frontHalf(run);
  const saved = await contractCli(run, write(join(dir, 'plan.json'), contractSpec()));
  write(saved.engine.artifacts.bridge.file, 'Modified voluntary evidence.\n');
  const { latest } = await inspectRun(run);
  assert.deepEqual((await reviewPrep(run)).inputs.mrDesc, latest.brief.engine.artifacts.promises);

  const amended = await cli(['amend', '--run', run, '--add-write', 'added.mjs', '--reason', 'Declare the addition.']);
  await buildCli(run);
  await contractCli(run, write(join(dir, 'plan.json'), {}), undefined, 1);
  assert.deepEqual((await reviewPrep(run)).inputs.mrDesc, amended.engine.artifacts.promises);
});

test('a later critical profile reopens verification and an optional unknown stays actionable after verify', async (t) => {
  const { dir, start } = setup(t);
  const run = await start();
  await frontHalf(run);
  await gateReview(run, await reviewPrep(run));
  assert.equal((await verify(run)).inputs.upstream.contract, undefined);
  await contractCli(run, join(dir, 'missing.json'), undefined, 2);
  const unknown = await status(run, 2);
  assert.equal(unknown.outcome, 'unknown');
  assert.match(unknown.next[0], nextContract);
  const critical = await escalate(run, 1);
  assert.deepEqual(critical.staleReasons, ['FRONT_HALF_REQUIRED']);
  assert.match(critical.next[0], /ghostship contract .*--critic/);
  blocker(await verify(run, 1), 'STAGE_PREREQUISITE');
  const file = write(join(dir, 'plan.json'), contractSpec());
  await contractCli(run, file, write(join(dir, 'critic.json'), criticSpec(file)));
  assert.deepEqual((await verify(run)).next, []);
});
