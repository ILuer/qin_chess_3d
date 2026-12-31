/**
 * voiceClip.ts —— 语音消息的纯逻辑编解码（16kHz 宽带 + 4-bit IMA ADPCM）
 *
 * 为什么用 IMA ADPCM 而不是直接发 MediaRecorder 产物：
 *  - 浏览器录音容器不互通（Chrome/Android 出 webm/opus，iOS Safari 出 mp4/AAC），
 *    且 CDN/CSP 零成本场景没有服务端转码；接收端直接播放原始容器跨端会失败。
 *  - 16kHz 采样（Nyquist 8kHz）+ 4-bit 自适应差分 PCM：15s 为 120000B，
 *    与旧 8kHz μ-law 同帧预算，但高频风扇噪声不再混叠进人声带、量化噪声更低。
 *  - 纯 JS 解码为 Float32，任意浏览器直接 WebAudio 播放（无需 WAV/media-src）。
 *
 * 纪律：纯函数、不碰 DOM/AudioContext；采样率与上限在此唯一真源。
 */

import { VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES } from '../core/voiceLimits.ts';
export { VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES };

/** 16-bit 线性 PCM 单样本 → μ-law 字节（G.711 标准算法）。 */
export function linearToMuLaw(sample: number): number {
  const BIAS = 0x84;
  const CLIP = 32635;
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  let sign = 0;
  if (s < 0) { s = -s; sign = 0x80; }
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) { /* find exponent */ }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

/** μ-law 字节 → 16-bit 线性 PCM 单样本。 */
export function muLawToLinear(byte: number): number {
  const u = (~byte) & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}

/** Int16 PCM → μ-law 字节数组。 */
export function encodeMuLawPcm(pcm16: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) out[i] = linearToMuLaw(pcm16[i]!);
  return out;
}

/** μ-law 字节 → WebAudio 可直接播放的 [-1,1] Float32 样本（旧版兼容）。 */
export function muLawToFloat32(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = muLawToLinear(bytes[i]!) / 32768;
  return out;
}

// —— 4-bit IMA ADPCM（16kHz 宽带，120000B / 15s，与旧 μ-law 同帧预算）——
const ADPCM_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707,
  1878, 2066, 2272, 2500, 2750, 3025, 3328, 3660, 4026, 4429, 4873, 5362, 5900, 6490, 7139, 7853
] as const;
const ADPCM_INDEX_TABLE = [
  -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8
] as const;

/** Int16 PCM → IMA ADPCM 4-bit 字节（每字节打包高/低两个 4-bit 样本，低半字节在前）。 */
export function encodeAdpcmPcm16(pcm16: Int16Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(pcm16.length / 2));
  let pred = 0, stepIdx = 0;
  for (let i = 0; i < pcm16.length; i++) {
    const step = ADPCM_STEP_TABLE[stepIdx]!;
    const diff = pcm16[i]! - pred;
    let code = diff < 0 ? 8 : 0;
    const abs = Math.abs(diff);
    if (abs >= step) code |= 4;
    if (abs >= (step >> 1)) code |= 2;
    if (abs >= (step >> 2)) code |= 1;
    let delta = step >> 3;
    if (code & 1) delta += step >> 2;
    if (code & 2) delta += step >> 1;
    if (code & 4) delta += step;
    pred = Math.max(-32768, Math.min(32767, pred + ((code & 8) ? -delta : delta)));
    stepIdx = Math.max(0, Math.min(ADPCM_STEP_TABLE.length - 1, stepIdx + ADPCM_INDEX_TABLE[code]!));
    if (i & 1) out[i >> 1]! |= (code & 0x0f) << 4;
    else out[i >> 1] = code & 0x0f;
  }
  return out;
}

/** IMA ADPCM 字节 → Int16 PCM（P9：低/高半字节展开，零每字节临时数组分配）。 */
export function decodeAdpcmPcm16(bytes: Uint8Array): Int16Array {
  const out = new Int16Array(bytes.length * 2);
  const stepTable = ADPCM_STEP_TABLE;
  const idxTable = ADPCM_INDEX_TABLE;
  const maxIdx = stepTable.length - 1;
  let n = 0, pred = 0, stepIdx = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    // 低半字节
    let code = b & 0x0f;
    let step = stepTable[stepIdx]!;
    let delta = step >> 3;
    if (code & 1) delta += step >> 2;
    if (code & 2) delta += step >> 1;
    if (code & 4) delta += step;
    pred += (code & 8) ? -delta : delta;
    if (pred > 32767) pred = 32767; else if (pred < -32768) pred = -32768;
    out[n++] = pred;
    stepIdx += idxTable[code]!;
    if (stepIdx < 0) stepIdx = 0; else if (stepIdx > maxIdx) stepIdx = maxIdx;
    // 高半字节
    code = b >> 4;
    step = stepTable[stepIdx]!;
    delta = step >> 3;
    if (code & 1) delta += step >> 2;
    if (code & 2) delta += step >> 1;
    if (code & 4) delta += step;
    pred += (code & 8) ? -delta : delta;
    if (pred > 32767) pred = 32767; else if (pred < -32768) pred = -32768;
    out[n++] = pred;
    stepIdx += idxTable[code]!;
    if (stepIdx < 0) stepIdx = 0; else if (stepIdx > maxIdx) stepIdx = maxIdx;
  }
  return out;
}

/** IMA ADPCM 字节 → WebAudio 可直接播放的 [-1,1] Float32 样本。 */
export function adpcmToFloat32(bytes: Uint8Array): Float32Array {
  const pcm = decodeAdpcmPcm16(bytes);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i]! / 32768;
  return out;
}

/**
 * 采集后统一电平：按 95 分位绝对幅度把整段抬至目标峰值（只增益不衰减，封顶 maxGain）。
 * 关闭浏览器 AGC 后用于消除设备间电平差；静音或已达标信号原样返回。
 */
export function normalizeVoiceChannels(
  channels: ReadonlyArray<Float32Array>,
  targetPeak = 0.7,
  maxGain = 4
): Float32Array[] {
  const out = channels.map(c => new Float32Array(c));
  const n = out[0]?.length ?? 0;
  if (n === 0 || out.length === 0) return out;
  const samples: number[] = [];
  const step = Math.max(1, Math.floor(n / 2048));
  for (let i = 0; i < n; i += step) {
    let s = 0;
    for (const c of out) s += Math.abs(c[i] || 0);
    samples.push(s / out.length);
  }
  samples.sort((a, b) => a - b);
  const peak = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] || 0;
  if (peak <= 1e-4) return out;
  const gain = Math.min(maxGain, Math.max(1, targetPeak / peak));
  if (gain === 1) return out;
  for (const c of out) {
    for (let i = 0; i < c.length; i++) c[i] = Math.max(-1, Math.min(1, (c[i] || 0) * gain));
  }
  return out;
}

/** DSP 兜底后端已归位至 shared/denoise/dspDenoise.ts，供语音消息与未来语音通话共用 */
export { suppressVoiceNoisePcm } from '../denoise/dspDenoise.ts';

/**
 * 任意声道/采样率的录音数据 → 8kHz 单声道 16-bit PCM（限长 maxMs）。
 * @param channels 每声道 Float32Array（AudioBuffer.getChannelData 的结果）
 */
export function downmixResampleToInt16(
  channels: ReadonlyArray<Float32Array>,
  srcRate: number,
  maxMs: number = VOICE_MAX_MS
): Int16Array {
  const nCh = channels.length;
  if (nCh === 0 || !(srcRate > 0)) return new Int16Array(0);
  const srcLen = channels[0]!.length;
  if (srcLen === 0) return new Int16Array(0);
  const maxSamples = Math.floor((VOICE_SAMPLE_RATE * Math.max(1, Math.min(maxMs, VOICE_MAX_MS))) / 1000);
  const outLen = Math.min(maxSamples, Math.floor((srcLen * VOICE_SAMPLE_RATE) / srcRate));
  if (outLen <= 0) return new Int16Array(0);
  const out = new Int16Array(outLen);
  const ratio = srcRate / VOICE_SAMPLE_RATE;
  const mix = (idx: number): number => {
    let s = 0;
    for (let c = 0; c < nCh; c++) s += channels[c]![idx] || 0;
    return s / nCh;
  };
  // 抗混叠 windowed-sinc 重采样：旧线性插值无低通，会把风扇 8kHz 以上高频
  // 折叠进人声带（尤其 48k→8k），导致降噪后仍「噪音大人声小」。
  const TAPS = 16;
  const cutoff = 0.45 / Math.max(1, ratio);   // 归一化到源采样率（cycles/sample）
  const twoPiCut = 2 * Math.PI * cutoff;
  const tapsWin = (k: number): number => {
    const sinc = Math.abs(twoPiCut * k) < 1e-9 ? 1 : Math.sin(twoPiCut * k) / (twoPiCut * k);
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * (k + TAPS / 2)) / (TAPS - 1));
    return sinc * hann * (2 * cutoff);
  };
  for (let i = 0; i < outLen; i++) {
    const center = (i + 0.5) * ratio;
    const base = Math.round(center);
    let sum = 0, wsum = 0;
    for (let k = -TAPS / 2; k < TAPS / 2; k++) {
      const idx = base + k;
      if (idx < 0 || idx >= srcLen) continue;
      const w = tapsWin(center - idx);
      sum += mix(idx) * w;
      wsum += w;
    }
    const s = wsum > 1e-6 ? sum / wsum : mix(Math.min(srcLen - 1, Math.floor(center)));
    const clamped = Math.max(-1, Math.min(1, s));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}
