/**
 * bundle-budget.mjs —— 构建体积 / SW 预缓存体积预算（深度分析 G3/G4，build.mjs 与 check-bundle-budget 共用）
 *
 * 口径：gz 一律为 gzipSync（level 9）后的字节数，来自 build.mjs 写入 assets-manifest.json 的 sizes。
 * 预算按 2026-12-31 实测基线设置并留余量：
 *   首屏关键 JS gz ≈ 475KB（main.js 285 + three 静态 chunk 188）→ 预算 560KB；
 *   main.js 单文件 gz 预算 340KB；任意静态 chunk 单文件 gz 预算 210KB；
 *   懒加载 chunk 单文件 gz 预算 260KB（three.webgpu ≈ 184KB）；
 *   SW 预缓存总量 gz 预算 700KB（不含 three.webgpu 懒加载块、qrScan 块、denoise-worker）。
 */
export const BUDGETS = Object.freeze({
  criticalGzipBytes: 560 * 1024,
  mainGzipBytes: 340 * 1024,
  chunkGzipBytes: 210 * 1024,
  lazyChunkGzipBytes: 260 * 1024,
  precacheGzipBytes: 700 * 1024
});

/** 懒加载 / 不参与首屏与 SW 预缓存的产物（文件名前缀） */
export const LAZY_PREFIXES = ['three.webgpu-', 'qrScan-', 'GLTFLoader-', 'SkeletonUtils-'];
export const PRECACHE_EXCLUDED_PREFIXES = ['three.webgpu-', 'qrScan-', 'denoise-worker-'];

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
