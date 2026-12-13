/**
 * search.js —— AI 搜索核心（Minimax + Alpha-Beta + 迭代加深 + 静态搜索）
 * **不依赖 Three.js / DOM**，可在主线程或 Web Worker 中运行。
 *
 * 评估 = 子力价值 + 位置价值表 + 机动性 + 少量结构项
 */

import { RED, BLACK, PT, opposite, PIECE_VALUE, PAWN_CROSSED_VALUE, FILES, RANKS, CELLS, PIECE_TYPES } from '../core/constants.ts';
import { Board } from '../core/board.ts';
import { Rng, normalizeSeed } from '../core/rng.ts';
import {
  generateAllLegalMoves, generatePseudoMoves, makeMove, unmakeMove,
  isInCheck, hasCrossedRiver, type FullMove
} from '../core/rules.ts';

// ---------------------------------------------------------------------------
// 位置价值表（以红方视角书写：rank 0 = 黑方底线，rank 9 = 红方底线）
// 黑方取镜像：index = (9 - rank) * 9 + file
// ---------------------------------------------------------------------------

/** 把 10 行 × 9 列的二维表压平 */
const T = (rows: Array<Array<number>>): Int16Array => {
  const a = new Int16Array(FILES * RANKS);
  for (let r = 0; r < RANKS; r++) for (let f = 0; f < FILES; f++) a[r * FILES + f] = rows[r]![f]!;
  return a;
};

const PST_PAWN = T([
  [0, 3, 6, 9, 12, 9, 6, 3, 0],
  [18, 36, 56, 80, 120, 80, 56, 36, 18],
  [14, 26, 42, 60, 80, 60, 42, 26, 14],
  [10, 20, 30, 34, 40, 34, 30, 20, 10],
  [6, 12, 18, 18, 20, 18, 18, 12, 6],
  [2, 0, 8, 0, 8, 0, 8, 0, 2],
  [0, 0, -2, 0, 4, 0, -2, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0]
]);

const PST_HORSE = T([
  [4, 8, 16, 12, 4, 12, 16, 8, 4],
  [4, 10, 28, 16, 8, 16, 28, 10, 4],
  [12, 14, 16, 20, 18, 20, 16, 14, 12],
  [8, 24, 18, 24, 20, 24, 18, 24, 8],
  [6, 16, 14, 18, 16, 18, 14, 16, 6],
  [4, 12, 16, 14, 12, 14, 16, 12, 4],
  [2, 6, 8, 6, 10, 6, 8, 6, 2],
  [4, 2, 8, 8, 4, 8, 8, 2, 4],
  [0, 2, 4, 4, -2, 4, 4, 2, 0],
  [0, -4, 0, 0, 0, 0, 0, -4, 0]
]);

const PST_ROOK = T([
  [14, 14, 12, 18, 16, 18, 12, 14, 14],
  [16, 20, 18, 24, 26, 24, 18, 20, 16],
  [12, 12, 12, 18, 18, 18, 12, 12, 12],
  [12, 18, 16, 22, 22, 22, 16, 18, 12],
  [12, 14, 12, 18, 18, 18, 12, 14, 12],
  [12, 16, 14, 20, 20, 20, 14, 16, 12],
  [6, 10, 8, 14, 14, 14, 8, 10, 6],
  [4, 8, 6, 14, 12, 14, 6, 8, 4],
  [8, 4, 8, 16, 8, 16, 8, 4, 8],
  [-2, 10, 6, 14, 12, 14, 6, 10, -2]
]);

const PST_CANNON = T([
  [6, 4, 0, -10, -12, -10, 0, 4, 6],
  [2, 2, 0, -4, -14, -4, 0, 2, 2],
  [2, 2, 0, -10, -8, -10, 0, 2, 2],
  [0, 0, -2, 4, 10, 4, -2, 0, 0],
  [0, 0, 0, 2, 8, 2, 0, 0, 0],
  [-2, 0, 4, 2, 6, 2, 4, 0, -2],
  [0, 0, 0, 2, 4, 2, 0, 0, 0],
  [4, 0, 8, 6, 10, 6, 8, 0, 4],
  [0, 2, 4, 6, 6, 6, 4, 2, 0],
  [0, 0, 2, 6, 6, 6, 2, 0, 0]
]);

const PST_ADVISOR = T([
  [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 4, 0, 4, 0, 0, 0],
  [0, 0, 0, 0, 8, 0, 0, 0, 0],
  [0, 0, 0, 4, 0, 4, 0, 0, 0]
]);

const PST_ELEPHANT = T([
  [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 4, 0, 0, 0, 4, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 0, 8, 0, 0, 0, 2],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 4, 0, 0, 0, 4, 0, 0]
]);

const PST_KING = T([
  [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, -8, -8, -8, 0, 0, 0],
  [0, 0, 0, -4, -4, -4, 0, 0, 0],
  [0, 0, 0, 2, 6, 2, 0, 0, 0]
]);

const PST = {
  [PT.PAWN]: PST_PAWN,
  [PT.HORSE]: PST_HORSE,
  [PT.ROOK]: PST_ROOK,
  [PT.CANNON]: PST_CANNON,
  [PT.ADVISOR]: PST_ADVISOR,
  [PT.ELEPHANT]: PST_ELEPHANT,
  [PT.KING]: PST_KING
};

/** 机动性权重（每个伪合法走法的分值） */
const MOBILITY_W = { [PT.ROOK]: 2.2, [PT.CANNON]: 1.4, [PT.HORSE]: 1.6 };

export const MATE_SCORE = 30000;

// ---------------------------------------------------------------------------
// Zobrist 哈希 + 置换表（P3-AI-01，docs/fight/63 §7.7 裁定 ②）
// ---------------------------------------------------------------------------

/**
 * Zobrist key 取舍（本轮钉定，理由随交付回传主理人）：
 *  - **不改 `rules.ts` 的 make/unmake 语义**：增量 XOR 需要在 makeMove/unmakeMove
 *    内同步维护 hash，影响面覆盖全部试算调用方，零回归难证；`rules.ts` 也不在
 *    本轮 Output Path 内 ⇒ 不做。
 *  - **不用 `board.hash()` FEN 串过渡**：每节点一次 `toFen()` 需分配字符串 +
 *    10 行数组 + join，属热路径分配，与 core 零热路径分配约束冲突；且 FEN 串不含
 *    side-to-move，还要再拼接才完备。
 *  - **选 O(CELLS)=O(90) 每次重算 `zobristKey(board, side)`**：纯整数 XOR、零堆
 *    分配、无字符串；相对 `evaluate()` / `generateAllLegalMoves()` 的开销可忽略。
 *
 * key 含 side-to-move；用两个 26 位分量拼成 < 2^52 的 JS 安全整数，
 * 避免 Map 用字符串 key 带来的每节点分配。
 */

/** Zobrist 表固定种子常量（不使用宿主全局随机源；表在模块加载时确定性生成一次）。 */
export const ZOBRIST_SEED = 0x5a17c0de;

/** 7 种棋子 × 2 色 = 14 类。 */
const ZOB_KINDS = 14;
const ZOB_MASK = 0x3ffffff;      // 2^26 - 1
const ZOB_SCALE = 0x4000000;     // 2^26

const ZOB_HI = new Uint32Array(CELLS * ZOB_KINDS);
const ZOB_LO = new Uint32Array(CELLS * ZOB_KINDS);
let ZOB_SIDE_HI = 0;
let ZOB_SIDE_LO = 0;

/** PT -> 0..6，顺序取自唯一真相源 PIECE_TYPES。 */
const PT_INDEX: Record<string, number> = {};
for (let i = 0; i < PIECE_TYPES.length; i++) PT_INDEX[PIECE_TYPES[i]!] = i;

(function initZobrist(): void {
  const r = new Rng(ZOBRIST_SEED);
  for (let i = 0; i < ZOB_HI.length; i++) {
    ZOB_HI[i] = r.nextUint32() & ZOB_MASK;
    ZOB_LO[i] = r.nextUint32() & ZOB_MASK;
  }
  ZOB_SIDE_HI = r.nextUint32() & ZOB_MASK;
  ZOB_SIDE_LO = r.nextUint32() & ZOB_MASK;
})();

/**
 * 计算局面的 Zobrist key。
 * 代价 O(CELLS)，零堆分配；相同棋子布局 + 相同走子方恒定得到相同 key，
 * 与到达该局面的走法顺序无关（换序命中 TT 的基础）。
 */
export function zobristKey(board: Board, side: string): number {
  let hi = 0, lo = 0;
  const cells = board.cells;
  for (let i = 0; i < cells.length; i++) {
    const p = cells[i];
    if (!p) continue;
    const ti = PT_INDEX[p.type];
    if (ti === undefined) continue;
    const k = i * ZOB_KINDS + ti * 2 + (p.side === RED ? 0 : 1);
    hi ^= ZOB_HI[k]!;
    lo ^= ZOB_LO[k]!;
  }
  if (side !== RED) { hi ^= ZOB_SIDE_HI; lo ^= ZOB_SIDE_LO; }
  return hi * ZOB_SCALE + lo;
}

export type TTFlag = 'EXACT' | 'LOWER' | 'UPPER';

export interface TTEntry {
  depth: number;
  score: number;
  flag: TTFlag;
  bestMove: FullMove | null;
}

export interface TTStats { probes: number; hits: number; stores: number; }

/** 置换表默认容量上限（条目数）。 */
export const TT_DEFAULT_CAPACITY = 1 << 16;

/**
 * 单局内置换表：Map + 容量上限 + 按 depth 优先替换。
 * 生命周期由调用方决定：默认每次搜索新建一个实例（不跨回合持久化），
 * 也可通过 `SearchOpts.tt` 注入以跨回合复用。
 */
export class TranspositionTable {
  private readonly map = new Map<number, TTEntry>();
  readonly capacity: number;
  readonly stats: TTStats = { probes: 0, hits: 0, stores: 0 };

  constructor(capacity: number = TT_DEFAULT_CAPACITY) {
    this.capacity = Math.max(1, capacity | 0);
  }

  get size(): number { return this.map.size; }
  clear(): void { this.map.clear(); }

  /**
   * 查表（不判深度）。调用方自行决定：
   *  - 截断需 `entry.depth >= depth`；
   *  - 走法排序提示则**不论深度**都可用（标准 TT 行为）。
   */
  probe(key: number): TTEntry | null {
    this.stats.probes++;
    const e = this.map.get(key);
    if (!e) return null;
    this.stats.hits++;
    return e;
  }

  /** 同 key 按 depth 优先：更浅的结果不覆盖更深的结果。 */
  store(key: number, entry: TTEntry): void {
    const old = this.map.get(key);
    if (old && old.depth > entry.depth) return;
    if (!old && this.map.size >= this.capacity) this._evictShallowest();
    this.map.set(key, entry);
    this.stats.stores++;
  }

  /** 容量满时淘汰最浅条目（仅在满时触发，摊还成本可忽略）。 */
  private _evictShallowest(): void {
    let victim: number | null = null;
    let minDepth = Infinity;
    for (const [k, e] of this.map) {
      if (e.depth < minDepth) { minDepth = e.depth; victim = k; }
      if (minDepth <= 0) break;
    }
    if (victim !== null) this.map.delete(victim);
  }
}

/**
 * 根着法扰动：按着法坐标派生独立子流，与遍历顺序 / TT 排序 / 迭代加深轮次
 * 完全解耦 ⇒ 同 seed 同局面恒得同着法（负样本 ①），换 seed 可改变着法（负样本 ④）。
 * 扰动**只在根节点**施加，绝不进入 negamax / quiescence / TT 条目。
 */
function rootNoise(base: Rng, m: FullMove, randomness: number): number {
  const salt = m.from.file * 1000 + m.from.rank * 100 + m.to.file * 10 + m.to.rank;
  return (base.fork(salt).next() * 2 - 1) * randomness;
}

// ---------------------------------------------------------------------------
// 评估
// ---------------------------------------------------------------------------

/**
 * 静态局面评估（从 side 的视角，越大越好）
 * @param {Board} board
 * @param {string} side
 */
export function evaluate(board: Board, side: string): number {
  let scoreRed = 0;
  const cells = board.cells;
  for (let i = 0; i < cells.length; i++) {
    const p = cells[i];
    if (!p) continue;
    const file = i % FILES;
    const rank = (i / FILES) | 0;
    const isRed = p.side === RED;
    const pstIndex = isRed ? i : (RANKS - 1 - rank) * FILES + file;

    // 子力
    let v = PIECE_VALUE[p.type] || 0;
    if (p.type === PT.PAWN && hasCrossedRiver(rank, p.side)) v = PAWN_CROSSED_VALUE;
    if (p.type === PT.KING) v = 0;   // 将帅不计子力，胜负由 mate 分处理

    // 位置
    const table = PST[p.type];
    if (table) v += table[pstIndex]!;

    // 机动性（只算大子，避免过慢）
    const mw = MOBILITY_W[p.type];
    if (mw) v += generatePseudoMoves(board, file, rank).length * mw;

    scoreRed += isRed ? v : -v;
  }
  return side === RED ? scoreRed : -scoreRed;
}

// ---------------------------------------------------------------------------
// 走法排序
// ---------------------------------------------------------------------------

/** MVV-LVA：优先吃大子、用小子吃 */
function scoreMove(board: Board, m: FullMove): number {
  if (!m.capture) return 0;
  const victim = board.get(m.to.file, m.to.rank);
  const attacker = board.get(m.from.file, m.from.rank);
  const vv = victim ? (PIECE_VALUE[victim.type] || 0) : 0;
  const av = attacker ? (PIECE_VALUE[attacker.type] || 0) : 0;
  return 100000 + vv * 10 - av;
}

function orderedMoves(board: Board, side: string, ttMove: FullMove | null): FullMove[] {
  const moves = generateAllLegalMoves(board, side);
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i]!;
    let s = scoreMove(board, m);
    if (ttMove && sameMove(m, ttMove)) s += 1000000;
    m._s = s;
  }
  moves.sort((a, b) => (b._s || 0) - (a._s || 0));
  return moves;
}

function sameMove(a: FullMove | null | undefined, b: FullMove | null | undefined): boolean {
  return !!a && !!b && a.from.file === b.from.file && a.from.rank === b.from.rank
    && a.to.file === b.to.file && a.to.rank === b.to.rank;
}

// ---------------------------------------------------------------------------
// 静态搜索（只搜吃子，缓解水平线效应）
// ---------------------------------------------------------------------------

/** 搜索上下文（节点计数 / 截止时间 / 超时标志） */
interface SearchCtx {
  nodes: number;
  deadline: number;
  timeout: boolean;
  maxQPly: number;
}

function quiescence(board: Board, side: string, alpha: number, beta: number, ply: number, ctx: SearchCtx): number {
  ctx.nodes++;
  if ((ctx.nodes & 1023) === 0 && Date.now() > ctx.deadline) { ctx.timeout = true; return alpha; }
  if (ply > ctx.maxQPly) return evaluate(board, side);

  const stand = evaluate(board, side);
  if (stand >= beta) return stand;
  if (stand > alpha) alpha = stand;

  const all = generateAllLegalMoves(board, side);
  const caps: FullMove[] = [];
  for (let i = 0; i < all.length; i++) {
    const m = all[i]!;
    if (m.capture) { m._s = scoreMove(board, m); caps.push(m); }
  }
  if (!caps.length) return stand;
  caps.sort((a, b) => (b._s || 0) - (a._s || 0));

  for (let i = 0; i < caps.length; i++) {
    const m = caps[i]!;
    const victim = board.get(m.to.file, m.to.rank);
    const cap = makeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank);
    let score: number;
    if (victim && victim.type === PT.KING) score = MATE_SCORE - ply;
    else score = -quiescence(board, opposite(side), -beta, -alpha, ply + 1, ctx);
    unmakeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank, cap);
    if (ctx.timeout) return alpha;
    if (score >= beta) return score;
    if (score > alpha) alpha = score;
  }
  return alpha;
}

// ---------------------------------------------------------------------------
// Negamax + Alpha-Beta
// ---------------------------------------------------------------------------

/**
 * mate 分数含 ply（MATE_SCORE - ply / -MATE_SCORE + ply），跨不同 ply 复用同一
 * TT 条目会串味。存表时折算为「到根节点」的分数，取表时再折回当前 ply。
 * 阈值取 MATE_SCORE - 1000：正常评估分数远低于该值（子力 + PST + 机动性），
 * 不会误判。
 */
const MATE_BOUND = MATE_SCORE - 1000;

function scoreToTT(score: number, ply: number): number {
  if (score >= MATE_BOUND) return score + ply;
  if (score <= -MATE_BOUND) return score - ply;
  return score;
}

function scoreFromTT(score: number, ply: number): number {
  if (score >= MATE_BOUND) return score - ply;
  if (score <= -MATE_BOUND) return score + ply;
  return score;
}

function negamax(
  board: Board, side: string, depth: number, alpha: number, beta: number,
  ply: number, ctx: SearchCtx, tt: TranspositionTable | null
): number {
  ctx.nodes++;
  if ((ctx.nodes & 1023) === 0 && Date.now() > ctx.deadline) { ctx.timeout = true; return alpha; }

  if (depth <= 0) return quiescence(board, side, alpha, beta, ply, ctx);

  const key = tt ? zobristKey(board, side) : 0;
  const alphaOrig = alpha;
  const entry = tt ? tt.probe(key) : null;
  if (entry && entry.depth >= depth) {
    const s = scoreFromTT(entry.score, ply);
    if (entry.flag === 'EXACT') return s;
    if (entry.flag === 'LOWER' && s >= beta) return s;
    if (entry.flag === 'UPPER' && s <= alpha) return s;
  }

  // 🔴 P1-1（P3-AI-01-FIX）：**禁用 TT bestMove 排序提示**，第三参数恒传 null。
  // 根因（独立验证三层对照）：TT 的 bestMove 会改变内部搜索顺序 → 内部 fail-soft
  // 窄窗口界值经 `-alpha` 冒泡到根层 detScore → 被根噪声放大 ⇒ TT 开关会改变落子
  // （实测 INIT/d3×12seed×5rnd 60 组漂移 12~16 组）。probe 截断与 store 保留。
  const moves = orderedMoves(board, side, null);
  if (!moves.length) {
    // 无子可动：将死或困毙，中国象棋均判负
    return -MATE_SCORE + ply;
  }

  let best = -Infinity;
  let bestMove: FullMove | null = null;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i]!;
    const victim = board.get(m.to.file, m.to.rank);
    const cap = makeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank);
    let score: number;
    if (victim && victim.type === PT.KING) {
      score = MATE_SCORE - ply;
    } else {
      score = -negamax(board, opposite(side), depth - 1, -beta, -alpha, ply + 1, ctx, tt);
    }
    unmakeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank, cap);
    if (ctx.timeout) return best > -Infinity ? best : alpha;   // 部分结果不入表
    if (score > best) { best = score; bestMove = m; }
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;      // 剪枝
  }

  // 只存确定性分数：扰动仅在根节点施加，绝不进入 TT。
  if (tt && bestMove && !ctx.timeout) {
    const flag: TTFlag = best <= alphaOrig ? 'UPPER' : (best >= beta ? 'LOWER' : 'EXACT');
    tt.store(key, { depth, score: scoreToTT(best, ply), flag, bestMove });
  }
  return best;
}

// ---------------------------------------------------------------------------
// 根节点搜索（迭代加深）
// ---------------------------------------------------------------------------

/** AI 搜索结果 */
export interface SearchResult {
  from: { file: number, rank: number };
  to: { file: number, rank: number };
  score: number;
  depth: number;
  nodes: number;
  elapsed: number;
  timedOut: boolean;
  /** 本次搜索实际使用的种子（回放 / 确定性验证契约）。 */
  seed?: number;
  /** TT 诊断（TT 关闭时省略），供质量门与负样本自验使用。 */
  ttHits?: number;
  ttStores?: number;
  ttSize?: number;
}

/** 搜索选项 */
export interface SearchOpts {
  depth?: number;
  timeLimit?: number;
  randomness?: number;
  yieldFn?: () => Promise<void>;
  /**
   * 确定性种子。
   * 口径：**非有限值 → `DEFAULT_AI_SEED`；有限值 → clamp 0..4294967295 后 `>>>0`**
   * （负数→0、超 uint32→4294967295 是 clamp，不是回退）。见 core/rng.ts `normalizeSeed`。
   */
  seed?: number;
  /**
   * 🔴 **仅负样本 / 调试用，禁止跨回合注入**（P1-2 · P3-AI-01-FIX）。
   *
   * 独立验证 6 步对局模拟证实：共享一张 table 与每步新建相比 **DIVERGE=4（第 2 步起
   * 落子分歧）**，会破坏回放确定性。TT 生命周期严格限定为「**单次搜索内**」
   * （规格 63 §7.7.4）。生产调用方（engine / worker）一律**不得**传入本字段，
   * worker 侧也不得持久化 table；只有负样本脚本可显式注入以观测命中率。
   */
  tt?: TranspositionTable;
  /** 显式关闭 TT（负样本 A/B 验证用）；默认开启。 */
  ttEnabled?: boolean;
}

/** 解析本轮 TT：显式关闭 -> null；否则**每次搜索新建**（不接受跨步复用）。 */
function resolveTT(opts: SearchOpts): TranspositionTable | null {
  if (opts.ttEnabled === false) return null;
  return opts.tt ?? new TranspositionTable();
}

/** 回填结果里的 seed / TT 诊断字段。 */
function stampResult(r: SearchResult, seed: number, tt: TranspositionTable | null): SearchResult {
  r.seed = seed;
  if (tt) {
    r.ttHits = tt.stats.hits;
    r.ttStores = tt.stats.stores;
    r.ttSize = tt.size;
  }
  return r;
}

/**
 * 同步搜索（Worker 里用）
 * @param {Board} board
 * @param {string} side
 * @param {{depth?:number, timeLimit?:number, randomness?:number}} [opts]
 * @returns {SearchResult|null}
 */
export function searchBestMove(board: Board, side: string, opts: SearchOpts = {}): SearchResult | null {
  const maxDepth = Math.max(1, opts.depth || 3);
  const timeLimit = opts.timeLimit || 1200;
  const randomness = opts.randomness || 0;
  const seed = normalizeSeed(opts.seed);
  const baseRng = new Rng(seed);
  const tt = resolveTT(opts);
  const start = Date.now();
  const ctx: SearchCtx = { nodes: 0, deadline: start + timeLimit, timeout: false, maxQPly: 6 };

  // 🔴 P1-1（P3-AI-01-FIX）：根层同样不吃 TT bestMove 排序提示（恒 null）。
  // 根层排序一旦被 TT 改变，就会改变 alpha 迭代顺序 → 放大内部界值差异 → 换着法。
  let rootMoves = orderedMoves(board, side, null);
  if (!rootMoves.length) return null;

  let best: SearchResult | null = null;
  for (let depth = 1; depth <= maxDepth; depth++) {
    let alpha = -Infinity;
    const beta = Infinity;
    let localBest: { m: FullMove, score: number } | null = null;
    const scored: Array<{ m: FullMove, score: number }> = [];

    for (let i = 0; i < rootMoves.length; i++) {
      const m = rootMoves[i]!;
      const victim = board.get(m.to.file, m.to.rank);
      const cap = makeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank);
      let score: number;
      if (victim && victim.type === PT.KING) score = MATE_SCORE;
      else score = -negamax(board, opposite(side), depth - 1, -beta, -alpha, 1, ctx, tt);
      unmakeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank, cap);

      if (ctx.timeout) break;
      // 🔴 扰动只用于根节点选着/排序；alpha 窗口必须用**确定性分数**，
      // 否则噪声会经 -alpha 渗进内部节点的搜索窗口，使 TT 条目随扰动漂移。
      const detScore = score;
      if (randomness) score += rootNoise(baseRng, m, randomness);
      // 迭代加深的重排一律用**确定性分数**：若用噪声分数重排，不同 randomness
      // 会让根节点走法顺序漂移 -> alpha 窗口漂移 -> 内部 TT 的 fail-soft 界值漂移。
      // 噪声只保留在 localBest 的最终选着上（"扰动只保留在根节点"）。
      scored.push({ m, score: detScore });
      if (!localBest || score > localBest.score) localBest = { m, score };
      if (detScore > alpha) alpha = detScore;
    }

    if (localBest && (!ctx.timeout || !best)) {
      best = { from: localBest.m.from, to: localBest.m.to, score: localBest.score, depth, nodes: 0, elapsed: 0, timedOut: false };
      // 下一轮把本轮最优排到最前，提升剪枝效率
      if (scored.length === rootMoves.length) {
        scored.sort((a, b) => b.score - a.score);
        rootMoves = scored.map(s => s.m);
      }
    }
    if (ctx.timeout) break;
    if (best && Math.abs(best.score) > MATE_SCORE - 100) break;   // 找到杀棋
  }

  if (!best) {
    const m = rootMoves[0]!;
    best = { from: m.from, to: m.to, score: 0, depth: 0, nodes: 0, elapsed: 0, timedOut: false };
  }
  best.nodes = ctx.nodes;
  best.elapsed = Date.now() - start;
  best.timedOut = ctx.timeout;
  return stampResult(best, seed, tt);
}

/**
 * 时间切片搜索（主线程降级方案）：每搜完一个根走法就 yield 一次，避免卡死页面
 * @param {Board} board
 * @param {string} side
 * @param {Object} [opts]
 * @returns {Promise<SearchResult|null>}
 */
export async function searchBestMoveSliced(board: Board, side: string, opts: SearchOpts = {}): Promise<SearchResult | null> {
  const maxDepth = Math.max(1, opts.depth || 3);
  const timeLimit = opts.timeLimit || 900;
  const randomness = opts.randomness || 0;
  const seed = normalizeSeed(opts.seed);
  const baseRng = new Rng(seed);
  const tt = resolveTT(opts);
  const yieldFn = opts.yieldFn || (() => new Promise<void>(r => setTimeout(r, 0)));
  const start = Date.now();
  const ctx: SearchCtx = { nodes: 0, deadline: start + timeLimit, timeout: false, maxQPly: 4 };

  // 🔴 P1-1（P3-AI-01-FIX）：与 searchBestMove 同口径，根层禁用 TT bestMove 排序提示。
  let rootMoves = orderedMoves(board, side, null);
  if (!rootMoves.length) return null;

  let best: SearchResult | null = null;
  for (let depth = 1; depth <= maxDepth; depth++) {
    let alpha = -Infinity;
    const beta = Infinity;
    let localBest: { m: FullMove, score: number } | null = null;
    const scored: Array<{ m: FullMove, score: number }> = [];

    for (let i = 0; i < rootMoves.length; i++) {
      const m = rootMoves[i]!;
      const victim = board.get(m.to.file, m.to.rank);
      const cap = makeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank);
      let score: number;
      if (victim && victim.type === PT.KING) score = MATE_SCORE;
      else score = -negamax(board, opposite(side), depth - 1, -beta, -alpha, 1, ctx, tt);
      unmakeMove(board, m.from.file, m.from.rank, m.to.file, m.to.rank, cap);

      if (ctx.timeout) break;
      // 同 searchBestMove：alpha 窗口只用确定性分数，扰动不得渗入内部节点/TT。
      const detScore = score;
      if (randomness) score += rootNoise(baseRng, m, randomness);
      // 同 searchBestMove：重排用确定性分数，噪声只用于根节点最终选着。
      scored.push({ m, score: detScore });
      if (!localBest || score > localBest.score) localBest = { m, score };
      if (detScore > alpha) alpha = detScore;

      // 让出主线程，保证页面不卡
      if ((i & 1) === 1) await yieldFn();
      if (Date.now() > ctx.deadline) { ctx.timeout = true; break; }
    }

    if (localBest && (!ctx.timeout || !best)) {
      best = { from: localBest.m.from, to: localBest.m.to, score: localBest.score, depth, nodes: 0, elapsed: 0, timedOut: false };
      if (scored.length === rootMoves.length) {
        scored.sort((a, b) => b.score - a.score);
        rootMoves = scored.map(s => s.m);
      }
    }
    if (ctx.timeout) break;
    if (best && Math.abs(best.score) > MATE_SCORE - 100) break;
    await yieldFn();
  }

  if (!best) {
    const m = rootMoves[0]!;
    best = { from: m.from, to: m.to, score: 0, depth: 0, nodes: 0, elapsed: 0, timedOut: false };
  }
  best.nodes = ctx.nodes;
  best.elapsed = Date.now() - start;
  best.timedOut = ctx.timeout;
  return stampResult(best, seed, tt);
}

/** 难度档位 */
export interface DifficultyPreset {
  name: string;
  depth: number;
  timeLimit: number;
  randomness: number;
}

export const DIFFICULTY: Record<number, DifficultyPreset> = {
  1: { name: '入门', depth: 2, timeLimit: 400, randomness: 26 },
  2: { name: '进阶', depth: 3, timeLimit: 900, randomness: 8 },
  3: { name: '高手', depth: 4, timeLimit: 1800, randomness: 0 },
  // M5：大师档。迭代加深 + 3s deadline 自动搜到尽可能深（engine 硬超时 = timeLimit + 3000 = 6s 兜底）。
  // D10 拍板：大师档仅 worker 模式开放（主线程时间切片会卡页面），UI/engine 层已做门禁。
  4: { name: '大师', depth: 6, timeLimit: 3000, randomness: 0 }
};

export { isInCheck };
