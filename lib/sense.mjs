import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ensureDir, resolvePlaywright, writeAtomic } from './platform.mjs';

const rounded = (n, digits = 3) => Number(n.toFixed(digits));
const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 2) + '\n');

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

function installVirtualPointerLock() {
  let lockedElement = null;
  const dispatch = () => document.dispatchEvent(new Event('pointerlockchange'));
  try {
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      configurable: true,
      get() { return lockedElement; },
    });
  } catch {}
  Element.prototype.requestPointerLock = function () {
    lockedElement = this;
    queueMicrotask(dispatch);
    return Promise.resolve();
  };
  Document.prototype.exitPointerLock = function () {
    if (!lockedElement) return;
    lockedElement = null;
    queueMicrotask(dispatch);
  };
}

function installInputProbe() {
  const record = (event, details) => {
    window.__ghostshipRecordInput({ atMs: performance.timeOrigin + performance.now(), url: location.href,
      event, ...details }).catch(() => {});
  };
  document.addEventListener('keydown', (event) => record('keydown', {
    key: event.key, code: event.code, trusted: event.isTrusted, active: navigator.userActivation.isActive,
  }), true);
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

function collectErrors(page) {
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push({ type: 'console', message: message.text(), location: message.location() });
  });
  page.on('pageerror', (error) => errors.push({ type: 'page', message: error.message }));
  page.on('requestfailed', (request) => errors.push({
    type: 'network', url: request.url(), method: request.method(), message: request.failure()?.errorText,
  }));
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push({ type: 'http', url: response.url(), status: response.status() });
  });
  return errors;
}

async function withBrowser(options, use) {
  const { chromium } = await resolvePlaywright(options);
  const settings = { headless: true, args: ['--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'] };
  let browser;
  try { browser = await chromium.launch({ ...settings, channel: 'chrome' }); } catch (chromeError) {
    try { browser = await chromium.launch(settings); } catch (bundledError) {
      throw new AggregateError([chromeError, bundledError],
        'Could not launch Chrome or bundled Chromium.\n' + chromeError.message + '\n' + bundledError.message);
    }
  }
  try { return await use(browser); } finally { await browser.close(); }
}

async function loadScript(file) {
  if (!file) return;
  const module = await import(pathToFileURL(file));
  const script = module.default ?? module.run;
  if (typeof script !== 'function') throw new TypeError('Expected a default or run function in ' + file);
  return script;
}

async function openPage(context, { url, out }, script) {
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto(url, { waitUntil: 'load' });
  await script?.(page, { context, url, out });
  return { page, errors };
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

async function renderSheet({ captures, width, height, meter }) {
  const frame = Object.assign(document.createElement('canvas'), { width, height });
  const pixels = frame.getContext('2d', { willReadFrequently: true });
  const columns = Math.min(4, captures.length);
  const rows = Math.ceil(captures.length / columns);
  const tileWidth = Math.min(480, width, Math.floor(16000 / columns));
  const tileHeight = Math.max(1, Math.min(Math.round(height * tileWidth / width), Math.floor(16000 / rows) - 24));
  const rowHeight = tileHeight + 24;
  const sheet = Object.assign(document.createElement('canvas'), { width: columns * tileWidth, height: rows * rowHeight });
  const draw = sheet.getContext('2d');
  draw.fillStyle = '#14181f';
  draw.fillRect(0, 0, sheet.width, sheet.height);
  draw.fillStyle = '#f2f4f8';
  draw.font = '13px monospace';
  draw.imageSmoothingQuality = 'high';
  for (const [index, { png, atMs }] of captures.entries()) {
    const img = new Image();
    img.src = 'data:image/png;base64,' + png;
    await img.decode();
    pixels.drawImage(img, 0, 0);
    meter.add(pixels.getImageData(0, 0, width, height).data);
    const x = index % columns * tileWidth, y = Math.floor(index / columns) * rowHeight;
    draw.drawImage(img, x, y, tileWidth, tileHeight);
    draw.fillText(String(index + 1) + '  +' + atMs + ' ms', x + 7, y + tileHeight + 16, Math.max(1, tileWidth - 14));
  }
  return { png: sheet.toDataURL('image/png').split(',')[1], pixels: meter.result() };
}

export async function strip(options) {
  const { url, out, frames, interval, viewport, audio, fpsMs, waitMs } = options;
  await ensureDir(out);
  const script = await loadScript(options.script);
  return withBrowser(options, async (browser) => {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    if (!options.realPointerLock) await context.addInitScript(installVirtualPointerLock);
    if (audio) await context.addInitScript(installAudioProbe);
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
    const sounds = audio ? await page.evaluate(() => window.__ghostshipAudio) : null;
    const helper = await browser.newPage();
    const meter = await helper.evaluateHandle(createPixelMeter, viewport);
    const sheet = await helper.evaluate(renderSheet, { ...viewport, captures, meter });
    const result = { url, viewport, fps, frameTimesMs: captures.map(({ atMs }) => atMs), ...sheet.pixels, errors,
      audio: sounds && { ...sounds, distinctRecipes: new Set(sounds.starts.map(({ recipe }) => JSON.stringify(recipe))).size } };
    await writeAtomic(join(out, 'sheet.png'), Buffer.from(sheet.png, 'base64'));
    await writeJson(join(out, 'sense.json'), result);
  });
}

function defaultSnapshot() {
  return { url: location.href, title: document.title, visibility: document.visibilityState,
    focused: document.hasFocus(), activeElement: document.activeElement?.id || document.activeElement?.localName };
}

async function snapshot(page, expr, input) {
  const state = await page.evaluate(expr ?? defaultSnapshot);
  const browser = await page.evaluate(() => ({ atMs: performance.timeOrigin + performance.now(),
    pointerLocked: !!document.pointerLockElement }));
  return { state: state ?? null, ...browser, inputEventCount: input.length };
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
        const snap = () => snapshot(page, snapshotExpr, input);
        return { ...await use(page, snap), input, errors };
      } finally { await context.close(); }
    }
    async function press(page, snap, key, gap) {
      await page.keyboard.press(key);
      await sleep(gap);
      return snap();
    }
    async function watch(snap, before) {
      await sleep(dwell);
      const after = await snap();
      return { before, after, changes: diffSnapshots(before.state, after.state) };
    }

    for (const key of keys) for (const gap of gaps) {
      const roundTrip = await observe(async (page, snap) => {
        const before = await snap();
        const first = await press(page, snap, key, gap);
        const second = await press(page, snap, key, gap);
        return { before, first, second, afterSecondDwell: await watch(snap, second) };
      });
      const afterFirstDwell = await observe(async (page, snap) => watch(snap, await press(page, snap, key, gap)));
      trials.push({ key, gapMs: gap, roundTrip, afterFirstDwell });
    }
    await writeJson(join(out, 'sweep.json'), { url, dwellMs: dwell, trials });
  });
}
