/**
 * src/render/flipBoardMesh.ts —— 秦风·迷阵 4×8 棋盘
 *
 * 契约：docs/flip/01-模块契约.md §12
 *   createFlipBoard() -> THREE.Group，台面顶部恰好 y = 0，格心 flipToWorld(f, r)
 *
 * 视觉与现有 9×10 棋盘同源：复用 getMaterials()（深木台面 + 朱漆外框 + 鎏金角），
 * 叠加鎏金细线与 32 格「十」字位标；100% 程序化，零外部资源。
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { getMaterials } from './materials.ts';
import { FLIP_FILES, FLIP_RANKS, flipToWorld } from '../core/flip/constants.ts';

/* ---------------- 尺寸常量 ---------------- */
const GRID = 1.0;
const HALF_W = (FLIP_FILES * GRID) / 2;          // 2.0：4 列外沿
const HALF_D = (FLIP_RANKS * GRID) / 2;          // 4.0：8 行外沿
const TOP_W = HALF_W * 2 + 0.70;                 // 4.70
const TOP_D = HALF_D * 2 + 0.70;                 // 8.70
/** 供机械收缩转场复用的陷棋台面尺寸（单一真源） */
export const FLIP_TOP_W = TOP_W;
export const FLIP_TOP_D = TOP_D;
const TOP_TH = 0.32;
const LINE_Y = 0.005;
const LINE_H = 0.012;
const LINE_W = 0.026;
const EDGE_W = 0.042;

/** 格心世界坐标（与 flipToWorld 同源） */
const wx = (file: number) => flipToWorld(file, 0).x;
const wz = (rank: number) => flipToWorld(0, rank).z;
/** 格线世界坐标：file 0..4 -> -2..+2，rank 0..8 -> -4..+4 */
const gx = (i: number) => (i - FLIP_FILES / 2) * GRID;
const gz = (i: number) => (i - FLIP_RANKS / 2) * GRID;

/** 轴对齐线段盒合并收集器 */
class Bin {
  geoms: THREE.BufferGeometry[];
  constructor() { this.geoms = []; }
  seg(x1: number, z1: number, x2: number, z2: number, w: number, y = LINE_Y): this {
    const dx = x2 - x1, dz = z2 - z1;
    const len = Math.sqrt(dx * dx + dz * dz);
    if (len < 1e-6) return this;
    const g = new THREE.BoxGeometry(len, LINE_H, w);
    const ang = Math.atan2(-dz, dx);
    g.applyMatrix4(new THREE.Matrix4().compose(
      new THREE.Vector3((x1 + x2) / 2, y, (z1 + z2) / 2),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0, ang, 0)),
      new THREE.Vector3(1, 1, 1)
    ));
    this.geoms.push(g);
    return this;
  }
  merge(): THREE.BufferGeometry | null {
    if (this.geoms.length === 0) return null;
    if (this.geoms.length === 1) return this.geoms[0]!;
    const m = mergeGeometries(this.geoms, false);
    if (m) { for (const g of this.geoms) g.dispose(); return m; }
    return this.geoms[0]!;
  }
}

/** 单格中心「十」字位标（与现有 9×10 棋盘炮/兵位标同源） */
function addCellMark(bin: Bin, file: number, rank: number): void {
  const px = wx(file), pz = wz(rank);
  const gap = 0.055, arm = 0.075, t = 0.014;
  for (const sx of [-1, 1]) {
    bin.seg(px + sx * gap, pz, px + sx * (gap + arm), pz, t, LINE_Y + 0.001);
    bin.seg(px, pz + sx * gap, px, pz + sx * (gap + arm), t, LINE_Y + 0.001);
  }
}

/* ============================================================
 * createFlipBoard()
 * ============================================================ */

export function createFlipBoard(): THREE.Group {
  const B = getMaterials().board;
  const group = new THREE.Group();
  group.name = 'flipBoard';

  /* ---- 1. 木质厚板台面（顶面恰好 y = 0） ---- */
  const topPlaneGeo = new THREE.PlaneGeometry(TOP_W, TOP_D);
  topPlaneGeo.rotateX(-Math.PI / 2);
  const topPlane = new THREE.Mesh(topPlaneGeo, B.top);
  topPlane.name = 'flipBoardTop';
  topPlane.receiveShadow = true;
  topPlane.castShadow = false;
  group.add(topPlane);

  const sideGeo = new THREE.BoxGeometry(TOP_W, TOP_TH, TOP_D);
  sideGeo.translate(0, -TOP_TH / 2 - 0.002, 0); // 顶面低 2mm，避免与 topPlane z-fight
  const sideMesh = new THREE.Mesh(sideGeo, B.edge);
  sideMesh.name = 'flipBoardSide';
  sideMesh.receiveShadow = true;
  sideMesh.castShadow = false;
  group.add(sideMesh);

  /* ---- 2. 4×8 格线（合并为 1 个 Mesh） ---- */
  const gridBin = new Bin();
  for (let i = 0; i <= FLIP_FILES; i++) {
    const w = (i === 0 || i === FLIP_FILES) ? EDGE_W : LINE_W;
    gridBin.seg(gx(i), -HALF_D, gx(i), HALF_D, w);
  }
  for (let i = 0; i <= FLIP_RANKS; i++) {
    const w = (i === 0 || i === FLIP_RANKS) ? EDGE_W : LINE_W;
    gridBin.seg(-HALF_W, gz(i), HALF_W, gz(i), w);
  }
  const gridLines = new THREE.Mesh(gridBin.merge()!, B.line);
  gridLines.name = 'flipBoardLines';
  gridLines.receiveShadow = true;
  gridLines.castShadow = false;
  group.add(gridLines);

  /* ---- 3. 鎏金装饰：格外描边 + 32 格位标 + 端头压线 ---- */
  const goldBin = new Bin();
  const ox = HALF_W + 0.16, oz = HALF_D + 0.16;
  goldBin.seg(-ox, -oz, ox, -oz, 0.016);
  goldBin.seg(-ox, oz, ox, oz, 0.016);
  goldBin.seg(-ox, -oz, -ox, oz, 0.016);
  goldBin.seg(ox, -oz, ox, oz, 0.016);
  for (const sz of [-1, 1]) {
    goldBin.seg(-HALF_W + 0.30, sz * (HALF_D + 0.30), HALF_W - 0.30, sz * (HALF_D + 0.30), 0.014);
  }
  for (let f = 0; f < FLIP_FILES; f++) {
    for (let r = 0; r < FLIP_RANKS; r++) addCellMark(goldBin, f, r);
  }
  const goldLines = new THREE.Mesh(goldBin.merge()!, B.frameGold);
  goldLines.name = 'flipBoardGold';
  goldLines.receiveShadow = true;
  goldLines.castShadow = false;
  group.add(goldLines);

  /* ---- 4. 朱漆外框 + 鎏金角（与 9×10 棋盘同源） ---- */
  const fw = 0.28, fh = 0.055;
  const innerX = HALF_W + 0.30;                  // 2.30
  const innerZ = HALF_D + 0.30;                  // 4.30
  const frameBin = new Bin();
  frameBin.geoms.push(new THREE.BoxGeometry(TOP_W, fh, fw).translate(0, fh / 2, innerZ + fw / 2));
  frameBin.geoms.push(new THREE.BoxGeometry(TOP_W, fh, fw).translate(0, fh / 2, -(innerZ + fw / 2)));
  frameBin.geoms.push(new THREE.BoxGeometry(fw, fh, innerZ * 2).translate(innerX + fw / 2, fh / 2, 0));
  frameBin.geoms.push(new THREE.BoxGeometry(fw, fh, innerZ * 2).translate(-(innerX + fw / 2), fh / 2, 0));
  const frame = new THREE.Mesh(frameBin.merge()!, B.frame);
  frame.name = 'flipBoardFrame';
  frame.receiveShadow = true;
  frame.castShadow = false;
  group.add(frame);

  const cornerBin = new Bin();
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      cornerBin.geoms.push(new THREE.BoxGeometry(fw + 0.06, fh + 0.022, fw + 0.06).translate(
        sx * (innerX + fw / 2), (fh + 0.022) / 2, sz * (innerZ + fw / 2)
      ));
    }
  }
  const corners = new THREE.Mesh(cornerBin.merge()!, B.frameGold);
  corners.name = 'flipBoardCorners';
  corners.receiveShadow = true;
  corners.castShadow = false;
  group.add(corners);

  /* ---- dispose：只释放本棋盘专属几何；材质来自共享 getMaterials() ---- */
  group.userData.dispose = function (): void {
    group.traverse(function (o: THREE.Object3D) {
      if (o.isMesh && (o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose();
    });
    if (group.parent) group.parent.remove(group);
  };

  return group;
}
