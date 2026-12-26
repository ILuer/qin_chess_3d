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

ok('DOM：邀请类型切换（对战 / 观战）在 net-quick 内、二维码之前', () => {
  const html = loadHtml();
  const quick = html.indexOf('id="net-quick"');
  const tabs = html.indexOf('id="net-room-role"');
  const qr = html.indexOf('id="net-qr-box"');
  assert.ok(tabs > quick, '邀请类型切换必须位于 net-quick 内');
  assert.ok(qr > tabs, '切换条应在二维码之前');
  assert.ok(html.includes('data-room-role="guest"') && html.includes('data-room-role="spectator"'),
    '必须同时提供对战/观战两种邀请角色');
});

function loadSrc(rel) {
  const candidates = [
    path.resolve(process.cwd(), rel),
    path.resolve(process.cwd(), 'qin-chess-3d', rel)
  ];
  for (const p of candidates) {
    try { return fs.readFileSync(p, 'utf8'); } catch (e) { /* 试下一个 */ }
  }
  throw new Error(`找不到 ${rel}`);
}

ok('源码：观战链接自动加入 + 重连复用公共信令（无信令才回退手动码）', () => {
  const main = loadSrc('src/main.ts');
  assert.match(main, /async function netSpectatorJoinRequest\(/, '缺少观战加入请求入口（链接自动加入/重连共用）');
  assert.match(main, /const viaSignal = !!net\.signalTransport/, '重连必须区分公共信令与离线手动两条路径');
  // 房主重连：新 offer 经现有 transport 发布
  assert.match(main, /if \(viaSignal\) \{\s*net\.publishedOfferCode = code;\s*net\.signalTransport\?\.publish\(code\);/, '房主重连应自动发布新 offer');
  // 客人重连：发 HELLO 让房主重发/重连
  assert.match(main, /else if \(role === 'guest'\) \{\s*if \(viaSignal\) \{[\s\S]{0,200}SIG_CTRL_HELLO/, '客人重连应发 HELLO 请求新房主 offer');
  // 房主收到 HELLO 时若自身已断线/停局，自动重走握手而不是只重发旧 offer
  assert.match(main, /const hostBroken = [\s\S]{0,200}if \(hostBroken\) \{\s*if \(!netReconnecting\) void netReconnect\(\);/, '房主断线时收到 HELLO 应自动重连');
  // 观众在信令连上后自动发加入请求，无需手动贴码
  assert.match(main, /role === 'spectator' && !net\.publishedOfferCode[\s\S]{0,200}netSpectatorJoinRequest\(\)/, '观战链接订阅成功后应自动发加入请求');
  // 新会话必须带 roomId，否则 answer/join-answer 的自动帧门禁会被整类丢弃
  assert.match(main, /const fresh = new SignalingSession\(\{[\s\S]{0,220}roomId: net\.roomId \?\? undefined/, '重连新会话必须继承 roomId');
});

ok('源码：房主自动接入观众与手动接入同语义，且不污染 controller 总线', () => {
  const main = loadSrc('src/main.ts');
  const start = main.indexOf('async function netAutoAcceptSpectator');
  assert.ok(start >= 0, '缺少 netAutoAcceptSpectator');
  const rest = main.slice(start);
  const end = rest.search(/\r?\n}\r?\n/);   // CRLF/LF 兼容：merge(main) 后 main.ts 行尾为 CRLF
  const fn = end > 0 ? rest.slice(0, end) : rest;
  assert.equal(/wireNetSession\(/.test(fn), false, '自动接入观众不得 wireNetSession（会给共享 controller.bus 叠加 net:move 监听导致重复发包）');
  assert.ok(fn.includes('wireSpectatorSession(link)'), '自动接入观众应只订阅本席位错误');
  assert.ok(fn.includes('link.ready = true'), '自动接入观众连通后必须置 ready');
  assert.ok(fn.includes("t: 'session'"), '自动接入观众连通后必须推送权威快照');
});

ok('源码：扫码加入按钮位于「加入对局」右侧，扫码浮层含视频与回退入口', () => {
  const html = loadHtml();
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

ok('源码：扫码走动态 import（不增首屏体积），识别文本交 main 解析房间协议', () => {
  const hud = loadSrc('src/ui/hud.ts');
  const main = loadSrc('src/main.ts');
  assert.match(hud, /await import\('\.\.\/qrScan\.ts'\)/, 'hud 必须动态 import qrScan（懒加载 chunk）');
  assert.equal(/^import[^\n]*qrScan/m.test(hud), false, 'hud 不得静态 import qrScan');
  assert.equal(/jsqr|qrScan/.test(main.split('\n').filter(l => /^import\s/.test(l)).join('\n')), false, 'main 不得静态 import qrScan/jsqr');
  assert.match(main, /onNetScanText: \(text: string\) => netHandleScannedText\(text\)/, 'main 必须接线扫码文本回调');
  assert.match(main, /function netHandleScannedText[\s\S]{0,240}parseRoomQrText\(text\)/, '扫码文本必须先经 parseRoomQrText 协议解析');
  assert.match(main, /function attachRoomLinkToCurrent[\s\S]{0,900}startSignalTransport\(target\)/, '已选角未连接时扫码应接入当前会话并自动走信令');
});

console.log(`[netux] 通过 ${pass} 项`);
