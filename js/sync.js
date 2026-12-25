// Sync client. Local-first: selling never waits for the network. When a
// connection exists the app pushes what changed and pulls what is new.
//
// The server holds ciphertext only. Auth is the centre key itself (hashed), so
// there is no account to create on the server and nothing to reset.

import { meta, store, markAllDirty } from './db.js';
import { DEFAULT_SYNC_URL } from './config.js';

// A request that cannot hang. Without this, one stalled fetch leaves the
// module's "running" flag set and every later sync returns the same dead
// promise: the phone looks connected and silently stops catching up.
const REQUEST_TIMEOUT_MS = 12000;
async function fetchT(url, opts = {}, ms = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sha256Hex(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The centre id and the sync secret are both derived from the centre key, so
// they are the same on every device without anything to register.
export async function centreIdFor(centreKeyB64) {
  const raw = atob(centreKeyB64);
  return sha256Hex(raw + '|divebook-centre');
}

export async function authFor(centreKeyB64) {
  const raw = atob(centreKeyB64);
  return sha256Hex(raw + '|divebook-auth');
}

export async function syncConfig() {
  const set = await meta.get('syncUrl', '');
  return set || DEFAULT_SYNC_URL || '';
}

export async function setSyncUrl(url) {
  return meta.set('syncUrl', String(url || '').trim().replace(/\/$/, ''));
}

// Who this device is signed in as. Set on a successful PIN entry; without it
// the client falls back to the legacy centre-key path, which the server only
// accepts until the centre has its first account.
let session = null;
export function setSession(s) {
  session = s || null;
  // The session outlives the page and the phone: he signs in once and stays
  // signed in until he signs out himself. It is stored beside the data it
  // unlocks, on this device only, and it is the only thing that ends it.
  meta.set('session', session ? { accountId: session.accountId, accountKey: session.accountKey } : null).catch(() => {});
}
export function getSession() {
  return session;
}

async function sha256HexLocal(text) {
  return sha256Hex(text);
}

// Tell the server about a staff account (create, PIN change, deactivate). Only
// the manager's session may do this; the server enforces it.
export async function pushAccount({ accountId, name, role, verifier, active }) {
  const url = await syncConfig();
  const centreKey = await meta.get('centreKey');
  if (!url || !centreKey || !session) return { skipped: true };
  const body = {
    centre: await centreIdFor(centreKey),
    auth: await authFor(centreKey), // only used to set up the first accounts
    ...(session ? { token: session.accountKey, accountId: session.accountId } : {}),
    accounts: [{ id: accountId, name, role, verifier, active: active !== false }],
  };
  try {
    const res = await fetchT(url + '/v1/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return { error: res.status };
    return await res.json();
  } catch (e) {
    return { error: 'network' };
  }
}

// The verifier the server keeps: SHA-256 of the account key, nothing reversible.
export async function verifierFor(accountKey) {
  return sha256HexLocal(accountKey);
}

// Push every account's verifier in one request. The manager's device does this
// after a PIN sign-in, so accounts made before the server URL existed still
// reach it. If the server has account rows it cannot authenticate, the request
// is retried once with the repair flag, which the server accepts only for a
// centre created by this same centre credential and only until it is sealed.
export async function pushAllAccounts(accounts) {
  const url = await syncConfig();
  const centreKey = await meta.get('centreKey');
  if (!url || !centreKey || !session) return { skipped: true };
  const list = (accounts || [])
    .filter((a) => a && a.id && a.verifier)
    .map((a) => ({ id: a.id, name: a.name, role: a.role, verifier: a.verifier, active: a.active !== false }));
  if (!list.length) return { skipped: true };
  const base = {
    centre: await centreIdFor(centreKey),
    auth: await authFor(centreKey),
    recovery: (await meta.get('recoverySecret')) || undefined,
    token: session.accountKey,
    accountId: session.accountId,
    accounts: list,
  };
  const post = async (body) => {
    try {
      const res = await fetchT(url + '/v1/accounts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text().catch(() => '');
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (e) {}
      return { status: res.status, ok: res.ok, json, text: text.slice(0, 200) };
    } catch (e) {
      return { error: 'network' };
    }
  };
  let r = await post(base);
  if (!r.ok && (r.status === 401 || r.status === 403)) {
    const repair = await post({ ...base, repair: true });
    if (repair.ok) return { ...repair, repaired: true };
    return repair;
  }
  return r;
}

// One letter to the guest, sent as the centre and never as anybody else. The
// address on it is the centre's own, from its own settings; the app has no
// other address to give, and the server refuses a letter without one. What
// comes back is the server's plain answer, not a code: the caller turns it
// into words the man at the counter can read.
export async function mailGuest({ to, replyTo, fromName, subject, text, html, attachment, booking }) {
  const url = await syncConfig();
  const centreKey = await meta.get('centreKey');
  if (!url || !centreKey) return { error: 'no-url' };
  if (!session) return { error: 'signed-out' };
  const body = {
    centre: await centreIdFor(centreKey),
    auth: await authFor(centreKey),
    token: session.accountKey,
    accountId: session.accountId,
    to,
    // The centre's own address is the letter's reply-to: the sender is the
    // app's own address, which the mail service has verified, so the guest can
    // answer the centre and the letter still lands. The worker refuses a letter
    // with no reply-to, because a guest with no one to answer has no one.
    ...(replyTo ? { replyTo } : {}),
    ...(fromName ? { fromName } : {}),
    subject,
    text,
    // Which ticket this letter is. The server keeps one letter per ticket, and
    // without this it can only tell letters apart by the subject.
    ...(booking ? { booking } : {}),
    ...(html ? { html } : {}),
    ...(attachment ? { attachment } : {}),
  };
  try {
    const res = await fetchT(url + '/v1/mail', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const raw = await res.text().catch(() => '');
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch (e) {}
    if (!res.ok) return { error: (data && data.error) || 'failed', status: res.status };
    return { ok: true, messageId: (data && data.messageId) || null };
  } catch (e) {
    return { error: 'network' };
  }
}

// A new device: the centre code is all it has, so it asks for the staff list.
// Nothing else is readable with the centre credential.
export async function fetchAccounts(centreKeyB64) {
  const url = await syncConfig();
  if (!url || !centreKeyB64) return { error: 'no-url' };
  try {
    const res = await fetchT(url + '/v1/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ centre: await centreIdFor(centreKeyB64), auth: await authFor(centreKeyB64) }),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) return { error: res.status, text: text.slice(0, 120) };
    const data = JSON.parse(text);
    return { accounts: Array.isArray(data.accounts) ? data.accounts : [] };
  } catch (e) {
    return { error: 'network' };
  }
}

// Rows per push. Small enough that a bad connection can still get one through.
const PUSH_CHUNK = 25;

let running = null;
let runningSince = 0;

export function syncNow({ force = false } = {}) {
  // A sync that has been "in flight" for longer than the request timeout is
  // not in flight: drop it rather than let it wedge the phone forever.
  if (running && Date.now() - runningSince > REQUEST_TIMEOUT_MS + 8000) {
    running = null;
  }
  if (running) return running;
  runningSince = Date.now();
  running = run(force).finally(() => {
    running = null;
    runningSince = 0;
  });
  return running;
}

// A sync that really runs now, even if one is in flight: the caller gets its
// own answer instead of the answer to somebody else's request. Sign-in needs
// this, because the tick that fired a moment earlier started before the session
// existed and answers "signed-out".
export async function syncNowFresh(opts = {}) {
  if (running) {
    try {
      await running;
    } catch (e) {
      /* the in-flight one failed; ours still runs */
    }
  }
  return syncNow(opts);
}

async function run(force) {
  const url = await syncConfig();
  const centreKey = await meta.get('centreKey');
  if (!url || !centreKey) return { skipped: true };
  if (!navigator.onLine && !force) return { offline: true };
  // Nothing to sync as before a PIN is entered: the centre key alone is refused
  // once the centre has accounts, and a 403 in the log looks like a bug.
  if (!session) return { skipped: 'signed-out' };

  const centre = await centreIdFor(centreKey);
  // Two cursors, because the server and the phones do not share a clock.
  //
  // sinceSeq is the one that matters: the server stamps every write with a
  // version number from a per-centre counter and this phone asks for everything
  // above the last version it saw. A booking can then never be written behind
  // the cursor, however wrong a phone's clock is and however exactly it lands
  // inside another phone's pull.
  //
  // since is the clock cursor the first builds used, kept so this phone still
  // works against a server that has not been updated: it re-reads the last five
  // minutes, and applyRemote keeps the newer copy of anything seen twice.
  const lastSeq = Number((await meta.get('lastSeq')) || 0) || 0;
  const lastSync = (await meta.get('lastSync')) || '1970-01-01T00:00:00.000Z';
  const overlap = 5 * 60 * 1000;
  const since = new Date(new Date(lastSync).getTime() - overlap).toISOString();
  const dirty = await store.dirty();
  // A phone that sold for a week with no signal comes back with hundreds of
  // rows. Posting all of them in one request with a twelve-second timeout is how
  // a weak connection retries the same oversized batch forever: the rows stay
  // dirty and nothing ever leaves. The batch is bounded, and the rest stays in
  // the queue for the next tick, which this one schedules straight away.
  const chunk = dirty.slice(0, PUSH_CHUNK);

  const body = {
    centre,
    auth: await authFor(centreKey),
    ...(session ? { token: session.accountKey, accountId: session.accountId } : {}),
    since,
    sinceSeq: lastSeq,
    changes: chunk.map((r) => ({
      id: r.id,
      kind: r.kind,
      updatedAt: r.updatedAt,
      deleted: r.deleted ? 1 : 0,
      iv: r.iv,
      ct: r.ct,
    })),
  };

  let res;
  try {
    res = await fetchT(url + '/v1/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    await meta.set('lastSyncError', String(e.message || e));
    return { error: 'network' };
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    await meta.set('lastSyncError', res.status + ' ' + text.slice(0, 200));
    return { error: res.status };
  }
  const json = await res.json();
  await store.markClean(chunk.map((r) => r.id));
  // Patches that are up have done their work: they are kept for a day in case a
  // phone that was off asks for them again, then dropped.
  store.dropCleanPatches().catch(() => {});
  const changed = await store.applyRemote(json.changes || []);
  // Only forward to a version we were actually handed rows for.
  if (typeof json.cursor === 'number' && Number.isFinite(json.cursor)) await meta.set('lastSeq', json.cursor);
  await meta.set('lastSync', json.now || new Date().toISOString());
  await meta.set('lastSyncError', null);
  await meta.set('lastSyncAt', new Date().toISOString());
  const queued = Math.max(0, dirty.length - chunk.length);
  // More waiting: keep going rather than wait a whole tick for each batch.
  if (queued) setTimeout(() => { syncNow().catch(() => {}); }, 800);
  return { pushed: chunk.length, pulled: (json.changes || []).length, changed, cursor: json.cursor, queued };
}

let started = false;
export function startAutoSync(onStatus) {
  // One ticker per page. Called again after a sign-in so a device that started
  // empty (setup or join) gets its ticker too.
  if (started) return () => {};
  started = true;
  const tick = async () => {
    const r = await syncNow();
    onStatus && onStatus(r);
  };
  window.addEventListener('online', tick);
  window.addEventListener('focus', tick);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick();
  });
  // Short enough that a sale on one phone shows on the manager's within a few
  // seconds, and cheap: one small request per phone per tick.
  const timer = setInterval(tick, 15000);
  setTimeout(tick, 1500);
  return () => clearInterval(timer);
}

// --- the day's ticket numbers -----------------------------------------
//
// A serial used to come from a counter on the phone. Two phones selling in the
// same minute both issued 001, and only the three-letter device tag told the two
// tickets apart: on paper, «تكت 001» was two tickets. The number now comes from
// the centre, which hands out a block of numbers to a device in one answer, so
// a phone that is offline can keep selling from its own block and still never
// meet another phone's numbers.
//
// The contract with the server, one request:
//   POST {url}/v1/serial  {centre, auth, token, accountId, day, size, floor}
//   → {from, to}            inclusive, reserved for this caller, never reused
// `floor` is the highest number this device has already seen for that day, so a
// server that has never counted before (a new deploy, an old centre) cannot hand
// out a number that is already on a ticket. size 1 is a single number, size 25 a
// block for the day. Nothing secret is in the request and the answer is two
// integers.
export async function reserveSerials({ day, size = 1, floor = 0 }) {
  const url = await syncConfig();
  const centreKey = await meta.get('centreKey');
  if (!url || !centreKey) return { error: 'no-url' };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { error: 'offline' };
  const body = {
    centre: await centreIdFor(centreKey),
    auth: await authFor(centreKey),
    ...(session ? { token: session.accountKey, accountId: session.accountId } : {}),
    day: String(day || ''),
    size: Math.max(1, Math.min(200, Number(size) || 1)),
    floor: Math.max(0, Math.floor(Number(floor) || 0)),
  };
  try {
    const res = await fetchT(url + '/v1/serial', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, 8000);
    if (!res.ok) return { error: res.status };
    const j = await res.json();
    const from = Number(j && j.from);
    const to = Number(j && j.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) return { error: 'bad-answer' };
    return { from, to };
  } catch (e) {
    return { error: 'network' };
  }
}

// The phone believes it is in sync and the server does not have the rows. That
// happens when a centre's rows are gone from the server but this phone's cursor
// is already past them: every sync then sends nothing, pulls nothing, and comes
// back a clean 200 while the server stays empty. This puts the whole store back
// in the queue and rewinds the cursors, so the next sync is a full upload.
export async function reuploadEverything() {
  const n = await markAllDirty();
  await meta.set('lastSeq', 0);
  await meta.set('lastSync', '1970-01-01T00:00:00.000Z');
  const r = await syncNowFresh({ force: true });
  return { marked: n, result: r };
}
