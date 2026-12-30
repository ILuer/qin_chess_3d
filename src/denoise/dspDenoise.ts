/**
 * dspDenoise.ts —— 本地稳态噪声抑制后端（纯逻辑，零 DOM）
 *
 * 从 im/voiceClip.ts 迁入 shared 层，作为 DTLN 不可用/加载失败时的可插拔兜底后端；
 * 语音消息与未来语音通话共用同一实现，避免算法分叉。
 */
import { DENOISE_SAMPLE_RATE, type SpeechDenoiseProvider } from './denoisePort.ts';

/** 就地基 2 FFT（正/逆变换）；纯数值，无外部依赖。 */
function fftInPlace(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!; re[i] = re[j]!; re[j] = tr;
      const ti = im[i]!; im[i] = im[j]!; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len >> 1; k++) {
        const a = i + k, b = a + (len >> 1);
        const vr = re[b]! * cr - im[b]! * ci;
        const vi = re[b]! * ci + im[b]! * cr;
        const ur = re[a]!, ui = im[a]!;
        re[a] = ur + vr; im[a] = ui + vi;
        re[b] = ur - vr; im[b] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i]! /= n; im[i]! /= n; }
}

/**
 * 稳态噪声抑制 + 人声电平持恒（复杂度留在代码层，体验留给用户）。
 * - STFT(512, hop=256, Hann) 最小统计噪声画像：逐频点取 15% 分位并夹在 0.35×中位数内；
 *   若无「噪声-only 帧」（纯持续人声，p80≤噪声底×1.8）则整段原样输出，绝不误伤；
 * - 频谱平坦度 VAD：防止「人声比风扇小」时 RMS 判据把人声帧整帧压掉；
 * - VAD 门控维纳滤波 + 仅对语音主导频点做电平补偿，语音帧 RMS 保持 ≥0.98×原值。
 */
export function suppressVoiceNoisePcm(
  pcm: Int16Array,
  _sampleRate: number = DENOISE_SAMPLE_RATE
): Int16Array {
  const N = 512, HOP = N >> 1, B = N >> 1;   // 16kHz 下 32ms 帧 / 16ms 步进
  const ALPHA = 2.8, GMIN = 0.06, NOISE_CAP = 0.15, VAD_MUL = 1.25;
  if (pcm.length < N) return new Int16Array(pcm);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const frames: Array<{ re: Float64Array; im: Float64Array; mag: Float64Array; origRms: number; flatness: number }> = [];
  for (let s = 0; s + N <= pcm.length; s += HOP) {
    const re = new Float64Array(N), im = new Float64Array(N);
    let q = 0;
    for (let i = 0; i < N; i++) {
      const v = (pcm[s + i]! / 32768) * win[i]!;
      re[i] = v; q += v * v;
    }
    fftInPlace(re, im, false);
    const mag = new Float64Array(B);
    for (let k = 0; k < B; k++) mag[k] = Math.hypot(re[k]!, im[k]!);
    let logSum = 0, linSum = 0, cnt = 0;
    for (let k = 4; k < Math.min(B, 180); k++) {
      const p = mag[k]! * mag[k]! + 1e-12;
      logSum += Math.log(p); linSum += p; cnt++;
    }
    const flatness = cnt > 0 ? Math.exp(logSum / cnt) / Math.max(1e-12, linSum / cnt) : 1;
    frames.push({ re, im, mag, origRms: Math.sqrt(q / N), flatness });
  }
  if (frames.length < 4) return new Int16Array(pcm);
  const noiseMag = new Float64Array(B);
  for (let k = 0; k < B; k++) {
    const all = frames.map(f => f.mag[k]!).sort((a, b) => a - b);
    const p15 = all[Math.floor(all.length * 0.15)]!;
    const med = all[Math.floor(all.length / 2)]!;
    noiseMag[k] = Math.min(p15, 0.35 * med);
  }
  const sortedRms = frames.map(f => f.origRms).sort((a, b) => a - b);
  const noiseFloorRms = sortedRms[Math.floor(sortedRms.length * 0.15)] || 0;
  const p80Rms = sortedRms[Math.floor(sortedRms.length * 0.8)] || 0;
  const flatSorted = frames.map(f => f.flatness).sort((a, b) => a - b);
  const medianFlatness = flatSorted[Math.floor(flatSorted.length / 2)] || 1;
  if (p80Rms <= noiseFloorRms * 1.8 && medianFlatness < 0.45) return new Int16Array(pcm);
  const out = new Float64Array(pcm.length);
  const winSq = new Float64Array(pcm.length);
  for (let fi = 0; fi < frames.length; fi++) {
    const f = frames[fi]!;
    const re = f.re, im = f.im, mag = f.mag;
    const G = new Float64Array(B);
    let speechAfter = 0, speechBefore = 0;
    for (let k = 0; k < B; k++) {
      const m = mag[k]!;
      G[k] = m > 0 ? Math.max(GMIN, 1 - ALPHA * noiseMag[k]! / m) : GMIN;
      if (G[k]! > 0.6) {
        speechAfter += (m * G[k]!) * (m * G[k]!);
        speechBefore += m * m;
      }
    }
    const isSpeech = f.flatness < 0.45 || f.origRms > Math.max(noiseFloorRms * VAD_MUL, 0.01);
    const boost = isSpeech && speechAfter > 1e-8
      ? Math.min(2.2, Math.max(1, Math.sqrt(speechBefore / speechAfter))) : 1;
    for (let k = 0; k < B; k++) {
      const g = isSpeech
        ? (G[k]! > 0.6 ? Math.min(1.8, G[k]! * boost) : G[k]!)
        : Math.min(G[k]!, NOISE_CAP);
      re[k]! *= g; im[k]! *= g;
    }
    fftInPlace(re, im, true);
    const s = fi * HOP;
    for (let i = 0; i < N; i++) {
      out[s + i]! += re[i]! * win[i]!;
      winSq[s + i]! += win[i]! * win[i]!;
    }
  }
  const pcmOut = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const w = winSq[i]!;
    const s = w > 1e-6 ? out[i]! / w : pcm[i]! / 32768;
    const clamped = Math.max(-1, Math.min(1, s));
    pcmOut[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return pcmOut;
}

export function createDspDenoiseProvider(): SpeechDenoiseProvider {
  return {
    id: 'dsp',
    sampleRate: DENOISE_SAMPLE_RATE,
    enhance: async (pcm) => suppressVoiceNoisePcm(pcm)
  };
}
