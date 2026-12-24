/**
 * src/core/flip/board.ts —— 4×8 暗棋棋盘
 *
 * 契约：docs/flip/01-模块契约.md §2
 * 🔴 dark / stack 变体结构上不携带暗棋身份字段（无 d / type / side / id）。
 */
import type { FlipCoord, FlipPiece } from './constants.ts';
import {
  assertCanonicalFlipPiece, FLIP_CELLS, flipFromIndex, flipIndex, inFlipBoard
} from './constants.ts';

export type FlipCell =
  | { k: 'empty' }
  | { k: 'dark' }
  | { k: 'open'; p: FlipPiece }
  | { k: 'stack'; p: FlipPiece };

/** 运行时校验格态：拒绝暗格/空格夹带任何身份字段 */
export function assertFlipCell(value: unknown, label = '格'): asserts value is FlipCell {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}非法：必须为对象`);
  }
  const keys = Object.keys(value);
  const cell = value as Record<string, unknown>;
  if (cell.k === 'empty' || cell.k === 'dark') {
    if (keys.length !== 1) {
      throw new Error(`${label}非法：${cell.k} 格只允许 k 字段（暗棋身份不存在）`);
    }
    return;
  }
  if (cell.k === 'open' || cell.k === 'stack') {
    if (keys.length !== 2 || !keys.includes('p')) {
      throw new Error(`${label}非法：${cell.k} 格只允许 k 与 p 字段`);
    }
    assertCanonicalFlipPiece(cell.p, `${label}.p`);
    return;
  }
  throw new Error(`${label}非法：未知格态 ${String(cell.k)}`);
}

function copyCell(cell: FlipCell): FlipCell {
  assertFlipCell(cell);
  return cell.k === 'open' || cell.k === 'stack'
    ? { k: cell.k, p: { ...cell.p } }
    : { k: cell.k };
}

export class FlipBoard {
  cells: FlipCell[];

  constructor(cells?: FlipCell[]) {
    if (cells === undefined) {
      this.cells = Array.from({ length: FLIP_CELLS }, (): FlipCell => ({ k: 'dark' }));
      return;
    }
    if (cells.length !== FLIP_CELLS) {
      throw new Error(`FlipBoard 格数必须为 ${FLIP_CELLS}，实际 ${cells.length}`);
    }
    this.cells = cells.map((c, i) => assertFlipCellReturn(c, i));
  }

  static index(file: number, rank: number): number {
    return flipIndex(file, rank);
  }

  static inBoard(file: number, rank: number): boolean {
    return inFlipBoard(file, rank);
  }

  /** 32 格全 dark（开局无空格） */
  static createInitial(): FlipBoard {
    return new FlipBoard();
  }

  get(file: number, rank: number): FlipCell {
    const i = flipIndex(file, rank);
    return this.cells[i]!;
  }

  set(file: number, rank: number, cell: FlipCell): void {
    const i = flipIndex(file, rank);
    this.cells[i] = copyCell(cell);
  }

  clone(): FlipBoard {
    return new FlipBoard(this.cells.map(c => copyCell(c)));
  }

  /** 公开态规范串：每格 e / d / o:<id> / s:<id>，'|' 连接 */
  hash(): string {
    return this.cells.map(cell => {
      switch (cell.k) {
        case 'empty': return 'e';
        case 'dark': return 'd';
        case 'open': return `o:${cell.p.id}`;
        case 'stack': return `s:${cell.p.id}`;
      }
    }).join('|');
  }
}

function assertFlipCellReturn(cell: FlipCell, i: number): FlipCell {
  assertFlipCell(cell, `cells[${i}]`);
  return copyCell(cell);
}

/** 便于按坐标读取（不改变 FlipBoard 接口） */
export function flipBoardAt(board: FlipBoard, c: FlipCoord): FlipCell {
  return board.get(c.file, c.rank);
}

/** 从一维索引取格 */
export function flipBoardAtIdx(board: FlipBoard, i: number): FlipCell {
  flipFromIndex(i);
  return board.cells[i]!;
}
