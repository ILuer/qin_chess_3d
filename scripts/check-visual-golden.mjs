#!/usr/bin/env node
/**
 * check-visual-golden.mjs —— 视觉 golden 工具与基线门禁（纯逻辑，不需要浏览器）
 *
 * 背景：G6 剩余「视觉 golden」= scripts/visual-golden.mjs（在线 GPU 截图 → 降采样基线 → 逐像素比对）。
 * 真正的截图比对要浏览器（人工/计划触发，不进本门禁）；本门禁守**工具本身与基线资产**不腐化：
 *   1) PNG 编码/解码往返（encodePngRgb → decodePng 逐像素一致；RGBA 也转 RGB 正确）；
 *   2) 降采样（2×2 均值）数值正确、非整倍尺寸抛错；
 *   3) 比对函数：同图 → 全 0 且在阈值内；局部变暗 / 整体偏色 / 换成空白图必须超阈（注入负样本）；
 *   4) 阈值自洽：全部 > 0；与 manifest 里登记的阈值一致（防止改了代码忘了重建基线清单）；
 *   5) 基线资产：manifest 列出的镜头与 SHOTS 一一对应、PNG 可解码、尺寸 == 视口/降采样、非纯色；
 *   6) 镜头剧本：名字唯一、pump 为正整数、至少含象棋初始 / 象棋走子 / 陷棋 三张。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  BASELINE_DIR, MANIFEST_PATH, DOWNSCALE, VIEWPORT, THRESHOLDS, SHOTS,
  encodePngRgb, decodePng, toRgb, downscaleRgb, compareRgb, withinThresholds
} from './visual-golden.mjs';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

/** 造一张带纹理的合成图（w×h RGB）：渐变 + 一块方块，避免纯色 */
function synthRgb(w, h, seed = 1) {
  const data = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      data[i] = (x * 7 + y * 3 + seed * 13) & 255;
      data[i + 1] = (x * 2 + y * 11 + seed * 29) & 255;
      data[i + 2] = (x * 5 + y * 5 + seed * 7) & 255;
    }
  }
  return { width: w, height: h, data };
}

function meanStd(rgb) {
  const n = rgb.width * rgb.height;
  let s = 0, s2 = 0;
  for (let i = 0; i < n; i++) {
    const v = (rgb.data[i * 3] + rgb.data[i * 3 + 1] + rgb.data[i * 3 + 2]) / 3;
    s += v; s2 += v * v;
  }
  const m = s / n;
  return { mean: m, std: Math.sqrt(Math.max(0, s2 / n - m * m)) };
}

ok('PNG 编解码往返（RGB）：encodePngRgb → decodePng 逐像素一致', () => {
  const rgb = synthRgb(24, 16, 3);
  const back = toRgb(decodePng(encodePngRgb(rgb)));
  assert.equal(back.width, 24); assert.equal(back.height, 16);
  assert.ok(back.data.equals(rgb.data), '往返后像素必须一致');
});

ok('降采样（2×2 均值）数值正确；非整倍尺寸抛错', () => {
  // 4×4 图：左上 2×2 全 100，其余全 200 → 降采样 2×2 后第一像素 100，其余 200
  const data = Buffer.alloc(4 * 4 * 3);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    const i = (y * 4 + x) * 3;
    const v = (x < 2 && y < 2) ? 100 : 200;
    data[i] = v; data[i + 1] = v; data[i + 2] = v;
  }
  const small = downscaleRgb({ width: 4, height: 4, data }, 2);
  assert.equal(small.width, 2); assert.equal(small.height, 2);
  assert.equal(small.data[0], 100, '左上块均值');
  assert.equal(small.data[3], 200, '右上块均值');
  assert.throws(() => downscaleRgb({ width: 5, height: 4, data: Buffer.alloc(60) }, 2), /无法整除/);
});

ok('比对函数：同图 → 全 0 且通过阈值', () => {
  const a = synthRgb(64, 36, 5);
  const m = compareRgb(a, { ...a, data: Buffer.from(a.data) });
  assert.equal(m.meanAbs, 0); assert.equal(m.pctOver24, 0); assert.equal(m.blockMean, 0);
  assert.equal(withinThresholds(m), true);
});

ok('比对函数：局部 16×16 块变暗 30 必须超阈（blockMean/pctOver24 抓得住小面积回归）', () => {
  const a = synthRgb(64, 36, 5);
  const b = { ...a, data: Buffer.from(a.data) };
  for (let y = 8; y < 24; y++) for (let x = 16; x < 32; x++) {
    const i = (y * 64 + x) * 3;
    b.data[i] = Math.max(0, b.data[i] - 30);
    b.data[i + 1] = Math.max(0, b.data[i + 1] - 30);
    b.data[i + 2] = Math.max(0, b.data[i + 2] - 30);
  }
  const m = compareRgb(a, b);
  assert.ok(m.blockMean > THRESHOLDS.blockMean, `blockMean 须超阈（实得 ${m.blockMean}）`);
  assert.equal(withinThresholds(m), false, '局部变暗必须判红');
});

okNeg('负样本：整体偏色（全图 +6）必须超阈（meanAbs 抓得住全局回归）', () => {
  const a = synthRgb(64, 36, 7);
  const b = { ...a, data: Buffer.from(a.data) };
  for (let i = 0; i < b.data.length; i++) b.data[i] = Math.min(255, b.data[i] + 6);
  const m = compareRgb(a, b);
  assert.ok(m.meanAbs > THRESHOLDS.meanAbs, `meanAbs 须超阈（实得 ${m.meanAbs}）`);
  assert.equal(withinThresholds(m), false, '整体偏色必须判红');
});

okNeg('负样本：把画面换成纯色/空白图必须超阈（防「空白截图也能过」）', () => {
  const a = synthRgb(64, 36, 9);
  const black = { width: 64, height: 36, data: Buffer.alloc(64 * 36 * 3) };
  const m = compareRgb(a, black);
  assert.equal(withinThresholds(m), false);
  assert.ok(m.pctOver24 > 1, '大面积变更必须显著超 pctOver24');
});

okNeg('负样本：尺寸不一致的比对必须抛错（防悄悄比错区域）', () => {
  assert.throws(() => compareRgb(synthRgb(8, 8, 1), synthRgb(8, 9, 1)), /尺寸不一致/);
});

ok('阈值自洽：全部 > 0，且与 manifest 登记一致（防改阈值不重建清单）', () => {
  for (const k of ['meanAbs', 'pctOver24', 'blockMean']) {
    assert.ok(Number.isFinite(THRESHOLDS[k]) && THRESHOLDS[k] > 0, `阈值 ${k} 须为正数`);
  }
  assert.ok(THRESHOLDS.meanAbs <= 1, 'meanAbs 阈值过宽（>1）会放过明显视觉回归');
  assert.ok(THRESHOLDS.blockMean <= 5, 'blockMean 阈值过宽（>5）会放过局部回归');
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.deepEqual(manifest.thresholds, THRESHOLDS, 'manifest 阈值须与代码 THRESHOLDS 一致（重建基线：--update）');
  assert.deepEqual(manifest.viewport, VIEWPORT, 'manifest 视口须与代码一致');
  assert.equal(manifest.downscale, DOWNSCALE, 'manifest 降采样须与代码一致');
});

ok('镜头剧本：名字唯一、pump 为正整数、含象棋初始/走子/陷棋三张', () => {
  const names = SHOTS.map((s) => s.name);
  assert.equal(new Set(names).size, names.length, '镜头名不得重复');
  for (const s of SHOTS) assert.ok(Number.isInteger(s.pump) && s.pump > 0, `${s.name} pump 须为正整数`);
  for (const req of ['xiangqi-initial', 'xiangqi-move', 'flip-mode']) {
    assert.ok(names.some((n) => n.includes(req)), `缺少镜头：${req}`);
  }
});

/** 基线资产核对（可注入对象以便负样本）：清单 ↔ 镜头 ↔ 文件 ↔ 尺寸 ↔ 非纯色 */
function assertBaselineAssets(io) {
  const manifest = io.manifest;
  assert.ok(manifest && Array.isArray(manifest.shots) && manifest.shots.length > 0, 'manifest.shots 为空');
  const names = manifest.shots.map((s) => s.name);
  const want = io.shots.map((s) => s.name);
  assert.deepEqual([...names].sort(), [...want].sort(), 'manifest 镜头集合须与 SHOTS 一致（重建基线：--update）');
  const expW = io.viewport.width / io.downscale, expH = io.viewport.height / io.downscale;
  for (const n of names) {
    const buf = io.readPng(n);
    assert.ok(buf, `基线 PNG 缺失：${n}.png`);
    const rgb = io.toRgb(io.decode(buf));
    assert.equal(rgb.width, expW, `${n} 宽应为 ${expW}`);
    assert.equal(rgb.height, expH, `${n} 高应为 ${expH}`);
    const { std } = io.stats(rgb);
    assert.ok(std > 5, `${n} 疑似纯色/空白图（std=${std.toFixed(2)}）——不得当基线`);
  }
}

ok('基线资产：manifest ↔ SHOTS 一一对应、PNG 可解码、尺寸 == 视口/降采样、非纯色', () => {
  assertBaselineAssets({
    manifest: JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')),
    shots: SHOTS, viewport: VIEWPORT, downscale: DOWNSCALE,
    readPng: (n) => {
      const f = `${BASELINE_DIR}/${n}.png`;
      return fs.existsSync(f) ? fs.readFileSync(f) : null;
    },
    decode: decodePng, toRgb, stats: meanStd
  });
});

okNeg('负样本：基线清单缺一张 PNG 必须被拒', () => {
  assert.throws(() => assertBaselineAssets({
    manifest: JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')),
    shots: SHOTS, viewport: VIEWPORT, downscale: DOWNSCALE,
    readPng: (n) => (n.startsWith('01-') ? null : fs.readFileSync(`${BASELINE_DIR}/${n}.png`)),
    decode: decodePng, toRgb, stats: meanStd
  }), /基线 PNG 缺失/);
});

okNeg('负样本：把纯色图当基线必须被拒', () => {
  assert.throws(() => assertBaselineAssets({
    manifest: JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')),
    shots: SHOTS, viewport: VIEWPORT, downscale: DOWNSCALE,
    readPng: (n) => encodePngRgb({ width: VIEWPORT.width / DOWNSCALE, height: VIEWPORT.height / DOWNSCALE, data: Buffer.alloc((VIEWPORT.width / DOWNSCALE) * (VIEWPORT.height / DOWNSCALE) * 3) }),
    decode: decodePng, toRgb, stats: meanStd
  }), /纯色/);
});

okNeg('负样本：manifest 镜头集合缺一个（清单与剧本脱节）必须被拒', () => {
  const m = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  m.shots = m.shots.slice(1);
  assert.throws(() => assertBaselineAssets({
    manifest: m, shots: SHOTS, viewport: VIEWPORT, downscale: DOWNSCALE,
    readPng: (n) => fs.readFileSync(`${BASELINE_DIR}/${n}.png`),
    decode: decodePng, toRgb, stats: meanStd
  }), /镜头集合须与 SHOTS 一致/);
});

console.log(`\n[VISUAL-GOLDEN] PASS pos=${pos} neg=${neg}`);
