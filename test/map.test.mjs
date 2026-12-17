import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  findActiveMaps,
  formatMapRecencyBlock,
  normalizeProjectKey,
  parseCompletenessMap,
  summarizeCompletenessMap,
  toPosix,
} from '../lib/map.mjs';

test('parseCompletenessMap parses hierarchy, metadata, and detects invalid parent closure', () => {
  const md = [
    '# Completeness Map: Character Motion',
    'Ask: Make the idle and combat stance look natural and solid on every actor.',
    'References: Studio action reference sheet',
    '',
    '## Tree',
    '- [x] Ground contact & stance | Verify: 360 close-up captures | Proof: commit deadbeef (invalid parent)',
    '  - [x] Sole flush with floor | Verify: side close-up clearance <= 2mm | Proof: commit a1b2c3d + shots/sole.png',
    '  - [ ] Leg retargeting alignment | Verify: front and profile knee/ankle match across actors',
    '- [~] Weapon & shield hold | Verify: front/back/side captures in idle and guard | Proof: commit 9999aaa + pending stranger',
    '  - [~] Shield outward normal | Verify: outward dot > 0.90',
    '- [!] Network sync | Blocker: waiting on staging server credentials',
    '',
    '```markdown',
    '- [ ] Ignored fenced item',
    '```',
  ].join('\n');

  const parsed = parseCompletenessMap(md, 'C:/worlds/demo/motion.map.md');
  const summary = summarizeCompletenessMap(parsed);

  assert.equal(summary.title, 'Completeness Map: Character Motion');
  assert.match(summary.ask, /natural and solid/);
  assert.equal(summary.references, 'Studio action reference sheet');
  assert.equal(summary.counts.total, 6);
  assert.equal(summary.counts.verified, 2);
  assert.equal(summary.counts.open, 1);
  assert.equal(summary.counts.partial, 2);
  assert.equal(summary.counts.blocked, 1);
  assert.equal(summary.counts.invalidParents, 1);
  assert.equal(summary.complete, false);
  assert.equal(summary.needsClosure, false);
  assert.equal(summary.counts.unresolved, 4);
  assert.equal(summary.invalidParentClosures[0].label, 'Ground contact & stance');
  assert.equal(summary.latestCleanCheckpoint, null);
  assert.equal(summary.verifiedCheckpoints.length, 1);
  assert.equal(summary.openNodes[0].breadcrumb, 'Ground contact & stance > Leg retargeting alignment');
  assert.match(summary.openNodes[0].verify, /front and profile/);
  assert.equal(summary.blockedNodes[0].blocker, 'waiting on staging server credentials');

  const block = formatMapRecencyBlock(summary);
  assert.match(block, /Item proof commits .*a1b2c3d/);
  assert.match(block, /Invalid parent closures/);
  assert.match(block, /Leg retargeting alignment/);
  assert.match(block, /Shield outward normal/);
  assert.match(block, /waiting on staging server credentials/);
});

test('map output includes all proof commits, invalid parents and blockers', () => {
  const refs = Array.from({ length: 16 }, (_, i) => '123456' + i.toString(16));
  const text = refs.flatMap((sha) => [
    '- [x] Done | Proof: commit ' + sha,
    '- [x] Parent ' + sha,
    '  - [ ] Child',
    '- [!] Waiting | Blocker: dependency ' + sha,
  ]).join('\n');
  const summary = summarizeCompletenessMap(parseCompletenessMap(text));
  const block = formatMapRecencyBlock(summary);
  assert.match(formatMapRecencyBlock(summary, { maxItems: 2 }), /14 more unresolved/);
  assert.match(formatMapRecencyBlock(summary, { maxChars: 1 }), /15 more unresolved/);
  assert.equal(block.match(/Child \| Verify:/g).length, refs.length);
  assert.ok(block.includes(refs.join(', ')));
  assert.equal(block.match(/\[INVALID x\]/g).length, refs.length);
  for (const sha of refs) assert.ok(block.includes('Blocker: dependency ' + sha));
});

test('only a nonempty, fully verified map needs closure while active', () => {
  const summarize = (text) => summarizeCompletenessMap(parseCompletenessMap(text));
  for (const text of ['# Empty', '- [ ] Open', '- [~] Review', '- [x] Parent\n  - [!] Waiting']) {
    const map = summarize(text);
    assert.equal(map.complete, false, text);
    assert.equal(map.needsClosure, false, text);
    assert.doesNotMatch(formatMapRecencyBlock(map), /Status: closed/);
  }
  const checked = '- [x] Parent\n  - [X] Child';
  const active = summarize(checked);
  assert.equal(active.complete, true);
  assert.equal(active.needsClosure, true);
  assert.match(formatMapRecencyBlock(active), /Status: closed/);
  const closed = summarize('Status: closed\n' + checked);
  assert.equal(closed.complete, true);
  assert.equal(closed.needsClosure, false);
  assert.doesNotMatch(formatMapRecencyBlock(closed), /Status: closed/);
});

test('reordering evidence cannot select a rollback, including a parent with blocked work', () => {
  const md = [
    '# Completeness Map: Engine Loop',
    '- [x] Core loop | Verify: 60fps capture | Proof: commit 1111aaa + strip.png',
    '- [x] Audio feedback | Verify: hit sound trace | Proof: shots/audio-only.png',
    '- [x] Second route | Verify: alternate input | Proof: commit 1111aaa + trace',
    '- [x] Input buffer | Verify: 100ms sweep | Proof: commit `2222bbb` + sweep.json',
    '- [~] Boss AI | Verify: phase transition trace | Proof: commit 3333ccc + pending stranger',
    '- [ ] Polish pass | Verify: full run',
    '- [x] Delivery | Proof: commit acebad1',
    '  - [!] Device | Blocker: awaiting device',
  ].join('\n');

  const summary = summarizeCompletenessMap(parseCompletenessMap(md));
  const [title, ...sections] = md.split(/\n(?=- \[)/);
  const reversed = summarizeCompletenessMap(parseCompletenessMap([title, ...sections.reverse()].join('\n')));
  for (const result of [summary, reversed]) {
    assert.equal(result.latestCleanCheckpoint, null);
    assert.deepEqual(result.verifiedCheckpoints.map((cp) => [cp.sha, cp.label]),
      [['1111aaa', 'Core loop'], ['1111aaa', 'Second route'], ['2222bbb', 'Input buffer']]);
    assert.equal(formatMapRecencyBlock(result).split('1111aaa').length, 2);
    assert.doesNotMatch(formatMapRecencyBlock(result), /Last clean checkpoint/);
  }
});

test('findActiveMaps matches normalized project slugs and skips inactive maps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostship-map-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'veil-of-discord'), { recursive: true });
  await mkdir(join(dir, 'other-repo'), { recursive: true });

  await writeFile(
    join(dir, 'veil-of-discord', 'combat.map.md'),
    '# Combat Map\nAsk: Fast lethal combat\n- [ ] Hitstop timing | Verify: 60ms strip capture\n',
    'utf8',
  );
  await writeFile(
    join(dir, 'veil-of-discord', 'old.map.md'),
    '# Old Map\nStatus: archived\n- [ ] Should be ignored\n',
    'utf8',
  );
  await writeFile(
    join(dir, 'other-repo', 'unrelated.map.md'),
    '# Other Map\n- [ ] Unrelated item\n',
    'utf8',
  );

  assert.equal(normalizeProjectKey('Veil of Discord'), normalizeProjectKey('veil-of-discord'));

  const maps = await findActiveMaps({ worldsDir: dir, projectName: 'Veil of Discord' });
  assert.equal(maps.length, 1);
  assert.equal(maps[0].title, 'Combat Map');
  assert.equal(maps[0].counts.open, 1);

  const names = ['Игра', 'Игра1', 'Игра12', '遊び', '🪐', '☀️', '☁️'];
  for (const project of names) {
    await mkdir(join(dir, project));
    await writeFile(join(dir, project, 'today.map.md'), '# Target\n- [ ] Verify\n');
  }
  for (const project of names) {
    const selected = await findActiveMaps({ worldsDir: dir, projectName: project.toLowerCase() });
    assert.deepEqual(selected.map((map) => map.filePath), [toPosix(join(dir, project, 'today.map.md'))]);
  }

  assert.deepEqual(await findActiveMaps({ worldsDir: dir, projectName: '   ' }), []);
  assert.notEqual(normalizeProjectKey('☀️'), normalizeProjectKey('☁️'));

  // Scratch/worktree folder names containing the project slug or parent repo name still match
  await mkdir(join(dir, 'agent-desktop'), { recursive: true });
  await writeFile(join(dir, 'agent-desktop', 'seamless.map.md'), '# Desktop\n- [ ] Fast OCR | Verify: < 50ms\n', 'utf8');
  const scratchMatch = await findActiveMaps({
    worldsDir: dir,
    projectName: ['2026-12-10-agent-desktop-seamless-9d63fda4'],
  });
  assert.equal(scratchMatch.length, 1);
  assert.equal(scratchMatch[0].title, 'Desktop');

  const worktreeMatch = await findActiveMaps({
    worldsDir: dir,
    projectName: ['t3-caa436fc-c7de0077c06c5e0e', 'Veil of Discord'],
  });
  assert.equal(worktreeMatch.length, 1);
  assert.equal(worktreeMatch[0].title, 'Combat Map');
});
