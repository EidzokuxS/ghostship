import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createPixelMeter, diffMetrics, diffSnapshots, installExperienceProbe } from '../lib/sense.mjs';
import { browserAvailable, decodeSheets, html, jsonAt, scratch, serve } from './browser-fixture.mjs';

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

test('CLI help lists all six instruments and accepts help after a command', async () => {
  const root = await call('--help');
  assert.match(root.stdout, /sense strip --url/);
  assert.match(root.stdout, /sense sweep --url/);
  assert.match(root.stdout, /sense diff <before\.json>/);
  assert.match(root.stdout, /sense fuzz --url/);
  assert.match(root.stdout, /sense statechart <spec>/);
  assert.match(root.stdout, /sense slop \[path\]/);
  assert.equal((await call('sense', 'strip', '--help')).stdout, root.stdout);
  await assert.rejects(call('sense', 'strip', '--url', 'http://localhost'), /requires --url and --out/);
});

test('experience probe distinguishes unsupported, zero tasks, observed tasks and queued tasks', () => {
  const reads = [];
  function probe(observer) {
    const window = {};
    runInNewContext('(' + installExperienceProbe.toString() + ')()', { window, PerformanceObserver: observer,
      location: { href: 'http://localhost/' },
      performance: { getEntriesByType: () => [], getEntriesByName: () => [] } });
    return () => JSON.parse(JSON.stringify(window.__ghostshipExperience()));
  }
  class Observer {
    static supportedEntryTypes = ['longtask'];
    constructor(callback) { this.callback = callback; this.records = []; reads.push(this); }
    observe(options) { this.options = JSON.parse(JSON.stringify(options)); }
    takeRecords() { return this.records.splice(0); }
  }
  class WithoutLongtasks extends Observer { static supportedEntryTypes = ['paint']; }
  for (const runtime of [undefined, WithoutLongtasks]) assert.equal(probe(runtime)().longTasks, null);
  const read = probe(Observer), [observer] = reads;
  assert.deepEqual(observer.options, { type: 'longtask', buffered: true });
  assert.deepEqual(read().longTasks, { count: 0, maxMs: 0, totalMs: 0 });
  observer.callback({ getEntries: () => [{ duration: 52.3 }] });
  observer.records.push({ duration: 70 });
  const metrics = read();
  assert.deepEqual(metrics.longTasks, { count: 2, maxMs: 70, totalMs: 122.3 });
  assert.deepEqual(read().longTasks, metrics.longTasks);
  assert.deepEqual(metrics.startup, { domContentLoadedMs: null, loadMs: null, firstPaintMs: null, firstContentfulPaintMs: null });
  assert.deepEqual(metrics.memory, { usedJsHeapMb: null });
});

test('numeric diffs align key, gap and press and keep null and zero arithmetic explicit', () => {
  const a = (key, gapMs, first, second, dwell) => ({ key, gapMs,
    roundTrip: { first: { inputLatencyMs: first }, second: { inputLatencyMs: second } },
    afterFirstDwell: { before: { inputLatencyMs: dwell } } });
  const before = { metrics: { startup: { loadMs: 0 }, longTasks: { count: NaN } },
    trials: [a('Escape', 10, 4, Infinity, 4), a('Tab', 10, 10, 10, null), a('Escape', 20, 40, 4, 8)] };
  const after = { metrics: { startup: { loadMs: 10 }, longTasks: { count: 3 } },
    trials: [a('Escape', 20, 20, 6, 8), a('Escape', 10, 2, 1, 0), a('Tab', 10, 30, null, 0)] };
  const results = diffMetrics(before, after);
  const get = (metric) => results.find((result) => result.metric === metric);
  assert.deepEqual(get('metrics.startup.loadMs'),
    { metric: 'metrics.startup.loadMs', before: 0, after: 10, delta: 10, deltaPct: null });
  assert.deepEqual(get('metrics.longTasks.count'),
    { metric: 'metrics.longTasks.count', before: null, after: 3, delta: null, deltaPct: null });
  assert.equal(get('trials["Escape"][10].first.inputLatencyMs').deltaPct, -50);
  assert.equal(get('trials["Escape"][10].second.inputLatencyMs').before, null);
  assert.equal(get('trials["Escape"][10].afterFirstDwell.inputLatencyMs').deltaPct, -100);
  assert.equal(get('trials["Escape"][20].second.inputLatencyMs').deltaPct, 50);
  assert.equal(get('trials["Tab"][10].first.inputLatencyMs').deltaPct, 200);
  assert.ok(diffMetrics(before, after, { ignore: ['trials'] }).every(({ metric }) => metric.startsWith('metrics.')));
});

test('metric CLI compares repeated trials and respects the source JSON paths on either side', async (t) => {
  const out = await scratch(t), left = join(out, 'left.json'), right = join(out, 'right.json');
  const trial = (key, first) => ({ key, gapMs: 50, roundTrip: { first: { inputLatencyMs: first } } });
  const capture = (trials) => JSON.stringify({ trials, metrics: { startup: { loadMs: 5 } } });
  await writeFile(left, capture([trial('Escape', 1), trial('Tab', 2), trial('Escape', 3)]));
  await writeFile(right, capture([trial('Escape', 1), trial('Escape', 8), trial('Tab', 2)]));
  const run = async (...flags) => JSON.parse((await call('sense', 'diff', left, right, '--metrics', '--json', ...flags)).stdout);
  const first = 'trials["Escape"][50].first.inputLatencyMs';
  const repeat = 'trials["Escape"][50][2].first.inputLatencyMs';
  const all = await run();
  assert.equal(all.find(({ metric }) => metric === first).delta, 0);
  assert.equal(all.find(({ metric }) => metric === repeat).delta, 5);
  const ignored = await run('--ignore', 'trials[1].roundTrip.first,metrics.startup');
  assert.ok(!ignored.some(({ metric }) =>
    metric === repeat || metric === 'trials["Tab"][50].first.inputLatencyMs' || metric.startsWith('metrics.startup')));
  assert.ok(ignored.some(({ metric }) => metric === first));
  assert.ok(ignored.some(({ metric }) => metric === 'trials["Escape"][50][2].second.inputLatencyMs'));
});

test('live strip captures early long tasks, navigation, paint and heap metrics through the CLI', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (_, response) => html(response, '<link rel="icon" href="data:,">' +
    '<h1>Entry surface</h1><script>const until = performance.now() + 85;' +
    'while (performance.now() < until) {}</script>'));
  await call('sense', 'strip', '--url', url, '--out', out, '--frames', '2', '--fps-ms', '80', '--wait-ms', '60',
    '--viewport', '320x180');
  const { metrics, ...previousShape } = await jsonAt(out, 'sense.json');
  assert.equal(metrics.documentUrl, url + '/');
  for (const [metric, value] of Object.entries(metrics.startup)) assert.ok(Number.isFinite(value) && value >= 0, metric);
  assert.ok(metrics.startup.loadMs >= metrics.startup.domContentLoadedMs);
  assert.ok(metrics.longTasks.count >= 1);
  assert.ok(metrics.longTasks.maxMs >= 50);
  assert.ok(metrics.longTasks.totalMs >= metrics.longTasks.maxMs);
  assert.ok(metrics.memory.usedJsHeapMb > 0);
  assert.deepEqual(Object.keys(previousShape), ['url', 'viewport', 'fps', 'frameTimesMs', 'meanBrightness',
    'changedPixelPct', 'meanAbsDeltaPct', 'minLumaStep', 'minReversals', 'strobePixels', 'strobeRatio',
    'strobeBounds', 'errors', 'audio']);
  assert.deepEqual(previousShape.errors, []);
});

test('live sweep measures each trusted press and its reordered trials diff by key and gap', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (_, response) => html(response,
    '<label>First <input autofocus></label><label>Second <input></label><label>Third <input></label>' +
    '<script>window.addEventListener("keydown", (event) => {' +
    'if (event.key === "Escape") event.stopPropagation(); }, true);</script>'));
  await call('sense', 'sweep', '--url', url, '--out', out, '--keys', 'Escape,Tab', '--gaps', '50,70', '--dwell', '15',
    '--snapshot-expr', '(async () => { await new Promise(requestAnimationFrame); return document.activeElement?.outerHTML })()');
  const result = await jsonAt(out, 'sweep.json');
  for (const trial of result.trials) {
    for (const press of [trial.roundTrip.first, trial.roundTrip.second, trial.afterFirstDwell.before]) {
      assert.equal(typeof press.inputLatencyMs, 'number', JSON.stringify({ key: trial.key, gapMs: trial.gapMs, press }));
      assert.ok(press.inputLatencyMs >= 0);
    }
    assert.ok(trial.roundTrip.input.some(({ event, trusted }) => event === 'keydown' && trusted));
    assert.ok(!Object.hasOwn(trial.roundTrip.afterSecondDwell.after, 'inputLatencyMs'));
  }
  const reordered = join(out, 'reordered.json');
  result.trials.reverse();
  await writeFile(reordered, JSON.stringify(result));
  const diff = JSON.parse((await call('sense', 'diff', join(out, 'sweep.json'), reordered, '--metrics', '--json')).stdout);
  assert.equal(diff.length, 12);
  assert.ok(diff.every(({ before, after, delta }) => before === after && delta === 0));
});

test('live sweep dispatches the press when its focused iframe detaches during the clock read', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (request, response) => {
    if (request.url === '/frame') {
      html(response, '<input><script>window.__ghostshipReadInput = () => {' +
        'parent.document.querySelector("iframe").remove(); return new Promise(() => {}); };</script>');
    } else {
      html(response, '<iframe id="field" src="/frame" onload="this.contentDocument.querySelector(\'input\').focus()"></iframe>' +
        '<script>window.addEventListener("keydown", () => { document.body.dataset.pressed = "yes" }, true);</script>');
    }
  });
  await call('sense', 'sweep', '--url', url, '--out', out, '--keys', 'Escape', '--gap', '65', '--dwell', '0',
    '--snapshot-expr', '({ active: document.activeElement.id, pressed: document.body.dataset.pressed })');
  const { trials: [trial] } = await jsonAt(out, 'sweep.json');
  assert.equal(trial.roundTrip.before.state.active, 'field');
  assert.deepEqual(trial.roundTrip.first.state, { active: '', pressed: 'yes' });
  assert.equal(trial.roundTrip.first.inputLatencyMs, null);
  assert.equal(trial.afterFirstDwell.before.inputLatencyMs, null);
  assert.ok(trial.roundTrip.input.some(({ event, trusted }) => event === 'keydown' && trusted));
});

test('live strip keeps captured frames when a navigation destroys the metrics context', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (request, response) => html(response, request.url === '/after'
    ? '<h1>Destination</h1>'
    : '<h1>Recorded frame</h1><script>window.__ghostshipExperience = () => {' +
      'location.replace("/after"); return new Promise(() => {}); };</script>'));
  await call('sense', 'strip', '--url', url, '--out', out, '--frames', '2', '--fps-ms', '0', '--wait-ms', '0',
    '--viewport', '320x180');
  const result = await jsonAt(out, 'sense.json');
  assert.equal(result.frameTimesMs.length, 2);
  assert.equal(result.metrics.documentUrl, null);
  assert.ok(Object.values(result.metrics.startup).every((value) => value === null));
  assert.ok(result.errors.some(({ type, message }) => type === 'metrics' && /context.*destroyed/i.test(message)));
  assert.deepEqual(await decodeSheets([out]), [[640, 204]]);
});

test('live sweep leaves latency null when a press navigates or never reaches an animation frame', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (request, response) => {
    const script = request.url === '/navigate'
      ? 'addEventListener("keydown", () => { location.href = "/destination" })'
      : 'window.requestAnimationFrame = () => 1;';
    html(response, '<h1>Input surface</h1><script>' + script + '</script>');
  });
  for (const [route, destination] of [['navigate', 'destination'], ['no-frame', 'no-frame']]) {
    const dir = join(out, route);
    await call('sense', 'sweep', '--url', url + '/' + route, '--out', dir, '--keys', 'Enter', '--gap', '65', '--dwell', '0');
    const { trials: [trial] } = await jsonAt(dir, 'sweep.json');
    assert.equal(trial.roundTrip.first.state.url, url + '/' + destination);
    assert.equal(trial.roundTrip.first.inputLatencyMs, null);
    assert.equal(trial.roundTrip.second.inputLatencyMs, null);
    assert.equal(trial.afterFirstDwell.before.inputLatencyMs, null);
  }
});
