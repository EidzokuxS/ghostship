import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNode, sha256 } from '../lib/platform.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));

export function write(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content) + '\n');
  return file;
}

export function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ghostship-'));
  const config = write(join(dir, 'gitconfig'), '');
  const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function gitTest(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function repoFixture(dir, { unborn = false } = {}) {
  mkdirSync(dir, { recursive: true });
  gitTest(dir, 'init', '--initial-branch=main');
  gitTest(dir, 'config', 'user.name', 'Ghostship fixture');
  gitTest(dir, 'config', 'user.email', 'fixture@example.invalid');
  gitTest(dir, 'config', 'core.autocrlf', 'false');
  if (unborn) return { dir, spec: 'app=' + dir + '@baseline' };
  write(join(dir, 'value.mjs'), 'export const value = 1;\n');
  const base = commit(dir, 'Initial value');
  gitTest(dir, 'branch', 'baseline', base);
  write(join(dir, 'value.mjs'), 'export const value = 2;\n');
  const head = commit(dir, 'Update value');
  return { dir, base, head, spec: 'app=' + dir + '@baseline' };
}

export function commit(dir, message) {
  gitTest(dir, 'add', '.');
  gitTest(dir, 'commit', '-m', message);
  return gitTest(dir, 'rev-parse', 'HEAD');
}

export async function cli(args, expected = 0, cwd = root, { timeout = 60_000 } = {}) {
  const result = await runNode(join(root, 'cli.mjs'), [...args, '--json'], { cwd, timeout });
  assert.equal(result.exitCode, expected, JSON.stringify(result));
  assert.equal(result.stdout.trim().split('\n').length, 1, JSON.stringify(result));
  assert.doesNotMatch(result.stdout, /[\u2013\u2014]/);
  return JSON.parse(result.stdout);
}

export const kitDirectory = () => resolve(process.env.GHOSTSHIP_REVIEW_KIT || 'R:/NeuroHub/LocalTools/ai-review-kit');

export const briefSpec = (overrides = {}) => ({
  schema: 1, taskKind: 'feature', outcome: 'Return the revised value.',
  acceptance: [{ id: 'value', given: 'a consumer', when: 'it reads the value', then: 'it sees the revision' }],
  writeSet: [{ path: 'value.mjs', action: 'modify', kind: 'production' }], budget: { prodLinesHard: 20 },
  ...overrides,
});
export const buildCli = (run, exit = 0) => cli(['build-gate', '--run', run], exit);
export const contractSpec = (anchor = { path: 'value.mjs', symbol: 'value' }) => ({
  schema: 1, generalization: { mode: 'none', authorityAnchor: anchor },
  invariants: [{ id: 'value', statement: 'The reader gets one value.', anchor, negativeWitness: 'A second value is returned.' }],
  failures: [{ failure: 'Missing value', detect: 'Read fails', recover: 'Restore the last value' }],
  rollout: { compatibleDeploys: 1, order: ['Publish the change'] },
});
export const criticSpec = (file, overrides = {}) => ({
  schema: 1, contractSha256: sha256(readFileSync(file)), critic: { vendor: 'example', model: 'reviewer' },
  verdict: 'PASS', blockers: [], ...overrides,
});
export const contractCli = (run, file, critic, exit = 0, cwd) =>
  cli(['contract', '--run', run, '--file', file, ...(critic ? ['--critic', critic] : [])], exit, cwd);
export async function frontHalf(run, overrides) {
  const file = write(join(run, 'fixture-brief.json'), briefSpec(overrides));
  await cli(['brief', '--run', run, '--file', file]);
  return buildCli(run);
}
