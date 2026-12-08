import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureDir, writeAtomic, writeJson } from './platform.mjs';
import { installVirtualPointerLock, loadScript, openPage, renderSheet, rounded, withBrowser } from './browser.mjs';

export function diffSnapshots(before, after, { ignore = [] } = {}) {
  const ignored = new Set(ignore);
  const changes = [];
  function visit(a, b, path) {
    if (ignored.has(path || '$') || a === b) return;
    const shape = a === undefined ? b : a;
    const container = shape && typeof shape === 'object';
    const comparable = b === undefined || a === undefined
      || (b && typeof b === 'object' && Array.isArray(a) === Array.isArray(b));
    if (container && comparable) {
      const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
      for (const key of keys) {
        const next = Array.isArray(shape) ? path + '[' + key + ']'
          : /^[a-zA-Z_$][\w$]*$/.test(key) && key !== '$' ? (path ? path + '.' : '') + key
            : path + '[' + JSON.stringify(key) + ']';
        visit(a && Object.hasOwn(a, key) ? a[key] : undefined, b && Object.hasOwn(b, key) ? b[key] : undefined, next);
      }
      if (keys.size || (a !== undefined && b !== undefined)) return;
    }
    if (a === undefined) changes.push({ path: path || '$', kind: 'added', after: b });
    else if (b === undefined) changes.push({ path: path || '$', kind: 'removed', before: a });
    else changes.push({ path: path || '$', kind: 'changed', before: a, after: b });
  }
  visit(before, after, '');
  return changes;
}

const stripMetrics = [
  'startup.domContentLoadedMs', 'startup.loadMs', 'startup.firstPaintMs', 'startup.firstContentfulPaintMs',
  'longTasks.count', 'longTasks.maxMs', 'longTasks.totalMs', 'memory.usedJsHeapMb',
];
const existingStripMetrics = [
  'fps.samples', 'fps.median', 'fps.p95Ms', 'fps.min', 'strobePixels', 'strobeRatio', 'audio.distinctRecipes',
];
const pressMetrics = {
  first: 'roundTrip.first.inputLatencyMs',
  second: 'roundTrip.second.inputLatencyMs',
  afterFirstDwell: 'afterFirstDwell.before.inputLatencyMs',
};

function metricValues(snapshot) {
  const values = new Map(), occurrences = new Map();
  if (!snapshot || typeof snapshot !== 'object') return values;
  const readPath = (root, path) => path.split('.').reduce((parent, key) => parent?.[key], root);
  for (const path of stripMetrics) {
    if (snapshot.metrics) values.set('metrics.' + path, { value: readPath(snapshot.metrics, path) });
  }
  for (const path of existingStripMetrics) {
    if (Object.hasOwn(snapshot, path.split('.')[0])) values.set(path, { value: readPath(snapshot, path) });
  }
  const trials = Array.isArray(snapshot.trials) ? snapshot.trials : [];
  for (const [index, trial] of trials.entries()) {
    const base = 'trials[' + JSON.stringify(trial.key) + '][' + trial.gapMs + ']';
    const occurrence = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, occurrence);
    for (const [press, path] of Object.entries(pressMetrics)) {
      const suffix = '.' + press + '.inputLatencyMs';
      const metric = base + (occurrence > 1 ? '[' + occurrence + ']' : '') + suffix;
      values.set(metric, { value: readPath(trial, path), source: 'trials[' + index + '].' + path,
        group: base + suffix });
    }
  }
  return values;
}

export function diffMetrics(before, after, { ignore = [] } = {}) {
  const left = metricValues(before), right = metricValues(after);
  const finite = (value) => Number.isFinite(value) ? value : null;
  const ignored = (value) => value && ignore.some((path) =>
    path === '$' || value === path || value.startsWith(path + '.') || value.startsWith(path + '['));
  const metrics = [...new Set([...left.keys(), ...right.keys()])].filter((metric) => ![
    metric, left.get(metric)?.source, right.get(metric)?.source, (left.get(metric) ?? right.get(metric)).group,
  ].some(ignored));
  return metrics.map((metric) => {
    const before = finite(left.get(metric)?.value), after = finite(right.get(metric)?.value);
    const delta = before === null || after === null ? null : finite(after - before);
    const deltaPct = delta === null || before === 0 ? null : finite((delta / before) * 100);
    return { metric, before, after, delta, deltaPct };
  });
}

// Self-contained so the same meter runs on decoded browser pixels and in Node tests.
export function createPixelMeter({ width, height }) {
  const count = width * height;
  const previous = new Uint8ClampedArray(count * 4);
  const direction = new Int8Array(count);
  const reversals = new Uint32Array(count);
  const meanBrightness = [], changedPixelPct = [], meanAbsDeltaPct = [];
  const minLumaStep = 24;
  const round = (n) => Number(n.toFixed(3));
  const luma = (rgba, i) => (77 * rgba[i] + 150 * rgba[i + 1] + 29 * rgba[i + 2]) >> 8;

  function add(rgba) {
    const hasPrevious = meanBrightness.length > 0;
    let brightness = 0, changed = 0, deltaSum = 0;
    for (let p = 0, i = 0; p < count; p++, i += 4) {
      const value = luma(rgba, i);
      brightness += value;
      if (!hasPrevious) continue;
      const delta = value - luma(previous, i);
      deltaSum += Math.abs(delta);
      if (rgba[i] !== previous[i] || rgba[i + 1] !== previous[i + 1]
        || rgba[i + 2] !== previous[i + 2] || rgba[i + 3] !== previous[i + 3]) changed++;
      if (Math.abs(delta) <= minLumaStep) continue;
      const sign = Math.sign(delta);
      if (direction[p] === -sign) reversals[p]++;
      direction[p] = sign;
    }
    meanBrightness.push(round(brightness / count));
    if (hasPrevious) {
      changedPixelPct.push(round(100 * changed / count));
      meanAbsDeltaPct.push(round(100 * deltaSum / (255 * count)));
    }
    previous.set(rgba);
  }

  function result() {
    const minReversals = Math.max(2, Math.ceil((meanBrightness.length - 2) / 3));
    let strobePixels = 0, left = width, top = height, right = 0, bottom = 0;
    for (let p = 0; p < count; p++) {
      if (reversals[p] < minReversals) continue;
      strobePixels++;
      const x = p % width, y = Math.floor(p / width);
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
    return { meanBrightness, changedPixelPct, meanAbsDeltaPct, minLumaStep, minReversals,
      strobePixels, strobeRatio: strobePixels / count, strobeBounds: strobePixels ? [left, top, right, bottom] : null };
  }

  return { add, result };
}

function installAudioProbe() {
  const starts = [], errors = [], links = new WeakMap(), schedules = new WeakMap();
  window.__ghostshipAudio = { starts, errors };

  function observe(proto, method, record) {
    const native = proto[method];
    if (!native) return;
    proto[method] = function (...args) {
      const result = native.apply(this, args);
      try { record(this, args); } catch (error) { errors.push({ method, message: error.message }); }
      return result;
    };
  }

  observe(AudioNode.prototype, 'connect', (from, [to, output = 0, input = 0]) => {
    const edges = links.get(from) ?? [];
    if (!edges.some((edge) => edge.to === to && edge.output === output && edge.input === input)) {
      edges.push({ to, output, input });
    }
    links.set(from, edges);
  });
  observe(AudioNode.prototype, 'disconnect', (from, [target, output, input]) => {
    links.set(from, (links.get(from) ?? []).filter((edge) => {
      if (typeof target === 'number') return edge.output !== target;
      return (target !== undefined && edge.to !== target)
        || (output !== undefined && edge.output !== output) || (input !== undefined && edge.input !== input);
    }));
  });
  for (const method of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime',
    'setTargetAtTime', 'cancelScheduledValues', 'cancelAndHoldAtTime']) {
    observe(AudioParam.prototype, method, (param, args) => {
      const events = schedules.get(param) ?? [];
      events.push({ method, at: args[method.startsWith('cancel') ? 0 : 1], value: args[0], timeConstant: args[2] });
      schedules.set(param, events);
    });
  }

  const round = (n) => Number(n.toFixed(4));
  function describe(node, startAt) {
    const param = (name) => {
      const parameter = node[name];
      return { value: round(parameter.value), schedule: (schedules.get(parameter) ?? [])
        .map(({ method, at, value, timeConstant }) => ({
          method, offset: round(at - startAt), ...(method.startsWith('cancel') ? {} : { value, timeConstant }),
        })) };
    };
    if (node instanceof OscillatorNode) {
      return { node: 'oscillator', type: node.type, frequency: param('frequency'), detune: param('detune') };
    }
    if (node instanceof BiquadFilterNode) {
      return { node: 'biquad', type: node.type, frequency: param('frequency'), Q: param('Q'),
        gain: param('gain'), detune: param('detune') };
    }
    if (node instanceof GainNode) return { node: 'gain', gain: param('gain') };
    if (node instanceof AudioBufferSourceNode) {
      const { buffer } = node;
      return { node: 'buffer', buffer: buffer && { channels: buffer.numberOfChannels,
        samples: buffer.length, sampleRate: buffer.sampleRate,
        sampleRms: Array.from({ length: buffer.numberOfChannels }, (_, channel) => {
          const data = buffer.getChannelData(channel), n = Math.min(256, data.length);
          let sum = 0;
          for (let i = 0; i < n; i++) sum += data[Math.floor(i * data.length / n)] ** 2;
          return round(Math.sqrt(sum / n));
        }) }, playbackRate: param('playbackRate'), detune: param('detune'), loop: node.loop };
    }
    return { node: node.constructor.name };
  }

  function recordStart(source, [when = 0, offset, duration]) {
    const startAt = Math.max(when, source.context.currentTime);
    const visited = new Map(), nodes = [], connections = [];
    function walk(node) {
      if (visited.has(node)) return visited.get(node);
      const index = nodes.length;
      visited.set(node, index);
      nodes.push(describe(node, startAt));
      for (const { to, output, input } of links.get(node) ?? []) {
        connections.push({ from: index, to: walk(to), output, input });
      }
      return index;
    }
    walk(source);
    starts.push({ atMs: performance.now(), contextState: source.context.state,
      recipe: { nodes, connections, offset, duration } });
  }
  observe(AudioScheduledSourceNode.prototype, 'start', recordStart);
  if (Object.hasOwn(AudioBufferSourceNode.prototype, 'start')) observe(AudioBufferSourceNode.prototype, 'start', recordStart);
}

function installInputProbe() {
  const record = (event, details) => {
    window.__ghostshipRecordInput({ atMs: performance.timeOrigin + performance.now(), url: location.href,
      event, ...details }).catch(() => {});
  };
  let latest;
  window.__ghostshipReadInput = () => ({ atMs: performance.timeOrigin + performance.now(), latest });
  window.addEventListener('keydown', (event) => {
    const start = performance.now();
    if (event.isTrusted) {
      const sample = { atMs: performance.timeOrigin + start, latency: null };
      latest = sample;
      requestAnimationFrame(() => { sample.latency = performance.now() - start; });
    }
    record('keydown', {
      key: event.key, code: event.code, trusted: event.isTrusted, active: navigator.userActivation.isActive,
    });
  }, true);
  document.addEventListener('pointerlockchange', () => record('pointerlockchange', { locked: !!document.pointerLockElement }));
  document.addEventListener('pointerlockerror', () => record('pointerlockerror'));
  const exit = Document.prototype.exitPointerLock;
  if (exit) Document.prototype.exitPointerLock = function (...args) {
    record('exitPointerLock');
    return exit.apply(this, args);
  };
  const request = Element.prototype.requestPointerLock;
  if (!request) return;
  Element.prototype.requestPointerLock = function (...args) {
    record('requestPointerLock', { active: navigator.userActivation.isActive });
    try {
      const result = request.apply(this, args);
      result?.then?.(() => record('pointerlockresolved'),
        (error) => record('pointerlockrejected', { name: error.name, message: error.message }));
      return result;
    } catch (error) {
      record('pointerlockthrew', { name: error.name, message: error.message });
      throw error;
    }
  };
}

export function installExperienceProbe() {
  let count = 0, maxMs = 0, totalMs = 0;
  let observer;
  const collect = (entries) => {
    for (const { duration } of entries) {
      count++;
      maxMs = Math.max(maxMs, duration);
      totalMs += duration;
    }
  };
  if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
    observer = new PerformanceObserver((entries) => collect(entries.getEntries()));
    observer.observe({ type: 'longtask', buffered: true });
  }
  window.__ghostshipExperience = () => {
    if (observer) collect(observer.takeRecords());
    const navigation = performance.getEntriesByType('navigation')[0];
    const paint = (name) => performance.getEntriesByName(name, 'paint')[0]?.startTime ?? null;
    const round = (ms) => Number.isFinite(ms) ? Number(ms.toFixed(3)) : null;
    return {
      documentUrl: location.href,
      startup: {
        domContentLoadedMs: round(navigation?.domContentLoadedEventEnd || null),
        loadMs: round(navigation?.loadEventEnd || null),
        firstPaintMs: round(paint('first-paint')),
        firstContentfulPaintMs: round(paint('first-contentful-paint')),
      },
      longTasks: observer ? { count, maxMs: round(maxMs), totalMs: round(totalMs) } : null,
      memory: { usedJsHeapMb: round(performance.memory?.usedJSHeapSize / (1024 * 1024)) },
    };
  };
}

async function measureFps(page, durationMs) {
  if (!durationMs) return null;
  const intervals = await page.evaluate((duration) => new Promise((done) => {
    const end = performance.now() + duration;
    const intervals = [];
    let previous;
    const timer = setTimeout(() => done(intervals), duration + 500);
    function frame(now) {
      if (previous !== undefined) intervals.push(now - previous);
      previous = now;
      if (performance.now() < end) requestAnimationFrame(frame);
      else { clearTimeout(timer); done(intervals); }
    }
    requestAnimationFrame(frame);
  }), durationMs);
  const sorted = intervals.filter((delta) => delta > 0).sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { samples: 0, median: null, p95Ms: null, min: null };
  const middle = (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2;
  return { samples: n, median: rounded(1000 / middle), p95Ms: rounded(sorted[Math.ceil(n * 0.95) - 1]),
    min: rounded(1000 / sorted[n - 1]) };
}

export async function strip(options) {
  const { url, out, frames, interval, viewport, audio, fpsMs, waitMs } = options;
  await ensureDir(out);
  const script = await loadScript(options.script);
  return withBrowser(options, async (browser) => {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    if (!options.realPointerLock) await context.addInitScript(installVirtualPointerLock);
    if (audio) await context.addInitScript(installAudioProbe);
    await context.addInitScript(installExperienceProbe);
    const { page, errors } = await openPage(context, options, script);
    await sleep(waitMs);
    const fps = await measureFps(page, fpsMs);
    const captures = [];
    const start = performance.now();
    for (let i = 0; i < frames; i++) {
      const started = performance.now();
      const png = await page.screenshot({ type: 'png', timeout: 30_000 });
      captures.push({ atMs: rounded(started - start, 1), png: png.toString('base64') });
      const remaining = interval - (performance.now() - started);
      if (i + 1 < frames && remaining > 0) await sleep(remaining);
    }
    async function readProbe(type, probe, fallback) {
      try { return await page.evaluate(probe); } catch (error) {
        if (!contextChanged(error)) throw error;
        errors.push({ type, message: error.message });
        return fallback;
      }
    }
    const sounds = audio ? await readProbe('audio', () => window.__ghostshipAudio, null) : null;
    const metrics = await readProbe('metrics', () => window.__ghostshipExperience(), {
      documentUrl: null,
      startup: { domContentLoadedMs: null, loadMs: null, firstPaintMs: null, firstContentfulPaintMs: null },
      longTasks: null,
      memory: { usedJsHeapMb: null },
    });
    const helper = await browser.newPage();
    const meter = await helper.evaluateHandle(createPixelMeter, viewport);
    const sheet = await helper.evaluate(renderSheet, { ...viewport, captures, meter });
    const result = { url, viewport, fps, frameTimesMs: captures.map(({ atMs }) => atMs), ...sheet.pixels, errors,
      audio: sounds && { ...sounds, distinctRecipes: new Set(sounds.starts.map(({ recipe }) => JSON.stringify(recipe))).size },
      metrics };
    await writeAtomic(join(out, 'sheet.png'), Buffer.from(sheet.png, 'base64'));
    await writeJson(join(out, 'sense.json'), result);
  });
}

function defaultSnapshot() {
  return { url: location.href, title: document.title, visibility: document.visibilityState,
    focused: document.hasFocus(), activeElement: document.activeElement?.id || document.activeElement?.localName };
}

const contextChanged = (error) => /execution context was destroyed|cannot find context with specified id|frame (?:was|got) detached/i
  .test(error.message);

async function snapshot(page, expr, input, measurement) {
  const state = await page.evaluate(expr ?? defaultSnapshot);
  const mainMeasurement = measurement?.target === page.mainFrame();
  const iframeSample = measurement && !mainMeasurement
    ? await measurement.target.evaluate(() => window.__ghostshipReadInput().latest) : null;
  const { mainSample, ...browser } = await page.evaluate((readSample) => ({
    atMs: performance.timeOrigin + performance.now(),
    pointerLocked: !!document.pointerLockElement,
    mainSample: readSample ? window.__ghostshipReadInput().latest : null,
  }), mainMeasurement);
  const result = { state: state ?? null, ...browser, inputEventCount: input.length };
  if (measurement) {
    const sample = mainMeasurement ? mainSample : iframeSample;
    result.inputLatencyMs = sample?.atMs >= measurement.start && sample.latency !== null ? rounded(sample.latency) : null;
  }
  return result;
}

async function pressAndSnapshot(page, snap, key, gap) {
  const main = page.mainFrame(), navigations = new Set();
  const onNavigate = (frame) => navigations.add(frame);
  let target = main;
  const navigated = () => navigations.has(main) || navigations.has(target);
  page.on('framenavigated', onNavigate);
  try {
    const frames = page.frames();
    if (frames.length > 1) {
      for (const frame of frames.slice(1).reverse()) {
        const focused = await frame.evaluate(() => document.hasFocus()).catch((error) => {
          if (!contextChanged(error)) throw error;
          return false;
        });
        if (focused) { target = frame; break; }
      }
    }
    const start = await target.evaluate(() => window.__ghostshipReadInput().atMs).catch((error) => {
      if (!contextChanged(error)) throw error;
      return null;
    });
    await page.keyboard.press(key);
    await sleep(gap);
    const result = await snap(navigated() || start === null ? undefined : { target, start }).catch(async (error) => {
      if (!contextChanged(error)) throw error;
      navigations.add(target);
      await page.waitForLoadState('domcontentloaded');
      return snap();
    });
    return { ...result, inputLatencyMs: navigated() || start === null ? null : result.inputLatencyMs };
  } finally { page.off('framenavigated', onNavigate); }
}

export async function sweep(options) {
  const { url, out, keys, gaps, dwell, snapshotExpr } = options;
  await ensureDir(out);
  const script = await loadScript(options.setupScript);
  return withBrowser(options, async (browser) => {
    const trials = [];
    async function observe(use) {
      const context = await browser.newContext();
      const input = [];
      try {
        await context.exposeBinding('__ghostshipRecordInput', (_, event) => { input.push(event); });
        if (!options.realPointerLock) await context.addInitScript(installVirtualPointerLock);
        await context.addInitScript(installInputProbe);
        const { page, errors } = await openPage(context, options, script);
        const snap = (measurement) => snapshot(page, snapshotExpr, input, measurement);
        return { ...await use(page, snap), input, errors };
      } finally { await context.close(); }
    }
    async function watch(snap, before) {
      await sleep(dwell);
      const after = await snap();
      return { before, after, changes: diffSnapshots(before.state, after.state) };
    }

    for (const key of keys) for (const gap of gaps) {
      const roundTrip = await observe(async (page, snap) => {
        const before = await snap();
        const first = await pressAndSnapshot(page, snap, key, gap);
        const second = await pressAndSnapshot(page, snap, key, gap);
        return { before, first, second, afterSecondDwell: await watch(snap, second) };
      });
      const afterFirstDwell = await observe(async (page, snap) => watch(snap, await pressAndSnapshot(page, snap, key, gap)));
      trials.push({ key, gapMs: gap, roundTrip, afterFirstDwell });
    }
    await writeJson(join(out, 'sweep.json'), { url, dwellMs: dwell, trials });
  });
}
