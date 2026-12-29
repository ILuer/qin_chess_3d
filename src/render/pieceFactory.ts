/**
 * src/render/pieceFactory.js
 * ------------------------------------------------------------
 * 秦式棋子工厂 —— 七种棋子 = 七个可辨识的人物/器物立体形象。
 * 100% 由 Three.js 内置几何体程序化组合，零外部模型资源。
 *
 * 形象设计（剪影互不雷同）：
 *   'P' 兵/卒  → 秦步兵：介帻 + 皮甲，持戈与圆盾，最矮小前倾
 *   'N' 马     → 骑兵：人骑在马上，马四腿前腿抬起，骑手持长戟斜指
 *   'B' 象/相  → 书生：进贤冠 + 宽袖深衣，双手捧简牍，无兵器
 *   'A' 士/仕  → 卫兵：武弁 + 筒袖铠，双手拄剑于身前，笔直对称
 *   'R' 车     → 双马战车：两匹战马并排 + 车舆 + 御马兵 + 持戈兵 + 小旗
 *   'C' 炮     → 抛石车（修正朝向）：A 字木架 + 抛杆朝前 + 配重箱 + 两名操作士兵
 *   'K' 将/帅  → 主帅端坐龙椅：龙椅（扶手/椅背/底座）+ 坐姿人物 + 鹖冠立缨 + 帅旗
 *
 * 阶段二分组契约 2.0（去基座后，见 qin-refactor-master-plan §1.2）：
 *   root > orient > idleGroup > [body meshes] + [命名子组]
 *   K: body | throne | crown | sword | banner
 *   C: trebuchet | cart | soldierL | soldierR
 *   R: horses | body | driver | spearman
 *   P: body | arm | legs
 *   A: body | arms | sword
 *   N: bodyHorse | legFL | legFR | legBL | legBR | rider
 *   B: robe | arms
 *   公共零件（如 R 车轮）归入 idleGroup 顶层，不作为独立子组。
 *
 *   orient 继承阵营旋转（红方朝 -Z，黑方绕 Y 转 180°）。
 *   子 Group 通过 root.userData.subGroups 或 orient.getObjectByName(name) 访问。
 *
 * 契约导出：
 *   createPieceMesh(type, side, opts?) -> THREE.Group
 *     - 局部原点在地面接触点 (y=0)，整体沿 +Y 生长
 *     - group.userData.pieceType / pieceSide 已设置
 *     - 所有子 mesh castShadow = true
 *     - group.userData.dispose() 可安全释放（内部引用计数，共享几何体）
 *     - userData.baseMesh = null（无底座，兼容旧读取方）
 *     - opts.lodLevel = 0（默认，完整）/ 1（低模，仅 R/C/K 生效，lod-spec §2）——
 *       工程侧 LOD 切换用 lodLevel=1 建低模模板，与 lod0 模板独立缓存
 *
 * 性能说明（对契约的一处**优化性偏离**，见 docs/art-bible.md）：
 *   每枚棋子由 28~45 个几何"零件"塑形，但在构建期按材质
 *   mergeGeometries 合并为 3~7 个 Mesh，把 32 枚棋子的 draw call
 *   从 ~1200 压到 ~150，保证 1080p / 60fps。视觉细节量不变。
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { getMaterials, getBannerMaterial } from './materials.ts';
// ★ M-05 资产化：槽位契约（纯数据）+ 变体覆盖执行器（注册 11 个变体几何函数）。
//   默认路径（opts.variantSet 缺省）**不触碰**这两条新链路 → 与现状逐比特等价。
import { variantKey } from './accessories.ts';
import { applySlotOverrides } from './pieceVariants.ts';
// ★ S0 护栏（M-08a）：关节契约 / 父链 / 顶高梯度的**唯一真相源 SSOT** 已抽出到
//   零依赖的 `pieceJoints.ts`（`accessories.ts` 的 `SlotSpec.anchor` 亦由其派生）。
//   本文件**删除本地定义**改为 import；数值逐项不变（零几何改动，由
//   `scripts/check-piece-contract.mjs` 黄金值断言守护）。
import { SUBGROUP_JOINTS, SUBGROUP_PARENTS, PIECE_TOP_Y } from './pieceJoints.ts';
import { createGlbPieceMesh, glbAssemblyEnabled, preloadGlbPieces } from './glbAssembly.ts';
import { createProcRigPieceMesh, procRigEnabled } from './procRig.ts';
import { capturePiecePoseBaseline } from './piecePose.ts';

/**
 * GLB 装配开关（P4-WIRE-02）：**模块加载时求值一次**，避免每次建棋都解析 URL。
 * 默认关闭；`?glb=1` 开启。关闭时 `createPieceMesh` 走**完全相同的**程序化路径（零回归）。
 */
const GLB_SWITCH = glbAssemblyEnabled();

/**
 * 手搓刚性蒙皮开关（P4-PROC-01）：🔴 2026-12-01 更正——**默认开启走 procrig**；
 *   `?procrig=0` 显式回退本程序化路径（供 A/B 对比测绘）。
 *   原文「默认关闭；`?procrig=1` 开启」已作废，留此供追溯。
 * 关闭时下面的分支整段跳过 ⇒ 现有程序化路径逐字节不变。
 */
const PROCRIG_SWITCH = procRigEnabled();
// ★ S1 抽象等价重构（M-08c）：人形（P/A）改由 spec 驱动（`buildHumanoid`）。
//   ★ S2 铺开（M-08d）：N 骑手 / R 御手+持戈兵 / C 操作兵 / K 坐姿 亦改由 spec 驱动。
//   开关 `HUMANOID_RIG`（esbuild `define` 注入，默认 true）：
//     true  → 走 spec 路径；旧内联路径被常量折叠 + 死代码消除（**不进产物**）。
//     false → 保留旧内联路径（`devtools/compare-humanoid-rig.mjs` 双档对拍用）。
//   零依赖：humanoid.ts 不 import three / 任何项目模块。
import {
  buildHumanoid, PAWN_SPEC, ADVISOR_SPEC,
  RIDER_SPEC, driverSpec, spearmanSpec, cannonSoldierSpec, kingSpec,
  FOOT as HUMAN_FOOT
} from './humanoid.ts';

/**
 * S1 特性开关（esbuild `define` 注入，默认 true）。
 *
 * ⚠ **必须在 `if` 处内联此表达式**，不能先赋给 `const` 再判断：
 *   实测 esbuild 0.28 只把 `define` 值折叠进**同一条表达式**，**不做变量常量传播**
 *   （`const F=…; if(F)` 不会被消除；跨模块 `import` 的常量同理 —— 已用探针逐一验证）。
 *   内联写法在 `minify`（PROD 档）下：`(typeof true === 'boolean') ? true : true → true`
 *   → `if (true)` → 旧内联路径被死代码消除。已验证：`src/main` 双档产物逐字符 diff
 *   仅差开关字面量，且 `devtools/compare-humanoid-rig.mjs` 报告 DCE 体积下降。
 *   纯 Node（无 define，被直接 import）时 `typeof` 对未声明标识符**不抛异常** → 安全回退 true。
 */
declare const __HUMANOID_RIG__: boolean;

/* ============================================================
 * 常量
 * ============================================================ */

/** @deprecated 去基座后保留，仅为外部兼容（原底座半径不再使用） */
export const PIECE_BASE_RADIUS = 0.40;
export const PIECE_MAX_RADIUS = 0.44;

/**
 * 人物/器物起始高度（底座 + 内台）。
 * Phase 1 去基座：历史 FOOT=0.086 保留为「统一下降量」——所有棋子身体部件的
 *  Y 坐标在 Parts.add/strut 内统一减 FOOT（art-bible §5.1 纯减法），
 *  于是靴底/轮底/马蹄直接踩到棋盘面 y=0，总高同步下降 0.086。
 */
const FOOT = 0.086;

/** 底座顶面汉字标识（保留供旗帜/日志备用，不再用于底座贴图） */
export const PIECE_GLYPH: Record<string, Record<string, string>> = {
  r: { K: '帥', A: '仕', B: '相', N: '馬', R: '俥', C: '炮', P: '兵' },
  b: { K: '將', A: '士', B: '象', N: '馬', R: '車', C: '砲', P: '卒' }
};

/** 各类型标称总高（去基座后，含最高装饰，master-plan §1.1）
 *  QIN-P15-FIX2（反馈 #1）：crown 恢复原比例后，K 顶高从 1.29（crown 撑高）
 *  下修至 ~1.15（throne 高背撑高，与 art-royal-throne §2.1「龙椅为高度主体」
 *  的设计口径一致）。其他兵种不变。
 *
 *  ★ M-03 对齐修正（02-四视角视觉评估 §9 #5/#8/#10 + 04 验证 E 节）：
 *    - K 1.15 → 1.00：R-3 座屏化后「高背板」不再是最高点，最高点改由鹖冠立缨
 *      承担（实测 ~0.99）。声明值必须等于实测，否则 animator/CaptureAction 的
 *      抬升基准会凭空多出 0.15（C 的 D7 同款问题）。
 *    - C 0.93 → 0.90：对齐实测 0.899（D7）。
 *    - B 0.79 → 0.74：高冠降 25% 后实测 ~0.74（#8）。
 *    ⚠ 这三个常量写入 group.userData.topY，消费点见 animator.ts / CaptureAction.ts /
 *      followCamera.ts / ui/input.ts，改后已逐点核对（04 文档 §5）。 */
// ★ S0 护栏：定义已搬移至零依赖 SSOT `pieceJoints.ts`（搬移优于复制，避免第二真相源）。
//   本处仅**重新导出**，保持既有 `import { PIECE_TOP_Y } from './pieceFactory.ts'` 引用路径向后兼容。
//   消费点（userData.topY 等）见本文件 createPieceMesh / animator / CaptureAction / followCamera / ui。
export { PIECE_TOP_Y };

/**
 * L4b：支持低模 LOD 的兵种（lod-spec §2.2）——R/C/K 三型。
 * 工程侧 LOD 切换据此为这些兵种额外建 lodLevel=1 模板；
 * P/N/B/A 本期不降段，lodLevel=1 会被 buildTemplate 忽略（退化为完整几何）。
 */
export const LOD_TYPES = ['R', 'C', 'K'];

/**
 * K 整体等比预缩放（用户拍板：路径 B，idleGroup.scale=1.25；crown 零加长）。
 * 顶高 1.0332 → 1.0332×1.25 ≈ 1.29，体量 ≈ ×1.95。
 * ⚠ 预缩放锁定：K 的 idleGroup.scale 恒定 1.25，任何动画/崩解不得把它写成 1.0。
 *    MoveAction / CaptureAction / PieceChoreography 已改为按 idleGroup 自身基准缩放。
 */
export const K_IDLE_SCALE = 1.25;

/* ============================================================
 * 几何体简写
 * ============================================================ */

/* ---- L4b 低模 LOD（美术侧模板，lod-spec.md §2，2026-08 落地）----
 * 构建期同步读取 _lodLevel（0=完整 / 1=低模）。buildTemplate 全程同步执行，
 * 每次入口重新赋值，无跨模板污染/并发风险。
 * 降段仅作用于 R/C/K 三型（lod-spec §2.2；P/N/B/A 体量小、辨识风险高，本期不降段）。
 * 关键剪影件（R 车轮 / K 鹖冠 / K 王座 / C A 架，lod-spec §3 红线）
 * 一律走 *Keep 变体，任何 LOD 级别都保持现状段数。 */
let _lodLevel = 0;

/** 低模段数映射表（lod-spec §2.1 最终参数；键=现状段数，值=低模段数）。
 *  表内缺省值在低模下保持不变（_lod 原样返回）。 */
const _lodSeg = {
  cyl:   { 14: 8, 12: 8, 10: 6, 8: 6, 6: 6 },      // 12/14→8；显式 10→6（自 §2.1「列待确认」升级为落地参数）
  sphW:  { 12: 6, 10: 8, 9: 7, 8: 6, 7: 5, 6: 6 }, // 12→6（§2.1）；其余按比例降一档
  sphH:  { 10: 6, 8: 6, 7: 5, 6: 5, 5: 4, 4: 4 },
  domeW: { 12: 6, 10: 6, 8: 6, 6: 6 },
  domeH: { 7: 4, 6: 4, 4: 4 },
  torTS: { 18: 12, 16: 12, 14: 12, 12: 12, 10: 10, 8: 8 }, // rs 保持（§2.1「rs 6 保持」）；ts 地板 12
  strut: { 10: 6, 9: 6, 8: 6, 6: 6, 5: 5 }          // 8→6；显式 10→6
};
const _lod = (table: Record<string, number>, v: number): number => (_lodLevel >= 1 && table[v] !== undefined) ? table[v]! : v;

const cyl = (rt: number, rb: number, h: number, seg = 12): any => new THREE.CylinderGeometry(rt, rb, h, _lod(_lodSeg.cyl, seg), 1);
const box = (w: number, h: number, d: number): any => new THREE.BoxGeometry(w, h, d);
const sph = (r: number, w = 12, h = 10): any => new THREE.SphereGeometry(r, _lod(_lodSeg.sphW, w), _lod(_lodSeg.sphH, h));
const dome = (r: number, w = 12, h = 7, frac = 0.6): any =>
  new THREE.SphereGeometry(r, _lod(_lodSeg.domeW, w), _lod(_lodSeg.domeH, h), 0, Math.PI * 2, 0, Math.PI * frac);
const tor = (R: number, t: number, rs = 6, ts = 18): any => new THREE.TorusGeometry(R, t, rs, _lod(_lodSeg.torTS, ts));

/* 关键剪影件「不降段」变体（lod-spec §3 红线）——任何 LOD 级别保持现状段数。
 * 对应 R 车轮（tor/cyl/sph）、K 鹖冠（cyl/sph/strut）、K 王座（cyl/sph/strut）、C A 架（strut）。 */
const cylKeep = (rt: number, rb: number, h: number, seg = 12): any => new THREE.CylinderGeometry(rt, rb, h, seg, 1);
const sphKeep = (r: number, w = 12, h = 10): any => new THREE.SphereGeometry(r, w, h);
const domeKeep = (r: number, w = 12, h = 7, frac = 0.6): any =>
  new THREE.SphereGeometry(r, w, h, 0, Math.PI * 2, 0, Math.PI * frac);
const torKeep = (R: number, t: number, rs = 6, ts = 18): any => new THREE.TorusGeometry(R, t, rs, ts);

/** 轻微弯曲的旗面（PlaneGeometry + 顶点位移，仍为 indexed 几何体） */
function curvedBanner(w: number, h: number, bend: number, segs = 8): any {
  const g = new THREE.PlaneGeometry(w, h, segs, 2);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const t = p.getX(i) / w + 0.5;              // 0..1
    const v = p.getY(i) / h + 0.5;
    p.setZ(i, Math.sin(t * Math.PI * 1.55) * bend * (0.35 + 0.65 * t)
      + Math.sin(v * Math.PI * 2.0) * bend * 0.25 * t);
  }
  p.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}

/* ============================================================
 * 零件收集器（按材质合并）
 * ============================================================ */

const _v3a = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _v2one = new THREE.Vector2(1, 1);

/** 把 Canvas 贴图像素读入内存（仅木纹等单面贴图；banner 双面不在此路径）。
 *  返回 { w, h, data } 或 null（读取失败时退回纯色）。 */
const _mapCache = new Map();
function _sampleMap(tex: any): any {
  if (_mapCache.has(tex)) return _mapCache.get(tex);
  let entry = null;
  try {
    const img = tex && tex.image;
    const w = img && img.width ? img.width : 0;
    const h = img && img.height ? img.height : 0;
    if (w > 0 && h > 0 && img.getContext) {
      // willReadFrequently: 该 canvas 仅用于多次 getImageData 采样贴图，
      // 启用后可避免浏览器在 GPU↔CPU 间反复搬运、消除 willReadFrequently 性能告警。
      const id = img.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
      entry = { w: w, h: h, data: id.data };
    }
  } catch (e) { entry = null; }
  _mapCache.set(tex, entry);
  return entry;
}

class Parts {
  list: any[];
  /** 强制单材质族（Sprint1 PERF-1 回归修复）：build() 跳过 matte/metal 双族拆分，
   *  整个子组合并为单 mesh（用 matte 族代表材质，顶点色烘焙保留零件颜色）。
   *  代价：金属件（甲片/青铜/鎏金）失去金属高光，仅保留颜色。
   *  用于 P 及高 dc 兵种（R/A/K/C），把每子组 draw call 从 ≤2 压到恒 1，
   *  使全盘 32 子 mesh 总数回落到 ≤185 预算内。 */
  forceSingle: boolean;
  constructor(forceSingle = false) { this.list = []; this.forceSingle = forceSingle; }

  /** 放置一个零件：pos / rot(Euler XYZ) / scale
   *  ★ 去基座统一偏移：所有零件的 Y 坐标减 FOOT（0.086），
   *    即"整枚棋子身体下移 0.086"，靴/轮/蹄直接踩地（art-bible §5.1）。 */
  add(geom: any, mat: any, opts: any): this {
    const o = opts || {};
    const pos = o.pos || [0, 0, 0];
    const rot = o.rot || [0, 0, 0];
    const scl = o.scale || [1, 1, 1];
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(pos[0], pos[1] - FOOT, pos[2]),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'XYZ')),
      new THREE.Vector3(scl[0], scl[1], scl[2])
    );
    geom.applyMatrix4(m);
    this.list.push({ geom: geom, mat: mat });
    return this;
  }

  /** 从 A 点到 B 点的圆柱（腿、臂、杆、索、支架）；Y 同减 FOOT */
  strut(mat: any, a: any, b: any, rTop: number, rBot: number, seg: number = 12): this {
    return this._strutImpl(mat, a, b, rTop, rBot, seg, true);
  }

  /** 关键剪影件「不降段」变体（lod-spec §3 红线）：R 车轮辐条/K 鹖冠立缨/C A 架斜梁等保持现状段数 */
  strutKeep(mat: any, a: any, b: any, rTop: number, rBot: number, seg: number = 12): this {
    return this._strutImpl(mat, a, b, rTop, rBot, seg, false);
  }

  _strutImpl(mat: any, a: any, b: any, rTop: number, rBot: number, seg: number, applyLod: boolean): this {
    _v3a.set(a[0], a[1] - FOOT, a[2]);
    _v3b.set(b[0], b[1] - FOOT, b[2]);
    const dir = _v3b.clone().sub(_v3a);
    const len = dir.length();
    if (len < 1e-6) return this;
    dir.normalize();
    const mid = _v3a.clone().add(_v3b).multiplyScalar(0.5);
    const s = applyLod ? _lod(_lodSeg.strut, seg || 8) : (seg || 8);
    const g = new THREE.CylinderGeometry(
      rTop, (rBot === undefined ? rTop : rBot), len, s, 1
    );
    const q = new THREE.Quaternion().setFromUnitVectors(_up, dir.clone().negate());
    g.applyMatrix4(new THREE.Matrix4().compose(mid, q, new THREE.Vector3(1, 1, 1)));
    this.list.push({ geom: g, mat: mat });
    return this;
  }

  /**
   * 按「PBR 材质族」合并 -> Mesh 数组（draw call 优化的核心，V6 专项 / H6 双族双 mesh）。
   *
   * 硬约束：子组 2.0 契约要求每个演出子组保持独立 Object3D（windUp/strike/
   * settle/dissolvePose 按子组驱动），因此**绝不跨子组合并**、也**绝不把整个
   * 子组实例化**。这里的合并只发生在**单个子组内部**：
   *   1) 按 `mat.metalness >= 0.5` 把单面零件分入 matteList / metalList 双桶；
   *   2) 顶点色烘焙分别对两桶执行，**emit 两次**（familyMatte / familyMetal）——
   *      甲片(0.85)/鎏金(0.95)/兵刃(0.92) 从布料主导子组中独立出来，恢复金属高光；
   *   3) 金属顶点占比 < 12% 时回退旧单族（单 mesh + 顶点数更多的族代表材质），
   *      以 +0 draw call 避免为个位数金属件多开一族；
   *   4) 双面零件（banner 旗面 / cape 披风）因 culling/贴图语义不同保持独立。
   * 效果：每子组 N 个材质 → ≤2 个单面 mesh（+ 至多 1 个双面特殊件），
   *       32 子 draw call 114 → 峰值约 180（实测上界仍 < 200 达标；上升是预期，
   *       本质是「以 +~60 dc 换金属高光」的视觉优化，三角形数不变）。
   * 代价：同族零件 roughness/metalness 统一到族代表值（视觉差异极小）；
   *       metalRatio < 12% 回退子组内的少量金属件仍失去高金属光泽（颜色仍在）。
   */
  build(): any {
   try {
    const mats = getMaterials();
    // 第一步：统计本子组的族分布（matte / metal / 双面特殊件），并分桶
    let matteVerts = 0, metalVerts = 0;
    const matteList = []; // {geom, mat} metalness < 0.5 的单面零件
    const metalList = []; // {geom, mat} metalness >= 0.5 的单面零件
    const specials = [];  // {geom, mat} 双面保持独立
    for (const p of this.list) {
      if (Array.isArray(p.mat) || !p.mat || p.mat.side === THREE.DoubleSide) {
        specials.push(p);
        continue;
      }
      const n = p.geom.attributes.position.count;
      if (p.mat.metalness >= 0.5) { metalVerts += n; metalList.push(p); }
      else { matteVerts += n; matteList.push(p); }
    }
    const totalVerts = matteVerts + metalVerts;
    const metalRatio = totalVerts > 0 ? metalVerts / totalVerts : 0;

    // 第二步：把单面零件按族分桶烘焙顶点色（颜色 = 材质色 × 贴图像素）
    const bake = (list: any[]) => {
      const geos = [];
      for (const p of list) {
        let g = p.geom.clone(); // 不污染模板共享几何
        const pos = g.attributes.position;
        const uv = g.attributes.uv;
        const col = new Float32Array(pos.count * 3);
        const c = p.mat.color;
        // 木纹等单面贴图材质：采样贴图（× 材质色）烘焙进顶点色，保留纹理观感
        const tex = p.mat.map || null;
        const texData = tex ? _sampleMap(tex) : null;
        for (let i = 0; i < pos.count; i++) {
          let r = c.r, gg = c.g, bb = c.b;
          if (texData && uv) {
            const rep = tex.repeat || _v2one;
            let u = uv.getX(i) * rep.x;
            let v = uv.getY(i) * rep.y;
            u = u - Math.floor(u);
            v = v - Math.floor(v);
            const px = Math.min(texData.w - 1, Math.max(0, Math.floor(u * texData.w)));
            const py = Math.min(texData.h - 1, Math.max(0, Math.floor(v * texData.h)));
            const idx = (py * texData.w + px) * 4;
            r = (texData.data[idx] / 255) * c.r;
            gg = (texData.data[idx + 1] / 255) * c.g;
            bb = (texData.data[idx + 2] / 255) * c.b;
          }
          col[i * 3] = r; col[i * 3 + 1] = gg; col[i * 3 + 2] = bb;
        }
        g.setAttribute('color', new THREE.BufferAttribute(col, 3));
        geos.push(g);
      }
      return geos;
    };
    const matteGeos = bake(matteList);
    const metalGeos = bake(metalList);

    // 第三步：双面特殊件按各自材质独立合并
    const specialByMat = new Map();
    for (const p of specials) {
      const key = Array.isArray(p.mat) ? p.mat : p.mat;
      let arr = specialByMat.get(key);
      if (!arr) { arr = []; specialByMat.set(key, arr); }
      arr.push(p.geom);
    }

    const out: any[] = [];
    const emit = (geos: any[], mat: any): void => {
      if (!geos.length) return;
      let merged;
      if (geos.length === 1) merged = geos[0];
      else {
        merged = mergeGeometries(geos, false);
        if (!merged) { merged = geos[0]; }
        else { for (const g of geos) g.dispose(); }
      }
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      out.push(mesh);
    };

    // 第四步：输出 —— 双族双 mesh（H6）；金属占比过低则回退旧单族（D5：12% 阈值）。
    // ★ Sprint1 PERF-1 回归修复：forceSingle（P 及高 dc 兵种 R/A/K/C 开启）时恒走单族，
    //   整子组合并为 1 mesh（用顶点数更多的族代表材质），draw call 每子组恒 1。
    if (this.forceSingle || metalRatio < 0.12) {
      const familyMat = matteVerts >= metalVerts
        ? mats.families.matte : mats.families.metal;
      emit(matteGeos.concat(metalGeos), familyMat);
    } else {
      emit(matteGeos, mats.families.matte);
      emit(metalGeos, mats.families.metal);
    }
    for (const entry of specialByMat) emit(entry[1], entry[0]);

    this.list.length = 0;
    return out;
   } catch (e) {
    console.error('[RENDER:pieceFactory] Parts.build 子组合并异常', e);
    throw e;
   }
  }
}

/* ============================================================
 * 多分组零件收集器（阶段二：K/C/R 使用命名子组）
 * ============================================================ */

/** 空集合单例（避免每枚棋子构造 MultiParts 时分配一个空 Set） */
const _EMPTY_SET: Set<string> = new Set();

/**
 * ADR-α「配件白名单」（03-资产化分层规格 §6.3 方案 α，用户拍板）。
 *
 * 背景：FORCE_SINGLE 把每个子组压成 1 mesh（顶点色烘焙保留零件颜色），代价是
 *   甲片/青铜/鎏金等金属件失去金属高光。对「身份配件」而言这个代价不可接受 ——
 *   戈刃、盾心、鹖冠、帅旗、车轮毂盖正是玩家在俯视/远视下认子的第一线索。
 *
 * 方案：保持 FORCE_SINGLE 总体策略不变，仅对下列 A 档配件子组**豁免** forceSingle，
 *   让它们在子组内部走 matte/metal 双族拆分（每子组 ≤2 单面 mesh + 至多 1 个
 *   双面特殊件）。硬约束（03 §5.2）：
 *     DC-1 禁新材质族 —— 复用 mats.families.matte / metal 两个既有族代表；
 *     DC-2 禁新贴图   —— 顶点色烘焙沿用既有 `_sampleMap` 路径；
 *     DC-3 子组内按族合并，绝不跨子组合并（演出子组必须保持独立 Object3D）。
 *
 * 白名单 = 03 §6.2 A 档 must（M-06 后由 8 项降为 6 项；R.wheelL/R 见下方 M-06 ⑥）：
 *   P.spear / P.shield、K.banner / K.crown、A.sword / A.shield
 *
 * 代价核算（04 文档 §4 · M-05 实测更正）：金属顶点占比 < 12% 的子组会自动回退单族
 *   （Parts.build 的既有逻辑）。**更正（ADR-β）**：原注释称「R 车轮命中该回退 —— 毂盖
 *   只占约 9% 顶点 ⇒ R.wheelL/R Δmesh=0」，与实测不符 —— R 车轮毂盖(accentDim 金属)
 *   顶点占比实测 ≈20%（≥12% 阈值），故 **R.wheelL/R 各 +1 mesh（双族）**，
 *   实测 R 型 mesh 8→10（+2/盘）。真正命中回退的是 **C.wheelL/R**（未入白名单，恒单族）。
 *   其余 6 项（P.spear/shield、K.banner/crown、A.sword/shield）各 +1 mesh/实例。
 *
 * ★ M-06 ⑥（07 裁定 §5 · 用户拍板）：**R.wheelL/R 移出白名单**（走单族）。
 *   取舍依据：触发双族的金属件只有单枚 r≈0.032 的毂盖；棋类主视角为俯视，车轮绕 Y 旋转
 *   90° 呈细边、毂盖盘面完全侧对镜头，金属高光**不可见** → 美术代价 ≈0。收益：每枚 R
 *   −2 mesh × 4 枚 = **回收 8 dc**。**注意**：白名单只决定子组内是否按材质族拆 2 mesh，
 *   **子组本身始终是独立 Object3D Group** → R.wheelL/R 的**换装能力不受影响**
 *   （M-05「R 六辐轮」变体仍挂在同一 wheelL/wheelR 关节上，仍可用）。
 */
const ACCESSORY_WHITELIST: Record<string, Set<string>> = {
  P: new Set(['spear', 'shield']),
  K: new Set(['banner', 'crown']),
  A: new Set(['sword', 'shield'])
};

class MultiParts {
  groups: Map<string, Parts>;
  defaultName: string;
  /** 子组强制单材质族（Sprint1 PERF-1 修复）：所有子组 build() 跳过双族拆分 */
  forceSingle: boolean;
  /** ADR-α：豁免 forceSingle 的配件子组名集合（空集合 = 全部强制单族） */
  whitelist: Set<string>;
  constructor(forceSingle = false, whitelist?: Set<string>) {
    this.groups = new Map();
    /** 默认组名（不归属动画子组的公共零件归入此组，最终放入 idleGroup 顶层，如 R 车轮） */
    this.defaultName = '_base';
    this.forceSingle = forceSingle;
    this.whitelist = whitelist || _EMPTY_SET;
  }

  /** 取指定名称的 Parts 收集器；不存在则创建。
   *  ★ ADR-α：命中白名单的配件子组传 forceSingle=false，走 matte/metal 双族拆分，
   *    恢复金属高光；其余子组继承 forceSingle（合并为 1 mesh）。 */
  get(name: string): any {
    if (!this.groups.has(name)) {
      this.groups.set(name, new Parts(this.forceSingle && !this.whitelist.has(name)));
    }
    return this.groups.get(name);
  }

  /** 默认收集器（不归属动画子组的公共零件） */
  get base(): any { return this.get(this.defaultName); }

  /** 全部构建 -> { groupName: [THREE.Mesh][] } */
  buildAll(): Record<string, any> {
    const result: Record<string, any> = {};
    for (const [name, parts] of this.groups) {
      result[name] = parts.build();
    }
    return result;
  }
}

/* ============================================================
 * 'P' 兵/卒 —— 秦步兵（持戈 + 圆盾）
 * ============================================================ */

/**
 * ★ S1/S2：人形 spec 发射所需的基本体工厂（LOD 感知），供 `buildHumanoid` 注入。
 * 与各 builder 内联使用的 `cyl/box/sph/dome/tor` **同一批实例**（同一 LOD 段数表）。
 */
const HUMANOID_PRIMS = { cyl, box, sph, dome, tor };

function buildPawn(mp: any, M: any, K: any, side: string): void {
  // ★ S1（M-08c）：人形改由 spec 驱动。数值逐点等于下方旧内联路径（零件级 diff 守护）。
  //   define=false 时保留旧路径；define=true 时旧路径被 DCE（不进产物）。
  //   ⚠ 开关表达式**必须内联**在此处（不可提出为 const，否则 esbuild 不折叠 —— 见顶部说明）。
  if ((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true) {
    // FOOT 自守：spec 的下降量必须与构建期一致（define=true → 常量折叠后无成本）
    if (HUMAN_FOOT !== FOOT) console.error('[RENDER:pieceFactory] humanoid FOOT 漂移', HUMAN_FOOT, FOOT);
    buildHumanoid(mp, M, K, PAWN_SPEC, HUMANOID_PRIMS);
    return;
  }
  const Pb = mp.get('body');     // 躯干 + 头 + 帽（dissolvePose 整体崩姿）
  const armR = mp.get('armR');   // 右臂 + 手（绕右肩 pivot）
  const armL = mp.get('armL');   // 左臂 + 手（绕左肩 pivot）
  const legR = mp.get('legR');   // 右靴（绕足 pivot，低伏 / 踏步）
  const legL = mp.get('legL');   // 左靴
  const shieldP = mp.get('shield'); // 圆盾（绕盾心 pivot，独立子组，便于盾格挡驱动）
  const spearP = mp.get('spear');   // 戈（挂 armR 子节点，随右臂挥动）

  // ── 双腿（按左右拆 legR/legL，绕胯 pivot）──
  // 右腿
  legR.add(box(0.075, 0.045, 0.115), M.bootSole, { pos: [0.055, FOOT + 0.022, -0.028] });
  legR.strut(M.clothDeep, [+0.055, 0.430, -0.010], [+0.055, 0.230, -0.018], 0.034, 0.030, 8);
  legR.add(sph(0.026, 8, 6), M.clothDeep, { pos: [+0.055, 0.230, -0.018] });
  legR.strut(M.clothDeep, [+0.055, 0.230, -0.018], [+0.055, FOOT + 0.045, -0.025], 0.028, 0.024, 8);
  // 左腿
  legL.add(box(0.075, 0.045, 0.115), M.bootSole, { pos: [-0.055, FOOT + 0.022, -0.028] });
  legL.strut(M.clothDeep, [-0.055, 0.430, -0.010], [-0.055, 0.230, -0.018], 0.034, 0.030, 8);
  legL.add(sph(0.026, 8, 6), M.clothDeep, { pos: [-0.055, 0.230, -0.018] });
  legL.strut(M.clothDeep, [-0.055, 0.230, -0.018], [-0.055, FOOT + 0.045, -0.025], 0.028, 0.024, 8);

  // ── 躯干（body 组，与旧一致）──
  Pb.add(cyl(0.105, 0.155, 0.235, 14), M.cloth, { pos: [0, FOOT + 0.118, 0] });
  Pb.add(tor(0.150, 0.012, 5, 16), M.clothDeep, { pos: [0, FOOT + 0.024, 0], rot: [Math.PI / 2, 0, 0] });
  Pb.add(tor(0.108, 0.016, 5, 16), M.leather, { pos: [0, 0.345, 0], rot: [Math.PI / 2, 0, 0] });
  Pb.add(cyl(0.100, 0.112, 0.185, 14), M.clothDeep, { pos: [0, 0.437, 0] });
  Pb.add(cyl(0.110, 0.118, 0.060, 14), M.clothDeep, { pos: [0, 0.378, 0] });
  Pb.add(cyl(0.118, 0.122, 0.022, 14), M.armor, { pos: [0, 0.375, 0] });
  Pb.add(cyl(0.118, 0.122, 0.022, 14), M.armor, { pos: [0, 0.435, 0] });
  Pb.add(cyl(0.116, 0.120, 0.022, 14), M.armor, { pos: [0, 0.492, 0] });
  Pb.add(sph(0.050, 10, 8), M.armorDeep, { pos: [0.098, 0.523, 0] });
  Pb.add(sph(0.050, 10, 8), M.armorDeep, { pos: [-0.098, 0.523, 0] });
  Pb.add(cyl(0.062, 0.080, 0.024, 12), M.accentDim, { pos: [0, 0.542, 0] });
  Pb.add(cyl(0.030, 0.032, 0.038, 8), M.skin, { pos: [0, 0.566, 0] });
  Pb.add(sph(0.056, 12, 10), M.skin, { pos: [0, 0.618, -0.006] });
  Pb.add(cyl(0.072, 0.076, 0.012, 14), M.clothDeep, { pos: [0, 0.657, -0.004] });
  Pb.add(tor(0.062, 0.008, 5, 14), M.leather, { pos: [0, 0.664, -0.004], rot: [Math.PI / 2, 0, 0] });
  Pb.add(cyl(0.022, 0.068, 0.070, 12), M.cloth, { pos: [0, 0.700, -0.004], rot: [-0.12, 0, 0] });

  // ── 右臂（armR 组，绕右肩 pivot）—— 大臂 + 小臂 + 手 ──
  armR.strut(M.clothDeep, [+0.096, 0.505, 0.000], [+0.122, 0.438, -0.006], 0.030, 0.026, 8); // 大臂
  armR.add(sph(0.026, 9, 7), M.clothDeep, { pos: [+0.122, 0.438, -0.006] });                   // 肘
  armR.strut(M.clothDeep, [+0.122, 0.438, -0.006], [+0.150, 0.372, -0.012], 0.026, 0.022, 8);  // 小臂
  armR.add(sph(0.032, 10, 8), M.skin, { pos: [0.156, 0.366, -0.014] });                          // 手

  // ── 左臂（armL 组，绕左肩 pivot）──
  armL.strut(M.clothDeep, [-0.096, 0.505, 0.000], [-0.122, 0.454, -0.020], 0.030, 0.026, 8);
  armL.add(sph(0.026, 9, 7), M.clothDeep, { pos: [-0.122, 0.454, -0.020] });
  armL.strut(M.clothDeep, [-0.122, 0.454, -0.020], [-0.148, 0.402, -0.040], 0.026, 0.022, 8);
  armL.add(sph(0.032, 10, 8), M.skin, { pos: [-0.152, 0.398, -0.046] });

  // ── 戈（spear 组，挂 armR 子节点 —— 随右臂挥动；绕握把 pivot 自转）──
  // 坐标基准 = 右小臂末端手附近（piece-local，与旧 arm 组戈位一致）
  spearP.add(cyl(0.011, 0.013, 0.600, 8), M.woodDeep, { pos: [0.170, 0.440, -0.020], rot: [-0.055, 0, 0] });
  spearP.add(box(0.118, 0.028, 0.011), K.bronze, { pos: [0.226, 0.700, -0.030], rot: [0, 0, -0.10] });
  spearP.add(box(0.052, 0.020, 0.011), K.bronze, { pos: [0.126, 0.686, -0.030] });
  spearP.add(cyl(0.000, 0.018, 0.050, 8), K.bronze, { pos: [0.170, 0.765, -0.030] });

  // ── 小圆盾（shield 组，绕盾心 pivot，独立子组）── 面向 -Z，贴左前臂前
  shieldP.add(cyl(0.094, 0.094, 0.018, 14), M.leather, { pos: [-0.176, 0.400, -0.058], rot: [Math.PI / 2, 0, 0] });
  shieldP.add(tor(0.094, 0.012, 5, 16), M.accentDim, { pos: [-0.176, 0.400, -0.058] });
  shieldP.add(sph(0.030, 10, 8), K.bronze, { pos: [-0.176, 0.400, -0.076] });
}

/* ============================================================
 * 'N' 马 —— 骑兵（人骑在马上）
 * ============================================================ */

function buildHorse(mp: any, M: any, K: any, side: string): void {
  // Sprint 3：拆 mount → bodyHorse（马身/颈/头/鬃/面帘/尾/鞍，绕马身关节自转）
  // + legFL/legFR/legBL/legBR（各承载一条腿，绕各自髋 hip 锚点自转，四蹄步态）
  // 腿几何以绝对坐标写入对应子组；buildTemplate 多分组路径对带 joint 的子组
  // 自动 geometry.translate(-hip) + g.position = hip，使腿绕髋而非棋子根旋转。
  // 锚点取 strut 起点 hip（见 SUBGROUP_JOINTS.N），非 knee（knee 为中间关节）。
  const bodyHorse = mp.get('bodyHorse');
  const legFL = mp.get('legFL');   // 左前腿（髋 [+0.076, 0.300, -0.140]）
  const legFR = mp.get('legFR');   // 右前腿（髋 [-0.076, 0.300, -0.140]）
  const legBL = mp.get('legBL');   // 左后腿（髋 [+0.080, 0.300,  0.165]）
  const legBR = mp.get('legBR');   // 右后腿（髋 [-0.080, 0.300,  0.165]）
  const riderP = mp.get('rider');   // 骑手 + 长戟（绕骑手关节自转）
  const hide = M.leather;
  // 马身（bodyHorse）
  bodyHorse.add(sph(0.135, 14, 10), hide, { pos: [0, 0.355, 0.015], scale: [0.78, 0.82, 1.42] });
  bodyHorse.add(sph(0.115, 12, 9), hide, { pos: [0, 0.372, -0.145], scale: [0.86, 0.90, 0.90] });
  bodyHorse.add(sph(0.120, 12, 9), hide, { pos: [0, 0.358, 0.160], scale: [0.90, 0.95, 0.90] });
  // 颈 + 头 + 口鼻 + 耳
  bodyHorse.strut(hide, [0, 0.600, -0.240], [0, 0.415, -0.130], 0.050, 0.080, 10);
  bodyHorse.add(sph(0.055, 10, 8), hide, { pos: [0, 0.600, -0.282], scale: [0.80, 0.95, 1.42] });
  bodyHorse.add(sph(0.036, 8, 6), hide, { pos: [0, 0.566, -0.344], scale: [0.85, 0.80, 1.00] });
  bodyHorse.add(cyl(0.000, 0.018, 0.044, 6), hide, { pos: [0.028, 0.652, -0.244], rot: [-0.2, 0, 0.15] });
  bodyHorse.add(cyl(0.000, 0.018, 0.044, 6), hide, { pos: [-0.028, 0.652, -0.244], rot: [-0.2, 0, -0.15] });
  // 鬃毛（三角片列）
  bodyHorse.add(box(0.014, 0.058, 0.048), K.hair, { pos: [0, 0.648, -0.232], rot: [0.45, 0, 0] });
  bodyHorse.add(box(0.014, 0.062, 0.048), K.hair, { pos: [0, 0.610, -0.190], rot: [0.55, 0, 0] });
  bodyHorse.add(box(0.014, 0.058, 0.048), K.hair, { pos: [0, 0.564, -0.152], rot: [0.62, 0, 0] });
  // 马面帘
  bodyHorse.add(box(0.060, 0.075, 0.018), M.armor, { pos: [0, 0.610, -0.342], rot: [0.12, 0, 0] });
  // 四腿（anatomy 大腿/小腿/蹄；FL 抬起动势，FR/BL/BR 站姿）
  // 肌肉写实：膝 sph 略增粗、大腿小腿 strut 半径微调（零 mesh 增量，不引入金属件）
  // 左前腿 FL 抬起：大腿 hip→knee + 膝球 + 小腿 knee→ankle + 蹄
  legFL.strut(hide, [0.076, 0.300, -0.140], [0.094, 0.220, -0.200], 0.040, 0.032, 8); // 大腿（略粗）
  legFL.add(sph(0.030, 8, 6), hide, { pos: [0.094, 0.220, -0.200] });                   // 膝（略粗）
  legFL.strut(hide, [0.094, 0.220, -0.200], [0.108, FOOT + 0.018, -0.262], 0.030, 0.024, 8); // 小腿（略粗）
  legFL.add(box(0.034, 0.018, 0.040), M.hoofSole, { pos: [+0.108, FOOT + 0.009, -0.262] }); // 蹄
  // 右前腿 FR 落地
  legFR.strut(hide, [-0.076, 0.300, -0.140], [-0.080, 0.220, -0.155], 0.040, 0.032, 8);
  legFR.add(sph(0.030, 8, 6), hide, { pos: [-0.080, 0.220, -0.155] });
  legFR.strut(hide, [-0.080, 0.220, -0.155], [-0.082, FOOT + 0.018, -0.170], 0.030, 0.024, 8);
  legFR.add(box(0.034, 0.018, 0.040), M.hoofSole, { pos: [-0.082, FOOT + 0.009, -0.170] });
  // 左后腿 BL 落地
  legBL.strut(hide, [0.080, 0.300, 0.165], [0.084, 0.220, 0.188], 0.040, 0.032, 8);
  legBL.add(sph(0.030, 8, 6), hide, { pos: [0.084, 0.220, 0.188] });
  legBL.strut(hide, [0.084, 0.220, 0.188], [0.086, FOOT + 0.018, 0.208], 0.030, 0.024, 8);
  legBL.add(box(0.034, 0.018, 0.040), M.hoofSole, { pos: [+0.086, FOOT + 0.009,  0.208] });
  // 右后腿 BR 落地
  legBR.strut(hide, [-0.080, 0.300, 0.165], [-0.084, 0.220, 0.188], 0.040, 0.032, 8);
  legBR.add(sph(0.030, 8, 6), hide, { pos: [-0.084, 0.220, 0.188] });
  legBR.strut(hide, [-0.084, 0.220, 0.188], [-0.086, FOOT + 0.018, 0.208], 0.030, 0.024, 8);
  legBR.add(box(0.034, 0.018, 0.040), M.hoofSole, { pos: [-0.086, FOOT + 0.009,  0.208] });
  // 尾
  bodyHorse.strut(K.hair, [0, 0.420, 0.240], [0, 0.196, 0.332], 0.030, 0.010, 8);
  // 鞍
  bodyHorse.add(cyl(0.098, 0.108, 0.052, 12), M.cloth, { pos: [0, 0.438, 0.020], scale: [1, 1, 1.45] });

  /* ---- 骑手（rider，anatomy 完整覆盖）---- */
  // ★ S2（M-08d）：骑手人形改由 spec 驱动（RIDER_SPEC，逐点等价）；**长戟仍内联**（见下方）。
  //   define=false 保留旧内联路径（逐点等值由 compare-humanoid-rig.mjs 守护）。
  if ((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true) {
    if (HUMAN_FOOT !== FOOT) console.error('[RENDER:pieceFactory] humanoid FOOT 漂移', HUMAN_FOOT, FOOT);
    buildHumanoid(mp, M, K, RIDER_SPEC, HUMANOID_PRIMS);
  } else {
    // 腿（大腿外侧夹马身，小腿下垂贴马肋）
    riderP.strut(M.clothDeep, [+0.062, 0.430, 0.005], [+0.078, 0.300, -0.020], 0.034, 0.030, 8); // 大腿
    riderP.strut(M.clothDeep, [-0.062, 0.430, 0.005], [-0.078, 0.300, -0.020], 0.034, 0.030, 8);
    riderP.strut(M.clothDeep, [+0.078, 0.300, -0.020], [+0.072, 0.180, -0.018], 0.028, 0.024, 8); // 小腿
    riderP.strut(M.clothDeep, [-0.078, 0.300, -0.020], [-0.072, 0.180, -0.018], 0.028, 0.024, 8);
    // 战靴
    riderP.add(box(0.052, 0.030, 0.080), M.bootSole, { pos: [+0.072, 0.150, -0.018] });
    riderP.add(box(0.052, 0.030, 0.080), M.bootSole, { pos: [-0.072, 0.150, -0.018] });
    // 髋部胯下
    riderP.add(sph(0.070, 10, 8), M.cloth, { pos: [0, 0.490, 0.020] });
    // 腹部（anatomy 腹部，独立层）
    riderP.add(cyl(0.080, 0.092, 0.080, 12), M.clothDeep, { pos: [0, 0.510, 0.012] });
    // 胸部 + 鱼鳞甲（anatomy 胸部，3 层甲片区分胸/腹过渡）
    riderP.strut(M.cloth, [+0.078, 0.482, 0.005], [+0.116, 0.338, -0.098], 0.034, 0.026, 8);
    riderP.strut(M.cloth, [-0.078, 0.482, 0.005], [-0.116, 0.338, -0.098], 0.034, 0.026, 8);
    riderP.add(cyl(0.082, 0.096, 0.160, 12), M.armorDeep, { pos: [0, 0.580, 0.010] });
    riderP.add(cyl(0.101, 0.104, 0.020, 12), M.armor, { pos: [0, 0.548, 0.010] });
    riderP.add(cyl(0.099, 0.102, 0.020, 12), M.armor, { pos: [0, 0.608, 0.010] });
    riderP.add(sph(0.045, 10, 8), M.armorDeep, { pos: [0.086, 0.652, 0.010] });
    riderP.add(sph(0.045, 10, 8), M.armorDeep, { pos: [-0.086, 0.652, 0.010] });
    // 颈 + 头
    riderP.add(cyl(0.026, 0.028, 0.030, 8), M.skin, { pos: [0, 0.676, 0.008] });
    riderP.add(sph(0.050, 12, 10), M.skin, { pos: [0, 0.716, 0.002] });
    // 兜鍪 + 顿项 + 缨
    riderP.add(cyl(0.058, 0.070, 0.032, 12), M.armorDeep, { pos: [0, 0.704, 0.002] });
    riderP.add(dome(0.056, 12, 7, 0.58), M.armor, { pos: [0, 0.732, 0.002] });
    riderP.add(cyl(0.000, 0.020, 0.062, 8), M.plume, { pos: [0, 0.796, 0.002] });
    // 双臂持戟（anatomy 大臂 + 小臂 + 手）
    riderP.strut(M.armorDeep, [+0.088, 0.638, 0.005], [+0.110, 0.590, -0.040], 0.030, 0.026, 8); // 大臂
    riderP.add(sph(0.024, 8, 6), M.armorDeep, { pos: [+0.110, 0.590, -0.040] });                    // 肘
    riderP.strut(M.armorDeep, [+0.110, 0.590, -0.040], [+0.132, 0.548, -0.086], 0.024, 0.020, 8); // 小臂
    riderP.strut(M.armorDeep, [-0.088, 0.638, 0.005], [-0.104, 0.598, 0.020], 0.030, 0.026, 8);
    riderP.add(sph(0.024, 8, 6), M.armorDeep, { pos: [-0.104, 0.598, 0.020] });
    riderP.strut(M.armorDeep, [-0.104, 0.598, 0.020], [-0.120, 0.556, 0.060], 0.024, 0.020, 8);
    // 手
    riderP.add(sph(0.030, 10, 8), M.skin, { pos: [0.136, 0.542, -0.094] });
  }
  // 长戟（斜指前上方）
  riderP.add(cyl(0.011, 0.013, 0.680, 8), M.woodDeep, { pos: [0.132, 0.610, -0.010], rot: [-0.742, 0, 0] });
  riderP.strut(K.bronze, [0.132, 0.945, -0.320], [0.132, 0.858, -0.236], 0.000, 0.024, 8);
  riderP.add(box(0.010, 0.072, 0.030), K.bronze, { pos: [0.132, 0.840, -0.262], rot: [-0.742, 0, 0.28] });
}

/* ============================================================
 * 'B' 象/相 —— 书生（宽袖深衣 + 捧简牍）
 * ============================================================ */

function buildElephant(mp: any, M: any, K: any, side: string): void {
  const robeP = mp.get('bodyRobe'); // 袍身躯干 + 头 + 帽（静止主体，绕袍身关节微动）
  const hemP = mp.get('hem');       // 下摆（独立子组，绕腰 pivot [0,0.200,0] 飘动）
  const armsP = mp.get('arms');     // 宽袖大臂 + 双手 + 简牍（绕肩关节摆动）
  // ★ S2b-step4（M-08d2）：持械双臂肘物化 —— 肘球 + 小臂 + 袖口环拆入 forearmR/L
  //   （枢轴 = 肘球局部 [±0.140, 0.376, −0.026]；静态外观恒不变）。双手 + 简牍留 arms
  //   （捧持物随前臂的驱动语义属接线轮，带姿态评审）。B 无 spec → 内联单路径直接拆。
  const forearmRP = mp.get('forearmR');
  const forearmLP = mp.get('forearmL');

  // 履（接触面用鞋底材质）
  robeP.add(box(0.070, 0.035, 0.100), M.bootSole, { pos: [0.048, FOOT + 0.018, -0.030] });
  robeP.add(box(0.070, 0.035, 0.100), M.bootSole, { pos: [-0.048, FOOT + 0.018, -0.030] });
  // 深衣（袍身躯干，腰以上车削，下摆移入 hem 子组）
  const robePts = [
    new THREE.Vector2(0.006, FOOT),
    new THREE.Vector2(0.172, FOOT + 0.004),
    new THREE.Vector2(0.180, 0.130),
    new THREE.Vector2(0.166, 0.240),
    new THREE.Vector2(0.146, 0.360),
    new THREE.Vector2(0.128, 0.460),
    new THREE.Vector2(0.116, 0.530),
    new THREE.Vector2(0.100, 0.578),
    new THREE.Vector2(0.030, 0.600)
  ];
  robeP.add(new THREE.LatheGeometry(robePts, 18), M.robe, {});
  robeP.add(tor(0.174, 0.013, 5, 18), M.clothDeep, { pos: [0, 0.104, 0], rot: [Math.PI / 2, 0, 0] });
  // 大带 + 结
  robeP.add(tor(0.125, 0.018, 5, 18), M.accentDim, { pos: [0, 0.452, 0], rot: [Math.PI / 2, 0, 0] });
  robeP.add(box(0.052, 0.055, 0.020), M.accentDim, { pos: [0, 0.442, -0.126] });
  // 交领
  robeP.add(box(0.098, 0.016, 0.012), M.clothDeep, { pos: [0.034, 0.544, -0.098], rot: [0, 0, 0.62] });
  robeP.add(box(0.098, 0.016, 0.012), M.clothDeep, { pos: [-0.034, 0.544, -0.098], rot: [0, 0, -0.62] });
  robeP.add(cyl(0.048, 0.060, 0.022, 12), M.clothDeep, { pos: [0, 0.585, 0] });
  // 颈 + 头 + 髯
  robeP.add(cyl(0.028, 0.030, 0.034, 8), M.skin, { pos: [0, 0.602, 0] });
  robeP.add(sph(0.055, 12, 10), M.skin, { pos: [0, 0.652, -0.004] });
  robeP.strut(K.hair, [0, 0.632, -0.048], [0, 0.548, -0.030], 0.030, 0.008, 8);
  // 髻 + 进贤冠
  // ★ M-03 #8（B 高冠过长 + 后倾）：冠身高 0.145 → 0.100（整组高度 −25%，约 −0.044），
  //   并把 rot.x 由 −0.18（≈10.3° 后倾）校正为 0（冠轴垂直），冠身/冠板 z 由 0.014/0.002
  //   收到 0.006 对齐头颅垂直轴。修正后 front 头身比 / side 歪戴 / top 前伸投影三视角同改善。
  //   注意：进贤冠是 B 的最高件，降冠后 B 实测顶高 ~0.74 —— PIECE_TOP_Y.B 已同步
  //   由 0.79 改为 0.74（见顶部常量注释），否则动画抬升基准会凭空多 0.05。
  robeP.add(cyl(0.058, 0.064, 0.030, 12), M.clothDeep, { pos: [0, 0.706, 0.004] });
  robeP.add(box(0.082, 0.100, 0.096), M.clothDeep, { pos: [0, 0.762, 0.006], rot: [0, 0, 0] });
  robeP.add(box(0.060, 0.012, 0.098), M.accentDim, { pos: [0, 0.818, 0.006], rot: [0, 0, 0] });
  robeP.add(box(0.070, 0.058, 0.014), M.clothDeep, { pos: [0, 0.726, 0.074], rot: [0.30, 0, 0] });

  // 腹部层（anatomy 腹部，深衣车削分层之下追加独立腹部环）
  robeP.add(cyl(0.158, 0.164, 0.040, 18), M.robe, { pos: [0, 0.220, 0] });
  // 胸部层（anatomy 胸部）
  robeP.add(cyl(0.140, 0.152, 0.060, 18), M.cloth, { pos: [0, 0.330, 0] });
  robeP.add(cyl(0.130, 0.142, 0.040, 18), M.clothDeep, { pos: [0, 0.420, 0] });

  // ★ Sprint 4 下摆 hem：腰际以下裙幅，绕腰 pivot [0,0.200,0] 旋转飘动
  //   几何沿用原 robePts 腰线下段（y∈[FOOT,0.200]）Lathe 车削，含两段裙褶环。
  const hemPts = [
    new THREE.Vector2(0.006, FOOT),
    new THREE.Vector2(0.172, FOOT + 0.004),
    new THREE.Vector2(0.180, 0.130),
    new THREE.Vector2(0.166, 0.200)
  ];
  hemP.add(new THREE.LatheGeometry(hemPts, 18), M.robe, {});
  hemP.add(tor(0.176, 0.012, 5, 18), M.clothDeep, { pos: [0, FOOT + 0.004, 0], rot: [Math.PI / 2, 0, 0] });
  hemP.add(tor(0.170, 0.014, 5, 18), M.accentDim, { pos: [0, 0.130, 0], rot: [Math.PI / 2, 0, 0] });

  // 宽袖 + 双手 + 简牍（arms，绕肩关节摆动，anatomy 大臂 + 小臂 + 手）
  // ★ S2b-step4：大臂段留 arms；肘球 + 小臂 + 袖口环 → forearmR/L（嵌套 arms，见 buildElephant 顶部注）
  // 右臂 大臂
  armsP.strut(M.robe, [+0.104, 0.545, -0.010], [+0.140, 0.462, -0.026], 0.062, 0.072, 12);
  // 左臂 大臂
  armsP.strut(M.robe, [-0.104, 0.545, -0.010], [-0.140, 0.462, -0.026], 0.062, 0.072, 12);
  // 右肘（肘球 + 小臂 + 袖口环）
  forearmRP.add(sph(0.034, 8, 6), M.robe, { pos: [+0.140, 0.462, -0.026] });
  forearmRP.strut(M.robe, [+0.140, 0.462, -0.026], [+0.176, 0.378, -0.042], 0.060, 0.088, 12);
  forearmRP.add(tor(0.084, 0.012, 5, 14), M.clothDeep, { pos: [+0.172, 0.394, -0.040], rot: [1.30, 0, -0.38] });
  // 左肘（肘球 + 小臂 + 袖口环）
  forearmLP.add(sph(0.034, 8, 6), M.robe, { pos: [-0.140, 0.462, -0.026] });
  forearmLP.strut(M.robe, [-0.140, 0.462, -0.026], [-0.176, 0.378, -0.042], 0.060, 0.088, 12);
  forearmLP.add(tor(0.084, 0.012, 5, 14), M.clothDeep, { pos: [-0.172, 0.394, -0.040], rot: [1.30, 0, 0.38] });
  // ★ M-03 #9（袖口悬空环）：红环原落在 [±0.178, 0.372, −0.044]，比小臂末端
  //   （[±0.176, 0.378, −0.042]，端半径 0.088）低 0.006 且外偏，读作「悬在袖外的圈」。
  //   本次沿小臂轴向上内收（y +0.022 → 0.394，x ∓0.006，z +0.004），使环体嵌入袖口下缘。
  //   （★ S2b-step4：环体随小臂拆入 forearmR/L，数值未改。）
  // 手（捧简牍）
  armsP.add(sph(0.032, 10, 8), M.skin, { pos: [+0.052, 0.498, -0.118] });
  armsP.add(sph(0.032, 10, 8), M.skin, { pos: [-0.052, 0.498, -0.118] });
  armsP.add(box(0.168, 0.112, 0.016), K.paper, { pos: [0, 0.516, -0.136], rot: [-0.34, 0, 0] });
  armsP.add(box(0.174, 0.009, 0.020), K.ink, { pos: [0, 0.549, -0.146], rot: [-0.34, 0, 0] });
  armsP.add(box(0.174, 0.009, 0.020), K.ink, { pos: [0, 0.483, -0.124], rot: [-0.34, 0, 0] });
  armsP.add(box(0.006, 0.098, 0.006), K.ink, { pos: [0.046, 0.516, -0.145], rot: [-0.34, 0, 0] });
  armsP.add(box(0.006, 0.098, 0.006), K.ink, { pos: [0, 0.516, -0.145], rot: [-0.34, 0, 0] });
  armsP.add(box(0.006, 0.098, 0.006), K.ink, { pos: [-0.046, 0.516, -0.145], rot: [-0.34, 0, 0] });
}

/* ============================================================
 * 'A' 士/仕 —— 宫廷卫士（筒袖铠 + 双手拄剑）
 * ============================================================ */

function buildAdvisor(mp: any, M: any, K: any, side: string): void {
  // ★ S1（M-08c）：人形改由 spec 驱动（A 现状 = 双腿并入 body / 双臂共享单 arms）。
  //   数值逐点等于下方旧内联路径（零件级 diff 守护）；define=false 时保留旧路径。
  //   ⚠ 开关表达式**必须内联**在此处（见 buildPawn / 顶部说明）。
  if ((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true) {
    if (HUMAN_FOOT !== FOOT) console.error('[RENDER:pieceFactory] humanoid FOOT 漂移', HUMAN_FOOT, FOOT);
    buildHumanoid(mp, M, K, ADVISOR_SPEC, HUMANOID_PRIMS);
    return;
  }
  const Pb = mp.get('body');    // 躯干 + 腿 + 头 + 武弁（dissolvePose 整体崩姿）
  const armP = mp.get('arms');  // 双臂 + 手（按剑下压，绕肩 pivot）
  const swordP = mp.get('sword'); // 剑（挥斩，绕握把 pivot）
  const shieldP = mp.get('shield'); // 盾（A4 新增子组：近卫剑盾的圆盾，windUp/strike 前顶格挡）

  // 大腿/小腿/战靴（anatomy 腿，藏于甲裙之内，仅靴底露出）
  Pb.strut(M.clothDeep, [+0.040, 0.150, 0.000], [+0.040, FOOT + 0.080, 0.000], 0.028, 0.024, 8);
  Pb.strut(M.clothDeep, [-0.040, 0.150, 0.000], [-0.040, FOOT + 0.080, 0.000], 0.028, 0.024, 8);
  Pb.add(box(0.054, 0.024, 0.078), M.bootSole, { pos: [+0.040, FOOT + 0.012, 0.008] });
  Pb.add(box(0.054, 0.024, 0.078), M.bootSole, { pos: [-0.040, FOOT + 0.012, 0.008] });
  // 战靴（接触面用鞋底材质，保留旧位置以贴合甲裙下摆）
  Pb.add(box(0.070, 0.040, 0.100), M.bootSole, { pos: [0.050, FOOT + 0.020, -0.024] });
  Pb.add(box(0.070, 0.040, 0.100), M.bootSole, { pos: [-0.050, FOOT + 0.020, -0.024] });
  // 甲裙
  Pb.add(cyl(0.128, 0.168, 0.254, 14), M.armorDeep, { pos: [0, FOOT + 0.127, 0] });
  Pb.add(cyl(0.152, 0.158, 0.022, 14), M.armor, { pos: [0, 0.160, 0] });
  Pb.add(cyl(0.143, 0.148, 0.022, 14), M.armor, { pos: [0, 0.252, 0] });
  // 腰带
  Pb.add(tor(0.130, 0.017, 5, 18), M.leather, { pos: [0, 0.346, 0], rot: [Math.PI / 2, 0, 0] });
  // 腹部（anatomy 腹部）
  Pb.add(cyl(0.124, 0.134, 0.070, 14), M.armorDeep, { pos: [0, 0.400, 0] });
  // 筒袖铠躯干 + 四层甲片（anatomy 胸部）
  Pb.add(cyl(0.116, 0.132, 0.262, 14), M.armorDeep, { pos: [0, 0.472, 0] });
  Pb.add(cyl(0.136, 0.140, 0.023, 14), M.armor, { pos: [0, 0.382, 0] });
  Pb.add(cyl(0.134, 0.138, 0.023, 14), M.armor, { pos: [0, 0.446, 0] });
  Pb.add(cyl(0.131, 0.135, 0.023, 14), M.armor, { pos: [0, 0.510, 0] });
  Pb.add(cyl(0.127, 0.131, 0.023, 14), M.armor, { pos: [0, 0.572, 0] });
  // 筒袖
  Pb.add(cyl(0.050, 0.060, 0.180, 10), M.armorDeep, { pos: [0.146, 0.472, -0.006] });
  Pb.add(cyl(0.050, 0.060, 0.180, 10), M.armorDeep, { pos: [-0.146, 0.472, -0.006] });
  // 披膊
  Pb.add(dome(0.072, 12, 7, 0.60), M.armor, { pos: [0.140, 0.582, 0] });
  Pb.add(dome(0.072, 12, 7, 0.60), M.armor, { pos: [-0.140, 0.582, 0] });
  // 盆领 + 颈 + 头
  Pb.add(cyl(0.064, 0.086, 0.030, 12), M.accentDim, { pos: [0, 0.615, 0] });
  Pb.add(cyl(0.028, 0.030, 0.030, 8), M.skin, { pos: [0, 0.648, 0] });
  Pb.add(sph(0.056, 12, 10), M.skin, { pos: [0, 0.715, -0.004] });
  // 武弁（D7 拍板：武弁为皮革帽，帽体用 leather 材质槽，对应 HEADGEAR leather_helmet）
  Pb.add(cyl(0.062, 0.068, 0.024, 12), M.accentDim, { pos: [0, 0.756, -0.002] });
  Pb.add(cyl(0.028, 0.062, 0.086, 12), M.leather, { pos: [0, 0.810, -0.002] });
  Pb.add(sph(0.020, 10, 8), M.accent, { pos: [0, 0.860, -0.002] });
  Pb.add(box(0.012, 0.088, 0.008), M.cloth, { pos: [0.052, 0.716, 0.040], rot: [0.16, 0, 0.08] });
  Pb.add(box(0.012, 0.088, 0.008), M.cloth, { pos: [-0.052, 0.716, 0.040], rot: [0.16, 0, -0.08] });

  // 双臂 + 手（arms 组，anatomy 大臂 + 小臂 + 手，按剑下压）
  armP.strut(M.armorDeep, [+0.140, 0.560, -0.006], [+0.094, 0.556, -0.052], 0.032, 0.028, 8);
  armP.add(sph(0.026, 9, 7), M.armorDeep, { pos: [+0.094, 0.556, -0.052] });
  armP.strut(M.armorDeep, [+0.094, 0.556, -0.052], [+0.048, 0.556, -0.154], 0.028, 0.024, 8);
  armP.strut(M.armorDeep, [-0.140, 0.560, -0.006], [-0.094, 0.544, -0.052], 0.032, 0.028, 8);
  armP.add(sph(0.026, 9, 7), M.armorDeep, { pos: [-0.094, 0.544, -0.052] });
  armP.strut(M.armorDeep, [-0.094, 0.544, -0.052], [-0.048, 0.534, -0.154], 0.028, 0.024, 8);
  armP.add(sph(0.032, 10, 8), M.skin, { pos: [+0.036, 0.556, -0.168] });
  armP.add(sph(0.032, 10, 8), M.skin, { pos: [-0.036, 0.532, -0.168] });

  // 双手拄剑（sword 组，绕握把 pivot）—— z 前移 -0.054，剑身移出甲裙前表面（裙底 front z≈-0.168）
  // ★ M-03 #14（剑手脱节）：整组向躯干内收 0.044（z −0.170 → −0.126），使剑柄（皮革握把
  //   y≈0.554）落回双手（arms 组 [±0.036, 0.556, −0.168]）的握持范围，读作「按剑」。
  //   SUBGROUP_JOINTS.A.sword 的 z 已同步为 −0.126（pivot 与几何同帧移动）。
  swordP.add(box(0.048, 0.400, 0.015), K.blade, { pos: [0, 0.288, -0.126] });
  swordP.add(box(0.094, 0.022, 0.030), K.bronze, { pos: [0, 0.500, -0.126] });
  swordP.add(cyl(0.017, 0.019, 0.086, 10), M.leather, { pos: [0, 0.554, -0.126] });
  swordP.add(sph(0.026, 10, 8), K.bronze, { pos: [0, 0.606, -0.126] });

  // 圆盾（shield 组，A4 新增子组）—— 贴身前（z=-0.20，略前于甲裙前表面），
  // 近卫剑盾的盾：木心蒙皮 + 鎏金包边 + 中心护手。绕盾心 pivot（SUBGROUP_JOINTS.A.shield），
  // windUp/strike 前顶格挡（shield.x → -0.15/-0.25，animation-spec §3.4）。
  shieldP.add(cyl(0.112, 0.112, 0.022, 14), M.leather, { pos: [0, 0.45, -0.20], rot: [Math.PI / 2, 0, 0] });         // 盾面（皮甲蒙皮，面朝 -Z）
  shieldP.add(tor(0.112, 0.012, 5, 16), M.accentDim, { pos: [0, 0.45, -0.20] });          // 鎏金包边
  shieldP.add(cyl(0.096, 0.096, 0.012, 14), M.wood, { pos: [0, 0.45, -0.194], rot: [Math.PI / 2, 0, 0] });          // 木心内层
  shieldP.add(sph(0.030, 10, 8), K.bronze, { pos: [0, 0.45, -0.186] });                    // 中心护手凸起
}

/* ============================================================
 * 'R' 车 —— 双马战车（两匹战马 + 车舆 + 御马兵 + 持戈兵）
 * 分组：horses | body(车体) | driver(御马兵) | spearman(持戈兵)
 * ============================================================ */

function buildChariot(mp: any, M: any, K: any, side: string): void {
  const PB = mp.base;       // 底座等公共零件（车轮拆出后仅剩车轴）
  const Ph = mp.get('horses'); // 双马
  const Pc = mp.get('body');   // 车体
  const Pwl = mp.get('wheelL'); // A4 新增子组：左轮（轮转）
  const Pwr = mp.get('wheelR'); // A4 新增子组：右轮（轮转）

  /* ======== 车轮（A4：拆为 wheelL/wheelR 独立子组，可绕车轴自转做轮转写实；B3 轮转随动）======== */
  const WR = 0.220, TUBE = 0.024, WX = 0.260;
  const HUB = FOOT + WR + TUBE;

  buildWheel(Pwl, M, K, -WX, WR, TUBE, HUB);
  buildWheel(Pwr, M, K, +WX, WR, TUBE, HUB);
  // 车轴（留在 base，连接两轮，不随轮子自转）
  PB.add(cyl(0.024, 0.024, 0.540, 10), M.wood, { pos: [0, HUB, 0], rot: [0, 0, Math.PI / 2] });

  /* ======== 车体（body 组）======== */
  // 车舆（方形栏板车厢，前低后高）
  Pc.add(box(0.310, 0.026, 0.270), M.wood, { pos: [0, 0.392, 0.018] });
  Pc.add(box(0.310, 0.130, 0.022), M.wood, { pos: [0, 0.472, 0.148] });
  Pc.add(box(0.022, 0.105, 0.270), M.wood, { pos: [0.144, 0.458, 0.018] });
  Pc.add(box(0.022, 0.105, 0.270), M.wood, { pos: [-0.144, 0.458, 0.018] });
  Pc.add(box(0.310, 0.066, 0.022), M.wood, { pos: [0, 0.440, -0.114] });
  // 栏杆立柱
  Pc.add(cyl(0.012, 0.012, 0.120, 8), M.woodDeep, { pos: [0.138, 0.472, 0.134] });
  Pc.add(cyl(0.012, 0.012, 0.120, 8), M.woodDeep, { pos: [-0.138, 0.472, 0.134] });
  Pc.add(cyl(0.012, 0.012, 0.095, 8), M.woodDeep, { pos: [0.138, 0.458, -0.104] });
  Pc.add(cyl(0.012, 0.012, 0.095, 8), M.woodDeep, { pos: [-0.138, 0.458, -0.104] });
  // 上沿包边
  Pc.add(box(0.320, 0.016, 0.016), M.accentDim, { pos: [0, 0.544, 0.148] });

  // 车辕 + 衡 + 轭（连接马匹方向，朝向 -Z 即前方）
  // ★ M-03 #4（R 纵深压缩）：车辕/衡/轭随马群后移同步**缩短** 0.06，保持「辕端抵马」
  //   的原有相对关系（马群从 −0.520/−0.480 后移到 −0.460/−0.420，见下方 buildOneHorse 调用）。
  Pc.strut(M.wood, [0, 0.378, 0.080], [0, 0.456, -0.280], 0.022, 0.016, 8);
  Pc.add(cyl(0.013, 0.013, 0.270, 8), M.wood, { pos: [0, 0.458, -0.270], rot: [0, 0, Math.PI / 2] });
  Pc.strut(M.woodDeep, [0.078, 0.450, -0.270], [0.104, 0.350, -0.260], 0.011, 0.011, 6);
  Pc.strut(M.woodDeep, [-0.078, 0.450, -0.270], [-0.104, 0.350, -0.260], 0.011, 0.011, 6);

  // 车旗（V6 高度专项：旗杆/旗面/顶饰整体加高，使 R 顶高 0.81 → ~0.99；
  //  仍归 body 子组，windUp/strike/settle 独立变换不受影响）
  Pc.add(cyl(0.010, 0.012, 0.400, 8), M.woodDeep, { pos: [0.104, 0.810, 0.130] });
  Pc.strut(M.accent, [0.104, 1.072, 0.130], [0.104, 1.018, 0.130], 0.000, 0.016, 8);
  Pc.add(
    // D6：车旗 plane 修正为贴图 0.75 等比（原 0.175×0.130=1.35 非等比→汉字压扁）。
    // 面积保持 0.02279 ≈ 原 0.02275（整体缩放补偿，远观体量不变）；旗面 z 范围
    // 收窄后与旗杆（z≈0.118 表面）间隙 0.0145，原轻微穿模一并消除。
    curvedBanner(0.131, 0.174, 0.026, 8),
    getBannerMaterial(PIECE_GLYPH[side]!.R ?? '', side),
    { pos: [0.104, 0.936, 0.038], rot: [0, Math.PI / 2, 0] }
  );

  /* ======== 双马（horses 组，在车前方 -Z 方向）========
   * ★ M-03 #4：马群整体后移 0.06（hzL −0.520→−0.460 / hzR −0.480→−0.420），
   *   配合马首前伸量收窄（buildOneHorse 内 −0.284s→−0.272s 等），
   *   把 R 的 depthZ 从 1.056 压到 ≤1.0，消除相邻格（同一纵列、中心距 GRID=1.0）
   *   的真实互穿。**只压前端马群，不整枚等比缩放**（等比缩放会破坏 R 的高度层级）。 */
  // 左马（略靠后）
  const hxL = -0.110, hzL = -0.460;
  buildOneHorse(Ph, M, K, hxL, hzL, 0.95);
  // 右马（略靠前，形成前后错落）
  const hxR = 0.110, hzR = -0.420;
  buildOneHorse(Ph, M, K, hxR, hzR, 0.98);

  /* ======== 御马兵（driver + driverHead 组，站在车舆前部偏右）========
   * ★ M-03 #12：oz −0.030 → −0.050（与持戈兵各外扩 0.02，缓解躯干重叠）
   * ★ S2b：传真 mp + 组名（旧签名收单个 Parts，spec 无法拆出独立 head 子组） */
  buildDriver(mp, M, K, 'driver', 0.050, -0.050, 0.85, 0.405);

  /* ======== 持戈兵（spearman 组，站在车舆后部偏左）========
   * ★ M-03 #12：oz 0.060 → 0.080
   * ⚠ S2b：spearman **不拆 head**（crew 变体槽位整组重建会叠加重复头部）。 */
  buildSpearman(mp, M, K, 'spearman', -0.050, 0.080, 0.88, 0.405);
}

/** 单侧车轮（A4：wheelL/wheelR 独立子组，绕车轴 HUB pivot 自转）。
 *  ★ L4b 关键剪影件「不降段」（lod-spec §3）：车轮双环 + 辐条 + 轮毂任何 LOD 保段——
 *    「棋盘上唯一圆环轮廓」是 R 的第一辨识线索（辐条为 box 无段数，天然不受 LOD 影响）。 */
function buildWheel(P: any, M: any, K: any, x: number, WR: number, TUBE: number, HUB: number): void {
  P.add(torKeep(WR, TUBE, 8, 18), M.wood, { pos: [x, HUB, 0], rot: [0, Math.PI / 2, 0] });
  P.add(torKeep(WR - 0.024, 0.010, 5, 16), M.woodDeep, { pos: [x, HUB, 0], rot: [0, Math.PI / 2, 0] });
  for (let k = 0; k < 4; k++) {
    P.add(box(0.018, WR * 1.88, 0.018), M.wood, { pos: [x, HUB, 0], rot: [(k * Math.PI) / 4, 0, 0] });
  }
  P.add(cylKeep(0.044, 0.044, 0.068, 12), M.woodDeep, { pos: [x, HUB, 0], rot: [0, 0, Math.PI / 2] });
  P.add(sphKeep(0.032, 10, 8), M.accentDim, { pos: [x * 1.12, HUB, 0] });
}

/** 单匹战马（复用给车用，缩放版） */
function buildOneHorse(P: any, M: any, K: any, ox: number, oz: number, scl: number): void {
  const s = scl || 1.0;
  const hide = M.leather;
  // 马身
  P.add(sph(0.108 * s, 12, 8), hide, { pos: [ox, 0.295 * s + 0.086, oz + 0.012 * s], scale: [0.76*s, 0.80*s, 1.36*s] });
  P.add(sph(0.092 * s, 10, 7), hide, { pos: [ox, 0.308 * s + 0.086, oz - 0.120 * s], scale: [0.84*s, 0.88*s, 0.88*s] });
  P.add(sph(0.096 * s, 10, 7), hide, { pos: [ox, 0.296 * s + 0.086, oz + 0.134 * s], scale: [0.88*s, 0.92*s, 0.88*s] });
  // 颈 + 头
  P.strut(hide, [ox, 0.500 * s + 0.086, oz - 0.200 * s], [ox, 0.345 * s + 0.086, oz - 0.108 * s], 0.040 * s, 0.066 * s, 9);
  // ★ M-03 #4：马首前伸量收窄（0.284s→0.272s / 0.234s→0.226s / 0.202s→0.196s），
  //   与马群后移 0.06 叠加，把 R 的 depthZ 压到 ≤1.0；马身/颈/腿比例不动。
  P.add(sph(0.044 * s, 9, 7), hide, { pos: [ox, 0.500 * s + 0.086, oz - 0.226 * s], scale: [0.78*s, 0.92*s, 1.36*s] });
  P.add(sph(0.028 * s, 7, 5), hide, { pos: [ox, 0.470 * s + 0.086, oz - 0.272 * s], scale: [0.83*s, 0.77*s, 0.96*s] });
  // 耳
  P.add(cyl(0.000, 0.014 * s, 0.036 * s, 5), hide, { pos: [ox + 0.022 * s, 0.542 * s + 0.086, oz - 0.196 * s], rot: [-0.2, 0, 0.15] });
  P.add(cyl(0.000, 0.014 * s, 0.036 * s, 5), hide, { pos: [ox - 0.022 * s, 0.542 * s + 0.086, oz - 0.196 * s], rot: [-0.2, 0, -0.15] });
  // 鬃毛
  P.add(box(0.011 * s, 0.048 * s, 0.040 * s), K.hair, { pos: [ox, 0.540 * s + 0.086, oz - 0.192 * s], rot: [0.45, 0, 0] });
  P.add(box(0.011 * s, 0.052 * s, 0.040 * s), K.hair, { pos: [ox, 0.504 * s + 0.086, oz - 0.156 * s], rot: [0.55, 0, 0] });
  // 马面帘
  P.add(box(0.048 * s, 0.060 * s, 0.014 * s), M.armor, { pos: [ox, 0.504 * s + 0.086, oz - 0.272 * s], rot: [0.12, 0, 0] });
  // 四腿（anatomy 大腿/小腿/蹄；左前右后抬起 = 奔腾姿态）
  // ★ M-03 #3（D5 马蹄孤岛缝）：小腿下端原止于 0.086+0.060s（去基座后 y≈0.057），
  //   而蹄底片只覆盖 y∈[0,0.0152]，中间留出 0.035~0.042 的空隙 —— 审计判为 8 片
  //   `r.hoofSole` 孤岛，侧视肉眼可见「蹄子浮在腿下」。本次把小腿下端下延到
  //   0.086+0.018s（去基座后 y≈0.017，与蹄底片上缘 0.0152 重叠），缝隙焊实。
  //   蹄底片 y 不动 ⇒ R-1 贴地（root min.y = 0）保持不变。
  // 左前 FL 抬起
  P.strut(hide, [ox + 0.062 * s, 0.250 * s + 0.086, oz - 0.116 * s],
          [ox + 0.078 * s, 0.250 * s + 0.086 - 0.080, oz - 0.170 * s], 0.026 * s, 0.022 * s, 8);
  P.strut(hide, [ox + 0.078 * s, 0.250 * s + 0.086 - 0.080, oz - 0.170 * s],
          [ox + 0.088 * s, 0.086 + 0.018 * s, oz - 0.216 * s], 0.020 * s, 0.018 * s, 8);
  P.add(box(0.028 * s, 0.016 * s, 0.034 * s), M.hoofSole,
    { pos: [ox + 0.088 * s, 0.086 + 0.008 * s, oz - 0.216 * s] });
  // 右前 FR 落地
  P.strut(hide, [ox - 0.062 * s, 0.250 * s + 0.086, oz - 0.116 * s],
          [ox - 0.062 * s, 0.250 * s + 0.086 - 0.080, oz - 0.130 * s], 0.026 * s, 0.022 * s, 8);
  P.strut(hide, [ox - 0.062 * s, 0.250 * s + 0.086 - 0.080, oz - 0.130 * s],
          [ox - 0.066 * s, 0.086 + 0.018 * s, oz - 0.140 * s], 0.020 * s, 0.018 * s, 8);
  P.add(box(0.028 * s, 0.016 * s, 0.034 * s), M.hoofSole,
    { pos: [ox - 0.066 * s, 0.086 + 0.008 * s, oz - 0.140 * s] });
  // 左后 BL 落地
  P.strut(hide, [ox + 0.064 * s, 0.250 * s + 0.086, oz + 0.136 * s],
          [ox + 0.066 * s, 0.250 * s + 0.086 - 0.080, oz + 0.156 * s], 0.026 * s, 0.022 * s, 8);
  P.strut(hide, [ox + 0.066 * s, 0.250 * s + 0.086 - 0.080, oz + 0.156 * s],
          [ox + 0.068 * s, 0.086 + 0.018 * s, oz + 0.172 * s], 0.021 * s, 0.018 * s, 8);
  P.add(box(0.028 * s, 0.016 * s, 0.034 * s), M.hoofSole,
    { pos: [ox + 0.068 * s, 0.086 + 0.008 * s, oz + 0.172 * s] });
  // 右后 BR 抬起
  P.strut(hide, [ox - 0.064 * s, 0.250 * s + 0.086, oz + 0.136 * s],
          [ox - 0.078 * s, 0.250 * s + 0.086 - 0.080, oz + 0.156 * s], 0.026 * s, 0.022 * s, 8);
  P.strut(hide, [ox - 0.078 * s, 0.250 * s + 0.086 - 0.080, oz + 0.156 * s],
          [ox - 0.090 * s, 0.086 + 0.018 * s, oz + 0.168 * s], 0.021 * s, 0.018 * s, 8);
  P.add(box(0.028 * s, 0.016 * s, 0.034 * s), M.hoofSole,
    { pos: [ox - 0.090 * s, 0.086 + 0.008 * s, oz + 0.168 * s] });
  // 尾
  P.strut(K.hair, [ox, 0.350 * s + 0.086, oz + 0.196 * s],
          [ox, 0.164 * s + 0.086, oz + 0.272 * s], 0.024 * s, 0.008 * s, 8);
  // 鞍
  P.add(cyl(0.080 * s, 0.088 * s, 0.044 * s, 10), M.cloth,
    { pos: [ox, 0.364 * s + 0.086, oz + 0.016 * s], scale: [1, 1, 1.38*s] });
}

/** 御马兵（站姿，双手握缰绳状）
 *  ★ S2b：签名改为收 `mp`（真 MultiParts）+ `group` 组名 —— spec 的 driverHead 才能拆成
 *    独立子组；旧内联路径经 `P = mp.get(group)` 取同一收集器，逐字不变。 */
function buildDriver(mp: any, M: any, K: any, group: string, ox: number, oz: number, s: number, oy = 0.086): void {
  const P: any = mp.get(group);
  // ★ S2（M-08d）：御手改由 spec 驱动（`driverSpec`，逐点等价；无武器 → 全量 spec）。
  //   （旧「假 MultiParts 单子组注入」已由真 mp + group 取代 —— S2b head 拆分需要真路由。）
  if ((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true) {
    if (HUMAN_FOOT !== FOOT) console.error('[RENDER:pieceFactory] humanoid FOOT 漂移', HUMAN_FOOT, FOOT);
    buildHumanoid(mp, M, K, driverSpec(ox, oz, s, oy), HUMANOID_PRIMS);
    return;
  }
  const sc = s || 1.0;
  // 大腿（anatomy 大腿，hip→knee）
  P.strut(M.clothDeep, [ox, 0.150 * sc + oy, oz], [ox, 0.080 * sc + oy, oz], 0.034, 0.030, 8);
  P.strut(M.clothDeep, [ox + 0.020 * sc, 0.150 * sc + oy, oz], [ox + 0.022 * sc, 0.080 * sc + oy, oz], 0.028, 0.024, 8);
  // 战靴（脚）
  P.add(box(0.052 * sc, 0.024 * sc, 0.084 * sc), M.bootSole,
    { pos: [ox + 0.010 * sc, 0.012 * sc + oy, oz + 0.012 * sc] });
  // 下身裙甲（覆盖大腿上段）
  P.add(cyl(0.058 * sc, 0.080 * sc, 0.160 * sc, 10), M.clothDeep, { pos: [ox, 0.080 * sc + oy, oz] });
  P.add(tor(0.080 * sc, 0.012 * sc, 4, 12), M.leather, { pos: [ox, 0.156 * sc + oy, oz], rot: [Math.PI / 2, 0, 0] });
  // 腹部（anatomy 腹部）
  P.add(cyl(0.066 * sc, 0.072 * sc, 0.060 * sc, 10), M.clothDeep, { pos: [ox, 0.205 * sc + oy, oz] });
  // 胸部 + 鱼鳞甲
  P.add(cyl(0.056 * sc, 0.066 * sc, 0.140 * sc, 10), M.armorDeep, { pos: [ox, 0.256 * sc + oy, oz] });
  P.add(cyl(0.068 * sc, 0.072 * sc, 0.018 * sc, 10), M.armor, { pos: [ox, 0.216 * sc + oy, oz] });
  P.add(cyl(0.066 * sc, 0.070 * sc, 0.018 * sc, 10), M.armor, { pos: [ox, 0.264 * sc + oy, oz] });
  // 肩
  P.add(sph(0.038 * sc, 9, 7), M.armorDeep, { pos: [ox + 0.072 * sc, 0.308 * sc + oy, oz] });
  P.add(sph(0.038 * sc, 9, 7), M.armorDeep, { pos: [ox - 0.072 * sc, 0.308 * sc + oy, oz] });
  // 颈 + 头
  P.add(cyl(0.026 * sc, 0.028 * sc, 0.024 * sc, 8), M.accentDim, { pos: [ox, 0.350 * sc + oy, oz] });
  P.add(cyl(0.024 * sc, 0.026 * sc, 0.028 * sc, 8), M.skin, { pos: [ox, 0.376 * sc + oy, oz] });
  P.add(sph(0.044 * sc, 10, 8), M.skin, { pos: [ox, 0.416 * sc + oy, oz - 0.004 * sc] });
  // 兜鍪
  P.add(dome(0.042 * sc, 10, 6, 0.56), M.armor, { pos: [ox, 0.436 * sc + oy, oz - 0.004 * sc] });
  // 双臂前伸（anatomy 大臂 + 小臂 + 手，握缰）
  P.strut(M.armorDeep, [ox + 0.068 * sc, 0.304 * sc + oy, oz],
          [ox + 0.072 * sc, 0.278 * sc + oy, oz - 0.040 * sc], 0.026 * sc, 0.022 * sc, 8);
  P.add(sph(0.022 * sc, 8, 6), M.armorDeep, { pos: [ox + 0.072 * sc, 0.278 * sc + oy, oz - 0.040 * sc] });
  P.strut(M.armorDeep, [ox + 0.072 * sc, 0.278 * sc + oy, oz - 0.040 * sc],
          [ox + 0.075 * sc, 0.248 * sc + oy, oz - 0.080 * sc], 0.022 * sc, 0.018 * sc, 8);
  P.strut(M.armorDeep, [ox - 0.068 * sc, 0.304 * sc + oy, oz],
          [ox - 0.066 * sc, 0.280 * sc + oy, oz - 0.034 * sc], 0.026 * sc, 0.022 * sc, 8);
  P.add(sph(0.022 * sc, 8, 6), M.armorDeep, { pos: [ox - 0.066 * sc, 0.280 * sc + oy, oz - 0.034 * sc] });
  P.strut(M.armorDeep, [ox - 0.066 * sc, 0.280 * sc + oy, oz - 0.034 * sc],
          [ox - 0.065 * sc, 0.252 * sc + oy, oz - 0.070 * sc], 0.022 * sc, 0.018 * sc, 8);
  // 手
  P.add(sph(0.026 * sc, 9, 7), M.skin, { pos: [ox + 0.077 * sc, 0.244 * sc + oy, oz - 0.082 * sc] });
  P.add(sph(0.026 * sc, 9, 7), M.skin, { pos: [ox - 0.067 * sc, 0.248 * sc + oy, oz - 0.072 * sc] });
}

/** 持戈兵（站姿，双手持长戈）
 *  ★ S2b：签名改为收 `mp` + `group`（同 buildDriver）；
 *    ⚠ 本人形**不拆 head** —— spearman 是 crew 变体槽位，applySlotOverrides 整组重建。 */
function buildSpearman(mp: any, M: any, K: any, group: string, ox: number, oz: number, s: number, oy = 0.086): void {
  const P: any = mp.get(group);
  const sc = s || 1.0;
  // ★ S2（M-08d）：持戈兵人形改由 spec 驱动（`spearmanSpec`，逐点等价；无武器→全量 spec）。
  //   **长戈为武器 → 仍内联**（旧位在两臂之间；spec 发射后长戈落在臂后，零件集合不变）。
  if ((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true) {
    if (HUMAN_FOOT !== FOOT) console.error('[RENDER:pieceFactory] humanoid FOOT 漂移', HUMAN_FOOT, FOOT);
    buildHumanoid(mp, M, K, spearmanSpec(ox, oz, s, oy), HUMANOID_PRIMS);
    // 长戈
    P.add(cyl(0.010 * sc, 0.012 * sc, 0.480 * sc, 8), M.woodDeep,
      { pos: [ox + 0.122 * sc, 0.340 * sc + oy, oz - 0.080 * sc], rot: [-0.55, 0, 0] });
    P.add(box(0.096 * sc, 0.024 * sc, 0.010 * sc), K.bronze,
      { pos: [ox + 0.168 * sc, 0.540 * sc + oy, oz - 0.106 * sc], rot: [0, 0, -0.10] });
    P.add(box(0.044 * sc, 0.018 * sc, 0.010 * sc), K.bronze,
      { pos: [ox + 0.094 * sc, 0.528 * sc + oy, oz - 0.106 * sc] });
    return;
  }
  // 大腿 + 小腿 + 战靴
  P.strut(M.clothDeep, [ox, 0.150 * sc + oy, oz], [ox, 0.080 * sc + oy, oz], 0.034, 0.030, 8);
  P.strut(M.clothDeep, [ox + 0.020 * sc, 0.150 * sc + oy, oz], [ox + 0.022 * sc, 0.080 * sc + oy, oz], 0.028, 0.024, 8);
  P.add(box(0.052 * sc, 0.024 * sc, 0.084 * sc), M.bootSole,
    { pos: [ox + 0.010 * sc, 0.012 * sc + oy, oz + 0.012 * sc] });
  // 下身
  P.add(cyl(0.060 * sc, 0.082 * sc, 0.165 * sc, 10), M.clothDeep, { pos: [ox, 0.082 * sc + oy, oz] });
  P.add(tor(0.082 * sc, 0.012 * sc, 4, 12), M.leather, { pos: [ox, 0.162 * sc + oy, oz], rot: [Math.PI / 2, 0, 0] });
  // 腹部
  P.add(cyl(0.068 * sc, 0.074 * sc, 0.060 * sc, 10), M.clothDeep, { pos: [ox, 0.208 * sc + oy, oz] });
  // 胸部 + 鱼鳞甲
  P.add(cyl(0.058 * sc, 0.068 * sc, 0.145 * sc, 10), M.armorDeep, { pos: [ox, 0.258 * sc + oy, oz] });
  P.add(cyl(0.070 * sc, 0.074 * sc, 0.018 * sc, 10), M.armor, { pos: [ox, 0.218 * sc + oy, oz] });
  P.add(cyl(0.068 * sc, 0.072 * sc, 0.018 * sc, 10), M.armor, { pos: [ox, 0.266 * sc + oy, oz] });
  // 肩
  P.add(sph(0.040 * sc, 9, 7), M.armorDeep, { pos: [ox + 0.074 * sc, 0.310 * sc + oy, oz] });
  P.add(sph(0.040 * sc, 9, 7), M.armorDeep, { pos: [ox - 0.074 * sc, 0.310 * sc + oy, oz] });
  // 颈 + 头
  P.add(cyl(0.026 * sc, 0.028 * sc, 0.024 * sc, 8), M.accentDim, { pos: [ox, 0.352 * sc + oy, oz] });
  P.add(cyl(0.024 * sc, 0.026 * sc, 0.028 * sc, 8), M.skin, { pos: [ox, 0.378 * sc + oy, oz] });
  P.add(sph(0.044 * sc, 10, 8), M.skin, { pos: [ox, 0.418 * sc + oy, oz - 0.004 * sc] });
  // 兜鍪
  P.add(dome(0.042 * sc, 10, 6, 0.56), M.armor, { pos: [ox, 0.438 * sc + oy, oz - 0.004 * sc] });
  // 右臂前伸持戈（anatomy 大臂 + 小臂 + 手）
  P.strut(M.armorDeep, [ox + 0.070 * sc, 0.306 * sc + oy, oz],
          [ox + 0.098 * sc, 0.288 * sc + oy, oz - 0.040 * sc], 0.026 * sc, 0.022 * sc, 8);
  P.add(sph(0.022 * sc, 8, 6), M.armorDeep, { pos: [ox + 0.098 * sc, 0.288 * sc + oy, oz - 0.040 * sc] });
  P.strut(M.armorDeep, [ox + 0.098 * sc, 0.288 * sc + oy, oz - 0.040 * sc],
          [ox + 0.124 * sc, 0.272 * sc + oy, oz - 0.084 * sc], 0.022 * sc, 0.018 * sc, 8);
  // 手
  P.add(sph(0.026 * sc, 9, 7), M.skin, { pos: [ox + 0.126 * sc, 0.268 * sc + oy, oz - 0.086 * sc] });
  // 长戈
  P.add(cyl(0.010 * sc, 0.012 * sc, 0.480 * sc, 8), M.woodDeep,
    { pos: [ox + 0.122 * sc, 0.340 * sc + oy, oz - 0.080 * sc], rot: [-0.55, 0, 0] });
  P.add(box(0.096 * sc, 0.024 * sc, 0.010 * sc), K.bronze,
    { pos: [ox + 0.168 * sc, 0.540 * sc + oy, oz - 0.106 * sc], rot: [0, 0, -0.10] });
  P.add(box(0.044 * sc, 0.018 * sc, 0.010 * sc), K.bronze,
    { pos: [ox + 0.094 * sc, 0.528 * sc + oy, oz - 0.106 * sc] });
  // 左臂垂放（anatomy 大臂 + 小臂 + 手）
  P.strut(M.armorDeep, [ox - 0.070 * sc, 0.306 * sc + oy, oz],
          [ox - 0.088 * sc, 0.260 * sc + oy, oz - 0.022 * sc], 0.026 * sc, 0.022 * sc, 8);
  P.add(sph(0.022 * sc, 8, 6), M.armorDeep, { pos: [ox - 0.088 * sc, 0.260 * sc + oy, oz - 0.022 * sc] });
  P.strut(M.armorDeep, [ox - 0.088 * sc, 0.260 * sc + oy, oz - 0.022 * sc],
          [ox - 0.102 * sc, 0.210 * sc + oy, oz - 0.044 * sc], 0.022 * sc, 0.018 * sc, 8);
  P.add(sph(0.026 * sc, 9, 7), M.skin, { pos: [ox - 0.104 * sc, 0.206 * sc + oy, oz - 0.046 * sc] });
}

/* ============================================================
 * 'C' 炮 —— 抛石车（蓄势态：抛杆后扬，长端在 +Z 后方扬起）
 * 分组：trebuchet | cart(木底座) | soldierL(左兵) | soldierR(右兵)
 * ============================================================ */

function buildCannon(mp: any, M: any, K: any, side: string): void {
  const Pcart = mp.get('cart'); // 木底座（底梁 + 铁角 + 绞盘，DISSOLVE_POSE 散架）
  const Pt = mp.get('trebuchet');// 抛石机本体
  // ★ S2b：soldierL/R 的 Parts 改由 buildCannonSoldier 内部 mp.get(group) 创建
  //   （原此处预创建后传入 —— 签名改造后不再需要；子组创建顺序变化无功能影响）。
  const Pcw = mp.get('counterweight'); // 配重箱（随抛臂反向运动）
  const Pwl = mp.get('wheelL');  // 推行左轮
  const Pwr = mp.get('wheelR');  // 推行右轮

  const PIV = 0.480;            // 横轴（支点）高度
  // 蓄势态：抛杆后扬，长端（投掷端）在 +Z 后方扬起，
  // 短端（配重端）垂向 -Z 前方，呈待发姿态。
  const ANG = Math.PI / 8;
  const dirY = Math.cos(ANG);   //  0.924
  const dirZ = Math.sin(ANG);   //  0.383 （长端/投掷端在 +Z 后方）
  const LONG = 0.540, SHORT = 0.290;

  // 抛杆两端（配重端 / 抛兜端）与配重箱中心的**作者坐标**。
  // ★ 必须在下方 cart / counterweight 段之前就绪：配重箱作者坐标决定其世界高度，
  //   而 R-1（AC-15-7）要求顶面以下不得穿透棋盘 —— 见下面 counterweight 段的说明。
  const btmY = PIV - SHORT * dirY;        // ≈ 0.212
  const btmZ = -SHORT * dirZ;             // ≈ -0.111（配重垂向 -Z 前方）
  const cwY = btmY - 0.030, cwZ = btmZ + 0.006;  // ≈ 0.182 / -0.105

  /* ======== 木底座（cart 组，地面接触层）======== */
  Pcart.add(box(0.042, 0.042, 0.480), M.wood, { pos: [0.145, FOOT + 0.020, 0] });
  Pcart.add(box(0.042, 0.042, 0.480), M.wood, { pos: [-0.145, FOOT + 0.020, 0] });
  Pcart.add(box(0.334, 0.038, 0.042), M.wood, { pos: [0, FOOT + 0.020, 0.185] });
  Pcart.add(box(0.334, 0.038, 0.042), M.wood, { pos: [0, FOOT + 0.020, -0.185] });

  // 铁角
  Pcart.add(box(0.046, 0.028, 0.046), M.accentDim, { pos: [0.145, FOOT + 0.040, 0.185] });
  Pcart.add(box(0.046, 0.028, 0.046), M.accentDim, { pos: [-0.145, FOOT + 0.040, 0.185] });
  Pcart.add(box(0.046, 0.028, 0.046), M.accentDim, { pos: [0.145, FOOT + 0.040, -0.185] });
  Pcart.add(box(0.046, 0.028, 0.046), M.accentDim, { pos: [-0.145, FOOT + 0.040, -0.185] });

  // A 字形支架 —— ★ L4b 关键剪影件「不降段」（lod-spec §3）：A 字三角轮廓是 C 的
  //   独特外轮廓，降段会折角失圆、破坏机械感，任何 LOD 保段。
  Pt.strutKeep(M.wood, [0.145, 0.118, 0.170], [0.145, PIV, 0], 0.022, 0.018, 8);
  Pt.strutKeep(M.wood, [0.145, 0.118, -0.170], [0.145, PIV, 0], 0.022, 0.018, 8);
  Pt.strutKeep(M.wood, [-0.145, 0.118, 0.170], [-0.145, PIV, 0], 0.022, 0.018, 8);
  Pt.strutKeep(M.wood, [-0.145, 0.118, -0.170], [-0.145, PIV, 0], 0.022, 0.018, 8);

  // A 架四脚青铜包铁节点
  for (let sx = -1; sx <= 1; sx += 2) {
    for (let sz = -1; sz <= 1; sz += 2) {
      Pt.add(box(0.038, 0.030, 0.038), K.bronzeDark, { pos: [0.145 * sx, 0.118, 0.170 * sz] });
    }
  }

  // 牵引拉索
  Pt.strut(K.rope, [0.145, PIV - 0.028, 0], [0.058, 0.122, 0.185], 0.007, 0.007, 6);
  Pt.strut(K.rope, [-0.145, PIV - 0.028, 0], [-0.058, 0.122, 0.185], 0.007, 0.007, 6);

  // 横轴 + 轴承
  Pt.add(cyl(0.020, 0.020, 0.380, 10), K.bronzeDark, { pos: [0, PIV, 0], rot: [0, 0, Math.PI / 2] });
  Pt.add(cyl(0.038, 0.038, 0.026, 10), M.accentDim, { pos: [0.145, PIV, 0], rot: [0, 0, Math.PI / 2] });
  Pt.add(cyl(0.038, 0.038, 0.026, 10), M.accentDim, { pos: [-0.145, PIV, 0], rot: [0, 0, Math.PI / 2] });

  // 绞盘（cart 组，基座中央，两纵梁之间，对应小兵转绞盘姿态）
  Pcart.strut(M.woodDeep, [0.080, FOOT + 0.020, 0], [0.080, 0.140, 0], 0.014, 0.012, 6);
  Pcart.strut(M.woodDeep, [-0.080, FOOT + 0.020, 0], [-0.080, 0.140, 0], 0.014, 0.012, 6);
  Pcart.add(cyl(0.026, 0.026, 0.160, 10), M.woodDeep, { pos: [0, 0.140, 0], rot: [0, 0, Math.PI / 2] });
  Pcart.add(cyl(0.014, 0.014, 0.030, 8), K.bronzeDark, { pos: [0.095, 0.140, 0], rot: [0, 0, Math.PI / 2] });
  Pcart.add(cyl(0.014, 0.014, 0.030, 8), K.bronzeDark, { pos: [-0.095, 0.140, 0], rot: [0, 0, Math.PI / 2] });
  // 摇柄（L 形，两侧）
  Pcart.add(box(0.040, 0.010, 0.010), K.bronzeDark, { pos: [0.125, 0.140, 0] });
  Pcart.add(cyl(0.006, 0.006, 0.028, 6), K.bronzeDark, { pos: [0.142, 0.154, 0] });
  Pcart.add(box(0.040, 0.010, 0.010), K.bronzeDark, { pos: [-0.125, 0.140, 0] });
  Pcart.add(cyl(0.006, 0.006, 0.028, 6), K.bronzeDark, { pos: [-0.142, 0.154, 0] });

  // 配重箱（counterweight 子组，挂在 trebuchet 短端 -Z 前方，随抛臂反向运动）
  // ★ R-1（AC-15-7）修复：原先三个箱体作者 y 均为 0，而本文件 PartBuilder.add /
  //   _strutImpl 会把**每个零件**的作者 y 统一减 FOOT(0.086)（"去基座"规约），
  //   于是配重箱落到世界 y∈[-0.176,+0.004] —— 以 8.8× 容差穿透棋盘
  //   （实测 Box3 底面 -0.176，红线容差 0.02）。改按 cwY/cwZ 安放，与上方悬挂索端点一致：
  //   世界 y∈[+0.006,+0.186]（贴地不穿透）、z∈[-0.164,-0.034]（与绞盘 z∈[-0.026,+0.026]
  //   及横梁 z=±0.185 均不相交）。
  if (Pcw) {
    Pcw.add(box(0.150, 0.120, 0.130), M.woodDeep, { pos: [0, cwY, cwZ] });
    Pcw.add(box(0.158, 0.040, 0.138), K.bronzeDark, { pos: [0, cwY + 0.070, cwZ] });
    Pcw.add(box(0.158, 0.040, 0.138), K.bronzeDark, { pos: [0, cwY - 0.070, cwZ] });
  }

  // 炮推行轮（wheelL/wheelR 子组，小木轮绕轴自转）
  // ★ R-1（AC-15-7）修复：改用与 buildWheel（R 车，上方 line 736）**同一规约** ——
  //   轴心作者高度 HUB = FOOT + 外半径，使轮底恰好落在世界 y=0。原先作者 y=0
  //   → 世界 y=-FOOT=-0.086 → 轮底 -0.160，穿透棋盘 8× 容差。
  //   SUBGROUP_JOINTS.C.wheelL/R 的 y 同步改为同一 HUB，使自转绕真正的轮心
  //   （否则轮心与转轴错位 0.014，轮转时可见摆动）。R 车即以 joint.y === HUB 保持一致。
  const CANNON_RING = 0.058, CANNON_TUBE = 0.016;
  const CANNON_HUB = FOOT + CANNON_RING + CANNON_TUBE;   // = 0.160 → 轮底世界 y = 0
  const buildCannonWheel = (Pg: any, x: number): void => {
    if (!Pg) return;
    Pg.add(torKeep(CANNON_RING, CANNON_TUBE, 6, 14), M.wood, { pos: [x, CANNON_HUB, 0], rot: [0, Math.PI / 2, 0] });
    Pg.add(cylKeep(0.030, 0.030, 0.050, 10), M.woodDeep, { pos: [x, CANNON_HUB, 0], rot: [0, 0, Math.PI / 2] });
    Pg.add(sphKeep(0.022, 8, 6), M.accentDim, { pos: [x * 1.12, CANNON_HUB, 0] });
  };
  buildCannonWheel(Pwl, -0.145);
  buildCannonWheel(Pwr, 0.145);

  // 抛杆（蓄势态：长端在 +Z 后方扬起，短端垂向 -Z 前方）
  const off = (LONG - SHORT) / 2;
  Pt.add(cyl(0.016, 0.020, LONG + SHORT, 10), M.wood, {
    pos: [0, PIV + off * dirY, off * dirZ], rot: [ANG, 0, 0]
  });
  Pt.add(cyl(0.024, 0.024, 0.018, 10), M.accentDim, {
    pos: [0, PIV + 0.170 * dirY, 0.170 * dirZ], rot: [ANG, 0, 0]
  });
  Pt.add(cyl(0.024, 0.024, 0.018, 10), M.accentDim, {
    pos: [0, PIV - 0.160 * dirY, -0.160 * dirZ], rot: [ANG, 0, 0]
  });

  // 抛杆中段青铜箍（支点偏长端侧）
  Pt.add(cyl(0.022, 0.022, 0.018, 10), K.bronzeDark, {
    pos: [0, PIV + 0.04 * dirY, 0.04 * dirZ], rot: [ANG, 0, 0]
  });

  // 触发钩（抛杆长端近支点处，暗示扣机待发）
  const hkY = PIV + 0.08 * dirY;
  const hkZ = 0.08 * dirZ;
  Pt.strut(K.bronzeDark, [0, hkY, hkZ], [0, hkY + 0.024, hkZ], 0.008, 0.006, 5);
  Pt.strut(K.bronzeDark, [0, hkY + 0.024, hkZ], [0.014, hkY + 0.024, hkZ], 0.006, 0.006, 5);

  const tipY = PIV + LONG * dirY;         // ≈ 0.979
  const tipZ = LONG * dirZ;               // ≈ +0.207（长端在 +Z 后方扬起）

  // 皮索 + 抛兜 + 石弹（在长端/后方扬起处）
  Pt.strut(K.rope, [0.028, tipY, tipZ], [0.028, tipY - 0.056, tipZ - 0.054], 0.006, 0.006, 6);
  Pt.strut(K.rope, [-0.028, tipY, tipZ], [-0.028, tipY - 0.056, tipZ - 0.054], 0.006, 0.006, 6);
  Pt.add(sph(0.044, 10, 8), K.leather, { pos: [0, tipY - 0.052, tipZ - 0.052], scale: [1, 0.66, 1.08] });
  Pt.add(sph(0.038, 10, 8), K.stone, { pos: [0, tipY - 0.080, tipZ - 0.052] });

  // 配重箱（悬于短端/前方 -Z 侧）已由独立 counterweight 子组（Pcw，见下）承载，
  // 该子组由 CaptureAction 驱动做反向运动；此处仅保留悬挂索，从抛杆短端垂向配重箱方向。
  Pt.strut(K.rope, [0, btmY, btmZ], [0.048, cwY + 0.048, cwZ + 0.012], 0.007, 0.007, 6);
  Pt.strut(K.rope, [0, btmY, btmZ], [-0.048, cwY + 0.048, cwZ + 0.012], 0.007, 0.007, 6);

  // 备用石弹（基座右侧）
  Pt.add(sph(0.038, 10, 8), K.stone, { pos: [0.16, FOOT + 0.044, 0.08] });

  // 侧旗
  Pt.add(cyl(0.008, 0.009, 0.230, 8), M.woodDeep, { pos: [0.174, 0.238, 0.185] });
  Pt.add(
    // D6：炮旗 plane 修正为贴图 0.75 等比（原 0.120×0.096=1.25 非等比→汉字压扁）。
    // 面积保持 0.01153 ≈ 原 0.01152；旗面 z 范围收窄后与旗杆（z≈0.176 表面）
    // 间隙 0.0035，原轻微穿模一并消除。旗面顶 0.374 略高于旗杆尖 0.353（+0.021），
    // 属弯曲飘旗自然形态，可接受。
    curvedBanner(0.093, 0.124, 0.020, 6),
    getBannerMaterial(PIECE_GLYPH[side]!.C ?? '', side),
    { pos: [0.174, 0.312, 0.126], rot: [0, Math.PI / 2, 0] }
  );

  /* ======== 左侧士兵（soldierL 组）========
   * ⚠ S2b：soldierL/R **不拆 head**（crew 变体槽位整组重建会叠加重复头部）。 */
  buildCannonSoldier(mp, M, K, 'soldierL', -0.250, FOOT, 0.95, 1);

  /* ======== 右侧士兵（soldierR 组）======== */
  buildCannonSoldier(mp, M, K, 'soldierR', 0.250, FOOT, 0.95, -1);
}

/** 炮兵（推车/操作绞盘姿态，mirrorX=-1 时镜像翻转）
 *  ★ S2b：签名改为收 `mp` + `group`（同 buildDriver；本型不拆 head）。 */
function buildCannonSoldier(mp: any, M: any, K: any, group: string, ox: number, oy: number, s: number, mirrorX: number): void {
  const P: any = mp.get(group);
  // ★ S2（M-08d）：操作兵改由 spec 驱动（`cannonSoldierSpec`，逐点等价；无武器→全量 spec）。
  //   `group`（soldierL / soldierR）供 grouping 目标与契约 I2 使用。
  if ((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true) {
    if (HUMAN_FOOT !== FOOT) console.error('[RENDER:pieceFactory] humanoid FOOT 漂移', HUMAN_FOOT, FOOT);
    buildHumanoid(mp, M, K, cannonSoldierSpec(group, ox, oy, s, mirrorX), HUMANOID_PRIMS);
    return;
  }
  const sc = s || 0.85;
  const mx = mirrorX || 1;
  const legH = 0.038 * sc;
  // 大腿（anatomy 大腿，hip→knee）
  P.strut(M.clothDeep, [ox - 0.024 * sc * mx, oy + legH + 0.130 * sc, 0],
          [ox - 0.024 * sc * mx, oy + legH + 0.060 * sc, 0], 0.028 * sc, 0.024 * sc, 8);
  P.strut(M.clothDeep, [ox + 0.024 * sc * mx, oy + legH + 0.130 * sc, 0],
          [ox + 0.024 * sc * mx, oy + legH + 0.060 * sc, 0], 0.028 * sc, 0.024 * sc, 8);
  // 膝盖小球
  P.add(sph(0.020 * sc, 8, 6), M.clothDeep, { pos: [ox - 0.024 * sc * mx, oy + legH + 0.060 * sc, 0] });
  P.add(sph(0.020 * sc, 8, 6), M.clothDeep, { pos: [ox + 0.024 * sc * mx, oy + legH + 0.060 * sc, 0] });
  // 小腿（anatomy 小腿，knee→ankle）
  P.strut(M.clothDeep, [ox - 0.024 * sc * mx, oy + legH + 0.060 * sc, 0],
          [ox - 0.024 * sc * mx, oy + legH + 0.020 * sc, 0], 0.024 * sc, 0.020 * sc, 8);
  P.strut(M.clothDeep, [ox + 0.024 * sc * mx, oy + legH + 0.060 * sc, 0],
          [ox + 0.024 * sc * mx, oy + legH + 0.020 * sc, 0], 0.024 * sc, 0.020 * sc, 8);
  // 战靴（anatomy 脚）
  P.add(box(0.034 * sc, 0.022 * sc, 0.058 * sc), M.bootSole, { pos: [ox - 0.024 * sc * mx, oy + 0.011 * sc, -0.016 * sc] });
  P.add(box(0.034 * sc, 0.022 * sc, 0.058 * sc), M.bootSole, { pos: [ox + 0.024 * sc * mx, oy + 0.011 * sc, -0.016 * sc] });
  // 身体微微前倾，面向绞盘方向（身体抬高 legH 给腿留可见空间）
  // 下身（简化裙甲）
  P.add(cyl(0.052 * sc, 0.072 * sc, 0.140 * sc, 10), M.clothDeep, { pos: [ox, oy + legH + 0.070 * sc, 0] });
  P.add(tor(0.072 * sc, 0.010 * sc, 4, 10), M.leather, { pos: [ox, oy + legH + 0.138 * sc, 0], rot: [Math.PI / 2, 0, 0] });
  // 腹部（anatomy 腹部）
  P.add(cyl(0.058 * sc, 0.064 * sc, 0.050 * sc, 10), M.clothDeep, { pos: [ox, oy + legH + 0.170 * sc, 0.016 * mx] });
  // 躯干（前倾）+ 胸部（anatomy 胸部，2 层甲片）
  P.add(cyl(0.050 * sc, 0.060 * sc, 0.130 * sc, 10), M.armorDeep, { pos: [ox, oy + legH + 0.222 * sc, 0.016 * mx] });
  P.add(cyl(0.062 * sc, 0.066 * sc, 0.016 * sc, 10), M.armor, { pos: [ox, oy + legH + 0.186 * sc, 0.016 * mx] });
  P.add(cyl(0.060 * sc, 0.064 * sc, 0.016 * sc, 10), M.armor, { pos: [ox, oy + legH + 0.228 * sc, 0.016 * mx] });
  // 肩
  P.add(sph(0.034 * sc, 9, 7), M.armorDeep, { pos: [ox + 0.062 * sc * mx, oy + legH + 0.268 * sc, 0.016 * mx] });
  P.add(sph(0.034 * sc, 9, 7), M.armorDeep, { pos: [ox - 0.062 * sc * mx, oy + legH + 0.268 * sc, 0.016 * mx] });
  // 颈 + 头（略微低头看绞盘）
  P.add(cyl(0.024 * sc, 0.026 * sc, 0.022 * sc, 8), M.accentDim, { pos: [ox, oy + legH + 0.304 * sc, 0.018 * mx] });
  P.add(cyl(0.022 * sc, 0.024 * sc, 0.026 * sc, 8), M.skin, { pos: [ox, oy + legH + 0.326 * sc, 0.018 * mx] });
  P.add(sph(0.040 * sc, 10, 8), M.skin, { pos: [ox, oy + legH + 0.362 * sc, 0.014 * mx] });
  // 介帻帽
  P.add(cyl(0.056 * sc, 0.060 * sc, 0.010 * sc, 12), M.clothDeep, { pos: [ox, oy + legH + 0.392 * sc, 0.014 * mx] });
  P.add(tor(0.048 * sc, 0.007 * sc, 4, 12), M.leather, { pos: [ox, oy + legH + 0.398 * sc, 0.014 * mx], rot: [Math.PI / 2, 0, 0] });
  // 双臂前伸（anatomy 大臂 + 小臂 + 手，推车/转绞盘姿态）
  P.strut(M.armorDeep, [ox + 0.058 * sc * mx, oy + legH + 0.264 * sc, 0.016 * mx],
          [ox + 0.084 * sc * mx, oy + legH + 0.244 * sc, -0.020 * sc], 0.024 * sc, 0.020 * sc, 8);
  P.add(sph(0.020 * sc, 8, 6), M.armorDeep, { pos: [ox + 0.084 * sc * mx, oy + legH + 0.244 * sc, -0.020 * sc] });
  P.strut(M.armorDeep, [ox + 0.084 * sc * mx, oy + legH + 0.244 * sc, -0.020 * sc],
          [ox + 0.110 * sc * mx, oy + legH + 0.218 * sc, -0.048 * sc], 0.020 * sc, 0.016 * sc, 8);
  P.strut(M.armorDeep, [ox - 0.058 * sc * mx, oy + legH + 0.264 * sc, 0.016 * mx],
          [ox - 0.078 * sc * mx, oy + legH + 0.246 * sc, -0.020 * sc], 0.024 * sc, 0.020 * sc, 8);
  P.add(sph(0.020 * sc, 8, 6), M.armorDeep, { pos: [ox - 0.078 * sc * mx, oy + legH + 0.246 * sc, -0.020 * sc] });
  P.strut(M.armorDeep, [ox - 0.078 * sc * mx, oy + legH + 0.246 * sc, -0.020 * sc],
          [ox - 0.096 * sc * mx, oy + legH + 0.222 * sc, -0.038 * sc], 0.020 * sc, 0.016 * sc, 8);
  // 手
  P.add(sph(0.024 * sc, 9, 7), M.skin, { pos: [ox + 0.112 * sc * mx, oy + legH + 0.214 * sc, -0.050 * sc] });
  P.add(sph(0.024 * sc, 9, 7), M.skin, { pos: [ox - 0.098 * sc * mx, oy + legH + 0.218 * sc, -0.040 * sc] });
}

/* ============================================================
 * 'K' 将/帅 —— 主帅端坐龙椅
 * 分组：body(坐姿人物) | throne(龙椅) | crown(鹖冠) | sword(佩剑) | banner(帅旗)
 * ============================================================ */

function buildKing(mp: any, M: any, K: any, side: string): void {
  const Pb = mp.get('body');      // 坐姿人物（dissolvePose 整体；右臂已拆给 rArm）
  const Pt = mp.get('throne');    // 秦式王座（windUp/strike/settle）t01~t07
  const Pcrown = mp.get('crown'); // 鹖冠 + 立缨（DISSOLVE_POSE 冕落）
  const Psword = mp.get('sword'); // 佩剑（windUp/strike/settle）
  const Pbanner = mp.get('banner'); // 帅旗（待机旌旗微动）
  const Pr = mp.get('rArm');      // 右臂+右手（契约 2.1 新增：待机抚扶手）
  const Pcape = mp.get('capeHem'); // 披风下摆（Sprint5 写实：绕肩后关节独立飘动）

  const SEAT_Y = FOOT + 0.065; // 龙椅座位高度（路径 B：人物几何零改动，锚点不变）
  const BODY_BOT = SEAT_Y + 0.020; // 人物臀部坐在椅面上

  /* ============================================================
   * 秦式王座（throne 组）t01~t07 —— 造型以 art-royal-throne.md 为准
   * 纹样全部「几何分层表达」，不新增贴图；材质族全复用。
   * 以下坐标为 idleGroup 局部（×1.25 后为世界尺寸；顶高 ~1.14 < crown 1.29）。
   * ============================================================ */
  // —— t01 重台基座（4 层，最宽 0.52 < 格距 1.0；底面贴 y=0）——
  Pt.add(box(0.520, 0.040, 0.440), M.woodDeep, { pos: [0, FOOT + 0.020, 0] });        // L1 最宽接地
  Pt.add(box(0.520, 0.010, 0.440), M.accent,    { pos: [0, FOOT + 0.041, 0] });      // L1 顶沿鎏金包边
  Pt.add(box(0.440, 0.034, 0.380), M.wood,      { pos: [0, FOOT + 0.056, 0] });      // L2 内收
  Pt.add(box(0.360, 0.028, 0.320), M.wood,      { pos: [0, FOOT + 0.086, 0] });      // L3 内收
  Pt.add(box(0.360, 0.009, 0.320), M.accentDim, { pos: [0, FOOT + 0.097, 0] });      // L3 顶沿
  Pt.add(box(0.300, 0.024, 0.270), M.woodDeep,  { pos: [0, FOOT + 0.112, 0] });      // L4 台面（座身底部）

  // —— t02 椅座（座身 + 座垫 + 座垫沿）——
  Pt.add(box(0.300, 0.060, 0.260), M.woodDeep,  { pos: [0, FOOT + 0.152, 0] });      // 座身 0.124→0.184
  Pt.add(box(0.320, 0.035, 0.280), M.clothDeep, { pos: [0, FOOT + 0.198, 0] });      // 座垫 0.1805→0.2155
  Pt.add(box(0.320, 0.009, 0.280), M.accentDim, { pos: [0, FOOT + 0.2155, 0] });     // 座垫沿

  // —— t03 高背主体（QIN-P15-FIX3 反馈 #2 根因修复：
  //   棋子"前方"= 面向对手方向（红方 -Z / 黑方 +Z）。
  //   FIX2 错误地认为 body "后表面" 在 -Z，把背板 z 移到 -0.22 → 实际是把椅背
  //   推到了将/帅正前方（-Z），从玩家视角看椅背挡在脸前。
  //   本次按棋子 orient 约定把整组 z 取反：背板在 +Z = body 身后（己方一侧）——
  //   从玩家视角（红方 -Z 看 +Z）看，椅背从将/帅身后露出，body 完整坐姿可见。
  //   尺寸与高度不变，仅 z 符号翻转，保持 piece-check maxY≈1.15 / throne 顶≥0.95 ——）
  // ★★ M-03 #5+#6（R-3 红线 · 用户拍板「座屏路线」）—— t03 由「通高背板」重建为
  //   「座后屏风（座屏）」：
  //   ① 屏顶由 piece-local 0.915（世界 1.14，比头顶 0.80 还高 0.36，读成「高背椅」）
  //      降到 piece-local 0.680（世界 0.85，约与头顶齐平）→ 最高点改由鹖冠立缨承担，
  //      视觉主体回归「坐着的统帅」（02 §1.1「让冠成为整枚最高点」）；
  //   ② 顶部「金属圆梁 + 两端球帽」改为屏风**横枨**（上/中两道扁枨），去掉椅背语汇；
  //   ③ 新增**屏座**（压在座垫上）与**侧翼板**（自座身/座垫一路连到屏心主板），
  //      消除侧视「背板柱底悬空、像插在空中的旗杆」的断口（02 §1.2）。
  //   材质全部复用既有族（woodDeep/wood/accent/accentDim）——屏心改用 faction
  //   accent（红金/黑银），使将帅一眼可分；共用中性 panChi 不再上屏心。
  //   03 §5.2 DC-1 禁新材质族、DC-2 禁新贴图，本次零新增。
  //   座屏顶 piece-local 0.680 × K_IDLE_SCALE 1.25 = 世界 0.85，落在用户拍板的
  //   「世界 0.75–0.85」区间（02 §1.5 同口径「背板顶由约 1.14 降到约 0.92 量级」）。
  //   ★ L4b 关键剪影件「不降段」纪律不变：王座整组（t01~t07）任何 LOD 保段。
  Pt.add(box(0.300, 0.070, 0.180), M.woodDeep,  { pos: [0, FOOT + 0.250, +0.130] }); // 屏座（压座垫，落地）
  Pt.add(box(0.040, 0.400, 0.180), M.woodDeep,  { pos: [+0.148, FOOT + 0.350, +0.130] }); // 右侧翼板（座身→屏心）
  Pt.add(box(0.040, 0.400, 0.180), M.woodDeep,  { pos: [-0.148, FOOT + 0.350, +0.130] }); // 左侧翼板
  Pt.add(box(0.280, 0.370, 0.044), M.woodDeep,  { pos: [0, FOOT + 0.470, +0.216] }); // 屏心主板 0.285→0.655
  //  ★ M-06 ②（07 裁定 §3）：主板顶由 piece-local 0.615 上延到 0.655（世界 0.819），与
  //    上横枨下沿（世界 0.7975）重叠 ≈0.021 焊接 → 消除原 0.0288 的「金枨浮在屏上」小缝
  //    （orphan gapToMain 0.0288 → 0）。屏顶（上横枨顶 = 世界 0.85）保持不变。
  Pt.add(box(0.250, 0.300, 0.030), M.wood,      { pos: [0, FOOT + 0.450, +0.211] }); // 内衬分层
  Pt.add(box(0.320, 0.042, 0.070), M.accent,    { pos: [0, FOOT + 0.659, +0.210] }); // 上横枨（原夔龙纹金属圆梁）
  Pt.add(box(0.290, 0.026, 0.056), M.accentDim, { pos: [0, FOOT + 0.450, +0.212] }); // 中横枨
  Pt.add(box(0.030, 0.290, 0.030), M.accentDim, { pos: [0, FOOT + 0.450, +0.230] }); // 中央竖棂
  Pt.add(box(0.050, 0.210, 0.018), M.accent,    { pos: [+0.090, FOOT + 0.450, +0.228] }); // 侧纹
  Pt.add(box(0.050, 0.210, 0.018), M.accent,    { pos: [-0.090, FOOT + 0.450, +0.228] });
  Pt.add(box(0.100, 0.300, 0.012), M.accent,    { pos: [0, FOOT + 0.450, +0.204] }); // 蟠螭纹屏心

  // —— t04 扶手 + 龙首（fx=±0.16，与人物手臂对位；端头鎏金兽首）——
  for (let s = -1; s <= 1; s += 2) {
    const fx = 0.160 * s;
    // 前支柱（座身前角升起）—— throne 整组不降段（见 t03 注释）
    Pt.strutKeep(M.woodDeep, [fx, FOOT + 0.140, -0.050], [fx, FOOT + 0.200, -0.050], 0.018, 0.014, 8);
    // 后支柱
    Pt.strutKeep(M.woodDeep, [fx, FOOT + 0.140, 0.090], [fx, FOOT + 0.200, 0.090], 0.018, 0.014, 8);
    // 扶手横杆（圆棍，前龙首 → 后座）
    Pt.add(cylKeep(0.014, 0.014, 0.160, 10), M.wood, {
      pos: [fx, FOOT + 0.200, 0.020], rot: [0, 0, s > 0 ? Math.PI / 2 : -Math.PI / 2]
    });
    // 端头龙首（简化兽首衔环，鎏金高光）
    Pt.add(sphKeep(0.028, 10, 8), M.accent, { pos: [fx, FOOT + 0.206, -0.070] });
    // 兽爪足（接地）
    Pt.add(box(0.030, 0.026, 0.040), M.accentDim, { pos: [fx, FOOT + 0.013, -0.050] });
  }

  // —— t05 踏脚（QIN-P15-FIX3 反馈 #2+#4：原 pos z=+0.110 在 king 身后（屁股后），
  //   腿反而伸向 +Z（背后）。本次 z 取反到 -0.110（king 身前），配合 body 双腿/靴
  //   z 也取反到 -Z：双腿 → 膝盖 → 小腿 → 战靴踩在 -Z 踏脚顶，坐姿成立。
  //   y/高度不变，靴底仍贴棋盘面 y=0（FOOT 减法保证）。——
  Pt.add(box(0.260, 0.020, 0.140), M.woodDeep, { pos: [0, FOOT, -0.110] });

  // —— t06 双层垂帘（QIN-P15-FIX3 反馈 #2：前垂帘应在 king 身前（-Z）遮挡座前；
  //   原 pos z=+0.100/+0.088 在 king 屁股后。z 取反到 -Z，与椅背 z 镜像对称。）——
  Pt.add(box(0.240, 0.070, 0.014), M.capeCloth, { pos: [0, FOOT + 0.120, -0.100] });   // 外层
  Pt.add(box(0.210, 0.052, 0.010), M.capeCloth, { pos: [0, FOOT + 0.108, -0.088] });   // 内层分层

  /* ======== 坐姿人物（body 组，QIN-P15-FIX3 反馈 #2+#4+#3+#B5 完整重建）========
   *
   * 坐标公式（QIN-P15-FIX3 勘误，FIX2/FIX3 初版误把 joint.y 加到 pos_y）：
   *   vertex 终位置（idleGroup-local / piece-local）= (px, py - FOOT, pz)。
   *   JOINT 不参与位置换算，只决定**旋转枢轴**（Group origin = joint idleGroup-local）。
   *   故 pos_y = piece_local_y + FOOT。PY(yPiece) = yPiece + FOOT。
   *   例：旧 FIX2 头 pos y = BODY_BOT+0.268 = 0.439 → 实际 piece y = 0.353 (差 FOOT)；
   *   本次按正确公式重写，piece y 直接 = 设计值。
   *
   * 坐姿坐标（piece-local，红方面前 = -Z）：
   *   SEAT_Y=0.151  座面上沿
   *   BODY_BOT=0.171 臀部坐在椅面上
   *   大腿（水平，向前 -Z）：hip(±0.045, 0.180, 0) → knee(±0.050, 0.180, -0.115)
   *   小腿（垂直向下）：knee(±0.050, 0.180, -0.115) → ankle(±0.050, 0.098, -0.115)
   *   脚（战靴踩在踏脚顶 piece-y=0.038）：center(±0.050, 0.054, -0.120)
   *   腹部：piece y 0.22→0.33（r≈0.11）
   *   胸部：piece y 0.34→0.48（r≈0.13，四层鱼鳞甲）
   *   肩部（披膊）：piece(±0.142, 0.48, 0)
   *   颈：piece y 0.50→0.54
   *   头：center(0, 0.58, -0.01) r=0.06 → 顶 0.64
   *   左手搭左扶手：shoulder(-0.14,0.48,0) → elbow(-0.16,0.36,0.04) → hand(-0.16,0.275,0.02)
   *
   * 解剖覆盖：手/小臂/大臂/脚/小腿/大腿/腹部/胸部/头部（含颈），全部加入 body 子组，
   *   由 Parts.build() 的主导材质族合并入 body family mesh，dc 不增。
   */
  const PY = (yPiece: number): number => yPiece + FOOT;  // body pos_y = piece_y + FOOT（piece = pos - FOOT）

  // ★ S2（M-08d）：坐姿人物（body）+ 右臂（rArm）改由 spec 驱动（`kingSpec`，逐点等价）。
  //   甲裙/鹖冠/佩剑/帅旗/披风/王座**继续内联**（见下方共享段）。
  //   define=false 时保留下方旧内联路径（逐点等值由 compare-humanoid-rig.mjs 守护）。
  if ((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true) {
    if (HUMAN_FOOT !== FOOT) console.error('[RENDER:pieceFactory] humanoid FOOT 漂移', HUMAN_FOOT, FOOT);
    buildHumanoid(mp, M, K, kingSpec(), HUMANOID_PRIMS);
  } else {
    // 臀部（坐姿扁球，落在座面 piece-y=0.171）
    Pb.add(sph(0.088, 10, 8), M.clothDeep, { pos: [0, PY(0.171), 0.010], scale: [1.10, 0.55, 0.85] });

    // —— 大腿（horizontal，水平前伸）——
    Pb.strut(M.clothDeep, [+0.045, PY(0.180),  0.000], [+0.050, PY(0.180), -0.115], 0.052, 0.048, 10);
    Pb.strut(M.clothDeep, [-0.045, PY(0.180),  0.000], [-0.050, PY(0.180), -0.115], 0.052, 0.048, 10);
    Pb.add(sph(0.038, 10, 8), M.clothDeep, { pos: [+0.050, PY(0.180), -0.115] }); // 膝盖
    Pb.add(sph(0.038, 10, 8), M.clothDeep, { pos: [-0.050, PY(0.180), -0.115] });

    // —— 小腿（vertical，垂直向下）——
    Pb.strut(M.clothDeep, [+0.050, PY(0.180), -0.115], [+0.050, PY(0.098), -0.115], 0.034, 0.030, 8);
    Pb.strut(M.clothDeep, [-0.050, PY(0.180), -0.115], [-0.050, PY(0.098), -0.115], 0.034, 0.030, 8);

    // —— 脚（战靴踩在踏脚顶 piece-y≈0.038，center y=0.054）——
    Pb.add(box(0.060, 0.032, 0.095), M.bootSole, { pos: [+0.050, PY(0.054), -0.120] });
    Pb.add(box(0.060, 0.032, 0.095), M.bootSole, { pos: [-0.050, PY(0.054), -0.120] });

    // —— 腹部（anatomy 腹部，waist→midriff）——
    Pb.add(cyl(0.110, 0.118, 0.120, 14), M.clothDeep, { pos: [0, PY(0.280), -0.005] });
    // 腰带
    Pb.add(tor(0.108, 0.014, 5, 16), M.accent, { pos: [0, PY(0.310), 0], rot: [Math.PI / 2, 0, 0] });

    // —— 胸部（anatomy 胸部，躯干主体，四层鱼鳞甲微微后仰靠椅背）——
    Pb.add(cyl(0.122, 0.132, 0.150, 14), M.armorDeep, { pos: [0, PY(0.415), +0.010] });
    Pb.add(cyl(0.138, 0.146, 0.022, 14), M.armor,     { pos: [0, PY(0.348), +0.010] });
    Pb.add(cyl(0.136, 0.144, 0.022, 14), M.armor,     { pos: [0, PY(0.392), +0.010] });
    Pb.add(cyl(0.134, 0.142, 0.022, 14), M.armor,     { pos: [0, PY(0.436), +0.010] });
    Pb.add(cyl(0.132, 0.140, 0.022, 14), M.armor,     { pos: [0, PY(0.480), +0.010] });

    // 兽面披膊（shoulder 护肩）
    // ★ M-03 #18（肩甲体量）：兽面披膊半球半径 0.078 → 0.063（−0.015），缓解
    //   02 §1.1 指出的「肩甲与头部接近 1:1、头大身小」，并让俯视人物占比提升。
    Pb.add(dome(0.063, 12, 7, 0.62), M.armor, { pos: [+0.142, PY(0.480), 0] });
    Pb.add(dome(0.063, 12, 7, 0.62), M.armor, { pos: [-0.142, PY(0.480), 0] });
    Pb.add(box(0.052, 0.040, 0.038), M.accent, { pos: [+0.168, PY(0.480), -0.020] });
    Pb.add(box(0.052, 0.040, 0.038), M.accent, { pos: [-0.168, PY(0.480), -0.020] });
    // （披风已移出本分支 → 见下方共享段；披风归属独立 capeHem 子组，移动不影响 body 子组几何）

    // —— 左手（anatomy 大臂 + 小臂 + 手，搭左扶手）——
    // 大臂：肩 → 肘（肩源 piece(-0.14, 0.48, 0) → 肘 piece(-0.16, 0.36, 0.04)）
    Pb.strut(M.armorDeep, [-0.140, PY(0.480), 0.000], [-0.160, PY(0.360), +0.040], 0.034, 0.030, 8);
    // 肘关节小球
    Pb.add(sph(0.030, 10, 8), M.armorDeep, { pos: [-0.160, PY(0.360), +0.040] });
    // 小臂：肘 → 手腕 piece(-0.16, 0.275, 0.02) on 左扶手横杆顶
    Pb.strut(M.armorDeep, [-0.160, PY(0.360), +0.040], [-0.160, PY(0.275), +0.020], 0.030, 0.026, 8);
    // 手（抚扶手，球径贴合扶手横杆顶）
    Pb.add(sph(0.030, 10, 8), M.skin, { pos: [-0.160, PY(0.275), +0.020] });

    // —— 颈 + 头 + 髯（face 朝 -Z）——
    Pb.add(cyl(0.030, 0.032, 0.040, 8), M.skin,     { pos: [0, PY(0.520), -0.005] });
    Pb.add(sph(0.060, 12, 10), M.skin,                { pos: [0, PY(0.580), -0.010] });
    // 髯（自颌下向前 -Z 垂）
    Pb.strut(K.hair, [0, PY(0.560), -0.040], [0, PY(0.498), -0.020], 0.026, 0.008, 6);
  }

  // 披风（自肩后垂落到椅背外；下摆收在 piece-y≈0.05 之上，避免插穿棋盘面/踏脚）
  // Sprint5 写实：几何整体移入独立 capeHem 子组，绕肩后关节 [0,0.420,-0.010] 旋转。
  // 做法：Pcape 组先 position 到关节点，几何顶点整体平移 -关节点，使旋转枢轴正确。
  // LatheGeometry profile y → piece-local y = profile_y - FOOT。设计 piece-y 直接给，
  // 故 profile y = piece_y + FOOT。
  // ★ S2：本段移出 body 分支（两路径共享）。对 define=false 旧路径**零几何影响** ——
  //   披风归属独立 capeHem 子组（组内仅 1 件），body 子组几何顺序亦不受影响。
  const capeJx = 0, capeJy = FOOT + 0.420, capeJz = -0.010; // 关节绝对坐标
  const capePts = [
    new THREE.Vector2(0.130, PY(0.500)),   // piece y 0.500 肩部
    new THREE.Vector2(0.168, PY(0.380)),   // piece y 0.380 背中部
    new THREE.Vector2(0.198, PY(0.240)),   // piece y 0.240 腰下
    new THREE.Vector2(0.222, PY(0.110)),   // piece y 0.110 膝部
    new THREE.Vector2(0.232, PY(0.050))    // piece y 0.050 下摆
  ];
  const capeGeo = new THREE.LatheGeometry(capePts, 18, -Math.PI * 0.52, Math.PI * 1.04);
  capeGeo.translate(-capeJx, -capeJy, -capeJz); // 顶点平移到关节局部空间
  Pcape.add(capeGeo, M.capeCloth, { pos: [capeJx, capeJy, capeJz] }); // 组定位回关节点

  // 鹖冠（crown 组）+ 佩剑（sword 组）+ 帅旗（banner 组）+ 右臂（rArm 组）
  buildKingCrown(Pcrown, M, K, BODY_BOT);
  buildKingSword(Psword, M, K, BODY_BOT);
  buildKingBanner(Pbanner, M, K, side);
  // ★ S2：右臂（rArm）在 define=true 时已由 `kingSpec` 的 armR 关节发射；仅旧路径内联。
  if (!((typeof __HUMANOID_RIG__ === 'boolean') ? __HUMANOID_RIG__ : true)) {
    buildKingArm(Pr, M, K);
  }
}

/** 右臂 + 右手（rArm 组，契约 2.1）—— 待机「抚扶手摩挲」；战斗 windUp/strike/settle 不引用。
 *  绕右肩关节（SUBGROUP_JOINTS.K.rArm = [0.14, 0.46, 0] = 肩 piece-local）自转，
 *  解剖：大臂（肩→肘）+ 小臂（肘→手腕）+ 手（抚扶手）。右手落在 t04 右扶手横杆顶。
 *  坐标公式（FIX3 勘误）：vertex 终位置 = (px, py - FOOT, pz)。JOINT 仅决定旋转枢轴。
 *  故 pos = (piece_x, piece_y + FOOT, piece_z)。 */
function buildKingArm(P: any, M: any, K: any): void {
  // 大臂：肩 piece(0.14, 0.48, 0) → 肘 piece(0.16, 0.36, 0.04)
  P.strut(M.armorDeep, [+0.140, FOOT + 0.480, 0.000], [+0.160, FOOT + 0.360, +0.040], 0.034, 0.030, 8);
  // 肘关节小球
  P.add(sph(0.030, 10, 8), M.armorDeep, { pos: [+0.160, FOOT + 0.360, +0.040] });
  // 小臂：肘 → 手腕 piece(0.16, 0.275, 0.02) on 右扶手横杆顶
  P.strut(M.armorDeep, [+0.160, FOOT + 0.360, +0.040], [+0.160, FOOT + 0.275, +0.020], 0.030, 0.026, 8);
  // 手（抚扶手 — 皮肤球，r=0.030 贴合扶手横杆顶 world y≈0.34）
  P.add(sph(0.030, 10, 8), M.skin, { pos: [+0.160, FOOT + 0.275, +0.020] });
}

/**
 * 鹖冠（高冠 + 立缨双羽）—— 归入 crown 子组，DISSOLVE_POSE 冕落用。
 * QIN-P15-FIX3（用户反馈 #3 比例协调 + crown/body ≥0.9 探头）：
 *   crown plume 顶端 piece-y 0.565（world 0.718）反而低于 head top piece-y 0.64
 *   （world 0.80），crown/body=0.90 卡下限且帽子埋在头里看不见。本次微调：
 *   冠箍/冠身/冠顶珠整体上移到头顶 piece-y≈0.60~0.66，plume 末端到 piece-y 0.70
 *   （world 0.875），略高于 head top 0.80，crown/body≈1.23——装饰性顶饰，
 *   仍远低于 throne 背板顶 0.946 本地 / 1.18 世界（背板为剪影主体）。
 */
function buildKingCrown(P: any, M: any, K: any, BODY_BOT: number): void {
  // ★ L4b 关键剪影件「不降段」（lod-spec §3）：鹖冠 + 立缨双羽是 K 的「唯一双羽」
  //   辨识线索（俯视/远视第一线索），整组任何 LOD 保段。
  // 冠箍（鎏金窄环，坐于头顶 piece-y≈0.60）
  P.add(cylKeep(0.066, 0.070, 0.024, 14), M.accent, { pos: [0, BODY_BOT + 0.514, -0.002] });
  // 冠身（h=0.060，piece-y 0.60→0.66）
  P.add(cylKeep(0.060, 0.064, 0.060, 14), M.clothDeep, { pos: [0, BODY_BOT + 0.544, -0.002] });
  // 冠顶圆珠（鎏金小珠封顶，piece-y≈0.66）
  P.add(sphKeep(0.018, 10, 8), M.accent, { pos: [0, BODY_BOT + 0.574, -0.002] });
  // 立缨双羽（plume 顶端 piece-y≈0.70 / world 0.875，略高于 head top 0.80）
  P.strutKeep(M.plume, [0.026, BODY_BOT + 0.600, +0.012], [0.066, BODY_BOT + 0.700, +0.056], 0.005, 0.014, 6);
  P.strutKeep(M.plume, [-0.026, BODY_BOT + 0.600, +0.012], [-0.066, BODY_BOT + 0.700, +0.056], 0.005, 0.014, 6);
}

/** 佩剑（右侧按剑）—— 归入 sword 子组，windUp/strike/settle 挥斩用。
 *  剑身下摆缩短至剑尖贴地（world y=0），避免去基座后插穿棋盘面。 */
function buildKingSword(P: any, M: any, K: any, BODY_BOT: number): void {
  P.add(box(0.046, 0.088, 0.022), M.woodDeep, { pos: [0.162, BODY_BOT + 0.089, -0.018] });
  P.add(box(0.052, 0.022, 0.028), M.accent, { pos: [0.162, BODY_BOT + 0.144, -0.018] });
  P.add(box(0.084, 0.018, 0.028), K.bronze, { pos: [0.162, BODY_BOT + 0.162, -0.018] });
  P.add(cyl(0.016, 0.018, 0.068, 10), M.leather, { pos: [0.162, BODY_BOT + 0.204, -0.018] });
  P.add(sph(0.024, 10, 8), K.bronze, { pos: [0.162, BODY_BOT + 0.244, -0.018] });
}

/** 帅旗（旗杆 + 旗面 + 顶饰）—— 归入 banner 子组，待机旌旗微动用 */
function buildKingBanner(P: any, M: any, K: any, side: string): void {
  P.add(cyl(0.046, 0.056, 0.036, 10), M.accentDim, { pos: [0.228, FOOT + 0.018, 0.126] });
  P.add(cyl(0.012, 0.014, 0.600, 8), M.woodDeep, { pos: [0.228, 0.400, 0.126] });
  P.strut(M.accent, [0.228, 0.756, 0.126], [0.228, 0.694, 0.126], 0.000, 0.020, 8);
  P.add(sph(0.024, 8, 6), M.plume, { pos: [0.228, 0.688, 0.126] });
  // ★ M-03 #7（旗帜压人）：旗面宽×高 0.195×0.260 → 0.166×0.221（各 −15%），
  //   与 02 §1.2「旗帜体量接近甚至超过人物躯干可视宽度、旗压过人」对应；
  //   杆位/杆高不动（旗杆仍是 K 的纵向身份件，俯视可见）。
  P.add(
    curvedBanner(0.166, 0.221, 0.034, 8),
    getBannerMaterial(PIECE_GLYPH[side]!.K ?? '', side),
    { pos: [0.228, 0.560, 0.028], rot: [0, Math.PI / 2, 0] }
  );
}

/* ============================================================
 * 模板构建 + 实例化
 * ============================================================ */

const BUILDERS: Record<string, any> = {
  P: buildPawn,
  N: buildHorse,
  B: buildElephant,
  A: buildAdvisor,
  R: buildChariot,
  C: buildCannon,
  K: buildKing
};

/** 需要多分组的棋子类型（阶段三动画：P/A 拆出 pivot 正确的子组） */
const MULTI_GROUP_TYPES = new Set(['K', 'C', 'R', 'P', 'A', 'N', 'B']);

/*
 * ★ S0 护栏（M-08a）：`SUBGROUP_JOINTS` / `SUBGROUP_PARENTS` 的**本地定义已删除**，
 *   改为从零依赖 SSOT `./pieceJoints.ts` import（文件顶部）。历史坐标系统混用的校准注
 *   （M-03 / M-06，含 D2 证伪结论）已**原样带走**至 `pieceJoints.ts` 的文件头与该表上方。
 *
 *   ⚠ 历史债（S0 只搬移不修正）：本表历来的写法混用了「作者坐标（含 FOOT）」与
 *     「去基座坐标（不含 FOOT）」两套坐标系 —— 坐标系统一属 S1/S2 工作，任何坐标修正
 *     都会破坏 S0「零几何改动」验收。S0 逐个数值未改（黄金值断言见
 *     `scripts/check-piece-contract.mjs`）。完整历史注见 `pieceJoints.ts` 文件头。
 *
 *   ⚠ 嵌套父链（P.spear→armR）的锚定由下方 buildTemplate 的 `ancestorSum()` 扣减父链 ΣJ（红线 ANC）。
 */

const _templates = new Map();

function buildTemplate(type: string, side: string, lodLevel: number, variantSet?: Record<string, string> | undefined): any {
 try {
  // L4b：LOD 段数开关。降段仅作用于 R/C/K 三型（lod-spec §2.2）；
  // P/N/B/A 本期不降段（体量小、辨识风险高），_lodLevel 恒 0，几何与现状逐字节一致。
  _lodLevel = (lodLevel >= 1 && (type === 'R' || type === 'C' || type === 'K')) ? 1 : 0;

  const mats = getMaterials();
  const M = mats.side(side);
  const K = mats.common;

  const useMulti = MULTI_GROUP_TYPES.has(type);
  let mp = null;
  let P = null;

  // ★ Sprint1 PERF-1 回归修复：P/R/A/K/C 五型强制单材质族（每子组 1 mesh），
  //   把全盘 32 子 mesh 从 ~272 压到 ≤185 预算内。N/B 保持双族以保留金属高光
  //   （N rider 甲片、B 本无金属），且其单枚 mesh 数已较低（实测 ~12/枚）。
  const FORCE_SINGLE_TYPES = new Set(['P', 'R', 'A', 'K', 'C']);
  const forceSingle = FORCE_SINGLE_TYPES.has(type);

  if (useMulti) {
    // ADR-α：白名单配件子组豁免 forceSingle（matte/metal 双族拆分，恢复金属高光）
    mp = new MultiParts(forceSingle, ACCESSORY_WHITELIST[type]);
    P = mp.base;
  } else {
    P = new Parts(forceSingle);
  }

  const fn = BUILDERS[type] || BUILDERS.P;

  // 多分组构建器接收 MultiParts 作为第四参数
  if (useMulti) {
    fn(mp, M, K, side);
    // ★ M-05 资产化：命中变体的槽位清空原几何并重建为变体几何。
    //   variantSet 缺省（默认路径）时 applySlotOverrides 首个判断即返回 → 零改动。
    if (variantSet) {
      const glyph = (PIECE_GLYPH[side] && PIECE_GLYPH[side]![type]) || '';
      applySlotOverrides(mp, type, side, variantSet, M, K, glyph, SUBGROUP_JOINTS[type] || null);
    }
  } else {
    fn(P, M, K);
  }

  // ── 多分组路径（K/C/R）──
  if (mp) {
    const allGroups = mp.buildAll();

    // orient 包裹层：仅承载阵营旋转（黑方 Y=180° 四元数），其余动画绝不触碰，
    // 避免欧拉万向锁把 Y=180° 四元数重算成 X=180°（棋子翻面/头朝下）。
    const orient = new THREE.Group();
    orient.name = 'orient';

    // 阵营朝向：红方朝 -Z（朝黑方）；黑方朝 +Z。
    // 构建时统一朝 -Z，黑方 orient 整体绕 Y 旋转 180°。
    if (side === 'b') {
      orient.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
    }

    // idleGroup：待机微动 / 移动 / 吃子整体风味作用层。所有对「整枚棋子」的
    // position.y / rotation.x / rotation.z 微动都写到这里，永远不写 orient，
    // 从而保住黑方 orient 的 Y=180° 四元数不被重算。子组(sg.*)也挂在此层下。
    const idleGroup = new THREE.Group();
    idleGroup.name = 'idleGroup';
    orient.add(idleGroup);

    // ★ K 预缩放锁定（用户拍板路径 B）：整枚等比 1.25，crown 零加长。
    //   任何动画（MoveAction/CaptureAction/dissolvePose）均按 idleGroup 自身基准
    //   做相对缩放扰动，绝不把这里写回 1.0（见各处 idleBase 处理）。
    if (type === 'K') idleGroup.scale.setScalar(K_IDLE_SCALE);

    if (allGroups['_base']) {
      for (const m of allGroups['_base']) idleGroup.add(m);
    }

    // 创建命名子 Group 并挂入 idleGroup（或父组）
    const subGroupNames = [];
    const jointTable = SUBGROUP_JOINTS[type] || null;
    const parentTable = SUBGROUP_PARENTS[type] || null;
    const createdGroups: Record<string, any> = {};

    // ★ M-03 D1（01 审计 C1 / 02 §9 #1）：**父链关节求和**。
    //   原实现对每个子组统一做「几何 translate(−J) + Group.position = J」。
    //   对**嵌套**子组（P.spear 挂在 armR 下）这是错的：父组 armR 已经把自己
    //   摆到 J_armR，子组再把自身摆到 J_spear，两者叠加 ⇒ 几何被整体抬高 ΣJ_祖先
    //   = [0.096, 0.505, 0]，P 的戈尖飞到 1.209（声明 0.70），root maxY 1.21。
    //   修正：嵌套子组的 Group.position 改为（J_self − ΣJ_祖先），
    //   于是 world = J_armR + (J_spear − J_armR) + (G − J_spear) = G（几何回到设计位），
    //   且该子组的**世界旋转枢轴仍恰好是 J_spear**（戈绕握把转、随右臂摆），语义不变。
    // ★ S2b（M-08d2 · 2026-09-22）：父链锚定公式修正 —— **只减直接父锚点**。
    //   原「父链求和」（J_self − ΣJ_祖先）仅在**单层嵌套**下代数正确：三层链
    //   idleGroup→A→B→C 的 world(C) = J_A + (J_B−J_A) + (J_C−J_A−J_B) = J_C − J_A ≠ J_C。
    //   正确定位是**递归的局部相对量**：P_child = J_self − P_parent（父组 position 已含
    //   其自身父链的扣减），展开后恒有 world(S) = J_S（任意深度成立）。
    //   对现有唯一嵌套 P.spear（单层，armR 无祖父）数值**逐位零变化**；
    //   S2b 的 head 嵌套（P/A/K.head→body、N.head→rider、R.driverHead→driver）自此
    //   建立在正确公式上。另补两条健壮性：父组未物化（无几何）或父组未注册锚点时，
    //   不做扣减（父组 position 恒为原点或 0，扣减反而错位）。
    const parentAnchor = (name: string, parentMaterialized: boolean): [number, number, number] => {
      if (!parentTable || !jointTable || !parentMaterialized) return [0, 0, 0];
      const p = parentTable[name];
      if (!p) return [0, 0, 0];
      const j = jointTable[p];
      return j ? [j[0], j[1], j[2]] : [0, 0, 0];
    };

    for (const name of Object.keys(allGroups)) {
      if (name === '_base') continue;
      const g = new THREE.Group();
      g.name = name;
      const meshes = allGroups[name];
      // 关节锚定：把子组几何整体平移 -joint，再把 Group 放到 joint，
      // 于是子组的旋转/缩放围绕"关节本身"进行，而非棋子根/棋盘中心
      // （修复障碍②：子组绕中心公转而非绕关节自转）。
      const joint = jointTable && jointTable[name];
      if (joint) {
        const parentName = parentTable && parentTable[name];
        const parentOk = !!(parentName && Object.prototype.hasOwnProperty.call(allGroups, parentName));
        const off = parentAnchor(name, parentOk);
        const jx = joint[0], jy = joint[1], jz = joint[2];
        for (const m of meshes) m.geometry.translate(-jx, -jy, -jz);
        g.position.set(jx - (off[0] || 0), jy - (off[1] || 0), jz - (off[2] || 0));
      }
      for (const m of meshes) g.add(m);
      createdGroups[name] = g;
      subGroupNames.push(name);
    }
    // 先挂无父组的到 idleGroup，再把有父组的 add 到对应父组（如 P.spear → armR）
    for (const name of subGroupNames) {
      const parent = parentTable && parentTable[name];
      if (parent && createdGroups[parent]) {
        createdGroups[parent].add(createdGroups[name]);
      } else {
        idleGroup.add(createdGroups[name]);
      }
    }

    // 根 Group（单位变换，供外部做动画/定位）
    const root = new THREE.Group();
    root.name = 'pieceTemplate_' + type + side;
    root.add(orient);

    // 收集所有 geometry 引用（用于 dispose 计数）
    const geoms = [];
    for (const arr of Object.values(allGroups)) {
      for (const m of arr) geoms.push(m.geometry);
    }

    // 暴露子组名列表（post-clone 时解析为 Object3D 引用，避免
    // Object3D.copy() 对 userData 做 JSON.stringify 时序列化整个场景图）
    root.userData._subGroupNames = subGroupNames;

    return { root: root, geoms: geoms, count: 0 };
  }

  // ── 单分组路径（P/N/B/A，原有逻辑不变；当前 MULTI_GROUP_TYPES 已覆盖全部兵种）──
  const meshes = P.build();

  // orient 仅承载阵营旋转；整枚棋子的微动一律走 idleGroup（见多分组路径注释）
  const body = new THREE.Group();
  body.name = 'orient';
  if (side === 'b') {
    body.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
  }
  const idleGroup = new THREE.Group();
  idleGroup.name = 'idleGroup';
  body.add(idleGroup);
  for (const m of meshes) idleGroup.add(m);

  const root = new THREE.Group();
  root.name = 'pieceTemplate_' + type + side;
  root.add(body);

  const geoms = [];
  for (const m of meshes) geoms.push(m.geometry);

  return { root: root, geoms: geoms, count: 0 };
 } catch (e) {
  console.error('[RENDER:pieceFactory] buildTemplate 几何构建异常', { type, side, lodLevel }, e);
  throw e;
 }
}

/**
 * 创建一枚棋子。
 * @param {'K'|'A'|'B'|'N'|'R'|'C'|'P'} type
 * @param {'r'|'b'} side
 * @param {{lodLevel?: 0|1}} [opts] L4b：lodLevel=1 建低模模板（仅 R/C/K 生效，§2.2）；
 *   工程侧（LOD 切换）按距离/档位用 lodLevel=0/1 各建一套模板，`THREE.LOD` 或距离切换显示。
 * @returns {THREE.Group}
 */
export function createPieceMesh(type: string, side: string, opts?: any): any {
 try {
  // ─────────────────────────────────────────────────────────────────────────
  // P4-WIRE-02 · GLB 装配路径（**默认关闭**，?glb=1 开启）
  //
  // 语义（ADR 见 docs/fight/68 §10.5 / §11）：
  //   · 关闭（默认）：本分支**直接跳过**，下方程序化路径逐字节不变 ⇒ 零回归。
  //   · 开启：优先取已就绪的 GLB 模板 → `createGlbPieceMesh` 返回 Group；
  //           未就绪/加载失败/装配异常 → 返回 null → **落回下方程序化路径**（三级降级）。
  //   · 动态 import：GLTFLoader 只在 ?glb=1 时按需下载，默认包零字节增量。
  //
  // ⚠️ 只接 `P`（本轮仅一件 L1 人形基础甲），其余兵种恒走程序化，避免污染既有外观。
  // ─────────────────────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────────
  // P4-PROC-01 · 手搓刚性蒙皮路径（🔴 2026-12-01 更正：**默认开启**，?procrig=0 回退；
  //   原文「默认关闭，?procrig=1 开启」作废，留此供追溯）
  //   纯代码 BufferGeometry + 刚性单骨（skinWeight 恒 1）+ AO 烘进顶点色
  //   + 单材质 ⇒ 1 draw call / 枚。关闭时整段跳过，零影响。
  // ─────────────────────────────────────────────────────────────────────────
  if (PROCRIG_SWITCH) {
    const pr = createProcRigPieceMesh(type, side, {
      lodLevel: (opts && opts.lodLevel >= 1) ? 1 : 0,
      glyph: PIECE_GLYPH[side] ? PIECE_GLYPH[side]![type] : '',
      topY: PIECE_TOP_Y[type] || 0.9,
      noAO: !!(opts && opts.noAO) || /[?&]noao=1\b/.test(window.location.search)
    });
    if (pr) return pr;
  }

  if (GLB_SWITCH) {
    const g = createGlbPieceMesh(type, side, {
      lodLevel: (opts && opts.lodLevel >= 1) ? 1 : 0,
      targetHeight: PIECE_TOP_Y[type] || 0.9,
      glyph: PIECE_GLYPH[side] ? PIECE_GLYPH[side]![type] : '',
      topY: PIECE_TOP_Y[type] || 0.9
    });
    if (g) return g;                       // GLB 成功 → 直接返回
    // 否则落到下方程序化路径（不抛错、不记录失败以外的副作用）
  }

  // L4b：低模模板独立缓存桶（lod0 沿用旧 key，向后兼容）
  const lodLevel = (opts && opts.lodLevel >= 1) ? 1 : 0;
  const lodKey = lodLevel > 0 ? type + side + ':lod1' : type + side;
  // ★ M-05 资产化：可选变体装配表（缺省 undefined → 完全走原几何路径，缓存键与外显行为零变化）
  const variantSet: Record<string, string> | undefined = (opts && opts.variantSet) ? opts.variantSet : undefined;
  const vk = variantSet ? variantKey(variantSet) : '';
  const tpl = _getTemplate(type, side, lodLevel, variantSet);

  const group = tpl.root.clone(true);
  tpl.count++;

  group.name = 'piece_' + lodKey + (vk ? '@' + vk : '');
  group.userData.pieceType = type;
  group.userData.pieceSide = side;
  group.userData.lodLevel = lodLevel;   // L4b：实例携带模板档位，供工程切换逻辑判读
  group.userData.variantSet = variantSet || null;   // M-05：换装态装配表（默认 null）
  group.userData.variantKey = vk;                    // M-05：换装态缓存键（默认 ''）
  group.userData._tpl = tpl;            // L4b：当前模板引用（setPieceLod 切换后迁移，供 dispose 计数）
  group.userData.glyph = PIECE_GLYPH[side]![type];
  group.userData.topY = PIECE_TOP_Y[type] || 0.9;

  // H2：缓存 orient / idleGroup 引用（建棋一次查表，动画热路径每帧直接读 userData，
  // 消除 tickIdle 热路径每帧 64 次 getObjectByName（旧 _moveFlourish / captureStrike 已于 AN-14 删除）。
  const orientRef = group.getObjectByName('orient') || group;
  group.userData._orient = orientRef;
  group.userData._idleGroup = orientRef.getObjectByName('idleGroup') || orientRef;

  // 解析子组名 → Object3D 引用（clone 后 orient 已重建，需重新查找）
  if (group.userData._subGroupNames) {
    group.userData.subGroups = {};
    for (const name of group.userData._subGroupNames) {
      group.userData.subGroups[name] = orientRef.getObjectByName(name) || null;
    }
  }

  group.traverse(function (o: any) {
    if (o.isMesh) {
      o.castShadow = true;
      // 无底座：棋子自身不接收阴影，阴影由棋盘面承接形成"踩实"锚点
      o.receiveShadow = false;
    }
  });
  // clone 后 userData 为 JSON 深拷贝，骨骼/材质引用必须在实例上重新捕获
  capturePiecePoseBaseline(group);
  // 无底座：baseMesh 恒为 null（兼容旧读取方，V1 验收点）
  group.userData.baseMesh = null;

  let released = false;
  group.userData.dispose = function () {
    if (released) return;
    released = true;
    if (group.parent) group.parent.remove(group);
    // H3（关键修正）：只做引用计数释放，绝不在此处释放模板几何。
    // 模板几何统一收口到 disposePieceFactory()（卸载期一次性释放）——
    // 否则悔棋/重开 count 归零会销毁模板、紧接着重建 7×2 套几何造成卡顿。
    // L4b：走 _tpl 引用（setPieceLod 切换档位后计到当前模板，而非创建时模板）。
    const t = group.userData._tpl || tpl;
    if (t.count > 0) t.count--;
  };

  return group;
 } catch (e) {
  console.error('[RENDER:pieceFactory] createPieceMesh 棋子实例化异常', { type, side }, e);
  throw e;
 }
}

/**
 * L4b · 运行时切换棋子几何档位（高模 lod0 ↔ 低模 lod1）。
 *
 * 原理：lod0/lod1 模板的子组结构完全一致（同一份 BUILDERS + 同一套关节平移 +
 * 同一材质族合并决策），仅几何段数不同 → 按「子组名 + mesh 索引」一一替换
 * 实例 mesh 的 geometry 即可完成切换，零重建、零 pop（几何在同一局部坐标系）。
 *
 * swap 保护（由调用方 main.js 负责）：busy/selected 状态下不调用本函数；
 * 本函数只做结构一致性防御。
 *
 * @param {THREE.Group} group 棋子实例（createPieceMesh 返回）
 * @param {0|1} lodLevel 目标档位：0=高模（近景），1=低模（远景，仅 R/C/K 生效）
 * @returns {boolean} 是否发生了切换（供调用方统计 / H1 埋点）
 */
export function setPieceLod(group: any, lodLevel: number): boolean {
  if (!group || !group.userData || !group.userData.pieceType) return false;
  // 🔴 P4-FIX-LODSKIN：procRig 棋子（手搓几何 + 刚性单骨蒙皮）**不参与程序化 LOD**。
  //   曾经的 bug：本函数对 R/C/K 放行后，用 _getTemplate 建出【程序化】低模模板，
  //   再把它的 geometry 赋给 procRig 的 SkinnedMesh —— 那份几何有 uv、**没有 skinWeight**、
  //   idx=72/pos=40，而对象仍是蒙皮管线 ⇒ WebGPU 严格校验报
  //   「Vertex buffer slot 4 required ... was not set」，每个 draw 抛一次；WebGL 缺省填 0 不报。
  //   判据选 procRigDriven（显式语义）而非 !_tpl：程序化棋子的 _tpl 在创建时恒被赋为模板对象
  //   （见 createPieceMesh 里 `group.userData._tpl = tpl`），用 !_tpl 虽然也能拦住 procRig，
  //   但语义含糊、且一旦将来有"延迟绑定模板"的路径就会误伤程序化 LOD。
  if (group.userData.procRigDriven) return false;
  const target = lodLevel >= 1 ? 1 : 0;
  const type = group.userData.pieceType;
  const side = group.userData.pieceSide;
  if (group.userData.lodLevel === target) return false;   // 已是目标档位
  // P/N/B/A 不在 LOD 范围（lod-spec §2.2）：buildTemplate 恒建完整几何，无低模模板可切
  if (target === 1 && (type !== 'R' && type !== 'C' && type !== 'K')) return false;

  const tpl = _getTemplate(type, side, target, group.userData.variantSet || undefined);
  const from = _collectSubgroupMeshes(group);
  const to = _collectSubgroupMeshes(tpl.root);
  let swapped = 0;
  for (const [name, fromMeshes] of from) {
    const toMeshes = to.get(name) || [];
    // 结构一致性防御：同一子组高低模 mesh 数必须一致（理论保证：仅段数不同，
    // 材质族分类/合并决策相同）。不一致则跳过该子组，不中断其余子组切换。
    if (fromMeshes.length !== toMeshes.length) continue;
    for (let i = 0; i < fromMeshes.length; i++) {
      // 🔴 P4-FIX-LODSKIN · 永不静默的防御断言：
      //   任何路径（LOD / GLB / 换装 / 实例复用）把**非蒙皮几何**塞进 SkinnedMesh，
      //   都在这里当场炸并回滚 —— 不要等 WebGPU 报 slot 4，也不要等人眼发现。
      const dst = fromMeshes[i];
      const prev = dst.geometry;
      dst.geometry = toMeshes[i].geometry;
      const at = dst.geometry && dst.geometry.attributes;
      if (dst.isSkinnedMesh && !(at && at.skinWeight)) {
        dst.geometry = prev;   // 回滚
        throw new Error(
          '[LOD] 拒绝把非蒙皮几何塞进 SkinnedMesh: ' + (dst.name || dst.uuid) +
          '（目标几何 attributes=[' + (at ? Object.keys(at).join(',') : 'none') + '] 缺 skinWeight）'
        );
      }
    }
    swapped += fromMeshes.length;
  }
  if (swapped === 0) return false;   // 无一子组可切换（防御：结构异常时不改状态）

  // 引用计数迁移（H3：模板几何由 disposePieceFactory 统一释放，此处仅计数）
  const oldTpl = group.userData._tpl;
  if (oldTpl && oldTpl !== tpl && oldTpl.count > 0) oldTpl.count--;
  tpl.count++;
  group.userData._tpl = tpl;
  group.userData.lodLevel = target;
  return true;
}

/**
 * 收集 Group 下按「_base 直接子 mesh + 命名子组」划分的 mesh 数组。
 * 用于高低模模板/实例间的一一对应（结构由 buildTemplate 保证同构）。
 * @returns {Map<string, THREE.Mesh[]>}
 */
function _collectSubgroupMeshes(root: any): any {
  const idle = root.getObjectByName('idleGroup') || root;
  const map = new Map();
  const base = [];
  const subgroups = [];
  for (const c of idle.children) {
    if (c.isMesh) base.push(c); else subgroups.push(c);
  }
  map.set('_base', base);
  for (const g of subgroups) {
    const arr: any[] = [];
    g.traverse((o: any) => { if (o.isMesh) arr.push(o); });
    map.set(g.name, arr);
  }
  return map;
}

/** L4b：按档位取模板（lod0 沿用旧 key，向后兼容；无则构建）
 *  ★ M-05：变体装配并入缓存键（`base@slot:vid|slot:vid`）；variantSet 缺省 → 键不变。 */
function _getTemplate(type: string, side: string, lodLevel: number, variantSet?: Record<string, string> | undefined): any {
  const vk = variantSet ? variantKey(variantSet) : '';
  const base = lodLevel >= 1 ? type + side + ':lod1' : type + side;
  const key = vk ? base + '@' + vk : base;
  let tpl = _templates.get(key);
  if (!tpl) {
    tpl = buildTemplate(type, side, lodLevel, vk ? variantSet : undefined);
    _templates.set(key, tpl);
  }
  return tpl;
}

/**
 * 强制释放全部棋子模板几何体（换局/退出时调用）。
 * ⚠ 调用后所有仍在场景中的棋子实例将失效，请先清空场景。
 * H3：统一收口点 —— 模板几何释放 + _mapCache（Canvas 像素数据，约 4-6MB）清理。
 */
export function disposePieceFactory(): void {
  for (const tpl of _templates.values()) {
    for (const g of tpl.geoms) g.dispose();
  }
  _templates.clear();
  _mapCache.clear();   // H3：_mapCache 不再常驻像素数据
}

/* ============================================================
 * [Task M-01 · 取证调试钩子 —— 纯新增，零线上行为改动]
 * ------------------------------------------------------------
 * 用途：几何量化审计需要「零件级」AABB（合并成 Mesh 之后就再也拿不到单个零件），
 *   因此在不触碰 buildTemplate / createPieceMesh 既有逻辑的前提下，新增两个
 *   **仅用于取证**的子类与一个导出函数：
 *     - RecordingParts    extends Parts      ：走与 Parts.add/_strutImpl 完全相同的
 *       变换路径（含 -FOOT），但额外记录每个零件的 AABB / 材质名 / 三角形数；
 *       永不调用 build()，因此不产生任何 Mesh。
 *     - RecordingMultiParts extends MultiParts：get() 返回 RecordingParts。
 *     - __debugCollectParts(type, side)：跑一次 BUILDERS[type]，返回零件级数据。
 *   线上链路（createPieceMesh / buildTemplate / setPieceLod / disposePieceFactory）
 *   一行未改；本段代码不被 src/** 任何模块 import，生产构建会被 esbuild tree-shake 掉。
 *
 * 移除方法：删除本段（从本注释块到文件末尾 __debugCollectParts 结束）即可，
 *   其余代码无引用，无副作用。
 * ============================================================ */

/** 材质对象 -> 可读名（按 M/K 表的键反查；查不到退回色值） */
let _dbgMatMap: Map<any, string> | null = null;

function _dbgBuildMatMap(mats: any): Map<any, string> {
  const m = new Map<any, string>();
  const collect = (obj: any, prefix: string): void => {
    if (!obj || typeof obj !== 'object') return;
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray(v)) { for (const mm of v) m.set(mm, prefix + k); }
      else if (v.color !== undefined) m.set(v, prefix + k);
    }
  };
  collect(mats.common, 'common.');
  collect(mats.r, 'r.');
  collect(mats.b, 'b.');
  return m;
}

function _dbgMatName(mat: any): string {
  if (!mat) return 'unknown';
  const hit = _dbgMatMap ? _dbgMatMap.get(mat) : undefined;
  if (hit) return hit;
  if (mat.name) return String(mat.name);
  if (mat.color && mat.color.getHexString) return '#' + mat.color.getHexString();
  return 'unknown';
}

function _dbgTris(g: any): number {
  const pos = g && g.attributes ? g.attributes.position : null;
  if (!pos) return 0;
  return g.index ? Math.floor(g.index.count / 3) : Math.floor(pos.count / 3);
}

/** 记录型 Parts：与 Parts 同一变换路径，额外记录零件 AABB。不调用 build()。 */
class RecordingParts extends Parts {
  partGroup: string;
  parts: any[];
  _kind: string;

  constructor(partGroup: string, forceSingle = false) {
    super(forceSingle);
    this.partGroup = partGroup;
    this.parts = [];
    this._kind = 'add';
  }

  /** 记录刚入列零件的 AABB（list 末位） */
  _dbgRecord(kind: string, mat: any, meta: any): void {
    const entry = this.list[this.list.length - 1];
    if (!entry) return;
    const g = entry.geom;
    g.computeBoundingBox();
    const bb = g.boundingBox;
    if (!bb) return;
    this.parts.push({
      i: this.parts.length,
      group: this.partGroup,
      kind: kind,
      mat: _dbgMatName(mat),
      metalness: mat && typeof mat.metalness === 'number' ? mat.metalness : null,
      double: !!(mat && mat.side === THREE.DoubleSide),
      tris: _dbgTris(g),
      min: [bb.min.x, bb.min.y, bb.min.z],
      max: [bb.max.x, bb.max.y, bb.max.z],
      meta: meta || null
    });
  }

  override add(geom: any, mat: any, opts: any): any {
    const n0 = this.list.length;
    const r = super.add(geom, mat, opts);
    if (this.list.length > n0) this._dbgRecord('add', mat, { opts: opts || null });
    return r;
  }

  override strut(mat: any, a: any, b: any, rTop: number, rBot: number, seg: number = 12): this {
    this._kind = 'strut';
    return super.strut(mat, a, b, rTop, rBot, seg);
  }

  override strutKeep(mat: any, a: any, b: any, rTop: number, rBot: number, seg: number = 12): this {
    this._kind = 'strutKeep';
    return super.strutKeep(mat, a, b, rTop, rBot, seg);
  }

  override _strutImpl(mat: any, a: any, b: any, rTop: number, rBot: number, seg: number, applyLod: boolean): this {
    const n0 = this.list.length;
    const r = super._strutImpl(mat, a, b, rTop, rBot, seg, applyLod);
    if (this.list.length > n0) {
      this._dbgRecord(this._kind, mat, { a: a, b: b, rTop: rTop, rBot: rBot, seg: seg });
    }
    return r;
  }
}

/** 记录型 MultiParts：get() 产出 RecordingParts，从而按子组名归集零件。 */
class RecordingMultiParts extends MultiParts {
  override get(name: string): any {
    if (!this.groups.has(name)) this.groups.set(name, new RecordingParts(name, this.forceSingle));
    return this.groups.get(name);
  }
}

/**
 * 【Task M-01 取证专用】采集单个兵种的**零件级**几何数据。
 *
 * 返回值坐标系说明（与线上一致）：
 *   - 零件 AABB 已含 Parts.add/_strutImpl 的 -FOOT 偏移（即"去基座"后的作者坐标）；
 *   - 尚未做子组关节平移（-joint），故 AABB 位于**棋子 root 局部系**；
 *     线上子组世界 AABB = 本 AABB（几何 -joint 后再由 Group.position=+joint 抵消）。
 *
 * 固定 lodLevel=0（全段数），与 createPieceMesh 默认档一致。
 *
 * @param type 兵种 K/A/B/N/C/R/P
 * @param side 'r' | 'b'
 */
export function __debugCollectParts(type: string, side: string): any {
  const mats = getMaterials();
  const M = mats.side(side);
  const K = mats.common;
  _dbgMatMap = _dbgBuildMatMap(mats);
  const prevLod = _lodLevel;
  _lodLevel = 0;                       // 取证口径：恒 lod0
  try {
    const mp = new RecordingMultiParts(false);
    const fn = BUILDERS[type] || BUILDERS.P;
    fn(mp, M, K, side);
    const groups: Record<string, any> = {};
    let total = 0;
    for (const [name, rp] of mp.groups) {
      const arr = (rp as any).parts || [];
      groups[name] = { name: name, parts: arr };
      total += arr.length;
    }
    return {
      type: type,
      side: side,
      foot: FOOT,
      lodLevel: 0,
      joints: SUBGROUP_JOINTS[type] || {},
      parents: SUBGROUP_PARENTS[type] || {},
      groupNames: Array.from(mp.groups.keys()),
      groups: groups,
      partCount: total
    };
  } finally {
    _lodLevel = prevLod;
    _dbgMatMap = null;
  }
}
