/**
 * boardFold.ts —— 棋盘「四边两段 180° 覆盖折叠」转场（象棋 ↔ 陷棋）
 *
 * 不是 90° 竖起收入地下，也不是对折，更不是突然换盘面：
 *   象棋棋盘是双面实体——正面为 9×10 象棋盘，背面即 4×8 陷棋盘面。
 *   沿陷棋台面 4.70×8.70 把象棋盘精确切成「中央 + 左/右长边 + 近/远短边」：
 *     ① 长边（左/右，各 2.50×10.70）先绕各自铰链向内 180° 覆盖到中央，
 *        其背面（陷棋盘面）翻到上方，完整呈现陷棋 4×8 格线与鎏金框；
 *     ② 短边（近/远，各 4.70×1.00）再绕各自铰链向内 180° 覆盖到上下端，
 *        背面同样呈现陷棋盘面，最终俯视投影恰为 4.70×8.70。
 *   逆向（陷棋→象棋）：短边先向外摊开、长边再向外摊开，翻回象棋正面。
 *
 * 关键：铰链位于板厚中面（y=-TOP_TH/2），180° 折叠后原来 y=-TOP_TH 的背面
 * 精确落到 y=0，与真陷棋台面齐平；背面几何由 createFlipBoard() 同一套几何
 * 经逆折叠刚体变换生成，故折叠过程中显露的盘面与最终真盘逐线吻合。
 *
 * 折页是转场期临时代理，结束后销毁，真盘常驻不变；全程打 'board-fold' 标签，
 * 转场期 sharedStage 复位保留、主动切玩法强杀。
 */
import * as THREE from 'three';
import { animator, Easing } from './animator.ts';
import { XIANGQI_TOP_W, XIANGQI_TOP_D, XIANGQI_TOP_TH } from './boardMesh.ts';
import { createFlipBoard, FLIP_TOP_W, FLIP_TOP_D } from './flipBoardMesh.ts';

export const FOLD_TAG = 'board-fold';
export const FOLD_TIMING = {
  longFoldDuration: 0.62,    // 长边向内 180° 覆盖
  shortFoldDuration: 0.48,   // 短边向内 180° 覆盖
  stagger: 0.085,            // 同组两侧轻微错峰，机械节奏细腻
  foldAngle: Math.PI,        // 180° 平铺覆盖，非 90° 竖起
  hingeY: -XIANGQI_TOP_TH / 2,
  /** 陷棋红色长边从板下升出的起始深度（0=就位，正值=藏在地下） */
  frameRiseDepth: 0.55
} as const;

/** 陷棋台面半尺寸（2.35 × 4.35），即折叠收缩目标 */
export const CONTRACT_HALF_W = FLIP_TOP_W / 2;
export const CONTRACT_HALF_D = FLIP_TOP_D / 2;
export const XIANGQI_HALF_W = XIANGQI_TOP_W / 2;
export const XIANGQI_HALF_D = XIANGQI_TOP_D / 2;
/** 叠层微抬（mm 级）：模拟纸/板逐层覆盖，避免共面 z-fight */
const LIFT = { left: 0.006, right: 0.010, near: 0.014, far: 0.018 } as const;

type Vertex = Record<string, number[]>;

function makeVertex(attrs: Array<{ name: string; attr: any }>, index: number): Vertex {
  const v: Vertex = {};
  for (const { name, attr } of attrs) {
    const arr: number[] = [];
    for (let c = 0; c < attr.itemSize; c++) arr.push(attr.getComponent(index, c));
    v[name] = arr;
  }
  return v;
}

function lerpVertex(a: Vertex, b: Vertex, t: number): Vertex {
  const out: Vertex = {};
  for (const name of Object.keys(a)) {
    const av = a[name]!, bv = b[name]!;
    out[name] = av.map((x, i) => x + (bv[i]! - x) * t);
  }
  return out;
}

/** Sutherland–Hodgman 半平面裁剪（axis: 0=x, 2=z） */
function clipPoly(poly: Vertex[], axis: 0 | 2, value: number, keepGreater: boolean): Vertex[] {
  const out: Vertex[] = [];
  const sign = keepGreater ? 1 : -1;
  for (let i = 0; i < poly.length; i++) {
    const A = poly[i]!, B = poly[(i + 1) % poly.length]!;
    const dA = (A.position![axis]! - value) * sign;
    const dB = (B.position![axis]! - value) * sign;
    const inA = dA >= -1e-6, inB = dB >= -1e-6;
    if (inA) out.push(A);
    if (inA !== inB) {
      const denom = dA - dB;
      const t = Math.abs(denom) > 1e-9 ? dA / denom : 0;
      out.push(lerpVertex(A, B, Math.min(1, Math.max(0, t))));
    }
  }
  return out;
}

/** 把三角面裁到轴对齐矩形 [minX,maxX]×[minZ,maxZ] 内 */
function clipRect(poly: Vertex[], minX: number, maxX: number, minZ: number, maxZ: number): Vertex[] {
  let p = clipPoly(poly, 0, minX, true);
  p = clipPoly(p, 0, maxX, false);
  p = clipPoly(p, 2, minZ, true);
  return clipPoly(p, 2, maxZ, false);
}

function buildGeometry(attrs: Array<{ name: string; itemSize: number }>, tris: Vertex[]): any | null {
  if (!tris.length) return null;
  const g = new THREE.BufferGeometry();
  for (const { name, itemSize } of attrs) {
    const data: number[] = [];
    for (const v of tris) data.push(...(v[name] || new Array(itemSize).fill(0)));
    g.setAttribute(name, new THREE.Float32BufferAttribute(data, itemSize));
  }
  g.computeBoundingSphere();
  return g;
}

/** 将几何按矩形窗口精确切出一片（保留 position/normal/uv/color 全属性） */
function sliceGeometryByRect(src: any, minX: number, maxX: number, minZ: number, maxZ: number): any | null {
  const g = src && src.index ? src.toNonIndexed() : src;
  const pos = g && g.getAttribute ? g.getAttribute('position') : null;
  if (!pos || pos.count < 3) return null;
  const attrs = Object.keys(g.attributes).map(name => ({
    name, attr: g.attributes[name], itemSize: g.attributes[name].itemSize
  }));
  const tris: Vertex[] = [];
  for (let i = 0; i + 2 < pos.count; i += 3) {
    const tri = [makeVertex(attrs, i), makeVertex(attrs, i + 1), makeVertex(attrs, i + 2)];
    const poly = clipRect(tri, minX, maxX, minZ, maxZ);
    for (let k = 1; k + 1 < poly.length; k++) tris.push(poly[0]!, poly[k]!, poly[k + 1]!);
  }
  return buildGeometry(attrs, tris);
}

/** 主动中断折叠（新转场 / 强制重开前）：销毁残留折页代理 */
let activeFolds: ContractBoard[] = [];
let activeTweens = 0;
export function abortBoardFold(): void {
  activeTweens = 0;
  for (const f of activeFolds) {
    f.dispose();
    if (f.root.parent) f.root.parent.remove(f.root);
  }
  activeFolds = [];
}
/** 真转场进行中（补间仍存活） */
export function isBoardFoldAlive(): boolean { return activeTweens > 0; }

export interface FoldPanel {
  name: 'left' | 'right' | 'near' | 'far';
  group: any;
  axis: 'x' | 'z';
  sign: number;       // 向内覆盖方向
  hingeX: number;
  hingeZ: number;
  stage: 'long' | 'short';
  order: 0 | 1;       // 同组错峰序
}

export interface ContractBoard {
  root: any;
  center: any;
  panels: FoldPanel[];
  longPanels: FoldPanel[];
  shortPanels: FoldPanel[];
  frameRails: { left: any; right: any };
  setPanelFold(p: FoldPanel, angle: number): void;
  setFold(angle: number): void;
  /** 0=红边藏于板下，1=红边升至陷棋盘面 */
  setFrameRise(t: number): void;
  dispose(): void;
}

/**
 * 把象棋盘切成「中央 + 四折页」双面代理：
 * 正面（ Xiangqi 面）来自 source；背面（陷棋面）来自 createFlipBoard()
 * 经逆折叠刚体变换精确映射，折起 180° 后与真陷棋盘面逐线吻合。
 */
export function createContractBoard(source: any, innerHalfW = CONTRACT_HALF_W, innerHalfD = CONTRACT_HALF_D): ContractBoard {
  source.updateMatrixWorld(true);
  const invRoot = source.matrixWorld.clone().invert();
  const flipSource = createFlipBoard();
  flipSource.updateMatrixWorld(true);
  const invFlip = flipSource.matrixWorld.clone().invert();

  const root = new THREE.Group();
  root.name = 'foldableBoard';
  const center = new THREE.Group();
  center.name = 'foldCenter';
  root.add(center);
  const owned: any[] = [];

  const panelDefs: FoldPanel[] = [
    { name: 'left',  group: null, axis: 'z', sign: -1, hingeX: -innerHalfW, hingeZ: 0,          stage: 'long',  order: 0 },
    { name: 'right', group: null, axis: 'z', sign: 1,  hingeX: innerHalfW,  hingeZ: 0,          stage: 'long',  order: 1 },
    { name: 'near',  group: null, axis: 'x', sign: -1, hingeX: 0,           hingeZ: innerHalfD, stage: 'short', order: 0 },
    { name: 'far',   group: null, axis: 'x', sign: 1,  hingeX: 0,           hingeZ: -innerHalfD, stage: 'short', order: 1 }
  ];
  for (const p of panelDefs) {
    const g = new THREE.Group();
    g.name = 'foldPanel_' + p.name;
    g.position.set(p.hingeX, FOLD_TIMING.hingeY, p.hingeZ);
    p.group = g;
    root.add(g);
  }
  // 陷棋红色长边导轨：长边折页宽度只够翻出 4.70 台面，外侧红框（±2.30~±2.58）
  // 从板下平滑升起就位，避免换盘瞬间突现（与几何变化一致）。
  const railLeft = new THREE.Group(); railLeft.name = 'frameRail_left';
  const railRight = new THREE.Group(); railRight.name = 'frameRail_right';
  root.add(railLeft, railRight);
  const railRects: Record<string, [number, number, number, number]> = {
    left:  [-innerHalfW - 0.35, -innerHalfW + 0.05, -innerHalfD - 0.35, innerHalfD + 0.35],
    right: [innerHalfW - 0.05, innerHalfW + 0.35, -innerHalfD - 0.35, innerHalfD + 0.35]
  };
  const railGroups: Record<string, any> = { left: railLeft, right: railRight };

  // 象棋盘正面分片（原始坐标）+ 陷棋盘背面逆折叠映射（刚体旋转 π）
  const frontRects: Record<string, [number, number, number, number]> = {
    left:  [-XIANGQI_HALF_W, -innerHalfW, -XIANGQI_HALF_D, XIANGQI_HALF_D],
    right: [innerHalfW, XIANGQI_HALF_W, -XIANGQI_HALF_D, XIANGQI_HALF_D],
    near:  [-innerHalfW, innerHalfW, innerHalfD, XIANGQI_HALF_D],
    far:   [-innerHalfW, innerHalfW, -XIANGQI_HALF_D, -innerHalfD]
  };
  // 陷棋盘背面矩形（折叠后落点区域），完整覆盖 4.70×8.70 且长边两页在中央略重叠
  const backRects: Record<string, [number, number, number, number]> = {
    left:  [-innerHalfW, 0.15, -XIANGQI_HALF_D, XIANGQI_HALF_D],
    right: [-0.15, innerHalfW, -XIANGQI_HALF_D, XIANGQI_HALF_D],
    near:  [-innerHalfW, innerHalfW, innerHalfD - 1.0, innerHalfD],
    far:   [-innerHalfW, innerHalfW, -innerHalfD, -innerHalfD + 1.0]
  };
  const backMatrices: Record<string, any> = {
    left:  new THREE.Matrix4().makeRotationZ(Math.PI).setPosition(-2 * innerHalfW, -XIANGQI_TOP_TH - LIFT.left, 0),
    right: new THREE.Matrix4().makeRotationZ(Math.PI).setPosition(2 * innerHalfW, -XIANGQI_TOP_TH - LIFT.right, 0),
    near:  new THREE.Matrix4().makeRotationX(Math.PI).setPosition(0, -XIANGQI_TOP_TH - LIFT.near, 2 * innerHalfD),
    far:   new THREE.Matrix4().makeRotationX(Math.PI).setPosition(0, -XIANGQI_TOP_TH - LIFT.far, -2 * innerHalfD)
  };

  const addMesh = (g: any, parent: any, mat: any, ref: any, suffix: string,
    hingeX = 0, hingeZ = 0, hingeY = FOLD_TIMING.hingeY) => {
    if (!g) return;
    g.translate(-hingeX, -hingeY, -hingeZ);
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = (ref.name || 'boardPart') + '_' + suffix;
    mesh.receiveShadow = !!ref.receiveShadow;
    mesh.castShadow = !!ref.castShadow;
    mesh.renderOrder = ref.renderOrder || 0;
    parent.add(mesh);
    owned.push(g);
  };

  source.traverse((o: any) => {
    if (!o || !o.isMesh || !o.geometry || !o.material) return;
    const m = invRoot.clone().multiply(o.matrixWorld);
    const geo = o.geometry.clone().applyMatrix4(m);
    // 中央核心不参与折叠，保持原位（y=0），不得套用折页铰链偏移
    addMesh(sliceGeometryByRect(geo, -innerHalfW, innerHalfW, -innerHalfD, innerHalfD), center, o.material, o, 'core', 0, 0, 0);
    for (const p of panelDefs) {
      const r = frontRects[p.name]!;
      addMesh(sliceGeometryByRect(geo, r[0], r[1], r[2], r[3]), p.group, o.material, o, p.name + '_front', p.hingeX, p.hingeZ);
    }
    geo.dispose();
  });

  flipSource.traverse((o: any) => {
    if (!o || !o.isMesh || !o.geometry || !o.material) return;
    const m = invFlip.clone().multiply(o.matrixWorld);
    const geo = o.geometry.clone().applyMatrix4(m);
    for (const p of panelDefs) {
      const r = backRects[p.name]!;
      const g = sliceGeometryByRect(geo, r[0], r[1], r[2], r[3]);
      if (!g) continue;
      g.applyMatrix4(backMatrices[p.name]!);
      addMesh(g, p.group, o.material, o, p.name + '_flipback', p.hingeX, p.hingeZ);
    }
    // 只截取陷棋朱漆外框与鎏金角，作为从地下升起的长边导轨
    if (/frame|corner/i.test(o.name || '')) {
      for (const side of ['left', 'right'] as const) {
        const r = railRects[side]!;
        addMesh(sliceGeometryByRect(geo, r[0], r[1], r[2], r[3]), railGroups[side]!, o.material, o, side + '_rail', 0, 0, 0);
      }
    }
    geo.dispose();
  });

  const setPanelFold = (p: FoldPanel, angle: number): void => {
    if (p.axis === 'x') p.group.rotation.x = p.sign * angle;
    else p.group.rotation.z = p.sign * angle;
  };
  const setFrameRise = (t: number): void => {
    const y = -FOLD_TIMING.frameRiseDepth * (1 - t);
    railLeft.position.y = y;
    railRight.position.y = y;
  };
  setFrameRise(0);
  return {
    root, center, panels: panelDefs,
    longPanels: panelDefs.filter(p => p.stage === 'long'),
    shortPanels: panelDefs.filter(p => p.stage === 'short'),
    frameRails: { left: railLeft, right: railRight },
    setPanelFold,
    setFold(angle: number): void { for (const p of panelDefs) setPanelFold(p, angle); },
    setFrameRise,
    dispose(): void { for (const g of owned) g.dispose(); }
  };
}

function foldPanels(opts: {
  proxy: ContractBoard;
  panels: FoldPanel[];
  duration: number;
  from: number;
  to: number;
  onDone: () => void;
}): void {
  const { proxy, panels, duration, from, to, onDone } = opts;
  let pending = panels.length;
  const done = () => { if (--pending === 0) onDone(); };
  for (const p of panels) {
    const h = animator.add({
      duration,
      delay: p.order * FOLD_TIMING.stagger,
      easing: Easing.easeInOutCubic,
      lock: false,
      onUpdate: (t: number) => proxy.setPanelFold(p, from + (to - from) * t),
      onComplete: () => { proxy.setPanelFold(p, to); done(); }
    });
    if (h) { h.tag = FOLD_TAG; activeTweens++; }
  }
}

/** 红色长边导轨从板下升起 / 沉回地下的平滑补间 */
function animateFrameRise(proxy: ContractBoard, from: number, to: number): void {
  const h = animator.add({
    duration: FOLD_TIMING.shortFoldDuration,
    easing: Easing.easeOutCubic,
    lock: false,
    onUpdate: (t: number) => proxy.setFrameRise(from + (to - from) * t),
    onComplete: () => proxy.setFrameRise(to)
  });
  if (h) { h.tag = FOLD_TAG; activeTweens++; }
}

/** 阶段②（象棋→陷棋）：先长边向内 180° 覆盖，再短边向内 180° 覆盖 → 换盘落盖 */
export function playBoardContractTransition(opts: {
  holder: any;
  oldBoard: any;
  onMidpoint: () => any;
  onComplete: () => void;
}): void {
  const { holder, oldBoard, onMidpoint, onComplete } = opts;
  abortBoardFold();
  const proxy = createContractBoard(oldBoard);
  if (oldBoard.parent) oldBoard.parent.remove(oldBoard);
  holder.add(proxy.root);
  activeFolds.push(proxy);
  const finish = () => {
    proxy.dispose();
    holder.remove(proxy.root);
    activeFolds = activeFolds.filter(f => f !== proxy);
    const newBoard = onMidpoint();
    holder.add(newBoard);
    onComplete();
  };
  foldPanels({
    proxy, panels: proxy.longPanels, duration: FOLD_TIMING.longFoldDuration,
    from: 0, to: FOLD_TIMING.foldAngle,
    onDone: () => {
      activeTweens = 0;
      // 长边已完全覆盖中央：藏起静止象棋核心（其线/河字/外框高出板面 1~5cm，会穿出背面陷棋面）
      proxy.center.visible = false;
      // 短边折叠期间，陷棋红色长边自板下平滑升起就位（不突现）
      animateFrameRise(proxy, 0, 1);
      foldPanels({
        proxy, panels: proxy.shortPanels, duration: FOLD_TIMING.shortFoldDuration,
        from: 0, to: FOLD_TIMING.foldAngle,
        onDone: () => { activeTweens = 0; finish(); }
      });
    }
  });
}

/** 逆向（陷棋→象棋）：短边先向外摊平，再长边向外摊平，翻回象棋正面 */
export function playBoardExpandTransition(opts: {
  holder: any;
  sourceBoard: any;
  onMidpoint: () => any;
  onComplete: () => void;
}): void {
  const { holder, sourceBoard, onMidpoint, onComplete } = opts;
  abortBoardFold();
  const proxy = createContractBoard(sourceBoard);
  while (holder.children.length) holder.remove(holder.children[0]);
  proxy.setFold(FOLD_TIMING.foldAngle);
  proxy.setFrameRise(1);          // 折叠态红边已就位，随短边摊开沉回地下
  proxy.center.visible = false;   // 折叠态由陷棋背面覆盖，长边摊开时再显露象棋核心
  holder.add(proxy.root);
  activeFolds.push(proxy);
  const finish = () => {
    proxy.dispose();
    holder.remove(proxy.root);
    activeFolds = activeFolds.filter(f => f !== proxy);
    const newBoard = onMidpoint();
    holder.add(newBoard);
    onComplete();
  };
  animateFrameRise(proxy, 1, 0);
  foldPanels({
    proxy, panels: proxy.shortPanels.slice().reverse(), duration: FOLD_TIMING.shortFoldDuration,
    from: FOLD_TIMING.foldAngle, to: 0,
    onDone: () => {
      activeTweens = 0;
      proxy.center.visible = true;   // 长边即将摊开，恢复象棋核心
      foldPanels({
        proxy, panels: proxy.longPanels.slice().reverse(), duration: FOLD_TIMING.longFoldDuration,
        from: FOLD_TIMING.foldAngle, to: 0,
        onDone: () => { activeTweens = 0; finish(); }
      });
    }
  });
}
