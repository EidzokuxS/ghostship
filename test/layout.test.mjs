import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { COMMANDS } from '../cli.mjs';
import { gitTest, root } from './helpers.mjs';

const lib = readdirSync(join(root, 'lib'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
const sources = [join(root, 'cli.mjs'), ...lib];
const read = (file) => readFileSync(file, 'utf8');

test('public CLI and dependency and size budgets', () => {
  const pkg = JSON.parse(read(join(root, 'package.json')));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(COMMANDS), ['start', 'status', 'next', 'review', 'qa', 'verify']);
  const banned = ['complete', 'feedback', 'retrospective', 'unlock', 'maintenance', 'daemon'];
  assert.ok(banned.every((verb) => !Object.hasOwn(COMMANDS, verb)));
  assert.ok(lib.length <= 14, lib.length);
  assert.ok(read(sources[0]).split('\n').length - 1 <= 200);
  const loc = sources.flatMap((file) => read(file).split('\n'))
    .filter((line) => /\S/.test(line) && !/^\s*(?:\/\/|\/\*|\*|#!)/.test(line)).length;
  assert.ok(loc <= 3000, loc);
});

test('Layer 1 is repo agnostic and does not parse Markdown headings or tables', () => {
  const tokens = ['rp' + 'gc', 'cai' + 'chat', 'story' + 'god', 'red' + 'boon', 'dev' + '2',
    'pri' + 'sma', 'nest' + 'js'];
  for (const file of [...sources, join(root, 'PROTOCOL.md'), join(root, 'README.md')]) {
    const text = read(file);
    for (const token of tokens) assert.ok(!text.toLowerCase().includes(token), file + ': ' + token);
    assert.doesNotMatch(text, /\bNT-/);
  }
  for (const file of sources) {
    const source = read(file);
    assert.doesNotMatch(source, /(?:\^|\\n)\s*#{1,6}(?:[+{]|\\s)|split\(\s*['"]\|['"]\s*\)|(?:parse|read)Markdown\s*\(/i);
  }
});

test('tracked files have LF bytes and contain no disallowed dashes', () => {
  const tracked = gitTest(root, 'ls-files', '-z').split('\0').filter(Boolean);
  assert.ok(tracked.includes('.gitattributes'));
  assert.equal(read(join(root, '.gitattributes')), '* text=auto eol=lf\n');
  for (const file of tracked) {
    const content = read(join(root, file));
    assert.doesNotMatch(content, /[\u2013\u2014\r]/, file);
  }
});
