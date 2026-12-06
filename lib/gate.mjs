import { randomBytes } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { loopClosed, loopNext, observationClosed, orbitLimit, pendingInit } from './loop.mjs';
import { Blocker, commitSha, decodeJson, isProdPath, jsonLine, pathKey, sha256, shellCommand, writeExclusive } from './platform.mjs';
import { liveRevisions, loadLayer2 } from './workspace.mjs';
import { checkWorktrees } from './world.mjs';

export const PROFILES = ['quick', 'standard', 'critical'];
export const strictStages = ['brief', 'amend', 'contract', 'plan', 'world-spec', 'build-gate', 'world-check'];
export const STAGES = [...strictStages,
  'loop-init', 'loop-ref', 'loop-orbit', 'review-prep', 'review-gate', 'qa-prep', 'qa-gate', 'verify'];
export const revisionBound = (stage) => !['brief', 'amend', 'contract', 'plan', 'world-spec', 'loop-init', 'loop-ref'].includes(stage);
export const worldRequired = (state) => Boolean(state.init.world || state.latest['world-spec'] || state.latest['world-check']);
export const lensRequired = (state) => state.profile === 'critical' || Boolean(state.init.requireLens);
export function requireStrictMode(state) {
  if (state.init.loop) throw new Blocker('STRICT_STAGE_IN_LOOP', 'Strict stages require a run without --loop.', { outcome: 'fail' });
}
const outcomes = ['pass', 'fail', 'unknown'];
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ledgerPath = (runDir) => join(runDir, 'ledger.jsonl');
const nonempty = (value) => typeof value === 'string' && value.length > 0;
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const validPin = (pin) => nonempty(pin?.file) && isAbsolute(pin.file) && digest(pin.sha256);
const validInputPin = (pin) => validPin(pin) || (nonempty(pin?.file) && isAbsolute(pin.file) && pin.sha256 === null);
const snapshotPin = (pin, out, name) => validPin(pin) && nonempty(out) && pathKey(pin.file) === pathKey(join(out, name));
const lensPins = (pins = [], out) => Array.isArray(pins) && pins.every((pin, i) => snapshotPin(pin, out, 'lens-' + i + '.json'));
export const worldEpoch = (effective, world) => sha256(effective.sha256 + ':' + world.sha256);

export function escalateProfile(current, target, reason) {
  const index = PROFILES.indexOf(target);
  if (!PROFILES.includes(current) || index < 0) throw new Blocker('INVALID_PROFILE', 'Choose quick, standard, or critical.');
  if (index < PROFILES.indexOf(current)) {
    throw new Blocker('PROFILE_DOWNGRADE', 'The run profile can only escalate.', { outcome: 'fail' });
  }
  if (current !== target && !reason?.trim()) throw new Blocker('PROFILE_REASON_REQUIRED', 'Supply --reason to escalate.');
  return target;
}

export function createVerdict({
  run = null, stage, profile = null, attempt = null, outcome, staleReasons = [],
  baseDrift = false, warnings = [], inputs = {}, checks = [], blockers = [], engine = null,
  next = [], durationMs = 0, at = new Date().toISOString(),
}) {
  if (!outcomes.includes(outcome)) throw new TypeError('Invalid gate outcome: ' + outcome);
  return {
    schema: 1, run, stage, profile, attempt, outcome, block: outcome !== 'pass',
    stale: staleReasons.length > 0, staleReasons, baseDrift, warnings, inputs, checks, blockers, engine,
    next, durationMs, at,
  };
}

export function blockedVerdict(error, fields) {
  return createVerdict({
    ...fields, outcome: error.outcome ?? 'unknown',
    blockers: [{ code: error instanceof Blocker ? error.code : 'OPERATION_ERROR', message: error.message, ...error.details }],
    next: error.next ?? [],
  });
}

export const exitCode = (verdict) => verdict.outcome === 'unknown' ? 2 : verdict.block || verdict.stale ? 1 : 0;

export async function ensureDirectory(dir) {
  await mkdir(dir).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  if (!(await lstat(dir)).isDirectory()) throw new Blocker('UNSAFE_RUN_PATH', 'Expected a real directory at ' + dir);
}

export async function initRun({ workspace, profile, idea, kit, projectConfig = {}, repos, workers = 1,
  world, loop, maxOrbits, requireLens, vendor, slug = basename(idea, '.md') }) {
  if (!PROFILES.includes(profile)) throw new Blocker('INVALID_PROFILE', 'Choose quick, standard, or critical.');
  const bytes = await readFile(idea);
  const storage = join(workspace, '.ghostship');
  const runs = join(storage, 'runs');
  await ensureDirectory(storage);
  await ensureDirectory(runs);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const name = slug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'run';
  let runDir;
  for (;;) {
    runDir = join(runs, stamp + '-' + name + '-' + randomBytes(2).toString('hex'));
    try { await mkdir(runDir); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const entry = {
    kind: 'run-init', runId: basename(runDir), workspace, profile, workers, world, loop, maxOrbits, requireLens, vendor, ideaSha256: sha256(bytes), kit,
    projectDir: projectConfig.projectDir ?? null, hasProject: projectConfig.hasProject ?? false,
    projectPin: projectConfig.projectPin, ghostshipPin: projectConfig.ghostshipPin, at: new Date().toISOString(),
    repos: repos.map(({ id, kitId, root, commonDir, baseRef, baseSha, headSha }) =>
      ({ id, kitId, root, commonDir, baseRef, startBaseSha: baseSha, startHeadSha: headSha })),
  };
  await ensureDirectory(join(runDir, 'inputs'));
  await writeFile(join(runDir, 'idea.bin'), bytes, { flag: 'wx' });
  await writeExclusive(ledgerPath(runDir), jsonLine(entry));
  return runDir;
}

function validInit(entry) {
  return entry?.kind === 'run-init' && nonempty(entry.runId) && nonempty(entry.workspace) &&
    PROFILES.includes(entry.profile) && digest(entry.ideaSha256) && (entry.kit === null ||
      commitSha(entry.kit?.sha) && [entry.kit.path, entry.kit.absPath, entry.kit.version].every(nonempty)) &&
    (entry.workers === undefined || Number.isSafeInteger(entry.workers) && entry.workers >= 1) &&
    !(entry.world && entry.loop) && [entry.world, entry.requireLens, entry.loop].every((value) => value === undefined || typeof value === 'boolean') &&
    (entry.maxOrbits === undefined || orbitLimit(entry.maxOrbits)) &&
    (entry.vendor == null || nonempty(entry.vendor) && Boolean(entry.vendor.trim())) &&
    (entry.hasProject === undefined || typeof entry.hasProject === 'boolean') &&
    (!entry.hasProject || validPin(entry.projectPin)) &&
    [entry.projectPin, entry.ghostshipPin].every((pin) => pin === undefined || validInputPin(pin)) &&
    Array.isArray(entry.repos) && entry.repos.length > 0 && entry.repos.every((repo) =>
      repo && [repo.id, repo.root, repo.commonDir, repo.baseRef].every(nonempty) &&
      commitSha(repo.startBaseSha) && commitSha(repo.startHeadSha));
}

const corrupt = (message) => ({ ok: false, outcome: 'unknown', block: true, code: 'CORRUPT_LEDGER', message });

const inputPins = ({ repos, upstream, priorBrief, priorAmend, ...pins }) => Object.entries(pins).flatMap(([key, value]) =>
  [value].flat().filter((pin) => pin !== undefined).map((pin) => [key, pin]));

const passArtifacts = {
  brief: ['brief'], amend: ['brief'], contract: ['contract', 'bridge'], plan: ['plan'], 'build-gate': [],
  'world-spec': ['worldSpec', 'bridge'], 'world-check': ['observation'],
  'loop-init': ['loopSpec', 'bridge'], 'loop-ref': ['refArtifact'], 'loop-orbit': ['observation'],
  'review-prep': ['packet'], 'review-gate': ['packet', 'reviewFinal', 'risks'],
  'qa-prep': ['charter'], 'qa-gate': ['qaFinal'], verify: ['receipt'],
};
const validEntryPin = (pin) => Number.isSafeInteger(pin?.attempt) && pin.attempt > 0 && digest(pin.sha256);

function validStage(entry, init) {
  const { stage, outcome, inputs, engine } = entry;
  if (!STAGES.includes(stage) || !outcomes.includes(outcome) || entry.schema !== 1 ||
      !PROFILES.includes(entry.profile) || !Number.isSafeInteger(entry.attempt) || entry.attempt < 1 ||
      !['checks', 'blockers', 'warnings', 'staleReasons', 'next'].every((key) => Array.isArray(entry[key])) ||
      !record(inputs) || !Array.isArray(inputs.repos) || !inputs.repos.length ||
      !inputs.repos.every((repo) => nonempty(repo?.id) && commitSha(repo.headSha) && commitSha(repo.baseSha)) ||
      !record(inputs.upstream) || !Object.entries(inputs.upstream).every(([name, pin]) =>
        STAGES.indexOf(name) >= 0 && STAGES.indexOf(name) < STAGES.indexOf(stage) &&
        validEntryPin(pin)) ||
      [['brief', inputs.priorBrief], ['amend', inputs.priorAmend]].some(([name, pin]) =>
        pin !== undefined && (stage !== name || !validEntryPin(pin) || pin.attempt >= entry.attempt)) ||
      !inputPins(inputs).every(([, pin]) => validInputPin(pin)) ||
      (engine !== null && (!record(engine) || !record(engine.artifacts) ||
        !Object.values(engine.artifacts).every(validPin)))) return false;
  if (stage === 'world-check' && (!lensPins(inputs.lens, engine?.out) ||
      inputs.observe !== undefined && !snapshotPin(inputs.observe, engine?.out, 'observe.json') ||
      engine !== null && (typeof engine.counted !== 'boolean' || !Array.isArray(engine.openAxes) ||
        ![engine.epochAttempts, engine.stagnantCount].every((value) => Number.isSafeInteger(value) && value >= 0)))) return false;
  if (init.loop ? strictStages.includes(stage) : stage.startsWith('loop-')) return false;
  if (stage === 'loop-orbit' && engine?.artifacts.observation &&
      (!inputs.upstream['loop-init'] || !lensPins(inputs.lens, engine.out) ||
       ![engine.orbits, engine.stagnantCount, engine.unknownStreak].every((n) => Number.isSafeInteger(n) && n >= 0) ||
       !Array.isArray(engine.refs) || !Array.isArray(engine.openAxes) ||
       typeof engine.counted !== 'boolean' || typeof engine.pointA !== 'boolean')) return false;
  if (outcome !== 'pass') return true;
  return passArtifacts[stage].every((key) => validPin(engine?.artifacts[key])) &&
    (stage !== 'contract' || snapshotPin(inputs.file, engine.out, 'input.json') && inputs.upstream.brief &&
      (inputs.critic === undefined && entry.profile !== 'critical' || snapshotPin(inputs.critic, engine.out, 'critic.json'))) &&
    (stage !== 'plan' || snapshotPin(inputs.file, engine.out, 'input.json') && inputs.upstream.brief) &&
    (stage !== 'world-spec' || snapshotPin(inputs.file, engine.out, 'input.json') && inputs.upstream.brief &&
      lensPins(inputs.lens, engine.out) &&
      (entry.profile !== 'critical' || inputs.lens?.length > 0)) &&
    (stage !== 'world-check' || inputs.upstream.brief && inputs.upstream['world-spec'] && inputs.upstream['build-gate'] &&
      engine.counted && !engine.openAxes.length) &&
    (stage !== 'loop-init' || snapshotPin(inputs.file, engine.out, 'input.json') && lensPins(inputs.lens, engine.out) &&
      orbitLimit(engine.maxOrbits) && Array.isArray(engine.knowledgeGaps) &&
      (!(init.requireLens || entry.profile === 'critical') || inputs.lens?.length > 0)) &&
    (stage !== 'loop-ref' || nonempty(engine.ref?.id) && engine.ref.sha256 === engine.artifacts.refArtifact.sha256 &&
      engine.ref.file === engine.artifacts.refArtifact.file) &&
    (stage !== 'loop-orbit' || engine.pointA !== engine.counted) &&
    (stage !== 'verify' || (init.kit !== null ? validPin(inputs.reviewFinal) : init.loop ?
      inputs.upstream['loop-init'] && inputs.upstream['loop-orbit'] : init.world &&
        inputs.upstream['world-spec'] && inputs.upstream['world-check'])) &&
    (stage !== 'review-prep' || Array.isArray(engine.expectedPasses) && engine.expectedPasses.every(nonempty));
}

export async function readLedger(runDir) {
  const source = await readFile(ledgerPath(runDir), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (source === null) return { ...corrupt('No ledger at ' + runDir), code: 'MISSING_LEDGER' };
  const lines = source.split('\n');
  const terminated = lines.at(-1) === '';
  if (terminated) lines.pop();
  const entries = [];
  for (const [index, line] of lines.entries()) {
    let entry;
    try { entry = JSON.parse(line); } catch { /* Handled according to the record position below. */ }
    const tail = index === lines.length - 1 && (entry === undefined || !terminated);
    if (index === 0 && (tail || !validInit(entry))) return corrupt('Invalid run-init record.');
    if (tail) return { ok: true, entries, tornTail: true, warnings: ['TORN_LEDGER_TAIL: incomplete final record.'] };
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return corrupt('Invalid record at line ' + (index + 1));
    if (index > 0 && entry.kind === 'stage-attempt' && !validStage(entry, entries[0])) {
      return corrupt('Invalid stage attempt at line ' + (index + 1));
    }
    entries.push(entry);
  }
  return entries.length ? { ok: true, entries, tornTail: false, warnings: [] } : corrupt('Missing run-init record.');
}

export async function appendLedger(runDir, entry) {
  const ledger = await readLedger(runDir);
  if (!ledger.ok) throw new Blocker(ledger.code, ledger.message);
  if (ledger.tornTail) throw new Blocker('TORN_LEDGER_TAIL', 'Preserve the ledger and restore its valid prefix before appending.');
  await appendFile(ledgerPath(runDir), jsonLine(entry), { flag: 'a' });
}

export async function withRunLock(runDir, action) {
  const lock = join(runDir, '.write-lock');
  try { await mkdir(lock); } catch (error) {
    if (error.code === 'EEXIST') throw new Blocker('RUN_BUSY', 'Another writer holds ' + lock);
    throw error;
  }
  try { return await action(); } finally { await rmdir(lock); }
}

export async function artifactPin(file, { optional = false } = {}) {
  const bytes = await readFile(file).catch((error) => {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  });
  return { file, sha256: bytes === null ? null : sha256(bytes) };
}

export async function artifactMatches(pin) {
  return pin && (await artifactPin(pin.file, { optional: pin.sha256 === null }).catch(() => null))?.sha256 === pin.sha256;
}

export async function pinnedJson(pin, kind) {
  const bytes = await readFile(pin.file);
  if (sha256(bytes) !== pin.sha256) throw new Blocker(kind + '_INPUT_CHANGED', 'Pinned input changed: ' + pin.file);
  try { return decodeJson(bytes); }
  catch { throw new Blocker('INVALID_' + kind, 'Expected JSON in ' + pin.file, { outcome: 'fail' }); }
}

export function entryPin(entry) {
  return { attempt: entry.attempt, sha256: sha256(jsonLine(entry)) };
}
const matchesEntry = (pin, entry) => pin?.attempt === entry?.attempt && pin?.sha256 === (entry && entryPin(entry).sha256);

export async function changedInputs(inputs) {
  const changes = await Promise.all(inputPins(inputs).map(async ([key, pin]) =>
    await artifactMatches(pin) ? null : 'INPUT_CHANGED:' + key));
  return [...new Set(changes.filter(Boolean))];
}

export async function visualQaRequired(pin) {
  if (!pin) return false;
  const bytes = await readFile(pin.file).catch(() => null);
  if (!bytes || sha256(bytes) !== pin.sha256) {
    throw new Blocker('QA_RESULT_CHANGED', 'The attested QA result is missing or its digest changed.');
  }
  const qa = decodeJson(bytes);
  const visual = qa.visualRequirements;
  return Boolean(qa.visual?.required || visual?.screenshotsRequired || visual?.animationGifRequired ||
    visual?.approvalRequired || visual?.uiRepos?.length || visual?.motionRepos?.length ||
    qa.visualArtifacts?.length || qa.observedMotion || qa.fakePassBlocked?.some(({ rule }) => rule === 'Q10'));
}

export async function stageStaleness(entry, state) {
  const staleReasons = [...(entry.staleReasons ?? [])];
  const { upstream } = entry.inputs;
  if (state.init.loop && ['review-prep', 'verify'].includes(entry.stage)) {
    if (!upstream['loop-init'] || !upstream['loop-orbit'] || !loopClosed(state.stages['loop-orbit'])) staleReasons.push('LOOP_REQUIRED');
    if (entry.stage === 'verify' && pendingInit(state)) staleReasons.push('OPEN_QUESTIONS_PENDING');
  } else if ((['review-prep', 'verify'].includes(entry.stage) &&
    (!upstream.brief || !upstream['build-gate'] || entry.stage === 'verify' &&
      contractRequired(state) && !upstream.contract)) ||
      (['build-gate', 'review-prep', 'verify'].includes(entry.stage) && planRequired(state) && !upstream.plan) ||
      (worldRequired(state) && (worldUpstream[entry.stage] ?? []).some((stage) => !upstream[stage]))) {
    staleReasons.push('FRONT_HALF_REQUIRED');
  }
  if (['contract', 'plan', 'world-spec', 'build-gate'].includes(entry.stage) && state.acceptedAmend && !upstream.amend) {
    staleReasons.push('UPSTREAM_CHANGED:amend');
  }
  if (entry.stage === 'world-spec' && (contractRequired(state) || ready(state.stages.contract)) && !upstream.contract) {
    staleReasons.push('UPSTREAM_CHANGED:contract');
  }
  for (const { id, headSha, baseSha } of revisionBound(entry.stage) ? state.repos : []) {
    const recorded = entry.inputs?.repos?.find((repo) => repo.id === id);
    if (recorded?.headSha !== headSha) staleReasons.push('HEAD_CHANGED:' + id);
    if (recorded?.baseSha !== baseSha) staleReasons.push('BASE_CHANGED:' + id);
  }
  for (const [stage, pin] of Object.entries(entry.inputs?.upstream ?? {})) {
    const upstream = stage === 'amend' ? state.acceptedAmend : state.latest[stage];
    if (state.stages[stage]?.stale || !matchesEntry(pin, upstream)) {
      staleReasons.push('UPSTREAM_CHANGED:' + stage);
    }
  }
  for (const { file, sha256 } of Object.values(entry.engine?.artifacts ?? {})) {
    if (!await artifactMatches({ file, sha256 })) staleReasons.push('ARTIFACT_CHANGED:' + basename(file));
  }
  const { file, ...inputs } = entry.inputs;
  // Older briefs pin the caller's file. The validated artifacts already attest those inputs.
  if (file && (revisionBound(entry.stage) || ['contract', 'plan', 'world-spec'].includes(entry.stage) ||
      pathKey(file.file) === pathKey(join(entry.engine?.out ?? '', 'input.json')))) inputs.file = file;
  staleReasons.push(...await changedInputs(inputs));
  if (entry.stage === 'review-gate' && entry.profile !== 'critical' &&
      state.profile === 'critical' && entry.engine?.undisposedOptional > 0) staleReasons.push('PROFILE_ESCALATED');
  if (entry.stage === 'contract' && entry.profile !== 'critical' && state.profile === 'critical' &&
      !entry.inputs.critic) staleReasons.push('PROFILE_ESCALATED');
  if (['world-spec', 'loop-init'].includes(entry.stage) && lensRequired(state) && !entry.inputs.lens?.length) staleReasons.push('PROFILE_ESCALATED');
  if (entry.stage === 'verify' && state.profile === 'critical' && entry.profile !== 'critical' &&
      entry.checks.some((check) => check.id === 'qa' && check.status === 'SKIPPED')) staleReasons.push('PROFILE_ESCALATED');
  if (entry.stage === 'verify' && entry.outcome === 'pass' &&
      entry.checks.some((check) => check.id === 'qa' && check.status === 'SKIPPED')) {
    const qa = previousQa(state);
    if (qa && qa.sha256 !== entry.inputs.skipQaResult?.sha256 &&
        await visualQaRequired(qa).catch(() => true)) staleReasons.push('VISUAL_QA_CHANGED');
  }
  if (entry.stage === 'loop-orbit' && loopClosed(entry) && !staleReasons.length && !await observationClosed(entry, state)) {
    staleReasons.push('LOOP_OBSERVATION_OPEN');
  }
  if (entry.stage === 'verify' && entry.outcome === 'pass' && state.init.kit === null) {
    await checkWorktrees(state.repos, state.init.loop ? 'LOOP' : 'WORLD').catch((error) => staleReasons.push(error.code));
  }
  return staleReasons;
}

export async function inspectRun(runDir) {
  const ledger = await readLedger(runDir);
  if (!ledger.ok) return { runDir, error: new Blocker(ledger.code, ledger.message) };
  const [init, ...events] = ledger.entries;
  const state = {
    runDir, init, events, profile: init.profile, latest: {}, stages: {}, warnings: [...ledger.warnings], baseDrift: false,
  };
  if (pathKey(runDir) !== pathKey(join(init.workspace, '.ghostship', 'runs', init.runId))) {
    return { ...state, error: new Blocker('RUN_PATH_MISMATCH', 'The ledger belongs to a different run path.') };
  }
  try {
    for (const event of events) {
      if (event.kind === 'profile-escalation') state.profile = escalateProfile(state.profile, event.profile, event.reason);
      else if (event.kind === 'stage-attempt' && STAGES.includes(event.stage) && outcomes.includes(event.outcome) &&
          event.schema === 1 && Number.isSafeInteger(event.attempt) &&
          event.attempt > ((state.lastSpec?.[event.stage] ?? state.latest[event.stage])?.attempt ?? 0)) {
        const prior = event.inputs.priorBrief ?? event.inputs.priorAmend;
        const predecessor = event.stage === 'amend' ? state.acceptedAmend : state.latest[event.stage];
        if (prior && !matchesEntry(prior, predecessor)) {
          throw new Blocker('CORRUPT_LEDGER', 'Invalid stage predecessor.');
        }
        const brief = state.latest.brief;
        if (event.stage === 'brief' && brief?.outcome === 'pass') {
          throw new Blocker('CORRUPT_LEDGER', 'A passing brief cannot be replaced.');
        }
        if (event.stage === 'amend' && event.outcome === 'pass') {
          if (brief?.outcome !== 'pass' || !matchesEntry(event.inputs.upstream.brief, brief) ||
              !matchesEntry(event.inputs.priorAmend, state.acceptedAmend)) {
            throw new Blocker('CORRUPT_LEDGER', 'Invalid passing amendment lineage.');
          }
          if (!event.stale) state.acceptedAmend = event;
        }
        if (['world-spec', 'loop-init'].includes(event.stage)) {
          (state.lastSpec ??= {})[event.stage] = event;
          if ((event.outcome !== 'pass' || event.stale) && state.latest[event.stage]?.outcome === 'pass') continue;
        }
        state.latest[event.stage] = event;
      } else {
        throw new Blocker('CORRUPT_LEDGER', 'Invalid ledger event.');
      }
    }
    if (ledger.tornTail) throw new Blocker('TORN_LEDGER_TAIL', 'Preserve the ledger and restore its valid prefix before appending.');
    if (!await artifactMatches({ file: join(runDir, 'idea.bin'), sha256: init.ideaSha256 })) {
      throw new Blocker('IDEA_CHANGED', 'The saved idea is missing or its digest changed.');
    }
    state.projectConfig = await loadLayer2(init.projectDir, init);
    state.repos = await liveRevisions(init.repos);
    state.baseDrift = state.repos.some(({ baseSha, startBaseSha }) => baseSha !== startBaseSha);
    const effective = state.acceptedAmend ?? state.latest.brief;
    for (const stage of STAGES) {
      const event = stage === 'amend' ? state.acceptedAmend : state.latest[stage];
      if (!event) continue;
      const staleReasons = await stageStaleness(event, state);
      state.stages[stage] = createVerdict({
        ...event, profile: state.profile, baseDrift: state.baseDrift, staleReasons,
      });
      if (event === effective && (event.engine?.contract === undefined || event.engine?.plan === undefined)) {
        const pin = event.engine?.artifacts.brief;
        if (pin && !staleReasons.includes('ARTIFACT_CHANGED:' + basename(pin.file))) {
          const data = await pinnedJson(pin, 'BRIEF');
          state.legacyContract = contractTriggers(data);
          state.legacyPlan = planTriggers(data);
        }
      }
    }
  } catch (error) {
    state.error = error;
  }
  return state;
}

export const ready = (verdict) => verdict?.outcome === 'pass' && !verdict.stale;
const worldUpstream = {
  'build-gate': ['world-spec'], 'world-check': ['world-spec', 'build-gate'],
  'review-prep': ['world-spec', 'world-check'], verify: ['world-spec', 'world-check'],
};
export const worldSpecNext = (state) => [shellCommand(['ghostship', 'world', 'spec', '--run', state.runDir,
  '--file', join(state.runDir, 'inputs', 'world.json'),
  ...(lensRequired(state) ? ['--lens', join(state.runDir, 'inputs', 'lens.json')] : [])])];
export const worldPivotFlags = (state) => ['--pivot', '<reason>', '--hypothesis', '<id>',
  ...(lensRequired(state) ? ['--lens', join(state.runDir, 'inputs', 'pivot-lens.json')] : [])];
export const contractTriggers = (data) => data.taskKind === 'migration' ||
  (data.risks ?? []).some(({ kind }) => ['money', 'migration', 'auth', 'data-loss', 'performance'].includes(kind));
export const contractRequired = (state) => state.profile === 'critical' ||
  Boolean((state.acceptedAmend ?? state.latest.brief)?.engine?.contract ?? state.legacyContract);
export const planTriggers = (data) => new Set((data.writeSet ?? []).filter(({ kind, path }) =>
  isProdPath(path) || ['production', 'migration'].includes(kind)).map(({ repo }) => repo)).size >= 2;
export const planRequired = (state) => (state.init.workers ?? 1) > 1 ||
  Boolean((state.acceptedAmend ?? state.latest.brief)?.engine?.plan ?? state.legacyPlan);
const activeBlocker = (verdict) => verdict && !ready(verdict) && !verdict.stale ? verdict : undefined;
export const previousQa = (state) => state.events?.findLast((event) => event.stage === 'qa-gate' &&
  event.engine?.artifacts?.qaFinal)?.engine.artifacts.qaFinal;
export const previousReview = (state) => state.events?.findLast((event) => event.stage === 'review-gate' &&
  event.engine?.artifacts?.reviewFinal);
const optionalQaUnknown = ({ stages }) => !stages['review-gate']?.engine?.qaRequired &&
  [stages['qa-prep'], stages['qa-gate']].find((verdict) => verdict?.outcome === 'unknown' && !verdict.stale);
const optionalContractUnknown = (state) => !contractRequired(state) &&
  state.stages.contract?.outcome === 'unknown' && !state.stages.contract.stale && state.stages.contract;
const optionalPlanUnknown = (state) => !planRequired(state) &&
  state.stages.plan?.outcome === 'unknown' && !state.stages.plan.stale && state.stages.plan;

export function computeNext(state) {
  if (state.error) return state.error.next;
  const { stages, runDir } = state;
  const command = (args, flags = []) => shellCommand(['ghostship', ...args, '--run', resolve(runDir), ...flags]);
  const inputs = (name) => join(runDir, 'inputs', name);
  if (state.init.loop) {
    const next = loopNext(state);
    if (next) return next;
  } else {
    if (!ready(stages.brief)) {
      if (stages.brief?.outcome === 'pass') return ['Restore the pinned brief evidence before continuing.'];
      return !stages.brief?.stale && stages.brief?.next.length ? stages.brief.next : [command(['brief'], ['--file', inputs('brief.json')])];
    }
    if (state.acceptedAmend && !ready(stages.amend)) return ['Restore the pinned amendment evidence before continuing.'];
    const build = stages['build-gate'];
    const world = worldRequired(state), spec = stages['world-spec'], check = stages['world-check'];
    if ((!world || ready(spec)) && activeBlocker(build)) return build.next.length ? build.next : [command(['build-gate'])];
    if ((contractRequired(state) && !ready(stages.contract)) || optionalContractUnknown(state)) {
      if (stages.contract?.next?.length && !stages.contract.stale) return stages.contract.next;
      return [command(['contract'], ['--file', inputs('contract.json'),
        ...(state.profile === 'critical' ? ['--critic', inputs('critic.json')] : [])])];
    }
    if ((planRequired(state) && !ready(stages.plan)) || optionalPlanUnknown(state)) {
      return !stages.plan?.stale && stages.plan?.next.length ? stages.plan.next : [command(['plan'], ['--file', inputs('plan.json')])];
    }
    if (world && !ready(spec)) return !spec?.stale && spec?.next.length ? spec.next : worldSpecNext(state);
    if (!ready(build)) return [command(['build-gate'])];
    if (world && !ready(check)) {
      if (!check?.stale && check?.next.length) return check.next;
      const effective = (state.acceptedAmend ?? state.latest.brief).engine.artifacts.brief;
      const epoch = worldEpoch(effective, spec.engine.artifacts.worldSpec);
      const prior = state.events.findLast(({ stage, engine }) => stage === 'world-check' && engine?.counted && engine.epochKey === epoch);
      return [command(['world', 'check'], prior?.engine.stagnantCount >= 2 ? worldPivotFlags(state) : [])];
    }
  }
  if (ready(stages.verify) && !optionalQaUnknown(state)) return [];
  if (state.init.kit === null) return state.init.loop || state.init.world ? [command(['verify'])] :
    ['Start a run with --kit, --loop, or --world.'];
  const previous = previousReview(state);
  if (!ready(stages['review-prep'])) {
    const moved = (ref) => previous && state.repos.some((repo) =>
      repo[ref] !== previous.inputs.repos.find(({ id }) => id === repo.id)?.[ref]);
    return [command(['review', 'prep'], moved('baseSha') ? ['--rebased-from', dirname(previous.engine.artifacts.reviewFinal.file)] :
      moved('headSha') ? ['--delta'] : [])];
  }
  const review = stages['review-gate'];
  if (!ready(review)) {
    if (!review?.stale && review?.engine?.artifacts?.reviewFinal &&
        review.blockers.some(({ code }) => code === 'REVIEW_BLOCKING')) {
      const recheck = state.init.loop ? command(['loop', 'orbit']) : command(['build-gate']) +
        (worldRequired(state) ? ' then ' + command(['world', 'check']) : '');
      return ['After fixing the blocking findings, run ' + recheck + ' then ' + command(['review', 'prep'], ['--delta']),
        ...(review.blockers.every(({ code }) => code === 'REVIEW_BLOCKING')
          ? [command(['verify'], ['--waiver', inputs('waiver.json')])] : [])];
    }
    const reuse = review && (!review.stale || review.staleReasons.every((reason) => reason === 'PROFILE_ESCALATED'));
    const prior = reuse ? review.engine : null;
    const flags = stages['review-prep'].engine.expectedPasses.flatMap((id) => ['--findings', prior?.submissions?.[id] ?? inputs(id + '.json')]);
    const needsFilter = reuse && review.blockers.some(({ code }) => code === 'REVIEW_FILTER_REQUIRED');
    const needsDisposition = reuse && (review.staleReasons.includes('PROFILE_ESCALATED') ||
      review.blockers.some(({ code }) => code === 'CRITICAL_UNDISPOSED_OPTIONAL'));
    if (prior?.filter || needsFilter) flags.push('--filter', prior?.filter ?? inputs('filter.json'));
    if (prior?.disposition || needsDisposition) flags.push('--disposition', prior?.disposition ?? inputs('disposition.json'));
    return [command(['review', 'gate'], flags)];
  }
  const qa = stages['qa-gate'];
  const charter = stages['qa-prep'];
  if ((review.engine.qaRequired || qa?.outcome === 'unknown' || charter?.outcome === 'unknown') && !ready(qa)) {
    const prior = previousQa(state);
    const attemptedCharter = qa?.inputs.upstream?.['qa-prep']?.attempt;
    if (!ready(charter) || (prior && attemptedCharter === charter.attempt)) {
      const final = qa?.engine?.artifacts?.qaFinal;
      return [command(['qa', 'prep'], final ? ['--retest', final.file] : [])];
    }
    const retest = charter.inputs.retest;
    return [command(['qa', 'gate'], ['--results', inputs('qa-results.json'), ...(retest ? ['--prev', retest.file] : []),
      ...(charter.engine.escalated ? ['--escalate'] : [])])];
  }
  return [command(['verify'])];
}

export function statusVerdict(state, stage) {
  const common = { run: state.runDir, stage, profile: state.profile, warnings: state.warnings, baseDrift: state.baseDrift };
  if (state.error) return blockedVerdict(state.error, common);
  const qaRequired = state.stages['review-gate']?.engine?.qaRequired;
  const relevant = STAGES.filter((name) => (state.init.loop ? name.startsWith('loop-') && name !== 'loop-ref' || /^(review-|qa-|verify$)/.test(name) :
    !name.startsWith('loop-') && (name !== 'contract' || contractRequired(state) || ready(state.stages.contract)) &&
    (name !== 'plan' || planRequired(state) || ready(state.stages.plan)) &&
    (!name.startsWith('world-') || worldRequired(state))) &&
    (qaRequired || !name.startsWith('qa-') || state.stages[name]?.outcome === 'unknown')).map((name) => state.stages[name]);
  const current = relevant.find((verdict) => verdict && !ready(verdict));
  const verified = state.stages.verify;
  const { brief, amend, 'build-gate': build } = state.stages;
  const front = !state.init.loop && [brief, amend, activeBlocker(build)].find((verdict) => verdict && !ready(verdict));
  const latest = front || (ready(brief) && (optionalContractUnknown(state) || optionalPlanUnknown(state))) ||
    (verified?.stale && verified.engine?.artifacts?.receipt ? verified
      : (state.init.loop && pendingInit(state)) || optionalQaUnknown(state) ||
        (ready(verified) ? verified : current ?? relevant.findLast(Boolean)));
  return createVerdict({
    ...latest, outcome: latest?.outcome ?? 'pass', ...common,
    inputs: { ...latest?.inputs, repos: state.repos, ideaSha256: state.init.ideaSha256 },
    next: computeNext(state),
  });
}
