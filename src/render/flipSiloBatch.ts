/**
 * src/render/flipSiloBatch.ts —— 陷棋 32 枚井盖 InstancedMesh 合批
 *
 * 背景：原每枚井盖 10 个独立 Mesh × 32 = 320 draw calls（实测陷棋态 346 dc），
 *       成为陷棋主要渲染瓶颈。本模块把 10 类几何各自跨 32 枚实例化为 10 个
 *       InstancedMesh ⇒ 井盖 320 → 10 dc（−97%），整盘约 346 → ~40 dc。
 *
 * 盲性红线（继承 flipSilo.ts）：实例矩阵/颜色只表达公开态（pressed/selected/open），
 * 绝不携带暗棋身份；32 枚外观完全一致，所有动画状态存于闭包/状态数组。
 */
import * as THREE from 'three';
import { animator, Easing } from './animator.ts';
import { getMaterials, PALETTE } from './materials.ts';
import { TIMING } from '../core/constants.ts';
import { flipIndex, inFlipBoard } from '../core/flip/constants.ts';
import { createFlipSiloTexture, siloGeos, SLIDE } from './flipSilo.ts';

export interface FlipSiloHandle {
  root: THREE.Group;                      // 兼容字段：仅供锚点读取，不再单独 add 到场景
  setPressed(pressed: boolean): void;
  open(onReveal?: () => void): void;
  setSelected(selected: boolean): void;
  faceCamera(camera: THREE.Camera): void;
  dispose(): void;
}

export interface FlipSiloBatch {
  root: THREE.Group;                      // 一次性 add 到 boardGroup
  get(file: number, rank: number): FlipSiloHandle;
  faceAll(camera: THREE.Camera): void;
  /** 转场盖落：设置单枚盖板离盘高度（0=落位） */
  setDrop(file: number, rank: number, y: number): void;
  /** 转场盖落：批量设置全部 32 枚盖板离盘高度 */
  setDropAll(y: number): void;
  /** 转场掀盖：单格整座井（含井口环）隐去 */
  hideSlot(file: number, rank: number): void;
  /** 该格是否已翻开（无盖板，仅有井口环与明棋） */
  isOpen(file: number, rank: number): boolean;
  /** 已翻开井口环的渐隐收缩（0=消失，1=原尺寸） */
  setWellFade(file: number, rank: number, fade: number): void;
  reset(): void;
  dispose(): void;
}

interface Slot {
  pressed: boolean;
  selected: boolean;
  opened: boolean;
  yaw: number;
  shift: number;
  scale: number;
  fade: number;
  /** 盖板离盘高度（逐排盖落转场用；0=落位，正值=悬空） */
  dropY: number;
  /** 待落位期间整座井（含井口环/井底）隐藏，保证折叠展开后是空棋盘 */
  dropHidden: boolean;
  /** 已翻开井口环的渐隐比例（1=原尺寸，0=彻底消失） */
  wellScale: number;
}

const DYNAMIC_KEYS = ['leftLeaf', 'leftSeam', 'glyphLeft', 'rightLeaf', 'rightSeam', 'glyphRight'] as const;
const STATIC_KEYS = ['rim', 'pit', 'sel', 'pressed'] as const;
const ALL_KEYS = [...STATIC_KEYS, ...DYNAMIC_KEYS] as const;

export function createFlipSiloBatch(): FlipSiloBatch {
  const G = siloGeos();
  const M = getMaterials();
  const tex = createFlipSiloTexture();

  const mat: {
    rim: THREE.MeshStandardMaterial; pit: THREE.MeshStandardMaterial; sel: THREE.MeshStandardMaterial;
    pressed: THREE.MeshStandardMaterial; leaf: THREE.MeshStandardMaterial; seam: THREE.MeshStandardMaterial;
    glyph: THREE.MeshStandardMaterial;
  } = {
    rim: M.common.bronze.clone(),
    pit: M.common.ink.clone(),
    sel: M.fx.selectRing.clone(),
    pressed: M.board.frame.clone(),
    leaf: M.common.bronzeDark.clone(),
    seam: M.board.frameGold.clone(),
    glyph: new THREE.MeshStandardMaterial({
      map: tex, color: new THREE.Color(0xffffff), transparent: true,
      roughness: 0.45, metalness: 0.35, depthWrite: false, side: THREE.FrontSide
    })
  };
  mat.pressed.color.multiplyScalar(0.72);

  const root = new THREE.Group();
  root.name = 'flipSiloBatch';
  const meshes: Record<string, THREE.InstancedMesh> = {};
  const mapMat = (k: string): THREE.MeshStandardMaterial => k === 'rim' ? mat.rim : k === 'pit' ? mat.pit
    : k === 'sel' ? mat.sel : k === 'pressed' ? mat.pressed
      : k === 'leaf' || k === 'leftLeaf' || k === 'rightLeaf' ? mat.leaf
        : k === 'seam' || k === 'leftSeam' || k === 'rightSeam' ? mat.seam : mat.glyph;

  for (const k of ALL_KEYS) {
    const geoKey = k === 'leftLeaf' || k === 'rightLeaf' ? k : k;
    const im = new THREE.InstancedMesh(G[geoKey], mapMat(k), 32);
    im.name = 'siloBatch_' + k;
    im.frustumCulled = false;
    im.castShadow = (k === 'leftLeaf' || k === 'rightLeaf');
    im.receiveShadow = (k === 'leftLeaf' || k === 'rightLeaf' || k === 'rim');
    im.renderOrder = k.startsWith('glyph') ? 2 : 0;
    const white = new THREE.Color(0xffffff);
    for (let i = 0; i < 32; i++) im.setColorAt(i, white);
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    meshes[k] = im;
    root.add(im);
  }

  const slots: Slot[] = Array.from({ length: 32 }, () => ({
    pressed: false, selected: false, opened: false,
    yaw: 0, shift: 0, scale: 1, fade: 1, dropY: 0, dropHidden: false, wellScale: 1
  }));
  const pos: THREE.Vector3[] = Array.from({ length: 32 }, (_, i) => {
    const file = i % 4, rank = Math.floor(i / 4);
    return new THREE.Vector3((file - 1.5), 0, (rank - 3.5));
  });

  const _m = new THREE.Matrix4();
  const _q = new THREE.Quaternion();
  const _qId = new THREE.Quaternion();    // 局部平移/缩放用单位四元数，绝不复用 _q（会把 yaw 清成 identity）
  const _yAxis = new THREE.Vector3(0, 1, 0);
  const _t = new THREE.Vector3();
  const _s = new THREE.Vector3();
  const _col = new THREE.Color();
  const _mLocal = new THREE.Matrix4();
  const _tLocal = new THREE.Vector3();

  function updateInstance(i: number): void {
    const st = slots[i]!;
    const p = pos[i]!;
    // 静态层：rim/pit/sel 井口常驻；pressed 锁纹随盖板起落。
    // 盖落转场未轮到该格时 dropHidden=true ⇒ 整座井（含井口环/井底）全部隐藏，棋盘为空；
    // 轮到该格后整座井（含井口环/井底）随盖板一起从高处落位，井口环绝不先于盖板贴盘。
    for (const k of STATIC_KEYS) {
      const show = !st.dropHidden && (k === 'sel' ? (st.selected && !st.opened)
        : k === 'pressed' ? (st.pressed && !st.opened) : true);
      const sc = show ? Math.max(0.00001, st.wellScale) : 0.00001;
      _t.copy(p);
      _t.y += st.dropY;
      _m.compose(_t, _q.identity(), _s.set(sc, sc, sc));
      meshes[k]!.setMatrixAt(i, _m);
    }
    // 动态层：绕盖心 yaw 旋转；左瓣 -shift、右瓣 +shift；open 时缩放到 0；dropY 驱动逐排盖落
    _q.setFromAxisAngle(_yAxis, st.yaw);
    const sc = st.dropHidden ? 0.00001 : Math.max(0.00001, st.scale);
    for (const k of DYNAMIC_KEYS) {
      const side = k.startsWith('left') ? -1 : 1;
      _tLocal.set(side * st.shift, 0, 0);
      _mLocal.compose(_tLocal, _qId, _s.set(sc, sc, sc));
      _t.copy(p);
      _t.y += st.dropY;
      _m.compose(_t, _q, _s.set(1, 1, 1)).multiply(_mLocal);
      meshes[k]!.setMatrixAt(i, _m);
      // 淡出以逐实例颜色渐暗近似（open 末尾 scale→0 彻底消隐）
      const f = Math.max(0.001, st.fade);
      if (st.pressed && !st.opened) _col.setRGB(0.54 * f, 0.49 * f, 0.39 * f);
      else _col.setRGB(f, f, f);
      meshes[k]!.setColorAt(i, _col);
    }
    for (const k of ALL_KEYS) meshes[k]!.instanceMatrix.needsUpdate = true;
    for (const k of DYNAMIC_KEYS) if (meshes[k]!.instanceColor) meshes[k]!.instanceColor!.needsUpdate = true;
    if (st.selected && !st.opened) {
      _col.setHex(0x3a2a08).add(new THREE.Color(0xffffff));
      meshes.rim!.setColorAt(i, _col.setRGB(1.23, 1.16, 1.0));
    } else {
      const d = st.pressed ? 0.70 : 1;
      meshes.rim!.setColorAt(i, _col.setRGB(d, d, d));
    }
    if (meshes.rim!.instanceColor) meshes.rim!.instanceColor!.needsUpdate = true;
  }

  function setDrop(file: number, rank: number, y: number): void {
    if (!inFlipBoard(file, rank)) return;
    const i = flipIndex(file, rank);
    slots[i]!.dropY = y;
    slots[i]!.dropHidden = false;   // 该格开始落位 ⇒ 整座井从高处显现
    updateInstance(i);
  }

  function setDropAll(y: number): void {
    for (let i = 0; i < 32; i++) {
      slots[i]!.dropY = y;
      slots[i]!.dropHidden = true;  // 全部待落 ⇒ 空棋盘
      updateInstance(i);
    }
  }

  function hideSlot(file: number, rank: number): void {
    if (!inFlipBoard(file, rank)) return;
    const i = flipIndex(file, rank);
    slots[i]!.dropHidden = true;
    slots[i]!.dropY = 0;
    slots[i]!.wellScale = 1;
    updateInstance(i);
  }

  function isOpen(file: number, rank: number): boolean {
    return inFlipBoard(file, rank) && slots[flipIndex(file, rank)]!.opened;
  }

  function setWellFade(file: number, rank: number, fade: number): void {
    if (!inFlipBoard(file, rank)) return;
    const i = flipIndex(file, rank);
    slots[i]!.wellScale = Math.max(0.00001, fade);
    updateInstance(i);
  }

  function reset(): void {
    for (let i = 0; i < 32; i++) {
      const st = slots[i]!;
      st.pressed = false; st.selected = false; st.opened = false;
      st.yaw = 0; st.shift = 0; st.scale = 1; st.fade = 1; st.dropY = 0; st.dropHidden = false; st.wellScale = 1;
      updateInstance(i);
    }
  }
  reset();

  function faceAll(camera: THREE.Camera): void {
    if (!root.parent || !camera?.getWorldPosition) return;
    const p = camera.getWorldPosition(new THREE.Vector3());
    root.parent.updateWorldMatrix(true, false);
    root.parent.worldToLocal(p);
    let dirty = false;
    for (let i = 0; i < 32; i++) {
      const st = slots[i]!;
      if (st.opened) continue;
      const dx = p.x - pos[i]!.x;
      const dz = p.z - pos[i]!.z;
      if (dx * dx + dz * dz < 1e-8) continue;
      const yaw = Math.atan2(dx, dz);
      if (Math.abs(yaw - st.yaw) < 0.004) continue;
      st.yaw = yaw;
      updateInstance(i);
      dirty = true;
    }
    void dirty;
  }

  function dispose(): void {
    for (const k of ALL_KEYS) {
      const im = meshes[k];
      if (!im) continue;
      if (im.parent) im.parent.remove(im);
      im.dispose();
    }
    for (const v of Object.values(mat)) v.dispose();
    if (root.parent) root.parent.remove(root);
  }

  const handles = new Map<number, FlipSiloHandle>();
  function get(file: number, rank: number): FlipSiloHandle {
    if (!inFlipBoard(file, rank)) throw new RangeError(`createFlipSilo 越界：(${file},${rank})`);
    const i = flipIndex(file, rank);
    let h = handles.get(i);
    if (h) return h;
    const anchor = new THREE.Group();
    anchor.position.copy(pos[i]!);
    const st = slots[i]!;
    // 已翻开格被重建句柄（如悔棋回退到暗格）时，恢复完整可见盖板
    st.opened = false;
    st.scale = 1;
    st.fade = 1;
    st.shift = 0;
    st.wellScale = 1;
    st.dropY = 0;
    st.dropHidden = false;
    h = {
      root: anchor,
      setPressed(v: boolean) { st.pressed = !!v; updateInstance(i); },
      setSelected(v: boolean) { st.selected = !!v; updateInstance(i); },
      open(onReveal?: () => void) {
        if (st.opened) { if (onReveal) onReveal(); return; }
        st.opened = true;
        st.selected = false;
        st.pressed = false;
        updateInstance(i);
        animator.add({
          duration: TIMING.moveDuration,
          lock: true,
          easing: Easing.easeInOutCubic,
          onUpdate: (t: number) => {
            st.shift = SLIDE * t;
            st.scale = Math.max(0.0001, 1 - t);
            st.fade = Math.max(0.001, 1 - t);
            // 井盖自中缝分开的同时，井口环/井底一并收没，整座井随棋子升起彻底消失
            st.wellScale = Math.max(0.00001, 1 - t);
            updateInstance(i);
          },
          onComplete: () => {
            st.scale = 0.00001;
            st.fade = 0.001;
            st.wellScale = 0.00001;
            updateInstance(i);
            if (onReveal) onReveal();
          }
        });
      },
      faceCamera(camera: THREE.Camera) { faceAll(camera); },
      dispose() {
        handles.delete(i);
        st.pressed = false; st.selected = false; st.yaw = 0; st.shift = 0;
        if (st.opened) {
          // 🔴 已翻开格：refreshCell 释放句柄时绝不能复位成可见盖板，
          //    否则「翻转过的井盖」会重新出现且不随切玩法退场消失；
          //    仅保留井口环，待切玩法时由 setWellFade / hideSlot 收没。
          st.scale = 0.00001; st.fade = 0.001; st.dropY = 0; st.dropHidden = false;
        } else {
          st.scale = 1; st.fade = 1; st.dropY = 0; st.dropHidden = false; st.wellScale = 1;
        }
        updateInstance(i);
      }
    };
    handles.set(i, h);
    return h;
  }

  return { root, get, faceAll, setDrop, setDropAll, hideSlot, isOpen, setWellFade, reset, dispose };
}
