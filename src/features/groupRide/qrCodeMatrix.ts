/**
 * Pure ISO/IEC 18004 Byte-mode QR Code matrix generator (Versions 1–6, ECC Level M)
 * and ChaTrack Group Ride QR payload validator.
 *
 * Security rule: ChaTrack Group Ride QR codes encode ONLY the opaque revocable
 * `grq_...` token — never group passwords, plaintext secrets, or auto-join URLs.
 */

const QR_TOKEN_REGEX = /^grq_[A-Za-z0-9_-]{12,128}$/;

export function isValidGroupRideQrToken(value: string): boolean {
  return QR_TOKEN_REGEX.test(value.trim());
}

export function encodeGroupRideQrPayload(token: string): string {
  const trimmed = token.trim();
  if (!isValidGroupRideQrToken(trimmed)) {
    throw new Error('Group Ride QR payload must be a valid revocable grq_ token.');
  }
  return trimmed;
}

export function parseGroupRideQrToken(rawPayload: string): string | null {
  const trimmed = rawPayload.trim();
  if (!trimmed) return null;
  // Strictly accept only opaque grq_ tokens — reject URLs, passwords, or structured blobs.
  if (!isValidGroupRideQrToken(trimmed)) {
    return null;
  }
  return trimmed;
}

// ── GF(256) Reed-Solomon Math (primitive poly 0x11d) ─────────────────────────

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildGeneratorPoly(eccCount: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < eccCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function computeEcc(data: Uint8Array, eccCount: number): Uint8Array {
  const gen = buildGeneratorPoly(eccCount);
  const msg = new Uint8Array(data.length + eccCount);
  msg.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return msg.slice(data.length);
}

interface QrVersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  eccPerBlock: number;
  blocksGroup1: number;
  dataPerBlock1: number;
  blocksGroup2: number;
  dataPerBlock2: number;
  alignmentCenters: readonly number[];
  remainderBits: number;
}

// ISO/IEC 18004 ECC Level M specs for Versions 1–6
const VERSION_SPECS: readonly QrVersionSpec[] = [
  {
    version: 1,
    size: 21,
    dataCodewords: 16,
    eccPerBlock: 10,
    blocksGroup1: 1,
    dataPerBlock1: 16,
    blocksGroup2: 0,
    dataPerBlock2: 0,
    alignmentCenters: [],
    remainderBits: 0,
  },
  {
    version: 2,
    size: 25,
    dataCodewords: 28,
    eccPerBlock: 16,
    blocksGroup1: 1,
    dataPerBlock1: 28,
    blocksGroup2: 0,
    dataPerBlock2: 0,
    alignmentCenters: [6, 18],
    remainderBits: 7,
  },
  {
    version: 3,
    size: 29,
    dataCodewords: 44,
    eccPerBlock: 26,
    blocksGroup1: 1,
    dataPerBlock1: 44,
    blocksGroup2: 0,
    dataPerBlock2: 0,
    alignmentCenters: [6, 22],
    remainderBits: 7,
  },
  {
    version: 4,
    size: 33,
    dataCodewords: 64,
    eccPerBlock: 18,
    blocksGroup1: 2,
    dataPerBlock1: 32,
    blocksGroup2: 0,
    dataPerBlock2: 0,
    alignmentCenters: [6, 26],
    remainderBits: 7,
  },
  {
    version: 5,
    size: 37,
    dataCodewords: 86,
    eccPerBlock: 24,
    blocksGroup1: 2,
    dataPerBlock1: 43,
    blocksGroup2: 0,
    dataPerBlock2: 0,
    alignmentCenters: [6, 30],
    remainderBits: 7,
  },
  {
    version: 6,
    size: 41,
    dataCodewords: 108,
    eccPerBlock: 16,
    blocksGroup1: 4,
    dataPerBlock1: 27,
    blocksGroup2: 0,
    dataPerBlock2: 0,
    alignmentCenters: [6, 34],
    remainderBits: 7,
  },
];

// 15-bit format info (ECC Level M = 00, masks 0..7), pre-masked with 0x5412 per ISO 18004 Table C.1
const FORMAT_INFO_M: readonly number[] = [
  0x5412, // mask 0 (wait: verify exact BCH(15,5) format bits!)
  0x5125, // mask 1
  0x5e7c, // mask 2
  0x5b4b, // mask 3
  0x45f9, // mask 4
  0x40ce, // mask 5
  0x4f97, // mask 6
  0x4aa0, // mask 7
];

function computeFormatBitsM(mask: number): number {
  // Data bits: EC level M = 0b00, mask = 3-bit value -> 5-bit format value
  const data = (0b00 << 3) | (mask & 0x7);
  let rem = data << 10;
  const poly = 0x537;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >> bit) & 1) {
      rem ^= poly << (bit - 10);
    }
  }
  const raw = ((data << 10) | rem) ^ 0x5412;
  return raw;
}

function encodeDataCodewords(bytes: Uint8Array, dataCapacity: number): Uint8Array {
  const totalBits = dataCapacity * 8;
  const bits: number[] = [];
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  // Mode: Byte (0100), Character count indicator (8 bits for versions 1-9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }
  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, totalBits - bits.length);
  pushBits(0, terminatorLen);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }
  // Convert to bytes and pad with alternating 0xEC, 0x11
  const out = new Uint8Array(dataCapacity);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let b = 0;
    for (let bit = 0; bit < 8; bit++) {
      b = (b << 1) | bits[i * 8 + bit];
    }
    out[i] = b;
  }
  let padToggle = 0;
  for (let i = byteCount; i < dataCapacity; i++) {
    out[i] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return out;
}

function interleaveBlocks(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const blocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.blocksGroup1; i++) {
    const slice = data.slice(offset, offset + spec.dataPerBlock1);
    offset += spec.dataPerBlock1;
    blocks.push(slice);
    eccBlocks.push(computeEcc(slice, spec.eccPerBlock));
  }
  for (let i = 0; i < spec.blocksGroup2; i++) {
    const slice = data.slice(offset, offset + spec.dataPerBlock2);
    offset += spec.dataPerBlock2;
    blocks.push(slice);
    eccBlocks.push(computeEcc(slice, spec.eccPerBlock));
  }

  const maxDataLen = Math.max(spec.dataPerBlock1, spec.dataPerBlock2);
  const totalOut = data.length + (spec.blocksGroup1 + spec.blocksGroup2) * spec.eccPerBlock;
  const interleaved = new Uint8Array(totalOut);
  let idx = 0;

  for (let col = 0; col < maxDataLen; col++) {
    for (const block of blocks) {
      if (col < block.length) {
        interleaved[idx++] = block[col];
      }
    }
  }
  for (let col = 0; col < spec.eccPerBlock; col++) {
    for (const ecc of eccBlocks) {
      interleaved[idx++] = ecc[col];
    }
  }

  return interleaved;
}

function createMatrix(size: number): {
  modules: Uint8Array;
  isFunction: Uint8Array;
} {
  return {
    modules: new Uint8Array(size * size),
    isFunction: new Uint8Array(size * size),
  };
}

function setModule(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  x: number,
  y: number,
  dark: boolean,
  markFunction = true
) {
  const idx = y * size + x;
  modules[idx] = dark ? 1 : 0;
  if (markFunction) {
    isFunction[idx] = 1;
  }
}

function drawFinderPattern(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  cx: number,
  cy: number
) {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || x >= size || y < 0 || y >= size) continue;
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const dark = dist !== 2 && dist !== 4;
      setModule(modules, isFunction, size, x, y, dark, true);
    }
  }
}

function drawAlignmentPattern(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  cx: number,
  cy: number
) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setModule(modules, isFunction, size, cx + dx, cy + dy, dist !== 1, true);
    }
  }
}

function drawFunctionPatterns(
  modules: Uint8Array,
  isFunction: Uint8Array,
  spec: QrVersionSpec
) {
  const size = spec.size;

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setModule(modules, isFunction, size, 6, i, i % 2 === 0, true);
    setModule(modules, isFunction, size, i, 6, i % 2 === 0, true);
  }

  // Three finder patterns + 1-module white separators
  drawFinderPattern(modules, isFunction, size, 3, 3);
  drawFinderPattern(modules, isFunction, size, size - 4, 3);
  drawFinderPattern(modules, isFunction, size, 3, size - 4);

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      drawAlignmentPattern(modules, isFunction, size, centers[i], centers[j]);
    }
  }

  // Reserve format information zones (all 15-bit positions + dark module)
  for (let i = 0; i < 8; i++) {
    setModule(modules, isFunction, size, 8, i, false, true);
    setModule(modules, isFunction, size, i, 8, false, true);
    setModule(modules, isFunction, size, size - 1 - i, 8, false, true);
    setModule(modules, isFunction, size, 8, size - 1 - i, false, true);
  }
  setModule(modules, isFunction, size, 8, 8, false, true);
  setModule(modules, isFunction, size, 8, size - 8, true, true); // Dark module
}

function drawFormatBits(modules: Uint8Array, size: number, mask: number) {
  const bits = computeFormatBitsM(mask);
  for (let i = 0; i <= 5; i++) {
    modules[i * size + 8] = (bits >> i) & 1;
  }
  modules[7 * size + 8] = (bits >> 6) & 1;
  modules[8 * size + 8] = (bits >> 7) & 1;
  modules[8 * size + 7] = (bits >> 8) & 1;
  for (let i = 9; i < 15; i++) {
    modules[8 * size + (14 - i)] = (bits >> i) & 1;
  }

  for (let i = 0; i < 8; i++) {
    modules[8 * size + (size - 1 - i)] = (bits >> i) & 1;
  }
  for (let i = 8; i < 15; i++) {
    modules[(size - 15 + i) * size + 8] = (bits >> i) & 1;
  }
  modules[(size - 8) * size + 8] = 1; // Dark module
}

function drawCodewords(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  allCodewords: Uint8Array
) {
  let bitIdx = 0;
  const totalBits = allCodewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y * size + x] && bitIdx < totalBits) {
          const byteVal = allCodewords[bitIdx >>> 3];
          const bit = (byteVal >>> (7 - (bitIdx & 7))) & 1;
          modules[y * size + x] = bit;
          bitIdx++;
        }
      }
    }
  }
}

function applyMask(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  mask: number
): Uint8Array {
  const out = new Uint8Array(modules);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = y * size + x;
      if (isFunction[idx]) continue;
      let invert = false;
      switch (mask) {
        case 0:
          invert = (x + y) % 2 === 0;
          break;
        case 1:
          invert = y % 2 === 0;
          break;
        case 2:
          invert = x % 3 === 0;
          break;
        case 3:
          invert = (x + y) % 3 === 0;
          break;
        case 4:
          invert = (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
          break;
        case 5:
          invert = ((x * y) % 2) + ((x * y) % 3) === 0;
          break;
        case 6:
          invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
          break;
        case 7:
          invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
          break;
      }
      if (invert) {
        out[idx] ^= 1;
      }
    }
  }
  return out;
}

function computePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;
  // Rule 1: 5+ adjacent same-color modules in row/col
  for (let y = 0; y < size; y++) {
    let runColor = modules[y * size];
    let runLen = 1;
    for (let x = 1; x < size; x++) {
      const c = modules[y * size + x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let x = 0; x < size; x++) {
    let runColor = modules[x];
    let runLen = 1;
    for (let y = 1; y < size; y++) {
      const c = modules[y * size + x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y * size + x];
      if (
        c === modules[y * size + x + 1] &&
        c === modules[(y + 1) * size + x] &&
        c === modules[(y + 1) * size + x + 1]
      ) {
        penalty += 3;
      }
    }
  }
  // Rule 4: dark module ratio balance
  let darkCount = 0;
  for (let i = 0; i < modules.length; i++) {
    if (modules[i]) darkCount++;
  }
  const percent = (darkCount * 100) / (size * size);
  const prev5 = Math.abs(Math.floor(percent / 5) * 5 - 50) / 5;
  const next5 = Math.abs(Math.ceil(percent / 5) * 5 - 50) / 5;
  penalty += Math.min(prev5, next5) * 10;
  return penalty;
}

export interface QrCodeMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

export function generateQrCodeMatrix(text: string): QrCodeMatrix {
  const bytes = new TextEncoder().encode(text);
  // Need 4 + 8 + bytes.length * 8 bits <= dataCodewords * 8
  const spec = VERSION_SPECS.find((candidate) => bytes.length + 2 <= candidate.dataCodewords);
  if (!spec) {
    throw new Error('QR payload exceeds supported version capacity.');
  }

  const data = encodeDataCodewords(bytes, spec.dataCodewords);
  const allCodewords = interleaveBlocks(data, spec);

  const { modules: baseModules, isFunction } = createMatrix(spec.size);
  drawFunctionPatterns(baseModules, isFunction, spec);
  drawCodewords(baseModules, isFunction, spec.size, allCodewords);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < FORMAT_INFO_M.length; mask++) {
    const candidate = applyMask(baseModules, isFunction, spec.size, mask);
    drawFormatBits(candidate, spec.size, mask);
    const penalty = computePenalty(candidate, spec.size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  void bestMask;

  const grid: boolean[][] = [];
  for (let y = 0; y < spec.size; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < spec.size; x++) {
      row.push(bestModules[y * spec.size + x] === 1);
    }
    grid.push(row);
  }

  return {
    version: spec.version,
    size: spec.size,
    modules: grid,
  };
}

export function renderQrCodeSvgPath(matrix: QrCodeMatrix, quietZone = 4): {
  viewBoxSize: number;
  pathData: string;
} {
  const total = matrix.size + quietZone * 2;
  const segments: string[] = [];
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (matrix.modules[y][x]) {
        segments.push(`M${x + quietZone},${y + quietZone}h1v1h-1z`);
      }
    }
  }
  return {
    viewBoxSize: total,
    pathData: segments.join(''),
  };
}

export function renderQrCodeRgbaBuffer(
  matrix: QrCodeMatrix,
  scale = 6,
  quietZone = 4
): { width: number; height: number; data: Uint8ClampedArray } {
  const modulesWithMargin = matrix.size + quietZone * 2;
  const width = modulesWithMargin * scale;
  const height = width;
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);

  for (let my = 0; my < matrix.size; my++) {
    for (let mx = 0; mx < matrix.size; mx++) {
      if (!matrix.modules[my][mx]) continue;
      const startX = (mx + quietZone) * scale;
      const startY = (my + quietZone) * scale;
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const idx = ((startY + py) * width + (startX + px)) * 4;
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
          data[idx + 3] = 255;
        }
      }
    }
  }
  return { width, height, data };
}
