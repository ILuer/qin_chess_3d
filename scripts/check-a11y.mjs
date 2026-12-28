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

// ── T-39 公共 DOM 工具单一真源 src/ui/dom.ts（行为断言 + 注入式负样本）───────
const domApi = await import('../src/ui/dom.ts');
const domSource = read('src/ui/dom.ts');

/** T-39 DOM 桩：querySelectorAll 故意返回非数组 NodeList-like，检验 $$ 的 Array.from */
class T39El {
  constructor(tag, attrs = {}) { this.tag = tag; this.attrs = attrs; this.children = []; }
  append(...els) { this.children.push(...els); return this; }
  matches(sel) {
    if (sel.startsWith('#')) return this.attrs.id === sel.slice(1);
    if (sel.startsWith('.')) return String(this.attrs.cls || '').split(/\s+/).includes(sel.slice(1));
    return this.tag === sel;
  }
  _walk(out = []) { for (const c of this.children) { out.push(c); c._walk(out); } return out; }
  querySelector(sel) { return this._walk().find((e) => e.matches(sel)) || null; }
  querySelectorAll(sel) {
    const hits = this._walk().filter((e) => e.matches(sel));
    const list = { length: hits.length, item: (i) => hits[i] || null };
    hits.forEach((e, i) => { list[i] = e; });
    return list;
  }
}

function t39Fixture() {
  const doc = new T39El('document');
  const docBtn = new T39El('button', { id: 'btn-restart' });
  const docItem1 = new T39El('div', { cls: 'dm-item' });
  const docItem2 = new T39El('div', { cls: 'dm-item' });
  doc.append(docBtn, docItem1, docItem2);
  const alt = new T39El('div');
  const altBtn = new T39El('button', { id: 'btn-restart' });
  const altItem = new T39El('div', { cls: 'dm-item' });
  alt.append(altBtn, altItem);
  return { doc, docBtn, docItems: [docItem1, docItem2], alt, altBtn, altItems: [altItem] };
}

function t39WithEnv(env, fn) {
  const keys = ['document', 'matchMedia'];
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  try {
    for (const k of keys) {
      if (env[k] === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, { value: env[k], configurable: true, writable: true });
    }
    return fn();
  } finally {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }
}

/** T-39 行为判据（正样本与注入式负样本共用同一判据） */
function assertDomToolContract(api) {
  const f = t39Fixture();
  const queries = [];
  t39WithEnv({
    document: f.doc,
    matchMedia: (q) => { queries.push(q); return { matches: q === '(max-width: 768px)' }; }
  }, () => {
    assert.equal(api.$('#btn-restart'), f.docBtn, 'T-39 $ 默认 root=document');
    assert.equal(api.$('#btn-restart', f.alt), f.altBtn, 'T-39 $ 自定义 root');
    assert.equal(api.$('#absent'), null, 'T-39 $ 未命中返回 null');
    assert.equal(api.$('#absent', f.alt), null, 'T-39 $ 自定义 root 未命中返回 null');
    assert.equal(Array.isArray(f.doc.querySelectorAll('.dm-item')), false, 'T-39 桩返回 NodeList-like');
    const allDoc = api.$$('.dm-item');
    const allAlt = api.$$('.dm-item', f.alt);
    assert.equal(Array.isArray(allDoc), true, 'T-39 $$ 默认 root 返回真数组');
    assert.equal(Array.isArray(allAlt), true, 'T-39 $$ 自定义 root 返回真数组');
    assert.deepEqual([...allDoc], f.docItems, 'T-39 $$ 默认 root 内容');
    assert.deepEqual([...allAlt], f.altItems, 'T-39 $$ 自定义 root 内容');
    assert.deepEqual(api.$$('.absent'), [], 'T-39 $$ 未命中返回空数组');
    assert.equal(api.isMobileLayout(), true, 'T-39 isMobileLayout true 边界');
    assert.equal(api.prefersReducedMotion(), false, 'T-39 prefersReducedMotion false 边界');
  });
  assert.ok(queries.includes('(max-width: 768px)') && queries.includes('(prefers-reduced-motion: reduce)'), 'T-39 媒体查询字符串精确');
  t39WithEnv({ document: f.doc }, () => {
    assert.equal(api.isMobileLayout(), false, 'T-39 无 matchMedia 边界 mobile');
    assert.equal(api.prefersReducedMotion(), false, 'T-39 无 matchMedia 边界 reduced');
  });
  t39WithEnv({ document: f.doc, matchMedia: () => ({ matches: false }) }, () => {
    assert.equal(api.isMobileLayout(), false, 'T-39 matchMedia false 边界 mobile');
    assert.equal(api.prefersReducedMotion(), false, 'T-39 matchMedia false 边界 reduced');
  });
  t39WithEnv({ document: f.doc, matchMedia: () => ({ matches: true }) }, () => {
    assert.equal(api.isMobileLayout(), true, 'T-39 matchMedia true 边界 mobile');
    assert.equal(api.prefersReducedMotion(), true, 'T-39 matchMedia true 边界 reduced');
  });
  t39WithEnv({ document: f.doc, matchMedia: (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' }) }, () => {
    assert.equal(api.isMobileLayout(), false, 'T-39 仅 reduced-motion 命中');
    assert.equal(api.prefersReducedMotion(), true, 'T-39 仅 reduced-motion 命中');
  });
}

/** T-39 静态单一真源判据（正样本与注入式负样本共用同一判据） */
function assertDomSourceContract(f) {
  const d = f.dom, h = f.hud, c = f.controls;
  assert.match(d, /export\s+const\s+\$\s*=\s*\(sel:\s*string,\s*root:\s*Document\s*=\s*document\):\s*any\s*=>\s*root\.querySelector\(sel\);/, 'T-39 $ 导出签名');
  assert.match(d, /export\s+const\s+\$\$\s*=\s*\(sel:\s*string,\s*root:\s*Document\s*=\s*document\):\s*any\[\]\s*=>\s*Array\.from\(root\.querySelectorAll\(sel\)\);/, 'T-39 $$ 导出签名');
  assert.match(d, /export\s+function\s+isMobileLayout\(\):\s*boolean\s*\{\s*return\s+typeof\s+matchMedia\s*===\s*'function'\s*&&\s*matchMedia\('\(max-width:\s*768px\)'\)\.matches;\s*\}/, 'T-39 isMobileLayout 等价判据');
  assert.match(d, /export\s+function\s+prefersReducedMotion\(\):\s*boolean\s*\{\s*return\s+typeof\s+matchMedia\s*===\s*'function'\s*&&\s*matchMedia\('\(prefers-reduced-motion:\s*reduce\)'\)\.matches;\s*\}/, 'T-39 prefersReducedMotion 等价判据');
  assert.doesNotMatch((d.match(/^\s*import\b.*$/gm) || []).join('\n'), /three|main\.ts|flipRuntime\.ts/, 'T-39 dom.ts 零 three / 零入口依赖');
  assert.match(h, /import\s*\{\s*\$\s*,\s*\$\$\s*,\s*isMobileLayout\s*,\s*prefersReducedMotion\s*\}\s*from\s*'\.\/dom\.ts';/, 'T-39 hud.ts import ./dom.ts');
  assert.match(c, /import\s*\{\s*\$\s*\}\s*from\s*'\.\/dom\.ts';/, 'T-39 controls.ts import ./dom.ts');
  assert.doesNotMatch(h, /(?:^|\n)\s*(?:export\s+)?(?:const|let|var|function)\s+\$/, 'T-39 hud.ts 无本地 $ / $$ 定义');
  assert.doesNotMatch(c, /(?:^|\n)\s*(?:export\s+)?(?:const|let|var|function)\s+\$/, 'T-39 controls.ts 无本地 $ 定义');
  assert.doesNotMatch(h, /typeof\s+matchMedia\s*===\s*'function'/, 'T-39 hud.ts matchMedia 判据全部委托 dom.ts');
}

console.log('── T-39 公共 DOM 工具单一真源（行为断言 + 注入负样本）──');
ok('T-39 正样本 1 · $ / $$ / isMobileLayout / prefersReducedMotion 行为判据全通过', () => {
  assertDomToolContract(domApi);
});
ok('T-39 正样本 2 · 单一真源静态判据（dom.ts 出口、零 three/入口依赖、hud+controls 零本地定义）', () => {
  assertDomSourceContract({ dom: domSource, hud: real.hud, controls: real.controls });
});
ok('T-39 正样本 3 · 与原 hud.ts / controls.ts 内联实现逐边界等价', () => {
  const legacy = {
    $: (sel, root) => (root || globalThis.document).querySelector(sel),
    $$: (sel, root) => Array.from((root || globalThis.document).querySelectorAll(sel)),
    isMobileLayout: () => typeof matchMedia === 'function' && matchMedia('(max-width: 768px)').matches,
    prefersReducedMotion: () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  };
  assertDomToolContract(legacy);
  const f = t39Fixture();
  const matrix = [undefined, () => ({ matches: false }), () => ({ matches: true }),
    (q) => ({ matches: q === '(max-width: 768px)' }), (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' })];
  for (const mm of matrix) {
    t39WithEnv({ document: f.doc, matchMedia: mm }, () => {
      assert.equal(domApi.$('#btn-restart'), legacy.$('#btn-restart'), 'T-39 $ 等价');
      assert.equal(domApi.$('#btn-restart', f.alt), legacy.$('#btn-restart', f.alt), 'T-39 $ 自定义 root 等价');
      assert.deepEqual(domApi.$$('.dm-item', f.alt), legacy.$$('.dm-item', f.alt), 'T-39 $$ 等价');
      assert.equal(domApi.isMobileLayout(), legacy.isMobileLayout(), 'T-39 isMobileLayout 等价');
      assert.equal(domApi.prefersReducedMotion(), legacy.prefersReducedMotion(), 'T-39 prefersReducedMotion 等价');
    });
  }
});

// 注入式负样本：坏实现 / 坏源码注入同一个 assertDomToolContract / assertDomSourceContract，证明判据会报警
ok('T-39 注入式负样本 1 · 坏 $（忽略自定义 root）被行为判据拒绝', () => {
  assert.throws(() => assertDomToolContract({ ...domApi, $: (sel, root = document) => document.querySelector(sel) }), /T-39 \$ 自定义 root/);
});
ok('T-39 注入式负样本 2 · 坏 $$（返回非数组 NodeList-like）被行为判据拒绝', () => {
  assert.throws(() => assertDomToolContract({ ...domApi, $$: (sel, root = document) => root.querySelectorAll(sel) }), /T-39 \$\$ 默认 root 返回真数组/);
});
ok('T-39 注入式负样本 3 · 坏 isMobileLayout（恒 true）被媒体查询判据拒绝', () => {
  assert.throws(() => assertDomToolContract({ ...domApi, isMobileLayout: () => true }), /T-39 媒体查询字符串精确|T-39 无 matchMedia 边界 mobile/);
});
ok('T-39 注入式负样本 4 · 坏 prefersReducedMotion（恒 true）被边界判据拒绝', () => {
  assert.throws(() => assertDomToolContract({ ...domApi, prefersReducedMotion: () => true }), /T-39 prefersReducedMotion false 边界|T-39 无 matchMedia 边界 reduced/);
});
ok('T-39 注入式负样本 5 · hud.ts / controls.ts 重新本地定义 $ 或去掉 import 被静态判据拒绝', () => {
  assert.throws(() => assertDomSourceContract({
    dom: domSource,
    hud: real.hud.replace("import { $, $$, isMobileLayout, prefersReducedMotion } from './dom.ts';", 'const $ = (sel) => document.querySelector(sel);'),
    controls: real.controls
  }), /T-39 hud\.ts import \.\/dom\.ts/);
  assert.throws(() => assertDomSourceContract({
    dom: domSource,
    hud: real.hud,
    controls: real.controls.replace("import { $ } from './dom.ts';", 'const $ = (sel) => document.querySelector(sel);')
  }), /T-39 controls\.ts import \.\/dom\.ts/);
});
ok('T-39 注入式负样本 6 · dom.ts 注入 three import 或错媒体查询被静态判据拒绝', () => {
  assert.throws(() => assertDomSourceContract({
    dom: "import * as THREE from 'three';\n" + domSource,
    hud: real.hud, controls: real.controls
  }), /T-39 dom\.ts 零 three/);
  assert.throws(() => assertDomSourceContract({
    dom: domSource.replace('(max-width: 768px)', '(max-width: 1024px)'),
    hud: real.hud, controls: real.controls
  }), /T-39 isMobileLayout 等价判据/);
});

console.log(`\nA11Y: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'} | 违规 ${violations.length}`);
if (violations.length) for (const x of violations) console.error('  ❌ ' + x);
