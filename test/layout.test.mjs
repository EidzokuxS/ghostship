import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { COMMANDS } from '../cli.mjs';
import { root } from './helpers.mjs';

const lib = readdirSync(join(root, 'lib'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
const sources = tracked.filter((file) => !file.startsWith('test/') && /\.[cm]?js$/.test(file));
const read = (file) => readFileSync(file, 'utf8');

test('public CLI and dependency and size budgets', () => {
  const pkg = JSON.parse(read(join(root, 'package.json')));
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.deepEqual(Object.keys(pkg[key] ?? {}), [], key);
  }
  assert.deepEqual(Object.keys(COMMANDS),
    ['start', 'status', 'next', 'review', 'qa', 'verify', 'bench', 'brief', 'amend', 'build-gate', 'contract', 'plan', 'world', 'loop']);
  const banned = ['complete', 'feedback', 'retrospective', 'unlock', 'maintenance', 'daemon'];
  assert.ok(banned.every((verb) => !Object.hasOwn(COMMANDS, verb)));
  assert.ok(lib.length <= 14, lib.length);
  const cli = read(join(root, 'cli.mjs'));
  const cliLines = cli.split('\n').length - Number(cli.endsWith('\n'));
  assert.ok(cliLines <= 200, cliLines);
  assert.deepEqual(tracked.filter((file) => /\.[cm]?js$/.test(file) && !/^(?:cli\.mjs$|lib\/|test\/)/.test(file)), []);
  const loc = (files) => files.flatMap((file) => read(join(root, file)).split('\n'))
    .filter((line) => /\S/.test(line) && !/^\s*(?:\/\/|\/\*|\*|#!)/.test(line)).length;
  const coreLoc = loc(sources.filter((file) => !/^lib\/bench[^/]*\.mjs$/.test(file)));
  const totalLoc = loc(sources);
  assert.ok(coreLoc <= 3150, `coreLoc: ${coreLoc}`);
  assert.ok(totalLoc <= 3950, `totalLoc: ${totalLoc}`);
});

test('Layer 1 is repo agnostic and does not parse Markdown headings or tables', () => {
  const tokens = ['rp' + 'gc', 'cai' + 'chat', 'story' + 'god', 'red' + 'boon', 'dev' + '2',
    'pri' + 'sma', 'nest' + 'js', 'minecraft', 'godot', 'unity', 'unreal', 'react', 'angular', 'threejs', 'three.js'];
  for (const file of [...sources, 'PROTOCOL.md', 'README.md', 'SKILL.md']) {
    const text = read(join(root, file));
    for (const token of tokens) assert.ok(!text.toLowerCase().includes(token), file + ': ' + token);
  }
  for (const file of tracked.filter((file) => /\.[cm]?js$/.test(file))) {
    const source = read(join(root, file));
    assert.doesNotMatch(source, /(?:\^|\\n)\s*#{1,6}(?:[+{]|\\s)|split\(\s*['"]\|['"]\s*\)|(?:parse|read)Markdown\s*\(/i);
  }
});

test('tracked files have LF bytes and contain no disallowed dashes', () => {
  assert.ok(tracked.includes('.gitattributes'));
  assert.equal(read(join(root, '.gitattributes')), '* text=auto eol=lf\n');
  for (const file of new Set([...tracked, 'SKILL.md'])) {
    const indexed = git('show', ':' + file);
    assert.doesNotMatch(indexed, /[\u2013\u2014\r]/, 'index: ' + file);
    const working = read(join(root, file));
    assert.doesNotMatch(working, /[\u2013\u2014\r]/, 'working tree: ' + file);
    for (const text of [indexed, working]) assert.ok(!text.includes('NT' + '-'), file);
  }
});
