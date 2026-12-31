/**
 * denoisePreheatPolicy.ts —— DTLN 语音降噪预热门控（深度分析 P2）
 *
 * 背景：DLTN 全家桶 = ORT wasm 21.7MB + 两个 onnx 3.9MB + bundle 0.38MB ≈ 26MB。
 * 任何「身份就绪」就后台下载 26MB 都是首访流量浪费，也与是否真的会用语音无关。
 * 契约：只有「用户表达语音意图（悬停/触摸麦克风）」且「网络与设备门控允许」才预热；
 *       省流量（saveData）/ 2g / 低内存 / 离线一律延迟，真正录音时仍走正常按需加载链路。
 * 零 DOM / 零 three：纯函数 + 可注入 navigator 读数，门禁可直接断言。
 */

export interface PreheatEnv {
  online: boolean;
  saveData: boolean;
  /** Network Information API effectiveType：slow-2g / 2g / 3g / 4g */
  effectiveType: string;
  /** navigator.deviceMemory（GiB）；未知为 null */
  deviceMemoryGb: number | null;
}

export interface PreheatDecision {
  ok: boolean;
  reason?: string;
}

export function shouldPreheatDenoise(env: PreheatEnv): PreheatDecision {
  if (!env.online) return { ok: false, reason: 'offline' };
  if (env.saveData) return { ok: false, reason: 'save-data' };
  if (/^(slow-2g|2g)$/i.test(env.effectiveType || '')) return { ok: false, reason: 'slow-network' };
  if (env.deviceMemoryGb !== null && Number.isFinite(env.deviceMemoryGb) && env.deviceMemoryGb < 2) {
    return { ok: false, reason: 'low-memory' };
  }
  return { ok: true };
}

/** 从 navigator 读取门控读数（缺省/不支持按「不阻塞但保守」处理）。 */
export function readPreheatEnv(nav: any): PreheatEnv {
  const conn = nav?.connection || null;
  const online = typeof nav?.onLine === 'boolean' ? nav.onLine : true;
  const mem = typeof nav?.deviceMemory === 'number' ? nav.deviceMemory : null;
  return {
    online,
    saveData: !!(conn && conn.saveData),
    effectiveType: typeof conn?.effectiveType === 'string' ? conn.effectiveType : '4g',
    deviceMemoryGb: mem
  };
}
