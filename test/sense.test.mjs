import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPixelMeter, diffSnapshots } from '../lib/sense.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const call = (...args) => promisify(execFile)(process.execPath, [cli, ...args]);
const grayscale = (...values) => Uint8Array.from(values.flatMap((luma) => [luma, luma, luma, 255]));

test('pixel meter finds repeated alternation through flat samples and localizes it', () => {
  const meter = createPixelMeter({ width: 3, height: 1 });
  for (const frame of [
    grayscale(0, 0, 0), grayscale(200, 30, 200), grayscale(200, 60, 200),
    grayscale(0, 90, 0), grayscale(201, 120, 0),
  ]) meter.add(frame);
  const result = meter.result();
  assert.deepEqual(result.meanBrightness, [0, 143.333, 153.333, 30, 107]);
  assert.deepEqual(result.changedPixelPct, [100, 33.333, 100, 66.667]);
  assert.deepEqual(result.meanAbsDeltaPct, [56.209, 3.922, 56.209, 30.196]);
  assert.equal(result.strobePixels, 1);
  assert.equal(result.strobeRatio, 1 / 3);
  assert.deepEqual(result.strobeBounds, [0, 0, 0, 0]);
});

test('a brief transition and low-amplitude oscillations do not accumulate strobe reversals', () => {
  const meter = createPixelMeter({ width: 2, height: 1 });
  for (const frame of [grayscale(0, 112), grayscale(255, 88), grayscale(0, 112), grayscale(0, 88)]) meter.add(frame);
  assert.equal(meter.result().strobeRatio, 0);
  assert.equal(meter.result().strobeBounds, null);
});

test('a brief reversal sequence does not register as sustained alternation in a longer strip', () => {
  const meter = createPixelMeter({ width: 2, height: 1 });
  for (let i = 0; i < 24; i++) meter.add(grayscale(i % 2 * 255, (i >= 3 || i === 1) ? 255 : 0));
  assert.equal(meter.result().minReversals, 8);
  assert.equal(meter.result().strobeRatio, 0.5);
});

test('diff snapshots preserves null and handles arrays, ignored subtrees, and special keys', () => {
  const before = JSON.parse('{"mode":"ready","items":[{"x":0},null],"meta":{"clock":1},"a.b":true,"__proto__":1}');
  const after = JSON.parse('{"mode":"open","items":[{"x":4}],"meta":{"clock":2},"a.b":false,"new":null}');
  assert.deepEqual(diffSnapshots(before, after, { ignore: ['meta'] }), [
    { path: 'mode', kind: 'changed', before: 'ready', after: 'open' },
    { path: 'items[0].x', kind: 'changed', before: 0, after: 4 },
    { path: 'items[1]', kind: 'removed', before: null },
    { path: '["a.b"]', kind: 'changed', before: true, after: false },
    { path: '__proto__', kind: 'removed', before: 1 },
    { path: 'new', kind: 'added', after: null },
  ]);
  assert.deepEqual(diffSnapshots({}, []), [{ path: '$', kind: 'changed', before: {}, after: [] }]);
  assert.deepEqual(diffSnapshots({ view: { x: 1 } }, { view: { x: 2 } }, { ignore: ['view.x'] }), []);
  assert.deepEqual(diffSnapshots({}, { meta: { clock: 1, empty: [] } }, { ignore: ['meta.clock'] }), [
    { path: 'meta.empty', kind: 'added', after: [] },
  ]);
});

test('CLI reports text and JSON diffs without a browser', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-diff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const before = join(dir, 'before file.json'), after = join(dir, 'after file.json');
  await Promise.all([writeFile(before, '{"clock":0,"state":"ready"}'), writeFile(after, '{"clock":1,"state":"open"}')]);
  const args = ['sense', 'diff', before, after, '--ignore', 'clock'];
  assert.equal((await call(...args)).stdout, 'changed state  "ready" -> "open"\n');
  assert.deepEqual(JSON.parse((await call(...args, '--json')).stdout), [
    { path: 'state', kind: 'changed', before: 'ready', after: 'open' },
  ]);
});

test('CLI help lists the three instruments and accepts help after a command', async () => {
  const root = await call('--help');
  assert.match(root.stdout, /sense strip --url/);
  assert.match(root.stdout, /sense sweep --url/);
  assert.match(root.stdout, /sense diff <before\.json>/);
  assert.equal((await call('sense', 'strip', '--help')).stdout, root.stdout);
  await assert.rejects(call('sense', 'strip', '--url', 'http://localhost'), /requires --url and --out/);
});
