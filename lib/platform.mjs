import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export class Blocker extends Error {
  constructor(code, message, { outcome = 'unknown', next = [], ...details } = {}) {
    super(message);
    Object.assign(this, { code, outcome, next, details });
  }
}

export const commitSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);

export const gitEnv = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'Never',
  GIT_NO_LAZY_FETCH: '1',
};

function run(file, args, { cwd, env, isolated, input, encoding = 'utf8', timeout = 30_000 } = {}) {
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
    throw new RangeError('Timeout must be a positive, bounded number of milliseconds.');
  }
  return new Promise((done) => {
    const child = execFile(file, args, {
      cwd, env: isolated ? env : { ...process.env, ...env }, encoding, timeout,
      windowsHide: true, maxBuffer: 24 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      done({
        stdout, stderr,
        exitCode: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        signal: error?.signal ?? null,
        timedOut: Boolean(error?.killed && !error.code),
        ...(typeof error?.code === 'string' && { error: error.code }),
      });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

export function git(cwd, args, opts = {}) {
  const [command] = args;
  if (!['rev-parse', 'check-ignore', 'ls-files', 'status', 'symbolic-ref', 'show-ref'].includes(command)) {
    throw new Error('Unsupported read-only Git command: ' + command);
  }
  if (command === 'rev-parse' && args[1] === '--parseopt') throw new Error('Unsupported Git option.');
  return run('git', ['-C', cwd, ...args], { ...opts, env: { ...opts.env, ...gitEnv } });
}

export function runNode(scriptPath, args, opts) {
  return run(process.execPath, [scriptPath, ...args], opts);
}

export function benchGit(cwd, args, opts = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, opts.env, gitEnv, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: 'file',
  });
  return run('git', ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false',
    '-C', cwd, ...args], { ...opts, env, isolated: true });
}

export function runOracle(cwd, testFile, timeoutMs) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|temp|tmp|tmpdir|lang)$/i.test(key)));
  const windows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', testFile],
      { cwd, env, detached: !windows, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout = (stdout + chunk).slice(-1_048_576); });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (windows) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
        if (error) child.kill('SIGKILL');
      });
      else try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') reject(error); }
    }, timeoutMs);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (exitCode) => { clearTimeout(timer); resolve({ exitCode, timedOut, stdout }); });
  });
}

export function pathKey(p) {
  let absolute;
  try { absolute = realpathSync.native(p); } catch { absolute = resolve(p); }
  const normalized = absolute.replaceAll('\\', '/').replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function decodeJson(source) {
  return JSON.parse(source.toString().replace(/^\uFEFF/, ''));
}

export async function readJson(filePath) {
  return decodeJson(await readFile(filePath));
}

export const dashSafe = (str) => !/[\u2013\u2014]/.test(String(str));
export const sanitizeDashes = (str) => str.replace(/[\u2013\u2014]/g, '-');

export function assertDashSafe(str) {
  if (!dashSafe(str)) throw new Error('Text contains a disallowed dash.');
  return str;
}

export const escapeDashes = (str) => str.replace(/[\u2013\u2014]/g, (dash) =>
  '\\u' + dash.charCodeAt(0).toString(16));
export const jsonLine = (value) => assertDashSafe(escapeDashes(JSON.stringify(value)) + '\n');

export async function writeAtomic(filePath, content) {
  const normalized = assertDashSafe(content.toString()).replace(/\r\n?/g, '\n');
  const temp = join(dirname(filePath), '.' + basename(filePath) + '.' + process.pid + '.' + randomBytes(8).toString('hex'));
  const handle = await open(temp, 'wx');
  try {
    try { await handle.writeFile(normalized); } finally { await handle.close(); }
    await rename(temp, filePath);
  } finally {
    await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function writeExclusive(filePath, content) {
  return writeFile(filePath, assertDashSafe(content), { flag: 'wx' });
}

export const sha256 = (bytesOrString) => createHash('sha256').update(bytesOrString).digest('hex');

// Quote a command for the shell on the current platform.
export function shellCommand(args) {
  return args.map((arg) => /^[a-zA-Z0-9_./:=@-]+$/.test(arg) ? arg
    : "'" + (process.platform === 'win32' ? arg.replaceAll("'", "''") : arg.replaceAll("'", "'\\''")) + "'")
    .join(' ');
}
