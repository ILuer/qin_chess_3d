#!/usr/bin/env node
/**
 * check-bundle-budget.mjs —— 体积 / SW 预缓存预算门禁（深度分析 G3/G4）
 *
 * 判据与 build.mjs 共用 scripts/bundle-budget.mjs（同一套预算与分类函数）。
 * 姿态：
 *   - dist/assets-manifest.json 存在（本地已构建 / 门禁后置）→ 真实产物对账 + 负样本；
 *   - 不存在（干净 checkout，CI check:contract 在 build 之前）→ SKIP 并打印原因；
 *     此时预算仍由 build.mjs 构建期硬断言兜底（超限直接 throw 阻断构建）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BUDGETS, evaluateBudget, isLazyArtifact, isPrecacheArtifact, isCriticalArtifact
} from './bundle-budget.mjs';

const CWD = process.cwd();
const ROOT = fs.existsSync(path.join(CWD, 'src/audio/data/sampleBank.ts')) ? CWD : path.resolve(CWD, 'qin-chess-3d');
const MANIFEST = path.join(ROOT, 'dist/assets-manifest.json');

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

console.log('── 构建体积 / 预缓存预算门禁（G3/G4）──');

if (!fs.existsSync(MANIFEST)) {
  console.log('  ⚠ SKIP：dist/assets-manifest.json 不存在（干净 checkout / 构建前）；构建期硬断言见 build.mjs');
  process.exitCode = 0;
} else {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  ok('真实构建产物评估：首屏关键 / main.js / 静态 chunk / 懒加载 chunk / SW 预缓存 全部在预算内', () => {
    const r = evaluateBudget(manifest, BUDGETS);
    console.log(`     首屏关键 ${(r.totals.criticalGzipBytes / 1024).toFixed(1)}KB(gz) / 预缓存 ${(r.totals.precacheGzipBytes / 1024).toFixed(1)}KB(gz)`);
    assert.equal(r.ok, true, r.violations.join('；'));
  });
  ok('分类判据：懒加载块（three.webgpu/qrScan/GLTF/Skeleton）不计入首屏与预缓存，worker 不计入首屏', () => {
    assert.equal(isLazyArtifact('dist/chunks/three.webgpu-ABC.js'), true);
    assert.equal(isLazyArtifact('dist/chunks/chunk-IHK.js'), false);
    assert.equal(isPrecacheArtifact('dist/denoise-worker-v8.js'), false);
    assert.equal(isCriticalArtifact('dist/main.js'), true);
    assert.equal(isCriticalArtifact('dist/worker.js'), false);
    assert.equal(isCriticalArtifact('dist/chunks/three.webgpu-ABC.js'), false);
  });
  ok('manifest 完整：files 非空、每项有 gzipBytes、无 .map', () => {
    assert.ok(Array.isArray(manifest.files) && manifest.files.length >= 3, 'files 过少');
    for (const f of manifest.files) {
      assert.ok(!f.endsWith('.map'), `构建清单含 .map：${f}`);
      assert.ok(manifest.sizes?.[f]?.gzipBytes > 0, `缺 gzipBytes：${f}`);
    }
    assert.ok(manifest.files.includes('dist/main.js'), '缺 dist/main.js');
  });

  okNeg('负样本（注入）：main.js gzip 超预算必须被拒', () => {
    const bad = JSON.parse(JSON.stringify(manifest));
    bad.sizes['dist/main.js'].gzipBytes = BUDGETS.mainGzipBytes + 1;
    assert.throws(() => assert.equal(evaluateBudget(bad).ok, true, evaluateBudget(bad).violations.join('；')), /main\.js gzip/);
  });
  okNeg('负样本（注入）：静态 chunk 超预算必须被拒', () => {
    const bad = JSON.parse(JSON.stringify(manifest));
    const c = bad.files.find(f => f.startsWith('dist/chunks/') && !isLazyArtifact(f));
    assert.ok(c, '需要至少一个静态 chunk');
    bad.sizes[c].gzipBytes = BUDGETS.chunkGzipBytes + 1;
    assert.throws(() => assert.equal(evaluateBudget(bad).ok, true, evaluateBudget(bad).violations.join('；')), /静态 chunk/);
  });
  okNeg('负样本（注入）：首屏关键合计超预算（虽单文件未超）必须被拒', () => {
    const bad = JSON.parse(JSON.stringify(manifest));
    for (const f of bad.files) {
      if (isCriticalArtifact(f)) bad.sizes[f].gzipBytes = Math.floor(BUDGETS.mainGzipBytes * 0.9);
    }
    // 确保单文件都不超，但合计超
    bad.sizes['dist/main.js'].gzipBytes = BUDGETS.mainGzipBytes;
    const r = evaluateBudget(bad);
    assert.equal(r.ok, false);
    assert.ok(r.violations.some(v => /首屏关键 JS gzip 合计/.test(v)), r.violations.join('；'));
  });
  okNeg('负样本（注入）：SW 预缓存总量超预算必须被拒', () => {
    const bad = JSON.parse(JSON.stringify(manifest));
    for (const f of bad.files) {
      if (isPrecacheArtifact(f)) bad.sizes[f].gzipBytes = Math.floor(BUDGETS.chunkGzipBytes * 0.95);
    }
    const r = evaluateBudget(bad);
    // 单文件都不超（≤ chunk 预算），但预缓存合计超
    assert.ok(r.violations.some(v => /SW 预缓存/.test(v)), r.violations.join('；'));
  });
  okNeg('负样本（注入）：缺 gzipBytes 计量必须被拒', () => {
    const bad = JSON.parse(JSON.stringify(manifest));
    delete bad.sizes['dist/main.js'];
    assert.throws(() => assert.equal(evaluateBudget(bad).ok, true, evaluateBudget(bad).violations.join('；')), /缺少 gzipBytes/);
  });
}

console.log(`\nBUNDLE-BUDGET: ${pos} passed / ${neg} neg passed${fs.existsSync(MANIFEST) ? '' : ' (SKIPPED: no dist)'}`);
