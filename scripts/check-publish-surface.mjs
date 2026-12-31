#!/usr/bin/env node
/**
 * check-publish-surface.mjs —— 发布面收口与安全响应头门禁（深度分析 S2 / S7）
 *
 * 背景：CF Pages 以仓库根为输出目录托管，整目录（package.json / build.mjs / src/* / scripts/*）可被公开下载；
 * 且 CSP 缺 upgrade-insecure-requests / COOP。
 * 断言：
 *   1) `_redirects` 存在，且对敏感路径（依赖清单/构建脚本/tsconfig/src/scripts/tools）全部命中重定向；
 *   2) `_redirects` 不得误伤公开资源（/、/index.html、sw.js、importmap.json、styles/dist/vendor/assets/icons）；
 *   3) `404.html` 存在，未知路径不再被 SPA fallback 以 200 HTML 吞掉；且 404.html 零 inline script/style；
 *   4) `_headers` 含 upgrade-insecure-requests 与 Cross-Origin-Opener-Policy，且零 'unsafe-inline'；
 *   5) 注入式负样本：删掉任一敏感重定向 / 误伤公开资源 / CSP 回退 unsafe-inline 必须被同一断言拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function matchesSource(source, urlPath) {
  if (!source.includes('*')) return source === urlPath;
  const [head, tail] = source.split('*');
  return urlPath.startsWith(head) && urlPath.endsWith(tail || '') && urlPath.length >= head.length + (tail || '').length;
}

function redirectFor(rules, urlPath) {
  return rules.find((r) => matchesSource(r.source, urlPath)) || null;
}

const SENSITIVE = [
  '/package.json', '/package-lock.json', '/build.mjs', '/tsconfig.json',
  '/src/main.ts', '/src/net/signalTransport.ts', '/scripts/check-chat.mjs', '/tools/anything.mjs',
  '/.github/workflows/deploy.yml'
];
const PUBLIC = [
  '/', '/index.html', '/404.html', '/manifest.webmanifest', '/sw.js', '/importmap.json',
  '/styles/main.css', '/styles/critical.css', '/dist/main.js', '/dist/assets-manifest.json',
  '/dist/chunks/chunk-ABC.js', '/vendor/three-r185/three.module.js', '/vendor/ort-1.20.1/ort-wasm-simd-threaded.wasm',
  '/assets/audio/foley/rook.idle.wav', '/icons/icon-192.png'
];

/** 同一断言函数：正样本跑真 _redirects，负样本注入坏文件必须被拒。 */
function assertRedirects(redirectsText) {
  const rules = parseRedirects(redirectsText);
  assert.ok(rules.length >= 5, '_redirects 规则过少');
  for (const p of SENSITIVE) {
    const r = redirectFor(rules, p);
    assert.ok(r, `S2: 敏感路径未被收口：${p}`);
    assert.ok([301, 302, 303, 307, 308].includes(r.code), `S2: ${p} 规则状态码须为 3xx（CF Pages _redirects 仅支持重定向），实得 ${r.code}`);
  }
  for (const p of PUBLIC) {
    const r = redirectFor(rules, p);
    assert.equal(r, null, `S2: 公开资源被误伤：${p} → ${r && r.dest}`);
  }
}

function assert404Page(html) {
  assert.match(html, /<title>[^<]*404/i, '404.html 须带 404 标题');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, '404.html 不得含 inline <script>（CSP 零 unsafe-inline）');
  assert.doesNotMatch(html, /\sstyle\s*=/i, '404.html 不得含 inline style 属性');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '404.html 不得含 on*= 事件属性');
}

function assertSecurityHeaders(headersText) {
  const active = headersText.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).map((l) => l.trim());
  const csp = active.find((l) => l.startsWith('Content-Security-Policy:'));
  assert.ok(csp, '缺少 Content-Security-Policy');
  assert.match(csp, /upgrade-insecure-requests/, 'S7: CSP 须含 upgrade-insecure-requests');
  assert.match(csp, /base-uri 'none'/, 'CSP 须含 base-uri \'none\'');
  assert.doesNotMatch(csp, /'unsafe-inline'/, 'CSP 不得含 unsafe-inline');
  assert.ok(active.some((l) => /^Cross-Origin-Opener-Policy:\s*same-origin/i.test(l)), 'S7: 须下发 COOP same-origin');
  assert.ok(active.some((l) => /^Permissions-Policy:/i.test(l)), '须下发 Permissions-Policy');
  assert.ok(active.some((l) => /^X-Content-Type-Options:\s*nosniff/i.test(l)), '须下发 nosniff');
}

const redirectsText = read('_redirects');
const headersText = read('_headers');
const page404 = read('404.html');

ok('S2 发布面：_redirects 对依赖清单/构建脚本/src/scripts/tools 全命中 3xx，且不误伤公开资源', () => {
  assertRedirects(redirectsText);
});
ok('S2 未知路径：404.html 存在且零 inline script/style/on*', () => {
  assert404Page(page404);
});
ok('S7 安全头：CSP 含 upgrade-insecure-requests 且零 unsafe-inline；COOP/Permissions-Policy/nosniff 已下发', () => {
  assertSecurityHeaders(headersText);
});

okNeg('负样本（注入）：删除 /package.json 重定向必须被拒', () => {
  const bad = redirectsText.split(/\r?\n/).filter((l) => !l.trim().startsWith('/package.json ')).join('\n');
  assert.notEqual(bad, redirectsText, '负样本替换须生效');
  assert.throws(() => assertRedirects(bad), /敏感路径未被收口：\/package\.json/);
});
okNeg('负样本（注入）：新增 /dist/* 重定向误伤公开产物必须被拒', () => {
  const bad = redirectsText + '\n/dist/* / 302\n';
  assert.throws(() => assertRedirects(bad), /公开资源被误伤：\/dist\/main\.js/);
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
okNeg('负样本（注入）：404.html 含 inline script 必须被拒', () => {
  const bad = page404.replace('</body>', '<script>alert(1)</script></body>');
  assert.notEqual(bad, page404, '负样本替换须生效');
  assert.throws(() => assert404Page(bad), /inline <script>/);
});

console.log(`\n[PUBLISH-SURFACE] PASS pos=${pos} neg=${neg}`);
