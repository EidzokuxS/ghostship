import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertDashSafe, dashSafe, git, pathKey, readJson, runNode, sha256, writeAtomic, writeExclusive } from '../lib/platform.mjs';
import { fixture, repoFixture, write } from './helpers.mjs';

test('Git receives read-only and noninteractive environment settings', async (t) => {
  const dir = fixture(t);
  const repo = repoFixture(join(dir, 'repo with spaces')).dir;
  const trace = join(dir, 'trace.jsonl');
  const result = await git(repo, ['status', '--porcelain'], { env: {
    GIT_OPTIONAL_LOCKS: '1', GIT_TRACE2_EVENT: trace, GIT_TRACE2_ENV_VARS: 'GIT_OPTIONAL_LOCKS,GIT_TERMINAL_PROMPT,GCM_INTERACTIVE',
  } });
  assert.equal(result.exitCode, 0);
  const settings = Object.fromEntries(readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(({ event }) => event === 'def_param').map(({ param, value }) => [param, value]));
  assert.deepEqual(settings, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' });
  assert.throws(() => git(repo, ['commit', '--allow-empty']), /read-only/);
});

test('Node uses its current executable, preserves options and separates streams', async (t) => {
  const dir = fixture(t);
  const script = write(join(dir, 'script.mjs'), 'console.log(JSON.stringify([process.execPath, process.env.NODE_OPTIONS]));\nconsole.error("stderr");\nprocess.exitCode = 4;\n');
  const result = await runNode(script, []);
  assert.deepEqual(JSON.parse(result.stdout), [process.execPath, process.env.NODE_OPTIONS ?? null]);
  assert.equal(result.stderr.trim(), 'stderr');
  assert.equal(result.exitCode, 4);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  const slow = write(join(dir, 'slow.mjs'), 'setTimeout(() => {}, 4000);\n');
  assert.equal((await runNode(slow, [], { timeout: 100 })).timedOut, true);
});

test('BOM JSON, path identity, and dash safety', async (t) => {
  const dir = fixture(t);
  const file = write(join(dir, 'sample.json'), '\uFEFF{"ok":true}');
  assert.deepEqual(await readJson(file), { ok: true });
  assert.equal(pathKey(dir + '/'), pathKey(join(dir, '.')));
  assert.doesNotMatch(pathKey(dir), /\\|\/$/);
  if (process.platform === 'win32') assert.equal(pathKey(dir), pathKey(dir.toUpperCase()));
  assert.equal(dashSafe('a-b'), true);
  for (const dash of ['\u2013', '\u2014']) {
    assert.equal(dashSafe(dash), false);
    assert.throws(() => assertDashSafe(dash), /disallowed/);
  }
});

test('Atomic replacement normalizes LF, cleans up and exclusive writes preserve existing content', async (t) => {
  const dir = fixture(t);
  const file = join(dir, 'data.txt');
  await writeExclusive(file, 'first');
  await assert.rejects(writeExclusive(file, 'second'), { code: 'EEXIST' });
  assert.equal(readFileSync(file, 'utf8'), 'first');
  await writeAtomic(file, 'one\r\ntwo\r');
  assert.equal(readFileSync(file, 'utf8'), 'one\ntwo\n');
  assert.equal(sha256(readFileSync(file)), sha256('one\ntwo\n'));
  await assert.rejects(writeAtomic(file, '\u2014'), /disallowed/);
  await assert.rejects(writeAtomic(dir, 'cannot replace a directory'));
  assert.deepEqual(readdirSync(dir).sort(), ['data.txt', 'gitconfig']);
});
