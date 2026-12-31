/**
 * denoisePort.ts —— 通用语音降噪端口（shared 层：零 src 依赖、零 DOM、零玩法/IM 绑定）
 *
 * 为什么放 shared：语音消息（im/ui）、未来语音通话（net/im）、战场音频（audio）
 * 都需要同一套 16kHz 单声道降噪能力；任何调用方只依赖本端口，不感知 DTLN/ONNX
 * 或 DSP 后端实现。新增模型/算法只需新增一个 provider 并登记到降级链。
 *
 * 帧参数由 DTLN 官方预训练模型固定，不可改（改则须重训）：
 *   16kHz / 32ms block(512) / 8ms hop(128) / 257 rfft bins。
 */

export const DENOISE_SAMPLE_RATE = 16000;
export const DTLN_BLOCK_LEN = 512;
export const DTLN_BLOCK_SHIFT = 128;
export const DTLN_BINS = DTLN_BLOCK_LEN / 2 + 1;
export const DTLN_STATE_DIMS = [1, 2, 128, 2] as const;

/**
 * 模型与运行时均版本化目录，走同源静态托管，零外部 CDN、零现金成本。
 * 🔴 必须用站点根绝对路径（/vendor/...、/assets/...）：Worker 脚本位于 /dist/denoise-worker-v8.js，
 *   相对路径 './vendor/...' 会被解析成 /dist/vendor/... → 404 → 静默降级 DSP（AI 降噪从未启用）。
 */
export const ORT_VERSION = '1.20.1';
export const ORT_MODULE_URL = `/vendor/ort-${ORT_VERSION}/ort.webgpu.bundle.min.mjs`;
export const ORT_WASM_DIR = `/vendor/ort-${ORT_VERSION}/`;
/** 无 WebGPU 时的同源 wasm-only 运行时（10.73MiB wasm，较 jsep 版省 ~48% 下载；见 planOrtRuntime） */
export const ORT_WASM_ONLY_MODULE_URL = `/vendor/ort-${ORT_VERSION}/ort.wasm.min.mjs`;
export const DTLN_MODEL_1_URL = '/assets/models/dtln/model_1.onnx';
export const DTLN_MODEL_2_URL = '/assets/models/dtln/model_2.onnx';

export type DenoiseBackend = 'dtln-webgpu' | 'dtln-wasm' | 'dsp' | 'bypass';

export interface OrtRuntimePlan {
  runtime: 'webgpu' | 'wasm-only';
  moduleUrl: string;
  wasmDir: string;
  label: string;
}

/**
 * P2/P4-ORT：按设备能力选同源 ORT 运行时（安全第一：两套均来自官方包 + SHA256SUMS 校验 + 站点根同源）。
 *   - WebGPU 可用：jsep 套件（ort.webgpu.bundle.min.mjs + ort-wasm-simd-threaded.jsep.wasm）→ WebGPU EP 优先；
 *   - 无 WebGPU  ：wasm-only 套件（ort.wasm.min.mjs + ort-wasm-simd-threaded.wasm，10.73MiB）。
 * 1.20.1 官方无独立非线程 wasm；无 COOP/COEP 时线程版自动单线程执行（不阻塞正确性）。
 */
export function planOrtRuntime(webgpuReady: boolean): OrtRuntimePlan {
  return webgpuReady
    ? { runtime: 'webgpu', moduleUrl: ORT_MODULE_URL, wasmDir: ORT_WASM_DIR, label: 'ort.webgpu+jsep' }
    : { runtime: 'wasm-only', moduleUrl: ORT_WASM_ONLY_MODULE_URL, wasmDir: ORT_WASM_DIR, label: 'ort.wasm' };
}

export interface DenoiseResult {
  pcm: Int16Array;
  backend: DenoiseBackend;
  /** 降级原因（如 WebGPU 不可用 / 模型加载失败），供诊断，不影响业务 */
  reason?: string;
}

/** 整段 + 流式双接口：语音消息用 enhance，未来语音通话可用 processHop（128 样本/8ms） */
export interface SpeechDenoiseProvider {
  readonly id: DenoiseBackend;
  readonly sampleRate: number;
  enhance(pcm: Int16Array): Promise<Int16Array>;
  processHop?(block: Float32Array): Promise<Float32Array>;
  reset?(): void;
  dispose?(): void;
}

/** 降级决策纯策略：优先 DTLN WebGPU → DTLN WASM → 本地 DSP → 直通 */
export function planDenoiseBackend(input: {
  dtlnReady: boolean;
  webgpuReady: boolean;
  dspReady?: boolean;
}): DenoiseBackend {
  if (input.dtlnReady) return input.webgpuReady ? 'dtln-webgpu' : 'dtln-wasm';
  return input.dspReady === false ? 'bypass' : 'dsp';
}

/** 是否应当尝试加载 DTLN（未加载/加载失败时只尝一次，不反复重试） */
export function shouldLoadDtln(state: 'idle' | 'loading' | 'ready' | 'failed'): boolean {
  return state === 'idle';
}
