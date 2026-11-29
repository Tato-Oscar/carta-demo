// Generador QR ISO/IEC 18004 (Model 2, modo Byte UTF-8, corrección M, versiones 1–10).
// Sin dependencias externas: funciona offline y dibuja directo en <canvas> sin problemas de CORS.

// [totalDataCW, ecPerBlock, g1Blocks, g1DataCW, g2Blocks, g2DataCW] para nivel M (v1..v10).
const VERSIONS = [
  null,
  [16, 10, 1, 16, 0, 0],
  [28, 16, 1, 28, 0, 0],
  [44, 26, 1, 44, 0, 0],
  [64, 18, 2, 32, 0, 0],
  [86, 24, 2, 43, 0, 0],
  [108, 16, 4, 27, 0, 0],
  [124, 18, 4, 31, 0, 0],
  [154, 22, 2, 38, 2, 39],
  [182, 22, 3, 36, 2, 37],
  [216, 26, 4, 43, 1, 44],
];

const ALIGN = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// Tablas GF(256) con polinomio primitivo 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsGenPoly(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor) {
      for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

function formatBits(mask) {
  // Nivel M = 0b00, 3 bits de máscara
  const data = mask & 7;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(v) {
  let rem = v << 12;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
  }
  return (v << 12) | rem;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(m, n) {
  let p = 0;
  // Regla 1: rachas horizontales y verticales de >= 5
  for (let r = 0; r < n; r++) {
    let runH = 1;
    let runV = 1;
    for (let c = 1; c < n; c++) {
      if (m[r][c] === m[r][c - 1]) {
        runH++;
        if (runH === 5) p += 3;
        else if (runH > 5) p += 1;
      } else runH = 1;

      if (m[c][r] === m[c - 1][r]) {
        runV++;
        if (runV === 5) p += 3;
        else if (runV > 5) p += 1;
      } else runV = 1;
    }
  }
  // Regla 2: bloques 2x2 del mismo color
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) p += 3;
    }
  }
  // Regla 3: patrón 1:1:3:1:1 con 4 blancos a un lado
  const matchPat = (get, len) => {
    let hits = 0;
    for (let i = 0; i <= len - 11; i++) {
      const a = get(i), b = get(i + 1), c = get(i + 2), d = get(i + 3), e = get(i + 4),
        f = get(i + 5), g = get(i + 6), h = get(i + 7), k = get(i + 8), l = get(i + 9), mm = get(i + 10);
      if ((a && !b && c && d && e && !f && g && !h && !k && !l && !mm)
        || (!a && !b && !c && !d && e && !f && g && h && k && !l && mm)) hits++;
    }
    return hits * 40;
  };
  for (let i = 0; i < n; i++) {
    p += matchPat((c) => m[i][c], n);
    p += matchPat((r) => m[r][i], n);
  }
  // Regla 4: proporción de módulos oscuros
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) dark++;
  const pct = (dark * 100) / (n * n);
  const k = Math.min(Math.abs(Math.floor(pct / 5) * 5 - 50), Math.abs(Math.ceil(pct / 5) * 5 - 50)) / 5;
  p += k * 10;
  return p;
}

export function encodeQR(text) {
  const bytes = new TextEncoder().encode(String(text));
  let ver = 0;
  for (let v = 1; v < VERSIONS.length; v++) {
    const capBits = VERSIONS[v][0] * 8;
    const ccBits = v <= 9 ? 8 : 16;
    if (4 + ccBits + bytes.length * 8 <= capBits) { ver = v; break; }
  }
  if (!ver) throw new Error('Texto demasiado largo para el código QR.');

  const [totalDataCW, ecLen, g1B, g1CW, g2B, g2CW] = VERSIONS[ver];
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  pushBits(0b0100, 4); // Modo Byte
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalDataCW * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8) bits.push(0);

  const dataCW = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCW.push(b);
  }
  for (let i = 0; dataCW.length < totalDataCW; i++) dataCW.push(i % 2 === 0 ? 0xec : 0x11);

  // Bloques de datos + Reed-Solomon e intercalado
  const dataBlocks = [];
  const ecBlocks = [];
  let off = 0;
  const addBlocks = (count, len) => {
    for (let i = 0; i < count; i++) {
      const blk = dataCW.slice(off, off + len);
      off += len;
      dataBlocks.push(blk);
      ecBlocks.push(rsRemainder(blk, ecLen));
    }
  };
  addBlocks(g1B, g1CW);
  addBlocks(g2B, g2CW);

  const codewords = [];
  const maxBlockLen = Math.max(g1CW, g2CW);
  for (let i = 0; i < maxBlockLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) codewords.push(blk[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of ecBlocks) codewords.push(ec[i]);
  }

  // Matriz base + patrones funcionales
  const n = 17 + 4 * ver;
  const grid = Array.from({ length: n }, () => new Uint8Array(n));
  const func = Array.from({ length: n }, () => new Uint8Array(n));
  const setFunc = (r, c, v) => { grid[r][c] = v ? 1 : 0; func[r][c] = 1; };

  const drawFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr;
        const c = tc + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunc(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  const centers = ALIGN[ver];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) continue;
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reservar formato + módulo oscuro
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { func[8][i] = 1; func[i][8] = 1; }
  }
  for (let i = 0; i < 8; i++) func[8][n - 1 - i] = 1;
  for (let i = 0; i < 7; i++) func[n - 1 - i][8] = 1;
  setFunc(n - 8, 8, 1);

  // Información de versión (v >= 7)
  if (ver >= 7) {
    const vb = versionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >> i) & 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Colocar bits de datos en zigzag
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (func[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
        bitIdx++;
        grid[r][c] = bit;
      }
    }
  }

  // Evaluar las 8 máscaras y elegir la de menor penalidad
  const applyFormat = (m, mask) => {
    const fb = formatBits(mask);
    for (let i = 0; i < 6; i++) m[i][8] = (fb >> i) & 1;
    m[7][8] = (fb >> 6) & 1;
    m[8][8] = (fb >> 7) & 1;
    m[8][7] = (fb >> 8) & 1;
    for (let i = 9; i < 15; i++) m[8][14 - i] = (fb >> i) & 1;

    for (let i = 0; i < 8; i++) m[8][n - 1 - i] = (fb >> i) & 1;
    for (let i = 8; i < 15; i++) m[n - 15 + i][8] = (fb >> i) & 1;
  };

  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const fn = MASKS[mask];
    const m = grid.map((row, r) => row.map((v, c) => (func[r][c] ? v : v ^ (fn(r, c) ? 1 : 0))));
    applyFormat(m, mask);
    const sc = penalty(m, n);
    if (sc < bestScore) { bestScore = sc; best = m; }
  }

  return { size: n, modules: best };
}

export function drawQR(ctx, qr, x, y, drawSize, { fg = '#0a0a0a', bg = '#ffffff', quiet = 4 } = {}) {
  const total = qr.size + quiet * 2;
  const cell = drawSize / total;
  ctx.fillStyle = bg;
  ctx.fillRect(x, y, drawSize, drawSize);
  ctx.fillStyle = fg;
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (!qr.modules[r][c]) continue;
      const px = Math.floor(x + (c + quiet) * cell);
      const py = Math.floor(y + (r + quiet) * cell);
      const pw = Math.ceil(x + (c + quiet + 1) * cell) - px;
      const ph = Math.ceil(y + (r + quiet + 1) * cell) - py;
      ctx.fillRect(px, py, pw, ph);
    }
  }
}

// PNG cuadrado de alta resolución (1024×1024): ideal para Instagram, stickers o Canva.
export function renderSoloQR(url) {
  const qr = encodeQR(url);
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 1024;
  drawQR(canvas.getContext('2d'), qr, 0, 0, 1024, { fg: '#0a0a0a', bg: '#ffffff', quiet: 4 });
  return canvas;
}

function wrapText(ctx, text, maxWidth) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width <= maxWidth || !line) line = test;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  return lines;
}

// Cartel vertical listo para imprimir en mesas o vidrieras (1200×1600, fondo blanco de alto contraste).
export function renderCartelQR({ url, nombre, direccion }) {
  const qr = encodeQR(url);
  const W = 1200;
  const H = 1600;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Fondo blanco limpio para imprimir en cualquier impresora (láser o chorro de tinta)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Marco exterior elegante
  ctx.strokeStyle = '#0a0a0a';
  ctx.lineWidth = 10;
  ctx.strokeRect(48, 48, W - 96, H - 96);

  // Banda superior con etiqueta
  ctx.fillStyle = '#e11d48';
  ctx.fillRect(48, 48, W - 96, 18);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  ctx.fillStyle = '#e11d48';
  ctx.font = '700 32px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText('CARTA DIGITAL', W / 2, 118);

  // Nombre del local (autoajusta hasta 2 líneas)
  ctx.fillStyle = '#0a0a0a';
  let titleSize = 68;
  ctx.font = `800 ${titleSize}px "Unbounded", system-ui, sans-serif`;
  let titleLines = wrapText(ctx, nombre || 'Nuestra carta', W - 200);
  if (titleLines.length > 2) {
    titleSize = 52;
    ctx.font = `800 ${titleSize}px "Unbounded", system-ui, sans-serif`;
    titleLines = wrapText(ctx, nombre || 'Nuestra carta', W - 200).slice(0, 2);
  }
  let y = 182;
  for (const line of titleLines) {
    ctx.fillText(line, W / 2, y);
    y += titleSize * 1.22;
  }

  // Caja centrada para el QR
  const qrBox = 760;
  const qrX = (W - qrBox) / 2;
  const qrY = Math.max(y + 30, 360);
  ctx.strokeStyle = '#e4e4e7';
  ctx.lineWidth = 4;
  ctx.strokeRect(qrX - 16, qrY - 16, qrBox + 32, qrBox + 32);
  drawQR(ctx, qr, qrX, qrY, qrBox, { fg: '#0a0a0a', bg: '#ffffff', quiet: 3 });

  // Instrucción clara
  const afterQR = qrY + qrBox + 62;
  ctx.fillStyle = '#0a0a0a';
  ctx.font = '800 40px "Unbounded", system-ui, sans-serif';
  ctx.fillText('Escaneá y hacé tu pedido', W / 2, afterQR);

  ctx.fillStyle = '#52525b';
  ctx.font = '500 30px system-ui, -apple-system, sans-serif';
  ctx.fillText('Apuntá la cámara del celular al código', W / 2, afterQR + 62);

  // Link legible al pie (sin https:// para que sea fácil de tipear o compartir)
  const shortUrl = url.replace(/^https?:\/\//, '');
  ctx.fillStyle = '#0a0a0a';
  ctx.font = '700 26px "JetBrains Mono", ui-monospace, monospace';
  const urlY = direccion ? H - 185 : H - 145;
  ctx.fillText(shortUrl.length > 52 ? `${shortUrl.slice(0, 49)}…` : shortUrl, W / 2, urlY);

  if (direccion) {
    ctx.fillStyle = '#52525b';
    ctx.font = '500 26px system-ui, -apple-system, sans-serif';
    ctx.fillText(direccion.length > 58 ? `${direccion.slice(0, 55)}…` : direccion, W / 2, H - 132);
  }

  return canvas;
}
