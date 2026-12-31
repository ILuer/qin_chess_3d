/**
 * denoiseRuntime.ts —— 主线程降噪代理（只做 Worker 消息收发，零 ONNX 计算）
 *
 * 线程边界：ORT / DTLN 推理全部在独立 Worker（dist/denoise-worker-v8.js）内执行；
 * 主线程零拷贝 transfer Int16Array，避免 15s 语音约 1875 hop 的 LSTM 计算阻塞 UI。
 *  Worker 加载/运行失败或超时 → 自动降级主线程 DSP，绝不阻塞语音发送。
 *
 * 业务侧（voiceRecorder / 未来语音通话）只依赖 shared/denoise 端口，接线零改动。
 */
import {
  createDenoiseService, type DenoiseService, type SpeechEncodeResult
} from '../../denoise/denoiseService.ts';
import type { DenoiseResult } from '../../denoise/denoisePort.ts';
import {
  normalizeVoiceChannels, downmixResampleToInt16, encodeAdpcmPcm16,
  VOICE_MAX_MS, VOICE_SAMPLE_RATE
} from '../../im/voiceClip.ts';

/** 变量拼接路径：避免 esbuild 隐式识别为 worker entry（与 build.mjs 显式第三 entry 对齐）。
 *  🔴 COEP（require-corp）要求 Worker 脚本响应自带 COEP 头；旧缓存里的无头响应会被拦
 *    （coep-frame-resource-needs-coep-header）。?v= 版本号改缓存键、强制回源拿新头；
 *    以后改「影响 worker 响应头/内容的部署」时递增该版本号即可绕开旧缓存。 */
const WORKER_PATH = './denoise-worker-v8.js?v=2';
const WORKER_TIMEOUT_MS = 120000;

export interface WorkerBridgeDeps {
  createWorker?(): Worker;
  dspFallback?: DenoiseService;
  timeoutMs?: number;
}

export type DenoiseWarmupStatus = {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  backend: DenoiseResult['backend'];
  reason?: string;
};

type Pending =
  | { kind: 'warmup'; resolve(r: DenoiseWarmupStatus): void; timer: ReturnType<typeof setTimeout> }
  | { kind: 'enhance'; resolve(r: DenoiseResult): void; timer: ReturnType<typeof setTimeout> }
  | { kind: 'encode'; resolve(r: SpeechEncodeResult | null): void; timer: ReturnType<typeof setTimeout> };

/**
 * 可注入的 Worker 桥接服务（供门禁用 mock Worker 验证消息协议与降级链）
 */
export function createWorkerDenoiseService(deps: WorkerBridgeDeps = {}): DenoiseService {
  const fallback = deps.dspFallback ?? createDenoiseService();
  let worker: Worker | null = null;
  let workerFailed = false;
  let seq = 0;
  let warmupStatus: DenoiseWarmupStatus | null = null;
  let warmupPromise: Promise<DenoiseWarmupStatus> | null = null;
  const pending = new Map<number, Pending>();

  function rejectAll(reason: string): void {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      if (p.kind === 'warmup') p.resolve({ state: 'failed', backend: 'dsp', reason });
      else if (p.kind === 'enhance') p.resolve({ pcm: new Int16Array(0), backend: 'dsp', reason });
      else p.resolve(null);
    }
    pending.clear();
  }

  function retireWorker(reason: string): void {
    try { worker?.terminate(); } catch (e) { /* 忽略 */ }
    worker = null;
    workerFailed = true;
    rejectAll(reason);
  }

  function onMessage(ev: MessageEvent): void {
    const msg = ev.data;
    const p = pending.get(msg?.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (p.kind === 'warmup') {
      const st: DenoiseWarmupStatus = msg?.status ?? { state: 'failed', backend: 'dsp', reason: 'worker warmup error' };
      warmupStatus = st;
      p.resolve(st);
    } else if (p.kind === 'enhance') {
      if (msg.type === 'result' && msg.pcm instanceof Int16Array) {
        p.resolve({ pcm: msg.pcm, backend: msg.backend, reason: msg.reason });
      } else {
        p.resolve({ pcm: new Int16Array(0), backend: 'dsp', reason: msg?.reason || 'worker error' });
      }
    } else {
      if (msg.type === 'encode-result' && msg.bytes instanceof Uint8Array) {
        p.resolve({ bytes: msg.bytes, durMs: msg.durMs, backend: msg.backend, reason: msg.reason });
      } else {
        p.resolve(null);
      }
    }
  }

  function ensureWorker(): Worker | null {
    if (workerFailed) return null;
    if (worker) return worker;
    if (typeof Worker === 'undefined' && !deps.createWorker) { workerFailed = true; return null; }
    try {
      const w = deps.createWorker
        ? deps.createWorker()
        : new Worker(new URL(WORKER_PATH, import.meta.url), { type: 'module' });
      w.addEventListener('message', onMessage);
      w.addEventListener('error', () => retireWorker('Worker 脚本加载/运行失败'));
      w.addEventListener('messageerror', () => retireWorker('Worker 消息解析失败'));
      worker = w;
      return w;
    } catch (e) {
      workerFailed = true;
      return null;
    }
  }

  /** 幂等预热：同一会话只发一次 warmup，供 IM 身份就绪时后台提前加载 ORT/DTLN */
  function warmup(): Promise<DenoiseWarmupStatus> {
    if (warmupPromise) return warmupPromise;
    const w = ensureWorker();
    if (!w) {
      warmupPromise = Promise.resolve({ state: 'failed', backend: 'dsp', reason: 'Worker 不可用' });
      return warmupPromise;
    }
    const id = ++seq;
    warmupPromise = new Promise<DenoiseWarmupStatus>((resolve) => {
      const timer = setTimeout(() => retireWorker('Worker 预热超时'), deps.timeoutMs ?? WORKER_TIMEOUT_MS);
      pending.set(id, { kind: 'warmup', resolve, timer });
      try {
        w.postMessage({ type: 'warmup', id });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        retireWorker('Worker warmup postMessage 失败');
        resolve({ state: 'failed', backend: 'dsp', reason: 'Worker warmup postMessage 失败' });
      }
    });
    return warmupPromise;
  }

  async function enhance(pcm: Int16Array): Promise<DenoiseResult> {
    const w = ensureWorker();
    if (!w) return fallback.enhance(pcm);
    const id = ++seq;
    const result = await new Promise<DenoiseResult>((resolve) => {
      const timer = setTimeout(() => retireWorker('Worker 推理超时'), deps.timeoutMs ?? WORKER_TIMEOUT_MS);
      pending.set(id, { kind: 'enhance', resolve, timer });
      try {
        // 传副本并 transfer 其 buffer：零拷贝传给 Worker，同时保留原 pcm 以便失败时可靠降级 DSP
        const copy = pcm.slice();
        w.postMessage({ type: 'enhance', id, pcm: copy }, [copy.buffer]);
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        retireWorker('Worker postMessage 失败');
        resolve({ pcm: new Int16Array(0), backend: 'dsp', reason: 'Worker postMessage 失败' });
      }
    });
    // Worker 返回空 PCM 说明该条失败，回退主线程 DSP（原 pcm 未被 detach）
    if (result.pcm.length === 0) return fallback.enhance(pcm);
    return result;
  }

  async function encodeLocal(channels: Float32Array[], sampleRate: number, reason?: string): Promise<SpeechEncodeResult> {
    const pcm = downmixResampleToInt16(normalizeVoiceChannels(channels), sampleRate, VOICE_MAX_MS);
    const res = await fallback.enhance(pcm);
    return {
      bytes: encodeAdpcmPcm16(res.pcm),
      durMs: Math.max(1, Math.min(VOICE_MAX_MS, Math.round((pcm.length / VOICE_SAMPLE_RATE) * 1000))),
      backend: res.backend,
      reason
    };
  }

  async function encodeSpeech(channels: Float32Array[], sampleRate: number): Promise<SpeechEncodeResult> {
    const w = ensureWorker();
    if (!w) return encodeLocal(channels, sampleRate, 'Worker 不可用');
    const id = ++seq;
    const result = await new Promise<SpeechEncodeResult | null>((resolve) => {
      const timer = setTimeout(() => retireWorker('Worker 编码超时'), deps.timeoutMs ?? WORKER_TIMEOUT_MS);
      pending.set(id, { kind: 'encode', resolve, timer });
      try {
        const copies = channels.map(c => c.slice());
        w.postMessage({ type: 'encode', id, channels: copies, sampleRate }, copies.map(c => c.buffer));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        retireWorker('Worker postMessage 失败');
        resolve(null);
      }
    });
    return result ?? encodeLocal(channels, sampleRate, 'Worker 编码失败');
  }

  return {
    enhance,
    encodeSpeech,
    warmup,
    status: () => ({
      state: workerFailed ? 'failed' : worker ? 'ready' : 'idle',
      backend: workerFailed || !worker ? 'dsp' : (warmupStatus?.backend ?? 'dtln-wasm'),
      reason: workerFailed ? 'Worker 不可用，已降级 DSP' : warmupStatus?.reason
    }),
    dispose: async () => {
      retireWorker('disposed');
      warmupPromise = null;
      warmupStatus = null;
      await fallback.dispose?.();
    }
  };
}

import { shouldPreheatDenoise, readPreheatEnv } from './denoisePreheatPolicy.ts';

/** 单例服务：首屏零 Worker / 零模型下载；由语音入口意图（悬停/按下麦克风）门控后预热（P2） */
let service: DenoiseService | null = null;
export function getSpeechDenoise(): DenoiseService {
  if (!service) service = createWorkerDenoiseService();
  return service;
}

/**
 * 语音入口意图触发的后台预热（P2）：先过设备/网络门控（saveData / 2g / 低内存 / 离线一律延迟），
 * 不阻塞 UI；失败只打印诊断，真正录音时仍走正常按需加载/降级链路。
 * 绝不与「IM 身份就绪」绑定——只建身份不表示会用语音，不应拉 26MB 模型。
 * @returns 是否真正发起预热（被门控延迟返回 false）
 */
export function preloadSpeechDenoise(): boolean {
  const decision = shouldPreheatDenoise(readPreheatEnv(typeof navigator !== 'undefined' ? navigator : null));
  if (!decision.ok) {
    console.info(`[VOICE:denoise] preheat deferred reason=${decision.reason}`);
    return false;
  }
  const svc = getSpeechDenoise();
  void svc.warmup?.().then(st => {
    console.info(`[VOICE:denoise] preload state=${st.state} backend=${st.backend}${st.reason ? ` reason=${st.reason}` : ''}`);
  }).catch(e => {
    console.info('[VOICE:denoise] preload failed：', String((e as { message?: string })?.message || e));
  });
  return true;
}

/** 首次语音入口意图（悬停/聚焦/按下麦克风）：门控通过才预热 DTLN。 */
export function preheatSpeechDenoiseOnIntent(): void {
  preloadSpeechDenoise();
}
