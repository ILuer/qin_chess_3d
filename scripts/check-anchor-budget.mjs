#!/usr/bin/env node
/**
 * check-anchor-budget.mjs —— A9/G3 门禁源码文本锚点预算锁（只降不升）
 *
 * 背景（A9/G3）：门禁脚本直接读 `src/**` 源码文本并用正则/includes “看字”断言，
 * 会与实现措辞互锁（改实现假红、实现坏了也可能假绿）。正确方向是「判定下沉纯策略 + 行为断言」。
 * 本门禁不做一刀切禁止（存量属历史债，逐轮偿还），而是把存量**锁死并只降不升**：
 *   1) 用 scripts/anchor-audit.mjs 的同一度量（TS AST 污点：读 src 文本 → 传播 → assert/if-throw 触达数）
 *      统计每个 check-*.mjs 的锚点数；
 *   2) 与 scripts/anchor-budget.json 账本逐门禁比对——**必须完全相等**：
 *      · 实际 > 账本 → 新增锚点，判红（请改行为断言，或把新锚点显式记账走评审）；
 *      · 实际 < 账本 → 债还了，请同步下调账本（`node scripts/check-anchor-budget.mjs --update`）锁住新基线；
 *      · 读 src 但账本无条目 / 账本条目对应门禁已不存在 → 判红（防漏登记与僵尸条目）。
 *
 * 判据有负样本自测（见文件末尾 okNeg）：超预算、漏登记、僵尸条目、账本缺字段必须被拒。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditAll } from './anchor-audit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LEDGER_PATH = path.join(ROOT, 'scripts', 'anchor-budget.json');

/** 纯判据：actual=[{gate,anchors,codeAnchors}], budget={total,gates:{file:n}} → {ok, errors, stale} */
export function compareBudget(actual, budget, existingGateFiles = null) {
  const errors = [];
  const gateMap = new Map(actual.map((g) => [g.gate, g]));
  if (!budget || typeof budget !== 'object' || !budget.gates || typeof budget.gates !== 'object') {
    return { ok: false, errors: ['账本缺 gates 字段或格式非法'], stale: [] };
  }
  let actualTotal = 0;
  const stale = [];
  for (const g of actual) {
    actualTotal += g.anchors;
    // A9 收口：TS 源码（code）文本锚点必须为 0；剩余 markup 属模板/CSS 静态结构契约
    if ((g.codeAnchors || 0) > 0) {
      errors.push(`${g.gate} 含 ${g.codeAnchors} 处 TS 源码文本锚点（A9 后代码锚点必须为 0，请改 AST/行为断言）`);
    }
    const expected = budget.gates[g.gate];
    if (expected === undefined) {
      if (g.anchors > 0) errors.push(`${g.gate} 有 ${g.anchors} 处源码锚点但未登记账本`);
      continue;
    }
    if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) {
      errors.push(`${g.gate} 账本条目非法：${JSON.stringify(expected)}`);
      continue;
    }
    if (g.anchors > expected) errors.push(`${g.gate} 锚点从 ${expected} 涨到 ${g.anchors}（禁止新增；改行为断言）`);
    if (g.anchors < expected) errors.push(`${g.gate} 锚点从 ${expected} 降到 ${g.anchors}（还债成功：请 --update 下调账本锁住新基线）`);
  }
  for (const [file, n] of Object.entries(budget.gates)) {
    if (!gateMap.has(file) || (existingGateFiles && !existingGateFiles.includes(file))) stale.push(file);
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) errors.push(`${file} 账本条目非法：${JSON.stringify(n)}`);
  }
  if (stale.length) errors.push(`账本含僵尸条目（门禁已不存在或不再读 src）：${stale.join(', ')}`);
  if (budget.total !== actualTotal) {
    errors.push(`账本 total=${budget.total} 与实际合计 ${actualTotal} 不符（请 --update）`);
  }
  return { ok: errors.length === 0, errors, stale, actualTotal };
}

/** 把 actual 汇总成账本对象（不落盘） */
function buildLedger(actual) {
  const gates = {};
  for (const g of [...actual].sort((a, b) => a.gate.localeCompare(b.gate))) gates[g.gate] = g.anchors;
  return {
    note: 'A9/G3 文本锚点账本（只降不升）。度量=scripts/anchor-audit.mjs：读 src/** 文本后传播到 assert/if-throw 的触达点。code（TS 源码）锚点必须为 0（门禁强制）；markup 为 src/index.template.html/CSS 静态结构契约。',
    metric: 'scripts/anchor-audit.mjs (TS AST taint from src/** reads -> assert/if-throw sinks)',
    total: actual.reduce((a, g) => a + g.anchors, 0),
    codeTotal: actual.reduce((a, g) => a + (g.codeAnchors || 0), 0),
    markupTotal: actual.reduce((a, g) => a + (g.markupAnchors || 0), 0),
    gates
  };
}

function writeLedger(actual) {
  const ledger = buildLedger(actual);
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  return ledger;
}

/**
 * P1-4：--update 的「降-only」守卫 —— 「只降不升」从流程纪律升级为机械约束。
 * prev=null（首建账本）允许；否则逐门禁 + total 都不得上涨；新增带锚点门禁亦拒绝（须评审）。
 */
export function guardLedgerUpdate(prev, next) {
  const errors = [];
  if (!prev || typeof prev !== 'object' || !prev.gates || typeof prev.gates !== 'object') return { ok: true, errors };
  const prevTotal = Number.isFinite(prev.total)
    ? prev.total : Object.values(prev.gates).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  for (const [gate, n] of Object.entries((next && next.gates) || {})) {
    const old = prev.gates[gate];
    if (old === undefined) {
      if (n > 0) errors.push(`${gate} 新增 ${n} 处锚点（--update 只降不升，新锚点须评审，不得自增）`);
    } else if (n > old) {
      errors.push(`${gate} 锚点上涨 ${old} → ${n}（--update 只降不升）`);
    }
  }
  if ((next && next.total) > prevTotal) {
    errors.push(`合计锚点上涨 ${prevTotal} → ${next.total}（--update 只降不升）`);
  }
  return { ok: errors.length === 0, errors };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  let pos = 0, neg = 0;
  const okNeg = (name, fn) => {
    try { fn(); neg++; console.log(`  ✓ [neg] ${name}`); }
    catch (e) { console.error(`  ✗ [neg] ${name}\n    ${e.message}`); process.exitCode = 1; }
  };

  const actual = auditAll();
  if (process.argv.includes('--update')) {
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8')); } catch (e) { prev = null; }
    const nextLedger = buildLedger(actual);
    const guard = guardLedgerUpdate(prev, nextLedger);
    if (!guard.ok) {
      console.error('[anchor-budget] ❌ --update 被降-only 守卫拒绝（只允许下降/持平）：');
      for (const e of guard.errors) console.error('  - ' + e);
      process.exit(1);
    }
    const l = writeLedger(actual);
    console.log(`[anchor-budget] 账本已写入 ${path.relative(ROOT, LEDGER_PATH)}：total=${l.total}，门禁 ${Object.keys(l.gates).length} 个`);
    process.exit(0);
  }

  let budget;
  try {
    budget = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
  } catch (e) {
    console.error(`[anchor-budget] 无法读取账本 ${path.relative(ROOT, LEDGER_PATH)}：${e.message}`);
    process.exit(1);
  }

  const existingGateFiles = fs.readdirSync(HERE).filter((f) => f.startsWith('check-') && f.endsWith('.mjs'));
  const res = compareBudget(actual, budget, existingGateFiles);
  console.log(`[anchor-budget] 源码文本锚点合计 ${res.actualTotal}（账本 ${budget.total}），读 src 门禁 ${actual.length} 个`);
  for (const g of [...actual].sort((a, b) => b.anchors - a.anchors)) {
    const mark = g.anchors === budget.gates[g.gate] ? ' ' : '!';
    console.log(`  ${mark} ${String(g.anchors).padStart(3)} (code ${String(g.codeAnchors).padStart(3)} / markup ${String(g.markupAnchors).padStart(2)})  ${g.gate}`);
  }

  // 负样本自测：坏账本/坏增量必须被同一判据拒绝
  const fakeActual = [{ gate: 'check-a.mjs', anchors: 3, codeAnchors: 3 }];
  okNeg('neg: 新增锚点超预算必须被拒', () => {
    const r = compareBudget([{ gate: 'check-a.mjs', anchors: 4, codeAnchors: 4 }], { total: 3, gates: { 'check-a.mjs': 3 } });
    if (r.ok) throw new Error('未拒绝超预算');
  });
  okNeg('neg: 读 src 但未登记账本必须被拒', () => {
    const r = compareBudget([...fakeActual, { gate: 'check-b.mjs', anchors: 1, codeAnchors: 1 }], { total: 3, gates: { 'check-a.mjs': 3 } });
    if (r.ok) throw new Error('未拒绝漏登记');
  });
  okNeg('neg: 还债未下调账本必须被拒', () => {
    const r = compareBudget([{ gate: 'check-a.mjs', anchors: 2, codeAnchors: 2 }], { total: 3, gates: { 'check-a.mjs': 3 } });
    if (r.ok) throw new Error('未拒绝未同步下调');
  });
  okNeg('neg: 僵尸账本条目（门禁不存在）必须被拒', () => {
    const r = compareBudget(fakeActual, { total: 3, gates: { 'check-a.mjs': 3, 'check-gone.mjs': 0 } }, ['check-a.mjs']);
    if (r.ok) throw new Error('未拒绝僵尸条目');
  });
  okNeg('neg: 账本缺 gates 字段必须被拒', () => {
    const r = compareBudget(fakeActual, { total: 3 });
    if (r.ok) throw new Error('未拒绝坏账本');
  });
  okNeg('neg: TS 源码文本锚点未清零（codeAnchors>0）必须被拒', () => {
    const r = compareBudget([{ gate: 'check-x.mjs', anchors: 0, codeAnchors: 1, markupAnchors: 0 }], { total: 0, gates: { 'check-x.mjs': 0 } });
    if (r.ok) throw new Error('未拒绝 code 锚点');
  });
  okNeg('neg: --update 上涨（任一门禁锚点增加）必须被守卫拒绝', () => {
    const g = guardLedgerUpdate({ total: 5, gates: { 'check-a.mjs': 5 } }, { total: 7, gates: { 'check-a.mjs': 7 } });
    if (g.ok) throw new Error('未拒绝上涨');
  });
  okNeg('neg: --update 新增带锚点门禁必须被守卫拒绝', () => {
    const g = guardLedgerUpdate({ total: 5, gates: { 'check-a.mjs': 5 } }, { total: 6, gates: { 'check-a.mjs': 5, 'check-b.mjs': 1 } });
    if (g.ok) throw new Error('未拒绝新增门禁锚点');
  });
  okNeg('neg: --update total 上涨（即使逐门禁未增）必须被守卫拒绝', () => {
    const g = guardLedgerUpdate({ total: 3, gates: { 'check-a.mjs': 3 } }, { total: 4, gates: { 'check-a.mjs': 3 } });
    if (g.ok) throw new Error('未拒绝 total 上涨');
  });
  // 正样本：下降/持平/首建账本须放行
  {
    const down = guardLedgerUpdate({ total: 5, gates: { 'check-a.mjs': 5 } }, { total: 4, gates: { 'check-a.mjs': 4 } });
    const same = guardLedgerUpdate({ total: 5, gates: { 'check-a.mjs': 5 } }, { total: 5, gates: { 'check-a.mjs': 5 } });
    const first = guardLedgerUpdate(null, { total: 5, gates: { 'check-a.mjs': 5 } });
    if (!down.ok || !same.ok || !first.ok) {
      console.error('[anchor-budget] ❌ 降-only 守卫误拒下降/持平/首建：' + [...down.errors, ...same.errors, ...first.errors].join('; '));
      process.exitCode = 1;
    }
  }
  if (!res.ok) {
    console.error('[anchor-budget] ❌ 预算校验失败：');
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  pos++;
  console.log(`[anchor-budget] PASS pos=${pos} neg=${neg}`);
}
