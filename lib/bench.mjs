import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { corpus } from './bench-corpus.mjs';
import { createVerdict } from './gate.mjs';
import { benchGit, Blocker, decodeJson, escapeDashes, pathKey, readJson, sanitizeDashes, sha256, writeAtomic, writeExclusive } from './platform.mjs';

export const codePoint = (a, b) => a < b ? -1 : Number(a > b);
const diffArgs = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];
const reserved = ':(top,icase,literal).ghostship';
export function canonical(value) {
  const keys = new Set();
  JSON.stringify(value, (key, entry) => { keys.add(key); return entry; });
  return escapeDashes(JSON.stringify(value, [...keys].sort(codePoint))) + '\n';
}
export const fail = (code, message) => new Blocker(code, message, { outcome: 'fail' });
const invalid = (message) => new Blocker('BENCH_INPUT', message);
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error; });
const under = (parent, child) => pathKey(child) === pathKey(parent) || pathKey(child).startsWith(pathKey(parent) + '/');

async function realDestination(file) {
  try { return await realpath(file); } catch (error) {
    if (error.code !== 'ENOENT' || dirname(file) === file) throw error;
    return join(await realDestination(dirname(file)), basename(file));
  }
}
async function outsideRepo(dir) {
  for (let cursor = dir; ; cursor = dirname(cursor)) {
    if (await exists(cursor)) {
      const actual = await realpath(cursor);
      if (await exists(join(actual, '.git')) || await exists(join(actual, 'HEAD')) && await exists(join(actual, 'objects'))) {
        throw invalid('Benchmark outputs must be outside existing Git repositories.');
      }
      cursor = actual;
    }
    if (dirname(cursor) === cursor) break;
  }
}
async function fresh(dir) {
  await outsideRepo(dir);
  await mkdir(dir, { recursive: true });
  if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length) throw invalid('Use an empty output directory.');
}
export async function gitOutput(dir, args, opts) {
  const result = await benchGit(dir, args, opts);
  if (result.exitCode !== 0) throw new Blocker('BENCH_GIT', args[0] + ' failed: ' + result.stderr.toString().trim());
  return opts?.encoding === 'buffer' ? result.stdout : result.stdout.trim();
}
const identity = Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((role) =>
  Object.entries({ NAME: 'Ghostship fixture', EMAIL: 'fixture@example.invalid', DATE: '2026-01-01T00:00:00 +0000' })
    .map(([key, value]) => ['GIT_' + role + '_' + key, value])));
const init = (dir) => gitOutput(dir, ['init', '--template=', '--object-format=sha1', '--initial-branch=main']);
const sealFor = (manifest, bytes) => ({ manifestSha256: sha256(bytes),
  cases: Object.fromEntries(manifest.cases.map((spec) => [spec.caseId, sha256(canonical(spec))])) });

async function buildCorpus(out) {
  await fresh(out);
  const cases = [];
  for (const { files, test, ...spec } of corpus()) {
    const repo = 'repos/' + spec.caseId;
    const oracleFile = 'oracle/' + spec.caseId + '/oracle.test.mjs';
    const dir = join(out, repo);
    for (const [file, bytes] of Object.entries({ '.gitignore': '/.ghostship/\n', ...files })) {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), bytes, { flag: 'wx' });
    }
    await init(dir);
    await gitOutput(dir, ['add', '--all']);
    await gitOutput(dir, ['commit', '--no-gpg-sign', '-m', 'Synthetic base'], { env: identity });
    await mkdir(dirname(join(out, oracleFile)), { recursive: true });
    await writeAtomic(join(out, oracleFile), test);
    cases.push({ ...spec, repo, oracleFile, commitCount: 1, baseSha: await gitOutput(dir, ['rev-parse', 'HEAD']),
      oracleSha256: sha256(test), oracleBlobOid: await gitOutput(dir, ['hash-object', '--stdin'], { input: test }) });
  }
  const manifest = { schema: 1, cases };
  const bytes = canonical(manifest);
  await writeAtomic(join(out, 'manifest.json'), bytes);
  await writeAtomic(join(out, 'seal.json'), canonical({ ...sealFor(manifest, bytes), sealedAt: new Date().toISOString() }));
}

async function sealed(manifestPath) {
  try {
    const sealPath = join(dirname(manifestPath), 'seal.json');
    const bytes = await readFile(manifestPath);
    const manifest = JSON.parse(bytes);
    const { sealedAt, ...seal } = await readJson(sealPath);
    if (manifest.schema !== 1 || canonical(seal) !== canonical(sealFor(manifest, bytes))) throw invalid('Digest differs.');
    for (const spec of manifest.cases) {
      if (sha256(await readFile(join(dirname(manifestPath), spec.oracleFile))) !== spec.oracleSha256) throw invalid('Oracle differs.');
    }
    return { manifest, sealPath, manifestSha256: seal.manifestSha256 };
  } catch {
    throw new Blocker('SEAL_MISMATCH', 'The sealed corpus manifest or oracle bytes are missing or changed.');
  }
}
const mkdirRepo = async (dir) => { await mkdir(dir, { recursive: true }); await init(dir); };
async function exportRepo(source, target, head) {
  const pack = await gitOutput(source, ['pack-objects', '--stdout', '--revs'], { input: head + '\n', encoding: 'buffer' });
  await mkdirRepo(target);
  await gitOutput(target, ['index-pack', '--stdin'], { input: pack });
  await gitOutput(target, ['-c', 'core.logAllRefUpdates=false', 'checkout', '-B', 'main', head]);
}
async function checkOracleAbsent(repo, oid) {
  const result = await benchGit(repo, ['cat-file', '-e', oid]);
  if (result.exitCode === 0) throw new Blocker('ORACLE_LEAK', 'An oracle blob is present in benchmark Git objects.');
  if (result.exitCode !== 1) throw invalid('Could not inspect benchmark Git objects.');
}

function selection(manifest, split, caseIds) {
  const cases = manifest.cases.filter((spec) => (split === 'all' || spec.split === split) && (!caseIds || caseIds.includes(spec.caseId)));
  if (!cases.length || caseIds && cases.length !== caseIds.length) throw invalid('Select existing cases from the requested split.');
  return cases;
}
const validateGrid = (mode, split, runs) => {
  if (!['evaluate', 'record-control'].includes(mode) || !['train', 'heldout', 'all'].includes(split) ||
      !Number.isSafeInteger(runs) || runs < 1) throw invalid('Choose a valid mode, split and positive run count.');
};
const taskText = (spec) => sanitizeDashes('# Task\n\n' + spec.task + '\n');
const grid = (out, cases, runs) => cases.flatMap(({ caseId, baseSha }) => Array.from({ length: runs }, (_, index) =>
  ({ trialId: caseId + '/run-' + (index + 1), caseId, baseSha }))).map((trial, index) =>
  ({ ...trial, repoDir: join(out, 'trials', 't-' + String(index + 1).padStart(2, '0'), 'repo') }));
const prepareSeal = ({ manifestSha256, mode, split, runs, caseIds }, bytes) =>
  ({ manifestSha256, mode, split, runs, caseIds, trialsSha256: sha256(bytes) });
async function prepare(out, options) {
  const manifestPath = resolve(options.manifest);
  const { manifest, sealPath, manifestSha256 } = await sealed(manifestPath);
  const { arm, vendor = null, split = 'all', mode = 'evaluate' } = options;
  const runs = Number(options.runs ?? 1);
  validateGrid(mode, split, runs);
  const cases = selection(manifest, split, options.cases?.split(','));
  await fresh(out);
  for (const spec of cases) await checkOracleAbsent(join(dirname(manifestPath), spec.repo), spec.oracleBlobOid);
  const trials = grid(out, cases, runs);
  for (const trial of trials) {
    const spec = cases.find(({ caseId }) => caseId === trial.caseId);
    await exportRepo(join(dirname(manifestPath), spec.repo), trial.repoDir, trial.baseSha);
    const count = await gitOutput(trial.repoDir, ['rev-list', '--count', 'HEAD']);
    if (count !== String(spec.commitCount) || await gitOutput(trial.repoDir, ['rev-parse', 'HEAD']) !== trial.baseSha) throw invalid('Unexpected trial history.');
    await checkOracleAbsent(trial.repoDir, spec.oracleBlobOid);
    await writeAtomic(join(dirname(trial.repoDir), 'TASK.md'), taskText(spec));
    await writeAtomic(join(dirname(trial.repoDir), 'INSTRUCTIONS.md'), 'Work in repo/ and commit your solution. Keep the worktree clean.\n');
  }
  const data = { schema: 1, mode, arm, vendor, split, runs, manifestPath, manifestSha256, sealPath,
    caseIds: cases.map(({ caseId }) => caseId), trials };
  const bytes = canonical(data);
  await writeAtomic(join(out, 'trials.json'), bytes);
  await writeExclusive(join(out, 'prepare-seal.json'), canonical(prepareSeal(data, bytes)));
}

export async function readTrials(file) {
  let data;
  try {
    const bytes = await readFile(file);
    data = decodeJson(bytes);
    const pin = await readJson(join(dirname(file), 'prepare-seal.json'));
    if (canonical(pin) !== canonical(prepareSeal(data, bytes))) throw invalid('Trial digest differs.');
  } catch {
    throw new Blocker('SEAL_MISMATCH', 'The prepared trials index or its seal is missing or changed.');
  }
  const { manifest, manifestSha256, sealPath } = await sealed(data.manifestPath);
  if (data.manifestSha256 !== manifestSha256 || pathKey(data.sealPath) !== pathKey(sealPath)) throw new Blocker('SEAL_MISMATCH', 'Trial corpus pin differs.');
  validateGrid(data.mode, data.split, data.runs);
  if (data.schema !== 1 || typeof data.arm !== 'string' || !data.arm.trim() ||
      !(data.vendor === null || typeof data.vendor === 'string') || !Array.isArray(data.caseIds) || !Array.isArray(data.trials)) {
    throw invalid('Invalid trials document.');
  }
  const cases = selection(manifest, data.split, data.caseIds);
  if (canonical(data.caseIds) !== canonical(cases.map(({ caseId }) => caseId))) throw invalid('Trial cases must be in canonical order.');
  const expected = grid(dirname(resolve(file)), cases, data.runs);
  const slots = new Map(expected.map((trial) => [trial.trialId, trial]));
  for (const trial of data.trials) {
    const slot = slots.get(trial.trialId);
    if (!slot || pathKey(slot.repoDir) !== pathKey(trial.repoDir) || slot.caseId !== trial.caseId || slot.baseSha !== trial.baseSha) throw invalid('Invalid or duplicate trial slot.');
    slots.delete(trial.trialId);
  }
  return { ...data, cases, expected };
}

async function candidate(trial, scratch) {
  const { repoDir, baseSha } = trial;
  if (pathKey(await gitOutput(repoDir, ['rev-parse', '--show-toplevel'])) !== pathKey(repoDir)) throw fail('CANDIDATE_REPO', 'Expected a standalone candidate repo.');
  const [reservedPaths, status, headSha] = await Promise.all([
    gitOutput(repoDir, ['ls-files', '--', reserved]),
    gitOutput(repoDir, ['status', '--porcelain=v1', '--untracked-files=all']),
    gitOutput(repoDir, ['rev-parse', 'HEAD']),
  ]);
  const fault = (code, message) => Object.assign(fail(code, message), { headSha });
  const tracked = () => fault('RESERVED_PATH_TRACKED', trial.trialId + ' tracks the reserved .ghostship path.');
  if (reservedPaths) throw tracked();
  if (status) throw fault('CANDIDATE_DIRTY', trial.trialId + ' has uncommitted changes.');
  if ((await benchGit(repoDir, ['merge-base', '--is-ancestor', baseSha, headSha])).exitCode !== 0) {
    throw fault('NON_DESCENDANT_HEAD', trial.trialId + ' does not descend from its prepared base.');
  }
  try { await exportRepo(repoDir, scratch, headSha); }
  catch (error) {
    if (error.code !== 'BENCH_GIT') throw error;
    throw fault('CANDIDATE_CHECKOUT', 'Could not export a checkout for ' + trial.trialId + '.');
  }
  const args = [baseSha, headSha, '--'];
  const [reservedHistory, diff, numstat] = await Promise.all([
    gitOutput(scratch, ['log', '--full-history', '--format=%H', baseSha + '..' + headSha, '--', reserved]),
    gitOutput(scratch, ['diff', ...diffArgs, '--binary', ...args], { encoding: 'buffer' }),
    gitOutput(scratch, ['diff', ...diffArgs, '--numstat', '-z', ...args]),
  ]);
  if (reservedHistory) throw tracked();
  const changed = numstat.split('\0').filter(Boolean).map((line) => /^(.*?)\t(.*?)\t([\s\S]*)$/.exec(line).slice(1));
  return { scratch, headSha, diff, diffSha256: sha256(diff), changed };
}

export async function inspectTrials(data, scratch) {
  const slots = new Map(data.trials.map((trial) => [trial.trialId, trial]));
  const results = [];
  for (const [index, slot] of data.expected.entries()) {
    const trial = slots.get(slot.trialId);
    try {
      if (!trial || !await exists(trial.repoDir)) throw fail('MISSING_TRIAL', 'Missing trial ' + slot.trialId + '.');
      results.push({ trial, patch: await candidate(trial, join(scratch, String(index))) });
    } catch (error) {
      if (error.outcome !== 'fail' && error.code !== 'BENCH_GIT') throw error;
      results.push({ trial: slot, error });
    }
  }
  return results;
}

export async function withScratch(parent, work) {
  const scratch = await mkdtemp(join(parent, '.scratch-'));
  try { return await work(scratch); }
  finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5 }); }
}

export const packetIdFor = (manifestSha256, seed, candidates) => sha256(canonical({ manifestSha256, seed, candidates }));

async function anonymize(out, options, scratch) {
  const data = await readTrials(options.trials);
  const seed = options.seed ?? '0';
  if (!/^[a-f0-9]+$/i.test(seed)) throw invalid('Use a hex seed.');
  const order = (await inspectTrials(data, scratch)).map((row) => ({ ...row, order: sha256(seed + ':' + row.trial.trialId) }))
    .sort((a, b) => codePoint(a.order, b.order));
  const candidates = {};
  const diffs = new Map();
  for (const { trial, patch, error } of order) {
    if (error) throw fail(error.code, error.message);
    const { headSha, diffSha256, diff } = patch;
    const { trialId, caseId, repoDir, baseSha } = trial;
    const id = 'candidate-' + (diffs.size + 1);
    diffs.set(id, diff);
    candidates[id] = { trialId, caseId, repoDir, baseSha, arm: data.arm, vendor: data.vendor, headSha, diffSha256 };
  }
  const packetId = packetIdFor(data.manifestSha256, seed, candidates);
  const keyOut = resolve(options['key-out'] ?? join(dirname(out), 'blind-key-' + packetId + '.json'));
  const [publicDir, privateFile] = await Promise.all([realDestination(out), realDestination(keyOut)]);
  if (under(publicDir, privateFile) || under(privateFile, publicDir)) throw invalid('Keep the blind key outside the public packet.');
  if (await exists(keyOut)) throw invalid('Choose a new path for the private blind key.');
  await outsideRepo(dirname(keyOut));
  await mkdir(dirname(keyOut), { recursive: true });
  await fresh(out);
  for (const [id, entry] of Object.entries(candidates)) {
    const dir = join(out, id);
    await mkdir(dir);
    await writeAtomic(join(dir, 'TASK.md'), taskText(data.cases.find(({ caseId }) => caseId === entry.caseId)));
    await writeFile(join(dir, 'diff.patch'), diffs.get(id), { flag: 'wx' });
  }
  await writeAtomic(join(out, 'critic-brief.md'), sanitizeDashes('# Blind critique\n\nPacket ID: ' + packetId +
    '\n\nUse the task and patch to return JSON { packetId, critic: { vendor, model }, candidate, scores, defects: [{ severity, file, quote, note }] }.\n' +
    'Return one result per candidate. Use the repository-relative file path and quote the corresponding hunk verbatim from diff.patch.\n'));
  await writeFile(keyOut, canonical({ schema: 1, packetId, seed, candidates }), { flag: 'wx', mode: 0o600 });
  return { inputs: { packetId }, next: [keyOut] };
}

export async function runBench(stage, options) {
  const out = resolve(options.out);
  let result;
  if (stage === 'bench-build-corpus') await buildCorpus(out);
  if (stage === 'bench-prepare') await prepare(out, options);
  if (stage === 'bench-anonymize') result = await withScratch(tmpdir(), (scratch) => anonymize(out, options, scratch));
  if (stage === 'bench-score') {
    await fresh(out);
    const { score } = await import('./bench-score.mjs');
    result = await withScratch(out, (scratch) => score(out, options, scratch));
  }
  return createVerdict({ stage, outcome: 'pass', ...result });
}
