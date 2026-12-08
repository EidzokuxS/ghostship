import { execFile } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const js = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);
const c = new Set(['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp']);
const python = new Set(['.py', '.pyi']);
const shell = new Set(['.sh', '.bash', '.zsh', '.ksh', '.fish']);
const yaml = new Set(['.yml', '.yaml']);
const html = new Set(['.html', '.htm']);
const xml = new Set(['.xhtml', '.xml', '.svg']);
const generatedDirs = new Set(['node_modules', 'dist', 'build', 'coverage']);
const marker = /\b(?:TODO|FIXME|HACK|XXX|WORKAROUND|KLUDGE|TEMPORARY)\b/gi;
const suppression = /(?:@ts-(?:ignore|expect-error|nocheck)\b|\b(?:eslint-disable(?:-next-line|-line)?|prettier-ignore|stylelint-disable(?:-next-line|-line)?|cspell:disable(?:-next-line|-line)?|biome-ignore(?:-all)?|noqa|nosemgrep|no-sonar|nosonar|nolint(?:nextline|begin|end)?)\b|\b(?:type:\s*ignore|(?:pylint:|shellcheck|rubocop:)\s*disable)\b)/gi;
const timers = new Set(['setTimeout', 'setInterval', 'requestAnimationFrame', 'requestIdleCallback']);
const rawTextTags = new Set(['script', 'style', 'title', 'textarea', 'iframe', 'xmp', 'noembed', 'noframes', 'plaintext']);

function dialect(file) {
  const ext = extname(file.replace(/\.map$/i, '')).toLowerCase();
  if (ext === '.jsx') return 'jsx';
  if (ext === '.tsx') return 'tsx';
  if (js.has(ext)) return 'js';
  if (c.has(ext)) return 'c';
  if (python.has(ext)) return 'python';
  if (shell.has(ext) || /^\.(?:bashrc|zshrc|profile)$/.test(basename(file))) return 'shell';
  if (yaml.has(ext)) return 'yaml';
  if (html.has(ext)) return 'html';
  if (xml.has(ext)) return 'xml';
}

function lexicalTokens(source, language) {
  const jsxEnabled = language === 'jsx' || language === 'tsx';
  const javascript = language === 'js' || jsxEnabled;
  const markup = language === 'html' || language === 'xml';
  const tokens = [], word = /[\w$\u0080-\uFFFF]+/y, controls = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
  const regexPrefix = new Set(['(', '{', '[', '=', ',', ':', ';', '!', '?', '&', '|', '+', '*', '%', '~',
    '^', '-', '<', '>', 'return', 'throw', 'case', 'yield', 'await', 'else', 'do', '=>', 'control-close']);
  let index = 0, line = 1, lineStart = 0;
  const heredocs = [];
  const failedJsx = new Set(), jsxName = /<([\w$][\w$.:-]*)(?=[\s/>,=])/y;
  function advance(end) {
    while (index < end) if (source[index++] === '\n') { line++; lineStart = index; }
  }
  function eol(from = index) {
    const end = source.indexOf('\n', from);
    return end < 0 ? source.length : end;
  }
  function comment(end) {
    tokens.push({ type: 'comment', text: source.slice(index, end), line });
    advance(end);
  }
  function until(start, closing) {
    const end = source.indexOf(closing, start);
    return end < 0 ? source.length : end + closing.length;
  }
  function jsCommentEnd(cursor) {
    if (source.startsWith('//', cursor)) return eol(cursor);
    if (source.startsWith('/*', cursor)) return until(cursor + 2, '*/');
  }
  function skipJsTrivia(cursor) {
    while (cursor < source.length) {
      if (/\s/.test(source[cursor])) cursor++;
      else {
        const end = jsCommentEnd(cursor);
        if (end === undefined) break;
        cursor = end;
      }
    }
    return cursor;
  }
  function isTypeParameter(name, afterName) {
    if (!/^[a-zA-Z_$][\w$]*$/.test(name)) return false;
    let cursor = skipJsTrivia(afterName);
    if (name === 'const') {
      word.lastIndex = cursor;
      if (!word.exec(source)) return false;
      cursor = skipJsTrivia(word.lastIndex);
    }
    if (source[cursor] === ',' || source[cursor] === '=') return true;
    word.lastIndex = cursor;
    if (word.exec(source)?.[0] !== 'extends') return false;
    return !['=', '>', '/'].includes(source[skipJsTrivia(word.lastIndex)]);
  }
  function quoted(quote, triple = false) {
    const delimiter = triple ? quote.repeat(3) : quote;
    advance(index + delimiter.length);
    while (index < source.length) {
      if (language === 'yaml' && quote === "'" && source.startsWith("''", index)) {
        advance(index + 2);
        continue;
      }
      if (source.startsWith(delimiter, index)) { advance(index + delimiter.length); return; }
      if (source[index] === '\\' && !markup && !(language === 'shell' && quote === "'")
        && !(language === 'yaml' && quote === "'")) {
        advance(Math.min(index + 2, source.length));
      } else advance(index + 1);
    }
  }
  function regexEnd() {
    let inClass = false;
    for (let cursor = index + 1; cursor < source.length && !/[\r\n]/.test(source[cursor]); cursor++) {
      const char = source[cursor];
      if (char === '\\') { cursor++; continue; }
      if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) {
        while (/[a-z]/i.test(source[cursor + 1] ?? '')) cursor++;
        return cursor + 1;
      }
    }
  }
  function template() {
    advance(index + 1);
    while (index < source.length) {
      if (source[index] === '\\') advance(Math.min(index + 2, source.length));
      else if (source[index] === '\x60') { advance(index + 1); return; }
      else if (source[index] === '$' && source[index + 1] === '{') { advance(index + 2); scan(true); }
      else advance(index + 1);
    }
  }
  function skipHeredocs() {
    for (const { delimiter, stripTabs } of heredocs.splice(0)) {
      while (index < source.length) {
        const end = eol();
        const text = source.slice(index, end).replace(/\r$/, '');
        advance(Math.min(end + 1, source.length));
        if ((stripTabs ? text.replace(/^\t+/, '') : text) === delimiter) break;
      }
    }
  }
  function skipYamlScalar() {
    const prefix = source.slice(lineStart, index);
    const parentIndent = /^ *(?:- +)*- *$/.test(prefix) ? prefix.lastIndexOf('-') : /^ *(?:- +)*/.exec(prefix)[0].length;
    const header = source.slice(index, eol());
    const explicit = /^[|>][+-]?([1-9])/.exec(header);
    let contentIndent = explicit ? parentIndent + Number(explicit[1]) : null;
    const hash = /^([|>][1-9+-]{0,2}\s+)(#.*)$/.exec(header);
    if (hash) { advance(index + hash[1].length); comment(eol()); }
    advance(Math.min(eol() + 1, source.length));
    while (index < source.length) {
      const end = eol(), next = source.slice(index, end);
      if (next.trim()) {
        const indent = /^ */.exec(next)[0].length;
        if (indent < (contentIndent ?? parentIndent + 1)) break;
        contentIndent ??= indent;
      }
      advance(Math.min(end + 1, source.length));
    }
  }
  function jsx(inText = false) {
    if (failedJsx.has(index)) return false;
    const start = { index, line, lineStart, length: tokens.length };
    jsxName.lastIndex = index;
    const name = jsxName.exec(source)?.[1];
    if (!name && !source.startsWith('<>', index)) return false;
    if (name) {
      const afterName = jsxName.lastIndex;
      if ([',', '='].includes(source[afterName])) return false;
      if (!inText && language === 'tsx' && isTypeParameter(name, afterName)) return false;
    }
    advance(index + (name?.length ?? 0) + 1);
    if (name) {
      while (index < source.length && source[index] !== '>') {
        const char = source[index];
        if (source.startsWith('/>', index)) { advance(index + 2); return true; }
        const end = jsCommentEnd(index);
        if (char === '{') { advance(index + 1); scan(true); }
        else if (char === '"' || char === "'") advance(until(index + 1, char));
        else if (end !== undefined) comment(end);
        else advance(index + 1);
      }
    }
    advance(Math.min(index + 1, source.length));
    const closing = '</' + (name ?? '');
    while (index < source.length) {
      const char = source[index];
      if (source.startsWith(closing, index) && /[\s>]/.test(source[index + closing.length] ?? '')) {
        const end = source.indexOf('>', index + closing.length);
        if (end < 0) break;
        advance(end + 1);
        return true;
      }
      if (source.startsWith('</', index)) break;
      if (char === '{') { advance(index + 1); scan(true); }
      // A raw '<' cannot occur in JSX text. Propagate a child's failure
      // instead of retrying the same suffix as text in every ancestor.
      else if (char === '<') { if (!jsx(true)) break; }
      else advance(index + 1);
    }
    failedJsx.add(start.index);
    ({ index, line, lineStart } = start);
    tokens.length = start.length;
    return false;
  }
  function scan(interpolation = false) {
    let braces = 0, previous, arithmetic = 0;
    const parens = [];
    while (index < source.length) {
      const char = source[index], pair = source.slice(index, index + 2);
      const before = source[index - 1];
      if (/\s/.test(char)) {
        advance(index + 1);
        if (char === '\n' && heredocs.length && before !== '\\') skipHeredocs();
        continue;
      }
      if (markup) {
        if (source.startsWith('<!--', index)) comment(until(index + 4, '-->'));
        else if (source.startsWith('<![CDATA[', index)) advance(until(index + 9, ']]>'));
        else if (char === '<' && /[a-z/!?]/i.test(source[index + 1] ?? '')) {
          const tag = /^<([a-z][\w-]*)/i.exec(source.slice(index, index + 20))?.[1].toLowerCase();
          advance(index + 1);
          let selfClosing = false;
          while (index < source.length && source[index] !== '>') {
            if (source[index] === '=') {
              advance(index + 1);
              while (/[\t\n\f\r ]/.test(source[index] ?? '')) advance(index + 1);
              if (source[index] === '"' || source[index] === "'") quoted(source[index]);
              else while (index < source.length && !/[\t\n\f\r >]/.test(source[index])) advance(index + 1);
            } else {
              selfClosing = source.startsWith('/>', index);
              if (source[index] === '"' || source[index] === "'") quoted(source[index]);
              else advance(index + 1);
            }
          }
          if (index < source.length) advance(index + 1);
          if (language === 'html' && !selfClosing && rawTextTags.has(tag)) {
            const endTag = new RegExp('</' + tag + '(?=[\\s/>])', 'gi');
            endTag.lastIndex = index;
            const end = tag === 'plaintext' ? null : endTag.exec(source);
            advance(end?.index ?? source.length);
          }
        } else advance(index + 1);
        continue;
      }
      if (javascript || language === 'c') {
        const end = jsCommentEnd(index);
        if (end !== undefined) { comment(end); continue; }
      }
      if (char === '#' && (language === 'python' ||
        (language === 'shell' && (!before || /[\s;|&()<>]/.test(before))) ||
        (language === 'yaml' && (!before || /\s/.test(before))))) {
        comment(eol());
        continue;
      }
      if (language === 'shell' && char === '\\') { advance(Math.min(index + 2, source.length)); continue; }
      if (language === 'shell') {
        if (source.startsWith('$((', index) || (!arithmetic && pair === '((')) {
          arithmetic += 2;
          advance(index + (char === '$' ? 3 : 2));
          continue;
        }
        if (arithmetic && char === '(') arithmetic++;
        if (arithmetic && char === ')') arithmetic--;
      }
      if (language === 'shell' && !arithmetic && pair === '<<' && before !== '<') {
        const heredoc = /^<<(-)?[ \t]*(['"]?)([a-zA-Z_][\w-]*)\2(?=[\s;|&)]|$)/.exec(source.slice(index, eol()));
        if (heredoc) {
          heredocs.push({ delimiter: heredoc[3], stripTabs: Boolean(heredoc[1]) });
          advance(index + heredoc[0].length);
          continue;
        }
      }
      const scalarStart = language !== 'yaml' || /(?:^\s*|(?:[:[{,]|^\s*[-?])\s*)$/.test(source.slice(lineStart, index));
      if (language === 'yaml' && scalarStart && (char === '|' || char === '>') &&
        /^[|>][1-9+-]{0,2}\s*(?:#.*)?\r?$/.test(source.slice(index, eol()))) { skipYamlScalar(); continue; }

      const tokenLine = line, expressionStart = !previous || regexPrefix.has(previous);
      let text = char;
      const raw = language === 'c' && /[RuUL]/.test(char)
        ? /^(?:u8|u|U|L)?R"([^ ()\\\t\r\n]{0,16})\(/.exec(source.slice(index, index + 24)) : null;
      if (raw) {
        advance(until(index + raw[0].length, ')' + raw[1] + '"'));
        text = 'literal';
      } else if ((char === "'" || char === '"') && scalarStart) {
        quoted(char, language === 'python' && source.startsWith(char.repeat(3), index));
        text = 'literal';
      } else if (jsxEnabled && char === '<' && expressionStart && jsx()) {
        text = 'literal';
      } else if (char === '\x60' && javascript) {
        template();
        text = 'literal';
      } else if (char === '\x60' && language === 'shell') {
        quoted(char);
        text = 'literal';
      } else {
        const end = char === '/' && javascript && expressionStart ? regexEnd() : null;
        if (end) {
          advance(end);
          text = 'literal';
        } else {
          if (interpolation && char === '}' && braces === 0) { advance(index + 1); return; }
          if (char === '{') braces++;
          if (char === '}') braces--;
          word.lastIndex = index;
          text = word.exec(source)?.[0] ?? (['=>', '++', '--'].includes(pair) ? pair : char);
          advance(index + text.length);
        }
      }
      tokens.push({ type: 'code', text, line: tokenLine });
      if (text === '(') parens.push(controls.has(previous));
      previous = text === ')' && parens.pop() ? 'control-close' : text;
    }
  }
  scan();
  return tokens;
}

export function scanSource(file, source, { includeGenerated = false, ranges } = {}) {
  const language = dialect(file);
  if (!language) return [];
  const lines = source.split(/\r?\n/), tokens = lexicalTokens(source, language), hits = [];
  function report(line, category, token) {
    if (!includeGenerated && lines[line - 1].length > 1000) return;
    if (ranges && !ranges.some(([start, count]) => line >= start && line < start + count)) return;
    hits.push({ file, line, category, token, snippet: lines[line - 1].trim() });
  }
  const comments = new Set(), code = [];
  for (const token of tokens) {
    if (token.type === 'code') { code.push(token); continue; }
    for (const [offset, text] of token.text.split('\n').entries()) {
      const line = token.line + offset;
      comments.add(line);
      for (const match of text.matchAll(marker)) report(line, 'marker_comment', match[0]);
      for (const match of text.matchAll(suppression)) report(line, 'suppression_comment', match[0]);
    }
  }
  if (['js', 'jsx', 'tsx', 'c'].includes(language)) {
    const stack = [], closing = new Map(), commentLines = [...comments].sort((a, b) => a - b);
    for (const [index, token] of code.entries()) {
      if (token.text === '(') stack.push(index);
      if (token.text === ')' && stack.length) closing.set(stack.pop(), index);
    }
    let nextComment = 0;
    for (const [index, { text, line }] of code.entries()) {
      if (!timers.has(text) || code[index + 1]?.text !== '(' || code[index - 1]?.text === 'function') continue;
      const close = closing.get(index + 1);
      const following = code[close + 1];
      if (following?.text === '{' && following.line === code[close].line) continue;
      while (commentLines[nextComment] < line - 1) nextComment++;
      if (commentLines[nextComment] <= (code[close]?.line ?? line)) report(line, 'timer_with_comment', text);
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

const exec = promisify(execFile);
async function git(cwd, args) {
  const { stdout } = await exec('git', args, { cwd, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return stdout;
}

export function readDiff(diff) {
  if (!diff) return [];
  const boundary = diff.indexOf('\0\0');
  if (boundary < 0) throw new Error('Expected NUL-separated Git diff metadata before the patch.');
  const metadata = diff.slice(0, boundary).split('\0'), files = [], patchFiles = [];
  for (let index = 0; index < metadata.length;) {
    const fields = metadata[index++].split(' ');
    const status = fields.at(-1), firstPath = metadata[index++];
    const file = /^[RC]/.test(status) ? metadata[index++] : firstPath;
    const entry = { file, regular: fields[1]?.startsWith('100'), ranges: [] };
    files.push(entry);
    patchFiles.push(entry);
    // A type change is one raw record but a deletion and an addition in the patch.
    if (status === 'T') patchFiles.push(entry);
  }
  let fileIndex = -1;
  for (const line of diff.slice(boundary + 2).split('\n')) {
    if (line.startsWith('diff --git ')) fileIndex++;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && patchFiles[fileIndex]) patchFiles[fileIndex].ranges.push([Number(hunk[1]), Number(hunk[2] ?? 1)]);
  }
  if (fileIndex !== patchFiles.length - 1) throw new Error('Could not align Git diff metadata with patch files.');
  return files;
}

function ignored(path, includeGenerated) {
  const parts = path.split('/');
  return parts.includes('.git') || (!includeGenerated && (parts.some((part) => generatedDirs.has(part))
    || /\.(?:min|bundle)\.|\.map$/i.test(parts.at(-1))));
}

async function changedFiles(target, range, includeGenerated) {
  let cwd = target;
  while (true) {
    const info = await lstat(cwd).catch((error) => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    });
    if (info?.isDirectory()) break;
    const parent = dirname(cwd);
    if (parent === cwd) throw new Error('No existing directory for ' + target + '.');
    cwd = parent;
  }
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).toString().trim();
  const scope = relative(root, target).split(sep).join('/');
  if (scope === '..' || scope.startsWith('../') || isAbsolute(scope)) throw new Error('Scan path is outside the Git root.');
  const match = /^(.*?)(\.\.\.|\.\.)(.*?)$/.exec(range);
  const ref = async (value) => (await git(root, ['rev-parse', '--verify', '--end-of-options', (value || 'HEAD') + '^{commit}']))
    .toString().trim();
  const left = await ref(match?.[1] ?? range), right = match ? await ref(match[3]) : null;
  const comparison = right ? left + match[2] + right : left;
  const inScope = (file) => !scope || file === scope || file.startsWith(scope + '/');
  const flags = ['--no-ext-diff', '--no-textconv', '--color=never'];
  const patch = async (renames, pathspecs = []) => readDiff((await git(root,
    ['diff', '-z', '--unified=0', renames, '--raw', '--patch', '--diff-filter=ACMRT', ...flags,
      comparison, '--', ...pathspecs])).toString());
  let entries;
  if (scope) {
    // Scope the patch only after Git chooses rename pairs across the repository.
    const metadata = await git(root, ['diff', '-z', '-M', '--name-status', '--diff-filter=R', ...flags, comparison, '--']);
    const fields = metadata.toString().split('\0');
    const pathspecs = [':(literal)' + scope], pairs = [];
    for (let index = 0; index + 2 < fields.length; index += 3) {
      const [status, from, to] = fields.slice(index, index + 3);
      if (!inScope(to)) continue;
      pathspecs.push(':(exclude,literal)' + to);
      if (status !== 'R100' && dialect(to) && !ignored(to, includeGenerated)) pairs.push([from, to]);
    }
    entries = await patch('--no-renames', pathspecs);
    for (const [from, to] of pairs) {
      // Exclude descendants in case a paired file path is a directory on the other side.
      entries.push(...await patch('-M', [':(literal)' + from, ':(literal)' + to,
        ':(exclude,literal)' + from + '/', ':(exclude,literal)' + to + '/']));
    }
    entries.sort((a, b) => a.file < b.file ? -1 : Number(a.file > b.file));
  } else entries = await patch('-M');
  const files = [];
  for (const { file, regular, ranges } of entries) {
    if (!regular || !ranges.some(([, count]) => count > 0) || !dialect(file) || ignored(file, includeGenerated)) continue;
    if (!inScope(file)) continue;
    const data = right ? await git(root, ['show', '--no-textconv', right + ':' + file]) : await readFile(join(root, file));
    files.push({ file, data, ranges });
  }
  return files;
}

export async function scanSlop(path, { diff, includeGenerated } = {}) {
  const target = resolve(path);
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const hits = [];
  const summary = { marker_comment: 0, suppression_comment: 0, timer_with_comment: 0 };
  function scan(file, data, ranges) {
    if (data.includes(0)) return;
    let source;
    try { source = utf8.decode(data); } catch { return; }
    hits.push(...scanSource(file, source, { includeGenerated, ranges }));
  }
  async function walk(absolute, file) {
    if (ignored(file, includeGenerated)) return;
    const info = await lstat(absolute);
    if (info.isDirectory()) {
      for (const entry of (await readdir(absolute)).sort()) await walk(join(absolute, entry), file ? file + '/' + entry : entry);
    } else if (info.isFile() && dialect(file)) scan(file, await readFile(absolute));
  }
  if (diff) {
    for (const { file, data, ranges } of await changedFiles(target, diff, includeGenerated)) scan(file, data, ranges);
  } else {
    if (ignored(target.split(sep).join('/'), includeGenerated)) return { hits, summary };
    const info = await lstat(target);
    await walk(target, info.isDirectory() ? '' : basename(target));
  }
  for (const { category } of hits) summary[category]++;
  return { hits, summary };
}
