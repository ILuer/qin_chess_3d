/**
 * src/types/three.d.ts —— three r185 类型声明垫片（G8 细化：全量结构化，方法签名零 any）
 *
 * 背景：vendor/three-r185 为无类型 JS（excluded from tsconfig），本项目按
 * 「增量渐进」策略为实际用到的 API 提供声明；G8 已把宽松 `any` 垫片细化为
 * 真实结构类型：构造参数 / 字段 / 方法签名均有具体类型，不再依赖 `[key: string]: any`
 * 透传索引（新增成员必须先在此声明，三方可信由 check-three-types 门禁守护：
 * 源码 THREE.X 使用 ⊆ 垫片声明 ⊆ vendor 运行时导出）。
 *
 * 唯一保留的 `any`：userData（three 自身类型亦为 Record<string, any>，业务自定义载荷）。
 *
 * 覆盖范围（由 grep THREE.<ident> 统计，2026-08-20；2027-01 随 G8 细化补充）：
 *   Vector3 / Group / Mesh / Object3D / MeshBasicMaterial / MeshStandardMaterial /
 *   Color / Vector2 / BoxGeometry / PlaneGeometry / TorusGeometry / SphereGeometry /
 *   CylinderGeometry / RingGeometry / Spherical / MathUtils / PointLight /
 *   PerspectiveCamera / Quaternion / Matrix4 / DirectionalLight / CircleGeometry /
 *   BufferAttribute / BufferGeometry / Points / PointsMaterial / Raycaster / Plane /
 *   Sphere / Scene / Camera / Euler / LatheGeometry / ConeGeometry / CatmullRomCurve3 /
 *   CanvasTexture / FogExp2 / HemisphereLight / AmbientLight / WebGPURenderer / LOD
 *   常量：DoubleSide / FrontSide / AdditiveBlending / NormalBlending / SRGBColorSpace /
 *         NeutralToneMapping / PCFShadowMap / RepeatWrapping / ClampToEdgeWrapping
 */

declare module 'three' {
  /** 颜色输入：十六进制数值 / CSS 字符串 / Color 实例 */
  export type ColorRepresentation = Color | number | string;

  // ── 渲染对象 / 场景图 ──
  export interface Object3D {
    name: string; uuid: string; visible: boolean; parent: Object3D | null;
    children: Object3D[];
    position: Vector3; rotation: Euler; quaternion: Quaternion; scale: Vector3;
    up: Vector3; matrix: Matrix4; matrixWorld: Matrix4; matrixAutoUpdate: boolean;
    castShadow: boolean; receiveShadow: boolean; frustumCulled: boolean; renderOrder: number;
    isObject3D?: boolean; isMesh?: boolean; isPoints?: boolean; isLight?: boolean;
    isSkinnedMesh?: boolean; isInstancedMesh?: boolean; isGroup?: boolean; isBone?: boolean;
    userData: Record<string, any>;
    add(...objects: Object3D[]): this;
    remove(...objects: Object3D[]): this;
    clear(): this;
    traverse(callback: (obj: Object3D) => void): void;
    traverseVisible(callback: (obj: Object3D) => void): void;
    getObjectByName(name: string): Object3D | undefined;
    getWorldPosition(target: Vector3): Vector3;
    getWorldQuaternion(target: Quaternion): Quaternion;
    getWorldDirection(target: Vector3): Vector3;
    worldToLocal(vector: Vector3): Vector3;
    localToWorld(vector: Vector3): Vector3;
    lookAt(x: number | Vector3, y?: number, z?: number): void;
    updateMatrix(): void;
    updateMatrixWorld(force?: boolean): void;
    updateWorldMatrix(updateParents?: boolean, updateChildren?: boolean): void;
    applyMatrix4(matrix: Matrix4): void;
    translateX(d: number): void; translateY(d: number): void; translateZ(d: number): void;
    rotateX(a: number): void; rotateY(a: number): void; rotateZ(a: number): void;
    clone(recursive?: boolean): this;
    toJSON(): Record<string, unknown>;
  }
  export const Object3D: { new (): Object3D };

  export interface Group extends Object3D { isGroup?: boolean; }
  export const Group: { new (): Group };

  export interface Scene extends Object3D {
    isScene?: boolean;
    background: Color | null; environment: Texture | null; fog: FogExp2 | null;
  }
  export const Scene: { new (): Scene };

  export interface Mesh extends Object3D {
    isMesh?: boolean; geometry: BufferGeometry; material: MaterialBase;
    updateMorphTargets(): void;
  }
  export const Mesh: { new (geometry?: BufferGeometry, material?: MaterialBase): Mesh };

  export interface InstancedMesh extends Mesh {
    isInstancedMesh?: boolean; count: number;
    instanceMatrix: BufferAttribute; instanceColor: BufferAttribute | null;
    setMatrixAt(index: number, matrix: Matrix4): void;
    getMatrixAt(index: number, matrix: Matrix4): void;
    setColorAt(index: number, color: Color): void;
    setInstanceMatrixAt(index: number, matrix: Matrix4): void;
    dispose(): void;
  }
  export const InstancedMesh: { new (geometry: BufferGeometry, material: MaterialBase, count: number): InstancedMesh };

  export interface SkinnedMesh extends Mesh {
    isSkinnedMesh?: boolean; skeleton: Skeleton;
    bindMatrix: Matrix4; bindMatrixInverse: Matrix4;
    bind(skeleton: Skeleton, bindMatrix?: Matrix4): void;
    normalizeSkinWeights(): void;
  }
  export const SkinnedMesh: { new (geometry?: BufferGeometry, material?: MaterialBase): SkinnedMesh };

  export interface Points extends Object3D { isPoints?: boolean; geometry: BufferGeometry; material: MaterialBase; }
  export const Points: { new (geometry?: BufferGeometry, material?: MaterialBase): Points };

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

  /** 阴影相机（DirectionalLight 的 shadow.camera 实际为 OrthographicCamera 正交视锥） */
  export interface ShadowCamera extends Camera {
    left: number; right: number; top: number; bottom: number; near: number; far: number; zoom: number;
  }

  export interface LOD extends Object3D {
    levels: { object: Object3D; distance: number }[];
    addLevel(object: Object3D, distance?: number): this;
    update(camera: Camera): void;
  }
  export const LOD: { new (): LOD };

  export interface Bone extends Object3D { isBone?: boolean; }
  export const Bone: { new (): Bone };

  export interface Skeleton {
    bones: Bone[]; boneInverses: Matrix4[]; boneMatrices: Float32Array;
    calculateInverses(): void; pose(): void; update(): void; clone(): Skeleton; dispose(): void;
  }
  export const Skeleton: { new (bones?: Bone[], boneInverses?: Matrix4[]): Skeleton };

  /** P4 方案 A：统一 three/webgpu 构建导出的渲染器（WebGPU / WebGL2 双后端） */
  export interface RendererInfo {
    render: { frame?: number; calls: number; triangles: number; points: number; lines: number; timestamp?: number };
    memory: { geometries: number; textures: number };
    programs?: unknown[];
    autoReset?: boolean;
    reset(): void;
    update(object: Object3D, count?: number): void;
  }
  export interface WebGPURendererShadowMap {
    enabled: boolean; type: number; autoUpdate: boolean; needsUpdate: boolean;
  }
  export interface WebGPURendererParameters {
    canvas?: HTMLCanvasElement | OffscreenCanvas;
    antialias?: boolean; alpha?: boolean; stencil?: boolean; depth?: boolean;
    forceWebGL?: boolean;
    powerPreference?: 'default' | 'high-performance' | 'low-power';
    precision?: 'highp' | 'mediump' | 'lowp';
    logarithmicDepthBuffer?: boolean; reverseDepthBuffer?: boolean; samples?: number;
  }
  export interface WebGPURenderer {
    domElement: HTMLCanvasElement; info: RendererInfo; shadowMap: WebGPURendererShadowMap;
    backend?: { isWebGLBackend?: boolean; isWebGPUBackend?: boolean };
    outputColorSpace: string; toneMapping: number; toneMappingExposure: number;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    setPixelRatio(value: number): void;
    setClearColor(color: ColorRepresentation, alpha?: number): void;
    render(scene: Scene, camera: Camera): void;
    compile(scene: Scene, camera: Camera): Promise<void> | void;
    init(): Promise<this>;
    dispose(): void;
    clear(): void;
    setAnimationLoop(callback: ((time: number) => void) | null): void;
  }
  export const WebGPURenderer: { new (parameters?: WebGPURendererParameters): WebGPURenderer };

  export interface Intersection {
    distance: number; point: Vector3; object: Object3D;
    uv?: Vector2; uv1?: Vector2;
    face?: { a: number; b: number; c: number; normal: Vector3; materialIndex?: number } | null;
    faceIndex?: number; instanceId?: number;
  }
  export interface Ray {
    origin: Vector3; direction: Vector3;
    near: number; far: number;
    intersectPlane(plane: Plane, target: Vector3): Vector3 | null;
    intersectSphere(sphere: Sphere, target: Vector3): Vector3 | null;
    intersectBox(box: Box3, target: Vector3): Vector3 | null;
    intersectTriangle(a: Vector3, b: Vector3, c: Vector3, backfaceCulling: boolean, target: Vector3): Vector3 | null;
    at(t: number, target: Vector3): Vector3;
    copy(ray: Ray): this;
    clone(): Ray;
  }
  export interface Raycaster {
    ray: Ray; near: number; far: number; params: Record<string, unknown>;
    setFromCamera(coords: Vector2, camera: Camera): void;
    intersectObject(object: Object3D, recursive?: boolean, intersects?: Intersection[]): Intersection[];
    intersectObjects(objects: Object3D[], recursive?: boolean, intersects?: Intersection[]): Intersection[];
  }
  export const Raycaster: { new (origin?: Vector3, direction?: Vector3, near?: number, far?: number): Raycaster };

  export interface Plane {
    normal: Vector3; constant: number;
    set(normal: Vector3, constant: number): this;
    setComponents(x: number, y: number, z: number, w: number): this;
    setFromNormalAndCoplanarPoint(normal: Vector3, point: Vector3): this;
    distanceToPoint(point: Vector3): number;
    coplanarPoint(target: Vector3): Vector3;
    applyMatrix4(matrix: Matrix4, optionalNormalMatrix?: Matrix4): this;
  }
  export const Plane: { new (normal?: Vector3, constant?: number): Plane };

  export interface Sphere {
    center: Vector3; radius: number;
    set(center: Vector3, radius: number): this;
    copy(s: Sphere): this; clone(): Sphere;
    containsPoint(p: Vector3): boolean;
    intersectsSphere(s: Sphere): boolean;
    applyMatrix4(m: Matrix4): this;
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
    setFromBufferAttribute(attribute: BufferAttribute): this;
    fromBufferAttribute(attribute: BufferAttribute, index: number, offset?: number): this;
    project(camera: Camera): this;
    unproject(camera: Camera): this;
    equals(v: Vector3): boolean;
    toArray(): number[];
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
    setFromUnitVectors(vFrom: Vector3, vTo: Vector3): this;
    fromBufferAttribute(attribute: BufferAttribute, index: number, offset?: number): this;
    multiply(q: Quaternion): this;
    premultiply(q: Quaternion): this;
    invert(): this;
    normalize(): this;
    lerp(q: Quaternion, t: number): this;
    slerp(q: Quaternion, t: number): this;
    angleTo(q: Quaternion): number;
    equals(q: Quaternion): boolean;
  }
  export const Quaternion: { new (x?: number, y?: number, z?: number, w?: number): Quaternion };

  export interface Euler {
    x: number; y: number; z: number; order: string;
    set(x: number, y: number, z: number, order?: string): this;
    copy(e: Euler): this;
    clone(): Euler;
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
    multiplyMatrices(a: Matrix4, b: Matrix4): this;
    compose(position: Vector3, quaternion: Quaternion, scale: Vector3): this;
    decompose(position: Vector3, quaternion: Quaternion, scale: Vector3): this;
    makeRotationAxis(axis: Vector3, angle: number): this;
    makeRotationX(theta: number): this;
    makeRotationY(theta: number): this;
    makeRotationZ(theta: number): this;
    makeRotationFromQuaternion(q: Quaternion): this;
    makeTranslation(x: number, y: number, z: number): this;
    makeScale(x: number, y: number, z: number): this;
    makeBasis(xAxis: Vector3, yAxis: Vector3, zAxis: Vector3): this;
    lookAt(eye: Vector3, target: Vector3, up: Vector3): this;
    invert(): this;
    transpose(): this;
    extractRotation(m: Matrix4): this;
    equals(m: Matrix4): boolean;
  }
  export const Matrix4: { new (): Matrix4 };

  export interface Spherical {
    radius: number; phi: number; theta: number;
    set(radius: number, phi: number, theta: number): this;
    setFromVector3(v: Vector3): this;
    copy(s: Spherical): this;
    clone(): Spherical;
    makeSafe(): this;
  }
  export const Spherical: { new (radius?: number, phi?: number, theta?: number): Spherical };

  export interface Color {
    r: number; g: number; b: number; isColor?: boolean;
    set(color: ColorRepresentation): this;
    setRGB(r: number, g: number, b: number): this;
    setHex(hex: number, colorSpace?: string): this;
    getHex(colorSpace?: string): number;
    getHexString(colorSpace?: string): string;
    getRGB(target?: { r: number; g: number; b: number }): { r: number; g: number; b: number };
    copy(c: Color): this;
    clone(): Color;
    lerp(c: Color, alpha: number): this;
    lerpColors(a: Color, b: Color, alpha: number): this;
    multiplyScalar(s: number): this;
    add(color: Color): this;
    sub(color: Color): this;
    offsetHSL(h: number, s: number, l: number): this;
    equals(c: Color): boolean;
  }
  export const Color: { new (color?: ColorRepresentation): Color };

  export const MathUtils: {
    clamp(value: number, min: number, max: number): number;
    lerp(x: number, y: number, t: number): number;
    damp(x: number, y: number, lambda: number, dt: number): number;
    degToRad(degrees: number): number;
    radToDeg(radians: number): number;
    randFloat(low: number, high: number): number;
    randFloatSpread(range: number): number;
    randInt(low: number, high: number): number;
    euclideanModulo(n: number, m: number): number;
    smoothstep(x: number, min: number, max: number): number;
    smootherstep(x: number, min: number, max: number): number;
    generateUUID(): string;
  };

  /** 三维样条曲线（CatmullRomCurve3 的公共面） */
  export interface Curve {
    arcLengthDivisions: number;
    getPoint(t: number, optionalTarget?: Vector3): Vector3;
    getPointAt(u: number, optionalTarget?: Vector3): Vector3;
    getTangent(t: number, optionalTarget?: Vector3): Vector3;
    getPoints(divisions?: number): Vector3[];
    getSpacedPoints(divisions?: number): Vector3[];
    getLength(): number;
    getLengths(divisions?: number): number[];
    clone(): Curve;
  }
  export interface CatmullRomCurve3 extends Curve {
    points: Vector3[]; closed: boolean; curveType: string; tension: number;
    clone(): CatmullRomCurve3;
  }
  export const CatmullRomCurve3: { new (points?: Vector3[], closed?: boolean, curveType?: string, tension?: number): CatmullRomCurve3 };

  /** P4-WIRE-02：glbAssembly 用于测量模板包围盒（缩放/居中归一） */
  export interface Box3 {
    isBox3?: boolean;
    min: Vector3; max: Vector3;
    set(min: Vector3, max: Vector3): this;
    makeEmpty(): this;
    isEmpty(): boolean;
    expandByObject(object: Object3D, precise?: boolean): this;
    setFromObject(object: Object3D, precise?: boolean): this;
    getSize(target: Vector3): Vector3;
    getCenter(target: Vector3): Vector3;
    containsPoint(point: Vector3): boolean;
    intersectsBox(box: Box3): boolean;
    copy(box: Box3): this;
    clone(): Box3;
  }
  export const Box3: { new (min?: Vector3, max?: Vector3): Box3 };

  // ── G8 细化：几何 / 缓冲区 / 纹理 ──
  /** 几何属性表：常用语义属性显式声明，其余按名称索引 */
  export interface GeometryAttributes {
    position: BufferAttribute;
    normal: BufferAttribute;
    uv: BufferAttribute;
    color?: BufferAttribute;
    skinIndex?: BufferAttribute;
    skinWeight?: BufferAttribute;
    [name: string]: BufferAttribute | undefined;
  }
  export interface BufferGeometry {
    name: string; uuid?: string;
    attributes: GeometryAttributes;
    index: BufferAttribute | null;
    boundingBox: Box3 | null; boundingSphere: Sphere | null;
    groups: { start: number; count: number; materialIndex?: number }[];
    drawRange: { start: number; count: number };
    userData: Record<string, any>;
    setAttribute(name: string, attribute: BufferAttribute): this;
    getAttribute(name: string): BufferAttribute | undefined;
    deleteAttribute(name: string): this;
    hasAttribute(name: string): boolean;
    setIndex(index: BufferAttribute | number[] | null): this;
    getIndex(): BufferAttribute | null;
    computeVertexNormals(): void;
    computeBoundingBox(): void;
    computeBoundingSphere(): void;
    computeTangents?(): void;
    center(): this;
    translate(x: number, y: number, z: number): this;
    rotateX(a: number): this; rotateY(a: number): this; rotateZ(a: number): this;
    scale(x: number, y: number, z: number): this;
    applyMatrix4(matrix: Matrix4): this;
    toNonIndexed(): BufferGeometry;
    dispose(): void;
    clone(): BufferGeometry;
    copy(source: BufferGeometry): this;
  }
  export const BufferGeometry: { new (): BufferGeometry };

  export interface BufferAttribute {
    name?: string;
    array: Float32Array; itemSize: number; count: number; normalized: boolean;
    usage: number; needsUpdate: boolean;
    getX(index: number): number; getY(index: number): number; getZ(index: number): number;
    setX(index: number, x: number): this; setY(index: number, y: number): this; setZ(index: number, z: number): this;
    setXYZ(index: number, x: number, y: number, z: number): this;
    setXY(index: number, x: number, y: number): this;
    applyMatrix4(m: Matrix4): this;
    clone(): BufferAttribute;
  }
  export const BufferAttribute: { new (array: ArrayLike<number>, itemSize: number, normalized?: boolean): BufferAttribute };
  export const Float32BufferAttribute: { new (array: ArrayLike<number>, itemSize: number, normalized?: boolean): BufferAttribute };

  export const BoxGeometry: { new (width?: number, height?: number, depth?: number, widthSegments?: number, heightSegments?: number, depthSegments?: number): BufferGeometry };
  export const PlaneGeometry: { new (width?: number, height?: number, widthSegments?: number, heightSegments?: number): BufferGeometry };
  export const SphereGeometry: { new (radius?: number, widthSegments?: number, heightSegments?: number, phiStart?: number, phiLength?: number, thetaStart?: number, thetaLength?: number): BufferGeometry };
  export const CylinderGeometry: { new (radiusTop?: number, radiusBottom?: number, height?: number, radialSegments?: number, heightSegments?: number, openEnded?: boolean, thetaStart?: number, thetaLength?: number): BufferGeometry };
  export const ConeGeometry: { new (radius?: number, height?: number, radialSegments?: number, heightSegments?: number, openEnded?: boolean, thetaStart?: number, thetaLength?: number): BufferGeometry };
  /** #141 modeling-expert 新增陨石几何：二十面体（值与类型别名都导出，避免 TS2749/TS2339） */
  export const IcosahedronGeometry: { new (radius?: number, detail?: number): BufferGeometry };
  export type IcosahedronGeometry = BufferGeometry;
  export const TorusGeometry: { new (radius?: number, tube?: number, radialSegments?: number, tubularSegments?: number, arc?: number): BufferGeometry };
  export const RingGeometry: { new (innerRadius?: number, outerRadius?: number, thetaSegments?: number, phiSegments?: number, thetaStart?: number, thetaLength?: number): BufferGeometry };
  export const CircleGeometry: { new (radius?: number, segments?: number, thetaStart?: number, thetaLength?: number): BufferGeometry };
  export const LatheGeometry: { new (points?: Vector2[], segments?: number, phiStart?: number, phiLength?: number): BufferGeometry };

  export interface Texture {
    name: string; image: HTMLCanvasElement | OffscreenCanvas | ImageBitmap | ImageData | HTMLImageElement | HTMLVideoElement | null;
    needsUpdate: boolean; colorSpace: string; flipY: boolean;
    minFilter: number; magFilter: number; wrapS: number; wrapT: number;
    repeat: Vector2; offset: Vector2; generateMipmaps: boolean; anisotropy: number;
    dispose(): void;
  }
  export interface CanvasTexture extends Texture {
    clone(): CanvasTexture;
  }
  export const CanvasTexture: { new (canvas?: HTMLCanvasElement | OffscreenCanvas | ImageBitmap | ImageData | HTMLImageElement | HTMLVideoElement): CanvasTexture };

  // ── G8 细化：材质 / 动画 ──
  export interface MaterialParameters {
    name?: string;
    color?: ColorRepresentation;
    opacity?: number; transparent?: boolean; side?: number; blending?: number;
    depthWrite?: boolean; depthTest?: boolean; alphaTest?: number;
    visible?: boolean; toneMapped?: boolean;
    map?: Texture | null; alphaMap?: Texture | null;
    emissive?: ColorRepresentation; emissiveIntensity?: number;
    roughness?: number; metalness?: number;
    vertexColors?: boolean; flatShading?: boolean; wireframe?: boolean;
    size?: number; sizeAttenuation?: boolean;
    userData?: Record<string, any>;
  }
  export interface MaterialBase {
    name: string; uuid?: string;
    color: Color; opacity: number; transparent: boolean; side: number; blending: number;
    depthWrite: boolean; depthTest: boolean; alphaTest: number; visible: boolean; toneMapped: boolean;
    map: Texture | null; alphaMap: Texture | null; emissive?: Color; emissiveIntensity?: number;
    roughness?: number; metalness?: number; vertexColors?: boolean; flatShading?: boolean;
    wireframe?: boolean; needsUpdate: boolean;
    userData: Record<string, any>;
    dispose(): void; clone(): this;
  }
  export interface MeshBasicMaterial extends MaterialBase { isMeshBasicMaterial?: boolean; }
  export const MeshBasicMaterial: { new (parameters?: MaterialParameters): MeshBasicMaterial };
  export interface MeshStandardMaterial extends MaterialBase {
    isMeshStandardMaterial?: boolean;
    emissive: Color; emissiveIntensity: number; roughness: number; metalness: number; flatShading: boolean;
  }
  export const MeshStandardMaterial: { new (parameters?: MaterialParameters): MeshStandardMaterial };
  export interface PointsMaterial extends MaterialBase { isPointsMaterial?: boolean; size: number; sizeAttenuation: boolean; }
  export const PointsMaterial: { new (parameters?: MaterialParameters): PointsMaterial };

  /** 阶段 A（#90 / 91 §2）：ClipBank 的 AnimationMixer 接线层所需最小类型面。 */
  export interface KeyframeTrack {
    name: string; times: Float32Array | number[]; values: Float32Array | number[];
  }
  export interface NumberKeyframeTrack extends KeyframeTrack {
    clone(): NumberKeyframeTrack;
  }
  export const NumberKeyframeTrack: { new (name: string, times: ArrayLike<number> | number[], values: ArrayLike<number> | number[]): NumberKeyframeTrack };
  export interface AnimationClip {
    name: string; duration: number; tracks: KeyframeTrack[]; uuid?: string;
    resetDuration(): void; clone(): AnimationClip;
  }
  export const AnimationClip: { new (name?: string, duration?: number, tracks?: KeyframeTrack[]): AnimationClip };
  export interface AnimationEvent { type: string; action?: AnimationAction; }
  export interface AnimationAction {
    enabled: boolean; paused: boolean; time: number; timeScale: number; weight: number;
    loop: number; clampWhenFinished: boolean;
    play(): this; stop(): this; reset(): this; pause(): this;
    setLoop(mode: number, repetitions?: number): this;
    setEffectiveTimeScale(v: number): this; setEffectiveWeight(v: number): this;
    fadeIn(duration: number): this; fadeOut(duration: number): this;
    crossFadeTo(fadeInAction: AnimationAction, duration: number, warp?: boolean): this;
  }
  export interface AnimationMixer {
    time: number; timeScale: number;
    clipAction(clip: AnimationClip, optionalRoot?: Object3D, blendMode?: number): AnimationAction;
    existingAction(clip: AnimationClip, optionalRoot?: Object3D): AnimationAction | null;
    getRoot(): Object3D;
    stopAllAction(): this;
    update(deltaTime: number): this;
    setTime(timeInSeconds: number): this;
    uncacheClip(clip: AnimationClip): void;
    uncacheRoot(root: Object3D): void;
    addEventListener(type: string, listener: (e: AnimationEvent) => void): void;
    removeEventListener(type: string, listener: (e: AnimationEvent) => void): void;
  }
  export const AnimationMixer: { new (root?: Object3D): AnimationMixer };

  // ── G8 细化：灯光 / 雾 ──
  export interface LightShadow {
    mapSize: Vector2; bias: number; normalBias: number; radius: number;
    autoUpdate: boolean; needsUpdate: boolean;
    intensity?: number; blurSamples?: number;
    camera: ShadowCamera;
    dispose(): void;
  }
  export interface LightBase extends Object3D {
    isLight?: boolean;
    color: Color; intensity: number; target: Object3D; distance?: number; decay?: number;
    groundColor?: Color; castShadow: boolean; shadow?: LightShadow;
  }
  export interface DirectionalLight extends LightBase { isDirectionalLight?: boolean; shadow: LightShadow; }
  export const DirectionalLight: { new (color?: ColorRepresentation, intensity?: number): DirectionalLight };
  export interface PointLight extends LightBase { isPointLight?: boolean; shadow: LightShadow; }
  export const PointLight: { new (color?: ColorRepresentation, intensity?: number, distance?: number, decay?: number): PointLight };
  export interface AmbientLight extends LightBase { isAmbientLight?: boolean; }
  export const AmbientLight: { new (color?: ColorRepresentation, intensity?: number): AmbientLight };
  export interface HemisphereLight extends LightBase { isHemisphereLight?: boolean; }
  export const HemisphereLight: { new (skyColor?: ColorRepresentation, groundColor?: ColorRepresentation, intensity?: number): HemisphereLight };

  export interface FogExp2 {
    name: string; color: Color; density: number;
    clone(): FogExp2;
  }
  export const FogExp2: { new (color?: ColorRepresentation, density?: number): FogExp2 };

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
  import type { Scene, Camera, ColorRepresentation, RendererInfo, WebGPURendererParameters, WebGPURendererShadowMap } from 'three';
  /** r185 WebGPURenderer（L5 双后端；scene.ts 动态 import 使用） */
  export interface WebGPURenderer {
    domElement: HTMLCanvasElement;
    info: RendererInfo;
    shadowMap: WebGPURendererShadowMap;
    backend?: { isWebGLBackend?: boolean; isWebGPUBackend?: boolean };
    outputColorSpace: string; toneMapping: number; toneMappingExposure: number;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    setPixelRatio(value: number): void;
    setClearColor(color: ColorRepresentation, alpha?: number): void;
    render(scene: Scene, camera: Camera): void;
    compile(scene: Scene, camera: Camera): Promise<void> | void;
    init(): Promise<this>;
    dispose(): void;
    clear(): void;
    setAnimationLoop(callback: ((time: number) => void) | null): void;
  }
  export const WebGPURenderer: { new (parameters?: WebGPURendererParameters): WebGPURenderer };
}

declare module 'three/addons/utils/BufferGeometryUtils.js' {
  /** mergeGeometries：boardMesh / pieceFactory 几何合并（属性不一致时返回 null） */
  export function mergeGeometries(geometries: import('three').BufferGeometry[], useGroups?: boolean): import('three').BufferGeometry | null;
}

declare module 'three/addons/controls/OrbitControls.js' {
  /** OrbitControls：scene.ts 轨道控制 */
  export interface OrbitControls {
    object: import('three').Camera;
    domElement: HTMLElement | null;
    target: import('three').Vector3; enabled: boolean; enableDamping: boolean; dampingFactor: number;
    rotateSpeed: number; zoomSpeed: number;
    minDistance: number; maxDistance: number; minPolarAngle: number; maxPolarAngle: number;
    enablePan: boolean; enableZoom: boolean; enableRotate: boolean; autoRotate: boolean; autoRotateSpeed: number;
    update(): boolean; dispose(): void;
    saveState(): void; reset(): void;
    addEventListener(type: string, listener: (e: { type: string }) => void): void;
    removeEventListener(type: string, listener: (e: { type: string }) => void): void;
  }
  export const OrbitControls: { new (camera: import('three').Camera, domElement?: HTMLElement): OrbitControls };
}

declare module 'three/addons/loaders/GLTFLoader.js' {
  /** GLTFLoader：P4-WIRE-02 GLB 装配路径（vendor/three-r185/addons/loaders/，r185 官方件） */
  export interface GLTF {
    scene: import('three').Object3D;
    scenes: import('three').Object3D[];
    animations: import('three').AnimationClip[];
    cameras: import('three').Camera[];
    asset: { generator?: string; version?: string; [key: string]: unknown };
  }
  export interface GLTFLoader {
    load(url: string, onLoad?: (gltf: GLTF) => void, onProgress?: (event: ProgressEvent) => void, onError?: (event: unknown) => void): void;
    parse(data: ArrayBuffer | string, path: string, onLoad?: (gltf: GLTF) => void, onError?: (event: unknown) => void): void;
    setPath(path: string): this;
    setResourcePath(path: string): this;
  }
  export const GLTFLoader: { new (manager?: unknown): GLTFLoader };
}

declare module 'three/addons/utils/SkeletonUtils.js' {
  /** SkeletonUtils.clone：**唯一**能让每个 SkinnedMesh 实例拿到独立骨架的路径 */
  export function clone<T extends import('three').Object3D>(source: T): T;
}
