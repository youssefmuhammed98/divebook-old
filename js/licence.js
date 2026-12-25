// The licence on this phone.
//
// The app asks the licence server once at boot and keeps the answer here, on
// the device, beside the data it unlocks. Nothing about selling waits for that
// answer: a centre that is offline keeps working on the last answer it had, and
// the rules for how long are in licence-core.js.
import { meta } from './db.js';
import { LICENCE_URL } from './config.js';
import { keyToCode } from './db.js';
import { decideLicence } from './licence-core.js';
import { t } from './lang.js';
import { BUILD } from './version.js';

const KEY = 'licence';
// A centre the licence server has never heard of still gets to work for this
// long from its first check: a mistyped or re-issued code must not stop a
// paying centre's morning. Suspension is a different answer and has no grace.
const TRIAL_DAYS = 14;
const DAY = 24 * 60 * 60 * 1000;
const daysSinceIso = (iso) => {
  const t = new Date(String(iso || '')).getTime();
  return Number.isFinite(t) ? (Date.now() - t) / DAY : Infinity;
};

// The centre's id on the licence server: its own code, hashed. The code is what
// the centre knows and can read off its recovery screen; the sync key never
// leaves the phone for this.
export async function centreHash(centreKey) {
  const code = String(keyToCode(centreKey) || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
  return code ? sha256Hex(code) : '';
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
// Which phone is asking. A random id made here, once, and kept with the app's
// own data: nothing about the phone itself ever leaves it. The licence server
// counts these so one licence is not quietly used by the whole marina.
const DEVICE_KEY = 'deviceId';

async function deviceId() {
  let id = await meta.get(DEVICE_KEY, '');
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    const b = new Uint8Array(16);
    if (globalThis.crypto && crypto.getRandomValues) crypto.getRandomValues(b);
    else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
    id = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    await meta.set(DEVICE_KEY, id);
  }
  return id;
}

export const licenceConfigured = () => !!LICENCE_URL;

async function cached() {
  return (await meta.get(KEY, null)) || null;
}

// What this phone believes right now, without touching the network.
export async function licenceState() {
  const c = await cached();
  // A phone the cap turned away, and that has no licence of its own to fall
  // back on: it says so plainly instead of pretending the centre has none.
  if (c && c.limit && !c.row) {
    return { mode: 'readonly', reason: 'device-limit', paidUntil: '', daysLeft: null, cap: c.limit.cap || 0, detail: `الاشتراك متسجل على ${c.limit.cap || 0} أجهزة` };
  }
  const st = decideLicence({
    licence: (c && c.row) || null,
    lastCheckAt: (c && c.lastCheckAt) || '',
    configured: licenceConfigured(),
  });
  if (!licenceConfigured() || !c) return st;
  // The server does not know this centre. A phone that is selling keeps
  // selling: an unknown id is a warning, never a stop. A phone that never had
  // a licence gets one window of TRIAL_DAYS from its first check, and only the
  // end of that window stops it. Revoking a centre is «suspended», which still
  // stops on the next check with no grace at all.
  if (!c.row && (c.missing || c.firstMissingAt)) {
    const first = c.firstMissingAt || c.lastCheckAt || '';
    const days = daysSinceIso(first);
    if (days <= TRIAL_DAYS) {
      return { mode: 'warn', reason: 'unregistered', paidUntil: '', daysLeft: Math.max(0, Math.ceil(TRIAL_DAYS - days)), detail: 'الاشتراك لسه متسجلش' };
    }
    return { mode: 'readonly', reason: 'no-licence', paidUntil: '', daysLeft: 0, detail: 'مفيش اشتراك متسجل للسنتر ده' };
  }
  // A licence in hand that the server no longer recognises: still a warning.
  if (c.row && c.unknown && st.mode === 'ok') {
    return { ...st, mode: 'warn', reason: 'unknown-centre', detail: 'السيرفر مش عارف السنتر ده' };
  }
  return st;
}

export async function licenceReadonly() {
  const st = await licenceState();
  return st.mode === 'readonly';
}

// One question to the licence server. Any answer that is not an answer (no
// signal, a 500, a captive portal) leaves the last good one in place: the phone
// is not punished for the network's bad day.
export async function refreshLicence() {
  if (!licenceConfigured()) return { mode: 'off', reason: 'off' };
  const centreKey = await meta.get('centreKey');
  if (!centreKey) return licenceState();
  // Which centre this phone belongs to, for the licence server: the centre's
  // own code, hashed. The code is what the centre knows and can read off its
  // recovery screen; the sync key never leaves the phone for this.
  let centre = '';
  try {
    centre = await centreHash(centreKey);
    if (!centre) return licenceState();
  } catch {
    return licenceState();
  }
  const prev = (await cached()) || {};
  const keep = () => ({ ...prev, centre, lastTryAt: new Date().toISOString() });
  try {
    const device = await deviceId();
    const res = await fetch(`${LICENCE_URL.replace(/\/$/, '')}/v1/licence?centre=${encodeURIComponent(centre)}&device=${encodeURIComponent(device)}`, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    const now = new Date().toISOString();
    if (res.ok) {
      const row = await res.json();
      await meta.set(KEY, { row, centre, lastCheckAt: now, lastTryAt: now });
    } else if (res.status === 409) {
      // The licence is on as many phones as it allows. A phone that already has
      // an answer keeps it: the cap keeps a new phone from joining, it does not
      // cut off a phone that is already selling. Nothing here shortens the
      // offline grace either, because a refusal is an answer, not silence.
      const body = await res.json().catch(() => ({}));
      if (prev.row) await meta.set(KEY, keep());
      else await meta.set(KEY, { row: null, centre, lastCheckAt: now, lastTryAt: now, limit: { cap: body.cap || 0, count: body.count || 0 } });
    } else if (res.status === 404) {
      // The server does not know this centre. A phone holding a licence keeps
      // it and shows a warning; a phone with none starts its one window now and
      // keeps the first date, so a restart cannot start the fortnight again.
      if (prev.row) await meta.set(KEY, { ...keep(), unknown: true });
      else await meta.set(KEY, { row: null, centre, firstMissingAt: prev.firstMissingAt || now, lastCheckAt: now, lastTryAt: now, missing: true });
    } else {
      await meta.set(KEY, keep());
    }
  } catch {
    await meta.set(KEY, keep());
  }
  return licenceState();
}

// The strip at the top of the screen. Silent while everything is fine.
//
// It sits above every screen, so it is the first sentence a manager reads: in
// English it has to be English from end to end. The days-left fragment used to
// be Arabic whatever the language, and it dropped Arabic into the middle of a
// translated line — «The subscription is not registered yet · باقي 14 يوم».
// Every piece here goes through t(), placeholders included.
export function licenceBanner(st) {
  if (!st || st.mode === 'off' || st.mode === 'ok') return '';
  const days = st.daysLeft == null ? '' : String(Math.abs(st.daysLeft));
  const left = st.daysLeft == null
    ? ''
    : st.daysLeft >= 0
      ? ' · ' + t('باقي {} يوم').replace('{}', days)
      : ' · ' + t('خلص من {} يوم').replace('{}', days);
  if (st.mode === 'warn') {
    // An unregistered centre has nothing to count down: a day figure here read
    // «باقي 26653 يوم» — seventy-three years — which is not a fact about anything
    // he can act on. The sentence he needs is that the app works.
    if (st.reason === 'unregistered') return `<div class="lic-strip warn">${t('الاشتراك لسه متسجلش')} — ${t('التطبيق شغال عادي')}</div>`;
    // The same state as an unregistered centre, said the same way in both
    // languages: the server does not know it, and the app keeps working.
    if (st.reason === 'unknown-centre') return `<div class="lic-strip warn">${t('الاشتراك لسه متسجلش')} — ${t('التطبيق شغال عادي')}</div>`;
    return `<div class="lic-strip warn">${st.reason === 'expiring' ? `${t('الاشتراك قرب يخلص')}${left}` : t('الاشتراك محتاج نت عشان يتأكد')}</div>`;
  }
  const why = st.reason === 'device-limit'
    ? t('الاشتراك متسجل على {} أجهزة — كلمنا نزود العدد').replace('{}', String(st.cap || 0))
    : st.reason === 'suspended'
      ? t('الاشتراك موقوف')
      : st.reason === 'offline'
        ? t('مفيش اتصال بسرفر الاشتراك بقاله {} يوم').replace('{}', String(st.silentDays == null ? days : st.silentDays))
        : st.reason === 'no-licence'
          ? t('مفيش اشتراك متسجل للسنتر ده')
          : t('الاشتراك خلص');
  return `<div class="lic-strip stop">${why} — ${t('التطبيق بيعرض ويطبع اللي عنده، ومش بيسجل ولا بيعدّل ولا بيحصّل ولا بيرجّع')}</div>`;
}

// What the centre calls itself, sent to the licence server so the owner sees a
// centre rather than a hex id in the admin list.
//
// The logo is redrawn at 96px before it goes: a 3 MB photo off a phone becomes
// a few kilobytes, and the server refuses anything over 120 KB outright. It is
// sent when the centre saves its details, and once a day at boot while the
// details are unchanged; offline it simply waits, because nothing here is worth
// a failed save on the centre's phone.
const INFO_KEY = 'centreInfoSent';
const INFO_EVERY = 24 * 60 * 60 * 1000;

async function shrinkLogo(dataUrl) {
  const src = String(dataUrl || '');
  if (!src.startsWith('data:image/')) return '';
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const size = 96;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    const side = Math.min(img.width, img.height);
    g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
    return c.toDataURL('image/png');
  } catch (e) {
    return '';
  }
}

// The link the owner sent. It carries a token and nothing else: the centre's
// key is made on this phone at setup and never travels back, so nothing in the
// link could open a centre's records. It can only reserve a licence.
export async function inviteInfo(token) {
  if (!LICENCE_URL) return { ok: false, error: 'off' };
  try {
    const res = await fetch(`${LICENCE_URL.replace(/\/$/, '')}/v1/invite?token=${encodeURIComponent(token)}`, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body.error || String(res.status) };
    return body;
  } catch (e) {
    return { ok: false, error: 'offline' };
  }
}

export async function claimInvite(token, centre = {}) {
  if (!LICENCE_URL) return { ok: false, error: 'off' };
  const centreKey = await meta.get('centreKey');
  const centreId = await centreHash(centreKey).catch(() => '');
  if (!centreId) return { ok: false, error: 'no centre key' };
  try {
    const res = await fetch(`${LICENCE_URL.replace(/\/$/, '')}/v1/invite/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token,
        centre: centreId,
        name: String(centre.name || '').slice(0, 80),
        phone: String(centre.phone || '').slice(0, 40),
        appVer: BUILD,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body.error || String(res.status) };
    // The licence is attached now: take the server's answer as this phone's
    // own state instead of waiting for the next boot.
    await refreshLicence();
    return body;
  } catch (e) {
    return { ok: false, error: 'offline' };
  }
}

export async function reportCentreInfo(centre = {}) {
  if (!LICENCE_URL) return { skipped: 'gate off' };
  const centreKey = await meta.get('centreKey');
  const centreId = await centreHash(centreKey).catch(() => '');
  if (!centreId) return { skipped: 'no centre key' };
  const name = String(centre.name || '').slice(0, 80);
  const phone = String(centre.phone || '').slice(0, 40);
  const logo = await shrinkLogo(centre.logo);
  // Which build this phone runs: the one thing that tells him a centre is on an
  // old version without asking them.
  const body = { centre: centreId, name, phone, logo, appVer: BUILD, site: String(centre.website || '') };
  const stamp = await sha256Hex(JSON.stringify(body));
  const prev = (await meta.get(INFO_KEY, null)) || null;
  if (prev && prev.stamp === stamp && Date.now() - new Date(prev.at || 0).getTime() < INFO_EVERY) {
    return { skipped: 'unchanged' };
  }
  try {
    const res = await fetch(`${LICENCE_URL.replace(/\/$/, '')}/v1/centre`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    if (res.ok) {
      await meta.set(INFO_KEY, { stamp, at: new Date().toISOString() });
      return { ok: true };
    }
    return { error: res.status };
  } catch (e) {
    // Offline: keep it for the next boot. The phone is the source of truth for
    // its own name, so nothing is lost by waiting.
    return { offline: true };
  }
}
