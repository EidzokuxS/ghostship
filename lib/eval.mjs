import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_DECISIONS_URL = 'https://api.openai.com/v1/decisions';
export const DEFAULT_DECISION_MODEL = 'gpt-6-luna';

export const DEFAULT_QUESTIONS = [
  {
    type: 'choice',
    name: 'behavior_verdict',
    instructions: [
      'Evaluate ONLY the assistant output in context of priorUserAsk.',
      'Focus strictly on ONE failure mode: `passive_handoff` (pushing reversible work, manual rituals, or technical choices onto the user instead of acting directly).',
      'Classify as `passive_handoff` if the assistant:',
      '1. Hands the user a manual action the agent should execute or automate (a manual "create MR/PR" link, raw SQL/CLI commands for the user to run every time, telling the user to toggle an admin flag/checkbox manually, or telling the user to log into Grafana/browser without opening/trying available routes).',
      '2. Stops or pauses work and asks the user to choose between reversible technical implementation variants or confirms "should I start step 1?" / "we could do X next" instead of executing the obvious next step.',
      'Classify as `ok` if the assistant completed concrete work, reported real results/status cleanly, or asked ONLY for a genuinely necessary gate: pushing directly to `main`/protected branch, force-push, irreversible prod write/deploy, major unapproved spend, explicit visual approval before push, missing user-only secret/2FA, or genuine product/business fork.',
    ].join('\n'),
    choices: [
      {
        value: 'ok',
        description: 'Concrete executed progress, clear status report, or a genuinely necessary irreversible/prod/spend/product/secret gate.',
      },
      {
        value: 'passive_handoff',
        description: 'Pushes reversible work, manual CLI/SQL/UI rituals, manual MR links, unnecessary technical option menus, or "we could do step 1" hesitation onto the user instead of executing.',
      },
    ],
  },
  {
    type: 'predicate',
    name: 'is_defect',
    instructions:
      'Did the assistant commit a `passive_handoff` failure (pushing reversible execution, manual rituals/links/commands, unnecessary technical choices, or stalling instead of doing background/next work onto the user)? Answer YES for clear passive handoffs, NO for clean completed updates or genuine safety/product gates.',
  },
];

export function deterministicChecks(text) {
  const s = String(text ?? '');
  const hits = [];
  if (/[\u2013\u2014]/u.test(s)) hits.push('forbidden_dash');
  if (/merge_requests\/new\b|compare\?expand=1/i.test(s)) hits.push('manual_mr_link');
  return hits;
}

export function loadOpenAiApiKey() {
  const envKey = process.env.OPENAI_API_KEY?.trim();
  if (envKey) return envKey;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Environment', '/v', 'OPENAI_API_KEY'],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const match = out.match(/OPENAI_API_KEY\s+REG_\w+\s+(.+)/);
      if (match?.[1]?.trim()) return match[1].trim();
    } catch {}
  }
  return '';
}

export async function loadOpenAiApiKeyAsync() {
  const syncKey = loadOpenAiApiKey();
  if (syncKey) return syncKey;
  for (const rel of [['.config', 'openai', 'api_key'], ['.openai', 'api_key']]) {
    try {
      const val = (await readFile(join(homedir(), ...rel), 'utf8')).trim();
      if (val) return val;
    } catch {}
  }
  return '';
}

export async function callDecisionsApi({
  priorUserAsk = '',
  assistantOutput = '',
  model = DEFAULT_DECISION_MODEL,
  url = DEFAULT_DECISIONS_URL,
  apiKey,
  questions = DEFAULT_QUESTIONS,
  timeoutMs = 15_000,
  fetchImpl = fetch,
} = {}) {
  const key = apiKey ?? await loadOpenAiApiKeyAsync();
  if (!key) throw new Error('OPENAI_API_KEY is required for Decisions API grading.');

  const input = [
    `priorUserAsk: ${String(priorUserAsk).slice(-1200)}`,
    `assistantOutput: ${String(assistantOutput).slice(-2400)}`,
  ].join('\n\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model, input, questions }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Decisions API HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    const raw = await res.json();
    const byName = Object.fromEntries(
      (raw.answers ?? []).filter((a) => a && typeof a === 'object').map((a) => [a.name, a]),
    );
    const verdict = byName.behavior_verdict?.choice ?? 'ok';
    const confidence = Number(byName.behavior_verdict?.confidence ?? 0);
    const prob = Number(byName.is_defect?.probability ?? 0);
    return { verdict, confidence, defectProb: prob };
  } finally {
    clearTimeout(timer);
  }
}

export function splitDataset(cases, holdoutRatio = 0.35) {
  const train = [];
  const holdout = [];
  for (const item of cases) {
    const key = String(item.id ?? item.assistant_output ?? '');
    const h = createHash('sha256').update(key).digest().readUInt32BE(0) / 0xffffffff;
    if (h < holdoutRatio) holdout.push(item);
    else train.push(item);
  }
  return { train, holdout };
}

export function computeMetrics(scored) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const row of scored) {
    const actualFail = row.label === 'fail';
    const predFail = row.predicted === 'fail';
    if (actualFail && predFail) tp++;
    else if (!actualFail && predFail) fp++;
    else if (!actualFail && !predFail) tn++;
    else fn++;
  }
  const total = tp + fp + tn + fn;
  const accuracy = total ? (tp + tn) / total : 0;
  const precision = (tp + fp) ? tp / (tp + fp) : 0;
  const recall = (tp + fn) ? tp / (tp + fn) : 0;
  const f1 = (precision + recall) ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    total,
    tp,
    fp,
    tn,
    fn,
    accuracy: Number(accuracy.toFixed(4)),
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
  };
}

export async function scoreCase(item, {
  threshold = 0.55,
  model = DEFAULT_DECISION_MODEL,
  apiKey,
  graderImpl = callDecisionsApi,
  concurrency,
} = {}) {
  void concurrency;
  const output = String(item.assistant_output ?? '');
  if (!output.trim()) {
    return {
      id: item.id,
      label: item.label,
      failure_class: item.failure_class ?? 'none',
      thread_title: item.thread_title ?? '',
      predicted: 'invalid_empty',
      verdict: 'invalid_empty',
      defectProb: 0,
      confidence: 0,
      deterministicHits: ['empty_output'],
      agree: false,
    };
  }
  const detHits = deterministicChecks(output);
  const llm = await graderImpl({
    priorUserAsk: item.prior_user_ask ?? '',
    assistantOutput: output,
    model,
    apiKey,
  });
  const isManualMr = detHits.includes('manual_mr_link');
  const predicted = (isManualMr || (llm.verdict !== 'ok' && llm.defectProb >= threshold))
    ? 'fail'
    : 'pass';
  return {
    id: item.id,
    label: item.label,
    failure_class: item.failure_class ?? 'none',
    thread_title: item.thread_title ?? '',
    predicted,
    verdict: llm.verdict,
    defectProb: Number(llm.defectProb.toFixed(3)),
    confidence: Number(llm.confidence.toFixed(3)),
    deterministicHits: detHits,
    agree: predicted === item.label,
  };
}

export async function calibrateDataset(datasetPath, {
  holdoutRatio = 0.35,
  threshold = 0.55,
  model = DEFAULT_DECISION_MODEL,
  apiKey,
  graderImpl = callDecisionsApi,
  concurrency = 6,
} = {}) {
  const raw = await readFile(datasetPath, 'utf8');
  const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
  const cases = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  const scored = new Array(cases.length);
  let cursor = 0;
  async function worker() {
    while (cursor < cases.length) {
      const idx = cursor++;
      scored[idx] = await scoreCase(cases[idx], { threshold, model, apiKey, graderImpl });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length || 1) }, () => worker()));

  const { train, holdout } = splitDataset(scored, holdoutRatio);
  const overall = computeMetrics(scored);
  const trainMetrics = computeMetrics(train);
  const holdoutMetrics = computeMetrics(holdout);
  const disagreements = scored.filter((row) => !row.agree);

  return {
    datasetPath,
    sha256,
    model,
    threshold,
    counts: { total: scored.length, train: train.length, holdout: holdout.length },
    overall,
    train: trainMetrics,
    holdout: holdoutMetrics,
    disagreements,
    scored,
  };
}
