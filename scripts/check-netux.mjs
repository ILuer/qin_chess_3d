#!/usr/bin/env node
/**
 * check-netux.mjs —— 联机面板交互契约门禁（根治二维码消失/重开按钮消失的 UX 事故）。
 *
 * 背景：net-quick（二维码/链接）曾嵌在 net-code-modal 浮层内部，
 * signal-connecting 阶段 modalVisible=false 会强制关浮层，二维码与「重新打开」一起消失；
 * 重开按钮又错误绑定到 modalVisible，导致用户只剩「重连」一条路找回二维码。
 *
 * 本门禁锁两条契约：
 *  1) 阶段语义：reopenVisible 是独立真源，浮层无码内容的阶段不得显示重开按钮；
 *  2) DOM 结构：net-quick 必须位于 net-panel 内、net-code-modal 之外。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeNetPhaseView } from '../src/ui/hud.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}
console.log('[netux] 联机面板交互契约');

// —— 1) 阶段语义：所有阶段都必须显式给出 reopenVisible 布尔值，杜绝 undefined 泄漏 ——
ok('每个阶段都有显式 reopenVisible 布尔值', () => {
  const phases = [
    'idle', 'host-input', 'host-code-ready', 'host-await-peer', 'host-await-join',
    'host-join-answer-ready', 'guest-await-input', 'spectator-await-invite',
    'guest-code-ready', 'spectator-join-ready', 'spectator-answer-accepted',
    'signal-connecting', 'connecting', 'connected', 'disconnected', 'failed'
  ];
  for (const p of phases) {
    const v = computeNetPhaseView(p);
    assert.equal(typeof v.reopenVisible, 'boolean', `${p} 缺 reopenVisible 布尔值`);
  }
});

ok('浮层无码内容的阶段不得显示「重新打开对局码」', () => {
  for (const p of ['idle', 'host-input', 'signal-connecting', 'connecting', 'connected', 'disconnected', 'failed', 'spectator-answer-accepted']) {
    const v = computeNetPhaseView(p);
    assert.equal(v.reopenVisible, false, `${p} 不应显示重开按钮`);
  }
});

ok('承载发码/贴码内容的阶段必须显示「重新打开对局码」', () => {
  for (const p of ['host-code-ready', 'host-await-peer', 'host-await-join',
    'host-join-answer-ready', 'guest-await-input', 'spectator-await-invite',
    'guest-code-ready', 'spectator-join-ready']) {
    const v = computeNetPhaseView(p, { shareCode: 'X', code: '' });
    assert.equal(v.reopenVisible, true, `${p} 应显示重开按钮`);
  }
});

ok('signal-connecting 关浮层不再连带决定重开按钮（两真源解耦）', () => {
  const v = computeNetPhaseView('signal-connecting');
  assert.equal(v.modalVisible, false, '信令阶段不自动弹浮层');
  assert.equal(v.reopenVisible, false, '重开按钮由独立真源决定，与 modalVisible 解耦');
  // 关键回归断言：二者不再是同一个字段的镜像（历史 bug 把它们写死成同一个值）
  const ready = computeNetPhaseView('host-code-ready');
  assert.equal(ready.modalVisible, ready.reopenVisible, '发码阶段二者恰同为 true，但语义独立');
});

// —— 2) DOM 结构：二维码区必须在常驻面板内、浮层之外 ——
function loadHtml() {
  const candidates = [
    path.resolve(process.cwd(), 'index.html'),
    path.resolve(process.cwd(), 'qin-chess-3d', 'index.html')
  ];
  for (const p of candidates) {
    try { return fs.readFileSync(p, 'utf8'); } catch (e) { /* 试下一个 */ }
  }
  throw new Error(`找不到 index.html（尝试：${candidates.join(', ')}）`);
}

ok('DOM：net-quick 位于 net-panel 内、net-code-modal 之外', () => {
  const html = loadHtml();
  const panel = html.indexOf('id="net-panel"');
  const quick = html.indexOf('id="net-quick"');
  const modal = html.indexOf('id="net-code-modal"');
  assert.ok(panel >= 0, '缺少 net-panel');
  assert.ok(quick >= 0, '缺少 net-quick');
  assert.ok(modal >= 0, '缺少 net-code-modal');
  assert.ok(quick > panel, 'net-quick 必须出现在 net-panel 之后（位于面板内）');
  assert.ok(quick < modal, 'net-quick 必须出现在 net-code-modal 之前（不在浮层内）');
});

ok('DOM：浮层内只保留对局码/发码区，不再含 net-quick', () => {
  const html = loadHtml();
  const modal = html.indexOf('id="net-code-modal"');
  const after = html.slice(modal);
  assert.equal(after.includes('id="net-quick"'), false, '浮层内不得再嵌二维码区');
  assert.ok(after.includes('id="net-code-field"'), '浮层仍应保留贴码区用于手动换码');
});

console.log(`[netux] 通过 ${pass} 项`);
