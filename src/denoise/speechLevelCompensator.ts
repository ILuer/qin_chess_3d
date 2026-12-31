/**
 * speechLevelCompensator.ts —— DTLN 输出语音帧有界电平补偿（纯逻辑，零 DOM）
 *
 * 背景：DTLN 预训练模型在稳态风扇噪声下可把停顿底噪压 ~76%，但同时把说话帧
 * 人声压低 ~13%（线上实测 inSpeech=3676 → outSpeech=3195），违背「音量持恒」要求。
 *
 * 纪律：
 *  - 只放大语音帧，绝不放大噪声/停顿帧；
 *  - 按语音段整体能量比求单一增益（避免逐帧瞬时比受残余噪声干扰而补偿不足），
 *    增益封顶 1.4×，帧间变化 ≤0.3 防咔哒声；
 *  - 输入与输出已逐样本对齐（dtlnDenoise.enhance 已裁去 384 样本流水线延迟）；
 *  - 身份映射（out == in）时增益恒为 1，逐样本不变。
 */
const FRAME = 320;          // 20ms @ 16kHz
const VOICE_FLOOR_MUL = 1.4;
const MAX_GAIN = 1.4;
const MAX_DELTA = 0.3;
const TOLERANCE = 0.995;    // 输出已 ≥ 输入 99.5% 时不补偿

function frameRms(a: Int16Array, s: number, e: number): number {
  let q = 0;
  const n = Math.max(1, e - s);
  for (let i = s; i < e; i++) q += a[i]! * a[i]!;
  return Math.sqrt(q / n) / 32768;
}

/**
 * 对已对齐的 DTLN 输出做有界语音帧电平补偿；返回新 Int16Array，不修改入参。
 */
export function compensateSpeechLevel(
  input: Int16Array,
  output: Int16Array,
  maxGain: number = MAX_GAIN
): Int16Array {
  const n = Math.min(input.length, output.length);
  const out = new Int16Array(output.length);
  if (n === 0) return out;
  const frames = Math.ceil(n / FRAME);
  const inRms = new Float64Array(frames);
  const outRms = new Float64Array(frames);
  const voice = new Uint8Array(frames);
  for (let f = 0; f < frames; f++) {
    const s = f * FRAME, e = Math.min(n, s + FRAME);
    inRms[f] = frameRms(input, s, e);
    outRms[f] = frameRms(output, s, e);
  }
  const sorted = Array.from(inRms).sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.2)] || 0;
  let sumIn = 0, sumOut = 0;
  for (let f = 0; f < frames; f++) {
    voice[f] = inRms[f]! > Math.max(noiseFloor * VOICE_FLOOR_MUL, 0.002) ? 1 : 0;
    if (voice[f]) {
      sumIn += inRms[f]! * inRms[f]!;
      sumOut += outRms[f]! * outRms[f]!;
    }
  }
  // 语音段整体能量补偿增益（只放大，封顶 maxGain）
  const gVoice = sumOut > 1e-8 && sumIn > sumOut * (TOLERANCE * TOLERANCE)
    ? Math.min(maxGain, Math.max(1, Math.sqrt(sumIn / sumOut)))
    : 1;
  let prevGain = 1;
  for (let f = 0; f < frames; f++) {
    const target = voice[f] ? gVoice : 1;
    const gain = Math.max(prevGain - MAX_DELTA, Math.min(prevGain + MAX_DELTA, target));
    prevGain = gain;
    const s = f * FRAME, e = Math.min(n, s + FRAME);
    for (let i = s; i < e; i++) {
      const v = Math.max(-1, Math.min(1, (output[i]! / 32768) * gain));
      out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    }
  }
  for (let i = n; i < output.length; i++) out[i] = output[i]!;
  return out;
}
