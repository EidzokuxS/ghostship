import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { Blocker, commitSha, decodeJson, git, gitEnv, pathKey, runNode, sha256, shellCommand } from './platform.mjs';

const repoId = /^[a-zA-Z0-9._-]+$/;
const refArgs = (ref) => ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'];
export const kitEnvKey = (id) => 'AI_REVIEW_REPO_' + id.toUpperCase().replace(/[^A-Z0-9]/g, '_');
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);

export function parseRepoSpec(spec) {
  const first = spec.indexOf('=');
  const last = spec.lastIndexOf('@');
  const id = spec.slice(0, first);
  const path = spec.slice(first + 1, last);
  const baseRef = spec.slice(last + 1);
  if (first < 1 || last <= first + 1 || !repoId.test(id) || !isAbsolute(path) || !baseRef ||
      /^\{[^}]*\}/.test(baseRef)) {
    throw new Blocker('INVALID_REPO_SPEC', 'Expected <id>=<absolute path>@<baseRef> without reflog syntax.');
  }
  return { id, path, baseRef };
}

async function gitValue(cwd, args, code) {
  const result = await git(cwd, args);
  if (result.exitCode !== 0 || !result.stdout.trim()) {
    throw new Blocker(code, result.stderr.trim() || 'Git could not resolve ' + args.at(-1) + ' in ' + cwd);
  }
  return result.stdout.trim();
}

async function findHead(root) {
  const head = await git(root, ['rev-parse', '--verify', 'HEAD']);
  if (head.exitCode === 0 && commitSha(head.stdout.trim())) return head.stdout.trim();
  if (head.exitCode === 128) {
    const ref = await git(root, ['symbolic-ref', '-q', 'HEAD']);
    if (ref.exitCode === 0) {
      const exists = await git(root, ['show-ref', '--exists', ref.stdout.trim()]);
      if (exists.exitCode === 2) {
        throw new Blocker('UNBORN_REPO', 'Repository has no initial commit: ' + root, {
          outcome: 'fail',
          next: [shellCommand(['git', '-C', root, 'commit', '--allow-empty', '--only', '-m']) + ' "chore: init baseline"'],
        });
      }
    }
  }
  throw new Blocker('HEAD_UNAVAILABLE', 'Cannot resolve HEAD in ' + root);
}

export async function resolveRepos(specs = [], projectConfig = {}) {
  if (!specs.length) throw new Blocker('NO_REPOS', 'Supply at least one --repo.');
  const parsed = specs.map(parseRepoSpec);
  if (new Set(parsed.map(({ id }) => id)).size !== parsed.length) {
    throw new Blocker('DUPLICATE_REPO_ID', 'Each --repo must have a distinct ID.', { outcome: 'fail' });
  }
  const repos = await Promise.all(parsed.map(async ({ id, path, baseRef }) => {
    const root = await gitValue(path, ['rev-parse', '--show-toplevel'], 'REPO_UNAVAILABLE');
    const [commonDir, headSha] = await Promise.all([
      gitValue(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 'REPO_UNAVAILABLE'),
      findHead(root),
    ]);
    const pinnedHead = baseRef === 'HEAD';
    const baseSha = pinnedHead ? headSha : await gitValue(root, refArgs(baseRef), 'BASE_REF_UNAVAILABLE');
    if (!commitSha(baseSha)) throw new Blocker('BASE_REF_UNAVAILABLE', 'Expected a 40-hex commit for ' + baseRef);
    const configuredRepos = projectConfig.repos ?? {};
    const matches = Object.entries(configuredRepos).filter(([key, configured]) => {
      const location = resolve(projectConfig.projectDir ?? '.', process.env[kitEnvKey(key)] || configured);
      return pathKey(location) === pathKey(root) || pathKey(join(location, '.git')) === pathKey(commonDir);
    });
    const kitId = matches[0]?.[0] ?? basename(root);
    const keys = new Set([kitEnvKey(id), kitEnvKey(kitId)]);
    if (matches.length > 1 || Object.keys(configuredRepos).some((key) => keys.has(kitEnvKey(key)) && key !== matches[0]?.[0])) {
      throw new Blocker('KIT_REPO_MISMATCH', 'Layer 2 has an ambiguous or conflicting mapping for ' + id, { outcome: 'fail' });
    }
    return { id, root, commonDir, baseRef: pinnedHead ? baseSha : baseRef, headSha, baseSha, kitId, pinnedHead };
  }));
  if (new Set(repos.map(({ commonDir }) => pathKey(commonDir))).size !== repos.length) {
    throw new Blocker('DUPLICATE_COMMON_DIR', 'Select only one checkout per Git common directory.', { outcome: 'fail' });
  }
  const env = new Map();
  for (const repo of repos) {
    for (const id of [repo.id, repo.kitId]) {
      const key = kitEnvKey(id);
      if (env.has(key) && env.get(key) !== repo.root) {
        throw new Blocker('KIT_REPO_MISMATCH', 'Repository IDs conflict in Kit environment variable ' + key, { outcome: 'fail' });
      }
      env.set(key, repo.root);
    }
  }
  if (new Set(repos.map(({ kitId }) => kitId)).size !== repos.length) {
    throw new Blocker('KIT_REPO_MISMATCH', 'Layer 2 must assign distinct IDs to these checkouts.', { outcome: 'fail' });
  }
  return repos;
}

export async function liveRevisions(repos) {
  return Promise.all(repos.map(async (repo) => {
    const [root, commonDir, headSha, baseSha] = await Promise.all([
      gitValue(repo.root, ['rev-parse', '--show-toplevel'], 'REPO_UNAVAILABLE'),
      gitValue(repo.root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 'REPO_UNAVAILABLE'),
      gitValue(repo.root, ['rev-parse', '--verify', 'HEAD'], 'HEAD_UNAVAILABLE'),
      gitValue(repo.root, refArgs(repo.baseRef), 'BASE_REF_UNAVAILABLE'),
    ]);
    if (pathKey(root) !== pathKey(repo.root) || pathKey(commonDir) !== pathKey(repo.commonDir) ||
        !commitSha(headSha) || !commitSha(baseSha)) {
      throw new Blocker('REPO_UNAVAILABLE', 'Checkout identity changed: ' + repo.root);
    }
    return { ...repo, headSha, baseSha };
  }));
}

export async function checkWorkspaceIgnore(workspaceDir) {
  const probe = await git(workspaceDir, ['rev-parse', '--is-inside-work-tree', '--is-inside-git-dir']);
  if (probe.exitCode === 128 && probe.stderr.includes('not a git repository')) return { skip: true };
  if (probe.exitCode !== 0) throw new Blocker('WORKSPACE_GIT_UNAVAILABLE', probe.stderr.trim() || 'Cannot inspect workspace.');
  const [workTree, gitDir] = probe.stdout.trim().split(/\r?\n/);
  if (gitDir === 'true') throw new Blocker('INSIDE_GIT_DIR', 'Choose a workspace outside the Git metadata directory.', { outcome: 'fail' });
  if (workTree !== 'true') return { skip: true };
  const [ignored, tracked] = await Promise.all([
    git(workspaceDir, ['check-ignore', '-q', '--no-index', '.ghostship/']),
    git(workspaceDir, ['ls-files', '-z', '--', '.ghostship/']),
  ]);
  if (![0, 1].includes(ignored.exitCode) || tracked.exitCode !== 0) {
    throw new Blocker('WORKSPACE_GIT_UNAVAILABLE', ignored.stderr.trim() || tracked.stderr.trim() || 'Cannot inspect run directory.');
  }
  if (ignored.exitCode === 0 && tracked.stdout.length === 0) return { skip: false };
  const [excludeFile, root] = await Promise.all([
    gitValue(workspaceDir, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], 'WORKSPACE_GIT_UNAVAILABLE'),
    gitValue(workspaceDir, ['rev-parse', '--show-toplevel'], 'WORKSPACE_GIT_UNAVAILABLE'),
  ]);
  const pattern = '/' + relative(root, workspaceDir).split(/[\\/]/).filter(Boolean)
    .map((segment) => segment.replace(/[\\!*?\[\] #]/g, '\\$&')).concat('.ghostship', '').join('/');
  throw new Blocker('RUN_DIR_NOT_IGNORED', 'The workspace run directory must be ignored and free of tracked files.', {
    outcome: 'fail', next: [
      ...(tracked.stdout ? ['Move tracked files out of the run directory or select a different workspace.'] : []),
      'Add ' + pattern + ' to ' + excludeFile,
    ],
  });
}

async function optionalConfig(file) {
  const bytes = await readFile(file).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  let value;
  try { value = bytes && decodeJson(bytes); } catch { /* Invalid JSON is handled below. */ }
  if (bytes && !record(value)) throw new Blocker('INVALID_LAYER2', 'Expected a JSON object in ' + file);
  return { value, pin: { file, sha256: bytes ? sha256(bytes) : null } };
}

export async function loadLayer2(dir, init) {
  if (dir == null) return { hasProject: false };
  const projectDir = resolve(dir);
  const invalid = () => new Blocker('INVALID_LAYER2', 'Expected a directory containing project.json or ghostship.json: ' +
    projectDir, { outcome: 'fail' });
  if (!dir.trim() || !init && !(await stat(projectDir).catch(() => null))?.isDirectory()) throw invalid();
  const [{ value: project, pin: projectPin }, { value: ghostship, pin: ghostshipPin }] = await Promise.all([
    optionalConfig(join(projectDir, 'project.json')), optionalConfig(join(projectDir, 'ghostship.json')),
  ]);
  if (!project && init?.hasProject) {
    throw new Blocker('LAYER2_MISSING', 'Restore the Layer 2 project.json used to start this run.', { outcome: 'fail' });
  }
  if ([['projectPin', projectPin], ['ghostshipPin', ghostshipPin]].some(([name, pin]) =>
    init?.[name] && init[name].sha256 !== pin.sha256)) {
    throw new Blocker('LAYER2_CHANGED', 'Restore the Layer 2 configuration pinned at start.', { outcome: 'fail' });
  }
  if (!project && !ghostship) throw invalid();
  if (project?.repos !== undefined && (!record(project.repos) || Object.entries(project.repos)
    .some(([id, path]) => !repoId.test(id) || typeof path !== 'string' || !path))) {
    throw new Blocker('INVALID_LAYER2', 'Layer 2 repos must map IDs to checkout paths.');
  }
  const reviewKit = ghostship?.engine?.reviewKit;
  if (reviewKit !== undefined && (typeof reviewKit !== 'string' || !reviewKit.trim())) {
    throw new Blocker('INVALID_LAYER2', 'engine.reviewKit must be a non-empty path.');
  }
  const { riskPaths = [], checks = [] } = ghostship ?? {};
  const validPatterns = (values) => Array.isArray(values) && values.every((value) => {
    try { return typeof value === 'string' && Boolean(new RegExp(value)); } catch { return false; }
  });
  if (![riskPaths, ...['moneyPaths', 'migrationPaths', 'packagingPaths', 'riskPaths']
    .map((key) => project?.[key] ?? [])].every(validPatterns) || !Array.isArray(checks) ||
    checks.some((check) => !record(check) || !repoId.test(check.id ?? '') || typeof check.id !== 'string' ||
      check.repo !== undefined && (typeof check.repo !== 'string' || !repoId.test(check.repo)) ||
      !Array.isArray(check.argv) || !check.argv.length || !check.argv.every((arg) => typeof arg === 'string' && !arg.includes('\0')) ||
      !check.argv[0].trim() || check.timeoutMs !== undefined &&
      (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 2_147_483_647)) ||
    new Set(checks.map(({ id }) => id)).size !== checks.length) throw invalid();
  return {
    ...project, projectDir, hasProject: project !== null, projectPin, ghostshipPin,
    ...(ghostship && { ghostship: reviewKit === undefined ? ghostship : {
      ...ghostship, engine: { ...ghostship.engine, reviewKit: resolve(projectDir, reviewKit) },
    } }),
  };
}

export async function assertPinnedKit(kit) {
  const path = pathKey(kit.absPath);
  if (kit.path !== path) throw new Blocker('KIT_PATH_CHANGED', 'Pinned Kit checkout path changed.');
  const [cli, sha, status, root] = await Promise.all([
    stat(join(kit.absPath, 'cli.mjs')).catch(() => null),
    git(kit.absPath, ['rev-parse', '--verify', 'HEAD']),
    git(kit.absPath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']),
    git(kit.absPath, ['rev-parse', '--show-toplevel']),
  ]);
  if (!cli?.isFile() || sha.exitCode !== 0 || !commitSha(sha.stdout.trim()) ||
      root.exitCode !== 0 || pathKey(root.stdout.trim()) !== path || status.exitCode !== 0) {
    throw new Blocker('KIT_UNAVAILABLE', 'Expected a committed Kit checkout with cli.mjs at ' + kit.absPath);
  }
  if (status.stdout.trim()) throw new Blocker('KIT_DIRTY', 'Kit checkout has uncommitted changes.', { outcome: 'fail' });
  if (kit.sha && kit.sha !== sha.stdout.trim()) {
    throw new Blocker('KIT_SHA_CHANGED', 'Kit HEAD differs from the pinned commit.', { outcome: 'fail' });
  }
  return sha.stdout.trim();
}

export async function resolveAndPinKit({ kitFlag, projectConfig = {}, projectDir, optional = false }) {
  const configured = projectConfig.ghostship?.engine?.reviewKit;
  const chosen = kitFlag || process.env.GHOSTSHIP_REVIEW_KIT || (configured && resolve(projectDir ?? '.', configured));
  if (!chosen && optional && kitFlag === undefined) return null;
  if (!chosen) throw new Blocker('KIT_REQUIRED', 'Supply --kit, GHOSTSHIP_REVIEW_KIT, or engine.reviewKit.');
  const absPath = resolve(chosen);
  const pin = { path: pathKey(absPath), absPath };
  const sha = await assertPinnedKit(pin);
  const help = await runNode(join(absPath, 'cli.mjs'), ['--help'], {
    cwd: absPath, env: { ...gitEnv, AI_REVIEW_KIT_AUTO_UPDATE: '0' },
  });
  const version = /^AI Review Kit v(\d+\.\d+\.\d+)(?:\r?$)/m.exec(help.stdout)?.[1];
  const [major, minor, patch] = version?.split('.').map(Number) ?? [];
  if (help.exitCode !== 0 || !version || major < 2 || (major === 2 && (minor < 6 || (minor === 6 && patch < 4)))) {
    throw new Blocker('KIT_VERSION', 'Expected AI Review Kit v2.6.4 or newer.');
  }
  await assertPinnedKit({ ...pin, sha });
  return { ...pin, sha, version };
}
