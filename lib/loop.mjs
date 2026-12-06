import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { answerQuestion, closed, fail, list, optional, overlaps, pathEntry, questionsValid, repoKeys, snapshot, str, unique } from './brief.mjs';
import { artifactMatches, artifactPin, blockedVerdict, computeNext, createVerdict, ensureDirectory, lensRequired, pinnedJson, ready, worldPivotFlags } from './gate.mjs';
import { diffArgs, git, jsonLine, sanitizeDashes, sha256, shellCommand, writeAtomic } from './platform.mjs';
import { anchoredRules, between, changedTree, checkWorktrees, commandArgs, commandResults, findRepo, guardCoverage,
  id, oneLine, revisionApproval, rings, trivialCommand, validAxes } from './world.mjs';

const invalid = (condition, field) => { if (!condition) throw fail('INVALID_LOOP', 'Invalid ' + field + '.'); };
export const orbitLimit = (value) => Number.isSafeInteger(value) && value >= 2 && value <= 30;
const command = ({ runDir }, action, flags = []) => shellCommand(['ghostship', 'loop', action, '--run', runDir, ...flags]);
const inside = (file, root) => {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
};
const specPin = (state) => state.latest['loop-init'].engine.artifacts.loopSpec;
const refEvents = (state) => state.events.filter(({ stage, outcome, stale }) => stage === 'loop-ref' && outcome === 'pass' && !stale);
const observations = (state) => state.events.filter(({ stage, engine }) => stage === 'loop-orbit' && engine?.artifacts.observation);
const countedOrbits = (state) => observations(state).filter(({ engine }) => engine.counted);
const stepFlags = (state, stagnant) => stagnant >= 2 ? ['--kind', 'pivot', ...worldPivotFlags(state)] : ['--kind', 'step'];
const pendingInit = (state) => state.events.findLast((event) => event.stage === 'loop-init' &&
  event.attempt > (state.latest['loop-init']?.outcome === 'pass' ? state.latest['loop-init'].attempt : 0) &&
  event.blockers.some(({ code }) => code === 'OPEN_QUESTIONS_PENDING'));
const bool = (value) => typeof value === 'boolean';

async function lenses(ctx, state, inputs, digest, init = false) {
  inputs.lens = await Promise.all((ctx.options.lens ?? []).map((file, i) => snapshot(ctx, file, 'lens-' + i + '.json')));
  return Promise.all(inputs.lens.map(async (pin) => {
    const data = await pinnedJson(pin, 'LOOP_LENS');
    const { lens, verdict, missingRules, missingAxes, blockers } = data ?? {};
    invalid(data?.schema === 1 && closed(lens, 'vendor model kind') && [lens.vendor, lens.model, lens.kind].every(str) &&
      ['PASS', 'PASS_WITH_CHANGES', 'FAIL'].includes(verdict) && list(blockers, str) &&
      [missingRules, missingAxes].every((rows) => rows === undefined && !init || list(rows, str)) &&
      optional(data.attestations, (rows) => list(rows, (row) => closed(row, 'axisId liveSha256 refSha256') &&
        id(row.axisId) && str(row.liveSha256) && optional(row.refSha256, str))), 'lens receipt');
    if ((init || data.loopSha256 !== undefined) && data.loopSha256 !== digest) {
      throw fail('LOOP_LENS_HASH_MISMATCH', 'The lens must attest the exact loop input digest.');
    }
    return data;
  }));
}

function independent(receipt, state) {
  return receipt.lens.vendor.trim().toLowerCase() !== state.init.vendor?.trim().toLowerCase() &&
    receipt.verdict !== 'FAIL' && !receipt.blockers.length && !receipt.missingRules?.length && !receipt.missingAxes?.length;
}

export async function loopInit(ctx, state, inputs) {
  const { options } = ctx;
  const pending = options.answer && pendingInit(state);
  const approval = options.approve || options.reason !== undefined || !pending?.engine.approved ?
    options : { approve: true, reason: pending.engine.reason };
  revisionApproval(approval, state.latest['loop-init']?.outcome === 'pass', 'LOOP', invalid);
  invalid(Boolean(options.file) !== Boolean(options.answer) && (!options.authority || options.answer), 'loop init arguments');
  await ensureDirectory(ctx.out);
  const input = join(ctx.out, 'input.json');
  if (options.answer) {
    invalid(pending, 'prior pending loop input');
    const data = await pinnedJson(pending.inputs.file, 'LOOP');
    answerQuestion(data, options, invalid);
    await writeAtomic(input, jsonLine(data));
    inputs.file = await artifactPin(input);
  } else inputs.file = await snapshot(ctx, options.file, 'input.json');
  const data = await pinnedJson(inputs.file, 'LOOP');
  invalid(closed(data, 'schema outcome openQuestions outOfScopePaths maxOrbits rules axes') && data.schema === 1 &&
    str(data.outcome) && optional(data.maxOrbits, orbitLimit) && optional(data.openQuestions, questionsValid) &&
    optional(data.outOfScopePaths, (rows) => list(rows, (row) => closed(row, 'repo path'))) && validAxes(data.axes), 'loop schema');
  if (!rings.every((ring) => data.axes.some((axis) => axis.ring === ring))) {
    throw fail('LOOP_COVERAGE_UNKNOWN', 'Define at least one core, ring2 and failure axis.');
  }
  const key = await repoKeys(ctx.repos), guards = await anchoredRules(ctx, data.rules, key, invalid, 'LOOP');
  guardCoverage(data.axes, guards, invalid, 'LOOP');
  for (const { id, probe } of data.axes) {
    const repo = findRepo(ctx, probe?.repo);
    if (probe?.kind === 'command') {
      invalid(closed(probe, 'kind repo argv timeoutMs') && repo && commandArgs(probe.argv) &&
        optional(probe.timeoutMs, between(1000, 120000)), 'command probe for ' + id);
      if (trivialCommand(probe.argv)) throw fail('LOOP_PROBE_TRIVIAL', 'Use a substantive command for ' + id + '.');
      Object.assign(probe, { repo: repo.id, timeoutMs: probe.timeoutMs ?? 15000 });
    } else invalid(closed(probe, 'kind repo description refRequired lensRequired') && probe.kind === 'perceptual' &&
      (probe.repo === undefined || repo) && str(probe.description) && [probe.refRequired, probe.lensRequired].every((value) =>
        optional(value, bool)), 'perceptual probe for ' + id);
  }
  data.outOfScopePaths = await Promise.all((data.outOfScopePaths ?? []).map((row) => pathEntry(row, ctx.repos, key, true)));
  const engine = { out: ctx.out, approved: Boolean(approval.approve), reason: approval.reason,
    artifacts: {}, maxOrbits: data.maxOrbits ?? state.init.maxOrbits ?? 12,
    knowledgeGaps: data.axes.filter(({ probe }) => probe.refRequired).map(({ id }) => id) };
  const question = data.openQuestions?.find(({ answer }) => answer === undefined);
  if (question) return { engine, outcome: 'fail', blockers: [{ code: 'OPEN_QUESTIONS_PENDING', message: question.question,
    id: question.id, options: question.options }],
    next: [command(ctx, 'init', ['--answer', question.id + '=<option>',
      ...(lensRequired(state) ? ['--lens', join(ctx.runDir, 'inputs', 'loop-lens.json')] : [])])] };
  const receipts = await lenses(ctx, state, inputs, inputs.file.sha256, true);
  if ((lensRequired(state) || receipts.length) && !receipts.some((receipt) => independent(receipt, state))) {
    throw fail('LOOP_LENS_REQUIRED', 'Supply a passing cross-vendor lens for the exact loop input.');
  }
  const loopSpec = join(ctx.out, 'loop-spec.json'), bridge = join(ctx.out, 'loop-promises.md');
  await writeAtomic(loopSpec, jsonLine({ ...data, revokedIds: [...guards.revokedIds], maxOrbits: engine.maxOrbits }));
  await writeAtomic(bridge, sanitizeDashes(['# ' + data.outcome, '', '## Active rules and protected paths',
    ...data.rules.map(({ id, polarity, statement }) => '- ' + (guards.revokedIds.has(id) ? 'revoked' : polarity) + ' ' + id + ': ' + statement),
    ...data.outOfScopePaths.map(({ repo, path }) => '- Protect ' + repo + ':' + path), '', '## Acceptance axes',
    ...data.axes.map(({ id, ring, target }) => '- ' + id + ' (' + ring + '): ' + target), ''].join('\n')));
  engine.artifacts = { loopSpec: await artifactPin(loopSpec), bridge: await artifactPin(bridge) };
  return { outcome: 'pass', engine };
}

export async function loopRef(ctx, state) {
  const { id: refId, file, topic, url, axis: axisId } = ctx.options;
  invalid(id(refId) && str(topic) && !refEvents(state).some(({ engine }) => engine.ref.id === refId), 'unused reference ID and topic');
  const { axes } = await pinnedJson(specPin(state), 'LOOP');
  invalid(axisId === undefined || axes.some(({ id }) => axisId === id), 'reference axis');
  const source = await realpath(file);
  if (inside(source, await realpath(ctx.runDir)) || inside(file, ctx.runDir)) {
    throw fail('LOOP_REF_INVALID_SOURCE', 'Use a reference source outside this run.');
  }
  const bytes = await readFile(source);
  await ensureDirectory(ctx.out);
  const dir = join(ctx.out, 'refs');
  await ensureDirectory(dir);
  const target = join(dir, 'reference.bin');
  await writeFile(target, bytes, { flag: 'wx' });
  const refArtifact = { file: target, sha256: sha256(bytes) };
  return { outcome: 'pass', engine: { out: ctx.out, ref: { id: refId, topic, axisId, url, ...refArtifact, bytes: bytes.length },
    artifacts: { refArtifact } } };
}

async function evidence(ctx, state, inputs, axes, receipts, refs) {
  if (ctx.options.observe) inputs.observe = await snapshot(ctx, ctx.options.observe, 'observe.json');
  const data = inputs.observe ? await pinnedJson(inputs.observe, 'LOOP_OBSERVATION') : { schema: 1, observations: [] };
  invalid(closed(data, 'schema observations') && data.schema === 1 && list(data.observations, (row) =>
    closed(row, 'axisId status liveFile refId summary') && id(row.axisId) && ['pass', 'fail', 'open'].includes(row.status) &&
    str(row.summary) && optional(row.liveFile, str) && optional(row.refId, id)) && unique(data.observations, ({ axisId }) => axisId), 'observations');
  for (const { axisId } of data.observations) {
    const axis = axes.find(({ id }) => axisId === id);
    invalid(axis, 'observation axis ' + axisId);
    if (axis.probe.kind === 'command') throw fail('LAZY_ABSTENTION_BLOCKED', 'Command axis ' + axisId + ' must run its probe.');
  }
  const excluded = [join(ctx.runDir, 'stages'), join(ctx.runDir, 'ledger.jsonl'), ctx.options.observe].filter(Boolean);
  excluded.push(...await Promise.all(excluded.map((file) => realpath(file))));
  const results = [];
  for (const { id: axisId, probe } of axes.filter(({ probe }) => probe.kind === 'perceptual')) {
    const { status = 'open', summary = 'Unobserved', liveFile, refId } = data.observations.find((row) => row.axisId === axisId) ?? {};
    let livePin;
    if (liveFile) {
      const path = resolve(findRepo(ctx, probe.repo)?.root ?? process.cwd(), liveFile), source = await realpath(path);
      invalid(!excluded.some((root) => inside(source, root) || inside(path, root)), 'live evidence source for ' + axisId);
      livePin = await snapshot(ctx, source, 'live-' + results.length + '.bin');
      (inputs.live ??= []).push(livePin);
    }
    const ref = refId && refs.get(refId);
    invalid(refId === undefined || ref && (!ref.axisId || ref.axisId === axisId), 'reference for ' + axisId);
    if (status === 'pass') {
      if (probe.refRequired && !ref) throw fail('LOOP_REF_REQUIRED', 'Supply a pinned reference for ' + axisId + '.');
      if (probe.lensRequired !== false && (!livePin || !receipts.some((receipt) => independent(receipt, state) && receipt.verdict === 'PASS' &&
          (receipt.attestations ?? [receipt]).some((attestation) => attestation.axisId === axisId &&
            attestation.liveSha256 === livePin.sha256 && attestation.refSha256 === ref?.sha256)))) {
        throw fail('LOOP_PERCEPTUAL_LENS_REQUIRED', 'Supply a cross-vendor lens for the exact live and reference bytes on ' + axisId + '.');
      }
      invalid(livePin, 'live evidence for ' + axisId);
    }
    results.push({ axisId, status, summary: oneLine(summary), livePin, refId });
  }
  return results;
}

export async function loopOrbit(ctx, state, inputs) {
  const { options, repos } = ctx;
  const { axes, outOfScopePaths, maxOrbits } = await pinnedJson(specPin(state), 'LOOP');
  const history = countedOrbits(state), prev = history.at(-1), last = observations(state).at(-1);
  const sameSpec = last?.inputs.upstream['loop-init'].attempt === state.latest['loop-init'].attempt;
  const kind = options.kind ?? (options.pivot ? 'pivot' : 'step');
  const pointA = kind === 'baseline', isPivot = kind === 'pivot';
  const hypothesis = options.hypothesis?.trim(), pivot = options.pivot?.trim();
  invalid(['baseline', 'step', 'pivot'].includes(kind) && (!pivot || isPivot), 'orbit kind');
  const current = state.stages['loop-orbit'];
  if (ready(current) && current.engine.counted) throw fail('LOOP_ORBIT_ALREADY_PASSED', 'All axes already passed on this revision.');
  const engine = { out: ctx.out, artifacts: {}, kind, pointA, counted: false, hypothesis, pivot, maxOrbits, orbits: history.length,
    unknownStreak: last?.engine.unknownStreak ?? 0, stagnantCount: prev?.engine.stagnantCount ?? 0,
    openAxes: sameSpec && last.engine.openAxes.length ? last.engine.openAxes : axes.map(({ id }) => id).sort() };
  const block = (code, message, outcome = 'fail') => ({ ...blockedVerdict(fail(code, message), { engine }), outcome });
  const budget = () => block('LOOP_BUDGET_EXHAUSTED', 'Orbit budget exhausted with open axes: ' + engine.openAxes.join(', '));
  const needPivot = () => block('LOOP_PIVOT_REQUIRED', 'Supply a pivot reason and a fresh hypothesis.');
  if (!pointA && engine.orbits >= maxOrbits) return budget();
  if (!pointA && engine.unknownStreak >= 3) return block('LOOP_PROBE_UNAVAILABLE', 'Three consecutive orbits had unavailable probes.');
  if (pointA && observations(state).some(({ engine }) => !engine.pointA)) {
    return block('LOOP_BASELINE_CLOSED', 'Capture Point A before step and pivot observations.');
  }
  if ((!isPivot && !pointA && engine.stagnantCount >= 2) ||
      isPivot && (!pivot || !hypothesis || history.some(({ engine }) => engine.hypothesis === hypothesis))) return needPivot();
  await checkWorktrees(repos, 'LOOP');
  const key = await repoKeys(repos);
  for (const { id: repo, root, baseSha, headSha } of repos) {
    const diff = await git(root, ['diff', ...diffArgs, '--name-only', '-z', baseSha + '..' + headSha, '--']);
    if (diff.exitCode !== 0) throw fail('LOOP_DIFF_UNAVAILABLE', 'Cannot inspect changes for ' + repo + '.');
    const protectedPath = diff.stdout.split('\0').find((path) => path && overlaps({ repo, path }, outOfScopePaths, key));
    if (protectedPath) throw fail('OUT_OF_SCOPE_WRITE', 'Protected path changed: ' + repo + ':' + protectedPath);
  }
  const refs = new Map(refEvents(state).map(({ engine }) => [engine.ref.id, engine.ref]));
  const selected = new Set(options.ref ?? []);
  for (const refId of selected) invalid(refs.has(refId), 'pinned reference ' + refId);
  engine.refs = [...selected];
  const freshRef = (id) => !history.some(({ engine, inputs }) =>
    engine.refs.includes(id) || inputs.refs.some(({ sha256 }) => sha256 === refs.get(id).sha256));
  if (isPivot && ![...selected].some(freshRef) &&
      (!prev || !await changedTree(repos, prev.inputs.repos))) {
    return block('LOOP_PIVOT_NO_CHANGE', 'Change a Git tree or supply a reference new to counted orbits.');
  }
  await ensureDirectory(ctx.out);
  const receipts = await lenses(ctx, state, inputs, state.latest['loop-init'].inputs.file.sha256);
  if (isPivot && lensRequired(state) && !receipts.some((receipt) => independent(receipt, state) &&
      receipt.observationAttempt === prev?.attempt && receipt.observationSha256 === prev?.engine.artifacts.observation.sha256 &&
      prev && receipt.nextHypothesis === hypothesis)) {
    return block('LOOP_PIVOT_LENS_REQUIRED', 'Bind a cross-vendor lens to the last counted observation and the new hypothesis.');
  }
  const observed = await evidence(ctx, state, inputs, axes, receipts, refs);
  inputs.refs = [];
  for (const id of new Set([...selected, ...observed.map(({ refId }) => refId).filter(Boolean)])) {
    const { file, sha256 } = refs.get(id);
    const pin = { file, sha256 };
    if (!await artifactMatches(pin)) throw fail('LOOP_REF_CHANGED', 'Pinned reference bytes changed: ' + id);
    inputs.refs.push(pin);
    if (!selected.has(id)) engine.refs.push(id);
  }
  const results = [...observed, ...await commandResults(ctx, axes, inputs, 'LOOP')];
  const openAxes = results.filter(({ status }) => status !== 'pass').map(({ axisId }) => axisId).sort();
  engine.openAxes = openAxes;
  const file = join(ctx.out, 'observation.json');
  await writeAtomic(file, jsonLine({ schema: 1, pointA, results, openAxes }));
  engine.artifacts.observation = await artifactPin(file);
  if (pointA) return { outcome: 'pass', engine };
  if (results.some(({ status }) => status === 'unknown')) {
    engine.unknownStreak++;
    return block('LOOP_PROBE_ERROR', 'A command probe was unavailable. See the pinned logs.', 'unknown');
  }
  const strictProgress = prev && openAxes.length < prev.engine.openAxes.length && openAxes.every((id) => prev.engine.openAxes.includes(id)) &&
    !history.some(({ engine }) => engine.openAxes.join(',') === openAxes.join(','));
  engine.stagnantCount = !openAxes.length || isPivot || !prev || strictProgress ? 0 : engine.stagnantCount + 1;
  Object.assign(engine, { counted: true, unknownStreak: 0, orbits: engine.orbits + 1 });
  if (!openAxes.length) return { outcome: 'pass', engine };
  if (engine.orbits >= maxOrbits) return budget();
  return engine.stagnantCount >= 2 ? needPivot() : block('LOOP_AXES_OPEN', 'Open axes: ' + openAxes.join(', '));
}

export const loopClosed = (verdict) => ready(verdict) && verdict.engine.counted && !verdict.engine.openAxes.length;

export function loopNext(state) {
  const { stages, runDir } = state, spec = stages['loop-init'], orbit = stages['loop-orbit'];
  const pending = pendingInit(state);
  if (pending) return pending.next;
  if (!ready(spec)) return [command(state, 'init', ['--file', join(runDir, 'inputs', 'loop.json'),
    ...(spec?.outcome === 'pass' ? ['--approve', '--reason', '<reason>'] : []),
    ...(lensRequired(state) ? ['--lens', join(runDir, 'inputs', 'loop-lens.json')] : [])])];
  if (loopClosed(orbit)) return null;
  const last = observations(state).at(-1)?.engine, prev = countedOrbits(state).at(-1)?.engine;
  const refs = refEvents(state).map(({ engine }) => engine.ref);
  const gaps = spec.engine.knowledgeGaps.filter((id) => !refs.some(({ axisId }) => !axisId || axisId === id));
  const refsNext = gaps.slice(0, 1).map((id) => command(state, 'ref', ['--id', '<ref-id>', '--file', '<external-file>', '--topic', '<topic>', '--axis', id]));
  if (!last) return [command(state, 'orbit', ['--kind', 'baseline']), ...refsNext];
  if (last.orbits >= spec.engine.maxOrbits || last.unknownStreak >= 3) return [command(state, 'reinject'),
    last.unknownStreak >= 3 ? 'Resolve probe availability and start a new run.' : 'Escalate the remaining axes and orbit budget.'];
  return [command(state, 'reinject'), ...refsNext, command(state, 'orbit', stepFlags(state, prev?.stagnantCount))];
}

export async function loopReinject(state) {
  if (!state.init.loop) throw fail('LOOP_MODE_REQUIRED', 'Start with --loop.');
  const spec = state.stages['loop-init'];
  if (!ready(spec)) throw fail('STAGE_PREREQUISITE', 'A current loop-init verdict is required.', computeNext(state));
  const { rules, revokedIds, outOfScopePaths, axes, maxOrbits } = await pinnedJson(specPin(state), 'LOOP');
  const current = state.stages['loop-orbit'], last = observations(state).at(-1), counted = countedOrbits(state);
  const pin = last?.engine.artifacts.observation;
  const results = pin && (await pinnedJson(pin, 'LOOP_OBSERVATION').catch(() => null))?.results;
  const open = current && !current.stale && results ? new Set(last.engine.openAxes) : new Set(axes.map(({ id }) => id));
  const describe = ({ id, statement }) => id + ' ' + statement;
  const budget = { orbits: counted.length, maxOrbits, stagnantCount: counted.at(-1)?.engine.stagnantCount ?? 0,
    triedHypotheses: [...new Set(counted.map(({ engine }) => engine.hypothesis).filter(Boolean))] };
  const refs = refEvents(state).map(({ engine }) => engine.ref);
  const reinjectLines = ['FORBID', ...rules.filter(({ id, polarity }) => polarity === 'forbid' && !revokedIds.includes(id)).map(describe),
    'REVOKED', ...rules.filter(({ id }) => revokedIds.includes(id)).map(describe),
    'OUT OF SCOPE', ...outOfScopePaths.map(({ repo, path }) => repo + ':' + path), 'OPEN AXES',
    ...axes.filter(({ id }) => open.has(id)).map(({ id, target }) => {
      const result = results?.find(({ axisId }) => axisId === id);
      return id + ' ' + target + ' | ' + (result?.summary ?? 'Unobserved') + (result?.livePin ? ' | live ' + result.livePin.sha256 : '');
    }), 'PINNED REFS', ...refs.map(({ id, topic, sha256 }) => id + ' ' + topic + ' | ' + sha256),
    'BUDGET ' + budget.orbits + '/' + maxOrbits + ' | stagnant ' + budget.stagnantCount + '/2 | tried ' + JSON.stringify(budget.triedHypotheses)];
  return createVerdict({ stage: 'loop-reinject', run: state.runDir, profile: state.profile, baseDrift: state.baseDrift,
    outcome: 'pass', next: computeNext(state), engine: { reinjectLines: reinjectLines.map(oneLine), budget } });
}
