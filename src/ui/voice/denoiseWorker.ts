/**
 * denoiseWorker.ts —— DTLN 推理专用独立线程（build.mjs 显式第三 entry → dist/denoise-worker-v8.js）
 *
 * 线程边界：ONNX Runtime 的 WASM / WebGPU 推理全部在本 Worker 内执行，主线程只做
 * Int16Array 零拷贝收发，15s 语音约 1875 hop 的 LSTM 计算不再阻塞 UI/渲染帧。
 * 业务侧（voiceRecorder / 未来语音通话）仍只调用 shared/denoise 端口，接线零改动。
 */
import { createDenoiseService } from '../../denoise/denoiseService.ts';
import {
  ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL, planOrtRuntime
} from '../../denoise/denoisePort.ts';
import {
  normalizeVoiceChannels, downmixResampleToInt16, encodeAdpcmPcm16,
  VOICE_MAX_MS, VOICE_SAMPLE_RATE
} from '../../im/voiceClip.ts';

type WorkerRequest =
  | { type: 'warmup'; id: number }
  | { type: 'enhance'; id: number; pcm: Int16Array }
  | { type: 'encode'; id: number; channels: Float32Array[]; sampleRate: number };

/** 运行时变量拼接路径：避免把 ORT bundle 内联进 Worker 首包，wasm 与模型按需 fetch */
async function loadOrtRuntime() {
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
  // P2：按设备能力选同源运行时（WebGPU → jsep 套件；否则 wasm-only 10.73MiB 套件）
  const plan = planOrtRuntime(webgpuReady);
  const spec = plan.moduleUrl;
  const ort = await import(spec);
  ort.env.wasm.wasmPaths = plan.wasmDir;
  ort.env.logLevel = 'error';
  console.info(`[VOICE:denoise][worker] GPU probe vendor=${vendor} architecture=${architecture} backend=${webgpuReady ? 'webgpu' : 'wasm'} runtime=${plan.label}`);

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

self.addEventListener('message', async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;
  try {
    if (msg.type === 'warmup') {
      const status = await service.warmup?.();
      (self as unknown as Worker).postMessage({ type: 'warmup-result', id: msg.id, status });
      return;
    }
    if (msg.type === 'enhance') {
      const res = await service.enhance(msg.pcm);
      const transfer: Transferable[] = res.pcm.buffer instanceof ArrayBuffer ? [res.pcm.buffer] : [];
      (self as unknown as Worker).postMessage(
        { type: 'result', id: msg.id, pcm: res.pcm, backend: res.backend, reason: res.reason },
        transfer
      );
      return;
    }
    if (msg.type === 'encode') {
      // 整条 48k→16k 抗混叠重采样 + DTLN 降噪 + ADPCM 编码全在本 Worker，主线程零 173ms 长任务
      const ch = normalizeVoiceChannels(msg.channels);
      const pcm = downmixResampleToInt16(ch, msg.sampleRate, VOICE_MAX_MS);
      if (!pcm.length) throw new Error('录音为空');
      const res = await service.enhance(pcm);
      const bytes = encodeAdpcmPcm16(res.pcm);
      const durMs = Math.max(1, Math.min(VOICE_MAX_MS, Math.round((pcm.length / VOICE_SAMPLE_RATE) * 1000)));
      (self as unknown as Worker).postMessage(
        { type: 'encode-result', id: msg.id, bytes, durMs, backend: res.backend, reason: res.reason },
        [bytes.buffer]
      );
    }
  } catch (e) {
    (self as unknown as Worker).postMessage({
      type: 'error', id: msg.id, reason: String((e as { message?: string })?.message || e)
    });
  }
});
