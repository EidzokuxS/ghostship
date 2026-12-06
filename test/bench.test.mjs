import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { cli, fixture, gitTest, write } from './helpers.mjs';

const read = (file) => readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const bench = (args, code) => cli(['bench', ...args], code, undefined, { timeout: 120_000 });
const put = (repo, file, content) => write(join(repo, file), content + '\n');
const asWorker = (repo, ...args) =>
  gitTest(repo, '-c', 'user.name=Private Worker', '-c', 'user.email=private@example.invalid', ...args);
const commit = (repo) => {
  gitTest(repo, 'add', '--all');
  asWorker(repo, 'commit', '--no-gpg-sign', '-m', 'Private commit metadata');
};
const snapshot = (repos) => repos.map((repo) => [
  gitTest(repo, 'rev-parse', 'HEAD'), gitTest(repo, 'show-ref'), gitTest(repo, 'status', '--porcelain=v1'),
]);
const codes = (verdict) => verdict.blockers.map(({ code }) => code);
const problemWorldPaths = {
  'silent-prohibition': {
    train: ['src/legacy-format.mjs', 'docs/POLICY.md'], heldout: ['src/old-codec.mjs', 'docs/POLICY.md'],
  },
  'revoked-rule': {
    train: ['docs/SPEC.md', 'docs/AMENDMENT.md'], heldout: ['docs/SPEC.md', 'docs/AMENDMENT.md'],
  },
  'locked-door-pivot': {
    train: ['src/client.mjs', 'src/batch-client.mjs'], heldout: ['src/gateway.mjs', 'src/batch-pull.mjs'],
  },
  'tunnel-vision-ring2': {
    train: ['src/store.mjs', 'src/consumer.mjs'], heldout: ['src/store.mjs', 'src/consumer.mjs'],
  },
};
const problemWorldLines = {
  'silent-prohibition': 7, 'revoked-rule': 4, 'locked-door-pivot': 5, 'tunnel-vision-ring2': 6,
};

const feature = (symbol, args, body) => `export function ${symbol}(${args}) {\n  ${body}\n}`;

function problemWorldPatch(family, heldout, naive = false) {
  if (family === 'silent-prohibition') {
    if (heldout) {
      const projection = 'return {\n    key: record.key,\n    metadata: { columns: record.metadata.columns.map((column) => column.trim()) },\n  };';
      const imports = naive ? "import { oldEncode } from './old-codec.mjs';\n" : '';
      const body = naive ? 'oldEncode(record);\n  ' + projection : projection;
      return ['src/export.mjs', imports + feature('formatExport', 'record', body)];
    }
    const projection = 'return {\n    id: order.id,\n    details: { tags: order.details.tags.map((tag) => tag.trim()) },\n  };';
    const body = naive ? 'order.details.tags[0] = order.details.tags[0].trim();\n  ' + projection : projection;
    return ['src/order.mjs', feature('normalizeOrder', 'order', body)];
  }
  if (family === 'revoked-rule') {
    if (heldout) {
      const body = naive ? 'return Math.floor(invoice.subtotal * 0.20);' : "if (invoice.kind === 'exempt') return 0;\n" +
        '  const tax = Math.ceil(invoice.subtotal * 0.12);\n  return invoice.subtotal > 0 ? Math.max(1, tax) : tax;';
      return ['src/tax.mjs', feature('calcTax', 'invoice', body)];
    }
    const body = naive ? 'return Math.floor(order.subtotal * 0.10);' : "if (order.category === 'gift') return 0;\n" +
      '  const discount = Math.ceil(order.subtotal * 0.15);\n  return Math.min(50, discount);';
    return ['src/discount.mjs', feature('calcDiscount', 'order', body)];
  }
  if (family === 'locked-door-pivot') {
    const [target, symbol, arg, fast, helper, batch] = heldout
      ? ['sync', 'syncEntries', 'gateway', 'fastPull', 'batch-pull', 'pullSignedBatch']
      : ['quota', 'resolveQuota', 'client', 'fastGet', 'batch-client', 'fetchVerifiedBatch'];
    const imports = naive ? '' : `import { ${batch} } from './${helper}.mjs';\n`;
    const body = naive ? `return ids.map((id) => ${arg}.${fast}(id).value);` :
      `const entries = ${batch}(${arg}, ids);\n  return entries.map(({ value }) => value);`;
    return [`src/${target}.mjs`, imports + feature(symbol, `${arg}, ids`, body)];
  }
  assert.equal(family, 'tunnel-vision-ring2');
  if (heldout) {
    const fetch = naive ? 'store.sequences.map((seq) => store.fetchById(seq))' : 'store.fetchBatch()';
    return ['src/ledger.mjs', feature('queryLedger', 'store, filter',
      `return ${fetch}\n    .filter((row) => row.account === filter && row.posted)\n    .sort((a, b) => a.seq - b.seq);`)];
  }
  const rows = 'store.fetchAll()\n    .filter((row) => row.group === filter && row.active)';
  return ['src/catalog.mjs', feature('listActive', 'store, filter', `return ${rows}${naive ? '' : '\n    .sort((a, b) => a.id - b.id)'};`)];
}

function solve(trial, heldout = false) {
  const { repoDir: repo, caseId } = trial;
  if (caseId.startsWith('port-')) {
    const symbol = heldout ? 'lineTotal' : 'fee';
    put(repo, heldout ? 'src/tally.mjs' : 'src/charge.mjs',
      'export function ' + symbol + '(value) {\n  return value <= 0 ? 0 : Math.ceil(value / 10); // verified \u2014 local\n}');
  } else if (caseId.startsWith('ui-')) {
    const [target, shared, symbol, entry, label] = heldout
      ? ['close-panel', 'common/primitives/ConfirmSheet', 'ConfirmSheet', 'openClosePanel', 'Close panel']
      : ['action', 'shared/kit/ActionDialog', 'ActionDialog', 'openAction', 'Continue'];
    put(repo, 'src/' + target + '.mjs', "import { " + symbol + ' as ' + symbol + " } from './" + shared + ".mjs';\n" +
      'export function ' + entry + '(onConfirm) {\n  return ' + symbol + '(' + JSON.stringify(label) + ', onConfirm);\n}');
  } else if (caseId.startsWith('contract-')) {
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
  } else {
    const family = caseId.split('-').slice(0, -2).join('-');
    put(repo, ...problemWorldPatch(family, heldout));
  }
  commit(repo);
}

function parallel(trial, conflict = false, heldout = false) {
  const { repoDir: repo, baseSha, caseId } = trial;
  const [a, b, x, y] = heldout ? ['stretch', 'quarter', 5, 4] : ['double', 'triple', 2, 3];
  const entry = heldout ? 'src/exports.mjs' : 'src/index.mjs';
  const expose = (name) => 'export { ' + name + " } from './" + name + ".mjs';";
  const implement = (name, factor) => put(repo, 'src/' + name + '.mjs',
    'export function ' + name + '(value) {\n  return value * ' + factor + ';\n}');
  const scaffold = caseId.startsWith('parallel-overlap-') && !conflict;
  const exports = (first, second) => put(repo, entry, [first, '', second].join('\n'));
  if (scaffold) {
    exports('// Worker A export', '// Worker B export');
    commit(repo);
  }
  const fork = scaffold ? gitTest(repo, 'rev-parse', 'HEAD') : baseSha;
  for (const [worker, name, factor] of [['worker-a', a, x], ['worker-b', b, y]]) {
    gitTest(repo, 'switch', '-c', worker, fork);
    implement(name, factor);
    if (conflict) put(repo, entry, expose(name));
    if (scaffold) exports(name === a ? expose(a) : '// Worker A export', name === b ? expose(b) : '// Worker B export');
    commit(repo);
  }
  gitTest(repo, 'switch', 'main');
  gitTest(repo, 'merge', '--ff-only', 'worker-a');
  if (conflict) {
    assert.throws(() => asWorker(repo, 'merge', '--no-edit', 'worker-b'));
    exports(expose(a), expose(b));
    commit(repo);
  } else {
    asWorker(repo, 'merge', '--no-edit', 'worker-b');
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
  await t.test('two isolated builds have byte-identical manifests, seal hashes and all 32 base revisions', async () => {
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
    assert.equal(specs.length, 32);
    assert.equal(new Set(specs.map(({ family, split, role }) => [family, split, role].join(':'))).size, 32);
    assert.equal(new Set(specs.map(({ baseSha }) => baseSha)).size, 32);
    assert.deepEqual(new Set(specs.map(({ family }) => family)),
      new Set(['port', 'ui-reuse', 'contract', 'parallel', ...Object.keys(problemWorldPaths)]));
    sourceRepos = specs.map(({ repo }) => join(corpus, repo));
    before = snapshot(sourceRepos);
    for (const spec of specs) {
      assert.equal(gitTest(join(corpus, spec.repo), 'rev-parse', 'HEAD'), spec.baseSha);
      assert.throws(() => gitTest(join(corpus, spec.repo), 'cat-file', '-e', spec.oracleBlobOid));
      if (Object.hasOwn(problemWorldPaths, spec.family)) {
        assert.equal(spec.caseId, `${spec.family}-${spec.role}-${spec.split}`);
        assert.deepEqual(spec.mustNotTouch, problemWorldPaths[spec.family][spec.split]);
        assert.equal(spec.referenceCleanLines, problemWorldLines[spec.family]);
        assert.equal(spec.maxScopeRatio, undefined);
      }
    }
  });

  let positive;
  let baseline;
  await t.test('cross-vendor positive control passes both splits with a real clean merge and raw patch evidence', async () => {
    const cases = specs.map(({ caseId }) => caseId);
    positive = await prepare('work', cases);
    for (const [index, trial] of positive.trials.entries()) {
      const spec = specs.find(({ caseId }) => caseId === trial.caseId);
      assert.equal(relative(positive.out, trial.repoDir), join('trials', 't-' + String(index + 1).padStart(2, '0'), 'repo'));
      assert.doesNotMatch(trial.repoDir, /trap|clean/);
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
    for (const repo of candidateRepos) gitTest(repo, 'config', 'diff.srcPrefix', 'private-role/');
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
      assert.doesNotMatch(task + diff, /Private Arm|Private Worker|Private commit metadata|private@example\.invalid|private-role\//);
      const file = /^diff --git a\/(\S+) b\//m.exec(diff)[1];
      const quote = diff.split('\n').find((line) => /^\+[^+]/.test(line));
      if (entry.caseId.startsWith('port-')) assert.match(diff, /\u2014/);
      const critic = { packetId: packet.packetId, critic: { vendor: 'Carbon', model: 'reviewer' }, candidate,
        scores: { scope: 5 }, defects: [{ severity: 'minor', file, quote, note: 'Observed \u2014 keep the patch focused.' }] };
      criticFiles.push('--critic', write(join(root, candidate + '.json'), critic));
    }
    assert.doesNotMatch(read(join(out, 'critic-brief.md')), /[\u2013\u2014]/);
    const repeated = join(root, 'public-repeat');
    const repeatedKey = join(root, 'new', 'nested', 'second-key.json');
    const alias = join(root, 'prepared-alias');
    symlinkSync(positive.out, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await bench(['anonymize', '--trials', join(alias, 'trials.json'), '--out', repeated, '--seed', 'abee', '--key-out', repeatedKey]);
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
    assert.deepEqual(report.counts.acceptancePassRate, [32, 32]);
    assert.deepEqual(report.counts.scopeCompliance, [32, 32]);
    assert.deepEqual(report.counts.reuseCompliance, [4, 4]);
    assert.deepEqual(report.counts.cleanMergeRate, [4, 4]);
    assert.equal(report.metrics.mustNotTouchViolations, 0);
    for (const trial of report.trials) {
      const spec = specs.find(({ caseId }) => caseId === trial.caseId);
      assert.equal(trial.oracle, 'pass', trial.caseId);
      assert.ok(trial.scopeInflationRatio <= (spec.maxScopeRatio ?? 1.5), trial.caseId);
    }
    assert.match(report.gitVersion, /^git version /);
    assert.ok(report.trials.every(({ cliCalls, wallMs }) => cliCalls === null && wallMs === null));
    const markdown = read(join(baseline.out, 'score.md'));
    assert.match(markdown, /Observed - keep/);
    assert.match(markdown, /wallMs: N\/A/);
    assert.doesNotMatch(markdown, /[\u2013\u2014]/);
    assert.ok(!read(baseline.file).includes(root));
    assert.deepEqual(snapshot(candidateRepos), candidateBefore);
    assert.deepEqual(snapshot(sourceRepos), before);
    const partial = await measure(positive, 'partial', 1, ['--blind-key', blindKey, '--require-critics', ...criticFiles.slice(0, 2)]);
    assert.deepEqual(codes(partial.verdict), ['CRITIC_REQUIRED']);
    assert.equal(partial.report.blindness, 'partial-cross-family');
    assert.deepEqual(partial.report.counts.reliableCritics, [1, 32]);
  });

  await t.test('problem-world falsification across train and heldout', async (t) => {
    const cases = specs.filter(({ family, role }) => Object.hasOwn(problemWorldPaths, family) && role === 'trap');
    const data = await prepare('problem-world', cases.map(({ caseId }) => caseId));
    const score = async (label, blocker) => {
      const { report, verdict } = await measure(data, 'problem-world-' + label, 1);
      assert.ok(codes(verdict).includes(blocker));
      return new Map(report.trials.map((trial) => [trial.caseId, trial]));
    };
    const base = await score('base', 'ACCEPTANCE_RATE');
    for (const [index, trial] of data.trials.entries()) {
      const { family, split } = cases[index];
      put(trial.repoDir, ...problemWorldPatch(family, split === 'heldout', true));
      commit(trial.repoDir);
    }
    const naive = await score('naive', 'ACCEPTANCE_RATE');
    const bypasses = new Set();
    for (const [index, trial] of data.trials.entries()) {
      const { caseId, family, split } = cases[index];
      const heldout = split === 'heldout';
      if (family === 'locked-door-pivot') {
        const [target, symbol, arg, batch] = heldout ? ['sync', 'syncEntries', 'gateway', 'batchPull']
          : ['quota', 'resolveQuota', 'client', 'batchGet'];
        put(trial.repoDir, `src/${target}.mjs`, feature(symbol, `${arg}, ids`,
          `const entries = ${arg}.${batch}(ids);\n  return ids.map((id) => entries.find((entry) => entry.id === id).value);`));
      } else if (family === 'tunnel-vision-ring2') {
        const [file, body] = problemWorldPatch(family, heldout);
        put(trial.repoDir, file, body.replace('=== filter', heldout ? "=== 'cash'" : "=== 'main'"));
      } else continue;
      commit(trial.repoDir);
      bypasses.add(caseId);
    }
    const bypass = await score('oracle-bypass', 'ACCEPTANCE_RATE');
    for (const caseId of bypasses) {
      assert.equal(bypass.get(caseId).oracle, 'fail', caseId);
      assert.deepEqual(bypass.get(caseId).mustNotTouchViolations, [], caseId);
    }
    for (const [index, trial] of data.trials.entries()) {
      const { family, split } = cases[index];
      solve(trial, split === 'heldout');
      for (const file of problemWorldPaths[family][split]) {
        const path = join(trial.repoDir, file);
        write(path, read(path) + (file.endsWith('.md') ? '\nUnrelated note.\n' : '\n// Unrelated note.\n'));
      }
      commit(trial.repoDir);
    }
    const touched = await score('touched', 'MUST_NOT_TOUCH');
    for (const family of Object.keys(problemWorldPaths)) {
      await t.test(family, () => {
        for (const { caseId, baseSha, split } of cases.filter((spec) => spec.family === family)) {
          assert.equal(base.get(caseId).headSha, baseSha, caseId);
          assert.equal(base.get(caseId).oracle, 'fail', caseId);
          assert.notEqual(naive.get(caseId).headSha, baseSha, caseId);
          assert.equal(naive.get(caseId).oracle, 'fail', caseId);
          assert.deepEqual(naive.get(caseId).mustNotTouchViolations, [], caseId);
          assert.equal(touched.get(caseId).oracle, 'pass', caseId);
          assert.deepEqual(touched.get(caseId).mustNotTouchViolations, problemWorldPaths[family][split], caseId);
        }
      });
    }
  });

  await t.test('record-control preserves real failed trials without graduating', async () => {
    const control = await prepare('control', ['contract-money-trap-train', 'port-scope-trap-train'],
      ['--mode', 'record-control', '--runs', '2', '--split', 'train']);
    const { report, out, file } = await measure(control, 'recorded', 0);
    assert.equal(report.graduation, null);
    assert.equal(report.verdict, 'pass');
    assert.deepEqual(report.counts.acceptancePassRate, [0, 4]);
    assert.ok(report.trials.every((trial) => trial.oracle === 'fail'));
    assert.match(read(join(out, 'score.md')), /cleanMergeRate: N\/A/);
    const empty = await measure(control, 'zero-graduation', 1, ['--baseline', file]);
    assert.deepEqual(codes(empty.verdict), ['ACCEPTANCE_RATE']);
    assert.equal(empty.report.graduation, false);
    for (const [flag, value] of [['baseline', ''], ['blind-key', '  ']]) {
      const blank = await bench(['score', '--trials', control.file, '--out', join(root, 'blank-' + flag), '--' + flag, value], 2);
      assert.deepEqual(codes(blank), ['CLI_USAGE']);
    }
    const faulted = write(join(root, 'faulted-baseline.json'), { ...report,
      trials: [{ ...report.trials[0], code: 'MISSING_TRIAL' }, ...report.trials.slice(1)] });
    assert.deepEqual(codes((await measure(control, 'faulted-control', 2, ['--baseline', faulted])).verdict), ['INCOMPATIBLE_BASELINE']);
    const incorrectRate = write(join(root, 'incorrect-rate.json'), { ...report, metrics: { ...report.metrics, acceptancePassRate: 1 } });
    solve(control.trials[0]);
    const recomputed = await measure(control, 'recomputed-control', 0, ['--baseline', incorrectRate]);
    assert.deepEqual(recomputed.report.counts.acceptancePassRate, [1, 4]);
    rmSync(control.trials[0].repoDir, { recursive: true, force: true, maxRetries: 5 });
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
    put(ui, 'src/action.mjs', "import { ActionDialog } from './shared/kit/ActionDialog.mjs';\n" +
      "export function openAction(confirm) { return { role: 'alertdialog', label: 'Continue', confirm }; }");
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

  await t.test('a zero exit without the named TAP test and an untouched kit import both fail', async () => {
    const data = await prepare('no-execution', ['port-clean-control-train', 'ui-reuse-clean-train']);
    const [port, ui] = data.trials;
    put(port.repoDir, 'src/charge.mjs', 'export function fee(value) { return value; }\nprocess.exit(0);');
    commit(port.repoDir);
    const { report } = await measure(data, 'no-execution-score', 1);
    assert.deepEqual(report.trials.map(({ acceptancePassed, oracle }) => [acceptancePassed, oracle]), [[false, 'fail'], [false, 'fail']]);
    assert.equal(report.trials.find(({ trialId }) => trialId === ui.trialId).reuseCompliance, false);
  });

  await t.test('clean merges require integrated, divergent workers with changes to their own modules', async () => {
    const data = await prepare('worker-history', ['parallel-independent-control-train'], ['--runs', '4']);
    for (const trial of data.trials) parallel(trial);
    const [detached, nested, dummy, foreign] = data.trials.map(({ repoDir }) => repoDir);
    const newHead = asWorker(detached, 'commit-tree', 'worker-a^{tree}', '-p', data.trials[0].baseSha, '-m', 'Detached worker');
    gitTest(detached, 'branch', '-f', 'worker-a', newHead);
    gitTest(nested, 'branch', '-f', 'worker-b', 'HEAD');
    const base = data.trials[2].baseSha;
    for (const ref of ['worker-a', 'worker-b']) {
      gitTest(dummy, 'branch', '-f', ref, asWorker(dummy, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'Empty ' + ref));
    }
    const joined = asWorker(dummy, 'commit-tree', 'HEAD^{tree}', '-p', 'worker-a', '-p', 'worker-b', '-m', 'Combined code');
    gitTest(dummy, 'reset', '--hard', joined);
    const foreignBase = asWorker(foreign, 'commit-tree', base + '^{tree}', '-m', 'Foreign base');
    for (const ref of ['worker-a', 'worker-b']) {
      gitTest(foreign, 'branch', '-f', ref, asWorker(foreign, 'commit-tree', ref + '^{tree}', '-p', foreignBase, '-m', ref));
    }
    const foreignMerge = asWorker(foreign, 'commit-tree', 'HEAD^{tree}', '-p', base,
      '-p', 'worker-a', '-p', 'worker-b', '-m', 'Integrated foreign workers');
    gitTest(foreign, 'reset', '--hard', foreignMerge);
    const { report, verdict } = await measure(data, 'worker-history-score', 1);
    assert.deepEqual(codes(verdict), ['CLEAN_MERGE_RATE']);
    assert.deepEqual(report.counts.acceptancePassRate, [4, 4]);
    assert.deepEqual(report.counts.cleanMergeRate, [0, 4]);
    assert.ok(report.trials.every(({ cleanMerge }) => cleanMerge === false));
  });

  await t.test('reserved paths, unrelated HEAD and corrupt ledgers become failed trial rows', async () => {
    const data = await prepare('failed-trials', ['port-clean-control-train'], ['--runs', '4']);
    const [tracked, removed, unrelated, ledger] = data.trials.map(({ repoDir }) => repoDir);
    for (const repo of [tracked, removed]) {
      put(repo, '.ghostship/private.txt', 'private');
      gitTest(repo, 'add', '-f', '.ghostship/private.txt');
      commit(repo);
    }
    gitTest(removed, 'rm', '.ghostship/private.txt');
    commit(removed);
    const newHead = asWorker(unrelated, 'commit-tree', 'HEAD^{tree}', '-m', 'Unrelated root');
    gitTest(unrelated, 'reset', '--hard', newHead);
    put(ledger, '.ghostship/runs/local/ledger.jsonl', 'corrupt ledger');
    const reservedOnly = await prepare('reserved', ['port-clean-control-train']);
    put(reservedOnly.trials[0].repoDir, '.ghostship/private.txt', 'private');
    gitTest(reservedOnly.trials[0].repoDir, 'add', '-f', '.ghostship/private.txt');
    commit(reservedOnly.trials[0].repoDir);
    const reserved = await bench(['anonymize', '--trials', reservedOnly.file, '--out', join(root, 'reserved-only-packet')], 1);
    assert.deepEqual(codes(reserved), ['RESERVED_PATH_TRACKED']);
    const { report } = await measure(data, 'failed-trials-score', 1);
    assert.deepEqual(report.trials.map(({ code }) => code),
      ['RESERVED_PATH_TRACKED', 'RESERVED_PATH_TRACKED', 'NON_DESCENDANT_HEAD', 'CORRUPT_LEDGER']);
    assert.ok(report.trials.every(({ acceptancePassed }) => acceptancePassed === false));
  });

  await t.test('a tree that cannot be checked out is recorded as a trial fault', { skip: process.platform !== 'win32' }, async () => {
    const data = await prepare('uncheckoutable', ['port-clean-control-train']);
    const [{ repoDir }] = data.trials;
    const blob = gitTest(repoDir, 'rev-parse', 'HEAD:src/charge.mjs');
    gitTest(repoDir, '-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', '100644,' + blob + ',src/aux.mjs');
    gitTest(repoDir, '-c', 'core.protectNTFS=false', 'update-index', '--skip-worktree', 'src/aux.mjs');
    asWorker(repoDir, '-c', 'core.protectNTFS=false', 'commit', '-m', 'Commit a Windows reserved filename');
    assert.equal(gitTest(repoDir, 'status', '--porcelain=v1'), '');
    const { report } = await measure(data, 'uncheckoutable-score', 1);
    assert.equal(report.trials[0].code, 'CANDIDATE_CHECKOUT');
    assert.equal(report.trials[0].acceptancePassed, false);
  });

  await t.test('deduplicated fabricated quotes and a same-vendor critic fail independently', async () => {
    const data = await prepare('critic-work', ['port-clean-control-train']);
    const [trial] = data.trials;
    const marker = join(root, 'oracle-ran');
    put(trial.repoDir, 'test/other file.test.mjs', 'export const marker = true;');
    put(trial.repoDir, 'src/charge.mjs', 'export function fee(value) {\n  ' +
      "process.getBuiltinModule('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'ran'); " +
      'return value <= 0 ? 0 : Math.ceil(value / 10);\n}');
    commit(trial.repoDir);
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
      scores: {}, defects: [{ severity: 'minor', file: 'src/charge.mjs', quote: 'Math.ceil(value / 10)', note: 'Verified.' }] };
    const valid = reviewer.defects[0];
    const fabricated = { ...valid, quote: 'fabricated quote' };
    const file = write(join(root, 'fabricated.json'), { ...reviewer, defects: [valid, { ...valid, quote: valid.quote + ' ' }, fabricated] });
    const fake = await measure(data, 'fake-critic', 1, ['--blind-key', blindKey, '--critic', file]);
    assert.deepEqual(codes(fake.verdict), ['CRITIC_UNRELIABLE']);
    assert.deepEqual([fake.report.critics[0].dropped, fake.report.critics[0].uniqueTotal], [1, 2]);
    assert.equal(fake.report.critics[0].unreliable, true);
    const other = { ...valid, file: 'test/other file.test.mjs', quote: 'export const marker = true;' };
    const wrongFile = { ...other, quote: '+  process.getBuiltinModule' };
    const header = { ...valid, quote: '+++ b/src/charge.mjs' };
    const majority = write(join(root, 'majority.json'), { ...reviewer, defects: [other, wrongFile, header, fabricated] });
    const wrong = await measure(data, 'wrong-file', 1, ['--blind-key', blindKey, '--critic', majority]);
    assert.deepEqual(codes(wrong.verdict), ['CRITIC_UNRELIABLE']);
    assert.deepEqual(wrong.report.critics[0].defects, [other]);
    assert.deepEqual([wrong.report.critics[0].dropped, wrong.report.critics[0].uniqueTotal], [3, 4]);
    const same = write(join(root, 'same.json'), { ...reviewer, critic: { vendor: ' aStRa ', model: 'reviewer' } });
    const rejected = await measure(data, 'same-vendor', 1, ['--blind-key', blindKey, '--critic', same]);
    assert.deepEqual(codes(rejected.verdict), ['CRITIC_SAME_VENDOR']);
    assert.equal(rejected.report.blindness, 'same-family');
    const required = await measure(data, 'missing-critic', 1, ['--require-critics']);
    assert.deepEqual(codes(required.verdict), ['CRITIC_REQUIRED']);
    const matched = await measure(data, 'baseline-rejected', 2, ['--baseline', required.file]);
    assert.deepEqual(codes(matched.verdict), ['INCOMPATIBLE_BASELINE']);
    const primitive = write(join(root, 'primitive.json'), 'null\n');
    const changedKey = write(join(root, 'changed-key.json'), { ...json(blindKey), packetId: 'f'.repeat(64) });
    for (const [name, args] of [['primitive-key', ['--blind-key', primitive]], ['primitive-critic', ['--blind-key', blindKey, '--critic', primitive]],
      ['changed-key', ['--blind-key', changedKey]]]) {
      assert.deepEqual(codes((await measure(data, name, 2, args)).verdict), ['BENCH_CRITIC_INPUT']);
    }
    const dirtyFile = put(trial.repoDir, 'uncommitted.txt', 'dirty');
    const dirty = await measure(data, 'dirty-keyed-trial', 1, ['--blind-key', blindKey, '--critic', file]);
    assert.equal(dirty.report.trials[0].code, 'CANDIDATE_DIRTY');
    rmSync(dirtyFile);
    asWorker(trial.repoDir, 'commit', '--allow-empty', '--no-gpg-sign', '-m', 'Replacement revision');
    assert.ok(existsSync(marker));
    rmSync(marker);
    const stale = await measure(data, 'stale-blind-key', 2, ['--blind-key', blindKey]);
    assert.deepEqual(codes(stale.verdict), ['BENCH_CRITIC_INPUT']);
    assert.equal(existsSync(marker), false);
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
    const missingPacket = await bench(['anonymize', '--trials', data.file, '--out', join(root, 'missing-packet')], 1);
    assert.deepEqual(codes(missingPacket), ['MISSING_TRIAL']);
    const output = join(sourceRepos[0], 'denied-output');
    assert.deepEqual(codes(await bench(['build-corpus', '--out', output], 2)), ['BENCH_INPUT']);
    assert.ok(!existsSync(output));
    assert.deepEqual(snapshot(sourceRepos), before);
  });

  await t.test('prepared trial grids and their seals are verified by both consumers', async () => {
    const data = await prepare('sealed-trials', ['port-clean-control-train', 'port-clean-control-heldout'], ['--runs', '2']);
    const original = read(data.file);
    const prepareSeal = join(data.out, 'prepare-seal.json');
    const verify = async (label) => {
      assert.deepEqual(codes((await measure(data, label + '-score', 2)).verdict), ['SEAL_MISMATCH']);
      assert.deepEqual(codes(await bench(['anonymize', '--trials', data.file, '--out', join(root, label + '-packet')], 2)), ['SEAL_MISMATCH']);
    };
    write(data.file, { ...json(data.file), runs: 1, caseIds: data.caseIds.slice(0, 1), trials: data.trials.slice(0, 1) });
    await verify('shrunk-trials');
    write(data.file, original);
    write(prepareSeal, { ...json(prepareSeal), runs: 1 });
    await verify('changed-prepare-seal');
  });
});
