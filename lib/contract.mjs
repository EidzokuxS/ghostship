import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blob, closed, fail, list, optional, pathEntry, pinnedBrief, repoKeys, snapshot, str, unique } from './brief.mjs';
import { artifactPin, pinnedJson } from './gate.mjs';
import { jsonLine, sanitizeDashes, sha256, writeAtomic } from './platform.mjs';

const require = (condition, field) => { if (!condition) throw fail('INVALID_CONTRACT', 'Invalid ' + field + '.'); };
const string = (value) => typeof value === 'string';
const integer = (value, min) => Number.isSafeInteger(value) && value >= min;

async function anchor(row, marker, repos, key, writes) {
  require(closed(row, 'repo path planned ' + marker) && str(row[marker]) &&
    (marker === 'text' || row.symbol.length >= 2 && !/\s/.test(row.symbol)) &&
    optional(row.planned, (value) => typeof value === 'boolean'), 'anchor.' + marker);
  const entry = await pathEntry(row, repos, key, false, !row.planned).catch((error) => {
    if (error.code !== 'INVALID_BRIEF') throw error;
    throw fail(error.message.startsWith('Invalid base path ') ? 'CONTRACT_ANCHOR_MISSING' : 'INVALID_CONTRACT', error.message);
  });
  const location = entry.repo + ':' + entry.path;
  if (entry.planned) {
    if (!writes.has(key(entry))) throw fail('CONTRACT_ANCHOR_UNPLANNED', 'No create in the effective write set for ' + location);
  } else {
    const repo = repos.find(({ id }) => id === entry.repo);
    const type = await blob(repo, repo.baseSha, entry.path, '-t');
    const content = type.exitCode === 0 && type.stdout.trim() === 'blob' ? await blob(repo, repo.baseSha, entry.path) : null;
    if (content?.exitCode !== 0 || !content.stdout.includes(entry[marker])) {
      throw fail('CONTRACT_ANCHOR_MISSING', 'Expected a base blob containing ' + entry[marker] + ' at ' + location);
    }
  }
  Object.assign(row, entry);
}

async function validate(data, brief, { repos, profile }) {
  require(closed(data, 'schema generalization invariants concurrency queryCacheBudget failures rollout') && data.schema === 1,
    'contract schema');
  const { generalization, invariants, concurrency, queryCacheBudget, failures, rollout } = data;
  const lockRequired = profile === 'critical' && brief.risks?.some(({ kind }) => ['money', 'data-loss'].includes(kind));
  require(closed(generalization, 'mode authorityAnchor') && ['promote', 'add-alongside', 'none'].includes(generalization.mode),
    'generalization');
  require(invariants?.length && list(invariants, (row) => closed(row, 'id statement anchor negativeWitness') &&
    [row.id, row.statement, row.negativeWitness].every(str)) && unique(invariants, (row) => row.id), 'invariants');
  require((!lockRequired || concurrency?.length) && optional(concurrency, (rows) => list(rows, (row) =>
    closed(row, 'resource lockOrder') && str(row.resource) && list(row.lockOrder, lockRequired ? str : string) &&
    (!lockRequired || row.lockOrder.length))), 'concurrency');
  require(optional(queryCacheBudget, (rows) => list(rows, (row) =>
    closed(row, 'route maxSqlPage1 maxSqlPage2 isolation indexAnchor') && str(row.route) &&
    integer(row.maxSqlPage1, 0) && integer(row.maxSqlPage2, 0) &&
    ['read-committed', 'repeatable-read', 'serializable', 'none'].includes(row.isolation))), 'queryCacheBudget');
  require(failures?.length && list(failures, (row) => closed(row, 'failure detect recover') &&
    [row.failure, row.detect, row.recover].every(str)), 'failures');
  require(closed(rollout, 'compatibleDeploys order') && integer(rollout.compatibleDeploys, 1) &&
    rollout.order?.length && list(rollout.order, str), 'rollout');
  const key = await repoKeys(repos), writes = new Set(brief.writeSet.filter(({ action }) => action === 'create').map(key));
  await Promise.all([
    anchor(generalization.authorityAnchor, 'symbol', repos, key, writes),
    ...invariants.map((row) => anchor(row.anchor, 'symbol', repos, key, writes)),
    ...(queryCacheBudget ?? []).filter((row) => row.indexAnchor !== undefined)
      .map((row) => anchor(row.indexAnchor, 'text', repos, key, writes)),
  ]);
}

async function checkCritic(pin, inputPin) {
  const receipt = await pinnedJson(pin, 'CONTRACT_CRITIC');
  if (!closed(receipt, 'schema contractSha256 critic verdict blockers') || receipt.schema !== 1 ||
      !str(receipt.contractSha256) || !closed(receipt.critic, 'vendor model') ||
      ![receipt.critic.vendor, receipt.critic.model].every(str) ||
      !['PASS', 'PASS_WITH_CHANGES', 'FAIL'].includes(receipt.verdict) || !list(receipt.blockers, string)) {
    throw fail('INVALID_CONTRACT_CRITIC', 'Invalid critic receipt.');
  }
  if (receipt.contractSha256 !== inputPin.sha256) {
    throw fail('CONTRACT_CRITIC_HASH_MISMATCH', 'The critic receipt must bind to the exact contract input bytes.');
  }
  if (receipt.verdict === 'FAIL' || receipt.blockers.length) {
    throw fail('CONTRACT_CRITIC_FAILED', 'Resolve the critic blockers and submit a passing receipt for the resulting contract.');
  }
  return receipt.verdict === 'PASS_WITH_CHANGES'
    ? ['CONTRACT_CRITIC_ADVISORY: PASS_WITH_CHANGES accepted with zero blockers.'] : [];
}

export async function contract(ctx, _state, inputs) {
  inputs.file = await snapshot(ctx, ctx.options.file, 'input.json');
  if (ctx.options.critic) inputs.critic = await snapshot(ctx, ctx.options.critic, 'critic.json');
  else if (ctx.profile === 'critical') throw fail('CONTRACT_CRITIC_REQUIRED', 'Supply --critic for a critical run.');
  const [data, brief] = await Promise.all([pinnedJson(inputs.file, 'CONTRACT'), pinnedBrief(ctx.effective)]);
  await validate(data, brief, ctx);
  const warnings = inputs.critic ? await checkCritic(inputs.critic, inputs.file) : [];
  const promises = await readFile(ctx.promises.file).catch(() => null);
  if (!promises || sha256(promises) !== ctx.promises.sha256) {
    throw fail('BRIEF_PROMISES_CHANGED', 'Restore the pinned brief-promises.md.');
  }
  const file = join(ctx.out, 'contract.json'), bridge = join(ctx.out, 'contract-promises.md');
  const { generalization, invariants, concurrency = [], queryCacheBudget = [], failures, rollout } = data;
  const markdown = sanitizeDashes([promises.toString(), '## ' + 'Pre-Code Contract', '',
    ...Object.entries({ generalization, invariants, concurrency, queryCacheBudget, failures, rollout })
      .flatMap(([label, rows]) => ['### ' + label, '', ...[rows].flat().map((row) => '- ' + JSON.stringify(row)), '']), ''].join('\n'));
  await writeAtomic(file, jsonLine(data));
  await writeAtomic(bridge, markdown);
  return { outcome: 'pass', warnings, engine: { out: ctx.out,
    artifacts: { contract: await artifactPin(file), bridge: await artifactPin(bridge) } } };
}
