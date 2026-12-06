import { lstat, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { artifactPin, ensureDirectory } from './gate.mjs';
import { Blocker, decodeJson, gitEnv, jsonLine, readJson, runNode, sha256, writeExclusive } from './platform.mjs';
import { assertPinnedKit, kitEnvKey } from './workspace.mjs';

const option = (args, name, value) => {
  if (value !== undefined && value !== null && value !== false) {
    args.push('--' + name);
    if (value !== true) args.push(value);
  }
};
const optionsFrom = (args, options, names) => {
  for (const name of names) option(args, name, options[name]);
};
const ranges = (args, repos, namedBase = false) => {
  for (const repo of repos) {
    const base = namedBase && repo.baseRef && !repo.baseRef.includes(':') && !repo.baseRef.includes('..')
      ? repo.baseRef : repo.baseSha;
    option(args, 'range', repo.root + ':' + base + '..' + repo.headSha);
  }
};

export function buildArgv(stage, { repos, out, project, packet, risks, charter, previous, reviewDir, qaDir, options }) {
  let args;
  switch (stage) {
    case 'review-prep':
      args = ['prep', '--no-update', '--out', out];
      ranges(args, repos, true);
      option(args, 'project', project);
      optionsFrom(args, options, ['model', 'mr-desc', 'delta', 'prior', 'rebased-from', 'escalate', 'force-system', 'allow-large']);
      return args;
    case 'review-gate':
      args = ['gate', '--packet', packet, '--out', out];
      for (const file of options.findings) option(args, 'findings', file);
      optionsFrom(args, options, ['filter', 'disposition']);
      return args;
    case 'qa-prep':
      args = ['qa-prep', '--no-update', '--packet', packet, '--out', out];
      option(args, 'project', project);
      option(args, 'risks', risks);
      option(args, 'retest', previous);
      return args;
    case 'qa-gate':
      args = ['qa-gate', '--packet', packet, '--results', options.results, '--out', out, '--charter', charter];
      option(args, 'project', project);
      option(args, 'risks', risks);
      option(args, 'prev', previous);
      optionsFrom(args, options, ['escalate']);
      return args;
    case 'verify':
      args = ['verify', '--run', reviewDir];
      ranges(args, repos);
      option(args, 'project', project);
      if (qaDir && options['skip-qa'] !== undefined) throw new Blocker('CONFLICTING_QA_FLAGS', 'Choose --qa-run or --skip-qa.');
      option(args, 'qa-run', qaDir);
      optionsFrom(args, options, ['skip-qa', 'waiver', 'visual-approval']);
      return args;
    default:
      throw new TypeError('Unknown Kit stage: ' + stage);
  }
}

async function optionalArtifact(file) {
  const bytes = await readFile(file).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return bytes && { value: decodeJson(bytes), pin: { file, sha256: sha256(bytes) }, bytes };
}

const pass = () => ({ outcome: 'pass' });
const failed = (code, message, details = {}) => ({ outcome: 'fail', blockers: [{ code, message, ...details }] });
const unknown = (code, message, details = {}) => ({ ...failed(code, message, details), outcome: 'unknown' });
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const kitId = (repo) => repo.kitId ?? repo.id;
const firstNonEmptyLine = (text) => text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
const kitFailure = (result, code, fallback) =>
  failed(code, (firstNonEmptyLine(result.stderr) || fallback) + ' See the attempt logs.');

function samePins(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((repo) => actual.some((row) => row?.id === kitId(repo) &&
      row.headSha === repo.headSha && row.baseSha === repo.baseSha));
}

const packetRepos = (packet) => [...packet.repos, ...(packet.lineage?.unchangedRepos ?? [])];

async function readPrep(result, ctx, artifacts, meta) {
  if (result.exitCode === 1) return failed('REVIEW_PREP_FAILED', 'Kit prep failed. See the attempt logs.');
  const packet = await optionalArtifact(join(ctx.out, 'packet.json'));
  const value = packet?.value;
  if (!value || result.exitCode !== 0 || value.kitSha !== ctx.kit.sha || !value.packetId ||
      !Array.isArray(value.repos) || !Array.isArray(value.expectedPasses) || !value.expectedPasses.length ||
      !value.expectedPasses.every((id) => typeof id === 'string' && /^[a-zA-Z0-9._-]+$/.test(id)) ||
      !samePins(packetRepos(value), ctx.repos)) {
    return unknown('INVALID_PACKET', 'Kit did not produce a packet matching the pinned checkout and repository ranges.');
  }
  artifacts.packet = packet.pin;
  meta.expectedPasses = value.expectedPasses;
  meta.packetId = value.packetId;
  return pass();
}

async function readReview(result, ctx, artifacts, meta) {
  const final = await optionalArtifact(join(ctx.out, 'final.json'));
  const report = final ?? await optionalArtifact(join(ctx.out, 'gated.json'));
  if (!report && result.exitCode === 1) return kitFailure(result, 'REVIEW_GATE_FAILED', 'Kit review gate failed.');
  const review = report?.value;
  const packet = await optionalArtifact(ctx.packet);
  if (!review || !packet || result.exitCode !== 0 || packet.value.packetId !== review.packetId ||
      review.kitSha !== ctx.kit.sha || !samePins(review.repos, packetRepos(packet.value)) ||
      !Array.isArray(review.passes) || review.passes.length !== ctx.options.findings.length) {
    return unknown('INVALID_REVIEW_RESULT', 'Kit did not produce a review result bound to this packet.');
  }
  meta.submissions = Object.fromEntries(await Promise.all(ctx.options.findings.map(async (file) =>
    [(await readJson(file)).pass, file])));
  meta.filter = ctx.options.filter;
  meta.disposition = ctx.options.disposition;
  if (!final && review.status === 'incomplete' && Array.isArray(review.missingPasses)) {
    artifacts.gated = report.pin;
    return unknown('REVIEW_INCOMPLETE', 'Submit the missing review passes: ' + review.missingPasses.join(', '),
      { missingPasses: review.missingPasses });
  }
  if (!final && review.status === 'awaiting-filter') {
    artifacts.gated = report.pin;
    const brief = join(ctx.out, 'filter.md');
    return unknown('REVIEW_FILTER_REQUIRED', 'Run the filter pass using ' + brief, { brief });
  }
  if (!final || review.status !== 'final' || !Array.isArray(review.buckets?.blocking) || !Array.isArray(review.buckets?.optional)) {
    return unknown('INVALID_REVIEW_RESULT', 'Kit did not produce valid final review buckets.');
  }
  const risk = await optionalArtifact(join(ctx.out, 'risk-register.json'));
  if (!record(risk?.value)) return unknown('INVALID_RISK_REGISTER', 'The final review is missing its risk register.');
  const packetCopy = join(ctx.out, 'packet.json');
  await writeFile(packetCopy, packet.bytes, { flag: 'wx' });
  artifacts.packet = await artifactPin(packetCopy);
  artifacts.reviewFinal = final.pin;
  artifacts.risks = risk.pin;
  meta.undisposedOptional = review.buckets.optional.filter((finding) => !finding.disposition).length;
  const { prodChangedLines, prodChangedFiles, lineage } = packet.value;
  meta.qaRequired = Boolean(ctx.projectConfig.qa && Object.keys(ctx.projectConfig.qa).length &&
    (prodChangedLines > 0 || prodChangedFiles > 0 || lineage?.rootProdLines > 0 || lineage?.cumulativeFixLines > 0)) ||
    risk.value.visualRequirements?.screenshotsRequired === true;
  const blockers = [];
  if (review.buckets.blocking.length) {
    blockers.push({ code: 'REVIEW_BLOCKING', message: 'The final review has blocking findings.' });
  }
  if (ctx.profile === 'critical' && meta.undisposedOptional) {
    blockers.push({ code: 'CRITICAL_UNDISPOSED_OPTIONAL', message: 'Record a disposition for every optional finding.' });
  }
  return blockers.length ? { outcome: 'fail', blockers } : pass();
}

async function readCharter(result, ctx, artifacts, meta) {
  const charter = await optionalArtifact(join(ctx.out, 'qa-charter.json'));
  if (!charter && result.exitCode === 1) return kitFailure(result, 'QA_PREP_FAILED', 'Kit QA prep failed.');
  if (result.exitCode !== 0 || !record(charter?.value) || !Array.isArray(charter.value.families) ||
      !ctx.repos.every((repo) => charter.value.revisions?.[kitId(repo)] === repo.headSha)) {
    return unknown('INVALID_QA_CHARTER', 'Kit did not produce a valid QA charter.');
  }
  artifacts.charter = charter.pin;
  if (charter.value.retest?.escalate === true) {
    meta.escalated = true;
    return { ...pass(), warnings: ['QA_RETEST_ESCALATED: fixRound > 2; qa-gate will pass only if every open check passes, otherwise ESCALATE.'] };
  }
  return pass();
}

async function readQa(result, ctx, artifacts) {
  const final = await optionalArtifact(join(ctx.out, 'qa-final.json'));
  if (!final) return result.exitCode === 1 ? failed('QA_GATE_FAILED', 'Kit QA gate failed. See the attempt logs.')
    : unknown('MISSING_QA_FINAL', 'Kit did not produce qa-final.json.');
  const value = final.value;
  const packet = await readJson(ctx.packet);
  if (value?.packetId !== packet.packetId || !ctx.repos.every((repo) => value.revisions?.[kitId(repo)] === repo.headSha)) {
    return unknown('INVALID_QA_FINAL', 'QA result does not match the packet and repository heads.');
  }
  artifacts.qaFinal = final.pin;
  switch (value.verdict) {
    case 'PASS': return result.exitCode === 0 ? pass() : unknown('INVALID_QA_FINAL', 'Kit returned a nonzero exit with QA PASS.');
    case 'FAIL':
    case 'ESCALATE': return failed('QA_' + value.verdict, 'Kit QA verdict: ' + value.verdict);
    case 'INCOMPLETE': return unknown('QA_INCOMPLETE', 'Kit QA results are incomplete.');
    default: return unknown('INVALID_QA_FINAL', 'Kit returned an unrecognized QA verdict.');
  }
}

async function readVerify(result, ctx) {
  if (result.exitCode === 1) {
    return failed('VERIFY_FAILED', firstNonEmptyLine(result.stderr) || 'Kit verification failed. See the attempt logs.');
  }
  const receipt = decodeJson(result.stdout);
  const packet = await readJson(join(ctx.reviewDir, 'packet.json'));
  if (result.exitCode !== 0 || receipt?.verified !== true || receipt.packetId !== packet.packetId ||
      !samePins(receipt.repos, ctx.repos)) {
    return unknown('INVALID_VERIFY_RESULT', 'Kit verification did not match the run packet and every repository revision.');
  }
  const status = receipt.qa?.status ?? 'NOT_REQUIRED';
  const checks = [{ id: 'qa', status }];
  if (ctx.profile === 'critical' && status === 'SKIPPED') {
    return { ...failed('CRITICAL_QA_SKIPPED', 'Critical runs cannot skip QA.'), checks };
  }
  if (!['PASS', 'SKIPPED', 'NOT_REQUIRED'].includes(status) ||
      (ctx.qaRequired && status !== 'PASS' && status !== 'SKIPPED') ||
      (ctx.options['skip-qa'] !== undefined && status !== 'SKIPPED')) {
    return { ...unknown('INVALID_VERIFY_QA', 'Kit did not verify the required QA evidence.'), checks };
  }
  return { ...pass(), checks, receipt };
}

const readers = {
  'review-prep': readPrep, 'review-gate': readReview, 'qa-prep': readCharter, 'qa-gate': readQa, verify: readVerify,
};

async function recordLogs(ctx, stage, argv, result) {
  const dir = join(ctx.runDir, 'logs');
  await ensureDirectory(dir);
  const prefix = join(dir, String(ctx.sequence).padStart(4, '0') + '-' + stage);
  const logs = { stdout: prefix + '.stdout.log', stderr: prefix + '.stderr.log', meta: prefix + '.meta.json' };
  const { stdout, stderr, ...processResult } = result;
  await Promise.all([
    writeFile(logs.stdout, stdout, { flag: 'wx' }),
    writeFile(logs.stderr, stderr, { flag: 'wx' }),
    writeExclusive(logs.meta, jsonLine({ argv, kitSha: ctx.kit.sha, ...processResult })),
  ]);
  return { logs, ...processResult };
}

export async function freshAttempt(ctx, stage, start) {
  const parent = join(ctx.runDir, 'stages', stage);
  await ensureDirectory(dirname(parent));
  await ensureDirectory(parent);
  for (let attempt = start; ; attempt++) {
    const out = join(parent, 'attempt-' + attempt);
    const occupied = await lstat(out).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (!occupied) return { attempt, out };
  }
}

export function kitEnvironment(repos) {
  const env = { ...gitEnv, AI_REVIEW_KIT_AUTO_UPDATE: '0' };
  for (const repo of repos) {
    env[kitEnvKey(repo.id)] = repo.root;
    env[kitEnvKey(kitId(repo))] = repo.root;
  }
  return env;
}

export async function invokeStage(stage, ctx) {
  await assertPinnedKit(ctx.kit);
  const argv = buildArgv(stage, ctx);
  const result = await runNode(join(ctx.kit.absPath, 'cli.mjs'), argv, {
    cwd: ctx.runDir, env: kitEnvironment(ctx.repos), timeout: 120_000,
  });
  const engine = { stage, out: ctx.out, ...await recordLogs(ctx, stage, argv, result), artifacts: {} };
  if (result.error || result.timedOut || result.signal || result.exitCode === null) {
    return { ...unknown('KIT_PROCESS_FAILED', 'Kit could not complete. See the process logs.'), engine };
  }
  await assertPinnedKit(ctx.kit);
  try {
    return { ...await readers[stage](result, ctx, engine.artifacts, engine), engine };
  } catch (error) {
    return { ...unknown('INVALID_KIT_ARTIFACT', error.message), engine };
  }
}

export function resolveStageOptions(options) {
  const resolved = { ...options };
  for (const name of ['file', 'critic', 'mr-desc', 'prior', 'rebased-from', 'filter', 'disposition', 'risks', 'retest',
    'results', 'prev', 'qa-run', 'waiver', 'visual-approval', 'observe']) {
    if (options[name] !== undefined) resolved[name] = resolve(options[name]);
  }
  for (const name of ['findings', 'lens']) if (options[name]) resolved[name] = options[name].map((file) => resolve(file));
  return resolved;
}
