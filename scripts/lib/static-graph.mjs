/**
 * static-graph.mjs —— 编译器级静态结构分析助手（A9：取代门禁里的源码文本正则）
 *
 * 提供两类**结构化**分析（不依赖源码措辞/格式，改实现措辞不再假红）：
 *   1) `importGraph(entry)`：用 esbuild metafile 得到真实的模块依赖图（静态/动态边、
 *      静态可达闭包、动态 chunk 的输入集合）——用于「模块边界 / 懒加载隔离 / 零依赖」类契约；
 *   2) `astOf(rel)` + `fnBody/calleesOf/identifiersOf/...`：TypeScript AST 查询（函数体里的
 *      调用目标、标识符集合、import/动态 import 说明符）——用于「接线是否存在 / 禁用 API」类契约。
 *
 * 使用纪律：
 *   - 只做**结构**断言（有没有调用、依赖哪些模块、是否引用某标识符），不得回到字符串/正则匹配实现措辞；
 *   - 能写成运行时行为断言的（规则/决策/顺序）仍应优先写行为断言；本库用于「架构边界」与「装配存在性」；
 *   - 运行时经 `createRequire(仓库根/package.json)` 加载 typescript / esbuild（门禁由 run-esbuild 打到
 *     系统临时目录执行，不能依赖临时目录的 node_modules 解析）。
 */
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';

function detectRoot() {
  const cwd = process.cwd();
  for (const cand of [cwd, path.resolve(cwd, 'qin-chess-3d')]) {
    if (fs.existsSync(path.join(cand, 'src', 'main.ts')) && fs.existsSync(path.join(cand, 'package.json'))) return cand;
  }
  return cwd;
}
export const ROOT = detectRoot();
const req = createRequire(path.join(ROOT, 'package.json'));
const ts = req('typescript');
const esbuild = req('esbuild');

// ── 1. esbuild metafile 依赖图 ──────────────────────────────────────────────
const graphCache = new Map();

/**
 * 打包 entryRel（仓库相对路径，如 'src/ui/hud.ts'）并返回依赖图分析对象。
 * @returns {{
 *   inputs: Set<string>,
 *   edges: Array<{from:string,to:string,kind:string,external:boolean}>,
 *   staticReachable: (entry?:string)=>Set<string>,
 *   dynamicChunkInputs: (entry?:string)=>Array<{output:string, inputs:string[]}>,
 *   allReachableFrom: (entry?:string)=>Set<string>
 * }}
 */
export function importGraph(entryRel, opts = {}) {
  const key = entryRel + '|' + JSON.stringify(opts.esbuild || {});
  if (graphCache.has(key)) return graphCache.get(key);
  const res = esbuild.buildSync({
    entryPoints: [entryRel], absWorkingDir: ROOT, bundle: true, write: false, metafile: true,
    format: 'esm', splitting: true, outdir: 'out_meta', platform: 'browser', logLevel: 'silent',
    // three 系全作 external：alias 会把 three/addons/* 前缀错误重写成 three.webgpu.js/addons/*；
    // 依赖图只关心仓库内 src/** 的真实边（three 是内联 vendor，不是本库分析目标）。
    external: ['three', 'three/webgpu', 'three/addons/*'],
    ...(opts.esbuild || {})
  });
  const meta = res.metafile;
  const edges = [];
  for (const [file, info] of Object.entries(meta.inputs)) {
    for (const imp of (info.imports || [])) {
      edges.push({ from: file, to: imp.path, kind: imp.kind, external: !!imp.external });
    }
  }
  const norm = (p) => String(p).replace(/\\/g, '/');
  const g = {
    inputs: new Set(Object.keys(meta.inputs).map(norm)),
    edges: edges.map((e) => ({ ...e, to: norm(e.to) })),
    /** 沿 kind==='import-statement'（非 external、仓库内输入）可达的输入集合（含入口自身） */
    staticReachable(entry = entryRel) {
      const seen = new Set();
      const stack = [norm(entry)];
      while (stack.length) {
        const cur = stack.pop();
        if (seen.has(cur)) continue;
        seen.add(cur);
        const info = meta.inputs[cur];
        if (!info) continue;
        for (const imp of (info.imports || [])) {
          if (imp.kind === 'import-statement' && !imp.external && meta.inputs[norm(imp.path)]) stack.push(norm(imp.path));
        }
      }
      return seen;
    },
    /** 入口输出里 kind==='dynamic-import' 的 chunk 及其包含的输入文件 */
    dynamicChunkInputs(entry = entryRel) {
      const out = [];
      const want = norm(entry);
      for (const [k, o] of Object.entries(meta.outputs)) {
        if (!o.entryPoint) continue;
        if (norm(o.entryPoint) !== want) continue;
        for (const imp of (o.imports || [])) {
          if (imp.kind !== 'dynamic-import') continue;
          const tgt = meta.outputs[imp.path];
          out.push({ output: imp.path, inputs: tgt ? Object.keys(tgt.inputs || {}).map(norm) : [] });
        }
      }
      return out;
    },
    /** 所有从 entry 出发（任意 kind）能到达的输入（静态+动态，经 esbuild 去重后仍保守） */
    allEdgesFrom(entry = entryRel) {
      return edges.filter((e) => e.from === norm(entry));
    }
  };
  graphCache.set(key, g);
  return g;
}

// ── 2. TypeScript AST 结构查询 ──────────────────────────────────────────────
const astCache = new Map();

/** 读取并解析文件为 TS SourceFile（rel 为仓库相对路径，如 'src/main.ts'） */
export function astOf(rel) {
  const key = rel.replace(/\\/g, '/');
  if (astCache.has(key)) return astCache.get(key);
  const full = path.join(ROOT, key);
  const text = fs.readFileSync(full, 'utf8');
  const kind = key.endsWith('.tsx') ? ts.ScriptKind.TSX : key.endsWith('.js') || key.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, kind);
  astCache.set(key, sf);
  return sf;
}

function isFnLike(n) {
  return n && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n));
}

/** 找函数节点（FunctionDeclaration / const 箭头 / const function / 类方法）；找不到抛错 */
export function findFn(rel, name) {
  const sf = astOf(rel);
  let found = null;
  (function walk(n) {
    if (found) return;
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name && ts.isIdentifier(n.name) && n.name.text === name) { found = n; return; }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer && isFnLike(n.initializer)) { found = n.initializer; return; }
    ts.forEachChild(n, walk);
  })(sf);
  if (!found) throw new Error(`findFn: 未找到函数 ${name}（${rel}）`);
  return found;
}

/** 函数体节点（块体或箭头表达式体） */
export function fnBody(rel, name) {
  const fn = findFn(rel, name);
  if (!fn.body) throw new Error(`fnBody: ${name} 无函数体`);
  return fn.body;
}

function calleePath(expr) {
  if (!expr) return null;
  if (expr.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (expr.kind === ts.SyntaxKind.SuperKeyword) return 'super';
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const base = calleePath(expr.expression);
    return base ? `${base}.${expr.name.text}` : null;
  }
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isAsExpression(expr)) return calleePath(expr.expression);
  if (ts.isCallExpression(expr)) {
    const inner = calleePath(expr.expression);
    return inner ? `${inner}()` : null;
  }
  if (ts.isElementAccessExpression(expr)) {
    const base = calleePath(expr.expression);
    return base ? `${base}[]` : null;
  }
  return null;
}

/** 子树内所有调用/构造的「被调路径」列表（去重）：'foo' / 'hud.showToast' / 'new ChatSession' */
export function calleesIn(node) {
  const out = new Set();
  (function walk(n) {
    if (ts.isCallExpression(n)) {
      const p = calleePath(n.expression);
      if (p) out.add(p);
    } else if (ts.isNewExpression(n)) {
      const p = calleePath(n.expression);
      if (p) out.add('new ' + p);
    }
    ts.forEachChild(n, walk);
  })(node);
  return [...out];
}

export function calleesOf(rel, fnName) {
  return calleesIn(fnBody(rel, fnName));
}

export function calleesOfFile(rel) {
  return calleesIn(astOf(rel));
}

/** 子树内所有标识符名（去重，含属性名/属性访问右侧名） */
export function identifiersIn(node) {
  const out = new Set();
  (function walk(n) {
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) out.add(n.text);
    ts.forEachChild(n, walk);
  })(node);
  return [...out];
}

export function identifiersOf(rel, fnName) {
  return identifiersIn(fnBody(rel, fnName));
}

export function identifiersOfFile(rel) {
  return identifiersIn(astOf(rel));
}

/** 文件里的 import/export-from 静态说明符 + import() 动态说明符 */
export function moduleSpecifiers(rel) {
  const sf = astOf(rel);
  const out = { static: [], dynamic: [] };
  (function walk(n) {
    if (ts.isImportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.static.push(n.moduleSpecifier.text);
    else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.static.push(n.moduleSpecifier.text);
    else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) out.dynamic.push(n.arguments[0].text);
    ts.forEachChild(n, walk);
  })(sf);
  return out;
}

/** 对象字面量里某属性是否给某个调用/函数名传了指定属性名（如 createResumeRecord({ sec: ... })） */
export function propertyAssignedInCallTo(node, calleeName, propName) {
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isCallExpression(n) && calleePath(n.expression) === calleeName) {
      for (const a of n.arguments) {
        if (ts.isObjectLiteralExpression(a)) {
          for (const p of a.properties) {
            if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p))) {
              const nm = p.name && ts.isIdentifier(p.name) ? p.name.text : p.name && ts.isStringLiteral(p.name) ? p.name.text : null;
              if (nm === propName) { hit = true; return; }
            }
          }
        }
      }
    }
    ts.forEachChild(n, walk);
  })(node);
  return hit;
}

/** 文件内是否有某标识符被调用（任意位置） */
export function hasCall(rel, callee) {
  return calleesOfFile(rel).includes(callee);
}

/** 变量声明 `const X = callee(...)` 的初始化被调路径（无则 null） */
export function varInitCallee(rel, varName) {
  const sf = astOf(rel);
  let res = null;
  (function walk(n) {
    if (res !== null) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === varName && n.initializer) {
      const init = n.initializer;
      if (ts.isNewExpression(init)) { res = 'new ' + (calleePath(init.expression) || '(unknown)'); return; }
      if (ts.isCallExpression(init)) { res = calleePath(init.expression) || '(unknown)'; return; }
    }
    ts.forEachChild(n, walk);
  })(sf);
  return res;
}

/** 对象字面量里 `prop: <标识符>` 的属性值标识符名列表（如 onMessage: onNetWire → ['onNetWire']） */
export function objectPropValues(rel, propName) {
  const sf = astOf(rel);
  const out = [];
  (function walk(n) {
    if (ts.isPropertyAssignment(n)) {
      const nm = n.name && ts.isIdentifier(n.name) ? n.name.text : n.name && ts.isStringLiteral(n.name) ? n.name.text : null;
      if (nm === propName && ts.isIdentifier(n.initializer)) out.push(n.initializer.text);
    }
    ts.forEachChild(n, walk);
  })(sf);
  return out;
}

/** 子树内所有成员访问路径（a.b / a.b.c；不含调用括号），去重 */
export function memberAccessesIn(node) {
  const out = new Set();
  (function walk(n) {
    if (ts.isPropertyAccessExpression(n)) {
      const p = calleePath(n);
      if (p) out.add(p);
    }
    ts.forEachChild(n, walk);
  })(node);
  return [...out];
}
export function memberAccessesOfFile(rel) {
  return memberAccessesIn(astOf(rel));
}

/** 文件内是否存在调用 callee(...) 且实参子树里出现标识符/字符串 argName（如 sessionStorage.setItem(RESUME_STORAGE_KEY, ...)) */
export function callArgsContain(rel, callee, argName) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isCallExpression(n) && calleePath(n.expression) === callee) {
      for (const a of n.arguments) {
        let found = false;
        (function sub(m) {
          if (found) return;
          if ((ts.isIdentifier(m) && m.text === argName) || (ts.isStringLiteral(m) && m.text === argName)) { found = true; return; }
          ts.forEachChild(m, sub);
        })(a);
        if (found) { hit = true; return; }
      }
    }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}

/** 解析一段内存中的 TS 文本为 SourceFile（用于验证结构分析器自身的负样本，不读仓库文件） */
export function parseVirtual(text) {
  return ts.createSourceFile('virtual.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** 子树内所有字符串字面量文本（去重） */
export function stringLiteralsIn(node) {
  const out = new Set();
  (function walk(n) {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.add(n.text);
    ts.forEachChild(n, walk);
  })(node);
  return [...out];
}

/** 函数体内「有序」调用序列（保留重复与出现顺序；用于顺序类结构断言，如决策先于建层） */
export function calleesOrderedIn(node) {
  const out = [];
  (function walk(n) {
    if (ts.isCallExpression(n)) {
      const p = calleePath(n.expression);
      if (p) out.push(p);
    } else if (ts.isNewExpression(n)) {
      const p = calleePath(n.expression);
      if (p) out.push('new ' + p);
    }
    ts.forEachChild(n, walk);
  })(node);
  return out;
}
export function calleesOrderedOf(rel, fnName) {
  return calleesOrderedIn(fnBody(rel, fnName));
}

/** 函数体内所有成员访问路径（a.b.c），去重 */
export function memberAccessesOf(rel, fnName) {
  return memberAccessesIn(fnBody(rel, fnName));
}

/** 是否存在函数声明/const 箭头/类方法（不抛错版本） */
export function hasFunction(rel, name) {
  try { findFn(rel, name); return true; } catch { return false; }
}

/** 文件中所有 `propName: <initializer>` 的 initializer 里出现的被调名字（扁平） */
export function propertyInitializerCallees(rel, propName) {
  const sf = astOf(rel);
  const out = [];
  (function walk(n) {
    if (ts.isPropertyAssignment(n)) {
      const nm = n.name && ts.isIdentifier(n.name) ? n.name.text : n.name && ts.isStringLiteral(n.name) ? n.name.text : null;
      if (nm === propName) out.push(...calleesIn(n.initializer));
    }
    ts.forEachChild(n, walk);
  })(sf);
  return out;
}

/** 是否有「非字面量的动态 import()」（变量拼接，避免打包器把运行时打进首屏 bundle） */
export function hasDynamicVarImport(rel) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const a = n.arguments[0];
      if (!(a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)))) hit = true;
    }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}

/** 某模块从 spec 的具名导入集合与再导出集合（import {a as b} 取 imported 名；type 导入同样计入） */
export function importNamesFrom(rel, spec) {
  const sf = astOf(rel);
  const imports = [], exports = [];
  (function walk(n) {
    if (ts.isImportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === spec) {
      if (n.importClause && n.importClause.name) imports.push(n.importClause.name.text);
      const b = n.importClause && n.importClause.namedBindings;
      if (b && ts.isNamedImports(b)) for (const el of b.elements) imports.push((el.propertyName || el.name).text);
    }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === spec
      && n.exportClause && ts.isNamedExports(n.exportClause)) {
      for (const el of n.exportClause.elements) exports.push((el.propertyName || el.name).text);
    }
    ts.forEachChild(n, walk);
  })(sf);
  return { imports, exports };
}

/** 文件内是否存在 callee({ prop: '<literal value>' }) 形式的调用（如 encodeMatchWire({ t: 'score' })） */
export function callHasObjectPropLiteral(rel, callee, prop, value) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isCallExpression(n) && calleePath(n.expression) === callee) {
      for (const a of n.arguments) {
        if (!ts.isObjectLiteralExpression(a)) continue;
        for (const p of a.properties) {
          if (!ts.isPropertyAssignment(p)) continue;
          const nm = ts.isIdentifier(p.name) ? p.name.text : ts.isStringLiteral(p.name) ? p.name.text : null;
          if (nm === prop && ts.isStringLiteral(p.initializer) && p.initializer.text === value) { hit = true; return; }
        }
      }
    }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}
