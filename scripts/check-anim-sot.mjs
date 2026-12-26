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
 *   B) src 中出现的 `check-*.mjs` 引用必须存在于 scripts/；
 *      白名单仅 src/main.ts（历史 4 处，待阶段 2 拆 main 时清除；命中仅告警不判失败，白名单不得扩大）。
 *
 * 负样本（内存伪源码，不写盘）：重复导出 / 删除后的张力常量复现 / 非白名单悬空引用 / 白名单悬空引用。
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
  TENSION_HITSTOP_MUL: null
};

/** 白名单：文件 → 原因（仅 main.ts，不得新增其它文件） */
const GATE_REF_ALLOWLIST = {
  'src/main.ts': '历史悬空引用（check-anim-arch 等）；待阶段 2 拆 main.ts 时清除'
};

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
    const hits = files.filter((f) => exportsName(f.text, name)).map((f) => f.rel);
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

ok('A · 演出常量各仅一处定义（节拍表只在 CombatConstants；张力常量已删）', () => {
  assert.deepEqual(result.exportViolations, []);
});

ok('B · src 内 check-*.mjs 引用无悬空（src/main.ts 历史引用在白名单内）', () => {
  assert.deepEqual(result.gateRefViolations, []);
});

ok('白名单未扩大：仅有 src/main.ts（且当前确有历史悬空引用待清）', () => {
  assert.deepEqual(Object.keys(GATE_REF_ALLOWLIST), ['src/main.ts']);
  assert.ok(result.allowedGateRefs.length >= 1, '白名单内应仍有历史引用（若已清，请同步收紧门禁与白名单）');
  for (const line of result.allowedGateRefs) console.log('     ℹ ' + line);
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

ok('负样本：非白名单文件引用不存在门禁必须被拒', () => {
  const fake = [{ rel: 'src/foo.ts', text: "// 见 check-nope.mjs 负样本\n" }];
  const r = analyze(fake, fakeExists);
  assert.deepEqual(r.gateRefViolations, ['src/foo.ts 引用了不存在的门禁脚本：check-nope.mjs']);
});

ok('负样本：白名单文件的历史悬空引用仅告警不判失败', () => {
  const fake = [{ rel: 'src/main.ts', text: "// 见 check-anim-arch.mjs 负样本\n" }];
  const r = analyze(fake, fakeExists);
  assert.equal(r.gateRefViolations.length, 0);
  assert.equal(r.allowedGateRefs.length, 1);
});

ok('正样本：引用存在的门禁不误报', () => {
  const fake = [{ rel: 'src/ok.ts', text: "// 见 check-piece-contract.mjs\n" }];
  const r = analyze(fake, fakeExists);
  assert.equal(r.gateRefViolations.length, 0);
  assert.equal(r.allowedGateRefs.length, 0);
});

console.log(`\nANIM-SOT: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'}`);
