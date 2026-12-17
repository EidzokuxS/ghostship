import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCommand } from '../lib/platform.mjs';
import { readDiff, scanSource } from '../lib/slop.mjs';
import { runCli, scratch } from './browser-fixture.mjs';

const shape = (hits) => hits.map(({ line, category, token }) => [line, category, token]);
const marker = 'marker_comment', suppression = 'suppression_comment', timer = 'timer_with_comment';

test('slop lexes C and JS comments while stepping over strings, regular expressions and template text', () => {
  const template = String.fromCharCode(96);
  const source = [
    'const url = "http://host/TODO";',
    'const text = "setTimeout"; // ordinary notes',
    'const regexp = /[//]TODO/; const clean = \'// FIXME\';',
    'if (true) /[//]HACK/.test(url);',
    'const nested = ' + template + '/* HACK */ $' + '{' + template + '// TODO' + template + '}',
    '$' + '{value /* FIXME */}' + template + ';',
    '// TODO and FIXME',
    '/* eslint-disable-next-line no-console */',
    'window.setTimeout(() => work(), 100); // allow extra time',
    'const noTimer = "setInterval(() => 0)"; // textual example',
    'setInterval(callback, 50);',
    '',
    'setInterval(callback, 50);',
    '// @ts-ignore',
    'declare const x: string;',
    'requestIdleCallback(run); // timing note',
  ].join('\n');
  assert.deepEqual(shape(scanSource('fixture.ts', source)), [
    [6, marker, 'FIXME'], [7, marker, 'TODO'], [7, marker, 'FIXME'],
    [8, suppression, 'eslint-disable-next-line'], [9, timer, 'setTimeout'],
    [11, timer, 'setInterval'], [14, suppression, '@ts-ignore'], [16, timer, 'requestIdleCallback'],
  ]);
  assert.deepEqual(shape(scanSource('fixture.c', 'char *s = "/* HACK */";\n/* TODO\n * NOLINTNEXTLINE\n */')),
    [[2, marker, 'TODO'], [3, suppression, 'NOLINTNEXTLINE']]);
  assert.deepEqual(shape(scanSource('fixture.cpp', 'auto s = R"sample(" /* TODO */)sample"; // FIXME')),
    [[1, marker, 'FIXME']]);
});

test('slop tracks Python triple strings, shell heredocs and YAML scalars, and HTML comment syntax', () => {
  assert.deepEqual(shape(scanSource('one.py', [
    'text = """',
    '# TODO in data',
    '""" # FIXME',
    'data = "foo#XXX" # type: ignore',
    'noqa = 1  # noqa: E123',
  ].join('\n'))), [[3, marker, 'FIXME'], [4, suppression, 'type: ignore'], [5, suppression, 'noqa']]);
  assert.deepEqual(shape(scanSource('two.sh', [
    'printf "%s" "a # FIXME"; # shellcheck disable=SC0000',
    'cat <<-\'TEXT\'',
    '\t# TODO embedded data',
    '\tTEXT',
    'echo https://host/#TODO \\#HACK; # XXX',
  ].join('\n'))), [[1, suppression, 'shellcheck disable'], [5, marker, 'XXX']]);
  assert.deepEqual(shape(scanSource('three.yml', [
    'a: "https://host/#TODO" # workaround',
    'b: | # TODO',
    '  # FIXMe in scalar',
    'c: it\'s a value # FIXME',
    "d: 'it''s a # TODO in data' # HACK",
  ].join('\n'))), [[1, marker, 'workaround'], [2, marker, 'TODO'], [4, marker, 'FIXME'], [5, marker, 'HACK']]);
  assert.deepEqual(shape(scanSource('four.html', [
    '<div title="<!-- TODO -->">TODO</div>',
    '<!-- multi',
    'line HACK -->',
    '<script>const text = "<!-- TODO -->";</script><!-- FIXME -->',
    '<textarea><!-- TODO literal --></textarea>',
    '<![CDATA[<!-- TODO literal -->]]>',
    '<textarea data-path=/var/>',
    '<!-- TODO literal -->',
    '</textarea><!-- XXX outside -->',
  ].join('\n'))), [[3, marker, 'HACK'], [4, marker, 'FIXME'], [9, marker, 'XXX']]);
});

test('slop distinguishes JSX text, expression comments, postfix division and timer methods', () => {
  const source = [
    "const ui = <><p title=\"// TODO\">Don't report // FIXME here</p>",
    '  <aside>{/* TODO in an expression */}<br /></aside></>;',
    'const ratio = value++ / divisor; // FIXME after division',
    'const other = value-- / divisor; // HACK after division',
    'const clock = {',
    '  setTimeout(callback, ms) { // this is a method',
    '    return globalThis.setTimeout(callback, ms); // this is a call',
    '  },',
    '};',
    '// TODO after the element',
  ].join('\n');
  for (const file of ['view.jsx', 'view.tsx']) {
    assert.deepEqual(shape(scanSource(file, source)), [
      [2, marker, 'TODO'], [3, marker, 'FIXME'], [4, marker, 'HACK'], [7, timer, 'setTimeout'], [10, marker, 'TODO'],
    ]);
  }
  assert.deepEqual(shape(scanSource('generic.tsx', 'const identity = <T extends unknown>(x: T) => x;\n// TODO')),
    [[2, marker, 'TODO']]);
});

test('slop finds comments between JSX attributes while leaving quoted values and child text literal', () => {
  const source = [
    'const ui = <Button primary /* TODO > */ disabled // FIXME >',
    '  label="// XXX" extends={true}>/* HACK */</Button>;',
    'const custom = <custom-tag extends disabled>/* HACK */</custom-tag>;',
    'const nested = <div><Item extends disabled>/* HACK */</Item></div>;',
  ].join('\n');
  for (const file of ['view.jsx', 'view.tsx']) {
    assert.deepEqual(shape(scanSource(file, source)), [[1, marker, 'TODO'], [1, marker, 'FIXME']]);
  }
});

test('slop CLI handles a long TSX generic sequence and rejected JSX candidates within a bounded time', async (t) => {
  const file = join(await scratch(t), 'generics.tsx');
  const generics = ['<T extends unknown>', '<T,>', '<const T /* note */ extends Record<string, unknown>>', '<T = string>'];
  const lines = Array.from({ length: 64 }, (_, index) =>
    'const id' + index + ' = ' + generics[index % generics.length] + '(value: T) => value;');
  lines.push('const view = <section>{/* TODO expression */}</section>;');
  for (let index = 0; index < 48; index++) lines.push('const pending' + index + ' = <Unclosed>;');
  lines.push('// FIXME after the declarations');
  await writeFile(file, lines.join('\n'));
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const result = await runCommand([process.execPath, cli, 'sense', 'slop', file, '--json'], { timeoutMs: 3000 });
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.deepEqual(shape(JSON.parse(result.stdout).hits), [[65, marker, 'TODO'], [lines.length, marker, 'FIXME']]);
});

test('slop exits YAML scalars, shell arithmetic and self-closing markup at their boundaries', () => {
  assert.deepEqual(shape(scanSource('steps.yaml', [
    'steps:', '  - run: |', '      # TODO in the scalar', '      echo ok',
    '    # FIXME on a sibling', '    name: step', '  - run: >-2', '      # TODO in the scalar',
    '    # HACK on a sibling', '    name: next', '  - |2', '    # TODO in a sequence scalar', '  # XXX outside',
  ].join('\n'))), [[5, marker, 'FIXME'], [9, marker, 'HACK'], [13, marker, 'XXX']]);
  assert.deepEqual(shape(scanSource('script.sh', [
    'mask=$((1 << SHIFT + (2 << SHIFT)))',
    '((x = 1 << SHIFT))',
    '# TODO after arithmetic',
    'cat <<TEXT', '# XXX heredoc body', 'TEXT', '# FIXME after heredoc',
  ].join('\n'))), [[3, marker, 'TODO'], [7, marker, 'FIXME']]);
  for (const file of ['entry.xml', 'entry.html']) {
    assert.deepEqual(shape(scanSource(file, '<title data-note="a > b" />\n<!-- TODO after the title -->')),
      [[2, marker, 'TODO']]);
  }
  assert.deepEqual(shape(scanSource('nested.xml', '<title><!-- TODO in XML --></title>')), [[1, marker, 'TODO']]);
});

test('slop CLI scans long source lines, opts into generated paths and excludes metadata and binary bytes', async (t) => {
  const dir = await scratch(t);
  for (const folder of ['.git', 'node_modules', 'dist', 'build', 'coverage']) {
    await mkdir(join(dir, folder));
    await writeFile(join(dir, folder, 'notes.js'), '// TODO\n');
  }
  for (const file of ['output.min.js', 'script.bundle.js', 'source.js.map']) await writeFile(join(dir, file), '// FIXME\n');
  await writeFile(join(dir, 'binary.ts'), Buffer.from('// TODO\0\n'));
  const longComment = '// ' + 'Подробности шага 🪐 '.repeat(100) + 'TODO check the final step';
  await writeFile(join(dir, 'only.js'), '// HACK\n' + longComment + '\n');
  const args = ['sense', 'slop', dir];
  const ordinary = JSON.parse((await runCli(...args, '--json')).stdout);
  assert.deepEqual(ordinary, { hits: [
    { file: 'only.js', line: 1, category: marker, token: 'HACK', snippet: '// HACK' },
    { file: 'only.js', line: 2, category: marker, token: 'TODO', snippet: longComment },
  ], summary: { marker_comment: 2, suppression_comment: 0, timer_with_comment: 0 } });
  const generated = JSON.parse((await runCli(...args, '--include-generated', '--json')).stdout);
  assert.equal(generated.summary.marker_comment, 9);
  assert.ok(generated.hits.some(({ file, line }) => file === 'only.js' && line === 2));
  assert.ok(generated.hits.every(({ file }) => !file.includes('.git') && file !== 'binary.ts'));
  assert.match((await runCli(...args)).stdout, /^only\.js:1 marker_comment HACK {2}\/\/ HACK\r?\n/);
});

test('slop raw Git metadata keeps filenames with spaces and parses singleton, zero and multiple-line hunks', () => {
  const raw = ':100644 100644 a b R082\0before entry.ts\0after entry.ts\0\0' +
    'diff --git a/before entry.ts b/after entry.ts\n@@ -8 +9 @@\n-old\n+new\n\\ No newline at end of file\n' +
    '@@ -12,2 +10,0 @@\n-deleted\n-deleted\n@@ -23,0 +21,2 @@\n+one\n+two\n';
  assert.deepEqual(readDiff(raw), [{ file: 'after entry.ts', regular: true, ranges: [[9, 1], [10, 0], [21, 2]] }]);
  const typeChange = ':120000 100644 a b T\0changed.js\0\0' +
    'diff --git a/changed.js b/changed.js\n@@ -1 +0,0 @@\n-target\n' +
    'diff --git a/changed.js b/changed.js\n@@ -0,0 +1 @@\n+// TODO\n';
  assert.deepEqual(readDiff(typeChange), [{ file: 'changed.js', regular: true, ranges: [[0, 0], [1, 1]] }]);
});

test('slop CLI scans right-ref rename content across multiline comment boundaries and ignores deleted or dirty lines', async (t) => {
  const dir = await scratch(t);
  const git = (...args) => promisify(execFile)('git', args, { cwd: dir, windowsHide: true });
  const commit = (name) => git('-c', 'user.name=Ghostship Fixture', '-c', 'user.email=ghostship@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', name);
  const cleanLines = Array.from({ length: 14 }, (_, offset) => 'const item' + offset + ' = ' + offset + ';');
  const before = ['/* existing lexical context', ' * untouched', ' * replace here', ' */',
    '// TODO removed completely', '// FIXME unchanged', ...cleanLines, '// note']; // no trailing newline
  await git('init', '-q');
  await writeFile(join(dir, 'old name.ts'), before.join('\n'));
  await writeFile(join(dir, 'neighbor.js'), '// TODO removed completely\n');
  await git('add', '--all');
  await commit('before');
  await rename(join(dir, 'old name.ts'), join(dir, 'new name.ts'));
  const after = [...before];
  after[2] = ' * FIXME at the right revision';
  after.splice(4, 1);
  after[after.length - 1] = '// TODO at EOF';
  await writeFile(join(dir, 'new name.ts'), after.join('\n'));
  await writeFile(join(dir, 'neighbor.js'), '');
  await git('add', '--all');
  await commit('after');
  const { stdout } = await git('diff', '--name-status', '-M', 'HEAD~1..HEAD');
  assert.match(stdout, /R\d+\told name\.ts\tnew name\.ts/);
  await writeFile(join(dir, 'new name.ts'), 'const text = "// HACK";\n// XXX working file only\n');
  const run = async (range, path = dir) => JSON.parse((await runCli('sense', 'slop', path, '--diff', range, '--json')).stdout);
  const diff = await run('HEAD~1..HEAD');
  assert.deepEqual(diff.hits.map(({ file, line, token }) => [file, line, token]),
    [['new name.ts', 3, 'FIXME'], ['new name.ts', after.length, 'TODO']]);
  assert.deepEqual((await run('HEAD~1...HEAD', join(dir, 'new name.ts'))).hits, diff.hits);
  assert.deepEqual((await run('HEAD')).hits.map(({ line, token }) => [line, token]), [[2, 'XXX']]);
});

test('slop scans a literal historical path with no working directory and a large out-of-scope patch', async (t) => {
  const dir = await scratch(t);
  const git = (...args) => promisify(execFile)('git', args, { cwd: dir, windowsHide: true });
  const commit = (name, ...flags) => git('-c', 'user.name=Ghostship Fixture', '-c', 'user.email=ghostship@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', name, ...flags);
  await git('init', '-q');
  await commit('before', '--allow-empty');
  const folder = join(dir, 'retired', 'ui');
  await mkdir(folder, { recursive: true });
  const spec = join(folder, 'entry[1].js');
  await writeFile(spec, '// TODO in the historical file\n');
  await writeFile(join(dir, 'generated.bundle.js'), Buffer.alloc(65 * 1024 * 1024, 'x'));
  await git('add', '--all');
  await commit('after');
  await git('rm', '-qr', 'retired');
  for (const path of [spec, folder]) {
    const result = JSON.parse((await runCli('sense', 'slop', path, '--diff', 'HEAD~1..HEAD', '--json')).stdout);
    assert.deepEqual(result.hits.map(({ file, line, token }) => [file, line, token]),
      [['retired/ui/entry[1].js', 1, 'TODO']]);
  }
});

test('slop keeps repository-wide rename pairs when scoping a commit range or staged changes', async (t) => {
  const dir = await scratch(t);
  const git = (...args) => promisify(execFile)('git', args, { cwd: dir, windowsHide: true });
  const commit = (name) => git('-c', 'user.name=Ghostship Fixture', '-c', 'user.email=ghostship@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', name);
  const lines = Array.from({ length: 20 }, (_, index) => 'const item' + index + ' = ' + index + ';\n').join('');
  await git('init', '-q');
  for (const folder of ['ui', 'archive', 'other']) await mkdir(join(dir, folder));
  await writeFile(join(dir, 'ui', 'Old.jsx'), lines + '// TODO added to New\n');
  await writeFile(join(dir, 'archive', 'New.jsx'), lines + '// FIXME old New comment\n');
  await git('add', '--all');
  await commit('before');
  await rename(join(dir, 'ui', 'Old.jsx'), join(dir, 'other', 'Old.jsx'));
  await rename(join(dir, 'archive', 'New.jsx'), join(dir, 'ui', 'New.jsx'));
  await writeFile(join(dir, 'ui', 'New.jsx'), lines + '// TODO added to New\n');
  await git('add', '--all');
  const run = async (target, range) => JSON.parse((await runCli('sense', 'slop', target, '--diff', range, '--json')).stdout);
  async function check(range) {
    const full = await run(dir, range);
    assert.deepEqual(full.hits.map(({ file, line, token }) => [file, line, token]), [['ui/New.jsx', 21, 'TODO']]);
    assert.deepEqual(await run(join(dir, 'ui'), range), full);
  }
  await check('HEAD');
  await commit('after');
  await check('HEAD~1..HEAD');
});
