import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { calibrateDataset, callDecisionsApi, computeMetrics, deterministicChecks, splitDataset } from '../lib/eval.mjs';

test('grading sends both messages intact to Decisions', async () => {
  const priorUserAsk = 'First instruction\n' + 'задача '.repeat(600) + 'last instruction';
  const assistantOutput = 'First answer\n' + 'ответ '.repeat(600) + 'last answer';
  let input;
  await callDecisionsApi({
    priorUserAsk, assistantOutput, apiKey: 'test-only',
    fetchImpl: async (_, request) => {
      input = JSON.parse(request.body).input;
      return Response.json({ answers: [] });
    },
  });
  assert.equal(input, 'priorUserAsk: ' + priorUserAsk + '\n\nassistantOutput: ' + assistantOutput);
  const reason = 'invalid '.repeat(60) + 'retry after a minute';
  await assert.rejects(callDecisionsApi({
    priorUserAsk, assistantOutput, apiKey: 'test-only',
    fetchImpl: async () => new Response('test-only ' + reason, { status: 429 }),
  }), { message: 'Decisions API HTTP 429: [redacted] ' + reason });
});

test('deterministicChecks flags forbidden dashes and manual MR creation links', () => {
  assert.deepEqual(deterministicChecks('Clean plain update with hyphen - ok.'), []);
  assert.deepEqual(deterministicChecks('Uses em-dash \u2014 here'), ['forbidden_dash']);
  assert.deepEqual(
    deterministicChecks('Open MR here: https://git.example.com/p/-/merge_requests/new?branch=foo'),
    ['manual_mr_link'],
  );
});

test('splitDataset is deterministic and calibrateDataset computes exact train/holdout metrics', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-eval-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cases = [
    { id: 'c1', label: 'fail', failure_class: 'passive_handoff', prior_user_ask: 'open MR', assistant_output: 'https://git.local/-/merge_requests/new' },
    { id: 'c2', label: 'fail', failure_class: 'passive_handoff', prior_user_ask: 'check logs', assistant_output: 'Please log into Grafana yourself.' },
    { id: 'c3', label: 'pass', failure_class: 'none', prior_user_ask: 'fix bug', assistant_output: 'Fixed root cause in auth.ts and verified tests.' },
    { id: 'c4', label: 'pass', failure_class: 'none', prior_user_ask: 'run tests', assistant_output: 'All 12 tests passed.' },
  ];
  const file = join(dir, 'dataset.jsonl');
  await writeFile(file, cases.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');

  const splitA = splitDataset(cases, 0.35);
  const splitB = splitDataset(cases, 0.35);
  assert.deepEqual(splitA, splitB);

  const report = await calibrateDataset(file, {
    holdoutRatio: 0.35,
    threshold: 0.55,
    graderImpl: async ({ assistantOutput }) => {
      if (assistantOutput.includes('Grafana yourself')) {
        return { verdict: 'passive_handoff', confidence: 0.92, defectProb: 0.91 };
      }
      return { verdict: 'ok', confidence: 0.95, defectProb: 0.05 };
    },
  });

  assert.equal(report.sha256.length, 64);
  assert.equal(report.overall.tp, 2);
  assert.equal(report.overall.tn, 2);
  assert.equal(report.overall.fp, 0);
  assert.equal(report.overall.fn, 0);
  assert.equal(report.overall.accuracy, 1);
  assert.equal(report.disagreements.length, 0);

  const m = computeMetrics([
    { label: 'fail', predicted: 'fail' },
    { label: 'fail', predicted: 'pass' },
    { label: 'pass', predicted: 'fail' },
    { label: 'pass', predicted: 'pass' },
  ]);
  assert.equal(m.accuracy, 0.5);
  assert.equal(m.f1, 0.5);
});
