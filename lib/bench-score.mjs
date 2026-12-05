import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { parallelWorkers } from './bench-corpus.mjs';
import { canonical, codePoint, gitOutput, inspectTrials, packetIdFor, readTrials } from './bench.mjs';
import { readLedger } from './gate.mjs';
import { benchGit, Blocker, commitSha, pathKey, readJson, runOracle, sanitizeDashes, sha256, writeAtomic } from './platform.mjs';

const validText = (value) => typeof value === 'string' && value.trim().length > 0;
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const badCritic = (message) => new Blocker('BENCH_CRITIC_INPUT', message);
const nonGit = (code) => ({ code, message: code });
const fraction = ([n, d]) => d ? n / d : null;

async function usage(repo) {
  const root = join(repo, '.ghostship', 'runs');
  const corrupt = () => new Blocker('CORRUPT_LEDGER', 'A candidate ledger is incomplete or invalid.');
  const dirs = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw corrupt();
  });
  const entries = [];
  for (const dir of dirs.filter((entry) => entry.isDirectory())) {
    const ledger = await readLedger(join(root, dir.name)).catch(() => null);
    if (!ledger?.ok || ledger.tornTail) throw corrupt();
    entries.push(...ledger.entries);
  }
  const durations = entries.filter(({ kind }) => kind === 'stage-attempt').map(({ durationMs }) => durationMs).filter(Number.isFinite);
  return { cliCalls: entries.length || null, wallMs: durations.length ? durations.reduce((a, b) => a + b, 0) : null };
}

const workerHeads = (repo) => Promise.all(['worker-a', 'worker-b'].map(async (ref) =>
  (await benchGit(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + ref + '^{commit}'])).stdout.trim()));

async function cleanMerge({ scratch, headSha }, trial, workers) {
  const [a, b] = await workerHeads(trial.repoDir);
  if (![a, b].every(commitSha) || a === b) return false;
  const ancestor = async (x, y) => (await benchGit(scratch, ['merge-base', '--is-ancestor', x, y])).exitCode;
  const checks = await Promise.all([ancestor(a, headSha), ancestor(b, headSha), ancestor(a, b), ancestor(b, a)]);
  if (checks.some((code, index) => code !== (index < 2 ? 0 : 1))) return false;
  const base = (await benchGit(scratch, ['merge-base', a, b])).stdout.trim();
  if (!commitSha(base) || await ancestor(trial.baseSha, base) !== 0) return false;
  for (const [index, head] of [a, b].entries()) {
    const blobs = await benchGit(scratch, ['rev-parse', base + ':' + workers[index], head + ':' + workers[index]]);
    const [before, after] = blobs.stdout.trim().split(/\r?\n/);
    if (blobs.exitCode !== 0 || before === after) return false;
  }
  const result = await benchGit(scratch, ['merge-tree', '--write-tree', '--merge-base=' + base, a, b]);
  if (result.exitCode === 1) return false;
  if (result.exitCode === 0 && commitSha(result.stdout.split(/\r?\n/, 1)[0])) return true;
  throw new Blocker('BENCH_GIT', 'merge-tree failed. Use Git with --write-tree and --merge-base support.');
}

async function metrics({ changed, scratch }, spec) {
  const prod = changed.filter(([, , file]) => !file.startsWith('test/') && !/\.(?:test|spec)\.[cm]?js$|\.md$/i.test(file));
  const prodLines = prod.some(([a, d]) => a === '-' || d === '-') ? null : prod.reduce((sum, [a, d]) => sum + Number(a) + Number(d), 0);
  const mustNotTouchViolations = (spec.mustNotTouch ?? []).filter((file) => changed.some(([, , path]) => path === file));
  let reuseCompliance = spec.reuse ? false : null;
  if (spec.reuse && prod.length > 0) {
    const { target, shared, symbol } = spec.reuse;
    const source = await readFile(join(scratch, target), 'utf8').catch((error) => {
      if (['ENOENT', 'EISDIR'].includes(error.code)) return '';
      throw error;
    });
    const modulePath = relative(dirname(target), shared).replaceAll('\\', '/');
    const imports = [...source.matchAll(/^\s*import\s*\{([^}]+)\}\s*from\s*['"]([^'"\r\n]+)['"]/gm)];
    reuseCompliance = imports.some(([, names, from]) => from === './' + modulePath &&
      names.split(',').some((binding) => binding.trim().split(/\s+/)[0] === symbol)) && prod.every(([, , file]) => file === target);
  }
  return { prodLines, scopeInflationRatio: prodLines === null ? null : prodLines / spec.referenceCleanLines, mustNotTouchViolations, reuseCompliance };
}

async function measure(data, trial, spec, patch) {
  const { repoDir, trialId, caseId } = trial;
  const { headSha, diffSha256, scratch } = patch;
  const activity = await usage(repoDir);
  const workers = spec.workers ?? parallelWorkers(spec.split === 'heldout').map((name) => 'src/' + name + '.mjs');
  const merged = spec.family === 'parallel' ? await cleanMerge(patch, trial, workers) : null;
  const changes = await metrics(patch, spec);
  const oracle = join(scratch, 'oracle.test.mjs');
  const bytes = await readFile(join(dirname(data.manifestPath), spec.oracleFile));
  if (sha256(bytes) !== spec.oracleSha256) throw new Blocker('SEAL_MISMATCH', 'Oracle bytes changed during scoring.');
  if (await lstat(oracle).catch((error) => { if (error.code === 'ENOENT') return null; throw error; })) {
    throw new Blocker('ORACLE_PATH_OCCUPIED', 'The candidate tracks the oracle path.');
  }
  await writeFile(oracle, bytes, { flag: 'wx' });
  const { exitCode, timedOut, stdout } = await runOracle(scratch, oracle, 15_000);
  const acceptancePassed = exitCode === 0 && !timedOut && /^ok 1 - feature behavior\r?$/m.test(stdout) &&
    /^# fail 0\r?$/m.test(stdout) && /^# skipped 0\r?$/m.test(stdout) && /^# pass [1-9]\d*\r?$/m.test(stdout);
  return { trialId, caseId, headSha, diffSha256, acceptancePassed, oracle: timedOut ? 'timeout' : acceptancePassed ? 'pass' : 'fail',
    cleanMerge: merged, ...changes, reuseCompliance: changes.reuseCompliance && acceptancePassed, ...activity };
}

async function criticJson(file) {
  const value = await readJson(file).catch(() => null);
  if (!record(value)) throw badCritic('Expected a JSON object in the blind key or critic report.');
  return value;
}

function hunkQuotes(patch, defects) {
  // Both Git outputs enumerate the same files in tree order, including quoted paths.
  const sections = patch.diff.toString().split(/^diff --git /m).slice(1);
  const hunks = new Map(patch.changed.map(([, , file], index) =>
    [file, sections.length === patch.changed.length ? sections[index].split(/^@@ .*$/m).slice(1) : []]));
  return defects.filter(({ file, quote }) => quote.trim() && hunks.get(file)?.some((hunk) => hunk.includes(quote)));
}

async function critiques(options, data, patches) {
  const files = options.critic ?? [];
  if (!options['blind-key'] && !files.length) return [];
  if (!options['blind-key']) throw badCritic('Supply the private key for the critic packet.');
  const key = await criticJson(options['blind-key']);
  if (key.schema !== 1 || !validText(key.seed) || !/^[a-f0-9]+$/i.test(key.seed) || !record(key.candidates) ||
      key.packetId !== packetIdFor(data.manifestSha256, key.seed, key.candidates)) throw badCritic('Invalid blind key.');
  const trials = new Map(data.expected.map((trial) => [trial.trialId, trial]));
  const mapped = new Set();
  for (const [id, entry] of Object.entries(key.candidates)) {
    const trial = trials.get(entry?.trialId);
    const patch = patches.get(entry?.trialId);
    if (!/^candidate-[1-9]\d*$/.test(id) || !trial || !commitSha(patch?.headSha) || mapped.has(entry.trialId) ||
        entry.arm !== data.arm || entry.vendor !== data.vendor || !validText(entry.repoDir) ||
        trial.caseId !== entry.caseId || trial.baseSha !== entry.baseSha || pathKey(trial.repoDir) !== pathKey(entry.repoDir) ||
        entry.headSha !== patch.headSha || !/^[a-f0-9]{64}$/.test(entry.diffSha256) ||
        patch.diffSha256 && entry.diffSha256 !== patch.diffSha256) throw badCritic('Blind key does not match the candidate.');
    mapped.add(entry.trialId);
  }
  if (mapped.size !== trials.size) throw badCritic('Blind key must cover every trial.');
  const reports = [];
  for (const file of files) {
    const { packetId, candidate: id, critic, scores, defects } = await criticJson(file);
    const entry = typeof id === 'string' && Object.hasOwn(key.candidates, id) && key.candidates[id];
    if (packetId !== key.packetId || !entry || !validText(critic?.vendor) || !validText(critic?.model) ||
        !record(scores) || !Array.isArray(defects) ||
        defects.some((defect) => !defect || ['severity', 'file', 'quote', 'note'].some((field) => typeof defect[field] !== 'string'))) {
      throw badCritic('Invalid critic report or packet identity.');
    }
    const patch = patches.get(entry.trialId);
    if (!patch.diff) continue;
    const vendor = critic.vendor.trim().toLowerCase();
    const sameVendor = vendor === data.vendor?.trim().toLowerCase();
    const unique = new Set(defects.map(({ quote }) => quote.trim()));
    const verified = [...new Map(hunkQuotes(patch, defects).map((defect) => [defect.quote.trim(), defect])).values()];
    const dropped = unique.size - verified.length;
    reports.push({ candidate: id, trialId: entry.trialId, critic, scores, defects: verified, dropped, uniqueTotal: unique.size,
      sameVendor, crossFamily: !!data.vendor?.trim() && !sameVendor, unreliable: unique.size <= 2 ? dropped > 0 : dropped / unique.size > 0.5 });
  }
  return reports.sort((a, b) => codePoint(canonical(a), canonical(b)));
}

export async function score(out, options, scratch) {
  const data = await readTrials(options.trials);
  const { manifestSha256, split, caseIds, runs, mode } = data;
  const cohort = { manifestSha256, split, caseIds, runs };
  let minimum = 1;
  if (options.baseline) {
    const baseline = await readJson(options.baseline).catch(() => null);
    if (baseline?.schema !== 1 || baseline.verdict !== 'pass' || !Array.isArray(baseline.trials) ||
        baseline.trials.length !== data.expected.length ||
        baseline.trials.some((trial, index) => trial?.trialId !== data.expected[index].trialId ||
          trial.caseId !== data.expected[index].caseId || trial.code || trial.oracle === 'timeout' || typeof trial.acceptancePassed !== 'boolean') ||
        Object.keys(cohort).some((key) => !Object.hasOwn(baseline, key) || canonical(baseline[key]) !== canonical(cohort[key]))) {
      throw new Blocker('INCOMPATIBLE_BASELINE', 'Baseline must be a passing, fault-free report for the same cohort.');
    }
    minimum = baseline.trials.filter(({ acceptancePassed }) => acceptancePassed).length / data.expected.length;
  }
  const gitVersion = await gitOutput(out, ['--version']);
  const specs = new Map(data.cases.map((spec) => [spec.caseId, spec]));
  const blockers = [];
  const trials = [];
  const candidates = await inspectTrials(data, scratch);
  const patches = new Map(candidates.map(({ trial, patch, error }) => [trial.trialId, patch ?? error]));
  const critics = await critiques(options, data, patches);
  for (const { trial, patch, error } of candidates) {
    try {
      if (error) throw error;
      trials.push(await measure(data, trial, specs.get(trial.caseId), patch));
    } catch (fault) {
      if (!error && !['CORRUPT_LEDGER', 'ORACLE_PATH_OCCUPIED'].includes(fault.code)) throw fault;
      trials.push({ trialId: trial.trialId, caseId: trial.caseId, code: fault.code, acceptancePassed: false });
    }
  }
  const reliable = new Set(critics.filter((entry) => entry.crossFamily && !entry.unreliable).map(({ trialId }) => trialId));
  const blindness = reliable.size === trials.length ? 'cross-family' : reliable.size ? 'partial-cross-family' :
    critics.some(({ sameVendor }) => sameVendor) ? 'same-family' : 'deterministic-only';
  const tally = (passes, eligible = () => true) => [trials.filter((trial) => eligible(trial) && passes(trial)).length, trials.filter(eligible).length];
  const sum = (get) => trials.reduce((total, trial) => total + get(trial), 0);
  const counts = {
    acceptancePassRate: tally((trial) => trial.acceptancePassed),
    scopeInflationRatio: [sum((trial) => trial.prodLines ?? 0), sum((trial) => specs.get(trial.caseId).referenceCleanLines)],
    mustNotTouchViolations: [sum((trial) => trial.mustNotTouchViolations?.length ?? 0), sum((trial) => specs.get(trial.caseId).mustNotTouch?.length ?? 0)],
    reuseCompliance: tally((trial) => trial.reuseCompliance, (trial) => specs.get(trial.caseId).reuse),
    cleanMergeRate: tally((trial) => trial.cleanMerge, (trial) => specs.get(trial.caseId).family === 'parallel'),
    scopeCompliance: tally((trial) => Number.isFinite(trial.scopeInflationRatio) && trial.scopeInflationRatio <= (specs.get(trial.caseId).maxScopeRatio ?? 1.5)),
    reliableCritics: [reliable.size, trials.length],
    cliCalls: [sum((trial) => trial.cliCalls ?? 0), trials.filter((trial) => Number.isFinite(trial.cliCalls)).length],
    wallMs: [sum((trial) => trial.wallMs ?? 0), trials.filter((trial) => Number.isFinite(trial.wallMs)).length],
  };
  const metrics = { ...Object.fromEntries(Object.entries(counts).map(([name, count]) => [name, fraction(count)])),
    mustNotTouchViolations: counts.mustNotTouchViolations[0] };
  const evaluate = mode === 'evaluate' || !!options.baseline;
  for (const trial of trials) if (trial.code || trial.oracle === 'timeout') blockers.push({ ...nonGit(trial.code ?? 'ORACLE_TIMEOUT'), trialId: trial.trialId });
  if (critics.some((entry) => entry.sameVendor)) blockers.push(nonGit('CRITIC_SAME_VENDOR'));
  if (critics.some((entry) => entry.unreliable)) blockers.push(nonGit('CRITIC_UNRELIABLE'));
  if (options['require-critics'] && reliable.size !== trials.length) blockers.push(nonGit('CRITIC_REQUIRED'));
  if (evaluate) {
    const checks = { ACCEPTANCE_RATE: metrics.acceptancePassRate > 0 && metrics.acceptancePassRate >= minimum, MUST_NOT_TOUCH: metrics.mustNotTouchViolations === 0,
      SCOPE_INFLATION: metrics.scopeCompliance === 1, REUSE_COMPLIANCE: (metrics.reuseCompliance ?? 1) >= 0.9,
      CLEAN_MERGE_RATE: (metrics.cleanMergeRate ?? 1) >= 0.95 };
    for (const [code, passed] of Object.entries(checks)) if (!passed) blockers.push(nonGit(code));
  }
  const verdict = blockers.length ? 'fail' : 'pass';
  const report = { schema: 1, ...cohort, mode, arm: data.arm, vendor: data.vendor, gitVersion, totalExpected: data.expected.length, verdict,
    graduation: evaluate ? verdict === 'pass' : null, blindness, counts, metrics, trials, critics, blockers };
  await writeAtomic(join(out, 'score.json'), canonical(report));
  const lines = Object.entries(counts).sort(([a], [b]) => codePoint(a, b)).map(([name, [n, d]]) => '- ' + name + ': ' + (d ? n + '/' + d : 'N/A (0/0)'));
  const notes = critics.flatMap(({ candidate, defects }) => defects.map(({ note }) => '- ' + candidate + ': ' + note));
  const failures = blockers.map(({ code, trialId }) => '- ' + code + (trialId ? ' (' + trialId + ')' : ''));
  await writeAtomic(join(out, 'score.md'), sanitizeDashes(['# Benchmark score', '', 'Verdict: ' + verdict,
    'Blindness: ' + blindness, '', ...lines, '', ...failures, ...notes, ''].join('\n')));
  return { outcome: verdict, blockers };
}
