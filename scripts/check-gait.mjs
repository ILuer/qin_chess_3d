// check-gait.mjs —— P4-MOTION-01 · P 步态的判据
//
// 核心性质（任一条失效，步态就会「打滑 / 抽搐 / 膝盖弯错期」）：
//   G-A 相位由**距离**驱动：steps == dist / stride（与时间、帧率无关）
//   G-B 两腿严格反相：thighL == −thighR
//   G-C 膝只在**摆动期**屈：支撑期(φ∈0..0.5) shin==0，摆动期(0.5..1) shin>0
//   G-D 余弦相位：φ=0 是**前极值**（脚跟着地）—— 不是零
//   G-E 连续：dist 微增时角度不跳变（相邻 2mm 采样的最大差 < 0.06 rad）
//   G-F 淡入淡出：k=0 时六通道 + 髋位全部回中立位（起步/收步不弹跳）
//   G-G 髋随步下沉：|drop| ≤ bobL，且 φ=0/0.5 最深、φ=0.25/0.75 为 0
//
// 🔴 为什么用**假骨对象**跑真实 applyPawnGait，而不是只侧 pure 函数 pawnGaitSample：
//   上一版就是这么写的，结果 pawnGaitSample 与 writeLeg 各自用 sin/cos，
//   探针与实机不同源 —— 判据全绿、画面还是「只迈一条腿」。
//   现在两条判据都打在同一份写入逻辑上。
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));

/** 假骨：只需要 rotation{x,y,z} / position{y}，与 three.Bone 被读写的字段一致 */
function fakeBone() { return { rotation: { x: 0, y: 0, z: 0 }, position: { x: 0, y: 0, z: 0 } }; }
function fakeSub(hipsBaseY = 0.3) {
  const s = {
    legL: fakeBone(), legR: fakeBone(), shinL: fakeBone(), shinR: fakeBone(),
    footL: fakeBone(), footR: fakeBone(), forearmL: fakeBone(), forearmR: fakeBone(),
    armL: fakeBone(), armR: fakeBone(), spear: fakeBone(), head: fakeBone(), body: fakeBone(),
    hips: fakeBone(), hipsBaseY
  };
  s.hips.position.y = hipsBaseY;
  return s;
}

async function main() {
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'render', 'combat', 'gait.ts')],
    bundle: true, format: 'esm', write: false, platform: 'node', target: 'es2022', logLevel: 'silent'
  });
  const tmp = path.join(os.tmpdir(), `gait-${process.pid}.mjs`);
  fs.writeFileSync(tmp, r.outputFiles[0].text, 'utf8');
  const mod = await import(pathToFileURL(tmp).href);

  const errs = [];
  const ok = (name, cond, detail) => {
    console.log((cond ? '  PASS ' : '  FAIL ') + name + (detail ? ' | ' + detail : ''));
    if (!cond) errs.push(name);
  };
  const G = mod.PAWN_GAIT;
  const S = G.stride;
  const apply = mod.applyPawnGait;

  /** 在 dist 处跑一次真实写入，返回全部通道 */
  const at = (dist, k) => {
    const s = fakeSub();
    apply(s, dist, k == null ? {} : { k });
    return {
      thighL: s.legL.rotation.x, thighR: s.legR.rotation.x,
      shinL: s.shinL.rotation.x, shinR: s.shinR.rotation.x,
      armL: s.armL.rotation.x, armR: s.armR.rotation.x,
      bodyX: s.body.rotation.x, bodyY: s.body.rotation.y,
      armLY: s.armL.rotation.y, spear: s.spear.rotation.x, headX: s.head.rotation.x,
      hipDrop: 0.3 - s.hips.position.y
    };
  };

  // G-A 距离驱动：同距离 ⇒ 同姿态；整 3 步后相位复现
  {
    const a = at(S * 0.5), b = at(S * 0.5), c = at(S * 3.5);
    ok('G-A 相位 = 距离/步幅（同距离同姿态、三步后回到同相位）',
      Math.abs(a.thighL - b.thighL) < 1e-9 && Math.abs(a.thighL - c.thighL) < 1e-9,
      `0.5步 ${a.thighL.toFixed(4)} / 3.5步 ${c.thighL.toFixed(4)}`);
  }
  // G-B 反相
  {
    let worst = 0;
    for (let i = 0; i <= 40; i++) {
      const s = at((i / 40) * S * 2);
      worst = Math.max(worst, Math.abs(s.thighL + s.thighR));
    }
    ok('G-B 两腿大腿严格反相（thighL = −thighR）', worst < 1e-9, `最大偏差 ${worst.toExponential(2)}`);
  }
  // G-C 膝只在摆动期屈
  {
    let badSupport = 0, badSwing = 0, supportN = 0, swingN = 0;
    for (let i = 0; i < 200; i++) {
      const ph = i / 200;
      const s = at(ph * S);
      // φ=0.5 与 φ=1 处 sin=0 ⇒ 膝=0，这是正确的边界，两侧各留 1 个采样
      if (ph < 0.495) { supportN++; if (s.shinL > 1e-9) badSupport++; }
      else if (ph > 0.505 && ph < 0.995) { swingN++; if (s.shinL <= 1e-9) badSwing++; }
    }
    ok('G-C 支撑期膝伸直、摆动期膝屈', badSupport === 0 && badSwing === 0,
      `支撑期异常 ${badSupport}/${supportN}，摆动期异常 ${badSwing}/${swingN}`);
  }
  // G-D 余弦相位：φ=0 是前极值
  {
    const s0 = at(0), s25 = at(S * 0.25), s50 = at(S * 0.5);
    // 负 = 向前（本工程约定）。φ=0 必须是最前，φ=0.5 必须是最后，φ=0.25 必须竖直
    ok('G-D cos 相位：φ=0 前极值 / 0.25 竖直 / 0.5 后极值',
      s0.thighL < -G.thighAmp * 0.99 && Math.abs(s25.thighL) < 1e-6 && s50.thighL > G.thighAmp * 0.99,
      `φ0 ${s0.thighL.toFixed(3)} / φ.25 ${s25.thighL.toFixed(6)} / φ.5 ${s50.thighL.toFixed(3)}`);
  }
  // G-E 连续性
  {
    let jump = 0;
    for (let i = 1; i < 1000; i++) {
      const a = at((i - 1) * 0.002), b = at(i * 0.002);
      jump = Math.max(jump, Math.abs(b.thighL - a.thighL), Math.abs(b.shinL - a.shinL));
    }
    ok('G-E 连续（每 2mm 的角度跳变 < 0.06 rad）', jump < 0.06, `最大跳变 ${jump.toFixed(4)} rad`);
  }
  // G-F 淡入淡出：k=0 ⇒ 回中立位（含髋位）
  {
    const s = at(S * 0.37, 0);
    const allZero = Math.abs(s.thighL) < 1e-12 && Math.abs(s.thighR) < 1e-12 &&
      Math.abs(s.shinL) < 1e-12 && Math.abs(s.shinR) < 1e-12 &&
      Math.abs(s.armL) < 1e-12 && Math.abs(s.armR) < 1e-12 && Math.abs(s.armLY) < 1e-12 &&
      Math.abs(s.spear) < 1e-12 && Math.abs(s.headX) < 1e-12 &&
      Math.abs(s.bodyX) < 1e-12 && Math.abs(s.bodyY) < 1e-12 && Math.abs(s.hipDrop) < 1e-12;
    ok('G-F k=0 回中立位（9 通道 + 髋位）', allZero,
      `thighL ${s.thighL.toExponential(2)} armLY ${s.armLY.toExponential(2)} spear ${s.spear.toExponential(2)} hipDrop ${s.hipDrop.toExponential(2)}`);
  }
  // G-G 髋随步下沉
  {
    const s0 = at(0), s25 = at(S * 0.25), s50 = at(S * 0.5);
    const maxDrop = G.bobL * (1 - Math.cos(G.thighAmp));
    ok('G-G 髋下沉：φ=0/0.5 最深、φ=0.25 为 0、幅度 = bobL·(1−cos amp)',
      Math.abs(s0.hipDrop - maxDrop) < 1e-9 && Math.abs(s50.hipDrop - maxDrop) < 1e-9 &&
      Math.abs(s25.hipDrop) < 1e-9 && s0.hipDrop > 0,
      `φ0 ${(s0.hipDrop * 1000).toFixed(2)}mm / φ.25 ${(s25.hipDrop * 1000).toFixed(4)}mm / 理论 ${(maxDrop * 1000).toFixed(2)}mm`);
  }

  // G-H 步频不得超过人眼可辨上限（这是「腿根本不动」的真因）
  // 🔴 2026-12-08 A 方案：阈值由「旧基准总长 × P 档系数」派生，不照抄新总长数字。
  {
    const B = mod.PAWN_MOVE_BEATS;
    const sum = (b) => b.M0 + b.M1 + b.M2 + b.M3 + b.M4 + b.M5;
    const tot = sum(B);
    const expected = sum(mod.MOVE_BEATS_BASE.P) * mod.PACING_MUL[mod.PACING_TIER.P];
    const rows = [1, 2].map((cells) => {
      const total = cells * 1.0;                       // GRID = 1.0 世界单位/格
      const st = mod.quantizeStride(total);
      const cycles = total / st;
      return { cells, cycles, st, hz: cycles / B.M2 };
    });
    const worst = Math.max(...rows.map((r) => r.hz));
    ok('G-H 步频 ≤ 8 Hz（否则时间混叠 ⇒ 画面上腿不动）',
      worst <= 8 && Math.abs(tot - expected) < 1e-9,
      rows.map((r) => `${r.cells}格 ${r.cycles.toFixed(2)}周期/${B.M2}s = ${r.hz.toFixed(1)}Hz`).join('，')
      + `；兵/卒 移动总时长 ${tot.toFixed(3)}s（基准 ×${mod.PACING_MUL[mod.PACING_TIER.P]} = ${expected.toFixed(3)}s）`);
  }
  // G-I 步幅量化成整数周期（收势相位回到着地，不会一脚前一脚后卡住）
  {
    let bad = 0;
    const det = [];
    for (const total of [1.0, 2.0, 0.5, 1.73]) {
      const st = mod.quantizeStride(total);
      const c = total / st;
      if (Math.abs(c - Math.round(c)) > 1e-9) { bad++; det.push(`${total}→${c}`); }
    }
    ok('G-I 步幅量化为整数周期', bad === 0, bad ? det.join(' ') : '1.0/2.0/0.5/1.73 格距均为整数周期');
  }

  fs.unlinkSync(tmp);
  console.log('\n' + (errs.length ? `❌ check-gait 失败 ${errs.length} 项` : '✓ check-gait 通过'));
  process.exit(errs.length ? 1 : 0);
}
main();
