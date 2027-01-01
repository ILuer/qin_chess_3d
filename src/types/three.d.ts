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
  // ── G8 细化：渲染对象/场景图（常用字段显式类型 + 自定义扩展透传索引）──
  export interface Object3D {
    name: string; visible: boolean; parent: Object3D | null;
    children: Object3D[];
    position: Vector3; rotation: Euler; quaternion: Quaternion; scale: Vector3;
    up: Vector3; matrix: Matrix4; matrixWorld: Matrix4; matrixAutoUpdate: boolean;
    castShadow: boolean; receiveShadow: boolean; frustumCulled: boolean; renderOrder: number;
    userData: Record<string, any>;
    add(...objects: Object3D[]): this;
    remove(...objects: Object3D[]): this;
    clear(): this;
    traverse(callback: (obj: Object3D) => void): void;
    traverseVisible(callback: (obj: Object3D) => void): void;
    getObjectByName(name: string): Object3D | undefined;
    getWorldPosition(target: Vector3): Vector3;
    getWorldQuaternion(target: Quaternion): Quaternion;
    lookAt(x: number | Vector3, y?: number, z?: number): void;
    updateMatrix(): void;
    updateMatrixWorld(force?: boolean): void;
    updateWorldMatrix(updateParents?: boolean, updateChildren?: boolean): void;
    applyMatrix4(matrix: Matrix4): void;
    translateX(d: number): void; translateY(d: number): void; translateZ(d: number): void;
    rotateX(a: number): void; rotateY(a: number): void; rotateZ(a: number): void;
    clone(recursive?: boolean): this;
    toJSON(): any;
    [key: string]: any;
  }
  export const Object3D: { new (): Object3D };

  export interface Group extends Object3D { isGroup?: boolean; }
  export const Group: { new (): Group };

  export interface Scene extends Object3D {
    background: Color | null; environment: any; fog: FogExp2 | null;
  }
  export const Scene: { new (): Scene };

  export interface Mesh extends Object3D {
    isMesh?: boolean; geometry: any; material: any;
    updateMorphTargets(): void;
  }
  export const Mesh: { new (geometry?: any, material?: any): Mesh };

  export interface InstancedMesh extends Mesh {
    isInstancedMesh?: boolean; count: number; instanceMatrix: any; instanceColor: any;
    setMatrixAt(index: number, matrix: Matrix4): void;
    getMatrixAt(index: number, matrix: Matrix4): void;
    setColorAt(index: number, color: Color): void;
    setInstanceMatrixAt(index: number, matrix: Matrix4): void;
  }
  export const InstancedMesh: { new (geometry?: any, material?: any, count?: number): InstancedMesh };

  export interface SkinnedMesh extends Mesh {
    isSkinnedMesh?: boolean; skeleton: Skeleton | any;
    bind(skeleton: Skeleton | any, bindMatrix?: Matrix4): void;
    normalizeSkinWeights(): void;
  }
  export const SkinnedMesh: { new (geometry?: any, material?: any): SkinnedMesh };

  export interface Points extends Object3D { isPoints?: boolean; geometry: any; material: any; }
  export const Points: { new (geometry?: any, material?: any): Points };

  export interface Camera extends Object3D {
    isCamera?: boolean; matrixWorldInverse: Matrix4; projectionMatrix: Matrix4;
    projectionMatrixInverse: Matrix4;
    updateProjectionMatrix(): void;
  }
  export const Camera: { new (): Camera };

  export interface PerspectiveCamera extends Camera {
    isPerspectiveCamera?: boolean; fov: number; aspect: number; near: number; far: number; zoom: number;
    updateProjectionMatrix(): void;
  }
  export const PerspectiveCamera: { new (fov?: number, aspect?: number, near?: number, far?: number): PerspectiveCamera };

  export interface LOD extends Object3D {
    levels: { object: Object3D; distance: number }[];
    addLevel(object: Object3D, distance?: number): this;
    update(camera: Camera): void;
  }
  export const LOD: { new (): LOD };

  export interface Bone extends Object3D { isBone?: boolean; }
  export const Bone: { new (): Bone };

  export interface Skeleton {
    bones: Bone[]; boneMatrices: Float32Array;
    calculateInverses(): void; pose(): void; update(): void; clone(): Skeleton; dispose(): void;
    [key: string]: any;
  }
  export const Skeleton: { new (bones?: Bone[], boneInverses?: Matrix4[]): Skeleton };

  /** P4 方案 A：统一 three/webgpu 构建导出的渲染器（WebGPU / WebGL2 双后端） */
  export interface WebGPURenderer {
    domElement: any; info: any; shadowMap: any; backend?: any;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    setPixelRatio(value: number): void;
    render(scene: Scene, camera: Camera): void;
    compile(scene: Scene, camera: Camera): Promise<void> | void;
    dispose(): void;
    setAnimationLoop(callback: ((time: number) => void) | null): void;
    [key: string]: any;
  }
  export const WebGPURenderer: { new (parameters?: any): WebGPURenderer };

  export interface Raycaster {
    ray: { origin: Vector3; direction: Vector3 };
    near: number; far: number;
    setFromCamera(coords: Vector2, camera: Camera): void;
    intersectObject(object: Object3D, recursive?: boolean, intersects?: any[]): any[];
    intersectObjects(objects: Object3D[], recursive?: boolean, intersects?: any[]): any[];
    [key: string]: any;
  }
  export const Raycaster: { new (origin?: Vector3, direction?: Vector3, near?: number, far?: number): Raycaster };

  export interface Plane {
    normal: Vector3; constant: number;
    set(normal: Vector3, constant: number): this;
    setFromNormalAndCoplanarPoint(normal: Vector3, point: Vector3): this;
    distanceToPoint(point: Vector3): number;
    coplanarPoint(target: Vector3): Vector3;
    applyMatrix4(matrix: Matrix4, optionalNormalMatrix?: Matrix4): this;
    [key: string]: any;
  }
  export const Plane: { new (normal?: Vector3, constant?: number): Plane };

  export interface Sphere {
    center: Vector3; radius: number;
    set(center: Vector3, radius: number): this;
    copy(s: Sphere): this; clone(): Sphere;
    containsPoint(p: Vector3): boolean;
    applyMatrix4(m: Matrix4): this;
    [key: string]: any;
  }
  export const Sphere: { new (center?: Vector3, radius?: number): Sphere };

  // ── G8 细化：数学/数据结构类型（构造返回值可被 TS 校验；不再整体 any）──
  export interface Vector2 {
    x: number; y: number;
    set(x: number, y: number): this;
    setScalar(s: number): this;
    copy(v: Vector2): this;
    clone(): Vector2;
    add(v: Vector2): this;
    sub(v: Vector2): this;
    subVectors(a: Vector2, b: Vector2): this;
    addVectors(a: Vector2, b: Vector2): this;
    addScaledVector(v: Vector2, s: number): this;
    multiplyScalar(s: number): this;
    divideScalar(s: number): this;
    length(): number;
    lengthSq(): number;
    distanceTo(v: Vector2): number;
    dot(v: Vector2): number;
    normalize(): this;
    lerp(v: Vector2, alpha: number): this;
    lerpVectors(a: Vector2, b: Vector2, alpha: number): this;
    equals(v: Vector2): boolean;
    toArray(): number[];
    [key: string]: any;
  }
  export const Vector2: { new (x?: number, y?: number): Vector2 };

  export interface Vector3 {
    x: number; y: number; z: number; isVector3?: boolean;
    set(x: number, y: number, z: number): this;
    setScalar(s: number): this;
    copy(v: Vector3): this;
    clone(): Vector3;
    add(v: Vector3): this;
    sub(v: Vector3): this;
    addVectors(a: Vector3, b: Vector3): this;
    subVectors(a: Vector3, b: Vector3): this;
    addScaledVector(v: Vector3, s: number): this;
    multiplyScalar(s: number): this;
    divideScalar(s: number): this;
    negate(): this;
    length(): number;
    lengthSq(): number;
    distanceTo(v: Vector3): number;
    distanceToSquared(v: Vector3): number;
    dot(v: Vector3): number;
    cross(v: Vector3): this;
    crossVectors(a: Vector3, b: Vector3): this;
    normalize(): this;
    lerp(v: Vector3, alpha: number): this;
    lerpVectors(a: Vector3, b: Vector3, alpha: number): this;
    applyQuaternion(q: Quaternion): this;
    applyMatrix4(m: Matrix4): this;
    applyAxisAngle(axis: Vector3, angle: number): this;
    setFromMatrixPosition(m: Matrix4): this;
    setFromSpherical(s: Spherical): this;
    equals(v: Vector3): boolean;
    toArray(): number[];
    [key: string]: any;
  }
  export const Vector3: { new (x?: number, y?: number, z?: number): Vector3 };

  export interface Quaternion {
    x: number; y: number; z: number; w: number;
    set(x: number, y: number, z: number, w: number): this;
    copy(q: Quaternion): this;
    clone(): Quaternion;
    identity(): this;
    setFromAxisAngle(axis: Vector3, angle: number): this;
    setFromEuler(euler: Euler, update?: boolean): this;
    multiply(q: Quaternion): this;
    premultiply(q: Quaternion): this;
    invert(): this;
    normalize(): this;
    lerp(q: Quaternion, t: number): this;
    slerp(q: Quaternion, t: number): this;
    angleTo(q: Quaternion): number;
    equals(q: Quaternion): boolean;
    [key: string]: any;
  }
  export const Quaternion: { new (x?: number, y?: number, z?: number, w?: number): Quaternion };

  export interface Euler {
    x: number; y: number; z: number; order: string;
    set(x: number, y: number, z: number, order?: string): this;
    copy(e: Euler): this;
    clone(): Euler;
    [key: string]: any;
  }
  export const Euler: { new (x?: number, y?: number, z?: number, order?: string): Euler };

  export interface Matrix4 {
    elements: number[];
    set(n11: number, n12: number, n13: number, n14: number, n21: number, n22: number, n23: number, n24: number,
        n31: number, n32: number, n33: number, n34: number, n41: number, n42: number, n43: number, n44: number): this;
    identity(): this;
    copy(m: Matrix4): this;
    clone(): Matrix4;
    multiply(m: Matrix4): this;
    premultiply(m: Matrix4): this;
    compose(position: Vector3, quaternion: Quaternion, scale: Vector3): this;
    decompose(position: Vector3, quaternion: Quaternion, scale: Vector3): this;
    makeRotationX(theta: number): this;
    makeRotationY(theta: number): this;
    makeRotationZ(theta: number): this;
    makeTranslation(x: number, y: number, z: number): this;
    makeScale(x: number, y: number, z: number): this;
    makeBasis(xAxis: Vector3, yAxis: Vector3, zAxis: Vector3): this;
    lookAt(eye: Vector3, target: Vector3, up: Vector3): this;
    invert(): this;
    transpose(): this;
    extractRotation(m: Matrix4): this;
    equals(m: Matrix4): boolean;
    [key: string]: any;
  }
  export const Matrix4: { new (): Matrix4 };

  export interface Spherical {
    radius: number; phi: number; theta: number;
    set(radius: number, phi: number, theta: number): this;
    setFromVector3(v: Vector3): this;
    copy(s: Spherical): this;
    clone(): Spherical;
    makeSafe(): this;
    [key: string]: any;
  }
  export const Spherical: { new (radius?: number, phi?: number, theta?: number): Spherical };

  export interface Color {
    r: number; g: number; b: number; isColor?: boolean;
    set(color: any): this;
    setRGB(r: number, g: number, b: number): this;
    setHex(hex: number): this;
    getHex(): number;
    getHexString(): string;
    getRGB(target?: { r: number; g: number; b: number }): { r: number; g: number; b: number };
    copy(c: Color): this;
    clone(): Color;
    lerp(c: Color, alpha: number): this;
    lerpColors(a: Color, b: Color, alpha: number): this;
    multiplyScalar(s: number): this;
    offsetHSL(h: number, s: number, l: number): this;
    equals(c: Color): boolean;
    [key: string]: any;
  }
  export const Color: { new (color?: any): Color };

  export const MathUtils: {
    clamp(value: number, min: number, max: number): number;
    lerp(x: number, y: number, t: number): number;
    degToRad(degrees: number): number;
    radToDeg(radians: number): number;
    randFloat(low: number, high: number): number;
    randFloatSpread(range: number): number;
    randInt(low: number, high: number): number;
    euclideanModulo(n: number, m: number): number;
    smoothstep(x: number, min: number, max: number): number;
    [key: string]: any;
  };
  export const CatmullRomCurve3: { new (points?: Vector3[], closed?: boolean, curveType?: string, tension?: number): any };

  /** P4-WIRE-02：glbAssembly 用于测量模板包围盒（缩放/居中归一） */
  export interface Box3 {
    min: Vector3; max: Vector3;
    set(min: Vector3, max: Vector3): this;
    makeEmpty(): this;
    isEmpty(): boolean;
    expandByObject(object: any): this;
    setFromObject(object: any): this;
    getSize(target: Vector3): Vector3;
    getCenter(target: Vector3): Vector3;
    containsPoint(point: Vector3): boolean;
    intersectsBox(box: Box3): boolean;
    copy(box: Box3): this;
    clone(): Box3;
    [key: string]: any;
  }
  export const Box3: { new (min?: Vector3, max?: Vector3): Box3 };
  /** P4-PROC-01：procRig 代码建骨 + 刚性单骨蒙皮 */

  // ── G8 细化：几何 / 缓冲区 / 纹理 ──
  export interface BufferGeometry {
    attributes: Record<string, any>;
    index: any;
    boundingBox: Box3 | null; boundingSphere: Sphere | null;
    groups: any[];
    setAttribute(name: string, attribute: any): this;
    getAttribute(name: string): any;
    setIndex(index: any): this;
    computeVertexNormals(): void;
    computeBoundingBox(): void;
    computeBoundingSphere(): void;
    computeTangents?(): void;
    center(): this;
    translate(x: number, y: number, z: number): this;
    rotateX(a: number): this; rotateY(a: number): this; rotateZ(a: number): this;
    scale(x: number, y: number, z: number): this;
    dispose(): void;
    clone(): BufferGeometry;
    [key: string]: any;
  }
  export const BufferGeometry: { new (): BufferGeometry };

  export interface BufferAttribute {
    array: ArrayLike<number> | any; itemSize: number; count: number; normalized: boolean;
    usage: any; needsUpdate: boolean;
    getX(index: number): number; getY(index: number): number; getZ(index: number): number;
    setX(index: number, x: number): this; setY(index: number, y: number): this; setZ(index: number, z: number): this;
    setXYZ(index: number, x: number, y: number, z: number): this;
    setXY(index: number, x: number, y: number): this;
    clone(): BufferAttribute;
    [key: string]: any;
  }
  export const BufferAttribute: { new (array: any, itemSize: number, normalized?: boolean): BufferAttribute };
  export const Float32BufferAttribute: { new (array: any, itemSize: number, normalized?: boolean): BufferAttribute };

  export interface GeometryCtor { new (...args: any[]): BufferGeometry; }
  export const BoxGeometry: GeometryCtor;
  export const PlaneGeometry: GeometryCtor;
  export const SphereGeometry: GeometryCtor;
  export const CylinderGeometry: GeometryCtor;
  export const ConeGeometry: GeometryCtor;
  /** #141 modeling-expert 新增陨石几何：二十面体（值与类型别名都导出，避免 TS2749/TS2339） */
  export const IcosahedronGeometry: GeometryCtor;
  export type IcosahedronGeometry = BufferGeometry;
  export const TorusGeometry: GeometryCtor;
  export const RingGeometry: GeometryCtor;
  export const CircleGeometry: GeometryCtor;
  export const LatheGeometry: GeometryCtor;

  export interface CanvasTexture {
    image: any; needsUpdate: boolean; colorSpace: any; flipY: boolean;
    minFilter: any; magFilter: any; wrapS: any; wrapT: any; repeat: Vector2; offset: Vector2;
    generateMipmaps: boolean; anisotropy: number;
    dispose(): void; clone(): CanvasTexture;
    [key: string]: any;
  }
  export const CanvasTexture: { new (...args: any[]): CanvasTexture };

  // ── G8 细化：材质 / 动画 ──
  export interface MaterialBase {
    color: Color; opacity: number; transparent: boolean; side: any; blending: any;
    depthWrite: boolean; depthTest: boolean; alphaTest: number; visible: boolean; toneMapped: boolean;
    map: any; alphaMap: any; emissive?: Color; emissiveIntensity?: number;
    roughness?: number; metalness?: number; vertexColors?: boolean; flatShading?: boolean;
    dispose(): void; clone(): this;
    [key: string]: any;
  }
  export interface MeshBasicMaterial extends MaterialBase { isMeshBasicMaterial?: boolean; }
  export const MeshBasicMaterial: { new (parameters?: any): MeshBasicMaterial };
  export interface MeshStandardMaterial extends MaterialBase { isMeshStandardMaterial?: boolean; }
  export const MeshStandardMaterial: { new (parameters?: any): MeshStandardMaterial };
  export interface PointsMaterial extends MaterialBase { size: number; sizeAttenuation: boolean; }
  export const PointsMaterial: { new (parameters?: any): PointsMaterial };

  /** 阶段 A（#90 / 91 §2）：ClipBank 的 AnimationMixer 接线层所需最小类型面。 */
  export interface AnimationClip {
    name: string; duration: number; tracks: any[]; uuid?: string;
    resetDuration(): void; clone(): AnimationClip;
    [key: string]: any;
  }
  export const AnimationClip: { new (name?: string, duration?: number, tracks?: any[]): AnimationClip };
  export interface NumberKeyframeTrack {
    name: string; times: any; values: any;
    clone(): NumberKeyframeTrack;
    [key: string]: any;
  }
  export const NumberKeyframeTrack: { new (name: string, times: any, values: any): NumberKeyframeTrack };
  export interface AnimationAction {
    enabled: boolean; paused: boolean; time: number; timeScale: number; weight: number; loop: any; clampWhenFinished: boolean;
    play(): this; stop(): this; reset(): this; pause(): this; setLoop(mode: any, repetitions?: number): this;
    setEffectiveTimeScale(v: number): this; setEffectiveWeight(v: number): this;
    fadeIn(duration: number): this; fadeOut(duration: number): this; crossFadeTo(fadeInAction: AnimationAction, duration: number, warp?: boolean): this;
    [key: string]: any;
  }
  export interface AnimationMixer {
    time: number; timeScale: number;
    clipAction(clip: AnimationClip, optionalRoot?: Object3D, blendMode?: any): AnimationAction;
    existingAction(clip: AnimationClip, optionalRoot?: Object3D): AnimationAction | null;
    stopAllAction(): this;
    update(deltaTime: number): this;
    setTime(timeInSeconds: number): this;
    uncacheClip(clip: AnimationClip): void;
    uncacheRoot(root: Object3D): void;
    addEventListener(type: string, listener: (e: any) => void): void;
    removeEventListener(type: string, listener: (e: any) => void): void;
    [key: string]: any;
  }
  export const AnimationMixer: { new (root?: Object3D): AnimationMixer };

  // ── G8 细化：灯光 / 雾 ──
  export interface LightBase extends Object3D {
    color: Color; intensity: number; target: Object3D; distance?: number; decay?: number;
    groundColor?: Color; castShadow: boolean; shadow: any;
    [key: string]: any;
  }
  export interface DirectionalLight extends LightBase { isDirectionalLight?: boolean; }
  export const DirectionalLight: { new (color?: any, intensity?: number): DirectionalLight };
  export interface PointLight extends LightBase { isPointLight?: boolean; }
  export const PointLight: { new (color?: any, intensity?: number, distance?: number, decay?: number): PointLight };
  export interface AmbientLight extends LightBase { isAmbientLight?: boolean; }
  export const AmbientLight: { new (color?: any, intensity?: number): AmbientLight };
  export interface HemisphereLight extends LightBase { isHemisphereLight?: boolean; }
  export const HemisphereLight: { new (skyColor?: any, groundColor?: any, intensity?: number): HemisphereLight };

  export interface FogExp2 {
    name: string; color: Color; density: number;
    clone(): FogExp2;
    [key: string]: any;
  }
  export const FogExp2: { new (color?: any, density?: number): FogExp2 };

  export const DoubleSide: number;
  export const FrontSide: number;
  export const AdditiveBlending: number;
  export const NormalBlending: number;
  export const SRGBColorSpace: string;
  export const NeutralToneMapping: number;
  export const PCFShadowMap: number;
  export const RepeatWrapping: number;
  export const ClampToEdgeWrapping: number;
}

declare module 'three/webgpu' {
  /** r185 WebGPURenderer（L5 双后端；scene.ts 动态 import 使用） */
  export interface WebGPURenderer {
    domElement: any; info: any; shadowMap: any; backend?: any;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    setPixelRatio(value: number): void;
    render(scene: any, camera: any): void;
    compile(scene: any, camera: any): Promise<void> | void;
    dispose(): void;
    setAnimationLoop(callback: ((time: number) => void) | null): void;
    [key: string]: any;
  }
  export const WebGPURenderer: { new (parameters?: any): WebGPURenderer };
}

declare module 'three/addons/utils/BufferGeometryUtils.js' {
  /** mergeGeometries：boardMesh / pieceFactory 几何合并 */
  export function mergeGeometries(geometries: any[], useGroups?: boolean): any;
}

declare module 'three/addons/controls/OrbitControls.js' {
  /** OrbitControls：scene.ts 轨道控制 */
  export interface OrbitControls {
    target: any; enabled: boolean; enableDamping: boolean; dampingFactor: number;
    minDistance: number; maxDistance: number; minPolarAngle: number; maxPolarAngle: number;
    enablePan: boolean; enableZoom: boolean; enableRotate: boolean; autoRotate: boolean; autoRotateSpeed: number;
    update(): boolean; dispose(): void;
    addEventListener(type: string, listener: (e: any) => void): void;
    removeEventListener(type: string, listener: (e: any) => void): void;
    [key: string]: any;
  }
  export const OrbitControls: { new (camera: any, domElement?: any): OrbitControls };
}

declare module 'three/addons/loaders/GLTFLoader.js' {
  /** GLTFLoader：P4-WIRE-02 GLB 装配路径（vendor/three-r185/addons/loaders/，r185 官方件） */
  export interface GLTFLoader {
    load(url: string, onLoad?: (gltf: any) => void, onProgress?: (e: any) => void, onError?: (e: any) => void): void;
    parse(data: any, path: string, onLoad?: (gltf: any) => void, onError?: (e: any) => void): void;
    setPath(path: string): this;
    setResourcePath(path: string): this;
    [key: string]: any;
  }
  export const GLTFLoader: { new (manager?: any): GLTFLoader };
}

declare module 'three/addons/utils/SkeletonUtils.js' {
  /** SkeletonUtils.clone：**唯一**能让每个 SkinnedMesh 实例拿到独立骨架的路径 */
  export function clone(source: any): any;
}
