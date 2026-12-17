import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  listSkills,
  parseSkillMarkdown,
  pruneSkills,
  removeSkill,
  rollbackSkill,
  saveSkill,
  showSkill,
} from '../lib/skills.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const coreSkillsDir = fileURLToPath(new URL('../skills', import.meta.url));

function runCli(args, { input } = {}) {
  return new Promise((done) => {
    const child = execFile(process.execPath, [cli, ...args], (error, stdout, stderr) => {
      done({ code: child.exitCode ?? (error ? 1 : 0), stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

test('procedural skills save, list with progressive disclosure, track usage, and roll back cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-skills-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const t1 = new Date('2026-10-01T10:00:00.000Z');
  const t2 = new Date('2026-10-02T12:00:00.000Z');
  const t3 = new Date('2026-10-03T14:00:00.000Z');

  const created = await saveSkill('pg-zero-downtime', {
    dir,
    description: 'Expand-contract schema changes: safe lock timeouts and batched backfills',
    tags: 'postgres,migrations,db',
    body: '# Zero-Downtime Migrations\n\nSet lock_timeout before DDL.\n',
    now: t1,
  });
  assert.equal(created.status, 'created');
  assert.deepEqual(created.tags, ['postgres', 'migrations', 'db']);

  const savedSecond = await saveSkill('docker-compose-debug', {
    dir,
    description: 'Inspect hanging container networks and healthchecks',
    tags: ['docker', 'ops'],
    body: '# Container Debug\n\nCheck docker inspect health log first.\n',
    now: t1,
  });
  assert.equal(savedSecond.status, 'created');

  // Progressive disclosure catalog filtering by tag and query
  const all = await listSkills({ dir });
  assert.equal(all.length, 2);
  assert.equal(all[0].uses, 0);

  const byTag = await listSkills({ dir, tag: 'migrations' });
  assert.deepEqual(byTag.map((item) => item.name), ['pg-zero-downtime']);

  const byQuery = await listSkills({ dir, query: 'lock_timeout migrations' });
  assert.deepEqual(byQuery.map((item) => item.name), ['pg-zero-downtime']);
  assert.ok(byQuery[0].score > 0);

  // Loading a skill tracks usage unless track: false
  const dry = await showSkill('pg-zero-downtime', { dir, track: false, now: t2 });
  assert.equal(dry.uses, 0);
  assert.match(dry.body, /lock_timeout/);

  const shown = await showSkill('pg-zero-downtime', { dir, now: t2 });
  assert.equal(shown.uses, 1);
  assert.equal(shown.lastUsed, t2.toISOString());

  // Updating creates a history snapshot and preserves created date
  const updated = await saveSkill('pg-zero-downtime', {
    dir,
    description: 'Expand-contract schema changes with bounded lock timeouts',
    tags: ['postgres', 'migrations'],
    body: '# Zero-Downtime Migrations\n\nSet lock_timeout and statement_timeout before DDL.\n',
    now: t3,
  });
  assert.equal(updated.status, 'updated');
  assert.ok(updated.snapshot);

  const afterUpdate = await showSkill('pg-zero-downtime', { dir, track: false });
  assert.equal(afterUpdate.created, '2026-10-01');
  assert.equal(afterUpdate.updated, '2026-10-03');
  assert.match(afterUpdate.body, /statement_timeout/);

  // Rollback restores previous exact content and keeps an undo snapshot
  const rolled = await rollbackSkill('pg-zero-downtime', { dir, now: new Date('2026-10-04T09:00:00.000Z') });
  assert.equal(rolled.status, 'rolled_back');
  assert.equal(rolled.restoredVersion, updated.snapshot);
  assert.ok(rolled.previousSnapshot);

  const afterRollback = await showSkill('pg-zero-downtime', { dir, track: false });
  assert.doesNotMatch(afterRollback.body, /statement_timeout/);
  assert.match(afterRollback.body, /lock_timeout/);
});

test('pruneSkills identifies unused stale skills in dry-run and archives them safely with apply', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-prune-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const oldDate = new Date('2026-08-01T00:00:00.000Z');
  const recentDate = new Date('2026-10-25T00:00:00.000Z');
  const now = new Date('2026-11-01T00:00:00.000Z');

  await saveSkill('stale-unused', {
    dir,
    description: 'Old unused procedure',
    body: '# Stale\n\nUnused body.\n',
    now: oldDate,
  });
  await saveSkill('old-but-used', {
    dir,
    description: 'Old procedure still actively used',
    body: '# Used\n\nActive body.\n',
    now: oldDate,
  });
  await showSkill('old-but-used', { dir, now: recentDate });
  await saveSkill('fresh-unused', {
    dir,
    description: 'Brand new procedure',
    body: '# Fresh\n\nNew body.\n',
    now: recentDate,
  });

  const dryRun = await pruneSkills({ dir, days: 30, minUses: 0, apply: false, now });
  assert.deepEqual(dryRun.map((item) => item.name), ['stale-unused']);
  assert.equal(dryRun[0].status, 'would_archive');

  const applied = await pruneSkills({ dir, days: 30, minUses: 0, apply: true, now });
  assert.equal(applied.length, 1);
  assert.equal(applied[0].status, 'archived');
  assert.ok((await stat(join(applied[0].archivedTo, 'SKILL.md'))).isFile());

  const remaining = await listSkills({ dir });
  assert.deepEqual(remaining.map((item) => item.name).sort(), ['fresh-unused', 'old-but-used']);

  const removed = await removeSkill('fresh-unused', { dir, now });
  assert.equal(removed.status, 'archived');
  assert.ok((await stat(join(removed.archivedTo, 'SKILL.md'))).isFile());
});

test('procedural skills reject traversal names and refuse writing into core checkout skills/', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await assert.rejects(
    saveSkill('../escape', { dir, description: 'bad', body: 'bad' }),
    /Invalid skill name/,
  );
  await assert.rejects(
    saveSkill('nested-check', { dir: coreSkillsDir, description: 'bad', body: 'bad' }),
    /outside the Ghostship core checkout/,
  );

  // Manually dropped agentskills.io SKILL.md parses cleanly with list-style tags
  const manualDir = join(dir, 'manual-skill');
  await mkdir(manualDir, { recursive: true });
  const parsed = parseSkillMarkdown([
    '---',
    'name: manual-skill',
    'description: "Quoted: value with colon"',
    'tags:',
    '  - ci',
    '  - release',
    '---',
    '# Manual',
    'Step 1.',
  ].join('\n'), 'manual-skill');
  assert.equal(parsed.description, 'Quoted: value with colon');
  assert.deepEqual(parsed.tags, ['ci', 'release']);
  assert.match(parsed.body, /Step 1\./);
});

test('CLI ghostship skill save/list/show/rollback/prune work end-to-end over stdin and JSON', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-cli-skills-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tag = 'release-' + 'candidate-'.repeat(4) + 'final';
  const save1 = await runCli([
    'skill', 'save', 'release-checklist',
    '--dir', dir,
    '--description', 'Verify tags and changelog before publishing',
    '--tags', 'release,git,' + tag,
    '--json',
  ], { input: '# Release\n\nCheck git tag.\n' });
  assert.equal(save1.code, 0, save1.stderr);
  assert.equal(JSON.parse(save1.stdout).status, 'created');

  const list = await runCli(['skill', 'list', '--dir', dir, '--query', 'changelog', '--json']);
  assert.equal(list.code, 0, list.stderr);
  const listed = JSON.parse(list.stdout);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'release-checklist');
  assert.deepEqual(listed[0].tags, ['release', 'git', tag]);

  const show = await runCli(['skill', 'show', 'release-checklist', '--dir', dir]);
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.stdout, /Check git tag\./);

  const saveMeta = await runCli([
    'skill', 'save', 'release-checklist',
    '--dir', dir,
    '--description', 'Verify tags, changelog, and release assets',
    '--tags', 'release,git,ops',
    '--json',
  ], { input: '' });
  assert.equal(saveMeta.code, 0, saveMeta.stderr);
  assert.equal(JSON.parse(saveMeta.stdout).status, 'updated');

  const save2 = await runCli([
    'skill', 'save', 'release-checklist',
    '--dir', dir,
    '--body', '# Release\n\nCheck git tag and npm pack.\n',
    '--json',
  ]);
  assert.equal(save2.code, 0, save2.stderr);
  assert.equal(JSON.parse(save2.stdout).status, 'updated');

  const rollback = await runCli(['skill', 'rollback', 'release-checklist', '--dir', dir, '--json']);
  assert.equal(rollback.code, 0, rollback.stderr);
  assert.equal(JSON.parse(rollback.stdout).status, 'rolled_back');

  const rawAfter = await readFile(join(dir, 'release-checklist', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(rawAfter, /npm pack/);
  assert.match(rawAfter, /release, git, ops/);
});
