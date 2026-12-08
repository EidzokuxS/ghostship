import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

const words = /minecraft|creeper|zombie|skeleton|voxel|threejs|three\.js|godot|unity|unreal|react|angular/i;
const root = new URL('../', import.meta.url);
async function files(dir) {
  const entries = await readdir(new URL(dir + '/', root), { withFileTypes: true });
  const groups = await Promise.all(entries.map((entry) => {
    const path = dir + '/' + entry.name;
    return entry.isDirectory() ? files(path) : [path];
  }));
  return groups.flat();
}

test('the shipped instructions and code use domain-agnostic language and ordinary dashes', async () => {
  const names = ['SKILL.md', 'README.md', 'cli.mjs', ...await files('lib'), ...await files('skills')];
  for (const name of names) {
    const contents = await readFile(new URL(name, root), 'utf8');
    assert.doesNotMatch(contents, words, name);
    assert.doesNotMatch(contents, /[\u2013\u2014]/u, name);
  }
  for (const name of ['AGENTS.md', ...await files('test')]) {
    assert.doesNotMatch(await readFile(new URL(name, root), 'utf8'), /[\u2013\u2014]/u, name);
  }
});

test('core skills stay free of narrow domain or benchmark scars', async () => {
  const core = [
    'SKILL.md', 'skills/hand.md', 'skills/maker.md', 'skills/stranger.md',
    'skills/refine.md', 'skills/dream.md',
  ];
  const scars = /\b(44px|screen-reader|csv|sqlite|http|cors|pickle|holdout|chunk|line-ending|raw markup|do not send|cc|ai review kit|default bind|ragged|duplicate-header|batch-vs-single|train\/eval)\b/i;
  for (const name of core) {
    const contents = await readFile(new URL(name, root), 'utf8');
    assert.doesNotMatch(contents, scars, name);
  }
});

test('Dream line caps hold for the index (40), roles (120) and packs (60)', async (t) => {
  const markdown = ['SKILL.md', ...(await files('skills')).filter((name) => name.endsWith('.md'))];
  for (const name of markdown) {
    const cap = name === 'SKILL.md' ? 40 : name.startsWith('skills/packs/') ? 60 : 120;
    const content = await readFile(new URL(name, root), 'utf8');
    const count = content.replace(/\r?\n$/, '').split(/\r?\n/).length;
    assert.ok(count <= cap, name + ' has ' + count + ' lines (maximum ' + cap + ')');
    t.diagnostic(name + ' ' + count + '/' + cap);
  }
});

test('the npm package has no runtime dependencies', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.deepEqual(manifest[field] ?? {}, {});
  }
});
