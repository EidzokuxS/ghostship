import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { buildArgv, kitEnvironment } from '../lib/engine.mjs';
import { inspectRun } from '../lib/gate.mjs';
import { pathKey, readJson, runNode, sha256 } from '../lib/platform.mjs';
import { resolveAndPinKit } from '../lib/workspace.mjs';
import { briefSpec, buildCli, cli, commit, contractCli, contractSpec, criticSpec, fixture, frontHalf, gitTest,
  kitDirectory, repoFixture, root, write } from './helpers.mjs';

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
  assert.deepEqual(buildArgv('qa-prep', { ...ctx, options: {} }),
    ['qa-prep', '--no-update', '--packet', 'packet.json', '--out', 'new-attempt', '--project', 'layer',
      '--risks', 'risks.json', '--retest', 'prior.json']);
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
    const args = ['review', 'prep', '--run', started.run];
    assert.equal((await cli(args, 1)).blockers[0].code, 'STAGE_PREREQUISITE');
    await frontHalf(started.run, { writeSet: [{ ...briefSpec().writeSet[0], repo: 'app' }] });
    for (const flags of [['--delta'], ['--rebased-from', dir]]) {
      assert.equal((await cli([...args, ...flags], 1)).blockers[0].code, 'REVIEW_LINEAGE_REQUIRED');
    }
    prep = await cli(args);
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
  const run = started.run;
  assert.match(started.next[0], /ghostship brief/);
  assert.equal(prep.engine.stage, 'review-prep');
  assert.ok((await meta(prep)).includes('--no-update'));
  const description = (await meta(prep)).indexOf('--mr-desc');
  const promises = (await inspectRun(run)).latest.brief.engine.artifacts.promises;
  assert.equal((await meta(prep))[description + 1], promises.file);
  assert.deepEqual(prep.inputs.mrDesc, promises);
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
  const findings = packet.expectedPasses.map((pass, index) => ['--findings', write(join(run, 'inputs', pass + '.json'), {
    pass, packetId: packet.packetId, findings: index ? [] : [finding],
  })]).reverse().flat();
  const review = ['review', 'gate', '--run', run];
  const incomplete = await cli([...review, ...findings.slice(0, 2)], 2);
  assert.equal(incomplete.blockers[0].code, 'REVIEW_INCOMPLETE');
  assert.deepEqual(incomplete.blockers[0].missingPasses, packet.expectedPasses.slice(0, -1));
  const incompleteText = await runNode(join(root, 'cli.mjs'), [...review, ...findings.slice(0, 2)]);
  assert.equal(incompleteText.exitCode, 2);
  for (const id of incomplete.blockers[0].missingPasses) assert.ok(incompleteText.stdout.includes(id));
  assert.ok(!(await meta(incomplete)).includes('--no-update'));
  const invalidFindings = write(join(dir, 'invalid-findings.json'), { pass: 'not-an-expected-pass', findings: [] });
  const gateError = await cli([...review, '--findings', invalidFindings], 1);
  assert.equal(gateError.blockers[0].code, 'REVIEW_GATE_FAILED');
  assert.match(gateError.blockers[0].message, /name an expected pass.*See the attempt logs/);
  const pending = await cli([...review, ...findings], 2);
  assert.equal(pending.blockers[0].code, 'REVIEW_FILTER_REQUIRED');
  assert.ok(existsSync(pending.blockers[0].brief));
  assert.match(pending.next[0], /--filter /);
  const filter = write(join(run, 'inputs', 'filter.json'), [{ id: finding.id, verdict: 'KEEP' }]);
  const final = await cli([...review, ...findings, '--filter', filter]);
  assert.deepEqual(final.engine.submissions, Object.fromEntries(packet.expectedPasses.map((id) =>
    [id, join(run, 'inputs', id + '.json')])));
  assert.equal(final.inputs.findings.length, packet.expectedPasses.length);
  assert.equal(final.inputs.filter.file, filter);
  assert.equal(final.engine.undisposedOptional, 1, JSON.stringify(final));
  assert.equal(final.engine.qaRequired, true);
  assert.deepEqual(readFileSync(final.engine.artifacts.packet.file), readFileSync(prep.engine.artifacts.packet.file));
  write(join(final.engine.out, 'report.md'), '# Verification failed\n| Blocking | 99 |\n');
  const afterReportEdit = await cli(['status', '--run', run]);
  assert.equal(afterReportEdit.outcome, final.outcome);
  assert.deepEqual(afterReportEdit.next, final.next);

  const critical = await cli(['status', '--run', run, '--profile', 'critical', '--reason', 'Additional release risk.'], 1);
  assert.ok(critical.staleReasons.includes('PROFILE_ESCALATED'));
  assert.match(critical.next[0], /ghostship contract .*--critic/);
  const input = write(join(run, 'inputs', 'contract.json'), contractSpec({ repo: 'app', path: 'value.mjs', symbol: 'value' }));
  const contract = await contractCli(run, input, write(join(run, 'inputs', 'critic.json'), criticSpec(input)));
  assert.match(contract.next[0], /--filter .*--disposition /);
  assert.equal((await inspectRun(run)).stages['review-prep'].attempt, prep.attempt);
  const undisposed = await cli([...review, ...findings, '--filter', filter], 1);
  assert.equal(undisposed.blockers[0].code, 'CRITICAL_UNDISPOSED_OPTIONAL');
  const disposition = write(join(run, 'inputs', 'disposition.json'), [{ id: finding.id,
    disposition: 'wontfix', reason: 'The original contract specifies this numeric value.' }]);
  const disposed = await cli([...review, ...findings, '--filter', filter, '--disposition', disposition]);
  assert.equal(disposed.engine.undisposedOptional, 0);
  assert.equal(disposed.inputs.disposition.file, disposition);
  assert.match(disposed.next[0], /ghostship qa prep /);
  for (const [file, pin] of [[disposed.inputs.findings[0].file, 'findings'], [filter, 'filter'], [disposition, 'disposition']]) {
    const original = readFileSync(file);
    write(file, '{}\n');
    assert.ok((await cli(['status', '--run', run], 1)).staleReasons.includes('INPUT_CHANGED:' + pin));
    write(file, original);
  }

  const skipped = await cli(['verify', '--run', run, '--skip-qa', 'Explicit contract exercise'], 1);
  assert.equal(skipped.blockers[0].code, 'CRITICAL_QA_SKIPPED');
  assert.deepEqual(skipped.checks, [{ id: 'qa', status: 'SKIPPED' }]);
  assert.equal(existsSync(join(run, 'ship-receipt.json')), false);
  assert.ok(!(await meta(skipped)).includes('--no-update'));

  const qaPrep = ['qa', 'prep', '--run', run];
  assert.equal((await cli([...qaPrep, '--mr-desc', idea], 2)).blockers[0].code, 'CLI_USAGE');
  const invalidRisks = write(join(dir, 'invalid-risks.json'), 'invalid JSON\n');
  const prepError = await cli([...qaPrep, '--risks', invalidRisks], 1);
  assert.equal(prepError.blockers[0].code, 'QA_PREP_FAILED');
  assert.match(prepError.blockers[0].message, /JSON.*See the attempt logs/);
  const external = write(join(dir, 'qa-final.json'), {});
  assert.equal((await cli([...qaPrep, '--retest', external], 1)).blockers[0].code, 'QA_RETEST_MISMATCH');
  const charter = await cli(qaPrep);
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
  const failedCases = cases.map((entry, index) =>
    index === 0 ? { ...entry, status: 'FAIL', observed: 'Wrong value observed in the initial check' } : entry);
  const qaGate = ['qa', 'gate', '--run', run, '--results', results];
  write(results, { env: { revisions: qa.revisions }, cases: failedCases });
  assert.equal((await cli([...qaGate, '--prev', external], 1)).blockers[0].code, 'QA_RETEST_MISMATCH');
  const qaFailure = await cli(qaGate, 1);
  assert.equal((await readJson(qaFailure.engine.artifacts.qaFinal.file)).verdict, 'FAIL');
  assert.match(qaFailure.next[0], /ghostship qa prep .*--retest/);
  assert.equal((await cli(qaGate, 2)).blockers[0].code, 'QA_RETEST_CHARTER_REQUIRED');
  let previous = qaFailure.engine.artifacts.qaFinal.file;
  for (const round of [1, 2]) {
    const retest = await cli([...qaPrep, '--retest', previous]);
    assert.ok((await meta(retest)).includes('--retest'));
    assert.equal((await readJson(retest.engine.artifacts.charter.file)).retest.fixRound, round);
    assert.match(retest.next[0], /ghostship qa gate .*--prev/);
    const failure = await cli([...qaGate, '--prev', previous], 1);
    assert.equal((await readJson(failure.engine.artifacts.qaFinal.file)).verdict, 'FAIL');
    previous = failure.engine.artifacts.qaFinal.file;
  }
  const escalated = await cli([...qaPrep, '--retest', previous]);
  assert.equal(escalated.engine.escalated, true);
  assert.match(escalated.warnings[0], /^QA_RETEST_ESCALATED: fixRound > 2/);
  assert.equal((await readJson(escalated.engine.artifacts.charter.file)).retest.fixRound, 3);
  assert.match(escalated.next[0], /ghostship qa gate .*--prev .*--escalate/);
  write(results, { env: { revisions: qa.revisions }, cases });
  const qaPass = await cli([...qaGate, '--prev', previous, '--escalate']);
  assert.ok((await meta(qaPass)).includes('--prev'));
  const qaResult = await readJson(qaPass.engine.artifacts.qaFinal.file);
  assert.equal(qaResult.verdict, 'PASS');
  assert.equal(qaResult.escalated, true);
  assert.equal(qaResult.previousQaSha256, sha256(readFileSync(previous)));
  const verified = await cli(['verify', '--run', run, '--qa-run', dirname(qaPass.engine.artifacts.qaFinal.file)]);
  assert.equal(verified.inputs.upstream.contract.attempt, contract.attempt);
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

  const waiting = await cli([...review, ...findings], 2);
  assert.equal(waiting.blockers[0].code, 'REVIEW_FILTER_REQUIRED');
  assert.equal(waiting.engine.artifacts.reviewFinal, undefined);
  const previousReview = dirname(disposed.engine.artifacts.reviewFinal.file);
  const priorArgs = ['review', 'prep', '--run', run];
  const externalReview = join(dir, 'external-review');
  for (const name of ['final.json', 'packet.json']) {
    write(join(externalReview, name), readFileSync(join(previousReview, name)));
  }
  for (const flags of [['--delta', '--prior', externalReview], ['--rebased-from', externalReview]]) {
    assert.equal((await cli([...priorArgs, ...flags], 1)).blockers[0].code, 'REVIEW_LINEAGE_MISMATCH');
  }
  for (const pin of [disposed.engine.artifacts.reviewFinal, disposed.engine.artifacts.packet]) {
    const original = readFileSync(pin.file);
    write(pin.file, '{}\n');
    assert.equal((await cli([...priorArgs, '--delta'], 1)).blockers[0].code, 'REVIEW_LINEAGE_CHANGED');
    write(pin.file, original);
  }
  write(join(app.dir, 'value.mjs'), 'export const value = 3;\n');
  const deltaHead = commit(app.dir, 'Follow-up change');
  await cli(['status', '--run', run], 1);
  assert.match((await buildCli(run)).next[0], /--delta/);
  const delta = await cli(['review', 'prep', '--run', run, '--delta']);
  const followup = await readJson(delta.engine.artifacts.packet.file);
  assert.equal(followup.lineage.parentPacketId, packet.packetId);
  assert.deepEqual(followup.repos.map(({ baseSha, headSha }) => [baseSha, headSha]),
    [[app.head, deltaHead], [companion.head, companion.head]]);

  gitTest(app.dir, 'switch', 'baseline');
  write(join(app.dir, 'target.txt'), 'Independent target change\n');
  const newBase = commit(app.dir, 'Advance target');
  gitTest(app.dir, 'switch', 'main');
  gitTest(app.dir, 'rebase', 'baseline');
  const rebasedHead = gitTest(app.dir, 'rev-parse', 'HEAD');
  assert.match((await buildCli(run)).next[0], /--rebased-from/);
  const rebased = await cli([...priorArgs, '--rebased-from', previousReview]);
  assert.equal(pathKey((await meta(rebased)).at(-1)), pathKey(previousReview));
  const rebasePacket = await readJson(rebased.engine.artifacts.packet.file);
  assert.ok(rebasePacket.rebaseContext);
  assert.deepEqual(rebasePacket.repos.map(({ baseSha, headSha }) => [baseSha, headSha]),
    [[newBase, rebasedHead], [companion.head, companion.head]]);
  await gatePacket(run, rebasePacket);
  const same = await buildCli(run);
  assert.equal(same.baseDrift, true);
  assert.match(same.next[0], /ghostship review prep/);
  assert.doesNotMatch(same.next[0], /--delta|--rebased-from/);
  write(join(app.dir, 'value.mjs'), 'export const value = 4;\n');
  commit(app.dir, 'Change the head after the new base was reviewed');
  assert.match((await buildCli(run)).next[0], /--delta/);
});

test('pinned Kit changes block before execution, and successful exit cannot replace a packet', async (t) => {
  const dir = fixture(t);
  const kit = repoFixture(join(dir, 'kit')).dir;
  write(join(kit, 'cli.mjs'), 'console.log("AI Review Kit v2.6.4");\n');
  commit(kit, 'Fake Kit accepts help without doing work');
  const repo = repoFixture(join(dir, 'app'));
  const idea = write(join(dir, 'idea.md'), 'test\n');
  const start = await cli(['start', '--workspace', dir, '--idea', idea, '--repo', repo.spec, '--kit', kit]);
  await frontHalf(start.run);
  const invalid = await cli(['review', 'prep', '--run', start.run], 2);
  assert.equal(invalid.blockers[0].code, 'INVALID_PACKET');
  write(join(kit, 'cli.mjs'), 'throw new Error("changed");\n');
  const dirty = await cli(['review', 'prep', '--run', start.run], 1);
  assert.equal(dirty.blockers[0].code, 'KIT_DIRTY');
  commit(kit, 'Change the pinned revision');
  const changed = await cli(['review', 'prep', '--run', start.run], 1);
  assert.equal(changed.blockers[0].code, 'KIT_SHA_CHANGED');
});

async function gatePacket(run, packet, finding) {
  const findings = packet.expectedPasses.flatMap((pass, index) => ['--findings',
    write(join(run, 'inputs', packet.packetId + '-' + pass + '.json'), { pass, findings: !index && finding ? [finding] : [] })]);
  const filter = finding ? ['--filter', write(join(run, 'inputs', 'filter.json'), [{ id: finding.id, verdict: 'KEEP' }])] : [];
  return cli(['review', 'gate', '--run', run, ...findings, ...filter], finding ? 1 : 0);
}

async function reviewFixture(dir, repo, { layer, finding, writeSet } = {}) {
  const idea = write(join(dir, 'idea.md'), 'Check the revised value.\n');
  const { run } = await cli(['start', '--workspace', dir, '--idea', idea, '--kit', kitDir, '--repo', repo.spec,
    ...(layer ? ['--project', layer] : [])]);
  await frontHalf(run, writeSet && { writeSet });
  const started = await cli(['review', 'prep', '--run', run]);
  const packet = await readJson(started.engine.artifacts.packet.file);
  const review = await gatePacket(run, packet, finding);
  return { run, packet, review };
}

test('QA stays required for binary production files and a later docs-only delta', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'app'));
  gitTest(repo.dir, 'branch', '-f', 'baseline', repo.head);
  write(join(repo.dir, 'asset.png'), Buffer.from([0, 1, 2, 3]));
  commit(repo.dir, 'Add a binary production asset');
  const layer = join(dir, 'layer');
  write(join(layer, 'project.json'), { qa: { docRef: 'check.md' } });
  const { run, packet, review } = await reviewFixture(dir, repo, { layer, writeSet: [
    ...briefSpec().writeSet, { path: 'asset.png', action: 'create', kind: 'production' },
  ] });
  assert.equal(packet.prodChangedLines, 0);
  assert.equal(packet.prodChangedFiles, 1);
  assert.equal(review.engine.qaRequired, true);

  write(join(repo.dir, 'value.mjs'), 'export const value = 3;\n');
  commit(repo.dir, 'Update production value');
  await buildCli(run);
  const delta = ['review', 'prep', '--run', run, '--delta'];
  const first = await cli(delta);
  const firstPacket = await readJson(first.engine.artifacts.packet.file);
  assert.ok(firstPacket.prodChangedLines > 0);
  await gatePacket(run, firstPacket);

  write(join(repo.dir, 'README.md'), 'The fixture exports 3.\n');
  commit(repo.dir, 'Document fixture behavior');
  await buildCli(run);
  const second = await cli(delta);
  const secondPacket = await readJson(second.engine.artifacts.packet.file);
  assert.equal(secondPacket.prodChangedLines, 0);
  assert.equal(secondPacket.prodChangedFiles, 0);
  assert.equal(secondPacket.lineage.rootProdLines, 0);
  assert.ok(secondPacket.lineage.cumulativeFixLines > 0);
  assert.equal((await gatePacket(run, secondPacket)).engine.qaRequired, true);
});

test('verify exit 1 is deterministic, and a waiver loses attestation when edited or removed', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'app'));
  const finding = {
    id: 'value-contract', repo: 'app', file: 'value.mjs', line: 1, class: 'entry_contract', severity: 'P1',
    title: 'The exported value changed', trigger: 'Read the exported value from a caller expecting 1.',
    baseVsHead: 'The base exports 1 while the head exports 2.', evidence: 'The exported value is 2.',
    recommendationText: 'Keep 1 for callers that depend on the old contract.',
  };
  const { run, review } = await reviewFixture(dir, repo, { finding });
  assert.equal(review.blockers[0].code, 'REVIEW_BLOCKING');
  assert.match(review.next[0], /ghostship build-gate .* then ghostship review prep .*--delta/);
  assert.match(review.next[1], /ghostship verify .*--waiver/);
  const waiver = join(dir, 'waiver.json');
  const decision = { findingId: finding.id, repo: 'app', headSha: repo.head, reason: 'Release owner accepted the fixture change.' };
  const verify = ['verify', '--run', run, '--waiver', waiver];
  write(waiver, { ...decision, headSha: repo.base });
  const failed = await cli(verify, 1);
  assert.equal(failed.outcome, 'fail');
  assert.equal(failed.engine.exitCode, 1);
  assert.equal(failed.blockers[0].code, 'VERIFY_FAILED');
  assert.match(failed.blockers[0].message, /Unwaived blocking findings/);
  assert.ok(!existsSync(join(run, 'ship-receipt.json')));
  write(waiver, decision);
  const verified = await cli(verify);
  assert.equal(verified.inputs.waiver.sha256, sha256(readFileSync(waiver)));
  assert.deepEqual(verified.inputs.reviewFinal, review.engine.artifacts.reviewFinal);
  await cli(['status', '--run', run]);
  write(waiver, { ...decision, reason: 'Approval was edited.' });
  assert.ok((await cli(['status', '--run', run], 1)).staleReasons.includes('INPUT_CHANGED:waiver'));
  unlinkSync(waiver);
  assert.ok((await cli(['status', '--run', run], 1)).staleReasons.includes('INPUT_CHANGED:waiver'));
});

test('QA-only visual scope blocks skip and verified screenshots and approvals remain pinned', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'app'));
  const layer = join(dir, 'layer');
  write(join(layer, 'project.json'), {
    schemaVersion: 2, repos: { app: repo.dir },
    qa: {
      visual: { uiFilePatterns: ['\\.css$'], requireUserApproval: 'always' },
      stands: [{ id: 'ui', repos: ['app'], surface: 'ui', start: 'Open the fixture.' }],
    },
  });
  const { run, review } = await reviewFixture(dir, repo, { layer });
  const verify = ['verify', '--run', run];
  const skip = [...verify, '--skip-qa', 'Temporary fixture exemption'];
  await cli(skip);
  const receiptPath = join(run, 'ship-receipt.json');
  const skippedReceipt = readFileSync(receiptPath);
  const reviewRisks = await readJson(review.engine.artifacts.risks.file);
  const risks = write(join(dir, 'risks.json'), { ...reviewRisks, visualRequirements: { screenshotsRequired: true } });
  const charterArgs = ['qa', 'prep', '--run', run, '--risks', risks];
  const charter = await cli(charterArgs);
  const qa = await readJson(charter.engine.artifacts.charter.file);
  const log = write(join(dir, 'ui.log'), 'The fixture displayed the saved value and rendered a validation message.\n');
  const cases = qa.families.map(({ id }) => ({
    id, family: id, repos: ['app'], status: 'PASS', evidence: 'live_ui',
    expectedSource: { kind: 'requirement', ref: 'Fixture acceptance' },
    expected: 'The saved value is displayed and invalid input shows a message.',
    observed: 'The saved value was displayed and a validation message appeared.',
    artifact: log, trigger: 'real-trigger', mocks: [], unmocked: true,
    ...(id === 'F0_user_journey' && { session: 'one-tab', steps: [
      { action: 'Open fixture', observed: 'The fixture opened.' },
      { action: 'Read the value', observed: 'The saved value was displayed.' },
      { action: 'Enter an invalid value', observed: 'A validation message appeared.' },
    ] }),
  }));
  const results = write(join(dir, 'results.json'), { env: { revisions: qa.revisions }, cases });
  const gate = ['qa', 'gate', '--run', run, '--results', results];
  const incomplete = await cli(gate, 2);
  let previous = incomplete.engine.artifacts.qaFinal.file;
  assert.equal((await readJson(previous)).verdict, 'INCOMPLETE');
  assert.equal((await cli(skip, 1)).blockers[0].code, 'VISUAL_QA_REQUIRED');
  assert.deepEqual(readFileSync(receiptPath), skippedReceipt);
  assert.ok((await cli(['status', '--run', run], 1)).staleReasons.includes('VISUAL_QA_CHANGED'));

  await cli([...charterArgs, '--retest', previous]);
  const failedCases = cases.map((entry, index) => index ? entry : { ...entry, status: 'FAIL' });
  write(results, { env: { revisions: qa.revisions }, cases: failedCases });
  const failed = await cli([...gate, '--prev', previous], 1);
  previous = failed.engine.artifacts.qaFinal.file;
  assert.equal((await readJson(previous)).verdict, 'FAIL');
  assert.equal((await cli(skip, 1)).blockers[0].code, 'VISUAL_QA_REQUIRED');

  await cli([...charterArgs, '--retest', previous]);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==',
    'base64');
  const media = write(join(dir, 'fixture.png'), png);
  write(results, { env: { revisions: qa.revisions }, cases, visualArtifacts: [
    { kind: 'screenshot', repo: 'app', path: media, state: 'Value shown', viewport: '1280x720', caseId: cases[0].id },
  ] });
  const passed = await cli([...gate, '--prev', previous]);
  const qaFile = passed.engine.artifacts.qaFinal.file;
  const final = await readJson(qaFile);
  assert.equal(final.verdict, 'PASS');
  assert.equal(passed.inputs.results.sha256, sha256(readFileSync(results)));
  const originalResults = readFileSync(results);
  write(results, '{}\n');
  assert.ok((await inspectRun(run)).stages['qa-gate'].staleReasons.includes('INPUT_CHANGED:results'));
  write(results, originalResults);
  const approval = {
    approved: true, shownInline: true, revisions: final.revisions,
    artifacts: final.visualArtifacts.map(({ kind, repo, sha256 }) => ({ kind, repo, sha256 })),
    note: 'Approved the visible fixture value and validation state.',
  };
  const defaultApproval = write(join(dirname(qaFile), 'visual-approval.json'), approval);
  const verified = await cli(verify);
  assert.equal(pathKey(verified.inputs.visualApproval.file), pathKey(defaultApproval));
  assert.deepEqual(verified.inputs.visualMedia, [{ file: final.visualArtifacts[0].path, sha256: sha256(png) }]);
  unlinkSync(defaultApproval);
  const status = ['status', '--run', run];
  assert.ok((await cli(status, 1)).staleReasons.includes('INPUT_CHANGED:visualApproval'));

  const explicitApproval = write(join(dir, 'approved.json'), approval);
  await cli([...verify, '--visual-approval', explicitApproval]);
  for (const [file, changed, reason] of [[explicitApproval, { ...approval, note: 'Edited' }, 'visualApproval'],
    [media, Buffer.from('edited'), 'visualMedia']]) {
    const original = readFileSync(file);
    write(file, changed);
    assert.ok((await cli(status, 1)).staleReasons.includes('INPUT_CHANGED:' + reason));
    unlinkSync(file);
    assert.ok((await cli(status, 1)).staleReasons.includes('INPUT_CHANGED:' + reason));
    write(file, original);
    await cli(status);
  }
});
