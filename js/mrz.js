// Passport MRZ capture and validation.
// OCR: Tesseract.js with the MRZ-trained model shipped by web-mrz-reader (ISC).
// Parsing: web-mrz-reader's parser (bundled into mrz-parse.js).
// Check digits: computed here so an edited field can be re-verified against
// the digit printed on the passport.

import { parseMrz } from './mrz-parse.js';

const WEIGHTS = [7, 3, 1];

export function calcCheckDigit(str) {
  let sum = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    let v;
    if (ch >= '0' && ch <= '9') v = ch.charCodeAt(0) - 48;
    else if (ch >= 'A' && ch <= 'Z') v = ch.charCodeAt(0) - 65 + 10;
    else if (ch === '<') v = 0;
    else return NaN;
    sum += v * WEIGHTS[i % 3];
  }
  return sum % 10;
}

// TD3 (passport) line 2 layout, 44 chars:
// 0-8 doc number | 9 check | 10-12 nationality | 13-18 DOB | 19 check
// 20 sex | 21-26 expiry | 27 check | 28-41 personal number | 42 check | 43 composite
export function td3Digits(raw) {
  const lines = normaliseLines(raw);
  if (!lines || lines.length !== 2) return null;
  const l1 = lines[0];
  const l2 = lines[1];
  return {
    docNumber: l2[9],
    dob: l2[19],
    expiry: l2[27],
    personal: l2[42],
    composite: l2[43],
    line1: l1,
    line2: l2,
  };
}

export function normaliseLines(raw) {
  if (!raw) return null;
  const lines = String(raw)
    .toUpperCase()
    .split(/\r\n|[\r\n]/)
    .map((s) => s.replace(/[ \t]/g, '').trim())
    .filter(Boolean);
  if (lines.length === 2 && lines[0].length === 44 && lines[1].length === 44) return lines;
  if (lines.length === 1 && lines[0].length === 88) return [lines[0].slice(0, 44), lines[0].slice(44)];
  return lines;
}

// Verify the four check digits plus the composite one, from a raw MRZ.
export function verifyRaw(raw) {
  const lines = normaliseLines(raw);
  if (!lines || lines.length !== 2) return { error: 'Expected two MRZ lines' };
  const [l1, l2] = lines;
  if (l1.length !== 44 || l2.length !== 44) return { error: 'Expected 44 characters per line' };
  const docNumBody = l2.slice(0, 9);
  const dobBody = l2.slice(13, 19);
  const expBody = l2.slice(21, 27);
  const persBody = l2.slice(28, 42);
  const compositeBody = l2.slice(0, 10) + l2.slice(13, 20) + l2.slice(21, 43);
  const personalUnused = /^<+$/.test(persBody) || persBody.trim() === '';
  return {
    docNumber: calcCheckDigit(docNumBody) === Number(l2[9]),
    dob: calcCheckDigit(dobBody) === Number(l2[19]),
    expiry: calcCheckDigit(expBody) === Number(l2[27]),
    personal: personalUnused ? l2[42] === '<' || l2[42] === '0' : calcCheckDigit(persBody) === Number(l2[42]),
    composite: calcCheckDigit(compositeBody) === Number(l2[43]),
    digits: { docNumber: l2[9], dob: l2[19], expiry: l2[27], personal: l2[42], composite: l2[43] },
  };
}

// Build the line-2 body a corrected field must satisfy, so a hand-edited value
// can be checked against the digit that was printed on the passport.
export function checkField(field, value, digits) {
  if (!digits) return { checked: false };
  const pad = (s, n) => (String(s).toUpperCase().replace(/[^A-Z0-9<]/g, '').padEnd(n, '<').slice(0, n));
  switch (field) {
    case 'passportNumber': {
      const v = pad(value, 9);
      const d = calcCheckDigit(v);
      return { checked: true, ok: d === Number(digits.docNumber), expected: d, printed: digits.docNumber };
    }
    case 'dob': {
      const v = String(value || '').replace(/-/g, '').slice(2); // yyyymmdd -> yymmdd
      if (v.length !== 6) return { checked: true, ok: false };
      const d = calcCheckDigit(v);
      return { checked: true, ok: d === Number(digits.dob), expected: d, printed: digits.dob };
    }
    case 'passportExpiry': {
      const v = String(value || '').replace(/-/g, '').slice(2);
      if (v.length !== 6) return { checked: true, ok: false };
      const d = calcCheckDigit(v);
      return { checked: true, ok: d === Number(digits.expiry), expected: d, printed: digits.expiry };
    }
    default:
      return { checked: false };
  }
}

// --- OCR ---------------------------------------------------------------

const CONFUSIONS = { O: '0', Q: '0', D: '0', I: '1', L: '1', B: '8', S: '5', Z: '2', G: '6', T: '7' };

function repairNumeric(body) {
  // Numeric positions in a TD3 line 2: the dates and the personal number.
  //
  // The document number (0-9) is deliberately NOT here. It is alphanumeric, so
  // a letter in it is not an OCR error — repairing L to 1 turned L898902C3 into
  // 1898902C3, the check digit then agreed with the wrong number, and a number
  // that is on no passport reached the ticket and the boat list. A field that
  // is left alone either passes its check digit or fails it, and a failure is
  // what asks the seller to look at the passport.
  // Position 9 is the check digit of the document number and 43 is the
  // composite: both are digits even though the document number beside them is
  // not. An OCR that reads that 0 as O used to fail the check and throw away a
  // read that was otherwise perfect. Repairing the digit cannot change the
  // number on the ticket — only the digit it is compared against — so the rule
  // that the document number itself is never touched still holds.
  const numericRanges = [
    [9, 10],
    [13, 20],
    [21, 28],
    [28, 43],
    [43, 44],
  ];
  const arr = body.split('');
  for (const [a, b] of numericRanges) {
    for (let i = a; i < b; i++) {
      const ch = arr[i];
      if (CONFUSIONS[ch]) arr[i] = CONFUSIONS[ch];
    }
  }
  return arr.join('');
}

function repairLine(line) {
  // Fillers are '<'; OCR often gives guillemets, punctuation or box glyphs.
  // Keep line breaks and spaces: the parser needs them to find the two lines.
  return line
    .replace(/[«»‹›]/g, '<')
    .replace(/[^A-Za-z0-9<\n\r \t]/g, '<')
    .toUpperCase();
}

// The OCR engine is 67 KB of script plus a worker and a model that only a
// passport scan ever needs. It used to be a blocking <script> in the page, so
// every phone downloaded it before it could show the sign-in screen. It is
// fetched now at the moment the camera opens, and only then.
let ocrEngine = null;
function ensureOcrEngine(base) {
  if (typeof window !== 'undefined' && window.Tesseract) return Promise.resolve();
  if (!ocrEngine)
    ocrEngine = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = base + 'vendor/tesseract.min.js';
      s.onload = () => resolve();
      s.onerror = () => {
        ocrEngine = null;
        reject(new Error('OCR engine failed to load'));
      };
      document.head.appendChild(s);
    });
  return ocrEngine;
}

export class MrzScanner {
  constructor(opts = {}) {
    this.base = opts.base || './';
    this.worker = null;
    this.ready = null;
  }

  async init(onProgress) {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      await ensureOcrEngine(this.base);
      onProgress && onProgress('loading-engine');
      const worker = await window.Tesseract.createWorker('mrz', window.Tesseract.OEM.LSTM_ONLY, {
        workerPath: this.base + 'vendor/tesseract/worker.min.js',
        corePath: this.base + 'vendor/tesseract/',
        langPath: this.base + 'vendor/model/',
        cacheMethod: 'none',
        errorHandler: (e) => console.warn('ocr worker', e),
      });
      await worker.setParameters({
        tessedit_pageseg_mode: window.Tesseract.PSM.SINGLE_BLOCK,
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<',
        preserve_interword_spaces: '0',
      });
      this.worker = worker;
      return worker;
    })();
    return this.ready;
  }

  async ocrCanvas(canvas) {
    const worker = this.worker || (await this.init());
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.95));
    const t0 = performance.now();
    const { data } = await worker.recognize(blob, {}, { text: true, blocks: false });
    return { text: data.text || '', ms: Math.round(performance.now() - t0) };
  }

  // Try the whole image, then progressively tighter bands from the bottom,
  // because the MRZ always sits at the foot of the data page.
  //
  // A photo's orientation is not trusted. He shoots a passport lying sideways
  // inside a portrait frame, and EXIF is often missing or wrong, so the same
  // sweep runs on the picture as it came, then turned a quarter turn each way,
  // then upside down: whichever way the MRZ really lies, one of those passes
  // has it horizontal. The full set of crops runs on the first orientation;
  // the turned ones get the tight band and one lower crop, which is enough
  // once the lines are the right way round and keeps a bad photo quick.
  async readImage(blob, onProgress) {
    await this.init(onProgress);
    const img = await loadBitmap(blob);
    const attempts = [];
    const FULL = [
      { name: 'lower-half', top: 0.5, height: 0.5 },
      { name: 'bottom-third', top: 0.66, height: 0.34 },
      { name: 'bottom-fifth', top: 0.78, height: 0.22 },
      // Overlapping sweeps catch a band that a coarse crop cuts in half.
      { name: 'sweep-70', top: 0.7, height: 0.16 },
      { name: 'sweep-82', top: 0.82, height: 0.16 },
    ];
    const SHORT = [
      { name: 'bottom-third', top: 0.66, height: 0.34 },
      { name: 'sweep-82', top: 0.82, height: 0.16 },
    ];
    // A photo can arrive the right way up, on its side or upside down, and the
    // seller should not have to care which. Every rotation is tried with the
    // full region list and the best read wins, not the first one: a sideways
    // sheet can yield a half-read at 90 that a 270 pass reads cleanly.
    let best = null;
    let bestScore = -1;
    for (const deg of [0, 90, 270, 180]) {
      const src = deg ? rotateImage(img, deg) : img;
      const hit = await this.sweepImage(src, attempts, deg, FULL, onProgress);
      const score = readScore(hit);
      if (hit && hit.fields && score > bestScore) {
        best = hit;
        bestScore = score;
      }
      // Every check digit matched and the names are there: nothing to beat.
      if (score >= 6) break;
    }
    // A page lying on a table is rarely level, and a few degrees of tilt is
    // enough for the band finder to see no lines at all: the same page read
    // nothing square and read both lines perfectly once turned 11°. Its ink
    // profile assumes level lines, so this pass does not ask it anything — it
    // takes the foot of the page, where the MRZ always is, at two heights, and
    // turns it a few degrees each way. A clean read never reaches this code.
    if (!best) {
      for (const deg of [12, -12, 7, -7, 17, -17]) {
        const turned = rotateImage(img, deg);
        for (const region of [{ name: 'tilt-band', top: 0.7, height: 0.3 }, { name: 'tilt-low', top: 0.78, height: 0.22 }]) {
          onProgress && onProgress('reading:tilt');
          const canvas = prepRegion(turned, region);
          const { text } = await this.ocrCanvas(canvas);
          const parsed = interpret(text) || interpretLoose(text);
          attempts.push({ region: 'tilt' + deg + ':' + region.name, text: String(text || '').slice(0, 160), ok: !!(parsed && parsed.fields) });
          if (parsed && parsed.fields) {
            best = { ...parsed, attempts, image: canvas };
            break;
          }
        }
        if (best) break;
      }
    }
    return best || { fields: null, attempts, image: null };
  }

  async sweepImage(img, attempts, deg, regions, onProgress) {
    let lastText = '';
    const tag = deg ? `r${deg}:` : '';
    // First pass: find the two MRZ lines by their ink profile and crop tight,
    // which is what makes small or angled photos readable.
    const located = locateMrzBand(img);
    if (located) {
      onProgress && onProgress('reading:' + tag + 'band');
      const canvas = renderBand(img, located, 6);
      const { text, ms } = await this.ocrCanvas(canvas);
      const parsed = interpret(text);
      lastText = text;
      attempts.push({ region: tag + 'band', ms, ok: !!(parsed && parsed.fields), text: text.slice(0, 160) });
      if (parsed && parsed.fields) return { ...parsed, attempts, image: canvas };
    }
    for (const region of regions) {
      onProgress && onProgress('reading:' + tag + region.name);
      const canvas = prepRegion(img, region);
      const { text, ms } = await this.ocrCanvas(canvas);
      const parsed = interpret(text);
      lastText = text;
      attempts.push({ region: tag + region.name, ms, text: text.slice(0, 160), ok: !!(parsed && parsed.fields) });
      if (parsed && parsed.fields) return { ...parsed, attempts, image: canvas };
    }
    const loose = interpretLoose(lastText);
    if (loose) return { ...loose, attempts, image: null };
    return null;
  }

  // Camera frame: the user frames the MRZ inside the guide box, so one crop —
  // and if that reads nothing, the same crop turned a quarter each way, for a
  // passport held sideways against the guide.
  async readFrame(video, guide) {
    await this.init();
    const canvas = cropGuide(video, guide);
    const { text, ms } = await this.ocrCanvas(canvas);
    const parsed = interpret(text);
    let lastText = text;
    const attempts = [{ region: 'camera', ms, ok: !!(parsed && parsed.fields), text: text.slice(0, 160) }];
    if (parsed && parsed.fields) return { ...parsed, attempts, image: canvas };
    // The page can be held any of the four ways against the frame: a quarter
    // turn each way, and upside down, all tried before giving up.
    for (const deg of [90, 270, 180]) {
      const turned = rotateImage(canvas, deg);
      const r = await this.ocrCanvas(turned);
      const p2 = interpret(r.text);
      lastText = r.text;
      attempts.push({ region: `camera-${deg}`, ms: r.ms, ok: !!(p2 && p2.fields), text: r.text.slice(0, 160) });
      if (p2 && p2.fields) return { ...p2, attempts, image: turned };
    }
    // A portrait page keeps the MRZ down one side, so the frame can miss it
    // completely. Then the whole picture is searched the way a photo from the
    // device is searched: the band is found by its ink, in every rotation.
    const full = frameCanvas(video);
    let best = null;
    let bestScore = -1;
    for (const deg of [0, 90, 270, 180]) {
      const src = deg ? rotateImage(full, deg) : full;
      const hit = await this.sweepImage(src, attempts, deg, SHORT_REGIONS);
      const score = readScore(hit);
      if (hit && hit.fields && score > bestScore) {
        best = hit;
        bestScore = score;
      }
      if (score >= 6) break;
    }
    if (best) return { ...best, attempts, image: best.image };
    const loose = interpretLoose(lastText || text || '');
    if (loose) return { ...loose, attempts, image: canvas };
    return { ...(parsed || { fields: null, raw: '', text }), attempts, image: canvas };
  }

  async terminate() {
    if (this.worker) await this.worker.terminate();
    this.worker = null;
    this.ready = null;
  }
}


// --- MRZ band location -------------------------------------------------

// The MRZ is two dense lines of monospaced text at the foot of the page.
// Find them from the row ink profile so the crop can be tight and upscaled.
function locateMrzBand(img) {
  const srcW = img.width || img.naturalWidth;
  const srcH = img.height || img.naturalHeight;
  const top = Math.round(srcH * 0.4);
  const h = srcH - top;
  const w = Math.min(srcW, 1200);
  const scale = w / srcW;
  const ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, top, srcW, h, 0, 0, w, ch);
  const data = ctx.getImageData(0, 0, w, ch).data;
  const gray = new Uint8Array(w * ch);
  const hist = new Uint32Array(256);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    const g = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
    gray[j] = g;
    hist[g]++;
  }
  const th = otsu(hist, w * ch);
  const ink = new Int32Array(ch);
  for (let y = 0; y < ch; y++) {
    let c = 0;
    for (let x = 0; x < w; x++) if (gray[y * w + x] < th) c++;
    ink[y] = c;
  }
  let maxInk = 0;
  for (let y = 0; y < ch; y++) maxInk = Math.max(maxInk, ink[y]);
  if (!maxInk) return null;
  const lineThreshold = maxInk * 0.18;
  const runs = [];
  let start = -1;
  let gap = 0;
  for (let y = 0; y < ch; y++) {
    const on = ink[y] >= lineThreshold;
    if (on) {
      if (start < 0) start = y;
      gap = 0;
    } else if (start >= 0) {
      gap++;
      if (gap > Math.max(2, Math.round(ch * 0.012))) {
        runs.push([start, y - gap]);
        start = -1;
        gap = 0;
      }
    }
  }
  if (start >= 0) runs.push([start, ch - 1 - gap]);
  const usable = runs.filter(([a, b]) => b - a >= 3 && b - a < ch * 0.35);
  if (!usable.length) return null;
  // Take the last two runs (the MRZ lines) and merge them if they are close.
  const last = usable[usable.length - 1];
  const prev = usable.length > 1 ? usable[usable.length - 2] : null;
  let bandTop = last[0];
  let bandBottom = last[1];
  if (prev && last[0] - prev[1] < (last[1] - last[0]) * 1.2) {
    bandTop = prev[0];
  }
  const pad = Math.max(2, Math.round((bandBottom - bandTop) * 0.25));
  bandTop = Math.max(0, bandTop - pad);
  bandBottom = Math.min(ch - 1, bandBottom + pad);
  // Convert back to source pixels.
  const srcTop = top + bandTop / scale;
  const srcBottom = top + bandBottom / scale;
  return { top: srcTop, height: Math.max(6, srcBottom - srcTop), width: srcW };
}

function otsu(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVar = -1;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) {
      bestVar = between;
      best = i;
    }
  }
  return best;
}

function renderBand(img, band, maxScale) {
  const srcW = img.width || img.naturalWidth;
  const scale = Math.min(maxScale, Math.max(1, 1800 / srcW));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(srcW * scale);
  canvas.height = Math.round(band.height * scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, band.top, srcW, band.height, 0, 0, canvas.width, canvas.height);
  contrastStretch(ctx, canvas.width, canvas.height);
  return canvas;
}

// Turn a bitmap or a canvas a quarter turn (or half) into a fresh canvas.
// Used when the passport lies the wrong way round in the photo: the MRZ has to
// be horizontal for the OCR to have any chance.
// How good a read is: one point for every check digit that matched, one for
// the two lines being readable at all, and one for the names being present.
function readScore(hit) {
  if (!hit || !hit.fields) return -1;
  const c = hit.check || {};
  let n = 0;
  for (const k of ['docNumber', 'dob', 'expiry', 'personal', 'composite']) if (c[k] === true) n++;
  if (!hit.namesMissing) n++;
  return n;
}

function rotateImage(img, deg) {
  const w = img.width || img.naturalWidth;
  const h = img.height || img.naturalHeight;
  const swap = deg === 90 || deg === 270;
  const canvas = document.createElement('canvas');
  canvas.width = swap ? h : w;
  canvas.height = swap ? w : h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(img, -w / 2, -h / 2);
  return canvas;
}

async function loadBitmap(blob) {
  if ('createImageBitmap' in window) {
    try {
      return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch (e) {
      /* fall through */
    }
  }
  const url = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise((res, rej) => {
    img.onload = res;
    img.onerror = rej;
    img.src = url;
  });
  return img;
}

function prepRegion(img, region) {
  const srcW = img.width || img.naturalWidth;
  const srcH = img.height || img.naturalHeight;
  const sy = Math.round(srcH * region.top);
  const sh = Math.round(srcH * region.height);
  const targetW = 1600;
  const scale = Math.min(3, Math.max(1, targetW / srcW));
  const w = Math.round(srcW * scale);
  const h = Math.round(sh * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, sy, srcW, sh, 0, 0, w, h);
  contrastStretch(ctx, w, h);
  return canvas;
}

// The whole video frame, for the fallback that looks for the MRZ band anywhere
// in the picture instead of inside the guide.
function frameCanvas(video) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const scale = Math.min(1, 1600 / Math.max(vw, vh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  contrastStretch(ctx, canvas.width, canvas.height);
  return canvas;
}

const SHORT_REGIONS = [
  { name: 'bottom-third', top: 0.66, height: 0.34 },
  { name: 'sweep-82', top: 0.82, height: 0.16 },
  { name: 'lower-half', top: 0.5, height: 0.5 },
];

function cropGuide(video, guide) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const sx = vw * guide.left;
  const sy = vh * guide.top;
  const sw = vw * guide.width;
  const sh = vh * guide.height;
  const scale = Math.min(3, Math.max(1, 1400 / sw));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  contrastStretch(ctx, canvas.width, canvas.height);
  return canvas;
}

// Grayscale + percentile contrast stretch. Tesseract does its own thresholding;
// this only removes the coloured guilloche background noise that eats the MRZ.
function contrastStretch(ctx, w, h) {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    d[i] = d[i + 1] = d[i + 2] = g;
    hist[g]++;
  }
  const total = (d.length / 4) | 0;
  let lo = 0;
  let hi = 255;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc > total * 0.02) {
      lo = i;
      break;
    }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc > total * 0.02) {
      hi = i;
      break;
    }
  }
  const range = Math.max(1, hi - lo);
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) lut[i] = Math.min(255, Math.max(0, ((i - lo) / range) * 255));
  for (let i = 0; i < d.length; i += 4) {
    const v = lut[d[i]];
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
}

// Turn raw OCR text into fields + per-field check-digit results.
//
// OCR on a photo routinely gains or loses a character at the edge of a line.
// The check digits decide: slide a 44-character window over each line, and
// accept the first alignment whose check digits all pass. A wrong alignment
// cannot pass, so this never quietly invents a value.
// The last resort: read the two lines by position, with no check digits, so a
// desk with a strange passport starts with the fields filled in and every one
// of them flagged for the seller's eyes. Never used when a real parse works.
export function interpretLoose(text) {
  const cleaned = repairLine(String(text || ''));
  const lines = normaliseLines(cleaned);
  if (!lines || !lines.length) return null;
  const l1 = lines[0] || '';
  const l2 = lines[1] || '';
  if (l1.length < 30 && l2.length < 30) return null;
  const namePart = l1.slice(5).replace(/<+$/, '');
  const [sur, given] = namePart.split('<<');
  const fields = {
    firstName: titleCaseLoose(String(given || '').replace(/</g, ' ').trim()),
    lastName: titleCaseLoose(String(sur || '').replace(/</g, ' ').trim()),
    dob: mrzDate(l2.slice(13, 19)),
    passportExpiry: mrzDate(l2.slice(21, 27)),
    nationality: String(l2.slice(10, 13) || '').replace(/</g, ''),
    issuingCountry: String(l1.slice(2, 5) || '').replace(/</g, ''),
    sex: l2[20] === 'M' ? 'M' : l2[20] === 'F' ? 'F' : 'X',
    passportNumber: String(l2.slice(0, 9) || '').replace(/</g, ''),
  };
  const any = Object.values(fields).some((v) => String(v || '').trim());
  if (!any) return null;
  return {
    fields,
    raw: lines.join('\n'),
    digits: null,
    check: { docNumber: false, dob: false, expiry: false, composite: false },
    docFiller: false,
    parsed: null,
    loose: true,
  };
}

function titleCaseLoose(v) {
  return String(v || '')
    .toLowerCase()
    .replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase())
    .trim();
}

export function interpret(text) {
  if (!text) return null;
  const cleaned = repairLine(text);
  const lines = cleaned
    .split(/\r\n|[\r\n]/)
    .map((l) => l.replace(/[ \t]/g, '').trim())
    .filter(Boolean);

  let best = null;
  const consider = (l1, l2) => {
    for (const variant of variants(l1 + '\n' + l2)) {
      const parsed = parseMrz(variant);
      if (!parsed || typeof parsed === 'string') continue;
      if (!('Passport Number' in parsed)) continue;
      const check = verifyRaw(variant);
      if (check.error) continue;
      // The MRZ pads the document number with '<'. Trailing padding is normal;
      // a '<' in the middle means the field is not the number printed on the
      // passport, and stripping it silently turns A12<4567 into A124567 — a
      // number that is on no passport. The field is marked for the seller.
      // The document number is the first nine characters of line 2. This used
      // to read characters 5 to 14, so a normal eight-character number padded
      // with one '<' was reported as a number with a filler in it, and every
      // scan — a perfect one included — asked the seller to confirm the number
      // by hand. A warning that fires on every passport is a warning nobody
      // reads.
      const docField = String(variant.split('\n')[1] || '').slice(0, 9);
      const docFiller = docField.replace(/<+$/, '').includes('<');
      const result = {
        fields: {
          // Every given name, not just the first: ANNA<MARIA is one person with
          // two names, and a ticket that says "Anna" is a ticket the passport
          // does not match at the gangway.
          firstName: titleCase(String(parsed['Given Names'] || '').replace(/\s+/g, ' ').trim()),
          lastName: titleCase(parsed.Surname || ''),
          dob: mrzDate(parsed['Date of Birth']),
          passportExpiry: mrzDate(parsed['Expiration Date']),
          nationality: parsed.Nationality || '',
          issuingCountry: parsed['Issuing Country'] || '',
          sex: parsed.Gender === 'Male' ? 'M' : parsed.Gender === 'Female' ? 'F' : 'X',
          passportNumber: parsed['Passport Number'] || '',
        },
        raw: variant,
        digits: check.digits,
        check,
        docFiller,
        parsed,
      };
      const allGood = check.docNumber && check.dob && check.expiry && check.composite && !docFiller;
      if (allGood) return result;
      if (!best) best = result;
    }
    return null;
  };

  outer: for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < Math.min(lines.length, i + 3); j++) {
      for (const l1 of windows44(lines[i])) {
        for (const l2 of windows44(lines[j])) {
          const r = consider(l1, l2);
          if (r) return r;
        }
      }
      if (j === i + 1) continue;
    }
    // A line the OCR broke in two, or both lines joined into one blob.
    if (i + 1 < lines.length) {
      const joined = lines[i] + lines[i + 1];
      if (joined.length >= 80 && joined.length <= 96) {
        for (const w of windows88(joined)) {
          const r = consider(w.slice(0, 44), w.slice(44));
          if (r) return r;
        }
      }
    }
    // A single 88-character blob (OCR joined both lines).
    if (lines[i].length >= 80 && lines[i].length <= 96) {
      for (const w of windows88(lines[i])) {
        const r = consider(w.slice(0, 44), w.slice(44));
        if (r) return r;
      }
    }
  }
  if (best) return best;

  // Line 1 (names) carries no check digit, so it is the first thing a bad
  // photo loses. If line 2 validates on its own, take the protected fields and
  // leave the names for the seller to type.
  for (const line of lines) {
    for (const w of windows44(line)) {
      const check = verifyRaw('P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<<<<\n' + w);
      if (check.error) continue;
      const ok = check.docNumber && check.dob && check.expiry && check.composite;
      if (!ok) continue;
      const parsed = parseMrz('P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<<<<\n' + w);
      if (!parsed || typeof parsed === 'string') continue;
      return {
        fields: {
          firstName: '',
          lastName: '',
          dob: mrzDate(parsed['Date of Birth']),
          passportExpiry: mrzDate(parsed['Expiration Date']),
          nationality: parsed.Nationality || '',
          issuingCountry: parsed['Issuing Country'] || '',
          sex: parsed.Gender === 'Male' ? 'M' : parsed.Gender === 'Female' ? 'F' : 'X',
          passportNumber: parsed['Passport Number'] || '',
        },
        raw: w,
        digits: check.digits,
        check,
        namesMissing: true,
        parsed,
      };
    }
  }
  return { fields: null, raw: cleaned };
}

function windows44(line) {
  if (line.length === 44) return [line];
  if (line.length < 40 || line.length > 52) return [];
  const out = [];
  for (let a = 0; a + 44 <= line.length; a++) out.push(line.substr(a, 44));
  return out;
}

function windows88(line) {
  const out = [];
  for (let a = 0; a + 88 <= line.length; a++) out.push(line.substr(a, 88));
  return out;
}

// Original text first, then with common OCR confusions repaired in the numeric
// zones of line 2 (O->0, I->1, B->8, S->5 ...), which is where digits live.
function variants(cand) {
  const out = [cand];
  const lines = normaliseLines(cand);
  if (lines && lines.length === 2 && lines[1].length === 44) {
    const repaired = lines[0] + '\n' + repairNumeric(lines[1]);
    if (repaired !== cand) out.push(repaired);
  }
  return out;
}


function firstOf(given) {
  return (given || '').trim().split(/\s+/)[0] || '';
}

function titleCase(s) {
  return (s || '')
    .toLowerCase()
    .replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}

// MRZ dates are YYMMDD. A birth year more than five years in the future can
// only be 19xx; everything else is 20xx.
export function mrzDate(yymmdd) {
  // A field of fillers is not a date, and neither is month 00 or day 00. The
  // old version returned «NaN-<<-<<» for a blank expiry and «2000-00-00» for
  // zeros, and both would print on a ticket and a boat list.
  const raw = String(yymmdd || '');
  if (!/^\d{6}$/.test(raw)) return '';
  const yy = Number(raw.slice(0, 2));
  const mm = Number(raw.slice(2, 4));
  const dd = Number(raw.slice(4, 6));
  if (!(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) return '';
  const nowYY = new Date().getFullYear() % 100;
  const century = yy > nowYY + 5 ? 1900 : 2000;
  const out = `${century + yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  // 31 February is not a date either.
  const d = new Date(out + 'T00:00:00');
  if (isNaN(d.getTime()) || d.getMonth() + 1 !== mm || d.getDate() !== dd) return '';
  return out;
}
