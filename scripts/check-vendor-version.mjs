#!/usr/bin/env node
/**
 * check-vendor-version.mjs —— W1：vendor three 版本一致性断言（P4-WIRE-02-V2）
 *
 * 背景：`vendor/three-r185/addons/**` 是手抄进仓库的 three addons（GLTFLoader /
 * SkeletonUtils），`check:contract` 原先不校验其完整性。若将来有人升级
 * `three.core.js` 却忘了同步 addons（或反之），运行时只会在 `?glb=1` 路径上
 * 静默出错（且被三级降级吞掉，极难发现）。本脚本把这条风险变成构建期硬失败。
 *
 * 校验 5 条（任一失败 ⇒ 非零退出并打印差异）：
 *   C1 `three.core.js` 存在 `const REVISION = '<digits>'`
 *   C2 `three.module.js` 从 `./three.core.js` 导入（REVISION 单源），且不自带冲突定义
 *   C3 `vendor/three-r185/package.json` 的 `exports["."]` === `./three.module.js`；
 *      若存在 `version` 字段，其次版本号须与 REVISION 一致
 *   C4 两个 addon 的**非相对** import 只能是 `'three'`（禁止 `three/build/*`、
 *      `node_modules/*`、CDN 绝对 URL）—— 否则 vendor alias 失效
 *   C5 vendor 目录名 `three-r<REVISION>` 与 REVISION 一致
 *
 * 自测：`node scripts/check-vendor-version.mjs --selftest`
 *   在**内存**中逐条改坏（不触碰真实文件），断言对应断言确实失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR_DIR = path.join(ROOT, 'vendor', 'three-r185');

const FILES = {
  core: path.join(VENDOR_DIR, 'three.core.js'),
  module: path.join(VENDOR_DIR, 'three.module.js'),
  pkg: path.join(VENDOR_DIR, 'package.json'),
  gltf: path.join(VENDOR_DIR, 'addons', 'loaders', 'GLTFLoader.js'),
  skel: path.join(VENDOR_DIR, 'addons', 'utils', 'SkeletonUtils.js')
};

function readAll(override) {
  const o = override || {};
  const out = {};
  for (const [k, p] of Object.entries(FILES)) {
    out[k] = Object.prototype.hasOwnProperty.call(o, k)
      ? o[k]
      : (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
  }
  return out;
}

/**
 * 剥离注释（行注释 / 块注释），保留字符串字面量。
 * 必要性：three addons 的 JSDoc 里含 `@three_import import ... from 'three/addons/...'`
 * 与示例 URL，若直接正则 `from '...'` 会误判为真实 import（首版即踩此坑）。
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let state = 0; // 0=code 1=line 2=block 3=squote 4=dquote 5=template
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (state === 0) {
      if (c === '/' && c2 === '/') { state = 1; i += 2; continue; }
      if (c === '/' && c2 === '*') { state = 2; i += 2; continue; }
      if (c === "'") { state = 3; out += c; i++; continue; }
      if (c === '"') { state = 4; out += c; i++; continue; }
      if (c === '`') { state = 5; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (state === 1) { if (c === '\n') { state = 0; out += c; } i++; continue; }
    if (state === 2) { if (c === '*' && c2 === '/') { state = 0; i += 2; } else i++; continue; }
    if (state === 3 || state === 4 || state === 5) {
      out += c;
      if (c === '\\') { if (i + 1 < n) out += src[i + 1]; i += 2; continue; }
      if ((state === 3 && c === "'") || (state === 4 && c === '"') || (state === 5 && c === '`')) state = 0;
      i++; continue;
    }
  }
  return out;
}

/**
 * 提取**真实**的模块 specifier：
 *   - 静态 `import/export ... from '<spec>'`（限制在同一语句内，用 `[^;]*?`）
 *   - 动态 `import('<spec>')`
 * 作用域：仅剥注释后的代码。
 */
function parseImports(src) {
  const code = stripComments(src);
  const specs = [];
  const staticRe = /\b(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/g;
  const dynRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = staticRe.exec(code))) specs.push(m[1]);
  while ((m = dynRe.exec(code))) specs.push(m[1]);
  return specs;
}

function check(files) {
  const errors = [];
  const info = [];

  // ---- C1 ----
  const revMatch = files.core && files.core.match(/const\s+REVISION\s*=\s*['"](\d+)['"]/);
  const REV = revMatch ? revMatch[1] : null;
  if (!files.core) errors.push('C1 three.core.js 缺失');
  else if (!REV) errors.push("C1 three.core.js 未找到 `const REVISION = '<digits>'`");
  else info.push(`C1 three.core.js REVISION=${REV}`);

  // ---- C2 ----
  if (!files.module) errors.push('C2 three.module.js 缺失');
  else {
    const modImports = parseImports(files.module);
    if (!modImports.includes('./three.core.js')) {
      errors.push(`C2 three.module.js 未从 './three.core.js' 导入（首 5 个 import: ${modImports.slice(0, 5).join(', ') || 'none'}）`);
    }
    if (/^\s*(?:const|let|var)\s+REVISION\s*=/m.test(files.module)) {
      errors.push('C2 three.module.js 自带 REVISION 定义（应与 three.core.js 单源）');
    }
    if (!errors.some((e) => e.startsWith('C2'))) info.push('C2 three.module.js → ./three.core.js（REVISION 单源）✅');
  }

  // ---- C3 ----
  if (!files.pkg) errors.push('C3 vendor package.json 缺失');
  else {
    let pkg = null;
    try { pkg = JSON.parse(files.pkg); } catch (e) { errors.push(`C3 package.json 非法 JSON：${e.message}`); }
    if (pkg) {
      const dot = pkg.exports && pkg.exports['.'];
      if (dot !== './three.module.js') errors.push(`C3 package.json exports["."] = ${JSON.stringify(dot)}，期望 './three.module.js'`);
      else if (!errors.some((e) => e.startsWith('C3'))) info.push('C3 exports["."] → ./three.module.js ✅');
      if (pkg.version) {
        const minor = String(pkg.version).split('.')[1];
        if (REV && minor !== REV) errors.push(`C3 package.json version=${pkg.version} 与 REVISION=${REV} 不一致`);
      } else info.push('C3 package.json 无 version 字段（以 REVISION 为唯一版本源）');
    }
  }

  // ---- C4 ----
  for (const [key, label] of [['gltf', 'GLTFLoader.js'], ['skel', 'SkeletonUtils.js']]) {
    const src = files[key];
    if (!src) { errors.push(`C4 ${label} 缺失`); continue; }
    const specs = parseImports(src);
    const bad = specs.filter((s) => !s.startsWith('./') && !s.startsWith('../') && s !== 'three');
    if (bad.length) errors.push(`C4 ${label} 存在非 vendor import：${bad.join(', ')}`);
    if (!specs.includes('three')) errors.push(`C4 ${label} 未从 'three' 导入（vendor alias 失效）`);
    if (!bad.length && specs.includes('three')) info.push(`C4 ${label} 仅 'three' + 相对路径导入 ✅`);
  }

  // ---- C5 ----
  const dirName = path.basename(VENDOR_DIR);
  const dirRev = (dirName.match(/r(\d+)$/) || [])[1];
  if (!dirRev) errors.push(`C5 vendor 目录名 "${dirName}" 不含 r<REVISION>`);
  else if (REV && dirRev !== REV) errors.push(`C5 目录名 ${dirName} 与 REVISION=${REV} 不一致`);
  else if (REV) info.push(`C5 目录名 ${dirName} 与 REVISION 一致 ✅`);

  return { errors, info, REV };
}

// ---------------------------------------------------------------------------
// --selftest：内存改坏 → 断言确实失败（不触碰真实文件）
// ---------------------------------------------------------------------------
if (process.argv.includes('--selftest')) {
  const base = readAll();
  if (!base.core || !base.module || !base.pkg || !base.gltf || !base.skel) {
    console.error('❌ selftest 前置失败：vendor 文件不全');
    process.exit(1);
  }
  const cases = [
    ["REVISION 改坏为 999（期望 C5 目录名不一致）",
      { ...base, core: base.core.replace(/const REVISION = '(\d+)'/, "const REVISION = '999'") }, 'C5'],
    ["GLTFLoader 改去 node_modules（期望 C4）",
      { ...base, gltf: base.gltf.replace("} from 'three';", "} from 'node_modules/three/build/three.module.js';") }, 'C4'],
    ["package.json exports 改指 three.core.js（期望 C3）",
      { ...base, pkg: JSON.stringify({ ...JSON.parse(base.pkg), exports: { '.': './three.core.js' } }) }, 'C3'],
    ["three.module.js 自带 REVISION 定义（期望 C2 单源被破坏）",
      { ...base, module: base.module + "\nconst REVISION = '999';\n" }, 'C2'],
  ];
  let ok = 0;
  let bad = 0;
  console.log('── W1 selftest（内存改坏，真实文件不动）──');
  for (const [name, files, expectCode] of cases) {
    const r = check(files);
    const hit = r.errors.find((e) => e.startsWith(expectCode));
    if (hit) { ok++; console.log(`  ✅ ${name}\n     → ${hit}`); }
    else { bad++; console.log(`  ❌ ${name}\n     → 未触发 ${expectCode}；errors=${JSON.stringify(r.errors)}`); }
  }
  // 反向自测：真实文件必须通过
  const real = check(readAll());
  if (real.errors.length) { bad++; console.log(`  ❌ 真实文件未通过：${JSON.stringify(real.errors)}`); }
  else { ok++; console.log('  ✅ 真实文件（未改坏）通过'); }
  console.log(`\nSELFTEST: ${ok} passed, ${bad} failed`);
  process.exit(bad === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// 正常运行
// ---------------------------------------------------------------------------
const { errors, info, REV } = check(readAll());
console.log('── W1 · vendor three 版本一致性 ──');
for (const i of info) console.log('  ' + i);
if (errors.length) {
  console.log(`\n❌ 不一致（${errors.length} 项）：`);
  for (const e of errors) console.log('  - ' + e);
  process.exit(1);
}
console.log(`\n✓ check-vendor-version 通过：REVISION=${REV}，C1–C5 全绿`);
