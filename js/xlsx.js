// A tiny .xlsx writer: no libraries, no network.
//
// An .xlsx is a zip of XML parts. Everything here is written with "stored"
// entries (no compression), which every spreadsheet program reads and which
// keeps the code to one small crc32 and one zip container.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const enc = new TextEncoder();

function stored(name, data) {
  const nameBytes = enc.encode(name);
  const crc = crc32(data);
  const head = new Uint8Array(30 + nameBytes.length);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, 0x04034b50, true);
  dv.setUint16(4, 20, true);
  dv.setUint16(6, 0x0800, true); // UTF-8 names
  dv.setUint16(8, 0, true); // stored
  dv.setUint32(14, crc, true);
  dv.setUint32(18, data.length, true);
  dv.setUint32(22, data.length, true);
  dv.setUint16(26, nameBytes.length, true);
  head.set(nameBytes, 30);
  return { name: nameBytes, crc, size: data.length, data, head };
}

function zip(parts) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const p of parts) {
    chunks.push(p.head, p.data);
    const c = new Uint8Array(46 + p.name.length);
    const dv = new DataView(c.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 20, true);
    dv.setUint16(8, 0x0800, true);
    dv.setUint16(10, 0, true);
    dv.setUint32(16, p.crc, true);
    dv.setUint32(20, p.size, true);
    dv.setUint32(24, p.size, true);
    dv.setUint16(28, p.name.length, true);
    dv.setUint32(42, offset, true);
    c.set(p.name, 46);
    central.push(c);
    offset += p.head.length + p.data.length;
  }
  let centralSize = 0;
  for (const c of central) centralSize += c.length;
  const end = new Uint8Array(22);
  const dv = new DataView(end.buffer);
  dv.setUint32(0, 0x06054b50, true);
  dv.setUint16(8, parts.length, true);
  dv.setUint16(10, parts.length, true);
  dv.setUint32(12, centralSize, true);
  dv.setUint32(16, offset, true);
  return [...chunks, ...central, end];
}

const escXml = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Control characters are not legal in XML at all.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

function colName(n) {
  let s = '';
  n += 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// Four cell looks, and nothing else. A spreadsheet read on a phone needs its
// columns to be the right width and its header row to stay put while the eye
// runs down a long table; the rest is the reader's own formatting.
//   1 'b'  a bold label, no border: the key of a key/value line
//   2 'h'  table header: bold, grey fill, boxed, centred, wrapped
//   3 'd'  table body, left and top, boxed, wrapped (names, hotels)
//   4 'c'  table body, centred and top, boxed, wrapped (dates, codes, ticks)
const STYLE = { b: 1, h: 2, d: 3, c: 4 };

// The navy of the app, at 8%, as the header fill. #0d2b47 over white.
const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE6EBF0"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFA7B2BC"/></left><right style="thin"><color rgb="FFA7B2BC"/></right><top style="thin"><color rgb="FFA7B2BC"/></top><bottom style="thin"><color rgb="FFA7B2BC"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

// One sheet: rows is an array of arrays. A number stays a number; everything
// else is text. Money is written as a number so Excel can total it, with the
// currency kept in its own column, because currencies are never added together.
//
// A cell may also be { v, s } to ask for one of the four looks above; plain
// values are styled by the sheet's options instead, which is what keeps a
// seventeen-column table from being written out by hand cell by cell:
//   widths  column widths in characters
//   headRow index of the table's header row
//   body    { from, count, center: [column indexes] } the bordered table body
function sheetXml(rows, opts = {}) {
  const widths = opts.widths || [];
  const headRow = opts.headRow == null ? null : opts.headRow;
  const body = opts.body || null;
  const center = new Set((body && body.center) || []);
  const styleAt = (cell, r, c) => {
    if (cell && typeof cell === 'object') return STYLE[cell.s] || 0;
    if (headRow != null && r === headRow) return STYLE.h;
    if (body && r >= body.from && r < body.from + body.count) return center.has(c) ? STYLE.c : STYLE.d;
    return 0;
  };
  const valueOf = (cell) => (cell && typeof cell === 'object' ? cell.v : cell);
  let widest = 0;
  const bodyXml = rows
    .map((row, r) => {
      const cells = row
        .map((cell, c) => {
          const v = valueOf(cell);
          if (v === '' || v == null) return '';
          if (c + 1 > widest) widest = c + 1;
          const ref = `${colName(c)}${r + 1}`;
          const s = styleAt(cell, r, c);
          const sa = s ? ` s="${s}"` : '';
          if (typeof v === 'number' && Number.isFinite(v)) {
            return `<c r="${ref}"${sa}><v>${v}</v></c>`;
          }
          return `<c r="${ref}"${sa} t="inlineStr"><is><t xml:space="preserve">${escXml(v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');
  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const lastCol = colName(Math.max(0, (widths.length || widest || 1) - 1));
  const dim = `<dimension ref="A1:${lastCol}${Math.max(1, rows.length)}"/>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${dim}${cols}<sheetData>${bodyXml}</sheetData></worksheet>`;
}

function sheetUsesStyles(sheet) {
  if (sheet.headRow != null || sheet.body) return true;
  return (sheet.rows || []).some((row) => row.some((c) => c && typeof c === 'object' && c.s));
}

export function buildXlsx(sheets) {
  const names = sheets.map((s) => s.name);
  // The styles part is only written when a sheet asks for a look, so a plain
  // export (the sales workbook) stays exactly the file it always was.
  const styled = sheets.some(sheetUsesStyles);
  const parts = [];
  parts.push(
    stored(
      '[Content_Types].xml',
      enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets
        .map(
          (_, i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        )
        .join('')}${styled ? '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' : ''}</Types>`),
    ),
  );
  parts.push(
    stored(
      '_rels/.rels',
      enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    ),
  );
  parts.push(
    stored(
      'xl/workbook.xml',
      enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names
        .map((n, i) => `<sheet name="${escXml(n).slice(0, 31)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
        .join('')}</sheets></workbook>`),
    ),
  );
  parts.push(
    stored(
      'xl/_rels/workbook.xml.rels',
      enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
        )
        .join('')}${styled ? `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` : ''}</Relationships>`),
    ),
  );
  if (styled) parts.push(stored('xl/styles.xml', enc.encode(STYLES_XML)));
  sheets.forEach((s, i) => parts.push(stored(`xl/worksheets/sheet${i + 1}.xml`, enc.encode(sheetXml(s.rows, s)))));
  return new Blob([...zip(parts)], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}
