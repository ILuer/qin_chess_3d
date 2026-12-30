#!/usr/bin/env node
/**
 * check-spectator-sync.mjs —— 观战同步扇出门禁（L1）
 *
 * 判据口径变更（2026-12-27，G-17 迁移）：原「读 main.ts 源码切片断言 onNetWire case move/resign、
 * netFanoutToSpectators、本地 net:move 事件」→ 改为 import src/net/spectatorSync.ts 导出判据
 * 做行为断言（main.ts 对应四处已改走同一对函数）。不再读取 main.ts 文本。
 *
 * 事故背景：观众同步是房主编排层契约——任何经房主落地的对局帧都必须扇出给观众，
 * 否则观众从该帧起静默漏同步。客人走棋/客人认输经 onNetWire 的 move/resign 落地，
 * 曾漏扇出导致观众棋盘落后、被误判非法走法 / 悔棋基准不符而停局。
 */
import assert from 'node:assert/strict';
import {
  planSpectatorFanout, shouldFanoutGuestWire, shouldFanoutLocalMove
} from '../src/net/spectatorSync.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); console.error('  ❌ ' + name + '（应被拒却通过）'); process.exitCode = 1; }
  catch (e) { pass++; console.log('  ✅ [负] ' + name); }
}

console.log('── T-观战同步 · 扇出门禁 ──');

ok("A1 客人走棋（move）经房主落地后必须扇出观众", () => {
  assert.equal(shouldFanoutGuestWire('move', false), true);
});

ok("A2 客人认输（resign）经房主落地后必须扇出观众", () => {
  assert.equal(shouldFanoutGuestWire('resign', false), true);
});

ok("A3 扇出通道：仅 host 可扇出（guest/spectator drop）；host 按会话声明通道分流", () => {
  assert.equal(planSpectatorFanout('host', 'passthrough'), 'passthrough');
  assert.equal(planSpectatorFanout('host', 'whitelist'), 'whitelist');
  assert.equal(planSpectatorFanout('guest', 'passthrough'), 'drop');
  assert.equal(planSpectatorFanout('spectator', 'whitelist'), 'drop');
  assert.equal(planSpectatorFanout(null, 'passthrough'), 'drop');
});

ok("A5 面向 N 玩法：任意第 3 玩法只声明 whitelist 通道即走自身扇出端口（共用层零改动）", () => {
  const sessions = [
    { id: 'trial', fanoutChannel: 'whitelist', fanoutSpectators: t => t + ':trial' },
    { id: 'xiangqi', fanoutChannel: 'passthrough' }
  ];
  const active = sessions[0];
  const plan = planSpectatorFanout('host', active.fanoutChannel);
  assert.equal(plan, 'whitelist');
  assert.equal(active.fanoutSpectators('frame'), 'frame:trial');
  assert.equal(planSpectatorFanout('guest', active.fanoutChannel), 'drop');
});

ok("A4 房主/客人本地走棋均扇出；观众只读不扇出", () => {
  assert.equal(shouldFanoutLocalMove('host'), true);
  assert.equal(shouldFanoutLocalMove('guest'), true);
  assert.equal(shouldFanoutLocalMove('spectator'), false);
});

// ── 负样本（错误实现必须被拒）─────────────────────────────────
okNegative('负样本：停局(halted)仍扇出 move 必须被拒', () => {
  assert.equal(shouldFanoutGuestWire('move', true), true);
});
okNegative('负样本：非 move/resign 帧（score/session/next）被误扇出必须被拒', () => {
  assert.equal(shouldFanoutGuestWire('score', false), true);
});
okNegative('负样本：观众反向扇出（plan=passthrough）必须被拒', () => {
  assert.equal(planSpectatorFanout('spectator', 'passthrough'), 'passthrough');
});
okNegative('负样本：非房主误入白名单通道必须被拒', () => {
  assert.equal(planSpectatorFanout('guest', 'whitelist'), 'whitelist');
});
okNegative('负样本：房主本地走棋被误删扇出必须被拒', () => {
  assert.equal(shouldFanoutLocalMove('host'), false);
});

console.log(`\nSPECTATOR-SYNC: ${pass} passed`);
