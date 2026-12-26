#!/usr/bin/env node
/**
 * check-a11y.mjs —— 可访问性基线静态门禁（T-04，纯 Node / 零 three）
 *
 * 覆盖（只锁"底线是否还在"，不做视觉/行为判定）：
 *   A. index.html 允许缩放：viewport 存在，且禁止 user-scalable=no / maximum-scale
 *   B. live region 单一播报口：src/ui/a11y.ts 提供 announce + aria-live；
 *      hud.showToast 调 announce 且不再给 toast 挂 role=status（防双播）
 *   C. 4 个 role="dialog" 浮层都接焦点圈定与归还：
 *      index.html 含 4 个 role="dialog"；hud.ts + controls.ts 中 `= trapFocus(` 与 `.release()` 各 ≥4
 *   D. 3D 减弱动效：motionPrefs.ts 读 prefers-reduced-motion；effects.ts 至少 4 处调用
 *      （screenShake / spawnImpactParticles / checkPulse / showBattleBanner 静止）
 *   E. 款式兜底：main.css 存在 .a11y-live（视觉隐藏、读屏可读）
 *
 * 负样本（内存伪源码，不写盘）：禁缩放未移除 / 缺 announce / 焦点未接线 / 缺 reduced-motion 调用 / 缺样式。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const real = {
  html: read('index.html'),
  css: read('styles/main.css'),
  a11y: read('src/ui/a11y.ts'),
  motion: read('src/render/motionPrefs.ts'),
  effects: read('src/render/effects.ts'),
  hud: read('src/ui/hud.ts'),
  controls: read('src/ui/controls.ts')
};

/** 纯分析：输入各文件文本 → 违规列表（供负样本复用） */
function evaluate(f) {
  const v = [];
  const vp = f.html.match(/<meta\s+name="viewport"\s+content="([^"]*)"/i);
  if (!vp) v.push('index.html 缺少 viewport meta');
  else if (/user-scalable\s*=\s*no|maximum-scale\s*=/i.test(vp[1])) v.push('viewport 仍禁止缩放（user-scalable=no / maximum-scale）');

  const dialogs = (f.html.match(/role="dialog"/g) || []).length;
  if (dialogs < 4) v.push(`index.html role="dialog" 数量 ${dialogs} < 4`);

  if (!/aria-live/.test(f.a11y) || !/export\s+function\s+announce\s*\(/.test(f.a11y) || !/export\s+function\s+trapFocus\s*\(/.test(f.a11y)) {
    v.push('src/ui/a11y.ts 缺少 announce / trapFocus / aria-live');
  }
  if (!/from\s+['"]\.\/a11y\.ts['"]/.test(f.hud)) v.push('hud.ts 未 import ./a11y.ts');
  if (!/announce\s*\(\s*msg/.test(f.hud)) v.push('hud.showToast 未调用 announce(msg)');
  if (/setAttribute\(\s*['"]role['"]\s*,\s*['"]status['"]\s*\)/.test(f.hud)) v.push('hud 仍在 toast 元素上挂 role=status（与 announce 双播）');

  const traps = (f.hud.match(/=\s*trapFocus\(/g) || []).length + (f.controls.match(/=\s*trapFocus\(/g) || []).length;
  const releases = (f.hud.match(/\.release\(\)/g) || []).length + (f.controls.match(/\.release\(\)/g) || []).length;
  if (traps < 4) v.push(`trapFocus 接线 ${traps} < 4（4 个 dialog 均需圈定焦点）`);
  if (releases < 4) v.push(`release 接线 ${releases} < 4（关闭须归还焦点）`);

  if (!/prefers-reduced-motion/.test(f.motion) || !/export\s+function\s+prefersReducedMotion\s*\(/.test(f.motion)) {
    v.push('render/motionPrefs.ts 缺少 prefers-reduced-motion 读取');
  }
  if (!/from\s+['"]\.\/motionPrefs\.ts['"]/.test(f.effects)) v.push('effects.ts 未 import ./motionPrefs.ts');
  const rmCalls = (f.effects.match(/prefersReducedMotion\(\)/g) || []).length;
  if (rmCalls < 4) v.push(`effects.ts prefersReducedMotion() 调用 ${rmCalls} < 4`);

  if (!/\.a11y-live\s*\{/.test(f.css)) v.push('styles/main.css 缺少 .a11y-live 隐藏样式');
  return v;
}

const violations = evaluate(real);
let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

console.log('── 可访问性底线静态门禁（T-04） ──');
ok('A · viewport 允许缩放（已移除 user-scalable=no / maximum-scale）', () => {
  assert.deepEqual(violations.filter((x) => x.includes('viewport')), []);
});
ok('B · live region 单一播报口（a11y.announce + showToast 不再挂 role=status）', () => {
  assert.deepEqual(violations.filter((x) => x.includes('announce') || x.includes('a11y') || x.includes('role=status')), []);
});
ok('C · 4 个 role="dialog" 浮层均已接 trapFocus / release', () => {
  assert.deepEqual(violations.filter((x) => x.includes('dialog') || x.includes('trapFocus') || x.includes('release')), []);
});
ok('D · 3D 减弱动效：motionPrefs + effects 4 处降级调用', () => {
  assert.deepEqual(violations.filter((x) => x.includes('reduced-motion') || x.includes('motionPrefs') || x.includes('prefersReducedMotion')), []);
});
ok('E · .a11y-live 隐藏样式存在', () => {
  assert.deepEqual(violations.filter((x) => x.includes('a11y-live')), []);
});
ok('基线整体零违规', () => { assert.deepEqual(violations, []); });

// ── 负样本（内存伪源码）──────────────────────────────────────
const clone = () => ({ ...real });

ok('负样本：viewport 仍禁缩放必须被拒', () => {
  const f = clone();
  f.html = real.html.replace('<meta name="viewport" content="width=device-width, initial-scale=1.0" />', '<meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no" />');
  assert.ok(evaluate(f).some((x) => x.includes('viewport')));
});
ok('负样本：showToast 不调 announce 必须被拒', () => {
  const f = clone();
  f.hud = real.hud.replace(/announce\(msg, 'polite'\)/g, 'void msg');
  assert.ok(evaluate(f).some((x) => x.includes('announce')));
});
ok('负样本：toast 重新挂 role=status（双播）必须被拒', () => {
  const f = clone();
  f.hud = real.hud.replace("el.textContent = msg;", "el.setAttribute('role', 'status');\n    el.textContent = msg;");
  assert.ok(evaluate(f).some((x) => x.includes('role=status')));
});
ok('负样本：dialog 焦点圈定不足 4 处必须被拒', () => {
  const f = clone();
  f.controls = real.controls.replace(/=\s*trapFocus\(/g, '= null && trapFocus(');
  assert.ok(evaluate(f).some((x) => x.includes('trapFocus')));
});
ok('负样本：effects 缺 reduced-motion 降级必须被拒', () => {
  const f = clone();
  f.effects = real.effects.replace(/prefersReducedMotion\(\)/g, 'false');
  assert.ok(evaluate(f).some((x) => x.includes('prefersReducedMotion')));
});
ok('负样本：缺 .a11y-live 样式必须被拒', () => {
  const f = clone();
  f.css = real.css.replace(/\.a11y-live\s*\{/g, '.a11y-removed {');
  assert.ok(evaluate(f).some((x) => x.includes('a11y-live')));
});

console.log(`\nA11Y: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'} | 违规 ${violations.length}`);
if (violations.length) for (const x of violations) console.error('  ❌ ' + x);
