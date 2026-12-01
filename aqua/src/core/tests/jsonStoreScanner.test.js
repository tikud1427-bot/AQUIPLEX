/**
 * Phase 4E — core/jsonStoreScanner.js: the incremental scanner captures exactly the objects
 * JSON.parse sees at the wanted paths, for any chunking, and rejects incomplete documents.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createObjectScanner, JsonScanError } from '../jsonStoreScanner.js';

let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = a => a[Math.floor(rnd() * a.length)];
const NASTY = ['"', '\\', '{', '}', '[', ']', ',', ':', '\n', '\t', '\u0000', 'é', '“smart”', '😀', '😀', '"ext_aaa_":{', '\\"'];
function str() { let s = ''; const n = Math.floor(rnd() * 12); for (let i = 0; i < n; i++) s += rnd() < 0.4 ? pick(NASTY) : String.fromCharCode(97 + Math.floor(rnd() * 26)); return s; }
function value(d) {
  const r = rnd();
  if (d > 3 || r < 0.3) return pick([str(), Math.floor(rnd() * 1e6) / 7, true, false, null]);
  if (r < 0.65) { const o = {}; const n = Math.floor(rnd() * 5); for (let i = 0; i < n; i++) o[str() || `k${i}`] = value(d + 1); return o; }
  return Array.from({ length: Math.floor(rnd() * 5) }, () => value(d + 1));
}
function store() {
  const owners = {};
  for (let o = 0; o < 3; o++) {
    const m = {};
    for (let k = 0; k < 6; k++) m[`ext_${o}${str().replace(/[^a-z]/g, '')}_${k}`] = { id: `x${k}`, owner: `user:${o}`, rawContent: str() + str(), nested: value(0), list: [value(1), { a: str() }] };
    owners[`user:${o}${o === 1 ? '"é\\' : ''}`] = m;
  }
  return { __aqua: { schema: 1, savedAt: 1 }, data: { owners, cache: { h: value(0) } } };
}
function scan(text, sizes, want) {
  const got = [];
  const sc = createObjectScanner({ want, onObject: (keys, t) => got.push([keys, JSON.parse(t)]) });
  let i = 0, k = 0;
  while (i < text.length) { const n = sizes[k++ % sizes.length]; sc.write(text.slice(i, i + n)); i += n; }
  sc.end();
  return got;
}

test('captures exactly what JSON.parse sees at the wanted paths, for any chunking (200 random stores)', () => {
  for (let t = 0; t < 200; t++) {
    const s = store();
    const text = JSON.stringify(s);
    const owner = Object.keys(s.data.owners)[t % 3];
    const want = keys => keys.length === 4 && keys[0] === 'data' && keys[1] === 'owners' && keys[2] === owner;
    const expected = Object.entries(s.data.owners[owner]).map(([id, u]) => [['data', 'owners', owner, id], u]);
    for (const sizes of [[text.length], [1], [2, 3, 5, 7], [Math.max(1, Math.floor(rnd() * 50))], [4096]]) {
      assert.deepEqual(scan(text, sizes, want), expected, `store ${t}, chunk sizes ${sizes}`);
    }
    const cache = scan(text, [3], keys => keys.length === 2 && keys[0] === 'data' && keys[1] === 'cache');
    assert.deepEqual(cache, [[['data', 'cache'], s.data.cache]]);
  }
});

test('incomplete, unbalanced or trailing-garbage documents are rejected (end() throws)', () => {
  const text = JSON.stringify(store());
  const want = () => false;
  for (const bad of [text.slice(0, -1), text.slice(0, Math.floor(text.length / 2)), `${text}x`, `${text}{}`, `${text}"x"`, `${text.slice(0, -1)}]}`, `${text.slice(0, -1)}]`, '', '   ']) {
    assert.throws(() => { const sc = createObjectScanner({ want, onObject() {} }); sc.write(bad); sc.end(); }, JsonScanError, `rejected: …${bad.slice(-12)}`);
  }
  const sc = createObjectScanner({ want, onObject() {} });
  sc.write(`${text}  \n`);
  sc.end();
});

test('linear on escape-free content: 40,000 short strings in one chunk scan in well under 2 s', () => {
  // Regression (Phase 4F): the next-backslash search ran to the end of the chunk for every string
  // without an escape — quadratic; verifying 400 messages took 175 s once rawContent left the store.
  const owners = { 'user:x': Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`ext_a_${i}`, { id: `ext_a_${i}`, items: Array.from({ length: 10 }, (_, k) => ({ t: `w${k}`, q: `plain quote ${k}` })) }])) };
  const text = JSON.stringify({ __aqua: { schema: 1 }, data: { owners, cache: {} } });
  let n = 0;
  const t0 = Date.now();
  const sc = createObjectScanner({ want: k => k.length === 4, onObject: () => n++ });
  sc.write(text);
  sc.end();
  assert.equal(n, 4000);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

// Phase 4H — onPass: a document streamed through the scanner can be REWRITTEN exactly. With the
// identity rewrite the output equals the input byte for byte, for any chunking and nasty strings;
// with a real rewrite the output is valid JSON holding the replacements and everything else intact.
test('onPass: streaming rewrite is exact (identity) and well-formed (replacement), any chunking', () => {
  for (let t = 0; t < 300; t++) {
    const doc = store();
    const text = JSON.stringify(doc);
    const want = k => k.length === 4 && k[0] === 'data' && k[1] === 'owners';
    for (const mode of ['identity', 'replace']) {
      let out = '', caps = 0;
      const sc = createObjectScanner({
        want,
        onObject: (k, v) => { caps++; out += mode === 'identity' ? v : JSON.stringify({ replaced: k[3] }); },
        onPass: s => { out += s; },
      });
      for (let i = 0; i < text.length;) { const n = 1 + Math.floor(rnd() * 40); sc.write(text.slice(i, i + n)); i += n; }
      sc.end();
      const expected = Object.values(doc.data.owners).reduce((n, m) => n + Object.values(m).filter(v => v && typeof v === 'object' && !Array.isArray(v)).length, 0);
      assert.equal(caps, expected);
      if (mode === 'identity') assert.equal(out, text);
      else {
        const p = JSON.parse(out);
        for (const [o, m] of Object.entries(doc.data.owners)) for (const [id, v] of Object.entries(m)) {
          if (v && typeof v === 'object' && !Array.isArray(v)) assert.deepEqual(p.data.owners[o][id], { replaced: id });
          else assert.deepEqual(p.data.owners[o][id], v);
        }
        assert.deepEqual(p.data.cache ?? null, doc.data.cache ?? null);
      }
    }
  }
});
