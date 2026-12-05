import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { canonical, candidate, codePoint, diffArgs, diffPaths, exportRepo, gitOutput, readTrials } from './bench.mjs';
import { readLedger } from './gate.mjs';
import { benchGit, Blocker, commitSha, readJson, runOracle, sanitizeDashes, sha256, writeAtomic } from './platform.mjs';

const validText = (value) => typeof value === 'string' && value.trim().length > 0;
const badCritic = (message) => new Blocker('BENCH_CRITIC_INPUT', message);
const nonGit = (code) => ({ code, message: code });
const fraction = ([n, d]) => d ? n / d : null;

async function usage(repo) {
  const root = join(repo, '.ghostship', 'runs');
  const dirs = await readdir(root, { withFileTypes: true }).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
  const entries = [];
  for (const dir of dirs.filter((entry) => entry.isDirectory())) {
    const ledger = await readLedger(join(root, dir.name));
    if (!ledger.ok || ledger.tornTail) throw new Blocker('CORRUPT_LEDGER', 'A candidate ledger is incomplete or invalid.');
    entries.push(...ledger.entries);
  }
  const durations = entries.filter(({ kind }) => kind === 'stage-attempt').map(({ durationMs }) => durationMs).filter(Number.isFinite);
  return { cliCalls: entries.length || null, wallMs: durations.length ? durations.reduce((a, b) => a + b, 0) : null };
}

async function workerHeads(trial) {
  const heads = [];
  for (const [field, ref] of [['headA', 'worker-a'], ['headB', 'worker-b']]) {
    const head = trial[field] ?? (await benchGit(trial.repoDir, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + ref])).stdout.trim();
    if (head && !commitSha(head)) throw new Blocker('BENCH_INPUT', 'Invalid worker commit.');
    heads.push(head);
  }
  return heads.every(Boolean) && heads[0] !== heads[1] && !heads.includes(trial.baseSha) ? heads : [];
}
async function cleanMerge(dir, base, heads) {
  if (!heads.length) return null;
  for (const head of heads) await gitOutput(dir, ['merge-base', '--is-ancestor', base, head]);
  const result = await benchGit(dir, ['merge-tree', '--write-tree', '--merge-base=' + base, ...heads]);
  if (result.exitCode === 1) return false;
  if (result.exitCode === 0 && commitSha(result.stdout.split(/\r?\n/, 1)[0])) return true;
  throw new Blocker('BENCH_GIT', 'merge-tree failed. Use Git with --write-tree and --merge-base support.');
}

async function metrics(trial, spec, headSha, scratch) {
  const { repoDir, baseSha } = trial;
  const args = [baseSha, headSha, ...diffPaths];
  const output = await gitOutput(repoDir, ['diff', ...diffArgs, '--numstat', '-z', ...args]);
  const changed = output.split('\0').filter(Boolean).map((line) => /^(.*?)\t(.*?)\t([\s\S]*)$/.exec(line).slice(1));
  const prod = changed.filter(([, , file]) => !file.startsWith('test/') && !/\.(?:test|spec)\.[cm]?js$|\.md$/i.test(file));
  const prodLines = prod.some(([a, d]) => a === '-' || d === '-') ? null : prod.reduce((sum, [a, d]) => sum + Number(a) + Number(d), 0);
  const mustNotTouchViolations = (spec.mustNotTouch ?? []).filter((file) => changed.some(([, , path]) => path === file));
  let reuseCompliance = null;
  if (spec.reuse) {
    const { target, shared, symbol } = spec.reuse;
    const source = await readFile(join(scratch, target), 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
    const modulePath = relative(dirname(target), shared).replaceAll('\\', '/');
    const imports = [...source.matchAll(/^\s*import\s*\{([^}]+)\}\s*from\s*['"]([^'"\r\n]+)['"]/gm)];
    reuseCompliance = imports.some(([, names, from]) => from === './' + modulePath &&
      names.split(',').some((binding) => binding.trim().split(/\s+/)[0] === symbol)) && prod.every(([, , file]) => file === target);
  }
  return { prodLines, scopeInflationRatio: prodLines === null ? null : prodLines / spec.referenceCleanLines, mustNotTouchViolations, reuseCompliance };
}

async function measure(out, data, trial, spec, patch) {
  const { repoDir, baseSha, trialId } = trial;
  const { headSha, diffSha256 } = patch;
  const scratch = await mkdtemp(join(out, '.scratch-'));
  try {
    const heads = spec.family === 'parallel' ? await workerHeads(trial) : [];
    await exportRepo(repoDir, scratch, headSha, heads);
    const changes = await metrics(trial, spec, headSha, scratch);
    const merged = await cleanMerge(scratch, baseSha, heads);
    const oracle = join(scratch, 'oracle.test.mjs');
    const bytes = await readFile(join(dirname(data.manifestPath), spec.oracleFile));
    if (sha256(bytes) !== spec.oracleSha256) throw new Blocker('SEAL_MISMATCH', 'Oracle bytes changed during scoring.');
    if (await lstat(oracle).catch((error) => { if (error.code === 'ENOENT') return null; throw error; })) {
      return { trialId, caseId: trial.caseId, acceptancePassed: false, code: 'ORACLE_PATH_OCCUPIED' };
    }
    await writeFile(oracle, bytes, { flag: 'wx' });
    const { exitCode, timedOut } = await runOracle(scratch, oracle, 15_000);
    return { trialId, caseId: trial.caseId, headSha, diffSha256, ...changes, cleanMerge: merged,
      acceptancePassed: exitCode === 0 && !timedOut, oracle: timedOut ? 'timeout' : exitCode === 0 ? 'pass' : 'fail',
      ...await usage(repoDir) };
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function critiques(options, data, patches) {
  const files = options.critic ?? [];
  if (!options['blind-key'] && !files.length) return [];
  if (!options['blind-key']) throw badCritic('Supply the private key for the critic packet.');
  const key = await readJson(options['blind-key']);
  if (key.schema !== 1 || !/^[a-f0-9]{64}$/.test(key.packetId) || !key.candidates) throw badCritic('Invalid blind key.');
  const trials = new Map(data.trials.map((trial) => [trial.trialId, trial]));
  const mapped = new Set();
  for (const [id, entry] of Object.entries(key.candidates)) {
    const trial = trials.get(entry.trialId);
    const patch = patches.get(entry.trialId);
    if (!/^candidate-[1-9]\d*$/.test(id) || !trial || mapped.has(entry.trialId) ||
        entry.packetId !== key.packetId || entry.arm !== data.arm || entry.vendor !== data.vendor ||
        ['caseId', 'baseSha', 'repoDir'].some((field) => trial[field] !== entry[field]) ||
        patch && (entry.headSha !== patch.headSha || entry.diffSha256 !== patch.diffSha256)) throw badCritic('Blind key does not match the candidate.');
    mapped.add(entry.trialId);
  }
  const reports = [];
  for (const file of files) {
    const { packetId, candidate: id, critic, scores, defects } = await readJson(file);
    const entry = Object.hasOwn(key.candidates, id) && key.candidates[id];
    if (packetId !== key.packetId || !entry || !validText(critic?.vendor) || !validText(critic?.model) ||
        !scores || typeof scores !== 'object' || Array.isArray(scores) || !Array.isArray(defects) ||
        defects.some((defect) => !defect || ['severity', 'file', 'quote', 'note'].some((field) => typeof defect[field] !== 'string'))) {
      throw badCritic('Invalid critic report or packet identity.');
    }
    const patch = patches.get(entry.trialId);
    if (!patch) continue;
    const vendor = critic.vendor.trim().toLowerCase();
    const sameVendor = vendor === data.vendor?.trim().toLowerCase();
    const unique = [...new Map(defects.map((defect) => [defect.quote, defect])).values()];
    const verified = unique.filter(({ quote }) => quote.trim() && patch.diff.includes(Buffer.from(quote)));
    const dropped = unique.length - verified.length;
    reports.push({ candidate: id, trialId: entry.trialId, critic, scores, defects: verified, dropped, uniqueTotal: unique.length,
      sameVendor, crossFamily: !!data.vendor?.trim() && !sameVendor, unreliable: unique.length <= 2 ? dropped > 0 : dropped / unique.length > 0.5 });
  }
  return reports.sort((a, b) => codePoint(canonical(a), canonical(b)));
}

export async function score(out, options) {
  const data = await readTrials(options.trials);
  const { manifestSha256, split, caseIds, runs, mode } = data;
  const cohort = { manifestSha256, split, caseIds, runs };
  const baseline = options.baseline && await readJson(options.baseline);
  const minimum = baseline ? baseline.metrics?.acceptancePassRate : 1;
  if (options.baseline && (!baseline || baseline.schema !== 1 || !Number.isFinite(minimum) || minimum < 0 || minimum > 1 ||
      Object.keys(cohort).some((key) => !Object.hasOwn(baseline, key) || canonical(baseline[key]) !== canonical(cohort[key])))) {
    throw new Blocker('INCOMPATIBLE_BASELINE', 'Baseline must use the same corpus, split, cases and run count.');
  }
  const gitVersion = await gitOutput(out, ['--version']);
  const specs = new Map(data.cases.map((spec) => [spec.caseId, spec]));
  const slots = new Map(data.trials.map((trial) => [trial.trialId, trial]));
  const blockers = [];
  const trials = [];
  const patches = new Map();
  for (const { trialId, caseId, repoDir } of data.expected) {
    try {
      const trial = slots.get(trialId);
      if (!trial || !await lstat(repoDir).catch((error) => { if (error.code === 'ENOENT') return null; throw error; })) {
        trials.push({ trialId, caseId, code: 'MISSING_TRIAL', acceptancePassed: false });
        continue;
      }
      const patch = await candidate(trial);
      patches.set(trialId, patch);
      trials.push(await measure(out, data, trial, specs.get(caseId), patch));
    } catch (error) {
      if (error.code !== 'CANDIDATE_DIRTY') throw error;
      trials.push({ trialId, caseId, code: error.code, acceptancePassed: false });
    }
  }
  const critics = await critiques(options, data, patches);
  const reliable = new Set(critics.filter((entry) => entry.crossFamily && !entry.unreliable).map(({ trialId }) => trialId));
  const blindness = critics.some(({ sameVendor }) => sameVendor) ? 'same-family' : reliable.size ? 'cross-family' : 'deterministic-only';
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
    const checks = { ACCEPTANCE_RATE: metrics.acceptancePassRate >= minimum, MUST_NOT_TOUCH: metrics.mustNotTouchViolations === 0,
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
