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
import {
  NET_PHASES, NET_PHASE_TABLE, HOST_AFTER_OFFER_PHASE, computeNetPhaseView
} from '../src/ui/hud/netPhaseView.ts';
import { SIG_CTRL_HELLO } from '../src/net/signalTransport.ts';
import {
  reconnectViaSignal, inheritRoomId, isHostBroken, planHostOnHello,
  shouldSpectatorAutoJoin, shouldAutoAcceptSpectatorJoin, planAttachRoomLink
} from '../src/net/roomFlow.ts';
import {
  isSelfUndoRequester, planAbortOnDisconnect, planAbortOnGameOver,
  planUndoRequest, planUndoTimerFiring
} from '../src/net/undoConsensusPolicy.ts';
import {
  createMatchWireBridge, buildScoreWire, buildUndoWire, buildNextWire
} from '../src/net/matchWireBridge.ts';
import {
  importGraph, moduleSpecifiers, identifiersOfFile, calleesOf, calleesOrderedOf, calleesOfFile,
  fnBody, stringLiteralsIn, memberAccessesOf, propertyInitializerCallees, callHasObjectPropLiteral, importNamesFrom
} from './lib/static-graph.mjs';
import { MatchSession, decodeMatchWire, encodeMatchWire } from '../src/net/match.ts';
import { planMatchWireRoute } from '../src/net/matchWireRouter.ts';
import { GameState } from '../src/core/gameState.ts';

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
  const html = loadFile('src/index.template.html');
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
  const html = loadFile('src/index.template.html');
  const after = html.slice(html.indexOf('id="net-code-modal"'));
  assert.equal(after.includes('id="net-quick"'), false, '浮层内不得再嵌二维码区');
  assert.ok(after.includes('id="net-code-field"'), '浮层仍应保留贴码区用于手动换码');
});

ok('DOM：邀请类型切换（对战 / 观战）在 net-quick 内、二维码之前', () => {
  const html = loadFile('src/index.template.html');
  const quick = html.indexOf('id="net-quick"');
  const tabs = html.indexOf('id="net-room-role"');
  const qr = html.indexOf('id="net-qr-box"');
  assert.ok(tabs > quick, '邀请类型切换必须位于 net-quick 内');
  assert.ok(qr > tabs, '切换条应在二维码之前');
  assert.ok(html.includes('data-room-role="guest"') && html.includes('data-room-role="spectator"'),
    '必须同时提供对战/观战两种邀请角色');
});

ok('DOM：扫码加入按钮位于「加入对局」右侧，扫码浮层含视频与回退入口', () => {
  const html = loadFile('src/index.template.html');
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

// —— 4) 导入边界与接线（结构：esbuild 依赖图 + AST）——
function scanWiringViolations(env) {
  const bad = [];
  if (env.hudStatic.has('src/ui/qr/qrScan.ts')) bad.push('hud 不得静态 import qrScan（懒加载 chunk）');
  if (!env.hudDyn.some((d) => d.inputs.includes('src/ui/qr/qrScan.ts'))) bad.push('hud 必须动态 import qrScan（懒加载 chunk）');
  if ([...env.mainStatic].some((p) => /qrScan|jsqr/i.test(p))) bad.push('main 不得静态 import qrScan/jsqr');
  if (!env.mainOnNetScanCallees.includes('netHandleScannedText')) bad.push('main 必须接线扫码文本回调 onNetScanText→netHandleScannedText');
  if (!env.netHandleScannedCalls.includes('parseRoomQrText')) bad.push('扫码文本必须先经 parseRoomQrText 协议解析');
  return bad;
}
const scanWiringEnv = () => {
  const gh = importGraph('src/ui/hud.ts');
  const gm = importGraph('src/main.ts');
  return {
    hudStatic: gh.staticReachable('src/ui/hud.ts'),
    hudDyn: gh.dynamicChunkInputs('src/ui/hud.ts'),
    mainStatic: gm.staticReachable('src/main.ts'),
    mainOnNetScanCallees: propertyInitializerCallees('src/main.ts', 'onNetScanText'),
    netHandleScannedCalls: calleesOf('src/main.ts', 'netHandleScannedText')
  };
};
ok('扫码懒加载 + 协议接线（结构：依赖图 + AST）：hud 动态 import qrScan；main 不静态打包 jsqr；onNetScanText→parseRoomQrText', () => {
  const bad = scanWiringViolations(scanWiringEnv());
  assert.deepEqual(bad, [], '扫码接线违规：' + bad.join('; '));
});
okNeg('neg: 扫码退回静态打包 / 绕过协议解析必须被拒', () => {
  const env = scanWiringEnv();
  assert.throws(() => { const b = scanWiringViolations({ ...env, hudDyn: [] }); if (b.length) throw new Error(b.join('; ')); }, /动态 import qrScan/);
  assert.throws(() => { const b = scanWiringViolations({ ...env, hudStatic: new Set([...env.hudStatic, 'src/ui/qr/qrScan.ts']) }); if (b.length) throw new Error(b.join('; ')); }, /不得静态/);
  assert.throws(() => { const b = scanWiringViolations({ ...env, netHandleScannedCalls: env.netHandleScannedCalls.filter((c) => c !== 'parseRoomQrText') }); if (b.length) throw new Error(b.join('; ')); }, /parseRoomQrText/);
});

function autoAcceptViolations(env) {
  const bad = [];
  if (env.calls.includes('wireNetSession')) bad.push('自动接入观众不得 wireNetSession（重复发包）');
  if (!env.calls.includes('wireSpectatorSession')) bad.push('自动接入观众应只订阅本席位错误');
  if (!env.members.includes('link.ready')) bad.push('自动接入观众连通后必须置 ready');
  if (!env.lits.includes('session')) bad.push('自动接入观众连通后必须推送权威快照');
  return bad;
}
const autoAcceptEnv = () => ({
  calls: calleesOf('src/main.ts', 'netAutoAcceptSpectator'),
  members: memberAccessesOf('src/main.ts', 'netAutoAcceptSpectator'),
  lits: stringLiteralsIn(fnBody('src/main.ts', 'netAutoAcceptSpectator'))
});
ok('接线（结构·AST）：autoAcceptSpectator 只订阅本席位，不叠加主对局 controller 总线', () => {
  const bad = autoAcceptViolations(autoAcceptEnv());
  assert.deepEqual(bad, [], '观战自动接入接线违规：' + bad.join('; '));
});
okNeg('neg: 观战自动接入误走 wireNetSession / 不置 ready 必须被拒', () => {
  const env = autoAcceptEnv();
  assert.throws(() => { const b = autoAcceptViolations({ ...env, calls: [...env.calls, 'wireNetSession'] }); if (b.length) throw new Error(b.join('; ')); }, /wireNetSession/);
  assert.throws(() => { const b = autoAcceptViolations({ ...env, members: env.members.filter((m) => m !== 'link.ready') }); if (b.length) throw new Error(b.join('; ')); }, /ready/);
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

// —— 7) T-31：联机出帧桥（matchWireBridge）行为断言 + 注入式负样本 ——
/** 结构化 harness：跟随可变 net/gs/hud 局部，全部副作用可观测、可注入坏 deps。 */
function makeWireHarness({ netOver = {}, peerSend = () => true, ms = null, gs = null } = {}) {
  const events = [];
  const sent = [];
  const halted = [];
  const session = ms || new MatchSession({ gameIndex: 1, hostName: 'H', guestName: 'G' });
  const state = gs || new GameState();
  const net = {
    modeRole: 'host',
    peer: {
      send: (text) => {
        events.push('peer.send');
        sent.push({ to: 'peer', text });
        return peerSend(text);
      }
    },
    halted: false,
    matchSession: session,
    lastScoreDigest: null,
    ...netOver
  };
  const deps = {
    getNet: () => net,
    getGs: () => state,
    getHud: () => null,
    fanoutSpectators: (text) => { events.push('fanout'); sent.push({ to: 'spectator', text }); },
    startNextGameLocal: () => { events.push('startNextGameLocal'); },
    netHalt: (reason) => { events.push('netHalt'); halted.push(reason); net.halted = true; }
  };
  return { events, sent, halted, ms: session, gs: state, net, deps };
}

/** 同一判据函数：正样本跑真桥，负样本注入坏 deps / 坏策略即报警。 */
function assertMatchWireBridge(bridgeFactory = createMatchWireBridge, depsMutator = null) {
  const scenario = (opts = {}) => {
    const h = makeWireHarness(opts);
    const deps = depsMutator ? depsMutator(h.deps, h) : h.deps;
    return { ...h, bridge: bridgeFactory(deps) };
  };

  // 纯帧构造器字段
  const built = makeWireHarness();
  assert.deepEqual(JSON.parse(buildScoreWire(built.ms, 'host')),
    { t: 'score', digest: built.ms.digest(), gameIndex: 1, from: 'host' }, 'buildScoreWire 字段必须逐字等价');
  assert.deepEqual(JSON.parse(buildUndoWire(built.ms, 'guest', 'undo-req', 6, 2, '原因')),
    { t: 'undo-req', gameIndex: 1, baseLen: 6, steps: 2, from: 'guest', reason: '原因' }, 'buildUndoWire 带 reason 字段必须等价');
  assert.deepEqual(JSON.parse(buildUndoWire(built.ms, 'guest', 'undo-ack', 6, 2)),
    { t: 'undo-ack', gameIndex: 1, baseLen: 6, steps: 2, from: 'guest' }, 'buildUndoWire 空 reason 不得带 reason 字段');
  assert.equal(JSON.parse(buildNextWire(built.ms, built.gs)).t, 'next', 'buildNextWire 必须是 next 帧');

  // score 帧字段 + lastScoreDigest 写入 + fanout 同一文本
  const score = scenario();
  score.bridge.exchangeScore();
  assert.equal(score.net.lastScoreDigest, score.ms.digest(), 'score 帧必须写入 lastScoreDigest');
  assert.deepEqual(decodeMatchWire(score.sent[0]?.text),
    { t: 'score', digest: score.ms.digest(), gameIndex: 1, from: 'host' }, 'score 帧字段必须逐字等价');
  assert.deepEqual(score.events, ['peer.send', 'fanout'], 'score 必须先发 peer 再扇出');
  assert.equal(score.sent.length, 2, 'score 必须同时发 peer 与观众');
  assert.equal(score.sent[1].text, score.sent[0].text, 'fanout 必须收到同一文本');
  const scoreGuest = scenario({ netOver: { modeRole: 'guest' } });
  scoreGuest.bridge.exchangeScore();
  assert.equal(decodeMatchWire(scoreGuest.sent[0]?.text)?.from, 'guest', 'score 帧 from 必须跟随 modeRole');
  for (const over of [{ netOver: { matchSession: null } }, { netOver: { peer: null } }]) {
    const s = scenario(over);
    s.bridge.exchangeScore();
    assert.equal(s.sent.length, 0, 'score 缺 ms/peer 不得发帧');
    assert.equal(s.net.lastScoreDigest, null, 'score 缺 ms/peer 不得写摘要');
  }

  // undo 前置门禁：无 ms / 无 peer / halted / 观众角色均不发帧
  for (const [label, over] of [
    ['无 ms', { netOver: { matchSession: null } }],
    ['无 peer', { netOver: { peer: null } }],
    ['halted', { netOver: { halted: true } }],
    ['观众角色', { netOver: { modeRole: 'spectator' } }],
    ['未选角', { netOver: { modeRole: null } }]
  ]) {
    const s = scenario(over);
    assert.equal(s.bridge.sendUndo('undo-req', 6, 2), false, `${label} 必须返回 false`);
    assert.equal(s.sent.length, 0, `${label} 不得发帧`);
    assert.equal(s.events.length, 0, `${label} 不得触发任何副作用`);
    assert.equal(s.halted.length, 0, `${label} 不得触发 netHalt`);
  }
  const undo = scenario();
  assert.equal(undo.bridge.sendUndo('undo-req', 6, 2, '连接已断开'), true, '合规 undo 必须返回 true');
  assert.deepEqual(JSON.parse(undo.sent[0].text),
    { t: 'undo-req', gameIndex: 1, baseLen: 6, steps: 2, from: 'host', reason: '连接已断开' },
    'undo 帧字段必须逐字等价');
  assert.deepEqual(undo.events, ['peer.send', 'fanout'], 'undo 必须先发 peer 再扇出');
  assert.equal(undo.sent[1].text, undo.sent[0].text, 'fanout 必须收到同一文本');
  const undoNoReason = scenario({ netOver: { modeRole: 'guest' } });
  assert.equal(undoNoReason.bridge.sendUndo('undo-ack', 8, 2), true);
  assert.deepEqual(JSON.parse(undoNoReason.sent[0].text),
    { t: 'undo-ack', gameIndex: 1, baseLen: 8, steps: 2, from: 'guest' },
    'undo 空 reason 不得带 reason 字段');

  // undo 发送失败触发 netHalt 且不扇出
  const fail = scenario({ peerSend: () => false });
  assert.equal(fail.bridge.sendUndo('undo-req', 6, 2), false, 'undo 发送失败必须返回 false');
  assert.deepEqual(fail.halted, ['悔棋消息发送失败，连接可能已断开'],
    'undo 发送失败必须触发 netHalt 且文案逐字等价');
  assert.deepEqual(fail.events, ['peer.send', 'netHalt'], 'undo 发送失败不得扇出');
  assert.equal(fail.sent.length, 1, 'undo 发送失败不得扇出');

  // next 帧调用顺序：ms.nextGame() → startNextGameLocal() → buildSnapshot(gs) → peer.send → fanout
  const next = scenario();
  const origNextGame = next.ms.nextGame.bind(next.ms);
  next.ms.nextGame = () => { next.events.push('ms.nextGame'); return origNextGame(); };
  const origSnapshot = next.ms.buildSnapshot.bind(next.ms);
  next.ms.buildSnapshot = (gs) => { next.events.push('ms.buildSnapshot'); return origSnapshot(gs); };
  next.bridge.nextGameXiangqi();
  assert.deepEqual(next.events,
    ['ms.nextGame', 'startNextGameLocal', 'ms.buildSnapshot', 'peer.send', 'fanout'],
    'next 帧必须严格按 nextGame → startNextGameLocal → buildSnapshot → 发送 → 扇出 顺序');
  assert.equal(next.ms.gameIndex, 2, 'next 帧必须递增 ms.gameIndex 唯一真源');
  const nextWire = decodeMatchWire(next.sent[0]?.text);
  assert.equal(nextWire?.t, 'next', 'next 帧类型必须为 next');
  assert.equal(nextWire?.from, 'host', 'next 帧 from 必须为 host');
  assert.equal(nextWire?.s.gameIndex, 2, 'next 快照必须含递增后的 gameIndex');
  assert.equal(next.sent[1].text, next.sent[0].text, 'fanout 必须收到同一文本');
  const nextNoMs = scenario({ netOver: { matchSession: null } });
  nextNoMs.bridge.nextGameXiangqi();
  assert.equal(nextNoMs.events.length, 0, 'next 缺 ms 不得发帧');
}

ok('matchWireBridge 正样本①：纯帧构造器 + score 帧字段 / lastScoreDigest 写入', () => assertMatchWireBridge());
ok('matchWireBridge 正样本②：undo 五类前置门禁 + 带/不带 reason 帧与 fanout 同一文本', () =>
  assertMatchWireBridge(createMatchWireBridge, deps => ({ ...deps })));
ok('matchWireBridge 正样本③：undo 发送失败触发 netHalt 且不扇出', () =>
  assertMatchWireBridge(deps => createMatchWireBridge(deps)));
ok('matchWireBridge 正样本④：next 帧 nextGame → startNextGameLocal → 快照广播严格顺序', () =>
  assertMatchWireBridge(deps => ({ ...createMatchWireBridge(deps) })));
ok('matchWireBridge 正样本⑤：getter 跟随可变 net/gs/hud 局部（可变宿主注入）', () => {
  assertMatchWireBridge(createMatchWireBridge, deps => {
    const holder = { net: deps.getNet, gs: deps.getGs, hud: deps.getHud };
    return {
      ...deps,
      getNet: () => holder.net(),
      getGs: () => holder.gs(),
      getHud: () => holder.hud()
    };
  });
});

function matchWireBridgeWiringViolations(env) {
  const bad = [];
  if (!env.mainImports.includes('./net/matchWireBridge.ts')) bad.push('main 须导入 createMatchWireBridge');
  if (!env.netExchangeScoreCalls.includes('matchWireBridge.exchangeScore')) bad.push('netExchangeScore 须委托 matchWireBridge.exchangeScore');
  if (!env.undoSendCalls.includes('matchWireBridge.sendUndo')) bad.push('undoSend 须委托 matchWireBridge.sendUndo');
  if (!env.nextGameCalls.includes('matchWireBridge.nextGameXiangqi')) bad.push('doNetNextGameXiangqi 须委托 matchWireBridge.nextGameXiangqi');
  if (env.mainScoreEncode) bad.push('score 出帧不得留在 main.ts');
  if (env.bridgeSpecs.some((sp) => !['./match.ts', './signaling.ts', '../core/gameState.ts'].includes(sp))) bad.push('出帧桥只许 import net/core 模块');
  for (const id of ['three', 'document', 'window']) if (env.bridgeIds.includes(id)) bad.push('出帧桥不得依赖 ' + id);
  return bad;
}
const matchWireBridgeWiringEnv = () => ({
  mainImports: moduleSpecifiers('src/main.ts').static,
  netExchangeScoreCalls: calleesOf('src/main.ts', 'netExchangeScore'),
  undoSendCalls: calleesOf('src/main.ts', 'undoSend'),
  nextGameCalls: calleesOf('src/main.ts', 'doNetNextGameXiangqi'),
  mainScoreEncode: callHasObjectPropLiteral('src/main.ts', 'encodeMatchWire', 't', 'score'),
  bridgeSpecs: moduleSpecifiers('src/net/matchWireBridge.ts').static,
  bridgeIds: identifiersOfFile('src/net/matchWireBridge.ts')
});
ok('接线（结构·AST/模块图）：main 三个出帧薄壳委托 matchWireBridge；出帧桥零 three/DOM/入口依赖且只 import net/core', () => {
  const bad = matchWireBridgeWiringViolations(matchWireBridgeWiringEnv());
  assert.deepEqual(bad, [], '出帧桥接线违规：' + bad.join('; '));
});
okNeg('neg: 出帧薄壳不从桥走 / 出帧桥依赖 DOM 必须被拒', () => {
  const env = matchWireBridgeWiringEnv();
  assert.throws(() => { const b = matchWireBridgeWiringViolations({ ...env, mainScoreEncode: true }); if (b.length) throw new Error(b.join('; ')); }, /score 出帧/);
  assert.throws(() => { const b = matchWireBridgeWiringViolations({ ...env, undoSendCalls: [] }); if (b.length) throw new Error(b.join('; ')); }, /sendUndo/);
  assert.throws(() => { const b = matchWireBridgeWiringViolations({ ...env, bridgeIds: [...env.bridgeIds, 'document'] }); if (b.length) throw new Error(b.join('; ')); }, /DOM|document/);
});

okNeg('neg: 坏 deps 吞掉 fanoutSpectators 必须被拒', () => {
  const leaky = deps => ({ ...deps, fanoutSpectators: () => {} });
  assert.throws(() => assertMatchWireBridge(createMatchWireBridge, leaky), /score 必须先发 peer 再扇出/);
});
okNeg('neg: 坏 deps 吞掉 netHalt 必须被拒', () => {
  const leaky = deps => ({ ...deps, netHalt: () => {} });
  assert.throws(() => assertMatchWireBridge(createMatchWireBridge, leaky), /netHalt 且文案逐字等价/);
});
okNeg('neg: 坏策略忽略 halted 仍发 undo 帧必须被拒', () => {
  const leaky = deps => ({
    ...createMatchWireBridge(deps),
    sendUndo: (t, b, s, r) => createMatchWireBridge({
      ...deps, getNet: () => ({ ...deps.getNet(), halted: false })
    }).sendUndo(t, b, s, r)
  });
  assert.throws(() => assertMatchWireBridge(leaky), /halted 必须返回 false/);
});
okNeg('neg: 坏策略观众角色仍发 undo 帧必须被拒', () => {
  const leaky = deps => ({
    ...createMatchWireBridge(deps),
    sendUndo: (t, b, s, r) => createMatchWireBridge({
      ...deps, getNet: () => ({ ...deps.getNet(), modeRole: 'host' })
    }).sendUndo(t, b, s, r)
  });
  assert.throws(() => assertMatchWireBridge(leaky), /观众角色 必须返回 false/);
});
okNeg('neg: 坏策略 score 帧 from 写死 host 必须被拒', () => {
  const leaky = deps => ({
    ...createMatchWireBridge(deps),
    exchangeScore: () => {
      const net = deps.getNet();
      const role = net.modeRole;
      net.modeRole = 'host';
      try { createMatchWireBridge(deps).exchangeScore(); }
      finally { net.modeRole = role; }
    }
  });
  assert.throws(() => assertMatchWireBridge(leaky), /from 必须跟随 modeRole/);
});
okNeg('neg: 坏策略 undo 发送失败不触发 netHalt 必须被拒', () => {
  const leaky = deps => ({
    ...createMatchWireBridge(deps),
    sendUndo: (t, b, s, r) => createMatchWireBridge({ ...deps, netHalt: () => {} }).sendUndo(t, b, s, r)
  });
  assert.throws(() => assertMatchWireBridge(leaky), /netHalt 且文案逐字等价/);
});
okNeg('neg: 坏策略 next 先广播快照再复位必须被拒', () => {
  const leaky = deps => ({
    ...createMatchWireBridge(deps),
    nextGameXiangqi: () => {
      const net = deps.getNet();
      const ms = net.matchSession;
      if (!ms) return;
      const text = buildNextWire(ms, deps.getGs());
      net.peer?.send(text);
      deps.fanoutSpectators(text);
      ms.nextGame();
      deps.startNextGameLocal();
    }
  });
  assert.throws(() => assertMatchWireBridge(leaky), /next 帧必须严格按/);
});
okNeg('neg: 坏 deps 的 startNextGameLocal 空转必须被拒', () => {
  const leaky = deps => ({ ...deps, startNextGameLocal: () => {} });
  assert.throws(() => assertMatchWireBridge(createMatchWireBridge, leaky), /next 帧必须严格按/);
});

// ── T-32：planMatchWireRoute 行为断言（≥5 正样本 + ≥5 注入式负样本）──────────────
function assertPlanMatchWireRoute(plan = planMatchWireRoute) {
  const enc = (w) => decodeMatchWire(encodeMatchWire(w));
  const mkCtx = (over = {}) => {
    const ms = new MatchSession({ gameIndex: over.gameIndex ?? 3 });
    return {
      ms, modeRole: over.modeRole ?? 'host', halted: over.halted ?? false,
      gameOver: over.gameOver ?? false, undoPending: over.undoPending ?? null,
      ...(over.ctx || {})
    };
  };
  const moveWire = (gameIndex, from = 'guest') => enc({
    t: 'move', m: { from: { file: 1, rank: 7 }, to: { file: 1, rank: 6 } },
    h: 'h-xyz', from, gameIndex
  });
  const ms3 = new MatchSession({ gameIndex: 3 });
  const snapAt = (idx, over = {}) => ({
    ...new MatchSession({ gameIndex: idx }).buildSnapshot(new GameState()), ...over
  });

  // 1) move：局号门禁 + guest fanout
  const staleMove = plan(moveWire(2), mkCtx());
  assert.deepEqual(staleMove, { kind: 'toast', toast: { text: '收到上一局走法，已忽略', kind: 'warn', duration: 2 } },
    'move 局号门禁与 toast 文案须逐字等价');
  const okMove = moveWire(3, 'guest');
  const moved = plan(okMove, mkCtx());
  assert.deepEqual(moved, { kind: 'handle-move', m: okMove.m, h: okMove.h, fanout: true },
    'move 合法帧须交 handle-move 且 guest 落地须扇出');
  assert.equal(plan(okMove, mkCtx({ halted: true })).fanout, false,
    'move 停局后不得扇出');
  assert.equal(plan(okMove, mkCtx({ ctx: { fanoutGate: () => false } })).fanout, false,
    'move fanout 判据必须可注入');

  // 2) session：非观众快照局号门禁 + 观众首帧快照例外
  const sess = { t: 'session', s: snapAt(7), from: 'host' };
  assert.deepEqual(plan(sess, mkCtx()), {
    kind: 'toast', toast: { text: '重连快照局号不符，已忽略', kind: 'warn' }
  }, 'session 非观众快照局号门禁与 toast 文案须逐字等价');
  assert.equal(plan(sess, mkCtx({ modeRole: 'spectator' })).kind, 'apply-snapshot',
    'session 观众快照例外须放行');
  assert.deepEqual(plan({ t: 'session', s: snapAt(3), from: 'host' }, mkCtx()).kind,
    'apply-snapshot', 'session 同局号快照须放行');

  // 3) next：局号连续 + sideToMove / moves 双校验
  const nextWire = (s) => ({ t: 'next', s, from: 'host' });
  const goodNext = snapAt(4);
  assert.equal(plan(nextWire(goodNext), mkCtx()).kind, 'adopt-next', 'next 合法快照须 adopt-next');
  assert.deepEqual(plan(nextWire(snapAt(5)), mkCtx()), {
    kind: 'halt', reason: '下一局局号不连续（本地 3 / 收到 5）', code: 'DIVERGENCE'
  }, 'next 局号连续校验须逐字等价');
  for (const [label, bad] of [
    ['moves 非空', snapAt(4, { save: { ...snapAt(4).save, moves: [{ from: { file: 1, rank: 7 }, to: { file: 1, rank: 6 } }] } })],
    ['sideToMove 不符', snapAt(4, { sideToMove: 'b' })],
    ['expectedSideToMove 不符', snapAt(4, { expectedSideToMove: 'b' })]
  ]) {
    assert.deepEqual(plan(nextWire(bad), mkCtx()), {
      kind: 'halt', reason: '下一局快照的 sideToMove 与执红判定不符', code: 'DIVERGENCE'
    }, `next ${label} 须停局且文案逐字等价`);
  }

  // 4) undo 四类分派
  for (const t of ['undo-req', 'undo-ack', 'undo-nack', 'undo-cancel']) {
    const w = enc({ t, gameIndex: 3, baseLen: 2, steps: 2, from: 'guest' });
    assert.deepEqual(plan(w, mkCtx()), { kind: 'handle-undo', wire: w },
      `undo 帧 ${t} 须原样分派 handle-undo`);
  }

  // 5) resign：座位派生 side（'r'/'b'）/ C4 伪造拒绝 / undoPending 冲突
  const resignWire = (from, side, gameIndex = 3) => enc({ t: 'resign', side, gameIndex, from });
  assert.deepEqual(plan(resignWire('guest', 'b'), mkCtx()), {
    kind: 'resign', side: 'b', fanout: true, exchangeScore: true
  }, 'resign 座位派生 side（C4 不采信帧内 side）');
  assert.equal(plan(resignWire('host', 'r'), mkCtx()).side, 'r', 'resign 房主执红须派生 r');
  assert.equal(plan(resignWire('guest', 'b'), mkCtx({ halted: true })).fanout, false,
    'resign 停局后不得扇出');
  assert.equal(plan(resignWire('guest', 'r'), mkCtx()).kind, 'ignore',
    'resign C4 伪造 side 须拒绝');
  assert.equal(plan(resignWire('guest', 'b', 2), mkCtx()).kind, 'ignore',
    'resign 旧局号须拒绝');
  assert.equal(plan(resignWire('guest', 'b'), mkCtx({ gameOver: true })).kind, 'ignore',
    'resign 终局后须拒绝');
  assert.equal(plan(resignWire('spectator', 'b'), mkCtx()).kind, 'ignore',
    'resign 观众席位须拒绝');
  assert.deepEqual(plan(resignWire('guest', 'b'), mkCtx({ undoPending: { requester: 'guest', baseLen: 2, steps: 2 } })), {
    kind: 'halt', reason: '悔棋请求期间收到认输消息', code: 'DIVERGENCE'
  }, 'resign undoPending 须停局且文案逐字等价');

  // 6) score：摘要校验与分叉文案
  const localDigest = buildScoreWire(ms3, 'host');
  const okScore = decodeMatchWire(localDigest);
  assert.equal(plan(okScore, mkCtx()).kind, 'score-ok', 'score 摘要一致须放行');
  assert.deepEqual(plan({ ...okScore, digest: 'sd-00000000-99' }, mkCtx()), {
    kind: 'halt', reason: `战绩分叉：本地 ${okScore.digest} ≠ 对端 sd-00000000-99`, code: 'DIVERGENCE'
  }, 'score 摘要分叉须停局且文案逐字等价');
  assert.equal(plan({ ...okScore, gameIndex: 2 }, mkCtx()).kind, 'ignore',
    'score 旧局号须忽略');
}

ok('matchWireRouter 正样本①：move 局号门禁 / guest fanout / halted 与注入判据', () =>
  assertPlanMatchWireRoute());
ok('matchWireRouter 正样本②：session 非观众快照门禁与观众首帧例外', () =>
  assertPlanMatchWireRoute((w, c) => planMatchWireRoute(w, { ...c })));
ok('matchWireRouter 正样本③：next 局号连续与 sideToMove/moves 双校验', () =>
  assertPlanMatchWireRoute((w, c) => planMatchWireRoute({ ...w }, Object.freeze({ ...c }))));
ok('matchWireRouter 正样本④：undo 四类分派与 resign 座位派生 side / C4 伪造拒绝', () => {
  const holder = { plan: planMatchWireRoute };
  assertPlanMatchWireRoute((w, c) => holder.plan(w, c));
});
ok('matchWireRouter 正样本⑤：score 摘要一致/分叉与可复现真源注入', () =>
  assertPlanMatchWireRoute((w, c) => planMatchWireRoute(JSON.parse(JSON.stringify(w)), c)));

function wireRouteWiringViolations(env) {
  const bad = [];
  if (!env.mainImports.includes('./net/matchWireRouter.ts')) bad.push('main 须导入 planMatchWireRoute');
  if (!env.hnwtCalls.includes('planMatchWireRoute')) bad.push('onNetWire 须委托 planMatchWireRoute');
  if (!env.hnwtLits.includes('观战席位只读，已忽略该上行消息')) bad.push('观战席位只读提示须保留');
  if (!env.hnwtCalls.includes('shouldRouteFlipWire')) bad.push('迷阵帧分流须走 shouldRouteFlipWire');
  if (!env.hnwtCalls.includes('activeBehavior().rejectsXiangqiWire')) bad.push('当前玩法拒绝象棋帧须走 rejectsXiangqiWire');
  if (!env.hnwtCalls.includes('decodeMoveWire')) bad.push('旧版走法信封须走 decodeMoveWire 兼容');
  const fanouts = env.hnwtOrdered.filter((c) => c === 'netFanoutToSpectators').length;
  if (fanouts !== 2) bad.push('move/resign 两处扇出须保留（实得 ' + fanouts + ' 处）');
  if (!(env.hnwtMembers.includes('plan.fanout') && env.hnwtMembers.includes('net.halted'))) bad.push('扇出须以 plan.fanout && !net.halted 门控');
  for (const t of ['undo-req', 'undo-ack', 'undo-nack', 'undo-cancel']) {
    if (env.hnwtLits.includes(t)) bad.push('onNetWire 的 undo 四路分派不得留在 main.ts：' + t);
  }
  if (env.routerSpecs.some((sp) => !['../core/constants.ts', './match.ts', './signaling.ts', './spectatorSync.ts'].includes(sp))) bad.push('收帧路由只许 import net/core 模块');
  for (const id of ['three', 'document', 'window', 'flipRuntime']) if (env.routerIds.includes(id)) bad.push('收帧路由不得依赖 ' + id);
  return bad;
}
const wireRouteWiringEnv = () => ({
  mainImports: moduleSpecifiers('src/main.ts').static,
  hnwtCalls: calleesOf('src/main.ts', 'handleNetWireText'),
  hnwtOrdered: calleesOrderedOf('src/main.ts', 'handleNetWireText'),
  hnwtLits: stringLiteralsIn(fnBody('src/main.ts', 'handleNetWireText')),
  hnwtMembers: memberAccessesOf('src/main.ts', 'handleNetWireText'),
  routerSpecs: moduleSpecifiers('src/net/matchWireRouter.ts').static,
  routerIds: identifiersOfFile('src/net/matchWireRouter.ts')
});
ok('接线（结构·AST/模块图）：main onNetWire 委托 planMatchWireRoute；两处扇出风控保留；undo 四路分派不在 main；收帧路由零 three/DOM/入口依赖', () => {
  const bad = wireRouteWiringViolations(wireRouteWiringEnv());
  assert.deepEqual(bad, [], '收帧路由接线违规：' + bad.join('; '));
});
okNeg('neg: 收帧路由退回 main 内联 / 扇出丢风控 / 路由依赖 DOM 必须被拒', () => {
  const env = wireRouteWiringEnv();
  assert.throws(() => { const b = wireRouteWiringViolations({ ...env, hnwtCalls: env.hnwtCalls.filter((c) => c !== 'planMatchWireRoute') }); if (b.length) throw new Error(b.join('; ')); }, /planMatchWireRoute/);
  assert.throws(() => { const b = wireRouteWiringViolations({ ...env, hnwtLits: [...env.hnwtLits, 'undo-req'] }); if (b.length) throw new Error(b.join('; ')); }, /undo 四路分派/);
  assert.throws(() => { const b = wireRouteWiringViolations({ ...env, routerIds: [...env.routerIds, 'document'] }); if (b.length) throw new Error(b.join('; ')); }, /document/);
  assert.throws(() => { const b = wireRouteWiringViolations({ ...env, routerSpecs: [...env.routerSpecs, 'three'] }); if (b.length) throw new Error(b.join('; ')); }, /只许 import net\/core/);
});

okNeg('neg: 坏策略放宽 move 局号门禁必须被拒', () => {
  const leaky = (w, c) => w.t === 'move'
    ? planMatchWireRoute({ ...w, gameIndex: c.ms.gameIndex }, c)
    : planMatchWireRoute(w, c);
  assert.throws(() => assertPlanMatchWireRoute(leaky), /move 局号门禁/);
});
okNeg('neg: 坏策略丢失 guest fanout 必须被拒', () => {
  const leaky = (w, c) => {
    const p = planMatchWireRoute(w, c);
    return p.kind === 'handle-move' ? { ...p, fanout: !p.fanout } : p;
  };
  assert.throws(() => assertPlanMatchWireRoute(leaky), /move 合法帧/);
});
okNeg('neg: 坏策略忽略 session 观众快照例外必须被拒', () => {
  const leaky = (w, c) => planMatchWireRoute(w, { ...c, modeRole: 'host' });
  assert.throws(() => assertPlanMatchWireRoute(leaky), /session 观众快照例外/);
});
okNeg('neg: 坏策略跳过 next 局号连续校验必须被拒', () => {
  const leaky = (w, c) => w.t === 'next'
    ? planMatchWireRoute({ ...w, s: { ...w.s, gameIndex: c.ms.gameIndex + 1 } }, c)
    : planMatchWireRoute(w, c);
  assert.throws(() => assertPlanMatchWireRoute(leaky), /next 局号连续校验/);
});
okNeg('neg: 坏策略跳过 next sideToMove 双校验必须被拒', () => {
  const leaky = (w, c) => {
    const p = planMatchWireRoute(w, c);
    return p.kind === 'halt' && p.reason.includes('sideToMove')
      ? { kind: 'adopt-next', snapshot: w.s } : p;
  };
  assert.throws(() => assertPlanMatchWireRoute(leaky), /next .*须停局/);
});
okNeg('neg: 坏策略采信 C4 伪造帧内 side 必须被拒', () => {
  const leaky = (w, c) => {
    const p = planMatchWireRoute(w, c);
    if (w.t === 'resign' && w.gameIndex === c.ms.gameIndex && !c.gameOver
      && (w.from === 'host' || w.from === 'guest') && !c.undoPending) {
      return { kind: 'resign', side: w.side, fanout: p.kind === 'resign' ? p.fanout : false, exchangeScore: true };
    }
    return p;
  };
  assert.throws(() => assertPlanMatchWireRoute(leaky), /resign C4 伪造 side/);
});
okNeg('neg: 坏策略忽略 resign undoPending 冲突必须被拒', () => {
  const leaky = (w, c) => planMatchWireRoute(w, { ...c, undoPending: null });
  assert.throws(() => assertPlanMatchWireRoute(leaky), /resign undoPending/);
});
okNeg('neg: 坏策略放宽 score 摘要分叉必须被拒', () => {
  const leaky = (w, c) => w.t === 'score'
    ? { kind: 'score-ok' }
    : planMatchWireRoute(w, c);
  assert.throws(() => assertPlanMatchWireRoute(leaky), /score 摘要分叉/);
});
okNeg('neg: 坏策略吞掉 undo 分派必须被拒', () => {
  const leaky = (w, c) => {
    const p = planMatchWireRoute(w, c);
    return p.kind === 'handle-undo' ? { kind: 'ignore' } : p;
  };
  assert.throws(() => assertPlanMatchWireRoute(leaky), /undo 帧 undo-req/);
});

// ── T-42：netPhaseView 纯模块行为断言（≥5 正样本 + ≥4 注入式负样本）──────────────
const T42 = 'T-42 ';
const NET_PHASE_CONTRACT = { NET_PHASES, NET_PHASE_TABLE, HOST_AFTER_OFFER_PHASE, computeNetPhaseView };

/** 同一判据函数：坏策略/坏输入注入即报警（正样本跑真模块，负样本注入坏实现）。 */
function assertNetPhaseViewContract(mod = NET_PHASE_CONTRACT) {
  const { NET_PHASES: phases, NET_PHASE_TABLE: table, HOST_AFTER_OFFER_PHASE: afterOffer, computeNetPhaseView: compute } = mod;

  // 1) NET_PHASES 全部阶段在表中有唯一视图，compute 与表逐字段一致
  assert.equal(phases.length, 16, T42 + 'NET_PHASES 阶段数须为 16');
  assert.equal(new Set(phases).size, phases.length, T42 + 'NET_PHASES 不得重复');
  assert.deepEqual(Object.keys(table).sort(), [...phases].sort(), T42 + '表键与 NET_PHASES 须一一对应');
  assert.equal(afterOffer, 'host-await-peer', T42 + 'HOST_AFTER_OFFER_PHASE 唯一真源');
  assert.ok(phases.includes(afterOffer), T42 + 'HOST_AFTER_OFFER_PHASE 须在阶段表中');
  const expectedKeys = Object.keys(table.idle).filter(k => k !== 'statusWord').concat(['code', 'shareCode', 'status']).sort();
  for (const p of phases) {
    const base = table[p];
    assert.equal(typeof base.statusWord, 'string', `${T42}${p} 缺 statusWord`);
    for (const k of ['label', 'buttonText', 'buttonAction', 'placeholder', 'shareLabel', 'copyText']) {
      assert.equal(typeof base[k], 'string', `${T42}${p}.${k} 须为字符串`);
    }
    for (const k of ['buttonDisabled', 'codeVisible', 'codeEditable', 'seatsVisible', 'rolesVisible',
      'shareVisible', 'copyVisible', 'modalVisible', 'reopenVisible']) {
      assert.equal(typeof base[k], 'boolean', `${T42}${p}.${k} 须为布尔值`);
    }
    const v = compute(p);
    assert.deepEqual(Object.keys(v).sort(), expectedKeys, `${T42}${p} 视图字段集须一致且不得泄漏 statusWord`);
    assert.equal(v.status, base.statusWord, `${T42}${p} 无 detail 时状态词须与表一致`);
    assert.equal(v.code, null, `${T42}${p} 默认 code 须为 null`);
    assert.equal(v.shareCode, null, `${T42}${p} 默认 shareCode 须为 null`);
    assert.deepEqual(compute(p), v, `${T42}${p} 同一阶段视图须确定性一致`);
    for (const k of expectedKeys.filter(k => !['code', 'shareCode', 'status'].includes(k))) {
      assert.deepEqual(v[k], base[k], `${T42}${p}.${k} 须与表逐字等价`);
    }
  }

  // 2) detail 前缀格式 `${detail} · ${statusWord}`（空 detail 不加前缀）
  for (const p of phases) {
    const v = compute(p, { detail: '局号 3 · 红方' });
    assert.equal(v.status, `局号 3 · 红方 · ${table[p].statusWord}`, `${T42}${p} detail 前缀格式须逐字等价`);
  }
  assert.equal(compute('idle', { detail: '' }).status, table.idle.statusWord, T42 + '空 detail 不得加前缀');
  assert.equal(compute('idle', { detail: null }).status, table.idle.statusWord, T42 + 'null detail 不得加前缀');

  // 3) code / shareCode 字符串化与 null 语义
  assert.deepEqual(
    { c: compute('host-await-peer', { code: null, shareCode: undefined }).code,
      s: compute('host-await-peer', { code: null, shareCode: undefined }).shareCode },
    { c: null, s: null }, T42 + 'null/undefined 须保留 null 语义'
  );
  const empty = compute('host-await-peer', { code: '', shareCode: '' });
  assert.equal(empty.code, '', T42 + '空串不得被当成 null 吞掉');
  assert.equal(empty.shareCode, '', T42 + '空串 shareCode 须保留');
  const coerced = compute('host-await-peer', { code: 12345, shareCode: 0 });
  assert.equal(coerced.code, '12345', T42 + '数字 code 须字符串化');
  assert.equal(coerced.shareCode, '0', T42 + '数字 0 shareCode 须字符串化为 "0"');
  assert.equal(compute('host-await-peer', { code: false, shareCode: true }).shareCode, 'true',
    T42 + '布尔 shareCode 须字符串化');

  // 4) 未知阶段回退 idle（含 ctx 一起一致）
  let unknown, unknownWithCtx;
  try {
    unknown = compute('no-such-phase');
    unknownWithCtx = compute('no-such-phase', { detail: 'X', code: 'C', shareCode: 'S' });
  } catch (e) {
    assert.fail(T42 + '未知阶段须回退 idle（不得抛错：' + e.message + '）');
  }
  assert.deepEqual(unknown, compute('idle'), T42 + '未知阶段须回退 idle');
  assert.deepEqual(unknownWithCtx, compute('idle', { detail: 'X', code: 'C', shareCode: 'S' }),
    T42 + '未知阶段回退须保留 ctx 语义');
}

ok('T-42 正样本 1 · 16 阶段表一一对应、compute 与表逐字段一致且确定性', () => assertNetPhaseViewContract());
ok('T-42 正样本 2 · 注入浅拷贝 ctx 包装的 compute 仍满足同一判据', () =>
  assertNetPhaseViewContract({ ...NET_PHASE_CONTRACT, computeNetPhaseView: (p, c) => computeNetPhaseView(p, { ...c }) }));
ok('T-42 正样本 3 · 冻结 phases/table 后同一判据仍成立（只读表契约）', () =>
  assertNetPhaseViewContract({
    ...NET_PHASE_CONTRACT,
    NET_PHASES: Object.freeze([...NET_PHASES]),
    NET_PHASE_TABLE: Object.freeze({ ...NET_PHASE_TABLE })
  }));
ok('T-42 正样本 4 · 可变宿主 holder 间接注入同一判据', () => {
  const holder = { ...NET_PHASE_CONTRACT };
  assertNetPhaseViewContract({
    NET_PHASES: holder.NET_PHASES,
    NET_PHASE_TABLE: holder.NET_PHASE_TABLE,
    get HOST_AFTER_OFFER_PHASE() { return holder.HOST_AFTER_OFFER_PHASE; },
    computeNetPhaseView: (p, c) => holder.computeNetPhaseView(p, c)
  });
});
ok('T-42 正样本 5 · JSON 往返表与阶段列表注入同一判据', () =>
  assertNetPhaseViewContract({
    ...NET_PHASE_CONTRACT,
    NET_PHASES: JSON.parse(JSON.stringify(NET_PHASES)),
    NET_PHASE_TABLE: JSON.parse(JSON.stringify(NET_PHASE_TABLE)),
    computeNetPhaseView: (p, c) => computeNetPhaseView(p, c)
  }));

function netPhaseBoundaryViolations(env) {
  const bad = [];
  if (env.specs.static.length || env.specs.dynamic.length) bad.push('T42 纯模块不得 import 任何模块');
  for (const id of ['document', 'window', 'three', 'flipRuntime']) if (env.ids.includes(id)) bad.push('T42 纯模块不得依赖 ' + id);
  for (const need of ['NET_PHASES', 'NET_PHASE_TABLE', 'HOST_AFTER_OFFER_PHASE', 'computeNetPhaseView', 'NetPhase', 'NetPhaseCtx', 'NetPhaseView']) {
    if (!env.hudExports.includes(need)) bad.push('hud.ts 须 re-export ' + need);
  }
  for (const need of ['computeNetPhaseView', 'NetPhase', 'NetPhaseCtx']) {
    if (!env.hudImports.includes(need)) bad.push('hud.ts 内部须从纯模块导入 ' + need);
  }
  return bad;
}
const netPhaseBoundaryEnv = () => {
  const fromHud = importNamesFrom('src/ui/hud.ts', './hud/netPhaseView.ts');
  return {
    specs: moduleSpecifiers('src/ui/hud/netPhaseView.ts'),
    ids: identifiersOfFile('src/ui/hud/netPhaseView.ts'),
    hudExports: fromHud.exports,
    hudImports: fromHud.imports
  };
};
ok('T-42 边界（结构·AST/模块图）：纯模块零 import/零 DOM/零 three/零入口；hud.ts 仍 re-export 全部值/类型符号并内部导入', () => {
  const bad = netPhaseBoundaryViolations(netPhaseBoundaryEnv());
  assert.deepEqual(bad, [], 'T-42 边界违规：' + bad.join('; '));
});
okNeg('neg: T-42 纯模块引入依赖 / hud 漏 re-export 必须被拒', () => {
  const env = netPhaseBoundaryEnv();
  assert.throws(() => { const b = netPhaseBoundaryViolations({ ...env, specs: { static: ['./x.ts'], dynamic: [] } }); if (b.length) throw new Error(b.join('; ')); }, /不得 import/);
  assert.throws(() => { const b = netPhaseBoundaryViolations({ ...env, hudExports: env.hudExports.filter((n) => n !== 'NetPhaseView') }); if (b.length) throw new Error(b.join('; ')); }, /re-export NetPhaseView/);
  assert.throws(() => { const b = netPhaseBoundaryViolations({ ...env, ids: [...env.ids, 'document'] }); if (b.length) throw new Error(b.join('; ')); }, /document/);
});

okNeg('T-42 注入式负样本 1 · 坏表漏一阶段必须被拒', () => {
  const { failed, ...broken } = NET_PHASE_TABLE;
  assert.throws(() => assertNetPhaseViewContract({ ...NET_PHASE_CONTRACT, NET_PHASE_TABLE: broken }),
    /表键与 NET_PHASES 须一一对应/);
});
okNeg('T-42 注入式负样本 2 · 坏输入重复阶段必须被拒', () => {
  assert.throws(() => assertNetPhaseViewContract({ ...NET_PHASE_CONTRACT, NET_PHASES: [...NET_PHASES.slice(0, -1), 'idle'] }),
    /NET_PHASES 不得重复/);
});
okNeg('T-42 注入式负样本 3 · 坏策略丢失 detail 前缀分隔符必须被拒', () => {
  const leaky = (p, c = {}) => {
    const v = computeNetPhaseView(p, c);
    return c.detail ? { ...v, status: `${c.detail}${v.status}` } : v;
  };
  assert.throws(() => assertNetPhaseViewContract({ ...NET_PHASE_CONTRACT, computeNetPhaseView: leaky }),
    /detail 前缀格式须逐字等价/);
});
okNeg('T-42 注入式负样本 4 · 坏策略把 null code 写成空串必须被拒', () => {
  const leaky = (p, c = {}) => {
    const v = computeNetPhaseView(p, c);
    return { ...v, code: v.code == null ? '' : v.code };
  };
  assert.throws(() => assertNetPhaseViewContract({ ...NET_PHASE_CONTRACT, computeNetPhaseView: leaky }),
    /默认 code 须为 null/);
});
okNeg('T-42 注入式负样本 5 · 坏策略未知阶段抛错而非回退 idle 必须被拒', () => {
  const leaky = (p, c = {}) => {
    if (!NET_PHASE_TABLE[p]) throw new Error('unknown phase');
    return computeNetPhaseView(p, c);
  };
  assert.throws(() => assertNetPhaseViewContract({ ...NET_PHASE_CONTRACT, computeNetPhaseView: leaky }),
    /未知阶段须回退 idle/);
});
okNeg('T-42 注入式负样本 6 · 坏策略泄漏 statusWord 字段必须被拒', () => {
  const leaky = (p, c = {}) => ({ ...computeNetPhaseView(p, c), statusWord: NET_PHASE_TABLE[p]?.statusWord });
  assert.throws(() => assertNetPhaseViewContract({ ...NET_PHASE_CONTRACT, computeNetPhaseView: leaky }),
    /不得泄漏 statusWord/);
});

console.log(`[netux] PASS pos=${pos} neg=${neg}`);
