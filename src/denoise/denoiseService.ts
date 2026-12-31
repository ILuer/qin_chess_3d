/**
 * denoiseService.ts —— 通用语音降噪统一入口（shared 层，零 src 依赖）
 *
 * 语音消息、未来语音通话均只调用 createDenoiseService().enhance(pcm)，
 * 不感知底层是 DTLN(ONNX/WebGPU/WASM) 还是本地 DSP；DTLN 失败自动降级，绝不阻塞录音。
 */
import {
  DTLN_BLOCK_SHIFT,
  type DenoiseResult, type SpeechDenoiseProvider,
  shouldLoadDtln, planDenoiseBackend
} from './denoisePort.ts';
import { createDspDenoiseProvider, suppressVoiceNoisePcm } from './dspDenoise.ts';
import { createDtlnProvider, type DtlnRuntimePort } from './dtlnDenoise.ts';

export interface DtlnRuntimeDescriptor {
  port: DtlnRuntimePort;
  webgpuReady: boolean;
}

export interface DenoiseServiceDeps {
  /** 浏览器侧注入；纯逻辑测试可不注入，走 DSP 兜底 */
  loadDtln?(): Promise<DtlnRuntimeDescriptor>;
  /** 诊断回调（可打印后端/降级原因），不影响业务 */
  onBackend?(result: DenoiseResult): void;
}

export interface SpeechEncodeResult {
  bytes: Uint8Array;
  durMs: number;
  backend: DenoiseResult['backend'];
  reason?: string;
}

export interface DenoiseService {
  enhance(pcm: Int16Array): Promise<DenoiseResult>;
  /** 整条录音编码管线（归一化→抗混叠重采样→降噪→ADPCM）在 Worker 内执行，主线程零长任务 */
  encodeSpeech?(channels: Float32Array[], sampleRate: number): Promise<SpeechEncodeResult>;
  /** 预热：在 IM 身份就绪时提前加载 ORT / DTLN，避免首次录音等待 10–21s */
  warmup?(): Promise<{ state: 'idle' | 'loading' | 'ready' | 'failed'; backend: DenoiseResult['backend']; reason?: string }>;
  status(): { state: 'idle' | 'loading' | 'ready' | 'failed'; backend: DenoiseResult['backend']; reason?: string };
  dispose(): Promise<void>;
}

export function createDenoiseService(deps: DenoiseServiceDeps = {}): DenoiseService {
  let state: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
  let provider: SpeechDenoiseProvider | null = null;
  let reason: string | undefined;
  const dsp = createDspDenoiseProvider();

  async function ensureDtln(): Promise<void> {
    if (!shouldLoadDtln(state) || !deps.loadDtln) return;
    state = 'loading';
    try {
      const desc = await deps.loadDtln();
      const wanted = planDenoiseBackend({ dtlnReady: true, webgpuReady: desc.webgpuReady });
      provider = await createDtlnProvider(desc.port, wanted === 'dtln-webgpu' ? 'dtln-webgpu' : 'dtln-wasm');
      state = 'ready';
      reason = undefined;
    } catch (e) {
      state = 'failed';
      reason = String((e as { message?: string })?.message || e);
      provider = null;
    }
  }

  async function enhance(pcm: Int16Array): Promise<DenoiseResult> {
    await ensureDtln();
    if (provider) {
      try {
        const res: DenoiseResult = { pcm: await provider.enhance(pcm), backend: provider.id };
        deps.onBackend?.(res);
        return res;
      } catch (e) {
        state = 'failed';
        reason = String((e as { message?: string })?.message || e);
        provider = null;
      }
    }
    const fallback: DenoiseResult = {
      pcm: suppressVoiceNoisePcm(pcm),
      backend: planDenoiseBackend({ dtlnReady: false, webgpuReady: false }),
      reason
    };
    deps.onBackend?.(fallback);
    return fallback;
  }

  async function warmup() {
    await ensureDtln();
    // 跑一次 8ms 静音 hop 完成 ORT 图初始化与 GPU pipeline 预热，避免首条语音首帧卡顿
    if (provider?.processHop) {
      try {
        await provider.processHop(new Float32Array(DTLN_BLOCK_SHIFT));
        provider.reset?.();
      } catch (e) {
        state = 'failed';
        reason = String((e as { message?: string })?.message || e);
        provider = null;
      }
    }
    return snapshot();
  }

  const snapshot = () => ({ state, backend: provider?.id ?? dsp.id, reason });

  return {
    enhance,
    warmup,
    status: snapshot,
    dispose: async () => {
      await provider?.dispose?.();
      provider = null;
      state = 'idle';
    }
  };
}
