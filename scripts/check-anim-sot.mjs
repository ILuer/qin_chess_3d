#!/usr/bin/env node
/**
 * check-anim-sot.mjs —— 演出常量单一真源 + 源码内门禁引用完整性（T-02，纯 Node / 零 three）
 *
 * 背景（2026-12-27 基线）：
 *   - `core/constants.ts` 曾保留整套旧节拍表（MOVE_BEAT/MOVE_CRUISE/CAPTURE_BEAT/HITSTOP/
 *     TENSION_TIMESCALE），无人 import 且值与现行 `CombatConstants.ts` 不一致 → 调参陷阱。
 *   - 源码注释引用过 4 个不存在的门禁脚本（check-pacing/check-advisor/check-anim-arch/check-facing）。
 *
 * 断言：
 *   A) 同一演出常量只允许一处定义：
 *        MOVE_BEAT / MOVE_CRUISE / CAPTURE_BEAT / HITSTOP → 仅 src/render/combat/CombatConstants.ts
 *        TENSION_TIMESCALE / TENSION_HITSTOP_MUL → 必须不存在（D3=A 删除张力系统）
 *   B) src 中出现的 `check-*.mjs` 引用必须存在于 scripts/（阶段 2 / T-27 已清 main.ts 历史 4 处，白名单归零）。
 *
 * 负样本（内存伪源码，不写盘）：重复导出 / 删除后的张力常量复现 / 任意文件悬空引用（含 main.ts）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const SCRIPTS = path.join(ROOT, 'scripts');

/** 期望：名称 → 唯一允许导出它的文件（null = 必须不存在） */
const EXPECT = {
  MOVE_BEAT: 'src/render/combat/CombatConstants.ts',
  MOVE_CRUISE: 'src/render/combat/CombatConstants.ts',
  CAPTURE_BEAT: 'src/render/combat/CombatConstants.ts',
  HITSTOP: 'src/render/combat/CombatConstants.ts',
  TENSION_TIMESCALE: null,
  TENSION_HITSTOP_MUL: null,
  // AN-12《物理标尺》：现行节拍/速度/位移/镜头参数逐项锚定唯一定义点（同名常量禁止第二处定义）
  MOVE_TOTAL: 'src/render/combat/CombatConstants.ts',
  CAPTURE_TOTAL: 'src/render/combat/CombatConstants.ts',
  SUMMON_S1: 'src/render/combat/CombatConstants.ts',
  A4_COLLAPSE: 'src/render/combat/CombatConstants.ts',
  HITSTOP_RAMP: 'src/render/combat/CombatConstants.ts',
  VFX_INTERVAL: 'src/render/combat/CombatConstants.ts',
  AI_SPEED_MUL: 'src/render/combat/CombatConstants.ts',
  PACING_MUL: 'src/render/combat/gait.ts',
  PAWN_GAIT: 'src/render/combat/gait.ts',
  CAMERA_BEAT_DUR: 'src/render/combat/summonCamera.ts',
  MAX_PUSH: 'src/render/combat/summonCamera.ts',
  ROUT_TIMING: 'src/render/combat/routSequence.ts',
  FOLD_TIMING: 'src/render/boardFold.ts',
  FOLLOW_CONFIG: 'src/render/followCamera.ts',
  // B7b：视角预设真源随相机职责迁至 cameraRig.ts；scene.ts 仅保兼容再导出
  VIEW_PRESETS: 'src/render/cameraRig.ts'
};
/** 兼容再导出唯一豁免：scene.ts 从 cameraRig.ts 再导出 VIEW_PRESETS（外部 import 路径零改动） */
const REEXPORT_COMPAT = /export\s*\{\s*VIEW_PRESETS\s*\}\s*from\s*'\.\/cameraRig\.ts';/;
const REEXPORT_COMPAT_REL = 'src/render/scene.ts';

/** 白名单已清空（T-27）：src 下任何悬空门禁引用一律判失败，不得再新增白名单 */
const GATE_REF_ALLOWLIST = Object.freeze({});

const posix = (p) => p.split(path.sep).join('/');

function walk(dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(p));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

function readSources() {
  return walk(SRC).map((abs) => ({
    rel: posix(path.relative(ROOT, abs)),
    text: fs.readFileSync(abs, 'utf8')
  }));
}

/** 某文件是否导出了给定名字（声明导出 或 export { … name … }） */
function exportsName(text, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reDef = new RegExp(`^\\s*export\\s+(?:declare\\s+)?(?:const|let|var|function|class|interface|type|enum)\\s+${esc}\\b`, 'm');
  if (reDef.test(text)) return true;
  const reList = new RegExp(`^\\s*export\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}`, 'm');
  return reList.test(text);
}

/**
 * 纯分析：输入 [{rel,text}] → 违规清单（不读盘，便于负样本测试）
 * @param {Array<{rel:string,text:string}>} files
 * @param {(name:string)=>boolean} gateExists
 */
function analyze(files, gateExists) {
  const exportViolations = [];
  for (const [name, expected] of Object.entries(EXPECT)) {
    const hits = files.filter((f) => exportsName(f.text, name) &&
      !(name === 'VIEW_PRESETS' && f.rel === REEXPORT_COMPAT_REL && REEXPORT_COMPAT.test(f.text))
    ).map((f) => f.rel);
    if (expected === null) {
      if (hits.length) exportViolations.push(`${name} 应已删除（D3=A），但仍在：${hits.join(', ')}`);
    } else if (hits.length !== 1 || hits[0] !== expected) {
      exportViolations.push(`${name} 应仅在 ${expected} 定义，实际：${hits.length ? hits.join(', ') : '(无)'}`);
    }
  }

  const gateRefViolations = [];
  const allowedGateRefs = [];
  for (const f of files) {
    const refs = [...new Set([...f.text.matchAll(/check-[a-z0-9-]+\.mjs/g)].map((m) => m[0]))].sort();
    for (const ref of refs) {
      if (gateExists(ref)) continue;
      if (GATE_REF_ALLOWLIST[f.rel]) allowedGateRefs.push(`${f.rel} → ${ref}（白名单：${GATE_REF_ALLOWLIST[f.rel]}）`);
      else gateRefViolations.push(`${f.rel} 引用了不存在的门禁脚本：${ref}`);
    }
  }
  return { exportViolations, gateRefViolations, allowedGateRefs };
}

// ── 真实仓库检查 ─────────────────────────────────────────────
const real = readSources();
const gateExists = (name) => fs.existsSync(path.join(SCRIPTS, name));
const result = analyze(real, gateExists);

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

console.log('── 演出常量单一真源 + 门禁引用完整性（T-02） ──');

ok('A · 演出常量各仅一处定义（节拍表只在 CombatConstants；张力常量已删；VIEW_PRESETS 真源在 cameraRig 且 scene 保兼容再导出）', () => {
  assert.deepEqual(result.exportViolations, []);
  const scene = real.find((f) => f.rel === REEXPORT_COMPAT_REL);
  assert.ok(scene && REEXPORT_COMPAT.test(scene.text), 'VIEW_PRESETS 仍须由 scene.ts 再导出以保外部 import 兼容');
});

ok('B · src 内 check-*.mjs 引用无悬空（零白名单）', () => {
  assert.deepEqual(result.gateRefViolations, []);
  assert.deepEqual(result.allowedGateRefs, []);
});

ok('白名单保持为空（不得恢复历史悬空引用豁免）', () => {
  assert.deepEqual(Object.keys(GATE_REF_ALLOWLIST), []);
});

// ── 负样本（内存伪源码） ─────────────────────────────────────
const fakeExists = (name) => name === 'check-piece-contract.mjs';

ok('负样本：同一常量出现在两处必须被拒', () => {
  const fake = [
    { rel: 'src/a.ts', text: "export const MOVE_BEAT = {};\n" },
    { rel: 'src/b.ts', text: "export const MOVE_BEAT = {};\n" }
  ];
  const r = analyze(fake, fakeExists);
  assert.ok(r.exportViolations.some((v) => v.includes('MOVE_BEAT')));
});

ok('负样本：张力常量重新出现在任意文件必须被拒', () => {
  const fake = [
    { rel: 'src/x.ts', text: "export const TENSION_TIMESCALE = { opening: 1 };\n" },
    { rel: 'src/y.ts', text: "export const TENSION_HITSTOP_MUL = {};\n" }
  ];
  const r = analyze(fake, fakeExists);
  assert.ok(r.exportViolations.some((v) => v.includes('TENSION_TIMESCALE')));
  assert.ok(r.exportViolations.some((v) => v.includes('TENSION_HITSTOP_MUL')));
});

ok('负样本：任意文件引用不存在门禁必须被拒', () => {
  const fake = [{ rel: 'src/foo.ts', text: "// 见 check-nope.mjs 负样本\n" }];
  const r = analyze(fake, fakeExists);
  assert.deepEqual(r.gateRefViolations, ['src/foo.ts 引用了不存在的门禁脚本：check-nope.mjs']);
});

ok('负样本：main.ts 恢复历史悬空引用必须被拒', () => {
  const fake = [{ rel: 'src/main.ts', text: "// 见 check-anim-arch.mjs 负样本\n" }];
  const r = analyze(fake, fakeExists);
  assert.deepEqual(r.gateRefViolations, ['src/main.ts 引用了不存在的门禁脚本：check-anim-arch.mjs']);
  assert.equal(r.allowedGateRefs.length, 0);
});

ok('正样本：引用存在的门禁不误报', () => {
  const fake = [{ rel: 'src/ok.ts', text: "// 见 check-piece-contract.mjs\n" }];
  const r = analyze(fake, fakeExists);
  assert.equal(r.gateRefViolations.length, 0);
  assert.equal(r.allowedGateRefs.length, 0);
});

ok('AN-12 正样本：《物理标尺》登记的 15 项现行节拍/速度/镜头参数各自仅一处定义', () => {
  assert.deepEqual(result.exportViolations, []);
  const an12 = Object.entries(EXPECT).slice(6);
  assert.equal(an12.length, 15);
  for (const [name, expected] of an12) {
    assert.ok(expected && expected.startsWith('src/'));
  }
});

ok('AN-12 注入式负样本：向任意文件注入同名节拍常量必须被同一判据拒绝', () => {
  // 纯内存替身覆盖全部 EXPECT 锚点（不写盘），先证正、再注入证负
  const full = [{ rel: 'src/render/combat/CombatConstants.ts', text: Object.entries(EXPECT)
    .filter(([, v]) => v === 'src/render/combat/CombatConstants.ts')
    .map(([k]) => `export const ${k} = {};`).join('\n') + '\n' }];
  for (const [name, expected] of Object.entries(EXPECT)) {
    if (!expected || expected === 'src/render/combat/CombatConstants.ts') continue;
    full.push({ rel: expected, text: `export const ${name} = {};\n` });
  }
  assert.deepEqual(analyze(full, fakeExists).exportViolations, []);
  const r1 = analyze([...full, { rel: 'src/render/combat/rogue.ts', text: 'export const MOVE_TOTAL = { P: 0.99 };\n' }], fakeExists);
  assert.ok(r1.exportViolations.some((v) => v.includes('MOVE_TOTAL')));
  const r2 = analyze([...full, { rel: 'src/core/constants/timing.ts', text: 'export const PACING_MUL = { light: 9 };\n' }], fakeExists);
  assert.ok(r2.exportViolations.some((v) => v.includes('PACING_MUL')));
});

console.log(`\nANIM-SOT: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'}`);
