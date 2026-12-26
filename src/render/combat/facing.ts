/**
 * facing.ts —— 棋子待机**朝向判定**（L3 定义，P4-IDLE-P）
 *
 * L3 原话（2026-11-20）：
 *   「检测棋子朝向，朝向优先级顺序：
 *     1、目标位有敌方棋子，朝向目标位；
 *     2、处于对方棋子目标位，朝向对方棋子，若处于多个敌方棋子目标位则按距离判定。」
 *
 * ══ 为什么用**伪合法**走法而不是合法走法 ══
 * 「目标位」是**威胁**语义，不是「这步棋真的能走」。被牵制的车依然指着那条线，
 * 敢死队站在它面前一样要防。合法走法会滤掉自曝将的着法 ⇒ 威胁方向被凭空抹掉。
 *
 * ══ 为什么「处于多个敌方目标位」取最近 ══
 * 近的那个才是先打到的；远的威胁方向在 7 格视距下也读不出来。
 * 距离用**曼哈顿格距**（象棋全为正交走子，格距 = 实际步数），不是欧氏距离。
 *
 * 零 three 依赖：只吃 `Board`（`get` / `forEach`）与 `rules.generatePseudoMoves`，
 * 因此可以被纯 Node 判据直接加载（无独立 check-facing 脚本；测试/探针直接 import）。
 */

import { generatePseudoMoves } from '../../core/rules.ts';

/** 只用到 Board 的这两个方法，声明成最小接口便于判据喂假棋盘 */
export interface BoardLike {
  get(file: number, rank: number): { type: string; side: string } | null;
  forEach(fn: (piece: { type: string; side: string }, file: number, rank: number, index: number) => void): void;
}

export interface Cell2 { file: number; rank: number }

/** 格距（曼哈顿）。象棋全是正交走子，这就是实际步数。 */
function gridDist(a: Cell2, b: Cell2): number {
  return Math.abs(a.file - b.file) + Math.abs(a.rank - b.rank);
}

/** 选中转向的指数逼近系数（1/s）。与帧率无关，卡帧不跳。 */
export const FACING_TURN_K = 6;

/**
 * 把格差换成 root 偏航目标。与 animator.headingYaw 同式，但不 import animator——
 * facing 要能被纯 Node 判据加载，不能把 three 拖进来。
 */
export function facingYawFor(side: string, from: Cell2, to: Cell2): number {
  const dx = to.file - from.file;
  const dz = to.rank - from.rank;
  if (side === 'b') return Math.atan2(dx, dz);
  return Math.atan2(-dx, -dz);
}

/** 指数逼近：d(t) = d0·exp(−k·dt)，拆帧后终点与一帧相同。 */
export function advanceYaw(current: number, want: number, dt: number, k = FACING_TURN_K): number {
  let d = want - current;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return current + d * (1 - Math.exp(-k * Math.max(0, dt)));
}

/** 统一转向入口：无目标时保持当前朝向，不强行回正（P4-IDLE-P 语义）。 */
export function steerFacing(mesh: any, board: BoardLike, file: number, rank: number, side: string, dt: number): void {
  if (!mesh) return;
  const tgt = facingTarget(board, file, rank, side);
  if (!tgt) return;
  mesh.rotation.y = advanceYaw(mesh.rotation.y, facingYawFor(side, { file, rank }, tgt), dt);
}

/**
 * 求某枚兵的待机朝向目标格。
 *
 * @returns 目标格（{file, rank}）；无威胁方向时返回 null（调用方保持当前朝向，不强行回正）
 */
export function facingTarget(board: BoardLike, file: number, rank: number, side: string): Cell2 | null {
  const me = board.get(file, rank);
  if (!me || me.side !== side) return null;
  const self: Cell2 = { file, rank };

  // ── 优先级 1：我的目标位上有敌方棋子 ⇒ 朝那个棋子 ──
  let best: Cell2 | null = null;
  let bestD = Infinity;
  for (const m of generatePseudoMoves(board as any, file, rank)) {
    const t = board.get(m.file, m.rank);
    if (!t || t.side === side) continue;          // 空格不算「敌方棋子」
    const d = gridDist(self, m);
    if (d < bestD) { bestD = d; best = { file: m.file, rank: m.rank }; }
  }
  if (best) return best;

  // ── 优先级 2：我站在敌方棋子的目标位上 ⇒ 朝那个棋子（多个取最近） ──
  let best2: Cell2 | null = null;
  let bestD2 = Infinity;
  board.forEach((p, f, r) => {
    if (p.side === side) return;
    for (const m of generatePseudoMoves(board as any, f, r)) {
      if (m.file !== file || m.rank !== rank) continue;
      const d = gridDist(self, { file: f, rank: r });
      if (d < bestD2) { bestD2 = d; best2 = { file: f, rank: r }; }
    }
  });
  return best2;
}
