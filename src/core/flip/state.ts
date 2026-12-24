/**
 * src/core/flip/state.ts —— 对局状态、动作历史与胜负判定
 *
 * 契约：docs/flip/01-模块契约.md §6
 * - 翻棋占用回合；flipNo 单调递增，不随悔棋回退。
 * - 胜负：某方明棋数=0 且（可翻暗格数=0 或 牌池中该方子数=0）→ 负；
 *   有明棋但无任何合法动作（含翻棋）→ 困毙判负；无擒将概念。
 */
import type { FlipCoord, FlipPiece, FlipSide } from './constants.ts';
import type { FlipMove } from './rules.ts';
import { FlipBoard } from './board.ts';
import { flipOpposite, inFlipBoard, isCanonicalFlipPiece } from './constants.ts';
import { derivePool } from './pool.ts';
import { applyFlipMove, canFlipDarkCell, explainIllegalFlip, generateAllFlipMoves } from './rules.ts';

export type FlipAction =
  | { kind: 'flip'; cell: FlipCoord; piece: FlipPiece; flipNo: number; by: FlipSide }
  | { kind: 'move'; move: FlipMove; by: FlipSide };

export class FlipState {
  board: FlipBoard;
  captured: FlipPiece[];
  sideToMove: FlipSide;
  actions: FlipAction[];
  flipNo: number;
  gameIndex: number;

  constructor(opts?: { gameIndex?: number }) {
    this.board = FlipBoard.createInitial();
    this.captured = [];
    this.sideToMove = 'r';
    this.actions = [];
    this.flipNo = 0;
    this.gameIndex = opts?.gameIndex ?? 0;
  }

  clone(): FlipState {
    const s = new FlipState({ gameIndex: this.gameIndex });
    s.board = this.board.clone();
    s.captured = this.captured.map(p => ({ ...p }));
    s.sideToMove = this.sideToMove;
    s.actions = this.actions.map(a => a.kind === 'flip'
      ? { kind: 'flip', cell: { ...a.cell }, piece: { ...a.piece }, flipNo: a.flipNo, by: a.by }
      : { kind: 'move', move: {
        from: { ...a.move.from }, to: { ...a.move.to }, kind: a.move.kind,
        ...(a.move.captured ? { captured: { ...a.move.captured } } : {})
      }, by: a.by });
    s.flipNo = this.flipNo;
    return s;
  }

  /** 当前剩余牌池（公开可推导） */
  pool(): FlipPiece[] {
    return derivePool(this.board, this.captured);
  }

  /** 翻开一枚未被压的暗棋；piece 必须来自当前牌池 */
  applyFlip(cell: FlipCoord, piece: FlipPiece): boolean {
    if (!inFlipBoard(cell.file, cell.rank)) return false;
    if (!canFlipDarkCell(this.board.get(cell.file, cell.rank))) return false;
    if (!isCanonicalFlipPiece(piece)) return false;
    const pool = this.pool();
    const hit = pool.find(p => p.id === piece.id);
    if (!hit) return false;

    this.board.set(cell.file, cell.rank, { k: 'open', p: { ...hit } });
    this.flipNo += 1; // 单调不回退
    this.actions.push({
      kind: 'flip', cell: { file: cell.file, rank: cell.rank },
      piece: { ...hit }, flipNo: this.flipNo, by: this.sideToMove
    });
    this.sideToMove = flipOpposite(this.sideToMove);
    return true;
  }

  /** 走 / 压 / 吃，校验 sideToMove 与规则 */
  applyMove(move: FlipMove): boolean {
    if (!inFlipBoard(move.from.file, move.from.rank) || !inFlipBoard(move.to.file, move.to.rank)) {
      return false;
    }
    if (explainIllegalFlip(this.board, move.from, move.to, this.sideToMove) !== null) return false;

    const captured = applyFlipMove(this.board, {
      from: { ...move.from }, to: { ...move.to }, kind: move.kind,
      ...(move.captured ? { captured: { ...move.captured } } : {})
    });
    if (captured) this.captured.push(captured);
    this.actions.push({
      kind: 'move',
      move: {
        from: { ...move.from }, to: { ...move.to }, kind: move.kind,
        ...(captured ? { captured: { ...captured } } : {})
      },
      by: this.sideToMove
    });
    this.sideToMove = flipOpposite(this.sideToMove);
    return true;
  }

  /** 胜负判定；'playing' | 'win-r' | 'win-b' */
  status(): 'playing' | 'win-r' | 'win-b' {
    const pool = this.pool();
    let flippableDark = 0;
    const visibleCount: Record<FlipSide, number> = { r: 0, b: 0 };
    for (const cell of this.board.cells) {
      if (cell.k === 'dark') flippableDark++;
      else if (cell.k === 'open' || cell.k === 'stack') visibleCount[cell.p.side]++;
    }
    const poolCount: Record<FlipSide, number> = { r: 0, b: 0 };
    for (const p of pool) poolCount[p.side]++;

    // 先判行棋方（双方同时满足时行棋方负）
    for (const side of [this.sideToMove, flipOpposite(this.sideToMove)]) {
      const other = flipOpposite(side);
      if (visibleCount[side] === 0 && (flippableDark === 0 || poolCount[side] === 0)) {
        return `win-${other}`;
      }
      // 困毙：有明棋但无任何合法动作（含翻棋）
      if (visibleCount[side] > 0 && flippableDark === 0 &&
          generateAllFlipMoves(this.board, side).length === 0) {
        return `win-${other}`;
      }
    }
    return 'playing';
  }

  winner(): FlipSide | null {
    const st = this.status();
    return st === 'win-r' ? 'r' : st === 'win-b' ? 'b' : null;
  }
}
