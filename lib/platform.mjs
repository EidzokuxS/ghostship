import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readlinkSync, realpathSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';

export async function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise((done) => execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true }, (error) => {
        if (error) child.kill('SIGKILL');
        done();
      }));
    return;
  }
  const listing = await new Promise((done) => execFile('ps', ['-axo', 'pid=,ppid='],
    (error, stdout) => done(error ? '' : stdout)));
  const pairs = listing.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  function kill(pid) {
    for (const [descendant, parent] of pairs) if (parent === pid && descendant > 1) kill(descendant);
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  if (child.exitCode === null && child.signalCode === null) kill(child.pid);
}

export function runCommand([file, ...args], { cwd, env, input, timeoutMs = 60_000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Timeout must be a positive, bounded number of milliseconds.');
  }
  return new Promise((done) => {
    let termination;
    const child = execFile(file, args, { cwd, env: { ...process.env, ...env }, windowsHide: true },
      async (error, stdout, stderr) => {
        clearTimeout(timer);
        const terminationError = await termination;
        done({ stdout, stderr, exitCode: child.exitCode, signal: child.signalCode,
          timedOut: Boolean(termination), error: terminationError ?? error?.code ?? null });
      });
    const timer = setTimeout(() => {
      termination = killTree(child).catch((error) => error.code ?? error.message);
    }, timeoutMs);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export const ensureDir = (dir) => mkdir(dir, { recursive: true });

export const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 2) + '\n');

export async function writeAtomic(file, contents) {
  const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx');
  try {
    try { await handle.writeFile(contents); } finally { await handle.close(); }
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export function pathKey(file) {
  const seen = new Set();
  function resolveAliases(path) {
    try { return realpathSync.native(path); } catch {}
    const parent = dirname(path);
    if (parent === path || seen.has(path)) return path;
    seen.add(path);
    const entry = join(resolveAliases(parent), basename(path));
    let target;
    try { target = readlinkSync(entry); } catch { return entry; }
    return resolveAliases(resolve(dirname(entry), target));
  }
  const absolute = resolveAliases(resolve(file));
  return process.platform === 'win32' ? absolute.replaceAll('\\', '/').toLowerCase() : absolute;
}

export async function resolvePlaywright({ playwright, cwd = process.cwd() } = {}) {
  const explicit = playwright ?? process.env.GHOSTSHIP_PLAYWRIGHT;
  const sandbox = explicit ? resolve(cwd, explicit) : resolve(cwd);
  const require = createRequire(join(sandbox, 'package.json'));
  const candidates = explicit
    ? [sandbox, join(sandbox, 'playwright-core'), join(sandbox, 'playwright'), 'playwright-core', 'playwright']
    : ['playwright-core', 'playwright'];
  for (const candidate of candidates) {
    let entry;
    try { entry = require.resolve(candidate); } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      continue;
    }
    const module = require(entry);
    const api = module.default ?? module;
    if (api.chromium) return api;
  }
  const location = explicit ? `at ${sandbox}` : `from ${sandbox}`;
  throw new Error(`Could not find playwright-core or playwright ${location}. Use --playwright or GHOSTSHIP_PLAYWRIGHT.`);
}
