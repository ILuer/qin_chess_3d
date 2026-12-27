/**
 * matchResetPolicy.ts —— 对局复位纯决策（T-33，阶段 2a）
 *
 * 从 main.ts `resetBoardForMatch` 抽出「迷阵联机 / 标准象棋」分支判定、
 * 开局 toast 文案派生与联机清零字段真源；本模块零 three / 零 DOM / 零副作用，
 * 所有副作用（舞台复位、复盘退出、GameState 重建、HUD 刷新）仍留在 main.ts 薄壳。
 */

export interface MatchBoardResetInput {
  /** 迷阵联机态：棋盘与牌池由 flipRuntime 独占 */
  flipActive: boolean;
  /** 本局行棋方，来自 matchSession.sideToMove() */
  side: string;
  /** 当前局号，来自 matchSession.gameIndex */
  gameIndex: number;
  /** 执红座位昵称，来自 seatOwnerName(ms.redSeat()) */
  redSeatName: string;
}

export type MatchBoardResetPlan =
  | { kind: 'flip' }
  | { kind: 'xiangqi'; side: string; toastText: string };

/** 迷阵 / 象棋两条复位路径共用的联机清零字段（单一真源，杜绝双轨漂移）。 */
export interface MatchNetResetFields {
  gameRecorded: false;
  lastScoreDigest: null;
  historyBaseline: 0;
  halted: false;
}

/**
 * 对局复位策略：迷阵态不重建 9×10 GameState；
 * 标准象棋携带行棋方与逐字等价的开局提示文案。
 */
export function planMatchBoardReset(input: MatchBoardResetInput): MatchBoardResetPlan {
  if (input.flipActive) return { kind: 'flip' };
  return {
    kind: 'xiangqi',
    side: input.side,
    toastText: `第 ${input.gameIndex} 局开始：${input.redSeatName}执红先走`
  };
}

/** 两条复位路径共用的联机字段清零快照。 */
export function planMatchNetResetFields(): MatchNetResetFields {
  return { gameRecorded: false, lastScoreDigest: null, historyBaseline: 0, halted: false };
}
