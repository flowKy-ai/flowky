// node --test .github/scripts/flowky-bot.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignNodeTypes, capToEngines, indirectCandidates, isolate, nodeFloor, nodeLine, rewrite } from './flowky-bot.mjs';

const PNPM = ['pnpm', 'overrides'];

const doc = `{
  "name": "x",
  "dependencies": { "react": "19.0.0", "a": "^1.0.0", "b": "workspace:*", "w": "^1.0.0" },
  "devDependencies": {
    "postcss": "^8.4.49",
    "turbo": "^2.8.1",
    "pre": "5.0.0-beta.1"
  },
  "scripts": { "a": "echo \\"}\\"" },
  "pnpm": {
    "overrides": {
      "react": "19.0.0",
      "postcss": ">=8.5.23",
      "next": ">=15.5.28 <16",
      "turbo": ">=2.9.14",
      "ws@8": "^8.21.0",
      "a>w": "1.0.0"
    }
  }
}
`;

const set = [
  { name: 'react', latest: '19.2.1' },
  { name: 'postcss', latest: '8.5.40' },
  { name: 'next', latest: '16.1.0' },
  { name: 'turbo', latest: '2.10.0' },
  { name: 'a', latest: '1.4.0' },
  { name: 'ws', latest: '8.30.0' },
  { name: 'w', latest: '1.9.0' },
  { name: 'pre', latest: '5.0.0' },
];

/** The text with every version string blanked: what must not move. */
const shape = text => text.replace(/"[^"]*\d+\.\d+\.\d+[^"]*"/g, 'V');

test('dependencies keep their form; only versions move', () => {
  const out = rewrite(doc, set);
  const j = JSON.parse(out);
  assert.equal(j.dependencies.react, '19.2.1');
  assert.equal(j.dependencies.a, '^1.4.0');
  assert.equal(j.dependencies.b, 'workspace:*');
  assert.equal(j.devDependencies.postcss, '^8.5.40');
  assert.equal(j.devDependencies.pre, '5.0.0-beta.1');
  assert.equal(j.scripts.a, 'echo "}"');
  assert.equal(shape(out), shape(doc));
});

test('without an overrides path, overrides are left alone', () => {
  assert.equal(JSON.parse(rewrite(doc, set)).pnpm.overrides.react, '19.0.0');
});

test('overrides on the bare name are raised, their form kept', () => {
  const out = rewrite(doc, set, { overrides: PNPM });
  assert.deepEqual(JSON.parse(out).pnpm.overrides, {
    react: '19.2.1',
    postcss: '>=8.5.40',
    next: '>=15.5.28 <16', // 16.1.0 is past the cap
    turbo: '>=2.10.0',
    'ws@8': '^8.21.0', // version selector
    'a>w': '1.0.0', // scoped to a parent
  });
  assert.equal(shape(out), shape(doc));
});

test('a cap the release satisfies is kept', () => {
  const out = rewrite(doc, [{ name: 'next', latest: '15.5.30' }], { overrides: PNPM });
  assert.equal(JSON.parse(out).pnpm.overrides.next, '>=15.5.30 <16');
});

test('npm overrides: top level, nested objects and references untouched', () => {
  const n = '{"dependencies":{"foo":"1.0.0"},"overrides":{"foo":{".":"1.0.0","bar":"2.0.0"},"baz":"$baz","qux":"~1.0.0"}}';
  const out = rewrite(n, [{ name: 'foo', latest: '1.1.0' }, { name: 'qux', latest: '1.0.5' }], { overrides: ['overrides'] });
  assert.deepEqual(JSON.parse(out), {
    dependencies: { foo: '1.1.0' },
    overrides: { foo: { '.': '1.0.0', bar: '2.0.0' }, baz: '$baz', qux: '~1.0.5' },
  });
});

test('a registry value that is not a version is refused', () => {
  assert.throws(() => rewrite(doc, [{ name: 'react', latest: '1.0.0 || evil' }]));
});

test('an advisory on an undeclared package becomes an indirect candidate', () => {
  const audited = new Map([
    ['react', { severity: 'high', current: '19.0.0', patched: '>=19.0.1' }],
    ['cross-spawn', { severity: 'critical', current: '7.0.6', patched: '>=7.0.7' }],
    ['@scope/ws', { severity: 'moderate', current: '8.1.0', patched: '>=8.2.0' }],
    ['x; rm -rf /', { severity: 'high', current: '1.0.0', patched: '>=1.0.1' }]
  ]);
  assert.deepEqual(indirectCandidates(audited, new Set(['react'])), [
    { name: 'cross-spawn', current: '7.0.6', latest: '>=7.0.7', level: 'indirect', indirect: true },
    { name: '@scope/ws', current: '8.1.0', latest: '>=8.2.0', level: 'indirect', indirect: true }
  ]);
});

test('an update the package manager refuses is held back; the others are kept', () => {
  // typescript 7 leaves a peer range: npm refuses the install. `b` installs and breaks the tests.
  let tree = [];
  const ops = {
    install: set => {
      tree = set.map(u => u.name);
      return tree.includes('typescript') ? { ok: false, failed: 'npm install', output: 'ERESOLVE' } : { ok: true };
    },
    verify: () => (tree.includes('b') ? { ok: false, failed: 'test' } : { ok: true }),
    unresolved: () => []
  };
  const candidates = ['a', 'typescript', 'b', 'c'].map(name => ({ name, latest: '2.0.0' }));
  const out = isolate(candidates, () => {}, ops);
  assert.deepEqual(out.keep.map(u => u.name), ['a', 'c']);
  assert.deepEqual(out.culprits.map(u => [u.name, u.failed]), [['typescript', 'npm install'], ['b', 'test']]);
  assert.equal(out.result.ok, true);
});

test('@types/node stays on the release line the project runs on', () => {
  const lines = { 24: '24.12.3' };
  const newestOf = line => lines[line] ?? null;
  const types = (current, latest) => ({ name: '@types/node', current, latest, wanted: latest, level: 'major' });
  const other = { name: 'date-fns', current: '3.6.0', latest: '4.4.0', wanted: '4.4.0', level: 'major' };

  assert.deepEqual(alignNodeTypes([types('22.19.7', '26.6.11'), other], 24, newestOf), [
    { ...types('22.19.7', '24.12.3') },
    other
  ]);
  assert.deepEqual(alignNodeTypes([types('24.1.0', '26.6.11')], 24, newestOf), [
    { ...types('24.1.0', '24.12.3'), level: 'minor' }
  ]);
  assert.deepEqual(alignNodeTypes([types('24.12.3', '26.6.11')], 24, newestOf), []);
  assert.deepEqual(alignNodeTypes([types('24.1.0', '24.2.0')], 24, () => assert.fail('no lookup')), [
    types('24.1.0', '24.2.0')
  ]);
});

test('the Node line is the oldest engines.node admits, else the running one', () => {
  assert.equal(nodeLine('>=18.0.0', '22.11.0'), 18);
  assert.equal(nodeLine('^20.9.0 || >=22', '24.1.0'), 20);
  assert.equal(nodeLine('20.x', '24.1.0'), 20);
  assert.equal(nodeLine('>= 18 <23', '22.1.0'), 18);
  assert.equal(nodeLine(undefined, '24.1.0'), 24);
  assert.equal(nodeLine('*', '22.1.0'), 22);
});

test('an update goes no further than the newest release that runs on the oldest Node supported', () => {
  const marked = [
    { version: '15.0.12', node: '>= 18' },
    { version: '15.0.13', node: '>= 18' },
    { version: '16.0.0', node: '>= 20' },
    { version: '17.0.1', node: '>= 20' }
  ];
  const releases = { marked, plain: [{ version: '2.0.0' }], gone: [{ version: '1.0.0', node: '>=18' }, { version: '2.0.0', node: '>=22' }] };
  const notes = [];
  const update = (name, current, latest, level = 'major') => ({ name, current, latest, wanted: latest, level });
  const out = capToEngines(
    [
      update('marked', '15.0.12', '17.0.1'),
      update('plain', '1.0.0', '2.0.0'),
      update('gone', '1.0.0', '2.0.0'),
      update('unlisted', '1.0.0', '2.0.0'),
      { name: 'ws', current: '8.1.0', latest: '>=8.2.0', level: 'indirect', indirect: true }
    ],
    18,
    name => releases[name] ?? [],
    m => notes.push(m)
  );
  assert.deepEqual(out, [
    update('marked', '15.0.12', '15.0.13', 'patch'),
    update('plain', '1.0.0', '2.0.0'),
    update('unlisted', '1.0.0', '2.0.0'),
    { name: 'ws', current: '8.1.0', latest: '>=8.2.0', level: 'indirect', indirect: true }
  ]);
  assert.deepEqual(notes, ['  held back `gone` — 2.0.0 needs Node 22, the project supports 18']);
  assert.deepEqual(capToEngines([update('marked', '15.0.12', '17.0.1')], 20, () => marked, () => assert.fail('nothing held')), [
    update('marked', '15.0.12', '17.0.1')
  ]);
});

test('the Node floor of a range is its lowest major, or none', () => {
  assert.equal(nodeFloor('>= 20'), 20);
  assert.equal(nodeFloor('^18.18.0 || ^20.9.0 || >=21.1.0'), 18);
  assert.equal(nodeFloor('*'), null);
  assert.equal(nodeFloor(undefined), null);
});
