#!/usr/bin/env node
/**
 * run-gates.mjs —— 门禁分组运行器（T-06）
 *
 * 用法：
 *   node scripts/run-gates.mjs              # 全量（= check:contract，43 个门禁）
 *   node scripts/run-gates.mjs im           # 仅 im 分组（= 旧 check:im 的 16 个脚本）
 *   node scripts/run-gates.mjs flip ui      # 多分组取并集（按清单顺序）
 *   node scripts/run-gates.mjs --list       # 只打印分组/清单，不执行
 *
 * 行为与旧 `&&` 链一致：按清单顺序逐个 spawn，遇失败立即停止并以非 0 退出。
 * 统一 cwd=仓库根（check-transport / check-serviceprobe 依赖 process.cwd() 读 `_headers`）。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATES } from './gate-groups.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);

if (argv.includes('--list')) {
  const groups = [...new Set(GATES.flatMap((g) => g.groups))].sort();
  console.log(`[gates] 共 ${GATES.length} 项；分组：${groups.join(', ')}`);
  for (const g of GATES) console.log(`  - ${g.file} [${g.how}] {${g.groups.join(',')}}`);
  process.exit(0);
}

const want = argv.filter((a) => !a.startsWith('-'));
const allGroups = [...new Set(GATES.flatMap((g) => g.groups))];
const unknown = want.filter((g) => !allGroups.includes(g));
if (unknown.length) {
  console.error(`[gates] 未知分组：${unknown.join(', ')}；可用：${allGroups.join(', ')}`);
  process.exit(2);
}

const list = want.length ? GATES.filter((g) => want.some((grp) => g.groups.includes(grp))) : GATES;
if (!list.length) {
  console.error('[gates] 没有匹配的门禁');
  process.exit(2);
}

console.log(`[gates] 运行 ${list.length}/${GATES.length} 个门禁${want.length ? `（分组：${want.join(', ')}）` : '（全量）'}`);
const t0 = Date.now();
let passed = 0;
for (const g of list) {
  const args = g.how === 'esbuild'
    ? ['scripts/run-esbuild.mjs', `scripts/${g.file}`]
    : [`scripts/${g.file}`];
  const t = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  const ms = Date.now() - t;
  if (r.error) {
    console.error(`[gates] ❌ ${g.file} 启动失败：${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) {
    console.error(`[gates] ❌ ${g.file} 失败（exit=${r.status}${r.signal ? `, signal=${r.signal}` : ''}, ${ms}ms）——已跑 ${passed + 1}/${list.length}`);
    process.exit(1);
  }
  passed++;
  console.log(`[gates] ✅ ${g.file} (${ms}ms)`);
}
const dur = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`[gates] PASS ${passed}/${list.length}（${dur}s）`);
