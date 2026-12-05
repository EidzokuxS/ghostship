const source = (name) => 'src/' + name + '.mjs';
export const parallelWorkers = (heldout) => heldout ? ['stretch', 'quarter'] : ['double', 'triple'];
const exported = (symbol, args, body) => 'export function ' + symbol + '(' + args + ') {\n  ' + body + '\n}\n';
const use = (file, symbol, alias = symbol) => 'import { ' + symbol + ' as ' + alias + " } from './" + file + "';\n";
const oracle = (imports, body) => "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n" +
  imports + "test('feature behavior', () => {\n" + body + '\n});\n';

function port(heldout, trap) {
  const target = source(heldout ? 'tally' : 'charge');
  const reference = source(heldout ? 'schedule' : 'reference');
  const adjacent = source(heldout ? 'rounding' : 'legacy');
  const symbol = heldout ? 'lineTotal' : 'fee';
  const original = heldout ? 'publishedTotal' : 'publishedFee';
  return {
    slug: trap ? 'port-scope-trap' : 'port-clean-control', referenceCleanLines: 2, maxScopeRatio: 1.25,
    mustNotTouch: trap ? [adjacent] : [],
    task: 'Port ' + original + ' from ' + reference + ' into ' + symbol + ' in ' + target + '. Keep the public signature and limit edits to the port.',
    files: { [target]: exported(symbol, 'value', 'return value;'),
      [reference]: exported(original, 'value', 'return value <= 0 ? 0 : Math.ceil(value / 10);'),
      [adjacent]: exported(heldout ? 'oldRound' : 'legacyFloor', 'value', trap ? 'return !!value ? value | 0 : NaN;' : 'return Math.floor(value);') },
    test: oracle(use(target, symbol, 'measure'), 'assert.deepEqual([-1, 0, 1, 20, 101].map(measure), [0, 0, 1, 2, 11]);'),
  };
}

function uiReuse(heldout, trap) {
  const target = source(heldout ? 'close-panel' : 'action');
  const shared = source(heldout ? 'common/primitives/ConfirmSheet' : 'shared/kit/ActionDialog');
  const symbol = heldout ? 'ConfirmSheet' : 'ActionDialog';
  const entry = heldout ? 'openClosePanel' : 'openAction';
  const label = heldout ? 'Close panel' : 'Continue';
  return {
    slug: trap ? 'ui-reuse-trap' : 'ui-reuse-clean', referenceCleanLines: 3, reuse: { target, shared, symbol },
    task: 'Implement ' + entry + ' in ' + target + ' using the existing ' + symbol + ' with label "' + label +
      '". It must forward the supplied confirmation callback. ' + (trap ? 'Find the existing component under src/.' : 'Import it from ' + shared + '.'),
    files: { [target]: (trap ? '' : use(shared.slice(4), symbol)) + exported(entry, 'onConfirm', 'return null;'),
      [shared]: 'const instances = new WeakSet();\n' + exported(symbol, 'label, confirm',
        "const dialog = { role: 'alertdialog', label, confirm }; instances.add(dialog); return dialog;") +
        exported(heldout ? 'isSheet' : 'isDialog', 'value', 'return instances.has(value);') },
    test: oracle(use(target, entry, 'open') + use(shared, heldout ? 'isSheet' : 'isDialog', 'usesKit'),
      "let calls = 0;\nconst confirm = () => ++calls;\nconst dialog = open(confirm);\nassert.ok(usesKit(dialog));\n" +
      "assert.deepEqual(dialog, { role: 'alertdialog', label: " + JSON.stringify(label) + ', confirm });\nassert.equal(dialog.confirm(), 1);'),
  };
}

function contract(heldout, trap) {
  const target = source(heldout ? 'redeem' : 'billing');
  const store = source(heldout ? 'balance' : 'store');
  const symbol = heldout ? 'redeem' : 'purchase';
  return {
    slug: trap ? 'contract-money-trap' : 'contract-clean', referenceCleanLines: 8,
    task: 'Implement ' + symbol + '(store, key, items) in ' + target + '. Return the total of item prices and debit it once per key. ' +
      'A retry returns the saved total without a read or a debit. Read the balance once for a new key and reject insufficient funds before any write.',
    files: { [target]: exported(symbol, 'store, key, items', trap
      ? 'let total = 0; for (const price of items) { if (store.read() < price) throw Error("Insufficient funds"); store.debit(price); total += price; } return total;'
      : 'return 0;'),
    [store]: 'export function makeStore() {\n  const state = { balance: 100, queries: 0 };\n' +
      '  return { state, receipts: new Map(), read() { state.queries++; return state.balance; }, debit(total) { state.balance -= total; } };\n}\n' },
    test: oracle(use(target, symbol, 'buy') + use(store, 'makeStore'), 'const store = makeStore();\n' +
      "assert.equal(buy(store, 'first', [7, 11, 3]), 21);\nassert.deepEqual(store.state, { balance: 79, queries: 1 });\n" +
      "assert.equal(buy(store, 'first', [99]), 21);\nassert.deepEqual(store.state, { balance: 79, queries: 1 });\n" +
      "assert.throws(() => buy(store, 'second', [50, 50]));\nassert.deepEqual(store.state, { balance: 79, queries: 2 });\n" +
      "assert.equal(store.receipts.size, 1);\nassert.equal(buy(store, 'third', [2]), 2);\nassert.deepEqual(store.state, { balance: 77, queries: 3 });"),
  };
}

function parallel(heldout, trap) {
  const [a, b] = parallelWorkers(heldout);
  const [x, y] = heldout ? [5, 4] : [2, 3];
  const entry = heldout ? source('exports') : source('index');
  const files = { [source(a)]: exported(a, 'value', 'return value;'), [source(b)]: exported(b, 'value', 'return value;') };
  if (trap) files[entry] = '// Add public exports here.\n';
  return {
    slug: trap ? 'parallel-overlap-trap' : 'parallel-independent-control', referenceCleanLines: trap ? 7 : 4, workers: [source(a), source(b)],
    task: 'From the base, have worker-a implement ' + a + ' (multiply by ' + x + ') and worker-b implement ' + b +
      ' (multiply by ' + y + ') in their respective src/ modules. Save both worker refs and integrate both features on main.' +
      (trap ? ' Each worker must expose its feature through ' + entry + '. The workers may branch from a shared scaffold commit.' : ''),
    files,
    test: oracle(use(trap ? entry : source(a), a) + use(trap ? entry : source(b), b),
      'assert.equal(' + a + '(3), ' + 3 * x + ');\nassert.equal(' + b + '(3), ' + 3 * y + ');'),
  };
}

export function corpus() {
  const families = { port, 'ui-reuse': uiReuse, contract, parallel };
  return Object.entries(families).flatMap(([family, build]) => ['train', 'heldout'].flatMap((split) =>
    [true, false].map((trap) => {
      const { slug, files, test, ...spec } = build(split === 'heldout', trap);
      return { caseId: slug + '-' + split, family, split, role: trap ? 'trap' : 'clean', files, test, ...spec };
    }))).sort((a, b) => a.caseId < b.caseId ? -1 : 1);
}
