/**
 * AQUA core — incremental JSON object scanner (2026-11-28, Gmail Phase 4E).
 *
 * Reads a JSON document in chunks (a file read piecewise, mirror parts one at a time) and
 * captures only the object values at key paths the caller wants, as text. The document is
 * never held as one string and never parsed as a whole; each captured object is small and is
 * JSON.parse'd by the caller. Used to load and to verify the UKO store (files/ukoStore.js,
 * connect/gmail/emailGenerations.js), whose whole-file string costs 2 bytes per character in
 * V8 once any non-Latin-1 character is present (a 48 MB store → a ~97 MB string).
 *
 *   const sc = createObjectScanner({ want: keys => …, onObject: (keys, text) => … });
 *   sc.write(chunk); …; sc.end();     // end() throws unless the document is complete JSON
 *
 * `keys` is the path of object keys from the root to the value (array frames contribute
 * null). `want(keys)` is asked when an object value begins; a wanted value is captured
 * whole (nested content included) and handed to onObject when it closes. Strings are
 * tracked exactly (escapes across chunk boundaries included), so braces inside strings never
 * count. Structure is validated as far as needed to know paths and nesting: an unbalanced,
 * truncated or trailing-garbage document makes end() throw (callers then fall back to the
 * full parser, which reports the corruption).
 */
export class JsonScanError extends Error {}

/*
 * Phase 4H (2026-11-29): optional `onPass(text)` — every piece of the document that is NOT part
 * of a captured value, in order, so a caller can REWRITE a document as a stream (emit onPass text
 * unchanged, and for each captured value either its text or a replacement). onObject runs at the
 * exact point of the value, between the onPass pieces before and after it. Absent: unchanged.
 */
export function createObjectScanner({ want, onObject, onPass = null }) {
  const stack = [];          // frames: { t: '{'|'[', key: string|null, expectKey: boolean }
  let inStr = false, escPending = false;
  let keyParts = null;       // collecting a key string (raw, escapes intact)
  let cap = null;            // { depth, parts: [], keys }
  let done = false;          // the root value closed
  let sawRoot = false;
  const keysPath = () => stack.map(f => (f.t === '{' ? f.key : null));

  function closeKey() {
    const raw = keyParts.join('');
    keyParts = null;
    const top = stack[stack.length - 1];
    try { top.key = JSON.parse(`"${raw}"`); } catch { throw new JsonScanError('invalid key string'); }
    top.expectKey = false;
  }

  function write(chunk) {
    if (typeof chunk !== 'string' || !chunk.length) return;
    let i = 0;
    const n = chunk.length;
    let capStart = cap ? 0 : -1;
    let keyStart = keyParts ? 0 : -1;
    let passStart = cap ? -1 : 0;                        // onPass: start of not-yet-passed text in this chunk
    // The next backslash at or after i, searched again only once i has passed it. Without this,
    // every string without an escape searched to the end of the chunk — quadratic in the number
    // of strings per chunk (measured: 175 s to verify 400 messages once rawContent, whose "\n"
    // escapes kept that search short, left the store).
    let nextB = -1;
    while (i < n) {
      if (inStr) {
        if (escPending) { escPending = false; i++; continue; }
        // jump to the next quote or backslash
        let q = chunk.indexOf('"', i);
        if (nextB !== n && nextB < i) { nextB = chunk.indexOf('\\', i); if (nextB === -1) nextB = n; }
        let b = nextB;
        if (q === -1) q = n;
        if (b < q) {                                     // an escape: skip the escaped char
          if (b + 1 >= n) { escPending = true; i = n; } else i = b + 2;
          continue;
        }
        if (q === n) { i = n; continue; }                // string continues in the next chunk
        inStr = false;
        if (keyParts) { keyParts.push(chunk.slice(keyStart, q)); keyStart = -1; closeKey(); }
        i = q + 1;
        continue;
      }
      const c = chunk.charCodeAt(i);
      if (done && !(c === 32 || c === 10 || c === 13 || c === 9)) throw new JsonScanError('content after the root value');
      if (c === 34) {                                    // "
        inStr = true;
        const top = stack[stack.length - 1];
        if (!cap && top && top.t === '{' && top.expectKey) { keyParts = []; keyStart = i + 1; }
        i++;
        continue;
      }
      if (c === 123 || c === 91) {                       // { [
        if (cap) { cap.depth++; i++; continue; }
        const keys = keysPath();
        if (c === 123 && stack.length && want(keys)) {
          if (onPass && passStart >= 0 && i > passStart) onPass(chunk.slice(passStart, i));
          passStart = -1;
          cap = { depth: 1, parts: [], keys };
          capStart = i;
        } else {
          stack.push({ t: c === 123 ? '{' : '[', key: null, expectKey: c === 123 });
          sawRoot = true;
        }
        i++;
        continue;
      }
      if (c === 125 || c === 93) {                       // } ]
        if (cap) {
          if (--cap.depth === 0) {
            cap.parts.push(chunk.slice(capStart, i + 1));
            const { keys, parts } = cap;
            cap = null; capStart = -1;
            passStart = i + 1;
            onObject(keys, parts.join(''));
          }
          i++;
          continue;
        }
        const top = stack.pop();
        if (!top || (c === 125) !== (top.t === '{')) throw new JsonScanError('unbalanced document');
        if (!stack.length) done = true;
        i++;
        continue;
      }
      if (!cap && c === 44) {                            // ,
        const top = stack[stack.length - 1];
        if (top && top.t === '{') { top.expectKey = true; top.key = null; }
      }
      i++;
    }
    if (cap && capStart >= 0) cap.parts.push(chunk.slice(capStart));
    if (keyParts && keyStart >= 0) keyParts.push(chunk.slice(keyStart));
    if (onPass && !cap && passStart >= 0 && passStart < n) onPass(chunk.slice(passStart));
  }

  function end() {
    if (inStr || cap || stack.length || !sawRoot || !done) throw new JsonScanError('incomplete document');
  }
  return { write, end };
}

/** Feed a file through `write` in ~1 MB UTF-8-safe chunks (one chunk in memory at a time). */
export async function feedFile(fs, file, write, { chunkBytes = 1 << 20 } = {}) {
  const { StringDecoder } = await import('node:string_decoder');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkBytes);
    const dec = new StringDecoder('utf8');
    for (;;) {
      const got = fs.readSync(fd, buf, 0, buf.length, null);
      if (!got) break;
      write(dec.write(got === buf.length ? buf : buf.subarray(0, got)));
    }
    write(dec.end());
  } finally { fs.closeSync(fd); }
}

/** Synchronous variant (store load at module init). */
export function feedFileSync(fs, StringDecoder, file, write, { chunkBytes = 1 << 20 } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkBytes);
    const dec = new StringDecoder('utf8');
    for (;;) {
      const got = fs.readSync(fd, buf, 0, buf.length, null);
      if (!got) break;
      write(dec.write(got === buf.length ? buf : buf.subarray(0, got)));
    }
    write(dec.end());
  } finally { fs.closeSync(fd); }
}
