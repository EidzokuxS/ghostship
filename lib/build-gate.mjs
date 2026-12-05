import { writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { overlaps, pinnedBrief, repoKeys, riskMatcher } from './brief.mjs';
import { ensureDirectory } from './gate.mjs';
import { Blocker, diffArgs, git, isProdPath, parseNumstat, runCommand, shellCommand } from './platform.mjs';

const diff = (repo, ...args) => git(repo.root, ['diff', ...diffArgs, ...args]);
const status = (repo) => git(repo.root, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
const stop = (code, message, outcome = 'fail') => { throw new Blocker(code, message, { outcome }); };
const production = ({ path }) => isProdPath(path);
const noExtension = (path) => path.slice(0, path.length - posix.extname(path).length);
const identifier = /(?<![\w$.])[\w$]+(?![\w$]|\s*:)/g;
const mask = (text) => text.replace(/[^\n]/g, ' ');
const comments = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const imports = /(?:^|[\n;])\s*import\s+([\w$*,\s{}]+?)\s+from\s*['"]([^'"\n]+)['"]/g;

async function reuses(repo, pin, path) {
  const [blob, patch] = await Promise.all([
    git(repo.root, ['cat-file', '-p', repo.headSha + ':' + path]),
    diff(repo, '-U0', repo.mergeBase, repo.headSha, '--', ':(literal)' + path),
  ]);
  if (patch.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot inspect patch for ' + path, 'unknown');
  if (blob.exitCode !== 0) return false;
  const source = blob.stdout.replace(comments, (token) => token.startsWith('/') ? mask(token) : token);
  const code = source.replace(comments, mask);
  const bindings = [...source.matchAll(imports)].flatMap((match) => {
    const [statement, clause, specifier] = match;
    if (!code.startsWith('import', match.index + statement.indexOf('import'))) return [];
    const target = noExtension(pin.path);
    const linked = specifier.startsWith('.') ? noExtension(posix.join(posix.dirname(path), specifier)) === target
      : noExtension(specifier) === target || noExtension(specifier).endsWith('/' + target) ||
      noExtension(posix.basename(specifier)) === posix.basename(target);
    if (!linked) return [];
    const named = /\{([^}]+)\}/.exec(clause)?.[1].split(',').map((field) => field.trim().split(/\s+as\s+/)) ?? [];
    const binding = /^(\*\s+as\s+[\w$]+|[\w$]+)/.exec(clause.trim().replace(/^type\s+(?=[{*])/, ''))?.[0].split(/\s+/).at(-1);
    return [...named.filter(([name]) => name === pin.symbol).map((parts) => parts.at(-1)), ...(binding ? [binding] : [])];
  });
  const body = source.replace(imports, mask).replace(comments, mask);
  const lines = body.split('\n'), additions = [];
  let line;
  for (const row of patch.stdout.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) line = Number(hunk[1]) - 1;
    else if (line !== undefined && row.startsWith('+')) additions.push(lines[line++]);
    else if (line !== undefined && row.startsWith(' ')) line++;
  }
  const added = new Set(additions.join('\n').match(identifier));
  return bindings.some((name) => added.has(name) && body.match(identifier)?.includes(name));
}

async function repoDiff(repo) {
  const [clean, base] = await Promise.all([status(repo), git(repo.root, ['merge-base', repo.baseSha, repo.headSha])]);
  if (clean.exitCode !== 0 || base.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot inspect ' + repo.id, 'unknown');
  if (clean.stdout) stop('BUILD_WORKTREE_DIRTY', 'Commit or remove pending changes in ' + repo.id + '.');
  const mergeBase = base.stdout.trim(), range = [mergeBase, repo.headSha, '--'];
  const [check, stat] = await Promise.all([diff(repo, '--check', ...range), diff(repo, '--numstat', '-z', ...range)]);
  if (check.exitCode === 2) stop('DIFF_CHECK_FAILED', check.stdout.trim() || check.stderr.trim());
  if (check.exitCode !== 0 || stat.exitCode !== 0) stop('BUILD_GIT_FAILED', 'Cannot diff ' + repo.id, 'unknown');
  return { ...repo, mergeBase, changed: parseNumstat(stat.stdout).map(([added, deleted, path]) =>
    ({ repo: repo.id, path, lines: (+added || 0) + (+deleted || 0) })) };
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

export async function buildGate(ctx) {
  const [brief, repos, key] = await Promise.all([pinnedBrief(ctx.effective), Promise.all(ctx.repos.map(repoDiff)), repoKeys(ctx.repos)]);
  const changed = repos.flatMap(({ changed }) => changed);
  const prodLines = changed.filter(production).reduce((sum, { lines }) => sum + lines, 0);
  const engine = { out: ctx.out, artifacts: {}, repos: repos.map(({ id, mergeBase }) => ({ id, mergeBase })), prodLines, files: changed.length };
  const checks = [], blockers = [];
  const block = (code, message, details) => blockers.push({ code, message, ...details });
  const writes = new Set(brief.writeSet.map(key)), risk = riskMatcher(ctx.projectConfig, true), next = [];
  const undeclared = changed.filter((row) => !writes.has(key(row)));
  if (repos.every(({ mergeBase, headSha }) => mergeBase === headSha)) block('EMPTY_DIFF', 'Commit the implementation.');
  for (const row of changed.filter((entry) => overlaps(entry, brief.outOfScopePaths, key))) {
    block('OUT_OF_SCOPE_TOUCHED', 'Protected path: ' + row.path, row);
  }
  const risky = undeclared.filter(({ path }) => risk(path));
  const drift = undeclared.filter(({ path }) => isProdPath(path) && !risk(path));
  for (const [rows, code] of [[risky, 'UNDECLARED_RISK_PATH'], [drift, 'WRITESET_DRIFT']]) {
    if (rows.length) block(code, 'Undeclared paths: ' + rows.map(key).join(', '));
  }
  if (!blockers.some(({ code }) => code === 'OUT_OF_SCOPE_TOUCHED') && (risky.length || drift.length)) {
    next.push(shellCommand(['ghostship', 'amend', '--run', ctx.runDir, ...[...risky, ...drift].flatMap(({ repo, path }) =>
      ['--add-write', repo + ':' + path]), '--reason', '<reason>', ...(risky.length ? ['--approve'] : [])]));
  }
  if (prodLines > brief.effectiveProdLinesHard || changed.length > (brief.budget.filesHard ?? Infinity)) {
    block('BUDGET_EXCEEDED', 'Changed ' + prodLines + ' production lines across ' + changed.length + ' files.');
  }
  for (const pin of brief.reusePins) {
    const repo = repos.find(({ id }) => id === pin.repo), files = repo.changed.filter(production);
    if (files.length && !(await Promise.all((pin.target ? [pin.target] : files.map(({ path }) => path))
      .map((file) => reuses(repo, pin, file)))).some(Boolean)) block('REUSE_PIN_UNUSED', 'Use ' + pin.symbol + ' from ' + pin.path + '.');
  }
  if (!blockers.length) checks.push(...await externalChecks(ctx, repos));
  for (const check of checks.filter(({ status }) => status !== 'pass')) {
    block(check.code ?? (check.status === 'fail' ? 'LAYER2_CHECK_FAILED' : 'LAYER2_CHECK_UNKNOWN'), 'Check ' + check.id + ' in ' + check.repo + '.');
  }
  return { outcome: checks.some(({ status }) => status === 'unknown') ? 'unknown' : blockers.length ? 'fail' : 'pass',
    escalateTo: prodLines > 300 || risky.length ? 'critical' : undefined, engine, checks, blockers, next };
}
