/**
 * shadowRecoveryPolicy.ts —— WebGPU 阴影失效自愈纯策略（G-03b）
 *
 * 注入 renderer / lights，零 three / DOM 依赖：把 scene.ts 的
 * `_initShadowAutoUpdate` / `recoverFromShadowError` / `setShadowsEnabled`
 * 的阴影禁用与幂等语义收为可注入坏输入验证的行为契约，不改冻结的 scene.ts 业务代码。
 */

export const SHADOW_LIGHT_KEYS = [
  'keyLight', 'fillLight', 'headLight', 'rimLight',
  'underLight', 'bottomLightR', 'bottomLightB'
] as const;

export interface ShadowRenderer {
  shadowMap: { enabled?: boolean; autoUpdate?: boolean; needsUpdate?: boolean } | null;
}

export interface ShadowLight {
  castShadow?: boolean;
  shadow?: { autoUpdate?: boolean; needsUpdate?: boolean } | null;
}

/** WebGPU 初始化即关主光投影与 shadowMap，杜绝 updateShadow 读 null.depthTexture */
export function planShadowInit(input: {
  backend: string;
  shadowOnDemand: boolean;
  renderer?: ShadowRenderer | null;
  lights: ShadowLight[];
}): { disabled: boolean; autoUpdate: boolean } {
  if (!input.shadowOnDemand || input.backend !== 'webgpu') {
    return { disabled: false, autoUpdate: input.shadowOnDemand && input.backend !== 'webgpu' };
  }
  if (input.renderer?.shadowMap) input.renderer.shadowMap.enabled = false;
  for (const l of input.lights) {
    l.castShadow = false;
    if (l.shadow) { l.shadow.autoUpdate = false; l.shadow.needsUpdate = false; }
  }
  return { disabled: true, autoUpdate: false };
}

/**
 * WebGPU 阴影渲染目标失效后的兜底：必须幂等（禁止一次早退），
 * 每次调用都把 shadowMap 与全部灯投影关掉，让后续帧正常渲染。
 */
export function applyShadowRecovery(input: {
  renderer?: ShadowRenderer | null;
  lights: ShadowLight[];
  recovered: boolean;
}): { first: boolean; disabled: number } {
  const first = !input.recovered;
  if (input.renderer?.shadowMap) input.renderer.shadowMap.enabled = false;
  let disabled = 0;
  for (const l of input.lights) {
    l.castShadow = false;
    if (l.shadow) { l.shadow.needsUpdate = false; l.shadow.autoUpdate = false; }
    disabled++;
  }
  return { first, disabled };
}

/** setShadowsEnabled：WebGPU 后端与已自愈会话永不重开投影 */
export function planShadowsEnabled(on: boolean, backend: string, recovered: boolean): boolean {
  return !!on && backend !== 'webgpu' && !recovered;
}

export function applyShadowsEnabled(
  allow: boolean,
  renderer?: ShadowRenderer | null,
  lights: ShadowLight[] = []
): void {
  if (renderer?.shadowMap) renderer.shadowMap.enabled = allow;
  for (const l of lights) l.castShadow = allow;
}
