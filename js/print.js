// Printable documents.
//
// Two of them are Youssef's own paper forms, reproduced column for column and
// word for word from the .docx he sent:
//   SW-DS-01  Daily Boat Sheet — Pick-up / Boats / Payments
//   SW-BL-01  Boat List / Bootsliste — Snorkeling Trip
// Plus the manager's sales report and the customer ticket image.
//
// Everything prints black on white, on A4, in the orientation its own paper
// wants: the ticket and the day sheet are portrait, the boat list and the sales
// report are landscape. The two @page rules live in index.html and this file
// switches on the one that matches the sheet, so the dialog opens on A4 in the
// right direction by itself and nothing has to be changed by hand. The medical
// declaration is not printed from here at all: the guests sign the centre's own
// paper, and the app keeps only what the seller typed in the guest's notes.

import { esc, money, fmtDate, timeText, padSerial } from './ui.js';
import { qrSvg, qrMatrix, ticketPayload } from './qr.js';
import { boatPair } from './seed-boats.js';
import { iso3 } from './iso.js';
import { getLang } from './lang.js';

// A paper that follows the app's language asks this: the Arabic and the English
// side by side, chosen when the sheet is built. One switch governs every paper
// the centre's own staff read; the guest's ticket and the reception sheet are
// the two that do not follow it, and they say so where they are built.
//
// His rule (25 Dec): every paper prints English, in both app languages. The one
// exception is the reception sheet, which is his own design and stays Arabic;
// the guest ticket was already English. The Arabic of every label is still
// written beside its English in this file, so turning the papers back to the
// app's language is this one switch — but until he says so, it stays off.
export const PAPERS_FOLLOW_APP_LANGUAGE = false;
const P = (ar, en) => (PAPERS_FOLLOW_APP_LANGUAGE && getLang() === 'ar' ? ar : en);

// A printed count agrees with itself: one booking, two bookings. The paper is
// read by people who will notice «1 bookings», so every English count on every
// sheet goes through this.
const enPlural = (n, one, many) => `${n} ${Math.abs(Number(n) || 0) === 1 ? one : many}`;

// An emoji in a guest's name is a box on paper: the sheet's fonts carry no
// glyph for it, and a colour one prints as a grey blob. The record keeps the
// name exactly as it was typed; the paper drops what it cannot draw.
const stripEmoji = (v) => String(v == null ? '' : v)
  .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, '')
  .replace(/\s+/g, ' ')
  .trim();


// Nothing a stale sheet can be printed from: called before every print, and by
// any screen that decides there is nothing to print after all.
export function clearPrintArea() {
  document.querySelectorAll('#print-area').forEach((el) => el.remove());
  document.body.classList.remove('printing');
}

// Which page rule applies to the sheet in front of him. Both rules are in the
// page already; the one that does not match is switched off, so exactly one
// @page size is live when the print service reads the document.
function setPaper(landscape) {
  const mixed = landscape === 'mixed';
  const portrait = document.getElementById('pg-portrait');
  const land = document.getElementById('pg-landscape');
  const both = document.getElementById('pg-mixed');
  if (both) {
    both.disabled = !mixed;
    both.media = mixed ? 'all' : 'not all';
  }
  if (mixed) {
    if (portrait) { portrait.disabled = true; portrait.media = 'not all'; }
    if (land) { land.disabled = true; land.media = 'not all'; }
    return;
  }
  // Both switches are set: the disabled property and the media attribute. The
  // attribute is what holds the landscape rule off before any script runs, and
  // a rule left on `media="not all"` would never come back if only the property
  // were flipped.
  if (portrait) {
    portrait.disabled = !!landscape;
    portrait.media = landscape ? 'not all' : 'all';
  }
  if (land) {
    land.disabled = !landscape;
    land.media = landscape ? 'all' : 'not all';
  }
}

async function printDoc(inner, { landscape = false, page = '', paper = 'portrait', dir = '', after = null, mixed = false, onDone = null } = {}) {
  clearPrintArea();
  const area = document.createElement('div');
  area.id = 'print-area';
  area.className = (landscape ? 'a4 landscape' : 'a4') + (page ? ' ' + page : '');
  // A sheet that is written in English is laid out left to right even when the
  // app around it is Arabic: the guest holding the paper reads it, not the app.
  if (dir) area.setAttribute('dir', dir);
  // The page rule for this sheet is switched on before the print starts, and
  // the class on the sheet is what the stylesheet measures it by.
  setPaper(mixed ? 'mixed' : landscape);
  area.dataset.paper = paper;
  area.innerHTML = inner;
  document.body.appendChild(area);
  document.body.classList.add('printing');
  // The paper is display:none until the print starts, so its cells have no
  // width to measure while the print is being prepared. It is laid out
  // offscreen at the width it will print at, measured, and put back: without
  // this the fitter measured nothing and every word stayed at full size.
  const hidden = !area.clientWidth;
  // Measured at the narrowest page box the sheet has to survive (28mm margins:
  // 154mm of table in portrait, 241mm in landscape), so a name or a heading is
  // whole at every margin the sheet prints at.
  if (hidden) {
    area.classList.add('probe');
    area.dataset.paper = paper;
    // Offscreen the sheet would otherwise be measured at screen sizes: the
    // paper's own type goes on the cells first, so what is measured is what the
    // printer will draw.
    area.querySelectorAll('.bl-grid td, .bl-grid th, .rf-grid td, .rf-grid th').forEach((el) => {
      el.style.fontSize = (el.tagName === 'TH' ? (el.closest('.bl-grid') ? 8.5 : 6.4) : 10.4) + 'px';
    });
  }
  // The centre's logo is the only image on the sheet, and it is already the
  // centre's own data URI from settings: nothing to swap in here, only to make
  // sure it has decoded before the printer reads the page.
  await printLogoReady.catch(() => {});
  await Promise.all([...area.querySelectorAll('img')].map((img) => (img.decode ? img.decode().catch(() => {}) : null)));
  fitBoats(area);
  fitCells(area, hidden);
  // A sheet that lays itself out (the day close cuts its own pages) does it
  // here, while the paper is still measured at its printed width.
  if (after) {
    try {
      after(area);
    } catch (e) {
      if (typeof window !== 'undefined') window.__afterErr = String((e && e.message) || e);
    }
  }
  if (hidden) area.classList.remove('probe');
  const keep = window.__keepPrint === true;
  const cleanup = () => {
    if (keep) return; // inspection hook: leave the print layout in place
    document.body.classList.remove('printing');
    area.remove();
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  // The next document of a pack waits for this one to be finished with, not for
  // a bare timer: a dialog that is slow or cancelled must not have a second
  // sheet land on top of it. afterprint is the phone saying it is done; the
  // timer is only the fallback for a browser that never says so.
  if (onDone) {
    let fired = false;
    const next = () => {
      if (fired) return;
      fired = true;
      window.removeEventListener('afterprint', next);
      clearTimeout(fallback);
      onDone();
    };
    const fallback = setTimeout(next, 6000);
    window.addEventListener('afterprint', next);
  }
  // Kept for the browser's own Print menu: a print started there never calls
  // this function, and without the sheet on the page it would print the screen
  // instead. Rebuilt only while it is the thing he just printed.
  lastSheet = { inner, opts: { landscape, page, paper, dir, after, mixed, onDone }, at: Date.now() };
  window.print();
  setTimeout(cleanup, 1500);
}

// A print started from the browser's menu, seconds after the app's own print:
// put the same sheet back so the paper is the sheet, mark and all.
let lastSheet = null;
window.addEventListener('beforeprint', () => {
  if (document.getElementById('print-area')) return;
  if (!lastSheet || Date.now() - lastSheet.at > 3 * 60 * 1000) return;
  printDoc(lastSheet.inner, lastSheet.opts);
});

// A single-line boat field holds the Arabic name and the English in brackets.
// If both will not fit the field, the bracket goes: the Arabic stays and the
// type is never shrunk to squeeze it in.
function fitBoats(root) {
  const probe = document.createElement('canvas').getContext('2d');
  root.querySelectorAll('.bfit').forEach((el) => {
    const en = el.querySelector('.ben');
    if (!en) return;
    const cs = getComputedStyle(el);
    probe.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const avail = el.clientWidth || (el.parentElement && el.parentElement.clientWidth) || 0;
    if (avail && probe.measureText(el.textContent.trim()).width > avail - 1) en.remove();
    if (!avail) return;
    // Still too wide with the English gone: bring the type down a step at a time
    // (never below 8pt), and only then let it wrap. A name is never clipped.
    const set = () => {
      const cs2 = getComputedStyle(el);
      probe.font = `${cs2.fontStyle} ${cs2.fontWeight} ${cs2.fontSize} ${cs2.fontFamily}`;
      return probe.measureText(el.textContent.trim()).width;
    };
    let guard = 0;
    while (set() > avail - 1 && guard < 6) {
      const size = parseFloat(getComputedStyle(el).fontSize) || 11;
      if (size <= 8) break;
      el.style.fontSize = `${size - 0.5}px`;
      guard += 1;
    }
    if (set() > avail - 1) el.classList.add('wraps');
  });
}

// A value that is one long word shrinks its own cell's type rather than being
// cut in half: a guest reading "Ann" over "a" on the boat list is the thing he
// called unprofessional. Words still wrap between words, never inside one.
function fitCells(root, probing) {
  // Measured with the cell's own font, against the width the cell will have on
  // paper. scrollWidth rounds to whole pixels and misses a word that sits
  // inside its padding, which is exactly how "Maximiliane" printed with its
  // last letter on the border. A break is allowed after a space and after a
  // hyphen, so a hyphenated surname is measured in the pieces that can go on
  // separate lines. Headers are fitted the same way: a heading that cannot fit
  // a narrow page box shrinks its own type instead of printing "Zimme".
  const probe = document.createElement('canvas').getContext('2d');
  root
    .querySelectorAll('.bl-grid tbody td, .rf-grid tbody td, .bl-grid thead th, .rf-grid thead th')
    .forEach((el) => {
      const cs = getComputedStyle(el);
      // Offscreen the cell carries the screen padding, not the paper one: a
      // paper cell keeps about 2mm for its own padding, and a fit that forgets
      // it leaves the text touching the border on paper.
      const pad = probing ? 4 : parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
      const inner = el.clientWidth - pad;
      const base = parseFloat(cs.fontSize);
      if (!inner || inner < 4 || !base) return;
      probe.font = `${cs.fontStyle} ${cs.fontWeight} ${base}px ${cs.fontFamily}`;
      const tokens = (el.textContent || '').trim().split(/\s+/)
        .flatMap((t) => t.split(/(?<=-)/)).filter(Boolean);
      const widest = tokens.reduce((m, t) => Math.max(m, probe.measureText(t).width), 0);
      if (!widest) return;
      // A hair of room, not just "not over": text that ends on the border reads
      // as cut on paper even when every letter is there.
      let size = base;
      let guard = 0;
      while (widest * (size / base) > inner - 1.5 && size > 4.2 && guard < 60) {
        size = Math.round((size - 0.15) * 100) / 100;
        guard++;
      }
      if (size < base) el.style.fontSize = size + 'px';
    });
  // The hotel name is the one cell whose whole string has to sit on one line:
  // "Grand Waterworld Makadi" wraps to two lines, every row on the sheet grows
  // with it, and twenty guests then spill onto a second page. Every word fits
  // on its own, so the pass above leaves it alone; this one measures the whole
  // name and shrinks the type until the row is one line again. There is a floor,
  // and a name too long even for that still wraps rather than being cut.
  root.querySelectorAll('.bl-grid tbody td.bl-hotel').forEach((el) => {
    const cs = getComputedStyle(el);
    const pad = probing ? 4 : parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const inner = el.clientWidth - pad;
    const base = parseFloat(el.style.fontSize || cs.fontSize);
    const text = (el.textContent || '').trim();
    if (!inner || !base || !text) return;
    probe.font = `${cs.fontStyle} ${cs.fontWeight} ${base}px ${cs.fontFamily}`;
    const whole = probe.measureText(text).width;
    if (whole <= inner - 1.5) return;
    let size = base;
    let guard = 0;
    while (whole * (size / base) > inner - 1.5 && size > 6.4 && guard < 80) {
      size = Math.round((size - 0.1) * 100) / 100;
      guard++;
    }
    if (size < base) el.style.fontSize = size + 'px';
  });
  // A hotel name that fits word by word still wraps as a whole — «Sunrise Arabian
  // Beach Resort» put two lines in one cell and made every row of that boat
  // taller, and twenty guests then spill onto a second page. This pass measures
  // the whole name and shrinks the type until the cell is one line again, with a
  // floor, so a name too long even for that wraps rather than being cut.
  root.querySelectorAll('.bl-grid tbody td.bl-hotel, .sf-table tbody td.sf-hotel').forEach((el) => {
    const cs = getComputedStyle(el);
    const pad = probing ? 4 : parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const inner = el.clientWidth - pad;
    const base = parseFloat(el.style.fontSize || cs.fontSize);
    const text = (el.textContent || '').trim();
    if (!inner || !base || !text) return;
    probe.font = `${cs.fontStyle} ${cs.fontWeight} ${base}px ${cs.fontFamily}`;
    const whole = probe.measureText(text).width;
    if (whole <= inner - 1.5) return;
    let size = base;
    let guard = 0;
    const floor = el.classList.contains('sf-hotel') ? 6.2 : 6.4;
    while (whole * (size / base) > inner - 1.5 && size > floor && guard < 80) {
      size = Math.round((size - 0.1) * 100) / 100;
      guard++;
    }
    if (size < base) el.style.fontSize = size + 'px';
  });

}
// A boat name for a printed field. A boat has one name now, so the field
// prints exactly what he typed and nothing rides on a second line.
function boatField(name) {
  return `<b class="bfit">${esc(String(name || ''))}</b>`;
}

// The papers carry the centre's own logo from settings and nothing else: the
// app ships no brand mark, so there is nothing to load or decode here. A centre
// that has not uploaded a logo yet prints an empty frame instead, which is
// honest, where another company's mark would not be.
const printLogoReady = Promise.resolve();

// An empty framed box, the size the logo prints at, for a centre that has not
// uploaded one. The sheet is obviously waiting for its own mark.
function emptyLogoBox(w, h) {
  // No logo is no logo: the space stays so the head keeps its shape, and nothing
  // is printed in it. The word «LOGO» used to be printed there, and a paper that
  // goes to a guest or to the coast guard must not carry a placeholder.
  return `<span class="doc-logo doc-logo-empty" style="width:${Number(w) || 120}px;height:${Number(h) || 40}px;border:0"></span>`;
}

// The company identity on the papers that leave the office: the logo and the
// name at the top of the sheet. The centre's own logo when he uploaded one,
// the app's asset otherwise, sized so it prints inside the A4 margin.
// What goes at the BOTTOM of every paper: the centre's phone and address, so a
// sheet found on a boat or a desk says who to ring. Empty fields print nothing
// at all — a label with no number under it reads as a fault on the paper.
// Emoji do not print. The A4 faces carry no glyph for them, so every one comes
// out as an empty box on the paper while the screen shows it fine. They are
// dropped from the PAPER only — the record keeps the name exactly as typed.
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{1F1E6}-\u{1F1FF}\u{2B00}-\u{2BFF}]/gu;
function paperName(s) {
  return String(s == null ? '' : s).replace(EMOJI_RE, '').replace(/\s+/g, ' ').trim();
}

function contactLine(centre = {}) {
  const phone = String(centre.phone || '').trim();
  // The centre's website, printed exactly as he typed it — no https:// added,
  // no path stripped. An old record that still holds the postal address under
  // `location` keeps printing it rather than losing the line silently.
  const site = String(centre.website || centre.location || '').trim();
  // The centre's email is its own address on its own paper: a guest or a coast
  // guard with a sheet in hand can write to it as easily as ring it.
  const email = String(centre.email || '').trim();
  const parts = [phone, site, email].filter(Boolean);
  if (!parts.length) return '';
  return `<span class="doc-contact">${parts
    .map((p) => `<span dir="ltr">${esc(p)}</span>`)
    .join(' &nbsp;·&nbsp; ')}</span>`;
}

function brandHead(centre = {}) {
  // The head of a sheet is the centre's own identity. Nothing of the app's own
  // branding goes on paper: the maker is named once, in the footer.
  const own = String(centre.logo || '').trim();
  const name = String(centre.name || '').trim();
  // The centre's own mark and its own name, or an empty frame and a rule where
  // they go. A paper is never given a name or a logo that is not the centre's:
  // a sheet in a guest's hand has to say which centre sold it.
  return `<div class="doc-brand-head">
    ${own ? `<img class="doc-logo" src="${esc(own)}" alt="${esc(name)}" decoding="sync" width="120" height="40">` : emptyLogoBox(120, 40)}
    <div class="doc-brand-text">${
      name ? `<div class="doc-brand-centre">${esc(name)}</div>` : '<span class="doc-name-empty"><i>CENTRE NAME</i></span>'
    }</div>
  </div>`;
}

// The logo on a sheet. A centre that set its own shows it; a centre that set
// none shows nothing rather than somebody else's wordmark, except the app's own
// install (no name, or the name it ships with), which keeps the printed mark.
// The ticket's mark: the centre's logo when it has one, and when it has not, a
// monogram in the app's own colours. An empty frame reads as a broken image on a
// sheet he is about to hand to a guest.
function centreMark(centre = {}, w = 120, h = 40) {
  const name = String(centre.name || '').trim();
  const own = String(centre.logo || '').trim();
  if (own) return `<div class="dt-logo"><img src="${esc(own)}" alt="${esc(name)}" width="${w}" height="${h}"></div>`;
  const letter = (name.match(/[\p{L}\p{N}]/u) || ['O'])[0].toUpperCase();
  return `<div class="dt-mono" aria-label="${esc(name)}">${esc(letter)}</div>`;
}

function logoFor(centre = {}, w = 150, h = 50) {
  const name = String(centre.name || '').trim();
  const own = String(centre.logo || '').trim();
  if (own) return `<img class="doc-logo" src="${esc(own)}" alt="${esc(name)}" decoding="sync" width="${w}" height="${h}">`;
  return emptyLogoBox(w, h);
}

function header(centre, title, sub) {
  return `<header class="doc-head">
    ${brandHead(centre)}
    <div class="doc-title">${esc(title)}</div>
    ${sub ? `<div class="doc-sub">${esc(sub)}</div>` : ''}
  </header>`;
}

// The time a guest was scanned onto the boat, in 24h, or blank.
function boardTime(b) {
  if (!b || !b.boardedAt) return '';
  const d = new Date(b.boardedAt);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const tick = '☐';
const ticked = '☑';

// Who is actually on the boat for one booking: the people written on it, and
// never fewer than the number the seller sold. A booking sold as three with one
// name on it is three people; a booking sold as one with a second name added is
// two. Every paper counts from here, so the day sheet, the boat list and the
// CDWS notice cannot disagree about who is on the boat.
function namedPeople(b) {
  const named = (g) => !!(g && (g.firstName || g.lastName || g.passportNumber));
  return 1
    + (Array.isArray(b && b.guests) ? b.guests.filter(named).length : 0)
    + (Array.isArray(b && b.infantGuests) ? b.infantGuests.filter(named).length : 0);
}
function infantsOf(b) {
  const named = (g) => !!(g && (g.firstName || g.lastName || g.passportNumber));
  const written = Array.isArray(b && b.infantGuests) ? b.infantGuests.filter(named).length : 0;
  return Math.max(written, Number((b && b.infants) || 0) || 0);
}
function headsOf(b) {
  const declared = (Number((b && b.pax) || 1) || 1) + (Number((b && b.infants) || 0) || 0);
  return Math.max(namedPeople(b), declared);
}

// A snorkel booking carries no kit and no dive level. The paper tells the two
// apart by the booking's own flag, and by a trip that is a snorkel trip even
// when the ticket was written before the flag existed.
const isSnorkelBooking = (b) => !!b && (b.snorkelOnly || tripIsSnorkel(b.tripName));

function ageAt(dob, onISO) {
  if (!dob || !onISO) return '';
  const [y1, m1, d1] = dob.split('-').map(Number);
  const [y2, m2, d2] = onISO.split('-').map(Number);
  if (!y1 || !y2) return '';
  let age = y2 - y1;
  if (m2 < m1 || (m2 === m1 && d2 < d1)) age -= 1;
  return age >= 0 && age < 130 ? String(age) : '';
}

// --- the shared frame --------------------------------------------------
//
// One shape for every sheet the centre prints: the mark, the sheet's title in
// Arabic, the centre, the date with its Arabic weekday, the print time, a gold
// rule under it, and a footer that names the centre, the form and the page. The
// day close was built this way first and he asked for the rest to match it, so
// the frame lives here once and every sheet calls it.
const AR_WD = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const AR_MO = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
// Latin digits on the paper too, for the reason arDigits gives in app.js: one
// system on the screen and on the sheet.
const arD = (v) => String(v == null ? '' : v);

// «السبت 19 ديسمبر 2026» — the paper is Arabic whatever the app language is.
export function arabicDay(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  return `${AR_WD[new Date(y, m - 1, d).getDay()]} ${arD(d)} ${AR_MO[m - 1]} ${arD(y)}`;
}

// The phone's own day, never the UTC one: see dayOf() in app.js.
function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function clockNow() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// The head of every sheet: title, centre, date, print time, gold rule, footer.
function sheetFrame({ centre = {}, title, sub = '', dateLabel = '', printTime = '', form = '', rev = '01', body = '', pages = 1, pageNo = 1, extraClass = '', frameLang = 'en' }) {
  // The centre's own papers were Arabic before the app spoke English, and one
  // of them still is: the reception sheet prints with its own Arabic frame, so
  // a paper is never half Arabic and half English.
  const arFrame = frameLang === 'ar';
  const centreName = String(centre.name || '');
  return `<div class="sf${extraClass ? ' ' + extraClass : ''}">
    <div class="sf-head">
      ${logoFor(centre, 150, 50)}
      <div class="sf-titles">
        <div class="sf-title">${esc(title)}</div>
        ${sub ? `<div class="sf-sub">${esc(sub)}</div>` : ''}
        <div class="sf-centre">${esc(centreName)}</div>
      </div>
      <div class="sf-meta">
        ${dateLabel ? `<div><span>${arFrame ? 'التاريخ' : 'Date'}</span><b>${esc(dateLabel)}</b></div>` : ''}
        ${printTime ? `<div><span>${arFrame ? 'وقت الطباعة' : 'Printed'}</span><b dir="ltr">${esc(printTime)}</b></div>` : ''}
      </div>
    </div>
    <div class="sf-rule"></div>
    ${body}
    <div class="sf-foot">
      <span>${esc(centreName)}${form ? ` &nbsp;·&nbsp; ${esc(form)}` : ''}${rev ? ` &nbsp;·&nbsp; ${arFrame ? 'مراجعة' : 'Rev.'} ${esc(rev)}` : ''}</span>
      ${contactLine(centre)}
      <span class="sf-od">Octode</span>
      ${pages ? `<span>${arFrame ? `صفحة ${arD(pageNo)} من ${arD(pages)}` : `Page ${arD(pageNo)} of ${arD(pages)}`}</span>` : ''}
    </div>
  </div>`;
}

// One row per ROOM, not per booking. Reception hands out keys and towels by
// room: a family of four in 412 is one line saying 412 and four. The names are
// on the boat list, which carries every passport as well. Two bookings in the
// same room collapse into that room's line, guests and money added together.
function roomsOf(list, currency = 'EUR') {
  const map = new Map();
  for (const r of list || []) {
    const key = String(r.room || '').trim() || '—';
    const cur = r.currency || currency;
    const row = map.get(key) || { room: key, guests: 0, paid: new Map(), due: new Map(), arrived: 0, count: 0 };
    row.guests += headsOf(r);
    row.count += 1;
    row.paid.set(cur, Math.round(((row.paid.get(cur) || 0) + Number(r.amountPaid || 0)) * 100) / 100);
    const due = r.writtenOff ? 0 : Math.max(0, Math.round((Number(r.price || 0) - Number(r.amountPaid || 0)) * 100) / 100);
    row.due.set(cur, Math.round(((row.due.get(cur) || 0) + due) * 100) / 100);
    if (r.boardedAt) row.arrived += 1;
    map.set(key, row);
  }
  return [...map.values()];
}

// The name the desk says out loud: the ticket holder. guests[] holds the
// ADDITIONAL guests only — the holder is the booking itself — so reading
// guests[0] printed a family member's name on the paper the desk uses to find
// the guest. The holder first, then the party, as the app's guestList() orders
// them.
function firstGuestName(r) {
  const extra = (r && r.guests && r.guests[0]) || null;
  const first = (r && r.firstName) || (extra && extra.firstName) || '';
  const last = (r && r.lastName) || (extra && extra.lastName) || '';
  return paperName(stripEmoji(first + ' ' + last));
}

// --- ورقة اليوم SW-DS-01 ----------------------------------------------
//
// Arabic first: this sheet is read by the boat master and the guide at the
// gangway, not by an inspector. Only the form number stays in Latin, because
// that is the number the office files it under.
function dailySheetHtml({ centre = {}, date, groups, currency = 'EUR' }) {
  // Twelve rows a table, not eight: eight cut a boat of nine into a block of
  // eight and a block of one with the whole head repeated and half a page left
  // empty.
  const PER_TABLE = 12;
  const MIN_ROWS = 4;
  // A boat with nobody on it is not a boat of the day: four empty blocks and a
  // page of paper saying «0» is paper nobody reads.
  const live = (groups || []).filter((g) => (g.rows || []).length);

  // One row of the paper. The kit is the ticket's own: the seller's ticks at
  // booking, in the order he ticked them, and nothing at all for a guest he
  // ticked nothing for.
  const rowHtml = (r, n, withKit) => {
    const price = Number(r.price || 0);
    const paid = Number(r.amountPaid || 0);
    // A balance the manager wrote off is not owed: the day sheet says so in the
    // column where the figure would have been, so the paper and the close
    // screen tell the same story.
    const rest = r.writtenOff ? 0 : Math.max(price - paid, 0);
    return `<tr>
        <td class="c">${arD(n)}</td>
        <td class="ltr" style="white-space:nowrap;font-size:6.6pt;padding-right:2mm">${esc(padSerial(r.serial))}${boardTime(r) ? `<br><span class="boarded">${boardTime(r)}</span>` : ''}</td>
        <td style="overflow:hidden">${esc(firstGuestName(r))}</td>
        <td class="c">${esc(r.room || '')}</td>
        <td>${esc(r.hotel || '')}</td>
        <td class="c">${esc(Math.max(1, headsOf(r) - infantsOf(r)))}</td>
        <td class="c">${esc(infantsOf(r))}</td>
        ${withKit ? `<td class="eq">${esc(kitWordsEn(r))}</td>` : ''}
        <td class="num">${r.writtenOff ? `<span class="cxl-tag">${P('مشطوب', 'WRITTEN OFF')}</span>` : esc(money(rest, r.currency || currency))}</td>
        <td class="num">${esc(money(paid, r.currency || currency))}</td>
        <td class="c">${r.boardedAt ? '<b>&#9745;</b>' : '&#9744;'}</td>
        <td class="ds-note">${esc(String(r.notes || '').trim().slice(0, 26))}</td>
      </tr>`;
  };

  const openTable = (withKit) => `<table class="ds-table">
        <thead><tr>
          <th class="c" style="width:6mm">#</th>
          <th style="width:31mm">${P('رقم التكت', 'Ticket No.')}</th>
          <th style="width:28mm">${P('الاسم', 'Name')}</th>
          <th class="c" style="width:12mm">${P('الأوضة', 'Room')}</th>
          <th>${P('الفندق', 'Hotel')}</th>
          <th class="c" style="width:8mm">${P('أفراد', 'Pax')}</th>
          <th class="c" style="width:7mm">${P('رضّع', 'Inf')}</th>
          ${withKit ? `<th style="width:22mm">${P('العدة', 'Equipment')}</th>` : ''}
          <th class="num" style="width:17mm">${P('الباقي', 'Balance')}</th>
          <th class="num" style="width:15mm">${P('المدفوع', 'Paid')}</th>
          <th class="c" style="width:11mm">${P('وصل', 'Arrived')}</th>
          <th style="width:12mm">${P('ملاحظات', 'Notes')}</th>
        </tr></thead><tbody>`;

  // The money total for a boat: the man counting the drawer should not add nine
  // lines in his head on a moving boat. It is the whole boat, divers and
  // snorkelers together, and it sits once, at the end of the boat's tables.
  const moneyTotal = (all) => {
    const paid = new Map();
    const due = new Map();
    for (const r of all) {
      const c = r.currency || currency;
      paid.set(c, Math.round(((paid.get(c) || 0) + Number(r.amountPaid || 0)) * 100) / 100);
      const rest = r.writtenOff ? 0 : Math.max(0, Math.round((Number(r.price || 0) - Number(r.amountPaid || 0)) * 100) / 100);
      due.set(c, Math.round(((due.get(c) || 0) + rest) * 100) / 100);
    }
    const figs = (m) => [...m.entries()].filter(([, v]) => v).map(([c, v]) => money(v, c)).join(' + ') || money(0, currency);
    return `<div class="ds-money-total" style="display:flex;justify-content:flex-end;font-size:8.5pt;padding:1.2mm 2mm;border-top:.35mm solid #000;font-weight:700"><b style="margin-inline-end:8mm">${P('الإجمالي', 'Total')}</b> <span style="margin-inline-end:8mm">${P('المدفوع', 'Paid')} ${esc(figs(paid))}</span> <span>${P('الباقي', 'Remaining')} ${esc(figs(due))}</span></div>`;
  };

  // Every table on the paper, in reading order: the divers of a boat, then its
  // snorkelers, each cut into pages of twelve. A boat of only one kind gets one
  // table, and a snorkel ticket never reaches the table that carries the
  // equipment column.
  const units = [];
  live.forEach((g, i) => {
    const rows = g.rows || [];
    const kinds = [
      { kind: 'divers', rows: rows.filter((r) => !isSnorkelBooking(r)) },
      { kind: 'snorkelers', rows: rows.filter((r) => isSnorkelBooking(r)) },
    ].filter((k) => k.rows.length);
    kinds.forEach((k, ki) => {
      const parts = Math.max(1, Math.ceil(k.rows.length / PER_TABLE));
      for (let p = 0; p < parts; p++) {
        units.push({
          g,
          i,
          kind: k.kind,
          all: k.rows,
          part: p,
          parts,
          slice: k.rows.slice(p * PER_TABLE, p * PER_TABLE + PER_TABLE),
          last: ki === kinds.length - 1 && p === parts - 1,
        });
      }
    });
  });
  if (!units.length) return '';

  // A table is drawn on its own: the boat line above it when it starts a page or
  // follows another boat, its own kind and its own count always, then its rows.
  const drawUnit = (u, showHead) => {
    const slot = String(u.g.slot || '').toUpperCase();
    const am = slot === 'AM' ? ticked : tick;
    const pm = slot === 'PM' ? ticked : tick;
    // AM then PM, always that way round on paper. The pair is its own
    // left-to-right run so the tick cannot swap ends.
    const slots = `<span class="ds-slot" dir="ltr"><span class="ds-box"><b>${am}</b> AM</span><span class="ds-box"><b>${pm}</b> PM</span></span>`;
    const head = showHead
      ? `<div class="ds-boat-head">
        <span class="ds-num${u.part ? ' ds-cont' : ''}">${u.part ? 'cont.' : arD(u.i + 1)}</span>
        <span class="ds-k">${P('المركب', 'Boat')}</span> ${boatField(u.g.boatName)}
        <span class="ds-k">${P('الرحلة', 'Trip')}</span> <b>${esc(u.g.tripName || '')}</b>
        ${u.g.time ? `<span class="ds-k">${P('التحرك', 'Departs')}</span> <b class="nw" dir="ltr">${esc(timeText(u.g.time, u.g.slot))}</b>` : ''}
        ${slots}
      </div>`
      : '';
    const paxTotal = u.all.reduce((n, r) => n + headsOf(r), 0);
    const label = u.kind === 'divers' ? P('غطس', 'Divers') : P('سنوركل', 'Snorkelers');
    const kindLine = `<div class="ds-kind"><b>${label}</b> <span class="ds-total">${enPlural(u.all.length, 'booking', 'bookings')} &nbsp;·&nbsp; ${enPlural(paxTotal, 'guest', 'guests')}</span>${
      u.parts > 1 ? ` <span class="ds-k">— rows ${arD(u.part * PER_TABLE + 1)}–${arD(Math.min((u.part + 1) * PER_TABLE, u.all.length))} of ${arD(u.all.length)}</span>` : ''
    }</div>`;
    // A short table keeps a short shape: padding every table to twelve rows is
    // what pushed the footer onto a page of its own.
    const filled = u.slice.map((r, n) => rowHtml(r, u.part * PER_TABLE + n + 1, u.kind === 'divers'));
    const pad = Math.min(PER_TABLE, Math.max(u.slice.length, MIN_ROWS));
    const blanks = u.kind === 'divers' ? 12 : 11;
    while (filled.length < pad) filled.push(`<tr>${'<td></td>'.repeat(blanks)}</tr>`);
    return `<section class="ds-boat">${head}${kindLine}${openTable(u.kind === 'divers')}${filled.join('')}</tbody></table>${u.last ? moneyTotal(u.g.rows || []) : ''}</section>`;
  };

  // Pages are filled by what fits, not a fixed count per sheet: a block head,
  // the kind line, the column heads and a row each, with a margin kept back so
  // the footer never lands alone.
  const BUDGET = 232; // mm of blocks a page holds, after the frame and footer
  const heightOf = (u) => {
    const shown = Math.max(u.slice.length, MIN_ROWS);
    return 8 + 4 + 5 + shown * 4 + (u.last ? 6 : 0);
  };
  const pages = [];
  let page = [];
  let used = 0;
  for (const u of units) {
    const h = heightOf(u);
    if (page.length && used + h > BUDGET) {
      pages.push(page);
      page = [];
      used = 0;
    }
    page.push(u);
    used += h;
  }
  if (page.length) pages.push(page);

  const pageHtml = (pageUnits) => {
    let prev = null;
    const blocks = pageUnits.map((u) => {
      // The boat line prints when the page starts, when the boat changes, and
      // on every continuation table: a table that carries on from the top of a
      // page still names its boat. The snorkelers under the divers do not
      // repeat it, because they are the same boat.
      const showHead = !prev || prev.g !== u.g || u.part > 0;
      const html = drawUnit(u, showHead);
      prev = u;
      return html;
    });
    return `<div class="ds-page">
      ${sheetFrame({
        centre,
        title: P('ورقة اليوم', 'Day Sheet'),
        sub: P('الصعود / المراكب / الفلوس', 'Boarding / Boats / Money'),
        dateLabel: fmtDate(date),
        printTime: clockNow(),
        form: 'SW-DS-01',
        frameLang: PAPERS_FOLLOW_APP_LANGUAGE && getLang() === 'ar' ? 'ar' : 'en',
        pages: pages.length,
        body: `<table class="ds-meta"><tr>
          <td class="ds-meta-date"><b>${P('التاريخ', 'Date')}</b> ${esc(fmtDate(date))}</td>
          <td class="ds-meta-note">${P('أفراد = كبار &nbsp;|&nbsp; رضّع = رضّع &nbsp;|&nbsp; الباقي = لسه ما اتدفعش &nbsp;|&nbsp; <b>الصفوف والضيوف: تاريخ الرحلة اللي فوق. الفلوس: مدفوع وباقي كل تكت لوحده، مش كاش اليوم.</b>', "Pax = adults &nbsp;|&nbsp; Inf = infants &nbsp;|&nbsp; Balance = still unpaid &nbsp;|&nbsp; <b>Rows and guests: the trip date above. Money: each ticket's own paid and balance, not the day's cash.</b>")}</td>
        </tr></table>
        ${blocks.join('')}`,
      })}
    </div>`;
  };
  return pages.map(pageHtml).join('');
}

export function printDailyBoatSheet(opts) {
  printDoc(dailySheetHtml(opts), { page: 'page-ds', dir: P('rtl', 'ltr') });
}

// --- SW-BL-01 Boat List / Bootsliste ----------------------------------

// The heads in the app's language. The English is the form's own words; the
// Arabic is the same column for a centre reading the app in Arabic.
const BL_AR = {
  '# Nr.': 'م',
  'First Name': 'الاسم',
  'Last Name': 'اسم العائلة',
  'Birth Date': 'تاريخ الميلاد',
  'Country': 'البلد',
  'Sex': 'النوع',
  'Passport No.': 'رقم الباسبور',
  'Hotel Name': 'الفندق',
  'Room': 'الأوضة',
  'S1': 'م١',
  'S2': 'م٢',
  'S3': 'م٣',
};
const BL_COLS = [
  // A4 portrait inside a 12mm margin is 186mm of table. Every column has its
  // width here and the widths add up to exactly that, so nothing has to be
  // squeezed by the browser and no header can slide under its neighbour.
  //
  // The two name columns are the widest of the text columns on purpose: "Anna"
  // broke into "Ann" and "a" at 21mm, which is the sort of thing a guest reads
  // as a broken paper. The passport and hotel columns give up a little to pay
  // for it, and anything that still cannot fit shrinks its own cell's type.
  // Percentages of the sheet, not millimetres: the widths then add up to
  // exactly 100% of whatever the printer gives, so a narrower page box narrows
  // the columns instead of pushing the first ones off the left edge.
  // The last two columns (Boarded / An Bord and Waiver Signed / Erkl. unterz.)
  // are gone: he ticks those on the paper, and the room they took was what
  // squeezed the names. Their width went to the two name columns and to the
  // hotel, which is the one that used to wrap onto a second line.
  ['# Nr.', 'c', '4.2%'],
  // He read the sheet and said the names had far more room than they need and
  // the hotel far less. The two name columns give up nineteen points between
  // them — enough left for the longest family name on one line — and the hotel
  // takes almost all of it, because a real hotel name is three or four words
  // long and it is the one thing on this sheet a driver has to read.
  ['First Name', '', '12.5%'],
  ['Last Name', '', '15.5%'],
  ['Birth Date', 'c', '9.6%'],
  ['Country', 'c', '8.2%'],
  ['Sex', 'c', '5.4%'],
  ['Passport No.', 'c', '10.5%'],
  // He asked for the flag chips off this sheet entirely: they were read as
  // noise at the gangway and the paper is not where a minor is flagged. Their
  // width went to the hotel, which is the longest real text here, and a point
  // to the family name, which was the tightest after the last change.
  ['Hotel Name', '', '18.3%'],
  ['Room', 'c', '5.8%'],
  // S1/S2/S3 keep the width the heading needs to be read whole and the pen
  // needs to tick.
  ['S1', 'c', '3.4%'],
  ['S2', 'c', '3.4%'],
  ['S3', 'c', '3.4%'],
];

function boatListHtml({ centre = {}, date, boatName, tripName, setup = {}, rows = [] }) {
  // Twenty rows to an A4 landscape sheet, measured on the printed page. Twenty
  // was what he asked for and twenty is what fits now that the two trailing
  // columns are gone: the room they took is what used to push the last rows of
  // every sheet onto a page of their own. A bigger boat does not lose anybody:
  // the names carry on to the next sheet with the same columns, the same header
  // and the trip and date repeated, marked as a continuation, and every sheet
  // says which page it is.
  // The sheet says what kind of trip it is: a dive boat with a snorkeling
  // heading on it is a paper the guide has to explain at the gangway.
  const snorkel = rows.length ? rows.every((r) => r && r.snorkelOnly) : false;
  const PER_SHEET = 20;
  // The paper ends at the next ten above the last guest, not at a full sheet:
  // 61 guests used to print a fourth page carrying one name and nineteen empty
  // numbered rows.
  const padded = Math.max(10, Math.ceil(Math.max(rows.length, 1) / 10) * 10);
  const total = Math.max(1, Math.ceil(padded / PER_SHEET));
  // The sheet has a column for the first name and a column for the rest. A
  // guest written into one box ("Ahmed Mohamed Hassan") is split here: the
  // first word goes in the first column, everything after it in the second, so
  // a long family name sits in its own wide column instead of pushing the row
  // onto a second line.
  const nameParts = (r) => {
    if (!r) return { first: '', last: '' };
    const all = stripEmoji(`${String(r.firstName || '').trim()} ${String(r.lastName || '').trim()}`);
    if (!all) return { first: '', last: '' };
    const bits = all.split(/\s+/);
    return { first: bits[0] || '', last: bits.slice(1).join(' ') };
  };
  const rowHtml = (r, number) => `<tr>
      <td dir="auto" class="c">${number}</td>
      <td dir="auto"><span class="bl-first">${r ? esc(nameParts(r).first) : ''}</span></td>
      <td dir="auto">${r ? esc(nameParts(r).last) : ''}</td>
      <td dir="auto" class="c">${r ? esc(fmtDate(r.dob)) || (r.noPassport ? '—' : '') : ''}</td>
      <td dir="auto" class="c">${r ? esc(iso3(r.nationality)) || (r.noPassport ? '—' : '') : ''}</td>
      <td dir="auto" class="c">${r ? (r.sex === 'F' ? 'F' : r.sex === 'M' ? 'M' : '') : ''}</td>
      <td dir="auto" class="c ltr">${ppCell(r)}</td>
      <td dir="auto" class="bl-hotel">${r ? esc(r.hotel || '') : ''}</td>
      <td dir="auto" class="c">${r ? esc(r.room || '') : ''}</td>
      <td dir="auto" class="c">${tick}</td>
      <td dir="auto" class="c">${tick}</td>
      <td dir="auto" class="c">${tick}</td>
    </tr>`;
  const headHtml = (pageNo) => `
      ${brandHead(centre)}
      <div class="form-title">
        <div class="ft-en">${P('قايمة المركب', 'BOAT LIST')}</div>
        <div class="ft-sub">${snorkel ? P('رحلة سنوركل', 'Snorkeling Trip') : P('رحلة غوص', 'Diving Trip')}${
          total > 1 ? ` &nbsp;·&nbsp; <b>${P('صفحة', 'Page')} ${pageNo} ${P('من', 'of')} ${total}${pageNo < total ? P(' — تكمله', ' — continued') : ''}</b>` : ''
        }</div>
      </div>
      <table class="hdr">
        <tr>
          <td dir="auto"><span>${P('التاريخ', 'Date')}</span><b>${esc(fmtDate(date))}</b></td>
          <td dir="auto"><span>${P('المركب', 'Boat Name')}</span>${boatField(boatName)}</td>
          <td dir="auto"><span>${P('الرحلة', 'Trip Name')}</span><b>${esc(tripName || '')}</b></td>
          <td dir="auto"><span>${P('الكاميرا مان', 'Camera Man')}</span><b>${esc(setup.cameraMan || '')}</b></td>
        </tr>
        <tr>
          <td dir="auto"><span>${P('جايد ١', 'Guide 1')}</span><b>${esc(setup.guide1 || '')}</b></td>
          <td dir="auto"><span>${P('جايد ٢', 'Guide 2')}</span><b>${esc(setup.guide2 || '')}</b></td>
          <td dir="auto"><span>${P('جايد ٣', 'Guide 3')}</span><b>${esc(setup.guide3 || '')}</b></td>
          <td dir="auto"><span>${P('الموقع ١', 'Site 1')}</span><b>${esc(setup.site1 || '')}</b></td>
        </tr>
        <tr>
          <td dir="auto"><span>${P('الموقع ٢', 'Site 2')}</span><b>${esc(setup.site2 || '')}</b></td>
          <td dir="auto"><span>${P('الموقع ٣', 'Site 3')}</span><b>${esc(setup.site3 || '')}</b></td>
          <td dir="auto" colspan="2"></td>
        </tr>
      </table>`;
  const tailHtml = `<div class="form-note">${P('م١ / م٢ / م٣: علّم ✓ لو الضيف نزل الماية في الموقع ١ / ٢ / ٣.', 'S1 / S2 / S3: tick ✓ if the guest entered the water at Site 1 / 2 / 3.')}</div>
      <div class="form-foot">${esc((centre && centre.name) || '')} &nbsp;|&nbsp; ${P('نموذج', 'Form')} SW-BL-01 &nbsp;|&nbsp; ${P('مراجعة', 'Rev.')} 01${contactLine(centre) ? ' &nbsp;|&nbsp; ' + contactLine(centre) : ''} &nbsp;|&nbsp; Octode</div>`;
  const sheets = [];
  for (let p = 0; p < total; p++) {
    const chunk = rows.slice(p * PER_SHEET, p * PER_SHEET + PER_SHEET);
    const body = [];
    const onThisSheet = p === total - 1 ? padded - p * PER_SHEET : PER_SHEET;
    for (let i = 0; i < onThisSheet; i++) body.push(rowHtml(chunk[i], p * PER_SHEET + i + 1));
    sheets.push(`<div class="bl bl-sheet">
      ${headHtml(p + 1)}
      <table class="grid bl-grid">
        <thead><tr>${BL_COLS.map(([label, cls, w]) => `<th class="${cls}" ${w ? `style="width:${w}"` : ''}>${P(BL_AR[label] || label, label)}</th>`).join('')}</tr></thead>
        <tbody>${body.join('')}</tbody>
      </table>
      ${tailHtml}
    </div>`);
  }
  return sheets.join('');
}

export function printBoatList(opts) {
  printDoc(boatListHtml(opts), { page: 'page-bl', landscape: true, paper: 'landscape', dir: P('rtl', 'ltr') });
}

// One document, one list per boat: what «قائمة المركب» prints when no boat has
// been chosen. Printing the first boat and dropping the rest put guests on no
// paper at all.
export function printBoatLists({ centre = {}, sheets = [] }) {
  const html = (sheets || [])
    .map((s) => `<div class="bl-doc">${boatListHtml({ centre, date: s.date, boatName: s.boatName, tripName: s.tripName, setup: s.setup, rows: s.rows })}</div>`)
    .join('');
  printDoc(html, { page: 'page-bl', landscape: true, paper: 'landscape' });
}

// --- الدايف لست SW-DL-01 -----------------------------------------------
//
// The guide's own paper for a trip that dives: one sheet per boat per trip,
// twenty divers to a sheet, and a second sheet with the same head when the boat
// is fuller than that. The names, the level and the logged dives come off the
// day's tickets; the gas, the blend and the box are the desk's to type before
// it prints; the times, the depths and the diver's own signature are written on
// the boat by hand, which is why those boxes leave the printer empty.
const DL_FILL = (w) => `<i class="dl-fill" style="width:${w}"></i>`;

// «24 Dec 2026», the way the centre's paper writes a date. The month in words
// because 12/24 and 24/12 are the same seven characters and two different days,
// and this sheet is read at a glance on a boat.
const MON_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function paperDate(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return String(iso || '');
  return `${d} ${MON_EN[m - 1]} ${y}`;
}

function diveListHtml({ centre = {}, date, boatName, tripName, setup = {}, rows = [] }) {
  const PER_SHEET = 20;
  const total = Math.max(1, Math.ceil(Math.max(rows.length, 1) / PER_SHEET));
  // The same rule the boat list uses: a guest written into one box is split at
  // the first space, so the family name gets its own column.
  const nameParts = (r) => {
    const all = `${String((r && r.first) || '').trim()} ${String((r && r.last) || '').trim()}`.trim();
    if (!all) return { first: '', last: '' };
    const bits = all.split(/\s+/);
    return { first: bits[0] || '', last: bits.slice(1).join(' ') };
  };
  const cell = (v) => esc(String(v == null ? '' : v));
  const rowHtml = (r, number) => `<tr>
      <td class="c">${number}</td>
      <td dir="auto"><span class="bl-first">${r ? cell(nameParts(r).first) : ''}</span></td>
      <td dir="auto">${r ? cell(nameParts(r).last) : ''}</td>
      <td dir="auto">${r ? cell(r.cert) : ''}</td>
      <td class="c">${r ? cell(r.gas) : ''}</td>
      <td class="c">${r ? cell(r.nx) : ''}</td>
      <td class="c">${r ? cell(r.box) : ''}</td>
      <td></td><td></td><td></td>
      <td></td><td></td><td></td>
      <td></td><td></td><td></td>
      <td></td>
      <td dir="auto">${r ? cell(r.notes) : ''}</td>
    </tr>`;
  const headHtml = (pageNo) => `
      ${centreHead(centre)}
      <div class="form-title">
        <div class="ft-en">${P('قايمة الغطس', 'DIVING LIST')}</div>
        <div class="ft-sub">${P('مانيفست المركب &nbsp;·&nbsp; ورقة لكل مركب في الرحلة &nbsp;·&nbsp; الجايد بيكتبها وهو ماشي', 'Boat manifest &nbsp;·&nbsp; one per boat per trip &nbsp;·&nbsp; the guide writes it as the day goes')}${
          total > 1 ? ` &nbsp;·&nbsp; <b>${P('صفحة', 'Page')} ${pageNo} ${P('من', 'of')} ${total}${pageNo < total ? P(' — تكمله', ' — continued') : ''}</b>` : ''
        }</div>
      </div>
      <table class="hdr dl-hdr">
        <colgroup><col style="width:24%"><col style="width:26%"><col style="width:25%"><col style="width:25%"></colgroup>
        <tr>
          <td dir="auto"><span>${P('التاريخ', 'Date')}</span><b>${esc(paperDate(date))}</b></td>
          <td dir="auto"><span>${P('المركب', 'Boat')}</span>${boatField(boatName)}</td>
          <td dir="auto"><span>${P('الرحلة', 'Trip')}</span><b>${esc(tripName || '')}</b></td>
          <td dir="auto"><span>${P('الجايد', 'Guide')}</span><b>${esc(setup.guide || '')}</b></td>
        </tr>
        <tr>
          <td dir="auto"><span>${P('الموقع ١', 'Site 1')}</span><b>${esc(setup.site1 || '')}</b></td>
          <td dir="auto"><span>${P('الموقع ٢', 'Site 2')}</span><b>${esc(setup.site2 || '')}</b></td>
          <td dir="auto"><span>${P('التحرك', 'Departure')}</span><b dir="ltr">${esc(setup.departure || '')}</b></td>
          <td dir="auto"><span>${P('الرجوع', 'Return')}</span><b dir="ltr">${esc(setup.returnTime || '')}</b></td>
        </tr>
        <tr><td class="dl-hdr-gap"></td><td class="dl-hdr-gap"></td><td class="dl-hdr-gap"></td><td class="dl-hdr-gap"></td></tr>
      </table>`;
  const tailHtml = (pageNo) => `<div class="dl-strip">
        <span>${P('فاصل السطح', 'Surface interval')} ${DL_FILL('12mm')} ${P('دقيقة', 'min')}</span>
        <span>${P('رجوع المركب', 'Boat back')} ${DL_FILL('14mm')}</span>
        <span>${P('أسطوانات: هواء', 'Tanks: air')} ${DL_FILL('8mm')} ${P('نايتروكس', 'nx')} ${DL_FILL('8mm')}</span>
        <span>${P('شنطة أكسجين', 'O2 kit')} ${tick}</span>
        <span>${P('شنطة إسعافات', 'Medical box')} ${tick}</span>
        <span>${P('توقيع الجايد', 'Guide signature')} ${DL_FILL('26mm')}</span>
      </div>
      <div class="dl-count"><span class="dl-count-lead">${P('عدّ الرؤوس، الكل رجع المركب:', 'Head count, everybody back on board:')}</span>
        <span>${P('غطسة ١', 'Dive 1')} ${P('دخول', 'in')} ${DL_FILL('7mm')} ${P('خروج', 'out')} ${DL_FILL('7mm')}</span>
        <span>${P('غطسة ٢', 'Dive 2')} ${P('دخول', 'in')} ${DL_FILL('7mm')} ${P('خروج', 'out')} ${DL_FILL('7mm')}</span>
        <span>${P('غطسة ٣', 'Dive 3')} ${P('دخول', 'in')} ${DL_FILL('7mm')} ${P('خروج', 'out')} ${DL_FILL('7mm')}</span>
      </div>
      <div class="form-note">${P('الجايد شايلها على المركب وبيكتبها وهو ماشي: وقت الدخول، ووقت الخروج، وأعمق نقطة في كل غطسة، لكل غطاس. الأوقات ٢٤ ساعة، والأعماق بالمتر. الغطسة التالتة نفس التلات خانات؛ والرابعة محتاجة ورقة تانية. السنوركل اللي راكب معانا ليه سطر كمان: اكتب SN في خانة الغاز، وسيب نايتروكس % والبوكس فاضيين، واملا الدخول والخروج بس. كل غطاس بيوقّع في سطره مرة واحدة، في آخر اليوم.', 'The guide carries this on the boat and writes it as the day goes: time in, time out and the deepest point of each dive, for every diver. Times 24 h, depths in metres. A third dive uses the same three boxes; a fourth needs a second sheet. Snorkellers travelling on the boat get a line too: write SN in the gas column, leave the Nx % and box empty, and fill in and out only. Each diver signs in their own line once, at the end of the day.')}</div>
      <div class="form-foot"><span>${esc((centre && centre.name) || '')} &nbsp;|&nbsp; ${P('نموذج', 'Form')} SW-DL-01 &nbsp;|&nbsp; ${P('مراجعة', 'Rev.')} 01 &nbsp;|&nbsp; Octode</span> &nbsp;·&nbsp; <span>${P('صفحة', 'Page')} ${pageNo} ${P('من', 'of')} ${total}</span></div>`;
  const sheets = [];
  for (let p = 0; p < total; p++) {
    const chunk = rows.slice(p * PER_SHEET, p * PER_SHEET + PER_SHEET);
    const body = [];
    for (let i = 0; i < PER_SHEET; i++) body.push(rowHtml(chunk[i], p * PER_SHEET + i + 1));
    sheets.push(`<div class="bl bl-sheet dl-sheet">
      ${headHtml(p + 1)}
      <table class="grid bl-grid dl-grid">
        <thead>
          <tr>
            <th rowspan="2" class="c" style="width:3.2%">#</th>
            <th rowspan="2" style="width:10.2%">${P('الاسم', 'First name')}</th>
            <th rowspan="2" style="width:10.8%">${P('اسم العائلة', 'Last name')}</th>
            <th rowspan="2" style="width:8.4%">${P('الشهادة / الغطسات', 'Cert / dives')}</th>
            <th rowspan="2" class="c" style="width:4.8%">${P('الغاز', 'Gas')}</th>
            <th rowspan="2" class="c" style="width:3.6%">${P('نايتروكس %', 'Nx %')}</th>
            <th rowspan="2" class="c" style="width:4.8%">${P('بوكس', 'Box')}</th>
            <th colspan="3" class="c dl-grp">${P('غطسة ١', 'DIVE 1')}</th>
            <th colspan="3" class="c dl-grp">${P('غطسة ٢', 'DIVE 2')}</th>
            <th colspan="3" class="c dl-grp">${P('غطسة ٣', 'DIVE 3')}</th>
            <th rowspan="2" class="c" style="width:12.4%">${P('توقيع الغطاس', 'Diver sign')}</th>
            <th rowspan="2" class="c" style="width:7%">${P('ملاحظات', 'Notes')}</th>
          </tr>
          <tr>
            <th class="c" style="width:4%">${P('دخول', 'In')}</th><th class="c" style="width:4%">${P('خروج', 'Out')}</th><th class="c" style="width:3.6%">${P('م', 'm')}</th>
            <th class="c" style="width:4%">${P('دخول', 'In')}</th><th class="c" style="width:4%">${P('خروج', 'Out')}</th><th class="c" style="width:3.6%">${P('م', 'm')}</th>
            <th class="c" style="width:4%">${P('دخول', 'In')}</th><th class="c" style="width:4%">${P('خروج', 'Out')}</th><th class="c" style="width:3.6%">${P('م', 'm')}</th>
          </tr>
        </thead>
        <tbody>${body.join('')}</tbody>
      </table>
      ${tailHtml(p + 1)}
    </div>`);
  }
  return sheets.join('');
}

export function printDiveList(opts) {
  printDoc(diveListHtml(opts), { page: 'page-bl page-dl', landscape: true, paper: 'landscape', dir: P('rtl', 'ltr') });
}

// --- الإقرار الطبي SW-MD-01 --------------------------------------------
//
// The centre's own paper, word for word from the form he approved: the ten
// questions a diver answers before he boards, the statement he signs, and the
// doctor's half for the diver who answered YES. Reception prints it blank, as
// he asked: the guest writes his own name and answers, so not one box on the
// sheet carries a value the app put there. Copies: a boat of twenty needs
// twenty, and the desk says how many before it prints.
const MD_LANGS = {
  en: {
    title: 'DIVER MEDICAL DECLARATION',
    sub: 'Diver Medical Participant Questionnaire \u00b7 every diver, every trip',
    date: 'Date', boat: 'Boat', trip: 'Trip', guide: 'Guide',
    hash: '#', question: 'Question', yes: 'YES', no: 'NO',
    statementLead: 'Participant statement.',
    statement: 'I have answered all questions honestly, and I understand that I accept responsibility for any consequences resulting from any questions I may have answered inaccurately or for my failure to disclose any existing or past health conditions.',
    signature: 'SIGNATURE', name: 'NAME', born: 'BORN', guardian: 'GUARDIAN',
    physician: 'PHYSICIAN \u2014 ONLY IF A QUESTION WAS ANSWERED YES',
    doctor: 'DOCTOR', approved: 'Approved to dive', notApproved: 'Not approved', stamp: 'Doctor stamp',
    note: 'The Diver Medical Participant Questionnaire. A YES sends the diver to the doctor before the dive list prints his name. Signed per trip, not once per guest.',
    intro:
      'Recreational scuba diving and freediving requires good physical and mental health. There are a few medical conditions which can be hazardous while diving, listed below. Those who have, or are predisposed to, any of these conditions, should be evaluated by a physician. This questionnaire gives a basis to decide whether you should seek that evaluation. If you are feeling ill, avoid diving.',
    pregNote: 'Note to women: if you are pregnant, or trying to become pregnant, do not dive.',
    box: 'BOX',
    referral:
      'A YES to any question means a physician must evaluate you before you dive. Questions 1, 2, 4, 6, 7, 8 and 9 send you to the follow-up box beside them (A to G); questions 3, 5 and 10 are the ones the Chamber marks with an asterisk.',
    questions: [      'I have had problems with my lungs, breathing, heart or blood affecting my normal physical or mental performance.',      'I am over 45 years of age.',
      'I struggle to perform moderate exercise (for example, walk 1.6 km in 14 minutes, or swim 200 m without resting), or I have been unable to take part in normal physical activity in the past 12 months for fitness or health reasons.',      'I have had problems with my eyes, ears, nasal passages or sinuses.',      'I have had surgery in the last 12 months, or ongoing problems from past surgery.',      'I have lost consciousness, had migraine headaches, seizures, stroke, significant head injury, or a persistent neurological condition.',      'I am having, or have had in the last five years, treatment for psychological problems, panic attacks, addiction, or I have a learning or developmental disability.',      'I have had back problems, hernia, ulcers or diabetes.',      'I have had stomach or intestine problems, including recent diarrhoea.',      'I am taking prescription medication (except birth control, or anti-malarial other than mefloquine).',
    ],
  },
  de: {
    title: 'TAUCHER \u2014 GESUNDHEITSERKL\u00c4RUNG',
    sub: 'Fragebogen f\u00fcr Taucher \u00b7 jeder Taucher, jede Fahrt',
    date: 'Datum', boat: 'Boot', trip: 'Fahrt', guide: 'Guide',
    hash: '#', question: 'Frage', yes: 'JA', no: 'NEIN',
    statementLead: 'Erkl\u00e4rung des Teilnehmers.',
    statement: 'Ich habe alle Fragen wahrheitsgem\u00e4\u00df beantwortet und verstehe, dass ich die Verantwortung f\u00fcr alle Folgen trage, die sich aus einer ungenauen Antwort oder aus der Nichtangabe einer bestehenden oder fr\u00fcheren Erkrankung ergeben.',
    signature: 'UNTERSCHRIFT', name: 'NAME', born: 'GEBOREN', guardian: 'ERZIEHUNGSBERECHTIGTE(R)',
    physician: 'ARZT \u2014 NUR WENN EINE FRAGE MIT JA BEANTWORTET WURDE',
    doctor: 'ARZT', approved: 'Zum Tauchen geeignet', notApproved: 'Nicht geeignet', stamp: 'Arztstempel',
    note: 'Fragebogen f\u00fcr Taucher. Ein JA schickt den Taucher zum Arzt, bevor sein Name auf der Tauchliste steht. Pro Fahrt unterschrieben, nicht einmal pro Gast.',
    intro:      'Sporttauchen und Apnoetauchen erfordern eine gute k\u00f6rperliche und geistige Gesundheit. Einige Erkrankungen k\u00f6nnen beim Tauchen gef\u00e4hrlich werden; sie sind unten aufgef\u00fchrt. Wer an einer dieser Erkrankungen leidet oder daf\u00fcr anf\u00e4llig ist, sollte \u00e4rztlich untersucht werden. Dieser Fragebogen hilft festzustellen, ob eine solche Untersuchung n\u00f6tig ist. Wenn Sie sich krank f\u00fchlen, tauchen Sie nicht.',
    pregNote: 'Hinweis f\u00fcr Frauen: Wenn Sie schwanger sind oder eine Schwangerschaft planen, tauchen Sie nicht.',
    box: 'KASTEN',
    referral:      'Ein JA bei einer Frage bedeutet, dass ein Arzt Sie vor dem Tauchen untersuchen muss. Die Fragen 1, 2, 4, 6, 7, 8 und 9 verweisen auf das zugeh\u00f6rige K\u00e4stchen (A bis G); die Fragen 3, 5 und 10 sind die, die die Kammer mit einem Sternchen markiert.',
    questions: [      'Ich hatte Probleme mit Lunge, Atmung, Herz oder Blut, die meine normale k\u00f6rperliche oder geistige Leistungsf\u00e4higkeit beeinflussen.',      'Ich bin \u00fcber 45 Jahre alt.',
      'Ich habe M\u00fche mit m\u00e4\u00dfiger k\u00f6rperlicher Belastung (zum Beispiel 1,6 km in 14 Minuten gehen oder 200 m ohne Pause schwimmen), oder ich konnte in den letzten 12 Monaten aus Gesundheits- oder Fitnessgr\u00fcnden nicht normal aktiv sein.',      'Ich hatte Probleme mit Augen, Ohren, Naseng\u00e4ngen oder Nebenh\u00f6hlen.',      'Ich wurde in den letzten 12 Monaten operiert oder habe anhaltende Probleme nach einer Operation.',      'Ich habe das Bewusstsein verloren, hatte Migr\u00e4neattacken, Kr\u00e4mpfe, einen Schlaganfall, eine schwere Kopfverletzung oder eine anhaltende neurologische Erkrankung.',      'Ich bin in Behandlung oder war in den letzten f\u00fcnf Jahren in Behandlung wegen psychischer Probleme, Panikattacken oder Sucht, oder ich habe eine Lern- oder Entwicklungsbeeintr\u00e4chtigung.',      'Ich hatte R\u00fcckenprobleme, eine Hernie, Geschw\u00fcre oder Diabetes.',      'Ich hatte Magen- oder Darmprobleme, auch k\u00fcrzlich Durchfall.',      'Ich nehme verschreibungspflichtige Medikamente (au\u00dfer Verh\u00fctungsmitteln oder Malariaprophylaxe, ausgenommen Mefloquin).',
    ],
  },
  ru: {
    title: '\u041c\u0415\u0414\u0418\u0426\u0418\u041d\u0421\u041a\u0410\u042f \u0414\u0415\u041a\u041b\u0410\u0420\u0410\u0426\u0418\u042f \u0414\u0410\u0419\u0412\u0415\u0420\u0410',
    sub: '\u041e\u043f\u0440\u043e\u0441\u043d\u0438\u043a \u0434\u043b\u044f \u0434\u0430\u0439\u0432\u0435\u0440\u0430 \u00b7 \u043a\u0430\u0436\u0434\u044b\u0439 \u0434\u0430\u0439\u0432\u0435\u0440, \u043a\u0430\u0436\u0434\u044b\u0439 \u0432\u044b\u0435\u0437\u0434',
    date: '\u0414\u0430\u0442\u0430', boat: '\u041a\u0430\u0442\u0435\u0440', trip: '\u0412\u044b\u0435\u0437\u0434', guide: '\u0413\u0438\u0434',
    hash: '\u2116', question: '\u0412\u043e\u043f\u0440\u043e\u0441', yes: '\u0414\u0410', no: '\u041d\u0415\u0422',
    statementLead: '\u0417\u0430\u044f\u0432\u043b\u0435\u043d\u0438\u0435 \u0443\u0447\u0430\u0441\u0442\u043d\u0438\u043a\u0430.',
    statement: '\u042f \u043e\u0442\u0432\u0435\u0442\u0438\u043b \u043d\u0430 \u0432\u0441\u0435 \u0432\u043e\u043f\u0440\u043e\u0441\u044b \u0447\u0435\u0441\u0442\u043d\u043e \u0438 \u043f\u043e\u043d\u0438\u043c\u0430\u044e, \u0447\u0442\u043e \u043d\u0435\u0441\u0443 \u043e\u0442\u0432\u0435\u0442\u0441\u0442\u0432\u0435\u043d\u043d\u043e\u0441\u0442\u044c \u0437\u0430 \u043b\u044e\u0431\u044b\u0435 \u043f\u043e\u0441\u043b\u0435\u0434\u0441\u0442\u0432\u0438\u044f \u043d\u0435\u0442\u043e\u0447\u043d\u043e\u0433\u043e \u043e\u0442\u0432\u0435\u0442\u0430 \u0438\u043b\u0438 \u0441\u043a\u0440\u044b\u0442\u0438\u044f \u0441\u0443\u0449\u0435\u0441\u0442\u0432\u0443\u044e\u0449\u0435\u0433\u043e \u0438\u043b\u0438 \u043f\u0435\u0440\u0435\u043d\u0435\u0441\u0435\u043d\u043d\u043e\u0433\u043e \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u044f.',
    signature: '\u041f\u041e\u0414\u041f\u0418\u0421\u042c', name: '\u0418\u041c\u042f', born: '\u0414\u0410\u0422\u0410 \u0420\u041e\u0416\u0414\u0415\u041d\u0418\u042f', guardian: '\u0417\u0410\u041a\u041e\u041d\u041d\u042b\u0419 \u041f\u0420\u0415\u0414\u0421\u0422\u0410\u0412\u0418\u0422\u0415\u041b\u042c',
    physician: '\u0412\u0420\u0410\u0427 \u2014 \u0422\u041e\u041b\u042c\u041a\u041e \u0415\u0421\u041b\u0418 \u041d\u0410 \u0412\u041e\u041f\u0420\u041e\u0421 \u041e\u0422\u0412\u0415\u0427\u0415\u041d\u041e \u00ab\u0414\u0410\u00bb',
    doctor: '\u0412\u0420\u0410\u0427', approved: '\u0414\u043e\u043f\u0443\u0449\u0435\u043d \u043a \u043f\u043e\u0433\u0440\u0443\u0436\u0435\u043d\u0438\u044e', notApproved: '\u041d\u0435 \u0434\u043e\u043f\u0443\u0449\u0435\u043d', stamp: '\u041f\u0435\u0447\u0430\u0442\u044c \u0432\u0440\u0430\u0447\u0430',
    note: '\u041e\u043f\u0440\u043e\u0441\u043d\u0438\u043a \u0434\u043b\u044f \u0434\u0430\u0439\u0432\u0435\u0440\u0430. \u041e\u0442\u0432\u0435\u0442 \u00ab\u0414\u0410\u00bb \u043d\u0430\u043f\u0440\u0430\u0432\u043b\u044f\u0435\u0442 \u0434\u0430\u0439\u0432\u0435\u0440\u0430 \u043a \u0432\u0440\u0430\u0447\u0443 \u0434\u043e \u0442\u043e\u0433\u043e, \u043a\u0430\u043a \u0435\u0433\u043e \u0438\u043c\u044f \u043f\u043e\u044f\u0432\u0438\u0442\u0441\u044f \u0432 \u0441\u043f\u0438\u0441\u043a\u0435 \u043f\u043e\u0433\u0440\u0443\u0436\u0435\u043d\u0438\u0439. \u041f\u043e\u0434\u043f\u0438\u0441\u044b\u0432\u0430\u0435\u0442\u0441\u044f \u043d\u0430 \u043a\u0430\u0436\u0434\u044b\u0439 \u0432\u044b\u0435\u0437\u0434, \u0430 \u043d\u0435 \u043e\u0434\u0438\u043d \u0440\u0430\u0437 \u043d\u0430 \u0433\u043e\u0441\u0442\u044f.',
    intro:      '\u041b\u044e\u0431\u0438\u0442\u0435\u043b\u044c\u0441\u043a\u0438\u0439 \u0434\u0430\u0439\u0432\u0438\u043d\u0433 \u0438 \u0444\u0440\u0438\u0434\u0430\u0439\u0432\u0438\u043d\u0433 \u0442\u0440\u0435\u0431\u0443\u044e\u0442 \u0445\u043e\u0440\u043e\u0448\u0435\u0433\u043e \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u043e\u0433\u043e \u0438 \u043f\u0441\u0438\u0445\u0438\u0447\u0435\u0441\u043a\u043e\u0433\u043e \u0437\u0434\u043e\u0440\u043e\u0432\u044c\u044f. \u0415\u0441\u0442\u044c \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u044f, \u043a\u043e\u0442\u043e\u0440\u044b\u0435 \u043c\u043e\u0433\u0443\u0442 \u0431\u044b\u0442\u044c \u043e\u043f\u0430\u0441\u043d\u044b \u043f\u0440\u0438 \u043f\u043e\u0433\u0440\u0443\u0436\u0435\u043d\u0438\u0438; \u043e\u043d\u0438 \u043f\u0435\u0440\u0435\u0447\u0438\u0441\u043b\u0435\u043d\u044b \u043d\u0438\u0436\u0435. \u0422\u0435\u043c, \u0443 \u043a\u043e\u0433\u043e \u0435\u0441\u0442\u044c \u0442\u0430\u043a\u0438\u0435 \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u044f \u0438\u043b\u0438 \u043f\u0440\u0435\u0434\u0440\u0430\u0441\u043f\u043e\u043b\u043e\u0436\u0435\u043d\u043d\u043e\u0441\u0442\u044c \u043a \u043d\u0438\u043c, \u0441\u043b\u0435\u0434\u0443\u0435\u0442 \u043f\u0440\u043e\u0439\u0442\u0438 \u043e\u0431\u0441\u043b\u0435\u0434\u043e\u0432\u0430\u043d\u0438\u0435 \u0443 \u0432\u0440\u0430\u0447\u0430. \u042d\u0442\u043e\u0442 \u043e\u043f\u0440\u043e\u0441\u043d\u0438\u043a \u043f\u043e\u043c\u043e\u0433\u0430\u0435\u0442 \u043f\u043e\u043d\u044f\u0442\u044c, \u043d\u0443\u0436\u043d\u043e \u043b\u0438 \u0442\u0430\u043a\u043e\u0435 \u043e\u0431\u0441\u043b\u0435\u0434\u043e\u0432\u0430\u043d\u0438\u0435. \u0415\u0441\u043b\u0438 \u0432\u044b \u043f\u043b\u043e\u0445\u043e \u0441\u0435\u0431\u044f \u0447\u0443\u0432\u0441\u0442\u0432\u0443\u0435\u0442\u0435, \u043d\u0435 \u043f\u043e\u0433\u0440\u0443\u0436\u0430\u0439\u0442\u0435\u0441\u044c.',
    pregNote: '\u041f\u0440\u0438\u043c\u0435\u0447\u0430\u043d\u0438\u0435 \u0434\u043b\u044f \u0436\u0435\u043d\u0449\u0438\u043d: \u0435\u0441\u043b\u0438 \u0432\u044b \u0431\u0435\u0440\u0435\u043c\u0435\u043d\u043d\u044b \u0438\u043b\u0438 \u043f\u043b\u0430\u043d\u0438\u0440\u0443\u0435\u0442\u0435 \u0431\u0435\u0440\u0435\u043c\u0435\u043d\u043d\u043e\u0441\u0442\u044c, \u043d\u0435 \u043f\u043e\u0433\u0440\u0443\u0436\u0430\u0439\u0442\u0435\u0441\u044c.',
    box: '\u0411\u041b\u041e\u041a',
    referral:      '\u041e\u0442\u0432\u0435\u0442 \u0414\u0410 \u043d\u0430 \u043b\u044e\u0431\u043e\u0439 \u0432\u043e\u043f\u0440\u043e\u0441 \u043e\u0437\u043d\u0430\u0447\u0430\u0435\u0442, \u0447\u0442\u043e \u043f\u0435\u0440\u0435\u0434 \u043f\u043e\u0433\u0440\u0443\u0436\u0435\u043d\u0438\u0435\u043c \u0432\u0430\u0441 \u0434\u043e\u043b\u0436\u0435\u043d \u043e\u0441\u043c\u043e\u0442\u0440\u0435\u0442\u044c \u0432\u0440\u0430\u0447. \u0412\u043e\u043f\u0440\u043e\u0441\u044b 1, 2, 4, 6, 7, 8 \u0438 9 \u043e\u0442\u0441\u044b\u043b\u0430\u044e\u0442 \u043a \u0441\u043e\u043e\u0442\u0432\u0435\u0442\u0441\u0442\u0432\u0443\u044e\u0449\u0435\u043c\u0443 \u0431\u043b\u043e\u043a\u0443 (A\u2013G), \u0430 \u0432\u043e\u043f\u0440\u043e\u0441\u044b 3, 5 \u0438 10 \u2014 \u0442\u0435, \u0447\u0442\u043e \u041f\u0430\u043b\u0430\u0442\u0430 \u043f\u043e\u043c\u0435\u0447\u0430\u0435\u0442 \u0437\u0432\u0451\u0437\u0434\u043e\u0447\u043a\u043e\u0439.',
    questions: [      '\u0423 \u043c\u0435\u043d\u044f \u0431\u044b\u043b\u0438 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u044b \u0441 \u043b\u0451\u0433\u043a\u0438\u043c\u0438, \u0434\u044b\u0445\u0430\u043d\u0438\u0435\u043c, \u0441\u0435\u0440\u0434\u0446\u0435\u043c \u0438\u043b\u0438 \u043a\u0440\u043e\u0432\u044c\u044e, \u0432\u043b\u0438\u044f\u044e\u0449\u0438\u0435 \u043d\u0430 \u043c\u043e\u044e \u043e\u0431\u044b\u0447\u043d\u0443\u044e \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u0443\u044e \u0438\u043b\u0438 \u0443\u043c\u0441\u0442\u0432\u0435\u043d\u043d\u0443\u044e \u0440\u0430\u0431\u043e\u0442\u043e\u0441\u043f\u043e\u0441\u043e\u0431\u043d\u043e\u0441\u0442\u044c.',      '\u041c\u043d\u0435 \u0431\u043e\u043b\u044c\u0448\u0435 45 \u043b\u0435\u0442.',
      '\u041c\u043d\u0435 \u0442\u044f\u0436\u0435\u043b\u043e \u0434\u0430\u0451\u0442\u0441\u044f \u0443\u043c\u0435\u0440\u0435\u043d\u043d\u0430\u044f \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u0430\u044f \u043d\u0430\u0433\u0440\u0443\u0437\u043a\u0430 (\u043d\u0430\u043f\u0440\u0438\u043c\u0435\u0440, \u043f\u0440\u043e\u0439\u0442\u0438 1,6 \u043a\u043c \u0437\u0430 14 \u043c\u0438\u043d\u0443\u0442 \u0438\u043b\u0438 \u043f\u0440\u043e\u043f\u043b\u044b\u0442\u044c 200 \u043c \u0431\u0435\u0437 \u043e\u0442\u0434\u044b\u0445\u0430), \u0438\u043b\u0438 \u044f \u043d\u0435 \u043c\u043e\u0433 \u0437\u0430\u043d\u0438\u043c\u0430\u0442\u044c\u0441\u044f \u043e\u0431\u044b\u0447\u043d\u043e\u0439 \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u043e\u0439 \u0430\u043a\u0442\u0438\u0432\u043d\u043e\u0441\u0442\u044c\u044e \u0432 \u043f\u043e\u0441\u043b\u0435\u0434\u043d\u0438\u0435 12 \u043c\u0435\u0441\u044f\u0446\u0435\u0432 \u043f\u043e \u0441\u043e\u0441\u0442\u043e\u044f\u043d\u0438\u044e \u0437\u0434\u043e\u0440\u043e\u0432\u044c\u044f \u0438\u043b\u0438 \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u043e\u0439 \u0444\u043e\u0440\u043c\u044b.',      '\u0423 \u043c\u0435\u043d\u044f \u0431\u044b\u043b\u0438 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u044b \u0441 \u0433\u043b\u0430\u0437\u0430\u043c\u0438, \u0443\u0448\u0430\u043c\u0438, \u043d\u043e\u0441\u043e\u0432\u044b\u043c\u0438 \u0445\u043e\u0434\u0430\u043c\u0438 \u0438\u043b\u0438 \u043f\u0430\u0437\u0443\u0445\u0430\u043c\u0438.',      '\u041c\u0435\u043d\u044f \u043e\u043f\u0435\u0440\u0438\u0440\u043e\u0432\u0430\u043b\u0438 \u0437\u0430 \u043f\u043e\u0441\u043b\u0435\u0434\u043d\u0438\u0435 12 \u043c\u0435\u0441\u044f\u0446\u0435\u0432, \u0438\u043b\u0438 \u0443 \u043c\u0435\u043d\u044f \u0435\u0441\u0442\u044c \u043d\u0435\u0437\u0430\u0436\u0438\u0432\u0430\u044e\u0449\u0438\u0435 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u044b \u043f\u043e\u0441\u043b\u0435 \u043e\u043f\u0435\u0440\u0430\u0446\u0438\u0438.',      '\u042f \u0442\u0435\u0440\u044f\u043b \u0441\u043e\u0437\u043d\u0430\u043d\u0438\u0435, \u0443 \u043c\u0435\u043d\u044f \u0431\u044b\u043b\u0438 \u043c\u0438\u0433\u0440\u0435\u043d\u043e\u0437\u043d\u044b\u0435 \u043f\u0440\u0438\u0441\u0442\u0443\u043f\u044b, \u0441\u0443\u0434\u043e\u0440\u043e\u0433\u0438, \u0438\u043d\u0441\u0443\u043b\u044c\u0442, \u0441\u0435\u0440\u044c\u0451\u0437\u043d\u0430\u044f \u0442\u0440\u0430\u0432\u043c\u0430 \u0433\u043e\u043b\u043e\u0432\u044b \u0438\u043b\u0438 \u0445\u0440\u043e\u043d\u0438\u0447\u0435\u0441\u043a\u043e\u0435 \u043d\u0435\u0432\u0440\u043e\u043b\u043e\u0433\u0438\u0447\u0435\u0441\u043a\u043e\u0435 \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u0435.',      '\u042f \u043f\u0440\u043e\u0445\u043e\u0436\u0443 \u0438\u043b\u0438 \u043f\u0440\u043e\u0445\u043e\u0434\u0438\u043b \u0437\u0430 \u043f\u043e\u0441\u043b\u0435\u0434\u043d\u0438\u0435 \u043f\u044f\u0442\u044c \u043b\u0435\u0442 \u043b\u0435\u0447\u0435\u043d\u0438\u0435 \u043f\u0441\u0438\u0445\u0438\u0447\u0435\u0441\u043a\u0438\u0445 \u0440\u0430\u0441\u0441\u0442\u0440\u043e\u0439\u0441\u0442\u0432, \u043f\u0430\u043d\u0438\u0447\u0435\u0441\u043a\u0438\u0445 \u0430\u0442\u0430\u043a \u0438\u043b\u0438 \u0437\u0430\u0432\u0438\u0441\u0438\u043c\u043e\u0441\u0442\u0438, \u0438\u043b\u0438 \u0443 \u043c\u0435\u043d\u044f \u0435\u0441\u0442\u044c \u043e\u0441\u043e\u0431\u0435\u043d\u043d\u043e\u0441\u0442\u0438 \u043e\u0431\u0443\u0447\u0435\u043d\u0438\u044f \u0438\u043b\u0438 \u0440\u0430\u0437\u0432\u0438\u0442\u0438\u044f.',      '\u0423 \u043c\u0435\u043d\u044f \u0431\u044b\u043b\u0438 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u044b \u0441\u043e \u0441\u043f\u0438\u043d\u043e\u0439, \u0433\u0440\u044b\u0436\u0430, \u044f\u0437\u0432\u0430 \u0438\u043b\u0438 \u0434\u0438\u0430\u0431\u0435\u0442.',      '\u0423 \u043c\u0435\u043d\u044f \u0431\u044b\u043b\u0438 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u044b \u0441 \u0436\u0435\u043b\u0443\u0434\u043a\u043e\u043c \u0438\u043b\u0438 \u043a\u0438\u0448\u0435\u0447\u043d\u0438\u043a\u043e\u043c, \u0432\u043a\u043b\u044e\u0447\u0430\u044f \u043d\u0435\u0434\u0430\u0432\u043d\u0438\u0439 \u043f\u043e\u043d\u043e\u0441.',      '\u042f \u043f\u0440\u0438\u043d\u0438\u043c\u0430\u044e \u043b\u0435\u043a\u0430\u0440\u0441\u0442\u0432\u0430 \u043f\u043e \u0440\u0435\u0446\u0435\u043f\u0442\u0443 (\u043a\u0440\u043e\u043c\u0435 \u043f\u0440\u043e\u0442\u0438\u0432\u043e\u0437\u0430\u0447\u0430\u0442\u043e\u0447\u043d\u044b\u0445 \u0438 \u043f\u0440\u043e\u0442\u0438\u0432\u043e\u043c\u0430\u043b\u044f\u0440\u0438\u0439\u043d\u044b\u0445 \u043f\u0440\u0435\u043f\u0430\u0440\u0430\u0442\u043e\u0432, \u043a\u0440\u043e\u043c\u0435 \u043c\u0435\u0444\u043b\u043e\u0445\u0438\u043d\u0430).',
    ],
  },
};

// The Chamber's page two: the boxes behind a YES on page one. It prints on its
// own sheet, so the guest's questionnaire stays one page and the doctor gets the
// questions he is being asked to answer.
function physicianPage(centre, lang) {
  const L = MD_LANGS[lang] || MD_LANGS.en;
  const P = MD_PAGE2[lang] || MD_PAGE2.en;
  const boxes = MD_BOXES[lang] || MD_BOXES.en;
  const tick = '<i class="rl-box"></i>';
  const row = (item) =>
    `<tr><td class="md-q">${esc(item)}</td><td class="c md-tick">${tick}</td><td class="c md-tick">${tick}</td></tr>`;
  return `<div class="md-sheet md-page2" dir="ltr">
    <div class="form-title md-title">
      <div class="ft-en">${esc(P.title)}</div>
      <div class="ft-sub">${esc(P.sub)}</div>
    </div>
    <table class="hdr md-hdr">
      <colgroup><col style="width:16%"><col style="width:34%"><col style="width:16%"><col style="width:34%"></colgroup>
      <tr>
        <td><span>${esc(P.name)}</span><b></b></td>
        <td><b></b></td>
        <td><span>${esc(P.born)}</span><b></b></td>
        <td><b></b></td>
      </tr>
    </table>
    <div class="md-bcols">${boxes
      .map(
        (b) => `<div class="md-bsec">
      <b class="md-bhead">${esc(L.box)} ${esc(b.k)} — ${esc(b.head)}</b>
      <table class="grid md-grid md-bgrid">
        <colgroup><col style="width:84%"><col style="width:8%"><col style="width:8%"></colgroup>
        <thead><tr><th></th><th class="c">${esc(P.yes)}</th><th class="c">${esc(P.no)}</th></tr></thead>
        <tbody>${b.items.map(row).join('')}</tbody>
      </table>
    </div>`,
      )
      .join('')}</div>
    <div class="form-foot">${esc((centre && centre.name) || '')} &nbsp;|&nbsp; Form SW-MD-01 &nbsp;|&nbsp; page 2 &nbsp;|&nbsp; Rev. 02 &nbsp;|&nbsp; Octode</div>
  </div>`;
}

// Which follow-up box each of the ten questions opens, and which three the
// Chamber marks with an asterisk instead.
const MD_BOX = ['A', 'B', '*', 'C', '*', 'D', 'E', 'F', 'G', '*'];


// The Chamber's page two: the follow-up questions behind each answer on page
// one. Box A to box G, in the paper's own language.
const MD_BOXES = {
  en: [
    { k: "A", head: "I have / have had:", items: [
      "Chest surgery, heart surgery, heart valve surgery, an implantable medical device (for example a stent, a pacemaker or a neurostimulator), pneumothorax, and/or chronic lung disease.",
      "Asthma, wheezing, severe allergies, hay fever or congested airways within the last 12 months that limits my physical activity or exercise.",
      "A problem or illness involving my heart such as angina, chest pain on exertion, heart failure, immersion pulmonary oedema, heart attack or stroke, or I am taking medication for any heart condition.",
      "Recurrent bronchitis and currently coughing within the past 12 months, or I have been diagnosed with emphysema.",
      "Symptoms affecting my lungs, breathing, heart and/or blood in the last 30 days that impair my physical or mental performance.",
    ] },
    { k: "B", head: "I am over 45 years of age and:", items: [
      "I currently smoke or inhale nicotine by other means.",
      "I have a high cholesterol level.",
      "I have high blood pressure.",
      "A close blood relative died suddenly or of cardiac disease or stroke before the age of 50, or I have a family history of heart disease before the age of 50, including abnormal heart rhythms, coronary artery disease or cardiomyopathy.",
    ] },
    { k: "C", head: "I have / have had:", items: [
      "Sinus surgery within the last 6 months.",
      "Ear disease or ear surgery, hearing loss, or problems with balance.",
      "Recurrent sinusitis within the past 12 months.",
      "Eye surgery within the past 3 months.",
    ] },
    { k: "D", head: "I have / have had:", items: [
      "Head injury with loss of consciousness within the past 5 years.",
      "Persistent neurologic injury or disease.",
      "Recurring migraine headaches within the past 12 months, or I take medication to prevent them.",
      "Blackouts or fainting, full or partial loss of consciousness, within the last 5 years.",
      "Epilepsy, seizures or convulsions, or I take medication to prevent them.",
    ] },
    { k: "E", head: "I have / have had:", items: [
      "Behavioural health, mental or psychological problems requiring medical or psychiatric treatment.",
      "Major depression, suicidal thoughts, panic attacks, or uncontrolled bipolar disorder requiring medication or psychiatric treatment.",
      "A diagnosed mental health condition, or a learning or developmental disorder, that requires ongoing care or special accommodation.",
      "An addiction to drugs or alcohol requiring treatment within the last 5 years.",
    ] },
    { k: "F", head: "I have / have had:", items: [
      "Recurrent back problems in the last 6 months that limit my everyday activity.",
      "Back or spinal surgery within the last 12 months.",
      "Diabetes, controlled by diet or medication, or gestational diabetes within the last 12 months.",
      "An uncorrected hernia that limits my physical abilities.",
      "Active or untreated ulcers, problem wounds, or ulcer surgery within the last 6 months.",
    ] },
    { k: "G", head: "I have had:", items: [
      "Ostomy surgery and I do not have medical clearance to swim or take physical activity.",
      "Dehydration requiring medical treatment within the last 7 days.",
      "Active or untreated stomach or intestinal ulcers, or ulcer surgery within the last 6 months.",
      "Frequent heartburn, regurgitation, or gastro-oesophageal reflux disease (GERD).",
      "Active or uncontrolled ulcerative colitis or Crohn’s disease.",
      "Bariatric surgery within the last 12 months.",
    ] },
  ],
  de: [
    { k: "A", head: "Ich hatte / habe:", items: [
      "Operation an Brustkorb oder Herz, Herzklappenoperation, ein implantierbares medizinisches Gerät (zum Beispiel Stent, Herzschrittmacher oder Neurostimulator), Pneumothorax und/oder chronische Lungenerkrankung.",
      "Asthma, pfeifende Atmung, schwere Allergien, Heuschnupfen oder verstopfte Atemwege innerhalb der letzten 12 Monate, die meine körperliche Belastbarkeit einschränken.",
      "Ein Problem oder eine Erkrankung des Herzens wie Angina pectoris, Brustschmerz bei Belastung, Herzschwäche, Lungenödem beim Tauchen, Herzinfarkt oder Schlaganfall, oder ich nehme Medikamente für eine Herzerkrankung.",
      "Wiederkehrende Bronchitis und aktuell Husten innerhalb der letzten 12 Monate, oder bei mir wurde ein Emphysem festgestellt.",
      "Beschwerden an Lunge, Atmung, Herz und/oder Blut in den letzten 30 Tagen, die meine körperliche oder geistige Leistungsfähigkeit beeinträchtigen.",
    ] },
    { k: "B", head: "Ich bin über 45 Jahre alt und:", items: [
      "Ich rauche derzeit oder nehme Nikotin auf andere Weise auf.",
      "Ich habe einen hohen Cholesterinwert.",
      "Ich habe hohen Blutdruck.",
      "Ein naher Blutsverwandter ist plötzlich oder an einer Herzerkrankung oder einem Schlaganfall vor dem 50. Lebensjahr gestorben, oder es gibt in meiner Familie Herzerkrankungen vor dem 50. Lebensjahr, einschließlich Herzrhythmusstörungen, koronarer Herzkrankheit oder Kardiomyopathie.",
    ] },
    { k: "C", head: "Ich hatte / habe:", items: [
      "Nasennebenhöhlen-Operation innerhalb der letzten 6 Monate.",
      "Ohrenerkrankung oder Ohrenoperation, Hörverlust oder Gleichgewichtsstörungen.",
      "Wiederkehrende Nasennebenhöhlenentzündung innerhalb der letzten 12 Monate.",
      "Augenoperation innerhalb der letzten 3 Monate.",
    ] },
    { k: "D", head: "Ich hatte / habe:", items: [
      "Kopfverletzung mit Bewusstlosigkeit innerhalb der letzten 5 Jahre.",
      "Andauernde neurologische Verletzung oder Erkrankung.",
      "Wiederkehrende Migräne innerhalb der letzten 12 Monate, oder ich nehme Medikamente dagegen.",
      "Ohnmacht oder Bewusstlosigkeit, vollständig oder teilweise, innerhalb der letzten 5 Jahre.",
      "Epilepsie, Anfälle oder Krämpfe, oder ich nehme Medikamente dagegen.",
    ] },
    { k: "E", head: "Ich hatte / habe:", items: [
      "Psychische oder seelische Probleme, die ärztliche oder psychiatrische Behandlung erfordern.",
      "Schwere Depression, Suizidgedanken, Panikattacken oder eine unbehandelte bipolare Störung, die Medikamente oder psychiatrische Behandlung erfordert.",
      "Eine diagnostizierte psychische Erkrankung oder eine Lern- oder Entwicklungsstörung, die laufende Betreuung oder besondere Rücksicht erfordert.",
      "Eine Sucht nach Drogen oder Alkohol, die innerhalb der letzten 5 Jahre behandelt werden musste.",
    ] },
    { k: "F", head: "Ich hatte / habe:", items: [
      "Wiederkehrende Rückenprobleme in den letzten 6 Monaten, die meinen Alltag einschränken.",
      "Rücken- oder Wirbelsäulenoperation innerhalb der letzten 12 Monate.",
      "Diabetes, mit Diät oder Medikamenten eingestellt, oder Schwangerschaftsdiabetes innerhalb der letzten 12 Monate.",
      "Einen nicht korrigierten Leistenbruch, der meine körperliche Belastbarkeit einschränkt.",
      "Aktive oder unbehandelte Geschwüre, schlecht heilende Wunden oder eine Magenoperation innerhalb der letzten 6 Monate.",
    ] },
    { k: "G", head: "Ich hatte:", items: [
      "Eine künstliche Darmöffnung (Stoma) und keine ärztliche Freigabe zum Schwimmen oder für körperliche Belastung.",
      "Flüssigkeitsmangel, der innerhalb der letzten 7 Tage ärztlich behandelt werden musste.",
      "Aktive oder unbehandelte Magen- oder Darmgeschwüre oder eine Magenoperation innerhalb der letzten 6 Monate.",
      "Häufiges Sodbrennen, Aufstoßen oder Refluxkrankheit (GERD).",
      "Aktive oder unbehandelte Colitis ulcerosa oder Morbus Crohn.",
      "Eine Adipositas-Operation innerhalb der letzten 12 Monate.",
    ] },
  ],
  ru: [
    { k: "A", head: "У меня было / есть:", items: [
      "Операция на грудной клетке или сердце, операция на клапане сердца, имплантируемое устройство (например стент, кардиостимулятор или нейростимулятор), пневмоторакс и/или хроническое заболевание легких.",
      "Астма, свистящее дыхание, тяжёлые аллергии, сенная лихорадка или заложенные дыхательные пути в течение последних 12 месяцев, что ограничивает мою физическую нагрузку.",
      "Проблема или заболевание сердца: стенокардия, боль в груди при нагрузке, сердечная недостаточность, отёк лёгких при погружении, инфаркт или инсульт, или я принимаю лекарства от заболевания сердца.",
      "Хронический бронхит и кашель в течение последних 12 месяцев, или мне поставили диагноз эмфизема.",
      "Симптомы, затрагивающие лёгкие, дыхание, сердце и/или кровь в последние 30 дней, которые мешают мне физически или умственно.",
    ] },
    { k: "B", head: "Мне больше 45 лет и:", items: [
      "Я курю или употребляю никотин другим способом.",
      "У меня высокий уровень холестерина.",
      "У меня высокое давление.",
      "Близкий кровный родственник умер внезапно или от болезни сердца либо инсульта до 50 лет, или в моей семье были болезни сердца до 50 лет, включая нарушения ритма, ишемическую болезнь сердца или кардиомиопатию.",
    ] },
    { k: "C", head: "У меня было / есть:", items: [
      "Операция на носовых пазухах в течение последних 6 месяцев.",
      "Заболевание ушей или операция на ушах, потеря слуха или проблемы с равновесием.",
      "Хронический синусит в течение последних 12 месяцев.",
      "Операция на глазах в течение последних 3 месяцев.",
    ] },
    { k: "D", head: "У меня было / есть:", items: [
      "Травма головы с потерей сознания в течение последних 5 лет.",
      "Стойкое неврологическое повреждение или заболевание.",
      "Повторяющаяся мигрень в течение последних 12 месяцев, или я принимаю лекарства от неё.",
      "Обмороки или потеря сознания, полная или частичная, в течение последних 5 лет.",
      "Эпилепсия, приступы или судороги, или я принимаю лекарства от них.",
    ] },
    { k: "E", head: "У меня было / есть:", items: [
      "Психические или психологические проблемы, требующие врачебного или психиатрического лечения.",
      "Тяжёлая депрессия, мысли о суициде, панические атаки или неконтролируемое биполярное расстройство, требующие лекарств или психиатрического лечения.",
      "Диагностированное психическое заболевание или нарушение обучения или развития, требующее постоянного наблюдения или особых условий.",
      "Зависимость от наркотиков или алкоголя, требовавшая лечения в течение последних 5 лет.",
    ] },
    { k: "F", head: "У меня было / есть:", items: [
      "Повторяющиеся проблемы со спиной в последние 6 месяцев, ограничивающие мою повседневную активность.",
      "Операция на спине в течение последних 12 месяцев.",
      "Диабет, компенсированный диетой или лекарствами, или гестационный диабет в течение последних 12 месяцев.",
      "Некорректированная грыжа, ограничивающая мою физическую активность.",
      "Активная или нелеченая язва, плохо заживающие раны, или операция по поводу язвы в течение последних 6 месяцев.",
    ] },
    { k: "G", head: "У меня было:", items: [
      "Операция с наложением стомы и нет медицинского допуска к плаванию или физической нагрузке.",
      "Обезвоживание, требовавшее медицинской помощи в течение последних 7 дней.",
      "Активная или нелеченая язва желудка или кишечника или операция по поводу язвы в течение последних 6 месяцев.",
      "Частая изжога, отрыжка или гастроэзофагеальный рефлюкс (GERD).",
      "Активный или неконтролируемый язвенный колит или болезнь Крона.",
      "Операция по снижению веса (бариатрическая) в течение последних 12 месяцев.",
    ] },
  ],
};


// What the physician's page says about itself, in the paper's language.
const MD_PAGE2 = {
  "en": {
    "title": "DIVER MEDICAL — PHYSICIAN'S PAGE",
    "sub": "The follow-up questions behind the answers on page 1",
    "name": "PARTICIPANT NAME",
    "born": "BIRTHDATE",
    "date": "DATE",
    "yes": "YES",
    "no": "NO"
  },
  "de": {
    "title": "TAUCHER — SEITE DES ARZTES",
    "sub": "Die Nachfragen zu den Antworten auf Seite 1",
    "name": "NAME DES TEILNEHMERS",
    "born": "GEBURTSDATUM",
    "date": "DATUM",
    "yes": "JA",
    "no": "NEIN"
  },
  "ru": {
    "title": "ДАЙВЕР — СТРАНИЦА ВРАЧА",
    "sub": "Уточняющие вопросы к ответам на первой странице",
    "name": "ИМЯ УЧАСТНИКА",
    "born": "ДАТА РОЖДЕНИЯ",
    "date": "ДАТА",
    "yes": "ДА",
    "no": "НЕТ"
  }
};

function medicalFormHtml({ centre = {}, lang = 'en' }) {
  const L = MD_LANGS[lang] || MD_LANGS.en;
  return `<div class="md-sheet md-lang-${esc(lang)}" dir="ltr">
    ${centreHead(centre)}
    <div class="form-title md-title">
      <div class="ft-en">${esc(L.title)}</div>
      <div class="ft-sub">${esc(L.sub)}</div>
    </div>
    <table class="hdr md-hdr">
      <colgroup><col style="width:24%"><col style="width:26%"><col style="width:25%"><col style="width:25%"></colgroup>
      <tr>
        <td><span>${esc(L.date)}</span><b></b></td>
        <td><span>${esc(L.boat)}</span><b></b></td>
        <td><span>${esc(L.trip)}</span><b></b></td>
        <td><span>${esc(L.guide)}</span><b></b></td>
      </tr>
    </table>
    <p class="md-statement md-intro">${esc(L.intro)}</p>
    <p class="md-statement md-preg"><b>${esc(L.pregNote)}</b></p>
    <table class="grid md-grid">
      <thead><tr>
        <th class="c" style="width:5%">${esc(L.hash)}</th>
        <th style="width:72%">${esc(L.question)}</th>
        <th class="c" style="width:7%">${esc(L.box)}</th>
        <th class="c" style="width:8%">${esc(L.yes)}</th>
        <th class="c" style="width:8%">${esc(L.no)}</th>
      </tr></thead>
      <tbody>${L.questions.map((q, i) => `<tr>
        <td class="c md-n">${i + 1}</td>
        <td class="md-q">${esc(q)}</td>
        <td class="c md-boxmark">${esc(MD_BOX[i] || '')}</td>
        <td class="c md-tick">${tick}</td>
        <td class="c md-tick">${tick}</td>
      </tr>`).join('')}</tbody>
    </table>
    <p class="md-statement md-ref">${esc(L.referral)}</p>
    <p class="md-statement"><b>${esc(L.statementLead)}</b> ${esc(L.statement)}</p>
    <table class="md-sign">
      <colgroup><col style="width:13%"><col style="width:36%"><col style="width:11%"><col style="width:40%"></colgroup>
      <tr>
        <td class="md-lab">${esc(L.signature)}</td><td class="md-line"></td>
        <td class="md-lab">${esc(L.date)}</td><td class="md-line"></td>
      </tr>
      <tr>
        <td class="md-lab">${esc(L.name)}</td><td class="md-line"></td>
        <td class="md-lab">${esc(L.born)}</td><td class="md-line"></td>
      </tr>
      <tr>
        <td class="md-lab">${esc(L.guardian)}</td><td class="md-line"></td>
        <td class="md-lab">${esc(L.date)}</td><td class="md-line"></td>
      </tr>
    </table>
    <div class="md-rule"></div>
    <div class="md-phys">${esc(L.physician)}</div>
    <table class="md-sign md-sign-doc">
      <colgroup><col style="width:13%"><col style="width:36%"><col style="width:11%"><col style="width:40%"></colgroup>
      <tr>
        <td class="md-lab">${esc(L.doctor)}</td><td class="md-line"></td>
        <td class="md-lab">${esc(L.date)}</td><td class="md-line"></td>
      </tr>
    </table>
    <div class="md-boxes">
      <div class="md-box"><span>${esc(L.approved)} ${tick}</span><span>${esc(L.notApproved)} ${tick}</span></div>
      <div class="md-box md-stamp">${esc(L.stamp)}</div>
    </div>
    <div class="form-note">${esc(L.note)}</div>
    <div class="form-foot">${esc((centre && centre.name) || '')} &nbsp;|&nbsp; Form SW-MD-01 &nbsp;|&nbsp; Rev. 02 &nbsp;|&nbsp; Octode</div>
  </div>
  ${physicianPage(centre, lang)}`;
}

export function printMedicalForm({ centre = {}, copies = 1, lang = 'en' } = {}) {
  printBlankPaper('SW-MD-01', { centre, copies, lang });
}

// --- the blank papers: SW-RL-01, SW-DR-01, SW-NX-01 ---------------------
//
// Three more of the centre's own forms, printed blank from the same place as
// the medical declaration and on the same frame: the release a diver signs
// before his first dive, the check-in sheet the desk fills for each guest, and
// the nitrox log the station signs for every cylinder. None of them is filled
// from the app: they are paper the desk hands out, and the app's job is to put
// the right sheet in the printer with the centre's mark on it.
//
// They share one entry point — printBlankPaper(code, { copies }) — so the list
// of papers in the app is a list of codes, and the next form is one more case
// here and one more row there.

// The release, in the three languages the centre prints. Same rule as the
// medical declaration: the sheet is entirely in the language the desk chose
// before it printed, because a guest signs what he can read, and a release he
// cannot read is not a release. English is what the form was approved in; the
// German and Russian are translations of it, word for word.
// The Chamber's own release, not ours. SW-RL-01 follows the wording of the
// CDWS «Liability Release & Assumption of Risk Agreement» — the form the
// Chamber publishes for diving, safari and snorkelling — section for section:
// the statement, the warning, and the exclusion of liability with its five
// affirmations. The English is the Chamber's own; the German and Russian are
// translations of that English, because the Chamber publishes no German and its
// own Russian is the English text again with the spaces lost in the export.
const RL_LANGS = {
  en: {
    title: 'LIABILITY RELEASE & ASSUMPTION OF RISK AGREEMENT',
    sub: 'Diving, safari and snorkelling \u00b7 CDWS form',
    date: 'DATE', boat: 'BOAT', sites: 'DESTINATION / DIVE SITES', guide: 'MAIN GUIDE',
    medicalBox: 'MEDICAL BOX', o2: 'O2 TANK PRESSURE', timeIn: 'TIME IN', timeOut: 'TIME OUT',
    diver: 'DIVER', nat: 'NAT.', hotel: 'HOTEL', room: 'ROOM NO.', idNo: 'PASSPORT / ID NO.',
    statementHead: 'STATEMENT',
    statement:
      'This is a statement in which you are informed of the risks of snorkelling and skin diving. The statement also sets out the circumstances in which you participate in the snorkelling / skin diving programme at your own risk. Your signature on this statement is required as proof that you have received and read this statement. It is important that you read the contents of this statement before signing it. If you do not understand anything contained in this statement then please discuss it with your dive professional. If you are a minor, this form must also be signed by a parent or guardian.',
    warningHead: 'WARNING',
    warning:
      'Snorkelling and skin diving have inherent risks which may result in serious injury or death. Snorkelling and skin diving are physically strenuous activities and you will be exerting yourself during this programme. You must advise truthfully and fully inform the dive professionals and the facility through which this programme is offered of your medical history.',
    exclusionHead: 'EXCLUSION OF LIABILITY',
    exclusionLead:
      'Past or present medical conditions may be contraindicative to my participation in the programme.',
    affirmations: [
      'I affirm that I am not currently suffering from a cold or congestion or have an ear infection.',
      'I affirm that I do not have a history of seizures, dizziness or fainting.',
      'I affirm that I do not have a history of heart condition (e.g. cardiovascular disease, angina, heart attack).',
      'I further affirm that I do not have a history of respiratory problems such as asthma, emphysema or tuberculosis.',
      'I affirm that I am not currently taking medication that carries a warning about any impairment of my physical or mental abilities.',
    ],
    yes: 'YES', no: 'NO',
    signature: 'DIVER SIGNATURE', parent: 'PARENT / GUARDIAN SIGNATURE', guideSign: 'GUIDE',
    name: 'NAME', time: 'TIME',
    note: 'The wording follows the CDWS Liability Release & Assumption of Risk Agreement for diving, safari and snorkelling. One per guest, signed before the first dive.',
  },
  de: {
    title: 'HAFTUNGSVERZICHT UND RISIKO\u00dcBERNAHME',
    sub: 'Tauchen, Safari und Schnorcheln \u00b7 CDWS-Formular',
    date: 'DATUM', boat: 'BOOT', sites: 'ZIEL / TAUCHPL\u00c4TZE', guide: 'HAUPTGUIDE',
    medicalBox: 'MEDIZINISCHER KASTEN', o2: 'O2-FLASCHENDRUCK', timeIn: 'EINSTIEG', timeOut: 'AUSSTIEG',
    diver: 'TAUCHER', nat: 'STAAT', hotel: 'HOTEL', room: 'ZIMMER-NR.', idNo: 'REISEPASS / AUSWEIS-NR.',
    statementHead: 'ERKL\u00c4RUNG',
    statement:
      'Dies ist eine Erkl\u00e4rung, in der Sie \u00fcber die Risiken des Schnorchelns und des Freitauchens unterrichtet werden. Die Erkl\u00e4rung legt au\u00dferdem die Umst\u00e4nde dar, unter denen Sie am Schnorchel- bzw. Freitauchprogramm auf eigene Gefahr teilnehmen. Ihre Unterschrift auf dieser Erkl\u00e4rung ist der Nachweis, dass Sie diese Erkl\u00e4rung erhalten und gelesen haben. Lesen Sie den Inhalt dieser Erkl\u00e4rung bitte vor der Unterschrift. Wenn Sie etwas in dieser Erkl\u00e4rung nicht verstehen, besprechen Sie es bitte mit Ihrem Tauchlehrer. Minderj\u00e4hrige m\u00fcssen dieses Formular zus\u00e4tzlich von einem Elternteil oder Erziehungsberechtigten unterschreiben lassen.',
    warningHead: 'WARNUNG',
    warning:
      'Schnorcheln und Freitauchen bergen Risiken, die zu schweren Verletzungen oder zum Tod f\u00fchren k\u00f6nnen. Schnorcheln und Freitauchen sind k\u00f6rperlich anstrengende T\u00e4tigkeiten, und Sie werden sich in diesem Programm anstrengen. Sie m\u00fcssen die Tauchlehrer und die Einrichtung, \u00fcber die dieses Programm angeboten wird, wahrheitsgem\u00e4\u00df und vollst\u00e4ndig \u00fcber Ihre Krankengeschichte informieren.',
    exclusionHead: 'HAFTUNGSAUSSCHLUSS',
    exclusionLead:
      'Fr\u00fchere oder bestehende Erkrankungen k\u00f6nnen gegen meine Teilnahme am Programm sprechen.',
    affirmations: [
      'Ich versichere, dass ich derzeit weder an einer Erk\u00e4ltung noch an verstopfter Nase leide und keine Ohrenentz\u00fcndung habe.',
      'Ich versichere, dass ich keine Vorgeschichte von Kr\u00e4mpfen, Schwindel oder Ohnmacht habe.',
      'Ich versichere, dass ich keine Vorgeschichte einer Herzerkrankung habe (z. B. Herz-Kreislauf-Erkrankung, Angina pectoris, Herzinfarkt).',
      'Ich versichere weiter, dass ich keine Vorgeschichte von Atemwegserkrankungen wie Asthma, Emphysem oder Tuberkulose habe.',
      'Ich versichere, dass ich derzeit keine Medikamente einnehme, die einen Warnhinweis auf eine Beeintr\u00e4chtigung meiner k\u00f6rperlichen oder geistigen F\u00e4higkeiten tragen.',
    ],
    yes: 'JA', no: 'NEIN',
    signature: 'UNTERSCHRIFT TAUCHER', parent: 'ERZIEHUNGSBERECHTIGTE(R)', guideSign: 'GUIDE',
    name: 'NAME', time: 'ZEIT',
    note: 'Der Wortlaut folgt dem CDWS Liability Release & Assumption of Risk Agreement f\u00fcr Tauchen, Safari und Schnorcheln. Eines pro Gast, unterschrieben vor dem ersten Tauchgang.',
  },
  ru: {
    title: '\u041e\u0422\u041a\u0410\u0417 \u041e\u0422 \u041e\u0422\u0412\u0415\u0422\u0421\u0422\u0412\u0415\u041d\u041d\u041e\u0421\u0422\u0418 \u0418 \u041f\u0420\u0418\u041d\u042f\u0422\u0418\u0415 \u0420\u0418\u0421\u041a\u0410',
    sub: '\u0414\u0430\u0439\u0432\u0438\u043d\u0433, \u0441\u0430\u0444\u0430\u0440\u0438 \u0438 \u0441\u043d\u043e\u0440\u043a\u0435\u043b\u0438\u043d\u0433 \u00b7 \u0444\u043e\u0440\u043c\u0430 CDWS',
    date: '\u0414\u0410\u0422\u0410', boat: '\u041a\u0410\u0422\u0415\u0420', sites: '\u041c\u0415\u0421\u0422\u041e / \u0421\u0410\u0419\u0422\u042b', guide: '\u0413\u041b\u0410\u0412\u041d\u042b\u0419 \u0413\u0418\u0414',
    medicalBox: '\u041c\u0415\u0414\u0418\u0426\u0418\u041d\u0421\u041a\u0410\u042f \u0410\u041f\u0422\u0415\u0427\u041a\u0410', o2: '\u0414\u0410\u0412\u041b\u0415\u041d\u0418\u0415 \u0412 \u0411\u0410\u041b\u041b\u041e\u041d\u0415 O2', timeIn: '\u0412\u0425\u041e\u0414 \u0412 \u0412\u041e\u0414\u0423', timeOut: '\u0412\u042b\u0425\u041e\u0414 \u0418\u0417 \u0412\u041e\u0414\u042b',
    diver: '\u0414\u0410\u0419\u0412\u0415\u0420', nat: '\u0413\u0420\u0410\u0416\u0414\u0410\u041d\u0421\u0422\u0412\u041e', hotel: '\u041e\u0422\u0415\u041b\u042c', room: '\u041d\u041e\u041c\u0415\u0420', idNo: '\u041f\u0410\u0421\u041f\u041e\u0420\u0422 / \u0423\u0414\u041e\u0421\u0422\u041e\u0412\u0415\u0420\u0415\u041d\u0418\u0415',
    statementHead: '\u0417\u0410\u042f\u0412\u041b\u0415\u041d\u0418\u0415',
    statement:
      '\u042d\u0442\u043e \u0437\u0430\u044f\u0432\u043b\u0435\u043d\u0438\u0435, \u0432 \u043a\u043e\u0442\u043e\u0440\u043e\u043c \u0432\u0430\u0441 \u0438\u043d\u0444\u043e\u0440\u043c\u0438\u0440\u0443\u044e\u0442 \u043e \u0440\u0438\u0441\u043a\u0430\u0445 \u0441\u043d\u043e\u0440\u043a\u0435\u043b\u0438\u043d\u0433\u0430 \u0438 \u043f\u043e\u0434\u0432\u043e\u0434\u043d\u043e\u0433\u043e \u043f\u043b\u0430\u0432\u0430\u043d\u0438\u044f \u0441 \u043c\u0430\u0441\u043a\u043e\u0439. \u0412 \u0437\u0430\u044f\u0432\u043b\u0435\u043d\u0438\u0438 \u0442\u0430\u043a\u0436\u0435 \u0438\u0437\u043b\u043e\u0436\u0435\u043d\u044b \u043e\u0431\u0441\u0442\u043e\u044f\u0442\u0435\u043b\u044c\u0441\u0442\u0432\u0430, \u043f\u0440\u0438 \u043a\u043e\u0442\u043e\u0440\u044b\u0445 \u0432\u044b \u0443\u0447\u0430\u0441\u0442\u0432\u0443\u0435\u0442\u0435 \u0432 \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u0435 \u0441\u043d\u043e\u0440\u043a\u0435\u043b\u0438\u043d\u0433\u0430 / \u043f\u043e\u0434\u0432\u043e\u0434\u043d\u043e\u0433\u043e \u043f\u043b\u0430\u0432\u0430\u043d\u0438\u044f \u043d\u0430 \u0441\u0432\u043e\u0439 \u0441\u0442\u0440\u0430\u0445 \u0438 \u0440\u0438\u0441\u043a. \u0412\u0430\u0448\u0430 \u043f\u043e\u0434\u043f\u0438\u0441\u044c \u043f\u043e\u0434 \u044d\u0442\u0438\u043c \u0437\u0430\u044f\u0432\u043b\u0435\u043d\u0438\u0435\u043c \u0442\u0440\u0435\u0431\u0443\u0435\u0442\u0441\u044f \u043a\u0430\u043a \u0434\u043e\u043a\u0430\u0437\u0430\u0442\u0435\u043b\u044c\u0441\u0442\u0432\u043e \u0442\u043e\u0433\u043e, \u0447\u0442\u043e \u0432\u044b \u043f\u043e\u043b\u0443\u0447\u0438\u043b\u0438 \u0438 \u043f\u0440\u043e\u0447\u0438\u0442\u0430\u043b\u0438 \u044d\u0442\u043e \u0437\u0430\u044f\u0432\u043b\u0435\u043d\u0438\u0435. \u0412\u0430\u0436\u043d\u043e \u043f\u0440\u043e\u0447\u0438\u0442\u0430\u0442\u044c \u0441\u043e\u0434\u0435\u0440\u0436\u0430\u043d\u0438\u0435 \u0437\u0430\u044f\u0432\u043b\u0435\u043d\u0438\u044f \u0434\u043e \u043f\u043e\u0434\u043f\u0438\u0441\u0438. \u0415\u0441\u043b\u0438 \u0432\u0430\u043c \u0447\u0442\u043e-\u0442\u043e \u043d\u0435\u043f\u043e\u043d\u044f\u0442\u043d\u043e, \u043e\u0431\u0441\u0443\u0434\u0438\u0442\u0435 \u044d\u0442\u043e \u0441 \u0432\u0430\u0448\u0438\u043c \u0438\u043d\u0441\u0442\u0440\u0443\u043a\u0442\u043e\u0440\u043e\u043c. \u0415\u0441\u043b\u0438 \u0432\u044b \u043d\u0435\u0441\u043e\u0432\u0435\u0440\u0448\u0435\u043d\u043d\u043e\u043b\u0435\u0442\u043d\u0438\u0439, \u0444\u043e\u0440\u043c\u0443 \u0434\u043e\u043b\u0436\u0435\u043d \u0442\u0430\u043a\u0436\u0435 \u043f\u043e\u0434\u043f\u0438\u0441\u0430\u0442\u044c \u0440\u043e\u0434\u0438\u0442\u0435\u043b\u044c \u0438\u043b\u0438 \u043e\u043f\u0435\u043a\u0443\u043d.',
    warningHead: '\u041f\u0420\u0415\u0414\u0423\u041f\u0420\u0415\u0416\u0414\u0415\u041d\u0418\u0415',
    warning:
      '\u0421\u043d\u043e\u0440\u043a\u0435\u043b\u0438\u043d\u0433 \u0438 \u043f\u043e\u0434\u0432\u043e\u0434\u043d\u043e\u0435 \u043f\u043b\u0430\u0432\u0430\u043d\u0438\u0435 \u0441 \u043c\u0430\u0441\u043a\u043e\u0439 \u0441\u0432\u044f\u0437\u0430\u043d\u044b \u0441 \u0440\u0438\u0441\u043a\u0430\u043c\u0438, \u043a\u043e\u0442\u043e\u0440\u044b\u0435 \u043c\u043e\u0433\u0443\u0442 \u043f\u0440\u0438\u0432\u0435\u0441\u0442\u0438 \u043a \u0441\u0435\u0440\u044c\u0451\u0437\u043d\u043e\u0439 \u0442\u0440\u0430\u0432\u043c\u0435 \u0438\u043b\u0438 \u0441\u043c\u0435\u0440\u0442\u0438. \u0421\u043d\u043e\u0440\u043a\u0435\u043b\u0438\u043d\u0433 \u0438 \u043f\u043e\u0434\u0432\u043e\u0434\u043d\u043e\u0435 \u043f\u043b\u0430\u0432\u0430\u043d\u0438\u0435 \u2014 \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u0438 \u0442\u044f\u0436\u0451\u043b\u044b\u0435 \u0437\u0430\u043d\u044f\u0442\u0438\u044f, \u0438 \u0432 \u044d\u0442\u043e\u0439 \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u0435 \u0432\u044b \u0431\u0443\u0434\u0435\u0442\u0435 \u043d\u0430\u0433\u0440\u0443\u0436\u0430\u0442\u044c \u0441\u0435\u0431\u044f. \u0412\u044b \u043e\u0431\u044f\u0437\u0430\u043d\u044b \u043f\u0440\u0430\u0432\u0434\u0438\u0432\u043e \u0438 \u043f\u043e\u043b\u043d\u043e\u0441\u0442\u044c\u044e \u0441\u043e\u043e\u0431\u0449\u0438\u0442\u044c \u0438\u043d\u0441\u0442\u0440\u0443\u043a\u0442\u043e\u0440\u0430\u043c \u0438 \u0446\u0435\u043d\u0442\u0440\u0443, \u0447\u0435\u0440\u0435\u0437 \u043a\u043e\u0442\u043e\u0440\u044b\u0439 \u043f\u0440\u0435\u0434\u043b\u0430\u0433\u0430\u0435\u0442\u0441\u044f \u044d\u0442\u0430 \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u0430, \u0441\u0432\u0435\u0434\u0435\u043d\u0438\u044f \u043e \u0441\u0432\u043e\u0435\u043c \u0437\u0434\u043e\u0440\u043e\u0432\u044c\u0435.',
    exclusionHead: '\u0418\u0421\u041a\u041b\u042e\u0427\u0415\u041d\u0418\u0415 \u041e\u0422\u0412\u0415\u0422\u0421\u0422\u0412\u0415\u041d\u041d\u041e\u0421\u0422\u0418',
    exclusionLead:
      '\u041f\u0440\u043e\u0448\u043b\u044b\u0435 \u0438\u043b\u0438 \u043d\u0430\u0441\u0442\u043e\u044f\u0449\u0438\u0435 \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u044f \u043c\u043e\u0433\u0443\u0442 \u0431\u044b\u0442\u044c \u043f\u0440\u043e\u0442\u0438\u0432\u043e\u043f\u043e\u043a\u0430\u0437\u0430\u043d\u0438\u0435\u043c \u0434\u043b\u044f \u043c\u043e\u0435\u0433\u043e \u0443\u0447\u0430\u0441\u0442\u0438\u044f \u0432 \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u0435.',
    affirmations: [
      '\u042f \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044e, \u0447\u0442\u043e \u0432 \u043d\u0430\u0441\u0442\u043e\u044f\u0449\u0435\u0435 \u0432\u0440\u0435\u043c\u044f \u043d\u0435 \u0441\u0442\u0440\u0430\u0434\u0430\u044e \u043f\u0440\u043e\u0441\u0442\u0443\u0434\u043e\u0439, \u0437\u0430\u043b\u043e\u0436\u0435\u043d\u043d\u043e\u0441\u0442\u044c\u044e \u043d\u043e\u0441\u0430 \u0438\u043b\u0438 \u0438\u043d\u0444\u0435\u043a\u0446\u0438\u0435\u0439 \u0443\u0445\u0430.',
      '\u042f \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044e, \u0447\u0442\u043e \u0443 \u043c\u0435\u043d\u044f \u043d\u0435 \u0431\u044b\u043b\u043e \u0441\u0443\u0434\u043e\u0440\u043e\u0433, \u0433\u043e\u043b\u043e\u0432\u043e\u043a\u0440\u0443\u0436\u0435\u043d\u0438\u0439 \u0438\u043b\u0438 \u043e\u0431\u043c\u043e\u0440\u043e\u043a\u043e\u0432.',
      '\u042f \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044e, \u0447\u0442\u043e \u0443 \u043c\u0435\u043d\u044f \u043d\u0435 \u0431\u044b\u043b\u043e \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u0439 \u0441\u0435\u0440\u0434\u0446\u0430 (\u043d\u0430\u043f\u0440\u0438\u043c\u0435\u0440, \u0441\u0435\u0440\u0434\u0435\u0447\u043d\u043e-\u0441\u043e\u0441\u0443\u0434\u0438\u0441\u0442\u044b\u0445 \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u0439, \u0441\u0442\u0435\u043d\u043e\u043a\u0430\u0440\u0434\u0438\u0438, \u0441\u0435\u0440\u0434\u0435\u0447\u043d\u043e\u0433\u043e \u043f\u0440\u0438\u0441\u0442\u0443\u043f\u0430).',
      '\u042f \u0442\u0430\u043a\u0436\u0435 \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044e, \u0447\u0442\u043e \u0443 \u043c\u0435\u043d\u044f \u043d\u0435 \u0431\u044b\u043b\u043e \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u0439 \u0434\u044b\u0445\u0430\u0442\u0435\u043b\u044c\u043d\u044b\u0445 \u043f\u0443\u0442\u0435\u0439, \u0442\u0430\u043a\u0438\u0445 \u043a\u0430\u043a \u0430\u0441\u0442\u043c\u0430, \u044d\u043c\u0444\u0438\u0437\u0435\u043c\u0430 \u0438\u043b\u0438 \u0442\u0443\u0431\u0435\u0440\u043a\u0443\u043b\u0451\u0437.',
      '\u042f \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044e, \u0447\u0442\u043e \u0432 \u043d\u0430\u0441\u0442\u043e\u044f\u0449\u0435\u0435 \u0432\u0440\u0435\u043c\u044f \u043d\u0435 \u043f\u0440\u0438\u043d\u0438\u043c\u0430\u044e \u043b\u0435\u043a\u0430\u0440\u0441\u0442\u0432, \u043d\u0430 \u043a\u043e\u0442\u043e\u0440\u044b\u0445 \u0435\u0441\u0442\u044c \u043f\u0440\u0435\u0434\u0443\u043f\u0440\u0435\u0436\u0434\u0435\u043d\u0438\u0435 \u043e \u0432\u043b\u0438\u044f\u043d\u0438\u0438 \u043d\u0430 \u043c\u043e\u0438 \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u0438\u0435 \u0438\u043b\u0438 \u0443\u043c\u0441\u0442\u0432\u0435\u043d\u043d\u044b\u0435 \u0441\u043f\u043e\u0441\u043e\u0431\u043d\u043e\u0441\u0442\u0438.',
    ],
    yes: '\u0414\u0410', no: '\u041d\u0415\u0422',
    signature: '\u041f\u041e\u0414\u041f\u0418\u0421\u042c \u0414\u0410\u0419\u0412\u0415\u0420\u0410', parent: '\u041f\u041e\u0414\u041f\u0418\u0421\u042c \u0417\u0410\u041a\u041e\u041d\u041d\u041e\u0413\u041e \u041f\u0420\u0415\u0414\u0421\u0422\u0410\u0412\u0418\u0422\u0415\u041b\u042f', guideSign: '\u0413\u0418\u0414',
    name: '\u0418\u041c\u042f', time: '\u0412\u0420\u0415\u041c\u042f',
    note: '\u0422\u0435\u043a\u0441\u0442 \u0441\u043e\u043e\u0442\u0432\u0435\u0442\u0441\u0442\u0432\u0443\u0435\u0442 CDWS Liability Release & Assumption of Risk Agreement \u0434\u043b\u044f \u0434\u0430\u0439\u0432\u0438\u043d\u0433\u0430, \u0441\u0430\u0444\u0430\u0440\u0438 \u0438 \u0441\u043d\u043e\u0440\u043a\u0435\u043b\u0438\u043d\u0433\u0430. \u041e\u0434\u0438\u043d \u043d\u0430 \u0433\u043e\u0441\u0442\u044f, \u043f\u043e\u0434\u043f\u0438\u0441\u044b\u0432\u0430\u0435\u0442\u0441\u044f \u0434\u043e \u043f\u0435\u0440\u0432\u043e\u0433\u043e \u043f\u043e\u0433\u0440\u0443\u0436\u0435\u043d\u0438\u044f.',
  },
};

// Two pieces the Chamber's form carries in Arabic only: a medical question with
// a yes/no answer, and the acknowledgement the guest signs under. The English and
// Russian sides of their sheet have neither, so a guest reading one of those signs
// a shorter document than a guest reading the Arabic. Both are here, in all three
// languages, so the paper says the same thing whichever one the guest is handed.
const RL_EXTRA = {
  en: {
    medQ:
      'Have you previously had problems with your lungs, breathing, heart or blood, or been diagnosed with COVID-19?',
    ackHead: 'ACKNOWLEDGEMENT',
    ack:
      'By signing this release we acknowledge that we know everything about this trip, its physical demands and the problems that may arise. We undertake to follow the instructions and guidance of the guide in charge. We acknowledge that we make this trip at our own responsibility, and that we must consult a doctor in the case of pregnancy, if we take medication regularly, or if we are over 45 and smoke or have high cholesterol, or if at any time we suffer a heart attack, asthma, wheezing, any kind of lung disease, or any previous chest surgery.',
  },
  de: {
    medQ:
      'Hatten Sie fr\u00fcher Probleme mit Lunge, Atmung, Herz oder Blut, oder wurde bei Ihnen COVID-19 diagnostiziert?',
    ackHead: 'BEST\u00c4TIGUNG',
    ack:
      'Mit der Unterzeichnung dieses Haftungsverzichts best\u00e4tigen wir, dass wir alles \u00fcber diese Fahrt, ihre k\u00f6rperlichen Anforderungen und die m\u00f6glichen Probleme wissen. Wir verpflichten uns, die Anweisungen und Hinweise des verantwortlichen Guides zu befolgen. Wir best\u00e4tigen, dass wir diese Fahrt auf eigene Verantwortung unternehmen und dass wir einen Arzt aufsuchen m\u00fcssen bei Schwangerschaft, bei regelm\u00e4\u00dfiger Medikamenteneinnahme, wenn wir \u00fcber 45 Jahre alt sind und rauchen oder einen erh\u00f6hten Cholesterinwert haben, oder wenn wir jederzeit einen Herzinfarkt, Asthma, pfeifende Atmung, irgendeine Lungenerkrankung oder eine fr\u00fchere Brustoperation erleiden.',
  },
  ru: {
    medQ:
      '\u0411\u044b\u043b\u0438 \u043b\u0438 \u0443 \u0432\u0430\u0441 \u0440\u0430\u043d\u044c\u0448\u0435 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u044b \u0441 \u043b\u0435\u0433\u043a\u0438\u043c\u0438, \u0434\u044b\u0445\u0430\u043d\u0438\u0435\u043c, \u0441\u0435\u0440\u0434\u0446\u0435\u043c \u0438\u043b\u0438 \u043a\u0440\u043e\u0432\u044c\u044e, \u0438\u043b\u0438 \u0432\u0430\u043c \u0434\u0438\u0430\u0433\u043d\u043e\u0441\u0442\u0438\u0440\u043e\u0432\u0430\u043b\u0438 COVID-19?',
    ackHead: '\u041f\u041e\u0414\u0422\u0412\u0415\u0420\u0416\u0414\u0415\u041d\u0418\u0415',
    ack:
      '\u041f\u043e\u0434\u043f\u0438\u0441\u044b\u0432\u0430\u044f \u0434\u0430\u043d\u043d\u044b\u0439 \u043e\u0442\u043a\u0430\u0437 \u043e\u0442 \u043e\u0442\u0432\u0435\u0442\u0441\u0442\u0432\u0435\u043d\u043d\u043e\u0441\u0442\u0438, \u043c\u044b \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u0435\u043c, \u0447\u0442\u043e \u0437\u043d\u0430\u0435\u043c \u0432\u0441\u0451 \u043e\u0431 \u044d\u0442\u043e\u0439 \u043f\u043e\u0435\u0437\u0434\u043a\u0435, \u0435\u0451 \u0444\u0438\u0437\u0438\u0447\u0435\u0441\u043a\u0438\u0445 \u0442\u0440\u0435\u0431\u043e\u0432\u0430\u043d\u0438\u044f\u0445 \u0438 \u0432\u043e\u0437\u043c\u043e\u0436\u043d\u044b\u0445 \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u0430\u0445. \u041c\u044b \u043e\u0431\u044f\u0437\u0443\u0435\u043c\u0441\u044f \u0441\u043b\u0435\u0434\u043e\u0432\u0430\u0442\u044c \u0443\u043a\u0430\u0437\u0430\u043d\u0438\u044f\u043c \u0438 \u0440\u0435\u043a\u043e\u043c\u0435\u043d\u0434\u0430\u0446\u0438\u044f\u043c \u043e\u0442\u0432\u0435\u0442\u0441\u0442\u0432\u0435\u043d\u043d\u043e\u0433\u043e \u0433\u0438\u0434\u0430. \u041c\u044b \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u0435\u043c, \u0447\u0442\u043e \u0441\u043e\u0432\u0435\u0440\u0448\u0430\u0435\u043c \u044d\u0442\u0443 \u043f\u043e\u0435\u0437\u0434\u043a\u0443 \u043d\u0430 \u0441\u0432\u043e\u044e \u043e\u0442\u0432\u0435\u0442\u0441\u0442\u0432\u0435\u043d\u043d\u043e\u0441\u0442\u044c, \u0438 \u0447\u0442\u043e \u043c\u044b \u043e\u0431\u044f\u0437\u0430\u043d\u044b \u043e\u0431\u0440\u0430\u0442\u0438\u0442\u044c\u0441\u044f \u043a \u0432\u0440\u0430\u0447\u0443 \u0432 \u0441\u043b\u0443\u0447\u0430\u0435 \u0431\u0435\u0440\u0435\u043c\u0435\u043d\u043d\u043e\u0441\u0442\u0438, \u043f\u0440\u0438 \u0440\u0435\u0433\u0443\u043b\u044f\u0440\u043d\u043e\u043c \u043f\u0440\u0438\u0451\u043c\u0435 \u043b\u0435\u043a\u0430\u0440\u0441\u0442\u0432, \u0435\u0441\u043b\u0438 \u043d\u0430\u043c \u0431\u043e\u043b\u044c\u0448\u0435 45 \u043b\u0435\u0442 \u0438 \u043c\u044b \u043a\u0443\u0440\u0438\u043c \u0438\u043b\u0438 \u0443 \u043d\u0430\u0441 \u043f\u043e\u0432\u044b\u0448\u0435\u043d\u043d\u044b\u0439 \u0445\u043e\u043b\u0435\u0441\u0442\u0435\u0440\u0438\u043d, \u0438\u043b\u0438 \u0435\u0441\u043b\u0438 \u0432 \u043b\u044e\u0431\u043e\u0435 \u0432\u0440\u0435\u043c\u044f \u043c\u044b \u043f\u0435\u0440\u0435\u043d\u043e\u0441\u0438\u043c \u0441\u0435\u0440\u0434\u0435\u0447\u043d\u044b\u0439 \u043f\u0440\u0438\u0441\u0442\u0443\u043f, \u0430\u0441\u0442\u043c\u0443, \u0441\u0432\u0438\u0441\u0442\u044f\u0449\u0435\u0435 \u0434\u044b\u0445\u0430\u043d\u0438\u0435, \u043b\u044e\u0431\u043e\u0435 \u0437\u0430\u0431\u043e\u043b\u0435\u0432\u0430\u043d\u0438\u0435 \u043b\u0435\u0433\u043a\u0438\u0445 \u0438\u043b\u0438 \u043f\u0435\u0440\u0435\u043d\u0435\u0441\u043b\u0438 \u043e\u043f\u0435\u0440\u0430\u0446\u0438\u044e \u043d\u0430 \u0433\u0440\u0443\u0434\u043d\u043e\u0439 \u043a\u043b\u0435\u0442\u043a\u0435.',
  },
};

function releaseHtml({ centre = {}, lang = 'en' } = {}) {
  const L = RL_LANGS[lang] || RL_LANGS.en;
  const X = RL_EXTRA[lang] || RL_EXTRA.en;
  const tick = '<i class="rl-box"></i>';
  const sign = (cells) =>
    `<tr>${cells
      .map(([lab, w]) =>
        lab ? `<td class="md-lab" style="width:${w}">${esc(lab)}</td>` : `<td class="md-line" style="width:${w}"></td>`,
      )
      .join('')}</tr>`;
  return `<div class="rl-sheet" dir="ltr">
    ${paperHead(centre, L.title, L.sub, [
      [[L.date], [L.boat], [L.sites], [L.guide]],
      [[L.medicalBox], [L.o2], [L.timeIn], [L.timeOut]],
    ])}
    <table class="hdr">
      <colgroup><col style="width:22%"><col style="width:28%"><col style="width:12%"><col style="width:13%"><col style="width:25%"></colgroup>
      <tr>
        <td><span>${esc(L.diver)}</span><b></b></td>
        <td><span>${esc(L.hotel)}</span><b></b></td>
        <td><span>${esc(L.room)}</span><b></b></td>
        <td><span>${esc(L.nat)}</span><b></b></td>
        <td><span>${esc(L.idNo)}</span><b></b></td>
      </tr>
    </table>
    <div class="rl-sec"><b>${esc(L.statementHead)}</b><p>${esc(L.statement)}</p></div>
    <div class="rl-sec"><b>${esc(L.warningHead)}</b><p>${esc(L.warning)}</p></div>
    <div class="rl-sec">
      <b>${esc(L.exclusionHead)}</b>
      <p>${esc(L.exclusionLead)}</p>
      <table class="grid rl-aff">
        <colgroup><col style="width:5%"><col style="width:77%"><col style="width:9%"><col style="width:9%"></colgroup>
        <thead><tr>
          <th class="c">#</th><th>${esc(L.exclusionHead)}</th>
          <th class="c">${esc(L.yes)}</th><th class="c">${esc(L.no)}</th>
        </tr></thead>
        <tbody>${L.affirmations
          .map(
            (a, i) => `<tr>
          <td class="c">${i + 1}</td>
          <td>${esc(a)}</td>
          <td class="c">${tick}</td>
          <td class="c">${tick}</td>
        </tr>`,
          )
          .join('')}</tbody>
      </table>
    </div>
    <div class="rl-sec">
      <b>${esc(X.ackHead)}</b>
      <table class="grid rl-aff">
        <colgroup><col style="width:82%"><col style="width:9%"><col style="width:9%"></colgroup>
        <thead><tr><th></th><th class="c">${esc(L.yes)}</th><th class="c">${esc(L.no)}</th></tr></thead>
        <tbody><tr><td>${esc(X.medQ)}</td><td class="c">${tick}</td><td class="c">${tick}</td></tr></tbody>
      </table>
      <p>${esc(X.ack)}</p>
    </div>
    <table class="grid rl-sign">
      <colgroup><col style="width:24%"><col style="width:34%"><col style="width:8%"><col style="width:34%"></colgroup>
      ${sign([[L.signature, '24%'], ['', '34%'], [L.date, '8%'], ['', '34%']])}
      ${sign([[L.parent, '24%'], ['', '34%'], [L.date, '8%'], ['', '34%']])}
      ${sign([[L.guideSign, '24%'], ['', '34%'], [L.time, '8%'], ['', '34%']])}
    </table>
    <div class="form-note">${esc(L.note)}</div>
    <div class="form-foot">${esc((centre && centre.name) || '')} &nbsp;|&nbsp; Form SW-RL-01 &nbsp;|&nbsp; Rev. 02 &nbsp;|&nbsp; Octode</div>
  </div>`;
}

// The centre's identity at the top of every paper in the papers list: its own
// mark, its name, and the details the manager typed once in settings — address,
// phone, website, licence number. One component, so the next paper wears the
// same head without being told. A field he never filled prints nothing at all:
// a label with no answer under it reads as a fault on the paper. Octode is the
// maker and not the centre, so it stays in the footer beside the form code.
function centreDetails(centre = {}) {
  const out = [];
  const addr = String(centre.address || '').trim();
  const phone = String(centre.phone || '').trim();
  const site = String(centre.website || centre.location || '').trim();
  const lic = String(centre.licenceNo || '').trim();
  const email = String(centre.email || '').trim();
  if (addr) out.push(`<span>${esc(addr)}</span>`);
  if (phone) out.push(`<span dir="ltr">${esc(phone)}</span>`);
  if (site) out.push(`<span dir="ltr">${esc(site)}</span>`);
  if (email) out.push(`<span dir="ltr">${esc(email)}</span>`);
  if (lic) out.push(`<span dir="ltr">${esc(lic)}</span>`);
  return out;
}

function centreHead(centre = {}) {
  const own = String(centre.logo || '').trim();
  const name = String(centre.name || '').trim();
  // The centre's own mark, its own name and the details it filled in. What it
  // has not filled in yet is an empty frame and a rule, so the paper says it is
  // waiting for them instead of borrowing somebody else's identity.
  const bits = centreDetails(centre);
  return `<div class="doc-brand-head paper-brand">
    ${own ? `<img class="doc-logo" src="${esc(own)}" alt="${esc(name)}" decoding="sync" width="120" height="40">` : emptyLogoBox(120, 40)}
    <div class="doc-brand-text">
      ${name ? `<div class="doc-brand-centre">${esc(name)}</div>` : '<span class="doc-name-empty"><i>CENTRE NAME</i></span>'}
      ${bits.length ? `<div class="doc-brand-meta">${bits.join('<i class="psep">\u00b7</i>')}</div>` : ''}
    </div>
  </div>`;
}

// The head every one of these papers wears: the mark, the title, and the four
// boxes the desk fills in or leaves empty. Blank means blank — the same rule the
// medical declaration follows, so a paper found in a file is honest about what
// the app wrote on it.
function paperHead(centre, title, sub, rows) {
  const cells = (list) =>
    list
      .map(([label, span]) =>
        span
          ? `<td colspan="${span}"><span>${esc(label)}</span><b></b></td>`
          : `<td><span>${esc(label)}</span><b></b></td>`,
      )
      .join('');
  return `${centreHead(centre)}
    <div class="form-title">
      <div class="ft-en">${esc(title)}</div>
      <div class="ft-sub">${esc(sub)}</div>
    </div>
    <table class="hdr">
      <colgroup><col style="width:24%"><col style="width:26%"><col style="width:25%"><col style="width:25%"></colgroup>
      ${(rows || [[['Date'], ['Boat'], ['Trip'], ['Guide']]])
        .map((r) => `<tr>${cells(r)}</tr>`)
        .join('')}
    </table>`;
}

// One guest block: the six facts the Chamber wants, the guest's signature, and
// the office's four ticks. Two to a sheet, cut down the dashed line, so a family
// of four is two sheets and not four.
// The same twelve boxes in the app's language: the hotel desk reads Arabic, and
// the form is the centre's own paper, not a prescribed official one.
const DR_AR = {
  'FIRST NAME': 'الاسم',
  'FAMILY NAME': 'اسم العائلة',
  'NATIONALITY': 'الجنسية',
  'DATE OF BIRTH': 'تاريخ الميلاد',
  'PASSPORT / ID NO.': 'الباسبور / الرقم القومي',
  'HOTEL': 'الفندق',
  'ROOM': 'الأوضة',
  'ARRIVAL \u2014 DEPARTURE': 'الوصول \u2014 المغادرة',
  'CERTIFICATION LEVEL': 'مستوى الشهادة',
  'ISSUED BY': 'صادرة من',
  'DIVES LOGGED': 'عدد الغطسات',
  'DATE OF LAST DIVE': 'تاريخ آخر غطسة',
};
const DR_CELLS = [
  ['FIRST NAME', 'FAMILY NAME', 'NATIONALITY', 'DATE OF BIRTH'],
  ['PASSPORT / ID NO.', 'HOTEL', 'ROOM', 'ARRIVAL \u2014 DEPARTURE'],
  ['CERTIFICATION LEVEL', 'ISSUED BY', 'DIVES LOGGED', 'DATE OF LAST DIVE'],
];

function checkInGuest(n) {
  return `<div class="dr-guest">
    <div class="dr-guest-head"><b>${P('الضيف', 'GUEST')} ${n}</b><span>${P('رقم القايمة', 'list no.')} <i class="dl-fill" style="width:26mm"></i></span></div>
    <table class="grid dr-grid">
      <colgroup><col style="width:25%"><col style="width:25%"><col style="width:25%"><col style="width:25%"></colgroup>
      ${DR_CELLS.map((row) => `<tr>${row.map((label) => `<td><span>${esc(P(DR_AR[label] || label, label))}</span></td>`).join('')}</tr>`).join('')}
    </table>
    <table class="md-sign dr-sign">
      <colgroup><col style="width:14%"><col style="width:36%"><col style="width:8%"><col style="width:42%"></colgroup>
      <tr>
        <td class="md-lab">${P('التوقيع', 'SIGNATURE')}</td><td class="md-line"></td>
        <td class="md-lab">${P('التاريخ', 'DATE')}</td><td class="md-line"></td>
      </tr>
    </table>
    <div class="dr-office"><b>${P('المكتب', 'OFFICE')}</b><span>${tick} ${P('الكارنيه اتشاف', 'card sighted')}</span><span>${tick} ${P('الباسبور اتصور', 'passport copied')}</span><span>${tick} ${P('إخلاء المسؤولية', 'release')}</span><span>${tick} ${P('نايتروكس', 'nitrox certified')}</span></div>
  </div>`;
}

function checkInHtml({ centre = {} }) {
  return `<div class="dr-sheet" dir="${P('rtl', 'ltr')}">
    ${paperHead(centre, P('تشيك إن الضيف', 'GUEST CHECK-IN'), P('غوص \u00b7 ورقة لكل ضيف \u00b7 تتقطع وتتحفظ مع التكت', 'Diving \u00b7 one per guest \u00b7 cut and file with the ticket'))}
    ${checkInGuest(1)}
    <div class="dr-cut"><i></i><span>${P('قطع', 'CUT')}</span><i></i></div>
    ${checkInGuest(2)}
    <div class="dr-checked"><span>${P('اتشاف على الريسبشن', 'CHECKED AT THE DESK')}</span><span>${P('بواسطة', 'by')} <i class="dl-fill" style="width:34mm"></i></span><span>${P('الساعة', 'time')} <i class="dl-fill" style="width:20mm"></i></span></div>
    <div class="form-note">${P('اللي الغرفة بتطلبه ورقة التشيك إن: الاسم، والوصول والمغادرة، والفندق والأوضة، ومستوى الشهادة والجهة اللي صادرتها، وعدد الغطسات، وتاريخ آخر غطسة، والجنسية. ومفيش غير كده على الورقة.', 'What the Chamber asks a check-in form to carry: name, arrival and departure, hotel and room, certification level and organisation, number of dives, date of last dive, nationality. Nothing else is on it.')}</div>
    <div class="form-foot">${esc((centre && centre.name) || '')} &nbsp;|&nbsp; ${P('نموذج', 'Form')} SW-DR-01 &nbsp;|&nbsp; ${P('مراجعة', 'Rev.')} 01 &nbsp;|&nbsp; Octode</div>
  </div>`;
}

// The station's own log. One line per fill, twenty to a landscape sheet, and
// the diver's own two readings side by side: what the blender wrote and what he
// read himself. A blank form carries none of it.
// The nitrox log is signed by the diver, so it prints in the language he reads:
// English, German or Russian, chosen at the desk.
const NX_LANGS = {
  en: {
    title: 'NITROX FILL LOG', sub: 'Every cylinder analysed and signed before it leaves the station',
    date: 'Date', boat: 'Boat', trip: 'Trip', guide: 'Guide',
    analyser: 'Analyser', blender: 'Blender', onBoard: 'Nitrox on board', oxygen: 'Oxygen kit',
    rule: 'I analysed this cylinder myself, it holds the mix written beside my name, and I will not go deeper than the MOD shown. A reading more than 1 % away from the fill: do not dive it, re-analyse or refill, and write what was done.',
    note: 'One line per fill, signed by the diver who analyses the cylinder. Nitrox is filled only against an enriched-air card seen at the desk.',
    cols: ['#', 'Tank no.', 'Mix', 'Bar', "Blender's %", "Diver's %", 'MOD m', 'Diver name', 'Cert no.', 'Diver signature', 'Filled by'],
  },
  de: {
    title: 'NITROX-FÜLLPROTOKOLL', sub: 'Jede Flasche wird analysiert und unterschrieben, bevor sie die Station verlässt',
    date: 'Datum', boat: 'Boot', trip: 'Fahrt', guide: 'Guide',
    analyser: 'Analysator', blender: 'Mischer', onBoard: 'Nitrox an Bord', oxygen: 'Sauerstoffkoffer',
    rule: 'Ich habe diese Flasche selbst analysiert, sie enthält das neben meinem Namen eingetragene Gemisch, und ich tauche nicht tiefer als die angegebene MOD. Bei einer Abweichung von mehr als 1 % gegenüber der Füllung: nicht tauchen, erneut analysieren oder nachfüllen und das Vorgehen eintragen.',
    note: 'Eine Zeile pro Füllung, unterschrieben von dem Taucher, der die Flasche analysiert. Nitrox wird nur gegen eine an der Rezeption vorgelegte Nitrox-Karte gefüllt.',
    cols: ['#', 'Flasche Nr.', 'Gemisch', 'Bar', 'Anteil Mischer', 'Anteil Taucher', 'MOD m', 'Name des Tauchers', 'Zert.-Nr.', 'Unterschrift Taucher', 'Gefüllt von'],
  },
  ru: {
    title: 'ЖУРНАЛ ЗАПРАВКИ НАЙТРОКСОМ', sub: 'Каждый баллон анализируется и подписывается перед выдачей со станции',
    date: 'Дата', boat: 'Катер', trip: 'Выезд', guide: 'Гид',
    analyser: 'Анализатор', blender: 'Оператор смеси', onBoard: 'Найтрокс на борту', oxygen: 'Кислородный набор',
    rule: 'Я сам проанализировал этот баллон, в нём смесь, указанная рядом с моим именем, и я не буду погружаться глубже указанного MOD. Если показание отличается от заправки более чем на 1 %: не погружаться, повторно проанализировать или перезаправить и записать, что было сделано.',
    note: 'Одна строка на одну заправку, подписывает дайвер, который анализирует баллон. Найтрокс заправляется только по карте найтрокса, предъявленной на ресепшене.',
    cols: ['#', 'Баллон №', 'Смесь', 'Бар', '% оператора', '% дайвера', 'MOD, м', 'Имя дайвера', '№ сертификата', 'Подпись дайвера', 'Заправил'],
  },
};

const NX_COLS = [
  ['#', 'c', '3%'],
  ['Tank no.', 'c', '7%'],
  ['Mix', 'c', '6.5%'],
  ['Bar', 'c', '5%'],
  ["Blender's %", 'c', '7%'],
  ["Diver's %", 'c', '7%'],
  ['MOD m', 'c', '5.5%'],
  ['Diver name', '', '20%'],
  ['Cert no.', 'c', '9%'],
  ['Diver signature', '', '17%'],
  ['Filled by', '', '13%'],
];

function nitroxLogHtml({ centre = {}, lang = 'en' }) {
  const L = NX_LANGS[lang] || NX_LANGS.en;
  const rows = Array.from({ length: 20 }, (_, i) => `<tr>
      <td class="c">${i + 1}</td>
      <td></td><td></td><td></td><td></td><td></td><td></td>
      <td></td><td></td><td></td><td></td>
    </tr>`).join('');
  return `<div class="bl bl-sheet nx-sheet">
    ${paperHead(centre, L.title, L.sub, [
      [[L.date], [L.boat], [L.trip], [L.guide]],
      [[L.analyser], [L.blender], [L.onBoard], [L.oxygen]],
    ])}
    <div class="form-note nx-rule">${esc(L.rule)}</div>
    <table class="grid bl-grid nx-grid">
      <thead><tr>${NX_COLS.map(([label, cls, w], i) => `<th class="${cls}" style="width:${w}">${esc(L.cols[i] || label)}</th>`).join('')}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="form-note">${esc(L.note)}</div>
    <div class="form-foot">${esc((centre && centre.name) || '')} &nbsp;|&nbsp; Form SW-NX-01 &nbsp;|&nbsp; Rev. 01 &nbsp;|&nbsp; Octode</div>
  </div>`;
}

// One door for every blank paper: the code says which sheet and which way up,
// and the desk only ever says how many.
const BLANK_PAPERS = {
  'SW-MD-01': { landscape: false, page: 'page-md', html: (o) => medicalFormHtml(o) },
  'SW-RL-01': { landscape: false, page: 'page-md page-rl', html: (o) => releaseHtml(o) },
  'SW-DR-01': { landscape: false, page: 'page-md page-dr', html: (o) => checkInHtml(o) },
  'SW-NX-01': { landscape: true, page: 'page-bl page-nx', html: (o) => nitroxLogHtml(o) },
};

export function printBlankPaper(code, { centre = {}, copies = 1, lang = 'en' } = {}) {
  const paper = BLANK_PAPERS[code];
  if (!paper) throw new Error('Unknown paper: ' + code);
  const n = Math.max(1, Math.min(40, Math.round(Number(copies) || 1)));
  const html = Array.from({ length: n }, () => paper.html({ centre, lang })).join('');
  printDoc(html, { page: paper.page, landscape: paper.landscape, paper: paper.landscape ? 'landscape' : 'portrait' });
}

// --- the dive ticket, SW-DT-01 -----------------------------------------
//
// The guest's own ticket for a diving trip: one A4 portrait sheet carrying two
// copies of the same ticket, the guest's above the cut and the office's below.
// Everything on it is what the seller wrote on the booking — the level, the
// gas, the kit and the box number are the desk's record of what the diver
// actually took to the water, so the paper and the app cannot disagree.
// Money on a paper that is English only. money() in ui.js prints the Egyptian
// pound as «ج.م», which is right on an Arabic screen and wrong on the ticket the
// guest keeps: the ticket is English, so its currency is the Latin code.
const LATIN_CUR = { EUR: '\u20ac', USD: '$', GBP: '\u00a3', EGP: 'EGP' };
function moneyEn(amount, currency = 'EUR') {
  const n = Number(amount || 0);
  const s = n % 1 === 0 ? String(n) : n.toFixed(2);
  return `${LATIN_CUR[currency] || currency} ${s}`;
}

const GAS_LABEL = {
  air: 'Air',
  nx32: 'Nitrox 32 \u00b7 analysed and signed at the fill station',
  nx36: 'Nitrox 36 \u00b7 analysed and signed at the fill station',
};
const KIT_LABEL = {
  bcd: 'BCD',
  reg: 'regulator',
  wetsuit: '5 mm suit',
  computer: 'computer',
  mask: 'mask and fins',
  torch: 'torch',
};

// The booking ticket is the guest's paper and it is not signed: it prints in the
// language the desk picked, English by default, and German or Russian for the
// two nationalities that fill the boats. Field labels only — the legal weight is
// in the medical and the release, not here.
const TICKET_LANGS = {
  en: {
    kind: 'DIVING', guestCopy: 'GUEST COPY', officeCopy: 'OFFICE COPY', cut: 'CUT',
    guest: 'Guest', trip: 'Trip', date: 'Date', boat: 'Boat', time: 'Time',
    hotelRoom: 'Hotel / Room', pax: 'Pax', adult: 'adult', child: 'child', infant: 'infant',
    seller: 'Seller', level: 'Level', certifiedBy: 'Certified by', divesSoFar: 'Dives so far',
    lastDive: 'Last dive', gas: 'Gas', boxNo: 'Box no.', price: 'Price', paid: 'Paid', balance: 'Balance',
    note: 'Show this ticket at the desk and on the boat. Each dive and depth goes on the diving list. Not a medical or a release.',
    air: 'Air', nx32: 'Nitrox 32', nx36: 'Nitrox 36',
  },
  de: {
    kind: 'TAUCHEN', guestCopy: 'GASTKOPIE', officeCopy: 'BÜROKOPIE', cut: 'SCHNITT',
    guest: 'Gast', trip: 'Fahrt', date: 'Datum', boat: 'Boot', time: 'Uhrzeit',
    hotelRoom: 'Hotel / Zimmer', pax: 'Personen', adult: 'Erwachsener', child: 'Kind', infant: 'Kleinkind',
    seller: 'Verkäufer', level: 'Stufe', certifiedBy: 'Zertifiziert von', divesSoFar: 'Bisherige Tauchgänge',
    lastDive: 'Letzter Tauchgang', gas: 'Gas', boxNo: 'Box-Nr.', price: 'Preis', paid: 'Bezahlt', balance: 'Restbetrag',
    note: 'Zeigen Sie diesen Beleg an der Rezeption und auf dem Boot. Jeder Tauchgang und jede Tiefe werden in die Tauchliste eingetragen. Dies ist weder ein medizinisches Formular noch ein Haftungsverzicht.',
    air: 'Luft', nx32: 'Nitrox 32', nx36: 'Nitrox 36',
  },
  ru: {
    kind: 'ДАЙВИНГ', guestCopy: 'ЭКЗЕМПЛЯР ГОСТЯ', officeCopy: 'ЭКЗЕМПЛЯР ОФИСА', cut: 'РАЗРЕЗ',
    guest: 'Гость', trip: 'Выезд', date: 'Дата', boat: 'Катер', time: 'Время',
    hotelRoom: 'Отель / номер', pax: 'Человек', adult: 'взрослый', child: 'ребёнок', infant: 'младенец',
    seller: 'Продавец', level: 'Уровень', certifiedBy: 'Сертификат выдан', divesSoFar: 'Всего погружений',
    lastDive: 'Последнее погружение', gas: 'Газ', boxNo: 'Номер бокса', price: 'Цена', paid: 'Оплачено', balance: 'Остаток',
    note: 'Покажите этот бланк на ресепшене и на катере. Каждое погружение и его глубина записываются в список погружений. Это не медицинская справка и не отказ от ответственности.',
    air: 'Воздух', nx32: 'Найтрокс 32', nx36: 'Найтрокс 36',
  },
};

// The language the desk prints a signed form in, from the guest's passport:
// a German passport gets German, a Russian one Russian, everything else English.
export function langForCountry(code) {
  const c = String(code || '').trim().toUpperCase();
  if (c === 'DE' || c === 'DEU' || c === 'GERMANY' || c === 'DEUTSCHLAND') return 'de';
  if (c === 'RU' || c === 'RUS' || c === 'RUSSIA' || c === 'РОССИЯ') return 'ru';
  return 'en';
}

function gasLabel(b, lang = 'en') {
  const L = TICKET_LANGS[lang] || TICKET_LANGS.en;
  const k = b && b.gas;
  if (k === 'nx32') return L.nx32;
  if (k === 'nx36') return L.nx36;
  return L.air;
}

function kitLabel(b) {
  const list = Array.isArray(b && b.kit) ? b.kit : [];
  const words = list.map((k) => KIT_LABEL[k]).filter(Boolean);
  return words.length ? words.join(' \u00b7 ') : 'none';
}

export function ticketCopy({ centre = {}, b = {}, copy = 'guest', currency = 'EUR', lang = 'en' }) {
  const L = TICKET_LANGS[lang] || TICKET_LANGS.en;
  const paid = Number(b.amountPaid || 0);
  const price = Number(b.price || 0);
  const balance = Math.max(0, Math.round((price - paid) * 100) / 100);
  const cell = (label, value, cls = '') =>
    `<div class="dt-cell ${cls}"><span>${esc(label)}</span><b dir="auto">${esc(value || '\u2014')}</b></div>`;
  return `<div class="dt-copy">
    <div class="dt-head">
      ${centreMark(centre, 120, 40)}
      <div class="dt-id">
        <div class="dt-centre">${
          centre.name ? esc(String(centre.name)) : '<span class="doc-name-empty"><i>CENTRE NAME</i></span>'
        }</div>
        <div class="dt-contact">${esc([centre.phone, centre.website || centre.location, centre.email].filter(Boolean).join(' \u00b7 '))}</div>
      </div>
      <div class="dt-kind"><b>${esc(L.kind)}</b><span>${esc(copy === 'office' ? L.officeCopy : L.guestCopy)}</span></div>
    </div>
    <div class="dt-lead">${cell(L.guest, stripEmoji(`${b.firstName || ''} ${b.lastName || ''}`))}</div>
    <div class="dt-fields">
      ${cell(L.trip, b.tripName)}
      ${cell(L.boat, b.boatName)}
      ${cell(L.date, paperDate(b.tripDate))}
      ${cell(L.time, b.tripTime ? `${b.tripTime}` : '')}
      ${cell(L.hotelRoom, [b.hotel, b.room].filter(Boolean).join(' \u00b7 '))}
      ${cell(L.pax, `${Number(b.pax || 1) || 1} ${b.paxType === 'child' ? L.child : L.adult}${Number(b.infants || 0) ? ` + ${b.infants} ${L.infant}` : ''}`)}
      ${cell(L.seller, b.sellerName)}
    </div>
    <div class="dt-dive">
      ${cell(L.level, b.certLevel)}
      ${cell(L.certifiedBy, b.certOrg)}
      ${cell(L.divesSoFar, b.loggedDives == null ? '' : String(b.loggedDives))}
      ${cell(L.lastDive, b.lastDiveDate ? paperDate(b.lastDiveDate) : '')}
      ${cell(L.gas, gasLabel(b, lang), 'dt-wide')}
      ${cell(L.boxNo, b.boxNo)}
    </div>
    <div class="dt-money">
      <div class="dt-qr">${b.serial ? qrSvg(ticketPayload(b), { size: 96 }) : ''}</div>
      <div class="dt-figs">
        <div class="dt-line"><span>${esc(L.price)}</span><b>${esc(moneyEn(price, b.currency || currency))}</b></div>
        <div class="dt-line"><span>${esc(L.paid)}</span><b>${esc(moneyEn(paid, b.currency || currency))}</b></div>
        <div class="dt-line dt-balance"><span>${esc(L.balance)}</span><b>${esc(moneyEn(balance, b.currency || currency))}</b></div>
        <div class="dt-serial" dir="ltr">${esc(b.serial || '')}</div>
      </div>
    </div>
    <div class="dt-note">${esc(L.note)}</div>
    <div class="dt-foot">Form SW-DT-01 &nbsp;|&nbsp; Rev. 01 &nbsp;|&nbsp; Octode</div>
  </div>`;
}

export function printDiveTicket({ centre = {}, b = {}, currency = 'EUR', lang = 'en' }) {
  const html = `<div class="dt-sheet">
    ${ticketCopy({ centre, b, copy: 'guest', currency, lang })}
    <div class="dt-cut"><i></i><span>${(TICKET_LANGS[lang] || TICKET_LANGS.en).cut}</span><i></i></div>
    ${ticketCopy({ centre, b, copy: 'office', currency, lang })}
  </div>`;
  printDoc(html, { page: 'page-dt', landscape: false, paper: 'portrait' });
}

// --- manager sales report ---------------------------------------------

// A name stored as one unbroken run of letters — a boat typed as
// "MakadiExplorerRoyalMarineDivingCenterBoat" — cannot wrap and gets clipped by
// the column edge. Break points are added for the paper only: the record keeps
// exactly what was typed, and the sheet reads in two lines instead of losing
// half the name.
function softBreak(text, every = 12) {
  const s = String(text || '');
  return s
    .split(/(\s+)/)
    .map((word) => {
      if (word.length <= 18 || !/^[A-Za-z0-9._-]+$/.test(word)) return word;
      // Break where the words were fused: before every capital that follows a
      // lower-case letter, so "…DivingCenterBoat" reads as "…Diving|Center|Boat"
      // rather than being cut mid-syllable. A run with no capitals falls back to
      // an even split.
      const marks = [];
      for (let i = 1; i < word.length; i++) {
        if (/[A-Z]/.test(word[i]) && /[a-z]/.test(word[i - 1])) marks.push(i);
      }
      if (marks.length >= 1) {
        let out = '';
        let last = 0;
        for (const m of marks) {
          out += word.slice(last, m) + '\u200b';
          last = m;
        }
        return out + word.slice(last);
      }
      const out = [];
      for (let i = 0; i < word.length; i += every) out.push(word.slice(i, i + every));
      return out.join('\u200b');
    })
    .join('');
}

export function printSalesReport({ centre, sellerName, from, to, rows, currency }) {
  // One paper, two languages, chosen by the language the app is in: the sales
  // report is the manager's own sheet, so it is Arabic for an Arabic manager
  // and English all the way through for an English one. Never half and half.
  const ar = PAPERS_FOLLOW_APP_LANGUAGE && getLang() === 'ar';
  const W = (a, e) => (ar ? a : e);
  // One line per ticket, the way the manager reads a seller's day: the serial he
  // can find the ticket by, who the guest was, what the trip and boat were, and
  // the three money figures side by side. A cancelled ticket keeps its line and
  // says so, so the paper and the screen agree about what was sold.
  const live = rows.filter((r) => !r.cancelled);
  const curOf = (r) => r.currency || currency;
  const sums = new Map();
  const addTo = (cur, k, v) => {
    const row = sums.get(cur) || { rev: 0, paid: 0, due: 0, over: 0, wo: 0 };
    row[k] = Math.round((row[k] + Number(v || 0)) * 100) / 100;
    sums.set(cur, row);
  };
  for (const r of live) {
    const cur = curOf(r);
    const price = Number(r.price || 0);
    const paid = Number(r.amountPaid || 0);
    addTo(cur, 'rev', price);
    addTo(cur, 'paid', paid);
    // A balance the manager wrote off is not owed any more. It is named on its
    // own line, the way the screen names it, instead of inflating الباقي on a
    // paper the trainer signs.
    const due = Math.max(0, Math.round((price - paid) * 100) / 100);
    if (r.writtenOff) addTo(cur, 'wo', due);
    else addTo(cur, 'due', due);
    addTo(cur, 'over', Math.max(0, Math.round((paid - price) * 100) / 100));
  }
  const moneyList = (k) => {
    // A zero surplus in a currency that never had one is not a figure: it prints
    // as «زيادة $ 0» on a euro-only report.
    const list = [...sums.entries()].filter(([, v]) => (k !== 'over' && k !== 'due') || Number(v[k] || 0) !== 0);
    if (!list.length) return k === 'over' ? '' : money(0, currency);
    return list.map(([cur, v]) => money(v[k], cur)).join(' · ');
  };
  const nameOf = (r) => partyOf(r).map(fullName).filter(Boolean).join(' · ') || '—';
  const body = rows
    .map(
      // A cancelled ticket keeps every figure it was sold with and carries one
      // clear mark next to its serial. Hiding the money made the line unreadable
      // — he wants the detail, and the total is the only thing that leaves a
      // cancelled ticket out.
      (r) => `<tr class="${r.cancelled ? 'cancelled-row' : ''}">
        <td dir="ltr" class="num nowrap">${esc(padSerial(r.serial) || '—')}${r.cancelled ? ` <span class="cxl-tag">${W('ملغي', 'Cancelled')}</span>` : ''}</td>
        <td dir="auto" class="nowrap">${fmtDate(r.tripDate)}</td>
        <td dir="auto">${esc(r.tripName || '—')}</td>
        <td dir="auto" class="boat-cell">${esc(softBreak(boatPair(r.boatName) || '—'))}</td>
        <td dir="auto" class="num">${esc(r.pax || 1)}</td>
        <td dir="auto" class="cell-main">${esc(nameOf(r))}</td>
        <td dir="auto" class="num nowrap">${money(r.price, curOf(r))}</td>
        <td dir="auto" class="num nowrap">${money(r.amountPaid, curOf(r))}</td>
        <td dir="auto" class="num nowrap">${
          r.cancelled ? '—' : r.writtenOff ? `<span class="cxl-tag">${W('مشطوب', 'Written off')}</span>` : money(Math.max(0, Math.round((Number(r.price || 0) - Number(r.amountPaid || 0)) * 100) / 100), curOf(r))
        }</td>
        <td dir="auto">${esc([r.hotel, r.room].filter(Boolean).join(' / ') || '—')}</td>
        <td dir="auto">${esc(r.sellerName || '—')}</td>
      </tr>`,
    )
    .join('');
  // The three figures the manager reads first, printed on the sheet instead of
  // only on the screen. Sales basis: a cancelled ticket is out of all three.
  const figList = (k) => [...sums.entries()].map(([cur, v]) => ({ cur, total: v[k] }));
  const refunds = new Map();
  for (const r of rows) {
    const c = r.cancelled || {};
    if (!c || c.money !== 'refunded') continue;
    const cur = c.moneyCurrency || curOf(r);
    refunds.set(cur, Math.round(((refunds.get(cur) || 0) + Number(c.moneyAmount || 0)) * 100) / 100);
  }
  const backList = [...refunds.entries()].map(([cur, total]) => ({ cur, total })).sort((a, b) => String(a.cur).localeCompare(String(b.cur)));
  const woList = [...sums.entries()].filter(([, v]) => Number(v.wo || 0) !== 0).map(([cur, v]) => ({ cur, total: v.wo }));
  const figs = (list) => {
    // A currency with nothing in it is not a figure: «$ 0» next to a real euro
    // balance reads as a dollar debt.
    const use = list.filter((r) => Number(r.total || 0) !== 0);
    const show = use.length ? use : list.length ? [list[0]] : [{ cur: currency, total: 0 }];
    return show.map((r) => `<b dir="ltr">${esc(money(r.total, r.cur))}</b>`).join(' · ');
  };
  const head = `
    <div class="dc-band sr-band">
      <div class="dc-box dc-box-money"><b>${figs(figList('rev'))}</b><span>${W('إيراد الرحلات', 'Trip revenue')}</span></div>
      <div class="dc-box dc-box-money"><b>${figs(figList('paid'))}</b><span>${W('المحصل', 'Collected')}</span></div>
      <div class="dc-box dc-box-money"><b>${figs(figList('due'))}</b><span>${W('الباقي', 'Balance due')}</span></div>
    </div>
    ${backList.length ? `<div class="sr-note">${W('رجع (نقدي)', 'Refunded (cash)')}: <b dir="ltr">${figs(backList)}</b> — ${W('مش جزء من إيراد الرحلات', 'not part of the trip revenue')}.</div>` : ''}
    ${woList.length ? `<div class="sr-note">${W('مشطوب', 'Written off')}: <b dir="ltr">${figs(woList)}</b> — ${W('مش جزء من الباقي', 'not part of the balance')}.</div>` : ''}`;
  const table = `
    <table class="doc-table rf-grid report-lines">
      <colgroup>
        <col style="width:13%"><col style="width:7%"><col style="width:10%"><col style="width:11%"><col style="width:4%">
        <col style="width:16%"><col style="width:7%"><col style="width:7%"><col style="width:7%"><col style="width:12%"><col style="width:6%">
      </colgroup>
      <thead><tr>
        <th class="num">${W('السيريال', 'Serial')}</th><th>${W('التاريخ', 'Date')}</th><th>${W('الرحلة', 'Trip')}</th><th>${W('المركب', 'Boat')}</th><th class="num">${W('أفراد', 'Guests')}</th>
        <th>${W('اسم الضيف', 'Guest')}</th><th class="num">${W('السعر', 'Price')}</th><th class="num">${W('المدفوع', 'Paid')}</th><th class="num">${W('الباقي', 'Due')}</th>
        <th>${W('الفندق / الغرفة', 'Hotel / room')}</th><th>${W('البائع', 'Seller')}</th>
      </tr></thead>
      <tbody>${body || `<tr><td dir="auto" colspan="11" class="empty">${W('لا توجد حجوزات في هذه الفترة', 'No bookings in this period')}</td></tr>`}</tbody>
      <tfoot>
        <tr><td dir="auto" colspan="6">${W('الإجمالي', 'Total')} (${live.length} ${W('تذكرة', live.length === 1 ? 'ticket' : 'tickets')})</td><td dir="auto" class="num">${esc(moneyList('rev'))}</td><td dir="auto" class="num">${esc(moneyList('paid'))}</td><td dir="auto" class="num">${esc(moneyList('due'))}</td><td dir="auto" class="num" colspan="2">${esc(moneyList('over') ? W('زيادة ', 'Over ') + moneyList('over') : '')}</td></tr>
      </tfoot>
    </table>
    `;
  printDoc(
    sheetFrame({
      centre,
      title: W('تقرير مبيعات بائع', 'Seller sales report'),
      // «كل البائعين» arrives from the screen as the Arabic words for "all
      // sellers"; an English paper says All, and a real name is never touched.
      sub: ar
        ? `${sellerName || 'الكل'} — من ${fmtDate(from)} إلى ${fmtDate(to)}`
        : `${sellerName && sellerName !== 'كل البائعين' ? sellerName : 'All'} — from ${fmtDate(from)} to ${fmtDate(to)}`,
      dateLabel: ar ? arabicDay(to) : englishDay(to),
      printTime: clockNow(),
      form: 'SW-SR-01',
      frameLang: ar ? 'ar' : 'en',
      // This sheet paginates by the browser and cannot count its own pages, so
      // it prints no page number instead of a false «1 من 1».
      pages: 0,
      extraClass: 'sr',
      body: head + table,
    }),
    { landscape: true, paper: 'landscape', dir: ar ? 'rtl' : 'ltr' },
  );
}

// A plain text sheet on A4 portrait — the CDWS notice printed as it reads on
// the screen, so the morning pack has paper for it too.
function textPageHtml({ centre, date, title, subtitle, text }) {
  return `${header(centre, title, subtitle || fmtDate(date))}
    <pre class="cdws-text">${esc(text || '')}</pre>
    <footer class="doc-foot"><div>${esc(centre.name || '')}${contactLine(centre) ? ' &nbsp;·&nbsp; ' + contactLine(centre) : ''}</div><div>${esc(fmtDate(date))} &nbsp;·&nbsp; Octode</div></footer>`;
}

export function printTextPage(opts) {
  printDoc(textPageHtml(opts), { dir: 'rtl' });
}

// --- إشعار الرحلة اليومي (CDWS) ----------------------------------------
//
// The paper the coast guard asks for. Arabic first, like every other sheet: the
// English that used to fill it was the app's own field names, and the block that
// listed what the app does not know was a debug readout printed onto a paper
// that goes to an inspector. A field the app does not hold is an empty ruled
// cell he writes in with a pen, never the word "—" and never an instruction.
// Is this trip a snorkel trip? The trip's own name says so, and a guest can
// also be marked snorkel on his own line. One rule, used by the notice and by
// the badge on the home screen, so the two can never disagree.
export function tripIsSnorkel(tripName) {
  return /سنوركل|snorkel/i.test(String(tripName || ''));
}

function cdwsNoticeHtml({ centre = {}, date, boatName, tripName, setup = {}, rows = [] }) {
  // Dive or snorkel comes from the trip and from the guest's own line. The old
  // sheet defaulted everything to Dive, so a snorkel boat went out with
  // «Divers: 5» on its notice.
  const tripSnorkel = tripIsSnorkel(tripName);
  const isSnorkel = (r) => !!r.snorkelOnly || tripSnorkel;
  // The head count is the bookings', not the written lines': a booking sold for
  // three with one name on it is three people on the coast guard's notice, the
  // same three the day sheet counts. Counting the lines here is what made the
  // notice say 28 while the day sheet said 24 for the same boat.
  const perBooking = new Map();
  for (const r of rows) {
    const key = r.id || r.serial || `${r.firstName || ''}|${r.lastName || ''}|${r.room || ''}`;
    if (!perBooking.has(key)) perBooking.set(key, { heads: headsOf(r), snorkel: isSnorkel(r) });
  }
  let divers = 0;
  let snork = 0;
  for (const v of perBooking.values()) {
    if (v.snorkel) snork += v.heads;
    else divers += v.heads;
  }
  const heads = divers + snork;
  // A guest the seller sold but never named is still on the boat: the notice
  // says how many of those there are instead of quietly leaving them off.
  const unnamed = Math.max(0, heads - rows.length);
  const sites = [setup.site1, setup.site2, setup.site3].filter(Boolean).join(' / ');
  const guides = [setup.guide1, setup.guide2, setup.guide3].filter(Boolean).join(' / ');
  const time = rows.map((r) => r.tripTime).filter(Boolean)[0] || (rows[0] && rows[0].slot) || '';
  const blank = '<span class="sf-blank"></span>';
  const cell = (v) => (String(v == null ? '' : v).trim() ? esc(String(v).trim()) : blank);
  const rowHtml = (r, i) => {
    const name = stripEmoji(`${r.firstName || ''} ${r.lastName || ''}`);
    const sn = isSnorkel(r);
    return `<tr>
        <td class="c">${arD(i + 1)}</td>
        <td class="sf-name">${cell(name)}</td>
        <td class="c">${cell(r.nationality)}</td>
        <td class="c ltr">${ppCell(r)}</td>
        <td class="sf-hotel">${cell(r.hotel)}</td>
        <td class="c">${cell(r.room)}</td>
        <td class="c">${sn ? 'Snorkel' : 'Dive'}</td>
        <td class="c">${sn ? blank : cell(r.certLevel)}</td>
        <td class="c">${sn ? blank : cell(r.certOrg)}</td>
        <td class="c">${sn ? blank : cell(r.loggedDives)}</td>
        <td class="c">${sn ? blank : cell(r.lastDiveDate ? fmtDate(r.lastDiveDate) : '')}</td>
      </tr>`;
  };
  const info = `<table class="sf-info"><tr>
      <td><span>Boat</span><b>${esc(boatPair(boatName) || boatName || '')}</b></td>
      <td><span>Trip</span><b>${esc(tripName || '')}</b></td>
      <td><span>Time</span><b dir="ltr">${esc(time || '')}</b></td>
    </tr><tr>
      <td colspan="2"><span>Sites</span><b>${esc(sites)}</b></td>
      <td><span>Guides</span><b>${esc(guides)}</b></td>
    </tr></table>
    <div class="sf-counts">
      <div class="sf-count"><b>${arD(divers)}</b><span>Divers</span></div>
      <div class="sf-count"><b>${arD(snork)}</b><span>Snorkel</span></div>
      <div class="sf-count"><b>${arD(heads)}</b><span>Total</span></div>
    </div>
    ${unnamed ? `<div class="sf-unnamed">${arD(unnamed)} of them are on the ticket with no name on this list — the head count comes from the ticket</div>` : ''}`;
  // A boat of thirty spills onto a second page. That page used to print
  // «Page 1 of 1» and carry no boat, trip or date at all, so a sheet found on a
  // desk could not be placed. The notice paginates itself: every page says
  // which page it is, repeats the boat, the trip and the date, and carries the
  // same head count.
  const PER_PAGE = 22;
  const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE));
  const head = `<colgroup><col style="width:4%"><col style="width:16%"><col style="width:8%"><col style="width:11%"><col style="width:13%"><col style="width:6%"><col style="width:8%"><col style="width:10%"><col style="width:9%"><col style="width:8%"><col style="width:7%"></colgroup>
        <thead><tr>
          <th class="c">#</th><th>Name</th><th class="c">Nationality</th><th class="c">Passport</th><th>Hotel</th><th class="c">Room</th>
          <th class="c">Dive / Snorkel</th><th class="c">Cert. level</th><th class="c">Cert. org.</th><th class="c">Dives</th><th class="c">Last dive</th>
        </tr></thead>`;
  const out = [];
  for (let p = 0; p < pages; p++) {
    const list = rows.slice(p * PER_PAGE, (p + 1) * PER_PAGE);
    out.push(`<div class="cdws-sheet">${sheetFrame({
      centre,
      title: 'Daily Trip Notice',
      sub: p ? 'CDWS — Coast Guard · continued' : 'CDWS — Coast Guard',
      dateLabel: fmtDate(date),
      printTime: clockNow(),
      form: 'CDWS',
      pages,
      pageNo: p + 1,
      body: `${info}
      <table class="sf-table cdws-table">${head}
        <tbody>${list.map((r, i) => rowHtml(r, p * PER_PAGE + i)).join('')}</tbody>
      </table>`,
    })}</div>`);
  }
  return out.join('');
}

export function printCdwsNotice(opts) {
  printDoc(cdwsNoticeHtml(opts), { page: 'page-cdws', dir: 'ltr' });
}

// --- the whole morning, as one print job ------------------------------
//
// The day sheet, a boat list for every boat that goes out, and the CDWS notice
// for every one of those boats: one document, one tap, one print dialog. Four
// dialogs 1.6 seconds apart let one sheet land on top of another, and the
// notices were the paper that went missing.
//
// Two different papers — the day sheet and the notice are A4 portrait, the boat
// list is A4 landscape — carried in the same document by CSS named pages: every
// section names the page rule it belongs to and the print service switches
// paper between them. Proved on the rendered PDF, not assumed.
// The reception sheet: who is on the boat today, for the desk that hands out
// towels and checks a name against a passport. This is the centre's own paper,
// the one it has printed since the first week: Arabic, right to left,
// «ورقة الرسابشن» over «الأسماء والمراكب والأوض — من غير فلوس», the centre's name
// under it, then one block per boat and trip with «المركب / الرحلة» and the
// columns # / الاسم / الأوضة / الفندق / أفراد/رضّع / الباسبور / وصل؟. No money on
// it at all: the desk that checks a name is not the desk that counts the cash.
//
// Two changes were asked for on top of that paper and nothing else. The divers
// and the snorkelers of a boat print in their own table, each with its own
// count, because the desk hands kit to the divers and nothing to the
// snorkelers. And the divers' table carries the kit — read from the ticket the
// seller filled, in Arabic, blank for a guest he ticked nothing for. The
// snorkelers' table has no equipment column at all: an empty column is a column
// of dashes to read past.
const KIT_WORDS = {
  bcd: 'BCD',
  reg: 'Regulator',
  wetsuit: 'Wetsuit 5 mm',
  computer: 'Computer',
  mask: 'Mask and fins',
  torch: 'Torch',
};

// The kit the seller ticked on the ticket, written out. The Day Sheet is an
// English paper, so its column is English; a booking with nothing ticked prints
// an empty cell, never «none».
function kitWordsEn(b) {
  const list = Array.isArray(b && b.kit) ? b.kit : [];
  return list.map((k) => KIT_WORDS[k]).filter(Boolean).join(', ');
}

const KIT_AR = {
  bcd: 'بي سي دي',
  reg: 'منظم',
  wetsuit: 'بدلة 5 مم',
  computer: 'كمبيوتر',
  mask: 'ماسك وزعانف',
  torch: 'كشاف',
};

// The words are the ticket's own ticks, in the order the seller ticked them.
// Nothing is typed at print time and nothing is carried from the guest before:
// a booking with no kit prints an empty cell.
function kitWordsAr(b) {
  const list = Array.isArray(b && b.kit) ? b.kit : [];
  return list.map((k) => KIT_AR[k]).filter(Boolean).join('، ');
}

// 1 «حجز», 2 «حجزان», 3-10 «4 حجوزات», 11+ «21 حجزاً»: the paper never writes
// «1 حجوزات».
// The same day the Arabic label says, in the words an English sheet uses:
// «Friday 25 December 2026».
const EN_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function paperDay(iso) {
  return PAPERS_FOLLOW_APP_LANGUAGE && getLang() === 'ar' ? arabicDay(iso) : englishDay(iso);
}
function englishDay(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${EN_DAYS[dt.getUTCDay()]} ${d} ${EN_MONTHS[m - 1]} ${y}`;
}

function arCount(n, [one, two, few, many]) {
  const v = Math.abs(Number(n) || 0);
  if (v <= 1) return one;
  if (v === 2) return two;
  if (v <= 10) return `${arD(v)} ${few}`;
  return `${arD(v)} ${many}`;
}

export function receptionSheetHtml({ centre = {}, date, groups = [] }) {
  // Arabic-Indic digits belong to an Arabic paper; an English one counts the way
  // the app's English does.
  const num = (n) => (PAPERS_FOLLOW_APP_LANGUAGE ? arD(n) : String(n));
  const PER_PAGE = 20;
  const live = (groups || []).filter((g) => (g.rows || []).length);
  const bookings = live.reduce((n, g) => n + (g.rows || []).length, 0);

  const rowHtml = (b, i, withKit) => `<tr>
        <td class="c">${num(i + 1)}</td>
        <td>${esc(stripEmoji(`${b.firstName || ''} ${b.lastName || ''}`) || '—')}</td>
        <td class="c">${esc(b.room || '')}</td>
        <td>${esc(b.hotel || '')}</td>
        <td class="c">${esc(Math.max(1, headsOf(b) - infantsOf(b)))} / ${esc(infantsOf(b))}</td>
        <td class="c">${b.noPassport || !b.passportNumber ? '<span class="u18">NO PASSPORT</span>' : esc(b.passportNumber || '')}</td>
        ${withKit ? `<td class="eq">${esc(P(kitWordsAr(b), kitWordsEn(b)))}</td>` : ''}
        <td class="c"></td>
      </tr>`;

  const openTable = (withKit) => `<table class="ds-table"><thead><tr>
        <th class="c" style="width:8mm">#</th><th>${P('الاسم', 'Name')}</th><th class="c" style="width:16mm">${P('الأوضة', 'Room')}</th><th>${P('الفندق', 'Hotel')}</th>
        <th class="c" style="width:16mm">${P('أفراد/رضّع', 'Pax/Inf')}</th><th class="c" style="width:32mm">${P('الباسبور', 'Passport')}</th>
        ${withKit ? `<th class="c" style="width:26mm">${P('العدة', 'Equipment')}</th>` : ''}
        <th class="c" style="width:18mm">${P('وصل؟', 'Arrived?')}</th>
      </tr></thead><tbody>`;

  // The boat and the trip, once per block. The count sits on the table under it,
  // because the divers and the snorkelers are counted apart.
  const blockHead = (g) => `<div class="rs-head"><span class="ds-k">${P('المركب', 'Boat')}</span> <span class="rs-boat-name">${softBreak(boatField(g.boatName), 8)}</span> <span class="ds-k">${P('الرحلة', 'Trip')}</span> <b>${esc(g.tripName || '')}</b></div>`;
  const kindLine = (kind, total, part, parts) => `<div class="rs-kind"><span class="ds-k">${kind === 'divers' ? P('غواصين', 'Divers') : P('سنوركل', 'Snorkelers')}</span> <b>${num(total)}</b>${
    parts > 1 ? ` <span class="ds-k">${P('— صفوف', '— rows')} ${num(part * PER_PAGE + 1)}–${num(Math.min((part + 1) * PER_PAGE, total))} ${P('من', 'of')} ${num(total)}</span>` : ''
  }</div>`;

  // One table per kind of guest. A boat carrying both gets two, each with its
  // own heading and its own count; a boat with only one kind gets one.
  const tables = [];
  for (const g of live) {
    const rows = (g.rows || []).slice();
    const divers = rows.filter((b) => !isSnorkelBooking(b));
    const snorkels = rows.filter((b) => isSnorkelBooking(b));
    if (divers.length) tables.push({ g, kind: 'divers', rows: divers });
    if (snorkels.length) tables.push({ g, kind: 'snorkelers', rows: snorkels });
  }

  // Pages are cut on rows, and a table that does not fit carries its boat and
  // its heading onto the next page: a page of names with no boat on it is a page
  // the desk cannot hand to anyone.
  const pages = [];
  let current = { blocks: [], used: 0 };
  const ROOM = 200; // mm of table a page holds under the frame and the footer
  for (const t of tables) {
    const parts = Math.max(1, Math.ceil(t.rows.length / PER_PAGE));
    for (let part = 0; part < parts; part++) {
      const slice = t.rows.slice(part * PER_PAGE, part * PER_PAGE + PER_PAGE);
      const h = 14 + slice.length * 4.4;
      if (current.used + h > ROOM && current.blocks.length) {
        pages.push(current);
        current = { blocks: [], used: 0 };
      }
      current.blocks.push({ t, part, parts, slice });
      current.used += h;
    }
  }
  if (current.blocks.length) pages.push(current);

  const body = pages
    .map(
      (pg, pageIdx) => `<div class="ds-page">${sheetFrame({
        centre,
        title: P('ورقة الرسابشن', 'Reception sheet'),
        sub: P('الأسماء والمراكب والأوض — من غير فلوس', 'Names, boats and rooms — no money'),
        dateLabel: paperDay(date),
        printTime: clockNow(),
        form: 'SW-RS-01',
        pages: pages.length,
        pageNo: pageIdx + 1,
        frameLang: PAPERS_FOLLOW_APP_LANGUAGE ? 'ar' : 'en',
        body: `<div class="rs-meta"><b>${P('التاريخ', 'Date')}</b> ${esc(fmtDate(date))} &nbsp;·&nbsp; ${esc(P(arCount(bookings, ['حجز', 'حجزان', 'حجوزات', 'حجزاً']), enPlural(bookings, 'booking', 'bookings')))}</div>
        ${pg.blocks
          .map(
            (bl) => `<section class="rs-boat">${blockHead(bl.t.g)}${kindLine(bl.t.kind, bl.t.rows.length, bl.part, bl.parts)}${openTable(bl.t.kind === 'divers')}${bl.slice
              .map((b, i) => rowHtml(b, i, bl.t.kind === 'divers'))
              .join('')}</tbody></table></section>`,
          )
          .join('')}`,
      })}</div>`,
    )
    .join('');

  return body || `<div class="ds-page">${sheetFrame({
    centre,
    title: P('ورقة الرسابشن', 'Reception sheet'),
    sub: P('الأسماء والمراكب والأوض — من غير فلوس', 'Names, boats and rooms — no money'),
    dateLabel: paperDay(date),
    printTime: clockNow(),
    form: 'SW-RS-01',
    pages: 1,
    frameLang: PAPERS_FOLLOW_APP_LANGUAGE ? 'ar' : 'en',
    body: `<div class="rs-meta"><b>${P('التاريخ', 'Date')}</b> ${esc(fmtDate(date))}</div><div class="empty">${P('مفيش حجوزات في اليوم ده', 'No bookings on this day')}</div>`,
  })}</div>`;
}

// The paper is Arabic: it is laid out right to left even when the app around it
// is being read in English.
export function printReceptionSheet(opts) {
  printDoc(receptionSheetHtml(opts), { page: 'page-rs', dir: P('rtl', 'ltr') });
}

export function printMorningPack({ centre = {}, date, groups = [], currency = 'EUR', boats = [], notices = [], onFinished = null }) {
  // Two documents, not one. A single document carrying both papers does not lay
  // out: Chrome gives every page its own sheet size but lays the whole document
  // out at the width of the first page rule, so a landscape boat list inside a
  // portrait document came out clipped on the left with its cells shifted — the
  // PDF pages were the right sizes, the content inside them was not. Measured on
  // the rendered PDF, not guessed.
  //
  // So the pack is two jobs, one per paper, and the second starts when the first
  // dialog has closed (afterprint), never on a bare timer: the day sheet and
  // every CDWS notice in one portrait document, then every boat list in one
  // landscape document. Two dialogs instead of four, and no sheet lands on
  // another.
  const portrait = [`<section class="a4 page-ds">${dailySheetHtml({ centre, date, groups, currency })}</section>`];
  for (const n of notices) {
    portrait.push(`<section class="a4 page-cdws" dir="rtl">${cdwsNoticeHtml({ centre, date, ...n })}</section>`);
  }
  const landscape = boats.map((b) => `<section class="a4 page-bl">${boatListHtml({ centre, date, ...b })}</section>`);
  // The last paper of the pack is the one that reports back: the screen says
  // what came out only when the browser is finished with both documents, so a
  // staffer cannot press the button again while the dialog is still open.
  const finished = typeof onFinished === 'function' ? onFinished : null;
  printDoc(portrait.join(''), {
    page: 'page-pack',
    paper: 'portrait',
    onDone: landscape.length
      ? () => printDoc(landscape.join(''), { page: 'page-pack', paper: 'landscape', landscape: true, onDone: finished })
      : finished,
  });
}

// --- the day-close sheet (A4 portrait) ---------------------------------
//
// What a seller hands over at the end of his day: the tickets themselves, line
// by line, not five numbers on an empty page. A summary band on top, then the
// detail, then what was cancelled and what went back, then the two signatures
// and the cash count. When the detail does not fit one page the table runs on
// and the column heads repeat, and every page says which page of how many it
// is. Nothing is shrunk to squeeze the last line in: the type is the paper's
// own and a long day is a second page.
const DC_METHOD = { cash: 'Cash', transfer: 'Transfer', card: 'Card' };
// The same agreement the screen uses: 1 «حجز واحد», 2 «حجزان», 3-10 «4 حجوزات»,
// 11+ «21 حجزاً». The paper never writes «1 حجوزات».
const DC_COUNT = {
  booking: ['booking', 'bookings'],
  trip: ['trip', 'trips'],
  guest: ['guest', 'guests'],
  cancel: ['cancelled', 'cancelled'],
};
function dcCount(n, kind) {
  const v = Math.abs(Number(n) || 0);
  const f = DC_COUNT[kind] || DC_COUNT.booking;
  return `${v} ${v === 1 ? f[0] : f[1]}`;
}
// A band box is always the same shape: the numeral big, its word under it, both
// of them, so «1» and «26» are the same card.
function dcBox(n, kind) {
  const v = Math.abs(Number(n) || 0);
  const f = DC_COUNT[kind] || DC_COUNT.booking;
  return `<div class="dc-box"><b>${v}</b><span>${esc(v === 1 ? f[0] : f[1])}</span></div>`;
}
const dcAr = (s) => String(s == null ? '' : s);
const dcMethod = (v) => DC_METHOD[v] || '';

// One figure per currency, each on its own line: euros and dollars are never
// added together, and a figure is never broken across a line.
function dcFigs(list, empty = '') {
  if (!list || !list.length) return `<div class="dc-fig dc-fig-zero">${esc(empty || moneyEn(0, 'EUR'))}</div>`;
  return list.map((r) => `<div class="dc-fig">${esc(moneyEn(r.total, r.cur))}</div>`).join('');
}

// The sheet itself. Every figure is handed in already worked out by the screen
// that shows the same day, so the paper and the screen cannot disagree.
// A passport number the reader could not stand behind, and that no person has
// confirmed against the passport, is not printed: the paper carries «— ?» and
// the footer explains it. A number that is on no passport is worse than a blank.
function ppCell(r) {
  if (!r) return '';
  if (r.noPassport) return '<b class="npb">NO PASSPORT</b>';
  const c = r.check || null;
  const doubtful = c && (c.docNumber === false || c.composite === false) && !r.ppCheckedAt;
  const num = String(r.passportNumber || '').trim();
  if (doubtful) return '<b class="npb">— ?</b>';
  // A number longer than a passport's — a national ID's fourteen digits, or a
  // passport with a prefix — wraps in this column and prints as two numbers. It
  // is printed plainly like any other number, only shrunk enough to stay whole:
  // a number broken across two lines is a number the boat master reads wrong.
  if (num.length > 9) return `<span class="pp-long">${esc(num)}</span>`;
  return esc(num);
}

export function printDayClose({ centre = {}, dateLabel = '', sellerName = '', printTime = '', live = [], cancelled = [], refunds = [], sums = {}, cash = [], currency = 'EUR' }) {
  // The day close is the centre's own paper: a seller and a manager sign it
  // against the cash, so it is Arabic for an Arabic manager and English all the
  // way through for an English one — the same rule as the sales report, and the
  // one switch governs both.
  const ar = PAPERS_FOLLOW_APP_LANGUAGE && getLang() === 'ar';
  const W = (a, e) => (ar ? a : e);
  const money1 = (v, cur) => (ar ? money(v, cur) : moneyEn(v, cur));
  const DC_COUNT_AR = {
    booking: ['حجز', 'حجزان', 'حجوزات', 'حجزاً'],
    trip: ['رحلة', 'رحلتان', 'رحلات', 'رحلة'],
    guest: ['ضيف', 'ضيفان', 'ضيوف', 'ضيفاً'],
    cancel: ['ملغي', 'ملغيان', 'ملغيين', 'ملغياً'],
  };
  const countWord = (n, kind) => {
    if (!ar) {
      const f = DC_COUNT[kind] || DC_COUNT.booking;
      return `${Math.abs(Number(n) || 0)} ${Number(n) === 1 ? f[0] : f[1]}`;
    }
    return `${Math.abs(Number(n) || 0)} ${arCount(n, DC_COUNT_AR[kind] || DC_COUNT_AR.booking)}`;
  };
  const dcBox = (n, kind) => {
    const v = Math.abs(Number(n) || 0);
    const word = ar ? arCount(n, DC_COUNT_AR[kind] || DC_COUNT_AR.booking) : (v === 1 ? (DC_COUNT[kind] || DC_COUNT.booking)[0] : (DC_COUNT[kind] || DC_COUNT.booking)[1]);
    return `<div class="dc-box"><b>${v}</b><span>${esc(word)}</span></div>`;
  };
  const DC_METHOD_AR = { cash: 'كاش', transfer: 'تحويل', card: 'فيزا' };
  const dcMethod = (v) => (ar ? DC_METHOD_AR[v] || '' : DC_METHOD[v] || '');
  const dcFigs = (list, empty = '') => {
    if (!list || !list.length) return `<div class="dc-fig dc-fig-zero">${esc(empty || money1(0, 'EUR'))}</div>`;
    return list.map((r) => `<div class="dc-fig">${esc(money1(r.total, r.cur))}</div>`).join('');
  };
  // «All sellers» is the caller's English for the whole shop; an Arabic sheet
  // says «كل البائعين», and a real seller's name is never touched.
  const whoName = sellerName === 'All sellers' ? W('كل البائعين', 'All sellers') : sellerName;

  const moneyCells = (list) => `<td class="dc-money">${dcFigs(list, money1(0, currency))}</td>`;
  const body = live
    .map(
      (r) => `<tr>
        <td class="dc-ser" dir="ltr" style="white-space:nowrap">${esc(padSerial(r.serial) || '—')}</td>
        <td class="dc-guest">${esc(paperName(r.guest) || '—')}</td>
        <td>${esc(r.trip || '—')}</td>
        <td class="dc-boat">${esc(softBreak(r.boat) || '—')}</td>
        <td>${esc(r.place || '—')}</td>
        <td class="dc-num" dir="ltr">${esc(r.pax || 1)}</td>
        <td class="dc-money" dir="ltr">${esc(money1(r.total, r.cur))}</td>
        <td class="dc-money" dir="ltr">${esc(money1(r.paid, r.cur))}</td>
        <td class="dc-money" dir="ltr">${r.wo ? `<span class="cxl-tag">${W('مشطوب', 'written off')}</span>` : esc(money1(r.due, r.cur))}</td>
        <td class="dc-method">${esc(dcMethod(r.method) || W('مش مسجل', 'not recorded'))}</td>
      </tr>`,
    )
    .join('');
  const cxlBody = cancelled.length
    ? cancelled
        .map(
          (r) => `<tr>
        <td class="dc-ser" dir="ltr" style="white-space:nowrap">${esc(padSerial(r.serial) || '—')}</td>
        <td class="dc-guest">${esc(paperName(r.guest) || '—')}</td>
        <td class="dc-money" dir="ltr">${esc(money1(r.amount, r.cur))}</td>
        <td>${esc(r.by || '—')}</td>
        <td>${esc(r.reason || '—')}</td>
      </tr>`,
        )
        .join('')
    : `<tr><td colspan="5" class="dc-empty">${W('مفيش إلغاءات في اليوم ده', 'No cancellations on this day')}</td></tr>`;
  const backBody = refunds.length
    ? refunds
        .map(
          (r) => `<tr>
        <td class="dc-ser" dir="ltr" style="white-space:nowrap">${esc(padSerial(r.serial) || '—')}</td>
        <td class="dc-guest">${esc(paperName(r.guest) || '—')}</td>
        <td class="dc-money" dir="ltr">${esc(money1(r.amount, r.cur))}</td>
        <td class="dc-method">${esc(dcMethod(r.method) || W('مش مسجل', 'not recorded'))}</td>
        <td>${esc(r.reason || '—')}</td>
      </tr>`,
        )
        .join('')
    : `<tr><td colspan="5" class="dc-empty">${W('مفيش مرتجعات في اليوم ده', 'No refunds on this day')}</td></tr>`;

  // Money taken above the ticket's price: two phones collecting the same balance
  // offline is the one way this app can produce it. It is not a balance and it
  // must not vanish, so it gets its own box, and only when it is there.
  const surplus = (live || []).reduce((acc, r) => {
    const over = Math.round((Number(r.paid || 0) - Number(r.total || 0)) * 100) / 100;
    if (over > 0.004) {
      const cur = r.cur || currency;
      const hit = acc.find((x) => x.cur === cur);
      if (hit) hit.total = Math.round((hit.total + over) * 100) / 100;
      else acc.push({ cur, total: over });
    }
    return acc;
  }, []);
  const surplusBox = surplus.length
    ? `<div class="dc-box dc-box-money"><b>${dcFigs(surplus, money1(0, currency))}</b><span>${W('زيادة', 'overpaid')}</span></div>`
    : '';
  // What came in today on any ticket, and how much of it belongs to another
  // day's ticket. The band above counts today's trips; this is the drawer, and
  // the sheet is signed against the cash he hands over, so it has to be here.
  const cashFigs = (list) => list.map((r) => `<b dir="ltr">${esc(money1(r.total, r.cur))}</b>`).join(' · ');
  const cashOlder = (cash || []).filter((r) => Number(r.old) > 0).map((r) => ({ cur: r.cur, total: r.old }));
  const cashLine = cash && cash.length
    ? `<div class="dc-cashline"><span class="dc-cash-lb">${W('كاش اتاخد في اليوم ده، على أي تكت', 'Cash received on this date, on any ticket')}</span><span class="dc-cash-figs" dir="ltr">${cashFigs(cash)}</span>${
        cashOlder.length ? `<span class="dc-cash-old">${W('منها', 'of which')} <span dir="ltr">${cashFigs(cashOlder)}</span> ${W('على تكتات من أيام تانية', 'is on tickets from other days')}</span>` : ''
      }</div>`
    : '';
  const centreName = String(centre.name || '');
  const inner = `<div class="dc-flow" data-centre="${esc(centreName)}" data-mark="${esc(`${W('تقفيل اليوم', 'Day Close')} — ${whoName} — ${dateLabel}`)}">
    <div class="dc-head">
      ${logoFor(centre, 150, 50)}
      <div class="dc-titles">
        <div class="dc-title">${W('تقفيل اليوم', 'Day Close')}</div>
        <div class="dc-centre">${esc(centreName)}</div>
      </div>
      <div class="dc-meta">
        <div><span>${W('البائع', 'Seller')}</span><b>${esc(whoName || '—')}</b></div>
        <div><span>${W('التاريخ', 'Date')}</span><b>${esc(dateLabel || '—')}</b></div>
        <div><span>${W('وقت الطباعة', 'Printed')}</span><b dir="ltr">${esc(printTime || '')}</b></div>
      </div>
    </div>
    <div class="dc-rule"></div>
    <div class="dc-band">
      ${dcBox(sums.bookings || 0, 'booking')}
      ${dcBox(sums.guests || 0, 'guest')}
      ${dcBox(sums.cancelled || 0, 'cancel')}
      ${surplusBox}
      <div class="dc-box dc-box-money"><b>${dcFigs(sums.paid, money1(0, currency))}</b><span>${W('المحصّل', 'collected')}</span></div>
      <div class="dc-box dc-box-money"><b>${dcFigs(sums.back, money1(0, currency))}</b><span>${W('المرتجع', 'refunded')}</span></div>
      <div class="dc-box dc-box-money"><b>${dcFigs(sums.due, money1(0, currency))}</b><span>${W('الباقي', 'still unpaid')}</span></div>
    </div>
    ${(sums.wo && sums.wo.length) ? `<div class="sr-note">${W('مشطوب', 'Written off')}: <b dir="ltr">${dcFigs(sums.wo, money1(0, currency))}</b> — ${W('مش جزء من الباقي', 'not part of what is still unpaid')}.</div>` : ''}
    ${(() => {
      // Only when it explains something: a cancelled ticket that had money on it
      // is in Paid and not in the totals, and a man adding the column up would
      // otherwise find the paper wrong.
      const took = (cancelled || []).filter((r) => Number((r.cancelled && r.cancelled.moneyAmount) || 0) > 0);
      if (!took.length) return '';
      const by = new Map();
      for (const r of took) {
        const cur = (r.cancelled && r.cancelled.moneyCurrency) || r.currency || currency;
        by.set(cur, Math.round(((by.get(cur) || 0) + Number(r.cancelled.moneyAmount || 0)) * 100) / 100);
      }
      const figs = [...by.entries()].map(([cur, v]) => `<b dir="ltr">${esc(money1(v, cur))}</b>`).join(' + ');
      return `<div class="sr-note">${W('تكتات ملغية', 'Cancelled tickets')}: ${figs} ${W('اتاخد منها وهي في المدفوع. التكت الملغي مش بيع، فمش في الإجماليات', 'was taken and is in Paid. A cancelled ticket is not a sale, so it is not in the totals')}.</div>`;
    })()}
    ${cashLine}
    <table class="dc-table">
      <colgroup>
        <col style="width:14%"><col style="width:14.5%"><col style="width:11.5%"><col style="width:10.5%"><col style="width:10.5%">
        <col style="width:4.5%"><col style="width:8.5%"><col style="width:8.5%"><col style="width:8.5%"><col style="width:9%">
      </colgroup>
      <thead><tr>
        <th>${W('رقم التكت', 'Ticket No.')}</th><th>${W('الضيف', 'Guest')}</th><th>${W('الرحلة', 'Trip')}</th><th>${W('المركب', 'Boat')}</th><th>${W('الفندق / الأوضة', 'Hotel / Room')}</th>
        <th class="dc-num">${W('أفراد', 'Pax')}</th><th class="dc-money">${W('السعر', 'Total')}</th><th class="dc-money">${W('المدفوع', 'Paid')}</th><th class="dc-money">${W('الباقي', 'Balance')}</th><th class="dc-method">${W('دفع بـ', 'Paid by')}</th>
      </tr></thead>
      <tbody>${body || `<tr><td colspan="10" class="dc-empty">${W('مفيش تكتات بالاسم ده في اليوم ده', 'No tickets under this name on this day')}</td></tr>`}</tbody>
      <tfoot>
      <tr>
        <td colspan="5">${W('الإجمالي', 'Total')} — ${ar ? arCount(live.length, ['تكت', 'تكتان', 'تكتات', 'تكتاً']) : enPlural(live.length, 'ticket', 'tickets')}</td>
        <td class="dc-num" dir="ltr">${esc(live.reduce((n, r) => n + Number(r.pax || 1), 0))}</td>
        ${moneyCells(sums.total)}
        ${moneyCells(sums.paid)}
        ${moneyCells(sums.due)}
        <td></td>
      </tr>
      <tr class="dc-foot-row">
        <td colspan="10"><div class="dc-foot-in"><span>${esc(centreName)} — ${W('تقفيل اليوم', 'Day Close')}${contactLine(centre) ? ' &nbsp;·&nbsp; ' + contactLine(centre) : ''}</span><span>${esc(whoName || '—')} · ${esc(dateLabel || '—')} · Octode</span></div></td>
      </tr>
      </tfoot>
    </table>
    <table class="dc-mini dc-block">
      <colgroup><col style="width:22%"><col style="width:26%"><col style="width:15%"><col style="width:15%"><col style="width:22%"></colgroup>
      <thead><tr><th colspan="5" class="dc-mini-head">${W('ملغي', 'Cancelled')} — ${esc(cancelled.length)}</th></tr></thead>
      <thead><tr><th>${W('رقم التكت', 'Ticket No.')}</th><th>${W('الضيف', 'Guest')}</th><th class="dc-money">${W('المبلغ', 'Amount')}</th><th>${W('ألغاه', 'Cancelled by')}</th><th>${W('السبب', 'Reason')}</th></tr></thead>
      <tbody>${cxlBody}</tbody>
    </table>
    <table class="dc-mini dc-block">
      <colgroup><col style="width:22%"><col style="width:26%"><col style="width:15%"><col style="width:15%"><col style="width:22%"></colgroup>
      <thead><tr><th colspan="5" class="dc-mini-head">${W('مرتجع', 'Refunds')} — ${esc(refunds.length)}</th></tr></thead>
      <thead><tr><th>${W('رقم التكت', 'Ticket No.')}</th><th>${W('الضيف', 'Guest')}</th><th class="dc-money">${W('المبلغ', 'Amount')}</th><th>${W('الطريقة', 'Method')}</th><th>${W('السبب', 'Reason')}</th></tr></thead>
      <tbody>${backBody}</tbody>
    </table>
    <div class="dc-notes dc-block">
      <div class="dc-notes-head">${W('ملاحظات', 'Notes')}</div>
      <div class="dc-notes-line"></div>
      <div class="dc-notes-line"></div>
    </div>
    <div class="dc-sign dc-block">
      <div class="dc-sign-box"><span>${W('توقيع البائع', 'Seller signature')}</span><i></i></div>
      <div class="dc-sign-box"><span>${W('توقيع المدير', 'Manager signature')}</span><i></i></div>
      <div class="dc-sign-box dc-cash"><span>${W('فرق الكاش', 'Cash difference')}</span><i></i></div>
    </div>
  </div>`;
  // The browser paginates this sheet. A JS height model cut page 1 after nine
  // tickets and left 40% of it white, then pushed the notes and signatures onto
  // a page of their own. The table head repeats, a row never splits, and the
  // notes-with-signatures block stays in one piece after the last line of
  // content — CSS does the cutting, and it cuts where the paper actually ends.
  printDoc(inner, { page: 'page-dc', paper: 'portrait', dir: ar ? 'rtl' : 'ltr' });
}

// --- the ticket as an A4 sheet ----------------------------------------

// A passport that has run out, or runs out inside six months, is marked on the
// guest's own ticket as well as on the boat list: the paper he carries is the
// one that gets checked at the gangway.
function ticketExpiryTag(b) {
  const all = [
    { passportExpiry: b && b.passportExpiry },
    ...(b && Array.isArray(b.guests) ? b.guests : []),
    ...(b && Array.isArray(b.infantGuests) ? b.infantGuests : []),
  ].filter(Boolean);
  const tags = all.map((g) => expiryTag(g, b && b.tripDate)).filter(Boolean);
  if (tags.some((x) => x.includes('EXPIRED'))) return ' <span class="u18">PASSPORT EXPIRED</span>';
  if (tags.length) return ' <span class="u18">PASSPORT &lt; 6M</span>';
  return '';
}

export function printTicketPlaceholder({ centre, b, currency }) {
  // The paper ticket is English whatever the app language is: it is the guest's
  // copy, and the guest is not reading the seller's screen.
  const hasMoney = b.price != null && b.price !== '';
  const due = hasMoney ? Number(b.price || 0) - Number(b.amountPaid || 0) : null;
  // The guest's copy is English, so its money is written the English way: the
  // Latin code, never the Arabic pound sign the screens use.
  const cash = (v) => (v == null || v === '' ? '—' : moneyEn(v, b.currency || currency));
  const party = partyOf(b);
  // Two tickets on one sheet, cut down the middle: the guest takes one and the
  // office keeps the other, and each carries its own QR so either can be
  // scanned at the gangway without the pair being torn apart first.
  const card = `
    <div class="print-ticket-card">
      <div class="print-ticket-head">
        ${brandHead(centre)}
        <div class="print-ticket-badge">${b.snorkelOnly ? 'SNORKEL' : 'DIVE'}</div>
      </div>
      ${contactLine(centre) ? `<div class="print-ticket-contact">${contactLine(centre)}</div>` : ''}
      <div class="print-ticket-grid">
        <div><span>${party.length > 1 ? `Guests (${party.length})` : 'Name'}</span><b>${esc(party.map(fullName).filter(Boolean).join(' · '))}${ticketExpiryTag(b)}</b></div>
        <div><span>Trip</span><b>${esc(b.tripName)}</b></div>
        <div><span>Boat</span>${boatField(b.boatName)}</div>
        <div><span>Date</span><b>${esc(fmtDate(b.tripDate))}</b></div>
        <div><span>Time</span><b>${esc(b.tripTime ? timeText(b.tripTime, b.slot) : '—')}</b></div>
        <div><span>Room</span><b>${esc(b.room)}</b></div>
        <div><span>Hotel</span><b>${esc(b.hotel || '—')}</b></div>
        <div><span>Pax / Inf</span><b dir="ltr">${esc(b.pax || 1)} / ${esc(b.infants || 0)}</b></div>
        <div><span>Seller</span><b>${esc(b.sellerName || '')}</b></div>
      </div>
      <div class="print-ticket-qr">
        ${qrSvg(ticketPayload(b), { size: 120 })}
        <div class="print-ticket-money">
          <div class="ptm-row"><span>Price</span><b>${esc(cash(hasMoney ? b.price : null))}</b></div>
          <div class="ptm-row"><span>Paid</span><b>${esc(cash(hasMoney ? b.amountPaid : null))}</b></div>
          <div class="ptm-row due"><span>Balance</span><b>${esc(cash(due))}</b></div>
          <div class="print-ticket-serial" dir="ltr">${esc(padSerial(b.serial))}</div>
        </div>
      </div>
      <div class="print-ticket-foot">Powered by Octode</div>
    </div>`;
  printDoc(
    `<div class="ticket-pair">${card}<div class="ticket-cut"><span>CUT</span></div>${card}</div>`,
    { dir: 'ltr', page: 'page-ticket-pair' },
  );
}

// --- the guest ticket is English, and only English ------------------------
//
// The ticket travels to a guest who may speak anything, and a slip carrying
// three languages at once reads like a form, not like a ticket. English is the
// one language every desk and every guest can act on, and it is the rule the
// centre has kept since 16 December: English on screen, on WhatsApp and in
// print. No Arabic, no German.
const TICKET_TEXT = {
  name: 'Guest',
  guests: 'Guests',
  trip: 'Trip',
  boat: 'Boat',
  date: 'Date',
  room: 'Room',
  hotel: 'Hotel',
  pax: 'Pax',
  price: 'Price',
  paid: 'Paid',
  due: 'Balance',
  dive: 'DIVING',
  snorkel: 'SNORKEL',
};

// The party on a ticket, guest 1 first. A booking with no guests array is one
// guest, which is every ticket written before the party existed.
function partyOf(b) {
  const own = { firstName: (b && b.firstName) || '', lastName: (b && b.lastName) || '' };
  const extra = (Array.isArray(b && b.guests) ? b.guests : []).filter((g) => g && (g.firstName || g.lastName));
  // An infant is a person on the boat and on the guest's copy. Leaving them out
  // printed "Guests (2)" for a ticket the screen counted as three.
  const infants = (Array.isArray(b && b.infantGuests) ? b.infantGuests : []).filter((g) => g && (g.firstName || g.lastName));
  return [own, ...extra, ...infants];
}

function fullName(g) {
  return [g && g.firstName, g && g.lastName]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' ');
}

// Under 18 on the trip date: a parent or guardian must sign. A flag, not a block.
export function isMinor(b) {
  const age = ageAt(b && b.dob, (b && b.tripDate) || todayLocal());
  return age !== '' && Number(age) < 18;
}

// A passport that has run out, or runs out within six months of the trip, is
// marked on the boat list: it is the one thing at a checkpoint that stops a
// guest, and it was being printed as a plain date nobody compares.
function expiryTag(r, tripDate) {
  const e = String((r && r.passportExpiry) || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e)) return '';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(tripDate || '')) ? String(tripDate) : todayLocal();
  if (e < day) return '<span class="u18">EXPIRED</span>';
  const d = new Date(day);
  d.setMonth(d.getMonth() + 6);
  const soon = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return e < soon ? '<span class="u18">EXP 6M</span>' : '';
}

const minorTag = '<span class="u18">U18</span> ';
const noPpTag = '<span class="u18">NO PP</span> ';

// --- the ticket image for the customer --------------------------------

// The centre's logo, loaded once and cached for the canvas.
let logoPromise = null;
export function loadLogo(src) {
  if (!logoPromise) {
    logoPromise = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }
  return logoPromise;
}

export async function ticketCanvas(b, centre) {
  const logo = centre.logo ? await loadLogo(centre.logo) : null;
  const T = TICKET_TEXT;
  const rtl = false;
  const W = 900;
  const H = 1320;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#0d2b47';
  x.fillRect(0, 0, W, H);

  // The header: the mark, then the centre's own name in bold beside it, and the
  // trip type under the name. The name is the point of this line — the guest
  // reads it on a phone at WhatsApp's size — so it is set as large as the
  // guest's name in the card, not as a small grey caption in the corner.
  const name = String(centre.name || '').trim();
  let logoRight = 56;
  if (!logo) {
    // No logo on this centre yet: a monogram in the app's own colours, the same
    // one the printed slip carries. An empty frame reads as a broken image on a
    // ticket a guest is holding.
    const letter = (String(centre.name || '').trim().match(/[\p{L}\p{N}]/u) || ['O'])[0].toUpperCase();
    const box = 84;
    const r = 20;
    x.fillStyle = '#12304c';
    x.beginPath();
    x.moveTo(56 + r, 20);
    x.arcTo(56 + box, 20, 56 + box, 20 + box, r);
    x.arcTo(56 + box, 20 + box, 56, 20 + box, r);
    x.arcTo(56, 20 + box, 56, 20, r);
    x.arcTo(56, 20, 56 + box, 20, r);
    x.closePath();
    x.fill();
    x.strokeStyle = 'rgba(233,185,74,.55)';
    x.lineWidth = 2;
    x.stroke();
    x.fillStyle = '#e9b94a';
    x.font = 'bold 46px system-ui, sans-serif';
    x.textAlign = 'center';
    x.fillText(letter, 56 + box / 2, 20 + box / 2 + 16);
    x.textAlign = 'left';
    logoRight = 56 + box;
  }
  if (logo) {
    const maxW = 300;
    const maxH = 84;
    const ratio = Math.min(maxW / logo.width, maxH / logo.height);
    const lw = logo.width * ratio;
    const lh = logo.height * ratio;
    x.drawImage(logo, 56, 20 + (maxH - lh) / 2, lw, lh);
    logoRight = 56 + lw;
  }
  x.direction = 'ltr';
  x.textAlign = 'left';
  const nameX = logoRight + 26;
  if (name) {
    let nameSize = 52;
    x.font = `bold ${nameSize}px system-ui, sans-serif`;
    while (x.measureText(name).width > W - 60 - nameX && nameSize > 26) {
      nameSize -= 2;
      x.font = `bold ${nameSize}px system-ui, sans-serif`;
    }
    x.fillStyle = '#ffffff';
    x.fillText(name, nameX, 70);
  }
  x.fillStyle = '#e9b94a';
  x.font = 'bold 26px system-ui, sans-serif';
  x.fillText(b.snorkelOnly ? T.snorkel : T.dive, nameX, 110);

  // A real separator, not a dashed line that reads as a fold: a hairline in the
  // card's own border colour.
  x.strokeStyle = '#1d4363';
  x.lineWidth = 2;
  x.beginPath();
  x.moveTo(56, 132);
  x.lineTo(W - 56, 132);
  x.stroke();

  // Every guest on the ticket, in the order they were added. Six names fit; a
  // seventh and beyond would run into the QR panel, so the rest are counted.
  const names = [...new Set(partyOf(b).map(fullName).filter(Boolean))];
  const shown = names.length > 6 ? names.slice(0, 6) : names;
  // The guest's name is the biggest thing on the slip, the way it is the biggest
  // thing on the app's own ticket card: the guest reads his own name first and
  // the trip under it. The extra names of a party follow it, smaller.
  const leadName = shown[0] || '';
  let leadSize = 54;
  x.textAlign = 'left';
  x.fillStyle = '#ffffff';
  x.font = `bold ${leadSize}px system-ui, sans-serif`;
  while (leadName && x.measureText(leadName).width > W - 120 && leadSize > 30) {
    leadSize -= 2;
    x.font = `bold ${leadSize}px system-ui, sans-serif`;
  }
  if (leadName) x.fillText(leadName, 60, 196);
  const restNames = shown.slice(1);
  if (restNames.length || names.length > 6) {
    const extra = [...restNames, ...(names.length > 6 ? [`+${names.length - 6} more`] : [])];
    x.font = 'bold 28px system-ui, sans-serif';
    x.fillStyle = '#cfe3f2';
    let ry = 196 + 38;
    for (const n of extra.slice(0, 5)) {
      x.fillText(n, 60, ry);
      ry += 34;
    }
  }
  const rows = [
    [T.trip, b.tripName],
    [T.boat, boatPair(b.boatName)],
    [T.date, `${fmtDate(b.tripDate)}${b.tripTime ? ` · ${timeText(b.tripTime, b.slot)}` : ''}`],
    [T.room, b.room],
    [T.hotel, b.hotel || '—'],
    [T.pax, `\u2066${b.pax || 1} / ${b.infants || 0}\u2069`],
  ];
  // The rows share the card between the header and the QR panel; a party makes
  // the list longer, so the spacing gives way instead of the type running off.
  // The rows share the space between the leading name and the money band: a
  // ticket with six facts breathes instead of leaving a hole above the band.
  const y0 = 196 + (restNames.length || names.length > 6 ? 34 * Math.min(restNames.length + (names.length > 6 ? 1 : 0), 5) : 0) + 56;
  // A ticket is a small piece of paper: the facts sit in one block with one
  // rhythm, and the money band follows the block instead of floating below a
  // hole. A long party steps the rhythm down rather than running into the band.
  const rowH = rows.length > 7 ? 58 : 68;
  const spacing = rowH;
  const bandTop = Math.min(H - 340, y0 + rows.length * rowH + 40);
  let y = y0;
  for (const [k, v] of rows) {
    x.textAlign = 'left';
    x.fillStyle = '#93b0c6';
    x.font = '22px system-ui, sans-serif';
    // A doubled label goes on two lines rather than crowding the value.
    if (x.measureText(k).width > 250 && k.includes(' / ')) {
      const [a, c] = k.split(' / ');
      x.fillText(a, 60, y - 13);
      x.font = '18px system-ui, sans-serif';
      x.fillText(c, 60, y + 14);
      x.font = '22px system-ui, sans-serif';
    } else {
      x.fillText(k, 60, y);
    }
    x.textAlign = rtl ? 'left' : 'right';
    x.fillStyle = '#eaf4fb';
    x.font = 'bold 32px system-ui, sans-serif';
    x.direction = 'ltr';
    // The boat line carries Arabic and English. If both will not fit beside the
    // label, the English bracket goes rather than the type shrinking.
    let val = String(v || '');
    const avail = W - 60 - 320;
    if (x.measureText(val).width > avail && val.includes(' (')) val = val.slice(0, val.indexOf(' ('));
    // A long hotel name or a long surname stays inside the card: the type steps
    // down until the value fits, and only a value still too wide at the floor
    // goes to a second line. It never runs off the left edge over the label.
    let vSize = 32;
    x.font = `bold ${vSize}px system-ui, sans-serif`;
    while (x.measureText(val).width > avail && vSize > 22) {
      vSize -= 2;
      x.font = `bold ${vSize}px system-ui, sans-serif`;
    }
    if (x.measureText(val).width > avail) {
      const words = val.split(' ');
      let a = '', b = '';
      for (const w of words) {
        if (!a) { a = w; continue; }
        if (x.measureText(`${a} ${w}`).width <= avail) a = `${a} ${w}`;
        else b = b ? `${b} ${w}` : w;
      }
      x.font = 'bold 26px system-ui, sans-serif';
      x.fillText(a, rtl ? 60 : W - 60, y - 17);
      if (b) x.fillText(b, rtl ? 60 : W - 60, y + 17);
    } else {
      x.fillText(val, rtl ? 60 : W - 60, y);
    }
    x.direction = rtl ? 'rtl' : 'ltr';
    y += spacing;
  }

  // QR + balance panel
  x.fillStyle = '#0a3157';
  x.fillRect(40, bandTop, W - 80, 300);
  const qrSize = 220;
  const qrX = rtl ? W - 90 - qrSize : 80;
  x.fillStyle = '#ffffff';
  x.fillRect(qrX - 10, bandTop + 40, qrSize + 20, qrSize + 20);
  drawMatrix(x, ticketPayload(b), qrX, bandTop + 50, qrSize);

  const hasMoney = b.price != null && b.price !== '';
  const due = hasMoney ? Number(b.price || 0) - Number(b.amountPaid || 0) : null;
  const cash = (v) => (v == null || v === '' ? '—' : money(v, b.currency));
  const tx = rtl ? 80 : W - 80;
  // The price and what was paid, small, above the balance the boat master reads.
  x.textAlign = rtl ? 'left' : 'right';
  x.fillStyle = '#9dbdd4';
  x.font = '22px system-ui, sans-serif';
  x.fillText(`${T.price} ${cash(hasMoney ? b.price : null)}   ·   ${T.paid} ${cash(hasMoney ? b.amountPaid : null)}`, tx, bandTop + 70);
  x.textAlign = rtl ? 'left' : 'right';
  x.fillStyle = '#9dbdd4';
  x.font = '24px system-ui, sans-serif';
  x.fillText(T.due, tx, bandTop + 100);
  x.fillStyle = '#e9b94a';
  x.font = 'bold 54px system-ui, sans-serif';
  x.direction = 'ltr';
  x.fillText(cash(due), tx, bandTop + 160);
  x.direction = rtl ? 'rtl' : 'ltr';
  x.fillStyle = '#a8c6da';
  x.font = '24px system-ui, sans-serif';
  x.direction = 'ltr';
  x.fillText(b.serial, tx, bandTop + 220);

  // The footer follows the band, and the canvas is cut to it: a ticket is as
  // tall as what is on it, not a fixed page with a hole at the bottom.
  const footY = bandTop + 320;
  x.fillStyle = '#06182c';
  x.fillRect(0, footY, W, 90);
  x.fillStyle = '#ffffff';
  x.font = '26px system-ui, sans-serif';
  x.textAlign = 'center';
  x.direction = 'ltr';
  // The phone and the email on one line: the guest's copy is the sheet that
  // gets photographed and kept, and both ways of reaching the centre fit.
  x.fillText([String(centre.phone || '').trim(), String(centre.email || '').trim()].filter(Boolean).join('  ·  '), W / 2, footY + 34);
  // The ticket is the only paper that carries the product's name; the centre's
  // own sheets stay the centre's.
  x.fillStyle = '#6f92ab';
  x.font = '18px system-ui, sans-serif';
  x.fillText('Powered by Octode', W / 2, footY + 70);
  // Cut the page to the ticket: everything below the footer is empty canvas.
  const used = footY + 90;
  if (used < H) {
    const cut = document.createElement('canvas');
    cut.width = W;
    cut.height = used;
    cut.getContext('2d').drawImage(c, 0, 0);
    return cut;
  }
  return c;
}

// Local copy of the module drawing so the canvas does not depend on the SVG.
function drawMatrix(ctx, text, x0, y0, size) {
  const rows = qrMatrix(text);
  const n = rows.length;
  const margin = 2;
  const total = n + margin * 2;
  const cell = size / total;
  ctx.fillStyle = '#06182c';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (rows[r][c] === '1') {
        const px = Math.round(x0 + (c + margin) * cell);
        const py = Math.round(y0 + (r + margin) * cell);
        const pw = Math.round(x0 + (c + margin + 1) * cell) - px;
        const ph = Math.round(y0 + (r + margin + 1) * cell) - py;
        ctx.fillRect(px, py, pw, ph);
      }
    }
  }
}

// The picture the guest gets, drawn once. What happens to it is the screen's
// call: it is saved to the phone and WhatsApp opens on the guest's own chat, or
// it goes to the share sheet when there is no number to open.
export async function ticketFile(b, centre) {
  const canvas = await ticketCanvas(b, centre);
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  const filename = `ticket-${b.serial}.png`;
  return { blob, filename, file: new File([blob], filename, { type: 'image/png' }) };
}

// The picture on the phone's own storage, so he can attach it in the chat
// WhatsApp just opened. Returns whether the save was handed to the browser.
export function saveTicketFile({ blob, filename }) {
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 20000);
    return true;
  } catch (e) {
    return false;
  }
}

// The share sheet: the one route where the picture itself travels with the tap,
// and the seller picks the chat inside WhatsApp.
export async function shareTicket(b, centre, opts = {}) {
  const caption = String(opts.caption || '');
  const { blob, file } = await ticketFile(b, centre);
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], text: caption, title: `Ticket ${b.serial}` });
      return 'shared';
    } catch (e) {
      // The seller closed the sheet: nothing was sent, and nothing should be
      // saved behind his back either.
      if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) return 'cancelled';
    }
  }
  // No file sharing on this phone (a desktop browser, or an old WebView): the
  // picture is saved to the phone and WhatsApp opens on the guest's chat with
  // the same words, so the seller only has to attach the file it just saved.
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ticket-${b.serial}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  return { how: 'saved', caption, filename: `ticket-${b.serial}.png` };
}
