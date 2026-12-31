/**
 * bundle-budget.mjs —— 构建体积 / SW 预缓存体积预算（深度分析 G3/G4，build.mjs 与 check-bundle-budget 共用）
 *
 * 口径：gz 一律为 gzipSync(buf)（node zlib **默认级别 = level 6**，与 build.mjs 写 manifest 的压缩一致）后的字节数，
 * 来自 build.mjs 写入 assets-manifest.json 的 sizes。历史注释曾误写 level 9（G7，已订正）。
 * 预算按 2027-01-01 P4 方案 A（统一 three/webgpu 单引擎）实测基线设置并留余量：
 *   首屏关键 JS gz ≈ 580KB（main.js 295.6 + 统一 three chunk 281.2 + 小 chunk）→ 预算 660KB；
 *   main.js 单文件 gz 预算 340KB；任意静态 chunk 单文件 gz 预算 320KB（原 210KB：统一引擎把 core+webgpu 合为一块）；
 *   懒加载 chunk 单文件 gz 预算 260KB（qrScan 等；three.webgpu 懒加载块在 P4-A 后已不存在）；
 *   SW 预缓存总量 gz 预算 700KB（不含 three.webgpu / qrScan / GLTFLoader / SkeletonUtils 懒加载块与 denoise-worker）；
 *   外壳 HTML+CSS（index.html + styles/main.css）gz 合计预算 40KB（P6：此前账本只算 JS）。
 *
 * 🔴 分类唯一真源：LAZY_PREFIXES / PRECACHE_EXCLUDED_PREFIXES 与 sw.js 的 pickPrecacheFromManifest 排除表**同一口径**
 *    （check-sw-cache 行为断言与 check-bundle-budget 分类断言双向核对）。
 */
export const BUDGETS = Object.freeze({
  criticalGzipBytes: 660 * 1024,
  mainGzipBytes: 340 * 1024,
  chunkGzipBytes: 320 * 1024,
  lazyChunkGzipBytes: 260 * 1024,
  precacheGzipBytes: 700 * 1024,
  htmlCssGzipBytes: 40 * 1024
});

/** 懒加载 / 不参与首屏与 SW 预缓存的产物（文件名前缀） */
export const LAZY_PREFIXES = ['three.webgpu-', 'qrScan-', 'GLTFLoader-', 'SkeletonUtils-'];
export const PRECACHE_EXCLUDED_PREFIXES = ['three.webgpu-', 'qrScan-', 'denoise-worker-', 'GLTFLoader-', 'SkeletonUtils-'];

export function baseName(rel) {
  return String(rel).split('/').pop() || '';
}
export function isLazyArtifact(rel) {
  const b = baseName(rel);
  return LAZY_PREFIXES.some(p => b.startsWith(p));
}
export function isPrecacheArtifact(rel) {
  const b = baseName(rel);
  return !PRECACHE_EXCLUDED_PREFIXES.some(p => b.startsWith(p));
}
/** 首屏关键：main.js + 非懒加载静态 chunk（不含 worker / 懒加载块） */
export function isCriticalArtifact(rel) {
  if (rel === 'dist/main.js') return true;
  return rel.startsWith('dist/chunks/') && !isLazyArtifact(rel);
}
export function isChunkArtifact(rel) {
  return rel.startsWith('dist/chunks/');
}

/**
 * 判据（纯函数：可注入 manifest 做负样本）：
 * 输入 assets-manifest.json 形状 { files: string[], sizes: { [rel]: { bytes, gzipBytes } } }。
 * 返回 { ok, violations: string[], totals }。
 */
export function evaluateBudget(manifest, budgets = BUDGETS) {
  const violations = [];
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  const sizes = manifest?.sizes || {};
  if (!files.length) violations.push('manifest.files 为空：无法评估体积预算');
  let critical = 0, precache = 0;
  for (const f of files) {
    const s = sizes[f];
    if (!s || !Number.isFinite(s.gzipBytes) || s.gzipBytes <= 0) {
      violations.push(`缺少 gzipBytes 计量：${f}`);
      continue;
    }
    if (!f.endsWith('.js')) continue;
    const gz = s.gzipBytes;
    if (f === 'dist/main.js') {
      if (gz > budgets.mainGzipBytes) violations.push(`main.js gzip ${gz}B > 预算 ${budgets.mainGzipBytes}B`);
    } else if (isChunkArtifact(f)) {
      if (isLazyArtifact(f)) {
        if (gz > budgets.lazyChunkGzipBytes) violations.push(`懒加载 chunk ${f} gzip ${gz}B > 预算 ${budgets.lazyChunkGzipBytes}B`);
      } else if (gz > budgets.chunkGzipBytes) {
        violations.push(`静态 chunk ${f} gzip ${gz}B > 预算 ${budgets.chunkGzipBytes}B`);
      }
    }
    if (isCriticalArtifact(f)) critical += gz;
    if (isPrecacheArtifact(f)) precache += gz;
  }
  if (critical > budgets.criticalGzipBytes) {
    violations.push(`首屏关键 JS gzip 合计 ${critical}B > 预算 ${budgets.criticalGzipBytes}B`);
  }
  if (precache > budgets.precacheGzipBytes) {
    violations.push(`SW 预缓存 JS gzip 合计 ${precache}B > 预算 ${budgets.precacheGzipBytes}B`);
  }
  return { ok: violations.length === 0, violations, totals: { criticalGzipBytes: critical, precacheGzipBytes: precache } };
}

/**
 * P6 外壳预算：HTML + CSS（此前账本只算 JS）。纯函数，输入 gz 字节数。
 * @param {{ htmlGzipBytes: number, cssGzipBytes: number }} sizes
 */
export function evaluateShellBudget(sizes, budgets = BUDGETS) {
  const violations = [];
  const html = sizes?.htmlGzipBytes;
  const css = sizes?.cssGzipBytes;
  if (!Number.isFinite(html) || html <= 0) violations.push('缺少 index.html gzipBytes 计量');
  if (!Number.isFinite(css) || css <= 0) violations.push('缺少 styles/main.css gzipBytes 计量');
  const total = (Number.isFinite(html) ? html : 0) + (Number.isFinite(css) ? css : 0);
  if (total > budgets.htmlCssGzipBytes) {
    violations.push(`HTML+CSS gzip 合计 ${total}B > 预算 ${budgets.htmlCssGzipBytes}B`);
  }
  return { ok: violations.length === 0, violations, totals: { htmlCssGzipBytes: total } };
}
