/**
 * rateLimit.ts —— 入站令牌桶（A8 迁入 shared：纯逻辑零依赖，im/net/ui 均可正向依赖）（深度分析 R-06：对端刷消息导致主线程卡顿/写盘风暴）
 *
 * 零依赖纯逻辑：可注入时间（now 毫秒），门禁可直接断言正/负样本。
 * 每个会话（ChatSession）各持一份：host↔guest、host↔each spectator 互不挤占额度。
 */
export interface InboundRateLimiter {
  /** 取一个令牌：允许返回 true 并扣减；超限返回 false（调用方丢弃该帧）。 */
  tryTake(nowMs: number): boolean;
  /** 当前剩余令牌（诊断用）。 */
  tokens(): number;
}

export function createInboundRateLimiter(capacity = 5, refillPerSec = 5): InboundRateLimiter {
  const cap = Math.max(1, capacity);
  const rate = Math.max(0, refillPerSec);
  let tokens = cap;
  let last: number | null = null;
  return {
    tryTake(nowMs: number): boolean {
      if (!Number.isFinite(nowMs)) return false;
      if (last === null) last = nowMs;
      const elapsed = Math.max(0, (nowMs - last) / 1000);
      last = Math.max(last, nowMs);
      tokens = Math.min(cap, tokens + elapsed * rate);
      if (tokens >= 1) {
        tokens -= 1;
        return true;
      }
      return false;
    },
    tokens(): number { return tokens; }
  };
}

/**
 * C9：固定窗口突发闸（非聊天联机帧防刷屏/防弹幕护屏）—— 1s 窗口内计数超限即判违规。
 * 纯逻辑可注入时间；返回 allow()=false 时调用方应停局（协议违规），而不是逐帧弹 toast。
 */
export function createBurstGuard(maxPerWindow: number, windowMs = 1000): { allow(nowMs: number): boolean } {
  const max = Math.max(1, Math.floor(maxPerWindow));
  const win = Math.max(1, windowMs);
  let windowStart: number | null = null;
  let count = 0;
  return {
    allow(nowMs: number): boolean {
      if (!Number.isFinite(nowMs)) return false;
      if (windowStart === null || nowMs - windowStart >= win) {
        windowStart = nowMs;
        count = 0;
      }
      count += 1;
      return count <= max;
    }
  };
}
