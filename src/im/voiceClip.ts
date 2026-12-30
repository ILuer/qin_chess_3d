/**
 * voiceClip.ts —— 语音消息的纯逻辑编解码（G.711 μ-law 8kHz 单声道）
 *
 * 为什么用 μ-law 而不是直接发 MediaRecorder 产物：
 *  - 浏览器录音容器不互通（Chrome/Android 出 webm/opus，iOS Safari 出 mp4/AAC），
 *    且 CDN/CSP 零成本场景没有服务端转码；接收端直接播放原始容器跨端会失败。
 *  - μ-law 8kHz 8bit 是固定码率（1 字节/采样），任意浏览器都能用 WebAudio 直接
 *    按 Float32 样本播放（无需 WAV 容器/无 media-src 依赖），15s 为 120KB，
 *    加密后 base64url 约 160KB，仍在 Chromium DataChannel 单帧上限内。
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

/** μ-law 字节 → WebAudio 可直接播放的 [-1,1] Float32 样本。 */
export function muLawToFloat32(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = muLawToLinear(bytes[i]!) / 32768;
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

/**
 * 只降噪不降音量：语音带外噪声过滤（120Hz–3400Hz 通带，零强制增益衰减）。
 * - 二阶高/低通级联削掉低频轰鸣与高频嘶声，人声主频带完全不衰减；
 * - 输出按「通带前 RMS / 通带后 RMS」补偿到原始电平（仅放大，封顶 1.5×），
 *   保证纯人声与含噪语音的整体 RMS 均不低于原信号，绝不把人声压小。
 * - 局限：与语音同频带的稳态噪声（风扇/环境底噪）无法在不伤及人声的前提下消除。
 */
export function suppressVoiceNoisePcm(
  pcm: Int16Array,
  sampleRate: number = VOICE_SAMPLE_RATE
): Int16Array {
  const out = new Float64Array(pcm.length);
  const hpX = [0, 0], hpY = [0, 0], lpX = [0, 0], lpY = [0, 0];
  // 二阶 Butterworth 双二阶系数（RBJ），高通 120Hz / 低通 3400Hz
  const biquad = (x: number, b: readonly number[], a: readonly number[], x1: number[], y1: number[]): number => {
    const y = b[0]! * x + b[1]! * x1[0]! + b[2]! * x1[1]!
      - a[1]! * y1[0]! - a[2]! * y1[1]!;
    x1[1] = x1[0]!; x1[0] = x;
    y1[1] = y1[0]!; y1[0] = y;
    return y;
  };
  const coeffs = (freq: number, high: boolean) => {
    const w0 = 2 * Math.PI * freq / sampleRate;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const b0 = (high ? (1 + cw) / 2 : (1 - cw) / 2) / a0;
    const b1 = (high ? -(1 + cw) : (1 - cw)) / a0;
    const b2 = b0;
    const a1 = (-2 * cw) / a0, a2 = (1 - alpha) / a0;
    return [[b0, b1, b2], [1, a1, a2]] as const;
  };
  const [hb, ha] = coeffs(120, true);
  const [lb, la] = coeffs(Math.min(3400, sampleRate * 0.45), false);
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]! / 32768;
    const h = biquad(v, hb, ha, hpX, hpY);
    out[i] = biquad(h, lb, la, lpX, lpY);
  }
  const rms = (a: ArrayLike<number>): number => {
    let q = 0; for (let i = 0; i < a.length; i++) q += a[i]! * a[i]!;
    return Math.sqrt(q / Math.max(1, a.length));
  };
  const before = rms(pcm) / 32768;
  const after = rms(out);
  const gain = after > 1e-5 ? Math.min(1.5, Math.max(1, before / after)) : 1;
  const pcmOut = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, out[i]! * gain));
    pcmOut[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return pcmOut;
}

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
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.min(srcLen - 1, Math.floor(pos));
    const i1 = Math.min(srcLen - 1, i0 + 1);
    const frac = pos - i0;
    const s = mix(i0) * (1 - frac) + mix(i1) * frac;
    const clamped = Math.max(-1, Math.min(1, s));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}
