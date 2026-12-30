/**
 * denoiseRuntime.ts —— 主线程降噪代理（只做 Worker 消息收发，零 ONNX 计算）
 *
 * 线程边界：ORT / DTLN 推理全部在独立 Worker（dist/denoise-worker-v3.js）内执行；
 * 主线程零拷贝 transfer Int16Array，避免 15s 语音约 1875 hop 的 LSTM 计算阻塞 UI。
 *  Worker 加载/运行失败或超时 → 自动降级主线程 DSP，绝不阻塞语音发送。
 *
 * 业务侧（voiceRecorder / 未来语音通话）只依赖 shared/denoise 端口，接线零改动。
 */
import { createDenoiseService, type DenoiseService } from '../../denoise/denoiseService.ts';
import type { DenoiseResult } from '../../denoise/denoisePort.ts';

/** 变量拼接路径：避免 esbuild 隐式识别为 worker entry（与 build.mjs 显式第三 entry 对齐） */
const WORKER_PATH = './denoise-worker-v3.js';
const WORKER_TIMEOUT_MS = 120000;

export interface WorkerBridgeDeps {
  createWorker?(): Worker;
  dspFallback?: DenoiseService;
  timeoutMs?: number;
}

interface Pending {
  resolve(r: DenoiseResult): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 可注入的 Worker 桥接服务（供门禁用 mock Worker 验证消息协议与降级链）
 */
export function createWorkerDenoiseService(deps: WorkerBridgeDeps = {}): DenoiseService {
  const fallback = deps.dspFallback ?? createDenoiseService();
  let worker: Worker | null = null;
  let workerFailed = false;
  let seq = 0;
  const pending = new Map<number, Pending>();

  function rejectAll(reason: string): void {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({ pcm: new Int16Array(0), backend: 'dsp', reason });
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
    if (msg.type === 'result' && msg.pcm instanceof Int16Array) {
      p.resolve({ pcm: msg.pcm, backend: msg.backend, reason: msg.reason });
    } else {
      // Worker 内部异常：单条降级 DSP，Worker 本身可继续复用
      p.resolve({ pcm: new Int16Array(0), backend: 'dsp', reason: msg?.reason || 'worker error' });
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

  async function enhance(pcm: Int16Array): Promise<DenoiseResult> {
    const w = ensureWorker();
    if (!w) return fallback.enhance(pcm);
    const id = ++seq;
    const result = await new Promise<DenoiseResult>((resolve) => {
      const timer = setTimeout(() => retireWorker('Worker 推理超时'), deps.timeoutMs ?? WORKER_TIMEOUT_MS);
      pending.set(id, { resolve, timer });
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

  return {
    enhance,
    status: () => ({
      state: workerFailed ? 'failed' : worker ? 'ready' : 'idle',
      backend: workerFailed || !worker ? 'dsp' : 'dtln-wasm',
      reason: workerFailed ? 'Worker 不可用，已降级 DSP' : undefined
    }),
    dispose: async () => {
      retireWorker('disposed');
      await fallback.dispose?.();
    }
  };
}

/** 单例惰性服务：首次录音才创建 Worker，首屏零 Worker / 零模型下载 */
let service: DenoiseService | null = null;
export function getSpeechDenoise(): DenoiseService {
  if (!service) service = createWorkerDenoiseService();
  return service;
}
