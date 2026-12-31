#!/usr/bin/env node
/**
 * check-bundle-budget.mjs —— 体积 / SW 预缓存预算门禁（深度分析 G3/G4）
 *
 * 判据与 build.mjs 共用 scripts/bundle-budget.mjs（同一套预算与分类函数）。
 * 姿态：
 *   - dist/assets-manifest.json 存在（本地已构建 / 门禁后置）→ 真实产物对账 + 负样本；
 *   - 不存在（干净 checkout，CI / CF Pages 的 `check:contract` 在 build 之前）→ **不再 SKIP 假绿（G1）**：
 *     dist/ 存在但清单缺失 ⇒ 构建态不完整，判红；dist/ 完全不存在 ⇒ 以 BUILD_OUT=.gate-budget-tmp
 *     现场跑一次隔离构建（build.mjs，产物写临时目录、判完即删），对归一化后的清单跑同一套判据。
 *     build.mjs 内仍有构建期硬断言兜底（超限直接 throw 阻断构建）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  BUDGETS, evaluateBudget, evaluateShellBudget, isLazyArtifact, isPrecacheArtifact, isCriticalArtifact
} from './bundle-budget.mjs';

const CWD = process.cwd();
const ROOT = fs.existsSync(path.join(CWD, 'src/audio/data/sampleBank.ts')) ? CWD : path.resolve(CWD, 'qin-chess-3d');
// P3：构建产出 site/（site/index.html + site/dist/*）；预算/分类口径仍以 dist/* 站点相对路径计量
const SITE_DIR = path.join(ROOT, process.env.BUILD_OUT || 'site');
const DIST_DIR = path.join(SITE_DIR, 'dist');
const MANIFEST = path.join(DIST_DIR, 'assets-manifest.json');
const EPHEMERAL_REL = '.gate-budget-tmp';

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

/** 外壳（HTML + CSS）gz 计量：生成的 site/index.html（或隔离构建产物）+ styles/critical.css + styles/main.css */
function shellSizes(htmlPath) {
  const gz = (abs) => gzipSync(fs.readFileSync(abs)).length;
  const html = gz(htmlPath);
  const css = gz(path.join(ROOT, 'styles/critical.css')) + gz(path.join(ROOT, 'styles/main.css'));
  return { htmlGzipBytes: html, cssGzipBytes: css };
}

/**
 * 干净 checkout 的现场隔离构建（G1）：产物写 .gate-budget-tmp（BUILD_OUT），
 * 读其 manifest 并把路径前缀归一化为 dist/* 后交同一 evaluateBudget 判定，判完删除临时目录。
 */
function isolatedBuild() {
  const outAbs = path.join(ROOT, EPHEMERAL_REL);
  try {
    const r = spawnSync(process.execPath, ['build.mjs'], {
      cwd: ROOT, encoding: 'utf8', timeout: 180_000,
      // MINIMAL：跳过 assets/vendor 大目录拷贝（临时目录只留 dist + styles/icons/外壳，判完清理不被批量守卫拦）
      env: { ...process.env, BUILD_OUT: EPHEMERAL_REL, BUILD_MINIMAL: '1' }
    });
    if (r.status !== 0) {
      console.error((r.stdout || '').slice(-1500));
      console.error((r.stderr || '').slice(-1500));
      throw new Error(`隔离构建失败（exit=${r.status}${r.signal ? ', signal=' + r.signal : ''}）`);
    }
    const mPath = path.join(outAbs, 'dist', 'assets-manifest.json');
    if (!fs.existsSync(mPath)) throw new Error('隔离构建未产出 dist/assets-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    // manifest.files 已是 dist/... 站点相对路径（无需前缀归一化）；外壳尺寸读生成的临时 index.html
    const shell = shellSizes(path.join(outAbs, 'index.html'));
    return { manifest, shell };
  } finally {
    try { fs.rmSync(outAbs, { recursive: true, force: true }); } catch (e) { /* 清理失败不掩盖主判据 */ }
  }
}

let manifest = null;
let shell = null;
let posture = 'built';
if (fs.existsSync(MANIFEST)) {
  manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  shell = shellSizes(path.join(SITE_DIR, 'index.html'));
} else if (fs.existsSync(DIST_DIR)) {
  console.error('  ❌ site/dist 目录存在但缺少 assets-manifest.json：构建态不完整（不是干净 checkout）→ 判红（G1）');
  process.exitCode = 1;
} else if (fs.existsSync(SITE_DIR)) {
  // site/ 存在但 dist 缺失：构建态被破坏（不是干净 checkout）
  console.error('  ❌ site/ 目录存在但缺少 dist/ 产物：构建态不完整 → 判红（G1）');
  process.exitCode = 1;
} else {
  // 干净 checkout（CI / CF Pages 构建前）：不 SKIP 假绿 —— 现场隔离构建实测同一套预算
  posture = 'prebuild-isolated';
  try {
    const iso = isolatedBuild();
    manifest = iso.manifest;
    shell = iso.shell;
    console.log('  ℹ 无 site/（干净 checkout）：已用 BUILD_OUT=' + EPHEMERAL_REL + ' 隔离构建实测预算（非 SKIP，判完已清理）');
  } catch (e) {
    console.error('  ❌ 干净 checkout 隔离构建失败，无法核证体积预算：' + (e.message || e));
    process.exitCode = 1;
  }
}

if (manifest) {
  ok('真实构建产物评估：首屏关键 / main.js / 静态 chunk / 懒加载 chunk / SW 预缓存 全部在预算内', () => {
    const r = evaluateBudget(manifest, BUDGETS);
    console.log(`     首屏关键 ${(r.totals.criticalGzipBytes / 1024).toFixed(1)}KB(gz) / 预缓存 ${(r.totals.precacheGzipBytes / 1024).toFixed(1)}KB(gz)`);
    assert.equal(r.ok, true, r.violations.join('；'));
  });
  ok('P6 外壳预算：生成的 index.html + styles/*.css gz 合计在预算内（此前账本只算 JS）', () => {
    const s = shell;
    const r = evaluateShellBudget(s, BUDGETS);
    console.log(`     HTML ${(s.htmlGzipBytes / 1024).toFixed(1)}KB(gz) + CSS ${(s.cssGzipBytes / 1024).toFixed(1)}KB(gz) = ${(r.totals.htmlCssGzipBytes / 1024).toFixed(1)}KB(gz)`);
    assert.equal(r.ok, true, r.violations.join('；'));
  });
  ok('分类判据：懒加载块（three.webgpu/qrScan/GLTF/Skeleton）不计入首屏与预缓存，worker 不计入首屏', () => {
    assert.equal(isLazyArtifact('dist/chunks/three.webgpu-ABC.js'), true);
    assert.equal(isLazyArtifact('dist/chunks/GLTFLoader-ABC.js'), true);
    assert.equal(isLazyArtifact('dist/chunks/SkeletonUtils-ABC.js'), true);
    assert.equal(isLazyArtifact('dist/chunks/chunk-IHK.js'), false);
    assert.equal(isPrecacheArtifact('dist/denoise-worker-v8.js'), false);
    assert.equal(isPrecacheArtifact('dist/chunks/GLTFLoader-ABC.js'), false, 'P6: 懒加载块不得计入 SW 预缓存（与 sw.js 排除表同口径）');
    assert.equal(isPrecacheArtifact('dist/main.js'), true);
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
  okNeg('负样本（注入）：HTML+CSS 外壳超预算必须被拒（P6）', () => {
    const r = evaluateShellBudget({ htmlGzipBytes: BUDGETS.htmlCssGzipBytes, cssGzipBytes: BUDGETS.htmlCssGzipBytes }, BUDGETS);
    assert.equal(r.ok, false);
    assert.ok(r.violations.some(v => /HTML\+CSS gzip 合计/.test(v)), r.violations.join('；'));
  });
  okNeg('负样本（注入）：外壳缺 CSS 计量必须被拒（P6）', () => {
    const r = evaluateShellBudget({ htmlGzipBytes: 1000, cssGzipBytes: 0 }, BUDGETS);
    assert.ok(r.violations.some(v => /styles\/main\.css/.test(v)), r.violations.join('；'));
  });
}

console.log(`\nBUNDLE-BUDGET: ${pos} passed / ${neg} neg passed（姿态=${posture}）`);
