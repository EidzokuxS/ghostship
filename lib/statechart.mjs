import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDir, pathKey, writeAtomic, writeJson } from './platform.mjs';
import { runTlc } from './tlc.mjs';

export function canonicalState(state, root = '$') {
  const ancestors = new Set();
  const reject = (path, reason) => { throw new TypeError('Invalid state at ' + path + ': ' + reason + '.'); };
  const propertyPath = (path, key) => path + (/^[a-zA-Z_$][\w$]*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']');
  function read(object, key, path) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      reject(path, 'expected an enumerable data value');
    }
    return visit(descriptor.value, path);
  }
  function visit(value, path) {
    // The canonical key also supplies each model callback's JSON snapshot.
    if (Object.is(value, -0)) reject(path, 'expected a finite JSON value that round-trips (received -0)');
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) {
      return JSON.stringify(value);
    }
    if (typeof value !== 'object') reject(path, 'expected a finite JSON value');
    if (ancestors.has(value)) reject(path, 'circular reference');
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      reject(path, 'expected an array or plain object');
    }
    const keys = Reflect.ownKeys(value);
    for (const key of keys) {
      if (typeof key === 'symbol') reject(path + '[' + String(key) + ']', 'symbol key');
      if (array && key !== 'length' && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) {
        reject(propertyPath(path, key), 'extra array property');
      }
    }
    ancestors.add(value);
    let result;
    if (array) {
      const entries = [];
      for (let index = 0; index < value.length; index++) entries.push(read(value, index, path + '[' + index + ']'));
      result = '[' + entries.join(',') + ']';
    } else {
      result = '{' + keys.sort().map((key) => JSON.stringify(key) + ':' + read(value, key, propertyPath(path, key))).join(',') + '}';
    }
    ancestors.delete(value);
    return result;
  }
  return visit(state, root);
}

function jsonModel({ initial, transitions, terminals = [], invariants = [] }) {
  if (![transitions, terminals, invariants].every(Array.isArray)) {
    throw new TypeError('Expected JSON arrays for transitions, terminals and invariants.');
  }
  const next = new Map(), terminalKeys = new Set(terminals.map((state, index) => canonicalState(state, 'terminals[' + index + ']')));
  for (const [index, { from, action, to }] of transitions.entries()) {
    const key = canonicalState(from, 'transitions[' + index + '].from');
    canonicalState(to, 'transitions[' + index + '].to');
    if (typeof action !== 'string') throw new TypeError('transitions[' + index + '].action must be a string.');
    if (!next.has(key)) next.set(key, []);
    next.get(key).push({ action, state: to });
  }
  const predicates = new Map();
  for (const [index, { name, forbiddenStates }] of invariants.entries()) {
    if (typeof name !== 'string' || !name || predicates.has(name) || !Array.isArray(forbiddenStates)) {
      throw new TypeError('invariants[' + index + '] requires a unique name and a forbiddenStates array.');
    }
    const keys = new Set(forbiddenStates.map((state, offset) =>
      canonicalState(state, 'invariants[' + index + '].forbiddenStates[' + offset + ']')));
    predicates.set(name, (state) => !keys.has(canonicalState(state)));
  }
  return { initial, step: (state) => next.get(canonicalState(state)) ?? [],
    isTerminal: (state) => terminalKeys.has(canonicalState(state)), invariants: Object.fromEntries(predicates) };
}

export async function exploreModel(model, maxStates) {
  const { initial, step, isTerminal, describe, invariants = {} } = model;
  if (typeof step !== 'function') throw new TypeError('A module spec must export a step(state) function.');
  const predicates = Object.entries(invariants);
  for (const [name, predicate] of predicates) {
    if (typeof predicate !== 'function') throw new TypeError('Invariant ' + name + ' must be a function.');
  }
  const keys = new Map(), nodes = [], edges = [], deadlocks = [], parents = [], witnesses = new Map();
  let truncated = false;
  async function visit(key, parent) {
    const id = 's' + nodes.length;
    const label = describe ? String(await describe(JSON.parse(key))) : key;
    const terminal = !!(await isTerminal?.(JSON.parse(key)));
    const node = { id, label, state: JSON.parse(key), terminal };
    keys.set(key, node);
    nodes.push(node);
    parents.push(parent);
    return node;
  }
  await visit(canonicalState(initial), null);
  for (let index = 0; index < nodes.length; index++) {
    const { id, state, terminal } = nodes[index];
    for (const [name, predicate] of predicates) {
      if (!await predicate(structuredClone(state)) && !witnesses.has(name)) witnesses.set(name, index);
    }
    const next = await step(structuredClone(state));
    if (!Array.isArray(next)) throw new TypeError('step(state) must return an array.');
    if (!next.length && !terminal) deadlocks.push(id);
    for (const [offset, { action, state }] of next.entries()) {
      if (typeof action !== 'string') throw new TypeError(id + ' transition ' + offset + ' requires a string action.');
      const key = canonicalState(state, id + '.transitions[' + offset + '].state');
      let successor = keys.get(key);
      if (!successor) {
        if (keys.size >= maxStates) { truncated = true; continue; }
        successor = await visit(key, { index, action });
      }
      edges.push({ from: id, action, to: successor.id });
    }
  }
  const counterexamples = [...witnesses].map(([invariant, index]) => {
    const path = [];
    for (let cursor = index; cursor !== undefined; cursor = parents[cursor]?.index) {
      const { id, state } = nodes[cursor];
      path.push({ id, state, action: parents[cursor]?.action ?? null });
    }
    return { invariant, path: path.reverse() };
  });
  return { nodes, edges, initial: [nodes[0].id], deadlocks, counterexamples, truncated };
}

function diagramLabel(value) {
  const text = String(value).replace(/[\u0000-\u001f\u007f"<>[\]{}%&:\\;]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 72 ? text.slice(0, 69).trimEnd() + '...' : text;
}

export function renderMermaid({ nodes, edges, initial }, paths, limit) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const prioritized = new Set(paths.flatMap((path) => path.map(({ id }) => id)));
  for (const { id } of nodes) prioritized.add(id);
  const selected = [...prioritized].slice(0, limit);
  const ids = new Map(selected.map((id, index) => [id, 's' + index]));
  const lines = ['stateDiagram-v2'];
  for (const [id, safeId] of ids) {
    const label = diagramLabel(byId.get(id).label) || safeId;
    lines.push('    state "' + label + '" as ' + safeId);
  }
  for (const id of initial) if (ids.has(id)) lines.push('    [*] --> ' + ids.get(id));
  const visible = edges.filter(({ from, to }) => ids.has(from) && ids.has(to));
  const remaining = new Set(visible);
  const ordered = [];
  for (const path of paths) for (let index = 1; index < path.length; index++) {
    const { id, action } = path[index];
    const edge = visible.find((candidate) => candidate.from === path[index - 1].id
      && candidate.to === id && candidate.action === action);
    if (remaining.delete(edge)) ordered.push(edge);
  }
  for (const { from, to, action } of [...ordered, ...remaining]) {
    const label = diagramLabel(action);
    lines.push('    ' + ids.get(from) + ' --> ' + ids.get(to) + (label ? ' : ' + label : ''));
  }
  for (const [id, safeId] of ids) if (byId.get(id).terminal) lines.push('    ' + safeId + ' --> [*]');
  lines.push('    %% Omitted ' + (nodes.length - ids.size) + ' nodes, ' + (edges.length - visible.length) + ' edges');
  return lines.join('\n') + '\n';
}

export async function statechart(spec, { out, config, tlc, maxStates, diagramStates }) {
  const path = resolve(spec), extension = extname(path).toLowerCase();
  const json = join(out, 'statechart.json'), diagram = join(out, 'statechart.mmd');
  const outputs = [json, diagram];
  if (extension === '.tla') {
    config ||= path.slice(0, -extension.length) + '.cfg';
    outputs.push(join(out, 'tlc.dot'), join(out, 'tlc-meta'));
  }
  const inputs = new Map([path, ...(config ? [resolve(config)] : [])].map((file) => [pathKey(file), file]));
  for (const file of outputs) {
    const input = inputs.get(pathKey(file));
    if (input) throw new Error('Output path ' + file + ' conflicts with input ' + input + '.');
  }
  let result, graph, paths;
  if (extension === '.tla') {
    await ensureDir(out);
    ({ graph, paths, ...result } = await runTlc(path, { out, config, tlc }));
  } else {
    if (!['.json', '.mjs'].includes(extension)) throw new Error('Use a .json, .mjs or .tla spec.');
    if (config || tlc) throw new Error('--config and --tlc require a .tla spec.');
    const model = extension === '.json' ? jsonModel(JSON.parse(await readFile(path, 'utf8'))) : await import(pathToFileURL(path));
    graph = await exploreModel(model, maxStates);
    paths = graph.counterexamples.map(({ path }) => path);
    result = { mode: 'model', ...graph };
    await ensureDir(out);
  }
  const mermaid = graph ? renderMermaid(graph, paths, diagramStates) : null;
  result = { spec: path, ...result, mermaid };
  await writeAtomic(diagram, mermaid ?? '%% ' + result.mermaidUnavailableReason + '\n');
  await writeJson(json, result);
  return result;
}
