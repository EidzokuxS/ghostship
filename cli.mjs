#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runBench } from './lib/bench.mjs';
import { blockedVerdict, createVerdict, exitCode } from './lib/gate.mjs';
import { Blocker, escapeDashes, jsonLine, pathKey } from './lib/platform.mjs';
import { readRun, runStage, startRun } from './lib/run.mjs';

const str = { type: 'string' };
const many = { type: 'string', multiple: true };
const bool = { type: 'boolean' };
const run = { run: str };
export const COMMANDS = {
  start: { workspace: str, idea: str, repo: many, project: str, kit: str, profile: str, slug: str, workers: str,
    world: bool, loop: bool, 'no-kit': bool, 'max-orbits': str, 'require-lens': bool, vendor: str },
  status: { ...run, profile: str, reason: str },
  next: run,
  review: {
    prep: { ...run, model: str, 'mr-desc': str, delta: bool, prior: str, 'rebased-from': str, escalate: str,
      'force-system': bool, 'allow-large': bool },
    gate: { ...run, findings: many, filter: str, disposition: str },
  },
  qa: {
    prep: { ...run, risks: str, retest: str },
    gate: { ...run, results: str, risks: str, prev: str, escalate: bool },
  },
  verify: { ...run, 'qa-run': str, 'skip-qa': str, waiver: str, 'visual-approval': str },
  bench: {
    'build-corpus': { out: str },
    prepare: { manifest: str, out: str, arm: str, vendor: str, runs: str, split: str, cases: str, mode: str },
    anonymize: { trials: str, out: str, 'key-out': str, seed: str },
    score: { trials: str, out: str, 'blind-key': str, critic: many, baseline: str, 'require-critics': bool },
  },
  brief: { ...run, file: str, answer: str, authority: str },
  amend: { ...run, file: str, 'add-write': many, budget: str, reason: str, approve: bool },
  'build-gate': { ...run, slice: str, checkout: many, head: many, base: many },
  contract: { ...run, file: str, critic: str },
  plan: { ...run, file: str },
  world: {
    spec: { ...run, file: str, lens: many, approve: bool, reason: str },
    check: { ...run, observe: str, hypothesis: str, pivot: str, lens: many },
    reinject: run,
  },
  loop: {
    init: { ...run, file: str, answer: str, authority: str, lens: many, approve: bool, reason: str },
    ref: { ...run, id: str, file: str, topic: str, url: str, axis: str },
    orbit: { ...run, kind: str, hypothesis: str, pivot: str, observe: str, lens: many, ref: many },
    reinject: run,
  },
};

const usage = [
  'ghostship start --idea <file> --repo <id>=<absPath>@<baseRef> [--repo ...] [--workspace <dir>]',
  '                [--project <dir>] [--kit <dir>] [--profile quick|standard|critical] [--slug <name>] [--workers <n>]',
  '                [--world | --loop [--max-orbits <n>]] [--no-kit] [--require-lens] [--vendor <name>]',
  'ghostship status --run <absRunDir> [--profile <higher-profile> --reason <reason>]',
  'ghostship next --run <absRunDir>',
  'ghostship brief --run <absRunDir> (--file <file> | --answer <id>=<option> [--authority <note>])',
  'ghostship amend --run <absRunDir> (--file <file> | --add-write <repo:path|path> ... [--budget <lines>] --reason <text>) [--approve]',
  'ghostship contract --run <absRunDir> --file <file> [--critic <file>]',
  'ghostship plan --run <absRunDir> --file <file>',
  'ghostship world spec --run <absRunDir> --file <file> [--lens <file> ...] [--approve --reason <text>]',
  'ghostship world check --run <absRunDir> [--observe <file>] [--hypothesis <text>] [--pivot <text>] [--lens <file> ...]',
  'ghostship world reinject --run <absRunDir>',
  'ghostship loop init --run <absRunDir> (--file <file> | --answer <id>=<option> [--authority <note>]) [--lens <file> ...] [--approve --reason <text>]',
  'ghostship loop ref --run <absRunDir> --id <id> --file <file> --topic <text> [--url <url>] [--axis <id>]',
  'ghostship loop orbit --run <absRunDir> [--kind baseline|step|pivot] [--hypothesis <text>] [--pivot <reason>] [--observe <file>] [--lens <file> ...] [--ref <id> ...]',
  'ghostship loop reinject --run <absRunDir>',
  'ghostship build-gate --run <absRunDir> [--slice <id> [--checkout [repo=]<path>] [--head [repo=]<ref>] [--base [repo=]<ref>]]',
  'ghostship review prep --run <absRunDir> [--model <name>] [--mr-desc <file>] [--allow-large]',
  '                      [--delta [--prior <reviewDir>] [--escalate <reason>] [--force-system] | --rebased-from <reviewDir>]',
  'ghostship review gate --run <absRunDir> --findings <file> [--findings ...] [--filter <file>] [--disposition <file>]',
  'ghostship qa prep --run <absRunDir> [--risks <file>] [--retest <qa-final.json>]',
  'ghostship qa gate --run <absRunDir> --results <file> [--risks <file>] [--prev <qa-final.json>] [--escalate]',
  'ghostship verify --run <absRunDir> [--qa-run <qaDir> | --skip-qa <reason>] [--waiver <file>] [--visual-approval <file>]',
  'ghostship bench build-corpus --out <dir>',
  'ghostship bench prepare --manifest <file> --out <dir> --arm <name> [--vendor <name>] [--runs <K>]',
  '                        [--split train|heldout|all] [--cases <csv>] [--mode record-control|evaluate]',
  'ghostship bench anonymize --trials <file> --out <dir> [--key-out <file>] [--seed <hex>]',
  'ghostship bench score --trials <file> --out <dir> [--blind-key <file>] [--critic <file> ...] [--baseline <file>] [--require-critics]',
  'Every command accepts --json.',
].join('\n');

function required(values, name) {
  const value = values[name];
  if (!value || Array.isArray(value) && (!value.length || value.some((entry) => !entry.trim())) ||
      typeof value === 'string' && !value.trim()) {
    throw new Blocker('CLI_USAGE', 'Supply --' + name + '.');
  }
}

async function main() {
  const jsonMode = process.argv.includes('--json');
  const args = process.argv.slice(2).filter((arg) => arg !== '--json');
  const command = args.shift();
  let stage = command ?? 'cli';
  let values;
  let verdict;
  try {
    if (command === undefined || command === '--help') {
      if (args.length || (!command && jsonMode)) throw new Blocker('CLI_USAGE', 'Choose a command.');
      if (!jsonMode) { console.log(usage); return; }
      verdict = createVerdict({ stage: 'help', outcome: 'pass', next: usage.split('\n') });
    } else {
      if (!Object.hasOwn(COMMANDS, command)) throw new Blocker('CLI_USAGE', 'Unknown command: ' + command);
      let schema = COMMANDS[command];
      if (!Object.hasOwn(schema, 'run') && command !== 'start') {
        const action = args.shift();
        if (!Object.hasOwn(schema, action)) throw new Blocker('CLI_USAGE', 'Choose ' + command + ' action: ' + Object.keys(schema).join(', '));
        stage += '-' + action;
        schema = schema[action];
      }
      try { ({ values } = parseArgs({ args, options: schema })); }
      catch (error) { throw new Blocker('CLI_USAGE', error.message); }
      for (const [name, value] of Object.entries(values)) {
        if (typeof value !== 'boolean' && name !== 'workers' && !(stage === 'world-spec' && name === 'reason')) required(values, name);
      }
      if (command === 'start') {
        required(values, 'idea');
        verdict = await startRun(values);
      } else if (command === 'bench') {
        required(values, 'out');
        if (stage !== 'bench-build-corpus') required(values, stage === 'bench-prepare' ? 'manifest' : 'trials');
        if (stage === 'bench-prepare') required(values, 'arm');
        verdict = await runBench(stage, values);
      } else {
        required(values, 'run');
        if (['contract', 'plan', 'world-spec', 'loop-ref'].includes(stage)) required(values, 'file');
        if (stage === 'loop-ref') for (const name of ['id', 'topic']) required(values, name);
        if (stage === 'review-gate') required(values, 'findings');
        if (stage === 'qa-gate') required(values, 'results');
        verdict = ['status', 'next', 'world-reinject', 'loop-reinject'].includes(stage)
          ? await readRun(stage, values) : await runStage(stage, values);
      }
    }
  } catch (error) {
    verdict = blockedVerdict(error, { stage, run: values?.run ? resolve(values.run) : null });
  }
  if (jsonMode) process.stdout.write(jsonLine(verdict));
  else {
    const outcome = verdict.stale ? 'STALE' : verdict.outcome.toUpperCase();
    const label = verdict.engine?.slice ? stage + ' (slice ' + verdict.engine.slice + ')' : stage;
    const lines = [
      ...(stage === 'next' && !verdict.block && !verdict.stale ? [] : [label + ': ' + outcome + (verdict.run ? ' ' + verdict.run : '')]),
      ...(verdict.baseDrift ? ['Base ref has moved since start.'] : []),
      ...verdict.staleReasons, ...verdict.warnings,
      ...verdict.blockers.map(({ code, message }) => code + ': ' + message),
      ...(verdict.engine?.reinjectLines ?? []), ...verdict.next,
    ];
    if (lines.length) process.stdout.write(escapeDashes(lines.join('\n')) + '\n');
  }
  process.exitCode = exitCode(verdict);
}

if (process.argv[1] && pathKey(process.argv[1]) === pathKey(fileURLToPath(import.meta.url))) await main();
