import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendLedger, artifactPin, computeNext, createVerdict, entryPin, escalateProfile, exitCode,
  initRun, inspectRun, readLedger, statusVerdict } from '../lib/gate.mjs';
import { pathKey, sha256 } from '../lib/platform.mjs';
import { resolveRepos } from '../lib/workspace.mjs';
import { briefSpec, buildCli, cli, commit, fixture, frontHalf, gitTest, repoFixture, write } from './helpers.mjs';

async function runFixture(t) {
  const workspace = fixture(t);
  const repo = repoFixture(join(workspace, 'app'));
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 65, 13, 10, 0]);
  const idea = write(join(workspace, 'original idea.md'), bytes);
  const repos = await resolveRepos([repo.spec]);
  const kit = { path: pathKey(workspace), absPath: workspace, sha: 'a'.repeat(40), version: '2.6.4' };
  const runDir = await initRun({ workspace, idea, kit, repos, profile: 'quick' });
  return { runDir, repo, repos, bytes, file: join(runDir, 'ledger.jsonl') };
}

async function stage(runDir, name, fields) {
  const { repos, profile, latest } = await inspectRun(runDir);
  const upstream = name === 'review-prep' ? {
    brief: entryPin(latest.brief), 'build-gate': entryPin(latest['build-gate']),
  } : {};
  const entry = {
    kind: 'stage-attempt',
    ...createVerdict({
      run: runDir, profile, stage: name, attempt: (latest[name]?.attempt ?? 0) + 1,
      outcome: 'pass', inputs: { repos, upstream }, ...fields,
    }),
  };
  await appendLedger(runDir, entry);
  return entry;
}

async function reviewArtifacts(runDir) {
  const artifacts = {};
  for (const [key, file] of Object.entries({ packet: 'review-packet.json', reviewFinal: 'final.json', risks: 'risks.json' })) {
    artifacts[key] = await artifactPin(write(join(runDir, file), {}));
  }
  return artifacts;
}

test('verdict truth table and exact envelope', () => {
  for (const [outcome, stale, code, block] of [
    ['pass', false, 0, false], ['pass', true, 1, false],
    ['fail', false, 1, true], ['fail', true, 1, true],
    ['unknown', false, 2, true], ['unknown', true, 2, true],
  ]) {
    const verdict = createVerdict({ stage: 'verify', outcome, block: false, staleReasons: stale ? ['HEAD_CHANGED'] : [] });
    assert.equal(verdict.block, block);
    assert.equal(verdict.stale, stale);
    assert.equal(exitCode(verdict), code);
    assert.deepEqual(Object.keys(verdict), ['schema', 'run', 'stage', 'profile', 'attempt', 'outcome', 'block',
      'stale', 'staleReasons', 'baseDrift', 'warnings', 'inputs', 'checks', 'blockers', 'engine', 'next', 'durationMs', 'at']);
  }
});

test('init writes exact idea bytes and a single LF-terminated genesis record', async (t) => {
  const { runDir, file, bytes, repo } = await runFixture(t);
  assert.match(runDir, /\d{8}T\d{6}Z-original-idea-[0-9a-f]{4}$/);
  assert.deepEqual(readFileSync(join(runDir, 'idea.bin')), bytes);
  const { entries: [init] } = await readLedger(runDir);
  assert.equal(init.ideaSha256, sha256(bytes));
  assert.equal(init.repos[0].startHeadSha, repo.head);
  assert.equal(init.repos[0].startBaseSha, repo.base);
  assert.match(readFileSync(file, 'utf8'), /^[^\r\n]+\n$/);
});

test('torn trailing writes preserve the complete prefix and refuse the next append', async (t) => {
  const { runDir, file } = await runFixture(t);
  const prefix = readFileSync(file, 'utf8');
  for (const suffix of ['{"kind":"st', '{"kind":"st\n', '{"kind":"stage-attempt"}']) {
    const content = prefix + suffix;
    writeFileSync(file, content);
    const ledger = await readLedger(runDir);
    assert.equal(ledger.ok, true);
    assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.tornTail, true);
    assert.match(ledger.warnings[0], /^TORN_LEDGER_TAIL:/);
    await assert.rejects(appendLedger(runDir, { kind: 'anything' }), { code: 'TORN_LEDGER_TAIL' });
    assert.equal(readFileSync(file, 'utf8'), content);
  }
  const result = await cli(['status', '--run', runDir], 2);
  assert.equal(result.blockers[0].code, 'TORN_LEDGER_TAIL');
});

test('line one and middle corruption fail closed in the CLI', async (t) => {
  const { runDir, file } = await runFixture(t);
  const prefix = readFileSync(file, 'utf8');
  for (const content of ['', '{"kind":"run-init"}\n', prefix.trimEnd(), prefix + 'torn\n{}\n']) {
    writeFileSync(file, content);
    assert.equal((await readLedger(runDir)).code, 'CORRUPT_LEDGER');
    const result = await cli(['next', '--run', runDir], 2);
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.blockers[0].code, 'CORRUPT_LEDGER');
  }
});

test('a passing verify without both mandatory pins is corrupt', async (t) => {
  const { runDir, file } = await runFixture(t);
  const prefix = readFileSync(file, 'utf8');
  const { reviewFinal } = await reviewArtifacts(runDir);
  const receipt = await artifactPin(write(join(runDir, 'ship-receipt.json'), {}));
  for (const [inputPin, receiptPin] of [[undefined, receipt], [reviewFinal, undefined],
    [{ ...reviewFinal, sha256: 'invalid' }, receipt]]) {
    const { repos } = await inspectRun(runDir);
    await stage(runDir, 'verify', {
      inputs: { repos, upstream: {}, reviewFinal: inputPin }, engine: { artifacts: { receipt: receiptPin } },
    });
    const blocked = await cli(['status', '--run', runDir], 2);
    assert.equal(blocked.outcome, 'unknown');
    assert.equal(blocked.blockers[0].code, 'CORRUPT_LEDGER');
    writeFileSync(file, prefix);
  }
});

test('optional QA unknowns surface and a QA attempt without a final can retry its gate', async (t) => {
  const { runDir } = await runFixture(t);
  await frontHalf(runDir);
  const packet = await artifactPin(write(join(runDir, 'packet.json'), {}));
  await stage(runDir, 'review-prep', { engine: { artifacts: { packet }, expectedPasses: ['P1'] } });
  await stage(runDir, 'review-gate', { engine: { artifacts: await reviewArtifacts(runDir), qaRequired: false } });
  const charter = await artifactPin(write(join(runDir, 'qa-charter.json'), {}));
  await stage(runDir, 'qa-prep', { engine: { artifacts: { charter } } });
  const qaFinal = await artifactPin(write(join(runDir, 'qa-final.json'), { verdict: 'FAIL' }));
  await stage(runDir, 'qa-gate', { outcome: 'fail', engine: { artifacts: { qaFinal } } });
  await stage(runDir, 'qa-gate', { outcome: 'unknown', blockers: [{ code: 'MISSING_QA_FINAL' }] });
  const status = await cli(['status', '--run', runDir], 2);
  assert.equal(status.block, true);
  assert.equal(status.blockers[0].code, 'MISSING_QA_FINAL');
  assert.match(status.next[0], /ghostship qa gate .*--results/);
  await stage(runDir, 'qa-prep', { outcome: 'fail', blockers: [{ code: 'QA_PREP_FAILED' }] });
  const retry = await cli(['status', '--run', runDir], 2);
  assert.match(retry.next[0], /ghostship qa prep /);
  assert.ok(retry.next.every((line) => !line.includes('--retest')));
});

test('profile escalation is monotonic and invalidates a quick pass with open optional findings', async (t) => {
  const { runDir } = await runFixture(t);
  await frontHalf(runDir);
  const packet = await artifactPin(write(join(runDir, 'packet.json'), {}));
  const prep = await stage(runDir, 'review-prep', { engine: { artifacts: { packet }, expectedPasses: ['P1'] } });
  await stage(runDir, 'review-gate', {
    inputs: { repos: prep.inputs.repos, upstream: { 'review-prep': entryPin(prep) } },
    engine: { artifacts: await reviewArtifacts(runDir), undisposedOptional: 1 },
  });
  assert.throws(() => escalateProfile('critical', 'quick', 'requested'), { code: 'PROFILE_DOWNGRADE' });
  assert.throws(() => escalateProfile('quick', 'critical'), { code: 'PROFILE_REASON_REQUIRED' });
  const result = await cli(['status', '--run', runDir, '--profile', 'critical', '--reason', 'Additional release risk.'], 1);
  assert.deepEqual(result.staleReasons, ['PROFILE_ESCALATED']);
  assert.match(result.next[0], /ghostship review gate --run .*--disposition/);
  assert.equal((await inspectRun(runDir)).profile, 'critical');
  const downgrade = await cli(['status', '--run', runDir, '--profile', 'quick', '--reason', 'Lower'], 1);
  assert.equal(downgrade.blockers[0].code, 'PROFILE_DOWNGRADE');
  assert.equal(downgrade.profile, 'critical');
  const invalid = await cli(['status', '--run', runDir, '--profile', 'invalid'], 2);
  assert.equal(invalid.blockers[0].code, 'INVALID_PROFILE');
  assert.equal(invalid.profile, 'critical');
});

test('start provenance stays current while stage attestations become stale when HEAD or upstream changes', async (t) => {
  const { runDir, repo } = await runFixture(t);
  write(join(repo.dir, 'new.txt'), 'new\n');
  commit(repo.dir, 'Intended implementation');
  const start = statusVerdict(await inspectRun(runDir), 'status');
  assert.equal(start.stale, false);
  assert.match(start.next[0], /ghostship brief --run /);
  await frontHalf(runDir, { writeSet: [...briefSpec().writeSet, { path: 'new.txt', action: 'create', kind: 'production' }] });
  const packet = write(join(runDir, 'packet.json'), '{}\n');
  const prep = await stage(runDir, 'review-prep', { engine: { artifacts: { packet: await artifactPin(packet) }, expectedPasses: ['P1'] } });
  await stage(runDir, 'review-gate', {
    inputs: { repos: prep.inputs.repos, upstream: { 'review-prep': entryPin(prep) } },
    engine: { artifacts: await reviewArtifacts(runDir), qaRequired: false },
  });
  write(packet, '{"changed":true}\n');
  const tampered = await inspectRun(runDir);
  assert.deepEqual(tampered.stages['review-prep'].staleReasons, ['ARTIFACT_CHANGED:packet.json']);
  assert.deepEqual(tampered.stages['review-gate'].staleReasons, ['UPSTREAM_CHANGED:review-prep']);
  write(packet, '{}\n');
  write(join(repo.dir, 'new.txt'), 'next\n');
  commit(repo.dir, 'Change after review');
  const moved = await inspectRun(runDir);
  assert.deepEqual(moved.stages['review-prep'].staleReasons, ['HEAD_CHANGED:app', 'UPSTREAM_CHANGED:build-gate']);
  assert.equal(moved.baseDrift, false);
  assert.match(computeNext(moved)[0], /ghostship build-gate --run /);
  const built = await buildCli(runDir);
  assert.match(built.next[0], /ghostship review prep --run .*--delta/);
});

test('base drift is separate and vanished refs or checkout produce unknown blockers', async (t) => {
  const { runDir, repo } = await runFixture(t);
  gitTest(repo.dir, 'branch', '-f', 'baseline', repo.head);
  const drift = statusVerdict(await inspectRun(runDir), 'status');
  assert.equal(drift.baseDrift, true);
  assert.equal(drift.stale, false);
  gitTest(repo.dir, 'branch', '-D', 'baseline');
  assert.equal((await cli(['status', '--run', runDir], 2)).blockers[0].code, 'BASE_REF_UNAVAILABLE');
  renameSync(repo.dir, repo.dir + '-moved');
  const missing = await cli(['status', '--run', runDir], 2);
  assert.equal(missing.block, true);
  assert.ok(['REPO_UNAVAILABLE', 'HEAD_UNAVAILABLE', 'BASE_REF_UNAVAILABLE'].includes(missing.blockers[0].code));
});
