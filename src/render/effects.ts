/**
 * effects.js —— Juice / Windex 效果层（全部程序化，零外部贴图）
 *
 *  - highlightSelected  选中光环（旋转 Torus + 底座脉冲）
 *  - showMoveHints      合法落点：空点=呼吸光盘，可吃点=红色危险环 + 十字准星
 *  - showBlockedHints   蹩马腿 / 塞象眼 / 不可过河 -> 灰色叉号
 *  - showLastMoveMarker 上一步起点 / 终点标记
 *  - setCheckedKing     被将军的将帅持续红色脉冲
 *  - spawnImpactParticles 落子 / 吃子粒子迸发
 *  - screenShake        相机震动（委托 SceneSystem）
 *  - checkPulse         全屏红色脉冲（CSS overlay，最可靠）
 */

import * as THREE from 'three';
import { PALETTE, toWorld, cellWorld } from '../core/constants.ts';
import { VFX_INTERVAL } from './combat/CombatConstants.ts';
import { prefersReducedMotion } from './motionPrefs.ts';
// G-03b：落点/击杀提示层级覆写纯策略
import { planHintLayer, applyHintLayerToRoot } from './hintLayerPolicy.ts';
import type { SceneSystem } from './scene.ts';

/**
 * 地面灰尘雾档位（2026-12-02 治本重做：L3 反馈「还是雾墙」后收口）。
 * 参数面板式配置入口 —— 只改数值不改代码（74 §1.3 纪律）。
 *
 * 🔴 雾墙根因（team-lead 诊断）：旧 life 0.45–0.68s ≈ 整段走子时长、spread 0.26–0.60 横向铺开、
 *    沿路径每 0.27 均匀喷 ⇒ 粒子不消散而连成一条宽 0.5/长 1.0 的带 = 墙。与几何分段无关。
 * 治本三刀：① life ≤0.25s（脚下局部快速消散，下一脚落下前已灭）② spread ≤0.18 ③ 每锚点 2–3 粒、size/opacity 降。
 * 物理：扬尘 ∝ 接地单元在棋盘上的滑移；档位按 procRig 接地单元定：
 *   P/A/B/K = 靴 footL/R（小）；N = 马蹄 horse 单骨（大）；C = 双轮+脚（中大）；R = 双轮+马（最大）。
 * size 半径 / count 单次粒子 / spread 横向扩散 / life 秒 / opacity 基础透明度 / flatY 扁平系数。
 * 🔴 DUST_LIFE_MAX=0.25 是硬上限（守卫 G-DF-8），任何档位 life 不得超过。
 */
const DUST_LIFE_MAX = 0.25;
const DUST_PROFILE: Record<string, { size: number; count: number; spread: number; life: number; opacity: number; flatY: number }> = {
  // 2026-12-02 三修：上轮为防墙把粒子缩到 size .04 / opacity .22 — 俯瞰下完全看不见。
  // 白墙真凶是已删的 afterimage 白平面，不是沙尘；放宽到可见档，靠 life≤.25 + count≤3 防墙。
  // 2026-12-02 L3「沙尘有了但太小」：size 全档 ×1.5（其余不变，防墙靠 life/count）
  P: { size: 0.128, count: 2, spread: 0.10, life: 0.20, opacity: 0.42, flatY: 0.35 },
  A: { size: 0.123, count: 2, spread: 0.10, life: 0.19, opacity: 0.40, flatY: 0.35 },
  B: { size: 0.117, count: 2, spread: 0.10, life: 0.18, opacity: 0.38, flatY: 0.33 },
  N: { size: 0.195, count: 3, spread: 0.16, life: 0.25, opacity: 0.50, flatY: 0.30 },
  C: { size: 0.173, count: 3, spread: 0.14, life: 0.23, opacity: 0.46, flatY: 0.28 },
  R: { size: 0.218, count: 3, spread: 0.16, life: 0.25, opacity: 0.52, flatY: 0.26 },
  K: { size: 0.120, count: 2, spread: 0.10, life: 0.18, opacity: 0.38, flatY: 0.35 }
};
const DUST_DEFAULT = DUST_PROFILE.P;
/** 单次触发的粒子绝对上限（守卫 G-DF-9；防沿路径爆发成墙） */
const DUST_COUNT_MAX = 3;

const HINT_Y = 0.016;          // 提示贴地高度，避免与棋盘 z-fighting
const MARKER_Y = 0.010;

/** 位置/锚点入参：THREE.Vector3 或 plain {x,y,z} 字面量（Node 探针直传） */
export type Vec3Like = { x: number; y: number; z: number; isVector3?: boolean };
/** 动态挂载子网格的容器（children 统一按 Mesh 消费） */
type MeshGroup = THREE.Group & { children: THREE.Mesh[] };
function meshGroup(name: string): MeshGroup {
  const g = new THREE.Group(); g.name = name; return g as MeshGroup;
}

/** 共享几何体（模块级缓存，dispose 时统一释放） */
const GEO: Record<string, THREE.BufferGeometry> = {};
function geo(key: string, factory: () => THREE.BufferGeometry): THREE.BufferGeometry {
  if (!GEO[key]) GEO[key] = factory();
  return GEO[key];
}

/** 平铺到 XZ 平面 */
function flat<T extends THREE.Object3D>(mesh: T, y: number = HINT_Y): T {
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = y;
  mesh.renderOrder = 3;
  return mesh;
}

// ---------------------------------------------------------------------------
// 粒子迸发
// ---------------------------------------------------------------------------

class ParticleBurst {
  count: number;
  life: number;
  t: number;
  gravity: number;
  vel: Float32Array;
  geometry: THREE.BufferGeometry;
  material: THREE.PointsMaterial;
  points: THREE.Points;
  /**
   * @param {THREE.Vector3} origin
   * @param {number} color
   * @param {Object} opts
   */
  constructor(origin: THREE.Vector3, color: number, opts: Record<string, any> = {}) {
    const count = opts.count || 44;
    this.count = count;
    this.life = opts.life || 1.0;
    this.t = 0;
    this.gravity = opts.gravity != null ? opts.gravity : -6.4;

    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    this.vel = new Float32Array(count * 3);

    const base = new THREE.Color(color);
    const gold = new THREE.Color(PALETTE.liuJinLight);
    const spread = opts.spread || 0.9;
    const power = opts.power || 2.5;

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const a = Math.random() * Math.PI * 2;
      const r = Math.random() * 0.16;
      positions[i3] = origin.x + Math.cos(a) * r;
      positions[i3 + 1] = origin.y + 0.05 + Math.random() * 0.1;
      positions[i3 + 2] = origin.z + Math.sin(a) * r;

      const up = 0.55 + Math.random() * 0.9;
      const out = (0.5 + Math.random()) * spread;
      this.vel[i3] = Math.cos(a) * out * power * 0.42;
      this.vel[i3 + 1] = up * power * 0.72;
      this.vel[i3 + 2] = Math.sin(a) * out * power * 0.42;

      const c = base.clone().lerp(gold, Math.random() * 0.65);
      colors[i3] = c.r; colors[i3 + 1] = c.g; colors[i3 + 2] = c.b;
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.geometry = g;

    this.material = new THREE.PointsMaterial({
      size: opts.size || 0.085,
      vertexColors: true,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true
    });

    this.points = new THREE.Points(g, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 6;
  }

  /** @returns {boolean} 是否已结束 */
  update(dt: number): boolean {
    this.t += dt;
    const k = this.t / this.life;
    if (k >= 1) return true;
    const pos = this.geometry.attributes.position.array;
    for (let i = 0; i < this.count; i++) {
      const i3 = i * 3;
      this.vel[i3 + 1]! += this.gravity * dt;
      pos[i3]! += this.vel[i3]! * dt;
      pos[i3 + 1]! += this.vel[i3 + 1]! * dt;
      pos[i3 + 2]! += this.vel[i3 + 2]! * dt;
      if (pos[i3 + 1]! < 0.02) {           // 触地反弹一点点
        pos[i3 + 1] = 0.02;
        this.vel[i3 + 1]! *= -0.28;
        this.vel[i3]! *= 0.7;
        this.vel[i3 + 2]! *= 0.7;
      }
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.material.opacity = Math.max(0, 1 - k * k);
    this.material.size = (0.085) * (1 - k * 0.45);
    return false;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ---------------------------------------------------------------------------
// 尘土迸发（吃子 / 落地）：贴地沙尘，受重力 + 风偏，不发光
// ---------------------------------------------------------------------------

class DustBurst {
  count: number;
  life: number;
  t: number;
  gravity: number;
  wind: { x: number, z: number };
  vel: Float32Array;
  geometry: THREE.BufferGeometry;
  material: THREE.PointsMaterial;
  points: THREE.Points;
  baseSize: number;

  constructor(origin: THREE.Vector3, opts: Record<string, any> = {}) {
    // 🔴 2026-12-02 治本（雾墙真因=M4落地这蓬大颗粒）：默认全面收口到软档，
    //    防止任何调用点漏传参数时又炸出一蓬 0.9s 大尘。调用点仍需显式传 count≤4/life≤0.25（守卫 G-DF-10）。
    const count = Math.min(4, opts.count || 4);
    this.count = count;
    this.life = Math.min(0.25, opts.life || 0.25);
    this.t = 0;
    this.gravity = opts.gravity != null ? opts.gravity : -3.6;
    this.wind = opts.wind || { x: (Math.random() - 0.5) * 0.3, z: (Math.random() - 0.5) * 0.3 };
    this.baseSize = Math.min(0.06, opts.size || 0.06);

    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    this.vel = new Float32Array(count * 3);

    const cA = new THREE.Color(0xC8B088);   // 扬尘亮部
    const cB = new THREE.Color(0x9A8358);   // 扬尘暗部
    const spread = Math.min(0.15, opts.spread || 0.15);
    const power = Math.min(1.0, opts.power || 1.0);

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const a = Math.random() * Math.PI * 2;
      const r = Math.random() * 0.12;
      positions[i3] = origin.x + Math.cos(a) * r;
      positions[i3 + 1] = origin.y + 0.04 + Math.random() * 0.06;
      positions[i3 + 2] = origin.z + Math.sin(a) * r;

      const out = (0.4 + Math.random()) * spread;
      this.vel[i3] = Math.cos(a) * out * power * 0.6;
      this.vel[i3 + 1] = (0.6 + Math.random() * 1.1) * power * 0.7;
      this.vel[i3 + 2] = Math.sin(a) * out * power * 0.6;

      const c = cA.clone().lerp(cB, Math.random());
      colors[i3] = c.r; colors[i3 + 1] = c.g; colors[i3 + 2] = c.b;
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.geometry = g;

    this.material = new THREE.PointsMaterial({
      size: this.baseSize,
      vertexColors: true,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      blending: THREE.NormalBlending,   // 尘土不发光
      sizeAttenuation: true
    });

    this.points = new THREE.Points(g, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
  }

  update(dt: number): boolean {
    this.t += dt;
    const k = this.t / this.life;
    if (k >= 1) return true;
    const pos = this.geometry.attributes.position.array;
    for (let i = 0; i < this.count; i++) {
      const i3 = i * 3;
      this.vel[i3 + 1]! += this.gravity * dt;
      this.vel[i3]! += this.wind.x * dt;
      this.vel[i3 + 2]! += this.wind.z * dt;
      pos[i3]! += this.vel[i3]! * dt;
      pos[i3 + 1]! += this.vel[i3 + 1]! * dt;
      pos[i3 + 2]! += this.vel[i3 + 2]! * dt;
      if (pos[i3 + 1]! < 0.02) {
        // 🔴 治本：去掉触地反弹（原 *=-0.2 会让尘粒沿地面滚成带）；落地即贴地、水平速度快速衰减
        pos[i3 + 1] = 0.02;
        this.vel[i3 + 1] = 0;
        this.vel[i3]! *= 0.3;
        this.vel[i3 + 2]! *= 0.3;
      }
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.material.opacity = Math.max(0, Math.pow(1 - k, 1.4));
    this.material.size = this.baseSize * (1 + k * 0.4);   // 扩散收窄（原 1.4 撑成墙）
    return false;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ---------------------------------------------------------------------------
// 地面裂闪（吃子 / 落地）：快速衰减亮斑 + 外扩裂环（零外部贴图）
// ---------------------------------------------------------------------------

class GroundFlash {
  t: number;
  life: number;
  meshes: THREE.Mesh[];
  mats: THREE.MeshBasicMaterial[];

  constructor(origin: Vec3Like, opts: Record<string, any> = {}) {
    this.t = 0;
    this.life = opts.life || 0.42;
    this.meshes = [];
    this.mats = [];

    const color = opts.color != null ? opts.color : PALETTE.liuJinLight;
    const y = opts.y != null ? opts.y : 0.018;

    const discGeo = new THREE.CircleGeometry(0.34, 28);
    const discMat = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.85,
      depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
    });
    const disc = new THREE.Mesh(discGeo, discMat);
    disc.rotation.x = -Math.PI / 2;
    disc.position.set(origin.x, y, origin.z);
    disc.renderOrder = 4;
    this.meshes.push(disc); this.mats.push(discMat);

    const ringGeo = new THREE.RingGeometry(0.30, 0.40, 32);
    const ringMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).lerp(new THREE.Color(0xffffff), 0.3),
      transparent: true, opacity: 0.7,
      depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(origin.x, y + 0.002, origin.z);
    ring.renderOrder = 4;
    this.meshes.push(ring); this.mats.push(ringMat);
  }

  update(dt: number): boolean {
    this.t += dt;
    const k = this.t / this.life;
    if (k >= 1) return true;
    const disc = this.meshes[0];
    if (disc) {
      const dk = Math.min(1, k / 0.35);
      disc.material.opacity = 0.85 * (1 - dk);
      const ds = 0.7 + dk * 0.6;
      disc.scale.set(ds, ds, 1);
    }
    const ring = this.meshes[1];
    if (ring) {
      const rs = 0.6 + k * 2.4;
      ring.scale.set(rs, rs, 1);
      ring.material.opacity = 0.7 * (1 - k);
    }
    return false;
  }

  dispose(): void {
    for (let i = 0; i < this.meshes.length; i++) {
      const m = this.meshes[i];
      if (m && m.geometry) m.geometry.dispose();
      const mat = this.mats[i];
      if (mat) mat.dispose();
    }
  }
}

// ---------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------

export class Effects {
  sceneSys: SceneSystem;
  root: THREE.Group;
  selectionGroup: MeshGroup;
  hintGroup: MeshGroup;
  blockedGroup: MeshGroup;
  markerGroup: MeshGroup;
  checkGroup: MeshGroup;
  particleGroup: MeshGroup;
  rippleGroup: MeshGroup;
  dustGroup: MeshGroup;
  weaponTrailGroup: MeshGroup;
  flashGroup: MeshGroup;
  flashes: GroundFlash[];
  bursts: ParticleBurst[];
  ripples: Array<{ mesh: THREE.Mesh, mat: THREE.MeshBasicMaterial, t: number, life: number }>;
  _time: number;
  _selectedMesh: THREE.Object3D | null;
  _checkedMesh: THREE.Object3D | null;
  _flashEl: HTMLElement | null;
  _flashT: number;
  /** 格子→世界坐标映射（迷阵 4×8 覆写为 flipToWorld；默认 9×10 toWorld） */
  _coord: (file: number, rank: number) => { x: number; z: number } = toWorld;
  /** 落点/击杀提示层级：迷阵态抬到井盖之上、明棋之下（避免被暗棋盖住或糊在明棋上） */
  _hintLift = 0;
  _hintOrder = 3;
  _flashDur: number;
  _flashStrength: number;
  _materials: THREE.MaterialBase[];
  matSelectRing!: THREE.MeshBasicMaterial;
  matSelectDisc!: THREE.MeshBasicMaterial;
  matHintEmpty!: THREE.MeshBasicMaterial;
  matHintEmptyRing!: THREE.MeshBasicMaterial;
  matHintCapture!: THREE.MeshBasicMaterial;
  matBlocked!: THREE.MeshBasicMaterial;
  matLastFrom!: THREE.MeshBasicMaterial;
  matLastTo!: THREE.MeshBasicMaterial;
  matCheck!: THREE.MeshBasicMaterial;
  matRipple!: THREE.MeshBasicMaterial;
  _selTorus!: THREE.Mesh | null;
  _selTorus2!: THREE.Mesh | null;
  _selDisc!: THREE.Mesh | null;
  _selTicks!: THREE.Object3D[] | null;
  _selectionNode!: THREE.Group | null;
  _lastMarkerB!: THREE.Mesh | null;
  _checkNode!: THREE.Group | null;
  _fxUpdateErrs: number = 0;

  // ── 召唤/陨石特效池状态（任务 #148，冻结接口；只读事件锚点，不写骨骼）──
  /** 懒创建专用 Group（冲击环/铜圈 telegraph）：不改构造函数签名，保护既有探针 */
  _summonGroup: THREE.Group | null = null;
  /** 陨石尾焰三层池（93 §1.2）：各池上限 1、复用、逐帧改写。亮核/焰尾/烟尾。 */
  // 三层 size 见 spawnMeteorTrail 的 TAIL_SIZE（单一真相源；不在此重复数字以免漂移）
  _meteorCore: THREE.Points | null = null;   // 亮核 8 点 Additive 暖白→橙 renderOrder5
  _meteorFlame: THREE.Points | null = null;  // 焰尾 24 点 Additive 径向渐变 renderOrder4
  _meteorSmoke: THREE.Points | null = null;  // 烟尾 12 点 Normal 灰褐 renderOrder3
  /** 焰尾径向渐变纹理（¥0 CanvasTexture，懒创建；无 document 的 Node 探针降级为纯色） */
  _meteorFlameTex: THREE.CanvasTexture | null = null;
  /** 侍卫破土/消散事件计数（供 L2 判错相与池上限）；池上限 2 */
  _guardEvents: Array<{ side: string; phase: number; t: number }> = [];
  /** 陨石 telegraph 铜圈（64tri 测算标记，非符文法阵）， dissipated 时移除 */
  _meteorMarker: THREE.Mesh | null = null;

  // ── 环境层（91 §4）：常驻光尘 / 低雾 / 帅旗微摆，走 envDt，不受死寂冻结 ──
  _routBannerGroup: THREE.Group | null = null;
  _battleBanners: Map<string, THREE.Group> = new Map();
  _ambientGroup: THREE.Group | null = null;
  _ambientMotes: THREE.Points | null = null;
  _ambientTime = 0;

  /**
   * @param {import('./scene.ts').SceneSystem} sceneSys
   */
  constructor(sceneSys: SceneSystem) {
    this.sceneSys = sceneSys;
    this.root = sceneSys.effectsGroup;

    this.selectionGroup = meshGroup('fx-selection');
    this.hintGroup = meshGroup('fx-hints');
    this.blockedGroup = meshGroup('fx-blocked');
    this.markerGroup = meshGroup('fx-lastmove');
    this.checkGroup = meshGroup('fx-check');
    this.particleGroup = meshGroup('fx-particles');
    this.rippleGroup = meshGroup('fx-ripples');
    this.dustGroup = meshGroup('fx-dust');
    this.weaponTrailGroup = meshGroup('fx-weapontrail');
    this.flashGroup = meshGroup('fx-groundflash');
    this.root.add(
      this.markerGroup, this.hintGroup, this.blockedGroup,
      this.selectionGroup, this.checkGroup, this.particleGroup, this.rippleGroup,
      this.dustGroup, this.weaponTrailGroup, this.flashGroup
    );

    /** @type {GroundFlash[]} */
    this.flashes = [];

    /** @type {ParticleBurst[]} */
    this.bursts = [];
    /** @type {Array<{mesh:THREE.Mesh, t:number, life:number, from:number, to:number}>} */
    this.ripples = [];

    this._time = 0;
    this._selectedMesh = null;
    this._checkedMesh = null;
    this._flashEl = null;
    this._flashT = 0;
    this._flashDur = 0;
    this._flashStrength = 0;

    this._materials = [];
    this._buildMaterials();
    this._buildEnvironmentFX();
  }

  _reg<T extends THREE.MaterialBase>(m: T): T { this._materials.push(m); return m; }

  _buildMaterials(): void {
   try {
    const add = THREE.AdditiveBlending;
    // 🔴 P4-FX-SELZ：`depthTest` 必须是 true。
    //    原为 false（配 renderOrder 8）⇒ 光环整圈**画在棋子前面**，
    //    棋子下半身被一圈亮环盖住，选中即看不清形体（L3：「光环应在其下方，不应干扰观察」）。
    //    depthWrite 仍为 false（不污染深度），blending/additive 不变 ⇒ 观感只是"被棋子挡住"，
    //    不像深度测试关掉那样糊在脸上。环在 y=0.05、棋盘面 0.013，不存在 z-fighting。
    this.matSelectRing = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.select, transparent: true, opacity: 0.92, blending: add, depthWrite: false, depthTest: true
    }));
    this.matSelectDisc = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.select, transparent: true, opacity: 0.3, blending: add, depthWrite: false, side: THREE.DoubleSide
    }));
    this.matHintEmpty = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.hintEmpty, transparent: true, opacity: 0.55, blending: add, depthWrite: false, side: THREE.DoubleSide
    }));
    this.matHintEmptyRing = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.hintEmpty, transparent: true, opacity: 0.85, blending: add, depthWrite: false, side: THREE.DoubleSide
    }));
    this.matHintCapture = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.hintCapture, transparent: true, opacity: 0.95, blending: add, depthWrite: false, depthTest: false, side: THREE.DoubleSide
    }));
    this.matBlocked = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.hintBlocked, transparent: true, opacity: 0.6, depthWrite: false, side: THREE.DoubleSide
    }));
    this.matLastFrom = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.lastMoveFrom, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide
    }));
    this.matLastTo = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.lastMoveTo, transparent: true, opacity: 0.7, depthWrite: false, side: THREE.DoubleSide
    }));
    this.matCheck = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.checkGlow, transparent: true, opacity: 0.8, blending: add, depthWrite: false, side: THREE.DoubleSide
    }));
    this.matRipple = this._reg(new THREE.MeshBasicMaterial({
      color: PALETTE.liuJinLight, transparent: true, opacity: 0.9, blending: add, depthWrite: false, side: THREE.DoubleSide
    }));
   } catch (e) {
    console.error('[RENDER:effects] _buildMaterials 特效材质初始化异常', e);
    throw e;
   }
  }

  // -------------------------------------------------------------------------
  // 选中高亮
  // -------------------------------------------------------------------------

  /**
   * 选中棋子的旋转光环 + 底座脉冲
   * @param {THREE.Object3D} mesh 棋子 Group（可为 null 表示清除）
   */
  highlightSelected(mesh: THREE.Object3D | null): void {
    this.clearSelection();
    if (!mesh) return;
    this._selectedMesh = mesh;

    const g = new THREE.Group();

    // 旋转光环（Torus，斜立一点，绕 Y 旋转）
    const torus = new THREE.Mesh(
      geo('selTorus', () => new THREE.TorusGeometry(0.48, 0.028, 10, 44)),
      this.matSelectRing
    );
    torus.rotation.x = -Math.PI / 2;
    torus.position.y = 0.05;
    torus.renderOrder = 8;
    g.add(torus);
    this._selTorus = torus;

    // 第二个更小、反向旋转的环
    const torus2 = new THREE.Mesh(
      geo('selTorus2', () => new THREE.TorusGeometry(0.36, 0.016, 8, 36)),
      this.matSelectRing
    );
    torus2.rotation.x = -Math.PI / 2;
    torus2.position.y = 0.03;
    torus2.renderOrder = 8;
    g.add(torus2);
    this._selTorus2 = torus2;

    // 底座脉冲光盘
    const disc = new THREE.Mesh(
      geo('selDisc', () => new THREE.CircleGeometry(0.44, 40)),
      this.matSelectDisc
    );
    flat(disc, HINT_Y + 0.002);
    g.add(disc);
    this._selDisc = disc;

    // 四角小箭头，指示"这是当前选中"
    const tickGeo = geo('selTick', () => new THREE.PlaneGeometry(0.075, 0.19));
    for (let i = 0; i < 4; i++) {
      const tick = new THREE.Mesh(tickGeo, this.matSelectRing);
      flat(tick, HINT_Y + 0.004);
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      tick.position.x = Math.cos(a) * 0.58;
      tick.position.z = Math.sin(a) * 0.58;
      tick.rotation.z = -a + Math.PI / 2;
      g.add(tick);
    }
    this._selTicks = g.children.slice(3);

    const p = mesh.position;
    g.position.set(p.x, 0, p.z);
    this.selectionGroup.add(g);
    this._selectionNode = g;
  }

  clearSelection(): void {
    this._selectedMesh = null;
    this._selectionNode = null;
    this._selTorus = this._selTorus2 = this._selDisc = null;
    this._selTicks = null;
    disposeChildren(this.selectionGroup, false);
  }

  // -------------------------------------------------------------------------
  // 合法落点提示
  // -------------------------------------------------------------------------

  /** 设置落点/击杀提示的抬升高度与 renderOrder（迷阵态：暗棋之上、明棋之下） */
  setHintLayer(lift = 0, order = 3): void {
    const layer = planHintLayer(lift, order);
    this._hintLift = layer.lift;
    this._hintOrder = layer.order;
  }

  _applyHintLayer(root: THREE.Object3D): void {
    applyHintLayerToRoot(root, { lift: this._hintLift, order: this._hintOrder });
  }

  /**
   * @param {Array<{file:number, rank:number, capture:boolean}>} moves
   */
  showMoveHints(moves: Array<{ file: number, rank: number, capture: boolean }>): void {
    this.clearHints();
    if (!moves || !moves.length) return;
    for (const m of moves) {
      const { x, z } = cellWorld(m.file, m.rank);
      const node = m.capture ? this._makeCaptureHint() : this._makeEmptyHint();
      this._applyHintLayer(node);
      node.position.set(x, 0, z);
      node.userData.phase = Math.random() * Math.PI * 2;
      node.userData.capture = !!m.capture;
      node.userData.cell = { file: m.file, rank: m.rank };
      this.hintGroup.add(node);
    }
  }

  _makeEmptyHint(): THREE.Group {
    const g = new THREE.Group();
    const disc = new THREE.Mesh(
      geo('hintDisc', () => new THREE.CircleGeometry(0.17, 28)),
      this.matHintEmpty
    );
    flat(disc, HINT_Y);
    g.add(disc);
    const ring = new THREE.Mesh(
      geo('hintRing', () => new THREE.RingGeometry(0.2, 0.235, 30)),
      this.matHintEmptyRing
    );
    flat(ring, HINT_Y + 0.001);
    g.add(ring);
    return g;
  }

  _makeCaptureHint(): THREE.Group {
    const g = new THREE.Group();
    // 红色危险圆环（较粗）
    const ring = new THREE.Mesh(
      geo('capRing', () => new THREE.RingGeometry(0.36, 0.45, 36)),
      this.matHintCapture
    );
    flat(ring, HINT_Y + 0.003);
    g.add(ring);
    // 内部十字准星
    const barGeo = geo('capBar', () => new THREE.PlaneGeometry(0.62, 0.036));
    const h = new THREE.Mesh(barGeo, this.matHintCapture);
    flat(h, HINT_Y + 0.004);
    g.add(h);
    const v = new THREE.Mesh(barGeo, this.matHintCapture);
    flat(v, HINT_Y + 0.004);
    v.rotation.z = Math.PI / 2;
    g.add(v);
    // 四个角标
    const cornerGeo = geo('capCorner', () => new THREE.PlaneGeometry(0.055, 0.15));
    for (let i = 0; i < 4; i++) {
      const c = new THREE.Mesh(cornerGeo, this.matHintCapture);
      flat(c, HINT_Y + 0.005);
      const a = (i / 4) * Math.PI * 2;
      c.position.x = Math.cos(a) * 0.53;
      c.position.z = Math.sin(a) * 0.53;
      c.rotation.z = -a;
      g.add(c);
    }
    return g;
  }

  clearHints(): void { disposeChildren(this.hintGroup, false); }

  // -------------------------------------------------------------------------
  // 被阻挡点（Windex：灰色叉号）
  // -------------------------------------------------------------------------

  /**
   * @param {Array<{file:number, rank:number, reason?:string}>} points
   */
  showBlockedHints(points: Array<{ file: number, rank: number, reason?: string }>): void {
    this.clearBlockedHints();
    if (!points || !points.length) return;
    const barGeo = geo('blkBar', () => new THREE.PlaneGeometry(0.42, 0.05));
    for (const p of points) {
      const { x, z } = cellWorld(p.file, p.rank);
      const g = new THREE.Group();
      this._applyHintLayer(g);
      const a = new THREE.Mesh(barGeo, this.matBlocked);
      flat(a, HINT_Y); a.rotation.z = Math.PI / 4; g.add(a);
      const b = new THREE.Mesh(barGeo, this.matBlocked);
      flat(b, HINT_Y); b.rotation.z = -Math.PI / 4; g.add(b);
      g.position.set(x, 0, z);
      g.userData.reason = p.reason || 'blocked';
      this.blockedGroup.add(g);
    }
  }

  clearBlockedHints(): void { disposeChildren(this.blockedGroup, false); }

  /** 一次性清掉选中 + 落点 + 阻挡 */
  clearAllHints(): void {
    this.clearSelection();
    this.clearHints();
    this.clearBlockedHints();
  }

  // -------------------------------------------------------------------------
  // 上一步标记（Windex）
  // -------------------------------------------------------------------------

  /**
   * @param {{file:number,rank:number}} from
   * @param {{file:number,rank:number}} to
   */
  showLastMoveMarker(from: { file: number, rank: number }, to: { file: number, rank: number }): void {
    this.clearLastMoveMarker();
    if (!from || !to) return;
    const mk = (pos: { file: number; rank: number }, mat: THREE.MaterialBase, inner: number, outer: number) => {
      const { x, z } = cellWorld(pos.file, pos.rank);
      const m = new THREE.Mesh(new THREE.RingGeometry(inner, outer, 4, 1), mat);
      flat(m, MARKER_Y);
      this._applyHintLayer(m);
      m.rotation.z = Math.PI / 4;    // 4 段环 -> 方框
      m.position.set(x, MARKER_Y + this._hintLift, z);
      return m;
    };
    const a = mk(from, this.matLastFrom, 0.40, 0.47);
    const b = mk(to, this.matLastTo, 0.44, 0.52);
    a.userData.temp = true; b.userData.temp = true;
    this.markerGroup.add(a, b);
    this._lastMarkerB = b;
  }

  clearLastMoveMarker(): void {
    this._lastMarkerB = null;
    disposeChildren(this.markerGroup, true);
  }

  // -------------------------------------------------------------------------
  // 被将军的将帅脉冲
  // -------------------------------------------------------------------------

  /**
   * @param {THREE.Object3D|null} mesh 被将军一方的将/帅 Group
   */
  setCheckedKing(mesh: THREE.Object3D | null): void {
    disposeChildren(this.checkGroup, true);
    this._checkedMesh = mesh || null;
    if (!mesh) return;
    const g = new THREE.Group();
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.44, 0.62, 40), this.matCheck);
    flat(ring, HINT_Y + 0.006);
    g.add(ring);
    const ring2 = new THREE.Mesh(new THREE.RingGeometry(0.66, 0.72, 40), this.matCheck);
    flat(ring2, HINT_Y + 0.006);
    g.add(ring2);
    g.position.set(mesh.position.x, 0, mesh.position.z);
    this.checkGroup.add(g);
    this._checkNode = g;
  }

  // -------------------------------------------------------------------------
  // 粒子 / 涟漪 / 震动 / 全屏脉冲
  // -------------------------------------------------------------------------

  /**
   * 落子 / 吃子粒子迸发
   * @param {THREE.Vector3|{x:number,y:number,z:number}} position
   * @param {number} [color]
   * @param {Object} [opts]
   */
  spawnImpactParticles(position: Vec3Like, color: number = PALETTE.liuJin, opts: Record<string, any> = {}): ParticleBurst {
    const origin = position.isVector3 ? position as THREE.Vector3 : new THREE.Vector3(position.x, position.y || 0, position.z);
    // T-04：减弱动效下粒子数减半（下限 2；不改 ripple/寿命）
    const effOpts = prefersReducedMotion()
      ? { ...opts, count: Math.max(2, Math.floor((Number(opts.count) || 44) / 2)) }
      : opts;
    const burst = new ParticleBurst(origin, color, effOpts);
    this.particleGroup.add(burst.points);
    this.bursts.push(burst);
    if (opts.ripple !== false) this.spawnRipple(origin, opts.rippleColor || color);
    return burst;
  }

  /**
   * 吃子 / 落地尘土迸发（贴地沙尘，受重力 + 风偏，不发光）
   * 复用 bursts 数组与 particleGroup，与火花同生命周期管理。
   * @param {THREE.Vector3|{x:number,y:number,z:number}} position
   * @param {Object} [opts]
   */
  spawnImpactDust(position: Vec3Like, opts: Record<string, any> = {}): DustBurst {
    const origin = position.isVector3 ? position as THREE.Vector3 : new THREE.Vector3(position.x, position.y || 0, position.z);
    const burst = new DustBurst(origin, opts);
    this.particleGroup.add(burst.points);
    this.bursts.push(burst);
    return burst;
  }

  /**
   * 吃子 / 落地地面裂闪（快速衰减亮斑 + 外扩裂环，零外部贴图）
   * @param {THREE.Vector3|{x:number,y:number,z:number}} position
   * @param {Object} [opts]
   */
  spawnGroundFlash(position: Vec3Like, opts: Record<string, any> = {}): GroundFlash {
    const origin = position.isVector3 ? position as THREE.Vector3 : new THREE.Vector3(position.x, position.y || 0, position.z);
    const flash = new GroundFlash(origin, opts);
    for (let i = 0; i < flash.meshes.length; i++) this.flashGroup.add(flash.meshes[i]!);
    this.flashes.push(flash);
    return flash;
  }

  /** 扩散涟漪圆环 */
  spawnRipple(position: Vec3Like, color: number = PALETTE.liuJinLight, life = 0.6): THREE.Mesh {
    const mat = this.matRipple.clone();
    mat.color = new THREE.Color(color);
    const mesh = new THREE.Mesh(geo('ripple', () => new THREE.RingGeometry(0.3, 0.36, 36)), mat);
    flat(mesh, HINT_Y + 0.008);
    mesh.position.set(position.x, HINT_Y + 0.008, position.z);
    this.rippleGroup.add(mesh);
    this.ripples.push({ mesh, mat, t: 0, life });
    return mesh;
  }

  /** 相机震动（委托 SceneSystem） */
  screenShake(intensity = 0.08, duration = 0.28): void {
    // T-04：减弱动效下屏震强度 ×0.25（信号保留、幅度收敛）
    const k = prefersReducedMotion() ? 0.25 : 1;
    this.sceneSys.screenShake(intensity * k, duration);
  }

  /**
   * 全屏红色脉冲（CSS overlay，最可靠）
   * @param {number} strength 0..1
   * @param {number} duration 秒
   */
  checkPulse(strength = 0.55, duration = 0.85): void {
    const el = this._ensureFlashEl();
    if (!el) return;
    this._flashT = 0;
    this._flashDur = duration;
    // T-04：减弱动效下将军红脉冲强度 ×0.35
    this._flashStrength = prefersReducedMotion() ? strength * 0.35 : strength;
  }

  _ensureFlashEl(): HTMLElement | null {
    if (this._flashEl && this._flashEl.isConnected) return this._flashEl;
    if (typeof document === 'undefined') return null;
    let el = document.getElementById('check-flash');
    if (!el) {
      el = document.createElement('div');
      el.id = 'check-flash';
      el.className = 'check-flash';
      document.body.appendChild(el);
    }
    // 若 CSS 未提供定位（例如样式表加载失败），兜底注入内联样式
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    if (!cs || cs.position !== 'fixed') {
      Object.assign(el.style, {
        position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '40',
        background: 'radial-gradient(ellipse at center, rgba(255,40,25,0) 38%, rgba(255,40,25,0.85) 100%)'
      });
    }
    el.style.opacity = '0';
    this._flashEl = el;
    return el;
  }

  // -------------------------------------------------------------------------
  // 环境层常驻特效（91 §4）：光尘 / 低雾 / 帅旗微摆；全部程序化几何 + 顶点色
  // -------------------------------------------------------------------------

  /** 光尘与低雾走 envDt，死寂窗内继续推进；不新增贴图、不碰棋子材质。 */
  private _buildEnvironmentFX(): void {
    if (this._ambientGroup) return;
    this._ambientGroup = new THREE.Group();
    this._ambientGroup.name = 'fx-ambient';
    this.root.add(this._ambientGroup);

    const N = 56;
    const pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3);
    const warm = new THREE.Color(0xd8bc86);
    const cool = new THREE.Color(0x9aa7a0);
    for (let i = 0; i < N; i++) {
      const i3 = i * 3;
      pos[i3] = (Math.random() - 0.5) * 6.4;
      pos[i3 + 1] = 0.12 + Math.random() * 0.75;
      pos[i3 + 2] = (Math.random() - 0.5) * 8.4;
      const c = warm.clone().lerp(cool, Math.random());
      col[i3] = c.r; col[i3 + 1] = c.g; col[i3 + 2] = c.b;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const m = new THREE.PointsMaterial({
      size: 0.035, vertexColors: true, transparent: true, opacity: 0.42,
      depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true
    });
    this._ambientMotes = new THREE.Points(g, m);
    this._ambientMotes.frustumCulled = false;
    this._ambientMotes.renderOrder = 1;
    this._ambientGroup.add(this._ambientMotes);

    for (let i = 0; i < 3; i++) {
      const fg = new THREE.CircleGeometry(1, 24);
      const c = new THREE.Color(i % 2 ? 0xb8a98b : 0x8f8878);
      const colors = new Float32Array(fg.attributes.position.count * 3);
      for (let v = 0; v < fg.attributes.position.count; v++) {
        colors[v * 3] = c.r; colors[v * 3 + 1] = c.g; colors[v * 3 + 2] = c.b;
      }
      fg.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      const fm = new THREE.MeshBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.045,
        depthWrite: false, blending: THREE.NormalBlending, side: THREE.DoubleSide
      });
      const fog = new THREE.Mesh(fg, fm);
      fog.rotation.x = -Math.PI / 2;
      fog.position.set((i - 1) * 1.1, 0.014 + i * 0.001, (i - 1) * 2.0);
      fog.scale.set(3.5, 1.2, 1);
      fog.renderOrder = 1;
      fog.userData.phase = i * 1.7;
      this._ambientGroup.add(fog);
    }

    this._routBannerGroup = new THREE.Group();
    this._routBannerGroup.name = 'fx-banners';
    this.root.add(this._routBannerGroup);
  }

  /** 帅旗常驻对象：旗杆 + 顶点色布面；angleDeg=0 竖直，≥75° 倒伏（59 §8 G8）。 */
  showBattleBanner(side: string, position: Vec3Like | null | undefined, opts: Record<string, any> = {}): THREE.Group {
    this._buildEnvironmentFX();
    const old = this._battleBanners.get(side);
    if (old) this._routBannerGroup!.remove(old);
    const g = new THREE.Group();
    g.name = `fx-banner-${side}`;
    g.position.set(position?.x || 0, 0, position?.z || 0);
    g.userData = { side, angleDeg: 0, phase: side === 'r' ? 0.3 : 1.7 };

    const poleMat = new THREE.MeshBasicMaterial({ color: 0x6b4a2c });
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.014, 1.46, 6), poleMat);
    pole.position.set(0.28, 0.73, 0);
    g.add(pole);

    const cols = 4, rows = 3;
    const positions: number[] = [], colors: number[] = [], indices: number[] = [];
    const base = new THREE.Color(opts.color || (side === 'r' ? 0xb43b2b : 0xc8c2b0));
    const trim = new THREE.Color(0xd7bb7a);
    for (let y = 0; y <= rows; y++) {
      for (let x = 0; x <= cols; x++) {
        positions.push(0.29 + x * 0.095, 0.92 + y * 0.083, 0);
        const c = (x === 0 || y === rows) ? trim : base;
        colors.push(c.r, c.g, c.b);
      }
    }
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const a = y * (cols + 1) + x, b = a + 1, c = a + cols + 1, d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
    const clothGeo = new THREE.BufferGeometry();
    clothGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    clothGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(colors), 3));
    clothGeo.setIndex(indices);
    clothGeo.userData.basePositions = Float32Array.from(positions);
    const cloth = new THREE.Mesh(clothGeo, new THREE.MeshBasicMaterial({
      vertexColors: true, side: THREE.DoubleSide, transparent: true, opacity: 0.96, depthWrite: false
    }));
    cloth.frustumCulled = false;
    g.add(cloth);
    g.userData.cloth = cloth;
    this._routBannerGroup!.add(g);
    this._battleBanners.set(side, g);
    this.setBattleBannerAngle(side, 0);
    return g;
  }

  /** 终局旗角写入；微摆只叠加在竖直旗上，倒伏/和棋降旗保留终态角。 */
  setBattleBannerAngle(side: string, angleDeg: number): THREE.Group | null {
    const g = this._battleBanners.get(side);
    if (!g) return null;
    g.userData.angleDeg = Math.max(0, Math.min(90, angleDeg));
    if (g.userData.angleDeg > 3) g.rotation.z = -g.userData.angleDeg * Math.PI / 180;
    return g;
  }

  clearBattleBanners(): void {
    if (!this._routBannerGroup) return;
    for (const g of this._battleBanners.values()) {
      this._routBannerGroup.remove(g);
      g.traverse?.((o: THREE.Object3D) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        if (m.material) m.material.dispose();
      });
    }
    this._battleBanners.clear();
  }

  /** 每帧：环境层推进，旗面微摆与光尘漂移；rawDt 下的死寂窗仍会调用本函数。 */
  private _updateEnvironmentFX(dt: number): void {
    this._ambientTime += dt;
    if (this._ambientMotes) {
      const pa = this._ambientMotes.geometry.attributes.position;
      for (let i = 0; i < pa.count; i++) {
        let y = pa.getY(i) + dt * (0.012 + (i % 5) * 0.003);
        if (y > 0.95) y = 0.10;
        pa.setY(i, y);
      }
      pa.needsUpdate = true;
    }
    for (const o of (this._ambientGroup?.children || []) as THREE.Mesh[]) {
      if (o === this._ambientMotes || !o.userData || o.userData.phase == null) continue;
      o.material.opacity = 0.045 * (0.82 + 0.18 * Math.sin(this._ambientTime * 0.22 + o.userData.phase));
      o.rotation.z = Math.sin(this._ambientTime * 0.08 + o.userData.phase) * 0.03;
    }
    for (const g of this._battleBanners.values()) {
      // T-04：减弱动效时横幅静止（仍显示、不摇摆/不飘布）
      if (prefersReducedMotion()) break;
      const angle = g.userData.angleDeg || 0;
      if (angle <= 3) g.rotation.z = Math.sin(this._ambientTime * 1.15 + g.userData.phase) * 0.006;
      const cloth = g.userData.cloth;
      if (!cloth?.geometry?.userData?.basePositions) continue;
      const attr = cloth.geometry.attributes.position;
      const base = cloth.geometry.userData.basePositions as Float32Array;
      for (let i = 0; i < attr.count; i++) {
        const i3 = i * 3;
        const u = (i % 5) / 4;
        attr.setZ(i, (base[i3 + 2] || 0) + Math.sin(this._ambientTime * 2.3 + u * 3.1) * 0.012 * u);
      }
      attr.needsUpdate = true;
    }
  }

  // -------------------------------------------------------------------------
  // 每帧更新
  // -------------------------------------------------------------------------

  update(dt: number): void {
   try {
    this._time += dt;
    const t = this._time;
    this._updateEnvironmentFX(dt);

    // 选中光环旋转 + 脉冲
    if (this._selTorus) {
      this._selTorus.rotation.z = t * 1.15;
      if (this._selTorus2) this._selTorus2.rotation.z = -t * 1.75;
      const p = 0.5 + 0.5 * Math.sin(t * 3.1);
      if (this._selDisc) {
        const s = 0.86 + p * 0.28;
        this._selDisc.scale.set(s, s, 1);
        this._selDisc.material.opacity = 0.16 + p * 0.24;
      }
      if (this._selTicks) {
        for (let i = 0; i < this._selTicks.length; i++) {
          const tick = this._selTicks[i]!;
          const a = (i / 4) * Math.PI * 2 + Math.PI / 4 + t * 0.6;
          const r = 0.56 + p * 0.05;
          tick.position.x = Math.cos(a) * r;
          tick.position.z = Math.sin(a) * r;
          tick.rotation.z = -a + Math.PI / 2;
        }
      }
      // 选中棋子跟随（棋子可能在悬停上浮）
      if (this._selectedMesh && this._selectionNode) {
        this._selectionNode.position.x = this._selectedMesh.position.x;
        this._selectionNode.position.z = this._selectedMesh.position.z;
      }
    }

    // 落点呼吸
    const hints = this.hintGroup.children;
    for (let i = 0; i < hints.length; i++) {
      const n = hints[i]!;
      const ph = n.userData.phase || 0;
      if (n.userData.capture) {
        const s = 1 + 0.09 * Math.sin(t * 5.2 + ph);
        n.scale.set(s, 1, s);
        n.rotation.y = t * 0.55;
      } else {
        const s = 0.84 + 0.2 * (0.5 + 0.5 * Math.sin(t * 3.4 + ph));
        n.scale.set(s, 1, s);
      }
    }

    // 阻挡叉号轻微闪烁
    const blocked = this.blockedGroup.children;
    for (let i = 0; i < blocked.length; i++) {
      const s = 0.92 + 0.08 * Math.sin(t * 2.4 + i);
      blocked[i]!.scale.set(s, 1, s);
    }

    // 上一步终点标记轻微脉冲
    if (this._lastMarkerB) {
      const s = 1 + 0.05 * Math.sin(t * 2.2);
      this._lastMarkerB.scale.set(s, s, 1);
    }

    // 将军脉冲环
    if (this._checkNode) {
      const p = 0.5 + 0.5 * Math.sin(t * 6.0);
      const s = 0.9 + p * 0.35;
      this._checkNode.scale.set(s, 1, s);
      this.matCheck.opacity = 0.35 + p * 0.5;
      if (this._checkedMesh) {
        this._checkNode.position.x = this._checkedMesh.position.x;
        this._checkNode.position.z = this._checkedMesh.position.z;
      }
    }

    // 粒子
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const b = this.bursts[i]!;
      if (b.update(dt)) {
        this.particleGroup.remove(b.points);
        b.dispose();
        this.bursts.splice(i, 1);
      }
    }

    // 涟漪
    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const r = this.ripples[i]!;
      r.t += dt;
      const k = r.t / r.life;
      if (k >= 1) {
        this.rippleGroup.remove(r.mesh);
        r.mat.dispose();
        this.ripples.splice(i, 1);
        continue;
      }
      const s = 0.6 + k * 2.6;
      r.mesh.scale.set(s, s, 1);
      r.mat.opacity = 0.85 * (1 - k) * (1 - k);
    }

    // 地面裂闪
    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const f = this.flashes[i]!;
      if (f.update(dt)) {
        for (let j = 0; j < f.meshes.length; j++) this.flashGroup.remove(f.meshes[j]!);
        f.dispose();
        this.flashes.splice(i, 1);
      }
    }

    // 全屏脉冲
    if (this._flashEl && this._flashDur > 0) {
      this._flashT += dt;
      const k = this._flashT / this._flashDur;
      if (k >= 1) {
        this._flashEl.style.opacity = '0';
        this._flashDur = 0;
      } else {
        // 两次快速脉冲后衰减
        const pulse = Math.abs(Math.sin(k * Math.PI * 2)) * (1 - k);
        this._flashEl.style.opacity = String(this._flashStrength * pulse);
      }
    }

    // 尘土拖尾衰减
    for (let i = this.dustGroup.children.length - 1; i >= 0; i--) {
      const c = this.dustGroup.children[i]!;
      const ud = c.userData;
      ud.t += dt;
      const k = ud.t / ud.life;
      if (k >= 1) {
        this.dustGroup.remove(c);
        if (c.material) c.material.dispose();
        if (c.geometry) c.geometry.dispose();
      } else {
        c.position.x += ud.velX * dt;
        c.position.y += ud.velY * dt;
        c.position.z += ud.velZ * dt;
        // 地面灰尘雾：轻微上扬后靠弱重力回落；life ≤0.25s 内来不及铺成带
        ud.velY -= 0.35 * dt;
        if (c.position.y < 0.010) { c.position.y = 0.010; ud.velY = 0; }
        // 雾边扩散：xz 变大、y 保持扁平；透明度按档位基础值平方衰减（软边，不是实心块）
        const grow = ud.grow != null ? ud.grow : 1.2;
        c.scale.set(1 + k * grow, c.scale.y, 1 + k * grow);
        const baseOp = c.material.userData && c.material.userData.dustBaseOp != null
          ? c.material.userData.dustBaseOp : 0.35;
        c.material.opacity = Math.max(0, baseOp * (1 - k) * (1 - k));
      }
    }

    // 武器拖痕淡出
    for (let i = this.weaponTrailGroup.children.length - 1; i >= 0; i--) {
      const c = this.weaponTrailGroup.children[i]!;
      const ud = c.userData;
      ud.t += dt;
      const k = ud.t / ud.life;
      if (k >= 1) {
        this.weaponTrailGroup.remove(c);
        if (c.material) c.material.dispose();
        if (c.geometry) c.geometry.dispose();
      } else {
        c.material.opacity = Math.max(0, (1 - k) * 0.7);
        c.scale.y += 0.5 * dt;
      }
    }
   } catch (e) {
    if (this._fxUpdateErrs < 5) { this._fxUpdateErrs++; console.error('[RENDER:effects] update 每帧特效更新异常（已跳过本帧）', e); }
   }
  }

  // -------------------------------------------------------------------------
  // 尘土拖尾 / 残影 / 武器拖痕（战斗演出层 VFX）
  // -------------------------------------------------------------------------

  /**
   * 软雾粒子共用的喷发器（用户裁定 2026-12-02：地面灰尘雾，替代方形灰尘墙）。
   * 物理意图：扬尘 ∝ 接地滑移；粒子贴地、软边、低透明度靠数量+扩散成雾，不发光。
   * 🔴 几何：SphereGeometry(size, 8, 6)（原 4×4 分段＝方块，已废）+ 扁平 scale.y 贴地椭圆。
   * 池上限：VFX_INTERVAL.dustPuffCount（200），满则回收最老一片，防止铺墙/泄漏。
   *
   * @param anchor 接地世界坐标（脚/蹄/轮）
   * @param pieceType PT 值 —— 真正消费，按 DUST_PROFILE 选档
   * @param slipAmount 本次滑移量（相对 step 的倍数），仅微调粒子数
   * @param moveDirX/moveDirZ 移动方向单位向量 —— 雾向运动反方向铺展（摩擦拖尾语义）
   */
  private _emitDustPuff(anchor: Vec3Like, pieceType: string, slipAmount: number, moveDirX = 0, moveDirZ = 0): void {
    const p = DUST_PROFILE[pieceType] || DUST_DEFAULT!;
    const cap = VFX_INTERVAL.dustPuffCount;
    // 池上限：满则回收最老一片（护栏，正常由 life 衰减自然释放）
    while (this.dustGroup.children.length >= cap) {
      const oldest = this.dustGroup.children[0]!;
      this.dustGroup.remove(oldest);
      if (oldest.material) oldest.material.dispose();
      if (oldest.geometry) oldest.geometry.dispose();
    }
    // 🔴 单次粒子数硬上限：治本——不因 slipAmount 放大而爆发成墙（守卫 G-DF-9）
    const count = Math.max(1, Math.min(DUST_COUNT_MAX, p.count));
    const colors = [0x8b7d6b, 0xa0907a, 0x756b5a]; // 干土三阶，无发光
    for (let i = 0; i < count; i++) {
      const size = p.size * (0.75 + Math.random() * 0.5);
      const geo = new THREE.SphereGeometry(size, 8, 6); // 🔴 分段 8×6 软雾；旧 4×4 方块已废（负样本守卫令旧字面量 0 命中）
      const mat = new THREE.MeshBasicMaterial({
        color: colors[Math.floor(Math.random() * colors.length)],
        transparent: true,
        opacity: p.opacity,
        depthWrite: false,
        blending: THREE.NormalBlending // 不发光
      });
      mat.userData = { dustBaseOp: p.opacity }; // 供 update 按档位基础透明度衰减，不写死 0.5
      const puff = new THREE.Mesh(geo, mat);
      const hx = (Math.random() - 0.5) * p.spread;
      const hz = (Math.random() - 0.5) * p.spread;
      // 贴地薄层：中心高度 = 垂直半径，保证球底部恰在盘面 y=0（不悬空、不穿模）
      const vRadius = size * p.flatY;
      puff.position.set(
        anchor.x + hx,
        anchor.y + vRadius + 0.002,
        anchor.z + hz
      );
      puff.scale.set(1, p.flatY, 1); // 扁平椭圆，不是球/方块
      puff.userData = {
        // 🔴 life 硬上限钳制（守卫 G-DF-8）：脚下局部快速消散，不沿路径连成带
        life: Math.min(DUST_LIFE_MAX, p.life * (0.9 + Math.random() * 0.2)),
        t: 0,
        // 治本飘散：主要**向上轻微** + **向后**(运动反方向)，横向铺展收窄；下一脚落下前已淡出
        velX: -moveDirX * (0.04 + Math.random() * 0.05) + (Math.random() - 0.5) * 0.04,
        velY: 0.10 + Math.random() * 0.08,
        velZ: -moveDirZ * (0.04 + Math.random() * 0.05) + (Math.random() - 0.5) * 0.04,
        grow: 0.4 + Math.random() * 0.3 // 扩散收窄（旧 1.0–1.8 会把雾撑成墙）
      };
      puff.renderOrder = 2;
      this.dustGroup.add(puff);
    }
  }

  /**
   * 接触点扬尘（M2 真实位移驱动用）：在接地单元世界坐标处按滑移量喷一次软雾。
   * @param anchorWorld 接地世界坐标（footL/footR/horse/轮）
   * @param pieceType PT 值
   * @param slipAmount 本次滑移 / step 的倍数
   */
  spawnContactDust(anchorWorld: Vec3Like, pieceType: string, slipAmount = 1, moveDirX = 0, moveDirZ = 0): void {
    this._emitDustPuff(anchorWorld, pieceType, slipAmount, moveDirX, moveDirZ);
  }

  /**
   * 兼容接口（保留给可能的外部调用者）：单点软雾拖尾。
   * @param position 世界坐标
   * @param side 'r'|'b'（保留签名兼容；尘色不按阵营区分）
   * @param pieceType PT 值 —— 现已真正消费（原实现未用）
   */
  spawnDustTrail(position: Vec3Like, side: string, pieceType: string): void {
    void side;
    this._emitDustPuff(position, pieceType, 1);
  }

  /**
   * 环形沙尘（B 相/象腾空蹬地 + 落地触地，用户 L3 原话「脚下一圈沙尘」；88 §FX / 91 §4）。
   *
   * 🔴 与 spawnContactDust 的区别：后者是单点软雾（位置有 spread 随机散布），
   *    本函数在脚周围**精确圆环**上放点——dirs 个方向均匀分布，半径误差 ≤0.01wu，供 L2 探针断言。
   *    复用同一套软雾几何(8×6)/材质(NormalBlending)/贴地钳制/颜色，不新增 draw call 类型。
   *
   * 关于钳制：DUST_COUNT_MAX=3 / DUST_LIFE_MAX=0.25 是「沿路径连成带」的防墙护栏。
   *    本环是**一次性局部事件**（蹬地/落地各一圈），默认 count=16 分散到 dirs=8 个方向（每向 2 粒），
   *    life=0.32 短于一次腾空拍、且不沿路径累积 ⇒ 不构成墙，故按规格默认值，不套单点钳制。
   *    池上限 VFX_INTERVAL.dustPuffCount 仍生效（满则回收最老）。
   *
   * @param anchor 双脚接地点世界坐标（取 footL/footR 中点或 root 贴地点，y 由函数钳到盘面）
   * @param opts.radius  环半径（wu），默认 0.16（≈56px @ 7格）
   * @param opts.dirs    方向数，默认 8
   * @param opts.life    粒子寿命（秒），默认 0.32
   * @param opts.count   总粒子数，默认 16（均分到 dirs，每向 ≥1）
   * @param opts.size    粒子尺寸，默认取 DUST_PROFILE.B.size
   * @param opts.opacity 基础透明度，默认取 DUST_PROFILE.B.opacity
   * @param opts.colors  可选三阶色板；默认灰褐（B 腾空蹬地等常规扬尘），陨石落地单独传黄沙，互不串色
   * @returns 可测元信息 { count, anchor, radius, colors, positions } —— positions 为各粒子初始世界坐标
   */
  spawnContactRing(anchor: Vec3Like, opts: {
    radius?: number; dirs?: number; life?: number; count?: number; size?: number; opacity?: number; colors?: number[]
  } = {}): { count: number; anchor: { x: number; y: number; z: number }; radius: number; colors: number[]; positions: Array<{ x: number; y: number; z: number }> } {
    const p = DUST_PROFILE.B || DUST_DEFAULT!;
    const radius = opts.radius != null ? opts.radius : 0.16;
    const dirs = Math.max(1, Math.floor(opts.dirs != null ? opts.dirs : 8));
    const life = opts.life != null ? opts.life : 0.32;
    const totalCount = Math.max(dirs, Math.floor(opts.count != null ? opts.count : 16));
    const size = opts.size != null ? opts.size : p.size;
    const opacity = opts.opacity != null ? opts.opacity : p.opacity;
    // 赤土/浅灰（非白块）：默认复用软雾的干土三阶；仅陨石 impact 显式传黄沙色板覆盖
    const colors = opts.colors && opts.colors.length >= 3 ? opts.colors : [0xa0907a, 0x8b7d6b, 0xb0a48c];

    const positions: Array<{ x: number; y: number; z: number }> = [];
    const cap = VFX_INTERVAL.dustPuffCount;
    for (let d = 0; d < dirs; d++) {
      const theta = (d / dirs) * Math.PI * 2;
      const rx = Math.cos(theta), rz = Math.sin(theta);
      // 每方向的粒子数（总量均分，余数给前几向）
      const perDir = Math.floor(totalCount / dirs) + (d < totalCount % dirs ? 1 : 0);
      for (let k = 0; k < perDir; k++) {
        // 池上限护栏：满则回收最老一片（与其他尘一致）
        while (this.dustGroup.children.length >= cap) {
          const oldest = this.dustGroup.children[0]!;
          this.dustGroup.remove(oldest);
          if (oldest.material) oldest.material.dispose();
          if (oldest.geometry) oldest.geometry.dispose();
        }
        // 🔴 精确环点：中心 = anchor + radius*(cosθ,0,sinθ)；同向多粒仅在切向做极小偏移，
        //    保证每方向至少第 1 粒（k=0）严格落在环上（半径误差 = 0），满足 L2 ≤0.01wu 断言。
        const tangential = k === 0 ? 0 : (k % 2 === 0 ? 1 : -1) * 0.012;
        const px = anchor.x + rx * radius - rz * tangential;
        const pz = anchor.z + rz * radius + rx * tangential;
        const s = size * (k === 0 ? 1 : 0.9);
        const geo = new THREE.SphereGeometry(s, 8, 6);
        const mat = new THREE.MeshBasicMaterial({
          color: colors[(d + k) % colors.length],
          transparent: true,
          opacity,
          depthWrite: false,
          blending: THREE.NormalBlending
        });
        mat.userData = { dustBaseOp: opacity };
        const puff = new THREE.Mesh(geo, mat);
        // 贴地：中心高度 = 垂直半径 ⇒ 球底恰在盘面 y=0，不悬空不穿地
        const vRadius = s * p.flatY;
        const py = vRadius + 0.002;
        puff.position.set(px, py, pz); // 忽略 anchor.y：环锚在棋盘盘面
        puff.scale.set(1, p.flatY, 1);
        puff.userData = {
          life: life * (0.9 + Math.random() * 0.2),
          t: 0,
          // 蹬地/触地：主要向外辐射 + 轻微上扬，快速淡出（非沿路径）
          velX: rx * (0.10 + Math.random() * 0.08),
          velY: 0.08 + Math.random() * 0.06,
          velZ: rz * (0.10 + Math.random() * 0.08),
          grow: 0.4 + Math.random() * 0.3
        };
        puff.renderOrder = 2;
        this.dustGroup.add(puff);
        positions.push({ x: px, y: py, z: pz });
      }
    }
    return {
      count: positions.length,
      anchor: { x: anchor.x, y: anchor.y || 0, z: anchor.z },
      radius,
      colors,
      positions
    };
  }

  // ══════════════════════════════════════════════════════════════════════
  // 召唤 / 陨石特效（任务 #148，#137 冻结接口；禁法阵/光柱/符文/白块）
  // 国风语义：K「王命征调」= 甲士自夯土中列阵而起；B「天时借势」= 天外一击。
  // 全部走内置材质 + 程序化几何 + 顶点色，零外部资产（¥0），每类 1 dc。
  // 特效层只读事件与锚点，不写骨骼；两名侍卫错相由 motion 侧调用时机保证。
  // ══════════════════════════════════════════════════════════════════════

  /** 懒创建召唤专用 Group（冲击环/铜圈 telegraph），不改构造函数签名 */
  private _summonRoot(): THREE.Group {
    if (!this._summonGroup) {
      this._summonGroup = new THREE.Group();
      this._summonGroup.name = 'fx-summon';
      this.root.add(this._summonGroup);
    }
    return this._summonGroup;
  }

  /**
   * NaN 锚点防护（team-lead 2026-12-02 要求）：非有限坐标不得进 BufferAttribute（会静默污染整批粒子）。
   * 所有召唤/陨石入口先过此闸；非有限直接拒绝并返回可测的 {count:0, rejected:true} 元信息。
   */
  private _finiteAnchor(...pts: Vec3Like[]): boolean {
    return pts.every((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y != null ? p.y : 0) && Number.isFinite(p.z));
  }

  /** 回收陨石尾焰三层 Points（消散/重开局共用）；返回是否回收了至少一层 */
  private _clearMeteorTrail(): boolean {
    let removed = false;
    for (const key of ['_meteorCore', '_meteorFlame', '_meteorSmoke'] as const) {
      const pts = this[key];
      if (pts) {
        this.particleGroup.remove(pts);
        pts.geometry.dispose(); pts.material.dispose();
        this[key] = null;
        removed = true;
      }
    }
    return removed;
  }

  /**
   * 侍卫破土升起（GUARD_SPAWN_L/R）：尘环 + 竖向上扬尘 + 青铜甲片微光。
   * 🔴 禁法阵/光柱/符文：无地面圆环符纹、无竖直光柱，只有尘与甲片（"甲士自夯土而起"）。
   * @param anchor 侍卫站位世界坐标（motion 由 guard1 / guard2 骨链的 hips 传，y≈0）
   * @param side 'r'|'b'（只影响甲片微光色调，红方偏 chiHong 淡、黑方偏 qingTong）
   * @param phase 错相进度 0..1（motion 对 R 传延迟）；影响扬尘高度/甲片数，制造先后差
   * @returns 元信息 { anchor, side, phase, ringCount, sparkCount }
   */
  spawnSummonRise(anchor: Vec3Like, side: string, phase = 0): { anchor: Vec3Like; side: string; phase: number; ringCount: number; sparkCount: number; rejected?: boolean } {
    if (!this._finiteAnchor(anchor)) return { anchor, side, phase, ringCount: 0, sparkCount: 0, rejected: true };
    const ph = Math.max(0, Math.min(1, phase));
    // ① 破土尘环：复用 spawnContactRing（radius 0.16，8 向），是"蹬土"不是法阵
    const ring = this.spawnContactRing(anchor, { radius: 0.16, dirs: 8, count: 8, life: 0.24 });
    // ② 竖向上扬尘：复用软雾档 B，少量、向上、短命（不沿路径、不成墙）
    const dust = DUST_PROFILE.B || DUST_DEFAULT!;
    const upCount = Math.max(1, Math.round(dust.count * (1 - ph * 0.3))); // 错相：先起者扬得多
    for (let i = 0; i < upCount; i++) {
      while (this.dustGroup.children.length >= VFX_INTERVAL.dustPuffCount) {
        const oldest = this.dustGroup.children[0]!;
        this.dustGroup.remove(oldest);
        if (oldest.material) oldest.material.dispose();
        if (oldest.geometry) oldest.geometry.dispose();
      }
      const s = dust.size * (0.85 + Math.random() * 0.3);
      const geo = new THREE.SphereGeometry(s, 8, 6);
      const mat = new THREE.MeshBasicMaterial({ color: 0xa0907a, transparent: true, opacity: dust.opacity, depthWrite: false, blending: THREE.NormalBlending });
      mat.userData = { dustBaseOp: dust.opacity };
      const puff = new THREE.Mesh(geo, mat);
      puff.position.set(anchor.x + (Math.random() - 0.5) * 0.10, s * dust.flatY + 0.002, anchor.z + (Math.random() - 0.5) * 0.10);
      puff.scale.set(1, dust.flatY, 1);
      puff.userData = { life: Math.min(DUST_LIFE_MAX, 0.24 * (0.9 + Math.random() * 0.2)), t: 0, velX: (Math.random() - 0.5) * 0.04, velY: 0.12 + Math.random() * 0.08, velZ: (Math.random() - 0.5) * 0.04, grow: 0.4 };
      puff.renderOrder = 2;
      this.dustGroup.add(puff);
    }
    // ③ 青铜甲片微光：复用 ParticleBurst，极少量、非白、非血雾
    const chipColor = side === 'r' ? PALETTE.chiHong : PALETTE.qingTong;
    const sparkCount = Math.max(2, Math.round(6 * (1 - ph * 0.3)));
    const spark = new ParticleBurst(
      new THREE.Vector3(anchor.x, anchor.y || 0, anchor.z),
      chipColor,
      { count: sparkCount, life: 0.22, gravity: -3.0, spread: 0.3, power: 0.9, size: 0.045 }
    );
    this.particleGroup.add(spark.points);
    this.bursts.push(spark);
    // 记录事件（供 L2 判错相/池上限；侍卫池 ≤2）
    this._guardEvents.push({ side, phase: ph, t: this._time });
    if (this._guardEvents.length > 2) this._guardEvents.shift();
    return { anchor: { x: anchor.x, y: anchor.y || 0, z: anchor.z }, side, phase: ph, ringCount: ring.count, sparkCount };
  }

  /**
   * 侍卫击杀命中（GUARD_STRIKE_L/R）：复用火花 + 甲片微光，锚在武器尖，不新增血雾。
   * @param anchor 侍卫武器尖世界坐标（fx.guardWeaponTip，motion 由 handR+杆长传）
   * @param side 'r'|'b'
   * @returns { anchor, sparkCount }
   */
  spawnGuardStrike(anchor: Vec3Like, side: string): { anchor: { x: number; y: number; z: number }; sparkCount: number; rejected?: boolean } {
    if (!this._finiteAnchor(anchor)) return { anchor, sparkCount: 0, rejected: true };
    const chipColor = side === 'r' ? PALETTE.chiHong : PALETTE.qingTong;
    const sparkCount = 8;
    const spark = new ParticleBurst(
      new THREE.Vector3(anchor.x, anchor.y || 0, anchor.z),
      chipColor,
      { count: sparkCount, life: 0.20, gravity: -4.0, spread: 0.4, power: 1.2, size: 0.04 }
    );
    this.particleGroup.add(spark.points);
    this.bursts.push(spark);
    return { anchor: { x: anchor.x, y: anchor.y || 0, z: anchor.z }, sparkCount };
  }

  /**
   * 侍卫消散（GUARD_DISSOLVE_L/R）：尘向锚点收束（非外爆），甲片微光渐灭，禁白块淡出。
   * @param anchor 侍卫站位世界坐标
   * @param type 'guard'（保留扩展位；当前只实现 guard 收束）
   * @returns { anchor, count }
   */
  spawnDissolveGather(anchor: Vec3Like, type: string): { anchor: Vec3Like; type: string; count: number; rejected?: boolean } {
    if (!this._finiteAnchor(anchor)) return { anchor, type, count: 0, rejected: true };
    const dust = DUST_PROFILE.B || DUST_DEFAULT!;
    const count = Math.max(2, dust.count);
    for (let i = 0; i < count; i++) {
      while (this.dustGroup.children.length >= VFX_INTERVAL.dustPuffCount) {
        const oldest = this.dustGroup.children[0]!;
        this.dustGroup.remove(oldest);
        if (oldest.material) oldest.material.dispose();
        if (oldest.geometry) oldest.geometry.dispose();
      }
      // 从环上稍远处起步，vel 指向锚点（收束语义，与破土外扩相反）
      const a = (i / count) * Math.PI * 2;
      const r = 0.14;
      const sx = anchor.x + Math.cos(a) * r, sz = anchor.z + Math.sin(a) * r;
      const s = dust.size * 0.8;
      const geo = new THREE.SphereGeometry(s, 8, 6);
      const mat = new THREE.MeshBasicMaterial({ color: 0x9a8358, transparent: true, opacity: dust.opacity, depthWrite: false, blending: THREE.NormalBlending });
      mat.userData = { dustBaseOp: dust.opacity };
      const puff = new THREE.Mesh(geo, mat);
      puff.position.set(sx, s * dust.flatY + 0.002, sz);
      puff.scale.set(1, dust.flatY, 1);
      puff.userData = {
        life: Math.min(DUST_LIFE_MAX, 0.22), t: 0,
        velX: (anchor.x - sx) * 2.2, velY: -0.01, velZ: (anchor.z - sz) * 2.2, // 向锚点收束
        grow: -0.2 // 收束时略缩小
      };
      puff.renderOrder = 2;
      this.dustGroup.add(puff);
    }
    return { anchor: { x: anchor.x, y: anchor.y || 0, z: anchor.z }, type, count };
  }

  /**
   * 陨石落点测算标记（METEOR_TELEGRAPH）：铜圈朱色地标（64tri telegraph，🔴非符文法阵）。
   * @returns { anchor, tri }
   */
  spawnMeteorTelegraph(anchor: Vec3Like): { anchor: { x: number; y: number; z: number }; tri: number; rejected?: boolean } {
    if (!this._finiteAnchor(anchor)) return { anchor, tri: 0, rejected: true };
    const root = this._summonRoot();
    if (this._meteorMarker) { root.remove(this._meteorMarker); this._meteorMarker.geometry.dispose(); this._meteorMarker.material.dispose(); }
    // 64tri 量级：RingGeometry(0.28,0.34,32) = 32*2=64 tri；铜圈朱色地标，非符文
    const geo = new THREE.RingGeometry(0.28, 0.34, 32);
    const mat = new THREE.MeshBasicMaterial({ color: PALETTE.chiHong, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide, blending: THREE.NormalBlending });
    const ring = new THREE.Mesh(geo, mat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(anchor.x, 0.018, anchor.z); // 落点格 y=0，贴盘面
    ring.renderOrder = 4;
    root.add(ring);
    this._meteorMarker = ring;
    return { anchor: { x: anchor.x, y: anchor.y || 0, z: anchor.z }, tri: 64 };
  }

  /**
   * 陨石真尾焰三层（METEOR_FLIGHT，93 §1.2）：亮核8 + 焰尾24 + 烟尾12，各池上限1、复用、逐帧改写。
   * 🔴 随坠落方向拉长：亮核在最前(t 处)，焰尾/烟尾按**实际轨迹长度比例**后拖；45° 入射轨迹长
   *    ≈√2×(2.22−0.05)=3.07wu ⇒ 焰尾 0.15–0.75wu、烟尾 0.34–1.10wu（旧近垂直轨迹仅 0.45/0.70，读不出燃烧）。
   * 🔴 尾烟=中性灰（R≈G≈B）；黄沙只属于落地尘环，不混到空中尾烟。
   * ¥0：焰尾径向渐变用 CanvasTexture 程序化生成（无 document 的 Node 探针降级为纯色，不影响行为）。
   * 三层各 1 draw call（Points），不新增 dc 类别；Additive 亮核/焰尾、Normal 烟尾（余烟不加色）。
   * @param from 起点世界坐标（高空起坠点）
   * @param to 落点世界坐标（y≈0.05）
   * @param t 飞行进度 0..1
   * @returns { from, to, t, poolSize, layers } —— layers 给出三层点数/混合/尾长供探针断言
   */
  spawnMeteorTrail(from: Vec3Like, to: Vec3Like, t: number): {
    from: Vec3Like; to: Vec3Like; t: number; poolSize: number; rejected?: boolean;
    layers: Array<{ name: string; points: number; blending: string; size: number; renderOrder: number; tail: number }>
  } {
    // 🔴 用户 2026-12-10 L3「尾焰太小，应和陨石尺寸对等」：焰尾 flame 直径 = 陨石主岩直径
    //    (procRig.ts buildMeteor: 0.110 × METEOR_SCALE(2) × 2 = 0.44 wu)。三层保 亮核<焰尾<烟尾 层次：
    //    core 亮核最小最亮、smoke 烟尾最大最淡。TAIL_SIZE 为单一真相源：元信息返回与三处 PointsMaterial 共用，
    //    避免"size 返回一套、渲染另一套"的漂移（旧代码三处各自硬编码 .20/.30/.32）。
    const TAIL_SIZE = { core: 0.30, flame: 0.44, smoke: 0.52 };  // flame = 陨石直径 0.44（对等）
    const LAYERS = [
      { name: 'core',  N: 8,  color: 0xffd9a0, size: TAIL_SIZE.core,  blending: 'additive', order: 5 },
      { name: 'flame', N: 24, color: 0xff6a1e, size: TAIL_SIZE.flame, blending: 'additive', order: 4 },
      { name: 'smoke', N: 12, color: 0x8a8a8a, size: TAIL_SIZE.smoke, blending: 'normal',   order: 3 }
    ];
    // 尾长按实际轨迹长度派生：45° 轨迹 flame 0.245×3.07≈0.75wu、smoke 0.36×3.07≈1.10wu
    const TAIL_RATIO = { flameHead: 0.05, flameTail: 0.245, smokeHead: 0.11, smokeTail: 0.36 };
    if (!this._finiteAnchor(from, to) || !Number.isFinite(t)) {
      return { from, to, t, poolSize: 0, rejected: true, layers: LAYERS.map((l) => ({ name: l.name, points: 0, blending: l.blending, size: l.size, renderOrder: l.order, tail: 0 })) };
    }
    // 坠落方向单位向量（用于把尾焰沿轨迹拉长）
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    // 🔴 2026-12-09 修「双退」bug：不再用单位向量二次回退（旧式与 u=t−back/len 相加退 2×back，
    //    烟尾被拖出起点、弹体邻域反而空 —— 用户「尾焰没做出来」的根因）。方向由 (to−from) 插值承担。
    const flameHead = TAIL_RATIO.flameHead * len, flameTail = TAIL_RATIO.flameTail * len;
    const smokeHead = TAIL_RATIO.smokeHead * len, smokeTail = TAIL_RATIO.smokeTail * len;

    // 🔴 三层各自显式 new THREE.Points（G-X3 门禁静态数字面量 ≥3；也是每层参数独立的面板式配置入口）。
    //    池上限各 1：if(!pts) 才创建，之后逐帧改写 position，不新建对象/不增 dc。
    //    焰尾的 CanvasTexture 懒创建（¥0 程序化渐变；无 document 的 Node 探针降级纯色）。
    const writeLayer = (pts: THREE.Points, N: number, head: number, tail: number, jitter: number) => {
      const pos = pts.geometry.attributes.position.array as Float32Array;
      for (let i = 0; i < N; i++) {
        const i3 = i * 3;
        const back = head + (tail - head) * (i / Math.max(1, N - 1)); // 从弹体往回退的距离(wu)
        const u = Math.max(0, t - back / len);  // 仅退一次；clamp 防飞行早期穿出起点
        pos[i3]     = from.x + (to.x - from.x) * u + (Math.random() - 0.5) * jitter;
        pos[i3 + 1] = from.y + (to.y - from.y) * u + (Math.random() - 0.5) * jitter;
        pos[i3 + 2] = from.z + (to.z - from.z) * u + (Math.random() - 0.5) * jitter;
      }
      pts.geometry.attributes.position.needsUpdate = true;
    };

    // ① 亮核：8 点 Additive 暖白→橙，在弹体最前
    if (!this._meteorCore) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(8 * 3), 3));
      const m = new THREE.PointsMaterial({ color: 0xffd9a0, size: TAIL_SIZE.core, transparent: true, opacity: 0.95, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true });
      this._meteorCore = new THREE.Points(g, m);
      this._meteorCore.frustumCulled = false; this._meteorCore.renderOrder = 5;
      this.particleGroup.add(this._meteorCore);
    }
    writeLayer(this._meteorCore, 8, 0.00, 0.00, 0.006);

    // ② 焰尾：24 点 Additive 橙→红→透明渐变，沿 45° 轨迹拖在核后 0.15–0.75wu
    if (!this._meteorFlame) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(24 * 3), 3));
      // 🔴 2026-12-10 L3「还是没有尾焰」真根因：材质用 CanvasTexture 径向渐变（中心亮/边缘全透明），
      //    但几何只有 position 没有 uv ⇒ WebGL 默认 uv=(0,0) 采样到渐变边缘 alpha=0 ⇒ 24 粒子全透明。
      //    Node 门禁无 document 走「纯色降级」分支（无 map），永远测不到这条实机专属路径。
      //    修法：补 uv 全部指向纹理中心 (0.5,0.5)=alpha≈253，径向渐变天然形成柔边火焰点。
      const flameUv = new Float32Array(24 * 2);
      for (let i = 0; i < 24; i++) { flameUv[i * 2] = 0.5; flameUv[i * 2 + 1] = 0.5; }
      g.setAttribute('uv', new THREE.BufferAttribute(flameUv, 2));
      const matOpts: Record<string, any> = { color: 0xff6a1e, size: TAIL_SIZE.flame, transparent: true, opacity: 0.95, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true };
      if (typeof document !== 'undefined') { // ¥0 径向渐变；无 document 探针降级纯色
        if (!this._meteorFlameTex) {
          const cv = document.createElement('canvas'); cv.width = cv.height = 64;
          const ctx = cv.getContext('2d')!;
          const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
          grad.addColorStop(0, 'rgba(255,220,150,1)');
          grad.addColorStop(0.4, 'rgba(255,106,30,0.85)');
          grad.addColorStop(1, 'rgba(139,26,10,0)');
          ctx.fillStyle = grad; ctx.fillRect(0, 0, 64, 64);
          this._meteorFlameTex = new THREE.CanvasTexture(cv);
        }
        matOpts.map = this._meteorFlameTex;
      }
      const m = new THREE.PointsMaterial(matOpts);
      this._meteorFlame = new THREE.Points(g, m);
      this._meteorFlame.frustumCulled = false; this._meteorFlame.renderOrder = 4;
      this.particleGroup.add(this._meteorFlame);
    }
    writeLayer(this._meteorFlame, 24, flameHead, flameTail, 0.02);

    // ③ 烟尾：12 点 Normal 中性灰余烟，拖在焰后 0.34–1.10wu（不加色，否则烟会发光失真）
    if (!this._meteorSmoke) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12 * 3), 3));
      const m = new THREE.PointsMaterial({ color: 0x8a8a8a, size: TAIL_SIZE.smoke, transparent: true, opacity: 0.45, depthWrite: false, blending: THREE.NormalBlending, sizeAttenuation: true });
      this._meteorSmoke = new THREE.Points(g, m);
      this._meteorSmoke.frustumCulled = false; this._meteorSmoke.renderOrder = 3;
      this.particleGroup.add(this._meteorSmoke);
    }
    writeLayer(this._meteorSmoke, 12, smokeHead, smokeTail, 0.045);
    return {
      from: { x: from.x, y: from.y, z: from.z }, to: { x: to.x, y: to.y, z: to.z }, t, poolSize: 1,
      layers: LAYERS.map((l, i) => ({
        name: l.name, points: l.N, blending: l.blending, size: l.size, renderOrder: l.order,
        tail: i === 1 ? flameTail : i === 2 ? smokeTail : 0
      }))
    };
  }

  /**
   * 陨石命中冲击（METEOR_IMPACT）：冲击环64tri + 火花 + 石屑 + 赤红甲片（替代血雾）+ 尘环 + 委托震屏。
   * 🔴 与 T_ZERO 同帧（由 motion 侧在命中帧调用本函数 + hitstop）；国风无血，甲片取 chiHong+qingTong。
   * @param anchor 落点世界坐标（y=0）
   * @param level 'L2'|'L3'|'L4'|'L5'（分级粒子数）
   * @returns { anchor, level, ringTri, sparkCount, dustCount }
   */
  spawnMeteorImpact(anchor: Vec3Like, level: string): { anchor: { x: number; y: number; z: number }; level: string; ringTri: number; sparkCount: number; dustCount: number; rejected?: boolean } {
    if (!this._finiteAnchor(anchor)) return { anchor, level, ringTri: 0, sparkCount: 0, dustCount: 0, rejected: true };
    const lv = ['L2', 'L3', 'L4', 'L5'].includes(level) ? level : 'L4';
    const scale = { L2: 0.6, L3: 0.8, L4: 1.0, L5: 1.3 }[lv] || 1.0;
    const sparkCount = Math.round(18 * scale);
    const chipCount = Math.round(10 * scale);
    // ① 冲击环 64tri（复用 spawnGroundFlash 的 disc+ring，自动衰减）
    this.spawnGroundFlash(anchor, { color: PALETTE.liuJinLight, life: 0.34 });
    // ② 火花（鎏金）
    const spark = new ParticleBurst(new THREE.Vector3(anchor.x, anchor.y || 0, anchor.z), PALETTE.liuJinLight,
      { count: sparkCount, life: 0.26, gravity: -6.0, spread: 0.9, power: 2.2, size: 0.05 });
    this.particleGroup.add(spark.points); this.bursts.push(spark);
    // ③ 石屑（青铜灰，程序化点，带重力）+ ④ 赤红甲片（chiHong+qingTong，替代血雾，非纯红血）
    const chip = new ParticleBurst(new THREE.Vector3(anchor.x, anchor.y || 0, anchor.z), PALETTE.chiHong,
      { count: chipCount, life: 0.32, gravity: -7.0, spread: 0.7, power: 1.8, size: 0.04 });
    this.particleGroup.add(chip.points); this.bursts.push(chip);
    // ⑤ 尘环（复用 spawnContactRing，落点触地扬尘）：仅此处传黄沙三阶，B 腾空蹬地等其他调用仍灰褐
    const ring = this.spawnContactRing(anchor, {
      radius: 0.22, dirs: 8, count: 8, life: 0.26,
      colors: [0xd8b45a, 0xc9a03c, 0xe0c070]
    });
    // ⑥ 震屏委托 SceneSystem（不写骨骼、不改 hitstop）
    this.screenShake(0.10 * scale, 0.26);
    return { anchor: { x: anchor.x, y: anchor.y || 0, z: anchor.z }, level: lv, ringTri: 64, sparkCount, dustCount: ring.count };
  }

  /**
   * 陨石消散（METEOR_DISSOLVE）：尘柱缓升渐散 + 石屑落地静止（不淡出）+ 移除铜圈标记 + 移除拖尾。
   * 🔴 2026-12-02 补：拖尾 Points 是懒创建常驻对象（池上限1复用），原先只在 clearAll 清 ⇒
   *    陨石消散后 12 个拖尾点会残留在落点直到重开局。此处配对移除（与铜圈一起）。
   * @returns { anchor, count, markerRemoved, trailRemoved }
   */
  spawnMeteorDissolve(anchor: Vec3Like): { anchor: { x: number; y: number; z: number }; count: number; markerRemoved: boolean; trailRemoved: boolean; rejected?: boolean } {
    if (!this._finiteAnchor(anchor)) return { anchor, count: 0, markerRemoved: false, trailRemoved: false, rejected: true };
    const dust = DUST_PROFILE.C || DUST_DEFAULT!;
    const count = Math.max(2, dust.count);
    for (let i = 0; i < count; i++) {
      const s = dust.size * (0.8 + Math.random() * 0.4);
      const geo = new THREE.SphereGeometry(s, 8, 6);
      const mat = new THREE.MeshBasicMaterial({ color: 0xa0907a, transparent: true, opacity: dust.opacity, depthWrite: false, blending: THREE.NormalBlending });
      mat.userData = { dustBaseOp: dust.opacity };
      const puff = new THREE.Mesh(geo, mat);
      puff.position.set(anchor.x + (Math.random() - 0.5) * 0.16, s * dust.flatY + 0.002, anchor.z + (Math.random() - 0.5) * 0.16);
      puff.scale.set(1, dust.flatY, 1);
      // 缓升渐散：life 用 DUST_LIFE_MAX 上限（虽然柱比短尘久，仍不越防墙红线）
      puff.userData = { life: DUST_LIFE_MAX, t: 0, velX: (Math.random() - 0.5) * 0.05, velY: 0.08 + Math.random() * 0.06, velZ: (Math.random() - 0.5) * 0.05, grow: 0.5 };
      puff.renderOrder = 2;
      this.dustGroup.add(puff);
    }
    let markerRemoved = false;
    if (this._meteorMarker) {
      this._summonRoot().remove(this._meteorMarker);
      this._meteorMarker.geometry.dispose(); this._meteorMarker.material.dispose();
      this._meteorMarker = null; markerRemoved = true;
    }
    // 尾焰三层配对移除：避免亮核/焰尾/烟尾残留落点（下次 FLIGHT 会重新懒创建三层）
    const trailRemoved = this._clearMeteorTrail();
    return { anchor: { x: anchor.x, y: anchor.y || 0, z: anchor.z }, count, markerRemoved, trailRemoved };
  }

  /**
   * 武器拖痕：A2 命中帧生成短线/弧线拖痕
   * @param {THREE.Object3D} mesh  棋子根 Group
   * @param {string} type  PT 值
   */
  spawnWeaponTrail(mesh: THREE.Object3D | null, type: string): void {
    if (!mesh) return;
    const count = 3;
    const color = 0xff3322; // 赤红拖痕
    for (let i = 0; i < count; i++) {
      const geo = new THREE.PlaneGeometry(0.12, 0.35 - i * 0.08);
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.7 - i * 0.2,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending
      });
      const trail = new THREE.Mesh(geo, mat);
      trail.position.copy(mesh.position);
      trail.position.y += 0.3 + i * 0.15;
      trail.position.x += (Math.random() - 0.5) * 0.4;
      trail.position.z += (Math.random() - 0.5) * 0.4;
      trail.rotation.z = (Math.random() - 0.5) * 1.2;
      trail.rotation.y = (Math.random() - 0.5) * 1.2;
      trail.renderOrder = 9;
      trail.userData = { life: 0.28 + Math.random() * 0.06, t: 0 };
      this.weaponTrailGroup.add(trail);
    }
  }

  // -------------------------------------------------------------------------
  // 清理
  // -------------------------------------------------------------------------

  /** 重开局：清掉所有瞬态效果 */
  clearAll(): void {
    this.clearAllHints();
    this.clearLastMoveMarker();
    this.setCheckedKing(null);
    this.clearBattleBanners();
    for (const b of this.bursts) { this.particleGroup.remove(b.points); b.dispose(); }
    this.bursts.length = 0;
    for (const r of this.ripples) { this.rippleGroup.remove(r.mesh); r.mat.dispose(); }
    this.ripples.length = 0;
    if (this._flashEl) { this._flashEl.style.opacity = '0'; this._flashDur = 0; }
    // 清理尘土/武器拖痕（残影白平面已彻底移除——那是 L3 判定 FAIL 的雾墙）
    disposeChildren(this.dustGroup, true);
    disposeChildren(this.weaponTrailGroup, true);
    // 召唤/陨石特效池状态复位（任务 #148/#160）：尾焰三层 Points 必须解引用，
    // 否则下次 spawnMeteorTrail 复用已移除对象；铜圈标记移除；侍卫事件计数清零。
    this._clearMeteorTrail();
    if (this._meteorMarker && this._summonGroup) {
      this._summonGroup.remove(this._meteorMarker);
      this._meteorMarker.geometry.dispose(); this._meteorMarker.material.dispose();
      this._meteorMarker = null;
    }
    this._guardEvents.length = 0;
  }

  dispose(): void {
    this.clearAll();
    if (this._ambientMotes) {
      this._ambientMotes.geometry.dispose();
      this._ambientMotes.material.dispose();
      this._ambientMotes = null;
    }
    for (const o of (this._ambientGroup?.children || []) as THREE.Mesh[]) {
      if (o.isPoints) continue;
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    }
    this._ambientGroup = null;
    this._routBannerGroup = null;
    for (const m of this._materials) m.dispose();
    this._materials.length = 0;
    if (this._meteorFlameTex) { this._meteorFlameTex.dispose(); this._meteorFlameTex = null; }
    for (const k of Object.keys(GEO)) { GEO[k]!.dispose(); delete GEO[k]; }
    if (this.root.parent) this.root.parent.remove(this.root);
  }
}

/**
 * 移除并释放某个 Group 的所有子节点
 * @param {THREE.Object3D} group
 * @param {boolean} disposeGeometry 是否释放几何体（共享几何体不要释放）
 */
function disposeChildren(group: THREE.Object3D, disposeGeometry: boolean): void {
  for (let i = group.children.length - 1; i >= 0; i--) {
    const c = group.children[i]!;
    group.remove(c);
    c.traverse((o: THREE.Object3D) => {
      if (!o.isMesh) return;
      const m = o as THREE.Mesh;
      if (disposeGeometry && m.geometry && !isSharedGeometry(m.geometry)) m.geometry.dispose();
    });
  }
}

function isSharedGeometry(g: THREE.BufferGeometry): boolean {
  for (const k of Object.keys(GEO)) if (GEO[k] === g) return true;
  return false;
}

export function createEffects(sceneSys: SceneSystem): Effects { return new Effects(sceneSys); }

export default Effects;
