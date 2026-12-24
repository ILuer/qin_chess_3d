/**
 * src/core/flip/publicView.ts —— 公开视图投影与严检
 *
 * 契约：docs/flip/01-模块契约.md §8（v4.2 更正）
 * 🔴 dark 格只有 { k:'dark' }，绝无 type/side/id/p/pressed 字段；
 *    open 格的 pressed=true 表示下方压着未翻暗棋（board 的 stack），
 *    明棋顶子公开、下层暗棋身份不存在。
 * AI / 观众 / 快照唯一入口。
 */
import type { FlipCoord, FlipPiece, FlipSide } from './constants.ts';
import type { FlipState } from './state.ts';
import { assertCanonicalFlipPiece, FLIP_CELLS, FLIP_DECK, inFlipBoard } from './constants.ts';
import { sha256Hex } from './draw.ts';

export type FlipPublicCell =
  | { k: 'empty' }
  | { k: 'dark' }
  | { k: 'open'; p: FlipPiece; pressed: boolean };

export interface FlipPublicView {
  readonly mode: 'flip';
  readonly gameIndex: number;
  readonly cells: readonly FlipPublicCell[];
  readonly sideToMove: FlipSide;
  readonly pool: readonly FlipPiece[];
  readonly captured: readonly FlipPiece[];
  readonly flipNo: number;
  readonly actionCount: number;
  readonly lastFlip: FlipCoord | null;
}

const TOP_KEYS = [
  'mode', 'gameIndex', 'cells', 'sideToMove', 'pool', 'captured',
  'flipNo', 'actionCount', 'lastFlip'
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertExactKeys(obj: Record<string, unknown>, keys: readonly string[], label: string): void {
  const actual = Object.keys(obj);
  if (actual.length !== keys.length) {
    throw new Error(`${label}字段数非法：期望 ${keys.length}，实际 ${actual.length}（${actual.join(',')}）`);
  }
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) {
      throw new Error(`${label}缺少字段 ${k}`);
    }
  }
}

function copyPiece(p: FlipPiece): FlipPiece {
  return { id: p.id, type: p.type, side: p.side };
}

/** 由完整 FlipState 投影出公开视图（暗格不含任何身份） */
export function projectPublicView(state: FlipState): FlipPublicView {
  const cells: FlipPublicCell[] = state.board.cells.map(cell => {
    switch (cell.k) {
      case 'empty': return { k: 'empty' };
      case 'dark': return { k: 'dark' };
      case 'stack': return { k: 'open', p: copyPiece(cell.p), pressed: true };
      case 'open': return { k: 'open', p: copyPiece(cell.p), pressed: false };
    }
  });
  let lastFlip: FlipCoord | null = null;
  for (let i = state.actions.length - 1; i >= 0; i--) {
    const a = state.actions[i]!;
    if (a.kind === 'flip') {
      lastFlip = { file: a.cell.file, rank: a.cell.rank };
      break;
    }
  }
  return {
    mode: 'flip',
    gameIndex: state.gameIndex,
    cells,
    sideToMove: state.sideToMove,
    pool: state.pool().map(copyPiece),
    captured: state.captured.map(copyPiece),
    flipNo: state.flipNo,
    actionCount: state.actions.length,
    lastFlip
  };
}

/**
 * 严检公开视图：拒绝 dark 格身份字段、拒绝未知字段、拒绝非规范长度与非法牌池。
 * 不变量：
 *   open.p 全集 + captured + pool = FLIP_DECK 全集（32 枚不重不漏）；
 *   dark 格数 + open 且 pressed 格数 = pool.length = 32 − flipNo。
 */
export function assertPublicView(v: unknown): asserts v is FlipPublicView {
  if (!isPlainObject(v)) throw new Error('FlipPublicView 必须为对象');
  assertExactKeys(v, TOP_KEYS, 'FlipPublicView');

  if (v.mode !== 'flip') throw new Error('FlipPublicView.mode 必须为 "flip"');
  if (!Number.isInteger(v.gameIndex) || (v.gameIndex as number) < 0) {
    throw new Error('FlipPublicView.gameIndex 非法');
  }
  if (v.sideToMove !== 'r' && v.sideToMove !== 'b') {
    throw new Error('FlipPublicView.sideToMove 非法');
  }
  if (!Number.isInteger(v.flipNo) || (v.flipNo as number) < 0 || (v.flipNo as number) > FLIP_DECK.length) {
    throw new Error('FlipPublicView.flipNo 非法');
  }
  if (!Number.isInteger(v.actionCount) || (v.actionCount as number) < (v.flipNo as number)) {
    throw new Error('FlipPublicView.actionCount 非法');
  }

  if (!Array.isArray(v.cells) || v.cells.length !== FLIP_CELLS) {
    throw new Error(`FlipPublicView.cells 长度必须为 ${FLIP_CELLS}`);
  }
  const visibleIds = new Set<number>();
  let darkAndPressed = 0;
  for (let i = 0; i < v.cells.length; i++) {
    const cell = v.cells[i];
    const label = `cells[${i}]`;
    if (!isPlainObject(cell)) throw new Error(`${label} 必须为对象`);
    if (cell.k === 'empty') {
      assertExactKeys(cell, ['k'], label);
    } else if (cell.k === 'dark') {
      // 🔴 结构上禁止任何身份字段（type/side/id/p/pressed/d 等）
      assertExactKeys(cell, ['k'], label);
      darkAndPressed++;
    } else if (cell.k === 'open') {
      assertExactKeys(cell, ['k', 'p', 'pressed'], label);
      if (typeof cell.pressed !== 'boolean') throw new Error(`${label}.pressed 必须为 boolean`);
      assertCanonicalFlipPiece(cell.p, `${label}.p`);
      if (visibleIds.has(cell.p.id)) throw new Error(`${label}.p.id 重复：${cell.p.id}`);
      visibleIds.add(cell.p.id);
      if (cell.pressed) darkAndPressed++;
    } else {
      throw new Error(`${label} 未知格态：${String(cell.k)}`);
    }
  }

  if (!Array.isArray(v.pool) || !Array.isArray(v.captured)) {
    throw new Error('FlipPublicView.pool / captured 必须为数组');
  }
  const poolIds = new Set<number>();
  for (let i = 0; i < v.pool.length; i++) {
    const p = v.pool[i];
    assertCanonicalFlipPiece(p, `pool[${i}]`);
    if (poolIds.has(p.id)) throw new Error(`pool 含重复 id=${p.id}`);
    poolIds.add(p.id);
  }
  const capturedIds = new Set<number>();
  for (let i = 0; i < v.captured.length; i++) {
    const p = v.captured[i];
    assertCanonicalFlipPiece(p, `captured[${i}]`);
    if (capturedIds.has(p.id)) throw new Error(`captured 含重复 id=${p.id}`);
    capturedIds.add(p.id);
    if (poolIds.has(p.id)) throw new Error(`id=${p.id} 同时出现在 pool 与 captured`);
    if (visibleIds.has(p.id)) throw new Error(`id=${p.id} 同时出现在明棋与 captured`);
  }
  for (const id of visibleIds) {
    if (poolIds.has(id)) throw new Error(`id=${id} 同时出现在明棋与 pool`);
  }
  if (v.pool.length !== FLIP_DECK.length - (v.flipNo as number)) {
    throw new Error(`pool 长度与 flipNo 不符：期望 ${FLIP_DECK.length - (v.flipNo as number)}，实际 ${v.pool.length}`);
  }
  if (darkAndPressed !== v.pool.length) {
    throw new Error(`暗格+被压格数(${darkAndPressed}) 应等于 pool.length(${v.pool.length})`);
  }
  if (visibleIds.size + capturedIds.size + poolIds.size !== FLIP_DECK.length) {
    throw new Error('公开视图牌面集合不是 32 枚全集');
  }
  for (let id = 0; id < FLIP_DECK.length; id++) {
    if (!visibleIds.has(id) && !capturedIds.has(id) && !poolIds.has(id)) {
      throw new Error(`公开视图遗漏牌面 id=${id}`);
    }
  }

  if (v.lastFlip !== null) {
    if (!isPlainObject(v.lastFlip)) throw new Error('FlipPublicView.lastFlip 非法');
    assertExactKeys(v.lastFlip, ['file', 'rank'], 'lastFlip');
    if (!inFlipBoard(v.lastFlip.file as number, v.lastFlip.rank as number)) {
      throw new Error('FlipPublicView.lastFlip 坐标越界');
    }
  }
}

/** 规范化序列化（固定字段顺序，供哈希与双源比对） */
export function serializePublicView(v: FlipPublicView): string {
  assertPublicView(v);
  const canonical = {
    mode: v.mode,
    gameIndex: v.gameIndex,
    cells: v.cells.map(c => c.k === 'open'
      ? { k: 'open', p: { id: c.p.id, type: c.p.type, side: c.p.side }, pressed: c.pressed }
      : { k: c.k }),
    sideToMove: v.sideToMove,
    pool: v.pool.map(p => ({ id: p.id, type: p.type, side: p.side })),
    captured: v.captured.map(p => ({ id: p.id, type: p.type, side: p.side })),
    flipNo: v.flipNo,
    actionCount: v.actionCount,
    lastFlip: v.lastFlip ? { file: v.lastFlip.file, rank: v.lastFlip.rank } : null
  };
  return JSON.stringify(canonical);
}

/** 公开视图 sha256 hex */
export function publicViewHash(v: FlipPublicView): string {
  return sha256Hex(serializePublicView(v));
}
