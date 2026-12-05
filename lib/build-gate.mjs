import { writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { amendNeedsApproval, overlaps, pinnedBrief, repoKeys, riskMatcher } from './brief.mjs';
import { ensureDirectory } from './gate.mjs';
import { Blocker, diffArgs, git, isProdPath, parseNumstat, runCommand, shellCommand } from './platform.mjs';

const diff = (repo, ...args) => git(repo.root, ['diff', ...diffArgs, ...args]);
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

async function repoDiff(repo) {
  const [clean, base] = await Promise.all([status(repo), git(repo.root, ['merge-base', repo.baseSha, repo.headSha])]);
  if (clean.exitCode !== 0 || base.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot inspect ' + repo.id, 'unknown');
  if (clean.stdout) stop('BUILD_WORKTREE_DIRTY', 'Commit or remove pending changes in ' + repo.id + '.');
  const mergeBase = base.stdout.trim(), range = [mergeBase, repo.headSha, '--'];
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

async function externalChecks(ctx, repos) {
  const checks = [];
  if (!ctx.projectConfig.ghostship?.checks?.length) return checks;
  const dir = join(ctx.runDir, 'logs');
  await ensureDirectory(dir);
  for (const { id, repo, argv, timeoutMs } of ctx.projectConfig.ghostship.checks) {
    if (repo && !repos.some(({ id }) => id === repo)) stop('INVALID_LAYER2', 'Unknown check repository: ' + repo, 'unknown');
    for (const target of repos.filter((entry) => (!repo || repo === entry.id) && entry.mergeBase !== entry.headSha)) {
      const { stdout, stderr, ...processResult } = await runCommand(argv, { cwd: target.root, timeoutMs });
      const prefix = join(dir, ctx.sequence + '-build-gate-' + checks.length);
      const logs = { stdout: prefix + '.stdout.log', stderr: prefix + '.stderr.log' };
      await Promise.all([writeFile(logs.stdout, stdout, { flag: 'wx' }), writeFile(logs.stderr, stderr, { flag: 'wx' })]);
      const status = !processResult.timedOut && !processResult.signal && !processResult.error && [0, 1].includes(processResult.exitCode)
        ? processResult.exitCode === 0 ? 'pass' : 'fail' : 'unknown';
      checks.push({ id, repo: target.id, status, ...processResult, logs });
    }
  }
  for (const repo of repos) {
    const clean = await status(repo);
    if (clean.exitCode !== 0 || clean.stdout) checks.push({ id: 'worktree', repo: repo.id,
      status: clean.exitCode === 0 ? 'fail' : 'unknown', code: 'BUILD_WORKTREE_DIRTY' });
  }
  return checks;
}

export async function buildGate(ctx, state) {
  const [brief, repos, key] = await Promise.all([
    pinnedBrief(ctx.effective), Promise.all(ctx.repos.map(repoDiff)), repoKeys(ctx.repos),
  ]);
  const changed = repos.flatMap(({ changed }) => changed);
  const prodLines = changed.filter(production).reduce((sum, { lines }) => sum + lines, 0);
  const engine = { out: ctx.out, artifacts: {}, repos: repos.map(({ id, mergeBase }) => ({ id, mergeBase })), prodLines, files: changed.length };
  const checks = [], blockers = [];
  const block = (code, message, details) => blockers.push({ code, message, ...details });
  const writes = new Set(brief.writeSet.map(key)), risk = riskMatcher(ctx.projectConfig, key), next = [];
  const escalate = prodLines > 300 || changed.some(risk) || repos.filter(({ changed }) => changed.some(production)).length >= 2;
  const undeclared = changed.filter((row) => !writes.has(key(row)));
  if (!changed.length) block('EMPTY_DIFF', 'Commit the implementation.');
  for (const { whitespace } of repos) if (whitespace) block('DIFF_CHECK_FAILED', whitespace);
  for (const row of changed.filter((entry) => overlaps(entry, brief.outOfScopePaths, key))) {
    block('OUT_OF_SCOPE_TOUCHED', 'Protected path: ' + row.path, row);
  }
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
  if (prodLines > brief.effectiveProdLinesHard || changed.length > (brief.budget.filesHard ?? Infinity)) {
    block('BUDGET_EXCEEDED', 'Changed ' + prodLines + ' production lines across ' + changed.length + ' files.');
  }
  for (const pin of changed.length ? brief.reusePins : []) {
    const repo = repos.find(({ id }) => id === pin.repo);
    const files = pin.target ? repo.changed.filter((row) => key(row) === key({ ...pin, path: pin.target })) : repo.changed.filter(production);
    if (!(await Promise.all(files.map(({ path }) => reuses(repo, pin, path)))).some(Boolean)) {
      block('REUSE_PIN_UNUSED', 'Use ' + pin.symbol + ' from ' + pin.path + '.');
    }
  }
  if (!blockers.length) checks.push(...await externalChecks(ctx, repos));
  for (const check of checks.filter(({ status }) => status !== 'pass')) {
    block(check.code ?? (check.status === 'fail' ? 'LAYER2_CHECK_FAILED' : 'LAYER2_CHECK_UNKNOWN'), 'Check ' + check.id + ' in ' + check.repo + '.');
  }
  return { outcome: checks.some(({ status }) => status === 'unknown') ? 'unknown' : blockers.length ? 'fail' : 'pass',
    escalateTo: escalate ? 'critical' : undefined, engine, checks, blockers, next };
}
