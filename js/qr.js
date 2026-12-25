// QR codes for the ticket, generated in the page with no network.
//
// The encoder is vendored (vendor/qrcode.js, qrcode-generator 1.4.4, MIT) so a
// boat with no signal still produces a scannable ticket. The payload is plain
// text: the ticket serial on the first line, then the ticket id, so a manager
// who scans it later can find the booking by serial or by id.

import qrcode from '../vendor/qrcode.js';

export function ticketPayload(b) {
  const serial = (b && b.serial) || '';
  const id = (b && b.id) || '';
  return id ? `${serial}\n${id}` : serial;
}

// Row strings of '1'/'0' for the given text, sized automatically.
export function qrMatrix(text, ecLevel = 'M') {
  const q = qrcode(0, ecLevel);
  q.addData(String(text == null ? '' : text));
  q.make();
  const n = q.getModuleCount();
  const rows = [];
  for (let r = 0; r < n; r++) {
    let line = '';
    for (let c = 0; c < n; c++) line += q.isDark(r, c) ? '1' : '0';
    rows.push(line);
  }
  return rows;
}

// Inline SVG: one path of unit squares, crisp at any size.
export function qrSvg(text, { size = 96, margin = 2, dark = '#06182c', light = '#ffffff' } = {}) {
  const rows = qrMatrix(text);
  const n = rows.length;
  const total = n + margin * 2;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (rows[r][c] === '1') d += `M${c + margin} ${r + margin}h1v1h-1z`;
    }
  }
  return `<svg class="qr" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" aria-label="QR"><rect width="${total}" height="${total}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
}

// Draw the same code onto a 2D canvas (the ticket image that goes to the guest).
export function drawQr(ctx, text, { x = 0, y = 0, size = 200, margin = 2, dark = '#06182c', light = '#ffffff' } = {}) {
  const rows = qrMatrix(text);
  const n = rows.length;
  const total = n + margin * 2;
  const cell = size / total;
  ctx.fillStyle = light;
  ctx.fillRect(x, y, size, size);
  ctx.fillStyle = dark;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (rows[r][c] === '1') {
        // Snap to whole pixels so the modules stay sharp when printed.
        const px = Math.round(x + (c + margin) * cell);
        const py = Math.round(y + (r + margin) * cell);
        const pw = Math.round(x + (c + margin + 1) * cell) - px;
        const ph = Math.round(y + (r + margin + 1) * cell) - py;
        ctx.fillRect(px, py, pw, ph);
      }
    }
  }
}
