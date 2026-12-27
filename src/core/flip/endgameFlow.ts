/**
 * endgameFlow.ts —— 迷阵终局 / 认输 / 重开 / 第二回合的纯策略（G-03 / T-21）
 *
 * 零 three / DOM / WebRTC 依赖；从 FlipRuntime 抽出可导入的纯决策，
 * 使 check-flip-endgame 以行为断言取代 14 文件源码文本扫描。
 */
import { flipOpposite, type FlipSide } from './constants.ts';

export interface FlipEndReason {
  winner: FlipSide;
  loser: FlipSide;
  by: 'resign' | 'rout';
}

export interface FlipPublicViewLike {
  cells: ReadonlyArray<{ k: string; p?: { side: FlipSide } }>;
  flipNo: number;
  pool: ReadonlyArray<unknown>;
}

export interface FlipGameOverInfo {
  title: string;
  detail: string;
  tone: 'win' | 'lose' | 'draw';
  stats: Array<[string, string]>;
  canNext: boolean;
  nextText: string;
}

export function flipSideName(s: FlipSide): string {
  return s === 'r' ? '红方' : '黑方';
}

/** 认输帧：迷阵专用 flip-resign，不复用 9×10 netResign */
export function buildFlipResignWire(seat: 'host' | 'guest', gameIndex: number): {
  t: 'flip-resign'; gameIndex: number; from: 'host' | 'guest';
} {
  return { t: 'flip-resign', gameIndex, from: seat };
}

/** 对端收到 flip-resign 的准入判据：同局号、合法座位、无既有终局、未终局 */
export function shouldAcceptFlipResign(input: {
  kind: string;
  wire: { gameIndex?: number; from?: string };
  gameIndex: number;
  hasState: boolean;
  hasEndReason: boolean;
  isGameOver: boolean;
}): boolean {
  return input.kind === 'flip-resign'
    && input.wire.gameIndex === input.gameIndex
    && input.hasState
    && !input.hasEndReason
    && !input.isGameOver
    && (input.wire.from === 'host' || input.wire.from === 'guest');
}

/** 认输帧的败方由座位阵营色派生，胜方取反 */
export function deriveResignEndReason(from: 'host' | 'guest', seatColor: (seat: 'host' | 'guest') => FlipSide): FlipEndReason {
  const loser = seatColor(from);
  return { winner: flipOpposite(loser), loser, by: 'resign' };
}

/** 终局面板信息只能由公开视图派生，不读取暗棋身份或 9×10 GameState */
export function buildFlipGameOverInfo(input: {
  view: FlipPublicViewLike | null | undefined;
  end: FlipEndReason | null | undefined;
  mySide: FlipSide | null;
  isNet: boolean;
  isHost: boolean;
  netHalted: boolean;
}): FlipGameOverInfo | null {
  const { view, end, mySide } = input;
  if (!view || !end) return null;
  const tone: 'win' | 'lose' | 'draw' = !mySide ? 'draw' : (end.winner === mySide ? 'win' : 'lose');
  const visible: Record<FlipSide, number> = { r: 0, b: 0 };
  for (const cell of view.cells) if (cell.k === 'open' && cell.p) visible[cell.p.side]++;
  return {
    title: `${flipSideName(end.winner)}胜`,
    detail: end.by === 'resign'
      ? `陷棋终局 · ${flipSideName(end.loser)}认输`
      : `陷棋终局 · ${flipSideName(end.loser)}溃散（无明棋可战 / 困毙）`,
    tone,
    stats: [
      ['终局方式', end.by === 'resign' ? '认输' : '溃散'],
      ['翻棋次数', String(view.flipNo)],
      ['牌池余量', String(view.pool.length)],
      ['红方明棋', String(visible.r)],
      ['黑方明棋', String(visible.b)]
    ],
    // 联机房主且未停局时开放「开下一局」；客端显示局间提示但不显示按钮
    canNext: input.isNet && input.isHost && !input.netHalted,
    nextText: ''
  };
}

/** AI 动作落定后的分支决策：aiBusy 必须在终局分支之前清零（防第二回合死锁） */
export function planAfterAction(input: { hasState: boolean; status: string }): {
  unlockAi: boolean;
  finishWithRout: boolean;
  syncControls: boolean;
} {
  if (!input.hasState) return { unlockAi: false, finishWithRout: false, syncControls: false };
  return {
    unlockAi: true,
    finishWithRout: input.status !== 'playing',
    syncControls: input.status === 'playing'
  };
}

/** 第二回合协议顺序：先广播 flip-next 同步局号，再复位本地局面、再建链发 chain-tip */
export const NEXT_GAME_STEPS = ['broadcast-flip-next', 'resetLocalGame', 'startNetChain'] as const;

export function buildFlipNextWire(gameIndex: number): { t: 'flip-next'; gameIndex: number; from: 'host' } {
  return { t: 'flip-next', gameIndex, from: 'host' };
}
