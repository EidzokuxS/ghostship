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
} from '../lib/map.mjs';

test('parseCompletenessMap parses hierarchy, metadata, and detects invalid parent closure', () => {
  const md = [
    '# Completeness Map: Character Motion',
    'Ask: Make the idle and combat stance look natural and solid on every actor.',
    'References: Studio action reference sheet',
    '',
    '## Tree',
    '- [x] Ground contact & stance | Verify: 360 close-up captures',
    '  - [x] Sole flush with floor | Verify: side close-up clearance <= 2mm | Proof: shots/sole.png',
    '  - [ ] Leg retargeting alignment | Verify: front and profile knee/ankle match across actors',
    '- [~] Weapon & shield hold | Verify: front/back/side captures in idle and guard',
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
  assert.equal(summary.counts.unresolved, 4);
  assert.equal(summary.invalidParentClosures[0].label, 'Ground contact & stance');
  assert.equal(summary.openNodes[0].breadcrumb, 'Ground contact & stance > Leg retargeting alignment');
  assert.match(summary.openNodes[0].verify, /front and profile/);
  assert.equal(summary.blockedNodes[0].blocker, 'waiting on staging server credentials');

  const block = formatMapRecencyBlock(summary);
  assert.match(block, /Invalid parent closures/);
  assert.match(block, /Leg retargeting alignment/);
  assert.match(block, /Shield outward normal/);
  assert.match(block, /waiting on staging server credentials/);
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
});
