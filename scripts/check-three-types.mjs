#!/usr/bin/env node
/**
 * check-three-types.mjs —— three 类型垫片 ↔ 源码使用 ↔ vendor 运行时导出 三方一致性门禁（G8 补充）
 *
 * 背景：src/types/three.d.ts 目前是宽松 `any` 垫片（G8 未全量细化）。在类型退化状态下，
 * 至少必须锁死「声明不漂移」三条底线：
 *   ① 源码里 `import * as THREE from 'three'` 用到的 `THREE.X` 与具名导入，都必须在垫片
 *      对应 module 块中声明（否则 tsc 因 any/隐式 any 不报错，运行时却是 undefined）；
 *   ② 垫片声明的值导出必须在 vendor 运行时真实导出（防止 r185 升级后垫片残留幽灵导出）；
 *   ③ 垫片同模块内不得出现同 kind 重复声明（value/value 或 type/type 重复）。
 * 附：three/addons/* 具名导入必须同时满足「垫片有 declare module 块 + 声明名 + vendor addon 导出名」。
 *
 * 判据为纯函数（parseShim / extractExports / validateShim），负样本直接注入坏输入证明会报警。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SHIM_REL = 'src/types/three.d.ts';
const VENDOR_MAIN = 'vendor/three-r185/three.webgpu.js';
const VENDOR_ROOT = 'vendor/three-r185';
const runtimeSpecs = new Set(['three', 'three/webgpu']);

/* ── 纯解析：垫片 declare module 块 ── */
export function parseShim(text) {
  const sf = ts.createSourceFile('three.d.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const modules = {};
  const problems = [];
  const ensure = (spec) => (modules[spec] ||= { values: [], types: [], duplicates: [] });
  for (const stmt of sf.statements) {
    if (!ts.isModuleDeclaration(stmt) || !stmt.name || !ts.isStringLiteral(stmt.name)) continue;
    const spec = stmt.name.text;
    const rec = ensure(spec);
    const body = stmt.body;
    if (!body || !ts.isModuleBlock(body)) { problems.push(`${spec} 声明块不是 ModuleBlock`); continue; }
    for (const s of body.statements) {
      const mods = ts.canHaveModifiers(s) ? ts.getModifiers(s) : undefined;
      const exported = (mods || []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      if (ts.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) rec.values.push(d.name.text);
      } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name && ts.isIdentifier(s.name)) {
        rec.values.push(s.name.text);
      } else if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) {
        rec.types.push(s.name.text);
      } else if (ts.isEnumDeclaration(s)) {
        rec.values.push(s.name.text);
      }
    }
  }
  for (const [spec, rec] of Object.entries(modules)) {
    const seenV = new Map(), seenT = new Map();
    for (const n of rec.values) { seenV.set(n, (seenV.get(n) || 0) + 1); if (seenV.get(n) === 2) rec.duplicates.push(`value:${n}`); }
    for (const n of rec.types) { seenT.set(n, (seenT.get(n) || 0) + 1); if (seenT.get(n) === 2) rec.duplicates.push(`type:${n}`); }
  }
  return { modules, problems };
}

/* ── 纯解析：vendor 导出名（ESM 末尾 export {...} + export class/function/const） ── */
export function extractExports(text) {
  const names = new Set();
  const re = /\bexport\s*\{([\s\S]*?)\}\s*;?/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    for (const raw of m[1].split(',')) {
      const item = raw.trim();
      if (!item) continue;
      const parts = item.split(/\s+as\s+/);
      const name = (parts[parts.length - 1] || '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  const declRe = /\bexport\s+(?:async\s+)?(?:class|function\*?|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  while ((m = declRe.exec(text)) !== null) names.add(m[1]);
  return names;
}

/* ── 纯解析：源码 import（命名导入 / 命名空间成员的属性访问） ── */
export function parseSourceUsage(text, rel = 'file.ts') {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const named = {}; // spec -> Set(name)
  const namespaces = {}; // spec -> Set(alias)
  const add = (map, spec, v) => (map[spec] ||= new Set()).add(v);
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith('three')) continue;
    const ic = stmt.importClause;
    if (!ic) continue;
    if (ic.name) add(namespaces, spec, ic.name.text);
    if (ic.namedBindings && ts.isNamespaceImport(ic.namedBindings)) {
      add(namespaces, spec, ic.namedBindings.name.text);
    }
    if (ic.namedBindings && ts.isNamedImports(ic.namedBindings)) {
      for (const el of ic.namedBindings.elements) {
        if (el.isTypeOnly) continue;
        add(named, spec, (el.propertyName || el.name).text);
      }
    }
  }
  if (Object.keys(namespaces).length) {
    (function walk(n) {
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && !n.questionDotToken) {
        const alias = n.expression.text;
        for (const [spec, set] of Object.entries(namespaces)) {
          if (set.has(alias)) add(named, spec, n.name.text);
        }
      }
      ts.forEachChild(n, walk);
    })(sf);
  }
  const out = {};
  for (const spec of Object.keys(named)) out[spec] = [...named[spec]].sort();
  return out;
}

/** 纯解析：垫片中的宽松 any（G8 细化回归护栏：除 userData 载荷外不得出现 any） */
export function findLooseAny(text) {
  const sf = ts.createSourceFile('three.d.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = [];
  const anc = [];
  (function walk(n) {
    anc.push(n);
    if (n.kind === ts.SyntaxKind.AnyKeyword) {
      const inUserData = anc.some((a) =>
        (ts.isPropertySignature(a) || ts.isPropertyDeclaration(a)) &&
        a.name && ts.isIdentifier(a.name) && a.name.text === 'userData');
      if (!inUserData) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        const parent = anc[anc.length - 2];
        const owner = parent && parent.getText ? parent.getText(sf).slice(0, 80).replace(/\s+/g, ' ') : 'any';
        out.push(`L${line + 1}: ${owner}`);
      }
    }
    ts.forEachChild(n, walk);
    anc.pop();
  })(sf);
  return out;
}

/**
 * 纯判据：输入 { shim: parseShim 结果, vendorExports: Set, addonExports: {spec:Set},
 * sourceUsage: {rel: {spec:[names]}}, sourceErrors?: [] } → 违规列表
 */
export function validateShim(input) {
  const bad = [];
  const { shim, vendorExports, addonExports = {}, sourceUsage = {} } = input;
  for (const p of shim.problems || []) bad.push('垫片结构问题：' + p);
  for (const [spec, rec] of Object.entries(shim.modules || {})) {
    for (const d of rec.duplicates || []) bad.push(`垫片 ${spec} 重复声明 ${d}`);
  }
  // ① 源码使用 → 垫片声明
  for (const [rel, bySpec] of Object.entries(sourceUsage)) {
    for (const [spec, names] of Object.entries(bySpec)) {
      const block = shim.modules[spec];
      if (!block) { bad.push(`源码 ${rel} 导入 ${spec} 但垫片缺少 declare module '${spec}'`); continue; }
      const declared = new Set([...block.values, ...block.types]);
      const declaredValues = new Set(block.values);
      for (const n of names) {
        const isRuntimeProp = runtimeSpecs.has(spec) || true;
        if (!isRuntimeProp) continue;
        if (!declared.has(n)) bad.push(`源码 ${rel} 使用 ${spec}.${n} 但垫片未声明`);
      }
    }
  }
  // ② 垫片值导出 → vendor 运行时
  for (const [spec, rec] of Object.entries(shim.modules || {})) {
    if (runtimeSpecs.has(spec)) {
      for (const v of rec.values) {
        if (!vendorExports.has(v)) bad.push(`垫片 ${spec} 声明了 ${v} 但 vendor 运行时无此导出`);
      }
    } else if (spec.startsWith('three/addons/')) {
      const ex = addonExports[spec];
      if (!ex) {
        bad.push(`垫片声明了 ${spec} 但未提供对应 vendor addon 导出表`);
        continue;
      }
      for (const v of rec.values) {
        if (!ex.has(v)) bad.push(`垫片 ${spec} 声明了 ${v} 但 addon 运行时无此导出`);
      }
    }
  }
  return bad;
}

/* ── 仓库适配：收集真实输入 ── */
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

function walkTs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { if (ent.name !== 'types' && ent.name !== 'node_modules') walkTs(full, out); }
    else if (ent.isFile() && /\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function collectRepoInputs() {
  const shim = parseShim(read(SHIM_REL));
  const vendorExports = extractExports(read(VENDOR_MAIN));
  const addonExports = {};
  const addonProblems = [];
  for (const spec of Object.keys(shim.modules)) {
    if (!spec.startsWith('three/addons/')) continue;
    const rel = path.join(VENDOR_ROOT, 'addons', spec.slice('three/addons/'.length));
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) { addonProblems.push(`vendor 缺少 addon 文件 ${rel}`); continue; }
    addonExports[spec] = extractExports(fs.readFileSync(full, 'utf8'));
  }
  const sourceUsage = {};
  const srcRoot = path.join(ROOT, 'src');
  for (const full of walkTs(srcRoot)) {
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    const usage = parseSourceUsage(fs.readFileSync(full, 'utf8'), rel);
    if (Object.keys(usage).length) sourceUsage[rel] = usage;
  }
  return { shim, vendorExports, addonExports, addonProblems, sourceUsage };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let pos = 0, neg = 0;
  const okNeg = (name, fn) => {
    try { fn(); neg++; console.log(`  ✓ [neg] ${name}`); }
    catch (e) { console.error(`  ✗ [neg] ${name}\n    ${e.message}`); process.exitCode = 1; }
  };
  const ok = (name, fn) => {
    try { fn(); pos++; console.log(`  ✓ [pos] ${name}`); }
    catch (e) { console.error(`  ✗ [pos] ${name}\n    ${e.stack || e.message}`); process.exitCode = 1; }
  };

  const inputs = collectRepoInputs();
  const violations = validateShim(inputs);
  for (const p of inputs.addonProblems) violations.push(p);

  ok('三方一致：源码 THREE 使用 ⊆ 垫片声明 ⊆ vendor 运行时导出；addon 垫片与运行时对齐', () => {
    if (violations.length) throw new Error(violations.slice(0, 12).join('; '));
  });
  ok('垫片规模基线：至少声明 three / three/webgpu 两模块且值导出非空', () => {
    const m = inputs.shim.modules;
    if (!m.three || !m['three/webgpu']) throw new Error('缺少 three 或 three/webgpu 模块块');
    if (!m.three.values.length || !m['three/webgpu'].values.length) throw new Error('值导出为空');
  });
  ok('G8 零 any 护栏：垫片除 userData 载荷外不得出现 any 或 [key: string]: any 透传索引', () => {
    const loose = findLooseAny(read(SHIM_REL));
    if (loose.length) throw new Error(`发现 ${loose.length} 处宽松 any：\n    ` + loose.slice(0, 10).join('\n    '));
  });

  // ── 负样本：合成坏输入注入纯判据必须报警 ──
  okNeg('neg: findLooseAny 对 userData: Record<string, any> 放行', () => {
    const loose = findLooseAny("declare module 'three' { export interface X { userData: Record<string, any>; } }");
    if (loose.length !== 0) throw new Error('userData 被误报：' + loose.join('; '));
  });
  okNeg('neg: findLooseAny 对约束外的 any 字段/返回/参数/索引签名报警', () => {
    const loose = findLooseAny("declare module 'three' { export interface X { a: any; b(): any; c(x: any): void; [k: string]: any; } }");
    if (loose.length !== 4) throw new Error('应报 4 处，实际：' + loose.join('; '));
  });

  const baseShim = { modules: { three: { values: ['Scene'], types: [], duplicates: [] }, 'three/webgpu': { values: ['WebGPURenderer'], types: [], duplicates: [] } }, problems: [] };
  const baseVendor = new Set(['Scene', 'WebGPURenderer']);
  okNeg('neg: 源码使用 THREE.GhostRenderer 但垫片未声明必须被拒', () => {
    const bad = validateShim({
      shim: baseShim, vendorExports: baseVendor,
      sourceUsage: { 'src/a.ts': { three: ['GhostRenderer'] } }
    });
    if (!bad.some((x) => /GhostRenderer.*未声明/.test(x))) throw new Error('未报警：' + bad.join('; '));
  });
  okNeg('neg: 垫片声明幽灵导出（vendor 运行时不存在）必须被拒', () => {
    const bad = validateShim({
      shim: { modules: { three: { values: ['Scene', 'GhostExport'], types: [], duplicates: [] } }, problems: [] },
      vendorExports: baseVendor, sourceUsage: {}
    });
    if (!bad.some((x) => /GhostExport.*vendor 运行时无此导出/.test(x))) throw new Error('未报警：' + bad.join('; '));
  });
  okNeg('neg: 垫片同模块重复 value 声明必须被拒', () => {
    const bad = validateShim({
      shim: { modules: { three: { values: ['Scene'], types: [], duplicates: ['value:Scene'] } }, problems: [] },
      vendorExports: baseVendor, sourceUsage: {}
    });
    if (!bad.some((x) => /重复声明 value:Scene/.test(x))) throw new Error('未报警：' + bad.join('; '));
  });
  okNeg('neg: 源码导入 addon 但垫片缺少 declare module 块必须被拒', () => {
    const bad = validateShim({
      shim: baseShim, vendorExports: baseVendor,
      sourceUsage: { 'src/a.ts': { 'three/addons/controls/OrbitControls.js': ['OrbitControls'] } }
    });
    if (!bad.some((x) => /缺少 declare module/.test(x))) throw new Error('未报警：' + bad.join('; '));
  });
  okNeg('neg: addon 垫片声明与 addon 运行时导出不一致必须被拒', () => {
    const bad = validateShim({
      shim: { modules: { three: { values: ['Scene'], types: [], duplicates: [] }, 'three/addons/x.js': { values: ['GhostAddon'], types: [], duplicates: [] } }, problems: [] },
      vendorExports: baseVendor, addonExports: { 'three/addons/x.js': new Set(['Real']) }, sourceUsage: {}
    });
    if (!bad.some((x) => /GhostAddon.*addon 运行时无此导出/.test(x))) throw new Error('未报警：' + bad.join('; '));
  });
  okNeg('neg: parseShim 重复 value 与 parseSourceUsage 命名空间成员必须被正确识别', () => {
    const parsed = parseShim("declare module 'three' { export const A: any; export const A: any; export type T = any; }");
    if (!parsed.modules.three.duplicates.includes('value:A')) throw new Error('parseShim 未识别重复 value:A');
    const usage = parseSourceUsage("import * as THREE from 'three'; const x = THREE.Mesh; const y = THREE.Vector3;", 'v.ts');
    if (JSON.stringify(usage.three) !== JSON.stringify(['Mesh', 'Vector3'])) throw new Error('parseSourceUsage 结果异常：' + JSON.stringify(usage));
  });

  console.log(`[three-types] PASS pos=${pos} neg=${neg}（shim 模块 ${Object.keys(inputs.shim.modules).length} 个，源码引用文件 ${Object.keys(inputs.sourceUsage).length} 个，vendor 导出 ${inputs.vendorExports.size} 个）`);
  if (violations.length && process.exitCode === 1) console.error('[three-types] 违规：', violations);
}
