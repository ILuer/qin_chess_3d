/**
 * wiringPolicy.ts —— main.ts 与玩法运行时之间的薄接线决策（阶段 2 / T-25）
 *
 * 零 three / DOM 依赖：把「拾取坐标回退 / 联机帧分流 / 认输帧序 /
 * 阴影异常自愈触发」抽为可注入的纯函数，使 G-03 剩余 main.ts 窄锚点
 * 改为行为断言 + 注入式负样本。
 */

/** 输入拾取：非迷阵态必须回退 9×10 fromWorld，防象棋无法走子 */
export function resolveBoardPickWorld(
  x: number,
  z: number,
  flipActive: boolean,
  flipFromWorld: (x: number, z: number) => any,
  xiangqiFromWorld: (x: number, z: number) => any
): any {
  return flipActive ? flipFromWorld(x, z) : xiangqiFromWorld(x, z);
}

/**
 * 联机帧分流：FlipWire 不看 flipRuntime.active（chain-tip 会在转场途中到达），
 * 且迷阵态拒绝象棋帧，避免串线。
 */
export function shouldRouteFlipWire(text: string, hasFlipRuntime: boolean, isFlipWireText: (t: string) => boolean): boolean {
  return !!hasFlipRuntime && isFlipWireText(text);
}
export function shouldRejectXiangqiWireInFlip(flipActive: boolean): boolean {
  return !!flipActive;
}

/** 认输同步帧序：必须先发 resign 再 fanout + exchangeScore，防对端战绩分叉停局 */
export const NET_RESIGN_WIRE_ORDER = ['send-resign', 'fanout-spectators', 'exchange-score'] as const;

export interface NetResignSyncDeps {
  encodeMatchWire(): string;
  sendPeer(text: string): boolean;
  fanoutSpectators(text: string): void;
  exchangeScore(): void;
  onDeliverFailed?(): void;
}

export function runNetResignSync(deps: NetResignSyncDeps): { text: string; delivered: boolean; steps: string[] } {
  const text = deps.encodeMatchWire();
  const steps: string[] = [];
  const delivered = deps.sendPeer(text);
  steps.push('send-resign');
  if (!delivered) deps.onDeliverFailed?.();
  deps.fanoutSpectators(text);
  steps.push('fanout-spectators');
  deps.exchangeScore();
  steps.push('exchange-score');
  return { text, delivered, steps };
}

/** 主循环阴影失效自愈触发：depthTexture=null 或 updateShadow 异常均需自愈 */
export function shouldRecoverShadowOnLoopError(msg: string): boolean {
  return msg.includes('depthTexture') || msg.includes('updateShadow');
}
