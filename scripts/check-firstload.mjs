/**
 * check-firstload.mjs - first-screen load gate (G-01 migration 2026-12-27；P3 2026-12-31 改造)
 *
 * P3：静态根 index.html 已改为模板 src/index.template.html + 构建生成 site/index.html。
 * 覆盖两部分：
 *   A. 首屏资源提示的行为判据（纯函数，与 build.mjs 共用 scripts/site-build-plan.mjs）：
 *      - 模板必须有入口 modulepreload 与预加载锚点 <!--BUILD:PRELOAD-->；
 *      - injectModulePreloads：注入静态 chunk 链接、剔除重复入口、缺锚点/非法路径必抛错；
 *      - collectStaticImportClosure：只沿 import-statement 边（不含 dynamic-import/external）；
 *      - stripImportmapTag：移除调试用 importmap 标签；
 *      - 若 site/index.html 已构建：其 modulepreload 链接必须全部落在真实存在的文件中（≥1 个 chunk）。
 *   B. GPU 设备策略行为（render/gpuPolicy.ts 真函数，非读源码文本）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  allowWebgpuByDevice, allowWebgpuForRenderer, webgpuQueryOverride
} from '../src/render/gpuPolicy.ts';
import {
  PRELOAD_MARKER, ENTRY_HREF, stripImportmapTag, injectModulePreloads, collectStaticImportClosure
} from './site-build-plan.mjs';
import { importGraph } from './lib/static-graph.mjs';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  OK ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); console.error('  FAIL [neg] ' + name + ' (should be rejected)'); process.exitCode = 1; }
  catch { pass++; console.log('  OK [neg] ' + name); }
}
function load(rel) {
  for (const p of [path.resolve(process.cwd(), rel), path.resolve(process.cwd(), 'qin-chess-3d', rel)]) {
    try { return readFileSync(p, 'utf8'); } catch (e) { /* next */ }
  }
  throw new Error('missing ' + rel);
}
function siteRoot() {
  for (const p of [path.resolve(process.cwd(), 'site'), path.resolve(process.cwd(), 'qin-chess-3d', 'site')]) {
    if (existsSync(p)) return p;
  }
  return null;
}

const template = load('src/index.template.html');

function assertTemplateEntryPreload(html) {
  assert.match(html, /<link\s+rel="modulepreload"\s+href="dist\/main\.js"/, 'missing modulepreload for dist/main.js');
  assert.ok(html.includes(PRELOAD_MARKER), '模板缺少 P3 预加载锚点 ' + PRELOAD_MARKER);
  assert.match(html, /<script\s+type="module"\s+src="dist\/main\.js">/, '模板缺少入口 module script');
}
function assertGeneratedPreloads(html, existsFn) {
  const hrefs = [...String(html).matchAll(/<link\s+rel="modulepreload"\s+href="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(hrefs.includes(ENTRY_HREF), '生成的 index.html 必须 modulepreload 入口 ' + ENTRY_HREF);
  const chunks = hrefs.filter((h) => h !== ENTRY_HREF);
  assert.ok(chunks.length >= 1, 'P3：生成的 index.html 必须为静态 chunk 注入 modulepreload（不能只有入口）');
  for (const h of hrefs) {
    assert.match(h, /^dist\/[A-Za-z0-9._\/-]+\.js$/, '非法预加载路径：' + h);
    assert.ok(existsFn(h), '预加载目标不存在：' + h);
  }
  assert.equal(new Set(hrefs).size, hrefs.length, '预加载链接不得重复');
}

console.log('-- firstload gate --');
ok('模板 index.template.html 含入口 modulepreload + 预加载锚点 + 入口 module script', () => {
  assertTemplateEntryPreload(template);
});

ok('P3 注入器：为静态 chunk 生成 modulepreload、不重复入口、替换锚点', () => {
  const out = injectModulePreloads(template, [
    'dist/chunks/chunk-AAAA.js', 'dist/chunks/chunk-BBBB.js', ENTRY_HREF
  ]);
  assert.ok(!out.includes(PRELOAD_MARKER), '锚点须被替换');
  assert.ok(out.includes('<link rel="modulepreload" href="dist/chunks/chunk-AAAA.js" />'));
  assert.ok(out.includes('<link rel="modulepreload" href="dist/chunks/chunk-BBBB.js" />'));
  assert.equal((out.match(/<link[^>]+rel="modulepreload"[^>]+href="dist\/main\.js"/g) || []).length, 1,
    '入口预加载不得重复注入');
  assertGeneratedPreloads(out, (h) => h === ENTRY_HREF || h.startsWith('dist/chunks/'));
});

ok('P3 静态导入闭包：只沿 import-statement 边（含传递依赖），排除 dynamic-import / external', () => {
  const mf = {
    outputs: {
      'site/dist/main.js': {
        imports: [
          { path: 'site/dist/chunks/c1.js', kind: 'import-statement', external: false },
          { path: 'site/dist/chunks/dyn.js', kind: 'dynamic-import', external: false },
          { path: 'three', kind: 'import-statement', external: true }
        ]
      },
      'site/dist/chunks/c1.js': {
        imports: [{ path: 'site/dist/chunks/c2.js', kind: 'import-statement', external: false }]
      },
      'site/dist/chunks/c2.js': { imports: [] },
      'site/dist/chunks/dyn.js': { imports: [] }
    }
  };
  const keys = collectStaticImportClosure(mf, 'site/dist/main.js');
  assert.deepEqual(keys, ['site/dist/chunks/c1.js', 'site/dist/chunks/c2.js']);
});

ok('P3 去 importmap：移除外置 importmap script 但保留入口 module script', () => {
  const stripped = stripImportmapTag(template);
  assert.doesNotMatch(stripped, /<script[^>]*type="importmap"/i, 'importmap 标签须被移除');
  assert.match(stripped, /<script\s+type="module"\s+src="dist\/main\.js">/);
});

ok('P3 已构建 site/index.html：modulepreload 覆盖静态 chunk 且目标文件真实存在', () => {
  const site = siteRoot();
  if (!site) {
    // 干净 checkout（门禁先于构建）：由 bundle-budget 的隔离构建覆盖；此处仍对模板注入产物做结构断言
    const gen = injectModulePreloads(stripImportmapTag(template), ['dist/chunks/x.js']);
    assertGeneratedPreloads(gen, (h) => h === ENTRY_HREF || h === 'dist/chunks/x.js');
    console.log('     ℹ site/ 尚未构建：以模板注入产物做结构断言（构建后再跑将核对真实文件）');
    return;
  }
  const html = readFileSync(path.join(site, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script[^>]*type="importmap"/i, '生成的 index.html 不得残留 importmap 标签');
  assertGeneratedPreloads(html, (h) => existsSync(path.join(site, h)));
});

ok('GPU 优先死线：有 adapter 即可用 WebGPU（不再按移动/触屏/省流/窄屏拦回 WebGL）', () => {
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 1280 }), true);
  assert.equal(allowWebgpuByDevice({ search: '', saveData: true, coarsePointer: false, viewportWidth: 1280 }), true, '省流模式不阻止 GPU');
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: true, viewportWidth: 1280 }), true, '触屏/移动不阻止 GPU');
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 390 }), true, '窄屏不阻止 GPU');
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 0 }), true);
});

ok('renderer gate: no-WebGL device still allows WebGPU fallback', () => {
  assert.equal(allowWebgpuForRenderer(false, false), true);
  assert.equal(allowWebgpuForRenderer(false, true), false);
  assert.equal(allowWebgpuForRenderer(true, true), true);
});

ok('force override ?webgpu=1 / ?webgpu=0 beats device policy', () => {
  assert.equal(webgpuQueryOverride('?webgpu=1'), true);
  assert.equal(webgpuQueryOverride('?webgpu=0'), false);
  assert.equal(webgpuQueryOverride('?webgpu=2'), null);
  assert.equal(allowWebgpuByDevice({ search: '?webgpu=1&x=1', saveData: true, coarsePointer: true, viewportWidth: 390 }), true);
  assert.equal(allowWebgpuByDevice({ search: '?webgpu=0', saveData: false, coarsePointer: false, viewportWidth: 1920 }), false);
});

ok('jsQR/qrScan 首屏隔离（结构·esbuild 依赖图）：hud 动态 import 懒加载；main/hud 静态闭包均不含 qrScan/jsqr', () => {
  const gh = importGraph('src/ui/hud.ts');
  const staticH = [...gh.staticReachable('src/ui/hud.ts')];
  assert.equal(staticH.some((p) => /qrScan|jsqr/i.test(p)), false, 'hud 静态闭包不得含 qrScan/jsqr');
  const dynH = gh.dynamicChunkInputs('src/ui/hud.ts');
  assert.ok(dynH.some((d) => d.inputs.some((p) => p.includes('src/ui/qr/qrScan.ts'))),
    'hud 须以动态 import 懒加载 qrScan chunk');
  const gm = importGraph('src/main.ts');
  const staticM = [...gm.staticReachable('src/main.ts')];
  assert.equal(staticM.some((p) => /qrScan|jsqr/i.test(p)), false, 'main 静态闭包不得含 qrScan/jsqr');
  const directM = gm.edges.filter((e) => e.from === 'src/main.ts' && /qrScan|jsqr/i.test(e.to));
  assert.equal(directM.length, 0, 'main 不得直接 import（静态/动态）qrScan/jsqr（懒加载由 hud 负责）');
});

okNeg('neg: 模板缺少入口 modulepreload 必须被拒', () => {
  assertTemplateEntryPreload(template.replace(/<link\s+rel="modulepreload"[^>]*>/, ''));
});
okNeg('neg: 模板缺少预加载锚点必须被拒（build 无法注入）', () => {
  injectModulePreloads(template.split(PRELOAD_MARKER).join(''), ['dist/chunks/x.js']);
});
okNeg('neg: 非法预加载路径（越界/非 dist js）必须被拒', () => {
  injectModulePreloads(template, ['../evil.js']);
});
okNeg('neg: 含引号/事件的非法预加载路径必须被拒', () => {
  injectModulePreloads(template, ['dist/chunks/a.js" onclick="x']);
});
okNeg('neg: 生成的 html 只有入口没有 chunk preload 必须被拒（P3 回归）', () => {
  assertGeneratedPreloads(template, () => true);
});
okNeg('neg: 预加载目标不存在必须被拒', () => {
  const gen = injectModulePreloads(template, ['dist/chunks/missing.js']);
  assertGeneratedPreloads(gen, (h) => h === ENTRY_HREF);
});
okNeg('neg: 注入动态导入当作静态闭包必须被拒', () => {
  const keys = collectStaticImportClosure({
    outputs: {
      'site/dist/main.js': { imports: [{ path: 'site/dist/chunks/dyn.js', kind: 'dynamic-import', external: false }] },
      'site/dist/chunks/dyn.js': { imports: [] }
    }
  }, 'site/dist/main.js');
  // 错误的规格（把 dynamic-import 也当静态闭包）必须被断言拒绝；真实现返回 [] → 此处抛错即通过负样本
  assert.deepEqual(keys, ['site/dist/chunks/dyn.js'], '动态导入不得进入静态预加载闭包');
});
okNeg('neg: no-WebGL device rejected from WebGPU fallback must be rejected', () => {
  assert.equal(allowWebgpuForRenderer(false, false), false);
});
okNeg('neg: ?webgpu=0 强制降级必须压过 GPU 优先默认', () => {
  assert.equal(allowWebgpuByDevice({ search: '?webgpu=0', saveData: false, coarsePointer: false, viewportWidth: 1920 }), true);
});
okNeg('neg: desktop default blocked from WebGPU must be rejected', () => {
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 1920 }), false);
});

console.log('\nFIRSTLOAD: ' + pass + ' passed');
