/**
 * src/core/flip/rules.ts —— 秦风·迷阵（暗棋）走 / 吃 / 压 / 翻 资格判定
 *
 * 契约：docs/flip/01-模块契约.md §4（含用户 v4.1 裁定）
 * - A/B/N 斜 1 格；P 横竖 1 格；K 横竖 1 格到空/暗、8 邻敌明可吃。
 * - R/C 非吃子移动仅横竖 1 格（到空/暗）；吃子按射线：
 *   R 沿 4 正方向越过空/暗格遇第一枚明棋（敌吃、己止）；
 *   C 沿 4 正方向第一枚明棋作炮架（敌我均可），其后越过空/暗遇第一枚明棋，敌吃。
 * - 暗棋不阻挡、不可作炮架；所有明棋可压暗棋；叠放上限 1 明 + 1 暗。
 */
import type { FlipCoord, FlipPiece, FlipSide } from './constants.ts';
import type { FlipBoard, FlipCell } from './board.ts';
import { flipCoordKey, flipOpposite, inFlipBoard } from './constants.ts';

export interface FlipMove {
  from: FlipCoord;
  to: FlipCoord;
  kind: 'move' | 'stack' | 'capture';
  captured?: FlipPiece;
}

const ORTH: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIAG: ReadonlyArray<readonly [number, number]> = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const EIGHT: ReadonlyArray<readonly [number, number]> = [...ORTH, ...DIAG];

/** 仅 cell.k === 'dark' 时可翻（被压住的暗棋 k === 'stack' 不可翻） */
export function canFlipDarkCell(cell: FlipCell): boolean {
  return cell.k === 'dark';
}

/** 目标格落点类型（仅考虑空 / 暗 / 敌明） */
function targetKind(cell: FlipCell, side: FlipSide): { kind: FlipMove['kind']; captured?: FlipPiece } | null {
  if (cell.k === 'empty') return { kind: 'move' };
  if (cell.k === 'dark') return { kind: 'stack' };
  // open / stack 顶上是明棋
  if (cell.p.side === side) return null;
  return { kind: 'capture', captured: { ...cell.p } };
}

function makeMove(from: FlipCoord, to: FlipCoord, cell: FlipCell, side: FlipSide): FlipMove | null {
  const t = targetKind(cell, side);
  if (!t) return null;
  return t.captured
    ? { from: { ...from }, to: { ...to }, kind: t.kind, captured: t.captured }
    : { from: { ...from }, to: { ...to }, kind: t.kind };
}

type OpenFlipCell = { k: 'open'; p: FlipPiece } | { k: 'stack'; p: FlipPiece };

/** 沿 4 正方向步进，跳过空/暗格，返回第一枚明棋的坐标与格态 */
function firstOpenOnRay(
  board: FlipBoard, from: FlipCoord, dir: readonly [number, number]
): { to: FlipCoord; cell: OpenFlipCell } | null {
  for (let step = 1; ; step++) {
    const file = from.file + dir[0] * step;
    const rank = from.rank + dir[1] * step;
    if (!inFlipBoard(file, rank)) return null;
    const cell = board.get(file, rank);
    if (cell.k === 'open' || cell.k === 'stack') return { to: { file, rank }, cell };
  }
}

/**
 * 生成某格明棋的全部合法着法（不含翻棋）。
 * 起点须为 open / stack 且顶上明棋属于 side。
 */
export function generateFlipMoves(board: FlipBoard, from: FlipCoord, side: FlipSide): FlipMove[] {
  if (!inFlipBoard(from.file, from.rank)) return [];
  const src = board.get(from.file, from.rank);
  if (src.k !== 'open' && src.k !== 'stack') return [];
  if (src.p.side !== side) return [];

  const type = src.p.type;
  const out: FlipMove[] = [];
  const push = (to: FlipCoord): void => {
    if (!inFlipBoard(to.file, to.rank)) return;
    const cell = board.get(to.file, to.rank);
    const m = makeMove(from, to, cell, side);
    if (m) out.push(m);
  };

  if (type === 'A' || type === 'B' || type === 'N') {
    for (const d of DIAG) push({ file: from.file + d[0], rank: from.rank + d[1] });
    return sortMoves(out);
  }

  if (type === 'P') {
    for (const d of ORTH) push({ file: from.file + d[0], rank: from.rank + d[1] });
    return sortMoves(out);
  }

  if (type === 'K') {
    // 横竖 1 格到空/暗；8 邻敌明可吃（斜格不可走空/暗）
    for (const d of ORTH) {
      const to = { file: from.file + d[0], rank: from.rank + d[1] };
      if (!inFlipBoard(to.file, to.rank)) continue;
      const cell = board.get(to.file, to.rank);
      if (cell.k === 'empty' || cell.k === 'dark') {
        const m = makeMove(from, to, cell, side);
        if (m) out.push(m);
      } else if (cell.p.side !== side) {
        const m = makeMove(from, to, cell, side);
        if (m) out.push(m);
      }
    }
    for (const d of DIAG) {
      const to = { file: from.file + d[0], rank: from.rank + d[1] };
      if (!inFlipBoard(to.file, to.rank)) continue;
      const cell = board.get(to.file, to.rank);
      // 斜格仅吃敌明
      if ((cell.k === 'open' || cell.k === 'stack') && cell.p.side !== side) {
        const m = makeMove(from, to, cell, side);
        if (m) out.push(m);
      }
    }
    return sortMoves(out);
  }

  // R / C：非吃子仅横竖 1 格到空/暗；吃子沿 4 正方向射线，暗棋不阻挡、不作炮架
  for (const d of ORTH) {
    const step1 = { file: from.file + d[0], rank: from.rank + d[1] };
    if (!inFlipBoard(step1.file, step1.rank)) continue;
    const step1Cell = board.get(step1.file, step1.rank);
    if (step1Cell.k === 'empty' || step1Cell.k === 'dark') {
      out.push({ from: { ...from }, to: step1, kind: step1Cell.k === 'empty' ? 'move' : 'stack' });
    }
  }

  if (type === 'R') {
    for (const d of ORTH) {
      const hit = firstOpenOnRay(board, from, d);
      if (!hit) continue;
      if (hit.cell.p.side !== side) {
        out.push({
          from: { ...from }, to: hit.to, kind: 'capture',
          captured: { ...hit.cell.p }
        });
      }
      // 己方明棋阻挡射线
    }
  } else if (type === 'C') {
    for (const d of ORTH) {
      const screen = firstOpenOnRay(board, from, d);
      if (!screen) continue;
      // 第一枚明棋作炮架（敌我均可）；其后遇第一枚明棋，敌方可吃
      const target = firstOpenOnRay(board, screen.to, d);
      if (!target) continue;
      if (target.cell.p.side !== side) {
        out.push({
          from: { ...from }, to: target.to, kind: 'capture',
          captured: { ...target.cell.p }
        });
      }
    }
  }

  return sortMoves(out);
}

function sortMoves(moves: FlipMove[]): FlipMove[] {
  return moves.sort((a, b) =>
    a.to.rank - b.to.rank || a.to.file - b.to.file || a.kind.localeCompare(b.kind) ||
    (a.captured?.id ?? -1) - (b.captured?.id ?? -1)
  );
}

/** 生成一方所有合法走 / 吃 / 压着法（不含翻棋） */
export function generateAllFlipMoves(board: FlipBoard, side: FlipSide): FlipMove[] {
  const out: FlipMove[] = [];
  for (let i = 0; i < board.cells.length; i++) {
    const cell = board.cells[i]!;
    if ((cell.k === 'open' || cell.k === 'stack') && cell.p.side === side) {
      const file = i % 4;
      const rank = Math.floor(i / 4);
      out.push(...generateFlipMoves(board, { file, rank }, side));
    }
  }
  return out;
}

function sameCoord(a: FlipCoord, b: FlipCoord): boolean {
  return a.file === b.file && a.rank === b.rank;
}

/** 判断 (from -> to) 是否为 side 的合法着法 */
export function isLegalFlipMove(board: FlipBoard, from: FlipCoord, to: FlipCoord, side: FlipSide): boolean {
  return generateFlipMoves(board, from, side).some(m => sameCoord(m.to, to));
}

/** 合法返回 null；非法返回中文原因 */
export function explainIllegalFlip(
  board: FlipBoard, from: FlipCoord, to: FlipCoord, side: FlipSide
): string | null {
  if (!inFlipBoard(from.file, from.rank) || !inFlipBoard(to.file, to.rank)) {
    return '坐标越界';
  }
  const src = board.get(from.file, from.rank);
  if (src.k !== 'open' && src.k !== 'stack') {
    return canFlipDarkCell(src) ? '暗棋不可移动，请先翻开' : '起点没有明棋';
  }
  if (src.p.side !== side) return '起点不是己方明棋';
  if (sameCoord(from, to)) return '不能原地移动';
  const dst = board.get(to.file, to.rank);
  if ((dst.k === 'open' || dst.k === 'stack') && dst.p.side === side) {
    return '目标为己方明棋，不可落子';
  }
  if (isLegalFlipMove(board, from, to, side)) return null;
  return '走法不符合兵种规则';
}

/**
 * 执行着法（原地修改 board），返回被吃明棋或 null。
 * 从格：stack → dark，open → empty。
 * 目标格：empty → open；dark → stack（压暗）；
 *   敌方明棋 → 吃子进位：若目标为 stack 则保留下层暗棋仍为 stack，若目标为 open 则为 open。
 */
export function applyFlipMove(board: FlipBoard, move: FlipMove): FlipPiece | null {
  const { from, to } = move;
  if (!inFlipBoard(from.file, from.rank) || !inFlipBoard(to.file, to.rank)) {
    throw new Error('applyFlipMove：坐标越界');
  }
  const src = board.get(from.file, from.rank);
  if (src.k !== 'open' && src.k !== 'stack') {
    throw new Error('applyFlipMove：起点无明棋');
  }
  const side = src.p.side;
  const legal = generateFlipMoves(board, from, side).filter(m => sameCoord(m.to, to));
  if (legal.length === 0) {
    throw new Error(`applyFlipMove：非法着法 ${flipCoordKey(from)}->${flipCoordKey(to)}（${explainIllegalFlip(board, from, to, side)}）`);
  }
  const chosen = legal.find(m =>
    (move.kind === undefined || m.kind === move.kind) &&
    (move.captured === undefined || (m.captured !== undefined && m.captured.id === move.captured.id))
  ) ?? legal[0]!;
  if (move.captured !== undefined && chosen.captured?.id !== move.captured.id) {
    throw new Error('applyFlipMove：captured 与局面不符');
  }

  const mover = { ...src.p };
  const dst = board.get(to.file, to.rank);
  const captured = chosen.kind === 'capture' ? (chosen.captured ?? null) : null;

  board.set(from.file, from.rank, src.k === 'stack' ? { k: 'dark' } : { k: 'empty' });
  if (dst.k === 'empty') {
    board.set(to.file, to.rank, { k: 'open', p: mover });
  } else if (dst.k === 'dark') {
    board.set(to.file, to.rank, { k: 'stack', p: mover });
  } else {
    // 吃子进位：目标为 stack 则下层暗棋仍在；目标为 open 则无暗棋
    board.set(to.file, to.rank, { k: dst.k === 'stack' ? 'stack' : 'open', p: mover });
  }
  return captured;
}

/** 便捷导出：取对方阵营（供外部调用方复用） */
export { flipOpposite };
