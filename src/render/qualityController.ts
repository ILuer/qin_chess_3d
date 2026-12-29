/**
 * qualityController.ts —— FPS 追踪 + 质量档升降判定纯策略（B7c：scene.ts 剩余职责拆分第二票）
 *
 * 阈值 / 冷却 / 窗口判据全部沿用 ./quality.ts（QUALITY_LEVELS / decideQualityWindow /
 * cooldownForQualityChange），不改任何数值，与 scripts/check-perf-quality.mjs 判据同源。
 * 零 three/DOM 直接依赖：只操作注入的显式状态对象（_qualityLocked / _qualityCooldown /
 * _qualityLevel / _fpsWindow），渲染副作用（setPixelRatio / setShadowsEnabled / 装饰灯 /
 * resize / invalidateShadow / onQualityDrop）由 SceneSystem 薄壳按原顺序执行。
 */

import {
  QUALITY_LEVELS, FPS_WINDOW_MIN, FPS_FRAME_CLAMP,
  decideQualityWindow, cooldownForQualityChange
} from './quality.ts';

/** 最高质量档（3 = 初始满配） */
export const QUALITY_MAX_LEVEL = 3;

/** 质量档渲染参数计划（_applyQualityLevel 的纯计算部分） */
export interface QualityPlan {
  pixelRatio: number;
  shadows: boolean;
  deco: boolean;
  lowMesh: boolean;
}

/** 注入宿主：仅四格显式 FPS/质量档状态 */
export interface QualityHost {
  _qualityLocked: boolean;
  _qualityCooldown: number;
  _qualityLevel: number;
  _fpsWindow: number[];
}

/** 档位变更的结果（供薄壳执行渲染副作用与降档回调） */
export interface QualityChangeResult {
  changed: true;
  level: number;
  dropping: boolean;
  cooldown: number;
  avgFps: number;
  notifyDrop: boolean;
}

/**
 * 切换质量档位的状态机部分（H5 分级状态机：3→2 关阴影+降 PR / 2→1 再降 PR / 1→0 关灯+强制低模）。
 * 参数钳制、冷却与「是否触发 onQualityDrop」判定等价于原 SceneSystem._setQualityLevel。
 * applyChange 在状态写入后立刻回调，保证 _applyQualityLevel → onQualityDrop 的原调用顺序。
 */
export function setQualityLevel(
  host: QualityHost,
  level: number,
  avgFps: number = 0,
  applyChange?: (result: QualityChangeResult) => void
): QualityChangeResult | null {
  if (host._qualityLocked) return null;
  const clamped = Math.max(0, Math.min(QUALITY_MAX_LEVEL, level));
  if (clamped === host._qualityLevel) return null;
  const dropping = clamped < host._qualityLevel;
  host._qualityLevel = clamped;
  // 升档后加长冷却：杜绝抖动（判据在 quality.ts，G-15）
  host._qualityCooldown = cooldownForQualityChange(dropping ? 1 : 0, dropping ? 0 : 1);
  const result: QualityChangeResult = {
    changed: true, level: clamped, dropping,
    cooldown: host._qualityCooldown, avgFps, notifyDrop: dropping
  };
  if (applyChange) applyChange(result);
  return result;
}

/**
 * 每帧 FPS 采样与窗口判定（等价于原 SceneSystem._trackFps）：
 * 锁定档不采样；冷却期只递减冷却；窗口满 90 帧按 decideQualityWindow 决策并清空窗口。
 * 非 hold 时走 setQualityLevel（保持钳制与冷却语义），有变更才回调 applyChange。
 */
export function trackFps(
  host: QualityHost,
  dt: number,
  applyChange?: (result: QualityChangeResult) => void
): QualityChangeResult | null {
  if (host._qualityLocked || dt <= 0) return null;
  // 档位切换冷却期：不采样不判定（防来回抖动）
  if (host._qualityCooldown > 0) { host._qualityCooldown -= dt; return null; }
  const w = host._fpsWindow;
  w.push(Math.min(dt, FPS_FRAME_CLAMP));
  if (w.length < FPS_WINDOW_MIN) return null;
  const d = decideQualityWindow(w, host._qualityLevel);
  w.length = 0;
  if (d.action === 'hold') return null;
  return setQualityLevel(host, d.level, d.avgFps, applyChange);
}

/**
 * 按当前档位与设备初始配置推导渲染参数（等价于原 _applyQualityLevel 的计算部分）：
 * 像素比不高于初始值（弱机初始 1 不会更低）；初始关阴影的弱机不会再开。
 */
export function resolveQualityPlan(
  level: number,
  initial: { pixelRatio: number; shadows: boolean }
): QualityPlan {
  const L = QUALITY_LEVELS[level]!;
  let pr = L.pixelRatio == null ? initial.pixelRatio : L.pixelRatio;
  pr = Math.min(pr, initial.pixelRatio);
  let shadows = L.shadows == null ? initial.shadows : L.shadows;
  shadows = shadows && initial.shadows;
  return { pixelRatio: pr, shadows, deco: L.deco !== false, lowMesh: !!L.lowMesh };
}
