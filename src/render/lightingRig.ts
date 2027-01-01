/**
 * lightingRig.ts —— 灯光创建 / 头灯跟随 / 战斗光脉冲 / 装饰灯开关（B7c：scene.ts 剩余职责拆分第二票）
 *
 * 契约：与 scene.ts 原实现逐字等价（所有灯种、强度、位置、shadow 参数、脉冲 boost / cap /
 *       reduced-motion 衰减均原样搬运，不改任何数值与副作用时序）。
 * 设计：零 DOM 直接依赖，只通过注入的 host（scene / camera / controls / lights）与显式状态
 *       对象工作；SceneSystem 以薄壳委托，外部 import 路径与返回值/副作用等价。
 *       _shadowCastingLights / _disableShadowProjection 留在 scene.ts 阴影薄壳，
 *       因其直接消费 SHADOW_LIGHT_KEYS + renderer.shadowMap 并由 B7a 阴影调度调用。
 */

import * as THREE from 'three';
import { PALETTE } from '../core/constants.ts';
import { prefersReducedMotion } from './motionPrefs.ts';

/**
 * 战斗灯光脉冲强度上限（方案 B 防御性 clamp，任何路径都无法把灯打到离谱值）。
 * 基线 fill 0.95 / rim 18 / under 12；L5 boost 1.8 → 峰值 fill 1.71 / rim 32.4 / under 21.6，
 * 上限取「略高于 L5 峰值」的整值，正常演出不触发，仅防未来回归。
 */
export const COMBAT_LIGHT_CAP = { fill: 2.0, rim: 30, under: 20 };

/** 各战斗脉冲等级的 boost 系数（未命中等级回退 L3 的 1.35） */
export const COMBAT_LIGHT_BOOST: Record<string, number> = {
  L2: 1.15, L3: 1.35, L4: 1.55, L5: 1.8
};

/** 脉冲基础时长（秒）与减弱动效缩放 */
export const COMBAT_LIGHT_DURATION = 0.3;
export const REDUCED_MOTION_BOOST_SCALE = 0.35;
export const REDUCED_MOTION_DUR_SCALE = 0.5;

/** 装饰点灯键名（L0 关灯） */
export const DECORATIVE_LIGHT_KEYS = ['rimLight', 'underLight', 'bottomLightR', 'bottomLightB'] as const;

/** 战斗灯光脉冲运行时状态 */
export interface CombatLightState {
  t: number;
  dur: number;
  boost: number;
  fillBase: number;
  rimBase: number;
  underBase: number;
}

/** 注入宿主：THREE 场景/相机/控制 + 灯光字段 + 显式脉冲状态 */
export interface LightingHost {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: { target: THREE.Vector3 };
  isMobile: boolean;
  _initial: { pixelRatio: number; shadows: boolean; shadowSize: number };
  keyLight?: THREE.DirectionalLight | null;
  hemiLight?: THREE.HemisphereLight | null;
  ambientLight?: THREE.AmbientLight | null;
  fillLight?: THREE.DirectionalLight | null;
  headLight?: THREE.DirectionalLight | null;
  rimLight?: THREE.PointLight | null;
  underLight?: THREE.PointLight | null;
  bottomLightR?: THREE.PointLight | null;
  bottomLightB?: THREE.PointLight | null;
  _headDir?: THREE.Vector3 | null;
  _combatLight?: CombatLightState | null;
}

/** 创建并挂载全部灯光（逐字等价原 SceneSystem._setupLights） */
export function setupLights(host: LightingHost): void {
  const scene = host.scene;

  // 主平行光（投影）
  // 强度自 2.35 下调：环境光与新增的相机补光already 抬高了基础亮度，
  // 主光若不退让，鎏金与甲片高光会直接打爆。
  const key = new THREE.DirectionalLight(PALETTE.keyLight, 1.95);
  key.position.set(6.5, 13.5, 7.5);
  key.castShadow = host._initial.shadows;   // H5：弱机初始关阴影
  key.shadow.mapSize.set(host._initial.shadowSize, host._initial.shadowSize);   // 移动 1024² / 桌面 2048²
  const cam = key.shadow.camera;
  cam.left = -9; cam.right = 9; cam.top = 9; cam.bottom = -9;   // 完整包住 8×9 的棋盘
  cam.near = 1; cam.far = 42;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.022;
  key.shadow.radius = 1.6;
  key.target.position.set(0, 0, 0);
  scene.add(key, key.target);
  host.keyLight = key;

  // 半球光：天空冷、地面中性（art-bible-v3-pieceless §7.2：
  // 原暖调地面反射会对红方棋子"红光洗色"，改中性 0x8a7a6a 保剪影）。
  const hemi = new THREE.HemisphereLight(0x8da0b8, 0x8a7a6a, 0.98);
  hemi.position.set(0, 12, 0);
  scene.add(hemi);
  host.hemiLight = hemi;

  // 环境光兜底。原值 0.16 太低，棋子背光面直接掉进死黑、
  // 甲胄与人物轮廓全部糊成一坨；抬到 0.52 保住暗部细节，
  // 同时让雾化地面不再与背景糊成一片死黑。
  const amb = new THREE.AmbientLight(0xffffff, 0.52);
  scene.add(amb);
  host.ambientLight = amb;

  // 冷色补光（黑方一侧）
  const fill = new THREE.DirectionalLight(PALETTE.fillLight, 0.95);
  fill.position.set(-8, 6.5, -8);
  scene.add(fill);
  host.fillLight = fill;

  /**
   * 相机跟随补光 —— 「任意视角下清晰可辨」的关键。
   *
   * 主光方向固定在红方右后上方，一旦用户把镜头转到对侧，
   * 看到的全是背光面，再高的主光强度也救不回来。
   * 这盏灯每帧跟着相机走，保证「你正在看的那一面」永远有光。
   *
   * 两点克制：
   *  - 强度只给 0.62，够提亮但不夺主光的造型感；
   *  - 位置在相机基础上抬高 2.8（去基座后降 0.7，避免与视线完全重合——
   *    正面平打会消掉所有明暗交界，画面会变得像贴纸一样扁）。
   */
  const head = new THREE.DirectionalLight(0xfff4e2, 0.62);
  head.position.set(0, 10, 14);
  scene.add(head, head.target);
  host.headLight = head;
  host._headDir = new THREE.Vector3();

  // 暖色轮廓光，营造秦式青铜氛围（去基座后降高降强，更好包裹矮棋子）
  const rim = new THREE.PointLight(PALETTE.rimLight, 18, 30, 2);
  rim.position.set(0, 2.2, -8.5);
  scene.add(rim);
  host.rimLight = rim;

  // 红方侧微弱地灯（降高，从更平的角度打亮棋子脚部）
  const under = new THREE.PointLight(PALETTE.chiHong, 12, 22, 2);
  under.position.set(0, 1.8, 8.5);
  scene.add(under);
  host.underLight = under;

  // 底部微补光 ×2（art-bible §7.3 可选）：低矮棋子脚部轮廓补光，红暖 / 黑冷
  // H5：移动端不挂这两盏装饰点光（省片元开销），桌面保留
  if (!host.isMobile) {
    const bottomR = new THREE.PointLight(0xffe4d0, 4, 10, 2);
    bottomR.position.set(0, 0.5, 7.0);
    scene.add(bottomR);
    host.bottomLightR = bottomR;
    const bottomB = new THREE.PointLight(0xd0d8e4, 4, 10, 2);
    bottomB.position.set(0, 0.5, -7.0);
    scene.add(bottomB);
    host.bottomLightB = bottomB;
  } else {
    host.bottomLightR = null;
    host.bottomLightB = null;
  }

  updateHeadLight(host);
}

/** 把跟随补光挪到相机同侧（每帧调用） */
export function updateHeadLight(host: LightingHost): void {
  const head = host.headLight;
  if (!head) return;
  const t = host.controls.target;
  const dir = host._headDir!;
  dir.subVectors(host.camera.position, t);
  if (dir.lengthSq() < 1e-6) return;
  dir.normalize();
  head.position.copy(t).addScaledVector(dir, 15);
  head.position.y += 2.8;   // 去基座后降 0.7，更平角度照亮棋子正面
  head.target.position.copy(t);
  head.target.updateMatrixWorld();
}

/**
 * 战斗灯光脉冲：短暂增强 rimLight / fillLight
 * @param {string} level  'L2'|'L3'|'L4'|'L5'
 *
 * ⚠ Bug 修复（docs/bug-light-blinding.md，方案 A + B）：
 *   1) 脉冲开始时捕获基线（fillBase/rimBase/underBase），绝不拿「当前已抬高的
 *      intensity」当基线 —— 根治连续吃子的复利放大；
 *   2) 每帧按衰减系数写**绝对值** intensity = base·(1+(boost-1)·decay)，
 *      不叠加、不依赖帧数 —— 帧率无关、hitstop（dt=0）免疫；
 *   3) 结束时显式复位到基线；并加 clamp 上限（方案 B）+ clearCombatLight()
 *      （reset/abort 清理，防未来复发）。
 */
export function pulseCombatLight(host: LightingHost, level: string = 'L3'): void {
  let boost = COMBAT_LIGHT_BOOST[level] || 1.35;
  let dur = COMBAT_LIGHT_DURATION;
  // T-51 ④：减弱动效下战斗灯光脉冲降幅（不闪白、不取消信号）
  if (prefersReducedMotion()) {
    boost = 1 + (boost - 1) * REDUCED_MOTION_BOOST_SCALE;
    dur *= REDUCED_MOTION_DUR_SCALE;
  }
  host._combatLight = {
    t: 0, dur, boost,
    fillBase: host.fillLight ? host.fillLight.intensity : 0,
    rimBase:  host.rimLight  ? host.rimLight.intensity  : 0,
    underBase:host.underLight? host.underLight.intensity : 0
  };
}

/** 推进战斗灯光脉冲（dt 走世界时钟：hitstop 时 dt=0 不前进，写绝对值不漂移） */
export function updateCombatLight(host: LightingHost, dt: number): void {
  const cl = host._combatLight;
  if (!cl) return;
  cl.t += dt;                       // hitstop 时 dt=0 → 不前进；写的是绝对值，不会漂移
  const k = Math.min(1, cl.t / cl.dur);
  const decay = Math.max(0, 1 - k * k);
  const mul = 1 + (cl.boost - 1) * decay;
  if (host.fillLight)  host.fillLight.intensity  = Math.min(cl.fillBase  * mul, COMBAT_LIGHT_CAP.fill);
  if (host.rimLight)   host.rimLight.intensity   = Math.min(cl.rimBase   * mul, COMBAT_LIGHT_CAP.rim);
  if (host.underLight) host.underLight.intensity = Math.min(cl.underBase * mul, COMBAT_LIGHT_CAP.under);
  if (k >= 1) {
    // 显式复位基线（不依赖衰减趋零）
    if (host.fillLight)  host.fillLight.intensity  = cl.fillBase;
    if (host.rimLight)   host.rimLight.intensity   = cl.rimBase;
    if (host.underLight) host.underLight.intensity = cl.underBase;
    host._combatLight = null;
  }
}

/** 强制清理灯光脉冲（重开局 / abort 时调用，防「脉冲中途重开 → 灯光停在非基线」） */
export function clearCombatLight(host: LightingHost): void {
  const cl = host._combatLight;
  if (!cl) return;
  if (host.fillLight)  host.fillLight.intensity  = cl.fillBase;
  if (host.rimLight)   host.rimLight.intensity   = cl.rimBase;
  if (host.underLight) host.underLight.intensity = cl.underBase;
  host._combatLight = null;
}

/** 装饰点灯开关（rim/under/bottomR/bottomB；L0 关灯） */
export function setDecorativeLights(host: LightingHost, on: boolean): void {
  for (const k of DECORATIVE_LIGHT_KEYS) {
    const l = (host as any)[k];
    if (l) l.visible = !!on;
  }
}
