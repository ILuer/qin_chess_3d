/**
 * src/render/flipSilo.ts —— 秦风·陷棋「发射井井盖」暗棋造型
 *
 * 契约：docs/flip/01-模块契约.md §12
 *   createFlipSilo(file, rank) -> FlipSiloHandle
 *   createFlipSiloTexture()   -> 全局缓存单一 CanvasTexture「秦风陷棋」字样
 *   左瓣「秦风」、右瓣「陷棋」；按盖面规格决定竖排 / 横排；
 *   盖面绕 Y 随视角旋转，文字方向时刻正向可读。
 *
 * 🔴 盲性红线：
 *   root 及全部子孙的 userData 禁出现 type / side / id / pieceType；
 *   root.userData 仅可含 { kind:'flip-silo', cell:{ file, rank } }，
 *   子孙 userData 恒为空对象。32 枚造型/材质完全一致（仅 cell 坐标不同）。
 *   所有动画状态存于闭包，绝不写入 userData。
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  animator, Easing, cloneMaterialsForFade, setTreeOpacity, restoreMaterials
} from './animator.ts';
import type { TweenHandle, MaterialBackup } from './animator.ts';
import { getMaterials, PALETTE } from './materials.ts';
import { TIMING } from '../core/constants.ts';
import { flipToWorld, inFlipBoard } from '../core/flip/constants.ts';

export interface FlipSiloHandle {
  root: THREE.Group;                      // userData 仅可含 { kind:'flip-silo', cell }
  setPressed(pressed: boolean): void;     // 被压状态视觉提示（仍可见、不可点翻）
  open(onReveal?: () => void): void;      // 两瓣对开滑离 → 消隐 → 触发 onReveal
  setSelected(selected: boolean): void;
  faceCamera(camera: THREE.Camera): void; // 盖面绕 Y 朝向相机，文字时刻正向可读
  dispose(): void;
}

/** 32 枚共享几何缓存形状 */
export interface SiloGeos {
  rim: THREE.BufferGeometry; pit: THREE.BufferGeometry; sel: THREE.BufferGeometry;
  leftLeaf: THREE.BufferGeometry; rightLeaf: THREE.BufferGeometry;
  leftSeam: THREE.BufferGeometry; rightSeam: THREE.BufferGeometry;
  pressed: THREE.BufferGeometry;
  glyphLeft: THREE.BufferGeometry; glyphRight: THREE.BufferGeometry;
}

/* ---------------- 尺寸常量（32 枚完全一致） ---------------- */
export const WELL_R = 0.42;
export const LEAF_R = 0.365;
export const LEAF_TH = 0.045;
export const LEAF_Y = 0.034;
export const SLIDE = 0.48;
const GLYPH_W = LEAF_R;
const GLYPH_H = LEAF_R * 2;
/** 盖面高宽比足以竖排两字时走「秦风 / 陷棋」左右竖排；否则同两词左右横排 */
const VERTICAL_COLUMNS = GLYPH_H >= GLYPH_W * 1.8;
const TEX_SIZE = 512;

/* ---------------- 单一共享贴图缓存 ---------------- */

let _siloTexture: THREE.CanvasTexture | null = null;

/** 按 createTextTexture 同源字风在 canvas 上刻单字（描边 + 阴影 + 鎏金辉） */
function drawGlyph(ctx: CanvasRenderingContext2D, ch: string, x: number, y: number, fs: number): void {
  const color = '#e8d8a8';
  ctx.font = '700 ' + Math.round(fs) + 'px "STKaiti","KaiTi","STSong","SimSun","Songti SC",serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.9)';
  ctx.shadowBlur = fs * 0.14;
  ctx.shadowOffsetY = fs * 0.035;
  ctx.fillStyle = color;
  ctx.fillText(ch, x, y);
  ctx.restore();
  ctx.save();
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.strokeText(ch, x, y);
  ctx.restore();
  ctx.save();
  ctx.lineWidth = Math.max(2, fs * 0.028);
  ctx.strokeStyle = PALETTE.gold;
  ctx.globalAlpha = 0.55;
  ctx.strokeText(ch, x, y);
  ctx.restore();
}

/**
 * 「秦风陷棋」四字刻纹：左半贴图对应左瓣、右半对应右瓣（见 makeGlyphPlane）。
 * 规格高宽比 ≥1.8 时每行两字竖排：左瓣「秦风」、右瓣「陷棋」；
 * 否则两词各自横排于本瓣。全局缓存单一 CanvasTexture，与 32 枚井盖共享。
 */
export function createFlipSiloTexture(): THREE.CanvasTexture {
  if (!_siloTexture) {
    const cv = document.createElement('canvas');
    cv.width = TEX_SIZE;
    cv.height = TEX_SIZE;
    const ctx = cv.getContext('2d')!;
    ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
    const leftX = TEX_SIZE * 0.25;
    const rightX = TEX_SIZE * 0.75;
    if (VERTICAL_COLUMNS) {
      const fs = TEX_SIZE * 0.29;
      const topY = TEX_SIZE * 0.30;
      const botY = TEX_SIZE * 0.70;
      drawGlyph(ctx, '秦', leftX, topY, fs);
      drawGlyph(ctx, '风', leftX, botY, fs);
      drawGlyph(ctx, '陷', rightX, topY, fs);
      drawGlyph(ctx, '棋', rightX, botY, fs);
    } else {
      const fs = TEX_SIZE * 0.22;
      const y = TEX_SIZE * 0.5;
      drawGlyph(ctx, '秦', leftX - fs * 0.55, y, fs);
      drawGlyph(ctx, '风', leftX + fs * 0.55, y, fs);
      drawGlyph(ctx, '陷', rightX - fs * 0.55, y, fs);
      drawGlyph(ctx, '棋', rightX + fs * 0.55, y, fs);
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = false;
    tex.minFilter = 9729; // LinearFilter：同 createTextTexture，消透明区黑雾
    tex.needsUpdate = true;
    _siloTexture = tex;
  }
  return _siloTexture;
}

/* ---------------- 32 枚共享几何缓存（性能：避免 32×11 份重复 buffer） ---------------- */
let _geos: SiloGeos | null = null;

function makeGlyphGeo(side: -1 | 1): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(GLYPH_W, GLYPH_H);
  const uv = g.attributes.uv;
  for (let i = 0; i < uv.count; i++) {
    const u: number = uv.getX(i);
    uv.setX(i, side < 0 ? u * 0.5 : 0.5 + u * 0.5);
  }
  uv.needsUpdate = true;
  g.rotateX(-Math.PI / 2);
  g.translate(side * (LEAF_R / 2), LEAF_Y + LEAF_TH / 2 + 0.004, 0);
  return g;
}

export function siloGeos(): SiloGeos {
  if (_geos) return _geos;
  const rim = new THREE.TorusGeometry(WELL_R, 0.042, 8, 28);
  rim.rotateX(Math.PI / 2); rim.translate(0, 0.045, 0);
  const pit = new THREE.CircleGeometry(LEAF_R + 0.02, 28);
  pit.rotateX(-Math.PI / 2); pit.translate(0, 0.008, 0);
  const sel = new THREE.RingGeometry(WELL_R + 0.02, WELL_R + 0.075, 28);
  sel.rotateX(-Math.PI / 2); sel.translate(0, 0.012, 0);
  const leftLeaf = new THREE.CylinderGeometry(LEAF_R, LEAF_R, LEAF_TH, 24, 1, false, Math.PI, Math.PI);
  leftLeaf.translate(0, LEAF_Y, 0);
  const rightLeaf = new THREE.CylinderGeometry(LEAF_R, LEAF_R, LEAF_TH, 24, 1, false, 0, Math.PI);
  rightLeaf.translate(0, LEAF_Y, 0);
  const seam = new THREE.BoxGeometry(0.012, LEAF_TH + 0.004, LEAF_R * 2 - 0.02);
  seam.translate(0, LEAF_Y, 0);
  const leftSeam = seam.clone(); leftSeam.translate(-0.006, 0, 0);
  const rightSeam = seam.clone(); rightSeam.translate(0.006, 0, 0);
  seam.dispose();
  const markY = LEAF_Y + LEAF_TH / 2 + 0.008;
  const b1 = new THREE.BoxGeometry(0.40, 0.012, 0.028);
  b1.rotateY(Math.PI / 4); b1.translate(0, markY, 0);
  const b2 = new THREE.BoxGeometry(0.40, 0.012, 0.028);
  b2.rotateY(-Math.PI / 4); b2.translate(0, markY, 0);
  const sealMark = new THREE.BoxGeometry(0.10, 0.014, 0.10);
  sealMark.rotateY(Math.PI / 4); sealMark.translate(0, markY + 0.004, 0);
  const pressed = mergeGeometries([b1, b2, sealMark], false);
  b1.dispose(); b2.dispose(); sealMark.dispose();
  _geos = {
    rim, pit, sel, leftLeaf, rightLeaf, leftSeam, rightSeam, pressed: pressed!,
    glyphLeft: makeGlyphGeo(-1), glyphRight: makeGlyphGeo(1)
  };
  return _geos;
}

function makeGlyphPlane(side: -1 | 1, mat: THREE.MaterialBase): THREE.Mesh {
  const g = siloGeos();
  const m = new THREE.Mesh(side < 0 ? g.glyphLeft : g.glyphRight, mat);
  m.name = side < 0 ? 'siloGlyphLeft' : 'siloGlyphRight';
  m.castShadow = false;
  m.receiveShadow = false;
  m.renderOrder = 2;
  return m;
}

/** 被压住的「锁纹」十字封记（仅表示公开态 pressed，无任何身份信息） */
function makePressedMark(mat: THREE.MaterialBase): THREE.Mesh {
  const m = new THREE.Mesh(siloGeos().pressed, mat);
  m.name = 'siloPressedMark';
  m.visible = false;
  m.castShadow = false;
  m.receiveShadow = false;
  return m;
}

/* ============================================================
 * createFlipSilo()
 * ============================================================ */

export function createFlipSilo(file: number, rank: number): FlipSiloHandle {
  if (!inFlipBoard(file, rank)) {
    throw new RangeError(`createFlipSilo 越界：(${file},${rank})`);
  }
  const pos = flipToWorld(file, rank);
  const M = getMaterials();
  const tex = createFlipSiloTexture();

  // 每枚井盖独占材质副本（共享贴图不复制）：open() 的淡出只作用于本枚，
  // dispose() 可安全释放这些专属材质而不影响共享材质库。
  const rimMat: THREE.MeshStandardMaterial = M.common.bronze.clone();
  const pitMat: THREE.MeshStandardMaterial = M.common.ink.clone();
  const leafMat: THREE.MeshStandardMaterial = M.common.bronzeDark.clone();
  const seamMat: THREE.MeshStandardMaterial = M.board.frameGold.clone();
  const glyphMat: THREE.MeshStandardMaterial = new THREE.MeshStandardMaterial({
    map: tex,
    color: new THREE.Color(0xffffff),
    transparent: true,
    roughness: 0.45,
    metalness: 0.35,
    depthWrite: false,
    side: THREE.FrontSide
  });
  const selectMat: THREE.MeshStandardMaterial = M.fx.selectRing.clone();
  const pressedMat: THREE.MeshStandardMaterial = M.board.frame.clone();
  pressedMat.color.multiplyScalar(0.72);

  const rimBaseColor: THREE.Color = rimMat.color.clone();
  const leafBaseColor: THREE.Color = leafMat.color.clone();

  /* ---- 根 Group：🔴 userData 只允许 kind / cell ---- */
  const root = new THREE.Group();
  root.name = 'flipSilo';
  root.position.set(pos.x, 0, pos.z);
  root.userData = { kind: 'flip-silo', cell: { file, rank } };

  const G = siloGeos();

  /* ---- 井口：深色内凹环 + 井底暗面 ---- */
  const rim = new THREE.Mesh(G.rim, rimMat);
  rim.name = 'siloWellRim';
  rim.castShadow = false;
  rim.receiveShadow = true;
  root.add(rim);

  const pit = new THREE.Mesh(G.pit, pitMat);
  pit.name = 'siloWellPit';
  pit.castShadow = false;
  pit.receiveShadow = false;
  root.add(pit);

  /* ---- 选中光环（默认隐藏） ---- */
  const selectRing = new THREE.Mesh(G.sel, selectMat);
  selectRing.name = 'siloSelectRing';
  selectRing.visible = false;
  selectRing.castShadow = false;
  selectRing.receiveShadow = false;
  root.add(selectRing);

  /* ---- 两瓣对开井盖 ---- */
  const coverGroup = new THREE.Group();
  coverGroup.name = 'siloCover';
  root.add(coverGroup);

  const leftGroup = new THREE.Group();
  leftGroup.name = 'siloLeafLeft';
  const rightGroup = new THREE.Group();
  rightGroup.name = 'siloLeafRight';

  // CylinderGeometry: x = r·sinθ, z = r·cosθ ⇒ θ∈[0,π] 为 +X 半，θ∈[π,2π] 为 −X 半
  const leftLeaf = new THREE.Mesh(G.leftLeaf, leafMat);
  leftLeaf.name = 'siloLeafLeftBody';
  leftLeaf.castShadow = true;
  leftLeaf.receiveShadow = true;
  leftGroup.add(leftLeaf);

  const rightLeaf = new THREE.Mesh(G.rightLeaf, leafMat);
  rightLeaf.name = 'siloLeafRightBody';
  rightLeaf.castShadow = true;
  rightLeaf.receiveShadow = true;
  rightGroup.add(rightLeaf);

  // 中缝鎏金压条（贴合对开切面）
  const leftSeam = new THREE.Mesh(G.leftSeam, seamMat);
  leftSeam.name = 'siloSeamLeft';
  leftSeam.castShadow = false;
  leftGroup.add(leftSeam);
  const rightSeam = new THREE.Mesh(G.rightSeam, seamMat);
  rightSeam.name = 'siloSeamRight';
  rightSeam.castShadow = false;
  rightGroup.add(rightSeam);

  leftGroup.add(makeGlyphPlane(-1, glyphMat));
  rightGroup.add(makeGlyphPlane(1, glyphMat));
  coverGroup.add(leftGroup, rightGroup);
  coverGroup.add(makePressedMark(pressedMat));

  /* ---- 闭包状态（严禁写入 userData） ---- */
  let disposed = false;
  let opened = false;
  let pressed = false;
  let selected = false;
  let tweenHandle: TweenHandle | null = null;
  let fadeBackup: MaterialBackup[] | null = null;
  let lastYaw = NaN;

  /**
   * 盖面字头（-Z）始终背向相机、左瓣始终在屏幕左：
   * 相机在父空间相对本井盖的水平方向 d=(dx,dz) ⇒ yaw=atan2(dx,dz)。
   * 旋转整个圆形盖面（而非单块文字平面），保证两瓣半圆与文字边缘严格贴合。
   */
  function faceCamera(camera: THREE.Camera): void {
    if (disposed || opened || !root.parent || !camera?.getWorldPosition) return;
    const p = camera.getWorldPosition(new THREE.Vector3());
    root.parent.updateWorldMatrix(true, false);
    root.parent.worldToLocal(p);
    const dx = p.x - root.position.x;
    const dz = p.z - root.position.z;
    if (dx * dx + dz * dz < 1e-8) return;
    const yaw = Math.atan2(dx, dz);
    if (Number.isFinite(lastYaw) && Math.abs(yaw - lastYaw) < 0.004) return;
    lastYaw = yaw;
    coverGroup.rotation.y = yaw;
  }

  function setPressed(next: boolean): void {
    pressed = !!next;
    if (disposed || opened) return;
    leafMat.color.copy(leafBaseColor).multiplyScalar(pressed ? 0.55 : 1);
    rimMat.color.copy(rimBaseColor).multiplyScalar(pressed ? 0.70 : 1);
    glyphMat.color.setHex(pressed ? 0x887c62 : 0xffffff);
    coverGroup.children.find((c) => c.name === 'siloPressedMark')!.visible = pressed;
  }

  function setSelected(next: boolean): void {
    selected = !!next;
    if (disposed || opened) { selectRing.visible = false; return; }
    selectRing.visible = selected;
    rimMat.emissive.setHex(selected ? 0x3a2a08 : 0x000000);
  }

  function open(onReveal?: () => void): void {
    if (disposed) return;
    if (opened) { if (onReveal) onReveal(); return; }
    opened = true;
    selectRing.visible = false;
    const mark = coverGroup.children.find((c) => c.name === 'siloPressedMark');
    if (mark) mark.visible = false;
    fadeBackup = cloneMaterialsForFade(coverGroup);

    tweenHandle = animator.add({
      duration: TIMING.moveDuration,
      lock: true,
      easing: Easing.easeInOutCubic,
      onUpdate: (t: number) => {
        if (disposed) return;
        const shift = SLIDE * t;
        const s = Math.max(0.0001, 1 - t);
        leftGroup.position.x = -shift;
        rightGroup.position.x = shift;
        leftGroup.scale.setScalar(s);
        rightGroup.scale.setScalar(s);
        setTreeOpacity(coverGroup, Math.max(0, 1 - t));
      },
      onComplete: () => {
        if (disposed) return;
        coverGroup.visible = false;
        restoreMaterials(fadeBackup);
        fadeBackup = null;
        tweenHandle = null;
        if (onReveal) onReveal();
      }
    });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (tweenHandle) { animator.kill(tweenHandle); tweenHandle = null; }
    if (fadeBackup) { restoreMaterials(fadeBackup); fadeBackup = null; }
    const mats = new Set<THREE.MaterialBase>();
    root.traverse((o: THREE.Object3D) => {
      const mat = (o as THREE.Mesh).material;
      if (mat) {
        const arr = Array.isArray(mat) ? mat : [mat];
        for (const m of arr) if (m) mats.add(m);
      }
    });
    // 几何与贴图为 32 枚井盖共享缓存，此处只释放本枚专属材质
    for (const m of mats) m.dispose();
    if (root.parent) root.parent.remove(root);
  }

  // 初始状态应用一次，确保 pressed/selected 标志与视觉一致
  setPressed(false);
  setSelected(false);

  return { root, setPressed, open, setSelected, faceCamera, dispose };
}
