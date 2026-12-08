import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { installVirtualPointerLock, loadScript, openPage, renderSheet, rounded, withBrowser } from './browser.mjs';
import { ensureDir, writeAtomic, writeJson } from './platform.mjs';

function mulberry32(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) / 4294967296;
  };
}

function installFuzzProbe() {
  const indicators = '[aria-busy="true"], [role="progressbar"]';
  const visible = (element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
  function locator(element) {
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      if (node.id) {
        const id = '#' + CSS.escape(node.id);
        if (document.querySelectorAll(id).length === 1) { parts.unshift(id); break; }
      }
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
      parts.unshift(CSS.escape(node.localName) + ':nth-child(' + index + ')');
    }
    return parts.join(' > ');
  }

  const tracked = new Map();
  function observe() {
    const now = performance.now();
    const present = new Set([...document.querySelectorAll(indicators)].filter(visible));
    for (const element of tracked.keys()) {
      if (!present.has(element)) tracked.delete(element);
    }
    for (const element of present) {
      const path = locator(element), value = element.getAttribute('aria-valuenow'), text = element.textContent;
      const previous = tracked.get(element);
      if (!previous || previous.locator !== path || previous.value !== value || previous.text !== text) {
        tracked.set(element, { locator: path, value, text, since: now });
      }
    }
    return now;
  }
  new MutationObserver((records) => {
    for (const { removedNodes } of records) {
      for (const removed of removedNodes) for (const element of tracked.keys()) {
        if (removed.contains(element)) tracked.delete(element);
      }
    }
    observe();
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  function frame() { observe(); requestAnimationFrame(frame); }
  requestAnimationFrame(frame);

  window.__ghostshipFuzz = {
    targets(scope) {
      const allowed = (element) => !scope || element.closest(scope);
      const candidates = (elements) => [...new Set(elements)]
        .filter((element) => allowed(element) && visible(element) && !element.matches(':disabled')
          && !element.closest('[inert], [aria-disabled="true"]'));
      const active = document.activeElement;
      const clickable = document.querySelectorAll('a[href], button, input:not([type="hidden"]), select, summary, [onclick], [role="button"], [tabindex]:not([tabindex="-1"])');
      const explicitTargets = scope ? document.querySelectorAll(scope) : [];
      const editable = document.querySelectorAll('textarea, input:not([type]), input:is([type="text"], [type="search"], [type="email"], [type="url"], [type="tel"]), [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
      return {
        click: candidates([...clickable, ...explicitTargets]).map(locator),
        type: candidates(editable).filter((element) => !element.readOnly).map(locator),
        keyboard: !scope || Boolean(active && allowed(active)),
      };
    },
    facts(stallMs) {
      const now = observe(), anomalies = [];
      const { body, documentElement } = document;
      if (!body || (!body.innerText.trim() && ![...body.querySelectorAll('*')]
        .some((element) => !element.matches('script, style, template') && visible(element)))) {
        anomalies.push({ kind: 'blank_dom' });
      }
      const scrollWidth = Math.max(documentElement?.scrollWidth ?? 0, body?.scrollWidth ?? 0);
      if (scrollWidth > innerWidth + 2) anomalies.push({ kind: 'horizontal_overflow', scrollWidth, innerWidth });
      for (const { locator, since } of tracked.values()) {
        const visibleMs = now - since;
        if (visibleMs >= stallMs) anomalies.push({ kind: 'persistent_indicator', locator, visibleMs, valueChanged: false });
      }
      return anomalies;
    },
  };
}

async function navigationGuard(context, origin, blockedNavigations, step) {
  const blocked = new WeakSet();
  let main;
  const record = (url, from) => blockedNavigations.push({ step: step(), url, ...(from && { from }) });
  await context.route('**/*', (route) => {
    const request = route.request();
    if (request.isNavigationRequest()) {
      if (new URL(request.url()).origin !== origin) {
        record(request.url());
        blocked.add(request);
        return route.abort('aborted');
      }
      let owner;
      try { owner = request.frame().page(); } catch {}
      if (owner !== main) return route.abort('aborted');
    }
    return route.continue();
  });
  return {
    isBlocked: (request) => blocked.has(request),
    async watchRedirects(page) {
      main = page;
      // Playwright routes see only the first URL in a redirect chain.
      const session = await context.newCDPSession(page);
      const pending = new Map();
      const forget = (request) => {
        const group = pending.get(request.url());
        if (group?.delete(request) && group.size === 0) pending.delete(request.url());
      };
      page.on('request', (request) => {
        if (!request.isNavigationRequest()) return;
        if (!pending.has(request.url())) pending.set(request.url(), new Set());
        pending.get(request.url()).add(request);
      });
      page.on('requestfailed', forget);
      page.on('requestfinished', forget);
      session.on('Fetch.requestPaused', async (event) => {
        const { requestId, responseStatusCode, responseHeaders, request } = event;
        const location = responseHeaders?.find(({ name }) => name.toLowerCase() === 'location')?.value;
        let destination;
        if (location && [301, 302, 303, 307, 308].includes(responseStatusCode)) {
          try { destination = new URL(location, request.url); } catch {}
        }
        try {
          if (destination && destination.origin !== origin) {
            record(destination.href, request.url);
            for (const navigation of pending.get(request.url) ?? []) blocked.add(navigation);
            await session.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
          } else {
            await session.send('Fetch.continueRequest', { requestId });
          }
        } catch (error) {
          if (!page.isClosed() && !/invalid interception|invalid requestid|target closed|session closed/i.test(error.message)) {
            await page.close({ reason: error.message }).catch(() => {});
          }
        }
      });
      await session.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] });
      return async (direction) => {
        const { entries, currentIndex } = await session.send('Page.getNavigationHistory');
        const entry = entries[currentIndex + (direction === 'back' ? -1 : 1)];
        if (!entry) return { kind: 'no_history' };
        if (new URL(entry.url).origin !== origin) return { kind: 'out_of_scope_history', url: entry.url };
        const navigate = direction === 'back' ? page.goBack.bind(page) : page.goForward.bind(page);
        await navigate({ timeout: 2000, waitUntil: 'domcontentloaded' });
        return { kind: 'performed' };
      };
    },
  };
}

function chooseAction(targets, random) {
  const pick = (items) => items[Math.floor(random() * items.length)];
  const available = ['scroll', 'back', 'forward'];
  if (targets.keyboard) available.push('key');
  if (targets.click.length) available.push('click');
  if (targets.type.length) available.push('type');
  const action = pick(available);
  let arg = null, locator = null;
  if (action === 'click') locator = pick(targets.click);
  if (action === 'type') { locator = pick(targets.type); arg = 'sample-' + Math.floor(random() * 10000); }
  if (action === 'key') arg = pick(['Escape', 'Enter', 'Tab', 'ArrowDown']);
  if (action === 'scroll') arg = pick([-480, -240, 240, 480]);
  return { action, arg, locator };
}

async function act(page, { action, arg, locator }, history) {
  const options = { timeout: 2000 };
  switch (action) {
    case 'click': await page.locator(locator).click(options); break;
    case 'type': await page.locator(locator).pressSequentially(arg, options); break;
    case 'key': await page.keyboard.press(arg); break;
    case 'scroll': await page.mouse.wheel(0, arg); break;
    case 'back':
    case 'forward': return history(action);
  }
  return { kind: 'performed' };
}

export async function fuzz(options) {
  const { url, out, viewport, seed, steps, settleMs, stallMs, maxFrames, allowSelector, invariantExpr } = options;
  let target;
  try { target = new URL(url); } catch {}
  if (!target || !['http:', 'https:'].includes(target.protocol)) throw new Error('sense fuzz requires an HTTP(S) URL.');
  const script = await loadScript(options.setupScript);
  await ensureDir(out);

  return withBrowser(options, async (browser) => {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, serviceWorkers: 'block' });
    const random = mulberry32(seed), events = [], captures = [], blockedNavigations = [], dialogs = [], popups = [];
    let step = 0, errorIndex = 0;
    const guard = await navigationGuard(context, target.origin, blockedNavigations, () => step);
    await context.addInitScript(installVirtualPointerLock);
    await context.addInitScript(installFuzzProbe);
    const closing = [];
    const observeDialogs = (page) => page.on('dialog', (dialog) => {
      const observed = { step, url: page.url(), type: dialog.type(), message: dialog.message() };
      dialogs.push(observed);
      closing.push(dialog.dismiss().catch((error) => { observed.dismissError = error.message; }));
    });
    let history;
    const { page, errors } = await openPage(context, options, script, {
      isBlocked: guard.isBlocked,
      async beforeNavigate(page) {
        observeDialogs(page);
        context.on('page', (popup) => {
          observeDialogs(popup);
          const observed = { step, url: popup.url() };
          popups.push(observed);
          closing.push(popup.close().catch((error) => { if (!popup.isClosed()) observed.closeError = error.message; }));
        });
        history = await guard.watchRedirects(page);
      },
    });
    async function capture(label) {
      const png = await page.screenshot({ type: 'png', timeout: 30_000 });
      captures.push({ step, label: 'Step ' + step + ' ' + label, png: png.toString('base64') });
    }
    await capture('initial');
    for (step = 1; step <= steps; step++) {
      const urlBefore = page.url(), start = performance.now(), blockedBefore = blockedNavigations.length;
      const targets = await page.evaluate((scope) => window.__ghostshipFuzz.targets(scope), allowSelector);
      const planned = chooseAction(targets, random);
      let outcome;
      try { outcome = await act(page, planned, history); } catch (error) {
        outcome = { kind: 'action_error', message: error.message };
      }
      await sleep(settleMs);
      await page.waitForLoadState('domcontentloaded', { timeout: 2000 }).catch((error) => {
        if (error.name !== 'TimeoutError') throw error;
      });
      if (blockedNavigations.length > blockedBefore) outcome = { kind: 'blocked_navigation' };
      const anomalies = await page.evaluate((stallMs) => window.__ghostshipFuzz.facts(stallMs), stallMs);
      if (invariantExpr) {
        try {
          const truthy = await page.evaluate('Boolean((' + invariantExpr + '\n))');
          if (!truthy) anomalies.push({ kind: 'invariant_falsy', expression: invariantExpr });
        } catch (error) {
          anomalies.push({ kind: 'invariant_error', expression: invariantExpr, message: error.message });
        }
      }
      for (const fact of anomalies) if (Object.hasOwn(fact, 'visibleMs')) fact.visibleMs = rounded(fact.visibleMs);
      for (const error of errors.slice(errorIndex)) anomalies.push({ kind: 'browser_error', error });
      errorIndex = errors.length;
      if (outcome.kind === 'action_error') anomalies.push(outcome);
      events.push({ step, urlBefore, urlAfter: page.url(), ...planned, durationMs: rounded(performance.now() - start),
        outcome, anomalies });
      if (anomalies.length && step < steps && captures.length < maxFrames - 1) await capture('anomaly');
    }
    step = steps;
    await capture('final');
    await Promise.all(closing);
    const helper = await browser.newPage();
    const { png } = await helper.evaluate(renderSheet, { ...viewport, captures });
    await writeAtomic(join(out, 'sheet.png'), Buffer.from(png, 'base64'));
    await writeJson(join(out, 'fuzz.json'), { url, viewport, seed, steps, settleMs, stallMs, maxFrames,
      frames: captures.map(({ step, label }) => ({ step, label })), events, errors, blockedNavigations, dialogs, popups });
  });
}
