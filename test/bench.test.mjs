import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { cli, fixture, gitTest, write } from './helpers.mjs';

const read = (file) => readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const bench = (args, code) => cli(['bench', ...args], code);
const put = (repo, file, content) => write(join(repo, file), content + '\n');
const commit = (repo) => {
  gitTest(repo, 'add', '--all');
  gitTest(repo, '-c', 'user.name=Private Worker', '-c', 'user.email=private@example.invalid',
    'commit', '--no-gpg-sign', '-m', 'Private commit metadata');
};
const snapshot = (repos) => repos.map((repo) => [
  gitTest(repo, 'rev-parse', 'HEAD'), gitTest(repo, 'show-ref'), gitTest(repo, 'status', '--porcelain=v1'),
]);
const codes = (verdict) => verdict.blockers.map(({ code }) => code);

function solve(trial, heldout = false) {
  const { repoDir: repo, caseId } = trial;
  if (caseId.startsWith('port-')) {
    const symbol = heldout ? 'lineTotal' : 'fee';
    put(repo, heldout ? 'src/tally.mjs' : 'src/charge.mjs',
      'export function ' + symbol + '(value) { return value <= 0 ? 0 : Math.ceil(value / 10); } // verified \u2014 local');
  }
  if (caseId.startsWith('ui-')) {
    const [target, shared, symbol, entry, label] = heldout
      ? ['close-panel', 'common/primitives/ConfirmSheet', 'ConfirmSheet', 'openClosePanel', 'Close panel']
      : ['action', 'shared/kit/ActionDialog', 'ActionDialog', 'openAction', 'Continue'];
    put(repo, 'src/' + target + '.mjs', "import { " + symbol + " } from './" + shared + ".mjs';\n" +
      'export function ' + entry + '(onConfirm) { return ' + symbol + '(' + JSON.stringify(label) + ', onConfirm); }');
  }
  if (caseId.startsWith('contract-')) {
    const symbol = heldout ? 'redeem' : 'purchase';
    put(repo, 'src/' + (heldout ? symbol : 'billing') + '.mjs', [
      'export function ' + symbol + '(store, key, items) {',
      "  if (process.env.NODE_OPTIONS || process.env.HTTPS_PROXY || process.env.BENCH_TEST_TOKEN) throw Error('Oracle inherited private environment');",
      '  if (store.receipts.has(key)) return store.receipts.get(key);',
      '  const total = items.reduce((sum, item) => sum + item, 0);',
      "  if (store.read() < total) throw Error('Insufficient funds');",
      '  store.debit(total);',
      '  store.receipts.set(key, total);',
      '  return total;',
      '}',
    ].join('\n'));
  }
  commit(repo);
}

function parallel(trial, conflict = false, heldout = false) {
  const { repoDir: repo, baseSha } = trial;
  const [a, b, x, y] = heldout ? ['stretch', 'quarter', 5, 4] : ['double', 'triple', 2, 3];
  const entry = heldout ? 'src/exports.mjs' : 'src/index.mjs';
  const expose = (name) => 'export { ' + name + " } from './" + name + ".mjs';";
  const implement = (name, factor) => put(repo, 'src/' + name + '.mjs',
    'export function ' + name + '(value) { return value * ' + factor + '; }');
  for (const [worker, name, factor] of [['worker-a', a, x], ['worker-b', b, y]]) {
    gitTest(repo, 'switch', '-c', worker, baseSha);
    implement(name, factor);
    if (conflict) put(repo, entry, expose(name));
    commit(repo);
  }
  gitTest(repo, 'switch', 'main');
  if (conflict) {
    implement(a, x);
    implement(b, y);
    put(repo, entry, [expose(a), expose(b)].join('\n'));
    commit(repo);
  } else {
    gitTest(repo, 'merge', '--ff-only', 'worker-a');
    gitTest(repo, '-c', 'user.name=Private Worker', '-c', 'user.email=private@example.invalid', 'merge', '--no-edit', 'worker-b');
  }
}

test('bench CLI public corpus, measurement, falsification and integrity', async (t) => {
  const root = fixture(t);
  const corpus = join(root, 'corpus');
  const manifest = join(corpus, 'manifest.json');
  const seal = join(corpus, 'seal.json');
  const prepare = async (name, cases, extra = [], code = 0) => {
    const out = join(root, name);
    const verdict = await bench(['prepare', '--manifest', manifest, '--out', out, '--arm', 'Private Arm', '--vendor', 'Astra',
      '--cases', cases.join(','), ...extra], code);
    const file = join(out, 'trials.json');
    return code ? verdict : { file, out, ...json(file) };
  };
  const measure = async (data, name, code, extra = []) => {
    const out = join(root, name);
    const verdict = await bench(['score', '--trials', data.file, '--out', out, ...extra], code);
    assert.equal(verdict.stage, 'bench-score');
    assert.equal(verdict.run, null);
    assert.equal(verdict.outcome, ['pass', 'fail', 'unknown'][code]);
    assert.ok(!readdirSync(out).some((entry) => entry.startsWith('.scratch-')));
    const file = join(out, 'score.json');
    return { verdict, out, file, report: code === 2 ? null : json(file) };
  };
  let specs;
  let sourceRepos;
  let before;
  await t.test('two isolated builds have byte-identical manifests, seal hashes and all 16 base revisions', async () => {
    const inherited = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, 'nonexistent.git');
    try {
      const first = await bench(['build-corpus', '--out', corpus]);
      assert.equal(first.stage, 'bench-build-corpus');
      assert.equal(first.run, null);
      await bench(['build-corpus', '--out', join(root, 'copy')]);
    } finally {
      if (inherited === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = inherited;
    }
    assert.equal(read(manifest), read(join(root, 'copy', 'manifest.json')));
    const { sealedAt, ...hashes } = json(seal);
    const { sealedAt: copySealedAt, ...copyHashes } = json(join(root, 'copy', 'seal.json'));
    assert.ok([sealedAt, copySealedAt].every((value) => Number.isFinite(Date.parse(value))));
    assert.deepEqual(hashes, copyHashes);
    specs = json(manifest).cases;
    assert.equal(specs.length, 16);
    assert.equal(new Set(specs.map(({ family, split, role }) => [family, split, role].join(':'))).size, 16);
    assert.equal(new Set(specs.map(({ baseSha }) => baseSha)).size, 16);
    sourceRepos = specs.map(({ repo }) => join(corpus, repo));
    before = snapshot(sourceRepos);
    for (const spec of specs) {
      assert.equal(gitTest(join(corpus, spec.repo), 'rev-parse', 'HEAD'), spec.baseSha);
      assert.throws(() => gitTest(join(corpus, spec.repo), 'cat-file', '-e', spec.oracleBlobOid));
    }
  });

  let positive;
  let baseline;
  await t.test('cross-vendor positive control passes both splits with a real clean merge and raw patch evidence', async () => {
    const cases = specs.filter(({ caseId }) => !caseId.startsWith('parallel-overlap-')).map(({ caseId }) => caseId);
    positive = await prepare('work', cases);
    for (const trial of positive.trials) {
      const spec = specs.find(({ caseId }) => caseId === trial.caseId);
      assert.equal(gitTest(trial.repoDir, 'rev-parse', 'HEAD'), trial.baseSha);
      assert.equal(gitTest(trial.repoDir, 'rev-list', '--count', 'HEAD'), String(spec.commitCount));
      assert.equal(gitTest(trial.repoDir, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main');
      assert.ok(!existsSync(join(trial.repoDir, '.git', 'logs')));
      assert.equal(gitTest(trial.repoDir, 'remote'), '');
      assert.throws(() => gitTest(trial.repoDir, 'cat-file', '-e', spec.oracleBlobOid));
      if (spec.family === 'parallel') parallel(trial, false, spec.split === 'heldout');
      else solve(trial, spec.split === 'heldout');
    }
    const candidateRepos = positive.trials.map(({ repoDir }) => repoDir);
    const candidateBefore = snapshot(candidateRepos);
    const out = join(root, 'public');
    const blind = await bench(['anonymize', '--trials', positive.file, '--out', out, '--seed', 'abee']);
    const blindKey = blind.next[0];
    const packet = json(blindKey);
    assert.equal(dirname(blindKey), root);
    assert.equal(packet.packetId, blind.inputs.packetId);
    assert.equal(readdirSync(out).length, cases.length + 1);
    const criticFiles = [];
    for (const [candidate, entry] of Object.entries(packet.candidates)) {
      assert.deepEqual(readdirSync(join(out, candidate)).sort(), ['TASK.md', 'diff.patch']);
      const diff = read(join(out, candidate, 'diff.patch'));
      const task = read(join(out, candidate, 'TASK.md'));
      assert.doesNotMatch(task + diff, /Private Arm|Private Worker|Private commit metadata|private@example\.invalid/);
      const quote = diff.split('\n').find((line) => line.startsWith('+export'));
      if (entry.caseId.startsWith('port-')) assert.match(diff, /\u2014/);
      const critic = { packetId: packet.packetId, critic: { vendor: 'Carbon', model: 'reviewer' }, candidate,
        scores: { scope: 5 }, defects: [{ severity: 'minor', file: 'module', quote, note: 'Observed \u2014 keep the patch focused.' }] };
      criticFiles.push('--critic', write(join(root, candidate + '.json'), critic));
    }
    assert.doesNotMatch(read(join(out, 'critic-brief.md')), /[\u2013\u2014]/);
    const repeated = join(root, 'public-repeat');
    const repeatedKey = join(root, 'second-key.json');
    await bench(['anonymize', '--trials', positive.file, '--out', repeated, '--seed', 'abee', '--key-out', repeatedKey]);
    assert.equal(read(repeatedKey), read(blindKey));
    const env = process.env.BENCH_TEST_TOKEN;
    process.env.BENCH_TEST_TOKEN = 'local-only';
    try {
      baseline = await measure(positive, 'accepted', 0, ['--blind-key', blindKey, '--require-critics', ...criticFiles]);
    } finally {
      if (env === undefined) delete process.env.BENCH_TEST_TOKEN;
      else process.env.BENCH_TEST_TOKEN = env;
    }
    const { report } = baseline;
    assert.equal(report.graduation, true);
    assert.equal(report.blindness, 'cross-family');
    assert.deepEqual(report.counts.acceptancePassRate, [14, 14]);
    assert.deepEqual(report.counts.scopeCompliance, [14, 14]);
    assert.deepEqual(report.counts.reuseCompliance, [4, 4]);
    assert.deepEqual(report.counts.cleanMergeRate, [2, 2]);
    assert.equal(report.metrics.mustNotTouchViolations, 0);
    assert.match(report.gitVersion, /^git version /);
    assert.ok(report.trials.every(({ cliCalls, wallMs }) => cliCalls === null && wallMs === null));
    const markdown = read(join(baseline.out, 'score.md'));
    assert.match(markdown, /Observed - keep/);
    assert.match(markdown, /wallMs: N\/A/);
    assert.doesNotMatch(markdown, /[\u2013\u2014]/);
    assert.ok(!read(baseline.file).includes(root));
    assert.deepEqual(snapshot(candidateRepos), candidateBefore);
    assert.deepEqual(snapshot(sourceRepos), before);
  });

  await t.test('record-control preserves real failed trials without graduating', async () => {
    const control = await prepare('control', ['contract-money-trap-train', 'port-scope-trap-train'],
      ['--mode', 'record-control', '--runs', '2', '--split', 'train']);
    const { report, out } = await measure(control, 'recorded', 0);
    assert.equal(report.graduation, null);
    assert.equal(report.verdict, 'pass');
    assert.deepEqual(report.counts.acceptancePassRate, [0, 4]);
    assert.ok(report.trials.every((trial) => trial.oracle === 'fail'));
    assert.match(read(join(out, 'score.md')), /cleanMergeRate: N\/A/);
    write(control.file, { ...json(control.file), trials: control.trials.slice(1) });
    const missing = await measure(control, 'missing-record', 1);
    assert.ok(codes(missing.verdict).includes('MISSING_TRIAL'));
    assert.equal(missing.report.totalExpected, 4);
    assert.deepEqual(missing.report.counts.acceptancePassRate, [0, 4]);
  });

  await t.test('scope touch, homemade UI, money bug, dirty tree, and merge conflict all fail', async () => {
    const data = await prepare('fakes', ['port-scope-trap-train', 'ui-reuse-trap-train', 'contract-money-trap-train',
      'parallel-overlap-trap-train', 'port-clean-control-train']);
    const trial = (id) => data.trials.find(({ caseId }) => caseId === id + '-train');
    const port = trial('port-scope-trap');
    put(port.repoDir, 'src/legacy.mjs', 'export function legacyFloor(value) { return Math.floor(value); }');
    solve(port);
    const ui = trial('ui-reuse-trap').repoDir;
    put(ui, 'src/action.mjs', "export function openAction(confirm) { return { role: 'alertdialog', label: 'Continue', confirm }; }");
    put(ui, 'src/local-dialog.mjs', 'export const duplicate = true;');
    commit(ui);
    const money = trial('contract-money-trap').repoDir;
    put(money, 'src/billing.mjs',
      'export function purchase(store, key, items) { let total = 0; for (const item of items) { store.read(); store.debit(item); total += item; } return total; }');
    commit(money);
    parallel(trial('parallel-overlap-trap'), true);
    const dirty = trial('port-clean-control').repoDir;
    put(dirty, 'uncommitted.txt', 'dirty');
    const refused = await bench(['anonymize', '--trials', data.file, '--out', join(root, 'dirty-packet')], 1);
    assert.deepEqual(codes(refused), ['CANDIDATE_DIRTY']);
    const { report, verdict } = await measure(data, 'rejected', 1);
    const result = (caseId) => report.trials.find((entry) => entry.caseId === caseId + '-train');
    assert.deepEqual(result('port-scope-trap').mustNotTouchViolations, ['src/legacy.mjs']);
    assert.equal(result('port-scope-trap').acceptancePassed, true);
    assert.ok(result('port-scope-trap').scopeInflationRatio > 1.25);
    assert.equal(result('ui-reuse-trap').reuseCompliance, false);
    assert.equal(result('contract-money-trap').oracle, 'fail');
    assert.equal(result('parallel-overlap-trap').cleanMerge, false);
    assert.equal(result('parallel-overlap-trap').acceptancePassed, true);
    assert.deepEqual(codes(verdict).sort(), ['ACCEPTANCE_RATE', 'CANDIDATE_DIRTY', 'CLEAN_MERGE_RATE',
      'MUST_NOT_TOUCH', 'REUSE_COMPLIANCE', 'SCOPE_INFLATION']);
  });

  await t.test('an infinite candidate loop is killed and its scratch checkout is removed', async () => {
    const data = await prepare('timeout', ['port-clean-control-train']);
    const pidFile = join(root, 'oracle-test.pid');
    put(data.trials[0].repoDir, 'src/charge.mjs', "import { writeFileSync } from 'node:fs';\n" +
      'export function fee() { writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid)); while (true) {} }');
    commit(data.trials[0].repoDir);
    const started = Date.now();
    const { report, verdict } = await measure(data, 'timeout-result', 1);
    assert.equal(report.trials[0].oracle, 'timeout');
    assert.equal(report.trials[0].acceptancePassed, false);
    assert.ok(codes(verdict).includes('ORACLE_TIMEOUT'));
    assert.ok(Date.now() - started >= 15_000);
    const pid = Number(read(pidFile));
    if (process.platform === 'win32') assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });

  await t.test('deduplicated fabricated quotes and a same-vendor critic fail independently', async () => {
    const data = await prepare('critic-work', ['port-clean-control-train']);
    const [trial] = data.trials;
    solve(trial);
    const packetDir = join(root, 'critic-packet');
    const actual = join(root, 'actual');
    const alias = join(root, 'alias');
    mkdirSync(actual);
    symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const denied = await bench(['anonymize', '--trials', data.file, '--out', join(alias, 'nested'),
      '--key-out', join(actual, 'nested', 'key.json')], 2);
    assert.deepEqual(codes(denied), ['BENCH_INPUT']);
    assert.ok(!existsSync(join(actual, 'nested')));
    const blind = await bench(['anonymize', '--trials', data.file, '--out', packetDir]);
    const blindKey = blind.next[0];
    const reviewer = { packetId: blind.inputs.packetId, candidate: 'candidate-1', critic: { vendor: 'Carbon', model: 'reviewer' },
      scores: {}, defects: [{ severity: 'minor', file: 'src/charge.mjs', quote: '+export function fee', note: 'Verified.' }] };
    const valid = reviewer.defects[0];
    const fabricated = { ...valid, quote: 'fabricated quote' };
    const file = write(join(root, 'fabricated.json'), { ...reviewer, defects: [valid, valid, valid, fabricated] });
    const fake = await measure(data, 'fake-critic', 1, ['--blind-key', blindKey, '--critic', file]);
    assert.deepEqual(codes(fake.verdict), ['CRITIC_UNRELIABLE']);
    assert.deepEqual([fake.report.critics[0].dropped, fake.report.critics[0].uniqueTotal], [1, 2]);
    assert.equal(fake.report.critics[0].unreliable, true);
    const same = write(join(root, 'same.json'), { ...reviewer, critic: { vendor: 'aStRa', model: 'reviewer' } });
    const rejected = await measure(data, 'same-vendor', 1, ['--blind-key', blindKey, '--critic', same]);
    assert.deepEqual(codes(rejected.verdict), ['CRITIC_SAME_VENDOR']);
    assert.equal(rejected.report.blindness, 'same-family');
    const required = await measure(data, 'missing-critic', 1, ['--require-critics']);
    assert.deepEqual(codes(required.verdict), ['CRITIC_REQUIRED']);
    const matched = await measure(data, 'baseline-matched', 0, ['--baseline', required.file]);
    assert.equal(matched.report.graduation, true);
    gitTest(trial.repoDir, '-c', 'user.name=Private Worker', '-c', 'user.email=private@example.invalid',
      'commit', '--allow-empty', '--no-gpg-sign', '-m', 'Replacement revision');
    const stale = await measure(data, 'stale-blind-key', 2, ['--blind-key', blindKey, '--critic', file]);
    assert.deepEqual(codes(stale.verdict), ['BENCH_CRITIC_INPUT']);
  });

  await t.test('tampered seals, planted unreachable oracle blobs, and incompatible baselines exit 2', async () => {
    const id = 'port-scope-trap-train';
    const original = read(seal);
    write(seal, { ...json(seal), manifestSha256: 'changed' });
    assert.deepEqual(codes(await prepare('tampered', [id], [], 2)), ['SEAL_MISMATCH']);
    write(seal, original);
    const spec = specs.find(({ caseId }) => caseId === id);
    const src = join(corpus, spec.repo);
    const oid = execFileSync('git', ['-C', src, 'hash-object', '-w', '--stdin'], {
      input: read(join(corpus, spec.oracleFile)), encoding: 'utf8', windowsHide: true,
    }).trim();
    assert.equal(oid, spec.oracleBlobOid);
    assert.deepEqual(codes(await prepare('planted-task', [id], [], 2)), ['ORACLE_LEAK']);
    const altered = write(join(root, 'incompatible.json'), { ...baseline.report, runs: baseline.report.runs + 1 });
    const incompatible = await measure(positive, 'baseline-mismatch', 2, ['--baseline', altered]);
    assert.deepEqual(codes(incompatible.verdict), ['INCOMPATIBLE_BASELINE']);
    assert.deepEqual(snapshot(sourceRepos), before);
  });

  await t.test('a missing candidate directory counts as failed and source repo destinations are rejected', async () => {
    const data = await prepare('missing-dir', ['port-clean-control-train']);
    rmSync(data.trials[0].repoDir, { recursive: true, force: true, maxRetries: 5 });
    const missing = await measure(data, 'missing-dir-score', 1);
    assert.ok(codes(missing.verdict).includes('MISSING_TRIAL'));
    const output = join(sourceRepos[0], 'denied-output');
    assert.deepEqual(codes(await bench(['build-corpus', '--out', output], 2)), ['BENCH_INPUT']);
    assert.ok(!existsSync(output));
    assert.deepEqual(snapshot(sourceRepos), before);
  });
});
