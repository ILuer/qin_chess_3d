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

/** G-03b：拾取半径覆写（迷阵 4×8 由 game.pickRadius 覆写，防跨格误拾） */
export function resolvePickRadius(
  pickRadius: number | null | undefined,
  coarseRadius: number,
  topY: number,
  scale = 1
): number {
  return Math.max(pickRadius ?? coarseRadius, topY * (pickRadius != null ? 0.45 : 0.62)) * (scale || 1);
}

/** G-03b：象棋对局进行中判定须排除恢复的本地存档（historyBaseline）与终局 */
export function isXiangqiNetGameInProgress(input: {
  historyLength: number;
  historyBaseline: number;
  gameOver: boolean;
}): boolean {
  return input.historyLength > input.historyBaseline && !input.gameOver;
}

/** G-03b：chain-tip 须按发件座位（host/guest）存验证器，且同 tip 幂等忽略 */
export function planChainTipVerifier(input: {
  seat: string;
  tip: string;
  knownTip: string | null;
  hexToBytes(tip: string): Uint8Array | null;
}): { seat: string; bytes: Uint8Array } | null {
  if (input.seat !== 'host' && input.seat !== 'guest') return null;
  if (input.knownTip === input.tip) return null;
  // A5/A7：本局已收到过该座位链尖后禁止换链——不同 tip 不是「更新」，而是试图临场选链
  if (input.knownTip !== null) return null;
  const bytes = input.hexToBytes(input.tip);
  return bytes ? { seat: input.seat, bytes } : null;
}

/**
 * A5/A7 哈希链锁尖：每座位每局只允许发布一次 chain-tip。
 * 首次 → accept；同 tip 重发 → ignore（幂等）；已有不同 tip → halt（协议禁止中途换链）。
 */
export type ChainTipLockDecision =
  | { action: 'accept'; seat: 'host' | 'guest'; bytes: Uint8Array }
  | { action: 'ignore'; reason: string }
  | { action: 'halt'; reason: string };

export function planChainTipLock(input: {
  seat: string;
  tip: string;
  knownTip: string | null;
  hexToBytes(tip: string): Uint8Array | null;
}): ChainTipLockDecision {
  if (input.seat !== 'host' && input.seat !== 'guest') {
    return { action: 'ignore', reason: '非棋手席位链尖' };
  }
  const bytes = input.hexToBytes(input.tip);
  if (!bytes) return { action: 'ignore', reason: '链尖格式非法' };
  if (input.knownTip === null) return { action: 'accept', seat: input.seat, bytes };
  if (input.knownTip === input.tip) return { action: 'ignore', reason: '重复链尖（幂等）' };
  return { action: 'halt', reason: '对端在局中更换哈希链链尖（协议禁止换链）' };
}

/** G-03b：startNetChain 保留转场途中到的对端链尖/验证器，且为自身座位建验证器 */export function planStartNetChainVerifiers(input: {
  seat: string;
  selfTip: string;
  savedTips: { host: string | null; guest: string | null };
  savedVerifiers: { host: any; guest: any };
  createVerifier(tip: Uint8Array): any;
  selfBytes: Uint8Array;
}): {
  tips: { host: string | null; guest: string | null };
  verifiers: { host: any; guest: any };
} {
  const seat = input.seat === 'host' ? 'host' : 'guest';
  const peer = seat === 'host' ? 'guest' : 'host';
  const tips = { host: null, guest: null } as { host: string | null; guest: string | null };
  const verifiers = { host: null, guest: null } as { host: any; guest: any };
  tips[seat] = input.selfTip;
  verifiers[seat] = input.createVerifier(input.selfBytes);
  if (input.savedTips[peer] && input.savedVerifiers[peer]) {
    tips[peer] = input.savedTips[peer];
    verifiers[peer] = input.savedVerifiers[peer];
  }
  return { tips, verifiers };
}

/**
 * C1/N3：翻牌请求（flip-intent）发送方必须是在行棋方席位的棋手（与 flip-move 同一口径）。
 * 此前 flip-intent 只校验 gameIndex / flipNo / 目标暗格，不校验发件方=行棋方 ⟹ 对手可在你的回合
 * 强发 flip-intent，你的端自动 reveal+resolve+commit，白送对手一个回合并偷走一手。
 */
export type FlipActorGate = { action: 'accept' } | { action: 'ignore'; reason: string };

export function planFlipIntentGate(i: {
  sender: string;
  sideToMove: string;
  seatColorOf(seat: 'host' | 'guest'): string | null;
  flipNo: number;
  expectedFlipNo: number;
}): FlipActorGate {
  if (i.flipNo !== i.expectedFlipNo) return { action: 'ignore', reason: 'flipNo 非当前待翻' };
  if (i.sender !== 'host' && i.sender !== 'guest') return { action: 'ignore', reason: '非棋手席位' };
  const color = i.seatColorOf(i.sender);
  if (!color || color !== i.sideToMove) return { action: 'ignore', reason: '非行棋方席位不得发起翻牌' };
  return { action: 'accept' };
}

/**
 * C1/N3：链节揭示（chain-reveal）只接受「当前待翻 flipNo 且本端已登记翻牌意图」的揭示。
 * 注：揭示由双方各自发出（行棋方发起、对端回应时同样 revealLocal），故不按行棋方限制发送席，
 * 而是要求 flipNo === state.flipNo+1 且 pendingIntents 已含该 flipNo，阻断抢跑/预种揭示。
 */
export function planChainRevealGate(i: {
  sender: string;
  flipNo: number;
  expectedFlipNo: number;
  hasPendingIntent: boolean;
}): FlipActorGate {
  if (i.sender !== 'host' && i.sender !== 'guest') return { action: 'ignore', reason: '非棋手席位' };
  if (i.flipNo !== i.expectedFlipNo) return { action: 'ignore', reason: 'flipNo 非当前待翻' };
  if (!i.hasPendingIntent) return { action: 'ignore', reason: '无对应翻牌请求的链节揭示' };
  return { action: 'accept' };
}
