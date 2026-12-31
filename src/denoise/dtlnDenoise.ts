/**
 * dtlnDenoise.ts —— DTLN（Dual-signal Transformation LSTM Network）流式降噪后端
 *
 * 纯逻辑 + 运行时依赖注入：本模块不 import ONNX Runtime、不碰 DOM/URL，
 * 由调用方注入兼容 ORT-Web 的 session 工厂，从而同时满足：
 *   ① shared 层零 src 依赖 / 零浏览器全局；② 语音消息与未来语音通话复用同一实例；
 *   ③ 可换任意 ONNX 运行时（WebGPU/WASM）或替换为其它模型而不动业务代码。
 *
 * 模型：breizhn/DTLN 官方 MIT 预训练权重（16kHz / 512 block / 128 hop / 257 bins）。
 * 参考：Westhausen & Meyer, Interspeech 2020；官方 real_time_processing_onnx.py。
 */
import {
  DENOISE_SAMPLE_RATE, DTLN_BLOCK_LEN, DTLN_BLOCK_SHIFT, DTLN_BINS, DTLN_STATE_DIMS,
  type DenoiseBackend, type SpeechDenoiseProvider
} from './denoisePort.ts';
import { compensateSpeechLevel } from './speechLevelCompensator.ts';

export interface OrtTensorLike {
  data: Float32Array;
  dims: readonly number[];
}

export interface OrtSessionLike {
  readonly inputNames?: readonly string[];
  readonly outputNames?: readonly string[];
  readonly inputMetadata?: Record<string, { shape?: readonly (number | string)[] }>;
  run(feeds: Record<string, OrtTensorLike>): Promise<Record<string, OrtTensorLike>>;
  release?: () => Promise<void>;
}

export interface OrtRuntimeLike {
  InferenceSession: {
    create(url: string, options?: Record<string, unknown>): Promise<OrtSessionLike>;
  };
  /** ORT-Web 的 new ort.Tensor('float32', data, dims)：裸 {data,dims} 缺 type 会报 invalid data location */
  Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => OrtTensorLike;
}

export interface DtlnRuntimePort {
  ort: OrtRuntimeLike;
  executionProviders: readonly string[];
  model1Url: string;
  model2Url: string;
}

/** 就地基 2 FFT（N=512，纯数值）；inverse 时除以 N */
function fft512(re: Float64Array, im: Float64Array, inverse: boolean): void {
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

/** 512 点实信号 rfft → (257 幅值, 257 相位对应复谱) */
export function rfft512(block: Float32Array): { re: Float64Array; im: Float64Array; mag: Float32Array } {
  const re = new Float64Array(DTLN_BLOCK_LEN), im = new Float64Array(DTLN_BLOCK_LEN);
  for (let i = 0; i < DTLN_BLOCK_LEN; i++) re[i] = block[i] ?? 0;
  fft512(re, im, false);
  const specRe = new Float64Array(DTLN_BINS), specIm = new Float64Array(DTLN_BINS);
  const mag = new Float32Array(DTLN_BINS);
  for (let k = 0; k < DTLN_BINS; k++) {
    specRe[k] = re[k]!; specIm[k] = im[k]!;
    mag[k] = Math.hypot(specRe[k]!, specIm[k]!);
  }
  return { re: specRe, im: specIm, mag };
}

/** 257 点半谱（保持相位）→ 512 点实信号 */
export function irfft512(specRe: Float64Array, specIm: Float64Array): Float32Array {
  const re = new Float64Array(DTLN_BLOCK_LEN), im = new Float64Array(DTLN_BLOCK_LEN);
  for (let k = 0; k < DTLN_BINS; k++) {
    re[k] = specRe[k]!; im[k] = specIm[k]!;
    if (k > 0 && k < DTLN_BLOCK_LEN / 2) {
      re[DTLN_BLOCK_LEN - k] = specRe[k]!;
      im[DTLN_BLOCK_LEN - k] = -specIm[k]!;
    }
  }
  fft512(re, im, true);
  const out = new Float32Array(DTLN_BLOCK_LEN);
  for (let i = 0; i < DTLN_BLOCK_LEN; i++) out[i] = re[i]!;
  return out;
}

function stateDimsOf(sess: OrtSessionLike, name: string | undefined): readonly number[] {
  const declared = name ? sess.inputMetadata?.[name]?.shape : undefined;
  if (declared && declared.length && declared.every(d => typeof d === 'number')) {
    return declared as readonly number[];
  }
  return DTLN_STATE_DIMS;
}

function firstTensor(out: Record<string, OrtTensorLike>, names: readonly string[] | undefined, idx: number): Float32Array {
  const key = names?.[idx] ?? Object.keys(out)[idx];
  const t = key ? out[key] : undefined;
  if (!t) throw new Error('DTLN 输出张量缺失');
  return t.data;
}

/**
 * 创建 DTLN 流式降噪器。失败时抛错，由上层 denoiseService 降级到 DSP，绝不阻塞录音。
 */
export async function createDtlnProvider(
  port: DtlnRuntimePort,
  backend: DenoiseBackend = 'dtln-wasm'
): Promise<SpeechDenoiseProvider> {
  const opts = { executionProviders: [...port.executionProviders] };
  const sess1 = await port.ort.InferenceSession.create(port.model1Url, opts);
  const sess2 = await port.ort.InferenceSession.create(port.model2Url, opts);
  const m1In = sess1.inputNames ?? ['mag', 'state'];
  const m1Out = sess1.outputNames ?? ['mask', 'state'];
  const m2In = sess2.inputNames ?? ['time', 'state'];
  const m2Out = sess2.outputNames ?? ['denoised', 'state'];
  const state1Dims = stateDimsOf(sess1, m1In[1]);
  const state2Dims = stateDimsOf(sess2, m2In[1]);
  let state1: Float32Array = new Float32Array(state1Dims.reduce((a, b) => a * b, 1));
  let state2: Float32Array = new Float32Array(state2Dims.reduce((a, b) => a * b, 1));
  const inBuf = new Float32Array(DTLN_BLOCK_LEN);
  const outBuf = new Float32Array(DTLN_BLOCK_LEN);

  async function inferBlock(block: Float32Array): Promise<Float32Array> {
    const spec = rfft512(block);
    const out1 = await sess1.run({
      [m1In[0]!]: new port.ort.Tensor('float32', spec.mag, [1, 1, DTLN_BINS]),
      [m1In[1]!]: new port.ort.Tensor('float32', state1, state1Dims)
    });
    const mask = firstTensor(out1, m1Out, 0);
    state1 = firstTensor(out1, m1Out, 1);
    const re = new Float64Array(DTLN_BINS), im = new Float64Array(DTLN_BINS);
    for (let k = 0; k < DTLN_BINS; k++) {
      re[k] = spec.re[k]! * (mask[k] ?? 1);
      im[k] = spec.im[k]! * (mask[k] ?? 1);
    }
    const enhanced = irfft512(re, im);
    const out2 = await sess2.run({
      [m2In[0]!]: new port.ort.Tensor('float32', enhanced, [1, 1, DTLN_BLOCK_LEN]),
      [m2In[1]!]: new port.ort.Tensor('float32', state2, state2Dims)
    });
    const denoised = firstTensor(out2, m2Out, 0);
    state2 = firstTensor(out2, m2Out, 1);
    return denoised;
  }

  // 预热 JIT，避免首帧阻塞；随后清零 LSTM 状态
  const zero = new Float32Array(DTLN_BLOCK_LEN);
  await inferBlock(zero);
  state1.fill(0); state2.fill(0); inBuf.fill(0); outBuf.fill(0);

  /** 流式接口：喂入 128 新样本，输出对齐的 128 样本（供未来语音通话逐帧调用） */
  async function processHop(newSamples: Float32Array): Promise<Float32Array> {
    inBuf.copyWithin(0, DTLN_BLOCK_SHIFT);
    for (let i = 0; i < DTLN_BLOCK_SHIFT; i++) inBuf[DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT + i] = newSamples[i] ?? 0;
    const denoised = await inferBlock(inBuf);
    outBuf.copyWithin(0, DTLN_BLOCK_SHIFT);
    outBuf.fill(0, DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT);
    for (let i = 0; i < DTLN_BLOCK_LEN; i++) outBuf[i]! += denoised[i] ?? 0;
    return outBuf.slice(0, DTLN_BLOCK_SHIFT);
  }

  /** 整段接口：补尾部流水线延迟并裁去前置延迟，输出与输入等长 */
  async function enhance(pcm: Int16Array): Promise<Int16Array> {
    if (pcm.length === 0) return new Int16Array(0);
    reset();
    const latency = DTLN_BLOCK_LEN - DTLN_BLOCK_SHIFT;
    const padded = pcm.length + latency;
    const hop = new Float32Array(DTLN_BLOCK_SHIFT);
    const collected: number[] = [];
    for (let pos = 0; pos < padded; pos += DTLN_BLOCK_SHIFT) {
      hop.fill(0);
      for (let i = 0; i < DTLN_BLOCK_SHIFT; i++) {
        const idx = pos + i;
        hop[i] = idx < pcm.length ? (pcm[idx]! / 32768) : 0;
      }
      collected.push(...await processHop(hop));
    }
    const start = Math.min(latency, Math.max(0, collected.length - pcm.length));
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      const v = Math.max(-1, Math.min(1, collected[start + i] ?? 0));
      out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    }
    // 有界语音帧电平补偿：只把被 DTLN 压低的说话帧补回原响度，停顿噪声帧不放大
    return compensateSpeechLevel(pcm, out);
  }

  function reset(): void {
    state1.fill(0); state2.fill(0); inBuf.fill(0); outBuf.fill(0);
  }

  return {
    id: backend,
    sampleRate: DENOISE_SAMPLE_RATE,
    enhance,
    processHop,
    reset,
    dispose: async () => {
      await sess1.release?.();
      await sess2.release?.();
    }
  };
}
