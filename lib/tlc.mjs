import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { writeAtomic } from './platform.mjs';

function dotTokens(source) {
  const tokens = [];
  let index = 0;
  const bare = /(?:-(?=[\d.]))?[\w.\u0080-\uFFFF]+/y;
  while (index < source.length) {
    const char = source[index], pair = source.slice(index, index + 2);
    if (/\s/.test(char)) { index++; continue; }
    if (pair === '//' || char === '#') {
      while (index < source.length && source[index] !== '\n') index++;
      continue;
    }
    if (pair === '/*') {
      const end = source.indexOf('*/', index + 2);
      if (end < 0) throw new Error('Unclosed DOT comment.');
      index = end + 2;
      continue;
    }
    if (char === '"') {
      let text = '', closed = false;
      index++;
      while (index < source.length) {
        const next = source[index++];
        if (next === '"') { closed = true; break; }
        if (next !== '\\') { text += next; continue; }
        const escape = source[index++];
        if (escape === 'n' || escape === 'l' || escape === 'r') text += '\n';
        else if (escape === '"' || escape === '\\') text += escape;
        else if (escape === '\r' && source[index] === '\n') index++;
        else if (escape !== '\n') text += '\\' + escape;
      }
      if (!closed) throw new Error('Unclosed DOT string.');
      tokens.push({ type: 'string', text });
      continue;
    }
    if (pair === '->') { tokens.push({ type: pair }); index += 2; continue; }
    if ('{}[]=;,'.includes(char)) { tokens.push({ type: char }); index++; continue; }
    bare.lastIndex = index;
    const match = bare.exec(source);
    if (!match) throw new Error('Unrecognized DOT token at offset ' + index + '.');
    tokens.push({ type: 'word', text: match[0] });
    index = bare.lastIndex;
  }
  return tokens;
}

export function parseTlcDot(source) {
  const tokens = dotTokens(source), nodes = new Map(), edges = [], initial = new Set();
  let index = 0;
  const is = (type) => tokens[index]?.type === type;
  const keyword = (word) => is('word') && tokens[index].text.toLowerCase() === word;
  const eat = (type) => { if (!is(type)) return false; index++; return true; };
  const expect = (type) => { if (!eat(type)) throw new Error('Expected ' + type + ' in DOT.'); };
  const isId = () => is('word') || is('string');
  const id = () => {
    if (!isId()) throw new Error('Expected a DOT identifier or quoted value.');
    return tokens[index++].text;
  };
  function attributes() {
    const result = new Map();
    while (eat('[')) {
      while (!eat(']')) {
        if (eat(',') || eat(';')) continue;
        const key = id();
        expect('=');
        result.set(key, id());
      }
    }
    return result;
  }
  function addNode(id, attrs = new Map()) {
    const previous = nodes.get(id);
    const label = attrs.get('label') ?? previous?.label ?? id;
    nodes.set(id, { id, label, ...(attrs.has('tooltip') || previous?.tooltip
      ? { tooltip: attrs.get('tooltip') ?? previous.tooltip } : {}) });
    if (attrs.get('style') === 'filled' && !attrs.has('fillcolor')) initial.add(id);
  }
  function block(skip) {
    expect('{');
    while (!eat('}')) {
      if (eat(';') || eat(',')) continue;
      if (keyword('subgraph') || is('{')) {
        const name = keyword('subgraph') ? (index++, isId() ? id() : '') : '';
        block(skip || name === 'cluster_legend');
        continue;
      }
      const defaults = ['graph', 'node', 'edge'].some(keyword) && tokens[index + 1]?.type === '[';
      const from = id();
      if (eat('=')) { id(); continue; }
      const chain = [from];
      while (eat('->')) chain.push(id());
      const attrs = attributes();
      if (skip || defaults) continue;
      if (chain.length === 1) {
        addNode(from, attrs);
      } else {
        for (const node of chain) if (!nodes.has(node)) addNode(node);
        for (let offset = 1; offset < chain.length; offset++) {
          edges.push({ from: chain[offset - 1], to: chain[offset], action: attrs.get('label') ?? '' });
        }
      }
    }
  }
  if (keyword('strict')) index++;
  if (!keyword('digraph')) throw new Error('Expected a DOT digraph.');
  index++;
  if (isId()) id();
  block(false);
  if (index !== tokens.length) throw new Error('Unexpected tokens after the DOT digraph.');
  return { nodes: [...nodes.values()], edges, initial: [...initial] };
}

export function parseTlcTrace(stdout) {
  const trace = [];
  let current, stateMessage = false;
  function finish() {
    if (!current) return;
    const state = current.lines.join('\n').trim();
    const { lines, ...event } = current;
    trace.push({ ...event, state });
    current = undefined;
  }
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('@!@!@ENDMSG ')) { finish(); stateMessage = false; continue; }
    if (line.startsWith('@!@!@STARTMSG ')) { stateMessage = /^@!@!@STARTMSG \d+:4 /.test(line); continue; }
    const state = (stateMessage && !current ? /^(?:State )?(\d+):[ \t]*(.*)$/ : /^State (\d+):[ \t]*(.*)$/).exec(line);
    const loop = /^(?:(?:State )?\d+: )?Back to state:? (\d+):?[ \t]*(.*)$/i.exec(line);
    if (loop) {
      finish();
      trace.push({ step: Number(loop[1]), action: loop[2], kind: 'back_to_state', state: null });
    } else if (state) {
      finish();
      current = { step: Number(state[1]), action: state[2], lines: [] };
    } else if (!line.trim()) {
      if (current?.lines.length) finish();
    } else if (/^(?:Error:|Warning:|Finished in |Progress\(|\d+ states? generated)/.test(line)) {
      finish();
    } else if (current) current.lines.push(line);
  }
  finish();
  return trace;
}

function makeTracePath(graph, trace) {
  const byLabel = new Map();
  for (const { id, label, tooltip } of graph.nodes) {
    for (const text of new Set([label, tooltip].filter(Boolean))) {
      const key = text.trim();
      byLabel.set(key, byLabel.has(key) ? null : id);
    }
  }
  const steps = new Map(), path = [];
  const usedIds = new Set(graph.nodes.map(({ id }) => id));
  for (const { step, state, action, kind } of trace) {
    const previous = path.at(-1)?.id;
    let id = kind === 'back_to_state' ? steps.get(step) : byLabel.get(state);
    if (!id && /^Stuttering\b/i.test(action)) id = previous;
    if (!id && state) {
      id = 'trace-' + step;
      while (usedIds.has(id)) id += '-';
      usedIds.add(id);
      graph.nodes.push({ id, label: state });
      byLabel.set(state, id);
    }
    if (!id) continue;
    if (kind !== 'back_to_state') steps.set(step, id);
    if (!previous && !graph.initial.includes(id)) graph.initial.push(id);
    let edge = graph.edges.find((candidate) => candidate.from === previous && candidate.to === id);
    if (previous && !edge) {
      edge = { from: previous, to: id, action };
      graph.edges.push(edge);
    }
    if (edge && !edge.action) edge.action = action;
    path.push({ id, action: edge?.action ?? action });
  }
  return path;
}

export function tlcCommand(path, platform = process.platform) {
  const extension = extname(path).toLowerCase();
  if (platform === 'win32' && ['.cmd', '.bat'].includes(extension)) {
    throw new Error('TLC batch wrappers cannot run directly on Windows. Use --tlc path/to/tla2tools.jar.');
  }
  if (extension === '.jar') return ['java', '-cp', resolve(path), 'tlc2.TLC'];
  return [isAbsolute(path) || !/[\\/]/.test(path) ? path : resolve(path)];
}

export function tlcStatus(exitCode) {
  if (exitCode === 0) return 'completed';
  if ([10, 11, 12, 13, 14].includes(exitCode)) return 'counterexample';
  return 'tool_error';
}

export async function collectTlcGraph(dot, trace) {
  try {
    const source = await readFile(dot, 'utf8');
    if (!source.trim()) throw new Error('TLC did not write DOT.');
    const graph = parseTlcDot(source);
    const paths = [makeTracePath(graph, trace)];
    return { nodes: graph.nodes, edges: graph.edges, initial: graph.initial, graph, paths };
  } catch (error) {
    return { mermaidUnavailableReason: error.message };
  }
}

export async function runTlc(spec, { out, config, tlc }) {
  const [file, ...prefix] = tlcCommand(tlc ?? process.env.GHOSTSHIP_TLC ?? 'tlc');
  const dot = join(out, 'tlc.dot');
  // Tool mode emits message boundaries and keeps TLC from generating trace modules beside the spec.
  const args = [...prefix, '-metadir', join(out, 'tlc-meta'), '-dump', 'dot', dot, '-tool'];
  if (config) args.push('-config', resolve(config));
  args.push(basename(spec));
  await writeAtomic(dot, '');
  let exitCode = 0, stdout = '', stderr = '', toolError;
  try {
    ({ stdout, stderr } = await promisify(execFile)(file, args,
      { cwd: dirname(spec), windowsHide: true, maxBuffer: 32 * 1024 * 1024 }));
  } catch (error) {
    ({ stdout = '', stderr = '' } = error);
    exitCode = typeof error.code === 'number' ? error.code : null;
    if (exitCode === null) toolError = 'Could not run TLC (' + (error.code ?? error.signal) +
      '). Set --tlc or GHOSTSHIP_TLC to an executable or path/to/tla2tools.jar.';
  }
  const status = tlcStatus(exitCode);
  if (status === 'tool_error' && !toolError) toolError = 'TLC exited with code ' + exitCode + '.';
  const trace = status === 'counterexample' ? parseTlcTrace(stdout) : [];
  const result = { mode: 'tlc', status, exitCode, trace, stdout, stderr, ...(toolError && { toolError }) };
  return { ...result, ...await collectTlcGraph(dot, trace) };
}
