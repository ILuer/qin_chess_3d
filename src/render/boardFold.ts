/**
 * boardFold.ts —— 棋盘「四周机械折叠收缩」转场（象棋 ↔ 陷棋）
 *
 * 不是沿楚河汉界对折，也不是整块 90° 翻转：
 *   把 9.70×10.70 的象棋棋盘按目标 4.70×8.70（陷棋台面尺寸）精确切成
 *   「中央核心 + 左/右/近/远四片外翼」，四片外翼绕各自铰链向上折起 90°
 *   （俯视投影立即收缩到陷棋尺寸），再向下内缩收入台体；换盘后阶段③井盖逐排盖落。
 *   逆向（陷棋→象棋）由同一套代理反向展开：外翼升起→向外摊平→换回完整象棋盘。
 *
 * 折页是转场期临时代理，结束后销毁，真盘常驻不变；全程打 'board-fold' 标签，
 * 转场期 sharedStage 复位保留、主动切玩法强杀。
 */
import * as THREE from 'three';
import { animator, Easing } from './animator.ts';
import { XIANGQI_TOP_W, XIANGQI_TOP_D } from './boardMesh.ts';
import { FLIP_TOP_W, FLIP_TOP_D } from './flipBoardMesh.ts';

export const FOLD_TAG = 'board-fold';
export const FOLD_TIMING = {
  foldDuration: 0.52,       // 四周外翼向上折起 90°
  retractDuration: 0.34,    // 竖起外翼机械下沉内缩，收入台体
  liftDuration: 0.34,       // 逆向：外翼从台体升起
  unfoldDuration: 0.52,     // 逆向：外翼向外摊平
  stagger: 0.075,           // 近远 / 左右错峰，机械分段感
  foldAngle: Math.PI / 2
} as const;

/** 机械化收缩的目标半尺寸 = 陷棋台面半尺寸（2.35 × 4.35） */
export const CONTRACT_HALF_W = FLIP_TOP_W / 2;
export const CONTRACT_HALF_D = FLIP_TOP_D / 2;
export const XIANGQI_HALF_W = XIANGQI_TOP_W / 2;
export const XIANGQI_HALF_D = XIANGQI_TOP_D / 2;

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

/** 主动中断收缩/展开（新转场 / 强制重开前）：销毁残留折页代理，防旧折页滞留场景 */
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
  group: any;
  axis: 'x' | 'z';
  sign: number;       // 折起方向：向盘面上方
  hingeX: number;
  hingeZ: number;
  dirX: number;       // 内缩方向（向核心）
  dirZ: number;
  sink: number;       // 完全没入台体所需下沉量
  delayGroup: 0 | 1;  // 错峰组：0=左右，1=近远
}

export interface ContractBoard {
  root: any;
  center: any;
  panels: FoldPanel[];
  setPanelFold(p: FoldPanel, angle: number): void;
  setPanelRetract(p: FoldPanel, t: number): void;
  setFold(angle: number): void;
  setRetract(t: number): void;
  dispose(): void;
}

/**
 * 把任意棋盘 Group 沿目标矩形切成「中央 + 四片外翼」机械代理。
 * 外翼各自绕核心边缘铰链折起、下沉内缩；中央即目标尺寸棋盘。
 */
export function createContractBoard(source: any, innerHalfW = CONTRACT_HALF_W, innerHalfD = CONTRACT_HALF_D): ContractBoard {
  source.updateMatrixWorld(true);
  const invRoot = source.matrixWorld.clone().invert();
  const root = new THREE.Group();
  root.name = 'foldableBoard';
  const center = new THREE.Group();
  center.name = 'foldCenter';
  root.add(center);
  const owned: any[] = [];

  const specs: Array<{ name: string; minX: number; maxX: number; minZ: number; maxZ: number }> = [
    { name: 'left',  minX: -Infinity,    maxX: -innerHalfW, minZ: -Infinity,    maxZ: Infinity },
    { name: 'right', minX: innerHalfW,   maxX: Infinity,    minZ: -Infinity,    maxZ: Infinity },
    { name: 'near',  minX: -innerHalfW,  maxX: innerHalfW,  minZ: innerHalfD,   maxZ: Infinity },
    { name: 'far',   minX: -innerHalfW,  maxX: innerHalfW,  minZ: -Infinity,    maxZ: -innerHalfD }
  ];
  const panelGroups = new Map<string, THREE.Group>();
  for (const s of specs) {
    const g = new THREE.Group();
    g.name = 'foldPanel_' + s.name;
    panelGroups.set(s.name, g);
    root.add(g);
  }

  source.traverse((o: any) => {
    if (!o || !o.isMesh || !o.geometry || !o.material) return;
    const m = invRoot.clone().multiply(o.matrixWorld);
    const geo = o.geometry.clone().applyMatrix4(m);
    const addMesh = (g: any, parent: any, offsetX: number, offsetZ: number, suffix: string) => {
      if (!g) return;
      if (offsetX || offsetZ) g.translate(-offsetX, 0, -offsetZ);
      const mesh = new THREE.Mesh(g, o.material);
      mesh.name = (o.name || 'boardPart') + '_' + suffix;
      mesh.receiveShadow = !!o.receiveShadow;
      mesh.castShadow = !!o.castShadow;
      mesh.renderOrder = o.renderOrder || 0;
      parent.add(mesh);
      owned.push(g);
    };
    addMesh(sliceGeometryByRect(geo, -innerHalfW, innerHalfW, -innerHalfD, innerHalfD), center, 0, 0, 'core');
    for (const s of specs) {
      const hingeX = s.name === 'left' ? -innerHalfW : s.name === 'right' ? innerHalfW : 0;
      const hingeZ = s.name === 'near' ? innerHalfD : s.name === 'far' ? -innerHalfD : 0;
      const g = sliceGeometryByRect(geo, s.minX, s.maxX, s.minZ, s.maxZ);
      addMesh(g, panelGroups.get(s.name)!, hingeX, hingeZ, s.name);
    }
    geo.dispose();
  });

  const panels: FoldPanel[] = [
    { group: panelGroups.get('left')!,  axis: 'z', sign: -1, hingeX: -innerHalfW, hingeZ: 0, dirX: 1,  dirZ: 0,  sink: (XIANGQI_HALF_W - innerHalfW) + 0.45, delayGroup: 0 },
    { group: panelGroups.get('right')!, axis: 'z', sign: 1,  hingeX: innerHalfW,  hingeZ: 0, dirX: -1, dirZ: 0,  sink: (XIANGQI_HALF_W - innerHalfW) + 0.45, delayGroup: 0 },
    { group: panelGroups.get('near')!,  axis: 'x', sign: -1, hingeX: 0, hingeZ: innerHalfD,  dirX: 0, dirZ: -1, sink: (XIANGQI_HALF_D - innerHalfD) + 0.45, delayGroup: 1 },
    { group: panelGroups.get('far')!,   axis: 'x', sign: 1,  hingeX: 0, hingeZ: -innerHalfD, dirX: 0, dirZ: 1,  sink: (XIANGQI_HALF_D - innerHalfD) + 0.45, delayGroup: 1 }
  ];

  const setPanelFold = (p: FoldPanel, angle: number): void => {
    if (p.axis === 'x') p.group.rotation.x = p.sign * angle;
    else p.group.rotation.z = p.sign * angle;
  };
  const setPanelRetract = (p: FoldPanel, t: number): void => {
    p.group.position.set(p.hingeX + p.dirX * 0.35 * t, -p.sink * t, p.hingeZ + p.dirZ * 0.35 * t);
  };
  for (const p of panels) setPanelRetract(p, 0);
  return {
    root, center, panels, setPanelFold, setPanelRetract,
    setFold(angle: number): void { for (const p of panels) setPanelFold(p, angle); },
    setRetract(t: number): void { for (const p of panels) setPanelRetract(p, t); },
    dispose(): void { for (const g of owned) g.dispose(); }
  };
}

function addPanelTween(opts: {
  proxy: ContractBoard;
  panels: FoldPanel[];
  duration: number;
  from: number;
  to: number;
  mode: 'fold' | 'retract';
  onDone: () => void;
}): void {
  const { proxy, panels, duration, from, to, mode, onDone } = opts;
  let pending = panels.length;
  const done = () => { if (--pending === 0) onDone(); };
  for (const p of panels) {
    const h = animator.add({
      duration,
      delay: p.delayGroup * FOLD_TIMING.stagger,
      easing: Easing.easeInOutCubic,
      lock: false,
      onUpdate: (t: number) => {
        const v = from + (to - from) * t;
        if (mode === 'fold') proxy.setPanelFold(p, v);
        else proxy.setPanelRetract(p, v);
      },
      onComplete: () => {
        if (mode === 'fold') proxy.setPanelFold(p, to);
        else proxy.setPanelRetract(p, to);
        done();
      }
    });
    if (h) { h.tag = FOLD_TAG; activeTweens++; }
  }
}

/** 阶段②（象棋→陷棋）：四周折起 → 机械内缩 → 中点换盘 */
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
  addPanelTween({
    proxy, panels: proxy.panels, duration: FOLD_TIMING.foldDuration,
    from: 0, to: FOLD_TIMING.foldAngle, mode: 'fold',
    onDone: () => {
      activeTweens = 0;
      addPanelTween({
        proxy, panels: proxy.panels.slice().reverse(), duration: FOLD_TIMING.retractDuration,
        from: 0, to: 1, mode: 'retract',
        onDone: () => { activeTweens = 0; finish(); }
      });
    }
  });
}

/** 逆向（陷棋→象棋）：外翼升起 → 向外摊平 → 换回完整象棋盘 */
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
  proxy.setRetract(1);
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
  addPanelTween({
    proxy, panels: proxy.panels.slice().reverse(), duration: FOLD_TIMING.liftDuration,
    from: 1, to: 0, mode: 'retract',
    onDone: () => {
      activeTweens = 0;
      addPanelTween({
        proxy, panels: proxy.panels, duration: FOLD_TIMING.unfoldDuration,
        from: FOLD_TIMING.foldAngle, to: 0, mode: 'fold',
        onDone: () => { activeTweens = 0; finish(); }
      });
    }
  });
}
