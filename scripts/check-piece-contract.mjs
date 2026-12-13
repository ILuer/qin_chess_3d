#!/usr/bin/env node
/**
 * scripts/check-piece-contract.mjs
 * ------------------------------------------------------------
 * S0 护栏（M-08a）· 棋子结构契约的**纯 Node CI 断言**（L1 层，无浏览器 / 无 GPU）。
 * ★ S0.1（M-08a2）：DP-4 派生范围扩到 move ∪ 编排层直写；move 冲突由告警升级为硬断言 ⑦。
 *
 * 运行：`npm run check:contract`（= `node --experimental-strip-types scripts/check-piece-contract.mjs`）
 *
 * 覆盖（09 §10.1）：
 *   ① anchor 一致性：`accessories.SLOT_TABLE[*].anchor ≡ pieceJoints.SUBGROUP_JOINTS[type][subgroups[0]]`（11 槽位/14 子组）
 *   ② 黄金值：搬移前后的关节锚点**逐位相同**（14 槽位子组 + 全表 40 关节）
 *   ③ 父链完整性：父存在于同型 joints，且**无环**
 *   ④ 子组名规范：小驼峰、无下划线、无 `__` 前缀（`__` 为 §7.3 乘员命名预留，本轮不应出现）
 *   ⑤ `PIECE_TOP_Y` 梯度：`P < B < A < N < C < R < K` 严格递增 + 与声明值一致
 *   ⑥ DP-4：`zeroChannels(type) ∩ deriveCombatChannels(type) === ∅`（逐型逐通道）；K 无 `banner.z`
 *   ⑦ DP-4（S0.1 硬门）：`zeroChannels ∩ (move ∪ capture ∪ dissolve ∪ 编排层直写) === ∅`（逐型逐通道）
 *      + move 派生证据（P 的 armL/legL/legR、A 的 arms 已排除出 zeroChannels）；POSE_TABLE.move 三段齐备
 *   ⑨ P1（M-08d2-b）· 通道定义源收口：`sub` 为真源、`channels` 为被断言的冗余 ——
 *      I3b 双向集合等式（每型×每态×每 stage，`set(sub 展开) === set(channels)`）；
 *      I3a 通道子组必须 ∈ `SUBGROUP_JOINTS[type]`（堵 ghost 子组）。
 *   ⑧ S1（M-08c）+ S2（M-08d）人形抽象契约 I1–I6（DP-5）：
 *      I1 标准骨链 16 关节 + 7 型（P/A/N/R/C/K/B）声明树（父存在 + 无环）；
 *      I2 已物化 ⊆ 已声明（7 型）+ spec 只路由到真实子组 + 覆盖子组集钉死 + spec anchor ≡ SUBGROUP_JOINTS
 *      （B 判定「无需接入」→ 无 spec，仅补声明树）；I3 `JOINT_DOF`（human 16）+ JSON 同源；
 *      I4 `drivableChannels` 派生；I5 `deriveBindPose` ≡ `VIGNETTE.baseline`。I6（pivot 校正）需渲染几何 → 不在 CI。
 *
 * ⚠ 绝不 import `pieceFactory.ts`（three 走 vendor 别名，纯 Node 下 `Cannot find package 'three'`）。
 *   本脚本仅 import **传递零依赖**的模块（pieceJoints / accessories / CombatConstants / humanoid /
 *   jointDof / vignette）。
 *
 * 任一断言失败 → 打印中文期望/实际并 `process.exit(1)`。
 */

import { SUBGROUP_JOINTS, SUBGROUP_PARENTS, PIECE_TOP_Y } from '../src/render/pieceJoints.ts';
import { SLOT_TABLE } from '../src/render/accessories.ts';
import {
  deriveCombatChannels, deriveZeroChannels, POSE_TABLE,
  DISSOLVE_POSE, CHOREO_WRITE_CHANNELS
} from '../src/render/combat/CombatConstants.ts';
// ★ S1（M-08c）人形抽象接口契约（DP-5 · I1–I5）+ S2（M-08d）逐型铺开的数据源，
//   全部零依赖、可纯 Node import。
import {
  HUMAN_RIG_STD, RIG_TIER, RIG_SEMANTIC, HUMAN_RIG_TREE, POSE_PRESETS,
  PAWN_SPEC, ADVISOR_SPEC,
  RIDER_SPEC, driverSpec, spearmanSpec, cannonSoldierSpec, kingSpec,
  FOOT as HUMANOID_FOOT
} from '../src/render/humanoid.ts';
import { JOINT_DOF, JOINT_DOF_JSON, drivableChannels, deriveBindPose } from '../src/render/jointDof.ts';
import { VIGNETTE } from '../src/render/combat/vignette.ts';

const TYPES = ['P', 'A', 'B', 'N', 'R', 'C', 'K'];

let pass = 0;
const fails = [];
const warns = [];

function chk(cond, msg) {
  if (cond) { pass++; return true; }
  fails.push(msg);
  return false;
}
function section(t) { console.log(`\n── ${t} ──`); }
const j = (v) => JSON.stringify(v);

/* ═══════════════════════════════════════════════════════════════
 * ① anchor 一致性（11 槽位 / 14 子组）
 * ═══════════════════════════════════════════════════════════════ */
section('① anchor 一致性（SLOT_TABLE.anchor ≡ SUBGROUP_JOINTS）');
// ⚠ P1 复核（M-08d2-b）：**构造性恒真，非独立校验** —— `SLOT_TABLE[*].anchor` 本就由
//   `accessories.anchorOf()` 从 `SUBGROUP_JOINTS` 派生（同源读取），故本断言两侧恒等，
//   只能挡住「有人手工写死 anchor 绕开派生」这种回归，不能独立发现坐标错误。
let slotCount = 0;
const seenSubgroups = new Set();
for (const type of Object.keys(SLOT_TABLE)) {
  const joints = SUBGROUP_JOINTS[type];
  chk(!!joints, `[①] ${type}: SUBGROUP_JOINTS 缺少该型`);
  for (const slot of Object.keys(SLOT_TABLE[type])) {
    const spec = SLOT_TABLE[type][slot];
    slotCount++;
    const sg0 = spec.subgroups[0];
    const want = joints && joints[sg0];
    chk(JSON.stringify(spec.anchor) === JSON.stringify(want),
      `[①] ${type}.${slot}: anchor=${j(spec.anchor)} ≠ SUBGROUP_JOINTS.${type}.${sg0}=${j(want)}`);
    for (const sg of spec.subgroups) {
      seenSubgroups.add(`${type}.${sg}`);
      chk(!!(joints && joints[sg]), `[①] ${type}.${slot}: 子组 ${sg} 未在 SUBGROUP_JOINTS.${type} 注册`);
    }
  }
}
chk(slotCount === 11, `[①] 槽位数应为 11，实际 ${slotCount}`);
// ★ S2b-step4：crew 头/肘物化 → R.crew/C.crew 槽位各扩入新子组（+4 → 18）
chk(seenSubgroups.size === 18, `[①] 覆盖子组数应为 18（14 + crew 扩入 4），实际 ${seenSubgroups.size}`);
console.log(`  槽位 ${slotCount} 个 / 覆盖子组 ${seenSubgroups.size} 个`);

/* ═══════════════════════════════════════════════════════════════
 * ② 黄金值（M-06 基线，逐位相同）
 * ═══════════════════════════════════════════════════════════════ */
section('② 黄金值（搬移前后逐位相同）');
// 14 个「槽位引用的子组」锚点（任务书要求）
const GOLD_14 = {
  'P.spear': [0.170, 0.440, -0.020], 'P.shield': [-0.176, 0.400, -0.058],
  'A.sword': [0, 0.328, -0.126], 'A.shield': [0, 0.45, -0.20],
  'K.crown': [0, 0.688, 0], 'K.banner': [0.228, 0.394, 0.126], 'K.capeHem': [0, 0.420, -0.010],
  'R.wheelL': [-0.26, 0.330, 0], 'R.wheelR': [0.26, 0.330, 0], 'R.spearman': [-0.050, 0.451, 0.080],
  'C.wheelL': [-0.145, 0.160, 0.000], 'C.wheelR': [0.145, 0.160, 0.000],
  'C.soldierL': [-0.25, 0.248, 0.09], 'C.soldierR': [0.25, 0.248, 0.09]
};
for (const key of Object.keys(GOLD_14)) {
  const [type, sub] = key.split('.');
  const got = SUBGROUP_JOINTS[type] && SUBGROUP_JOINTS[type][sub];
  chk(JSON.stringify(got) === JSON.stringify(GOLD_14[key]),
    `[②] 黄金值漂移 ${key}: 期望 ${j(GOLD_14[key])} 实际 ${j(got)}`);
}
// 全表 55 关节（★ S2b +5 head；step2 +2−1 A.armR/armL；step3 +3 P/A/K.forearmR；
//   step4 +6 = B.forearmR/L、R.spearmanHead/ForearmR、C.soldierL/RHead；另修正
//   R.driverHead / K.forearmR 两处作者-y 枢轴错值 → piece-local）
const GOLD_ALL = {
  // ★ P4-MOTION-06：新增左肘 forearmL（procRig 物化了双臂肘关节；GLB 资产只有右肘）。
  P: { body: [0, 0.334, 0], head: [0, 0.585, 0], armR: [0.096, 0.419, 0], armL: [-0.096, 0.419, 0], forearmR: [0.122, 0.352, -0.006], forearmL: [-0.106, 0.3625, 0.002], legR: [0.055, 0.300, 0], legL: [-0.055, 0.300, 0], shield: [-0.176, 0.400, -0.058], spear: [0.170, 0.440, -0.020] },
  A: { body: [0, 0.334, 0], head: [0, 0.663, 0], armR: [0.140, 0.474, -0.006], armL: [-0.140, 0.474, -0.006], forearmR: [0.094, 0.470, -0.052], sword: [0, 0.328, -0.126], shield: [0, 0.45, -0.20] },
  // 🔴 L1（#71）+7：N 四蹄（4）+ C throwArm/cannonWheelL/R（3）。锚点 = procRig BONES rest（世界尺度/未镜像）。
  N: { bodyHorse: [0, 0.128, 0], head: [0, 0.691, 0.008], legFL: [0.076, 0.214, -0.140], legFR: [-0.076, 0.214, -0.140], legBL: [0.080, 0.214, 0.165], legBR: [-0.080, 0.214, 0.165], rider: [0, 0.328, 0],
       horseForeL: [-0.062 * 1.22, 0.479,  0.152 * 1.38], horseForeR: [0.062 * 1.22, 0.479,  0.152 * 1.38],
       horseHindL: [-0.062 * 1.22, 0.479, -0.137 * 1.38], horseHindR: [0.062 * 1.22, 0.479, -0.137 * 1.38] },
  B: { bodyRobe: [0, 0.368, 0], hem: [0, 0.110, 0], arms: [0, 0.328, -0.10], forearmR: [0.140, 0.376, -0.026], forearmL: [-0.140, 0.376, -0.026] },
  R: { horses: [0, 0.168, -0.24], body: [0, 0.288, 0.02], driverHead: [0.050, 0.6505000000000001, -0.0534], driver: [0.050, 0.4465, -0.050], spearman: [-0.050, 0.451, 0.080], spearmanHead: [-0.050, 0.66396, 0.08], spearmanForearmR: [0.036239999999999994, 0.5724400000000001, 0.0448], wheelL: [-0.26, 0.330, 0], wheelR: [0.26, 0.330, 0] },
  C: { trebuchet: [0, 0.308, 0], cart: [0, 0.041, 0], soldierL: [-0.25, 0.248, 0.09], soldierR: [0.25, 0.248, 0.09], soldierLHead: [-0.25, 0.35814999999999997, 0.018], soldierRHead: [0.25, 0.35814999999999997, -0.018], counterweight: [0, 0.182, -0.105], wheelL: [-0.145, 0.160, 0.000], wheelR: [0.145, 0.160, 0.000],
       throwArm: [0, 0.520, -0.19], cannonWheelL: [-0.235, 0.078, -0.19], cannonWheelR: [0.235, 0.078, -0.19] },
  K: { body: [0, 0.378, 0], head: [0, 0.626, -0.005], throne: [0, 0.028, 0], crown: [0, 0.688, 0], sword: [0.162, 0.289, -0.018], banner: [0.228, 0.394, 0.126], rArm: [0.140, 0.480, 0.000], forearmR: [0.160, 0.360, 0.040], capeHem: [0, 0.420, -0.010] }
};
let goldenAllN = 0;
for (const type of Object.keys(GOLD_ALL)) {
  for (const sub of Object.keys(GOLD_ALL[type])) {
    goldenAllN++;
    const got = SUBGROUP_JOINTS[type] && SUBGROUP_JOINTS[type][sub];
    chk(JSON.stringify(got) === JSON.stringify(GOLD_ALL[type][sub]),
      `[②] 全表黄金值漂移 ${type}.${sub}: 期望 ${j(GOLD_ALL[type][sub])} 实际 ${j(got)}`);
  }
}
// 55 → 56：P4-MOTION-06 新增 P.forearmL（procRig 左肘物化）
// 🔴 56 → 63：L1（#71）新增 7 键（N 四蹄 4 + C throwArm/cannonWheelL/R 3）
chk(goldenAllN === 63, `[②] 全表关节数应为 63（56 + L1 的 7），实际 ${goldenAllN}`);
// 反向：不得有新增/缺失关节
// ⚠ P1 复核：本「keys 比较」**部分构造性恒真** —— `GOLD_ALL` 的字面量键在 S0 搬移时抄自
//   同一张表，且 ② 已逐值 pin 全部 40 关节；此处仅作「键集合」的二道钉，独立发现力有限。
for (const type of Object.keys(SUBGROUP_JOINTS)) {
  const gotKeys = Object.keys(SUBGROUP_JOINTS[type]).sort();
  const wantKeys = Object.keys(GOLD_ALL[type] || {}).sort();
  chk(gotKeys.join(',') === wantKeys.join(','),
    `[②] ${type} 关节键集合变化：实际 [${gotKeys}] 期望 [${wantKeys}]`);
}
console.log(`  14 槽位子组锚点 + 全表 ${goldenAllN} 关节逐位校验`);

/* ═══════════════════════════════════════════════════════════════
 * ③ 父链完整性（存在 + 无环）
 * ═══════════════════════════════════════════════════════════════ */
section('③ 父链完整性（父存在 + 无环）');
let edgeCount = 0;
// ★ S2b：父链表扩至 head 嵌套（head→body/rider、driverHead→driver）。
//   ③ 的「父存在于同型 joints」与无环检测对任意表结构有效；此快照钉死 S2b 新表。
const GOLD_PARENTS = {
  // ★ S2b-step3：forearmR 嵌套于上臂子组（K 上臂子组名为 rArm）
  // ★ S2b-step4：B.forearmR/L → arms（B 无独立 armR/armL 子组）；
  //   crew 头/肘 → 所属乘员组（crew 的 armR 未独立物化）。
  //   ⚠ 键序必须与 pieceJoints.SUBGROUP_PARENTS 字面量一致（③ 走 JSON.stringify 全等）。
  B: { forearmR: 'arms', forearmL: 'arms' },
  P: { spear: 'armR', head: 'body', forearmR: 'armR' },
  A: { head: 'body', forearmR: 'armR' },
  N: { head: 'rider' },
  R: { driverHead: 'driver', spearmanHead: 'spearman', spearmanForearmR: 'spearman' },
  C: { soldierLHead: 'soldierL', soldierRHead: 'soldierR' },
  K: { head: 'body', forearmR: 'rArm' }
};
// ⚠ P1 复核：`GOLD_PARENTS` 快照把整张父链表钉死为「仅 1 条 P.spear→armR」，
//   使下方「父存在于同型 joints」循环在构造上恒真（表已固定 ⇒ 父必然存在）。
//   真正有独立价值的只有**无环检测**（对任意表结构有效）。
chk(JSON.stringify(SUBGROUP_PARENTS) === JSON.stringify(GOLD_PARENTS),
  `[③] SUBGROUP_PARENTS 全集变化：实际 ${j(SUBGROUP_PARENTS)} 期望 ${j(GOLD_PARENTS)}`);
for (const type of Object.keys(SUBGROUP_PARENTS)) {
  const joints = SUBGROUP_JOINTS[type] || {};
  const parents = SUBGROUP_PARENTS[type] || {};
  for (const child of Object.keys(parents)) {
    edgeCount++;
    const parent = parents[child];
    chk(!!joints[child], `[③] ${type}: 子组 ${child} 自身未注册`);
    chk(!!joints[parent], `[③] ${type}.${child}: 父组 ${parent} 不存在于同型 joints`);
  }
  // 无环检测（沿父链走，seen 去重）
  for (const start of Object.keys(parents)) {
    const seen = new Set();
    let cur = start;
    let acyclic = true;
    while (cur && parents[cur]) {
      if (seen.has(cur)) { acyclic = false; break; }
      seen.add(cur);
      cur = parents[cur];
    }
    chk(acyclic, `[③] ${type}: 父链成环，起点 ${start}`);
  }
}
console.log(`  父链 ${edgeCount} 条，父存在 + 无环校验通过`);

/* ═══════════════════════════════════════════════════════════════
 * ④ 子组名规范（小驼峰、无下划线、无 __ 前缀）
 * ═══════════════════════════════════════════════════════════════ */
section('④ 子组名规范（小驼峰 / 无下划线 / 无 __ 前缀）');
const NAME_RE = /^[a-z][A-Za-z0-9]*$/;
let nameN = 0;
for (const type of Object.keys(SUBGROUP_JOINTS)) {
  for (const sub of Object.keys(SUBGROUP_JOINTS[type])) {
    nameN++;
    chk(NAME_RE.test(sub), `[④] ${type}.${sub}: 子组名非小驼峰 / 含非法字符`);
    chk(sub.indexOf('_') < 0, `[④] ${type}.${sub}: 子组名含下划线（禁止）`);
    chk(!sub.startsWith('__'), `[④] ${type}.${sub}: 子组名以 __ 前缀（§7.3 乘员命名预留，本轮不应出现）`);
  }
}
for (const type of Object.keys(SLOT_TABLE)) {
  for (const slot of Object.keys(SLOT_TABLE[type])) {
    for (const sg of SLOT_TABLE[type][slot].subgroups) {
      chk(NAME_RE.test(sg) && sg.indexOf('_') < 0, `[④] 槽位子组名违规 ${type}.${sg}`);
    }
  }
}
console.log(`  子组名 ${nameN} 个合规；零件名 r.* 规范需构建器几何 → 不在本脚本（CI 无 GPU）范围`);

/* ═══════════════════════════════════════════════════════════════
 * ⑤ PIECE_TOP_Y 梯度（严格递增 + 与声明一致）
 * ═══════════════════════════════════════════════════════════════ */
section('⑤ PIECE_TOP_Y 梯度（P<B<A<N<C<R<K）');
const GOLD_TOP_Y = { P: 0.70, N: 0.86, B: 0.74, A: 0.79, R: 0.99, C: 0.90, K: 1.00 };
for (const type of Object.keys(GOLD_TOP_Y)) {
  chk(PIECE_TOP_Y[type] === GOLD_TOP_Y[type],
    `[⑤] PIECE_TOP_Y.${type} 漂移：期望 ${GOLD_TOP_Y[type]} 实际 ${PIECE_TOP_Y[type]}`);
}
const order = ['P', 'B', 'A', 'N', 'C', 'R', 'K'];
for (let i = 1; i < order.length; i++) {
  const a = PIECE_TOP_Y[order[i - 1]];
  const b = PIECE_TOP_Y[order[i]];
  chk(typeof a === 'number' && typeof b === 'number' && a < b,
    `[⑤] 梯度断裂：${order[i - 1]}(${a}) 应 < ${order[i]}(${b})`);
}
console.log(`  梯度 ${order.map((t) => `${t}=${PIECE_TOP_Y[t]}`).join(' < ')}`);

/* ═══════════════════════════════════════════════════════════════
 * ⑥ DP-4 · zeroChannels 派生 + 战斗通道避让
 * ═══════════════════════════════════════════════════════════════ */
section('⑥ DP-4 · zeroChannels ∩ 战斗通道 = ∅（逐型逐通道）');
// S0.1 后 zeroChannels 期望值（集合，排序）。
const GOLD_ZERO = {
  P: ['armR.z', 'body.x', 'body.y'],           // ★ S0.1：剔除 move 驱动的 armL.x / legL.x / legR.x
  A: ['body.y', 'body.z'],                     // ★ S0.1：剔除 move 驱动的 arms.x（body.y 为 S0 修复项）
  B: ['arms.x'],
  // 🔴 2026-12-02 N 马实施：删 vignette 四蹄假通道（legFL.x 是永久 ghost——procRig BONES 无此骨），
  //   N.zeroChannels 从 ['bodyHorse.y','legFL.x'] 变 ['bodyHorse.y']。死通道清除，非回归。
  N: ['bodyHorse.y'],
  R: ['body.x', 'spearman.y', 'spearman.z'],
  C: [],
  // 62 §U-4/X-11：K 剑腰挂、战斗通道不再驱动 sword ⇒ idle 的 sword.z 回到 zeroChannels（busy 期归零）。
  K: ['body.x', 'rArm.x', 'sword.z']             // S0：剔除越界的 banner.z；腰挂清理后 +sword.z 非回归
};
// S0.1 前（= S0 派生值）基线，用于登记 S0.1 的差异
const PRE_S0_1 = {
  P: ['armL.x', 'armR.z', 'body.x', 'body.y', 'legL.x', 'legR.x'],
  A: ['arms.x', 'body.y', 'body.z'],
  B: ['arms.x'],
  // 🔴 2026-12-02 N 马实施：legFL.x 死通道已删（见 GOLD_ZERO 注），PRE_S0_1 冻结基线同步。
  N: ['bodyHorse.y'],
  R: ['body.x', 'spearman.y', 'spearman.z'],
  C: [],
  K: ['body.x', 'rArm.x', 'sword.z']  // 冻结基线同步 K 腰挂清理（战斗侧已不写 sword）
};
// S0 前「手抄表」基线（历史），仅用于 S0 差异登记（A +body.y / K −banner.z）
const PRE_S0_HAND = {
  P: ['armL.x', 'armR.z', 'body.x', 'body.y', 'legL.x', 'legR.x'],
  A: ['arms.x', 'body.z'],
  B: ['arms.x'],
  // 🔴 2026-12-02 N 马实施：同 GOLD_ZERO——legFL.x 死通道已删，基线同步（PRE_S0_1 冻结值后续按新实现改）
  N: ['bodyHorse.y'],
  R: ['body.x', 'spearman.y', 'spearman.z'],
  C: [],
  K: ['body.x', 'banner.z', 'rArm.x']
};
const sortJoin = (a) => [...a].sort().join(',');
const diffOf = (a, b) => {
  const d = [];
  for (const ch of new Set([...a, ...b])) {
    const ia = a.includes(ch), ib = b.includes(ch);
    if (ia && !ib) d.push(`+${ch}`);
    if (!ia && ib) d.push(`-${ch}`);
  }
  return d;
};
for (const type of TYPES) {
  const zero = deriveZeroChannels(type);
  const combat = deriveCombatChannels(type);
  // ① 核心避让断言（R-Z2）
  for (const ch of zero) {
    chk(!combat.has(ch), `[⑥] ${type}: zeroChannels 含战斗通道 ${ch}（违反 R-Z2）`);
  }
  // ② 期望值（严格 pin，不放宽）
  chk(sortJoin(zero) === sortJoin(GOLD_ZERO[type]),
    `[⑥] ${type}.zeroChannels 派生值异常：实际 ${j([...zero].sort())} 期望 ${j([...GOLD_ZERO[type]].sort())}`);
  // ③ 登记：S0.1 差异（相对 S0 派生值）
  const d1 = diffOf(zero, PRE_S0_1[type]);
  if (d1.length) warns.push(`[⑥-登记 S0.1] ${type}.zeroChannels：${d1.join(' ')}`);
  // ④ 登记：S0 差异（相对 S0 前手抄表）
  const d0 = diffOf(zero, PRE_S0_HAND[type]);
  if (d0.length) warns.push(`[⑥-登记 S0] ${type}.zeroChannels：${d0.join(' ')}`);
}
// K 不含 banner.z
chk(!deriveZeroChannels('K').includes('banner.z'), `[⑥] K.zeroChannels 仍含 banner.z（DP-4 未修）`);
chk(deriveCombatChannels('K').has('banner.z'), `[⑥] K 战斗通道集应含 banner.z（POSE_TABLE.K 四态均驱动）`);
// POSE_TABLE 完整性：7 型均有 capture + move 三段（保证 PieceChoreography switch 回退不可达）
for (const type of TYPES) {
  const cap = POSE_TABLE[type] && POSE_TABLE[type].capture;
  const mv = POSE_TABLE[type] && POSE_TABLE[type].move;
  chk(!!(cap && cap.anticipation && cap.action && cap.recovery),
    `[⑥] POSE_TABLE.${type}.capture 三段不完整（PieceChoreography 回退分支将被触发）`);
  chk(!!(mv && mv.anticipation && mv.action && mv.recovery),
    `[⑥] POSE_TABLE.${type}.move 三段不完整（PieceChoreography 移动回退分支将被触发）`);
}
console.log('  ' + TYPES.map((t) => `${t}=[${[...deriveZeroChannels(t)].sort().join(' ')}]`).join('\n  '));

/* ═══════════════════════════════════════════════════════════════
 * ⑦ DP-4（S0.1 硬门）· move ∪ capture ∪ dissolve ∪ 编排层直写 与 zeroChannels 不相交
 *   —— 取代 S0 的「move 冲突仅告警」；根因已修，不再有信息性豁免。
 * ═══════════════════════════════════════════════════════════════ */
section('⑦ DP-4（S0.1）· zeroChannels ∩ (move ∪ capture ∪ dissolve ∪ 编排层直写) = ∅');
const normCh = (c) => { const p = String(c).split('.'); return p.length === 3 ? `${p[0]}.${p[2]}` : String(c); };
const combatSources = (type) => {
  const rhs = new Set();
  const entry = POSE_TABLE[type];
  for (const state of ['move', 'capture']) {
    const st = entry && entry[state];
    if (!st) continue;
    for (const stage of ['anticipation', 'action', 'recovery']) {
      const seg = st[stage];
      if (seg && Array.isArray(seg.channels)) for (const c of seg.channels) rhs.add(normCh(c));
    }
  }
  const sga = DISSOLVE_POSE[type] && DISSOLVE_POSE[type].subGroupActions;
  if (sga) for (const sub of Object.keys(sga)) {
    const a = sga[sub];
    if (a && a.rotX !== undefined) rhs.add(`${sub}.x`);
    if (a && a.rotZ !== undefined) rhs.add(`${sub}.z`);
  }
  for (const c of (CHOREO_WRITE_CHANNELS[type] || [])) rhs.add(normCh(c));
  return rhs;
};
for (const type of TYPES) {
  const zero = new Set(deriveZeroChannels(type));
  for (const ch of combatSources(type)) {
    chk(!zero.has(ch), `[⑦] ${type}: zeroChannels 含战斗/编排通道 ${ch}（违反 R-Z2 硬门）`);
  }
}
// S0.1 修复证据：P 的移动左臂/双腿、A 的移动摆臂 已排除出 zeroChannels
for (const ch of ['armL.x', 'legR.x', 'legL.x']) {
  chk(!deriveZeroChannels('P').includes(ch), `[⑦] P.zeroChannels 仍含 move 通道 ${ch}（S0.1 未修）`);
  chk(deriveCombatChannels('P').has(ch), `[⑦] P 战斗通道集应含 move 通道 ${ch}`);
}
// ★ S2b-step2：A 的 move 战斗通道 arms.x → armR.x + armL.x（等值镜像，§7.3 #1）
chk(!deriveZeroChannels('A').includes('arms.x'), `[⑦] A.zeroChannels 仍含 move 通道 arms.x（S0.1 未修）`);
chk(deriveCombatChannels('A').has('armR.x') && deriveCombatChannels('A').has('armL.x'), `[⑦] A 战斗通道集应含镜像后的 armR.x + armL.x（S2b-step2）`);
chk(!deriveCombatChannels('A').has('arms.x'), `[⑦] A 战斗通道集不应再含合并节点 arms.x（S2b-step2）`);
chk(!deriveZeroChannels('A').includes('armR.x') && !deriveZeroChannels('A').includes('armL.x'), `[⑦] A.zeroChannels 不应含战斗通道 armR.x/armL.x（S2b-step2）`);
// 编排层直写覆盖证据（C 炮 executeCannon counterweight.z 此前完全遗漏）
chk(deriveCombatChannels('C').has('counterweight.z'), `[⑦] C 战斗通道集应含编排层直写 counterweight.z`);
chk(deriveCombatChannels('C').has('cart.x'), `[⑦] C 战斗通道集应含编排层直写 cart.x`);
// S0.1 只应改 P/A：其余 5 型与 S0 派生值逐项相同
for (const type of ['B', 'N', 'R', 'C', 'K']) {
  chk(sortJoin(deriveZeroChannels(type)) === sortJoin(PRE_S0_1[type]),
    `[⑦] ${type}.zeroChannels 发生预期外变化（S0.1 只应改 P/A）：实际 ${j([...deriveZeroChannels(type)].sort())}`);
}
console.log('  ' + TYPES.map((t) => `${t}=[${[...deriveZeroChannels(t)].sort().join(' ')}]`).join('\n  '));

/* ═══════════════════════════════════════════════════════════════
 * ℹ 登记（信息性，不判失败）
 * ═══════════════════════════════════════════════════════════════ */
section('ℹ 登记（信息性，不判失败）');
if (warns.length) { for (const w of warns) console.log('  ' + w); } else { console.log('  无 zeroChannels 差异。'); }
// S0.1 发现：POSE_TABLE.N.move 未声明四腿 —— 与「声明通道」漂移（未处置，登记待 S1+）
const nMoveChs = (() => {
  const s = new Set();
  const mv = POSE_TABLE.N && POSE_TABLE.N.move;
  if (mv) for (const stage of ['anticipation', 'action', 'recovery']) {
    const seg = mv[stage];
    if (seg && Array.isArray(seg.channels)) for (const c of seg.channels) s.add(normCh(c));
  }
  return s;
})();
const N_LEG_DECLARED = ['legFL.x', 'legFR.x', 'legBL.x', 'legBR.x'];
const nDrift = N_LEG_DECLARED.filter((c) => !nMoveChs.has(c));
console.log('  ⚠ S0.1 发现（登记待 S1+）：POSE_TABLE.N.move 未声明四腿通道 ' + nDrift.join('/'));
console.log('     —— PieceChoreography.moveFlourish[N] 的 switch 回退 + resetMovePose 声明了它们，');
console.log('        但回退分支在 POSE_TABLE 齐备时不可达（死代码）→ Sprint-3「四腿 trot」实为未生效。');
console.log('        CHOREO_WRITE_CHANNELS 刻意不收录，以免把 N.legFL.x 挤出 zeroChannels（冻结抬腿）。');

/* ═══════════════════════════════════════════════════════════════
 * ⑧ S1（M-08c）· 人形抽象接口契约 I1–I6（DP-5）
 *   I1 关节命名表 / 父子链（声明式完整骨架树）
 *   I2 已物化 ⊆ 已声明 + spec 锚点 ≡ SUBGROUP_JOINTS
 *   I3 关节可动域总表（JOINT_DOF + JSON 快照）
 *   I4 可驱动通道清单（由 I3 派生）
 *   I5 缺省姿态（派生自 VIGNETTE.baseline）
 *   I6 pivot 校正清单（需渲染几何 → 不在 CI）
 * ═══════════════════════════════════════════════════════════════ */
section('⑧ S1 人形抽象契约 I1–I6（DP-5）');
const RIG_ROOT = 'idleGroup';

// ── I1 · 关节命名表 + 父子链 ──
const stdNames = Object.keys(HUMAN_RIG_STD);
chk(stdNames.length === 16, `[⑧-I1] HUMAN_RIG_STD 应为 16 关节，实际 ${stdNames.length}`);
for (const n of stdNames) {
  const p = HUMAN_RIG_STD[n];
  chk(p === RIG_ROOT || stdNames.includes(p), `[⑧-I1] ${n} 的父 ${p} 不在标准表且非根`);
  chk(!!RIG_TIER[n], `[⑧-I1] ${n} 缺 RIG_TIER`);
  chk(!!RIG_SEMANTIC[n], `[⑧-I1] ${n} 缺 RIG_SEMANTIC`);
  chk(['T0', 'T1', 'T2', 'attach'].includes(RIG_TIER[n]), `[⑧-I1] ${n} tier 非法：${RIG_TIER[n]}`);
}
for (const start of stdNames) {
  const seen = new Set(); let cur = start; let ok = true;
  while (cur && cur !== RIG_ROOT) {
    if (seen.has(cur)) { ok = false; break; }
    seen.add(cur); cur = HUMAN_RIG_STD[cur];
  }
  chk(ok, `[⑧-I1] 标准骨链成环，起点 ${start}`);
}
for (const type of Object.keys(HUMAN_RIG_TREE)) {
  const tree = HUMAN_RIG_TREE[type];
  const names = Object.keys(tree);
  for (const n of stdNames) chk(names.includes(n), `[⑧-I1] ${type} 声明树缺标准关节 ${n}`);
  for (const n of names) {
    const p = tree[n];
    chk(p === RIG_ROOT || names.includes(p), `[⑧-I1] ${type}.${n} 父 ${p} 未声明`);
  }
}
chk(!!HUMAN_RIG_TREE.P && !!HUMAN_RIG_TREE.A, '[⑧-I1] HUMAN_RIG_TREE 应含 P/A');
// S2：7 型声明树齐备
for (const t of TYPES) chk(!!HUMAN_RIG_TREE[t], `[⑧-I1] HUMAN_RIG_TREE 缺 ${t} 声明树`);
console.log(`  标准骨链 ${stdNames.length} 关节；声明树 ${TYPES.map((t) => t + '=' + Object.keys(HUMAN_RIG_TREE[t] || {}).length).join(' ')}`);

// ── I2 · 已物化 ⊆ 已声明 + spec 只路由到真实子组 + spec 锚点 ≡ SUBGROUP_JOINTS ──
// 逐型 spec（S2：N/R/C/K 用工厂实例化；带参类型的实参 = pieceFactory 真实调用实参）。
const SPECS = {
  P: [PAWN_SPEC],
  A: [ADVISOR_SPEC],
  N: [RIDER_SPEC],
  R: [driverSpec(0.050, -0.050, 0.85, 0.405), spearmanSpec(-0.050, 0.080, 0.88, 0.405)],
  C: [cannonSoldierSpec('soldierL', -0.250, HUMANOID_FOOT, 0.95, 1),
      cannonSoldierSpec('soldierR', 0.250, HUMANOID_FOOT, 0.95, -1)],
  K: [kingSpec()]
};
// spec **覆盖的子组集**（钉死，防「悄悄扩/缩子组」）—— 必须 ⊆ SUBGROUP_JOINTS[type]。
// ★ S2b：P/A/N/K +R.driver 拆出 head/driverHead。
// ★ S2b-step4：crew 头/肘物化 + 变体路径同步改造（SLOT_TABLE crew 槽位扩入对应子组，
//   halberdier/sapper 变体构建器按 ctx.subgroup 分支重建 —— 不再叠加重复几何）。
//   C 兵默认推车无持械臂 → 肘按精选档跳过。
const EXPECTED = {
  P: [['body', 'armR', 'armL', 'forearmR', 'legR', 'legL', 'shield', 'spear', 'head']],
  A: [['body', 'armR', 'armL', 'forearmR', 'sword', 'shield', 'head']],
  N: [['rider', 'head']],
  R: [['driver', 'driverHead'], ['spearman', 'spearmanHead', 'spearmanForearmR']],
  C: [['soldierL', 'soldierLHead'], ['soldierR', 'soldierRHead']],
  K: [['body', 'rArm', 'forearmR', 'head']]
};
for (const type of Object.keys(SPECS)) {
  const tree = HUMAN_RIG_TREE[type];
  chk(!!tree, `[⑧-I2] ${type} 无声明树`);
  // (a) 已物化 ⊆ 已声明（S0 起不变量；S2 扩到全 7 型）
  const materialized = Object.keys(SUBGROUP_JOINTS[type] || {});
  for (const sg of materialized) chk(!!(tree && tree[sg]), `[⑧-I2] ${type}.${sg} 已物化但未在声明树`);
  SPECS[type].forEach((spec, si) => {
    const jointNames = spec.joints.map((jt) => jt.name);
    // ⚠ P1 复核：本「keys 比较」**构造性弱校验** —— `joints[].name` 与 `grouping` 键同在
    //   一份 spec 字面量中作者手写，比的是同源两字段（能挡漏写，但非独立几何校验）。
    chk(sortJoin(jointNames) === sortJoin(Object.keys(spec.grouping)), `[⑧-I2] ${type}#${si} grouping 键与 joints 名不一致`);
    const targetGroups = new Set(jointNames.map((n) => spec.grouping[n] || n));
    // (b) spec 只路由到**真实物化子组**（不凭空造子组、不引入新子组）
    for (const g of targetGroups) chk(materialized.includes(g), `[⑧-I2] ${type}#${si} spec 路由到未物化子组 ${g}`);
    // (c) 覆盖子组集 = 钉死期望（防悄然增减；P/A 期望恰为全集 → 等价于 S1 的「零子组增减」）
    chk(sortJoin([...targetGroups]) === sortJoin(EXPECTED[type][si]),
      `[⑧-I2] ${type}#${si} spec 子组集 [${[...targetGroups]}] ≠ 期望 [${EXPECTED[type][si]}]`);
    // (d) 每个 spec 关节 anchor ≡ SUBGROUP_JOINTS[type][目标子组]
    for (const jt of spec.joints) {
      const g = spec.grouping[jt.name] || jt.name;
      const want = SUBGROUP_JOINTS[type][g];
      chk(!!want, `[⑧-I2] ${type}#${si}.${jt.name} 目标子组 ${g} 无锚点`);
      chk(JSON.stringify(jt.anchor) === JSON.stringify(want),
        `[⑧-I2] ${type}#${si}.${jt.name} anchor=${j(jt.anchor)} ≠ joint.${g}=${j(want)}`);
    }
  });
}
// B：★ S2 如实判定「无需接入」（躯干为 Lathe 深衣单体，无 per-limb 骨段）→ 无 spec；
//    仅校验其声明树覆盖全部物化子组（已物化 ⊆ 已声明 对 B 亦成立）。
{
  const tree = HUMAN_RIG_TREE.B;
  chk(!!tree, '[⑧-I2] B 无声明树');
  for (const sg of Object.keys(SUBGROUP_JOINTS.B || {})) {
    chk(!!(tree && tree[sg]), `[⑧-I2] B.${sg} 已物化但未在声明树`);
  }
}
chk(HUMANOID_FOOT === 0.086, `[⑧-I2] humanoid.FOOT 漂移：${HUMANOID_FOOT}（应 0.086 = pieceFactory.FOOT）`);
console.log('  I2：已物化 ⊆ 已声明（7 型）；spec 只路由到真实子组、覆盖集钉死、anchor 逐项 ≡ SUBGROUP_JOINTS；B 无 spec（判定：无需接入）');

// ── I3 · 关节可动域总表 + JSON 快照 ──
const dofNames = Object.keys(JOINT_DOF);
const dofHuman = dofNames.filter((n) => JOINT_DOF[n].group === 'human');
chk(dofHuman.length === 21, `[⑧-I3] JOINT_DOF human 组应 21（16 标准身 + S2b driverHead + step4 spearmanHead/spearmanForearmR/soldierLHead/soldierRHead），实际 ${dofHuman.length}`);
for (const n of dofNames) {
  const d = JOINT_DOF[n];
  chk(d.name === n, `[⑧-I3] ${n} name 字段不一致`);
  chk(typeof d.parent === 'string' && d.parent.length > 0, `[⑧-I3] ${n} 缺 parent`);
  chk(typeof d.isObject3D === 'boolean' && typeof d.drivable === 'boolean', `[⑧-I3] ${n} 布尔字段缺失`);
  for (const ax of Object.keys(d.axisLimits || {})) {
    chk(['x', 'y', 'z'].includes(ax), `[⑧-I3] ${n} 非法轴 ${ax}`);
    const lim = d.axisLimits[ax];
    chk(Array.isArray(lim) && lim.length === 2 && lim[0] <= lim[1], `[⑧-I3] ${n}.${ax} 限位非法 ${j(lim)}`);
  }
}
// ⚠ P1 复核：**构造性恒真，非独立校验** —— `JOINT_DOF_JSON` 在 `jointDof.ts` 中由
//   `JSON.stringify(JOINT_DOF)` 生成，故 `parse(JSON)` 与原对象恒等；只能挡住「两者被拆成手工副本」。
chk(JSON.stringify(JSON.parse(JOINT_DOF_JSON)) === JSON.stringify(JOINT_DOF), '[⑧-I3] JOINT_DOF_JSON 与 JOINT_DOF 不同源');
console.log(`  I3：JOINT_DOF ${dofNames.length} 关节（human ${dofHuman.length} / horse ${dofNames.filter((n) => JOINT_DOF[n].group === 'horse').length} / chassis ${dofNames.filter((n) => JOINT_DOF[n].group === 'chassis').length}）`);

// ── I4 · 可驱动通道清单（由 I3 派生）──
const chans = drivableChannels();
chk(Array.isArray(chans) && chans.length > 0, '[⑧-I4] drivableChannels 为空');
const allChanSet = new Set();
for (const n of dofNames) for (const ax of Object.keys(JOINT_DOF[n].axisLimits || {})) allChanSet.add(`${n}.${ax}`);
for (const c of chans) {
  chk(/^[A-Za-z][A-Za-z0-9]*\.(x|y|z)$/.test(c), `[⑧-I4] 通道格式非法：${c}`);
  chk(allChanSet.has(c), `[⑧-I4] 通道 ${c} 不在 axisLimits 并集`);
}
console.log(`  I4：可驱动通道 ${chans.length} 条（格式合法且 ⊆ axisLimits 并集 ${allChanSet.size} 条）`);

// ── I5 · 缺省姿态（派生自 VIGNETTE.baseline）──
// ⚠ P1 复核：**构造性恒真，非独立校验** —— `deriveBindPose(type)` 内部即读
//   `VIGNETTE[type].baseline`（见 jointDof.ts:119-126），而此处 `want` 亦由同一字段构造
//   ⇒ 两侧同源必等。它只能证明「派生链未断」，不能独立校验 baseline 数值。
for (const type of TYPES) {
  const bp = deriveBindPose(type);
  const def = VIGNETTE[type];
  const want = {};
  if (def && Array.isArray(def.baseline)) for (const b of def.baseline) want[`${b.sub}.${b.axis}`] = b.to;
  chk(JSON.stringify(bp) === JSON.stringify(want), `[⑧-I5] ${type} bindPose ≠ VIGNETTE.baseline：${j(bp)} vs ${j(want)}`);
}
for (const pn of ['stand', 'walk', 'ride', 'sit', 'operate']) chk(!!POSE_PRESETS[pn], `[⑧-I5] POSE_PRESETS 缺 ${pn}`);
console.log('  I5：7 型 bindPose 派生自 VIGNETTE.baseline；5 个姿态预设齐备');

// ── I6 · pivot 校正清单（需渲染几何 → 不在 CI）──
console.log('  I6：pivot 校正需渲染几何（GPU/CDP）→ 不在本 CI；基线由 devtools/audit-pieces.mjs（_m06-audit.json）承担，');

/* ═══════════════════════════════════════════════════════════════
 * ⑨ P1（M-08d2-b）· 通道定义源收口：`sub` 为真源，`channels` 为**被断言的冗余**
 *
 *   背景：`deriveCombatChannels` 原只读 `seg.channels`（手工并行维护的冗余副本），
 *   而运行时按 `seg.sub` 驱动 → 「加 sub 忘加 channels」会漏出战斗集 → 留在
 *   `deriveZeroChannels` 差集 → `_busy` 每帧归零 ⇒ **动作静默失效**，且旧契约抓不到
 *   （两边同源自同一份不完整数据 → 构造性恒真）。P1 已把派生源改为 `sub`；本节补断言：
 *     I3b（双向集合等式）：每型 × 每态 × 每 stage，`set(sub 展开的 rotation 通道) === set(channels)`；
 *     I3a（子组注册）：每个通道的 `subgroup` 必须 ∈ `SUBGROUP_JOINTS[type]`（堵 ghost 子组）。
 * ═══════════════════════════════════════════════════════════════ */
section('⑨ P1 通道定义源收口（I3a 子组注册 / I3b sub≡channels 双向）');
const STATES = ['idle', 'move', 'capture'];
const STAGES = ['anticipation', 'action', 'recovery'];
/** 'sub.rotation.x' → 'sub.x'；'sub.x' → 'sub.x'；position/scale/其它 → null（只认 rotation，与派生态一致） */
const rotCh = (c) => {
  const p = String(c).split('.');
  if (p.length === 2) return c;
  if (p.length === 3) return p[1] === 'rotation' ? `${p[0]}.${p[2]}` : null;
  return null;
};
/** 由 `seg.sub` 展开 rotation 通道集（与 deriveCombatChannels 同口径） */
const expandSubRot = (seg) => {
  const s = new Set();
  if (!seg || !seg.sub) return s;
  for (const sub of Object.keys(seg.sub)) {
    const props = seg.sub[sub];
    if (!props || typeof props !== 'object') continue;
    for (const prop of Object.keys(props)) {
      const axes = props[prop];
      if (!axes || typeof axes !== 'object') continue;
      for (const ax of Object.keys(axes)) {
        const k = rotCh(`${sub}.${prop}.${ax}`);
        if (k) s.add(k);
      }
    }
  }
  return s;
};
let i3bChecks = 0;
let i3aChecks = 0;
for (const type of TYPES) {
  const joints = SUBGROUP_JOINTS[type] || {};
  const entry = POSE_TABLE[type];
  if (!entry) continue;
  for (const state of STATES) {
    const st = entry[state];
    if (!st) continue;
    for (const stage of STAGES) {
      const seg = st[stage];
      if (!seg) continue;
      const subSet = expandSubRot(seg);
      const chRaw = Array.isArray(seg.channels) ? seg.channels : [];
      const chSet = new Set(chRaw.map(rotCh).filter(Boolean));
      // I3b · sub ⊆ channels（堵「加了 sub 忘加 channels」）
      for (const ch of subSet) {
        i3bChecks++;
        chk(chSet.has(ch),
          `[⑨-I3b] ${type}.${state}.${stage}: sub 有通道 ${ch} 但 channels 未声明（← 会静默吞掉该动作，须同步 channels）`);
      }
      // I3b · channels ⊆ sub（堵「channels 残留 sub 已删的幽灵通道」）
      for (const ch of chSet) {
        i3bChecks++;
        chk(subSet.has(ch),
          `[⑨-I3b] ${type}.${state}.${stage}: channels 有通道 ${ch} 但 sub 中不存在（幽灵通道）`);
      }
      // I3a · 每个通道的子组必须 ∈ SUBGROUP_JOINTS[type]
      for (const ch of new Set([...subSet, ...chSet])) {
        i3aChecks++;
        const sub = ch.slice(0, ch.indexOf('.'));
        chk(!!joints[sub],
          `[⑨-I3a] ${type}.${state}.${stage}: 通道 ${ch} 引用未注册子组 ${sub}（ghost 子组）`);
      }
      // I3a · raw `sub` 键（含 position/scale）也必须注册
      if (seg.sub) for (const sub of Object.keys(seg.sub)) {
        i3aChecks++;
        chk(!!joints[sub],
          `[⑨-I3a] ${type}.${state}.${stage}: sub 键 ${sub} 未在 SUBGROUP_JOINTS 注册`);
      }
    }
  }
}
console.log(`  I3a 子组注册校验 ${i3aChecks} 项 / I3b 双向集合等式 ${i3bChecks} 项（sub 为真源，channels 为冗余副本）`);

/* ═══════════════════════════════════════════════════════════════
 * 汇总
 * ═══════════════════════════════════════════════════════════════ */
console.log('\n════════════════════════════════════════════');
if (fails.length) {
  console.log(`✗ check-piece-contract 失败：${fails.length} 项（通过 ${pass} 项）`);
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
// ⚠ P1 复核：`pass` = **`chk()` 调用次数**（逐项循环放大：I2 每关节/每 spec、I3a/I3b 每型×每态×每 stage
//   各记一项、⑥⑦ 每型逐通道…）。**真实「独立不变量」约 25–30 条**，本数字是断言执行量而非覆盖度，
//   不可当"校验强度"引用（历史 S1 曾据此外报「542 / 1149」口径混淆）。
console.log(`✓ check-piece-contract 通过：${pass} 项断言全绿`);
console.log(`  锚点 ${slotCount} 槽位/${seenSubgroups.size} 子组 · 关节 ${goldenAllN} 个 · 父链 ${edgeCount} 条 · 子组名 ${nameN} 个`);
console.log(`  zeroChannels：${TYPES.map((t) => t + '=' + deriveZeroChannels(t).length).join(' ')}（S0.1：P/A 已剔除 move 通道；K 已剔除 banner.z）`);
console.log(`  S1/S2 人形契约：I1 骨链 ${stdNames.length} · I2 物化⊆声明（7 型，N/R/C/K 已接 spec、B 无需接入）· I3 DOF ${dofNames.length} · I4 通道 ${chans.length} · I5 bindPose 7 型 · I6 见 audit-pieces`);
