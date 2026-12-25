// DiveDesk — the dive centre booking app: state, routing and screens.
//
// The engine is unchanged: passport MRZ reading (mrz.js), encrypted storage
// (db.js), sync (sync.js) and the printable documents (print.js). This file is
// the interface: the dark navy skin, three roles, and the screens each reaches.
//
// Roles:
//   seller     — name + PIN. Scans passports, makes tickets, sees only his own.
//   assistant  — name + PIN. Boat list and reservation sheet for any date,
//                read-only, no ticket editing, no per-seller figures.
//   manager    — sees every seller's sales, prints them, manages staff.

import { openDb, meta, store, local, replaceAll, setCentreKey, randomB64, keyToCode, displayCode, codeToKey, newPinRecord, verifyPin, deriveAccountKey, requestPersistent, storageEstimate, nextSeq } from './db.js';
import { syncNow, syncNowFresh, reuploadEverything, setSyncUrl, startAutoSync, setSession, pushAccount, pushAllAccounts, fetchAccounts, verifierFor, reserveSerials, mailGuest } from './sync.js';
import { BUILD } from './version.js';
import { MrzScanner, interpret, interpretLoose, verifyRaw, checkField } from './mrz.js';
import { $, $$, esc, on, money, todayISO, fmtDate, fmtTime, timeText, monthLabel, thisMonth, toast, sheet, busy, sum, roomCount, uid, icon, padSerial, formatSerial } from './ui.js';
import { licenceState, refreshLicence, licenceBanner, licenceReadonly, reportCentreInfo, inviteInfo, claimInvite } from './licence.js';
import { DEFAULT_SYNC_URL } from './config.js';
import { iso3 } from './iso.js';
import { COUNTRIES, countryLabel } from './countries.js';
import {
  printSalesReport,
  printTextPage,
  printDailyBoatSheet,
  printReceptionSheet,
  printBoatList,
  printBoatLists,
  printDiveList,
  printDiveTicket,
  langForCountry,
  printBlankPaper,
  printDayClose,
  printMorningPack,
  printCdwsNotice,
  tripIsSnorkel,
  printTicketPlaceholder,
  clearPrintArea,
  shareTicket,
  ticketFile,
  saveTicketFile,
  ticketCanvas,
  isMinor,
  paperDay,
} from './print.js';
import { qrSvg, ticketPayload } from './qr.js';
import { MAKADI_HOTELS, registerHotels, hotelPair } from './seed-hotels.js';
import { BOATS, boatPair, boatEn, registerBoats } from './seed-boats.js';
import { buildXlsx } from './xlsx.js';
import { setLang, getLang, applyLang, applyEnglish, watchLang, t } from './lang.js';

// The app's own name. It is the maker's name on the screens — never on a
// paper, where the centre's own name is the only name that belongs.
const PRODUCT = 'Octode';

const state = {
  accounts: [],
  lists: [],
  account: null,
  bookings: [],
  schedule: [],
  logs: [],
  schedulePick: null,
  captures: [],
  centre: { name: '', phone: '' },
  scan: null,
  draft: null,
  attachTo: null,
  syncStatus: '',
  listPrefilter: null,
  // Set the moment somebody types into a form on the current screen. A sync
  // that lands while he is typing must not redraw the screen under him.
  formTouched: false,
};

const scanner = new MrzScanner({ base: './' });

// The QR reader is 257 KB of script that only the gangway scan needs. It used
// to load with the page, on every phone, before the sign-in screen; it is
// fetched now at the moment the camera opens.
let qrReader = null;
function ensureQrReader() {
  if (window.jsQR) return Promise.resolve();
  if (!qrReader)
    qrReader = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/jsqr.js';
      s.onload = () => resolve();
      s.onerror = () => {
        qrReader = null;
        reject(new Error('QR reader failed to load'));
      };
      document.head.appendChild(s);
    });
  return qrReader;
}

const isManager = () => !!state.account && state.account.role === 'manager';
const isAssistant = () => !!state.account && state.account.role === 'assistant';
const isSeller = () => !!state.account && state.account.role === 'seller';
// The manager writes tickets from the desk as well — not always, but often
// enough that sending him home from «مسح باسبور» was a hole he would find on his
// first walk-in. He keeps every manager power and gains the seller's flow; his
// tickets carry his own name and land in the reports and the close like anyone's.
const canSell = () => isSeller() || isManager();
const canEdit = (b) => isSeller() && !!b && b.sellerId === state.account.id;
// Two words for a screen that has no entry in the language table: the front
// door and the recovery sheet talk before anything else is loaded.
const t2 = (ar, en) => (getLang() === 'en' ? en : ar);
const showMoney = () => !isAssistant();
const currency = () => state.centre.currency || 'EUR';
const visibleBookings = () =>
  isSeller() ? state.bookings.filter((b) => b.sellerId === state.account.id) : state.bookings;
// A stored instant is read in the phone's own day. `new Date().toISOString()
// .slice(0, 10)` is the UTC day, and in Cairo that is the day before until 2am:
// a ticket written at half past midnight landed on yesterday's list and out of
// today's takings. A plain 'YYYY-MM-DD' (a trip date) is already a local day and
// is returned untouched.
function dayOf(v) {
  const s = String(v == null ? '' : v);
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const roleLabel = (r) => t(r === 'manager' ? 'مدير' : r === 'assistant' ? 'مساعد المدير' : 'بائع');
// How the money was taken, as a code on the record and a word on the screen and
// the paper. The day close prints it against every ticket.
const PAY_METHODS = [['cash', 'كاش'], ['transfer', 'تحويل'], ['card', 'فيزا']];
const payMethodLabel = (v) => (PAY_METHODS.find(([k]) => k === v) || [])[1] || '';
const staffLabel = (r) => t(r === 'assistant' ? 'مساعد المدير' : 'بائع');

// Every passport ticket saved before the leader test was fixed carries its
// holder a second time in its own guest list. This takes that row off once, on
// the phone that has it, and the fix travels to the other phones with the next
// sync. It only ever removes a row whose name AND passport number are the
// booking's own, which is the same person.
async function migrateGuestLeader() {
  const all = await store.list('booking');
  const key = (x) => `${String(x.firstName || '').trim()} ${String(x.lastName || '').trim()}`.toLowerCase().replace(/\s+/g, ' ');
  const pp = (x) => String(x || '').trim().toUpperCase();
  let fixed = 0;
  for (const b of all) {
    const gs = Array.isArray(b.guests) ? b.guests : [];
    const head = gs[0];
    if (!head) continue;
    if (key(head) !== key(b)) continue;
    if (!pp(head.passportNumber) || pp(head.passportNumber) !== pp(b.passportNumber)) continue;
    await patchBk(b.id, { guests: gs.slice(1), pax: Math.max(1, gs.length) });
    fixed++;
  }
  return fixed;
}

async function reload() {
  if (!reload.toppedUp) {
    reload.toppedUp = true;
    await migrateGuestLeader().catch(() => 0);
    await migrateLists().catch(() => 0);
    await migrateCurrency().catch(() => 0);
    await migrateManagerPhone().catch(() => 0);
    await migrateNames().catch(() => 0);
    await migrateDropBoatMaster().catch(() => 0);
  }
  const centreRec = await store.get('centre').catch(() => null);
  if (centreRec) state.centre = { ...state.centre, ...centreRec };
  // Whether the app's own sending address is cleared with the mail service: a
  // fact about the app, kept on the device so the ticket can say it up front.
  state.mailBroken = await meta.get('mailBroken', null).catch(() => null);
  // The centre's own name reaches the phone's home screen here as well as at
  // boot: on a phone that joined by code the name arrives with the sync, not
  // with the first paint.
  applyAppName().catch(() => {});
  state.accounts = (await store.list('account')).sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  state.bookings = (await store.list('booking')).sort((a, b) => (a.tripDate < b.tripDate ? 1 : -1));
  state.captures = (await store.list('capture')).sort((a, b) => (a.at < b.at ? 1 : -1));
  notifSeen = await (async () => {
    const saved = await meta.get(notifSeenKey()).catch(() => null);
    // A phone that has never held this list is not holding unread news: every
    // ticket it ever wrote would arrive as a badge on the first open. The clock
    // starts when the list is first installed on this account, so the badge
    // counts what happened after that and nothing older.
    if (saved == null) {
      const now = Date.now();
      await meta.set(notifSeenKey(), now).catch(() => {});
      return now;
    }
    return Number(saved) || 0;
  })();
  state.lists = await store.list('list');
  state.schedule = (await store.list('schedule')).sort((a, b) => (a.date + a.time < b.date + b.time ? -1 : 1));
  // Newest first: the log is read from the top.
  state.logs = (await store.list('log')).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  // Every collection is its own record, and what a ticket has paid is the sum
  // of them on top of what was taken when it was written. Two phones can each
  // write a collection while offline: both rows survive the sync, so neither
  // payment can overwrite the other the way an absolute total would. The sum is
  // folded into amountPaid here, in memory only, so every screen that already
  // reads amountPaid keeps reading the truth. Nothing writes this folded value
  // back: the stored amountPaid stays what was taken at the desk.
  state.payments = await store.list('payment').catch(() => []);
  // The days that were closed, for the history screen and for the warning when
  // the same seller closes the same day twice.
  state.daycloses = await store.list('dayclose').catch(() => []);
  const paidBy = new Map();
  for (const pay of state.payments) {
    if (!pay || !pay.bookingId) continue;
    paidBy.set(pay.bookingId, Math.round(((paidBy.get(pay.bookingId) || 0) + Number(pay.amount || 0)) * 100) / 100);
  }
  for (const b of state.bookings) {
    const extra = paidBy.get(b.id) || 0;
    if (extra) b.amountPaid = Math.round((Number(b.amountPaid || 0) + extra) * 100) / 100;
  }
  registerBoats(state.lists.filter((l) => l.type === 'boat'));
  registerHotels(state.lists.filter((l) => l.type === 'hotel'));
}

// One order for money everywhere: EUR first, then USD, then the rest. Two
// screens that list the same two currencies in different orders read like two
// different numbers.
const CUR_ORDER = ['EUR', 'USD', 'EGP', 'GBP'];
const curRank = (cur) => {
  const i = CUR_ORDER.indexOf(String(cur || '').toUpperCase());
  return i < 0 ? CUR_ORDER.length : i;
};
const byCur = (a, b) => curRank(a.cur) - curRank(b.cur) || String(a.cur).localeCompare(String(b.cur));
// Money never adds two currencies together: totals come back per currency.
function totalsByCurrency(list, field = 'amountPaid') {
  const map = new Map();
  for (const r of list) {
    // A cancelled booking keeps its row for the record but its money is gone.
    if (r.cancelled) continue;
    const cur = r.currency || currency();
    const row = map.get(cur) || { total: 0, count: 0 };
    row.total += Number(r[field] || 0);
    row.count += 1;
    map.set(cur, row);
  }
  // One order everywhere: a currency sits in the same place in every row and on
  // every card, so the eye can compare two rows without hunting for the symbol.
  return [...map.entries()].map(([cur, v]) => ({ cur, total: v.total, count: v.count })).sort(byCur);
}

// Exchange rates belong to the centre and are written against the euro: 1 EUR
// = N of that currency. A currency with no rate is never guessed at — it is
// left out of the euro total and named on its own line, so a total can never
// quietly pretend to be something it is not.

function rateSet() {
  return state.rates || state.centre.rates || {};
}

function rateOf(cur) {
  if (cur === 'EUR') return 1;
  const r = Number(rateSet()[cur] || 0);
  return r > 0 ? r : 0;
}

// Euro-based rates from a free keyless source, fetched once a day and kept. A
// failed fetch keeps the last good set; with nothing at all, a currency is left
// out of the euro total rather than guessed at.
async function ensureRates() {
  let cache = null;
  try {
    cache = JSON.parse(localStorage.getItem('ratesCache') || 'null');
  } catch (e) {
    cache = null;
  }
  if (cache && cache.EGP && Date.now() - Number(cache.at || 0) < 24 * 60 * 60 * 1000) {
    state.rates = cache;
    return cache;
  }
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/EUR');
    const j = await r.json();
    const egp = Number(j && j.rates && j.rates.EGP);
    const usd = Number(j && j.rates && j.rates.USD);
    if (!egp || !usd) throw new Error('no rates');
    const fresh = { EGP: egp, USD: usd, at: Date.now() };
    localStorage.setItem('ratesCache', JSON.stringify(fresh));
    state.rates = fresh;
    return fresh;
  } catch (e) {
    state.rates = cache || state.centre.rates || null;
    return state.rates;
  }
}

function eurTotal(list, field = 'amountPaid') {
  const per = totalsByCurrency(list, field);
  let eur = 0;
  const missing = [];
  for (const p of per) {
    const r = rateOf(p.cur);
    if (!r) missing.push(p);
    else eur += p.total / r;
  }
  return { eur: Math.round(eur * 100) / 100, per, missing };
}

// "12 حجز، € 980 · 4 حجوزات، ج.م 41,000" — the same bookings, each currency
// counted in its own money, never added together.
function perCurrencyLine(per) {
  return per
    .map((p) => `${countPhrase(p.count, 'booking')}${listSep()}${money(p.total, p.cur)}`)
    .join(' · ');
}

function eurBlock(rows, field = 'amountPaid') {
  const tot = eurTotal(rows, field);
  // Nothing to convert: every booking is already in euro, so a euro total would
  // print the same number the currency card beside it already shows. The block
  // is the *converted* total, and it only earns its place when something was
  // converted. This is why the manager's panel showed one number twice.
  if (tot.per.every((p) => p.cur === 'EUR')) return '';
  const missing = tot.missing.length
    ? `<div class="hint missing-rate">مش محسوب في اليورو: ${tot.missing
        .map((p) => `${money(p.total, p.cur)} (${countPhrase(p.count, 'booking')}) — مفيش سعر تحويل`)
        .join(' · ')}</div>`
    : '';
  const rs = rateSet();
  const when = rs && rs.at ? fmtDate(dayOf(Number(rs.at))) : '';
  // With no rate for any of it there is no euro figure to print: a € 0 card
  // would say the takings were nothing. The line below says what is missing.
  const card =
    tot.missing.length === tot.per.length
      ? ''
      : `<div class="stat-grid">
      <div class="stat rev"><b>${esc(money(tot.eur, 'EUR'))}</b><span>الإجمالي باليورو (محوّل)</span></div>
    </div>`;
  return `${card}
    <div class="hint" id="eur-breakdown">${esc(perCurrencyLine(tot.per) || 'مفيش حجوزات')}</div>
    ${when && card ? `<div class="hint" id="rate-date">${esc(t('سعر التحويل بتاريخ'))} ${esc(when)}</div>` : ''}${missing}`;
}

function moneyTotals(list, field = 'amountPaid') {
  const t = totalsByCurrency(list, field);
  if (!t.length) return money(0, currency());
  return t.map((x) => money(x.total, x.cur)).join(' · ');
}

// Money in a table cell: one currency per line, so three currencies never read
// as one long number and no separator is left stranded at the start of a line.
// The cell is as wide as its widest line (CSS) instead of wrapping a figure.
// The figures inside a revenue card: one span per currency, never added
// together and never converted.
// What came in for these tickets, cancelled ones included. A ticket that was
// refunded still brought its money to the desk first, and one cancelled with the
// money kept left it there — subtracting a refund from a total that never
// included it is how the drawer and the paper came apart by the refund amount.
function cashIn(list, field = 'amountPaid') {
  const map = new Map();
  for (const r of list) {
    const cur = r.currency || currency();
    const row = map.get(cur) || { cur, total: 0, count: 0 };
    row.total = Math.round((row.total + grossPaid(r, field)) * 100) / 100;
    row.count += 1;
    map.set(cur, row);
  }
  return [...map.values()].sort(byCur);
}

// What this ticket actually brought in before anything went back. A refund is
// folded into amountPaid as a negative payment at load, so a refunded ticket
// reads 0 there — the money that came in is that plus the refund itself.
function grossPaid(r, field = 'amountPaid') {
  const base = Number(r[field] || 0);
  if (field !== 'amountPaid') return base;
  const c = r.cancelled;
  if (c && c.money === 'refunded') return base + Number(c.moneyAmount || 0);
  return base;
}

function revFigsOf(totals) {
  const rows = totals.length ? totals : [{ cur: currency(), total: 0 }];
  return rows.map((r) => `<span class="rev-fig">${esc(money(r.total, r.cur))}</span>`).join('');
}

function revFigs(list, field = 'amountPaid') {
  const rows = totalsByCurrency(list, field);
  return (rows.length ? rows : [{ cur: currency(), total: 0 }])
    .map((r) => `<span class="rev-fig">${esc(money(r.total, r.cur))}</span>`)
    .join('');
}

function moneyCell(list, field = 'amountPaid') {
  const t = totalsByCurrency(list, field);
  const lines = t.length ? t : [{ cur: currency(), total: 0 }];
  return lines.map((x) => `<span class="money-line">${esc(money(x.total, x.cur))}</span>`).join('');
}

// --- trip setup: the header data the paper forms need ------------------

const tripSetupId = (date, boatName, tripName) => `trip:${date}:${boatName}:${tripName}`;

// --- the schedule -----------------------------------------------------------
// One entry is a boat out on a trip on a day. The seller opens the boat list,
// picks the day and sees what is going out; a private entry takes the whole
// boat, so it is only allowed when that boat has nobody else that day.
const scheduleId = (date, boatName, tripName, time) => `schedule:${date}:${boatName}:${tripName}:${time || ''}`;

const scheduleOn = (date) => (state.schedule || []).filter((s) => s.date === date);

// Anyone booked on that boat that day, not counting one booking.
const boatBookingsOn = (date, boatName, exceptId = null) =>
  state.bookings.filter((b) => b.tripDate === date && b.boatName === boatName && b.id !== exceptId);

function scheduleConflict({ date, boatName, tripName, time, isPrivate }, exceptId = null) {
  const sameBoat = scheduleOn(date).filter((s) => s.boatName === boatName && s.id !== exceptId);
  const clash = sameBoat.find((s) => (s.time || '') === (time || ''));
  if (clash) return 'نفس المركب عنده رحلة تانية في نفس الوقت — غيّر الوقت أو المركب.';
  if (isPrivate && sameBoat.length) return 'مفيش برايفت على المركب ده — عليه رحلة تانية في نفس اليوم، والبرايفت بياخد المركب كله لوحده.';
  const booked = boatBookingsOn(date, boatName);
  if (isPrivate && booked.length) return `المركب عليه ${booked.length} حجز في اليوم ده — البرايفت مش ممكن غير على مركب فاضي.`;
  return '';
}

async function tripSetupFor(date, boatName, tripName) {
  if (!date || !boatName || !tripName) return {};
  try {
    return (await store.get(tripSetupId(date, boatName, tripName))) || {};
  } catch (e) {
    return {};
  }
}

async function saveTripSetup(date, boatName, tripName, data) {
  const id = tripSetupId(date, boatName, tripName);
  // The reservation sheet no longer types a trip price. This is a whole-record
  // write, so a price already stored on the setup is carried forward instead of
  // being wiped by the field that went away.
  const prev = await store.get(id).catch(() => null);
  const keep = prev && prev.price != null ? { price: prev.price } : {};
  await store.put(
    'trip',
    { ...data, ...keep, date, boatName, tripName, updatedAt: new Date().toISOString() },
    id,
  );
  syncNow();
}

// --- manager-managed lists: hotels, boats, trips -----------------------
// A seller picks from these; only the manager adds to them. Deactivating an
// item hides it from the pickers and never touches the tickets that use it.

// A new centre starts with these two trips so the first booking is possible.
const EXAMPLE_TRIPS = [
  { name: 'Giftun - 1 Dive', sites: ['Orange Bay', 'Giftun', ''] },
  { name: 'Orange Bay - Snorkel', sites: ['Orange Bay', '', ''] },
  { name: 'Private', sites: ['', '', ''] },
  { name: 'Glass Boat', sites: ['', '', ''] },
  { name: 'Orange Bay', sites: ['Orange Bay', '', ''] },
  { name: 'Speed Boat', sites: ['', '', ''] },
];

// The centre he already has carries the Arabic names. This is the one-time
// rename, keyed on an exact match of the name as it stands: a boat or a trip he
// typed himself matches nothing here and is left exactly as it is.
const NAME_EN = {
  boat: {
    'بلاك اي': 'Black Eye',
    'بلو دايموند': 'Blue Diamond',
    'مستر او': 'Mr. O',
    'مكادي اكسبلور': 'Makadi Explorer',
  },
  trip: {
    'Giftun - غوص ١ غطسة': 'Giftun - 1 Dive',
    'Orange Bay - سنوركل': 'Orange Bay - Snorkel',
    'أورنج باي / Orange Bay': 'Orange Bay',
    'برايفت / Private': 'Private',
    'جلاس بوت / Glass Boat': 'Glass Boat',
    'سبيد بوت / Speed Boat': 'Speed Boat',
  },
};

// The captain's name is no longer part of a trip. It is taken off the setups
// already stored as well, so nothing anywhere can print a stale one.
async function migrateDropBoatMaster() {
  if ((await meta.get('migrateBoatMasterGone').catch(() => null)) === '1') return 0;
  let n = 0;
  for (const t of await store.list('trip')) {
    if (!('boatMaster' in t)) continue;
    const next = { ...t };
    delete next.boatMaster;
    await store.put('trip', next, t.id);
    n += 1;
  }
  await meta.set('migrateBoatMasterGone', '1');
  return n;
}

async function migrateNames() {
  if ((await meta.get('namesEn')) === 'v35') return 0;
  const lists = await store.list('list').catch(() => []);
  let n = 0;
  const taken = new Set(lists.map((l) => `${l.type}:${l.name}`));
  for (const it of lists) {
    const map = NAME_EN[it.type];
    if (!map || !map[it.name]) continue;
    // Never rename onto a name that list already holds: that would leave two
    // boats or two trips with one name.
    if (taken.has(`${it.type}:${map[it.name]}`)) continue;
    await store.patch('list', it.id, { name: map[it.name], nameEn: '' });
    n++;
  }
  // A booking and a schedule entry carry the name they were taken under; they
  // move with the list, or the old name points at nothing.
  const bookings = await store.list('booking').catch(() => []);
  for (const b of bookings) {
    const boat = NAME_EN.boat[b.boatName];
    const trip = NAME_EN.trip[b.tripName];
    if (!boat && !trip) continue;
    await patchBk(b.id, { boatName: boat || b.boatName, tripName: trip || b.tripName });
    n++;
  }
  const schedule = await store.list('schedule').catch(() => []);
  for (const e of schedule) {
    const boat = NAME_EN.boat[e.boatName];
    const trip = NAME_EN.trip[e.tripName];
    if (!boat && !trip) continue;
    await store.patch('schedule', e.id, { boatName: boat || e.boatName, tripName: trip || e.tripName });
    n++;
  }
  await meta.set('namesEn', 'v35');
  return n;
}

const LIST_NOUN = { hotel: 'فندق', boat: 'مركب', trip: 'رحلة' };

const LIST_TYPES = [
  ['hotel', 'الفنادق'],
  ['boat', 'المراكب'],
  ['trip', 'الرحلات'],
];

const listId = (type, name) =>
  `list:${type}:${String(name).trim().toLowerCase().replace(/\s+/g, '-')}`;

function itemsOf(type) {
  return state.lists
    .filter((l) => l.type === type && l.active !== false)
    .sort((a, b) => {
      // Boats keep the order he listed them in; everything else sorts by name.
      if (a.order != null || b.order != null) return (a.order ?? 99) - (b.order ?? 99);
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
}

function allItemsOf(type) {
  return state.lists.filter((l) => l.type === type).sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

function listSelect(name, label, type, opts = {}) {
  const items = itemsOf(type);
  if (!items.length) {
    return textField(name, label, '', {
      span2: opts.span2,
      placeholder: 'المدير لسه مضيفش القايمة',
      hint: 'القايمة دي المدير اللي بيضيفها من شاشة القوائم.',
    });
  }
  return `<label class="${opts.span2 ? 'span2' : ''}">${esc(label)}
    <select name="${name}">
      <option value="">— اختار —</option>
      ${items.map((i) => `<option value="${esc(i.name)}">${esc(i.nameEn ? `${i.name} — ${i.nameEn}` : i.name)}</option>`).join('')}
    </select>
  </label>`;
}

// The lists a centre starts with: the 21 Makadi hotels, the six trips he
// named, the nine boats. A centre made before a seed existed has none of them,
// and nothing here fills a list after the fact — so fill each list once, and
// only when it is completely empty. The flag on the centre is the guard, not
// the count: delete every boat tomorrow and the list stays empty.
const LISTS_SEEDED = 'v33';

async function seedHotels() {
  for (const h of MAKADI_HOTELS) {
    // The name is the Latin one. The Arabic he uses at the desk travels as an
    // alias, so the list stays Latin like the ticket and the manifest, and
    // typing «تيا» still finds Tia Heights.
    const name = h.nameEn || h.name;
    const id = listId('hotel', name);
    await store.put(
      'list',
      { id, type: 'hotel', name, nameEn: '', aliases: [h.name, ...(h.aliases || [])].filter(Boolean), active: true, seeded: true, createdAt: new Date().toISOString() },
      id,
    );
  }
  return MAKADI_HOTELS.length;
}

async function seedTrips() {
  for (const t of EXAMPLE_TRIPS) {
    const id = listId('trip', t.name);
    await store.put(
      'list',
      { id, type: 'trip', name: t.name, price: null, currency: '', slots: ['AM', 'PM'], sites: t.sites, active: true, seeded: true, createdAt: new Date().toISOString() },
      id,
    );
  }
  return EXAMPLE_TRIPS.length;
}

// A boat has one name, whatever language he types it in.
async function seedBoats() {
  for (const [i, b] of BOATS.entries()) {
    const id = listId('boat', b.name);
    await store.put('list', { id, type: 'boat', name: b.name, order: i, active: true, seeded: true, createdAt: new Date().toISOString() }, id);
  }
  return BOATS.length;
}

// Hotels that were seeded (or typed) with an Arabic name, folded onto their
// Latin name. The seed wrote the Arabic name as the record's own name and the
// picker drew the name, so the desk saw Arabic where the guest and the ticket
// need Latin. Nothing here deletes a hotel a booking points at.
//
// It runs on every boot and after every sync rather than once behind a flag:
// rows arrive from the other phone after the first paint, and a one-time pass
// would leave the Arabic ones that came in later. On a device that is already
// Latin it reads and writes nothing.
const isArabicText = (v) => /[\u0600-\u06FF]/.test(String(v || ''));
// Two Arabic spellings of one hotel look identical on screen and differ in one
// code point (ى against ي, ة against ه), so names are compared the way the
// search compares them.
const normName = (v) => normSearch(String(v || ''));

let latinising = null;
function latiniseHotels() {
  if (latinising) return latinising;
  latinising = latiniseHotelsNow()
    .catch(() => null)
    .finally(() => {
      latinising = null;
    });
  return latinising;
}

async function latiniseHotelsNow() {
  // Read the store, not the screen's copy: a reload that lands mid-pass would
  // otherwise hand the next pass the old Arabic rows and rename them again.
  const lists = await store.list('list').catch(() => []);
  const bookings = await store.list('booking').catch(() => []);
  const live = lists.filter((l) => l.type === 'hotel' && !l.deleted);
  const arRecords = live.filter((l) => isArabicText(l.name));
  const arBookings = bookings.filter((b) => isArabicText(b.hotel));
  if (!arRecords.length && !arBookings.length) return null;

  const latinOf = new Map();
  for (const h of MAKADI_HOTELS) if (h.nameEn) latinOf.set(normName(h.name), h.nameEn);
  for (const l of live) {
    if (!isArabicText(l.name)) continue;
    const lat = (l.nameEn && !isArabicText(l.nameEn) && l.nameEn) || (l.aliases || []).find((a) => a && !isArabicText(a)) || '';
    if (lat) latinOf.set(normName(l.name), lat);
  }
  const byLatin = new Map();
  for (const l of live) if (!isArabicText(l.name)) byLatin.set(normName(l.name), l);

  const out = { renamed: [], merged: [], removed: [], kept: [], bookingsMoved: 0 };
  const moveBookings = async (from, to) => {
    const hits = bookings.filter((b) => normName(b.hotel) === normName(from) && b.hotel !== to);
    for (const b of hits) {
      await patchBk(b.id, { hotel: to }).catch(() => null);
      b.hotel = to;
    }
    out.bookingsMoved += hits.length;
    return hits.length;
  };

  for (const rec of arRecords) {
    const arabic = rec.name;
    const latin = latinOf.get(normName(arabic)) || '';
    const used = bookings.filter((b) => normName(b.hotel) === normName(arabic)).length;
    if (!latin) {
      // No Latin name anywhere: a booking keeps it alive, an unused one goes.
      if (used) {
        out.kept.push({ name: arabic, bookings: used });
        continue;
      }
      await store.remove(rec.id).catch(() => null);
      out.removed.push({ name: arabic, bookings: 0 });
      continue;
    }
    const twin = byLatin.get(normName(latin));
    if (twin && twin.id !== rec.id) {
      // A Latin record already sits beside it: keep that one and fold this in.
      const moved = await moveBookings(arabic, twin.name);
      const aliases = [...new Set([...(twin.aliases || []), arabic, ...(rec.aliases || [])].filter(Boolean))];
      await store.patch('list', twin.id, { aliases }).catch(() => null);
      await store.remove(rec.id).catch(() => null);
      out.merged.push({ from: arabic, into: twin.name, bookings: moved });
      continue;
    }
    const aliases = [...new Set([arabic, ...(rec.aliases || [])].filter(Boolean))];
    const moved = await moveBookings(arabic, latin);
    await store.patch('list', rec.id, { name: latin, nameEn: '', aliases }).catch(() => null);
    rec.name = latin;
    byLatin.set(normName(latin), rec);
    out.renamed.push({ from: arabic, to: latin, bookings: moved });
  }

  // A booking can carry a hotel that was never in the list (typed before the
  // list existed, or the record deleted since). The Latin name is known from
  // the seed, so the ticket and the manifest read Latin too.
  for (const b of bookings) {
    if (!isArabicText(b.hotel)) continue;
    const latin = latinOf.get(normName(b.hotel));
    if (!latin) continue;
    await patchBk(b.id, { hotel: latin }).catch(() => null);
    out.bookingsMoved += 1;
  }

  const total = out.renamed.length + out.merged.length + out.removed.length;
  if (total || out.bookingsMoved) {
    await reload().catch(() => null);
    await logEvent(
      `أسماء الفنادق بقت لاتيني: ${out.renamed.length} اتغير اسمه، ${out.merged.length} اتدمج، ${out.removed.length} اتشال، ${out.bookingsMoved} حجز اتحدّث`,
      { kind: 'hotels-latin', ...out },
    ).catch(() => null);
  }
  return out;
}

// The centre's logo comes from the centre and nowhere else. Earlier builds
// wrote the app's own mark onto every centre record; that mark belongs to a
// different company, so a centre still carrying it is cleared once. The screens
// and the papers then show an empty frame until the manager uploads his own.
const SHIPPED_LOGO_RE = /^\.?\/?assets\/logo-[a-z-]+\.png$/;

async function ensureCentreLogo() {
  const own = String((state.centre && state.centre.logo) || '').trim();
  if (!own || !SHIPPED_LOGO_RE.test(own)) return 0;
  state.centre = { ...state.centre, logo: '' };
  await meta.set('centre', state.centre).catch(() => {});
  await store.put('centre', state.centre, 'centre').catch(() => null);
  return 1;
}

async function markListsSeeded() {
  if (state.centre.listsSeeded === LISTS_SEEDED) return;
  state.centre = { ...state.centre, listsSeeded: LISTS_SEEDED };
  // Both places: the centre record travels with the sync, the meta key stays on
  // this phone even if the centre record comes back from the server without it.
  await meta.set('listsSeeded', LISTS_SEEDED).catch(() => {});
  await meta.set('centre', state.centre).catch(() => {});
  await store.put('centre', state.centre, 'centre').catch(() => {});
}

// Every booking carries its own currency now. A row written before that has
// none, and euro is what those rows were counted in, so that is what they
// become. Idempotent: a row that already names its currency is left alone.
async function migrateCurrency() {
  const rows = await store.list('booking').catch(() => []);
  let fixed = 0;
  for (const b of rows) {
    if (!b.currency) {
      await patchBk(b.id, { currency: 'EUR' });
      fixed++;
    }
  }
  return fixed;
}

// The manager's own WhatsApp number is not part of the app any more: a ticket
// goes to the guest, from the WhatsApp already on this phone. A centre saved
// before that still carries the key, so it is dropped once, quietly, instead of
// sitting in the saved settings doing nothing.
async function migrateManagerPhone() {
  const centreRec = await store.get('centre').catch(() => null);
  if (!centreRec || !('managerPhone' in centreRec)) return 0;
  const { managerPhone, ...rest } = centreRec;
  await store.put('centre', rest, 'centre');
  await meta.set('centre', rest);
  delete state.centre.managerPhone;
  return 1;
}

async function migrateLists() {
  if (!state.centre.name) return 0;
  const done = state.centre.listsSeeded === LISTS_SEEDED || (await meta.get('listsSeeded')) === LISTS_SEEDED;
  if (done) return 0;
  const existing = await store.list('list').catch(() => []);
  const empty = (type) => !existing.some((l) => l.type === type);
  let added = 0;
  if (empty('hotel')) added += await seedHotels();
  if (empty('trip')) added += await seedTrips();
  if (empty('boat')) added += await seedBoats();
  await markListsSeeded();
  return added;
}

async function seedLists() {
  const existing = await store.list('list').catch(() => []);
  if (existing.length) return;
  await seedHotels();
  await seedTrips();
  await seedBoats();
  await markListsSeeded();
}

// A printed form is recorded as printed, by whom and for which trip. The
// signature and the medical ticks stay on paper, as they must.
async function logFormPrint(form, { date, boatName, tripName, count }) {
  try {
    await store.put('formprint', {
      id: uid(),
      at: new Date().toISOString(),
      form,
      date,
      boatName: boatName || '',
      tripName: tripName || '',
      guests: count || 0,
      byId: state.account.id,
      byName: state.account.name,
      byRole: state.account.role,
    });
  } catch (e) {}
}

// --- boot --------------------------------------------------------------

// Anything that goes wrong on this phone is written down here, not only to a
// console nobody on a beach can open: the last few are shown in settings, so a
// seller can read out what happened when a booking would not save.
const ERRORS_KEY = 'errors';
async function logError(where, err, extra = {}) {
  const rec = {
    at: new Date().toISOString(),
    where: String(where || ''),
    message: String((err && err.message) || err || 'unknown'),
    stack: String((err && err.stack) || '').slice(0, 600),
    hash: String(location.hash || ''),
    who: state.account ? state.account.name + ' (' + state.account.role + ')' : '',
    ...extra,
  };
  console.error('[divebook]', where, err);
  try {
    const prev = (await local.get(ERRORS_KEY)) || [];
    await local.put(ERRORS_KEY, [rec, ...prev].slice(0, 20));
  } catch (e) {
    /* the store itself is broken; the console line is all that is left */
  }
  return rec;
}
async function recentErrors() {
  try {
    return (await local.get(ERRORS_KEY)) || [];
  } catch (e) {
    return [];
  }
}

export async function boot() {
  await openDb();
  await requestPersistent();
  // Arabic unless he chose English on this device. The phone's own language is
  // never consulted: a phone set to English, German or anything else opens the
  // app in Arabic the first time.
  setLang((await meta.get('lang')) || 'ar', { apply: false });
  watchLang();
  // The strip belongs to every screen, including the login and setup ones.
  startStrip();
  // Two things that used to disappear into a console: an error thrown while
  // somebody is working, and a promise nobody caught.
  window.addEventListener('error', (e) => {
    logError('window', e.error || e.message);
  });
  window.addEventListener('unhandledrejection', (e) => {
    logError('promise', e.reason);
  });
  // Does the screen in front of him have something typed into it right now?
  const touched = (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('form') || t.closest('.card.form')) state.formTouched = true;
  };
  // Whatever is typed, pasted or autofilled into a PIN field is cut to four
  // digits: the fifth key does nothing, and a pasted number is shortened.
  document.addEventListener(
    'input',
    (e) => {
      const el = e.target;
      if (!el || !el.matches || !el.matches('input[data-pin-field]')) return;
      const digits = String(el.value || '').replace(/\D+/g, '').slice(0, 4);
      if (el.value !== digits) el.value = digits;
    },
    true,
  );
  document.addEventListener('input', touched, true);
  document.addEventListener('change', touched, true);
  const centreKey = await meta.get('centreKey');
  if (!centreKey) {
    // A link that opens a centre lands here first: the invite screen says whose
    // centre it is and refuses a link that was already used or has expired.
    if ((location.hash || '').startsWith('#/invite/')) route(location.hash);
    else renderJoin();
    return;
  }
  await setCentreKey(centreKey);
  state.centre = (await meta.get('centre')) || state.centre;
  state.lastCurrency = (await meta.get('lastCurrency')) || 'EUR';
  state.syncEverOk = !!(await meta.get('syncOkOnce'));
  // A phone that has never finished a sync is not broken: it is still fetching
  // the centre. Home says so until the first pull lands, so a seller opening
  // the app right after joining never reads a short day as a lost day.
  state.blockedByServer = !!(await meta.get('blockedByServer'));
  state.licence = await licenceState();
  refreshLicence().then((st) => {
    const before = state.licence && state.licence.mode;
    state.licence = st;
    if (st.mode !== before && state.account) route(location.hash || '#/home');
  });
  // Who this centre is, so the owner's admin list shows its name and logo
  // rather than a hex id. Off unless the licence address is set, and silent
  // when offline: the phone keeps its own copy and sends it next boot.
  // A centre set up while the network was down still holds its invite token:
  // claim it once there is a connection, so the licence lands without anyone
  // having to send the link again.
  const pendingInvite = await meta.get('inviteToken');
  if (pendingInvite) {
    claimInvite(pendingInvite, state.centre || {}).then((r) => {
      if (r && r.ok) {
        meta.set('inviteToken', '');
        meta.set('invite', null);
        route(location.hash || '#/home');
      }
    }).catch(() => null);
  }
  reportCentreInfo(state.centre || {}).catch(() => {});
  state.lastSyncAt = (await meta.get('lastSyncAt')) || '';
  state.awaitingFirstPull = !state.lastSyncAt;
  // How long the phone has been waiting for its first pull. Without a clock on
  // it, the «fetching the centre's data» line sat on a phone whose first sync
  // never worked — a spinner that would never finish, and no way to tell it
  // from one that was still going.
  state.firstPullSince = state.awaitingFirstPull ? Date.now() : 0;
  if (state.awaitingFirstPull)
    setTimeout(() => {
      if (state.awaitingFirstPull && (location.hash || '#/home').split('?')[0] === '#/home') route('#/home');
    }, FIRST_PULL_PATIENCE_MS + 800);
  applyAppName().catch(() => {});
  await ensureRates().catch(() => null);
  await reload();
  await latiniseHotels().catch(() => null);
  await ensureCentreLogo().catch(() => 0);
  // The daily copy of everything, taken on its own the first time the app opens
  // that day. Never awaited: the app opens at full speed and the copy lands
  // behind it.
  autoBackup().catch(() => {});
  // A handle for support and for the tests: what this phone holds right now.
  window.__divebook = state;
  // The same handle for the add path: it refuses by itself when this account is
  // not the one allowed to add that kind of list.
  window.__divebookAdd = ensureListItem;
  if (state.accounts.length === 0) {
    renderJoin();
    return;
  }
  startAutoSync(onSyncStatus);
  // Signing in is not a per-visit chore: the session saved on this device is
  // picked up here, and only an explicit sign-out clears it.
  const savedSession = await meta.get('session', null);
  if (savedSession && savedSession.accountId && savedSession.accountKey) {
    const acc = state.accounts.find((a) => a.id === savedSession.accountId && a.active !== false);
    if (acc) {
      state.account = acc;
      setSession({ accountId: acc.id, accountKey: savedSession.accountKey });
      ensureSerialBlocks();
      checkForNewBuild();
    }
  }
  const start = location.hash && location.hash !== '#/login' ? location.hash : state.account ? '#/home' : '#/login';
  route(start);
  installLock();
}

// Is somebody in the middle of something on this screen? A sync that redraws
// the page takes his half-typed booking, or the search box he is filling, with
// it. The rows are still loaded into memory; the screen redraws on the next
// tick after he is done, or the moment he moves to another screen.
function screenBusy() {
  // A sheet is modal: it is asking him something. A redraw wipes every sheet on
  // its way in, so a tick that landed while he was choosing where the money went
  // closed the sheet under his finger and the cancellation was dropped without a
  // word — «اتحولت لتكت تاني» opened its serial field and the field was gone
  // before he could type. Nothing redraws while a sheet is open; the next tick
  // after he answers redraws the screen.
  if (document.querySelector('.sheet-back')) return true;
  if (state.formTouched) return true;
  // A cancellation writes two records that only make sense together: the
  // ticket's cancelled block, and the negative payment row when the money went
  // back. A sync tick landing between them would draw the day's cash from half
  // the story. Nothing redraws until both are in.
  if (state.moneyWrite) return true;
  const a = document.activeElement;
  if (a && a.closest && a.closest('#app') && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) return true;
  return false;
}

// What every finished sync does: the status line, the verifier retry, and a
// refresh of the current screen when rows arrived.
// A phone that has not taken the newest build looks stale to the person holding
// the other one, and two phones disagreeing about a room number is how an
// argument starts. This says it once, quietly, and never stands between the
// seller and the ticket: it is a line at the bottom of the screen, not a gate.
let buildChecked = false;
async function checkForNewBuild() {
  if (buildChecked) return;
  buildChecked = true;
  try {
    const res = await fetch(`./sw.js?probe=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const text = await res.text();
    const m = text.match(/const VERSION = '([^']+)'/);
    const served = m && m[1];
    if (!served || served === BUILD) return; // this phone is current
    if ((await meta.get('updateNoticeFor')) === served) return; // said once per build
    await meta.set('updateNoticeFor', served).catch(() => {});
    toast(t('فيه تحديث للتطبيق — اقفل وافتحه'), 'warn');
  } catch (e) {
    /* no network, no notice: a seller offline is not behind, just offline */
  }
}

function onSyncStatus(r) {
  {
    state.syncStatus = r.error ? 'تعذر المزامنة' : r.offline ? 'بدون نت' : 'متزامن';
    // A sync that came back clean means the server is reachable: any ticket
    // written with a provisional number takes a real one now.
    if (!r.error && !r.offline) renumberProvisional();
    let wasWaiting = false;
    // 403 is the server saying this account may not write: the manager stopped
    // it. That is the lock, and it is remembered so a restart cannot walk past
    // it into a phone the centre has switched off.
    if (r.error === 403 && !state.blockedByServer) {
      state.blockedByServer = true;
      meta.set('blockedByServer', true).catch(() => {});
      if (state.account) return renderStopped();
    }
    // A clean sync after a cancellation is the moment the phone and the server
    // agree again: the figures it was holding back can be drawn.
    // A sync that still pulled rows means the picture is not whole yet: the
    // refund is here and the rest of the day is still arriving. The figures come
    // back only when a sync comes back with nothing new and nothing waiting.
    if (state.moneyPending && !r.error && !r.offline && !r.skipped && !r.pulled && !r.queued) {
      state.moneyPending = false;
      clearTimeout(state.moneyPendingTimer);
      if ((location.hash || '').startsWith('#/close')) renderClose();
    }
    if (!r.error && !r.offline && !r.skipped) {
      if (!state.syncEverOk) meta.set('syncOkOnce', '1').catch(() => {});
      state.syncEverOk = true;
      if (state.blockedByServer) {
        state.blockedByServer = false;
        meta.set('blockedByServer', null).catch(() => {});
      }
      wasWaiting = state.awaitingFirstPull;
      state.awaitingFirstPull = false;
      state.lastSyncAt = new Date().toISOString();
      // The accounts are on the server once a sync has gone through, so this is
      // the first moment the centre can answer for numbers. It is a no-op after
      // the day's blocks are here.
      ensureSerialBlocks();
    }
    // A phone that just joined paints an empty home before the first pull
    // arrives. When rows land, the screen in front of him is drawn again.
    if (!r.error && !r.offline && ((r.pulled || 0) > 0 || (r.pushed || 0) > 0 || wasWaiting) && !screenBusy()) {
      const here = location.hash || '#/home';
      // The day sheet is not redrawn by a sync: it holds a form he is filling
      // in, and it repaints itself when he changes the date or the boat.
      if (['#/home', '#/list', '#/manager'].includes(here.split('?')[0])) route(here);
    }
    // The row speaks in its own words: a status word here would overwrite the
    // sentence the row was drawn with and make a failure sound like an alarm.
    const el = $('#sync-chip');
    if (el) el.dataset.state = state.syncStatus;
    paintSync();
    paintHealth();
    // A 401/403 is exactly the state this repairs: the server has account rows
    // it cannot authenticate, so the manager's device pushes the verifiers.
    const stuck = r.error === 401 || r.error === 403;
    if ((!r.error && !r.offline) || stuck) flushVerifiers().catch(() => {});
    // Rows arrived from another phone: the lists a seller picks from, and the
    // centre's own name, have to be in memory before the next screen draws.
    if (r && !r.error && !r.offline && !r.skipped) {
      reload()
        .then(() => latiniseHotels())
        .then(() => {
          // Never redraw over a screen somebody is filling in. A tick every
          // fifteen seconds used to wipe a half-typed booking and the error
          // under it, so the seller saw his work vanish and nothing saved.
          // The same goes for the camera: a scan screen that is redrawn loses
          // the <video> element the stream is painted into, and the guest at
          // the gangway sees the camera close on its own.
          if (accountStopped()) return renderStopped();
          const onScan = (location.hash || '').split('?')[0] === '#/scan';
          if (screenBusy() || state.cameraLive || onScan) {
            state.syncPending = true;
            return;
          }
          route(location.hash || '#/home');
        })
        .catch((e) => logError('reload after sync', e));
    }
  }
}

// A filter belongs to the visit, not to the app: it survives the redraw a sync
// tick causes, and it is gone when he leaves the screen and comes back.
let listRouteWas = false;
function resetListFilter() {
  listFilter.date = '';
  listFilter.allDates = false;
  listFilter.owed = false;
  listFilter.trip = '';
  listFilter.boat = '';
}

function route(hash) {
  const here = String(hash || '').split('?')[0];
  const onList = here === '#/list';
  if (listRouteWas && !onList) resetListFilter();
  listRouteWas = onList;
  const [rawPath, ...rest] = hash.replace(/^#\/?/, '').split('/');
  const [path, query] = rawPath.split('?');
  const arg = rest.length ? rest.join('/') : '';
  const open = ['', 'login', 'setup', 'join', 'invite'];
  if (!open.includes(path) && !state.account) {
    location.hash = '#/login';
    return;
  }
  // A stopped account shows one screen and nothing else: no bookings, no
  // accounts, no selling into a phone the centre has switched off.
  if (state.account && accountStopped()) return renderStopped();
  // A licence that is switched off stops the pen, not the records.
  if (state.licence && state.licence.mode === 'readonly' && ['new', 'review', 'edit'].includes(path)) {
    toast('الاشتراك موقوف — مش هينفع تسجل جديد', 'err');
    location.hash = '#/home';
    return;
  }
  const routes = {
    '': renderLogin,
    login: renderLogin,
    home: renderHome,
    new: renderNew,
    review: renderReview,
    trip: renderTrip,
    booking: (id) => renderBooking(id),
    edit: (id) => renderEditBooking(id),
    list: renderList,
    sheets: renderSheets,
    reception: renderReception,
    close: renderClose,
    mysales: renderMySales,
    manager: renderManager,
    today: renderToday,
    report: renderReport,
    sellerreport: renderSellerReport,
    log: renderLog,
    rank: renderRank,
    owed: renderOwed,
    search: renderSearch,
    closes: renderCloses,
    sellers: renderSellers,
    lists: renderLists,
    noshow: renderNoShow,
    schedule: renderSchedule,
    notify: renderNotify,
    scan: renderScan,
    excel: renderExcel,
    notifications: renderNotifications,
    papers: renderPapers,
    settings: renderSettings,
    centreinfo: renderCentreInfo,
    backup: renderBackup,
    setup: renderSetup,
    join: renderJoin,
    invite: renderInvite,
  };
  const fn = routes[path] || renderLogin;
  fn(arg, query || '');
}

window.addEventListener('hashchange', () => route(location.hash));

const goHome = () => (location.hash = '#/home');

// --- a stopped account ---------------------------------------------------
//
// When the centre switches an account off, the server refuses that phone's
// writes (403) and the manager's own copy of the account arrives with
// active:false. Either one is enough: the phone locks, and it keeps every row
// it holds — nothing is deleted, so switching the account back on restores the
// work that was waiting here.
const accountStopped = () => !!(state.account && (state.account.active === false || state.blockedByServer));

function renderStopped() {
  bare(`<div class="stopped">
    <h1 class="stopped-title">الحساب موقوف</h1>
    <p class="stopped-body">حساب <b>${esc(state.account ? state.account.name : '')}</b> موقوف من المدير. مش هينفع تبيع ولا تتزامن لحد ما يرجّعه.</p>
    <p class="hint">شغلك اللي على التليفون ده متسجل ومش متمسوح. أول ما المدير يرجّع الحساب، هيرجع لوحده.</p>
    <button class="primary" id="stopped-retry">جرّب تاني</button>
    <button class="ghost" id="stopped-out">تسجيل الخروج</button>
  </div>`);
  const again = $('#stopped-retry');
  if (again)
    again.onclick = async () => {
      const r = await syncNow({ force: true }).catch(() => null);
      await reload().catch(() => {});
      if (r && !r.error) {
        state.blockedByServer = false;
        await meta.set('blockedByServer', null).catch(() => {});
      }
      if (accountStopped()) return toast('لسه موقوف — كلّم المدير', 'err');
      location.hash = '#/home';
      route('#/home');
    };
  const out = $('#stopped-out');
  if (out)
    out.onclick = async () => {
      await setSession(null);
      state.account = null;
      location.hash = '#/login';
      route('#/login');
    };
}

function wipeSheets() {
  document.querySelectorAll('.sheet-back').forEach((e) => e.remove());
}

// A raw page, no chrome (used by the boot error and the centred screens).
function app(html) {
  wipeSheets();
  document.body.classList.add('no-nav');
  $('#app').innerHTML = html;
  bindDates($('#app'));
  window.scrollTo(0, 0);
}

// A centred screen without the bar or the nav: setup, join, login, recovery.
// It still says which screen it is at the foot, like every other one.
function bare(html, { label = true } = {}) {
  // A welcome is not a screen of the app: no screen name under it, because
  // «تسجيل الدخول» under a first-run page points at something that is not there.
  const name = label ? screenName() : '';
  app(`<div class="screen center">${licenceBanner(state.licence)}${html}${
    name ? `<div class="screen-name">${esc(t(name))}</div>` : ''
  }</div>`);
}

// A normal screen: top bar, content, bottom nav.
const SCREEN_NAMES = {
  '': 'تسجيل الدخول', login: 'تسجيل الدخول', setup: 'إعداد السنتر', join: 'دخول بكود',
  home: 'الرئيسية', new: 'تكت جديد', review: 'مراجعة الباسبور', trip: 'بيانات الرحلة',
  booking: 'التكت', edit: 'تعديل تكت', list: 'البوت لست', sheets: 'أوراق الرسابشن',
  reception: 'ورقة الرسابشن', close: 'تقفيل اليوم', mysales: 'مبيعاتي', manager: 'لوحة المدير',
  today: 'تكتات النهاردة', report: 'تقرير المبيعات', sellerreport: 'تقرير بائع', log: 'سجل الحركة',
  rank: 'ترتيب البائعين', owed: 'الباقي', search: 'دوّر على تكت', closes: 'سجل تقفيل الأيام',
  sellers: 'الحسابات', lists: 'القوائم', noshow: 'اللي مجاش', schedule: 'رحلات النهاردة',
  notify: 'إشعار CDWS', scan: 'مسح QR', excel: 'تصدير Excel', settings: 'الإعدادات',
  centreinfo: 'بيانات السنتر', backup: 'نسخة احتياطية', notifications: 'الإشعارات',
};

// The name of the screen he is standing on, from the address in the bar. It is
// the last line of every screen, so no page can be opened without saying what
// it is.
function screenName() {
  const path = String(location.hash || '').replace(/^#\/?/, '').split(/[/?]/)[0];
  return SCREEN_NAMES[path] || '';
}

function page(inner, { nav = true, active = '', back = null, action = null } = {}) {
  wipeSheets();
  // A fresh screen starts untouched; whatever was half-typed on the old one is
  // gone with it, which is why a sync never redraws over a form in use.
  state.formTouched = false;
  document.body.classList.toggle('no-nav', !nav);
  // Redrawing the screen he is already on keeps his place. A sync redraws the
  // current screen when rows land, every fifteen seconds, and jumping to the
  // top mid-scroll made the list look like it scrolled itself.
  const here = location.hash || '#/home';
  const keepY = here === page.hash ? window.scrollY : 0;
  page.hash = here;
  // The subscription strip is a fact about the centre, not about the screen he
  // is on: it says its piece on the home screen and stays off the papers and
  // the forms, where it is in the way.
  $('#app').innerHTML = `<div class="screen">${topbar({ back, action })}${active === 'home' ? licenceBanner(state.licence) : ''}${inner}${
    screenName() ? `<div class="screen-name">${esc(t(screenName()))}</div>` : ''
  }<div class="app-foot">Octode</div></div>${nav ? bottomNav(active) : ''}`;
  // Every screen carries the dot when the phone is out of step; the state is
  // read after the paint so it can never show a stale answer.
  paintHealth();
  // A date field that was written straight into the markup gets the app's own
  // shell here, so it is the same control on every screen instead of the
  // browser's white box with its little calendar in the corner.
  upgradeDates($('#app'));
  // Every date field on the screen gets its dd/mm/yyyy echo wired here. The
  // native input keeps the value and draws nothing of its own (its text is
  // transparent), so without this a date he picks never appears.
  bindDates($('#app'));
  measureNav();
  paintStripSync();
  paintSync();
  // The screen is drawn in two steps on several pages — the frame first, its
  // cards a moment later — so putting the scroll back in the same tick lands on
  // a page that is still short and the browser clamps it to the top. It goes
  // back after the frame has laid out, and again a frame later for the cards.
  window.scrollTo(0, keepY);
  requestAnimationFrame(() => {
    window.scrollTo(0, keepY);
    requestAnimationFrame(() => window.scrollTo(0, keepY));
  });
}

// --- counts ---------------------------------------------------------------
// Every count in the interface is written here and nowhere else. One table
// holds the noun for each thing that gets counted, in both languages; one
// function decides which form a number takes and how the word is written. A
// screen asks for a count and never picks a noun form, a plural rule or a
// capital letter itself.
//
// Arabic counts the noun: 1 رحلة, 2 رحلتين, 3-10 رحلات, 11+ رحلة.
// English has two forms: 1 Trip, 2 Trips, 0 Trips, 11 Trips.
//
// Capitalisation, one rule for every screen: an English count noun is
// capitalised. It is a label wherever it appears — a stat card, a total line, a
// chip, a column header — and the same word never changes case between screens.
// One form per count, and the number agrees with the word: 1 «رحلة واحدة»,
// 2 «رحلتان», 3-10 «4 رحلات», 11+ «21 رحلة». The old table wrote «1 رحلات»,
// which nobody says.
// ar: the phrase a sentence reads («رحلة واحدة», «4 رحلات», «21 رحلة»).
// card: the word under a big numeral, which is always both numeral and noun:
// «1» over «رحلة», «2» over «رحلتان», «26» over «حجزاً». Never the number twice.
const COUNT_NOUNS = {
  booking: { ar: ['حجز واحد', 'حجزان', 'حجوزات', 'حجزاً'], card: ['حجز', 'حجزان', 'حجوزات', 'حجزاً'], en: ['Booking', 'Bookings'] },
  trip: { ar: ['رحلة واحدة', 'رحلتان', 'رحلات', 'رحلة'], card: ['رحلة', 'رحلتان', 'رحلات', 'رحلة'], en: ['Trip', 'Trips'] },
  guest: { ar: ['ضيف واحد', 'ضيفان', 'ضيوف', 'ضيفاً'], card: ['ضيف', 'ضيفان', 'ضيوف', 'ضيفاً'], en: ['Guest', 'Guests'] },
  room: { ar: ['غرفة واحدة', 'غرفتان', 'غرف', 'غرفة'], card: ['غرفة', 'غرفتان', 'غرف', 'غرفة'], en: ['Room', 'Rooms'] },
  boat: { ar: ['مركب واحد', 'مركبان', 'مراكب', 'مركباً'], card: ['مركب', 'مركبان', 'مراكب', 'مركباً'], en: ['Boat', 'Boats'] },
  day: { ar: ['يوم واحد', 'يومان', 'أيام', 'يوماً'], card: ['يوم', 'يومان', 'أيام', 'يوماً'], en: ['Day', 'Days'] },
  cancel: { ar: ['ملغي واحد', 'ملغيان', 'ملغي', 'ملغي'], card: ['ملغي', 'ملغيان', 'ملغي', 'ملغي'], en: ['Cancelled', 'Cancelled'] },
  // A ticket is what the day close counts, and a record is what a daily copy
  // holds. Both were written by hand in Arabic and by hand in English, and both
  // got the plural wrong: «Total — 1 tickets», «2 تذكرتان».
  ticket: { ar: ['تذكرة واحدة', 'تذكرتان', 'تذاكر', 'تذكرة'], card: ['تذكرة', 'تذكرتان', 'تذاكر', 'تذكرة'], en: ['ticket', 'tickets'] },
  record: { ar: ['سجل واحد', 'سجلان', 'سجلات', 'سجلاً'], card: ['سجل', 'سجلان', 'سجلات', 'سجلاً'], en: ['record', 'records'] },
  entry: { ar: ['موعد واحد', 'موعدان', 'مواعيد', 'موعداً'], card: ['موعد', 'موعدان', 'مواعيد', 'موعداً'], en: ['date on the schedule', 'dates on the schedule'] },
  noshow: { ar: ['مجاش واحد', 'مجاش اتنين', 'مجاش', 'مجاش'], card: ['مجاش', 'مجاش', 'مجاش', 'مجاش'], en: ['No-show', 'No-shows'] }
};

// The noun alone, for a label that already prints the number beside it: a stat
// card must not say the number twice.
function countNoun(n, kind) {
  const forms = COUNT_NOUNS[kind];
  if (!forms) throw new Error('no count noun for: ' + kind);
  const v = Math.abs(Number(n) || 0);
  if (getLang() === 'en') return v === 1 ? forms.en[0] : forms.en[1];
  if (v === 1) return forms.ar[0];
  if (v === 2) return forms.ar[1];
  if (v >= 3 && v <= 10) return forms.ar[2];
  return forms.ar[3];
}

// The number and its noun together: "2 حجزين" / "2 Bookings".
function countPhrase(n, kind) {
  const v = Math.abs(Number(n) || 0);
  const forms = COUNT_NOUNS[kind];
  if (!forms) throw new Error('no count noun for: ' + kind);
  if (getLang() === 'en') return `${v} ${v === 1 ? forms.en[0] : forms.en[1]}`;
  // One and two are written without a numeral: «رحلة واحدة», «رحلتان».
  // Zero takes the singular: «0 حجز», never «0 حجزاً».
  if (v === 0) return `0 ${forms.card[0]}`;
  if (v === 1) return forms.ar[0];
  if (v === 2) return forms.ar[1];
  if (v >= 3 && v <= 10) return `${v} ${forms.ar[2]}`;
  return `${v} ${forms.ar[3]}`;
}

// A stat card is a big figure with a word under it. When the phrase already
// carries its number («4 حجوزات», «21 رحلة») the figure is split out; when it
// does not («رحلة واحدة», «رحلتان») the phrase is the figure and there is no
// second line, because «1 رحلة واحدة» says the number twice.
// Every count card has the same shape: the numeral large, its word small under
// it, both always — so a card that reads «1» is the same card as one that reads
// «26», and neither turns into a sentence in the numeral's slot.
function statCard(n, kind) {
  const v = Math.abs(Number(n) || 0);
  const forms = COUNT_NOUNS[kind];
  if (!forms) throw new Error('no count noun for: ' + kind);
  if (getLang() === 'en') return `<b>${v}</b><span>${esc(v === 1 ? forms.en[0] : forms.en[1])}</span>`;
  // This card prints the digit itself, so the word beside it must be one that
  // takes a digit in front: «2 رحلة», never «2 رحلتان», which says two twice.
  const f = forms.card;
  const noun = v >= 3 && v <= 10 ? f[2] : f[0];
  return `<b>${v}</b><span>${esc(noun)}</span>`;
}

// Who counts as a seller, for every screen that picks one: a seller account, an
// assistant account (he sells too), and a name that only exists on an old
// ticket, kept so those sales stay reachable and marked as removed. One list for
// the close, تقرير مبيعات and تقرير البائعين, or a name is pickable on one screen
// and missing on the next.
function sellerChoices() {
  const map = new Map();
  for (const a of state.accounts) {
    if (a.role === 'seller' || a.role === 'assistant' || a.role === 'manager') map.set(a.id, a.name || '—');
  }
  for (const b of state.bookings) {
    if (b.sellerId && !map.has(b.sellerId)) map.set(b.sellerId, (b.sellerName || b.sellerId) + ' (محذوف)');
  }
  return [...map.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// How many sheets of one kind came out, in the words the staffer reads:
// «إشعاران» and «قائمتان» for two, never «2 إشعار».
function packCount(n, kind) {
  const v = Math.abs(Number(n) || 0);
  if (kind === 'notice') {
    if (v === 0) return 'مفيش إشعار';
    return v === 1 ? 'إشعار واحد' : v === 2 ? 'إشعاران' : v <= 10 ? `${v} إشعارات` : `${v} إشعار`;
  }
  if (v === 0) return 'مفيش قائمة';
  return v === 1 ? 'قائمة واحدة' : v === 2 ? 'قائمتان' : v <= 10 ? `${v} قوائم` : `${v} قائمة`;
}

// The two words that carry a count in a line of its own. They sit beside the
// nouns so that a line with a count in it is written in one place too, and not
// half in Arabic and half in English.
const COUNT_WORDS = {
  inDate: { ar: 'في', en: 'on' },
  onBoat: { ar: 'على', en: 'on' },
  today: { ar: 'النهاردة', en: 'today' },
};
const countWord = (k) => COUNT_WORDS[k][getLang()];

// Arabic counts a noun four ways, not two: one, two, three to ten, and eleven
// and up. «3 تذكرة» reads as broken Arabic on a printed sheet; «3 تذاكر» is the
// form. Every count written on a screen or a paper asks this instead.
const arPlural = (n, [one, two, few, many]) => {
  const v = Math.abs(Number(n) || 0);
  if (v === 1) return one;
  if (v === 2) return two;
  if (v >= 3 && v <= 10) return few;
  return many;
};

// The comma between two Arabic words is Arabic; between two English words it is
// not. Every list built in the interface asks this instead of hard-coding one.
// --- الإشعارات -----------------------------------------------------------
//
// What happened while he was not looking: a ticket written, a ticket cancelled,
// a price the seller asked him to change. It is built from the bookings already
// on the phone, so it works on a boat with no signal and needs nothing from a
// server. «Read» is one timestamp per account: everything written before it has
// been seen, everything after it is the badge.
let notifSeen = 0;

function notifSeenKey() {
  return `notifSeen:${state.account ? state.account.id : ''}`;
}

function notifItems() {
  const out = [];
  const who = (b) => `${b.firstName || ''} ${b.lastName || ''}`.trim() || '—';
  // A seller sees what happened to his own tickets and nothing of anybody
  // else's: the rows carry money, and another seller's takings are not his to
  // read. The manager and his assistant see the whole centre.
  const all = isManager() || isAssistant();
  for (const b of state.bookings || []) {
    if (!all && (!state.account || b.sellerId !== state.account.id)) continue;
    if (b.createdAt) {
      out.push({
        at: b.createdAt,
        when: b.createdAt,
        kind: 'new',
        id: b.id,
        title: 'حجز جديد',
        sub: `${who(b)} · ${b.tripName || '—'} · ${money(b.price, b.currency)}`,
      });
    }
    if (b.cancelled && b.cancelled.at) {
      out.push({
        at: b.cancelled.at,
        when: b.cancelled.at,
        kind: 'cancel',
        id: b.id,
        title: 'إلغاء حجز',
        sub: `${who(b)} · ${b.tripName || '—'}${b.cancelled.byName ? ` · ${b.cancelled.byName}` : ''}`,
      });
    }
    if (b.priceAsk && b.priceAsk.at && !b.cancelled) {
      out.push({
        at: b.priceAsk.at,
        when: b.priceAsk.at,
        kind: 'price',
        id: b.id,
        title: 'طلب تعديل سعر',
        sub: `${who(b)} · ${money(b.priceAsk.price, b.currency)} · ${b.priceAsk.reason || ''}`,
      });
    }
  }
  return out.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
}

function notifNewCount() {
  return notifItems().filter((n) => new Date(n.at).getTime() > notifSeen).length;
}

function notifBell() {
  const n = notifNewCount();
  return `<button class="round-btn bell" data-go="#/notifications" aria-label="الإشعارات">${icon('bell') || '🔔'}${
    n ? `<span class="bell-badge">${n > 99 ? '99+' : n}</span>` : ''
  }</button>`;
}

async function markNotificationsSeen() {
  notifSeen = Date.now();
  await meta.set(notifSeenKey(), notifSeen).catch(() => {});
  const b = document.querySelector('.bell-badge');
  if (b) b.remove();
}

function renderNotifications() {
  if (!state.account) return renderLogin();
  const items = notifItems().slice(0, 200);
  page(
    `<h2 class="section">الإشعارات</h2>
    <div class="card notif-list">
      ${
        items.length
          ? items
              .map(
                (n) => `<a class="notif-row" href="#/booking/${esc(n.id)}">
                  <span class="notif-dot ${esc(n.kind)}"></span>
                  <span class="notif-main">
                    <span class="notif-title">${esc(t(n.title))}</span>
                    <span class="notif-sub" dir="auto">${esc(n.sub)}</span>
                  </span>
                  <span class="notif-when" dir="ltr">${esc(fmtTime(new Date(n.when)) || '')}</span>
                </a>`,
              )
              .join('')
          : '<div class="empty">مفيش إشعارات</div>'
      }
    </div>`,
    { active: 'home', back: '#/home' },
  );
  // Opening the list is reading it: the badge goes, the rows stay.
  markNotificationsSeen();
}

function listSep() {
  return getLang() === 'en' ? ', ' : '، ';
}

function centreSub() {
  // The centre's own name and nothing else. A centre that has not written its
  // name yet has no name: the app never stands in for it with its own.
  return String(state.centre.name || '').trim();
}

// --- the red dot ---------------------------------------------------------
//
// One sign at the top of every screen that this phone is not in step with the
// server. It is fed by real state, never by a counter: it is ON when the last
// sync attempt failed (a rejected request, a 4xx, no answer at all), or when
// rows this phone wrote are still not on the server ten minutes later. It goes
// OFF on the first sync that succeeds with nothing left waiting — nothing to
// dismiss, nothing to acknowledge.
const HEALTH_WAIT_MS = 10 * 60 * 1000;

async function healthState() {
  // The failure is read from what the sync client itself recorded, not from a
  // label on a screen: sync.js writes the error on a failed attempt and clears
  // it on a good one, so this is the same fact the phone acts on.
  const lastErr = await meta.get('lastSyncError').catch(() => null);
  const syncFailed = !!lastErr;
  let waiting = 0;
  let oldest = 0;
  try {
    const rows = await store.dirty();
    waiting = (rows || []).length;
    for (const r of rows || []) {
      const t = new Date(String(r.updatedAt || '')).getTime();
      if (Number.isFinite(t) && (!oldest || t < oldest)) oldest = t;
    }
  } catch (e) {
    /* the queue is unreadable: say nothing rather than cry wolf */
  }
  const stuck = waiting > 0 && oldest > 0 && Date.now() - oldest > HEALTH_WAIT_MS;
  return { bad: syncFailed || stuck, syncFailed, waiting, stuck };
}

// Painted into the bar of the screen that is already on the phone, so a failure
// that happens while he is looking at a screen shows up on that screen.
async function paintHealth() {
  const h = await healthState().catch(() => null);
  if (!h) return;
  const bar = document.querySelector('.topbar .brand');
  if (!bar) return;
  let dot = document.getElementById('health-dot');
  if (!h.bad) {
    if (dot) dot.remove();
    return;
  }
  if (!dot) {
    dot = document.createElement('span');
    dot.id = 'health-dot';
    dot.className = 'health-dot';
    dot.setAttribute('role', 'img');
    bar.appendChild(dot);
  }
  dot.hidden = false;
  dot.title = h.syncFailed ? 'آخر مزامنة فشلت' : `${h.waiting} سجل لسه ما وصلش للسيرفر`;
}

function topbar({ back = null, action = null } = {}) {
  const side = back
    ? `<button class="round-btn" data-back="${esc(back)}" aria-label="رجوع">${icon('arrow')}</button>`
    : action
      ? `<button class="round-btn" data-go="${esc(action.go)}" aria-label="${esc(action.label || '')}">${action.icon}</button>`
      : '<span class="round-btn blank"></span>';
  return `<header class="topbar">
    <div class="brand">
      ${brandLogo()}
      <div class="brand-name">${
        state.centre && state.centre.name
          ? esc(state.centre.name)
          : `<span class="brand-name-empty">${esc(t('اسم السنتر'))}</span>`
      }</div>
      <span id="health-dot" class="health-dot" hidden></span>
    </div>
    <div class="top-actions">${state.account ? notifBell() : ''}${side}</div>
  </header>`;
}

// The top bar's mark: the centre's own logo when it has one, and nothing at all
// when it has not. The app has no mark of its own to fall back to, and a centre
// must never wear another centre's.
function brandLogo() {
  const own = String((state.centre && state.centre.logo) || '').trim();
  const name = String((state.centre && state.centre.name) || '').trim();
  if (!own) return '';
  return `<img class="brand-logo" src="${esc(own)}" alt="${esc(name)}">`;
}

// The bottom bar keeps its three slots; the middle one is the role's main job.
function bottomNav(active = '') {
  const primary = isSeller()
    ? { key: 'new', go: '#/new', icon: icon('scan'), label: 'مسح باسبور' }
    : isAssistant()
      ? { key: 'reception', go: '#/reception', icon: icon('doc'), label: 'ورقة الرسابشن' }
      : { key: 'manager', go: '#/manager', icon: icon('chart'), label: 'التقارير' };
  const item = (key, go, icon, label, cls = '') =>
    `<button class="nav-item ${cls} ${active === key ? 'on' : ''}" data-go="${go}">
      <span class="nav-ic">${icon}</span><span class="nav-lb">${label}</span>
    </button>`;
  return `<nav class="bottom-nav">
    ${item('home', '#/home', icon('home'), 'الرئيسية')}
    ${item(primary.key, primary.go, primary.icon, primary.label, 'cam')}
    ${item('list', '#/list', icon('list'), 'الحجوزات')}
  </nav>`;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-back]');
  if (b) {
    location.hash = b.dataset.back;
    return;
  }
  const go = e.target.closest('[data-go]');
  if (go) location.hash = go.dataset.go;
});

// --- setup / join / login ---------------------------------------------

// The link the owner sent, opened by the manager's phone. It carries a token
// and nothing else: the centre's key is made here, at setup, and never travels
// back, so nothing in the link can open a centre's records. All the token can
// do is reserve the licence the owner already set.
async function renderInvite(token) {
  if (await meta.get('centreKey')) {
    bare(`${brandMark()}${brandCentre()}
      <p class="muted">التطبيق ده عليه سنتر خلاص.</p>
      <div class="card"><p>لو انت مدير سنتر تاني، افتح اللينك على تليفون تاني. ولو ده سنترك وعايز تدخل، ادخل عادي.</p></div>
      <button class="primary" data-go="#/login">ادخل</button>`);
    return;
  }
  bare(`${brandMark()}${brandCentre()}<p class="muted">بنجيب بيانات اللينك…</p>`);
  const info = await inviteInfo(token);
  const retry = `<button class="primary" data-go="#/invite/${esc(token)}">جرّب تاني</button>`;
  if (!info || !info.ok) {
    // A build with no licence server in it is not a phone with no signal, and
    // saying «no net» would send the manager to look at his router. The links
    // are switched off in this build until the service can issue them.
    if (info && info.error === 'off') {
      bare(`${brandMark()}${brandCentre()}
        <p class="muted">اللينكات مش شغالة في النسخة دي لسه.</p>
        <div class="card"><p>الاشتراكات بتتفتح من عند صاحب التطبيق لما يفعّلها. لحد ساعتها، لو عندك كود السنتر ادخل بيه.</p></div>
        <button class="ghost" data-go="#/join">عندي كود السنتر</button>`);
      return;
    }
    const offline = !info || info.error === 'offline';
    bare(`${brandMark()}${brandCentre()}
      <p class="muted">${offline ? 'مفيش نت — اللينك محتاج نت عشان يتأكد.' : 'اللينك ده مش معروف. اطلب من صاحب التطبيق لينك جديد.'}</p>
      ${offline ? retry : ''}
      <button class="ghost" data-go="#/join">عندي كود السنتر — جهاز تاني</button>`);
    return;
  }
  if (info.used) {
    bare(`${brandMark()}${brandCentre()}
      <p class="muted">اللينك ده اتفتح خلاص.</p>
      <div class="card"><p>اللينك بيفتح مرة واحدة بس. لو انت المدير وعندك كود السنتر، ادخل بيه من «عندي كود السنتر». ولو اللينك ضاع منك، اطلب من صاحب التطبيق لينك جديد.</p></div>
      <button class="primary" data-go="#/join">عندي كود السنتر</button>`);
    return;
  }
  if (info.expired) {
    bare(`${brandMark()}${brandCentre()}
      <p class="muted">اللينك ده انتهى.</p>
      <div class="card"><p>اللينك بيفضل شغال ٧ أيام من يوم ما اتعمل. اطلب من صاحب التطبيق لينك جديد.</p></div>
      <button class="ghost" data-go="#/join">عندي كود السنتر — جهاز تاني</button>`);
    return;
  }
  await meta.set('inviteToken', token);
  await meta.set('invite', { name: info.name || '', phone: info.phone || '', paidUntil: info.paidUntil || '' });
  const enInv = getLang() === 'en';
  bare(`${brandMark()}${brandCentre()}
    <div class="card">
      <b>${enInv ? `Centre «${esc(info.name || '')}» is open on this phone` : `اتفتحلك سنتر «${esc(info.name || '')}»`}</b>
      ${info.paidUntil ? `<div class="muted">${enInv ? 'Subscription until' : 'الاشتراك لحد'} ${esc(fmtDate(info.paidUntil))}</div>` : ''}
      <p class="muted">${
        enInv
          ? 'Next: the centre name and phone are already here, and you type your own name and PIN. After that you will find the centre code and the recovery code.'
          : 'الخطوة الجاية: اسم السنتر والتليفون موجودين، وانت تكتب اسمك والرقم السري. وبعدها هتلاقي كود السنتر وكود الاسترجاع.'
      }</p>
    </div>
    <button class="primary" data-go="#/setup">${enInv ? 'Start' : 'يلا نبدأ'}</button>`);
}

async function renderSetup() {
  // A centre born in the admin arrives with its name and phone already known:
  // the link carried a token, the server answered with the shop's name, and the
  // manager only has to write his own name and PIN.
  const invite = (await meta.get('invite')) || null;
  // A centre is created only from an invite he issued. Without one this screen
  // does not exist, whatever address is typed: the front door is the centre code.
  const inviteToken = await meta.get('inviteToken').catch(() => null);
  if (!invite || !inviteToken) return renderJoin();
  bare(`${brandMark()}
    <div class="lang-pill" id="setup-lang">
      <button type="button" data-lang="en" class="${getLang() === 'en' ? 'on' : ''}">English</button>
      <button type="button" data-lang="ar" class="${getLang() === 'ar' ? 'on' : ''}">عربي</button>
    </div>
    ${brandCentre()}
    ${invite && invite.name ? `<div class="card"><b>اتفتحلك سنتر «${esc(invite.name)}»</b>${invite.paidUntil ? `<div class="muted">الاشتراك لحد ${esc(fmtDate(invite.paidUntil))}</div>` : ''}</div>` : ''}
    <p class="muted">أول تشغيل على هذا الجهاز. اعمل حساب المدير الأول.</p>
    <form id="setup-form" class="card form" novalidate style="width:100%;text-align:start">
      <label>اسم السنتر<input name="centre" required value="${esc(invite ? invite.name : '')}" placeholder="اسم سنترك" autocomplete="organization"></label>
      <label>رقم التليفون (يظهر على التكت)<input name="phone" inputmode="tel" dir="ltr" style="text-align:left" value="${esc(invite ? invite.phone : '')}" placeholder="+20 12 1234 5678"></label>
      <label>لوجو السنتر (اختياري — بيظهر على التكت)
        <span class="file-shell">
          <input type="file" name="logo" class="file-native" accept="image/*">
          <span class="file-face">
            <span class="file-btn">${esc(t('اختار صورة'))}</span>
            <span class="file-name" id="setup-logo-name">${esc(t('مفيش صورة مختارة'))}</span>
          </span>
        </span>
      </label>
      <label>عملة البيع
        <select name="currency">
          <option value="EUR">€</option>
          <option value="USD">$</option>
          <option value="EGP">ج.م</option>
          <option value="GBP">£</option>
        </select>
      </label>
      <label>اسم المدير<input name="mname" required placeholder="اسمك"></label>
      <label>رقم سري للمدير (4 أرقام)<input name="mpin" type="password" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" autocomplete="off" data-pin-field required></label>
      <button class="primary" type="submit">ابدأ</button>
    </form>
    <button class="ghost" data-go="#/join">عندي كود السنتر — جهاز تاني</button>`);
  // The same pair the sign-in screen carries, wired the same way: the screen is
  // redrawn in the language picked, and the choice is kept for the next open.
  const setupLang = $('#setup-lang');
  if (setupLang)
    setupLang.onclick = (e) => {
      const b = e.target.closest('[data-lang]');
      if (!b || b.dataset.lang === getLang()) return;
      setLang(b.dataset.lang);
      renderSetup();
      meta.set('lang', b.dataset.lang).catch(() => null);
    };
  // The picker shows the chosen file's name, the way the centre screen does.
  const logoIn = document.querySelector('#setup-form input[name=logo]');
  const logoName = $('#setup-logo-name');
  if (logoIn && logoName)
    logoIn.addEventListener('change', () => {
      const f = logoIn.files && logoIn.files[0];
      logoName.textContent = f ? f.name : t('مفيش صورة مختارة');
    });
  $('#setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    if (!isPin(f.get('mpin'))) {
      toast(t2('الرقم السري 4 أرقام بالظبط', 'The PIN is exactly 4 digits'), 'err');
      return;
    }
    // The name goes on every ticket and every sheet. A centre that starts
    // without one prints blank paper, so setup does not go on without it.
    if (!String(f.get('centre') || '').trim()) {
      toast('اكتب اسم السنتر — هو اللي بيطبع على التكت', 'err');
      const el = e.target.querySelector('[name="centre"]');
      if (el) el.focus();
      return;
    }
    const centreKey = randomB64(20);
    await meta.set('centreKey', centreKey);
    await setCentreKey(centreKey);
    state.centre = { name: f.get('centre'), phone: f.get('phone'), currency: f.get('currency') };
    const logoFile = f.get('logo');
    if (logoFile && logoFile.size) {
      state.centre.logo = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(logoFile);
      });
    }
    await meta.set('centre', state.centre);
    await store.put('centre', state.centre, 'centre');
    // The invite is claimed here, with the id this phone just derived from its
    // own key: the licence lands on a centre the owner never saw the id of.
    // A failure never stops setup. It says what happened and leaves the centre
    // on its trial; the owner can licence it from the reported list.
    const inviteToken = await meta.get('inviteToken');
    if (inviteToken) {
      const claimed = await claimInvite(inviteToken, state.centre);
      if (claimed && claimed.ok) {
        await meta.set('inviteToken', '');
        await meta.set('invite', null);
        toast(`الاشتراك اتسجل — لحد ${fmtDate(claimed.paidUntil)}`);
      } else if (claimed && claimed.error === 'used') {
        toast('اللينك ده كان اتفتح خلاص — كلم صاحب التطبيق', 'err');
      } else if (claimed && claimed.error === 'expired') {
        toast('اللينك ده انتهى — كلم صاحب التطبيق', 'err');
      } else {
        toast('الاشتراك لسه ما اتسجلش — هيحاول تاني لما النت يرجع', 'err');
      }
    }
    // The manager's own recovery code, separate from the centre code the
    // sellers use to join. It is the only way back if he forgets his PIN.
    if (!(await meta.get('recoverySecret'))) await meta.set('recoverySecret', randomB64(24));
    const pin = await newPinRecord(String(f.get('mpin')));
    await store.put('account', { name: f.get('mname'), role: 'manager', active: true, createdAt: new Date().toISOString(), ...pin });
    await seedLists();
    await reload();
    renderRecovery(centreKey, await meta.get('recoverySecret'));
  });
}

// The two codes are shown once and never again, and the second one is the only
// way back into the manager account if the PIN is forgotten. So the screen does
// not let him past on a tap: each code has to be copied or ticked, and the way
// on stays shut until both are. A man on a boat who taps through this without
// reading loses the account, and no screen after this one can give it back.
function renderRecovery(centreKey, recoverySecret) {
  const code = displayCode(centreKey);
  bare(`<h1 class="brand">${esc(t('الأكواد بتاعتك'))}</h1>
    <p class="muted">${esc(t('كود السنتر بيفتح نفس البيانات على تليفون تاني. كود استرجاع المدير هو اللي بيرجّع حساب المدير لو نسي الرقم السري — محدش غيرك يعرفه.'))}</p>
    <div class="warn">${esc(t('الكودين دول بيظهروا مرة واحدة بس ومش هيظهروا تاني — انسخهم أو صوّرهم قبل ما تكمّل.'))}</div>
    <div class="recovery-code">${esc(code)}</div>
    <button class="primary" id="copy-code">${esc(t('انسخ كود السنتر'))}</button>
    <label class="check"><input type="checkbox" id="ok-code"><span>${esc(t('حفظت كود السنتر'))}</span></label>
    ${
      recoverySecret
        ? `<div class="recovery-code" dir="ltr" style="font-size:15px">${esc(recoverySecret)}</div>
           <button class="ghost" id="copy-rec">${esc(t('انسخ كود استرجاع المدير'))}</button>
           <label class="check"><input type="checkbox" id="ok-rec"><span>${esc(t('حفظت كود استرجاع المدير'))}</span></label>`
        : ''
    }
    <button class="ghost" id="to-login" disabled>${esc(t('تمام، كمّل'))}</button>`);
  const go = $('#to-login');
  const okCode = $('#ok-code');
  const okRec = $('#ok-rec');
  const gate = () => {
    const ready = okCode && okCode.checked && (!recoverySecret || (okRec && okRec.checked));
    if (go) go.disabled = !ready;
  };
  if (okCode) okCode.onchange = gate;
  if (okRec) okRec.onchange = gate;
  gate();
  const rec = $('#copy-rec');
  if (rec)
    rec.onclick = async () => {
      try {
        await navigator.clipboard.writeText(recoverySecret);
        if (okRec) okRec.checked = true;
        gate();
        toast('اتنسخ');
      } catch (e) {
        toast('انسخه باليد', 'warn');
      }
    };
  $('#copy-code').onclick = async () => {
    try {
      await navigator.clipboard.writeText(code);
      if (okCode) okCode.checked = true;
      gate();
      toast('تم النسخ');
    } catch (e) {
      toast('انسخه باليد', 'warn');
    }
  };
  go.onclick = () => {
    if (go.disabled) return;
    location.hash = '#/login';
  };
}

async function renderJoin() {
  // A stored empty address is not an address: the field has to show the one the
  // app will actually use, or he reads an empty box and cannot tell whether the
  // screen is ready.
  const savedUrl = String((await meta.get('syncUrl', '')) || '').trim();
  const url = savedUrl || DEFAULT_SYNC_URL;
  // The front door. A centre exists only when a code he issued opens it, so this
  // screen is the whole of what a stranger sees: the mark, one line about what
  // the app is, the language switch, one field and one button. No centre is
  // created here and nothing is stored until the code is proved good.
  const en = getLang() === 'en';
  bare(`<div class="welcome">
    ${brandMark()}
    <p class="welcome-line">${esc(
      en
        ? 'The whole centre in one phone: from the booking to the day\'s papers.'
        : 'السنتر كله في تليفون واحد: من الحجز لحد ورقة اليوم.',
    )}</p>
    <div class="lang-pill" id="join-lang">
      <button type="button" data-lang="en" class="${getLang() === 'en' ? 'on' : ''}">English</button>
      <button type="button" data-lang="ar" class="${getLang() === 'ar' ? 'on' : ''}">عربي</button>
    </div>
    <form id="join-form" class="card form" novalidate style="width:100%;text-align:start">
      <label>${esc(en ? 'Centre code' : 'كود السنتر')}<input name="code" dir="ltr" required autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX"></label>
      <button class="primary" type="submit" id="join-go">${esc(en ? 'Open the centre' : 'افتح السنتر')}</button>
      <button class="ghost" type="button" id="join-qr">${esc(en ? 'Have a code on the manager\'s phone? Scan it' : 'عندك كود على تليفون المدير؟ امسحه')}</button>
      <div class="hint center" id="join-msg" role="status" aria-live="polite"></div>
    </form>
  </div>`, { label: false });
  const joinLang = $('#join-lang');
  if (joinLang)
    joinLang.onclick = (e) => {
      const b = e.target.closest('[data-lang]');
      if (!b || b.dataset.lang === getLang()) return;
      setLang(b.dataset.lang);
      renderJoin();
      meta.set('lang', b.dataset.lang).catch(() => null);
    };
  const form = $('#join-form');
  const go = $('#join-go');
  const msgEl = $('#join-msg');
  const qrBtn = $('#join-qr');
  // This screen never goes quiet. From the tap on it is either working, done, or
  // saying in Arabic what is wrong: a tap that produces nothing is what he was
  // looking at on the second phone, and it told him nothing at all.
  const say = (text, kind) => {
    if (msgEl) {
      msgEl.textContent = text;
      msgEl.dataset.kind = kind || '';
    }
    if (kind === 'err') toast(text, 'err');
  };
  const busy = (on, text) => {
    if (go) {
      go.disabled = !!on;
      go.textContent = on
        ? getLang() === 'en' ? 'Opening…' : t2('بيفتح…', 'Opening…')
        : getLang() === 'en' ? 'Open the centre' : 'افتح السنتر';
    }
    if (on) say(text || t2('بيدوّر على بيانات السنتر…', 'Looking for the centre\'s data…'), 'wait');
  };
  if (qrBtn)
    qrBtn.onclick = async () => {
      const text = await scanQrOnce();
      if (!text) return;
      say(t2('بيفتح بالكود…', 'Opening with the code…'), 'wait');
      const r = await joinFromPayload(text);
      if (r.error) {
        const why =
          r.error === 'used'
            ? t2('الكود ده اتستخدم قبل كده — خلي المدير يعمل كود جديد', 'That code has been used. Ask the manager for a new one')
            : r.error === 'no-account'
              ? t2('الحساب ده مش موجود على السنتر', 'That account is not on this centre')
              : r.error === 'not-a-join-code' || r.error === 'bad-code'
                ? t2('الكود ده مش كود دخول من التطبيق', 'That is not a sign-in code from the app')
                : t2('مفيش نت على التليفون', 'No connection on this phone');
        say(why, 'err');
        return;
      }
      say(t2('تمام — اكتب رقمك السري', 'Done — type your PIN'), 'ok');
      // A hash change is a browser event and it does not always arrive: the same
      // reason the typed-code path redraws the account list itself. So the screen
      // is drawn here too, and asked again until the person is actually on it,
      // then his own name is opened for him.
      const drawList = () => {
        location.hash = '#/login';
        route('#/login');
        return !!document.querySelector(`[data-account="${r.accountId}"]`);
      };
      const openMine = () => {
        const b = document.querySelector(`[data-account="${r.accountId}"]`);
        if (!b) return false;
        b.click();
        return true;
      };
      // Draw the list, wait for it to settle, then open his name. Tapping the
      // instant after the draw is how the tap landed on a screen that had just
      // been replaced, and the phone sat on the name list with nothing happening.
      for (const wait of [0, 150, 300, 600]) {
        await new Promise((res) => setTimeout(res, wait));
        if (!document.querySelector(`[data-account="${r.accountId}"]`)) drawList();
        await new Promise((res) => setTimeout(res, 120));
        if (openMine()) break;
      }
    };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (go && go.disabled) return;
    const data = new FormData(form);
    const key = codeToKey(data.get('code'));
    if (!key) {
      // A code that cannot be a code is said out loud, and the two reasons are
      // different mistakes: too short (a group was missed), or a character that
      // is not in the alphabet at all — there is no 0, no 1, no O and no I.
      const typed = String(data.get('code') || '').toUpperCase();
      const badChar = /[01OI]/.test(typed);
      say(
        badChar
          ? t2('الكود فيه 0 أو 1 أو O أو I — الحروف دي مش موجودة في كود السنتر. انسخه من الإعدادات على التليفون الأول', 'The code contains 0, 1, O or I, and those characters are not in a centre code. Copy it again from the settings on the first phone')
          : t2('الكود ناقص — انسخه كله من الإعدادات على التليفون الأول (8 مجموعات من 4)', 'The code is short. Copy all of it from the settings on the first phone (8 groups of 4)'),
        'err',
      );
      return;
    }
    busy(true);
    const slow = setTimeout(() => say(t2('السيرفر لسه بيرد… سيب التليفون على النت لحظة', 'The server is still answering — keep the phone online a moment'), 'wait'), 6000);
    try {
      await setSyncUrl(String(data.get('url') || '').trim() || DEFAULT_SYNC_URL);
      // The centre code is the only thing this device has, so the staff list
      // comes from the join endpoint; the records arrive after the person signs
      // in. The code is checked first and written only when it is a real centre:
      // a code that fails here used to be left on the phone anyway.
      const r = await fetchAccounts(key);
      clearTimeout(slow);
      if (r.error) {
        const enWhy = getLang() === 'en';
        const why = enWhy
          ? r.error === 'network'
            ? 'No connection on this phone'
            : r.error === 401 || r.error === 403 || r.error === 404
              ? 'That code is not a centre we know. Check it with the centre that gave it to you'
              : 'The server answered ' + r.error
          : r.error === 'network'
            ? t2('مفيش نت على التليفون', 'No connection on this phone')
            : r.error === 401 || r.error === 403 || r.error === 404
              ? 'الكود ده مش سنتر معروف. راجعه مع السنتر اللي اداك الكود'
              : 'السيرفر رد ' + r.error;
        busy(false);
        say((getLang() === 'en' ? 'Could not open the data: ' : 'مقدرتش أفتح البيانات — ') + why, 'err');
        return;
      }
      if (!r.accounts.length) {
        busy(false);
        say(t2('السنتر ده لسه مفيش فيه حسابات — اعمل حساب المدير على التليفون الأول', 'This centre has no accounts yet. Make the manager account on the first phone'), 'err');
        return;
      }
      await meta.set('centreKey', key);
      await setCentreKey(key);
      for (const a of r.accounts) {
        const id = a.id;
        await saveAccount(id, { id, name: a.name, role: a.role, active: a.active !== false });
      }
      await reload();
      say(t2('تمام — اختار اسمك واكتب رقمك', 'Done — pick your name and type your PIN'), 'ok');
      // The hash is how the app moves between screens, but a hash change is a
      // browser event: if it does not arrive, the screen sits on «جهاز جديد»
      // with a green line and nothing to tap. So the accounts screen is drawn
      // here as well, and if it still is not on screen the line says so and
      // offers the tap that opens it — a finish that is not a finish is worse
      // than an error.
      const openAccounts = () => {
        location.hash = '#/login';
        route('#/login');
      };
      try {
        openAccounts();
        await new Promise((r) => setTimeout(r, 120));
        if (!state.account && !document.querySelector('#app .account')) {
          openAccounts();
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!state.account && !document.querySelector('#app .account')) {
          say(t2('البيانات اتفتحت واتحفظت، بس شاشة الأسماء مش ظاهرة — دوس الزرار ده', 'The data opened and saved, but the name list is not showing. Tap this button'), 'err');
          if (msgEl) {
            const again = document.createElement('button');
            again.type = 'button';
            again.className = 'primary';
            again.id = 'join-again';
            again.textContent = t2('افتح شاشة الأسماء', 'Open the name list');
            again.onclick = () => {
              openAccounts();
              setTimeout(() => {
                if (!document.querySelector('#app .account')) say(t2('لسه مش ظاهرة — اقفل التطبيق وافتحه تاني، الحسابات اتحفظت خلاص', 'Still not showing. Close the app and open it again; the accounts are saved'), 'err');
              }, 400);
            };
            msgEl.insertAdjacentElement('afterend', again);
          }
        }
      } catch (err) {
        logError('join navigate', err).catch(() => {});
        say(t2('البيانات اتفتحت واتحفظت، بس مش عارف أفتح شاشة الأسماء — اقفل التطبيق وافتحه تاني', 'The data opened and saved, but the name list will not open. Close the app and open it again'), 'err');
      }
    } catch (err) {
      clearTimeout(slow);
      busy(false);
      say(t2('حصلت مشكلة وأنا بفتح البيانات — جرّب تاني', 'Something went wrong while opening the data. Try again'), 'err');
      logError('join', err).catch(() => {});
    }
  });
}

// The product mark: eight rows of pixels, his grid. The same grid draws the
// splash, the login screen and the app icon, so the three can never drift.
const OCT_GRID = ['..XXXX..', '.XXXXXX.', 'XXXXXXXX', 'XXEXXEXX', 'XXXXXXXX', '.X.XX.X.', 'X..XX..X', '.X....X.'];
const OCT_CELLS = OCT_GRID.map((row, y) =>
  [...row].map((ch, x) => (ch === '.' ? '' : `<rect x="${14 + x * 9}" y="${14 + y * 9}" width="8.2" height="8.2" rx="1.2" class="oc${ch === 'E' ? ' e' : ''}"/>`)).join(''),
).join('');

// The mark, the wordmark and the line under them. The same block sits on the
// person list and on the PIN step, so choosing a person does not move the page.
// This is the product's face, not the centre's: the centre's own logo stays in
// the top bar and on every sheet, and never on this screen.
// The product's mark, and under it the centre's own name when the phone knows
// one. Octode is the app; the centre is who the app belongs to, so its name is
// the smaller line and never the headline.
function brandMark() {
  return `<div class="product-lock"><svg class="oct-mark" viewBox="8 8 84 84" role="img" aria-label="Octode">${OCT_CELLS}</svg><span class="oct-word">Oct<span class="k">ode</span></span></div>`;
}

function brandCentre() {
  const name = String((state.centre && state.centre.name) || '').trim();
  return name ? `<div class="brand-centre">${esc(name)}</div>` : '';
}

function brandHtml() {
  return `<div class="login-head">
      ${brandMark()}
      ${brandCentre()}
      <div class="brand-sub">${esc(t('مرحبا، اختار حسابك'))}</div>
      <div class="lang-pill" id="login-lang">
        <button type="button" data-lang="en" class="${getLang() === 'en' ? 'on' : ''}">English</button>
        <button type="button" data-lang="ar" class="${getLang() === 'ar' ? 'on' : ''}">عربي</button>
      </div>
    </div>`;
}

// A colour of its own for each person, taken from the name so it never moves:
// the same man is the same colour on every phone.
const AV_COLOURS = ['#e9b94a', '#35c6c0', '#4ec97a', '#a78bfa', '#f0788c', '#6aa9ff'];
function avatarColour(index) {
  return AV_COLOURS[Math.max(0, Number(index) || 0) % AV_COLOURS.length];
}

function renderLogin() {
  if (state.account) return goHome();
  const staff = state.accounts.filter((a) => a.active !== false);
  // The login screen is the logo, a small language switch, the people on this
  // phone, and the way back from a forgotten PIN. Nothing else.
  bare(`${brandHtml()}
    <div class="accounts">
      ${staff
        .map(
          (a, i) => `<button class="account" data-account="${esc(a.id)}">
            <span class="avatar" style="--av:${avatarColour(i)}">${esc(String(a.name || '?').slice(0, 1))}</span>
            <span class="acc-main"><b>${esc(a.name)}</b><span class="role">${esc(roleLabel(a.role))}</span></span>
            <span class="chev" aria-hidden="true"></span>
          </button>`,
        )
        .join('') || '<div class="empty">مفيش حسابات على الجهاز ده</div>'}
    </div>
    <div class="center" style="margin-top:22px">
      <button class="link" id="rec-open">نسي الباسورد؟</button>
    </div>`);
  $('#app').onclick = (e) => {
    const t = e.target.closest('[data-account]');
    if (t) pinSheet(state.accounts.find((a) => a.id === t.dataset.account));
  };
  // The language pair on the sign-in screen. It was drawn but never wired, so
  // tapping English did nothing. It now switches the screen and writes the
  // choice to the device, so the app opens in that language after sign-in.
  const langPill = $('#login-lang');
  if (langPill)
    langPill.onclick = async (e) => {
      const b = e.target.closest('[data-lang]');
      if (!b || b.dataset.lang === getLang()) return;
      setLang(b.dataset.lang);
      renderLogin();
      meta.set('lang', b.dataset.lang).catch(() => null);
    };
  // The recovery code belongs to the manager: a seller holding it is holding
  // something he cannot use, and the sheet he was shown asked for it anyway.
  const recOpen = $('#rec-open');
  if (recOpen) recOpen.onclick = forgotPinSheet;
}

// A forgotten manager PIN. The manager types the recovery code he was given at
// setup, picks a new PIN, and this device pushes the new verifier with that
// code; the server accepts it even though the centre is sealed. Nobody else can
// do this: the code never leaves his hands and the server only keeps its hash.
// Nobody is signed in on this screen, so the app cannot know whether the person
// asking is the manager or a seller: the recovery code is the manager's, and a
// seller holding it is holding something he cannot use. The screen asks which
// one he is, and the seller is told where his PIN actually comes from.
function forgotPinSheet() {
  sheet(`<h2 class="section">${esc(getLang() === 'en' ? 'Forgotten the PIN?' : 'نسيت الرقم السري؟')}</h2>
    <div class="card">
      <button class="primary" id="forgot-mgr">${esc(getLang() === 'en' ? 'I am the manager — I have the recovery code' : 'أنا المدير — معايا كود الاسترجاع')}</button>
      <div class="hint">${esc(getLang() === 'en' ? 'If you are a seller: the PIN is changed by the manager. Ask him to open «Accounts» and give you a new PIN. No ticket of yours is deleted.' : 'لو انت بائع: الرقم السري بيتغيّر من المدير. كلّمه وهو يفتح «الحسابات» ويعملّك رقم سري جديد، من غير ما يتمسح أي تكت من شغلك.')}</div>
      <button class="ghost" data-close>${esc(getLang() === 'en' ? 'OK' : 'تمام')}</button>
    </div>`);
  const b = $('#forgot-mgr');
  if (b) b.onclick = managerRecoverySheet;
}

function managerRecoverySheet() {
  sheet(`<h2 class="section">${esc(getLang() === 'en' ? 'Recover the manager account' : 'استرجاع حساب المدير')}</h2>
    <div class="card form">
      <label>${esc(getLang() === 'en' ? 'Manager recovery code' : 'كود استرجاع المدير')}<input id="rec-code" dir="ltr" autocomplete="off"></label>
      <label>${esc(getLang() === 'en' ? 'New PIN (4 digits)' : 'رقم سري جديد (4 أرقام)')}<input id="rec-pin" type="password" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" autocomplete="off" data-pin-field></label>
      <button class="primary" id="rec-go">${esc(getLang() === 'en' ? 'Recover the account' : 'استرجع الحساب')}</button>
      <div class="err" id="rec-err"></div>
      <p class="hint">${esc(getLang() === 'en' ? 'This code was shown once when the centre was created, and only the manager has it.' : 'الكود ده ظهر مرة واحدة وقت إنشاء السنتر، ومحدش غير المدير معاه.')}</p>
    </div>`);
  $('#rec-go').onclick = async () => {
    const code = $('#rec-code').value.trim();
    const pin = $('#rec-pin').value.trim();
    const err = $('#rec-err');
    const secret = await meta.get('recoverySecret');
    if (!secret || code !== secret) {
      err.textContent = t2('كود الاسترجاع مش مظبوط على الجهاز ده', 'That recovery code does not match this device');
      return;
    }
    if (!isPin(pin)) {
      err.textContent = t2('الرقم السري 4 أرقام بالظبط', 'The PIN is exactly 4 digits');
      return;
    }
    const mgr = state.accounts.find((a) => a.role === 'manager');
    if (!mgr) {
      err.textContent = t2('مفيش حساب مدير على الجهاز ده', 'There is no manager account on this device');
      return;
    }
    const centreKey = await meta.get('centreKey');
    const accountKey = await deriveAccountKey(centreKey, mgr.id, pin);
    const verifier = await verifierFor(accountKey);
    setSession({ accountId: mgr.id, accountKey });
    const r = await pushAllAccounts([{ ...mgr, verifier }]);
    if (!r || !r.ok) {
      setSession(null);
      err.textContent = t2('السيرفر رفض الاسترجاع: ', 'The server refused the recovery: ') + (r ? r.status || r.error : t2('مفيش رد', 'no answer'));
      return;
    }
    const rec = await newPinRecord(pin);
    await saveAccount(mgr.id, { ...rec, verifier, verifierPushed: true });
    await reload();
    toast('اتسترجع — ادخل بالرقم الجديد', 'ok');
    location.hash = '#/login';
    route('#/login');
  };
}

// Wrong PINs are counted per account and the count is kept in the phone's own
// meta, so closing the app or reloading the page does not clear it. Five wrong
// tries hold the account for five minutes; every further wrong try after that
// holds it for longer, up to an hour. The manager clears it from الحسابات, and
// a seller who has forgotten the PIN is recovered the way he is today: the
// manager resets it with the centre code from «نسي الباسورد؟».
const PIN_FREE_TRIES = 5;
const PIN_LOCKS = [5, 15, 60];

async function pinLockOf(accountId) {
  const all = (await meta.get('pinLocks').catch(() => null)) || {};
  const rec = all[accountId] || { n: 0, until: 0, blocks: 0 };
  return { ...rec, all };
}

async function pinLockSet(accountId, rec) {
  const all = (await meta.get('pinLocks').catch(() => null)) || {};
  if (!rec || (!rec.n && !rec.until && !rec.blocks)) delete all[accountId];
  else all[accountId] = { n: rec.n || 0, until: rec.until || 0, blocks: rec.blocks || 0 };
  await meta.set('pinLocks', all).catch(() => {});
}

function lockMinutesLeft(rec) {
  return Math.max(0, Math.ceil((Number(rec.until || 0) - Date.now()) / 60000));
}

function pinSheet(account) {
  if (!account) return;
  if (account.active === false) {
    toast('الحساب ده موقوف — كلم المدير', 'err');
    return;
  }
  bare(`${brandHtml()}
    <div class="pin-person">
      <button class="pin-back" id="pin-back" aria-label="رجوع">‹</button>
      <b>${esc(account.name)}</b>
      <span>${esc(t('اكتب الرمز (4 أرقام)'))}</span>
    </div>
    <div class="pin-dots" id="pin-dots">${'<i></i>'.repeat(4)}</div>
    <div class="keypad" id="keypad">
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button data-k="${n}">${n}</button>`).join('')}
      <button class="kp-blank" disabled aria-hidden="true"></button><button data-k="0">0</button><button data-k="del" aria-label="مسح">⌫</button>
    </div>
    <button class="primary pin-go" id="pin-go">${esc(t('دخول'))}</button>`);
  const s = { close: () => renderLogin(), el: document.getElementById('app') };
  let pin = '';
  let locked = null;
  const dots = $('#pin-dots', s.el);
  const paint = () => {
    if (!dots) return;
    [...dots.querySelectorAll('i')].forEach((d, i) => d.classList.toggle('on', i < pin.length));
  };
  paint();
  const backBtn = $('#pin-back');
  if (backBtn) backBtn.onclick = () => renderLogin();
  // The PIN check is the same check it was: same verify, same server fallback,
  // same session, same lock. Only the screen around it changed.
  const lockNow = async () => {
    locked = await pinLockOf(account.id);
    const left = lockMinutesLeft(locked);
    if (left <= 0) {
      locked = null;
      return false;
    }
    const box = document.createElement('div');
    box.className = 'warn center';
    box.id = 'pin-locked';
    // 5 and 15 minutes read «دقايق», 60 reads «دقيقة» — the count is on screen.
    const unit = left >= 3 && left <= 10 ? t('دقايق') : t('دقيقة');
    box.textContent = `${t('الحساب مقفول مؤقتًا')} — ${t('جرّب بعد')} ${left} ${unit}`;
    const old = document.getElementById('pin-locked');
    if (old) old.remove();
    const go = document.getElementById('pin-go');
    if (go && go.parentNode) go.parentNode.insertBefore(box, go);
    if (go) go.disabled = true;
    return true;
  };
  lockNow();
  const submit = async () => {
    if (locked && lockMinutesLeft(locked) > 0) {
      await lockNow();
      return;
    }
    if (!isPin(pin)) {
      toast(t('اكتب 4 أرقام'), 'err');
      return;
    }
    const k = 'ok';
    {

      const fresh = state.accounts.find((a) => a.id === account.id) || account;
      if (fresh.active === false) {
        toast('الحساب ده موقوف — كلم المدير', 'err');
        s.close();
        return;
      }
      let ok = await verifyPin(fresh, pin);
      if (!ok && !fresh.pinHash) {
        // This phone joined with the centre code, so the PIN was never stored
        // here. The server holds the verifier: derive the key and ask it.
        try {
          const centreKey = await meta.get('centreKey');
          const accountKey = await deriveAccountKey(centreKey, fresh.id, String(pin));
          setSession({ accountId: fresh.id, accountKey });
          const r = await syncNowFresh({ force: true });
          if (r && !r.error && !r.skipped) {
            ok = true;
            const rec = await newPinRecord(String(pin));
            await saveAccount(fresh.id, { ...rec });
          } else {
            setSession(null);
          }
        } catch (e) {
          setSession(null);
        }
      }
      if (!ok) {
        pin = '';
        paint();
        const rec = await pinLockOf(account.id);
        const n = Number(rec.n || 0) + 1;
        let next = { n, until: rec.until || 0, blocks: rec.blocks || 0 };
        if (n >= PIN_FREE_TRIES) {
          const blocks = Math.min(Number(rec.blocks || 0), PIN_LOCKS.length - 1);
          const minutes = PIN_LOCKS[blocks];
          next = { n: 0, until: Date.now() + minutes * 60000, blocks: blocks + 1 };
        }
        await pinLockSet(account.id, next);
        if (next.until > Date.now()) {
          await lockNow();
          toast(`${t('الرقم السري غلط')} — ${t('الحساب مقفول مؤقتًا')}`, 'err');
        } else {
          const left = PIN_FREE_TRIES - n;
          toast(`${t('الرقم السري غلط')} (${left === 1 ? t('محاولة واحدة فاضلة') : `${left} ${t('محاولات فاضلة')}`})`, 'err');
        }
        return;
      }
      await pinLockSet(account.id, null);
      state.account = fresh;
      await meta.set('lastAccount', fresh.id);
      // The key the server sees for this person, derived here from the centre
      // key plus his PIN. The PIN itself is not sent anywhere.
      try {
        const centreKey = await meta.get('centreKey');
        const accountKey = await deriveAccountKey(centreKey, fresh.id, String(pin));
        setSession({ accountId: fresh.id, accountKey });
        // The first sign-in is also when an account's key reaches the server.
        // The manager's own verifier has to land before any other account, or
        // the server ends up with rows it cannot authenticate.
        if (!fresh.verifier) {
          const verifier = await verifierFor(accountKey);
          await saveAccount(fresh.id, { verifier });
          state.accounts = state.accounts.map((a) => (a.id === fresh.id ? { ...a, verifier } : a));
        }
      } catch (e) {
        setSession(null);
      }
      s.close();
      location.hash = '#/home';
      // A sign-in is also the moment to catch up: whoever just signed in wants
      // the rows the others added while this phone was closed.
      startAutoSync(onSyncStatus);
      // The day's ticket numbers are taken at sign-in, before the first sale:
      // a phone that reaches the desk with no signal already holds its block.
      ensureSerialBlocks();
      checkForNewBuild();
      // A sign-in on this device starts the idle clock: five quiet minutes and
      // the app locks, with the PIN set on the first lock.
      installLock();
      // syncNowFresh, not syncNow: a tick that fired a moment before this
      // sign-in started before there was a session, and its answer is
      // "signed-out" for a person who has just typed the right PIN.
      syncNowFresh({ force: true })
        .then(async (r) => {
          if (r && !r.error && !r.offline && !r.skipped) {
            await reload();
            if (!screenBusy()) route(location.hash || '#/home');
          }
        })
        .catch((e) => logError('sync after sign-in', e));
      // And the manager has just proved who he is with his PIN on this device:
      // this is when every account's verifier is made sure of on the server.
      if (fresh.role === 'manager') {
        flushVerifiers()
          .then(() => checkManagerOnServer())
          .catch(() => {});
      }
      return;
    }
  };
  const goBtn = $('#pin-go');
  if (goBtn) goBtn.onclick = submit;
  $('#keypad', s.el).addEventListener('click', async (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    if (k === 'del') pin = pin.slice(0, -1);
    else if (pin.length < 4) pin += k;
    paint();
  });
}

// Is the manager's own account really missing from the server? The join list is
// the server's own answer, so this asks it rather than trusting a flag: a
// warning that shows on a healthy centre is worse than none.
function managerNotOnServer() {
  return isManager() && state.managerOnServer === false;
}

// An account is written field by field for the same reason a booking is: a
// screen that read the staff list an hour ago must not write its old copy of a
// PIN or a verifier back over a change made since.
async function saveAccount(id, fields) {
  const done = await store.patch('account', id, fields);
  if (done) return done;
  return store.put('account', fields, id);
}

async function checkManagerOnServer() {
  if (!isManager()) return;
  const centreKey = await meta.get('centreKey');
  const me = state.accounts.find((a) => a.role === 'manager');
  if (!centreKey || !me) return;
  const r = await fetchAccounts(centreKey).catch(() => null);
  if (!r || r.error) return; // say nothing when the answer is unknown
  state.managerOnServer = (r.accounts || []).some((a) => a.id === me.id);
  if (state.managerOnServer && !me.verifierPushed) {
    await saveAccount(me.id, { verifierPushed: true });
    await reload();
  }
  if (typeof renderHome === 'function' && location.hash === '#/home') renderHome();
}

// One account to the server, with the bulk push as the fallback: the first
// push from a manager whose own verifier is not there yet is refused, and the
// bulk push (which can repair) is what puts things right.
async function pushAccountSafe(a) {
  const r = await pushAccount(a);
  if (r && !r.error) return r;
  await flushVerifiers().catch(() => {});
  return r;
}

// Accounts created before a sync URL was set never reached the server. The
// manager's device retries them on the next successful sync.
let verifierServerChecked = false;
async function flushVerifiers(force = false) {
  if (!isManager()) return;
  const all = state.accounts.filter((a) => a.verifier);
  if (!all.length) return;
  // A local flag is not evidence. «verifierPushed» can be true on every account
  // while the server holds none of them — that is exactly how a centre ends up
  // with its records uploaded and a phone at the front door being told it has no
  // accounts. So the server is asked before the flags are believed: if it says
  // the centre has no accounts, they go up whatever the flags say.
  if (!force) {
    const pending = all.filter((a) => !a.verifierPushed);
    let serverEmpty = false;
    if (!pending.length && verifierServerChecked) return;
    try {
      const srv = await fetchAccounts(await meta.get('centreKey'));
      serverEmpty = !!(srv && !srv.error && Array.isArray(srv.accounts) && srv.accounts.length === 0);
      if (!srv || srv.error) {
        /* no answer: try again on the next sync */
      } else verifierServerChecked = !serverEmpty;
    } catch (e) {
      /* no answer: fall back to the flags, and the next sync asks again */
    }
    if (!pending.length && !serverEmpty) return;
  }
  // One request carries every verifier, so a centre whose accounts were made
  // before the server existed is repaired in a single step rather than luck.
  let r = await pushAllAccounts(all);
  for (let i = 0; i < 2 && (!r || !r.ok); i++) {
    await new Promise((res) => setTimeout(res, 1200 * (i + 1)));
    r = await pushAllAccounts(all);
  }
  if (r && r.ok) {
    for (const a of all) await saveAccount(a.id, { verifierPushed: true });
    await meta.set('verifierPushError', null);
    await reload();
    // A routine push is not news; a repair is. This toast used to sit over the
    // home screen every time the manager signed in.
    if (r.repaired) toast('الحسابات اتصلحت على السيرفر', 'ok');
    return;
  }
  await meta.set('verifierPushError', r && (r.status || r.error || 'unknown'));
}

// Tomorrow's guests who still need a reminder. One tap opens WhatsApp with a
// short message ready in the guest's language; the seller sends it himself.
const ARAB_NATIONS = ['EGY', 'SAU', 'ARE', 'KWT', 'QAT', 'BHR', 'OMN', 'JOR', 'LBN', 'IRQ', 'MAR', 'DZA', 'TUN', 'LBY', 'SDN', 'YEM', 'SYR', 'PSE'];

function reminderText(b) {
  const arab = ARAB_NATIONS.includes(String(b.nationality || '').toUpperCase());
  const when = `${fmtDate(b.tripDate)}${b.tripTime ? ' ' + b.tripTime : ''}`;
  if (arab) {
    return `أهلاً ${b.firstName || ''}! فاكرينك بكرة ${when} على مركب ${boatPair(b.boatName)} — رحلة ${b.tripName || ''}. خليك في الفندق ${b.hotel || ''} غرفة ${b.room || ''} قبل الميعاد بنص ساعة، وهات الباسبور معاك. ${state.centre.name || ''}`;
  }
  return `Hello ${b.firstName || ''}! Reminder for tomorrow ${when} on ${boatPair(b.boatName)} — ${b.tripName || ''}. / Erinnerung für morgen ${when} auf ${boatPair(b.boatName)}. Please be at ${b.hotel || ''} room ${b.room || ''} 30 minutes before, and bring your passport. / Bitte 30 Minuten vorher am Hotel ${b.hotel || ''}, Zimmer ${b.room || ''}, mit Reisepass. ${state.centre.name || ''}`;
}

function waLink(b) {
  const phone = String(b.guestPhone || '').replace(/[^0-9]/g, '');
  if (!phone) return '';
  return `https://wa.me/${phone}?text=${encodeURIComponent(reminderText(b))}`;
}

function tomorrowISO() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// --- home --------------------------------------------------------------

function groupTrips(list) {
  const map = new Map();
  for (const b of list) {
    const key = `${b.tripName} || ${b.boatName}`;
    const row = map.get(key) || { tripName: b.tripName, boatName: b.boatName, count: 0, heads: 0, dive: false, snorkel: false };
    row.count += 1;
    // The people on the boat, by the same count the boat list and the day sheet
    // print. A trip card that says «3 حجوزات» on a boat with nine guests is a
    // number nobody can use.
    row.heads += headsOf(b);
    // The badge comes from the trip itself, not from a flag the ticket may not
    // carry: every trip on the home screen was badged «غوص», snorkel trips
    // included, because the flag was the only thing asked.
    if (b.snorkelOnly || tripIsSnorkel(b.tripName)) row.snorkel = true;
    else row.dive = true;
    map.set(key, row);
  }
  return [...map.values()];
}

// Sync says nothing when it is working. A seller does not need a green word on
// his screen; he needs to know when his bookings are not leaving the phone.
// The name on the phone's home screen is the centre's name, not the one that
// was hard-coded into the manifest when the app was built: a second centre, a
// branch, or a centre that renamed itself after installing the app.
async function applyAppName() {
  const name = String((state.centre && state.centre.name) || '').trim();
  if (!name) return;
  const full = `${name} — حجوزات سنتر الغوص`;
  if (document.title !== full) document.title = full;
  const mt = document.querySelector('meta[name="apple-mobile-web-app-title"]');
  if (mt) mt.setAttribute('content', name);
  const link = document.querySelector('link[rel="manifest"]');
  if (!link || link.dataset.forName === name) return;
  link.dataset.forName = name;
  try {
    const res = await fetch('manifest.webmanifest', { cache: 'force-cache' });
    if (!res.ok) return;
    const m = await res.json();
    const base = location.href.replace(/[^/]*$/, '');
    m.name = full;
    m.short_name = name;
    m.start_url = base;
    m.scope = base;
    m.icons = (m.icons || []).map((ic) => ({ ...ic, src: new URL(ic.src, base).href }));
    const url = URL.createObjectURL(new Blob([JSON.stringify(m)], { type: 'application/manifest+json' }));
    link.setAttribute('href', url);
  } catch (e) {
    /* the built-in manifest stays: a name is not worth a broken install */
  }
}

function syncBroken() {
  return state.syncStatus === 'تعذر المزامنة';
}

// A phone that has never synced has not failed: there is simply nothing there
// yet. That reads as one calm line. Red is kept for a sync that used to work
// and has stopped, which is the one he can act on.
function syncLine() {
  if (!syncBroken()) return '';
  const worked = !!state.syncEverOk;
  return worked
    ? `<div class="sync-row bad"><span id="sync-chip">البيانات مش بتتزامن</span><button class="link" id="sync-now">جرّب تاني</button></div>`
    : `<div class="sync-row quiet"><span id="sync-chip">لسه محصلش مزامنة على الجهاز ده — البيانات محفوظة هنا</span><button class="link" id="sync-now">جرّب تاني</button></div>`;
}

// The first pull of a phone that just joined, and the time of the last one. A
// seller opening the app straight after joining used to see a short day and no
// sign that the rest was still coming; now the screen says it is still fetching
// and then says when it last agreed with the centre.
// Twenty seconds is long enough for a phone on a boat's wifi to pull its first
// rows, and short enough that a phone that will never pull stops looking busy.
const FIRST_PULL_PATIENCE_MS = 20000;

function syncNote() {
  if (state.awaitingFirstPull) {
    const waited = Date.now() - (state.firstPullSince || Date.now());
    if (waited < FIRST_PULL_PATIENCE_MS)
      return `<div class="sync-note-row waiting"><span class="spinner" aria-hidden="true"></span><span>بيجيب بيانات السنتر…</span></div>`;
    return `<div class="sync-note-row quiet" id="first-pull-late"><span>لسه محصلش مزامنة على الجهاز ده — اللي على التليفون شغال</span><button class="link" id="sync-now">جرّب تاني</button></div>`;
  }
  const at = state.lastSyncAt ? new Date(state.lastSyncAt) : null;
  if (!at || isNaN(at.getTime())) return '';
  const hh = String(at.getHours()).padStart(2, '0');
  const mm = String(at.getMinutes()).padStart(2, '0');
  return `<div class="sync-note-row done" id="last-sync">آخر مزامنة ${hh}:${mm}</div>`;
}

// One sync state, one line. The home draws it in one place and a sync that
// fails while he is looking at the home rewrites that same line, so the screen
// can never hold two messages about the same thing.
// How much room the floating nav bar actually takes at the bottom of this
// device. The stylesheet reserves a fixed amount, which is right on the phones
// it was measured on and short on one with a taller gesture bar — the last line
// then sits behind the bar with no way to scroll it clear. The bar is measured
// from the page itself, and the page's own bottom padding is set from that
// number plus a margin, so whatever the device reserves the last line clears it.
function measureNav() {
  const nav = document.querySelector('.bottom-nav');
  const root = document.documentElement;
  if (!nav) {
    root.style.removeProperty('--nav-clear');
    return;
  }
  const r = nav.getBoundingClientRect();
  if (!r.height) return;
  const below = Math.max(0, window.innerHeight - r.bottom);
  root.style.setProperty('--nav-clear', Math.ceil(r.height + below + 20) + 'px');
}
window.addEventListener('resize', () => measureNav());
window.addEventListener('orientationchange', () => measureNav());

// The strip at the top of every screen. A sync that has stopped is the one thing
// he must not have to go looking for: it used to be written on the home screen
// only, so a phone that stopped sending said nothing at all on any other screen.
async function paintStripSync() {
  const el = document.getElementById('ts-sync');
  if (!el) return;
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  // The dot is the queue, nothing else. It is red while there are rows on this
  // phone that the server has not confirmed, and it goes away when the last one
  // does. Before this it was red whenever the last attempt had failed, so a
  // phone that had already sent everything kept a red dot for good, and a phone
  // that had never had signal kept one too.
  const rows = await store.dirty().catch(() => null);
  const pending = Array.isArray(rows) ? rows.length : 0;
  if (!offline && pending === 0) {
    el.hidden = true;
    el.textContent = '';
    el.onclick = null;
    return;
  }
  el.hidden = false;
  const tickets = (rows || []).filter((r) => r && r.kind === 'booking').length;
  if (offline) {
    delete el.dataset.dot;
    el.dataset.state = 'quiet';
    const n = getLang() === 'en' ? String(tickets) : arDigits(tickets);
    el.textContent = tickets
      ? getLang() === 'en'
        ? `Offline — ${n} ticket${tickets === 1 ? '' : 's'} waiting`
        : `بدون نت — ${n} ${tickets === 1 ? 'تكت مستني' : 'تكتات مستنية'}`
      : pending
        ? getLang() === 'en'
          ? 'Offline — changes waiting'
          : 'بدون نت — البيانات مستنية'
        : getLang() === 'en'
          ? 'Offline'
          : 'بدون نت';
    el.title = getLang() === 'en' ? 'No connection — everything is saved on this phone' : 'مفيش نت — كل حاجة محفوظة على التليفون';
    el.onclick = null;
    return;
  }
  // A bare red dot, no words. He asked for the dot alone: it says "something is
  // waiting" and nothing more, and it is gone the moment the queue is empty.
  el.dataset.state = 'bad';
  el.dataset.dot = '1';
  el.textContent = '';
  el.title = getLang() === 'en' ? 'Rows on this phone have not reached the server — tap to try again' : 'فيه صفوف لسه ما وصلتش للسيرفر — دوس تحاول تاني';
  const retry = async () => {
    const r = await syncNow({ force: true });
    await paintStripSync();
    toast(
      r && r.error
        ? getLang() === 'en' ? 'Still not synced — try when the signal is back' : 'لسه مش متزامن — جرّب لما النت يرجع'
        : getLang() === 'en' ? 'Synced' : 'تمام، اتزامن',
      r && r.error ? 'err' : 'ok',
    );
  };
  el.onclick = retry;
  el.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') retry();
  };
}

// The strip has to follow the connection itself, not only a sync result: a phone
// that loses signal on the boat may not have tried to sync yet, and it still has
// to say so on whatever screen is open.
window.addEventListener('online', () => paintStripSync());
window.addEventListener('offline', () => paintStripSync());
// The strip follows the queue by itself: a row written a second ago is waiting
// before the next sync tick, and the dot has to say so without waiting for one.
// One indexed read every few seconds is nothing next to a sync request.
setInterval(() => paintStripSync(), 4000);

function paintSync() {
  paintStripSync();
  if ((location.hash || '#/home').split('?')[0] !== '#/home') return;
  const scr = document.querySelector('#app .screen');
  if (!scr) return;
  const noteBox = document.getElementById('sync-note');
  if (noteBox) noteBox.innerHTML = syncNote();
  const rows = [...scr.querySelectorAll('.sync-row')];
  const html = syncLine();
  if (!html) {
    rows.forEach((n) => n.remove());
    return;
  }
  if (rows.length) {
    rows[0].outerHTML = html;
    rows.slice(1).forEach((n) => n.remove());
  } else {
    scr.insertAdjacentHTML('beforeend', html);
  }
  const btn = document.querySelector('#sync-now');
  if (btn)
    btn.onclick = async () => {
      const r = await syncNow({ force: true });
      toast(
        r.error ? 'المزامنة فشلت' : r.offline ? 'مفيش نت' : `تم (${r.pushed || 0}↑ ${r.pulled || 0}↓)`,
        r.error ? 'err' : 'ok',
      );
      await reload();
      renderHome();
    };
}

function renderHome() {
  if (!state.account) return renderLogin();
  const mine = visibleBookings();
  // A cancelled guest is not on the boat and his money is not in the day: the
  // counts on this card have to say the same thing the revenue already does.
  const today = mine.filter((b) => b.tripDate === todayISO() && !b.cancelled);
  // His own figures, for the band under the list: his trips, his guests, his
  // money. Nothing of anybody else's work is in those three numbers.
  const myTrips = groupTrips(today);
  // The trips on the card are the whole centre's, not one seller's: a seller
  // opening the app in the morning read «مفيش رحلات» while three boats were
  // going out and his colleagues had sold onto all of them. What he sees of
  // other people's tickets is the head count on the boat — no money, no names.
  const allToday = state.bookings.filter((b) => b.tripDate === todayISO() && !b.cancelled);
  const trips = groupTrips(allToday);
  // The boats that go out today are also the schedule's, before anyone has sold
  // a seat on them.
  for (const e of scheduleOn(todayISO())) {
    if (!e || !e.tripName) continue;
    if (trips.some((x) => x.tripName === e.tripName && x.boatName === e.boatName)) continue;
    const snorkel = tripIsSnorkel(e.tripName);
    trips.push({ tripName: e.tripName, boatName: e.boatName, count: 0, heads: 0, dive: !snorkel, snorkel });
  }
  // The same head count the day sheet and the coast guard's notice print, so the
  // number on the phone and the number on the paper are one number.
  const guests = sum(today, (b) => headsOf(b));
  // Revenue is counted in the money the guest actually paid: one figure per
  // currency on today's bookings. Nothing is converted here, so the card can
  // never show one number that is really two currencies added together.
  // Cash basis: the count above is today's trips, the money beside it is money
  // that came in today — including a remainder paid today on a ticket written
  // last week. Two different bases, each on its own line, so the drawer and the
  // boat list can both be true at once.
  const rev = cashOn(todayISO(), isSeller() ? state.account && state.account.id : null);
  const revFigs = rev.length ? rev : [{ cur: currency(), total: 0, count: 0 }];

  // His own job first. Everything he already had is still here, under a second
  // heading, so nothing has to be hunted for and nothing was taken away.
  const job = [];
  // What today actually needs, not a second copy of the tool list.
  const cancelAsks = state.bookings.filter((b) => b.cancelAsk && !b.cancelled);
  const priceAsks = state.bookings.filter((b) => b.priceAsk && !b.cancelled);
  const owedToday = moneyTotals(dueOf(today), 'amountPaid');
  // «حجز جديد» is the big button under the trip list, so it is not repeated
  // here, and «مسح QR للصعود» is here and not in the row below.
  // What is still owed, with a count only when somebody owes something, and
  // one search that reaches tickets from any month.
  const owedCount = owedBookings().length;
  // A seller closes his own day, so his row carries تقفيل اليوم like the
  // manager's. البوت لست is not repeated here: his nav tab already opens it.
  if (isSeller())
    job.push(
      ['#/close', ' ' + t('تقفيل اليوم')],
      ['#/closes', ' ' + t('سجل تقفيل الأيام')],
      ['#/scan', ' مسح QR للصعود'],
      ['#/mysales', ' مبيعاتي الشهرية'],
    );
  if (isSeller() || isManager()) job.push([`#/owed`, ` ${t('الباقي')}${owedCount ? ` (${owedCount})` : ''}`], ['#/search', ` ${t('دوّر على تكت')}`]);
  if (isAssistant())
    job.push(
      ['#/reception', ' ' + t('ورقة الرسابشن')],
      ['#/list', ' ' + t('الحجوزات')],
      ['#/scan', ' ' + t('تسجيل وصول الضيف')],
      ['#/notify', ' ' + t('إشعار CDWS')],
    );
  if (isManager()) {
    if (cancelAsks.length) job.push([`#/list?cancels=1`, ` طلبات الإلغاء (${cancelAsks.length})`]);
    if (priceAsks.length) job.push([`#/list?price=1`, ` طلبات تعديل السعر (${priceAsks.length})`]);
    const noShows = state.bookings.filter((b) => b.noShow).length;
    if (noShows) job.push([`#/noshow`, ` ${t('اللي مجاش')} (${noShows})`]);
    job.push(['#/close', ' ' + t('تقفيل اليوم')]);
    if (trips.length) job.push(['#/schedule', ` رحلات النهارده (${trips.length})`]);
    if (!job.length) job.push(['#/manager', ' لوحة المدير']);
  }
  const quick = [];
  // The scan and the Excel file are the manager's here: the seller reaches the
  // scan from his own row above, and he has no Excel export at all.
  if (isManager()) quick.push(['#/new', ' مسح باسبور — تكت جديد'], ['#/scan', ' مسح QR للصعود'], ['#/excel', ' تصدير Excel']);
  if (isManager()) {
    // No «لوحة المدير» chip: the التقارير tab under his thumb opens the same
    // screen, and two doors to one room read as two different rooms.
    quick.push(['#/today', ' تكتات النهاردة'], ['#/report', ' تقرير مبيعات'], ['#/sellers', ' الحسابات'], ['#/lists', ' القوائم'], ['#/notify', ' إشعار CDWS']);
  }

  // The day's numbers live on the manager's dashboard, not here: this screen is
  // the work in front of him — which trips go out, and what he has to do about
  // them. Two copies of the same figure on two screens read like two sources.
  page(
    `<h2 class="section">رحلات النهارده</h2>
    <div class="trip-card">
      ${trips.length
        ? trips
            .map(
              (tr) => `<button class="trip-row" data-trip="${esc(tr.tripName)}" data-boat="${esc(tr.boatName)}">
                <span class="trip-main">
                  <span class="trip-name">${esc(tr.tripName || '—')}</span>
                  <span class="trip-boat">${esc(t('مركب'))} ${esc(boatPair(tr.boatName) || '—')}</span>
                </span>
                <span class="trip-meta">
                  ${tr.dive ? '<span class="pill dive">غوص</span>' : ''}
                  ${tr.snorkel ? '<span class="pill snorkel">سنوركل</span>' : ''}
                  <span class="pill count">${esc(countPhrase(tr.heads || 0, 'guest'))}</span>
                </span>
              </button>`,
            )
            .join('')
        : '<div class="empty">مفيش رحلات متسجلة النهاردة</div>'}
    </div>
    <div id="sync-note">${syncNote()}</div>
    ${isSeller() ? `<div class="stat-grid home-band">
      <div class="stat">${statCard(myTrips.length, 'trip')}</div>
      <div class="stat">${statCard(guests, 'guest')}</div>
      <div class="stat rev money inrow"><b class="rev-figs">${revFigs.map((r) => `<span class="nw">${esc(money(r.total, r.cur))}</span>`).join('')}</b><span>${esc(t('محصّل النهاردة'))}</span></div>
    </div>${(() => {
      // The number he is asked for at the end of the day: what is in his hand
      // right now, on any ticket, after anything he gave back.
      const drawer = cashToday(state.account && state.account.id);
      if (!drawer.length) return '';
      return `<div class="home-cash"><span>هتسلّم النهاردة</span><b dir="ltr">${drawer
        .map((r) => `<span class="nw">${esc(money(r.total, r.cur))}</span>`)
        .join(' · ')}</b></div>`;
    })()}` : ''}
    ${isAssistant() ? `<button class="primary" data-go="#/reception">${esc(t('ورقة الرسابشن والطباعة'))}</button>` : ''}
    ${isManager() ? `<div class="stat-grid home-band">
      <div class="stat">${statCard(trips.length, 'trip')}</div>
      <div class="stat">${statCard(guests, 'guest')}</div>
      <div class="stat rev money inrow"><b class="rev-figs">${revFigs.map((r) => `<span class="nw">${esc(money(r.total, r.cur))}</span>`).join('')}</b><span>${esc(t('محصّل النهاردة'))}</span></div>
    </div>` : ''}
    <p class="hint center">${esc(t('الرحلة كاملة: مسح ← رحلة ← تكت ← ورقتين'))}</p>
    ${job.length ? `<h2 class="section">شغلك النهارده</h2>
    <div class="quick-row job-row">${job.map(([go, label]) => `<button class="quick job" data-go="${go}"${licenceStops(go)}>${label}</button>`).join('')}</div>` : ''}
    ${quick.length ? `<h2 class="section">كل حاجة</h2>
    <div class="quick-row">${quick.map(([go, label]) => `<button class="quick" data-go="${go}"${licenceStops(go)}>${label}</button>`).join('')}</div>` : ''}
    ${managerNotOnServer() ? `<div class="warn">حسابك لسه موصلش للسيرفر، فالتليفونات التانية مش هتلاقي اسمك.
      <button class="chip-btn" id="push-again">حاول تاني</button></div>` : ''}
    <div class="btn-row"><button class="ghost" id="home-out">تسجيل الخروج من ${esc(state.account.name)}</button></div>`,
    { active: 'home', action: { go: '#/settings', icon: icon('gear'), label: 'الإعدادات' } },
  );
  paintSync();

  const outBtn = $('#home-out');
  if (outBtn)
    outBtn.onclick = async () => {
      await meta.set('session', null);
      state.account = null;
      setSession(null);
      location.hash = '#/login';
    };
  const again = $('#push-again');
  if (again)
    again.onclick = async () => {
      await flushVerifiers();
      await reload();
      renderHome();
      toast(managerNotOnServer() ? 'لسه موصلش — جرّب تاني بعد شوية' : 'حسابك بقى على السيرفر', managerNotOnServer() ? 'err' : 'ok');
    };
  for (const row of $$('.trip-row')) {
    row.onclick = () => {
      state.listPrefilter = { date: todayISO(), trip: row.dataset.trip, boat: row.dataset.boat };
      location.hash = '#/list';
    };
  }
}

function bookingRow(b, { withSeller = false } = {}) {
  const cancelBtns =
    isManager() && b.cancelAsk && !b.cancelled
      ? `<span class="row-cancel"><button class="chip-btn" data-cancel-ok="${esc(b.id)}">موافقة</button><button class="chip-btn" data-cancel-no="${esc(b.id)}">رفض</button></span>`
      : '';
  const amount =
    showMoney() && (isManager() || canEdit(b))
      ? `<span class="row-amount${b.cancelled ? ' cancelled' : ''}">${esc(money(b.amountPaid, b.currency))}</span>`
      : '';
  // Who still owes: the same two numbers the ticket prints, nothing new.
  // A written-off balance is not owed. The ticket row said «عليه باقي €40» after
  // the write-off while the owed screen and the day close both said nothing was
  // owed, and two screens disagreeing about the same €40 is what he spots first.
  const dueNow = b.writtenOff ? 0 : Number(b.price || 0) - Number(b.amountPaid || 0);
  const owes =
    !b.cancelled && dueNow > 0
      ? `<span class="chip warn">${esc(t('عليه باقي'))} ${esc(money(dueNow, b.currency))}</span>`
      : b.noShow
        ? `<span class="chip">${esc(t('مجاش'))}</span>`
        : '';
  // Three states he reads at a glance: paid, still owes, cancelled. Colour and
  // a word together, because colour alone says nothing to a colour-blind eye
  // and nothing at all in a black-and-white print.
  // A written-off balance is its own state: the guest never paid the rest and
  // the centre decided not to collect it, so «Paid» on his row is a lie the desk
  // reads every time it opens the list.
  const st = b.cancelled ? 'cancelled' : b.writtenOff ? 'written' : dueNow > 0 ? 'due' : 'paid';
  const stChip =
    st === 'cancelled'
      ? `<span class="chip st-chip off">${esc(t('ملغي'))}</span>`
      : st === 'written'
        ? `<span class="chip st-chip">${esc(t('مشطوب'))}</span>`
        : st === 'due'
          ? `<span class="chip st-chip warn">${esc(t('ناقص'))}</span>`
          : `<span class="chip st-chip ok">${esc(t('مدفوع'))}</span>`;
  return `<a class="row stack st-${st}" href="#/booking/${esc(b.id)}">
    <span class="row-main">
      <span class="row-title">${esc(partyLabel(b))}${partySize(b) > 1 ? ` <span class="chip">${countPhrase(partySize(b), 'guest')}</span>` : ''} ${stChip}</span>
      <span class="row-sub serial-line" dir="ltr">${esc(b.serial)}</span>
      <span class="row-sub">${esc(b.tripName || '—')} · ${esc(boatPair(b.boatName) || '—')} · ${esc(t('غرفة'))} ${esc(b.room || '—')}${b.cancelAsk && !b.cancelled ? ` · <span class="chip">${esc(t('طلب إلغاء'))}</span>` : ''}</span>
      <span class="row-sub">${esc(b.hotel || '—')}${withSeller && b.sellerName ? ' · ' + esc(b.sellerName) : ''}${owes ? ' ' + owes : ''}</span>
    </span>
    ${amount}
    ${cancelBtns}
  </a>`;
}

// Approving or refusing a cancellation from the list, without opening the
// booking first: the queue the manager's home points at.
function bindCancelQueue(root = $('#app')) {
  for (const btn of root.querySelectorAll('[data-cancel-ok]')) {
    btn.onclick = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bk = state.bookings.find((x) => x.id === btn.dataset.cancelOk);
      if (!bk || !isManager()) return;
      if (isPastBooking(bk)) return toast(t('التكت ده فات — الإلغاء مقفول'), 'err');
      const go = await askOk({ title: 'إلغاء الحجز', body: `${bk.firstName || ''} ${bk.lastName || ''}`, ok: 'أيوه، الغيه' });
      if (!go) return;
      const ask = bk.cancelAsk || {};
      await patchBk(bk.id, {
        cancelled: {
          at: stampLocal(),
          byId: state.account.id,
          byName: state.account.name,
          reasonCode: ask.reasonCode || '',
          reasonLabel: ask.reasonLabel || '',
          reason: ask.reason || '',
        },
        cancelAsk: null,
      });
      await logEvent(`لغى حجز ${logWho(bk)}${ask.reasonLabel ? ` — ${ask.reasonLabel}` : ''}`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      toast('اتلغى');
      route(location.hash || '#/list');
    };
  }
  for (const btn of root.querySelectorAll('[data-cancel-no]')) {
    btn.onclick = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bk = state.bookings.find((x) => x.id === btn.dataset.cancelNo);
      if (!bk || !isManager()) return;
      await patchBk(bk.id, { cancelAsk: null });
      await logEvent(`رفض طلب إلغاء حجز ${logWho(bk)}`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      toast('اترفض');
      route(location.hash || '#/list');
    };
  }
}

// --- new booking, step 1: the passport ---------------------------------

function stepTabs(step) {
  const tab = (key, label, icon) =>
    `<button class="seg-item ${step === key ? 'on' : step === 'ticket' && key !== 'ticket' ? 'done' : ''}">${icon} ${label}</button>`;
  return `<div class="seg s3">
    ${tab('scan', 'مسح', '')}
    ${tab('trip', 'رحلة', '')}
    ${tab('ticket', 'تكت', '')}
  </div>`;
}

// The two prices on a trip. The seller sets them from the booking form, where
// he is standing when he needs them; the manager can reach the same sheet from
// the lists screen.
function tripPricesSheet(item, done) {
  if (!item) return;
  // The prices on a trip are the manager's, and this sheet writes them. The
  // seller's form no longer carries the link, but the function is the door that
  // has to be locked: a future screen that calls it must not be able to open it
  // either.
  if (!isManager()) {
    toast('أسعار الرحلات عند المدير', 'warn');
    return;
  }
  const cur = item.currency || currency();
  const s = sheet(`<div class="pad form">
    <h3>أسعار ${esc(item.name)}</h3>
    <label>${esc(t('سعر الكبير'))}<input id="tp-price" type="number" step="0.01" value="${item.price == null ? '' : esc(String(item.price))}"></label>
    <label>${esc(t('سعر الطفل'))}<input id="tp-child" type="number" step="0.01" value="${item.priceChild == null ? '' : esc(String(item.priceChild))}" placeholder="زي الكبير"></label>
    <label>${esc(t('سعر الرضيع'))}<input id="tp-infant" type="number" step="0.01" value="${item.priceInfant == null ? '' : esc(String(item.priceInfant))}" placeholder="فاضي = ببلاش"></label>
    <label>العملة<select id="tp-cur">${['EUR', 'USD', 'EGP']
      .map((c) => `<option value="${c}" ${cur === c ? 'selected' : ''}>${c}</option>`)
      .join('')}</select></label>
    <label class="check"><input type="checkbox" id="tp-fixed" ${item.fixed ? 'checked' : ''}><span>سعر ثابت — البائع مايغيّروش، وأي سعر تاني محتاج موافقة المدير</span></label>
    <button class="primary" id="tp-save">احفظ</button>
  </div>`);
  $('#tp-save', s.el).onclick = async () => {
    const price = String($('#tp-price', s.el).value || '').trim();
    const child = String($('#tp-child', s.el).value || '').trim();
    const infant = String($('#tp-infant', s.el).value || '').trim();
    const c = $('#tp-cur', s.el).value;
    const fixed = !!($('#tp-fixed', s.el) && $('#tp-fixed', s.el).checked);
    const patch = {
      price: price === '' ? null : Number(price),
      priceChild: child === '' ? null : Number(child),
      // An infant takes a place on the boat, so it can carry a price of its own.
      // Empty is what the app did before there was a field at all: the infant is
      // free, and no trip that already exists changes when this ships.
      priceInfant: infant === '' ? null : Number(infant),
      currency: c,
      // A fixed price is the manager's number: from now on the ticket takes it
      // and a seller who needs another one asks for it.
      fixed: fixed && price !== '',
    };
    await store.patch('list', item.id, patch);
    await logEvent(
      `غيّر أسعار ${item.name}: كبير ${price === '' ? 'بدون' : money(Number(price), c)}${
        child === '' ? '' : ` · طفل ${money(Number(child), c)}`
      }${infant === '' ? '' : ` · رضيع ${money(Number(infant), c)}`}${fixed && price !== '' ? ' · سعر ثابت' : ''}`,
      { kind: 'list', targetId: item.id },
    );
    await reload();
    syncNow();
    s.close();
    toast('اتحفظت');
    if (typeof done === 'function') done(patch);
  };
}

// Adult or child: the trip carries both prices and the switch fills the price
// field from the one he picked. He can still type over it.
document.addEventListener('click', (e) => {
  const pricesBtn = e.target.closest && e.target.closest('#trip-prices-btn');
  if (pricesBtn) {
    if (!isManager()) return;
    const form = document.getElementById('trip-form');
    if (!form) return;
    const sel = form.querySelector('[name="tripName"]');
    const trip = state.lists.find((l) => l.type === 'trip' && l.name === (sel && sel.value));
    if (!trip) return toast('اختار الرحلة الأول', 'err');
    tripPricesSheet(trip, (patch) => {
      const kindEl = form.querySelector('#pax-type-input');
      const priceEl = form.querySelector('[name="price"]');
      const val = (kindEl && kindEl.value) === 'child' ? patch.priceChild : patch.price;
      if (priceEl && val != null && val !== '') priceEl.value = String(val);
    });
    return;
  }
  const btn = e.target.closest && e.target.closest('#pax-type [data-pax]');
  if (!btn) return;
  const form = document.getElementById('trip-form');
  if (!form) return;
  const kind = btn.dataset.pax;
  for (const b of form.querySelectorAll('#pax-type [data-pax]')) b.classList.toggle('on', b === btn);
  const hidden = form.querySelector('#pax-type-input');
  if (hidden) {
    hidden.value = kind;
    // A hidden input fires nothing of its own: the draft would keep the old
    // choice, and reopening the ticket would put the price back on the adult.
    hidden.dispatchEvent(new Event('input', { bubbles: true }));
    hidden.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // The price is the trip's two prices times the party, worked out in paintPay
  // from the trip and this switch. Nothing here writes the box directly: that
  // put the single child price on a two-head ticket and made the app's own sum
  // look like a number the seller had typed.
});

function renderNew() {
  if (!canSell()) return goHome();
  state.draft = null;
  page(
    `${stepTabs('scan')}
    <div class="capture-box">
      <div class="cap-hint"><span class="cap-icon"></span>وجّه الباسبور داخل الإطار<br>القراءة من سطرين الـ MRZ</div>
    </div>
    <button class="cyan" id="cam-btn"> تصوير الباسبور</button>
    <div class="link-row">
      <button class="link" id="file-btn">أو صورة من الجهاز</button>
      <span class="link-sep" aria-hidden="true">·</span>
      <button class="link" id="nid-btn">بطاقة رقم قومي</button>
    </div>
    <button class="ghost" id="no-pp-btn">مش معاه باسبور</button>
    <div id="draft-note"></div>
    <input type="file" id="file-input" accept="image/*" hidden>`,
    { active: 'new', back: '#/home' },
  );

  $('#cam-btn').onclick = openCamera;
  $('#file-btn').onclick = () => $('#file-input').click();
  $('#file-input').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (readInFlight) return; // a second tap while a read is running changes nothing
    await runRead((onProgress) => scanner.readImage(file, onProgress));
  };
  // A draft from an earlier visit is offered, never forced: he can carry on
  // with it or throw it away from here, so a stale one cannot sit in the way of
  // a fresh ticket.
  readDraft().then((d) => {
    const box = $('#draft-note');
    if (!box || !d || !d.v) return;
    const who = [d.v.firstName, d.v.lastName].filter(Boolean).join(' ').trim();
    box.innerHTML = `<div class="card draft-note"><div>فيه مسودة محفوظة${who ? ` لـ ${esc(who)}` : ''} — ${esc(
      d.v.tripDate ? fmtDate(d.v.tripDate) : '',
    )}</div>
      <div class="btn-row"><button class="chip-btn" id="draft-go">كمّل المسودة</button>
      <button class="chip-btn" id="draft-bin">امسحها</button></div></div>`;
    const go = $('#draft-go');
    if (go)
      go.onclick = () => {
        state.draft = d.passport || { noPassport: true, namesVerified: false };
        // The one door the draft is allowed through, and it carries the values
        // with it: the session is seeded from the stored draft, so the screen
        // fills from what he left behind rather than from an empty form.
        state.continueDraft = true;
        state.tripDraft = (d && d.v) || null;
        location.hash = '#/trip';
      };
    const bin = $('#draft-bin');
    if (bin)
      bin.onclick = async () => {
        await dropDraft();
        box.innerHTML = '';
        toast('المسودة اتمسحت');
      };
  });
  // A quiet way in for the passport he has to type: the two MRZ lines by hand.
  // It is a link under the buttons, not a third button beside them.
  $('#nid-btn').onclick = nationalIdSheet;
  $('#no-pp-btn').onclick = () => {
    state.scan = null;
    state.continueDraft = false;
    state.tripDraft = null;
    state.draft = { noPassport: true, namesVerified: false };
    location.hash = '#/trip';
  };
}

function stepText(s) {
  const map = {
    'loading-engine': 'تحميل قارئ الباسبور…',
    'reading:band': 'قراءة سطر الباسبور…',
    'reading:lower-half': 'قراءة تانية…',
    'reading:bottom-third': 'قراءة تالتة…',
    'reading:bottom-fifth': 'قراءة رابعة…',
    'reading:sweep-70': 'قراءة خامسة…',
    'reading:sweep-82': 'قراءة سادسة…',
    'reading:tilt': 'قراءة بميل بسيط…',
  };
  return map[s] || 'جارٍ القراءة…';
}

// One read at a time. A second tap on the camera or the file picker while a
// read is running is ignored instead of starting a second read over the top of
// the first, and the busy overlay is cleared on every exit path.
let readInFlight = false;

async function runRead(reader) {
  if (readInFlight) return null;
  readInFlight = true;
  const handle = busy('تحميل قارئ الباسبور…');
  try {
    const out = await reader((st) => handle.text(stepText(st)));
    handle.done();
    if (out && out.fields) {
      // The passport image never leaves the reader: the canvas is dropped here,
      // before anything is kept, and only the parsed fields go on.
      const { image, ...fields } = out;
      if (image) {
        image.width = 0;
        image.height = 0;
      }
      state.scan = { ...fields, source: out.source || 'ocr', at: new Date().toISOString() };
      location.hash = '#/review';
      return out;
    }
    sheet(`<div class="pad">
        <h3>مقدرتش أقرأ الباسبور</h3>
        <p class="muted">جرّب تاني وإيدك ثابتة، والنور على السطرين اللي تحت. أو صوّر الباسبور من الجهاز، أو اكتب رقم البطاقة القومي.</p>
        <button class="primary" data-close>تمام</button>
      </div>`);
    return null;
  } catch (e) {
    toast('حصل خطأ في القراءة: ' + (e.message || e), 'err');
    return null;
  } finally {
    handle.done();
    readInFlight = false;
  }
}

async function openCamera() {
  const s = sheet(`<div class="cam-wrap" id="cam-wrap">
      <video id="cam" playsinline autoplay muted></video>
      <div class="cam-guide" id="cam-guide"></div>
      <div class="cam-hint">خلّي السطرين اللي تحت الباسبور جوه الإطار</div>
      <div class="cam-actions">
        <button class="ghost" data-close>إلغاء</button>
        <button class="primary" id="shoot">التقط</button>
      </div>
    </div>`);
  const video = $('#cam', s.el);
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
  } catch (e) {
    s.close();
    return toast('الكاميرا مش متاحة — استخدم صورة من الجهاز', 'err');
  }
  video.srcObject = stream;
  await video.play();
  const wrap = $('#cam-wrap', s.el);
  const ratio = video.videoWidth / video.videoHeight;
  wrap.style.aspectRatio = String(ratio);
  // The frame sits at the top of the picture, where his eye is when the phone is
  // held over a passport lying on the table: he lines the MRZ band up with it
  // instead of reaching for the middle of the screen.
  const guide = { left: 0.03, top: 0.04, width: 0.94, height: 0.34 };
  const g = $('#cam-guide', s.el);
  g.style.left = guide.left * 100 + '%';
  g.style.top = guide.top * 100 + '%';
  g.style.width = guide.width * 100 + '%';
  g.style.height = guide.height * 100 + '%';
  const stop = () => stream.getTracks().forEach((t) => t.stop());
  s.el.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === s.el) stop();
  });
  const shoot = $('#shoot', s.el);
  shoot.onclick = async () => {
    if (readInFlight || shoot.disabled) return;
    shoot.disabled = true;
    await runRead(async () => {
      const r = await scanner.readFrame(video, guide);
      return { ...r, source: 'camera' };
    });
    stop();
    s.close();
  };
}

// Typing by hand is one route. The two MRZ lines are offered inside it as the
// faster way to fill the fields, not as a third option beside the camera.
// --- the Egyptian national ID ------------------------------------------
//
// Fourteen digits carry the birth date, the sex and the governorate, and they
// are the number the guest is checked against at the gangway. The seller types
// them, the app reads what it can from them, and the digits go on the ticket
// where a passport number would sit — a boat list with an empty passport column
// tells the boat master nothing.
const NID_GOV = {
  '01': 'القاهرة', '02': 'الإسكندرية', '03': 'بورسعيد', '04': 'السويس', '11': 'دمياط', '12': 'الدقهلية',
  '13': 'الشرقية', '14': 'القليوبية', '15': 'كفر الشيخ', '16': 'الغربية', '17': 'المنوفية', '18': 'البحيرة',
  '19': 'الإسماعيلية', '21': 'الجيزة', '22': 'بني سويف', '23': 'الفيوم', '24': 'المنيا', '25': 'أسيوط',
  '26': 'سوهاج', '27': 'قنا', '28': 'أسوان', '29': 'الأقصر', '31': 'البحر الأحمر', '32': 'الوادي الجديد',
  '33': 'مطروح', '34': 'شمال سيناء', '35': 'جنوب سيناء', '88': 'خارج مصر',
};

// What the fourteen digits say, or exactly what is wrong with them. Nothing is
// guessed: digits that do not make a real date are refused with the reason,
// never written into a ticket.
function readNationalId(raw) {
  const digits = String(raw || '').replace(/\s+/g, '');
  if (!digits) return { error: 'اكتب الـ14 رقم' };
  if (!/^\d+$/.test(digits)) return { error: 'الأرقام بس — شيل أي حرف أو مسافة أو شرطة' };
  if (digits.length !== 14) return { error: `الرقم لازم 14 خانة — ده ${digits.length}` };
  const c = digits[0];
  if (c !== '2' && c !== '3') return { error: 'أول رقم لازم 2 (مواليد 1900) أو 3 (مواليد 2000)' };
  const yy = Number(digits.slice(1, 3));
  const mm = Number(digits.slice(3, 5));
  const dd = Number(digits.slice(5, 7));
  const year = (c === '2' ? 1900 : 2000) + yy;
  if (mm < 1 || mm > 12) return { error: `الشهر في الرقم (${String(mm).padStart(2, '0')}) مش شهر حقيقي` };
  const days = new Date(year, mm, 0).getDate();
  if (dd < 1 || dd > days) return { error: `اليوم في الرقم (${String(dd).padStart(2, '0')}) مش يوم في الشهر ده` };
  const dob = `${year}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  if (dob > todayISO()) return { error: `تاريخ الميلاد في الرقم (${dob}) في المستقبل` };
  const sex = Number(digits[12]) % 2 === 1 ? 'M' : 'F';
  const gov = NID_GOV[digits.slice(7, 9)] || '';
  return { ok: true, digits, dob, sex, gov };
}

function nationalIdSheet() {
  const s = sheet(`<div class="pad form">
    <h3>بطاقة رقم قومي</h3>
    <p class="muted">اكتب الـ14 رقم اللي على البطاقة. التطبيق بياخد منهم تاريخ الميلاد والنوع، وبيحط الرقم مكان رقم الباسبور على التكت والبوت لست.</p>
    <label>الرقم القومي<input id="nid-input" dir="ltr" inputmode="numeric" maxlength="14" autocomplete="off" placeholder="3xxxxxxxxxxxxx"></label>
    <div id="nid-out" class="check-out"></div>
    <button class="primary" id="nid-go">التالي — الاسم والتكت</button>
    <button class="ghost" data-close>إلغاء</button>
  </div>`);
  const input = $('#nid-input', s.el);
  const out = $('#nid-out', s.el);
  const show = () => {
    const r = readNationalId(input.value);
    if (r.error) {
      out.innerHTML = `<div class="err">${esc(r.error)}</div>`;
      return null;
    }
    const sexAr = r.sex === 'M' ? 'ذكر' : 'أنثى';
    out.innerHTML = `<div class="ok-line">تاريخ الميلاد ${esc(fmtDate(r.dob))} · ${sexAr}${r.gov ? ' · ' + esc(r.gov) : ''}</div>`;
    return r;
  };
  input.oninput = () => {
    input.value = String(input.value || '').replace(/[^0-9]/g, '').slice(0, 14);
    show();
  };
  $('#nid-go', s.el).onclick = () => {
    const r = show();
    if (!r) return;
    state.scan = {
      source: 'nid',
      idCard: true,
      gov: r.gov,
      // Same shape a passport read produces, so the review screen, the ticket
      // and the boat list need no second code path. The name is the one thing
      // fourteen digits cannot carry: the seller types it on the next screen.
      fields: {
        firstName: '',
        lastName: '',
        dob: r.dob,
        sex: r.sex,
        nationality: 'EGY',
        issuingCountry: 'EGY',
        passportNumber: r.digits,
        passportExpiry: '',
      },
      at: new Date().toISOString(),
    };
    s.close();
    location.hash = '#/review';
  };
}

function fieldFailures(check) {
  if (!check || check.error) return ['mrz'];
  const map = { docNumber: 'passportNumber', dob: 'dob', expiry: 'passportExpiry', personal: 'personal', composite: 'composite' };
  return Object.entries(map)
    .filter(([k]) => check[k] === false)
    .map(([, v]) => v);
}

function fieldLabel(f) {
  return (
    {
      passportNumber: 'رقم الباسبور',
      dob: 'تاريخ الميلاد',
      passportExpiry: 'تاريخ انتهاء الباسبور',
      personal: 'الرقم الشخصي',
      composite: 'الرقم الشامل',
      mrz: 'السطور',
      lastName: 'اسم العائلة',
      firstName: 'الاسم الأول',
      tripDate: 'التاريخ',
      tripName: 'الرحلة',
      boatName: 'المركب',
      hotel: 'الفندق',
      room: 'رقم الغرفة',
      price: 'السعر',
      certLevel: 'مستوى الشهادة',
      certOrg: 'جهة إصدار الشهادة',
    }[f] || f
  );
}

// --- new booking, step 1 continued: review the read --------------------

function renderReview() {
  const scan = state.scan;
  if (!scan) return (location.hash = '#/new');
  const f = scan.fields;
  const sourceLabel = scan.source === 'typed' ? 'كتبتها بنفسك' : scan.source === 'nid' ? 'من البطاقة' : scan.source === 'camera' ? 'من الكاميرا' : 'من صورة';
  const sourceEn = scan.source === 'typed' ? 'typed by hand' : scan.source === 'nid' ? 'the national ID card' : scan.source === 'camera' ? 'the camera' : 'a photo';
  const readLine = () =>
    getLang() === 'en'
      ? `Read from ${sourceEn}. Check the fields, then go on.`
      : `القراءة ${sourceLabel} — راجع الخانات قبل ما تكمّل.`;
  // A field the read left empty is the only thing worth pointing at. No check
  // digits, no red, nothing to tick: the seller's eyes on the photo are the
  // check, and the ticket simply cannot be made without a name and a number.
  const unread = [
    ['firstName', 'الاسم الأول', f.firstName],
    ['lastName', 'اسم العائلة', f.lastName],
    ['passportNumber', 'رقم الباسبور', f.passportNumber],
    ['dob', 'تاريخ الميلاد', f.dob],
  ].filter(([, , v]) => !String(v || '').trim()).map(([, label]) => label);
  // The check digits the parser computes were being thrown away, so a wrong
  // document-number digit or a bad composite reached the ticket with no sign of
  // it. They are shown here, and the seller has to look at the passport and say
  // so before the ticket can be made.
  const ck = scan.check || {};
  const failed = [];
  if (ck.docNumber === false) failed.push('رقم الباسبور');
  if (ck.dob === false) failed.push('تاريخ الميلاد');
  if (ck.expiry === false) failed.push('تاريخ الانتهاء');
  if (ck.composite === false) failed.push('السطر كله');
  if (scan.docFiller) failed.push('رقم الباسبور (فيه علامة <)');
  const expirySoon = (() => {
    const e = String(f.expiry || f.passportExpiry || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e)) return '';
    const today = todayISO();
    if (e < today) return 'expired';
    const soon = new Date();
    soon.setMonth(soon.getMonth() + 6);
    const iso = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, '0')}-${String(soon.getDate()).padStart(2, '0')}`;
    return e < iso ? 'soon' : '';
  })();
  const failedLine = () =>
    getLang() === 'en'
      ? `The read does not agree with the check digit on: ${failed.map((x) => t(x)).join(', ')}. Type it from the passport.`
      : `القراءة مش متطابقة مع خانة التحقق في: ${failed.join('، ')} — اكتبها من الباسبور.`;
  // The card carries no name, so on the national-ID path the line must not send
  // the seller to a passport he was never given.
  const unreadSrc = scan.idCard
    ? getLang() === 'en' ? 'the card' : 'البطاقة'
    : getLang() === 'en' ? 'the photo' : 'الصورة';
  const unreadLine = () =>
    getLang() === 'en'
      ? `Not read from ${unreadSrc}: ${unread.map((x) => t(x)).join(', ')}. Type it from the ${unreadSrc}.`
      : `مقروءش من ${unreadSrc}: ${unread.join('، ')} — اكتبها من ${unreadSrc}.`;

  page(
    `${stepTabs('scan')}
    ${scan.namesMissing ? '<div class="warn">السطر الأول (الأسماء) مقروءش — اكتب الاسم الأول والأخير من الباسبور.</div>' : ''}
    ${failed.length ? `<div class="warn">${esc(failedLine())}</div>` : ''}
    ${expirySoon === 'expired' ? '<div class="warn">الباسبور ده منتهي — مش المفروض يتقبل. راجعه قبل ما تكمّل.</div>' : ''}
    ${expirySoon === 'soon' ? '<div class="warn">الباسبور بينتهي خلال 6 شهور — راجع التاريخ مع الضيف.</div>' : ''}
    <form id="review-form" class="form" novalidate>
      <div class="card">
        <div class="field-grid">
          ${textField('firstName', 'الاسم الأول', f.firstName, { ltr: true, required: true })}
          ${textField('lastName', 'اسم العائلة', f.lastName, { ltr: true, required: true })}
          ${textField('dob', 'تاريخ الميلاد', f.dob, { type: 'date', required: true })}
          ${selectField('sex', 'النوع', f.sex, [['M', 'ذكر'], ['F', 'أنثى'], ['X', 'غير محدد']])}
          ${textField('nationality', 'الدولة (3 حروف)', f.nationality, { ltr: true, maxlength: 3 })}
          ${textField('passportNumber', scan.idCard ? 'رقم البطاقة (14 رقم)' : 'رقم الباسبور', f.passportNumber, { ltr: true, required: true })}
          ${textField('passportExpiry', 'ينتهي في', f.passportExpiry, { type: 'date' })}
          ${textField('issuingCountry', 'بلد الإصدار', f.issuingCountry, { ltr: true, maxlength: 3 })}
        </div>
        <div class="hint">${esc(readLine())}</div>
        ${unread.length ? `<div class="hint">${esc(unreadLine())}</div>` : ''}
        ${failed.length ? `<label class="check"><input type="checkbox" id="checked-pp"><span>راجعت ${esc(failed.join(' و '))} من الباسبور بنفسي</span></label>` : ''}
      </div>
      <button class="primary" type="submit">${
        state.attachTo && Date.now() - state.attachTo.at < 15 * 60 * 1000 ? 'احفظ الباسبور على الحجز' : 'التالي: الرحلة'
      }</button>
      <div id="review-err" class="hint"></div>
    </form>
    <div class="btn-row"><button class="ghost" id="rescan">${icon('scan')} صورة تانية</button></div>`,
    { active: 'new', back: '#/new' },
  );

  const form = $('#review-form');
  $('#rescan').onclick = () => {
    state.scan = null;
    location.hash = '#/new';
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(form).entries());
    // Only a missing name or number stops him: the check digits never do.
    const missing = [
      ['lastName', 'اسم العائلة'],
      ['firstName', 'الاسم الأول'],
      ['passportNumber', 'رقم الباسبور'],
      ['dob', 'تاريخ الميلاد'],
    ].filter(([k]) => !String(v[k] || '').trim()).map(([, label]) => label);
    // A read the check digits do not agree with is not a read until a person has
    // compared it with the passport.
    const tick = $('#checked-pp');
    if (failed.length && tick && !tick.checked) {
      const msg = getLang() === 'en' ? 'Tick the box to say you checked it against the passport.' : 'علّم على المربع إنك راجعت الرقم من الباسبور.';
      const box = $('#review-err');
      if (box) box.textContent = msg;
      toast(msg, 'err');
      return;
    }
    if (missing.length) {
      const need =
        getLang() === 'en'
          ? `Add ${missing.map((x) => t(x)).join(', ')} before you go on.`
          : `محتاج ${missing.join(' و ')} قبل ما تكمّل`;
      $('#review-err').textContent = need;
      toast(need);
      return;
    }
    const ticked = !!($('#checked-pp') && $('#checked-pp').checked);
    if (ticked && state.scan) state.scan = { ...state.scan, ppCheckedAt: new Date().toISOString() };
    const attach = state.attachTo && Date.now() - state.attachTo.at < 15 * 60 * 1000 ? state.attachTo : null;
    if (attach) {
      const bk = state.bookings.find((x) => x.id === attach.id);
      state.attachTo = null;
      if (bk) {
        const scanNow = state.scan || {};
        const merged = {
          ...bk,
          ...v,
          noPassport: false,
          mrzRaw: scanNow.raw || bk.mrzRaw || '',
          mrzDigits: scanNow.digits || bk.mrzDigits || null,
          check: scanNow.check || bk.check || null,
          ppCheckedAt: ticked ? new Date().toISOString() : bk.ppCheckedAt || null,
          source: scanNow.source || bk.source || 'typed',
        };
        delete merged.namesVerified;
        store
          .put('booking', merged, bk.id)
          .then(async () => {
            state.scan = null;
            await reload();
            syncNow();
            toast('الباسبور اتضاف على الحجز');
            location.hash = '#/booking/' + bk.id;
          })
          .catch((err) => {
            logError('attach passport', err, { bookingId: bk.id });
            const box = $('#review-err');
            if (box) box.innerHTML = '<div>مقدرتش أضيف الباسبور: ' + esc(err.message || err) + '</div>';
            toast('مقدرتش أضيف الباسبور', 'err');
          });
        return;
      }
    }
    state.continueDraft = false;
    state.tripDraft = null;
    state.draft = { ...v };
    location.hash = '#/trip';
  });
}

// A date field shows dd/mm/yyyy whatever the phone's locale is: the browser's
// own date input keeps the value (ISO) and the picker, and a plain echo over it
// shows the day first. The value never changes shape, so nothing downstream has
// to be converted.
function dateField(name, label, value, opts = {}) {
  return `<label class="${opts.span2 ? 'span2' : ''}">
    <span class="lbl-row">${esc(label)}</span>
    <span class="date-shell">
      <input name="${name}" type="date" value="${esc(value || '')}" ${opts.required ? 'required' : ''}>
      <span class="date-echo" dir="ltr">${esc(value ? fmtDate(value) : 'dd/mm/yyyy')}</span>
    </span>
    ${opts.hint ? `<span class="hint">${esc(opts.hint)}</span>` : ''}
  </label>`;
}

// A bare date field becomes the app's own: the shell carries the look and the
// echo shows dd/mm/yyyy, so no screen falls back to the browser's white box.
function upgradeDates(root = document) {
  for (const el of root.querySelectorAll('input[type="date"]')) {
    if (el.closest('.date-shell')) continue;
    const shell = document.createElement('span');
    shell.className = 'date-shell';
    const echo = document.createElement('span');
    echo.className = 'date-echo';
    echo.setAttribute('dir', 'ltr');
    el.parentNode.insertBefore(shell, el);
    shell.appendChild(el);
    shell.appendChild(echo);
  }
}

function bindDates(root = document) {
  for (const el of root.querySelectorAll('.date-shell input[type="date"]')) {
    const echo = el.parentElement.querySelector('.date-echo');
    const paint = () => {
      if (!echo) return;
      const v = el.value;
      echo.textContent = v ? fmtDate(v) : 'dd/mm/yyyy';
      echo.classList.toggle('empty', !v);
    };
    paint();
    el.addEventListener('change', paint);
    el.addEventListener('input', paint);
  }
}

// Search in this app does not care which alef, yaa or taa marbuta he typed.
// ا أ إ آ ٱ are one letter, ى and ي are one, ة and ه are one, the diacritics and
// the tatweel are dropped, and Latin is matched in lower case. Every picker's
// search runs its text through this, so no one field is stricter than another.
// A serial is thirteen characters with no break in it, so a person reads a
// piece of it and types that. Two serials are compared with everything that is
// not a letter or a digit taken out, on both sides: the whole thing, the date
// alone, or the last two digits all find the ticket.
function serialKey(v) {
  return String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// A date the way it is typed in Egypt, or the way a form writes it, or the way a
// serial carries it: 23/12/2026, 23-12-2026, 2026-12-23, 23122026.
function parseSearchDate(text) {
  const v = String(text || '').trim();
  let m = v.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
  if (m) {
    const d = Number(m[1]), mo = Number(m[2]);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return `${m[3]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  m = v.match(/^(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})$/);
  if (m) {
    const mo = Number(m[2]), d = Number(m[3]);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  m = v.match(/^(\d{2})(\d{2})(\d{4})$/);
  if (m) {
    const d = Number(m[1]), mo = Number(m[2]);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return `${m[3]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  return '';
}

function normSearch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/\s+/g, ' ')
    .trim();
}

// The nationality field: a picker, not a text box. A seller reads the code off
// the passport and can search it by the name he was told in either language, so
// "ger", "ألمان" and "DE" all land on Germany. What the record stores is the
// three-letter code, which is what the paper prints and what the dialling code
// is looked up by.
function countryControl({ name = '', dataF = '', value = '' } = {}) {
  const code = String(value || '').trim().toUpperCase();
  return `<div class="country-ctl">
    <button type="button" class="pick-field country-btn${code ? '' : ' pick-unset'}" data-cpick aria-haspopup="dialog">${code ? esc(countryLabel(code)) : 'اختار الدولة'}<span class="pick-caret">▾</span></button>
    <input type="hidden"${name ? ` name="${name}"` : ''}${dataF ? ` data-f="${dataF}"` : ''} value="${esc(code)}">
  </div>`;
}

function openCountryPicker(current, onPick) {
  // The same picker the hotel and the trip use: a full screen with the search
  // box under the thumb, the list taking the rest of the height, a tick on the
  // one that is already chosen and a way to clear it at the foot. One picker in
  // the app, not a different one for every field.
  const sh = sheet(
    `<div class="pick-full">
      <div class="pick-head"><b>${esc(t('الجنسية'))}</b><button class="link" type="button" data-close>${esc(t('إلغاء'))}</button></div>
      <div class="pick-search-wrap">
        <input id="c-search" class="pick-search" dir="auto" autocomplete="off" autocapitalize="words" placeholder="Germany / ألمانيا / DE / DEU">
      </div>
      <div class="hotel-list" id="c-list"></div>
      <div class="pick-foot"><button class="link" id="c-clear" type="button">${esc(t('مسح الدولة — بدون'))}</button></div>
    </div>`,
    { full: true },
  );
  const input = sh.el.querySelector('#c-search');
  const list = sh.el.querySelector('#c-list');
  const paint = () => {
    const q = normSearch(input.value);
    // A code typed exactly comes first, then the country whose English name
    // starts with what he typed, then anything that contains it in either
    // language: "ger" puts Germany above Algeria and Niger. Typing ا alone
    // brings every country whose Arabic name carries any alef.
    const rank = (c) => {
      if (c.a3.toLowerCase() === q || c.a2.toLowerCase() === q) return 0;
      if (normSearch(c.en).startsWith(q)) return 1;
      if (normSearch(c.ar).startsWith(q)) return 2;
      return 3;
    };
    const hits = !q
      ? COUNTRIES
      : COUNTRIES.filter((c) =>
          c.a2.toLowerCase() === q ||
          c.a3.toLowerCase() === q ||
          normSearch(c.en).includes(q) ||
          normSearch(c.ar).includes(q),
        ).sort((a, b) => rank(a) - rank(b));
    list.innerHTML =
      hits
        .map((c) => {
          const on = c.a3 === current;
          return `<button class="hotel-row${on ? ' on' : ''}" type="button" data-a3="${c.a3}">
            <b dir="auto">${esc(countryLabel(c.a3))}</b>${on ? '<span class="hr-tick">✓</span>' : ''}</button>`;
        })
        .join('') || `<div class="empty">${esc(t('مفيش دولة بالاسم ده — جرّب الاسم بالإنجليزي أو بكود الدولة.'))}</div>`;
  };
  input.addEventListener('input', paint);
  list.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a3]');
    if (!b) return;
    onPick(b.dataset.a3);
    sh.close();
  });
  sh.el.querySelector('#c-clear').onclick = () => {
    onPick('');
    sh.close();
  };
  paint();
  setTimeout(() => input.focus(), 80);
}

function bindCountryControls(root) {
  for (const btn of root.querySelectorAll('[data-cpick]')) {
    const ctl = btn.closest('.country-ctl');
    const hidden = ctl.querySelector('input');
    // The button draws its own label from the hidden field, so a draft that is
    // put back writes the field and calls this: the field then reads the
    // country, not «اختار الدولة» over a value that is already there.
    const label = (code) => {
      const c = String(code || '').trim().toUpperCase();
      btn.firstChild.nodeValue = c ? countryLabel(c) : 'اختار الدولة';
      btn.classList.toggle('pick-unset', !c);
    };
    btn._label = label;
    const show = (code) => {
      hidden.value = String(code || '').trim().toUpperCase();
      label(code);
    };
    btn.onclick = () => {
      openCountryPicker(hidden.value, (code) => {
        show(code);
        hidden.dispatchEvent(new Event('input', { bubbles: true }));
        hidden.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
  }
}

function textField(name, label, value, opts = {}) {
  if (opts.type === 'date') return dateField(name, label, value, opts);
  return `<label class="${opts.span2 ? 'span2' : ''}">
    <span class="lbl-row">${esc(label)}${opts.check ? `<span class="chip" data-chip="${opts.check}"></span>` : ''}</span>
    <span class="input-wrap">
      <input name="${name}" value="${esc(value || '')}" ${opts.type ? `type="${opts.type}"` : ''} ${opts.type === 'time' ? 'dir="ltr"' : ''} ${opts.required ? 'required' : ''}
        ${opts.ltr ? 'dir="ltr" class="ltr"' : ''} ${opts.maxlength ? `maxlength="${opts.maxlength}"` : ''}
        ${opts.step ? `step="${opts.step}"` : ''} ${opts.list ? `list="${opts.list}"` : ''}
        ${opts.min != null ? `min="${opts.min}"` : ''} ${opts.max != null ? `max="${opts.max}"` : ''}
        ${opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : ''}
        ${opts.value != null && opts.readonly ? 'readonly' : ''}
        ${opts.pin ? 'inputmode="numeric" maxlength="4" pattern="[0-9]{4}" autocomplete="off" data-pin-field' : ''}
        ${opts.type === 'number' ? 'inputmode="decimal"' : ''}>
    </span>
    ${opts.hint ? `<span class="hint">${esc(opts.hint)}</span>` : ''}
  </label>`;
}

// The centre's hotels: the manager's own list first, then any hotel a past
// ticket names that the list does not have yet, so nothing already typed is
// lost. Each hotel carries its own names — the Arabic he uses at the desk, the
// English the guest uses, and any alias — because he searches for whichever one
// comes out of the guest's mouth. The value that is stored and printed stays
// exactly the name it was, as it is today.
// The dialling code that goes with the nationality the passport printed. A
// starting point, never a rule: the box stays his to change, and a nationality
// with no entry here leaves the code empty rather than guessing one.
const DIAL_BY_NATIONALITY = {
  EGY: '+20', DEU: '+49', GBR: '+44', RUS: '+7', UKR: '+380', POL: '+48', CZE: '+420', AUT: '+43',
  CHE: '+41', ITA: '+39', FRA: '+33', NLD: '+31', BEL: '+32', SAU: '+966', ARE: '+971', KWT: '+965',
  QAT: '+974', BHR: '+973', OMN: '+968', JOR: '+962', LBN: '+961', ISR: '+972', USA: '+1', CAN: '+1',
  AUS: '+61', ESP: '+34', PRT: '+351', SWE: '+46', NOR: '+47', DNK: '+45', FIN: '+358', IRL: '+353',
  ROU: '+40', BGR: '+359', HUN: '+36', GRC: '+30', TUR: '+90', BRA: '+55', ARG: '+54', MEX: '+52',
  ZAF: '+27', IND: '+91', CHN: '+86', JPN: '+81', KOR: '+82', KAZ: '+7', BLR: '+375', LTU: '+370',
  LVA: '+371', EST: '+372', SVK: '+421', SVN: '+386', HRV: '+385', SRB: '+381',
};

function hotelEntries() {
  const seen = new Set();
  const out = [];
  // A deleted hotel is not offered again from an old ticket's name.
  const gone = new Set(state.lists.filter((l) => l.type === 'hotel' && l.deleted).map((l) => String(l.name || '').trim().toLowerCase()));
  const push = (name, extra = []) => {
    const n = String(name || '').trim();
    if (!n) return;
    const k = n.toLowerCase();
    if (gone.has(k)) return;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ name: n, en: String(extra[0] || '').trim(), keys: normSearch([n, ...extra].filter(Boolean).join(' ')) });
  };
  for (const i of itemsOf('hotel')) push(i.name, [i.nameEn, ...(i.aliases || [])]);
  for (const b of state.bookings) push(b.hotel);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// الفندق is a picker, not a typing test: tapping it opens the centre's hotels
// with a search box for a long list. Free text still works — a name that is
// not in the list can be used and joins the list — and the value lives in a
// hidden input called hotel, so the form, the ticket and the print read it
// exactly as they did when this was a text box.
// The three lists on the booking form (hotel, trip, boat) are picked the same
// way, so a man learns it once.
const PICK_KINDS = {
  hotel: { label: 'الفندق', field: 'hotel' },
  trip: { label: 'الرحلة', field: 'tripName' },
  boat: { label: 'المركب', field: 'boatName' },
};

// Picking from a list is a seller's work. Adding to the shared catalogue is
// not: a hotel he names is just a name on a booking, but a trip carries a price
// and a boat is a boat for everyone, so those two are the manager's. The check
// sits here, not only on the button, because the add path can be reached
// without the button.
function canAddToList(type) {
  return type === 'hotel' ? canSell() : isManager();
}

function listPickerField(type, { span2 = false } = {}) {
  const k = PICK_KINDS[type];
  return `<div class="${span2 ? 'span2 ' : ''}field-block">
    <span class="lbl-row">${esc(t(k.label))}</span>
    <button type="button" class="pick-field pick-unset" id="pick-${type}" aria-haspopup="dialog">${esc(t('اختار'))} ${esc(t(k.label))}<span class="pick-caret">▾</span></button>
    <input type="hidden" name="${k.field}" id="pick-${type}-value" value="">
  </div>`;
}

// --- the lock ---------------------------------------------------------
// He signs in once and stays signed in, and the app locks itself after five
// minutes of no interaction. Idle means idle: any touch, key, screen change or
// the app coming back to the front restarts the five minutes, so a seller
// filling a ticket is never locked out mid-entry. Unlocking is a four-digit PIN
// he sets once on this device, with the device's own lock as one tap
// where the phone offers it. The account password is only for signing out.
const IDLE_LOCK_MS = 5 * 60 * 1000;
let idleTimer = null;
let locked = false;

function lockPinSet() {
  return meta.get('devicePin', null);
}

// A PIN is four digits — exactly four, everywhere it is set or typed. The old
// rule was "four or more", and the sign-in pad takes four digits with four
// dots: an account made with a longer PIN could never be signed into again.
const PIN_RE = /^\d{4}$/;
const isPin = (v) => PIN_RE.test(String(v == null ? '' : v).trim());
const PIN_ATTRS = 'inputmode="numeric" maxlength="4" pattern="[0-9]{4}" autocomplete="off" data-pin-field';

async function hashPin(pin, saltHex) {
  const data = new TextEncoder().encode(saltHex + '|' + String(pin));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The device's own lock, where the device offers one: a credential is
// registered when the PIN is set and asserted at unlock. It is an alternative
// to the PIN and never a replacement: if anything about it fails — no sensor,
// no credential, a cancelled prompt — the PIN is still there.
async function bioAvailable() {
  try {
    if (!window.PublicKeyCredential || !navigator.credentials) return false;
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch (e) {
    return false;
  }
}

async function bioRegister() {
  try {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: state.centre.name || '' },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: (state.account && state.account.name) || 'staff',
          displayName: (state.account && state.account.name) || 'staff',
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
        timeout: 60000,
      },
    });
    if (cred && cred.rawId) {
      await meta.set('deviceBio', btoa(String.fromCharCode(...new Uint8Array(cred.rawId))));
      await meta.set('deviceBioWorked', true);
      await meta.set('deviceBioCapable', true);
      return true;
    }
  } catch (e) {
    /* no device lock here, or he said no: the PIN carries on alone */
  }
  return false;
}

async function bioUnlock() {
  try {
    const raw = await meta.get('deviceBio', null);
    if (!raw) return false;
    const id = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    const res = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id }],
        userVerification: 'required',
        timeout: 60000,
      },
    });
    return !!res;
  } catch (e) {
    return false;
  }
}

function lockScreen() {
  if (locked) return;
  locked = true;
  const wrap = document.createElement('div');
  wrap.id = 'lock-screen';
  wrap.className = 'lock-screen';
  wrap.innerHTML = `<div class="lock-card">
      ${state.centre.logo ? `<img class="lock-logo" src="${esc(state.centre.logo)}" alt="">` : ''}
      <div class="lock-title">التطبيق مقفول</div>
      <div class="lock-who">${esc((state.account && state.account.name) || '')}</div>
      <div class="lock-dots" id="lock-dots">••••</div>
      <div class="keypad" id="lock-pad">
        ${['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => `<button type="button" data-k="${d}">${d}</button>`).join('')}
        <button type="button" data-k="ok" class="ok">فتح</button>
        <button type="button" data-k="0">0</button>
        <button type="button" data-k="del">⌫</button>
      </div>
      <button class="ghost bio-btn" id="lock-bio" type="button" hidden>افتح بقفل الجهاز</button>
      <button class="link lock-forgot" id="lock-forgot" type="button">نسيت الرقم؟</button>
      <div class="lock-err" id="lock-err"></div>
      <div class="hint">الباسورد بتاع الحساب مش مطلوب هنا — الرقم ده بيفتح الجهاز بس.</div>
    </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('is-locked');
  let entry = '';
  const dots = wrap.querySelector('#lock-dots');
  const err = wrap.querySelector('#lock-err');
  const paint = () => {
    dots.textContent = '•'.repeat(entry.length) + '·'.repeat(Math.max(0, 4 - entry.length));
  };
  paint();
  const bio = wrap.querySelector('#lock-bio');
  // The button follows one fact: a device lock was registered on this phone. It
  // used to need a live «can this device do it» answer and a record that the
  // button had already worked once, and both were wrong in the same direction:
  // a phone whose screen had not been unlocked since it started answered no, so
  // the button that would have worked was never drawn. A credential cannot exist
  // on a phone with no lock at all, so its presence is the whole test.
  (async () => {
    if (!(await meta.get('deviceBio', null))) return;
    await meta.set('deviceBioCapable', true);
    bio.hidden = false;
    bio.onclick = async () => {
      if (await bioUnlock()) {
        await meta.set('deviceBioWorked', true);
        unlockScreen();
      } else {
        // This attempt did not open — a finger that slid, a prompt he closed.
        // The credential stays, so the button is back on the next lock, and the
        // PIN is the way in now.
        bio.hidden = true;
        err.textContent = t('قفل الجهاز مفتحش — استخدم الرقم');
      }
    };
  })();
  // The way out. A forgotten PIN, a device lock that will not open and a PIN
  // he cannot remember all end here: the session closes, the device PIN goes,
  // and he signs in again with his account's own password. The draft is not
  // touched — it belongs to the account, not to the lock.
  const forgot = wrap.querySelector('#lock-forgot');
  forgot.onclick = () => {
    // A card of its own, not a system dialog: he is standing at a boat, and the
    // question has to say what he loses and what stays.
    wrap.querySelector('.lock-card').innerHTML = `<div class="lock-title">تنسى الرقم؟</div>
      <div class="hint">هنقفل الجلسة، وتدخل تاني بالباسورد بتاع الحساب، والرقم هيتشال من الجهاز.
      الحجز اللي لسه مخلصتوش محفوظ زي ما هو.</div>
      <button class="primary" id="forgot-yes" type="button">أيوة، اقفل وخليني أدخل</button>
      <button class="ghost" id="forgot-no" type="button">لأ، هفتكر الرقم</button>`;
    wrap.querySelector('#forgot-no').onclick = () => {
      wrap.remove();
      document.body.classList.remove('is-locked');
      locked = false;
      lockScreen();
    };
    wrap.querySelector('#forgot-yes').onclick = async () => {
      await meta.set('devicePin', null);
      await meta.set('deviceBio', null);
      await meta.set('session', null);
      unlockScreen();
      state.account = null;
      setSession(null);
      location.hash = '#/login';
      renderLogin();
      toast('دخل بالباسورد بتاع الحساب');
    };
  };
  wrap.querySelectorAll('[data-k]').forEach((btn) => {
    btn.onclick = async () => {
      const k = btn.dataset.k;
      if (k === 'del') {
        entry = entry.slice(0, -1);
        paint();
        return;
      }
      if (k === 'ok') {
        const rec = await lockPinSet();
        if (!rec) return;
        const h = await hashPin(entry, rec.salt);
        if (h === rec.hash) {
          unlockScreen();
        } else {
          entry = '';
          paint();
          err.textContent = 'الرقم مش مظبوط';
        }
        return;
      }
      if (entry.length < 4) {
        entry += k;
        paint();
      }
      if (entry.length === 4) {
        const rec = await lockPinSet();
        const h = await hashPin(entry, rec.salt);
        if (h === rec.hash) unlockScreen();
        else {
          entry = '';
          paint();
          err.textContent = 'الرقم مش مظبوط';
        }
      }
    };
  });
  armIdle();
}

function unlockScreen() {
  const el = document.getElementById('lock-screen');
  if (el) el.remove();
  document.body.classList.remove('is-locked');
  locked = false;
  armIdle();
}

function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (!state.account || locked) return;
    // A camera that is open is not an idle phone: he is walking the boat with
    // it, and it must not be covered by a lock mid-scan.
    if (state.cameraLive) return armIdle();
    if (!(await lockPinSet())) {
      if (await pinSnoozed()) return armIdle();
      return askDevicePin();
    }
    lockScreen();
  }, IDLE_LOCK_MS);
}

// The PIN is set once on this device, the first time the app is about to lock.
function askDevicePin() {
  if (locked) return;
  locked = true;
  const wrap = document.createElement('div');
  wrap.id = 'lock-screen';
  wrap.className = 'lock-screen';
  wrap.innerHTML = `<div class="lock-card">
      <div class="lock-title">اختار رقم سري للجهاز</div>
      <div class="hint">4 أرقام بيفتحوا التطبيق على الجهاز ده. الباسورد بتاع الحساب لسه بتاع الخروج بس.</div>
      <input id="set-pin" class="pick-search" inputmode="numeric" maxlength="4" data-pin-field placeholder="4 أرقام">
      <input id="set-pin2" class="pick-search" inputmode="numeric" maxlength="4" data-pin-field placeholder="نفس الأربعة تاني">
      <button class="primary" id="set-pin-go" type="button">احفظ الرقم</button>
      <button class="link" id="set-pin-later" type="button">مش دلوقتي — كمّل شغلك</button>
      <div class="lock-err" id="set-pin-err"></div>
    </div>`;
  document.body.appendChild(wrap);
  const go = wrap.querySelector('#set-pin-go');
  go.onclick = async () => {
    const a = wrap.querySelector('#set-pin').value.trim();
    const b2 = wrap.querySelector('#set-pin2').value.trim();
    const err = wrap.querySelector('#set-pin-err');
    if (!/^\d{4}$/.test(a)) return (err.textContent = '4 أرقام بالظبط');
    if (a !== b2) return (err.textContent = 'الرقمين مش زي بعض');
    const salt = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, '0')).join('');
    await meta.set('devicePin', { salt, hash: await hashPin(a, salt) });
    // The device lock is registered here, on the one screen where he is standing
    // in front of the phone with the app open. It used to be tried only when the
    // device said it could do it first, and a phone that had not been unlocked
    // since it started said no — so no credential was ever made and the button
    // that would have worked was never drawn. The attempt is the test: a phone
    // with no lock refuses it and nothing is stored.
    await bioRegister();
    wrap.remove();
    locked = false;
    armIdle();
    toast('الرقم اتحفظ');
  };
  // A seller mid-booking is never trapped by this screen. «مش دلوقتي» closes
  // it, keeps whatever is on the screen behind it — a half-typed ticket is
  // still in the form — and the app asks again later instead of at once.
  wrap.querySelector('#set-pin-later').onclick = async () => {
    await meta.set('pinSnoozeUntil', Date.now() + PIN_SNOOZE_MS);
    wrap.remove();
    locked = false;
    armIdle();
    toast('تمام — نسألك تاني بعدين', 'ok');
  };
  wrap.querySelector('#set-pin').focus();
}

// How long the app waits before asking for the device PIN again after he said
// «مش دلوقتي».
const PIN_SNOOZE_MS = 30 * 60 * 1000;
async function pinSnoozed() {
  return Number((await meta.get('pinSnoozeUntil')) || 0) > Date.now();
}

let lockInstalled = false;
function installLock() {
  if (lockInstalled) return;
  lockInstalled = true;
  for (const ev of ['pointerdown', 'keydown', 'input', 'touchstart']) {
    document.addEventListener(ev, () => armIdle(), { passive: true });
  }
  window.addEventListener('hashchange', () => armIdle());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) armIdle();
  });
  armIdle();
  // A handle for support and for the tests: lock now, and what the idle
  // window is set to.
  window.__divebookLock = { lock: lockScreen, unlock: unlockScreen, setPin: askDevicePin, idleMs: IDLE_LOCK_MS, isLocked: () => locked };
}

// A half-typed ticket belongs to the seller who was typing it. It is kept on
// this device under his own account, so closing the app, reloading or the phone
// dying does not cost him the guest's details — and another seller on the same
// phone never sees it. It is dropped when the ticket is saved, or when he says
// so.
const draftKey = () => `draft:${(state.account && state.account.id) || 'none'}`;
async function saveDraft(values) {
  try {
    await meta.set(draftKey(), values ? { v: values, passport: state.draft || null, at: new Date().toISOString() } : null);
  } catch (e) {
    /* a full disk is not a reason to stop selling */
  }
}
async function readDraft() {
  try {
    return (await meta.get(draftKey(), null)) || null;
  } catch (e) {
    return null;
  }
}
async function dropDraft() {
  try {
    await meta.set(draftKey(), null);
  } catch (e) {}
}

// The guest's WhatsApp: a dialling code box and the number, kept in the one
// field the rest of the app already reads. The code starts from the passport's
// nationality and is his to change; the number is never rewritten behind him.
// The phone's own address book, where the browser offers it (Chrome on
// Android). He picks the guest he just met instead of typing a number at the
// desk. Where it is missing the button is not drawn at all.
function contactsSupported() {
  return typeof navigator !== 'undefined' && !!(navigator.contacts && navigator.contacts.select);
}

async function pickContactNumber() {
  const out = await navigator.contacts.select(['tel'], { multiple: false });
  const tel = out && out[0] && (out[0].tel || [])[0];
  return String(tel || '').trim();
}

function bindGuestPhone(form) {
  const cc = $('#guest-cc');
  const phone = form.querySelector('[name="guestPhone"]');
  if (!cc || !phone) return;
  const pick = $('#pick-contact');
  if (pick)
    pick.onclick = async () => {
      try {
        const tel = await pickContactNumber();
        if (!tel) return;
        phone.value = tel;
        phone.dispatchEvent(new Event('input', { bubbles: true }));
        phone.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {
        toast(t('مقدرتش أفتح جهات الاتصال'), 'err');
      }
    };
  const codeOf = () => String(cc.value || '').replace(/[^\d+]/g, '');
  const digitsOf = (v) => String(v || '').replace(/[^\d]/g, '');
  const nat = String((state.draft && state.draft.nationality) || '').trim().toUpperCase();
  if (nat && DIAL_BY_NATIONALITY[iso3(nat)]) cc.value = DIAL_BY_NATIONALITY[iso3(nat)];
  // The code is written into the number, never the other way round: the field
  // the rest of the app reads always holds "+49 1511234567" and nothing else.
  let lastCode = codeOf();
  let autoCode = lastCode;
  const normalize = () => {
    const code = codeOf();
    let d = digitsOf(phone.value);
    const was = (lastCode || code).replace('+', '');
    if (was && d.startsWith(was)) d = d.slice(was.length);
    phone.value = d ? `${code} ${d}`.trim() : '';
    lastCode = code;
  };
  cc.oninput = normalize;
  phone.addEventListener('change', normalize);
  // Typing the nationality on the form (the no-passport way in) moves the code
  // the same way a scanned passport does, but only while the box still holds
  // what we put there: a code he chose himself is never overwritten.
  const natEl = form.querySelector('[name="nationality"]');
  if (natEl) {
    natEl.addEventListener('change', () => {
      const code = DIAL_BY_NATIONALITY[iso3(natEl.value)] || '';
      if (!code) return;
      if (!codeOf() || codeOf() === autoCode) { cc.value = code; autoCode = code; normalize(); }
    });
  }
  normalize();
  // A number typed and submitted without ever leaving the field still carries
  // its code: the form calls this once more before it reads the values.
  form._normalizePhone = normalize;
}

// Searching a name has to work in either script: he types «تيا» and gets
// «Tia Heights Makadi», or types "tia" and gets the Arabic name. Arabic letters
// are folded to Latin ones and the vowels dropped, so «جفتون» still finds
// «Giftun» while the plain substring test keeps exact names on top.
const AR_LAT = {
  'ا': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'g', 'ح': 'h', 'خ': 'kh', 'د': 'd', 'ذ': 'z',
  'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z', 'ع': 'a',
  'غ': 'gh', 'ف': 'f', 'ق': 'k', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'و': 'o', 'ي': 'i',
};

function latinKey(s) {
  return normSearch(s)
    .split('')
    .map((ch) => AR_LAT[ch] ?? ch)
    .join('')
    .replace(/c/g, 'k')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/ph/g, 'f')
    .replace(/y/g, 'i')
    .replace(/w/g, 'o')
    .replace(/[^a-z0-9]/g, '');
}

const vowelLess = (s) => s.replace(/[aeiou]/g, '');

// Every name a booking carries is a key too, so a hotel he has used but never
// listed still shows up.
function listEntries(type) {
  const seen = new Set();
  const out = [];
  const field = PICK_KINDS[type].field;
  const gone = new Set(
    state.lists.filter((l) => l.type === type && l.deleted).map((l) => String(l.name || '').trim().toLowerCase()),
  );
  // A name the manager stopped is stopped even though old tickets carry it: a
  // seller must not be able to sell a trip that is no longer running just
  // because it was sold last week.
  const stopped = new Set(
    state.lists
      .filter((l) => l.type === type && l.active === false)
      .map((l) => String(l.name || '').trim().toLowerCase()),
  );
  const running = new Set(
    state.lists
      .filter((l) => l.type === type && l.active !== false)
      .map((l) => String(l.name || '').trim().toLowerCase()),
  );
  const push = (name, extra = []) => {
    const n = String(name || '').trim();
    if (!n) return;
    const k = n.toLowerCase();
    if (gone.has(k) || seen.has(k)) return;
    if (stopped.has(k) && !running.has(k)) return;
    seen.add(k);
    const keys = [n, ...extra].filter(Boolean).join(' ');
    const lat = latinKey(keys);
    out.push({ name: n, en: String(extra[0] || '').trim(), norm: normSearch(keys), lat, skel: vowelLess(lat) });
  };
  for (const i of itemsOf(type)) push(i.name, [i.nameEn, ...(i.aliases || [])]);
  for (const b of state.bookings) push(b[field]);
  return out;
}

function matchesName(entry, q) {
  const nq = normSearch(q);
  if (!nq) return true;
  if (entry.norm.includes(nq)) return true;
  const lq = latinKey(q);
  if (lq && lq.length >= 2 && entry.lat.includes(lq)) return true;
  const sq = vowelLess(lq);
  return sq.length >= 2 && entry.skel.includes(sq);
}

async function ensureListItem(type, name) {
  const n = String(name || '').trim();
  if (!n) return false;
  if (!canAddToList(type)) {
    await logEvent(`محاولة إضافة ${PICK_KINDS[type].label} «${n}» من ${state.account?.name || 'حساب'} — مرفوضة`, {
      kind: 'list-denied',
    }).catch(() => {});
    toast(t('الإضافة دي للمدير بس'), 'err');
    return false;
  }
  const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const known = state.lists.some(
    (l) =>
      l.type === type &&
      (norm(l.name) === norm(n) || norm(l.nameEn) === norm(n) || (l.aliases || []).some((a) => norm(a) === norm(n))),
  );
  if (known) return true;
  const id = listId(type, n);
  if (state.lists.some((l) => l.id === id)) return true;
  await store.put(
    'list',
    { id, type, name: n, nameEn: '', aliases: [], active: true, fromBooking: true, createdAt: new Date().toISOString() },
    id,
    { revive: true },
  );
  await reload();
  syncNow();
  return true;
}

function bindListPickers() {
  for (const type of Object.keys(PICK_KINDS)) {
    const btn = document.getElementById(`pick-${type}`);
    if (!btn) continue;
    const k = PICK_KINDS[type];
    const valueEl = document.getElementById(`pick-${type}-value`);
    if (!valueEl) continue;
    // The label on its own: a draft being put back writes the value and asks
    // for the words, without pretending a person just picked it.
    const label = (v) => {
      const name = String(v || '').trim();
      btn.firstChild.nodeValue = name || `${t('اختار')} ${t(k.label)}`;
      btn.classList.toggle('pick-unset', !name);
    };
    btn._label = label;
    const show = (v) => {
      const name = String(v || '').trim();
      valueEl.value = name;
      label(name);
      // A picked name is a change like any other: the form's own listeners have
      // to hear it, or the draft on the device would not carry it and the trip
      // price would not come with it.
      valueEl.dispatchEvent(new Event('input', { bubbles: true }));
      valueEl.dispatchEvent(new Event('change', { bubbles: true }));
    };
    show(valueEl.value);
    // A restored draft writes the hidden field directly; the label follows it.
    valueEl.addEventListener('input', () => {
      const v = String(valueEl.value || '').trim();
      if (v !== btn.firstChild.nodeValue.trim()) {
        btn.firstChild.nodeValue = v || `${t('اختار')} ${t(k.label)}`;
        btn.classList.toggle('pick-unset', !v);
      }
    });
    btn.onclick = () => {
      // A full screen, not a sheet from the bottom: the search field stays at
      // the top under the thumb and the list keeps the rest of the height, so
      // the keyboard covers the end of the list and never the box he types in.
      const list = listEntries(type);
      const uses = new Map();
      for (const b of state.bookings) {
        const key = String(b[k.field] || '').trim().toLowerCase();
        if (key) uses.set(key, (uses.get(key) || 0) + 1);
      }
      const ordered = list.slice().sort((a, b) => {
        const ua = uses.get(a.name.toLowerCase()) || 0;
        const ub = uses.get(b.name.toLowerCase()) || 0;
        return ub - ua || a.name.localeCompare(b.name);
      });
      const s = sheet(
        `<div class="pick-full">
          <div class="pick-head"><b>${esc(t(k.label))}</b><button class="link" type="button" data-close>${esc(t('إلغاء'))}</button></div>
          <div class="pick-search-wrap">
            <input id="pick-search" class="pick-search" placeholder="${esc(t('دوّر بالاسم — عربي أو إنجليزي'))}" autocomplete="off" autocapitalize="words">
          </div>
          <div class="hotel-list" id="pick-rows"></div>
          <div class="pick-foot"><button class="link" id="pick-clear" type="button">${esc(t('مسح الاختيار'))}</button></div>
        </div>`,
        { full: true },
      );
      const search = s.el.querySelector('#pick-search');
      const rows = s.el.querySelector('#pick-rows');
      const chosen = () => normSearch(valueEl.value);
      const paint = () => {
        const typed = search.value.trim();
        const q = normSearch(typed);
        const matches = q ? ordered.filter((h) => matchesName(h, typed)) : ordered;
        const exact = q && ordered.some((h) => normSearch(h.name) === q);
        // The name alone: no second line under it. The order carries how used
        // a name is, which is all the line was saying.
        const row = (h) => {
          const on = normSearch(h.name) === chosen();
          return `<button class="hotel-row${on ? ' on' : ''}" type="button" data-pick="${esc(h.name)}">
            <b dir="auto">${esc(h.name)}</b>${on ? '<span class="hr-tick">✓</span>' : ''}
          </button>`;
        };
        rows.innerHTML =
          (matches.length ? matches.map(row).join('') : `<div class="empty">${esc(t('مفيش حاجة بالاسم ده'))}</div>`) +
          (canAddToList(type)
            ? `<button class="hotel-row add" id="pick-add" type="button">＋ ${esc(
                typed && !exact ? `${t('ضيف جديد')} «${typed}»` : t('ضيف جديد'),
              )}</button>`
            : '');
        rows.querySelectorAll('[data-pick]').forEach((r) => {
          r.onclick = () => {
            show(r.dataset.pick);
            s.close();
          };
        });
        const add = rows.querySelector('#pick-add');
        if (add)
          add.onclick = async () => {
            const name = typed;
            if (!name) {
              toast(t('اكتب الاسم الأول'), 'err');
              search.focus();
              return;
            }
            const added = await ensureListItem(type, name);
            if (!added) return;
            await reload();
            show(name);
            s.close();
          };
      };
      search.oninput = paint;
      paint();
      s.el.querySelector('#pick-clear').onclick = () => {
        show('');
        s.close();
      };
      setTimeout(() => search.focus(), 80);
    };
  }
}

function selectField(name, label, value, options, opts = {}) {
  // A field that is empty stays empty. Without an empty option the browser
  // selects the first one, so saving a booking that never had a hotel wrote the
  // first hotel on the list into it — a value the user never chose.
  const cur = String(value == null ? '' : value);
  const list = cur === '' && !options.some(([v]) => String(v) === '') ? [['', '—'], ...options] : options;
  return `<label class="${opts.span2 ? 'span2' : ''}">${esc(label)}
    <select name="${name}">
      ${list.map(([val, text]) => `<option value="${esc(val)}" ${String(value) === String(val) ? 'selected' : ''}>${esc(text)}</option>`).join('')}
    </select>
  </label>`;
}

// --- new booking, step 2: the trip and the ticket ----------------------

function renderTrip() {
  if (!canSell()) return goHome();
  const draft = state.draft;
  if (!draft) return (location.hash = '#/new');

  const trips = [...new Set(state.bookings.map((x) => x.tripName).filter(Boolean))];
  const boats = [...new Set(state.bookings.map((x) => x.boatName).filter(Boolean))];
  const CURRENCIES = [['EUR', 'EUR €'], ['USD', 'USD $'], ['EGP', 'EGP ج.م']];

  page(
    `${stepTabs('trip')}
    <form id="trip-form" class="form" novalidate>
      <div class="seg seg-gold" style="grid-template-columns:1fr 1fr">
        <button type="button" class="seg-item on" id="mode-dive">غوص</button>
        <button type="button" class="seg-item" id="mode-snorkel">سنوركل</button>
      </div>
      ${draft.noPassport
        ? `<div class="warn">حجز من غير باسبور: اكتب الاسم زي ما السائح قاله. تقدر تضيف الباسبور بعدين من شاشة الحجز، والورق هيوضح إن الضيف ده مش متشيك على الباسبور.</div>
           <div class="card"><div class="field-grid">
             ${textField('firstName', 'الاسم الأول', '', { required: true })}
             ${textField('lastName', 'اسم العائلة', '', { required: true })}
             ${textField('dob', 'تاريخ الميلاد', '', { type: 'date' })}
             <div class="field-block"><span class="lbl-row">الجنسية</span>${countryControl({ name: 'nationality' })}</div>
             ${selectField('sex', 'الجنس', '', [['', '—'], ['M', 'ذكر'], ['F', 'أنثى']])}
           </div>
           <p class="hint">مش إجبارية — سيبها فاضية لو الضيف مش عارف.</p></div>`
        : ''}
      <div class="card">
        <div class="field-grid">
          ${listPickerField('trip', { span2: true })}
          ${isManager()
            ? `<div class="span2"><button type="button" class="link" id="trip-prices-btn">${esc(t('أسعار الرحلة'))}</button></div>`
            : `<p class="hint span2" id="trip-price-line"></p>`}
          ${textField('tripDate', 'التاريخ', todayISO(), { type: 'date', required: true })}
          ${listPickerField('boat')}
          ${listPickerField('hotel', { span2: true })}
          ${textField('room', 'رقم الغرفة', '', { hint: 'مطلوب لو فيه فندق — أكتر من غرفة: 112, 114' })}
          ${textField('price', 'السعر', '', { type: 'number', required: true, step: '0.01', min: 0, max: MAX_TICKET_MONEY })}
          <div class="span2" id="price-lock" hidden>
            <p class="hint">سعر الرحلة ثابت عند المدير — مش هينفع تغيّره. لو محتاج سعر تاني، اطلب موافقة المدير والسعر الثابت هو اللي هيتحفظ.</p>
            <button type="button" class="link" id="price-ask-btn">طلب تعديل السعر</button>
          </div>
          <input type="hidden" name="priceAskPrice" id="price-ask-price">
          <input type="hidden" name="priceAskReason" id="price-ask-reason">
          ${selectField('currency', 'العملة', currency(), CURRENCIES)}
          ${textField('amountPaid', 'مدفوع', '', { type: 'number', step: '0.01', min: 0, max: MAX_TICKET_MONEY, hint: t('فاضي = السعر كامل') })}
          ${selectField('payMethod', 'طريقة الدفع', 'cash', PAY_METHODS)}
          <div class="span2 pay-line" id="pay-line"></div>
          <div class="field-block"><span class="lbl-row">عدد الضيوف على التكت</span>
            <div class="counter">
              <button type="button" class="cnt-btn" id="pax-minus" aria-label="ضيف أقل">−</button>
              <b id="pax-value">1</b>
              <button type="button" class="cnt-btn" id="pax-plus" aria-label="ضيف أكتر">+</button>
            </div>
            <input type="hidden" name="pax" id="pax-input" value="1">
          </div>
          <div class="field-block"><span class="lbl-row">${esc(t('الضيف الأول'))}</span>
            <div class="seg s2" id="pax-type">
              <button type="button" class="seg-item on" data-pax="adult">${esc(t('كبير'))}</button>
              <button type="button" class="seg-item" data-pax="child">${esc(t('طفل'))}</button>
            </div>
            <input type="hidden" name="paxType" id="pax-type-input" value="adult">
          </div>
          <div class="field-block"><span class="lbl-row">أطفال رضع (Inf)</span>
            <div class="counter">
              <button type="button" class="cnt-btn" id="inf-minus" aria-label="رضيع أقل">−</button>
              <b id="inf-value">0</b>
              <button type="button" class="cnt-btn" id="inf-plus" aria-label="رضيع أكتر">+</button>
            </div>
            <input type="hidden" name="infants" id="inf-input" value="0">
          </div>
          ${textField('tripTime', 'وقت الرحلة', '', { type: 'time' })}
          <div class="span2 field-block">
            <span class="lbl-row">واتساب السائح</span>
            <div class="phone-row">
              <input id="guest-cc" class="cc" dir="ltr" inputmode="tel" autocomplete="off" placeholder="+49" aria-label="كود الدولة">
              ${textField('guestPhone', '', '', { ltr: true, placeholder: '151 1234567' })}
            </div>
            ${contactsSupported() ? `<button type="button" class="link" id="pick-contact">${esc(t('اختار من جهات الاتصال'))}</button>` : ''}
            <label style="margin-top:8px">إيميل السائح (اختياري)<input name="guestEmail" type="email" dir="ltr" autocomplete="off" style="text-align:left" placeholder="guest@example.com"></label>
          </div>
          <label class="span2">البائع<div class="fake-input">${esc(state.account.name)}</div></label>
        </div>
      </div>

      <details class="more" id="more-sec">
        <summary>${esc(t('تفاصيل إضافية'))}</summary>
      <h2 class="section" id="dive-sec">الغوص</h2>
      <div class="card" id="dive-card">
        <div class="field-grid">
          ${selectField('certLevel', 'المستوى', '', [
            ['', '—'],
            ['Intro / Discover Scuba', 'Intro / Discover Scuba'],
            ['Open Water', 'Open Water'],
            ['Advanced Open Water', 'Advanced Open Water'],
            ['Rescue', 'Rescue'],
            ['Divemaster', 'Divemaster'],
            ['Instructor', 'Instructor'],
            ['Technical / other', 'Technical / other'],
            ['No card yet', 'No card yet'],
          ])}
          ${selectField('certOrg', 'جهة الإصدار', '', [
            ['', '—'],
            ['PADI', 'PADI'],
            ['SSI', 'SSI'],
            ['CMAS', 'CMAS'],
            ['NAUI', 'NAUI'],
            ['TDI', 'TDI'],
            ['RAID', 'RAID'],
            ['Other', 'Other'],
          ])}
          ${textField('certNo', 'رقم الشهادة', '', { ltr: true })}
          ${textField('loggedDives', 'عدد الغطسات', '', { type: 'number', min: 0 })}
          ${textField('lastDiveDate', 'آخر غطسة', '', { type: 'date' })}
          <div class="span2 field-block"><span class="lbl-row">الجاز</span>
            <div class="seg s3" id="gas-seg">
              <button type="button" class="seg-item on" data-gas="air">Air</button>
              <button type="button" class="seg-item" data-gas="nx32">Nitrox 32</button>
              <button type="button" class="seg-item" data-gas="nx36">Nitrox 36</button>
            </div>
            <input type="hidden" name="gas" id="gas-input" value="air">
          </div>
          <div class="span2 field-block"><span class="lbl-row">كارت النيتروكس اتشاف؟</span>
            <div class="seg s2" id="nx-seg">
              <button type="button" class="seg-item on" data-nx="no">لأ</button>
              <button type="button" class="seg-item" data-nx="yes">أيوه — اتشاف</button>
            </div>
            <input type="hidden" name="nitroxCard" id="nx-input" value="no">
          </div>
        </div>
      </div>

      <h2 class="section" id="kit-sec">العدة والبوكس</h2>
      <div class="card" id="kit-card">
        <div class="kit-grid">
          <label class="check"><input type="checkbox" data-kit="bcd"><span>BCD</span></label>
          <label class="check"><input type="checkbox" data-kit="reg"><span>Regulator</span></label>
          <label class="check"><input type="checkbox" data-kit="wetsuit"><span>Wetsuit 5 mm</span></label>
          <label class="check"><input type="checkbox" data-kit="computer"><span>Computer</span></label>
          <label class="check"><input type="checkbox" data-kit="mask"><span>Mask and fins</span></label>
          <label class="check"><input type="checkbox" data-kit="torch"><span>Torch</span></label>
        </div>
        <input type="hidden" name="kit" id="kit-input" value="">
        <div class="field-grid">
          ${textField('boxNo', 'رقم البوكس', '')}
          ${textField('tankNo', 'رقم الأسطوانة', '', { ltr: true })}
        </div>
      </div>
      </details>

      <h2 class="section">الورق</h2>
      <div class="card">
        <div class="field-grid">
          <div class="field-block"><span class="lbl-row">الإقرار الطبي</span>
            <div class="seg s2" id="med-seg">
              <button type="button" class="seg-item on" data-med="no">لسه</button>
              <button type="button" class="seg-item" data-med="yes">اتسلّم</button>
            </div>
            <input type="hidden" name="medicalDone" id="med-input" value="no">
          </div>
          <div class="field-block"><span class="lbl-row">إخلاء المسؤولية</span>
            <div class="seg s2" id="rel-seg">
              <button type="button" class="seg-item on" data-rel="no">لسه</button>
              <button type="button" class="seg-item" data-rel="yes">اتسلّم</button>
            </div>
            <input type="hidden" name="releaseDone" id="rel-input" value="no">
          </div>
        </div>
      </div>

      <h2 class="section">ملاحظات الضيف</h2>
      <div class="card">
        <label class="span2">ملاحظات (اختياري)
          <textarea name="notes" rows="2" dir="auto" placeholder="أي حاجة الضيف قالها — عربي أو إنجليزي"></textarea>
        </label>
      </div>
      <h2 class="section">الضيوف على التكت</h2>
      <div class="card">
        <div id="party-list"></div>
        <div id="infant-list"></div>
        <input type="hidden" name="party" id="party-json" value="">
      </div>
      <label class="check"><input type="checkbox" name="isPrivate" id="trip-private"><span>برايفت — المركب كله للضيوف دول</span></label>
      <div class="serial-low" id="serial-warn" hidden></div>
      <button class="primary" type="submit">إنشاء التكت </button>
      <button class="link" type="button" id="draft-drop">امسح المسودة وأبدأ من جديد</button>
      <div id="trip-err" class="err"></div>
    </form>
    <datalist id="trip-list">${trips.map((t) => `<option value="${esc(t)}">`).join('')}</datalist>
    <datalist id="boat-list">${boats.map((t) => `<option value="${esc(t)}">`).join('')}</datalist>
    <datalist id="cert-list">${['Open Water', 'Advanced Open Water', 'Rescue', 'Divemaster', 'Instructor'].map((t) => `<option value="${t}">`).join('')}</datalist>
    <datalist id="country-list">${['EGY','DEU','GBR','RUS','UKR','POL','CZE','AUT','CHE','ITA','FRA','NLD','BEL','SAU','ARE','KWT','QAT','BHR','OMN','JOR','LBN','ISR','USA','CAN','AUS','ESP','PRT','SWE','NOR','DNK','FIN','IRL','ROU','BGR','HUN','GRC','TUR','BRA','ARG','MEX','ZAF','IND','CHN','JPN','KOR','KAZ','BLR','LTU','LVA','EST','SVK','SVN','HRV','SRB']
      .map((c) => `<option value="${c}">`).join('')}</datalist>
    <datalist id="org-list">${['PADI', 'SSI', 'CMAS', 'NAUI', 'SDI/TDI', 'BSAC'].map((t) => `<option value="${t}">`).join('')}</datalist>
    <div class="btn-row"><button class="ghost" data-back="#/review">رجوع للباسبور</button></div>`,
    { active: 'new', back: '#/review' },
  );

  const form = $('#trip-form');
  bindListPickers();
  bindGuestPhone(form);
  // The party: guest 1 is the passport or the name typed above, and every extra
  // guest on the same ticket is a row here. Pax follows the party, so the boat
  // sheet counts the family and the money is charged once.
  let party = [];
  let infantParty = [];
  const partyBox = $('#party-list');
  const infantBox = $('#infant-list');
  // Twenty rows is the page, not the limit on people: a bigger party prints a
  // continuation sheet. The counter keeps a sanity bound far above a boat.
  const ROWS_MAX = 60;
  const peopleCount = () => 1 + party.length + infantParty.length;
  const partyJson = $('#party-json');
  const syncParty = () => {
    partyJson.value = JSON.stringify(party);
    const paxEl = form.querySelector('[name="pax"]');
    if (paxEl) paxEl.value = String(party.length + 1);
    // The counter is the number: it is never typed, and it can never disagree
    // with the blocks below it.
    const shown = $('#pax-value');
    if (shown) shown.textContent = String(party.length + 1);
    const infShown = $('#inf-value');
    if (infShown) infShown.textContent = String(infantParty.length);
    const infInput = $('#inf-input');
    if (infInput) infInput.value = String(infantParty.length);
    const minus = $('#pax-minus');
    const plus = $('#pax-plus');
    if (minus) minus.disabled = party.length === 0;
    if (plus) plus.disabled = peopleCount() >= ROWS_MAX;
    const iMinus = $('#inf-minus');
    const iPlus = $('#inf-plus');
    if (iMinus) iMinus.disabled = infantParty.length === 0;
    if (iPlus) iPlus.disabled = peopleCount() >= ROWS_MAX;
    // A hidden input fires no event of its own, so the draft write is nudged.
    partyJson.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const blockHtml = (g, i, kind) => {
    const drop = kind === 'infant' ? `data-drop-inf="${i}"` : `data-drop="${i}"`;
    const head = kind === 'infant' ? `رضيع ${i + 1}` : `ضيف ${i + 2}`;
    return `<div class="party-row${kind === 'infant' ? ' infant-row' : ''}" data-${kind === 'infant' ? 'irow' : 'row'}="${i}">
        <div class="party-head"><span class="party-n">${head}${kind === 'infant' ? ' <span class="chip">INF</span>' : ''}</span><button type="button" class="chip-btn" ${drop}>امسح</button></div>
        <div class="field-grid">
          <label>الاسم الأول<input data-f="firstName" dir="auto" value="${esc(g.firstName || '')}"></label>
          <label>اسم العائلة<input data-f="lastName" dir="auto" value="${esc(g.lastName || '')}"></label>
          <label>تاريخ الميلاد<input data-f="dob" type="date" value="${esc(g.dob || '')}"></label>
          <label>الجنس<select data-f="sex"><option value="">—</option><option value="M"${g.sex === 'M' ? ' selected' : ''}>M</option><option value="F"${g.sex === 'F' ? ' selected' : ''}>F</option></select></label>
          <div class="country-cell"><span class="lbl-row">الجنسية</span>${countryControl({ dataF: 'nationality', value: g.nationality || '' })}</div>
          <label>رقم الباسبور (اختياري)<input data-f="passportNumber" dir="ltr" value="${esc(g.passportNumber || '')}"></label>
          <label class="span2">ملاحظات (اختياري)<textarea data-f="notes" rows="2" dir="auto" placeholder="عربي أو إنجليزي">${esc(g.notes || '')}</textarea></label>
        </div>
      </div>`;
  };
  const paintParty = () => {
    if (!partyBox) return;
    partyBox.innerHTML = party.length
      ? party
          .map(
            (g, i) => `<div class="party-row" data-row="${i}">
        <div class="party-head"><span class="party-n">ضيف ${i + 2}</span><button type="button" class="chip-btn" data-drop="${i}">امسح</button></div>
        <div class="field-grid">
          <label>الاسم الأول<input data-f="firstName" dir="auto" value="${esc(g.firstName || '')}"></label>
          <label>اسم العائلة<input data-f="lastName" dir="auto" value="${esc(g.lastName || '')}"></label>
          <label>تاريخ الميلاد<input data-f="dob" type="date" value="${esc(g.dob || '')}"></label>
          <label>الجنس<select data-f="sex"><option value="">—</option><option value="M"${g.sex === 'M' ? ' selected' : ''}>M</option><option value="F"${g.sex === 'F' ? ' selected' : ''}>F</option></select></label>
          <div class="country-cell"><span class="lbl-row">الجنسية</span>${countryControl({ dataF: 'nationality', value: g.nationality || '' })}</div>
          <label>رقم الباسبور (اختياري)<input data-f="passportNumber" dir="ltr" value="${esc(g.passportNumber || '')}"></label>
          <label class="span2">ملاحظات (اختياري)<textarea data-f="notes" rows="2" dir="auto" placeholder="عربي أو إنجليزي">${esc(g.notes || '')}</textarea></label>
        </div>
      </div>`,
          )
          .join('')
      : '';
    for (const row of partyBox.querySelectorAll('[data-row]')) {
      const i = Number(row.dataset.row);
      for (const el of row.querySelectorAll('[data-f]')) {
        el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
          party[i][el.dataset.f] = el.value;
          syncParty();
        });
      }
    }
    if (infantBox) {
      infantBox.innerHTML = infantParty.length
        ? infantParty.map((g, i) => blockHtml(g, i, 'infant')).join('')
        : '';
      for (const row of infantBox.querySelectorAll('[data-irow]')) {
        const i = Number(row.dataset.irow);
        for (const el of row.querySelectorAll('[data-f]')) {
          el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
            infantParty[i][el.dataset.f] = el.value;
            syncParty();
          });
        }
      }
      for (const btn of infantBox.querySelectorAll('[data-drop-inf]')) {
        btn.onclick = async () => {
          const i = Number(btn.dataset.dropInf);
          const g = infantParty[i] || {};
          const filled = Object.values(g).some((v) => String(v == null ? '' : v).trim());
          if (filled && !(await askOk({ title: 'تمسح الرضيع؟', body: 'فيه بيانات مكتوبة.', ok: 'امسحه' }))) return;
          infantParty.splice(i, 1);
          paintParty();
          syncParty();
        };
      }
      bindCountryControls(infantBox);
    }
    bindCountryControls(partyBox);
    for (const btn of partyBox.querySelectorAll('[data-drop]')) {
      btn.onclick = async () => {
        const i = Number(btn.dataset.drop);
        const g = party[i] || {};
        const filled = Object.values(g).some((v) => String(v == null ? '' : v).trim());
        if (filled && !(await askOk({ title: 'تمسح الضيف؟', body: 'فيه بيانات مكتوبة.', ok: 'امسحه' }))) return;
        party.splice(i, 1);
        paintParty();
        syncParty();
      };
    }
    syncParty();
  };
  // − and + are the only way the count moves. Raising it adds a block, lowering
  // it takes the last one away, and a block that already has something typed in
  // it asks first: losing a name off a family ticket is not an undo away.
  const minusBtn = $('#pax-minus');
  // The total in front of the guest before the money changes hands: the price,
  // what has been paid and what is left, in the same money() the ticket uses.
  // An empty paid box means paid in full, exactly as the record is written.
  // The party is the guest rows themselves, and nothing else. The stepper only
  // adds and removes rows; it is not a second head count. A row with no name,
  // no surname and no passport is nobody: it is not charged and it does not
  // print. A row with a name and no passport — the «محجوز من غير باسبور» case —
  // is a real guest and is charged like anyone else.
  const rowVal = (el) => String((el && el.value) || '').trim();
  const namedParty = () => {
    const named = (first, last, pp) => !!(rowVal(first) || rowVal(last) || rowVal(pp));
    const g1 = named(form.querySelector('[name="firstName"]'), form.querySelector('[name="lastName"]'), form.querySelector('[name="passportNumber"]'));
    let heads = g1 ? 1 : 0;
    let children = g1 && (form.querySelector('#pax-type-input') || {}).value === 'child' ? 1 : 0;
    for (const row of partyBox ? partyBox.querySelectorAll('[data-row]') : []) {
      if (!named(row.querySelector('[data-f="firstName"]'), row.querySelector('[data-f="lastName"]'), row.querySelector('[data-f="passportNumber"]'))) continue;
      heads += 1;
      if (row.querySelector('[data-f="paxType"]') && row.querySelector('[data-f="paxType"]').value === 'child') children += 1;
    }
    // The infants are counted by their own counter, one row each, and they are
    // not heads: a ticket of two adults and one infant is two heads and one
    // infant, which is how the boat list counts them too.
    const infEl = form.querySelector('#inf-input');
    const infants = Math.max(0, Number(infEl && infEl.value) || 0);
    return { heads, children: Math.min(heads, children), infants };
  };
  const payLine = $('#pay-line');
  // A price the app works out for him: adults at the trip's adult price,
  // children at its child price. It fills the box and never locks it — he sells
  // to tourists who negotiate, so the moment he types his own number the app
  // stops refilling it. A trip with no child price uses the adult price for a
  // child and says so on the line, rather than inventing a number.
  let autoLast = '';
  let autoNote = '';
  const autoPrice = () => {
    const tripNameEl = form.querySelector('[name="tripName"]');
    const trip = state.lists.find((l) => l.type === 'trip' && l.name === (tripNameEl && tripNameEl.value));
    const priceEl = form.querySelector('[name="price"]');
    if (!trip || !priceEl) return;
    const adult = Number(trip.price);
    if (!Number.isFinite(adult) || adult <= 0) return;
    const childNum = Number(trip.priceChild);
    const hasChild = trip.priceChild != null && String(trip.priceChild).trim() !== '' && Number.isFinite(childNum) && childNum > 0;
    const child = hasChild ? childNum : adult;
    // An infant holds a place on the boat, so it can hold a price. A trip with
    // no infant price charges nothing for one, which is exactly what the app did
    // before the field existed.
    const infantNum = Number(trip.priceInfant);
    const hasInfant = trip.priceInfant != null && String(trip.priceInfant).trim() !== '' && Number.isFinite(infantNum) && infantNum > 0;
    const infant = hasInfant ? infantNum : 0;
    const { heads, children, infants } = namedParty();
    // A ticket is never sold to nobody: before the name is typed the party is
    // still one person, so a fixed trip price shows its own number from the
    // moment the trip is picked instead of a zero in a locked box.
    const adults = Math.max(1, heads - children);
    const total = Math.round((adults * adult + children * child + infants * infant) * 100) / 100;
    const cur = (form.querySelector('[name="currency"]') || {}).value || 'EUR';
    const typed = String(priceEl.value || '').trim();
    if (typed === '' || typed === autoLast) {
      priceEl.value = String(total);
      autoLast = String(total);
    }
    const bits = [`${adults} × ${money(adult, cur)}`];
    if (children) bits.push(`${children} × ${money(child, cur)}`);
    if (infants && hasInfant) bits.push(`${infants} × ${money(infant, cur)}`);
    autoNote = `${bits.join(' + ')}${children && !hasChild ? ' — ' + 'مفيش سعر طفل، حسبناه بسعر الكبير' : ''}`;
  };
  const paintPay = () => {
    autoPrice();
    if (!payLine) return;
    const priceEl = form.querySelector('[name="price"]');
    const paidEl = form.querySelector('[name="amountPaid"]');
    const curEl = form.querySelector('[name="currency"]');
    const typed = String(paidEl && paidEl.value != null ? paidEl.value : '').trim();
    const price = Number(priceEl && priceEl.value ? priceEl.value : 0) || 0;
    if (!price && typed === '') {
      payLine.textContent = '';
      return;
    }
    const paid = typed === '' ? price : Number(typed) || 0;
    const cur = (curEl && curEl.value) || 'EUR';
    // The box says what is wrong the moment it is wrong, instead of letting him
    // read a «-50» as a ticket total and only finding out at the day close.
    const problem = moneyProblem(price, paid);
    payLine.classList.toggle('err', !!problem);
    if (problem) {
      payLine.textContent = t(problem);
      return;
    }
    const words =
      getLang() === 'en' ? ['Total', 'Paid', 'Balance'] : ['الإجمالي', 'المدفوع', 'الباقي'];
    payLine.textContent = `${words[0]} ${money(price, cur)} · ${words[1]} ${money(paid, cur)} · ${words[2]} ${money(price - paid, cur)}${autoNote ? ` · ${autoNote}` : ''}`;
  };
  paintPay();
  form.addEventListener('input', paintPay);
  form.addEventListener('change', paintPay);
  paintPayCurrent = paintPay;

  const plusBtn = $('#pax-plus');
  if (plusBtn)
    plusBtn.onclick = () => {
      if (peopleCount() >= ROWS_MAX) {
        toast('العدد ده أكبر من أي مركب — كلم المدير لو محتاج أكتر.', 'err');
        return;
      }
      party.push({});
      paintParty();
    };
  const infPlus = $('#inf-plus');
  const infMinus = $('#inf-minus');
  if (infPlus)
    infPlus.onclick = () => {
      if (peopleCount() >= ROWS_MAX) {
        toast('العدد ده أكبر من أي مركب — كلم المدير لو محتاج أكتر.', 'err');
        return;
      }
      infantParty.push({});
      paintParty();
    };
  if (infMinus)
    infMinus.onclick = async () => {
      if (!infantParty.length) return;
      const last = infantParty[infantParty.length - 1] || {};
      const filled = Object.values(last).some((v) => String(v == null ? '' : v).trim());
      if (filled && !(await askOk({ title: 'تمسح الرضيع؟', body: 'فيه بيانات مكتوبة.', ok: 'امسحه' }))) return;
      infantParty.pop();
      paintParty();
    };
  if (minusBtn)
    minusBtn.onclick = async () => {
      if (!party.length) return;
      const last = party[party.length - 1] || {};
      const filled = Object.values(last).some((v) => String(v == null ? '' : v).trim());
      if (filled && !(await askOk({ title: 'تمسح الضيف؟', body: 'فيه بيانات مكتوبة.', ok: 'امسحه' }))) return;
      party.pop();
      paintParty();
    };
  bindCountryControls(form);
  paintParty();

  // The draft this seller left behind comes back exactly as he left it: every
  // field including the pickers and the passport-free name, the guests on the
  // ticket, the adult or child choice and the dive or snorkel mode. Nothing is
  // cleared on its own, and a redraw of this screen reads the copy in memory so
  // a tick cannot lose a keystroke typed a moment ago.
  let snorkelOnly = false;
  const draftNow = () => {
    const v = Object.fromEntries(new FormData(form).entries());
    v.__party = JSON.stringify(party);
    v.__infants = JSON.stringify(infantParty);
    v.__paxType = String((form.querySelector('#pax-type-input') || {}).value || 'adult');
    v.__mode = snorkelOnly ? 'snorkel' : 'dive';
    return v;
  };
  const setPaxType = (kind) => {
    const k = kind === 'child' ? 'child' : 'adult';
    for (const b of form.querySelectorAll('#pax-type [data-pax]')) b.classList.toggle('on', b.dataset.pax === k);
    const hidden = form.querySelector('#pax-type-input');
    if (hidden) hidden.value = k;
  };
  // What he has typed since this screen opened. A draft from an earlier visit
  // must never be poured into a new booking behind his back: it is offered, and
  // only fills the form when he presses «كمّل المسودة» (state.draft) or when it
  // is this session's own typing (state.tripDraft).
  const touched = new Set();
  // What a fresh ticket may inherit from the one before it: the boat and the
  // trip, because a desk does the same boat guest after guest. Never the guest:
  // a name, a date of birth, a passport, a room or a price from an abandoned
  // booking is the previous guest's, and handing it to the next one is the worst
  // thing this screen can do quietly.
  const SESSION_KEEP = new Set(['tripName', 'boatName']);
  const fillDraft = async () => {
    const continuing = !!state.continueDraft;
    const stored = state.tripDraft || (await readDraft());
    const v = stored && (stored.v || stored);
    if (!v) return;
    for (const [k, val] of Object.entries(v)) {
      if (k.startsWith('__')) continue;
      if (touched.has(k)) continue;
      if (!continuing && !SESSION_KEEP.has(k)) continue;
      for (const el of form.querySelectorAll(`[name="${k}"]`)) {
        if (el.type === 'checkbox') el.checked = val === 'on' || val === 'true' || val === true;
        else el.value = val == null ? '' : String(val);
      }
    }
    // A picker keeps its value in a hidden field and draws its own words, so
    // the words are redrawn here: the field then reads the hotel or the boat
    // instead of «اختار» over a value that is already there.
    for (const btn of form.querySelectorAll('[data-cpick]')) {
      const hidden = btn.closest('.country-ctl').querySelector('input');
      if (btn._label) btn._label(hidden ? hidden.value : '');
    }
    for (const type of Object.keys(PICK_KINDS)) {
      const btn = form.querySelector(`#pick-${type}`);
      const val = form.querySelector(`#pick-${type}-value`);
      if (btn && btn._label && val) btn._label(val.value);
    }
    setPaxType(v.__paxType);
    snorkelOnly = v.__mode === 'snorkel';
    $('#mode-dive').classList.toggle('on', !snorkelOnly);
    $('#mode-snorkel').classList.toggle('on', snorkelOnly);
    party = v.__party ? parseParty(v.__party) : [];
    infantParty = v.__infants ? parseParty(v.__infants) : [];
    paintParty();
    paintPay();
  };
  let keepT = null;
  const keep = (now) => {
    state.tripDraft = draftNow();
    // A fresh ticket does not overwrite the draft he abandoned until he has
    // actually filled something of his own into it. Without this, opening a new
    // booking erased the old draft the moment a picker changed, and «كمّل
    // المسودة» had nothing left to continue. The trip and the boat are the
    // session's own and do not count as filling anything in.
    // What counts as "he has filled something in": a value he typed, not a
    // field that always carries a default (the currency, the payment method,
    // the party type). Otherwise a form he never touched looks filled and
    // overwrites the draft he left behind.
    const MEANINGFUL = ['price', 'amountPaid', 'room', 'hotel', 'dob', 'nationality', 'passportNumber', 'priceAskPrice', 'priceAskReason'];
    const filled = MEANINGFUL.some((k) => String(state.tripDraft[k] == null ? '' : state.tripDraft[k]).trim() !== '');
    if (!state.continueDraft && !filled) return;
    clearTimeout(keepT);
    // A picker choice is a finished decision, so it is written at once. Typing
    // stays debounced, because every keystroke is not a decision.
    if (now) saveDraft(state.tripDraft);
    else keepT = setTimeout(() => saveDraft(state.tripDraft), 250);
  };
  const noteTouch = (e) => {
    const n = e.target && e.target.name;
    if (n) touched.add(n);
  };
  form.addEventListener('input', (e) => { noteTouch(e); keep(false); });
  form.addEventListener('change', (e) => { noteTouch(e); keep(true); });
  fillDraft();
  const drop = $('#draft-drop');
  if (drop)
    drop.onclick = async () => {
      clearTimeout(keepT);
      await dropDraft();
      state.draft = null;
      state.tripDraft = null;
      location.hash = '#/new';
    };
  let saving = false;
  // A guest added from a scheduled trip arrives with the date, boat and trip
  // already in the form: the seller only types the guest.
  if (state.schedulePick) {
    const p = state.schedulePick;
    state.schedulePick = null;
    for (const [name, val] of [['tripDate', p.date], ['boatName', p.boatName], ['tripName', p.tripName], ['tripTime', p.time]]) {
      const el = form.querySelector(`[name="${name}"]`);
      if (el && val) el.value = val;
    }
  }

  // The trip's own price is the default; the seller can still change it here.
  const prefillPrice = async () => {
    const tn = form.querySelector('[name="tripName"]').value.trim();
    const bn = form.querySelector('[name="boatName"]').value.trim();
    const dt = form.querySelector('[name="tripDate"]').value;
    const priceEl = form.querySelector('[name="price"]');
    if (!tn || !bn || !dt || !priceEl || priceEl.value) return;
    const trip = state.lists.find((l) => l.type === 'trip' && l.name === tn && l.active !== false);
    if (trip && trip.price != null && trip.price !== '') {
      priceEl.value = String(trip.price);
      const cur = form.querySelector('[name="currency"]');
      if (cur && trip.currency) cur.value = trip.currency;
      return;
    }
    const setup = await tripSetupFor(dt, bn, tn);
    if (setup && setup.price != null && setup.price !== '') priceEl.value = String(setup.price);
  };
  // A fixed trip price is the manager's, and the seller's box is the same box
  // with the number written in it and the keys taken away. He can still ask for
  // another price; the ticket saves at the fixed one until the manager says yes.
  const fixedTrip = () => {
    const tn = form.querySelector('[name="tripName"]').value.trim();
    const trip = state.lists.find((l) => l.type === 'trip' && l.name === tn && l.active !== false);
    const price = trip && trip.price != null && String(trip.price).trim() !== '' ? Number(trip.price) : null;
    return trip && trip.fixed && Number.isFinite(price) && price > 0 ? { trip, price } : null;
  };
  const lockPrice = () => {
    const priceEl = form.querySelector('[name="price"]');
    const box = form.querySelector('#price-lock');
    if (!priceEl || !box) return;
    const locked = fixedTrip();
    const on = !!locked && !isManager();
    priceEl.readOnly = on;
    box.hidden = !on;
    // A seller reads the trip's price instead of opening it: the numbers on a
    // trip are the manager's, and a line of text cannot be edited by mistake.
    const line = form.querySelector('#trip-price-line');
    if (line) {
      const tn = form.querySelector('[name="tripName"]').value.trim();
      const trip = state.lists.find((l) => l.type === 'trip' && l.name === tn && l.active !== false);
      const p = trip && trip.price != null && String(trip.price).trim() !== '' ? Number(trip.price) : null;
      line.textContent = !trip
        ? ''
        : p
          ? `${t('سعر الرحلة')}: ${money(p, trip.currency || currency())}${trip.fixed ? ` — ${t('سعر ثابت من المدير')}` : ''}`
          : t('المدير لسه محددش سعر للرحلة دي');
    }
    // The number itself is the trip's own prices for the party on the ticket,
    // which autoPrice() already writes; the lock only takes the keys away.
    if (on) autoPrice();
  };
  const priceAskBtn = form.querySelector('#price-ask-btn');
  if (priceAskBtn)
    priceAskBtn.onclick = () => {
      const locked = fixedTrip();
      if (!locked) return;
      const s = sheet(`<div class="pad form">
        <h3>طلب تعديل السعر</h3>
        <p class="hint">السعر الثابت ${esc(money(locked.price, locked.trip.currency || currency()))} — اكتب السعر اللي محتاجه والسبب، والمدير هو اللي يوافق.</p>
        <label>السعر المطلوب<input id="pa-price" type="number" step="0.01" min="0" max="${MAX_TICKET_MONEY}" value="${esc(String(locked.price))}"></label>
        <label>السبب<input id="pa-reason" type="text" autocomplete="off" placeholder="ليه السعر مختلف؟"></label>
        <button class="primary" id="pa-save" type="button">ابعت الطلب</button>
        <button class="ghost" type="button" data-close>رجوع</button>
      </div>`);
      s.el.querySelector('#pa-save').onclick = () => {
        const price = String(s.el.querySelector('#pa-price').value || '').trim();
        const reason = String(s.el.querySelector('#pa-reason').value || '').trim();
        const num = Number(price);
        if (!price || !Number.isFinite(num) || num <= 0) return toast('اكتب سعر صحيح', 'err');
        if (!reason) return toast('اكتب سبب التعديل', 'err');
        form.querySelector('#price-ask-price').value = String(num);
        form.querySelector('#price-ask-reason').value = reason;
        s.close();
        toast('الطلب هيروح للمدير مع التكت', 'ok');
      };
    };

  // The departure time is the schedule's, not the seller's memory: when the
  // trip, the boat and the date name a departure on the day's schedule, the
  // ticket takes that time. Typing one stops the app from touching it again.
  const prefillTime = () => {
    const tn = form.querySelector('[name="tripName"]').value.trim();
    const bn = form.querySelector('[name="boatName"]').value.trim();
    const dt = form.querySelector('[name="tripDate"]').value;
    const el = form.querySelector('[name="tripTime"]');
    if (!el || !tn || !bn || !dt || el.dataset.typed === '1') return;
    const e = scheduleOn(dt).find((x) => x.tripName === tn && x.boatName === bn && String(x.time || '').trim());
    if (e) el.value = e.time;
  };
  const timeEl = form.querySelector('[name="tripTime"]');
  if (timeEl) timeEl.addEventListener('input', () => { timeEl.dataset.typed = '1'; });
  for (const name of ['tripName', 'boatName', 'tripDate']) {
    const el = form.querySelector(`[name="${name}"]`);
    if (el) el.addEventListener('change', () => {
      prefillPrice();
      lockPrice();
    });
    if (el) el.addEventListener('change', prefillTime);
  }
  prefillTime();
  lockPrice();
  const setMode = (snorkel) => {
    snorkelOnly = snorkel;
    $('#mode-dive').classList.toggle('on', !snorkel);
    $('#mode-snorkel').classList.toggle('on', snorkel);
    // A snorkel booking has no level, no gas, no kit and no box: the three
    // sections belong to the diving ticket and they leave the screen with it.
    for (const id of ['#more-sec', '#dive-sec', '#dive-card', '#kit-sec', '#kit-card']) {
      const el = $(id);
      if (el) el.style.display = snorkel ? 'none' : '';
    }
    // The mode is part of the draft like anything else he chose.
    keep();
  };
  $('#mode-dive').onclick = () => setMode(false);
  $('#mode-snorkel').onclick = () => setMode(true);

  // The diving half of the form is the diving half of the ticket: on a snorkel
  // booking it is not shown and it is not saved. The segments write into hidden
  // inputs, because a button that looks chosen and a value the form sends are
  // two different things until they are wired together.
  const segPick = (root, attr, input, multi) => {
    const wrap = $(root);
    if (!wrap || !$(input)) return;
    wrap.querySelectorAll(`[data-${attr}]`).forEach((b) => {
      b.onclick = () => {
        wrap.querySelectorAll(`[data-${attr}]`).forEach((x) => x.classList.toggle('on', x === b));
        $(input).value = b.dataset[attr];
        keep();
      };
    });
  };
  segPick('#gas-seg', 'gas', '#gas-input');
  segPick('#nx-seg', 'nx', '#nx-input');
  segPick('#med-seg', 'med', '#med-input');
  segPick('#rel-seg', 'rel', '#rel-input');
  const kitBoxes = form.querySelectorAll('[data-kit]');
  const kitSync = () => {
    const picked = [...kitBoxes].filter((c) => c.checked).map((c) => c.dataset.kit);
    const hid = $('#kit-input');
    if (hid) hid.value = picked.join(',');
  };
  kitBoxes.forEach((c) => (c.onchange = kitSync));

  // The numbers on the phone are what the boat sells from. When they run low he
  // is told here, before he is in front of a guest with no signal — and the
  // ticket still writes, with a provisional number, if they run out.
  serialBlocks()
    .then((b) => {
      const n = heldTotal(b);
      const box = $('#serial-warn');
      if (!box || n >= SERIAL_LOW) return;
      box.hidden = false;
      box.textContent = `فاضل ${n} رقم تكت على الموبايل — لو النت قطع، التكت هيتكتب برقم مؤقت ويتظبط لوحده لما يرجع.`;
    })
    .catch(() => {});

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (form._normalizePhone) form._normalizePhone();
    const v = Object.fromEntries(new FormData(form).entries());
    const problems = [];
    // A booking with no name is not a booking: it would save a nameless row and
    // the list would look empty to whoever went looking for the guest. The name
    // comes from the passport review screen or, without a passport, from this
    // form, so the check looks at both.
    const merged = { ...(state.draft || {}), ...v };
    // Guest 1 is whatever the passport read or the form typed; the rest of the
    // party comes from the guest rows.
    const party = [guestOfBooking(merged), ...parseParty(v.party)];
    // The hotel is optional: a guest who has not said where he is staying
    // still gets a ticket, and the ticket simply prints no hotel.
    // A missing field is named in the screen's own language: the label and the
    // word after it, both through the dictionary.
    // The field's own name, through the dictionary the form's labels use, so a
    // field can never be Arabic on the form and English in the error.
    const missing = (label) => (getLang() === 'en' ? `${t(label)} is missing` : `${label} ناقص`);
    for (const field of ['firstName', 'lastName', 'tripDate', 'tripName', 'boatName', 'price']) {
      if (!String(merged[field] || '').trim()) problems.push(missing(fieldLabel(field)));
    }
    // A room belongs to a hotel: a walk-in with no hotel is ticketed without
    // one, and only a guest who names a hotel has to name the room in it.
    if (String(merged.hotel || '').trim() && !String(merged.room || '').trim()) problems.push(missing(fieldLabel('room')));
    // What was taken can never be more than the ticket costs. A paid of 50
    // against a price of 45.55 printed a balance of minus four forty-five in the
    // guest's hand and put fifty into the day's takings against forty-five
    // fifty-five of revenue: the drawer stops reconciling with the report. The
    // change is handed over at the desk; the ticket records the price.
    const priceNum = Math.round(Number(String(merged.price || '').replace(',', '.')) * 100) / 100;
    const paidRaw = String(merged.amountPaid == null ? '' : merged.amountPaid).trim();
    const paidNum = paidRaw === '' ? priceNum : Math.round(Number(paidRaw.replace(',', '.')) * 100) / 100;
    if (Number.isFinite(priceNum) && Number.isFinite(paidNum) && paidNum > priceNum + 0.004) {
      problems.push(
        getLang() === 'en'
          ? `Paid ${money(paidNum, merged.currency || 'EUR')} is more than the price ${money(priceNum, merged.currency || 'EUR')} — record the price and hand the change back to the guest.`
          : `المدفوع ${money(paidNum, merged.currency || 'EUR')} أكبر من السعر ${money(priceNum, merged.currency || 'EUR')} — سجّل السعر، والباقي رجّعه للضيف.`,
      );
    }
    if (v.isPrivate) {
      const others = boatBookingsOn(String(v.tripDate || ''), String(v.tripName ? v.boatName : '').trim());
      if (others.length)
        problems.push(
          getLang() === 'en'
            ? `This boat already has ${countPhrase(others.length, 'booking')} on that day — a private trip needs an empty boat.`
            : `المركب عليه ${countPhrase(others.length, 'booking')} في اليوم ده — البرايفت مش ممكن غير على مركب فاضي.`,
        );
    }
    if (problems.length) {
      const noTrips = !state.lists.some((l) => l.type === 'trip' && l.active !== false);
      $('#trip-err').innerHTML =
        problems.map((p) => `<div>• ${esc(p)}</div>`).join('') +
        (noTrips ? `<div>${esc(t('مفيش رحلات متسجلة — المدير يضيفها من «القوائم».'))}</div>` : '');
      toast('لسه فيه حاجات ناقصة', 'err');
      return;
    }
    // A date in the past is allowed — he may be writing up yesterday's paper —
    // but it must not happen by accident, because that booking never lands in
    // today's takings.
    const d = String(v.tripDate || '');
    if (d && d < todayISO()) {
      const past = await askPastDate(d);
      if (!past) return;
    }
    if (saving) return;
    saving = true;
    // A draft write that was already queued must not land after the ticket is
    // saved, or the finished ticket would leave a draft behind it.
    clearTimeout(keepT);
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    btn.textContent = 'بيتحفظ…';
    try {
      // The date was confirmed on this screen a moment ago; asking again inside
      // the save made him tap «أيوة» twice for the same ticket.
      const saved = await saveBooking({ ...state.draft, ...v, idCard: !!(state.scan && state.scan.idCard), snorkelOnly, guests: party, infantGuests: infantParty }, { pastConfirmed: true });
      if (!saved) {
        // He looked at the ticket already holding that passport and came back:
        // nothing was written, and the form is still his to fix.
        btn.disabled = false;
        btn.textContent = 'إنشاء التكت ';
        return;
      }
      await ensureHotel(v.hotel);
      // The booking has to be readable back before the screen says it is done:
      // a save that silently went nowhere is the one thing worse than an error.
      const back = await store.get(saved.id);
      if (!back) throw new Error('الحجز مش موجود في التخزين بعد الحفظ — ' + saved.id);
      state.scan = null;
      state.draft = null;
      state.tripDraft = null;
      state.continueDraft = false;
      await dropDraft();
      // The ticket goes to the guest's WhatsApp as soon as it exists. A phone
      // browser blocks a window opened after an await, so the open is attempted
      // here and, if it is refused, the ticket screen carries the button that
      // does the same thing — the send never fails silently.
      const cust = waDigits(back.guestPhone);
      state.waBlocked = null;
      if (cust) {
        const win = window.open(waComposeLink(cust, customerMessage(back)), '_blank');
        if (!win) state.waBlocked = saved.id;
      }
      // Opening the list later lands on the day this booking belongs to.
      state.listPrefilter = { date: saved.tripDate };
      location.hash = '#/booking/' + saved.id;
    } catch (err) {
      await logError('trip submit', err, { fields: Object.keys(v || {}).length });
      btn.disabled = false;
      btn.textContent = 'إنشاء التكت ';
      const box = $('#trip-err');
      if (box) box.innerHTML = '<div>مقدرتش أحفظ الحجز: ' + esc(err.message || err) + '</div>';
      toast('مقدرتش أحفظ: ' + (err.message || err), 'err');
    } finally {
      saving = false;
    }
  });
}

// A hotel typed at the counter is remembered, marked as coming from a booking so
// the manager can tidy the name or fill in the English one later.
async function ensureHotel(name) {
  const n = String(name || '').trim();
  if (!n) return;
  const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const known = state.lists.some(
    (l) =>
      l.type === 'hotel' &&
      (norm(l.name) === norm(n) || norm(l.nameEn) === norm(n) || (l.aliases || []).some((a) => norm(a) === norm(n))),
  );
  if (known) return;
  const id = listId('hotel', n);
  if (state.lists.some((l) => l.id === id)) return;
  await store.put(
    'list',
    { id, type: 'hotel', name: n, nameEn: '', aliases: [], active: true, fromBooking: true, createdAt: new Date().toISOString() },
    id,
  );
  await reload();
  syncNow();
}

// A serial is never issued twice. The centre keeps a counter per day; the next
// number is the higher of that counter and the count of serials already out,
// and it steps forward until the number is unused on every booking this phone
// holds — including one that came in from another device a moment ago.
const SERIAL_PREFIX = 'HRG';


// Local wall-clock stamp: toISOString is UTC, and a cancellation at 00:10 in
// Cairo would print as yesterday.
function stampLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// A device tag, minted once and kept on this phone. Two phones booking offline
// on the same day both count from what they hold, so the counter alone can
// produce the same serial twice; the tag makes the two strings different and
// the number still reads in order on the paper. Serials already written keep
// their old shape (HRG-261217-018) and still read, sort and search as before.
async function deviceTag() {
  let tag = await meta.get('deviceTag').catch(() => null);
  if (!tag) {
    const bytes = new Uint8Array(2);
    crypto.getRandomValues(bytes);
    tag = [...bytes].map((x) => x.toString(36).padStart(2, '0')).join('').toUpperCase().slice(0, 3);
    await meta.set('deviceTag', tag).catch(() => {});
  }
  return tag;
}

// The day's numbers, from the centre. A block of them arrives in one answer and
// is kept on the phone, so a phone with no signal sells from its own block and
// still cannot land on another phone's number. A device that has never reached
// the server has no block: it falls back to its own counter and the device tag,
// which keeps the whole serial unique but not the number inside it.
// The number a ticket carries, whichever shape it was issued in. The counter
// carries forward from the highest number the centre has on a ticket, so a
// fresh server counter can never hand out a number that is already on paper.
function serialNumber(serial) {
  const v = String(serial || '').trim();
  let m = v.match(/^HRG(\d{8})(\d+)$/);
  if (m) return Number(m[2]) || 0;
  m = v.match(/^HRG-\d{6}-(\d{1,4})(?:-[A-Za-z0-9]{2,4})?$/);
  if (m) return Number(m[1]) || 0;
  m = v.match(/^[A-Za-z]{2,5}-(\d{1,4})$/);
  if (m) return Number(m[1]) || 0;
  if (/^\d+$/.test(v)) return Number(v) || 0;
  return 0;
}

// The number printed on the paper is the number he types back. A ticket sold
// with a real block carries HRG251225 07; one sold offline carries the
// provisional number this phone minted, HRG-251225-7-4Z1, tag and all. Matching
// only the digits inside the typed text found nothing for the provisional ones —
// their digits are a date and a counter, not the ticket — so a paper printed on
// a phone that had no block could not be found by the number on it.
function findBookingBySerial(input) {
  const typed = String(input == null ? '' : input).trim().toUpperCase().replace(/\s+/g, '');
  if (!typed) return null;
  const all = state.bookings || [];
  const flat = (v) => String(v == null ? '' : v).trim().toUpperCase().replace(/[\s-]/g, '');
  const want = flat(typed);
  const exact = all.find((b) => flat(b.serial) === want);
  if (exact) return exact;
  // A bare number still finds a real ticket, and the newest of two tickets that
  // share a number is the one he means.
  if (/^\d{1,4}$/.test(typed)) {
    const n = Number(typed);
    const same = all.filter((b) => serialNumber(b.serial) === n);
    if (same.length) return same.slice().sort((a, b) => String(b.serial).localeCompare(String(a.serial)))[0];
  }
  // The paper pads an old number back to three digits; the store may hold 14.
  return all.find((b) => flat(padSerial(b.serial)) === want) || null;
}

// The highest number the centre has already printed, on any day.
function centreFloor() {
  return (state.bookings || []).reduce((m, x) => Math.max(m, serialNumber(x.serial)), 0);
}

async function serialBlocks() {
  return (await meta.get('serialBlocks').catch(() => null)) || {};
}

async function saveBlocks(b) {
  await meta.set('serialBlocks', b).catch(() => {});
}

const SERIAL_BLOCK = 100;
// A phone is on a boat for hours with no signal, so it carries a hundred
// numbers: more than a full day of selling. The server hands out fifty at a
// time, so a hundred arrives as two blocks, each its own range — two ranges
// that touch are still a hundred numbers in a row, and a range is never wider
// than what the server actually gave.
const SERIAL_CHUNK = 50;
// The next block is fetched in the background as soon as the phone is online
// with fewer than twenty numbers left, so the seller never waits and never
// meets the refusal line.
const SERIAL_LOW = 20;

// Every range of numbers this phone holds, in the order they were given.
function liveRanges(b) {
  return (Array.isArray(b && b.ranges) ? b.ranges : []).filter((r) => r && Number(r.next) <= Number(r.to));
}

function heldTotal(b) {
  return liveRanges(b).reduce((n, r) => n + (Number(r.to) - Number(r.next) + 1), 0);
}

function highestHeld(b) {
  return liveRanges(b).reduce((m, r) => Math.max(m, Number(r.to)), 0);
}

async function fetchChunk(floor) {
  const got = await reserveSerials({ day: todayISO(), size: SERIAL_CHUNK, floor });
  if (!got || got.error || !Number.isFinite(Number(got.from))) return null;
  return { from: Number(got.from), to: Number(got.to), next: Number(got.from) };
}

async function takeBlockNumber() {
  const b = await serialBlocks();
  const list = liveRanges(b);
  if (list.length) {
    const r = list[0];
    const n = Number(r.next);
    r.next = n + 1;
    b.ranges = list;
    await saveBlocks(b);
    topUpSoon();
    return n;
  }
  const fresh = await fetchChunk(Math.max(centreFloor(), highestHeld(b)));
  if (!fresh) return null;
  const n = Number(fresh.next);
  const b2 = await serialBlocks();
  b2.ranges = [...liveRanges(b2), { ...fresh, next: n + 1 }];
  await saveBlocks(b2);
  return n;
}

// The next numbers, fetched while there is still something to sell with, so the
// seller never sees a wait and the phone is never caught with nothing left.
let topUpBusy = false;
async function topUpNow() {
  if (topUpBusy) return;
  topUpBusy = true;
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    let b = await serialBlocks();
    if (heldTotal(b) >= SERIAL_LOW) return;
    // Two chunks at most per pass: that is the hundred the phone should carry.
    for (let i = 0; i < 2; i++) {
      if (heldTotal(b) >= SERIAL_BLOCK) break;
      const floor = Math.max(centreFloor(), highestHeld(b));
      const fresh = await fetchChunk(floor);
      if (!fresh) break;
      b = await serialBlocks();
      b.ranges = [...liveRanges(b), fresh];
      await saveBlocks(b);
    }
  } catch (e) {
    /* the numbers in hand still sell tickets */
  } finally {
    topUpBusy = false;
  }
}

// Called after a number is issued. It never blocks the seller: the fetch runs
// on its own and the ticket is already numbered.
function topUpSoon() {
  setTimeout(() => { topUpNow(); }, 50);
}

// A number this phone mints for itself when it holds no block and cannot reach
// the server: the day's count it can see, with the device tag on the end. Two
// phones selling on the same boat with no signal cannot land on the same
// string, and the paper still reads as a ticket number. It is provisional on
// the record, and takes a real number the moment the server is reached.
async function provisionalSerial(tripDate) {
  const issue = (tripDate || todayISO()).slice(0, 10);
  const tag = await deviceTag();
  let n = Math.max(centreFloor(), highestHeld(await serialBlocks())) + 1;
  let candidate = `${formatSerial(n, issue)}-${tag}`;
  let guard = 0;
  while (state.bookings.some((x) => x.serial === candidate) && guard++ < 500) {
    n += 1;
    candidate = `${formatSerial(n, issue)}-${tag}`;
  }
  return candidate;
}

// The serial. A number from the phone's own block when it holds one; with no
// block and no server, the ticket is still written — a guest standing at the
// desk on a boat with no signal is sold a ticket, not sent away — and carries a
// provisional number this phone minted. `provisional` says which kind it is,
// and the record keeps it so the number can be set right later.
async function nextSerial(tripDate) {
  const issue = (tripDate || todayISO()).slice(0, 10);
  for (let i = 0; i < 3; i++) {
    const n = await takeBlockNumber();
    if (n == null) break;
    const candidate = formatSerial(n, issue);
    if (!state.bookings.some((x) => x.serial === candidate)) return { serial: candidate, provisional: false };
  }
  return { serial: await provisionalSerial(tripDate), provisional: true };
}

// A provisional number is a promise, not a name: as soon as a real block lands,
// the ticket takes a number the centre handed out, and the number it carried
// stays on the record so a ticket already on paper can still be found by it.
let renumberBusy = false;
async function renumberProvisional() {
  if (renumberBusy) return 0;
  const rows = (state.bookings || []).filter((b) => b.serialProvisional && !b.cancelled);
  if (!rows.length) return 0;
  renumberBusy = true;
  try {
    let done = 0;
    for (const b of rows) {
      const n = await takeBlockNumber();
      if (n == null) break;
      const issue = (b.tripDate || todayISO()).slice(0, 10);
      const candidate = formatSerial(n, issue);
      if (state.bookings.some((x) => x.serial === candidate)) continue;
      const r = await patchBk(b.id, { serial: candidate, serialPrev: b.serial, serialProvisional: false });
      if (!r) continue;
      b.serial = candidate;
      b.serialProvisional = false;
      done += 1;
    }
    if (done) {
      await logEvent(`اتظبط رقم ${done} تكت كان برقم مؤقت — الأرقام الحقيقية وصلت`, { kind: 'booking' });
      syncNow();
    }
    return done;
  } finally {
    renumberBusy = false;
  }
}

// Blocks for the days he is likely to sell into, fetched once a day while there
// is a connection: a phone that loses signal in the morning can still number
// every ticket it writes.
let serialBlocksBusy = false;
async function ensureSerialBlocks() {
  // Sign-in and the first finished sync can both land in the same second. One
  // pass is enough, and a second would spend a whole block for nothing.
  if (serialBlocksBusy) return;
  serialBlocksBusy = true;
  try {
    const b = await serialBlocks();
    if (heldTotal(b) >= SERIAL_LOW) return;
    const tried = Number((await meta.get('serialBlocksTried')) || 0);
    if (tried && Date.now() - tried < 15 * 60 * 1000) return;
    const floor = Math.max(centreFloor(), highestHeld(b));
    const got = await reserveSerials({ day: todayISO(), size: SERIAL_CHUNK, floor });
    if (!got || got.error) {
      if (got && [400, 401, 403, 404].includes(Number(got.error))) {
        await meta.set('serialBlocksTried', Date.now()).catch(() => {});
      }
      return;
    }
    const b2 = await serialBlocks();
    b2.ranges = [...liveRanges(b2), { from: Number(got.from), to: Number(got.to), next: Number(got.from) }];
    await saveBlocks(b2);
    await meta.set('serialBlocksFor', todayISO()).catch(() => {});
    topUpSoon();
  } catch (e) {
    /* numbering still works from whatever block is on the phone */
  } finally {
    serialBlocksBusy = false;
  }
}

// The most one ticket can be worth. A dive ticket is tens or hundreds in any
// currency he trades in; a hundred thousand is far above the largest party on
// the biggest boat and far below the number that arrives from a stuck key. The
// price box had no ceiling at all, and 999999999 went straight into the day's
// takings.
const MAX_TICKET_MONEY = 100000;

function priceOf(v) {
  return Number(v.price || 0) || 0;
}

// What is wrong with the money he typed, in his words, or an empty string. The
// field refuses it as he types and saveBooking refuses it again before the
// ticket is written: a negative price is not a discount, it is a hole in the
// day's takings, and the seller's home printed it as «€ -50 محصّل».
function moneyProblem(price, paid) {
  if (!Number.isFinite(price) || !Number.isFinite(paid)) return 'اكتب السعر والمدفوع أرقام';
  if (price < 0) return 'السعر مش ممكن يكون بالسالب';
  if (paid < 0) return 'المدفوع مش ممكن يكون بالسالب';
  if (price > MAX_TICKET_MONEY) return 'السعر أكبر من الحد الأقصى للتكت';
  if (paid > MAX_TICKET_MONEY) return 'المدفوع أكبر من الحد الأقصى للتكت';
  return '';
}

// How the ticket's price was reached, in one line under it: the trip's two
// prices times the party. A number the seller typed himself says so, so nobody
// later mistakes it for the app's own sum.
function priceWorkLine(bk) {
  if (bk.priceAdult == null) return '';
  const split = partySplit(bk);
  const bits = [`${split.adults} × ${money(bk.priceAdult, bk.currency)}`];
  if (split.children) bits.push(`${split.children} × ${money(bk.priceChild == null ? bk.priceAdult : bk.priceChild, bk.currency)}`);
  let line = `${bits.join(' + ')}`;
  if (bk.childFellBack && split.children) line += ` — ${t('مفيش سعر طفل، حسبناه بسعر الكبير')}`;
  if (!bk.priceAuto) line += ` — ${t('السعر متعدل بإيد البائع')}`;
  return `<div class="kv-row"><span>${esc(t('حساب السعر'))}</span><b dir="auto">${esc(line)}</b></div>`;
}

// Adults and children on a ticket, and what the trip's own two prices make of
// them. A trip with no child price uses the adult price for the child and says
// so, instead of inventing a number nobody set.
function partySplit(b) {
  const gs = guestList(b || {});
  const children = gs.filter((g) => g && g.paxType === 'child').length;
  return { adults: Math.max(0, gs.length - children), children };
}
function priceFromTrip(trip, split) {
  if (!trip) return null;
  const adult = Number(trip.price);
  if (!Number.isFinite(adult) || adult <= 0) return null;
  const raw = trip.priceChild;
  const num = Number(raw);
  const hasChild = raw != null && String(raw).trim() !== '' && Number.isFinite(num) && num > 0;
  const child = hasChild ? num : adult;
  const total = Math.round((split.adults * adult + split.children * child) * 100) / 100;
  return { total, adult, child: hasChild ? child : null, fellBack: !hasChild };
}

function paidOf(v) {
  const typed = String(v.amountPaid == null ? '' : v.amountPaid).trim();
  if (typed === '') return priceOf(v);
  return Number(typed) || 0;
}

// --- the same passport twice on the same day ------------------------------
// Not an error and never a block: the guest may be diving twice, a digit may
// have been mistyped, or the ticket may have been written twice. The guard
// shows the ticket that already holds that number and lets him decide.
function passportKey(v) {
  return String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, '');
}

// The passport number is the one thing two tickets for one person share, so a
// repeat guest was caught by it. A guest written in without a passport was not
// looked for at all: the same person twice on the same day, two tickets, two
// charges, and no word. The name is a weaker key, so it is only used when
// neither side has a number, and the sheet says which one matched.
function nameKeyOf(g) {
  return String(((g && g.firstName) || '') + ' ' + ((g && g.lastName) || ''))
    .replace(/[\u064B-\u0652\u0670]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function duplicatePassports({ date, guests, ignoreId }) {
  const all = (guests || []).filter((g) => g && nameKeyOf(g).length >= 2);
  const byNum = all.filter((g) => !g.noPassport && passportKey(g.passportNumber));
  const byName = all.filter((g) => !passportKey(g.passportNumber));
  if (!date || (!byNum.length && !byName.length)) return [];
  const hits = [];
  for (const b of state.bookings) {
    if (b.cancelled || b.id === ignoreId || b.tripDate !== date) continue;
    for (const g of guestList(b)) {
      const k = g.noPassport ? '' : passportKey(g.passportNumber);
      if (k) {
        if (byNum.some((m) => passportKey(m.passportNumber) === k)) hits.push({ kind: 'passport', booking: b, guest: g, passportNumber: k, name: nameKeyOf(g) });
        continue;
      }
      const nk = nameKeyOf(g);
      if (!nk || nk.length < 2) continue;
      if (byName.some((m) => nameKeyOf(m) === nk)) hits.push({ kind: 'name', booking: b, guest: g, passportNumber: '', name: nk });
    }
  }
  // One line per ticket: a ticket that carries the same number twice (the guest
  // row and an extra guest row) is still one ticket to go and look at.
  const seen = new Set();
  return hits.filter((h) => {
    const k = `${h.booking.id}|${h.kind}|${h.passportNumber || h.name}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// True to carry on saving, false when he went back to look at the other ticket.
function confirmDuplicates({ date, guests, ignoreId }) {
  const hits = duplicatePassports({ date, guests, ignoreId });
  if (!hits.length) return Promise.resolve(true);
  return new Promise((resolve) => {
    let answered = false;
    const s = sheet(
      `<h2 class="section">${esc(hits.some((h) => h.kind === 'passport') ? t('الرقم ده متسجل قبل كده النهاردة') : t('الاسم ده متسجل قبل كده النهاردة'))}</h2>
      <div class="card">
        ${hits
          .map(
            (h) => `<div class="staff-row"><div class="staff-main">
              <div class="staff-name" dir="auto">${esc(guestName(h.guest) || '—')} · ${h.kind === 'passport' ? `<span dir="ltr">${esc(h.passportNumber)}</span>` : esc(t('من غير رقم باسبور'))}</div>
              <div class="staff-role" dir="auto">${esc(h.booking.serial || '—')} · ${esc(h.booking.sellerName || '—')} · ${esc(h.booking.tripName || '—')} · ${esc(boatPair(h.booking.boatName) || '—')}</div>
            </div></div>`,
          )
          .join('')}
      </div>
      <p class="hint">${esc(t('ممكن يكون ضيف جه قبل كده، أو رقم مكتوب غلط، أو تكت اتكتب مرتين. بص على التكت التاني الأول.'))}</p>
      <button class="primary" id="dup-go" type="button">${esc(t('احفظ برضه'))}</button>
      <button class="ghost" type="button" data-close>${esc(t('رجوع'))}</button>`,
      { onClose: () => { if (!answered) resolve(false); } },
    );
    s.el.querySelector('#dup-go').onclick = () => {
      answered = true;
      s.close();
      resolve(true);
    };
  });
}

async function saveBooking(v, opts = {}) {
  // The write path itself refuses a role that cannot sell, not only the screen
  // in front of it: a ticket must never be writable from a screen that was
  // added later and forgot the check.
  if (!canSell()) {
    // The one refusal on this path that used to say nothing: the screen went
    // quiet and the desk read it as a dead button.
    toast(t2('الحساب ده مش بيبيع — التكت بيتعمل من حساب بائع أو مدير', 'This account cannot sell. A ticket is written from a seller or manager account'), 'err');
    return null;
  }
  if (await licenceLock('مش هينفع تسجل جديد')) return null;
  // The second refusal, on the way to the record: the box can be bypassed by a
  // screen that sets the value itself, and the ticket is the thing that must
  // never carry a negative or an absurd amount.
  const moneyBad = moneyProblem(priceOf(v), paidOf(v));
  if (moneyBad) {
    toast(moneyBad, 'err');
    return null;
  }
  // A row he opened and left empty is worth one sentence, at the moment he
  // saves. It used to be written on the ticket as well, which meant every
  // ticket sold kept saying it for ever, and said the wrong number when the
  // count was wrong. The record does not carry it any more.
  const blankOpened = (Array.isArray(v.guests) ? v.guests : []).filter(
    (g) => !(String((g && g.firstName) || '').trim() || String((g && g.lastName) || '').trim() || String((g && g.passportNumber) || '').trim()),
  ).length;
  if (blankOpened > 0) {
    toast(
      blankOpened === 1
        ? 'سيبت صف فاضي — مش محسوب في عدد الضيوف'
        : blankOpened === 2
          ? 'سيبت صفين فاضيين — مش محسوبين في عدد الضيوف'
          : `سيبت ${blankOpened} صفوف فاضية — مش محسوبين في عدد الضيوف`,
    );
  }
  const scan = state.scan;
  const id = uid();
  // The number: from the phone's block, or — with no block and no signal —
  // minted here with this device's tag, so the guest is sold a ticket and the
  // number is set right when the server is reached.
  const issued = await nextSerial(v.tripDate);
  const serial = issued.serial;
  if (!serial) {
    toast('مش عارف يطلع رقم للتكت — جرّب تاني', 'err');
    return null;
  }
  // A row with nothing in it is not a guest: it is a block he opened and did
  // not fill. It is dropped here, before anything counts it.
  const named = (g) =>
    !!(String(g && g.firstName || '').trim() || String(g && g.lastName || '').trim() || String(g && g.passportNumber || '').trim());
  const allRows = Array.isArray(v.guests) ? v.guests : [];
  const named2 = allRows.filter(named);
  // Some paths hand the party over with guest 1 already in it, holding the
  // booking's own name. That row is the leader, not a second person: it is the
  // form's own name fields, and counting it again put a duplicate on the ticket
  // and a phantom line on the boat list.
  const leaderKey = (x) => `${String(x.firstName || '').trim()} ${String(x.lastName || '').trim()}`.toLowerCase().replace(/\s+/g, ' ');
  const ppKey = (x) => String(x || '').trim().toUpperCase();
  const headRow = named2[0];
  // The leader is the booking's own name fields. On a passport ticket that row
  // also carries the same passport number, and the old test only dropped it when
  // it had no number — so every passport ticket kept its holder twice: counted
  // on the ticket, printed twice on the guest copy and twice on the boat list.
  const isLeader =
    !!headRow &&
    leaderKey(headRow) === leaderKey(v) &&
    (ppKey(headRow.passportNumber) === ppKey(v.passportNumber) ||
      (!ppKey(headRow.passportNumber) && !ppKey(v.passportNumber)));
  const partyRows = isLeader ? named2.slice(1) : named2;
  const partyCount = 1 + partyRows.length;
  // An infant row he opened and left empty is not a baby: it must not reach the
  // record, or the ticket counts a person who is not there.
  const infantRows = (Array.isArray(v.infantGuests) ? v.infantGuests : []).filter(named);
  // How many blocks he opened and left empty: the rows with no name and no
  // passport in them. Counted here and said here, once, at the moment of
  // saving. It is not stored on the ticket: a number written into the record
  // is read back for ever, so a ticket sold under an older count kept claiming
  // an empty row that was never there.
  const blankRows = allRows.length - named2.length;
  const record = {
    id,
    serial,
    // True when this phone minted the number itself because it had no block and
    // no signal: renumberProvisional() replaces it once the server answers.
    serialProvisional: !!issued.provisional,
    tripDate: v.tripDate,
    tripName: String(v.tripName || '').trim(),
    boatName: String(v.boatName || '').trim(),
    hotel: String(v.hotel || '').trim(),
    room: String(v.room || '').trim(),
    roomsCount: roomCount(v.room),
    price: priceOf(v),
    // The trip's two prices and the party the price was worked out from, kept on
    // the ticket so the paper can show the sum and the day sheet can be read
    // back later. priceAuto says the seller took the computed number as it was;
    // a number he typed over is his, and nothing recalculates it behind him.
    priceAdult: null,
    priceChild: null,
    childFellBack: false,
    priceAuto: false,
    // Paid defaults to the price: a seller who leaves it empty has taken the
    // whole amount, and the ticket must not read "paid 0" against a price.
    amountPaid: paidOf(v),
    // How the money was taken. The day close prints it against every ticket, so
    // it is recorded with the ticket rather than guessed at closing time.
    payMethod: String(v.payMethod || '').trim() || 'cash',
    currency: v.currency || currency(),
    // The party is the pax, counted from the guest rows that actually carry a
    // person: guest 1 is the booking's own name fields, plus every extra row
    // that has a name or a passport in it. The number is never read from the
    // counter on its own, so a row left blank cannot make the ticket claim a
    // head that is not on the boat list, and the boat list cannot print fewer
    // lines than the ticket says.
    pax: partyCount,
    // Guest 1 is the booking's own fields; this holds the rest of the party.
    guests: partyRows.map((g) => ({
      // Each row carries its own kind. The adult/child switch on the form is
      // guest 1's, and copying it onto every row made a party of one child and
      // one adult read as two children on the ticket — and priced as two.
      paxType: g.paxType === 'child' ? 'child' : 'adult',
      firstName: String(g.firstName || '').trim(),
      lastName: String(g.lastName || '').trim(),
      dob: g.dob || '',
      sex: g.sex || '',
      nationality: iso3(g.nationality),
      passportNumber: String(g.passportNumber || '').toUpperCase().trim(),
      issuingCountry: iso3(g.issuingCountry),
      passportExpiry: g.passportExpiry || '',
      // A guest with no passport number on the ticket is a guest who was not
      // checked, and the paper has to say so, exactly as it does for guest 1.
      noPassport: g.noPassport === true || !String(g.passportNumber || '').trim(),
      notes: String(g.notes || '').trim(),
      boardedAt: g.boardedAt || null,
    })),
    // Infants are people on the boat list with their own row and their own data;
    // the count stays on the record because the money and the day sheet read it.
    infantGuests: infantRows.map((g) => ({
      firstName: String(g.firstName || '').trim(),
      lastName: String(g.lastName || '').trim(),
      dob: g.dob || '',
      sex: g.sex || '',
      nationality: iso3(g.nationality),
      passportNumber: String(g.passportNumber || '').toUpperCase().trim(),
      noPassport: g.noPassport === true || !String(g.passportNumber || '').trim(),
      notes: String(g.notes || '').trim(),
      infant: true,
      boardedAt: g.boardedAt || null,
    })),
    infants: infantRows.length || Number(v.infants || 0) || 0,
    // The meridiem is part of the time control now, not a second box.
    slot: String(v.tripTime || '').slice(0, 2) >= '12' ? 'PM' : 'AM',
    tripTime: String(v.tripTime || '').trim(),
    guestPhone: String(v.guestPhone || '').trim(),
    guestEmail: String(v.guestEmail || '').trim(),
    sellerId: state.account.id,
    sellerName: state.account.name,
    firstName: String(v.firstName || '').trim(),
    lastName: String(v.lastName || '').trim(),
    dob: v.dob,
    sex: v.sex,
    nationality: iso3(v.nationality),
    issuingCountry: iso3(v.issuingCountry),
    passportExpiry: v.passportExpiry,
    passportNumber: String(v.passportNumber || '').toUpperCase().trim(),
    mrzRaw: (scan && scan.raw) || '',
    mrzDigits: (scan && scan.digits) || null,
    check: (scan && scan.check) || null,
    ppCheckedAt: (scan && scan.ppCheckedAt) || v.ppCheckedAt || null,
    namesVerified: !!v.namesVerified,
    noPassport: !!v.noPassport,
    // A national ID is not a passport: the paper has to say which number it is
    // holding, or a 14-digit NID reads as a broken passport number at the gate.
    idCard: !!v.idCard,
    paxType: v.paxType === 'child' ? 'child' : 'adult',
    isPrivate: !!v.isPrivate,
    snorkelOnly: !!v.snorkelOnly,
    certLevel: v.snorkelOnly ? '' : String(v.certLevel || '').trim(),
    certOrg: v.snorkelOnly ? '' : String(v.certOrg || '').trim(),
    loggedDives: v.snorkelOnly ? null : v.loggedDives === '' || v.loggedDives == null ? null : Number(v.loggedDives),
    lastDiveDate: v.snorkelOnly ? '' : v.lastDiveDate || '',
    // The diving half of the ticket: what he actually dives with and what the
    // desk checked at the counter. Empty on a snorkel booking, because none of
    // it applies to a snorkeller.
    certNo: v.snorkelOnly ? '' : String(v.certNo || '').trim(),
    gas: v.snorkelOnly ? '' : ['air', 'nx32', 'nx36'].includes(v.gas) ? v.gas : 'air',
    nitroxCard: v.snorkelOnly ? false : v.nitroxCard === 'yes',
    kit: v.snorkelOnly ? [] : String(v.kit || '').split(',').map((x) => x.trim()).filter(Boolean),
    boxNo: v.snorkelOnly ? '' : String(v.boxNo || '').trim(),
    tankNo: v.snorkelOnly ? '' : String(v.tankNo || '').trim(),
    medicalDone: v.medicalDone === 'yes',
    releaseDone: v.releaseDone === 'yes',
    notes: String(v.notes || '').trim(),
    source: (scan && scan.source) || 'typed',
    createdAt: new Date().toISOString(),
  };
  {
    const tripRec = state.lists.find((l) => l.type === 'trip' && l.name === record.tripName);
    // A fixed trip price is the manager's number. The ticket takes it whatever
    // the box said, and a seller who asked for another price has that request
    // written on the ticket for the manager to answer.
    if (tripRec && tripRec.fixed && tripRec.price != null && String(tripRec.price).trim() !== '') {
      // The same arithmetic the ticket screen shows: the trip's adult and child
      // prices for the people actually on this ticket.
      const fixedAuto = priceFromTrip(tripRec, partySplit(record));
      const fixedPrice = fixedAuto ? Number(fixedAuto.total) : Number(tripRec.price);
      if (Number.isFinite(fixedPrice) && fixedPrice > 0) {
        const asked = Number(String(v.priceAskPrice == null ? '' : v.priceAskPrice).trim());
        const reason = String(v.priceAskReason == null ? '' : v.priceAskReason).trim();
        if (Number.isFinite(asked) && asked > 0 && Math.abs(asked - fixedPrice) > 0.004 && reason) {
          record.priceAsk = {
            price: asked,
            reason,
            byId: state.account.id,
            byName: state.account.name,
            at: stampLocal(),
          };
        }
        if (Math.abs(Number(record.price) - fixedPrice) > 0.004) {
          record.price = fixedPrice;
          record.priceAuto = true;
          // Nothing can be taken that is more than the ticket now costs.
          if (Number(record.amountPaid) > fixedPrice) record.amountPaid = fixedPrice;
        }
      }
    }
  }
  {
    const tripRec = state.lists.find((l) => l.type === 'trip' && l.name === record.tripName);
    // The saved party, not the counter: the price is charged for the rows the
    // ticket prints, so the two can never disagree.
    const split = partySplit(record);
    const auto = priceFromTrip(tripRec, split);
    if (auto) {
      record.priceAdult = auto.adult;
      record.priceChild = auto.child;
      record.childFellBack = auto.fellBack;
      record.priceAuto = Math.abs(Number(record.price) - auto.total) < 0.005;
    }
  }
  // A passport that has run out is a stop with a question, not a warning that
  // scrolls past: the ticket is what the guest carries to the gangway, and a
  // guest with a dead passport is turned back there.
  {
    const all = [record, ...(record.guests || []), ...(record.infantGuests || [])];
    const day = record.tripDate || todayISO();
    const dead = all.filter((g) => {
      const e = String(g.passportExpiry || '');
      return /^\d{4}-\d{2}-\d{2}$/.test(e) && e < day;
    });
    if (dead.length) {
      const who = dead.map((g) => `${g.firstName || ''} ${g.lastName || ''}`.trim() || '—').join(' · ');
      const go = await askExpiredPassport(who);
      if (!go) return null;
    }
  }
  if (record.tripDate && record.tripDate < todayISO() && !opts.pastConfirmed) {
    const past = await askPastDate(record.tripDate);
    if (!past) return null;
  }
  const okToSave = await confirmDuplicates({
    date: record.tripDate,
    guests: [record, ...record.guests, ...record.infantGuests],
    ignoreId: id,
  });
  if (!okToSave) return null;
  await store.put('booking', record, id);
  await logEvent(`عمل حجز ${logWho(record)} — ${record.tripName || '—'} · ${record.boatName || '—'} · ${logMoney(record)}`, {
    kind: 'booking',
    targetId: id,
  });
  // The next booking starts in the currency this one was taken in.
  state.lastCurrency = record.currency;
  await meta.set('lastCurrency', record.currency);

  if (scan) {
    const failed = fieldFailures(scan.check);
    const capture = {
      id: uid(),
      at: new Date().toISOString(),
      sellerId: state.account.id,
      sellerName: state.account.name,
      bookingId: id,
      source: scan.source,
      attempts: (scan.attempts || []).length,
      ms: (scan.attempts || []).reduce((a, x) => a + (x.ms || 0), 0),
      allDigitsPassed: failed.length === 0,
      failedFields: failed,
      namesMissing: !!scan.namesMissing,
      firstTry: failed.length === 0 && !scan.namesMissing,
    };
    await store.put('capture', capture);
  }
  await reload();
  syncNow();
  // A provisional number is not silent: he is told the ticket carries one and
  // that it sets itself right when the phone reaches the server.
  if (record.serialProvisional) {
    toast(`التكت اتحفظ برقم مؤقت ${record.serial} — هيتظبط لوحده أول ما النت يرجع`, 'warn');
  }
  return record;
}

// --- the booking: ticket, and the three paper documents ----------------

function sameTrip(bk) {
  return visibleBookings().filter(
    (x) => !x.cancelled && x.tripDate === bk.tripDate && x.tripName === bk.tripName && x.boatName === bk.boatName,
  );
}

// --- one ticket, several guests ----------------------------------------
// A family buys one ticket: one price, one paid, one rest. The party rides in
// `guests`, and guest 1 stays the booking's own name fields, so every screen
// and every record written before this still reads correctly.
function guestName(g) {
  return [g && g.firstName, g && g.lastName]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' ');
}

function guestOfBooking(b) {
  const x = b || {};
  return {
    firstName: x.firstName || '',
    lastName: x.lastName || '',
    dob: x.dob || '',
    sex: x.sex || '',
    nationality: x.nationality || '',
    passportNumber: x.passportNumber || '',
    issuingCountry: x.issuingCountry || '',
    passportExpiry: x.passportExpiry || '',
    noPassport: !!x.noPassport,
    namesVerified: !!x.namesVerified,
    mrzRaw: x.mrzRaw || '',
    mrzDigits: x.mrzDigits == null ? null : x.mrzDigits,
    check: x.check || null,
    certLevel: x.certLevel || '',
    certOrg: x.certOrg || '',
    loggedDives: x.loggedDives == null ? null : x.loggedDives,
    lastDiveDate: x.lastDiveDate || '',
    notes: x.notes || '',
    boardedAt: x.boardedAt || null,
    paxType: x.paxType === 'child' ? 'child' : x.paxType === 'adult' ? 'adult' : '',
  };
}

// The party on a ticket, guest 1 first. A booking with no guests array is a
// party of one, which is every ticket written before this existed.
function guestList(b) {
  const own = guestOfBooking(b || {});
  const extra = (Array.isArray(b && b.guests) ? b.guests : [])
    .filter((g) => g && (g.firstName || g.lastName || g.passportNumber))
    .map((g) => ({ ...guestOfBooking({}), ...g }));
  const infants = (Array.isArray(b && b.infantGuests) ? b.infantGuests : [])
    .filter((g) => g && (g.firstName || g.lastName || g.passportNumber))
    .map((g) => ({ ...guestOfBooking({}), ...g, infant: true }));
  return [own, ...extra, ...infants];
}

function partySize(b) {
  return Math.max(guestList(b).length, Number((b && b.pax) || 1) || 1);
}

// Who is on the boat for one booking, counted the one way every paper counts
// it: the people written on the booking, and never fewer than the number the
// seller sold. A booking sold as three with one name written is three; a
// booking sold as one with a second name added is two.
function headsOf(b) {
  const named = (g) => !!(g && (g.firstName || g.lastName || g.passportNumber));
  const written =
    1 +
    (Array.isArray(b && b.guests) ? b.guests.filter(named).length : 0) +
    (Array.isArray(b && b.infantGuests) ? b.infantGuests.filter(named).length : 0);
  const declared = (Number((b && b.pax) || 1) || 1) + (Number((b && b.infants) || 0) || 0);
  return Math.max(written, declared);
}

function partyLabel(b) {
  const gs = guestList(b);
  const first = guestName(gs[0]) || '—';
  return gs.length > 1 ? `${first} +${gs.length - 1}` : first;
}

function parseParty(json) {
  try {
    const rows = JSON.parse(json || '[]');
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((g) => g && (String(g.firstName || '').trim() || String(g.lastName || '').trim() || String(g.passportNumber || '').trim()))
      .map((g) => ({ ...guestOfBooking({}), ...g }));
  } catch (e) {
    return [];
  }
}

// The boat list and the medical form are per person, not per ticket: one row
// for every guest, each row carrying the room, the hotel and the serial of the
// ticket it belongs to. The money stays on the ticket.
function boatRows(bookings) {
  const out = [];
  for (const b of bookings || []) {
    for (const g of guestList(b)) out.push({ ...b, ...g });
  }
  return out;
}

// Every booking on one date, grouped into the boats the day sheet shows.
function dayGroups(date) {
  // A cancelled guest is not on the boat, so he is not on the sheet that goes to
  // the boat master.
  const rows = visibleBookings().filter((b) => !b.cancelled && b.tripDate === date);
  const map = new Map();
  for (const b of rows) {
    const key = `${b.boatName} || ${b.tripName}`;
    const g = map.get(key) || { boatName: b.boatName, tripName: b.tripName, slot: b.slot || 'AM', rows: [] };
    g.rows.push(b);
    map.set(key, g);
  }
  return [...map.values()];
}

function tcell(label, value) {
  // dir="auto" + unicode-bidi: isolate (app.css) so a value keeps its own
  // direction: "08:30 AM" cannot be reordered into "AM 08:30" by the Arabic
  // line around it, while an Arabic name stays Arabic.
  return `<div class="tcell"><span class="tlabel">${esc(label)}</span><span class="tvalue" dir="auto">${esc(value || '—')}</span></div>`;
}

// --- has this guest been with us before? --------------------------------
//
// The archive already knows him; the desk just never said so. A passport number
// is the strong key and the only one that is ever used when both sides have one.
// A name alone is weak — two Ahmed Hassans are two people — so a name-only match
// is shown only when it cannot be somebody else: both sides written in without a
// number, the same full name, and exactly one person behind it in the archive. A
// common name is not guessed at; it shows nothing rather than the wrong history.
function pastVisitsFor(bk) {
  const none = { how: '', visits: [] };
  if (!bk || bk.cancelled) return none;
  const key = passportKey(bk.passportNumber || '');
  const mineName = nameKeyOf(bk);
  const out = [];
  let nameUsers = 0;
  const nameNumbers = new Set();
  for (const b of state.bookings) {
    if (!b || b.id === bk.id || b.cancelled) continue;
    const guests = guestList(b);
    if (key) {
      if (!guests.some((g) => passportKey(g.passportNumber) === key)) continue;
      out.push(b);
      continue;
    }
    if (mineName.length < 6) continue;
    for (const g of guests) {
      if (nameKeyOf(g) !== mineName) continue;
      nameUsers += 1;
      const num = passportKey(g.passportNumber || '');
      if (num) nameNumbers.add(num);
      else out.push(b);
      break;
    }
  }
  if (key) {
    return { how: 'passport', visits: out.sort((a, b) => String(b.tripDate || '').localeCompare(String(a.tripDate || ''))).slice(0, 3) };
  }
  // name only: one person behind the name, no other number against it, and not a
  // name that turns up on half the archive
  if (nameUsers > 6 || nameNumbers.size > 0) return none;
  const unique = [...new Set(out.map((b) => b.id))];
  if (!unique.length) return none;
  return { how: 'name', visits: out.sort((a, b) => String(b.tripDate || '').localeCompare(String(a.tripDate || ''))).slice(0, 3) };
}

function pastVisitsCard(bk) {
  const p = pastVisitsFor(bk);
  if (!p.visits.length) return '';
  const how = p.how === 'passport' ? t('بنفس رقم الباسبور') : t('بنفس الاسم — مفيش رقم باسبور في التكتين');
  return `<div class="card past-visits">
    <div class="list-total">${esc(t('الضيف ده جه معانا قبل كده'))}</div>
    <p class="hint">${esc(t('المطابقة'))}: ${esc(how)}</p>
    ${p.visits
      .map((b) => {
        const bits = [fmtDate(b.tripDate), b.tripName || '', hotelPair(b.hotel) || ''].filter(Boolean).map((x) => `<span class="nw">${esc(x)}</span>`);
        return `<div class="row"><span class="row-main"><span class="row-sub">${bits.join(' · ')}</span></span></div>`;
      })
      .join('')}
  </div>`;
}

// A ticket that is already on its way is not sent a second time. The mark is
// held here, on the module, and not on the saved state: it belongs to the taps
// in front of it, and a reload must never find it still set. The minute is its
// own ceiling, so a request that never answers cannot leave the button dead.
const sendingNow = new Set();
const SENDING_MAX_MS = 60000;

// The letter leaves as Octode and the guest answers the centre, so the mail
// service is the app's side and not the centre's. When the provider refuses the
// sending address every centre is stuck at once, and a seller should learn that
// before he taps, not from a line under the button afterwards. The first letter
// that does go clears it.
function mailBroken() {
  return !!(state.mailBroken && state.mailBroken.at);
}
function setMailBroken(why) {
  state.mailBroken = { at: new Date().toISOString(), why: why || 'unknown' };
  meta.set('mailBroken', state.mailBroken).catch(() => null);
}
function clearMailBroken() {
  if (!state.mailBroken) return;
  state.mailBroken = null;
  meta.set('mailBroken', null).catch(() => null);
}

function ticketPanel(bk) {
  const partyNames = guestList(bk).map(guestName).filter(Boolean);
  const nameLabel = partyNames.length > 1 ? `الضيوف (${partyNames.length})` : 'الاسم';
  const nameValue = partyNames.join(' · ') || `${bk.firstName} ${bk.lastName}`;
  // An unfinished booking has no price yet: a dash, not a zero, so nothing on
  // the paper can read as a free trip.
  const hasMoney = bk.price != null && bk.price !== '';
  const due = hasMoney ? Number(bk.price || 0) - Number(bk.amountPaid || 0) : null;
  const cash = (v) => (v == null || v === '' ? '—' : money(v, bk.currency));
  // Anyone on the team may print or resend a ticket: a lost ticket at reception
  // is the assistant's problem to fix, not the seller's to be found for.
  const sendable = !bk.cancelled && (isManager() || isAssistant() || canEdit(bk));
  if (bk.cancelled) {
    // Nothing to collect and nothing to hand out: the guest is not going.
    return `<div class="ticket-card cancelled">
      <div class="ticket-head">
        <div class="ticket-centre">${state.centre.name ? esc(state.centre.name) : `<span class="centre-empty">${esc(t('اسم السنتر'))}</span>`}</div>
        <span class="pill">${esc(t('ملغي'))}</span>
      </div>
      <hr class="ticket-dash">
      <div class="ticket-grid">
        ${tcell(nameLabel, nameValue)}
        ${tcell('الرحلة', bk.tripName)}
        ${tcell('المركب', boatPair(bk.boatName))}
        ${tcell('التاريخ', fmtDate(bk.tripDate))}
        ${tcell('الغرفة', bk.room)}
        ${tcell('الفندق', hotelPair(bk.hotel))}
      </div>
      <p class="hint center">الحجز ملغي${bk.cancelled.byName ? ' — ' + esc(bk.cancelled.byName) : ''} ${esc(fmtDate(dayOf(bk.cancelled.at)))}. مفيش مبلغ ولا تكت.</p>
    </div>`;
  }
  return `<div class="ticket-card">
      <div class="ticket-head">
        <div class="ticket-centre">${state.centre.name ? esc(state.centre.name) : `<span class="centre-empty">${esc(t('اسم السنتر'))}</span>`}</div>
        <span class="pill ${bk.snorkelOnly ? 'snorkel' : 'dive'}">${bk.snorkelOnly ? 'سنوركل' : 'غوص'}</span>
      </div>
      <hr class="ticket-dash">
      <div class="ticket-grid">
        ${tcell(nameLabel, nameValue)}
        ${tcell('الرحلة', bk.tripName)}
        ${tcell('المركب', boatPair(bk.boatName))}
        ${tcell('التاريخ', fmtDate(bk.tripDate))}
        ${tcell('الوقت', bk.tripTime ? timeText(bk.tripTime, bk.slot) : '—')}
        ${tcell('الغرفة', bk.room)}
        ${tcell('الفندق', hotelPair(bk.hotel))}
      </div>
      <div class="ticket-foot">
        <div class="qr-box">${qrSvg(ticketPayload(bk), { size: 104 })}</div>
        <div class="ticket-price">
          <div class="tp-row"><span class="tlabel">السعر</span><b>${esc(cash(hasMoney ? bk.price : null))}</b></div>
          <div class="tp-row"><span class="tlabel">المدفوع</span><b>${esc(cash(hasMoney ? bk.amountPaid : null))}</b></div>
          ${
            // A written-off balance is not the guest's business: the ticket he
            // carries shows the price and what he paid, and nothing else.
            bk.writtenOff ? '' : `<div class="tp-row due"><span class="tlabel">${esc(t('الباقي'))}</span><b>${esc(cash(due))}</b></div>`
          }
          <div class="ticket-serial"><span dir="ltr">${esc(padSerial(bk.serial))}</span>${
            showMoney() && bk.sellerName ? ' · ' + esc(bk.sellerName) : ''
          }</div>
        </div>
      </div>
    </div>
    ${(() => {
      // One action, not two: the guest gets the ticket as a picture. The file
      // goes through the phone's own share sheet, so WhatsApp receives a photo
      // with these words under it. A booking with no number on it still works:
      // the seller picks the chat in WhatsApp himself, as he would from the
      // gallery.
      if (!sendable) return '';
      // One button, two roads: the letter leaves as the app's own address and the
      // guest answers the centre, so the centre's email is the reply-to,
      // and WhatsApp opens with the same words already in it. The letter is the
      // part that can be finished here; WhatsApp is only opened, never sent, so
      // nothing on this screen claims the guest has the ticket until the man
      // presses send in WhatsApp himself.
      // The line comes before the button, not after it: the send button is the
      // last control on the ticket, and the fixed bottom bar covered the line
      // underneath it, so a refusal drew itself where nobody could see it.
      // No centre address, no letter: the button is off and says why. A guest
      // must never get a ticket that appears to come from another company, so
      // there is no address to fall back to — not another centre's, not a
      // personal one.
      const centreMail = String((state.centre && state.centre.email) || '').trim();
      const busy = sendingNow.has(bk.id);
      // Two different reasons the letter cannot go, and the line says which:
      // the centre never wrote its address, or the app's own sending address is
      // not cleared with the mail service. The second is not the centre's to
      // fix, and telling a seller to edit his own email would send him nowhere.
      const whyOff = !centreMail
        ? t('مفيش إيميل للسنتر — ضيفه في «بيانات السنتر» عشان التكت يتبعت.')
        : mailBroken()
          ? t('إرسال الإيميل مش شغال على التطبيق دلوقتي — التكت بيروح واتساب بس. ده مش إيميل السنتر، وبيتظبط من عند صاحب التطبيق.')
          : '';
      // The line and the button travel together, and the block carries the bar's
      // own height as a floor: the last control on the ticket must be reachable
      // without a scroll, and the line must be readable when it speaks.
      return `<div class="send-block"><div class="hint center" id="send-note" role="status" aria-live="polite">${esc(busy ? t('التكت بيتبعت دلوقتي — استنى ثانية') : whyOff)}</div>
        <button class="cyan" id="send-ticket"${centreMail && !busy ? '' : ' disabled'}>${icon('send')} ${esc(t('ابعت التكت'))}</button></div>`;
    })()}
    ${
      bk.writtenOff
        ? `<p class="hint center">${esc(t('الباقي اتشطب'))}${
            isManager() && bk.writtenOff.reason ? ' — ' + esc(bk.writtenOff.reason) : ''
          }${bk.writtenOff.byName ? ' — ' + esc(bk.writtenOff.byName) : ''}</p>
    ${isManager() ? `<div class="btn-row"><button class="ghost" id="wo-undo">${esc(t('إلغاء الشطب'))}</button></div>` : ''}`
        : ''
    }
    ${canCollect(bk) ? `<button class="primary" id="collect"> ${esc(t('تحصيل'))}</button>` : ''}
    ${(() => {
      // A number the check digit disagrees with is not a number until somebody
      // has held the passport next to it. The ticket says so, and it will not
      // print until he says he looked.
      const c = bk.check || null;
      const doubtful = c && (c.docNumber === false || c.composite === false);
      if (!doubtful || bk.ppCheckedAt) return '';
      return `<div class="warn">${esc(t('رقم الباسبور مش متأكد منه — راجعه من الباسبور قبل الطباعة.'))}</div>
        <button class="cyan" id="pp-ok">${esc(t('راجعت الرقم من الباسبور'))}</button>`;
    })()}
    ${sendable ? '<div class="btn-row"><button class="ghost" id="print-ticket"> طباعة التكت (A4)</button></div>' : ''}`;
}

function dailyPanel(bk) {
  const groups = dayGroups(bk.tripDate);
  const rows = visibleBookings().filter((b) => b.tripDate === bk.tripDate);
  const canPrint = !isSeller();
  return `<div class="card">
      <div class="list-total">${countPhrase(rows.length, 'booking')} ${countWord('inDate')} ${esc(fmtDate(bk.tripDate))} · ${countPhrase(groups.length, 'boat')}</div>
      <table class="mini">
        <thead><tr><th>المركب</th><th>الرحلة</th><th>حجوزات</th><th>الباقي</th></tr></thead>
        <tbody>
          ${groups
            .map(
              (g) => `<tr><td dir="auto">${esc(boatPair(g.boatName) || '—')}</td><td dir="auto">${esc(g.tripName || '—')}</td><td dir="auto">${g.rows.length}</td>
                <td dir="auto">${esc(moneyTotals(g.rows.map((r) => ({ ...r, amountPaid: Number(r.price || 0) - Number(r.amountPaid || 0) })), 'amountPaid'))}</td></tr>`,
            )
            .join('') || '<tr><td dir="auto" colspan="4">مفيش حجوزات</td></tr>'}
        </tbody>
      </table>
    </div>
    ${(() => {
      const owed = rows.filter((b) => !b.cancelled && Number(b.price || 0) - Number(b.amountPaid || 0) > 0);
      return owed.length
        ? `<div class="card"><div class="list-total">${countPhrase(owed.length, 'guest')} ${esc(t('عليه باقي'))} ${esc(
            moneyTotals(owed.map((r) => ({ ...r, due: Number(r.price || 0) - Number(r.amountPaid || 0) })), 'due'),
          )}</div></div>`
        : '';
    })()}
    ${canPrint ? '<button class="primary" id="print-ds"> SW-DS-01 — ورقة اليوم (A4)</button>' : '<p class="hint">ورقة اليوم بتتطبع من حساب المساعد أو المدير.</p>'}`;
}

// The stored value is M / F / X and never changes; the word on screen comes
// from here, so the ticket, the guest line and every paper say the same thing
// in the language the app is in.
function sexWord(v) {
  return v === 'F' ? t('أنثى') : v === 'M' ? t('ذكر') : v === 'X' ? t('غير محدد') : '—';
}

// One guest, one block: the name on its own line and the fields as labelled
// chips that wrap between values, never inside one. Six columns in a 390px
// table broke "Anna Mueller" into "Ann a Mue ller" and the date into "02/0
// 4/19 90", and this is the copy he reads on the boat.
function guestBlock(g, i, extra = '') {
  const sex = sexWord(g.sex);
  return `<div class="bg-row">
    <div class="bg-name">
      <span class="bg-n">${i + 1}</span>
      <span class="bg-who" dir="auto">${esc(guestName(g) || '—')}</span>
      ${isMinor(g) ? '<span class="bg-tag">تحت 18</span>' : ''}
      ${g.paxType ? `<span class="bg-tag pax-${esc(g.paxType)}">${esc(g.paxType === 'child' ? t('طفل') : t('كبير'))}</span>` : ''}
      ${g.noPassport ? '<span class="bg-tag">بدون باسبور</span>' : ''}
      ${extra}
    </div>
    <div class="bg-meta">
      <span class="bg-i"><i>الميلاد</i><b dir="ltr">${esc(fmtDate(g.dob) || '—')}</b></span>
      <span class="bg-i"><i>البلد</i><b dir="auto">${esc(g.nationality || '—')}</b></span>
      <span class="bg-i"><i>نوع</i><b>${sex}</b></span>
      <span class="bg-i"><i>الباسبور</i><b dir="ltr"${g.noPassport ? ' class="np"' : ''}>${esc(g.noPassport ? 'مفيش باسبور' : g.passportNumber || '—')}</b></span>
      <span class="bg-i"><i>الغرفة</i><b dir="auto">${esc(g.room || '—')}</b></span>
      <span class="bg-i"><i>الفندق</i><b dir="auto">${esc(g.hotel || '—')}</b></span>
    </div>
    ${g.notes ? `<div class="bg-note" dir="auto">${esc(g.notes)}</div>` : ''}
  </div>`;
}

// WhatsApp, the way he actually works: the app prepares the message and opens
// the compose screen, and he reads it and taps send himself. Nothing is sent
// from here, and the number is only ever the one already on the record.
function waDigits(raw) {
  const d = String(raw == null ? '' : raw).replace(/[^\d]/g, '');
  return d.length >= 8 ? d : '';
}

function bookingGuests(b) {
  const list = guestList(b);
  return list.map((g) => `${g.firstName || ''} ${g.lastName || ''}`.trim()).filter(Boolean);
}

// Customer message: English, because his guests are German and other European.
// Only what the record holds: no times, no meeting points, nothing invented.
function customerMessage(b) {
  const names = bookingGuests(b);
  const total = money(b.price, b.currency);
  const paid = money(b.amountPaid, b.currency);
  const left = money(Number(b.price || 0) - Number(b.amountPaid || 0), b.currency);
  return [
    `${state.centre.name || ''} — ${b.tripName || ''}`,
    `Boat: ${b.boatName || ''}`,
    `Date: ${fmtDate(b.tripDate)}`,
    `Guests (${names.length}): ${names.join(', ')}`,
    `Total: ${total}   Paid: ${paid}   Balance: ${left}`,
    '',
    'Thank you for diving with us.',
  ].join('\n');
}

// The line that goes under the ticket picture. The picture already carries the
// guest, the trip and every amount, so this is only what a chat needs to be
// found again: the centre, the trip, the date and the balance.
// The words that go to the guest with the picture. They follow the guest, not
// the app: the language comes from the nationality on the booking, which came
// off his passport. A German guest reads German, a Russian reads Russian, and
// everybody else reads English. The ticket image itself stays English — it is
// the guest's copy of a form, not a letter.
const WELCOME_LOCALE = { en: 'en-GB', de: 'de-DE', ru: 'ru-RU', ar: 'ar-EG' };

function welcomeLang(b = {}) {
  const nat = String(b.nationality || '').trim().toUpperCase();
  // German for Germany, Austria and Switzerland; Russian for Russia, Belarus
  // and Kazakhstan. Ukraine stays on English on purpose: a Ukrainian guest may
  // well prefer English to Russian, and that is his choice to make, not ours.
  if (['DEU', 'AUT', 'CHE'].includes(nat)) return 'de';
  if (['RUS', 'BLR', 'KAZ'].includes(nat)) return 'ru';
  if (nat === 'EGY') return 'ar';
  return 'en';
}

function welcomeDate(iso, lang) {
  const d = new Date(String(iso || ''));
  if (Number.isNaN(d.getTime())) return fmtDate(iso);
  try {
    return d.toLocaleDateString(WELCOME_LOCALE[lang] || 'en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
  } catch (e) {
    return fmtDate(iso);
  }
}

// One text per language: the guest's name, the centre's thank you, the trip on
// its own line, the ticket, the phone when there is one, and a closing line.
// The three are written in their own voice, not translated from one another.
const WELCOME_TEXTS = {
  en: {
    greet: (guest) => `Dear ${guest},`,
    thanks: (centre) => `Thank you for choosing ${centre}. We are delighted to welcome you aboard.`,
    trip: (trip, boat, date) => [trip, boat, date].filter(Boolean).join(' \u00b7 '),
    ticket: 'Your ticket is in the picture above. Please show it at reception and again on the boat.',
    phone: (phone) => `If you need anything at all, message the centre on WhatsApp any time and we will get back to you as soon as we can \u2014 ${phone}`,
    closing: 'We look forward to a great day on the water with you.',
  },
  de: {
    greet: (guest) => `Guten Tag ${guest},`,
    thanks: (centre) => `vielen Dank, dass Sie sich f\u00fcr ${centre} entschieden haben. Wir freuen uns, Sie an Bord begr\u00fc\u00dfen zu d\u00fcrfen.`,
    trip: (trip, boat, date) => [trip, boat, date].filter(Boolean).join(' \u00b7 '),
    ticket: 'Ihre Buchung finden Sie im Bild oben. Bitte zeigen Sie sie am Empfang und erneut auf dem Boot vor.',
    phone: (phone) => `Wenn Sie etwas brauchen, schreiben Sie dem Zentrum jederzeit \u00fcber WhatsApp und wir melden uns so schnell wie m\u00f6glich bei Ihnen \u2014 ${phone}`,
    closing: 'Wir w\u00fcnschen Ihnen einen wunderbaren Tag auf dem Wasser.',
  },
  ar: {
    greet: (guest) => `\u0623\u0647\u0644\u0627\u064b \u0648\u0633\u0647\u0644\u0627\u064b ${guest}\u060c`,
    thanks: (centre) => `\u0634\u0643\u0631\u0627 \u0644\u0627\u062e\u062a\u064a\u0627\u0631\u0643 ${centre}. \u064a\u0633\u0639\u062f\u0646\u0627 \u0627\u0644\u062a\u0631\u062d\u064a\u0628 \u0628\u0643 \u0639\u0644\u0649 \u0645\u062a\u0646 \u0627\u0644\u0645\u0631\u0643\u0628.`,
    // Each piece is wrapped in its own isolate, so the date, the trip and the
    // boat keep the order the ticket shows instead of being flipped by the
    // right-to-left line around them.
    // Latin names are isolated left-to-right so they keep their own order; the
    // Arabic date is isolated right-to-left, because inside a left-to-right
    // isolate the year jumps in front of the month and the guest reads a
    // different date from the one on the ticket.
    trip: (trip, boat, date) =>
      [trip, boat, date]
        .filter(Boolean)
        .map((x) => (/[\u0600-\u06FF]/.test(x) ? `\u2067${x}\u2069` : `\u2066${x}\u2069`))
        .join(' \u00b7 '),
    ticket: '\u062a\u0643\u062a\u0643 \u0641\u064a \u0627\u0644\u0635\u0648\u0631\u0629 \u0641\u0648\u0642 \u2014 \u064a\u0627\u0631\u064a\u062a \u062a\u0639\u0631\u0636\u0647 \u0641\u064a \u0627\u0644\u0627\u0633\u062a\u0642\u0628\u0627\u0644 \u0648\u0639\u0644\u0649 \u0627\u0644\u0645\u0631\u0643\u0628.',
    phone: (phone) => `\u0644\u0648 \u0645\u062d\u062a\u0627\u062c \u0627\u064a \u062d\u0627\u062c\u0629 \u0627\u0628\u0639\u062a \u0639\u0644\u064a \u0648\u062a\u0633 \u0627\u0644\u0633\u0646\u062a\u0631 \u0641\u064a \u0623\u064a \u0648\u0642\u062a \u0648 \u0647\u0646\u0631\u062f \u0639\u0644\u064a\u0643 \u0641\u064a \u0623\u0642\u0631\u0628 \u0648\u0642\u062a \u0645\u0645\u0643\u0646 \u2014 \u2066${phone}\u2069.`,
    closing: '\u0646\u062a\u0637\u0644\u0639 \u0644\u064a\u0648\u0645 \u063a\u0637\u0633 \u062c\u0645\u064a\u0644 \u0645\u0639\u0627\u0643.',
  },
  ru: {
    greet: (guest) => `\u0417\u0434\u0440\u0430\u0432\u0441\u0442\u0432\u0443\u0439\u0442\u0435, ${guest}!`,
    thanks: (centre) => `\u0411\u043b\u0430\u0433\u043e\u0434\u0430\u0440\u0438\u043c \u0437\u0430 \u0432\u044b\u0431\u043e\u0440 ${centre}. \u041c\u044b \u0440\u0430\u0434\u044b \u043f\u0440\u0438\u0432\u0435\u0442\u0441\u0442\u0432\u043e\u0432\u0430\u0442\u044c \u0432\u0430\u0441 \u043d\u0430 \u0431\u043e\u0440\u0442\u0443.`,
    trip: (trip, boat, date) => [trip, boat, date].filter(Boolean).join(' \u00b7 '),
    ticket: '\u0412\u0430\u0448 \u0431\u0438\u043b\u0435\u0442 \u2014 \u043d\u0430 \u0444\u043e\u0442\u043e\u0433\u0440\u0430\u0444\u0438\u0438 \u0432\u044b\u0448\u0435. \u041f\u043e\u0436\u0430\u043b\u0443\u0439\u0441\u0442\u0430, \u043f\u0440\u0435\u0434\u044a\u044f\u0432\u0438\u0442\u0435 \u0435\u0433\u043e \u043d\u0430 \u0440\u0435\u0441\u0435\u043f\u0448\u0435\u043d\u0435 \u0438 \u043d\u0430 \u043a\u0430\u0442\u0435\u0440\u0435.',
    phone: (phone) => `\u0415\u0441\u043b\u0438 \u0432\u0430\u043c \u0447\u0442\u043e-\u043d\u0438\u0431\u0443\u0434\u044c \u043f\u043e\u043d\u0430\u0434\u043e\u0431\u0438\u0442\u0441\u044f, \u043d\u0430\u043f\u0438\u0448\u0438\u0442\u0435 \u0446\u0435\u043d\u0442\u0440\u0443 \u0432 WhatsApp \u0432 \u043b\u044e\u0431\u043e\u0435 \u0432\u0440\u0435\u043c\u044f, \u0438 \u043c\u044b \u043e\u0442\u0432\u0435\u0442\u0438\u043c \u043a\u0430\u043a \u043c\u043e\u0436\u043d\u043e \u0441\u043a\u043e\u0440\u0435\u0435 \u2014 ${phone}`,
    closing: '\u0416\u0435\u043b\u0430\u0435\u043c \u0432\u0430\u043c \u043f\u0440\u0435\u043a\u0440\u0430\u0441\u043d\u043e\u0433\u043e \u0434\u043d\u044f \u043d\u0430 \u0432\u043e\u0434\u0435.',
  },
};

// The letter's pieces, kept apart so the same words can be laid out twice: as
// plain lines for WhatsApp, and as a letter with its own paragraphs for email.
function welcomeParts(b, centre = {}) {
  const lang = welcomeLang(b);
  const T = WELCOME_TEXTS[lang] || WELCOME_TEXTS.en;
  const name = String(centre.name || '').trim();
  const phone = String(centre.phone || '').trim();
  // The guest's own name opens the message. With no name on the ticket the
  // message opens on the centre's line instead, so it never starts blank.
  const guest = [b.firstName, b.lastName].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
  return {
    lang,
    greet: guest ? T.greet(guest) : '',
    thanks: T.thanks(name || 'the dive centre'),
    trip: T.trip(String(b.tripName || '').trim(), String(b.boatName || '').trim(), welcomeDate(b.tripDate, lang)),
    ticket: T.ticket,
    phone: phone ? T.phone(phone) : '',
    closing: T.closing,
  };
}

function welcomeMessage(b, centre = {}) {
  const p = welcomeParts(b, centre);
  return [p.greet, p.thanks, p.trip, p.ticket, p.phone, p.closing].filter(Boolean).join('\n');
}

// The letter as the guest receives it: the ticket sits above the line that
// points at it, every paragraph has its own gap, and the footer is the centre's
// name and the address he can answer, nothing else.
function mailLetter(b, centre, from) {
  const p = welcomeParts(b, centre);
  const esc2 = (x) =>
    String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const para = (t) => (t ? `<p style="margin:0 0 14px">${esc2(t)}</p>` : '');
  const name = String((centre && centre.name) || '').trim();
  const html = `<div dir="${p.lang === 'ar' ? 'rtl' : 'ltr'}" style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:#1a1a1a;text-align:${p.lang === 'ar' ? 'right' : 'left'}">
${para(p.greet)}${para(p.thanks)}${para(p.trip)}<p style="margin:0 0 14px"><img src="cid:ticket.png" alt="ticket" style="width:100%;max-width:430px;border-radius:10px;display:block;${p.lang === 'ar' ? 'margin-right:0;margin-left:auto;' : ''}"></p>${para(p.ticket)}${para(p.phone)}${para(p.closing)}<p style="margin:22px 0 0;color:#5b6b78;font-size:13px;line-height:1.5">${esc2(name)}<br>${esc2(from)}</p>
</div>`;
  const text = `${welcomeMessage(b, centre)}\n\n${name}\n${from}`;
  return { html, text };
}

// A picture the mail server can carry: base64 without the data: prefix.
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const out = String(reader.result || '');
      const comma = out.indexOf(',');
      resolve(comma >= 0 ? out.slice(comma + 1) : out);
    };
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

function ticketCaption(b) {
  return welcomeMessage(b, state.centre || {});
}

// The link WhatsApp takes: the guest's number in international form, no plus,
// and the message already written out.
function waComposeLink(digits, text) {
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

function boatPanel(bk) {
  const rows = sameTrip(bk);
  const canPrint = !isSeller();
  const guests = boatRows(rows);
  return `<div class="card">
      <div class="list-total">${countPhrase(guests.length, 'guest')} ${countWord('onBoat')} ${esc(boatPair(bk.boatName) || '—')} — ${esc(bk.tripName || '')}</div>
      <div class="boat-guests">${guests.map((g, i) => guestBlock(g, i)).join('') || '<p class="hint">مفيش ضيوف</p>'}</div>
    </div>
    ${canPrint ? '<button class="primary" id="print-bl"> SW-BL-01 — قائمة المركب (A4)</button>' : '<p class="hint">قائمة المركب بتتطبع من حساب المساعد أو المدير.</p>'}
    <p class="hint center">20 سطر في الصفحة، ولو الضيوف أكتر بتكمّل في صفحة تانية.<br>
      الأعمدة S1 / S2 / S3 والتوقيع بيتعلموا بالقلم.</p>`;
}


// Why a booking was cancelled. A short list he can tap, plus a line for
// anything the list does not cover. The label is stored with the code so a
// record written today still reads correctly if the list changes later.
const CANCEL_REASONS = [
  ['sick', 'مرض'],
  ['weather', 'الطقس'],
  ['changed', 'غيّر رأيه'],
  ['money', 'مشكلة فلوس'],
  ['passport', 'مشكلة في الباسبور'],
  ['other', 'سبب تاني'],
];

// A trip that already sailed is a record of what happened and of what the
// centre took that day. Once its date has passed nobody cancels it, the manager
// included: the ticket stays as it was written.
// A ticket this phone has open can be deleted on another phone, and this one
// finds out only when it writes. store.patch refuses to touch a record that is
// gone and returns null; every screen used to say «اتحفظ» anyway, so the edit
// vanished without a word. One wrapper, so no screen can forget to look.
async function patchBk(id, changes, opts) {
  const r = await store.patch('booking', id, changes, opts);
  if (!r) toast(t('التكت ده اتشال أو مش موجود على الجهاز ده — اعمل تحديث'), 'err');
  return r;
}

// The boat list's own fields, asked for once per boat right before it prints.
// Every field belongs to the sheet it sits in: a boat left blank prints blank.
async function boatListSetupSheet(pairs, onSave) {
  const blocks = [];
  for (const q of pairs) {
    const st = await tripSetupFor(q.date, q.boatName, q.tripName);
    const f = (name, label, value) => `<label><span class="lbl-row">${esc(label)}</span>
      <span class="input-wrap"><input name="${name}" value="${esc(value || '')}"></span></label>`;
    blocks.push(`<div class="card" data-bl="${esc(q.date)}|${esc(q.boatName)}|${esc(q.tripName)}">
      <h3 class="section">${esc(q.boatName)} — ${esc(q.tripName)} <span class="muted">${esc(fmtDate(q.date))}</span></h3>
      <div class="field-grid">
        ${f('guide1', 'Guide 1', st.guide1)}${f('guide2', 'Guide 2', st.guide2)}${f('guide3', 'Guide 3', st.guide3)}
        ${f('cameraMan', 'Camera man', st.cameraMan)}
        ${f('site1', 'Site 1', st.site1)}${f('site2', 'Site 2', st.site2)}${f('site3', 'Site 3', st.site3)}
      </div>
    </div>`);
  }
  const sh = sheet(`<div class="sheet-head"><b>${esc(t('بيانات قائمة المركب'))}</b>
      <button class="round-btn" data-close aria-label="قفل">✕</button></div>
    <p class="hint">اللي تكتبه هنا بيطبع على قائمة المركب بس. اللي تسيبه فاضي يطبع فاضي.</p>
    ${blocks.join('')}
    <button class="primary" id="bl-go">اطبع قائمة المركب</button>`, { full: true });
  sh.el.querySelector('#bl-go').onclick = async () => {
    for (const card of sh.el.querySelectorAll('[data-bl]')) {
      const [date, boatName, tripName] = card.dataset.bl.split('|');
      const val = (n) => String((card.querySelector(`[name="${n}"]`) || {}).value || '').trim();
      await saveTripSetup(date, boatName, tripName, {
        guide1: val('guide1'), guide2: val('guide2'), guide3: val('guide3'),
        cameraMan: val('cameraMan'), site1: val('site1'), site2: val('site2'), site3: val('site3'),
      });
    }
    sh.close();
    await onSave();
  };
}

function licenceStops(go) {
  const stop = state.licence && state.licence.mode === 'readonly';
  return stop && (go === '#/new' || go === '#/owed') ? ' disabled title="الاشتراك موقوف"' : '';
}

// What a suspended centre may still do, and what it may not.
//
// It opens, it reads and it prints everything it already has: the tickets, the
// papers, the day's records are the centre's own, and taking them away mid-day
// would leave a boat with no list. What it may not do is write — no new ticket,
// no edit, no cancel, no collection and no refund. The gate sits on the write
// itself, not on the button, so a screen added later cannot miss it.
async function licenceLock(what) {
  if (!(await licenceReadonly())) return false;
  // The refusal is one sentence in the language the app is being read in: the
  // caller names what was refused, and the name goes through the dictionary
  // with everything else. English mode used to read «Subscription suspended —
  // التحصيل مقفول» on the same line.
  toast(`${t('الاشتراك موقوف')} — ${t(what || 'الحفظ مقفول')}`, 'err');
  return true;
}

const isPastBooking = (b) => !!b && String(b.tripDate || '') < todayISO();
const mayCancelBooking = (b) => !!b && !b.cancelled && !isPastBooking(b);

// The app's own yes/no. An installed app has no browser dialog: confirm()
// returns at once, so a button that asked it did nothing at all — no sheet, no
// error, no navigation. Everything that needs a yes asks here instead.
function askOk({ title, body = '', ok = 'أيوه', cancel = 'رجوع', danger = false }) {
  return new Promise((resolve) => {
    let answered = false;
    const s = sheet(
      `<div class="pad form">
        <h3>${esc(t(title))}</h3>
        ${body ? `<p class="hint" dir="auto">${esc(body)}</p>` : ''}
        <button class="primary${danger ? ' danger-solid' : ''}" id="ok-yes" type="button">${esc(t(ok))}</button>
        <button class="ghost" type="button" data-close>${esc(t(cancel))}</button>
      </div>`,
      { onClose: () => { if (!answered) { answered = true; resolve(false); } } },
    );
    s.el.querySelector('#ok-yes').onclick = () => { answered = true; s.close(); resolve(true); };
  });
}

function cancelReasonSheet(onSend, opts = {}) {
  const { sendLabel = 'ابعت الطلب للمدير', onCancel = null } = opts;
  let sent = false;
  const s = sheet(
    `<div class="pad form">
    <h3>سبب الإلغاء</h3>
    <div class="reason-chips" id="cancel-reasons">
      ${CANCEL_REASONS.map(([k, label]) => `<button type="button" class="chip-btn" data-reason="${k}">${esc(t(label))}</button>`).join('')}
    </div>
    <input id="cancel-note" type="text" dir="auto" autocomplete="off" placeholder="${esc(t('تفاصيل (اختياري)'))}">
    <button class="primary" id="cancel-send" type="button" disabled>${esc(t(sendLabel))}</button>
    <button class="ghost" type="button" data-close>${esc(t('رجوع'))}</button>
  </div>`,
    {
      // Closing the sheet without a reason cancels the cancellation: the caller
      // is waiting for an answer either way.
      onClose: () => {
        if (!sent && onCancel) onCancel();
      },
    },
  );
  let code = '';
  s.el.querySelectorAll('[data-reason]').forEach((b) => {
    b.onclick = () => {
      code = b.dataset.reason;
      s.el.querySelectorAll('[data-reason]').forEach((x) => x.classList.toggle('on', x === b));
      s.el.querySelector('#cancel-send').disabled = false;
    };
  });
  s.el.querySelector('#cancel-send').onclick = () => {
    const note = s.el.querySelector('#cancel-note').value.trim();
    const label = (CANCEL_REASONS.find(([k]) => k === code) || [])[1] || '';
    sent = true;
    s.close();
    onSend({ reasonCode: code, reasonLabel: label, reason: note });
  };
}

// A cancellation is one screen now, not three. It used to ask «متأكد؟», then a
// sheet for the reason, then a second sheet for where the money went, and a third
// for the way a refund went back. Everything a cancellation has to record is on
// this one sheet: the reason, and the money's destination with the method or the
// ticket it moved to. The button at the bottom does the work.
// Resolves the whole answer, or null when he backs out.
function cancelOneSheet(bk) {
  const paid = Math.round(Number(bk.amountPaid || 0) * 100) / 100;
  const cur = bk.currency || currency();
  return new Promise((resolve) => {
    let answered = false;
    let code = '';
    let kind = '';
    let movedTo = '';
    let method = '';
    const s = sheet(
      `<div class="pad form">
      <h3>${esc(t('إلغاء الحجز'))}</h3>
      <p class="hint" dir="auto">${esc(`${bk.firstName || ''} ${bk.lastName || ''}`.trim() || '—')} · ${esc(bk.tripName || '—')} · ${esc(fmtDate(bk.tripDate))}</p>
      <div class="reason-chips" id="cx-reasons">
        ${CANCEL_REASONS.map(([k, label]) => `<button type="button" class="chip-btn" data-reason="${k}">${esc(t(label))}</button>`).join('')}
      </div>
      <input id="cx-note" type="text" dir="auto" autocomplete="off" placeholder="${esc(t('تفاصيل (اختياري)'))}">
      ${
        paid > 0
          ? `<h3 class="section">${esc(t('فلوس التكت'))}</h3>
      <p class="hint">${esc(`${t('التكت ده عليه')} ${money(paid, cur)}. ${t('الفلوس دي راحت فين؟')}`)}</p>
      <div class="reason-chips" id="cx-money">
        <button type="button" class="chip-btn" data-money="refunded">${esc(t('اترجعت للضيف'))}</button>
        <button type="button" class="chip-btn" data-money="kept">${esc(t('فضلت مع السنتر'))}</button>
        <button type="button" class="chip-btn" data-money="credited">${esc(t('اتحولت لتكت تاني'))}</button>
      </div>
      <div id="cx-extra"></div>`
          : ''
      }
      <button class="primary" id="cx-go" type="button" disabled>${esc(t('أيوه، الغيه'))}</button>
      <button class="ghost" type="button" data-close>${esc(t('رجوع — مش هلغيه'))}</button>
    </div>`,
      { onClose: () => { if (!answered) resolve(null); } },
    );
    const go = s.el.querySelector('#cx-go');
    const extra = s.el.querySelector('#cx-extra');
    const refresh = () => {
      const needMoney = paid > 0 && !kind;
      const needMethod = kind === 'refunded' && !method;
      go.disabled = !code || needMoney || needMethod;
    };
    s.el.querySelectorAll('[data-reason]').forEach((b) => {
      b.onclick = () => {
        code = b.dataset.reason;
        s.el.querySelectorAll('[data-reason]').forEach((x) => x.classList.toggle('on', x === b));
        refresh();
      };
    });
    if (paid > 0) {
      s.el.querySelectorAll('[data-money]').forEach((b) => {
        b.onclick = () => {
          kind = b.dataset.money;
          s.el.querySelectorAll('[data-money]').forEach((x) => x.classList.toggle('on', x === b));
          if (kind === 'refunded') {
            extra.innerHTML = `<p class="hint">${esc(t('الفلوس رجعت إزاي؟'))}</p>
              <div class="reason-chips" id="cx-method">${PAY_METHODS.map(([k, label]) => `<button type="button" class="chip-btn" data-method="${esc(k)}">${esc(t(label))}</button>`).join('')}</div>`;
            extra.querySelectorAll('[data-method]').forEach((m) => {
              m.onclick = () => {
                method = m.dataset.method;
                extra.querySelectorAll('[data-method]').forEach((x) => x.classList.toggle('on', x === m));
                refresh();
              };
            });
          } else if (kind === 'credited') {
            extra.innerHTML = `<label>${esc(t('سيريال التكت التاني'))}<input id="cx-serial" dir="ltr" autocomplete="off" placeholder="HRG-261222-001-XXXX"></label>
              <p class="hint">${esc(t('سيبها فاضية لو مش معاك دلوقتي.'))}</p>`;
          } else {
            extra.innerHTML = '';
          }
          refresh();
        };
      });
    }
    go.onclick = () => {
      const noteEl = s.el.querySelector('#cx-note');
      const serialEl = s.el.querySelector('#cx-serial');
      movedTo = serialEl ? String(serialEl.value || '').trim().toUpperCase() : '';
      const label = (CANCEL_REASONS.find(([k]) => k === code) || [])[1] || '';
      answered = true;
      s.close();
      resolve({ reasonCode: code, reasonLabel: label, reason: String((noteEl || {}).value || '').trim(), kind, movedTo, method });
    };
  });
}

// One line naming the reason, in the language the screen is in.
// What happened to the money, in his words, everywhere it is written.
function moneyWord(kind) {
  if (kind === 'refunded') return t('اترجعت للضيف');
  if (kind === 'credited') return t('اتحولت لتكت تاني');
  if (kind === 'kept') return t('فضلت مع السنتر');
  return '';
}

// The question the manager answers before a cancellation is written. It is not
// a confirmation: it decides what the ledger records.
// Resolves { kind, movedTo }. «اتحولت لتكت تاني» asks which ticket, because the
// money that moves is the one thing nobody can look up later: the row said the
// cash went somewhere and never said where. The serial is optional — a seller at
// the desk without the other ticket must still be able to cancel.
function askCancelMoney(amount, cur) {
  return new Promise((resolve) => {
    let answered = false;
    // One sheet, two questions. The method question used to open a second sheet
    // over this one, and the app keeps a single sheet at a time: opening it
    // closed this one, which read as «he backed out» and cancelled nothing.
    const s = sheet(`<div id="cm-wrap"></div>`, {
      onClose: () => { if (!answered) resolve({ kind: '', movedTo: '', method: '' }); },
    });
    const wrap = s.el.querySelector('#cm-wrap');
    const pick = (kind, movedTo = '', method = '') => {
      answered = true;
      s.close();
      resolve({ kind, movedTo, method });
    };
    const paintAsk = () => {
      wrap.innerHTML = `<h2 class="section">${esc(t('فلوس التكت'))}</h2>
        <div class="card form">
          <p class="hint">${esc(`${t('التكت ده عليه')} ${money(amount, cur)}. ${t('الفلوس دي راحت فين؟')}`)}</p>
          <button class="primary" id="cm-refund" type="button">${esc(t('اترجعت للضيف'))}</button>
          <button class="ghost" id="cm-kept" type="button">${esc(t('فضلت مع السنتر'))}</button>
          <button class="ghost" id="cm-credit" type="button">${esc(t('اتحولت لتكت تاني'))}</button>
          <button class="link" id="cm-cancel" type="button">${esc(t('رجوع — مش هلغيه'))}</button>
        </div>`;
      // A refund has a way back as well as a reason: the day-close refund table
      // and the Excel money sheet both print a Method cell, and it was empty on
      // every refund because nobody was ever asked. The same three ways the money
      // comes in, because it goes back the way it came.
      wrap.querySelector('#cm-refund').onclick = () => {
        wrap.innerHTML = `<h2 class="section">${esc(t('اترجعت للضيف'))}</h2>
          <div class="card form">
            <p class="hint">${esc(t('الفلوس رجعت إزاي؟'))}</p>
            ${PAY_METHODS.map(([k, label], i) => `<button type="button" class="${i ? 'ghost' : 'primary'}" data-refund-method="${esc(k)}">${esc(t(label))}</button>`).join('')}
            <button class="link" id="cm-back" type="button">${esc(t('رجوع'))}</button>
          </div>`;
        wrap.querySelectorAll('[data-refund-method]').forEach((b) => {
          b.onclick = () => pick('refunded', '', b.dataset.refundMethod);
        });
        wrap.querySelector('#cm-back').onclick = paintAsk;
      };
      wrap.querySelector('#cm-kept').onclick = () => pick('kept');
      // «Moved to another ticket» asks which one, in this same sheet: the serial
      // is optional, because a seller at the desk without the other ticket must
      // still be able to cancel.
      wrap.querySelector('#cm-credit').onclick = () => {
        wrap.innerHTML = `<h2 class="section">${esc(t('اتحولت لتكت تاني'))}</h2>
          <div class="card form">
            <p class="hint">${esc(t('اكتب سيريال التكت اللي الفلوس اتحولت عليه — أو سيبها فاضية لو مش معاك دلوقتي.'))}</p>
            <label>${esc(t('سيريال التكت التاني'))}
              <input id="cm-serial" dir="ltr" autocomplete="off" placeholder="HRG-261222-001-XXXX">
            </label>
            <button class="primary" id="cm-serial-go" type="button">${esc(t('احفظ التحويل'))}</button>
            <button class="ghost" id="cm-serial-skip" type="button">${esc(t('مش معايا — كمّل من غيرها'))}</button>
          </div>`;
        const val = () => String((wrap.querySelector('#cm-serial') || {}).value || '').trim().toUpperCase();
        wrap.querySelector('#cm-serial-go').onclick = () => pick('credited', val());
        wrap.querySelector('#cm-serial-skip').onclick = () => pick('credited', '');
        setTimeout(() => { const i = wrap.querySelector('#cm-serial'); if (i) i.focus(); }, 150);
      };
      wrap.querySelector('#cm-cancel').onclick = () => pick('');
    };
    paintAsk();
  });
}

// The stop in front of an expired passport. It names the guest and it does not
// save anything unless he says he knows.
// A ticket dated in the past is not wrong — a booking written up the next
// morning, a correction — but it is never what he meant when he tapped today
// and forgot to change the date, and the paper for that day has already been
// printed and signed. One quiet question, and «أيوه» goes straight through.
function askPastDate(date) {
  return new Promise((resolve) => {
    let answered = false;
    const s = sheet(`<h2 class="section">التاريخ فات</h2>
      <div class="card form">
        <p class="hint">${esc(t('التاريخ اللي اخترته'))} ${esc(dateLong(date))} — ${esc(t('قبل النهاردة. التكت هيدخل على ورقة اليوم ده، ومش هيظهر في تقفيل النهاردة.'))}</p>
        <button class="primary" id="past-go" type="button">أيوه — التاريخ صح</button>
        <button class="ghost" id="past-back" type="button">رجوع — أغيّر التاريخ</button>
      </div>`,
      { onClose: () => { if (!answered) resolve(false); } },
    );
    const pick = (v) => { answered = true; s.close(); resolve(v); };
    s.el.querySelector('#past-go').onclick = () => pick(true);
    s.el.querySelector('#past-back').onclick = () => pick(false);
  });
}

function askExpiredPassport(who) {
  return new Promise((resolve) => {
    let answered = false;
    const s = sheet(`<h2 class="section">باسبور منتهي</h2>
      <div class="card form">
        <p class="hint">الباسبور منتهي عند: ${esc(who)}. المركب مش بيقبل باسبور منتهي، والتكت هيتطبع وعليه علامة PASSPORT EXPIRED.</p>
        <button class="primary" id="exp-go" type="button">أنا متأكد — كمّل التكت</button>
        <button class="ghost" id="exp-back" type="button">رجوع — أصحح التاريخ</button>
      </div>`,
      { onClose: () => { if (!answered) resolve(false); } },
    );
    const pick = (v) => { answered = true; s.close(); resolve(v); };
    s.el.querySelector('#exp-go').onclick = () => pick(true);
    s.el.querySelector('#exp-back').onclick = () => pick(false);
  });
}

function cancelReasonLine(c) {
  if (!c) return '';
  const label = c.reasonCode ? t(c.reasonLabel || '') : '';
  if (label && c.reason) return `${label} — ${c.reason}`;
  if (label) return label;
  return c.reason || '';
}

// Which panel of a ticket is open: the ticket, the day sheet or the boat list.
// It lives outside the screen because a finished sync redraws the screen it is
// on, and the redraw used to drop the manager back on التكت a few seconds after
// he opened البوت لست. It is remembered per booking, so opening another ticket
// starts on its ticket.
let docTab = 'ticket';
let docTabFor = '';

// The day and the boat he is working on, on the ورقة اليوم screen. A finished
// sync redraws the screen he is on, and the redraw used to come back with
// today's date and «كل المراكب» again: he picked a day to print its paper and
// lost it. The day he chose is the day he comes back to, across a redraw, a
// sync and a trip to another screen, until he picks another one. It is not
// written to the store: the app is opened fresh every morning, and a new day
// starts on today.
let sheetsDate = '';
let sheetsBoat = '';

function renderBooking(id) {
  const bk = state.bookings.find((x) => x.id === id);
  if (!bk) {
    return page('<div class="empty">الحجز مش موجود</div>', { active: 'list', back: '#/list' });
  }
  // A ticket carries a guest's name and what he paid. Only the seller who wrote
  // it, the manager and the assistant may read it; another seller gets a plain
  // sentence, not a screen with the money cut out of it.
  if (!isManager() && !isAssistant() && bk.sellerId !== (state.account && state.account.id)) {
    return page(
      `<div class="card"><div class="empty">${esc(t('التكت ده مش بتاعك — بيتفتح لصاحبه أو للمدير بس'))}</div></div>`,
      { active: '', back: '#/list' },
    );
  }
  if (docTabFor !== bk.id) {
    docTabFor = bk.id;
    docTab = 'ticket';
  }
  const editable = canEdit(bk);
  page(
    `<p class="hint center sync-note" id="ticket-sync-note" hidden>${esc(t('التكت ده لسه على التليفون — مش على السيرفر لسه.'))}</p>
    ${
      bk.cancelled
        ? `<div class="warn cancelled-banner">${esc(t('الحجز ملغي'))}${
            bk.cancelled.byName ? ' — ' + esc(bk.cancelled.byName) : ''
          } ${esc(fmtDate(dayOf(bk.cancelled.at)))}. ${esc(t('الضيف مش على المركب.'))} ${esc(
            bk.cancelled.money === 'kept'
              ? t('الفلوس فضلت مع السنتر، وهي في حساب اليوم.')
              : bk.cancelled.money === 'credited'
                ? t('الفلوس اتحولت لتكت تاني.')
                : t('الفلوس مش في حساب اليوم.'),
          )}${
            cancelReasonLine(bk.cancelled)
              ? `<br><b>${esc(t('السبب'))}:</b> ${esc(cancelReasonLine(bk.cancelled))}`
              : ''
          }${
            bk.cancelled.money
              ? `<br><b>${esc(t('الفلوس:'))}</b> ${esc(moneyWord(bk.cancelled.money))}${
                  bk.cancelled.moneyAmount
                    ? ' — ' + esc(money(bk.cancelled.moneyAmount, bk.cancelled.moneyCurrency || bk.currency))
                    : ''
                }`
              : ''
          }</div>`
        : ''
    }
    <div class="seg s4" id="doc-tabs">
      <button class="seg-item${docTab === 'ticket' ? ' on' : ''}" data-tab="ticket">التكت</button>
      <button class="seg-item${docTab === 'daily' ? ' on' : ''}" data-tab="daily">ورقة اليوم</button>
      <button class="seg-item${docTab === 'boat' ? ' on' : ''}" data-tab="boat">البوت لست</button>
    </div>
    <div id="doc-panel"></div>
    ${historyBlock(bk)}
    ${bk.noPassport
      ? `<div class="warn">الضيف ده محجوز من غير باسبور — الاسم مكتوب بالإيد. الباسبور مش متشيك.
          ${editable ? '<button class="ghost small" id="add-pp" style="margin-top:8px"> أضف الباسبور دلوقتي</button>' : ''}
        </div>`
      : ''}
    ${pastVisitsCard(bk)}
    ${(() => {
      // Two phones can edit one ticket. When both touched the same field, the
      // later edit stands and this line says so: the ticket is the paper the
      // guest carries, so a change nobody was told about is worse than a
      // change that did not happen.
      const conf = bk._conflicts || {};
      const keys = Object.keys(conf);
      if (!keys.length) return '';
      const labels = keys.map((k) => fieldLabel(k)).filter(Boolean).join(' · ');
      return `<div class="warn conflict-line">${esc(t('اتغيرت على جهاز تاني'))}: ${esc(labels)} — ${esc(t('راجعها'))}</div>`;
    })()}
    <h2 class="section">بيانات الحجز</h2>
    <div class="kv">
      ${kv('التاريخ', fmtDate(bk.tripDate))}
      ${kv('الرحلة', bk.tripName)}
      ${kv('المركب', boatPair(bk.boatName))}
      ${kv('الفندق', bk.hotel)}
      ${kv('الغرفة', bk.room)}
      ${showMoney() && !bk.cancelled ? kv('السعر', money(bk.price, bk.currency)) : ''}
      ${showMoney() && !bk.cancelled ? priceWorkLine(bk) : ''}
      ${bk.paxType === 'child' ? kv('الفئة', t('طفل')) : ''}
      ${showMoney() && !bk.cancelled ? kv('المدفوع', money(bk.amountPaid, bk.currency)) : ''}
      ${showMoney() ? kv('البائع', bk.sellerName) : ''}
      ${kv('ضيوف / رضع', `\u2066${bk.pax || 1} / ${bk.infants || 0}\u2069`)}
      ${kv('وقت الرحلة', timeText(bk.tripTime, bk.slot) || '—')}
    </div>
    <h2 class="section">بيانات الباسبور</h2>
    <div class="kv">
      ${kv('الاسم', `${bk.firstName} ${bk.lastName}`)}
      ${kv('تاريخ الميلاد', fmtDate(bk.dob))}
      ${kv('الجنسية', bk.nationality)}
      ${kv('النوع', sexWord(bk.sex))}
      ${kv('رقم الباسبور', bk.passportNumber, true)}
      ${kv('انتهاء الباسبور', fmtDate(bk.passportExpiry))}
      ${kv('بلد الإصدار', bk.issuingCountry)}
    </div>
    ${(() => {
      const gs = guestList(bk);
      if (gs.length < 2) return '';
      const boarded = gs.filter((g) => g.boardedAt).length;
      const at = (v) => (v ? fmtTime(v) : '—');
      // A guest added by mistake can be taken off again; the party's price and
      // what was paid stay exactly as they are, and pax follows the party.
      const canDrop = !bk.cancelled && gs.length > 1 && (editable || isManager());
      return `<h2 class="section">الضيوف (${gs.length}) — صعد ${boarded} من ${gs.length}</h2>
      <div class="card"><div class="boat-guests">
        ${gs
          .map((g, i) =>
            guestBlock(
              { ...g, room: bk.room, hotel: bk.hotel },
              i,
              `${g.boardedAt ? `<span class="bg-board">صعد ${esc(at(g.boardedAt))}</span>` : ''}${
                canDrop ? `<button class="chip-btn danger bg-drop" data-drop-guest="${i}">امسح</button>` : ''
              }`,
            ),
          )
          .join('')}
      </div>
        <p class="hint">سعر واحد للعائلة: ${esc(money(bk.price, bk.currency))}. مسح ضيف مش بيغيّر السعر ولا المدفوع. قائمة المركب بتطلع سطر لكل ضيف — والإقرار الطبي بيتكتب ويتوقع على ورقة السنتر.</p>
        ${
          canDrop || (editable && !bk.cancelled)
            ? `<div class="pax-line"><span class="lbl-row">${esc(t('كبير ولا طفل'))}</span>${gs
                .map((g, i) => {
                  const kind = g.paxType || (i === 0 ? bk.paxType : '') || '';
                  return `<button class="chip-btn pax-btn ${kind === 'child' ? 'child' : ''}" data-guest-pax="${i}">${esc(
                    guestName(g) || `#${i + 1}`,
                  )}: ${esc(kind === 'child' ? t('طفل') : t('كبير'))}</button>`;
                })
                .join('')}</div>
              <div class="hint">${esc(t('دوس على الاسم لو هو طفل أو كبير.'))}</div>`
            : ''
        }</div>`;
    })()}
    ${bk.notes ? `<h2 class="section">ملاحظات</h2><div class="card">${esc(bk.notes)}</div>` : ''}
    ${
      // After the trip, a guest who never came is marked here: the count on his
      // name is what stops the next place being held for him.
      (isManager() || isAssistant() || canEdit(bk)) && !bk.cancelled && bk.tripDate <= todayISO()
        ? bk.noShow
          ? `<div class="btn-row" style="margin-top:14px"><span class="chip warn">${esc(t('مجاش'))}</span>${
              isManager() ? `<button class="ghost" id="noshow-undo">${esc(t('رجّعه'))}</button>` : ''
            }</div>`
          : `<div class="btn-row" style="margin-top:14px"><button class="ghost" id="noshow-btn">${esc(t('الضيف مجاش'))}</button></div>`
        : ''
    }
    ${
      // Changing a saved ticket is the manager's alone: a seller never gets the
      // control, and the screen behind it turns him away as well.
      isManager() && !bk.cancelled
        ? `<div class="btn-row" style="margin-top:14px"><button class="ghost" id="edit-btn">${icon('edit')} ${esc(t('تعديل التكت'))}</button></div>`
        : ''
    }
    ${
      isManager() && !bk.cancelled
        ? isPastBooking(bk)
          ? `<p class="hint center closed-line">${esc(t('التكت ده فات — الإلغاء مقفول'))}</p>`
          : `<div class="btn-row" style="margin-top:14px">
            ${
              bk.cancelAsk
                ? `<button class="ghost" id="cancel-ok"> موافقة على الإلغاء</button><button class="ghost" id="cancel-no"> رفض الطلب</button>`
                : ''
            }
            <button class="ghost" id="del-btn"> إلغاء الحجز</button>
          </div>
          ${
            bk.priceAsk
              ? `<div class="card" style="margin-top:12px">
                  <p class="hint">طلب سعر من ${esc(bk.priceAsk.byName || '')}: ${esc(
                    money(bk.priceAsk.price, bk.currency),
                  )} بدل ${esc(money(bk.price, bk.currency))} — ${esc(bk.priceAsk.reason || '')}</p>
                  <div class="btn-row"><button class="ghost" id="price-ok">وافق على السعر</button><button class="ghost" id="price-no">ارفض الطلب</button></div>
                </div>`
              : ''
          }
          ${bk.cancelAsk ? `<p class="hint center">طلب إلغاء من ${esc(bk.cancelAsk.byName || '')}${cancelReasonLine(bk.cancelAsk) ? ': ' + esc(cancelReasonLine(bk.cancelAsk)) : ''}</p>` : ''}`
        : editable && !bk.cancelled
          ? bk.cancelAsk
            ? `<p class="hint center">طلب الإلغاء اتبعت للمدير ومستني موافقته.</p>`
            : isPastBooking(bk)
              ? `<p class="hint center closed-line">${esc(t('التكت ده فات — الإلغاء مقفول'))}</p>`
              : `<div class="btn-row" style="margin-top:14px"><button class="ghost" id="ask-cancel"> طلب إلغاء</button></div>
               <p class="hint center">الإلغاء أو استرجاع الفلوس محتاج موافقة المدير.</p>`
          : ''
    }`,
    // The ticket is its own screen, not the boat list: nothing in the bar is
    // the current place here.
    { active: '', back: '#/list' },
  );

  // A ticket that only exists on this phone is a ticket the desk cannot see.
  // The line above says so until the row leaves, and a sync redraws the screen,
  // so nothing has to be undone when it lands.
  (async () => {
    const el = $('#ticket-sync-note');
    if (!el) return;
    try {
      const rows = await store.dirty();
      if (rows.some((r) => r.id === bk.id)) el.hidden = false;
    } catch (e) {
      /* the line stays hidden: not knowing is not the same as claiming */
    }
  })();

  const panels = {
    ticket: () => ticketPanel(bk),
    daily: () => dailyPanel(bk),
    boat: () => boatPanel(bk),
  };
  const paint = (tab) => {
    $('#doc-panel').innerHTML = panels[tab]();
    // The ticket is English in both interface languages: the guest reads it, not
    // the seller. Only the card is forced, so the buttons and the app around it
    // stay in the language he picked.
    if (tab === 'ticket') {
      const card = document.querySelector('#doc-panel .ticket-card');
      if (card) {
        applyEnglish(card);
        // English reads left to right, so the card does too even when the app
        // around it is Arabic.
        card.setAttribute('dir', 'ltr');
      }
    }
    const collect = $('#collect');
    if (collect) collect.onclick = () => collectSheet(bk);
    const woUndo = $('#wo-undo');
    if (woUndo)
      woUndo.onclick = async () => {
        if (!isManager()) return;
        if (await licenceLock(t('الشطب مقفول'))) return;
        const w = bk.writtenOff || {};
        await patchBk(bk.id, { writtenOff: null });
        await logEvent(`اتلغى شطب الباقي ${money(w.amount || 0, w.currency || bk.currency)}`, {
          kind: 'booking',
          targetId: bk.id,
          writtenOff: 0,
        });
        await reload();
        syncNow();
        toast(t('اتلغى الشطب — الباقي رجع'));
        renderBooking(bk.id);
      };
    const send = $('#send-ticket');
    const note = $('#send-note');
    const say = (text, kind) => {
      // A refusal that draws nothing is a dead button. If the line is not on the
      // screen, say it out loud instead of saying nothing.
      if (!note) {
        toast(text, kind === 'err' ? 'err' : 'ok');
        return;
      }
      note.textContent = text;
      note.className = 'hint center' + (kind ? ' ' + kind : '');
    };
    if (send)
      send.onclick = async () => {
        // One tap, one letter. The button is disabled in the same breath as the
        // first tap, but the panel redraws while the letter is in flight and the
        // second tap of a double tap lands on a fresh button that never saw the
        // first. So the check is on the way in, and the mark outlives the button.
        if (sendingNow.has(bk.id)) {
          say(t('التكت بيتبعت دلوقتي — استنى ثانية'), 'warn');
          return;
        }
        sendingNow.add(bk.id);
        const caption = ticketCaption(bk);
        const digits = waDigits(bk.guestPhone);
        send.disabled = true;
        // The send is two halves — the letter and the share sheet — and the mark
        // comes off when both are done, not when the first one is.
        let halves = 2;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          clearTimeout(belt);
          sendingNow.delete(bk.id);
          const b = document.querySelector('#send-ticket');
          if (b) b.disabled = false;
        };
        const finished = () => {
          if (released) return;
          if (--halves > 0) return;
          release();
        };
        const belt = setTimeout(release, SENDING_MAX_MS);
        // The letter is started first and never waited for: the share sheet
        // needs the tap that is happening now, and a second of waiting for the
        // mail server would spend it. Its answer arrives on the line under the
        // button when it comes.
        const to = String(bk.guestEmail || '').trim();
        const from = String((state.centre && state.centre.email) || '').trim();
        // The letter ends with the centre's name and the address the guest can
        // answer, and nothing else: no street, no postcode, no placeholder
        // standing in for one. WhatsApp gets the message on its own, without
        // the footer, because it is a chat and not a letter.
        const centreName = String((state.centre && state.centre.name) || '').trim();
        // The ticket itself travels with the letter: the words already written
        // say the ticket is in the picture, and in an email that is only true if
        // the picture is on it. If the picture cannot be built there is nothing
        // to attach, and a letter pointing at nothing is worse than no letter,
        // so the email is skipped and the line under the button says it did not
        // go.
            // What the server said, in his words: a manager cannot act on «it did
            // not go».
            const mailFailLine = (res) => {
              const en = getLang() === 'en';
              const why = res && res.error;
              if (why === 'no-centre-email')
                return en
                  ? 'The email did not go — the centre has no email address. Set it in the centre details (بيانات السنتر). WhatsApp is open.'
                  : 'الإيميل ما اتبعتش — مفيش إيميل للسنتر. ضيفه في «بيانات السنتر». واتساب مفتوح.';
              if (why === 'sender not verified')
                return en
                  ? "The email did not go — the app's sending address is not cleared with the mail service yet. That is the app's side, not the centre's email, and the app owner clears it. WhatsApp is open."
                  : 'الإيميل ما اتبعتش — عنوان الإرسال بتاع التطبيق لسه ما اتظبطش عند خدمة الإيميل. ده مش إيميل السنتر، وبيتظبط من عند صاحب التطبيق. واتساب مفتوح.';
              if (why === 'already-sent')
                return en
                  ? 'The email was already sent a moment ago, so it was not sent again. WhatsApp is open.'
                  : 'الإيميل اتبعت خلاص من شوية، فمش هيتبعت تاني. واتساب مفتوح.';
              if (why === 'mail not configured')
                return en
                  ? "The email did not go — the mail service is not set up for the app at all, which the app owner fixes. WhatsApp is open."
                  : 'الإيميل ما اتبعتش — خدمة الإيميل مش متظبطة على التطبيق خالص، وده بيتظبط من عند صاحب التطبيق. واتساب مفتوح.';
              if (why === 'no-image')
                return en
                  ? 'The email did not go — the ticket picture could not be made. WhatsApp is open.'
                  : 'الإيميل ما اتبعتش — صورة التكت مطلعتش. واتساب مفتوح.';
              return en
                ? 'The email did not go — the server did not accept it. WhatsApp is open.'
                : 'الإيميل ما اتبعتش — السيرفر رفضه. واتساب مفتوح.';
            };
        const letter = (async () => {
          // Two different things go missing here and they need two different
          // sentences: no guest address means WhatsApp only, no centre address
          // means the letter cannot leave at all.
          if (!to) return { skipped: true };
          if (!from) return { error: 'no-centre-email' };
          let picture = null;
          try {
            const file = await ticketFile(bk, state.centre);
            picture = await blobToBase64(file.blob);
          } catch (e) {
            picture = null;
          }
          if (!picture) return { error: 'no-image' };
          const letter = mailLetter(bk, state.centre || {}, from);
          return mailGuest({
            to,
            booking: bk.id,
            replyTo: from,
            fromName: String((state.centre && state.centre.name) || '').trim(),
            subject: `${centreName || t('السنتر')} — ${t('تكت الحجز')} ${padSerial(bk.serial)}`,
            text: letter.text,
            html: letter.html,
            // The name here is the cid the letter points at, so the ticket shows
            // where the words say it is instead of sitting under the footer.
            attachment: { name: 'ticket.png', content: picture },
          });
        })();
        letter
          .then((res) => {
            if (res && res.ok) {
              clearMailBroken();
              say(t('الإيميل اتبعت على العميل — وواتساب مفتوح. التكت لسه ما اتبعتش من واتساب.'), 'ok');
            } else if (res && res.skipped) say(t('مفيش إيميل على التكت، فواتساب بس. التكت لسه ما اتبعتش من واتساب.'), 'warn');
            else {
              // The two answers that are the app's own side are remembered, so
              // the next ticket says it before the tap instead of after it.
              const why = res && res.error;
              if (why === 'sender not verified' || why === 'mail not configured') setMailBroken(why);
              say(mailFailLine(res), 'err');
            }
          })
          .catch(() => say(mailFailLine(null), 'err'))
          .finally(finished);
        try {
          const pic = await ticketFile(bk, state.centre);
          // One tap, picture and all: the phone's own share sheet carries the
          // image file and the caption, and WhatsApp is one of the apps in it.
          // This is the only route that sends the picture itself — a wa.me link
          // carries text and nothing else — so it is tried first whether or not
          // the booking has a number.
          const res = await shareTicket(bk, state.centre, { caption });
          if (res === 'shared') {
            toast('التكت اتبعت كصورة', 'ok');
            return;
          }
          if (res === 'cancelled') {
            toast('اتلغى الإرسال — مفيش حاجة اتبعتت');
            return;
          }
          // The phone cannot share a file (a desktop browser, an old WebView):
          // the picture is saved and WhatsApp opens on the guest's chat with
          // the words, and he attaches the file it just saved. shareTicket has
          // already written that file on this path, so it is not written twice.
          const saved = res && res.how === 'saved' ? true : saveTicketFile(pic);
          if (digits) {
            const link = waComposeLink(digits, caption);
            const win = window.open(link, '_blank');
            if (!win) location.href = link;
            toast(saved ? 'الصورة اتحفظت — ارفقها من واتساب' : 'افتح واتساب وارفق الصورة', saved ? 'ok' : 'warn');
          } else {
            toast('اتنزّلت صورة التكت — ابعتها من واتساب', 'ok');
          }
        } catch (e) {
          toast('مقدرتش أجهز صورة التكت', 'err');
        } finally {
          finished();
        }
      };
    const ppOk = $('#pp-ok');
    if (ppOk)
      ppOk.onclick = async () => {
        await patchBk(bk.id, { ppCheckedAt: new Date().toISOString() });
        await logEvent('راجع رقم الباسبور من الباسبور', { kind: 'booking', targetId: bk.id });
        await reload();
        syncNow();
        toast(t('اتسجل إنك راجعت الرقم'));
        renderBooking(bk.id);
      };
    const pt = $('#print-ticket');
    if (pt)
      pt.onclick = () => {
        const c = bk.check || null;
        const doubtful = c && (c.docNumber === false || c.composite === false);
        if (doubtful && !bk.ppCheckedAt) return toast(t('راجع رقم الباسبور الأول — التكت مش هيطلع برقم مش متأكد منه'), 'err');
        // A diving booking prints the dive ticket SW-DT-01: two copies on one
        // sheet, the guest's and the office's. A snorkel booking keeps the
        // sheet it always had.
        if (!bk.snorkelOnly) {
          printDiveTicket({ centre: state.centre, b: bk, currency: currency(), lang: langForCountry(bk.nationality || bk.country) });
          logFormPrint('SW-DT-01', { date: bk.tripDate, boatName: bk.boatName, tripName: bk.tripName, count: 1 });
          return;
        }
        printTicketPlaceholder({ centre: state.centre, b: bk, currency: currency() });
      };
    const pds = $('#print-ds');
    if (pds)
      pds.onclick = () => {
        printDailyBoatSheet({ centre: state.centre, date: bk.tripDate, groups: dayGroups(bk.tripDate), currency: currency() });
        logFormPrint('SW-DS-01', { date: bk.tripDate, boatName: '', tripName: '', count: visibleBookings().filter((b) => b.tripDate === bk.tripDate).length });
      };
    const pbl = $('#print-bl');
    if (pbl)
      pbl.onclick = async () => {
        const setup = await tripSetupFor(bk.tripDate, bk.boatName, bk.tripName);
        printBoatList({ centre: state.centre, date: bk.tripDate, boatName: bk.boatName, tripName: bk.tripName, setup, rows: boatRows(sameTrip(bk)) });
        logFormPrint('SW-BL-01', { date: bk.tripDate, boatName: bk.boatName, tripName: bk.tripName, count: sameTrip(bk).length });
      };
  };
  paint(docTab);

  $('#doc-tabs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tab]');
    if (!t) return;
    docTab = t.dataset.tab;
    for (const b of $$('#doc-tabs .seg-item')) b.classList.toggle('on', b === t);
    paint(t.dataset.tab);
  });

  for (const btn of document.querySelectorAll('[data-guest-pax]')) {
    btn.onclick = async () => {
      const i = Number(btn.dataset.guestPax);
      const gs = guestList(bk);
      const nowChild = !(gs[i] && gs[i].paxType === 'child');
      const who = guestName(gs[i]) || '—';
      // The party changed, so the trip's sum changed with it: a ticket priced by
      // the app is re-priced, and a price the seller typed stays exactly as he
      // left it.
      const reprice = (next) => {
        if (!bk.priceAuto || bk.priceAdult == null) return {};
        const split = partySplit(next);
        const total = Math.round((split.adults * bk.priceAdult + split.children * (bk.priceChild == null ? bk.priceAdult : bk.priceChild)) * 100) / 100;
        return { price: total };
      };
      if (i === 0) {
        const next = { ...bk, paxType: nowChild ? 'child' : 'adult' };
        await patchBk(bk.id, { paxType: next.paxType, ...reprice(next) });
      } else {
        const extra = (bk.guests || []).map((g) => ({ ...g }));
        const at = extra[i - 1];
        if (!at) return;
        at.paxType = nowChild ? 'child' : 'adult';
        const next = { ...bk, guests: extra };
        await patchBk(bk.id, { guests: extra, ...reprice(next) });
      }
      await logEvent(`${who} بقى ${nowChild ? 'طفل' : 'كبير'} على تكت ${logWho(bk)}`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      renderBooking(bk.id);
    };
  }

  for (const btn of document.querySelectorAll('[data-drop-guest]')) {
    btn.onclick = async () => {
      const i = Number(btn.dataset.dropGuest);
      const list = guestList(bk);
      if (list.length < 2 || !list[i]) return;
      const who = guestName(list[i]) || '—';
      const go = await askOk({ title: 'تشيل ضيف', body: `${who} — السعر والمدفوع مش هيتغيروا.`, ok: 'أيوه، شيله' });
      if (!go) return;
      const rest = list.filter((_, n) => n !== i);
      // Whoever is left first takes over the booking's own name fields, so the
      // ticket, the list and the boat sheet all still read the same person.
      const first = rest[0];
      await store.patch(
        'booking',
        bk.id,
        {
          firstName: first.firstName || '',
          lastName: first.lastName || '',
          dob: first.dob || '',
          sex: first.sex || '',
          nationality: first.nationality || '',
          passportNumber: first.passportNumber || '',
          issuingCountry: first.issuingCountry || '',
          passportExpiry: first.passportExpiry || '',
          noPassport: !!first.noPassport,
          mrzRaw: first.mrzRaw || '',
          mrzDigits: first.mrzDigits == null ? null : first.mrzDigits,
          check: first.check || null,
          namesVerified: !!first.namesVerified,
          boardedAt: first.boardedAt || null,
          guests: rest.slice(1),
          pax: rest.length,
        },
      );
      await logEvent(`شال ${who} من تكت ${logWho(bk)}`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      toast(`${who} اتشال من التكت`);
      renderBooking(bk.id);
    };
  }
  const addPp = $('#add-pp');
  if (addPp)
    addPp.onclick = () => {
      state.attachTo = { id: bk.id, at: Date.now() };
      state.scan = null;
      location.hash = '#/new';
    };
  // A cancellation is recorded, never erased: the row stays with who cancelled
  // it and when, and its money leaves the day's totals.
  const cancelBooking = async (by, ask) => {
    const a = ask || {};
    if (await licenceLock('الإلغاء مقفول')) return;
    if (isPastBooking(bk)) {
      toast(t('التكت ده فات — الإلغاء مقفول'), 'err');
      return;
    }
    // Cancelling a ticket that has money on it is also a money decision: the
    // guest either gets it back, or the centre keeps it. Leaving it unrecorded
    // took the money off every piece of paper — the ticket left the day sheet,
    // the collected total skipped it, and the cash in the drawer no longer had
    // a line saying where it went.
    const paid = Math.round(Number(bk.amountPaid || 0) * 100) / 100;
    const cur = bk.currency || currency();
    let moneyKind = '';
    let movedTo = '';
    // The way the money went back lives here, beside the kind and the serial:
    // `answer` is scoped to the question block below, and reading it after that
    // block threw a ReferenceError that lost the refund row while the
    // cancellation itself still saved.
    let refundMethod = '';
    if (paid > 0 && a.kind) {
      // The sheet that asked for the reason asked for the money in the same
      // breath, so there is nothing left to ask here.
      moneyKind = a.kind;
      movedTo = a.movedTo || '';
      refundMethod = a.method || '';
    } else if (paid > 0) {
      const answer = await askCancelMoney(paid, cur);
      moneyKind = (answer && answer.kind) || '';
      movedTo = (answer && answer.movedTo) || '';
      refundMethod = (answer && answer.method) || '';
      if (!moneyKind) {
        // He backed out: nothing is cancelled, and he is told so. A silent
        // return left him looking at a live ticket wondering whether it worked.
        toast(t('الإلغاء ماتمّش — التكت زي ما هو'), 'err');
        return;
      }
    }
    state.moneyWrite = true;
    state.moneyPending = true;
    try {
      await patchBk(bk.id, {
        cancelled: {
          at: stampLocal(),
          byId: by.id,
          byName: by.name,
          reasonCode: a.reasonCode || '',
          reasonLabel: a.reasonLabel || '',
          reason: a.reason || '',
          money: moneyKind,
          moneyAmount: moneyKind ? paid : 0,
          moneyCurrency: cur,
          movedTo: moneyKind === 'credited' ? movedTo : '',
        },
        cancelAsk: null,
      });
      if (moneyKind === 'refunded' && paid > 0) {
        // A refund is money going out, and the ledger is append-only: a negative
        // payment row is the honest record of it. Nothing is edited away.
        await store.put('payment', {
          id: uid(),
          bookingId: bk.id,
          serial: bk.serial || '',
          amount: -paid,
          currency: cur,
          at: new Date().toISOString(),
          byId: by.id,
          byName: by.name,
          day: todayISO(),
          refund: true,
          method: refundMethod,
        });
        await logEvent(`${t('رجّع')} ${money(paid, cur)} ${t('للضيف — إلغاء')} ${logWho(bk)}`, { kind: 'booking', targetId: bk.id, refunded: paid });
      }
    } finally {
      state.moneyWrite = false;
      // A write that failed must not leave the figures hidden for ever: if the
      // reload below never comes, the screen draws itself again on its own.
      setTimeout(() => {
        state.moneyPending = false;
      }, 6000);
    }
    await logEvent(
      `${t('لغى حجز')} ${logWho(bk)}${a.reasonLabel ? ` — ${a.reasonLabel}` : ''}${
        paid > 0 ? ` · ${t('الفلوس:')} ${moneyWord(moneyKind)}${movedTo ? ' — ' + movedTo : ''}` : ''
      }`,
      { kind: 'booking', targetId: bk.id },
    );
    await reload();
    // The write is in, but the phone's copy is not the whole story yet: the sync
    // that follows pulls the server's rows, and until that lands the screen can
    // be looking at a half-set — a refund here, its ticket there. So the figures
    // stay hidden until a sync comes back clean (or the wait runs out), and then
    // the screen draws itself. A number he can hand over is worth a few seconds.
    state.moneyPending = true;
    clearTimeout(state.moneyPendingTimer);
    state.moneyPendingTimer = setTimeout(() => {
      state.moneyPending = false;
      if ((location.hash || '').startsWith('#/close')) renderClose();
    }, 20000);
    syncNow();
    toast('اتلغى');
    renderBooking(bk.id);
  };
  const askCancel = $('#ask-cancel');
  if (askCancel)
    askCancel.onclick = () => {
      if (!mayCancelBooking(bk)) {
        toast(t('التكت ده فات — الإلغاء مقفول'), 'err');
        return;
      }
      cancelReasonSheet(async (ask) => {
        await patchBk(bk.id, {
          cancelAsk: {
            at: stampLocal(),
            byId: state.account.id,
            byName: state.account.name,
            reasonCode: ask.reasonCode,
            reasonLabel: ask.reasonLabel,
            reason: ask.reason,
          },
        });
        await logEvent(`طلب إلغاء حجز ${logWho(bk)}${ask.reasonLabel ? ` — ${ask.reasonLabel}` : ''}`, { kind: 'booking', targetId: bk.id });
        await reload();
        syncNow();
        toast('الطلب اتبعت للمدير');
        renderBooking(bk.id);
      });
    };
  const noShowBtn = $('#noshow-btn');
  if (noShowBtn)
    noShowBtn.onclick = async () => {
      if (await licenceLock(t('التعديل مقفول'))) return;
      const go = await askOk({ title: t('الضيف مجاش'), body: `${bk.firstName || ''} ${bk.lastName || ''}`, ok: t('اتسجل إنه مجاش') });
      if (!go) return;
      await patchBk(bk.id, {
        noShow: { at: stampLocal(), byId: state.account.id, byName: state.account.name },
      });
      await logEvent(`سجّل إن ${logWho(bk)} مجاش`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      toast(t('اتسجل إنه مجاش'));
      renderBooking(bk.id);
    };
  const noShowUndo = $('#noshow-undo');
  if (noShowUndo)
    noShowUndo.onclick = async () => {
      if (!isManager()) return;
      if (await licenceLock(t('التعديل مقفول'))) return;
      await patchBk(bk.id, { noShow: null });
      await logEvent(`شال علامة «مجاش» عن ${logWho(bk)}`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      toast(t('اتشال'));
      renderBooking(bk.id);
    };
  const cancelOk = $('#cancel-ok');
  if (cancelOk) cancelOk.onclick = async () => {
    if (!isManager()) return;
    await cancelBooking(state.account, bk.cancelAsk || {});
  };
  const priceOk = $('#price-ok');
  if (priceOk)
    priceOk.onclick = async () => {
      if (!isManager() || !bk.priceAsk) return;
      if (await licenceLock('الموافقة على السعر مقفولة')) return;
      const ask = bk.priceAsk;
      const before = Number(bk.price || 0);
      const paidBefore = Number(bk.amountPaid || 0);
      const patch = { price: ask.price, priceAsk: null, priceAuto: false };
      // The money has to balance on every screen: a ticket that took in more
      // than its new price holds the difference for the guest, so the ticket,
      // the day close and the Excel all say the same number once it goes back.
      const back = Math.max(0, Math.round((paidBefore - Number(ask.price || 0)) * 100) / 100);
      // What was taken is not rewritten. amountPaid is what the desk took when
      // the ticket was written; every collection and every refund after that is
      // its own row on the ledger, and the ticket's paid is the two added
      // together at load. Writing the new price into amountPaid here put the
      // earlier collections on the ticket a second time: a ticket with a
      // collection that was cut to a lower price read paid 70 against a price of
      // 50, with a balance of minus 20, and the day's drawer carried the 20
      // twice. The difference leaves as a refund row instead, which is what it
      // is: money going back to the guest.
      await patchBk(bk.id, patch);
      if (back > 0) {
        await store.put('payment', {
          id: uid(),
          bookingId: bk.id,
          serial: bk.serial || '',
          amount: -back,
          currency: bk.currency || currency(),
          at: new Date().toISOString(),
          byId: state.account.id,
          byName: state.account.name,
          day: todayISO(),
          refund: true,
        });
      }
      await logEvent(
        `وافق على سعر ${money(ask.price, bk.currency)} في تكت ${logWho(bk)} — كان ${money(before, bk.currency)}${
          back > 0 ? ` · يرجع للضيف ${money(back, bk.currency)}` : ''
        }`,
        { kind: 'booking', targetId: bk.id },
      );
      await reload();
      syncNow();
      toast(back > 0 ? `اتوافق على السعر — رجّع ${money(back, bk.currency)} للضيف` : 'اتوافق على السعر');
      renderBooking(bk.id);
    };
  const priceNo = $('#price-no');
  if (priceNo)
    priceNo.onclick = async () => {
      if (!isManager()) return;
      await patchBk(bk.id, { priceAsk: null });
      await logEvent(`رفض طلب تعديل السعر في تكت ${logWho(bk)}`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      toast('اترفض الطلب');
      renderBooking(bk.id);
    };
  const cancelNo = $('#cancel-no');
  if (cancelNo)
    cancelNo.onclick = async () => {
      if (!isManager()) return;
      await patchBk(bk.id, { cancelAsk: null });
      await logEvent(`رفض طلب إلغاء حجز ${logWho(bk)}`, { kind: 'booking', targetId: bk.id });
      await reload();
      syncNow();
      toast('اترفض');
      renderBooking(bk.id);
    };
  const editBtn = $('#edit-btn');
  if (editBtn)
    editBtn.onclick = () => {
      if (!isManager()) return;
      location.hash = `#/edit/${bk.id}`;
    };
  const del = $('#del-btn');
  if (del)
    del.onclick = async () => {
      if (!isManager()) return toast('الإلغاء محتاج موافقة المدير', 'err');
      // A ticket whose date has gone by cannot be cancelled, and asking «متأكد؟»
      // and then doing nothing is how the screen lied: the confirmation showed,
      // he pressed yes, and the ticket stayed live with no line in the log. The
      // refusal comes first, in words, before anything asks him to confirm.
      if (isPastBooking(bk)) return toast(t('التكت ده فات — الإلغاء مقفول'), 'err');
      if (await licenceLock('الإلغاء مقفول')) return;
      // Why and where the money went, on one sheet. The confirm dialog in front
      // of it asked «متأكد؟» about a ticket he had just opened on purpose.
      const ask = await cancelOneSheet(bk);
      if (!ask) return toast(t('الإلغاء ماتمّش — التكت زي ما هو'), 'err');
      // A tap that ends in silence is the worst answer the screen can give: the
      // audit pressed yes twice and could not tell whether anything happened. If
      // anything in here throws, he is told, and the reason is kept in the log
      // rather than dying inside an unhandled promise.
      try {
        await cancelBooking(state.account, ask);
        await reload();
        syncNow();
        location.hash = '#/list';
      } catch (e) {
        console.error('cancel failed', e);
        toast(t('الإلغاء وقف — جرّب تاني'), 'err');
      }
    };
}

// Who booked and did not turn up: one line per missed trip, newest first. No
// count — he asked for the record, not the tally.

function kv(k, v, ltr) {
  return `<div class="kv-row"><span>${esc(k)}</span><b class="${ltr ? 'ltr' : ''}" dir="auto">${esc(v || '—')}</b></div>`;
}

// --- editing a saved ticket ----------------------------------------------
//
// The manager alone changes a ticket that already exists: the trip it sits on
// and the guest it names. The serial, the price, what was paid and every line
// already in the ticket's history stay exactly as they are, and the change
// becomes one more line in that history with his name and the time.
//
// Only the fields he actually touched are written, through store.patch. A whole
// record written back from a screen drawn before somebody else's payment is how
// a ticket lost money before, and this screen has the same problem to avoid.
const EDIT_LABELS = {
  tripDate: 'التاريخ',
  boatName: 'المركب',
  tripName: 'الرحلة',
  firstName: 'الاسم الأول',
  lastName: 'اسم العائلة',
  dob: 'تاريخ الميلاد',
  nationality: 'الجنسية',
  sex: 'الجنس',
  passportNumber: 'رقم الباسبور',
  hotel: 'الفندق',
  room: 'الغرفة',
  snorkelOnly: 'غوص ولا سنوركل',
  price: 'السعر',
};

// The value written the way he reads it on the ticket, so a history line shows
// what it was and what it became instead of two raw codes.
function editText(key, v) {
  if (key === 'tripDate' || key === 'dob') return fmtDate(v) || '—';
  if (key === 'price') return money(Number(v || 0), 'EUR');
  if (key === 'snorkelOnly') return v ? 'سنوركل' : 'غوص';
  if (key === 'sex') return v === 'F' ? 'أنثى' : v === 'M' ? 'ذكر' : '—';
  return String(v == null ? '' : v).trim() || '—';
}

// A booking may name a boat, a trip or a hotel that has since left the list.
// The value it already holds goes back on top, so opening this screen and
// saving it untouched can never rewrite the ticket with somebody else's boat.
function optionsWith(type, current) {
  const names = itemsOf(type).map((l) => l.name).filter(Boolean);
  const cur = String(current || '').trim();
  if (cur && !names.includes(cur)) names.unshift(cur);
  return names.map((n) => [n, n]);
}

const EDIT_LABEL = {
  tripDate: 'التاريخ',
  boatName: 'المركب',
  tripName: 'الرحلة',
  firstName: 'الاسم الأول',
  lastName: 'اسم العائلة',
  dob: 'تاريخ الميلاد',
  nationality: 'الجنسية',
  sex: 'النوع',
  passportNumber: 'الباسبور',
  hotel: 'الفندق',
  room: 'الغرفة',
  snorkelOnly: 'سنوركل',
  price: 'السعر',
};

// Two phones can hold the same ticket. Before a change is written, the record is
// read again: if a field this screen did not touch has moved since it was drawn,
// the person is shown what moved and decides. Nothing is overwritten in silence,
// and the value that was there stays in the log either way.
function askConflict(lines) {
  return new Promise((resolve) => {
    let answered = false;
    const s = sheet(`<h2 class="section">حد تاني عدّل التكت</h2>
      <div class="card form">
        <p class="hint">التكت ده اتغيّر بعد ما فتحته:</p>
        <ul class="conflict-list">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
        <p class="hint">لو حفظت، نسختك هي اللي تاخد الكلمة، والقيمة القديمة تفضل في السجل.</p>
        <button class="primary" id="cf-save" type="button">احفظ نسختي</button>
        <button class="ghost" id="cf-back" type="button">سيبه وأرجع</button>
      </div>`,
      { onClose: () => { if (!answered) resolve(false); } });
    const pick = (v) => { answered = true; s.close(); resolve(v); };
    s.el.querySelector('#cf-save').onclick = () => pick(true);
    s.el.querySelector('#cf-back').onclick = () => pick(false);
  });
}

function renderEditBooking(id) {
  // The screen refuses a seller even if he reaches the address himself.
  if (!isManager()) return goHome();
  const bk = state.bookings.find((x) => x.id === id);
  if (!bk) {
    return page(`<div class="empty">${esc(t('الحجز مش موجود'))}</div>`, { active: 'list', back: '#/list' });
  }
  if (bk.cancelled) {
    return page(`<div class="card"><div class="empty">${esc(t('الحجز ملغي — مش بيتعدل'))}</div></div>`, {
      active: '',
      back: `#/booking/${bk.id}`,
    });
  }
  let mode = bk.snorkelOnly ? 'snorkel' : 'dive';
  const due = Math.max(0, Math.round((Number(bk.price || 0) - Number(bk.amountPaid || 0)) * 100) / 100);
  page(
    `<h2 class="section">${esc(t('تعديل التكت'))} <span class="serial-line" dir="ltr">${esc(bk.serial || '')}</span></h2>
    <form id="edit-form" class="form" novalidate>
      <div class="card">
        <div class="field-grid">
          ${dateField('tripDate', 'التاريخ', bk.tripDate, { required: true })}
          ${selectField('boatName', 'المركب', bk.boatName, optionsWith('boat', bk.boatName))}
          ${selectField('tripName', 'الرحلة', bk.tripName, optionsWith('trip', bk.tripName))}
          <div class="span2"><div class="kv">${kv('وقت الرحلة', timeText(bk.tripTime, bk.slot) || '—')}</div></div>
        </div>
        <p class="hint">${esc(t('المرشدين والمواقع بيتحددوا في ورقة الرسابشن.'))}</p>
        <button type="button" class="link" id="edit-sheets">${esc(t('افتح ورقة الرسابشن'))}</button>
      </div>
      <h2 class="section">${esc(t('بيانات الضيف'))}</h2>
      <div class="card">
        <div class="field-grid">
          ${textField('firstName', 'الاسم الأول', bk.firstName, { required: true })}
          ${textField('lastName', 'اسم العائلة', bk.lastName, { required: true })}
          ${dateField('dob', 'تاريخ الميلاد', bk.dob)}
          <div class="field-block"><span class="lbl-row">${esc(t('الجنسية'))}</span>${countryControl({ name: 'nationality', value: bk.nationality })}</div>
          ${selectField('sex', 'الجنس', bk.sex, [['', '—'], ['M', 'ذكر'], ['F', 'أنثى']])}
          ${textField('passportNumber', 'رقم الباسبور', bk.passportNumber, { ltr: true })}
          ${selectField('hotel', 'الفندق', bk.hotel, optionsWith('hotel', bk.hotel), { span2: true })}
          ${textField('room', 'رقم الغرفة', bk.room)}
          <div class="field-block span2"><span class="lbl-row">${esc(t('غوص ولا سنوركل'))}</span>
            <div class="seg s2" id="edit-mode">
              <button type="button" class="seg-item${mode === 'dive' ? ' on' : ''}" data-mode="dive">${esc(t('غوص'))}</button>
              <button type="button" class="seg-item${mode === 'snorkel' ? ' on' : ''}" data-mode="snorkel">${esc(t('سنوركل'))}</button>
            </div>
          </div>
        </div>
        ${
          bk.noPassport
            ? `<div class="warn">${esc(t('الضيف ده محجوز من غير باسبور — لو كتبت رقم باسبور هنا، التكت هيبقى معاه باسبور.'))}</div>`
            : ''
        }
      </div>
      <h2 class="section">${esc(t('الفلوس'))}</h2>
      <div class="card">
        <div class="field-grid">
          ${textField('price', 'السعر', bk.price, { type: 'number', step: '0.01', min: 0, max: MAX_TICKET_MONEY, required: true })}
          <div class="field-block"><span class="lbl-row">${esc(t('المدفوع'))}</span><div class="kv">${money(bk.amountPaid, bk.currency)}</div></div>
          <div class="field-block"><span class="lbl-row">${esc(t('الباقي'))}</span><div class="kv" id="edit-due">${money(due, bk.currency)}</div></div>
        </div>
        <p class="hint">${esc(t('السعر بيتغير من هنا، والتغيير بيتسجل في سجل الحركة باسمك وبالقيمة القديمة. المدفوع بيتغير من زرار التحصيل في التكت.'))}</p>
      </div>
      <button class="primary" type="submit">${esc(t('احفظ التعديل'))}</button>
      <button class="ghost" type="button" id="edit-back">${esc(t('رجوع'))}</button>
    </form>`,
    { active: '', back: `#/booking/${bk.id}` },
  );

  bindDates($('#edit-form'));
  bindCountryControls($('#edit-form'));
  // The balance is the number a price change moves, so it moves with the field
  // instead of waiting for the save to tell him what he did.
  const priceEl = $('#edit-form [name="price"]');
  const dueEl = $('#edit-due');
  if (priceEl && dueEl)
    priceEl.addEventListener('input', () => {
      const p = Number(String(priceEl.value || '').replace(',', '.'));
      const left = Math.max(0, Math.round(((Number.isFinite(p) ? p : 0) - Number(bk.amountPaid || 0)) * 100) / 100);
      dueEl.textContent = money(left, bk.currency);
    });
  const seg = $('#edit-mode');
  for (const b of seg.querySelectorAll('[data-mode]')) {
    b.onclick = () => {
      mode = b.dataset.mode;
      for (const x of seg.querySelectorAll('[data-mode]')) x.classList.toggle('on', x === b);
    };
  }
  $('#edit-sheets').onclick = () => {
    location.hash = '#/sheets';
  };
  $('#edit-back').onclick = () => {
    location.hash = `#/booking/${bk.id}`;
  };

  const form = $('#edit-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!isManager()) return goHome();
    if (await licenceLock('التعديل مقفول')) return;
    const v = Object.fromEntries(new FormData(form).entries());
    const next = {
      tripDate: String(v.tripDate || '').trim(),
      boatName: String(v.boatName || '').trim(),
      tripName: String(v.tripName || '').trim(),
      firstName: String(v.firstName || '').trim(),
      lastName: String(v.lastName || '').trim(),
      dob: String(v.dob || '').trim(),
      nationality: iso3(v.nationality),
      sex: String(v.sex || '').trim(),
      passportNumber: String(v.passportNumber || '').trim(),
      hotel: String(v.hotel || '').trim(),
      room: String(v.room || '').trim(),
      snorkelOnly: mode === 'snorkel',
      // A price is money: it goes through the same change list as every other
      // field, so the history line says who changed it and what it was.
      price: Math.round(Number(String(v.price || '').replace(',', '.')) * 100) / 100,
    };
    if (!Number.isFinite(next.price) || String(v.price || '').trim() === '') return toast(t('اكتب السعر'), 'err');
    next.price = Math.max(0, Math.min(MAX_TICKET_MONEY, next.price));
    if (!next.tripDate) return toast(t('اختار التاريخ'), 'err');
    if (!next.boatName || !next.tripName) return toast(t('المركب والرحلة مطلوبين'), 'err');
    if (!next.firstName && !next.lastName) return toast(t('الاسم مطلوب'), 'err');
    const changes = {};
    for (const key of Object.keys(next)) {
      if (key === 'price') {
        const before = Math.round(Number(bk.price || 0) * 100) / 100;
        if (before !== next.price) changes.price = next.price;
        continue;
      }
      const before = key === 'snorkelOnly' ? !!bk.snorkelOnly : String(bk[key] == null ? '' : bk[key]).trim();
      if (before !== next[key]) changes[key] = next[key];
    }
    // A ticket booked without a passport that has one now stops being a
    // no-passport ticket; the paper would otherwise still print NO PASSPORT.
    if (bk.noPassport && next.passportNumber) changes.noPassport = false;
    const fresh = await store.get(bk.id).catch(() => null);
    if (fresh) {
      const val = (o, k) => String(o && o[k] == null ? '' : o && o[k]).trim();
      const moved = Object.keys(next)
        .filter((k) => val(fresh, k) !== val(bk, k))
        // What this screen is about to write anyway is not a surprise to him;
        // what changed under him, and what he is about to write over it, is.
        .filter((k) => !(k in changes) || val(fresh, k) !== val(next, k))
        .map((k) => {
          const line = `${EDIT_LABEL[k] || k}: ${val(bk, k) || '—'} ← ${val(fresh, k) || '—'}`;
          return k in changes ? `${line} (انت كاتب ${val(next, k) || '—'})` : line;
        });
      if (moved.length) {
        const goOn = await askConflict(moved);
        if (!goOn) return;
      }
    }
    const keys = Object.keys(changes);
    if (!keys.length) {
      toast(t('مفيش تغيير'));
      return;
    }
    if (next.tripDate && next.tripDate < todayISO() && next.tripDate !== String(bk.tripDate || '')) {
      const past = await askPastDate(next.tripDate);
      if (!past) return;
    }
    const okToSave = await confirmDuplicates({
      date: next.tripDate,
      guests: [
        {
          firstName: next.firstName,
          lastName: next.lastName,
          passportNumber: next.passportNumber,
          noPassport: !!bk.noPassport && !next.passportNumber,
        },
      ],
      ignoreId: bk.id,
    });
    if (!okToSave) return;
    await patchBk(bk.id, changes);
    for (const key of keys) {
      if (key === 'noPassport') {
        await logEvent(`عدّل تكت ${logWho(bk)} — بقى معاه باسبور`, { kind: 'booking', targetId: bk.id });
      } else {
        await logEvent(
          `عدّل تكت ${logWho(bk)} — ${EDIT_LABELS[key]}: ${editText(key, bk[key])} ← ${editText(key, changes[key])}`,
          { kind: 'booking', targetId: bk.id },
        );
      }
    }
    await reload();
    syncNow();
    toast(t('اتحفظ التعديل'), 'ok');
    location.hash = `#/booking/${bk.id}`;
  });
}

// --- boat list (every role) -------------------------------------------

// The list screen's filters outlive a redraw. A sync tick redraws whatever
// screen is open, and a filter kept in a local variable was thrown away by that
// redraw — which is why «كل التواريخ» came back to the same empty day two
// seconds later, and why a picked date, trip or boat reset itself.
const listFilter = { date: '', allDates: false, owed: false, trip: '', boat: '' };

function renderList(arg, query) {
  const all = visibleBookings();
  // A cancellation request needs somewhere to land: the manager's home links
  // here with ?cancels=1 and sees only what is waiting for him.
  const onlyCancels = /cancels=1/.test(String(query || ''));
  // The same door for a price the seller asked for: the manager's home links
  // here with ?price=1 and sees only the tickets waiting on his answer.
  const onlyPrice = /price=1/.test(String(query || ''));
  // The filters are the centre's own boats and trips, not the names that happen
  // to be on today's bookings: a boat with nothing booked still shows.
  const trips = itemsOf('trip').map((i) => i.name);
  const boats = itemsOf('boat').map((i) => i.name);
  const pre = state.listPrefilter;
  state.listPrefilter = null;
  if (pre && pre.date) listFilter.date = pre.date;
  if (pre && pre.trip) listFilter.trip = pre.trip;
  if (pre && pre.boat) listFilter.boat = pre.boat;
  const startDate = listFilter.date || todayISO();

  page(
    `<h2 class="section">البوت لست</h2>
    <div class="filters">
      <span class="date-shell f-date-shell">
        <input type="date" id="f-date" value="${esc(startDate)}" aria-label="التاريخ">
        <span class="date-echo" dir="ltr">${esc(fmtDate(startDate))}</span>
      </span>
      <button class="chip-btn${listFilter.allDates ? ' on' : ''}" id="f-all" type="button">كل التواريخ</button>
      <button class="chip-btn" id="f-owed" type="button">${esc(t('عليه باقي'))}</button>
      <select id="f-trip"><option value="">كل الرحلات</option>${trips
        .map((t) => `<option ${listFilter.trip === t ? 'selected' : ''}>${esc(t)}</option>`)
        .join('')}</select>
      <select id="f-boat"><option value="">كل المراكب</option>${boats
        .map((t) => `<option value="${esc(t)}" ${listFilter.boat === t ? 'selected' : ''}>${esc(boatPair(t))}</option>`)
        .join('')}</select>
    </div>
    <div id="sched-strip"></div>
    <div id="list-body"></div>`,
    { active: 'list', back: '#/home' },
  );

  // The list opens on today. A booking for another day is never lost, because
  // one tap shows every date, and the empty day says so with the same button.
  let allDates = listFilter.allDates;
  // Only the bookings that still owe money: the deposit question, answered by
  // the same two numbers the ticket prints.
  let onlyOwed = listFilter.owed;
  const paintStrip = (day) => {
    const box = $('#sched-strip');
    if (!box) return;
    const pickedTrip = (document.getElementById('f-trip') || {}).value || '';
    const entries = scheduleOn(day).filter((e) => !pickedTrip || e.tripName === pickedTrip);
    if (!entries.length) {
      box.innerHTML = '';
      return;
    }
    // This card is the day's schedule, not a description of the rows below it:
    // it says so, and it follows the trip filter when one is chosen.
    box.innerHTML = `<h2 class="section">${esc(t('رحلات اليوم المجدولة'))} — ${esc(fmtDate(day))}</h2>
      <p class="hint">${esc(t('＋ ضيف بيضيف ضيف على الرحلة دي.'))}</p>
      <div class="trip-card">${entries
        .map(
          (e) => `<div class="trip-row">
            <span class="trip-main">
              <span class="trip-name">${esc(e.tripName)}${e.isPrivate ? ' <span class="badge">برايفت</span>' : ''}</span>
              <span class="trip-boat">${esc(boatPair(e.boatName))} · ${esc(e.time || '')}${e.capacity ? ' · ' + esc(e.capacity) + ' ضيف' : ''}</span>
            </span>
            <span class="trip-meta"><button class="chip-btn" data-sched-add="${esc(e.id)}">＋ ضيف</button></span>
          </div>`,
        )
        .join('')}</div>`;
    $$('[data-sched-add]').forEach((b) => {
      b.onclick = () => {
        const e = state.schedule.find((x) => x.id === b.dataset.schedAdd);
        if (!e) return;
        state.schedulePick = { date: e.date, boatName: e.boatName, tripName: e.tripName, time: e.time };
        location.hash = '#/new';
      };
    });
  };

  const paint = () => {
    const date = allDates ? '' : $('#f-date').value;
    paintStrip(date || todayISO());
    const trip = $('#f-trip').value;
    const boat = $('#f-boat').value;
    const rows = all.filter(
      (b) =>
        (!onlyOwed || (!b.cancelled && Number(b.price || 0) - Number(b.amountPaid || 0) > 0)) &&
        (!onlyCancels || (b.cancelAsk && !b.cancelled)) &&
        (!onlyPrice || (b.priceAsk && !b.cancelled)) &&
        (onlyCancels || onlyPrice || !date || b.tripDate === date) &&
        (!trip || b.tripName === trip) &&
        (!boat || b.boatName === boat),
    );
    $('#list-body').innerHTML = `
      <div class="list-total">${esc(
        trip
          ? `${trip}${boat ? ' · ' + boat : ''}`
          : allDates
            ? t('كل الحجوزات')
            : `${t('كل الرحلات')} · ${fmtDate(date)}`,
      )} — ${countPhrase(rows.filter((r) => !r.cancelled).length, 'booking')}${
        showMoney()
          ? ` · ${esc(t('محصّل'))} ${esc(moneyTotals(rows, 'amountPaid'))} · ${esc(t('إجمالي'))} ${esc(moneyTotals(rows, 'price'))}`
          : ''
      }</div>
      ${
        rows.length
          ? rows.map((b) => bookingRow(b, { withSeller: isManager() })).join('')
          : onlyCancels
            ? // The queue covers every date, so its empty state says nothing about
              // a day: a day with three live bookings still has no requests.
              `<div class="empty">${esc(t('مفيش طلبات إلغاء'))}</div>`
            : onlyPrice
              ? `<div class="empty">مفيش طلبات تعديل سعر</div>`
            : `<div class="empty">${allDates ? 'مفيش حجوزات' : `مفيش حجوزات في ${esc(fmtDate(date))}`}${
                allDates ? '' : '<br><button class="chip-btn" id="f-all-2" type="button">شوف كل التواريخ</button>'
              }</div>`
      }
      ${isSeller()
        ? ''
        : `<div class="btn-row"><button class="ghost" id="print-ds">${icon('print')} ورقة اليوم</button><button class="ghost" id="print-bl">${icon('print')} قائمة المركب</button></div>`}
      <p class="hint center">الطباعة بتطلع كل اللي ظاهر في الفلتر.</p>`;
    bindCancelQueue($('#list-body'));
    const owedBtn = $('#f-owed');
    if (owedBtn) {
      owedBtn.classList.toggle('on', onlyOwed);
      owedBtn.onclick = () => {
        onlyOwed = !onlyOwed;
        listFilter.owed = onlyOwed;
        paint();
      };
    }
    const allBtn = $('#f-all');
    if (allBtn) {
      allBtn.classList.toggle('on', allDates);
      $('#f-date').style.opacity = allDates ? '0.45' : '1';
      allBtn.onclick = () => {
        allDates = !allDates;
        listFilter.allDates = allDates;
        $('#f-date').style.opacity = allDates ? '0.45' : '1';
        paint();
      };
    }
    const all2 = $('#f-all-2');
    if (all2)
      all2.onclick = () => {
        allDates = true;
        listFilter.allDates = true;
        $('#f-date').style.opacity = '0.45';
        paint();
      };
    const pb = $('#print-bl');
    if (pb)
      pb.onclick = async () => {
        // No boat chosen: every boat of the filtered rows gets its own list in
        // the same document. Printing the first one and dropping the rest left
        // guests off the paper with nothing saying so.
        if (!boat) {
          const dated = rows.filter((b) => b.tripDate && !b.cancelled);
          if (!dated.length) return toast(t('مفيش حجوزات في الفلتر'), 'err');
          const pairs = [];
          for (const b of dated) {
            const k = `${b.tripDate}||${b.boatName}||${b.tripName}`;
            if (!pairs.some((x) => x.k === k)) pairs.push({ k, date: b.tripDate, boatName: b.boatName, tripName: b.tripName });
          }
          const sheets = [];
          for (const q of pairs) {
            const setup = await tripSetupFor(q.date, q.boatName, q.tripName);
            sheets.push({ setup, date: q.date, boatName: q.boatName, tripName: q.tripName, rows: boatRows(dated.filter((b) => b.tripDate === q.date && b.boatName === q.boatName && b.tripName === q.tripName)) });
          }
          // The guides, the camera man and the sites are the assistant's to
          // type, and they belong to one boat's sheet: a sheet per boat, and a
          // field left empty stays empty rather than carrying a previous boat's
          // name onto this one's paper.
          boatListSetupSheet(pairs, async () => {
            const fresh = [];
            for (const q of pairs) {
              const setup = await tripSetupFor(q.date, q.boatName, q.tripName);
              fresh.push({ setup, date: q.date, boatName: q.boatName, tripName: q.tripName, rows: boatRows(dated.filter((b) => b.tripDate === q.date && b.boatName === q.boatName && b.tripName === q.tripName)) });
            }
            printBoatLists({ centre: state.centre, sheets: fresh });
            logFormPrint('SW-BL-01', { date: '', boatName: '', tripName: '', count: dated.length });
            toast(`${t('قائمة المركب')}: ${fresh.length}`, 'ok');
          });
          return;
        }
        const first = rows.find((b) => b.tripDate);
        const d = date || (first && first.tripDate) || todayISO();
        const bn = boat || (first && first.boatName) || '—';
        const tn = trip || (first && first.tripName) || '—';
        boatListSetupSheet([{ date: d, boatName: bn, tripName: tn }], async () => {
          const setup = await tripSetupFor(d, bn, tn);
          printBoatList({ centre: state.centre, date: d, boatName: bn, tripName: tn, setup, rows: boatRows(rows.filter((r) => !r.cancelled)) });
          logFormPrint('SW-BL-01', { date: d, boatName: bn, tripName: tn, count: rows.length });
        });
      };
    const pds = $('#print-ds');
    if (pds)
      pds.onclick = () => {
        // A day sheet is one day by definition. With «كل التواريخ» on, it prints
        // the day of the first ticket the filter shows, and says which day that
        // is — printing today's sheet while the screen lists another day's
        // tickets was the other half of this bug.
        const dated = rows.filter((b) => b.tripDate);
        if (!dated.length) return toast(t('مفيش حجوزات في الفلتر'), 'err');
        const d = date || dated[0].tripDate || todayISO();
        const sheetRows = rows.filter((b) => b.tripDate === d);
        printDailyBoatSheet({ centre: state.centre, date: d, groups: groupDayRows(sheetRows), currency: currency() });
        logFormPrint('SW-DS-01', { date: d, boatName: '', tripName: '', count: sheetRows.length });
        if (!date) toast(`${t('ورقة اليوم')}: ${fmtDate(d)}`, 'ok');
      };
  };
  ['#f-date', '#f-trip', '#f-boat'].forEach((sel) => {
    const el = $(sel);
    const keep = () => {
      if (sel === '#f-date') listFilter.date = el.value;
      if (sel === '#f-trip') listFilter.trip = el.value;
      if (sel === '#f-boat') listFilter.boat = el.value;
      paint();
    };
    el.oninput = keep;
    el.onchange = keep;
  });
  paint();
}

// --- day sheet, forms and trip setup (assistant + manager) ------------

// A departure is a boat, a trip and a time. Two trips on one boat at 08:30 and
// 14:00 are two departures, and the sheet ticks the box that matches the time.
function slotOf(b) {
  const t = String((b && b.tripTime) || '').trim();
  const h = Number(t.split(':')[0]);
  if (t && Number.isFinite(h)) return h >= 12 ? 'PM' : 'AM';
  return String((b && b.slot) || 'AM').toUpperCase() === 'PM' ? 'PM' : 'AM';
}

function groupDayRows(rows) {
  const map = new Map();
  for (const b of rows) {
    if (b.cancelled) continue;
    const k = `${b.boatName} || ${b.tripName} || ${String(b.tripTime || '').trim()}`;
    const g = map.get(k) || { key: k, boatName: b.boatName, tripName: b.tripName, time: String(b.tripTime || '').trim(), slot: slotOf(b), rows: [] };
    g.rows.push(b);
    map.set(k, g);
  }
  return [...map.values()].sort((a, b) => (a.time || '').localeCompare(b.time || '') || String(a.boatName).localeCompare(String(b.boatName)));
}

// Money taken above the price: not a balance, and not something to hide. Two
// phones collecting the same balance offline is the way this app can produce it.
const overOf = (rows) =>
  rows.map((r) => ({
    ...r,
    amountPaid: Math.max(0, Math.round((Number(r.amountPaid || 0) - Number(r.price || 0)) * 100) / 100),
  }));

const dueOf = (rows) =>
  rows.map((r) => ({
    ...r,
    // Still owed is never negative: a ticket that took in more than its price
    // owes nothing, and a minus on a cash screen is a number nobody can act on.
    amountPaid: Math.max(0, Math.round((Number(r.price || 0) - Number(r.amountPaid || 0)) * 100) / 100),
  }));

// Heads on the boat, not rows on the screen: a ticket with three guests is
// three people, and it is guests who board, one tap each. A ticket written
// before the party existed has one guest and a pax number, and once that guest
// is aboard the whole party is aboard, so the count stays on the same scale.
function boardedOn(r) {
  const gs = guestList(r);
  const boarded = gs.filter((g) => g.boardedAt).length;
  return boarded === gs.length ? partySize(r) : boarded;
}

// The receptionist's own paper: names, boat, room, hotel, passport. No money
// and no morning pack — that is the manager's screen, and a desk that checks a
// name does not need to know what the guest paid.
// --- the assistant's desk ----------------------------------------------
//
// Reception is where the money changes hands, so this screen is the day
// itself: the date and how many trips are running, what the guests still owe
// and how many tickets carry it, then the papers the desk prints, then the
// trips of the day. Nothing here repeats a tab of the bottom bar: the boat list
// tab opens the list screen, and the button on this page prints it.
// Marking a guest aboard is a fact about a booking, not about a screen. The
// reception screen and the scan screen both write it here: the phone first, the
// server after, so it works with no camera and no network.
async function markAboardNext(bk) {
  const list = guestList(bk);
  const i = list.findIndex((g) => !g.boardedAt);
  if (i < 0) return false;
  const now = new Date().toISOString();
  const patch = {};
  if (i === 0) patch.boardedAt = now;
  if (i > 0) {
    const extras = (bk.guests || []).map((g) => ({ ...g }));
    if (extras[i - 1]) extras[i - 1].boardedAt = now;
    patch.guests = extras;
  }
  await patchBk(bk.id, patch);
  await logEvent(`سجّل صعود ${logWho(bk)}`, { kind: 'booking', targetId: bk.id });
  await reload();
  syncNow();
  return true;
}

function renderReception() {
  if (!(isAssistant() || isManager())) return goHome();
  const date = state.receptionDate || todayISO();
  const isToday = date === todayISO();
  const live = visibleBookings().filter((b) => !b.cancelled && b.tripDate === date);
  const groups = groupDayRows(live);
  const guests = live.reduce((n, b) => n + partySize(b), 0);
  // What is still owed on this day's tickets, and how many tickets that is.
  // A written-off balance is not owed and an overpaid ticket owes nothing, so
  // both stay out of the figure and out of the count.
  const owed = live.filter((b) => !b.writtenOff && dueOfBooking(b) > 0.004);
  const dueLine = moneyTotals(dueOf(owed), 'amountPaid');
  const paidLine = revFigsOf(cashIn(live, 'amountPaid'));
  const allOwed = owedBookings();
  // The centre's own outstanding money, kept apart from the day's: the day's
  // figure above must never be read as what the whole centre still has to collect.
  const centreDue = moneyTotals(dueOf(allOwed), 'amountPaid');
  // The assistant runs the desk, not the till: this screen shows him counts of
  // guests, trips and bookings, never a figure of money. The manager and the
  // seller keep the collection card as it was.
  const moneyCard = showMoney()
    ? `    <h2 class="section"${showMoney() ? '' : ' hidden'}>${esc(t('التحصيل'))}</h2>
    <div class="card"${showMoney() ? '' : ' hidden'}>
      <div class="stat rev money inrow"><b class="rev-figs">${paidLine}</b><span>${esc(t('محصّل النهاردة'))}</span></div>
      <p class="hint">${
        owed.length
          ? (getLang() === 'en'
              ? `<span class="nw">${esc(countPhrase(owed.length, 'booking'))}</span> ${esc(owed.length === 1 ? 'with a balance' : 'with a balance')} · ${esc(t('الباقي على الضيوف'))}&nbsp;${dueLine}`
              : `<span class="nw">${esc(countPhrase(owed.length, 'booking'))}</span> ${esc(owed.length === 1 ? t('عليه') : t('عليهم'))} ${esc(t('باقي'))} · ${esc(t('الباقي على الضيوف'))}&nbsp;${dueLine}`)
          : `${esc(t('مفيش باقي على حد'))} · ${esc(t('محصّل النهاردة'))}&nbsp;${paidLine}`
      }</p>
      ${
        allOwed.length
          ? `${
              allOwed.length !== owed.length
                ? `<p class="hint centre-owed">${esc(t('على السنتر كله'))}: ${centreDue} · ${esc(countPhrase(allOwed.length, 'booking'))}</p>`
                : ''
            }
      <button class="ghost" data-go="#/owed">${icon('chart')} ${esc(t('كل اللي عليهم باقي'))}</button>`
          : ''
      }
`
    : `<h2 class="section">${esc(t('التحصيل'))}</h2>
    <div class="card">
      <p class="hint">${
        owed.length
          ? getLang() === 'en'
            ? `<span class="nw">${esc(countPhrase(owed.length, 'booking'))}</span> with a balance - the guest owes it at the desk.`
            : `<span class="nw">${esc(countPhrase(owed.length, 'booking'))}</span> ${esc(owed.length === 1 ? t('عليه') : t('عليهم'))} ${esc(t('باقي'))} — الضيف بيدفعها على الاستقبال.`
          : esc(t('مفيش باقي على حد'))
      }</p>
      ${
        allOwed.length
          ? `${
              allOwed.length !== owed.length
                ? `<p class="hint centre-owed">${esc(t('على السنتر كله'))}: ${centreDue} · ${esc(countPhrase(allOwed.length, 'booking'))}</p>`
                : ''
            }
      <button class="ghost" data-go="#/owed">${icon('chart')} ${esc(t('كل اللي عليهم باقي'))}</button>`
          : ''
      }
    </div>`;

  const tripRow = (g) => {
    const gGuests = g.rows.reduce((n, b) => n + partySize(b), 0);
    const gDue = moneyTotals(dueOf(g.rows.filter((b) => !b.writtenOff)), 'amountPaid');
    // The time is its own Latin run: in an Arabic line «08:30 AM» otherwise
    // comes out «AM 08:30», which is a different time to a guide.
    const when = g.time ? ` · <span class="nw" dir="ltr">${esc(timeText(g.time, g.slot))}</span>` : '';
    return `<div class="sheet-row">
      <div class="sr-main"><b dir="auto">${esc(g.boatName || '—')}</b><span dir="auto">${esc(g.tripName || '—')}${when}</span></div>
      <div class="sr-nums">
        <span>${esc(countPhrase(gGuests, 'guest'))}</span>
        <span>${esc(t('الباقي'))} <b class="nw">${esc(gDue)}</b></span>
      </div>
    </div>`;
  };
  page(
    `<h2 class="section">${esc(isToday ? t('النهارده') : t(`يوم — ${fmtDate(date)}`))}${
      isToday ? ' — ' + esc(fmtDate(date)) : ''
    }</h2>
    <div class="card">
      <div class="stat-grid">
        <div class="stat">${statCard(groups.length, 'trip')}</div>
        <div class="stat">${statCard(guests, 'guest')}</div>
        <div class="stat">${statCard(live.length, 'booking')}</div>
      </div>
      <label class="hub-date"><span class="lbl-row">التاريخ</span><span class="date-shell"><input type="date" id="r-date" value="${esc(date)}"><span class="date-echo" dir="ltr">${esc(fmtDate(date))}</span></span></label>
    </div>

    ${moneyCard}

    <h2 class="section">ورق اليوم</h2>
    <div class="stack">
      <button class="primary" id="p-ds">${icon('print')} ورقة اليوم — SW-DS-01 (A4)</button>
      <button class="primary" id="p-bl">${icon('print')} البوت لست — SW-BL-01 (A4)</button>
      <button class="primary" id="p-dl">${icon('print')} ${esc(t('الدايف لست — SW-DL-01 (A4)'))}</button>
      <button class="primary" id="p-rs">${icon('print')} ${esc(t('ورقة الرسابشن — SW-RS-01 (A4)'))}</button>
      <button class="primary" id="p-md">${icon('print')} ${esc(t('الإقرار الطبي فاضي — SW-MD-01 (A4)'))}</button>
    </div>
    <p class="hint">${esc(t('الدايف لست للغطس — الجايد بيكتب الأوقات والأعماق بالقلم.'))}</p>

    <h2 class="section">${esc(isToday ? t('رحلات النهارده') : t('رحلات اليوم'))}</h2>
    <div class="card sheet-rows">
      ${groups.length ? groups.map(tripRow).join('') : `<div class="empty">${esc(t('مفيش حجوزات في اليوم ده لسه — اختار يوم تاني من التاريخ فوق.'))}</div>`}
    </div>

    ${
      // Arrival, on the screen he is already standing on. The camera is one way
      // in, not the only one: a guest at the desk is one tap on his name, with
      // no camera and no network.
      live.length
        ? `<h2 class="section">${esc(t('الصعود — دوس على الاسم'))}</h2>
    <div class="card sheet-rows" id="board-list">
      ${live
        .map((b) => {
          const gs = guestList(b);
          const done = gs.filter((g) => g.boardedAt).length;
          const all = done >= gs.length;
          return `<div class="sheet-row" data-board-bid="${esc(b.id)}" role="button" tabindex="0">
            <div class="sr-main"><b dir="auto">${esc(`${b.firstName || ''} ${b.lastName || ''}`.trim() || '—')}</b><span dir="auto">${esc(b.boatName || '')}${b.tripName ? ' · ' + esc(b.tripName) : ''}</span></div>
            <div class="sr-nums"><span>${all ? esc(t('صعد الكل')) : `${esc(t('صعد'))} <b>${esc(arDigits(done))}</b> / ${esc(arDigits(gs.length))}`}</span></div>
          </div>`;
        })
        .join('')}
    </div>`
        : ''
    }`,
    { active: 'reception', back: '#/home' },
  );

  const boardList = $('#board-list');
  if (boardList)
    boardList.addEventListener('click', async (e) => {
      const row = e.target.closest('[data-board-bid]');
      if (!row) return;
      const b = state.bookings.find((x) => x.id === row.dataset.boardBid);
      if (!b) return;
      const ok = await markAboardNext(b);
      if (ok) {
        toast(t('اتسجل الصعود'));
        renderReception();
      }
    });

  const pick = $('#r-date');
  if (pick)
    pick.onchange = () => {
      state.receptionDate = pick.value || todayISO();
      renderReception();
    };
  // With nobody on the water there is no paper worth printing: the buttons say
  // so instead of sending a blank sheet to the printer.

  for (const id of ['#p-ds', '#p-bl', '#p-dl', '#p-rs']) {
    const btn = $(id);
    if (btn && !live.length) {
      btn.disabled = true;
      btn.title = 'مفيش حجوزات في اليوم ده';
    }
  }
  const rsBtn = $('#p-rs');
  if (rsBtn)
    rsBtn.onclick = () => {
      if (!live.length) return toast('مفيش حجوزات في اليوم ده — مفيش ورقة تتطبع', 'err');
      printReceptionSheet({ centre: state.centre, date, groups, currency: currency() });
      logFormPrint('SW-RS-01', { date, boatName: '', tripName: '', count: live.length });
    };
  const dsBtn = $('#p-ds');
  if (dsBtn)
    dsBtn.onclick = () => {
      if (!live.length) return toast('مفيش حجوزات في اليوم ده — مفيش ورقة تتطبع', 'err');
      printDailyBoatSheet({ centre: state.centre, date, groups, currency: currency() });
      logFormPrint('SW-DS-01', { date, boatName: '', tripName: '', count: live.length });
    };
  const blBtn = $('#p-bl');
  if (blBtn)
    blBtn.onclick = async () => {
      if (!live.length) return toast('مفيش حجوزات في اليوم ده — مفيش ورقة تتطبع', 'err');
      const withGuests = groups.filter((g) => g.rows.length);
      const sheets = [];
      for (const g of withGuests) {
        const setup = await tripSetupFor(date, g.boatName, g.tripName);
        // The date goes on every sheet: without it the boat list printed from
        // this screen had a blank Date box while its guides and sites were
        // filled in, which reads as a paper from an unknown day.
        sheets.push({ date, boatName: g.boatName, tripName: g.tripName, setup, rows: boatRows(g.rows) });
      }
      if (!sheets.length) return toast('مفيش حجوزات في اليوم ده — مفيش ورقة تتطبع', 'err');
      printBoatLists({ centre: state.centre, sheets });
      for (const sh of sheets) logFormPrint('SW-BL-01', { date, boatName: sh.boatName, tripName: sh.tripName, count: sh.rows.length });
    };
  const dlBtn = $('#p-dl');
  if (dlBtn)
    dlBtn.onclick = () => {
      if (!live.length) return toast('مفيش حجوزات في اليوم ده — مفيش ورقة تتطبع', 'err');
      diveListSheet({ date, groups });
    };
  // The blank declaration needs no booking: reception prints it for a guest who
  // has not been written into the app yet.
  const mdBtn = $('#p-md');
  if (mdBtn) mdBtn.onclick = () => medicalFormSheet({ date });
}

// --- الدايف لست: the paper the guide carries ----------------------------
//
// The names, the level and the logged dives come off the day's tickets. The
// gas, the blend and the box number do not: a ticket has never carried them,
// and they are the desk's to type here once per guest — what is typed is kept
// for that guest on that trip, so the second print of the same day is the same
// paper without the typing again. Everything left on the sheet belongs to the
// boat: the times, the depths and the diver's own signature, in his own pen.
const diveMemoId = (date, boatName, tripName) => `dl:${date}:${boatName}:${tripName}`;

async function diveMemoFor(date, boatName, tripName) {
  try {
    const r = await store.get(diveMemoId(date, boatName, tripName));
    return (r && r.gas) || {};
  } catch (e) {
    return {};
  }
}

// The guests of one trip, each with the key that remembers what was typed for
// him: the ticket he is on and his place on it. A guest added to the same ticket
// later keeps his own line.
function diveGuestRows(rows) {
  const out = [];
  for (const b of rows || []) {
    guestList(b).forEach((g, i) => out.push({ ...b, ...g, dkey: `${b.id}:${i}` }));
  }
  return out;
}

// What the sheet's «Cert / dives» column says: the level the ticket holds and
// the dives he had logged when he booked, exactly as the guide reads them.
// A snorkeller on the boat is SN — he is on the paper, he is not a diver.
function diveCertOf(r) {
  if (!r) return '';
  if (r.snorkelOnly) return 'SN';
  const level = String(r.certLevel || '').trim();
  const dives = r.loggedDives == null || r.loggedDives === '' ? '' : String(r.loggedDives);
  return [level, dives].filter(Boolean).join(' ');
}

async function diveListSheet({ date, groups }) {
  // A snorkel boat prints the boat list; this paper is for a trip that dives.
  const trips = [];
  for (const g of groups || []) {
    const guests = diveGuestRows(g.rows);
    if (guests.some((r) => !r.snorkelOnly)) trips.push({ ...g, guests });
  }
  if (!trips.length) return toast(t('مفيش غطاسين في اليوم ده — الدايف لست للغطس'), 'err');
  let at = 0;
  const sh = sheet(
    `<div class="sheet-head"><b>${esc(t('الدايف لست'))}</b>
      <button class="round-btn" data-close aria-label="قفل">✕</button></div>
    <p class="hint">${esc(t('الأسماء والشهادات بتتسحب من تكتات اليوم. الجاز والنسبة والبوكس تكتبهم هنا مرة والتطبيق يفتكرهم. الأوقات والأعماق وتوقيع الغواص بتتكتب بالقلم على المركب.'))}</p>
    <div class="btn-row" id="dl-pick"></div>
    <div id="dl-body"></div>
    <button class="primary" id="dl-go">${icon('print')} ${esc(t('اطبع الدايف لست'))}</button>`,
    { full: true },
  );
  const body = sh.el.querySelector('#dl-body');
  const pick = sh.el.querySelector('#dl-pick');
  const field = (name, label, value, ltr) => `<label><span class="lbl-row">${esc(label)}</span>
      <span class="input-wrap"><input name="${name}" value="${esc(value || '')}"${ltr ? ' dir="ltr"' : ' autocomplete="off"'}></span></label>`;
  const paint = async () => {
    const g = trips[at];
    const st = await tripSetupFor(date, g.boatName, g.tripName);
    const memo = await diveMemoFor(date, g.boatName, g.tripName);
    pick.innerHTML =
      trips.length > 1
        ? trips
            .map(
              (x, i) =>
                `<button type="button" class="chip-btn${i === at ? ' on' : ''}" data-at="${i}">${esc(x.boatName || '—')} · ${esc(x.tripName || '')}</button>`,
            )
            .join('')
        : '';
    pick.style.display = trips.length > 1 ? '' : 'none';
    pick.querySelectorAll('[data-at]').forEach((b) => {
      b.onclick = () => {
        at = Number(b.dataset.at) || 0;
        paint();
      };
    });
    body.innerHTML = `<div class="card">
        <div class="field-grid">
          ${field('guide', 'Guide', st.guide1)}
          ${field('site1', 'Site 1', st.site1)}
          ${field('site2', 'Site 2', st.site2)}
          ${field('departure', 'Departure', st.departure, true)}
          ${field('returnTime', 'Return', st.returnTime, true)}
        </div>
      </div>
      <div class="card dl-rows">
        ${
          g.guests
            .map((r) => {
              const m = memo[r.dkey] || {};
              const gas = m.gas != null && m.gas !== '' ? m.gas : r.snorkelOnly ? 'SN' : '';
              return `<div class="dl-row" data-key="${esc(r.dkey)}">
            <div class="dl-who"><b dir="auto">${esc(`${r.firstName || ''} ${r.lastName || ''}`.trim() || '—')}</b>
              <span>${esc(diveCertOf(r))}</span></div>
            <div class="dl-in">
              <input name="gas" value="${esc(gas)}" placeholder="Air / Nx" aria-label="Gas" autocomplete="off">
              <input name="nx" value="${esc(m.nx || '')}" inputmode="numeric" placeholder="Nx %" aria-label="Nx %" autocomplete="off">
              <input name="box" value="${esc(m.box || '')}" inputmode="numeric" placeholder="Box" aria-label="Box" autocomplete="off">
            </div>
          </div>`;
            })
            .join('') || `<p class="hint">${esc(t('مفيش حد على المركب ده.'))}</p>`
        }
      </div>`;
  };
  sh.el.querySelector('#dl-go').onclick = async () => {
    const g = trips[at];
    const val = (n) => String((body.querySelector(`[name="${n}"]`) || {}).value || '').trim();
    const rows = [];
    const memo = {};
    for (const el of body.querySelectorAll('.dl-row')) {
      const guest = g.guests.find((x) => x.dkey === el.dataset.key);
      const v = (n) => String((el.querySelector(`[name="${n}"]`) || {}).value || '').trim();
      const rec = { gas: v('gas'), nx: v('nx'), box: v('box') };
      memo[el.dataset.key] = rec;
      rows.push({ first: guest ? guest.firstName : '', last: guest ? guest.lastName : '', cert: diveCertOf(guest), ...rec });
    }
    const setup = { guide: val('guide'), site1: val('site1'), site2: val('site2'), departure: val('departure'), returnTime: val('returnTime') };
    try {
      await store.put(
        'trip',
        { gas: memo, date, boatName: g.boatName, tripName: g.tripName, updatedAt: new Date().toISOString() },
        diveMemoId(date, g.boatName, g.tripName),
      );
    } catch (e) {}
    // The guide and the two sites are the same facts the boat list asks for, so
    // they are written where that sheet reads them; departure and return are
    // this sheet's own. A whole-record write carries the rest of the setup
    // forward untouched.
    try {
      const prev = await tripSetupFor(date, g.boatName, g.tripName);
      await saveTripSetup(date, g.boatName, g.tripName, { ...prev, guide1: setup.guide, site1: setup.site1, site2: setup.site2, departure: setup.departure, returnTime: setup.returnTime });
    } catch (e) {}
    sh.close();
    printDiveList({ centre: state.centre, date, boatName: g.boatName, tripName: g.tripName, setup, rows });
    logFormPrint('SW-DL-01', { date, boatName: g.boatName, tripName: g.tripName, count: rows.length });
  };
  await paint();
}

// The blank medical declaration: how many copies, and nothing else. The sheet
// leaves the printer empty on purpose — the guest writes his own name and
// answers, the doctor fills his half if a YES sends him there — so the app puts
// no name, no date and no boat on it.
function medicalFormSheet({ date }) {
  const sh = sheet(`<div class="sheet-head"><b>${esc(t('الإقرار الطبي — نسخ فاضية'))}</b>
      <button class="round-btn" data-close aria-label="قفل">✕</button></div>
    <p class="hint">${esc(t('الورقة بتطلع فاضية: الضيف بيكتب اسمه وبيجاوب بنفسه، والدكتور بيكمل الجزء بتاعه لو فيه إجابة أيوه.'))}</p>
    <label><span class="lbl-row">${esc(t('عدد النسخ'))}</span>
      <span class="input-wrap"><input id="md-copies" type="number" inputmode="numeric" min="1" max="40" value="1"></span></label>
    <button class="primary" id="md-go">${icon('print')} ${esc(t('اطبع الإقرار الطبي'))}</button>`);
  sh.el.querySelector('#md-go').onclick = () => {
    const raw = Number(sh.el.querySelector('#md-copies').value);
    const n = Math.max(1, Math.min(40, Math.round(Number.isFinite(raw) && raw > 0 ? raw : 1)));
    sh.close();
    printBlankPaper('SW-MD-01', { centre: state.centre, copies: n });
    logFormPrint('SW-MD-01', { date, boatName: '', tripName: '', count: n });
  };
}

async function renderSheets() {
  if (!isManager()) {
    // The day sheet carries the day's money. The assistant's own paper is the
    // reception sheet, so he is sent there rather than shown a manager's screen.
    location.hash = '#/reception';
    return;
  }
  const startDate = sheetsDate || todayISO();
  page(
    `<h2 class="section" id="sheets-title">ورقة اليوم — ${esc(fmtDate(startDate))}</h2>
    <div class="filters">
      <span class="date-shell f-date-shell">
        <input type="date" id="s-date" value="${startDate}" aria-label="التاريخ">
        <span class="date-echo" id="s-date-echo" dir="ltr">${esc(fmtDate(startDate))}</span>
      </span>
      <select id="s-boat"><option value="">كل المراكب</option></select>
    </div>
    <div id="sheet-body"></div>`,
    { active: 'sheets', back: '#/home' },
  );

  let selTrip = '';

  const paint = async () => {
    const date = $('#s-date').value || todayISO();
    // The screen's own state, so a redraw comes back to the same day and boat.
    sheetsDate = date;
    const title = $('#sheets-title');
    if (title) title.textContent = `ورقة اليوم — ${fmtDate(date)}`;
    // The date the filter shows is the date the sheet is for: a stale echo next
    // to a different sheet is how a guide gets handed the wrong day's list.
    const echo = $('#s-date-echo');
    if (echo) echo.textContent = fmtDate(date);
    const dayRows = state.bookings.filter((b) => b.tripDate === date);
    // Every boat the centre has, from its own settings and in the order they
    // are listed there — a boat with nothing booked that day is still a boat
    // with a list to print. Anything a booking names but settings does not is
    // appended, so a boat can never go missing from the filter.
    const settingBoats = itemsOf('boat').map((i) => i.name).filter(Boolean);
    const usedBoats = [...new Set(state.bookings.map((b) => b.boatName).filter(Boolean))];
    const boats = [...settingBoats, ...usedBoats.filter((n) => !settingBoats.includes(n))];
    const boatSel = $('#s-boat');
    const keepBoat = boatSel.value || sheetsBoat;
    boatSel.innerHTML = `<option value="">كل المراكب</option>${boats.map((b) => `<option>${esc(b)}</option>`).join('')}`;
    boatSel.value = boats.includes(keepBoat) ? keepBoat : '';
    sheetsBoat = boatSel.value;

    const boatFilter = boatSel.value;
    const rows = dayRows.filter((b) => !boatFilter || b.boatName === boatFilter);
    // One row per departure. A ticket written without a time belongs to the
    // trip's scheduled departure, not to a second trip of its own, so an untimed
    // group is folded into the timed one instead of doubling the row.
    const groups = [];
    for (const g of groupDayRows(rows)) {
      const twin = groups.find((x) => x.boatName === g.boatName && x.tripName === g.tripName && (!x.time || !g.time));
      if (twin) {
        twin.rows.push(...g.rows);
        if (!twin.time) twin.time = g.time;
        continue;
      }
      groups.push({ ...g });
    }
    // A trip on the day's schedule is a trip of the day even before the first
    // ticket is sold: the boat master fills the guides and the photographer in
    // the morning, and the blank boat list is printed before the guests arrive.
    for (const e of scheduleOn(date)) {
      if (boatFilter && e.boatName !== boatFilter) continue;
      const time = String(e.time || '').trim();
      const twin = groups.find((x) => x.boatName === e.boatName && x.tripName === e.tripName);
      if (twin) {
        if (!twin.time) twin.time = time;
        continue;
      }
      groups.push({
        key: `${e.boatName} || ${e.tripName} || ${time}`,
        boatName: e.boatName,
        tripName: e.tripName,
        time,
        slot: String(e.slot || '').toUpperCase(),
        rows: [],
        scheduled: true,
      });
    }
    groups.sort((a, b) => (a.time || '').localeCompare(b.time || '') || String(a.boatName).localeCompare(String(b.boatName)));
    // A chosen boat always has its papers, even with nobody on it yet: the
    // boat master still needs the blank list, and the trip setup for that
    // boat and day is still his to fill in.
    if (boatFilter && !groups.length) {
      const sched = scheduleOn(date).find((e) => e.boatName === boatFilter) || {};
      const time = String(sched.time || '').trim();
      groups.push({
        key: `${boatFilter} || ${sched.tripName || ''} || ${time}`,
        boatName: boatFilter,
        tripName: sched.tripName || '',
        time,
        slot: String(sched.slot || '').toUpperCase(),
        rows: [],
      });
    }
    if (!groups.some((g) => g.key === selTrip)) selTrip = groups[0] ? groups[0].key : '';
    const sel = groups.find((g) => g.key === selTrip) || null;
    const setup = sel ? await tripSetupFor(date, sel.boatName, sel.tripName) : {};

    // Paid and rest are per currency: two bookings in two currencies are never
    // added into one number under one symbol.
    const paid = moneyTotals(rows, 'amountPaid');
    const due = moneyTotals(dueOf(rows), 'amountPaid');

    const keepScroll = window.scrollY;
    $('#sheet-body').innerHTML = `
      <div class="stat-grid">
        <div class="stat">${statCard(rows.filter((r) => !r.cancelled).length, 'booking')}</div>
        <div class="stat">${statCard(groups.filter((g) => g.rows.some((r) => !r.cancelled)).length, 'trip')}</div>
        <div class="stat rev money inrow"><b class="rev-figs">${revFigsOf(cashIn(rows, 'amountPaid'))}</b><span>${esc(t('التحصيل'))}</span></div>
      </div>
      ${moneySummary(rows)}
      <div class="card sheet-rows">
        ${
          groups
            .map(
              (g) => `<div class="sheet-row" data-setup="${esc(g.key)}" role="button" tabindex="0">
            <div class="sr-main"><b dir="auto">${esc(g.boatName || '—')}</b><span dir="auto">${esc(g.tripName || '—')}</span></div>
            <div class="sr-nums">
              ${
                g.rows.length
                  ? `<span>${esc(countPhrase(g.rows.reduce((n, r) => n + partySize(r), 0), 'guest'))}</span>
              <span>صعدوا <b>${g.rows.reduce((n, r) => n + boardedOn(r), 0)}</b></span>
              <span>${esc(t('الباقي'))} <b>${esc(moneyTotals(dueOf(g.rows), 'amountPaid'))}</b></span>
              ${
                moneyTotals(overOf(g.rows), 'amountPaid') === money(0, currency())
                  ? ''
                  : `<span class="over">${esc(t('زيادة'))} <b>${esc(moneyTotals(overOf(g.rows), 'amountPaid'))}</b></span>`
              }`
                  : `<span class="sr-none">مفيش حجوزات — الرحلة مجدولة، والإعداد والورقة شغالين</span>`
              }
            </div>
          </div>`,
            )
            .join('') ||
          `<div class="empty">${
            boatFilter ? 'مفيش حجوزات على المركب ده في اليوم ده لسه' : 'مفيش حجوزات في اليوم ده لسه'
          }</div>`
        }
      </div>
      <h2 class="section">إعداد الرحلة</h2>
      <p class="hint">اضغط على سطر الرحلة فوق تختارها هنا — أو اختارها من القايمة.</p>
      ${groups.length
        ? `<div class="card form" id="trip-setup-card">
        <label>الرحلة
          <select id="s-trip">${groups
            .map((g) => {
              // The row above already says which boat, so the option is the
              // trip name alone: the boat prefix only comes back when two boats
              // share a trip name on the same day, and then it sits in brackets.
              const twin = groups.filter((x) => (x.tripName || '') === (g.tripName || '')).length > 1;
              // He picks a trip, not a clock. The boat comes back only when two
              // boats run a trip of the same name that day, and a plain counter
              // separates two departures of the same trip on the same boat, so
              // no two options ever read the same.
              let label = twin ? `${g.tripName || '—'} (${g.boatName || '—'})` : g.tripName || '—';
              const same = groups.filter((x) => (twin ? `${x.tripName || '—'} (${x.boatName || '—'})` : x.tripName || '—') === label);
              if (same.length > 1) label += ` (${arDigits(same.indexOf(g) + 1)})`;
              return `<option value="${esc(g.key)}" ${g.key === selTrip ? 'selected' : ''}>${esc(label)}</option>`;
            })
            .join('')}</select>
        </label>
        <div class="field-grid">
          ${textField('t-g1', 'مرشد 1', setup.guide1 || '')}
          ${textField('t-g2', 'مرشد 2', setup.guide2 || '')}
          ${textField('t-g3', 'مرشد 3', setup.guide3 || '')}
          ${textField('t-cam', 'المصوّر', setup.cameraMan || '')}
          ${textField('t-s1', 'موقع 1', setup.site1 || '')}
          ${textField('t-s2', 'موقع 2', setup.site2 || '')}
          ${textField('t-s3', 'موقع 3', setup.site3 || '')}
        </div>
        <button class="primary" id="t-save">احفظ إعداد الرحلة واطبع البوت لست</button>
        ${
          Object.values(setup).some((v) => String(v || '').trim())
            ? `<div class="btn-row" style="margin-top:8px"><button class="link" id="t-reprint">اطبع البوت لست تاني — الإعداد محفوظ</button></div>`
            : ''
        }
        <div class="hint">البيانات دي بتتطبع في هيدر SW-BL-01، وبتتحفظ للتاريخ والمركب والرحلة دول. أول ما تحفظ، البوت لست بيطلع على طول. زرار الطباعة التاني بيظهر بعد ما الإعداد يتحفظ بس — عشان محدش يطبع بإعداد لسه ما اتحفظش.</div>
      </div>`
        : `<div class="card"><div class="empty">مفيش حجوزات في اليوم ده لسه.<br>
            اختار مركب فوق عشان تطبع قائمته وتسجّل بيانات الرحلة — الورقة بتطلع فاضية عادي.</div></div>`}
      <h2 class="section">حزمة الصبح</h2>
      <div class="stack">
        <button class="primary" id="p-pack"> اطبع كل ورق الصبح — ورقة اليوم + بوت لست وإشعار لكل مركب</button>
        <p class="hint pack-status" id="pack-status" aria-live="polite"></p>
      </div>
      <p class="hint">كله بيطلع في مرة واحدة، مستند واحد: ورقة اليوم، وبعدها قائمة كل مركب عليه ضيوف، وبعدها إشعار CDWS لكل مركب من دول — مش للمركب المختار بس.</p>
      <h2 class="section">الطباعة</h2>
      <div class="stack">
        <button class="ghost" id="p-ds"> SW-DS-01 — ورقة اليوم لوحدها</button>
      </div>
      <p class="hint center">ورقة اليوم بتطلع A4 طولي، وبتتملى لآخر الصفحة: لو المراكب أكتر من اللي الورقة تشيله، الباقي بيكمل على ورقة تانية بنفس رؤوس الأعمدة.<br>
        قائمة المركب بتطلع A4 عرضي، 20 سطر في الصفحة — وبتطلع من «إعداد الرحلة» فوق.</p>
      <div class="btn-row"><button class="ghost" data-go="#/notify">${icon('doc')} إشعار CDWS للنص</button></div>`;

    // The cards were just rebuilt; the page must not jump under his thumb while
    // he is filling the guides in.
    requestAnimationFrame(() => {
      window.scrollTo(0, keepScroll);
      requestAnimationFrame(() => window.scrollTo(0, keepScroll));
    });
    const tripSel = $('#s-trip');
    if (tripSel)
      tripSel.onchange = (e) => {
        selTrip = e.target.value;
        paint();
      };
    const saveBtn = $('#t-save');
    if (saveBtn)
      saveBtn.onclick = async () => {
      if (!sel) return;
      await saveTripSetup(date, sel.boatName, sel.tripName, {
        guide1: $('[name="t-g1"]').value.trim(),
        guide2: $('[name="t-g2"]').value.trim(),
        guide3: $('[name="t-g3"]').value.trim(),
        cameraMan: $('[name="t-cam"]').value.trim(),
        site1: $('[name="t-s1"]').value.trim(),
        site2: $('[name="t-s2"]').value.trim(),
        site3: $('[name="t-s3"]').value.trim(),
      });
      // Saving the setup is the first half of the flow: the numbers are what the
      // boat list carries, so the list prints straight after the save, with the
      // setup that was just written and not the one the screen was drawn from.
      const saved = await tripSetupFor(date, sel.boatName, sel.tripName);
      // The save is confirmed on its own line before the paper starts: a hurry
      // press must never look like it printed something it did not save.
      toast('إعداد الرحلة اتحفظ ✓ — بيطبع البوت لست');
      printBoatList({ centre: state.centre, date, boatName: sel.boatName, tripName: sel.tripName, setup: saved, rows: boatRows(sel.rows.filter((r) => !r.cancelled)) });
      logFormPrint('SW-BL-01', { date, boatName: sel.boatName, tripName: sel.tripName, count: sel.rows.length });
    };
    // A day with nobody on it has no sheet to print. Pressing the button used to
    // do nothing at all, which left whatever was last in the print area as the
    // thing the browser printed: a guide could walk off with yesterday's list.
    const liveRows = rows.filter((r) => !r.cancelled);
    // A scheduled trip has papers even with nobody on it: the blank boat list is
    // what the boat master carries before the first guest arrives.
    const nothingToPrint = liveRows.length === 0 && groups.length === 0;
    for (const id of ['#p-ds']) {
      const btn = $(id);
      if (!btn) continue;
      btn.disabled = nothingToPrint;
      if (nothingToPrint) btn.title = 'مفيش حجوزات في اليوم ده';
    }
    const noGuests = () => {
      clearPrintArea();
      toast('مفيش حجوزات في اليوم ده — مفيش ورقة تتطبع', 'err');
    };
    $('#p-ds').onclick = () => {
      if (nothingToPrint) return noGuests();
      // Whatever the filter is showing is what prints: one boat chosen means
      // that boat's sheet, even when it has no guests on it.
      printDailyBoatSheet({ centre: state.centre, date, groups, currency: currency() });
      logFormPrint('SW-DS-01', { date, boatName: boatFilter, tripName: '', count: liveRows.length });
    };
    // One button, one print job for the whole morning: the day sheet, a boat
    // list for every boat with guests, and a CDWS notice for every one of those
    // boats. Built as a single document and printed once — four dialogs 1.6
    // seconds apart let one sheet land on another, and the notice for the second
    // boat was never printed at all.
    // What came out of the printer, in words, on the screen: the button used to
    // just toggle and a staffer pressed it again into a second copy of the pack.
    const setPackStatus = (txt) => {
      const el = $('#pack-status');
      if (el) el.textContent = txt;
    };
    const packBtn = $('#p-pack');
    if (packBtn)
      packBtn.onclick = async () => {
        if (nothingToPrint) return noGuests();
        const withGuests = groups.filter((g) => g.rows.filter((r) => !r.cancelled).length);
        packBtn.disabled = true;
        setPackStatus('بيطبع…');
        try {
          const boats = [];
          const notices = [];
          for (const g of withGuests) {
            const st = await tripSetupFor(date, g.boatName, g.tripName);
            const rows = boatRows(g.rows.filter((r) => !r.cancelled));
            boats.push({ boatName: g.boatName, tripName: g.tripName, setup: st, rows });
            notices.push({ boatName: g.boatName, tripName: g.tripName, setup: st, rows });
          }
          printMorningPack({
            centre: state.centre,
            date,
            groups,
            currency: currency(),
            boats,
            notices,
            onFinished: () => {
              packBtn.disabled = false;
              setPackStatus(`اتطبع: ورقة اليوم + ${packCount(notices.length, 'notice')} + ${packCount(boats.length, 'list')}`);
            },
          });
          logFormPrint('SW-DS-01', { date, boatName: '', tripName: '', count: liveRows.length });
          for (const b of boats) logFormPrint('SW-BL-01', { date, boatName: b.boatName, tripName: b.tripName, count: b.rows.length });
        } catch (e) {
          packBtn.disabled = false;
          setPackStatus('الطبع وقف — مفيش ورقة اتطبع. جرّب تاني.');
          throw e;
        }
      };
    // A re-print of a saved setup, and only a saved one: the link exists only
    // when this trip already has numbers on it, so it can never print a sheet
    // built from a form he has not saved.
    const reprint = $('#t-reprint');
    if (reprint)
      reprint.onclick = () => {
        if (!sel) return (clearPrintArea(), toast('مفيش رحلة مختارة', 'err'));
        printBoatList({ centre: state.centre, date, boatName: sel.boatName, tripName: sel.tripName, setup, rows: boatRows(sel.rows.filter((r) => !r.cancelled)) });
        logFormPrint('SW-BL-01', { date, boatName: sel.boatName, tripName: sel.tripName, count: sel.rows.length });
      };
    // A trip card is the way into its own setup: the button under the trip opens
    // إعداد الرحلة for that trip, and the boat list prints when he saves it.
    document.querySelectorAll('[data-setup]').forEach((btn) => {
      // A finger that is scrolling starts on the row and ends on it. Only a
      // press that did not travel is a tap; anything else keeps the scroll
      // exactly where his thumb put it.
      let from = null;
      let moved = false;
      btn.addEventListener('pointerdown', (e) => { from = { x: e.clientX, y: e.clientY }; moved = false; }, { passive: true });
      btn.addEventListener('pointermove', (e) => {
        if (!from) return;
        if (Math.abs(e.clientX - from.x) > 10 || Math.abs(e.clientY - from.y) > 10) moved = true;
      }, { passive: true });
      btn.onclick = async () => {
        if (moved) { moved = false; return; }
        selTrip = btn.dataset.setup;
        await paint();
        // The card is rebuilt a frame later than the call returns; wait for it
        // before putting him in front of it.
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const card = $('#trip-setup-card');
        if (card) {
          card.scrollIntoView({ block: 'start', behavior: 'smooth' });
          card.classList.add('setup-open');
          setTimeout(() => card.classList.remove('setup-open'), 1600);
        }
        const first = $('[name="t-g1"]');
        if (first) first.focus({ preventScroll: true });
      };
    });
  };

  $('#s-date').onchange = () => {
    sheetsDate = $('#s-date').value || todayISO();
    paint();
  };
  $('#s-boat').onchange = () => {
    sheetsBoat = $('#s-boat').value;
    paint();
  };
  await paint();
}

// --- the end of the seller's day --------------------------------------
// What he did today, with the detail in it: the tickets themselves line by
// line, what was cancelled, what went back, and the numbers the office asks him
// for at the door. The screen and the A4 print are drawn from the same figures,
// so what he checks on the phone is what he hands over on paper.
let closeDate = '';
// Whose day the manager is closing: 'all' or a seller's id. A seller always
// sees his own and never this picker.
let closeSeller = 'all';

// The date as he reads it, with its weekday: «الأربعاء 16 ديسمبر 2026». The
// paper is Arabic whatever the app language is set to, so this does not follow
// the interface language the way the top bar does.
// The same day, in English, for a paper that leaves the building in English.
function englishDateLong(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const wd = new Date(y, m - 1, d).getDay();
  const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MO = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${WD[wd]} ${d} ${MO[m - 1]} ${y}`;
}

function arabicDateLong(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const wd = new Date(y, m - 1, d).getDay();
  return `${AR_WEEKDAY[wd]} ${arDigits(d)} ${AR_MONTH[m - 1]} ${arDigits(y)}`;
}

// A date dropped into a sentence follows the language of that sentence: an
// English screen showing «الأربعاء 23 ديسمبر 2026» reads as a bug, not a date.
function dateLong(iso) {
  return getLang() === 'en' ? englishDateLong(iso) : arabicDateLong(iso);
}

// Everything the day close shows and prints, worked out once.
function closeData(date, sellerId) {
  const rows = visibleBookings().filter((b) => b.tripDate === date && (!sellerId || b.sellerId === sellerId));
  const live = rows.filter((b) => !b.cancelled);
  const dead = rows.filter((b) => b.cancelled);
  const payments = state.payments || [];
  // How the money was taken: the method written with the last collection on the
  // ticket, or the one recorded when the ticket was written. Nothing is guessed
  // — a ticket with neither prints a dash.
  const methodOf = (b) => {
    const mine = payments.filter((p) => p.bookingId === b.id && !p.refund && p.method);
    return mine.length ? mine[mine.length - 1].method : b.payMethod || '';
  };
  const liveRows = live.map((b) => ({
    serial: b.serial || '',
    guest: partyLabel(b),
    trip: b.tripName || '',
    boat: boatPair(b.boatName) || b.boatName || '',
    place: [b.hotel, b.room].filter(Boolean).join(' / '),
    pax: partySize(b),
    total: Number(b.price || 0),
    paid: Number(b.amountPaid || 0),
    // Still owed is never negative on the paper either: a ticket that took in
    // more than its price owes nothing, and the surplus has its own box. A
    // balance the manager wrote off is not owed at all: it carries no figure and
    // is named on its own line, so the paper and the screen say the same thing.
    due: b.writtenOff ? 0 : Math.max(0, Math.round((Number(b.price || 0) - Number(b.amountPaid || 0)) * 100) / 100),
    wo: !!b.writtenOff,
    cur: b.currency || currency(),
    method: methodOf(b),
  }));
  const cxlRows = dead.map((b) => {
    const c = b.cancelled || {};
    return {
      serial: b.serial || '',
      guest: partyLabel(b),
      amount: Number(c.moneyAmount || 0),
      cur: c.moneyCurrency || b.currency || currency(),
      by: c.byName || '',
      reason: `${c.reasonLabel || c.reason || moneyWord(c.money) || ''}${c.movedTo ? ' · → ' + c.movedTo : ''}`.trim(),
    };
  });
  // Money that went back is a row in the ledger, whatever wrote it: a
  // cancellation refund, a price approval, or anything added later. Reading it
  // from the cancellations alone left the price refund off this table and off
  // the total, while the drawer and the net figure — which do read the ledger —
  // counted it, so the same sheet said two different things about one day.
  const dayOf = (iso) => String(iso || '').slice(0, 10);
  const backRows = payments
    .filter((p) => p.refund && (p.day === date || dayOf(p.at) === date))
    .map((p) => {
      const b = state.bookings.find((x) => x.id === p.bookingId) || null;
      const c = (b && b.cancelled) || {};
      // The reason names what actually wrote the row: a cancellation says why
      // the guest left, a price approval says the manager approved a new price.
      const reason = c.money === 'refunded' && Number(c.moneyAmount || 0) === Math.abs(Number(p.amount || 0))
        ? `${c.reasonLabel || c.reason || ''}`.trim()
        : t('وافق على السعر');
      return {
        serial: (b && b.serial) || p.serial || '',
        guest: b ? partyLabel(b) : '',
        amount: Math.abs(Number(p.amount || 0)),
        cur: p.currency || (b && b.currency) || currency(),
        method: p.method || '',
        reason,
      };
    });
  const sums = {
    bookings: live.length,
    guests: live.reduce((n, b) => n + partySize(b), 0),
    cancelled: dead.length,
    // A guest who did not come is part of reconciling the day: the desk reads
    // this sheet to close the drawer, and a no-show was invisible on it.
    noShows: live.filter((b) => b.noShow).length,
    // The Paid column of this table, summed: the same rows the table lists.
    // It used to read the day's gross collected, which also counts money on a
    // ticket that was cancelled and refunded, so a table of one ticket paid
    // 1000 carried a total of 1600 under it. The day's gross has its own line
    // on the sheet and its own counter, so nothing is lost by this.
    paid: totalsByCurrency(live, 'amountPaid').map((r) => ({ cur: r.cur, total: r.total })),
    back: refundTotals(rows, date, sellerId || null),
    due: totalsByCurrency(dueOf(live.filter((b) => !b.writtenOff)), 'amountPaid').map((r) => ({ cur: r.cur, total: r.total })),
    wo: (() => {
      const m = new Map();
      for (const b of live) {
        if (!b.writtenOff) continue;
        const cur = (b.writtenOff && b.writtenOff.currency) || b.currency || currency();
        m.set(cur, Math.round(((m.get(cur) || 0) + Number((b.writtenOff && b.writtenOff.amount) || 0)) * 100) / 100);
      }
      return [...m.entries()].map(([cur, total]) => ({ cur, total })).sort(byCur);
    })(),
    total: totalsByCurrency(live, 'price').map((r) => ({ cur: r.cur, total: r.total })),
  };
  return { rows, live, dead, liveRows, cxlRows, backRows, sums };
}

// A figure per currency on its own line: two currencies are never added
// together and one figure is never broken across a line.
function closeFigHtml(list) {
  if (!list.length) return `<span class="cf-fig">${esc(money(0, currency()))}</span>`;
  return list.map((r) => `<span class="cf-fig">${esc(money(r.total, r.cur))}</span>`).join('');
}

function closeTableHtml(d) {
  const body = d.liveRows
    .map(
      (r) => `<tr>
        <td class="ct-ser" dir="ltr">${esc(r.serial || '—')}</td>
        <td class="ct-guest">${esc(r.guest || '—')}</td>
        <td>${esc(r.trip || '—')}</td>
        <td>${esc(r.boat || '—')}</td>
        <td>${esc(r.place || '—')}</td>
        <td class="ct-num" dir="ltr">${esc(r.pax)}</td>
        <td class="ct-money" dir="ltr">${esc(money(r.total, r.cur))}</td>
        <td class="ct-money" dir="ltr">${esc(money(r.paid, r.cur))}</td>
        <td class="ct-money" dir="ltr">${esc(money(r.due, r.cur))}</td>
        <td class="ct-method">${esc(payMethodLabel(r.method) || t('مش مسجّل'))}</td>
      </tr>`,
    )
    .join('');
  return `<div class="close-scroll"><table class="close-table">
    <thead><tr>
      <th>السيريال</th><th>اسم الضيف</th><th>الرحلة</th><th>المركب</th><th>الفندق / الأوضة</th>
      <th class="ct-num">أفراد</th><th class="ct-money">الإجمالي</th><th class="ct-money">المدفوع</th><th class="ct-money">الباقي</th><th class="ct-method">الدفع</th>
    </tr></thead>
    <tbody>${body || '<tr><td colspan="10" class="ct-empty">مفيش تكتات على اسمك في اليوم ده</td></tr>'}</tbody>
    <tfoot><tr>
      <td colspan="5">${esc(t('الإجمالي'))} — ${esc(countPhrase(d.liveRows.length, 'ticket'))}</td>
      <td class="ct-num" dir="ltr">${esc(d.liveRows.reduce((n, r) => n + Number(r.pax || 1), 0))}</td>
      <td class="ct-money"></td>
      <td class="ct-money"></td>
      <td class="ct-money"></td>
      <td></td>
    </tr></tfoot>
  </table></div>`;
}

function closeMiniHtml(title, head, rows, empty) {
  return `<div class="card close-mini">
    <h3 class="close-mini-head">${esc(title)}</h3>
    <div class="close-scroll"><table class="close-table close-mini-table">
      <thead><tr>${head.map(([label, cls]) => `<th class="${cls || ''}">${esc(label)}</th>`).join('')}</tr></thead>
      <tbody>${rows || `<tr><td colspan="${head.length}" class="ct-empty">${esc(empty)}</td></tr>`}</tbody>
    </table></div>
  </div>`;
}

// One cheap number that changes whenever the money on today's tickets changes:
// how many tickets were written today, what they add up to, and how many payment
// rows and tickets the phone is holding.
function moneyFp() {
  const day = todayISO();
  let count = 0;
  let sum = 0;
  for (const b of state.bookings || []) {
    if (dayOf(b.createdAt) !== day) continue;
    count += 1;
    sum += Math.round(Number(b.amountPaid || 0) * 100);
  }
  return `${count}/${sum}/${(state.payments || []).length}/${(state.bookings || []).length}`;
}

function renderClose() {
  // While a cancellation's two records are being written the figures are half a
  // story: the refund is on the ticket and not yet in the ledger, or the other
  // way round. Nothing here prints a number it cannot stand behind — it prints
  // «…», and comes back by itself when the write is done.
  // The write is one window; a sync landing right after it is another, and the
  // rows can be half a set for a second while it settles. So the screen also
  // asks the state to hold still: if what it is about to draw differs from what
  // it drew (or saw) a moment ago, it waits and asks again. Figures appear only
  // when two looks agree, which is the closest a screen can come to a promise.
  const fp = moneyFp();
  let settling = !!state.moneyPending;
  if (!settling && state.moneyFp !== fp) {
    settling = true;
    state.moneyFp = fp;
    clearTimeout(renderClose._t);
    renderClose._t = setTimeout(() => {
      if ((location.hash || '').startsWith('#/close')) renderClose();
    }, 800);
  }
  state.moneySettling = settling;
  if (!(isSeller() || isManager())) return goHome();
  const date = closeDate || todayISO();
  const me = state.account;
  // A seller closes his own day and only his own. The manager closes whoever he
  // picks, or everybody — summing every seller's tickets under the manager's own
  // name is how an argument starts over the cash box.
  const sellers = sellerChoices();
  const picked = isSeller() ? me.id : closeSeller;
  const sellerId = picked === 'all' ? null : picked;
  const pickedName = picked === 'all' ? 'كل البائعين' : (sellers.find((a) => a.id === picked) || {}).name || me.name;
  const d = closeData(date, sellerId);
  const f = d.sums;
  page(
    `<h2 class="section">تقفيل اليوم</h2>
    <div class="filters">
      <input type="date" id="cl-date" value="${esc(date)}">
      ${
        isManager()
          ? `<select id="cl-seller">
        <option value="all" ${picked === 'all' ? 'selected' : ''}>كل البائعين</option>
        ${sellers.map((a) => `<option value="${esc(a.id)}" ${picked === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
      </select>`
          : ''
      }
    </div>
    <div class="card">
      <div class="kv">
        ${kv('البائع', pickedName)}
        ${kv('التاريخ', arabicDateLong(date))}
        ${kv('وقت الطباعة', fmtTime(new Date().toISOString()))}
      </div>
    </div>
    <div class="close-band">
      <div class="cf">${statCard(f.bookings, 'booking')}</div>
      <div class="cf">${statCard(f.guests, 'guest')}</div>
      <div class="cf">${statCard(f.cancelled, 'cancel')}</div>
      ${f.noShows ? `<div class="cf">${statCard(f.noShows, 'noshow')}</div>` : ''}
      <div class="cf cf-money"><b>${settling ? '<span class="cf-fig">…</span>' : closeFigHtml(f.paid)}</b><span>${esc(t('مدفوع على تكتات اليوم'))}</span></div>
      <div class="cf cf-money"><b>${settling ? '<span class="cf-fig">…</span>' : closeFigHtml(f.back)}</b><span>استرجاع</span></div>
      <div class="cf cf-money"><b>${settling ? '<span class="cf-fig">…</span>' : closeFigHtml(f.due)}</b><span>${esc(t('الباقي'))}</span></div>
    </div>
    <p class="hint">${esc(t('التكتات والضيوف على تاريخ الرحلة. الفلوس (محصّل، استرجاع) على تاريخ الاستلام — فلوس الدرج في اليوم ده.'))}</p>
    ${(() => {
      // تقفيل اليوم counts today's TRIPS. Money that came in today on an older
      // ticket never touched it, so a seller could hand over cash the screen
      // never mentioned. This card is the drawer: what came in today on any
      // ticket, with the part that belongs to other days named out loud.
      // Any date, not only today: a day closed late still needs its own drawer.
      // A refund writes two records — the ticket's cancelled block and the
      // negative payment row — and the figures only mean something once both are
      // in. Until then the drawer is not a number: it waits, says so, and draws
      // itself the moment the state settles. A figure he reads and hands over is
      // worth more than a figure that is fast.
      if (settling) {
        return `<div class="card cash-card"><div class="list-total">${esc(t('الصافي النهاردة على أي تكت'))}</div><div class="cash-figs"><span class="nw">…</span></div><p class="hint">${esc('بيتحدّث بعد ما الكتابة تخلص.')}</p></div>`;
      }
      const cash = cashOn(date, sellerId);
      if (!cash.length) return '';
      const figs = (list) => list.map((r) => `<span class="nw">${esc(money(r.total, r.cur))}</span>`).join(' · ');
      const older = cash.filter((r) => Number(r.old) > 0).map((r) => ({ cur: r.cur, total: r.old }));
      return `<div class="card cash-card">
      <div class="list-total">الصافي النهاردة على أي تكت</div>
      <div class="cash-figs">${figs(cash)}</div>
      ${
        older.length
          ? `<p class="hint">${
              getLang() === 'en'
                ? `of it ${figs(older)} is on tickets from other days.`
                : `منها ${figs(older)} على تكتات من أيام تانية.`
            }</p>`
          : ''
      }
    </div>`;
    })()}
    ${(() => {
      // A day gets closed and then moves: a walk-in at six, a collection on an
      // older ticket, a cancellation. The paper he signed at five no longer
      // matches the drawer, and this screen said nothing about it — the only
      // sign was the «اتقفل قبل كده» dialog at the moment he saved again, which
      // is too late if he already handed the sheet over.
      if (!sellerId) return '';
      const mine = (state.daycloses || []).filter((r) => r.date === date && r.sellerId === sellerId);
      if (!mine.length) return '';
      const last = mine.slice().sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0];
      const after = (state.bookings || []).filter(
        (b) => b.tripDate === date && b.sellerId === sellerId && !b.cancelled && String(b.createdAt || '') > String(last.at || ''),
      );
      const pays = (state.payments || []).filter((p) => (p.day || dayOf(p.at)) === date && String(p.at || '') > String(last.at || ''));
      const inn = new Map();
      const out = new Map();
      for (const p of pays) {
        const cur = p.currency || currency();
        const v = Number(p.amount || 0);
        if (v < 0) out.set(cur, Math.round(((out.get(cur) || 0) - v) * 100) / 100);
        else inn.set(cur, Math.round(((inn.get(cur) || 0) + v) * 100) / 100);
      }
      const figs = (m) => [...m.entries()].map(([cur, v]) => `<span class="nw">${esc(money(v, cur))}</span>`).join(' · ') || esc(money(0, currency()));
      // A label and its figure travel together: «رجع € 0» once broke after the
      // word and left the amount on the next line, reading like a stray zero.
      const pair = (label, v) => `<span class="nw">${esc(label)} ${v}</span>`;
      const moved = after.length > 0 || inn.size > 0 || out.size > 0;
      return `<div class="card close-stale${moved ? ' on' : ''}">
        <div class="list-total">${esc(moved ? t('اليوم ده اتقفل وفيه حركة بعده') : t('اليوم ده اتقفل قبل كده'))}</div>
        <p class="hint">${pair(t('آخر تقفيل محفوظ') + ' ' + fmtTime(last.at), '')} — ${pair(arDigits(last.tickets || 0) + ' ' + t('تكت'), '')} · ${pair(t('محصّل'), figsHtml(last.paid))} · ${pair(t('رجع'), figsHtml(last.refunded))}</p>
        ${moved ? `<p class="hint">${pair(t('بعده') + ':', arDigits(after.length) + ' ' + t('تكت جديد'))} · ${pair(t('دخل'), figs(inn))} · ${pair(t('رجع'), figs(out))}</p>
        <p class="hint">${esc(t('الورقة اللي اتطبعت ساعتها مش فيها ده. احفظ تقفيل تاني عشان السجل يطابق الدرج.'))}</p>` : ''}
      </div>`;
    })()}
    <h2 class="section">تفصيل التكتات</h2>
    <div class="card close-card">${closeTableHtml(d)}</div>
    <h2 class="section">الملغي والاسترجاع</h2>
    ${closeMiniHtml(
      `الملغي — ${arDigits(d.cxlRows.length)}`,
      [['السيريال'], ['الضيف'], ['المبلغ', 'ct-money'], ['اللي لغى']],
      d.cxlRows
        .map(
          (r) => `<tr>
            <td class="ct-ser" dir="ltr">${esc(r.serial || '—')}</td>
            <td class="ct-guest"><span class="cell-main">${esc(r.guest || '—')}</span><span class="cell-sub">${esc(r.reason || '—')}</span></td>
            <td class="ct-money" dir="ltr">${esc(money(r.amount, r.cur))}</td>
            <td>${esc(r.by || '—')}</td>
          </tr>`,
        )
        .join(''),
      'مفيش إلغاء في اليوم ده',
    )}
    ${closeMiniHtml(
      `الاسترجاع — ${arDigits(d.backRows.length)}`,
      [['السيريال'], ['الضيف'], ['المبلغ', 'ct-money'], ['الطريقة', 'ct-method']],
      d.backRows
        .map(
          (r) => `<tr>
            <td class="ct-ser" dir="ltr">${esc(r.serial || '—')}</td>
            <td class="ct-guest"><span class="cell-main">${esc(r.guest || '—')}</span><span class="cell-sub">${esc(r.reason || '—')}</span></td>
            <td class="ct-money" dir="ltr">${esc(money(r.amount, r.cur))}</td>
            <td class="ct-method">${esc(payMethodLabel(r.method) || t('مش مسجّل'))}</td>
          </tr>`,
        )
        .join(''),
      'مفيش استرجاع في اليوم ده',
    )}
    <p class="hint">${
      sellerId ? `الأرقام دي على تكتات النهاردة اللي عليها اسم ${esc(pickedName)}.` : 'الأرقام دي على تكتات النهاردة لكل البائعين.'
    } الاسترجاع بيتشال من المحصّل، والباقي هو اللي لسه ما اتدفعش.</p>
    <div class="stack">
      <button class="primary" id="cl-print"> اطبع تقفيل اليوم (A4)</button>
      <button class="ghost" id="cl-save"> احفظ في السجل</button>
      <button class="ghost" id="cl-history"> سجل تقفيل الأيام</button>
    </div>`,
    { active: '', back: '#/home' },
  );
  $('#cl-date').onchange = (e) => {
    closeDate = e.target.value || todayISO();
    renderClose();
  };
  const historyBtn = $('#cl-history');
  if (historyBtn) historyBtn.onclick = () => (location.hash = '#/closes');
  const sellerSel = $('#cl-seller');
  if (sellerSel)
    sellerSel.onchange = (e) => {
      closeSeller = e.target.value || 'all';
      renderClose();
    };
  $('#cl-print').onclick = () => {
    // A sheet that leaves the building with a figure that was still being
    // written is worse than a sheet that waits: the paper is signed, and the
    // paper is what the office keeps. While the money is settling this prints
    // nothing and says why.
    if (state.moneyPending || state.moneySettling) return toast('الأرقام لسه بتتحدّث بعد الاسترجاع — استنى لحظة واطبع', 'err');
    printDayClose({
      centre: state.centre,
      // The paper follows the app's language: Arabic for an Arabic manager,
      // English for an English one. paperDay() picks the same day either way.
      dateLabel: paperDay(date),
      sellerName: picked === 'all' ? 'All sellers' : pickedName,
      printTime: fmtTime(new Date().toISOString()),
      live: d.liveRows,
      cancelled: d.cxlRows,
      refunds: d.backRows,
      sums: d.sums,
      // The drawer, on the paper he signs: today's cash only, for the same
      // seller the sheet is closed for.
      cash: cashOn(date, sellerId),
      currency: currency(),
    });
    logFormPrint('SW-DC-01', { date, boatName: '', tripName: '', count: d.liveRows.length });
  };
  $('#cl-save').onclick = async () => {
    // Same rule for the record: a close saved mid-write is a wrong number in the
    // log that nobody can tell apart from a right one later.
    if (state.moneyPending || state.moneySettling) return toast('الأرقام لسه بتتحدّث بعد الاسترجاع — استنى لحظة واحفظ', 'err');
    // Closing the same seller's same day twice is allowed, but never silently:
    // two rows for one day is how the cash box stops reconciling with the paper.
    const allSellers = !sellerId;
    const sameScope = (r) => (!!r.allSellers === allSellers) && (r.allSellers || r.sellerId === me.id);
    const already = (state.daycloses || []).filter((r) => r.date === date && sameScope(r));
    if (already.length) {
      const last = already.slice().sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0];
      const ok = await askOk({
        title: 'تحفظ تقفيل تاني؟',
        body: `اليوم ${arabicDateLong(date)} اتقفل قبل كده لـ ${last.allSellers ? 'كل البائعين' : last.sellerName || me.name} — ${arDigits(last.tickets || 0)} تكت، محصّل ${moneyLine(last.paid || [])}، رجع ${moneyLine(last.refunded || [])}.`,
        ok: 'احفظ تقفيل تاني',
      });
      if (!ok) return;
    }
    await store.put('dayclose', {
      id: uid(),
      date,
      sellerId: me.id,
      sellerName: me.name,
      // Who the day was closed for. A manager closing «كل البائعين» is not
      // closing his own day: the row belongs to the day, not to his name, and
      // the log must not read as if he sold every ticket in it.
      allSellers,
      tickets: f.bookings,
      guests: f.guests,
      paid: f.paid,
      refunded: f.back,
      due: f.due,
      at: new Date().toISOString(),
    });
    await logEvent(`${allSellers ? 'قفل يوم كل البائعين' : 'قفل يومه'}: ${f.bookings} تكت · ${moneyLine(f.paid)} محصّل · ${moneyLine(f.back)} رجع`, { kind: 'dayclose', targetId: date });
    await reload();
    syncNow();
    toast('اتحفظ في السجل');
  };
}

// --- close history ------------------------------------------------------
//
// Every day a seller closed, as he closed it: the date, who closed it, how many
// tickets, what was collected, what went back and what was still owed. «احفظ في
// السجل» used to leave no trace he could look at, so a second close of the same
// day was invisible and a lost paper was the only record.
// Each figure on its own, unbreakable: «€ 75 · $ 0» must never come apart with
// the dollar stranded on the next line, which is what a plain join did on a
// narrow phone.
function figsHtml(list) {
  if (!list || !list.length) return esc(money(0, currency()));
  return list.map((r) => `<span class="nw">${esc(money(r.total, r.cur))}</span>`).join(' · ');
}

function renderCloses() {
  if (!(isSeller() || isManager())) return goHome();
  const mine = (state.daycloses || []).slice().filter((r) => isManager() || r.sellerId === state.account.id);
  // One row per day and seller. A day closed twice used to print two identical
  // rows and leave him guessing which was the last word: the later ones are
  // «تعديل» now, and they carry what changed since the close before them.
  const byKey = new Map();
  for (const r of mine) {
    const k = `${r.date || ''}||${r.sellerId || ''}`;
    const list = byKey.get(k) || [];
    list.push(r);
    byKey.set(k, list);
  }
  const groups = [...byKey.entries()]
    .map(([k, list]) => {
      const sorted = list.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
      const last = sorted[sorted.length - 1];
      const first = sorted[0];
      const moneyOf = (x) => (Array.isArray(x) ? x : []);
      const diff = (field) => {
        const a = moneyOf(first[field]).map((x) => Number(x.total || 0)).reduce((n, v) => n + v, 0);
        const b = moneyOf(last[field]).map((x) => Number(x.total || 0)).reduce((n, v) => n + v, 0);
        return Math.round((b - a) * 100) / 100;
      };
      return { key: k, date: last.date, last, first, count: sorted.length, dPaid: diff('paid'), dBack: diff('refunded'), dDue: diff('due') };
    })
    .sort((a, b) => String(b.last.at || '').localeCompare(String(a.last.at || '')));
  const signed = (v, cur) => (v > 0 ? '+' : v < 0 ? '−' : '') + money(Math.abs(v), cur || currency());
  page(
    `<h2 class="section">سجل تقفيل الأيام</h2>
    ${
      groups.length
        ? `<div class="card list">${groups
            .map((g) => {
              const r = g.last;
              const cur = (Array.isArray(r.paid) && r.paid[0] && r.paid[0].cur) || currency();
              const rev = g.count > 1;
              return `<div class="row stack">
                <span class="row-main">
                  <span class="row-title">${esc(dateLong(r.date))}${rev ? ` <span class="chip">${esc(t('تعديل'))} ${esc(arDigits(g.count))}</span>` : ''}</span>
                  <span class="row-sub">${esc(r.allSellers ? 'كل البائعين' : r.sellerName || '—')} · ${esc(arDigits(r.tickets || 0))} تكت · ${esc(arDigits(r.guests || 0))} ضيف</span>
                  <span class="row-sub hist-money"><span class="nw">محصّل ${figsHtml(r.paid)}</span><span class="nw">رجع ${figsHtml(r.refunded)}</span><span class="nw">${esc(t('الباقي'))} ${figsHtml(r.due)}</span></span>
                  ${rev ? `<span class="row-sub">${esc(t('الفرق عن أول تقفيل'))}: <span class="nw">محصّل ${esc(signed(g.dPaid, cur))}</span> <span class="nw">رجع ${esc(signed(g.dBack, cur))}</span> <span class="nw">${esc(t('الباقي'))} ${esc(signed(g.dDue, cur))}</span></span>` : ''}
                  <span class="row-sub">اتحفظ ${esc(fmtDate(dayOf(r.at)))} ${esc(fmtTime(r.at))}</span>
                </span>
              </div>`;
            })
            .join('')}</div>`
        : `<div class="card"><div class="empty">لسه مفيش يوم اتقفل</div></div>`
    }`,
    { active: '', back: '#/close' },
  );
}

// --- seller month (seller only) ---------------------------------------

// --- my month, as a seller --------------------------------------------
//
// His own sales for one month and nothing else: how many trips, how many
// guests, what he collected, and the trips themselves with the date, the name,
// the guests on each and the money. The old monthly screen mixed bookings,
// rooms and hotels; this one answers the only question he asks himself.
function renderMySales() {
  if (!(isSeller() || isManager())) return goHome();
  const month = state.salesMonth || thisMonth();
  // A seller's own month is what he sold; a manager's own month is what HE sold,
  // not the centre's month — the report is where the centre's month lives.
  // Everybody sees their own month: a seller's screen must agree with her own
  // booking list, and it did not while her filter let the whole centre through.
  const mine = state.bookings
    .filter((b) => b.sellerId === state.account.id)
    .filter((b) => !b.cancelled && String(b.tripDate || '').startsWith(month));
  const guests = sum(mine, (b) => partySize(b));
  const byTrip = new Map();
  for (const b of mine) {
    const key = `${b.tripDate || ''}|${b.tripName || ''}`;
    const cur = byTrip.get(key) || { date: b.tripDate || '', trip: b.tripName || '—', rows: [], guests: 0 };
    cur.rows.push(b);
    cur.guests += partySize(b);
    byTrip.set(key, cur);
  }
  const trips = [...byTrip.values()].sort((a, b) => (a.date === b.date ? String(a.trip).localeCompare(String(b.trip)) : b.date < a.date ? -1 : 1));

  page(
    `<h2 class="section">${esc(t('مبيعاتي الشهرية'))}</h2>
    <div class="card form">
      <label>${esc(t('الشهر'))}<input type="month" id="ms-month" value="${esc(month)}"></label>
    </div>
    <div class="stat-grid">
      <div class="stat">${statCard(trips.length, 'trip')}</div>
      <div class="stat">${statCard(guests, 'guest')}</div>
      <div class="stat rev money"><b>${esc(moneyTotals(mine, 'amountPaid'))}</b><span>${esc(t('محصّل'))}</span></div>
    </div>
    <h2 class="section">${esc(t('رحلاتي'))}</h2>
    <div class="card rank-card">
      ${
        trips.length
          ? trips
              .map(
                (tr) => `<div class="rank-row">
          <span class="rank-main"><b>${esc(tr.trip)}</b><span class="rank-sub">${esc(fmtDate(tr.date))} · ${esc(countPhrase(tr.guests, 'guest'))}</span></span>
          <span class="rank-fig"><b>${esc(moneyTotals(tr.rows, 'amountPaid'))}</b><span>${esc(t('محصّل'))}</span></span>
        </div>`,
              )
              .join('')
          : `<div class="empty">${esc(t('مفيش حجوزات في الشهر ده'))}</div>`
      }
    </div>
    <p class="hint">${esc(t('حجوزاتك إنت بس، والملغي مش محسوب.'))}</p>`,
    { active: 'home', back: '#/home' },
  );

  $('#ms-month').onchange = () => {
    state.salesMonth = $('#ms-month').value || month;
    renderMySales();
  };
}



// --- manager dashboard (manager only) ---------------------------------

// --- the day, per seller --------------------------------------------------
//
// The manager's one-tap answer to "what happened today": who wrote which
// ticket, and who took the money. A ticket counts today when it was written
// today, not when the boat sails — a ticket for next week made this morning is
// this morning's work.
//
// The collected column is built from the same two sources as the home screen's
// «تحصيل النهاردة», so the two can never disagree: the collection records
// stamped today, plus the money taken at the desk when a ticket was written
// today (what it paid, less the collections already recorded against it).
function renderToday() {
  if (!isManager()) return goHome();
  const day = todayISO();
  const made = state.bookings
    .filter((b) => b.tripDate === day)
    .sort((a, b) => String(a.serial || '').localeCompare(String(b.serial || '')));
  const live = made.filter((b) => !b.cancelled);
  const guests = sum(live, (b) => Number(b.pax || 1) + Number(b.infants || 0));
  const paymentsToday = (state.payments || []).filter((p) => {
    if (dayOf(p.at) !== day) return false;
    const bk = state.bookings.find((b) => b.id === p.bookingId);
    return !(bk && bk.cancelled);
  });

  // One row per person, keyed by the account id on the ticket. A ticket whose
  // seller no longer has an account keeps its own row and says so, exactly as
  // تقرير مبيعات marks one; a ticket with nobody on it is not a person at all.
  const accountById = new Map(state.accounts.map((a) => [a.id, a]));
  const people = new Map();
  const rowFor = (id, name, role) => {
    const key = id || '';
    if (!people.has(key)) {
      const acc = accountById.get(key);
      people.set(key, {
        id: key,
        name: acc ? acc.name : key ? name || '—' : 'من غير بائع',
        gone: !!key && !acc,
        role: acc ? acc.role : '',
        made: [],
        money: [],
      });
    }
    return people.get(key);
  };
  for (const a of state.accounts) rowFor(a.id, a.name, a.role);
  for (const b of live) rowFor(b.sellerId, b.sellerName, '').made.push(b);
  // The money column is the drawer: what each person took in today, on any
  // ticket, old or new.
  for (const person of people.values()) person.money = cashOn(day, person.id);
  const rows = [...people.values()]
    .filter((p) => p.made.length || p.money.length || p.role === 'seller')
    .sort((a, b) => b.made.length - a.made.length || String(a.name).localeCompare(String(b.name)));
  const allMoney = cashOn(day, null);

  page(
    `<h2 class="section">${esc(t('تكتات النهاردة'))} — ${esc(fmtDate(day))}</h2>
    <div class="stat-grid">
      <div class="stat">${statCard(live.length, 'booking')}</div>
      <div class="stat">${statCard(guests, 'guest')}</div>
      <div class="stat rev money" style="grid-column:1/-1"><b class="rev-figs">${revFigs(live, 'price')}</b><span>${esc(t('محجوز النهاردة'))}</span></div>
      <div class="stat rev money" style="grid-column:1/-1"><b class="rev-figs">${(allMoney.length ? allMoney : [{ cur: currency(), total: 0 }]).map((r) => `<span class="nw">${esc(money(r.total, r.cur))}</span>`).join('')}</b><span>${esc(t('تحصيل النهاردة'))}</span></div>
    </div>
    <h2 class="section">${esc(t('البائعين النهاردة'))}</h2>
    <div class="table-wrap"><table class="mini money-table"><thead><tr>
      <th>${esc(t('البائع'))}</th><th>${esc(t('تكتات'))}</th><th>${esc(t('ضيوف'))}</th><th>${esc(t('محجوز'))}</th><th>${esc(t('حصّل'))}</th>
    </tr></thead><tbody>
      ${rows
        .map(
          (p) => `<tr><td dir="auto"><b class="cell-trip">${esc(p.name)}</b>${
            p.role ? `<span class="cell-boat">${esc(roleLabel(p.role))}</span>` : p.gone ? `<span class="cell-boat">${esc(t('محذوف'))}</span>` : ''
          }</td><td dir="auto">${p.made.length}</td><td dir="auto">${sum(p.made, (b) => Number(b.pax || 1) + Number(b.infants || 0))}</td><td dir="auto" class="money-cell">${moneyCell(p.made, 'price')}</td><td dir="auto" class="money-cell">${esc(moneyLine(p.money))}</td></tr>`,
        )
        .join('') || '<tr><td dir="auto" colspan="5">مفيش حركة النهاردة</td></tr>'}
      <tr class="tot-row"><td dir="auto"><b>${esc(t('الإجمالي'))}</b></td><td dir="auto">${live.length}</td><td dir="auto">${guests}</td><td dir="auto" class="money-cell">${moneyCell(live, 'price')}</td><td dir="auto" class="money-cell">${esc(moneyLine(allMoney))}</td></tr>
    </tbody></table></div>
    <h2 class="section">${esc(t('كل تكت على رحلات النهاردة'))}</h2>
    <div class="rows">
      ${made.map((b) => bookingRow(b, { withSeller: true })).join('') || `<div class="empty">${esc(t('مفيش تكتات النهاردة'))}</div>`}
    </div>
    <p class="hint">${esc(t('التكت بيتحسب على تاريخ الرحلة، والفلوس على تاريخ الاستلام — اللي اتدفع النهاردة حتى لو التكت لرحلة يوم تاني.'))}</p>`,
    { active: '', back: '#/manager' },
  );
  bindCancelQueue($('#app'));
}

function renderManager() {
  if (!isManager()) return goHome();
  const all = state.bookings;
  // A cancelled ticket is not a departure and not a guest on the boat. The
  // revenue card already left its money out, so counting it here made the
  // dashboard disagree with the rest of the app and with itself.
  const today = all.filter((b) => b.tripDate === todayISO() && !b.cancelled);
  const m = thisMonth();
  const monthRows = all.filter((b) => (b.tripDate || '').startsWith(m));
  const guests = sum(today, (b) => Number(b.pax || 1) + Number(b.infants || 0));
  // The revenue card counts in the money that was actually paid: one figure per
  // currency on today's bookings, each with its own symbol, and no conversion.
  // A currency nobody used today gets no line. The euro total that used to sit
  // beside it is gone: it existed only to force the day into one number.
  const revCards = totalsByCurrency(today, 'amountPaid');
  // The card is an ordinary stat card in the row with the other two. Its main
  // figure is the euro total; when another currency was also paid today the
  // euro figure steps down and the others sit under it, smaller, one per line.
  // With no euro paid today the main figure is the currency that was used.
  const eurIdx = revCards.findIndex((r) => r.cur === 'EUR');
  const revMain = eurIdx >= 0 ? revCards[eurIdx] : revCards[0] || { cur: currency(), total: 0 };
  const revRest = revCards.filter((r) => r !== revMain);

  const bySeller = {};
  for (const b of monthRows) {
    const k = b.sellerId || 'unknown';
    bySeller[k] = bySeller[k] || { name: b.sellerName || '—', rows: [] };
    bySeller[k].rows.push(b);
  }
  const chartMax = Math.max(1, ...Array.from({ length: 31 }, (_, i) => monthRows.filter((b) => !b.cancelled && Number(String(b.tripDate || '').slice(8, 10)) === i + 1).length));
  const byTrip = {};
  for (const b of today) {
    const k = `${b.tripName} || ${b.boatName}`;
    byTrip[k] = byTrip[k] || { trip: b.tripName, boat: b.boatName, rows: [] };
    byTrip[k].rows.push(b);
  }

  page(
    `<h2 class="section">لوحة المدير</h2>
    <div class="stat-grid">
      <div class="stat">${statCard(groupTrips(today).length, 'trip')}</div>
      <div class="stat">${statCard(guests, 'guest')}</div>
      ${showMoney() ? `<div class="stat rev money" id="m-rev" role="button" tabindex="0"><b class="rev-figs"><span class="rev-fig main${revRest.length ? ' stepped' : ''}">${esc(money(revMain.total, revMain.cur))}</span>${revRest.map((r) => `<span class="rev-fig sub">${esc(money(r.total, r.cur))}</span>`).join('')}</b><span>${esc(t('المحصّل النهاردة'))}</span><span class="hint tap-hint">اضغط للتفصيل</span></div>` : ''}
    </div>
    <h2 class="section">${esc(t('الشهر'))} — ${esc(monthLabel(m))}</h2>
    <div class="card chart-card">
      <div class="chart">
        ${Array.from({ length: 31 }, (_, i) => {
          const d = i + 1;
          const n = monthRows.filter((b) => !b.cancelled && Number(String(b.tripDate || '').slice(8, 10)) === d).length;
          return `<i style="height:${Math.round((n / chartMax) * 100)}%" title="${d}: ${n}"></i>`;
        }).join('')}
      </div>
      <div class="chart-axis">${[1, 10, 20, 31].map((n) => `<span>${getLang() === 'en' ? n : arDigits(n)}</span>`).join('')}</div>
      <div class="hint">${esc(countPhrase(monthRows.filter((b) => !b.cancelled).length, 'booking'))} ${esc(t('الشهر ده'))}</div>
    </div>
    <h2 class="section">الرحلات النهاردة</h2>
    <div class="table-wrap"><table class="mini money-table"><thead><tr><th>الرحلة / المركب</th><th>حجوزات</th><th>غرف</th><th>المبلغ</th></tr></thead><tbody>
      ${Object.values(byTrip)
        .map(
          (t) =>
            `<tr><td dir="auto"><b class="cell-trip">${esc(t.trip)}</b><span class="cell-boat">${esc(t.boat)}</span></td><td dir="auto">${t.rows.filter((r) => !r.cancelled).length}</td><td dir="auto">${sum(t.rows, (r) => r.roomsCount)}</td><td dir="auto" class="money-cell">${moneyCell(t.rows)}</td></tr>`,
        )
        .join('') || '<tr><td dir="auto" colspan="4">مفيش حجوزات النهاردة</td></tr>'}
    </tbody></table></div>
    <h2 class="section">البائعين — ${esc(monthLabel(m))}</h2>
    <div class="table-wrap"><table class="mini money-table"><thead><tr><th>البائع</th><th>حجوزات</th><th>غرف</th><th>المبلغ</th></tr></thead><tbody>
      ${Object.values(bySeller)
        .map(
          (s) =>
            `<tr><td dir="auto">${esc(s.name)}</td><td dir="auto">${s.rows.filter((r) => !r.cancelled).length}</td><td dir="auto">${sum(s.rows, (r) => r.roomsCount)}</td><td dir="auto" class="money-cell">${moneyCell(s.rows)}</td></tr>`,
        )
        .join('') || '<tr><td dir="auto" colspan="4">—</td></tr>'}
    </tbody></table></div>
    <div class="quick-row" style="margin-top:14px">
      <button class="quick" data-go="#/today"> تكتات النهاردة</button>
      <button class="quick" data-go="#/report"> تقرير مبيعات</button>
      <button class="quick" data-go="#/sellerreport">${esc(t('تقرير البائعين'))}</button>
      <button class="quick" data-go="#/log">${esc(t('السجل'))}</button>
      <button class="quick" data-go="#/rank">${esc(t('الترتيب'))}</button>
      <button class="quick" data-go="#/sellers"> الحسابات</button>
      <button class="quick" data-go="#/reception"> ورقة الرسابشن</button>
    </div>
    <p class="hint">المدير يقدر يعدّل تكت موجود، والتعديل بيتسجل في تاريخ التكت باسمه ووقته. مفيش حذف: التكت بيتلغي ويفضل في السجل.</p>`,
    { active: 'manager', back: '#/home' },
  );
  const revEl = $('#m-rev');
  if (revEl) {
    revEl.onclick = () => revenueSheet(today);
    revEl.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') revenueSheet(today);
    };
  }
}

// The revenue card, opened: per currency, how many bookings, the total, and the
// trips that money came from. No conversion anywhere in it.
function revenueSheet(today) {
  const rows = today.filter((b) => !b.cancelled);
  const per = totalsByCurrency(rows, 'amountPaid');
  const body = per.length
    ? per
        .map((p) => {
          const trips = [
            ...new Set(
              rows.filter((b) => (b.currency || currency()) === p.cur).map((b) => `${b.tripName || '—'} · ${b.boatName || '—'}`),
            ),
          ];
          return `<div class="staff-row">
            <div class="staff-main">
              <div class="staff-name">${esc(money(p.total, p.cur))} — ${countPhrase(p.count, 'booking')}</div>
              <div class="staff-role">${trips.map((t) => esc(t)).join(' · ')}</div>
            </div>
          </div>`;
        })
        .join('')
    : `<div class="empty">مفيش حجوزات النهاردة</div>`;
  sheet(`<h2 class="section">المحصّل النهاردة — ${esc(fmtDate(todayISO()))}</h2>
    <div class="card">${body}</div>
    <p class="hint">كل عملة لوحدها: مفيش جمع بين عملتين، ومفيش تحويل.</p>`);
}

// --- sales report (manager only) --------------------------------------

function renderReport() {
  if (!isManager()) return goHome();
  // The picker is the staff list, not the bookings: a seller he added this
  // morning shows up before he has sold anything, and a seller with no sales
  // still gets his own (empty) report.
  // The same people the close offers: a seller, an assistant, and a name that
  // only survives on an old ticket. Ali was pickable on تقفيل اليوم and missing
  // from تقرير مبيعات, so his sales could not be read at all.
  const sellers = sellerChoices().map((a) => [a.id, a.name]);
  const known = new Map(sellers);
  const first = thisMonth() + '-01';
  page(
    `<h2 class="section">تقرير مبيعات</h2>
    <div class="card form">
      <label>البائع
        <select id="r-seller"><option value="">كل البائعين</option>${sellers.map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('')}</select>
      </label>
      <div class="field-grid">
        ${textField('r-from', 'من', first, { type: 'date' })}
        ${textField('r-to', 'إلى', todayISO(), { type: 'date' })}
      </div>
      <button class="primary" id="r-print"> طباعة التقرير (A4)</button>
    </div>
    <div id="r-preview"></div>`,
    { active: 'manager', back: '#/manager' },
  );
  const paint = () => {
    const sellerId = $('#r-seller').value;
    const from = $('[name=r-from]').value;
    const to = $('[name=r-to]').value;
    const inRange = state.bookings.filter((b) => b.tripDate >= from && b.tripDate <= to);
    // A row with no seller on it is nobody's sale: it counts in the "all
    // sellers" total and is named separately, never against one person.
    const orphans = inRange.filter((b) => !b.sellerId);
    const rows = inRange
      .filter((b) => !sellerId || b.sellerId === sellerId)
      .sort((a, b) => (a.tripDate < b.tripDate ? -1 : 1));
    const liveRows = rows.filter((r) => !r.cancelled);
    // Three figures, the way he reads a range: what was sold, what came in, and
    // what is still owed. Each keeps its own currency, so a day with euros and
    // dollars never adds the two together.
    const revT = totalsByCurrency(liveRows, 'price');
    // تقرير مبيعات stays a SALES report: what was collected on the tickets it
    // counts, not a cash statement. The refund line under it is a cash line and
    // is flagged as such rather than netted into a sales figure.
    // Money on the RECEIVED date: what came in during this range, whatever day
    // its trip is. The counts and the booked figure stay on the trip date, and
    // the sheet prints which is which.
    const paidT = cashInRange(from, to, sellerId || null);
    const curs = [...new Set([...revT, ...paidT].map((x) => x.cur))];
    // What is still owed is what each ticket still owes, added up: a ticket that
    // took in more than its price owes nothing, and its surplus must never
    // cancel another ticket's debt — that is how €30 of real money vanished
    // from this report while the الباقي screen still showed it.
    const dueByCur = (cur) =>
      liveRows
        .filter((b) => !b.writtenOff && (b.currency || currency()) === cur)
        .reduce((n, b) => n + Math.max(0, Math.round((Number(b.price || 0) - Number(b.amountPaid || 0)) * 100) / 100), 0);
    const figFor = (list, cur) => (list.find((x) => x.cur === cur) || { total: 0 }).total;
    const owedT = curs
      .map((cur) => ({ cur, total: Math.round(dueByCur(cur) * 100) / 100 }))
      .filter((x) => x.total !== 0);
    const figs = (list) =>
      (list.length ? list : [{ cur: currency(), total: 0 }]).map((r) => `<span class="rev-fig">${esc(money(r.total, r.cur))}</span>`).join('');
    $('#r-preview').innerHTML = `
      <div class="stat-grid">
        <div class="stat rev money" style="grid-column:1/-1"><b class="rev-figs">${figs(revT)}</b><span>${esc(t('إيراد الرحلات'))}</span></div>
        <div class="stat rev money" style="grid-column:1/-1"><b class="rev-figs">${figs(paidT)}</b><span>${esc(t('المحصل'))}</span></div>
        <p class="hint" style="grid-column:1/-1">${esc(t('العد والإيراد بتاريخ الرحلة. المحصّل بتاريخ الاستلام — اللي دخل في الفترة دي.'))}</p>
        <div class="stat rev money" style="grid-column:1/-1"><b class="rev-figs">${figs(owedT)}</b><span>${esc(t('الباقي'))}</span></div>
      </div>
      ${reportCashNote(rows)}
      ${(() => {
        // A balance the manager wrote off is not owed any more, and the report
        // said it was: €170 against the الباقي screen's €125 on the same month.
        // It keeps its own line so the money he decided to drop is still seen.
        const wo = new Map();
        for (const b of rows) {
          if (!b.writtenOff) continue;
          const cur = (b.writtenOff && b.writtenOff.currency) || b.currency || currency();
          wo.set(cur, Math.round(((wo.get(cur) || 0) + Number((b.writtenOff && b.writtenOff.amount) || 0)) * 100) / 100);
        }
        const list = [...wo.entries()].map(([cur, total]) => ({ cur, total })).sort(byCur);
        if (!list.length) return '';
        return `<p class="hint money-note"><span class="nw">${esc(t('مشطوب'))} ${esc(moneyLine(list))}</span></p>`;
      })()}
      <div class="list-total">${countPhrase(liveRows.length, 'booking')}${
        !sellerId && orphans.length ? ` · منها ${orphans.length} من غير بائع` : ''
      }</div>
      <div class="table-wrap"><table class="mini report-table"><thead><tr><th>التاريخ</th><th>الرحلة</th><th>الغرفة</th><th>المبلغ</th></tr></thead><tbody>
        ${rows
          .map(
            (r) =>
              `<tr class="${r.cancelled ? 'cancelled-row' : ''}"><td dir="auto" class="nowrap">${esc(fmtDate(r.tripDate))}</td><td dir="auto"><span class="cell-main">${esc(r.tripName)}</span><span class="cell-sub">${esc(r.hotel)}</span></td><td dir="auto" class="nowrap">${esc(r.room)}</td><td dir="auto" class="nowrap">${r.cancelled ? esc(t('ملغي')) : esc(money(r.amountPaid, r.currency))}</td></tr>`,
          )
          .join('') || '<tr><td dir="auto" colspan="4">مفيش حجوزات</td></tr>'}
      </tbody></table></div>`;
    $('#r-print').onclick = () => {
      // An empty preview has nothing to print: printing it used to send
      // whatever document was left in the print area.
      if (!rows.length) return toast('مفيش حجوزات في المدى ده — التقرير فاضي', 'err');
      const area = $('#print-area');
      if (area) area.innerHTML = '';
      printSalesReport({
        centre: state.centre,
        sellerName: sellerId ? known.get(sellerId) || '' : 'كل البائعين',
        from,
        to,
        rows,
        currency: currency(),
      });
    };
  };
  ['#r-seller', '[name=r-from]', '[name=r-to]'].forEach((s) => {
    $(s).oninput = paint;
    $(s).onchange = paint;
  });
  paint();
}

// --- who booked and did not turn up ------------------------------------

// One line per missed trip, newest first: name, phone, and the date, trip and
// boat that was missed. The manager can undo a mark from the booking itself.
function renderNoShow() {
  if (!isManager()) return goHome();
  const rows = visibleBookings()
    .filter((b) => b.noShow)
    .sort((a, b) => String(b.tripDate).localeCompare(String(a.tripDate)) || String(b.noShow.at || '').localeCompare(String(a.noShow.at || '')));
  page(
    `<h2 class="section">${esc(t('اللي بيحجز ومبيجيش'))}</h2>
    <div class="card">${
      rows.length
        ? rows
            .map(
              (b) => `<a class="row stack" href="#/booking/${esc(b.id)}">
          <span class="row-main">
            <span class="row-title">${esc(partyLabel(b))}</span>
            <span class="row-sub" dir="ltr">${esc(b.guestPhone || '—')}</span>
            <span class="row-sub">${esc(fmtDate(b.tripDate))} · ${esc(b.tripName || '—')} · ${esc(boatPair(b.boatName) || '—')}</span>
          </span>
          <span class="chip warn">${esc(t('مجاش'))}</span>
        </a>`,
            )
            .join('')
        : `<div class="empty">${esc(t('مفيش حد مجاش'))}</div>`
    }</div>`,
    { active: '', back: '#/home' },
  );
}

// --- staff: sellers and assistant managers (manager only) -------------

async function renderSellers() {
  if (!isManager()) return goHome();
  // Only an account that is actually locked gets the unlock button: a row of
  // «فك القفل» beside accounts that never locked reads as a fault in the app.
  // The lock lives behind an async read, and waiting for it before the screen
  // was drawn left «أضف الموظف» dead for the first moment it was open. The
  // screen is drawn and its buttons bound first; the unlock chip arrives when
  // the answer does.
  const lockedIds = new Set();
  const active = state.accounts.filter((a) => a.active !== false);
  const inactive = state.accounts.filter((a) => a.active === false);

  page(
    `<h2 class="section">الحسابات</h2>
    <div class="card">
      ${active
        .map(
          (a) => `<div class="staff-row" data-acc="${esc(a.id)}">
          <div class="staff-main">
            <div class="staff-name">${esc(a.name)}${a.id === state.account.id ? ' <span class="chip ok">حسابك</span>' : ''}</div>
            <div class="staff-role">${roleLabel(a.role)}</div>
          </div>
          <div class="staff-actions">
            <button class="chip-btn" data-join-qr="${esc(a.id)}">كود دخول</button>
            <button class="chip-btn" data-pin="${esc(a.id)}">رقم سري جديد</button>
            ${lockedIds.has(a.id) ? `<button class="chip-btn" data-unlock="${esc(a.id)}">${esc(t('فك القفل'))}</button>` : ''}
            ${
              a.id === state.account.id || a.role === 'manager'
                ? ''
                : `<button class="chip-btn danger" data-off="${esc(a.id)}">إيقاف</button>`
            }
          </div>
        </div>`,
        )
        .join('')}
    </div>
    ${inactive.length
      ? `<h2 class="section">موقوفين</h2>
        <div class="card">
          ${inactive
            .map(
              (a) => `<div class="staff-row">
              <div class="staff-main">
                <div class="staff-name">${esc(a.name)}</div>
                <div class="staff-role">${roleLabel(a.role)} · موقوف — مش بيدخل، وحجوزاته محفوظة</div>
              </div>
              <div class="staff-actions"><button class="chip-btn" data-on="${esc(a.id)}">رجّعه</button></div>
            </div>`,
            )
            .join('')}
        </div>`
      : ''}
    <h2 class="section">موظف جديد</h2>
    <div class="card form">
      <div class="field-grid">
        ${textField('n-name', 'الاسم', '', { span2: true })}
        ${selectField('n-role', 'الدور', 'seller', [['seller', 'بائع'], ['assistant', 'مساعد المدير']], { span2: true })}
        ${textField('n-pin', t('الرقم السري (4 أرقام)'), '', { span2: true, type: 'password', pin: true })}
      </div>
      <button class="primary" id="n-add">＋ أضف الموظف</button>
    </div>
    <p class="hint">الرقم السري بيتحفظ مشفّر ومش بيظهر تاني. لو نسيه، اعمله رقم جديد من فوق.</p>
    <p class="hint">البائع الموقوف حجوزاته وتكاته بتفضل زي ما هي وبيفضل في تقارير الشهور اللي اشتغل فيها. الاسم بيتحرر، فتقدر تعمل بائع جديد بنفس الاسم.</p>
    <div class="card reset-row">
      <div class="staff-row">
        <div class="staff-main">
          <div class="staff-name">بدء من جديد</div>
          <div class="staff-role">بيمسح حجوزات السنتر وضيوفه وتكتاته وتحصيلاته وتقاريره — من التليفون ومن السيرفر. الحسابات والفنادق والرحلات والمراكب وكود السنتر بيفضلوا زي ما هما. بياخد نسخة احتياطية الأول، ولو النسخة ما نزلتش مفيش حاجة بتتمسح.</div>
        </div>
        <div class="staff-actions"><button class="chip-btn danger-btn" id="reset-start">بدء من جديد</button></div>
      </div>
    </div>`,
    { active: 'manager', back: '#/manager' },
  );

  const resetHere = $('#reset-start');
  if (resetHere) resetHere.onclick = startReset;

  // Same cause as the lists: bound once, or every render adds another handler.
  if (!staffBound) {
    staffBound = true;
  on($('#app'), 'click', '[data-join-qr]', (e, t) => joinQrSheet(state.accounts.find((a) => a.id === t.dataset.joinQr)));
  on($('#app'), 'click', '[data-pin]', (e, t) => resetPinSheet(state.accounts.find((a) => a.id === t.dataset.pin)));
  on($('#app'), 'click', '[data-unlock]', async (e, el) => {
    const acc = state.accounts.find((a) => a.id === el.dataset.unlock);
    if (!acc) return;
    await pinLockSet(acc.id, null);
    await logEvent(`فك قفل الرقم السري عن ${acc.name}`, { kind: 'account', targetId: acc.id });
    toast(t('اتفك القفل'));
    renderSellers();
  });
  on($('#app'), 'click', '[data-off]', async (e, t) => {
    const acc = state.accounts.find((a) => a.id === t.dataset.off);
    if (!acc) return;
    const go = await askOk({ title: 'توقف الحساب؟', body: `${acc.name} — مش هيقدر يدخل تاني، وحجوزاته بتفضل زي ما هي.`, ok: 'وقفه' });
    if (!go) return;
    await store.patch('account', acc.id, { active: false, deactivatedAt: new Date().toISOString() });
    await logEvent(`وقف حساب ${acc.name}`, { kind: 'account', targetId: acc.id });
    if (acc.verifier) await pushAccountSafe({ accountId: acc.id, name: acc.name, role: acc.role, verifier: acc.verifier, active: false });
    await reload();
    syncNow();
    toast('اتوقف');
    renderSellers();
  });
  on($('#app'), 'click', '[data-on]', async (e, t) => {
    const acc = state.accounts.find((a) => a.id === t.dataset.on);
    if (!acc) return;
    await store.patch('account', acc.id, { active: true });
    await logEvent(`رجّع حساب ${acc.name}`, { kind: 'account', targetId: acc.id });
    if (acc.verifier) await pushAccountSafe({ accountId: acc.id, name: acc.name, role: acc.role, verifier: acc.verifier, active: true });
    await reload();
    syncNow();
    toast('رجع يشتغل');
    renderSellers();
  });
  }

  $('#n-add').onclick = async () => {
    const name = $('[name="n-name"]').value.trim();
    const role = $('[name="n-role"]').value;
    const pin = $('[name="n-pin"]').value;
    if (!name) return toast('اكتب الاسم', 'err');
    if (!isPin(pin)) return toast(t2('الرقم السري 4 أرقام بالظبط', 'The PIN is exactly 4 digits'), 'err');
    const rec = await newPinRecord(String(pin));
    const id = uid();
    const centreKey = await meta.get('centreKey');
    const verifier = await verifierFor(await deriveAccountKey(centreKey, id, String(pin)));
    // A join token, so this employee can be handed a QR instead of the centre
    // code. It is random, it lives on the account, and it is cleared the first
    // time it is used.
    const joinToken = uid();
    await store.put('account', { name, role, active: true, createdAt: new Date().toISOString(), ...rec, verifier, joinToken }, id);
    await logEvent(`ضاف حساب ${name} (${staffLabel(role)})`, { kind: 'account', targetId: id });
    const pushed = await pushAccountSafe({ accountId: id, name, role, verifier, active: true });
    if (pushed && !pushed.error) await store.put('account', { name, role, active: true, createdAt: new Date().toISOString(), ...rec, verifier, verifierPushed: true, joinToken }, id);
    await reload();
    // If the server did not know this manager's token yet, the bulk push is what
    // makes the new account reachable from another phone.
    if (!pushed || pushed.error) flushVerifiers().catch(() => {});
    syncNow();
    toast(pushed && pushed.error ? 'اتضاف على الجهاز — السيرفر مش متاح دلوقتي' : 'اتضاف');
    renderSellers();
  };

  // The lock check, after the screen is up and every button on it is bound.
  (async () => {
    for (const a of state.accounts) {
      const rec = await pinLockOf(a.id).catch(() => null);
      if (!rec || lockMinutesLeft(rec) <= 0) continue;
      const row = document.querySelector(`.staff-row[data-acc="${a.id}"] .staff-actions`);
      if (row && !row.querySelector('[data-unlock]')) {
        row.insertAdjacentHTML('beforeend', `<button class="chip-btn" data-unlock="${esc(a.id)}">${esc(t('فك القفل'))}</button>`);
      }
    }
  })();
}

// --- handing an employee his phone ------------------------------------
//
// The centre code is the centre's secret: handing it to a new seller hands him
// every ticket in the place. A join QR carries the same key — it has to, or the
// phone cannot open the data — but it carries it to one person, together with
// his own account and a token that dies the first time it is used. So the
// manager shows one picture per employee, and a token that leaks is worth
// nothing after the first scan.
const JOIN_PREFIX = 'divebook-join:v1:';

function joinPayloadFor(account, centreKey) {
  const token = String((account && account.joinToken) || '');
  if (!account || !account.id || !token || !centreKey) return '';
  return `${JOIN_PREFIX}${centreKey}:${account.id}:${token}`;
}

function joinQrSheet(account) {
  (async () => {
    const centreKey = await meta.get('centreKey');
    const payload = joinPayloadFor(account, centreKey);
    const en = getLang() === 'en';
    const s = sheet(`<div class="pad form">
      <h3>${esc(account.name)} — ${esc(en ? 'sign-in code' : 'دخول بكود')}</h3>
      ${
        payload
          ? `<div class="qr-box" style="margin:10px auto">${qrSvg(payload, { size: 190 })}</div>
             <p class="hint">${
               en
                 ? 'Photograph this code on his phone: it opens the centre on his own account, and his PIN is asked after that. The code keeps working until you make a new one, so treat a photo of it the way you treat his PIN.'
                 : `صوّر الكود ده من تليفونه: بيفتح السنتر على حسابه هو، والرقم السري بتاعه هيتطلب بعدها.
             الكود بيفضل شغال لحد ما تعمل واحد جديد — فالتعامل مع صورته زي التعامل مع الرقم السري بتاعه.`
             }</p>`
          : `<p class="warn">${esc(en ? 'No code on this account — make a new one.' : 'مفيش كود على الحساب ده — اعمل واحد جديد.')}</p>`
      }
      <button class="ghost" id="jq-new">${esc(en ? 'New code' : 'كود جديد')}</button>
      <button class="ghost" data-close>${esc(en ? 'Back' : 'رجوع')}</button>
    </div>`);
    const nu = s.el.querySelector('#jq-new');
    if (nu)
      nu.onclick = async () => {
        await saveAccount(account.id, { joinToken: uid() });
        await reload();
        s.close();
        joinQrSheet(state.accounts.find((a) => a.id === account.id) || account);
        toast('كود جديد جاهز');
      };
  })();
}

// One QR, one frame: the camera opens, the first code that decodes closes it.
function scanQrOnce() {
  return new Promise((resolve) => {
    let done = false;
    let stream = null;
    let raf = 0;
    const s = sheet(`<div class="pad form">
      <h3>صوّر كود الدخول</h3>
      <video id="jq-video" playsinline muted style="width:100%;border-radius:12px;background:#000"></video>
      <label>أو الصق الكود هنا
        <input id="jq-paste" dir="ltr" autocomplete="off" spellcheck="false" placeholder="divebook-join:…">
      </label>
      <button class="ghost" id="jq-paste-go">افتح بالكود ده</button>
      <button class="ghost" data-close>رجوع</button>
    </div>`, { onClose: () => finish('') });
    const video = s.el.querySelector('#jq-video');
    const finish = (text) => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      s.close();
      resolve(text);
    };
    const pasteGo = s.el.querySelector('#jq-paste-go');
    if (pasteGo)
      pasteGo.onclick = () => finish(String((s.el.querySelector('#jq-paste') || {}).value || '').trim());
    (async () => {
      try {
        await ensureQrReader();
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        video.srcObject = stream;
        await video.play();
        const canvas = document.createElement('canvas');
        const tick = () => {
          if (done) return;
          if (video.readyState === video.HAVE_ENOUGH_DATA && window.jsQR) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = window.jsQR(img.data, img.width, img.height);
            if (code && code.data) return finish(String(code.data));
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      } catch (e) {
        /* no camera: the paste field above still works */
      }
    })();
  });
}

// A scanned code, turned into a signed-in phone: the centre key, this one
// account, and the token that proves the manager meant him.
async function joinFromPayload(text) {
  const raw = String(text || '').trim();
  if (!raw.startsWith(JOIN_PREFIX)) return { error: 'not-a-join-code' };
  const [centreKey, accountId, token] = raw.slice(JOIN_PREFIX.length).split(':');
  if (!centreKey || !accountId || !token) return { error: 'bad-code' };
  await setSyncUrl(DEFAULT_SYNC_URL);
  // The code is checked before it is written. A wrong code used to be stored on
  // the phone first and refused a moment later, which left the device holding a
  // centre it does not have and every later invite refusing with «this app
  // already has a centre».
  const r = await fetchAccounts(centreKey);
  if (r.error) return { error: 'network' };
  const acc = (r.accounts || []).find((a) => a.id === accountId);
  if (!acc) return { error: 'no-account' };
  // The token is only enforced where the centre's account list carries one. The
  // sync worker does not carry it yet, so today the QR proves possession of the
  // centre key and the PIN proves the person; the moment the worker stores the
  // token this line starts rejecting a second scan of the same picture.
  if (acc.joinToken && String(acc.joinToken) !== String(token)) return { error: 'used' };
  await meta.set('centreKey', centreKey);
  await setCentreKey(centreKey);
  for (const a of r.accounts) {
    const id = a.id;
    await saveAccount(id, { id, name: a.name, role: a.role, active: a.active !== false, ...(a.joinToken ? { joinToken: a.joinToken } : {}) });
  }
  // One use: the token is cleared on the account itself, and that patch reaches
  // every phone. A screenshot of the same QR is worth nothing after this.
  await saveAccount(accountId, { joinToken: null });
  await reload();
  return { accountId };
}

function resetPinSheet(account) {
  if (!account) return;
  const s = sheet(`<div class="pad form">
    <h3>رقم سري جديد — ${esc(account.name)}</h3>
    <p class="muted">الرقم القديم مش بيتعرض. اكتب رقم جديد واديهوله.</p>
    <label>الرقم الجديد (4 أرقام)<input id="r-pin" type="password" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" autocomplete="off" data-pin-field></label>
    <button class="primary" id="r-save">احفظ</button>
  </div>`);
  $('#r-save', s.el).onclick = async () => {
    const pin = $('#r-pin', s.el).value;
    if (!isPin(pin)) return toast(t2('الرقم السري 4 أرقام بالظبط', 'The PIN is exactly 4 digits'), 'err');
    const rec = await newPinRecord(String(pin));
    const centreKey = await meta.get('centreKey');
    const verifier = await verifierFor(await deriveAccountKey(centreKey, account.id, String(pin)));
    await saveAccount(account.id, { ...rec, verifier });
    const pushed = await pushAccountSafe({ accountId: account.id, name: account.name, role: account.role, verifier, active: account.active !== false });
    if (!pushed || pushed.error) flushVerifiers().catch(() => {});
    await reload();
    syncNow();
    s.close();
    toast('اتغير');
    renderSellers();
  };
}

// --- CDWS daily trip notification: text to copy, never sent by the app ---

function notifyText({ date, boatName, tripName, setup, rows }) {
  const divers = rows.filter((r) => !r.snorkelOnly);
  const snorkelers = rows.filter((r) => r.snorkelOnly);
  const sites = [setup.site1, setup.site2, setup.site3].filter(Boolean).join(' / ') || '—';
  const guides = [setup.guide1, setup.guide2, setup.guide3].filter(Boolean).join(' / ') || '—';
  const time = rows.map((r) => r.tripTime).filter(Boolean)[0] || (rows[0] && rows[0].slot) || '—';
  const lines = [];
  lines.push('CDWS DAILY TRIP NOTIFICATION');
  lines.push(`Centre: ${state.centre.name || '—'}`);
  lines.push(`Date: ${fmtDate(date)}`);
  lines.push(`Boat: ${boatPair(boatName) || '—'}`);
  lines.push(`Trip: ${tripName || '—'}   Time: ${time}`);
  lines.push(`Sites: ${sites}`);
  lines.push(`Guides: ${guides}`);
  lines.push(`Divers: ${divers.length}   Snorkelers: ${snorkelers.length}   Total: ${rows.length}`);
  lines.push('');
  lines.push('No. | Name | Nationality | Passport | Hotel | Room | Dive/Snorkel | Cert level | Cert org | Logged dives | Last dive');
  rows.forEach((r, i) => {
    const name = `${r.firstName || ''} ${r.lastName || ''}`.trim();
    lines.push(
      [
        i + 1,
        name || '—',
        r.nationality || '—',
        r.passportNumber || (r.noPassport ? 'NO PP' : '—'),
        r.hotel || '—',
        r.room || '—',
        r.snorkelOnly ? 'Snorkel' : 'Dive',
        r.snorkelOnly ? '—' : r.certLevel || '—',
        r.snorkelOnly ? '—' : r.certOrg || '—',
        r.snorkelOnly ? '—' : r.loggedDives == null ? '—' : r.loggedDives,
        r.snorkelOnly ? '—' : r.lastDiveDate ? fmtDate(r.lastDiveDate) : '—',
      ].join(' | '),
    );
  });
  // What the app could not fill in. The notice is written from what the app
  // holds and nothing is guessed to fill a gap: a blank field stays blank on the
  // paper, and he is told here exactly which ones to write in before he signs.
  const headBlank = [];
  if (!sites || sites === '—') headBlank.push('Sites');
  if (!guides || guides === '—') headBlank.push('Guides');
  if (time === '—') headBlank.push('Time');
  const guestBlank = [];
  rows.forEach((r, i) => {
    const miss = [];
    const name = `${r.firstName || ''} ${r.lastName || ''}`.trim() || '—';
    if (!r.nationality) miss.push('nationality');
    if (!r.passportNumber) miss.push(r.noPassport ? 'passport (NO PP)' : 'passport');
    if (!r.hotel) miss.push('hotel');
    if (!r.room) miss.push('room');
    if (!r.snorkelOnly) {
      if (!r.certLevel) miss.push('cert level');
      if (!r.certOrg) miss.push('cert org');
      if (r.loggedDives == null) miss.push('logged dives');
      if (!r.lastDiveDate) miss.push('last dive');
    }
    if (miss.length) guestBlank.push(`- ${i + 1} ${name}: ${miss.join(', ')}`);
  });
  lines.push('');
  lines.push('LEFT BLANK — fill before signing:');
  if (!headBlank.length && !guestBlank.length) lines.push('- nothing: every field is filled');
  else {
    if (headBlank.length) lines.push(`- ${headBlank.join(', ')}`);
    for (const g of guestBlank) lines.push(g);
  }
  return lines.join('\n');
}

// The same notice as a spreadsheet, laid out like the boat list: the header
// block on top (centre, date, boat, trip, time, guides, sites, the three
// counts) and the boat list's guest table under it, one row per guest. Built on
// the phone by xlsx.js: no library, no network, and that file is already in the
// service worker's cache.
function splitGuestName(r) {
  // The printed boat list's rule: the first word is the first name and the rest
  // is the family name, so "Ahmed Mohamed Hassan" does not land in one column.
  const all = `${String((r && r.firstName) || '').trim()} ${String((r && r.lastName) || '').trim()}`.trim();
  if (!all) return { first: '', last: '' };
  const bits = all.split(/\s+/);
  return { first: bits[0] || '', last: bits.slice(1).join(' ') };
}

// The boat list paper's own columns, plus one: Dive / Snorkel, which is the one
// thing the paper cannot say and the notice has to. The certification columns
// that used to follow them are gone — he wants the file to read like the paper,
// and a snorkel trip has nothing to put in them anyway.
const CDWS_COLS = [
  '# Nr.',
  'First Name',
  'Last Name',
  'Birth Date',
  'Country',
  'Sex',
  'Passport No.',
  'Hotel',
  'Room',
  'Dive / Snorkel',
  'S1',
  'S2',
  'S3',
];
// Widths in characters, read against the printed sheet: the two name columns
// carry the width so a name is never cut, the hotel gets room for "Three
// Corners", and the tick columns stay narrow because they hold one mark.
const CDWS_WIDTHS = [6, 17, 19, 12, 9, 6, 15, 25, 8, 12, 5, 5, 5];
// Everything short and factual is centred; names, hotels and certificates read
// from the left.
const CDWS_CENTER = [0, 3, 4, 5, 6, 8, 9, 10, 11, 12];

function cdwsSheet({ date, boatName, tripName, setup, rows }) {
  const divers = rows.filter((r) => !r.snorkelOnly);
  const snorkelers = rows.filter((r) => r.snorkelOnly);
  const time = rows.map((r) => r.tripTime).filter(Boolean)[0] || (rows[0] && rows[0].slot) || '—';
  const out = [];
  const key = (v) => ({ v, s: 'b' });
  out.push([{ v: state.centre.name || '', s: 'b' }]);
  out.push([{ v: 'CDWS DAILY TRIP NOTIFICATION', s: 'b' }]);
  out.push([]);
  // One line per item, in the order the paper prints them. The label sits in
  // the first-name column and the value in the family-name column, the two
  // widest ones: a long site or guide name runs on into the empty cells beside
  // it and is read whole, so nothing is cut off on a phone.
  const kv = (k, v) => out.push(['', key(k), v]);
  kv('Centre', state.centre.name || '—');
  kv('Date', fmtDate(date));
  kv('Boat', boatPair(boatName) || '—');
  kv('Trip', tripName || '—');
  kv('Time', time);
  kv('Camera Man', setup.cameraMan || '—');
  kv('Guide 1', setup.guide1 || '—');
  kv('Guide 2', setup.guide2 || '—');
  kv('Guide 3', setup.guide3 || '—');
  kv('Site 1', setup.site1 || '—');
  kv('Site 2', setup.site2 || '—');
  kv('Site 3', setup.site3 || '—');
  kv('Divers', divers.length);
  kv('Snorkelers', snorkelers.length);
  kv('Total', rows.length);
  out.push([]);
  const headRow = out.length;
  out.push(CDWS_COLS.slice());
  rows.forEach((r, i) => {
    const n = splitGuestName(r);
    out.push([
      i + 1,
      n.first,
      n.last,
      fmtDate(r.dob),
      iso3(r.nationality),
      r.sex === 'F' ? 'F' : r.sex === 'M' ? 'M' : '',
      r.noPassport ? 'NO PASSPORT' : r.passportNumber || '',
      r.hotel || '',
      r.room || '',
      r.snorkelOnly ? 'Snorkel' : 'Dive',
      '',
      '',
      '',
    ]);
  });
  return {
    name: `CDWS ${date}`.slice(0, 31),
    rows: out,
    widths: CDWS_WIDTHS,
    headRow,
    body: { from: headRow + 1, count: rows.length, center: CDWS_CENTER },
  };
}

// The ticket picture's route, for a file: the phone's own share sheet when it
// takes one, otherwise the file lands in the downloads and he sends it from
// there. Nothing leaves the device on its own.
async function shareFile(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (e) {
      // He closed the sheet: nothing was sent, and nothing is saved behind his
      // back either.
      if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) return 'cancelled';
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return 'saved';
}

function renderNotify() {
  if (!(isManager() || isAssistant())) return goHome();
  page(
    `<h2 class="section">إشعار الرحلة اليومي (CDWS)</h2>
    <div class="filters">
      <input type="date" id="n-date" value="${todayISO()}" aria-label="التاريخ">
      <select id="n-trip" style="min-width:0;width:100%;max-width:100%;text-overflow:ellipsis"><option value="">${esc(t('اختار المركب'))}</option></select>
    </div>
    <div id="n-body"></div>
    <p class="hint">إنت اللي بتبعت الإشعار وتختمه. التطبيق بيكتب النص وبيعمل ملف Excel بس، ومش بيبعت حاجة ولا بيسجل إنه اتبعت.</p>`,
    { active: '', back: '#/home' },
  );

  let current = null;
  const paint = async () => {
    const date = $('#n-date').value || todayISO();
    const rows = state.bookings.filter((b) => b.tripDate === date);
    const groups = groupDayRows(rows);
    const sel = $('#n-trip');
    const keep = sel.value;
    sel.innerHTML = `<option value="">${esc(t('اختار المركب'))}</option>${groups
      .map((g) => `<option value="${esc(g.key)}">${esc(g.boatName || '—')}</option>`)
      .join('')}`;
    if (groups.some((g) => g.key === keep)) sel.value = keep;
    const g = groups.find((x) => x.key === sel.value) || null;
    current = g;
    if (!g) {
      $('#n-body').innerHTML = '<div class="card"><div class="empty">اختار رحلة عشان يظهر النص</div></div>';
      return;
    }
    const setup = await tripSetupFor(date, g.boatName, g.tripName);
    const text = notifyText({ date, boatName: g.boatName, tripName: g.tripName, setup, rows: boatRows(g.rows) });
    $('#n-body').innerHTML = `
      <p class="hint" id="n-count"></p>
      <textarea id="n-text" dir="ltr" spellcheck="false" ${isManager() ? '' : 'readonly'}>${esc(text)}</textarea>
      <div class="btn-row notify-actions">
        <button class="primary" id="n-print"> اطبع الإشعار (A4)</button>
        <button class="ghost" id="n-copy">${icon('doc')} انسخ النص</button>
        <button class="ghost" id="n-xlsx">${icon('chart')} ملف Excel</button>
      </div>
      <p class="hint">${g.rows.length} ضيف — ${g.rows.filter((r) => !r.snorkelOnly).length} غوص و${g.rows.filter((r) => r.snorkelOnly).length} سنوركل.</p>`;
    // The whole text is readable without scrolling inside a short box, and the
    // count tells him how long it is before he files it.
    const box = $('#n-text');
    const count = $('#n-count');
    const fitBox = () => {
      box.style.height = 'auto';
      box.style.height = Math.min(box.scrollHeight + 8, Math.round(window.innerHeight * 0.6)) + 'px';
      if (count) count.textContent = `${box.value.length} حرف · ${box.value.split('\n').length} سطر`;
    };
    fitBox();
    box.oninput = fitBox;
    // The paper version of this notice, on the same frame as every other sheet:
    // the text box above is for copying, this is the paper for the clipboard the
    // coast guard asks for.
    const printBtn = $('#n-print');
    if (printBtn)
      printBtn.onclick = () => {
        if (!g) return toast('اختار رحلة الأول', 'err');
        printCdwsNotice({ centre: state.centre, date, boatName: g.boatName, tripName: g.tripName, setup, rows: boatRows(g.rows) });
        logFormPrint('CDWS', { date, boatName: g.boatName, tripName: g.tripName, count: g.rows.length });
      };

    $('#n-copy').onclick = async () => {
      const box = $('#n-text');
      try {
        await navigator.clipboard.writeText(box.value);
        toast('اتنسخ');
      } catch (e) {
        box.select();
        toast('اضغط نسخ من الكيبورد', 'warn');
      }
    };

    // The same notice as a spreadsheet. Same trip, same guests, same numbers as
    // the text above it; nothing is recorded and nothing is sent.
    $('#n-xlsx').onclick = async () => {
      const btn = $('#n-xlsx');
      btn.disabled = true;
      try {
        const sheet = cdwsSheet({
          date,
          boatName: g.boatName,
          tripName: g.tripName,
          setup,
          rows: boatRows(g.rows),
        });
        const safeBoat = String(g.boatName || 'trip').replace(/[\\/:*?"<>|]+/g, '-').trim();
        const filename = `cdws-${date}-${safeBoat}.xlsx`;
        const how = await shareFile(buildXlsx([sheet]), filename);
        if (how === 'shared') toast('اتفتح ملف Excel — ابعته من هناك', 'ok');
        else if (how === 'saved') toast('ملف Excel نزل على الموبايل', 'ok');
      } catch (e) {
        toast('مقدرتش أجهز ملف Excel', 'err');
      } finally {
        btn.disabled = false;
      }
    };
  };
  $('#n-date').onchange = paint;
  $('#n-trip').onchange = paint;
  paint();
}

// --- boarding: scan the guest's QR ------------------------------------

// The payload is the serial and the booking id. The lookup is local: every
// booking this device holds is checked, so a scan works with no signal.
function findByPayload(text) {
  const lines = String(text || '').trim().split(/\s*\n\s*/).filter(Boolean);
  const id = lines.find((l) => /^[0-9a-f-]{20,}$/i.test(l)) || '';
  const serial = lines.find((l) => l !== id) || '';
  let b = id ? state.bookings.find((x) => x.id === id) : null;
  if (!b && serial) b = state.bookings.find((x) => x.serial === serial);
  // The gangway types what is printed on the ticket, which may be a piece of a
  // long number: the whole serial, its date, or its last digits all land here.
  if (!b && serial) {
    const key = serialKey(serial);
    if (key.length >= 2) {
      const hits = state.bookings.filter((x) => serialKey(x.serial).includes(key) && !x.cancelled);
      if (hits.length === 1) b = hits[0];
    }
  }
  return { b, serial };
}

function scanResult(b, serial) {
  if (!b) {
    return `<div class="card"><div class="empty">التكت ده مش على الجهاز ده.<br><span class="hint" dir="ltr">${esc(serial || '—')}</span></div></div>`;
  }
  const today = todayISO();
  const mineOk = isManager() || isAssistant() || b.sellerId === state.account.id;
  const onToday = b.tripDate === today;
  const gs = guestList(b);
  const at = (v) => (v ? fmtTime(v) : '');
  const next = gs.findIndex((g) => !g.boardedAt);
  const boarded = at(b.boardedAt);
  const due = Number(b.price || 0) - Number(b.amountPaid || 0);
  const ok = onToday && mineOk;
  // A ticket that is not this person's is not his to read either. The gangway
  // scan printed the guest's name, hotel, room and balance for any serial it
  // found, so a seller could hold another seller's QR up to the camera and read
  // his guest. Only the verdict and the serial go back now.
  if (!mineOk) {
    return `<div class="card warn">
      <div class="scan-verdict">${onToday ? ' الحجز ده مش بتاعك' : ' مش على رحلة النهاردة'}</div>
      <div class="kv">${kv('السريل', b.serial || '—')}</div>
      <p class="hint">${esc(t('التكت ده مش بتاعك — بيتفتح لصاحبه أو للمدير بس'))}</p>
    </div>`;
  }
  const partyBlock =
    gs.length > 1
      ? `<div class="scan-party">${gs
          .map(
            (g, i) => `<div class="scan-guest${g.boardedAt ? ' on' : ''}"><span class="sg-n">${i + 1}</span><b dir="auto">${esc(guestName(g))}</b><span class="sg-t">${g.boardedAt ? esc(at(g.boardedAt)) : 'لسه'}</span></div>`,
          )
          .join('')}</div>`
      : '';
  const boardLabel =
    next < 0
      ? `كل الضيوف صعدوا (${gs.length}/${gs.length})`
      : gs.length > 1
        ? `سجّل صعود ${esc(guestName(gs[next]))}`
        : boarded
          ? `اتسجل ${boarded} — سجّله تاني`
          : 'سجّل الصعود';
  return `<div class="card ${ok ? 'ok-card' : 'warn'}">
    <div class="scan-verdict">${ok ? ' على رحلة النهاردة' : onToday ? ' الحجز ده مش بتاعك' : ' مش على رحلة النهاردة'}</div>
    ${partyBlock}
    <div class="kv">
      ${kv('الاسم', guestList(b).map(guestName).filter(Boolean).join(' · '))}
      ${kv('الرحلة', b.tripName || '—')}
      ${kv('المركب', boatPair(b.boatName) || '—')}
      ${kv('التاريخ', fmtDate(b.tripDate))}
      ${kv('الفندق / الغرفة', `${b.hotel || '—'} · ${b.room || '—'}`)}
      ${kv('ضيوف / رضع', `\u2066${b.pax || 1} / ${b.infants || 0}\u2069`)}
      ${kv(t('الباقي'), money(due, b.currency))}
      ${kv('السريل', b.serial || '—')}
    </div>
    ${ok && next >= 0 ? `<button class="primary" id="board-now" data-bid="${esc(b.id)}">${boardLabel}</button>` : ''}
    ${ok && next < 0 && gs.length > 1 ? `<p class="hint">الكل على المركب. صعد ${gs.length} من ${gs.length}.</p>` : ''}
    ${ok && gs.length < 2 && b.boardedAt ? `<p class="hint">اتسجل قبل كده الساعة ${esc(boarded)}.</p>` : ''}
  </div>`;
}

function renderScan() {
  // Boarding is the assistant's job at reception, with the manager beside him.
  // The screen had no role check at all, so a seller could open it by address.
  if (!(isAssistant() || isManager())) return goHome();
  page(
    `<h2 class="section">مسح QR عند الصعود</h2>
    <div class="card">
      <video id="scan-video" playsinline muted style="width:100%;border-radius:14px;background:#000"></video>
      <div class="btn-row">
        <button class="primary" id="scan-start">افتح الكاميرا</button>
        <button class="ghost" id="scan-stop">اقفل</button>
      </div>
      <p class="hint">وجّه الكاميرا على الـ QR اللي على تكت الضيف. البحث على الجهاز نفسه، فمش محتاج نت.</p>
    </div>
    <h2 class="section">${esc(t('أو سجّل من القايمة'))}</h2>
    <div class="card sheet-rows" id="scan-list"></div>
    <p class="hint">${esc(t('دوس على اسم الضيف وخلاص — من غير كاميرا ومن غير نت.'))}</p>
    <div id="scan-out"></div>`,
    { active: 'scan', back: '#/home' },
  );

  let stream = null;
  let raf = null;
  let last = 0;
  let seen = '';
  const out = $('#scan-out');
  const video = $('#scan-video');

  const stop = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    state.cameraLive = false;
  };
  window.addEventListener('hashchange', stop, { once: true });

  const tick = (ts) => {
    raf = requestAnimationFrame(tick);
    if (!video.videoWidth || ts - last < 250) return;
    last = ts;
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    const x = c.getContext('2d');
    x.drawImage(video, 0, 0);
    const img = x.getImageData(0, 0, c.width, c.height);
    const code = window.jsQR ? window.jsQR(img.data, c.width, c.height) : null;
    if (!code || !code.data || code.data === seen) return;
    seen = code.data;
    const { b, serial } = findByPayload(code.data);
    out.innerHTML = scanResult(b, serial);
  };

  // One handler for the whole screen, because the result is redrawn after every
  // tap: a family of four is four taps on the same QR, and the list has to keep
  // answering after the first one.
  // The camera is one way in, not the only way. At the desk the camera fails,
  // or the phone has no camera at all, and the guest is standing there: the
  // same mark is one tap on his name in the list below.
  const boardNext = async (b) => {
    const list = guestList(b);
    const i = list.findIndex((g) => !g.boardedAt);
    if (i < 0) return false;
    const now = new Date().toISOString();
    const patch = {};
    if (i === 0) patch.boardedAt = now;
    if (i > 0) {
      const extras = (b.guests || []).map((g) => ({ ...g }));
      if (extras[i - 1]) extras[i - 1].boardedAt = now;
      patch.guests = extras;
    }
    await patchBk(b.id, patch);
    await logEvent(`سجّل صعود ${logWho(b)}`, { kind: 'booking', targetId: b.id });
    await reload();
    syncNow();
    return true;
  };

  const paintBoardList = () => {
    const el = $('#scan-list');
    if (!el) return;
    const date = todayISO();
    const rows = visibleBookings().filter((b) => !b.cancelled && b.tripDate === date);
    el.innerHTML = rows.length
      ? rows
          .map((b) => {
            const gs = guestList(b);
            const done = gs.filter((g) => g.boardedAt).length;
            const all = done >= gs.length;
            return `<div class="sheet-row" data-board-bid="${esc(b.id)}" role="button" tabindex="0">
              <div class="sr-main"><b dir="auto">${esc(`${b.firstName || ''} ${b.lastName || ''}`.trim() || '—')}</b><span dir="auto">${esc(b.boatName || '')}${b.serial ? ` · <span class="nw" dir="ltr">${esc(formatSerial(b.serial))}</span>` : ''}</span></div>
              <div class="sr-nums"><span class="${all ? 'ok' : ''}">${all ? esc(t('صعد الكل')) : `${esc(t('صعد'))} <b>${esc(arDigits(done))}</b> / ${esc(arDigits(gs.length))}`}</span></div>
            </div>`;
          })
          .join('')
      : `<div class="empty">${esc(t('مفيش حجوزات النهارده'))}</div>`;
  };
  paintBoardList();

  $('#scan-list').addEventListener('click', async (e) => {
    const row = e.target.closest('[data-board-bid]');
    if (!row) return;
    const b = state.bookings.find((x) => x.id === row.dataset.boardBid);
    if (!b) return;
    const ok = await boardNext(b);
    paintBoardList();
    if (ok) toast(t('اتسجل الصعود'));
  });

  out.addEventListener('click', async (e) => {
    const btn = e.target.closest('#board-now');
    if (!btn) return;
    const b = state.bookings.find((x) => x.id === btn.dataset.bid);
    if (!b) return;
    const ok = await boardNext(b);
    if (!ok) return;
    paintBoardList();
    out.innerHTML = scanResult(state.bookings.find((x) => x.id === b.id), b.serial);
    toast('اتسجل الصعود');
  });

  $('#scan-start').onclick = async () => {
    await ensureQrReader();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return toast('الكاميرا مش متاحة على الجهاز ده', 'err');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      video.srcObject = stream;
      await video.play();
      raf = requestAnimationFrame(tick);
      // While this is open the screen must not be redrawn and the app must not
      // lock: the camera stays up until he closes it himself.
      state.cameraLive = true;
      armIdle();
      toast('الكاميرا فتحت');
    } catch (e) {
      toast('مش قادر أفتح الكاميرا', 'err');
    }
  };
  $('#scan-stop').onclick = stop;
}

// --- Excel export ------------------------------------------------------

// One currency per row, never a single total across currencies: the sheet has a
// currency column and the totals are printed per currency, each on its own line.
const EXCEL_COLS = [
  'التاريخ',
  'السريل',
  'الاسم',
  'الجنسية',
  'الفندق',
  'الغرفة',
  'الرحلة',
  'المركب',
  'البائع',
  'Pax',
  'Inf',
  'العملة',
  'السعر',
  'المدفوع',
  'الباقي',
  'الحالة',
  'نوع',
  'ملاحظات',
];

function excelRow(b) {
  return [
    b.tripDate || '',
    b.serial || '',
    partyLabel(b),
    b.nationality || '',
    b.hotel || '',
    b.room || '',
    b.tripName || '',
    b.boatName || '',
    b.sellerName || '',
    Number(b.pax || 1),
    Number(b.infants || 0),
    b.currency || currency(),
    Number(b.price || 0),
    Number(b.amountPaid || 0),
    // What is still owed, the same way the handover file and the screen work it
    // out: a cancelled ticket and a written-off balance owe nothing, and a
    // ticket paid past its price owes nothing rather than a negative. The row
    // and the total are the same arithmetic, so they cannot disagree.
    bookingDue(b),
    b.cancelled ? 'ملغي' : b.writtenOff ? 'مشطوب' : b.noShow ? 'مجاش' : 'شغال',
    b.snorkelOnly || tripIsSnorkel(b.tripName) ? 'سنوركل' : 'غوص',
    b.notes || '',
  ];
}

// One place for what a ticket still owes, so the row, the total and the sheet
// cannot drift apart.
function bookingDue(b) {
  if (!b || b.cancelled || b.writtenOff) return 0;
  return Math.max(0, Math.round((Number(b.price || 0) - Number(b.amountPaid || 0)) * 100) / 100);
}

function totalsRows(rows) {
  const by = new Map();
  for (const b of rows) {
    // A cancelled ticket is not revenue and not debt: it stays in the file with
    // its status, and it stays out of the money at the bottom. This is the
    // difference the review found — the sheet said 470 sold where the app said
    // 310, because cancelled money was being added up as if it had been taken.
    if (b.cancelled) continue;
    const cur = b.currency || currency();
    const t = by.get(cur) || { price: 0, paid: 0, due: 0, count: 0 };
    t.price += Number(b.price || 0);
    t.paid += Number(b.amountPaid || 0);
    t.due += bookingDue(b);
    t.count += 1;
    by.set(cur, t);
  }
  // One cell per column of EXCEL_COLS, all eighteen of them: the sheet gained
  // الحالة and this block kept writing seventeen, so «عدد» landed under الحالة
  // and نوع and ملاحظات were left with nothing under their heads.
  const blank = Array(11).fill('');
  const out = [[...blank, 'العملة', 'السعر', 'المدفوع', 'الباقي', 'عدد', '', '']];
  for (const [cur, t] of by) out.push([...blank, cur, t.price, t.paid, t.due, t.count, '', '']);
  return out;
}

function monthStartISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function monthEndISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()).padStart(2, '0')}`;
}

async function exportExcel({ from, to, perSeller }) {
  const rows = visibleBookings()
    .filter((b) => b.tripDate >= from && b.tripDate <= to)
    .sort((a, b) => String(a.tripDate).localeCompare(String(b.tripDate)) || String(a.serial).localeCompare(String(b.serial)));
  if (!rows.length) return toast('مفيش حجوزات في الفترة دي', 'warn');

  const sheets = [{ name: 'الحجوزات', rows: [EXCEL_COLS, ...rows.map(excelRow), [], ...totalsRows(rows)] }];
  if (perSeller && isManager()) {
    const sellers = [...new Set(rows.map((b) => b.sellerName || '—'))].sort();
    for (const name of sellers) {
      const mine = rows.filter((b) => (b.sellerName || '—') === name);
      sheets.push({
        name: String(name).slice(0, 31),
        rows: [EXCEL_COLS, ...mine.map(excelRow), [], ...totalsRows(mine)],
      });
    }
  }
  // A second sheet of money movement: the bookings sheet answers what was
  // sold, never what came in. Refunds are their own rows, negative, so the
  // net per currency is a sum and not a guess.
  const pays = (state.payments || [])
    .filter((p) => {
      const d = p.day || dayOf(p.at);
      return d >= from && d <= to;
    })
    .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  const guestOf = (p) => {
    const b = state.bookings.find((x) => x.id === p.bookingId);
    return b ? partyLabel(b) : '—';
  };
  const cashCols = ['التاريخ', 'السريل', 'الاسم', 'العملة', 'المبلغ', 'الطريقة', 'النوع', 'البائع'];
  const cashRows = pays.map((p) => [
    p.day || dayOf(p.at),
    p.serial || '',
    guestOf(p),
    p.currency || currency(),
    Number(p.amount || 0),
    payMethodLabel(p.method) || '',
    p.refund ? 'استرجاع' : 'تحصيل',
    p.byName || '',
  ]);
  const cashBy = new Map();
  for (const p of pays) {
    const cur = p.currency || currency();
    const t = cashBy.get(cur) || { in: 0, out: 0 };
    const v = Number(p.amount || 0);
    if (v < 0) t.out += -v;
    else t.in += v;
    cashBy.set(cur, t);
  }
  const cashTotals = [['الإجمالي', '', '', 'العملة', 'الصافي', 'داخل', 'خارج', '']];
  for (const [cur, t] of cashBy) {
    cashTotals.push(['', '', '', cur, Math.round((t.in - t.out) * 100) / 100, Math.round(t.in * 100) / 100, Math.round(t.out * 100) / 100, '']);
  }
  if (cashRows.length) sheets.push({ name: 'الفلوس', rows: [cashCols, ...cashRows, [], ...cashTotals] });
  const blob = buildXlsx(sheets);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `divebook-${from}-${to}${perSeller && isManager() ? '-per-seller' : ''}.xlsx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`${rows.length} حجز في الملف`);
}

function renderExcel() {
  // The assistant reads and prints; the seller exports his own month and the
  // The manager exports everything, and only the manager: a file of bookings is
  // his to take, not something the seller side offers.
  if (!isManager()) return goHome();
  const canAll = isManager();
  page(
    `<h2 class="section">تصدير Excel</h2>
    <div class="card form">
      <div class="field-grid">
        <label>من<input type="date" id="x-from" value="${monthStartISO()}"></label>
        <label>إلى<input type="date" id="x-to" value="${monthEndISO()}"></label>
      </div>
      ${
        canAll
          ? `<label class="row-check"><input type="checkbox" id="x-per" checked> ورقة لكل بائع زيادة عن ورقة الحجوزات</label>`
          : ''
      }
      <button class="primary" id="x-go">نزّل الملف</button>
      <p class="hint">كل عملة لوحدها: عمود للعملة، والإجمالي بيتحسب لكل عملة على سطر. مفيش جمع بين العملات في أي خانة.</p>
      ${canAll ? '' : '<p class="hint">الملف فيه حجوزاتك إنت بس.</p>'}
    </div>`,
    { active: '', back: '#/home' },
  );
  $('#x-go').onclick = async () => {
    const from = $('#x-from').value || monthStartISO();
    const to = $('#x-to').value || monthEndISO();
    const per = canAll && $('#x-per') ? $('#x-per').checked : false;
    await exportExcel({ from, to, perSeller: per });
  };
}

// --- manager: the schedule -------------------------------------------------

const AR_WEEKDAY = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const AR_MONTH = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
// One digit system, screen and paper: Latin digits everywhere. The date used to
// print Arabic-Indic while the print time printed Latin in the same header, and
// the cancelled cell read «0 ملغي» on the screen against «0 ملغي» on the paper.
// Money, serials and the phone keyboard are Latin already, so Latin is the one
// system that cannot disagree with itself.
const arDigits = (s) => String(s == null ? '' : s);

// What day is the manager looking at: the weekday and the date, or "today" when
// that is the day. It is a label, not a button: the date field does the picking.
// The strip's own day: the weekday and the date, never "today", because the
// strip is the same on every screen and is not a filter.
// The strip follows the interface language like every other line: Arabic
// weekday and month with Arabic digits, or "Wed 16 Dec" in English.
const EN_WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EN_MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// The top bar's date is one narrow cell he reads at a glance: short weekday,
// day, short month — "Wed 16 Dec" in English, "الأربعاء 16 ديسمبر" in Arabic.
// The year stays out because the cell is small.
const EN_WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const EN_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function stripDay(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const wd = new Date(y, m - 1, d).getDay();
  // The strip follows the interface language like every other line on screen.
  if (getLang() === 'ar') return `${AR_WEEKDAY[wd]} ${arDigits(d)} ${AR_MONTH[m - 1]}`;
  return `${EN_WEEKDAY_SHORT[wd]} ${d} ${EN_MONTH_SHORT[m - 1]}`;
}

const pad2 = (n) => String(n).padStart(2, '0');

// The clock is local to the phone, read again every minute.
function paintClock() {
  const el = $('#ts-clock');
  if (!el) return;
  const d = new Date();
  el.textContent = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function wxTime(ms) {
  const d = new Date(ms);
  const h = d.getHours() % 12 || 12;
  return `${h}:${pad2(d.getMinutes())} ${d.getHours() < 12 ? 'ص' : 'م'}`;
}

// Weather for the centre's own coordinates from Open-Meteo: free, no key.
// A reading is good for 15 minutes. When the request fails the strip shows a
// dash, and a cached number only ever appears with the time it was read.
async function paintWeather() {
  const el = $('#ts-wx');
  if (!el) return;
  const c = state.centre || {};
  const lat = Number(c.lat || 27.2579);
  const lon = Number(c.lon || 33.8116);
  let cache = null;
  try {
    cache = JSON.parse(localStorage.getItem('wxCache') || 'null');
  } catch (e) {
    cache = null;
  }
  const sameSpot = cache && Math.abs(Number(cache.lat) - lat) < 1e-4 && Math.abs(Number(cache.lon) - lon) < 1e-4;
  const fresh = sameSpot && Date.now() - Number(cache.at || 0) < 15 * 60 * 1000;
  if (fresh) {
    el.textContent = `${cache.temp}° · ${cache.wind} km/h`;
    return;
  }
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,wind_speed_10m&timezone=auto`);
    const j = await r.json();
    const temp = Math.round(Number(j.current.temperature_2m));
    const wind = Math.round(Number(j.current.wind_speed_10m));
    if (!Number.isFinite(temp)) throw new Error('no reading');
    localStorage.setItem('wxCache', JSON.stringify({ temp, wind, at: Date.now(), lat, lon }));
    el.textContent = `${temp}° · ${wind} km/h`;
  } catch (e) {
    // Never a stale number dressed up as the current one.
    el.textContent = sameSpot && cache ? `— · آخر قراءة ${wxTime(cache.at)}` : '—';
  }
}

function startStrip() {
  const d = $('#ts-date');
  if (d) d.textContent = stripDay(todayISO());
  paintClock();
  paintWeather();
  if (!startStrip.started) {
    startStrip.started = true;
    setInterval(paintClock, 60 * 1000);
    setInterval(() => {
      const el = $('#ts-date');
      if (el) el.textContent = stripDay(todayISO());
      paintWeather();
    }, 15 * 60 * 1000);
  }
}

// A language switch repaints the running total on the ticket form, which is
// built from words rather than from markup the walker can reach.
let paintPayCurrent = null;
document.addEventListener('langchange', () => {
  if (paintPayCurrent) paintPayCurrent();
});

// The strip sits outside #app, so a language switch repaints it here.
document.addEventListener('langchange', () => {
  const el = $('#ts-date');
  if (el) el.textContent = stripDay(todayISO());
});

function dayLabel(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const wd = AR_WEEKDAY[new Date(y, m - 1, d).getDay()];
  if (getLang() === 'en') {
    const en = EN_WEEKDAY[new Date(y, m - 1, d).getDay()];
    return iso === todayISO() ? `Today · ${en}` : `${en} ${d} ${EN_MONTH[m - 1]}`;
  }
  if (iso === todayISO()) return `النهارده · ${wd}`;
  return `${wd} ${arDigits(d)} ${AR_MONTH[m - 1]}`;
}

function renderSchedule() {
  if (!isManager()) return goHome();
  const date = state.scheduleDate || todayISO();
  const entries = scheduleOn(date).sort((a, b) => (a.time || '').localeCompare(b.time || ''));
  const boats = itemsOf('boat');
  const trips = itemsOf('trip');
  const opt = (list, name) =>
    `<option value="">— اختار —</option>${list
      .map((i) => `<option value="${esc(i.name)}" ${name === i.name ? 'selected' : ''}>${esc(i.nameEn ? `${i.name} — ${i.nameEn}` : i.name)}</option>`)
      .join('')}`;
  page(
    `<h2 class="section">جدول الرحلات</h2>
    <div class="filters"><input type="date" id="sc-date" value="${esc(date)}"><div class="day-label" id="sc-day">${esc(dayLabel(date))}</div></div>
    <div class="card form">
      <div class="field-grid">
        <label class="span2">المركب<select id="sc-boat">${opt(boats)}</select></label>
        <label class="span2">الرحلة<select id="sc-trip">${opt(trips)}</select></label>
        <label>الوقت<input id="sc-time" type="time" dir="ltr" value="08:30"></label>
        <label>أقصى عدد<input id="sc-cap" type="number" min="1" step="1" placeholder="اختياري"></label>
      </div>
      <label class="check"><input type="checkbox" id="sc-private"><span>برايفت — المركب كله لرحلة واحدة</span></label>
      <button class="primary" id="sc-add">أضف للجدول</button>
      <div class="err" id="sc-err"></div>
    </div>
    <h2 class="section">${esc(fmtDate(date))}</h2>
    <div id="sc-list">${
      entries.length
        ? entries
            .map((e) => {
              // Bookings on THIS trip, not on the boat: a boat running two
              // trips was showing the other trip's guests against this one.
              const booked = state.bookings.filter(
                (b) => b.tripDate === e.date && b.boatName === e.boatName && b.tripName === e.tripName,
              ).length;
              return `<div class="row">
                <span class="row-main">
                  <span class="row-title">${esc(e.tripName)}${e.isPrivate ? ' <span class="badge">برايفت</span>' : ''}</span>
                  <span class="row-sub">${esc(boatPair(e.boatName))} · ${esc(e.time || '')}${e.capacity ? ' · ' + esc(e.capacity) + ' ضيف' : ''}</span>
                  <span class="row-sub">${booked ? `${booked} ${booked === 1 ? t('حجز') : t('حجوزات')} ${t('على الرحلة دي')}` : t('مفيش حجوزات')}</span>
                </span>
                <button class="link" data-schedule-del="${esc(e.id)}">حذف</button>
              </div>`;
            })
            .join('')
        : '<div class="empty">مفيش رحلات مجدولة في اليوم ده</div>'
    }</div>`,
    { active: 'manager', back: '#/manager' },
  );

  $('#sc-date').onchange = () => {
    state.scheduleDate = $('#sc-date').value || todayISO();
    renderSchedule();
  };

  $('#sc-add').onclick = async () => {
    const entry = {
      date: $('#sc-date').value || todayISO(),
      boatName: $('#sc-boat').value,
      tripName: $('#sc-trip').value,
      time: $('#sc-time').value || '',
      capacity: $('#sc-cap').value ? Number($('#sc-cap').value) : null,
      isPrivate: $('#sc-private').checked,
    };
    const bad = !entry.boatName || !entry.tripName ? 'اختار المركب والرحلة' : scheduleConflict(entry);
    if (bad) {
      $('#sc-err').innerHTML = `<div>${esc(bad)}</div>`;
      toast(bad, 'err');
      return;
    }
    const id = scheduleId(entry.date, entry.boatName, entry.tripName, entry.time);
    await store.put('schedule', { id, ...entry, by: state.account.id, byName: state.account.name, createdAt: new Date().toISOString() }, id, { revive: true });
    await reload();
    syncNow();
    toast('اتضاف للجدول');
    renderSchedule();
  };
  $$('[data-schedule-del]').forEach((b) => {
    b.onclick = async () => {
      const entry = state.schedule.find((x) => x.id === b.dataset.scheduleDel);
      if (!entry) return;
      const booked = boatBookingsOn(entry.date, entry.boatName);
      if (booked.length) {
        const msg = `على المركب ${booked.length} حجز في اليوم ده — مش هينفع تشيل الرحلة.`;
        $('#sc-err').innerHTML = `<div>${esc(msg)}</div>`;
        toast(msg, 'err');
        return;
      }
      await store.remove(entry.id);
      await logEvent(`شال من الجدول ${entry.tripName || ''} · ${entry.boatName || ''} — ${fmtDate(entry.date)}`, {
        kind: 'schedule',
        targetId: entry.id,
      });
      await reload();
      syncNow();
      renderSchedule();
    };
  });
}

// --- manager: the fixed lists -----------------------------------------

let listsBound = false;
let staffBound = false;

function renderLists() {
  if (!isManager()) return goHome();

  const section = ([type, label]) => {
    const items = allItemsOf(type).filter((i) => !i.deleted);
    const addForm =
      type === 'trip'
        ? `<div class="field-grid">
            ${textField(`l-name-${type}`, 'اسم الرحلة', '', { span2: true })}
            ${textField(`l-price-${type}`, t('سعر الكبير'), '', { type: 'number', step: '0.01' })}
            ${textField(`l-price-child-${type}`, t('سعر الطفل'), '', { type: 'number', step: '0.01', hint: t('فاضي = زي الكبير') })}
            ${textField(`l-price-infant-${type}`, t('سعر الرضيع'), '', { type: 'number', step: '0.01', hint: t('فاضي = ببلاش'), span2: true })}
            ${selectField(`l-cur-${type}`, 'العملة', currency(), [['EUR', 'EUR €'], ['USD', 'USD $'], ['EGP', 'EGP ج.م']])}
            ${textField(`l-s1-${type}`, 'موقع 1', '')}
            ${textField(`l-s2-${type}`, 'موقع 2', '')}
            ${textField(`l-s3-${type}`, 'موقع 3', '')}
          </div>`
        : type === 'boat'
          ? textField(`l-name-${type}`, 'اسم المركب', '', { span2: true })
          : textField(`l-name-${type}`, 'الاسم', '', { span2: true });

    return `<h2 class="section">${label}</h2>
      <div class="card">
        ${items
          .map(
            (i) => `<div class="staff-row">
            <div class="staff-main">
              <div class="staff-name">${esc(type === 'hotel' ? i.nameEn || i.name : i.name)}${
                type !== 'hotel' && i.nameEn && type !== 'boat' ? `<span class="staff-en" dir="ltr">${esc(i.nameEn)}</span>` : ''
              }${i.active === false ? ' <span class="chip">موقوف</span>' : ''}${i.fromBooking ? ' <span class="chip">من حجز</span>' : ''}</div>
              <div class="staff-role">${
                type === 'trip'
                  ? `<button class="link" data-trip-prices="${esc(i.id)}">${esc(
                      `${i.price != null && i.price !== '' ? `كبير ${money(i.price, i.currency || currency())}` : 'بدون سعر'}${
                        i.priceChild != null && i.priceChild !== '' ? ` · طفل ${money(i.priceChild, i.currency || currency())}` : ''
                      }${
                        i.priceInfant != null && i.priceInfant !== '' ? ` · رضيع ${money(i.priceInfant, i.currency || currency())}` : ''
                      } · ${(i.sites || []).filter(Boolean).join(' · ') || 'بدون مواقع'}`,
                    )}</button>`
                  : ''
              }</div>
            </div>
            <div class="staff-actions">${
              i.active === false
                ? `<button class="chip-btn" data-list-on="${esc(i.id)}">رجّعه</button>`
                : `<button class="chip-btn danger" data-list-off="${esc(i.id)}">إيقاف</button>`
            }${type === 'trip' || type === 'boat' || type === 'hotel' ? `<button class="chip-btn danger" data-list-del="${esc(i.id)}">حذف</button>` : ''}</div>
          </div>`,
          )
          .join('') || '<div class="empty">مفيش حاجة لسه</div>'}
      </div>
      <div class="card form">
        ${addForm}
        <button class="primary" data-list-add="${type}">＋ أضف</button>
      </div>`;
  };

  page(
    `<h2 class="section">القوائم</h2>
    ${LIST_TYPES.map(section).join('')}
    <p class="hint">البائع بيختار من القوايم دي بس ومش بيضيف فيها. لو وقفت حاجة، بتختفي من الاختيار وكل التكتات القديمة بتفضل زي ما هي.</p>`,
    { active: '', back: '#/home' },
  );

  // Bound once, not once per render: a handler added on every render fires once
  // per render, so one tap on حذف raised as many confirmations as the screen had
  // been opened — he had to press OK again and again before the hotel went.
  if (!listsBound) {
    listsBound = true;
  on($('#app'), 'click', '[data-list-off]', async (e, t) => {
    const item = state.lists.find((l) => l.id === t.dataset.listOff);
    if (!item) return;
    await store.patch('list', item.id, { active: false });
    await logEvent(`وقف ${LIST_NOUN[item.type] || ''} ${item.nameEn || item.name}`, { kind: 'list', targetId: item.id });
    await reload();
    syncNow();
    toast('اتوقف');
    renderLists();
  });
  on($('#app'), 'click', '[data-list-on]', async (e, t) => {
    const item = state.lists.find((l) => l.id === t.dataset.listOn);
    if (!item) return;
    await store.patch('list', item.id, { active: true });
    await logEvent(`رجّع ${LIST_NOUN[item.type] || ''} ${item.nameEn || item.name}`, { kind: 'list', targetId: item.id });
    await reload();
    syncNow();
    toast('رجع');
    renderLists();
  });

  on($('#app'), 'click', '[data-list-del]', async (e, t) => {
    const item = state.lists.find((l) => l.id === t.dataset.listDel);
    if (!item) return;
    // A hotel is only a name written on a ticket, never a link to this record,
    // so deleting it cannot break an old ticket, the day sheet, the boat list
    // or a report: those keep the name they were given. It leaves the list and
    // the picker, and the record stays behind as a tombstone so an old ticket
    // cannot quietly put it back. A new ticket may still be typed with the same
    // name, and that ticket keeps it; the picker stays clean.
    if (item.type === 'hotel') {
      // One tap and it is gone, no dialog to press twice. A hotel that carries
      // tickets is not his to delete — the tickets, the day sheet and the
      // reports hold its name — so that one gets a plain answer, not a question.
      const used = state.bookings.filter(
        (b) => String(b.hotel || '').trim().toLowerCase() === String(item.name || '').trim().toLowerCase(),
      ).length;
      const shown = item.nameEn || item.name;
      if (used) {
        toast(`«${shown}» عليه ${used} ${used === 1 ? 'تكت' : 'تكتات'} — مش هينفع يتحذف`, 'err');
        return;
      }
      // A confirmation here too. «حذف» sits one thumb-width from «إيقاف» on the
      // same row, and a hotel that goes takes its name out of the picker for
      // every seller without a word.
      const goH = await askOk({
        title: `تحذف الفندق؟`,
        body: `${shown} — مش هيرجع في القايمة. التكتات القديمة بتحتفظ باسمه.`,
        ok: 'احذفه',
      });
      if (!goH) return;
      await store.remove(item.id);
      await logEvent(`حذف فندق ${shown}`, { kind: 'list', targetId: item.id });
      await reload();
      syncNow();
      toast(`«${shown}» اتشال`);
      renderLists();
      return;
    }
    // A trip a booking or a schedule entry still points at is not his to
    // delete: say how many, and where, so he can clear them first.
    // A trip is referenced by its name, a boat by its name too, and the paper
    // and the schedule both carry those names.
    const field = item.type === 'boat' ? 'boatName' : 'tripName';
    const bookings = state.bookings.filter((b) => b[field] === item.name);
    const entries = state.schedule.filter((s) => s[field] === item.name);
    if (bookings.length || entries.length) {
      // The numbers go through the dictionary like every other count: this line
      // used to say «it has 5 حجوزات» on an English screen.
      const bits = [];
      if (bookings.length) bits.push(countPhrase(bookings.length, 'booking'));
      if (entries.length) bits.push(countPhrase(entries.length, 'entry'));
      const en = getLang() === 'en';
      // Built here rather than through t(): in this handler `t` is the element
      // that was tapped, and calling it as a translator killed the tap.
      const msg = en
        ? `Cannot delete "${item.name}" — it has ${bits.join(' and ')}. Remove them first.`
        : `مش هينفع تحذف «${item.name}» — عليه ${bits.join(' و ')}. شيلهم الأول.`;
      toast(msg, 'err');
      return;
    }
    const go = await askOk({
      title: getLang() === 'en'
        ? item.type === 'boat'
          ? 'Delete the boat?'
          : 'Delete the trip?'
        : item.type === 'boat'
          ? 'تحذف المركب؟'
          : 'تحذف الرحلة؟',
      body: `${item.name} — مش هيرجع تاني.`,
      ok: 'احذفه',
    });
    if (!go) return;
    await store.remove(item.id);
    await logEvent(`حذف ${LIST_NOUN[item.type] || ''} ${item.name}`, { kind: 'list', targetId: item.id });
    await reload();
    syncNow();
    toast('اتحذفت');
    renderLists();
  });
  }

  for (const b of document.querySelectorAll('[data-trip-prices]')) {
    b.onclick = () => {
      const item = state.lists.find((l) => l.id === b.dataset.tripPrices);
      if (!item || !isManager()) return;
      tripPricesSheet(item, () => renderLists());
    };
  }

  for (const [type] of LIST_TYPES) {
    const btn = document.querySelector(`[data-list-add="${type}"]`);
    if (!btn) continue;
    btn.onclick = async () => {
      const name = String(document.querySelector(`[name="l-name-${type}"]`).value || '').trim();
      if (!name) return toast('اكتب الاسم', 'err');
      const rec = { id: listId(type, name), type, name, active: true, createdAt: new Date().toISOString() };
      if (type === 'trip') {
        const price = String(document.querySelector(`[name="l-price-${type}"]`).value || '').trim();
        rec.price = price === '' ? null : Number(price);
        const child = String(document.querySelector(`[name="l-price-child-${type}"]`).value || '').trim();
        rec.priceChild = child === '' ? null : Number(child);
        const infant = String(document.querySelector(`[name="l-price-infant-${type}"]`).value || '').trim();
        rec.priceInfant = infant === '' ? null : Number(infant);
        rec.currency = document.querySelector(`[name="l-cur-${type}"]`).value;
        rec.slots = ['AM', 'PM'];
        rec.sites = ['1', '2', '3'].map((n) => String(document.querySelector(`[name="l-s${n}-${type}"]`).value || '').trim());
      }
      await store.put('list', rec, rec.id, { revive: true });
      await logEvent(`ضاف ${LIST_NOUN[type] || ''} ${name}`, { kind: 'list', targetId: rec.id });
      await reload();
      syncNow();
      toast('اتضاف');
      renderLists();
    };
  }
}

// --- the log ----------------------------------------------------------
//
// One line for every change to a booking or to the lists, with the person who
// made it and the time. It is a record of its own (kind 'log'), so it travels
// with the data and it is in the backup. Nothing here is editable and nothing
// is deleted except old lines falling off the end.
const LOG_MAX = 800;

async function logEvent(text, extra = {}) {
  try {
    const acc = state.account || {};
    await store.put('log', {
      id: uid(),
      at: new Date().toISOString(),
      byId: acc.id || '',
      byName: acc.name || '',
      role: acc.role || '',
      text: String(text || '').slice(0, 300),
      ...extra,
    });
    if (state.logs.length > LOG_MAX) {
      const old = state.logs.slice(LOG_MAX - 20).map((r) => r.id);
      await store.drop(old);
    }
    state.logs.unshift({ at: new Date().toISOString(), byName: acc.name || '', text: String(text || '').slice(0, 300), ...extra, id: 'tmp' });
  } catch (e) {
    // The log never blocks the thing it is describing.
  }
}

// The same words everywhere, so two lines about the same act read alike.
const logWho = (b) => (b ? `${b.firstName || ''} ${b.lastName || ''}`.trim() || b.serial || '—' : '—');
const logMoney = (b) => (b && b.price != null ? money(b.price, b.currency || currency()) : '—');

// The log is written once, in the language the app was in at the time, and read
// later in whatever language it is in then. Only the app's own words are
// translated back: a guest's name, a reason the man typed and an amount stay
// exactly as they were written. Anything the app did not write is left alone.
const LOG_HEAD = [
  ['رفض طلب تعديل السعر في تكت', 'Refused the price change on the ticket of'],
  ['رفض طلب إلغاء حجز', 'Refused the cancellation request for'],
  ['طلب إلغاء حجز', 'Cancellation requested for'],
  ['اتلغى شطب الباقي', 'Undid the written-off balance'],
  ['راجع رقم الباسبور من الباسبور', 'Checked the passport number against the passport'],
  ['شال علامة «مجاش» عن', 'Cleared the no-show mark from'],
  ['قفل يوم كل البائعين', 'Closed the day for every seller'],
  ['قفل يومه', 'Closed his own day'],
  ['فك قفل الرقم السري عن', 'Unlocked the PIN of'],
  ['وقف حساب', 'Suspended the account of'],
  ['رجّع حساب', 'Restored the account of'],
  ['ضاف حساب', 'Added the account of'],
  ['حذف فندق', 'Deleted the hotel'],
  ['حذف', 'Deleted'],
  ['ضاف', 'Added'],
  ['وقف', 'Stopped'],
  ['رجّع نسخة احتياطية', 'Restored a backup'],
  ['رجّع', 'Returned'],
  ['شال من الجدول', 'Removed from the schedule'],
  ['شال', 'Removed'],
  ['سجّل صعود', 'Recorded the boarding of'],
  ['سجّل إن', 'Recorded that'],
  ['سجّل', 'Recorded'],
  ['عدّل تكت', 'Edited the ticket of'],
  ['عمل حجز', 'Made the booking of'],
  ['لغى حجز', 'Cancelled the booking of'],
  ['محاولة إضافة', 'Tried to add'],
  ['تحصيل', 'Collected'],
  ['اتظبط رقم', 'Renumbered'],
];
const LOG_ANY = [
  ['للضيف — إلغاء', 'to the guest — cancelling'],
  ['اترجعت للضيف', 'returned to the guest'],
  ['فضلت مع السنتر', 'kept by the centre'],
  ['اتحولت لتكت تاني', 'moved to another ticket'],
  ['بقى معاه باسبور', 'now has a passport'],
  ['تكت كان برقم مؤقت — الأرقام الحقيقية وصلت', 'tickets that had a temporary number — the real numbers arrived'],
  ['الفلوس:', 'Money:'],
  ['مرفوضة', 'refused'],
  ['(مساعد المدير)', '(assistant manager)'],
  ['(مدير)', '(manager)'],
  ['(بائع)', '(seller)'],
  ['(مساعد)', '(assistant)'],
  // The balance on a collection line: «Collected EGP 700 — الباقي EGP 0» left
  // one Arabic word in the middle of an English sentence.
  ['الباقي', 'balance'],
];
// Words that sit inside a log line as a value rather than as its head: the noun a
// list item is, whether a guest is a child, and the two halves of the day-close
// sentence. They are swapped before the line is looked up, so the pattern that
// follows sees English and the value keeps its place.
const LOG_WORDS = [
  ['قفل يوم كل البائعين', 'Closed the day for every seller'],
  ['قفل يومه', 'Closed his own day'],
  ['مركب', 'boat'],
  ['رحلة', 'trip'],
  ['فندق', 'hotel'],
  ['طفل', 'child'],
  ['كبير', 'adult'],
  ['رضيع', 'infant'],
];
const logWord = (s) =>
  LOG_WORDS.reduce(
    (out, [ar, en]) => out.replace(new RegExp('(^|[\\s·(])' + ar + '(?=[\\s·)—]|$)', 'g'), (m, pre) => pre + en),
    s,
  );

// Words that survive the sentence patterns because the app wrote them as a value:
// the plural a count carries and the role in brackets. Longest first, so «تكتات»
// is not eaten by «تكت».
const LOG_TAIL = [
  ['تكتات', 'tickets'],
  ['تكت', 'ticket'],
];

function logText(raw) {
  const s = String(raw || '');
  if (getLang() !== 'en') return s;
  // The table first: a line the app wrote from one of its patterns comes back
  // whole, with the guest's name and the amount where they were. The two
  // hand-written tables after it are the fallback, so a line written before the
  // pattern existed still reads in English.
  const swapped = logWord(s);
  let out = t(swapped);
  if (out === swapped) {
    for (const [ar, en] of LOG_HEAD) {
      if (out.startsWith(ar)) {
        out = en + out.slice(ar.length);
        break;
      }
    }
  }
  // What is still Arabic is a value the app itself wrote: the reason a seller
  // picked, the noun of a list item. Each piece of the sentence is asked for on
  // its own, so a reason comes back in English and a name the man typed stays
  // exactly as he typed it.
  out = out
    .split(' — ')
    .map((piece) => t(piece))
    .join(' — ');
  for (const [ar, en] of LOG_TAIL) out = out.split(ar).join(en);
  for (const [ar, en] of LOG_ANY) out = out.split(ar).join(en);
  return out.replace(/ج\.م/g, 'EGP');
}

function renderLog() {
  if (!isManager()) return goHome();
  const rows = state.logs.slice(0, 300);
  const groups = [];
  for (const r of rows) {
    const day = dayOf(r.at);
    let g = groups[groups.length - 1];
    if (!g || g.day !== day) {
      g = { day, rows: [] };
      groups.push(g);
    }
    g.rows.push(r);
  }
  page(
    `<h2 class="section">${esc(t('السجل'))}</h2>
    <div class="hint">${esc(t('كل تعديل أو حذف، مين عمله وامتى. الأحدث فوق.'))}</div>
    ${
      groups
        .map(
          (g) => `<div class="card log-day">
      <div class="log-date">${esc(fmtDate(g.day))}</div>
      ${g.rows
        .map(
          (r) => `<div class="log-row">
        <span class="log-time" dir="ltr">${esc(fmtTime(r.at))}</span>
        <span class="log-body"><b>${esc(r.byName || '—')}</b> ${esc(logText(r.text))}</span>
      </div>`,
        )
        .join('')}
    </div>`,
        )
        .join('') || `<div class="empty">${esc(t('مفيش حاجة اتسجلت لسه'))}</div>`
    }`,
    { active: 'manager', back: '#/manager' },
  );
}

// --- what each seller did ---------------------------------------------
//
// One line per person for a range he picks, counting the bookings that were
// made in that range (the day the booking was taken, not the day of the trip)
// and the money that came in with them. Read-only: nothing here changes a
// booking.
function srRange() {
  const to = state.srTo || todayISO();
  const from = state.srFrom || thisMonth() + '-01';
  return { from, to };
}

function renderSellerReport() {
  if (!isManager()) return goHome();
  const { from, to } = srRange();
  // Counts are the trips that happen in the range (trip date), the money is
  // what came in during the range (received date). The same two bases as the
  // sales report, so the two read the same numbers for the same days.
  const inRange = state.bookings.filter((b) => b.tripDate >= from && b.tripDate <= to);
  const people = new Map();
  for (const a of state.accounts) {
    if (a.role !== 'seller' && a.role !== 'assistant') continue;
    people.set(a.id, { id: a.id, name: a.name, role: a.role, rows: [], cancelled: 0 });
  }
  for (const b of inRange) {
    const k = b.sellerId || 'unknown';
    if (!people.has(k)) people.set(k, { id: k, name: b.sellerName || '—', role: '', rows: [], cancelled: 0 });
    const p = people.get(k);
    if (b.cancelled) p.cancelled += 1;
    else p.rows.push(b);
  }
  // A seller with nothing in the range still gets a line: an empty row is the
  // answer to "what did he do this month", not a name that quietly disappears.
  const list = [...people.values()]
    .filter((p) => p.rows.length || p.cancelled || p.role === 'seller' || p.role === 'assistant')
    .sort((a, b) => b.rows.length - a.rows.length || String(a.name).localeCompare(String(b.name)));
  const live = inRange.filter((b) => !b.cancelled);
  const booked = live.length;
  const guests = sum(live, (b) => Number(b.pax || 1) + Number(b.infants || 0));

  page(
    `<h2 class="section">${esc(t('تقرير البائعين'))}</h2>
    <div class="card form">
      <label>${esc(t('من'))}<input type="date" id="sr-from" value="${esc(from)}"></label>
      <label>${esc(t('إلى'))}<input type="date" id="sr-to" value="${esc(to)}"></label>
      <div class="hint">${esc(t('الحجوزات والضيوف بتاريخ الرحلة. الفلوس بتاريخ الاستلام — اللي اتدفع في الفترة دي، حتى لو التكت لرحلة يوم تاني. الحجز الملغي مش محسوب.'))}</div>
    </div>
    <div class="stat-grid">
      <div class="stat">${statCard(booked, 'booking')}</div>
      <div class="stat">${statCard(guests, 'guest')}</div>
      ${showMoney() ? `<div class="stat rev money"><b>${esc(moneyLine(cashInRange(from, to, null)))}</b><span>${esc(t('محصّل'))}</span></div>` : ''}
    </div>
    <h2 class="section">${esc(t('لكل بائع'))}</h2>
    <div class="table-wrap"><table class="mini money-table"><thead><tr><th>${esc(t('البائع'))}</th><th>${esc(t('حجوزات'))}</th><th>${esc(t('محصّل'))}</th><th>${esc(t('الباقي'))}</th></tr></thead><tbody>
      ${
        list
          .map(
            (p) =>
              `<tr><td dir="auto">${esc(p.name)}${
                p.cancelled ? ` <span class="chip">${esc(t('ملغي'))} ${p.cancelled}</span>` : ''
              }</td><td dir="auto">${p.rows.length}</td><td dir="auto" class="money-cell">${esc(moneyLine(cashInRange(from, to, p.id || null)))}</td><td dir="auto" class="money-cell">${moneyCell(dueOf(p.rows.filter((b) => !b.writtenOff)))}</td></tr>`,
          )
          .join('') || '<tr><td dir="auto" colspan="4">مفيش حجوزات في الفترة دي</td></tr>'
      }
    </tbody>
    <tfoot><tr><th>${esc(t('المجموع'))}</th><th>${booked}</th><th class="money-cell">${esc(moneyLine(cashInRange(from, to, null)))}</th><th class="money-cell">${moneyCell(dueOf(live.filter((b) => !b.writtenOff)))}</th></tr></tfoot>
    </table></div>
    <div class="hint">${esc(t('محصّل'))} ${esc(moneyLine(cashInRange(from, to, null)))} · ${esc(t('إجمالي'))} ${esc(moneyTotals(live, 'price'))}</div>
    <p class="hint">${esc(t('قراءة بس — مفيش حجز بيتغير من هنا.'))}</p>`,
    { active: 'manager', back: '#/manager' },
  );

  const redo = () => {
    state.srFrom = $('#sr-from').value || from;
    state.srTo = $('#sr-to').value || to;
    renderSellerReport();
  };
  $('#sr-from').onchange = redo;
  $('#sr-to').onchange = redo;
}

// --- who brought the guests, what sold -------------------------------
//
// Money that came in today. Two parts, because they are two different things:
// what was collected on any ticket today (a balance from last week included),
// and what a ticket written today was paid at the desk. The trip-date figure
// above stays what it is, so both readings are on the card and neither hides
// the other.
// What came in, what went back, and what stayed, for one set of tickets. The
// three are printed together so a refund can never look like a missing sale.
// Money that went back is a row in the ledger, whatever wrote it: a
// cancellation refund, a price approval, or anything added later. Reading the
// cancellations alone left the price refund off this figure, while the drawer
// and the net — which do read the ledger — counted it, so the day close, the
// saved close and the sales report all disagreed with the cash on the same
// sheet. A phone whose ledger has no refund rows yet still reads the
// cancellations, so an older record keeps printing what it always printed.
function refundTotals(rows, onlyDay = '', sellerId = null) {
  const map = new Map();
  const add = (cur, amount) => {
    const row = map.get(cur) || { total: 0, count: 0 };
    row.total += Number(amount || 0);
    row.count += 1;
    map.set(cur, row);
  };
  const days = new Set();
  if (onlyDay) days.add(String(onlyDay).slice(0, 10));
  for (const b of rows || []) {
    const d = b && b.tripDate;
    if (d) days.add(String(d).slice(0, 10));
  }
  const ledger = Array.isArray(state.payments) ? state.payments : [];
  const back = ledger.filter((p) => {
    if (!p || !p.refund) return false;
    const day = String(p.day || String(p.at || '').slice(0, 10)).slice(0, 10);
    if (!days.has(day)) return false;
    // A seller's own close is his drawer: another seller's refund on the same
    // day is not his figure, and showing it beside his own zero cancellations
    // read as one broken number next to another.
    if (!sellerId) return true;
    const owner = (state.bookings.find((x) => x.id === p.bookingId) || {}).sellerId || p.sellerId || '';
    return owner === sellerId;
  });
  if (back.length) {
    for (const p of back) add(p.currency || currency(), Math.abs(Number(p.amount || 0)));
  } else {
    for (const b of rows || []) {
      if (!b.cancelled || b.cancelled.money !== 'refunded') continue;
      add(b.cancelled.moneyCurrency || b.currency || currency(), Number(b.cancelled.moneyAmount || 0));
    }
  }
  return [...map.entries()].map(([cur, v]) => ({ cur, total: Math.round(v.total * 100) / 100, count: v.count })).sort(byCur);
}
function moneyLine(list, empty = money(0, currency())) {
  return list.length ? list.map((r) => money(r.total, r.cur)).join(' · ') : empty;
}
// The three figures on two lines, each label with its own money, and no figure
// ever broken across a line: one line for what came in, one for what went back
// and what stayed.
function moneySummary(rows) {
  const paid = cashIn(rows, 'amountPaid').map((r) => ({ cur: r.cur, total: r.total }));
  const back = refundTotals(rows);
  const net = netTotals(rows);
  const fig = (list) => (list.length ? list.map((r) => `<span class="ml-fig">${esc(money(r.total, r.cur))}</span>`).join(' · ') : `<span class="ml-fig">${esc(money(0, currency()))}</span>`);
  // Label on the right, money on the left, each figure unbroken: the Arabic
  // label and the Latin money are two separate runs, so neither one flips.
  const row = (label, moneyHtml) => `<span class="ml-row"><span class="ml-lb">${esc(label)}</span><span class="ml-figs" dir="ltr">${moneyHtml}</span></span>`;
  // One figure per currency, like رجع and الصافي: two €15 surpluses are €30.
  const overMap = new Map();
  for (const r of overOf(rows)) {
    if (!(Number(r.amountPaid) > 0)) continue;
    const cur = r.currency || currency();
    overMap.set(cur, Math.round(((overMap.get(cur) || 0) + Number(r.amountPaid)) * 100) / 100);
  }
  const over = [...overMap.entries()].map(([cur, total]) => ({ cur, total })).sort(byCur);
  return `<p class="hint money-line">${row(t('رجع'), fig(back))}${row(t('الصافي'), fig(net))}${over.length ? row(t('زيادة'), fig(over)) : ''}</p>`;
}
// تقرير مبيعات is a sales report. The only cash figures it carries are the
// refund, named as cash so it can never be read as part of إيراد الرحلات, and
// the surplus that explains why الباقي is not simply price minus paid. الصافي
// lives on the cash screens — تقفيل اليوم — where the drawer is.
function reportCashNote(rows) {
  const back = refundTotals(rows);
  const overMap = new Map();
  for (const r of overOf(rows)) {
    if (!(Number(r.amountPaid) > 0)) continue;
    const cur = r.currency || currency();
    overMap.set(cur, Math.round(((overMap.get(cur) || 0) + Number(r.amountPaid)) * 100) / 100);
  }
  const over = [...overMap.entries()].map(([cur, total]) => ({ cur, total })).sort(byCur);
  const bits = [];
  if (back.length) bits.push(`<span class="nw">${esc(t('رجع'))} (${esc(t('نقدي'))}) ${esc(moneyLine(back))}</span>`);
  if (over.length) bits.push(`<span class="nw">${esc(t('زيادة'))} ${esc(moneyLine(over))}</span>`);
  return bits.length ? `<p class="hint money-note">${bits.join(' · ')}</p>` : '';
}
function netTotals(rows) {
  const paid = cashIn(rows, 'amountPaid').map((r) => ({ cur: r.cur, total: r.total }));
  const back = refundTotals(rows);
  const curs = [...new Set([...paid.map((r) => r.cur), ...back.map((r) => r.cur)])];
  return curs
    .map((cur) => ({
      cur,
      total: Math.round(((paid.find((r) => r.cur === cur) || { total: 0 }).total - (back.find((r) => r.cur === cur) || { total: 0 }).total) * 100) / 100,
    }))
    .filter((r) => r.total !== 0);
}
function cashToday(sellerId) {
  return cashOn(todayISO(), sellerId);
}

// The drawer for ANY day, on the received date: money that moved that day,
// whatever day the trip is. «تقفيل اليوم» and the reports read this, so a
// remainder paid on trip day lands in the day it was paid — the day the cash
// went into the box.
function cashOn(day, sellerId) {
  const by = new Map();
  // old is money that came in on this day for a trip on another day: it is in
  // the drawer, so it is in the total, and it is named separately so nobody
  // thinks the trip figures above already carry it.
  const add = (cur, v, old) => {
    const row = by.get(cur) || { cur, total: 0, old: 0 };
    row.total = Math.round((row.total + v) * 100) / 100;
    if (old) row.old = Math.round((row.old + v) * 100) / 100;
    by.set(cur, row);
  };
  const byBooking = new Map(state.bookings.map((b) => [b.id, b]));
  const recorded = new Map();
  for (const pay of state.payments || []) {
    if (!pay || !pay.bookingId) continue;
    recorded.set(pay.bookingId, Math.round(((recorded.get(pay.bookingId) || 0) + Number(pay.amount || 0)) * 100) / 100);
  }
  // 1. Every collection stamped with this day, on any ticket, old or new. The
  //    money is the money: it went into the box on this date, whatever day the
  //    boat sails and whatever day the ticket was written.
  for (const pay of state.payments || []) {
    if (!pay || !pay.bookingId) continue;
    if (dayOf(pay.at) !== day) continue;
    const bk = byBooking.get(pay.bookingId);
    if (!bk) continue;
    if (sellerId && bk.sellerId !== sellerId) continue;
    add(pay.currency || bk.currency || currency(), Number(pay.amount || 0), bk.tripDate !== day);
  }
  // 2. What was handed over at the desk when the ticket was written on this day.
  //    That money has no collection row of its own, so it is read off the
  //    ticket — less every collection already recorded against it, or the same
  //    euros would be in the drawer twice.
  for (const b of state.bookings) {
    if (dayOf(b.createdAt) !== day) continue;
    if (sellerId && b.sellerId !== sellerId) continue;
    const base = Math.round((Number(b.amountPaid || 0) - (recorded.get(b.id) || 0)) * 100) / 100;
    if (base > 0) add(b.currency || currency(), base, b.tripDate !== day);
  }
  return [...by.values()].filter((r) => r.total > 0).sort(byCur);
}

// Everything that came in across a range of days, per currency. The reports use
// this instead of adding up what the tickets say they were paid: a ticket sold
// on the 21st for a trip on the 23rd brought its money on the 21st, and the
// report for the 23rd must not claim it.
function cashInRange(from, to, sellerId) {
  const by = new Map();
  if (!from || !to || from > to) return [];
  let d = from;
  let guard = 0;
  while (d <= to && guard++ < 400) {
    for (const row of cashOn(d, sellerId)) {
      const cur = row.cur;
      by.set(cur, Math.round(((by.get(cur) || 0) + Number(row.total || 0)) * 100) / 100);
    }
    const next = new Date(new Date(d + 'T00:00:00').getTime() + 86400000);
    d = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
  }
  return [...by.entries()].filter(([, v]) => v !== 0).map(([cur, total]) => ({ cur, total })).sort(byCur);
}

// --- a ticket's own history ----------------------------------------------
// Every change the app makes to a booking is written to the log with who did
// it and when. This is that log, for one ticket, in one place. The manager
// sees every entry; a seller sees the history of his own tickets, not another
// seller's.
function bookingHistory(bk) {
  if (!bk) return [];
  return state.logs
    .filter((l) => l.targetId === bk.id)
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

function historyBlock(bk) {
  if (!isManager() && !isAssistant() && bk.sellerId !== (state.account && state.account.id)) return '';
  const rows = bookingHistory(bk);
  return `<h2 class="section">${esc(t('تاريخ التكت'))}</h2>
    <div class="card hist">
      ${
        rows.length
          ? rows
              .map(
                (l) => `<div class="hist-row">
                  <span class="hist-text">${esc(logText(l.text))}</span>
                  <span class="hist-who">${esc(l.byName || '—')} · ${esc(histStamp(l.at))}</span>
                </div>`,
              )
              .join('')
          : `<div class="empty">${esc(t('مفيش تغييرات على التكت ده'))}</div>`
      }
    </div>`;
}

// 18/12 14:20 — the way he reads a date and a time, not an ISO stamp.
function histStamp(at) {
  const d = new Date(String(at || ''));
  if (isNaN(d.getTime())) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd}/${mm} ${hh}:${mi}`;
}

// Taking money on a saved ticket: the seller on his own, the manager on any.
// A cancelled ticket takes nothing, and a ticket with nothing left to pay has
// no button at all.
function canCollect(b) {
  // A written-off balance is closed: taking money against it would put cash in
  // the drawer for a debt the centre already decided to drop.
  return !!b && !b.cancelled && !b.writtenOff && dueOfBooking(b) > 0.004 && (isManager() || canEdit(b));
}

function collectSheet(bk) {
  // Taking money is a write: it asks the same question the button asks, so a
  // future screen cannot open it for a role that may not collect.
  if (!canCollect(bk)) return;
  const due = dueOfBooking(bk);
  const cur = bk.currency || currency();
  const s = sheet(`<div class="pad form">
    <h3>${esc(t('تحصيل'))}</h3>
    <p class="hint">${esc(t('الباقي على التكت'))} ${esc(money(due, cur))} — ${esc(t('السعر'))} ${esc(money(bk.price, cur))} · ${esc(t('المدفوع'))} ${esc(money(bk.amountPaid, cur))}</p>
    <label>${esc(t('المبلغ المحصّل'))} <span class="muted">(${esc(cur)})</span>
      <input id="col-amount" type="number" inputmode="decimal" step="0.01" min="0" dir="ltr" autocomplete="off">
    </label>
    <div class="field-block"><span class="lbl-row">طريقة الدفع</span>
      <div class="seg s3" id="col-method">
        ${PAY_METHODS.map(([k, label], i) => `<button type="button" class="seg-item${i === 0 ? ' on' : ''}" data-method="${esc(k)}">${esc(label)}</button>`).join('')}
      </div>
    </div>
    <button class="primary" id="col-go" type="button">${esc(t('سجّل التحصيل'))}</button>
    <button class="ghost" type="button" data-close>${esc(t('رجوع'))}</button>
  </div>`);
  const input = s.el.querySelector('#col-amount');
  setTimeout(() => input.focus(), 120);
  let method = (PAY_METHODS[0] || ['cash'])[0];
  s.el.querySelectorAll('[data-method]').forEach((b) => {
    b.onclick = () => {
      method = b.dataset.method;
      s.el.querySelectorAll('[data-method]').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  s.el.querySelector('#col-go').onclick = async () => {
    if (await licenceLock('التحصيل مقفول')) return;
    const amount = Math.round(Number(String(input.value || '').replace(',', '.')) * 100) / 100;
    if (!isFinite(amount) || amount <= 0) return toast(t('اكتب مبلغ أكبر من صفر'), 'err');
    if (amount > due + 0.004) return toast(`${t('المبلغ أكبر من الباقي')} (${money(due, cur)})`, 'err');
    const left = Math.max(0, Math.round((Number(bk.price || 0) - Number(bk.amountPaid || 0) - amount) * 100) / 100);
    // Its own record, with its own id: two phones collecting at the same time
    // write two rows and both are kept. The booking itself is not touched, so
    // nothing here can overwrite a payment made somewhere else.
    await store.put('payment', {
      id: uid(),
      bookingId: bk.id,
      serial: bk.serial || '',
      amount,
      currency: cur,
      at: new Date().toISOString(),
      byId: (state.account && state.account.id) || '',
      byName: (state.account && state.account.name) || '',
      day: todayISO(),
      method,
    });
    await logEvent(`تحصيل ${money(amount, cur)} — الباقي ${money(left, cur)}`, {
      kind: 'booking',
      targetId: bk.id,
      collected: amount,
      balanceAfter: left,
    });
    await reload();
    syncNow();
    s.close();
    toast(t('اتسجل التحصيل'));
    renderBooking(bk.id);
  };
}

// --- what is still owed, before he closes the day -------------------------
// One list of every ticket with a balance on it, newest trip first, and the
// total at the top. A seller sees his own tickets only, like everywhere else.
function dueOfBooking(b) {
  return Number(b.price || 0) - Number(b.amountPaid || 0);
}

function owedBookings() {
  return visibleBookings()
    .filter((b) => !b.cancelled && !b.writtenOff && dueOfBooking(b) > 0.004)
    .sort((a, b) => String(b.tripDate || '').localeCompare(String(a.tripDate || '')) || String(b.serial || '').localeCompare(String(a.serial || '')));
}

function renderOwed() {
  if (!state.account) return goHome();
  // The reception desk is where the balances are collected, so the assistant
  // reads this list too: it is the screen his التحصيل card opens. A seller still
  // sees his own tickets only (visibleBookings), and anyone else goes home.
  if (!(isSeller() || isManager() || isAssistant())) return goHome();
  const rows = owedBookings();
  const totals = new Map();
  for (const b of rows) {
    const cur = b.currency || currency();
    totals.set(cur, (totals.get(cur) || 0) + dueOfBooking(b));
  }
  const totalLine = [...totals.entries()].map(([cur, v]) => money(v, cur)).join(' · ');
  // How old the debt is, because a balance from last week is not the same
  // problem as one from today: three days he will still collect it, a week he
  // has to chase, older than that it is a decision, not a reminder.
  const ageOf = (b) => {
    const d = new Date(String(b.tripDate || '') + 'T00:00:00');
    if (isNaN(d.getTime())) return 0;
    return Math.max(0, Math.round((new Date(todayISO() + 'T00:00:00') - d) / 86400000));
  };
  const BUCKETS = [
    { key: 'd3', label: 'آخر ٣ أيام', test: (n) => n <= 3 },
    { key: 'w1', label: 'أسبوع', test: (n) => n > 3 && n <= 7 },
    { key: 'old', label: 'أقدم', test: (n) => n > 7 },
  ];
  const groups = BUCKETS.map((g) => {
    const mine = rows.filter((b) => g.test(ageOf(b)));
    const by = new Map();
    for (const b of mine) {
      const cur = b.currency || currency();
      by.set(cur, Math.round(((by.get(cur) || 0) + dueOfBooking(b)) * 100) / 100);
    }
    return { ...g, rows: mine, line: [...by.entries()].map(([cur, v]) => money(v, cur)).join(' · ') };
  }).filter((g) => g.rows.length);
  const writtenOff = visibleBookings().filter((b) => b.writtenOff);
  // The row keeps the app's own row layout, and the write-off chip rides inside
  // it the way the cancellation answers already do.
  const rowHtml = (b) => `<a class="row stack" href="#/booking/${esc(b.id)}">
      <span class="row-main">
        <span class="row-title">${esc(partyLabel(b))}</span>
        <span class="row-sub">${esc(b.tripName || '—')} · ${esc(fmtDate(b.tripDate))} · ${esc(arDigits(ageOf(b)))} ${esc(t('يوم'))}</span>
      </span>
      <span class="row-amount">${esc(money(dueOfBooking(b), b.currency))}</span>
      ${isManager() ? `<span class="row-cancel"><button class="chip-btn" type="button" data-wo="${esc(b.id)}">${esc(t('شطب'))}</button></span>` : ''}
    </a>`;
  page(
    `<h2 class="section">${esc(t('الباقي'))}</h2>
    <div class="card"><div class="list-total">${
      rows.length ? `${countPhrase(rows.length, 'booking')} · ${esc(t('الباقي'))} ${esc(totalLine)}` : esc(t('مفيش حد عليه باقي'))
    }</div>
    ${
      groups.length > 1
        ? `<div class="owed-ages">${groups
            .map((g) => `<span class="nw">${esc(t(g.label))}: ${esc(arDigits(g.rows.length))} · ${esc(g.line)}</span>`)
            .join('')}</div>`
        : ''
    }</div>
    ${
      groups.length
        ? groups
            .map(
              (g) => `<h2 class="section">${esc(t(g.label))} — ${esc(g.line)}</h2>
      <div class="card list">${g.rows.map(rowHtml).join('')}</div>`,
            )
            .join('')
        : ''
    }
    ${
      writtenOff.length
        ? `<h2 class="section">${esc(t('مشطوب'))}</h2>
      <div class="card list">${writtenOff
        .map(
          (b) => `<a class="row stack" href="#/booking/${esc(b.id)}">
        <span class="row-main"><span class="row-title">${esc(partyLabel(b))}</span>
        <span class="row-sub">${esc(b.tripName || '—')} · ${esc(fmtDate(b.tripDate))} · ${esc((b.writtenOff && b.writtenOff.byName) || '—')}${
          isManager() && b.writtenOff && b.writtenOff.reason ? ' · ' + esc(b.writtenOff.reason) : ''
        }</span></span>
        <span class="row-amount${isManager() ? '' : ' cancelled'}">${esc(
          money((b.writtenOff && b.writtenOff.amount) || 0, (b.writtenOff && b.writtenOff.currency) || b.currency),
        )}</span>
      </a>`,
        )
        .join('')}</div>`
        : ''
    }`,
    { active: '', back: '#/home' },
  );
  document.querySelectorAll('[data-wo]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      writeOffSheet(state.bookings.find((b) => b.id === btn.dataset.wo));
    };
  });
}

// Writing off a balance is the manager's call and it is recorded, never erased:
// the ticket keeps the amount, the reason and who signed it off, and it leaves
// الباقي. A seller never sees the button.
function writeOffSheet(bk) {
  if (!bk || !isManager()) return;
  const due = dueOfBooking(bk);
  const cur = bk.currency || currency();
  const s = sheet(`<div class="pad form">
    <h3>${esc(t('شطب'))}</h3>
    <p class="hint">${esc(partyLabel(bk))} · ${esc(bk.tripName || '—')} · ${esc(money(due, cur))}</p>
    <label>${esc(t('السبب'))}<input id="wo-reason" type="text" autocomplete="off"></label>
    <button class="primary" id="wo-go" type="button">${esc(t('اشطب الباقي'))}</button>
    <button class="ghost" type="button" data-close>${esc(t('رجوع'))}</button>
  </div>`);
  s.el.querySelector('#wo-go').onclick = async () => {
    if (await licenceLock(t('الشطب مقفول'))) return;
    const reason = String((s.el.querySelector('#wo-reason') || {}).value || '').trim();
    if (!reason) return toast(t('اكتب سبب الشطب'), 'err');
    await patchBk(bk.id, {
      writtenOff: {
        at: stampLocal(),
        byId: (state.account && state.account.id) || '',
        byName: (state.account && state.account.name) || '',
        reason,
        amount: due,
        currency: cur,
      },
    });
    // The money is in the log because it happened; the reason is not, because
    // the seller reads his own ticket's history and the reason is the manager's
    // judgement about a guest. It lives on the ticket, where only the manager
    // sees it.
    await logEvent(`شطب الباقي ${money(due, cur)}`, { kind: 'booking', targetId: bk.id, writtenOff: due, reason });
    await reload();
    syncNow();
    s.close();
    toast(t('اتشطب'));
    renderOwed();
  };
}

// --- one search over every ticket, not just today's ----------------------
// A guest from three months back is found by name or by passport number. The
// list is the bookings already in memory, which is every ticket this device
// holds, filtered to what this account may see.
function renderSearch() {
  if (!state.account) return goHome();
  page(
    `<h2 class="section">${esc(t('دوّر على تكت'))}</h2>
    <div class="card form">
      <input id="q" type="search" dir="auto" autocomplete="off" placeholder="${esc(t('الاسم أو رقم الباسبور'))}">
      <p class="hint">${esc(t('بيدوّر في كل التكتات، مش في حجوزات النهارده بس'))}</p>
    </div>
    <div id="q-results"></div>`,
    { active: '', back: '#/home' },
  );
  const input = $('#q');
  const box = $('#q-results');
  const rowHtml = (b) => {
    // The name and the party size are two pieces, never one string: «+2» glued
    // to an Arabic name came out as the number sitting inside the name.
    const first = guestList(b)[0] || {};
    const name = [first.firstName, first.lastName].map((v) => String(v || '').trim()).filter(Boolean).join(' ') || '—';
    const pax = partySize(b);
    return `<a class="row stack" href="#/booking/${esc(b.id)}">
      <span class="row-main">
        <span class="row-title">${esc(name)}${b.cancelled ? ` <span class="chip st-chip off">${esc(t('ملغي'))}</span>` : ''}${
          pax > 1 ? ` <span class="chip nw" dir="ltr">+${esc(pax - 1)}</span>` : ''
        }</span>
        <span class="row-sub">${esc(fmtDate(b.tripDate))} · ${esc(b.tripName || '—')} · ${esc(boatPair(b.boatName) || b.boatName || '—')}</span>
      </span>
      <span class="row-amount">${esc(money(b.price, b.currency))}</span>
    </a>`;
  };
  // An empty search box is not an empty screen: a seller who opens it sees the
  // last tickets written, so he can tell at a glance that it works and reach one
  // he wrote this morning without typing a name.
  const recent = () =>
    visibleBookings()
      .slice()
      .sort((a, b) => String(b.createdAt || b.tripDate || '').localeCompare(String(a.createdAt || a.tripDate || '')))
      .slice(0, 12);
  const paint = () => {
    const q = normSearch(input.value);
    if (!q) {
      const rows = recent();
      box.innerHTML = rows.length
        ? `<p class="hint">${esc(t('آخر التكتات'))}</p><div class="card list">${rows.map(rowHtml).join('')}</div>`
        : `<div class="card"><div class="empty">${esc(t('لسه مفيش تكتات'))}</div></div>`;
      return;
    }
    const digits = String(input.value || '').replace(/[^0-9]/g, '');
    // A date typed any of the ways he writes one finds that day's tickets.
    const wanted = parseSearchDate(input.value);
    const rows = visibleBookings()
      .filter((b) => {
        if (wanted && String(b.tripDate || '') === wanted) return true;
        const names = [b.firstName, b.lastName, `${b.firstName || ''} ${b.lastName || ''}`, ...guestList(b).map((g) => `${g.firstName || ''} ${g.lastName || ''}`)]
          .map(normSearch)
          .join(' ');
        const pp = normSearch(b.passportNumber);
        const serial = serialKey(b.serial);
        const typed = serialKey(input.value);
        if (names.includes(q) || (pp && pp.includes(q))) return true;
        if (serial && typed && serial.includes(typed)) return true;
        if (digits.length >= 4) {
          const phone = String(b.guestPhone || '').replace(/[^0-9]/g, '');
          if (phone && phone.includes(digits)) return true;
        }
        return false;
      })
      .sort((a, b) => String(b.tripDate || '').localeCompare(String(a.tripDate || '')))
      .slice(0, 60);
    box.innerHTML = rows.length
      ? `<div class="card list">${rows.map(rowHtml).join('')}</div>`
      : `<div class="card"><div class="empty">${esc(wanted ? `مفيش تكتات في ${fmtDate(wanted)}` : t('مفيش تكت بالاسم أو الرقم ده'))}</div></div>`;
  };
  input.oninput = paint;
  paint();
  setTimeout(() => input.focus(), 120);
}

// Two ordered lists for one month: the hotels that brought the guests, and the
// trips that sold. A list, not a chart: on a phone a row of numbers under a
// name is read in a second, and it can be compared line by line.
function renderRank() {
  if (!isManager()) return goHome();
  const month = state.rankMonth || thisMonth();
  const rows = state.bookings.filter((b) => !b.cancelled && String(b.tripDate || '').slice(0, 7) === month);
  const guestsOf = (b) => Number(b.pax || 1) + Number(b.infants || 0);

  const byHotel = new Map();
  for (const b of rows) {
    // A booking with no hotel did not come through one; it belongs in the
    // totals, not in a hotel's line.
    const k = String(b.hotel || '').trim();
    if (!k) continue;
    const cur = byHotel.get(k) || { name: k, guests: 0, rows: [] };
    cur.guests += guestsOf(b);
    cur.rows.push(b);
    byHotel.set(k, cur);
  }
  const hotels = [...byHotel.values()].sort(
    (a, b) => b.guests - a.guests || b.rows.length - a.rows.length || a.name.localeCompare(b.name),
  );

  const byTrip = new Map();
  for (const b of rows) {
    const k = String(b.tripName || '').trim() || '—';
    const cur = byTrip.get(k) || { name: k, rows: [] };
    cur.rows.push(b);
    byTrip.set(k, cur);
  }
  const trips = [...byTrip.values()].sort(
    (a, b) => b.rows.length - a.rows.length || a.name.localeCompare(b.name),
  );

  const list = (items, line) =>
    items.length
      ? items.map((it, i) => line(it, i + 1)).join('')
      : `<div class="empty">${esc(t('مفيش حجوزات في الشهر ده'))}</div>`;

  page(
    `<h2 class="section">${esc(t('الترتيب'))}</h2>
    <div class="card form">
      <label>${esc(t('الشهر'))}<input type="month" id="rk-month" value="${esc(month)}"></label>
      <div class="hint">${esc(t('الحجوزات اللي رحلتها في الشهر ده، والملغي مش محسوب.'))}</div>
    </div>
    <div class="stat-grid">
      <div class="stat">${statCard(rows.length, 'booking')}</div>
      <div class="stat">${statCard(sum(rows, guestsOf), 'guest')}</div>
      <div class="stat"><b>${hotels.length}</b><span>${esc(t('فنادق'))}</span></div>
    </div>
    <h2 class="section">${esc(t('الفنادق بعدد الضيوف'))}</h2>
    <div class="card rank-card">
      ${list(
        hotels,
        (h, n) => `<div class="rank-row">
          <span class="rank-n">${n}</span>
          <span class="rank-main"><b>${esc(h.name)}</b><span class="rank-sub">${esc(countPhrase(h.rows.length, 'booking'))}</span></span>
          <span class="rank-fig">${statCard(h.guests, 'guest')}</span>
        </div>`,
      )}
    </div>
    <h2 class="section">${esc(t('الرحلات بعدد الحجوزات'))}</h2>
    <div class="card rank-card">
      ${list(
        trips,
        (tr, n) => `<div class="rank-row">
          <span class="rank-n">${n}</span>
          <span class="rank-main"><b>${esc(tr.name)}</b><span class="rank-sub">${esc(t('محصّل'))} ${esc(moneyTotals(tr.rows, 'amountPaid'))}</span></span>
          <span class="rank-fig">${statCard(tr.rows.length, 'booking')}</span>
        </div>`,
      )}
    </div>
    <p class="hint">${esc(t('قراءة بس — الأرقام من الحجوزات نفسها.'))}</p>`,
    { active: 'manager', back: '#/manager' },
  );

  $('#rk-month').onchange = () => {
    state.rankMonth = $('#rk-month').value || month;
    renderRank();
  };
}

// --- settings ----------------------------------------------------------

// --- بيانات السنتر ------------------------------------------------------
//
// The centre's own identity — name, phone, location, logo — on its own screen,
// behind one row on settings. They were three fields in the middle of the
// settings list, where a seller scrolling for the language switch could change
// the name on every ticket by accident.
async function renderCentreInfo() {
  if (!isManager()) return goHome();
  const syncUrl = await meta.get('syncUrl', '');
  const centreCode = displayCode(await meta.get('centreKey'));
  page(
    `<h2 class="section">بيانات السنتر</h2>
    <div class="card form">
      <button class="primary" id="ci-save">${esc(t('احفظ'))}</button>
      <label>اسم السنتر<input id="ci-name" value="${esc(state.centre.name || '')}"></label>
      <label>التليفون<input id="ci-phone" dir="ltr" style="text-align:left" value="${esc(state.centre.phone || '')}"></label>
      <label>الموقع الإلكتروني<input id="ci-site" dir="ltr" style="text-align:left" placeholder="example.com" value="${esc(state.centre.website || state.centre.location || '')}"></label>
      <label>العنوان<input id="ci-addr" value="${esc(state.centre.address || '')}"></label>
      <label>رقم الترخيص<input id="ci-lic" dir="ltr" style="text-align:left" placeholder="CDWS / licence no." value="${esc(state.centre.licenceNo || '')}"></label>
      <label>إيميل السنتر<input id="ci-email" dir="ltr" type="email" autocomplete="off" style="text-align:left" placeholder="info@example.com" value="${esc(state.centre.email || '')}"></label>
      <div class="hint" id="ci-mail-state">${esc(
        mailBroken()
          ? t('إرسال الإيميل من التطبيق مش شغال دلوقتي — السبب عند خدمة الإيميل، وبيتظبط من عند صاحب التطبيق. التكت بيروح واتساب لحد ما يتظبط.')
          : t('إرسال الإيميل شغال — التكت بيروح على إيميل الضيف، وواتساب بيفتح معاه.'),
      )}</div>
      <label>لوجو السنتر (صورة — بتظهر على التكت والورق)
        <span class="file-shell">
          <input type="file" id="ci-logo" class="file-native" accept="image/*">
          <span class="file-face">
            <span class="file-btn">${esc(t('اختار صورة'))}</span>
            <span class="file-name" id="ci-logo-name">${esc(state.centre.logo ? 'الصورة محفوظة' : 'مفيش صورة مختارة')}</span>
          </span>
        </span>
      </label>
      ${
        state.centre.logo
          ? `<div class="hint"><img src="${esc(state.centre.logo)}" alt="" style="height:44px;border-radius:8px"></div>`
          : ''
      }
    </div>
    <p class="hint">الاسم واللوجو والعنوان والتليفون والموقع ورقم الترخيص بيطلعوا فوق كل ورقة من ورق التطبيق. اللي تسيبه فاضي مش بيتطبع خالص.</p>
    <h2 class="section">المزامنة والكود</h2>
    <div class="set-list">
      <div class="card form">
        <label>عنوان المزامنة (URL)<input id="s-sync" dir="ltr" placeholder="https://…" value="${esc(syncUrl || DEFAULT_SYNC_URL)}"></label>
        <div class="btn-row">
          <button class="ghost" id="s-sync-save">احفظ العنوان</button>
        </div>
        <div class="hint" id="s-sync-out">${esc(state.syncStatus || '')}</div>
      </div>
      <div class="card form">
        <div class="muted">كود فتح البيانات على جهاز تاني</div>
        <div id="s-code-wrap"><button class="ghost" id="s-code-show" type="button">${esc(t('اعرض كود السنتر'))}</button></div>
      </div>
    </div>
    <p class="hint" id="s-storage"></p>`,
    { active: 'settings', back: '#/settings' },
  );
  const syncSave = $('#s-sync-save');
  if (syncSave)
    syncSave.onclick = async () => {
      await setSyncUrl($('#s-sync').value);
      toast('اتحفظ عنوان المزامنة');
    };
  // The centre code is a key to every record on the centre's server, and this
  // screen is one anyone can be handed. It stays hidden until he asks for it.
  const showCode = $('#s-code-show');
  if (showCode)
    showCode.onclick = () => {
      const wrap = $('#s-code-wrap');
      wrap.innerHTML = `<div class="recovery-code small-code">${esc(centreCode)}</div>
        <button class="ghost" id="s-copy" type="button">${esc(t('انسخ الكود'))}</button>`;
      $('#s-copy').onclick = async () => {
        try {
          await navigator.clipboard.writeText(centreCode);
          toast('اتنسخ');
        } catch (e) {
          toast('انسخه باليد', 'warn');
        }
      };
    };
  storageEstimate().then((est) => {
    if (!est) return;
    const el = $('#s-storage');
    if (el) el.textContent = `مستخدم ${(est.usage / 1048576).toFixed(1)} ميجا من ${(est.quota / 1048576).toFixed(0)} ميجا`;
  });
  // The file field wears the app's own face: the browser's «Choose File» button
  // is the one control on this screen that still looked like a browser.
  const logoEl = $('#ci-logo');
  if (logoEl)
    logoEl.onchange = () => {
      const f = logoEl.files && logoEl.files[0];
      const nm = $('#ci-logo-name');
      if (nm) nm.textContent = f ? f.name : 'مفيش صورة مختارة';
    };
  const save = $('#ci-save');
  if (save)
    save.onclick = async () => {
      state.centre = {
        ...state.centre,
        name: $('#ci-name').value.trim(),
        phone: $('#ci-phone').value.trim(),
        // The website, exactly as he types it: no https:// added, no trailing
        // slash stripped. It prints the way he wrote it.
        website: $('#ci-site').value.trim(),
        address: $('#ci-addr').value.trim(),
        licenceNo: $('#ci-lic').value.trim(),
        // Kept for the guest's copy of the ticket and for the centre's own
        // records. Nothing sends mail from here: this is an address, not a
        // mail service.
        email: $('#ci-email').value.trim(),
        location: undefined,
      };
      const logoInput = $('#ci-logo');
      const file = logoInput && logoInput.files && logoInput.files[0];
      if (file && file.size) {
        state.centre.logo = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => resolve('');
          reader.readAsDataURL(file);
        });
      }
      await meta.set('centre', state.centre);
      await store.put('centre', state.centre, 'centre');
      reportCentreInfo(state.centre).catch(() => {});
      applyAppName().catch(() => {});
      paintWeather();
      toast('اتحفظ');
      renderCentreInfo();
    };
}

// The language choice, behind the row instead of sitting open on the page: two
// big buttons in the middle of settings made the screen read as a form.
function langPickerSheet() {
  const s = sheet(`<div class="pad form">
    <h3>لغة التطبيق</h3>
    <button class="set-row" data-pick-lang="ar" type="button">
      <span class="set-main"><b>عربي</b></span>
      ${getLang() === 'ar' ? '<span class="set-chev">✓</span>' : '<span class="set-chev">›</span>'}
    </button>
    <button class="set-row" data-pick-lang="en" type="button" style="margin-top:10px">
      <span class="set-main"><b>English</b></span>
      ${getLang() === 'en' ? '<span class="set-chev">✓</span>' : '<span class="set-chev">›</span>'}
    </button>
    <button class="ghost" data-close>رجوع</button>
  </div>`);
  s.el.querySelectorAll('[data-pick-lang]').forEach((b) => {
    b.onclick = async () => {
      await meta.set('lang', b.dataset.pickLang);
      setLang(b.dataset.pickLang);
      s.close();
      // The whole screen, not just the settings list: a switch that only redrew
      // this page left every other screen in the old language until the app was
      // reloaded, which read as strings that had never been translated.
      route(location.hash || '#/home');
    };
  });
}

// --- النسخ الاحتياطي ----------------------------------------------------
//
// Its own page, like بيانات السنتر: the settings list stays a list of doors.
// The automatic copy keeps running on its own exactly as before — this screen
// only says what exists and lets him take one now, download one, or restore one.
async function renderBackup() {
  if (!isManager()) return goHome();
  const list = await autoBackupIndex();
  const err = await meta.get('autoBackupError');
  const kb = (n) => `${Math.max(1, Math.round(Number(n || 0) / 1024))} ${t('كيلوبايت')}`;
  page(
    `<h2 class="section">النسخ الاحتياطي</h2>
    <div class="card">
      <p class="hint" style="margin:0">التطبيق بيعمل نسخة لوحده مرة كل يوم على التليفون ده، من غير ما تعمل حاجة.
      بيحتفظ بآخر ${AUTO_BACKUP_KEEP} أيام، ولو التليفون اتملى بيشيل الأقدم ويكمّل.
      النسخ دي جوه التطبيق على الجهاز — لو التليفون اتكسر مش هتلاقيها، عشان كده «نزّل نسخة» لسه موجود.</p>
    </div>
    ${
      err
        ? `<p class="warn">آخر نسخة ما اتعملتش (${esc(fmtDate(err.day))}) — ${
            err.why === 'full' ? 'التليفون مليان' : 'حصلت مشكلة وقت التجهيز'
          }. امسح حاجة من التليفون أو نزّل نسخة بملف.</p>`
        : ''
    }
    <div class="card list">
      ${
        list.length
          ? list
              .map(
                (b) => `<div class="row stack" style="align-items:center">
          <span class="row-main">
            <span class="row-title">${esc(fmtDate(b.day))}</span>
            <span class="row-sub">${esc(countPhrase(b.live, 'record'))} · ${esc(kb(b.bytes))} · ${esc(fmtTime(b.at))}</span>
          </span>
          <span class="row-cancel">
            <button class="chip-btn" data-bk-restore="${esc(b.day)}">رجّع</button>
            <button class="chip-btn" data-bk-dl="${esc(b.day)}">نزّل</button>
          </span>
        </div>`,
              )
              .join('')
          : '<div class="empty">لسه مفيش نسخة — أول واحدة بتتعمل أول ما التطبيق يفتح في اليوم.</div>'
      }
    </div>
    <button class="ghost" id="bk-now">اعمل نسخة دلوقتي</button>
    <button class="ghost" id="bk-push-all">ارفع كل البيانات للسيرفر من جديد</button>
    <p class="hint" id="bk-push-note" style="margin-top:6px">لو السيرفر ضاع منه حاجة والتطبيق فاكر إنه مزامن، الزرار ده يبعت كل اللي على التليفون تاني.</p>
    <p class="hint">${
      getLang() === 'en'
        ? 'The file carries everything: bookings, accounts, the lists and the centre code. Keep it somewhere safe, and do not send it by email or chat: whoever has the file has the centre code and can open this centre\'s data.'
        : 'النسخة فيها كل حاجة: الحجوزات والحسابات والقوايم وكود السنتر. خليها في مكان أمين، وما تبعتهاش على الإيميل ولا الشات — اللي معاه الملف معاه كود السنتر، ويقدر يفتح بيانات السنتر.'
    }</p>`,
    { active: 'settings', back: '#/settings' },
  );
  const pushAll = $('#bk-push-all');
  if (pushAll)
    pushAll.onclick = async () => {
      const note = $('#bk-push-note');
      pushAll.disabled = true;
      if (note) note.textContent = 'بجمع اللي على التليفون…';
      try {
        const r = await reuploadEverything();
        const res = r.result || {};
        if (!res.error) await flushVerifiers(true).catch(() => {});
        if (res.error) {
          if (note) note.textContent = `ما اتبعتش (${res.error}). جرّب تاني لما النت يرجع.`;
        } else {
          if (note) note.textContent = `اتبعت ${r.marked} سجل للسيرفر.`;
          toast(`اتبعت ${r.marked} سجل`);
        }
      } catch (e) {
        if (note) note.textContent = 'ما اتبعتش — جرّب تاني.';
      }
      pushAll.disabled = false;
    };
  const now = $('#bk-now');
  if (now)
    now.onclick = async () => {
      const r = await autoBackup(true);
      if (r.error) return toast(r.error === 'full' ? 'التليفون مليان — امسح حاجة وجرّب' : 'النسخة ما اتعملتش', 'err');
      toast(`النسخة اتعملت — ${r.live} سجل`);
      renderBackup();
    };
  document.querySelectorAll('[data-bk-restore]').forEach((btn) => {
    btn.onclick = () => restoreAutoBackup(btn.dataset.bkRestore);
  });
  document.querySelectorAll('[data-bk-dl]').forEach((btn) => {
    btn.onclick = async () => {
      const text = await local.get('autobk:' + btn.dataset.bkDl);
      if (!text) return toast('النسخة دي مش موجودة على الجهاز', 'err');
      const blob = new Blob([text], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `divebook-backup-${btn.dataset.bkDl}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    };
  });
}

// --- the papers -------------------------------------------------------
//
// Every paper the app prints, on one screen: the seven that come off today's
// tickets, then the four blank forms. Each card is the print button — tapping
// it opens what that paper needs under the card itself (a date, a boat, a
// ticket number, a seller, a number of copies) with the print beside it, so
// nothing has to leave this screen to reach a paper.
//
// The list is data: the next paper is one entry here and one print function
// behind it, and this screen does not change shape. Every paper also keeps the
// button it already has on the screen that owns it — this is the one place that
// has all of them, not the only way to reach one.

// The date a paper prints for, already holding today: nine times out of ten
// that is the day the desk wants, and the field is there for the tenth.
// The app's own date control, not the browser's: the native field is invisible
// inside a .date-shell and the echo under it shows the day the way every other
// screen shows a date. A raw <input type="date"> in the middle of a navy card
// reads as a piece of another app.
function paperDateField(id) {
  return `<label><span class="lbl-row">${esc(t('اليوم'))}</span>
      <span class="date-shell">
        <input id="${id}" type="date" value="${todayISO()}">
        <span class="date-echo" dir="ltr">${esc(fmtDate(todayISO()))}</span>
      </span></label>`;
}

// One picker for the papers screen: the field looks like the rest of the app and
// opens the same full-screen search sheet the booking form uses, so a boat, a
// trip or a seller is never chosen from a raw browser list.
const PAPER_PICK = new Map();
function paperPickField(id, label, items) {
  if (!items.length) return `<p class="hint">${esc(t('مفيش حاجة تختارها هنا.'))}</p>`;
  PAPER_PICK.set(id, items);
  return `<div class="field-block">
    <span class="lbl-row">${esc(label)}</span>
    <button type="button" class="pick-field${items[0].value ? '' : ' pick-unset'}" id="${id}" aria-haspopup="dialog"><span class="pk-text">${esc(items[0].label)}</span><span class="pick-caret">\u25be</span></button>
    <input type="hidden" id="${id}-value" value="${esc(items[0].value)}">
  </div>`;
}

function bindPaperPick(id, onChange) {
  const btn = document.getElementById(id);
  const val = document.getElementById(id + '-value');
  const items = PAPER_PICK.get(id) || [];
  if (!btn || !val || !items.length) return;
  const paint = () => {
    const hit = items.find((x) => x.value === val.value) || items[0];
    const span = btn.querySelector('.pk-text');
    if (span) span.textContent = hit ? hit.label : '';
    btn.classList.toggle('pick-unset', !val.value);
  };
  paint();
  btn.onclick = () => {
    const s = sheet(
      `<div class="pick-full" dir="${getComputedStyle(document.body).direction}">
        <div class="pick-head"><b>${esc(t('اختار'))}</b>
          <button class="round-btn" data-close aria-label="${esc(t('قفل'))}">\u2715</button></div>
        <div class="pick-search-wrap"><input id="pp-search" class="pick-search" placeholder="${esc(t('دوّر'))}" autocomplete="off" autocapitalize="words"></div>
        <div class="hotel-list" id="pp-rows"></div>
      </div>`,
      { full: true },
    );
    // The direction the sheet actually renders in, not the attribute someone
    // remembered to set: the app's Arabic is carried by the document element,
    // by the body or by the screen, and all three end up here.
    const rtl = getComputedStyle(document.body).direction === 'rtl';
    const search = s.el.querySelector('#pp-search');
    const rows = s.el.querySelector('#pp-rows');
    const paintRows = () => {
      const q = normSearch(search.value.trim());
      const list = q ? items.filter((x) => normSearch(x.label).includes(q)) : items;
      rows.innerHTML = list.length
        ? list
            .map((x) => {
              const on = x.value === val.value;
              const tick = on ? '<span class="hr-tick">\u2713</span>' : '';
              // The tick sits at the row's trailing edge: the right in English,
              // the left in Arabic, which is the same row mirrored.
              // dir="auto" would let a Latin boat name pull the row back to the
              // left in an Arabic sheet, so in Arabic the name inherits the
              // sheet's direction and starts where the tick is.
              return `<button class="hotel-row${on ? ' on' : ''}" type="button" data-pick="${esc(x.value)}"><b${rtl ? '' : ' dir="auto"'}>${esc(x.label)}</b>${tick}</button>`;
            })
            .join('')
        : `<div class="empty">${esc(t('مفيش حاجة بالاسم ده'))}</div>`;
      rows.querySelectorAll('[data-pick]').forEach((r) => {
        r.onclick = () => {
          val.value = r.dataset.pick;
          paint();
          if (onChange) onChange(val.value);
          s.close();
        };
      });
    };
    search.oninput = paintRows;
    paintRows();
    search.focus();
  };
}

// The boats of one day as the tickets have them: boat — trip. A day with no
// tickets has no boats, and the card says so rather than printing a sheet with
// nobody on it.
function paperBoatPicker(date) {
  const out = [];
  for (const b of visibleBookings()) {
    if (b.cancelled || b.tripDate !== date) continue;
    const k = `${b.boatName}||${b.tripName}`;
    if (!out.some((x) => x.k === k)) out.push({ k, boatName: b.boatName, tripName: b.tripName });
  }
  return out;
}

function paperBoatSelectHtml(id, opts) {
  if (!opts.length) return `<p class="hint">${esc(t('مفيش مراكب في اليوم ده.'))}</p>`;
  return paperPickField(id, t('المركب والرحلة'), opts.map((o) => ({ value: o.k, label: `${o.boatName} — ${o.tripName}` })));
}

// The seller a money paper is closed for: one name, or everybody, which is what
// the manager prints when he closes the drawer for the day.
function paperSellerSelectHtml(id) {
  if (!isManager()) return '';
  const items = [{ value: '', label: t('كل البائعين') }, ...sellerChoices().map((a) => ({ value: a.id, label: a.name }))];
  return paperPickField(id, t('البائع'), items);
}

// A blank form needs two things at most: how many copies, and the language the
// paper is written in. The sheet leaves the printer empty on purpose.
function blankPaperBuild(paper) {
  return (body) => {
    body.innerHTML = `${
      paper.langs
        ? `<div class="field-block"><span class="lbl-row">${esc(t('لغة الورقة'))}</span>
            <div class="seg s3" id="pw-lang">
              <button type="button" class="seg-item on" data-plang="en">English</button>
              <button type="button" class="seg-item" data-plang="de">Deutsch</button>
              <button type="button" class="seg-item" data-plang="ru">Русский</button>
            </div>
            <input type="hidden" id="pw-lang-value" value="en">
          </div>`
        : ''
    }
    <label><span class="lbl-row">${esc(t('عدد النسخ'))}</span>
      <span class="input-wrap"><input id="pw-copies" type="number" inputmode="numeric" min="1" max="40" value="1"></span></label>
    <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع'))}</button></div>`;
    const langWrap = body.querySelector('#pw-lang');
    if (langWrap) {
      // The paper's language is not the app's: the attribute is its own, so the
      // app's language switch can never answer a tap meant for the paper.
      langWrap.querySelectorAll('[data-plang]').forEach((b) => {
        b.onclick = () => {
          langWrap.querySelectorAll('[data-plang]').forEach((x) => x.classList.toggle('on', x === b));
          body.querySelector('#pw-lang-value').value = b.dataset.plang;
        };
      });
    }
    body.querySelector('#pw-go').onclick = () => {
      const raw = Number(body.querySelector('#pw-copies').value);
      const n = Math.max(1, Math.min(40, Math.round(Number.isFinite(raw) && raw > 0 ? raw : 1)));
      const langEl = body.querySelector('#pw-lang-value');
      printBlankPaper(paper.code, { centre: state.centre, copies: n, lang: langEl ? langEl.value : 'en' });
      logFormPrint(paper.code, { date: todayISO(), boatName: '', tripName: '', count: n });
    };
  };
}

const PAPERS = [
  {
    code: 'SW-DS-01',
    group: 'day',
    name: 'ورقة اليوم',
    line: 'كل تكتات النهاردة على ورقة واحدة — كل مركب واسمه، والملاحظات، والفلوس اللي على كل ضيف.',
    needs: 'محتاجة اليوم بس، وبيتيجي على النهاردة لوحدها.',
    build(body) {
      body.innerHTML = `${paperDateField('pw-ds-date')}
        <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع ورقة اليوم'))}</button></div>`;
      body.querySelector('#pw-go').onclick = () => {
        const d = body.querySelector('#pw-ds-date').value || todayISO();
        const rows = visibleBookings().filter((b) => !b.cancelled && b.tripDate === d);
        if (!rows.length) return toast(t('مفيش حجوزات في اليوم ده'), 'err');
        printDailyBoatSheet({ centre: state.centre, date: d, groups: groupDayRows(rows), currency: currency() });
        logFormPrint('SW-DS-01', { date: d, boatName: '', tripName: '', count: rows.length });
      };
    },
  },
  {
    code: 'SW-BL-01',
    group: 'day',
    name: 'البوت لست',
    line: 'اللي راكب المركب: الأسماء والباسبورات والمواقع والغايد والكاميرا — من غير فلوس.',
    needs: 'محتاجة اليوم والمركب والرحلة.',
    build(body) {
      body.innerHTML = `${paperDateField('pw-bl-date')}<div id="pw-bl-boats"></div>
        <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع البوت لست'))}</button></div>`;
      const dateEl = body.querySelector('#pw-bl-date');
      const wrap = body.querySelector('#pw-bl-boats');
      const paint = () => {
        wrap.innerHTML = paperBoatSelectHtml('pw-bl-pick', paperBoatPicker(dateEl.value || todayISO()));
        bindPaperPick('pw-bl-pick');
      };
      paint();
      dateEl.onchange = paint;
      body.querySelector('#pw-go').onclick = async () => {
        const d = dateEl.value || todayISO();
        const pick = wrap.querySelector('#pw-bl-pick-value');
        if (!pick) return toast(t('مفيش مراكب في اليوم ده'), 'err');
        const [bn, tn] = pick.value.split('||');
        const rows = visibleBookings().filter((b) => !b.cancelled && b.tripDate === d && b.boatName === bn && b.tripName === tn);
        const setup = await tripSetupFor(d, bn, tn);
        printBoatList({ centre: state.centre, date: d, boatName: bn, tripName: tn, setup, rows: boatRows(rows) });
        logFormPrint('SW-BL-01', { date: d, boatName: bn, tripName: tn, count: rows.length });
      };
    },
  },
  {
    code: 'SW-DL-01',
    group: 'day',
    name: 'الدايف لست',
    line: 'أسماء الغطاسين وشهاداتهم، والجاز والنسبة والبوكس. الأوقات والأعماق بتتكتب بالقلم على المركب.',
    needs: 'محتاجة اليوم والمركب والرحلة. الجاز والبوكس اللي اتكتبوا قبل كده بيطلعوا معاهم.',
    build(body) {
      body.innerHTML = `${paperDateField('pw-dl-date')}<div id="pw-dl-boats"></div>
        <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع الدايف لست'))}</button></div>`;
      const dateEl = body.querySelector('#pw-dl-date');
      const wrap = body.querySelector('#pw-dl-boats');
      const paint = () => {
        wrap.innerHTML = paperBoatSelectHtml('pw-dl-pick', paperBoatPicker(dateEl.value || todayISO()));
        bindPaperPick('pw-dl-pick');
      };
      paint();
      dateEl.onchange = paint;
      body.querySelector('#pw-go').onclick = async () => {
        const d = dateEl.value || todayISO();
        const pick = wrap.querySelector('#pw-dl-pick-value');
        if (!pick) return toast(t('مفيش مراكب في اليوم ده'), 'err');
        const [bn, tn] = pick.value.split('||');
        const rows = visibleBookings().filter((b) => !b.cancelled && b.tripDate === d && b.boatName === bn && b.tripName === tn);
        const groups = groupDayRows(rows);
        const g = groups.find((x) => x.boatName === bn && x.tripName === tn);
        const guests = diveGuestRows(g ? g.rows : rows);
        if (!guests.some((r) => !r.snorkelOnly)) return toast(t('مفيش غطاسين في اليوم ده — الدايف لست للغطس'), 'err');
        const setup = await tripSetupFor(d, bn, tn);
        const memo = await diveMemoFor(d, bn, tn);
        const printRows = guests.map((r) => {
          const m = memo[r.dkey] || {};
          const gas = m.gas != null && m.gas !== '' ? m.gas : r.snorkelOnly ? 'SN' : '';
          return { first: r.firstName || '', last: r.lastName || '', cert: diveCertOf(r), gas, nx: m.nx || '', box: m.box || '' };
        });
        printDiveList({
          centre: state.centre,
          date: d,
          boatName: bn,
          tripName: tn,
          setup: { guide: setup.guide1, site1: setup.site1, site2: setup.site2, departure: setup.departure, returnTime: setup.returnTime },
          rows: printRows,
        });
        logFormPrint('SW-DL-01', { date: d, boatName: bn, tripName: tn, count: printRows.length });
      };
    },
  },
  {
    code: 'SW-RS-01',
    group: 'day',
    name: 'ورقة الرسابشن',
    line: 'أسماء النهاردة على كل مركب، بالأوض والفنادق والباسبور، والعدة للغطاسين. من غير فلوس.',
    needs: 'محتاجة اليوم بس.',
    build(body) {
      body.innerHTML = `${paperDateField('pw-rs-date')}
        <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع ورقة الرسابشن'))}</button></div>`;
      body.querySelector('#pw-go').onclick = () => {
        const d = body.querySelector('#pw-rs-date').value || todayISO();
        const rows = visibleBookings().filter((b) => !b.cancelled && b.tripDate === d);
        if (!rows.length) return toast(t('مفيش حجوزات في اليوم ده'), 'err');
        printReceptionSheet({ centre: state.centre, date: d, groups: groupDayRows(rows), currency: currency() });
        logFormPrint('SW-RS-01', { date: d, boatName: '', tripName: '', count: rows.length });
      };
    },
  },
  {
    code: 'SW-DT-01',
    group: 'day',
    name: 'التكت',
    line: 'تكت الضيف — نسختين على ورقة واحدة: نسخة الضيف ونسخة المكتب.',
    needs: 'محتاج رقم التكت (السيريال).',
    build(body) {
      body.innerHTML = `<label><span class="lbl-row">${esc(t('رقم التكت'))}</span>
        <span class="input-wrap"><input id="pw-dt-ser" dir="ltr" inputmode="text" autocapitalize="characters" autocomplete="off" placeholder="HRG251225 07"></span></label>
        <div class="field-block"><span class="lbl-row">${esc(t('لغة التكت'))}</span>
          <div class="seg s3" id="pw-dt-lang">
            <button type="button" class="seg-item on" data-plang="en">English</button>
            <button type="button" class="seg-item" data-plang="de">Deutsch</button>
            <button type="button" class="seg-item" data-plang="ru">Русский</button>
          </div>
          <div class="hint" id="pw-dt-lang-hint"></div>
        </div>
        <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع التكت'))}</button></div>`;
      // The desk should not have to think about it: the ticket follows the
      // guest's passport until someone taps a language, and a tap wins from
      // then on for this card.
      let chosenLang = '';
      const langBtns = [...body.querySelectorAll('#pw-dt-lang [data-plang]')];
      const markLang = (code) => langBtns.forEach((x) => x.classList.toggle('on', x.dataset.plang === code));
      langBtns.forEach((b) => { b.onclick = () => { chosenLang = b.dataset.plang; markLang(chosenLang); }; });
      const autoLangFor = (bk) => langForCountry(bk && (bk.nationality || bk.country));
      const serEl = body.querySelector('#pw-dt-ser');
      serEl.oninput = () => {
        if (chosenLang) return;
        const bk = findBookingBySerial(String(serEl.value || '').trim());
        markLang(autoLangFor(bk));
        const hint = body.querySelector('#pw-dt-lang-hint');
        if (hint) hint.textContent = bk ? t('لغة جواز الضيف') : '';
      };
      body.querySelector('#pw-go').onclick = () => {
        const raw = String(body.querySelector('#pw-dt-ser').value || '').trim();
        if (!raw) return toast(t('اكتب رقم التكت'), 'err');
        const bk = findBookingBySerial(raw);
        if (!bk) return toast(t('مفيش تكت بالرقم ده'), 'err');
        if (bk.cancelled) return toast(t('التكت ده ملغي'), 'err');
        const c = bk.check || null;
        const doubtful = c && (c.docNumber === false || c.composite === false);
        if (doubtful && !bk.ppCheckedAt) return toast(t('راجع رقم الباسبور الأول — التكت مش هيطلع برقم مش متأكد منه'), 'err');
        if (!bk.snorkelOnly) {
          printDiveTicket({ centre: state.centre, b: bk, currency: currency(), lang: chosenLang || autoLangFor(bk) });
          logFormPrint('SW-DT-01', { date: bk.tripDate, boatName: bk.boatName, tripName: bk.tripName, count: 1 });
          return;
        }
        printTicketPlaceholder({ centre: state.centre, b: bk, currency: currency() });
        logFormPrint('SW-DT-01', { date: bk.tripDate, boatName: bk.boatName, tripName: bk.tripName, count: 1 });
      };
    },
  },
  {
    code: 'SW-DC-01',
    group: 'day',
    name: 'تقفيل اليوم',
    line: 'المحصّل والاسترجاع والكاش اللي في الإيد، على تكتات اليوم — الورقة اللي بتتقفل بيها الدرج.',
    needs: 'محتاج اليوم والبائع.',
    build(body) {
      body.innerHTML = `${paperDateField('pw-dc-date')}${paperSellerSelectHtml('pw-dc-seller')}
        <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع تقفيل اليوم'))}</button></div>`;
      body.querySelector('#pw-go').onclick = () => {
        // A sheet that leaves the building with a figure still being written is
        // worse than a sheet that waits: while the money is settling this
        // prints nothing and says why.
        if (state.moneyPending || state.moneySettling) return toast('الأرقام لسه بتتحدّث بعد الاسترجاع — استنى لحظة واطبع', 'err');
        const d = body.querySelector('#pw-dc-date').value || todayISO();
        const sel = body.querySelector('#pw-dc-seller-value');
        const sellerId = sel ? sel.value || null : me.id;
        const data = closeData(d, sellerId);
        const who = sellerId ? (sellerChoices().find((a) => a.id === sellerId) || {}).name || '' : 'All sellers';
        printDayClose({
          centre: state.centre,
          dateLabel: paperDay(d),
          sellerName: who,
          printTime: fmtTime(new Date().toISOString()),
          live: data.liveRows,
          cancelled: data.cxlRows,
          refunds: data.backRows,
          sums: data.sums,
          cash: cashOn(d, sellerId),
          currency: currency(),
        });
        logFormPrint('SW-DC-01', { date: d, boatName: '', tripName: '', count: data.liveRows.length });
      };
    },
  },
  {
    code: 'SW-SR-01',
    group: 'day',
    name: 'تقرير مبيعات',
    line: 'من تاريخ لتاريخ: إيراد الرحلات، والمحصّل، والباقي، واللي اتشطب.',
    needs: 'محتاج من تاريخ، لتاريخ، والبائع.',
    build(body) {
      body.innerHTML = `<div class="field-grid">
          <label><span class="lbl-row">${esc(t('من'))}</span><span class="input-wrap"><input id="pw-sr-from" type="date" value="${todayISO().slice(0, 7)}-01"></span></label>
          <label><span class="lbl-row">${esc(t('إلى'))}</span><span class="input-wrap"><input id="pw-sr-to" type="date" value="${todayISO()}"></span></label>
        </div>
        ${paperSellerSelectHtml('pw-sr-seller')}
        <div class="btn-row"><button class="primary" id="pw-go">${icon('print')} ${esc(t('اطبع التقرير'))}</button></div>`;
      body.querySelector('#pw-go').onclick = () => {
        const from = body.querySelector('#pw-sr-from').value || `${todayISO().slice(0, 7)}-01`;
        const to = body.querySelector('#pw-sr-to').value || todayISO();
        if (from > to) return toast(t('المدى مقلوب — «من» بعد «إلى»'), 'err');
        const sel = body.querySelector('#pw-sr-seller-value');
        const sellerId = sel ? sel.value || null : me.id;
        const rows = state.bookings
          .filter((b) => b.tripDate >= from && b.tripDate <= to && (!sellerId || b.sellerId === sellerId))
          .sort((a, b) => (a.tripDate < b.tripDate ? -1 : 1));
        if (!rows.length) return toast(t('مفيش حجوزات في المدى ده — التقرير فاضي'), 'err');
        const who = sellerId ? (sellerChoices().find((a) => a.id === sellerId) || {}).name || '' : 'كل البائعين';
        printSalesReport({ centre: state.centre, sellerName: who, from, to, rows, currency: currency() });
        logFormPrint('SW-SR-01', { date: to, boatName: '', tripName: '', count: rows.length });
      };
    },
  },
  {
    code: 'SW-MD-01',
    group: 'blank',
    name: 'الإقرار الطبي',
    line: 'أسئلة الصحة اللي الضيف بيجاوب عليها بنفسه قبل ما ينزل.',
    needs: 'محتاج اللغة وعدد النسخ.',
    langs: true,
  },
  {
    code: 'SW-RL-01',
    group: 'blank',
    name: 'إخلاء المسؤولية',
    line: 'الورقة اللي الضيف بيوقّعها قبل أول غطسة في الرحلة.',
    needs: 'محتاج اللغة وعدد النسخ.',
    langs: true,
  },
  {
    code: 'SW-DR-01',
    group: 'blank',
    name: 'تشيك إن الضيف',
    line: 'بيانات الضيف اللي الغرفة بتطلبها — ضيفين في الورقة.',
    needs: 'محتاج عدد النسخ.',
  },
  {
    code: 'SW-NX-01',
    group: 'blank',
    name: 'سجل النيتروكس',
    line: 'كل أسطوانة بتتحلل وتتوقّع قبل ما تسيب المحطة.',
    needs: 'محتاج اللغة وعدد النسخ.',
    langs: true,
  },
].map((p) => ({ ...p, build: p.build || blankPaperBuild(p) }));

// The door in settings: one card, and every paper lives behind it. A list of
// rows put the whole set in the settings page itself, which is a page about
// the app, not about the paper on the desk.
function papersEntryHtml() {
  return `<button class="card set-row" id="papers-open" type="button">
      <span class="set-ico">${icon('doc')}</span>
      <span class="set-main">
        <b>${esc(t('أوراق السنتر'))}</b>
        <span class="set-sub">${esc(t('كل ورق التطبيق في مكان واحد — اطبع أي ورقة في أي وقت.'))}</span>
      </span>
      <span class="set-chev">›</span>
    </button>`;
}

// One card: the name, one line saying what the paper is, a small line saying
// what it needs before it prints, and the form code small at the foot. The card
// is the button; the paper's body opens under it.
function paperCardHtml(p) {
  return `<div class="card paper-card" data-paper="${esc(p.code)}">
    <button class="paper-head" type="button" data-open="${esc(p.code)}" aria-expanded="false">
      <span class="set-ico">${icon('doc')}</span>
      <span class="paper-main">
        <b dir="auto">${esc(t(p.name))}</b>
        <span class="paper-line" dir="auto">${esc(t(p.line))}</span>
        <span class="paper-needs" dir="auto">${esc(t(p.needs))}</span>
      </span>
      <span class="set-chev">›</span>
    </button>
    <div class="paper-body" hidden></div>
    <div class="paper-code" dir="ltr">${esc(p.code)}</div>
  </div>`;
}

function renderPapers() {
  const day = PAPERS.filter((p) => p.group === 'day');
  const blank = PAPERS.filter((p) => p.group === 'blank');
  page(
    `<h2 class="section">${esc(t('أوراق السنتر'))}</h2>
    <p class="hint">${esc(t('كل ورقة التطبيق في مكان واحد. اضغط على الورقة، واملا اللي ناقصها، واطبع.'))}</p>
    <h3 class="section">${esc(t('أوراق النهاردة'))}</h3>
    <div class="set-list">${day.map(paperCardHtml).join('')}</div>
    <div class="set-list">${blank.map(paperCardHtml).join('')}</div>`,
    { active: 'manager', back: '#/settings' },
  );
  for (const card of $$('.paper-card')) {
    const paper = PAPERS.find((p) => p.code === card.dataset.paper);
    if (!paper) continue;
    const head = card.querySelector('.paper-head');
    const body = card.querySelector('.paper-body');
    head.onclick = () => {
      const wasOpen = !body.hidden;
      // One card open at a time: two papers half-filled on one screen is how the
      // desk prints the wrong day on the right boat.
      for (const other of $$('.paper-card')) {
        other.classList.remove('open');
        other.querySelector('.paper-body').hidden = true;
        other.querySelector('.paper-head').setAttribute('aria-expanded', 'false');
      }
      if (wasOpen) return;
      card.classList.add('open');
      head.setAttribute('aria-expanded', 'true');
      body.hidden = false;
      body.innerHTML = '';
      paper.build(body);
      // Whatever the card built, it uses the app's own controls: the date echo
      // follows the native field, and every picker opens the app's own sheet.
      upgradeDates(body);
      bindDates(body);
      for (const pid of ['pw-bl-pick', 'pw-dl-pick', 'pw-dc-seller', 'pw-sr-seller']) bindPaperPick(pid);
    };
  }
}

// Everything he keeps a copy of, behind one row. The four were rows in the
// settings list, which is a page about the app, not about his data; the manager
// asked for one entry named البيانات with the four in front of him, and that is
// what this is. The rows and their words are the ones that were there before.
function dataSheet() {
  const sh = sheet(
    `<div class="sheet-head"><b>البيانات</b>
      <button class="round-btn" data-close aria-label="قفل">✕</button></div>
    <div class="set-list">
      <button class="card set-row" id="ds-export" type="button">
        <span class="set-ico">${icon('download')}</span>
        <span class="set-main">
          <b>نزّل نسخة</b>
          <span class="set-sub">نسخة كاملة من كل حاجة على التليفون، تحتفظ بيها بره التطبيق.</span>
        </span>
        <span class="set-chev">›</span>
      </button>
      <button class="card set-row" id="ds-handover" type="button">
        <span class="set-ico">${icon('doc')}</span>
        <span class="set-main">
          <b>نزّل ملف المدير (Excel)</b>
          <span class="set-sub">كل الحجوزات والبائعين والقوايم والدفعات في ملف واحد يفتح على الكمبيوتر.</span>
        </span>
        <span class="set-chev">›</span>
      </button>
      <button class="card set-row danger" id="ds-restore" type="button">
        <span class="set-ico">${icon('warn')}</span>
        <span class="set-main">
          <b>رجّع من ملف</b>
          <span class="set-sub">ترجّع البيانات من نسخة نزّلتها قبل كده. بيستبدل اللي على التليفون.</span>
        </span>
        <span class="set-chev">›</span>
      </button>
      <button class="card set-row" id="ds-push-all" type="button">
        <span class="set-ico">${icon('backup')}</span>
        <span class="set-main">
          <b>ارفع كل البيانات للسيرفر من جديد</b>
          <span class="set-sub">لو السيرفر ضاع منه حاجة والتطبيق فاكر إنه مزامن، ده يبعت كل اللي على التليفون تاني.</span>
        </span>
        <span class="set-chev">›</span>
      </button>
      <button class="card set-row" id="ds-backup" type="button">
        <span class="set-ico">${icon('backup')}</span>
        <span class="set-main">
          <b>النسخ اليومية</b>
          <span class="set-sub">نسخة لوحدها كل يوم، بيحتفظ بآخر ٧ أيام.</span>
          <span class="set-sub-state" id="ds-autobk-sum">${esc(state.backupSummary || 'لسه مفيش نسخة')}</span>
        </span>
        <span class="set-chev">›</span>
      </button>
    </div>`,
    { full: true },
  );
  sh.el.querySelector('#ds-handover').onclick = () => exportHandover();
  sh.el.querySelector('#ds-export').onclick = () => exportBackup();
  sh.el.querySelector('#ds-restore').onclick = () => {
    const input = $('#s-restore-file');
    if (!input) return;
    sh.close();
    input.click();
  };
  sh.el.querySelector('#ds-push-all').onclick = async () => {
    const row = sh.el.querySelector('#ds-push-all .set-sub');
    if (row) row.textContent = 'بجمع اللي على التليفون…';
    try {
      const r = await reuploadEverything();
      const res = r.result || {};
      if (!res.error) await flushVerifiers(true).catch(() => {});
      if (row)
        row.textContent = res.error
          ? `ما اتبعتش (${res.error}). جرّب تاني لما النت يرجع.`
          : `اتبعت ${r.marked} سجل للسيرفر.`;
      if (!res.error) toast(`اتبعت ${r.marked} سجل`);
    } catch (e) {
      if (row) row.textContent = 'ما اتبعتش — جرّب تاني.';
    }
  };
  sh.el.querySelector('#ds-backup').onclick = () => {
    sh.close();
    location.hash = '#/backup';
  };
  // The newest daily copy, in one grey line on its row.
  (async () => {
    const list = await autoBackupIndex();
    const el = sh.el.querySelector('#ds-autobk-sum');
    if (!el) return;
    const newest = list[0];
    el.textContent = newest
      ? `${fmtDate(newest.day)} · ${Math.max(1, Math.round(Number(newest.bytes || 0) / 1024))} ${t('كيلوبايت')} · ${countPhrase(newest.live, 'record')}`
      : t('لسه مفيش نسخة');
  })();
}

// The device lock, offered where the phone can do it, and the sheet says plainly
// which of the two states it is in. Registration is the test: a phone with no
// lock refuses to make a credential, and the sheet says so rather than promising
// a button that will not be there. A phone that refused one when the PIN was set
// — because its screen had not been unlocked since it started — can be put right
// from here, by him, on the phone in his hand.
async function deviceLockSheet() {
  const cred = await meta.get('deviceBio', null);
  const s = sheet(`<h2 class="section">${esc(t('فتح التطبيق بقفل الجهاز'))}</h2>
    <div class="card">
      <p class="hint">${esc(t('قفل الجهاز نفسه يفتح التطبيق — بصمة أو وش أو رقم. الرقم السري بتاع التطبيق بيفضل شغال، وهو اللي يفتح لو القفل ما فتحش.'))}</p>
      <div class="muted" id="dl-state">${esc(cred ? t('مفعّل على الجهاز ده') : t('مش مفعّل على الجهاز ده'))}</div>
      ${
        cred
          ? `<button class="ghost" id="dl-off" type="button">${esc(t('شيله من الجهاز'))}</button>`
          : `<button class="primary" id="dl-on" type="button">${esc(t('فعّله على الجهاز ده'))}</button>`
      }
      <button class="ghost" data-close type="button">${esc(t('تمام'))}</button>
    </div>`);
  const on = $('#dl-on');
  if (on)
    on.onclick = async () => {
      on.disabled = true;
      const ok = await bioRegister();
      on.disabled = false;
      if (ok) {
        toast(t('مفعّل — القفل هيفتح التطبيق من المرة الجاية'));
        s.close();
      } else {
        toast(t('الجهاز ما رضيش يعمله — اتأكد إن على الجهاز بصمة أو رقم قفل'), 'err');
      }
    };
  const off = $('#dl-off');
  if (off)
    off.onclick = async () => {
      await meta.set('deviceBio', null);
      await meta.set('deviceBioWorked', false);
      await meta.set('deviceBioCapable', false);
      toast(t('اتشال — الرقم السري هو اللي هيفتح'));
      s.close();
    };
}

async function renderSettings() {
  // The device lock's state, read once so the row can say it without a second
  // trip into the store while the screen is being drawn.
  const bioCred = await meta.get('deviceBio', null).catch(() => null);
  // The centre's own record — its name, phone, serial prefix, logo — and the
  // address the data syncs to belong to the manager. A seller sees his own
  // account and nothing he could point at another server.
  page(
    `<h2 class="section">الإعدادات</h2>
    <div class="set-list">
    ${
      isManager()
        ? `<button class="card set-row" data-go="#/centreinfo">
      <span class="set-ico">${icon('gear')}</span>
      <span class="set-main">
        <b>بيانات السنتر</b>
        <span class="set-sub">
          <span class="set-sub-name" dir="auto">${esc(state.centre.name || '—')}</span>
          <span class="set-sub-meta">${[state.centre.phone, state.centre.website || state.centre.location].filter(Boolean).map((v) => `<span dir="ltr" style="unicode-bidi:isolate">${esc(v)}</span>`).join('<span class="set-dot">·</span>')}</span>
        </span>
      </span>
      <span class="set-chev">›</span>
    </button>`
        : ''
    }
    <div class="card set-line">
      ${kv('الحساب', `${state.account.name} — ${roleLabel(state.account.role)}`)}
    </div>
    <button class="card set-row" id="dl-open" type="button">
      <span class="set-main">
        <b>${esc(t('فتح التطبيق بقفل الجهاز'))}</b>
        <span class="set-sub">${esc(bioCred ? t('مفعّل') : t('مش مفعّل'))}</span>
      </span>
      <span class="set-chev">›</span>
    </button>
    <button class="card set-row" id="lang-open" type="button">
      <span class="set-main">
        <b>لغة التطبيق</b>
        <span class="set-sub">${esc(getLang() === 'en' ? 'English' : 'عربي')}</span>
      </span>
      <span class="set-chev">›</span>
    </button>
    ${isManager() ? papersEntryHtml() : ''}
    ${
      isManager()
        ? `    <button class="card set-row" data-go="#/sellers">
      <span class="set-main"><b>إدارة الحسابات</b></span>
      <span class="set-chev">›</span>
    </button>
    <button class="card set-row" data-go="#/lists">
      <span class="set-ico">${icon('list')}</span>
      <span class="set-main"><b>القوائم (فنادق / مراكب / رحلات)</b></span>
      <span class="set-chev">›</span>
    </button>`
        : ''
    }

    ${
      isManager()
        ? `<button class="card set-row" id="data-open" type="button">
      <span class="set-ico">${icon('download')}</span>
      <span class="set-main">
        <b>البيانات</b>
        <span class="set-sub">ملف المدير (Excel)، ونسخة كاملة، والرجوع من ملف، والنسخ اليومية.</span>
      </span>
      <span class="set-chev">›</span>
    </button>
    <input type="file" id="s-restore-file" accept="application/json,.json" hidden>`
        : ''
    }
    <div class="btn-row">
      <button class="ghost" id="s-out">خروج</button>
    </div>
    </div>`,
    { active: '', back: '#/home' },
  );

  const langOpen = $('#lang-open');
  if (langOpen) langOpen.onclick = () => langPickerSheet();
  const dlOpen = $('#dl-open');
  if (dlOpen) dlOpen.onclick = () => deviceLockSheet();
  const papersOpen = $('#papers-open');
  if (papersOpen) papersOpen.onclick = () => (location.hash = '#/papers');
  const dataOpen = $('#data-open');
  if (dataOpen) dataOpen.onclick = () => dataSheet();
  $('#s-out').onclick = () => {
    state.account = null;
    setSession(null);
    location.hash = '#/login';
  };
  const resetBtn = $('#reset-start');
  if (resetBtn) resetBtn.onclick = startReset;
  // The restore reads the file the picker hands it; the picker itself sits
  // behind the البيانات sheet, so the input stays on the page and only the
  // reading lives here.
  const restoreFile = $('#s-restore-file');
  if (restoreFile)
    restoreFile.onchange = async () => {
      const f = restoreFile.files && restoreFile.files[0];
      restoreFile.value = '';
      if (!f) return;
      await restoreBackup(f);
    };


}

// Everything this phone holds, in one file he can keep. The records go in as
// they are stored (encrypted) and the file carries the centre code, because a
// backup without the key cannot be read back on any phone, including this one
// after a reinstall.
// The same payload the download writes, built without touching the disk: the
// automatic backup needs exactly what the manual one produces, or two files of
// the same centre would restore differently.
async function buildBackupPayload() {
  const all = await new Promise((resolve) => {
    openDb().then((db) => {
      const t = db.transaction('records', 'readonly');
      const req = t.objectStore('records').getAll();
      req.onsuccess = () => resolve(req.result);
    });
  });
  const rows = await meta.all();
  const key = await meta.get('centreKey');
  const at = new Date();
  return {
    app: 'divebook',
    format: 2,
    at: at.toISOString(),
    centre: state.centre || (await meta.get('centre')) || {},
    centreCode: displayCode(key),
    centreKey: key,
    syncUrl: (await meta.get('syncUrl', '')) || '',
    // Everything the app keeps about itself, minus the sign-in: a restored
    // phone signs in again instead of waking up as whoever made the backup.
    meta: rows.filter((r) => r.k !== 'session'),
    records: all,
  };
}

async function exportBackup() {
  // A file with the centre key in it is the manager's to take.
  if (!isManager()) return null;
  const all = await new Promise((resolve) => {
    openDb().then((db) => {
      const t = db.transaction('records', 'readonly');
      const req = t.objectStore('records').getAll();
      req.onsuccess = () => resolve(req.result);
    });
  });
  const key = await meta.get('centreKey');
  const at = new Date();
  const payload = await buildBackupPayload();
  const blob = new Blob([JSON.stringify(payload, null, 1)], { type: 'application/json' });
  const hhmm = String(at.getHours()).padStart(2, '0') + String(at.getMinutes()).padStart(2, '0');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `divebook-backup-${todayISO()}-${hhmm}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  const live = all.filter((r) => !r.deleted).length;
  toast(`نزلت النسخة — ${live} سجل`);
  // The reset needs to know the file was actually made before it deletes
  // anything: a backup that silently failed is not a backup.
  return { live, total: all.length, file: a.download };
}

// --- the backup the app takes by itself --------------------------------
//
// Once a day, without him doing anything, kept for several days, and visible on
// the screen: a backup nobody can see is a backup nobody trusts.
//
// Where it lives: this phone's own local store (the same IndexedDB database as
// the records, but the local table), so seven copies of the centre never travel
// to the server or to another phone. Each copy is the same encrypted payload the
// «نزّل نسخة» button writes, so a restore from either behaves the same.
// How many: the last seven days; the eighth-oldest is dropped on the next run.
// If the phone is full: the oldest copy is dropped and the write is tried once
// more; if it still fails the settings screen says so instead of pretending.
const AUTO_BACKUP_KEEP = 7;
const AUTO_BACKUP_KEY = 'autoBackups';

async function autoBackupIndex() {
  return (await meta.get(AUTO_BACKUP_KEY)) || [];
}

async function autoBackup(force = false) {
  if (!(await meta.get('centreKey'))) return { skipped: 'no-centre' };
  const day = todayISO();
  const index = await autoBackupIndex();
  if (!force && index.some((b) => b.day === day)) return { skipped: 'done-today', day };
  let payload = null;
  try {
    payload = await buildBackupPayload();
  } catch (e) {
    await meta.set('autoBackupError', { day, at: new Date().toISOString(), why: 'build' });
    return { error: 'build' };
  }
  const text = JSON.stringify(payload);
  const live = (payload.records || []).filter((r) => !r.deleted).length;
  const entry = { day, at: new Date().toISOString(), live, bytes: text.length };
  const write = () => local.put('autobk:' + day, text);
  try {
    await write();
  } catch (e) {
    const oldest = index.slice().sort((a, b) => (a.day < b.day ? -1 : 1))[0];
    if (oldest) await local.remove('autobk:' + oldest.day).catch(() => {});
    try {
      await write();
    } catch (e2) {
      await meta.set('autoBackupError', { day, at: new Date().toISOString(), why: 'full' });
      return { error: 'full' };
    }
  }
  const next = [...index.filter((b) => b.day !== day), entry].sort((a, b) => (a.day < b.day ? 1 : -1));
  const keep = next.slice(0, AUTO_BACKUP_KEEP);
  for (const gone of next.slice(AUTO_BACKUP_KEEP)) await local.remove('autobk:' + gone.day).catch(() => {});
  await meta.set(AUTO_BACKUP_KEY, keep);
  await meta.set('autoBackupError', null);
  return { day, live, bytes: text.length, kept: keep.length };
}

async function restoreAutoBackup(day) {
  const text = await local.get('autobk:' + day);
  if (!text) return toast('النسخة دي مش موجودة على الجهاز', 'err');
  const f = new File([text], `divebook-backup-${day}.json`, { type: 'application/json' });
  await restoreBackup(f);
}

// The file the centre keeps, not the file the app keeps. A manager taking his
// bookings back wants a spreadsheet he can open anywhere: what was sold, to
// whom, for which boat, and who sold it — plus his people and his lists. It
// carries no centre key and no PIN material, because it is going to a person
// outside the app. The backup (نزّل نسخة) is the other file: the app's own, with
// the key in it, and it never leaves his hands.
async function exportHandover() {
  if (!isManager()) return;
  const rows = (state.bookings || [])
    .slice()
    .sort((a, b) => String(a.tripDate || '').localeCompare(String(b.tripDate || '')) || String(a.serial || '').localeCompare(String(b.serial || '')));
  if (!rows.length) return toast('مفيش حجوزات في السنتر', 'warn');
  const cols = ['التاريخ', 'السريل', 'الاسم', 'الجنسية', 'الباسبور', 'الفندق', 'الغرفة', 'الرحلة', 'المركب', 'البائع', 'أفراد', 'رضّع', 'العملة', 'السعر', 'المدفوع', 'الباقي', 'الحالة', 'ملاحظات'];
  const line = (b) => [
    b.tripDate || '',
    b.serial || '',
    partyLabel(b),
    b.nationality || '',
    b.passportNumber || '',
    b.hotel || '',
    b.room || '',
    b.tripName || '',
    boatPair(b.boatName) || b.boatName || '',
    b.sellerName || '',
    Number(b.pax || 1),
    Number(b.infants || 0),
    b.currency || currency(),
    Number(b.price || 0),
    Number(b.amountPaid || 0),
    b.writtenOff ? 0 : Math.max(0, Number(b.price || 0) - Number(b.amountPaid || 0)),
    b.cancelled ? 'ملغي' : b.writtenOff ? 'مشطوب' : b.noShow ? 'مجاش' : 'شغال',
    b.notes || '',
  ];
  const roleAr = { manager: 'مدير', seller: 'بائع', assistant: 'مساعد' };
  const people = (state.accounts || []).map((a) => [a.name || '', roleAr[a.role] || roleLabel(a.role) || '', a.active === false ? 'موقوف' : 'شغال']);
  const lists = [];
  for (const [type, label] of LIST_TYPES) {
    for (const it of (state.lists || []).filter((l) => l.type === type)) lists.push([label, it.name || '', it.active === false ? 'موقوف' : 'شغال']);
  }
  const pays = (state.payments || []).slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  const guestOf = (p) => {
    const b = (state.bookings || []).find((x) => x.id === p.bookingId);
    return b ? partyLabel(b) : '—';
  };
  const cashCols = ['التاريخ', 'السريل', 'الاسم', 'العملة', 'المبلغ', 'الطريقة', 'النوع', 'البائع'];
  const cashRows = pays.map((p) => [
    p.day || dayOf(p.at),
    p.serial || '',
    guestOf(p),
    p.currency || currency(),
    Number(p.amount || 0),
    payMethodLabel(p.method) || '',
    p.refund ? 'استرجاع' : 'تحصيل',
    p.byName || '',
  ]);
  const sheets = [
    { name: 'الحجوزات', rows: [cols, ...rows.map(line)] },
    { name: 'البائعين', rows: [['الاسم', 'الدور', 'الحالة'], ...people] },
    { name: 'القوايم', rows: [['النوع', 'الاسم', 'الحالة'], ...lists] },
    { name: 'الدفعات', rows: [cashCols, ...cashRows] },
  ];
  const blob = buildXlsx(sheets);
  const name = String((state.centre && state.centre.name) || 'centre').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 40) || 'centre';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `divebook-${name}-${todayISO()}.xlsx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`ملف المدير نزل — ${rows.length} حجز و${people.length} حساب`);
}

// «بدء من جديد»: the centre's own records go, its setup stays.
//
// Three steps and no shortcuts. The backup runs first and the reset refuses to
// go on without it — a file that never downloaded is not something he can fall
// back on. Then one screen says exactly what goes and what stays. Then the
// records are deleted the way the app deletes any record (a tombstone that
// syncs), so the server drops them and the next sync cannot bring them back.
const RESET_KINDS = ['booking', 'payment', 'capture', 'formprint', 'dayclose', 'log'];
const RESET_KEEP = 'الحسابات، الفنادق، الرحلات، المراكب، اسم السنتر ولوجو، كود السنتر، الاشتراك';

async function wipeCentreData() {
  if (!isManager()) return 0;
  let n = 0;
  for (const kind of RESET_KINDS) {
    const rows = await store.list(kind).catch(() => []);
    for (const row of rows) {
      await store.remove(row.id);
      n += 1;
    }
  }
  return n;
}

async function startReset() {
  if (!isManager()) return toast('ده للمدير بس', 'err');
  let backup = null;
  try {
    backup = await exportBackup();
  } catch (e) {
    backup = null;
  }
  if (!backup || !backup.file) {
    toast('النسخة الاحتياطية ما نزلتش — مفيش حاجة اتمسحت', 'err');
    return;
  }
  const counts = {};
  for (const kind of RESET_KINDS) counts[kind] = (await store.list(kind).catch(() => [])).length;
  const bits = [];
  if (counts.booking) bits.push(`${counts.booking} حجز`);
  if (counts.payment) bits.push(`${counts.payment} تحصيل`);
  if (counts.capture) bits.push(`${counts.capture} صورة باسبور`);
  if (counts.log) bits.push(`${counts.log} حركة في السجل`);
  const s = sheet(`<div class="pad form">
    <h3>بدء من جديد</h3>
    <p>هيتشال خالص من التليفون ومن السيرفر: ${bits.length ? esc(bits.join(' · ')) : 'مفيش حاجة'}.</p>
    <p class="hint">الضيوف والتكتات والتقارير كلها بتتبني من الحجوزات، فهي بتروح معاها.</p>
    <p>هيفضل زي ما هو: ${esc(RESET_KEEP)}.</p>
    <p class="hint">النسخة الاحتياطية نزلت: ${esc(backup.file)} — احتفظ بيها، هي الطريقة الوحيدة ترجّع بيها البيانات.</p>
    <label>اكتب كود السنتر عشان تأكد
      <input id="reset-code" dir="ltr" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-…">
    </label>
    <p class="hint">الكود هو اللي في الإعدادات ← اعرض كود السنتر. مفيش مسح من غيره.</p>
    <button class="primary danger-btn" id="reset-go">امسح وابدأ من جديد</button>
    <button class="ghost" id="reset-cancel">إلغاء</button>
  </div>`);
  const cancel = $('#reset-cancel');
  if (cancel) cancel.onclick = () => s.close();
  const go = $('#reset-go');
  if (go)
    go.onclick = async () => {
      // The last thing between a mis-tap and a wiped centre: he types the
      // centre's own code. A wrong code wipes nothing and says so.
      const typed = String(($('#reset-code') || {}).value || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
      const want = String(keyToCode(await meta.get('centreKey')) || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
      if (!typed || typed !== want) {
        toast('الكود غلط — مفيش حاجة اتمسحت', 'err');
        return;
      }
      go.disabled = true;
      go.textContent = 'بيمسح…';
      let n = 0;
      try {
        n = await wipeCentreData();
      } catch (e) {
        toast('حصلت مشكلة في المسح — النسخة معاك، جرّب تاني', 'err');
        go.disabled = false;
        go.textContent = 'امسح وابدأ من جديد';
        return;
      }
      s.close();
      await syncNow({ force: true }).catch(() => null);
      await reload();
      toast(`اتمسح ${n} سجل — السنتر بدأ من جديد`);
      location.hash = '#/home';
      route('#/home');
    };
}

// Put a backup back. It replaces what is on the phone, in one transaction, so
// a failure leaves the old data untouched rather than half of each. A delete
// made after the backup was taken stays deleted: a restore is not a way to
// bring back something somebody removed on purpose.
async function restoreBackup(file) {
  // Restoring replaces every record on this phone and pushes it to the centre.
  if (!isManager()) return toast('ده للمدير بس', 'err');
  let data = null;
  try {
    data = JSON.parse(await file.text());
  } catch (e) {
    return toast('الملف مش مقروء', 'err');
  }
  if (!data || data.app !== 'divebook' || !Array.isArray(data.records)) {
    return toast('الملف ده مش نسخة من التطبيق', 'err');
  }
  const key = data.centreKey || codeToKey(data.centreCode || '');
  if (!key) return toast('الملف مش فيه كود السنتر', 'err');
  const recs = data.records.filter((r) => r && r.id);
  const live = recs.filter((r) => !r.deleted).length;
  const bookings = recs.filter((r) => r.kind === 'booking' && !r.deleted).length;
  const when = data.at ? fmtDate(dayOf(data.at)) : '';
  const centreName = (data.centre && (data.centre.name || data.centre.phone)) || data.centreCode || '—';
  const here = state.bookings.length;
  const ok = await askOk({
    title: 'تستورد النسخة دي؟',
    body: `هيتمسح كل اللي على الجهاز ده ويتحط مكانه اللي في الملف. الملف: سنتر «${centreName}» — ${when}، فيه ${live} سجل حي من ${recs.length} سطر في الملف (منهم ${bookings} حجز). على الجهاز دلوقتي: ${here} حجز. اللي اتكتب على تليفون تاني بعد تاريخ النسخة مش في الملف، وهيرجع للتليفون ده مع أول مزامنة. مفيش رجوع بعد كده.`,
    ok: 'امسح وحط النسخة',
    danger: true,
  });
  if (!ok) return;
  // What the sheet promises is what happens: everything on this device becomes
  // the file's. Nothing of the device's survives — not a newer edit, not a
  // tombstone, not a row the device added after the export. The restored rows
  // are stamped now and marked to push, so the server is rolled back too; a
  // restore that only moved the phone would be undone by the next sync.
  const session = await meta.get('session').catch(() => null);
  // The phone's own language stays. A backup carries the language of the phone
  // that made it, and restoring one onto an English phone used to hand it back
  // in Arabic with no way to tell why.
  const phoneLang = getLang();
  const stamp = new Date().toISOString();
  const records = recs.map((r) => ({ ...r, updatedAt: stamp, dirty: 1 }));
  const metaRows = (data.meta || []).filter((m) => m && m.k && m.k !== 'session' && m.k !== 'centreKey');
  metaRows.push({ k: 'centreKey', v: key });
  try {
    await replaceAll({ records, meta: metaRows });
  } catch (e) {
    return toast('الرجوع فشل — البيانات القديمة زي ما هي', 'err');
  }
  await setCentreKey(key);
  await meta.set('lang', phoneLang).catch(() => {});
  setLang(phoneLang);
  // The file carries the device tag and the block of numbers the phone was
  // selling from. Restored onto a second phone, both would mint the same
  // offline serials — the same ticket number on two boats. This phone gets its
  // own tag and takes a fresh block from the centre, so the two can never
  // collide, and the numbers already on the file's tickets are protected by the
  // floor the server is asked for.
  await meta.set('deviceTag', null).catch(() => {});
  await meta.set('serialBlocks', {}).catch(() => {});
  await meta.set('serialBlocksTried', 0).catch(() => {});
  // The patches this phone was holding describe the data that has just been
  // replaced: replaying them over the file is what corrupted the restore.
  await store.clearPatches().catch(() => {});
  // Which rows are the file's, and from when. A patch older than this is not
  // applied to them, on this phone or on any phone that pulls them.
  await store.markRestored(records.map((r) => r.id), stamp).catch(() => {});
  // The session comes back only for the push, then it is gone: the restored
  // accounts are the file's, and the phone has to sign in against them.
  try {
    if (session) {
      await meta.set('session', session);
      const pushed = await syncNowFresh({ force: true });
      // The cursor goes to the version this phone has just written, so nothing
      // older than the restore is ever replayed on it.
      if (pushed && typeof pushed.cursor === 'number') await meta.set('lastSeq', pushed.cursor);
    }
  } catch (e) {
    /* the file is on the device; the server catches up on the next sync */
  }
  await meta.set('session', null).catch(() => {});
  await logEvent(`رجّع نسخة احتياطية (${live} سجل من ${when})`, { kind: 'backup' }).catch(() => {});
  toast('رجعت — ادخل بالرقم السري');
  setTimeout(() => location.reload(), 700);
}

// --- start -------------------------------------------------------------

boot().catch((e) => {
  console.error(e);
  app(`<div class="screen center"><h1>خطأ</h1><pre>${esc(String(e))}</pre></div>`);
});
