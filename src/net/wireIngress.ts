/**
 * wireIngress.ts —— 联机收帧入口守卫（A9/G3：main.ts onNetWire 薄壳外迁 + 行为可测）
 *
 * 从 main.ts 的 onNetWire 抽出「入口前置门禁 → 入站突发闸（C9）→ try/catch 异常隔离（B4）」：
 *   - 非联机态 / 已停局 / 无会话 / 无控制器 → 直接丢弃（不计入突发窗口）；
 *   - 1s 窗口内帧数超限 → 判刷帧违规（由调用方停局），不再把该帧交给处理器；
 *   - 处理器抛出的任何异常都被吞掉并交给 onError（不得冒泡到 DataChannel 监听器 → window.onerror 白屏）。
 * 纯编排、零 DOM / 零 three / 零入口依赖：副作用全部由调用方注入，便于行为断言（见 check-wire-binding）。
 */
export interface NetWireIngressDeps {
  /** 入口前置门禁：true 表示当前不收帧（非联机 / halted / 无 controller / 无 matchSession） */
  isBlocked(): boolean;
  /** 入站突发闸：1s 窗口计数，超限返回 false（C9） */
  allowBurst(nowMs: number): boolean;
  /** 处理一帧文本；可能抛错 */
  handle(text: string): void;
  /** 突发闸违规：调用方应停局（不抛出） */
  onBurstViolation(): void;
  /** handle 抛错：调用方记日志 / 提示 / 停局（本函数不再抛出） */
  onError(err: unknown): void;
  /** 可注入时钟（默认 Date.now） */
  now?(): number;
}

/** 绑定依赖生成收帧入口 `(text) => void`（onNetWire 的等价薄壳）。 */
export function createNetWireIngress(d: NetWireIngressDeps): (text: string) => void {
  const now = d.now ?? Date.now;
  return (text: string): void => {
    if (d.isBlocked()) return;
    if (!d.allowBurst(now())) {
      d.onBurstViolation();
      return;
    }
    try {
      d.handle(text);
    } catch (err) {
      d.onError(err);
    }
  };
}
