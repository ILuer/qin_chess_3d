/**
 * liveness.ts —— 联机自救：自动重连判据 / 退避 / 页面活性监听（T-05，纯逻辑 + 薄适配）
 *
 * 为什么存在：P2P 断线或停局后，旧流程要求用户自己判断“什么时候/要不要点重连”。
 *   T-05 把这一步下沉进代码：切回前台（visibilitychange→visible）或网络恢复（online）时
 *   自动尝试重连，最多 MAX_AUTO_RECONNECT_ATTEMPTS 次（退避 1/2/4/8s），耗尽才把人话结论交给用户。
 *
 * 纪律：本模块不碰 WebRTC/信令协议、不改 NetRuntime、不读 three；监听目标可注入，node 可测。
 */

export const MAX_AUTO_RECONNECT_ATTEMPTS = 4;

/** 退避表（毫秒）：第 1..4 次自动重连前等待 */
const BACKOFF_MS = [1000, 2000, 4000, 8000] as const;

export interface ReconnectSnapshot {
  /** 当前联机角色；null = 不在联机模式 */
  modeRole: string | null;
  /** ICE/数据通道真正连通后断开 */
  disconnected: boolean;
  /** 停局态（ICE 从未连通失败 / 分叉等） */
  halted: boolean;
  /** 数据通道已就绪 */
  ready: boolean;
  /** 是否已有重连在途（netReconnecting） */
  reconnecting?: boolean;
  /** 已自动重连次数 */
  autoAttempt?: number;
}

/** 是否应发起自动重连（纯判据；负样本见 scripts/check-neterror.mjs） */
export function shouldAutoReconnect(s: ReconnectSnapshot): boolean {
  if (!s || s.modeRole == null) return false;
  if (s.ready) return false;
  if (s.reconnecting) return false;
  if (!(s.disconnected || s.halted)) return false;
  const used = Math.max(0, Math.floor(Number(s.autoAttempt) || 0));
  return used < MAX_AUTO_RECONNECT_ATTEMPTS;
}

/** 第 attempt 次（从 1 起）自动重连前的等待毫秒；越界/非法切到首/末档（单调不减、有上界） */
export function nextBackoffMs(attempt: number): number {
  const n = Math.floor(Number(attempt) || 1);
  const i = Math.min(Math.max(n, 1), BACKOFF_MS.length) - 1;
  return BACKOFF_MS[i]!;
}

/**
 * P11：带 ±20% 抖动的退避（避免多端同时在线/同秒断线时齐步重连打爆公共 broker）。
 * 纯函数可注入随机源；nextBackoffMs 保持确定性表供既有门禁断言。
 */
export function nextBackoffMsWithJitter(attempt: number, rand: () => number = Math.random): number {
  const base = nextBackoffMs(attempt);
  const raw = typeof rand === 'function' ? Number(rand()) : 0.5;
  const r = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  return Math.round(base * (0.8 + 0.4 * r));
}

export type LivenessTrigger = 'online' | 'visible';

export interface LivenessHandlers {
  onOnline?: () => void;
  onVisible?: () => void;
}

/** 可注入监听环境（默认取浏览器 window/document；node 测试传假对象） */
export interface LivenessEnv {
  win?: { addEventListener: (t: string, f: () => void) => void; removeEventListener: (t: string, f: () => void) => void } | null;
  doc?: {
    addEventListener: (t: string, f: () => void) => void;
    removeEventListener: (t: string, f: () => void) => void;
    visibilityState?: string;
  } | null;
  now?: () => number;
  /** 两触发之间的最小间隔（合并 online + visible 连发），默认 1200ms */
  minGapMs?: number;
}

/**
 * 挂 `online` 与 `visibilitychange(=visible)` 监听；返回 detach。
 * - 挂载时**不**触发（不干扰首次加载）。
 * - minGapMs 内多次触发只执行第一次（online 后紧跟 visible 不会重复发起）。
 * - 回调异常吞掉不影响浏览器事件分发。
 */
export function attachLiveness(handlers: LivenessHandlers = {}, env: LivenessEnv = {}): () => void {
  const win = env.win !== undefined ? env.win : (typeof window !== 'undefined' ? (window as unknown as LivenessEnv['win']) : null);
  const doc = env.doc !== undefined ? env.doc : (typeof document !== 'undefined' ? (document as unknown as LivenessEnv['doc']) : null);
  const now = env.now || (() => Date.now());
  const minGap = env.minGapMs != null ? env.minGapMs : 1200;
  let lastFire = -Infinity;

  const fire = (kind: LivenessTrigger): void => {
    const t = now();
    if (t - lastFire < minGap) return;
    lastFire = t;
    try {
      if (kind === 'online') handlers.onOnline?.();
      else handlers.onVisible?.();
    } catch (e) { /* 忽略回调异常，避免打断事件分发 */ }
  };
  const onOnline = (): void => fire('online');
  const onVisibility = (): void => {
    try {
      if (doc && doc.visibilityState === 'visible') fire('visible');
    } catch (e) { /* 忽略 */ }
  };

  try { win?.addEventListener('online', onOnline); } catch (e) { /* 忽略 */ }
  try { doc?.addEventListener('visibilitychange', onVisibility); } catch (e) { /* 忽略 */ }

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    try { win?.removeEventListener('online', onOnline); } catch (e) { /* 忽略 */ }
    try { doc?.removeEventListener('visibilitychange', onVisibility); } catch (e) { /* 忽略 */ }
  };
}
