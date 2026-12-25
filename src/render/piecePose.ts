/**
 * piecePose.ts —— 棋子「出厂表现基线」单一真源
 *
 * 背景：棋子网格在切玩法时会被摘下缓存并复挂（消除 createPieceMesh ×32 卡顿），
 * 而终局溃散（RoutSequence）、走子/吃子（CombatDirector）、待机（animator）都会
 * 写 subGroups 骨骼旋转/位移/缩放与临时克隆材质。若复挂时只复位 root 的
 * position/rotation/scale，就会把「歪倒的将/帅」「褪色棋子」带进新一局。
 *
 * 纪律：
 *  - 工厂（procRig / pieceFactory）在 subGroups 装配完成的瞬间捕获基线；
 *  - 任何「归零 / 复挂缓存 / 重开」统一调用 resetPiecePresentation()；
 *  - 本模块零 three 依赖，纯对象操作，node 可直接 import 做门禁断言。
 */

export interface PoseBoneState {
  bone: any;
  rx: number; ry: number; rz: number;
  px: number; py: number; pz: number;
  sx: number; sy: number; sz: number;
}

export interface PoseMaterialState {
  mesh: any;
  origMat: any;
  color: string | number | null;
}

export interface PiecePoseBaseline {
  root: { rx: number; ry: number; rz: number; sx: number; sy: number; sz: number };
  orient: { rx: number; ry: number; rz: number } | null;
  idleGroup: { rx: number; ry: number; rz: number } | null;
  bones: PoseBoneState[];
  materials: PoseMaterialState[];
}

const BASELINE_KEY = '__poseBaseline';

function readTRS(o: any): { rx: number; ry: number; rz: number; px: number; py: number; pz: number; sx: number; sy: number; sz: number } {
  return {
    rx: o?.rotation?.x || 0, ry: o?.rotation?.y || 0, rz: o?.rotation?.z || 0,
    px: o?.position?.x || 0, py: o?.position?.y || 0, pz: o?.position?.z || 0,
    sx: o?.scale?.x ?? 1, sy: o?.scale?.y ?? 1, sz: o?.scale?.z ?? 1
  };
}

function readRot(o: any): { rx: number; ry: number; rz: number } | null {
  if (!o?.rotation) return null;
  return { rx: o.rotation.x || 0, ry: o.rotation.y || 0, rz: o.rotation.z || 0 };
}

/** 在骨骼装配完成的瞬间捕获；重复调用幂等（已捕获则保留最早出厂态）。 */
export function capturePiecePoseBaseline(root: any): void {
  if (!root || root.userData?.[BASELINE_KEY]) return;
  const bones: PoseBoneState[] = [];
  const seen = new Set<any>();
  const sub = root.userData?.subGroups || {};
  for (const k of Object.keys(sub)) {
    const b = sub[k];
    if (!b || typeof b !== 'object' || seen.has(b)) continue;
    seen.add(b);
    bones.push({ bone: b, ...readTRS(b) });
  }
  const orient = root.userData?._orient || root.userData?._orientRef || null;
  const idleGroup = root.userData?._idleGroup || root.userData?._idleGroupRef || null;
  const materials: PoseMaterialState[] = [];
  root.traverse?.((o: any) => {
    if (!o?.isMesh || !o.material) return;
    const list = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of list) {
      if (!m) continue;
      materials.push({ mesh: o, origMat: m, color: m.color ? (m.color.getHex ? m.color.getHex() : String(m.color)) : null });
    }
  });
  const r = readTRS(root);
  root.userData = root.userData || {};
  root.userData[BASELINE_KEY] = {
    root: { rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz },
    orient: readRot(orient),
    idleGroup: readRot(idleGroup),
    bones,
    materials
  } as PiecePoseBaseline;
}

/**
 * 把棋子表现恢复到出厂基线（不碰棋盘格坐标；如需归位另传 homeX/homeZ）。
 * 包含：root TRS、orient/idleGroup、全部 subGroups 骨骼、被终局降饱和克隆过的材质、
 * 以及瞬态交互标记 _busy / __homeY。
 */
export function resetPiecePresentation(root: any, home?: { x: number; z: number }): void {
  if (!root) return;
  if (!root.userData?.[BASELINE_KEY]) capturePiecePoseBaseline(root);
  const base = root.userData?.[BASELINE_KEY] as PiecePoseBaseline | undefined;
  if (!base) return;
  const r = root.rotation, p = root.position, s = root.scale;
  if (r) r.set(base.root.rx, base.root.ry, base.root.rz);
  if (s) s.set(base.root.sx, base.root.sy, base.root.sz);
  if (p && home) p.set(home.x, 0, home.z);
  const orient = root.userData?._orient || root.userData?._orientRef || null;
  const idleGroup = root.userData?._idleGroup || root.userData?._idleGroupRef || null;
  if (orient?.rotation && base.orient) orient.rotation.set(base.orient.rx, base.orient.ry, base.orient.rz);
  if (idleGroup?.rotation && base.idleGroup) idleGroup.rotation.set(base.idleGroup.rx, base.idleGroup.ry, base.idleGroup.rz);
  for (const b of base.bones) {
    const o = b.bone;
    if (o?.rotation) o.rotation.set(b.rx, b.ry, b.rz);
    if (o?.position) o.position.set(b.px, b.py, b.pz);
    if (o?.scale) o.scale.set(b.sx, b.sy, b.sz);
  }
  for (const m of base.materials) {
    if (m.mesh.material !== m.origMat) m.mesh.material = m.origMat;
    if (m.origMat?.color?.setHex && typeof m.color === 'number') m.origMat.color.setHex(m.color);
    else if (m.origMat?.color?.copy && typeof m.color === 'string') m.origMat.color.set(m.color);
  }
  root.visible = true;
  root.userData._busy = false;
  root.userData.__homeY = 0;
}
