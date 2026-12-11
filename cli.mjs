#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ensureDir } from './lib/platform.mjs';
import { manageSkills } from './lib/install.mjs';
import { calibrateDataset, DEFAULT_DECISION_MODEL, scoreCase } from './lib/eval.mjs';
import { runPostCompactHook, runStopHook } from './lib/hook.mjs';
import { findActiveMaps, formatMapRecencyBlock, loadCompletenessMap } from './lib/map.mjs';
import { listSkills, pruneSkills, removeSkill, rollbackSkill, saveSkill, showSkill } from './lib/skills.mjs';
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
  'ghostship skill list [--tag <tag>] [--query <text>] [--dir <path>] [--json]',
  'ghostship skill show <name> [--no-track] [--dir <path>] [--json]',
  'ghostship skill save <name> [--description <text>] [--tags a,b] [--file <path> | --body <text>] [--dir <path>] [--json]',
  'ghostship skill rollback <name> [--version <id>] [--dir <path>] [--json]',
  'ghostship skill prune [--days 30] [--min-uses 0] [--apply] [--dir <path>] [--json]',
  'ghostship skill remove <name> [--purge] [--dir <path>] [--json]',
  '',
  'ghostship map status [file] [--project <name>] [--worlds-dir <path>] [--all] [--json]',
  '',
  'ghostship hook post-compact --host <antigravity|claude|codex> [--worlds-dir <path>]',
  'ghostship hook stop --host <antigravity|claude|codex> [--worlds-dir <path>]',
  '',
  'ghostship eval calibrate <dataset.jsonl> [--threshold 0.55] [--holdout 0.35] [--model gpt-6-luna] [--json]',
  'ghostship eval check --ask <text> [--file <path> | --text <text>] [--threshold 0.55] [--json]',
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

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function runSkillCommand(args) {
  const [verb, ...rest] = args;
  const common = { dir: string, json: boolean };
  const skillSpecs = {
    list: { ...common, tag: string, query: string },
    show: { ...common, 'no-track': boolean },
    save: { ...common, description: string, tags: string, file: string, body: string },
    rollback: { ...common, version: string },
    prune: { ...common, days: string, 'min-uses': string, apply: boolean },
    remove: { ...common, purge: boolean },
  };
  if (!verb || !Object.hasOwn(skillSpecs, verb)) {
    throw new Error('See ghostship --help for skill commands.');
  }
  const { values, positionals } = parseArgs({
    args: rest,
    options: skillSpecs[verb],
    allowPositionals: ['show', 'save', 'rollback', 'remove'].includes(verb),
  });
  const dir = values.dir && resolve(values.dir);

  if (verb === 'list') {
    const items = await listSkills({ dir, tag: values.tag, query: values.query });
    if (values.json) console.log(JSON.stringify(items, null, 2));
    else if (!items.length) console.log('No procedural skills found.');
    else for (const item of items) {
      const tags = item.tags.length ? ' [' + item.tags.join(', ') + ']' : '';
      console.log(item.name + tags + '  uses:' + item.uses + '  ' + item.description);
    }
    return;
  }

  if (verb === 'prune') {
    const items = await pruneSkills({
      dir,
      days: integer(values.days ?? '30', '--days', 0),
      minUses: integer(values['min-uses'] ?? '0', '--min-uses', 0),
      apply: Boolean(values.apply),
    });
    if (values.json) console.log(JSON.stringify(items, null, 2));
    else if (!items.length) console.log('No stale procedural skills found.');
    else for (const item of items) {
      console.log(item.status + ' ' + item.name + ' (uses:' + item.uses + ', age:' + item.ageDays + 'd)');
    }
    return;
  }

  if (positionals.length !== 1) throw new Error('skill ' + verb + ' requires one skill name.');
  const name = positionals[0];

  if (verb === 'show') {
    const result = await showSkill(name, { dir, track: !values['no-track'] });
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else process.stdout.write(result.raw.endsWith('\n') ? result.raw : result.raw + '\n');
    return;
  }

  if (verb === 'save') {
    if (values.file && values.body !== undefined) throw new Error('Choose --file or --body.');
    let body = values.body;
    if (values.file) body = await readFile(resolve(values.file), 'utf8');
    else if (body === undefined && !process.stdin.isTTY) {
      const stdinText = await readStdinText();
      if (stdinText.trim()) body = stdinText;
    }
    const result = await saveSkill(name, { dir, description: values.description, tags: values.tags, body });
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.status + ' ' + result.name + ' ' + result.path);
    return;
  }

  if (verb === 'rollback') {
    const result = await rollbackSkill(name, { dir, version: values.version });
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.status + ' ' + result.name + ' -> ' + result.restoredVersion);
    return;
  }

  const result = await removeSkill(name, { dir, purge: Boolean(values.purge) });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else console.log(result.status + ' ' + result.name + (result.archivedTo ? ' -> ' + result.archivedTo : ''));
}

async function runMapCommand(args) {
  const [verb, ...rest] = args;
  if (verb !== 'status') throw new Error('See ghostship --help for map commands.');
  const { values, positionals } = parseArgs({
    args: rest,
    options: { project: string, 'worlds-dir': string, all: boolean, json: boolean },
    allowPositionals: true,
  });

  let maps = [];
  if (positionals.length === 1) {
    maps = [await loadCompletenessMap(positionals[0])];
  } else if (positionals.length > 1) {
    throw new Error('map status accepts at most one map file path.');
  } else {
    maps = await findActiveMaps({
      ...(values['worlds-dir'] ? { worldsDir: resolve(values['worlds-dir']) } : {}),
      projectName: values.project ?? null,
      maxAgeHours: values.all || values.project ? Infinity : 72,
      limit: values.all ? Infinity : 10,
      onlyUnresolved: !values.all,
    });
  }

  if (values.json) {
    console.log(JSON.stringify(maps, null, 2));
  } else if (!maps.length) {
    console.log('No active completeness maps found.');
  } else {
    console.log(maps.map((map) => formatMapRecencyBlock(map, { maxItems: 50, maxChars: 12000 })).join('\n\n'));
  }

  if (maps.some((m) => m.counts.invalidParents > 0)) {
    process.exitCode = 1;
  }
}

async function runHookCommand(args) {
  const [name, ...rest] = args;
  if (name !== 'post-compact' && name !== 'stop') throw new Error('See ghostship --help for hook commands.');
  const { values } = parseArgs({
    args: rest,
    options: { host: string, 'worlds-dir': string, 'state-dir': string },
  });
  const host = values.host ?? 'antigravity';
  let payload = {};
  if (!process.stdin.isTTY) {
    const raw = await readStdinText();
    if (raw.trim()) {
      try { payload = JSON.parse(raw); } catch { payload = {}; }
    }
  }
  const commonOpts = {
    host,
    ...(values['worlds-dir'] ? { worldsDir: resolve(values['worlds-dir']) } : {}),
    ...(values['state-dir'] ? { stateDir: resolve(values['state-dir']) } : {}),
  };
  if (commonOpts.stateDir) await ensureDir(commonOpts.stateDir);
  const output = name === 'stop'
    ? await runStopHook(payload, commonOpts)
    : await runPostCompactHook(payload, commonOpts);
  process.stdout.write(JSON.stringify(output) + '\n');
}

async function runEvalCommand(args) {
  const [verb, ...rest] = args;
  if (verb === 'calibrate') {
    const { values, positionals } = parseArgs({
      args: rest,
      options: { threshold: string, holdout: string, model: string, json: boolean },
      allowPositionals: true,
    });
    if (positionals.length !== 1) throw new Error('eval calibrate requires one JSONL dataset path.');
    const threshold = values.threshold ? Number(values.threshold) : 0.55;
    const holdoutRatio = values.holdout ? Number(values.holdout) : 0.35;
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error('--threshold must be between 0 and 1.');
    if (!Number.isFinite(holdoutRatio) || holdoutRatio < 0 || holdoutRatio >= 1) throw new Error('--holdout must be in [0, 1).');
    const result = await calibrateDataset(resolve(positionals[0]), {
      threshold,
      holdoutRatio,
      model: values.model ?? DEFAULT_DECISION_MODEL,
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const fmt = (m) => `acc=${(m.accuracy * 100).toFixed(1)}% prec=${(m.precision * 100).toFixed(1)}% rec=${(m.recall * 100).toFixed(1)}% f1=${(m.f1 * 100).toFixed(1)}% (tp=${m.tp} fp=${m.fp} tn=${m.tn} fn=${m.fn})`;
    console.log(`Dataset SHA256: ${result.sha256}`);
    console.log(`Overall (${result.counts.total}): ${fmt(result.overall)}`);
    console.log(`Train   (${result.counts.train}): ${fmt(result.train)}`);
    console.log(`Holdout (${result.counts.holdout}): ${fmt(result.holdout)}`);
    if (result.disagreements.length) {
      console.log(`Disagreements (${result.disagreements.length}):`);
      for (const d of result.disagreements) {
        console.log(`  ${d.id} actual=${d.label} pred=${d.predicted} verdict=${d.verdict} prob=${d.defectProb} det=${d.deterministicHits.join(',') || '-'} | ${d.thread_title}`);
      }
    }
    return;
  }
  if (verb === 'check') {
    const { values } = parseArgs({
      args: rest,
      options: { ask: string, file: string, text: string, threshold: string, model: string, json: boolean },
    });
    const threshold = values.threshold ? Number(values.threshold) : 0.55;
    let outputText = values.text;
    if (values.file) outputText = await readFile(resolve(values.file), 'utf8');
    else if (outputText === undefined && !process.stdin.isTTY) outputText = await readStdinText();
    if (!outputText?.trim()) throw new Error('eval check requires --file, --text, or stdin.');
    const result = await scoreCase(
      { id: 'check', label: 'unknown', prior_user_ask: values.ask ?? '', assistant_output: outputText },
      { threshold, model: values.model ?? DEFAULT_DECISION_MODEL },
    );
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`${result.predicted} verdict=${result.verdict} prob=${result.defectProb} det=${result.deterministicHits.join(',') || '-'}`);
    if (result.predicted === 'fail') process.exitCode = 1;
    return;
  }
  throw new Error('See ghostship --help for eval commands.');
}

async function main(args) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(help);
    return;
  }
  if (args[0] === 'install' || args[0] === 'uninstall') return changeSkills(args[0], args.slice(1));
  if (args[0] === 'skill') return runSkillCommand(args.slice(1));
  if (args[0] === 'map') return runMapCommand(args.slice(1));
  if (args[0] === 'hook') return runHookCommand(args.slice(1));
  if (args[0] === 'eval') return runEvalCommand(args.slice(1));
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
