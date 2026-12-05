#!/usr/bin/env node
/**
 * Load a backup's aqua_kv.bson into a LOCAL MongoDB for a restore rehearsal.
 *   REHEARSAL_URI=mongodb://127.0.0.1:57017/aqua_rehearsal node audit/recovery/prod/rehearse-load.mjs <aqua_kv.bson>
 * Refuses any host other than 127.0.0.1 / localhost. Replaces the rehearsal
 * database's aqua_kv collection only.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { MongoClient } = require('mongodb');
const { deserialize } = require('bson');

const uri = process.env.REHEARSAL_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/[A-Za-z0-9_]+$/.test(uri)) { console.error('REHEARSAL_URI must be mongodb://127.0.0.1:<port>/<db>'); process.exit(2); }
const buf = fs.readFileSync(process.argv[2]);
const docs = [];
for (let off = 0; off < buf.length;) { const len = buf.readInt32LE(off); docs.push(deserialize(buf.subarray(off, off + len), { promoteLongs: false })); off += len; }
const client = new MongoClient(uri);
await client.connect();
const col = client.db().collection('aqua_kv');
await col.deleteMany({});
if (docs.length) await col.insertMany(docs, { ordered: true });
console.log(`loaded ${await col.countDocuments({})} docs into the rehearsal database`);
await client.close();
