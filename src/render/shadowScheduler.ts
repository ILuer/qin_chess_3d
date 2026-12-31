/**
 * shadowScheduler.ts — 阴影调度纯策略（B9b + B7a 抽离，2026-12-30）。
 *
 * 零 three / DOM 依赖：距离阈值推导、LOD 迟滞判定、三态待机节流、WebGL/WebGPU
 * 后端控制面策略全部收敛在此，由 scene.ts 做薄壳委托（状态字段 / three 写入 / 计数），
 * G-16 check-shadow-distance.mjs 直接 import 本模块做行为断言。
 *
 * 口径与 ADR 见 docs/fight/66-阴影按需更新双后端ADR.md 与 scene.ts 顶部历史注释。
 */

// ---------------------------------------------------------------------------
// L4a · 距离阴影节流常量（绝对常量仅作兜底下限，非固定阈值）
// ---------------------------------------------------------------------------
export const SHADOW_DIST_ON = 7.0;          // 绝对下限：onDist 的下界（近景开阴影）
export const SHADOW_DIST_OFF = 12.0;        // 绝对下限：offDist 的下界（远景关阴影；非固定阈值）
// ON 系数必须 >1：若 <1，从远视角回到默认半径本身会落进迟滞带而保持关闭 ——
// 即「R 复位 / flipView 后默认视野又不投影」，正是 P0 缺陷的复现路径。+2% 兼作浮点容差。
export const SHADOW_ON_REF_FACTOR = 1.02;   // ≤默认取景 102% 距离 → 重开阴影（迟滞下沿）
export const SHADOW_OFF_REF_FACTOR = 1.25;  // >默认取景 125% 距离 → 关阴影（迟滞上沿）
export const SHADOW_DIST_INTERVAL = 0.25;   // update 节流周期（秒）

// 阈值推导的边界常量（单一真源，门禁核对封顶 / 迟滞不被绕过）
export const SHADOW_OFF_CAP_MARGIN = 0.5;   // offDist 封顶 = maxR - 0.5
export const SHADOW_MIN_HYSTERESIS = 0.5;   // rawOff ≥ rawOn + 0.5
export const SHADOW_ON_OFF_MARGIN = 0.1;    // onDist ≤ offDist - 0.1

/** L6 · 待机微动期间的阴影更新频率（30Hz：最陡兵种 0.63 texel @2048²，亚纹素）。 */
export const SHADOW_IDLE_HZ = 30;
export const SHADOW_IDLE_INTERVAL = 1 / SHADOW_IDLE_HZ;

/** 双后端 per-light 控制面覆盖的全部灯位（scene.ts 薄壳按此表逐灯写）。 */
export const SHADOW_LIGHT_KEYS = [
  'keyLight', 'fillLight', 'headLight', 'rimLight', 'underLight', 'bottomLightR', 'bottomLightB'
] as const;

export type ShadowBackend = 'webgl' | 'webgpu';
export interface ShadowDistanceThresholds { on: number; off: number; }

/**
 * 当前视角的有效阴影距离阈值（P0 修复：默认视野必开，主动拉远才关）。
 * ref = 当前视角预设在当前 aspect / 相机朝向下的 fitted 半径（由 scene.ts 注入）；
 * maxR = 相机允许的最大距离（由 scene.ts 从 FIXED_VIEW_FIT.maxR 注入，本模块零相机依赖）。
 *
 *   rawOn  = max(SHADOW_DIST_ON,       ref × SHADOW_ON_REF_FACTOR)
 *   rawOff = max(SHADOW_DIST_OFF, ref × SHADOW_OFF_REF_FACTOR, rawOn + SHADOW_MIN_HYSTERESIS)
 *   off    = min(maxR - 0.5, rawOff)   // 先留迟滞带再封顶，远视角仍可关
 *   on     = min(rawOn, off - 0.1)
 */
export function shadowDistanceThresholds(ref: number, maxR: number): ShadowDistanceThresholds {
  const cap = maxR - SHADOW_OFF_CAP_MARGIN;
  const rawOn = Math.max(SHADOW_DIST_ON, ref * SHADOW_ON_REF_FACTOR);
  const rawOff = Math.max(SHADOW_DIST_OFF, ref * SHADOW_OFF_REF_FACTOR, rawOn + SHADOW_MIN_HYSTERESIS);
  // 先算迟滞带、后封顶：封顶不会被「至少 0.5 单位」反超，窄屏拉到 maxDistance 仍能关阴影
  const off = Math.min(cap, rawOff);
  const on = Math.min(rawOn, off - SHADOW_ON_OFF_MARGIN);
  return { on, off };
}

/**
 * 按相机→target 距离与上次状态推导本帧棋子 castShadow 目标：
 *   ≤ onDist  → 近景开；> offDist → 远景关；迟滞带 → 保持 prev（首次兜底开）。
 */
export function decideShadowLod(dist: number, th: ShadowDistanceThresholds, prev: boolean | null): boolean {
  let on = prev;
  if (dist <= th.on) on = true;
  else if (dist > th.off) on = false;
  if (on == null) on = true;
  return on;
}

/** 距离评估节流窗口判定（与 SHADOW_DIST_INTERVAL 单一真源）。 */
export function isDistanceLodDue(timer: number): boolean {
  return timer >= SHADOW_DIST_INTERVAL;
}

export interface ShadowPolicyInput {
  casters: number;
  dirty: boolean;
  idleTimer: number;
  dt: number;
}
export type ShadowPolicyAction = 'skip-no-casters' | 'update' | 'skip-throttled';
export interface ShadowPolicyPlan {
  action: ShadowPolicyAction;
  idleDue: boolean;
  nextIdleTimer: number;
}

/**
 * 三态纯策略（ADR §0.3）：
 *   ① casters === 0 → 必跳过（skip-no-casters，不推进 idleTimer，由薄壳清 dirty 并 skips++）；
 *   ② 有 caster 且 dirty / 待机 1/SHADOW_IDLE_HZ 到期 → update；
 *   ③ 其余 → skip-throttled。
 */
export function planShadowUpdate(input: ShadowPolicyInput): ShadowPolicyPlan {
  if (input.casters <= 0) {
    return { action: 'skip-no-casters', idleDue: false, nextIdleTimer: input.idleTimer };
  }
  const timer = input.idleTimer + input.dt;
  const idleDue = timer >= SHADOW_IDLE_INTERVAL;
  if (input.dirty || idleDue) {
    return { action: 'update', idleDue, nextIdleTimer: idleDue ? 0 : timer };
  }
  return { action: 'skip-throttled', idleDue: false, nextIdleTimer: timer };
}

// ---------------------------------------------------------------------------
// L6 · 双后端控制面纯策略（r185 实测）
//   WebGL ：renderer.shadowMap.autoUpdate / .needsUpdate
//   WebGPU：**per-light** light.shadow.autoUpdate / .needsUpdate；
//           renderer.shadowMap 只是纯配置对象，写 autoUpdate 静默无效。
// ---------------------------------------------------------------------------
export type ShadowBackendAction = 'keep-default' | 'freeze-webgl' | 'disable-webgpu';
export type ShadowMarkTarget = 'global-shadowmap' | 'per-light';

/** 初始化按需更新基线的后端策略（WebGPU depthTexture=null 兜底彻底禁阴影）。 */
export function initShadowAutoUpdatePolicy(backend: string, onDemand: boolean): ShadowBackendAction {
  if (!onDemand) return 'keep-default';
  return backend === 'webgpu' ? 'disable-webgpu' : 'freeze-webgl';
}

/** 自愈兜底：关闭全部投影控制面（幂等，WebGPU 初态同源）。 */
export function shadowRecoveryPolicy(): ShadowBackendAction {
  return 'disable-webgpu';
}

/** 唯一后端分支点：把「需要更新」分发到对应控制面。
 *  P4 方案 A（统一 three/webgpu 单引擎）后，WebGL 也由 WebGPURenderer（WebGL2 backend）渲染，
 *  renderer.shadowMap 只是配置对象（写 autoUpdate 静默无效），两后端一律走 per-light 控制面。 */
export function markShadowNeedsUpdatePolicy(_backend: string): ShadowMarkTarget {
  return 'per-light';
}

/** WebGPU 后端与已自愈会话永不重开投影（切档 / 重开 / 下一局 / 切玩法）。 */
export function shouldAllowShadowEnable(on: boolean, backend: string, recoveryDone: boolean): boolean {
  return !!on && backend !== 'webgpu' && !recoveryDone;
}

/** boot 接线策略：正常 0.25s 节流窗口尚未到点，构造末尾必须立刻评估一次 LOD。 */
export function shouldEvaluateLodAtBoot(): boolean {
  return true;
}
