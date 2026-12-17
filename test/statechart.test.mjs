import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalState, exploreModel, renderMermaid } from '../lib/statechart.mjs';
import { collectTlcGraph, parseTlcDot, parseTlcTrace, tlcCommand, tlcStatus } from '../lib/tlc.mjs';
import { jsonAt, runCli, scratch } from './browser-fixture.mjs';

test('canonical state keys sort object keys, retain array order and accept shared acyclic subtrees', () => {
  const shared = { z: 1, a: ['x', null] };
  assert.equal(canonicalState({ b: shared, a: shared }), '{"a":{"a":["x",null],"z":1},"b":{"a":["x",null],"z":1}}');
  assert.notEqual(canonicalState([0, 1]), canonicalState([1, 0]));
  assert.equal(canonicalState(JSON.parse('{"__proto__":9,"dotted.key":1}')), '{"__proto__":9,"dotted.key":1}');
});

test('canonical state rejects non-JSON values and circular references at exact paths', () => {
  for (const bad of [new Set([1]), new Map(), NaN, Infinity, -Infinity, undefined, () => {}, Symbol('state'), 1n, new Date()]) {
    assert.throws(() => canonicalState({ 'odd.key': [false, bad] }), /Invalid state at \$\["odd.key"\]\[1\]/);
  }
  const cycle = { nested: {} };
  cycle.nested.again = cycle;
  assert.throws(() => canonicalState(cycle), /Invalid state at \$\.nested\.again: circular reference/);
  assert.throws(() => canonicalState({ record: { [Symbol('hidden')]: 1 } }), /\$\.record\[Symbol\(hidden\)\]/);
  assert.throws(() => canonicalState([, 1]), /\$\[0\]/);
  assert.throws(() => canonicalState({ get accessor() { throw new Error('must not execute'); } }), /\$\.accessor/);
});

test('BFS checks the initial state before step and distinguishes exact limits, terminals, deadlocks and dropped states', async () => {
  const observed = [];
  const model = {
    initial: { a: 0, b: 0 },
    invariants: {
      initiallyFalse: (state) => { observed.push('check:' + state.a); return state.a !== 0; },
      positive: (state) => state.a !== 2,
    },
    step: (state) => {
      observed.push('step:' + state.a);
      if (state.a === 0) return [{ action: 'terminal', state: { a: 1, b: 0 } }, { action: 'stuck', state: { a: 2, b: 0 } }];
      if (state.a === 1) return [{ action: 'loop', state: { b: 0, a: 0 } }];
      return [];
    },
    isTerminal: (state) => state.a === 1,
  };
  const exact = await exploreModel(model, 3);
  assert.deepEqual(observed.slice(0, 2), ['check:0', 'step:0']);
  assert.deepEqual(exact.counterexamples.map(({ path }) => path.map(({ action }) => action)), [[null], [null, 'stuck']]);
  assert.deepEqual(exact.deadlocks, ['s2']);
  assert.equal(exact.truncated, false);
  assert.equal(exact.edges.at(-1).to, 's0');
  const limited = await exploreModel(model, 2);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.deadlocks, []);
  const terminal = await exploreModel({ initial: 'done', step: () => [], isTerminal: () => true }, 1);
  assert.deepEqual(terminal.deadlocks, []);
  assert.equal(terminal.truncated, false);
});

test('statechart rejects signed zero at its exact path before publishing JSON evidence', async (t) => {
  const dir = await scratch(t), spec = join(dir, 'model.json');
  await writeFile(spec, '{"initial":{"zeros":[-0]},"transitions":[]}');
  await assert.rejects(runCli('sense', 'statechart', spec, '--out', dir, '--json'), (error) =>
    error.stdout === '' && /Invalid state at \$\.zeros\[0\]: expected a finite JSON value.*received -0/.test(error.stderr));
  assert.deepEqual(await readdir(dir), ['model.json']);
  await assert.rejects(exploreModel({
    initial: 0,
    step: () => [{ action: 'negate', state: { count: -0 } }],
  }, 2), /Invalid state at s0\.transitions\[0\]\.state\.count: expected a finite JSON value/);
  assert.equal(canonicalState({ zeros: [0] }), '{"zeros":[0]}');
});

test('statechart checks the implicit TLC config against every output before writing through aliases', async (t) => {
  const dir = await scratch(t), model = join(dir, 'Model.tla'), config = join(dir, 'Model.cfg');
  const out = join(dir, 'out'), alias = join(dir, 'alias');
  await mkdir(out);
  await symlink(out, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(model, '---- MODULE Model ----\n====\n');
  for (const name of ['statechart.json', 'statechart.mmd', 'tlc.dot', 'tlc-meta']) {
    const artifact = join(out, name);
    const contents = 'INIT Init\r\nNEXT Next\r\n';
    await writeFile(artifact, contents);
    await symlink(artifact, config, 'file');
    await assert.rejects(runCli('sense', 'statechart', model, '--out', alias, '--tlc', 'must-not-run'),
      (error) => error.code === 1 && error.stderr.includes('conflicts with input') && error.stderr.includes(name));
    assert.equal(await readFile(config, 'utf8'), contents);
    assert.deepEqual(await readdir(out), [name]);
    await rm(config);
    await rm(artifact);
  }
  await symlink(join(out, 'tlc.dot'), config, 'file');
  const target = await readlink(config);
  await assert.rejects(runCli('sense', 'statechart', model, '--out', alias), /tlc\.dot conflicts with input/);
  assert.deepEqual(await readdir(out), []);
  assert.equal(await readlink(config), target);
});

test('statechart CLI rejects direct and aliased spec or config collisions before writing artifacts', async (t) => {
  const dir = await scratch(t), input = join(dir, 'input'), alias = join(dir, 'alias');
  await mkdir(input);
  await symlink(input, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const run = (spec, out, ...args) => runCli('sense', 'statechart', spec, '--out', out, ...args);
  const model = join(input, 'statechart.json'), bytes = Buffer.from('{"initial":0,"transitions":[]}\r\n');
  await writeFile(model, bytes);
  for (const out of [input, alias]) {
    await assert.rejects(run(model, out), /Output path .*statechart\.json conflicts with input/);
    assert.deepEqual(await readFile(model), bytes);
    assert.deepEqual(await readdir(out), ['statechart.json']);
  }
  const tla = join(dir, 'Model.tla');
  for (const name of ['statechart.mmd', 'tlc.dot']) {
    const configDir = join(input, name + '-config');
    await mkdir(configDir);
    const config = join(alias, name + '-config', name), text = 'INIT Init\r\nNEXT Next\r\n';
    await writeFile(config, text);
    await assert.rejects(run(tla, configDir, '--config', config),
      (error) => error.code === 1 && error.stderr.includes('conflicts with input') && error.stderr.includes(name));
    assert.equal(await readFile(config, 'utf8'), text);
    assert.deepEqual(await readdir(configDir), [name]);
  }
});

test('module CLI shows shortest witness first under the state cap, sanitizes labels and writes atomic artifacts', async (t) => {
  const dir = await scratch(t), spec = join(dir, 'model.mjs'), out = join(dir, 'render');
  await writeFile(spec, [
    'export const initial = "start";',
    'export const describe = (state) => state === "broken" ? \'Bad "state"\\n    fake --> fake; %% <script>\' : state;',
    'export const invariants = { reachableSafety: (state) => state !== "broken" };',
    'export const step = (state) => ({',
    '  start: [{ action: "slow", state: "other" }, { action: "fast", state: "middle" }],',
    '  other: [{ action: "detour", state: "long" }],',
    '  long: [{ action: "late", state: "broken" }],',
    '  middle: [{ action: "finish", state: "broken" }],',
    '}[state] ?? []);',
  ].join('\n'));
  const args = ['sense', 'statechart', spec, '--out', out, '--diagram-states', '3', '--max-states', '5', '--json'];
  const result = JSON.parse((await runCli(...args)).stdout);
  assert.deepEqual(result.counterexamples[0].path.map(({ action }) => action), [null, 'fast', 'finish']);
  assert.deepEqual(result.counterexamples[0].path.map(({ state }) => state), ['start', 'middle', 'broken']);
  assert.equal(result.truncated, false);
  assert.match(result.mermaid, /^stateDiagram-v2\n    state "start" as s0\n    state "middle" as s1\n/);
  assert.match(result.mermaid, /s0 --> s1 : fast\n    s1 --> s2 : finish/);
  assert.match(result.mermaid, /Omitted 2 nodes, 3 edges/);
  assert.doesNotMatch(result.mermaid, /<script>|"state"|state "other"/);
  await runCli(...args);
  assert.deepEqual(await readdir(out), ['statechart.json', 'statechart.mmd']);
  assert.deepEqual(await jsonAt(out, 'statechart.json'), result);
  assert.equal(await readFile(join(out, 'statechart.mmd'), 'utf8'), result.mermaid);
});

test('JSON CLI follows declarative invariants and preserves terminal identities', async (t) => {
  const dir = await scratch(t), spec = join(dir, 'model.json'), out = join(dir, 'out');
  const action = 'open '.repeat(20) + 'final action';
  const label = 'state '.repeat(20) + 'final state';
  await writeFile(spec, JSON.stringify({
    initial: { open: false, count: 0 },
    transitions: [{ from: { count: 0, open: false }, to: { open: true }, action },
      { from: { open: false, count: 0 }, to: label, action: 'next' }],
    terminals: [{ open: true }, label],
    invariants: [{ name: '__proto__', forbiddenStates: [{ open: true }] }],
  }));
  const result = JSON.parse((await runCli('sense', 'statechart', spec, '--out', out, '--json')).stdout);
  assert.deepEqual(result.deadlocks, []);
  assert.equal(result.counterexamples[0].invariant, '__proto__');
  assert.match(result.mermaid, /s1 --> \[\*\]/);
  assert.ok(result.mermaid.includes(action));
  assert.ok(result.mermaid.includes(label));
});

test('TLC DOT tokenizer reads signed and quoted IDs, quoted escapes, attributes, and nested TLC subgraphs', () => {
  const source = [
    'strict digraph DiskGraph { node [shape=box]; nodesep=0.35;',
    'subgraph cluster_graph { color="white";',
    '-11 [label="x = \\"quoted\\"\\npath = C:\\\\where", style = filled];',
    '"node" [label="edge, brace } and arrow ->;"];',
    '-11->"node" [label="do \\"it\\"", color="black"];',
    '{ rank=same; "node"; } }',
    'subgraph cluster_legend { entry [label="Legend"] } }',
  ].join('\n');
  assert.deepEqual(parseTlcDot(source), {
    nodes: [{ id: '-11', label: 'x = "quoted"\npath = C:\\where' }, { id: 'node', label: 'edge, brace } and arrow ->;' }],
    edges: [{ from: '-11', to: 'node', action: 'do "it"' }],
    initial: ['-11'],
  });
  assert.throws(() => parseTlcDot('digraph { state [label="unclosed] }'), /Unclosed DOT string/);
});

test('TLC status, Java argv, Windows launch restrictions and trace back-edges are explicit', () => {
  assert.equal(tlcStatus(0), 'completed');
  for (const code of [10, 11, 12, 13, 14]) assert.equal(tlcStatus(code), 'counterexample');
  for (const code of [1, 75, 150, 151, 255, null]) assert.equal(tlcStatus(code), 'tool_error');
  assert.throws(() => tlcCommand('C:/Program Files/TLA/tlc.cmd', 'win32'), /--tlc path\/to\/tla2tools.jar/);
  assert.throws(() => tlcCommand('C:/Program Files/TLA/tlc.BAT', 'win32'), /--tlc path\/to\/tla2tools.jar/);
  const args = tlcCommand('dir with spaces/tla2tools.jar');
  assert.equal(args.length, 4);
  assert.deepEqual([args[0], args[1], args[3]], ['java', '-cp', 'tlc2.TLC']);
  assert.match(args[2], /dir with spaces/);
  assert.deepEqual(parseTlcTrace('Error: Temporal properties were violated.\r\nState 1: <Initial predicate>\r\nx = 0\r\n\r\n' +
    'State 2: <Step>\r\nx = 1\r\n\r\nBack to state 1: <Retry>\r\nFinished in 1s'), [
    { step: 1, action: '<Initial predicate>', state: 'x = 0' },
    { step: 2, action: '<Step>', state: 'x = 1' },
    { step: 1, action: '<Retry>', kind: 'back_to_state', state: null },
  ]);
});

test('CLI retains TLC tool error evidence and gives no diagram for missing DOT', async (t) => {
  const dir = await scratch(t), out = join(dir, 'out'), spec = join(dir, 'Missing.tla');
  await assert.rejects(runCli('sense', 'statechart', spec, '--out', out, '--tlc', join(dir, 'missing-tool'), '--json'),
    (error) => error.code === 1 && /Could not run TLC/.test(error.stderr));
  const result = await jsonAt(out, 'statechart.json');
  assert.equal(result.exitCode, null);
  assert.equal(result.status, 'tool_error');
  assert.equal(result.mermaid, null);
  assert.match(result.mermaidUnavailableReason, /did not write DOT/);
  assert.equal(await readFile(join(out, 'tlc.dot'), 'utf8'), '');
});

test('TLC diagram fallback leaves malformed DOT and an ordered trace available', async (t) => {
  const dot = join(await scratch(t), 'tlc.dot'), malformed = 'digraph { broken [label="unclosed] }';
  await writeFile(dot, malformed);
  const trace = parseTlcTrace('@!@!@STARTMSG 2217:4 @!@!@\n1: <Initial predicate>\nx = 0\n\n@!@!@ENDMSG 2217 @!@!@');
  const result = { trace, ...await collectTlcGraph(dot, trace) };
  assert.equal(result.graph, undefined);
  assert.match(result.mermaidUnavailableReason, /Unclosed DOT string/);
  assert.deepEqual(result.trace, [{ step: 1, action: '<Initial predicate>', state: 'x = 0' }]);
  assert.equal(await readFile(dot, 'utf8'), malformed);
});

test('TLC graph orders parallel witness edges by the exact traced action', async (t) => {
  const dot = join(await scratch(t), 'tlc.dot');
  await writeFile(dot, 'digraph { a [label="x = 0", style=filled]; b [label="x = 1"];' +
    'a -> b [label="AdvanceSlow"]; a -> b [label="Advance"]; }');
  const trace = parseTlcTrace('State 1: <Initial predicate>\nx = 0\n\n' +
    'State 2: <Advance line 8, col 1 to line 8, col 20 of module Model>\nx = 1\n');
  const { graph, paths } = await collectTlcGraph(dot, trace);
  assert.deepEqual(paths[0].map(({ action }) => action), ['<Initial predicate>', 'Advance']);
  assert.match(renderMermaid(graph, paths, 2), /s0 --> s1 : Advance\n    s0 --> s1 : AdvanceSlow/);
});

test('live TLC CLI writes DOT and metadata outside the spec directory and extracts a real counterexample', async (t) => {
  if (!process.env.GHOSTSHIP_TLC) { t.skip('Set GHOSTSHIP_TLC to run the optional TLC integration.'); return; }
  const base = await scratch(t), specs = join(base, 'spec files'), out = join(base, 'artifacts');
  await mkdir(specs);
  const model = join(specs, 'Model.tla'), unsafe = join(specs, 'unsafe config.cfg'), invalid = join(specs, 'invalid.cfg');
  await writeFile(join(specs, 'Limits.tla'), '---- MODULE Limits ----\nLimit == 3\n====\n');
  await writeFile(model, '---- MODULE Model ----\nEXTENDS Naturals, Limits\nVARIABLE x\nInit == x = 0\n' +
    "Next == x' = (x + 1) % Limit\nSafe == x < 2\n====\n");
  await writeFile(join(specs, 'Model.cfg'), 'INIT Init\nNEXT Next\n');
  await writeFile(unsafe, 'INIT Init\nNEXT Next\nINVARIANT Safe\n');
  await writeFile(invalid, 'INIT MissingOperator\nNEXT Next\n');
  async function snapshotSpec() {
    return Promise.all((await readdir(specs)).map(async (name) => [name, await readFile(join(specs, name), 'utf8')]));
  }
  const before = await snapshotSpec();
  const run = (...args) => runCli('sense', 'statechart', model, '--out', out, '--diagram-states', '3', '--json', ...args);
  const completed = JSON.parse((await run('--tlc', process.env.GHOSTSHIP_TLC)).stdout);
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.status, 'completed');
  assert.match(completed.mermaid, /^stateDiagram-v2/);
  assert.ok(completed.nodes.length >= 3);
  const violation = JSON.parse((await run('--config', unsafe)).stdout);
  assert.equal(violation.exitCode, 12);
  assert.equal(violation.status, 'counterexample');
  assert.deepEqual(violation.trace.map(({ state }) => state), ['x = 0', 'x = 1', 'x = 2'], violation.stdout);
  assert.match(violation.mermaid, /state "x = 2"/);
  assert.match(await readFile(join(out, 'tlc.dot'), 'utf8'), /digraph/);
  assert.ok((await readdir(out)).includes('tlc-meta'));
  await assert.rejects(run('--config', invalid), (error) => {
    const result = JSON.parse(error.stdout);
    return error.code === 1 && result.status === 'tool_error' && result.exitCode >= 150;
  });
  assert.deepEqual(await snapshotSpec(), before);
});

test('live TLC keeps liveness cycles, initial violations and evaluation diagnostics', async (t) => {
  if (!process.env.GHOSTSHIP_TLC) { t.skip('Set GHOSTSHIP_TLC to run the optional TLC integration.'); return; }
  const dir = await scratch(t);
  async function run(name, model, config) {
    const spec = join(dir, name + '.tla');
    await writeFile(spec, '---- MODULE ' + name + ' ----\nEXTENDS Naturals\n' + model + '\n====\n');
    await writeFile(join(dir, name + '.cfg'), config);
    const args = ['sense', 'statechart', spec, '--out', join(dir, name + '-out'), '--json'];
    const finished = await runCli(...args).catch((error) => {
      if (error.code !== 1 || !error.stdout) throw error;
      return error;
    });
    return { cliExit: finished.code ?? 0, ...JSON.parse(finished.stdout) };
  }
  const loop = await run('Loop', 'VARIABLE x\nInit == x = 0\nToggle == x\' = 1 - x\n' +
    'Spec == Init /\\ [][Toggle]_x /\\ WF_x(Toggle)\nEventuallyTwo == <> (x = 2)',
  'SPECIFICATION Spec\nPROPERTY EventuallyTwo\n');
  assert.equal(loop.cliExit, 0, loop.stdout);
  assert.equal(loop.status, 'counterexample');
  assert.deepEqual(loop.trace.slice(0, -1).map(({ state }) => state), ['x = 0', 'x = 1'], loop.stdout);
  assert.equal(loop.trace.at(-1).kind, 'back_to_state', loop.stdout);
  assert.equal(loop.trace.at(-1).step, 1, loop.stdout);
  assert.match(loop.trace.at(-1).action, /Toggle/);
  assert.match(loop.mermaid, /s1 --> s0 : Toggle/);

  const initial = await run('Initial', 'VARIABLE x\nInit == x \\in 0..1\nNext == UNCHANGED x\nSafe == x = 0',
    'INIT Init\nNEXT Next\nINVARIANT Safe\n');
  assert.equal(initial.cliExit, 0, initial.stdout);
  assert.equal(initial.status, 'counterexample');
  assert.deepEqual(initial.trace, [{ step: 1, action: '<Initial predicate>', state: 'x = 1' }], initial.stdout);

  const partial = await run('Partial', 'VARIABLES x, y\nInit == x = 0 /\\ y = 0\nNext == x\' = 1',
    'INIT Init\nNEXT Next\n');
  assert.equal(partial.cliExit, 1, partial.stdout);
  assert.equal(partial.status, 'tool_error');
  assert.equal(partial.exitCode, 75);
  assert.ok(partial.trace.some(({ step, state }) => step === 1 && /x = 0/.test(state)), partial.stdout);
  assert.ok(partial.trace.some(({ step, state }) => step === 2 && /x = 1/.test(state)), partial.stdout);

  for (const [name, assume, diagnostic] of [['Assumption', 'FALSE', 2104], ['Evaluation', '1 \\div 0 = 0', 2105]]) {
    const result = await run(name, 'VARIABLE x\nInit == x = 0\nNext == UNCHANGED x\nASSUME ' + assume,
      'INIT Init\nNEXT Next\n');
    assert.equal(result.cliExit, 1, result.stdout);
    assert.equal(result.status, 'tool_error');
    assert.equal(result.exitCode, 10);
    assert.ok(result.stdout.includes('STARTMSG ' + diagnostic + ':'), result.stdout);
    assert.match(result.toolError, /TLC exited with code 10/);
  }
});
