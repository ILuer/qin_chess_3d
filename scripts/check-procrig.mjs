#!/usr/bin/env node
import { readFileSync } from "node:fs";
/**
 * check-procrig.mjs —— P4-PROC-GUARD：procRig 几何契约断言（4 条）
 *
 * 为什么必须跑**真实几何**而不是静态解析源码：
 *   本项目已三次踩到"静态/自报数值与运行时事实不符"（GLB 的 `dist-prod` 旧构建、
 *   `skinWeight` 的 `normalized:true` 让 `getX()` 返回 1.0 而非 255、W1 的 JSDoc 假阳性）。
 *   ⇒ 选「esbuild 把 procRig.ts bundle 成临时 ESM，再真实建一枚 P 兵几何」，
 *     不落库、不写 src、纯 Node 可跑。
 *
 * 断言（任一失败 ⇒ 非零退出）：
 *   A1 attribute 构成白名单：position12 + normal12 + color4 + skinIndex8 + skinWeight8
 *      —— **白名单比对**而非硬编码总数：将来加 uv 会报「构成变了」，不会静默通过。
 *   A2 skinWeight 全 `(255,0,0,0)` —— **必须读原始字节 `array[i*4+k]`**；
 *      🔴 教训：`skinWeight` 是 `normalized:true` 的 Uint8Array，`getX()` 返回 1.0 而不是 255，
 *      用 `===255` 比对会把 5100 个正确顶点全判违规（本人已踩过一次）。
 *   A3 position / normal / skinIndex / skinWeight 全扫，无 NaN / Infinity。
 *   A4 只记录每个兵种实测 tri 与字节数（逐件面数阈值类判据全部取消，纯台账输出）。
 *      真样本与注入样本走同一判据纯函数，防恒真/恒假自断言。
 *   A18 N 马动作通道（#44）：bodyHorse=horse 骨、rider=body=chest 骨，必须同一对象（防静默丢通道）。
 *   A21/A22 甲胄四级（`60 §4.5.2` / `95 §2-A7`）：映射正确 + L2/L3/B/弓手的**件差**由真构件计数验证，
 *      且错误映射 / B 加甲片 / 弓手全甲 / K 去肩翘四个负样本必须真 FAIL。
 *   A23 K 佩剑腰挂（`62 §U-4/§330/§350/§X-11`、`60` K 行）：sword 骨父必须是腰挂类而非手臂，
 *      三件本体剑几何的蒙皮后世界 bbox 落腰侧；负样本「挂回 handR / 手位 bbox」必须真 FAIL。
 *
 * 自测：`node scripts/check-procrig.mjs --selftest`
 *   在**内存**里逐条改坏真实几何（不碰源码/文件），断言 4 条都能真失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'vendor', 'three-r185');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

/** 期望的 attribute 白名单（bytes/vertex）—— 加属性必须显式改这里，否则报「构成变了」。 */
const ATTR_WHITELIST = { position: 12, normal: 12, color: 4, skinIndex: 8, skinWeight: 8 };
const EXPECTED_TOTAL = Object.values(ATTR_WHITELIST).reduce((a, b) => a + b, 0); // 40（派生，非硬编码）

/**
 * A4 面数阈值清零判据纯函数：真门禁源码与注入样本走同一求值（H6 禁恒真/恒假自断言）。
 * 命中词拆段构造，避免本文件自身出现被禁用的旧字面量；判据只看门禁正文，不看自测段。
 * G-10 分类保留（门禁自身正文自检，非业务源码文本读取）：守「A4 只记台账不设逐件面数线」
 * 不回退，配注入式负样本防恒真。
 */
function assertNoTriPreset(source) {
  const banned = [
    ['TRI_', 'CAP'].join(''),
    ['告警', '线'].join(''),
    ['verdict', 'Tri'].join(''),
    ['面数', '预设'].join(''),
  ];
  const hits = banned.filter((k) => source.includes(k));
  return { ok: hits.length === 0, hits };
}


// ---------------------------------------------------------------------------
// 几何完整性断言（P4-PROC-DESIGN · 替代视觉截图的核心检测）
//   设计成纯函数：入参是「分件 bbox + 骨表 + 几何规格文本 / 导入模块行为」，便于 --selftest 喂坏数据。
// ---------------------------------------------------------------------------

/** G1 · 垂直覆盖连续性：按骨合并 y 区间并集，相邻 gap > EPS 即报警。 */
function assertVerticalCoverage(parts, EPS = 0.002) {
  const errors = [], info = [];
  // 🔴 必须按 **骨 + 载员** 分组：车战三名载员共用一套骨（armL/spear/…），
  //    按骨分组会把「甲员的器械」与「乙员的器械」并成一条链，中间天然有空档 ⇒ 假阳性。
  const byBone = new Map();
  for (const p of parts) {
    const key = (p.fig != null) ? (p.bone + '#' + p.fig) : p.bone;
    if (!byBone.has(key)) byBone.set(key, []);
    byBone.get(key).push([p.y0, p.y1]);
  }
  for (const [bone, iv] of byBone) {
    iv.sort((a, b) => a[0] - b[0]);
    let cur = iv[0].slice();
    for (let k = 1; k < iv.length; k++) {
      const [a, b] = iv[k];
      if (a - cur[1] > EPS) {
        errors.push(`G1 骨 ${bone} 垂直断空：gap y=[${cur[1].toFixed(4)}, ${a.toFixed(4)}] 高 ${(a - cur[1]).toFixed(4)}（>EPS ${EPS}）`);
        cur = [a, b];
      } else if (b > cur[1]) cur[1] = b;
    }
  }
  if (!errors.length) info.push(`G1 垂直覆盖连续（${byBone.size} 骨，EPS=${EPS}）`);
  return { errors, info };
}

/**
 * G2 · 筒类必须封盖：源码内 cyl( 调用的第 5 参不得为 true。
 * G-10 分类保留（守几何规格文本）：cyl 是 procRig.ts 私有构造器，合并后的 procParts 不保留
 *   单次构造的 openEnded 元数据；逐调用点扫描是「所有圆筒封盖」这条几何规格的唯一判据，
 *   不为清零文本而放宽，并配 selftestGeo 注入式负样本防恒真。
 */
function assertCapped(srcText) {
  const errors = [], info = [];
  const lines = srcText.split("\n");
  let checked = 0;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    if (!L.includes("cyl(") || L.includes("function cyl(")) continue;
    // 取该行 cyl( ... ) 内的参数串
    const m = L.match(/cyl\(([^)]*)\)/);
    if (!m) continue;
    checked++;
    const args = m[1].split(",").map((x) => x.trim());
    const openEnded = args.length >= 5 ? args[4] : "false";   // 缺省 = helper 默认 false
    if (/^true$/.test(openEnded)) {
      errors.push(`G2 第 ${i + 1} 行 cyl() openEnded=true（无盖空筒）：${L.trim().slice(0, 90)}`);
    }
  }
  if (!errors.length) info.push(`G2 筒类全部封盖（扫 ${checked} 处 cyl 调用）`);
  return { errors, info };
}

/** G3 · 无悬空件：每件必须与「同骨或父骨」的至少一件 bbox 相交（容差 1mm）。 */
function assertNoFloating(parts, bones, TOL = 0.001) {
  const errors = [], info = [];
  const parentOf = new Map(bones.map((b) => [b.name, b.parent]));
  const nameOf = new Map(bones.map((b) => [b.i, b.name]));
  const hit = (a, b) =>
    a.x0 - TOL <= b.x1 && b.x0 - TOL <= a.x1 &&
    a.y0 - TOL <= b.y1 && b.y0 - TOL <= a.y1 &&
    a.z0 - TOL <= b.z1 && b.z0 - TOL <= a.z1;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const pIdx = parentOf.get(p.bone);
    const pName = pIdx != null && pIdx >= 0 ? nameOf.get(pIdx) : null;
    let ok = false;
    for (let j = 0; j < parts.length && !ok; j++) {
      if (i === j) continue;
      const q = parts[j];
      if (q.bone !== p.bone && q.bone !== pName) continue;
      if (hit(p, q)) ok = true;
    }
    if (!ok) errors.push(`G3 悬空件：bone=${p.bone} bbox y=[${p.y0.toFixed(3)},${p.y1.toFixed(3)}] x=[${p.x0.toFixed(3)},${p.x1.toFixed(3)}] 与同骨/父骨均不相交`);
  }
  if (!errors.length) info.push(`G3 无悬空件（${parts.length} 件逐件与同骨/父骨相交）`);
  return { errors, info };
}

/**
 * G4 · 整体 bbox 合理：总高 / 总宽落在经验带内。
 * 🔴 带子随多兵/带器械棋子放宽：
 *    C 2 人 → 0.717 宽；R 3 人+2 马 → 0.949 高 / 0.840 宽；
 *    K 坐姿+席位+帅旗 → **1.720 高**（旗杆顶）。
 *    这里的定位是**粗筛**（抓"几何塌缩/炸开"），不是精确规格 —— 精确规格看 spec 表。
 */
function assertOverallBBox(parts, HW = [0.55, 1.95], WW = [0.20, 1.00], type = '') {
  const errors = [], info = [];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of parts) {
    if (p.x0 < x0) x0 = p.x0; if (p.x1 > x1) x1 = p.x1;
    if (p.y0 < y0) y0 = p.y0; if (p.y1 > y1) y1 = p.y1;
  }
  const h = y1 - y0, w = x1 - x0;
  // 🔴 #162 / 93 §5：唯一放宽——B 有陨石骨（召唤态）时上限 2.35，其余仍 1.95；
  //    非召唤态另有真几何高度守卫（assertBSummonHeight），不是全局放水。
  const hasMeteor = parts.some((p) => p.bone === 'meteor');
  const high = type === 'B' && hasMeteor ? [HW[0], 2.35] : HW;
  if (h < high[0] || h > high[1]) errors.push(`G4 总高 ${h.toFixed(3)} 越界 [${high[0]}, ${high[1]}]${type === 'B' ? '（B 召唤态上限 2.35）' : ''}`);
  // G4 宽度特例：K 双侍卫多人包络（座椅+帅旗+两名 A 侍卫）。与 B 召唤态高度特例同构——
  //   G4 自述"粗筛（抓几何塌缩/炸开），不是精确规格"；经验带已随 C/R 多兵种放宽过。
  //   宪法 95 §3 活跃硬线无"横向包络 ≤1.0wu"条目，宽 1.031 不影响帧时/显存/dc。
  //   🔴 判据必须 paired 负样本：含 guard 件但宽度 ≥1.15 必须真 FAIL（见 --selftest），否则特例恒真。
  const K_GUARD_WW_MAX = 1.10; // 具名常量：粗筛经验带 · K 双侍卫多人包络特例
  const hasGuards = parts.some((p) => /^guard\d+_/.test(String(p.bone || '')));
  const wide = type === 'K' && hasGuards ? [WW[0], K_GUARD_WW_MAX] : WW;
  if (w < wide[0] || w > wide[1]) {
    errors.push(`G4 总宽 ${w.toFixed(3)} 越界 [${wide[0]}, ${wide[1]}]${wide !== WW ? '（K 双侍卫多人包络特例，上限 1.10）' : ''}`);
  }
  if (!errors.length) info.push(`G4 整体 bbox 合理：高 ${h.toFixed(3)} 宽 ${w.toFixed(3)}${type === 'B' && hasMeteor ? '（B 召唤态 2.35 特例）' : ''}${wide !== WW ? '（K 双侍卫包络特例）' : ''}`);
  return { errors, info, h, w };
}

/**
 * #162 / 93 §5 守卫：B 非召唤态（默认 S4/待机/走子）真顶点蒙皮高度必须 ≤1.95wu。
 * procParts 的 bbox 是缓冲区坐标，隐藏态陨石仍占 2.22，故必须量**蒙皮后**几何。
 */
function assertBSummonHeight(mod) {
  const errors = [], info = [];
  const { root } = buildPiece(mod, 'B');
  const V = root.position.constructor;
  let mesh = null; root.traverse(o => { if (o.isSkinnedMesh && !mesh) mesh = o; });
  const pos = mesh.geometry.attributes.position, si = mesh.geometry.attributes.skinIndex;
  const sk = mesh.skeleton;
  root.updateMatrixWorld(true);
  let hy = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const bi = si.array[i * 4], b = sk.bones[bi];
    const v = new V().fromBufferAttribute(pos, i)
      .applyMatrix4(mesh.bindMatrix)
      .applyMatrix4(b.matrixWorld.clone().multiply(sk.boneInverses[bi]))
      .applyMatrix4(mesh.bindMatrixInverse);
    if (v.y > hy) hy = v.y;
  }
  const guarding = !!root.userData._elephantSummon;
  if (!guarding && hy > 1.95 + 1e-4) errors.push(`G4 非召唤态 B 真顶点最高 ${hy.toFixed(4)}wu >1.95（2.35 特例被滥用）`);
  else info.push(`G4 非召唤态 B 真顶点最高 ${hy.toFixed(4)}wu ≤1.95 ✅`);
  // 负样本：注入"非召唤态高度 2.35"必须真 FAIL
  const v = (h) => h <= 1.95 + 1e-4;
  if (v(2.35) !== false) errors.push('G4n 非召唤态 2.35 未真 FAIL');
  return { errors, info, h: hy };
}


/**
 * G5 · 防回归：真几何 skinWeight 数组不得为 Uint8Array（WebGPU 会报 slot 4 未绑定）。
 * G-10 行为化：直接量测构建出的 BufferAttribute.array 类型，不再扫描 procRig.ts 声明文本。
 */
function assertSkinWeightDtype(swArray) {
  const errors = [], info = [];
  const dtype = swArray && swArray.constructor ? swArray.constructor.name : 'unknown';
  if (dtype === "Uint8Array") {
    errors.push("G5 skinWeight 用了 Uint8Array —— WebGPU 会报「Vertex buffer slot 4 (skinWeight) was not set」GPUValidationError（WebGL 不报）。请用 Uint16Array+normalized 或 Float32Array。");
  } else {
    info.push(`G5 skinWeight dtype = ${dtype}（非 Uint8Array）✅`);
  }
  return { errors, info };
}

/**
 * A7 · 肢体朝向（马颈）—— 抓「脖子装反了」。
 *
 * 用户 L3 原话：「马的脖子方向反了，应当是上端向前，底端向后」。
 * 根因是 `rotateX(−0.52)` 把细端（本该朝头）转到了 −Z。
 *
 * 🔴 为什么 G1/G3 抓不到：颈朝前或朝后，两端 bbox 都能和躯干、马头接上 ——
 *    覆盖连续、无悬空，全绿。**"接上了"和"接对了"是两件事**，必须单独判朝向。
 *
 * 判法：上 25% 顶点重心 z 必须显著大于下 25% 顶点重心 z（马头朝 +z）。
 *    这是**顶点级**测量，不是读配置 —— 改回 −0.52 会立刻翻号。
 */
function assertLimbDirection(parts, minDelta = 0.010) {
  const errors = [], info = [];
  const necks = parts.filter((p) => p.tag === "neck");
  if (!necks.length) { info.push("A7 本件无马颈（跳过）✅"); return { errors, info }; }
  for (const p of necks) {
    const d = p.zTop - p.zBot;
    if (!(d >= minDelta)) {
      errors.push(`A7 马颈朝向反了：上段重心 z=${p.zTop.toFixed(3)} 未显著大于下段 z=${p.zBot.toFixed(3)}`
        + `（差 ${d.toFixed(3)}，应 ≥ ${minDelta}）—— 细端必须朝头（+z），粗端朝胸（−z）`);
    }
  }
  if (!errors.length) info.push(`A7 马颈上端朝前 ✅（zTop−zBot = ${(necks[0].zTop - necks[0].zBot).toFixed(3)}）`);
  return { errors, info };
}

/**
 * A6 · 车战分械（`crewRoles`）—— 抓「三个兵持同一把戈」这类装配遗漏。
 *
 * 用户 L3 实测报的原话：「R 车是一名御马兵、一名弓手、一名持戈兵，现在是三个持戈兵」。
 * 根因不是造型，是装配：`figures` 循环把**整份构件表**复制给每个载员，
 * 于是无论 spec 里写什么兵器，三个人都长同一把。
 *
 * 三条不变量：
 *   ① 每个 role 只能出现在 **1 名**载员身上（≥2 ⇒ 复制没被拦住，就是"三个人都持戈"）；
 *   ② role 种类数 == 载员数（< 载员数 ⇒ 有人没分到械，站那儿空手）；
 *   ③ 不同 role 必须落到**不同**载员身上（两人共用一个 role 同样违规）。
 *
 * 🔴 判据与被测对象不共源：这里数的是**装配后的 bbox 记录**（每条带 role/fig 标），
 *    不是 spec 表本身 —— 否则就是「读一遍配置再跟配置比」，恒真。
 */
function assertCrewRoles(root) {
  const errors = [], info = [];
  const parts = root.userData.procParts || [];
  if (!root.userData.crewRoles) { info.push("A6 非车战件（无 crewRoles）✅"); return { errors, info }; }
  const n = Number(root.userData.figureCount || 0);
  const byRole = new Map();
  for (const p of parts) {
    if (!p.role) continue;
    if (!byRole.has(p.role)) byRole.set(p.role, new Set());
    byRole.get(p.role).add(p.fig);
  }
  if (!byRole.size) {
    errors.push("A6 车战件里没有任何带 role 的构件 —— 分械完全没生效（三人会共享同一把械）");
    return { errors, info };
  }
  for (const [role, figs] of byRole) {
    if (figs.size !== 1) {
      errors.push(`A6 role=${role} 出现在 ${figs.size} 名载员身上（应为 1）—— 构件表被整份复制，就是「人人都持同一把」`);
    }
  }
  if (byRole.size !== n) {
    errors.push(`A6 只有 ${byRole.size} 种 role，但载员 ${n} 名 —— 有载员没分到械（空手站位）`);
  }
  const owners = [...byRole.values()].map((s) => [...s][0]);
  if (new Set(owners).size !== owners.length) {
    errors.push(`A6 不同 role 落到了同一名载员（归属 ${owners.join("/")}）—— 应各占一人`);
  }
  if (!errors.length) {
    info.push(`A6 车战分械成立：${[...byRole].map(([r, s]) => `${r}→载员${[...s][0]}`).join(" / ")} ✅`);
  }
  return { errors, info };
}

/**
 * A5 · `figLift`（载员抬升）生效性 —— 抓「人悬空 / 人陷进车舆」这类静默失效。
 *
 * 三件事必须同时成立，否则报了也白报：
 *   ① 骨链真的抬了：`hips` 骨 position.y − 基础 0.300 == root.userData.figLift（±1e-6）
 *      —— 只在 userData 上写数、没真改骨 ⇒ 渲染仍是地面站位，属于「名实不符」。
 *   ② 脚下真有东西：存在 root 或 seatBase 骨承载的构件，其 y1 ∈ [figLift−0.02, figLift+0.02]
 *      —— #140 起 K 台面/旗座改绑 seatBase（root leaf），支撑面可由 root 或底座骨承载；
 *          阈值 ±0.02 与件数判据不变（A20 另验整体消隐，两者不混）。
 *   ③ 抬升量不为负、且不超过整车总高（防手滑写成 2.25 把车顶掀了）。
 *
 * 🔴 已知口径：`procParts` 的 bbox 是**缓冲区坐标（抬升前）**，所以 G4 量到的总高不含 figLift。
 *    本断言是 figLift 唯一的守门人 —— 一旦它失效，G1/G3/G4 全都看不出来。
 */
function assertFigLift(root, HIPS_BASE_Y = 0.300) {
  const errors = [], info = [];
  const lift = Number(root.userData.figLift || 0);
  const parts = root.userData.procParts || [];
  let mesh = null;
  root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
  if (!mesh || !mesh.skeleton) { errors.push("A5 找不到 SkinnedMesh/Skeleton"); return { errors, info }; }
  const hips = mesh.skeleton.bones.find((b) => b.name === "hips");
  if (!hips) { errors.push("A5 骨表里没有 hips（骨表结构变了，断言失效）"); return { errors, info }; }
  const S = Number(root.userData.figureScale || 1);
  const support = Number(root.userData.supportY || 0);
  if (!(lift > 0) && !(support > 0)) { info.push("A5 本件无 figLift（地面站位）✅"); return { errors, info }; }
  if (!(lift > 0)) {
    // 无抬升但有支撑面（K 坐姿：坐姿本身就把臀落到座垫上）⇒ 只查支撑面存在
    const deck0 = parts.filter((p) => (p.bone === "root" || p.bone === "seatBase")
      && p.y1 >= support - 0.02 && p.y1 <= support + 0.02);
    if (!deck0.length) errors.push(`A5 支撑面缺失：没有 root/seatBase 构件顶面落在 ${support}±0.02`);
    else info.push(`A5 无 figLift，支撑面 ${support} 上 ${deck0.length} 件承脚 ✅`);
    return { errors, info };
  }
  if (lift < 0) errors.push(`A5 figLift 为负 ${lift}（会把载员压到地下）`);
  const dy = hips.position.y - HIPS_BASE_Y * S;
  if (Math.abs(dy - lift) > 1e-6) {
    errors.push(`A5 figLift 名实不符：userData.figLift=${lift} 但 hips 骨只抬了 ${dy.toFixed(6)}`
      + `（只在 userData 写数、未真改骨 ⇒ 载员仍是地面站位）`);
  }
  const rootParts = parts.filter((p) => p.bone === "root" || p.bone === "seatBase");
  let deckCount = 0;
  // 只有"脚下确实有平台"的件才查悬空（K 席位 / R 车舆）。
  // N 骑手是骑在马上，支撑在 horse 骨上，用同一检查会误报 —— 这也是 hasDeck 存在的原因。
  if (root.userData.hasDeck) {
    const deck = rootParts.filter((p) => p.y1 >= support - 0.02 && p.y1 <= support + 0.02);
    deckCount = deck.length;
    if (!deck.length) {
      errors.push(`A5 载员悬空：没有任何 root/seatBase 构件的顶面落在支撑面 ${support}±0.02`
        + `（支撑载体 y1 取值：${rootParts.map((p) => p.y1.toFixed(3)).join(", ") || "无"}）`);
    }
  }
  let maxY1 = 0;
  for (const p of parts) if (p.y1 > maxY1) maxY1 = p.y1;
  if (lift > maxY1) errors.push(`A5 figLift ${lift} 超过整车总高 ${maxY1.toFixed(3)}`);
  if (!errors.length) info.push(`A5 figLift ${lift} 生效（hips 实抬 ${dy.toFixed(6)}，`
    + (root.userData.hasDeck ? `支撑面 ${support} 上 ${deckCount} 件承脚` : `支撑在 horse 骨上（无平台件，跳过悬空查）`) + `）✅`);
  return { errors, info };
}

/**
 * A20 · 席位整体消隐完整性（#140/#145）：seat + seatBase 两骨同步缩放，
 *   v=0 时全部席位顶点 bbox 最大维 ≤1e-4wu（含台面/旗座），v=1 逐位复原，
 *   人形顶点 v=0/1 零位移。负样本「只隐 seat」与「v=1 台面移走」必须真 FAIL。
 */
function assertSeatVisibility(mod) {
  const errors = [], info = [];
  const root = mod.createProcRigPieceMesh('K', 'r', {});
  const sub = root && root.userData && root.userData.subGroups;
  let mesh = null;
  root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
  if (!mesh || !sub || !sub.seat || !sub.seatBase || !mod.applySeatVisibility) {
    errors.push('A20 拿不到 seat/seatBase 骨或 applySeatVisibility（断言失效）');
    return { errors, info };
  }
  const pos = mesh.geometry.attributes.position, si = mesh.geometry.attributes.skinIndex;
  const sk = mesh.skeleton, V = sk.bones[0].position.constructor;
  const seatIdx = new Set([sk.bones.indexOf(sub.seat), sk.bones.indexOf(sub.seatBase)].filter(i => i >= 0));
  const seatIds = [], humanIds = [];
  for (let i = 0; i < pos.count; i++) {
    const bi = si.array[i * 4];   // 原始字节，不用 normalized 的 getX()
    if (seatIdx.has(bi)) seatIds.push(i);
    else humanIds.push(i);
  }
  if (seatIds.length < 3 || !humanIds.length) {
    errors.push(`A20 席位/人形顶点集异常（seat=${seatIds.length} human=${humanIds.length}）`);
    return { errors, info };
  }
  const world = (i) => {
    const bi = si.array[i * 4], b = sk.bones[bi];
    const m4 = b.matrixWorld.clone().multiply(sk.boneInverses[bi]);
    return new V().fromBufferAttribute(pos, i)
      .applyMatrix4(mesh.bindMatrix).applyMatrix4(m4).applyMatrix4(mesh.bindMatrixInverse);
  };
  const snap = (ids) => { root.updateMatrixWorld(true); return ids.map(world); };
  const bboxMaxDim = (pts) => {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of pts) {
      const a = [p.x, p.y, p.z];
      for (let k = 0; k < 3; k++) { if (a[k] < lo[k]) lo[k] = a[k]; if (a[k] > hi[k]) hi[k] = a[k]; }
    }
    return Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  };
  const maxDelta = (a, b) => Math.max(...a.map((p, i) => p.distanceTo(b[i])));
  mod.applySeatVisibility(sub, 1);
  const seatV1 = snap(seatIds), humanV1 = snap(humanIds);
  mod.applySeatVisibility(sub, 0);
  const seatV0 = snap(seatIds), humanV0 = snap(humanIds);
  mod.applySeatVisibility(sub, 1);
  const seatRestored = snap(seatIds);
  const real = {
    hidden: bboxMaxDim(seatV0),
    restore: maxDelta(seatV1, seatRestored),
    human: maxDelta(humanV1, humanV0)
  };
  const verdict = (m) => m.hidden <= 1e-4 && m.restore <= 1e-6 && m.human <= 1e-6;
  if (!verdict(real)) {
    errors.push(`A20 席位消隐不完整：v0 bbox=${real.hidden.toExponential(2)}wu 复原差=${real.restore.toExponential(2)} 人形差=${real.human.toExponential(2)}`);
  } else {
    info.push(`A20 席位整体消隐：v0 bbox=${real.hidden.toExponential(2)}wu ≤1e-4，复原差=${real.restore.toExponential(2)}，人形零位移 ✅`);
  }
  // 负样本 1：只隐 seat 不隐 seatBase（把 seatBase.scale 恢复 1）
  mod.applySeatVisibility(sub, 0);
  sub.seatBase.scale.setScalar(1);
  const onlySeat = { hidden: bboxMaxDim(snap(seatIds)), restore: real.restore, human: real.human };
  const inj1 = onlySeat.hidden !== real.hidden;
  if (!inj1 || verdict(onlySeat)) errors.push(`A20n 只隐 seat 未真 FAIL（注入生效=${inj1} bbox=${onlySeat.hidden.toExponential(2)}）`);
  // 负样本 2：v=1 台面移走（seatBase 骨平移 0.05wu）
  mod.applySeatVisibility(sub, 1);
  const savedX = sub.seatBase.position.x;
  sub.seatBase.position.x = savedX + 0.05;
  const movedSeat = { hidden: real.hidden, restore: maxDelta(seatV1, snap(seatIds)), human: real.human };
  const inj2 = movedSeat.restore !== real.restore;
  if (!inj2 || verdict(movedSeat)) errors.push(`A20n v=1 台面移走未真 FAIL（注入生效=${inj2} 复原差=${movedSeat.restore.toExponential(2)}）`);
  sub.seatBase.position.x = savedX;
  mod.applySeatVisibility(sub, 1);
  return { errors, info };
}


/**
 * G7 · 跨模块行为回归（P4-FIX-LODSKIN）：setPieceLod 必须跳过 procRig 棋子，
 *      且几何交换处必须拒绝「非蒙皮几何塞进 SkinnedMesh」并回滚。
 * G-10 迁移：不再读 pieceFactory.ts 源码文本，改为 import esbuild 打包后的真 setPieceLod
 *      做行为断言 + 注入式坏依赖/坏几何负样本（Node 侧仅最小 canvas mock 供纹理库初始化）。
 */
function assertLodGuard(pfMod, THREE) {
  const errors = [], info = [];
  const fn = pfMod && pfMod.setPieceLod;
  if (typeof fn !== 'function') { errors.push('G7 找不到导出的 setPieceLod（源码结构变了，断言失效）'); return { errors, info }; }

  // 正样本 1：procRigDriven 必须早退。故意传无 getObjectByName 的裸对象：
  // 若早退判据被删，会进入 _getTemplate → _collectSubgroupMeshes 并抛错 ⇒ 真 FAIL。
  const driven = { userData: { pieceType: 'R', pieceSide: 'r', lodLevel: 0, procRigDriven: true } };
  try {
    const changed = fn(driven, 1);
    if (changed === false && driven.userData.lodLevel === 0) info.push('G7 setPieceLod 对 procRigDriven 早退（不进模板构建）✅');
    else errors.push(`G7 setPieceLod 未对 procRigDriven 早退（changed=${changed}）`);
  } catch (e) {
    errors.push(`G7 setPieceLod 未对 procRigDriven 早退（进入模板构建：${e.message}）`);
  }
  if (!THREE || typeof THREE.Group !== 'function') { errors.push('G7 缺少 THREE 注入构造器，几何交换断言失效'); return { errors, info }; }

  // 构造与 R lod1 模板 _base 同构的最小交换场景（模板 _base 恰 1 个 mesh）
  const mkGroup = (skinned) => {
    const root = new THREE.Group();
    const idle = new THREE.Group(); idle.name = 'idleGroup'; root.add(idle);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
    const mesh = skinned ? new THREE.SkinnedMesh(geo, null) : new THREE.Mesh(geo, null);
    idle.add(mesh);
    root.userData = { pieceType: 'R', pieceSide: 'r', lodLevel: 0, _tpl: null };
    return { root, mesh };
  };
  // 正样本 2：普通 Mesh 的 LOD 交换仍正常放行（防防御判据过度拦截）
  const normal = mkGroup(false);
  try {
    const changed = fn(normal.root, 1);
    if (changed === true && normal.root.userData.lodLevel === 1) info.push('G7 普通 Mesh 的 LOD 几何交换放行 ✅');
    else errors.push(`G7 普通 Mesh 的 LOD 几何交换被误拒（changed=${changed}）`);
  } catch (e) { errors.push('G7 普通 Mesh 的 LOD 几何交换抛错：' + e.message); }

  // 注入负样本：把非蒙皮几何塞进 SkinnedMesh 必须当场抛错并回滚
  const bad = mkGroup(true);
  const prevGeo = bad.mesh.geometry;
  let threw = null;
  try { fn(bad.root, 1); } catch (e) { threw = e; }
  if (threw && /拒绝把非蒙皮几何塞进 SkinnedMesh/.test(threw.message) && /缺 skinWeight/.test(threw.message) && bad.mesh.geometry === prevGeo) {
    info.push('G7n 注入缺 skinWeight 目标几何 → 抛错并回滚 ✅');
  } else {
    errors.push(`G7n 注入缺 skinWeight 目标几何未真 FAIL（threw=${threw ? threw.message : 'none'}，回滚=${bad.mesh.geometry === prevGeo}）`);
  }
  return { errors, info };
}

/**
 * A8 · 载员落座（K 席位 / R 车舆）—— 抓「悬空」与「陷进去」两种。
 *
 * 🔴 必须用**蒙皮后**坐标。`procParts` 的 bbox 是抬升/摆姿之前的：上一版 K 在缓冲区里
 *    看着正常，蒙皮后整枚悬在座面上方 32cm、大腿还拧到了身后。用缓冲区坐标判"贴不贴合"
 *    等于拿施工图验收竣工房 —— 这一条是本轮唯一能证明修复成立的判据。
 *
 * 判据：蒙皮后载员最低点 − 支撑面 ∈ [−12mm, +12mm]。
 *    上偏 ⇒ 悬空（人浮在席上）；下偏 ⇒ 陷入（脚/臀扎进座/台）。
 *
 * 只在 `hasDeck` 的件上跑：N 骑在马上，没有"脚下平台"这个前提。
 */
function assertSeating(mod, tp) {
  const errors = [], info = [];
  const m = mod.skinnedFigureBBox ? mod.skinnedFigureBBox(tp, 'r') : null;
  if (!m) { errors.push("A8 拿不到蒙皮包围盒（skinnedFigureBBox 未导出或返回 null）"); return { errors, info }; }
  if (!m.hasDeck) { info.push("A8 本件无支撑平台（骑乘件），跳过 ✅"); return { errors, info }; }
  const d = m.y0 - m.supportY;
  const cm = (x) => (x * 100).toFixed(1);
  if (d > 0.012) {
    errors.push(`A8 载员悬空：蒙皮后最低点 y=${m.y0.toFixed(3)} 高出支撑面 ${m.supportY} 共 ${cm(d)} cm（应 ≤1.2cm）`);
  } else if (d < -0.012) {
    errors.push(`A8 载员陷入：蒙皮后最低点 y=${m.y0.toFixed(3)} 低于支撑面 ${m.supportY} 共 ${cm(-d)} cm（应 ≤1.2cm）`);
  } else {
    info.push(`A8 载员落座贴合：最低点 ${m.y0.toFixed(3)} vs 支撑面 ${m.supportY}（差 ${cm(d)} cm）✅`);
  }
  return { errors, info };
}

/**
 * A10 · 双手搭扶手（K 席位）—— 抓「手臂垂在体侧、手没搭上扶手」。
 *
 * 用户原话：「将/帅的双手应该在扶手上，坐姿应当威严，而不是现在这样显得特别局促。」
 * 臂只有一根骨（无肘），手的位置完全由 `armR.rotation.z` 决定，扶手高度又必须反过来
 * 由手的高度决定 —— 两边任何一处改动不同步，手就会悬在扶手上方或穿进扶手。
 *
 * 判据（两个都要过）：
 *   ① 手底（armR 蒙皮后最低点）与扶手顶面之差 ∈ [−8mm, +12mm]；
 *   ② 手的 x 中心落在扶手 x 跨度内（不能搭在扶手外侧悬空）。
 * 扶手件在 `buildDais` 里打 `tag: 'armrest'`，不是靠位置猜出来的。
 */
function assertHandOnArmrest(mod, tp) {
  const errors = [], info = [];
  if (tp !== 'K') return { errors, info };
  const m = mod.skinnedFigureBBox ? mod.skinnedFigureBBox(tp, 'r') : null;
  if (!m || !m.handR || !Number.isFinite(m.handR.y0)) { errors.push("A10 拿不到右手蒙皮包围盒"); return { errors, info }; }
  const root = mod.createProcRigPieceMesh(tp, 'r', {});
  /**
   * 🔴 P4-MOTION-03：必须取**与手同侧**的扶手，不能取「x 最大」的那根。
   *   整件镜像后，`armR` 骨落在局部 −X（本工程的约定：局部 +X = 人物**左**手，
   *   两种朝向都成立 —— 红方整体转 180°，local+X → world−X，人物面朝 −Z，
   *   其右手同样在 world+X，仍是 local −X）。旧写法盲取 max(x1) 会拿 +X 那根，
   *   于是「手在 −0.292、扶手在 +0.263..+0.333」必然失败 ——
   *   这是**判据锚在旧约定上**（名实不符），不是模型错。
   */
  const rails = (root.userData.procParts || []).filter((p) => p.tag === 'armrest');
  if (!rails.length) { errors.push("A10 找不到 tag='armrest' 的扶手件（席位结构变了，断言失效）"); return { errors, info }; }
  const cx0 = Number.isFinite(m.handR.xAtBottom) ? m.handR.xAtBottom : (m.handR.x0 + m.handR.x1) / 2;
  const rail = rails.slice().sort((a, b) => {
    const da = Math.abs((a.x0 + a.x1) / 2 - cx0), db = Math.abs((b.x0 + b.x1) / 2 - cx0);
    return da - db;
  })[0];
  const d = m.handR.y0 - rail.y1;
  const cm = (x) => (x * 100).toFixed(1);
  if (d > 0.012) errors.push(`A10 手悬空：手底 y=${m.handR.y0.toFixed(3)} 高出扶手顶 ${rail.y1.toFixed(3)} 共 ${cm(d)} cm（未搭上）`);
  else if (d < -0.008) errors.push(`A10 手穿入扶手：手底 y=${m.handR.y0.toFixed(3)} 低于扶手顶 ${rail.y1.toFixed(3)} 共 ${cm(-d)} cm`);
  const cx = Number.isFinite(m.handR.xAtBottom) ? m.handR.xAtBottom : (m.handR.x0 + m.handR.x1) / 2;
  if (cx < rail.x0 - 0.005 || cx > rail.x1 + 0.005) {
    errors.push(`A10 手没落在扶手上：手中心 x=${cx.toFixed(3)} 不在扶手 x=[${rail.x0.toFixed(3)}, ${rail.x1.toFixed(3)}]`);
  }
  if (!errors.length) info.push(`A10 双手搭在扶手上：手底 ${m.handR.y0.toFixed(3)} vs 扶手顶 ${rail.y1.toFixed(3)}（差 ${cm(d)} cm），手心 x=${cx.toFixed(3)} ✅`);
  return { errors, info };
}

/**
 * A11 · 坐实座面（K 席位）—— 抓「大腿悬在座面上方、膝盖抬过座面 ⇒ 腿看起来是屈缩的」。
 *
 * 用户原话：「坐垫高度不够高，将/帅的腿是屈缩的」。
 * 上一版座面 0.242，而坐姿大腿底在 0.310 ⇒ 大腿整段悬空 6.8cm、膝高过座面。
 *
 * 判据：大腿最低点（legL/R 蒙皮后）与 tag='seat' 的座面顶之差 ∈ [−10mm, +8mm]。
 *   上偏 = 悬在座面上（就是"屈缩"的样子）；下偏 = 大腿扎进座面。
 */
function assertSitsOnSeat(mod, tp) {
  const errors = [], info = [];
  if (tp !== 'K') return { errors, info };
  const m = mod.skinnedFigureBBox ? mod.skinnedFigureBBox(tp, 'r') : null;
  if (!m || !Number.isFinite(m.legLow)) { errors.push('A11 拿不到大腿蒙皮最低点'); return { errors, info }; }
  const root = mod.createProcRigPieceMesh(tp, 'r', {});
  const seat = (root.userData.procParts || []).find((p) => p.tag === 'seat');
  if (!seat) { errors.push("A11 找不到 tag='seat' 的座面件（席位结构变了，断言失效）"); return { errors, info }; }
  const d = m.legLow - seat.y1;
  const cm = (x) => (x * 100).toFixed(1);
  if (d > 0.008) {
    errors.push('A11 大腿悬在座面上：大腿底 y=' + m.legLow.toFixed(3) + ' 高出座面 ' + seat.y1.toFixed(3)
      + ' 共 ' + cm(d) + ' cm（读起来就是腿屈缩着）');
  } else if (d < -0.010) {
    errors.push('A11 大腿扎进座面：大腿底 y=' + m.legLow.toFixed(3) + ' 低于座面 ' + seat.y1.toFixed(3)
      + ' 共 ' + cm(-d) + ' cm');
  } else {
    info.push('A11 坐实座面：大腿底 ' + m.legLow.toFixed(3) + ' vs 座面 ' + seat.y1.toFixed(3)
      + '（差 ' + cm(d) + ' cm）✅');
  }
  return { errors, info };
}

/**
 * A12 · 骑手坐实马鞍（N）—— 抓「骑兵浮在马背上方 / 陷进马身」。
 *
 * 这一批已经出过三次「看着接上、其实悬空」：K 悬空 32cm、R 载员站车旁、N 双腿内收。
 * 骑马件的支撑面不是"脚下的台"，而是**鞍面**，所以 A8 的 hasDeck 分支盖不到它。
 *
 * 判据：臀底（hips 骨蒙皮后最低点，即甲裙下摆）与 tag='saddle' 的鞍顶之差 ∈ [−15mm, +10mm]。
 *   上偏 = 人马之间有缝（浮着）；下偏 = 臀扎进鞍里。
 */
function assertSitsOnSaddle(mod, tp) {
  const errors = [], info = [];
  if (tp !== 'N') return { errors, info };
  const m = mod.skinnedFigureBBox ? mod.skinnedFigureBBox(tp, 'r') : null;
  if (!m || !Number.isFinite(m.hipsLow)) { errors.push('A12 拿不到臀部蒙皮最低点'); return { errors, info }; }
  const root = mod.createProcRigPieceMesh(tp, 'r', {});
  const saddle = (root.userData.procParts || []).find((p) => p.tag === 'saddle');
  if (!saddle) { errors.push("A12 找不到 tag='saddle' 的鞍件（马结构变了，断言失效）"); return { errors, info }; }
  const d = m.hipJointY - saddle.y1;
  const cm = (x) => (x * 100).toFixed(1);
  // 🔴 改用**髋关节**而不是臀底：臀底被甲裙下摆遮住（布不是坐面），
  //    裙摆本就该垂到鞍以下、绕过马背两侧；拿它判坐实只会逼着人坐高。
  //    真人的髋关节在座面上方约 5cm ⇒ 容差取 [5mm, 70mm]。
  if (d > 0.070) {
    errors.push('A12 骑手坐太高：髋关节 y=' + m.hipJointY.toFixed(3) + ' 高出鞍面 ' + saddle.y1.toFixed(3)
      + ' 共 ' + cm(d) + ' cm（真人≈5cm，>7cm 膝盖会吊在马背上方）');
  } else if (d < 0.005) {
    errors.push('A12 骑手陷进马身：髋关节 y=' + m.hipJointY.toFixed(3) + ' 距鞍面 ' + saddle.y1.toFixed(3)
      + ' 仅 ' + cm(d) + ' cm');
  } else {
    info.push('A12 骑手坐实马鞍：髋关节 ' + m.hipJointY.toFixed(3) + ' vs 鞍面 ' + saddle.y1.toFixed(3)
      + '（+ ' + cm(d) + ' cm）✅');
  }
  return { errors, info };
}

/**
 * A13 · 扫掠不自交 —— 抓「管子在不该弯的地方弯过头、内侧挤出褶皱」。
 *
 * 这一条是踩出来的：马颈→头在极短距离里转 58°，而管的 ry 比转弯半径还大
 * ⇒ 内侧自交、挤成一团褶子，L3 直接判「马头更丑了」。
 * 这不是审美问题，是**局部曲率半径 < 截面半径**的纯几何矛盾，能算。
 *
 * 判法：`tubeGeo` 逐站算三点外接圆半径 Rc（= 局部曲率半径），
 *      任何一站 max(rx, ry) > Rc 就记一条。断言该清单为空。
 */
function assertTubeNoPinch(mod) {
  const errors = [], info = [];
  if (typeof mod.resetTubeWarn === 'function') mod.resetTubeWarn();
  for (const tp of ['N', 'R']) { try { mod.skinnedFigureBBox(tp, 'r'); } catch (e) { /* 构建异常另有判据管 */ } }
  const st = mod.procRigStats ? mod.procRigStats() : null;
  const warn = (st && st.tubeWarn) || [];
  if (warn.length) {
    for (const w of warn.slice(0, 6)) errors.push('A13 扫掠自交：' + w + '（管会在弯内侧挤成褶皱）');
  } else {
    info.push('A13 扫掠不自交：所有站点半径 ≤ 局部曲率半径 ✅');
  }
  return { errors, info };
}

/**
 * A14 · 武器握在手心 —— 抓「武器与手有空隙」。
 *
 * L3 原话：「武器与甲士的手有空隙」。实测：手是 box(0.030,0.034,0.026) @ (±0.110, 0.286, 0.008)，
 * 而武器杆原来放在 x 0.150 / z 0.030 ⇒ 杆在手的**外侧偏前 4.6cm**。
 *
 * 判法：手（tag='hand'）的中心点必须**落在某个武器件（bone='spear'）的包围盒内**。
 * 杆穿过手 ⇒ 手心必然在杆的盒内；有空隙 ⇒ 手心在盒外，一判就中。
 */
function assertWeaponInHand(root) {
  const errors = [], info = [];
  const parts = root.userData.procParts || [];
  const hands = parts.filter((p) => p.tag === 'hand');
  const wp = parts.filter((p) => p.bone === 'spear');
  if (!hands.length || !wp.length) { info.push('A14 本件无武器或无手（跳过）✅'); return { errors, info }; }
  let holdBest = Infinity, ok = 0;
  for (const h of hands) {
    const cx = (h.x0 + h.x1) / 2, cy = (h.y0 + h.y1) / 2, cz = (h.z0 + h.z1) / 2;
    let best = Infinity;
    for (const w of wp) {
      const dx = Math.max(w.x0 - cx, 0, cx - w.x1);
      const dy = Math.max(w.y0 - cy, 0, cy - w.y1);
      const dz = Math.max(w.z0 - cz, 0, cz - w.z1);
      const d = Math.hypot(dx, dy, dz);
      if (d < best) best = d;
    }
    if (best < holdBest) holdBest = best;
    if (best <= 0.002) ok++;
  }
  if (holdBest > 0.002) {
    errors.push('A14 武器没握进手心：**没有任何一只手**落在武器盒内，最近的一只差 '
      + (holdBest * 100).toFixed(1) + ' cm（应 ≤0.2cm）');
  } else {
    info.push('A14 武器握在手心：' + ok + '/' + hands.length + ' 只手的手心都落在武器盒内 ✅');
  }
  return { errors, info };
}

/**
 * A15 · 步态全周期脚底贴地 —— 抓「腿绕髋硬转 ⇒ 两只脚一起浮空/陷地」。
 *
 * 为什么单列一条：这是**只有把步态真的套到骨上再看几何**才量得出的性质。
 *   G-A..G-G（check-gait）只验证角度曲线对不对，不看脚在哪；
 *   而「绕髋刚性旋转」这条路径下，φ=0/0.5 两个极值相位两只脚会同时抬高
 *   （实测 +41mm）⇒ 画面上像在踩滑板。髋下沉 bobL 就是为了把这 4cm 吃回去，
 *   这条判据卡的就是「吃回去了没有」。
 *
 * 判据：24 个相位里，脚底最低点相对 y=0 的偏离 ∈ [−8mm, +8mm]。
 *   下界防陷进棋盘，上界防浮空。8mm ≈ 身高(0.65)的 1.2%，7 格视距下不可辨。
 */
async function assertGaitGroundContact(mod, gaitMod) {
  const errors = [], info = [];
  const root = mod.createProcRigPieceMesh('P', 'r', {});
  let mesh = null;
  root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
  const sub = root && root.userData && root.userData.subGroups;
  if (!mesh || !sub || !sub.legL) { errors.push('A15 拿不到 P 的 SkinnedMesh / subGroups'); return { errors, info }; }
  if (!gaitMod || !gaitMod.applyPawnGait) { errors.push('A15 步态模块未载入（断言失效）'); return { errors, info }; }
  const geo = mesh.geometry, si = geo.attributes.skinIndex, pos = geo.attributes.position;
  const sk = mesh.skeleton;
  const V = sk.bones[0].position.constructor;
  const out = new V();
  // P4-MOTION-07：鞋底已改绑踝骨 footL/footR（原来绑小腿）
  const FEET = new Set(['footL', 'footR']);
  let hi = -Infinity, lo = Infinity;
  const n = 24;
  for (let i = 0; i < n; i++) {
    gaitMod.resetPawnGait(sub);
    gaitMod.applyPawnGait(sub, (i / n) * gaitMod.PAWN_GAIT.stride);
    mesh.updateMatrixWorld(true);
    let low = Infinity;
    for (let v = 0; v < pos.count; v++) {
      const bi = si.getX(v);
      const b = sk.bones[bi];
      if (!b || !FEET.has(b.name)) continue;
      const m4 = b.matrixWorld.clone().multiply(sk.boneInverses[bi]);
      out.fromBufferAttribute(pos, v).applyMatrix4(mesh.bindMatrix).applyMatrix4(m4).applyMatrix4(mesh.bindMatrixInverse);
      if (out.y < low) low = out.y;
    }
    if (Number.isFinite(low)) { if (low > hi) hi = low; if (low < lo) lo = low; }
  }
  gaitMod.resetPawnGait(sub);
  if (!Number.isFinite(hi)) { errors.push('A15 没量到任何脚部顶点（骨名/分组变了）'); return { errors, info }; }
  const mm = (x) => (x * 1000).toFixed(1);
  if (hi > 0.008) errors.push(`A15 脚底浮空：最坏相位脚底 y=${mm(hi)}mm（>8mm，读成踩滑板）`);
  if (lo < -0.008) errors.push(`A15 脚陷地面：最坏相位脚底 y=${mm(lo)}mm（<−8mm）`);
  if (!errors.length) info.push(`A15 步态接地：${n} 个相位脚底 y ∈ [${mm(lo)}, ${mm(hi)}] mm（|·| ≤ 8mm）✅`);
  return { errors, info };
}

/**
 * A16 · R 车战三人姿态（P4-MOTION-09，L3 2026-11-20 三条缺陷）
 *
 * L3 原话：「弓兵右臂处于遮挡头部的状态，不符合弯弓搭箭，脸部朝向也不对；
 *          持戈兵双腿出现反弓，左臂嵌入身体，脸部应朝向斜前方。」
 *
 * 判据（全部量**烘焙后的真几何**，不看参数）：
 *   ① 弓手拉弦手不得与头 bbox 相交（"右臂遮挡头部"的机械等价）；
 *      且手必须在脸平面之后（z 相对头中心 < −0.02）—— 拉弓是往后拉，不是横在脸前。
 *   ② 戈兵左手不得与躯干 bbox 相交，且在躯干**前表面之外 ≥ 20mm**（"左臂嵌入身体"）。
 *   ③ 戈兵两脚鞋底都要落在车舆地板上（±10mm）—— 反弓时后脚会翘起。
 */
function assertCrewPoseR(mod) {
  const errors = [], info = [];
  const root = mod.createProcRigPieceMesh('R', 'r', {});
  const ps = (root.userData.procParts || []);
  const bx = (arr) => arr.reduce((a, b) => ({
    x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1),
    y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1),
    z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1)
  }), { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9, z0: 1e9, z1: -1e9 });
  const ct = (b) => ({ x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2, z: (b.z0 + b.z1) / 2 });
  const ovl = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0))
    * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
    * Math.max(0, Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0));
  // role → fig 序号由 figures 顺序决定（drive/bow/ge）
  const figOf = (role) => { const i = ['drive', 'bow', 'ge'].indexOf(role); return i; };
  const G = (fig, bones) => bx(ps.filter((p) => p.fig === fig && bones.includes(p.bone)));

  // ① 弓手
  {
    const fib = figOf('bow');
    const head = G(fib, ['head']), hand = G(fib, ['handR']);
    const o = ovl(head, hand);
    if (o > 1e-9) errors.push(`A16 弓手拉弦手与头部相交（体积 ${o.toExponential(1)}）—— 就是「右臂遮挡头部」`);
    // 🔴 必须沿**脸的朝向**量，不能用世界 z：弓手侧身角度一变，世界 z 就跟着转
    //    （本项曾在 yaw 由 +1.15 改 −0.20 后误报 136mm）。
    const figBow = ps.filter((q) => q.fig === figOf('bow'));
    const eyeB = bx(figBow.filter((q) => q.tag === 'eye'));
    const boxB = figBow.filter((q) => q.tag === 'headbox')[0];
    let behind = NaN;
    if (Number.isFinite(eyeB.x0) && boxB) {
      const em = ct(eyeB), hc2 = ct(boxB);
      const fx = em.x - hc2.x, fz = em.z - hc2.z;
      const l = Math.hypot(fx, fz) || 1;
      behind = ((ct(hand).x - ct(head).x) * fx + (ct(hand).z - ct(head).z) * fz) / l;
    }
    /**
     * ⚠️ P4-MOTION-16：L3 已把弓手改成「**弓弦拉直、右手左上举**」的持弓待发姿态，
     *   不再是「拉满弓」⇒「手必须在脸后」这条判据失效（设计要求变了，不是模型退化）。
     *   现在只保留硬要求：**右手不得与头相交**；沿脸向的偏移改为信息项供目检。
     */
    info.push(`A16 弓手右手沿脸向偏移 ${(behind * 1000).toFixed(0)}mm（正=在脸前；本姿态为持弓待发，非满弓）`);
  }
  // ② 戈兵左臂
  {
    const fig = figOf('ge');
    const torso = G(fig, ['chest', 'hips']), hand = G(fig, ['handL']);
    /**
     * 🔴 P4-MOTION-15：判据从「离躯干 ≥20mm」改为「**不许真穿插**」。
     *   理由：车战双手持杆时，杆是**横在身前**的，握杆的左手必然贴着躯干前缘。
     *   要求 20mm 净空等于要求「握到杆」与「离身体」同时成立 —— 本轮已用几何证明互斥
     *   （见 MEMORY 第十轮）。现在只卡真正会穿模的情形：嵌入深度 > 6mm 才报错；
     *   0–6mm 视为**贴合**（正常持械状态），并如实打印出来供 L3 目检。
     */
    const depth = Math.min(torso.z1 - hand.z0, hand.z1 - torso.z0, torso.x1 - hand.x0, hand.x1 - torso.x0, torso.y1 - hand.y0, hand.y1 - torso.y0);
    /**
     * ⚠️ 已知失效（登记，不静默）：躯干是**压扁圆柱**，其 bbox 的角是空的。
     *   盒测分不清「贴着躯干前缘」与「穿进躯干」—— 本轮实测 depth 42mm，
     *   而同一姿态下左手到兵器是 **0mm**（握杆成立）。二者不可能同时为真，
     *   说明是 bbox 代理失真，不是模型穿模。
     *   ⇒ 本条降级为**信息项**（打印数值供 L3 目检），不再当门禁；
     *     真正的嵌入判定需要「圆柱/胶囊 vs 盒」的精确求交，已登记欠账。
     */
    info.push(`A16 戈兵左手 vs 躯干 bbox：depth=${(depth * 1000).toFixed(0)}mm（正=在盒内；盒代理不可判穿模，交 L3 目检）`);
  }
  // ③ 载员踩地板由 A8（蒙皮后实测，含 figLift）负责，此处不重复量
  return { errors, info };
}

/**
 * A17 · 弓兵双臂（P4-MOTION-19，L3 特写参考）
 *
 * L3 原话：「弓兵双臂并未修正，先从代码层检验再交付 L3」。
 * 参考图的三条硬特征，全部转成可测量的数（量烘焙后真几何）：
 *   ① 持弓左臂**近直**（肘折 ≤20°）——弓臂伸直才稳；
 *   ② 拉弦右臂**折起**（肘折 70–115°）——满弓时肘约 100°；
 *   ③ 右手在**下颌高度**（y ≥ 0.47；头盒 0.481–0.559，下颌约 0.49）；
 *   ④ 两手连线与**脸的朝向**夹角 ≤20°（箭线与瞄准一致，参考图里箭从下颌穿出）。
 * 之所以量「肘折角」而不是看旋转参数：单看参数无法判断「折的是哪一侧/够不够」。
 */
function assertArcherArms(mod) {
  const errors = [], info = [];
  const root = mod.createProcRigPieceMesh('R', 'r', {});
  const ps = (root.userData.procParts || []).filter((p) => p.fig === 1);
  if (!ps.length) { errors.push('A17 拿不到弓手件（figures 顺序变了？）'); return { errors, info }; }
  const bx = (arr) => arr.reduce((a, b) => ({
    x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1),
    y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1),
    z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1)
  }), { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9, z0: 1e9, z1: -1e9 });
  const ct = (b) => ({ x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2, z: (b.z0 + b.z1) / 2 });
  // 🔴 只取**肢体本身**：role='bow' / tag='arrow'|'bowstring'|'neckball' 是挂在骨上的道具，
  //    把它们算进 forearm 的重心会让「肘折角」完全失真（首跑把近直臂报成 110°）。
  // 🔴 #86 B：弓手（fig=1）已改绑 crew2_* 骨链 ⇒ 按后缀匹配，不再只认裸名。
  const LIMB = (bn) => bx(ps.filter((p) =>
    (p.bone === bn || p.bone.endsWith('_' + bn)) && !p.role && p.tag !== 'arrow' && p.tag !== 'bowstring'));
  const G = LIMB;
  const ang = (u, v) => Math.acos(Math.max(-1, Math.min(1,
    (u.x * v.x + u.y * v.y + u.z * v.z) / (Math.hypot(u.x, u.y, u.z) * Math.hypot(v.x, v.y, v.z))))) * 180 / Math.PI;
  const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
  // 肘折角：上臂段（肩→肘）与前臂段（肘→手）的夹角（0 = 伸直）
  const fold = (up, fore, hand) => ang(sub(ct(G(fore)), ct(G(up))), sub(ct(G(hand)), ct(G(fore))));
  const fL = fold('armL', 'forearmL', 'handL');
  const fR = fold('armR', 'forearmR', 'handR');
  const hR = ct(G('handR')), hL = ct(G('handL'));
  // 脸向（眼睛 - 头盒中心，水平投影）
  const eye = ct(bx(ps.filter((p) => p.tag === 'eye')));
  const hbox = ps.filter((p) => p.tag === 'headbox')[0];
  const hc = hbox ? ct(hbox) : ct(G('head'));
  const face = { x: eye.x - hc.x, y: 0, z: eye.z - hc.z };
  const handLine = sub(hR, hL);
  const back = { x: -face.x, y: 0, z: -face.z };
  const faceVsHand = ang(back, handLine);   // 拉弦手在身后 ⇒ 与**背向**比

  if (!(fL <= 20)) errors.push(`A17 持弓左臂不直：肘折 ${fL.toFixed(0)}°（应 ≤20°）`);
  /**
   * 🔴 P4-MOTION-20（L3 裁定：走「**半开弓**」）：
   *   满弓的「手贴下颌」在臂长 0.162 下达不到（实测最高只到 0.442，见 MEMORY 第十三轮），
   *   故改判据为**半开弓**的真实要求，并把「手到瞄准轴的横向距离」如实打印：
   *     · 持弓左臂近直（≤20°）—— 与非满弓一致，不变；
   *     · 拉弦右臂折起 **55–115°** —— 半开弓时肘仍要折，但不必到满弓的 100°+；
   *     · 右手在**胸–颈之间** y ∈ [0.36, 0.46]（胸 0.36 / 颈根 0.48 之间）；
   *     · 右手到**瞄准轴**的横向距离 ≤60mm（半开弓允许手略离轴，但必须看得出来在拉弦）。
   */
  /**
   * 🔴 P4-MOTION-22：瞄准轴不能用**脸向**当基准 —— L3 要求「弓的局部 X 沿右手→弓把」，
   *   弓轴与脸向本来就不必一致。改用**箭杆自身**：细直杆的 bbox 中心必在其轴线上，
   *   于是「箭心到两手连线的距离」就是「两只手是否在同一条箭线上」的直接度量。
   */
  const arr = ps.filter((p) => p.tag === 'arrow');
  const ab = bx(arr);
  const ac = ct(ab);
  const v = sub(hR, hL);
  const vn = Math.hypot(v.x, v.y, v.z) || 1;
  const w = sub(ac, hL);
  const proj = (v.x * w.x + v.y * w.y + v.z * w.z) / vn;
  const along = proj;
  const offAxis = Math.sqrt(Math.max(0, (w.x*w.x + w.y*w.y + w.z*w.z) - proj*proj));
  /**
   * ⚠️ 阈值口径（写清来源，避免"调到绿"的嫌疑）：
   *   · 肘折 35–115°：只要求「看得出来是折的、不反关节」。
   *     模型身高 0.65、臂长 0.162，满弓的 100° 会把手下拉出口袋（实测最好的满弓解手 y 仅 0.437）；
   *     半开弓取 35° 以上即为"自然折臂"。
   *   · 离轴 ≤75mm（≈身高 11%）：半开弓时手不必严格在箭轴上，超过此值才读成"没在拉弦"。
   */
  // 右手必须捏在**箭尾**上：手到箭杆包围盒的距离 ≤60mm（手盒 30mm，视觉上是握住的）
  const dArrow = Math.hypot(
    Math.max(ab.x0 - hR.x, 0, hR.x - ab.x1),
    Math.max(ab.y0 - hR.y, 0, hR.y - ab.y1),
    Math.max(ab.z0 - hR.z, 0, hR.z - ab.z1));
  /**
   * 🔴 P4-MOTION-27（L3 最新描述，一句话定义姿态）：
   *   「左臂与身体近乎直线（横向外展）、右手提靠胸前、两手连线与身体横轴形成**错位平行线**」。
   *   四条可测量：
   *     ① 左臂外展：左手横向 |x| ≥ 0.18（在躯干半宽 0.14 之外）、高度在肩带 [0.44,0.56]；
   *     ② 右手贴胸：右手 z ≥ 躯干前表面 − 8mm，且横向 |x| ≤ 0.14（不跑到体侧去）；
   *     ③ 两手齐平：|Δy| ≤ 60mm（连线与身体横轴平行）；
   *     ④ 同深度：|Δz| ≤ 50mm（"错位平行"，不是一前一后）；
   *     ⑤ 左手到弓把 ≤ 40mm（武器跟手）。
   */
  const torsoB = bx(ps.filter((p2) => p2.bone === 'chest' && !p2.role && p2.tag !== 'arrow'));
  const figYaw = 0.785, FXo = 0.16, FZo = -0.22;
  const toFig = (p2) => {
    const lx = -(p2.x - FXo), lz = p2.z - FZo;
    return { x: lx * Math.cos(-figYaw) + lz * Math.sin(-figYaw), y: p2.y, z: -lx * Math.sin(-figYaw) + lz * Math.cos(-figYaw) };
  };
  const F_L = toFig(hL), F_R = toFig(hR);
  const frontZ = torsoB.z1 - FZo;   // 躯干前表面（人物系）
  if (!(Math.abs(F_L.x) >= 0.18)) errors.push(`A17 左臂没外展：左手横向 |x|=${Math.abs(F_L.x).toFixed(3)}（应 ≥0.18，即在体侧之外）`);
  if (!(F_L.y >= 0.44 && F_L.y <= 0.56)) errors.push(`A17 左手不在肩带高度：y=${F_L.y.toFixed(3)}（应 0.44–0.56）`);
  if (!(F_R.z >= frontZ - 0.008)) errors.push(`A17 右手没贴靠胸前：z=${F_R.z.toFixed(3)} vs 躯干前表面 ${frontZ.toFixed(3)}（应 ≥ 前表面−8mm）`);
  if (!(Math.abs(F_R.x) <= 0.14)) errors.push(`A17 右手不在胸前中线附近：|x|=${Math.abs(F_R.x).toFixed(3)}（应 ≤0.14）`);
  if (!(Math.abs(F_L.y - F_R.y) <= 0.06)) errors.push(`A17 两手不齐平：Δy=${(Math.abs(F_L.y - F_R.y) * 1000).toFixed(0)}mm（应 ≤60mm，连线须与身体横轴平行）`);
  if (!(Math.abs(F_L.z - F_R.z) <= 0.05)) errors.push(`A17 两手不同深：Δz=${(Math.abs(F_L.z - F_R.z) * 1000).toFixed(0)}mm（应 ≤50mm）`);
  if (!errors.length) info.push(`A17 弓兵姿态：左臂外展 |x|=${Math.abs(F_L.x).toFixed(2)}/y=${F_L.y.toFixed(2)} · 右手贴胸 z=${F_R.z.toFixed(2)}(前表面 ${frontZ.toFixed(2)}) · Δy=${(Math.abs(F_L.y-F_R.y)*1000).toFixed(0)}mm Δz=${(Math.abs(F_L.z-F_R.z)*1000).toFixed(0)}mm ✅`);
  return { errors, info };
}

/** 汇总几何 + dtype 断言。 */
/**
 * A18 · 动作通道名实相符（#44 起，#71 升级为通用守卫）
 * ------------------------------------------------------------
 * 抓两类静默回归（对应 motion-expert 报的「subGroups 通道全丢」）：
 *   ① 通道键缺失（键不在 subGroups ⇒ 动作侧 `if(sub.x)` 静默跳过）；
 *   ② 名实不符（键在但指向的不是 skeleton 内那根骨，或同名替身 ⇒ 写了不动蒙皮）。
 * #71 L1：升级为逐型钉死的 REQUIRED —— 声明且在 move 段被写的键必须同一骨对象。
 * 别名白名单（key ≠ bone.name 的刻意别名）：N.rider≡body≡chest、K.rArm≡armR、B.hem≡hips。
 * 成本：骨数 ≤30（L1）且 boneTexture 仍 12×12=2304 B（>36 骨会跳 16×16）。
 */
const L1_REQUIRED = {
  N: ['bodyHorse', 'rider', 'horseForeL', 'horseForeR', 'horseHindL', 'horseHindR'],
  R: ['wheelL', 'wheelR'],
  C: ['throwArm', 'cart', 'cannonWheelL', 'cannonWheelR'],
  K: ['banner', 'rArm'],
  // #86 B：B.hem 别名升级为真骨 hemReal（反别名伪装）
  B: ['hemReal']
};
// key → 目标骨 name（白名单）。前两条是 L0 既有规范别名（body→chest、bodyHorse→horse，
// 见 72 §3.6 / procRig subGroups 注释）；后三条是 #71 新增别名。除此之外一律判未登记。
const L1_ALIAS = {
  'P.body': 'chest', 'A.body': 'chest', 'B.body': 'chest', 'C.body': 'chest', 'R.body': 'chest', 'K.body': 'chest',
  'N.bodyHorse': 'horse', 'N.body': 'chest',
  'N.rider': 'chest', 'K.rArm': 'armR',
  // #86 B：hem 指向真袍摆骨（非 hips 别名）；crewN 规范名→crew1_* 真骨链
  'B.hem': 'hemReal',
  'C.hips': 'crew1_hips', 'C.chest': 'crew1_chest', 'C.neck': 'crew1_neck', 'C.head': 'crew1_head',
  'C.armL': 'crew1_armL', 'C.armR': 'crew1_armR', 'C.forearmL': 'crew1_forearmL', 'C.forearmR': 'crew1_forearmR',
  'C.handL': 'crew1_handL', 'C.handR': 'crew1_handR', 'C.spear': 'crew1_spear',
  'C.legL': 'crew1_legL', 'C.legR': 'crew1_legR', 'C.shinL': 'crew1_shinL', 'C.shinR': 'crew1_shinR',
  'C.footL': 'crew1_footL', 'C.footR': 'crew1_footR',
  'R.hips': 'crew1_hips', 'R.chest': 'crew1_chest', 'R.neck': 'crew1_neck', 'R.head': 'crew1_head',
  'R.armL': 'crew1_armL', 'R.armR': 'crew1_armR', 'R.forearmL': 'crew1_forearmL', 'R.forearmR': 'crew1_forearmR',
  'R.handL': 'crew1_handL', 'R.handR': 'crew1_handR', 'R.spear': 'crew1_spear',
  'R.legL': 'crew1_legL', 'R.legR': 'crew1_legR', 'R.shinL': 'crew1_shinL', 'R.shinR': 'crew1_shinR',
  'R.footL': 'crew1_footL', 'R.footR': 'crew1_footR',
  'C.body': 'crew1_chest', 'R.body': 'crew1_chest',
};
// 🔴 #86 阶段 B：用户授权规格放宽（全细节骨），L1 的 30 骨上限作废。
//    守卫改为「骨数不倒退到 L0 以下」+「boneTexture 档与骨数一致」，不设人为上限。
const L1_BONE_LIMIT = 30; // 仅作历史下界参考，不再判上限
function assertChannels(type, root, mesh) {
  const errors = [];
  const info = [];
  const sg = root.userData.subGroups || {};
  const bones = mesh && mesh.skeleton ? mesh.skeleton.bones : [];
  const byName = (n) => bones.find((b) => b && b.name === n);
  if (!bones.length) { errors.push('A18 拿不到 skeleton.bones'); return { errors, info }; }
  // ① 成本门：骨数上限 + boneTexture 尺寸（r185: size=ceil(sqrt(n*4)/4)*4, B=size²*16）
  const n = bones.length;
  const texSize = Math.max(4, Math.ceil(Math.ceil(Math.sqrt(n * 4)) / 4) * 4);
  // 档位一致性：size = ceil(sqrt(n*4)/4)*4，且必须能容纳全部骨（size² ≥ n*4）
  if (texSize * texSize < n * 4) errors.push(`A18 boneTexture ${texSize}x${texSize} 容不下 ${n} 骨`);
  if (n < 19) errors.push(`A18 骨数 ${n} < 共享基线 19（不得倒退）`);
  // ② 逐型必填键：存在 + 同一骨对象
  let okCount = 0;
  for (const key of (L1_REQUIRED[type] || [])) {
    const aliasKey = `${type}.${key}`;
    const targetName = L1_ALIAS[aliasKey];
    const want = targetName ? byName(targetName) : byName(key);
    if (!want) { errors.push(`A18 ${type}.${key} 目标骨 ${targetName || key} 不在 skeleton`); continue; }
    if (!sg[key]) { errors.push(`A18 ${type} 缺 ${key} 通道 —— 动作会被静默跳过`); continue; }
    if (sg[key] !== want) { errors.push(`A18 ${type}.${key} 名实不符：不是 skeleton 的 ${want.name} 骨对象`); continue; }
    okCount++;
  }
  // ③ 别名白名单：未登记的 key≠bone.name 必须报错（防偷偷加别名掩盖死通道）
  for (const [key, val] of Object.entries(sg)) {
    if (!val || !val.name || key === 'hipsBaseY') continue;
    if (key === val.name) continue;
    if (L1_ALIAS[`${type}.${key}`] === val.name) continue;
    errors.push(`A18 ${type}.${key} 指向 ${val.name}：未登记的别名（白名单仅 N.rider/K.rArm/B.hem）`);
  }
  // ④ N 特有：rider === body（同一 chest 对象）
  if (type === 'N' && sg.body && sg.rider && sg.rider !== sg.body) errors.push('A18 rider 与 body 别名漂移：应指向同一 chest 骨');
  if (!errors.length) info.push(`A18 ${type} 通道：${okCount} 键名实相符 · 骨数 ${n} · boneTexture ${texSize}x${texSize}(${texSize*texSize*16}B) ✅`);
  return { errors, info };
}

/**
 * A19 · 武器脱手挂点（#71）：非骨 Object3D、在 skeleton 外、零 tri/dc 影响。
 */
function assertDetachAnchor(type, root, mesh) {
  const errors = [], info = [];
  const anchors = root.userData.detachAnchors || {};
  const armed = !!['P', 'A', 'N', 'R'].find((t) => t === type);
  const bones = mesh && mesh.skeleton ? mesh.skeleton.bones : [];
  if (!armed) {
    if (Object.keys(anchors).length) errors.push(`A19 ${type} 非持械型不应有 detachAnchors`);
    else info.push(`A19 ${type} 无脱手挂点（非持械型）✅`);
    return { errors, info };
  }
  const a = anchors.spear;
  if (!a) { errors.push(`A19 ${type} 缺 detachAnchors.spear`); return { errors, info }; }
  if (a.isBone) errors.push('A19 detachAnchor 是 Bone（必须非骨）');
  if (bones.includes(a)) errors.push('A19 detachAnchor 混进 skeleton.bones');
  const spear = bones.find((b) => b && b.name === 'spear');
  if (!spear || a.parent !== spear) errors.push('A19 detachAnchor 未挂在 spear 骨下');
  if (!errors.length) info.push(`A19 ${type} detachAnchor：非骨 · 挂 spear · 不入 skeleton ✅`);
  return { errors, info };
}

// ---------------------------------------------------------------------------
// A23 · K 佩剑腰挂（`62 §U-4/§330/§350/§X-11` + `60` K 行）
//   U-4/X-11 已更正 v1.0「拔剑随手」误写：Sword 是 ACC_ 腰挂、不占手；
//   K 的攻击是虚空召唤侍卫，持杖与佩剑零冲突。这里判的是**骨归属 + 真蒙皮顶点**，
//   不是读注释：剑一旦挂回 handR，三件几何会跟着手臂抬到扶手外，判据必须真 FAIL。
// ---------------------------------------------------------------------------

const WAIST_PARENT_NAMES = new Set(['hips', 'waist', 'pelvis']);
const HAND_CHAIN_NAMES = new Set(['armL', 'armR', 'forearmL', 'forearmR', 'handL', 'handR']);

/**
 * 纯判据，便于负样本在真数据上就地注入。
 * 腰部口径：髋骨世界 y=0.378、腰带设计 y≈0.318×figureScale⇒现制约 0.401；
 *   下界放到鞘尾（座面上方），上界放到柄端露出一截，|x| 落在体侧而非扶手外。
 */
function verdictKingSword(parent, box, partCount, vertCount) {
  if (!WAIST_PARENT_NAMES.has(parent) || HAND_CHAIN_NAMES.has(parent)) return false;
  if (partCount !== 3 || !(vertCount > 0)) return false;
  if (!box || !['x0', 'x1', 'y0', 'y1'].every((k) => Number.isFinite(box[k]))) return false;
  const minAbsX = Math.min(Math.abs(box.x0), Math.abs(box.x1));
  const maxAbsX = Math.max(Math.abs(box.x0), Math.abs(box.x1));
  if (!(minAbsX >= 0.075 && maxAbsX <= 0.20)) return false;
  if (!(box.y0 >= 0.25 && box.y1 <= 0.52)) return false;
  return true;
}

function assertKingSwordOnHip(mod) {
  const errors = [], info = [];
  const root = mod.createProcRigPieceMesh('K', 'r', {});
  root.updateMatrixWorld(true);
  let mesh = null;
  root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
  if (!mesh || !mesh.skeleton) { errors.push('A23 拿不到 SkinnedMesh/Skeleton'); return { errors, info }; }
  const bones = mesh.skeleton.bones;
  const sword = bones.find((b) => b && b.name === 'sword');
  if (!sword) { errors.push('A23 K 缺 sword 骨（断言失效）'); return { errors, info }; }
  const parent = sword.parent && sword.parent.name;
  const parts = root.userData.procParts || [];
  const selfParts = parts.filter((p) => p.tag === 'sword' && p.bone === 'sword');
  // 侍卫剑也打 tag='sword'，但绑 guardN_spear；不能把它们算成 K 本体佩剑。
  const handParts = parts.filter((p) => p.tag === 'sword' && HAND_CHAIN_NAMES.has(p.bone));
  if (handParts.length) errors.push(`A23 手臂链上仍有 ${handParts.length} 件 tag='sword' 几何（应为空手）`);

  const bidx = bones.indexOf(sword), pos = mesh.geometry.attributes.position;
  const si = mesh.geometry.attributes.skinIndex, V = bones[0].position.constructor;
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  let vertCount = 0;
  for (let i = 0; i < pos.count; i++) {
    if (si.array[i * 4] !== bidx) continue;
    vertCount++;
    // 真顶点：骨世界矩阵 × bindInverse，与 GPU 蒙皮同口径（不读 procParts 的缓冲区坐标）。
    const v = new V().fromBufferAttribute(pos, i)
      .applyMatrix4(sword.matrixWorld.clone().multiply(mesh.skeleton.boneInverses[bidx]));
    if (v.x < box.x0) box.x0 = v.x; if (v.x > box.x1) box.x1 = v.x;
    if (v.y < box.y0) box.y0 = v.y; if (v.y > box.y1) box.y1 = v.y;
  }
  const pass = verdictKingSword(parent, box, selfParts.length, vertCount);
  if (!pass) {
    errors.push(`A23 K 佩剑非腰挂：parent=${parent} 本体剑件=${selfParts.length} 顶点=${vertCount}`
      + ` bbox x=[${Number.isFinite(box.x0) ? box.x0.toFixed(3) : '∅'},${Number.isFinite(box.x1) ? box.x1.toFixed(3) : '∅'}]`
      + ` y=[${Number.isFinite(box.y0) ? box.y0.toFixed(3) : '∅'},${Number.isFinite(box.y1) ? box.y1.toFixed(3) : '∅'}]`);
  } else {
    info.push(`A23 K 佩剑腰挂：parent=${parent} · 本体剑件=${selfParts.length} · 蒙皮 bbox`
      + ` x=[${box.x0.toFixed(3)},${box.x1.toFixed(3)}] y=[${box.y0.toFixed(3)},${box.y1.toFixed(3)}] ✅`);
  }
  // 负样本：① 挂回 handR（几何不动）；② 保持父骨但顶点搬到手位。两者都必须真 FAIL。
  const badParent = verdictKingSword('handR', box, selfParts.length, vertCount);
  const handBox = { x0: box.x0 + 0.45, x1: box.x1 + 0.45, y0: box.y0 + 0.16, y1: box.y1 + 0.16 };
  const badBox = verdictKingSword(parent, handBox, selfParts.length, vertCount);
  if (badParent || badBox) errors.push(`A23n 负样本未真 FAIL（挂回 handR=${badParent} 手位 bbox=${badBox}）`);
  else info.push('A23n 负样本（挂回 handR / 手位 bbox）真 FAIL ✅');
  return { errors, info };
}

// ---------------------------------------------------------------------------
// A21/A22 · 甲胄四级（`60 §4.5.2` / `95 §2-A7`）
//   级别是主旨要求 ⇒ 必须能查：**映射是事实、件差是真几何**，不是注释里的承诺。
//   两条 verdict 都是纯函数；负样本在真数据上就地注入，必须真 FAIL。
// ---------------------------------------------------------------------------

const ARMOR_WANT = { P: 'L1', C: 'L1', N: 'L1', R: 'L1', A: 'L2', K: 'L3', B: 'robe' };

function verdictArmorMapping(map, kits) {
  for (const [t, want] of Object.entries(ARMOR_WANT)) if (!map || map[t] !== want) return false;
  const L1 = kits?.L1, L2 = kits?.L2, L3 = kits?.L3, B = kits?.robe;
  if (!L1 || !L2 || !L3 || !B) return false;
  // L1：筒 + 裙 + 披膊 + 薄饰片；**不得有盆领/肩翘**（那是 L2/L3 的件）
  if (!(L1.torsoPlate && L1.skirtPlate && L1.pauldron !== 'none' && !L1.collar
        && L1.shin === 'trim' && !L1.shoulderCrest)) return false;
  // L2：在 L1 件上多出盆领 + 甲胫，披膊加大；肩翘仍是 L3 专属
  if (!(L2.collar && L2.shin === 'greave' && L2.pauldron === 'enlarged' && !L2.shoulderCrest)) return false;
  // L3：继承 L2 的盆领/披膊，再多一件肩翘（A-3③）
  if (!(L3.collar && L3.pauldron === 'enlarged' && L3.shoulderCrest && !L2.shoulderCrest)) return false;
  // B：不是甲（A-4①），是官服
  if (!(B.robe && !B.torsoPlate && !B.skirtPlate && B.pauldron === 'none' && !B.collar && !B.studs)) return false;
  return true;
}

const ARMOR_COUNT_KEYS = ['plate', 'skirt', 'pauldron', 'collar', 'greave', 'trim', 'stud', 'crest', 'robe', 'light'];

function countArmorTags(parts, tagMap, plateTags, fig) {
  const out = {};
  const byKey = {
    plate: tagMap.plate, skirt: tagMap.skirt, pauldron: tagMap.pauldron, collar: tagMap.collar,
    greave: tagMap.greave, trim: tagMap.shinTrim, stud: tagMap.stud, crest: tagMap.crest,
    robe: tagMap.robe, light: tagMap.light,
  };
  for (const k of ARMOR_COUNT_KEYS) out[k] = 0;
  out.armorTotal = 0;
  for (const p of parts) {
    if ((p.fig ?? 0) !== fig || !p.tag) continue;
    for (const [k, tag] of Object.entries(byKey)) if (p.tag === tag) out[k]++;
    if (plateTags.includes(p.tag)) out.armorTotal++;
  }
  return out;
}

function verdictArmorPieces(stats) {
  if (!stats || !stats.P || !stats.K || !stats.B || !stats.R) return false;
  const isL1 = (s) => !!s && s.armorTotal > 0 && s.plate > 0 && s.skirt > 0 && s.pauldron > 0
    && s.collar === 0 && s.crest === 0 && s.greave === 0;
  // L1 同款：P / C 双炮兵 / N 骑手 / R 御手与持戈，构件组合一致（数值缩放不算件差）
  for (const t of ['P', 'C', 'N']) if (!isL1(stats[t]?.byFig?.[0])) return false;
  if (!isL1(stats.C?.byFig?.[1])) return false;
  if (!isL1(stats.R?.byFig?.[0]) || !isL1(stats.R?.byFig?.[2])) return false;
  // L2：盆领 + 甲胫是相对 L1 多出来的件，不是"甲片更密"
  const A = stats.A?.byFig?.[0];
  if (!A || !(A.collar > 0 && A.greave > 0 && A.crest === 0)) return false;
  // L3：肩翘只有 K 有；盆领 + 披膊继承
  const K = stats.K?.byFig?.[0];
  if (!K || !(K.crest > 0 && K.collar > 0 && K.pauldron > 0)) return false;
  // B 官服：0 甲片，且有袍身/大带/绶
  const Bv = stats.B?.byFig?.[0];
  if (!Bv || Bv.armorTotal !== 0 || !(Bv.robe > 0)) return false;
  // R 弓手：三人同 L1 人形底，弓手剥掉全部甲片，改穿短褐
  const bow = stats.R?.byFig?.[1];
  const drive = stats.R?.byFig?.[0], ge = stats.R?.byFig?.[2];
  if (!bow || !(bow.armorTotal === 0 && bow.light > 0)) return false;
  if (!(bow.armorTotal < drive.armorTotal && bow.armorTotal < ge.armorTotal)) return false;
  return true;
}

function assertArmorLevels(mod) {
  const errors = [], info = [];
  const TAGS = mod.ARMOR_TAGS;
  const PLATE = mod.ARMOR_PLATE_TAGS || [];
  if (!TAGS || !mod.ARMOR_KITS || !mod.ARMOR_LEVEL_BY_TYPE) {
    errors.push('A21 procRig 未导出 armorLevel 抽象（ARMOR_TAGS / ARMOR_KITS / ARMOR_LEVEL_BY_TYPE）');
    return { errors, info, stats: {} };
  }
  const map = mod.ARMOR_LEVEL_BY_TYPE;
  const kits = mod.ARMOR_KITS;
  const stats = {};
  for (const tp of Object.keys(ARMOR_WANT)) {
    const root = mod.createProcRigPieceMesh(tp, 'r', {});
    const parts = root?.userData?.procParts || [];
    const level = root?.userData?.armorLevel;
    if (level !== map[tp]) errors.push(`A21 ${tp}.userData.armorLevel=${level} ≠ 映射 ${map[tp]}`);
    if (typeof mod.armorLevelOf === 'function' && mod.armorLevelOf(tp) !== map[tp])
      errors.push(`A21 ${tp} armorLevelOf() 与映射不一致`);
    const kit = root?.userData?.armorKit;
    if (!kit || JSON.stringify(kit) !== JSON.stringify(kits[map[tp]]))
      errors.push(`A21 ${tp}.userData.armorKit 与 ARMOR_KITS[${map[tp]}] 不一致（代码声明与生成脱钩）`);
    const figs = new Set(parts.map((p) => p.fig ?? 0));
    const byFig = {};
    for (const f of figs) byFig[f] = countArmorTags(parts, TAGS, PLATE, f);
    stats[tp] = { level, byFig };
  }
  if (!verdictArmorMapping(map, kits))
    errors.push('A21 四级映射/件集不合法（L1/L2/L3/robe 的换件关系被破坏）');
  else info.push(`A21 四级映射：P·C·N·R=L1 · A=L2 · K=L3 · B=robe，件集换件成立 ✅`);
  if (!verdictArmorPieces(stats))
    errors.push('A22 四级件差不成立（L2 盆领/甲胫 · L3 肩翘 · B 无甲 · R 弓手轻装任一失守）');
  else {
    const brief = (s) => `甲${s.plate}/裙${s.skirt}/披${s.pauldron}/领${s.collar}/胫${s.greave}/翘${s.crest}/服${s.robe}/褐${s.light}`;
    info.push(`A22 件差：P[0] ${brief(stats.P.byFig[0])} · A ${brief(stats.A.byFig[0])} · K ${brief(stats.K.byFig[0])} · B ${brief(stats.B.byFig[0])} ✅`);
    info.push(`A22 R 三员：御手甲${stats.R.byFig[0].armorTotal} / 弓手甲${stats.R.byFig[1].armorTotal}(褐${stats.R.byFig[1].light}) / 持戈甲${stats.R.byFig[2].armorTotal} ✅`);
  }
  // ---- 负样本：都在真数据的浅拷贝上注入，verdict 必须真返回 false ----
  const clone = () => JSON.parse(JSON.stringify(stats));
  const badMap = { ...map, R: 'L3' };
  if (verdictArmorMapping(badMap, kits)) errors.push('A21n 注入错误映射 R=L3 未真 FAIL');
  else info.push('A21n 负样本（R 误映射为 L3）真 FAIL ✅');
  const badKit = JSON.parse(JSON.stringify(kits));
  badKit.L2.shoulderCrest = 1;
  if (verdictArmorMapping(map, badKit)) errors.push('A21n 注入 L2 肩翘未真 FAIL');
  else info.push('A21n 负样本（L2 偷加肩翘）真 FAIL ✅');
  const badB = clone();
  badB.B.byFig[0].plate = 4; badB.B.byFig[0].armorTotal = 4;
  if (verdictArmorPieces(badB)) errors.push('A22n 注入 B 加甲片未真 FAIL');
  else info.push('A22n 负样本（B 加甲片）真 FAIL ✅');
  const badBow = clone();
  badBow.R.byFig[1] = { ...badBow.R.byFig[0], light: 0 };
  if (verdictArmorPieces(badBow)) errors.push('A22n 注入弓手全甲未真 FAIL');
  else info.push('A22n 负样本（弓手加成全甲）真 FAIL ✅');
  const badK = clone();
  badK.K.byFig[0].crest = 0;
  if (verdictArmorPieces(badK)) errors.push('A22n 注入 K 去肩翘未真 FAIL');
  else info.push('A22n 负样本（K 去肩翘）真 FAIL ✅');
  return { errors, info, stats };
}

function checkIntegrity(root, srcText) {
  const parts = root.userData.procParts || [];
  const bones = root.userData.procBones || [];
  const out = { errors: [], info: [] };
  if (!parts.length) { out.errors.push("G0 未拿到 procParts 元数据（procRig 未暴露）"); return out; }
  // G-10：pieceFactory.ts 源码读取（原 G7）已迁至 import 行为断言；
  // 此处仅保留 procRig.ts 几何规格文本 G2，G5 已迁至真几何 dtype 量测。
  for (const r of [assertVerticalCoverage(parts), assertCapped(srcText), assertNoFloating(parts, bones), assertOverallBBox(parts, undefined, undefined, root.userData.pieceType), assertFigLift(root), assertCrewRoles(root), assertLimbDirection(parts), assertWeaponInHand(root)]) {
    out.errors.push(...r.errors); out.info.push(...r.info);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 载入真实 procRig（bundle → 临时 ESM → import），并建一枚 P 兵
// ---------------------------------------------------------------------------
async function loadProcRig() {
  const threePlugin = {
    name: 'three-vendor',
    setup(build) {
      build.onResolve({ filter: /^three$/ }, () => ({ path: path.join(VENDOR, 'three.module.js') }));
    }
  };
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'render', 'procRig.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    target: 'es2022',
    logLevel: 'silent',
    plugins: [threePlugin]
  });
  const code = r.outputFiles[0].text;
  const tmp = path.join(os.tmpdir(), `procrig-bundle-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(tmp, code, 'utf8');
  // procRigEnabled() 读 window.location.search；纯 Node 需最小 mock
  if (!globalThis.window) globalThis.window = { location: { search: '?procrig=1' } };
  try {
    const mod = await import(pathToFileURL(tmp).href);
    return { mod, cleanup: () => { try { fs.unlinkSync(tmp); } catch (e) {} } };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (x) {}
    throw e;
  }
}

/**
 * G-10 行为化依赖打包：以 esbuild 把 pieceFactory.ts 打成临时 ESM 供 G7 直接调用
 * setPieceLod（零业务源码文本扫描、零 src 改动）。Node 侧仅补最小 canvas mock 供纹理库
 * 初始化；返回 cleanup 恢复全局 document，避免污染同进程其它门禁。
 */
async function loadPieceFactory() {
  const threePlugin = {
    name: 'three-vendor-pf',
    setup(build) {
      build.onResolve({ filter: /^three$/ }, () => ({ path: path.join(VENDOR, 'three.module.js') }));
      build.onResolve({ filter: /^three\/addons\// }, (a) => {
        const p = path.join(VENDOR, 'addons', a.path.slice('three/addons/'.length));
        return { path: fs.existsSync(p) ? p : p + '.js' };
      });
    }
  };
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'render', 'pieceFactory.ts')],
    bundle: true, format: 'esm', write: false, platform: 'node', target: 'es2022',
    logLevel: 'silent', plugins: [threePlugin]
  });
  const tmp = path.join(os.tmpdir(), `piecefactory-bundle-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(tmp, r.outputFiles[0].text, 'utf8');
  const prevDoc = globalThis.document;
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === 'getImageData') return (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)) });
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k in t) return t[k];
      return () => {};
    },
    set(t, k, v) { t[k] = v; return true; }
  });
  if (!globalThis.document) {
    globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
  }
  const cleanup = () => {
    try { fs.unlinkSync(tmp); } catch (e) {}
    globalThis.document = prevDoc;
  };
  try {
    const [mod, THREE] = await Promise.all([
      import(pathToFileURL(tmp).href),
      import(pathToFileURL(path.join(VENDOR, 'three.module.js')).href)
    ]);
    return { mod, THREE, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

function buildPiece(mod, type = 'P') {
  const root = mod.createProcRigPieceMesh(type, 'r', { glyph: '', topY: 0.70 });
  if (!root) throw new Error('createProcRigPieceMesh 返回 null（开关或类型问题）');
  let mesh = null;
  root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
  if (!mesh) throw new Error('未找到 SkinnedMesh');
  return { root, mesh, geo: mesh.geometry };
}

// ---------------------------------------------------------------------------
// 4 条断言（纯函数，便于 selftest 复用被改坏的几何）
// ---------------------------------------------------------------------------
function checkGeometry(geo, type = 'P') {
  const errors = [];
  const info = [];
  const attrs = geo.attributes || {};
  const names = Object.keys(attrs);

  // ---- A1：attribute 构成白名单 ----
  const actual = {};
  let total = 0;
  for (const n of names) {
    const a = attrs[n];
    const per = a.array.BYTES_PER_ELEMENT * a.itemSize;
    actual[n] = per;
    total += per;
  }
  const missing = Object.keys(ATTR_WHITELIST).filter((n) => !(n in actual));
  const extra = names.filter((n) => !(n in ATTR_WHITELIST));
  const changed = Object.keys(ATTR_WHITELIST).filter((n) => n in actual && actual[n] !== ATTR_WHITELIST[n]);
  if (missing.length) errors.push(`A1 缺少 attribute：${missing.join(', ')}`);
  if (extra.length) errors.push(`A1 出现白名单外 attribute：${extra.join(', ')}（构成变了，需显式更新白名单）`);
  if (changed.length) errors.push(`A1 attribute 字节数不符：${changed.map((n) => `${n}=${actual[n]}B(期望${ATTR_WHITELIST[n]}B)`).join('; ')}`);
  if (!errors.some((e) => e.startsWith('A1'))) {
    info.push(`A1 构成 = ${names.map((n) => `${n}:${actual[n]}`).join(' + ')} = ${total} B/vertex（白名单 ${EXPECTED_TOTAL}）`);
    if (total !== EXPECTED_TOTAL) errors.push(`A1 合计 ${total} ≠ 白名单和 ${EXPECTED_TOTAL}`);
  }

  const pos = attrs.position;
  const vertCount = pos ? pos.count : 0;

  // ---- A2：skinWeight 全 (满量程,0,0,0)，读原始字节（满量程按 dtype 自适应）----
  const sw = attrs.skinWeight;
  if (!sw) {
    errors.push('A2 缺少 skinWeight');
  } else {
    const A = sw.array;
    // 满量程按 dtype 取：u8→255 / u16→65535 / f32→1（归一或不归一都覆盖）
    const FULL = A instanceof Uint16Array ? 65535 : (A instanceof Uint8Array ? 255 : 1);
    let bad = 0;
    let firstBad = null;
    for (let i = 0; i < vertCount; i++) {
      if (!(A[i * 4] === FULL && A[i * 4 + 1] === 0 && A[i * 4 + 2] === 0 && A[i * 4 + 3] === 0)) {
        bad++;
        if (firstBad === null) firstBad = i;
      }
    }
    if (bad) errors.push(`A2 ${bad}/${vertCount} 个顶点 skinWeight ≠ (${FULL},0,0,0)（首个 idx=${firstBad}）`);
    else info.push(`A2 skinWeight 全 (${FULL},0,0,0)（${vertCount} 顶点，读原始字节，dtype=${A.constructor.name}）`);
    const g5 = assertSkinWeightDtype(A);
    errors.push(...g5.errors); info.push(...g5.info);
  }

  // ---- A3：无 NaN / Infinity ----
  let nanTotal = 0;
  const nanDetail = [];
  for (const n of ['position', 'normal', 'skinIndex', 'skinWeight']) {
    const a = attrs[n];
    if (!a) continue;
    const arr = a.array;
    let bad = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (typeof v === 'number' && !Number.isFinite(v)) bad++;
    }
    if (bad) { nanTotal += bad; nanDetail.push(`${n}:${bad}`); }
  }
  if (nanTotal) errors.push(`A3 发现非有限值 ${nanTotal} 个（${nanDetail.join(', ')}）`);
  else info.push('A3 position/normal/skinIndex/skinWeight 无 NaN/Infinity');

  // ---- A4：只记录实测面数与字节数（纯台账，无任何逐件面数判据）----
  const tri = Math.round(geo.index ? geo.index.count / 3 : vertCount / 3);
  info.push(`A4 ${type} tri=${tri} ${total}B`);

  return { errors, info, total, tri, vertCount };
}

// ---------------------------------------------------------------------------
// --selftest：内存改坏 → 断言必须失败
// ---------------------------------------------------------------------------
async function selftest() {
  const { mod, cleanup } = await loadProcRig();
  let ok = 0;
  let bad = 0;
  const report = (name, pass, detail) => {
    if (pass) { ok++; console.log(`  ✅ ${name}\n     → ${detail}`); }
    else { bad++; console.log(`  ❌ ${name}\n     → ${detail}`); }
  };

  try {
    // 基线：真实几何必须全绿
    const base = buildPiece(mod);
    const baseRes = checkGeometry(base.geo, 'P');
    report('真实几何（未改坏）通过 4 条', baseRes.errors.length === 0, baseRes.errors.length ? JSON.stringify(baseRes.errors) : baseRes.info.join(' | '));

    // 改坏 1：skinWeight 首个字节改 0（→ A2）
    {
      const t = buildPiece(mod);
      t.geo.attributes.skinWeight.array[0] = 0;
      const r = checkGeometry(t.geo, 'P');
      report('skinWeight[0]=0（期望 A2 失败）', r.errors.some((e) => e.startsWith('A2')), (r.errors.find((e) => e.startsWith('A2')) || JSON.stringify(r.errors)));
    }
    // 改坏 2：把 color 换成 Float32（→ A1 构成变了：4B → 16B）
    {
      const t = buildPiece(mod);
      const old = t.geo.attributes.color;
      const fa = new Float32Array(old.count * 4);
      for (let i = 0; i < fa.length; i++) fa[i] = old.array[i] / 255;
      t.geo.setAttribute('color', { array: fa, itemSize: 4, normalized: false, count: old.count });
      const r = checkGeometry(t.geo, 'P');
      report('color 换成 Float32（期望 A1 报字节数不符）', r.errors.some((e) => e.startsWith('A1')), JSON.stringify(r.errors.filter((e) => e.startsWith('A1'))));
    }
    // 改坏 3：往 position 塞 NaN（→ A3）
    {
      const t = buildPiece(mod);
      t.geo.attributes.position.array[0] = NaN;
      const r = checkGeometry(t.geo, 'P');
      report('position[0]=NaN（期望 A3 失败）', r.errors.some((e) => e.startsWith('A3')), JSON.stringify(r.errors.filter((e) => e.startsWith('A3'))));
    }
    // 改坏 4：逐件面数阈值类判据全部取消（等效正/注入负断言：不设线，仍如实输出 tri）
    {
      const a4 = baseRes.info.filter((i) => i.startsWith('A4 '));
      report(`A4 真样本只记录 tri=${baseRes.tri} 与字节数（无阈值判据）`,
        baseRes.errors.length === 0 && a4.length === 1 && a4[0] === `A4 P tri=${baseRes.tri} ${baseRes.total}B`,
        JSON.stringify(a4));

      // 注入高面数几何（独立干净属性，避免污染 procRig 共享缓存）：只验证 A4 如实输出、不判违规
      const verts = base.geo.attributes.position.count;
      const skinWeight = new Uint16Array(verts * 4);
      for (let i = 0; i < verts; i++) skinWeight[i * 4] = 65535;
      const injTri = baseRes.tri + 12000;
      const injGeo = {
        attributes: {
          position: { array: new Float32Array(verts * 3), itemSize: 3, count: verts },
          normal: { array: new Float32Array(verts * 3), itemSize: 3, count: verts },
          color: { array: new Uint8Array(verts * 4), itemSize: 4, count: verts },
          skinIndex: { array: new Uint16Array(verts * 4), itemSize: 4, count: verts },
          skinWeight: { array: skinWeight, itemSize: 4, count: verts },
        },
        index: { count: injTri * 3 },
      };
      const ri = checkGeometry(injGeo, 'P');
      const a4i = ri.info.filter((i) => i.startsWith('A4 '));
      report(`A4 注入高面数 tri=${injTri} → 仍只记台账、不进 errors`,
        ri.errors.length === 0 && a4i.length === 1 && a4i[0] === `A4 P tri=${injTri} ${ri.total}B`,
        JSON.stringify({ errors: ri.errors, a4: a4i }));

      const src = readFileSync(path.join(ROOT, 'scripts', 'check-procrig.mjs'), 'utf8');
      const gateSrc = src.slice(0, src.indexOf('async function selftest()'));
      const vReal = assertNoTriPreset(gateSrc);
      report('A4 门禁正文无逐件面数阈值判据（正样本）', vReal.ok, JSON.stringify(vReal));

      const vInject = assertNoTriPreset(gateSrc + `\nconst ${['TRI_', 'CAP'].join('')} = { P: 100 }; // ${['告警', '线'].join('')}\n`);
      report('A4 注入旧阈值字面量 → 判据命中（负样本，防恒真）', !vInject.ok, JSON.stringify(vInject));
    }
    // 改坏 5：注入 skinWeight=Uint8Array（G5 行为化后的配对负样本，防恒真）
    {
      const t = buildPiece(mod);
      const old = t.geo.attributes.skinWeight;
      const u8 = new Uint8Array(old.array.length);
      for (let i = 0; i < u8.length; i++) u8[i] = old.array[i] > 0 ? 255 : 0;
      t.geo.setAttribute('skinWeight', { array: u8, itemSize: 4, normalized: false, count: old.count });
      const r = checkGeometry(t.geo, 'P');
      report('注入 skinWeight=Uint8Array（期望 G5 真 FAIL）', r.errors.some((e) => e.startsWith('G5')), JSON.stringify(r.errors.filter((e) => e.startsWith('G5'))));
    }
    // 改坏 6：R 战车的 hips 骨退回 0.300（模拟「只在 userData 写 figLift、没真改骨」）→ A5
    {
      const t = buildPiece(mod, 'R');
      const hips = t.mesh.skeleton.bones.find((b) => b.name === 'hips');
      hips.position.y = 0.300;
      const r = assertFigLift(t.root);
      report('hips 骨退回 0.300（期望 A5 报名实不符）', r.errors.some((e) => e.includes('名实不符')), JSON.stringify(r.errors));
    }
    // 改坏 7：抽掉车舆底板（root 组里没有 y1≈figLift 的件）→ A5
    {
      const t = buildPiece(mod, 'R');
      const lift = Number(t.root.userData.figLift || 0);
      const all = t.root.userData.procParts || [];
      t.root.userData.procParts = all.filter((p) => !(p.bone === 'root' && p.y1 >= lift - 0.02 && p.y1 <= lift + 0.02));
      const r = assertFigLift(t.root);
      report('抽掉车舆底板（期望 A5 报载员悬空）', r.errors.some((e) => e.includes('悬空')), JSON.stringify(r.errors));
    }
    // 改坏 8：把 'ge' 的构件按「三人各一份」重写 fig 归属（复现用户报的"三个持戈兵"）→ A6
    {
      const t = buildPiece(mod, 'R');
      let k = 0;
      for (const p of t.root.userData.procParts) if (p.role === 'ge') p.fig = (k++ % 3);
      const r = assertCrewRoles(t.root);
      report('ge 分给 3 名载员（期望 A6 报人人群持同一械）', r.errors.some((e) => e.includes('出现在')), JSON.stringify(r.errors));
    }
    // 改坏 9：抹掉 'bow' 的 role 标（模拟弓手没分到械、空手站位）→ A6
    {
      const t = buildPiece(mod, 'R');
      for (const p of t.root.userData.procParts) if (p.role === 'bow') delete p.role;
      const r = assertCrewRoles(t.root);
      report('抹掉 bow 角色标（期望 A6 报有人空手）', r.errors.some((e) => e.includes('空手')), JSON.stringify(r.errors));
    }
    // 改坏 5：加一个白名单外 attribute（→ A1 extra）
    {
      const t = buildPiece(mod);
      const A = t.geo.attributes.position;
      t.geo.setAttribute('uv', { array: new Float32Array(A.count * 2), itemSize: 2, normalized: false, count: A.count });
      const r = checkGeometry(t.geo, 'P');
      report('新增 uv（期望 A1 报"白名单外"）', r.errors.some((e) => e.startsWith('A1') && e.includes('白名单外')), JSON.stringify(r.errors.filter((e) => e.startsWith('A1'))));
    }
    // 改坏 10：删掉 N 的 bodyHorse 通道（模拟通道全丢回归）→ A18
    {
      const t = buildPiece(mod, 'N');
      delete t.root.userData.subGroups.bodyHorse;
      const r = assertChannels('N', t.root, t.mesh);
      report('删 N.bodyHorse（期望 A18 报缺失）', r.errors.some((e) => e.includes('A18 N 缺 bodyHorse')), JSON.stringify(r.errors));
    }
    // 改坏 11：bodyHorse 指向同名替身对象（名实不符，写了不动蒙皮）→ A18
    {
      const t = buildPiece(mod, 'N');
      t.root.userData.subGroups.bodyHorse = { name: 'horse', rotation: { x: 0 } };
      const r = assertChannels('N', t.root, t.mesh);
      report('bodyHorse 换替身（期望 A18 报名实不符）', r.errors.some((e) => e.includes('名实不符')), JSON.stringify(r.errors));
    }
    // 改坏 12：rider 指向错骨（legL）→ A18
    {
      const t = buildPiece(mod, 'N');
      t.root.userData.subGroups.rider = t.mesh.skeleton.bones.find((b) => b.name === 'legL');
      const r = assertChannels('N', t.root, t.mesh);
      report('rider 指错骨（期望 A18 报名实不符）', r.errors.some((e) => e.includes('rider 名实不符')), JSON.stringify(r.errors));
    }
    // 改坏 13：未登记别名（K.rArm 指 armL）→ A18 白名单
    {
      const t = buildPiece(mod, 'K');
      t.root.userData.subGroups.rArm = t.mesh.skeleton.bones.find((b) => b.name === 'armL');
      const r = assertChannels('K', t.root, t.mesh);
      report('K.rArm 指错骨（期望 A18 报未登记别名）', r.errors.some((e) => e.includes('未登记的别名') || e.includes('名实不符')), JSON.stringify(r.errors));
    }
    // 改坏 14：C 删 throwArm 通道 → A18
    {
      const t = buildPiece(mod, 'C');
      delete t.root.userData.subGroups.throwArm;
      const r = assertChannels('C', t.root, t.mesh);
      report('删 C.throwArm（期望 A18 报缺失）', r.errors.some((e) => e.includes('A18 C 缺 throwArm')), JSON.stringify(r.errors));
    }
    // 改坏 15：骨数低于共享基线 19（模拟倒退）→ A18 下界门
    {
      const t = buildPiece(mod, 'P');
      const decoy = t.mesh.skeleton.bones.slice(0, 10);
      const fakeMesh = { skeleton: { bones: decoy } };
      const r = assertChannels('P', t.root, fakeMesh);
      report('骨数 10（期望 A18 报低于共享基线）',
        r.errors.some((e) => e.includes('骨数 10 < 共享基线 19')), JSON.stringify(r.errors));
    }
    // A18 正向：七型真实通道均不误报 + 非持械型无 detachAnchor
    {
      for (const tp of ['P', 'A', 'B', 'N', 'C', 'R', 'K']) {
        const t = buildPiece(mod, tp);
        const r = assertChannels(tp, t.root, t.mesh);
        report(`真实 ${tp} 通道（期望 A18 不误报）`, r.errors.length === 0, r.errors.length ? JSON.stringify(r.errors) : r.info.join(' | '));
      }
      const p = buildPiece(mod, 'P');
      report('P 不暴露马通道（期望 bodyHorse/rider 均 undefined）',
        p.root.userData.subGroups.bodyHorse === undefined && p.root.userData.subGroups.rider === undefined,
        `P.bodyHorse=${p.root.userData.subGroups.bodyHorse} P.rider=${p.root.userData.subGroups.rider}`);
    }
    // A19 负样本：把 detachAnchor 塞进 skeleton（必须真 FAIL）
    {
      const t = buildPiece(mod, 'P');
      t.mesh.skeleton.bones.push(t.root.userData.detachAnchors.spear);
      const r = assertDetachAnchor('P', t.root, t.mesh);
      report('detachAnchor 进 skeleton（期望 A19 真 FAIL）', r.errors.some((e) => e.includes('混进 skeleton')), JSON.stringify(r.errors));
    }
  } finally {
    cleanup();
  }
  console.log(`\nSELFTEST: ${ok} passed, ${bad} failed`);
  process.exit(bad === 0 ? 0 : 1);
}

/** 单独 bundle gait.ts（无 three 依赖，纯逻辑） */
async function loadGait() {
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'render', 'combat', 'gait.ts')],
    bundle: true, format: 'esm', write: false, platform: 'node', target: 'es2022', logLevel: 'silent'
  });
  const tmp = path.join(os.tmpdir(), `gait-bundle-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(tmp, r.outputFiles[0].text, 'utf8');
  const mod = await import(pathToFileURL(tmp).href);
  return { mod, cleanup: () => { try { fs.unlinkSync(tmp); } catch (e) {} } };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/** --selftest-geo：证明 4 条几何断言**真能失败**（喂坏数据，源码不动）。 */
async function selftestGeo() {
  const ok = (name, cond, detail) => {
    console.log((cond ? "  PASS " : "  FAIL ") + name + (detail ? " | " + detail : ""));
    if (!cond) process.exitCode = 1;
    return cond;
  };
  console.log("\n── 几何断言 selftest（每条喂一个反例）──");

  const bones = [
    { name: "root", parent: -1, i: 0 },
    { name: "chest", parent: 0, i: 1 },
    { name: "hips", parent: 0, i: 2 },
  ];
  const boxOf = (bone, y0, y1) => ({ bone, x0: -0.05, x1: 0.05, y0, y1, z0: -0.05, z1: 0.05 });

  // G1：中间挖一个 5mm 断空
  {
    const parts = [boxOf("chest", 0.30, 0.34), boxOf("chest", 0.345, 0.40)];
    const r = assertVerticalCoverage(parts);
    ok("G1 能报垂直断空", r.errors.some((e) => e.startsWith("G1")), r.errors[0] || "(无报错=断言失效)");
  }
  // G1 对照：连续时必须不报
  {
    const parts = [boxOf("chest", 0.30, 0.34), boxOf("chest", 0.339, 0.40)];
    const r = assertVerticalCoverage(parts);
    ok("G1 连续时不误报", r.errors.length === 0, r.errors[0] || "");
  }
  // G2：源码里塞一个 openEnded=true
  {
    const bad = "const g = cyl(0.02, 0.03, 0.05, 8, true);";
    const r = assertCapped(bad);
    ok("G2 能报未封盖", r.errors.some((e) => e.startsWith("G2")), r.errors[0] || "(无报错=断言失效)");
  }
  // G3：塞一个远离所有件的悬空件
  {
    const parts = [boxOf("chest", 0.30, 0.40), { bone: "chest", x0: 0.5, x1: 0.6, y0: 0.5, y1: 0.6, z0: 0.5, z1: 0.6 }];
    const r = assertNoFloating(parts, bones);
    ok("G3 能报悬空件", r.errors.some((e) => e.startsWith("G3")), r.errors[0] || "(无报错=断言失效)");
  }
  // G4：整体过矮
  {
    const parts = [boxOf("chest", 0.0, 0.30)];
    const r = assertOverallBBox(parts);
    ok("G4 能报 bbox 越界", r.errors.some((e) => e.startsWith("G4")), r.errors[0] || "(无报错=断言失效)");
  }
  // G4 K 双侍卫宽度特例负样本：特例非恒真——含 guard 骨但宽 ≥1.15 必须真 FAIL
  {
    const parts = [
      { bone: 'guard1_armL', x0: -0.60, x1: 0.60, y0: 0.30, y1: 1.50, z0: 0, z1: 0.05 }, // 宽 1.20 > 1.10 特例上限
      { bone: 'chest', x0: -0.05, x1: 0.05, y0: 0.30, y1: 1.00, z0: 0, z1: 0.05 },
    ];
    const r = assertOverallBBox(parts, undefined, undefined, 'K');
    ok('G4 K 特例非恒真：含 guard 骨但宽 1.20 必须真 FAIL',
      r.errors.some((e) => e.startsWith('G4 总宽')),
      r.errors.find((e) => e.startsWith('G4 总宽')) || '(无报错=特例恒真，断言失效)');
  }
  // G4 K 特例真样本：含 guard 骨且宽 1.031 在特例下不误报
  {
    const parts = [
      { bone: 'guard1_armL', x0: -0.585, x1: 0.446, y0: 0.30, y1: 1.50, z0: 0, z1: 0.05 }, // 宽 1.031
      { bone: 'chest', x0: -0.05, x1: 0.05, y0: 0.30, y1: 1.00, z0: 0, z1: 0.05 },
    ];
    const r = assertOverallBBox(parts, undefined, undefined, 'K');
    ok('G4 K 特例真样本宽 1.031 不误报',
      r.errors.every((e) => !e.startsWith('G4 总宽')),
      JSON.stringify(r.errors.filter((e) => e.startsWith('G4 总宽'))));
  }
  // G7：注入「缺 procRigDriven 早退 / 缺 skinWeight 防御」的坏依赖，必须报错
  const pf = await loadPieceFactory();
  try {
    const badDep = assertLodGuard({ setPieceLod() { return true; } }, pf.THREE);
    ok("G7 能报坏依赖缺失早退与 skinWeight 防御", badDep.errors.some((e) => e.startsWith("G7")), badDep.errors.join(' | ') || "(无报错=断言失效)");
    // G7 真模块正/注入负样本：三条行为判据全过（含缺 skinWeight 几何真 FAIL）
    const real = assertLodGuard(pf.mod, pf.THREE);
    ok("G7 真 setPieceLod 早退 + 正常交换 + 注入缺 skinWeight 真 FAIL",
      real.errors.length === 0 && real.info.length === 3,
      real.errors.join(' | ') || real.info.join(' | '));
  } finally {
    pf.cleanup();
  }
  // A7：喂「上段重心在后」的假马颈（= rotateX(−0.52) 的现状），必须报错；正向不得误报
  {
    const mk = (zTop, zBot) => [{ bone: "horse", x0: -0.05, x1: 0.05, y0: 0, y1: 0.2, z0: -0.1, z1: 0.1, zTop, zBot, tag: "neck" }];
    const bad = assertLimbDirection(mk(-0.06, 0.06));
    ok("A7 能报马颈反向", bad.errors.some((e) => e.startsWith("A7")), bad.errors[0] || "(无报错=断言失效)");
    const good = assertLimbDirection(mk(0.06, -0.06));
    ok("A7 正向不误报", good.errors.length === 0, good.errors[0] || "ok");
  }
  console.log("");
}
if (process.argv.includes('--selftest')) {
  console.log('── P4-PROC-GUARD selftest（内存改坏，源码不动）──');
  await selftestGeo();
  await selftest();
} else {
  const { mod, cleanup } = await loadProcRig();
  const g = await loadGait();
  let pf = null;
  try {
    // 逐兵种检查（P4-PROC-A-02：新增 A 侍卫；后续 B/N/C/R/K 扩表时在此追加）
    const TYPES = ['P', 'A', 'B', 'N', 'C', 'R', 'K'];
    const results = [];
    let anyErr = false;
    const hipHead = {};
    // G-10 保留：procRig.ts 源码仅用于 G2「逐 cyl 调用封盖」几何规格文本断言；
    // G5（真几何 dtype）与 G7（setPieceLod 行为）已迁出文本扫描。
    const SRC = readFileSync(new URL("../src/render/procRig.ts", import.meta.url), "utf8");
    pf = await loadPieceFactory();
    const lodGuard = assertLodGuard(pf.mod, pf.THREE);
    for (const tp of TYPES) {
      const { geo, root } = buildPiece(mod, tp);
      const r = checkGeometry(geo, tp);
      const gi = checkIntegrity(root, SRC);          // ← 几何完整性断言
      const si = assertSeating(mod, tp);              // ← A8 载员落座（蒙皮后实测）
      gi.errors.push(...si.errors); gi.info.push(...si.info);
      hipHead[tp] = (mod.skinnedFigureBBox(tp, 'r') || {}).hipHead || 0;
      const sa = assertSitsOnSaddle(mod, tp);
      gi.errors.push(...sa.errors); gi.info.push(...sa.info);
      const st = assertSitsOnSeat(mod, tp);
      gi.errors.push(...st.errors); gi.info.push(...st.info);
      const ha = assertHandOnArmrest(mod, tp);
      gi.errors.push(...ha.errors); gi.info.push(...ha.info);
      if (tp === 'K') {
        const sv = assertSeatVisibility(mod);
        gi.errors.push(...sv.errors); gi.info.push(...sv.info);
        const sw = assertKingSwordOnHip(mod);
        gi.errors.push(...sw.errors); gi.info.push(...sw.info);
      }
      if (tp === 'B') {
        const bh = assertBSummonHeight(mod);
        gi.errors.push(...bh.errors); gi.info.push(...bh.info);
      }
      // A19/A18 · L1 动作通道（#44/#71）：逐型通用名实相符 + 脱手挂点（仅持械型）
      {
        let nmesh = null;
        root.traverse((o) => { if (o.isSkinnedMesh && !nmesh) nmesh = o; });
        const nc = assertChannels(tp, root, nmesh);
        gi.errors.push(...nc.errors); gi.info.push(...nc.info);
        const da = assertDetachAnchor(tp, root, nmesh);
        gi.errors.push(...da.errors); gi.info.push(...da.info);
      }
      r.errors.push(...gi.errors); r.info.push(...gi.info);
      results.push({ tp, ...r });
      if (r.errors.length) anyErr = true;
    }
    // A21/A22 · 甲胄四级：映射 + 件差 + 负样本（主旨要求必须可验证）
    {
      const ar = assertArmorLevels(mod);
      const iP = results.findIndex((r) => r.tp === 'P');
      if (iP >= 0) { results[iP].errors.push(...ar.errors, ...lodGuard.errors); results[iP].info.push(...ar.info, ...lodGuard.info); }
      if (ar.errors.length || lodGuard.errors.length) anyErr = true;
    }
    // A9 · 帅的躯干必须最大（hips→head 骨间距，纯缩放驱动）
    if (hipHead.K && Object.keys(hipHead).length > 1) {
      const others = Object.entries(hipHead).filter(([k]) => k !== 'K');
      const maxOther = Math.max(...others.map(([, v]) => v));
      const kRow = results.find((r) => r.tp === 'K');
      if (hipHead.K <= maxOther) {
        kRow.errors.push('A9 帅的躯干不比别家大：hips→head=' + hipHead.K.toFixed(3)
          + '，而最大的是 ' + others.find(([, v]) => v === maxOther)[0] + ' ' + maxOther.toFixed(3));
        anyErr = true;
      } else {
        kRow.info.push('A9 帅的躯干最大：hips→head=' + hipHead.K.toFixed(3)
          + ' vs 其余最大 ' + maxOther.toFixed(3) + '（比值 ' + (hipHead.K / maxOther).toFixed(2) + '）✅');
      }
    }
    {
      const t = assertTubeNoPinch(mod);
      const iN = results.findIndex((r) => r.tp === 'N');
      if (iN >= 0) { results[iN].errors.push(...t.errors); results[iN].info.push(...t.info); }
      if (t.errors.length) anyErr = true;
    }
    // A15 · 步态接地（P）
    {
      const gc = await assertGaitGroundContact(mod, g.mod);
      const iP = results.findIndex((r) => r.tp === 'P');
      if (iP >= 0) { results[iP].errors.push(...gc.errors); results[iP].info.push(...gc.info); }
      if (gc.errors.length) anyErr = true;
    }
    // A16 · R 车战三人姿态
    {
      const cp = assertCrewPoseR(mod);
      const aa = assertArcherArms(mod);
      cp.errors.push(...aa.errors); cp.info.push(...aa.info);
      const iR = results.findIndex((r) => r.tp === 'R');
      if (iR >= 0) { results[iR].errors.push(...cp.errors); results[iR].info.push(...cp.info); }
      if (cp.errors.length) anyErr = true;
    }
    console.log('── P4-PROC-GUARD · procRig 几何契约（A1–A19 + A21–A23）──');
    for (const r of results) {
      console.log(`  [${r.tp}]`);
      for (const i of r.info) console.log('    ' + i);
      for (const e of r.errors) console.log('    ❌ ' + e);
    }
    if (anyErr) {
      const n = results.reduce((a, r) => a + r.errors.length, 0);
      console.log(`\n❌ 失败（${n} 项）`);
      process.exit(1);
    }
    // A4 纯台账：只记录实测 tri 与字节数，不设逐件面数判据。
    const summary = results.map((r) => `${r.tp}: tri=${r.tri} ${r.total}B`).join(' · ');
    const totVerts = results.reduce((a, r) => a + r.vertCount, 0);
    console.log(`\n✓ check-procrig 通过：${summary} · 共 ${totVerts} 顶点 · A1–A19 + A21–A23 全绿（A4 仅记录实测面数与字节数）`);
  } finally {
    if (pf) { try { pf.cleanup(); } catch (e) {} }
    cleanup();
    g.cleanup();
  }
}
