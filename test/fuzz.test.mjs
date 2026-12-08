import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserAvailable, decodeSheets, html, jsonAt, runCli, scratch, serve } from './browser-fixture.mjs';

const icon = '<link rel="icon" href="data:,">';
const run = (url, out, ...args) =>
  runCli('sense', 'fuzz', '--url', url, '--out', out, '--viewport', '320x180', ...args);

test('fuzz rejects file and non-HTTP targets before creating output or resolving Playwright', async (t) => {
  const out = join(await scratch(t), 'uncreated');
  for (const url of ['file:///tmp/index.html', 'ftp://localhost/file', 'not a URL']) {
    await assert.rejects(run(url, out, '--playwright', 'missing'), /requires an HTTP\(S\) URL/);
  }
  await assert.rejects(access(out), { code: 'ENOENT' });
  await assert.rejects(run('http://127.0.0.1', out, '--max-frames', '1'), /--max-frames requires an integer from 2/);
});

test('live fuzz decodes 0-anomaly and capped 17-anomaly sheets and repeats the seeded action sequence', async (t) => {
  if (!await browserAvailable(t)) return;
  const base = await scratch(t), clean = join(base, 'clean'), noisy = join(base, '17 anomalies');
  const url = await serve(t, (_, response) => html(response, icon +
    '<main><button id="outside">Outside</button><section id="allowed"><button id="inside">Inside</button>' +
    '<input id="text" type="text"></section></main>'));
  const args = ['--steps', '17', '--settle-ms', '0', '--seed', '79', '--allow-selector', '#allowed'];
  await run(url, clean, ...args);
  await run(url, noisy, ...args, '--invariant-expr',
    'Promise.resolve((window.sample = 1 - (window.sample ?? 0)) ? false : { ok: false })');
  const [quiet, stress] = await Promise.all([jsonAt(clean, 'fuzz.json'), jsonAt(noisy, 'fuzz.json')]);
  const labels = ({ frames }) => frames.map(({ step }) => step);
  const choices = ({ events }) => events.map(({ action, arg, locator }) => ({ action, arg, locator }));
  assert.deepEqual(labels(quiet), [0, 17], JSON.stringify(quiet.events.filter(({ anomalies }) => anomalies.length), null, 2));
  assert.deepEqual(labels(stress), [0, ...Array.from({ length: 14 }, (_, i) => i + 1), 17]);
  assert.equal(quiet.events.filter(({ anomalies }) => anomalies.length).length, 0);
  assert.equal(stress.events.filter(({ anomalies }) => anomalies.some(({ kind }) => kind === 'invariant_falsy')).length, 17);
  assert.deepEqual(choices(quiet), choices(stress));
  assert.ok(quiet.events.some(({ locator }) => locator === '#inside' || locator === '#text'));
  assert.ok(quiet.events.every(({ locator }) => locator !== '#outside'));
  assert.deepEqual(await decodeSheets([clean, noisy]), [[640, 204], [1280, 816]]);
});

test('live fuzz dismisses dialogs, closes popups and stops direct and redirected cross-origin requests', async (t) => {
  if (!await browserAvailable(t)) return;
  const base = await scratch(t), requests = [];
  const outside = await serve(t, (request, response) => {
    requests.push(request.url);
    html(response, '<p>External</p>');
  });
  let intermediate = 0;
  const url = await serve(t, (request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { Location: '/intermediate' }).end();
    } else if (request.url === '/entry') {
      response.writeHead(302, { Location: outside + '/entry' }).end();
    } else if (request.url === '/intermediate') {
      intermediate++;
      response.writeHead(302, { Location: outside + '/redirected' }).end();
    } else {
      const redirect = request.url.includes('redirect');
      html(response, icon + '<div id="trigger">Open</div><script>' +
        'document.querySelector("#trigger").onclick = () => {' +
        'alert("hello"); document.body.dataset.confirm = String(confirm("continue?"));' +
        'document.body.dataset.prompt = String(prompt("name?"));' +
        'window.probePopup = window.open("about:blank"); window.probePopup.location.href = "/popup";' +
        'setTimeout(() => { location.href = ' + JSON.stringify(redirect ? '/redirect' : outside + '/direct') + '; }, 30);' +
        '};</script>');
    }
  });
  const setup = join(base, 'setup.mjs');
  await writeFile(setup, 'export default async (page, { context }) => { await page.evaluate(() => { window.setupDone = true }); if (context.pages().length !== 1) throw Error("unexpected page") }');
  for (const route of ['direct', 'redirect']) {
    const out = join(base, route);
    await run(url + '/?route=' + route, out, '--steps', '1', '--seed', '4', '--settle-ms', '250',
      '--allow-selector', '#trigger', '--cwd', base, '--setup-script', 'setup.mjs', '--invariant-expr',
      'window.setupDone && window.probePopup?.closed && document.body.dataset.confirm === "false" && document.body.dataset.prompt === "null"');
    const evidence = await jsonAt(out, 'fuzz.json');
    assert.equal(evidence.events[0].action, 'click');
    assert.deepEqual(evidence.dialogs.map(({ type }) => type), ['alert', 'confirm', 'prompt']);
    assert.equal(evidence.popups.length, 1);
    assert.equal(evidence.events[0].urlAfter, url + '/?route=' + route);
    assert.equal(evidence.events[0].outcome.kind, 'blocked_navigation');
    assert.deepEqual(evidence.blockedNavigations.map(({ url }) => url), [outside + '/' + (route === 'direct' ? route : 'redirected')]);
    assert.deepEqual(evidence.errors, []);
    assert.deepEqual(evidence.events[0].anomalies, []);
  }
  const entry = join(base, 'redirect');
  await access(join(entry, 'sheet.png'));
  await assert.rejects(run(url + '/entry', entry), { code: 1 });
  const failed = await jsonAt(entry, 'fuzz.json');
  assert.deepEqual(failed.blockedNavigations, [{ step: 0, url: outside + '/entry', from: url + '/entry' }]);
  assert.deepEqual(failed.events, []);
  assert.deepEqual(failed.frames, []);
  await assert.rejects(access(join(entry, 'sheet.png')), { code: 'ENOENT' });
  assert.equal(intermediate, 1);
  assert.deepEqual(requests, []);
});

test('live fuzz clicks only within the active native or ARIA modal', async (t) => {
  if (!await browserAvailable(t)) return;
  const base = await scratch(t);
  const buttons = '<button id="modal-primary">Primary</button><button id="modal-secondary">Secondary</button>';
  const url = await serve(t, (request, response) => {
    const nativeContent = request.url === '/nested'
      ? '<button>Covered</button><button>Also covered</button><div role="dialog" aria-modal="true">' + buttons + '</div>'
      : buttons;
    const modal = request.url === '/aria'
      ? '<div role="dialog" aria-modal="true">Lower<button id="lower">Lower</button></div>' +
        '<div role="dialog" aria-modal="true" style="position: fixed; inset: 0; background: white">' + buttons + '</div>' +
        '<div aria-modal="true" hidden><button>Hidden</button></div>'
      : '<dialog id="top">' + nativeContent + '</dialog><dialog id="under"><button id="lower">Lower</button></dialog>' +
        '<script>document.querySelector("#under").showModal(); document.querySelector("#top").showModal();' +
        'document.activeElement.blur();</script>';
    html(response, icon + '<button id="outside">Outside</button><button id="background">Background</button>' +
      modal + '<script>document.addEventListener("click", ({ target }) => { document.body.dataset.clicked = target.id; });</script>');
  });
  const cases = [
    { name: 'native', path: '/native', clicked: 'modal-primary' },
    { name: 'intersection', path: '/native', selector: '#outside, #modal-secondary', clicked: 'modal-secondary' },
    { name: 'outside', path: '/native', selector: '#outside' },
    { name: 'aria', path: '/aria', clicked: 'modal-primary' },
    { name: 'nested', path: '/nested', clicked: 'modal-primary' },
  ];
  for (const { name, path, selector, clicked } of cases) {
    const out = join(base, name);
    await run(url + path, out, '--steps', '1', '--seed', '4', '--settle-ms', '0',
      ...(selector ? ['--allow-selector', selector] : []),
      '--invariant-expr', 'document.body.dataset.clicked === ' + (clicked ? JSON.stringify(clicked) : 'undefined'));
    const { events: [event] } = await jsonAt(out, 'fuzz.json');
    assert.deepEqual(event.anomalies, [], JSON.stringify(event));
    if (clicked) {
      assert.equal(event.action, 'click');
      assert.equal(event.locator, '#' + clicked);
      assert.equal(event.outcome.kind, 'performed');
    } else {
      assert.equal(event.locator, null);
      assert.notEqual(event.action, 'click');
    }
  }
});

test('live fuzz skips a target if a modal opens between discovery and dispatch', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (_, response) => html(response, icon +
    '<button id="outside">Outside</button><dialog id="modal"><button>Inside</button></dialog><script>' +
    'const read = window.__ghostshipFuzz.targets;' +
    'window.__ghostshipFuzz.targets = () => { const targets = read(); modal.showModal(); return targets; };' +
    'outside.onclick = () => { document.body.dataset.clicked = "yes" };</script>'));
  await run(url, out, '--steps', '1', '--seed', '4', '--settle-ms', '0',
    '--invariant-expr', 'modal.matches(":modal") && !document.body.dataset.clicked');
  const { events: [event] } = await jsonAt(out, 'fuzz.json');
  assert.equal(event.locator, '#outside');
  assert.equal(event.outcome.kind, 'out_of_scope_input');
  assert.deepEqual(event.anomalies, []);
});

test('live fuzz clears an old sheet when the initial screenshot times out', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t), sheet = join(out, 'sheet.png'), setup = join(out, 'setup.mjs');
  const url = await serve(t, (request, response) => {
    if (request.url !== '/pending.woff2') html(response, icon + '<main>Waiting for a font</main>');
  });
  await writeFile(sheet, 'previous sheet');
  await writeFile(setup, 'export default (page) => page.evaluate(() => {' +
    'const pending = new FontFace("Pending", "url(/pending.woff2)"); document.fonts.add(pending);' +
    'pending.load().catch(() => {}); });');
  await run(url, out, '--setup-script', setup, '--steps', '1');
  const evidence = await jsonAt(out, 'fuzz.json');
  assert.deepEqual(evidence.frames, []);
  assert.equal(evidence.interrupted.kind, 'unresponsive_renderer');
  assert.equal(evidence.interrupted.phase, 'initial screenshot');
  await assert.rejects(access(sheet), { code: 'ENOENT' });
});

test('live fuzz continues when an async invariant times out and the page still answers', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (_, response) => html(response, icon + '<main>Ready</main>'));
  const expr = '(window.checks = (window.checks ?? 0) + 1) === 1 ? new Promise(() => {}) : true';
  await run(url, out, '--steps', '2', '--settle-ms', '0', '--allow-selector', '#none', '--invariant-expr', expr);
  const evidence = await jsonAt(out, 'fuzz.json');
  assert.equal(evidence.interrupted, undefined);
  assert.deepEqual(evidence.events.map(({ anomalies }) => anomalies), [
    [{ kind: 'invariant_timeout', expression: expr, timeoutMs: 5000 }], [],
  ]);
  assert.deepEqual(evidence.frames.map(({ step }) => step), [0, 1, 2]);
});

test('live fuzz observes stalled indicators, progression, replacement, layout and genuine browser errors', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (request, response) => {
    if (request.url === '/missing') { response.writeHead(404).end(); return; }
    if (request.url === '/broken') { request.socket.destroy(); return; }
    html(response, icon + '<main style="width: 900px"><p aria-busy="true" id="stuck">Waiting</p>' +
      '<p role="progressbar" id="progress" aria-valuenow="0">Loading</p>' +
      '<progress id="native-stuck" value="2" max="9"></progress><progress id="indeterminate"></progress>' +
      '<progress role="progressbar" id="native-moving" value="0" max="100"></progress>' +
      '<p aria-busy="true" id="replaced">Replacing</p><p aria-busy="true" hidden id="hidden">Hidden</p></main>' +
      '<script>console.error("observed console"); fetch("/missing"); fetch("/broken").catch(() => {});' +
      'setTimeout(() => { throw Error("observed page error") }, 33);' +
      'setInterval(() => { progress.setAttribute("aria-valuenow", Number(progress.getAttribute("aria-valuenow")) + 1);' +
      'document.querySelector("#native-moving").value++;' +
      'replaced.replaceWith(replaced.cloneNode(true)) }, 25);</script>');
  });
  await run(url, out, '--steps', '3', '--settle-ms', '160', '--stall-ms', '120', '--allow-selector', '#none');
  const result = await jsonAt(out, 'fuzz.json');
  const anomalies = result.events.flatMap(({ anomalies }) => anomalies);
  const stalls = anomalies.filter(({ kind }) => kind === 'persistent_indicator');
  assert.ok(stalls.length > 0);
  assert.deepEqual([...new Set(stalls.map(({ locator }) => locator))].sort(), ['#indeterminate', '#native-stuck', '#stuck']);
  for (const { locator, visibleMs, valueChanged, value, max } of stalls) {
    assert.ok(visibleMs >= 120);
    assert.equal(valueChanged, false);
    if (locator === '#native-stuck') assert.deepEqual({ value, max }, { value: 2, max: 9 });
    if (locator === '#indeterminate') assert.deepEqual({ value, max }, { value: null, max: 1 });
  }
  assert.ok(anomalies.some(({ kind, scrollWidth, innerWidth }) => kind === 'horizontal_overflow' && scrollWidth > innerWidth + 2));
  for (const type of ['console', 'page', 'http', 'network']) {
    assert.ok(result.errors.some((error) => error.type === type), type);
    assert.ok(anomalies.some(({ kind, error }) => kind === 'browser_error' && error.type === type), type);
  }
});

test('live fuzz records a blank document through the CLI', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (_, response) => html(response, icon + '<div id="empty"></div>'));
  await run(url, out, '--steps', '1', '--settle-ms', '0', '--max-frames', '2',
    '--invariant-expr', 'Promise.reject(new Error("rejected invariant"))');
  const result = await jsonAt(out, 'fuzz.json');
  assert.ok(result.events[0].anomalies.some(({ kind }) => kind === 'blank_dom'));
  assert.ok(result.events[0].anomalies.some(({ kind, message }) =>
    kind === 'invariant_error' && message.includes('rejected invariant')));
  assert.deepEqual(result.frames.map(({ step }) => step), [0, 1]);
});

test('live fuzz keeps scoped clicks inside the selected region after a control moves', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (_, response) => html(response, icon +
    '<section id="allowed"><button id="control" style="pointer-events: none">Move</button></section>' +
    '<section id="outside"></section><script>' +
    'const read = window.__ghostshipFuzz.targets;' +
    'window.__ghostshipFuzz.targets = (...args) => {' +
    '  const targets = read(...args); setTimeout(() => { outside.append(control); control.style.pointerEvents = "auto" }, 80);' +
    '  return targets;' +
    '}; control.onclick = () => { document.body.dataset.clicked = "yes" };</script>'));
  await run(url, out, '--steps', '1', '--seed', '4', '--settle-ms', '80', '--allow-selector', '#allowed',
    '--invariant-expr', 'control.parentElement === outside && !document.body.dataset.clicked');
  const { events: [event] } = await jsonAt(out, 'fuzz.json');
  assert.equal(event.locator, '#control');
  assert.ok(['action_error', 'out_of_scope_input'].includes(event.outcome.kind), JSON.stringify(event));
  assert.ok(!event.anomalies.some(({ kind }) => kind.startsWith('invariant_')), JSON.stringify(event));
});

test('live fuzz writes prior events and frames when the renderer stops responding after a click', async (t) => {
  if (!await browserAvailable(t)) return;
  const out = await scratch(t);
  const url = await serve(t, (_, response) => html(response, icon +
    '<button id="trigger">Start work</button><script>trigger.onclick = () => setTimeout(() => {' +
    '  const end = performance.now() + 20000; while (performance.now() < end) {}' +
    '}, 30);</script>'));
  await run(url, out, '--steps', '3', '--seed', '5', '--settle-ms', '120',
    '--allow-selector', '#trigger', '--invariant-expr', 'false');
  const evidence = await jsonAt(out, 'fuzz.json');
  assert.equal(evidence.interrupted.kind, 'unresponsive_renderer');
  assert.equal(evidence.interrupted.phase, 'DOM probe');
  assert.deepEqual(evidence.events.map(({ step, action }) => [step, action]), [[1, 'forward'], [2, 'click']]);
  assert.ok(evidence.events[1].anomalies.some(({ kind }) => kind === 'unresponsive_renderer'));
  assert.deepEqual(evidence.frames.map(({ step }) => step), [0, 1]);
  assert.deepEqual(await decodeSheets([out]), [[640, 204]]);
});

test('live fuzz dismisses beforeunload and walks only same-origin history', async (t) => {
  if (!await browserAvailable(t)) return;
  const base = await scratch(t), requests = [];
  const url = await serve(t, (request, response) => {
    requests.push(request.url);
    if (request.url === '/dialog') {
      html(response, icon + '<button id="leave">Leave</button><script>' +
        'leave.onclick = () => { addEventListener("beforeunload", (event) => event.preventDefault());' +
        'location.href = "/cancelled" };</script>');
    } else html(response, icon + '<main>History entry</main>');
  });
  const stay = join(base, 'dialog');
  await run(url + '/dialog', stay, '--steps', '1', '--settle-ms', '150', '--seed', '4', '--allow-selector', '#leave');
  const dialog = await jsonAt(stay, 'fuzz.json');
  assert.deepEqual(dialog.dialogs.map(({ type }) => type), ['beforeunload']);
  assert.equal(dialog.events[0].urlAfter, url + '/dialog');
  assert.ok(!requests.includes('/cancelled'));

  const setup = join(base, 'history.mjs'), history = join(base, 'history');
  await writeFile(setup, 'export default (page, { url }) => page.goto(new URL("/second", url).href);');
  await run(url + '/', history, '--setup-script', setup, '--steps', '18', '--settle-ms', '0',
    '--allow-selector', '#none');
  const result = await jsonAt(history, 'fuzz.json');
  assert.ok(result.events.some(({ action, urlAfter }) => action === 'back' && urlAfter === url + '/'));
  assert.ok(result.events.some(({ action, urlAfter }) => action === 'forward' && urlAfter === url + '/second'));
  assert.ok(result.events.every(({ urlAfter }) => urlAfter.startsWith(url + '/')));
  assert.ok(result.events.some(({ outcome }) => outcome.kind === 'out_of_scope_history'));
});
