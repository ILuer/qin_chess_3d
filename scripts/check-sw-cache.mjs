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
 *
 * 判据口径变更（2026-12-27，G-12 批次 A）：sw.js 本身即缓存策略文本，路由断言保留（属策略断言，
 * 与 main/hud 重构无关）；新增「版本不得低于基线 v2.1.1-20261225 + 日期合法 + 不得回退」守卫与负样本。
 * 说明：是否因内容变更而递增无法由单快照静态证明（仍属发布纪律），此处只守下限与格式。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

/** 版本下限（基线 2026-12-25，随版本递增只上调不改低） */
const MIN_SW_VERSION = { major: 2, minor: 1, patch: 1, date: '20261225' };

function parseShellVersion(s) {
  const m = s.match(/const __SHELL_VERSION__ = 'qin-chess-shell-v(\d+)\.(\d+)\.(\d+)-(\d{8})'/);
  assert.ok(m, '未找到 __SHELL_VERSION__ 或格式不符 qin-chess-shell-vX.Y.Z-YYYYMMDD');
  const v = { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), date: m[4] };
  const y = Number(v.date.slice(0, 4)), mo = Number(v.date.slice(4, 6)), d = Number(v.date.slice(6, 8));
  const dt = new Date(Date.UTC(y, mo - 1, d));
  assert.ok(dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d,
    `版本日期非法: ${v.date}`);
  return v;
}

function cmpVersion(a, b) {
  for (const k of ['major', 'minor', 'patch']) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  return a.date === b.date ? 0 : (a.date < b.date ? -1 : 1);
}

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

ok('CACHE_NAME 版本不低于基线 v2.1.1-20261225 且日期合法（不得回退）', () => {
  const v = parseShellVersion(src);
  assert.ok(cmpVersion(v, MIN_SW_VERSION) >= 0,
    `版本回退：v${v.major}.${v.minor}.${v.patch}-${v.date} < 下限 v${MIN_SW_VERSION.major}.${MIN_SW_VERSION.minor}.${MIN_SW_VERSION.patch}-${MIN_SW_VERSION.date}`);
  assert.match(src, /const CACHE_NAME = __SHELL_VERSION__;/);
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

// ── 负样本（版本守卫必须能拒）──────────────────────────────
function okNegative(name, fn) {
  try { fn(); console.error('  ❌ ' + name + '（应被拒却通过）'); process.exitCode = 1; }
  catch (e) { pass++; console.log('  ✅ [负] ' + name); }
}

okNegative('负样本：版本回退到 v2.1.0-20261224 必须被拒', () => {
  const bad = src.replace(/qin-chess-shell-v[\d.]+-\d{8}/, 'qin-chess-shell-v2.1.0-20261224');
  assert.notEqual(bad, src, '负样本替换须生效');
  const v = parseShellVersion(bad);
  assert.ok(cmpVersion(v, MIN_SW_VERSION) >= 0, '旧版本号应被拒');
});

okNegative('负样本：非法日期 20261340 必须被拒', () => {
  const bad = src.replace(/qin-chess-shell-v[\d.]+-\d{8}/, 'qin-chess-shell-v2.1.2-20261340');
  parseShellVersion(bad);
});

console.log(`\nSW-CACHE: ${pass} passed`);
