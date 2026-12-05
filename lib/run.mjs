import { performance } from 'node:perf_hooks';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { freshAttempt, invokeStage, resolveStageOptions } from './engine.mjs';
import {
  appendLedger, artifactMatches, artifactPin, blockedVerdict, computeNext, createVerdict, ensureDirectory,
  entryPin, escalateProfile, initRun, inspectRun, previousQa, ready, statusVerdict, withRunLock,
} from './gate.mjs';
import { Blocker, jsonLine, pathKey, readJson, writeAtomic } from './platform.mjs';
import { checkWorkspaceIgnore, loadLayer2, resolveAndPinKit, resolveRepos } from './workspace.mjs';

export async function startRun(options) {
  const workspace = resolve(options.workspace ?? '.');
  const idea = resolve(options.idea);
  const projectConfig = await loadLayer2(options.project);
  await checkWorkspaceIgnore(workspace);
  const [repos, kit] = await Promise.all([
    resolveRepos(options.repo, projectConfig),
    resolveAndPinKit({ kitFlag: options.kit, projectConfig, projectDir: projectConfig.projectDir }),
  ]);
  const runDir = await initRun({
    workspace, idea, kit, repos, projectDir: projectConfig.projectDir, profile: options.profile ?? 'standard', slug: options.slug,
  });
  const verdict = statusVerdict(await inspectRun(runDir), 'start');
  verdict.warnings.push(...repos.filter(({ id, kitId }) => id !== kitId).map(({ id, kitId }) => 'KIT_REPO_ID: ' + id + ' maps to ' + kitId));
  return verdict;
}

function need(stage, state, { finalReview = false } = {}) {
  const verdict = state.stages[stage];
  if (ready(verdict) || (finalReview && verdict?.engine?.artifacts?.reviewFinal && !verdict.stale &&
      verdict.blockers.every(({ code }) => code === 'REVIEW_BLOCKING'))) return state.latest[stage];
  throw new Blocker('STAGE_PREREQUISITE', 'A current ' + stage + ' verdict is required.', {
    outcome: verdict?.outcome === 'unknown' && !verdict.stale ? 'unknown' : 'fail', next: computeNext(state),
  });
}

async function retestPin(file, known, label) {
  if (file && known && pathKey(file) !== pathKey(known.file)) {
    throw new Blocker('QA_RETEST_MISMATCH', label + ' must point to the attested prior QA result.');
  }
  if (known && !await artifactMatches(known)) throw new Blocker('QA_RETEST_CHANGED', 'The prior QA result digest changed.');
  return known ?? (file ? await artifactPin(file) : undefined);
}

async function reviewRanges(state, options) {
  if (!options.delta) return state.repos;
  if (!options.prior) {
    const last = state.latest['review-gate']?.engine?.artifacts?.reviewFinal;
    if (last && await artifactMatches(last)) options.prior = dirname(last.file);
  }
  if (!options.prior) return state.repos;
  const dir = basename(options.prior) === 'final.json' ? dirname(options.prior) : options.prior;
  const packet = await readJson(join(dir, 'packet.json'));
  const pins = [...packet.repos, ...(packet.lineage?.unchangedRepos ?? [])];
  return state.repos.map((repo) => {
    const pinned = pins.find(({ id }) => id === (repo.kitId ?? repo.id));
    if (!pinned) throw new Blocker('DELTA_BUNDLE_MISMATCH', 'The prior review does not contain ' + repo.id);
    return { ...repo, baseRef: pinned.headSha, baseSha: pinned.headSha };
  });
}

async function stageContext(stage, state, options) {
  const projectPin = state.init.projectDir
    ? await artifactPin(join(state.init.projectDir, 'project.json'), { optional: true }) : undefined;
  const projectConfig = await loadLayer2(state.init.projectDir);
  if (projectPin && !await artifactMatches(projectPin)) {
    throw new Blocker('LAYER2_CHANGED', 'The Layer 2 project changed while loading.');
  }
  const project = projectConfig.hasProject ? projectConfig.projectDir : undefined;
  const ctx = { runDir: state.runDir, kit: state.init.kit, repos: state.repos, profile: state.profile, projectConfig, project, options };
  const upstream = {};
  const use = (name, policy) => {
    const entry = need(name, state, policy);
    upstream[name] = entryPin(entry);
    return entry.engine.artifacts;
  };
  const inputs = { repos: state.repos, upstream };
  if (projectPin) inputs.project = projectPin;
  if (stage === 'review-prep') {
    ctx.repos = await reviewRanges(state, options);
  } else if (stage === 'review-gate') {
    ctx.packet = use('review-prep').packet.file;
  } else {
    const review = use('review-gate', { finalReview: stage !== 'verify' || Boolean(options.waiver) });
    const reviewEntry = state.latest['review-gate'];
    const risk = review.risks;
    ctx.packet = review.packet.file;
    if (stage === 'qa-prep') {
      inputs.retest = await retestPin(options.retest, previousQa(state), '--retest');
      ctx.previous = inputs.retest?.file;
      ctx.risks = options.risks ?? risk.file;
      inputs.risks = await artifactPin(ctx.risks);
    } else if (stage === 'qa-gate') {
      ctx.charter = use('qa-prep').charter.file;
      const charter = state.latest['qa-prep'];
      const prior = charter.inputs.retest;
      if (options.prev && !prior) throw new Blocker('QA_RETEST_CHARTER_REQUIRED', 'Run qa prep with --retest before supplying --prev.');
      const last = state.latest['qa-gate'];
      const previous = previousQa(state);
      if (previous && (!prior || (last?.engine?.artifacts?.qaFinal &&
          last.inputs.upstream['qa-prep']?.attempt === charter.attempt))) {
        throw new Blocker('QA_RETEST_CHARTER_REQUIRED', 'Run qa prep again for the prior result.', { next: computeNext(state) });
      }
      inputs.retest = await retestPin(options.prev, prior, '--prev');
      ctx.previous = inputs.retest?.file;
      const pinnedRisks = charter.inputs.risks;
      if ((options.risks && pathKey(options.risks) !== pathKey(pinnedRisks.file)) || !await artifactMatches(pinnedRisks)) {
        throw new Blocker('QA_RISKS_CHANGED', 'Use the same risk register as the QA charter.');
      }
      ctx.risks = pinnedRisks.file;
    } else {
      ctx.reviewDir = dirname(review.reviewFinal.file);
      ctx.qaRequired = reviewEntry.engine.qaRequired;
      if (options['qa-run'] && options['skip-qa'] !== undefined) {
        throw new Blocker('CONFLICTING_QA_FLAGS', 'Choose --qa-run or --skip-qa.');
      }
      if (options['skip-qa'] === undefined && (ctx.qaRequired || options['qa-run'] || ready(state.stages['qa-gate']))) {
        ctx.qaDir = dirname(use('qa-gate').qaFinal.file);
        if (options['qa-run'] && pathKey(options['qa-run']) !== pathKey(ctx.qaDir)) {
          throw new Blocker('QA_RUN_MISMATCH', '--qa-run must point to the current attested QA result.');
        }
      }
    }
  }
  return { ctx, inputs };
}

async function nextSequence(runDir) {
  const names = await readdir(join(runDir, 'logs')).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return 1 + names.reduce((max, name) => Math.max(max, Number(/^\d+/.exec(name)?.[0] ?? 0)), 0);
}

async function currentRun(runDir) {
  const dir = resolve(runDir);
  const state = await inspectRun(dir);
  if (state.error) throw state.error;
  if (!(await lstat(dir)).isDirectory() || !(await lstat(join(dir, 'ledger.jsonl'))).isFile()) {
    throw new Blocker('UNSAFE_RUN_PATH', 'Expected a real run directory and ledger file.');
  }
  await checkWorkspaceIgnore(state.init.workspace);
  return state;
}

export async function runStage(stage, options) {
  const runDir = resolve(options.run);
  await currentRun(runDir);
  return withRunLock(runDir, async () => {
    const state = await currentRun(runDir);
    const started = performance.now();
    const { ctx, inputs } = await stageContext(stage, state, resolveStageOptions(options));
    const { attempt, out } = await freshAttempt(ctx, stage, (state.latest[stage]?.attempt ?? 0) + 1);
    Object.assign(ctx, { out, sequence: await nextSequence(runDir) });
    await ensureDirectory(join(runDir, 'inputs'));
    const common = { run: runDir, stage, profile: state.profile, attempt, inputs, baseDrift: state.baseDrift };
    let result;
    try { result = await invokeStage(stage, ctx); } catch (error) { result = blockedVerdict(error, common); }
    await ensureDirectory(out);
    const now = await inspectRun(runDir);
    const staleReasons = [];
    if (now.error) result = { ...result, ...blockedVerdict(now.error, common), engine: result.engine, receipt: null };
    else {
      for (const repo of inputs.repos) {
        const live = now.repos.find(({ id }) => id === repo.id);
        if (repo.headSha !== live.headSha) staleReasons.push('HEAD_CHANGED:' + repo.id);
        if (repo.baseSha !== live.baseSha) staleReasons.push('BASE_CHANGED:' + repo.id);
      }
      for (const [source, pin] of Object.entries(inputs.upstream)) {
        if (!now.stages[source] || now.stages[source].stale || entryPin(now.latest[source]).sha256 !== pin.sha256) {
          staleReasons.push('UPSTREAM_CHANGED:' + source);
        }
      }
      for (const key of ['project', 'risks', 'retest']) {
        if (inputs[key] && !await artifactMatches(inputs[key])) staleReasons.push('INPUT_CHANGED:' + key);
      }
    }
    const verdict = createVerdict({
      ...result, ...common, staleReasons, baseDrift: now.baseDrift ?? state.baseDrift,
      durationMs: Math.round(performance.now() - started),
    });
    if (result.receipt && ready(verdict)) {
      const receipt = join(runDir, 'ship-receipt.json');
      await writeAtomic(receipt, jsonLine(result.receipt));
      verdict.engine.artifacts.receipt = await artifactPin(receipt);
    }
    await appendLedger(runDir, { kind: 'stage-attempt', ...verdict });
    const updated = await inspectRun(runDir);
    if (updated.error) return blockedVerdict(updated.error, { ...common, warnings: updated.warnings });
    return { ...updated.stages[stage], warnings: [...updated.warnings, ...verdict.warnings], next: computeNext(updated) };
  });
}

export async function readRun(stage, options) {
  const runDir = resolve(options.run);
  if (options.profile !== undefined) {
    const original = await currentRun(runDir);
    if (escalateProfile(original.profile, options.profile, options.reason) !== original.profile) {
      await withRunLock(runDir, async () => {
        const state = await currentRun(runDir);
        const profile = escalateProfile(state.profile, options.profile, options.reason);
        if (profile !== state.profile) {
          await appendLedger(runDir, { kind: 'profile-escalation', profile, reason: options.reason, at: new Date().toISOString() });
        }
      });
    }
  }
  return statusVerdict(await inspectRun(runDir), stage);
}
