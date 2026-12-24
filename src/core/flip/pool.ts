/**
 * src/core/flip/pool.ts —— 剩余牌池推导
 *
 * 契约：docs/flip/01-模块契约.md §3
 * 牌池 = FLIP_DECK − 当前明棋（open/stack 顶） − 已吃明棋，按 id 升序。
 * 🔴 暗棋身份不存在，牌池只能从公开信息推导。
 */
import type { FlipPiece } from './constants.ts';
import type { FlipBoard } from './board.ts';
import { assertCanonicalFlipPiece, FLIP_DECK } from './constants.ts';

/** 校验一组棋子无重复 id、无脏 id，且严格等于 FLIP_DECK 中的条目 */
function assertPieceSet(pieces: readonly FlipPiece[], label: string): Set<number> {
  const ids = new Set<number>();
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    assertCanonicalFlipPiece(p, `${label}[${i}]`);
    if (ids.has(p.id)) {
      throw new Error(`${label}含重复 id=${p.id}`);
    }
    ids.add(p.id);
  }
  return ids;
}

/**
 * 推导剩余牌池。重复 id / 脏 id / 已吃与明棋冲突一律抛错。
 */
export function derivePool(board: FlipBoard, captured: readonly FlipPiece[]): FlipPiece[] {
  const capturedIds = assertPieceSet(captured, 'captured');
  const visibleIds = new Set<number>();
  for (let i = 0; i < board.cells.length; i++) {
    const cell = board.cells[i]!;
    if (cell.k === 'open' || cell.k === 'stack') {
      assertCanonicalFlipPiece(cell.p, `board.cells[${i}].p`);
      if (visibleIds.has(cell.p.id)) {
        throw new Error(`board 含重复明棋 id=${cell.p.id}`);
      }
      visibleIds.add(cell.p.id);
    }
  }
  for (const id of capturedIds) {
    if (visibleIds.has(id)) {
      throw new Error(`id=${id} 同时出现在明棋与已吃列表中`);
    }
  }
  const used = new Set<number>([...visibleIds, ...capturedIds]);
  return FLIP_DECK.filter(p => !used.has(p.id)).map(p => ({ ...p }));
}

/** 规范牌池哈希：id 列表 ',' 连接；重复 / 脏 id 抛错 */
export function poolHash(pool: readonly FlipPiece[]): string {
  assertPieceSet(pool, 'pool');
  return pool.map(p => p.id).join(',');
}
