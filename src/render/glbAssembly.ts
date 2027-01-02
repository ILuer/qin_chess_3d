/**
 * glbAssembly.ts —— GLB 资产装配路径（P4-WIRE-02）
 *
 * 设计依据：docs/fight/68-L1垂直切片报告.md §10.5（接线落点建议）
 *
 * 为什么**不并入** `pieceFactory.ts` 的模板缓存：
 *   1) 缓存键语义不同 —— 程序化按 `(type,side,lodLevel)` 缓存 **Group**；
 *      GLB 是 `SkinnedMesh`+`Skeleton`，**必须 `SkeletonUtils.clone`** 才能得到独立骨架，
 *      否则 32 枚棋共享一套骨（一动全动）。
 *   2) 生命周期不同 —— GLB 的 geometry/material 由 loader 持有，`Skeleton` 按实例 clone；
 *      与 `pieceFactory` 的「引用计数 + 模板几何收口」契约不兼容。
 *   3) 降级路径不同 —— 程序化永不失败；GLB 会因 404/解析/版本失败，需独立三级降级。
 *
 * 三级降级（**绝不向主循环抛错**）：
 *   ① GLB 已就绪 → 返回 GLB 装配 Group
 *   ② GLB 未就绪 / 加载失败 / 结构异常 → 返回 `null`，调用方回退程序化
 *   ③ 运行时 clone 异常 → 内部 catch 后返回 `null`，同样回退程序化
 *
 * loader 来源：**必须是 `vendor/`**（build.mjs 的 `threeVendorPlugin` 已把
 * `three/addons/*` 映射到 `vendor/three-r185/addons/*`）。**不得引入 node_modules three。**
 */

import * as THREE from 'three';

/**
 * 🔴 为什么用**动态 import** 而不是静态 import：
 * `GLTFLoader` 未压缩 115 KB。若静态 import，即使 `?glb=1` 未开启，它也会被 esbuild
 * 打进 `dist/main.js` 主包 ⇒ 全体用户为默认关闭的特性付流量（本项目曾因 2.5 MB
 * sourcemap 外泄专门关掉 sourcemap，对包体敏感）。
 * 改为动态 import 后：esbuild 切出**独立 chunk**，仅 `?glb=1` 时按需下载；
 * 默认路径 **零字节增量、零请求**。
 */
type GLTFLoaderCtor = new () => import('three/addons/loaders/GLTFLoader.js').GLTFLoader;
type SkeletonCloneFn = (source: THREE.Object3D) => THREE.Object3D;
let _GLTFLoader: GLTFLoaderCtor | null = null;
let _skeletonClone: SkeletonCloneFn | null = null;

async function loadLoaderModules(): Promise<boolean> {
  if (_GLTFLoader && _skeletonClone) return true;
  try {
    const [m1, m2] = await Promise.all([
      import('three/addons/loaders/GLTFLoader.js'),
      import('three/addons/utils/SkeletonUtils.js')
    ]);
    _GLTFLoader = m1.GLTFLoader;
    _skeletonClone = m2.clone;
    return !!(_GLTFLoader && _skeletonClone);
  } catch (e) {
    console.warn('[RENDER:glb] loader 动态加载失败，回退程序化', e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

/** GLB 资产的运行时路径（相对站点根，与 assets/audio/** 同口径）。 */
export const GLB_PIECE_URL = 'assets/models/L1_slice.glb';

/**
 * 开关：默认**关闭**。`?glb=1`（或 `&glb=1`）开启。
 * 关闭时 `createGlbPieceMesh` 恒返回 null ⇒ 调用方 100% 走程序化，零回归。
 */
export function glbAssemblyEnabled(): boolean {
  try {
    return /[?&]glb=1\b/.test(window.location.search);
  } catch (e) {
    return false;
  }
}

/** 哪些棋子类型允许走 GLB（本轮只有一件人形基础甲，先只接 P，避免污染其它兵种外观）。 */
const GLB_TYPES = new Set(['P']);

// ---------------------------------------------------------------------------
// 缓存：Map<'type:side:lod', GLTF>
// ---------------------------------------------------------------------------

interface GlbTemplate {
  /** 已装配好的模板场景（**只读**，每实例必须 clone） */
  scene: THREE.Object3D;
  /** 源高度（world units），用于归一到 PIECE_TOP_Y */
  height: number;
  minY: number;
  /** 体心 XZ 偏移，用于把模型对齐到棋子原点 */
  cx: number;
  cz: number;
}

const _cache = new Map<string, GlbTemplate | null>();
const _pending = new Map<string, Promise<GlbTemplate | null>>();
let _loadAttempted = 0;
let _loadOk = 0;
let _loader: import('three/addons/loaders/GLTFLoader.js').GLTFLoader | null = null;

function cacheKey(type: string, side: string, lod: number): string {
  return type + ':' + side + ':' + (lod >= 1 ? 1 : 0);
}

function getLoader(): import('three/addons/loaders/GLTFLoader.js').GLTFLoader {
  if (!_loader) _loader = new _GLTFLoader!();   // loadLoaderModules 成功后才会调用
  return _loader;
}

/** 计算模板的包围盒元数据（用于缩放/居中）。 */
function measureTemplate(scene: THREE.Object3D): GlbTemplate {
  const box = new THREE.Box3().setFromObject(scene);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);
  return {
    scene,
    height: Math.max(1e-6, size.y),
    minY: box.min.y,
    cx: center.x,
    cz: center.z
  };
}

/**
 * 预加载一个模板（幂等）。失败返回 null，**不抛错**。
 * 同一 key 只会真正发起一次网络请求（Map 缓存 Promise）。
 */
export function preloadGlbTemplate(type: string, side: string, lod: number = 0): Promise<GlbTemplate | null> {
  const key = cacheKey(type, side, lod);
  const hit = _cache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const inflight = _pending.get(key);
  if (inflight) return inflight;

  _loadAttempted++;
  const p = new Promise<GlbTemplate | null>((resolve) => {
    loadLoaderModules().then((ok) => {
      if (!ok) { _cache.set(key, null); resolve(null); return; }
      try {
        getLoader().load(
          GLB_PIECE_URL,
          (gltf) => {
            try {
              const tpl = measureTemplate(gltf.scene);
              _cache.set(key, tpl);
              _loadOk++;
              console.info('[RENDER:glb] 模板加载完成', {
                url: GLB_PIECE_URL, height: +tpl.height.toFixed(4),
                meshes: countSkinned(gltf.scene)
              });
              resolve(tpl);
            } catch (e) {
              console.warn('[RENDER:glb] 模板解析/测量失败，回退程序化', e);
              _cache.set(key, null);
              resolve(null);
            }
          },
          undefined,
          (err) => {
            console.warn('[RENDER:glb] 加载失败，回退程序化', {
              url: GLB_PIECE_URL, message: err && ((err as { message?: string }).message || String(err))
            });
            _cache.set(key, null);
            resolve(null);
          }
        );
      } catch (e) {
        console.warn('[RENDER:glb] loader.load 抛错，回退程序化', e);
        _cache.set(key, null);
        resolve(null);
      }
    });
  }).then((r) => { _pending.delete(key); return r; });

  _pending.set(key, p);
  return p;
}

/** 预加载本轮接线的全部 (type,side) 组合。返回成功数量。 */
export async function preloadGlbPieces(sides: string[] = ['r', 'b']): Promise<number> {
  const jobs: Array<Promise<GlbTemplate | null>> = [];
  for (const t of GLB_TYPES) for (const s of sides) jobs.push(preloadGlbTemplate(t, s, 0));
  const rs = await Promise.all(jobs);
  return rs.filter(Boolean).length;
}

/** 同步查询模板是否已就绪（不触发加载）。 */
export function getGlbTemplate(type: string, side: string, lod: number = 0): GlbTemplate | null {
  return _cache.get(cacheKey(type, side, lod)) || null;
}

function countSkinned(scene: THREE.Object3D): number {
  let n = 0;
  scene.traverse((o: THREE.Object3D) => { if (o.isSkinnedMesh) n++; });
  return n;
}

// ---------------------------------------------------------------------------
// 骨骼 → 子组映射（让现有 animator.tickIdle 能驱动真实骨骼形变）
// ---------------------------------------------------------------------------

/**
 * 把 GLB 的骨映射成 `pieceFactory` 契约里的 `subGroups` 名，
 * 使**现有 animator.tickIdle 无需任何改动**即可驱动骨骼旋转 ⇒ 真实蒙皮形变。
 *
 * 🔴 关键坑（实测踩到）：`animator._writeChannel` 是**绝对赋值**
 *    `sub.rotation[axis] = value`（程序化子组初始 rotation 恒 0，故绝对值=增量）。
 *    但 GLB 骨骼有**烘焙的非零 rest rotation**（本资产 RIG21 自带 Y=1.571，腿部骨
 *    rest 亦非 0）⇒ 直接把 Bone 当子组传进去，待机写入会把 rest 覆盖成 0.08 这类
 *    小值，**腿部被甩到朝上**（实测 hips.y=0.338 而 foot_L.y=0.582，倒置）。
 *    解法：包一层**代理对象**，其 `rotation[axis]` 的 setter 写入
 *    `bone.rotation[axis] = rest[axis] + value`（相对 rest 的增量），
 *    getter 回读 `当前 - rest`。这样对 animator 完全透明，且保住 rest 姿态。
 */
const BONE_SUBGROUP_MAP: Record<string, string> = {
  armL: 'upperarm_L',
  armR: 'upperarm_R',
  body: 'chest',
  legL: 'thigh_L',
  legR: 'thigh_R'
};

/** 骨代理：rotation[axis] 读写相对 rest 的增量；animator 把它当普通子组驱动 */
export interface BoneProxy {
  rotation: Record<'x' | 'y' | 'z', number>;
  bone: THREE.Bone;
  name: string;
  isBoneProxy: true;
}
function makeBoneProxy(bone: THREE.Bone): BoneProxy {
  const rest = { x: bone.rotation.x, y: bone.rotation.y, z: bone.rotation.z };
  const rotation = {} as Record<'x' | 'y' | 'z', number>;
  for (const axis of ['x', 'y', 'z'] as const) {
    Object.defineProperty(rotation, axis, {
      enumerable: true,
      get() { return bone.rotation[axis] - rest[axis]; },
      set(v: number) { bone.rotation[axis] = rest[axis] + (Number(v) || 0); }
    });
  }
  return { rotation, bone, name: bone.name, isBoneProxy: true };
}

function buildBoneSubGroups(root: THREE.Object3D): Record<string, BoneProxy> {
  const out: Record<string, BoneProxy> = {};
  const byName = new Map<string, THREE.Bone>();
  root.traverse((o: THREE.Object3D) => { if (o.isBone) byName.set(o.name, o as THREE.Bone); });
  for (const sub in BONE_SUBGROUP_MAP) {
    const bone = byName.get(BONE_SUBGROUP_MAP[sub]!);
    if (bone) out[sub] = makeBoneProxy(bone);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 装配工厂（与 createPieceMesh 签名兼容）
// ---------------------------------------------------------------------------

export interface GlbPieceOpts {
  lodLevel?: number;
  /** 目标高度（一般传 PIECE_TOP_Y[type]）；缺省按模板原始高度。 */
  targetHeight?: number;
  /** 该兵种的显示字形（契约字段，GLB 路径下无 glyph 几何，仅透传） */
  glyph?: string;
  /** topY 契约值 */
  topY?: number;
}

/**
 * 尝试创建一个 **GLB 驱动**的棋子 Group。
 * 与 `createPieceMesh(type, side, opts?)` **签名兼容**；返回 `null` 表示应回退程序化。
 *
 * 结构性契约（与程序化路径对齐，供 runtime 既有代码无感消费）：
 *   root > orient > idleGroup > [GLB 场景]
 *   userData: pieceType / pieceSide / lodLevel / glyph / topY /
 *             _orient / _idleGroup / subGroups（骨映射）/ baseMesh=null / dispose()
 */
export function createGlbPieceMesh(type: string, side: string, opts: GlbPieceOpts = {}): THREE.Group | null {
  try {
    if (!glbAssemblyEnabled()) return null;              // 开关关闭 → 完全走程序化
    if (!GLB_TYPES.has(type)) return null;               // 本轮只接 P
    const lod = (opts.lodLevel || 0) >= 1 ? 1 : 0;
    const tpl = getGlbTemplate(type, side, lod);
    if (!tpl) return null;                               // 未就绪/失败 → 回退程序化

    // ---- 骨架必须 clone：这是唯一能拿到独立骨架的路径 ----
    if (typeof _skeletonClone !== 'function') return null;   // loader 模块未就绪 → 回退程序化
    const content = _skeletonClone(tpl.scene);

    // ---- 层级：root > orient > idleGroup > content ----
    const root = new THREE.Group();
    const orient = new THREE.Group(); orient.name = 'orient';
    const idleGroup = new THREE.Group(); idleGroup.name = 'idleGroup';

    // 缩放：归一化到目标高度，并把脚底对齐 y=0、XZ 居中
    const targetH = opts.targetHeight && opts.targetHeight > 0 ? opts.targetHeight : tpl.height;
    const k = targetH / tpl.height;
    content.scale.setScalar(k);
    content.position.set(-tpl.cx * k, -tpl.minY * k, -tpl.cz * k);

    // 阵营朝向：红方朝 -Z；黑方绕 Y 转 180°（与程序化路径同语义）
    if (side === 'b') orient.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);

    idleGroup.add(content);
    orient.add(idleGroup);
    root.add(orient);

    // 阴影：与程序化契约一致（棋子投影、不接收）
    content.traverse((o: THREE.Object3D) => {
      if (o.isMesh) { o.castShadow = true; o.receiveShadow = false; }
      // 蒙皮网格的包围盒会随骨变形失效 → 关掉视锥剔除，避免"走子时整枚消失"
      if (o.isSkinnedMesh) o.frustumCulled = false;
    });

    const lodKey = lod > 0 ? type + side + ':lod1' : type + side;
    root.name = 'piece_' + lodKey + '@glb';
    root.userData.pieceType = type;
    root.userData.pieceSide = side;
    root.userData.lodLevel = lod;
    root.userData.glyph = opts.glyph || '';
    root.userData.topY = opts.topY != null ? opts.topY : targetH;
    root.userData._orient = orient;
    root.userData._idleGroup = idleGroup;
    root.userData.subGroups = buildBoneSubGroups(content);
    root.userData.baseMesh = null;                       // 契约：无底座
    root.userData.glbDriven = true;                       // 便于 QA 区分来源
    // 程序化路径的模板引用在本路径无意义 → 显式置 null，避免 setPieceLod 误用
    root.userData._tpl = null;
    root.userData.variantSet = null;
    root.userData.variantKey = '';

    // dispose：GLB 的 geometry/material 由 loader 持有、clone 共享，
    // 因此**只做移出父级**，绝不 dispose 共享资源（与程序化"仅计数"同理）。
    let released = false;
    root.userData.dispose = function () {
      if (released) return;
      released = true;
      if (root.parent) root.parent.remove(root);
    };

    return root;
  } catch (e) {
    // ③ 运行时装配异常 → 回退程序化，绝不抛到主循环
    console.warn('[RENDER:glb] 装配异常，回退程序化', { type, side }, e);
    return null;
  }
}

/** 是否已有任一模板就绪（供 QA/探针判读）。 */
export function glbTemplateReady(type: string, side: string): boolean {
  return !!getGlbTemplate(type, side, 0);
}

/** 诊断快照（供 __game.stats() 若需扩展）。 */
export function glbStats(): { enabled: boolean; attempted: number; ok: number; cached: number } {
  return { enabled: glbAssemblyEnabled(), attempted: _loadAttempted, ok: _loadOk, cached: _cache.size };
}

export default createGlbPieceMesh;
