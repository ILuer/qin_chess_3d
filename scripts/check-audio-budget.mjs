#!/usr/bin/env node
/**
 * check-audio-budget.mjs —— 采样解码预算门禁（深度分析 P4 / G3）
 *
 * 背景：MAX_SAMPLE_BYTES=12MiB 是运行时硬闸，超闸后 loadSample 静默失败（部分音效永久降级）。
 * 历史实测 44 条解码 37.605MB（313.4%）严重超闸，2026-12-31 整改裁剪三条大采样后 ≈10.23MiB。
 * 本门禁不 import 音频库：独立按 WAV RIFF 头 / MP3 帧头复算每条解码 float32 字节数，
 * 断言「每条文件存在 ∧ 总解码 ≤ MAX_SAMPLE_BYTES ∧ 清单条目数完整」，
 * 并用注入式负样本证明预算超限 / 缺文件都会被拒。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SAMPLE_MANIFEST, MAX_SAMPLE_BYTES, HEAVY_SAMPLE_KEYS, CORE_SAMPLE_KEYS } from '../src/audio/data/sampleBank.ts';

const CWD = process.cwd();
const ROOT = fs.existsSync(path.join(CWD, 'src/audio/data/sampleBank.ts')) ? CWD : path.resolve(CWD, 'qin-chess-3d');
let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

/** 独立解析 WAV：返回解码 float32 字节（帧 × 声道 × 4）。 */
export function wavDecodedBytes(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是合法 WAV（缺 RIFF/WAVE 头）');
  }
  let off = 12, channels = 0, bits = 0, dataSize = -1, fmtFound = false;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(off + 10);
      bits = buf.readUInt16LE(off + 22);
      fmtFound = true;
    } else if (id === 'data') {
      dataSize = size;
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!fmtFound || channels < 1 || bits < 8 || dataSize < 0) throw new Error('WAV 缺 fmt/data 块');
  const frames = dataSize / (channels * (bits / 8));
  return frames * channels * 4;
}

const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_RATES = {
  3: [44100, 48000, 32000],   // MPEG1
  2: [22050, 24000, 16000],   // MPEG2
  0: [11025, 12000, 8000]     // MPEG2.5
};

/** 独立解析 MP3（Layer III）：逐帧累计 samples × sampleRate × channels × 4。 */
export function mp3DecodedBytes(buf) {
  let off = 0, total = 0, frames = 0, channels = 2;
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    off = 10 + size;
  }
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff || (buf[off + 1] & 0xe0) !== 0xe0) { off++; continue; }
    const b1 = buf[off + 1], b2 = buf[off + 2];
    const verBits = (b1 >> 3) & 3;          // 3=MPEG1 2=MPEG2 0=MPEG2.5
    const layerBits = (b1 >> 1) & 3;        // 1=Layer III
    const brIdx = (b2 >> 4) & 0xf;
    const srIdx = (b2 >> 2) & 3;
    const pad = (b2 >> 1) & 1;
    if (verBits === 1 || layerBits !== 1 || srIdx === 3 || brIdx === 0 || brIdx === 15) { off++; continue; }
    const br = (verBits === 3 ? MP3_BITRATES_V1_L3 : MP3_BITRATES_V2_L3)[brIdx] * 1000;
    const sr = MP3_RATES[verBits][srIdx];
    const chMode = (buf[off + 3] >> 6) & 3;
    channels = chMode === 3 ? 1 : 2;
    if (frames === 0) { /* 以首帧声道为准 */ }
    const samples = verBits === 3 ? 1152 : 576;
    const frameLen = Math.floor((verBits === 3 ? 144 : 72) * br / sr) + pad;
    if (frameLen <= 4 || off + frameLen > buf.length) break;
    total += samples * channels * 4;
    frames++;
    off += frameLen;
  }
  if (frames === 0) throw new Error('MP3 未解析到任何合法 Layer III 帧');
  return total;
}

export function measureFile(absPath) {
  const buf = fs.readFileSync(absPath);
  if (absPath.toLowerCase().endsWith('.wav')) return wavDecodedBytes(buf);
  if (absPath.toLowerCase().endsWith('.mp3')) return mp3DecodedBytes(buf);
  throw new Error(`不支持的采样格式：${absPath}`);
}

/** 单一判据：正样本跑真实清单，负样本注入坏 measure / 坏清单即报警。 */
export function assertAudioBudget({ manifest, maxBytes, measure }) {
  const keys = Object.keys(manifest);
  assert.ok(keys.length >= 44, `清单条目缺失：期望 ≥44，实际 ${keys.length}`);
  let total = 0;
  const per = [];
  for (const k of keys) {
    const url = manifest[k];
    assert.ok(typeof url === 'string' && url.startsWith('assets/audio/'), `非法采样 URL：${k} → ${url}`);
    const bytes = measure(path.join(ROOT, url));
    assert.ok(Number.isFinite(bytes) && bytes > 0, `解码字节非法：${k}`);
    per.push([k, bytes]);
    total += bytes;
  }
  assert.ok(total <= maxBytes,
    `解码总量 ${(total / 1048576).toFixed(2)}MiB 超出预算 ${(maxBytes / 1048576).toFixed(2)}MiB（超闸将静默跳过采样）`);
  return { total, per, count: keys.length };
}

console.log('── 采样解码预算门禁（P4）──');
ok('44 条采样全部存在且可解析：WAV 头 / MP3 帧头独立复算', () => {
  for (const [k, url] of Object.entries(SAMPLE_MANIFEST)) {
    const abs = path.join(ROOT, url);
    assert.ok(fs.existsSync(abs), `${k} 文件不存在：${url}`);
    const bytes = measureFile(abs);
    assert.ok(bytes > 0, `${k} 解码字节为 0`);
  }
});
ok('解码总量 ≤ 12MiB 预算（全部采样可装下，无静默跳过）', () => {
  const r = assertAudioBudget({ manifest: SAMPLE_MANIFEST, maxBytes: MAX_SAMPLE_BYTES, measure: (p) => measureFile(p) });
  console.log(`     ${r.count} 条 / 解码 ${(r.total / 1048576).toFixed(2)}MiB / 预算 ${(MAX_SAMPLE_BYTES / 1048576).toFixed(2)}MiB（${(r.total / MAX_SAMPLE_BYTES * 100).toFixed(1)}%）`);
  assert.ok(r.total <= MAX_SAMPLE_BYTES);
});
ok('核心集 + 重采样集 + ambient 分组覆盖全部 44 条且互不重叠', () => {
  const all = Object.keys(SAMPLE_MANIFEST);
  const groups = [...CORE_SAMPLE_KEYS, ...HEAVY_SAMPLE_KEYS, ...all.filter(k => k.startsWith('ambient.'))];
  assert.equal(new Set(groups).size, all.length, '分组并集须等于全清单');
  assert.equal(groups.length, all.length, '分组不得重叠');
  for (const k of HEAVY_SAMPLE_KEYS) assert.ok(k in SAMPLE_MANIFEST, `heavy key 未登记：${k}`);
});
ok('三条历史超大采样已裁剪降采样（rook.idle / cannon.move / cannon.capture 均 ≤1MiB）', () => {
  for (const [k, limit] of [['foley.rook.idle', 1], ['foley.cannon.move', 1], ['foley.cannon.capture', 1]]) {
    const bytes = measureFile(path.join(ROOT, SAMPLE_MANIFEST[k]));
    assert.ok(bytes <= limit * 1048576, `${k} 解码 ${(bytes / 1048576).toFixed(2)}MiB > ${limit}MiB`);
  }
});

okNeg('负样本（注入）：解析出超预算总量必须被拒', () => {
  const overflow = { ...SAMPLE_MANIFEST, 'foley.fake.big': 'assets/audio/foley/rook.idle.wav' };
  assert.throws(() => assertAudioBudget({
    manifest: overflow, maxBytes: 1024 * 1024, measure: (p) => measureFile(p)
  }), /超出预算/);
});
okNeg('负样本（注入）：measure 恒返回 0 必须被拒', () => {
  assert.throws(() => assertAudioBudget({
    manifest: SAMPLE_MANIFEST, maxBytes: MAX_SAMPLE_BYTES, measure: () => 0
  }), /解码字节非法/);
});
okNeg('负样本（注入）：缺文件清单必须被拒', () => {
  const missing = { ...SAMPLE_MANIFEST, 'foley.missing': 'assets/audio/foley/does-not-exist.wav' };
  assert.throws(() => assertAudioBudget({
    manifest: missing, maxBytes: MAX_SAMPLE_BYTES, measure: (p) => measureFile(p)
  }), /ENOENT|no such file/i);
});
okNeg('负样本（注入）：旧 37.6MB 账本（单条实测解码量注入 37.6MiB）必须被真判据拒绝', () => {
  // G2：取代原「自造恒真函数断言自己 throw」的自证式假负样本 —— 真调用 assertAudioBudget，
  // 用注入 measure 把一条采样的解码字节抬到 37.6MiB，真实越过 12MiB 预算，必须被拒。
  const HUGE = Math.round(37.6 * 1048576);
  const bigKey = 'foley.rook.idle';
  const bigAbs = path.join(ROOT, SAMPLE_MANIFEST[bigKey]);
  assert.throws(() => assertAudioBudget({
    manifest: SAMPLE_MANIFEST,
    maxBytes: MAX_SAMPLE_BYTES,
    measure: (p) => (p === bigAbs ? HUGE : measureFile(p))
  }), /超出预算/);
});
okNeg('负样本（注入）：WAV 头损坏必须被拒', () => {
  assert.throws(() => wavDecodedBytes(Buffer.from('not a wav file at all')), /不是合法 WAV/);
});

console.log(`\nAUDIO-BUDGET: ${pos} passed / ${neg} neg passed`);
