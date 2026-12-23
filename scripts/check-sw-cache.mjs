/**
 * check-sw-cache.mjs —— Service Worker 缓存策略门禁（防「新 HTML + 旧 JS/CSS」版本错配）
 *
 * 事故背景：HTML 是 network-first，而 /dist/main.js 与 /styles/main.css 无内容哈希。
 * 旧版 sw.js 对它们用 stale-while-revalidate → 新部署后首次加载拿到「新 HTML + 旧 JS」，
 * 新 HTML 里的按钮（如移动端「设置」）在旧 JS 中无绑定，点击无反应。
 *
 * 断言：
 *   1) /dist/（main.js / worker.js）路由必须是 networkFirst，禁止 staleWhileRevalidate
 *   2) /styles/ 路由必须是 networkFirst
 *   3) /dist/chunks/ 仍是 cache-first（内容哈希 = 可缓存）
 *   4) 导航请求（HTML）仍是 network-first
 *   5) CACHE_NAME 已递增且带版本号（activate 才能清理旧缓存）
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

/** 取 fetch 监听器里以 prefix 开头的那段分支代码 */
function routeBlock(prefix) {
  const re = new RegExp(`if \\(path\\.startsWith\\('${prefix.replace(/\//g, '\\/')}'\\)\\)[\\s\\S]*?\\n  \\}`);
  const m = src.match(re);
  assert.ok(m, `未找到路由分支：${prefix}`);
  return m[0];
}

console.log('── SW 缓存策略门禁 ──');

ok('CACHE_NAME 已递增到 v2.1+ 并含日期版本', () => {
  const m = src.match(/const __SHELL_VERSION__ = '([^']+)'/);
  assert.ok(m, '未找到 __SHELL_VERSION__');
  assert.match(m[1], /^qin-chess-shell-v2\.1\.\d+-\d{8}$/);
});

ok('/dist/ 非 chunk 资源走 network-first（禁止 SWR 提供旧 JS）', () => {
  const block = routeBlock('/dist/');
  assert.match(block, /networkFirst\(req\)/, '/dist/ 必须 networkFirst');
  assert.doesNotMatch(block, /staleWhileRevalidate/, '/dist/ 禁止 staleWhileRevalidate');
});

ok('/styles/ 走 network-first（禁止旧 CSS 配新 HTML）', () => {
  const block = routeBlock('/styles/');
  assert.match(block, /networkFirst\(req\)/);
  assert.doesNotMatch(block, /staleWhileRevalidate/);
});

ok('/dist/chunks/ 保持 cache-first（哈希名可缓存）', () => {
  const block = routeBlock('/dist/chunks/');
  assert.match(block, /cacheFirst\(req, RUNTIME_CACHE\)/);
});

ok('导航（HTML）保持 network-first', () => {
  assert.match(src, /req\.mode === 'navigate'[\s\S]{0,200}navigationHandler\(req\)/);
});

ok('networkFirst 离线回退同时查运行时缓存与预缓存', () => {
  const m = src.match(/async function networkFirst\(req\) \{[\s\S]*?\n\}/);
  assert.ok(m, '未找到 networkFirst');
  assert.match(m[0], /cache\.match\(req\)/);
  assert.match(m[0], /caches\.match\(req\)/);
});

console.log(`\nSW-CACHE: ${pass} passed`);
