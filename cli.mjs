#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { manageSkills } from './lib/install.mjs';
import { diffMetrics, diffSnapshots, strip, sweep } from './lib/sense.mjs';
import { fuzz } from './lib/fuzz.mjs';
import { statechart } from './lib/statechart.mjs';
import { scanSlop } from './lib/slop.mjs';

const help = [
  'Ghostship records evidence from a running surface.',
  '',
  'ghostship install [--dir DIR[,DIR]] [--force] [--dry-run] [--json]',
  'ghostship uninstall [--dir DIR[,DIR]] [--dry-run] [--json]',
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
  'ghostship sense fuzz --url <url> --out <dir>',
  '  [--steps 30] [--seed 1] [--viewport 1280x720] [--settle-ms 150] [--stall-ms 4000]',
  '  [--max-frames 16] [--allow-selector <css>] [--setup-script <file>] [--invariant-expr <js>]',
  '  Writes sheet.png and fuzz.json.',
  '',
  'Browser options: [--cwd <dir>] [--playwright <path>]',
  '',
  'ghostship sense diff <before.json> <after.json> [--ignore <path1,path2>] [--metrics] [--json]',
  'ghostship sense statechart <spec> --out <dir> [--config <file>] [--tlc <path>]',
  '  [--max-states 5000] [--diagram-states 40] [--json]',
  '  Writes statechart.mmd and statechart.json.',
  'ghostship sense slop [path] [--diff <range>] [--include-generated] [--json]',
].join('\n');

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const skillOptions = { dir: { ...string, multiple: true }, 'dry-run': boolean, json: boolean };
const browser = { url: string, out: string, cwd: string, playwright: string };
const commands = {
  strip: { ...browser, frames: string, interval: string, viewport: string, script: string,
    audio: boolean, 'fps-ms': string, 'wait-ms': string },
  sweep: { ...browser, keys: string, gap: string, gaps: string, dwell: string,
    'snapshot-expr': string, 'setup-script': string },
  fuzz: { ...browser, steps: string, seed: string, viewport: string, 'settle-ms': string, 'stall-ms': string,
    'max-frames': string, 'allow-selector': string, 'setup-script': string, 'invariant-expr': string },
  diff: { ignore: string, metrics: boolean, json: boolean },
  statechart: { out: string, config: string, tlc: string, 'max-states': string, 'diagram-states': string, json: boolean },
  slop: { diff: string, 'include-generated': boolean, json: boolean },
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

function viewport(value = '1280x720') {
  const size = value.split('x');
  if (size.length !== 2) throw new Error('--viewport requires WIDTHxHEIGHT.');
  return { width: integer(size[0], '--viewport', 1), height: integer(size[1], '--viewport', 1) };
}

async function changeSkills(command, args) {
  const options = command === 'install' ? { ...skillOptions, force: boolean } : skillOptions;
  const { values } = parseArgs({ args, options });
  const dirs = values.dir?.flatMap(csv);
  if (dirs && !dirs.length) throw new Error('--dir requires at least one skill directory.');
  const results = await manageSkills(command, { dirs, force: values.force, dryRun: values['dry-run'] });
  if (values.json) console.log(JSON.stringify(results, null, 2));
  else if (!results.length) console.log('No agent skill directories found. Use --dir to choose one.');
  else for (const { path, status, message } of results) {
    console.log(status + ' ' + path + (message ? ' (' + message + ')' : ''));
  }
  if (results.some(({ status }) => status === 'error' || status === 'skipped_unowned')) process.exitCode = 1;
}

async function main(args) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(help);
    return;
  }
  if (args[0] === 'install' || args[0] === 'uninstall') return changeSkills(args[0], args.slice(1));
  const [noun, verb, ...flags] = args;
  if (noun !== 'sense' || !Object.hasOwn(commands, verb)) throw new Error('See ghostship --help for commands.');
  const { values, positionals } = parseArgs({ args: flags, options: commands[verb],
    allowPositionals: ['diff', 'statechart', 'slop'].includes(verb) });
  if (verb === 'diff') {
    if (positionals.length !== 2) throw new Error('sense diff requires two JSON files.');
    const [before, after] = await Promise.all(positionals.map(async (file) => JSON.parse(await readFile(file, 'utf8'))));
    const ignore = csv(values.ignore ?? '');
    if (values.metrics) {
      const metrics = diffMetrics(before, after, { ignore });
      if (values.json) console.log(JSON.stringify(metrics, null, 2));
      else for (const { metric, before, after, delta, deltaPct } of metrics) {
        console.log(metric + '  ' + before + ' -> ' + after + '  delta ' + delta + '  deltaPct ' + deltaPct);
      }
      return;
    }
    const changes = diffSnapshots(before, after, { ignore });
    if (values.json) console.log(JSON.stringify(changes, null, 2));
    else for (const { path, kind, before, after } of changes) {
      const from = kind === 'added' ? '' : JSON.stringify(before);
      const to = kind === 'removed' ? '' : JSON.stringify(after);
      console.log(kind + ' ' + path + '  ' + from + ' -> ' + to);
    }
    return;
  }

  if (verb === 'statechart') {
    if (positionals.length !== 1 || !values.out) throw new Error('sense statechart requires one spec and --out.');
    const out = resolve(values.out);
    const result = await statechart(positionals[0], { out, config: values.config, tlc: values.tlc,
      maxStates: integer(values['max-states'] ?? '5000', '--max-states', 1),
      diagramStates: integer(values['diagram-states'] ?? '40', '--diagram-states', 1) });
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else console.log('Statechart evidence written to ' + out);
    if (result.toolError) {
      console.error(result.toolError);
      process.exitCode = 1;
    }
    return;
  }
  if (verb === 'slop') {
    if (positionals.length > 1) throw new Error('sense slop accepts at most one path.');
    const result = await scanSlop(positionals[0] ?? '.', { diff: values.diff, includeGenerated: values['include-generated'] });
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const { file, line, category, token, snippet } of result.hits) {
        console.log(file + ':' + line + ' ' + category + ' ' + token + '  ' + snippet);
      }
      for (const [category, count] of Object.entries(result.summary)) console.log(category + ' ' + count);
    }
    return;
  }

  if (!values.url || !values.out) throw new Error('sense ' + verb + ' requires --url and --out.');
  const cwd = resolve(values.cwd ?? '.');
  const options = { cwd, url: values.url, out: resolve(cwd, values.out), playwright: values.playwright };
  const setupScript = values['setup-script'] && resolve(cwd, values['setup-script']);
  if (verb === 'strip') {
    return strip({ ...options, viewport: viewport(values.viewport),
      frames: integer(values.frames ?? '8', '--frames', 1), interval: integer(values.interval ?? '200', '--interval'),
      audio: Boolean(values.audio), fpsMs: integer(values['fps-ms'] ?? '1200', '--fps-ms'),
      waitMs: integer(values['wait-ms'] ?? '800', '--wait-ms'), script: values.script && resolve(cwd, values.script) });
  }
  if (verb === 'fuzz') {
    return fuzz({ ...options, viewport: viewport(values.viewport), setupScript,
      steps: integer(values.steps ?? '30', '--steps'), seed: integer(values.seed ?? '1', '--seed'),
      settleMs: integer(values['settle-ms'] ?? '150', '--settle-ms'),
      stallMs: integer(values['stall-ms'] ?? '4000', '--stall-ms'),
      maxFrames: integer(values['max-frames'] ?? '16', '--max-frames', 2),
      allowSelector: values['allow-selector'], invariantExpr: values['invariant-expr'] });
  }

  const keys = csv(values.keys ?? 'Escape,KeyE');
  if (values.gap && values.gaps) throw new Error('Choose --gap or --gaps.');
  const gaps = csv(values.gaps ?? values.gap ?? '250').map((gap) => integer(gap, '--gap'));
  if (!keys.length || !gaps.length) throw new Error('Provide at least one key and one gap.');
  return sweep({ ...options, keys, gaps, dwell: integer(values.dwell ?? '2000', '--dwell'),
    snapshotExpr: values['snapshot-expr'], setupScript });
}

try { await main(process.argv.slice(2)); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
