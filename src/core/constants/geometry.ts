/**
 * geometry.ts —— C-02 域 1：棋盘几何 / 棋子规格 / 阵营类型 / 坐标映射
 * 纯数据 + 纯函数，**不依赖 Three.js**，可被 Web Worker 与 node 直接加载。
 * 经 `src/core/constants.ts` re-export 桶对外暴露，扇入模块 import 路径不变。
 */

// ---------------------------------------------------------------------------
// 1. 棋盘尺寸与坐标系
// ---------------------------------------------------------------------------

/** 纵线数（列）：file 0..8，红方视角从左到右 */
export const FILES = 9;
/** 横线数（行）：rank 0 = 黑方底线，rank 9 = 红方底线 */
export const RANKS = 10;
/** 格距（世界单位） */
export const GRID = 1.0;
/** 格子总数 */
export const CELLS = FILES * RANKS;

/** 棋盘可视半宽 / 半深（不含边框） */
export const BOARD_HALF_W = (FILES - 1) * GRID / 2;   // 4.0
export const BOARD_HALF_D = (RANKS - 1) * GRID / 2;   // 4.5

/** 河界所在的世界 Z（rank 4 与 rank 5 之间） */
export const RIVER_Z = 0;

/** 九宫范围：file 3..5 */
export const PALACE_FILE_MIN = 3;
export const PALACE_FILE_MAX = 5;
/** 黑方九宫 rank 0..2；红方九宫 rank 7..9 */
export const PALACE_BLACK = { rankMin: 0, rankMax: 2 };
export const PALACE_RED = { rankMin: 7, rankMax: 9 };

// ---------------------------------------------------------------------------
// 2. 棋子规格（美术包围盒约束）
// ---------------------------------------------------------------------------

export const PIECE_BASE_RADIUS = 0.40;
export const PIECE_HEIGHT = 0.90;
export const PIECE_MAX_RADIUS = 0.44;

// ---------------------------------------------------------------------------
// 3. 阵营与棋子类型
// ---------------------------------------------------------------------------

export const RED = 'r';
export const BLACK = 'b';

/** 棋子类型 ID（字符串常量，全项目统一） */
export const PT = {
  KING: 'K',
  ADVISOR: 'A',
  ELEPHANT: 'B',
  HORSE: 'N',
  ROOK: 'R',
  CANNON: 'C',
  PAWN: 'P'
};

/** 所有棋子类型的数组形式，便于遍历 */
export const PIECE_TYPES = [PT.KING, PT.ADVISOR, PT.ELEPHANT, PT.HORSE, PT.ROOK, PT.CANNON, PT.PAWN];

/** 取对方阵营 */
export function opposite(side: string): string {
  return side === RED ? BLACK : RED;
}

// ---------------------------------------------------------------------------
// 4. 坐标转换（唯一实现，全员必须调用这里）
// ---------------------------------------------------------------------------

/**
 * 棋盘坐标 -> 世界坐标（XZ 平面，棋子站在 y = 0 之上）
 * @param {number} file 0..8
 * @param {number} rank 0..9
 * @returns {{x:number, z:number}}
 */
export function toWorld(file: number, rank: number): { x: number, z: number } {
  return { x: (file - 4) * GRID, z: (rank - 4.5) * GRID };
}

/** 当前棋盘格→世界映射：默认 9×10 toWorld；迷阵态由 flipRuntime 覆写为 flipToWorld */
let _coordMapper: (file: number, rank: number) => { x: number; z: number } = toWorld;
export function setCoordMapper(fn?: ((file: number, rank: number) => { x: number; z: number }) | null): void {
  _coordMapper = fn || toWorld;
}
export function cellWorld(file: number, rank: number): { x: number; z: number } {
  return _coordMapper(file, rank);
}

/**
 * 世界坐标 -> 最近的棋盘坐标；超出棋盘（含半格容差）返回 null
 * @param {number} x
 * @param {number} z
 * @returns {{file:number, rank:number}|null}
 */
export function fromWorld(x: number, z: number): { file: number, rank: number } | null {
  const file = Math.round(x / GRID + 4);
  const rank = Math.round(z / GRID + 4.5);
  if (file < 0 || file >= FILES || rank < 0 || rank >= RANKS) return null;
  return { file, rank };
}

/** 棋盘坐标 -> 一维索引 */
export function toIndex(file: number, rank: number): number {
  return rank * FILES + file;
}

/** 一维索引 -> 棋盘坐标 */
export function fromIndex(index: number): { file: number, rank: number } {
  return { file: index % FILES, rank: Math.floor(index / FILES) };
}

/** 是否在棋盘内 */
export function inBoard(file: number, rank: number): boolean {
  return file >= 0 && file < FILES && rank >= 0 && rank < RANKS;
}
