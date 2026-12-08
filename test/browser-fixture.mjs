import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withBrowser } from '../lib/browser.mjs';
import { resolvePlaywright } from '../lib/platform.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
export const runCli = (...args) => promisify(execFile)(process.execPath, [cli, ...args]);
export const jsonAt = async (dir, file) => JSON.parse(await readFile(join(dir, file), 'utf8'));

export async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function browserAvailable(t) {
  try { await resolvePlaywright(); } catch (error) {
    if (process.env.GHOSTSHIP_PLAYWRIGHT || !error.message.startsWith('Could not find playwright-core or playwright ')) throw error;
    t.skip('Playwright package is absent.');
    return false;
  }
  return true;
}

export async function serve(t, handle) {
  const server = createServer(handle);
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  t.after(() => new Promise((done) => {
    server.close(done);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

export function html(response, contents) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end('<!doctype html>' + contents);
}

export async function decodeSheets(dirs) {
  const files = await Promise.all(dirs.map((dir) => readFile(join(dir, 'sheet.png'), 'base64')));
  return withBrowser({}, async (browser) => {
    const page = await browser.newPage();
    return page.evaluate(async (images) => {
      const sizes = [];
      for (const png of images) {
        const image = new Image();
        image.src = 'data:image/png;base64,' + png;
        await image.decode();
        sizes.push([image.naturalWidth, image.naturalHeight]);
      }
      return sizes;
    }, files);
  });
}
