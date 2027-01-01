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
/** 导出名（export 修饰的声明 + export {a as b}） */
export function exportedNames(rel) {
  const sf = astOf(rel);
  const out = new Set();
  (function walk(n) {
    if (ts.isVariableStatement(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) {
      const mods = ts.canHaveModifiers(n) ? ts.getModifiers(n) : undefined;
      const isExport = (mods || []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (isExport) {
        if (ts.isVariableStatement(n)) {
          for (const d of n.declarationList.declarations) if (ts.isIdentifier(d.name)) out.add(d.name.text);
        } else if (n.name && ts.isIdentifier(n.name)) out.add(n.name.text);
      }
    }
    if (ts.isExportDeclaration(n) && n.exportClause && ts.isNamedExports(n.exportClause)) {
      for (const el of n.exportClause.elements) out.add((el.propertyName || el.name).text);
    }
    ts.forEachChild(n, walk);
  })(sf);
  return [...out];
}

/** 文件内所有本地声明名（变量/函数/类，任意作用域；用于“无本地重定义”断言） */
export function declaredNames(rel) {
  const sf = astOf(rel);
  const out = new Set();
  (function walk(n) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) out.add(n.name.text);
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name && ts.isIdentifier(n.name)) out.add(n.name.text);
    ts.forEachChild(n, walk);
  })(sf);
  return [...out];
}

/** 子树内模板字符串头文本（`轮到${x}` → '轮到'） */
export function templateHeadsIn(node) {
  const out = [];
  (function walk(n) {
    if (ts.isTemplateHead(n)) out.push(n.text);
    ts.forEachChild(n, walk);
  })(node);
  return out;
}

/** callee(...) 调用实参里出现的模板头文本 */
export function callArgTemplateHeads(rel, callee) {
  const sf = astOf(rel);
  const out = [];
  (function walk(n) {
    if (ts.isCallExpression(n) && calleePath(n.expression) === callee) {
      for (const a of n.arguments) out.push(...templateHeadsIn(a));
    }
    ts.forEachChild(n, walk);
  })(sf);
  return out;
}

/** 文件内是否存在 `typeof <ident>` 表达式 */
export function hasTypeofIdentifier(rel, ident) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isTypeOfExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === ident) { hit = true; return; }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}

/** 函数是否有名为 paramName 的可选参数（如 showToast(..., diag?: string)） */
export function functionHasOptionalParam(rel, fnName, paramName) {
  const fn = findFn(rel, fnName);
  return !!(fn.parameters || []).some((p) => ts.isIdentifier(p.name) && p.name.text === paramName && !!p.questionToken);
}

/** 文件内按被调「末段名」计数（如 trapFocus / release），返回 {name: count} */
export function callBasenameCounts(rel) {
  const sf = astOf(rel);
  const counts = {};
  (function walk(n) {
    if (ts.isCallExpression(n)) {
      const p = calleePath(n.expression);
      if (p) {
        const base = p.split('.').pop();
        counts[base] = (counts[base] || 0) + 1;
      }
    }
    ts.forEachChild(n, walk);
  })(sf);
  return counts;
}

/** 是否存在调用 `callee(...)` 且实参恰为给定字符串字面量序列（如 el.setAttribute('role','status')） */
export function callHasStringArgs(rel, callee, argValues) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isCallExpression(n)) {
      const p = calleePath(n.expression);
      if (p && (p === callee || p.endsWith('.' + callee)) && n.arguments.length === argValues.length
        && n.arguments.every((a, i) => ts.isStringLiteral(a) && a.text === argValues[i])) { hit = true; return; }
    }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}

function initFacts(init) {
  const optionalCallees = [];
  let hasNullish = false;
  let optionalCallNullish = false;
  (function walk(n) {
    if (ts.isCallExpression(n) && n.questionDotToken) {
      const p = calleePath(n.expression);
      if (p) optionalCallees.push(p);
    }
    ts.forEachChild(n, walk);
  })(init);
  (function walk(n) {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      hasNullish = true;
      let hasOptCall = false;
      (function sub(m) {
        if (ts.isCallExpression(m) && m.questionDotToken) hasOptCall = true;
        ts.forEachChild(m, sub);
      })(n);
      if (hasOptCall) optionalCallNullish = true;
    }
    ts.forEachChild(n, walk);
  })(init);
  return {
    found: true,
    callees: calleesIn(init),
    calleesOrdered: calleesOrderedIn(init),
    identifiers: identifiersIn(init),
    members: memberAccessesIn(init),
    hasNullish,
    optionalCallees,
    optionalCallNullish
  };
}

/** 变量初始值结构信息（callees/identifiers/members/可选调用/?? 回退） */
export function varInitInfo(rel, varName) {
  const sf = astOf(rel);
  let init = null;
  (function walk(n) {
    if (init) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === varName && n.initializer) { init = n.initializer; return; }
    ts.forEachChild(n, walk);
  })(sf);
  if (!init) return { found: false, callees: [], calleesOrdered: [], identifiers: [], members: [], hasNullish: false, optionalCallees: [], optionalCallNullish: false };
  return initFacts(init);
}

/** 对象字面量属性初始值结构信息（SourceFile 级，供真实文件与虚拟负样本共用） */
function objectPropInfoInSf(sf, varName, propName) {
  let obj = null;
  (function walk(n) {
    if (obj) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === varName && n.initializer && ts.isObjectLiteralExpression(n.initializer)) { obj = n.initializer; return; }
    ts.forEachChild(n, walk);
  })(sf);
  if (!obj) return { found: false, callees: [], calleesOrdered: [], identifiers: [], members: [], hasNullish: false, optionalCallees: [], optionalCallNullish: false };
  let propInit = null;
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const nm = ts.isIdentifier(p.name) ? p.name.text : ts.isStringLiteral(p.name) ? p.name.text : null;
    if (nm === propName) { propInit = p.initializer; break; }
  }
  if (!propInit) return { found: false, callees: [], calleesOrdered: [], identifiers: [], members: [], hasNullish: false, optionalCallees: [], optionalCallNullish: false };
  return initFacts(propInit);
}

/** 变量对象字面量某属性的初始值结构信息 */
export function varObjectPropInfo(rel, varName, propName) {
  return objectPropInfoInSf(astOf(rel), varName, propName);
}

/** 虚拟源码（负样本用）对象属性初始值结构信息 */
export function virtualObjectPropInfo(text, varName, propName) {
  return objectPropInfoInSf(parseVirtual(text), varName, propName);
}

/** 文件内所有以 `?.` 形式发起的调用路径（如 activeBehavior().input.fromWorld） */
export function optionalCalleesOfFile(rel) {
  const sf = astOf(rel);
  const out = [];
  (function walk(n) {
    if (ts.isCallExpression(n) && n.questionDotToken) {
      const p = calleePath(n.expression);
      if (p) out.push(p);
    }
    ts.forEachChild(n, walk);
  })(sf);
  return out;
}
/** 节点结构事实快照（调用/新建/赋值/成员/字符串，供分支/块级结构断言复用） */
function collectFacts(node) {
  const calls = [], newCalls = [], ordered = [], assigned = [], members = [], strings = [], identifiers = [];
  const numbers = [], templates = [], events = [];
  (function walk(n) {
    if (ts.isCallExpression(n)) {
      const p = calleePath(n.expression);
      if (p) {
        calls.push(p);
        ordered.push(p);
        events.push('call:' + p);
      }
    } else if (ts.isNewExpression(n)) {
      const p = calleePath(n.expression);
      if (p) {
        newCalls.push(p);
        ordered.push('new ' + p);
        events.push('new:' + p);
      }
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = calleePath(n.left);
      if (target) {
        const lit = ts.isStringLiteral(n.right) ? n.right.text
          : n.right.kind === ts.SyntaxKind.TrueKeyword ? true
          : n.right.kind === ts.SyntaxKind.FalseKeyword ? false
          : n.right.kind === ts.SyntaxKind.NullKeyword ? null : undefined;
        assigned.push({ target, valuePath: calleePath(n.right), literal: lit, pos: n.getStart() });
        events.push('assign:' + target);
      }
    }
    if (ts.isPropertyAccessExpression(n)) {
      const p = calleePath(n);
      if (p) members.push(p);
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      strings.push(n.text);
      events.push('str:' + n.text);
    }
    if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      templates.push(n.text);
    }
    if (ts.isNumericLiteral(n)) {
      const v = Number(n.text);
      numbers.push(v);
      events.push('num:' + n.text);
    }
    if (ts.isIdentifier(n)) identifiers.push(n.text);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) events.push('decl:' + n.name.text);
    ts.forEachChild(n, walk);
  })(node);
  return { calls, newCalls, ordered, assigned, members, strings, identifiers, numbers, templates, events };
}

/** 整个文件的结构事实 */
export function fileFacts(rel) {
  return collectFacts(astOf(rel));
}

/** 函数体结构事实 */
export function fnFacts(rel, fnName) {
  return collectFacts(fnBody(rel, fnName));
}

/** 函数体内某 if 分支（test 形如 <member> === '<literal>'）的分支事实 {then, else} */
export function ifBranchFacts(rel, fnName, memberPath, literal) {
  const body = fnBody(rel, fnName);
  let found = null;
  (function walk(n) {
    if (found) return;
    if (ts.isIfStatement(n) && n.expression && ts.isBinaryExpression(n.expression)) {
      const b = n.expression;
      if ((b.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        || b.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)) {
        const left = calleePath(b.left);
        const rightLit = ts.isStringLiteral(b.right) ? b.right.text : null;
        const leftLit = ts.isStringLiteral(b.left) ? b.left.text : null;
        const right = calleePath(b.right);
        if ((left === memberPath && rightLit === literal) || (leftLit === literal && right === memberPath)) {
          found = n;
        }
      }
    }
    ts.forEachChild(n, walk);
  })(body);
  if (!found) return { found: false, then: collectFacts(body), else: collectFacts(body) };
  return {
    found: true,
    then: collectFacts(found.thenStatement),
    else: found.elseStatement ? collectFacts(found.elseStatement) : { calls: [], newCalls: [], assigned: [], members: [], strings: [], identifiers: [] }
  };
}

/** 函数体内第一个 catch 块的事实 */
export function catchFactsOf(rel, fnName) {
  const body = fnBody(rel, fnName);
  let clause = null;
  (function walk(n) {
    if (clause) return;
    if (ts.isCatchClause(n)) { clause = n; return; }
    ts.forEachChild(n, walk);
  })(body);
  if (!clause) return { found: false, ...collectFacts(body) };
  return { found: true, ...collectFacts(clause.block) };
}

/** 函数体内赋值事实列表（member/ident 赋值 + 字面量/路径 + 位置） */
export function assignmentsOf(rel, fnName) {
  return collectFacts(fnBody(rel, fnName)).assigned;
}

/** 文件内赋值事实列表 */
export function assignmentsOfFile(rel) {
  return collectFacts(astOf(rel)).assigned;
}

/** 类/接口成员名（字段/方法/getter），含可选方法 */
export function classMemberNames(rel, className) {
  const sf = astOf(rel);
  const out = [];
  (function walk(n) {
    if ((ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)) && n.name && ts.isIdentifier(n.name) && n.name.text === className) {
      for (const m of n.members || []) {
        if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) out.push(m.name.text);
      }
      return;
    }
    ts.forEachChild(n, walk);
  })(sf);
  return out;
}

/** 接口是否声明可选成员（method/property 带 ?） */
export function interfaceHasOptionalMember(rel, ifaceName, memberName) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isInterfaceDeclaration(n) && n.name && n.name.text === ifaceName) {
      for (const m of n.members || []) {
        if (m.name && ts.isIdentifier(m.name) && m.name.text === memberName && m.questionToken) hit = true;
      }
      return;
    }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}

/** 首次出现某调用（按末段名匹配）/ 某成员赋值目标的源码位置（找不到返回 -1） */
export function firstCallPos(rel, calleeName) {
  const sf = astOf(rel);
  let pos = -1;
  (function walk(n) {
    if (pos >= 0) return;
    if (ts.isCallExpression(n)) {
      const p = calleePath(n.expression);
      if (p && (p === calleeName || p.endsWith('.' + calleeName))) { pos = n.getStart(sf); return; }
    }
    ts.forEachChild(n, walk);
  })(sf);
  return pos;
}

export function firstAssignPos(rel, targetPath) {
  const sf = astOf(rel);
  let pos = -1;
  (function walk(n) {
    if (pos >= 0) return;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && calleePath(n.left) === targetPath) {
      pos = n.getStart(sf); return;
    }
    ts.forEachChild(n, walk);
  })(sf);
  return pos;
}

/** 调用实参子树里是否出现某成员访问路径（如 resetBoardForMatch(ms.sideToMove(), ms)） */
export function callArgsMemberContain(rel, callee, memberPath) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if ((ts.isCallExpression(n) || ts.isNewExpression(n))) {
      const p = calleePath(n.expression);
      if (p && (p === callee || p.endsWith('.' + callee))) {
        for (const a of n.arguments || []) {
          if (memberAccessesIn(a).includes(memberPath)) { hit = true; return; }
        }
      }
    }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}

/** 是否存在成员赋值 target = '<literal>'（字符串/布尔/null） */
export function hasAssignedLiteral(rel, targetPath, literal) {
  return assignmentsOfFile(rel).some((a) => a.target === targetPath && a.literal === literal);
}

/** 调用 callee 是否出现（支持 new 表达式） */
export function hasCallOrNew(rel, callee) {
  const sf = astOf(rel);
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const p = calleePath(n.expression);
      if (p && (p === callee || p.endsWith('.' + callee))) hit = true;
    }
    ts.forEachChild(n, walk);
  })(sf);
  return hit;
}
/** 有序收集某调用（按 calleePath 精确匹配）的首个字符串字面量实参（如 markOrder('tickIdle', i) 序列） */
export function callArgLiteralsOrdered(rel, fnName, callee) {
  const out = [];
  (function walk(n) {
    if (ts.isCallExpression(n) && calleePath(n.expression) === callee) {
      const a = n.arguments && n.arguments[0];
      if (a && ts.isStringLiteral(a)) out.push(a.text);
    }
    ts.forEachChild(n, walk);
  })(fnBody(rel, fnName));
  return out;
}

/** 函数体内模板字符串全部片段文本（head/middle/tail，供“文案不得内联”结构性判断） */
export function templateAllTextsIn(node) {
  const out = [];
  (function walk(n) {
    if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) out.push(n.text);
    ts.forEachChild(n, walk);
  })(node);
  return out;
}
/** 函数体内 new Ctor(...) 的实参子树是否包含某标识符（如 new FlipRuntime(hooks, deps, pieceFrameDeps)） */
export function newArgsContainIdent(rel, fnName, ctor, ident) {
  let hit = false;
  (function walk(n) {
    if (hit) return;
    if (ts.isNewExpression(n) && calleePath(n.expression) === ctor) {
      for (const a of n.arguments || []) {
        let found = false;
        (function sub(m) {
          if (found) return;
          if (ts.isIdentifier(m) && m.text === ident) { found = true; return; }
          ts.forEachChild(m, sub);
        })(a);
        if (found) { hit = true; return; }
      }
    }
    ts.forEachChild(n, walk);
  })(fnBody(rel, fnName));
  return hit;
}
