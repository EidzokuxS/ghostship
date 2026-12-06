import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, killTree, pathKey, resolvePlaywright, runCommand, writeAtomic } from '../lib/platform.mjs';

test('killTree terminates a child and closes a live socket owned by its descendant', { timeout: 8000 }, async (t) => {
  const descendant = [
    "const server = require('node:net').createServer(() => {});",
    "server.listen(0, '127.0.0.1', () => process.send(server.address().port));",
  ].join('\n');
  const parent = [
    "const { fork } = require('node:child_process');",
    "const child = fork('-e', [process.argv[1]], { execArgv: [] });",
    "child.on('message', (port) => process.stdout.write(String(port)));",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', parent, descendant], { windowsHide: true });
  t.after(() => killTree(child));
  const [port] = await once(child.stdout, 'data');
  const socket = createConnection({ port: Number(port), host: '127.0.0.1' });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  let socketError;
  socket.on('error', (error) => { socketError = error; });
  const ended = Promise.all([once(child, 'exit'), new Promise((done) => socket.once('close', done))]);
  await killTree(child);
  await ended;
  assert.ok(!socketError || socketError.code === 'ECONNRESET');
  assert.ok(child.signalCode || child.exitCode !== 0);
});

test('runCommand returns output and reports reaching its timeout', async () => {
  const result = await runCommand([process.execPath, '-e', "process.stdout.write('hello')"]);
  assert.deepEqual(result, { stdout: 'hello', stderr: '', exitCode: 0, signal: null, timedOut: false, error: null });
  const timed = await runCommand([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 200 });
  assert.equal(timed.timedOut, true);
  assert.ok(timed.signal || timed.exitCode !== 0);
});

test('writeAtomic replaces a byte-for-byte artifact and leaves no temporary file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ghostship-atomic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'captures');
  await ensureDir(dir);
  const file = join(dir, 'sheet.png');
  await writeAtomic(file, 'previous');
  const bytes = Buffer.from([0x89, 0xff, 0x0d, 0x0a]);
  await writeAtomic(file, bytes);
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(await readdir(dir), ['sheet.png']);
  assert.equal(pathKey(join(dir, '..', 'captures', 'sheet.png')), pathKey(file));
});

test('resolvePlaywright honors explicit and environment paths and searches ancestors', async (t) => {
  const old = process.env.GHOSTSHIP_PLAYWRIGHT;
  t.after(() => {
    if (old === undefined) delete process.env.GHOSTSHIP_PLAYWRIGHT;
    else process.env.GHOSTSHIP_PLAYWRIGHT = old;
  });
  const root = await mkdtemp(join(tmpdir(), 'ghostship-browser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'app', 'dist');
  const modules = join(root, 'node_modules');
  const core = join(modules, 'playwright-core');
  const full = join(root, 'local browser', 'playwright');
  await Promise.all([target, core, full].map(ensureDir));
  await writeFile(join(core, 'index.js'), 'module.exports = { chromium: "core" }');
  await writeFile(join(full, 'index.js'), 'module.exports = { chromium: "full" }');

  delete process.env.GHOSTSHIP_PLAYWRIGHT;
  assert.equal((await resolvePlaywright({ cwd: target })).chromium, 'core');
  assert.equal((await resolvePlaywright({ cwd: root, playwright: 'node_modules' })).chromium, 'core');
  process.env.GHOSTSHIP_PLAYWRIGHT = full;
  assert.equal((await resolvePlaywright({ cwd: target })).chromium, 'full');
  assert.equal((await resolvePlaywright({ cwd: target, playwright: join(core, 'index.js') })).chromium, 'core');
});
