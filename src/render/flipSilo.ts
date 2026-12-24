/**
 * src/render/flipSilo.ts —— 秦风·迷阵「发射井井盖」暗棋造型
 *
 * 契约：docs/flip/01-模块契约.md §12
 *   createFlipSilo(file, rank) -> FlipSiloHandle
 *   createFlipSiloTexture()   -> 全局缓存单一 CanvasTexture「迷阵」字样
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
import { createTextTexture, getMaterials, PALETTE } from './materials.ts';
import { TIMING } from '../core/constants.ts';
import { flipToWorld, inFlipBoard } from '../core/flip/constants.ts';

export interface FlipSiloHandle {
  root: any;                              // THREE.Group，userData 仅可含 { kind:'flip-silo', cell }
  setPressed(pressed: boolean): void;     // 被压状态视觉提示（仍可见、不可点翻）
  open(onReveal?: () => void): void;      // 两瓣对开滑离 → 消隐 → 触发 onReveal
  setSelected(selected: boolean): void;
  dispose(): void;
}

/* ---------------- 单一共享贴图缓存 ---------------- */

let _siloTexture: any = null;

/** 「迷阵」二字刻纹贴图：走现有 createTextTexture 材质层，全局缓存单一贴图 */
export function createFlipSiloTexture(): any {
  if (!_siloTexture) {
    // 128? 不：512² 与现有河界文字同源；字号与字距使两字中心落在 u≈0.25 / 0.75，
    // 恰好分别映射到左/右半圆井盖的中心（见 makeGlyphPlane）。
    _siloTexture = createTextTexture('迷阵', {
      w: 512,
      h: 512,
      color: '#e8d8a8',
      shadow: 'rgba(0,0,0,0.9)',
      glow: PALETTE.gold,
      fontSize: 210,
      letterSpacing: 0.20
    });
  }
  return _siloTexture;
}

/* ---------------- 尺寸常量（32 枚完全一致） ---------------- */
const WELL_R = 0.42;
const LEAF_R = 0.365;
const LEAF_TH = 0.045;
const LEAF_Y = 0.034;
const SLIDE = 0.48;

/** 半圆盖面上的半幅「迷/阵」文字平面（左瓣取 u∈[0,.5]，右瓣取 u∈[.5,1]） */
function makeGlyphPlane(side: -1 | 1, mat: any): any {
  const g = new THREE.PlaneGeometry(LEAF_R, LEAF_R * 2);
  const uv = g.attributes.uv;
  for (let i = 0; i < uv.count; i++) {
    const u: number = uv.getX(i);
    uv.setX(i, side < 0 ? u * 0.5 : 0.5 + u * 0.5);
  }
  uv.needsUpdate = true;
  g.rotateX(-Math.PI / 2);
  g.translate(side * (LEAF_R / 2), LEAF_Y + LEAF_TH / 2 + 0.004, 0);
  const m = new THREE.Mesh(g, mat);
  m.name = side < 0 ? 'siloGlyphLeft' : 'siloGlyphRight';
  m.castShadow = false;
  m.receiveShadow = false;
  m.renderOrder = 2;
  return m;
}

/** 被压住的「锁纹」十字封记（仅表示公开态 pressed，无任何身份信息） */
function makePressedMark(mat: any): any {
  const markY = LEAF_Y + LEAF_TH / 2 + 0.008;
  const b1 = new THREE.BoxGeometry(0.40, 0.012, 0.028);
  b1.rotateY(Math.PI / 4); b1.translate(0, markY, 0);
  const b2 = new THREE.BoxGeometry(0.40, 0.012, 0.028);
  b2.rotateY(-Math.PI / 4); b2.translate(0, markY, 0);
  const seal = new THREE.BoxGeometry(0.10, 0.014, 0.10);
  seal.rotateY(Math.PI / 4); seal.translate(0, markY + 0.004, 0);
  const geo = mergeGeometries([b1, b2, seal], false);
  b1.dispose(); b2.dispose(); seal.dispose();
  const m = new THREE.Mesh(geo, mat);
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
  const rimMat: any = M.common.bronze.clone();
  const pitMat: any = M.common.ink.clone();
  const leafMat: any = M.common.bronzeDark.clone();
  const seamMat: any = M.board.frameGold.clone();
  const glyphMat: any = new THREE.MeshStandardMaterial({
    map: tex,
    color: new THREE.Color(0xffffff),
    transparent: true,
    roughness: 0.45,
    metalness: 0.35,
    depthWrite: false,
    side: THREE.FrontSide
  });
  const selectMat: any = M.fx.selectRing.clone();
  const pressedMat: any = M.board.frame.clone();
  pressedMat.color.multiplyScalar(0.72);

  const rimBaseColor: any = rimMat.color.clone();
  const leafBaseColor: any = leafMat.color.clone();

  /* ---- 根 Group：🔴 userData 只允许 kind / cell ---- */
  const root = new THREE.Group();
  root.name = 'flipSilo';
  root.position.set(pos.x, 0, pos.z);
  root.userData = { kind: 'flip-silo', cell: { file, rank } };

  /* ---- 井口：深色内凹环 + 井底暗面 ---- */
  const rimGeo = new THREE.TorusGeometry(WELL_R, 0.042, 8, 28);
  rimGeo.rotateX(Math.PI / 2);
  rimGeo.translate(0, 0.045, 0);
  const rim = new THREE.Mesh(rimGeo, rimMat);
  rim.name = 'siloWellRim';
  rim.castShadow = false;
  rim.receiveShadow = true;
  root.add(rim);

  const pitGeo = new THREE.CircleGeometry(LEAF_R + 0.02, 28);
  pitGeo.rotateX(-Math.PI / 2);
  pitGeo.translate(0, 0.008, 0);
  const pit = new THREE.Mesh(pitGeo, pitMat);
  pit.name = 'siloWellPit';
  pit.castShadow = false;
  pit.receiveShadow = false;
  root.add(pit);

  /* ---- 选中光环（默认隐藏） ---- */
  const selGeo = new THREE.RingGeometry(WELL_R + 0.02, WELL_R + 0.075, 28);
  selGeo.rotateX(-Math.PI / 2);
  selGeo.translate(0, 0.012, 0);
  const selectRing = new THREE.Mesh(selGeo, selectMat);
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
  const leftGeo = new THREE.CylinderGeometry(LEAF_R, LEAF_R, LEAF_TH, 24, 1, false, Math.PI, Math.PI);
  leftGeo.translate(0, LEAF_Y, 0);
  const leftLeaf = new THREE.Mesh(leftGeo, leafMat);
  leftLeaf.name = 'siloLeafLeftBody';
  leftLeaf.castShadow = true;
  leftLeaf.receiveShadow = true;
  leftGroup.add(leftLeaf);

  const rightGeo = new THREE.CylinderGeometry(LEAF_R, LEAF_R, LEAF_TH, 24, 1, false, 0, Math.PI);
  rightGeo.translate(0, LEAF_Y, 0);
  const rightLeaf = new THREE.Mesh(rightGeo, leafMat);
  rightLeaf.name = 'siloLeafRightBody';
  rightLeaf.castShadow = true;
  rightLeaf.receiveShadow = true;
  rightGroup.add(rightLeaf);

  // 中缝鎏金压条（贴合对开切面）
  const seamGeo = new THREE.BoxGeometry(0.012, LEAF_TH + 0.004, LEAF_R * 2 - 0.02);
  seamGeo.translate(0, LEAF_Y, 0);
  const leftSeamGeo = seamGeo.clone();
  leftSeamGeo.translate(-0.006, 0, 0);
  const rightSeamGeo = seamGeo.clone();
  rightSeamGeo.translate(0.006, 0, 0);
  seamGeo.dispose();
  const leftSeam = new THREE.Mesh(leftSeamGeo, seamMat);
  leftSeam.name = 'siloSeamLeft';
  leftSeam.castShadow = false;
  leftGroup.add(leftSeam);
  const rightSeam = new THREE.Mesh(rightSeamGeo, seamMat);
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
  let tweenHandle: any = null;
  let fadeBackup: Array<{ mesh: any; orig: any }> | null = null;

  function setPressed(next: boolean): void {
    pressed = !!next;
    if (disposed || opened) return;
    leafMat.color.copy(leafBaseColor).multiplyScalar(pressed ? 0.55 : 1);
    rimMat.color.copy(rimBaseColor).multiplyScalar(pressed ? 0.70 : 1);
    glyphMat.color.setHex(pressed ? 0x887c62 : 0xffffff);
    (coverGroup.children.find((c: any) => c.name === 'siloPressedMark') as any).visible = pressed;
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
    const mark = coverGroup.children.find((c: any) => c.name === 'siloPressedMark') as any;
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
    const geos = new Set<any>();
    const mats = new Set<any>();
    root.traverse((o: any) => {
      if (o.geometry) geos.add(o.geometry);
      if (o.material) {
        const arr = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of arr) if (m) mats.add(m);
      }
    });
    for (const g of geos) g.dispose();
    for (const m of mats) m.dispose(); // 共享贴图未释放
    if (root.parent) root.parent.remove(root);
  }

  // 初始状态应用一次，确保 pressed/selected 标志与视觉一致
  setPressed(false);
  setSelected(false);

  return { root, setPressed, open, setSelected, dispose };
}
