/**
 * transitionRandom.ts —— 三段转场的纯随机/错峰策略（G-08 / T-19）
 *
 * 零 three / DOM 依赖；把可执行行为断言的洗牌与延迟计算从 modeTransition.ts 拆出，
 * 随机源可注入以便门禁验证「同种子复现 / 不同种子分叉 / 错峰窗冻结」。
 */

/** Fisher–Yates 随机洗牌（可注入 rng 以便门禁做复现/分叉行为断言） */
export function shuffleCells<T>(cells: readonly T[], rng: () => number = Math.random): T[] {
  const out = cells.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i]!; out[i] = out[j]!; out[j] = tmp;
  }
  return out;
}

/** 32 枚井盖错峰延迟：均匀小步进 + ≤±jitter/2 抖动，非负 */
export function siloDropDelay(order: number, total: number, spread: number, jitter: number, rng: () => number = Math.random): number {
  return Math.max(0, (order / Math.max(1, total - 1)) * spread
    + (rng() - 0.5) * jitter);
}
