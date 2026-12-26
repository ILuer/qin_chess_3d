/**
 * quality.ts - adaptive quality tiers / frame-time decision (G-15 migration, 2026-12-27)
 * Pure logic (no three/DOM); shared by scene.ts and gate check-perf-quality.
 */
export interface QualityPreset {
  pixelRatio: number | null;
  shadows: boolean | null;
  deco: boolean;
  lowMesh: boolean;
}

export const QUALITY_LEVELS: readonly QualityPreset[] = [
  { pixelRatio: 0.75, shadows: false, deco: false, lowMesh: true },
  { pixelRatio: 0.75, shadows: false, deco: true, lowMesh: false },
  { pixelRatio: 0.85, shadows: false, deco: true, lowMesh: false },
  { pixelRatio: null, shadows: null, deco: true, lowMesh: false }
];

export const FPS_DROP_THRESHOLD = 40;
export const FPS_RISE_THRESHOLD = 55;
export const QUALITY_COOLDOWN = 4;
export const QUALITY_RISE_COOLDOWN = 15;
export const FPS_WINDOW_MIN = 90;
export const FPS_FRAME_CLAMP = 0.5;

export interface QualityDecision {
  action: 'hold' | 'drop' | 'rise';
  level: number;
  avgFps: number;
  median: number | null;
  p75: number | null;
}

export function decideQualityWindow(frames: readonly number[], currentLevel: number): QualityDecision {
  const w = frames
    .filter(dt => Number.isFinite(dt) && dt > 0)
    .map(dt => Math.min(dt, FPS_FRAME_CLAMP));
  if (w.length < FPS_WINDOW_MIN) {
    return { action: 'hold', level: currentLevel, avgFps: 0, median: null, p75: null };
  }
  const sorted = w.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length * 0.5)]!;
  const p75 = sorted[Math.floor(sorted.length * 0.75)]!;
  const level = Math.max(0, Math.min(QUALITY_LEVELS.length - 1, currentLevel));
  if (median > 1 / FPS_DROP_THRESHOLD && level > 0) {
    return { action: 'drop', level: level - 1, avgFps: 1 / median, median, p75 };
  }
  if (p75 < 1 / FPS_RISE_THRESHOLD && level < QUALITY_LEVELS.length - 1) {
    return { action: 'rise', level: level + 1, avgFps: 1 / p75, median, p75 };
  }
  return { action: 'hold', level, avgFps: 0, median, p75 };
}

export function cooldownForQualityChange(fromLevel: number, toLevel: number): number {
  return toLevel < fromLevel ? QUALITY_COOLDOWN : QUALITY_RISE_COOLDOWN;
}
