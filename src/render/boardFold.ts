/**
 * boardFold.ts —— 棋盘「对折」转场（象棋 ↔ 陷棋，非整块翻转）
 *
 * 设计：沿楚河汉界（z=0 折痕）把棋盘几何精确切成近/远两半，两半各自绕折痕
 * 向上合拢（像合书），合拢瞬间替换成目标棋盘并展开落位；全程不露出棋盘底面，
 * 也不整块旋转 90°。折页是转场期临时代理，结束后销毁，真盘常驻不变。
 *
 * 零外部依赖除 three；splitGeometryByZ 保留 position/normal/uv/color 等全属性，
 * 对合并几何（topPlane / side / lines / frame / corners）逐三角裁剪。
 */
import * as THREE from 'three';
import { animator, Easing } from './animator.ts';

export const FOLD_TAG = 'board-fold';
export const FOLD_TIMING = {
  foldDuration: 0.56,
  unfoldDuration: 0.56,
  foldAngle: Math.PI / 2
} as const;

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

/** Sutherland–Hodgman 半平面裁剪（keepGreater=true 保留 z>=zPlane） */
function clipPolygon(poly: Vertex[], keepGreater: boolean, zPlane: number): Vertex[] {
  const out: Vertex[] = [];
  const sign = keepGreater ? 1 : -1;
  for (let i = 0; i < poly.length; i++) {
    const A = poly[i]!, B = poly[(i + 1) % poly.length]!;
    const dA = (A.position![2]! - zPlane) * sign;
    const dB = (B.position![2]! - zPlane) * sign;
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

/** 把一个 BufferGeometry 沿 z=zPlane 精确切成 near(z>=) / far(z<=) 两片 */
export function splitGeometryByZ(src: any, zPlane = 0): { near: any | null; far: any | null } {
  const g = src && src.index ? src.toNonIndexed() : src;
  const pos = g && g.getAttribute ? g.getAttribute('position') : null;
  if (!pos || pos.count < 3) return { near: null, far: null };
  const attrs = Object.keys(g.attributes).map(name => ({
    name, attr: g.attributes[name], itemSize: g.attributes[name].itemSize
  }));
  const nearTris: Vertex[] = [], farTris: Vertex[] = [];
  for (let i = 0; i + 2 < pos.count; i += 3) {
    const tri = [makeVertex(attrs, i), makeVertex(attrs, i + 1), makeVertex(attrs, i + 2)];
    const minZ = Math.min(tri[0]!.position![2]!, tri[1]!.position![2]!, tri[2]!.position![2]!);
    const maxZ = Math.max(tri[0]!.position![2]!, tri[1]!.position![2]!, tri[2]!.position![2]!);
    if (minZ >= zPlane - 1e-6) { nearTris.push(...tri); continue; }
    if (maxZ <= zPlane + 1e-6) { farTris.push(...tri); continue; }
    for (const [keepGreater, bucket] of [[true, nearTris], [false, farTris]] as const) {
      const poly = clipPolygon(tri, keepGreater, zPlane);
      for (let k = 1; k + 1 < poly.length; k++) bucket.push(poly[0]!, poly[k]!, poly[k + 1]!);
    }
  }
  return { near: buildGeometry(attrs, nearTris), far: buildGeometry(attrs, farTris) };
}

/** 主动中断折叠（新转场 / 强制重开前）：销毁残留折页代理，防旧折页滞留场景 */
let activeFolds: FoldableBoard[] = [];
export function abortBoardFold(): void {
  for (const f of activeFolds) {
    f.dispose();
    if (f.root.parent) f.root.parent.remove(f.root);
  }
  activeFolds = [];
}

export interface FoldableBoard {
  root: any;
  near: any;
  far: any;
  setFold(angle: number): void;
  dispose(): void;
}

/** 把任意棋盘 Group 变成可沿 z=0 对折的两页代理（材质沿用原件，不复制/不释放） */
export function createFoldableBoard(source: any): FoldableBoard {
  source.updateMatrixWorld(true);
  const invRoot = source.matrixWorld.clone().invert();
  const root = new THREE.Group();
  root.name = 'foldableBoard';
  const near = new THREE.Group(), far = new THREE.Group();
  near.name = 'foldNear'; far.name = 'foldFar';
  root.add(near, far);
  const owned: any[] = [];
  source.traverse((o: any) => {
    if (!o || !o.isMesh || !o.geometry || !o.material) return;
    const m = invRoot.clone().multiply(o.matrixWorld);
    const geo = o.geometry.clone().applyMatrix4(m);
    const { near: ng, far: fg } = splitGeometryByZ(geo, 0);
    geo.dispose();
    for (const [g, parent, suffix] of [[ng, near, 'Near'], [fg, far, 'Far']] as const) {
      if (!g) continue;
      const mesh = new THREE.Mesh(g, o.material);
      mesh.name = (o.name || 'boardPart') + '_fold' + suffix;
      mesh.receiveShadow = !!o.receiveShadow;
      mesh.castShadow = !!o.castShadow;
      mesh.renderOrder = o.renderOrder || 0;
      parent.add(mesh);
      owned.push(g);
    }
  });
  return {
    root, near, far,
    setFold(angle: number): void {
      // 近半(z>0)绕 X 负角上抬，远半(z<0)绕 X 正角上抬 ⇒ 两半向折痕上方合拢
      near.rotation.x = -angle;
      far.rotation.x = angle;
    },
    dispose(): void { for (const g of owned) g.dispose(); }
  };
}

/** 折叠 → 合拢换盘 → 展开；onMidpoint 返回目标棋盘 Group 供落位 */
export function playBoardFoldTransition(opts: {
  holder: any;
  oldBoard: any;
  onMidpoint: () => any;
  onComplete: () => void;
}): void {
  const { holder, oldBoard, onMidpoint, onComplete } = opts;
  abortBoardFold();
  const fold = createFoldableBoard(oldBoard);
  if (oldBoard.parent) oldBoard.parent.remove(oldBoard);
  holder.add(fold.root);
  activeFolds.push(fold);

  const t1 = animator.add({
    duration: FOLD_TIMING.foldDuration,
    easing: Easing.easeInOutCubic,
    lock: false,
    onUpdate: (t: number) => fold.setFold(t * FOLD_TIMING.foldAngle),
    onComplete: () => {
      fold.dispose();
      holder.remove(fold.root);
      activeFolds = activeFolds.filter(f => f !== fold);
      const newBoard = onMidpoint();
      const fold2 = createFoldableBoard(newBoard);
      fold2.setFold(FOLD_TIMING.foldAngle);
      holder.add(fold2.root);
      activeFolds.push(fold2);
      const t2 = animator.add({
        duration: FOLD_TIMING.unfoldDuration,
        easing: Easing.easeInOutCubic,
        lock: false,
        onUpdate: (t: number) => fold2.setFold((1 - t) * FOLD_TIMING.foldAngle),
        onComplete: () => {
          fold2.dispose();
          holder.remove(fold2.root);
          activeFolds = activeFolds.filter(f => f !== fold2);
          holder.add(newBoard);
          onComplete();
        }
      });
      if (t2) t2.tag = FOLD_TAG;
    }
  });
  if (t1) t1.tag = FOLD_TAG;
}
