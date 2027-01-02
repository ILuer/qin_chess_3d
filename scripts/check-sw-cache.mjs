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
 *   6) A-04/05 对账：PRECACHE_CORE 每项稳定文件真实存在（dist/* 对应 build.mjs 产物与清单），
 *      _headers 的 CSP / Cache-Control 与预缓存清单不冲突；__SHELL_VERSION__ 格式与合法日期。
 *
 * 判据口径变更（2026-12-27，G-12 批次 A）：sw.js 本身即缓存策略文本，路由断言保留（属策略断言，
 * 与 main/hud 重构无关）；新增「版本不得低于基线 v2.1.1-20261225 + 日期合法 + 不得回退」守卫与负样本。
 * 说明：是否因内容变更而递增无法由单快照静态证明（仍属发布纪律），此处只守下限与格式，
 * 不依赖「必须大于上次提交版本」的历史状态；版本递增仍由发布流程人工控制。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const headers = readFileSync(path.join(ROOT, '_headers'), 'utf8');
// P3：构建产物落在 site/（生成 index.html + site/dist/*）；干净 checkout 未构建时 index.html 回退读模板
const SITE_DIR = path.join(ROOT, process.env.BUILD_OUT || 'site');
function sitePath(rel) {
  if (rel === 'index.html') {
    const built = path.join(SITE_DIR, 'index.html');
    return existsSync(built) ? built : path.join(ROOT, 'src/index.template.html');
  }
  if (rel.startsWith('dist/')) return path.join(SITE_DIR, rel);
  return path.join(ROOT, rel);
}
const siteExists = (rel) => existsSync(sitePath(rel));
const siteReadText = (rel) => readFileSync(sitePath(rel), 'utf8');

/** 版本下限（基线 2026-12-25，随版本递增只上调不改低；非历史状态依赖） */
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

// ── A-04/05 · PRECACHE_CORE ↔ 仓库/build 产物 ↔ _headers 对账 ─────────────
/** 从 sw.js 文本提取 PRECACHE_CORE 的相对路径项 */
function parsePrecacheCore(swText) {
  const m = swText.match(/const PRECACHE_CORE = \[([\s\S]*?)\];/);
  assert.ok(m, '未找到 PRECACHE_CORE 数组');
  const entries = [...m[1].matchAll(/'(\.\/[^']+)'/g)].map(x => x[1]);
  assert.ok(entries.length >= 8, `PRECACHE_CORE 项过少：${entries.length}`);
  return entries;
}

/** 解析 _headers 中生效（非注释）的路径块与 Cache-Control 规则 */
function parseHeaderRules(headersText) {
  const rules = [];
  let current = null;
  for (const raw of headersText.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\S/.test(raw)) {
      current = raw.startsWith('/') ? { pattern: trimmed, control: '' } : null;
      if (current) rules.push(current);
    } else if (current && /^Cache-Control:/i.test(trimmed)) {
      current.control = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    }
  }
  return rules;
}

/** 命中某路径的全部规则（CF Pages 官方语义：多规则命中 = 继承全部头，同名头逗号拼接） */
function cacheControlsFor(rules, urlPath) {
  const hits = [];
  for (const r of rules) {
    const re = new RegExp('^' + r.pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    if (re.test(urlPath)) hits.push(r);
  }
  return hits;
}

/**
 * 取某路径的**唯一** Cache-Control 值；若命中 >1 条设了 Cache-Control 的规则 → 判红。
 * 依据（CF 官方文档 Headers）：命中多条规则时同名头用逗号拼接，Cache-Control 的 max-age
 * 会变成两个冲突值（RFC 9111 取首值或判 stale）。2026-12-31 线上实测 /dist/chunks/* 被
 * /dist/* + /dist/chunks/* 拼成 `…max-age=0, must-revalidate, public, max-age=31536000, immutable`。
 */
function singleCacheControlFor(rules, urlPath) {
  const hits = cacheControlsFor(rules, urlPath).filter((r) => r.control);
  assert.ok(hits.length <= 1,
    `${urlPath} 同时命中 ${hits.length} 条 Cache-Control 规则（${hits.map((r) => r.pattern).join(' + ')}）：`
    + 'CF Pages 会把同名头逗号拼接，max-age 重复成冲突指令（RFC 9111 取首值/判 stale）');
  return hits.length ? hits[0].control : '';
}

/**
 * 单一对账判据（正样本喂真实文本；注入式负样本喂坏 sw / 坏 _headers / 坏文件表）：
 *   - __SHELL_VERSION__ 格式 qin-chess-shell-vX.Y.Z-YYYYMMDD 且日期合法（无历史状态依赖）
 *   - PRECACHE_CORE 全为同源相对路径、无重复、无 .map，每项稳定文件真实存在
 *   - dist/* 对应 build.mjs 产物 + dist/assets-manifest.json 清单内文件全部存在
 *   - _headers 生效 CSP 对 'self' 放行脚本/worker/默认源；sw.js 为 no-cache；
 *     预缓存项不得命中 no-store，非内容版本化外壳不得 immutable（immutable 仅限 icons/* 纪律）
 */
function assertSwReconciliation({
  swText, headersText,
  exists = siteExists,
  readText = siteReadText
}) {
  parseShellVersion(swText); // 格式 + 日期段校验；版本递增仍由发布流程人工控制
  const core = parsePrecacheCore(swText);
  // 🔴 干净 checkout（如 CF Pages 构建）先跑 check:contract 再跑 build.mjs，
  //    此时 dist/* 尚未生成：对 dist 项校验 build.mjs 的产出声明契约；
  //    构建产物已存在时再追加真实文件与 assets-manifest.json 对账，两姿态判据均不降级。
  const buildText = readText('build.mjs');
  const buildOutputs = new Set();
  // 主 bundle 由 common.outdir + entryPoints: [resolveEntry('src/main.js')] 推导为 dist/main.js
  if (/entryPoints:\s*\[resolveEntry\('src\/main\.js'\)\]/.test(buildText)) buildOutputs.add('dist/main.js');
  // worker 为显式 outfile（build.mjs 注释：隐式 worker 在 CF Pages 构建中不可靠）
  for (const m of buildText.matchAll(/outfile:\s*path\.join\(OUTDIR,\s*'([^']+)'\)/g)) {
    buildOutputs.add(`dist/${m[1]}`);
  }
  if (/path\.join\(OUTDIR,\s*'assets-manifest\.json'\)/.test(buildText)) buildOutputs.add('dist/assets-manifest.json');
  assert.ok(buildOutputs.has('dist/main.js') && buildOutputs.has('dist/worker.js')
    && buildOutputs.has('dist/assets-manifest.json'),
    'build.mjs 必须声明产出 dist/main.js、dist/worker.js 与 dist/assets-manifest.json');
  const buildReady = exists('dist/assets-manifest.json');
  const seen = new Set();
  for (const entry of core) {
    assert.match(entry, /^\.\/(?!.*\.\.)[A-Za-z0-9._\/-]+$/, `预缓存项须为同源相对路径：${entry}`);
    assert.ok(!entry.endsWith('.map'), `预缓存不得包含 sourcemap：${entry}`);
    assert.ok(!seen.has(entry), `预缓存清单重复项：${entry}`);
    seen.add(entry);
    const rel = entry === './' ? 'index.html' : entry.slice(2);
    if (rel.startsWith('dist/')) {
      assert.ok(buildOutputs.has(rel), `预缓存 dist 项须由 build.mjs 声明产出：${entry}`);
      if (buildReady) assert.ok(exists(rel), `预缓存构建产物不存在：${entry}（对应 ${rel}）`);
    } else {
      assert.ok(exists(rel), `预缓存稳定文件不存在：${entry}（对应仓库文件 ${rel}）`);
    }
  }
  assert.ok(seen.has('./index.html') && seen.has('./dist/assets-manifest.json'),
    'PRECACHE_CORE 必须包含 ./index.html 与 ./dist/assets-manifest.json');

  if (buildReady) {
    // dist/assets-manifest.json 由 build.mjs 生成；清单内每项须真实存在且无 .map
    const manifest = JSON.parse(readText('dist/assets-manifest.json'));
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, 'assets-manifest.json.files 非空');
    assert.ok(manifest.files.includes('dist/main.js') && manifest.files.includes('dist/worker.js'),
      '构建清单须登记 dist/main.js 与 dist/worker.js');
    for (const f of manifest.files) {
      assert.ok(!f.endsWith('.map'), `构建清单不得含 .map：${f}`);
      assert.ok(exists(f), `构建清单产物不存在：${f}`);
    }
  }

  // _headers 生效 CSP 与安全缓存策略不得与预缓存清单冲突
  const active = headersText.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#'));
  const csp = active.map(l => l.trim()).find(l => l.startsWith('Content-Security-Policy:'));
  assert.ok(csp, '_headers 必须包含生效 Content-Security-Policy');
  assert.match(csp, /default-src[^;]*'self'/, 'CSP default-src 须放行同源预缓存外壳');
  assert.match(csp, /script-src[^;]*'self'/, 'CSP script-src 须放行同源 dist/main.js');
  assert.match(csp, /worker-src[^;]*'self'/, 'CSP worker-src 须放行同源 dist/worker.js');

  const rules = parseHeaderRules(headersText);
  assert.equal(singleCacheControlFor(rules, '/sw.js'), 'no-cache', 'sw.js 必须 no-cache（版本切换入口）');
  // 真实命中探针：dist 下每类产物各只能命中 1 条 Cache-Control 规则且语义正确（防重叠被 CF 拼成冲突头）
  const PROBES = [
    ['/dist/main.js', /must-revalidate/],
    ['/dist/worker.js', /must-revalidate/],
    ['/dist/assets-manifest.json', /must-revalidate/],
    ['/dist/chunks/chunk-ABC123.js', /\bimmutable\b/],
    ['/dist/denoise-worker-v8.js', /^no-cache$/],
    ['/dist/main.js.map', /no-store/]
  ];
  for (const [p, re] of PROBES) {
    const c = singleCacheControlFor(rules, p);
    assert.match(c, re, `_headers 对 ${p} 的 Cache-Control 须匹配 ${re}，当前：${c}`);
  }
  for (const entry of core) {
    const urlPath = entry === './' ? '/' : entry.slice(1);
    const control = singleCacheControlFor(rules, urlPath);
    assert.doesNotMatch(control, /no-store/, `预缓存项 ${entry} 不得被 no-store 拒绝缓存`);
    const isImmutable = /\bimmutable\b/.test(control);
    if (isImmutable) {
      assert.ok(urlPath.startsWith('/icons/'),
        `预缓存项 ${entry} 非内容版本化路径不得 immutable（与 _headers 缓存策略冲突）`);
    } else if (!urlPath.startsWith('/icons/') && !urlPath.startsWith('/vendor/')) {
      assert.match(control, /no-cache|must-revalidate/,
        `预缓存项 ${entry} 须可校验更新（no-cache/must-revalidate），当前：${control}`);
    }
  }
}

ok('A-04/05 正样本 · PRECACHE_CORE 文件/构建清单/_headers CSP 与缓存策略三方对账 + 版本格式合法', () => {
  assertSwReconciliation({ swText: src, headersText: headers });
});

// ── 负样本（版本守卫与对账判据必须能拒）──────────────────────────────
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

okNegative('负样本（注入）：PRECACHE_CORE 加一个不存在的稳定文件必须被拒', () => {
  const bad = src.replace("'./dist/worker.js',", "'./dist/worker.js',\n  './dist/does-not-exist.js',");
  assert.notEqual(bad, src, '负样本替换须生效');
  assertSwReconciliation({ swText: bad, headersText: headers });
});

okNegative('负样本（注入）：破坏 __SHELL_VERSION__ 格式（缺日期段）必须被拒', () => {
  const bad = src.replace(/qin-chess-shell-v[\d.]+-\d{8}/, 'qin-chess-shell-v2.1.1');
  assert.notEqual(bad, src, '负样本替换须生效');
  assertSwReconciliation({ swText: bad, headersText: headers });
});

okNegative('负样本（注入）：_headers 缓存策略与预缓存清单冲突（sw.js no-store）必须被拒', () => {
  const bad = headers.replace('/sw.js\n  Cache-Control: no-cache', '/sw.js\n  Cache-Control: no-store');
  assert.notEqual(bad, headers, '负样本替换须生效');
  assertSwReconciliation({ swText: src, headersText: bad });
});

okNegative('负样本（注入）：恢复 /dist/* 通用规则造成 Cache-Control 重叠（CF 拼接成冲突头）必须被拒', () => {
  const bad = headers.replace('/dist/main.js\n', '/dist/*\n  Cache-Control: public, max-age=0, must-revalidate\n\n/dist/main.js\n');
  assert.notEqual(bad, headers, '负样本替换须生效');
  assertSwReconciliation({ swText: src, headersText: bad });
});

okNegative('负样本（注入）：build.mjs 撤销 dist/worker.js 产出声明必须被拒（干净构建态判据灵敏度）', () => {
  const badBuild = readText('build.mjs').replace("outfile: path.join(OUTDIR, 'worker.js'),", 'void 0,');
  assert.notEqual(badBuild, readText('build.mjs'), '负样本替换须生效');
  assertSwReconciliation({ swText: src, headersText: headers, readText: (rel) => rel === 'build.mjs' ? badBuild : readText(rel) });
});

// ── G4 / N1 / P1：Content-Type 守卫与预缓存去重的行为门禁（从 sw.js 提取纯函数真跑）──
function loadSwPure(swText) {
  const names = ['contentTypeAllowsCache', 'pickPrecacheFromManifest', 'planManifestPrecache'];
  const fns = names.map((n) => {
    const m = swText.match(new RegExp(`function ${n}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(m, `未找到纯函数 ${n}（行为门禁依赖）`);
    return m[0];
  });
  const selfMock = { location: { origin: 'https://example.test' } };
  return new Function('self', fns.join('\n') + `\nreturn { ${names.join(', ')} };`)(selfMock);
}
const mkResp = (ct) => ({ headers: { get: (k) => (k.toLowerCase() === 'content-type' ? ct : null) } });
const mkUrl = (p) => 'https://example.test' + p;

/** 同一断言函数：正样本跑真守卫，负样本注入 N1 旧实现（/dist/ 前缀当 JS）必须被拒。 */
function assertContentTypeGuard(guard) {
  // N1 回归：dist 下 JSON 清单必须允许入缓存（旧实现按 '/dist/' 前缀判 JS 而拒收 → manifest 与 chunk 预缓存整体失效）
  assert.equal(guard(mkUrl('/dist/assets-manifest.json'), mkResp('application/json; charset=utf-8')), true,
    'N1: /dist/assets-manifest.json（application/json）必须允许入缓存');
  assert.equal(guard(mkUrl('/dist/main.js'), mkResp('text/javascript; charset=utf-8')), true, 'ESM JS 必须允许入缓存');
  assert.equal(guard(mkUrl('/dist/chunks/chunk-ABC.js'), mkResp('text/javascript')), true, 'chunk JS 必须允许入缓存');
  // 负：HTML fallback 冒充 JS/JSON/CSS 一律拒
  assert.equal(guard(mkUrl('/dist/chunks/chunk-ABC.js'), mkResp('text/html; charset=utf-8')), false, 'HTML fallback 不得冒充 JS 入缓存');
  assert.equal(guard(mkUrl('/dist/assets-manifest.json'), mkResp('text/html')), false, 'HTML fallback 不得冒充 JSON 入缓存');
  assert.equal(guard(mkUrl('/dist/main.js'), mkResp('application/json')), false, 'JSON 不得冒充 JS 入缓存');
  assert.equal(guard(mkUrl('/styles/main.css'), mkResp('text/css')), true, 'CSS 必须允许入缓存');
  assert.equal(guard(mkUrl('/styles/main.css'), mkResp('text/html')), false, 'HTML 不得冒充 CSS 入缓存');
  assert.equal(guard(mkUrl('/'), mkResp('text/html')), true, '根 HTML 必须允许入缓存');
  assert.equal(guard(mkUrl('/some/spa/missing-path'), mkResp('text/html')), false, 'SPA fallback 200 HTML 不得被当资源缓存');
}

ok('G4/N1 行为：contentTypeAllowsCache 按扩展名判 JS，dist JSON 清单可缓存、HTML 伪 JS 拒收', () => {
  const pure = loadSwPure(src);
  assertContentTypeGuard(pure.contentTypeAllowsCache);
  assert.match(src, /const isJs = \/\\\.m\?js\$\/\.test\(path\);/, 'N1: JS 判定必须按扩展名');
});

ok('G4/N1 负样本：注入旧实现（/dist/ 前缀当 JS）必须被同一断言拒绝', () => {
  const buggy = (url, resp) => {
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    const path = new URL(url, 'https://example.test').pathname;
    if (ct.includes('text/html')) return path === '/' || path.endsWith('/') || path.endsWith('/index.html');
    const isJs = /\.(?:m?js)$/.test(path) || path.startsWith('/dist/') || path.startsWith('/src/');
    if (isJs && !/\b(?:javascript|ecmascript)\b/.test(ct)) return false;
    if (path.endsWith('.css')) return ct.includes('text/css');
    if (path.endsWith('.json') || path.endsWith('manifest.webmanifest')) return ct.includes('json') || ct.includes('manifest');
    return true;
  };
  assert.throws(() => assertContentTypeGuard(buggy), /N1/);
});

function assertPrecachePlan(plan) {
  const core = ['./index.html', './dist/main.js', './dist/worker.js', './dist/assets-manifest.json'];
  const files = [
    'dist/main.js', 'dist/worker.js', 'dist/assets-manifest.json',
    'dist/chunks/a-1.js', 'dist/chunks/chunk-B2.js',
    'dist/chunks/three.webgpu-X.js', 'dist/chunks/qrScan-Y.js', 'dist/denoise-worker-v8.js',
    'dist/chunks/GLTFLoader-G7APKN27.js', 'dist/chunks/SkeletonUtils-JKGUFNYO.js'
  ];
  const out = plan(core, files);
  assert.deepEqual(out, ['./dist/chunks/a-1.js', './dist/chunks/chunk-B2.js'],
    'P1: manifest 预缓存须排除 CORE 重叠项 / 懒加载块 / 版本化 worker，并统一 ./ 前缀');
  const all = [...core, ...out];
  assert.equal(new Set(all).size, all.length, 'P1: install 期每个 URL 只能 fetch 一次（无重复）');
}

ok('G4/P1 行为：planManifestPrecache 排除 CORE 重叠项与懒加载块，install 每个 URL 只 fetch 一次', () => {
  const pure = loadSwPure(src);
  assertPrecachePlan(pure.planManifestPrecache);
  assert.match(src, /const toPrecache = planManifestPrecache\(PRECACHE_CORE, manifestFiles\);/,
    'install 必须走 planManifestPrecache 去重');
});

ok('G4/P1 负样本：预缓存不去重（CORE 重叠项二次 fetch）必须被同一断言拒绝', () => {
  const leaky = (_core, files) => files.filter(f => !f.startsWith('dist/chunks/three.webgpu-')).map(f => './' + f);
  assert.throws(() => assertPrecachePlan(leaky), /P1/);
});


// ── P1-6：sw.js 内容变更必须递增 __SHELL_VERSION__（版本号门禁化）─────────────
function swVersionOf(text) {
  const m = /const __SHELL_VERSION__ = 'qin-chess-shell-v(\d+)\.(\d+)\.(\d+)-(\d{8})'/.exec(text);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), date: m[4] } : null;
}
function normEol(s) { return String(s).replace(/\r\n/g, '\n'); }
/** 纯判据：prev→cur 内容有变则版本必须严格递增（内容未变则任意版本合法；prev 缺省=无历史基线）。 */
function checkSwVersionBump(prevText, curText) {
  if (prevText == null) return { ok: true };
  const a0 = normEol(prevText), b0 = normEol(curText);
  if (a0 === b0) return { ok: true };
  const a = swVersionOf(a0), b = swVersionOf(b0);
  if (!a || !b) return { ok: false, reason: '版本串缺失或格式不符' };
  return cmpVersion(b, a) > 0
    ? { ok: true }
    : { ok: false, reason: `sw.js 内容已变但版本未递增（${a.major}.${a.minor}.${a.patch}-${a.date} → ${b.major}.${b.minor}.${b.patch}-${b.date}）` };
}
function gitTry(args) {
  try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (e) { return null; }
}
const swBumpCheck = (() => {
  const headSw = gitTry(['show', 'HEAD:sw.js']);
  if (headSw == null) return { ok: true, skipped: true, reason: '' };   // 非 git 环境跳过（不让环境噪声误红）
  const r1 = checkSwVersionBump(headSw, src);                          // 工作区未提交改动
  if (!r1.ok) return { ok: false, reason: '未提交改动：' + r1.reason };
  if (normEol(headSw) === normEol(src)) {
    const log = gitTry(['log', '-2', '--format=%H', '--', 'sw.js']);
    const shas = log ? log.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
    if (shas.length >= 2) {
      const prevSw = gitTry(['show', `${shas[1]}:sw.js`]);
      if (prevSw != null) {
        const r2 = checkSwVersionBump(prevSw, headSw);
        if (!r2.ok) return { ok: false, reason: '最近一次提交：' + r2.reason };
      }
    }
  }
  return { ok: true, skipped: false, reason: '' };
})();

ok('P1-6 sw.js 内容变更必须递增 __SHELL_VERSION__（工作区未提交改动 + 最近一次提交；非 git 跳过）', () => {
  assert.equal(swBumpCheck.ok, true, swBumpCheck.reason || 'sw.js 变更未递增版本号');
});

ok('P1-6 正样本：内容变更且版本递增通过；内容未变兼容；无历史基线兼容', () => {
  const bumped = src.replace(/qin-chess-shell-v[\d.]+-\d{8}/, 'qin-chess-shell-v3.0.0-20270102');
  assert.notEqual(bumped, src, '替换须生效');
  assert.equal(checkSwVersionBump(src, bumped + '\n// 内容变更\n').ok, true);
  assert.equal(checkSwVersionBump(src, src).ok, true);
  assert.equal(checkSwVersionBump(null, src).ok, true);
});

okNegative('负样本（P1-6）：sw.js 内容变更而版本未递增必须被拒', () => {
  const r = checkSwVersionBump(src, src + '\n// 内容变更\n');
  assert.ok(r.ok, '版本未递增必须被拒');
});

okNegative('负样本（P1-6）：sw.js 内容变更而版本回退必须被拒', () => {
  const older = src.replace(/qin-chess-shell-v[\d.]+-\d{8}/, 'qin-chess-shell-v2.2.0-20261231');
  assert.notEqual(older, src, '替换须生效');
  const r = checkSwVersionBump(src, older + '\n// 内容变更\n');
  assert.ok(r.ok, '版本回退必须被拒');
});
console.log(`\nSW-CACHE: ${pass} passed`);
