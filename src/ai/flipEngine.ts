/**
 * flipEngine.ts —— 「秦风·迷阵」盲性 AI（§3）
 *
 * 🔴 结构上只吃 FlipPublicView：入口先 assertPublicView(view)，并做二次暗格身份严检，
 *    任何偷看字段 / 暗格身份必须抛错。
 * determinization：以 hash(serializePublicView(view)) 派生固定种子，用 Rng 对 view.pool
 *    生成若干次随机排列逐格赋给暗格，浅层极小化搜索（2 ply）取均值，动作集合＝
 *    「翻开任一未被压暗格」∪「己方明棋的合法走 / 吃 / 压」。
 *    同 view + 同 seed ⇒ 逐字相同输出。
 *
 * 依赖红线：禁 three；不 import 任何完整 FlipState / 真实暗格身份来源。
 */
import { assertPublicView, serializePublicView, type FlipPublicView } from '../core/flip/publicView.ts';
import {
  FLIP_CELLS, FLIP_DECK, flipFromIndex, flipIndex, type FlipCoord, type FlipPiece, type FlipSide
} from '../core/flip/constants.ts';
import { FlipBoard, type FlipCell } from '../core/flip/board.ts';
import { applyFlipMove, generateAllFlipMoves, type FlipMove } from '../core/flip/rules.ts';
import { DEFAULT_AI_SEED, Rng, hashString, mixSeed, normalizeSeed } from '../core/rng.ts';

export interface FlipAiInput {
  view: FlipPublicView;
  side: FlipSide;
  seed?: number;
  determinizations?: number;
}

export interface FlipAiDecision {
  kind: 'flip' | 'move';
  cell?: FlipCoord;
  move?: FlipMove;
  score: number;
  nodes: number;
}

type Candidate =
  | { kind: 'flip'; index: number; cell: FlipCoord }
  | { kind: 'move'; move: FlipMove };

const DEFAULT_DETERMINIZATIONS = 4;
const MAX_DETERMINIZATIONS = 12;
const SEARCH_DEPTH = 2; // 根动作 + 对手最佳应手

const PIECE_VALUE: Readonly<Record<string, number>> = {
  K: 1200, R: 900, C: 500, N: 450, B: 220, A: 220, P: 100
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasKeysExactly(o: Record<string, unknown>, keys: readonly string[]): boolean {
  if (Object.keys(o).length !== keys.length) return false;
  return keys.every(k => Object.prototype.hasOwnProperty.call(o, k));
}

function isPiece(v: unknown): v is FlipPiece {
  if (!isRecord(v) || !hasKeysExactly(v, ['id', 'type', 'side'])) return false;
  if (!Number.isInteger(v.id) || (v.id as number) < 0 || (v.id as number) >= FLIP_DECK.length) return false;
  const deck = FLIP_DECK[v.id as number]!;
  return v.type === deck.type && v.side === deck.side;
}

/** 二次严检：即便 core 的严检被绕过，暗格身份 / 偷看字段也绝不进入搜索。 */
function assertBlindView(view: unknown): asserts view is FlipPublicView {
  assertPublicView(view);
  if (!isRecord(view)) throw new TypeError('AI 只接受 FlipPublicView');
  if (!hasKeysExactly(view, [
    'mode', 'gameIndex', 'cells', 'sideToMove', 'pool', 'captured',
    'flipNo', 'actionCount', 'lastFlip'
  ])) throw new Error('AI 视图存在未知字段（疑似偷看）');
  if (view.mode !== 'flip') throw new Error('AI 视图 mode 非法');
  if (!Array.isArray(view.cells) || view.cells.length !== FLIP_CELLS) throw new Error('AI 视图 cells 非法');
  for (const c of view.cells) {
    if (!isRecord(c)) throw new Error('AI 视图格非法');
    if (c.k === 'empty') {
      if (!hasKeysExactly(c, ['k'])) throw new Error('AI 视图空格含额外字段');
    } else if (c.k === 'dark') {
      if (!hasKeysExactly(c, ['k'])) throw new Error('AI 视图暗格含身份字段或非法字段');
    } else if (c.k === 'open') {
      if (!hasKeysExactly(c, ['k', 'p', 'pressed']) || !isPiece(c.p)
        || typeof c.pressed !== 'boolean') throw new Error('AI 视图明棋非法');
    } else {
      throw new Error('AI 视图格类型非法');
    }
  }
  if (!Array.isArray(view.pool) || !view.pool.every(isPiece)) throw new Error('AI 视图牌池非法');
  if (!Array.isArray(view.captured) || !view.captured.every(isPiece)) throw new Error('AI 视图已吃非法');
  if (view.lastFlip !== null) {
    if (!isRecord(view.lastFlip) || !hasKeysExactly(view.lastFlip, ['file', 'rank'])
      || !Number.isInteger(view.lastFlip.file) || !Number.isInteger(view.lastFlip.rank)) {
      throw new Error('AI 视图 lastFlip 非法');
    }
  }
}

function other(side: FlipSide): FlipSide {
  return side === 'r' ? 'b' : 'r';
}

function shufflePool(pool: readonly FlipPiece[], rng: Rng): FlipPiece[] {
  const arr = pool.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

/**
 * 把一个随机排列的牌池逐格赋给公开视图中的隐藏暗格：
 * 既包括 {k:'dark'}，也包括 {k:'open', pressed:true} 下方被压的暗棋。
 * 明棋 p 在公开视图中可见，直接落到 open / stack 顶层。
 */
function determinize(view: FlipPublicView, pool: readonly FlipPiece[]): {
  board: FlipBoard;
  hidden: Map<number, FlipPiece>;
} {
  const cells: FlipCell[] = [];
  const hidden = new Map<number, FlipPiece>();
  let k = 0;
  for (let i = 0; i < FLIP_CELLS; i++) {
    const c = view.cells[i]!;
    if (c.k === 'empty') {
      cells.push({ k: 'empty' });
    } else if (c.k === 'dark') {
      const p = pool[k++];
      if (!p) throw new Error('牌池与暗格数不一致');
      hidden.set(i, p);
      cells.push({ k: 'dark' });
    } else {
      if (c.pressed) {
        const under = pool[k++];
        if (!under) throw new Error('牌池与暗格数不一致');
        hidden.set(i, under);
        cells.push({ k: 'stack', p: c.p });
      } else {
        cells.push({ k: 'open', p: c.p });
      }
    }
  }
  if (k !== pool.length) throw new Error('牌池与暗格数不一致');
  return { board: new FlipBoard(cells), hidden };
}

function flipCandidates(board: FlipBoard): Candidate[] {
  const out: Candidate[] = [];
  for (let i = 0; i < FLIP_CELLS; i++) {
    const c = board.cells[i]!;
    if (c.k === 'dark') out.push({ kind: 'flip', index: i, cell: flipFromIndex(i) });
  }
  return out;
}

function allCandidates(board: FlipBoard, side: FlipSide, includeFlips = true): Candidate[] {
  // includeFlips=false 供对手极小化层使用：暗棋身份对双方都不可知，
  // 若允许对手按 hidden 翻指定暗格，等于让对手全知作弊（策略融合）。
  const out = includeFlips ? flipCandidates(board) : [];
  for (const m of generateAllFlipMoves(board, side)) out.push({ kind: 'move', move: m });
  return out;
}

function applyCandidate(board: FlipBoard, cand: Candidate, hidden: Map<number, FlipPiece>): void {
  if (cand.kind === 'flip') {
    const p = hidden.get(cand.index);
    if (!p) throw new Error('暗格身份缺失');
    board.set(cand.cell.file, cand.cell.rank, { k: 'open', p });
  } else {
    applyFlipMove(board, cand.move);
  }
}

function pieceValue(p: FlipPiece): number {
  return PIECE_VALUE[p.type] ?? 150;
}

/** 静态评估（固定从 aiSide 视角）：明棋子力 + 中心/机动性 + 悬子攻防；暗格不计子力。 */
function evaluate(board: FlipBoard, aiSide: FlipSide): number {
  let score = 0;
  for (let i = 0; i < FLIP_CELLS; i++) {
    const c = board.cells[i]!;
    if (c.k === 'open' || c.k === 'stack') {
      const p = c.p;
      const coord = flipFromIndex(i);
      const center = Math.abs(coord.file - 1.5) + Math.abs(coord.rank - 3.5);
      const v = pieceValue(p) + (5 - center) * 2;
      score += p.side === aiSide ? v : -v;
    }
  }
  const myMoves = generateAllFlipMoves(board, aiSide);
  const oppMoves = generateAllFlipMoves(board, other(aiSide));
  // 悬子项：可被对方明棋立即吃掉的棋子扣 0.55×子力；己方可吃对方则加 0.55×
  const oppThreat = new Set<number>();
  for (const m of oppMoves) if (m.kind === 'capture' && m.captured) oppThreat.add(flipIndex(m.to.file, m.to.rank));
  const myThreat = new Set<number>();
  for (const m of myMoves) if (m.kind === 'capture' && m.captured) myThreat.add(flipIndex(m.to.file, m.to.rank));
  for (let i = 0; i < FLIP_CELLS; i++) {
    const c = board.cells[i]!;
    if (c.k !== 'open' && c.k !== 'stack') continue;
    const v = pieceValue(c.p) * 0.55;
    if (c.p.side === aiSide && oppThreat.has(i)) score -= v;
    if (c.p.side !== aiSide && myThreat.has(i)) score += v;
  }
  score += (myMoves.length - oppMoves.length) * 3;
  return score;
}

function search(
  board: FlipBoard, toMove: FlipSide, depth: number, aiSide: FlipSide,
  hidden: Map<number, FlipPiece>, counter: { nodes: number }
): number {
  counter.nodes++;
  const maximize = toMove === aiSide;
  const actions = allCandidates(board, toMove, maximize);
  if (depth <= 0 || actions.length === 0) return evaluate(board, aiSide);
  let best = maximize ? -Infinity : Infinity;
  for (const a of actions) {
    const next = board.clone();
    applyCandidate(next, a, hidden);
    const v = search(next, other(toMove), depth - 1, aiSide, hidden, counter);
    if (maximize ? v > best : v < best) best = v;
  }
  return best;
}

function decisionKey(cand: Candidate): string {
  return cand.kind === 'flip'
    ? `flip:${cand.cell.file},${cand.cell.rank}`
    : `move:${cand.move.from.file},${cand.move.from.rank}>${cand.move.to.file},${cand.move.to.rank}:${cand.move.kind}`;
}

export function decideFlipAction(input: FlipAiInput): FlipAiDecision | null {
  if (!isRecord(input)) throw new TypeError('decideFlipAction 需要 FlipAiInput');
  // 🔴 第一道闸：任何暗格身份 / 未知字段在此抛错
  assertBlindView(input.view);
  const view = input.view;
  if (input.side !== 'r' && input.side !== 'b') throw new TypeError('side 非法');
  const side: FlipSide = input.side;

  // hash(serializePublicView(view)) 派生固定 seed；叠加可选 input.seed 但同输入恒同输出
  const viewSeed = hashString(DEFAULT_AI_SEED, serializePublicView(view));
  const root = new Rng(mixSeed(viewSeed, normalizeSeed(input.seed ?? 0)));
  const detCount = Math.min(MAX_DETERMINIZATIONS, Math.max(1,
    Number.isInteger(input.determinizations) ? (input.determinizations as number) : DEFAULT_DETERMINIZATIONS));

  // 候选动作集合与具体暗格身份无关（暗棋不阻挡、不可作炮架）
  const probe = determinize(view, shufflePool(view.pool, root.fork(0)));
  const candidates = allCandidates(probe.board, side);
  if (candidates.length === 0) return null;

  const totals = new Map<string, number>();
  const counter = { nodes: 0 };
  for (let d = 0; d < detCount; d++) {
    const rng = root.fork(d + 1);
    const { board, hidden } = determinize(view, shufflePool(view.pool, rng));
    for (const cand of candidates) {
      const next = board.clone();
      applyCandidate(next, cand, hidden);
      const v = search(next, other(side), SEARCH_DEPTH - 1, side, hidden, counter);
      const key = decisionKey(cand);
      // 翻棋各暗格期望相同，加轻量中心探索偏好，避免总翻固定角落
      const hint = cand.kind === 'flip'
        ? (5 - (Math.abs(cand.cell.file - 1.5) + Math.abs(cand.cell.rank - 3.5))) * 2 : 0;
      totals.set(key, (totals.get(key) ?? 0) + v + hint);
    }
  }

  let best: Candidate | null = null;
  let bestTotal = -Infinity;
  for (const cand of candidates) {
    const total = totals.get(decisionKey(cand)) ?? 0;
    if (total > bestTotal) { // 严格 > ：同分取规范顺序首个，保证可复现
      bestTotal = total;
      best = cand;
    }
  }
  if (!best) return null;
  const score = bestTotal / detCount;
  return best.kind === 'flip'
    ? { kind: 'flip', cell: best.cell, score, nodes: counter.nodes }
    : { kind: 'move', move: best.move, score, nodes: counter.nodes };
}
