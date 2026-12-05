import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { buildArgv, kitEnvironment } from '../lib/engine.mjs';
import { readJson, runNode, sha256 } from '../lib/platform.mjs';
import { resolveAndPinKit } from '../lib/workspace.mjs';
import { cli, commit, fixture, gitTest, kitDirectory, repoFixture, write } from './helpers.mjs';

const kitDir = kitDirectory();

function markerState() {
  const marker = join(kitDir, '.update-check');
  return existsSync(marker) ? [statSync(marker).mtimeMs, sha256(readFileSync(marker))] : null;
}

async function meta(verdict) {
  const result = await readJson(verdict.engine.logs.meta);
  assert.ok(existsSync(verdict.engine.logs.stdout));
  assert.ok(existsSync(verdict.engine.logs.stderr));
  return result.argv;
}

test('builders match the separate Kit command contracts', () => {
  const ctx = {
    repos: [{ root: 'C:/repo with spaces', baseSha: 'base', headSha: 'head' }],
    out: 'new-attempt', project: 'layer', packet: 'packet.json', risks: 'risks.json',
    charter: 'charter.json', previous: 'prior.json', reviewDir: 'review', qaDir: 'qa',
  };
  assert.deepEqual(buildArgv('review-prep', {
    ...ctx, options: { delta: true, model: 'model', 'mr-desc': 'description', prior: 'review',
      escalate: 'reason', 'force-system': true, 'allow-large': true },
  }), ['prep', '--no-update', '--out', 'new-attempt', '--range', 'C:/repo with spaces:base..head',
    '--project', 'layer', '--model', 'model', '--mr-desc', 'description', '--delta', '--prior', 'review',
    '--escalate', 'reason', '--force-system', '--allow-large']);
  assert.ok(buildArgv('review-prep', { ...ctx, options: { 'rebased-from': 'old-review' } }).includes('--rebased-from'));
  assert.deepEqual(buildArgv('review-gate', { ...ctx, options: { findings: ['a', 'b'], filter: 'f', disposition: 'd' } }),
    ['gate', '--packet', 'packet.json', '--out', 'new-attempt', '--findings', 'a', '--findings', 'b', '--filter', 'f', '--disposition', 'd']);
  assert.deepEqual(buildArgv('qa-prep', { ...ctx, options: { 'mr-desc': 'd' } }),
    ['qa-prep', '--no-update', '--packet', 'packet.json', '--out', 'new-attempt', '--project', 'layer',
      '--risks', 'risks.json', '--retest', 'prior.json', '--mr-desc', 'd']);
  assert.deepEqual(buildArgv('qa-gate', { ...ctx, options: { results: 'r', escalate: true } }),
    ['qa-gate', '--packet', 'packet.json', '--results', 'r', '--out', 'new-attempt', '--charter', 'charter.json',
      '--project', 'layer', '--risks', 'risks.json', '--prev', 'prior.json', '--escalate']);
  assert.deepEqual(buildArgv('verify', { ...ctx, options: { waiver: 'w', 'visual-approval': 'v' } }),
    ['verify', '--run', 'review', '--range', 'C:/repo with spaces:base..head', '--project', 'layer',
      '--qa-run', 'qa', '--waiver', 'w', '--visual-approval', 'v']);
  assert.throws(() => buildArgv('verify', { ...ctx, options: { 'skip-qa': 'reason' } }), { code: 'CONFLICTING_QA_FLAGS' });
});

test('the adapter environment disables the real Kit updater in a plain Node child', async (t) => {
  const dir = fixture(t);
  const before = markerState();
  const env = kitEnvironment([{ id: 'public-alias', kitId: 'kit.alias', root: dir }]);
  assert.equal(env.AI_REVIEW_KIT_AUTO_UPDATE, '0');
  assert.equal(env.AI_REVIEW_REPO_PUBLIC_ALIAS, dir);
  assert.equal(env.AI_REVIEW_REPO_KIT_ALIAS, dir);
  const script = write(join(dir, 'probe.mjs'), [
    'import { autoUpdate } from ' + JSON.stringify(pathToFileURL(join(kitDir, 'lib', 'update.mjs')).href) + ';',
    'if (process.env.NODE_TEST_CONTEXT) throw new Error("test context leaked");',
    'console.log(Boolean(await autoUpdate({})));',
  ].join('\n'));
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const result = await runNode(script, [], { env });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'false');
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
  assert.deepEqual(markerState(), before);
});

test('real Kit review, critical re-gating, QA failure and retest, and bundle verification', async (t) => {
  const dir = fixture(t);
  const pin = await resolveAndPinKit({ kitFlag: kitDir });
  assert.match(pin.sha, /^[a-f0-9]{40}$/);
  assert.equal(pin.sha, gitTest(kitDir, 'rev-parse', 'HEAD'));
  assert.equal(gitTest(kitDir, 'status', '--porcelain'), '');
  const [major, minor, patch] = pin.version.split('.').map(Number);
  assert.ok(major > 2 || major === 2 && (minor > 6 || minor === 6 && patch >= 4));
  const marker = markerState();
  const app = repoFixture(join(dir, 'app @ workspace'));
  const companion = repoFixture(join(dir, 'peer'));
  gitTest(companion.dir, 'branch', '-f', 'baseline', companion.head);
  const indexes = [app, companion].map(({ dir }) => sha256(readFileSync(join(dir, '.git', 'index'))));
  const layer = join(dir, 'layer');
  write(join(layer, 'project.json'), {
    schemaVersion: 2, repos: { application: app.dir, peer: companion.dir }, qa: { docRef: 'acceptance.md' },
    branchPairs: { testing: { application: 'baseline' } },
  });
  write(join(layer, 'acceptance.md'), 'Expected: stored value 2. Invalid input is rejected.\n');
  const idea = write(join(dir, 'idea.md'), 'Return the updated value.\n');
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  let started;
  let prep;
  try {
    started = await cli(['start', '--workspace', dir, '--idea', idea, '--project', layer, '--kit', kitDir,
      '--repo', app.spec, '--repo', 'peer=' + companion.dir + '@baseline', '--profile', 'quick']);
    prep = await cli(['review', 'prep', '--run', started.run]);
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
  const run = started.run;
  assert.match(started.next[0], /ghostship review prep/);
  assert.equal(prep.engine.stage, 'review-prep');
  assert.ok((await meta(prep)).includes('--no-update'));
  const packet = await readJson(prep.engine.artifacts.packet.file);
  assert.equal(packet.kitSha, pin.sha);
  assert.deepEqual(packet.repos.map(({ id }) => id), ['application', 'peer']);
  assert.equal(packet.repos[0].targetHint.environment, 'testing');
  assert.ok(packet.expectedPasses.length >= 2, JSON.stringify(packet.expectedPasses));

  const finding = {
    id: 'optional-note', repo: 'application', file: 'value.mjs', line: 1, class: 'entry_contract', severity: 'P2',
    title: 'The result uses an unnamed value', baseVsHead: 'The exported constant changed from 1 to 2.',
    evidence: 'The first line exports 2 directly.', trigger: 'Read the exported value.',
    recommendationText: 'Name the value when adding its next consumer.',
  };
  const findings = packet.expectedPasses.flatMap((pass, index) => ['--findings', write(join(run, 'inputs', pass + '.json'), {
    pass, packetId: packet.packetId, findings: index ? [] : [finding],
  })]);
  const review = ['review', 'gate', '--run', run];
  const incomplete = await cli([...review, ...findings.slice(0, 2)], 2);
  assert.equal(incomplete.blockers[0].code, 'REVIEW_INCOMPLETE');
  assert.deepEqual(incomplete.blockers[0].missingPasses, packet.expectedPasses.slice(1));
  assert.ok(!(await meta(incomplete)).includes('--no-update'));
  const pending = await cli([...review, ...findings], 2);
  assert.equal(pending.blockers[0].code, 'REVIEW_FILTER_REQUIRED');
  assert.ok(existsSync(pending.blockers[0].brief));
  assert.match(pending.next[0], /--filter /);
  const filter = write(join(run, 'inputs', 'filter.json'), [{ id: finding.id, verdict: 'KEEP' }]);
  const final = await cli([...review, ...findings, '--filter', filter]);
  assert.equal(final.engine.undisposedOptional, 1, JSON.stringify(final));
  assert.equal(final.engine.qaRequired, true);
  assert.deepEqual(readFileSync(final.engine.artifacts.packet.file), readFileSync(prep.engine.artifacts.packet.file));
  write(join(final.engine.out, 'report.md'), '# Verification failed\n| Blocking | 99 |\n');
  const afterReportEdit = await cli(['status', '--run', run]);
  assert.equal(afterReportEdit.outcome, final.outcome);
  assert.deepEqual(afterReportEdit.next, final.next);

  const critical = await cli(['status', '--run', run, '--profile', 'critical', '--reason', 'Additional release risk.'], 1);
  assert.ok(critical.staleReasons.includes('PROFILE_ESCALATED'));
  assert.match(critical.next[0], /--filter .*--disposition /);
  const undisposed = await cli([...review, ...findings, '--filter', filter], 1);
  assert.equal(undisposed.blockers[0].code, 'CRITICAL_UNDISPOSED_OPTIONAL');
  const disposition = write(join(run, 'inputs', 'disposition.json'), [{ id: finding.id,
    disposition: 'wontfix', reason: 'The original contract specifies this numeric value.' }]);
  const disposed = await cli([...review, ...findings, '--filter', filter, '--disposition', disposition]);
  assert.equal(disposed.engine.undisposedOptional, 0);
  assert.match(disposed.next[0], /ghostship qa prep /);

  const skipped = await cli(['verify', '--run', run, '--skip-qa', 'Explicit contract exercise'], 1);
  assert.equal(skipped.blockers[0].code, 'CRITICAL_QA_SKIPPED');
  assert.deepEqual(skipped.checks, [{ id: 'qa', status: 'SKIPPED' }]);
  assert.equal(existsSync(join(run, 'ship-receipt.json')), false);
  assert.ok(!(await meta(skipped)).includes('--no-update'));

  const charter = await cli(['qa', 'prep', '--run', run]);
  assert.ok((await meta(charter)).includes('--no-update'));
  const qa = await readJson(charter.engine.artifacts.charter.file);
  const script = write(join(dir, 'observe.mjs'), [
    'import { value } from ' + JSON.stringify(pathToFileURL(join(app.dir, 'value.mjs')).href) + ';',
    'import { value as peer } from ' + JSON.stringify(pathToFileURL(join(companion.dir, 'value.mjs')).href) + ';',
    'console.log(process.argv[2] === "bad" ? "Invalid input was rejected" : "App value " + value + ", peer value " + peer);',
  ].join('\n'));
  const observed = (await runNode(script, [])).stdout.trim();
  const negative = (await runNode(script, ['bad'])).stdout.trim();
  assert.equal(observed, 'App value 2, peer value 2');
  assert.equal(negative, 'Invalid input was rejected');
  const log = write(join(run, 'inputs', 'journey.log'), observed + '\n' + negative + '\n');
  const ids = ['application', 'peer'];
  const cases = qa.families.map(({ id }) => ({
    id, family: id, repos: id === 'F7_unmocked_seam' ? ids : ['application'],
    status: 'PASS', evidence: 'live_process', expectedSource: { kind: 'requirement', ref: 'Layer 2 acceptance.md' },
    expected: id === 'F2_negative_fallback' ? negative : observed,
    observed: id === 'F2_negative_fallback' ? negative : observed,
    action: 'Run the fixture entry point for ' + id, artifact: log, trigger: 'real-trigger', mocks: [],
    ...(id === 'F0_user_journey' && { session: 'fixture-client', steps: [
      { action: 'Launch fixture', observed: 'Modules loaded' }, { action: 'Read value', observed },
      { action: 'Run with invalid input', observed: negative },
    ] }),
  }));
  const results = join(run, 'inputs', 'qa-results.json');
  write(results, { env: { revisions: qa.revisions }, cases: cases.map((entry, index) =>
    index === 0 ? { ...entry, status: 'FAIL', observed: 'Wrong value observed in the initial check' } : entry) });
  const qaFailure = await cli(['qa', 'gate', '--run', run, '--results', results], 1);
  assert.equal((await readJson(qaFailure.engine.artifacts.qaFinal.file)).verdict, 'FAIL');
  assert.match(qaFailure.next[0], /ghostship qa prep .*--retest/);
  assert.equal((await cli(['qa', 'gate', '--run', run, '--results', results], 2)).blockers[0].code, 'QA_RETEST_CHARTER_REQUIRED');
  const previous = qaFailure.engine.artifacts.qaFinal.file;
  const retest = await cli(['qa', 'prep', '--run', run, '--retest', previous]);
  assert.ok((await meta(retest)).includes('--retest'));
  assert.equal((await readJson(retest.engine.artifacts.charter.file)).retest.fixRound, 1);
  assert.match(retest.next[0], /ghostship qa gate .*--prev/);
  write(results, { env: { revisions: qa.revisions }, cases });
  const qaPass = await cli(['qa', 'gate', '--run', run, '--results', results, '--prev', previous]);
  assert.ok((await meta(qaPass)).includes('--prev'));
  const qaResult = await readJson(qaPass.engine.artifacts.qaFinal.file);
  assert.equal(qaResult.verdict, 'PASS');
  assert.equal(qaResult.previousQaSha256, sha256(readFileSync(previous)));
  const verified = await cli(['verify', '--run', run, '--qa-run', dirname(qaPass.engine.artifacts.qaFinal.file)]);
  const argv = await meta(verified);
  assert.ok(argv.includes('--qa-run'));
  assert.ok(!argv.includes('--no-update'));
  assert.equal(argv.filter((arg) => arg === '--range').length, 2);
  const receipt = await readJson(join(run, 'ship-receipt.json'));
  assert.equal(receipt.packetId, packet.packetId);
  assert.equal(receipt.qa.status, 'PASS');
  assert.deepEqual(receipt.repos.map(({ id, headSha }) => [id, headSha]), [['application', app.head], ['peer', companion.head]]);
  assert.deepEqual(verified.next, []);
  assert.deepEqual((await cli(['status', '--run', run])).next, []);
  assert.deepEqual([app, companion].map(({ dir }) => sha256(readFileSync(join(dir, '.git', 'index')))), indexes);
  assert.deepEqual(markerState(), marker);

  write(join(app.dir, 'value.mjs'), 'export const value = 3;\n');
  const deltaHead = commit(app.dir, 'Follow-up change');
  await cli(['status', '--run', run], 1);
  const delta = await cli(['review', 'prep', '--run', run, '--delta']);
  const followup = await readJson(delta.engine.artifacts.packet.file);
  assert.equal(followup.lineage.parentPacketId, packet.packetId);
  assert.deepEqual(followup.repos.map(({ baseSha, headSha }) => [baseSha, headSha]),
    [[app.head, deltaHead], [companion.head, companion.head]]);
});

test('pinned Kit changes block before execution, and successful exit cannot replace a packet', async (t) => {
  const dir = fixture(t);
  const kit = repoFixture(join(dir, 'kit')).dir;
  write(join(kit, 'cli.mjs'), 'console.log("AI Review Kit v2.6.4");\n');
  commit(kit, 'Fake Kit accepts help without doing work');
  const repo = repoFixture(join(dir, 'app'));
  const idea = write(join(dir, 'idea.md'), 'test\n');
  const start = await cli(['start', '--workspace', dir, '--idea', idea, '--repo', repo.spec, '--kit', kit]);
  const invalid = await cli(['review', 'prep', '--run', start.run], 2);
  assert.equal(invalid.blockers[0].code, 'INVALID_PACKET');
  write(join(kit, 'cli.mjs'), 'throw new Error("changed");\n');
  const dirty = await cli(['review', 'prep', '--run', start.run], 1);
  assert.equal(dirty.blockers[0].code, 'KIT_DIRTY');
  commit(kit, 'Change the pinned revision');
  const changed = await cli(['review', 'prep', '--run', start.run], 1);
  assert.equal(changed.blockers[0].code, 'KIT_SHA_CHANGED');
});
