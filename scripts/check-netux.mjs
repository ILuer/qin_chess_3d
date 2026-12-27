#!/usr/bin/env node
/**
 * check-netux.mjs —— 联机面板交互契约门禁（G-09 / T-15 迁移，2026-12-27）
 *
 * 判据口径变更：main.ts 源码正则 → src/net/roomFlow.ts 行为断言 + DOM/导入边界锚点。
 * 背景：net-quick（二维码/链接）曾嵌在 net-code-modal 浮层内部，
 * signal-connecting 阶段 modalVisible=false 会强制关浮层，二维码与「重新打开」一起消失；
 * 重开按钮又错误绑定到 modalVisible，导致用户只剩「重连」一条路找回二维码。
 * 本门禁锁两条契约：
 *  1) 阶段语义：reopenVisible 是独立真源，浮层无码内容的阶段不得显示重开按钮；
 *  2) DOM 结构：net-quick 必须位于 net-panel 内、net-code-modal 之外。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeNetPhaseView } from '../src/ui/hud.ts';
import { SIG_CTRL_HELLO } from '../src/net/signalTransport.ts';
import {
  reconnectViaSignal, inheritRoomId, isHostBroken, planHostOnHello,
  shouldSpectatorAutoJoin, shouldAutoAcceptSpectatorJoin, planAttachRoomLink
} from '../src/net/roomFlow.ts';
import {
  isSelfUndoRequester, planAbortOnDisconnect, planAbortOnGameOver,
  planUndoRequest, planUndoTimerFiring
} from '../src/net/undoConsensusPolicy.ts';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log(`  ✓ [pos] ${name}`); }
  catch (e) { console.error(`  ✗ [pos] ${name}\n    ${e.message}`); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log(`  ✓ [neg] ${name}`); }
  catch (e) { console.error(`  ✗ [neg] ${name}\n    ${e.message}`); process.exitCode = 1; }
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
  const ready = computeNetPhaseView('host-code-ready');
  assert.equal(ready.modalVisible, ready.reopenVisible, '发码阶段二者恰同为 true，但语义独立');
});

// —— 2) DOM 结构：二维码区必须在常驻面板内、浮层之外 ——
function loadFile(rel) {
  const candidates = [
    path.resolve(process.cwd(), rel),
    path.resolve(process.cwd(), 'qin-chess-3d', rel)
  ];
  for (const p of candidates) {
    try { return fs.readFileSync(p, 'utf8'); } catch (e) { /* 试下一个 */ }
  }
  throw new Error(`找不到 ${rel}（尝试：${candidates.join(', ')}）`);
}

ok('DOM：net-quick 位于 net-panel 内、net-code-modal 之外', () => {
  const html = loadFile('index.html');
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
  const html = loadFile('index.html');
  const after = html.slice(html.indexOf('id="net-code-modal"'));
  assert.equal(after.includes('id="net-quick"'), false, '浮层内不得再嵌二维码区');
  assert.ok(after.includes('id="net-code-field"'), '浮层仍应保留贴码区用于手动换码');
});

ok('DOM：邀请类型切换（对战 / 观战）在 net-quick 内、二维码之前', () => {
  const html = loadFile('index.html');
  const quick = html.indexOf('id="net-quick"');
  const tabs = html.indexOf('id="net-room-role"');
  const qr = html.indexOf('id="net-qr-box"');
  assert.ok(tabs > quick, '邀请类型切换必须位于 net-quick 内');
  assert.ok(qr > tabs, '切换条应在二维码之前');
  assert.ok(html.includes('data-room-role="guest"') && html.includes('data-room-role="spectator"'),
    '必须同时提供对战/观战两种邀请角色');
});

ok('DOM：扫码加入按钮位于「加入对局」右侧，扫码浮层含视频与回退入口', () => {
  const html = loadFile('index.html');
  const roles = html.indexOf('id="net-roles"');
  const guest = html.indexOf('data-role="guest"');
  const scan = html.indexOf('id="btn-net-scan"');
  const spec = html.indexOf('data-role="spectator"');
  assert.ok(roles >= 0 && guest > roles && scan > guest && spec > scan, '扫码按钮必须紧跟「加入对局」按钮之后（右侧）');
  assert.ok(html.includes('id="qr-scan-modal"'), '缺少扫码浮层');
  assert.ok(html.includes('id="qr-scan-video"'), '扫码浮层缺少摄像头视频元素');
  assert.ok(html.includes('id="btn-qr-scan-manual"'), '扫码浮层缺少手动加入回退按钮');
  assert.ok(html.includes('id="ic-scan"'), '缺少扫码图标 symbol');
});

// —— 3) 行为断言：入房/重连/HELLO/观战自动加入/扫码接入 ——
function assertReconnectFlow(flow = { reconnectViaSignal, inheritRoomId }) {
  const via = flow.reconnectViaSignal;
  const inherit = flow.inheritRoomId;
  assert.equal(via({ signalTransport: {}, roomId: 'r1', roomSecret: 's1' }), true, '信令三要素齐备应走公共信令');
  assert.equal(via({ signalTransport: null, roomId: 'r1', roomSecret: 's1' }), false, '无 transport 必须回退手动码');
  assert.equal(via({ signalTransport: {}, roomId: null, roomSecret: 's1' }), false, '无 roomId 必须回退手动码');
  assert.equal(via({ signalTransport: {}, roomId: 'r1', roomSecret: '' }), false, '无 roomSecret 必须回退手动码');
  assert.equal(inherit('room-42'), 'room-42', '重连新会话必须继承 roomId');
  assert.equal(inherit(null), undefined, '无 roomId 时不传 roomId');
  assert.equal(inherit(undefined), undefined);
}

function assertHostHelloFlow(flow = { isHostBroken, planHostOnHello }) {
  const broken = flow.isHostBroken;
  const plan = flow.planHostOnHello;
  assert.equal(broken({ halted: true, disconnected: false, sessionState: 'connected', ready: true }), true);
  assert.equal(broken({ halted: false, disconnected: true, sessionState: 'connected', ready: true }), true);
  assert.equal(broken({ halted: false, disconnected: false, sessionState: 'disconnected', ready: true }), true);
  assert.equal(broken({ halted: false, disconnected: false, sessionState: 'failed', ready: true }), true);
  assert.equal(broken({ halted: false, disconnected: false, sessionState: 'connected', ready: false }), true, 'connected 未 ready 也算断线');
  assert.equal(broken({ halted: false, disconnected: false, sessionState: 'connected', ready: true }), false);
  const base = { kind: SIG_CTRL_HELLO, helloKind: SIG_CTRL_HELLO, role: 'host', netReconnecting: false, publishedOfferCode: 'OFFER' };
  assert.equal(plan({ ...base, hostBroken: true }), 'reconnect', '房主断线收到 HELLO 应自动重连而非重发旧 offer');
  assert.equal(plan({ ...base, hostBroken: true, netReconnecting: true }), 'ignore', '重连在途不得重入');
  assert.equal(plan({ ...base, hostBroken: false }), 'republish', '房主正常应重发已发布 offer');
  assert.equal(plan({ ...base, hostBroken: false, publishedOfferCode: null }), 'ignore', '未发布 offer 无帧可重发');
  assert.equal(plan({ ...base, kind: 'other', hostBroken: true }), 'ignore', '非 HELLO 控制帧忽略');
  assert.equal(plan({ ...base, role: 'guest', hostBroken: true }), 'ignore', '仅 host 处理 HELLO');
}

function assertSpectatorFlow(flow = { shouldSpectatorAutoJoin, shouldAutoAcceptSpectatorJoin }) {
  const autoJoin = flow.shouldSpectatorAutoJoin;
  const accept = flow.shouldAutoAcceptSpectatorJoin;
  const base = { role: 'spectator', publishedOfferCode: null, hasPeer: true, sessionState: 'idle', roomId: 'r1' };
  assert.equal(autoJoin(base), true, '观战链接订阅成功后应自动发加入请求');
  assert.equal(autoJoin({ ...base, role: 'guest' }), false);
  assert.equal(autoJoin({ ...base, publishedOfferCode: 'JOIN' }), false, '已发布请求码不得重复发');
  assert.equal(autoJoin({ ...base, hasPeer: false }), false);
  assert.equal(autoJoin({ ...base, sessionState: 'connected' }), false);
  assert.equal(autoJoin({ ...base, roomId: null }), false);
  const msg = { kind: 'join', role: 'spectator', roomId: 'r1' };
  assert.equal(accept(msg, 'r1', false), true, '房主应按房间号自动接入观众');
  assert.equal(accept(msg, 'r1', true), false, '停局不接入');
  assert.equal(accept(msg, 'r2', false), false, '异房间帧不得接入');
  assert.equal(accept({ ...msg, kind: 'answer' }, 'r1', false), false);
  assert.equal(accept({ ...msg, role: 'guest' }, 'r1', false), false);
}

function assertScanAttachFlow(planAttach = planAttachRoomLink) {
  const base = { modeRole: 'guest', target: 'guest', ready: false, hasSignalTransport: false, halted: false, linkSig: 'wss://sig' };
  assert.equal(planAttach(base), 'attach', '已选角未连接且带 sig 应接入当前会话并自动走信令');
  assert.equal(planAttach({ ...base, linkSig: null }), 'manual-code-hint', '离线二维码须提示手动换码');
  assert.equal(planAttach({ ...base, modeRole: null }), 'reject', '未选角应走房间链接入口');
  assert.equal(planAttach({ ...base, modeRole: 'spectator' }), 'reject', '角色不符不得接入');
  assert.equal(planAttach({ ...base, ready: true }), 'reject', '已连接不得接入');
  assert.equal(planAttach({ ...base, hasSignalTransport: true }), 'reject', '信令在途不得接入');
  assert.equal(planAttach({ ...base, halted: true }), 'reject', '停局不得接入');
}

ok('重连路径：公共信令三要素 + 新会话继承 roomId', () => assertReconnectFlow());
ok('房主 HELLO：断线判据 + 自动重连/重发 offer/防重入', () => assertHostHelloFlow());
ok('观战自动加入 + 房主自动接入观众房间号校验', () => assertSpectatorFlow());
ok('扫码接入当前会话：角色/状态/sig 判定', () => assertScanAttachFlow());

// —— 4) 导入边界与接线锚点：懒加载 chunk 与扫码回调不得退回静态打包 ——
function assertScanWiring(hudSrc, mainSrc) {
  assert.match(hudSrc, /await import\('\.\.\/qrScan\.ts'\)/, 'hud 必须动态 import qrScan（懒加载 chunk）');
  assert.equal(/^import[^\n]*qrScan/m.test(hudSrc), false, 'hud 不得静态 import qrScan');
  assert.equal(/jsqr|qrScan/.test(mainSrc.split('\n').filter(l => /^import\s/.test(l)).join('\n')), false, 'main 不得静态 import qrScan/jsqr');
  assert.match(mainSrc, /onNetScanText: \(text: string\) => netHandleScannedText\(text\)/, 'main 必须接线扫码文本回调');
  assert.match(mainSrc, /function netHandleScannedText[\s\S]{0,240}parseRoomQrText\(text\)/, '扫码文本必须先经 parseRoomQrText 协议解析');
}
ok('扫码动态 import 边界 + parseRoomQrText 协议接线', () =>
  assertScanWiring(loadFile('src/ui/hud.ts'), loadFile('src/main.ts')));

ok('接线锚点：autoAcceptSpectator 只订阅本席位，不叠加主对局 controller 总线', () => {
  const main = loadFile('src/main.ts');
  const start = main.indexOf('async function netAutoAcceptSpectator');
  assert.ok(start >= 0, '缺少 netAutoAcceptSpectator');
  const rest = main.slice(start);
  const end = rest.search(/\r?\n}\r?\n/);
  const fn = end > 0 ? rest.slice(0, end) : rest;
  assert.equal(/wireNetSession\(/.test(fn), false, '自动接入观众不得 wireNetSession（会给共享 controller.bus 叠加 net:move 监听导致重复发包）');
  assert.ok(fn.includes('wireSpectatorSession(link)'), '自动接入观众应只订阅本席位错误');
  assert.ok(fn.includes('link.ready = true'), '自动接入观众连通后必须置 ready');
  assert.ok(fn.includes("t: 'session'"), '自动接入观众连通后必须推送权威快照');
});

// —— 5) 负样本：坏实现注入同一断言函数必须被拒 ——
okNeg('neg: 重连漏 roomSecret 仍放行信令必须被拒', () => {
  const leaky = { reconnectViaSignal: n => !!n.signalTransport && !!n.roomId, inheritRoomId };
  assert.throws(() => assertReconnectFlow(leaky), /roomSecret/);
});
okNeg('neg: 新会话丢 roomId 必须被拒', () => {
  const leaky = { reconnectViaSignal, inheritRoomId: () => undefined };
  assert.throws(() => assertReconnectFlow(leaky), /继承/);
});
okNeg('neg: 房主断线只重发旧 offer 必须被拒', () => {
  const leaky = { isHostBroken, planHostOnHello: i => (i.publishedOfferCode ? 'republish' : 'ignore') };
  assert.throws(() => assertHostHelloFlow(leaky), /自动重连/);
});
okNeg('neg: 观战已发加入请求仍自动重发必须被拒', () => {
  const leaky = { shouldSpectatorAutoJoin: i => i.role === 'spectator' && !!i.roomId, shouldAutoAcceptSpectatorJoin };
  assert.throws(() => assertSpectatorFlow(leaky), /不得重复发/);
});
okNeg('neg: 房主自动接入异房间观众必须被拒', () => {
  const leaky = { shouldSpectatorAutoJoin, shouldAutoAcceptSpectatorJoin: (m, _rid, halted) => !halted && m.kind === 'join' && m.role === 'spectator' };
  assert.throws(() => assertSpectatorFlow(leaky), /异房间/);
});
okNeg('neg: 扫码离线链接误判为可接入必须被拒', () => {
  const leaky = () => 'attach';
  assert.throws(() => assertScanAttachFlow(leaky), /手动换码/);
});

// —— 6) T-30：悔棋协商纯决策（undoConsensusPolicy）行为断言 + 注入负样本 ——
const UNDO_PENDING = { requester: 'host', baseLen: 6, steps: 2 };
const UNDO_REQ_BASE = {
  modeRole: 'host', hasMatchSession: true, hasController: true, hasHud: true,
  pending: null, peerOpen: true, ready: true, halted: false, disconnected: false,
  hasFlipNegotiation: false, canRequestGate: { ok: true, steps: 2 }, baseLen: 6
};
function assertUndoToast(t, text, kind, duration) {
  assert.deepEqual(t, { text, kind, duration });
}

/** 同一判据函数：坏策略/坏输入注入即报警 */
function assertAbortOnDisconnect(plan = planAbortOnDisconnect) {
  const base = { pending: null, hasFlipNeg: false, peerOpen: true, halted: false, modeRole: 'host' };
  const quiet = plan(base);
  assert.equal(quiet.shouldAct, false, '无挂起协商时不得动作');
  assert.equal(quiet.sendCancel, false);
  assert.equal(quiet.clearPending, false);
  assert.equal(quiet.cancelFlipNeg, false);
  assert.equal(quiet.toast, null);
  const flipOnly = plan({ ...base, hasFlipNeg: true });
  assert.equal(flipOnly.shouldAct, true, 'hadFlipNeg 分支必须动作');
  assert.equal(flipOnly.sendCancel, false, '无悔棋 pending 不得发 undo-cancel');
  assert.equal(flipOnly.clearPending, true);
  assert.equal(flipOnly.cancelFlipNeg, true);
  assertUndoToast(flipOnly.toast, '连接中断，联机协商已自动撤销', 'info', 3);
  const selfReq = plan({ ...base, pending: UNDO_PENDING });
  assert.equal(selfReq.shouldAct, true);
  assert.equal(selfReq.sendCancel, true, 'selfRequester 且 peerOpen/未停局必须补发 undo-cancel');
  assert.equal(selfReq.clearPending, true);
  assert.equal(selfReq.cancelFlipNeg, true);
  assertUndoToast(selfReq.toast, '连接中断，联机协商已自动撤销', 'info', 3);
  for (const over of [
    { pending: { ...UNDO_PENDING, requester: 'guest' } },
    { peerOpen: false },
    { halted: true }
  ]) {
    const d = plan({ ...base, pending: UNDO_PENDING, ...over });
    assert.equal(d.shouldAct, true);
    assert.equal(d.sendCancel, false, '非自撤/断链/停局不得发 undo-cancel');
    assert.equal(d.clearPending, true);
    assert.equal(d.cancelFlipNeg, true);
  }
}

function assertAbortOnGameOver(plan = planAbortOnGameOver) {
  const base = { pending: null, peerOpen: true, halted: false, modeRole: 'host' };
  assert.deepEqual(plan(base), { sendCancel: false, clearPending: false });
  assert.deepEqual(plan({ ...base, pending: UNDO_PENDING }),
    { sendCancel: true, clearPending: true }, '终局自撤可发则补发并解锁');
  for (const over of [
    { pending: { ...UNDO_PENDING, requester: 'guest' } },
    { peerOpen: false },
    { halted: true }
  ]) {
    assert.deepEqual(plan({ ...base, pending: UNDO_PENDING, ...over }),
      { sendCancel: false, clearPending: true }, '终局兜底一律清 pending');
  }
}

function assertUndoRequest(plan = planUndoRequest) {
  const b = UNDO_REQ_BASE;
  for (const over of [
    { hasMatchSession: false }, { hasController: false }, { hasHud: false },
    { modeRole: 'spectator' }, { modeRole: null }
  ]) {
    assert.equal(plan({ ...b, ...over }).kind, 'noop', '缺会话/控件/角色必须无动作');
  }
  const other = plan({ ...b, pending: { ...UNDO_PENDING, requester: 'guest' } });
  assert.equal(other.kind, 'toast');
  assertUndoToast(other.toast, '对方已请求悔棋，请在弹出的浮层中答复', 'warn', 2.6);
  const cancel = plan({ ...b, pending: UNDO_PENDING });
  assert.equal(cancel.kind, 'cancel', '再点自己发起的请求必须撤回');
  assert.equal(cancel.baseLen, 6);
  assert.equal(cancel.steps, 2);
  assertUndoToast(cancel.toast, '已撤回悔棋请求', 'info', 2.4);
  for (const over of [{ peerOpen: false }, { ready: false }, { halted: true }, { disconnected: true }]) {
    const d = plan({ ...b, ...over });
    assert.equal(d.kind, 'toast');
    assertUndoToast(d.toast, '连接已断开，无法发起悔棋协商', 'warn', 2.6);
  }
  const flip = plan({ ...b, hasFlipNegotiation: true });
  assert.equal(flip.kind, 'toast', '玩法切换协商中必须拦截');
  assertUndoToast(flip.toast, '玩法切换协商中，请先完成或撤销', 'warn', 2.6);
  const gateDeny = plan({ ...b, canRequestGate: { ok: false, reason: '当前局面不能悔棋' } });
  assert.equal(gateDeny.kind, 'toast');
  assertUndoToast(gateDeny.toast, '当前局面不能悔棋', 'warn', 2.6);
  for (const gate of [{ ok: false }, null]) {
    assertUndoToast(plan({ ...b, canRequestGate: gate }).toast, '当前不能请求悔棋', 'warn', 2.6);
  }
  const req = plan({ ...b, baseLen: 9, canRequestGate: { ok: true, steps: 2 } });
  assert.equal(req.kind, 'request');
  assert.equal(req.requester, 'host');
  assert.equal(req.baseLen, 9);
  assert.equal(req.steps, 2, '步数必须来自 gate.steps 唯一真源');
  assertUndoToast(req.toast, '已请求退回 2 步，等待对方同意…', 'info', 4);
}

function assertUndoTimerFiring(plan = planUndoTimerFiring) {
  assert.deepEqual(plan({ pending: null, modeRole: 'host', halted: false }),
    { selfRequester: false, sendCancel: false, toast: null });
  const self = plan({ pending: UNDO_PENDING, modeRole: 'host', halted: false });
  assert.equal(self.selfRequester, true);
  assert.equal(self.sendCancel, true);
  assertUndoToast(self.toast, '对方未应答，已自动撤回悔棋请求', 'info', 3);
  const halted = plan({ pending: UNDO_PENDING, modeRole: 'host', halted: true });
  assert.equal(halted.selfRequester, true);
  assert.equal(halted.sendCancel, false, '停局不得补发');
  assertUndoToast(halted.toast, '对方未应答，已自动撤回悔棋请求', 'info', 3);
  const peer = plan({ pending: { ...UNDO_PENDING, requester: 'guest' }, modeRole: 'host', halted: false });
  assert.equal(peer.selfRequester, false);
  assert.equal(peer.sendCancel, false);
  assertUndoToast(peer.toast, '对方悔棋请求超时，已自动解除', 'info', 3);
}

ok('悔棋请求方判据：只读 pending.requester，角色不符即非自撤', () => {
  assert.equal(isSelfUndoRequester(UNDO_PENDING, 'host'), true);
  assert.equal(isSelfUndoRequester(UNDO_PENDING, 'guest'), false);
  assert.equal(isSelfUndoRequester(UNDO_PENDING, 'spectator'), false);
  assert.equal(isSelfUndoRequester(UNDO_PENDING, null), false);
});
ok('断连撤销：hadFlipNeg 与 selfRequester 两分支 + toast 文案时长', () => assertAbortOnDisconnect());
ok('终局兜底撤销：能发补发 cancel + 一律清 pending 解锁', () => assertAbortOnGameOver());
ok('netRequestUndo：互斥/断链/玩法协商/gate 拒绝/正常请求/再点撤回', () => assertUndoRequest());
ok('timer 超时：自撤补发与对方超时解锁文案', () => assertUndoTimerFiring());

okNeg('neg: 坏策略忽略 hadFlipNeg 必须被拒', () => {
  const leaky = i => planAbortOnDisconnect({ ...i, hasFlipNeg: false });
  assert.throws(() => assertAbortOnDisconnect(leaky), /hadFlipNeg 分支必须动作/);
});
okNeg('neg: 坏策略对非请求方也发 undo-cancel 必须被拒', () => {
  const leaky = i => ({ ...planAbortOnDisconnect(i), sendCancel: !!(i.pending && i.peerOpen && !i.halted) });
  assert.throws(() => assertAbortOnDisconnect(leaky), /非自撤\/断链\/停局/);
});
okNeg('neg: 坏策略终局不清对方 pending 必须被拒', () => {
  const leaky = i => ({
    ...planAbortOnGameOver(i),
    clearPending: !!(i.pending && isSelfUndoRequester(i.pending, i.modeRole))
  });
  assert.throws(() => assertAbortOnGameOver(leaky), /终局兜底一律清 pending/);
});
okNeg('neg: 坏策略忽略玩法切换协商中必须被拒', () => {
  const leaky = i => planUndoRequest({ ...i, hasFlipNegotiation: false });
  assert.throws(() => assertUndoRequest(leaky), /玩法切换协商中/);
});
okNeg('neg: 坏输入注入（gate.steps 缺失仍放行）必须被拒', () => {
  const badInput = i => planUndoRequest(
    i.canRequestGate && i.canRequestGate.ok && i.baseLen === 9
      ? { ...i, canRequestGate: { ok: true } }
      : i
  );
  assert.throws(() => assertUndoRequest(badInput), /gate\.steps/);
});
okNeg('neg: 坏策略用 baseLen 冒充 gate.steps 必须被拒', () => {
  const leaky = i => {
    const d = planUndoRequest(i);
    return d.kind === 'request' ? { ...d, steps: i.baseLen } : d;
  };
  assert.throws(() => assertUndoRequest(leaky), /gate\.steps/);
});
okNeg('neg: 坏策略对方超时误用自撤文案必须被拒', () => {
  const leaky = i => {
    const d = planUndoTimerFiring(i);
    return d.toast ? { ...d, toast: { ...d.toast, text: '对方未应答，已自动撤回悔棋请求' } } : d;
  };
  assert.throws(() => assertUndoTimerFiring(leaky), /对方悔棋请求超时/);
});

console.log(`[netux] PASS pos=${pos} neg=${neg}`);
