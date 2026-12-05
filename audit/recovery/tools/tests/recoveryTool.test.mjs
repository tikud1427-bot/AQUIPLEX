/**
 * Recovery tool tests (audit/recovery, Phase F). Synthetic fixtures only — no
 * production data, no network, no database driver.
 *
 *   node --test audit/recovery/tools/tests/
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseBsonDump, assembleSources, unwrap, messageKey, mergeConcurrent, itemTime } from '../recoveryLib.mjs';
import { mergeHistory, mergeMinds } from '../mergeLib.mjs';

const require = createRequire(import.meta.url);
const { serialize } = require('bson');
const TOOLS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(TOOLS, '..', '..', '..');
const dump = docs => Buffer.concat(docs.map(d => Buffer.from(serialize(d))));
const env = d => JSON.stringify({ __aqua: { schema: 1, savedAt: 1 }, data: d });
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), `recovery-tool-${tag}-`));

// ── safety ───────────────────────────────────────────────────────────────────

test('verify-uus-gate (the one tool that loads app code) gives its child a from-scratch env: no MONGO_URI, mirror disabled', () => {
  const src = fs.readFileSync(path.join(TOOLS, 'verify-uus-gate.mjs'), 'utf8');
  assert.match(src, /AQUA_DISABLE_MONGO_MIRROR: '1'/);
  assert.match(src, /MONGO_URI: ''/);
  assert.match(src, /DATABASE_URL: ''/);
  assert.ok(!/\.\.\.process\.env/.test(src), 'the parent environment (which may hold production credentials) is never inherited');
});

test('the recovery tools import only node built-ins, bson, and each other — no driver, no app module', () => {
  for (const f of fs.readdirSync(TOOLS).filter(x => x.endsWith('.mjs') && x !== 'verify-uus-gate.mjs')) {
    const src = fs.readFileSync(path.join(TOOLS, f), 'utf8');
    const specs = [...src.matchAll(/(?:import\s[^'"]*from\s*|import\s*\(\s*|require\(\s*)['"]([^'"]+)['"]/g)].map(m => m[1]);
    for (const s of specs) assert.ok(s.startsWith('node:') || s === 'bson' || s.startsWith('./'), `${f} imports ${s}`);
    assert.ok(!/mongoose|mongodb|aqua\/src|MONGO_URI/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), `${f} references a driver, the app, or MONGO_URI`);
  }
});

// ── BSON + assembly ──────────────────────────────────────────────────────────

test('parseBsonDump reads concatenated documents and rejects a torn file', () => {
  const buf = dump([{ _id: 'a', json: '{}' }, { _id: 'b', n: 2 }]);
  assert.deepEqual(parseBsonDump(buf).map(d => d._id), ['a', 'b']);
  assert.throws(() => parseBsonDump(buf.subarray(0, buf.length - 3)), /BSON/);
});

test('assembleSources: live, chunked live, preserved (parts under live name), local (parts under own id), torn, orphan', () => {
  const big = env({ x: 'y'.repeat(30) });
  const [p0, p1] = [big.slice(0, 20), big.slice(20)];
  const docs = [
    { _id: '.aqua-mirror-canary', json: 'n' }, { _id: '.aqua-mirror-writer', instanceId: 'h:1:a' },
    { _id: '.aqua-a.json', json: env({ a: 1 }), gen: 5_000_000, writer: 'srv-x:1:a', updatedAt: 5000 },
    { _id: '.aqua-b.json', chunked: true, parts: 2, gen: 7, bytes: big.length, writer: 'srv-x:1:a' },
    { _id: '.aqua-b.json::part7:0', part: true, of: '.aqua-b.json', gen: 7, i: 0, json: p0 },
    { _id: '.aqua-b.json::part7:1', part: true, of: '.aqua-b.json', gen: 7, i: 1, json: p1 },
    { _id: 'conflict/.aqua-b.json/6', conflict: true, of: '.aqua-b.json', chunked: true, parts: 2, gen: 6, preservedAt: 9, preservedBy: 'srv-y:2:b' },
    { _id: '.aqua-b.json::part6:0', part: true, of: '.aqua-b.json', gen: 6, i: 0, json: p0 },
    { _id: '.aqua-b.json::part6:1', part: true, of: '.aqua-b.json', gen: 6, i: 1, json: p1 },
    { _id: 'conflict/.aqua-b.json/local-h:3:c', conflict: true, localRecovery: true, of: '.aqua-b.json', chunked: true, parts: 2, gen: 8, preservedAt: 10, writer: 'DESK:3:c' },
    { _id: 'conflict/.aqua-b.json/local-h:3:c::part8:0', part: true, of: 'conflict/.aqua-b.json/local-h:3:c', gen: 8, i: 0, json: p0 },
    { _id: 'conflict/.aqua-c.json/2', conflict: true, of: '.aqua-c.json', chunked: true, parts: 2, gen: 2, preservedAt: 11 },
    { _id: '.aqua-c.json::part2:0', part: true, of: '.aqua-c.json', gen: 2, i: 0, json: '{"c":' },
    { _id: '.aqua-d.json::part1:0', part: true, of: '.aqua-d.json', gen: 1, i: 0, json: env({ d: 1 }) },
  ];
  const s = assembleSources(docs);
  const by = id => s.find(x => x.sourceId === id);
  assert.equal(by('.aqua-a.json').kind, 'live');
  assert.equal(by('.aqua-a.json').host, 'srv-x');
  assert.equal(by('.aqua-b.json').json, big);
  assert.equal(by('conflict/.aqua-b.json/6').kind, 'preserved');
  assert.equal(by('conflict/.aqua-b.json/6').json, big, 'preserved parts are read under the live name');
  assert.equal(by('conflict/.aqua-b.json/local-h:3:c').kind, 'local');
  assert.equal(by('conflict/.aqua-b.json/local-h:3:c').parseOk, false, 'one of two parts present: never treated as complete');
  assert.match(by('conflict/.aqua-b.json/local-h:3:c').integrity, /mismatch/);
  assert.equal(by('conflict/.aqua-c.json/2').parseOk, false);
  assert.equal(by('orphan:.aqua-d.json@1').kind, 'orphan');
  assert.ok(!s.some(x => x.sourceId.includes('canary') || x.sourceId.includes('writer')));
});

// ── history ──────────────────────────────────────────────────────────────────

const msg = (role, ts, content) => ({ role, ts, content });

test('history: disjoint sources union; ids, owners, timestamps, metadata and intro markers preserved', () => {
  const base = { c1: { messages: [msg('user', 1, 'a'), msg('assistant', 2, 'b')], meta: { userId: 'u1', title: 'T', createdAt: 1, updatedAt: 2 } } };
  const post = { c2: { messages: [msg('user', 10, 'c')], meta: { userId: 'u1', kind: 'understanding_intro', introCompletedAt: 11, createdAt: 10, updatedAt: 11 } } };
  const r = mergeHistory([{ sourceId: 'base', data: base }, { sourceId: 'post', data: post }]);
  assert.deepEqual(Object.keys(r.data), ['c1', 'c2']);
  assert.deepEqual(r.data.c1, base.c1);
  assert.deepEqual(r.data.c2, post.c2);
  assert.equal(r.stats.introMarked, 1);
});

test('history: the same conversation in two sources merges messages by identity, ordered by ts, nothing dropped', () => {
  const a = { c: { messages: [msg('user', 1, 'q1'), msg('assistant', 2, 'a1')], meta: { userId: 'u', title: 'old', createdAt: 1, updatedAt: 2, pinned: true } } };
  const b = { c: { messages: [msg('user', 1, 'q1'), msg('user', 5, 'q2'), msg('assistant', 6, 'a2')], meta: { userId: 'u', title: 'new', createdAt: 4, updatedAt: 6, kind: 'understanding_intro' } } };
  const r = mergeHistory([{ sourceId: 'a', data: a }, { sourceId: 'b', data: b }]);
  assert.deepEqual(r.data.c.messages.map(m => m.content), ['q1', 'a1', 'q2', 'a2']);
  assert.equal(r.stats.duplicateMessagesCollapsed, 1);
  assert.equal(r.data.c.meta.title, 'old', 'the original title');
  assert.equal(r.data.c.meta.createdAt, 1);
  assert.equal(r.data.c.meta.updatedAt, 6);
  assert.equal(r.data.c.meta.kind, 'understanding_intro');
  assert.equal(r.data.c.meta.pinned, true);
  assert.deepEqual(r.provenance.c, ['a', 'b']);
});

test('history: two messages with the same ts but different text are both kept (a later timestamp never discards)', () => {
  const a = { c: { messages: [msg('user', 5, 'x')], meta: { userId: 'u' } } };
  const b = { c: { messages: [msg('user', 5, 'y')], meta: { userId: 'u' } } };
  assert.equal(mergeHistory([{ sourceId: 'a', data: a }, { sourceId: 'b', data: b }]).data.c.messages.length, 2);
  assert.notEqual(messageKey(msg('user', 5, 'x')), messageKey(msg('user', 5, 'y')));
});

test('history: a conversation id owned by two different users is NEVER merged — reported unresolved', () => {
  const a = { c: { messages: [msg('user', 1, 'mine')], meta: { userId: 'alice' } } };
  const b = { c: { messages: [msg('user', 2, 'theirs')], meta: { userId: 'bob' } } };
  const r = mergeHistory([{ sourceId: 'a', data: a }, { sourceId: 'b', data: b }]);
  assert.deepEqual(r.data.c.messages.map(m => m.content), ['mine']);
  assert.equal(r.data.c.meta.userId, 'alice');
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.unresolved[0].conversation.meta.userId, 'bob', 'the other version is retained for review, not lost');
});

test('history: conversations of a deleted account (deletedOwners) are dropped', () => {
  const a = { c: { messages: [], meta: { userId: 'gone', updatedAt: 5 } }, d: { messages: [], meta: { userId: 'stay', updatedAt: 5 } } };
  const r = mergeHistory([{ sourceId: 'a', data: a }], { deletedOwners: { 'user:gone': 10 } });
  assert.deepEqual(Object.keys(r.data), ['d']);
});

test('history: merging is idempotent (feeding the output back changes nothing)', () => {
  const a = { c: { messages: [msg('user', 1, 'q')], meta: { userId: 'u', createdAt: 1, updatedAt: 1 } } };
  const b = { c: { messages: [msg('assistant', 2, 'r')], meta: { userId: 'u', createdAt: 2, updatedAt: 2 } }, e: { messages: [], meta: { userId: 'v' } } };
  const once = mergeHistory([{ sourceId: 'a', data: a }, { sourceId: 'b', data: b }]).data;
  const twice = mergeHistory([{ sourceId: 'out', data: once }, { sourceId: 'a', data: a }, { sourceId: 'b', data: b }]).data;
  assert.deepEqual(twice, once);
});

// ── Mind ─────────────────────────────────────────────────────────────────────

const mind = (owner, extra = {}) => ({ ownerId: owner, version: 2, facts: {}, files: {}, beliefs: {}, goals: {}, episodes: {}, graph: { nodes: {}, edges: {} }, timeline: [], reflections: [], turnCount: 0, ...extra });

test('Mind: episodes (no ts/updatedAt/createdAt fields) are never dropped by a merge — the 2026-11-24 regression', () => {
  const ep = id => ({ id, title: 't', startedAt: 100, lastActivityAt: 200 });
  const a = mind('user:u', { episodes: { e1: ep('e1') }, createdAt: 1, updatedAt: 300 });
  const b = mind('user:u', { episodes: { e2: ep('e2') }, createdAt: 1000, updatedAt: 1100 });
  const r = mergeMinds([{ sourceId: 'a', at: 500, data: { 'user:u': a } }, { sourceId: 'b', at: 1200, data: { 'user:u': b } }]);
  assert.deepEqual(Object.keys(r.data['user:u'].episodes).sort(), ['e1', 'e2']);
  assert.equal(itemTime(ep('x')), 200);
});

test('Mind: tombstones are honoured; newer item wins per key; the superseded item is retained in the sidecar', () => {
  const a = mind('user:u', { beliefs: { 'role:k': { value: 'old', updatedAt: 10 }, 'x:gone': { value: 'v', updatedAt: 10 } }, createdAt: 1, updatedAt: 10 });
  const b = mind('user:u', { beliefs: { 'role:k': { value: 'new', updatedAt: 20 } }, tombstones: { beliefs: { 'x:gone': 15 } }, createdAt: 1000, updatedAt: 20 });
  const r = mergeMinds([{ sourceId: 'a', at: 100, data: { 'user:u': a } }, { sourceId: 'b', at: 2000, data: { 'user:u': b } }]);
  assert.equal(r.data['user:u'].beliefs['role:k'].value, 'new');
  assert.equal(r.data['user:u'].beliefs['x:gone'], undefined, 'deleted after the old copy was written');
  assert.equal(r.superseded.length, 1);
  assert.equal(r.superseded[0].item.value, 'old');
  assert.ok(!r.superseded.some(s => s.key === 'x:gone'), 'a deletion is not retained anywhere');
});

test('Mind: turnCount sums only across disjoint copies; owners never mix; deleted owners are dropped', () => {
  const r = mergeMinds([
    { sourceId: 'base', at: 100, data: { 'user:a': mind('user:a', { turnCount: 64, createdAt: 10, updatedAt: 90 }), 'user:b': mind('user:b', { turnCount: 3, createdAt: 10, updatedAt: 90 }) } },
    { sourceId: 'post', at: 900, data: { 'user:a': mind('user:a', { turnCount: 28, createdAt: 500, updatedAt: 800 }) }, deletedOwners: { 'user:b': 95 } },
    { sourceId: 'dup', at: 950, data: { 'user:a': mind('user:a', { turnCount: 92, createdAt: 10, updatedAt: 900 }) } },
  ]);
  assert.equal(r.data['user:a'].turnCount, 92, '64 + 28 summed (disjoint), then max with an overlapping copy');
  assert.equal(r.data['user:a'].createdAt, 10);
  assert.equal(r.data['user:b'], undefined);
  assert.deepEqual(Object.keys(r.data), ['user:a']);
  assert.equal(r.deletedOwners['user:b'], 95);
});

test('Mind merge PARITY with the real mindStore.mergeForFlush (isolated process, mirror disabled, temp data dir)', () => {
  const dir = tmp('parity');
  const ours = mind('user:p', {
    facts: { name: { value: 'A', ts: 50 }, city: { value: 'X', ts: 10 } },
    beliefs: { 'id:role': { value: 'dev', updatedAt: 40 } },
    episodes: { e1: { id: 'e1', startedAt: 5, lastActivityAt: 9 } },
    tombstones: { facts: { old: 30 } }, graph: { nodes: { n1: { id: 'n1', weight: 1 } }, edges: {} },
    appliedTurns: { t1: 1 }, turnCount: 3, updatedAt: 100,
  });
  const disk = mind('user:p', {
    facts: { city: { value: 'Y', ts: 20 }, old: { value: 'z', ts: 25 }, job: { value: 'j', ts: 5 } },
    beliefs: { 'id:role': { value: 'pm', updatedAt: 30 } },
    episodes: { e2: { id: 'e2', startedAt: 6, lastActivityAt: 7 } },
    tombstones: { facts: { name: 40 } }, graph: { nodes: { n2: { id: 'n2', weight: 1 } }, edges: {} },
    appliedTurns: { t2: 2 }, turnCount: 5, updatedAt: 200,
  });
  const script = `
    const { mergeForFlush } = await import(${JSON.stringify(path.join(REPO, 'aqua', 'src', 'mind', 'mindStore.js').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'))});
    const ours = ${JSON.stringify(ours)}; const disk = ${JSON.stringify(disk)};
    const memory = new Map([['user:p', ours]]);
    mergeForFlush(memory, { 'user:p': disk }, { dirtyOwners: new Set(['user:p']), deletedOwners: new Map(), base: new Map() });
    process.stdout.write('@@' + JSON.stringify(memory.get('user:p')));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: dir, encoding: 'utf8', timeout: 120_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, AQUA_DATA_DIR: dir, AQUA_DISABLE_MONGO_MIRROR: '1', MONGO_URI: '', DATABASE_URL: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  const real = JSON.parse(r.stdout.slice(r.stdout.indexOf('@@') + 2));
  const port = mergeConcurrent(JSON.parse(JSON.stringify(ours)), JSON.parse(JSON.stringify(disk)));
  for (const k of ['facts', 'beliefs', 'goals', 'episodes', 'files', 'tombstones', 'graph', 'appliedTurns', 'turnCount', 'updatedAt']) {
    assert.deepEqual(port[k], real[k], `parity on ${k}`);
  }
  assert.deepEqual(Object.keys(real.episodes).sort(), ['e1', 'e2'], 'the app itself no longer drops episodes');
  assert.equal(real.facts.old, undefined, 'tombstoned (30) after its last change (25): deleted');
  assert.equal(real.facts.name.value, 'A', 'changed (50) after its tombstone (40): said again, so live');
  assert.equal(real.facts.job.value, 'j', 'no tombstone: kept');
  assert.equal(real.facts.city.value, 'Y', 'newer wins');
});

// ── end to end: inventory + recover on a synthetic dump ──────────────────────

test('end to end: original untouched, desktop excluded by default, outputs deterministic, every message kept', () => {
  const work = tmp('e2e');
  const LOSS = Date.UTC(2026, 10, 16, 9, 24);
  const baseHist = { c1: { messages: [msg('user', 1, 'q'), msg('assistant', 2, 'a')], meta: { userId: 'u1', createdAt: 1, updatedAt: 2 } } };
  const strandedHist = { c2: { messages: [msg('user', LOSS + 10, 'q2')], meta: { userId: 'u1', kind: 'understanding_intro', createdAt: LOSS + 10, updatedAt: LOSS + 10 } } };
  const deskHist = { ...baseHist, c9: { messages: [msg('user', 3, 'laptop')], meta: { userId: 'u9' } } };
  const baseMind = { 'user:u1': mind('user:u1', { beliefs: { 'a:b': { value: 1, updatedAt: 5 } }, createdAt: 1, updatedAt: 5, turnCount: 4 }) };
  const strandedMind = { 'user:u1': mind('user:u1', { beliefs: { 'c:d': { value: 2, updatedAt: LOSS + 20 } }, createdAt: LOSS + 5, updatedAt: LOSS + 20, turnCount: 1 }) };
  const g = ms => ms * 1000 + 1;
  const docs = [
    { _id: '.aqua-history.json', json: env({}), gen: g(LOSS + 50), writer: 'srv-live:1:a', updatedAt: LOSS + 50 },
    { _id: '.aqua-mind.json', json: env({}), gen: g(LOSS + 50), writer: 'srv-live:1:a', updatedAt: LOSS + 50 },
    { _id: 'conflict/.aqua-history.json/x', conflict: true, of: '.aqua-history.json', gen: g(LOSS - 1000), json: env(baseHist), preservedAt: LOSS, preservedBy: 'srv-old:1:b' },
    { _id: 'conflict/.aqua-mind.json/y', conflict: true, of: '.aqua-mind.json', gen: g(LOSS - 900), json: env(baseMind), preservedAt: LOSS + 1000, preservedBy: 'srv-old:1:b' },
    { _id: 'conflict/.aqua-history.json/local-srv-s:1:c', conflict: true, localRecovery: true, of: '.aqua-history.json', json: env(strandedHist), preservedAt: LOSS + 100, writer: 'srv-s:1:c' },
    { _id: 'conflict/.aqua-mind.json/local-srv-s:1:c', conflict: true, localRecovery: true, of: '.aqua-mind.json', json: env(strandedMind), preservedAt: LOSS + 100, writer: 'srv-s:1:c' },
    { _id: 'conflict/.aqua-history.json/local-DESK:1:d', conflict: true, localRecovery: true, of: '.aqua-history.json', json: env(deskHist), preservedAt: LOSS + 200, writer: 'DESK:1:d' },
  ];
  const original = path.join(work, 'orig.bson');
  fs.writeFileSync(original, dump(docs));
  const before = fs.readFileSync(original);
  const run = (script, args) => spawnSync(process.execPath, [path.join(TOOLS, script), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  const out = path.join(work, 'out');
  const inv = run('inventory.mjs', ['--original', original, '--work', out, '--public', path.join(work, 'cmp.json'), '--targets', 'u1']);
  assert.equal(inv.status, 0, inv.stderr);
  const rec = () => run('recover.mjs', ['--work', out, '--report', path.join(work, 'sum.json'), '--targets', 'u1']);
  assert.equal(rec().status, 0);
  const h1 = fs.readFileSync(path.join(out, 'history.recovered.json'), 'utf8');
  const m1 = fs.readFileSync(path.join(out, 'mind.recovered.json'), 'utf8');
  assert.equal(rec().status, 0);
  assert.equal(fs.readFileSync(path.join(out, 'history.recovered.json'), 'utf8'), h1, 'deterministic');
  assert.equal(fs.readFileSync(path.join(out, 'mind.recovered.json'), 'utf8'), m1);
  assert.deepEqual(fs.readFileSync(original), before, 'original dump untouched');
  const H = unwrap(JSON.parse(h1)).data, M = unwrap(JSON.parse(m1)).data;
  assert.deepEqual(Object.keys(H).sort(), ['c1', 'c2'], 'desktop-only conversation excluded by default');
  assert.equal(H.c2.meta.kind, 'understanding_intro');
  assert.deepEqual(Object.keys(M['user:u1'].beliefs).sort(), ['a:b', 'c:d']);
  assert.equal(M['user:u1'].turnCount, 5);
  for (const t of ['q', 'a', 'q2', 'laptop']) assert.ok(!fs.readFileSync(path.join(work, 'cmp.json'), 'utf8').includes(`"${t}"`), 'public report carries no message text');
  assert.ok(!inv.stdout.includes('q2') && !rec().stdout.includes('q2'), 'terminal output carries no message text');
});
