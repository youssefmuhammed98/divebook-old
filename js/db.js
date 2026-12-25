// Storage, encryption and accounts.
//
// Everything the app keeps is a record: { id, kind, updatedAt, deleted, data }.
// Records are stored in IndexedDB with their payload encrypted (AES-GCM) by a
// key derived from the centre key. The same encrypted blob is what sync sends,
// so the server only ever holds ciphertext.

const DB_NAME = 'divebook';
const DB_VERSION = 1;
// Rows of this kind are not records: each one is the list of fields somebody
// changed on another record, and it is applied field by field on arrival.
const PATCH_KIND = '__patch';
const textEnc = new TextEncoder();
const textDec = new TextDecoder();

let dbp = null;

export function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('records')) {
        const s = db.createObjectStore('records', { keyPath: 'id' });
        s.createIndex('kind', 'kind');
        s.createIndex('dirty', 'dirty');
        s.createIndex('updatedAt', 'updatedAt');
      }
      if (!db.objectStoreNames.contains('local')) db.createObjectStore('local', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    try {
      out = fn(s);
    } catch (e) {
      reject(e);
      return;
    }
    // A request resolves with its own result, and a request for a key that is
    // not there has no result at all: undefined, not the request object. Handing
    // back the request made a missing row look like a row, and the next put
    // failed with "key path did not yield a value" — which is how a second
    // phone's first write died with no message on screen.
    t.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const meta = {
  async get(k, dflt = null) {
    const row = await tx('meta', 'readonly', (s) => s.get(k));
    return row ? row.v : dflt;
  },
  async set(k, v) {
    await tx('meta', 'readwrite', (s) => s.put({ k, v }));
    return v;
  },
  async all() {
    return tx('meta', 'readonly', (s) => s.getAll());
  },
};

// Put a whole backup back in one transaction: either everything in the file
// lands or nothing does, so a restore can never leave half the data behind.
export async function replaceAll({ records = [], meta: metaRows = [] } = {}) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction(['records', 'meta', 'local'], 'readwrite');
    const rs = t.objectStore('records');
    const ms = t.objectStore('meta');
    rs.clear();
    ms.clear();
    t.objectStore('local').clear();
    for (const r of records) if (r && r.id) rs.put(r);
    for (const m of metaRows) if (m && m.k) ms.put(m);
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  tombCache = null;
}

// --- crypto ------------------------------------------------------------

const b64 = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))),
  dec: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

export function randomB64(bytes = 32) {
  return b64.enc(crypto.getRandomValues(new Uint8Array(bytes)));
}

let recordKey = null;

// The centre key is 32 random bytes generated on the first device. It is the
// one thing that can decrypt the synced data, so it is shown once as a
// recovery code and typed into any other device (the manager's phone).
export async function setCentreKey(centreKeyB64) {
  const raw = b64.dec(centreKeyB64);
  const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  recordKey = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: textEnc.encode('divebook-v1'), info: textEnc.encode('records') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return recordKey;
}

export async function encryptJson(obj) {
  if (!recordKey) throw new Error('locked');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, recordKey, textEnc.encode(JSON.stringify(obj)));
  return { iv: b64.enc(iv), ct: b64.enc(ct) };
}

export async function decryptJson(blob) {
  if (!recordKey) throw new Error('locked');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64.dec(blob.iv) },
    recordKey,
    b64.dec(blob.ct),
  );
  return JSON.parse(textDec.decode(pt));
}

// Recovery code: the 20-byte centre key as 32 base32 characters, in groups of 4.
//
// Every code a person reads or types starts with the product's own name, OCTODE.
// It is a fixed literal, not the centre's name and not part of the key: it comes
// off the front before the groups are decoded, so the same key reads as
// OCTODE-062M-GS2T-… and the older 062M-GS2T-… still opens the same data.
const CODE_PREFIX = 'OCTODE';
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function keyToCode(b64key) {
  const bytes = b64.dec(b64key);
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out.match(/.{1,4}/g).join('-');
}

// The code as he reads it out, with the product's name in front.
export function displayCode(b64key) {
  const bare = keyToCode(b64key);
  return bare ? `${CODE_PREFIX}-${bare}` : '';
}

export function codeToKey(code) {
  // The name comes off the front first. It has to: every letter of OCTODE is in
  // the base32 alphabet, so decoding the whole string would fold the brand into
  // the key and open nothing.
  let text = String(code || '').toUpperCase().replace(/\s+/g, '');
  if (text.startsWith(CODE_PREFIX + '-')) text = text.slice(CODE_PREFIX.length + 1);
  else if (text.startsWith(CODE_PREFIX)) text = text.slice(CODE_PREFIX.length).replace(/^-/, '');
  const clean = text.replace(/[^A-Z2-9]/g, '');
  let bits = '';
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length && bytes.length < 20; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  if (bytes.length !== 20) return null;
  return b64.enc(new Uint8Array(bytes));
}

// --- accounts ----------------------------------------------------------

const PBKDF2_ITERATIONS = 120000;

export async function hashPin(pin, saltB64, iterations = PBKDF2_ITERATIONS) {
  const salt = b64.dec(saltB64);
  const base = await crypto.subtle.importKey('raw', textEnc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, 256);
  return b64.enc(bits);
}

export async function newPinRecord(pin) {
  const salt = randomB64(16);
  const hash = await hashPin(pin, salt);
  return { pinSalt: salt, pinHash: hash, iterations: PBKDF2_ITERATIONS };
}

// The key a phone presents to the sync server for one account. It is derived
// here, on the phone, from the centre key plus the account id and the PIN; the
// PIN itself never leaves the device and the server only ever stores a hash of
// this value.
export async function deriveAccountKey(centreKeyB64, accountId, pin) {
  const raw = b64.dec(centreKeyB64);
  const salt = new TextEncoder().encode('divebook-account|' + String(accountId));
  const base = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    base,
    256,
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyPin(account, pin) {
  if (!account || !account.pinHash) return false;
  const h = await hashPin(pin, account.pinSalt, account.iterations || PBKDF2_ITERATIONS);
  return timingSafeEqual(h, account.pinHash);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

// --- records -----------------------------------------------------------

// --- deletes are final -------------------------------------------------
//
// A record that was deleted must not come back. The store alone cannot promise
// that: a page that was opened before the delete still holds the old copy in
// memory, and one tap on it would write the whole record back: a hotel, a
// trip, a booking that was cancelled or wiped. So every delete is remembered
// here, on the device, and every write is checked against that list first.
//
// The list is a small map of id -> when it was deleted, kept beside the data
// in IndexedDB. It survives reloads, it is filled from this device's own
// deletes and from deletes that arrive from the server, and it is the reason a
// stale page or a retry cannot resurrect anything.
const TOMBSTONE_KEY = 'tombstones';
const TOMBSTONE_MAX = 4000;
let tombCache = null;

async function tombMap() {
  if (tombCache) return tombCache;
  const v = await meta.get(TOMBSTONE_KEY, {});
  tombCache = v && typeof v === 'object' ? v : {};
  return tombCache;
}

export async function isDeleted(id) {
  const t = await tombMap();
  return !!t[id];
}

async function rememberDeleted(id, at) {
  const t = await tombMap();
  if (!t[id]) t[id] = at || new Date().toISOString();
  const ids = Object.keys(t);
  if (ids.length > TOMBSTONE_MAX) {
    // Oldest go first. A delete only has to outlive the pages that were open
    // around it, and no phone keeps four thousand of those in one day.
    ids.sort((a, b) => String(t[a]).localeCompare(String(t[b])));
    for (const k of ids.slice(0, ids.length - TOMBSTONE_MAX)) delete t[k];
  }
  await meta.set(TOMBSTONE_KEY, t);
}

// Only a person adding the thing again clears the mark: a hotel deleted and
// then typed back in with the same name is a new hotel, not the old one.
export async function forgetDeleted(id) {
  const t = await tombMap();
  if (!t[id]) return false;
  delete t[id];
  await meta.set(TOMBSTONE_KEY, t);
  return true;
}

function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2) + Date.now();
}

// A counter that is handed out once, across every tab on this phone. The read
// and the write happen inside one read-write transaction on the meta store, so
// two tabs cannot both read 4 and both write 5 — which is how two tickets made
// in the same second got one serial. Nothing here is a secret: a sequence number
// does not need the record key, so it can live in the clear.
export async function nextSeq(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction('meta', 'readwrite');
    const st = t.objectStore('meta');
    let out = 0;
    const g = st.get(key);
    g.onsuccess = () => {
      const row = g.result;
      out = Math.max(Number(row ? row.v : 0) || 0, 0) + 1;
      st.put({ k: key, v: out });
    };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// Every record back in the queue, for the one case where the phone believes it
// is in sync and the server does not have the rows: a cursor that is ahead of a
// server that was emptied or reset. Nothing is sent here; the next sync pushes
// the queue it finds.
export async function markAllDirty() {
  const rows = await tx('records', 'readonly', (s) => s.getAll());
  await tx('records', 'readwrite', (s) => {
    for (const r of rows) s.put({ ...r, dirty: 1 });
  });
  return rows.length;
}

export const store = {
  async put(kind, data, id = null, opts = {}) {
    const key = id || data.id || uuid();
    // The record was deleted. Nothing an open page still holds may put it back;
    // only an explicit re-add (revive) starts it again.
    if (opts.revive) await forgetDeleted(key);
    else if (await isDeleted(key)) return null;
    const enc = await encryptJson(data);
    const row = {
      id: key,
      kind,
      updatedAt: new Date().toISOString(),
      deleted: 0,
      dirty: 1,
      iv: enc.iv,
      ct: enc.ct,
    };
    await tx('records', 'readwrite', (s) => s.put(row));
    return row.id;
  },

  // Change some fields of a record, not the whole thing. Every screen holds the
  // record it drew; if it wrote that copy back, it would also write back the
  // fields somebody else changed since (a cancellation, a payment, a no-show),
  // and that is how a deleted or cancelled booking came back. So a screen says
  // which fields it touched and the store reads the rest fresh, inside the
  // same transaction.
  // An edit does not travel as the whole record. Two phones editing one ticket
  // used to send two whole copies and the later one took everything, including
  // the field the other person had just changed. What goes up now is the list of
  // fields this person touched, as its own small row: two edits to different
  // fields both survive, and two edits to the same field resolve by the server's
  // order with a line on the ticket instead of a silent loss.
  async patch(kind, id, changes, opts = {}) {
    if (!id) return null;
    if (!opts.revive && (await isDeleted(id))) return null;
    const row = await tx('records', 'readonly', (s) => s.get(id));
    // gone, or never here: a late edit cannot bring a record back, and a record
    // this device has never seen is a create, not a patch.
    if (!row || typeof row !== 'object' || row.deleted || !row.id) return null;
    let cur = {};
    try {
      cur = await decryptJson({ iv: row.iv, ct: row.ct });
    } catch (e) {
      cur = {};
    }
    const fields = Object.keys(changes || {});
    if (!fields.length) return id;
    const at = new Date().toISOString();
    // The fields this edit settles stop being in doubt.
    const conflicts = { ...(cur._conflicts || {}) };
    for (const f of fields) delete conflicts[f];
    const fieldAt = { ...(cur._fieldAt || {}) };
    for (const f of fields) fieldAt[f] = at;
    const enc = await encryptJson({
      ...cur,
      ...changes,
      _editedAt: at,
      _fieldAt: fieldAt,
      _conflicts: Object.keys(conflicts).length ? conflicts : undefined,
    });
    const patchId = 'patch-' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2));
    const patchEnc = await encryptJson({ target: id, targetKind: kind, fields: changes, base: row.updatedAt || '', at });
    await tx('records', 'readwrite', (s) => {
      // the record itself is changed here and stays clean: what leaves this
      // phone is the patch row below, not the copy
      s.put({ ...row, updatedAt: at, dirty: 0, iv: enc.iv, ct: enc.ct });
      s.put({ id: patchId, kind: PATCH_KIND, updatedAt: at, deleted: 0, dirty: 1, iv: patchEnc.iv, ct: patchEnc.ct });
    });
    return id;
  },

  // Patches still waiting to go up, newest last: used to keep a field this phone
  // has just changed from being overwritten by a slower phone's edit.
  async pendingPatches() {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readonly');
      const req = t.objectStore('records').index('kind').getAll(PATCH_KIND);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const out = [];
    for (const r of rows) {
      if (!r.dirty) continue;
      try {
        const body = await decryptJson({ iv: r.iv, ct: r.ct });
        out.push({ ...body, _id: r.id });
      } catch (e) {
        /* an unreadable patch is not a reason to stop */
      }
    }
    return out;
  },

  // A field this phone was about to push has been beaten by a later edit from
  // another phone. It is taken out of the patch, so the push cannot put the
  // older value back over the newer one.
  async dropPatchFields(entries) {
    if (!entries || !entries.length) return;
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readwrite');
      const st = t.objectStore('records');
      for (const { id, fields } of entries) {
        const g = st.get(id);
        g.onsuccess = () => {
          const row = g.result;
          if (!row || !row.iv) return;
          decryptJson({ iv: row.iv, ct: row.ct })
            .then(async (body) => {
              const keep = { ...(body.fields || {}) };
              for (const f of fields) delete keep[f];
              if (!Object.keys(keep).length) { st.delete(id); return; }
              const enc = await encryptJson({ ...body, fields: keep });
              st.put({ ...row, iv: enc.iv, ct: enc.ct });
            })
            .catch(() => {});
        };
      }
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  },

  // Old patches are dropped once they are up: they have done their work, and a
  // phone that keeps every edit forever grows a second database.
  async dropCleanPatches(olderThanMs = 86400000) {
    const db = await openDb();
    const cut = new Date(Date.now() - olderThanMs).toISOString();
    await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readwrite');
      const s = t.objectStore('records');
      const req = s.index('kind').getAll(PATCH_KIND);
      req.onsuccess = () => {
        for (const r of req.result) {
          if (!r.dirty && String(r.updatedAt || '') < cut) s.delete(r.id);
        }
      };
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  },

  async get(id) {
    const row = await tx('records', 'readonly', (s) => s.get(id));
    if (!row || row.deleted) return null;
    return { ...(await decryptJson({ iv: row.iv, ct: row.ct })), id: row.id, updatedAt: row.updatedAt };
  },

  async list(kind) {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readonly');
      const idx = t.objectStore('records').index('kind');
      const req = idx.getAll(kind);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const out = [];
    for (const row of rows) {
      if (row.deleted) continue;
      try {
        out.push({ ...(await decryptJson({ iv: row.iv, ct: row.ct })), id: row.id, updatedAt: row.updatedAt });
      } catch (e) {
        console.warn('record could not be decrypted', row.id, e);
      }
    }
    return out;
  },

  async remove(id) {
    if (!id) return;
    await rememberDeleted(id);
    const row = await tx('records', 'readonly', (s) => s.get(id));
    if (!row) return;
    await tx('records', 'readwrite', (s) =>
      s.put({ ...row, deleted: 1, dirty: 1, updatedAt: new Date().toISOString(), iv: null, ct: null }),
    );
  },

  async dirty() {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readonly');
      const req = t.objectStore('records').index('dirty').getAll(1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    // A delete travels; a live copy of something deleted does not. If one is
    // still dirty here it is the old version of a deleted record, and pushing
    // it is exactly what brought it back on the server.
    const t = await tombMap();
    return rows.filter((r) => !t[r.id] || r.deleted);
  },

  // Remove a row outright, with no tombstone. Only for the app's own housekeeping
  // (old log lines), never for something a person deleted.
  async drop(ids) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readwrite');
      const s = t.objectStore('records');
      for (const id of ids || []) s.delete(id);
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  },

  async markClean(ids) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readwrite');
      const s = t.objectStore('records');
      for (const id of ids) {
        const g = s.get(id);
        g.onsuccess = () => {
          const row = g.result;
          if (row) s.put({ ...row, dirty: 0 });
        };
      }
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  },

  // Apply records pulled from the server: last write wins per record, except
  // for a delete, which always wins. A delete is the one thing another phone
  // can be wrong about: a page that was open before it still holds the record
  // and will keep pushing it, so the tombstone has to be re-asserted until the
  // server agrees instead of being overwritten by the old copy.
  // Every field patch this phone holds, sent or not. A restore replaces the data
  // those patches describe, so they go with it.
  // Stamp the rows that came out of a backup, inside the row itself, so the
  // fact travels with the record to every phone that pulls it.
  async markRestored(ids, stamp) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readwrite');
      const st = t.objectStore('records');
      for (const id of ids) {
        const g = st.get(id);
        g.onsuccess = () => {
          const row = g.result;
          if (!row || !row.iv) return;
          decryptJson({ iv: row.iv, ct: row.ct })
            .then((body) => {
              const enc = encryptJson({ ...body, _restoredAt: stamp });
              return enc;
            })
            .then((enc) => { st.put({ ...row, iv: enc.iv, ct: enc.ct, dirty: 1 }); })
            .catch(() => {});
        };
      }
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  },

  async clearPatches() {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readwrite');
      const s = t.objectStore('records');
      const req = s.index('kind').getAll(PATCH_KIND);
      req.onsuccess = () => { for (const r of req.result) s.delete(r.id); };
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
  },

  async applyRemote(rows) {
    const db = await openDb();
    const tom = await tombMap();
    let changed = 0;
    const deletedNow = [];
    const reassert = [];
    // A field this phone has changed and not yet sent wins over a slower phone's
    // edit of the same field; the phone that loses it shows the line.
    const pending = new Map();
    for (const p of await this.pendingPatches()) {
      if (!p || !p.target) continue;
      const fields = pending.get(p.target) || new Map();
      for (const f of Object.keys(p.fields || {})) fields.set(f, { at: String(p.at || ''), id: p._id });
      pending.set(p.target, fields);
    }
    const beaten = [];
    const patchRows = [];
    await new Promise((resolve, reject) => {
      const t = db.transaction('records', 'readwrite');
      const s = t.objectStore('records');
      for (const r of rows) {
        if (!r || !r.id) continue;
        if (r.kind === PATCH_KIND) {
          patchRows.push(r);
          continue;
        }
        if (!r.deleted && tom[r.id]) {
          // The old copy of something deleted, arriving live.
          reassert.push(r.id);
          continue;
        }
        if (r.deleted) deletedNow.push(r.id);
        const g = s.get(r.id);
        g.onsuccess = () => {
          const local = g.result;
          // Which copy is newer is the server's call, not this phone's: every row
          // here came back above the last version this phone saw, in the server's
          // own order. Comparing the two phones' clocks instead is what split two
          // devices for good: a phone running two hours behind could never win the
          // comparison, so its edit stayed dirty, the other phone's copy arrived
          // with a later clock and took the row every time, and the two never
          // agreed on what the ticket said.
          // So an edit this phone has not pushed yet keeps its place — it goes up
          // with the next push and takes the server's next version — and anything
          // already pushed takes the server's copy.
          if (!r.deleted && local && local.dirty) return;
          s.put({ id: r.id, kind: r.kind, updatedAt: r.updatedAt, deleted: r.deleted ? 1 : 0, dirty: 0, iv: r.iv, ct: r.ct });
          changed++;
        };
      }
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    });
    // Each patch is applied field by field onto the copy this phone holds. Two
    // people editing two fields of one ticket both keep their work; two people
    // editing the same field end with the server's later patch, and the phone
    // that lost it says so on the ticket instead of quietly dropping it.
    for (const pr of patchRows) {
      let p = null;
      try {
        p = await decryptJson({ iv: pr.iv, ct: pr.ct });
      } catch (e) {
        continue;
      }
      if (!p || !p.target || !p.fields) continue;
      const row = await tx('records', 'readonly', (s) => s.get(p.target));
      if (!row || row.deleted || !row.iv) continue;
      let cur = null;
      try {
        cur = await decryptJson({ iv: row.iv, ct: row.ct });
      } catch (e) {
        continue;
      }
      // A row that came back from a backup is the file's state as of the
      // restore. A patch written before that moment describes data that was
      // replaced, and applying it would walk the ticket backwards — the value
      // would disagree with the history printed under it. Anything newer is a
      // real edit and still lands.
      const restoredAt = String((cur && cur._restoredAt) || '');
      if (restoredAt && String(p.at || '') < restoredAt) continue;
      const held = pending.get(p.target) || new Map();
      const conflicts = { ...(cur._conflicts || {}) };
      const next = { ...cur };
      let touched = false;
      let flagged = false;
      for (const [f, v] of Object.entries(p.fields)) {
        const mine = held.get(f);
        if (mine) {
          // The rule, written down: the later edit wins, whichever phone made
          // it. So a field this phone has not sent yet only stands if it was
          // written after the one arriving. If the arriving edit is the later
          // one, it is applied here and taken out of our unsent patch, so our
          // push cannot put the older value back on top of it.
          if (String(p.at || '') >= String(mine.at || '')) {
            beaten.push({ id: mine.id, fields: [f] });
            conflicts[f] = p.at || new Date().toISOString();
            flagged = true;
          } else {
            conflicts[f] = mine.at || new Date().toISOString();
            flagged = true;
            continue;
          }
        }
        const same = JSON.stringify(next[f] === undefined ? null : next[f]) === JSON.stringify(v === undefined ? null : v);
        if (same) continue;
        // The rule, in one line: the later edit wins, whichever phone made it.
        // A patch written before this phone's own last write of the same field
        // does not land, even when our write has already gone up and is no
        // longer waiting — otherwise an edit made offline an hour ago would beat
        // one made a minute ago just because it reached the server later.
        const mineAt = String((cur._fieldAt || {})[f] || '');
        if (mineAt && String(p.at || '') < mineAt) {
          conflicts[f] = p.at || new Date().toISOString();
          flagged = true;
          continue;
        }
        // Was THIS FIELD changed here after the patch's base? Then two people
        // touched the same field and this arrival is the winner, and the person
        // who lost it is told. A record that was edited in another field is not
        // a clash, and saying it was is how a line like this gets ignored.
        const touchedHere = mineAt > String(p.base || '');
        if (p.base && touchedHere) {
          conflicts[f] = p.at || new Date().toISOString();
          flagged = true;
        }
        next[f] = v;
        touched = true;
      }
      if (!touched && !flagged) continue;
      if (flagged) next._conflicts = conflicts;
      const enc = await encryptJson(next);
      await tx('records', 'readwrite', (s) => s.put({ ...row, updatedAt: new Date().toISOString(), dirty: 0, iv: enc.iv, ct: enc.ct }));
      changed++;
    }
    // Fields our own unsent patch lost to a later edit are taken out of it, so
    // the push cannot walk the value back.
    if (beaten.length) await this.dropPatchFields(beaten).catch(() => {});
    for (const id of deletedNow) await rememberDeleted(id);
    // Put the delete back on the server: the next push carries it again.
    for (const id of reassert) {
      await rememberDeleted(id);
      await tx('records', 'readwrite', (s) => {
        const g = s.get(id);
        g.onsuccess = () => {
          const row = g.result;
          s.put({ id, kind: (row && row.kind) || 'record', updatedAt: new Date().toISOString(), deleted: 1, dirty: 1, iv: null, ct: null });
        };
      });
    }
    return changed;
  },
};

export const local = {
  async put(id, data) {
    await tx('local', 'readwrite', (s) => s.put({ id, data }));
  },
  async get(id) {
    const row = await tx('local', 'readonly', (s) => s.get(id));
    return row ? row.data : null;
  },
  async remove(id) {
    await tx('local', 'readwrite', (s) => s.delete(id));
  },
  async clear() {
    await tx('local', 'readwrite', (s) => s.clear());
  },
};

export async function requestPersistent() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      const already = await navigator.storage.persisted();
      if (already) return true;
      return await navigator.storage.persist();
    }
  } catch (e) {
    /* ignore */
  }
  return false;
}

export async function storageEstimate() {
  try {
    return await navigator.storage.estimate();
  } catch (e) {
    return null;
  }
}
