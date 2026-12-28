'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FlowModel } = require('../src/model');
const { createNodeIO } = require('../src/nodeio');
const { parseModel, stripComments } = require('../src/parser');
const { psWord, selectorFor, planDbt } = require('../src/dbtrun');

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nodeviz-sec-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return root;
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const PROJECT = {
  'dbt_project.yml': "name: 'shop'\n",
  'models/stg_orders.sql': "select * from {{ source('raw', 'orders') }}\n",
  'models/marts/fct_orders.sql': "select * from {{ ref('stg_orders') }}\n",
};

// 1. Path traversal in targetPath / createFiles

test('path traversal via planned name or folder is rejected on load', () => {
  const root = fixture({
    ...PROJECT,
    '.nodeviz.json': JSON.stringify({
      version: 1,
      positions: {},
      planned: {
        '../../evil': { modelDir: 'models', folder: '' },
        'escape_folder': { modelDir: 'models', folder: '../../outside' },
        'absolute_folder': { modelDir: 'models', folder: '/tmp/evil' },
        'good_box': { modelDir: 'models', folder: 'marts' },
      },
      plannedEdges: [],
    }),
  });
  const m = new FlowModel(createNodeIO());
  m.open(root);
  assert.deepEqual(Object.keys(m.state.planned), ['good_box']);
  const ids = m.getView().nodes.map((n) => n.id);
  assert.ok(ids.includes('good_box'));
  assert.ok(!ids.includes('../../evil'));
  assert.ok(!ids.includes('escape_folder'));
  assert.ok(!ids.includes('absolute_folder'));
});

test('targetPath and createFiles refuse traversal names and folders', () => {
  const root = fixture(PROJECT);
  const m = new FlowModel(createNodeIO());
  m.open(root);

  // A valid planned box whose state was tampered with after loading.
  assert.ok(m.createBox('safe_box', { modelDir: 'models', folder: '' }, 0, 0).ok);
  m.state.planned.safe_box.folder = '../../outside';
  assert.throws(() => m.targetPath('safe_box'), /inside|outside|Folder/i);
  const r = m.createFiles(['safe_box']);
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(path.resolve(root, 'models', '..', '..', 'outside', 'safe_box.sql')), false);
  assert.equal(m.state.planned.safe_box !== undefined, true, 'failed create keeps the box');

  // A traversal model name cannot be used even if it sneaks into state.
  m.state.planned['../../evil'] = { modelDir: 'models', folder: '' };
  assert.throws(() => m.targetPath('../../evil'), /Invalid model name/);
  m.state.planned['/tmp/evil'] = { modelDir: 'models', folder: '' };
  assert.throws(() => m.targetPath('/tmp/evil'), /Invalid model name/);

  // An absolute folder is refused too.
  assert.equal(m.setFolder('safe_box', { modelDir: 'models', folder: '/tmp/evil' }).ok, false);
  m.state.planned.safe_box.folder = '/tmp/evil';
  assert.equal(m.createFiles(['safe_box']).ok, false);
  assert.equal(fs.existsSync('/tmp/evil/safe_box.sql'), false);

  // Undo the state tampering check: a valid folder still works.
  m.state.planned.safe_box.folder = 'marts';
  assert.ok(m.createFiles(['safe_box']).ok);
  assert.ok(fs.existsSync(path.join(root, 'models/marts/safe_box.sql')));
});

// 2. PowerShell quoting and model name validation

test('psWord doubles all PowerShell single-quote characters', () => {
  const cases = [
    ["foo\u2019 ; calc ; \u2019", "'foo\u2019\u2019 ; calc ; \u2019\u2019'"],
    ['a\u2018b', "'a\u2018\u2018b'"],
    ['a\u201ab', "'a\u201a\u201ab'"],
    ['a\u201bb', "'a\u201b\u201bb'"],
    ["it's", "'it''s'"],
  ];
  for (const [input, expected] of cases) assert.equal(psWord(input), expected, input);
});

test('psWord escapes typographic double quotes in the $HOME branch', () => {
  assert.equal(psWord('~/a\u201cb'), '"$HOME/a`\u201cb"');
  assert.equal(psWord('~/a\u201db'), '"$HOME/a`\u201db"');
  assert.equal(psWord('~/a\u201eb'), '"$HOME/a`\u201eb"');
});

test('psWord strips control characters and planDbt refuses control characters in names', () => {
  assert.equal(psWord('a\r\nb'), 'ab');
  assert.equal(psWord('a\u0000b'), 'ab');
  assert.equal(selectorFor({ id: 'bad\nname', name: 'bad\nname', kind: 'model' }), null);
  const r = planDbt({
    command: 'run',
    node: { id: 'bad\nname', name: 'bad\nname', kind: 'model' },
    shell: 'powershell',
  });
  assert.equal(r.ok, false);
  const quoted = planDbt({
    command: 'run',
    node: { id: 'a\u2019b', name: 'a\u2019b', kind: 'model' },
    shell: 'powershell',
  });
  assert.ok(quoted.ok);
  assert.equal(quoted.line, "dbt run --select '+a\u2019\u2019b'");
});

// 3. Valid models shown as missing: versioned, package, YAML snapshot, manifest

test('versioned model files resolve to the base model instead of a missing box', () => {
  const root = fixture({
    'dbt_project.yml': "name: 'shop'\n",
    'models/orders_v1.sql': 'select 1 as id\n',
    'models/orders_v2.sql': 'select * from {{ ref(\'customers\') }}\n',
    'models/customers.sql': 'select 1 as id\n',
    'models/report.sql': "select * from {{ ref('orders') }}\n",
  });
  const m = new FlowModel(createNodeIO());
  m.open(root);
  const v = m.getView();
  const by = Object.fromEntries(v.nodes.map((n) => [n.id, n]));
  assert.equal(by.orders.kind, 'model');
  assert.equal(by.orders.rel, 'models/orders_v2.sql', 'latest version is the box file');
  assert.ok(!v.nodes.some((n) => n.kind === 'missing'), 'no red boxes');
  assert.ok(v.edges.some((e) => e.from === 'orders' && e.to === 'report'));
});

test('YAML versions: declaration identifies versioned model files', () => {
  const root = fixture({
    'dbt_project.yml': "name: 'shop'\n",
    'models/orders.sql': 'select 1 as id\n',
    'models/orders_v1.sql': 'select 1 as id\n',
    'models/schema.yml': 'models:\n  - name: orders\n    versions:\n      - v: 1\n',
    'models/report.sql': "select * from {{ ref('orders') }}\n",
  });
  const m = new FlowModel(createNodeIO());
  m.open(root);
  const by = Object.fromEntries(m.getView().nodes.map((n) => [n.id, n]));
  assert.equal(by.orders.kind, 'model');
  assert.ok(!m.getView().nodes.some((n) => n.kind === 'missing'));
});

test('package refs to another package do not become missing boxes', () => {
  const root = fixture({
    'dbt_project.yml': "name: 'shop'\n",
    'models/report.sql': "select * from {{ ref('snowplow', 'events') }} join {{ ref('local_model') }}\n",
    'models/local_model.sql': 'select 1\n',
  });
  const m = new FlowModel(createNodeIO());
  m.open(root);
  const v = m.getView();
  assert.ok(!v.nodes.some((n) => n.id === 'events' || n.kind === 'missing'));
  assert.ok(v.edges.some((e) => e.from === 'local_model' && e.to === 'report'));
});

test('YAML-defined snapshots are read from snapshot .yml files', () => {
  const root = fixture({
    'dbt_project.yml': "name: 'shop'\n",
    'models/orders.sql': 'select 1 as id\n',
    'snapshots/schema.yml': 'snapshots:\n  - name: orders_snapshot\n',
    'models/report.sql': "select * from {{ ref('orders_snapshot') }}\n",
  });
  const m = new FlowModel(createNodeIO());
  m.open(root);
  const v = m.getView();
  const snap = v.nodes.find((n) => n.id === 'orders_snapshot');
  assert.ok(snap);
  assert.equal(snap.kind, 'snapshot');
  assert.ok(!v.nodes.some((n) => n.kind === 'missing'));
  assert.ok(v.edges.some((e) => e.from === 'orders_snapshot' && e.to === 'report'));
});

test('target/manifest.json is consulted for models not obvious from disk', () => {
  const root = fixture({
    'dbt_project.yml': "name: 'shop'\n",
    'models/report.sql': "select * from {{ ref('from_pkg') }} join {{ ref('snap_from_manifest') }}\n",
    'target/manifest.json': JSON.stringify({
      nodes: {
        'model.external_pkg.from_pkg': { resource_type: 'model', name: 'from_pkg' },
        'snapshot.shop.snap_from_manifest': { resource_type: 'snapshot', name: 'snap_from_manifest' },
      },
    }),
  });
  const m = new FlowModel(createNodeIO());
  m.open(root);
  assert.ok(!m.getView().nodes.some((n) => n.kind === 'missing'));
});

// 4. SQL comments inside strings and ref() inside Jinja loops

test('-- inside single- or double-quoted SQL strings is not a comment', () => {
  assert.match(stripComments("select 'foo--bar' as x -- real comment\n"), /'foo--bar'/);
  assert.doesNotMatch(stripComments("select 'foo--bar' as x -- real comment\n"), /real/);
  assert.match(stripComments('select "foo--bar" as x -- real comment\n'), /"foo--bar"/);
  assert.doesNotMatch(stripComments('select "foo--bar" as x -- real comment\n'), /real/);
  const p = parseModel("select 'foo--bar' from {{ ref('after_string') }} -- {{ ref('commented') }}\n");
  assert.deepEqual(p.refs, ['after_string']);
  const p2 = parseModel('select "a--b" from {{ ref("after_double") }}\n');
  assert.deepEqual(p2.refs, ['after_double']);
});

test('ref() inside simple Jinja for loops is extracted', () => {
  assert.deepEqual(
    parseModel("{% for t in ['a', 'b'] %} select * from {{ ref(t) }} {% endfor %}").refs.sort(),
    ['a', 'b']
  );
  assert.deepEqual(
    parseModel('{% for t in ["x", "y"] %} {{ ref(t) }} {% endfor %}').refs.sort(),
    ['x', 'y']
  );
  assert.deepEqual(
    parseModel("{% for t in ['a', 'b'] %} {{ ref('fixed') }} {{ ref(t) }} {% endfor %}").refs.sort(),
    ['a', 'b', 'fixed']
  );
  assert.deepEqual(
    parseModel("{% set tbls = ['p', 'q'] %}{% for t in tbls %} {{ ref(t) }} {% endfor %}").refs.sort(),
    ['p', 'q']
  );
  assert.deepEqual(
    parseModel("{% for t in ['p', 'q'] %} {{ ref('pkg', t) }} {% endfor %}").packageRefs.map((r) => r.name).sort(),
    ['p', 'q']
  );
});

test('models whose links are inside loops or string literals keep their edges', () => {
  const root = fixture({
    'dbt_project.yml': "name: 'shop'\n",
    'models/a.sql': 'select 1\n',
    'models/b.sql': 'select 1\n',
    'models/summary.sql':
      "select 'x--y' as marker {# a comment #}\n" +
      "{% for t in ['a', 'b'] %} join {{ ref(t) }} {% endfor %}\n",
  });
  const m = new FlowModel(createNodeIO());
  m.open(root);
  const v = m.getView();
  assert.ok(!v.nodes.some((n) => n.kind === 'missing'));
  assert.ok(v.edges.some((e) => e.from === 'a' && e.to === 'summary'));
  assert.ok(v.edges.some((e) => e.from === 'b' && e.to === 'summary'));
});

// 5. Broken .nodeviz.json with null values

test('null positions, planned and plannedEdges in .nodeviz.json load cleanly', () => {
  const root = fixture({
    ...PROJECT,
    '.nodeviz.json': JSON.stringify({ positions: null, planned: null, plannedEdges: null }),
  });
  const m = new FlowModel(createNodeIO());
  assert.doesNotThrow(() => m.open(root));
  assert.deepEqual(m.state.positions && typeof m.state.positions, 'object');
  assert.deepEqual(m.state.planned, {});
  assert.deepEqual(m.state.plannedEdges, []);
  const v = m.getView();
  assert.ok(v.nodes.length > 0);
  assert.equal(m.loadError, null);
});

test('wrong-typed values and entries in .nodeviz.json fall back cleanly', () => {
  const root = fixture({
    ...PROJECT,
    '.nodeviz.json': JSON.stringify({
      positions: { fct_orders: null, stg_orders: { x: 'nope', y: 2 } },
      planned: { bad: null, good: { modelDir: 'models', folder: '' } },
      plannedEdges: [null, { from: 1, to: 2 }],
      hidden: null,
    }),
  });
  const m = new FlowModel(createNodeIO());
  assert.doesNotThrow(() => m.open(root));
  assert.deepEqual(m.state.planned, { good: { modelDir: 'models', folder: '' } });
  assert.deepEqual(m.state.plannedEdges, []);
  assert.ok(m.getView().nodes.length > 0);
});

// 6. Workflow hardening

test('GitHub workflows pin actions to full SHAs and harden ci/release', () => {
  const ci = read(path.join(__dirname, '..'), '.github/workflows/ci.yml');
  const release = read(path.join(__dirname, '..'), '.github/workflows/release.yml');
  for (const [name, text] of [['ci.yml', ci], ['release.yml', release]]) {
    const uses = [...text.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
    assert.ok(uses.length >= 2, name);
    for (const ref of uses) {
      assert.match(ref, /^[^@]+@[0-9a-f]{40}$/, `${name}: ${ref} is not pinned to a full commit SHA`);
    }
  }
  assert.match(ci, /actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803/);
  assert.match(ci, /actions\/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38/);
  assert.match(ci, /actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9/);
  assert.match(ci, /permissions:\s*\n\s+contents:\s*read/);
  assert.match(ci, /persist-credentials:\s*false/);
  assert.match(release, /@vscode\/vsce@4\.1\.1\s+package/);
  assert.match(release, /@vscode\/vsce@4\.1\.1\s+publish/);
  assert.doesNotMatch(release, /@vscode\/vsce@latest/);
});
