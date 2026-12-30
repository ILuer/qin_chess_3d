/**
 * denoiseWorker.ts —— DTLN 推理专用独立线程（build.mjs 显式第三 entry → dist/denoise-worker-v4.js）
 *
 * 线程边界：ONNX Runtime 的 WASM / WebGPU 推理全部在本 Worker 内执行，主线程只做
 * Int16Array 零拷贝收发，15s 语音约 1875 hop 的 LSTM 计算不再阻塞 UI/渲染帧。
 * 业务侧（voiceRecorder / 未来语音通话）仍只调用 shared/denoise 端口，接线零改动。
 */
import { createDenoiseService } from '../../denoise/denoiseService.ts';
import {
  ORT_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL
} from '../../denoise/denoisePort.ts';

interface EnhanceRequest {
  type: 'enhance';
  id: number;
  pcm: Int16Array;
}

/** 运行时变量拼接路径：避免把 ORT bundle 内联进 Worker 首包，wasm 与模型按需 fetch */
async function loadOrtRuntime() {
  const spec = ORT_MODULE_URL;
  const ort = await import(spec);
  ort.env.wasm.wasmPaths = ORT_WASM_DIR;
  ort.env.logLevel = 'error';

  let webgpuReady = false;
  let vendor = 'none', architecture = 'none';
  try {
    const gpu = (navigator as any).gpu;
    const adapter = gpu ? await gpu.requestAdapter() : null;
    if (adapter) {
      webgpuReady = true;
      vendor = String(adapter.info?.vendor ?? 'unknown');
      architecture = String(adapter.info?.architecture ?? 'unknown');
    }
  } catch (e) {
    console.info('[VOICE:denoise][worker] WebGPU 不可用，降级 WASM：', String(e));
  }
  console.info(`[VOICE:denoise][worker] GPU probe vendor=${vendor} architecture=${architecture} backend=${webgpuReady ? 'webgpu' : 'wasm'}`);

  return {
    webgpuReady,
    port: {
      ort: { InferenceSession: ort.InferenceSession, Tensor: ort.Tensor },
      executionProviders: webgpuReady ? ['webgpu', 'wasm'] : ['wasm'],
      model1Url: DTLN_MODEL_1_URL,
      model2Url: DTLN_MODEL_2_URL
    }
  };
}

const service = createDenoiseService({
  loadDtln: loadOrtRuntime,
  onBackend: (r) => console.info(`[VOICE:denoise][worker] backend=${r.backend}${r.reason ? ` fallback=${r.reason}` : ''}`)
});

self.addEventListener('message', async (ev: MessageEvent<EnhanceRequest>) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'enhance') return;
  try {
    const res = await service.enhance(msg.pcm);
    const transfer: Transferable[] = res.pcm.buffer instanceof ArrayBuffer ? [res.pcm.buffer] : [];
    (self as unknown as Worker).postMessage(
      { type: 'result', id: msg.id, pcm: res.pcm, backend: res.backend, reason: res.reason },
      transfer
    );
  } catch (e) {
    (self as unknown as Worker).postMessage({
      type: 'error', id: msg.id, reason: String((e as { message?: string })?.message || e)
    });
  }
});
