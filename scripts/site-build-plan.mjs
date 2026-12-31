/**
 * site-build-plan.mjs —— 全面构建（P3）的纯策略：静态产物白名单 / HTML 注入 / 静态导入闭包
 *
 * 背景（P3 根治）：仓库根的静态 index.html 无法在构建期获知 chunk 哈希名，首屏只能
 * modulepreload 入口 main.js，导致「HTML → main.js → 5 个 chunk」两级串行瀑布；同时
 * CF Pages 以仓库根为输出目录，/src、/scripts、/package.json 等整目录可被公开下载。
 *
 * 策略：build.mjs 产出唯一部署目录 site/（index.html 生成物 + dist/ 产物 + 静态资源拷贝），
 * CF Pages 的 Build output directory 指向 site/；仓库根不再对外。本模块零 I/O、纯函数，
 * build.mjs 与门禁（check-firstload / check-publish-surface）共用同一套判据。
 */

/** 默认构建输出目录（相对仓库根）；可用环境变量 BUILD_OUT 覆盖 */
export const SITE_OUTPUT_DEFAULT = 'site';

/** 静态拷贝的目录白名单（相对仓库根；'vendor/ort-1.20.1' 只拷 ORT 运行时，不拷 three 源码） */
export const STATIC_COPY_DIRS = Object.freeze(['styles', 'icons', 'assets', 'vendor/ort-1.20.1']);
/** 静态拷贝的单文件白名单 */
export const STATIC_COPY_FILES = Object.freeze(['manifest.webmanifest', '404.html', '_headers', 'sw.js']);

/**
 * 禁止出现在部署目录里的仓库文件/目录（发布面红线的唯一真源）：
 * 源码、构建脚本、门禁脚本、依赖清单、CI 配置、依赖目录一律不得进 site/。
 */
export const FORBIDDEN_OUTPUT_PREFIXES = Object.freeze([
  'src/', 'scripts/', 'tools/', '.github/', '.git/', 'node_modules/', 'docs/'
]);
export const FORBIDDEN_OUTPUT_FILES = Object.freeze([
  'package.json', 'package-lock.json', 'build.mjs', 'tsconfig.json', '.gitignore', '.gitattributes'
]);

/** 首屏静态预加载的注入锚点（位于 src/index.template.html） */
export const PRELOAD_MARKER = '<!--BUILD:PRELOAD-->';
/** 入口脚本相对站点根的路径（固定名，must-revalidate 由 _headers 保证） */
export const ENTRY_HREF = 'dist/main.js';

/**
 * 去掉模板里的 importmap 外置脚本：生产 bundle 已内联 three，importmap 仅用于 src 直跑调试；
 * site/ 不拷贝 importmap.json / vendor/three-r185，留下该标签会请求 404。
 */
export function stripImportmapTag(html) {
  return String(html).replace(/[ \t]*<script\s+type="importmap"[^>]*>\s*<\/script>\s*\r?\n?/i, '');
}

/**
 * 把 modulepreload 链接注入到 PRELOAD_MARKER 处。锚点缺失或 href 非法 → 抛错（构建期硬失败）。
 * @param {string} html 模板 HTML
 * @param {string[]} hrefs 需要预加载的静态 chunk 相对路径（如 'dist/chunks/chunk-XXXX.js'）
 */
export function injectModulePreloads(html, hrefs) {
  const src = String(html);
  if (!src.includes(PRELOAD_MARKER)) throw new Error('[site-build] 模板缺少预加载锚点 ' + PRELOAD_MARKER);
  const list = Array.from(new Set(hrefs || [])).filter((h) => typeof h === 'string' && h.length > 0);
  for (const h of list) {
    if (!/^dist\/[A-Za-z0-9._\/-]+\.js$/.test(h)) throw new Error('[site-build] 非法预加载路径：' + h);
  }
  // 入口已由模板自带（ENV 兜底）：若 hrefs 里重复包含入口也不再重复注入
  const links = list.filter((h) => h !== ENTRY_HREF).map((h) => `<link rel="modulepreload" href="${h}" />`);
  // 连同行首缩进一起替换，保证注入结果每条链接缩进一致（2 空格）
  return src.replace(new RegExp('[ \\t]*' + PRELOAD_MARKER), links.map((l) => '  ' + l).join('\n'));
}

/**
 * 从 esbuild metafile 收集入口的「静态导入闭包」（只沿 import-statement 边，不含 dynamic-import）。
 * @param {object} metafile esbuild metafile（输出路径键相对 cwd 或绝对）
 * @param {string} entryKey 入口在 metafile.outputs 里的键（以 dist/main.js 结尾）
 * @returns {string[]} 依赖的输出键（不含入口本身），按字典序
 */
export function collectStaticImportClosure(metafile, entryKey) {
  const outputs = metafile?.outputs || {};
  if (!Object.prototype.hasOwnProperty.call(outputs, entryKey)) {
    throw new Error('[site-build] metafile 缺少入口输出键：' + entryKey);
  }
  const seen = new Set();
  const stack = [entryKey];
  while (stack.length) {
    const key = stack.pop();
    const out = outputs[key];
    if (!out || !Array.isArray(out.imports)) continue;
    for (const imp of out.imports) {
      if (!imp || imp.kind !== 'import-statement' || imp.external) continue;
      if (!Object.prototype.hasOwnProperty.call(outputs, imp.path)) continue; // CSS 等非 JS 资源跳过
      if (seen.has(imp.path)) continue;
      seen.add(imp.path);
      stack.push(imp.path);
    }
  }
  return [...seen].sort();
}

/**
 * 校验部署产物清单（site 相对路径数组）不得含仓库敏感文件；返回违规项（空数组=通过）。
 * 供 build.mjs（构建后断言）与 check-publish-surface（门禁）共用。
 */
export function findForbiddenOutputs(relPaths) {
  const bad = [];
  for (const rel of relPaths || []) {
    const r = String(rel).replace(/^\.\//, '').replace(/\\/g, '/');
    if (FORBIDDEN_OUTPUT_FILES.includes(r)) { bad.push(r); continue; }
    if (FORBIDDEN_OUTPUT_PREFIXES.some((p) => r === p.slice(0, -1) || r.startsWith(p))) { bad.push(r); continue; }
    if (/\.(?:ts|map)$/.test(r)) bad.push(r);
  }
  return [...new Set(bad)].sort();
}
