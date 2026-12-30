/**
 * danmakuPolicy.ts —— 弹幕同屏容量、碰撞避让与轨道分配纯策略（零 DOM / 零 three）
 *
 * 根因：旧实现用「淘汰前的 childElementCount % laneMod」算轨道；一旦达到上限，
 * 淘汰前计数恒为 8，8 % 4 = 0（移动端 8 % 2 = 0），此后所有新弹幕全堆到 0 轨重叠。
 * 策略：按「各轨最近一条弹幕真正离开右缘的时刻」做碰撞避让，选最早空闲轨；
 * 若全部轨道仍在碰撞窗口内，返回 delayMs 由视图层有界排队，绝不硬塞重叠。
 * 容量按屏幕尺寸分档：移动端 ≤768px → 10 条 / 2 轨；平板 769–1199px → 20 条 / 4 轨；
 * 桌面 ≥1200px → 30 条 / 4 轨（与 CSS 64/132px 层高一致，4×30+4=94px 顶距不裁切）。
 */

export type DanmakuScreenTier = 'mobile' | 'tablet' | 'desktop';
export const DANMAKU_MOBILE_MAX = 768;
export const DANMAKU_TABLET_MAX = 1199;
export const DANMAKU_LANE_HEIGHT = 30;
export const DANMAKU_LANE_TOP = 4;
/** 碰撞避让安全余量（ms）：前一条右缘离开后再留一点缓冲 */
export const DANMAKU_CLEARANCE_SAFETY_MS = 150;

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

export interface DanmakuLaneTail {
  enteredAt: number;
  durationSec: number;
  /** 该条弹幕的横向宽度（px）；用于计算真正离开右缘的时刻 */
  itemWidth: number;
}

export interface DanmakuPlacement {
  evictCount: number;
  lane: number;
  top: number;
  durationSec: number;
  /** 同轨前一条尚未离开右缘时的等待时长（ms）；>0 须排队而非硬塞 */
  delayMs: number;
}

/** 前一条弹幕右缘离开新弹幕左缘（视口右缘）所需时间：宽度 / 飞行速度 + 安全余量 */
export function danmakuClearanceMs(tail: DanmakuLaneTail, viewportWidth: number): number {
  const w = Math.max(1, tail.itemWidth);
  const travel = Math.max(1, viewportWidth) + w;
  return (w / travel) * tail.durationSec * 1000 + DANMAKU_CLEARANCE_SAFETY_MS;
}

/** 视觉安全间距（px）：两条同轨弹幕右缘/左缘之间至少留此距离 */
export const DANMAKU_COLLISION_GAP_PX = 8;

export interface DanmakuRectCollisionInput {
  /** 每轨最近一条弹幕当前真实右缘 x（px）；空轨用 -Infinity */
  laneRights: readonly number[];
  /** 每轨最近一条弹幕当前真实速度（px/ms）；空轨用 0 */
  laneSpeeds: readonly number[];
  /** 弹幕层右缘 x（＝新弹幕入场左缘） */
  layerRight: number;
  gapPx?: number;
}

export interface DanmakuRectPlacement {
  lane: number;
  /** 选中轨前一条右缘离开入场左缘 + 安全间距所需等待（ms） */
  delayMs: number;
}

/**
 * 真实几何碰撞避让：不依赖估算宽度 / 假时钟，直接依据已渲染元素的 getBoundingClientRect()。
 * 选右缘最靠左（最空）的轨；若其右缘仍越过入场左缘，按该轨实际速度算出精确等待时长。
 */
export function planDanmakuRectCollision(input: DanmakuRectCollisionInput): DanmakuRectPlacement {
  let lane = 0;
  let bestRight = Infinity;
  for (let i = 0; i < input.laneRights.length; i++) {
    const r = input.laneRights[i] ?? -Infinity;
    if (r < bestRight) { bestRight = r; lane = i; }
  }
  const gap = input.gapPx ?? DANMAKU_COLLISION_GAP_PX;
  const overlapPx = bestRight + gap - input.layerRight;
  const speed = input.laneSpeeds[lane] ?? 0;
  const delayMs = overlapPx > 0 && speed > 0 ? Math.ceil(overlapPx / speed) : 0;
  return { lane, delayMs };
}

export function planDanmakuPlacement(input: {
  viewportWidth: number;
  activeCount: number;
  now: number;
  /** 弹幕速度倍率 0.5..2（越大越快、飞行时长越短） */
  speed: number;
  /** 按轨索引的最近一条；空轨用 null */
  laneLast: ReadonlyArray<DanmakuLaneTail | null>;
}): DanmakuPlacement {
  const laneCount = danmakuLaneCount(input.viewportWidth);
  const maxOnScreen = danmakuMaxOnScreen(input.viewportWidth);
  const evictCount = Math.max(0, input.activeCount - maxOnScreen + 1);
  const speed = input.speed > 0 ? input.speed : 1;
  let lane = 0;
  let bestFreeAt = Infinity;
  for (let i = 0; i < laneCount; i++) {
    const tail = input.laneLast[i];
    const freeAt = tail
      ? tail.enteredAt + danmakuClearanceMs(tail, input.viewportWidth)
      : -Infinity;
    if (freeAt < bestFreeAt) { bestFreeAt = freeAt; lane = i; }
  }
  const baseDuration = 9 + (lane % 3);
  return {
    evictCount,
    lane,
    top: lane * DANMAKU_LANE_HEIGHT + DANMAKU_LANE_TOP,
    durationSec: Number((baseDuration / speed).toFixed(2)),
    delayMs: Number.isFinite(bestFreeAt) ? Math.max(0, Math.ceil(bestFreeAt - input.now)) : 0
  };
}
