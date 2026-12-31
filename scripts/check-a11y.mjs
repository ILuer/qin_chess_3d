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
import { partitionControlSync } from '../src/core/controlsSyncPolicy.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const real = {
  // 首屏样式已外置 styles/critical.css（零 unsafe-inline 收敛）
  html: read('src/index.template.html') + '\n' + read('styles/critical.css'),
  css: read('styles/critical.css') + '\n' + read('styles/main.css'),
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

// ── T-51 UX-P0 七条落地门禁（行为断言 + 注入式负样本，不删/放宽既有判据）──────
const t51 = {
  ...real,
  consent: read('src/ui/consentDialog.ts'),
  scene: read('src/render/scene.ts'),
  rig: read('src/render/cameraRig.ts'),   // B7b：相机/视角 reduced-motion 下沉真源
  lighting: read('src/render/lightingRig.ts'),   // B7c：战斗灯光脉冲 reduced-motion 下沉真源
  trans: read('src/render/modeTransition.ts'),
  main: read('src/main.ts')
};

/** T-51 纯判据：七条逐条可核，正/负样本共用（无同义反复） */
function evaluateT51(f) {
  const v = [];
  const vp = f.html.match(/<meta\s+name="viewport"\s+content="([^"]*)"/i);
  if (!vp || /user-scalable\s*=\s*no|maximum-scale\s*=/i.test(vp[1])) v.push('T51-① viewport 可缩放回归');
  if (!/announce\(`轮到/.test(f.hud) || !/announce\(`联机状态/.test(f.hud) || !/announce\(`收到新消息/.test(f.hud)) {
    v.push('T51-② live region 未覆盖回合指示/联机状态/未读角标');
  }
  // B7b + B7c 等价同步：原 scene.ts 4 处调用（tween/screenShake/cameraPush/combatLight）随职责
  // 拆到 cameraRig.ts（3 处）与 lightingRig.ts（1 处），总量阈值仍为 >=4，且两侧均须接 motionPrefs 真源。
  const reducedCalls = ((f.scene + '\n' + f.rig + '\n' + f.lighting).match(/prefersReducedMotion\(\)/g) || []).length;
  if (reducedCalls < 4 || !/from '\.\/motionPrefs\.ts'/.test(f.rig) || !/from '\.\/motionPrefs\.ts'/.test(f.lighting)) {
    v.push('T51-④ cameraRig/lightingRig 缺 reduced-motion 下沉');
  }
  if ((f.trans.match(/prefersReducedMotion\(\)/g) || []).length < 4 || !/from '\.\/motionPrefs\.ts'/.test(f.trans)) {
    v.push('T51-④ modeTransition 缺 reduced-motion 下沉');
  }
  if (!/diag\?: string/.test(f.hud) || !/document\.createElement\('details'\)/.test(f.hud) || !/export function toUiUserError/.test(f.hud)) {
    v.push('T51-⑥ 错误三元组/折叠高级诊断缺失');
  }
  if (!/toUserError\(/.test(f.main) || !/ue\.tech/.test(f.main)) {
    v.push('T51-⑥ main 未接错误三元组诊断出口');
  }
  if (!/NEGOTIATE_WAIT_MS/.test(f.consent) || !/finishWait\('timeout'\)/.test(f.consent) || !/finishWait\('cancel'\)/.test(f.consent)) {
    v.push('T51-⑦ 协商等待无倒计时/取消/超时结论');
  }
  if (!/showUndoWait/.test(f.hud) || !/updateUndoWait/.test(f.hud) || !/hideUndoWait/.test(f.hud)) {
    v.push('T51-⑦ 悔棋等待反馈缺失');
  }
  if (!/startNegotiateWaitBridge/.test(f.main) || !/hud\.showUndoWait/.test(f.main)) {
    v.push('T51-⑦ main 等待反馈薄接线缺失');
  }
  if (!/--touch-min:\s*44px/.test(f.css) || !/min-height:\s*var\(--touch-min\)/.test(f.css)) {
    v.push('T51-⑧ 触控最小目标 token 未落地');
  }
  if (!/--z-negotiate:\s*88/.test(f.css) || !/--z-negotiate-panel:\s*89/.test(f.css)) {
    v.push('T51-⑧ z-index 层级表缺协商 88/89');
  }
  if (/(?:^|[^-\w])z-index:\s*\d/.test(f.css) || /(?:^|[^-\w])z-index:\s*\d/.test(f.html)) {
    v.push('T51-⑧ 仍存在散点 z-index 数字');
  }
  if (!/z-index:\s*var\(--z-negotiate\)/.test(f.html) || !/z-index:\s*var\(--z-negotiate-panel\)/.test(f.html)
    || !/\.mode-negotiate\.is-visible\s*\{[^}]*pointer-events:\s*auto/.test(f.html)) {
    v.push('T51-⑧ 协商模态 88/89 全屏 pointer-events:auto 被破坏');
  }
  return v;
}

const { toUiUserError } = await import('../src/ui/hud.ts');
const { createConsentDialog, NEGOTIATE_TIMEOUT_EVENT, NEGOTIATE_CANCEL_EVENT } = await import('../src/ui/consentDialog.ts');

/** T-51 ⑦ 协商等待行为断言（DOM + 定时器桩；正/负样本共用） */
function assertNegotiateWait(factory = createConsentDialog) {
  const ids = ['mode-negotiate', 'mode-negotiate-title', 'mode-negotiate-status',
    'mode-negotiate-actions', 'mode-negotiate-wait', 'mode-negotiate-waiter',
    'mode-negotiate-countdown', 'mode-negotiate-progress', 'btn-mode-negotiate-cancel',
    'btn-mode-negotiate-accept', 'btn-mode-negotiate-reject'];
  const els = {};
  for (const id of ids) {
    const classes = new Set();
    els[id] = {
      textContent: '', hidden: false, attrs: {}, listeners: {}, style: {},
      classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; }
    };
  }
  const events = [];
  const saved = {
    document: globalThis.document, window: globalThis.window,
    setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval
  };
  const intervals = [];
  try {
    globalThis.document = { getElementById: id => els[id] || null };
    globalThis.window = { dispatchEvent: (e) => { events.push(e.type); return true; } };
    globalThis.setInterval = (fn) => { intervals.push(fn); return intervals.length; };
    globalThis.clearInterval = () => {};
    const dlg = factory({ onAccept() {}, onReject() {} });
    dlg.init();
    dlg.show('flip', '正在协商……', false, 0);
    assert.equal(els['mode-negotiate-wait'].hidden, false, 'T51-⑦ 等待条须可见');
    assert.equal(els['mode-negotiate-countdown'].textContent, '20', 'T51-⑦ 初始倒计时 20s');
    assert.match(els['mode-negotiate-waiter'].textContent, /等待对方确认/, 'T51-⑦ 须写明谁在等');
    assert.equal(typeof els['btn-mode-negotiate-cancel'].listeners.click, 'function', 'T51-⑦ 须有取消入口');
    els['btn-mode-negotiate-cancel'].listeners.click();
    assert.ok(events.includes(NEGOTIATE_CANCEL_EVENT), 'T51-⑦ 取消须派发事件');
    assert.equal(dlg.isVisible(), false, 'T51-⑦ 取消后须收起浮层');
    dlg.show('flip', '正在协商……', false, 0);
    const tick = intervals[intervals.length - 1];
    for (let i = 0; i < 20; i++) tick();
    assert.ok(events.includes(NEGOTIATE_TIMEOUT_EVENT), 'T51-⑦ 超时须派发事件');
    assert.equal(dlg.isVisible(), false, 'T51-⑦ 超时后须收起浮层');
    dlg.clearTimer();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete globalThis[k];
      else globalThis[k] = saved[k];
    }
  }
}

console.log('── T-51 UX-P0 七条（行为断言 + 注入负样本）──');
ok('T-51 正样本 1 · 七条静态判据零违规（viewport/live/焦点/reduced/三元组/等待/token+层级）', () => {
  assert.deepEqual(evaluateT51(t51), []);
});
ok('T-51 正样本 2 · 错误三元组映射（恢复码/解锁 → 人话 + 下一步 + tech 原文保留）', () => {
  const a = toUiUserError(new Error('解锁失败：密钥错误或数据被篡改'));
  assert.equal(a.title, '本机身份无法解锁');
  assert.match(a.next, /恢复码/);
  assert.equal(a.tech, '解锁失败：密钥错误或数据被篡改');
  const b = toUiUserError('未知异常 at foo (bar.ts:1)');
  assert.equal(b.title, '操作未完成');
  assert.ok(!b.tech.includes('at foo') && b.next.length > 0);
});
ok('T-51 正样本 3 · 协商等待 20s 倒计时 / 谁在等 / 取消入口 / 超时结论', () => {
  assertNegotiateWait();
});
ok('T-51 正样本 4 · 焦点陷阱与 reduced-motion 既有判据仍与 T-51 共存', () => {
  assert.deepEqual(violations, []);
  assert.equal((t51.hud.match(/=\s*trapFocus\(/g) || []).length + (t51.controls.match(/=\s*trapFocus\(/g) || []).length >= 4, true);
});
ok('T-51 注入负样本 1 · viewport 恢复禁缩放 / live region 撤掉一类必须被拒', () => {
  assert.ok(evaluateT51({ ...t51, html: t51.html.replace('width=device-width, initial-scale=1.0', 'width=device-width, initial-scale=1.0, user-scalable=no') }).some(x => x.includes('①')));
  assert.ok(evaluateT51({ ...t51, hud: t51.hud.replace('announce(`收到新消息', 'void `收到新消息') }).some(x => x.includes('②')));
});
ok('T-51 注入负样本 2 · cameraRig/lightingRig/modeTransition 撤掉 reduced-motion 必须被拒', () => {
  assert.ok(evaluateT51({ ...t51, rig: t51.rig.replace(/prefersReducedMotion\(\)/g, 'false') }).some(x => x.includes('④')));
  assert.ok(evaluateT51({ ...t51, lighting: t51.lighting.replace(/prefersReducedMotion\(\)/g, 'false') }).some(x => x.includes('④')));
  assert.ok(evaluateT51({ ...t51, trans: t51.trans.replace(/prefersReducedMotion\(\)/g, 'false') }).some(x => x.includes('④')));
});
ok('T-51 注入负样本 3 · 折叠诊断 / 等待反馈撤掉必须被拒', () => {
  assert.ok(evaluateT51({ ...t51, hud: t51.hud.replace("document.createElement('details')", "document.createElement('div')") }).some(x => x.includes('⑥')));
  assert.ok(evaluateT51({ ...t51, main: t51.main.replace('hud.showUndoWait({', 'void ({') }).some(x => x.includes('⑦')));
});
ok('T-51 注入负样本 4 · 协商 88/89 或 pointer-events:auto 被破坏必须被拒', () => {
  assert.ok(evaluateT51({ ...t51, css: t51.css.replaceAll('--z-negotiate-panel: 89;', '--z-negotiate-panel: 50;') }).some(x => x.includes('⑧')));
  assert.ok(evaluateT51({ ...t51, html: t51.html.replace('.mode-negotiate.is-visible { display: flex; pointer-events: auto; }', '.mode-negotiate.is-visible { display: flex; pointer-events: none; }') }).some(x => x.includes('⑧')));
});
ok('T-51 注入负样本 5 · touch token 撤掉或散点 z-index 回归必须被拒', () => {
  assert.ok(evaluateT51({ ...t51, css: t51.css.replaceAll('--touch-min: 44px;', '--touch-min: 20px;') }).some(x => x.includes('⑧')));
  assert.ok(evaluateT51({ ...t51, css: t51.css.replace('z-index: var(--z-toast);', 'z-index: 120;') }).some(x => x.includes('⑧')));
});
ok('T-51 注入负样本 6 · 协商浮层不倒计时/不取消必须被行为判据拒绝', () => {
  assert.throws(() => assertNegotiateWait((deps) => {
    const d = createConsentDialog(deps);
    return { ...d, show(mode, status, showActions, autoHideMs) {
      d.show(mode, '无等待态', showActions, autoHideMs);
    } };
  }), /T51-⑦ 等待条须可见/);
});

// —— L3 跨玩法设置失效根因门禁：共用设置同步与玩法分流必须解耦 ——
function fnBody(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return '';
  const s = src.indexOf('{', i);
  let depth = 0;
  for (let p = s; p < src.length; p++) {
    if (src[p] === '{') depth++;
    else if (src[p] === '}' && --depth === 0) return src.slice(s, p + 1);
  }
  return '';
}
function assertControlSyncPartition(src) {
  const sharedBody = fnBody(src, 'syncSharedControls');
  const modeBody = fnBody(src, 'syncModeControls');
  const entryBody = fnBody(src, 'syncControls');
  const { shared, mode } = partitionControlSync();
  assert.ok(shared.length === 8, '共用设置同步清单须覆盖全部 8 项');
  for (const setter of shared) {
    assert.ok(sharedBody.includes(`controls.${setter}(`), `syncSharedControls 必须同步 ${setter}`);
    assert.ok(!modeBody.includes(`controls.${setter}(`), `${setter} 不得被挪入玩法专属同步`);
  }
  for (const setter of mode) assert.ok(modeBody.includes(`controls.${setter}(`), `syncModeControls 负责 ${setter}`);
  assert.ok(!/flipRuntime/.test(sharedBody), 'syncSharedControls 不得含玩法分流或玩法早退');
  assert.ok(modeBody.includes('activeBehavior().syncControls()'), 'syncModeControls 须经行为注册表分流（A6 默认实现+玩法覆盖，零玩法 if）');
  assert.ok(!/flipRuntime\?\.active/.test(modeBody), 'syncModeControls 不得含玩法布尔早退');
  assert.ok(entryBody.indexOf('syncSharedControls()') >= 0 && entryBody.indexOf('syncSharedControls()') < entryBody.indexOf('syncModeControls()'),
    'syncControls 必须先无条件调用 syncSharedControls 再调 syncModeControls');
}
ok('L3 跨玩法设置：共用同步与玩法分流解耦（8 项共用设置无条件刷新）', () => assertControlSyncPartition(read('src/main.ts')));
ok('L3 注入负样本 1 · 共用同步含 flipRuntime 早退必须被拒', () => {
  const src = read('src/main.ts').replace(/\r\n/g, '\n');
  const bad = src.replace('function syncSharedControls(): void {\n  if (!controls) return;',
    'function syncSharedControls(): void {\n  if (flipRuntime?.active) return;\n  if (!controls) return;');
  assert.throws(() => assertControlSyncPartition(bad), /不得含玩法分流或玩法早退/);
});
ok('L3 注入负样本 2 · 共用设置被挪入玩法分支必须被拒', () => {
  const src = read('src/main.ts').replace(/\r\n/g, '\n');
  const bad = src.replace('  controls.setSoundState(SFX.isEnabled());\n', '')
    .replace('function syncModeControls(): void {\n  if (!controls) return;',
      'function syncModeControls(): void {\n  if (!controls) return;\n  controls.setSoundState(SFX.isEnabled());');
  assert.throws(() => assertControlSyncPartition(bad), /setSoundState/);
});
ok('L3 注入负样本 3 · 入口漏调共用同步必须被拒', () => {
  const src = read('src/main.ts').replace(/\r\n/g, '\n');
  const bad = src.replace('function syncControls(): void {\n  syncSharedControls();', 'function syncControls(): void {\n  void 0;');
  assert.throws(() => assertControlSyncPartition(bad), /必须先无条件调用 syncSharedControls/);
});

// —— 通配「点击空白处浮层消隐」单一委托（零逐浮层监听） ——
const { shouldDismissOverlay, installOverlayDismiss } = await import('../src/ui/overlayDismiss.ts');
function assertOverlayDismiss(policy = { shouldDismissOverlay, installOverlayDismiss }) {
  const mk = (label) => ({ label, contains: n => !!n && typeof n === 'object' && n.label === label });
  const panel = mk('panel'), trigger = mk('trigger'), outside = mk('outside');
  const entry = {
    id: 'demo', isOpen: () => true, close() { this.closed = (this.closed || 0) + 1; },
    panel: () => panel, triggers: () => [trigger]
  };
  assert.equal(policy.shouldDismissOverlay(panel, entry), false, '点击浮层内部不得消隐');
  assert.equal(policy.shouldDismissOverlay(trigger, entry), false, '点击触发按钮不得消隐');
  assert.equal(policy.shouldDismissOverlay(outside, entry), true, '点击空白处必须消隐');
  entry.isOpen = () => false;
  assert.equal(policy.shouldDismissOverlay(outside, entry), false, '已关闭浮层不得重复消隐');
  const listeners = [];
  const doc = { addEventListener: (...a) => listeners.push(a), removeEventListener: () => {} };
  entry.isOpen = () => true;
  const detach = policy.installOverlayDismiss(doc, [entry]);
  assert.equal(listeners.length, 1, '通配委托只能挂一次 document 监听');
  assert.equal(listeners[0][0], 'pointerdown', '委托事件须为 pointerdown');
  listeners[0][1]({ target: outside });
  assert.equal(entry.closed, 1, '空白处点击须触发 close');
  listeners[0][1]({ target: panel });
  assert.equal(entry.closed, 1, '内部点击不得触发 close');
  detach();
}
ok('通配浮层消隐：单一 pointerdown 委托 + 浮层/触发区豁免 + 关闭态幂等', () => assertOverlayDismiss());
ok('通配浮层消隐注入负样本 · 点击浮层内部也消隐必须被拒', () => {
  const bad = { shouldDismissOverlay: () => true, installOverlayDismiss: installOverlayDismiss };
  assert.throws(() => assertOverlayDismiss(bad), /点击浮层内部不得消隐/);
});
ok('通配浮层消隐注入负样本 · 每浮层各自挂监听（非单一委托）必须被拒', () => {
  const bad = { shouldDismissOverlay, installOverlayDismiss: (doc, entries) => { for (const _ of entries) doc.addEventListener('pointerdown', () => {}); } };
  assert.throws(() => assertOverlayDismiss(bad), /只能挂一次|空白处点击须触发 close/);
});
ok('通配浮层消隐接线锚点：hud.ts 调 installOverlayDismiss 且阻塞弹窗不登记', () => {
  const src = read('src/ui/hud.ts');
  assert.ok(src.includes('installOverlayDismiss(document, this._dismissableOverlays)'), '须单次统一安装');
  assert.ok(src.includes("id: 'net-panel'") && src.includes("id: 'export-panel'")
    && src.includes("id: 'qr-scan-modal'") && src.includes("id: 'im-dock'"), '须覆盖四类缺失空白消隐浮层');
  assert.ok(!src.includes("id: 'game-over'") && !src.includes("id: 'undo-request-modal'"),
    '终局与悔棋确认阻塞弹窗不得登记');
});

// —— 玩法 HUD 槽位全面解耦（面向多玩法：小地图 / 移动操控 / 普攻 / 技能） ——
const { HUD_SLOTS, planHudSlots, assertHudDescriptor } = await import('../src/ui/hudSlots.ts');
const { ModeHudRegistry } = await import('../src/ui/modeHudRegistry.ts');
function assertHudSlotContract(registry = new ModeHudRegistry()) {
  assert.ok(['minimap', 'movement', 'combat', 'status', 'moveLog', 'actionBar', 'help']
    .every(s => HUD_SLOTS.includes(s)), '槽位契约须覆盖后续玩法的小地图/移动/普攻/技能');
  registry.register({ modeId: 'xiangqi', slots: ['status', 'moveLog', 'actionBar', 'help'] });
  registry.register({ modeId: 'flip', slots: ['status', 'moveLog', 'actionBar', 'help'] });
  // 合成第 3 种动作玩法：仅登记描述符，共用壳零改动
  registry.register({ modeId: 'action-trial', slots: ['status', 'movement', 'combat', 'minimap', 'help'] });
  const els = {};
  const getSlotEl = id => (els[id] ??= { hidden: false });
  registry.applySlots('xiangqi', getSlotEl);
  assert.equal(els.minimap.hidden, true, '象棋态小地图须隐藏');
  assert.equal(els.movement.hidden, true, '象棋态移动操控须隐藏');
  assert.equal(els.combat.hidden, true, '象棋态普攻/技能须隐藏');
  assert.equal(els.moveLog.hidden, false, '象棋态走子记录须显示');
  registry.applySlots('action-trial', getSlotEl);
  assert.equal(els.minimap.hidden, false, '动作玩法小地图须显示');
  assert.equal(els.movement.hidden, false, '动作玩法移动操控须显示');
  assert.equal(els.combat.hidden, false, '动作玩法普攻/技能须显示');
  assert.equal(els.moveLog.hidden, true, '未声明槽位一律隐藏');
  assert.equal(planHudSlots(null).status, false, '无激活玩法时全槽隐藏');
  assert.throws(() => assertHudDescriptor({ modeId: 'bad', slots: ['unknown-slot'] }), /未知 HUD 槽位/);
  assert.throws(() => assertHudDescriptor({ modeId: 'bad', slots: ['status', 'status'] }), /重复 HUD 槽位/);
}
ok('玩法 HUD 槽位全面解耦：新玩法登记描述符即启用小地图/移动/普攻/技能，共用壳零改动', () => {
  assertHudSlotContract();
});
ok('玩法 HUD 槽位注入负样本 · 共用壳按玩法布尔早退截断必须被拒', () => {
  const bad = new ModeHudRegistry();
  bad.applySlots = (modeId, getSlotEl) => {
    const el = getSlotEl('minimap');
    if (modeId === 'xiangqi') return;   // 注入：单玩法早退，遗留旧槽位显隐
    el.hidden = false;
  };
  assert.throws(() => assertHudSlotContract(bad), /象棋态小地图须隐藏/);
});
ok('玩法 HUD 槽位接线锚点：HUD 无条件调用 applyHudSlots 且未来槽位已占位', () => {
  const hud = read('src/ui/hud.ts');
  const html = read('src/index.template.html');
  assert.match(hud, /setRuleMode\(mode[^\n]*\{\s*this\.ruleMode[\s\S]{0,120}this\.applyHudSlots\(/,
    '玩法切换须无条件走统一槽位出口');
  assert.ok(html.includes('data-hud-slot="minimap"') && html.includes('data-hud-slot="movement"')
    && html.includes('data-hud-slot="combat"'), '后续玩法槽位须预置占位');
  assert.ok(html.includes('data-hud-slot="actionBar"') && html.includes('id="btn-settings"'),
    '玩法专属操作槽须与共用按钮分离，设置入口永不随玩法隐藏');
});

// —— 主程玩法行为注册表（彻底消除 main.ts 写死链式 if） ——
const { ModeBehaviorRegistry } = await import('../src/core/modeBehavior.ts');
const { createFlipModeBehavior } = await import('../src/core/flip/modeBehaviorAdapter.ts');
const awaitSupportedModes = await import('../src/core/defaultMode.ts');
function assertModeBehaviorContract(registry = new ModeBehaviorRegistry()) {
  const calls = [];
  const rt = {
    active: true, transitioning: false,
    tick: () => calls.push('tick'),
    requestNetUndo: () => calls.push('netUndo'),
    requestUndo: n => calls.push('undo:' + n),
    undoFloor: () => ({ maxSteps: 2 }),
    switchMode: m => calls.push('leave:' + m),
    adapter: { isLocked: () => true, canControl: () => true, onSelect: () => calls.push('select') }
  };
  registry.register({ id: 'xiangqi', matchResetKind: () => 'xiangqi', masterBlockedBySliced: () => true });
  registry.register(createFlipModeBehavior(rt, {
    netMode: () => false, aiEnabled: () => true, isBusy: () => false, gameOver: () => false,
    netHaltedOrUndoPending: () => false, flipFromWorld: (x, z) => [x, z],
    controls: () => ({ setMasterAvailable() {}, setUndoEnabled() {}, setUndoLabel() {} })
  }));
  // 合成第 3 玩法：只注册行为，主程零改动
  registry.register({ id: 'action-trial', tick: () => { calls.push('trial:tick'); return true; },
    drivesOwnAI: () => true, consumesUndoWire: () => true, matchResetKind: () => 'xiangqi' });
  assert.equal(registry.active('xiangqi').matchResetKind(), 'xiangqi');
  assert.equal(registry.active('flip').undo(), true, '行为注册表分派 undo');
  assert.ok(calls.includes('undo:2'), '委托运行时真方法');
  assert.equal(registry.active('flip').input.isLocked(), true, '输入端口委托');
  assert.equal(registry.active('flip').input.fromWorld(1, 2)[0], 1, '坐标端口委托');
  assert.equal(registry.active('action-trial').drivesOwnAI(), true, '第 3 玩法无需改主程');
  assert.equal(registry.active('action-trial').tick(0.016), true);
  assert.equal(registry.active('unknown').matchResetKind(), 'xiangqi', '未知玩法回退默认');
  // A6：默认实现 + 玩法覆盖 —— xiangqi 只声明两项，其余端口必须由默认实现补齐且可无条件调用
  const xq = registry.active('xiangqi');
  assert.equal(xq.tick(0.016), false, 'A6 未声明 tick ⇒ 默认实现返回 false（交主程默认回合泵）');
  assert.equal(xq.undo(), false, 'A6 未声明 undo ⇒ 默认实现返回 false');
  assert.equal(xq.drivesOwnAI(), false, 'A6 未声明 drivesOwnAI ⇒ 默认实现 false');
  assert.equal(xq.rejectsXiangqiWire(), false, 'A6 未声明 rejectsXiangqiWire ⇒ 默认实现 false');
  assert.equal(xq.syncControls(), false, 'A6 未声明 syncControls ⇒ 默认实现 false');
  assert.equal(xq.drivesOwnIdleFrame(), false);
  assert.equal(xq.consumesUndoWire(), false);
  assert.equal(typeof xq.leaveToDefault, 'function', 'A6 leaveToDefault 必有默认实现（可无条件调用）');
  assert.equal(registry.active('no-such-mode') !== null, true, 'A6 未知玩法也返回完整默认行为（非 null，主程无需 ?.）');
  // A5：注册表导出支持玩法枚举（注册新玩法即进入 SUPPORTED_MODES，非闭集）
  const { SUPPORTED_MODES } = awaitSupportedModes;
  assert.ok(SUPPORTED_MODES.includes('xiangqi') && SUPPORTED_MODES.includes('flip'), '内建玩法在列');
  assert.ok(SUPPORTED_MODES.includes('action-trial'), 'A5：合成第 3 玩法注册后必须出现在 SUPPORTED_MODES');
}
ok('主程解耦：ModeBehaviorRegistry 行为表分派 + 合成第 3 玩法零改主程', () => assertModeBehaviorContract());

ok('主程解耦硬门禁：main.ts 代码零 flipRuntime?.active 链式 if（仅注释可提及）', () => {
  const code = read('src/main.ts').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/flipRuntime\?\.active|flipRuntime\.active/.test(code), false,
    'main.ts 不得残留玩法布尔链式 if');
  assert.ok(code.includes('activeBehavior().tick(dt, frameTiming)'), '帧驱动须走行为表（A6 无条件调用解析行为）');
  assert.ok(code.includes('activeBehavior().syncControls()'), '控件分流须走行为表（A6 无条件调用解析行为）');
  assert.equal(/activeBehavior\(\)\?\./.test(code), false, 'A6：main.ts 不得再出现 activeBehavior()?. 的早退式调用（默认实现由注册表补齐）');
  assert.ok(code.includes("modeBehaviorRegistry.register(createFlipModeBehavior"), '玩法行为须在唯一装配点注册');
});

ok('主程解耦注入负样本 · 主程回退写死 flipRuntime?.active 早退必须被拒', () => {
  const bad = 'function pumpAI(dt: number): void { if (flipRuntime?.active) { flipRuntime.tick(dt); return; } }';
  assert.throws(() => assert.equal(/flipRuntime\?\.active/.test(bad), false, 'main.ts 不得残留玩法布尔链式 if'),
    /main\.ts 不得残留玩法布尔链式 if/);
});

ok('主程解耦 P0 回归门禁：inputGame 端口返回 null 不得 ?? 回退默认玩法（flipIndex 越界根因）', () => {
  const src = read('src/main.ts').replace(/\/\*[\s\S]*?\*\//g, '');
  const start = src.indexOf('const inputGame = {');
  const end = src.indexOf('\n};', start);
  assert.ok(start >= 0 && end > start, '找不到 inputGame 定义');
  const body = src.slice(start, end);
  assert.equal(/activeBehavior\(\)\?\.input\?\.[a-zA-Z]+\?\.\([^)]*\)\s*\?\?/.test(body), false,
    '输入端口返回值不得用 ?? 回退（null 是合法棋盘外结果）');
  assert.ok(body.includes('i?.fromWorld ? i.fromWorld(x, z) : fromWorld(x, z)'), 'fromWorld 须按端口存在性分派');
  assert.ok(body.includes('i?.pieceAt ? i.pieceAt(f, r) : gs.pieceAt(f, r)'), 'pieceAt 须按端口存在性分派');
  // 行为端口返回 null 时不得回退默认玩法实现
  const registry = new ModeBehaviorRegistry();
  registry.register({ id: 'xiangqi', input: { fromWorld: () => ({ file: 8, rank: 7 }), pieceAt: () => 'XIANGQI' } });
  registry.register({ id: 'flip', input: { fromWorld: () => null, pieceAt: () => null } });
  const flipInput = registry.active('flip').input;
  assert.equal(flipInput.fromWorld(99, 99), null, '陷棋棋盘外点击必须原样返回 null');
  assert.equal(flipInput.pieceAt(8, 7), null, '陷棋空格必须原样返回 null，不得回退 9×10');
});

ok('主程解耦 P0 注入负样本 · 输入端口 ?? 回退默认玩法必须被拒', () => {
  const bad = 'fromWorld: (x, z): any => activeBehavior()?.input?.fromWorld?.(x, z) ?? fromWorld(x, z)';
  assert.throws(() => assert.equal(/activeBehavior\(\)\?\.input\?\.[a-zA-Z]+\?\.\([^)]*\)\s*\?\?/.test(bad), false,
    '输入端口返回值不得用 ?? 回退（null 是合法棋盘外结果）'), /不得用 \?\? 回退/);
});

console.log(`\nA11Y: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'} | 违规 ${violations.length}`);
if (violations.length) for (const x of violations) console.error('  ❌ ' + x);
