/**
 * build.mjs —— 全面构建脚本（esbuild；P3：输出唯一部署目录 site/）
 *
 * 目标：一次构建产出可直接部署的完整站点（site/），仓库根不再作为发布目录：
 *   1. 生成的 site/index.html ← src/index.template.html：注入入口 + 全部静态 chunk 的
 *      modulepreload（由 esbuild metafile 的 import-statement 闭包得出），消除
 *      「HTML → main.js → chunk」两级瀑布；同时移除仅调试用的 importmap 标签。
 *   2. site/dist/：main.js / worker.js / denoise-worker-v8.js（固定名，must-revalidate）
 *      + chunks/[name]-[hash].js（内容哈希，可 immutable）+ assets-manifest.json。
 *   3. site/ 静态资源白名单拷贝（styles / icons / assets / vendor/ort-1.20.1 /
 *      manifest.webmanifest / 404.html / _headers / sw.js）。源码、脚本、依赖清单一律不进 site。
 *
 * 关键设计：
 *  1. three 通过 vendor 别名解析到 vendor/three-r185/。three.module.js 内联进 bundle，
 *     three/webgpu（仅 WebGPU 设备动态 import）拆为独立哈希 chunk。
 *  2. --serve 为本地 watch 开发服务（先构建 site/ 再伺服；dev 档 sourcemap 只写 site/dist）。
 *  3. 体积预算（首屏关键 / main / chunk / 预缓存 / HTML+CSS 外壳）在构建期硬断言，超限 throw。
 *
 * 用法：
 *    npm run build     —— 一次性构建到 site/（CF Pages：Build command=node build.mjs，输出目录=site）
 *    npm run dev       —— watch + 本地服务器 http://localhost:5173（伺服 site/）
 *    PORT=8080 npm run dev —— 自定义端口
 *    BUILD_OUT=xxx node build.mjs —— 覆盖输出目录（门禁隔离构建用）
 */
import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync, readdirSync as readdirSyncSync, writeFileSync, rmSync, mkdirSync, cpSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { evaluateBudget, evaluateShellBudget } from './scripts/bundle-budget.mjs';
import {
  SITE_OUTPUT_DEFAULT, STATIC_COPY_DIRS, STATIC_COPY_FILES, ENTRY_HREF, PRELOAD_MARKER,
  stripImportmapTag, injectModulePreloads, collectStaticImportClosure, findForbiddenOutputs
} from './scripts/site-build-plan.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const VENDOR = path.join(ROOT, 'vendor', 'three-r185');
// 唯一部署目录：site/（可用 BUILD_OUT 覆盖，如门禁隔离构建 BUILD_OUT=.gate-budget-tmp）
const SITE_DIR = path.join(ROOT, process.env.BUILD_OUT || SITE_OUTPUT_DEFAULT);
// esbuild 产物目录固定在 site/dist（保持 dist/* 路径语义与既有 SW/门禁契约一致）
const OUTDIR = path.join(SITE_DIR, 'dist');
// 隔离预算构建（check-bundle-budget）：跳过 assets/vendor 大目录拷贝，减少临时目录文件数
const MINIMAL = process.env.BUILD_MINIMAL === '1';
const TEMPLATE_PATH = path.join(ROOT, 'src', 'index.template.html');

/** 常见 MIME（ES Module 必须 text/javascript，否则浏览器报 Strict MIME） */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm'
};

/** three 供应商别名插件：把 bare specifier 映射到本地 vendor/three-r185 */
const threeVendorPlugin = {
  name: 'three-vendor',
  setup(build) {
    build.onResolve({ filter: /^three\/addons\// }, (args) => {
      const rel = args.path.slice('three/addons/'.length);
      return { path: path.join(VENDOR, 'addons', rel), namespace: 'file' };
    });
    // P4 方案 A（统一 three/webgpu 单引擎）：three 与 three/webgpu 都解析到 three.webgpu.js，
    // 全站（含 addons 的 import 'three'）共用同一份 WebGPU 构建 → 单引擎、无多实例、无动态 chunk。
    build.onResolve({ filter: /^three\/webgpu$/ }, () => {
      return { path: path.join(VENDOR, 'three.webgpu.js'), namespace: 'file' };
    });
    build.onResolve({ filter: /^three$/ }, () => {
      return { path: path.join(VENDOR, 'three.webgpu.js'), namespace: 'file' };
    });
  }
};

/**
 * 解析源码入口：优先 .ts，其次 .js（T1.0 渐进式迁移）。
 * @param {string} rel 相对仓库根的 .js 入口路径（如 'src/main.js'）
 * @returns {string} 实际存在的入口绝对路径
 */
function resolveEntry(rel) {
  const tsPath = path.join(ROOT, rel.replace(/\.js$/, '.ts'));
  const jsPath = path.join(ROOT, rel);
  return existsSync(tsPath) ? tsPath : jsPath;
}

/**
 * 构建参数（build 与 dev 共用的**结构**部分）。
 * ⚠ sourcemap / minify 刻意不放在这里（生产 PROD / 开发 DEV 各自声明）。
 */
const common = {
  entryPoints: [resolveEntry('src/main.js')],
  bundle: true,
  format: 'esm',
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  assetNames: 'assets/[name]-[hash]',
  outdir: OUTDIR,
  target: ['es2022'],
  legalComments: 'none',
  logLevel: 'info',
  /** S1 特性开关（M-08c）：人形（P/A）spec 驱动路径；true=常量折叠+死代码消除 */
  define: { __HUMANOID_RIG__: 'true' },
  plugins: [threeVendorPlugin]
};

/** 生产档位：sourcemap 必须 false（site/dist 对外托管，.map 内嵌 sourcesContent）；minify 必须 true */
const PROD = {
  sourcemap: false,
  minify: true
};

/** 开发档位：保留 sourcemap 与可读产物（仅本地 --serve，不入库/不上线） */
const DEV = {
  sourcemap: true,
  minify: false
};

/** 任意产物路径 → 站点相对路径（统一正斜杠，如 'dist/main.js'） */
function toSiteRel(p) {
  const abs = path.isAbsolute(p) ? p : path.resolve(ROOT, p);
  return path.relative(SITE_DIR, abs).split(path.sep).join('/');
}

/**
 * 从 esbuild 的 `metafile.outputs` 提取本次构建实际写出的 JS（站点相对路径 dist/...）。
 * esbuild 不清理 outdir：必须以 metafile 的真实产物集为准，避免陈旧哈希 chunk 混入清单。
 */
function outputJsFromMetafile(metafile) {
  if (!metafile || !metafile.outputs) return [];
  return Object.keys(metafile.outputs)
    .filter((p) => p.endsWith('.js'))
    .map((p) => toSiteRel(p))
    .filter((rel) => rel.startsWith('dist/'))
    .sort();
}

/** 找出 metafile 里入口 main 的输出键（'.../dist/main.js'） */
function findMainOutputKey(metafile) {
  const keys = Object.keys(metafile?.outputs || {});
  return keys.find((k) => toSiteRel(k) === ENTRY_HREF) || null;
}

/**
 * 剔除 OUTDIR 下不属于本次构建的陈旧 .js / .map（安全兜底；keep 集合来自 metafile）。
 */
function pruneStaleArtifacts(freshFiles) {
  const keep = new Set(freshFiles);
  const removed = [];
  const walk = (dir) => {
    for (const n of readdirSyncSync(dir)) {
      const fp = path.join(dir, n);
      if (statSync(fp).isDirectory()) walk(fp);
      else if (n.endsWith('.js') || n.endsWith('.map')) {
        const rel = toSiteRel(fp);
        if (keep.has(rel)) continue;
        try {
          rmSync(fp);
          removed.push(rel);
        } catch (e) {
          console.warn(`[build] 清理陈旧产物 ${rel} 失败：${e && e.message}`);
        }
      }
    }
  };
  if (existsSync(OUTDIR)) walk(OUTDIR);
  return removed.sort();
}

/** 列出 OUTDIR 下所有指定扩展名的文件（站点相对路径 dist/...） */
function listFilesWithExt(ext) {
  const out = [];
  const walk = (dir) => {
    for (const n of readdirSyncSync(dir)) {
      const fp = path.join(dir, n);
      if (statSync(fp).isDirectory()) walk(fp);
      else if (n.endsWith(ext)) out.push(toSiteRel(fp));
    }
  };
  if (existsSync(OUTDIR)) walk(OUTDIR);
  return out.sort();
}

/**
 * 写 dist/assets-manifest.json —— SW 预缓存契约（sw.js fetch('./dist/assets-manifest.json') 读 json.files）。
 * files 为「本次构建真实产物」（dist/...，站点相对路径）；sizes 为附加观测口径。
 */
async function writeManifest(files) {
  const sizes = {};
  for (const rel of files) {
    const buf = await readFile(path.join(SITE_DIR, rel));
    sizes[rel] = { bytes: buf.length, gzipBytes: gzipSync(buf).length };
  }
  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    files,
    sizes
  };
  const outPath = path.join(OUTDIR, 'assets-manifest.json');
  writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  return outPath;
}

/**
 * 静态资源白名单拷贝进 site/（P3 发布面收口：仓库根不再对外）。
 * 只拷 STATIC_COPY_DIRS / STATIC_COPY_FILES；src/scripts/package.json 等天然不在 site/。
 * MINIMAL（隔离预算构建）跳过 assets/ 与 vendor/ort，避免临时目录塞进 80+ 文件。
 */
function copyStaticAssets() {
  const copyDir = (rel) => {
    if (MINIMAL && (rel === 'assets' || rel.startsWith('vendor/'))) return;
    const src = path.join(ROOT, rel);
    const dest = path.join(SITE_DIR, rel);
    if (!existsSync(src)) throw new Error(`[build] 缺少静态资源目录：${rel}`);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true, force: true });
  };
  for (const d of STATIC_COPY_DIRS) copyDir(d);
  for (const f of STATIC_COPY_FILES) {
    const src = path.join(ROOT, f);
    if (!existsSync(src)) throw new Error(`[build] 缺少静态文件：${f}`);
    const dest = path.join(SITE_DIR, f);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(src, dest, { force: true });
  }
}

/**
 * 生成 site/index.html：模板去 importmap + 注入静态 chunk 的 modulepreload（metafile 闭包）。
 * 锚点缺失/入口标签缺失直接 throw（构建期硬失败）。
 */
function buildIndexHtml(mainMetafile, mainKey) {
  if (!mainKey) throw new Error('[build] metafile 中找不到入口输出 ' + ENTRY_HREF);
  const closureKeys = collectStaticImportClosure(mainMetafile, mainKey);
  const hrefs = closureKeys.map((k) => toSiteRel(k)).filter((h) => h.startsWith('dist/') && h.endsWith('.js'));
  const template = readFileSync(TEMPLATE_PATH, 'utf8');
  const html = injectModulePreloads(stripImportmapTag(template), hrefs);
  if (!new RegExp(`<script[^>]+type="module"[^>]+src="${ENTRY_HREF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(html)) {
    throw new Error('[build] 生成的 index.html 缺少入口 module script：' + ENTRY_HREF);
  }
  if (html.includes(PRELOAD_MARKER)) throw new Error('[build] 预加载锚点未被替换（模板与注入器不一致）');
  const outPath = path.join(SITE_DIR, 'index.html');
  writeFileSync(outPath, html);
  const injected = hrefs.filter((h) => h !== ENTRY_HREF).length;
  return { preloadCount: injected, htmlBytes: Buffer.byteLength(html) };
}

/** 外壳（HTML+CSS）预算计量：读取已生成的 site/index.html 与 styles/*.css */
function shellSizes() {
  const gz = (abs) => gzipSync(readFileSync(abs)).length;
  const html = gz(path.join(SITE_DIR, 'index.html'));
  const css = gz(path.join(ROOT, 'styles/critical.css')) + gz(path.join(ROOT, 'styles/main.css'));
  return { htmlGzipBytes: html, cssGzipBytes: css };
}

async function buildOnce({ profile = PROD } = {}) {
  const isProdProfile = profile === PROD;
  mkdirSync(OUTDIR, { recursive: true });

  // 主 bundle：src/main.js → site/dist/main.js（three 内联；webgpu 动态 chunk）。
  // metafile 用于精确获知本次写出的文件集（含哈希命名的 chunk）与静态导入闭包（preload 注入）。
  const mainResult = await esbuild.build({ ...common, ...profile, metafile: true });

  // AI module worker：显式第二 entry → site/dist/worker.js（固定名，避免 CF 构建隐式 worker 缺失）。
  // 注意：不能依赖 esbuild 对 engine.ts 中 new Worker(new URL('./worker.js', import.meta.url)) 的自动识别。
  const workerResult = await esbuild.build({
    entryPoints: [resolveEntry('src/ai/worker.js')],
    bundle: true,
    format: 'esm',
    outfile: path.join(OUTDIR, 'worker.js'),
    target: ['es2022'],
    ...profile,
    metafile: true,
    plugins: [threeVendorPlugin]   // worker 不引 three，但保留插件以防御未来引入
  });

  // DTLN 降噪专用 Worker：显式第三 entry → site/dist/denoise-worker-v8.js。
  // 与 denoiseRuntime.ts 的 WORKER_PATH='./denoise-worker-v8.js' 精确对齐；ORT wasm 与
  // ONNX 权重不内联，由 Worker 运行时按需从同源 vendor/ assets/ 加载。
  const denoiseWorkerResult = await esbuild.build({
    entryPoints: [resolveEntry('src/ui/voice/denoiseWorker.ts')],
    bundle: true,
    format: 'esm',
    outfile: path.join(OUTDIR, 'denoise-worker-v8.js'),
    target: ['es2022'],
    ...profile,
    metafile: true,
    plugins: [threeVendorPlugin]
  });

  // 本次构建的真实产物集（三个 entry 的并集，站点相对路径 dist/...）
  const freshFiles = [
    ...new Set([
      ...outputJsFromMetafile(mainResult.metafile),
      ...outputJsFromMetafile(workerResult.metafile),
      ...outputJsFromMetafile(denoiseWorkerResult.metafile)
    ])
  ].sort();

  // 【第一道防线 · 配置回退即刻失败】生产档位若产出 .map，直接阻断构建
  if (isProdProfile) {
    const emittedMaps = [
      ...Object.keys(mainResult.metafile?.outputs || {}),
      ...Object.keys(workerResult.metafile?.outputs || {}),
      ...Object.keys(denoiseWorkerResult.metafile?.outputs || {})
    ].filter((p) => p.endsWith('.map'));
    if (emittedMaps.length) {
      throw new Error(
        `[build] 生产构建产出了 sourcemap，已阻止构建：${emittedMaps.join(', ')}\n` +
        '        site/dist 是对外托管的公开目录，sourcemap 内嵌 sourcesContent，会泄露完整源码。\n' +
        '        请检查 PROD.sourcemap 必须为 false。'
      );
    }
  }

  // 兜底：剔除陈旧 chunk 与 sourcemap 残留（esbuild 不清理 outdir）
  const stale = pruneStaleArtifacts(freshFiles);
  if (stale.length) {
    console.log(`[build] 已清理陈旧产物 ${stale.length} 个：${stale.join(', ')}`);
  }

  // 生产档位强制不变量：dist/ 下不得存在任何 sourcemap
  if (isProdProfile) {
    const leftoverMaps = listFilesWithExt('.map');
    if (leftoverMaps.length) {
      throw new Error(`[build] 检测到 sourcemap 残留，已阻止构建：${leftoverMaps.join(', ')}`);
    }
  }

  // 构建产物清单（SW 预缓存契约）——严格以本次产物集为准
  const manifestPath = await writeManifest(freshFiles);

  // 静态白名单拷贝 + 生成 index.html（注入静态 chunk preload）
  copyStaticAssets();
  const mainKey = findMainOutputKey(mainResult.metafile);
  const htmlInfo = buildIndexHtml(mainResult.metafile, mainKey);

  // 发布面硬断言：部署目录产物不得含仓库敏感文件/源码/sourcemap
  const siteFiles = [];
  const walkSite = (dir) => {
    for (const n of readdirSyncSync(dir)) {
      const fp = path.join(dir, n);
      if (statSync(fp).isDirectory()) walkSite(fp);
      else siteFiles.push(path.relative(SITE_DIR, fp).split(path.sep).join('/'));
    }
  };
  walkSite(SITE_DIR);
  const forbidden = findForbiddenOutputs(siteFiles);
  if (forbidden.length) {
    throw new Error('[build] 部署目录 site/ 出现禁止发布的文件：' + forbidden.slice(0, 10).join(', '));
  }

  // 体积预算硬断言（生产档位；dev 档未压缩/含 sourcemap 不适用）
  if (isProdProfile) {
    const budget = evaluateBudget(JSON.parse(await readFile(manifestPath, 'utf8')));
    if (!budget.ok) {
      throw new Error('[build] 体积预算超限，已阻止构建：\n        ' + budget.violations.join('\n        '));
    }
    const shell = evaluateShellBudget(shellSizes());
    if (!shell.ok) {
      throw new Error('[build] 外壳体积预算超限，已阻止构建：\n        ' + shell.violations.join('\n        '));
    }
    console.log(`[build] 体积预算通过：首屏关键 ${(budget.totals.criticalGzipBytes / 1024).toFixed(1)}KB(gz) / 预缓存 ${(budget.totals.precacheGzipBytes / 1024).toFixed(1)}KB(gz) / HTML+CSS ${(shell.totals.htmlCssGzipBytes / 1024).toFixed(1)}KB(gz)`);
  }
  console.log(`[build] 产物已写入 ${path.relative(ROOT, SITE_DIR)}/（${freshFiles.length} 个 JS：${freshFiles.join(', ')}）`);
  console.log(`[build] 生成 index.html：静态 chunk modulepreload ${htmlInfo.preloadCount} 条（+ 入口 ${ENTRY_HREF}），${htmlInfo.htmlBytes}B`);
  console.log(`[build] assets-manifest.json 已生成 -> ${manifestPath}`);
}

/**
 * dev 模式专用的「自注销 SW」（P4-DEV-NOSW）：dev 下 /sw.js 返回该脚本，装好即注销 + 清缓存，
 * 避免已注册的生产 SW 在本地 dev 服务上继续生效导致「改代码看不到变化」。
 */
const DEV_SW_BODY = [
  "// dev-only self-unregistering SW (P4-DEV-NOSW) — 生产不走这里",
  "self.addEventListener('install', () => self.skipWaiting());",
  "self.addEventListener('activate', (e) => {",
  "  e.waitUntil((async () => {",
  "    try { const ks = await caches.keys(); await Promise.all(ks.map((k) => caches.delete(k))); } catch (err) {}",
  "    try { await self.registration.unregister(); } catch (err) {}",
  "  })());",
  "});",
  ""
].join("\n");

/** 极简静态服务器：只服务构建输出目录 site/，杜绝路径穿越 */
function createStaticServer() {
  return http.createServer(async (req, res) => {
    const t0 = Date.now();
    try {
      let urlPath = decodeURIComponent((req.url || '/').split('?')[0].split('#')[0]);
      if (urlPath === '/' || urlPath === '') urlPath = '/index.html';
      // 心跳 + 身份端点：供本机常驻服务工具探测身份与端口占用（仅 dev 服务器）
      if (urlPath === '/api/health') {
        const body = Buffer.from(JSON.stringify({
          ok: true, service: 'qin-chess-3d', marker: process.env.HEALTH_MARKER || 'QinChess3D',
          pid: process.pid, port: Number(process.env.PORT || 5173),
          uptimeSec: Math.floor(process.uptime()), time: new Date().toISOString()
        }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
        res.end(body);
        return;
      }
      const filePath = path.normalize(path.join(SITE_DIR, urlPath));
      if (!filePath.startsWith(SITE_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found: ' + urlPath);
        return;
      }
      // P4-DEV-NOSW：dev 下让浏览器拿不到可用 SW
      if (urlPath === '/sw.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store, must-revalidate' });
        res.end(DEV_SW_BODY);
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const body = await readFile(filePath);
      const isDist = urlPath.startsWith('/dist/');
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': isDist ? 'no-store, must-revalidate' : 'no-cache'
      });
      res.end(body);
      if (process.env.DEBUG_SERVER) {
        console.log(`[dev] ${req.method} ${urlPath} -> ${res.statusCode} (${body.length}B, ${Date.now() - t0}ms)`);
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('500: ' + (e && e.message));
      if (process.env.DEBUG_SERVER) console.error(`[dev] ${req.method} ${req.url} -> 500 ${e && e.message}`);
    }
  });
}

const isServe = process.argv.includes('--serve');

if (isServe) {
  // 先做一次完整 dev 档构建（含 worker / 静态资源 / 生成的 index.html）
  await buildOnce({ profile: DEV });

  // watch 模式：主 bundle 每次重建后刷新 assets-manifest.json 与生成的 index.html（preload 跟随新哈希）
  const manifestPlugin = {
    name: 'write-assets-manifest',
    setup(build) {
      build.onEnd(async (result) => {
        try {
          if (!result.metafile) return;
          const files = outputJsFromMetafile(result.metafile);
          const workerRel = 'dist/worker.js';
          if (existsSync(path.join(SITE_DIR, workerRel)) && !files.includes(workerRel)) {
            files.push(workerRel);
            files.sort();
          }
          await writeManifest(files);
          const mainKey = findMainOutputKey(result.metafile);
          if (mainKey) buildIndexHtml(result.metafile, mainKey);
        } catch (e) {
          console.warn('[dev] manifest/index 刷新失败：', e && e.message);
        }
      });
    }
  };
  const ctx = await esbuild.context({
    ...common,
    ...DEV,
    metafile: true,
    plugins: [...common.plugins, manifestPlugin]
  });
  await ctx.rebuild();
  await ctx.watch();
  const port = Number(process.env.PORT || 5173);
  createStaticServer().listen(port, () => {
    console.log(`[dev] 本地服务器 http://localhost:${port}（watch 已开启，伺服 ${path.relative(ROOT, SITE_DIR)}/）`);
  });
} else {
  await buildOnce();
}
