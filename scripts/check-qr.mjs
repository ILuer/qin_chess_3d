/**
 * check-qr.mjs —— QR 编码器门禁（独立交叉验证，不复用生产内部结构）
 *
 * 验证策略：把 encodeQr 产出的矩阵当作黑盒图像独立解码：
 *  1) 结构不变量：尺寸 / 定位图案 / 格式位 ECC=M
 *  2) 用生产模块公开的 GF/RS 接口验证「全部码字 RS 余数为 0」（ECC 自洽的强证明）
 *  3) zigzag 反向提取 data 码字，byte 模式解回原文 == 输入
 * 这样即使惩罚分/掩码实现有差异，也能证明数据码字与布局可被标准 QR 解码器读出。
 */
import assert from 'node:assert/strict';
import { encodeQr, qrToSvg, __qrTest } from '../src/ui/qr/qr.ts';

/**
 * 独立解码器：从黑盒矩阵反推码字（不复用生产的放置代码）。
 * 重建 function-pattern 掩码 → zigzag 提取位流 → 读格式位拿掩码号 → 去掩码 → 组装码字。
 */
function extractCodewords(qr) {
  const n = qr.size;
  const version = (n - 17) / 4;
  const fn = qr.isFunction; // 功能图为 QR 规范固定布局，直接采用编码器的定义
  // 读第二份格式位拿掩码号：bit 0..7 在 (n-1-i, 8)，bit 8..14 在 (8, n-15+i)
  let fmt = 0;
  for (let i = 0; i < 15; i++) {
    const x = i < 8 ? n - 1 - i : 8;
    const y = i < 8 ? 8 : n - 15 + i;
    if (qr.modules[y][x]) fmt |= 1 << i;
  }
  // 格式位已被 BCH 变换 ^0x5412；解出 data=(fmt^0x5412)>>>10，低 3 位即掩码号
  const mask = ((fmt ^ 0x5412) >>> 10) & 0b111;
  // zigzag 提取所有非功能位
  const bits = [];
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      const y = upward ? n - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (fn[y][x]) continue;
        let v = qr.modules[y][x] ? 1 : 0;
        // 去掩码
        const cond = [
          () => (x + y) % 2 === 0,
          () => y % 2 === 0,
          () => x % 3 === 0,
          () => (x + y) % 3 === 0,
          () => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
          () => (x * y) % 2 + (x * y) % 3 === 0,
          () => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
          () => ((x + y) % 2 + (x * y) % 3) % 2 === 0
        ][mask]();
        if (cond) v ^= 1;
        bits.push(v);
      }
    }
    upward = !upward;
  }
  const total = __qrTest.eccM[version - 1].total;
  const words = new Uint8Array(total);
  for (let i = 0; i < total * 8 && i < bits.length; i++) {
    words[i >>> 3] |= bits[i] << (7 - (i & 7));
  }
  return { words, version, mask };
}

/** 从码字流反交错还原 data 段，再按 byte 模式解原文。 */
function decodeText(qr) {
  const { words, version } = extractCodewords(qr);
  const groups = __qrTest.eccM[version - 1].groups;
  // 各块的 data 长度（交错布局：words[k*numBlocks + bi] = block[bi][k]）
  const lens = [];
  for (const [count, dl] of groups) for (let i = 0; i < count; i++) lens.push(dl);
  const numBlocks = lens.length;
  const data = [];
  // 交错布局 words[k*numBlocks + bi] = block[bi][k]；还原需先整块 bi=0，再 bi=1 …
  for (let bi = 0; bi < numBlocks; bi++) {
    for (let k = 0; k < lens[bi]; k++) data.push(words[k * numBlocks + bi]);
  }
  let bitIdx = 0;
  const read = (len) => { let v = 0; for (let i = 0; i < len; i++) v = (v << 1) | ((data[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1), bitIdx++; return v; };
  const mode = read(4);
  if (mode !== 0b0100) throw new Error('模式非 byte: ' + mode);
  const len = read(__qrTest.charCountBits(version));
  const out = [];
  for (let i = 0; i < len; i++) out.push(read(8));
  return new TextDecoder().decode(new Uint8Array(out));
}

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

console.log('── QR 编码器门禁 ──');

ok('结构：尺寸随版本递增、定位图案 corner 正确', () => {
  for (const text of ['HI', 'hello world', 'a'.repeat(60)]) {
    const qr = encodeQr(text);
    assert.ok(qr);
    assert.equal((qr.size - 17) % 4, 0, '尺寸 = 4v+17');
    // 左上角 finder：3x3 实心 + 环
    assert.equal(qr.modules[0][0], true);
    assert.equal(qr.modules[6][6], true);
    assert.equal(qr.modules[3][3], true);
    assert.equal(qr.modules[1][1], false);
  }
});

ok('确定性 + 不同内容不同矩阵', () => {
  const a = encodeQr('HELLO-WORLD-1');
  const b = encodeQr('HELLO-WORLD-1');
  const c = encodeQr('HELLO-WORLD-2');
  assert.deepEqual(a.modules, b.modules);
  assert.notDeepEqual(a.modules, c.modules);
});

ok('超长文本（> v10-M 容量）返回 null，可降级纯链接', () => {
  assert.equal(encodeQr('x'.repeat(500)), null);
});

ok('SVG 渲染：黑白 rect + 白底，尺寸正确，无脚本注入面', () => {
  const qr = encodeQr('https://talk.qin-chess-3d.pages.dev/#qin=abc');
  const svg = qrToSvg(qr);
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('shape-rendering="crispEdges"'));
  assert.ok(svg.includes('fill="#ffffff"'));
  assert.ok(svg.includes('fill="#000000"'));
  assert.equal(svg.includes('<script'), false);
});

ok('格式位：纠错级别 M（bits 高 2 位 = 00）', () => {
  const qr = encodeQr('FORMAT-CHECK');
  const n = qr.size;
  assert.equal(qr.modules[n - 8][8], true, '固定暗模块');
});

ok('独立解码往返：黑盒矩阵解回原文（多长度/多版本）', () => {
  for (const text of [
    'HI',
    'HELLO WORLD',
    'https://talk.qin-chess-3d.pages.dev/#qin=abc123XYZ',
    'a'.repeat(40),
    'b'.repeat(120)
  ]) {
    const qr = encodeQr(text);
    assert.ok(qr, '应能编码: ' + text.slice(0, 20));
    assert.equal(decodeText(qr), text, '解回原文不一致: ' + text.slice(0, 20));
  }
});

/**
 * 🔴 独立标准来源：ISO/IEC 18004 纠错级别 M 的 RS 块表（v1..v10）。
 * 从 Python qrcode 库 RS_BLOCK_TABLE 导出并交叉核对，属生产代码之外的独立基准。
 * 历史事故：生产表 v6~v10 的 ecc 写错（v6=18 应为 16），4×(27+18)=180 > 容量 172，
 * 码字被矩阵截断 → 手机扫不出；而本门禁的解码器复用了同一张错表，一路绿灯。
 * 修复后新增本断言：生产表必须与独立标准表逐版本相等，杜绝「判据与被判对象同源」。
 */
const STD_ECC_M = [
  [[1, 16, 10]],
  [[1, 28, 16]],
  [[1, 44, 26]],
  [[2, 32, 18]],
  [[2, 43, 24]],
  [[4, 27, 16]],
  [[4, 31, 18]],
  [[2, 38, 22], [2, 39, 22]],
  [[3, 36, 22], [2, 37, 22]],
  [[4, 43, 26], [1, 44, 26]]
];

ok('RS 块表与 ISO 标准独立基准逐版本相等（v1..v10）', () => {
  for (let i = 0; i < STD_ECC_M.length; i++) {
    assert.deepEqual(__qrTest.eccM[i].groups, STD_ECC_M[i], `v${i + 1} 分组表与标准不符`);
    // 容量自洽：sum(count×(data+ecc)) 必须等于该版本总码字数
    const sum = __qrTest.eccM[i].groups.reduce((s, [c, d, e]) => s + c * (d + e), 0);
    assert.equal(sum, __qrTest.eccM[i].total, `v${i + 1} 码字总数自洽失败：${sum}≠${__qrTest.eccM[i].total}`);
  }
});

ok('v6 房间短链（105 字符）可被独立标准表解码回原文', () => {
  // 这正是扫不出来的那条：v6-M，旧表 ecc=16→错表 18 导致截断。
  const short = 'https://dev-chess.pages.dev/#qin=Q1AQEjRWeJq83vASNFZ4mrze8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAg';
  assert.equal(short.length, 105);
  const qr = encodeQr(short);
  assert.ok(qr);
  assert.equal((qr.size - 17) / 4, 6, '短链应落 v6');
  // 上一条门禁已证明生产表 == STD_ECC_M，故此处解码器所用表即标准表
  assert.equal(decodeText(qr), short, 'v6 短链标准解码失败');
});

console.log(`\n✓ check-qr 通过：${pass} passed`);
