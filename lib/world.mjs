import { readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { blob, closed, fail, list, optional, pathEntry, pinnedBrief, repoKeys, snapshot, str, unique } from './brief.mjs';
import { artifactPin, blockedVerdict, computeNext, createVerdict, ensureDirectory, lensRequired, pinnedJson, ready, requireStrictMode,
  worldEpoch, worldPivotFlags, worldSpecNext } from './gate.mjs';
import { git, gitEnv, jsonLine, pathKey, runCommand, sanitizeDashes, sha256, shellCommand, writeAtomic } from './platform.mjs';

const invalid = (condition, field) => { if (!condition) throw fail('INVALID_WORLD', 'Invalid ' + field + '.'); };
export const id = (value) => str(value) && !/[^a-zA-Z0-9._-]/.test(value);
export const between = (min, max) => (value) => Number.isSafeInteger(value) && value >= min && value <= max;
export const ids = (rows) => list(rows, id) && unique(rows, (value) => value);
const worldCommand = ({ runDir }, action, flags = []) => shellCommand(['ghostship', 'world', action, '--run', runDir, ...flags]);
export const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
export function reinjectSections(sections) {
  let remaining = 15;
  return sections.flatMap(([label, lines], index) => {
    const shown = lines.slice(0, remaining - sections.slice(index + 1).filter(([, rows]) => rows.length).length);
    remaining -= shown.length;
    return [label + (shown.length < lines.length ? ' (+' + (lines.length - shown.length) + ' more)' : ''), ...shown.map(oneLine)];
  });
}
export const findRepo = ({ repos }, repo) => repos.find(({ id }) => id === (repo === undefined && repos.length === 1 ? repos[0].id : repo));

async function lenses(ctx, state, inputs, digest) {
  inputs.lens = await Promise.all((ctx.options.lens ?? []).map((file, i) => snapshot(ctx, file, 'lens-' + i + '.json')));
  return Promise.all(inputs.lens.map(async (pin) => {
    const data = await pinnedJson(pin, 'WORLD_LENS');
    const { lens, verdict, missingRules, missingAxes, blockers } = data ?? {};
    const pivotFields = ['observationAttempt', 'observationSha256', 'nextHypothesis'];
    if (!ctx.worldSpec && pivotFields.some((field) => Object.hasOwn(data ?? {}, field))) {
      throw fail('INVALID_WORLD_LENS', 'World spec lenses must omit pivot fields.');
    }
    invalid(closed(data, 'schema worldSha256 lens verdict missingRules missingAxes blockers ' + pivotFields.join(' ')) &&
      data.schema === 1 && closed(lens, 'vendor model kind') && str(lens.vendor) && str(lens.model) &&
      ['cost', 'ring2', 'cross-domain'].includes(lens.kind) && ['PASS', 'PASS_WITH_CHANGES', 'FAIL'].includes(verdict) &&
      [missingRules, missingAxes, blockers].every((rows) => list(rows, (row) => typeof row === 'string')) &&
      optional(data.observationAttempt, between(1, Number.MAX_SAFE_INTEGER)) &&
      optional(data.observationSha256, str) && optional(data.nextHypothesis, str), 'lens receipt');
    if (data.worldSha256 !== digest) throw fail('WORLD_LENS_HASH_MISMATCH', 'The lens must attest the world input digest.');
    if (lens.vendor.trim().toLowerCase() === state.init.vendor?.trim().toLowerCase()) {
      throw fail('WORLD_LENS_SAME_VENDOR', 'Use a lens from a different vendor.');
    }
    if (verdict === 'FAIL' || missingRules.length || missingAxes.length || blockers.length) {
      throw fail('WORLD_LENS_FAILED', 'Resolve missing rules, missing axes and blockers before retrying.');
    }
    return data;
  }));
}

async function anchor(ctx, rule, key, invalid, kindPrefix) {
  const { source } = rule;
  const kind = source?.kind === undefined && source?.path !== undefined ? 'repo' : source?.kind;
  invalid(closed(source, 'kind repo path text') && str(source.text) &&
    (kind === 'idea' && source.repo === undefined && source.path === undefined || kind === 'repo'), 'source for ' + rule.id);
  if (kind === 'idea') {
    if ((await readFile(join(ctx.runDir, 'idea.bin'), 'utf8')).includes(source.text)) return;
  } else {
    const path = await pathEntry(source, ctx.repos, key).catch(() => invalid(false, 'source path for ' + rule.id));
    const repo = findRepo(ctx, path.repo);
    rule.source = { ...path, kind };
    if ((await blob(repo, repo.baseSha, path.path, '-t')).stdout.trim() === 'blob' &&
        (await blob(repo, repo.baseSha, path.path)).stdout.includes(source.text)) return;
  }
  throw fail(kindPrefix + '_RULE_ANCHOR_MISSING', 'The pinned source does not contain the anchor for ' + rule.id + '.');
}

export const trivialCommand = (argv) =>
  ['echo', 'true', ':', 'rem'].includes(basename(argv[0].replaceAll('\\', '/')).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')) ||
      argv.some((arg, i) => /^(?:-e|--eval)(?:=|$)/.test(arg) && /process\s*\.\s*exit\s*\(\s*0\s*\)/.test(
        arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[i + 1] ?? ''));
export const commandArgs = (argv) => argv?.length && list(argv, (arg) => str(arg) && !arg.includes('\0'));

async function substantive(ctx, repo, argv, writes) {
  if (trivialCommand(argv)) return false;
  if (ctx.projectConfig.ghostship?.checks?.some((check) => (!check.repo || check.repo === repo.id) &&
      check.argv.length === argv.length && check.argv.every((arg, i) => arg === argv[i]))) return true;
  const mentioned = new Set(argv.flatMap((arg) => [arg, ...arg.split(/[\s"'=`,;()]+/)]).map((part) =>
    part.replaceAll('\\', '/').replace(/^\.\//, '')));
  if (writes.some((row) => row.repo === repo.id && mentioned.has(row.path))) return true;
  const tree = await git(repo.root, ['ls-tree', '-r', '-t', '-z', '--name-only', repo.baseSha]);
  if (tree.exitCode !== 0) throw fail('INVALID_WORLD', 'Cannot inspect the base tree for ' + repo.id + '.');
  return tree.stdout.split('\0').some((path) => path && mentioned.has(path));
}

export const revisionApproval = ({ approve, reason }, locked, kind, invalid) => {
  invalid(Boolean(approve) === str(reason) && (approve || reason === undefined), '--approve and --reason pair');
  if (locked && !approve) {
    throw fail(kind + '_SPEC_LOCKED', 'Repeat with --approve --reason <text> to revise the locked ' + kind.toLowerCase() + ' spec.');
  }
};

export async function anchoredRules(ctx, rules, key, invalid, kind) {
  invalid(list(rules, (rule) => closed(rule, 'id polarity statement source supersedes') && id(rule.id) &&
    ['require', 'forbid'].includes(rule.polarity) && str(rule.statement) && optional(rule.supersedes, ids)) &&
    unique(rules, (rule) => rule.id), 'rules');
  const earlier = new Set(), revokedIds = new Set();
  for (const rule of rules) {
    for (const target of rule.supersedes ?? []) {
      invalid(earlier.has(target), 'earlier rule superseded by ' + rule.id);
      revokedIds.add(target);
    }
    earlier.add(rule.id);
  }
  for (const rule of rules) if (rule.source !== undefined || rule.supersedes?.length || revokedIds.has(rule.id)) {
    await anchor(ctx, rule, key, invalid, kind);
  }
  return { earlier, revokedIds, activeForbid: rules.filter(({ id, polarity }) => polarity === 'forbid' && !revokedIds.has(id)) };
}

export const rings = ['core', 'ring2', 'failure'];
export const validAxes = (axes) => list(axes, (axis) => closed(axis, 'id ring now target guards probe') &&
  id(axis.id) && rings.includes(axis.ring) && optional(axis.now, str) && str(axis.target) && optional(axis.guards, ids)) &&
  unique(axes, (axis) => axis.id);
export function guardCoverage(axes, { earlier, revokedIds, activeForbid }, invalid, kind) {
  for (const { id, guards = [] } of axes) {
    if (guards.some((guard) => revokedIds.has(guard))) throw fail(kind + '_GUARD_REVOKED', 'Replace the revoked guard on ' + id + '.');
    invalid(guards.every((guard) => earlier.has(guard)), 'guards for ' + id);
  }
  for (const { id } of activeForbid) if (!axes.some(({ guards }) => guards?.includes(id))) {
    throw fail(kind + '_UNGUARDED_PROHIBITION', 'Add an axis that guards ' + id + '.');
  }
}

export async function worldSpec(ctx, state, inputs) {
  const { approve, reason } = ctx.options;
  revisionApproval(ctx.options, ready(state.stages['world-spec']), 'WORLD', invalid);
  inputs.file = await snapshot(ctx, ctx.options.file, 'input.json');
  const data = await pinnedJson(inputs.file, 'WORLD');
  invalid(closed(data, 'schema maxAttempts rules axes') && data.schema === 1 &&
    optional(data.maxAttempts, between(2, 12)), 'world schema');
  const { rules, axes } = data;
  const [brief, key, receipts] = await Promise.all([pinnedBrief(ctx.effective), repoKeys(ctx.repos), lenses(ctx, state, inputs, inputs.file.sha256)]);
  if (lensRequired(state) && !receipts.length) throw fail('WORLD_LENS_REQUIRED', 'Supply a lens receipt for this world input.');
  const guards = await anchoredRules(ctx, rules, key, invalid, 'WORLD');
  const { revokedIds, activeForbid } = guards;
  const risky = brief.writeSet.some(({ kind }) => ['production', 'migration'].includes(kind));
  invalid(validAxes(axes), 'axes');
  if (!rings.every((ring) => axes.some((axis) => axis.ring === ring))) {
    throw fail('WORLD_COVERAGE_UNKNOWN', 'Define at least one core, ring2 and failure axis.');
  }
  guardCoverage(axes, guards, invalid, 'WORLD');
  for (const { id, ring, probe, guards = [] } of axes) {
    invalid(closed(probe, 'kind repo argv timeoutMs manualReason'), 'probe for ' + id);
    const repo = findRepo(ctx, probe.repo);
    if (probe.kind === 'manual') {
      invalid(probe.argv === undefined && probe.timeoutMs === undefined && optional(probe.manualReason, str) &&
        (probe.repo === undefined || repo), 'manual probe for ' + id);
      if ((ring === 'core' || risky && activeForbid.some((rule) => guards.includes(rule.id))) &&
          !(str(probe.manualReason) && receipts.length)) throw fail('WORLD_COMMAND_PROBE_REQUIRED', 'Use a command probe for ' + id + ' or justify manual evidence with a lens.');
    } else {
      invalid(probe.kind === 'command' && repo && probe.manualReason === undefined && commandArgs(probe.argv) &&
        optional(probe.timeoutMs, between(1000, 120000)), 'command probe for ' + id);
      if (!await substantive(ctx, repo, probe.argv, brief.writeSet)) throw fail('WORLD_PROBE_TRIVIAL', 'Tie the command for ' + id + ' to a repository path or configured check.');
      Object.assign(probe, { repo: repo.id, timeoutMs: probe.timeoutMs ?? 15000 });
    }
  }
  const locked = state.events.findLast((event) => event.stage === 'world-spec' && event.outcome === 'pass')?.engine.maxAttempts;
  const maxAttempts = (!approve && locked) || data.maxAttempts || 6;
  const world = join(ctx.out, 'world-spec.json'), bridge = join(ctx.out, 'world-promises.md');
  await writeAtomic(world, jsonLine({ ...data, revokedIds: [...revokedIds], maxAttempts }));
  await writeAtomic(bridge, sanitizeDashes([(await readFile(ctx.promises.file, 'utf8')).trimEnd(), '', '## Problem-World Constraints',
    ...activeForbid.map(({ id, statement }) => '- Forbid ' + id + ': ' + statement),
    ...rules.filter(({ id }) => revokedIds.has(id)).map(({ id, statement }) => '- Revoked ' + id + ': ' + statement),
    ...axes.map(({ id, ring, target }) => '- ' + id + ' (' + ring + '): ' + target), ''].join('\n')));
  return { outcome: 'pass', engine: { out: ctx.out, maxAttempts, approved: Boolean(approve), reason,
    artifacts: { worldSpec: await artifactPin(world), bridge: await artifactPin(bridge) } } };
}

async function manualResults(ctx, axes, inputs) {
  const needs = axes.filter(({ probe }) => probe.kind === 'manual');
  if (ctx.options.observe) inputs.observe = await snapshot(ctx, ctx.options.observe, 'observe.json');
  const data = inputs.observe ? await pinnedJson(inputs.observe, 'WORLD_EVIDENCE') : { schema: 1, observations: [] };
  const excluded = [ctx.options.observe, inputs.observe?.file, join(ctx.runDir, 'ledger.jsonl')].filter(Boolean).map(pathKey);
  const stagePrefixes = ['world-spec', 'world-check'].map((stage) => pathKey(join(ctx.runDir, 'stages', stage)) + '/');
  const evidence = (condition, axis) => {
    if (!condition) throw fail('WORLD_EVIDENCE_REQUIRED', 'Supply one observation with a file and matching quote for ' + axis + '.');
  };
  evidence(closed(data, 'schema observations') && data.schema === 1 && list(data.observations, (row) =>
    closed(row, 'axisId status file quote') && id(row.axisId) && ['pass', 'fail'].includes(row.status) &&
    str(row.file) && str(row.quote)), 'each manual axis');
  for (const { axisId } of data.observations) {
    if (axes.some(({ id, probe }) => id === axisId && probe.kind === 'command')) {
      throw fail('LAZY_ABSTENTION_BLOCKED', 'Command axis ' + axisId + ' must run its probe.');
    }
  }
  evidence(data.observations.length === needs.length && unique(data.observations, (row) => row.axisId), 'each manual axis');
  inputs.evidence = [];
  const results = [];
  for (const { id, probe } of needs) {
    const row = data.observations.find(({ axisId }) => axisId === id);
    evidence(row, id);
    const roots = [...ctx.repos.filter(({ id }) => !probe.repo || probe.repo === id).map(({ root }) => root), ctx.runDir];
    let pin;
    for (const root of roots) {
      const file = await realpath(resolve(root, row.file)).catch(() => null);
      if (!file) continue;
      const key = pathKey(file);
      if (!key.startsWith(pathKey(root) + '/')) continue;
      evidence(!excluded.includes(key) && !stagePrefixes.some((prefix) => key.startsWith(prefix)), id);
      const bytes = await readFile(file).catch(() => null);
      if (bytes?.toString('utf8').includes(row.quote)) { pin = { file, sha256: sha256(bytes) }; break; }
    }
    evidence(pin, id);
    inputs.evidence.push(pin);
    results.push({ axisId: id, status: row.status, summary: oneLine(row.quote), evidence: pin });
  }
  return results;
}

export async function checkWorktrees(repos, kind = 'WORLD') {
  for (const repo of repos) {
    const clean = await git(repo.root, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
    if (clean.exitCode !== 0 || clean.stdout) throw fail(kind + '_WORKTREE_DIRTY', 'Expected a clean worktree for ' + repo.id + '.');
    const head = await git(repo.root, ['rev-parse', '--verify', 'HEAD']);
    if (head.exitCode !== 0 || head.stdout.trim() !== repo.headSha) throw fail(kind + '_HEAD_CHANGED', 'HEAD changed for ' + repo.id + '.');
  }
}

export async function commandResults(ctx, axes, inputs, kind = 'WORLD') {
  const commands = axes.filter(({ probe }) => probe.kind === 'command');
  const repos = kind === 'LOOP' ? ctx.repos : ctx.repos.filter(({ id }) => commands.some(({ probe }) => probe.repo === id));
  await checkWorktrees(repos, kind);
  const tmp = join(ctx.out, 'tmp'), dir = join(ctx.runDir, 'logs'), results = [];
  await Promise.all([ensureDirectory(tmp), ensureDirectory(dir)]);
  inputs.logs = [];
  for (const { id, probe } of commands) {
    const { stdout, stderr, exitCode, error, signal, timedOut } = await runCommand(probe.argv, { cwd: findRepo(ctx, probe.repo).root,
      timeoutMs: probe.timeoutMs, env: { ...process.env, ...gitEnv, PYTHONDONTWRITEBYTECODE: '1', TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
    const violation = await checkWorktrees(repos, kind).catch((error) => error);
    const prefix = join(dir, ctx.sequence + (kind === 'LOOP' ? '-loop-orbit-' : '-world-check-') + results.length);
    const logs = {};
    for (const [stream, output] of Object.entries({ stdout, stderr })) {
      const file = prefix + '.' + stream + '.log';
      await writeFile(file, output, { flag: 'wx' });
      logs[stream] = await artifactPin(file);
      inputs.logs.push(logs[stream]);
    }
    if (violation) throw violation;
    const status = timedOut || signal || error || exitCode === null ? 'unknown' : exitCode === 0 ? 'pass' : 'fail';
    const summary = (stderr + '\n' + stdout).split('\n').map(oneLine).find(Boolean) || error ||
      (timedOut ? 'Timed out' : signal || 'Exit ' + exitCode);
    results.push({ axisId: id, status, exitCode, summary, logs });
  }
  return results;
}

export async function changedTree(repos, previous) {
  for (const { id, root, headSha } of repos) {
    const prior = previous.find((repo) => repo.id === id)?.headSha;
    if (!prior || prior === headSha) continue;
    const trees = await Promise.all([prior, headSha].map((sha) => git(root, ['rev-parse', '--verify', sha + '^{tree}'])));
    if (trees.some(({ exitCode }) => exitCode !== 0)) throw fail('GIT_TREE_UNAVAILABLE', 'Cannot compare trees for ' + id + '.');
    if (trees[0].stdout !== trees[1].stdout) return true;
  }
  return false;
}

function historyFor(state, world, effective) {
  const epochKey = worldEpoch(effective, world);
  const history = state.events.filter(({ stage, engine }) => stage === 'world-check' && engine?.counted);
  const sameEpoch = history.filter(({ engine }) => engine.epochKey === epochKey);
  return { epochKey, history, sameEpoch, prev: sameEpoch.at(-1),
    tried: [...new Set(sameEpoch.map(({ engine }) => engine.hypothesis).filter(Boolean))] };
}

export async function worldCheck(ctx, state, inputs) {
  if (ready(state.stages['world-check'])) {
    throw fail('WORLD_CHECK_ALREADY_PASSED', 'The current world check already passed on this revision.');
  }
  const { axes, maxAttempts } = await pinnedJson(ctx.worldSpec, 'WORLD');
  const spec = state.latest['world-spec'];
  const { epochKey, history, sameEpoch, prev, tried } = historyFor(state, ctx.worldSpec, ctx.effective);
  const hypothesis = ctx.options.hypothesis?.trim(), pivot = ctx.options.pivot?.trim();
  const engine = { out: ctx.out, artifacts: {}, epochKey, openAxes: prev?.engine.openAxes ?? [], epochAttempts: sameEpoch.length,
    maxAttempts, stagnantCount: prev?.engine.stagnantCount ?? 0, counted: false, hypothesis, pivot };
  const blocked = (code, message, next) => blockedVerdict(fail(code, message, next), { engine });
  const budget = () => {
    const open = engine.openAxes.join(', ') || 'none';
    return blocked('WORLD_BUDGET_EXHAUSTED', 'World check budget exhausted with open axes: ' + open,
      ['Escalate open axes (' + open + ') to the operator or start a new run with revised scope.']);
  };
  const check = (flags = []) => worldCommand(ctx, 'check', [...(ctx.options.observe ? ['--observe', ctx.options.observe] : []), ...flags]);
  const pivotRequired = engine.stagnantCount >= 2;
  const pivotFlags = worldPivotFlags(state), pivotNext = [check(pivotFlags)];
  const needPivot = () => blocked('STAGNATION_PIVOT_REQUIRED', 'Supply a real pivot and a fresh hypothesis. Commit changed command probes or behavior.', pivotNext);
  if (engine.epochAttempts >= maxAttempts || history.length >= maxAttempts * 2 && !spec.engine.approved) return budget();
  try {
    await ensureDirectory(ctx.out);
    const receipts = ctx.options.lens?.length ? await lenses(ctx, state, inputs, spec.inputs.file.sha256) : [];
    if (pivotRequired && (!pivot || !hypothesis || tried.includes(hypothesis) || axes.some(({ id, probe }) =>
      probe.kind === 'command' && engine.openAxes.includes(id)) &&
      !await changedTree(ctx.repos, prev.inputs.repos))) return needPivot();
    const needsLens = pivotRequired && lensRequired(state);
    if (needsLens && !receipts.some((receipt) => receipt.observationAttempt === prev.attempt &&
        receipt.observationSha256 && receipt.observationSha256 === prev.engine.artifacts.observation?.sha256 && receipt.nextHypothesis === hypothesis)) {
      const verdict = needPivot();
      verdict.blockers.push({ code: 'WORLD_PIVOT_LENS_REQUIRED', message: 'Bind a valid lens to the last counted observation and the new hypothesis.' });
      return verdict;
    }
    const manual = await manualResults(ctx, axes, inputs);
    const results = [...manual, ...await commandResults(ctx, axes, inputs)];
    const openAxes = results.filter(({ status }) => status !== 'pass').map(({ axisId }) => axisId).sort();
    const observation = join(ctx.out, 'observation.json');
    await writeAtomic(observation, jsonLine({ schema: 1, epochKey, results, openAxes }));
    engine.artifacts.observation = await artifactPin(observation);
    engine.openAxes = openAxes;
    if (results.some(({ status }) => status === 'unknown')) return { ...blocked('WORLD_PROBE_ERROR',
      'A command probe did not produce an exit code. See the observation logs.', pivotRequired ? pivotNext : [check()]), outcome: 'unknown' };
    engine.counted = true;
    engine.epochAttempts++;
    const strictProgress = prev && openAxes.length < prev.engine.openAxes.length &&
      openAxes.every((axis) => prev.engine.openAxes.includes(axis)) &&
      !sameEpoch.some(({ engine }) => engine.openAxes.join(',') === openAxes.join(',')) && (!hypothesis || !tried.includes(hypothesis));
    engine.stagnantCount = !openAxes.length || pivotRequired || !prev || strictProgress ? 0 : engine.stagnantCount + 1;
    if (!openAxes.length) return { outcome: 'pass', engine };
    if (engine.epochAttempts >= maxAttempts) return budget();
    return engine.stagnantCount >= 2 ? needPivot() : blocked('WORLD_AXES_OPEN', 'Open axes: ' + openAxes.join(', '),
      [worldCommand(ctx, 'reinject'), check()]);
  } catch (error) {
    if (['WORLD_EVIDENCE_REQUIRED', 'LAZY_ABSTENTION_BLOCKED'].includes(error.code)) {
      error.next = [worldCommand(ctx, 'check', ['--observe', join(ctx.runDir, 'inputs', 'observe.json'),
        ...(pivotRequired ? pivotFlags : [])])];
    }
    return blockedVerdict(error, { engine });
  }
}

export async function worldReinject(state) {
  requireStrictMode(state);
  const spec = state.latest['world-spec'], pin = spec?.engine?.artifacts.worldSpec;
  const common = { stage: 'world-reinject', run: state.runDir, profile: state.profile, baseDrift: state.baseDrift };
  if (!pin) return blockedVerdict(fail('WORLD_SPEC_REQUIRED', 'Supply a world spec first.', worldSpecNext(state)), common);
  const { rules, axes, revokedIds, maxAttempts } = await pinnedJson(pin, 'WORLD');
  const check = state.stages['world-check'];
  const checkState = !check ? 'unprobed' : check.stale ? 'stale' : check.outcome;
  const effective = (state.acceptedAmend ?? state.latest.brief).engine.artifacts.brief;
  const { sameEpoch, prev, tried } = historyFor(state, pin, effective);
  const observation = check?.engine?.artifacts.observation ?? prev?.engine.artifacts.observation;
  const results = observation && (await pinnedJson(observation, 'WORLD_OBSERVATION').catch(() => null))?.results;
  const open = check?.engine?.openAxes ?? prev?.engine.openAxes;
  const openAxes = axes.filter(({ id }) => checkState === 'stale' || !check?.engine?.counted || !open ||
    !observation || open.includes(id)).map((axis) => ({ ...axis, last: results?.find(({ axisId }) => axis.id === axisId)?.summary }));
  const revoked = rules.filter(({ id }) => revokedIds.includes(id)).map((rule) => ({ ...rule,
    supersededBy: rules.filter(({ supersedes }) => supersedes?.includes(rule.id)).map(({ id }) => id) }));
  const active = rules.filter(({ id }) => !revokedIds.includes(id));
  const activeForbid = active.filter(({ polarity }) => polarity === 'forbid').map((rule) =>
    ({ ...rule, axes: axes.filter(({ guards }) => guards?.includes(rule.id)).map(({ id }) => id) }));
  const activeRequire = active.filter(({ polarity }) => polarity === 'require');
  const budget = { epochAttempts: sameEpoch.length, maxAttempts, stagnantCount: prev?.engine.stagnantCount ?? 0, triedHypotheses: tried };
  const sections = [
    ['FORBID (DO NOT VIOLATE):', activeForbid.map(({ id, statement, axes }) => id + ': ' + statement + ' | guards: ' + axes.join(', '))],
    ['REVOKED (REMOVE / DO NOT APPLY):', revoked.map(({ id, statement, source, supersededBy }) =>
      id + ': ' + statement + ' | source: ' + JSON.stringify(source) + ' | superseded by: ' + supersededBy.join(', '))],
    ['OPEN AXES (' + openAxes.length + '/' + axes.length + ', check=' + checkState + '):', openAxes.map(({ id, ring, probe, target, last }) =>
      id + ' (' + ring + ', ' + probe.kind + ') -> ' + target + ' | last: ' + (last ?? 'none'))],
    ['REQUIRE:', activeRequire.map(({ id, statement }) => id + ': ' + statement)],
  ];
  const reinjectLines = reinjectSections(sections);
  reinjectLines.push('BUDGET: ' + budget.epochAttempts + '/' + maxAttempts + ' | stagnant: ' + budget.stagnantCount + '/2 | tried: ' + JSON.stringify(tried));
  return createVerdict({ ...common, outcome: 'pass', next: computeNext(state),
    engine: { checkState, activeForbid, revoked, openAxes, closedAxisCount: axes.length - openAxes.length, activeRequire, budget, reinjectLines } });
}
