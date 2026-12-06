import { join, posix } from 'node:path';
import { closed, fail, list, optional, overlaps, pathEntry, pinnedBrief, repoKeys, snapshot, str, unique } from './brief.mjs';
import { artifactPin, pinnedJson } from './gate.mjs';
import { jsonLine, writeAtomic } from './platform.mjs';

const manifest = /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.toml|pyproject\.toml|go\.(?:mod|sum)|gemfile|[^/]+\.lock)$/i;
const barrel = /^(?:index|exports)\.[^.]+$|\.module\.[^.]+$/i;

export function partitionSlices(slices, key) {
  const pending = [...slices], waveOf = new Map(), waves = [];
  while (pending.length) {
    const index = pending.findIndex(({ dependsOn = [] }) => dependsOn.every((id) => waveOf.has(id)));
    if (index < 0) throw fail('PLAN_CYCLE', 'Cyclic slice dependencies.');
    const [{ id, dependsOn = [], writeSet }] = pending.splice(index, 1);
    const files = writeSet.map(key);
    const tokens = new Set(files.map((file) => 'file:' + file));
    const ancestors = new Set();
    for (const { repo, path } of writeSet) {
      const name = posix.basename(path);
      if (manifest.test(name)) tokens.add('deps:' + repo);
      if (barrel.test(name)) tokens.add('barrel:' + key({ repo, path: posix.dirname(path) }));
      for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
        ancestors.add(key({ repo, path: parent }));
      }
    }
    const conflicts = (bucket) => [...tokens].some((token) => bucket.tokens.has(token)) ||
      files.some((file) => bucket.ancestors.has(file)) || [...ancestors].some((path) => bucket.files.has(path));
    let wave = dependsOn.reduce((min, dep) => Math.max(min, waveOf.get(dep) + 1), 0);
    while (waves[wave] && conflicts(waves[wave])) wave++;
    const bucket = waves[wave] ??= { ids: [], tokens: new Set(), files: new Set(), ancestors: new Set() };
    waveOf.set(id, wave);
    bucket.ids.push(id);
    for (const token of tokens) bucket.tokens.add(token);
    for (const file of files) bucket.files.add(file);
    for (const path of ancestors) bucket.ancestors.add(path);
  }
  return waves.map(({ ids, files }, wave) => ({ wave, slices: ids, parallel: ids.length > 1, files: [...files] }));
}

const require = (condition, field) => { if (!condition) throw fail('INVALID_PLAN', 'Invalid ' + field + '.'); };
export async function plan(ctx, _state, inputs) {
  const { repos } = ctx;
  inputs.file = await snapshot(ctx, ctx.options.file, 'input.json');
  const [data, brief, key] = await Promise.all([pinnedJson(inputs.file, 'PLAN'), pinnedBrief(ctx.effective), repoKeys(repos)]);
  require(closed(data, 'schema slices') && data.schema === 1 && data.slices?.length &&
    list(data.slices, (slice) => closed(slice, 'id title repo dependsOn writeSet') &&
      str(slice.id) && /^[a-zA-Z0-9._-]+$/.test(slice.id) && str(slice.title) &&
      optional(slice.repo, (id) => repos.some((repo) => repo.id === id)) &&
      optional(slice.dependsOn, (ids) => list(ids, str) && unique(ids, (id) => id)) &&
      slice.writeSet?.length && list(slice.writeSet, (row) => closed(row, 'repo path') && optional(row.repo, str))), 'plan schema');
  const ids = new Set(data.slices.map(({ id }) => id));
  require(ids.size === data.slices.length, 'duplicate slice IDs');
  const slices = await Promise.all(data.slices.map(async ({ dependsOn = [], writeSet, ...slice }) => {
    require(dependsOn.every((id) => id !== slice.id && ids.has(id)), 'dependsOn for ' + slice.id);
    const paths = await Promise.all(writeSet.map((row) =>
      pathEntry({ repo: row.repo ?? slice.repo, path: row.path }, repos, key).catch((error) => {
        if (error.code === 'INVALID_BRIEF') throw fail('INVALID_PLAN', error.message);
        throw error;
      })));
    require(unique(paths, key), 'duplicate paths in slice ' + slice.id);
    return { ...slice, dependsOn, writeSet: paths };
  }));
  const writes = new Set(brief.writeSet.map(key)), covered = new Set();
  for (const entry of slices.flatMap(({ writeSet }) => writeSet)) {
    if (overlaps(entry, brief.outOfScopePaths, key)) throw fail('PLAN_OUT_OF_SCOPE', 'Protected path: ' + key(entry));
    if (!writes.has(key(entry))) throw fail('PLAN_UNDECLARED_PATH', 'Undeclared path: ' + key(entry));
    covered.add(key(entry));
  }
  for (const file of writes) if (!covered.has(file)) throw fail('PLAN_UNCOVERED_WRITESET', 'Uncovered path: ' + file);
  const waves = partitionSlices(slices, key);
  const file = join(ctx.out, 'plan.json');
  await writeAtomic(file, jsonLine({ schema: 1, slices, waves }));
  return { outcome: 'pass', engine: { out: ctx.out, artifacts: { plan: await artifactPin(file) },
    sliceCount: slices.length, waveCount: waves.length } };
}
