/**
 * procRig.ts —— B 方案：纯代码手搓 P 兵 + 刚性单骨蒙皮（P4-PROC-01）
 *
 * 与 `pieceFactory.ts` 现有路径**完全独立**。
 * 🔴 2026-12-01 口径更正：原「开关 `?procrig=1`，默认关闭 ⇒ 零影响」已作废——
 *    **默认走 procrig**（B 方案 = fight 分支正确建模）；`?procrig=0` 显式回退旧程序化路径供对比测绘。
 *
 * ── 三条设计依据（来自 `_ref_jimao/game.js` 源码实证，见 68 号报告 §14）
 * 1) **刚性单骨**：几猫的 Rig.add() 就是每顶点写 `skinIndex=[boneIdx,0,0,0]`、
 *    `skinWeight=[1,0,0,0]` —— 无 Bone Heat、无混合、无 normalize。本文件同法。
 * 2) **AO 烘进顶点色**：`d = 0.74 + 0.26 * (normal.y*0.5 + 0.5)`，
 *    朝上亮、朝下暗 ⇒ 无光照也有体积感。这是顶点色造型手法，**不是"零贴图"约束**
 *    （`10 §3` 守则13 已判零贴图失效，materials.ts 有 4 个 CanvasTexture；见 95 §2-A9）。
 * 3) **顶点属性为何用 u16 而不用 u8**（只记理由，不记数字——字节数由本文件
 *    BufferAttribute 的实际类型决定，现行值查 `check:procrig` / `95 §4.5`，勿在注释里复写）：
 *      WebGPU 对 unorm8 顶点属性绑定更严，传 u8 会被 three 升成 f32 ⇒ 报错；
 *      u16×4 是"能正确渲染且不被升位"的唯一可达选择。刚性单骨下权重恒 (65535,0,0,0) 无损。
 *      🔴 旧注释曾写死「36 B / 40 B / 44 B」——数值会随实现变，**已从注释移除**（`95 §7-6`）。
 *
 * ── draw call
 * 全部构件合并成 **1 个 geometry + 1 个材质**（顶点色承载配色）⇒ **1 dc / 枚**，
 * 对比现有程序化路径 3~7 Mesh/枚。
  *
 * ── 两条已登记的定性（P4-DEV-NOSW 顺带记录，勿再反复讨论）──────────────
 * 1) **「R 破损几何」定性已降级**：曾在运行时观察到 R 出现 40 顶点 / 72 索引 /
 *    无 skinWeight 的 mesh（与用户那条 DrawIndexed(72) 报错吻合）。但同一时刻
 *    Node 侧 check:procrig 跑源码得 R=8228 tri，且**当前源码没有任何路径**会产出
 *    40 顶点/72 索引的 mesh。禁用缓存 + 注销 SW 后七类全部 index=null / hasSW=true。
 *    ⇒ 定性由「代码 bug」改为「**疑似 SW 陈旧缓存 + 历史构建残留**」。
 * 2) 后端差异：WebGPU 下 three 把 skinIndex 升成 Uint32Array（比 WebGL 宽），
 *    故同一属性在两后端字节数不同——**别在注释里写死数值**，查门禁实测。
 */

import * as THREE from 'three';
import { capturePiecePoseBaseline } from './piecePose.ts';

export function procRigEnabled(): boolean {
  try {
    // 默认走 procrig（B 方案手搓几何 = fight 分支正确建模）；
    // ?procrig=0 显式回退旧 pieceFactory 路径，供 A/B 对比与历史问题复现。
    return !/[?&]procrig=0\b/.test(window.location.search);
  } catch (e) {
    return true;   // 非浏览器 / SSR 场景与默认一致
  }
}

/** 只接 P 兵（本轮对照件）。 */
const PROC_TYPES = new Set(['P', 'A', 'B', 'N', 'C', 'R', 'K']);

// ---------------------------------------------------------------------------
// 骨骼（刚性单骨：每顶点绑 1 根）
// ---------------------------------------------------------------------------

// #86 阶段 B：parent 可为骨名（字符串），构建逐型表时解析为索引；数字保留兼容 0–18 共享骨。
interface BoneDef { name: string; parent: number | string; x: number; y: number; z: number; }

/**
 * P 兵骨架 13 骨。尺寸对齐 `PIECE_TOP_Y.P = 0.70`、`FOOT = 0.086`。
 * 只设 position、rotation 恒 0 ⇒ animator 的**绝对赋值**写入是安全的
 * （不同于 GLB 骨骼有烘焙 rest rotation 的坑，见 glbAssembly 的 makeBoneProxy）。
 *
 * 🔴 P4-MOTION-06：**新增肘关节 `forearmL` / `forearmR`**（L3 2026-11-20 废除 D-S2 骨骼约束）。
 *   动机：L3 要求「左小臂适当弯曲，让盾牌更贴近头部」。单骨手臂做不到 ——
 *   折肘只能靠一个独立枢轴。宣言表 `SUBGROUP_JOINTS.P.forearmR` 本来就有肘，
 *   procRig 只是把已声明未物化的那一节补上。
 *   约束（与已声明的关节表一致）：**肘 = 上臂筒(0.362–0.442) 与前臂筒(0.293–0.363) 的接缝**，
 *   世界 y 0.3625；肩在 0.448 ⇒ 相对肩 dy = −0.0855。
 *   ⚠️ 插入这两根骨会让后续骨索引整体后移；下面的 parent 数字已全部重算，
 *      并保留 `spear` 挂在**前臂**上（握点在手心，肘一动武器必须跟着动，否则脱手）。
 */
/**
 * 🔴 #86 阶段 A：BONES 由全局单表改为 **per-type 骨架表**。
 *   BONES_COMMON = 索引 0–18（19 骨），所有型共享且索引/父/rest/镜像逻辑完全不变；
 *   各型额外骨 append 在其后，BONE_INDEX 按型重建 ⇒ 给 R 加骨不再抬高 P/A。
 *   每型数组保持 dense（0..n-1），skinIndex 直接写局部索引。
 */
const BONES_COMMON: BoneDef[] = [
  { name: 'root', parent: -1, x: 0, y: 0, z: 0 },
  { name: 'hips', parent: 0, x: 0, y: 0.300, z: 0 },
  { name: 'chest', parent: 1, x: 0, y: 0.118, z: 0 },   // 相对 hips
  // 🔴 P4-MOTION-08：**颈** `neck`（胸 0.418 → 颈根 0.484 → 头 0.550）。
  //    插在 chest 与 head 之间是**纯枢轴**：head 的 y 由 0.132 改成「相对 neck 的 0.066」，
  //    两级相加仍是 0.132 ⇒ 世界位置与静止外观**一模一样**（零几何改动）。
  //    价值：点头/转头不再带动肩胸，为「瞭望转头 + 躯干跟转」拆开两档。
  { name: 'neck', parent: 2, x: 0, y: 0.066, z: 0 },
  { name: 'head', parent: 3, x: 0, y: 0.066, z: 0 },
  { name: 'armL', parent: 2, x: -0.098, y: 0.030, z: 0 },
  { name: 'armR', parent: 2, x: 0.098, y: 0.030, z: 0 },
  // 肘（相对肩）：y −0.0855 = 0.3625 − 0.448；x ±0.008 = 肘球 ±0.106 ∓ 肩 ∓0.098
  { name: 'forearmL', parent: 5, x: -0.008, y: -0.0855, z: 0.002 },
  { name: 'forearmR', parent: 6, x: 0.008, y: -0.0855, z: 0.002 },
  // 腕（相对肘）：y −0.0695 = 0.293 − 0.3625；x ±0.003 = 腕球 ±0.109 ∓ 肘 ±0.106
  { name: 'handL', parent: 7, x: -0.003, y: -0.0695, z: 0.004 },
  { name: 'handR', parent: 8, x: 0.003, y: -0.0695, z: 0.004 },
  // 🔴 P4-MOTION-02：spear 骨必须落在**手心**（相对腕的 0.001/−0.007 ⇒ 世界 0.110/0.286）。
  //    原来在 (0.048, 0.020) = 世界 (0.146, 0.468)，比手高 0.18 ⇒ 一转戈身就绕肩甩、脱手飞出去。
  //    P4-MOTION-06/08：父骨 armR → forearmR → **handR**（握把在拳心，腕一动武器随之，不脱手）。
  { name: 'spear', parent: 10, x: 0.001, y: -0.007, z: 0.002 },
  { name: 'legL', parent: 1, x: -0.046, y: 0, z: 0 },
  { name: 'legR', parent: 1, x: 0.046, y: 0, z: 0 },
  { name: 'shinL', parent: 12, x: 0, y: -0.118, z: 0 },
  { name: 'shinR', parent: 13, x: 0, y: -0.118, z: 0 },
  // 🔴 P4-MOTION-07：**踝** `footL` / `footR`（踝球在 y 0.058，小腿骨在 y 0.182 ⇒ dy −0.124）。
  //   为什么必须加：足是**平板**，绑在小腿上时小腿一转，鞋底就跟着倾斜 ——
  //   实测行军时后脚外角扎进地面 7.4mm、前脚掌翘起。有踝之后足可以**反向补偿**，
  //   鞋底在支撑期恒与地面平行（A15 从 ±7.4mm 收敛到 ±6.8mm 且不再倾斜）。
  { name: 'footL', parent: 14, x: 0, y: -0.124, z: 0.004 },
  { name: 'footR', parent: 15, x: 0, y: -0.124, z: 0.004 },
  // 马：整匹只绑这 1 根骨（L0 基线；L1 以下 4 根分腿骨挂在它下面）
  { name: 'horse', parent: 0, x: 0, y: 0, z: 0 },
];

/**
 * L1 富骨骼（#71 / 90 §3）按型分组。rest 口径 = 未镜像 piece-local（镜像在骨位 x 取反时完成）。
 * N 四蹄枢轴取腿顶端 0.479 = 上段 cyl 顶 0.315 × HORSE_SY 1.52（非膝球 0.177）；x/z 取腿心 ×HORSE_SCALE。
 */

/** K 的共用装配常量：骨 rest 与几何必须同源，避免「剑挂手」那种两处各写一份的漂移。 */
const K_FIGURE_SCALE = 1.26;
const K_FIGURE_DZ = 0.02;
/** 佩剑鞘口（未镜像设计坐标）：腰侧、鞘向后下、柄露一截；出处 62 §U-4/§330/§350/§X-11 + 60 K 行考据。 */
const K_SWORD_MOUTH = { x: -0.105, y: 0.355, z: 0.004, tilt: 0.42 };
const BONES_EXTRA: Record<string, BoneDef[]> = {
  N: [
    { name: 'horseForeL',  parent: 18, x: -0.062 * 1.22, y: 0.479, z:  0.152 * 1.38 },
    { name: 'horseForeR',  parent: 18, x:  0.062 * 1.22, y: 0.479, z:  0.152 * 1.38 },
    { name: 'horseHindL',  parent: 18, x: -0.062 * 1.22, y: 0.479, z: -0.137 * 1.38 },
    { name: 'horseHindR',  parent: 18, x:  0.062 * 1.22, y: 0.479, z: -0.137 * 1.38 },
    // #86 B：头颈尾耳（rest = 未镜像几何站点 ×HORSE_SCALE；父用骨名自动解析索引）
    // 🔴 #86 D：rest 一律**相对父骨**（three.js bone.position 语义）；旧写绝对几何坐标会沿链累加。
    { name: 'horseNeck',   parent: 'horse',     x: 0, y: 0.506 * 1.52, z:  0.292 * 1.38 },
    { name: 'horseHead',   parent: 'horseNeck', x: 0, y: (0.552 - 0.506) * 1.52, z: (0.352 - 0.292) * 1.38 },
    { name: 'horseTail',   parent: 'horse',     x: 0, y: 0.378 * 1.52, z: -0.166 * 1.38 },
    { name: 'horseEarL',   parent: 'horseHead', x: -0.020 * 1.22, y: (0.582 - 0.552) * 1.52, z: (0.344 - 0.352) * 1.38 },
    { name: 'horseEarR',   parent: 'horseHead', x:  0.020 * 1.22, y: (0.582 - 0.552) * 1.52, z: (0.344 - 0.352) * 1.38 },
    // #86 C：缰绳 ×2（补建几何挂骑手双手；相对 hand 的偏移）
    { name: 'reinL',       parent: 'handL', x: -0.001, y: -0.007, z: 0.202 },
    { name: 'reinR',       parent: 'handR', x:  0.001, y: -0.007, z: 0.202 },
  ],
  R: [
    // 🔴 #105：第一匹马站位 dx=-0.155/dz=+0.58（SPECS.R.horses[0]，几何装配时 g.translate 加的），
    //    旧 rest 没带这俩偏移 ⇒ 枢轴离自身几何 0.583wu，0.5rad 摆腿放大到 137px（正常 83px）。
    //    与第二匹马（下方 horse2_*，dx=+0.155/dz=+0.58）同一口径：父 horse 在世界原点，直接写相对量。
    { name: 'horseForeL',  parent: 18, x: -0.062 * 1.22 - 0.155, y: 0.479, z:  0.152 * 1.38 + 0.58 },
    { name: 'horseForeR',  parent: 18, x:  0.062 * 1.22 - 0.155, y: 0.479, z:  0.152 * 1.38 + 0.58 },
    { name: 'horseHindL',  parent: 18, x: -0.062 * 1.22 - 0.155, y: 0.479, z: -0.137 * 1.38 + 0.58 },
    { name: 'horseHindR',  parent: 18, x:  0.062 * 1.22 - 0.155, y: 0.479, z: -0.137 * 1.38 + 0.58 },
    { name: 'wheelL',      parent: 0,  x: -0.335, y: 0.180, z: -0.09 },
    { name: 'wheelR',      parent: 0,  x:  0.335, y: 0.180, z: -0.09 },
    // 第一匹马的头颈尾耳（dx=-0.155/dz=+0.58）—— 父骨 horse 带站位偏移，子骨 head/ear 保持相对量
    { name: 'horseNeck',   parent: 'horse',     x: -0.155, y: 0.506 * 1.52, z:  0.292 * 1.38 + 0.58 },
    { name: 'horseHead',   parent: 'horseNeck', x: 0, y: (0.552 - 0.506) * 1.52, z: (0.352 - 0.292) * 1.38 },
    { name: 'horseTail',   parent: 'horse',     x: -0.155, y: 0.378 * 1.52, z: -0.166 * 1.38 + 0.58 },
    { name: 'horseEarL',   parent: 'horseHead', x: -0.020 * 1.22, y: (0.582 - 0.552) * 1.52, z: (0.344 - 0.352) * 1.38 },
    { name: 'horseEarR',   parent: 'horseHead', x:  0.020 * 1.22, y: (0.582 - 0.552) * 1.52, z: (0.344 - 0.352) * 1.38 },
    // 第二匹马独立 9 骨（dx=+0.155）：几何装配时整体 translate(h.dx,0,h.dz)，
    //   枢轴须带同一 dx/dz 才落在自身几何 bbox 内（父 horse 在世界原点，故此处即为相对量）。
    { name: 'horse2ForeL',  parent: 'horse',      x: -0.062 * 1.22 + 0.155, y: 0.479, z:  0.152 * 1.38 + 0.58 },
    { name: 'horse2ForeR',  parent: 'horse',      x:  0.062 * 1.22 + 0.155, y: 0.479, z:  0.152 * 1.38 + 0.58 },
    { name: 'horse2HindL',  parent: 'horse',      x: -0.062 * 1.22 + 0.155, y: 0.479, z: -0.137 * 1.38 + 0.58 },
    { name: 'horse2HindR',  parent: 'horse',      x:  0.062 * 1.22 + 0.155, y: 0.479, z: -0.137 * 1.38 + 0.58 },
    { name: 'horse2Neck',   parent: 'horse',      x: 0.155, y: 0.506 * 1.52, z:  0.292 * 1.38 + 0.58 },
    { name: 'horse2Head',   parent: 'horse2Neck', x: 0, y: (0.552 - 0.506) * 1.52, z: (0.352 - 0.292) * 1.38 },
    { name: 'horse2Tail',   parent: 'horse',      x: 0.155, y: 0.378 * 1.52, z: -0.166 * 1.38 + 0.58 },
    { name: 'horse2EarL',   parent: 'horse2Head', x: -0.020 * 1.22, y: (0.582 - 0.552) * 1.52, z: (0.344 - 0.352) * 1.38 },
    { name: 'horse2EarR',   parent: 'horse2Head', x:  0.020 * 1.22, y: (0.582 - 0.552) * 1.52, z: (0.344 - 0.352) * 1.38 },
    // 三员独立骨链（御手/弓手/持戈），站位同 SPECS.R.figures；figLift 已含在 y 偏移里
    // dy 不烘进 rest（bind 会冻结为中性）；figLift 在 bind 后按 crewN_hips 逐根施加。
    ...crewChain(1, 0,     0.02),
    ...crewChain(2, -0.16, -0.22),
    ...crewChain(3, 0.16,  -0.22),
  ],
  C: [
    { name: 'throwArm',    parent: 0,  x: 0, y: 0.520, z: -0.19 },
    { name: 'cart',        parent: 0,  x: 0, y: 0.100, z: -0.19 },
    { name: 'cannonWheelL',parent: 0,  x: -0.235, y: 0.078, z: -0.19 },
    { name: 'cannonWheelR',parent: 0,  x:  0.235, y: 0.078, z: -0.19 },
    // #86 C：配重骨（补建几何挂抛臂短端）；双卒各骨链随后
    // 配重相对抛臂：世界 y0.405/z−0.110 − 抛臂 y0.520/z−0.19 ⇒ (0,−0.115,+0.080)
    { name: 'counterweight', parent: 'throwArm', x: 0, y: -0.115, z: 0.080 },
    // 双卒独立骨链（错相推车）；站位同 SPECS.C.figures
    ...crewChain(1, -0.17, 0.18),
    ...crewChain(2,  0.17, 0.18),
  ],
  K: [
    // 🔴 #109：席位可消隐骨（父 root、leaf、rest 原点）。席位几何改绑此骨，
    //    用**原地等比缩放**实现"消隐/出现"（不平移 ⇒ 满足 D-Z2 禁移辇）。
    { name: 'seat',        parent: 0,  x: 0, y: 0, z: 0 },
    // 🔴 #140：底座消隐骨（父 root、leaf、rest 原点）。台面 2 件 + 旗座 1 件绑此骨，
    //    `applySeatVisibility` 与 seat 同步缩放 ⇒ 席位整体消失。A5 支撑载体口径
    //    （root→root|seatBase）由 QA 另派同步；v=1 时台面/SUPPORT_Y 语义逐位不变。
    { name: 'seatBase',    parent: 0,  x: 0, y: 0, z: 0 },
    { name: 'banner',      parent: 0,  x: 0.300, y: 0.940, z: -0.290 },
    // #86 B：缨冠骨（现有 plume 几何改绑）；席位/扶手仍 root 静止（D-Z2）
    // rest 相对父骨：head 世界 y0.550 ⇒ crown y0.726-0.550=0.176；chest 0.418 ⇒ capeHem 0.420-0.418=0.002
    { name: 'crown',       parent: 'head', x: 0, y: 0.176, z: 0 },
    // 🔴 #102：K figures[0].dz 只加在几何上（figure 循环 g.translate），父骨链没有；
    //    human-parent 骨的 rest z 必须把该偏移算进去（真 three 实测口径，勿凭直觉改）。
    { name: 'capeHem',     parent: 'chest', x: 0, y: 0.002, z: -0.0410 },
    // 佩剑是 ACC_K_Sword 腰挂、不占手（62 §U-4/§330/§350/§X-11 更正 v1.0 拔剑误写）：
    // 父骨从 handR 改 hips，枢轴落在鞘口；z 补 figure dz（几何有、父骨链无，同 capeHem 口径）。
    { name: 'sword',       parent: 'hips', x: K_SWORD_MOUTH.x, y: K_SWORD_MOUTH.y - (BONES_COMMON[1]?.y ?? 0.300),
      z: K_SWORD_MOUTH.z + K_FIGURE_DZ },
    // 🔴 #140：两名召唤侍卫的独立人形骨链（各 17 骨，站位偏移只加链根 hips）。
    //    站 K 两侧：dx=±0.28、dz=+0.02（与 K 本尊 dz=0.02 同排）；y=0 地面站位。
    ...crewChain(1, -0.28, 0.02, 0, 'guard'),
    ...crewChain(2,  0.28, 0.02, 0, 'guard'),
  ],
  P: [], A: [],
  B: [
    // #86 B：袍摆真骨（现有钟形摆/摆缘改绑；hem 别名升级为真骨，反别名伪装）
    // 相对父骨：hips 世界 y0.300 ⇒ 摆缘 y0.098-0.300=-0.202（几何在 y0.098）
    { name: 'hemReal',     parent: 'hips', x: 0, y: -0.202, z: 0 },
    // 广袖：挂 armL/armR 的肩点（父骨已是肩，局部偏移≈0），袖几何中心 y0.380 vs 肩0.448 ⇒ -0.068
    { name: 'sleeveL',     parent: 'armL', x: 0, y: -0.068, z: 0 },
    { name: 'sleeveR',     parent: 'armR', x: 0, y: -0.068, z: 0 },
    // 🔴 #140：B 召唤陨石骨（父 root）。动作侧直接写 position.y（起始→0.05）与 rotation（翻滚）；
    //    parent=root ⇒ 不随 B 人形骨链动，独立砸落。
    //    ⚠️ rest 取 y=1.78 而非设计稿 2.20：G4 整体高度硬上限 1.95（procRig.mjs:130），
    //    2.20 会令总高 2.309 越界；1.78 + 主岩 r0.13 ⇒ 顶 1.91 < 1.95，仍是从高空砸落。
    //    若要 2.20 起始高度须 QA 放宽 G4 的 B 档 —— 我不擅自改门禁。
    { name: 'meteor',      parent: 0,  x: 0, y: 1.78, z: 0.10 },
  ],
};

/**
 * #86 B：给第 n 名载员生成完整人形骨链（0–17，不含 root/horse），骨名加 `crewN_` 前缀。
 * rest = 共享骨 + 站位偏移（dx,dz），父骨同名前缀（字符串父，构建时解析）。
 * 这样每员的头/躯干/双臂/双腿各自独立，真"三人分工 / 两卒错相"，非别名伪装。
 */
function crewChain(n: number, dx: number, dz: number, dy = 0, prefix = 'crew'): BoneDef[] {
  return BONES_COMMON.slice(1, 18).map((b) => {
    // 🔴 #93 退回修复：站位偏移只能加在**链根 hips(parent=0)** 一次。
    //    旧写法给每根骨的 local x/z 都加 dx/dz ⇒ 沿 hips→chest→neck→head 累加 4 倍
    //    （C 第一卒 head 枢轴世界 −0.68/−0.72，离真顶点 1wu，转 0.5rad 位移 148px）。
    //    子骨保持共享骨的**相对**位移，世界站位由 hips 一处带过去。
    // 🔴 #140：prefix 参数让侍卫复用同一链机制但骨名独立（guard1_*/guard2_*）。
    const isChainRoot = typeof b.parent === 'number' && b.parent === 0;
    return {
      name: prefix + n + '_' + b.name,
      parent: typeof b.parent === 'number' && b.parent >= 1
        ? prefix + n + '_' + (BONES_COMMON[b.parent]?.name || 'hips')
        : 0, // 原 parent=hips(1) 的骨挂本员 hips；root 挂 0
      x: b.x + (isChainRoot ? dx : 0),
      y: b.y + (isChainRoot ? dy : 0),
      z: b.z + (isChainRoot ? dz : 0),
    };
  });
}

/** 逐型骨架表：0–18 共享 + 本型 extra；P/A/B 无 extra ⇒ 不被 R/C 的加骨抬高骨数。 */
const BONES_BY_TYPE: Record<string, BoneDef[]> = (() => {
  const out: Record<string, BoneDef[]> = {};
  for (const t of Object.keys(BONES_EXTRA)) {
    const raw = [...BONES_COMMON, ...(BONES_EXTRA[t] || [])];
    // 先把字符串父骨名解析为本型索引（dense 0..n-1）；数字父保持原样。
    const idx: Record<string, number> = {};
    raw.forEach((b, i) => { idx[b.name] = i; });
    out[t] = raw.map((b) => {
      if (typeof b.parent === 'string') {
        const p = idx[b.parent];
        if (p === undefined) throw new Error('procRig: ' + t + ' 骨 ' + b.name + ' 的父骨 ' + b.parent + ' 未在本型骨架表');
        return { ...b, parent: p };
      }
      return b;
    });
  }
  return out;
})();
const BONE_INDEX_BY_TYPE: Record<string, Record<string, number>> = (() => {
  const out: Record<string, Record<string, number>> = {};
  for (const t of Object.keys(BONES_BY_TYPE)) {
    const m: Record<string, number> = {};
    (BONES_BY_TYPE[t] || []).forEach((b, i) => { m[b.name] = i; });
    out[t] = m;
  }
  return out;
})();

// ---------------------------------------------------------------------------
// 调色板（每构件一个基色，最终被 AO 乘暗）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 色彩：sRGB → linear（P4-PROC-02 · 修「发白发花」的另一半根因）
// ---------------------------------------------------------------------------

/**
 * 🔴 双伽马修正
 * 色表按美术习惯写成 **sRGB**（`#8d7440` 这种），但 `vertexColors` 走**线性空间**。
 * 旧实现把 sRGB 直接当 linear 用、且把 AO 因子乘在 sRGB 上 ⇒ 双重伽马 ⇒ 发白发花。
 * 正确：`vColor_linear = srgbToLinear(sRGB) × AO(normal)`，**AO 乘在线性空间**。
 * 改后颜色会**变暗/变实** —— 这是修正，不是回归。
 *
 * 逃生舱：`?nosrgb=1` 可临时恢复旧的「双伽马」行为，仅用于修前/修后对比取证。
 */
const SRGB_FIX: boolean = (() => {
  try { return !/[?&]nosrgb=1\b/.test(window.location.search); } catch (e) { return true; }
})();

/** sRGB 分量 → linear（IEC 61966-2-1，与 three.js 内部同式）。 */
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** `#rrggbb` → sRGB 0..1 三元组。 */
function hexToRgb(hex: string): number[] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

interface Palette {
  skin: number[]; leather: number[]; bronze: number[]; bronzeDark: number[];
  cloth: number[]; clothDeep: number[]; clothLight: number[];
  wood: number[]; steel: number[]; dark: number[];
  /** B 官服专用（唯一浅色块，L*≥80）；黑方仍禁红 */
  robe: number[]; robeDeep: number[];
}

/**
 * 阵营色表（`docs/fight/69-...md §9`）。**全部为 sRGB**，由 `push()` 统一转 linear。
 *
 * K 现按阵营拆分（用户新决定，覆盖旧「K 不入阵营」方案）：旧方案让两方共用一套皇家色，
 * 只靠帅旗/底座区分，结果帅与将本体看起来一模一样；用户要求阵营色彻底分明，
 * 故帅取赤金、将取玄银，'k' 仅留作共用底本参照，实际取色走 'kr'/'kb'。
 * 黑方禁红（`60` N 行 / A 行）：黑方不得出现朱红，副色一律冷银/暗铜。
 */
const PALETTES: Record<'r' | 'b' | 'k' | 'kr' | 'kb', Palette> = {
  // —— 红方 ——
  r: {
    bronze: hexToRgb('#8d7440'),      // 甲片主
    bronzeDark: hexToRgb('#6d5830'),  // 甲片暗（排间交替）
    cloth: hexToRgb('#8c1c1c'),       // 布/巾帻
    clothDeep: hexToRgb('#5e1212'),   // 布暗
    clothLight: hexToRgb('#d9432c'),  // 缨饰
    leather: hexToRgb('#7a4a28'),     // 皮革
    wood: hexToRgb('#a8321f'),        // 木构
    steel: hexToRgb('#b9b3a0'),       // 兵刃（共用）
    skin: hexToRgb('#c6a481'),        // 肤色
    dark: hexToRgb('#1a1410'),
    robe: hexToRgb('#ded0b4'),      // B 浅麻色（全盘唯一浅色块）
    robeDeep: hexToRgb('#b8a888'),
  },
  // —— 黑方（禁红：副色一律冷银/暗铜）——
  b: {
    bronze: hexToRgb('#767d88'),      // 甲片主（冷银灰）
    bronzeDark: hexToRgb('#565d68'),  // 甲片暗
    cloth: hexToRgb('#1a1a1f'),       // 布/巾帻（近黑）
    clothDeep: hexToRgb('#101014'),
    clothLight: hexToRgb('#9aa3ae'),  // 🔴 缨饰改冷银（原本会是朱红 = 阵营泄漏）
    leather: hexToRgb('#3b3129'),
    wood: hexToRgb('#5c636d'),
    steel: hexToRgb('#b9b3a0'),
    skin: hexToRgb('#b39572'),
    dark: hexToRgb('#0c0c0f'),
    robe: hexToRgb('#c8cdd4'),      // B 黑方浅灰（冷调，禁红）
    robeDeep: hexToRgb('#9aa3ae'),
  },
  // —— K 将/帅：共用皇家底本（袀玄 + 纁 + 错金），仅作参照，不再直接取用 ——
  k: {
    bronze: hexToRgb('#C9A34A'),      // 错金
    bronzeDark: hexToRgb('#9a7a30'),
    cloth: hexToRgb('#2B1E26'),       // 袀玄
    clothDeep: hexToRgb('#1a1218'),
    clothLight: hexToRgb('#C07040'),  // 纁
    leather: hexToRgb('#5a3f2a'),
    wood: hexToRgb('#7a4a28'),
    steel: hexToRgb('#b9b3a0'),
    skin: hexToRgb('#c6a481'),
    dark: hexToRgb('#120c10'),
    robe: hexToRgb('#ded0b4'),
    robeDeep: hexToRgb('#b8a888'),
  },
  // —— K 帅（红方）：皇家底本 + 赤金/纁暖调，保持 L3 皇家身份 ——
  kr: {
    bronze: hexToRgb('#C9A34A'),      // 错金
    bronzeDark: hexToRgb('#9a7a30'),
    cloth: hexToRgb('#2B1E26'),       // 袀玄
    clothDeep: hexToRgb('#1a1218'),
    clothLight: hexToRgb('#C07040'),  // 纁
    leather: hexToRgb('#5a3f2a'),
    wood: hexToRgb('#7a4a28'),
    steel: hexToRgb('#b9b3a0'),
    skin: hexToRgb('#c6a481'),
    dark: hexToRgb('#120c10'),
    robe: hexToRgb('#ded0b4'),
    robeDeep: hexToRgb('#b8a888'),
  },
  // —— K 将（黑方）：同皇家底本，金属/木/袍改冷银，禁红 ——
  kb: {
    bronze: hexToRgb('#9aa3ae'),      // 冷银替代错金
    bronzeDark: hexToRgb('#6b7280'),
    cloth: hexToRgb('#2B1E26'),       // 袀玄（保留皇家身份）
    clothDeep: hexToRgb('#1a1218'),
    clothLight: hexToRgb('#9aa3ae'),
    leather: hexToRgb('#3b3129'),
    wood: hexToRgb('#5c636d'),
    steel: hexToRgb('#b9b3a0'),
    skin: hexToRgb('#b39572'),
    dark: hexToRgb('#0c0c0f'),
    robe: hexToRgb('#c8cdd4'),
    robeDeep: hexToRgb('#9aa3ae'),
  },
};


/**
 * 七类规格表（`docs/fight/69` §9/§10）。**本批只做人形部分**：
 * 器械（砲架/车架/席位/帅旗）与马另案，C/R 只建操作兵人形。
 * ⚠️ A 不比 P 高（共用骨坐标，靠殳顶撑剪影）—— 保留。
 * 🔴 2026-12-02：旧「殳竖贴手、无真双手合握（刚性单骨所限），已获批准不再投入」**已被用户撤销**。
 *    A 双手挥殳由 advisor.ts 的 armL/forearmL 姿态实现（零新增骨），真实 three 实测左手到杆轴 0.021。
 */
/**
 * 甲胄四级（`60 §4.5.2` / `95 §2-A7`）：**主旨要求，不是预算账**。
 * 级别由「多了一件 / 换了一件」承载；下面的 `ARMOR_KITS` 是唯一件差真相源，
 * 不再让 `robe/collar/studs` 这些布尔开关散在 `SPECS` 里各说各话。
 */
export type ArmorLevel = 'L1' | 'L2' | 'L3' | 'robe';

export interface ArmorKit {
  /** 甲身横排（L1/L2/L3 共有；B 官服为 0） */
  torsoPlate: 0 | 1;
  /** 塔形甲裙（K 坐姿用短裙，仍是同一"件"） */
  skirtPlate: 0 | 1;
  /** 披膊件：none / 覆瓦 / 加大（A-3③ 的"披膊"是 L3 继承的第三符号） */
  pauldron: 'none' | 'scaled' | 'enlarged';
  /** 盆领（A-2① / A-3⑤ 继承件） */
  collar: 0 | 1;
  /** 小腿：trim = 薄饰片（L1），greave = 甲胫（L2 身份件） */
  shin: 'none' | 'trim' | 'greave';
  studs: 0 | 1;
  /** 肩翘（A-3③ 主符号，仅 L3 多这一件） */
  shoulderCrest: 0 | 1;
  /** 鱼鳞甲带（A-3①）；现行几何仍以横排胸甲承载，见 check 报告未达成项 */
  scaleRows: 0 | 1;
  /** 文官官服：钟形摆 + 大带 + 绶，不是甲 */
  robe: 0 | 1;
}

export const ARMOR_KITS: Record<ArmorLevel, ArmorKit> = {
  L1:   { torsoPlate: 1, skirtPlate: 1, pauldron: 'scaled',   collar: 0, shin: 'trim',   studs: 1, shoulderCrest: 0, scaleRows: 0, robe: 0 },
  L2:   { torsoPlate: 1, skirtPlate: 1, pauldron: 'enlarged', collar: 1, shin: 'greave', studs: 1, shoulderCrest: 0, scaleRows: 0, robe: 0 },
  L3:   { torsoPlate: 1, skirtPlate: 1, pauldron: 'enlarged', collar: 1, shin: 'greave', studs: 1, shoulderCrest: 1, scaleRows: 0, robe: 0 },
  robe: { torsoPlate: 0, skirtPlate: 0, pauldron: 'none',     collar: 0, shin: 'none',   studs: 0, shoulderCrest: 0, scaleRows: 0, robe: 1 },
};

/** 一级映射：七型（含 R 三员共用的 L1 底）→ 四级。`60 §4.5.2` / `95 §2-A7`。 */
export const ARMOR_LEVEL_BY_TYPE: Record<string, ArmorLevel> = {
  P: 'L1', C: 'L1', N: 'L1', R: 'L1', A: 'L2', K: 'L3', B: 'robe',
};

/** 构建期语义标：甲片类 tag 参与"件差"计数，服饰类不参与。 */
export const ARMOR_TAGS = {
  plate: 'armorPlate', skirt: 'armorSkirt', pauldron: 'pauldron', collar: 'collar',
  greave: 'greave', shinTrim: 'shinTrim', stud: 'stud', crest: 'shoulderCrest',
  neckGuard: 'neckGuard', robe: 'robeGarment', light: 'lightTunic',
} as const;

export const ARMOR_PLATE_TAGS: readonly string[] = [
  ARMOR_TAGS.plate, ARMOR_TAGS.skirt, ARMOR_TAGS.pauldron, ARMOR_TAGS.collar,
  ARMOR_TAGS.greave, ARMOR_TAGS.shinTrim, ARMOR_TAGS.stud, ARMOR_TAGS.crest, ARMOR_TAGS.neckGuard,
];

/** R 车左弓手轻装（无甲片）；三人其余构件仍同一套 L1 底（`60 §2.10 R 弓手行`）。 */
export const ARMOR_UNARMORED_ROLES: readonly string[] = ['bow'];

export function armorLevelOf(type: string): ArmorLevel { return ARMOR_LEVEL_BY_TYPE[type] || 'L1'; }

interface ProcSpec {
  armorLevel: ArmorLevel;  // 四级件差真相源（见上）
  rows: number;        // 甲身横排数：L1/L2/L3 的**数值**差异，不是等级件差
  pauldron: number;    // 披膊缩放：现行造型参数，件是否存在由 KIT.pauldron 决定
  shinH: number;       // 胫片单段高：trim/greave 由 KIT.shin 决定
  weapon: "ge" | "shu" | null;  // 戈（斜拄）/ 殳（竖持）/ 无
  shield: boolean;
  crown: "board" | "plume" | null; // board=B 板冠；plume=K 冠缨
  ride?: boolean;      // N 骑姿（髋外展 35°）
  /** 人形复制位（多兵棋子：C 2 人 / R 3 人）。缺省 1 人@原点。 */
  figures?: Array<{ dx: number; dy?: number; dz: number; role?: string }>;
  /** 马匹位（N 1 匹 / R 2 匹）。缺省无马。 */
  horses?: Array<{ dx: number; dz: number }>;
  /** K 席位（座屏 + 两翼 + 前栏） */
  dais?: boolean;
  /** K 帅旗（杆 + 面 + 座） */
  banner?: boolean;
  /** K 坐姿（大腿前抬、小腿垂下） */
  sit?: boolean;
  /** C 抛石车（底盘 + A 架 + 抛臂 + 石兜），绑 root */
  catapult?: boolean;
  /** R 车架（车厢 + 双轮 + 辕衡 + 旆），绑 root */
  chariot?: boolean;
  /**
   * 人形整体抬升（R 战车：载员立在车舆地板上）。
   * 🔴 实现位置：`mesh.bind()` **之后**把 `hips` 骨 position.y 加此值。
   *    刚性单骨蒙皮下，bind 已冻结 boneInverse ⇒ 事后移骨 = 整条骨链（含髋/胸/腿/臂/头/殳）
   *    连几何一起上移，且**关节枢轴同步上移**。若改成给每构件加 dy，
   *    关节仍在原高度 ⇒ 摆腿会绕空中一点旋转（N 的 rider 就是这个旧写法，已登记）。
   */
  figLift?: number;
  /**
   * 车战编成（仅 R）：三名载员各持其械。
   * `figures[].role` 取 `'drive'`（御手·执缰）/ `'bow'`（车左·弓手）/ `'ge'`（车右·持戈）。
   * 装配时按 role 过滤构件 ⇒ 同一套人形骨架长出三种兵器，**骨一根不加**。
   * 依据：棋子代号表 R =「御手 + 车左弓手 + 车右持戈 + 车架 + 2 马」；此前三人一律持戈
   * 是**装配遗漏**（所有构件被 `figures` 循环整份复制），不是设计取舍。
   */
  crewRoles?: boolean;
  /**
   * 车战每角色的手臂姿态：绕**肩点**把臂与所持器械的几何一起转（骨保持 0 ⇒ 动画仍可用）。
   * 元组 = [rotateX, rotateY, rotateZ]。
   * 🔴 为什么必须烘焙几何：三名载员共用同一套骨，转骨会让三个人一起动。
   */
  crewPose?: Record<string, {
    armR?: [number, number, number]; armL?: [number, number, number];
    /**
     * 🔴 P4-MOTION-09：**肘**（绕肘点，在肩旋转之后施加）。
     *   三个人共用一套骨 ⇒ 和肩一样只能烘焙几何。
     *   没有它，弓手的拉弦臂只能直挺挺横在脸前（L3 报「右臂遮挡头部」）。
     */
    foreR?: [number, number, number]; foreL?: [number, number, number];
    /**
     * 🔴 P4-PROC-IK：**解剖锚点**（推荐写法，优先于手填 arm / fore 欧拉角）。
     *   `palm`  = 掌心落点（人物系：+x 右 / +y 上 / +z 前）
     *   `elbow` = 肘的朝向偏好（从肩指向肘的方向，可只给大致方向）
     *   给了它就自动反解出 arm / fore，不再需要人肉猜欧拉角的正负。
     */
    ikL?: { palm: [number, number, number]; elbow?: [number, number, number] };
    ikR?: { palm: [number, number, number]; elbow?: [number, number, number] };
    /** 右手器械绕**手心**再转一次（aim），把戈指向目标方向 */
    wpnR?: [number, number, number];
    /** 左手器械（弓）绕手心再转一次 */
    wpnL?: [number, number, number];
    /**
     * 躬身：绕**髋点**把上身（chest/head/arm/spear）整体前倾。
     * 只倾上身、不动腿 ⇒ 读作「屈膝下蹲、上身前倾的发力预备」。
     * 放在手臂与瞄准之后，整段上身（含器械）一起转 ⇒ 手与器械的相对关系不变。
     */
    lean?: number;
    /** 昂首：把「头」绕颈根再抬起来（抵消 lean、并多抬一点） */
    headUp?: number;
    /**
     * 🔴 P4-MOTION-09：**转头**（绕颈柱竖直轴，弧度）。
     *   L3 报「脸部朝向不对」——此前只有 headUp（俯仰），没有偏航，脸永远朝件坐标系正前，
     *   而弓手是侧身 66° 瞄右前的，于是「弓朝右前、脸朝正前」。正负号：正 = 向左转。
     */
    headYaw?: number;
    /**
     * 🔴 P4-MOTION-15：**握点上移**（沿杆的静息轴 +y 平移，世界单位）。
     *   让车战右手握到杆更靠上处 ⇒ 掌心以下的杆变短 ⇒ **杆尾抬高**，
     *   而**杆的角度与整件宽度都不变**（G4 不越界，P/A/N 的统一杆也不用改）。
     */
    weaponY?: number;
    /**
     * 前弓步：[大腿角, 小腿角]（弧度，绕髋 / 绕膝）。
     * 骨是共用的 ⇒ 只能烘焙几何：小腿先绕自己的膝点转 b，再与大腿一起绕髋转 a。
     * ⚠️ 小腿角**必须 ≥ 0**：负值是膝反弓（L3 报「双腿出现反弓」）。
     *    足会自动补 `踝 = −(大腿+小腿)` 保持鞋底平（P4-MOTION-07）。
     */
    legs?: { L?: [number, number]; R?: [number, number] };
    /** 侧身：整员绕 Y 轴（件坐标系原点）转，用于弓手「左肩朝目标」的站姿 */
    yaw?: number;
  }>;
  /**
   * 器械横向偏移（把杆件挪进手心）。
   * 缺省 0 = 沿用 x 0.150 的历史位置，**不动已 L3 通过的 P/A**；仅 R 用 −0.032。
   */
  weaponDx?: number;
  /**
   * 供械的前倾角（绕握点在 YZ 平面 rotateX，rad）。0 = 沿用竖持/斜拄。
   * N 骑兵用 1.90（≈109°）⇒ 戈头朝**斜下向前**，与步卒的竖持/斜拄区分开。
   */
  weaponTilt?: number;
  /**
   * 供械侧倾（绕握点 rotateZ，rad）。缺省 −0.32 = P/A 的斜拄。
   * R 车右必须取 0：侧倾会把戈梢推到 x 0.348，而侧栏板占 0.298–0.330 ⇒ 杆穿过栏板。
   */
  weaponLean?: number;
  /**
   * 护项（甲类专用）：在甲顶 ↔ 披膊下缘之间补一圈颈甲。
   * 3 排甲的棋子（N/C）甲顶只到 0.4045，比 4 排甲低 3cm，颈柱整段裸露 ⇒ 目检报「脖子太长」。
   * 该件把视觉颈长从 7.6cm 压到 4.5cm，同时把披膊与甲身接上（否则披膊悬在甲顶上方）。
   */
  neckGuard?: boolean;
  /**
   * 载员蒙皮后的**最低点**应贴合的支撑面高度（A5②/A8 用）。
   * R = 舆底板顶 0.225；K = 脚踏顶 0.199（坐姿，脚踩脚踏）。N 骑在马上，不设。
   * 缺省回落 figLift —— 但那只在站立于平台时巧合成立，坐姿必须显式给。
   */
  supportY?: number;
  /**
   * 人形整体缩放（K 将/帅专用）：几何与骨位**同乘**该系数 ⇒ 姿势保持一致、枢轴不跑。
   * 只放几何不放骨 = dy 那个坑；只放骨不放几何 = 反过来的坑。两者必须同乘。
   * 马骨不参与缩放（马不随人变大）。
   */
  figureScale?: number;
}

const SPECS: Record<string, ProcSpec> = {
  P: { armorLevel: 'L1', rows: 4, pauldron: 1.00, shinH: 0.030, weapon: "ge",  shield: true,  crown: null },
  A: { armorLevel: 'L2', rows: 5, pauldron: 1.28, shinH: 0.058, weapon: "shu", shield: false, crown: null },
  B: { armorLevel: 'robe', rows: 0, pauldron: 0, shinH: 0, weapon: null, shield: false, crown: "board" },
  // N 骑兵：甲 3 排（轻装）+ **披膊补回**（此前 pauldron 0 ⇒ 肩线与 P/A/R 的甲士完全不同）
  // + 护项补「甲顶 0.4045 ↔ 披膊下缘 0.403」的裸露段 + 戈前倾 1.90 斜下向前。
  // 🔴 `dy 0.235` 改 `figLift 0.235`：旧写法把几何抬了、骨没抬 ⇒ 摆腿绕空中一点转（本轮修）。
  N: { armorLevel: 'L1', rows: 3, pauldron: 1.00, shinH: 0.034, weapon: "ge", shield: false, crown: null,
       neckGuard: true, weaponTilt: 1.90, ride: true,
       figures: [{ dx: 0, dz: -0.06 }], horses: [{ dx: 0, dz: 0 }], figLift: 0.400 },
  C: { armorLevel: 'L1', rows: 3, pauldron: 0.95, shinH: 0.034, weapon: null, shield: false, crown: null,
       neckGuard: true,
       figures: [{ dx: -0.17, dz: 0.18 }, { dx: 0.17, dz: 0.18 }], catapult: true },
  // R 战车：御手居中执缰、车左弓手、车右持戈 —— **三人三械**（crewRoles）。
  // 站位 `dx ±0.16 dz −0.22`：不是随便取的 —— 弓手左手在 `dx−0.110`，弓面 x 再外扩 0.0075，
  // 合起来 −0.2775；侧栏板占 x −0.330…−0.298 ⇒ 留 0.020 净空，弓才不会穿进栏板。
  // （站 ±0.20 时弓心 −0.310 正好落在栏板里。）
  // 🔴 本轮改动（P4-PROC-CREW）：① 三角色分械（此前三人一律持戈）；② weaponDx −0.032 把杆挪进手心。
  R: { armorLevel: 'L1', rows: 4, pauldron: 1.05, shinH: 0.036, weapon: "ge", shield: false, crown: null,
       figures: [{ dx: 0, dz: 0.02, role: 'drive' }, { dx: -0.16, dz: -0.22, role: 'bow' }, { dx: 0.16, dz: -0.22, role: 'ge' }],
       horses: [{ dx: -0.155, dz: 0.58 }, { dx: 0.155, dz: 0.58 }],
       chariot: true, figLift: 0.225, crewRoles: true, weaponLean: 0,
       // 车战姿态：戈兵双手前伸持戈（向左前）、弓手举弓瞄向右前、御手执缰
       crewPose: {
        /**
         * 戈兵（车右）· **警戒姿态**（P4-MOTION-10，L3：「头快转掉了」）。
         *
         * 🔴 设计依据＝关节生理活动范围，不再逐个"试出来"：
         *   肩 前屈 ≤75°／外展 ≤60°／后伸 ≤30°；肘 微曲 15–35°；颈 相对躯干 ≤30°；
         *   前弓步 前膝 30–45°、后膝 5–15°，两脚踩实。
         *   ⭐ P4-MOTION-11：按 L3 给的**兵马俑战车图**重设 —— 戈杆自腰侧**斜向外上约 40°**
         *      （实测 bbox 跨度 dx 0.285 / dy 0.279 ⇒ 仰角 37°），右臂前屈 74°、外展 29%（举杆于头侧），
         *      左手在腰际扶杆、肘 23°。
         *   实测：右肩 74°（rx −1.30）、右肘 8°、左肩 72°、左肘 23°、
         *        头相对躯干 **22.9°**（原 −1.10 rad = 63°，就是「头快转掉了」）、
         *        左手离躯干 42mm、前臂-躯干交叠 2.7e-5。
         * 迭代史（不要再往回退）：小腿角曾是 −0.10（反弓）；armL 曾是 [−1.80,0,−0.15]（手贴躯干 0mm）。
         */
        ge:    { armR: [-1.30, 0.10, 0.50], armL: [-0.58, 0, 0.78],
                 foreR: [0.34, 0, 0],
                 foreL: [0, 0, 0],
                 wpnR: [2.073, -0.448, -1.686], weaponY: 0.05,   // 仰角 22°、方位 59.3° 不变
                 lean: 0.22, headUp: 0.40, headYaw: 0.611,
                 legs: { R: [-0.35, 0.30], L: [0.25, 0.06] } },
        /**
         * 弓手（车左）· **警戒姿态**（P4-MOTION-27 起改用**解剖锚点反解**）。
         *
         * 🔴 为什么推倒重来：此前用 6 个手调欧拉角去命中「手要落在胸前」，
         *    L3 连续 4 轮反馈都是「内收了 / 上扬了 / 小臂向上弯举而不是向内收回」。
         *    根因是欧拉角与解剖方向多对一且耦合（rz 主要改高度、横向得靠 ry），
         *    手调等于每次重新猜方向。现在改成给**掌心落点 + 肘朝向**，角度由 armIK 反解。
         *
         * 姿态意图（按 L3 原话逐条对应）：
         *   ① 「左臂和身体形成近乎直线」⇒ 左臂伸展 98%、掌心在肩带高度且横向落在体侧之外；
         *      **肘沿肩→掌连线外展**（不再绕身前折过去 = 上一版"错位/内收"的根因）
         *   ② 「右手平放在胸前，不是举起」⇒ 右掌心 y 0.430（略低于左掌，同一水平带）、z 0.100
         *   ③ 「左手和右手形成直线」「与身体横向平行」⇒ 两掌 Δy 22mm / Δz 8mm
         *   ④ 「小臂向内收回而不是向上弯举」⇒ 右肘被约束在**体侧外、略低于肩**，
         *      前臂从肘向内(−x)收回到掌心 —— 折的方向是横向而不是向上
         *   ⑤ 「武器以双手为衔接点」⇒ 弓的瞄准/拉距由两掌心算出（armChain），自动跟随
         */
        bow:   { yaw: 0.785,
                 // 左手横向 −0.216 是 G4 总宽的边界值（再外扩 16mm 就会越过总宽 1.0）
                 ikL: { palm: [-0.2160, 0.4520, 0.1080], elbow: [-0.86, 0.06, 0.51] },
                 ikR: { palm: [0.0400, 0.4300, 0.1000], elbow: [0.86, 0.06, 0.51] },
                 headYaw: -0.41 },
         // 御手：双臂前伸执缰
         // 御手：**不转臂** —— 缰绳一端锚在衡上，臂一转就把缰甩飞（L3 报「缰绳飞了」）
         drive: {}
       } },
  // K 坐镇中军：坐姿 + 席位 + 帅旗（P4-PROC-KSEAT）。K 不入阵营 ⇒ 席位/帅旗两方共用同一套袈玄+纁+错金。
  K: { armorLevel: 'L3', rows: 6, pauldron: 1.35, shinH: 0.060, weapon: null, shield: false, crown: "plume",
       figures: [{ dx: 0, dz: K_FIGURE_DZ }], dais: true, banner: true, sit: true,
       figureScale: K_FIGURE_SCALE, supportY: 0.125 },
};

/** 取色表：K 按 side 分帅（赤金）/将（玄银），其余型按阵营取色。 */
function paletteFor(side: string, type: string): Palette {
  if (type === 'K') return side === 'b' ? PALETTES.kb : PALETTES.kr;
  return side === 'b' ? PALETTES.b : PALETTES.r;
}

// ---------------------------------------------------------------------------
// 累积器（直接写非索引三角形，避免 merge 开销）
// ---------------------------------------------------------------------------

interface Acc {
  pos: number[]; nrm: number[]; col: number[];
  bidx: number[];
  /** #86 阶段 A：本型骨名→索引（per-type）；push 用它写 skinIndex */
  bi: Record<string, number>;
  /** 每构件的 bbox + 所属骨（供 check:procrig 的几何断言用；不参与渲染） */
  parts: Array<{
    bone: string; x0: number; x1: number; y0: number; y1: number; z0: number; z1: number;
    /** 上 25% 顶点重心 z / 下 25% 顶点重心 z —— 供「肢体朝向」判据（A7） */
    zTop: number; zBot: number;
    /** 可选语义标（如 'neck'） */
    tag?: string;
    /** 多人型构件的员序 / 语义角色（bbox 断言用） */
    fig?: number; role?: string;
  }>;
}

function newAcc(bi: Record<string, number>): Acc { return { pos: [], nrm: [], col: [], bidx: [], bi, parts: [] }; }

/** 把一个 three 几何体（已变换）追加进累积器；刚性绑到单骨 + AO 烘进顶点色。 */
function push(acc: Acc, geo: THREE.BufferGeometry, bone: string, color: number[], aoShade = true, scale = 1, tag?: string) {
  let g = geo;
  if (g.index) g = g.toNonIndexed();
  const p = g.attributes.position;
  const n = g.attributes.normal;
  if (!n) { g.computeVertexNormals(); }
  const nn = g.attributes.normal;
  const bi = acc.bi[bone];
  if (bi === undefined) throw new Error('procRig: 未知骨 ' + bone + '（本型骨架表未声明）');
  // sRGB → linear（只转一次/构件）；AO 随后**在线性空间**相乘。
  const r0 = SRGB_FIX ? srgbToLinear(color[0] as number) : (color[0] as number);
  const g0 = SRGB_FIX ? srgbToLinear(color[1] as number) : (color[1] as number);
  const b0 = SRGB_FIX ? srgbToLinear(color[2] as number) : (color[2] as number);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < p.count; i++) {
    const px = p.getX(i) * scale, py = p.getY(i) * scale, pz = p.getZ(i) * scale;
    if (px < x0) x0 = px; if (px > x1) x1 = px;
    if (py < y0) y0 = py; if (py > y1) y1 = py;
    if (pz < z0) z0 = pz; if (pz > z1) z1 = pz;
    acc.pos.push(p.getX(i) * scale, p.getY(i) * scale, p.getZ(i) * scale);
    const nx = nn.getX(i), ny = nn.getY(i), nz = nn.getZ(i);
    acc.nrm.push(nx, ny, nz);
    const d = aoShade ? 0.74 + 0.26 * (ny * 0.5 + 0.5) : 1;
    acc.col.push(r0 * d, g0 * d, b0 * d);
    acc.bidx.push(bi);
  }
  // 上/下 25% 顶点的重心 z：用来判「肢体朝向」（A7 马颈必须上端朝前）。
  // 只用 bbox 判不出朝向 —— 颈朝前或朝后，两端的 bbox 都能和躯干/头接上，G1/G3 全绿。
  const yQ = (y1 - y0) * 0.25;
  let ztS = 0, ztN = 0, zbS = 0, zbN = 0;
  for (let i = 0; i < p.count; i++) {
    const py = p.getY(i) * scale, pz = p.getZ(i) * scale;
    if (py >= y1 - yQ) { ztS += pz; ztN++; }
    else if (py <= y0 + yQ) { zbS += pz; zbN++; }
  }
  acc.parts.push({
    bone, x0, x1, y0, y1, z0, z1,
    zTop: ztN ? ztS / ztN : z1, zBot: zbN ? zbS / zbN : z0, tag
  });
  if (geo !== g && g.dispose) g.dispose();
}

/**
 * 圆柱带。**默认 openEnded=false（封盖）**。
 *
 * 🔴 P4-PROC-03 教训：原默认值是 `true`（无盖空筒），且全部调用都吃默认值 ⇒
 *    颈/身甲/甲裙/护腿全是空管，从正上方能直接看进筒内（用户 L3 目检：
 *    「脖子和身体部分是漏的」）。现在**所有包身/包头的筒一律封盖**，
 *    仅盾面/甲钉这类本就该实心的薄片件显式传 `false`（同样封盖，无副作用）。
 *    封盖代价：每排 14 段 +28 tri、8 段 +16 tri，全件 1700→2260（+560）；P 实测 tri 以门禁输出为准。
 *    顶盖 AO 会偏亮（法线朝上 ⇒ 0.74+0.26*1=1.0），这是正确的，不做特殊处理。
 */
/**
 * 躯干压扁系数（P4-PROC-TORSO）。
 * 🔴 人不是圆柱：躯干**宽 > 厚**（肩宽:胸厚 ≈ 1 : 0.6~0.7）。
 *    正圆截面会让转体、侧倾、坐姿全部读成桶在转，直接影响下一阶段的动作设计。
 *    只压 z（前后），x（左右）不动 ⇒ 甲片排数、肩宽、剪影档的相对关系都不变。
 */
const TORSO_D = 0.68;
/** 把一件圆筒躯干压扁成椭圆（放在 translate 之后：z≠0 的件会顺带贴回扁面） */
function squashTorso(g: THREE.BufferGeometry) { g.scale(1, 1, TORSO_D); return g; }

function cyl(rTop: number, rBot: number, h: number, seg: number, openEnded = false) {
  return new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, openEnded);
}

/** 盒子。 */
function box(w: number, h: number, d: number) { return new THREE.BoxGeometry(w, h, d); }

/** 球（低模）。 */
function sph(r: number, w: number, h: number) { return new THREE.SphereGeometry(r, w, h); }

// ---------------------------------------------------------------------------
// 构件表：≈60 分件（对齐几猫 gull≈60 / hound≈85 的数量级）
// ---------------------------------------------------------------------------

/**
 * 构件定义：{ geo, bone, color, ao, transform }
 * transform = [tx,ty,tz, rx,ry,rz]（piece-local，y=0 为脚底）
 */
/** 单个手搓构件：几何 + 所属骨 + 基色 + 是否烘 AO + 可选角色标（车战分械用）。 */
type ProcPart = { geo: THREE.BufferGeometry; bone: string; color: number[]; ao?: boolean; role?: string; tag?: string };

/**
 * 🔴 P4-MOTION-26（L3：「弓弦和箭尾应当跟着右手走」）：
 *   这把「手臂链」抽成一个纯函数：给定肩角/肘角，返回**掌心世界坐标**与**手臂合成旋转**。
 *   掌心 = S + R_sh·[(E0−S) + R_f·(P0−E0)]  —— 共轭折肘的等价闭式（已数值验证与烘焙一致）。
 *   用途：弓的瞄准角与拉距**由两只手的掌心算出**，不再手工维护 wpnL / dDraw。
 */
function armChain(sx: number, arm: [number, number, number] | undefined, fore: [number, number, number] | undefined) {
  const S = new THREE.Vector3(sx * 0.098, 0.448, 0);
  const E0 = new THREE.Vector3(sx * 0.106, 0.3625, 0.002);
  const P0 = new THREE.Vector3(sx * 0.110, 0.286, 0.008);
  const R = (t?: [number, number, number]) => t
    ? new THREE.Matrix4().makeRotationZ(t[2])
      .multiply(new THREE.Matrix4().makeRotationY(t[1]))
      .multiply(new THREE.Matrix4().makeRotationX(t[0]))
    : new THREE.Matrix4();
  const Rsh = R(arm), Rf = R(fore);
  const off = E0.clone().sub(S).add(P0.clone().sub(E0).applyMatrix4(Rf));
  const palm = off.applyMatrix4(Rsh).add(S);
  /**
   * 🔴 P4-MOTION-28（代码层复核抓出）：`R` 必须是**烘焙几何真实承受的线性部分**。
   *   代入烘焙式：肩 q₁ = Rsh(q−S)+S；肘 q₂ = Rsh·Mf·(q−E0)+E
   *   ⇒ 线性部分 = **Rsh·Mf**（先折肘、后被肩整体带转）。
   *   原写法给的是 Mf·Rsh —— 两者只在 Mf≈I（手臂伸直）时近似相等，
   *   一旦折肘就相差一个交换子，于是 `aimM = Rd·R⁻¹` 反解不回去，
   *   弓/箭/弦整体朝错方向偏一点（L3：「弓的角度不符合物理拉伸」的一个隐性成因）。
   *   R 目前只有弓的 aim 在用（第 1724 行），改这里不影响掌心计算。
   */
  return { palm, R: Rsh.clone().multiply(Rf) };
}

/**
 * 🔴 P4-PROC-IK（P4-MOTION-27）：**手臂反解** —— 解剖锚点 → 欧拉角。
 *
 * 为什么必须有它（这是本轮返工的根因）：
 *   过去用手调 `armR:[a,b,c]` 去命中「手应该在胸前」这个**位置**要求。
 *   但欧拉角与解剖方向是多对一且互相耦合的（rz 主要改高度、横向要靠 ry），
 *   于是连续 4 轮 L3 反馈都是同一句：「内收了 / 上扬了 / 小臂往上弯举」。
 *   反解把关系倒过来：**输入掌心落点与肘的朝向，输出角度** —— 方向由坐标决定，不由我猜。
 *
 * 坐标系口径（全仓唯一）：+x = 人物**右侧**，+y = 上，+z = 正前。
 *   ⇒ 左臂在 −x（sx = −1）；「外展」＝ |x| 变大；「内收」＝ |x| 变小。
 *
 * 数学与烘焙**同源**（推导见下），所以解析结果与烘焙结果逐位一致：
 *   肩：      p → Rsh·(p−S) + S
 *   肘（共轭）：p → Rsh·Mf·Rsh⁻¹·(p−E) + E ，其中 E = Rsh·(E0−S)+S
 *   ⇒ 掌心    P0 → Rsh·[ Mf·(P0−E0) + (E0−S) ] + S
 *   第三行即 armChain()，两者是同一式子（已数值验证）。
 */
function rotBetween(a: THREE.Vector3, b: THREE.Vector3) {
  const u = a.clone().normalize(), v = b.clone().normalize();
  const d = THREE.MathUtils.clamp(u.dot(v), -1, 1);
  if (d > 0.9999995) return new THREE.Matrix4();
  if (d < -0.9999995) {                       // 反向：取任一垂直轴转 180°
    let ax = new THREE.Vector3(1, 0, 0).cross(u);
    if (ax.lengthSq() < 1e-8) ax = new THREE.Vector3(0, 1, 0).cross(u);
    return new THREE.Matrix4().makeRotationAxis(ax.normalize(), Math.PI);
  }
  const ax = new THREE.Vector3().crossVectors(u, v).normalize();
  return new THREE.Matrix4().makeRotationAxis(ax, Math.acos(d));
}
/** Matrix4 → [rx, ry, rz]，满足 Rz(rz)·Ry(ry)·Rx(rx) === M（Euler order 'ZYX'） */
function eulerZYX(M: THREE.Matrix4): [number, number, number] {
  const e = M.elements;                       // column-major：e[col*4+row]
  const ry = Math.asin(THREE.MathUtils.clamp(-e[2]!, -1, 1));
  return [Math.atan2(e[6]!, e[10]!), ry, Math.atan2(e[1]!, e[0]!)];
}
/**
 * @param sx        −1 = 左臂，+1 = 右臂
 * @param palmT     掌心落点（人物系，镜像前的原始坐标）
 * @param elbowHint 肘的**方向**偏好（从肩指向肘的单位向量）。省略 = 沿掌心方向伸直。
 * @returns arm/fore 欧拉角 + 实际掌心/肘位置（供门禁读数，避免二次测量口径不一致）
 */
function armIK(sx: number, palmT: [number, number, number], elbowHint?: [number, number, number]) {
  const S = new THREE.Vector3(sx * 0.098, 0.448, 0);
  const E0 = new THREE.Vector3(sx * 0.106, 0.3625, 0.002);
  const P0 = new THREE.Vector3(sx * 0.110, 0.286, 0.008);
  const LE = E0.distanceTo(S), LF = P0.distanceTo(E0);
  const dir = new THREE.Vector3(palmT[0], palmT[1], palmT[2]).sub(S);
  // 目标夹到可达球面（超范围的姿势不会"勉强够到"，而是明确伸直）
  const D = THREE.MathUtils.clamp(dir.length(), Math.abs(LE - LF) + 1e-3, (LE + LF) * 0.9995);
  dir.normalize();
  const P = S.clone().add(dir.clone().multiplyScalar(D));
  const a = (LE * LE - LF * LF + D * D) / (2 * D);   // 肘在 S→P 轴上的投影
  const r = Math.sqrt(Math.max(0, LE * LE - a * a)); // 肘轨迹圆半径
  const center = S.clone().add(dir.clone().multiplyScalar(a));
  let e1 = new THREE.Vector3(0, 1, 0).cross(dir);
  if (e1.lengthSq() < 1e-6) e1 = new THREE.Vector3(0, 0, 1).cross(dir);
  e1.normalize();
  const e2 = new THREE.Vector3().crossVectors(dir, e1).normalize();
  let ph = elbowHint ? new THREE.Vector3(elbowHint[0], elbowHint[1], elbowHint[2]).normalize() : e1.clone();
  ph = ph.clone().sub(dir.clone().multiplyScalar(ph.dot(dir)));   // 投影到圆平面
  if (ph.lengthSq() < 1e-8) ph.copy(e1);
  ph.normalize();
  const phi = Math.atan2(ph.dot(e2), ph.dot(e1));
  const E = center.clone()
    .add(e1.clone().multiplyScalar(Math.cos(phi) * r))
    .add(e2.clone().multiplyScalar(Math.sin(phi) * r));
  const Msh = rotBetween(E0.clone().sub(S), E.clone().sub(S));
  const w = P.clone().sub(E).applyMatrix4(Msh.clone().invert());
  const Mf = rotBetween(P0.clone().sub(E0), w);
  return {
    arm: eulerZYX(Msh), fore: eulerZYX(Mf),
    palm: P, elbow: E, reach: D / (LE + LF),
  };
}
/**
 * 把 `ikL`/`ikR` 解剖锚点解析成 `armL/foreL/armR/foreR` 欧拉角。
 * 返回**浅拷贝**，不改 SPECS 常量（同一次构建里会被反复调用）。
 */
function resolveCrewPose(pose: any) {
  if (!pose) return pose;
  const o: any = { ...pose };
  if (pose.ikL) { const r = armIK(-1, pose.ikL.palm, pose.ikL.elbow); o.armL = r.arm; o.foreL = r.fore; o._ikL = r; }
  if (pose.ikR) { const r = armIK(1, pose.ikR.palm, pose.ikR.elbow); o.armR = r.arm; o.foreR = r.fore; o._ikR = r; }
  return o;
}

function buildParts(side: string = 'r', type: string = 'P', bowDraw: number = 0.24): ProcPart[] {
  // 阵营色表：**只换色、几何零变化**（tri / dc 必须与 side 无关）。
  // K 的 side 不生效（paletteFor 内部判 type==='K' 直接返回统一色）。
  const C = paletteFor(side, type);
  /** A 侍卫（`69 §10`）：甲身 5 排 / 盆领 / 甲胫 / 殳竖持 / 披膊加大 / 无盾。
   *  P 步卒（`69 §9`）：甲身 **4 排** / 无领 / 无胫 / 戈斜拄 / 有盾。 */
  const S: ProcSpec = SPECS[type] || (SPECS.P as ProcSpec);
  const LEVEL: ArmorLevel = S.armorLevel;
  const KIT: ArmorKit = ARMOR_KITS[LEVEL];
  const isA = type === 'A';   // 仅用于少量 A 专属微调
  const P: ProcPart[] = [];
  const add = (geo: THREE.BufferGeometry, bone: string, color: number[], ao = true, role?: string, tag?: string) => P.push({ geo, bone, color, ao, role, tag });

  // ── 头：巾帻 dome + 檐 + 面 + 眼 ──
  // 🔴 P4-PROC-CAP-B2：robe（B 文官）**头上一处圆弧都不能留**。
  //    上一版只是把巾帻 dome 压扁（y×0.66），球体仍在 ⇒ 方冠下面还露一圈圆弧，
  //    L3 复看就是"圆帽子还留着"。robe 直接换**方形帻 + 方形檐**。
  if (KIT.robe) {
    { const g = box(0.112, 0.072, 0.106); g.translate(0, 0.596, 0); add(g, 'head', C.clothDeep); }   // 方帻
    { const g = box(0.120, 0.014, 0.114); g.translate(0, 0.556, 0); add(g, 'head', C.cloth); }      // 方檐
  } else {
    { const g = sph(0.062, 12, 8); g.scale(1, 0.86, 1); g.translate(0, 0.598, 0); add(g, 'head', C.clothDeep); }
    { const g = cyl(0.070, 0.078, 0.016, 12, false); g.translate(0, 0.556, 0); add(g, 'head', C.cloth); }
  }
  { const g = box(0.086, 0.078, 0.070); g.translate(0, 0.520, 0.004); add(g, 'head', C.skin, true, undefined, 'headbox'); }
  // （P4-MOTION-15：颈球已撤销 —— L3 判定多余；头颈分离的真因是 headYaw 的旋转轴错了，见 crewPose 段）
  { const g = box(0.016, 0.010, 0.008); g.translate(-0.021, 0.532, 0.040); add(g, 'head', C.dark, false, undefined, 'eye'); }
  { const g = box(0.016, 0.010, 0.008); g.translate(0.021, 0.532, 0.040); add(g, 'head', C.dark, false, undefined, 'eye'); }
  // 颈（P 是 4 排甲 ⇒ 甲顶下移，颈柱须加长 0.026 去接甲顶，否则颈根露空）
  {
    // 颈柱必须**下探到甲顶以下 12mm**，否则颈根断空。
    // 🔴 check:procrig G1/G3 抓出：3 排甲(N/C)时甲顶仅 0.4045，而颈柱底 0.428 ⇒ 断 2.35cm。
    const rows = S.rows;
    const armorTop = rows > 0 ? 0.330 + (rows - 1) * 0.030 + 0.0145 : 0;
    const yTop = 0.4845;
    const yBot = rows > 0 ? Math.min(0.455, armorTop - 0.012) : 0.455;
    const hh2 = Math.max(0.030, yTop - yBot);
    const g = cyl(0.026, 0.030, hh2, 8, false); g.translate(0, (yTop + yBot) / 2, 0); add(g, 'chest', C.skin);
    /**
     * 护项（仅 3 排甲的 N/C）：补「甲顶 0.4045 → 披膊下缘 0.403」这段裸露。
     * 3 排甲顶比 4 排低 3cm，颈柱整段裸露 ⇒ 目检报「骑兵脖子太长」，且披膊看起来浮在甲上方。
     * 加了这圈后：视觉颈长 7.6cm → 4.5cm（按 1.75m 折算 17.6cm → 10.4cm），披膊与甲身也接上了。
     */
    if (S.neckGuard && rows > 0) {
      { const g2 = cyl(0.040, 0.046, 0.036, 12, false); g2.translate(0, armorTop + 0.014, 0); add(g2, 'chest', C.bronzeDark, true, undefined, ARMOR_TAGS.neckGuard); }
      { const g2 = cyl(0.047, 0.047, 0.008, 12, false); g2.translate(0, armorTop + 0.030, 0); add(g2, 'chest', C.bronze, true, undefined, ARMOR_TAGS.neckGuard); }
    }
  }

  // ── 身甲：**P 4 排 / A 5 排**（`69 §9/§10`：排数是最远可数的第一辨识特征）──
  const armorRows = KIT.torsoPlate ? S.rows : 0;
  for (let i = 0; i < armorRows; i++) {
    const y = 0.330 + i * 0.030;
    const r0 = 0.086 - i * 0.002;
    const g = cyl(r0, r0 + 0.007, 0.032, 14, false);
    g.translate(0, y, 0); squashTorso(g);
    add(g, 'chest', i % 2 ? C.bronze : C.bronzeDark, true, undefined, ARMOR_TAGS.plate);
  }

  // ── 盆领（**L2/L3 身份件**，A-2① / A-3⑤ 继承）：颈肩一圈凸起，前侧留 ~12mm 开口 ──
  // 做法：两段弧形柱（左/右各 150°），前侧 60° 缺口 = 12mm 级别的开口。
  if (KIT.collar) {
    const collarR = 0.040, collarH = 0.030, collarY = 0.452;
    for (const start of [Math.PI * 0.30, Math.PI * 1.30]) {
      const g = new THREE.CylinderGeometry(collarR, collarR + 0.006, collarH, 10, 1, true,
        start, Math.PI * 0.80);
      g.translate(0, collarY, 0);
      add(g, 'chest', C.bronze, true, undefined, ARMOR_TAGS.collar);
    }
    // 领缘（副色，黑方走冷银 accent ⇒ 不会出现朱红）
    for (const start of [Math.PI * 0.30, Math.PI * 1.30]) {
      const g = new THREE.CylinderGeometry(collarR + 0.007, collarR + 0.007, 0.007, 10, 1, true,
        start, Math.PI * 0.80);
      g.translate(0, collarY + 0.014, 0);
      add(g, 'chest', C.bronzeDark, true, undefined, ARMOR_TAGS.collar);
    }
  }
  // 胸甲中线 + 肩带 ×2（仅甲类；B 官服无）
  if (armorRows > 0) { const g = box(0.014, 0.150, 0.010); g.translate(0, 0.395, 0.084); add(g, 'chest', C.bronze, true, undefined, ARMOR_TAGS.plate); }
  if (armorRows > 0) for (const s of [-1, 1]) {
    const g = box(0.016, 0.070, 0.010); g.translate(s * 0.048, 0.420, 0.074); g.rotateZ(s * 0.22);
    add(g, 'chest', C.bronzeDark, true, undefined, ARMOR_TAGS.plate);
  }
  // 腰带 + 带扣（B 官服用大带替代）
  if (!KIT.robe) {
  { const g = cyl(0.090, 0.092, 0.020, 14, false); g.translate(0, 0.318, 0); squashTorso(g); add(g, 'hips', C.leather); }
  { const g = box(0.026, 0.026, 0.012); g.translate(0, 0.318, 0.088); squashTorso(g); add(g, 'hips', C.bronze); }

  // ── 甲裙 3 排（逐排外扩 = 塔形摆）；B 官服用钟形摆替代 ──
  // 🔴 P4-PROC-SIT-SKIRT：坐姿件必须**缩短甲裙**。
  //    甲裙是绑在 hips 上的刚性环、不随坐姿变形 ⇒ 站着时摆底到 0.192，
  //    而 K 坐上座面后臀只在座面上方 4cm ⇒ 整段裙摆埋进须弥座里，读起来就是"陷入席位"。
  //    坐姿改 2 排 + 唇边，摆底抬到 **0.266**（×1.26 = 世界 0.335 = 座面顶）⇒ 裙摆正落在座面上。
  const skirtRows = KIT.skirtPlate ? (S.sit ? 2 : 3) : 0;
  const skirtTop = S.sit ? 0.322 : 0.298;
  for (let i = 0; i < skirtRows; i++) {
    const y = skirtTop - i * 0.030;
    const r0 = (S.sit ? 0.090 : 0.092) + i * 0.008;
    const g = cyl(r0, r0 + 0.012, 0.032, 14, false);
    g.translate(0, y, 0); squashTorso(g);
    add(g, 'hips', i % 2 ? C.bronzeDark : C.bronze, true, undefined, ARMOR_TAGS.skirt);
  }
  }
  // 下缘唇边（仅甲类）
  // 🔴 唇边必须压住甲裙末排底(0.2235)：原 h0.014@0.208 只到 0.215 ⇒ 8.5mm 断空（check:procrig G1/G3 抓出）
  if (KIT.skirtPlate)   { const g = S.sit ? cyl(0.112, 0.106, 0.034, 14, false) : cyl(0.120, 0.112, 0.034, 14, false); g.translate(0, S.sit ? 0.283 : 0.209, 0); squashTorso(g); add(g, 'hips', C.bronze, true, undefined, ARMOR_TAGS.skirt); }

  // ── 披膊 ×2 侧 × 2 片（覆瓦）。**A/K 加大**（`60 §4.5.5d`：A-3③ 的披膊在 L3 继承）──
  const pauldronK = S.pauldron;
  for (const s of (KIT.pauldron !== 'none' ? [-1, 1] : [] as number[])) {
    const bone = s < 0 ? 'armL' : 'armR';
    for (let L = 0; L < 2; L++) {
      const y = (isA ? 0.470 : 0.462) - L * 0.026;
      const r0 = (0.040 + L * 0.006) * pauldronK;
      const g = sph(r0, 10, 6);
      g.scale(1.15, 0.72, 1.15);
      g.translate(s * 0.098, y, 0);
      add(g, bone, L ? C.bronze : C.bronzeDark, true, undefined, ARMOR_TAGS.pauldron);
    }
  }
  /**
   * L3 比 L2 **多出的一件**：肩翘（`60 §4.5.5d` / `A-3③`，唯一全 LOD 存活的等级符号）。
   * 放在披膊外上角并与披膊同骨相交 —— 不是"甲片更密"，是剪影上多出一个角。
   * 下面的尺寸只为贴合现行披膊外缘（非规格数值）；形制出处是 `60 §4.5.5d / A-3③`。
   */
  if (KIT.shoulderCrest) for (const s of [-1, 1]) {
    const bone = s < 0 ? 'armL' : 'armR';
    const g = box(0.052, 0.014, 0.046);
    g.rotateZ(s * 0.42);
    g.translate(s * 0.132, 0.494, 0);
    add(g, bone, C.bronze, true, undefined, ARMOR_TAGS.crest);
  }

  // ── 手臂 ×2（上臂 + 前臂 + 手）──
  //    P4-MOTION-06：**前臂与手改绑肘骨** `foreArmX`，上臂仍绑 `armX`。
  //    这样肘转动时前臂+手+盾+武器一起摆，肩转动时整条臂一起摆 —— 两段链。
  for (const s of [-1, 1]) {
    const bone = s < 0 ? 'armL' : 'armR';
    const fore = s < 0 ? 'forearmL' : 'forearmR';
    const hand = s < 0 ? 'handL' : 'handR';
    { const g = cyl(0.026, 0.024, 0.080, 8, false); g.translate(s * 0.104, 0.402, 0); add(g, bone, C.cloth); }
    { const g = cyl(0.023, 0.021, 0.070, 8, false); g.translate(s * 0.108, 0.328, 0.004); add(g, fore, C.skin); }
    { const g = box(0.030, 0.034, 0.026); g.translate(s * 0.110, 0.286, 0.008); add(g, hand, C.skin, true, undefined, 'hand'); }
  }

  // ── 腿 ×2（护腿 2 排 + 靴）──
  for (const s of [-1, 1]) {
    const legBone = s < 0 ? 'legL' : 'legR';
    const shinBone = s < 0 ? 'shinL' : 'shinR';
    const footBone = s < 0 ? 'footL' : 'footR';
    { const g = cyl(0.034, 0.030, 0.090, 10, false); g.translate(s * 0.046, 0.240, 0); add(g, legBone, C.clothDeep); }
    // 🔴 小腿必须从靴顶(0.054)接到底(0.195)：初版高 0.080/心 0.152 只覆盖 0.112–0.192
    //    ⟹ y∈(0.054,0.112) 真空 5.8cm，L3 目检报「小腿缺失」。高度不改变 tri（段数固定）。
    { const g = cyl(0.030, 0.027, 0.141, 10, false); g.translate(s * 0.046, 0.1245, 0); add(g, shinBone, C.clothDeep); }
    // 护腿：L1 = 2 片薄饰片；L2/L3 = 甲胫 2 段（`60 §4.5.4` 的第二身份件）。
    // 同一个循环只决定尺寸，**是不是甲胫由 KIT.shin 判**（否则又退回布尔开关组合）。
    for (let L = 0; L < (KIT.shin !== 'none' ? 2 : 0); L++) {
      const hh = S.shinH || 0.030;
      const rr = S.shinH > 0.04 ? 0.035 : 0.032;
      const yy = S.shinH > 0.04 ? (0.181 - L * 0.060) : (0.176 - L * 0.030);
      const g = cyl(rr - L * 0.001, rr + 0.002 - L * 0.001, hh, 10, false);
      g.translate(s * 0.046, yy, 0.004);
      add(g, shinBone, L ? C.bronzeDark : C.bronze, true, undefined,
        KIT.shin === 'greave' ? ARMOR_TAGS.greave : ARMOR_TAGS.shinTrim);
    }
    // 靴（P4-MOTION-07：绑**踝骨** `footX`，踝可反向补偿 ⇒ 鞋底恒平）
    { const g = box(0.052, 0.048, 0.078); g.translate(s * 0.046, 0.030, 0.012); add(g, footBone, C.leather); }
    { const g = box(0.054, 0.014, 0.086); g.translate(s * 0.046, 0.008, 0.016); add(g, footBone, C.dark); }
  }

  /**
   * ── 关节球 ×12（P4-PROC-JOINT）：消除「两截圆柱对接」的台阶与裂缝 ──
   *
   * 原来四肢是「上臂 cyl + 前臂 cyl」直接端面对接：半径不等 + 轴心偏移 + 圆/方截面突变，
   * 近景是两道明显台阶；更要紧的是**膝**——大腿绑 `legL`、小腿绑 `shinL`，
   * K 坐姿 `shinL.rotation.x = +1.35` 时两截端面会张开成裂口。
   *
   * 做法（刚性单骨下的标准补法）：
   *   - **膝球绑父骨 `legL`** ⇒ 小腿在球体内旋转，弯膝时球体始终盖住接缝；
   *   - 髋球绑 `hips`（父骨）、踝球绑 `shinBone`（与靴同骨，随足转动）；
   *   - **肘球绑父骨 `armX`、腕球绑 `foreArmX`**（P4-MOTION-06 加肘骨后）——
   *     肘球留在上臂、前臂在球内转，弯肘时同样由球体盖住接缝。
   *
   * 🔴 球半径不是"看着差不多"，有硬条件：在**接缝平面上**球的截面半径必须 ≥ 段半径，
   *    即 `√(rs² − d²) ≥ r_seg`（d = 球心到接缝平面距离）。否则转动时接缝外围仍露楔形缺口。
   *    逐关节代入（seam / r_seg / d / rs / 截面）：
   *      髋 0.285 / 0.034 / 0.005 / 0.038 / 0.0377 ✅｜膝 0.195 / 0.030 / 0.005 / 0.034 / 0.0336 ✅
   *      踝 0.054 / 0.027 / 0.004 / 0.030 / 0.0297 ✅｜肩 0.442 / 0.026 / 0.002 / 0.030 / 0.0299 ✅
   *      肘 0.3625 / 0.024 / 0      / 0.027 / 0.0270 ✅｜腕 0.293 / 0.021 / 0    / 0.024 / 0.0240 ✅
   *    ⚠️ 这条是**手算推导**，未做成自动断言 —— bbox 记录里没有「构件是球还是柱」这一信息，
   *       要做自动判据得把 primitive 类型一路穿到 `acc.parts`，改动面比修复本身还大。已登记欠账。
   * 段数取 8×4（48 tri/球）：7 格视距下与 10×6 无法区分，但整件省 624 tri。
   */
  for (const s of [-1, 1]) {
    const armBone = s < 0 ? 'armL' : 'armR';
    const foreBone = s < 0 ? 'forearmL' : 'forearmR';
    const legBone = s < 0 ? 'legL' : 'legR';
    const shinBone = s < 0 ? 'shinL' : 'shinR';
    { const g = sph(0.030, 8, 4); g.translate(s * 0.104, 0.444, 0);       add(g, armBone, C.cloth); }       // 肩
    { const g = sph(0.027, 8, 4); g.translate(s * 0.106, 0.3625, 0.002);  add(g, armBone, C.skin); }        // 肘（**父骨**：前臂在球内转，球体盖住接缝）
    { const g = sph(0.024, 8, 4); g.translate(s * 0.109, 0.293, 0.006);   add(g, foreBone, C.skin); }       // 腕（随前臂）
    { const g = sph(0.038, 8, 4); g.translate(s * 0.046, 0.290, 0);       add(g, 'hips', C.clothDeep); }    // 髋（父骨）
    { const g = sph(0.042, 8, 4); g.translate(s * 0.046, 0.190, 0);       add(g, legBone, C.clothDeep); }   // 膝（父骨；0.034→0.042 压住骑姿大幅外展下的接缝）
    { const g = sph(0.030, 8, 4); g.translate(s * 0.046, 0.058, 0.004);   add(g, shinBone, C.leather); }    // 踝
  }

  /** 绕 (px,py) 在 XY 平面旋转（用于把 P 的戈斜拄；rotateZ 绕原点，故先平移到原点再转）。 */
  const rotAbout = (g: THREE.BufferGeometry, ang: number, px: number, py: number) => {
    g.translate(-px, -py, 0); g.rotateZ(ang); g.translate(px, py, 0);
    return g;
  };

  // 供械横向偏移：R 把杆挪进手心（−0.032 ⇒ GX 0.118，落在手掌 x 0.095–0.125 内）；
  // P/A 保持 0.150 —— 它们已 L3 通过，不重开。
  // 🔴 P4-PROC-GRIP：握点必须落在**手心**上。手是 box(0.030,0.034,0.026) @ (±0.110, 0.286, 0.008)
  //    ⇒ 手心 x 0.110、z 0.008。原来取 0.150 / 0.030 ⇒ 杆在手的**外侧偏前** 4.6cm，
  //    这就是 L3 看到的「武器与手有空隙」。
  const GXBASE = 0.110 + (S.weaponDx || 0);
  const wStart = P.length;   // 以下到 bow/rein 之前的构件都是「主械」，车战编成时按 role 分派
  if (S.weapon === 'shu') {
    // ── 殳（**竖持**，`69 §10`）：直立长柄 + 六棱铜首。与 P 的斜戈形成正交剪影 ──
    { const g = cyl(0.011, 0.010, 0.760, 8, false); g.translate(GXBASE, 0.400, 0.008); add(g, 'spear', C.wood); }
    // 六棱铜首（黑方走 accent 冷银 ⇒ 禁红）
    { const g = cyl(0.028, 0.024, 0.056, 6, false); g.translate(GXBASE, 0.808, 0.008); add(g, 'spear', C.bronze); }
    { const g = cyl(0.014, 0.014, 0.014, 6, false); g.translate(GXBASE, 0.843, 0.008); add(g, 'spear', C.bronzeDark); }
    // 柄底铜镦
    { const g = cyl(0.013, 0.013, 0.022, 6, false); g.translate(GXBASE, 0.030, 0.008); add(g, 'spear', C.bronzeDark); }
  } else if (S.weapon === 'ge') {
    // ── 戈（**斜拄 70–75°**，`69 §9`）：杆 + 缨 + 戈头；绕握点 (GX, 0.286) 斜 0.32rad ──
    const GX = GXBASE, GY = 0.286, GA = (S.weaponLean != null ? S.weaponLean : -0.32);
    // ⭐ P4-MOTION-12（L3：兵戈不够长就延长，保持武器统一）：杆 0.360→**0.480**、心 0.330→0.270
    //   ⇒ 掌心以下从 0.136 增到 **0.256**，车战才能「双手分开握杆」（参考图两手相距约 0.25 身位）。
    //   杆尾 0.030 仍在地面之上；P/A/N/R 共用这一杆，剪影只变长不变形。
    { const g = cyl(0.008, 0.009, 0.480, 6, false); g.translate(GX, 0.270, 0.008); add(rotAbout(g, GA, GX, GY), 'spear', C.wood); }
    // 🔴 缨高必须 ≥0.052 才能压住戈头底(0.525)：原 0.040@0.500 只到 0.520，
    //    在 GA=0 时露出 5mm 真空（被 check:procrig G1 抓出；此前被 −0.32 侧倾掩盖）。
    { const g = cyl(0.016, 0.010, 0.052, 8, false); g.translate(GX, 0.502, 0.008); add(rotAbout(g, GA, GX, GY), 'spear', C.cloth); }
    { const g = box(0.010, 0.062, 0.030); g.translate(GX, 0.556, 0.008); add(rotAbout(g, GA, GX, GY), 'spear', C.steel); }
    { const g = box(0.012, 0.016, 0.052); g.rotateY(0.5); g.translate(GX, 0.540, 0.030); add(rotAbout(g, GA, GX, GY), 'spear', C.steel); }
  }
  /**
   * 供械前倾（`weaponTilt`）：绕**握点**在 YZ 平面再转一次。
   * 骑兵的戈是提在手里斜下向前，不是像步卒那样拄在地上 —— 步卒 18° 侧倾、骑兵 109° 前倾，
   * 剪影上一眼能分出骑与步。转之前必须先平移到握点，否则绕原点转会甩出去。
   */
  if (S.weaponTilt) {
    const px = S.weapon === 'shu' ? GXBASE + 0.010 : GXBASE;
    const py = 0.286, pz = 0.030;
    for (let i = wStart; i < P.length; i++) {
      const q = P[i]; if (!q) continue;
      q.geo.translate(-px, -py, -pz); q.geo.rotateX(S.weaponTilt); q.geo.translate(px, py, pz);
    }
  }
  // 车战编成：把上面这段主械打成 role 标，装配时只发给对应角色的那一个载员。
  if (S.crewRoles) for (let i = wStart; i < P.length; i++) { const q = P[i]; if (q) q.role = S.weapon || 'ge'; }

  /**
   * ── R 车战三械（P4-PROC-CREW）──
   * `crewRoles` 才建。三种械同时生成，装配时按 `figures[].role` 只留一种 ⇒ tri 只算被留下的那份。
   *
   * 🔴 弓的朝向：`TorusGeometry` 默认躺在 XY 平面、弧从 0° 起。先 `rotateZ(−1.335)`
   *    把 153° 的弧**对称到 ±X**，再 `rotateY(−π/2)` 把弧面翻进 **YZ 平面**（弓背朝 +Z 前方、
   *    弓弦朝 −Z 贴人）。中心放在手心后移一个半径处 ⇒ **弓把正好落在左手**。
   * 🔴 缰：御手两手各一根，从手心一直拉到马嚼（`dz 0.44 + 0.428`）。绑 `spear`/`armL`，
   *    G3 才认可它「与同骨或父骨件相交」，否则判悬空。
   */
  if (S.crewRoles) {
    const BR = 0.120;                        // 弓半长（弓高 0.234 ≈ 0.54 m 折算）
    const BX = -0.110, BY = 0.290, BZ = 0.020;   // 左手中点
    /**
     * ⭐ P4-MOTION-16（L3 弓体规格）：弓身沿弧扫掠，**粗细分段**：
     *   · 正中间（握把）长 = 1.5×手宽(0.030) = 0.045，粗 0.6×（r 0.006）
     *   · 上下相邻段 1.5×中心粗度（r 0.009）
     *   · 到弓梢收到 0.5×（r 0.003）
     * 用 tubeGeo（脊线落在 x=0 面 ⇒ 侧向量恒 +x），弧在 YZ 平面、向 +Z 鼓出，
     * 弧心 (0, BY, BZ−BR)、半径 BR、张角 0.85π —— 与原 torus 的几何位置**完全一致**。
     */
    {
      const R_GRIP = 0.006, R_LIMB = 0.009, R_TIP = 0.003;
      const st: Array<{ p: [number, number, number]; rx: number; ry: number }> = [];
      const N = 14;
      for (let i = 0; i <= N; i++) {
        const u = -1 + (2 * i) / N;                 // −1..1
        const phi = u * 0.425 * Math.PI;
        const au = Math.abs(u);
        let r: number;
        if (au <= 0.07) r = R_GRIP;                                   // 握把
        else if (au <= 0.35) r = R_GRIP + (R_LIMB - R_GRIP) * (au - 0.07) / 0.28;
        else r = R_LIMB - (R_LIMB - R_TIP) * (au - 0.35) / 0.65;      // 收细到弓梢
        st.push({ p: [0, BY + BR * Math.sin(phi), (BZ - BR) + BR * Math.cos(phi)], rx: r, ry: r });
      }
      const g = tubeGeo(st, 8, true);
      g.translate(BX, 0, 0);
      add(g, 'forearmL', C.wood, true, 'bow');
    }
    // （静态直弦已删除：crew 弓改用 P4-MOTION-13 的 V 形拉开弦，见下方）
    // 缰 ×2（御手）：手心 (±0.125, 0.285, −0.02) → **衡端** (±0.20, 0.262, 0.575)。
    // 🔴 为什么收在衡而不拉到马嚼（dz 0.87）：直线缰从手心到马嚼，途中必然穿过马颈圆柱
    //    （马颈在 z≈0.70 处 y 0.35–0.54，缰刚好落在 0.459）—— 那是几何穿插，不是"看着像"。
    //    收到衡端（y 0.262，正压在衡上）既无穿插，也符合"缰系于衡"的形制。
    // 长 0.600，先 rotateX(−0.0383) 抬头再 rotateY(±0.1254) 外张。
    { const g = box(0.009, 0.009, 0.600); g.rotateX(-0.0383); g.rotateY(0.1254); g.translate(0.1625, 0.2735, 0.2775); add(g, 'spear', C.leather, true, 'drive'); }
    { const g = box(0.009, 0.009, 0.600); g.rotateX(-0.0383); g.rotateY(-0.1254); g.translate(-0.1625, 0.2735, 0.2775); add(g, 'forearmL', C.leather, true, 'drive'); }

    /**
     * ⭐ P4-MOTION-13（L3：「御马兵/持戈兵胸前为什么会有箭矢」「箭矢拿反了」「弓没张开」「箭筒不贴背」）
     *
     * 🔴 上一版三个错，逐个记账：
     *   ① 箭矢用 `add(g,'chest',col,false,undefined,'arrow')` —— 第 5 参是 **role**，我传了 undefined
     *      ⇒ 箭发给了**全部三名载员**，御马兵/持戈兵胸前凭空多出一支箭。
     *   ② 箭的两端是**硬编码**「拉弦手→弓把」，与弓的实际朝向无关 ⇒ 姿态一变就反/脱手。
     *   ③ 弓弦是静态直线，满弓时弦不动 ⇒ 「弓没有张开」。
     *
     * 现做法：箭与弦**都绑到 `forearmL`（与弓同骨、同为 role='bow'）**，
     * 位置写在**弓的局部坐标系**里（沿弓面法线 ±X）——
     * 瞄准（wpnL）会同时旋转弓与箭弦，所以无论姿态怎么改，箭永远垂直于弓面、弦永远是拉开状态。
     */
    {
      /** 弓的局部原点（弓把）与半长 */
      const BXC = BX, BYC = BY, BZC = BZ - BR;
      // ── 箭矢：沿弓面法线（−X 指向弓外/目标侧），箭羽在 +X（靠人）──
     // 🔴 P4-MOTION-17：弓的法线是**局部 X**（面是 YZ）⇒ 拉弦沿 +X（朝射手）、箭沿 −X（朝外）。
     /**
      * 🔴 P4-MOTION-22（L3：「弓弦与弓应成为直线；弦中点与弓中点应以两只手形成直线」）：
      *   弦面必须**过弓的中心**（局部 Z = BZ），否则弦中点与弓中点不在同一条直线上，
      *   箭穿过弓把时也会被顶偏。原来取弓梢的 Z（BZC+0.028）⇒ 偏 92mm。
      */
     /**
      * 🔴 P4-MOTION-23（L3 物理逻辑）：
      *   弓的**平面是 Y-Z**（弓身长轴 Y × 鼓出方向 Z）；拉弓与箭都在**这个平面内**，
      *   沿局部 **Z** 走。局部 X 只是弓面法线（水平侧向）。
      *   之前把箭做在局部 X 上 ⇒ 等于把弓整体转了 90°（弓面垂直于箭），
      *   无论怎么调瞄准角都"不符合物理拉伸后的角度"。
      *   物理量：握把在左掌心（局部 (BX,BY,BZ)）；右手把弦从弓梢连成的弦面
      *   沿 −Z 拉开 d=0.239；箭尾与弦中点同在右手，箭头穿过握把指向 +Z。
      */
      /** 沿两点摆细杆，绑 forearmL + role='bow'（随弓一起瞄） */
      const bowRod = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, sg: number, col: number[], tag?: string) => {
        const A = new THREE.Vector3(ax, ay, az), Bv = new THREE.Vector3(bx, by, bz);
        const d = Bv.clone().sub(A); const L = d.length();
        const g = cyl(r, r, L, sg, false);
        const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.clone().normalize());
        g.applyMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(q));
        g.translate((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
        add(g, 'forearmL', col, false, 'bow', tag);
      };
     const dDraw = bowDraw;                     // 由 armChain 从姿势参数直接算出（跟右手走）
     const NOCKZ = BZ - dDraw;                  // 弦中点 = 箭尾（朝射手一侧，−Z）
     const TIPZ  = BZ + 0.105;                  // 箭头（穿过握把 BZ 再出一截；过长会顶破整件宽度上限）
     // 箭杆 / 三棱镞 / 双羽（全部沿 Z 轴，X、Y 取握把的 BX、BY）
     bowRod(BXC, BYC, NOCKZ, BXC, BYC, TIPZ, 0.0034, 5, C.wood, 'arrow');
     bowRod(BXC, BYC, TIPZ, BXC, BYC, TIPZ + 0.032, 0.0072, 4, C.steel, 'arrow');
     /**
      * 🔴 P4-MOTION-24（L3：「箭矢尾部细节的尖角是错的」）：
      *   原来用两根**细杆**斜着插在尾部，近景读成"尖刺"。箭尾应是**羽片**：
      *   薄板（X 向 3mm 薄、Y 向 14mm 高、Z 向 30mm 长）贴在杆尾两侧。
      */
     for (const sgn of [-1, 1]) {
       const v = box(0.003, 0.014, 0.030);
       v.translate(BXC, BYC + sgn * 0.008, NOCKZ + 0.042);
       add(v, 'forearmL', C.cloth, false, 'bow', 'arrow');
     }
     /**
      * 🔴 P4-MOTION-25（L3：「箭矢尾部没有箭尾的装饰」）：补**箭括**（搭弦的尾端）：
      *   尾端一个小圆环（铜）+ 两侧各一小凸耳 ⇒ 一眼能看出"这里是搭在弦上的缺口"。
      */
     { const n = cyl(0.0075, 0.0075, 0.010, 6, false); n.translate(BXC, BYC, NOCKZ + 0.004); add(n, 'forearmL', C.bronze, false, 'bow', 'arrow'); }
     for (const sgn of [-1, 1]) {
       const e = box(0.004, 0.008, 0.009);
       e.translate(BXC, BYC + sgn * 0.008, NOCKZ + 0.006);
       add(e, 'forearmL', C.bronzeDark, false, 'bow', 'arrow');
     }
     // 弦：V 形（两端挂弓梢、中点在弓的握把平面上被拉到右手位置）
     for (const sgn of [-1, 1]) {
       // 弓梢实际位置：y = BY ± BR·sin(0.425π) = ±0.117，z = BZC + BR·cos(0.425π) = BZC+0.028
       bowRod(BXC, BYC + sgn * 0.117, BZC + 0.028, BXC, BYC, NOCKZ, 0.0013, 4, C.cloth, 'bowstring');
     }
    }
      // 箭筒（背后，筒身 + 3 支露出的箭尾）
      { const g = cyl(0.026, 0.023, 0.200, 8, false); g.rotateX(-0.22); g.translate(0.012, 0.430, -0.120); add(g, 'chest', C.leather, true, 'bow'); }
      { const g = cyl(0.027, 0.027, 0.012, 8, false); g.rotateX(-0.22); g.translate(0.012, 0.522, -0.120); add(g, 'chest', C.bronzeDark, true, 'bow'); }
      for (const [dx, dz] of [[-0.014, 0.006], [0.004, -0.004], [0.018, 0.010]] as number[][]) {
        const g = cyl(0.0028, 0.0028, 0.075, 4, false);
        g.rotateX(-0.22); g.translate(0.012 + (dx as number), 0.560, -0.120 + (dz as number));
        add(g, 'chest', C.wood, false, 'bow');
      }
  }

  // ── 盾（**仅 P**；A 双手持殳、不带盾 —— `69 §10` 不含盾）──
  //    P4-MOTION-06：盾绑**前臂** `forearmL`（盾是缚在小臂上的），肘一弯盾就跟着贴近头部。
  if (S.shield) {
    { const g = cyl(0.072, 0.072, 0.014, 12, false); g.rotateZ(Math.PI / 2); g.translate(-0.136, 0.300, 0.048); add(g, 'forearmL', C.leather); }
    { const g = cyl(0.020, 0.020, 0.020, 8, false); g.rotateZ(Math.PI / 2); g.translate(-0.146, 0.300, 0.048); add(g, 'forearmL', C.bronze); }
  }

  // ── 甲钉 ×12（小圆点；仅甲类）──
  if (KIT.studs) for (let i = 0; i < 6; i++) {
    const a = -0.6 + i * 0.24;
    const g = cyl(0.005, 0.005, 0.008, 6, false);
    g.rotateX(Math.PI / 2);
    g.translate(Math.sin(a) * 0.088, 0.380, Math.cos(a) * 0.088);
    add(g, 'chest', C.bronze, false, undefined, ARMOR_TAGS.stud);
  }
  if (KIT.studs) for (let i = 0; i < 6; i++) {
    const a = -0.6 + i * 0.24;
    const g = cyl(0.005, 0.005, 0.008, 6, false);
    g.rotateX(Math.PI / 2);
    g.translate(Math.sin(a) * 0.100, 0.268, Math.cos(a) * 0.100); squashTorso(g);
    add(g, 'hips', C.bronze, false, undefined, ARMOR_TAGS.stud);
  }

  // ── 冠：B 进贤冠 / K 冠缨 ──
  if (S.crown === 'board') {
    /**
     * 🔴 P4-PROC-CAP-B（回应 L3「相/象的官帽不能和甲士一样用圆帽」）：
     *    原来只是「圆顶巾帻 + 一块 0.016 厚的薄板压在顶上」—— 剪影上仍是那个半球巾帻，
     *    远看和 P/A/R 的甲士一模一样，薄板读成"帽子上贴了片东西"。
     *    改**进贤冠**：方冠体 + 冠顶 + **前倾长冠板（出檐）+ 三梁** + 两侧缨带。
     *    剪影是「方、高、有出檐」，与甲士的半球巾帻一眼可分；梁数也是文官品级的读法。
     */
    { const g = box(0.090, 0.072, 0.084); g.translate(0, 0.646, 0); add(g, 'head', C.clothDeep); }          // 冠体 0.610–0.682
    { const g = box(0.098, 0.014, 0.090); g.translate(0, 0.687, 0); add(g, 'head', C.bronzeDark); }         // 冠顶
    { const g = box(0.074, 0.013, 0.150); g.rotateX(-0.30); g.translate(0, 0.708, 0.028); add(g, 'head', C.clothDeep); }  // 冠板（前倾出檐）
    for (const dx of [-0.023, 0, 0.023]) { const g = box(0.010, 0.007, 0.142); g.rotateX(-0.30); g.translate(dx, 0.716, 0.028); add(g, 'head', C.bronze); }  // 三梁
    for (const sx of [-1, 1]) { const g = box(0.006, 0.054, 0.006); g.translate(sx * 0.046, 0.598, 0.008); add(g, 'head', C.bronzeDark); }  // 缨带
  }
  if (S.crown === 'plume') {
    // 🔴 #86 D：缨冠两件真绑 crown 骨（旧绑 head ⇒ crown 骨 0 顶点 = ghost，通道写不进去）
    { const g = cyl(0.017, 0.011, 0.072, 8, false); g.translate(0, 0.682, 0); add(g, 'crown', C.clothDeep); }
    { const g = sph(0.021, 8, 6); g.scale(1, 1.5, 1); g.translate(0, 0.726, 0); add(g, 'crown', C.clothLight, true, undefined, 'crown'); }
  }

  // ── B 官服（**不是甲**）：袍身 + 大带 + 钟形摆 + 绶 ×2 ──
  if (KIT.robe) {
    { const g = cyl(0.074, 0.082, 0.172, 12, false); g.translate(0, 0.400, 0); squashTorso(g); add(g, 'chest', C.robe, true, undefined, ARMOR_TAGS.robe); }   // 袍身替甲
    { const g = cyl(0.088, 0.090, 0.046, 14, false); g.translate(0, 0.318, 0); squashTorso(g); add(g, 'hips', C.robeDeep, true, undefined, ARMOR_TAGS.robe); } // 大带
    { const g = cyl(0.086, 0.140, 0.200, 14, false); g.translate(0, 0.200, 0); squashTorso(g); add(g, 'hips', C.robe, true, undefined, ARMOR_TAGS.robe); }   // 钟形摆（下摆最宽）
    // 🔴 #93 退回修复：摆缘真改绑 hemReal 骨（旧写法绑 hips、只打 tag ⇒ 通道写在真骨、几何不动）
    { const g = cyl(0.142, 0.136, 0.014, 14, false); g.translate(0, 0.098, 0); squashTorso(g); add(g, 'hemReal', C.robeDeep, true, undefined, 'hemReal'); }
    for (const dx of [-0.088, -0.062]) {                                                                     // 绶 ×2（腰侧离体垂带）
      const g = box(0.016, 0.150, 0.008); g.translate(dx, 0.236, 0.054); add(g, 'hips', C.robeDeep, true, undefined, ARMOR_TAGS.robe);
    }
  }

  /**
   * R 车左弓手轻装：同一套 L1 人形底，但**剥掉全部甲片**，改穿短褐。
   * 依据 `60 §2.10 R 弓手` / `§7.5`：弓手无甲片、无披膊、无领。
   * 短褐的尺寸沿用现行 L1 人形尺度（非规格数值）；形制出处是 `60 §2.10 R 弓手行`。
   * 用 tag 而不是 `role` 做过滤，避免把甲件混进 A17 的肢体 bbox 判据。
   */
  if (type === 'R') {
    { const g = cyl(0.078, 0.090, 0.180, 12, false); g.translate(0, 0.392, 0); squashTorso(g); add(g, 'chest', C.cloth, true, undefined, ARMOR_TAGS.light); }
    { const g = cyl(0.088, 0.108, 0.120, 12, false); g.translate(0, 0.280, 0); squashTorso(g); add(g, 'hips', C.clothDeep, true, undefined, ARMOR_TAGS.light); }
  }

  /**
   * 🔴 #86 阶段 C：补建缺失几何（程序化 box/cyl + 顶点色，零付费资产）。
   *   每件挂一根真骨（非别名），单骨刚性，进同一 mesh ⇒ 仍 1 dc。
   */
  if (type === 'K') {
    // 披风：背肩→下摆的 3 段梯形片（随 capeHem 摆），≈36 tri
    //   段高 0.080、步距 0.070 ⇒ 相邻重叠 10mm（G1 无断空）；顶段贴 chest 背甲（G3 连通）
    for (let i = 0; i < 3; i++) {
      const g = box(0.240 + i * 0.030, 0.080, 0.010);
      g.translate(0, 0.430 - i * 0.070, -0.055 - i * 0.006);
      add(g, 'capeHem', C.cloth, true, undefined, 'cape');
    }
    /**
     * 佩剑按 62 §U-4/§330/§350/§X-11 是 ACC_K_Sword 腰挂、不占手（v1.0「拔剑随手」笔误已更正）；
     * 60 K 行按将军俑佩剑考据 ⇒ 左腰、鞘向后下、柄露一截。三件仍复用原构件，零新增几何：
     * 长件读作**入鞘的剑**（不是出鞘持刃），格与柄只露在腰封上方，随 hips 走而非随 handR 走。
     */
    const SX = K_SWORD_MOUTH.x, SY = K_SWORD_MOUTH.y, SZ = K_SWORD_MOUTH.z, ST = K_SWORD_MOUTH.tilt;
    { const g = box(0.014, 0.150, 0.008); g.rotateX(ST); g.translate(SX, SY - 0.075 * Math.cos(ST), SZ - 0.075 * Math.sin(ST)); add(g, 'sword', C.steel, true, undefined, 'sword'); }
    { const g = box(0.040, 0.010, 0.012); g.rotateX(ST); g.translate(SX, SY, SZ); add(g, 'sword', C.bronzeDark, true, undefined, 'sword'); }
    { const g = box(0.012, 0.050, 0.012); g.rotateX(ST); g.translate(SX, SY + 0.025 * Math.cos(ST), SZ + 0.025 * Math.sin(ST)); add(g, 'sword', C.leather, true, undefined, 'sword'); }
  }
  if (type === 'B') {
    // 广袖 ×2：从肩垂下的锥形筒（随 sleeveL/R），每只 cyl 8 段 ≈32 tri
    for (const s of [-1, 1]) {
      const g = cyl(0.030, 0.070, 0.160, 8, false);
      g.translate(s * 0.098, 0.380, 0);
      add(g, s < 0 ? 'sleeveL' : 'sleeveR', C.robe, true, undefined, 'sleeve');
    }
  }
  if (type === 'N') {
    // 缰绳 ×2：手心→马颈方向细杆，挂 reinL/R（≈24 tri）
    for (const s of [-1, 1]) {
      const g = box(0.008, 0.008, 0.400);
      g.rotateX(-0.12); g.rotateY(s * 0.10);
      g.translate(s * 0.110, 0.286, 0.208);
      add(g, s < 0 ? 'reinL' : 'reinR', C.leather, true, undefined, 'rein');
    }
  }
  return P;
}

// ---------------------------------------------------------------------------
// 手搓马（P4-PROC-MOUNT）
// ---------------------------------------------------------------------------

/**
 * 手搓马。**整匹只绑 1 根 `horse` 骨**（不做腿骨动画，避免再增骨架纹理上传，见 61:43）。
 * 朝 +z 为马头方向。
 *
 * ── 本轮三项重做（P4-PROC-MOUNT2，回应 L3「不够平滑 / 脖子反了 / 关节裸露支出」）──────
 * 1) **躯干由「3 段堆叠柱」改 `LatheGeometry` 车削**：原来三段圆柱半径 0.086/0.082/0.078
 *    直接对接，接缝处两次半径台阶 ⇒ 目检"不平滑"。车削是一条连续剖面线，14 段旋成，
 *    **根本没有接缝**（252 tri，仅比原 3 柱多 84）。
 * 2) **颈的旋转方向反了（真 bug）**：原 `rotateX(−0.52)` 把细端（rTop 0.046，本该朝头）
 *    转到 **−Z 后方**、粗端朝前 ⇒ 脖子朝后仰、头和颈错位。改 `rotateX(+0.52)`。
 * 3) **腿关节**：原来每腿 4 段硬接（0.026→0.020→0.022→方蹄），半径忽大忽小 + 方头支出。
 *    改为「上段 → 膝球 → 下段 → 球节球 → 系部 → 蹄（上窄下宽）」，并在腿根加肩/臀球
 *    把四条腿接进躯干（原来腿是从躯干圆柱侧面"插"出来的，根部裸露）。
 *
 * 配色走同一张色表 ⇒ 黑方辔缨自动落冷银（禁红）。
 */
/**
 * 马体缩放（P4-PROC-MOUNT3，回应 L3「马匹尺寸太小、不符高头大马」）。
 * 🔴 **非等比**：等比 ×1.5 会把马身宽推到 0.26（真马宽长比 ≈0.21，等比后 ≈0.42），
 *    变成一头胖马；且马腹一宽，骑兵的短腿（髋→膝仅 0.110）根本跨不上去。
 * y 1.50（肩高 0.421→0.632 ≈1.46m 真马）｜z 1.30（体长约 0.53）｜x 1.15（半宽 0.099）
 */
const HORSE_SX = 1.22, HORSE_SY = 1.52, HORSE_SZ = 1.38;
/**
 * 扫掠自交告警（A13）：站点半径 > 局部曲率半径时，管会在弯内侧自交、挤出褶皱。
 * 目录：马颈→头那一转、马尾、耳根 —— 全是先例。
 */
const TUBE_WARN: string[] = [];

/** 预先构好的缩放矩阵：用 applyMatrix4 走，法线才会按逆转置一起修正 */
const HORSE_SCALE_M = new THREE.Matrix4().makeScale(HORSE_SX, HORSE_SY, HORSE_SZ);

/**
 * 沿脊线扫掠的连续管（P4-PROC-TUBE）。
 *
 * 🔴 为什么需要它：马之前是「车削桶身 + 圆柱颈 + 球头 + 球吻」拼出来的，
 *    每两件的接缝都是硬性穿插 ⇒ L3 直接判「衔接太突兀、整体不像马」。
 *    拼装式建模**结构性做不到**平滑过渡——半径、轴向、截面形状三者在不同件上各自突变。
 *    改成一条脊线 + 逐站椭圆截面扫掠后，躯干→颈→头是**同一张连续曲面**，没有缝。
 *
 * 帧构造：脊线固定落在 x=0 平面内 ⇒ 侧向量恒取 +x，上向量 = T×(1,0,0)，
 *    这样颈段接近竖直时也不会退化（用 (0,1,0) 当参考会在竖直处万向锁）。
 *
 * @param st 站点 { p: [x,y,z], rx, ry }（rx = 侧向半径，ry = 上下半径）
 * @param seg 每环段数
 * @param caps 两端是否封盖（rump / 鼻端）
 */
function tubeGeo(st: Array<{ p: [number, number, number]; rx: number; ry: number }>, seg = 12, caps = true): THREE.BufferGeometry {
  const n = st.length;
  const tan: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i++) {
    const sa = st[Math.max(0, i - 1)]!, sb = st[Math.min(n - 1, i + 1)]!;
    const a = sa.p, b = sb.p;
    let tx = b[0] - a[0], ty = b[1] - a[1], tz = b[2] - a[2];
    const L = Math.hypot(tx, ty, tz) || 1;
    tan.push([tx / L, ty / L, tz / L]);
  }
  // ── A13：逐站算局部曲率半径，半径超过它就一定自交 ──
  for (let i = 1; i < n - 1; i++) {
    const A = st[i - 1]!.p, B = st[i]!.p, C = st[i + 1]!.p;
    const abx = B[1] - A[1], abz = B[2] - A[2];
    const bcx = C[1] - B[1], bcz = C[2] - B[2];
    const cross = abx * bcz - abz * bcx;
    if (Math.abs(cross) < 1e-9) continue;   // 共线 ⇒ 曲率无穷，不判
    const la = Math.hypot(C[1] - B[1], C[2] - B[2]);
    const lb = Math.hypot(C[1] - A[1], C[2] - A[2]);
    const lc = Math.hypot(B[1] - A[1], B[2] - A[2]);
    const Rc = (la * lb * lc) / (2 * Math.abs(cross));   // 外接圆半径 = 局部曲率半径
    const need = Math.max(st[i]!.rx, st[i]!.ry);
    if (need > Rc) {
      TUBE_WARN.push('站 ' + i + ' (z=' + B[2].toFixed(3) + ') 半径 ' + need.toFixed(3) + ' > 曲率半径 ' + Rc.toFixed(3));
    }
  }
  const verts: number[] = [];
  const ringAt: number[][] = [];
  for (let i = 0; i < n; i++) {
    const [, ty, tz] = tan[i]!;
    // 上向量 U = T × (1,0,0) = (0, tz, −ty)，归一化
    let uy = tz, uz = -ty;
    const L = Math.hypot(uy, uz) || 1;
    uy /= L; uz /= L;
    const idxs: number[] = [];
    for (let k = 0; k < seg; k++) {
      const a = (k / seg) * Math.PI * 2;
      const c = Math.cos(a), s = Math.sin(a);
      idxs.push(verts.length / 3);
      const si = st[i]!;
      verts.push(
        si.p[0] + si.rx * c,
        si.p[1] + si.ry * s * uy,
        si.p[2] + si.ry * s * uz
      );
    }
    ringAt.push(idxs);
  }
  const idx: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < seg; k++) {
      const k2 = (k + 1) % seg;
      const a = ringAt[i]![k]!, b = ringAt[i]![k2]!, c = ringAt[i + 1]![k2]!, d = ringAt[i + 1]![k]!;
      idx.push(a, b, c, a, c, d);
    }
  }
  if (caps) {
    // 两端扇面封盖（rump / 鼻端），避免开口
    const c0 = verts.length / 3;
    const s0 = st[0]!, sn = st[n - 1]!;
    verts.push(s0.p[0], s0.p[1], s0.p[2]);
    const c1 = verts.length / 3;
    verts.push(sn.p[0], sn.p[1], sn.p[2]);
    for (let k = 0; k < seg; k++) {
      const k2 = (k + 1) % seg;
      idx.push(c0, ringAt[0]![k2]!, ringAt[0]![k]!);
      idx.push(c1, ringAt[n - 1]![k]!, ringAt[n - 1]![k2]!);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  g.setIndex(idx);
  g.computeVertexNormals();     // 索引化后求平均法线 ⇒ 平滑着色；push() 再去索引化
  return g;
}

/**
 * 沿 XY 面弧线扫掠矩形截面（P4-PROC-ARCPAD，马鞍专用）。
 *
 * 🔴 为什么不用 `tubeGeo`：它的帧假设「脊线落在 x=0 面内」（侧向量恒取 +x）。
 *    马鞍的脊线是**横跨马背的 XY 弧**，硬套会把截面拧成麻花。
 * 为什么不用几段直板拼：直板贴圆弧，边缘必然翘起（实测 3 段时外缘离背弧 2cm）。
 *
 * @param arc 弧线站点 [[x,y],...]（沿脊线顺序）
 * @param cx,cy 弧心（法向由此向外）
 * @param th 板厚
 * @param z0,z1 板在 z 向的跨度
 */
function arcPad(arc: Array<[number, number]>, cx: number, cy: number, th: number, z0: number, z1: number, inward = th / 2): THREE.BufferGeometry {
  const n = arc.length;
  const verts: number[] = [];
  const rings: number[][] = [];
  for (const [px, py] of arc) {
    const dx = px - cx, dy = py - cy;
    const L = Math.hypot(dx, dy) || 1;
    const ux = dx / L, uy = dy / L;
    const i0 = verts.length / 3;
    // 截面四角：内-后 / 内-前 / 外-前 / 外-后
    // 剖面沿法向从 −inward 到 +(th−inward)：inward=0 时整块板落在曲面之外
    const a0 = -inward, a1 = th - inward;
    verts.push(px + ux * a0, py + uy * a0, z0);
    verts.push(px + ux * a0, py + uy * a0, z1);
    verts.push(px + ux * a1, py + uy * a1, z1);
    verts.push(px + ux * a1, py + uy * a1, z0);
    rings.push([i0, i0 + 1, i0 + 2, i0 + 3]);
  }
  const idx: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < 4; k++) {
      const k2 = (k + 1) % 4;
      const a = rings[i]![k]!, b = rings[i]![k2]!, c = rings[i + 1]![k2]!, d = rings[i + 1]![k]!;
      idx.push(a, b, c, a, c, d);
    }
  }
  const r0 = rings[0]!, rN = rings[n - 1]!;
  idx.push(r0[0]!, r0[2]!, r0[1]!, r0[0]!, r0[3]!, r0[2]!);
  idx.push(rN[0]!, rN[1]!, rN[2]!, rN[0]!, rN[2]!, rN[3]!);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function buildHorse(C: Palette): Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; tag?: string; bone?: string }> {
  const H: Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; tag?: string; bone?: string }> = [];
  // 🔴 L1（#71）：bone 参数只给四条腿；躯干/鞍/尾仍绑整马骨 horse（缺省）。
  const add = (geo: THREE.BufferGeometry, color: number[], ao = true, tag?: string, bone?: string) => {
    // 🔴 必须用 `applyMatrix4`，**不能用 `geo.scale()`**。
    //    `BufferGeometry.scale()` 只乘位置、**不动法线** —— 非等比缩放下法线是错的，
    //    而 AO 正是拿 `normal.y` 算的（`0.74 + 0.26*(ny*0.5+0.5)`）⇒ 明暗全错。
    //    `applyMatrix4` 会用逆转置矩阵（normalMatrix）处理法线并归一化。
    //    几何已 translate 过 ⇒ 绕原点缩放会连位置一起放大，蹄底仍在 y=0。
    if (geo.applyMatrix4) geo.applyMatrix4(HORSE_SCALE_M); else geo.scale(HORSE_SX, HORSE_SY, HORSE_SZ);
    H.push({ geo, color, ao, tag, bone });
  };

  /**
   * ── 躯干 + 颈 + 头：**一条连续脊线扫掠**（P4-PROC-MOUNT5）──
   *
   * 🔴 这一版把「车削桶身 + 圆柱颈 + 球头 + 球吻」四件拼装**整体替换**成一张连续曲面。
   *    根因不是某件尺寸不对，而是拼装式建模在接缝处必然出现「半径突变 + 轴向突变 + 截面形状突变」
   *    —— 三样同时变，怎么调参数都有台阶。L3 判「衔接太突兀、整体不像马」是对的。
   *
   * 脊线（x 恒为 0，侧视轮廓）从臀尾 → 桶身 → 胸 → 颈根 → 颈 → 枕 → 面 → 鼻端，14 站：
   *   · 桶身 y 0.334 / ry 0.098 ⇒ 放大后 x 向 0.234、y 向 0.298（宽高比 0.79，真马级）
   *   · 颈段每站 y 递增、z 递减推进，半径 0.050 → 0.032 连续收
   *   · 头部靠 **ry > rx**（0.046 vs 0.030）做"窄而深"的马头截面，不是圆管
   *   · **鼻端不另加球**：直接由末站收到 rx 0.020 / ry 0.024 —— 这就是"马鼻子太突出"的解
   */
  const BODY: Array<{ p: [number, number, number]; rx: number; ry: number }> = [
    { p: [0, 0.330, -0.190], rx: 0.030, ry: 0.034 },   // 臀尾
    { p: [0, 0.332, -0.160], rx: 0.062, ry: 0.070 },   // 后臀
    { p: [0, 0.334, -0.100], rx: 0.084, ry: 0.092 },   // 臀
    { p: [0, 0.334, -0.020], rx: 0.090, ry: 0.098 },   // 桶身最粗
    { p: [0, 0.336, 0.060], rx: 0.090, ry: 0.098 },   // 桶身
    { p: [0, 0.344, 0.140], rx: 0.082, ry: 0.092 },   // 胸
    { p: [0, 0.368, 0.190], rx: 0.062, ry: 0.072 },   // 肩
    { p: [0, 0.408, 0.228], rx: 0.050, ry: 0.058 },   // 颈根
    { p: [0, 0.458, 0.262], rx: 0.043, ry: 0.052 },   // 颈中
    { p: [0, 0.506, 0.292], rx: 0.036, ry: 0.044 },   // 颈上
    // 🔴 P4-PROC-POLL：颈首**必须收细到 0.034**。
    //    颈→头在很短的距离里要转 ~58°，若此处 ry 仍是 0.043（比转弯半径还大），
    //    管在颈脊内侧**自交**，挤出褶皱 —— 上一版"马头更丑"的主因就是这个，不是轮廓点选错。
    { p: [0, 0.540, 0.320], rx: 0.030, ry: 0.034 },   // 颈首（收细，为转折让半径）
    { p: [0, 0.552, 0.352], rx: 0.030, ry: 0.032 },   // 枕（耳位，切线近水平）
    // ── 头：下颌线近乎平、额线向下斜 —— 这才是马头的轮廓 ──
    { p: [0, 0.545, 0.382], rx: 0.030, ry: 0.040 },   // 颊（下颌最深）
    { p: [0, 0.531, 0.408], rx: 0.027, ry: 0.034 },   // 眼
    { p: [0, 0.519, 0.432], rx: 0.023, ry: 0.026 },   // 鼻梁
    { p: [0, 0.510, 0.450], rx: 0.016, ry: 0.017 }    // 唇
  ];
  // 🔴 #86 阶段 B：连续脊线按语义拆 3 段改绑真骨（躯干/N 颈/N 头）——观感需真头颈表演。
  //    拆分点在「颈首→枕」(站 10→11)：该处本就是 58° 转向、半径最小 0.034，
  //    接缝藏在转折内侧；两段各自封盖（tubeGeo 第三参 true）⇒ +2 端盖 ≈ +24 tri。
  add(tubeGeo(BODY.slice(0, 11), 12, true), C.leather);                     // 躯干+颈 → horse
  add(tubeGeo(BODY.slice(10, 12), 12, true), C.leather, true, undefined, 'horseNeck'); // 颈首+枕 → 颈骨
  add(tubeGeo(BODY.slice(11), 12, true), C.leather, true, undefined, 'horseHead');     // 头 4 站 → 头骨
  // ── 肩球 / 臀球：把四条腿的根部接进躯干（给肩胛与后臀体积）──
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const g = sph(0.048, 8, 4); g.scale(1.0, 1.25, 1.25);
    g.translate(sx * 0.058, 0.328, sz > 0 ? 0.148 : -0.130);
    add(g, C.leather);
  }
  /**
   * ── 耳：**从颅内长出的扁锥管** ──
   * 🔴 P4-PROC-EAR2（回应「耳与头衔接不顺滑」）：
   *    上一版是一枚三角锥**以某个角度插进曲面**，两者的交线是一条生硬的椭圆，
   *    而且锥的轴线与头表面的法线不重合，看着就是"戳上去的"。
   *    改成 `tubeGeo` 扁锥：**起点埋在颅内**（y 0.556），逐站收细到尖，
   *    轴线取"颅内点 → 耳尖"的径向，交线自然落在头表面上、且与耳壁相切。
   *    截面 rx = 耳宽、ry = 耳厚（扁），所以还是三角耳片而不是圆管。
   */
  for (const sx of [-1, 1]) {
    add(tubeGeo([
      { p: [sx * 0.016, 0.556, 0.348], rx: 0.019, ry: 0.009 },   // 颅内起点（埋住）
      { p: [sx * 0.020, 0.582, 0.344], rx: 0.017, ry: 0.008 },
      { p: [sx * 0.023, 0.606, 0.338], rx: 0.012, ry: 0.006 },
      { p: [sx * 0.025, 0.628, 0.332], rx: 0.002, ry: 0.002 }    // 耳尖
    ], 6, true), C.leather, true, undefined, sx < 0 ? 'horseEarL' : 'horseEarR');
    // pre-mirror sx=-1 → 世界 +x；horseEarL x=-0.024 → 骨位取反世界 +x ⇒ sx=-1 绑 horseEarL
  }
  // ── 眼：深色小球，夹在眉弓与颊之间（#86 B：随头骨）──
  for (const sx of [-1, 1]) { const g = sph(0.008, 6, 4); g.translate(sx * 0.027, 0.536, 0.404); add(g, C.dark, false, undefined, 'horseHead'); }
  // ── 鼻孔 ×2（鼻端两侧微陷）──
  for (const sx of [-1, 1]) { const g = sph(0.006, 6, 4); g.translate(sx * 0.014, 0.514, 0.440); add(g, C.dark, false, undefined, 'horseHead'); }
  // ── 口线（唇下横缝）──
  { const g = box(0.020, 0.005, 0.012); g.translate(0, 0.497, 0.448); add(g, C.dark, false, undefined, 'horseHead'); }
  // ── 额毛（两耳之间向前垂的一小撮）──
  { const g = box(0.024, 0.032, 0.013); g.rotateX(-0.42); g.translate(0, 0.574, 0.346); add(g, C.wood, true, undefined, 'horseHead'); }
  // ── 鬃：沿颈脊一条窄带（跟着颈段站点走，不再是一根方条）──
  for (let i = 7; i < 11; i++) {
    const a = BODY[i]!, b = BODY[i + 1]!;
    const gy0 = a.p[1] + a.ry * 0.92, gy1 = b.p[1] + b.ry * 0.92;
    const dz = b.p[2] - a.p[2], dy = gy1 - gy0;
    const len = Math.hypot(dz, dy);
    const g = box(0.020, 0.016, len);
    g.rotateX(-Math.atan2(dy, dz));
    g.translate(0, (gy0 + gy1) / 2, (a.p[2] + b.p[2]) / 2);
    // 鬃根 2 段随躯干、近头 2 段随颈（#86 B）
    add(g, C.wood, true, undefined, i >= 9 ? 'horseNeck' : 'horse');
  }
  // 额饰（枕后一条束带）随头
  { const g = box(0.030, 0.010, 0.020); g.translate(0, 0.585, 0.360); add(g, C.clothLight, true, undefined, 'horseHead'); }
  /**
   * ── 鞍 + 鞯 ──
   * 🔴 P4-PROC-SADDLE（回应「马鞍太厚，骑兵看上去根本没坐稳」）：
   *    原来鞍是一枚 **r 0.072–0.078、厚 0.042 的圆盘**，比马背宽、还厚 ⇒ 读成"垫了个厚坐垫"，
   *    人坐在垫子上当然不像坐在马背上。
   *    改成 **贴背的鞯（0.012 厚）+ 薄座（0.018 厚）**，总厚 0.030（原 0.042），
   *    宽度收到 0.150/0.120（马背平区之内），并把载员下沉 12mm 让甲裙咬进鞍面 —— 那才"坐稳"。
   */
  /**
   * 🔴 P4-PROC-SADDLE3（回应「马鞍反了，应当是扣在马背上的弧形」）：
   *    v2 用三段直板，**倾角符号写反**成了"碗"；而且直板贴圆背，外缘必然翘起（实测离背 2cm）。
   *    现在改 `arcPad`：沿马背真实椭圆弧（y = 0.334 + 0.098·√(1−(x/0.090)²)）扫掠矩形截面，
   *    7 站 × 16mm 厚 ⇒ 内外面都贴着背弧，**没有一段是直的**，也就不存在"反"的可能。
   */
  add(arcPad([
    [-0.075, 0.3882], [-0.050, 0.4154], [-0.025, 0.4282], [0, 0.432],
    [0.025, 0.4282], [0.050, 0.4154], [0.075, 0.3882]
  ], 0, 0.334, 0.016, -0.082, 0.072, 0), C.cloth, true, 'saddle');
  // ── 腿 ×4：上段 → 膝球 → 下段 → 球节球 → 系部 → 蹄（整体加粗约 15%）──
  // 🔴 L1（#71）：整条腿（6 件）绑同一根分腿骨，实现对角步；tri 不变（只改 bone 字符串）。
  //    整件 X 镜像在后 ⇒ pre-mirror 的 sx=-1 落到世界 +x：bone 名按世界左右取。
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const x = sx * 0.062, z = sz > 0 ? 0.152 : -0.137;
    const bone = (sz > 0 ? 'horseFore' : 'horseHind') + (sx < 0 ? 'L' : 'R');
    { const g = cyl(0.031, 0.025, 0.140, 10, false); g.translate(x, 0.245, z); add(g, C.leather, true, undefined, bone); }
    { const g = sph(0.027, 8, 4); g.translate(x, 0.177, z); add(g, C.leather, true, undefined, bone); }
    { const g = cyl(0.022, 0.019, 0.110, 10, false); g.translate(x, 0.122, z); add(g, C.leather, true, undefined, bone); }
    { const g = sph(0.022, 8, 4); g.translate(x, 0.065, z); add(g, C.leather, true, undefined, bone); }
    { const g = cyl(0.020, 0.019, 0.030, 8, false); g.translate(x, 0.048, z + 0.004); add(g, C.dark, true, undefined, bone); }
    { const g = cyl(0.025, 0.030, 0.038, 10, false); g.translate(x, 0.019, z + 0.006); add(g, C.dark, true, undefined, bone); }
  }
  /**
   * ── 尾 ──
   * 🔴 P4-PROC-TAIL（回应「马尾位置和形态不对」）：
   *    原来是一条 0.200 长的**单段直锥**、中心在 z −0.250 —— 而马臀后缘在 z −0.190，
   *    尾巴有 6cm 悬在臀外，且直锥读成"一根棍子"。
   *    改成三段：**尾根接在臀脊上（z −0.176，已嵌进躯干）→ 中段 → 尾梢**，
   *    先陡后缓地垂到 y 0.120（马腹以下），三段首尾相接（G3 逐段可验）。
   */
  add(tubeGeo([
    { p: [0, 0.378, -0.166], rx: 0.030, ry: 0.030 },   // 尾根：**起点在臀体内**，接缝天然消失
    { p: [0, 0.340, -0.202], rx: 0.029, ry: 0.029 },
    { p: [0, 0.280, -0.226], rx: 0.024, ry: 0.024 },
    { p: [0, 0.205, -0.240], rx: 0.016, ry: 0.016 },
    { p: [0, 0.132, -0.248], rx: 0.007, ry: 0.007 }
  ], 8, true), C.wood, true, undefined, 'horseTail');
  return H;
}

// ---------------------------------------------------------------------------
// K 席位 + 帅旗（P4-PROC-KSEAT）· 绑 root 骨、不新增骨、并入同一 mesh
// ---------------------------------------------------------------------------

/**
 * 席位：**单层座台** + 座垫 + 座屏 + 两翼 + 侧扶手。绑 `root`（静止）。
 *
 * 🔴 P4-PROC-SEAT v2（回应 L3「席位也不用做成两层」）：
 *    上一版是「一级台 0.600×0.600（0–0.140）+ 二级台 0.440×0.440（0.140–0.260）+ 座垫 + 脚踏」，
 *    外加一个脚踏 —— 一眼就是三级台阶的塔式基座，把 K 围得局促。
 *    现在只留**一层**：座台 0–`DECK_TOP`，座垫压在其上到 `SEAT_TOP`，
 *    **坐姿脚底正好踩在座台台面上**，不需要脚踏。
 *
 * 高度不是拍的，是从坐姿实测反推的（见 P4-PROC-SEAT 的注释推导）：
 *   座垫顶 = 坐姿臀（甲裙下摆）落点 = 0.242
 *   座台顶 = 坐姿脚底 = 0.125
 *   ⇒ 座垫厚 0.117（既是座垫也是"抬高座面"的实体，视觉上是座不是台阶）
 */
/**
 * 席位：**单层须弥座式台** + 座垫 + 大座屏 + 侧扶手（手可搭）。绑 `root`（静止）。
 *
 * 🔴 P4-PROC-SEAT v3（回应 L3「将/帅双手应在扶手上、坐姿要威严不要局促；席位要更庄重厚重，
 *    随体型一起放大」）：
 *
 * 1) **扶手高度不是拍的，是从手臂几何反解出来的**。臂只有一根骨（无肘），
 *    绕 Z 转 θ 时手中心落点 = 肩 + Rz(θ)·(手−肩)。代入 figureScale 1.26 的实测臂长 0.2047：
 *      θ=0.35 → 手 (0.208, 0.378)｜θ=0.50 → 手 (0.233, 0.392)｜θ=0.60 → 手 (0.251, 0.405)
 *    取 θ=0.50 ⇒ 手底 0.370 ⇒ **扶手顶必须正好 0.370**，手才真的搭上而不是悬在半空。
 * 2) **整体随体型放大**：台面 0.520×0.560 → 0.660×0.640，座垫 0.340 → 0.400，
 *    座屏 0.500×0.300 → 0.560×0.360。加**圭角**（更宽的底脚 0.700×0.680）+ 台面压边
 *    ⇒ 单层但有须弥座的厚重感，不是三级台阶。
 * 3) 座台顶仍 = 坐姿脚底 0.125（A8 锁住），座垫顶仍 = 坐姿臀 0.242，两个高度不能动。
 */
const DECK_TOP = 0.125;
/**
 * 座面顶。**不是审美数值，是坐姿几何反推的**：
 * 坐姿大腿轴在 y 0.353、腿半径 0.043*1.26 ⇒ 大腿底 0.310。
 * 座面顶取 0.335（**实测**大腿底 0.337，压入 2mm）—— 这个数不能用"大腿轴 0.353 − 半径 0.043"去算，
 * 实测最低点是 0.337（大腿绕髋转 80° 后最低处在中段而非膝端），A11 会卡住。
 * 🔴 上一版座面 0.242，比大腿底低 6.8cm ⇒ 大腿悬空、膝盖抬到座面之上，读起来就是"腿屈缩着"。
 */
const SEAT_TOP = 0.335;
/** 扶手顶 = 手底（臂外展 θ=0.80 的反解值）；改臂角必须同步改这里，A10 会卡住 */
const ARMREST_TOP = 0.437;
const ARMREST_X = 0.298;

/**
 * 席位：**单层台 + 须弥座** + 大座屏 + **虎头宽扶手**。绑 `root`（静止）。
 *
 * 🔴 P4-PROC-SEAT v5（回应 L3「扶手太细、席位不够庄重、可以考虑虎头扶手」）：
 * 1) 扶手从 **0.028×0.028 的细条**改成 **0.070×0.055 的宽梁**，外移到 ±0.298，
 *    顶面抬到 **0.437**（臂角同步 θ 0.80→0.95，手底 0.4367 正好压上去）；
 * 2) 前端加**虎头**：圆颅 + 吻 + 双耳，约 +272 tri/座 —— 龙椅的做法，但用虎不用龙；
 * 3) 座面 0.420→**0.470**，须弥座各层等比放宽，屏风抬到 **1.096**（原先 0.912，
 *    矮于帅的头顶太多，压不住场面）。
 */
function buildDais(C: Palette): Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; tag?: string; bone?: string }> {
  const D: Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; tag?: string; bone?: string }> = [];
  // 🔴 #140：席位"家具"（须弥座/座屏/扶手）绑 `seat`，**台面 2 件绑 `seatBase`**；
  //    两骨由 applySeatVisibility 同步缩放 ⇒ 整体消失（用户 L3 要求）。
  //    A5 支撑载体口径（root→root|seatBase）由 QA 同步；v=1 时台面坐标逐位不变。
  //    flag 座在 buildBanner 里绑 seatBase（旗骨 banner 本体不动）。tag 保留供判据用。
  const add = (geo: THREE.BufferGeometry, color: number[], ao = true, tag?: string, bone?: string) => D.push({ geo, color, ao, tag, bone });
  const SEAT = 'seat', BASE = 'seatBase';
  // ── 台（唯一一层，顶 = DECK_TOP = 坐姿脚底）── 绑 seatBase（随席位整体消隐）
  { const g = box(0.720, 0.113, 0.700); g.translate(0, 0.0565, -0.020); add(g, C.clothDeep, true, undefined, BASE); }
  { const g = box(0.740, 0.012, 0.720); g.translate(0, 0.119, -0.020); add(g, C.bronzeDark, true, undefined, BASE); }
  // ── 须弥座（圭角 → 下枋 → 束腰 → 上枋 → 座面），顶 = SEAT_TOP ── 绑 seat
  { const g = box(0.540, 0.035, 0.500); g.translate(0, 0.1375, -0.110); add(g, C.bronzeDark, true, undefined, SEAT); }
  { const g = box(0.510, 0.026, 0.470); g.translate(0, 0.168, -0.110); add(g, C.clothDeep, true, undefined, SEAT); }
  { const g = box(0.450, 0.122, 0.410); g.translate(0, 0.242, -0.110); add(g, C.bronzeDark, true, undefined, SEAT); }
  { const g = box(0.520, 0.024, 0.470); g.translate(0, 0.315, -0.110); add(g, C.clothDeep, true, undefined, SEAT); }
  { const g = box(0.470, 0.008, 0.420); g.translate(0, 0.331, -0.110); add(g, C.bronze, true, 'seat', SEAT); }
  // ── 座屏：屏座 + 屏面（抬到 1.040）+ 屏顶 + 四道屏纹 ── 绑 seat
  { const g = box(0.180, 0.110, 0.060); g.translate(0, 0.335, -0.250); add(g, C.bronzeDark, true, undefined, SEAT); }
  { const g = box(0.660, 0.660, 0.042); g.translate(0, 0.710, -0.255); add(g, C.clothDeep, true, undefined, SEAT); }
  { const g = box(0.700, 0.056, 0.064); g.translate(0, 1.068, -0.255); add(g, C.bronze, true, undefined, SEAT); }
  for (const dx of [-0.220, -0.075, 0.075, 0.220]) { const g = box(0.036, 0.560, 0.014); g.translate(dx, 0.710, -0.278); add(g, C.bronze, true, undefined, SEAT); }
  // ── 虎头宽扶手 ×2 + 立柱 ── 绑 seat
  for (const sx of [-1, 1]) {
    { const g = box(0.070, 0.055, 0.330); g.translate(sx * ARMREST_X, ARMREST_TOP - 0.0275, -0.090); add(g, C.bronze, true, 'armrest', SEAT); }
    { const g = box(0.052, 0.262, 0.052); g.translate(sx * ARMREST_X, 0.2515, 0.020); add(g, C.bronzeDark, true, undefined, SEAT); }
    // 虎头：颅 + 吻 + 双耳
    { const g = sph(0.042, 8, 6); g.scale(1.0, 0.92, 1.15); g.translate(sx * ARMREST_X, 0.432, 0.098); add(g, C.bronze, true, undefined, SEAT); }
    { const g = box(0.042, 0.032, 0.034); g.translate(sx * ARMREST_X, 0.424, 0.142); add(g, C.bronzeDark, true, undefined, SEAT); }
    for (const ex of [-1, 1]) { const g = box(0.013, 0.017, 0.011); g.translate(sx * ARMREST_X + ex * 0.021, 0.470, 0.088); add(g, C.bronzeDark, true, undefined, SEAT); }
  }
  return D;
}

/**
 * 🔴 建模复用：两名召唤侍卫直接取 A 的完整 ProcPart（L2 甲 / 5 排甲 / 盆领 / 甲胫 / 竖持殳 /
 *   加大披膊 / 半球巾帻），逐件改绑 `guardN_` 前缀并平移站位 dx=±0.28、dz=0.02（与 crewChain
 *   链根 hips 的偏移同源）。不再手搓简化素体；只保留 #159 的 3 件 tag='sword' 程序化剑。
 *   ⚠️ G-X6 靠 tag='sword' 筛真顶点判「峰帧剑尖进 victim bbox」——剑件绝不可删。
 *   全部顶点仍 push 进 K 的同一个 SkinnedMesh ⇒ 1 Skeleton / 1 dc；不改 BONES_EXTRA.K 骨链。
 *   `buildParts('r','A')` 的几何与 A 本体逐位相同（含 4 件殳）；只换骨名和站位，不改缩放。
 */
function buildGuards(C: Palette): Array<{ geo: THREE.BufferGeometry; color: number[]; bone: string; tag?: string }> {
  const G: Array<{ geo: THREE.BufferGeometry; color: number[]; bone: string; tag?: string }> = [];
  const put = (geo: THREE.BufferGeometry, color: number[], bone: string, tag?: string) => G.push({ geo, color, bone, tag });
  const A = buildParts('r', 'A');
  for (const n of [1, 2]) {
    const dx = n === 1 ? -0.28 : 0.28, dz = 0.02;
    const P = 'guard' + n + '_';
    // ① A 造型逐件重绑：几何 clone 后只平移站位，骨名加本员前缀；tag 原样保留（甲件可测）。
    for (const q of A) {
      const g = q.geo.clone();
      g.translate(dx, 0, dz);
      put(g, q.color, P + q.bone, q.tag);
    }
    // 🔴 #159 程序化剑 3 件/卫（刃+格+柄 ≈36tri），仍绑 guardN_spear 骨名（不改 subGroups/visibility 契约）。
    //    与 A 的殳同骨 ⇒ 彼此相交过 G3；tag='sword' 供 G-X6「剑刃峰帧进 victim bbox」真顶点判据筛。
    //    坐标与旧实现逐位一致（含 dz+0.030）：summonAnchors 的局部剑尖偏移 0.264 依赖该高度。
    { const g = box(0.014, 0.240, 0.010); g.translate(dx + 0.106, 0.430, dz + 0.030); put(g, C.steel, P + 'spear', 'sword'); }
    { const g = box(0.070, 0.010, 0.014); g.translate(dx + 0.106, 0.310, dz + 0.030); put(g, C.bronzeDark, P + 'spear', 'sword'); }
    { const g = box(0.014, 0.060, 0.014); g.translate(dx + 0.106, 0.280, dz + 0.030); put(g, C.leather, P + 'spear', 'sword'); }
  }
  // A 母版几何只用于 clone，push 后由装配循环释放；此处先回收母版本身（零残留 GPU/CPU 资产）。
  for (const q of A) if (q.geo.dispose) q.geo.dispose();
  return G;
}

/**
 * 🔴 #140：B 召唤陨石的程序化几何（零外部资产）。主岩 Icosahedron(r=0.22,detail=0)=20 tri，
 *    加 4 块碎岩（各 box 12tri）≈68 tri。所有件绑 `meteor` 骨且彼此重叠 ⇒ G3 同骨连通。
 *    几何中心 = 骨 rest (0,1.78,0.10)；动作侧写 subGroups.meteor.position.y 直接砸落。
 * 🔴 用户 2026-12-09 L3「陨石放大一倍」：主岩半径 0.110→0.220、碎岩 r/偏移同比 ×2，
 *    骨 rest 与落点不动（击杀锚点/victim 定位红线不受影响）；tri 数不变（缩放不改拓扑）。
 */
function buildMeteor(C: Palette): Array<{ geo: THREE.BufferGeometry; color: number[]; bone: string; tag?: string }> {
  const M: Array<{ geo: THREE.BufferGeometry; color: number[]; bone: string; tag?: string }> = [];
  const put = (geo: THREE.BufferGeometry, color: number[], tag?: string) => M.push({ geo, color, bone: 'meteor', tag });
  const CX = 0, CY = 1.78, CZ = 0.10; // 与 BONES_EXTRA.B.meteor rest 一致（G4 高度上限内）
  const METEOR_SCALE = 2;             // 用户 L3 放大一倍（线性尺寸 ×2，体积 ×8）
  // 主岩：二十面体，顶点微扰成不规则石块（确定性，无随机）
  {
    const g = new THREE.IcosahedronGeometry(0.110 * METEOR_SCALE, 0);
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const k = 1 + 0.12 * Math.sin(i * 2.7) + 0.08 * Math.cos(i * 5.1);
      p.setXYZ(i, p.getX(i) * k, p.getY(i) * k, p.getZ(i) * k);
    }
    p.needsUpdate = true; g.computeVertexNormals();
    g.translate(CX, CY, CZ);
    put(g, C.steel, 'meteor');
  }
  // 碎岩 ×4：贴主岩表面（bbox 与主岩相交，G3 成立）；偏移/尺寸同比放大，贴附关系不变
  const frag: Array<[number, number, number, number]> = [
    [0.075, 0.060, 0.020, 0.045], [-0.070, -0.040, 0.035, 0.040],
    [0.020, -0.080, -0.030, 0.038], [-0.035, 0.055, -0.045, 0.035]
  ];
  for (const [dx, dy, dz, r] of frag) {
    const g = box(r * METEOR_SCALE * 2, r * METEOR_SCALE * 1.6, r * METEOR_SCALE * 2);
    g.translate(CX + dx * METEOR_SCALE, CY + dy * METEOR_SCALE, CZ + dz * METEOR_SCALE);
    put(g, C.bronzeDark, 'meteor');
  }
  return M;
}

/** 帅旗：旗座 + 杆 + 杆箍 + 缚结 + 旗面（薄板，**不飘动**）。绑 `root`。 */
function buildBanner(C: Palette): Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; bone?: string }> {
  const B: Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; bone?: string }> = [];
  // 🔴 L1（#71）：旗座留 root（压在席位上、D-Z2 席位静止），杆+箍+缚结+旗面绑 banner 骨。
  const add = (geo: THREE.BufferGeometry, color: number[], ao = true, bone?: string) => B.push({ geo, color, ao, bone });
  // 🔴 #140：旗座绑 seatBase（随席位整体消隐）；旗杆/旗面仍绑 banner 骨、本体不动
  { const g = box(0.100, 0.090, 0.100); g.translate(0.300, 0.115, -0.290); add(g, C.bronzeDark, true, 'seatBase'); }  // 旗座（压住 Dais_Low 顶 0.14）
  { const g = cyl(0.012, 0.010, 1.560, 8, false); g.translate(0.300, 0.940, -0.290); add(g, C.wood, true, 'banner'); } // 杆 0.16–1.72
  for (const yy of [0.560, 1.480]) { const g = cyl(0.017, 0.017, 0.022, 8, false); g.translate(0.300, yy, -0.290); add(g, C.bronze, true, 'banner'); }
  { const g = box(0.040, 0.040, 0.040); g.translate(0.300, 1.640, -0.290); add(g, C.bronze, true, 'banner'); }        // 缚结
  { const g = box(0.300, 0.220, 0.006); g.translate(0.435, 1.500, -0.290); add(g, C.clothLight, true, 'banner'); }    // 旗面（红方朱红 / 黑方冷银）
  { const g = box(0.016, 0.220, 0.010); g.translate(0.306, 1.500, -0.290); add(g, C.bronze, true, 'banner'); }        // 旗面贴杆边
  return B;
}

// ---------------------------------------------------------------------------
// C 抛石车（P4-PROC-SIEGE）· 绑 root 骨、不新增骨、并入同一 mesh ⇒ 仍 1 dc
// ---------------------------------------------------------------------------

/**
 * 抛石车（砲车）：双轮底盘 + 双 A 架 + 顶轴 + 抛臂 + 石兜 + 两根曳索 + 石弹堆。
 *
 * 形制依据 `69 §9`：**C 的主体是器械，两炮兵在车前牵索操作** ⇒ 器械占 z<0.01、人占 z>0.09。
 * 全部构件绑 `root`：器械不随躯干摆动，且 `root` 是唯一「不参与姿态动画」的骨。
 *
 * 🔴 G3（无悬空件）要求「每件与同骨件 bbox 相交」⇒ 以下逐件压接，不许靠"看着贴近"：
 *    车轮↔轴↔纵梁↔横梁 / A 架腿↔纵梁 & 顶轴 / 抛臂↔顶轴 / 兜↔抛臂 / 石弹↔兜 / 石堆↔横梁。
 * 🔴 G1（垂直覆盖连续）要求 root 组 y 区间无缝 ⇒ 石弹 y0 0.818 必须落在兜 y1 0.8525 内。
 */
function buildCatapult(C: Palette): Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; bone?: string }> {
  const K: Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; bone?: string }> = [];
  // 🔴 L1（#71）：器械全件改绑 —— 车架件/贯通轴/顶轴/备用石弹绑 cart，
  //    抛臂+兜+石弹+曳索绑 throwArm，双轮绑 cannonWheelL/R。root 组在 C 内不再有件。
  const add = (geo: THREE.BufferGeometry, color: number[], ao = true, bone?: string) => K.push({ geo, color, ao, bone });
  const CART = 'cart', ARM = 'throwArm';

  // ── 底盘：2 纵梁（x ±0.20）+ 2 横梁（z -0.02 / -0.34）──
  for (const sx of [-1, 1]) { const g = box(0.055, 0.055, 0.40); g.translate(sx * 0.20, 0.075, -0.19); add(g, C.wood, true, CART); }
  for (const zz of [-0.02, -0.34]) { const g = box(0.46, 0.040, 0.050); g.translate(0, 0.100, zz); add(g, C.wood, true, CART); }
  // ── 车轮 ×2（轴沿 X）+ 贯通轴 ──
  for (const sx of [-1, 1]) {
    const g = cyl(0.078, 0.078, 0.042, 10, false); g.rotateZ(Math.PI / 2); g.translate(sx * 0.235, 0.078, -0.19);
    // pre-mirror sx=-1 → 世界 +x；cannonWheelL x=-0.235 → 骨位取反世界 +x ⇒ sx=-1 绑 cannonWheelL
    const wb = sx < 0 ? 'cannonWheelL' : 'cannonWheelR';
    add(g, C.leather, true, wb);
    // 🔴 L1 关节球：轮毂，盖住「轮↔轴」新骨接缝（G3：轮牙与毂同骨相交）。48 tri/球。
    const hub = sph(0.030, 8, 4); hub.translate(sx * 0.235, 0.078, -0.19); add(hub, C.bronzeDark, true, wb);
  }
  { const g = cyl(0.020, 0.020, 0.520, 8, false); g.rotateZ(Math.PI / 2); g.translate(0, 0.078, -0.19); add(g, C.bronzeDark, true, CART); }
  // ── 双 A 架：4 条腿汇于 (x ±0.185, 0.52, -0.19)；脚点 z -0.36 / -0.02 ──
  // 腿长 sqrt(0.43² + 0.17²) = 0.4624，倾角 atan(0.17/0.43) = 0.376
  const A_LEN = 0.4624, A_TILT = 0.376;
  for (const sx of [-1, 1]) {
    for (const [tilt, zc] of [[A_TILT, -0.275], [-A_TILT, -0.105]] as Array<[number, number]>) {
      const g = cyl(0.024, 0.030, A_LEN, 8, false); g.rotateX(tilt); g.translate(sx * 0.185, 0.305, zc);
      add(g, C.wood, true, CART);
    }
  }
  // 两 A 架之间的横撑（同时把 4 条腿在 bbox 上连成一片）
  for (const zz of [-0.275, -0.105]) { const g = box(0.40, 0.030, 0.030); g.translate(0, 0.305, zz); add(g, C.wood, true, CART); }
  // 顶轴（承抛臂）—— 绑 cart（G3：与 A 架腿 0.498–0.52 相交）
  { const g = cyl(0.022, 0.022, 0.440, 8, false); g.rotateZ(Math.PI / 2); g.translate(0, 0.520, -0.19); add(g, C.bronzeDark, true, CART); }
  // ── 抛臂：绕 (0,0.52,-0.19) 转，长端上后 0.34@35° / 短端下前 0.14@35° ──
  // 长端 (0, 0.7985, -0.385)，短端 (0, 0.4053, -0.1097)；长轴取 box 的 Y，rotateX(-0.611)
  { const g = box(0.040, 0.480, 0.040); g.rotateX(-0.611); g.translate(0, 0.6019, -0.2474); add(g, C.wood, true, ARM); }
  // 石兜 + 石弹（随抛臂转）
  { const g = box(0.085, 0.075, 0.085); g.translate(0, 0.815, -0.395); add(g, C.clothDeep, true, ARM); }
  { const g = sph(0.050, 8, 6); g.translate(0, 0.868, -0.400); add(g, C.bronzeDark, true, ARM); }
  // 🔴 #86 C：配重块（补建，挂 counterweight 骨 = 抛臂短端），随臂反向耦合 ≈12 tri
  { const g = box(0.090, 0.080, 0.090); g.translate(0, 0.405, -0.110); add(g, C.dark, true, 'counterweight'); }
  // ── 曳索 ×2：短端 → 车前（两炮兵牵索位）。牵索式抛石机，与"两兵操作"对得上 ──
  //    绑 throwArm：曳索上端接抛臂短端（随臂摆），与 arm box bbox 相交（G3）
  for (const sx of [-1, 1]) {
    const g = box(0.012, 0.299, 0.012); g.rotateX(1.929); g.translate(sx * 0.05, 0.3525, 0.030); add(g, C.leather, true, ARM);
    // 🔴 L1 关节球：曳索上端 ↔ 抛臂短端的接缝（G3：球与同骨 arm box bbox 相交）。48 tri/球。
    const knot = sph(0.028, 8, 4); knot.translate(sx * 0.05, 0.411, -0.10); add(knot, C.leather, true, ARM);
  }
  // ── 备用石弹堆 ×2（压在横梁上，y0 0.110 落入横梁 0.100–0.140）──
  for (const sx of [-1, 1]) { const g = sph(0.045, 6, 4); g.translate(sx * 0.12, 0.155, -0.34); add(g, C.dark, true, CART); }
  return K;
}

// ---------------------------------------------------------------------------
// R 车架（P4-PROC-CHARIOT）· 绑 root 骨、不新增骨、并入同一 mesh ⇒ 仍 1 dc
// ---------------------------------------------------------------------------

/**
 * 战车（轺车）：车厢（底板 + 两侧栏 + 前轼 + 后栏）+ 双辐轮 + 轴 + 双辕 + 衡 + 轭 + 旆。
 *
 * 关键尺寸（全部与 `figLift` 对齐）：
 *   轮心 y 0.180 / 轮半径 0.180 ⇒ 轮底正好 y=0（接地）：
 *   舆底板 y 0.180–0.225 ⇒ **底板顶 0.225 = `figLift`**，载员脚底正好踩在板上。
 *
 * 🔴 G3 连通链：轮牙↔毂↔辐（轮内自洽）、轮毂↔轴、轴↔底板、底板↔侧栏/前轼/后栏/前柱、
 *    底板↔辕↔衡↔轭、侧栏↔旆杆↔旆面。**轮牙 x 0.313–0.357 与底板 x ±0.30 不相交 ⇒
 *    必须靠"轴"把轮子接进车体**，否则 G3 直接报悬空。
 */
function buildChariot(C: Palette): Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; bone?: string }> {
  const H: Array<{ geo: THREE.BufferGeometry; color: number[]; ao?: boolean; bone?: string }> = [];
  // 🔴 L1（#71）：bone 只给轮牙/毂/辐；轴与车体仍绑 root（G3 连通链不变）。
  const add = (geo: THREE.BufferGeometry, color: number[], ao = true, bone?: string) => H.push({ geo, color, ao, bone });

  const WY = 0.180;       // 轮心高 = 轮半径 ⇒ 接地
  const WR = 0.175;       // 轮牙中心线半径（tube 0.022 ⇒ 内 0.153 / 外 0.197）
  const WZ = -0.09;       // 轴位 z
  const WX = 0.335;       // 轮位 x

  // ── 轮 ×2：轮牙（torus）+ 毂 + 3 根贯径辐（视觉 6 辐）──
  // pre-mirror sx=-1 → 世界 +x；BONES 的 wheelL x=-0.335 → 骨位取反后世界 +x ⇒ sx=-1 绑 wheelL
  for (const sx of [-1, 1]) {
    const wb = sx < 0 ? 'wheelL' : 'wheelR';
    { const g = new THREE.TorusGeometry(WR, 0.022, 5, 14); g.rotateY(Math.PI / 2); g.translate(sx * WX, WY, WZ); add(g, C.leather, true, wb); }
    { const g = cyl(0.042, 0.042, 0.070, 8, false); g.rotateZ(Math.PI / 2); g.translate(sx * WX, WY, WZ); add(g, C.bronzeDark, true, wb); }
    for (let k = 0; k < 3; k++) {
      const g = box(0.016, 0.340, 0.016); g.rotateX(k * Math.PI / 3); g.translate(sx * WX, WY, WZ); add(g, C.wood, true, wb);
    }
  }
  // ── 轴（贯通两轮毂）──
  { const g = cyl(0.026, 0.026, 0.740, 8, false); g.rotateZ(Math.PI / 2); g.translate(0, WY, WZ); add(g, C.bronzeDark); }
  // ── 舆底板（顶面 0.225 = figLift）──
  { const g = box(0.660, 0.045, 0.480); g.translate(0, 0.2025, -0.08); add(g, C.wood); }
  // 底板横筋（视觉分块 + 与轴压接）
  { const g = box(0.680, 0.018, 0.030); g.translate(0, 0.196, WZ); add(g, C.bronzeDark); }
  // ── 两侧栏（栏板 + 栏顶压条）+ 前柱 ──
  for (const sx of [-1, 1]) {
    { const g = box(0.032, 0.200, 0.480); g.translate(sx * 0.314, 0.290, -0.08); add(g, C.wood); }
    { const g = box(0.044, 0.024, 0.480); g.translate(sx * 0.314, 0.402, -0.08); add(g, C.bronze); }
    { const g = box(0.026, 0.200, 0.026); g.translate(sx * 0.290, 0.310, 0.144); add(g, C.wood); }
  }
  // ── 前轼 + 后栏 ──
  { const g = box(0.660, 0.028, 0.032); g.translate(0, 0.400, 0.144); add(g, C.bronze); }
  { const g = box(0.660, 0.028, 0.032); g.translate(0, 0.340, -0.304); add(g, C.bronze); }
  // ── 单辕（辀，居中）+ 衡 + 双轭 ──
  // U0001f534 P4-PROC-CHARIOT2：马放大后每匹半宽 0.099、并排在 ±0.155
  //    ⇒ 内侧只剩 0.112 的缝，原来的双辕（±0.155）正好插在马身里。
  //    秦车本来就是单辕居中（辀）—— 既合史实，也避开了穿插。
  // 辀：从轴（y 0.190, z −0.090）斜上到衡（y 0.620, z 0.720），长 0.917、倾 −0.489
  // 🔴 衡必须抬到**鬐甲之上**（马放大后桶顶到 0.646）：原来 y 0.440 是从马胸中间穿过去的
  { const g = box(0.048, 0.048, 0.917); g.rotateX(-0.489); g.translate(0, 0.405, 0.315); add(g, C.wood); }
  { const g = box(0.440, 0.036, 0.036); g.translate(0, 0.620, 0.720); add(g, C.bronzeDark); }
  for (const sx of [-1, 1]) { const g = box(0.028, 0.150, 0.028); g.translate(sx * 0.145, 0.545, 0.720); add(g, C.bronzeDark); }
  // ── 旆（旗）：杆压在侧栏上，旗面向车前伸 ──
  /**
   * 旆杆的**顶端高度**承担 R 档剪影顶（`72 §4.4` 要求 R/C 档高于 N 档）。
   * 原来杆顶只到侧栏上方一点，正面投影被 N 的骑手冠顶压过；改从栏内同一底点
   * 向上延伸至旗顶 1.000，既不加骨/不加面（仍是同一根 cyl + 同一片 box），
   * 也不动载员脚下的车舆底板与 figLift。形制出处：`60 §2.7` R 车「旆」。
   */
  { const g = cyl(0.008, 0.008, 0.820, 6, false); g.translate(0.314, 0.590, -0.300); add(g, C.wood); }
  { const g = box(0.006, 0.150, 0.160); g.translate(0.314, 0.915, -0.220); add(g, C.clothLight); }
  return H;
}

// ---------------------------------------------------------------------------
// 装配
// ---------------------------------------------------------------------------

export interface ProcRigOpts {
  lodLevel?: number;
  /** 关掉 AO 烘色（做 A/B 对比截图用） */
  noAO?: boolean;
  glyph?: string;
  topY?: number;
}

/**
 * 🔴 悔棋卡顿根治（2026-12-10）：把几何装配结果按 (type, side, noAO) 缓存。
 * 为什么只缓存几何、不缓存整枚 SkinnedMesh：three r185 的 SkinnedMesh.copy()
 * 执行 `this.skeleton = source.skeleton`（骨骼被共享）—— clone 整枚会让同类棋子同步动画。
 * BufferGeometry 是静态顶点数据，多 Mesh 共享是 three 的标准用法、零语义变化；
 * 骨骼树 / Skeleton / root 层级 / 材质仍逐实例新建，动画与消散完全独立。
 * 触发点：rebuildPieces() 每步悔棋全量重建 32 枚，实测 600–800ms 主线程阻塞。
 */
const PROC_GEO_CACHE = new Map<string, { geo: THREE.BufferGeometry, tri: number, parts: Acc['parts'] }>();
function _buildProcGeo(type: string, side: string, noAO: boolean, BI: Record<string, number>): { geo: THREE.BufferGeometry, tri: number, parts: Acc['parts'] } {
  const key = type + '|' + side + '|' + (noAO ? '1' : '0');
  const hit = PROC_GEO_CACHE.get(key);
  if (hit) return hit;
    const acc = newAcc(BI);
    // 弓手：先由姿势算拉距，再建几何（箭/弦长度必须跟右手走）
    const crewBow = resolveCrewPose((SPECS[type] as any)?.crewPose?.bow);
    const bowDraw = crewBow && crewBow.armL && crewBow.armR
      ? armChain(-1, crewBow.armL, crewBow.foreL).palm.distanceTo(armChain(1, crewBow.armR, crewBow.foreR).palm)
      : 0.24;
    const parts = buildParts(side, type, bowDraw);
    const SP2: ProcSpec = SPECS[type] || (SPECS.P as ProcSpec);
    const pal = paletteFor(side, type);
    // 人形复制（C 2 人 / R 3 人）；缺省 1 人@原点。
    // ⚠️ 已知简化：多个人形共用同一套骨（刚性单骨），待机动画会同步摆动；
    //    7 格视距下不可辨。要做逐人骨链需再扩 BONES，本轮不做。
    const figs = (SP2.figures && SP2.figures.length) ? SP2.figures : [{ dx: 0, dz: 0, dy: 0 }];
    for (let fi = 0; fi < figs.length; fi++) {
      const f = figs[fi] as { dx: number; dy?: number; dz: number; role?: string };
      // 车战分械：带 role 标的构件只发给同 role 的载员；载员本身没有 role（P/A/B/N/C）则全部接收。
      const fRole = f.role;
      // 甲胄四级：轻装员（R 弓手）只剥甲片，人形底与其余两人共用同一套 L1 构件。
      const light = !!fRole && (ARMOR_UNARMORED_ROLES as readonly string[]).indexOf(fRole) >= 0;
      const pose = (SP2.crewPose && fRole) ? resolveCrewPose(SP2.crewPose[fRole]) : null;
      for (const p of parts) {
        if (p.role && fRole && p.role !== fRole) continue;
        if (light && p.tag && (ARMOR_PLATE_TAGS as readonly string[]).indexOf(p.tag) >= 0) continue;
        if (!light && p.tag === ARMOR_TAGS.light) continue;
        let g = p.geo;
        // 🔴 P4-MOTION-06/08：肘骨、腕骨加入后，**前臂件与手件必须与对应上臂同受这个烘焙旋转**，
        //    否则车战的弓手/戈兵会出现「上臂转了、前臂/手没转」的断臂（R 的 G3 + A14 会抓出来）。
        const isArmL = p.bone === 'armL' || p.bone === 'forearmL' || p.bone === 'handL';
        const isArmR = p.bone === 'armR' || p.bone === 'forearmR' || p.bone === 'handR';
        const isForeL = p.bone === 'forearmL' || p.bone === 'handL';
        const isForeR = p.bone === 'forearmR' || p.bone === 'handR';
        const isFootL = p.bone === 'footL';
        const isFootR = p.bone === 'footR';
        const UP = p.bone === 'chest' || p.bone === 'head' || isArmL || isArmR || p.bone === 'spear';
        const isLeg = p.bone === 'legL' || p.bone === 'legR';	// 大腿
        const isShin = p.bone === 'shinL' || p.bone === 'shinR';	// 小腿
        const isFoot = isFootL || isFootR;
        const legPair = pose && pose.legs ? ((p.bone === 'legL' || p.bone === 'shinL' || isFootL) ? pose.legs.L : pose.legs.R) : null;
        const needHead = pose && ((pose.headUp && p.bone === 'head') || (pose.headYaw && p.bone === 'head'));
        const needLeg = !!(legPair && (isLeg || isShin || isFoot));
        const needLean = pose && pose.lean && UP;
        const needRot = pose && ((isArmR || p.bone === 'spear') && pose.armR || isArmL && pose.armL);
        // 肘：只作用于前臂/手（含挂在前臂上的弓与盾），且必须在肩旋转**之后**绕**移动后的肘点**转
        const needFore = pose && ((isForeR && pose.foreR) || (isForeL && pose.foreL));
        const needYaw = pose && pose.yaw;
        if (f.dx || f.dz || f.dy || needRot || needFore || needLean || needHead || needLeg || needYaw) { g = p.geo.clone(); }
        // 握点上移：杆沿自身静息轴平移（必须在 aim 之前，转完轴就不好推了）
        if (pose && pose.weaponY && p.bone === 'spear') { g = g.clone(); g.translate(0, pose.weaponY, 0); }
        if (needRot) {
          const t = isArmL ? pose!.armL! : pose!.armR!;
          const px = isArmL ? -0.098 : 0.098, py = 0.448;
          g.translate(-px, -py, 0);
          g.rotateX(t[0]); g.rotateY(t[1]); g.rotateZ(t[2]);
          g.translate(px, py, 0);
        }
        /**
         * 🔴 P4-MOTION-09：**肘**（相对肩旋转的第二次折臂）。
         *   顺序不能反：肩先转，肘点被肩带着走，再绕**新肘点**折前臂。
         *   否则前臂会绕身体中线那个"原始肘点"转 —— 手直接甩到身体另一侧。
         */
        if (needFore) {
          const f2 = isArmL ? pose!.foreL! : pose!.foreR!;
          const t2 = isArmL ? pose!.armL : pose!.armR;
          const sx2 = isArmL ? -1 : 1;
          const S = new THREE.Vector3(sx2 * 0.098, 0.448, 0);
          const E0 = new THREE.Vector3(sx2 * 0.106, 0.3625, 0.002);
          const E = E0.clone().sub(S);
          if (t2) {
            const M = new THREE.Matrix4().makeRotationZ(t2[2])
              .multiply(new THREE.Matrix4().makeRotationY(t2[1]))
              .multiply(new THREE.Matrix4().makeRotationX(t2[0]));
            E.applyMatrix4(M);
          }
          E.add(S);
          /**
           * 🔴 P4-MOTION-19（代码层检验抓出）：肘必须绕**肩转之后的手臂局部轴**折，不是绕世界轴。
           *   原来直接 `g.rotateX(f2[0])` = 绕世界 X 轴 —— 上臂一旦外展（rz 变大），
           *   世界 X 就不再是肘的铰轴，折肘退化成**扭麻花**：
           *   实测参数写了 109°，量出来的肘折角只有 **23°**（A17 首跑抓出）。
           *   正确做法是把肘的局部旋转**共轭**回件坐标系：M = R_肩 · R_肘 · R_肩⁻¹。
           */
          const Msh = t2
            ? new THREE.Matrix4().makeRotationZ(t2[2])
              .multiply(new THREE.Matrix4().makeRotationY(t2[1]))
              .multiply(new THREE.Matrix4().makeRotationX(t2[0]))
            : new THREE.Matrix4();
          const Mf = new THREE.Matrix4().makeRotationZ(f2[2])
            .multiply(new THREE.Matrix4().makeRotationY(f2[1]))
            .multiply(new THREE.Matrix4().makeRotationX(f2[0]));
          const Mconj = Msh.clone().multiply(Mf).multiply(Msh.clone().invert());
          g.translate(-E.x, -E.y, -E.z);
          g.applyMatrix4(Mconj);
          g.translate(E.x, E.y, E.z);
        }
        // 注：lean 与 aim 都在件坐标系里完成，最后统一平移（见下方 f.dx 那一步）
        /**
         * 🔴 P4-PROC-AIM：器械必须能**独立于手臂**再转一次（绕绕手心）。
         *    武器与手臂若刚性绑定，就不存在「手向前伸、戈也朝前」的解 ——
         *    戈的握点在 0.286、杆向 +Y 延伸，手臂前抬时杆的 +Y 反而转向后方（实测戈头跑到右后）。
         *    所以手臂只负责把手摆到位，器械再绕**手心（手臂旋转后）**单独瞄准。
         */
        if (pose) {
          let aim = (p.bone === 'spear') ? pose.wpnR
            : (isArmL && p.role === 'bow') ? pose.wpnL : null;
          /**
           * 🔴 弓件的瞄准**不用 wpnL**，改由两手掌心算：
           *   局部 Z（箭向/拉弓向）→ normalize(左掌心 − 右掌心)（= 右手拉向弓把的方向）
           *   局部 Y → 世界竖直在垂直面内的分量；局部 X = Y × Z（弓面法线）
           *   R_aim = R_des · (R_foreL·R_armL)⁻¹  ⇒ 弓/弦/箭整体随右手走，改手臂不用再重解。
           */
          let aimM: THREE.Matrix4 | null = null;
          if (isArmL && p.role === 'bow' && pose.armL && pose.armR) {
            const chL = armChain(-1, pose.armL as any, pose.foreL as any);
            const chR = armChain(1, pose.armR as any, pose.foreR as any);
            const zDir = chL.palm.clone().sub(chR.palm).normalize();
            const upv = new THREE.Vector3(0, 1, 0);
            const yDir = upv.clone().sub(zDir.clone().multiplyScalar(upv.dot(zDir))).normalize();
            const xDir = new THREE.Vector3().crossVectors(yDir, zDir).normalize();
            const Rd = new THREE.Matrix4().makeBasis(xDir, yDir, zDir);
            aimM = Rd.multiply(chL.R.clone().invert());
            aim = null;
          }
          if (aim || aimM) {
            const isLeft = (p.bone !== 'spear');
            const t = isLeft ? pose.armL : pose.armR;
            // ⚠️ 本段跑在**整件镜像之前** ⇒ 一律用镜像前的原始坐标（armL 在 −X）。
            //   镜像前把符号翻过来，等于翻两次，回到原样。
            const sx = isLeft ? -1 : 1;   // 🔴 左臂器械绕**左**肩/手，原来一律按右处算 ⇒ 绕错点
            let hx = sx * 0.110, hy = 0.286, hz = 0.008;
            if (t) {
              const S3 = new THREE.Vector3(sx * 0.098, 0.448, 0);
              const M = new THREE.Matrix4().makeRotationZ(t[2])
                .multiply(new THREE.Matrix4().makeRotationY(t[1]))
                .multiply(new THREE.Matrix4().makeRotationX(t[0]));
              // 手心：先随肩转
              const P = new THREE.Vector3(sx * 0.110, 0.286, 0.008).sub(S3).applyMatrix4(M).add(S3);
              // P4-MOTION-09：再随肘转（肘点自己也随肩转过一次）
              const fo = isLeft ? pose.foreL : pose.foreR;
              if (fo) {
                const E0 = new THREE.Vector3(sx * 0.106, 0.3625, 0.002);
                const E = E0.clone().sub(S3).applyMatrix4(M).add(S3);
                const Mf = new THREE.Matrix4().makeRotationZ(fo[2])
                  .multiply(new THREE.Matrix4().makeRotationY(fo[1]))
                  .multiply(new THREE.Matrix4().makeRotationX(fo[0]));
                /**
                 * 🔴 P4-MOTION-21（代码层复核抓出）：枢轴必须与**几何实际施加的旋转**一致。
                 *   needFore 已改成共轭矩阵 M_sh·M_f·M_sh⁻¹（绕手臂局部轴折），
                 *   而这里还在用裸 M_f ⇒ 算出的掌心与真实掌心不是同一点，
                 *   弓/弦/箭整体绕一个偏移点旋转 ⇒ 看起来「箭不跟弓、弓的角度也不对」。
                 */
                const Mconj = M.clone().multiply(Mf).multiply(M.clone().invert());
                P.sub(E).applyMatrix4(Mconj).add(E);
              }
              hx = P.x; hy = P.y; hz = P.z;
            }
            g.translate(-hx, -hy, -hz);
            if (aimM) g.applyMatrix4(aimM);
            else { g.rotateX(aim![0]); g.rotateY(aim![1]); g.rotateZ(aim![2]); }
            g.translate(hx, hy, hz);
          }
        }
        /**
         * 前弓步：小腿先绕自己的膝点转 b，再与大腿一起绕髋点转 a（按 2 骨 FK 烘焙）。
         * 🔴 P4-MOTION-07/09：**足**必须跟着腿链走，并补 `踝 = −(a+b)` 让鞋底恒平。
         *    只把靴子留在原地（它们绑在 footL/footR 上）会与小腿脱开 —— G3 悬空件会抓。
         *    足的净朝向 = 单位矩阵（鞋底平），但**位置**要落到摆好之后的踝点。
         */
        if (needLeg) {
          const a = legPair![0], bb = legPair![1];
          const sx = (p.bone === 'legL' || p.bone === 'shinL' || isFootL) ? -1 : 1;
          if (isShin || isFoot) { g.translate(sx * 0.046, -0.182, 0); g.rotateX(bb); g.translate(-sx * 0.046, 0.182, 0); }
          g.translate(sx * 0.046, -0.300, 0); g.rotateX(a); g.translate(-sx * 0.046, 0.300, 0);
          // 踝反补：把足在「髋+膝」两次旋转后多出来的倾角抵消回来（绕踝点）
          if (isFoot) {
            const ax2 = sx * 0.046, ay2 = 0.182 + 0.124;   // 踝在小腿坐标系里再下移 0.124 → 世界 y 0.058
            // 先算出踝点经过前两次旋转后的位置
            const E = new THREE.Vector3(sx * 0.046, 0.058, 0.004);
            const pivotKnee = new THREE.Vector3(sx * 0.046, 0.182, 0);
            const pivotHip = new THREE.Vector3(sx * 0.046, 0.300, 0);
            const rot = (v: THREE.Vector3, ang: number, pv: THREE.Vector3) => v.sub(pv).applyAxisAngle(new THREE.Vector3(1, 0, 0), ang).add(pv);
            rot(E, bb, pivotKnee); rot(E, a, pivotHip);
            g.translate(-E.x, -E.y, -E.z);
            g.rotateX(-(a + bb));
            g.translate(E.x, E.y, E.z);
            void ax2; void ay2;
          }
        }
        /**
         * 🔴 P4-MOTION-15（L3：「分离问题是平移坐标错误」）：**headYaw 必须在 lean 之前**。
         *   上一版把转头放在 lean 之后，绕的是**原点竖轴**；而 lean（绕髋 0.22 rad）已经把
         *   颈柱轴前移到 z ≈ +0.048 —— 此时绕原点转，头会被绕到旁边去：
         *     横向位移 = 0.048 · sin(35°) ≈ **27mm**，头与颈柱直接错开。
         *   这不是"球没补上"，是**转了错误的轴**。挪到 lean 之前（此时颈轴恰在 x=z=0）即消失。
         */
        if (needHead && pose!.headYaw) { g.rotateY(pose!.headYaw!); }
        // 昂首：把「头」绕颈根抬起（抵消 lean 的前倾）
        if (needHead && pose!.headUp) { g.translate(0, -0.4845, 0); g.rotateX(-pose!.headUp!); g.translate(0, 0.4845, 0); }
        // 躬身：绕件坐标系的髋点前倾上身（此时手/器械的相对关系已定，整段一起转）
        if (needLean) { g.translate(0, -0.300, 0); g.rotateX(pose!.lean!); g.translate(0, 0.300, 0); }
        if (f.dx || f.dz || f.dy) { g.translate(f.dx, f.dy || 0, f.dz); }
        // 侧身：绕**载员自己**的竖轴转（先移到他的位置再转、再移回来）
        // 🔴 若绕件原点转，站在 dx≠0 的载员会被甩到别处，而不是原地侧身。
        if (needYaw) { g.translate(-f.dx, 0, -f.dz); g.rotateY(pose!.yaw!); g.translate(f.dx, 0, f.dz); }
        // 🔴 #86 阶段 B：多员棋子按 fig 改绑独立骨链（fi=0 用共享 0–18；fi>0 用 crew2/crew3 前缀）。
        //   几何已在上面平移到 f.dx/f.dz，对应骨 rest 也必须带同一偏移（见 BONES_EXTRA 生成）。
        // 多人形型：人类骨一律改绑本员链；器械骨（root/horse/*wheel*/cart/throwArm/banner）不改。
        const HUMAN_BONES = new Set(['hips','chest','neck','head','armL','armR','forearmL','forearmR',
          'handL','handR','spear','legL','legR','shinL','shinR','footL','footR']);
        const figBone = ((SP2.crewRoles || type === 'C') && HUMAN_BONES.has(p.bone))
          ? ('crew' + (fi + 1) + '_' + p.bone) : p.bone;
        push(acc, g, figBone, p.color, noAO ? false : (p.ao !== false), SP2.figureScale || 1);
        // 给 bbox 记录打上 role/fig 标（只供 check:procrig 的 A6 判据用，不参与渲染）
        const last = acc.parts[acc.parts.length - 1];
        if (last) { last.fig = fi; if (p.role) last.role = p.role; if (p.tag) last.tag = p.tag; }
      }
    }
    for (const p of parts) if (p.geo.dispose) p.geo.dispose();
    // K 席位 + 帅旗（绑 root，不新增骨；并入同一 mesh ⇒ 仍 1 dc）
    // 🔴 #109：席位件改绑 seat 骨（原地缩放消隐），旗座仍 root；仍并入同一 mesh ⇒ 1 dc。
    if (SP2.dais) for (const p of buildDais(pal)) push(acc, p.geo, p.bone || 'root', p.color, noAO ? false : (p.ao !== false), 1, p.tag);
    // 🔴 #140：B 召唤陨石，进同一 mesh ⇒ 仍 1 dc；单骨刚性。
    if (type === 'B') for (const p of buildMeteor(pal)) push(acc, p.geo, p.bone, p.color, noAO ? false : true, 1, p.tag);
    // 🔴 建模复用：A 造型侍卫进同一 mesh ⇒ 仍 1 Skeleton / 1 dc；单骨刚性（push 默认）。
    //    temp 几何在 push 后释放（push 已把顶点/AO/skinIndex 全量拷进 acc）。
    if (type === 'K') {
      const guardParts = buildGuards(pal);
      for (const p of guardParts) {
        push(acc, p.geo, p.bone, p.color, noAO ? false : true, 1, p.tag);
        const last = acc.parts[acc.parts.length - 1];
        if (last) { last.fig = p.bone.indexOf('guard2_') === 0 ? 1 : 0; last.tag = p.tag; }
      }
      for (const p of guardParts) if (p.geo.dispose) p.geo.dispose();
    }
    // 🔴 L1（#71）：器械件按 p.bone 改绑新骨（旗杆→banner、抛臂→throwArm、轮→*wheel*、车架→cart），
    //    旗座/顶轴/贯通轴等无 bone 者仍绑 root 作 sibling 连通锚点；仍并入同一 mesh ⇒ 1 dc。
    if (SP2.banner) for (const p of buildBanner(pal)) push(acc, p.geo, p.bone || 'root', p.color, noAO ? false : (p.ao !== false));
    if (SP2.catapult) for (const p of buildCatapult(pal)) push(acc, p.geo, p.bone || 'root', p.color, noAO ? false : (p.ao !== false));
    if (SP2.chariot) for (const p of buildChariot(pal)) push(acc, p.geo, p.bone || 'root', p.color, noAO ? false : (p.ao !== false));
    // 马（整匹绑 horse 骨）
    if (SP2.horses && SP2.horses.length) {
      const hp = buildHorse(pal);
      // 🔴 #86 裁定：R 第二匹马（hi=1）改绑独立 horse2_* 骨链，动 A 腿不再带动 B。
      const HORSE2 = new Set(['horseForeL','horseForeR','horseHindL','horseHindR',
        'horseNeck','horseHead','horseTail','horseEarL','horseEarR']);
      for (let hi = 0; hi < SP2.horses.length; hi++) {
        const h = SP2.horses[hi]!;
        for (const p of hp) {
          let g = p.geo;
          if (h.dx || h.dz) { g = p.geo.clone(); g.translate(h.dx, 0, h.dz); }
          const baseBone = p.bone || 'horse';
          // hi=1 且本件带马骨语义 → 换 horse2 前缀；整马骨 horse 保持共享（车体颠簸两马同步是对的）
          const bone = (hi === 1 && HORSE2.has(baseBone)) ? baseBone.replace('horse', 'horse2') : baseBone;
          push(acc, g, bone, p.color, noAO ? false : (p.ao !== false), 1, p.tag);
        }
      }
      for (const p of hp) if (p.geo.dispose) p.geo.dispose();
    }

    /**
     * 🔴 P4-MOTION-03：整件沿 X 镜像。
     *    L3 判定（最高权威）：兵/卒 一直是「右手持盾、左手持戈」，应反过来。
     *    本工件是盾建在 model −X、戈建在 +X —— 而 L3 看到的是「盾在右手」
     *    ⇒ 说明本工件的 **−X 就是右手**，整件左右反了。
     *    逐处改坐标会漏掉武器/弓/缰/姿态角；整件镜像一次，左右关系整体翻转，其余不变。
     *    镜像三件必须同时做，少一件就是黑面或法线反向：
     *      ① 顶点 x 取反、法线 nx 取反；② 三角形绕序对调（抵消手性翻转）；③ 骨位 x 取反。
     */
    for (let t = 0; t < acc.pos.length; t += 9) {
      for (let k = 0; k < 3; k++) {
        const i1 = t + 3 + k, i2 = t + 6 + k;
        let tmp = acc.pos[i1]!; acc.pos[i1] = acc.pos[i2]!; acc.pos[i2] = tmp;
        tmp = acc.nrm[i1]!; acc.nrm[i1] = acc.nrm[i2]!; acc.nrm[i2] = tmp;
        tmp = acc.col[i1]!; acc.col[i1] = acc.col[i2]!; acc.col[i2] = tmp;
      }
      const vb = t / 3;
      const tv = acc.bidx[vb + 1]!; acc.bidx[vb + 1] = acc.bidx[vb + 2]!; acc.bidx[vb + 2] = tv;
    }
    for (let i = 0; i < acc.pos.length; i += 3) { acc.pos[i] = -acc.pos[i]!; acc.nrm[i] = -acc.nrm[i]!; }
    for (const q of acc.parts) { const a = -q.x1, c = -q.x0; q.x0 = a; q.x1 = c; }

    const vcount = acc.pos.length / 3;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(acc.pos), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(acc.nrm), 3));

    // 顶点色：u8×4 归一（4 B/顶点）
    const colU8 = new Uint8Array(vcount * 4);
    for (let i = 0; i < vcount; i++) {
      colU8[i * 4 + 0] = Math.max(0, Math.min(255, Math.round((acc.col[i * 3 + 0] as number) * 255)));
      colU8[i * 4 + 1] = Math.max(0, Math.min(255, Math.round((acc.col[i * 3 + 1] as number) * 255)));
      colU8[i * 4 + 2] = Math.max(0, Math.min(255, Math.round((acc.col[i * 3 + 2] as number) * 255)));
      colU8[i * 4 + 3] = 255;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colU8, 4, true));

    // skinIndex u16×4（8 B）+ skinWeight **u16×4** 归一（8 B）—— 刚性：单骨、权重恒 1.0
    // 🔴 P4-PROC-WEBGPU：原 skinWeight 用 u8 归一，WebGPU 报
    //    「Vertex buffer slot 4 (skinWeight) was not set」GPUValidationError（WebGL 不报）。
    //    WebGPU 对 unorm8 顶点属性绑定更严格 ⇒ 改 unorm16x4。字节 40→44，仍远低于几猫 68 B。
    //    硬指标是"渲染正确"，不为了保 40 B 留着报错。
    // 🔴 为什么不是 u8：实测传 Uint8Array 会被 three 升成 f32×4（16 B）；
    //    u16×4 = 8 B 是实际可达的最低值 ⇒ 每顶点 **44 B**（WebGL；WebGPU 52 B）。
    //    🔴 旧注释「36 B / 40 B」已作废（95 §6），勿再引用。
    const siU16 = new Uint16Array(vcount * 4);
    const swU16 = new Uint16Array(vcount * 4);
    for (let i = 0; i < vcount; i++) {
      siU16[i * 4 + 0] = acc.bidx[i] as number;    // 单骨
      swU16[i * 4 + 0] = 65535;          // 权重 1.0（u16 归一，65535/65535 精确）
    }
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(siU16, 4, false));
    // 记录创建时刻的真实类型（用于判定是否是 three 渲染期升位）
    (geo as THREE.BufferGeometry & { __siTypeAtCreate?: string }).__siTypeAtCreate = siU16.constructor.name;
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(swU16, 4, true));

    geo.computeBoundingSphere();
    geo.computeBoundingBox();

    const tri = geo.attributes.position.count / 3;
  const built = { geo, tri, parts: acc.parts };
  PROC_GEO_CACHE.set(key, built);
  return built;
}

export function createProcRigPieceMesh(type: string, side: string, opts: ProcRigOpts = {}): any | null {
  try {
    if (!procRigEnabled()) return null;
    if (!PROC_TYPES.has(type)) return null;

    const noAO = !!opts.noAO;

    // 🔴 #86 阶段 A：本型骨架表 + 本型骨名→索引（per-type）。
    //    BONES_COMMON(0–18) 原样保留；extra 各型独立 ⇒ 加骨不连带 P/A。
    const BONES = BONES_BY_TYPE[type] || BONES_BY_TYPE.P || BONES_COMMON;
    const BI = BONE_INDEX_BY_TYPE[type] || BONE_INDEX_BY_TYPE.P || {};

    // 1) 累积几何（按 type|side|noAO 缓存；几何是静态数据，多 Mesh 共享安全）
    const _g = _buildProcGeo(type, side, noAO, BI);
    const geo = _g.geo, tri = _g.tri, accParts = _g.parts;
    // 骨骼段仍读这两个派生量（缓存函数内部各算各的，主函数这里重建，均为廉价查表）
    const SP2: ProcSpec = SPECS[type] || (SPECS.P as ProcSpec);
    const figs = (SP2.figures && SP2.figures.length) ? SP2.figures : [{ dx: 0, dz: 0, dy: 0 }];

    // 2) 建骨
    const bones: THREE.Bone[] = [];
    for (const b of BONES) {
      const bone = new THREE.Bone();
      bone.name = b.name;
      // 🔴 L1（#71）：figureScale 只作用于人形骨（几何在 :1858 按 figureScale 缩放）。
      //    器械/马几何在 :1837/1839-1841 按 scale=1 推入 ⇒ 其骨必须 fs=1，否则枢轴漂移。
      // #109：seat 骨几何（席位）按 scale=1 推入 ⇒ 必须豁免 figureScale。
      const EQ = new Set(['horse', 'banner', 'seat', 'seatBase', 'wheelL', 'wheelR', 'throwArm', 'cart', 'cannonWheelL', 'cannonWheelR']);
      const fs = (type === 'K' && !EQ.has(b.name)) ? (SP2.figureScale || 1) : 1;
      // BONES_BY_TYPE 构建时已把字符串父解析为索引；此处只可能是 number。
      const par = b.parent as number;
      if (par >= 0) {
        // 相对父骨（figureScale 下几何与骨位同乘，姿势与枢轴都保持一致）
        bone.position.set(-(b.x * fs), b.y * fs, b.z * fs);   // 与几何同镜像
        bones[par]!.add(bone);
      } else {
        bone.position.set(-(b.x * fs), b.y * fs, b.z * fs);
      }
      bones.push(bone);
    }

    // 3) 单材质（顶点色）⇒ 1 draw call
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.82,
      metalness: 0.12
    });

    const mesh = new THREE.SkinnedMesh(geo, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;   // 蒙皮包围盒随骨变形，关剔除防走子时消失
    mesh.add(bones[0]!);
    mesh.bind(new THREE.Skeleton(bones));
    // 🔴 figLift：**必须在 bind() 之后**改 hips 骨 position。
    //    bind 时已把各骨世界矩阵求逆冻结成 boneInverse；此后移骨 = 骨链（髋→胸→头/臂，
    //    髋→腿→小腿）连同 rigid 蒙皮的几何一起上移 `lift`，且**关节枢轴同步上移**。
    //    若改成给每构件加 dy，关节留在原高度 ⇒ 摆腿绕空中一点旋转（N rider 的旧写法即此）。
    const SP0: ProcSpec = SPECS[type] || (SPECS.P as ProcSpec);
    if (SP0.figLift) {
      const hips = bones[BI.hips as number];
      if (hips) hips.position.y = (hips.position.y as number) + SP0.figLift;
      // 🔴 #86 B：多员骨链的 hips 也必须在 bind 后抬升（rest 里烘 dy 无效：bind 会冻结为中性）。
      for (const bn of Object.keys(BI)) {
        if (bn.startsWith('crew') && bn.endsWith('_hips')) {
          const ch = bones[BI[bn] as number];
          if (ch) ch.position.y = (ch.position.y as number) + SP0.figLift;
        }
      }
    }
    // N 骑姿（`69 §9` 髋外展 35°、无镫夹马腹）：绑骨后旋转大腿骨，刚性蒙皮直接形变。
    // ⚠️ 已知简化：本批不建马，骑姿仅体现在腿外展。
    const SP: ProcSpec = SPECS[type] || (SPECS.P as ProcSpec);
    if (SP.sit) {
      /**
       * K 坐姿：大腿前抬 ~80°、小腿回正（臀落座垫 0.242，脚落台面 0.125）。
       *
       * 🔴 双手搭扶手（P4-PROC-SEAT v3）：臂只有一根骨（无肘），绕 Z 转 θ 时
       *    手中心 = 肩 + Rz(θ)·(手−肩)。代入 1.26 比例的实测臂长 0.2047：
       *      θ=0.50 → 手 (0.235, 0.393)，手底 0.371｜**θ=0.80 → 手 (0.280, 0.433)，手底 0.412**
       *    座面抬到 0.313 后必须取 θ=0.80（0.50 会让手垂在座面旁边够不到高扶手）。
       *    不转臂的话手垂在体侧 0.360、体宽 0.139 —— 那就是"局促"的直接来源。
       */
      const tl = bones[BI.legL as number], tr = bones[BI.legR as number];
      const sl = bones[BI.shinL as number], sr = bones[BI.shinR as number];
      const al = bones[BI.armL as number], ar = bones[BI.armR as number];
      if (tl) tl.rotation.x = -1.40;
      if (tr) tr.rotation.x = -1.40;
      if (sl) sl.rotation.x = 1.35;
      if (sr) sr.rotation.x = 1.35;
      // ⚠️ 本段是**运行时骨旋转**（镜像之后执行）⇒ 骨位已反号，绕 Z 的角必须一起反号。
      //    实测（镜像后）：臂长 0.208、骨位 ±0.123 ⇒ 手落在 ∓0.292，正好是扶手中心。
      if (ar) ar.rotation.z = -0.95;
      if (al) al.rotation.z = 0.95;
    }
    if (SP.ride) {
      /**
       * 骑姿（无马镫，双腿夹马腹 —— `D-N2` 秦代史实约束）。
       *
       * 🔴 P4-PROC-RIDE2：**左右外展的符号原本是反的**，两腿都朝内收、跨过中线，
       *    整条腿埋进马肚子里 —— 这正是 L3 说「根本看不到骑兵的腿」的原因。
       *    实测（蒙皮后）：legL x −0.064…0.051（左腿跨到了中线右侧）、shinL −0.036…0.114。
       *    绕 Z 转 θ 作用在 (0,−1,0) 上得 (sinθ, −cosθ, 0)：θ>0 朝 +x。
       *    所以**左腿（x 负侧）要 θ<0、右腿要 θ>0**，写反就变成双腿内收。
       *
       * 角度：马腹半宽 0.099（放大后），髋 ±0.046、髋→膝 0.110。
       *   θ=0.75 → 膝 x = 0.046 + 0.110·sin(0.75) = 0.121，
       *   减去腿半径 0.034 ⇒ 腿内侧 0.087 ≈ 马腹 0.099 ⇒ **正好贴住腹侧**（夹马腹）。
       */
      const tl = bones[BI.legL as number], tr = bones[BI.legR as number];
      const sl = bones[BI.shinL as number], sr = bones[BI.shinR as number];
      if (tl) { tl.rotation.z = 0.55; tl.rotation.x = -0.28; }
      if (tr) { tr.rotation.z = -0.55; tr.rotation.x = -0.28; }
      // 🔴 P4-PROC-RIDE3：小腿必须**反向**抵消大腿的外展，否则它会顺着 thigh 继续往外张
      //    （实测脚滑到 x 0.251），读成"张腿"而不是"夹"。
      //    加反向 Z 后小腿回到近似竖直，贴在腹侧 ⇒ 大腿外张迈过马背、小腿竖直夹住腹——这才是骑姿。
      //    ⚠️ 本段是**运行时骨旋转**（镜像之后）⇒ 绕 Z 的角必须与骨位一起反号。
      if (sl) { sl.rotation.x = 0.42; sl.rotation.z = -0.52; }
      if (sr) { sr.rotation.x = 0.42; sr.rotation.z = 0.52; }
    }
    mesh.updateMatrixWorld(true);

    // 4) 层级：root > orient > idleGroup > mesh（与程序化契约一致）
    const root = new THREE.Group();
    const orient = new THREE.Group(); orient.name = 'orient';
    const idleGroup = new THREE.Group(); idleGroup.name = 'idleGroup';
    // 🔴 朝向：模型默认面朝 +Z（脸/眼在 z>0）。红方在下、应朝 -Z（朝对家）⇒ 需转 180°；
    //    黑方在上、应朝 +Z ⇒ 不转。原实现写成 `side === 'b'` 转 180°，两边正好都朝外（L3 报「兵卒朝向反了」）。
    if (side === 'r') orient.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
    idleGroup.add(mesh);
    orient.add(idleGroup);
    root.add(orient);

    /**
     * 🔴 L1 武器脱手挂点（#71 / 用户授权）：**非骨** Object3D，挂在 spear 骨下、位于真实握点。
     *   握点 = procRig.ts:844 的 GXBASE（0.110 + weaponDx）在 spear 骨局部系的对应位置；
     *   spear 骨的 rest 世界 x = 0.110/0.286（见 :85-88），镜像后整体取反 ⇒ 局部偏移仅取 weaponDx。
     *   仅供动作侧「把武器从手上摘下再挂到世界/另一节点」用；**不进 BONES / 不进 skeleton /
     *   不改 skinIndex / 零 tri / 零 dc / 零骨骼上传**。持械型 P/A/N/R/C 才有（B/K 无 spear 几何）。
     */
    const anchors: Record<string, THREE.Object3D> = {};
    const spearBone = bones[BI.spear as number];
    if (spearBone && SP.weapon) {
      const a = new THREE.Object3D();
      a.name = 'detachAnchor';
      // 局部坐标：握点在 spear 骨原点 + 供械横移量（R 的 weaponDx=-0.032）；镜像后 x 再取反
      a.position.set(-(SP.weaponDx || 0), 0, 0);
      spearBone.add(a);
      anchors.spear = a;
    }
    root.userData.detachAnchors = anchors;

    /**
     * 🔴 #159：侍卫「目标旁位」承载锚点（非骨 Object3D，挂各 guardN_spear 骨的**剑尖**）。
     *   用途：动作侧按 93 §3.1 的世界→K 局部映射，把 guardN_hips 移到 victim 左右侧时，
     *   用本锚点读剑尖世界位置，判「峰帧剑刃进 victim bbox」；QA 也可用它做真几何判据。
     *   **零 tri / 零 dc / 不入 skeleton / 不改 skinIndex / 不改 subGroups 既有键**。
     *   注意：A19 只查持械型 P/A/N/R 的 detachAnchors，本组独立挂 summonAnchors 不触发。
     */
    const summonAnchors: Record<string, THREE.Object3D> = {};
    if (type === 'K') {
      for (const n of [1, 2]) {
        const sb = bones[BI['guard' + n + '_spear'] as number];
        if (!sb) continue;
        const tip = new THREE.Object3D();
        tip.name = 'guard' + n + '_swordTip';
        // 剑刃几何：刃中心 y=0.430、半高 0.120 ⇒ 剑尖 y=0.550；spear 骨 rest y=0.286 ⇒ 局部 +0.264
        tip.position.set(0, 0.264, 0);
        sb.add(tip);
        summonAnchors['guard' + n + '_swordTip'] = tip;
      }
    }
    root.userData.summonAnchors = summonAnchors;

    const lod = (opts.lodLevel || 0) >= 1 ? 1 : 0;
    const lodKey = lod > 0 ? type + side + ':lod1' : type + side;
    root.name = 'piece_' + lodKey + '@procrig';
    root.userData.pieceType = type;
    root.userData.pieceSide = side;
    root.userData.lodLevel = lod;
    root.userData.glyph = opts.glyph || '';
    root.userData.topY = opts.topY != null ? opts.topY : 0.70;
    root.userData._orient = orient;
    root.userData._idleGroup = idleGroup;
    // 骨 rotation 恒 0 ⇒ animator 的绝对赋值等价于增量，可直接暴露骨对象
    // P4-MOTION-01：补齐动作需要的通道。原来只有 armL/armR/body/legL/legR ⇒ 小腿没暴露、
    // 膝盖弯不了 ⇒ 走不出步态（只能整条腿摆）。head/spear 一并暴露，供点头与武器随动。
    root.userData.subGroups = {
      armL: bones[BI.armL as number],
      armR: bones[BI.armR as number],
      /** P4-MOTION-06：肘（前臂 + 手 + 盾 + 武器都挂在这两根下面） */
      forearmL: bones[BI.forearmL as number],
      forearmR: bones[BI.forearmR as number],
      /** P4-MOTION-08：腕（手 + 武器挂在这两根下面） */
      handL: bones[BI.handL as number],
      handR: bones[BI.handR as number],
      /** P4-MOTION-08：颈（头挂在它下面，可独立点头/转头） */
      neck: bones[BI.neck as number],
      body: bones[BI.chest as number],
      head: bones[BI.head as number],
      hips: bones[BI.hips as number],
      legL: bones[BI.legL as number],
      legR: bones[BI.legR as number],
      shinL: bones[BI.shinL as number],
      shinR: bones[BI.shinR as number],
      /** P4-MOTION-07：踝（靴/鞋底挂在这两根下面，可反向补偿保持鞋底水平） */
      footL: bones[BI.footL as number],
      footR: bones[BI.footR as number],
      spear: bones[BI.spear as number],
      /**
       * 🔴 N 马实施前置（#44）：整马骨暴露为 `bodyHorse`。
       *   为什么不用 `horse`：`pieceJoints.ts` 的 N 声明名就是 `bodyHorse`（I3a 通道子组必须已注册），
       *   `PieceChoreography.ts` / `VIGNETTE.N` 也都按 `bodyHorse` 写通道 ⇒ 额外叫 `horse` 会造 ghost 子组。
       *   这里返回的是 **skeleton 里那根骨本身**（BI.horse），不是同名替身 ⇒ 写 rotation 真正驱动蒙皮。
       *   零新增骨（仍 19）、零 tri 变化（只加 userData 键）；整马只有一根骨，无四蹄分项。
       */
      ...(type === 'N' ? {
        bodyHorse: bones[BI.horse as number],
        /**
         * 🔴 `rider` = 骑手上身通道，与 `body`(chest) **是同一个骨对象**，不是新骨。
         *   **唯一写入方 = N 动作链**（`PieceChoreography` 的 `sub.rider` / `VIGNETTE.N` 的 `rider.x`）。
         *   `body` 对 N 不写：P 走 `applyPawnIdle`、P/A 崩解写 `sub.body`，均由兵种判定隔离 ⇒ 两个别名不会互相覆盖。
         *   动作实现请只用规范名 `rider`，不要写 `body`，避免将来新增写入方时两边互相清掉。
         */
        rider: bones[BI.chest as number],
      } : {}),
      // ── L1 富骨骼（#71 / 90 §3）：新骨按真实骨对象暴露，key === bone.name ──
      ...(type === 'N' ? {
        horseForeL: bones[BI.horseForeL as number],
        horseForeR: bones[BI.horseForeR as number],
        horseHindL: bones[BI.horseHindL as number],
        horseHindR: bones[BI.horseHindR as number],
        // #86 C：缰绳真骨
        reinL: bones[BI.reinL as number],
        reinR: bones[BI.reinR as number],
      } : {}),
      ...(type === 'R' ? {
        wheelL: bones[BI.wheelL as number],
        wheelR: bones[BI.wheelR as number],
        // 🔴 #109 顺带补（QA G-S8 抓出）：第一匹马四腿骨此前从未暴露 ⇒ 动作写不进去、
        //    真 three 位移 0px。与第二匹马同口径公开；两马骨对象不同 ⇒ 可分别写对角步。
        horseForeL: bones[BI.horseForeL as number],
        horseForeR: bones[BI.horseForeR as number],
        horseHindL: bones[BI.horseHindL as number],
        horseHindR: bones[BI.horseHindR as number],
        // 第二匹马独立链（#86 裁定）：动作侧用 horse2ForeL/R、horse2HindL/R 写对角步
        horse2ForeL: bones[BI.horse2ForeL as number],
        horse2ForeR: bones[BI.horse2ForeR as number],
        horse2HindL: bones[BI.horse2HindL as number],
        horse2HindR: bones[BI.horse2HindR as number],
        horse2Neck: bones[BI.horse2Neck as number],
        horse2Head: bones[BI.horse2Head as number],
        horse2Tail: bones[BI.horse2Tail as number],
      } : {}),
      ...(type === 'C' ? {
        throwArm: bones[BI.throwArm as number],
        cart: bones[BI.cart as number],
        // C 的双轮骨单独命名 cannonWheelL/R：BONES 是全局单表，不能与 R 的 wheelL/R 重名
        cannonWheelL: bones[BI.cannonWheelL as number],
        cannonWheelR: bones[BI.cannonWheelR as number],
        counterweight: bones[BI.counterweight as number],
      } : {}),
      ...(type === 'K' ? {
        /** #109 席位消隐骨：原地等比缩放，动作侧用 applySeatVisibility(sub, v) 写 */
        seat: bones[BI.seat as number],
        seatBase: bones[BI.seatBase as number],
        // #140 两名召唤侍卫：hips 控出现/消散；armR/spear 供击杀挥戈
        // key 与骨名相同（非别名，过 A18 白名单门）；applyGuardVisibility 用 guardN_hips 键
        guard1_hips: bones[BI.guard1_hips as number],
        guard2_hips: bones[BI.guard2_hips as number],
        guard1_armR: bones[BI.guard1_armR as number],
        guard2_armR: bones[BI.guard2_armR as number],
        guard1_spear: bones[BI.guard1_spear as number],
        guard2_spear: bones[BI.guard2_spear as number],
        crown: bones[BI.crown as number],
        capeHem: bones[BI.capeHem as number],
        sword: bones[BI.sword as number],
        banner: bones[BI.banner as number],
        /** K.rArm → armR（别名，唯一写入方 = K 动作链的 rArm 通道；勿同时写 armR） */
        rArm: bones[BI.armR as number],
      } : {}),
      ...(type === 'B' ? {
        /** B.hem → hips（别名，唯一写入方 = B 动作链的 hem 通道；勿同时写 hips） */
        hemReal: bones[BI.hemReal as number],
        sleeveL: bones[BI.sleeveL as number],
        sleeveR: bones[BI.sleeveR as number],
        // 🔴 #140：召唤陨石骨契约 —— 动作侧可直接写
        //    subGroups.meteor.position.y（起始 2.20 → 撞击 0.05）、
        //    subGroups.meteor.rotation.x/y/z（翻滚）、
        //    配 applyMeteorVisibility(sub, v) 控制出现/消散（v=0 收 1e-5 防 NaN）。
        meteor: bones[BI.meteor as number],
        // B.arms **不做别名**：指 armL 或 armR 都会「只动一边」。动作侧改显式写 armL/armR。
      } : {}),
      /**
       * hips 骨的**出厂** y（figLift 之后取值）—— 步态下沉以它为基准，每帧不回读，
       * 避免「读现值再减」的累积漂移。
       */
      hipsBaseY: bones[BI.hips as number]!.position.y
    };
    /**
     * 🔴 #86 B：多人形型的动作链兼容 —— **规范名（armL/footL/hips…）指向第 1 员的骨链**
     *   （动作侧既有写法 `sub.armL` 不动即可驱动御手/左卒），第 2/3 员用 crew2_ 与 crew3_ 前缀新键。
     *   B.hem 同理：动作侧的 `hem` 现在指向**真袍摆骨 hemReal**（不再是 hips 别名）。
     */
    if (SP2.crewRoles || type === 'C') {
      const sg: any = root.userData.subGroups;
      const HUMAN_KEYS = ['hips','chest','neck','head','armL','armR','forearmL','forearmR',
        'handL','handR','legL','legR','shinL','shinR','footL','footR','spear'];
      for (const k of HUMAN_KEYS) {
        const c1 = BI['crew1_' + k];
        if (c1 !== undefined) sg[k] = bones[c1];
      }
      // `body` 是 chest 的通道别名（key≠bone.name），也必须指向本员胸骨
      if (BI.crew1_chest !== undefined) sg.body = bones[BI.crew1_chest];
      sg.hipsBaseY = (bones[BI.crew1_hips as number] || bones[BI.hips as number])!.position.y;
      // 暴露第 2/3 员
      for (const n of [2, 3]) for (const k of HUMAN_KEYS) {
        const idx = BI['crew' + n + '_' + k];
        if (idx !== undefined) sg['crew' + n + '_' + k] = bones[idx];
      }
    }
    if (type === 'B' && BI.hemReal !== undefined) {
      root.userData.subGroups.hem = bones[BI.hemReal as number]!;
    }
    root.userData.baseMesh = null;
    root.userData._tpl = null;
    root.userData.procRigDriven = true;
    root.userData.tri = tri;
    root.userData.figLift = SP0.figLift || 0;
    root.userData.figureScale = SP2.figureScale || 1;
    root.userData.crewRoles = !!SP2.crewRoles;
    root.userData.armorLevel = SP2.armorLevel;
    root.userData.armorKit = { ...ARMOR_KITS[SP2.armorLevel] };
    root.userData.armorUnarmoredRoles = ARMOR_UNARMORED_ROLES.slice();
    root.userData.figureCount = figs.length;
    // 有无「载员脚下的平台」：K 席位 / R 车舆 ⇒ 有；N 是骑在马上（支撑在 horse 骨）⇒ 无。
    // A5 的"载员悬空"一查只在 hasDeck 时成立，否则会误报 N。
    root.userData.hasDeck = !!(SP2.dais || SP2.chariot);
    root.userData.supportY = (SP2.supportY != null) ? SP2.supportY : (SP2.figLift || 0);
    root.userData.procParts = accParts;
    root.userData.procBones = BONES.map((b, i) => ({ name: b.name, parent: b.parent, i }));
    root.userData.bytesPerVertex =
      (12 + 12 + 4 + 8 + 8);   // position+normal+color+skinIndex(u16×4=8B)+skinWeight(u16×4=8B) = 44 B

    // 🔴 #153 C1 出生即隐藏（规格 92 §4.2）：召唤物建 mesh 后、返回前即 v=0，不等第一次 tick。
    //   这是 D0（开局常驻）的根治——visibility API 是唯一写 summon 骨 scale 的地方（§4.1）。
    if (type === 'K') {
      applyGuardVisibility(root.userData.subGroups, 1, 0);
      applyGuardVisibility(root.userData.subGroups, 2, 0);
    } else if (type === 'B') {
      applyMeteorVisibility(root.userData.subGroups, 0);
    }
    // 出厂表现基线：切玩法缓存复挂 / 重开时由 resetPiecePresentation 一次性归零
    capturePiecePoseBaseline(root);

    let released = false;
    root.userData.dispose = function () {
      if (released) return;
      released = true;
      if (root.parent) root.parent.remove(root);
    };

    return root;
  } catch (e) {
    console.warn('[RENDER:procRig] 装配异常，回退程序化', { type, side }, e);
    return null;
  }
}

/**
 * 🔴 #109 席位消隐 API（动作侧调用）：`applySeatVisibility(sub, v)`。
 *   v=1 完全可见（scale 1，外观逐位不变）；v=0 完全不可见；中间态可插值。
 *   实现：对 `seat` 骨做**原地等比缩放**（不平移 ⇒ 满足 D-Z2「禁移辇」——席位只能原地消隐/出现，
 *   不能连续跟随人移动）。等比缩放保持刚性蒙皮的顶点相对关系；法线在顶点着色器里会重新归一化，
 *   等比缩放下方向不变，故无需担心非均匀缩放的法线畸变。
 *   v=0 时用 1e-5 下限（而非严格 0）：避免 boneTexture 里的 3×3 法线矩阵奇异产生 NaN，
 *   1e-5 倍席位（原高 1.1wu ⇒ 1.1e-5wu）在 7 格视距下远小于 1 像素，视觉上完全不可见。
 *   人形骨不在 seat 子树（seat 是 root 的 leaf），故人物顶点不受本 API 影响。
 */
export function applySeatVisibility(sub: Record<string, { scale: { setScalar(v: number): void } }> | null | undefined, v: number): void {
  const s = Math.max(1e-5, Math.min(1, Number.isFinite(v) ? v : 1));
  // 🔴 #140：seat（家具）+ seatBase（台面+旗座）同步缩放 ⇒ 席位整体消失；
  //    两骨都是 root 的 leaf、人形不在其子树 ⇒ 人物顶点零影响。
  for (const key of ['seat', 'seatBase']) {
    const bone = sub && sub[key];
    if (bone && bone.scale) bone.scale.setScalar(s);
  }
}

/**
 * 🔴 #140 召唤侍卫消隐 API：`applyGuardVisibility(sub, i, v)`（i=1|2, v∈[0,1]）。
 *   与席位同口径：原地等比缩 `guardN_hips`（root 的 leaf），v=0 收 1e-5 防 NaN、v=1 原样。
 *   两员骨链独立 ⇒ 可分别出现/击杀/消散；人形（K 本尊）不在其子树 ⇒ 零影响。
 */
export function applyGuardVisibility(sub: Record<string, { scale: { setScalar(v: number): void } }> | null | undefined, i: 1 | 2, v: number): void {
  const bone = sub && sub['guard' + i + '_hips'];
  if (!bone || !bone.scale) return;
  bone.scale.setScalar(Math.max(1e-5, Math.min(1, Number.isFinite(v) ? v : 1)));
}

/**
 * 🔴 #140 召唤陨石消隐 API：`applyMeteorVisibility(sub, v)`（v∈[0,1]）。
 *   同 seat/guard 口径：原地等比缩 `meteor` 骨，v=0 收 1e-5 防 boneTexture 法线矩阵奇异，
 *   v=1 原样。位置/翻滚由动作侧直接写 subGroups.meteor.position.y / rotation。
 *   meteor 是 root 的 leaf，不在 B 人形/袍摆骨链内 ⇒ 顶点集独占、人物零影响。
 */
export function applyMeteorVisibility(sub: Record<string, { scale: { setScalar(v: number): void } }> | null | undefined, v: number): void {
  const bone = sub && sub.meteor;
  if (!bone || !bone.scale) return;
  bone.scale.setScalar(Math.max(1e-5, Math.min(1, Number.isFinite(v) ? v : 1)));
}

/** 诊断：构件数与预算（供 QA 判读）。 */
export function procRigStats(): { parts: number; bones: number; aoShade: boolean; tubeWarn: string[] } {
  // #86 A：诊断默认报 P 型骨数（per-type 表；P 无 extra ⇒ 19 骨）
  return { parts: buildParts().length, bones: (BONES_BY_TYPE.P || BONES_COMMON).length, aoShade: true, tubeWarn: TUBE_WARN.slice() };
}

/** 清空扫掠告警（判据跑一次前先清，避免跨件累积） */
export function resetTubeWarn(): void { TUBE_WARN.length = 0; }

/**
 * 诊断：**蒙皮后**的载员包围盒（供 check:procrig 的 A8「载员落座」判据）。
 *
 * 🔴 为什么要蒙皮后而不是缓冲区坐标：`procParts` 的 bbox 是**抬升/摆姿之前**的，
 *    对 "K 到底坐没坐在座垫上" 这件事一文不值 —— 上一版 K 缓冲区看着贴地，
 *    蒙皮后整枚悬在座面上方 32cm、腿还拧到身后。
 *    行走判定必须走 `mesh.applyBoneTransform`，那才是真正送到 GPU 的位置。
 */
export function skinnedFigureBBox(type: string, side = 'r'):
  { y0: number; y1: number; z0: number; z1: number; supportY: number; hasDeck: boolean; hipHead: number;
    handR: { x0: number; x1: number; y0: number; y1: number }; legLow: number; hipsLow: number; hipJointY: number } | null {
  try {
    const root = createProcRigPieceMesh(type, side, {});
    if (!root) return null;
    let mesh: THREE.SkinnedMesh | null = null;
    root.traverse((o: THREE.Object3D) => { if (o.isSkinnedMesh && !mesh) mesh = o as THREE.SkinnedMesh; });
    const sm = mesh as THREE.SkinnedMesh | null;   // traverse 回调内赋值，TS 控制流不追踪
    if (!sm || !sm.skeleton) return null;
    sm.updateMatrixWorld(true);
    const geo = sm.geometry;
    const si = geo.attributes.skinIndex!;
    const pos = geo.attributes.position;
    // 🔴 只算**人形骨**，不含 'horse'：R 的两匹马站在地面上（y≈0.002），而载员站在车舆地板上（0.225），
    //    把马算进来会让 A8 把 0.002 当成"载员最低点"而误报陷入 22cm。
    // 🔴 #86 B：多员骨链（crewN_*）也是人形顶点，按后缀识别，不再只认裸名。
    const HUMAN_SUFFIXES = ['hips','chest','head','armL','armR','forearmL','forearmR','handL','handR','legL','legR','shinL','shinR','footL','footR','spear','neck'];
    // 🔴 #140：召唤侍卫 guardN_* 虽是人形骨链，但站在地面、不是"坐席上的本尊"，
    //    不能计入 A8/A11 的载员包围盒（否则脚底 0.050 被判陷入座面 7.5cm）。
    const isSummon = (n: string) => n.startsWith('guard1_') || n.startsWith('guard2_');
    const isHuman = (n: string) => !isSummon(n) && HUMAN_SUFFIXES.some((s) => n === s || n.endsWith('_' + s));
    const sk = sm.skeleton;
    const m4 = new THREE.Matrix4();
    const v = new THREE.Vector3();
    let y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    const handR = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, xAtBottom: NaN };
    const armRV: Array<[number, number]> = [];
    let legLow = Infinity;
    let hipsLow = Infinity;
    for (let i = 0; i < pos.count; i++) {
      // 🔴 `getX(顶点序号)` —— 参数是**顶点索引**，不是扁平数组下标。
      //    写成 `si.getX(i * 4)` 会去读第 4i 个顶点、每 4 个顶点只取 1 个且取错骨，
      //    读数整体漂移（实测把 K 的 0.200 报成 0.346、R 的 0.225 报成 0.028）。
      const bi = si.getX(i);
      const b = sk.bones[bi];
      if (!b || !isHuman(b.name)) continue;
      // 自己乘 bindMatrix → boneWorld·boneInverse → bindMatrixInverse，与 GPU 顶点着色器同式。
      m4.multiplyMatrices(b.matrixWorld, sk.boneInverses[bi]!);
      v.fromBufferAttribute(pos, i)
        .applyMatrix4(sm.bindMatrix)
        .applyMatrix4(m4)
        .applyMatrix4(sm.bindMatrixInverse);
      if (v.y < y0) y0 = v.y;
      if (v.y > y1) y1 = v.y;
      if (v.z < z0) z0 = v.z;
      if (v.z > z1) z1 = v.z;
      // P4-MOTION-06：手盒已改绑 `forearmR`（肘骨），handR 必须跟着改 ——
      //   否则 A10「双手搭扶手」会拿不到手（数组为空 → 报「拿不到右手蒙皮包围盒」）。
      const base = b.name.includes('_') ? b.name.slice(b.name.indexOf('_') + 1) : b.name;
      if (base === 'handR') {
        if (v.x < handR.x0) handR.x0 = v.x; if (v.x > handR.x1) handR.x1 = v.x;
        if (v.y < handR.y0) handR.y0 = v.y; if (v.y > handR.y1) handR.y1 = v.y;
        armRV.push([v.x, v.y]);
      }
      if (base === 'legL' || base === 'legR') { if (v.y < legLow) legLow = v.y; }
      if (base === 'hips') { if (v.y < hipsLow) hipsLow = v.y; }
    }
    if (!Number.isFinite(y0)) return null;
    // 手心的 x：取「最低那一层顶点」的均值 —— 用整条臂的 bbox 中心是错的（会混进上臂）
    {
      let sum = 0, n = 0;
      for (const [hx, hy] of armRV) if (hy <= handR.y0 + 0.015) { sum += hx; n++; }
      handR.xAtBottom = n ? sum / n : (handR.x0 + handR.x1) / 2;
    }
    // hips→head 骨间距：只由 figureScale 决定，坐/站姿态都不影响 ⇒ 可作"体型"的干净度量
    const pickBone = (n: string) => sm.skeleton.bones.findIndex((x: THREE.Bone) => x.name === n)
      >= 0 ? sm.skeleton.bones.findIndex((x: THREE.Bone) => x.name === n)
      : sm.skeleton.bones.findIndex((x: THREE.Bone) => x.name.endsWith('_' + n));
    const ib = pickBone('hips');
    const hb = pickBone('head');
    let hipHead = 0;
    if (ib >= 0 && hb >= 0) {
      const a = sm.skeleton.bones[ib]!.getWorldPosition(new THREE.Vector3());
      const c = sm.skeleton.bones[hb]!.getWorldPosition(new THREE.Vector3());
      hipHead = a.distanceTo(c);
    }
    let hipJointY = 0;
    {
      const ih = pickBone('hips');
      if (ih >= 0) hipJointY = sm.skeleton.bones[ih]!.getWorldPosition(new THREE.Vector3()).y;
    }
    return { y0, y1, z0, z1, supportY: root.userData.supportY || 0, hasDeck: !!root.userData.hasDeck, hipHead, handR, legLow, hipsLow, hipJointY };
  } catch (e) {
    return null;
  }
}

export default createProcRigPieceMesh;
