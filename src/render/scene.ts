/**
 * scene.js —— 场景 / 相机 / 渲染器 / 灯光 / 视角控制 / 帧率自适应
 *
 * 契约：棋盘台面顶部 y = 0；红方在 +Z 侧（画面下方）；相机默认位于红方后上方。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PALETTE, RED, BLACK, TIMING } from '../core/constants.ts';
import { FIXED_VIEW_FIT, computeFixedViewFitRadius } from './followCamera.ts';

// 窄屏 fixed 视图自适应（QIN-UI-FIX-MOBILE-CAM）：
// 方案与常量定义在 followCamera.js（相机 fit 逻辑同源、Node 可测），此处再导出以保持 API。
export { FIXED_VIEW_FIT, computeFixedViewFitRadius };

/** 视角预设（球坐标，相对 controls.target） */
export const VIEW_PRESETS = {
  red: { radius: 13.6, phi: 0.64, theta: 0.0 },
  black: { radius: 13.6, phi: 0.64, theta: Math.PI },
  top: { radius: 12.4, phi: 0.17, theta: 0.0 },
  topBlack: { radius: 12.4, phi: 0.17, theta: Math.PI }
};

const MIN_POLAR = 0.15;
const MAX_POLAR = 1.35;

/**
 * 场景底色 / 雾色：PALETTE.bg 已提至 0x1a1f2a，此处再抬一档。
 * 棋盘已提亮，四周若仍压近黑，整个场景会读成一个黑洞；底色与面板同步抬升，
 * 才能让棋子和棋盘在背景上保有清晰的剪影，同时不破坏秦风暗金的氛围。
 * 两者取同色系并让雾色略亮于底色，远端才读作空气透视而非一团死黑。
 */
const BG_COLOR = 0x2b3140;
const FOG_COLOR = 0x353d4e;

/**
 * 战斗灯光脉冲强度上限（方案 B 防御性 clamp，任何路径都无法把灯打到离谱值）。
 * 基线 fill 0.95 / rim 18 / under 12；L5 boost 1.8 → 峰值 fill 1.71 / rim 32.4 / under 21.6，
 * 上限取「略高于 L5 峰值」的整值，正常演出不触发，仅防未来回归。
 */
const COMBAT_LIGHT_CAP = { fill: 2.0, rim: 30, under: 20 };

/** easeInOutCubic */
function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** 角度插值：走最短弧 */
function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

// ---------------------------------------------------------------------------
// H5 · 能力探测与分级帧率状态机
// ---------------------------------------------------------------------------

/** 移动端判定：UA 移动标识，或触屏 + 小屏（<768 短边） */
function detectMobile(): boolean {
  try {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    const uaMobile = /Android|iPhone|iPad|iPod|Mobile|Windows Phone|webOS/i.test(ua);
    const touch = typeof window !== 'undefined' && (
      'ontouchstart' in window ||
      (typeof navigator !== 'undefined' && navigator.maxTouchPoints && navigator.maxTouchPoints > 0)
    );
    const small = typeof window !== 'undefined' &&
      Math.min(window.innerWidth || 0, window.innerHeight || 0) < 768;
    return !!(uaMobile || (touch && small));
  } catch (e) { return false; }
}

/** 弱机判定：CPU 核数 < 6（移动端降档口径） */
function detectWeak(): boolean {
  try {
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 8;
    return cores > 0 && cores < 6;
  } catch (e) { return false; }
}

/** ?quality=high 手动覆盖：锁定初始档位，不做自动降档 */
function qualityOverride(): string | null {
  try {
    const q = new URLSearchParams(window.location.search).get('quality');
    return q === 'high' ? 'high' : null;
  } catch (e) { return null; }
}

/**
 * 质量档位（H5 分级状态机）：
 *   3（初始）→ 2（降 PR 至 1.5）→ 1（关阴影，PR=1）→ 0（关装饰灯 + 强制低模）。
 * null 表示「用 _initial 初始值」；lowMesh 供 L4 LOD 落地后消费（当前仅标记）。
 */
const QUALITY_LEVELS = [
  { pixelRatio: 0.75, shadows: false, deco: false, lowMesh: true  },  // 0 最低
  { pixelRatio: 0.75, shadows: false, deco: true,  lowMesh: false },  // 1
  { pixelRatio: 0.85, shadows: false, deco: true,  lowMesh: false },  // 2 关阴影+降 PR（对档 3 有实质收益）
  { pixelRatio: null, shadows: null,  deco: true,  lowMesh: false }   // 3 初始
];
// 🔴 降档看中位帧时（偶发尖峰不误伤），升档看 p75 帧时（连最慢 25% 都流畅才升）
const FPS_DROP_THRESHOLD = 40;   // 中位帧时 > 1/40（一半以上帧 <40fps）→ 降档
const FPS_RISE_THRESHOLD = 55;   // p75 帧时 < 1/55 → 升档
const QUALITY_COOLDOWN = 4;      // 降档后冷却秒数
const QUALITY_RISE_COOLDOWN = 15; // 升档后冷却秒数（加长，杜绝升/降抖动反复提示）

// ---------------------------------------------------------------------------
// L4a · 距离阴影节流（相机距离 → 棋子 castShadow；L4b 几何 LOD 联动读 farView）
// ---------------------------------------------------------------------------
// 节流 0.25s；≤ onDist 近景开阴影、> offDist 远景关阴影，onDist~offDist 之间为迟滞带（防推拉抖动）。
//
// 🔴 P0 修复（默认视野零 caster / 棋子悬浮）：原稿把 ON/OFF 当**绝对世界距离**（ON=7.0 / OFF=12.0）。
// 默认预设 radius=13.6（窄屏 fitted 更大，最高 FIXED_VIEW_FIT.maxR=30）恒 > 12 ⇒
// _evaluateDistanceLod() 一律置 _pieceShadowsOn=false ⇒ 默认视野全盘无投影。
// 仅把绝对 OFF 抬到 18 只能救桌面：390×844 竖屏 fitted≈28.79 仍 > 18 ⇒ 移动端同病复发。
// 故阈值改为**相对「当前视角预设在当前 aspect/朝向下的 fitted 半径」**，绝对常量仅作兜底下限：
//   rawOn   = max(SHADOW_DIST_ON,       ref × SHADOW_ON_REF_FACTOR)
//   rawOff  = max(SHADOW_DIST_OFF, ref × SHADOW_OFF_REF_FACTOR, rawOn + 0.5)
//   offDist = min(FIXED_VIEW_FIT.maxR - 0.5, rawOff)   // 先留迟滞带再封顶，远视角仍可关
//   onDist  = min(rawOn, offDist - 0.1)
// ⇒ 默认视野（含窄屏 fitted）必然 ≤ offDist ⇒ caster>0；仅主动拉远超出默认取景才关闭。
// ON 绝对下限仍取 7.0：原稿 6.0 在 OrbitControls.minDistance=6.5 下永不可达（历史勘误留痕）。
// 常量均导出，便于真机/美术调参；按需更新（ADR 66）三态策略完全不变。
export const SHADOW_DIST_ON = 7.0;          // 绝对下限：onDist 的下界（近景开阴影）
export const SHADOW_DIST_OFF = 12.0;        // 绝对下限：offDist 的下界（远景关阴影；非固定阈值）
// ON 系数必须 >1：若 <1，从远视角回到**默认半径本身**会落进迟滞带而保持关闭 ——
// 即「R 复位 / flipView 后默认视野又不投影」，正是本次 P0 缺陷的复现路径。+2% 兼作浮点容差。
export const SHADOW_ON_REF_FACTOR = 1.02;   // ≤默认取景 102% 距离 → 重开阴影（迟滞下沿）
export const SHADOW_OFF_REF_FACTOR = 1.25;  // >默认取景 125% 距离 → 关阴影（迟滞上沿）
export const SHADOW_DIST_INTERVAL = 0.25;   // update 节流周期（秒）

// ---------------------------------------------------------------------------
// L6 · 阴影按需更新（双后端）—— ADR 见 docs/fight/66-阴影按需更新双后端ADR.md
// ---------------------------------------------------------------------------
// 三态策略（ADR §0.3）：
//   ① 无 caster（全局阴影关 / 棋子全 castShadow=false / 无投射物）→ **完全跳过** shadow pass。
//      P0 修复后默认视野 ref=13.6（窄屏更大）≤ offDist ⇒ caster=1（整盘哨兵）⇒ 不再走此态。
//      本态只在**主动拉远**超过 offDist、或弱机 H5 初始关阴影时出现：boardMesh 全 false、
//      effects 不投影 ⇒ 阴影贴图本就没有任何 caster，跳过它零视觉差异，仍是省带宽的主收益。
//   ② 有 caster + 真实运动（走子/吃子/演出/投射物/质量档/resize/重建）→ 立即 invalidate。
//   ③ 有 caster + 仅待机微动 → 按 SHADOW_IDLE_HZ 节流。
//      ⚠ 前提勘误：本作棋子**每帧**都有待机微动（animator.ts:648/679，IDLE_BASE_GAIN=0.25），
//      阴影几何每帧都在变 ⇒ 不能「只在离散事件更新」（会僵在旧位置）。但待机角速度极慢
//      （≤0.078 rad/s），15Hz 间隔内位移 ≈0.18 texel @2048²，肉眼不可辨。
//
// 🔴 双后端控制面不同（r185 实测）：
//   WebGL ：renderer.shadowMap.autoUpdate / .needsUpdate（three.module.js:9135/9137/9146/9418）
//   WebGPU：**per-light** light.shadow.autoUpdate / .needsUpdate（three.webgpu.js:45484/45504）
//           —— WebGPU 的 renderer.shadowMap 只是 `{enabled,transmitted,type}` 纯配置对象
//           （three.webgpu.js:59884），写它的 autoUpdate 是**静默无效**的。
// ---------------------------------------------------------------------------

/**
 * 待机微动期间的阴影更新频率（Hz）。调 60 等价于「有 caster 时逐帧」。
 *
 * 🔴 15Hz 被**实测否决**：正弦振荡的峰值角速度是 A·2π/T（不是 A/T）。以最陡兵种
 * N（amp=0.175 rad，loop=4.0s）＋ 最保守力臂 0.6 计：
 *   ω = 0.175·2π/4.0 = 0.275 rad/s → 一个 66.7ms 间隔内角位移 0.0183 rad
 *   → 位移 0.0110 世界单位 → **1.25 texel @2048²**（> 1 texel，可能被看出）。
 * 取 30Hz：间隔 33.3ms → 同条件 **0.63 texel**（亚纹素，PCF radius=1.6 进一步柔化）。
 * 代价：待机期阴影 pass 由 60 次/秒降到 30 次/秒（省 50%），仍满足「无 caster 时省 100%」的主收益。
 */
export const SHADOW_IDLE_HZ = 30;
const SHADOW_IDLE_INTERVAL = 1 / SHADOW_IDLE_HZ;

/** 是否为「按需更新」新路径（?shadowAuto=1 回滚为旧的逐帧更新）。 */
function shadowOnDemandEnabled(): boolean {
  try {
    const v = new URLSearchParams(window.location.search).get('shadowAuto');
    return v !== '1';   // 默认开启；显式 ?shadowAuto=1 回滚
  } catch (e) { return true; }
}


// ---------------------------------------------------------------------------
// L5 · 异步渲染器工厂（动态 import 双后端）
// ---------------------------------------------------------------------------

/** WebGPU 探测：返回 API 是否存在 + 是否能拿到 adapter，用于精准区分两种失败场景。 */
async function webgpuProbe(): Promise<{ api: boolean; adapter: boolean }> {
  try {
    if (typeof navigator === 'undefined' || !(navigator as any).gpu ||
        typeof (navigator as any).gpu.requestAdapter !== 'function') {
      return { api: false, adapter: false };
    }
    const adapter = await (navigator as any).gpu.requestAdapter();
    return { api: true, adapter: !!adapter };
  } catch (e) { return { api: true, adapter: false }; }
}

/** WebGPU 是否可拿到 adapter（createRenderer 实际走这条路径判定后端可用性）。 */
async function webgpuAvailable(): Promise<boolean> {
  return (await webgpuProbe()).adapter;
}

/**
 * WebGL 探测：分别探测 WebGL1 / WebGL2，并立即用 WEBGL_lose_context 释放。
 * Chromium 对同时存活的 WebGL context 有约 16 个的配额上限，探测 canvas 必须释放。
 * 同一 canvas 不能交替 getContext('webgl') / getContext('webgl2')，故用两个独立 canvas。
 */
function probeWebGL(): { any: boolean; webgl2: boolean } {
  const c2 = document.createElement('canvas');
  let webgl2 = false;
  try { webgl2 = !!c2.getContext('webgl2'); } catch (e) { /* noop */ }
  if (webgl2) {
    try { (c2.getContext('webgl2') as WebGLRenderingContext | null)?.getExtension?.('WEBGL_lose_context')?.loseContext(); } catch (e) { /* noop */ }
  }

  const c1 = document.createElement('canvas');
  let webgl1 = false;
  try { webgl1 = !!(c1.getContext('webgl') || c1.getContext('experimental-webgl')); } catch (e) { /* noop */ }
  if (webgl1) {
    try { (c1.getContext('webgl') as WebGLRenderingContext | null)?.getExtension?.('WEBGL_lose_context')?.loseContext(); } catch (e) { /* noop */ }
  }

  return { any: webgl1 || webgl2, webgl2 };
}

/**
 * 图形后端能力探测（供 boot 前置门禁使用）。
 *
 * 【2026-08-29 线上事故修复 + 精准降级】返回字段细粒度区分「功能根本不支持」与
 * 「已开启但 GPU 进程崩溃被强制禁用」两类场景，供 main.ts 生成对应指引：
 * - gpuApi：navigator.gpu 是否存在（存在说明浏览器较新，本不该是「功能缺失」）
 * - gpuAdapter：requestAdapter 是否成功（api 存在但 adapter 拿不到 → 多半被 blocklist / 崩溃禁用）
 * - webgl / webgl2：WebGL 实际可创建性
 * 门禁判定与 createRenderer() 实际「WebGPU 优先、WebGL 回退」路径对齐：任一可用即通过。
 */
export async function probeGraphics(): Promise<{
  webgpu: boolean; webgl: boolean; webgl2: boolean; gpuApi: boolean; gpuAdapter: boolean;
}> {
  const gpu = await webgpuProbe();
  const gl = probeWebGL();
  return {
    webgpu: gpu.adapter,
    webgl: gl.any,
    webgl2: gl.webgl2,
    gpuApi: gpu.api,
    gpuAdapter: gpu.adapter
  };
}

/**
 * 首屏流量档位：移动端/触屏/省流默认走 WebGL，避免额外下载 667KB（≈189KB gzip）的
 * three.webgpu 懒加载 chunk 与初始化开销；桌面端仍 WebGPU 优先。
 * 可用 ?webgpu=1 / ?webgpu=0 强制覆盖（便于对拍与排查）。
 */
function webgpuAllowedByDevice(): boolean {
  try {
    const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('webgpu') : null;
    if (q === '1') return true;
    if (q === '0') return false;
    const nav = navigator as any;
    if (nav.connection && nav.connection.saveData) return false;
    if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) return false;
    if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < 768) return false;
    return true;
  } catch (e) { return true; }
}

/**
 * 创建渲染器：WebGPU 可用且设备档位允许 → await import('three/webgpu') 用 WebGPURenderer
 * （r185 双后端，标准材质/阴影/色调映射与本项目使用面完全兼容）；否则 WebGLRenderer（主 bundle 内联）。
 * WebGL 浏览器不下载 webgpu chunk（动态 import 按需加载）；移动端即使支持 WebGPU 也默认跳过该 chunk。
 * 例外：设备完全没有 WebGL（极少数仅 WebGPU 环境）时仍放行 WebGPU，避免两端都不可用。
 */
async function createRenderer(): Promise<{ renderer: any, backend: string }> {
  const allowWebgpu = webgpuAllowedByDevice() || !probeWebGL().any;
  if (allowWebgpu && await webgpuAvailable()) {
    try {
      const mod = await import('three/webgpu');
      if (mod && mod.WebGPURenderer) {
        const renderer = new mod.WebGPURenderer({ antialias: true, alpha: false, stencil: false });
        if (typeof renderer.init === 'function') await renderer.init();
        return { renderer, backend: 'webgpu' };
      }
    } catch (e) {
      console.warn('[RENDER:scene] WebGPU 初始化失败，回退 WebGL', { message: (e as Error)?.message }, e);
    }
  }
  try {
    return {
      renderer: new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
        stencil: false
      }),
      backend: 'webgl'
    };
  } catch (e) {
    // 两个后端都失败：给 boot 的门限一个可诊断的错误，而不是让 THREE 抛模糊信息。
    console.error('[RENDER:scene] WebGL 渲染器创建失败', { message: (e as Error)?.message }, e);
    throw new Error(`WebGPU 与 WebGL 均无法初始化（${(e as Error)?.message || '未知原因'}）`);
  }
}

export class SceneSystem {
  container: HTMLElement;
  opts: Record<string, any>;
  disposed: boolean;
  backend: string;
  isMobile: boolean;
  isWeak: boolean;
  qualityOverride: string | null;
  _initial: { pixelRatio: number, shadows: boolean, shadowSize: number };
  basePixelRatio: number;
  renderer: any;
  scene: any;
  envGroup: any;
  boardGroup: any;
  piecesGroup: any;
  effectsGroup: any;
  camera: any;
  controls: any;
  viewAutoFit: boolean;
  _viewTween: any;
  _shake: { t: number, dur: number, intensity: number };
  _shakeOffset: any;
  _fpsWindow: number[];
  _qualityLevel: number;
  _lastQualityLevel: number;
  _qualityCooldown: number;
  _qualityLocked: boolean;
  lowMesh: boolean;
  currentView: string;
  viewSide: string;
  isTopView: boolean;
  _shadowDistTimer: number;
  _pieceShadowsOn: boolean | null;
  _farView: boolean | null;
  _shadowDistEnabled: boolean;
  _interactionBusy: boolean;
  // —— L6 阴影按需更新状态（ADR 66）——
  _shadowOnDemand: boolean;
  _shadowRecoveryDone = false;
  _shadowDirty: boolean;
  _shadowUpdates: number;
  _shadowSkips: number;
  _shadowInvalidations: Record<string, number>;
  _shadowIdleTimer: number;
  _shadowSceneBaseline: number;
  _lastDt: number;
  _onResize: () => void;
  keyLight: any;
  hemiLight: any;
  ambientLight: any;
  fillLight: any;
  headLight: any;
  rimLight: any;
  underLight: any;
  bottomLightR: any;
  bottomLightB: any;
  _headDir: any;
  _cameraPush: any;
  _combatLight: any;

  /**
   * @param {HTMLElement} container
   * @param {{onQualityDrop?:Function, renderer?:Object, backend?:string, isMobile?:boolean, isWeak?:boolean}} [opts]
   */
  constructor(container: HTMLElement, opts: Record<string, any> = {}) {
    this.container = container;
    this.opts = opts;
    this.disposed = false;
    this.backend = opts.backend || 'webgl';

    // —— H5 能力探测（支持外部注入，便于测试/真机覆盖）——
    this.isMobile = opts.isMobile != null ? opts.isMobile : detectMobile();
    this.isWeak = opts.isWeak != null ? opts.isWeak : detectWeak();
    this.qualityOverride = qualityOverride();
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    // 初始像素比：弱机 1；移动端上限 1.5；桌面 min(dpr, 2)
    const initialPR = this.isWeak ? 1 : (this.isMobile ? Math.min(dpr, 1.5) : Math.min(dpr, 2));
    // 初始阴影：弱机（cores<6）关；移动端 1024²；桌面 2048²
    const initialShadows = !this.isWeak;
    const shadowSize = this.isMobile ? 1024 : 2048;
    this._initial = { pixelRatio: initialPR, shadows: initialShadows, shadowSize };
    this.basePixelRatio = initialPR;   // 保留旧字段名（外部可能读取）

    // —— 渲染器（L5：createSceneSystem 异步工厂注入；直接 new 时回退 WebGL）——
    const renderer = opts.renderer || new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
      stencil: false
    });
    renderer.setPixelRatio(initialPR);
    renderer.setSize(container.clientWidth || window.innerWidth, container.clientHeight || window.innerHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // ACESFilmic 会明显压暗中间调并去饱和，棋子字面与甲胄细节正好落在这一段，
    // 换用 Khronos PBR Neutral：中间调保真、高光平滑滚降，
    // 既提得起亮度又不会把鎏金/字面推成一片死白。
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.14;
    renderer.shadowMap.enabled = initialShadows;
    renderer.shadowMap.type = THREE.PCFShadowMap;  // PCFSoftShadowMap deprecated in r185
    renderer.setClearColor(BG_COLOR, 1);
    renderer.domElement.classList.add('game-canvas');
    container.appendChild(renderer.domElement);
    this.renderer = renderer;

    // —— 场景 ——
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BG_COLOR);
    // 密度 0.021 会让远端（黑方底线）棋子明显发灰变暗，直接伤可读性；
    // 减半到 0.009 只保留纵深暗示，不再吃掉细节。
    scene.fog = new THREE.FogExp2(FOG_COLOR, 0.009);
    this.scene = scene;

    // —— 分组（明确的层级，方便拾取与清理）——
    this.envGroup = new THREE.Group(); this.envGroup.name = 'env';
    this.boardGroup = new THREE.Group(); this.boardGroup.name = 'board';
    this.piecesGroup = new THREE.Group(); this.piecesGroup.name = 'pieces';
    this.effectsGroup = new THREE.Group(); this.effectsGroup.name = 'effects';
    scene.add(this.envGroup, this.boardGroup, this.piecesGroup, this.effectsGroup);

    // —— 相机 ——
    const aspect = (container.clientWidth || window.innerWidth) / (container.clientHeight || window.innerHeight);
    const camera = new THREE.PerspectiveCamera(46, aspect, 0.1, 200);
    this.camera = camera;

    // —— 轨道控制 ——
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.075;
    controls.rotateSpeed = 0.62;
    controls.zoomSpeed = 0.85;
    controls.minPolarAngle = MIN_POLAR;     // 防止翻到棋盘上方奇怪角度
    controls.maxPolarAngle = MAX_POLAR;     // 防止转到棋盘下面
    controls.minDistance = 6.5;
    controls.maxDistance = FIXED_VIEW_FIT.maxR;   // 30：仅窄屏 fitted 视图需要（桌面默认视野远小于此）
    controls.enablePan = false;             // 禁用平移，避免棋盘跑出视野
    controls.target.set(0, 0.2, 0);
    this.controls = controls;

    // —— 窄屏 fixed 视图自适应开关（main.js 在跟随模式激活时置 false，避免与 fitRadius 打架）——
    this.viewAutoFit = true;

    this._applyFinalPreset(VIEW_PRESETS.red);
    controls.update();

    // —— 灯光 ——
    this._setupLights();

    // —— 视角插值状态 ——
    this._viewTween = null;

    // —— 屏幕震动 ——
    this._shake = { t: 0, dur: 0, intensity: 0 };
    this._shakeOffset = new THREE.Vector3();

    // —— 帧率自适应（H5 分级状态机）——
    this._fpsWindow = [];
    this._qualityLevel = 3;
    this._lastQualityLevel = 3;
    this._qualityCooldown = 0;
    this._qualityLocked = this.qualityOverride === 'high';   // ?quality=high 手动锁定
    this.lowMesh = false;    // L0 置 true；L4 LOD 落地后由渲染层消费
    this.currentView = 'red';
    this.viewSide = RED;
    this.isTopView = false;

    // —— L4a 距离阴影节流状态 ——
    this._shadowDistTimer = 0;
    this._pieceShadowsOn = null;   // 当前棋子 castShadow 状态（null=未评估）
    this._farView = null;          // 节流评估出的「远景」状态（L4b 几何 LOD 消费；null=未评估）
    this._shadowDistEnabled = true;
    this._interactionBusy = false; // busy/selected 时置 true（main.js 每帧推送）

    // —— L6 阴影按需更新状态（ADR 66）——
    this._shadowOnDemand = shadowOnDemandEnabled();
    this._shadowDirty = true;           // 首帧必须出一张有效阴影图
    this._shadowUpdates = 0;
    this._shadowSkips = 0;
    this._shadowInvalidations = {};
    this._shadowIdleTimer = 0;
    this._shadowSceneBaseline = -1;   // -1 = 未初始化，首帧 _applyShadowPolicy 会置 dirty
    this._lastDt = 0;
    this._initShadowAutoUpdate();
    // P0：首帧即按默认视野落一次 LOD，不等 0.25s 节流窗口 ——
    // 否则 boot 后约 250ms 内 _pieceShadowsOn=null、caster=0，观众仍看到棋子悬浮。
    this._evaluateDistanceLod();

    // —— resize ——
    this._onResize = this.resize.bind(this);
    window.addEventListener('resize', this._onResize);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', this._onResize);
  }

  // -------------------------------------------------------------------------
  // L6 · 阴影按需更新（ADR 66）
  // -------------------------------------------------------------------------

  /** 当前真正 castShadow 的灯（WebGPU 的 per-light 控制面需要它）。 */
  _shadowCastingLights(): any[] {
    const out: any[] = [];
    for (const k of ['keyLight', 'fillLight', 'headLight', 'rimLight', 'underLight', 'bottomLightR', 'bottomLightB']) {
      const l = (this as any)[k];
      if (l && l.castShadow && l.shadow) out.push(l);
    }
    return out;
  }

  /**
   * 初始化：把 autoUpdate 关成 false，进入「默认冻结 + 显式唤醒」基线。
   * 🔴 WebGPU 的 renderer.shadowMap 是纯配置对象（无 autoUpdate 语义），必须逐灯设。
   */
  _initShadowAutoUpdate(): void {
    if (!this._shadowOnDemand) return;   // 回滚模式：保留 three 默认 autoUpdate=true
    try {
      if (this.backend === 'webgpu') {
        // 🔴 WebGPU r185 阴影目标在切档/切玩法/下一局后可能出现 depthTexture=null，
        //    每帧 updateShadow 抛异常 ⇒ 主循环跳过 render，DOM 正常而棋盘永久冻结。
        //    WebGPU 后端彻底禁用阴影（casters=0 ⇒ shadow pass 整体跳过），
        //    WebGL 仍保持完整阴影；保留 per-light 分支供策略与门禁校验。
        if (this.renderer && this.renderer.shadowMap) this.renderer.shadowMap.enabled = false;
        for (const k of ['keyLight', 'fillLight', 'headLight', 'rimLight', 'underLight', 'bottomLightR', 'bottomLightB']) {
          const l = (this as any)[k];
          if (l) {
            l.castShadow = false;
            if (l.shadow) { l.shadow.autoUpdate = false; l.shadow.needsUpdate = false; }
          }
        }
      } else {
        this.renderer.shadowMap.autoUpdate = false;
        this.renderer.shadowMap.needsUpdate = true;
      }
    } catch (e) {
      // 老版本/异常构造器：降级为旧行为，不影响主循环
      this._shadowOnDemand = false;
      console.warn('[RENDER:scene] 阴影按需更新初始化失败，回退逐帧更新', e);
    }
  }

  /**
   * WebGPU 阴影渲染目标失效（fl.updateShadow 读 null.depthTexture）时的兜底。
   * 主循环捕获到该异常后调用一次：关掉阴影投影与按需更新，让后续帧正常渲染，
   * 避免「DOM 正常但棋盘画面每帧被跳过」的假卡死。
   */
  recoverFromShadowError(): void {
    // 🔴 必须幂等：一次早退会导致「自愈后切档/下一局又打开阴影」时再也无法自愈，
    //    房主端从此每帧 depthTexture 异常、画面冻结（DOM 与功能菜单仍正常）。
    const first = !this._shadowRecoveryDone;
    this._shadowRecoveryDone = true;
    this._shadowOnDemand = false;
    if (this.renderer && this.renderer.shadowMap) this.renderer.shadowMap.enabled = false;
    for (const k of ['keyLight', 'fillLight', 'headLight', 'rimLight', 'underLight', 'bottomLightR', 'bottomLightB']) {
      const l = (this as any)[k];
      if (l) {
        l.castShadow = false;
        if (l.shadow) { l.shadow.needsUpdate = false; l.shadow.autoUpdate = false; }
      }
    }
    if (first) console.warn('[RENDER:scene] 阴影渲染目标失效，已关闭阴影投影以保住画面渲染');
  }

  /** 标记阴影需在下一帧重算。reason 仅用于可观测统计（ADR §4）。 */
  invalidateShadow(reason: string): void {
    if (!this._shadowOnDemand) return;
    this._shadowDirty = true;
    this._shadowInvalidations[reason] = (this._shadowInvalidations[reason] || 0) + 1;
  }

  /**
   * 当前 caster 计数（O(1)~O(16)，**不做深遍历** —— 深遍历正是本优化要省掉的开销）。
   *  - 棋子：pieceFactory 保证全部子 mesh castShadow=true（pieceFactory.ts:375/1913），
   *    故 `_pieceShadowsOn===true` 时整盘计为 1 个哨兵；`false` 时为 0。
   *  - 投射物：`animator.ts:839` / `CaptureAction.ts` 的 `scene.add(proj)` 直接挂在 **scene 根**上
   *    （不进 piecesGroup），所以只扫 scene.children 的一层即可（约 16 个固定子节点 + 至多 2 个投射物）。
   *
   * ⚠️ **口径边界（P2-3 收口 · 未决 3）**：当前「投射物/战斗物件挂 scene 根」是本实现的**前提假设**。
   * 若未来把这类物件改挂到某个子 Group（而不是 scene 根），本函数会漏计 ⇒ 但**不会漏更新**：
   *   `_applyShadowPolicy` 里还有 `SHADOW_IDLE_HZ = 30` 的节流兜底，最迟 33ms 后阴影会自行追上。
   * 接入这类物件时的**正确做法**：在该物件 `add` 的时刻显式调用一次 `sceneSys.invalidateShadow('<原因>')`，
   * 而不是依赖本函数自动发现。本轮**刻意不做**显式 `addShadowCaster()/removeShadowCaster()` 记账 ——
   * 那会新增一处必须成对维护的状态面（add/remove 失衡即泄漏），且需重跑全部阴影验收。
   * 详见 docs/fight/66-阴影按需更新双后端ADR.md §3 R1（漏触发风险与四层缓解）。
   */
  _countShadowCasters(): number {
    if (!this.renderer.shadowMap.enabled || !this.keyLight || !this.keyLight.castShadow) return 0;
    let n = this._pieceShadowsOn === true ? 1 : 0;
    const kids = this.scene.children;
    for (let i = 0; i < kids.length; i++) {
      const o = kids[i];
      if (o && o.isMesh && o.castShadow) n++;   // 战斗投射物
    }
    return n;
  }

  /** 把「需要更新」写进对应后端的控制面。唯一的后端分支点（ADR §1.2）。 */
  _markShadowNeedsUpdate(): void {
    if (this.backend === 'webgpu') {
      const lights = this._shadowCastingLights();
      for (let i = 0; i < lights.length; i++) {
        lights[i].shadow.autoUpdate = false;
        lights[i].shadow.needsUpdate = true;
      }
    } else {
      this.renderer.shadowMap.autoUpdate = false;
      this.renderer.shadowMap.needsUpdate = true;
    }
  }

  /**
   * 策略入口：每帧 render() 前调用一次（ADR §1.2）。
   * 三态：无 caster → 跳过；有 caster 且 dirty/运动 → 更新；有 caster 仅待机 → 节流。
   */
  _applyShadowPolicy(dt: number): void {
    if (!this._shadowOnDemand) return;   // 回滚：交给 three 默认 autoUpdate

    const casters = this._countShadowCasters();

    // 🛡 安全网（R1 兜底）：caster 集合变化自动置 dirty —— 即使某处漏了 invalidate，
    //    投射物出现/消失、棋子 castShadow 翻转、阴影开关都不会漏（O(1) 比较）。
    if (casters !== this._shadowSceneBaseline) {
      this._shadowSceneBaseline = casters;
      this._shadowDirty = true;
      this._shadowInvalidations['caster-set-change'] = (this._shadowInvalidations['caster-set-change'] || 0) + 1;
    }

    if (casters === 0) {
      // ① 无 caster：跳过整趟 shadow pass（仅远视角 > offDist / 全局关阴影时出现，零视觉差异）
      this._shadowDirty = false;
      this._shadowSkips++;
      return;
    }

    // ③ 待机节流：有 caster 时也至少按 SHADOW_IDLE_HZ 唤醒，兼作「漏触发」兜底
    //    （即使某个离散事件忘了 invalidate，最迟 66.7ms 后阴影也会自行追上）
    this._shadowIdleTimer += dt;
    const idleDue = this._shadowIdleTimer >= SHADOW_IDLE_INTERVAL;

    // ② 真实运动（动画/选中/复盘 seek）由 setInteractionBusy 触发 dirty，见该方法
    if (this._shadowDirty || idleDue) {
      this._markShadowNeedsUpdate();
      this._shadowUpdates++;
      this._shadowDirty = false;
      if (idleDue) this._shadowIdleTimer = 0;
    } else {
      this._shadowSkips++;
    }
  }

  // 可观测契约（ADR §4）
  get shadowUpdates(): number { return this._shadowUpdates; }
  get shadowSkips(): number { return this._shadowSkips; }
  get shadowCasters(): number { return this._countShadowCasters(); }
  get shadowInvalidations(): Record<string, number> { return this._shadowInvalidations; }
  get shadowOnDemand(): boolean { return this._shadowOnDemand; }
  get shadowIdleHz(): number { return SHADOW_IDLE_HZ; }

  // -------------------------------------------------------------------------
  // 灯光
  // -------------------------------------------------------------------------

  _setupLights(): void {
    const scene = this.scene;

    // 主平行光（投影）
    // 强度自 2.35 下调：环境光与新增的相机补光already 抬高了基础亮度，
    // 主光若不退让，鎏金与甲片高光会直接打爆。
    const key = new THREE.DirectionalLight(PALETTE.keyLight, 1.95);
    key.position.set(6.5, 13.5, 7.5);
    key.castShadow = this._initial.shadows;   // H5：弱机初始关阴影
    key.shadow.mapSize.set(this._initial.shadowSize, this._initial.shadowSize);   // 移动 1024² / 桌面 2048²
    const cam = key.shadow.camera;
    cam.left = -9; cam.right = 9; cam.top = 9; cam.bottom = -9;   // 完整包住 8×9 的棋盘
    cam.near = 1; cam.far = 42;
    key.shadow.bias = -0.0006;
    key.shadow.normalBias = 0.022;
    key.shadow.radius = 1.6;
    key.target.position.set(0, 0, 0);
    scene.add(key, key.target);
    this.keyLight = key;

    // 半球光：天空冷、地面中性（art-bible-v3-pieceless §7.2：
    // 原暖调地面反射会对红方棋子"红光洗色"，改中性 0x8a7a6a 保剪影）。
    const hemi = new THREE.HemisphereLight(0x8da0b8, 0x8a7a6a, 0.98);
    hemi.position.set(0, 12, 0);
    scene.add(hemi);
    this.hemiLight = hemi;

    // 环境光兜底。原值 0.16 太低，棋子背光面直接掉进死黑、
    // 甲胄与人物轮廓全部糊成一坨；抬到 0.52 保住暗部细节，
    // 同时让雾化地面不再与背景糊成一片死黑。
    const amb = new THREE.AmbientLight(0xffffff, 0.52);
    scene.add(amb);
    this.ambientLight = amb;

    // 冷色补光（黑方一侧）
    const fill = new THREE.DirectionalLight(PALETTE.fillLight, 0.95);
    fill.position.set(-8, 6.5, -8);
    scene.add(fill);
    this.fillLight = fill;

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
    this.headLight = head;
    this._headDir = new THREE.Vector3();

    // 暖色轮廓光，营造秦式青铜氛围（去基座后降高降强，更好包裹矮棋子）
    const rim = new THREE.PointLight(PALETTE.rimLight, 18, 30, 2);
    rim.position.set(0, 2.2, -8.5);
    scene.add(rim);
    this.rimLight = rim;

    // 红方侧微弱地灯（降高，从更平的角度打亮棋子脚部）
    const under = new THREE.PointLight(PALETTE.chiHong, 12, 22, 2);
    under.position.set(0, 1.8, 8.5);
    scene.add(under);
    this.underLight = under;

    // 底部微补光 ×2（art-bible §7.3 可选）：低矮棋子脚部轮廓补光，红暖 / 黑冷
    // H5：移动端不挂这两盏装饰点光（省片元开销），桌面保留
    if (!this.isMobile) {
      const bottomR = new THREE.PointLight(0xffe4d0, 4, 10, 2);
      bottomR.position.set(0, 0.5, 7.0);
      scene.add(bottomR);
      this.bottomLightR = bottomR;
      const bottomB = new THREE.PointLight(0xd0d8e4, 4, 10, 2);
      bottomB.position.set(0, 0.5, -7.0);
      scene.add(bottomB);
      this.bottomLightB = bottomB;
    } else {
      this.bottomLightR = null;
      this.bottomLightB = null;
    }

    this._updateHeadLight();
  }

  /** 把跟随补光挪到相机同侧（每帧调用） */
  _updateHeadLight(): void {
    const head = this.headLight;
    if (!head) return;
    const t = this.controls.target;
    this._headDir.subVectors(this.camera.position, t);
    if (this._headDir.lengthSq() < 1e-6) return;
    this._headDir.normalize();
    head.position.copy(t).addScaledVector(this._headDir, 15);
    head.position.y += 2.8;   // 去基座后降 0.7，更平角度照亮棋子正面
    head.target.position.copy(t);
    head.target.updateMatrixWorld();
  }

  // -------------------------------------------------------------------------
  // 视角
  // -------------------------------------------------------------------------

  /** 当前球坐标 */
  _currentSpherical(): { radius: number, phi: number, theta: number } {
    const off = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
    const s = new THREE.Spherical().setFromVector3(off);
    return { radius: s.radius, phi: s.phi, theta: s.theta };
  }

  /** 立即应用一个球坐标预设（raw：tween 中间帧用，不放大距离） */
  _applyPreset(p: { radius: number, phi: number, theta: number }): void {
    const s = new THREE.Spherical(p.radius, p.phi, p.theta);
    const v = new THREE.Vector3().setFromSpherical(s).add(this.controls.target);
    this.camera.position.copy(v);
    this.camera.lookAt(this.controls.target);
  }

  /**
   * 应用一个「最终」球坐标预设（含窄屏全棋盘入框适配）。
   * @param {{radius:number, phi:number, theta:number}} p
   */
  _applyFinalPreset(p: { radius: number, phi: number, theta: number }): void {
    const dir = new THREE.Vector3().setFromSpherical(new THREE.Spherical(1, p.phi, p.theta)).normalize();
    const radius = this._fittedRadius(p.radius, dir);
    this._applyPreset({ ...p, radius });
  }

  /**
   * 计算窄屏 fitted 半径（方向优先显式传入；缺省用当前相机→target 方向）。
   * 桌面宽屏（aspect ≥ 阈值）返回 baseRadius 本身 → 零回归。
   */
  _fittedRadius(baseRadius: number, dir?: any): number {
    if (!dir) {
      dir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
      if (dir.lengthSq() < 1e-9) dir.set(0, 1, 0);
      dir.normalize();
    }
    return computeFixedViewFitRadius({
      fov: this.camera.fov,
      aspect: this.camera.aspect,
      dir,
      target: this.controls.target,
      baseRadius
    });
  }

  /**
   * 当前球坐标中，与某个视角预设最接近时返回其基础半径（未 fitted），否则回退 fallback。
   * 用于 resize 后判断「该恢复到哪个预设距离」（用户自由旋转/缩放的视角则保持其缩放）。
   */
  _baseRadiusForView(phi: number, theta: number, fallback: number): number {
    let best = null, bestD = Infinity;
    for (const p of Object.values(VIEW_PRESETS)) {
      const dPhi = Math.abs(phi - p.phi);
      const dTheta = Math.min(Math.abs(theta - p.theta), Math.PI * 2 - Math.abs(theta - p.theta));
      const d = dPhi + dTheta;
      if (d < bestD) { bestD = d; best = p; }
    }
    return (best && bestD < 0.2) ? best.radius : fallback;
  }

  /**
   * 平滑切换到某个球坐标
   * @param {{radius:number, phi:number, theta:number}} to
   * @param {number} [duration] 秒
   */
  tweenToView(to: { radius: number, phi: number, theta: number }, duration: number = TIMING.viewTween): void {
    const from = this._currentSpherical();
    // 目标半径做窄屏 fitted（方向取目标预设方向）；baseRadius 记住未 fitted 值，
    // 供 resize 中途切换视口时正确回退到桌面预设距离
    const dir = new THREE.Vector3().setFromSpherical(new THREE.Spherical(1, to.phi, to.theta)).normalize();
    const radius = this._fittedRadius(to.radius, dir);
    this._viewTween = { from, to: { ...to, radius }, baseRadius: to.radius, t: 0, dur: Math.max(0.001, duration) };
    this.controls.enabled = false;
  }

  /** 复位到当前执棋方的默认视角 */
  resetView(animate = true): void {
    this.isTopView = false;
    const p = this.viewSide === BLACK ? VIEW_PRESETS.black : VIEW_PRESETS.red;
    if (animate) this.tweenToView(p); else { this._applyFinalPreset(p); this.controls.update(); }
    this.currentView = this.viewSide === BLACK ? 'black' : 'red';
  }

  /**
   * 翻转到某一方视角（不传参则在红黑之间切换）
   * @param {'r'|'b'} [side]
   */
  flipView(side?: string): string {
    this.viewSide = side || (this.viewSide === RED ? BLACK : RED);
    const key = this.isTopView
      ? (this.viewSide === BLACK ? 'topBlack' : 'top')
      : (this.viewSide === BLACK ? 'black' : 'red');
    this.tweenToView(VIEW_PRESETS[key]);
    this.currentView = key;
    return this.viewSide;
  }

  /** 俯视 / 斜视切换 */
  toggleTopView(): boolean {
    this.isTopView = !this.isTopView;
    const key = this.isTopView
      ? (this.viewSide === BLACK ? 'topBlack' : 'top')
      : (this.viewSide === BLACK ? 'black' : 'red');
    this.tweenToView(VIEW_PRESETS[key], 0.6);
    this.currentView = key;
    return this.isTopView;
  }

  /** 视角插值是否进行中（用于锁输入） */
  get isViewAnimating(): boolean { return !!this._viewTween; }

  // -------------------------------------------------------------------------
  // 屏幕震动
  // -------------------------------------------------------------------------

  /**
   * 相机震动
   * @param {number} intensity 世界单位，吃子 0.06 / 将军 0.12 / 将死 0.22
   * @param {number} duration 秒
   */
  screenShake(intensity = 0.08, duration = 0.28): void {
    // 取较强的一次，避免叠加过头
    if (intensity >= this._shake.intensity || this._shake.t >= this._shake.dur) {
      this._shake.intensity = intensity;
      this._shake.dur = duration;
      this._shake.t = 0;
    }
  }

  _updateShake(dt: number): void {
    const s = this._shake;
    if (s.t >= s.dur) { this._shakeOffset.set(0, 0, 0); return; }
    s.t += dt;
    const k = Math.max(0, 1 - s.t / s.dur);
    const amp = s.intensity * k * k;
    this._shakeOffset.set(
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
  cameraPush(strength = 0.6, duration = 0.3): void {
    const dir = new THREE.Vector3();
    dir.subVectors(this.controls.target, this.camera.position).normalize();
    if (dir.lengthSq() < 1e-6) return;

    this._cameraPush = {
      t: 0,
      dur: duration,
      strength,
      startPos: this.camera.position.clone(),
      pushPos: this.camera.position.clone().add(dir.multiplyScalar(strength))
    };
  }

  _updateCameraPush(dt: number): void {
    const p = this._cameraPush;
    if (!p || p.t >= p.dur) { this._cameraPush = null; return; }
    p.t += dt;
    const k = Math.min(1, p.t / p.dur);
    // easeOutQuad：推过去 → 回稳
    const ease = k < 0.5
      ? 2 * k * k
      : 1 - Math.pow(-2 * k + 2, 2) / 2;
    this.camera.position.lerpVectors(p.pushPos, p.startPos, ease);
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
  pulseCombatLight(level: string = 'L3'): void {
    const boost = { L2: 1.15, L3: 1.35, L4: 1.55, L5: 1.8 }[level] || 1.35;
    this._combatLight = {
      t: 0, dur: 0.3, boost,
      fillBase: this.fillLight ? this.fillLight.intensity : 0,
      rimBase:  this.rimLight  ? this.rimLight.intensity  : 0,
      underBase:this.underLight? this.underLight.intensity : 0
    };
  }

  _updateCombatLight(dt: number): void {
    const cl = this._combatLight;
    if (!cl) return;
    cl.t += dt;                       // hitstop 时 dt=0 → 不前进；写的是绝对值，不会漂移
    const k = Math.min(1, cl.t / cl.dur);
    const decay = Math.max(0, 1 - k * k);
    const mul = 1 + (cl.boost - 1) * decay;
    if (this.fillLight)  this.fillLight.intensity  = Math.min(cl.fillBase  * mul, COMBAT_LIGHT_CAP.fill);
    if (this.rimLight)   this.rimLight.intensity   = Math.min(cl.rimBase   * mul, COMBAT_LIGHT_CAP.rim);
    if (this.underLight) this.underLight.intensity = Math.min(cl.underBase * mul, COMBAT_LIGHT_CAP.under);
    if (k >= 1) {
      // 显式复位基线（不依赖衰减趋零）
      if (this.fillLight)  this.fillLight.intensity  = cl.fillBase;
      if (this.rimLight)   this.rimLight.intensity   = cl.rimBase;
      if (this.underLight) this.underLight.intensity = cl.underBase;
      this._combatLight = null;
    }
  }

  /**
   * 强制清理灯光脉冲（重开局 / abort 时调用，防「脉冲中途重开 → 灯光停在非基线」）。
   */
  clearCombatLight(): void {
    const cl = this._combatLight;
    if (!cl) return;
    if (this.fillLight)  this.fillLight.intensity  = cl.fillBase;
    if (this.rimLight)   this.rimLight.intensity   = cl.rimBase;
    if (this.underLight) this.underLight.intensity = cl.underBase;
    this._combatLight = null;
  }

  // -------------------------------------------------------------------------
  // 主循环
  // -------------------------------------------------------------------------

  /** 每帧更新（不含 render） */
  update(worldDt: number, rawDt: number = worldDt): void {
   this._lastDt = worldDt;   // L6：render() 里节流阴影要用到本次帧间隔
   try {
    // 视角插值
    if (this._viewTween) {
      const tw = this._viewTween;
      tw.t += worldDt;
      const k = Math.min(1, tw.t / tw.dur);
      const e = easeInOutCubic(k);
      const radius = tw.from.radius + (tw.to.radius - tw.from.radius) * e;
      const phi = tw.from.phi + (tw.to.phi - tw.from.phi) * e;
      const theta = lerpAngle(tw.from.theta, tw.to.theta, e);
      this._applyPreset({ radius, phi, theta });
      if (k >= 1) {
        this._viewTween = null;
        this.controls.enabled = true;
        this.controls.update();
      }
    } else {
      this.controls.update();
    }

    this._updateHeadLight();   // 补光跟随相机，保证当前视角的受光面始终可读
    this._updateShake(rawDt);       // 屏震是过程量：定格=静态歪镜头=卡顿；走墙钟
    this._updateCameraPush(worldDt);
    this._updateCombatLight(worldDt);  // 灯光是瞬时量余晖：定格=打击凝固=顿帧本意
    this._updateDistanceLod(worldDt);  // L4a：节流 0.25s 评估相机距离 → 棋子 castShadow / farView
    this._trackFps(rawDt);          // FPS 是墙钟统计；与 main.tickFps(dt) 同口径
   } catch (e) {
    console.error('[RENDER:scene] update 每帧场景更新异常（已跳过本帧）', e);
   }
  }

  /** 渲染一帧（含震动偏移） */
  render(): void {
    // L6：阴影按需更新策略。必须在 renderer.render **之前** —— needsUpdate 会被 render 复位。
    // ⚠️ `_lastDt` 由 `update(dt)` 每帧写入，本函数只读；二者调用顺序由主循环保证（main.ts：update → render）。
    //    边界（P2-3 收口 · 未决 5）：若将来有调用方**跳过 update() 直接 render()**，则 `_lastDt` 保持 0
    //    ⇒ 节流计时不推进（idleDue 恒 false），但 `_shadowDirty` 初始为 true，**首帧仍会出图**，不会黑/花；
    //    只是此后若无人 invalidate，阴影将停在首帧不再随待机微动刷新。
    //    新增此类调用方时**必须**补 dt 来源（要么先调 update，要么显式传 dt）。
    this._applyShadowPolicy(this._lastDt);
    const off = this._shakeOffset;
    const shaking = off.lengthSq() > 1e-9;
    if (shaking) {
      this.camera.position.add(off);
      this.camera.updateMatrixWorld();
    }
    this.renderer.render(this.scene, this.camera);
    if (shaking) this.camera.position.sub(off);
  }

  // -------------------------------------------------------------------------
  // 帧率自适应
  // -------------------------------------------------------------------------

  _trackFps(dt: number): void {
    if (this._qualityLocked || dt <= 0) return;
    // 档位切换冷却期：不采样不判定（防来回抖动）
    if (this._qualityCooldown > 0) { this._qualityCooldown -= dt; return; }
    const w = this._fpsWindow;
    // 存帧时（秒）而非瞬时 fps：均值会被偶发长帧拖穿阈值；tab 切回的超长停顿单独截断
    w.push(Math.min(dt, 0.5));
    if (w.length < 90) return;
    const sorted = w.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length * 0.5)]!;
    const p75 = sorted[Math.floor(sorted.length * 0.75)]!;
    w.length = 0;
    // 降档看中位（一半以上帧确实低于 40fps），升档看 p75（连最慢 25% 都 >55fps 才升）
    if (median > 1 / FPS_DROP_THRESHOLD && this._qualityLevel > 0) {
      this._setQualityLevel(this._qualityLevel - 1, 1 / median);
    } else if (p75 < 1 / FPS_RISE_THRESHOLD && this._qualityLevel < 3) {
      this._setQualityLevel(this._qualityLevel + 1, 1 / p75);
    }
  }

  /**
   * 切换质量档位（H5 分级状态机：3→2 关阴影+降 PR / 2→1 再降 PR / 1→0 关灯+强制低模）。
   * @param {number} level 0..3
   * @param {number} [avgFps]
   */
  _setQualityLevel(level: number, avgFps = 0): void {
    if (this._qualityLocked) return;
    const clamped = Math.max(0, Math.min(3, level));
    if (clamped === this._qualityLevel) return;
    const dropping = clamped < this._qualityLevel;
    this._qualityLevel = clamped;
    // 升档后加长冷却：杜绝「升档→尖峰→降档→提示」反复抖动
    this._qualityCooldown = dropping ? QUALITY_COOLDOWN : QUALITY_RISE_COOLDOWN;
    this._applyQualityLevel();
    if (dropping && typeof this.opts.onQualityDrop === 'function') {
      this.opts.onQualityDrop(Math.round(avgFps), clamped);
    }
  }

  /** 应用当前档位（像素比 / 阴影 / 装饰灯；lowMesh 供 L4 LOD 消费） */
  _applyQualityLevel(): void {
    const L = QUALITY_LEVELS[this._qualityLevel]!;
    let pr = L.pixelRatio == null ? this._initial.pixelRatio : L.pixelRatio;
    pr = Math.min(pr, this._initial.pixelRatio);   // 不高于初始档（弱机初始 1 不会更低）
    this.renderer.setPixelRatio(pr);
    let shadows = L.shadows == null ? this._initial.shadows : L.shadows;
    shadows = shadows && this._initial.shadows;    // 初始关阴影的弱机不会再开
    this.setShadowsEnabled(shadows);
    this._setDecorativeLights(L.deco !== false);
    this.lowMesh = !!L.lowMesh;
    this.resize();
    // L6 · T4：档位切换（PR/阴影/低模）必须重算一次（setShadowsEnabled/resize 已各自 invalidate，
    // 此处再显式记一次 'quality'，便于 L2 探针把「切档」与「resize」两类原因分开统计）
    this.invalidateShadow('quality');
  }

  /** 装饰点灯开关（rim/under/bottomR/bottomB；L0 关灯） */
  _setDecorativeLights(on: boolean): void {
    for (const k of ['rimLight', 'underLight', 'bottomLightR', 'bottomLightB']) {
      const l = (this as any)[k];
      if (l) l.visible = !!on;
    }
  }

  setShadowsEnabled(on: boolean): void {
    // 🔴 WebGPU 后端与已自愈会话永不重开投影：切档 / 重开 / 下一局 / 切玩法
    //    都会走这里，任何一次把 keyLight.castShadow 翻回 true 都会让 depthTexture
    //    异常复现并冻结房主端画面。
    const allow = !!on && this.backend !== 'webgpu' && !this._shadowRecoveryDone;
    this.renderer.shadowMap.enabled = allow;
    this.keyLight.castShadow = allow;
    this.scene.traverse((o: any) => { if (o.isMesh && o.material) o.material.needsUpdate = true; });
    // L4a：阴影恢复（H5 升档 / 初始开）时立即按当前距离同步棋子 castShadow，
    // 防止「阴影关闭期间 _pieceShadowsOn 已更新但未落到 mesh」造成的状态漂移。
    if (on) {
      this._evaluateDistanceLod();
      this._applyPieceShadows(this._pieceShadowsOn == null ? true : this._pieceShadowsOn);
    }
    // L6 · T1：enabled / castShadow 变化必须重算阴影（关时不更新也无意义，_countShadowCasters 会返回 0）
    this.invalidateShadow('shadows-toggle');
  }

  // -------------------------------------------------------------------------
  // L4a · 距离阴影节流
  // -------------------------------------------------------------------------

  /** 每帧累计节流计时；到点评估一次相机距离（busy/selected 时冻结） */
  _updateDistanceLod(dt: number): void {
    if (!this._shadowDistEnabled || this._interactionBusy) return;
    this._shadowDistTimer += dt;
    if (this._shadowDistTimer < SHADOW_DIST_INTERVAL) return;
    this._shadowDistTimer = 0;
    this._evaluateDistanceLod();
  }

  /**
   * 当前视角的有效阴影距离阈值（P0 修复：默认视野必开，主动拉远才关）。
   *
   * ref = 当前视角预设（red/black/top/topBlack）在**当前 aspect / 相机朝向**下的 fitted 半径：
   * 桌面宽屏 = 预设 baseRadius；窄屏 = 全盘入框所需半径（≤ FIXED_VIEW_FIT.maxR）。
   * 用 ref 做锚点而非写死绝对米数，才能让「默认视野」在桌面与 390×844 竖屏都产生 caster。
   * offDist 额外封顶 maxR-0.5：即使窄屏 fitted 逼近 30，也保留一段可关闭区间。
   */
  _shadowDistanceThresholds(): { on: number; off: number } {
    const preset = (VIEW_PRESETS as Record<string, { radius: number }>)[this.currentView] || VIEW_PRESETS.red;
    const ref = this._fittedRadius(preset.radius);
    const cap = FIXED_VIEW_FIT.maxR - 0.5;
    const rawOn = Math.max(SHADOW_DIST_ON, ref * SHADOW_ON_REF_FACTOR);
    const rawOff = Math.max(SHADOW_DIST_OFF, ref * SHADOW_OFF_REF_FACTOR, rawOn + 0.5);
    // 先算迟滞带、后封顶：封顶不会被「至少 0.5 单位」反超，窄屏拉到 maxDistance 仍能关阴影
    const off = Math.min(cap, rawOff);
    const on = Math.min(rawOn, off - 0.1);
    return { on, off };
  }

  /**
   * 按相机→target 距离评估（阈值由 _shadowDistanceThresholds 按当前视角 fitted 半径推导）：
   *   ≤ onDist  → 近景：棋子 castShadow=true、farView=false（高模）
   *   > offDist → 远景：棋子 castShadow=false、farView=true（低模）
   *   onDist~offDist 迟滞带 → 保持现状（防推拉抖动）。
   * 全局阴影关闭（H5 降档/弱机）时只维护 farView 供 L4b 几何 LOD 消费，
   * 不写 castShadow（全局关着写了也无意义）。
   */
  _evaluateDistanceLod(): void {
    const dist = this.camera.position.distanceTo(this.controls.target);
    const { on: onDist, off: offDist } = this._shadowDistanceThresholds();
    let on = this._pieceShadowsOn;
    if (dist <= onDist) on = true;
    else if (dist > offDist) on = false;
    if (on == null) on = true;   // 迟滞带首次评估兜底：按默认视野语义开
    this._farView = !on;
    if (on !== this._pieceShadowsOn) {
      this._pieceShadowsOn = on;
      if (this.renderer.shadowMap.enabled) this._applyPieceShadows(on);
    }
  }

  /** 全量同步棋子 castShadow（swap 引用一致性：递归覆盖全部子组，不留旧值） */
  _applyPieceShadows(on: boolean): void {
    this.piecesGroup.traverse((o: any) => { if (o.isMesh) o.castShadow = !!on; });
    // L6 · T2/T3：32 枚棋子 castShadow 批量翻转 ⇒ caster 集合变化，必须重算阴影
    this.invalidateShadow('piece-shadow-flip');
  }

  /** 距离阴影控制总开关（默认开；QA/未来降档可关） */
  setShadowDistanceControl(enabled: boolean): void {
    this._shadowDistEnabled = !!enabled;
    if (enabled) this._evaluateDistanceLod();
  }

  /** busy/selected 状态推送（main.js 每帧调用）：忙碌时冻结评估，解除瞬间补一次 */
  setInteractionBusy(busy: boolean): void {
    const wasBusy = this._interactionBusy;
    this._interactionBusy = !!busy;
    // L6 · T16：忙碌 = 有真实运动（走子/吃子/演出/选中待机全量档）⇒ 阴影须逐帧更新。
    // 这里一次覆盖全部逐帧运动路径，无需在每个补间埋点。
    if (this._interactionBusy) this.invalidateShadow('busy');
    if (wasBusy && !this._interactionBusy) this._evaluateDistanceLod();
  }

  /** 节流评估出的「远景」状态（null=尚未评估；L4b 几何 LOD 主循环消费） */
  get farView(): boolean | null { return this._farView; }

  get qualityDegraded(): boolean { return this._qualityLevel < 3; }
  get qualityLevel(): number { return this._qualityLevel; }

  // -------------------------------------------------------------------------
  // 尺寸与销毁
  // -------------------------------------------------------------------------

  resize(): void {
    if (this.disposed) return;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    if (w === 0 || h === 0) return;
    // L6 · T5：viewport/DPR 变化 ⇒ 保守重算一次阴影（每 resize 一次，成本可忽略）
    this.invalidateShadow('resize');
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';

    // 窄屏 fixed 视图：视口变化后重新保证全棋盘入框（方向不变、按需拉近/拉远）。
    // 跟随模式（main.js 置 viewAutoFit=false）由 FollowCamera 接管，不在此干预。
    if (!this.viewAutoFit) return;
    if (this._viewTween) {
      // 补间进行中：只更新目标半径（方向沿用目标预设方向），当前帧照常插值
      const to = this._viewTween.to;
      const dir = new THREE.Vector3().setFromSpherical(new THREE.Spherical(1, to.phi, to.theta)).normalize();
      to.radius = this._fittedRadius(this._viewTween.baseRadius, dir);
    } else {
      const cur = this._currentSpherical();
      const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
      if (dir.lengthSq() < 1e-9) dir.set(0, 1, 0);
      dir.normalize();
      // 基础距离：当前方向若匹配某个预设则用其预设距离（桌面恢复默认视野），
      // 否则保留用户当前缩放（仅做「放不下就拉远」的兜底）。
      const base = this._baseRadiusForView(cur.phi, cur.theta, cur.radius);
      const fitted = this._fittedRadius(base, dir);
      if (Math.abs(fitted - cur.radius) > 0.01) {
        this.camera.position.copy(this.controls.target).addScaledVector(dir, fitted);
        this.camera.lookAt(this.controls.target);
        this.controls.update();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener('resize', this._onResize);
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', this._onResize);
    this.controls.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode) {
      this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
    }
  }
}

/**
 * 工厂函数（L5：异步渲染器工厂 —— WebGPU 可用则 WebGPURenderer，否则 WebGLRenderer）。
 * @param {HTMLElement} container
 * @param {Object} [opts]
 * @returns {Promise<SceneSystem>}
 */
export async function createSceneSystem(container: HTMLElement, opts?: Record<string, any>): Promise<SceneSystem> {
  const { renderer, backend } = await createRenderer();
  return new SceneSystem(container, Object.assign({}, opts, { renderer, backend }));
}

export default SceneSystem;
