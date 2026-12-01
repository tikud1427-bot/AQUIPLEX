/**
 * TEST ONLY — a Mongo-collection-shaped fake persisted to ONE JSON file, so that
 * successive child processes ("deploys") share the same mirror. Same matching and
 * CAS / duplicate-key semantics as the in-memory fake of the mirror tests
 * (core/tests/mongoMirrorRecoveryGuards.test.js), plus $in / $ne / $gte.
 * One process at a time (the tests run hosts sequentially).
 */
import fs from 'node:fs';

export function fileBackedMongo(file, { down = false } = {}) {
  const docs = new Map(fs.existsSync(file) ? Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))) : []);
  const save = () => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(docs))); fs.renameSync(`${file}.tmp`, file); };
  const op = (d, k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$exists' in v) return (d[k] !== undefined) === v.$exists;
      if ('$lt' in v) return d[k] < v.$lt;
      if ('$gte' in v) return d[k] >= v.$gte;
      if ('$in' in v) return v.$in.includes(d[k]);
      if ('$ne' in v) return d[k] !== v.$ne;
    }
    return d[k] === v;
  };
  const matches = (d, q) => Object.entries(q).every(([k, v]) => op(d, k, v));
  const offline = () => { if (col.down) throw Object.assign(new Error('connection timed out'), { name: 'MongoNetworkError' }); };
  const col = {
    file, down,
    find(q = {}) { return { toArray: async () => { offline(); return [...docs.values()].filter(d => matches(d, q)).map(d => ({ ...d })); } }; },
    async findOne(q = {}) { offline(); const d = [...docs.values()].find(x => matches(x, q)); return d ? { ...d } : null; },
    async updateOne(filter, update, opts = {}) {
      offline();
      const d = docs.get(filter._id);
      if (d && matches(d, filter)) { docs.set(filter._id, { ...d, ...update.$set }); save(); return { matchedCount: 1 }; }
      if (!opts.upsert) return { matchedCount: 0 };
      if (d) { const e = new Error('E11000 duplicate key error'); e.code = 11000; throw e; }
      docs.set(filter._id, { _id: filter._id, ...update.$set }); save(); return { upsertedCount: 1 };
    },
    async deleteMany(q = {}) { offline(); let n = 0; for (const [id, d] of docs) if (matches(d, q)) { docs.delete(id); n++; } if (n) save(); return { deletedCount: n }; },
    all: () => [...docs.values()],
  };
  return col;
}

/** Every stored body of the mirror, chunk sets reassembled per (of, gen), for content scans. */
export function mirrorBodies(file) {
  if (!fs.existsSync(file)) return [];
  const docs = Object.values(JSON.parse(fs.readFileSync(file, 'utf8')));
  const out = [];
  const sets = new Map();
  for (const d of docs) {
    if (d.part) { const k = `${d.of}\u0000${d.gen}`; if (!sets.has(k)) sets.set(k, []); sets.get(k).push(d); continue; }
    if (typeof d.json === 'string') out.push({ id: d._id, kind: d.conflict ? (d.localRecovery ? 'local-recovery' : (d.protected ? 'protected' : 'conflict')) : 'live', json: d.json });
  }
  for (const [k, parts] of sets) {
    const [of, gen] = k.split('\u0000');
    out.push({ id: `${of}::parts@${gen}`, kind: 'parts', json: parts.sort((a, b) => a.i - b.i).map(p => p.json).join('') });
  }
  return out;
}
