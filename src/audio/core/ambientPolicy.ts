/**
 * ambientPolicy.ts —— 环境音与按需资源门禁的纯策略（G-06/T-14）
 *
 * 行为契约（取代源码文本扫描）：
 *  - 环境音关闭态：启动直接早退，不建层、不加载采样床；
 *  - 首个手势音频初始化：仅当持久化开关为真才拉起环境音；
 *  - 环境音开关：取反，真源唯一（settings.ambient）。
 */

export type AmbientStartDecision = 'noop' | 'not-ready' | 'disabled' | 'start';

/** 环境音 start() 的决策：任何未满足条件都不得进入建层阶段 */
export function decideAmbientStart(input: { active: boolean, ready: boolean, enabled: boolean }): AmbientStartDecision {
  if (input.active) return 'noop';
  if (!input.ready) return 'not-ready';
  if (!input.enabled) return 'disabled';
  return 'start';
}

/** 首个手势 audioInit：仅当环境音开启时才拉起环境床 */
export function shouldStartAmbientOnGesture(ambientEnabled: boolean): boolean {
  return ambientEnabled === true;
}

/** 环境音开关：取反当前状态 */
export function nextAmbientEnabled(current: boolean): boolean {
  return !current;
}
