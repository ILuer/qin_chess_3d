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

export const VOICE_SAMPLE_RATE = 8000;
export const VOICE_MAX_MS = 15000;
export const VOICE_MAX_BYTES = (VOICE_SAMPLE_RATE * VOICE_MAX_MS) / 1000; // 120000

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
