/**
 * boardFold.ts —— 棋盘「收缩 / 延伸」丝滑转场（象棋 ↔ 陷棋）
 *
 * 全程无折页、无换盘突现、无红边消失：
 *   - 朱漆红框 + 鎏金角由独立常驻不透明代理随进度从象棋外框连续形变到陷棋外框，
 *     红边始终在场、粗细连续过渡，换盘瞬间与真盘 frame/corners 完全重合；
 *   - 木质台面沿 XZ 按 9.70×10.70 ↔ 4.70×8.70 收缩 / 延伸；
 *   - 盘面格子与纹样与收缩进度严格同步交叉渐变：
 *     象棋线/河字 opacity = 1 - t，陷棋 4×8 格线/位标 opacity = t（随台面同比缩放），
 *     整个收缩过程都在渐隐渐显，而非收缩完再单独淡入。
 *
 * 补间全程打 'board-fold' 标签，转场期 sharedStage 复位保留、主动切玩法强杀。
 */
import * as THREE from 'three';
import { animator, Easing, restoreMaterials } from './animator.ts';
import { XIANGQI_TOP_W, XIANGQI_TOP_D } from './boardMesh.ts';
import { createFlipBoard, FLIP_TOP_W, FLIP_TOP_D } from './flipBoardMesh.ts';
import { getMaterials } from './materials.ts';

export const FOLD_TAG = 'board-fold';
export const FOLD_TIMING = {
  shrinkDuration: 0.82,
  extendDuration: 0.82
} as const;

/** 收缩比例：象棋台面 → 陷棋台面 */
export const SHRINK_SX = FLIP_TOP_W / XIANGQI_TOP_W;
export const SHRINK_SZ = FLIP_TOP_D / XIANGQI_TOP_D;

/** 朱漆红框外沿半尺寸与框宽（两端与 boardMesh / flipBoardMesh 严格同源） */
const FRAME_XQ = { hx: XIANGQI_TOP_W / 2, hz: XIANGQI_TOP_D / 2, rail: 0.35 };
const FRAME_FLIP = { hx: FLIP_TOP_W / 2 + 0.23, hz: FLIP_TOP_D / 2 + 0.23, rail: 0.28 };
const FRAME_H = 0.055;

let activeTweens = 0;
export function abortBoardFold(): void { activeTweens = 0; }
export function isBoardFoldAlive(): boolean { return activeTweens > 0; }
function tag<T extends { tag?: string } | null>(t: T): T {
  if (t) { t.tag = FOLD_TAG; activeTweens++; }
  return t;
}

/** 常驻不透明朱漆外框代理：随进度连续形变，红边绝不收缩消失或突现 */
function createFrameProxy(): { root: THREE.Group; set(hx: number, hz: number, rail: number): void; dispose(): void } {
  const M = getMaterials().board;
  const root = new THREE.Group();
  root.name = 'frameProxy';
  const box = new THREE.BoxGeometry(1, 1, 1);
  const make = (name: string, mat: THREE.MaterialBase): THREE.Mesh => {
    const m = new THREE.Mesh(box, mat);
    m.name = name; root.add(m); return m;
  };
  const near = make('frameProxy_near', M.frame);
  const far = make('frameProxy_far', M.frame);
  const left = make('frameProxy_left', M.frame);
  const right = make('frameProxy_right', M.frame);
  const corners = [
    { m: make('frameProxy_cLT', M.frameGold), sx: -1, sz: -1 },
    { m: make('frameProxy_cRT', M.frameGold), sx: 1, sz: -1 },
    { m: make('frameProxy_cLN', M.frameGold), sx: -1, sz: 1 },
    { m: make('frameProxy_cRN', M.frameGold), sx: 1, sz: 1 }
  ];
  return {
    root,
    set(hx: number, hz: number, rail: number): void {
      const cx = hx - rail / 2, cz = hz - rail / 2;
      near.scale.set(2 * hx, FRAME_H, rail); near.position.set(0, FRAME_H / 2, cz);
      far.scale.set(2 * hx, FRAME_H, rail); far.position.set(0, FRAME_H / 2, -cz);
      left.scale.set(rail, FRAME_H, 2 * (hz - rail)); left.position.set(-cx, FRAME_H / 2, 0);
      right.scale.set(rail, FRAME_H, 2 * (hz - rail)); right.position.set(cx, FRAME_H / 2, 0);
      const cw = rail + 0.06, ch = FRAME_H + 0.022;
      for (const c of corners) {
        c.m.scale.set(cw, ch, cw);
        c.m.position.set(c.sx * cx, ch / 2, c.sz * cz);
      }
    },
    dispose(): void { box.dispose(); if (root.parent) root.parent.remove(root); }
  };
}

/** 陷棋 4×8 格线/位标渐变叠层（与台面同比缩放，透明度随收缩进度同步上升） */
function createFlipGridOverlay(): { root: THREE.Group; meshes: THREE.Mesh[]; dispose(): void } {
  const root: THREE.Group = createFlipBoard();
  root.name = 'flipGridOverlay';
  const meshes: THREE.Mesh[] = [];
  root.traverse((o: THREE.Object3D) => {
    if (!o.isMesh) return;
    const m = o as THREE.Mesh;
    if (/lines|gold/i.test(m.name || '')) {
      const c = m.material.clone();
      c.transparent = true; c.depthWrite = false; c.opacity = 0;
      m.material = c;
      meshes.push(m);
    } else m.visible = false;
  });
  return {
    root, meshes,
    dispose(): void {
      root.traverse((o: THREE.Object3D) => {
        if (!o.isMesh) return;
        const m = o as THREE.Mesh;
        if (meshes.includes(m)) m.material.dispose();
        m.geometry.dispose();
      });
      if (root.parent) root.parent.remove(root);
    }
  };
}

/** 盘面格线/河字（保留木台面与侧壁不透明） */
function gridMeshes(board: THREE.Object3D | null | undefined): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  board?.traverse?.((o: THREE.Object3D) => {
    if (o && o.isMesh && /lines|gold|riverText/i.test(o.name || '')) out.push(o as THREE.Mesh);
  });
  return out;
}

/** 转场期间隐藏真盘 frame/corners，由常驻红框代理统一绘制，避免双描边 */
function hideFrame(board: THREE.Object3D | null | undefined): THREE.Mesh[] {
  const hidden: THREE.Mesh[] = [];
  board?.traverse?.((o: THREE.Object3D) => {
    if (o && o.isMesh && /frame|corner/i.test(o.name || '')) { o.visible = false; hidden.push(o as THREE.Mesh); }
  });
  return hidden;
}
function restoreVisible(list: THREE.Object3D[]): void { for (const o of list) o.visible = true; }

type FoldBackup = Array<{ mesh: THREE.Mesh; orig: THREE.MaterialBase }>;
function prepareFade(meshes: THREE.Mesh[]): FoldBackup {
  const backup: FoldBackup = [];
  for (const o of meshes) {
    const orig = o.material;
    const c = orig.clone();
    c.transparent = true; c.depthWrite = false; c.opacity = 1;
    o.material = c;
    backup.push({ mesh: o, orig });
  }
  return backup;
}
function setFade(meshes: THREE.Mesh[], v: number): void {
  const op = Math.min(1, Math.max(0, v));
  for (const o of meshes) {
    const mat = o.material as THREE.MaterialBase | THREE.MaterialBase[];
    const ms = Array.isArray(mat) ? mat : [mat];
    for (const m of ms) if (m) m.opacity = op;
  }
}

function lerpFrame(t: number): [number, number, number] {
  return [
    FRAME_XQ.hx + (FRAME_FLIP.hx - FRAME_XQ.hx) * t,
    FRAME_XQ.hz + (FRAME_FLIP.hz - FRAME_XQ.hz) * t,
    FRAME_XQ.rail + (FRAME_FLIP.rail - FRAME_XQ.rail) * t
  ];
}

/** 阶段②（象棋→陷棋）：台面收缩 + 红框连续形变 + 双盘格子同步交叉渐变 */
export function playBoardContractTransition(opts: {
  holder: THREE.Object3D;
  oldBoard: THREE.Object3D;
  onMidpoint: () => THREE.Object3D;
  onComplete: () => void;
}): void {
  const { holder, oldBoard, onMidpoint, onComplete } = opts;
  abortBoardFold();
  const frame = createFrameProxy();
  const flipGrid = createFlipGridOverlay();
  frame.set(...lerpFrame(0));
  holder.add(frame.root, flipGrid.root);
  const hiddenFrame = hideFrame(oldBoard);
  const xqGrid = gridMeshes(oldBoard);
  const backup = prepareFade(xqGrid);
  tag(animator.add({
    duration: FOLD_TIMING.shrinkDuration,
    easing: Easing.easeInOutCubic,
    lock: false,
    onUpdate: (t: number) => {
      const sx = 1 + (SHRINK_SX - 1) * t, sz = 1 + (SHRINK_SZ - 1) * t;
      oldBoard.scale.set(sx, 1, sz);
      frame.set(...lerpFrame(t));
      setFade(xqGrid, 1 - t);
      flipGrid.root.scale.set(sx / SHRINK_SX, 1, sz / SHRINK_SZ);
      setFade(flipGrid.meshes, t);
    },
    onComplete: () => {
      setFade(xqGrid, 1);
      restoreMaterials(backup);
      restoreVisible(hiddenFrame);
      activeTweens = 0;
      frame.dispose();
      flipGrid.dispose();
      const newBoard = onMidpoint();
      holder.add(newBoard);
      onComplete();
    }
  }));
}

/** 逆向（陷棋→象棋）：红框连续外扩 + 台面延伸 + 双盘格子同步交叉渐变 */
export function playBoardExpandTransition(opts: {
  holder: THREE.Object3D;
  sourceBoard: THREE.Object3D;
  onMidpoint: () => THREE.Object3D;
  /** 延伸进度回调（A2-1）：供阶段③与延伸同帧接棒起落 */
  onProgress?: (t: number) => void;
  onComplete: () => void;
}): void {
  const { holder, onMidpoint, onProgress, onComplete } = opts;
  abortBoardFold();
  const oldBoard = holder.children.find((c) => c.name === 'flipBoard') || holder.children[0];
  const hiddenOldFrame = hideFrame(oldBoard);
  const oldGrid = gridMeshes(oldBoard);
  const ob = prepareFade(oldGrid);
  // 换盘放在延伸起点：新象棋台面以收缩态起步，与红框形变同步向外延伸
  const newBoard = onMidpoint();
  holder.add(newBoard);
  newBoard.scale.set(SHRINK_SX, 1, SHRINK_SZ);
  const frame = createFrameProxy();
  const flipGrid = createFlipGridOverlay();
  frame.set(...lerpFrame(1));
  holder.add(frame.root, flipGrid.root);
  const hiddenNewFrame = hideFrame(newBoard);
  const newGrid = gridMeshes(newBoard);
  const nb = prepareFade(newGrid);
  setFade(newGrid, 0);
  tag(animator.add({
    duration: FOLD_TIMING.extendDuration,
    easing: Easing.easeInOutCubic,
    lock: false,
    onUpdate: (t: number) => {
      const sx = SHRINK_SX + (1 - SHRINK_SX) * t, sz = SHRINK_SZ + (1 - SHRINK_SZ) * t;
      newBoard.scale.set(sx, 1, sz);
      frame.set(...lerpFrame(1 - t));
      setFade(newGrid, t);
      flipGrid.root.scale.set(sx / SHRINK_SX, 1, sz / SHRINK_SZ);
      setFade(flipGrid.meshes, 1 - t);
      onProgress?.(t);
    },
    onComplete: () => {
      restoreMaterials(ob);
      restoreVisible(hiddenOldFrame);
      setFade(newGrid, 1);
      restoreMaterials(nb);
      restoreVisible(hiddenNewFrame);
      newBoard.scale.set(1, 1, 1);
      activeTweens = 0;
      frame.dispose();
      flipGrid.dispose();
      onComplete();
    }
  }));
}
