/**
 * illegalMoveGuard.ts —— 对端连续非法走法频率闸（A-N3 / P1-5）
 *
 * 背景：对端持续发送非法走子目前只 toast 拒绝，恶意对端可不限次数消耗本地校验/渲染。
 * 判据：同一会话内对端非法走法在滑动窗口（默认 10s）内达到阈值（默认 10 次）→ hit() 返回 true，
 * 由调用方停局（DIVERGENCE）。纯逻辑 + 可注入时钟，供门禁行为断言与注入负样本。
 */
export interface IllegalMoveGuardOpts {
  /** 触发停局的窗口内次数上限（默认 10） */
  max?: number;
  /** 滑动窗口毫秒（默认 10000） */
  windowMs?: number;
  now?: () => number;
}

export class RemoteIllegalMoveGuard {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private hits: number[] = [];

  constructor(opts: IllegalMoveGuardOpts = {}) {
    this.max = opts.max ?? 10;
    this.windowMs = opts.windowMs ?? 10_000;
    this.now = opts.now ?? (() => Date.now());
  }

  /** 记录一次对端非法走法；返回 true 表示窗口内已达停局阈值（调用方应 netHalt）。 */
  hit(): boolean {
    const t = this.now();
    this.hits.push(t);
    const cutoff = t - this.windowMs;
    while (this.hits.length && this.hits[0]! < cutoff) this.hits.shift();
    return this.hits.length >= this.max;
  }

  /** 当前窗口内已记录次数（诊断/测试用） */
  count(): number { return this.hits.length; }

  reset(): void { this.hits.length = 0; }
}
