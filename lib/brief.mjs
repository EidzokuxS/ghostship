import { join, posix } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { artifactPin, contractTriggers, ensureDirectory, entryPin, pinnedJson, planTriggers } from './gate.mjs';
import { Blocker, diffArgs, git, isProdPath, jsonLine, parseNumstat, sanitizeDashes, sha256, shellCommand, writeAtomic } from './platform.mjs';

export const str = (v) => typeof v === 'string' && Boolean(v.trim());
const positive = (v) => Number.isSafeInteger(v) && v > 0;
export const closed = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).every((key) => keys.split(' ').includes(key));
export const list = (v, test) => Array.isArray(v) && v.every(test);
export const optional = (v, test) => v === undefined || test(v);
export const unique = (rows, key) => new Set(rows.map(key)).size === rows.length;
export const fail = (code, message, next) => new Blocker(code, message, { outcome: 'fail', next });
const require = (condition, field) => { if (!condition) throw fail('INVALID_BRIEF', 'Invalid ' + field + '.'); };
export const questionsValid = (rows) => list(rows, (row) => closed(row, 'id question options answer authority') &&
  str(row.id) && !row.id.includes('=') && str(row.question) && row.options?.length >= 2 && list(row.options, str) &&
  optional(row.answer, (answer) => row.options.includes(answer)) && optional(row.authority, str)) && unique(rows, (row) => row.id);
export function answerQuestion(data, options, validate) {
  const separator = options.answer.indexOf('='), answer = options.answer.slice(separator + 1);
  const question = data.openQuestions?.find(({ id }) => id === options.answer.slice(0, separator));
  validate(separator > 0 && question && question.options.includes(answer), 'question answer');
  Object.assign(question, { answer, authority: options.authority });
}
export const pinnedBrief = (pin) => pinnedJson(pin, 'BRIEF');
export async function snapshot(ctx, source, name) {
  const bytes = await readFile(source), file = join(ctx.out, name);
  await ensureDirectory(ctx.out);
  await writeFile(file, bytes, { flag: 'wx' });
  return { file, sha256: sha256(bytes) };
}
const actions = ['create', 'modify', 'delete'];
const kinds = ['production', 'test', 'doc', 'config', 'migration'];
const fields = 'schema taskKind outcome acceptance writeSet budget port reusePins outOfScopePaths risks openQuestions';

export async function repoKeys(repos) {
  const entries = await Promise.all(repos.map(async ({ id, root }) => {
    const result = await git(root, ['config', '--bool', '--get', 'core.ignorecase']);
    if (![0, 1].includes(result.exitCode)) throw new Blocker('GIT_CONFIG_FAILED', 'Cannot read core.ignorecase for ' + id);
    return [id, result.stdout.trim() === 'true'];
  }));
  const fold = new Map(entries);
  return ({ repo, path }) => repo + ':' + (fold.get(repo) ? path.toLowerCase() : path);
}

export function riskMatcher(config, key) {
  const patterns = ['moneyPaths', 'migrationPaths', 'packagingPaths', 'riskPaths'].flatMap((key) => config[key] ?? []);
  const regexes = [...patterns, ...(config.ghostship?.riskPaths ?? [])].map((pattern) => new RegExp(pattern));
  regexes.push(/(?:^|[/_.-])(?:money|finance|wallets?|billing|payments?|migrations?)(?:[/_.-]|$)|(?:^|\/)(?:\.github\/workflows\/|\.gitlab-ci\.|ci\/|[^/]*ci\.[ya]ml$|(?:manifest|package(?:-lock)?)\.json$|[^/]+\.lock$|Dockerfile|Makefile|Cargo\.toml$|pyproject\.toml$)/i);
  return (row) => regexes.some((regex) => regex.test(row.path) || regex.test(key(row).slice(row.repo.length + 1)));
}

export const overlaps = (entry, paths, key) => paths.some((item) => {
  const base = key(item).replace(/\/$/, '');
  return key(entry).startsWith(base + '/') || !item.path.endsWith('/') && key(entry) === base;
});
export const blob = (repo, ref, path, mode = '-p') => git(repo.root, ['cat-file', mode, ref + ':' + path]);

const baseTrees = new WeakMap();
async function baseTreePaths(repo, args) {
  const tree = await git(repo.root, ['ls-tree', '-z', '--name-only', ...args]);
  if (tree.exitCode !== 0) throw new Blocker('GIT_BASE_TREE_FAILED', 'Cannot inspect the base tree for ' + repo.id);
  return tree.stdout.split('\0');
}

async function basePath(repo, entry, key) {
  const exact = await baseTreePaths(repo, [repo.baseSha, '--', ':(literal)' + entry.path]);
  if (exact.includes(entry.path)) return entry.path;
  if (!key({ repo: repo.id, path: 'A' }).endsWith(':a')) return;
  if (!baseTrees.has(repo)) baseTrees.set(repo, baseTreePaths(repo, ['-r', '-t', repo.baseSha]));
  return (await baseTrees.get(repo)).find((path) => key({ ...entry, path }) === key(entry));
}

export async function pathEntry(row, repos, key, prefix = false, anchored = false) {
  const repo = repos.find(({ id }) => id === (row.repo === undefined && repos.length === 1 ? repos[0].id : row.repo));
  const { path } = row;
  require(repo && str(path) && !/^[a-z]:|^\/|[*?\[\\\0]/i.test(path) && !path.split('/').includes('..') &&
    (prefix || !path.endsWith('/')), 'repo-relative path');
  const normalized = posix.normalize(path);
  require(normalized !== '.' && normalized !== './', 'repo-relative path');
  const entry = { ...row, repo: repo.id, path: normalized };
  if (anchored) {
    entry.path = await basePath(repo, entry, key);
    require(entry.path, 'base path ' + repo.id + ':' + normalized);
  }
  return entry;
}

async function writeEntry(entry, repos, key) {
  const existing = await basePath(repos.find(({ id }) => id === entry.repo), entry, key);
  entry.action ??= existing ? 'modify' : 'create';
  const creating = entry.action === 'create';
  require(creating ? !existing : existing, (creating ? 'create path already exists at base ' : 'base path ') + entry.repo + ':' + entry.path);
  entry.path = existing ?? entry.path;
  return entry;
}
const revision = async (repo, ref) => {
  const result = await git(repo.root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
  require(result.exitCode === 0, 'port source revision ' + ref);
  return result.stdout.trim();
};

async function portBudget(data, repos, key) {
  const port = data.port;
  require(closed(port, 'repo sourceRef sourcePath maxRatio adapterLines') &&
    (str(port.sourceRef) && port.sourcePath === undefined || str(port.sourcePath) && port.sourceRef === undefined) &&
    optional(port.maxRatio, (v) => Number.isFinite(v) && v > 0 && v <= 2) &&
    optional(port.adapterLines, (v) => (v === 0 || positive(v)) && v <= 50), 'port');
  const repo = repos.find(({ id }) => id === (port.repo === undefined && repos.length === 1 ? repos[0].id : port.repo));
  require(repo, 'port.repo');
  let gitCap;
  if (port.sourcePath) {
    const source = await pathEntry({ repo: repo.id, path: port.sourcePath }, repos, key, false, true);
    require((await blob(repo, repo.baseSha, source.path, '-t')).stdout.trim() === 'blob', 'port source blob');
    if (!overlaps(source, data.writeSet, key) && !overlaps(source, data.outOfScopePaths, key)) data.outOfScopePaths.push(source);
    const result = await blob(repo, repo.baseSha, source.path);
    require(result.exitCode === 0, 'port source blob');
    gitCap = result.stdout.split('\n').filter(str).length * 2;
  } else {
    const refs = port.sourceRef.split('..');
    require(refs.length <= 2 && refs.every(str), 'port source range');
    let [base, head] = await Promise.all((refs.length === 2 ? refs : [refs[0] + '^1', refs[0]]).map((ref) => revision(repo, ref)));
    if (refs.length === 2) {
      const merge = await git(repo.root, ['merge-base', base, head]);
      require(merge.exitCode === 0, 'port source merge base');
      base = merge.stdout.trim();
    }
    const result = await git(repo.root, ['diff', ...diffArgs, '--numstat', '-z', base, head, '--']);
    require(result.exitCode === 0, 'port source diff');
    port.sourceProdLines = parseNumstat(result.stdout).reduce((sum, [a, d, file]) =>
      sum + (isProdPath(file) ? (+a || 0) + (+d || 0) : 0), 0);
    gitCap = Math.ceil(port.sourceProdLines * (port.maxRatio ?? 1.25)) + (port.adapterLines ?? 0);
  }
  port.gitCap = Math.min(Number.MAX_SAFE_INTEGER, Math.max(2, gitCap));
}

async function validate(data, repos, key) {
  require(closed(data, fields) && data.schema === 1 && str(data.outcome) &&
    ['feature', 'bugfix', 'port', 'refactor', 'migration'].includes(data.taskKind), 'brief schema');
  require(data.acceptance?.length && list(data.acceptance, (row) => closed(row, 'id given when then') &&
    [row.id, row.given, row.when, row.then].every(str)) && unique(data.acceptance, (row) => row.id), 'acceptance');
  require(data.writeSet?.length && list(data.writeSet, (row) => closed(row, 'repo path action kind') &&
    actions.includes(row.action) && kinds.includes(row.kind)), 'writeSet');
  require(closed(data.budget, 'prodLinesHard filesHard') && positive(data.budget.prodLinesHard) &&
    optional(data.budget.filesHard, positive), 'budget');
  require(optional(data.risks, (rows) => list(rows, (row) => closed(row, 'kind note') && str(row.note) &&
    ['money', 'migration', 'auth', 'security', 'data-loss', 'performance', 'ux', 'rollout'].includes(row.kind))), 'risks');
  require(optional(data.openQuestions, questionsValid), 'openQuestions');
  data.writeSet = await Promise.all(data.writeSet.map(async (row) =>
    writeEntry(await pathEntry(row, repos, key), repos, key)));
  require(unique(data.writeSet, key), 'duplicate writeSet paths');
  for (const [field, keys] of [['outOfScopePaths', 'repo path'], ['reusePins', 'repo path symbol target']]) {
    const rows = data[field] === undefined ? [] : data[field];
    require(list(rows, (row) => closed(row, keys)), field);
    data[field] = await Promise.all(rows.map((row) => pathEntry(row, repos, key, field === 'outOfScopePaths', field === 'reusePins')));
  }
  for (const pin of data.reusePins) {
    const repo = repos.find(({ id }) => id === pin.repo);
    const result = await blob(repo, repo.baseSha, pin.path);
    require(str(pin.symbol) && result.exitCode === 0 && result.stdout.includes(pin.symbol), 'reusePins symbol');
    if (pin.target !== undefined) pin.target = (await pathEntry({ repo: pin.repo, path: pin.target }, repos, key)).path;
  }
  require(!data.writeSet.some((row) => overlaps(row, data.outOfScopePaths, key)), 'outOfScopePaths overlap');
  require((data.taskKind === 'port') === (data.port !== undefined), 'port for taskKind');
  if (data.port) await portBudget(data, repos, key);
  return data;
}

const cap = (data) => Math.min(data.budget.prodLinesHard, data.port?.gitCap ?? Infinity);
export const amendNeedsApproval = (data, initial, profile, risky, unapproved, extra = 0) =>
  data.taskKind === 'port' || profile === 'critical' || risky || unapproved >= 2 ||
  data.writeSet.length - initial.writeSet.length + extra > 5 ||
  cap(data) > Math.min(300, Math.floor(initial.budget.prodLinesHard * 1.2));
const critical = (data, risk) => cap(data) > 300 ||
  data.taskKind === 'migration' || data.risks?.some(({ kind }) => ['money', 'migration', 'auth', 'data-loss'].includes(kind)) ||
  planTriggers(data) || data.writeSet.some((row) => row.kind === 'migration' || risk(row));
async function save(ctx, data, meta = {}) {
  data.effectiveProdLinesHard = cap(data);
  const file = join(ctx.out, 'brief.json'), promises = join(ctx.out, 'brief-promises.md');
  const markdown = sanitizeDashes(['# ' + data.outcome, '', '## ' + 'Acceptance',
    ...data.acceptance.map(({ id, given, when, then }) => '- ' + id + ': Given ' + given + ', when ' + when + ', then ' + then),
    '', '## ' + 'Write set', ...data.writeSet.map(({ repo, path, action, kind }) => '- ' + repo + ':' + path + ' (' + action + ', ' + kind + ')'),
    '', 'Production line limit: ' + data.effectiveProdLinesHard,
    ...Object.entries({ 'File limit': data.budget.filesHard, Risks: data.risks, 'Open questions': data.openQuestions,
      'Protected paths': data.outOfScopePaths, Reuse: data.reusePins }).filter(([, value]) => value && value.length !== 0)
      .map(([label, value]) => label + ': ' + JSON.stringify(value)), ''].join('\n'));
  await ensureDirectory(ctx.out);
  await writeAtomic(file, jsonLine(data));
  await writeAtomic(promises, markdown);
  return { ...meta, contract: contractTriggers(data), plan: planTriggers(data), out: ctx.out,
    artifacts: { brief: await artifactPin(file), promises: await artifactPin(promises) } };
}

export async function brief(ctx, state, inputs) {
  const { options, repos, runDir, projectConfig } = ctx;
  const prior = state.latest.brief;
  if (prior?.outcome === 'pass') throw fail('BRIEF_ALREADY_LOCKED', 'Use amend to change the locked brief.');
  require(Boolean(options.file) !== Boolean(options.answer) && (!options.authority || options.answer), 'brief arguments');
  const key = await repoKeys(repos);
  let data;
  if (options.answer) {
    require(prior?.engine?.artifacts.brief && !state.stages.brief.stale, 'prior brief');
    data = await pinnedBrief(prior.engine.artifacts.brief);
    answerQuestion(data, options, require);
    inputs.priorBrief = entryPin(prior);
  } else {
    inputs.file = await snapshot(ctx, options.file, 'input.json');
    data = await validate(await pinnedBrief(inputs.file), repos, key);
  }
  const pending = data.openQuestions?.find(({ answer }) => answer === undefined);
  const engine = await save(ctx, data), escalateTo = critical(data, riskMatcher(projectConfig, key)) ? 'critical' : undefined;
  return pending ? { engine, outcome: 'fail', escalateTo,
    blockers: [{ code: 'OPEN_QUESTIONS_PENDING', message: pending.question }],
    next: [shellCommand(['ghostship', 'brief', '--run', runDir, '--answer', pending.id + '=' + pending.options[0]])] } :
    { engine, outcome: 'pass', escalateTo };
}

export async function amend(ctx, state, inputs) {
  const { options, repos, initial, effective } = ctx;
  const { file, reason, budget, approve, 'add-write': writes } = options;
  require(file ? !writes && !budget && !reason : writes || budget, 'amend arguments');
  if (file) inputs.file = await snapshot(ctx, file, 'input.json');
  const amendment = file ? await pinnedBrief(inputs.file) : {
    adds: (writes ?? []).map((spec) => {
      const [first, path] = spec.split(/:(.*)/s);
      return { repo: path === undefined ? undefined : first, path: path ?? first, reason };
    }),
    ...(budget && { budgetBump: { prodLinesHard: Number(budget), reason } }),
  };
  require(closed(amendment, 'adds budgetBump'), 'amend schema');
  const { adds = [], budgetBump } = amendment;
  require((adds?.length || budgetBump) && list(adds, (row) => closed(row, 'repo path action kind reason') &&
    str(row.reason) && optional(row.action, (v) => actions.includes(v)) && optional(row.kind, (v) => kinds.includes(v))) &&
    optional(budgetBump, (b) => closed(b, 'prodLinesHard reason') && positive(b.prodLinesHard) && str(b.reason)), 'amend changes');
  const [original, data, key] = await Promise.all([pinnedBrief(initial), pinnedBrief(effective), repoKeys(repos)]);
  const risk = riskMatcher(ctx.projectConfig, key), before = new Set(data.writeSet.map(key));
  let risky = false;
  for (const { reason, ...row } of adds) {
    const entry = await pathEntry(row, repos, key);
    if (overlaps(entry, data.outOfScopePaths, key)) throw fail('OUT_OF_SCOPE_AMENDMENT', 'Protected path: ' + entry.path);
    require(!before.has(key(entry)), 'duplicate amendment path');
    entry.kind ??= isProdPath(entry.path) ? 'production' : /\.md$/i.test(entry.path) ? 'doc' : 'test';
    data.writeSet.push(await writeEntry(entry, repos, key));
    before.add(key(entry));
    risky ||= entry.kind === 'migration' || risk(entry);
  }
  if (budgetBump) {
    require(budgetBump.prodLinesHard > cap(data), 'budget bump');
    data.budget.prodLinesHard = budgetBump.prodLinesHard;
    if (data.port) data.port.gitCap = Math.max(data.port.gitCap, budgetBump.prodLinesHard);
  }
  const prior = state.acceptedAmend;
  const unapproved = prior?.engine.unapproved ?? 0;
  if (!approve && amendNeedsApproval(data, original, ctx.profile, risky, unapproved)) {
    throw fail('AMEND_APPROVAL_REQUIRED', 'Repeat the amendment with --approve.');
  }
  if (prior) inputs.priorAmend = entryPin(prior);
  const engine = await save(ctx, data, { approved: Boolean(approve), unapproved: unapproved + Number(!approve), amendment });
  return { engine, outcome: 'pass', escalateTo: risky || critical(data, risk) ? 'critical' : undefined };
}
