/**
 * danmakuPolicy.ts —— 弹幕同屏容量与轨道分配纯策略（零 DOM / 零 three）
 *
 * 根因：旧实现用「淘汰前的 childElementCount % laneMod」算轨道；一旦达到 8 条上限，
 * 淘汰前计数恒为 8，8 % 4 = 0（移动端 8 % 2 = 0），此后所有新弹幕全堆到 0 轨重叠。
 * 策略：按「各轨最近一条入场时刻」选最久未用的轨（LRU），容量按屏幕尺寸分档：
 *  移动端 ≤768px → 10 条 / 2 轨；平板 769–1199px → 20 条 / 4 轨；桌面 ≥1200px → 30 条 / 4 轨。
 * 与 CSS 断点一致：mobile ≤768 时弹幕层高 64px（2 轨），其余 132px（4 轨，4×30+4=94px 顶距不裁切）。
 */

export type DanmakuScreenTier = 'mobile' | 'tablet' | 'desktop';
export const DANMAKU_MOBILE_MAX = 768;
export const DANMAKU_TABLET_MAX = 1199;
export const DANMAKU_LANE_HEIGHT = 30;
export const DANMAKU_LANE_TOP = 4;

export const DANMAKU_TIER_LANES: Readonly<Record<DanmakuScreenTier, number>> = {
  mobile: 2, tablet: 4, desktop: 4
};
export const DANMAKU_TIER_CAP: Readonly<Record<DanmakuScreenTier, number>> = {
  mobile: 10, tablet: 20, desktop: 30
};

export function danmakuScreenTier(viewportWidth: number): DanmakuScreenTier {
  if (!(viewportWidth > 0)) return 'desktop';
  if (viewportWidth <= DANMAKU_MOBILE_MAX) return 'mobile';
  if (viewportWidth <= DANMAKU_TABLET_MAX) return 'tablet';
  return 'desktop';
}

export function danmakuLaneCount(viewportWidth: number): number {
  return DANMAKU_TIER_LANES[danmakuScreenTier(viewportWidth)];
}

export function danmakuMaxOnScreen(viewportWidth: number): number {
  return DANMAKU_TIER_CAP[danmakuScreenTier(viewportWidth)];
}

export interface DanmakuPlacement {
  evictCount: number;
  lane: number;
  top: number;
  durationSec: number;
}

export function planDanmakuPlacement(input: {
  viewportWidth: number;
  activeCount: number;
  /** 按轨索引的最近入场时刻（ms）；空轨用 -Infinity */
  laneLastEnteredAt: readonly number[];
}): DanmakuPlacement {
  const laneCount = danmakuLaneCount(input.viewportWidth);
  const maxOnScreen = danmakuMaxOnScreen(input.viewportWidth);
  const evictCount = Math.max(0, input.activeCount - maxOnScreen + 1);
  let lane = 0;
  for (let i = 1; i < laneCount; i++) {
    const t = input.laneLastEnteredAt[i] ?? -Infinity;
    if (t < (input.laneLastEnteredAt[lane] ?? -Infinity)) lane = i;
  }
  return {
    evictCount,
    lane,
    top: lane * DANMAKU_LANE_HEIGHT + DANMAKU_LANE_TOP,
    durationSec: 9 + (lane % 3)
  };
}
