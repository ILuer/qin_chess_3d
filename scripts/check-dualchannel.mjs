/**
 * check-dualchannel.mjs —— T-IM-A3 双通道路由门禁（L1）
 *
 * 用最小的假 DataChannel / PeerConnection 注入 globalThis，断言：
 *  1) enableChat=false 时 qin-chat 被忽略（零回归）；
 *  2) enableChat=true 时两条通道按 label 分别路由到 onMessage / onChatMessage；
 *  3) 未知 label 不串帧；4) isChatOpen / sendChat 独立；5) 主通道驱动 ICE，chat 不重复。
 */
import assert from 'node:assert/strict';

// 真实浏览器双栈收集的典型 SDP：1 条全局 IPv6 + 1 条私网 IPv4 + 1 条 mDNS。
// 强制 IPv6 过滤后只剩全局 IPv6，本门禁沿用真实形态，避免桩 SDP 与契约脱节。
const FAKE_SDP = [
  'v=0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=candidate:1 1 udp 2130706431 240e:3b1:4c2:900::5 54321 typ host',
  'a=candidate:2 1 udp 2130706431 192.168.1.7 54322 typ host',
  'a=candidate:3 1 udp 2130706431 abc-1234.local 54323 typ host',
  'a=ice-ufrag:ABCD'
].join('\r\n');

// —— 极简 WebRTC stub ——
class FakeChannel {
  constructor(label) {
    this.label = label;
    this.readyState = 'connecting';
    this.sent = [];
    this._listeners = { open: [], message: [], close: [] };
  }
  addEventListener(ev, fn) { (this._listeners[ev] ||= []).push(fn); }
  fire(ev, data) { for (const fn of this._listeners[ev] || []) fn({ data }); }
  send(t) { this.sent.push(t); }
  close() { this.readyState = 'closed'; }
  open() { this.readyState = 'open'; this.fire('open'); }
}

class FakePc {
  constructor() {
    this.channels = [];
    this._listeners = {};
  }
  addEventListener(ev, fn) { (this._listeners[ev] ||= []).push(fn); }
  fire(ev, data) { for (const fn of this._listeners[ev] || []) fn(data); }
  createDataChannel(label) { const ch = new FakeChannel(label); this.channels.push(ch); return ch; }
  // 模拟真实浏览器双栈收集后的 SDP：含全局 IPv6 host + 私网 IPv4 + mDNS，强制 IPv6 过滤后只剩前者。
  async createOffer() { return { sdp: FAKE_SDP, type: 'offer' }; }
  async setLocalDescription(d) { this.ld = d; }
  async setRemoteDescription(d) { this.rd = d; }
  async createAnswer() { return { sdp: FAKE_SDP, type: 'answer' }; }
  close() { this.closed = true; }
}

globalThis.RTCPeerConnection = FakePc;
globalThis.RTCIceGatheringState = {};

// 让 waitIceGathering 立即完成（它的 finish 走 setTimeout，这里注入一个 pc 状态）。
// 直接调用 ensurePc 路径：用 Object.defineProperty 让 iceGatheringState 恒为 complete。
Object.defineProperty(FakePc.prototype, 'iceGatheringState', { get() { return 'complete'; } });

// —— 被测模块 ——
const { NetPeer, CHAT_CHANNEL_LABEL } = await import('../src/net/signaling.ts');
const { SessionRole, SignalingSession } = await import('../src/net/signaling.ts').catch(() => ({}));

// SignalingSession 的构造签名较宽，这里给最小可用 stub（只用到 createOffer 等）；
// 由于 createOfferCode 会调用 session.createOffer，我们用一个假的 session。
function fakeSession() {
  return {
    createOffer: (sdp) => 'OFFER:' + sdp,
    createAnswer: (sdp) => 'ANSWER:' + sdp,
    acceptOffer() {}, acceptAnswer() {}
  };
}

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

console.log('── T-IM-A3 · 双通道路由门禁 ──');

ok('CHAT_CHANNEL_LABEL 与主通道标签不同', () => {
  assert.equal(CHAT_CHANNEL_LABEL, 'qin-chat');
  assert.notEqual(CHAT_CHANNEL_LABEL, 'qin-move');
});

async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

await okAsync('enableChat=false：createOfferCode 只建一条主通道（零回归）', async () => {
  const ice = [];
  const peer = new NetPeer(fakeSession(), { onMessage() {}, onIce: (k) => ice.push(k) });
  await peer.createOfferCode();
  const pc = peer.pc;
  assert.equal(pc.channels.length, 1);
  assert.equal(pc.channels[0].label, 'qin-move');
});

await okAsync('enableChat=true：同一 PC 建两条通道，共用一次 offer', async () => {
  const peer = new NetPeer(fakeSession(), { onMessage() {}, onChatMessage() {}, onIce() {} }, 'qin-move', true);
  const code = await peer.createOfferCode();
  assert.ok(code.startsWith('OFFER:'));
  const pc = peer.pc;
  assert.equal(pc.channels.length, 2);
  assert.deepEqual(pc.channels.map(c => c.label).sort(), ['qin-chat', 'qin-move']);
  assert.equal(pc.channels[0] && pc.channels[1], pc.channels[1]);
});

ok('远端 datachannel 事件：按 label 分投 onMessage / onChatMessage，未知 label 忽略', () => {
  const main = [], chat = [], ice = [];
  const peer = new NetPeer(fakeSession(), {
    onMessage: (t) => main.push(t), onChatMessage: (t) => chat.push(t),
    onIce: (k) => ice.push(k)
  }, 'qin-move', true);
  const pc = peer.ensurePc();
  const chMove = new FakeChannel('qin-move');
  const chChat = new FakeChannel('qin-chat');
  const chJunk = new FakeChannel('qin-unknown');
  pc.fire('datachannel', { channel: chMove });
  pc.fire('datachannel', { channel: chChat });
  pc.fire('datachannel', { channel: chJunk });
  chMove.fire('message', 'MOVE');
  chChat.fire('message', 'CHAT');
  chJunk.fire('message', 'JUNK');
  assert.deepEqual(main, ['MOVE']);
  assert.deepEqual(chat, ['CHAT']);
  assert.deepEqual(ice, []); // 尚未 open
  chMove.open(); chChat.open();
  assert.equal(ice.filter(k => k === 'connected').length, 1, 'chat 通道不重复上报 connected');
});

ok('sendChat / isChatOpen 独立于主通道', () => {
  const peer = new NetPeer(fakeSession(), { onMessage() {}, onChatMessage() {}, onIce() {} }, 'qin-move', true);
  assert.equal(peer.sendChat('x'), false, '未开返回 false');
  const pc = peer.ensurePc();
  const chChat = new FakeChannel('qin-chat');
  pc.fire('datachannel', { channel: chChat });
  assert.equal(peer.isChatOpen, false);
  chChat.open();
  assert.equal(peer.isChatOpen, true);
  assert.equal(peer.isOpen, false, '主通道仍未开');
  assert.equal(peer.sendChat('hello'), true);
  assert.deepEqual(chChat.sent, ['hello']);
});

ok('观战 label 路由：qin-spectator 被接受，qin-move 被忽略', () => {
  const got = [];
  const peer = new NetPeer(fakeSession(), {
    onMessage: (t) => got.push(t), onIce() {}
  }, 'qin-spectator', false);
  const pc = peer.ensurePc();
  pc.fire('datachannel', { channel: new FakeChannel('qin-move') });
  const spectatorChannel = new FakeChannel('qin-spectator');
  pc.fire('datachannel', { channel: spectatorChannel });
  spectatorChannel.fire('message', 'SNAPSHOT');
  assert.deepEqual(got, ['SNAPSHOT'], '观战端必须收 qin-spectator，不能被 qin-move 标签挡掉');
});

await okAsync('观战 offer 建 qin-spectator + qin-chat 两条通道', async () => {
  const peer = new NetPeer(fakeSession(), {
    onMessage() {}, onChatMessage() {}, onIce() {}
  }, 'qin-spectator', true);
  await peer.createOfferCode();
  assert.deepEqual(peer.pc.channels.map(c => c.label).sort(), ['qin-chat', 'qin-spectator']);
});

console.log(`\nDUALCHANNEL: ${pass} passed（异步断言已在本进程内完成）`);
