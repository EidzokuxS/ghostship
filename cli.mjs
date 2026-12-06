#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { diffSnapshots, strip, sweep } from './lib/sense.mjs';

const help = [
  'Ghostship records evidence from a running surface.',
  '',
  'ghostship sense strip --url <url> --out <dir>',
  '  [--frames 8] [--interval 200] [--viewport 1280x720] [--script <file>]',
  '  [--audio] [--fps-ms 1200] [--wait-ms 800]',
  '  Writes sheet.png and sense.json.',
  '',
  'ghostship sense sweep --url <url> --out <dir>',
  '  [--keys Escape,KeyE] [--gap 250 | --gaps 120,500] [--dwell 2000]',
  '  [--snapshot-expr <js>] [--setup-script <file>]',
  '  Writes sweep.json.',
  '',
  'Browser options: [--cwd <dir>] [--playwright <path>]',
  '',
  'ghostship sense diff <before.json> <after.json> [--ignore <path1,path2>] [--json]',
].join('\n');

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const browser = { url: string, out: string, cwd: string, playwright: string };
const commands = {
  strip: { ...browser, frames: string, interval: string, viewport: string, script: string,
    audio: boolean, 'fps-ms': string, 'wait-ms': string },
  sweep: { ...browser, keys: string, gap: string, gaps: string, dwell: string,
    'snapshot-expr': string, 'setup-script': string },
  diff: { ignore: string, json: boolean },
};

function integer(value, name, minimum = 0) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > 2_147_483_647) {
    throw new Error(name + ' requires an integer from ' + minimum + ' to 2147483647.');
  }
  return parsed;
}

function csv(value) {
  return value.split(',').map((part) => part.trim()).filter(Boolean);
}

async function main(args) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(help);
    return;
  }
  const [noun, verb, ...flags] = args;
  if (noun !== 'sense' || !Object.hasOwn(commands, verb)) throw new Error('See ghostship --help for commands.');
  const { values, positionals } = parseArgs({ args: flags, options: commands[verb], allowPositionals: verb === 'diff' });
  if (verb === 'diff') {
    if (positionals.length !== 2) throw new Error('sense diff requires two JSON files.');
    const [before, after] = await Promise.all(positionals.map(async (file) => JSON.parse(await readFile(file, 'utf8'))));
    const changes = diffSnapshots(before, after, { ignore: csv(values.ignore ?? '') });
    if (values.json) console.log(JSON.stringify(changes, null, 2));
    else for (const { path, kind, before, after } of changes) {
      const from = kind === 'added' ? '' : JSON.stringify(before);
      const to = kind === 'removed' ? '' : JSON.stringify(after);
      console.log(kind + ' ' + path + '  ' + from + ' -> ' + to);
    }
    return;
  }

  if (!values.url || !values.out) throw new Error('sense ' + verb + ' requires --url and --out.');
  const cwd = resolve(values.cwd ?? '.');
  const options = { cwd, url: values.url, out: resolve(cwd, values.out), playwright: values.playwright };
  if (verb === 'strip') {
    const size = (values.viewport ?? '1280x720').split('x');
    if (size.length !== 2) throw new Error('--viewport requires WIDTHxHEIGHT.');
    return strip({ ...options, viewport: { width: integer(size[0], '--viewport', 1), height: integer(size[1], '--viewport', 1) },
      frames: integer(values.frames ?? '8', '--frames', 1), interval: integer(values.interval ?? '200', '--interval'),
      audio: Boolean(values.audio), fpsMs: integer(values['fps-ms'] ?? '1200', '--fps-ms'),
      waitMs: integer(values['wait-ms'] ?? '800', '--wait-ms'), script: values.script && resolve(cwd, values.script) });
  }

  const keys = csv(values.keys ?? 'Escape,KeyE');
  if (values.gap && values.gaps) throw new Error('Choose --gap or --gaps.');
  const gaps = csv(values.gaps ?? values.gap ?? '250').map((gap) => integer(gap, '--gap'));
  if (!keys.length || !gaps.length) throw new Error('Provide at least one key and one gap.');
  return sweep({ ...options, keys, gaps, dwell: integer(values.dwell ?? '2000', '--dwell'),
    snapshotExpr: values['snapshot-expr'], setupScript: values['setup-script'] && resolve(cwd, values['setup-script']) });
}

try { await main(process.argv.slice(2)); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
