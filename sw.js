/**
 * sw.js —— 秦风·3D 中国象棋 Service Worker（release-ops-lead · L1 PWA）
 *
 * 版本 v2：适配 H4 构建迁移（esbuild 产物 dist/，index.html 入口 = dist/main.js）。
 *
 * 设计原则：
 *   1) 生产结构 = dist/ 构建产物（main.js + worker.js + chunks/*.js 哈希名）
 *      + 静态外壳（index.html / styles / icons / manifest）。
 *   2) 预缓存来源分为两段：
 *        - PRECACHE_CORE：稳定文件名（外壳 + dist/main.js + dist/worker.js）
 *        - dist/assets-manifest.json：由 build.mjs 生成的构建产物清单（chunks 哈希名）
 *          → sw.js 在 install 时读取并预缓存清单内文件（除 three.webgpu-* 懒加载 chunk）。
 *        - 若 assets-manifest.json 缺失（构建未升级），回退只预缓存 CORE，chunk 走运行时缓存。
 *   3) 路由（v2.1 版）：
 *        - index.html（navigate）         network-first，离线回退缓存
 *        - /dist/main.js、/dist/worker.js  network-first（固定文件名，构建会变内容）
 *        - /styles/*                       network-first（无内容哈希，与 HTML 强耦合）
 *        - /dist/chunks/*                  cache-first（哈希名 = 内容寻址，可 immutable）
 *        - /src/*                          stale-while-revalidate（调试/冒烟用 src 直跑）
 *        - /vendor/*、/icons/*             cache-first（与 _headers immutable 纪律一致）
 *        - /manifest.webmanifest           network-first
 *        - 跨域 / 其它                     直通
 *      ⚠ v2.1 把 main.js / worker.js / styles 从 SWR 改为 network-first：
 *         HTML 是 network-first，而 JS/CSS 无内容哈希；SWR 会让「新部署后的首次加载」
 *         拿到「新 HTML + 旧 JS/CSS」——旧 JS 不认识新 HTML 里的按钮（实际踩坑：
 *         移动端新增的「设置」按钮点击无反应），且旧 CSS 缺新面板样式。故在线一律走网络，
 *         离线才回退缓存。
 *   4) CACHE_NAME 版本号每次内容变更必须递增；activate 清理旧版本。
 *   5) skipWaiting + clients.claim（SW 首部署红线）。
 *
 * 预缓存维护规则（重要）：
 *   - 任何新增稳定文件 → 加到 PRECACHE_CORE。
 *   - 任何构建产物变更 → build.mjs 负责写 dist/assets-manifest.json；sw.js 自动跟随，不手改。
 *   - three.webgpu-* 是懒加载 chunk（L5 方案一，仅 WebGPU 设备加载）→ 显式不预缓存，
 *     由 /dist/chunks/* cache-first 在首次请求时按需缓存（WebGL 用户永不下载）。
 *   - icons/* 改内容必须改文件名（与 vendor immutable 同一纪律）。
 *   - 部署模式切换（见 docs/build-migration.md §7）不影响本 sw.js 逻辑。
 */
// 版本号：**每次构建产物内容变更必须递增**（activate 时按此清理旧版本缓存）。
// v2.0.1-20260912：构建改为生产档位（minify + 关闭 sourcemap）→ dist/main.js 与
//   chunks 全体变更，且 assets-manifest.json 改为「仅列本次真实产物」（不再含陈旧 chunk）。
// v2.0.5-20260921：Task M-05 棋子模型资产化落地（新增 src/render/accessories.ts 槽位契约 +
//   src/render/pieceVariants.ts 变体几何 + pieceFactory 可选 variantSet 管线）→ dist/main.js 变更；
//   线上默认行为不变（默认 variantSet=undefined 走原几何路径）。
// v2.0.6-20260921：Task M-06 棋子穿模/异常分离「全量残余」修复（K.banner/K.crown/A.arms/C.cart
//   四关节 pivot 校正 + K 座屏缝焊接 + R.wheelL/R 移出配件白名单回收 8 dc）→ dist/main.js 变更；
//   除有意修复项外静态外观与 M-05 一致（pivot 修正静默、换装缺省路径不变）。
// v2.1.0-20261224：修复「新 HTML + 旧 JS/CSS」版本错配（新部署后首次加载点了新按钮没反应）：
//   /dist/main.js、/dist/worker.js、/styles/* 由 SWR 改为 network-first；并递增缓存版本清旧缓存。
// v2.1.2-20261231（深度分析整改）：
//   - 首访预缓存改 cache:'no-cache'（条件请求，命中 HTTP 缓存返 304，不再 'reload' 绕缓存重复下载 ~1.7MB JS，P1）；
//   - assets-manifest.json 只在 install 拉一次（原 PRECACHE_CORE + fetchAssetManifest 双拉）；
//   - cache.put 前校验 Content-Type（缺失路径 200 HTML fallback 绝不当 JS/CSS 入缓存，R-10）；
//   - activate 保留上一代 N-1 缓存（长会话中途部署不被熔掉旧 chunk，R-10）；
//   - denoise-worker-* 不预缓存（其 _headers 为 no-cache，由 network-first 兜底，R-15）。
// v2.1.3-20261231（深度分析二轮 N1/P1）：
//   - contentTypeAllowsCache 的 JS 判定改按扩展名（.js/.mjs），去掉 /dist/、/src/ 目录前缀 —— 原实现把
//     dist/assets-manifest.json 误判为「必须是 JS」而拒收，manifest 不入缓存且其驱动的 chunk 预缓存整体失效；
//   - install 预缓存去重：PRECACHE_CORE 已包含的 URL（main.js/worker.js/assets-manifest.json）不再被
//     manifest 清单二次 fetch（planManifestPrecache 纯函数，check-sw-cache 行为断言）。
// v2.2.0-20261231（P3 全面构建）：构建产物改为唯一部署目录 site/（生成的 index.html + site/dist/*），
//   预缓存清单与路由语义不变；版本递增确保旧缓存被清理并重新预缓存新站点的 index.html。
// v2.2.1-20270101（COEP 跨源隔离）：_headers 新增 COEP require-corp + CORP same-origin；
//   页面进入 require-corp 后 Worker 脚本响应必须自带 COEP 头，旧缓存/SW 缓存里的无头响应会被拦，
//   故 AI/降噪 Worker URL 加 ?v=2 版本号绕开旧缓存；本版本仅用于推动 SW 更新换代。
const __SHELL_VERSION__ = 'qin-chess-shell-v2.2.1-20270101';
const CACHE_NAME = __SHELL_VERSION__;

// 稳定文件名的应用外壳（不含构建哈希 chunk）
const PRECACHE_CORE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './styles/main.css',

  // 图标
  './icons/icon-192.png',
  './icons/icon-512.png',

  // H4 构建产物（固定文件名）
  './dist/main.js',
  './dist/worker.js',

  // 构建产物清单（build.mjs 生成；缺失时 install 会回退 CORE-only）
  './dist/assets-manifest.json'
];

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

const PRECACHE_CACHE = CACHE_NAME;
const RUNTIME_CACHE = `${CACHE_NAME}-runtime`;

function isCacheableRequest(req) {
  if (req.method !== 'GET') return false;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return false; // 跨域直通
  return true;
}

/**
 * R-10：入缓存前的 Content-Type 守卫。
 * 静态托管对缺失路径返回 200 index.html（SPA fallback），若只看 resp.ok 会把 HTML
 * 存成 `<旧哈希>.js` 并长期命中。按请求扩展名要求响应类型匹配，HTML 永不冒充 JS/CSS/JSON。
 */
function contentTypeAllowsCache(url, resp) {
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  const path = new URL(url, self.location.origin).pathname;
  if (ct.includes('text/html')) {
    return path === '/' || path.endsWith('/') || path.endsWith('/index.html');
  }
  // 按扩展名判 JS：/dist/ 下既有 .js 也有 assets-manifest.json，按目录前缀判会把 JSON 清单
  // 误当作「必须是 JS」而拒收（N1）；/src/ 下同样可能是 .json 等非 JS 资源。
  const isJs = /\.m?js$/.test(path);
  if (isJs && !/\b(?:javascript|ecmascript)\b/.test(ct)) return false;
  if (path.endsWith('.css')) return ct.includes('text/css');
  if (path.endsWith('.json') || path.endsWith('.webmanifest')) {
    return ct.includes('json') || ct.includes('manifest');
  }
  return true;
}

/** 预缓存单个 URL（失败不阻塞其它文件）；no-cache = 条件请求，命中 HTTP 缓存返 304 不重下正文 */
async function precacheOne(cache, url) {
  try {
    const resp = await fetch(url, { cache: 'no-cache' });
    if (resp && resp.ok && contentTypeAllowsCache(url, resp)) {
      await cache.put(url, resp);
      return true;
    }
    console.warn('[SW] 预缓存失败：', url, resp && resp.status);
  } catch (e) {
    console.warn('[SW] 预缓存异常：', url, e && e.message);
  }
  return false;
}

/** 构建清单中需要预缓存的文件（排除懒加载块与版本化 Worker） */
function pickPrecacheFromManifest(files) {
  return files.filter((f) => {
    const base = f.split('/').pop() || '';
    // three.webgpu-*.js 仅 WebGPU 设备加载；qrScan-*.js 仅点扫码按钮时按需 import；
    // GLTFLoader-*.js / SkeletonUtils-*.js 仅 glbAssembly 动态 import（GLB spike 切片）；
    // 以上均不在 install 阶段预缓存（首次加载后由 /dist/ networkFirst 运行时缓存），
    // 并与 scripts/bundle-budget.mjs 的 PRECACHE_EXCLUDED_PREFIXES 保持同一口径（P6）。
    // denoise-worker-* 在 _headers 为 no-cache（随降噪迭代升版本号），不预缓存（R-15）
    return !base.startsWith('three.webgpu-') && !base.startsWith('qrScan-')
      && !base.startsWith('GLTFLoader-') && !base.startsWith('SkeletonUtils-')
      && !base.startsWith('denoise-worker-');
  });
}

/**
 * P1：install 期预缓存计划 —— PRECACHE_CORE 已在首段单独 fetch，manifest 清单里与其重叠的
 * URL（main.js / worker.js / assets-manifest.json）不得再次 fetch；返回统一 './' 前缀且去重的列表。
 */
function planManifestPrecache(coreUrls, files) {
  const norm = (f) => (f.startsWith('/') || f.startsWith('./') ? f : './' + f);
  const seen = new Set(coreUrls.map(norm));
  const out = [];
  for (const f of pickPrecacheFromManifest(files)) {
    const u = norm(f);
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 安装：预缓存应用外壳 + 构建产物
// ---------------------------------------------------------------------------

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(PRECACHE_CACHE);
    const MANIFEST_URL = './dist/assets-manifest.json';

    // 1) 稳定外壳（manifest 单独处理，避免拉两遍）
    await Promise.all(
      PRECACHE_CORE.filter((url) => url !== MANIFEST_URL).map((url) => precacheOne(cache, url))
    );

    // 2) 构建产物清单：只拉一次（no-cache 条件请求）→ 写缓存 + 解析 files 驱动 chunk 预缓存
    let manifestFiles = null;
    try {
      const resp = await fetch(MANIFEST_URL, { cache: 'no-cache' });
      if (resp && resp.ok && contentTypeAllowsCache(MANIFEST_URL, resp)) {
        await cache.put(MANIFEST_URL, resp.clone());
        const json = await resp.json();
        if (json && Array.isArray(json.files)) manifestFiles = json.files;
      }
    } catch (e) {
      console.warn('[SW] assets-manifest.json 读取失败，回退 CORE-only：', e && e.message);
    }
    if (manifestFiles) {
      const toPrecache = planManifestPrecache(PRECACHE_CORE, manifestFiles);
      await Promise.all(toPrecache.map((f) => precacheOne(cache, f)));
    } else {
      console.warn('[SW] 未发现 assets-manifest.json —— chunks 将在首次请求时按需缓存（离线首访可能缺 chunk）');
    }

    await self.skipWaiting();   // ★ SW 部署红线：跳过等待，立刻激活
  })());
});

// ---------------------------------------------------------------------------
// 激活：清理旧版本缓存 + 接管所有页签
// ---------------------------------------------------------------------------

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const currentBase = CACHE_NAME;
    // R-10：保留上一代（N-1）缓存——长会话中途部署时页内懒加载的旧 chunk 仍可命中；
    // 只清理更老的世代（按版本名内的日期段排序，最大者即上一代）。
    const oldBases = [...new Set(
      keys
        .filter((k) => k.startsWith('qin-chess-shell-'))
        .map((k) => k.replace(/-runtime$/, ''))
        .filter((k) => k !== currentBase)
    )].sort();
    const keepBase = oldBases.length ? oldBases[oldBases.length - 1] : null;
    const keep = new Set([currentBase, `${currentBase}-runtime`]);
    if (keepBase) { keep.add(keepBase); keep.add(`${keepBase}-runtime`); }
    await Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k)));
    await self.clients.claim(); // ★ SW 部署红线：立刻接管已打开的页签
  })());
});

// ---------------------------------------------------------------------------
// 请求路由（v2：dist 优先）
// ---------------------------------------------------------------------------

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!isCacheableRequest(req)) return;

  const url = new URL(req.url);
  const path = url.pathname;

  // 1) manifest.webmanifest：网络优先
  if (path.endsWith('/manifest.webmanifest')) {
    event.respondWith(networkFirst(req));
    return;
  }

  // 2) 导航请求（HTML）—— network-first，离线回退缓存
  if (req.mode === 'navigate' || path.endsWith('/index.html') || path === '/' || path.endsWith('/')) {
    event.respondWith(navigationHandler(req));
    return;
  }

  // 3) dist/chunks：哈希名 = 内容寻址 → cache-first（含 webgpu 懒加载 chunk，按需缓存）
  if (path.startsWith('/dist/chunks/')) {
    event.respondWith(cacheFirst(req, RUNTIME_CACHE));
    return;
  }

  // 4) dist/main.js + dist/worker.js：固定文件名但内容随构建变化，且与 HTML 强耦合
  //    → network-first（SWR 会让新部署后的首次加载拿到「新 HTML + 旧 JS」，新按钮点不动）
  if (path.startsWith('/dist/')) {
    event.respondWith(networkFirst(req));
    return;
  }

  // 5) vendor / icons：immutable 内容 → cache-first
  if (path.startsWith('/vendor/') || path.startsWith('/icons/')) {
    event.respondWith(cacheFirst(req, PRECACHE_CACHE));
    return;
  }

  // 6) src：调试（src 直跑）→ SWR；styles：无内容哈希且与 HTML 强耦合 → network-first
  if (path.startsWith('/src/')) {
    event.respondWith(staleWhileRevalidate(req, RUNTIME_CACHE));
    return;
  }
  if (path.startsWith('/styles/')) {
    event.respondWith(networkFirst(req));
    return;
  }

  // 7) 其它同源 GET —— 直通网络
});

// ---------------------------------------------------------------------------
// 缓存策略
// ---------------------------------------------------------------------------

async function networkFirst(req) {
  const cache = await caches.open(RUNTIME_CACHE);
  try {
    const resp = await fetch(req);
    if (resp && resp.ok && contentTypeAllowsCache(req.url, resp)) cache.put(req, resp.clone());
    return resp;
  } catch (e) {
    // 离线回退：先查运行时缓存，再查预缓存（新 SW 安装时已用 no-cache 条件请求校验最新版本，
    // 且旧版本缓存保留 N-1 → 离线读到的是一致的一套文件）。
    const cached = (await cache.match(req)) || (await caches.match(req));
    if (cached) return cached;
    return new Response('offline', { status: 503, statusText: 'offline' });
  }
}

async function navigationHandler(req) {
  try {
    const resp = await fetch(req);
    if (resp && resp.ok) {
      const cache = await caches.open(PRECACHE_CACHE);
      cache.put(req, resp.clone());
    }
    return resp;
  } catch (e) {
    const cache = await caches.open(PRECACHE_CACHE);
    const cached = (await cache.match(req)) || (await cache.match('./index.html')) || (await cache.match('./'));
    if (cached) return cached;
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>离线</title><body style="background:#0a0b0e;color:#e6dcc3;font-family:sans-serif;padding:40px">' +
      '<h1>当前处于离线状态</h1><p>秦风·3D 中国象棋未缓存当前页。请检查网络后刷新。</p></body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const resp = await fetch(req);
    // R-10：HTML fallback 不得冒充 JS 入缓存（否则该坏键长期命中）
    if (resp && resp.ok && contentTypeAllowsCache(req.url, resp)) {
      cache.put(req, resp.clone());
      return resp;
    }
    return resp;
  } catch (e) {
    if (cached) return cached;
    return new Response('', { status: 504 });
  }
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  const fetchPromise = fetch(req)
    .then((resp) => {
      if (resp && resp.ok && contentTypeAllowsCache(req.url, resp)) cache.put(req, resp.clone());
      return resp;
    })
    .catch(() => null);
  return cached || (await fetchPromise) || new Response('', { status: 504 });
}

// ---------------------------------------------------------------------------
// 调试 / 运维消息
// ---------------------------------------------------------------------------
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'CLEAR_RUNTIME') {
    event.waitUntil(caches.delete(RUNTIME_CACHE));
  }
  if (data.type === 'STATUS') {
    event.source && event.source.postMessage({
      type: 'SW_STATUS',
      version: CACHE_NAME,
      precacheCore: PRECACHE_CORE.length,
    });
  }
});
