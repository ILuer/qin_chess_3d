/**
 * qr.ts —— 最小 QR Code 生成器（Byte 模式，纠错 M，版本 1–10）
 *
 * 用途：把房间链接渲染成二维码供手机互扫。零第三方运行时依赖、纯逻辑，
 * 输出布尔矩阵由 UI 层渲染为 SVG（textContent/属性写入，禁 innerHTML）。
 *
 * 算法：ISO/IEC 18004 QR Model 2。实现参考 Nayuki QR Code generator（MIT）的矩阵排布思路，
 * 以 byte 模式 + Reed-Solomon 纠错 + 固定掩码择优写成自包含版本。
 * 仅支持 byte 模式（房间链接为 ASCII base64url + URL，恰好适用），容量足够（v10-M ≈ 213 字节）。
 */

/**
 * 每个版本 (1..10) 在纠错级别 M 下的 RS 块结构：总码字数、分组 [组数, 每组数据码字, 每组纠错码字]。
 * 🔴 数值来自 ISO/IEC 18004 标准表（已用 Python qrcode 库 RS_BLOCK_TABLE 交叉核对）。
 * 历史事故：v6~v10 的 ecc 曾写错（如 v6=18 应为 16），导致 4×(27+18)=180 > 版本容量 172，
 * 码字被矩阵截断、标准扫码器解不出——而 test 解码器复用本表，同源判据一路绿灯。
 * 纪律：任何版本改动必须满足 sum(count×(data+ecc)) === total，且独立基准可解码。
 */
const ECC_M: Array<{ total: number; groups: Array<[number, number, number]> }> = [
  { total: 26, groups: [[1, 16, 10]] },
  { total: 44, groups: [[1, 28, 16]] },
  { total: 70, groups: [[1, 44, 26]] },
  { total: 100, groups: [[2, 32, 18]] },
  { total: 134, groups: [[2, 43, 24]] },
  { total: 172, groups: [[4, 27, 16]] },
  { total: 196, groups: [[4, 31, 18]] },
  { total: 242, groups: [[2, 38, 22], [2, 39, 22]] },
  { total: 292, groups: [[3, 36, 22], [2, 37, 22]] },
  { total: 346, groups: [[4, 43, 26], [1, 44, 26]] }
];
/** 字符计数指示位宽（byte 模式）：版本 1–9 为 8 bit，10–26 为 16 bit。 */
function charCountBits(version: number): number { return version <= 9 ? 8 : 16; }
/** 版本信息位（BCH(18,6)），仅版本 ≥ 7 需要。 */
function versionBits(version: number): number {
  if (version < 7) return 0;
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

// —— GF(256) 算术：本原多项式 0x11D ——

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(function initGf(): void {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
})();
function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[(LOG[a] ?? 0) + (LOG[b] ?? 0)]!;
}
/** Reed-Solomon 生成多项式（degree = degree）。 */
function rsDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = gfMul(root, 2);
  }
  return result;
}
/** 计算 data 的 ECC 码字。 */
function rsRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ result[0]!;
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < result.length; i++) result[i]! ^= gfMul(divisor[i]!, factor);
  }
  return result;
}

/** 把字节串编码为纠错后的数据码字序列（按 blocks 交错）。 */
function addEcc(data: Uint8Array, groups: Array<[number, number, number]>): Uint8Array {
  const blocks: { data: Uint8Array; ecc: Uint8Array }[] = [];
  let offset = 0;
  for (const [count, dataLen, eccLen] of groups) {
    for (let i = 0; i < count; i++) {
      const chunk = data.subarray(offset, offset + dataLen);
      offset += dataLen;
      blocks.push({ data: chunk, ecc: rsRemainder(chunk, rsDivisor(eccLen)) });
    }
  }
  const maxData = Math.max(...blocks.map(b => b.data.length));
  const maxEcc = Math.max(...blocks.map(b => b.ecc.length));
  const out: number[] = [];
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]!);
  for (let i = 0; i < maxEcc; i++) for (const b of blocks) if (i < b.ecc.length) out.push(b.ecc[i]!);
  return new Uint8Array(out);
}

/** data 码字数（不含 ECC）：各块 count×dataLen 之和；这才是可放用户数据的容量。 */
function dataCapacity(version: number): number {
  return ECC_M[version - 1]!.groups.reduce((sum, [count, dataLen]) => sum + count * dataLen, 0);
}

/** 选最小可容纳 version（byte 模式，M 级，含模式4bit + 计数位）。 */
function chooseVersion(byteLen: number): number | null {
  for (let v = 1; v <= ECC_M.length; v++) {
    const capacityBits = dataCapacity(v) * 8;
    const need = 4 + charCountBits(v) + byteLen * 8;
    if (need <= capacityBits) return v;
  }
  return null;
}

/** 生成数据比特流（含终止符 + 补齐到字节 + pad 0xEC/0x11 交错）。 */
function makeDataBytes(text: string, version: number): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const capacity = dataCapacity(version);
  const bits: number[] = [];
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // byte 模式
  pushBits(bytes.length, charCountBits(version));
  for (const b of bytes) pushBits(b, 8);
  // 终止符最多 4 bit
  for (let i = 0; i < 4 && bits.length < capacity * 8; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]!;
    data.push(v);
  }
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
  return new Uint8Array(data);
}

/** 对齐图案中心坐标（QR 规范固定算法；测试解码器须用同一组位置）。 */
function alignPos(version: number, size: number): number[] {
  if (version === 1) return [];
  const n = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (2 * n - 2) / 2) * 2;
  const pos: number[] = [6];
  for (let i = 0; i < n - 1; i++) pos.push(size - 7 - i * step);
  return pos.reverse();
}

export interface QrMatrix {
  size: number;
  /** modules[y][x] === true 表示黑块。 */
  modules: boolean[][];
  /** 功能图形位置（定位/计时/对齐/格式/版本位）；测试解码器据此跳过，UI 渲染忽略。 */
  isFunction: boolean[][];
}

/** 仅用于自检/测试：导出固定版本参数表与 GF/RS 工具，便于外部做 RS 余数校验。 */
export const __qrTest = {
  eccM: ECC_M,
  gfMul,
  rsDivisor,
  rsRemainder,
  charCountBits,
  chooseVersion,
  makeDataBytes,
  addEcc,
  alignPos
};

/** 把文本编码成 QR 矩阵；过长返回 null（调用方可降级为纯链接）。 */
export function encodeQr(text: string): QrMatrix | null {
  const textBytes = new TextEncoder().encode(text).length;
  const version = chooseVersion(textBytes);
  if (version === null) return null;
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const setF = (x: number, y: number, v: boolean): void => {
    if (x >= 0 && x < size && y >= 0 && y < size) { modules[y]![x] = v; isFunction[y]![x] = true; }
  };

  // 定位图案 + 分隔
  const finder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      setF(cx + dx, cy + dy, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  // 计时图案
  for (let i = 8; i < size - 8; i++) {
    setF(i, 6, i % 2 === 0);
    setF(6, i, i % 2 === 0);
  }
  // 对齐图案
  const ap = alignPos(version, size);
  for (const cy of ap) for (const cx of ap) {
    if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      setF(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  // 暗模块
  setF(8, size - 8, true);
  // 版本信息
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setF(a, b, bit);
      setF(b, a, bit);
    }
  }

  // 🔴 预留格式位区域为功能格：否则数据位会被写进格式位格子、随后被格式位覆盖 → 数据损坏。
  for (let i = 0; i <= 8; i++) { setF(8, i, false); setF(i, 8, false); }
  for (let i = 0; i < 8; i++) setF(size - 1 - i, 8, false);
  for (let i = 0; i < 9; i++) setF(8, size - 1 - i, false);
  setF(8, size - 8, false);

  // 放数据码字（含 ECC），按 zig-zag 跳过功能图形
  const codewords = addEcc(makeDataBytes(text, version), ECC_M[version - 1]!.groups);
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // 跳过垂直计时列
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (isFunction[y]![x]) continue;
        let bit = false;
        if (bitIdx < codewords.length * 8) {
          bit = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) !== 0;
          bitIdx++;
        }
        modules[y]![x] = bit;
      }
    }
    upward = !upward;
  }

  // 选最佳掩码（8 种，取惩罚分最低）——用临时矩阵逐条评估
  let bestMask = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(modules, isFunction, mask);
    const penalty = penaltyScore(modules);
    if (penalty < bestPenalty) { bestPenalty = penalty; bestMask = mask; }
    applyMask(modules, isFunction, mask); // 还原
  }
  applyMask(modules, isFunction, bestMask);

  // 写格式信息（纠错级别 M = 0b00）与掩码号，严格按 ISO 布局
  const fmt = formatBits(bestMask);
  for (let i = 0; i < 15; i++) {
    const bit = ((fmt >>> i) & 1) !== 0;
    // 第一份：bit 0..5 竖放 x=8,y=0..5；bit6 (8,7)；bit7 (8,8)；bit8 (7,8)；bit9..14 横放 (14-i,8)
    let x1: number, y1: number;
    if (i <= 5) { x1 = 8; y1 = i; }
    else if (i === 6) { x1 = 8; y1 = 7; }
    else if (i === 7) { x1 = 8; y1 = 8; }
    else if (i === 8) { x1 = 7; y1 = 8; }
    else { x1 = 14 - i; y1 = 8; }
    modules[y1]![x1] = bit;
    // 第二份：bit 0..7 横放 (size-1-i,8)；bit 8..14 竖放 (8,size-15+i)
    let x2: number, y2: number;
    if (i < 8) { x2 = size - 1 - i; y2 = 8; }
    else { x2 = 8; y2 = size - 15 + i; }
    modules[y2]![x2] = bit;
  }
  modules[size - 8]![8] = true; // 固定暗模块
  return { size, modules, isFunction };
}

function maskCondition(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return (x * y) % 2 + (x * y) % 3 === 0;
    case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
    default: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
  }
}
function applyMask(m: boolean[][], fn: boolean[][], mask: number): void {
  const size = m.length;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (!fn[y]![x] && maskCondition(mask, x, y)) m[y]![x] = !m[y]![x];
  }
}
function formatBits(mask: number): number {
  let data = (0 << 3) | mask; // ECC level M = 0
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}
function penaltyScore(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  // 规则1：连续同色 ≥5
  for (let i = 0; i < size; i++) {
    let run = 0, prev = false;
    for (let j = 0; j < size; j++) { score += runCount(m, i, j, prev, run, false); run = currentRun(m, i, j, prev, run, false); prev = m[j]![i]!; }
    run = 0; prev = false;
    for (let j = 0; j < size; j++) { score += runCount(m, j, i, prev, run, true); run = currentRun(m, j, i, prev, run, true); prev = m[i]![j]!; }
  }
  // 规则2：2x2 同色
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
    const v = m[y]![x];
    if (v === m[y]![x + 1] && v === m[y + 1]![x] && v === m[y + 1]![x + 1]) score += 3;
  }
  // 规则3：类似 finder 图案 1:1:3:1:1
  for (let y = 0; y < size; y++) for (let x = 0; x < size - 10; x++) {
    if (isFinderLike(m[y]!, x)) score += 40;
  }
  for (let x = 0; x < size; x++) for (let y = 0; y < size - 10; y++) {
    const col: boolean[] = [];
    for (let i = 0; i < size; i++) col.push(m[i]![x]!);
    if (isFinderLike(col, y)) score += 40;
  }
  // 规则4：黑白比例偏离 50%
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (m[y]![x]) dark++;
  score += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  return score;
}
function runCount(m: boolean[][], a: number, b: number, prev: boolean, run: number, horiz: boolean): number {
  const v = horiz ? m[a]![b]! : m[b]![a]!;
  return v === prev && run === 5 ? 3 : (v === prev && run > 5 ? 1 : 0);
}
function currentRun(m: boolean[][], a: number, b: number, prev: boolean, run: number, horiz: boolean): number {
  const v = horiz ? m[a]![b]! : m[b]![a]!;
  return v === prev ? run + 1 : 1;
}
function isFinderLike(line: boolean[], start: number): boolean {
  const pat = [true, false, true, true, true, false, true];
  for (let i = 0; i < 7; i++) if (line[start + i] !== pat[i]) return false;
  // 前后各 4 白
  for (let i = 1; i <= 4; i++) {
    if (start - i >= 0 && line[start - i]) return false;
    if (start + 6 + i < line.length && line[start + 6 + i]) return false;
  }
  return true;
}

/** 把矩阵渲染为 SVG 字符串（供 UI innerHTML 之外的安全插入点使用；UI 亦可用 DOM 逐格建）。 */
export function qrToSvg(qr: QrMatrix, border = 4, cellPx = 4): string {
  const n = qr.size + border * 2;
  const px = n * cellPx;
  const parts: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges">`];
  parts.push(`<rect width="${n}" height="${n}" fill="#ffffff"/>`);
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) {
    if (qr.modules[y]![x]) parts.push(`<rect x="${x + border}" y="${y + border}" width="1" height="1" fill="#000000"/>`);
  }
  parts.push('</svg>');
  return parts.join('');
}
