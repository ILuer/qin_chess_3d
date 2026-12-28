/**
 * loopFramePolicy.ts —— 大循环纯决策（T-35，阶段 2a）
 *
 * 从 main.ts `startLoop()` 抽出 5 处无副作用判定：帧时间片派生、弹幕/战绩座位同步触发、
 * T-IM 握手看门狗、悔棋按钮 busy 下降沿、主循环异常日志去抖。
 * 本模块零 import / 零 three / 零 DOM / 零副作用；所有副作用（last 回写、routSequence.update、
 * syncChatSeats / driveChatHandshake / syncControls / console.error）仍留在 main.ts 薄壳，
 * 且渲染调用顺序、markOrder 与 shouldThrottleIdle 锚点逐字不变。
 */

/** 单帧时间片快照：dt 为墙钟上限 0.05s，worldDt/charDt 为角色世界时间，envDt 为环境时间。 */
export interface FrameTiming {
  dt: number;
  effectiveDt: number;
  worldDt: number;
  charDt: number;
  envDt: number;
}

/** T-IM 聊天握手看门狗的只读上下文（布尔化后传入，策略不碰 net / chatSession 对象）。 */
export interface ChatHandshakeContext {
  modeRole: string | null | undefined;
  identity: unknown;
  chatSessionNotReady: boolean;
  anySpectatorChatNotReady: boolean;
}

/**
 * 帧时间片派生（严格等价原 startLoop 内联表达式）：
 * · dt 墙钟钳位 0.05s（防长帧/后台回切炸物理）
 * · effectiveDt = dt * timeScale * (routActive ? 0 : 1)（hitstop / 终局 GroupBeat 冻结角色世界）
 * · worldDt / charDt 恒等于 effectiveDt（保留 X12 双乘防守的字面接线）
 * · envDt 在 routActive 时走墙钟 dt（粒子 / 旗 / 光尘仍推进）
 */
export function planFrameTiming(
  now: number,
  lastMs: number,
  timeScale: number,
  routActive: boolean
): FrameTiming {
  const dt = Math.min(0.05, (now - lastMs) / 1000);
  const effectiveDt = dt * timeScale * (routActive ? 0 : 1);
  const worldDt = effectiveDt;
  const charDt = worldDt;
  const envDt = routActive ? dt : effectiveDt;
  return { dt, effectiveDt, worldDt, charDt, envDt };
}

/** 弹幕/战绩阵营色同步触发：gameIndex 唯一真源变化即刷新（null 与 number 比较同原语义）。 */
export function shouldSyncChatSeats(
  currentGameIndex: number | null,
  prevGameIndex: number | null
): boolean {
  return currentGameIndex !== prevGameIndex;
}

/**
 * T-IM 握手看门狗：每 1s 节流窗口内，仅当联机身份已就位且本机或任一观众 chatSession 未 ready
 * 时重驱幂等握手帧，兜住"首帧在通道 open 前被丢弃"的时序死锁。
 */
export function shouldDriveChatHandshake(
  now: number,
  lastAt: number,
  ctx: ChatHandshakeContext
): boolean {
  return now - lastAt > 1000
    && !!ctx.modeRole
    && !!ctx.identity
    && (ctx.chatSessionNotReady || ctx.anySpectatorChatNotReady);
}

/** T-011 悔棋按钮刷新：busy 由 true → false 的下降沿补一次 syncControls()。 */
export function shouldRefreshUndoOnBusyFall(prevBusy: boolean, busyNow: boolean): boolean {
  return prevBusy && !busyNow;
}

/** 主循环单帧异常日志去抖：同类错误 3s 内只报一次，避免每帧刷屏。 */
export function shouldLogLoopError(nowMs: number, lastErrAtMs: number): boolean {
  return nowMs - lastErrAtMs > 3000;
}
