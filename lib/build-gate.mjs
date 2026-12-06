import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { amendNeedsApproval, overlaps, pinnedBrief, repoKeys, riskMatcher } from './brief.mjs';
import { ensureDirectory, pinnedJson, ready } from './gate.mjs';
import { Blocker, diffArgs, git, isProdPath, parseNumstat, pathKey, runCommand, shellCommand } from './platform.mjs';

const diff = (repo, ...args) => git(repo.root, ['diff', ...diffArgs, '--no-relative', '--ignore-submodules=none', ...args]);
const status = (repo) => git(repo.root, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
const stop = (code, message, outcome = 'fail') => { throw new Blocker(code, message, { outcome }); };
const production = ({ path }) => isProdPath(path);
const noExtension = (path) => path.slice(0, path.length - posix.extname(path).length);
const identifier = /(?<![\w$])(?<!\.\s*)([\w$]+)(?:\s*\??\.\s*([\w$]+))?/g;
const mask = (text) => text.replace(/[^\n]/g, ' ');
const strings = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
const imports = /(?:^|[\n;])\s*import\s+([\w$*,\s{}]+?)\s+from\s*['"]([^'"\n]+)['"]/g;
const hunkRange = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const blobAt = (repo, ref, path) => git(repo.root, ['cat-file', '-p', ref + ':' + path]);

function stripCommentsAndTemplates(source) {
  const tokens = new RegExp(strings.source + String.raw`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|[{}\x60]`, 'g');
  const chunk = /(?:\\(?:[\s\S]|$)|[^`\\$]|\$(?!\{))*(\$\{|`|$)/y;
  // Keep interpolation code and preserve offsets for matching added lines.
  const braces = [];
  let text = '', end = 0;
  for (let match; (match = tokens.exec(source)); ) {
    const [token] = match;
    text += source.slice(end, match.index);
    if (token === '{') braces.push(false);
    if (token === '`' || token === '}' && braces.pop()) {
      chunk.lastIndex = tokens.lastIndex;
      const [tail, close] = chunk.exec(source);
      if (close === '${') braces.push(true);
      text += mask(token + tail);
      tokens.lastIndex = chunk.lastIndex;
    } else text += token.startsWith('/') ? mask(token) : token;
    end = tokens.lastIndex;
  }
  return text + source.slice(end);
}

async function reuses(repo, pin, path) {
  const [blob, patch] = await Promise.all([
    blobAt(repo, repo.headSha, path),
    diff(repo, '--text', '-U0', repo.mergeBase, repo.headSha, '--', ':(literal)' + path),
  ]);
  if (patch.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot inspect patch for ' + path, 'unknown');
  if (blob.exitCode !== 0) return false;
  const source = stripCommentsAndTemplates(blob.stdout), code = source.replace(strings, mask);
  const bindings = [], defaults = [];
  const target = noExtension(pin.path);
  const body = source.replace(imports, (statement, clause, specifier, offset) => {
    if (!code.startsWith('import', offset + statement.indexOf('import'))) return statement;
    const relative = specifier.startsWith('.');
    const module = relative ? posix.join(posix.dirname(path), specifier) : specifier;
    const linked = [module, noExtension(module), module + '/index'].some((candidate) =>
      candidate === target || !relative && target.includes('/') && candidate.endsWith('/' + target));
    if (linked && !/^type\s+[{*\w$]/.test(clause)) {
      for (const field of /\{([^}]+)\}/.exec(clause)?.[1].split(',') ?? []) {
        const [, name, local] = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(field.trim()) ?? [];
        if (name === pin.symbol) bindings.push(local ?? name);
      }
      const namespace = /\*\s+as\s+([\w$]+)/.exec(clause)?.[1], fallback = /^[\w$]+/.exec(clause)?.[0];
      if (namespace) bindings.push(namespace + '.' + pin.symbol);
      if (fallback) defaults.push(fallback);
    }
    return mask(statement);
  });
  const lines = body.replace(strings, mask).replace(/([{,]\s*)([\w$]+)(?=\s*:)/g, (_, prefix, name) => prefix + mask(name)).split('\n');
  const additions = [];
  let line;
  for (const row of patch.stdout.split('\n')) {
    const hunk = hunkRange.exec(row);
    if (hunk) {
      line = Number(hunk[2]) - 1;
      additions.push(';');
    } else if (row.startsWith('diff --git ')) line = undefined;
    else if (line !== undefined && row.startsWith('+')) additions.push(lines[line++]);
    else if (line !== undefined && row.startsWith(' ')) line++;
  }
  const added = new Set([...additions.join('\n').matchAll(identifier)].flatMap(([, name, member]) => member ? [name, name + '.' + member] : [name]));
  if (bindings.some((name) => added.has(name))) return true;
  if (!defaults.some((name) => added.has(name))) return false;
  const sourceModule = await blobAt(repo, repo.headSha, pin.path);
  if (sourceModule.exitCode !== 0) return false;
  if (pin.symbol === 'default') return true;
  const exports = stripCommentsAndTemplates(sourceModule.stdout).replace(strings, mask);
  const pattern = /\bexport\s+(?:default\s+(?:(?:(?:async\s+)?function\s*\*?|class)\s+([\w$]+)|([\w$]+)(?=\s*(?:;|$)|[ \t]*\r?\n(?!\s*[.([?+\-*/])))|\{([^}]+)\})/g;
  return [...exports.matchAll(pattern)].some(([, declared, reference, list]) =>
    (declared ?? reference) === pin.symbol || list?.split(',').some((item) => item.trim().split(/\s+/).join(' ') === pin.symbol + ' as default'));
}

async function gitValue(repo, args, code, outcome) {
  const result = await git(repo.root, args);
  if (result.exitCode !== 0 || !result.stdout.trim()) stop(code, 'Cannot resolve ' + args.at(-1) + ' in ' + repo.id + '.', outcome);
  return result.stdout.trim();
}
const mergeBaseFor = (repo) => gitValue(repo, ['merge-base', repo.baseSha, repo.headSha], 'BUILD_GIT_FAILED', 'unknown');
const sliceRef = (repo, ref) => gitValue(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], 'SLICE_REF_INVALID');

async function repoDiff(repo, { diffBase, checkClean = true } = {}) {
  const [clean, mergeBase] = await Promise.all([checkClean ? status(repo) : null, diffBase ?? mergeBaseFor(repo)]);
  if (clean && clean.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot inspect ' + repo.id, 'unknown');
  if (clean?.stdout) stop('BUILD_WORKTREE_DIRTY', 'Commit or remove pending changes in ' + repo.id + '.');
  const range = [mergeBase, repo.headSha, '--'];
  const [check, stat] = await Promise.all([diff(repo, '--check', ...range), diff(repo, '--numstat', '-z', ...range)]);
  if (![0, 2].includes(check.exitCode) || stat.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot diff ' + repo.id, 'unknown');
  const rows = parseNumstat(stat.stdout);
  const changed = await Promise.all(rows.map(async ([added, deleted, path]) => {
    if (added === '-' && isProdPath(path)) {
      const refs = [mergeBase, repo.headSha].map((ref) => ref + ':' + path);
      const blobs = await Promise.all(refs.map((ref) => git(repo.root, ['cat-file', 'blob', ref], { encoding: 'buffer' })));
      const present = blobs.filter(({ exitCode }) => exitCode === 0);
      if (blobs.some(({ exitCode }) => ![0, 128].includes(exitCode)) || !present.length) {
        stop('BUILD_GIT_FAILED', 'Cannot read blobs for ' + path, 'unknown');
      }
      if (!present.some(({ stdout }) => stdout.includes(0))) {
        // --numstat still trusts -diff, while --text forces the patch to contain text hunks.
        const patch = present.length === 2 ? await diff(repo, '--text', '-U0', '--inter-hunk-context=0', ...refs) : null;
        if (patch && patch.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot count lines for ' + path, 'unknown');
        const text = present[0].stdout.toString();
        added = patch ? patch.stdout.split('\n').map((line) => hunkRange.exec(line)).filter(Boolean).reduce((sum, [, removed = '1', , inserted = '1']) =>
          sum + Number(removed) + Number(inserted), 0) : text ? text.split('\n').length - Number(text.endsWith('\n')) : 0;
        deleted = 0;
      }
    }
    return { repo: repo.id, path, lines: (+added || 0) + (+deleted || 0) };
  }));
  return { ...repo, mergeBase, changed, whitespace: check.exitCode === 2 && (check.stdout.trim() || check.stderr.trim() || repo.id) };
}

async function externalChecks(ctx, repos, prefix) {
  const checks = [];
  const configured = ctx.projectConfig.ghostship?.checks;
  if (!configured?.length) return checks;
  const applicable = configured.flatMap((check) => {
    if (check.repo && !ctx.repos.some(({ id }) => id === check.repo)) {
      stop('INVALID_LAYER2', 'Unknown check repository: ' + check.repo, 'unknown');
    }
    return repos.filter(({ id, mergeBase, headSha }) => (!check.repo || check.repo === id) && mergeBase !== headSha)
      .map((target) => ({ check, target }));
  });
  const missing = applicable.filter(({ target }) => target.hasWorktree === false);
  if (missing.length) return missing.map(({ check, target }) => ({
    id: check.id, repo: target.id, status: 'unknown', code: 'SLICE_CHECKOUT_REQUIRED',
    message: 'Supply --checkout for ' + target.id + ' to run its checks.',
  }));
  const dir = join(ctx.runDir, 'logs');
  await ensureDirectory(dir);
  for (const { check: { id, argv, timeoutMs }, target } of applicable) {
    const { stdout, stderr, ...processResult } = await runCommand(argv, { cwd: target.root, timeoutMs });
    const file = join(dir, prefix + '-' + checks.length);
    const logs = { stdout: file + '.stdout.log', stderr: file + '.stderr.log' };
    await Promise.all([writeFile(logs.stdout, stdout, { flag: 'wx' }), writeFile(logs.stderr, stderr, { flag: 'wx' })]);
    const status = !processResult.timedOut && !processResult.signal && !processResult.error && [0, 1].includes(processResult.exitCode)
      ? processResult.exitCode === 0 ? 'pass' : 'fail' : 'unknown';
    checks.push({ id, repo: target.id, status, ...processResult, logs });
  }
  for (const repo of repos.filter(({ hasWorktree }) => hasWorktree !== false)) {
    const clean = await status(repo);
    if (clean.exitCode !== 0 || clean.stdout) {
      checks.push({ id: 'worktree', repo: repo.id, status: clean.exitCode === 0 ? 'fail' : 'unknown', code: 'BUILD_WORKTREE_DIRTY' });
      continue;
    }
    const head = await git(repo.root, ['rev-parse', '--verify', 'HEAD']);
    if (head.exitCode !== 0 || head.stdout.trim() !== repo.headSha) checks.push({ id: 'worktree', repo: repo.id,
      status: head.exitCode === 0 ? 'fail' : 'unknown', code: 'BUILD_HEAD_CHANGED' });
  }
  return checks;
}

export async function buildGate(ctx, state) {
  const [brief, repos, key] = await Promise.all([
    pinnedBrief(ctx.effective), Promise.all(ctx.repos.map((repo) => repoDiff(repo))), repoKeys(ctx.repos),
  ]);
  return evaluateBuild(ctx, state, brief, repos, key);
}

async function evaluateBuild(ctx, state, brief, repos, key, slice, wave) {
  const changed = repos.flatMap(({ changed }) => changed);
  const prodLines = changed.filter(production).reduce((sum, { lines }) => sum + lines, 0);
  const engine = { out: ctx.out, artifacts: {}, repos: repos.map(({ id, mergeBase }) => ({ id, mergeBase })), prodLines, files: changed.length };
  const checks = [], blockers = [];
  const block = (code, message, details) => blockers.push({ code, message, ...details });
  const writes = new Set((slice ?? brief).writeSet.map(key)), next = [];
  const undeclared = changed.filter((row) => !writes.has(key(row)));
  if (!changed.length) block('EMPTY_DIFF', 'Commit the implementation.');
  for (const { whitespace } of repos) if (whitespace) block('DIFF_CHECK_FAILED', whitespace);
  for (const row of changed.filter((entry) => overlaps(entry, brief.outOfScopePaths, key))) {
    block('OUT_OF_SCOPE_TOUCHED', 'Protected path: ' + row.path, row);
  }
  let escalateTo;
  if (slice) {
    if (undeclared.length) block('PARALLEL_WRITESET_BREACH', 'Undeclared paths: ' + undeclared.map(key).join(', '));
  } else {
    const risk = riskMatcher(ctx.projectConfig, key);
    const escalate = prodLines > 300 || changed.some(risk) || repos.filter(({ changed }) => changed.some(production)).length >= 2;
    if (escalate) escalateTo = 'critical';
    const risky = undeclared.filter(risk), drift = undeclared.filter((row) => production(row) && !risk(row));
    for (const [rows, code] of [[risky, 'UNDECLARED_RISK_PATH'], [drift, 'WRITESET_DRIFT']]) {
      if (rows.length) block(code, 'Undeclared paths: ' + rows.map(key).join(', '));
    }
    if (!blockers.some(({ code }) => code === 'OUT_OF_SCOPE_TOUCHED') && (risky.length || drift.length)) {
      const initial = state.acceptedAmend ? await pinnedBrief(ctx.initial) : brief;
      const approve = amendNeedsApproval(brief, initial, ctx.profile, escalate,
        state.acceptedAmend?.engine.unapproved ?? 0, risky.length + drift.length);
      next.push(shellCommand(['ghostship', 'amend', '--run', ctx.runDir, ...[...risky, ...drift].flatMap(({ repo, path }) =>
        ['--add-write', repo + ':' + path]), '--reason', '<reason>', ...(approve ? ['--approve'] : [])]));
    }
  }
  if (prodLines > brief.effectiveProdLinesHard || changed.length > (brief.budget.filesHard ?? Infinity)) {
    block('BUDGET_EXCEEDED', 'Changed ' + prodLines + ' production lines across ' + changed.length + ' files.');
  }
  for (const pin of changed.length ? brief.reusePins : []) {
    if (slice && (pin.target === undefined || !writes.has(key({ ...pin, path: pin.target })))) continue;
    const repo = repos.find(({ id }) => id === pin.repo);
    const files = pin.target ? repo.changed.filter((row) => key(row) === key({ ...pin, path: pin.target })) : repo.changed.filter(production);
    if (!(await Promise.all(files.map(({ path }) => reuses(repo, pin, path)))).some(Boolean)) {
      block('REUSE_PIN_UNUSED', 'Use ' + pin.symbol + ' from ' + pin.path + '.');
    }
  }
  if (!blockers.length) checks.push(...await externalChecks(ctx, repos, slice
    ? 'slice-' + slice.id + '-' + randomBytes(8).toString('hex') : ctx.sequence + '-build-gate'));
  for (const check of checks.filter(({ status }) => status !== 'pass')) {
    block(check.code ?? (check.status === 'fail' ? 'LAYER2_CHECK_FAILED' : 'LAYER2_CHECK_UNKNOWN'),
      check.message ?? 'Check ' + check.id + ' in ' + check.repo + '.');
  }
  const outcome = checks.some(({ status }) => status === 'unknown') ? 'unknown' : blockers.length ? 'fail' : 'pass';
  return slice ? { outcome, checks, blockers, next, inputs: { repos, slice: slice.id },
    engine: { slice: slice.id, wave, repos: repos.map(({ id, mergeBase, headSha }) => ({ id, mergeBase, headSha })),
      prodLines, files: changed.length, artifacts: {} } } : { outcome, escalateTo, engine, checks, blockers, next };
}

function sliceFlags(options, repos, name) {
  const result = new Map();
  for (const spec of options[name] ?? []) {
    const split = spec.indexOf('=');
    const id = split < 0 && repos.length === 1 ? repos[0].id : spec.slice(0, split);
    const value = spec.slice(split + 1);
    if (split < 0 && repos.length !== 1 || !value.trim() || !repos.some((repo) => repo.id === id) || result.has(id)) {
      stop('CLI_USAGE', 'Supply one valid [repo=]value per repository for --' + name + '.', 'unknown');
    }
    result.set(id, value);
  }
  return result;
}

async function sliceDiff(repo, checkout, head, base, priorWrites, key) {
  if (checkout !== undefined) {
    repo.root = resolve(checkout);
    const code = 'SLICE_CHECKOUT_MISMATCH';
    repo.root = resolve(await gitValue(repo, ['rev-parse', '--show-toplevel'], code));
    const commonDir = await gitValue(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'], code);
    if (pathKey(resolve(repo.root, commonDir)) !== pathKey(repo.commonDir)) stop(code, 'Checkout belongs to another repository: ' + repo.root);
  }
  const headSha = checkout !== undefined || head !== undefined ? await sliceRef(repo, head ?? 'HEAD') : repo.headSha;
  const hasWorktree = head === undefined;
  Object.assign(repo, { headSha, hasWorktree });
  const baseMerge = await mergeBaseFor(repo);
  let diffBase = baseMerge;
  if (base !== undefined) {
    diffBase = await sliceRef(repo, base);
    const ancestors = await Promise.all([[baseMerge, diffBase], [diffBase, headSha]].map((pair) =>
      git(repo.root, ['merge-base', '--is-ancestor', ...pair])));
    if (ancestors.some(({ exitCode }) => exitCode !== 0)) stop('SLICE_BASE_INVALID', 'Slice base is outside the revision ancestry for ' + repo.id + '.');
    const stat = await diff(repo, '--numstat', '-z', baseMerge, diffBase, '--');
    if (stat.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot inspect slice base for ' + repo.id + '.', 'unknown');
    for (const [, , path] of parseNumstat(stat.stdout)) {
      if (!priorWrites.has(key({ repo: repo.id, path }))) stop('SLICE_BASE_UNDECLARED', 'Earlier waves do not cover ' + repo.id + ':' + path);
    }
  }
  return repoDiff(repo, { diffBase, checkClean: hasWorktree });
}

export async function sliceBuildGate(ctx, state) {
  const { repos, projectConfig } = state;
  const [checkouts, heads, bases] = ['checkout', 'head', 'base'].map((name) => sliceFlags(ctx.options, repos, name));
  for (const id of checkouts.keys()) {
    if (heads.has(id)) stop('CLI_USAGE', 'Choose either --checkout or --head for ' + id + '.', 'unknown');
  }
  const [plan, brief, key] = await Promise.all([pinnedJson(ctx.plan, 'PLAN'), pinnedBrief(ctx.effective), repoKeys(repos)]);
  const slice = plan.slices.find(({ id }) => id === ctx.options.slice);
  if (!slice) stop('SLICE_NOT_FOUND', 'Unknown slice: ' + ctx.options.slice);
  const wave = plan.waves.find(({ slices }) => slices.includes(slice.id)).wave;
  const earlier = new Set(plan.waves.slice(0, wave).flatMap(({ slices }) => slices));
  const priorWrites = new Set(plan.slices.filter(({ id }) => earlier.has(id)).flatMap(({ writeSet }) => writeSet.map(key)));
  const active = new Set([...slice.writeSet.map(({ repo }) => repo), ...checkouts.keys(), ...heads.keys(), ...bases.keys()]);
  const inspected = await Promise.all(repos.filter(({ id }) => active.has(id)).map((repo) =>
    sliceDiff({ ...repo }, checkouts.get(repo.id), heads.get(repo.id), bases.get(repo.id), priorWrites, key)));
  const result = await evaluateBuild({ ...ctx, repos, projectConfig }, state, brief, inspected, key, slice, wave);
  if (result.outcome === 'pass' && !ready(state.stages['build-gate'])) {
    result.next.push(shellCommand(['ghostship', 'build-gate', '--run', ctx.runDir]));
  }
  return result;
}
