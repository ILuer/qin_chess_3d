/**
 * math.ts —— 数值钳制单一真源（T-52，阶段 4 工具卫生第一批）
 *
 * 纯函数、零依赖；两族历史实现按 NaN 行为显式区分，禁止静默互换：
 *   - clamp      ：比较式（v < lo ? lo : (v > hi ? hi : v)），NaN 落入 hi 分支；
 *   - clampLoose ：Math 式（Math.max(lo, Math.min(hi, v))），NaN 传播为 NaN；
 *   - clamp01    ：Math 式 [0,1]，NaN 传播为 NaN（与历史 clamp01 完全一致）。
 */
/** 比较式钳制：NaN → hi（保留 ambience / sfx / controls 原语义）。 */
export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : (v > hi ? hi : v);
}

/** Math 式钳制：NaN → NaN（保留 reviewController / routSequence 原语义）。 */
export function clampLoose(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** [0,1] 钳制：NaN → NaN（保留 horseRig / kingGait / summonAction 原语义）。 */
export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}
