#!/usr/bin/env node
/**
 * check-publish-surface.mjs —— 发布面收口与安全响应头门禁（S2 / S7 · P3 全面构建改造）
 *
 * 背景（P3）：旧模型是「CF Pages 以仓库根为输出目录」→ 需要 `_redirects` 把敏感路径 302 出站，
 * 且未知路径被 SPA fallback 200 HTML 吞掉。新模型：build.mjs 产出唯一部署目录 site/，
 * 仓库根不再对外；site/ 只含生成的 index.html + dist/ + 静态白名单拷贝。
 *
 * 断言：
 *   1) 构建拷贝白名单（scripts/site-build-plan.mjs）不含敏感目录/文件（src/scripts/tools/package.json/.map）；
 *   2) 若 site/ 已构建：目录内零禁止文件、必需文件齐全、生成 index.html 无 importmap 残留、
 *      本地资源引用全部存在；
 *   3) `_redirects` 不再承载收口职责（零活动规则；敏感路径由 site/ 不存在天然 404）；
 *   4) `404.html` 零 inline script/style/on*；模板无 inline script/style/on*；
 *   5) `_headers` 含 CSP(upgrade-insecure-requests / base-uri / 无 unsafe-inline) + COOP + Permissions-Policy + nosniff；
 *   6) 注入式负样本：白名单混入 package.json / site 混入 src/main.ts / _redirects 误伤公开资源 /
 *      CSP 回退 unsafe-inline / 404 含 inline script / 模板含 inline script 必须被同一断言拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STATIC_COPY_DIRS, STATIC_COPY_FILES, findForbiddenOutputs
} from './site-build-plan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

/** 解析 _redirects 为 { source, dest, code } 列表（支持单个 * splat） */
function parseRedirects(text) {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    rules.push({ source: parts[0], dest: parts[1], code: parts[2] ? Number(parts[2]) : 302 });
  }
  return rules;
}

/** 新模型：site/ 不含敏感文件 → _redirects 不应有任何活动规则（避免 302 掩盖真实 404 或误伤产物） */
function assertNoActiveRedirects(redirectsText) {
  const rules = parseRedirects(redirectsText);
  assert.equal(rules.length, 0, `P3: _redirects 不应再有活动规则（敏感路径由 site/ 天然 404）：${JSON.stringify(rules.slice(0, 3))}`);
}

function assert404Page(html) {
  assert.match(html, /<title>[^<]*404/i, '404.html 须带 404 标题');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, '404.html 不得含 inline <script>（CSP 零 unsafe-inline）');
  assert.doesNotMatch(html, /\sstyle\s*=/i, '404.html 不得含 inline style 属性');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '404.html 不得含 on*= 事件属性');
}

function assertNoInlineSources(html, label) {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${label} 不得含 inline <script>`);
  assert.doesNotMatch(html, /<style[\s>]/i, `${label} 不得含 inline <style>`);
  assert.doesNotMatch(html, /\sstyle\s*=/i, `${label} 不得含 style 属性`);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${label} 不得含 on*= 事件属性`);
}

function assertSecurityHeaders(headersText) {
  const active = headersText.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).map((l) => l.trim());
  const csp = active.find((l) => l.startsWith('Content-Security-Policy:'));
  assert.ok(csp, '缺少 Content-Security-Policy');
  assert.match(csp, /upgrade-insecure-requests/, 'S7: CSP 须含 upgrade-insecure-requests');
  assert.match(csp, /base-uri 'none'/, 'CSP 须含 base-uri \'none\'');
  assert.doesNotMatch(csp, /'unsafe-inline'/, 'CSP 不得含 unsafe-inline');
  assert.ok(active.some((l) => /^Cross-Origin-Opener-Policy:\s*same-origin/i.test(l)), 'S7: 须下发 COOP same-origin');
  // COEP 跨源隔离（COOP same-origin + COEP require-corp → crossOriginIsolated → SharedArrayBuffer → ORT 多线程）
  assert.ok(active.some((l) => /^Cross-Origin-Embedder-Policy:\s*require-corp/i.test(l)),
    'COEP: 须下发 Cross-Origin-Embedder-Policy: require-corp（跨源隔离）');
  assert.ok(active.some((l) => /^Cross-Origin-Resource-Policy:\s*same-origin/i.test(l)),
    'CORP: 须下发 Cross-Origin-Resource-Policy: same-origin（防外站嵌入我方资源）');
  assert.ok(active.some((l) => /^Permissions-Policy:/i.test(l)), '须下发 Permissions-Policy');
  assert.ok(active.some((l) => /^X-Content-Type-Options:\s*nosniff/i.test(l)), '须下发 nosniff');
}

/** 构建拷贝白名单与产物禁止清单（静态部分：干净 checkout 也成立） */
function assertCopyPlan() {
  const all = [...STATIC_COPY_DIRS, ...STATIC_COPY_FILES];
  const bad = findForbiddenOutputs(all);
  assert.deepEqual(bad, [], `静态拷贝白名单混入禁止文件：${bad.join(', ')}`);
  for (const req of ['styles', 'icons', 'assets', 'vendor/ort-1.20.1']) {
    assert.ok(STATIC_COPY_DIRS.includes(req), `拷贝目录白名单缺少 ${req}`);
  }
  for (const req of ['manifest.webmanifest', '404.html', '_headers', 'sw.js']) {
    assert.ok(STATIC_COPY_FILES.includes(req), `拷贝文件白名单缺少 ${req}`);
  }
  assert.equal(STATIC_COPY_DIRS.includes('vendor/three-r185'), false, 'vendor/three-r185 进运行时产物无必要（three 已打包）');
  assert.equal(STATIC_COPY_FILES.includes('importmap.json'), false, 'importmap.json 仅调试用，不进 site');
  // 正样本：合法产物列表 → 无违规
  assert.deepEqual(findForbiddenOutputs([
    'index.html', 'dist/main.js', 'dist/chunks/chunk-ABC.js', 'styles/main.css',
    'vendor/ort-1.20.1/ort.wasm.min.mjs', 'assets/audio/foley/rook.idle.wav'
  ]), []);
}

/** 对已构建 site/ 的目录断言（未构建则跳过，由构建期 findForbiddenOutputs 硬断言兜底） */
function assertSiteDir(siteDir) {
  const files = [];
  const walk = (dir) => {
    for (const n of fs.readdirSync(dir)) {
      const fp = path.join(dir, n);
      if (fs.statSync(fp).isDirectory()) walk(fp);
      else files.push(path.relative(siteDir, fp).split(path.sep).join('/'));
    }
  };
  walk(siteDir);
  const forbidden = findForbiddenOutputs(files);
  assert.deepEqual(forbidden, [], `site/ 出现禁止发布的文件：${forbidden.join(', ')}`);
  for (const req of ['index.html', 'sw.js', '_headers', '404.html', 'manifest.webmanifest',
    'dist/main.js', 'dist/assets-manifest.json', 'styles/main.css']) {
    assert.ok(files.includes(req), `site/ 缺少必需文件：${req}`);
  }
  const html = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script[^>]*type="importmap"/i, '生成的 index.html 不得残留 importmap 标签');
  assertNoInlineSources(html, '生成的 site/index.html');
  // 本地资源引用（href/src 相对路径）必须都能在 site/ 内找到（排除外链/#/data:）
  for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const ref = m[1];
    if (/^(?:https?:|wss?:|data:|blob:|#|mailto:)/i.test(ref)) continue;
    const clean = ref.split('?')[0].split('#')[0].replace(/^\.\//, '').replace(/^\//, '');
    if (!clean) continue;
    assert.ok(fs.existsSync(path.join(siteDir, clean)), `生成的 index.html 引用不存在：${ref}`);
    assert.equal(/^(?:src|scripts|tools)\//.test(clean), false, `生成的 index.html 不得引用仓库源码目录：${ref}`);
  }
}

const redirectsText = read('_redirects');
const headersText = read('_headers');
const page404 = read('404.html');
const template = read('src/index.template.html');
const siteDir = path.join(ROOT, process.env.BUILD_OUT || 'site');
const siteBuilt = fs.existsSync(path.join(siteDir, 'index.html'));

ok('P3 发布面：静态拷贝白名单零敏感文件（src/scripts/tools/package.json/.map 一律不拷贝）', () => {
  assertCopyPlan();
});
ok('P3 发布面：_redirects 零活动规则（敏感路径由 site/ 天然 404，不再用 302 遮罩）', () => {
  assertNoActiveRedirects(redirectsText);
});
ok('P3 发布面：404.html 存在且零 inline script/style/on*；模板零 inline script/style/on*', () => {
  assert404Page(page404);
  assertNoInlineSources(template, '模板 index.template.html');
});
ok('S7 安全头：CSP 含 upgrade-insecure-requests 且零 unsafe-inline；COOP/Permissions-Policy/nosniff 已下发', () => {
  assertSecurityHeaders(headersText);
});
ok('P3 已构建 site/：目录零禁止文件、必需文件齐全、生成 HTML 引用全部可解析', () => {
  if (!siteBuilt) {
    // 干净 checkout（门禁先于构建）：以白名单/禁止清单静态断言代替；构建期 build.mjs 有同口径硬断言
    assertCopyPlan();
    console.log('     ℹ site/ 尚未构建：以静态白名单断言代替目录对账（build 后会核对真实目录）');
    return;
  }
  assertSiteDir(siteDir);
});

okNeg('负样本（注入）：拷贝白名单混入 package.json 必须被拒', () => {
  assert.ok(findForbiddenOutputs([...STATIC_COPY_FILES, 'package.json']).includes('package.json'));
  const bad = [...STATIC_COPY_DIRS, ...STATIC_COPY_FILES, 'package.json'];
  assert.notDeepEqual(findForbiddenOutputs(bad), []);
});
okNeg('负样本（注入）：site 产物混入 src/main.ts 或 sourcemap 必须被识别为禁止', () => {
  const bad = findForbiddenOutputs(['index.html', 'src/main.ts', 'dist/main.js.map']);
  assert.deepEqual(bad, ['dist/main.js.map', 'src/main.ts']);
});
okNeg('负样本（注入）：_redirects 出现 /dist/* 重定向（302 掩盖/误伤）必须被拒', () => {
  const bad = redirectsText + '\n/dist/* / 302\n';
  assert.throws(() => assertNoActiveRedirects(bad), /_redirects 不应再有活动规则/);
});
okNeg('负样本（注入）：_redirects 出现 /package.json 302 遮罩必须被拒', () => {
  const bad = redirectsText + '\n/package.json / 302\n';
  assert.throws(() => assertNoActiveRedirects(bad), /_redirects 不应再有活动规则/);
});
okNeg('负样本（注入）：CSP 回退 unsafe-inline 必须被拒', () => {
  const bad = headersText.replace("script-src 'self' 'wasm-unsafe-eval'", "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'");
  assert.notEqual(bad, headersText, '负样本替换须生效');
  assert.throws(() => assertSecurityHeaders(bad), /unsafe-inline/);
});
okNeg('负样本（注入）：去掉 upgrade-insecure-requests 必须被拒', () => {
  const bad = headersText.replace('; upgrade-insecure-requests', '');
  assert.notEqual(bad, headersText, '负样本替换须生效');
  assert.throws(() => assertSecurityHeaders(bad), /upgrade-insecure-requests/);
});
okNeg('负样本（注入）：去掉 COEP（跨源隔离失效 → ORT 多线程不可用）必须被拒', () => {
  const bad = headersText.replace(/^\s*Cross-Origin-Embedder-Policy:.*\n?/m, '');
  assert.notEqual(bad, headersText, '负样本替换须生效');
  assert.throws(() => assertSecurityHeaders(bad), /Cross-Origin-Embedder-Policy/);
});
okNeg('负样本（注入）：COEP 放宽成 unsafe-none 必须被拒', () => {
  const bad = headersText.replace('Cross-Origin-Embedder-Policy: require-corp', 'Cross-Origin-Embedder-Policy: unsafe-none');
  assert.notEqual(bad, headersText, '负样本替换须生效');
  assert.throws(() => assertSecurityHeaders(bad), /Cross-Origin-Embedder-Policy/);
});
okNeg('负样本（注入）：去掉 CORP 必须被拒', () => {
  const bad = headersText.replace(/^\s*Cross-Origin-Resource-Policy:.*\n?/m, '');
  assert.notEqual(bad, headersText, '负样本替换须生效');
  assert.throws(() => assertSecurityHeaders(bad), /Cross-Origin-Resource-Policy/);
});
okNeg('负样本（注入）：404.html 含 inline script 必须被拒', () => {
  const bad = page404.replace('</body>', '<script>alert(1)</script></body>');
  assert.notEqual(bad, page404, '负样本替换须生效');
  assert.throws(() => assert404Page(bad), /inline <script>/);
});
okNeg('负样本（注入）：模板含 inline script 必须被拒', () => {
  const bad = template.replace('</body>', '<script>alert(1)</script></body>');
  assert.notEqual(bad, template, '负样本替换须生效');
  assert.throws(() => assertNoInlineSources(bad, '模板'), /inline <script>/);
});

console.log(`\n[PUBLISH-SURFACE] PASS pos=${pos} neg=${neg}`);
