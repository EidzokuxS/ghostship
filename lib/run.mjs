import { performance } from 'node:perf_hooks';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { amend, brief } from './brief.mjs';
import { buildGate, sliceBuildGate } from './build-gate.mjs';
import { contract } from './contract.mjs';
import { freshAttempt, invokeStage, resolveStageOptions } from './engine.mjs';
import {
  appendLedger, artifactMatches, artifactPin, blockedVerdict, computeNext, contractRequired, createVerdict, ensureDirectory,
  entryPin, escalateProfile, initRun, inspectRun, planRequired, previousQa, previousReview, ready, stageStaleness,
  requireStrictMode, statusVerdict, strictStages, visualQaRequired, withRunLock, worldRequired,
} from './gate.mjs';
import { plan } from './plan.mjs';
import { loopClosed, loopInit, loopOrbit, loopRef, loopReinject, orbitLimit, pendingInit } from './loop.mjs';
import { Blocker, decodeJson, jsonLine, pathKey, readJson, sha256, shellCommand, writeAtomic } from './platform.mjs';
import { checkWorkspaceIgnore, loadLayer2, resolveAndPinKit, resolveRepos } from './workspace.mjs';
import { checkWorktrees, worldCheck, worldReinject, worldSpec } from './world.mjs';

export async function startRun(options) {
  if (options.world && options.loop) throw new Blocker('CLI_USAGE', 'Choose --world or --loop.');
  if (options['require-lens'] && !options.world && !options.loop) throw new Blocker('CLI_USAGE', 'Use --require-lens with --world or --loop.');
  const profile = options.profile ?? 'standard', vendor = options.vendor?.trim() || null;
  if (options.loop && (options['require-lens'] || profile === 'critical') && !vendor) {
    throw new Blocker('LOOP_VENDOR_REQUIRED', 'Identify the implementing vendor with --vendor.', { outcome: 'fail' });
  }
  if (options['no-kit'] && options.kit !== undefined) throw new Blocker('CLI_USAGE', 'Choose --no-kit or --kit.');
  const maxOrbits = Number(options['max-orbits'] ?? 12);
  if (options['max-orbits'] !== undefined && (!options.loop || !/^\d+$/.test(options['max-orbits']) || !orbitLimit(maxOrbits))) {
    throw new Blocker('CLI_USAGE', 'Supply an integer from 2 to 30 for --max-orbits with --loop.');
  }
  const workers = options.workers === undefined ? 1 : Number(options.workers);
  if (options.workers !== undefined && (!/^[1-9]\d*$/.test(options.workers) || !Number.isSafeInteger(workers))) {
    throw new Blocker('CLI_USAGE', 'Supply a positive integer for --workers.');
  }
  const workspace = resolve(options.workspace ?? '.');
  const idea = resolve(options.idea);
  const projectConfig = await loadLayer2(options.project);
  await checkWorkspaceIgnore(workspace);
  const [repos, kit] = await Promise.all([
    resolveRepos(options.repo, projectConfig),
    options['no-kit'] ? null : resolveAndPinKit({ kitFlag: options.kit, projectConfig, projectDir: projectConfig.projectDir, optional: options.loop }),
  ]);
  const runDir = await initRun({
    workspace, idea, kit, repos, projectConfig, workers, profile, slug: options.slug,
    world: Boolean(options.world), loop: Boolean(options.loop), maxOrbits,
    requireLens: Boolean(options['require-lens']), vendor,
  });
  const verdict = statusVerdict(await inspectRun(runDir), 'start');
  verdict.warnings.push(...repos.filter(({ id, kitId }) => id !== kitId).map(({ id, kitId }) => 'KIT_REPO_ID: ' + id + ' maps to ' + kitId));
  verdict.warnings.push(...repos.filter(({ pinnedHead }) => pinnedHead)
    .map(({ id, baseSha }) => 'BASE_HEAD_PINNED: ' + id + ' pinned @HEAD to ' + baseSha));
  return verdict;
}

function need(stage, state, { finalReview = false } = {}) {
  const verdict = state.stages[stage];
  if (ready(verdict) || (finalReview && verdict?.outcome === 'fail' && verdict.engine?.artifacts?.reviewFinal && !verdict.stale &&
      verdict.blockers.every(({ code }) => code === 'REVIEW_BLOCKING'))) return stage === 'amend' ? state.acceptedAmend : state.latest[stage];
  throw new Blocker('STAGE_PREREQUISITE', 'A current ' + stage + ' verdict is required.', {
    outcome: verdict?.outcome === 'unknown' && !verdict.stale ? 'unknown' : 'fail',
    next: stage === 'plan' && !planRequired(state)
      ? [shellCommand(['ghostship', 'plan', '--run', state.runDir, '--file', join(state.runDir, 'inputs', 'plan.json')])]
      : computeNext(state),
  });
}

async function retestPin(file, known, label) {
  if (file && !known) {
    throw new Blocker('QA_RETEST_MISMATCH', label + ' requires an attested prior QA result in this run.', { outcome: 'fail' });
  }
  if (file && pathKey(file) !== pathKey(known.file)) {
    throw new Blocker('QA_RETEST_MISMATCH', label + ' must point to the attested prior QA result.');
  }
  if (known && !await artifactMatches(known)) throw new Blocker('QA_RETEST_CHANGED', 'The prior QA result digest changed.');
  return known;
}

async function reviewRanges(state, options, inputs) {
  const deltaOnly = options.prior !== undefined || options.escalate !== undefined || options['force-system'];
  const rebase = options['rebased-from'];
  if (rebase ? options.delta || deltaOnly : !options.delta && deltaOnly) {
    throw new Blocker('INVALID_REVIEW_FLAGS', 'Use --prior, --escalate and --force-system only with --delta. Use --rebased-from on its own.', { outcome: 'fail' });
  }
  if (!options.delta && !rebase) return state.repos;
  const prior = previousReview(state)?.engine.artifacts;
  if (!prior) throw new Blocker('REVIEW_LINEAGE_REQUIRED', 'Run a full review before preparing a delta or rebase.', { outcome: 'fail' });
  const dir = dirname(prior.reviewFinal.file);
  for (const flag of ['prior', 'rebased-from']) {
    if (options[flag] && pathKey(options[flag]) !== pathKey(dir)) {
      throw new Blocker('REVIEW_LINEAGE_MISMATCH', '--' + flag + ' must point to the last attested final review.', { outcome: 'fail' });
    }
  }
  const matches = await Promise.all([prior.reviewFinal, prior.packet].map(artifactMatches));
  if (!matches.every(Boolean)) throw new Blocker('REVIEW_LINEAGE_CHANGED', 'The prior review or packet digest changed.', { outcome: 'fail' });
  inputs.prior = [prior.reviewFinal, prior.packet];
  if (!options.delta) return state.repos;
  options.prior = dir;
  const packet = await readJson(prior.packet.file);
  const pins = [...packet.repos, ...(packet.lineage?.unchangedRepos ?? [])];
  return state.repos.map((repo) => {
    const pinned = pins.find(({ id }) => id === (repo.kitId ?? repo.id));
    if (!pinned) throw new Blocker('DELTA_BUNDLE_MISMATCH', 'The prior review does not contain ' + repo.id);
    return { ...repo, baseRef: pinned.headSha, baseSha: pinned.headSha };
  });
}

async function stageContext(stage, state, options) {
  const { projectConfig } = state;
  const project = projectConfig.hasProject ? projectConfig.projectDir : undefined;
  const ctx = { runDir: state.runDir, kit: state.init.kit, repos: state.repos, profile: state.profile, projectConfig, project, options };
  const upstream = {};
  const use = (name, policy) => {
    const entry = need(name, state, policy);
    upstream[name] = entryPin(entry);
    return entry.engine.artifacts;
  };
  const inputs = { repos: state.repos, upstream, project: projectConfig.projectPin, ghostship: projectConfig.ghostshipPin };
  const pin = (file) => artifactPin(file, { optional: true });
  if (stage.startsWith('loop-')) {
    if (!state.init.loop) throw new Blocker('LOOP_MODE_REQUIRED', 'Start with --loop.', { outcome: 'fail' });
    if (stage === 'loop-orbit') use('loop-init');
    if (stage === 'loop-ref') need('loop-init', state);
    return { ctx, inputs };
  }
  if (strictStages.includes(stage)) {
    requireStrictMode(state);
    if (stage !== 'brief') {
      const initial = use('brief');
      const effective = !state.acceptedAmend ? initial : stage === 'amend'
        ? need('amend', state).engine.artifacts : use('amend');
      Object.assign(ctx, { initial: initial.brief, effective: effective.brief, promises: effective.promises });
    }
    if (stage === 'world-spec' && (contractRequired(state) || ready(state.stages.contract))) {
      ctx.promises = use('contract').bridge ?? ctx.promises;
    }
    if (stage === 'build-gate') {
      if (planRequired(state)) use('plan');
      if (worldRequired(state)) use('world-spec');
    }
    if (stage === 'world-check') {
      ctx.worldSpec = use('world-spec').worldSpec;
      use('build-gate');
    }
    return { ctx, inputs };
  }
  const reviewPrep = stage === 'review-prep';
  const pending = state.init.loop && (reviewPrep || stage === 'verify') && pendingInit(state);
  if (pending) throw new Blocker('OPEN_QUESTIONS_PENDING', pending.blockers[0].message, { outcome: 'fail', next: pending.next });
  if (state.init.kit === null && (stage !== 'verify' || !state.init.loop && !state.init.world)) {
    throw new Blocker('KIT_REQUIRED', 'AI Review Kit is not attached to this run. Pass --kit at start to run review or qa.', { outcome: 'fail' });
  }
  const world = state.latest['world-spec']?.engine?.artifacts.bridge;
  const mode = state.init.loop ? 'loop' : 'world';
  const spec = state.stages[state.init.loop ? 'loop-init' : 'world-spec'];
  if (reviewPrep && options['mr-desc'] === undefined && spec?.outcome === 'pass' &&
      spec.staleReasons.length === 1 && spec.staleReasons[0] === 'ARTIFACT_CHANGED:' + mode + '-promises.md') {
    throw new Blocker(mode.toUpperCase() + '_PROMISES_CHANGED', 'Restore the pinned ' + mode + '-promises.md.', { outcome: 'fail' });
  }
  if (reviewPrep || stage === 'verify') {
    if (state.init.loop) {
      ctx.loopBridge = use('loop-init').bridge;
      if (!loopClosed(state.stages['loop-orbit'])) {
        throw new Blocker('STAGE_PREREQUISITE', 'A current counted loop orbit with all axes closed is required.', {
          outcome: 'fail', next: computeNext(state),
        });
      }
      use('loop-orbit');
    } else {
      use('brief');
      use('build-gate');
      if (planRequired(state)) use('plan');
      if (worldRequired(state)) { use('world-spec'); use('world-check'); }
      if (stage === 'verify' && contractRequired(state)) use('contract');
    }
    if (state.init.kit === null) return { ctx, inputs };
  }
  if (reviewPrep && options['mr-desc'] === undefined) {
    const verdict = state.stages.contract;
    if (!state.init.loop && contractRequired(state) && verdict?.outcome === 'pass' && verdict.staleReasons.length === 1 &&
        verdict.staleReasons[0] === 'ARTIFACT_CHANGED:contract-promises.md') {
      throw new Blocker('CONTRACT_PROMISES_CHANGED', 'Restore the pinned contract-promises.md.', { outcome: 'fail' });
    }
    const bridge = ready(verdict) ? state.latest.contract.engine.artifacts.bridge : null;
    const promises = ctx.loopBridge ?? world ?? bridge ?? (state.acceptedAmend ?? state.latest.brief).engine.artifacts.promises;
    if (!await artifactMatches(promises)) {
      const source = ctx.loopBridge ? 'loop' : world ? 'world' : bridge ? 'contract' : 'brief';
      throw new Blocker(source.toUpperCase() + '_PROMISES_CHANGED', 'Restore the pinned ' + source + '-promises.md.', { outcome: 'fail' });
    }
    inputs.mrDesc = promises;
    options['mr-desc'] = promises.file;
  }
  if (stage === 'review-prep' && !state.init.loop && contractRequired(state)) need('contract', state);
  for (const [key, file] of Object.entries({
    mrDesc: options['mr-desc'], filter: options.filter, disposition: options.disposition,
    results: options.results, waiver: options.waiver, visualApproval: options['visual-approval'],
  })) {
    if (file && !inputs[key]) inputs[key] = await pin(file);
  }
  if (stage === 'review-prep') {
    ctx.repos = await reviewRanges(state, options, inputs);
  } else if (stage === 'review-gate') {
    ctx.packet = use('review-prep').packet.file;
    inputs.findings = await Promise.all(options.findings.map(pin));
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
      const previous = previousQa(state);
      if (!previous) await retestPin(options.prev, previous, '--prev');
      if (options.prev && !prior) throw new Blocker('QA_RETEST_CHARTER_REQUIRED', 'Run qa prep with --retest before supplying --prev.');
      const last = state.latest['qa-gate'];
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
      inputs.risks = pinnedRisks;
    } else {
      inputs.reviewFinal = review.reviewFinal;
      ctx.reviewDir = dirname(review.reviewFinal.file);
      ctx.qaRequired = reviewEntry.engine.qaRequired;
      if (options['qa-run'] && options['skip-qa'] !== undefined) {
        throw new Blocker('CONFLICTING_QA_FLAGS', 'Choose --qa-run or --skip-qa.');
      }
      if (options['skip-qa'] !== undefined) {
        inputs.skipQaResult = previousQa(state);
        if (await visualQaRequired(inputs.skipQaResult)) {
          throw new Blocker('VISUAL_QA_REQUIRED', 'Complete the Q10 visual checks before verifying.', { outcome: 'fail' });
        }
      } else if (ctx.qaRequired || options['qa-run'] || ready(state.stages['qa-gate'])) {
        ctx.qaFinal = use('qa-gate').qaFinal;
        ctx.qaDir = dirname(ctx.qaFinal.file);
        if (options['qa-run'] && pathKey(options['qa-run']) !== pathKey(ctx.qaDir)) {
          throw new Blocker('QA_RUN_MISMATCH', '--qa-run must point to the current attested QA result.');
        }
        if (!inputs.visualApproval) ctx.defaultApproval = await pin(join(ctx.qaDir, 'visual-approval.json'));
      }
    }
  }
  return { ctx, inputs };
}

async function nativeVerify(ctx, state, inputs) {
  if (['qa-run', 'skip-qa', 'waiver', 'visual-approval'].some((key) => ctx.options[key] !== undefined)) {
    throw new Blocker('KIT_REQUIRED', 'Kit verification options require an attached AI Review Kit.', { outcome: 'fail' });
  }
  await checkWorktrees(ctx.repos, state.init.loop ? 'LOOP' : 'WORLD');
  const evidence = Object.fromEntries(Object.keys(inputs.upstream).map((stage) => [stage, {
    ...inputs.upstream[stage], artifacts: state.latest[stage].engine?.artifacts ?? {},
  }]));
  return { outcome: 'pass', checks: [{ id: 'worktree', status: 'pass' }], engine: { artifacts: {} }, receipt: {
    schema: 1, mode: state.init.loop ? 'loop' : 'world', reviewKit: null, runId: state.init.runId,
    repos: ctx.repos.map(({ id, baseSha, headSha }) => ({ id, baseSha, headSha })),
    verifiedAt: new Date().toISOString(), evidence,
  } };
}

async function pinVisualEvidence(ctx, inputs, receipt) {
  if (!receipt.visual) return;
  const qaBytes = ctx.qaFinal && await readFile(ctx.qaFinal.file);
  if (!qaBytes || sha256(qaBytes) !== ctx.qaFinal.sha256 || !receipt.qa?.file ||
      pathKey(receipt.qa.file) !== pathKey(ctx.qaFinal.file)) {
    throw new Blocker('INVALID_VERIFY_VISUAL', 'Kit did not verify the pinned QA result.');
  }
  inputs.visualMedia = decodeJson(qaBytes).visualArtifacts.map(({ path, sha256 }) => ({ file: path, sha256 }));
  if (receipt.visual.approvalFile) {
    const approval = inputs.visualApproval ?? ctx.defaultApproval;
    if (!approval?.sha256 || pathKey(approval.file) !== pathKey(receipt.visual.approvalFile)) {
      throw new Blocker('INVALID_VERIFY_VISUAL', 'Kit did not report the pinned visual approval file.');
    }
    inputs.visualApproval = approval;
  }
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
  if (stage === 'build-gate' && options.slice === undefined && (options.checkout?.length || options.head?.length || options.base?.length)) {
    throw new Blocker('CLI_USAGE', 'Use --checkout, --head and --base only with --slice.');
  }
  const state = await currentRun(runDir);
  if (stage === 'build-gate' && options.slice !== undefined) {
    requireStrictMode(state);
    const started = performance.now();
    const common = { stage, run: runDir, profile: state.profile, baseDrift: state.baseDrift };
    let result;
    try {
      const brief = need('brief', state);
      const effective = (state.acceptedAmend ? need('amend', state) : brief).engine.artifacts.brief;
      const { plan } = need('plan', state).engine.artifacts;
      result = await sliceBuildGate({ runDir, effective, plan, options }, state);
    } catch (error) {
      result = blockedVerdict(error, common);
    }
    return createVerdict({ ...common, ...result, durationMs: Math.round(performance.now() - started) });
  }
  return withRunLock(runDir, async () => {
    const state = await currentRun(runDir);
    const started = performance.now();
    const { ctx, inputs } = await stageContext(stage, state, resolveStageOptions(options));
    const previous = state.lastSpec?.[stage] ?? state.latest[stage];
    const { attempt, out } = await freshAttempt(ctx, stage, (previous?.attempt ?? 0) + 1);
    Object.assign(ctx, { out, sequence: await nextSequence(runDir) });
    await ensureDirectory(join(runDir, 'inputs'));
    const common = { run: runDir, stage, profile: state.profile, attempt, inputs, baseDrift: state.baseDrift };
    let result;
    try {
      const native = { brief, amend, contract, plan, 'world-spec': worldSpec, 'build-gate': buildGate, 'world-check': worldCheck,
        'loop-init': loopInit, 'loop-ref': loopRef, 'loop-orbit': loopOrbit, verify: ctx.kit === null ? nativeVerify : undefined }[stage];
      result = await (native ? native(ctx, state, inputs) : invokeStage(stage, ctx));
      if (result.receipt) await pinVisualEvidence(ctx, inputs, result.receipt);
    } catch (error) {
      if (stage === 'brief' || ['WORLD_CHECK_ALREADY_PASSED', 'LOOP_ORBIT_ALREADY_PASSED'].includes(error.code)) throw error;
      result = { ...blockedVerdict(error, common), engine: result?.engine };
    }
    if (stage === 'loop-init') {
      result.engine = { out, artifacts: {}, ...result.engine, answered: Boolean(ctx.options.answer && !ctx.options.file) };
    }
    await ensureDirectory(out);
    const now = await inspectRun(runDir);
    if (now.error) result = { ...result, ...blockedVerdict(now.error, common), engine: result.engine, receipt: null };
    const staleReasons = now.error ? [] : await stageStaleness({ ...result, ...common }, now);
    if (!now.error && !staleReasons.length && result.escalateTo && state.profile !== result.escalateTo) {
      const reason = stage + ' reached a critical risk or production line threshold.';
      common.profile = escalateProfile(state.profile, result.escalateTo, reason);
      await appendLedger(runDir, { kind: 'profile-escalation', profile: common.profile, reason, at: new Date().toISOString() });
    }
    if (stage === 'verify' && result.receipt && staleReasons.length) {
      result = { ...result, outcome: 'fail' };
    }
    const verdict = createVerdict({
      ...result, ...common, staleReasons, baseDrift: now.baseDrift ?? state.baseDrift,
      durationMs: Math.round(performance.now() - started),
    });
    const promises = verdict.engine?.artifacts.promises;
    if (!now.error && !verdict.stale && promises) {
      await writeAtomic(join(runDir, 'brief-promises.md'), await readFile(promises.file));
    }
    if (result.receipt && ready(verdict)) {
      const receipt = join(runDir, 'ship-receipt.json');
      await writeAtomic(receipt, jsonLine(result.receipt));
      verdict.engine.artifacts.receipt = await artifactPin(receipt);
    }
    await appendLedger(runDir, { kind: 'stage-attempt', ...verdict });
    const updated = await inspectRun(runDir);
    if (updated.error) return blockedVerdict(updated.error, { ...common, warnings: updated.warnings });
    return { ...(stage === 'amend' || updated.latest[stage]?.attempt !== attempt ? verdict : updated.stages[stage]),
      warnings: [...updated.warnings, ...verdict.warnings], next: computeNext(updated) };
  });
}

export async function readRun(stage, options) {
  const runDir = resolve(options.run);
  if (stage === 'status' && options.profile !== undefined) {
    const original = await currentRun(runDir);
    let target;
    try { target = escalateProfile(original.profile, options.profile, options.reason); }
    catch (error) { return blockedVerdict(error, { stage, run: runDir, profile: original.profile }); }
    if (target !== original.profile) {
      await withRunLock(runDir, async () => {
        const state = await currentRun(runDir);
        const profile = escalateProfile(state.profile, options.profile, options.reason);
        if (profile !== state.profile) {
          await appendLedger(runDir, { kind: 'profile-escalation', profile, reason: options.reason, at: new Date().toISOString() });
        }
      });
    }
  }
  const state = await inspectRun(runDir);
  if (stage.endsWith('-reinject') && !state.error) {
    try { return await (stage === 'loop-reinject' ? loopReinject : worldReinject)(state); }
    catch (error) { return blockedVerdict(error, { stage, run: runDir, profile: state.profile, baseDrift: state.baseDrift }); }
  }
  return statusVerdict(state, stage);
}
