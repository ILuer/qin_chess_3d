#!/usr/bin/env node
/**
 * anchor-audit.mjs —— 门禁「源码文本锚点」审计（A9 / G3 工程债度量）
 *
 * 问题：部分门禁脚本直接读 `src/**` 源码文本，再用正则 / includes / 断言去“看字”
 * （例：`assert.match(MAIN, /.../)`）。这类锚点与实现细节互锁：改实现措辞就假红，
 * 实现真坏了也可能因为别处仍匹配而假绿。A9/G3 要求：判定下沉纯策略 + 行为断言。
 *
 * 本工具用 TypeScript AST 做轻量污点分析：从「读取 src/** 文件」出发，沿变量赋值、
 * 对象字面量、字符串拼接、本地函数实参/返回值传播，最后数 `assert.*(...)` 中
 * 触达污点的断言调用点 = 文本锚点数（sink）。`if (<污点>) throw` 也计 1 处。
 *
 * 用法：
 *   node scripts/anchor-audit.mjs            # 打印逐门禁锚点表 + 合计
 *   node scripts/anchor-audit.mjs --json     # 机器可读（供 check-anchor-budget 比对账本）
 * 退出码恒为 0（纯审计；门禁在 check-anchor-budget.mjs）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(ROOT, 'scripts');

/** 读文件文本的形参名（各门禁惯用命名）：read / load / loadFile / readText / readSite */
const READ_HELPERS = new Set(['read', 'load', 'loadFile', 'readText', 'readSrc']);
const SRC_PATH_RE = /(?:^|['"`/\\\s])(src\/[A-Za-z0-9_./-]+)/;
const STRING_TRANSFORMS = new Set([
  'replace', 'replaceAll', 'concat', 'trim', 'trimStart', 'trimEnd', 'slice', 'substring',
  'substr', 'split', 'toLowerCase', 'toUpperCase', 'normalize'
]);

function listGates() {
  return fs.readdirSync(SCRIPTS).filter((f) => f.startsWith('check-') && f.endsWith('.mjs')).sort();
}

/** 提取某表达式源码文本里出现的 src/** 路径（粗粒度，仅用于读源定位）。 */
function srcPathsIn(node, sf) {
  const out = [];
  const text = node.getText(sf);
  let m;
  const re = /src\/[A-Za-z0-9_./-]+/g;
  while ((m = re.exec(text)) !== null) out.push(m[0]);
  return out;
}

function analyzeGate(file, filter = () => true) {
  const full = path.join(SCRIPTS, file);
  const text = fs.readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

  // ── 作用域与声明解析 ────────────────────────────────────────────────
  /** name -> Set<declNode>（同作用域块内以最近声明为准；同名多处声明都记） */
  const scopeOf = new Map(); // node -> Scope
  class Scope {
    constructor(parent) { this.parent = parent; this.decls = new Map(); }
    add(name, decl) {
      if (!this.decls.has(name)) this.decls.set(name, new Set());
      this.decls.get(name).add(decl);
    }
    resolve(name) {
      let s = this;
      while (s) {
        if (s.decls.has(name)) return s.decls.get(name);
        s = s.parent;
      }
      return null;
    }
  }
  function bindingIds(name) {
    const out = [];
    (function walk(n) {
      if (ts.isIdentifier(n)) out.push(n);
      else ts.forEachChild(n, walk);
    })(name);
    return out;
  }
  const tainted = new Set(); // declNode（变量名 Identifier / 参数 Identifier）被污点标记
  const retTainted = new Set(); // 函数节点：返回值可能带污点
  const srcReads = new Set(); // 该门禁读了哪些 src 文件

  const rootScope = new Scope(null);
  // 作用域表：node→Scope（从任意节点向上查找声明）
  // 重新实现一个与 buildScopes 同构的作用域表（node→Scope），便于从任意节点向上解析。
  const nodeScope = new Map();
  function buildScopeMap(node, scope) {
    let inner = scope;
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
      inner = new Scope(scope);
      if (node.name && ts.isIdentifier(node.name)) scope.add(node.name.text, node.name);
      for (const p of node.parameters) for (const id of bindingIds(p.name)) inner.add(id.text, id);
    } else if (ts.isBlock(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCatchClause(node) || ts.isModuleBlock(node) || ts.isSourceFile(node)) {
      inner = new Scope(scope);
    }
    if (ts.isVariableDeclaration(node)) for (const id of bindingIds(node.name)) inner.add(id.text, id);
    if (ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) {
      const n = node.name;
      if (n && ts.isIdentifier(n)) inner.add(n.text, n);
    }
    nodeScope.set(node, inner);
    ts.forEachChild(node, (c) => buildScopeMap(c, inner));
  }
  buildScopeMap(sf, rootScope);

  function declScopeOf(declNameNode) {
    // declNameNode 所在最近 Scope 容器
    let cur = declNameNode.parent;
    while (cur) {
      if (nodeScope.has(cur)) return nodeScope.get(cur);
      cur = cur.parent;
    }
    return rootScope;
  }
  function resolveIdentifier(id) {
    let cur = id.parent;
    while (cur) {
      const s = nodeScope.get(cur);
      if (s) {
        const d = s.resolve(id.text);
        if (d) return d;
      }
      cur = cur.parent;
    }
    return null;
  }

  // ── 本地函数表（名字 -> 函数节点列表）────────────────────────────────
  const functionsByName = new Map();
  const addFn = (name, fn) => {
    const arr = functionsByName.get(name) || [];
    arr.push(fn);
    functionsByName.set(name, arr);
  };
  (function collectFns(n) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name && ts.isIdentifier(n.name)) {
      addFn(n.name.text, n);
    }
    // const f = (…) => … / const f = function(…) {…}
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer
      && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      addFn(n.name.text, n.initializer);
    }
    ts.forEachChild(n, collectFns);
  })(sf);

  // 读 src 的本地函数名：函数体内直接/间接含 readFileSync 且其入参拼进路径。
  const helpers = new Set(READ_HELPERS);
  for (const [name, fns] of functionsByName) {
    for (const fn of fns) {
      const body = fn.body ? fn.body.getText(sf) : '';
      if (/readFileSync\s*\(/.test(body) && /\$?\{?\s*(?:rel|p|path|file|name)\b/.test(body)) helpers.add(name);
    }
  }

  function callReadsSrc(call) {
    const expr = call.expression;
    let name = null;
    if (ts.isIdentifier(expr)) name = expr.text;
    if (name && helpers.has(name)) {
      const paths = [];
      for (const a of call.arguments) {
        const t = a.getText(sf);
        if (t.startsWith("'src/") || t.startsWith('"src/') || t.startsWith('`src/')) paths.push(...srcPathsIn(a, sf));
      }
      const kept = paths.filter(filter);
      if (kept.length) return kept;
    }
    // 直接 fs.readFileSync(...) / readFileSync(...)
    const calleeText = expr.getText(sf).trim();
    if (/(?:^|[.\s])readFileSync$/.test(calleeText)) {
      // 仅当调用实参里确实出现 src/ 路径字面量（如 readFileSync(process.cwd() + '/src/main.ts')）
      const argText = call.arguments.map((a) => a.getText(sf)).join(',');
      if (/src\//.test(argText)) return srcPathsIn(call, sf).filter(filter);
    }
    return null;
  }

  const isFunctionNode = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);

  function findEnclosingFunction(node) {
    let cur = node.parent;
    while (cur) {
      if (isFunctionNode(cur)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  // expression 是否“引用”了污点符号（直接或经传播）
  function exprTainted(expr) {
    if (!expr) return false;
    if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isTypeAssertionExpression(expr) || ts.isAwaitExpression(expr)) {
      return exprTainted(expr.expression);
    }
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) || ts.isNumericLiteral(expr) || ts.isRegularExpressionLiteral(expr) || expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword || expr.kind === ts.SyntaxKind.NullKeyword) return false;
    if (ts.isIdentifier(expr)) {
      const decls = resolveIdentifier(expr);
      if (!decls) return false;
      for (const d of decls) if (tainted.has(d)) return true;
      return false;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      if (exprTainted(expr.expression)) return true;
      // SRC.main 风格：对象污点已粗粒度传播；另处理 read(...).x 链
      return false;
    }
    if (ts.isElementAccessExpression(expr)) return exprTainted(expr.expression) || exprTainted(expr.argumentExpression);
    if (ts.isTemplateExpression(expr)) {
      if (exprTainted(expr.head)) return true;
      return expr.templateSpans.some((sp) => exprTainted(sp.expression) || exprTainted(sp.literal));
    }
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        return exprTainted(expr.left) || exprTainted(expr.right);
      }
      return false;
    }
    if (ts.isConditionalExpression(expr)) return exprTainted(expr.whenTrue) || exprTainted(expr.whenFalse) || exprTainted(expr.condition);
    if (ts.isCallExpression(expr)) {
      const direct = callReadsSrc(expr);
      if (direct && direct.length) return true;
      const callee = expr.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        const m = callee.name.text;
        if (STRING_TRANSFORMS.has(m)) {
          if (exprTainted(callee.expression)) return true;
        }
        // 数组/集合方法：some/filter/every/find/join/map ... 在污点对象上
        if (['filter', 'some', 'every', 'find', 'map', 'join', 'flatMap', 'reduce', 'includes', 'indexOf', 'test', 'match', 'matchAll', 'split'].includes(m)) {
          return exprTainted(callee.expression);
        }
        return false;
      }
      if (ts.isIdentifier(callee)) {
        const name = callee.text;
        const fns = functionsByName.get(name);
        if (fns) {
          // 本地函数调用：返回值是否污点（fixpoint 维护）
          if (fns.some((f) => retTainted.has(f))) return true;
          // 或实参污点且有参数直接 return（保守：不判）
          return false;
        }
      }
      if (ts.isArrowFunction(callee) && ts.isBlock(callee.body)) {
        return blockReturnsTainted(callee.body, callee);
      }
      return false;
    }
    if (ts.isArrayLiteralExpression(expr)) return expr.elements.some((e) => exprTainted(e));
    if (ts.isObjectLiteralExpression(expr)) {
      return expr.properties.some((p) => {
        if (ts.isShorthandPropertyAssignment(p)) return exprTainted(p.name);
        if (ts.isPropertyAssignment(p)) return exprTainted(p.initializer);
        return false;
      });
    }
    if (ts.isSpreadElement(expr)) return exprTainted(expr.expression);
    return false;
  }

  // 表达式里是否出现任何污点引用（用于调用实参/断言实参）
  function containsTaintedRef(node) {
    let found = false;
    (function walk(n) {
      if (found) return;
      if (ts.isIdentifier(n)) {
        const decls = resolveIdentifier(n);
        if (decls) for (const d of decls) if (tainted.has(d)) { found = true; return; }
      }
      if (ts.isCallExpression(n) && callReadsSrc(n)) { found = true; return; }
      ts.forEachChild(n, walk);
    })(node);
    return found;
  }

  function blockReturnsTainted(body, fnNode) {
    let ret = false;
    (function walk(n) {
      if (ret) return;
      if (n !== fnNode && isFunctionNode(n)) return; // 不下钻嵌套函数
      if (ts.isReturnStatement(n) && n.expression && exprTainted(n.expression)) { ret = true; return; }
      ts.forEachChild(n, walk);
    })(body);
    return ret;
  }

  // ── Fixpoint：传播污点 ─────────────────────────────────────────────
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 40) {
    changed = false;
    (function visit(n) {
      if (ts.isVariableDeclaration(n) && n.initializer) {
        const v = exprTainted(n.initializer);
        if (v) {
          for (const id of bindingIds(n.name)) {
            if (!tainted.has(id)) { tainted.add(id); changed = true; }
            // 解构/对象字面量粗传播：同时按声明节点登记（exprTainted 的 Identifier 解析按 identifier 节点）
          }
        }
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
        if (exprTainted(n.right)) {
          const decls = resolveIdentifier(n.left);
          if (decls) for (const d of decls) if (!tainted.has(d)) { tainted.add(d); changed = true; }
        }
      }
      // 函数返回值
      if (isFunctionNode(n) && n.body) {
        let rt = false;
        if (ts.isBlock(n.body)) rt = blockReturnsTainted(n.body, n);
        else rt = exprTainted(n.body);
        if (rt && !retTainted.has(n)) { retTainted.add(n); changed = true; }
      }
      // 调用本地函数：实参污点 → 形参污点
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        const fns = functionsByName.get(n.expression.text);
        if (fns) {
          n.arguments.forEach((a, i) => {
            if (!exprTainted(a)) return;
            for (const fn of fns) {
              const p = fn.parameters[i];
              if (!p) return;
              for (const id of bindingIds(p.name)) {
                if (!tainted.has(id)) { tainted.add(id); changed = true; }
              }
            }
          });
        }
      }
      // 函数表达式/箭头函数 .call/.apply 忽略
      ts.forEachChild(n, visit);
    })(sf);
  }

  // ── Sink 统计 ───────────────────────────────────────────────────────
  const sinkLines = [];
  function isTaintedExprDeep(expr) {
    return exprTainted(expr) || containsTaintedRef(expr);
  }
  (function walkSinks(n) {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const base = n.expression.expression;
      const method = n.expression.name.text;
      if (ts.isIdentifier(base) && base.text === 'assert') {
        const args = n.arguments;
        // assert.ok/equal/match/... 任一实参触达污点 → 文本锚点
        if (args.some((a) => isTaintedExprDeep(a))) {
          sinkLines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
          return; // 标签不重复计入
        }
      }
      // o.includes(...) 这种条件式断言也算（仅当整个表达式触及污点且出现于条件/布尔位置）
    }
    // if (<污点表达式>) throw ...
    if (ts.isIfStatement(n) && isTaintedExprDeep(n.expression)) {
      const t = n.thenStatement.getText(sf);
      if (/\bthrow\b/.test(t)) {
        sinkLines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(n, walkSinks);
  })(sf);

  // 读过的 src 文件集合（全量扫，不依赖污点）
  (function collectReads(n) {
    if (ts.isCallExpression(n)) {
      const paths = callReadsSrc(n);
      if (paths) for (const p of paths) srcReads.add(p);
    }
    ts.forEachChild(n, collectReads);
  })(sf);

  const uniq = [...new Set(sinkLines)].sort((a, b) => a - b);
  return { gate: file, anchors: uniq.length, lines: uniq, srcReads: [...srcReads].sort() };
}

/** 锚点分类：code=src 下 .ts/.js 源码文本；markup=src 下 .html/.css（模板/样式结构，计入但单列） */
const isMarkup = (p) => /\.(?:html|css)$/.test(p);
const codeFilter = (p) => !isMarkup(p);
const markupFilter = (p) => isMarkup(p);

export function auditAll() {
  const gates = listGates().map((file) => {
    const all = analyzeGate(file);
    const code = analyzeGate(file, codeFilter);
    const markup = analyzeGate(file, markupFilter);
    return {
      gate: file,
      anchors: all.anchors,
      codeAnchors: code.anchors,
      markupAnchors: markup.anchors,
      lines: all.lines,
      codeLines: code.lines,
      srcReads: all.srcReads
    };
  }).filter((g) => g.anchors > 0 || g.srcReads.length > 0);
  return gates;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const gates = auditAll();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({
      total: gates.reduce((a, g) => a + g.anchors, 0),
      codeTotal: gates.reduce((a, g) => a + g.codeAnchors, 0),
      markupTotal: gates.reduce((a, g) => a + g.markupAnchors, 0),
      gates
    }, null, 2));
  } else {
    let total = 0, codeT = 0, mkT = 0;
    for (const g of gates) {
      total += g.anchors; codeT += g.codeAnchors; mkT += g.markupAnchors;
      console.log(`${String(g.anchors).padStart(3)} (code ${String(g.codeAnchors).padStart(3)} / tpl ${String(g.markupAnchors).padStart(2)})  ${g.gate.padEnd(32)} src=${g.srcReads.length} [${g.srcReads.slice(0, 4).join(', ')}${g.srcReads.length > 4 ? ' …' : ''}]`);
    }
    console.log(`---\nTOTAL anchors=${total} (code=${codeT}, markup=${mkT})  gates=${gates.length}  (anchors>0: ${gates.filter((g) => g.anchors > 0).length})`);
  }
}
