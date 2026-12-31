/**
 * src/types/three.d.ts —— three r185 最小声明桥接（eng-ts · W2 TS 迁移）
 *
 * 背景：vendor/three-r185 为无类型 JS（excluded from tsconfig），本项目按
 * 「增量渐进」策略为实际用到的 API 提供宽松类型（`any`），不追求完整类型面。
 * 后续波次（Phase A-D）如需更精确的 three 类型，可在此文件内逐步细化，
 * 或升级到 @types/three（注意与 r185 版本对齐）。
 *
 * 覆盖范围（由 grep THREE.<ident> 统计，2026-08-20）：
 *   Vector3 / Group / Mesh / Object3D / MeshBasicMaterial / MeshStandardMaterial /
 *   Color / Vector2 / BoxGeometry / PlaneGeometry / TorusGeometry / SphereGeometry /
 *   CylinderGeometry / RingGeometry / Spherical / MathUtils / PointLight /
 *   PerspectiveCamera / Quaternion / Matrix4 / DirectionalLight / CircleGeometry /
 *   BufferAttribute / BufferGeometry / Points / PointsMaterial / Raycaster / Plane /
 *   Sphere / Scene / Camera / Euler / LatheGeometry / ConeGeometry / CatmullRomCurve3 /
 *   CanvasTexture / FogExp2 / HemisphereLight / AmbientLight / WebGLRenderer / LOD
 *   常量：DoubleSide / FrontSide / AdditiveBlending / NormalBlending / SRGBColorSpace /
 *         NeutralToneMapping / PCFShadowMap / RepeatWrapping / ClampToEdgeWrapping
 */

declare module 'three' {
  export const Scene: any;
  export const Group: any;
  export type Group = any;
  export const InstancedMesh: any;
  export type InstancedMesh = any;
  export const Mesh: any;
  export const Object3D: any;
  export const Camera: any;
  export const PerspectiveCamera: any;
  export const WebGLRenderer: any;
  /** P4 方案 A：统一 three/webgpu 构建导出的渲染器（WebGPU / WebGL2 双后端） */
  export const WebGPURenderer: any;
  export const Raycaster: any;
  export const Plane: any;
  export const Sphere: any;
  export const LOD: any;

  export const Vector2: any;
  export const Vector3: any;
  export type Vector3 = any;
  export const Quaternion: any;
  export const Euler: any;
  export const Matrix4: any;
  export const Spherical: any;
  export const Color: any;
  export const MathUtils: any;
  export const CatmullRomCurve3: any;
  /** P4-WIRE-02：glbAssembly 用于测量模板包围盒（缩放/居中归一） */
  export const Box3: any;
  /** P4-PROC-01：procRig 代码建骨 + 刚性单骨蒙皮 */
  export const Bone: any;
  export const Skeleton: any;
  export const SkinnedMesh: any;
  /** P4-PROC-01：procRig 代码建骨 */
  export const Bone: any;
  export const Skeleton: any;
  export const SkinnedMesh: any;

  export const BoxGeometry: any;
  export const PlaneGeometry: any;
  export const SphereGeometry: any;
  export const CylinderGeometry: any;
  export const ConeGeometry: any;
  /** #141 modeling-expert 新增陨石几何：二十面体（值与类型别名都导出，避免 TS2749/TS2339） */
  export const IcosahedronGeometry: any;
  export type IcosahedronGeometry = any;
  export const TorusGeometry: any;
  export const RingGeometry: any;
  export const CircleGeometry: any;
  export const LatheGeometry: any;
  export const BufferGeometry: any;
  export const BufferAttribute: any;
  export const Float32BufferAttribute: any;
  export const CanvasTexture: any;

  export const MeshBasicMaterial: any;
  export const MeshStandardMaterial: any;
  export const PointsMaterial: any;
  /** 阶段 A（#90 / 91 §2）：ClipBank 的 AnimationMixer 接线层所需最小类型面。
   *  同时导出 const 值（运行时）与 type 别名（TS 类型位）——避免 `THREE.AnimationClip` 用作类型时 TS2749。 */
  export const AnimationMixer: any;
  export type AnimationMixer = any;
  export const AnimationClip: any;
  export type AnimationClip = any;
  export const NumberKeyframeTrack: any;
  export type NumberKeyframeTrack = any;
  export const AnimationAction: any;
  export type AnimationAction = any;

  export const DirectionalLight: any;
  export const PointLight: any;
  export const AmbientLight: any;
  export const HemisphereLight: any;
  export const FogExp2: any;

  export const Points: any;

  export const DoubleSide: any;
  export const FrontSide: any;
  export const AdditiveBlending: any;
  export const NormalBlending: any;
  export const SRGBColorSpace: any;
  export const NeutralToneMapping: any;
  export const PCFShadowMap: any;
  export const RepeatWrapping: any;
  export const ClampToEdgeWrapping: any;
}

declare module 'three/webgpu' {
  /** r185 WebGPURenderer（L5 双后端；scene.ts 动态 import 使用） */
  export const WebGPURenderer: any;
}

declare module 'three/addons/utils/BufferGeometryUtils.js' {
  /** mergeGeometries：boardMesh / pieceFactory 几何合并 */
  export const mergeGeometries: any;
}

declare module 'three/addons/controls/OrbitControls.js' {
  /** OrbitControls：scene.ts 轨道控制 */
  export const OrbitControls: any;
}

declare module 'three/addons/loaders/GLTFLoader.js' {
  /** GLTFLoader：P4-WIRE-02 GLB 装配路径（vendor/three-r185/addons/loaders/，r185 官方件） */
  export const GLTFLoader: any;
}

declare module 'three/addons/utils/SkeletonUtils.js' {
  /** SkeletonUtils.clone：**唯一**能让每个 SkinnedMesh 实例拿到独立骨架的路径 */
  export const clone: any;
}
