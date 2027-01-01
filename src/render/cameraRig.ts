/**
 * cameraRig.ts —— 相机 / 视角控制纯策略（B7b：scene.ts 剩余职责拆分第一票）
 *
 * 契约：棋盘台面顶部 y = 0；红方在 +Z 侧（画面下方）；相机默认位于红方后上方。
 * 单一真源：VIEW_PRESETS / 极角与距离上限 / 球坐标插值 / 窄屏 fitted 半径 /
 *           tween、flip、topView 切换 / 屏震与镜头微推，全部在此落地。
 *
 * 设计：零 DOM 直接依赖，只通过注入的 host（camera + controls）与显式状态对象工作，
 *       SceneSystem 以薄壳委托，外部 import 路径与返回值/副作用逐字等价。
 */

import * as THREE from 'three';
import { RED, BLACK, TIMING } from '../core/constants.ts';
import { FIXED_VIEW_FIT, computeFixedViewFitRadius } from './followCamera.ts';
import { prefersReducedMotion } from './motionPrefs.ts';

/** 视角预设（球坐标，相对 controls.target） */
export const VIEW_PRESETS = {
  red: { radius: 13.6, phi: 0.64, theta: 0.0 },
  black: { radius: 13.6, phi: 0.64, theta: Math.PI },
  top: { radius: 12.4, phi: 0.17, theta: 0.0 },
  topBlack: { radius: 12.4, phi: 0.17, theta: Math.PI }
};

export const MIN_POLAR = 0.15;
export const MAX_POLAR = 1.35;
export const ORBIT_CONFIG = {
  enableDamping: true,
  dampingFactor: 0.075,
  rotateSpeed: 0.62,
  zoomSpeed: 0.85,
  minPolarAngle: MIN_POLAR,     // 防止翻到棋盘上方奇怪角度
  maxPolarAngle: MAX_POLAR,     // 防止转到棋盘下面
  minDistance: 6.5,
  maxDistance: FIXED_VIEW_FIT.maxR,   // 30：仅窄屏 fitted 视图需要（桌面默认视野远小于此）
  enablePan: false,             // 禁用平移，避免棋盘跑出视野
  target: { x: 0, y: 0.2, z: 0 }
};

export type SphericalPreset = { radius: number; phi: number; theta: number };

export type ViewTween = {
  from: SphericalPreset;
  to: SphericalPreset;
  baseRadius: number;
  t: number;
  dur: number;
};

export type ShakeState = { t: number; dur: number; intensity: number };

export type CameraPushState = {
  t: number;
  dur: number;
  strength: number;
  startPos: THREE.Vector3;
  pushPos: THREE.Vector3;
};

/** OrbitControls 结构化最小面（零 addon 依赖，scene.ts 传入的真实 OrbitControls 结构兼容） */
export interface OrbitControlsLike {
  target: THREE.Vector3;
  enabled: boolean;
  enableDamping: boolean;
  dampingFactor: number;
  rotateSpeed: number;
  zoomSpeed: number;
  minDistance: number;
  maxDistance: number;
  minPolarAngle: number;
  maxPolarAngle: number;
  enablePan: boolean;
  update(): unknown;
}

/** 注入宿主：只要求 three 相机与 OrbitControls 的最小面（零 DOM 直接依赖） */
export interface CameraHost {
  camera: THREE.PerspectiveCamera;
  controls: OrbitControlsLike;
}

export interface ViewTweenHost extends CameraHost {
  _viewTween: ViewTween | null;
}

export interface ViewState {
  viewSide: string;
  isTopView: boolean;
  currentView: string;
}

export interface ShakeHost {
  _shake: ShakeState;
  _shakeOffset: THREE.Vector3;
}

export interface CameraPushHost extends CameraHost {
  _cameraPush?: CameraPushState | null;
}

/** 按 ORBIT_CONFIG 配置 OrbitControls（构造期一次） */
export function configureOrbitControls(controls: OrbitControlsLike): void {
  controls.enableDamping = ORBIT_CONFIG.enableDamping;
  controls.dampingFactor = ORBIT_CONFIG.dampingFactor;
  controls.rotateSpeed = ORBIT_CONFIG.rotateSpeed;
  controls.zoomSpeed = ORBIT_CONFIG.zoomSpeed;
  controls.minPolarAngle = ORBIT_CONFIG.minPolarAngle;
  controls.maxPolarAngle = ORBIT_CONFIG.maxPolarAngle;
  controls.minDistance = ORBIT_CONFIG.minDistance;
  controls.maxDistance = ORBIT_CONFIG.maxDistance;
  controls.enablePan = ORBIT_CONFIG.enablePan;
  controls.target.set(ORBIT_CONFIG.target.x, ORBIT_CONFIG.target.y, ORBIT_CONFIG.target.z);
}

/** easeInOutCubic */
export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** 角度插值：走最短弧 */
export function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

/** 当前球坐标 */
export function currentSpherical(host: CameraHost): SphericalPreset {
  const off = new THREE.Vector3().subVectors(host.camera.position, host.controls.target);
  const s = new THREE.Spherical().setFromVector3(off);
  return { radius: s.radius, phi: s.phi, theta: s.theta };
}

/** 立即应用一个球坐标预设（raw：tween 中间帧用，不放大距离） */
export function applyPreset(host: CameraHost, p: SphericalPreset): void {
  const s = new THREE.Spherical(p.radius, p.phi, p.theta);
  const v = new THREE.Vector3().setFromSpherical(s).add(host.controls.target);
  host.camera.position.copy(v);
  host.camera.lookAt(host.controls.target);
}

/**
 * 计算窄屏 fitted 半径（方向优先显式传入；缺省用当前相机→target 方向）。
 * 桌面宽屏（aspect ≥ 阈值）返回 baseRadius 本身 → 零回归。
 */
export function fittedRadius(host: CameraHost, baseRadius: number, dir?: THREE.Vector3): number {
  if (!dir) {
    dir = new THREE.Vector3().subVectors(host.camera.position, host.controls.target);
    if (dir.lengthSq() < 1e-9) dir.set(0, 1, 0);
    dir.normalize();
  }
  return computeFixedViewFitRadius({
    fov: host.camera.fov,
    aspect: host.camera.aspect,
    dir,
    target: host.controls.target,
    baseRadius
  });
}

/** 应用一个「最终」球坐标预设（含窄屏全棋盘入框适配） */
export function applyFinalPreset(host: CameraHost, p: SphericalPreset): void {
  const dir = new THREE.Vector3().setFromSpherical(new THREE.Spherical(1, p.phi, p.theta)).normalize();
  const radius = fittedRadius(host, p.radius, dir);
  applyPreset(host, { ...p, radius });
}

/**
 * 当前球坐标中，与某个视角预设最接近时返回其基础半径（未 fitted），否则回退 fallback。
 * 用于 resize 后判断「该恢复到哪个预设距离」（用户自由旋转/缩放的视角则保持其缩放）。
 */
export function baseRadiusForView(phi: number, theta: number, fallback: number): number {
  let best: SphericalPreset | null = null, bestD = Infinity;
  for (const p of Object.values(VIEW_PRESETS)) {
    const dPhi = Math.abs(phi - p.phi);
    const dTheta = Math.min(Math.abs(theta - p.theta), Math.PI * 2 - Math.abs(theta - p.theta));
    const d = dPhi + dTheta;
    if (d < bestD) { bestD = d; best = p; }
  }
  return (best && bestD < 0.2) ? best.radius : fallback;
}

/**
 * 平滑切换到某个球坐标；同时写 _viewTween 与 controls.enabled=false（注意 followCam 让位由 main 负责）。
 * @param {number} [duration] 秒
 */
export function startViewTween(host: ViewTweenHost, to: SphericalPreset, duration: number = TIMING.viewTween): void {
  const from = currentSpherical(host);
  // 目标半径做窄屏 fitted（方向取目标预设方向）；baseRadius 记住未 fitted 值，
  // 供 resize 中途切换视口时正确回退到桌面预设距离
  const dir = new THREE.Vector3().setFromSpherical(new THREE.Spherical(1, to.phi, to.theta)).normalize();
  const radius = fittedRadius(host, to.radius, dir);
  // T-51 ④：减弱动效下视角切换瞬移（保留目标姿态与 controls 解锁时序）
  const dur = prefersReducedMotion() ? 0.001 : Math.max(0.001, duration);
  host._viewTween = { from, to: { ...to, radius }, baseRadius: to.radius, t: 0, dur };
  host.controls.enabled = false;
}

/** 视角插值是否进行中（用于锁输入） */
export function isViewAnimating(host: ViewTweenHost): boolean {
  return !!host._viewTween;
}

/** 每帧推进视角插值（补间结束后解锁 controls 并更新；无补间时照常 controls.update） */
export function stepViewTween(host: ViewTweenHost, worldDt: number): void {
  if (host._viewTween) {
    const tw = host._viewTween;
    tw.t += worldDt;
    const k = Math.min(1, tw.t / tw.dur);
    const e = easeInOutCubic(k);
    const radius = tw.from.radius + (tw.to.radius - tw.from.radius) * e;
    const phi = tw.from.phi + (tw.to.phi - tw.from.phi) * e;
    const theta = lerpAngle(tw.from.theta, tw.to.theta, e);
    applyPreset(host, { radius, phi, theta });
    if (k >= 1) {
      host._viewTween = null;
      host.controls.enabled = true;
      host.controls.update();
    }
  } else {
    host.controls.update();
  }
}

/** 复位到当前执棋方的默认视角 */
export function resetView(host: ViewTweenHost & ViewState, animate = true): void {
  host.isTopView = false;
  const p = host.viewSide === BLACK ? VIEW_PRESETS.black : VIEW_PRESETS.red;
  if (animate) startViewTween(host, p); else { applyFinalPreset(host, p); host.controls.update(); }
  host.currentView = host.viewSide === BLACK ? 'black' : 'red';
}

/** 翻转到某一方视角（不传参则在红黑之间切换） */
export function flipView(host: ViewTweenHost & ViewState, side?: string): string {
  host.viewSide = side || (host.viewSide === RED ? BLACK : RED);
  const key = host.isTopView
    ? (host.viewSide === BLACK ? 'topBlack' : 'top')
    : (host.viewSide === BLACK ? 'black' : 'red');
  startViewTween(host, VIEW_PRESETS[key]);
  host.currentView = key;
  return host.viewSide;
}

/** 俯视 / 斜视切换 */
export function toggleTopView(host: ViewTweenHost & ViewState): boolean {
  host.isTopView = !host.isTopView;
  const key = host.isTopView
    ? (host.viewSide === BLACK ? 'topBlack' : 'top')
    : (host.viewSide === BLACK ? 'black' : 'red');
  startViewTween(host, VIEW_PRESETS[key], 0.6);
  host.currentView = key;
  return host.isTopView;
}

/** 视口变化后的窄屏 fitted 再适配（viewAutoFit=false 时为跟随模式让位，直接早退） */
export function fitViewOnResize(host: ViewTweenHost, viewAutoFit: boolean): void {
  if (!viewAutoFit) return;
  if (host._viewTween) {
    // 补间进行中：只更新目标半径（方向沿用目标预设方向），当前帧照常插值
    const to = host._viewTween.to;
    const dir = new THREE.Vector3().setFromSpherical(new THREE.Spherical(1, to.phi, to.theta)).normalize();
    to.radius = fittedRadius(host, host._viewTween.baseRadius, dir);
  } else {
    const cur = currentSpherical(host);
    const dir = new THREE.Vector3().subVectors(host.camera.position, host.controls.target);
    if (dir.lengthSq() < 1e-9) dir.set(0, 1, 0);
    dir.normalize();
    // 基础距离：当前方向若匹配某个预设则用其预设距离（桌面恢复默认视野），
    // 否则保留用户当前缩放（仅做「放不下就拉远」的兜底）。
    const base = baseRadiusForView(cur.phi, cur.theta, cur.radius);
    const fitted = fittedRadius(host, base, dir);
    if (Math.abs(fitted - cur.radius) > 0.01) {
      host.camera.position.copy(host.controls.target).addScaledVector(dir, fitted);
      host.camera.lookAt(host.controls.target);
      host.controls.update();
    }
  }
}

/**
 * 相机震动
 * @param {number} intensity 世界单位，吃子 0.06 / 将军 0.12 / 将死 0.22
 * @param {number} duration 秒
 */
export function screenShake(host: ShakeHost, intensity = 0.08, duration = 0.28): void {
  // T-51 ④：场景层也收敛屏震（effects 已缩一次，直接调用 sceneSys 同样受控）
  if (prefersReducedMotion()) { intensity *= 0.25; duration *= 0.5; }
  // 取较强的一次，避免叠加过头
  if (intensity >= host._shake.intensity || host._shake.t >= host._shake.dur) {
    host._shake.intensity = intensity;
    host._shake.dur = duration;
    host._shake.t = 0;
  }
}

/** 推进屏震偏移（屏震是过程量：走墙钟 rawDt，定格不会留下静态歪镜头） */
export function updateShake(host: ShakeHost, dt: number): void {
  const s = host._shake;
  if (s.t >= s.dur) { host._shakeOffset.set(0, 0, 0); return; }
  s.t += dt;
  const k = Math.max(0, 1 - s.t / s.dur);
  const amp = s.intensity * k * k;
  host._shakeOffset.set(
    (Math.random() * 2 - 1) * amp,
    (Math.random() * 2 - 1) * amp * 0.7,
    (Math.random() * 2 - 1) * amp
  );
}

/**
 * 镜头微推：沿 controls.target 方向短暂推近
 * @param {number} strength  强度 0.6–1.2（M2 微推 / A2 冲击）
 * @param {number} duration  秒
 */
export function cameraPush(host: CameraPushHost, strength = 0.6, duration = 0.3): void {
  const dir = new THREE.Vector3();
  dir.subVectors(host.controls.target, host.camera.position).normalize();
  if (dir.lengthSq() < 1e-6) return;
  // T-51 ④：减弱动效下镜头微推收敛幅度与时长（信号保留）
  if (prefersReducedMotion()) { strength *= 0.25; duration *= 0.5; }

  host._cameraPush = {
    t: 0,
    dur: duration,
    strength,
    startPos: host.camera.position.clone(),
    pushPos: host.camera.position.clone().add(dir.multiplyScalar(strength))
  };
}

/** 每帧推进镜头微推（easeOutQuad：推过去 → 回稳） */
export function updateCameraPush(host: CameraPushHost, dt: number): void {
  const p = host._cameraPush;
  if (!p || p.t >= p.dur) { host._cameraPush = null; return; }
  p.t += dt;
  const k = Math.min(1, p.t / p.dur);
  // easeOutQuad：推过去 → 回稳
  const ease = k < 0.5
    ? 2 * k * k
    : 1 - Math.pow(-2 * k + 2, 2) / 2;
  host.camera.position.lerpVectors(p.pushPos, p.startPos, ease);
}
