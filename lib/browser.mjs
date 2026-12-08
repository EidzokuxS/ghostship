import { pathToFileURL } from 'node:url';
import { resolvePlaywright } from './platform.mjs';

export const rounded = (n, digits = 3) => Number(n.toFixed(digits));

export function installVirtualPointerLock() {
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

export function collectErrors(page, isBlocked = () => false) {
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push({ type: 'console', message: message.text(), location: message.location() });
  });
  page.on('pageerror', (error) => errors.push({ type: 'page', message: error.message }));
  page.on('requestfailed', (request) => {
    if (!isBlocked(request)) errors.push({
      type: 'network', url: request.url(), method: request.method(), message: request.failure()?.errorText,
    });
  });
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push({ type: 'http', url: response.url(), status: response.status() });
  });
  return errors;
}

export async function withBrowser(options, use) {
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

export async function loadScript(file) {
  if (!file) return;
  const module = await import(pathToFileURL(file));
  const script = module.default ?? module.run;
  if (typeof script !== 'function') throw new TypeError('Expected a default or run function in ' + file);
  return script;
}

export async function openPage(context, { url, out }, script, { beforeNavigate, isBlocked } = {}) {
  const page = await context.newPage();
  const errors = collectErrors(page, isBlocked);
  await beforeNavigate?.(page);
  await page.goto(url, { waitUntil: 'load' });
  await script?.(page, { context, url, out });
  return { page, errors };
}

export async function renderSheet({ captures, width, height, meter }) {
  const pixels = meter && Object.assign(document.createElement('canvas'), { width, height })
    .getContext('2d', { willReadFrequently: true });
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
  for (const [index, { png, atMs, label }] of captures.entries()) {
    const img = new Image();
    img.src = 'data:image/png;base64,' + png;
    await img.decode();
    if (pixels) {
      pixels.drawImage(img, 0, 0);
      meter.add(pixels.getImageData(0, 0, width, height).data);
    }
    const x = index % columns * tileWidth, y = Math.floor(index / columns) * rowHeight;
    draw.drawImage(img, x, y, tileWidth, tileHeight);
    draw.fillText(label ?? (String(index + 1) + '  +' + atMs + ' ms'),
      x + 7, y + tileHeight + 16, Math.max(1, tileWidth - 14));
  }
  return { png: sheet.toDataURL('image/png').split(',')[1], pixels: meter?.result() };
}
