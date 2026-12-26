/**
 * motionPrefs.ts —— 3D 演出层的「减弱动效」偏好单一读取点（T-04）
 *
 * 为什么单独成文件：`render/effects.ts` 属渲染层，不得 import `ui/`（分层门禁 T-03）。
 * 本模块只读 `prefers-reduced-motion` 媒体查询并缓存结果（一次查询，避免每帧 matchMedia）。
 * 降级策略（克制，不取消信号本身）：
 *   - 屏震 screenShake：强度 ×0.25
 *   - 吃子粒子 spawnImpactParticles：数量减半（下限 2）
 *   - 将军红脉冲 checkPulse：强度 ×0.35
 *   - 战场横幅 showBattleBanner：静态显示，不摇摆、不飘布
 * 关闭/无法读取（无 window/无 matchMedia）一律按「不减弱」处理。
 */
let _cached: boolean | null = null;
let _mq: MediaQueryList | null = null;

/** 首次读取时建 MediaQueryList 并订阅 change：运行中切换系统「减弱动效」也能即时生效 */
function ensureMq(): MediaQueryList | null {
  if (_mq) return _mq;
  if (typeof matchMedia !== 'function') return null;
  _mq = matchMedia('(prefers-reduced-motion: reduce)');
  const onChange = (e: MediaQueryListEvent): void => { _cached = !!(e && e.matches); };
  try { _mq.addEventListener('change', onChange); } catch (e) {
    try { (_mq as unknown as { addListener?: (f: (e: MediaQueryListEvent) => void) => void }).addListener?.(onChange); } catch (e2) { /* 忽略 */ }
  }
  return _mq;
}

export function prefersReducedMotion(): boolean {
  try {
    if (_cached !== null) return _cached;
    const mq = ensureMq();
    _cached = !!mq && mq.matches === true;
    return _cached;
  } catch (e) {
    return false;
  }
}

/** 仅供测试/探针重置缓存 */
export function resetMotionPrefsCache(): void {
  _cached = null;
}
