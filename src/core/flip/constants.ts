/**
 * src/core/flip/constants.ts —— 秦风·迷阵（暗棋）纯逻辑常量与坐标
 *
 * 契约：docs/flip/01-模块契约.md §1
 * 依赖红线：纯数据 + 纯函数，禁 three、禁 DOM。
 *
 * 🔴 暗棋身份不存在：本模块只定义 32 枚明牌全集 FLIP_DECK，
 * 暗格在运行时不携带任何身份字段。
 */

export const FLIP_FILES = 4;
export const FLIP_RANKS = 8;
export const FLIP_CELLS = 32;
export const FLIP_GRID = 1.0;
export const FLIP_CHAIN_LEN = 64;

export type FlipSide = 'r' | 'b';
export type FlipCoord = { file: number; rank: number };
export interface FlipPiece {
  readonly id: number;
  readonly type: string;
  readonly side: FlipSide;
}

/** 规范牌面顺序：K,A,B,N,R,C,P（对应数量 1,2,2,2,2,2,5） */
const FLIP_TYPE_COUNTS: ReadonlyArray<readonly [string, number]> = [
  ['K', 1], ['A', 2], ['B', 2], ['N', 2], ['R', 2], ['C', 2], ['P', 5]
];
const FLIP_SIDES: readonly FlipSide[] = ['r', 'b'];

function buildFlipDeck(): readonly FlipPiece[] {
  const deck: FlipPiece[] = [];
  for (const side of FLIP_SIDES) {
    for (const [type, count] of FLIP_TYPE_COUNTS) {
      for (let n = 0; n < count; n++) {
        deck.push({ id: deck.length, type, side });
      }
    }
  }
  return Object.freeze(deck);
}

/** 32 枚全集，id 0..31，按 side(r→b)、type(K,A,B,N,R,C,P)、同型序号升序 */
export const FLIP_DECK: readonly FlipPiece[] = buildFlipDeck();

/** 棋盘坐标 -> 一维索引（rank * 4 + file） */
export function flipIndex(file: number, rank: number): number {
  if (!inFlipBoard(file, rank)) {
    throw new RangeError(`flipIndex 越界：(${file},${rank})`);
  }
  return rank * FLIP_FILES + file;
}

/** 一维索引 -> 棋盘坐标 */
export function flipFromIndex(i: number): FlipCoord {
  if (!Number.isInteger(i) || i < 0 || i >= FLIP_CELLS) {
    throw new RangeError(`flipFromIndex 越界：${i}`);
  }
  return { file: i % FLIP_FILES, rank: Math.floor(i / FLIP_FILES) };
}

/** 是否在 4×8 棋盘内 */
export function inFlipBoard(file: number, rank: number): boolean {
  return Number.isInteger(file) && Number.isInteger(rank) &&
    file >= 0 && file < FLIP_FILES && rank >= 0 && rank < FLIP_RANKS;
}

/** 棋盘坐标 -> 世界坐标（XZ 平面，以棋盘中心为原点） */
export function flipToWorld(file: number, rank: number): { x: number; z: number } {
  return {
    x: (file - 1.5) * FLIP_GRID,
    z: (rank - 3.5) * FLIP_GRID
  };
}

/** 世界坐标 -> 最近棋盘格；超出棋盘（含半格容差）返回 null */
export function flipFromWorld(x: number, z: number): FlipCoord | null {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  const file = Math.round(x / FLIP_GRID + 1.5);
  const rank = Math.round(z / FLIP_GRID + 3.5);
  return inFlipBoard(file, rank) ? { file, rank } : null;
}

/** 坐标规范键 */
export function flipCoordKey(c: FlipCoord): string {
  return `${c.file},${c.rank}`;
}

/** 取对方阵营 */
export function flipOpposite(side: FlipSide): FlipSide {
  return side === 'r' ? 'b' : 'r';
}

/**
 * 判断是否为规范棋子对象（精确 3 键 id/type/side，且与 FLIP_DECK[id] 完全一致）。
 * 供 board / pool / publicView 共用，防止脏 id 或夹带私货。
 */
export function isCanonicalFlipPiece(value: unknown): value is FlipPiece {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes('id') || !keys.includes('type') || !keys.includes('side')) {
    return false;
  }
  const p = value as Record<string, unknown>;
  if (!Number.isInteger(p.id) || (p.id as number) < 0 || (p.id as number) >= FLIP_DECK.length) return false;
  const deck = FLIP_DECK[p.id as number]!;
  return p.type === deck.type && p.side === deck.side;
}

/** 非规范棋子一律抛错 */
export function assertCanonicalFlipPiece(value: unknown, label = '棋子'): asserts value is FlipPiece {
  if (!isCanonicalFlipPiece(value)) {
    throw new Error(`${label}非法：必须为 FLIP_DECK 中的规范棋子（id/type/side 精确匹配）`);
  }
}
