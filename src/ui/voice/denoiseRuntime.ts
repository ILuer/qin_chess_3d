/**
 * denoiseRuntime.ts —— 浏览器侧 DTLN 运行时装配（ui 层唯一的模型/ORT 加载点）
 *
 * 职责边界：只负责「动态加载 ORT + GPU 探针 + 注入模型 URL」，不含任何降噪算法、
 * 不碰 HUD/玩法/IM 状态。shared/denoise 保持零 DOM、可同时服务语音消息与未来语音通话。
 *
 * GPU 优先：显式探测 navigator.gpu.requestAdapter() 并打印 vendor/architecture，
 * WebGPU 不可用时明确降级 WASM 并记录原因，不默认软件光栅化。
 */
import {
  ORT_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
  type DenoiseResult
} from '../../denoise/denoisePort.ts';
import { createDenoiseService } from '../../denoise/denoiseService.ts';
import type { DtlnRuntimeDescriptor, DenoiseService } from '../../denoise/denoiseService.ts';

/** 运行时变量拼接路径：避免 esbuild 把 21MB WASM 对应 bundle 内联进 main.js */
async function loadOrtRuntime(): Promise<DtlnRuntimeDescriptor> {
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
    console.info('[VOICE:denoise] WebGPU 不可用，降级 WASM：', String(e));
  }
  console.info(`[VOICE:denoise] GPU probe vendor=${vendor} architecture=${architecture} backend=${webgpuReady ? 'webgpu' : 'wasm'}`);

  return {
    webgpuReady,
    port: {
      ort: { InferenceSession: ort.InferenceSession },
      executionProviders: webgpuReady ? ['webgpu', 'wasm'] : ['wasm'],
      model1Url: DTLN_MODEL_1_URL,
      model2Url: DTLN_MODEL_2_URL
    }
  };
}

/** 单例惰性服务：首次录音时才创建，首屏零模型/零 WASM 下载 */
let service: DenoiseService | null = null;
export function getSpeechDenoise(): DenoiseService {
  if (!service) {
    service = createDenoiseService({
      loadDtln: loadOrtRuntime,
      onBackend: (r: DenoiseResult) => {
        console.info(`[VOICE:denoise] backend=${r.backend}${r.reason ? ` fallback=${r.reason}` : ''}`);
      }
    });
  }
  return service;
}
