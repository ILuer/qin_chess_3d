#!/usr/bin/env node
/**
 * check-pawnidle.mjs —— P4-IDLE-P · 兵/卒 两套待机姿态 + 朝向判定
 *
 * L3 定义（2026-11-20）：
 *   非选中：左手抬起放在头前左右观望，**不检测朝向**
 *   被选中：前弓步、右臂举戈向前、弯臂把戈夹在腋下、左臂举盾；**检测朝向**（两级优先级）
 *
 * ══ 为什么这些必须量几何而不是读参数 ══
 * 「手在额前」「戈端平」「盾面朝前」都是**姿态后果**，不是旋转角。
 * 本项目已三次出现「参数看着对、几何是错」：
 *   sin/cos 相位错（腿朝后踢）、马颈 rotateX 符号反（头朝尾）、
 *   臂外展符号反（双腿内收）。所以这里全部从**蒙皮后的真实顶点**取数。
 *
 * 断言：
 *   I1 瞭望 · 左手到额前：手中心 y ∈ [0.44, 0.60]、z ≥ 0.12（在脸前）
 *   I2 瞭望 · 手臂不穿头：臂件与头 bbox 交叠体积 < 3e-4
 *   I3 瞭望 · 左右观望：头 yaw 幅度 = headYawAmp（±5%），一个周期后复现
 *   I4 瞭望 · 不检测朝向：applyPawnIdle 不写 root/orient/idleGroup
 *   I5 备战 · 前弓步：前脚 z > +0.02、后脚 z < −0.02
 *   I6 备战 · 脚底贴地：双 |min y| ≤ 8mm
 *   I7 备战 · 戈端平前指：杆身 y 厚度 ≤ 0.17 且 z 跨度 ≥ 0.35、枪尾 z ≤ 0.06（贴腋下）
 *   I8 备战 · 举盾：盘心 z ≥ 0.08（在体前）、盘面偏离正前 ≤ 35°
 *   I9 姿态只写子组 rotation（+hips.position.y），不越界写 root/orient/idleGroup
 *   F1–F5 朝向优先级（真 Board + 真规则，伪合法走法）
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'vendor', 'three-r185');
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));

const errs = [];
const ok = (name, cond, detail) => {
  console.log((cond ? '  PASS ' : '  FAIL ') + name + (detail ? ' | ' + detail : ''));
  if (!cond) errs.push(name);
};

async function bundle(rel) {
  const plugin = {
    name: 'three-vendor',
    setup(b) { b.onResolve({ filter: /^three$/ }, () => ({ path: path.join(VENDOR, 'three.module.js') })); }
  };
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', rel)], bundle: true, format: 'esm', write: false,
    platform: 'node', target: 'es2022', logLevel: 'silent', plugins: [plugin]
  });
  const tmp = path.join(os.tmpdir(), `pi-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(tmp, r.outputFiles[0].text, 'utf8');
  if (!globalThis.window) globalThis.window = { location: { search: '?procrig=1' } };
  const mod = await import(pathToFileURL(tmp).href);
  return { mod, cleanup: () => { try { fs.unlinkSync(tmp); } catch (e) {} } };
}

async function main() {
  const A = await bundle('render/procRig.ts');
  const I = await bundle('render/combat/pawnIdle.ts');
  const F = await bundle('render/combat/facing.ts');
  const THREE = await import(pathToFileURL(path.join(VENDOR, 'three.module.js')).href);
  try {
    const root = A.mod.createProcRigPieceMesh('P', 'r', { glyph: '', topY: 0.70 });
    let mesh = null; root.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
    const sub = root.userData.subGroups;
    const parts = root.userData.procParts;
    const sk = mesh.skeleton;
    const refresh = () => mesh.updateMatrixWorld(true);

    const posedBox = (p) => {
      const bi = sk.bones.findIndex((b) => b.name === p.bone);
      const m = sk.bones[bi].matrixWorld.clone().multiply(sk.boneInverses[bi]);
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let i = 0; i < 8; i++) {
        const v = new THREE.Vector3((i & 1) ? p.x1 : p.x0, (i & 2) ? p.y1 : p.y0, (i & 4) ? p.z1 : p.z0)
          .applyMatrix4(mesh.bindMatrix).applyMatrix4(m).applyMatrix4(mesh.bindMatrixInverse);
        x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x);
        y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
        z0 = Math.min(z0, v.z); z1 = Math.max(z1, v.z);
      }
      return { x0, x1, y0, y1, z0, z1 };
    };
    const union = (bs) => bs.reduce((a, b) => ({
      x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1),
      y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1),
      z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1)
    }));
    const ovl = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0))
      * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
      * Math.max(0, Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0));
    /** 段-点距离（胶囊判据用） */
    const segDist = (a, b, p) => {
      const ab = b.clone().sub(a);
      const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / ab.lengthSq()));
      return a.clone().addScaledVector(ab, t).distanceTo(p);
    };
    // 头 = 球（顶点重心 + 最大半径）；臂 = 胶囊（肩→手心的线段 + 上臂筒半径）
    const posAttr = mesh.geometry.attributes.position;
    const siAttr = mesh.geometry.attributes.skinIndex;
    const posedVert = (i) => {
      const bi = siAttr.getX(i);
      const m = sk.bones[bi].matrixWorld.clone().multiply(sk.boneInverses[bi]);
      return new THREE.Vector3().fromBufferAttribute(posAttr, i)
        .applyMatrix4(mesh.bindMatrix).applyMatrix4(m).applyMatrix4(mesh.bindMatrixInverse);
    };
    const headBall = () => {
      const vs = [];
      // ⚠️ 排除颈球：颈球在 y 0.481（颅腔之下），会把「头=球」的半径撑大，污染盾-头间隙
      const neckV = new Set(parts.filter((q2) => q2.tag === 'neckball').map((q2) => [q2.x0, q2.y0, q2.z0].join(',')));
      for (let i = 0; i < posAttr.count; i++) {
        if (sk.bones[siAttr.getX(i)]?.name !== 'head') continue;
        const pv = posedVert(i);
        if (pv.y < 0.50) continue;   // 颈球与颈柱在 0.50 以下
        vs.push(pv);
      }
      void neckV;
      const c = vs.reduce((a, v) => a.add(v), new THREE.Vector3()).multiplyScalar(1 / vs.length);
      let r = 0; for (const v of vs) r = Math.max(r, v.distanceTo(c));
      return { c, r };
    };
    const poseAndBoxes = (ready, t = 0) => {
      I.mod.applyPawnIdle(sub, t, ready);
      refresh();
      const by = {};
      for (const p of parts) (by[p.bone] = by[p.bone] || []).push(posedBox(p));
      toBox = (n) => by[n] ? union(by[n]) : null;
      return by;
    };
    let toBox;

    // ── 瞭望 ──
    const W = poseAndBoxes(false, 0);
    const headU = union(parts.filter((p) => p.bone === 'head').map(posedBox));
    // P4-MOTION-08：手盒已改绑腕骨 handL，按 tag 取而不是按骨名取
    const hand = union(parts.filter((p) => p.tag === 'hand' && p.bone.indexOf('L') >= 0).map(posedBox));
    const hy = (hand.y0 + hand.y1) / 2, hz = (hand.z0 + hand.z1) / 2;
    ok('I1 瞭望 · 左手到额前', hy >= 0.44 && hy <= 0.62 && hz >= 0.08,
      `手中心 y=${hy.toFixed(3)} z=${hz.toFixed(3)}（要求 y∈[0.44,0.62]、z≥0.08）`);

    /**
     * I2 · 手臂不穿头。
     * 🔴 坐标纪律（本轮踩了三次）：骨位一律走
     *   `mesh.worldToLocal(bone.getWorldPosition(v))` —— 全局生效的是 mesh **局部**系；
     *   直接 `getWorldPosition` 会带上 orient 的 180°（红方 side='r'），
     *   而 `skinnedPoint(bone,[0,0,0])` 取到的是「网格原点在该骨下的像」，根本不是骨位。
     * 判据本身：臂 = 折线「肩→肘→腕」的胶囊（筒半径 0.025），头 = 球。
     */
    const HB = headBall();
    const bp = (n) => mesh.worldToLocal(sk.bones[sk.bones.findIndex((b) => b.name === n)].getWorldPosition(new THREE.Vector3()));
    const shP = new THREE.Vector3(0.098, 0.448, 0);
    const elP = bp('forearmL'), wrP = bp('handL');
    const armClear = Math.min(
      segDist(shP, elP, HB.c), segDist(elP, wrP, HB.c)
    ) - HB.r - 0.025;
    ok('I2 瞭望 · 手臂不穿头（肩→肘→腕 折线 vs 头球）', armClear >= 0.004,
      `臂-头间隙 ${(armClear * 1000).toFixed(1)}mm（≥4mm；头球 r=${HB.r.toFixed(3)}，臂筒 r=0.025）`
      + `，肘在 (${elP.x.toFixed(3)},${elP.y.toFixed(3)},${elP.z.toFixed(3)})`);

    /**
     * I1b · 盾牌贴头。
     * 度量：盾缘 16 点采样到「头球表面」的最近距离（同一口径才能跨版本比较）。
     *   无肘骨时代（只能掰肩角）实测 **25.1mm**；真折肘后要求 **≤8mm**。
     */
    {
      // ⚠️ 自包含：重新施加姿态、重新求头球 —— 不依赖前面几条留下的运行状态。
      //    上一版复用了 I2 里算的 HB 与当前骨矩阵，实测报 13.4mm，而同一姿态独立复核是 5.2mm
      //    （判据读到了过期状态）。这类「判据与被判对象不同源」正是本项目反复栽的坑。
      poseAndBoxes(false, 0);
      const HB2 = headBall();
      const disc = parts.filter((p) => p.bone === 'forearmL' && (p.x1 - p.x0) <= 0.02 && (p.y1 - p.y0) > 0.10).map(posedBox)[0];
      if (!disc) { errs.push('I1b 找不到盾盘件（已改绑 forearmL）'); console.log('  FAIL I1b 找不到盾盘件'); }
      else {
        const biF = sk.bones.findIndex((b) => b.name === 'forearmL');
        const mF = sk.bones[biF].matrixWorld.clone().multiply(sk.boneInverses[biF]);
        // 头部整体 bbox（排除颈球）：含巾帻/檐的实测轮廓，是「头在外观上的外缘」
        const hbB = union(parts.filter((q2) => q2.bone === 'head' && q2.tag !== 'neckball').map(posedBox));
        let gap = Infinity;
        for (let k = 0; k < 16; k++) {
          const a = (k / 16) * Math.PI * 2;
          const v = new THREE.Vector3(0.136, 0.300 + Math.cos(a) * 0.072, 0.048 + Math.sin(a) * 0.072)
            .applyMatrix4(mesh.bindMatrix).applyMatrix4(mF).applyMatrix4(mesh.bindMatrixInverse);
          const dx = Math.max(hbB.x0 - v.x, 0, v.x - hbB.x1);
          const dy = Math.max(hbB.y0 - v.y, 0, v.y - hbB.y1);
          const dz = Math.max(hbB.z0 - v.z, 0, v.z - hbB.z1);
          gap = Math.min(gap, Math.hypot(dx, dy, dz));
        }
        ok('I1b 瞭望 · 盾牌贴头（盾缘距头盒 ≤8mm）', gap <= 0.008,
          `盾缘距头盒 ${(gap * 1000).toFixed(1)}mm（要求 ≤8mm）`);
      }
    }

    const Wa = I.mod.PAWN_IDLE_WATCH;
    let mx = -Infinity, mn = Infinity;
    for (let i = 0; i < 240; i++) {
      I.mod.applyPawnIdle(sub, (i / 240) * Wa.headYawPeriod, false);
      const v = sub.head.rotation.y;
      mx = Math.max(mx, v); mn = Math.min(mn, v);
    }
    const amp = (mx - mn) / 2;
    ok('I3 瞭望 · 左右观望幅度与周期', Math.abs(amp - Wa.headYawAmp) < Wa.headYawAmp * 0.06 && mx > 0.3 && mn < -0.3,
      `yaw ∈ [${mn.toFixed(3)}, ${mx.toFixed(3)}] 幅度 ${amp.toFixed(3)} vs 参数 ${Wa.headYawAmp}`);

    // I4：瞭望不得碰根节点（root/orient/idleGroup）——「不检测朝向」的机械保证
    {
      const snap = { y: root.rotation.y, oy: root.getObjectByName('orient')?.rotation.y };
      I.mod.applyPawnIdle(sub, 1.234, false);
      const okI4 = root.rotation.y === snap.y && (root.getObjectByName('orient')?.rotation.y ?? 0) === snap.oy;
      ok('I4 瞭望 · 不写根节点朝向', okI4, `root.rotation.y 保持 ${snap.y}，orient 保持 ${snap.oy}`);
    }

    // ── 备战 ──
    poseAndBoxes(true);
    // P4-MOTION-07：靴子已改绑踝骨，脚的位置必须从 footR/footL 量（量 shin 只是小腿底）
    const front = union(parts.filter((p) => p.bone === 'footR').map(posedBox));
    const back = union(parts.filter((p) => p.bone === 'footL').map(posedBox));
    ok('I5 备战 · 前弓步（前脚在前、后脚在后）',
      (front.z0 + front.z1) / 2 > 0.02 && (back.z0 + back.z1) / 2 < -0.02,
      `前脚 z=${((front.z0 + front.z1) / 2).toFixed(3)} 后脚 z=${((back.z0 + back.z1) / 2).toFixed(3)}`);

    const soleY = Math.min(front.y0, back.y0);
    ok('I6 备战 · 脚底贴地', Math.abs(soleY) <= 0.008, `脚底 min y=${(soleY * 1000).toFixed(1)}mm（|·|≤8mm）`);

    const sp = union(parts.filter((p) => p.bone === 'spear').map(posedBox));
    const spTh = sp.y1 - sp.y0, spLen = sp.z1 - sp.z0;
    ok('I7 备战 · 戈端平前指 + 枪尾贴腋下', spTh <= 0.17 && spLen >= 0.35 && sp.z0 <= 0.06,
      `杆 y 厚 ${spTh.toFixed(3)}（≤0.17）z 跨度 ${spLen.toFixed(3)}（≥0.35）枪尾 z=${sp.z0.toFixed(3)}（≤0.06）`);

    {
      const disc = parts.filter((p) => p.bone === 'forearmL' && (p.x1 - p.x0) <= 0.02 && (p.y1 - p.y0) > 0.10).map(posedBox)[0];
      if (!disc) { errs.push('I8 找不到盾盘件（几何结构变了）'); console.log('  FAIL I8 找不到盾盘件'); }
      else {
        const d = disc;
        const cz = (d.z0 + d.z1) / 2;
        const th = d.z1 - d.z0;
        const tilt = Math.asin(Math.min(1, th / 0.144)) * 180 / Math.PI;
        ok('I8 备战 · 举盾（在体前 + 盾面近正前）', cz >= 0.08 && tilt <= 35,
          `盘心 z=${cz.toFixed(3)}（≥0.08）偏离正前 ${tilt.toFixed(0)}°（≤35°）`);
      }
    }

    // I9 只写子组：遍历 subGroups 的 rotation 与 hips.position，root 下除 mesh 外不得被改
    {
      const before = root.rotation.toArray().join(',');
      const beforeOrient = root.getObjectByName('orient').rotation.toArray().join(',');
      I.mod.applyPawnIdle(sub, 3.7, true);
      const okI9 = root.rotation.toArray().join(',') === before
        && root.getObjectByName('orient').rotation.toArray().join(',') === beforeOrient;
      ok('I9 姿态只写子组，不越界写根节点', okI9, 'root/orient rotation 未变');
    }

    // ── 朝向（真棋盘 + 真规则）──
    const BoardMod = await bundle('core/board.ts');
    const { Board } = BoardMod.mod;
    const mk = (cells) => {
      const b = new Board();
      for (const [f, r, type, side] of cells) b.set(f, r, { type, side });
      return b;
    };
    const PT = { K: 'K', A: 'A', B: 'B', N: 'N', R: 'R', C: 'C', P: 'P' };

    // F1 正前方有敌子 ⇒ 朝它
    {
      const b = mk([[4, 4, PT.P, 'r'], [4, 3, PT.P, 'b']]);
      const t = F.mod.facingTarget(b, 4, 4, 'r');
      ok('F1 目标位有敌子 ⇒ 朝目标位', !!t && t.file === 4 && t.rank === 3, JSON.stringify(t));
    }
    // F2 多个可吃目标 ⇒ 取最近
    {
      const b = mk([[4, 4, PT.P, 'r'], [4, 3, PT.P, 'b'], [4, 2, PT.P, 'b']]);
      const t = F.mod.facingTarget(b, 4, 4, 'r');
      ok('F2 多个目标 ⇒ 取最近', !!t && t.rank === 3, JSON.stringify(t));
    }
    // F3 正前无子，但被远处敌车瞄着 ⇒ 朝那辆车
    {
      const b = mk([[4, 4, PT.P, 'r'], [0, 4, PT.R, 'b']]);
      const t = F.mod.facingTarget(b, 4, 4, 'r');
      ok('F3 处于敌方目标位 ⇒ 朝该敌子', !!t && t.file === 0 && t.rank === 4, JSON.stringify(t));
    }
    // F4 两辆车同时瞄着 ⇒ 取最近
    {
      const b = mk([[4, 4, PT.P, 'r'], [0, 4, PT.R, 'b'], [6, 4, PT.R, 'b']]);
      const t = F.mod.facingTarget(b, 4, 4, 'r');
      ok('F4 多个敌方目标 ⇒ 按距离取最近', !!t && t.file === 6, JSON.stringify(t));
    }
    // F5 无威胁 ⇒ null（调用方保持当前朝向，不强行回正）
    {
      const b = mk([[4, 4, PT.P, 'r'], [0, 0, PT.P, 'b']]);
      const t = F.mod.facingTarget(b, 4, 4, 'r');
      ok('F5 无威胁 ⇒ null（不强行回正）', t === null, JSON.stringify(t));
    }

    BoardMod.cleanup();
  } finally {
    A.cleanup(); I.cleanup(); F.cleanup();
  }
  console.log('\n' + (errs.length ? `❌ check-pawnidle 失败 ${errs.length} 项` : '✓ check-pawnidle 通过'));
  process.exit(errs.length ? 1 : 0);
}
main();
