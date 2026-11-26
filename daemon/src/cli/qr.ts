// Zero-dependency ISO 18004 QR code generator (Byte mode, ECC Level L, versions 1–6) + Unicode half-block renderer.
// Used by `oasis setup` and `oasis pair` to render scannable `oasis://connect?host=<dns>` links in the terminal.

// Total data codewords & ECC codewords per block for Level L (versions 1..6, 1 block each).
const SPECS: readonly { ver: number; totalData: number; ecc: number; align: readonly number[] }[] = [
  { ver: 1, totalData: 19, ecc: 7, align: [] },
  { ver: 2, totalData: 34, ecc: 10, align: [6, 18] },
  { ver: 3, totalData: 55, ecc: 15, align: [6, 22] },
  { ver: 4, totalData: 80, ecc: 20, align: [6, 26] },
  { ver: 5, totalData: 108, ecc: 26, align: [6, 30] },
  { ver: 6, totalData: 136, ecc: 36, align: [6, 34] }, // v6 ECC-L actually uses 2 blocks? No: v6-L = 2 blocks of (68 data, 18 ecc)! Handled below.
];

// ECC-L block layout: [blocks, dataPerBlock, eccPerBlock]
const BLOCKS: readonly [number, number, number][] = [
  [1, 19, 7],   // v1
  [1, 34, 10],  // v2
  [1, 55, 15],  // v3
  [1, 80, 20],  // v4
  [1, 108, 26], // v5
  [2, 68, 18],  // v6
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
})();

const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!);

function rsGenPoly(deg: number): Uint8Array {
  let p: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < deg; i++) {
    const next = new Uint8Array(p.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < p.length; j++) {
      next[j]! ^= p[j]!;
      next[j + 1]! ^= gfMul(p[j]!, factor);
    }
    p = next;
  }
  return p;
}

function rsRemainder(data: Uint8Array, eccLen: number): Uint8Array {
  const poly = rsGenPoly(eccLen);
  const res = new Uint8Array(data.length + eccLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i]!;
    if (coef === 0) continue;
    for (let j = 0; j < poly.length; j++) res[i + j]! ^= gfMul(poly[j]!, coef);
  }
  return res.slice(data.length);
}

function encodeBits(bytes: Uint8Array, totalData: number): Uint8Array {
  const bits: number[] = [];
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, 8); // v1..v9 use 8-bit char count
  for (const b of bytes) push(b, 8);
  const cap = totalData * 8;
  push(0, Math.min(4, cap - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const out = new Uint8Array(totalData);
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b]!;
    out[i] = v;
  }
  for (let i = bits.length / 8, p = 0; i < totalData; i++, p++) out[i] = p % 2 === 0 ? 0xec : 0x11;
  return out;
}

function formatBits(mask: number): number {
  const data = (0b01 << 3) | mask; // ECC level L = 01
  let d = data << 10;
  for (let i = 4; i >= 0; i--) if ((d >> (i + 10)) & 1) d ^= 0b10100110111 << i;
  return ((data << 10) | d) ^ 0b101010000010010;
}

const MASK_FN: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function buildMatrix(text: string): boolean[][] {
  const bytes = Buffer.from(text, "utf8");
  const idx = SPECS.findIndex((s) => bytes.length + 2 <= s.totalData);
  if (idx < 0) throw new Error("URL is too long for terminal QR");
  const spec = SPECS[idx]!;
  const [blocks, dataPer, eccPer] = BLOCKS[idx]!;
  const size = spec.ver * 4 + 17;

  const data = encodeBits(bytes, spec.totalData);
  const dBlocks: Uint8Array[] = [];
  const eBlocks: Uint8Array[] = [];
  for (let b = 0; b < blocks; b++) {
    const slice = data.slice(b * dataPer, (b + 1) * dataPer);
    dBlocks.push(slice);
    eBlocks.push(rsRemainder(slice, eccPer));
  }
  const stream: number[] = [];
  for (let i = 0; i < dataPer; i++) for (const b of dBlocks) stream.push(b[i]!);
  for (let i = 0; i < eccPer; i++) for (const b of eBlocks) stream.push(b[i]!);

  const mod: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fn: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const setFn = (r: number, c: number, v: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mod[r]![c] = v;
      fn[r]![c] = true;
    }
  };

  // Finder patterns + separators
  for (const [fr, fc] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inside && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFn(fr + r, fc + c, dark);
      }
    }
  }
  // Alignment patterns
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if (fn[ar]![ac]) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          setFn(ar + r, ac + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
        }
      }
    }
  }
  // Timing strips + dark module
  for (let i = 8; i < size - 8; i++) {
    if (!fn[6]![i]) setFn(6, i, i % 2 === 0);
    if (!fn[i]![6]) setFn(i, 6, i % 2 === 0);
  }
  setFn(4 * spec.ver + 9, 8, true);

  // Reserve format info cells
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      fn[8]![i] = true;
      fn[i]![8] = true;
    }
  }
  for (let i = 0; i < 8; i++) {
    fn[8]![size - 1 - i] = true;
    if (i < 7) fn[size - 1 - i]![8] = true;
  }

  // Place bitstream
  let bitIdx = 0;
  let dir = -1;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = dir === -1 ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (fn[r]![c]) continue;
        const byte = stream[bitIdx >> 3] ?? 0;
        const bit = (byte >> (7 - (bitIdx & 7))) & 1;
        mod[r]![c] = bit === 1;
        bitIdx++;
      }
    }
    dir = -dir;
  }

  // Evaluate masks 0..7
  const applyMask = (mask: number): boolean[][] => {
    const g = mod.map((row, r) => row.map((v, c) => (fn[r]![c] ? v : v !== MASK_FN[mask]!(r, c))));
    const f = formatBits(mask);
    for (let i = 0; i <= 5; i++) g[8]![i] = ((f >> (14 - i)) & 1) === 1;
    g[8]![7] = ((f >> 8) & 1) === 1;
    g[8]![8] = ((f >> 7) & 1) === 1;
    g[7]![8] = ((f >> 6) & 1) === 1;
    for (let i = 0; i < 6; i++) g[5 - i]![8] = ((f >> (5 - i)) & 1) === 1;
    for (let i = 0; i < 8; i++) g[8]![size - 1 - i] = ((f >> i) & 1) === 1;
    for (let i = 0; i < 7; i++) g[size - 1 - i]![8] = ((f >> (14 - i)) & 1) === 1;
    return g;
  };

  const score = (g: boolean[][]): number => {
    let pen = 0;
    let dark = 0;
    for (let r = 0; r < size; r++) {
      let rRun = 1;
      let cRun = 1;
      for (let c = 0; c < size; c++) {
        if (g[r]![c]) dark++;
        if (c > 0) {
          if (g[r]![c] === g[r]![c - 1]) {
            rRun++;
            if (rRun === 5) pen += 3;
            else if (rRun > 5) pen++;
          } else rRun = 1;
          if (g[c]![r] === g[c - 1]![r]) {
            cRun++;
            if (cRun === 5) pen += 3;
            else if (cRun > 5) pen++;
          } else cRun = 1;
        }
        if (r > 0 && c > 0 && g[r]![c] === g[r - 1]![c] && g[r]![c] === g[r]![c - 1] && g[r]![c] === g[r - 1]![c - 1]) {
          pen += 3;
        }
      }
    }
    const pct = (dark * 100) / (size * size);
    pen += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return pen;
  };

  let best = applyMask(0);
  let bestScore = score(best);
  for (let m = 1; m < 8; m++) {
    const g = applyMask(m);
    const s = score(g);
    if (s < bestScore) { best = g; bestScore = s; }
  }
  return best;
}

/** Renders a QR matrix as compact Unicode half-block lines (quiet zone = 2 modules, inverted so light terminal modules scan reliably). */
export function renderQrLines(text: string): string[] {
  const m = buildMatrix(text);
  const quiet = 2;
  const n = m.length + quiet * 2;
  const dark = (r: number, c: number) => {
    const mr = r - quiet;
    const mc = c - quiet;
    return mr >= 0 && mr < m.length && mc >= 0 && mc < m.length && m[mr]![mc]!;
  };
  const lines: string[] = [];
  for (let r = 0; r < n; r += 2) {
    let row = "";
    for (let c = 0; c < n; c++) {
      const top = dark(r, c);
      const bot = r + 1 < n ? dark(r + 1, c) : false;
      // Unicode half-blocks render white paper around dark modules cleanly on dark or light terminals via inverse polarity?
      // Standard terminals have dark background: paint bright paper pixels where module is LIGHT (`!dark`).
      const tLight = !top;
      const bLight = !bot;
      row += tLight && bLight ? "█" : tLight ? "▀" : bLight ? "▄" : " ";
    }
    lines.push(row);
  }
  return lines;
}
