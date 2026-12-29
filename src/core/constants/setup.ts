/**
 * setup.ts —— C-02 域 3：初始局面 / FEN 映射 / 子力价值
 * 经 `src/core/constants.ts` re-export 桶对外暴露。
 */
import { FILES, RED, BLACK, PT } from './geometry.ts';

// ---------------------------------------------------------------------------
// 初始局面
// ---------------------------------------------------------------------------

/** 标准初始局面 FEN（rank 0 -> rank 9，即黑方底线在前） */
export const INITIAL_FEN = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';

/** FEN 字母 -> 棋子类型 */
export const FEN_TO_TYPE = {
  k: PT.KING, a: PT.ADVISOR, b: PT.ELEPHANT, e: PT.ELEPHANT,
  n: PT.HORSE, h: PT.HORSE, r: PT.ROOK, c: PT.CANNON, p: PT.PAWN
};

/** 棋子类型 -> FEN 小写字母（黑），大写为红 */
export const TYPE_TO_FEN = {
  [PT.KING]: 'k', [PT.ADVISOR]: 'a', [PT.ELEPHANT]: 'b', [PT.HORSE]: 'n',
  [PT.ROOK]: 'r', [PT.CANNON]: 'c', [PT.PAWN]: 'p'
};

/**
 * 初始布局数组（与 FEN 等价的显式写法，便于阅读与单测）
 * 每项：[type, side, file, rank]
 */
export const INITIAL_LAYOUT: Array<[string, string, number, number]> = (() => {
  const back: string[] = [PT.ROOK, PT.HORSE, PT.ELEPHANT, PT.ADVISOR, PT.KING, PT.ADVISOR, PT.ELEPHANT, PT.HORSE, PT.ROOK];
  const out: Array<[string, string, number, number]> = [];
  // 黑方（rank 0 底线，rank 2 砲，rank 3 卒）
  for (let f = 0; f < FILES; f++) out.push([back[f]!, BLACK, f, 0]);
  out.push([PT.CANNON, BLACK, 1, 2], [PT.CANNON, BLACK, 7, 2]);
  for (const f of [0, 2, 4, 6, 8]) out.push([PT.PAWN, BLACK, f, 3]);
  // 红方（rank 9 底线，rank 7 炮，rank 6 兵）
  for (let f = 0; f < FILES; f++) out.push([back[f]!, RED, f, 9]);
  out.push([PT.CANNON, RED, 1, 7], [PT.CANNON, RED, 7, 7]);
  for (const f of [0, 2, 4, 6, 8]) out.push([PT.PAWN, RED, f, 6]);
  return out;
})();

// ---------------------------------------------------------------------------
// 子力价值（AI 评估 & UI 吃子陈列排序）
// ---------------------------------------------------------------------------

export const PIECE_VALUE = {
  [PT.KING]: 100000,
  [PT.ROOK]: 900,
  [PT.CANNON]: 450,
  [PT.HORSE]: 400,
  [PT.ELEPHANT]: 200,
  [PT.ADVISOR]: 200,
  [PT.PAWN]: 100
};
/** 过河兵价值 */
export const PAWN_CROSSED_VALUE = 200;
