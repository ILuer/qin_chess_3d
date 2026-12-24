#!/usr/bin/env node
/**
 * check-spectator-sync.mjs —— 观战同步扇出门禁（L1）
 *
 * 为什么是静态源码断言：
 *   观众同步是房主编排层（main.ts 的 onNetWire + netFanoutToSpectators），
 *   顶层依赖 WebGL / DOM，无法在 node 侧实例化。但它有一个致命且反复踩到的契约：
 *   ── 任何「经房主落地的对局帧」都必须扇出给观众，否则观众从该帧起静默漏同步 ──
 *   房主本地走棋走 controller.bus('net:move') 扇出；客人走棋 / 客人认输走
 *   onNetWire 的 case 'move' / case 'resign'，这两条曾漏扇出，导致观众棋盘落后，
 *   后续被误判非法走法 / 悔棋基准不符而停局。故用静态门禁锁死。
 *
 * 断言（任一失败 ⇒ 非零退出）：
 *   A1 onNetWire 的 case 'move' 分支内必须调用 netFanoutToSpectators
 *   A2 onNetWire 的 case 'resign' 分支内必须调用 netFanoutToSpectators
 *   A3 netFanoutToSpectators 本体必须限制 role==='host'（观众只读，不得反向扇出）
 *   A4 房主本地走棋的 net:move 事件仍保留扇出（防止补 onNetWire 时误删原路径）
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(ROOT, 'src', 'main.ts'), 'utf8');

let pass = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { console.error('  ❌ ' + name); process.exitCode = 1; }
}

/** 抽取 switch 中某个 case 分支的源码文本（到下一个 case 或 switch 结束）。 */
function caseBody(src, caseLabel) {
  const start = src.indexOf(`case '${caseLabel}':`);
  if (start < 0) return '';
  const rest = src.slice(start);
  const next = rest.indexOf('\n    case ', 5);
  return next < 0 ? rest : rest.slice(0, next);
}

console.log('── T-观战同步 · 扇出门禁 ──');

const moveBody = caseBody(src, 'move');
ok("A1 onNetWire case 'move' 扇出观众（客人走棋）",
  moveBody.includes('handleMoveWire') && moveBody.includes('netFanoutToSpectators(text)'));

const resignBody = caseBody(src, 'resign');
ok("A2 onNetWire case 'resign' 扇出观众（客人认输）",
  resignBody.includes('gs.resign') && resignBody.includes('netFanoutToSpectators(text)'));

const fanoutFn = (() => {
  const i = src.indexOf('function netFanoutToSpectators');
  return i < 0 ? '' : src.slice(i, i + 260);
})();
ok("A3 netFanoutToSpectators 限制 role==='host'（观众不反向扇出）",
  /net\.modeRole\s*!==\s*'host'/.test(fanoutFn));

const localMove = (() => {
  const i = src.indexOf("controller.bus.on('net:move'");
  return i < 0 ? '' : src.slice(i, i + 700);
})();
ok("A4 房主本地 net:move 仍扇出观众（原路径未误删）",
  localMove.includes('netFanoutToSpectators(text)'));

console.log(`\nSPECTATOR-SYNC: ${pass} passed`);
