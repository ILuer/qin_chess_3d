/**
 * check-chat.mjs —— T-IM-A2 聊天纯逻辑 + 加解密门禁（L1）
 *
 * 覆盖：编解码往返 / 坏帧拒绝 / 清洗打码 / 门禁负样本 / 去重存储 /
 *       E2EE 会话往返 / SAS 一致 / 篡改密文拒绝 / MITM 换公钥 SAS 不同。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  encodeChatWire, decodeChatWire, sanitizeChat, canChat, chatDisabledReason,
  ChatStore, CHAT_MAX_TEXT, CHAT_QUICK_PHRASES, CHAT_STORE_LIMIT, CHAT_STORE_KEY
} from '../src/net/chat.ts';
import { establishSession, acceptSession, sealChat, openChat } from '../src/im/chatCrypto.ts';
import { deriveIdentity } from '../src/im/identity.ts';
import { base64UrlToBytes, bytesToBase64Url } from '../src/net/bin.ts';
import { createChatBridge } from '../src/im/chatBridge.ts';
import { createChatMessageView } from '../src/ui/chat/chatMessageView.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

class MemStore {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, v); }
  removeItem(k) { this.m.delete(k); }
}

const uid = 'a'.repeat(32);
const nick = '棋友';

console.log('── T-IM-A2 · 聊天纯逻辑门禁 ──');

ok('chat 帧编码→解码字段全等', () => {
  const w = { v: 1, t: 'chat', from: 'host', uid, nick, seq: 3, gameIndex: 2, ts: 1234, ct: 'AQID' };
  const d = decodeChatWire(encodeChatWire(w));
  assert.deepEqual(d, w);
});

ok('hello / kem / relay 帧往返', () => {
  const hello = { v: 1, t: 'hello', from: 'guest', uid, nick, sp: 'AQ', kp: 'Ag', sig: 'Aw' };
  assert.deepEqual(decodeChatWire(encodeChatWire(hello)), hello);
  for (const t of ['kem', 'relay']) {
    const w = { v: 1, t, from: 'host', ct: 'AQID' };
    assert.deepEqual(decodeChatWire(encodeChatWire(w)), w);
  }
});

ok('坏帧一律 null（非 JSON / 版本错 / 角色错 / 字段缺失 / 未知类型）', () => {
  assert.equal(decodeChatWire('not json'), null);
  assert.equal(decodeChatWire('{}'), null);
  assert.equal(decodeChatWire(JSON.stringify({ v: 2, t: 'chat', from: 'host' })), null);
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'chat', from: 'bot', uid, nick, seq: 1, gameIndex: 1, ts: 1, ct: 'AQ' })), null);
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'chat', from: 'host', uid: 'zzz', nick, seq: 1, gameIndex: 1, ts: 1, ct: 'AQ' })), null);
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'chat', from: 'host', uid, nick, seq: -1, gameIndex: 1, ts: 1, ct: 'AQ' })), null);
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'chat', from: 'host', uid, nick, seq: 1, gameIndex: 1, ts: 1, ct: 'has+illegal' })), null);
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'move', from: 'host' })), null);
});

ok('文本清洗：控制字符剥离 + 空白归一 + blocklist 打码 + 长度上限', () => {
  assert.equal(sanitizeChat('  hello\u0000world  '), 'helloworld');
  assert.equal(sanitizeChat('  hello   world  '), 'hello world');
  assert.equal(sanitizeChat('这里有广告内容'), '这里有**内容');
  assert.equal(sanitizeChat('x'.repeat(1000)).length, CHAT_MAX_TEXT);
  assert.equal(sanitizeChat(123), '');
});

ok('门禁负样本：未连接/停局/未就绪/观战对局中/局间已关', () => {
  const ready = { connected: true, halted: false, ready: true, inInterGame: false };
  assert.equal(canChat('host', ready), true);
  assert.equal(canChat('guest', ready), true);
  assert.equal(canChat('spectator', ready), false, '观战对局中禁言');
  assert.ok(chatDisabledReason('spectator', ready).includes('局间'));
  assert.equal(canChat('spectator', { ...ready, inInterGame: true }), true, '局间可发言');
  assert.equal(canChat('host', { ...ready, connected: false }), false);
  assert.equal(canChat('host', { ...ready, halted: true }), false);
  assert.equal(canChat('host', { ...ready, ready: false }), false);
  assert.ok(chatDisabledReason('host', { ...ready, halted: true }).length > 0);
});

ok('快捷短语为克制的一组非空中文短句', () => {
  assert.ok(CHAT_QUICK_PHRASES.length >= 4 && CHAT_QUICK_PHRASES.length <= 6);
  assert.ok(CHAT_QUICK_PHRASES.every(s => typeof s === 'string' && s.length > 0 && s.length <= 8));
});

const storeKeyA = new Uint8Array(32).fill(11);
const storeKeyB = new Uint8Array(32).fill(22);

ok('ChatStore：加密追加 + 去重 + 环形上限 + 同 key 跨实例保留', () => {
  const s = new MemStore();
  const a = new ChatStore(s, storeKeyA);
  const msg = (seq, text) => ({ from: 'host', uid, uidShort: uid.slice(0, 8), nick, text, seq, gameIndex: 1, ts: seq, mine: false });
  a.add(msg(1, 'a')); a.add(msg(1, 'a')); a.add(msg(2, 'b'));
  assert.equal(a.list().length, 2, '重复 seq 去重');
  const b = new ChatStore(s, storeKeyA);
  assert.equal(b.list().length, 2, '跨实例保留');
  for (let i = 3; i <= CHAT_STORE_LIMIT + 10; i++) b.add(msg(i, 'x'));
  assert.equal(b.list().length, CHAT_STORE_LIMIT, '环形缓冲上限');
  b.clear();
  assert.equal(new ChatStore(s, storeKeyA).list().length, 0);
});

ok('C3 存储加密：无 key 绝不落明文；错 key 解不开；坏 blob 降级为空', () => {
  const s = new MemStore();
  const a = new ChatStore(s, storeKeyA);
  a.add({ from: 'host', uid, uidShort: uid.slice(0, 8), nick, text: '机密内容', seq: 1, gameIndex: 1, ts: 1, mine: false });
  const blob = s.getItem(CHAT_STORE_KEY);
  assert.ok(blob);
  assert.notEqual(blob.includes('机密内容'), true, '明文不落盘');
  assert.notEqual(blob.includes('host'), true, '结构不落盘');
  // 无 key：不落盘（写一条后 blob 不变）
  const nokey = new ChatStore(s);
  nokey.add({ from: 'guest', uid, uidShort: uid.slice(0, 8), nick, text: '再次写入', seq: 2, gameIndex: 1, ts: 2, mine: false });
  assert.equal(s.getItem(CHAT_STORE_KEY), blob, '无 key 不写盘');
  // 错 key 解不开 → 空
  assert.equal(new ChatStore(s, storeKeyB).list().length, 0);
  // 坏 blob → 空
  s.setItem(CHAT_STORE_KEY, '{bad json');
  assert.equal(new ChatStore(s, storeKeyA).list().length, 0);
});

ok('换身份 setStorageKey：先清空内存历史，绝不串到新身份视图', () => {
  const s = new MemStore();
  const uidA = 'a'.repeat(32), uidB = 'b'.repeat(32);
  const store = new ChatStore(s, storeKeyA, uidA);
  store.add({ from: 'host', uid: uidA, uidShort: uidA.slice(0, 8), nick, text: '甲的身份消息', seq: 1, gameIndex: 1, ts: 1, mine: false });
  assert.equal(store.list().length, 1);
  // 换到身份 B（不同 key + 不同 uid）→ 内存必须清空，且读不到 A 的密文
  store.setStorageKey(storeKeyB, uidB);
  assert.equal(store.list().length, 0, '换身份不串历史');
  assert.equal(s.getItem(CHAT_STORE_KEY + ':' + uidA.slice(0, 8)) != null, true, 'A 的历史独立分片保留');
  // 切回 A 能读回自己的历史
  store.setStorageKey(storeKeyA, uidA);
  assert.equal(store.list().length, 1, '切回身份 A 历史仍在');
  assert.equal(store.list()[0].text, '甲的身份消息');
});

ok('回归：跨会话 seq 复用不撞旧去重键（重载后新会话 seq=0 仍可写入）', () => {
  const s = new MemStore();
  const uidA = 'a'.repeat(32);
  const a = new ChatStore(s, storeKeyA, uidA);
  const mk = (seq, ts, text) => ({ from: 'guest', uid, uidShort: uid.slice(0, 8), nick, text, seq, gameIndex: 1, ts, mine: false });
  assert.equal(a.add(mk(0, 1000, '旧会话')), true);
  assert.equal(a.add(mk(0, 1000, '旧会话')), false, '同帧同 ts 仍去重');
  const b = new ChatStore(s, storeKeyA, uidA);   // 模拟刷新：同身份重载加密历史（seen 带旧键）
  assert.equal(b.list().length, 1, '历史已加载');
  assert.equal(b.add(mk(0, 2000, '新会话')), true, '新会话 seq=0 但 ts 不同 → 不得被旧键误杀');
  assert.equal(b.list().length, 2);
});

ok('load() 批量装载只写盘一次（非 O(n²)）', () => {
  const s = new MemStore();
  let writes = 0;
  const counted = { getItem: (k) => s.getItem(k), removeItem: (k) => s.removeItem(k), setItem: (k, v) => { writes++; s.setItem(k, v); } };
  const src = new ChatStore(s, storeKeyA);
  for (let i = 1; i <= 20; i++) src.add({ from: 'host', uid, uidShort: uid.slice(0, 8), nick, text: 'm' + i, seq: i, gameIndex: 1, ts: i, mine: false });
  writes = 0; // 只统计 load 阶段
  const loaded = new ChatStore(counted, storeKeyA);
  assert.equal(loaded.list().length, 20);
  assert.equal(writes, 1, `load 阶段应只写盘 1 次，实际 ${writes}`);
});

console.log('── E2EE 会话门禁 ──');

const kA = deriveIdentity('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
const kB = deriveIdentity('legal winner thank year wave sausage worth useful legal winner thank yellow');

ok('KEM 会话：A 封装 → B 解封 → 同 session key + 同 SAS', () => {
  const est = establishSession(kB.kemPk);
  const acc = acceptSession(est.kemCt, kB.kemSk);
  assert.deepEqual(est.sessionKey, acc.sessionKey);
  assert.equal(est.sas, acc.sas);
  assert.equal(est.sas.length, 19); // 4组4字符 + 3个连字符
  assert.match(est.sas, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
});

ok('MITM：换成攻击者公钥建立会话 → SAS 不同（凭人眼比对可挡）', () => {
  const good = establishSession(kB.kemPk).sas;
  const evil = establishSession(kA.kemPk).sas; // 攻击者用自己的公钥
  assert.notEqual(good, evil);
});

ok('AES-GCM 文本往返 + 篡改密文拒绝', () => {
  const est = establishSession(kB.kemPk);
  const acc = acceptSession(est.kemCt, kB.kemSk);
  const fixedNonce = (len) => new Uint8Array(len).fill(5);
  const ct = sealChat(est.sessionKey, '请指教', fixedNonce);
  assert.equal(openChat(acc.sessionKey, ct), '请指教');
  // 翻转密文正文中的确定性字节（第 13 字节 = 密文首字节，非 padding）→ GCM tag 必失败
  const raw = base64UrlToBytes(ct);
  raw[12] ^= 0xff;
  assert.throws(() => openChat(acc.sessionKey, bytesToBase64Url(raw)));
  // 错 key 解不开
  assert.throws(() => openChat(kA.storageKey, ct));
});

console.log('── T-28 · chatBridge 胶水行为门禁（正样本 / 注入式负样本） ──');

const t28Uid = 'b'.repeat(32);
const t28Msg = (over = {}) => ({
  from: 'guest', uid: t28Uid, uidShort: t28Uid.slice(0, 8),
  nick: '棋友乙', text: '好棋', seq: 7, gameIndex: 3, ts: 4242, mine: false,
  ...over
});

/** 构造可录制、可注入的 chatBridge deps（不碰入口文件 / 不碰 DOM） */
function t28Harness(over = {}) {
  const rec = {
    mainWires: [], spWires: [], otherSpWires: [],
    messages: [], danmaku: [], gameoverLines: [], notices: [], sas: [], toasts: [],
    relayPayloads: [], onWireTexts: [], gates: [], voiceGates: [],
    refreshes: 0, persists: 0, kicks: 0
  };
  const mkSession = (tag, msgOut) => ({
    isReady: true,
    sasCode: tag + '-SAS',
    kick: () => {
      rec.kicks++;
      return {
        wires: [tag + ':hello'], messages: [],
        events: [
          { kind: 'ready', text: tag + ' ready', sas: tag + '-SAS', trusted: false },
          { kind: 'notice', text: tag + ' kick notice' }
        ]
      };
    },
    onWire: (text) => {
      rec.onWireTexts.push(text);
      return {
        wires: [tag + ':ack'], messages: [msgOut ?? t28Msg()],
        events: [
          { kind: 'ready', text: tag + ' ready', sas: tag + '-SAS', trusted: false },
          { kind: 'notice', text: tag + ' notice' }
        ]
      };
    },
    send: (raw, gate) => {
      rec.gates.push(gate);
      return { wires: [tag + ':send:' + raw], messages: [t28Msg({ text: raw, mine: true })], events: [] };
    },
    sendVoice: (pcm, durMs, gate) => {
      rec.voiceGates.push(gate);
      return {
        wires: [tag + ':voice:' + durMs],
        messages: [t28Msg({ text: '', voiceMs: durMs, mine: true })],
        events: []
      };
    },
    relayChat: (m) => { rec.relayPayloads.push([tag, m]); return tag + ':relay:' + m.text; },
    confirmTrust: () => ({ kind: 'notice', text: '已标记核验' })
  });
  const mainSession = mkSession('main', over.mainOut);
  const spSession = mkSession('sp', over.spOut);
  const otherSpSession = mkSession('other', over.otherOut);
  if (over.spRelayChat) spSession.relayChat = over.spRelayChat;
  const sp = { ready: true, peer: { isOpen: true, sendChat: (w) => rec.spWires.push(w) }, chatSession: spSession };
  const otherSp = { ready: true, peer: { isOpen: true, sendChat: (w) => rec.otherSpWires.push(w) }, chatSession: otherSpSession };
  const net = {
    modeRole: 'host',
    peer: { isOpen: true, sendChat: (w) => rec.mainWires.push(w) },
    ready: true, halted: false,
    matchSession: { gameIndex: 3 }, gameRecorded: true,
    spectators: [sp, otherSp],
    ...(over.net || {})
  };
  // A6：identity/chatSession 归 ImRuntime 所有；chatBridge 只经 getIm() 视图读取
  const im = {
    identity: { uid: 'host' },
    chatSession: mainSession,
    canSpeak: () => (over.gameOver !== undefined ? over.gameOver : true),
    sendWires: (wires) => { for (const w of wires) rec.mainWires.push(w); return { sent: wires.length, failed: 0 }; },
    ...(over.im || {})
  };
  const hud = {
    appendChatNotice: (t) => rec.notices.push(t),
    appendChatMessage: (m) => rec.messages.push(m),
    pushDanmaku: (m) => rec.danmaku.push(m),
    appendGameoverChatLine: (l) => rec.gameoverLines.push(l),
    setChatSas: (s, t) => rec.sas.push([s, t]),
    showToast: (t, k, d) => rec.toasts.push([t, k, d])
  };
  const deps = {
    getNet: () => net,
    getIm: () => im,
    getGameOver: () => (over.gameOver !== undefined ? over.gameOver : true),
    getHud: () => (over.hud || hud),
    refreshChatGate: over.refreshChatGate || (() => { rec.refreshes++; }),
    persistTrustedUids: over.persistTrustedUids || (() => { rec.persists++; })
  };
  return { rec, net, im, hud, deps, sp, otherSp, mainSession, spSession, bridge: createChatBridge(deps) };
}

function t28Reset(rec) {
  for (const k of Object.keys(rec)) {
    if (Array.isArray(rec[k])) rec[k].length = 0;
    else if (typeof rec[k] === 'number') rec[k] = 0;
  }
}

/**
 * 同一判据函数：正样本喂好 deps 应全项通过；注入式负样本喂坏 deps / 坏策略必须报警。
 * 覆盖：gateCtx().inInterGame 终局+记账条件、fanoutToSpectators 跳过非 host 与 voiceMs、
 *       relaySpectatorMessage 的 D-IM3 禁言兜底、lineFor 语音文案、onWire 派发并 flush wires。
 */
function assertBridgeContract(h, expectInterGame = true) {
  const { rec, deps, net, im, sp } = h;
  const wrap = (patch) => createChatBridge({ ...deps, ...patch });
  const bridge = createChatBridge(deps);
  const host = wrap({ getNet: () => ({ ...net, modeRole: 'host' }) });
  const guest = wrap({ getNet: () => ({ ...net, modeRole: 'guest' }) });
  t28Reset(rec);

  // ① gateCtx().inInterGame：仅「有 matchSession + 已终局 + 已记账」同时成立才开
  assert.equal(bridge.gateCtx().inInterGame, expectInterGame, 'gateCtx 终局+记账条件');
  assert.equal(wrap({ getNet: () => ({ ...net, matchSession: null }) }).gateCtx().inInterGame, false, '无 matchSession 不可开');
  assert.equal(wrap({ getIm: () => ({ ...im, canSpeak: () => false }) }).gateCtx().inInterGame, false, 'canSpeak=false 不可开');
  assert.equal(wrap({ getIm: () => ({ ...im, canSpeak: () => false }) }).gateCtx().inInterGame, false, '未终局不可开');
  assert.equal(
    wrap({ getNet: () => ({ ...net, matchSession: {} }), getIm: () => ({ ...im, canSpeak: () => true }) })
      .gateCtx().inInterGame, true, '有会话且 canSpeak 通过必须开'
  );

  // ② fanoutToSpectators：host 且非语音才中转；relay 载荷不携带 voiceMs
  host.fanoutToSpectators(t28Msg());
  assert.equal(rec.spWires.length, 1, 'host 文本扇出到观众');
  assert.equal(rec.otherSpWires.length, 1);
  assert.ok(rec.relayPayloads.some(([tag, m]) => tag === 'sp' && !('voiceMs' in m)), 'relay 载荷不含 voiceMs');
  t28Reset(rec);
  host.fanoutToSpectators(t28Msg({ voiceMs: 1500 }));
  assert.equal(rec.spWires.length + rec.otherSpWires.length, 0, 'voiceMs 必须跳过');
  guest.fanoutToSpectators(t28Msg());
  assert.equal(rec.spWires.length + rec.otherSpWires.length, 0, '非 host 必须跳过');
  t28Reset(rec);

  // ③ relaySpectatorMessage：D-IM3 上行扇出兜底（对局中禁言）
  wrap({ getIm: () => ({ ...im, canSpeak: () => false }) }).relaySpectatorMessage(t28Msg(), sp);
  assert.equal(rec.messages.length + rec.mainWires.length + rec.otherSpWires.length, 0, '对局中观众禁言兜底');
  host.relaySpectatorMessage(t28Msg({ nick: '观众甲', text: '局间话' }), sp);
  if (expectInterGame) {
    assert.equal(rec.messages.length, 1, '局间放行：本地展示');
    assert.equal(rec.gameoverLines.length, 1, '终局内嵌行');
    assert.match(rec.gameoverLines[0], /^观众甲（观战）：局间话$/);
    assert.equal(rec.mainWires.length, 1, '回送 guest');
    assert.equal(rec.otherSpWires.length, 1, '扇出其余观众');
    assert.equal(rec.spWires.length, 0, '不回送来源观众');
  } else {
    assert.equal(rec.messages.length, 0, '未终局观众上行仍被拦截');
    assert.equal(rec.mainWires.length + rec.otherSpWires.length, 0);
  }
  t28Reset(rec);
  guest.relaySpectatorMessage(t28Msg(), sp);
  assert.equal(rec.messages.length + rec.mainWires.length + rec.otherSpWires.length, 0, '非 host 不中转观众消息');
  t28Reset(rec);

  // ④ lineFor：语音与文本历史行文案
  assert.equal(bridge.lineFor(t28Msg({ nick: '棋友乙', voiceMs: 1500 })), '棋友乙：[语音 1.5 秒]');
  assert.equal(bridge.lineFor(t28Msg({ nick: '我', voiceMs: 2500, mine: true })), '我（我）：[语音 2.5 秒]');
  assert.equal(bridge.lineFor(t28Msg({ nick: '棋友乙', text: '好棋' })), '棋友乙：好棋');

  // ⑤ onWire：事件 + 消息派发 + flush wires + refreshChatGate
  host.onWire('wire-frame');
  assert.equal(rec.onWireTexts[0], 'wire-frame');
  assert.equal(rec.messages.length, 1, '消息上 HUD');
  assert.equal(rec.danmaku.length, 1, '弹幕上 HUD');
  assert.equal(rec.gameoverLines.length, expectInterGame ? 1 : 0, '终局内嵌行随 gameOver 开关');
  assert.ok(rec.notices.includes('main notice'), 'notice 事件入消息流');
  assert.deepEqual(rec.sas[0], ['main-SAS', false], 'SAS 事件设卡片');
  assert.equal(rec.mainWires[0], 'main:ack', '握手回帧原路 flush');
  assert.equal(rec.spWires.length, 1, 'host 扇出观众');
  assert.equal(rec.refreshes, 1, 'refreshChatGate 被调用');
}

ok('T-28 正样本 1 · 全项契约通过（终局+已记账 / host 扇出 / D-IM3 / 语音文案 / onWire）', () => {
  assertBridgeContract(t28Harness());
});

ok('T-28 正样本 2 · 未终局变体：gateCtx 关窗且观众上行仍被 D-IM3 拦截', () => {
  assertBridgeContract(t28Harness({ gameOver: false }), false);
});

ok('T-28 正样本 3 · guest 变体：非 host 跳过扇出，其余判据不误报', () => {
  assertBridgeContract(t28Harness({ net: { modeRole: 'guest' } }));
});

ok('T-28 正样本 4 · getter 跟随可变局部（无构造快照）：换 hud / gameOver / net 后契约仍成立', () => {
  const h = t28Harness();
  let liveHud = h.hud;
  let liveOver = true;
  let liveNet = h.net;
  let liveIm = h.im;
  const deps = {
    getNet: () => liveNet,
    getIm: () => ({ ...liveIm, canSpeak: () => liveOver }),
    getGameOver: () => liveOver,
    getHud: () => liveHud,
    refreshChatGate: () => { h.rec.refreshes++; },
    persistTrustedUids: () => { h.rec.persists++; }
  };
  const bridge = createChatBridge(deps);
  liveHud = { ...h.hud, appendChatNotice: (t) => h.rec.notices.push('LIVE:' + t) };
  liveOver = false;
  liveNet = { ...h.net, modeRole: 'guest', gameRecorded: false };
  assert.equal(bridge.chatGateCtx().inInterGame, false, '跟随新 canSpeak（游戏侧注入）');
  t28Reset(h.rec);
  bridge.handleChatEvents({ wires: [], messages: [], events: [{ kind: 'notice', text: '切换后' }] });
  assert.deepEqual(h.rec.notices, ['LIVE:切换后'], '跟随新 hud，不写构造时快照');
  // 恢复连续状态后同一判据函数仍通过
  liveHud = h.hud;
  liveOver = true;
  liveNet = h.net;
  assertBridgeContract({ ...h, deps });
});

ok('T-28 正样本 5 · driveChatHandshake 幂等重发 / netSendChat / netSendVoice / netConfirmChatTrust', () => {
  const h = t28Harness();
  Object.defineProperty(h.mainSession, 'isReady', { get: () => false, configurable: true });
  Object.defineProperty(h.spSession, 'isReady', { get: () => false, configurable: true });
  h.bridge.driveChatHandshake();
  h.bridge.driveChatHandshake();
  assert.equal(h.rec.kicks, 4, '主会话与观众会话各 kick 两次');
  assert.deepEqual(h.rec.mainWires, ['main:hello', 'main:hello'], '缓存握手帧原样重发');
  assert.deepEqual(h.rec.spWires, ['sp:hello', 'sp:hello'], '观众握手帧原样重发');
  assert.ok(h.rec.notices.includes('sp kick notice') && !h.rec.notices.includes('sp ready'), '观众仅派发非 ready 事件');
  // 恢复会话 ready 后再验发送链路
  Object.defineProperty(h.mainSession, 'isReady', { value: true, configurable: true });
  Object.defineProperty(h.spSession, 'isReady', { value: true, configurable: true });
  t28Reset(h.rec);
  h.bridge.netSendChat('好棋');
  assert.equal(h.rec.gates[0].inInterGame, true, 'send 收到 gateCtx');
  assert.equal(h.rec.mainWires[0], 'main:send:好棋');
  assert.equal(h.rec.spWires.length, 1, '文本发送扇出观众');
  assert.equal(h.rec.gameoverLines[0], '棋友乙（我）：好棋');
  t28Reset(h.rec);
  h.mainSession.sendVoice = () => ({
    wires: [], messages: [t28Msg({ text: '', voiceMs: 1500, mine: true })],
    events: [{ kind: 'notice', text: '当前不允许发言' }]
  });
  h.bridge.netSendVoice(new Uint8Array(4), 1500);
  assert.deepEqual(h.rec.toasts[0], ['当前不允许发言', 'warn', 2.6], '零 wire 时 notice 以 warn toast 提示');
  assert.equal(h.rec.gameoverLines[0], '棋友乙（我）：[语音 1.5 秒]');
  assert.equal(h.rec.spWires.length + h.rec.otherSpWires.length, 0, '语音不向观众扇出');
  t28Reset(h.rec);
  h.bridge.netConfirmChatTrust();
  assert.equal(h.rec.persists, 1, 'confirmTrust 落盘');
  assert.deepEqual(h.rec.sas[0], ['main-SAS', true], '徽章更新为已核验');
  assert.equal(h.rec.refreshes, 1, 'refreshChatGate 被调用');
});

// 注入式负样本：把坏 deps / 坏策略喂给同一个 assertBridgeContract，证明判据会报警
ok('T-28 注入式负样本 1 · 坏 getGameOver（恒 true）被 gateCtx 判据拒绝', () => {
  assert.throws(() => assertBridgeContract(t28Harness({ gameOver: false })), /gateCtx 终局\+记账条件/);
});

ok('T-28 注入式负样本 2 · 坏 canSpeak 策略（游戏侧恒 false）被 gateCtx 判据拒绝', () => {
  assert.throws(
    () => assertBridgeContract(t28Harness({ im: { canSpeak: () => false } })),
    /gateCtx 终局\+记账条件/
  );
});

ok('T-28 注入式负样本 3 · 坏 relayChat 策略（返回 null）被扇出判据拒绝', () => {
  assert.throws(
    () => assertBridgeContract(t28Harness({ spRelayChat: () => null })),
    /host 文本扇出到观众/
  );
});

ok('T-28 注入式负样本 4 · 坏 getHud / refreshChatGate deps 被派发判据拒绝', () => {
  const h = t28Harness();
  const brokenHud = { ...h.hud, appendChatMessage: () => {} };
  assert.throws(() => assertBridgeContract(t28Harness({ hud: brokenHud })), /局间放行：本地展示|消息上 HUD/);
  assert.throws(
    () => assertBridgeContract(t28Harness({ refreshChatGate: () => {} })),
    /refreshChatGate 被调用/
  );
});

console.log('── T-36 · chatMessageView 渲染行为门禁（正样本 / 注入式负样本） ──');

/** 极简 DOM 桩：仅实现渲染组件使用的 API，纯 textContent 不解析 HTML，零浏览器/零网络。 */
class T36El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this._textContent = '';
    this.disabled = false;
    this.type = '';
    this.scrolledIntoView = null;
    this.style = {};
    this.attrs = {};
    this.namespaceURI = null;
    const self = this;
    this.classList = {
      add: (...cs) => { for (const c of cs) self._classes.add(c); },
      remove: (...cs) => { for (const c of cs) self._classes.delete(c); },
      contains: (c) => self._classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !self._classes.has(c) : !!force;
        if (on) self._classes.add(c); else self._classes.delete(c);
        return on;
      }
    };
  }
  get className() { return Array.from(this._classes).join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get textContent() { return this._textContent; }
  set textContent(v) { this._textContent = String(v); this.children = []; }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] || null; }
  get isConnected() { return this.parentNode !== null; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = v; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  appendChild(c) { c.parentNode = this; this.children.push(c); this.scrollHeight = this.children.length * 10; return c; }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.children.indexOf(this);
    if (i >= 0) this.parentNode.children.splice(i, 1);
    this.parentNode = null;
  }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  dispatch(t, ev = {}) { for (const fn of this.listeners[t] || []) fn(ev); }
  click() { this.dispatch('click', { stopPropagation() {} }); }
  scrollIntoView(opts) { this.scrolledIntoView = opts; }
  matches(sel) {
    const parts = sel.split('.');
    const tag = parts.shift();
    if (tag && tag.toUpperCase() !== this.tagName) return false;
    return parts.every(c => this._classes.has(c));
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (el) => {
      for (const c of el.children) { if (c.matches(sel)) out.push(c); walk(c); }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const t36Doc = { createElement: (tag) => new T36El(tag) };
function t36WithDom(fn) {
  const prev = globalThis.document;
  globalThis.document = t36Doc;
  try { return fn(); } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

/** 可录制、可注入坏 deps 的 harness；DOM 与可变局部按 getter 实时读取。 */
function t36Harness(over = {}) {
  const imChatList = new T36El('div');
  const gameoverChatLog = new T36El('div');
  const empty = new T36El('div');
  empty.className = 'im-chat-empty';
  imChatList.appendChild(empty);
  let liveImChatList = imChatList;
  let liveGameoverChatLog = gameoverChatLog;
  const rec = {
    plays: [], dockShows: [], badgeRefreshes: 0, unread: 0,
    seatMap: { host: 'red', guest: 'black', spectator: 'spectator' },
    voiceMsgs: new Map()
  };
  const base = {
    getImChatList: () => liveImChatList,
    getGameoverChatLog: () => liveGameoverChatLog,
    getImSeatMap: () => rec.seatMap,
    getVoiceMsgs: () => rec.voiceMsgs,
    voiceKeyOf: (m) => `${m.uidShort || ''}:${typeof m.seq === 'number' ? m.seq : ''}`,
    playVoice: (m) => { rec.plays.push(m); },
    refreshChatBadge: () => { rec.badgeRefreshes++; },
    showDock: (show) => { rec.dockShows.push(show); },
    incUnread: () => { rec.unread++; },
    clearUnread: () => { rec.unread = 0; }
  };
  const deps = { ...base, ...(over.deps || {}) };
  return {
    rec, deps, imChatList, gameoverChatLog,
    view: createChatMessageView(deps),
    setImChatList: (v) => { liveImChatList = v; },
    setGameoverChatLog: (v) => { liveGameoverChatLog = v; }
  };
}

const t36RowsOf = (el) => el.querySelectorAll('.im-chat-row');

/**
 * 同一判据函数：正样本喂好 deps 全项通过；注入式负样本喂坏 deps / 坏策略必须报警。
 * 覆盖：空态移除、class/seat 映射、dataset、纯 textContent、点击高亮复用、
 *       语音标签/按钮/缓存/自动播放、高亮 seq+uid 与 uid 回退、未读与 badge、
 *       notice / 终局内嵌行、getter 跟随可变局部。
 */
function assertChatMessageViewContract(h) {
  const { view, rec, imChatList, gameoverChatLog } = h;
  const inject = '<img src=x onerror=alert(1)>好棋';
  const hostMsg = { from: 'host', uidShort: 'aaaa1111', nick: '棋友甲', text: inject, seq: 3, mine: false };
  view.appendChatMessage(hostMsg);
  assert.equal(imChatList.querySelectorAll('.im-chat-empty').length, 0, 'T-36 空态 .im-chat-empty 必须被移除');
  let rows = t36RowsOf(imChatList);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].className, 'im-chat-row seat-red', 'T-36 消息行 class 与 seat 映射');
  assert.equal(rows[0].dataset.seq, '3', 'T-36 dataset.seq/uid');
  assert.equal(rows[0].dataset.uid, 'aaaa1111', 'T-36 dataset.seq/uid');
  assert.equal(rows[0].querySelector('.im-chat-head').textContent, '棋友甲 · #aaaa1111 · 红方');
  const body = rows[0].querySelector('.im-chat-text');
  assert.equal(body.textContent, inject, 'T-36 纯 textContent 不得解析 HTML');
  assert.equal(body.children.length, 0, 'T-36 纯 textContent 不得解析 HTML');
  assert.equal(imChatList.scrollTop, imChatList.scrollHeight, 'T-36 消息列表 scrollTop 滚到底');
  assert.equal(rec.unread, 1, 'T-36 未读计数与 badge 刷新');
  assert.equal(rec.badgeRefreshes, 1, 'T-36 未读计数与 badge 刷新');

  const mineMsg = { from: 'guest', uidShort: 'bbbb2222', nick: '我', text: '已走', seq: 4, mine: true };
  view.appendChatMessage(mineMsg);
  const specMsg = { from: 'bot', uidShort: 'cccc3333', nick: '路人', text: '围观', seq: 5 };
  view.appendChatMessage(specMsg);
  rows = t36RowsOf(imChatList);
  assert.equal(rows[1].className, 'im-chat-row seat-black is-mine', 'T-36 消息行 class 与 seat 映射');
  assert.equal(rows[1].querySelector('.im-chat-head').textContent, '我 · #bbbb2222 · 黑方 · 我');
  assert.equal(rows[2].className, 'im-chat-row seat-spectator', 'T-36 未知 from 回退观战席位');
  assert.equal(rows[2].querySelector('.im-chat-head').textContent, '路人 · #cccc3333 · 观战');
  assert.equal(rec.unread, 3, 'T-36 未读计数与 badge 刷新');
  assert.equal(rec.badgeRefreshes, 3, 'T-36 未读计数与 badge 刷新');

  rows[0].click();
  assert.equal(rows[0].classList.contains('is-highlight'), true, 'T-36 点击高亮复用');
  rows[1].click();
  assert.equal(rows[0].classList.contains('is-highlight'), false, 'T-36 点击高亮复用');
  assert.equal(rows[1].classList.contains('is-highlight'), true, 'T-36 点击高亮复用');

  const voiceMsg = { from: 'guest', uidShort: 'bbbb2222', nick: '棋友乙', text: '', seq: 9, voiceMs: 1500, voiceData: 'AQID' };
  view.appendChatMessage(voiceMsg);
  rows = t36RowsOf(imChatList);
  assert.ok(rows[3].className.includes('is-voice'), 'T-36 语音标签/按钮/缓存/自动播放');
  assert.ok(rows[3].querySelector('.im-chat-text').className.includes('is-voice'));
  assert.equal(rows[3].querySelector('.im-voice-label').textContent, '语音 1.5s', 'T-36 语音标签/按钮/缓存/自动播放');
  const play = rows[3].querySelector('.voice-play-btn');
  assert.equal(play.textContent, '播放', 'T-36 语音标签/按钮/缓存/自动播放');
  assert.equal(play.type, 'button', 'T-36 语音标签/按钮/缓存/自动播放');
  assert.equal(play.disabled, false, 'T-36 语音标签/按钮/缓存/自动播放');
  assert.equal(rec.voiceMsgs.get('bbbb2222:9'), voiceMsg, 'T-36 语音标签/按钮/缓存/自动播放');
  assert.deepEqual(rec.plays, [voiceMsg], 'T-36 语音标签/按钮/缓存/自动播放');
  play.click();
  assert.equal(rec.plays.length, 2, 'T-36 语音标签/按钮/缓存/自动播放');
  assert.equal(rows[1].classList.contains('is-highlight'), true, 'T-36 播放按钮点击不冒泡触发行高亮');

  const noDataVoice = { from: 'host', uidShort: 'aaaa1111', nick: '棋友甲', text: '', seq: 10, voiceMs: 2000 };
  view.appendChatMessage(noDataVoice);
  rows = t36RowsOf(imChatList);
  assert.equal(rows[4].querySelector('.im-voice-label').textContent, '语音 2.0s（仅保留记录）', 'T-36 语音标签/按钮/缓存/自动播放');
  assert.equal(rows[4].querySelector('.voice-play-btn').disabled, true, 'T-36 语音标签/按钮/缓存/自动播放');
  assert.equal(rec.plays.length, 2, 'T-36 无 voiceData 不自动播放');
  assert.equal(rec.voiceMsgs.has('aaaa1111:10'), false, 'T-36 无 voiceData 不写语音缓存');
  assert.equal(rec.unread, 5, 'T-36 未读计数与 badge 刷新');
  assert.equal(rec.badgeRefreshes, 5, 'T-36 未读计数与 badge 刷新');

  view.highlightChatRecord('aaaa1111', 3);
  rows = t36RowsOf(imChatList);
  assert.equal(rows[0].classList.contains('is-highlight'), true, 'T-36 高亮按 seq+uid 定位');
  assert.equal(rows[1].classList.contains('is-highlight'), false, 'T-36 高亮按 seq+uid 定位');
  assert.deepEqual(rows[0].scrolledIntoView, { block: 'nearest' }, 'T-36 高亮按 seq+uid 定位');
  assert.deepEqual(rec.dockShows, [true], 'T-36 高亮打开 dock 并清零未读');
  assert.equal(rec.unread, 0, 'T-36 高亮打开 dock 并清零未读');
  assert.equal(rec.badgeRefreshes, 6, 'T-36 未读计数与 badge 刷新');

  view.highlightChatRecord('bbbb2222', 999);
  rows = t36RowsOf(imChatList);
  assert.equal(rows[3].classList.contains('is-highlight'), true, 'T-36 高亮回退到 uid 反向查找');
  assert.equal(rows[1].classList.contains('is-highlight'), false, 'T-36 高亮回退到 uid 反向查找');
  assert.equal(rec.dockShows.length, 2, 'T-36 高亮打开 dock 并清零未读');
  assert.equal(rec.badgeRefreshes, 7, 'T-36 未读计数与 badge 刷新');

  const notice = '<b>系统</b> · 门禁拒绝';
  view.appendChatNotice(notice);
  const notices = imChatList.querySelectorAll('.im-chat-notice');
  assert.equal(notices.length, 1, 'T-36 系统提示 .im-chat-notice 与 scrollTop');
  assert.equal(notices[0].textContent, notice, 'T-36 系统提示 .im-chat-notice 与 scrollTop');
  assert.equal(notices[0].children.length, 0, 'T-36 纯 textContent 不得解析 HTML');
  assert.equal(imChatList.scrollTop, imChatList.scrollHeight, 'T-36 系统提示 .im-chat-notice 与 scrollTop');
  assert.equal(rec.unread, 0, 'T-36 notice 不增未读');

  const line = '棋友乙（观战）：局间话';
  view.appendGameoverChatLine(line);
  const glines = gameoverChatLog.querySelectorAll('.im-chat-notice');
  assert.equal(glines.length, 1, 'T-36 终局内嵌 .im-chat-notice 与 scrollTop');
  assert.equal(glines[0].textContent, line, 'T-36 终局内嵌 .im-chat-notice 与 scrollTop');
  assert.equal(gameoverChatLog.scrollTop, gameoverChatLog.scrollHeight, 'T-36 终局内嵌 .im-chat-notice 与 scrollTop');

  // getter 跟随可变局部：替换 DOM 容器后所有渲染写入新容器，旧容器不被写入
  const liveIm = new T36El('div');
  const liveLog = new T36El('div');
  h.setImChatList(liveIm);
  h.setGameoverChatLog(liveLog);
  view.appendChatMessage({ from: 'host', uidShort: 'dddd4444', nick: '新局', text: '切换后', seq: 11 });
  view.appendChatNotice('切换后提示');
  view.appendGameoverChatLine('切换后终局');
  assert.equal(t36RowsOf(imChatList).length, 5, 'T-36 deps getter 跟随可变局部（无构造快照）');
  assert.equal(gameoverChatLog.querySelectorAll('.im-chat-notice').length, 1, 'T-36 deps getter 跟随可变局部（无构造快照）');
  assert.equal(t36RowsOf(liveIm).length, 1, 'T-36 deps getter 跟随可变局部（无构造快照）');
  assert.equal(t36RowsOf(liveIm)[0].querySelector('.im-chat-text').textContent, '切换后', 'T-36 deps getter 跟随可变局部（无构造快照）');
  assert.equal(liveIm.querySelectorAll('.im-chat-notice').length, 1, 'T-36 deps getter 跟随可变局部（无构造快照）');
  assert.equal(liveLog.querySelectorAll('.im-chat-notice')[0].textContent, '切换后终局', 'T-36 deps getter 跟随可变局部（无构造快照）');
  view.highlightChatRecord('dddd4444', 11);
  assert.equal(t36RowsOf(liveIm)[0].classList.contains('is-highlight'), true, 'T-36 deps getter 跟随可变局部（无构造快照）');
}

ok('T-36 正样本 1 · 全项契约通过（席位/纯文本/空态/语音/高亮/未读/notice/终局/getter）', () => {
  t36WithDom(() => assertChatMessageViewContract(t36Harness()));
});

ok('T-36 正样本 2 · 空列表与空终局日志降级为无副作用 no-op', () => {
  t36WithDom(() => {
    const empty = t36Harness();
    empty.setImChatList(null);
    empty.setGameoverChatLog(null);
    empty.view.appendChatMessage({ from: 'host', uidShort: 'aaaa1111', nick: '甲', text: 'hi', seq: 1 });
    empty.view.highlightChatRecord('aaaa1111', 1);
    empty.view.appendChatNotice('提示');
    empty.view.appendGameoverChatLine('终局');
    assert.equal(empty.rec.unread, 0);
    assert.equal(empty.rec.badgeRefreshes, 0);
    assert.equal(empty.rec.dockShows.length, 0);
    assert.equal(empty.rec.plays.length, 0);
  });
});

ok('T-36 正样本 3 · seq 命中但 uid 不符 / seq=null 均回退 uid 反向查找', () => {
  t36WithDom(() => {
    const h = t36Harness();
    const msg = (seq, uidShort) => ({ from: 'guest', uidShort, nick: '乙', text: 't' + seq, seq });
    for (const [seq, uid] of [[1, 'u1'], [2, 'u2'], [3, 'u1']]) h.view.appendChatMessage(msg(seq, uid));
    const rows = t36RowsOf(h.imChatList);
    h.view.highlightChatRecord('u1', 3);
    assert.equal(rows[2].classList.contains('is-highlight'), true, 'seq+uid 精确命中');
    h.view.highlightChatRecord('u1', 999);
    assert.equal(rows[2].classList.contains('is-highlight'), true, 'seq 未命中回退最新同 uid');
    h.view.highlightChatRecord('u2', null);
    assert.equal(rows[1].classList.contains('is-highlight'), true, 'seq=null 回退同 uid');
    h.view.highlightChatRecord('unknown', null);
    assert.equal(rows.some(r => r.classList.contains('is-highlight')), false, '无匹配不高亮但照常 showDock/清未读');
    assert.equal(h.rec.dockShows.length, 4);
    assert.equal(h.rec.unread, 0);
  });
});

ok('T-36 正样本 4 · 自己语音不自动播放，但保留按钮/缓存与点击播放', () => {
  t36WithDom(() => {
    const h = t36Harness();
    const m = { from: 'host', uidShort: 'aaaa1111', nick: '我', text: '', seq: 8, voiceMs: 2500, voiceData: 'AQID', mine: true };
    h.view.appendChatMessage(m);
    assert.equal(h.rec.plays.length, 0, '自己的语音不自动播放');
    assert.equal(h.rec.voiceMsgs.get('aaaa1111:8'), m);
    const row = t36RowsOf(h.imChatList)[0];
    assert.equal(row.className.includes('is-mine') && row.className.includes('is-voice'), true);
    assert.equal(row.querySelector('.im-voice-label').textContent, '语音 2.5s');
    row.querySelector('.voice-play-btn').click();
    assert.deepEqual(h.rec.plays, [m], '点播放按钮仍可重播');
  });
});

ok('T-36 正样本 5 · 席位表替换后按新映射渲染（getter 不快照）', () => {
  t36WithDom(() => {
    const h = t36Harness();
    h.view.appendChatMessage({ from: 'host', uidShort: 'u1', nick: '甲', text: 'a', seq: 1 });
    assert.equal(t36RowsOf(h.imChatList)[0].className, 'im-chat-row seat-red');
    h.rec.seatMap = { host: 'black', guest: 'red', spectator: 'spectator' };
    h.view.appendChatMessage({ from: 'host', uidShort: 'u1', nick: '甲', text: 'b', seq: 2 });
    assert.equal(t36RowsOf(h.imChatList)[1].className, 'im-chat-row seat-black', '跟随新席位表');
    const custom = t36Harness({ deps: { getVoiceMsgs: () => new Map() } });
    custom.view.appendChatMessage({ from: 'guest', uidShort: 'u2', nick: '乙', text: '', seq: 3, voiceMs: 1000, voiceData: 'AQ' });
    assert.equal(custom.rec.voiceMsgs.size, 0, '注入的 getVoiceMsgs 生效');
  });
});

ok('T-36 正样本 6 · 高亮清零未读并刷新 badge，notice/终局行不触碰未读与 dock', () => {
  t36WithDom(() => {
    const h = t36Harness();
    h.view.appendChatMessage({ from: 'host', uidShort: 'u1', nick: '甲', text: 'a', seq: 1 });
    h.view.appendChatNotice('系统提示');
    h.view.appendGameoverChatLine('终局行');
    assert.equal(h.rec.unread, 1, '仅消息增未读');
    assert.equal(h.rec.badgeRefreshes, 1, '仅消息刷 badge');
    assert.equal(h.rec.dockShows.length, 0, 'notice/终局行不开 dock');
    h.view.highlightChatRecord('u1', 1);
    assert.equal(h.rec.unread, 0);
    assert.equal(h.rec.badgeRefreshes, 2);
    assert.deepEqual(h.rec.dockShows, [true]);
  });
});

// 注入式负样本：坏 deps / 坏策略注入同一个 assertChatMessageViewContract，证明判据会报警
ok('T-36 注入式负样本 1 · 坏 getImSeatMap（恒空映射）被 seat 映射判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { getImSeatMap: () => ({}) } }))),
    /T-36 消息行 class 与 seat 映射/
  );
});

ok('T-36 注入式负样本 2 · 坏 incUnread / refreshChatBadge 被未读判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { incUnread: () => {} } }))),
    /T-36 未读计数与 badge 刷新/
  );
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { refreshChatBadge: () => {} } }))),
    /T-36 未读计数与 badge 刷新/
  );
});

ok('T-36 注入式负样本 3 · 坏 playVoice / voiceKeyOf 策略被语音判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { playVoice: () => {} } }))),
    /T-36 语音标签\/按钮\/缓存\/自动播放/
  );
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { voiceKeyOf: () => 'bad-key' } }))),
    /T-36 语音标签\/按钮\/缓存\/自动播放/
  );
});

ok('T-36 注入式负样本 4 · 坏 clearUnread / showDock 被高亮判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { showDock: () => {} } }))),
    /T-36 高亮打开 dock 并清零未读/
  );
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { clearUnread: () => {} } }))),
    /T-36 高亮打开 dock 并清零未读/
  );
});

ok('T-36 注入式负样本 5 · 坏 getImChatList（恒 null）被空态与列表判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatMessageViewContract(t36Harness({ deps: { getImChatList: () => null } }))),
    /T-36 空态 \.im-chat-empty 必须被移除/
  );
});

console.log('── T-37 · chatControls 聊天控件行为门禁（正样本 / 注入式负样本） ──');

const { createChatControls } = await import('../src/ui/chat/chatControls.ts');

/** 可录制、可注入坏 deps 的 harness；DOM 与状态按 getter 实时读取（复用 T-36 极简 DOM 桩）。 */
function t37Harness(over = {}) {
  const imChatSas = new T36El('div');
  const sasCode = new T36El('div'); sasCode.className = 'im-sas-code';
  const sasNote = new T36El('div'); sasNote.className = 'im-sas-note';
  const sasLabel = new T36El('div'); sasLabel.className = 'im-sas-label';
  imChatSas.appendChild(sasCode);
  imChatSas.appendChild(sasNote);
  imChatSas.appendChild(sasLabel);
  const imChatSasConfirm = new T36El('button');
  const imChatInput = new T36El('input');
  const imChatSend = new T36El('button');
  const imChatMic = new T36El('button');
  const imChatReason = new T36El('div');
  const quickSayMic = new T36El('button');
  const state = {
    chatEnabled: false,
    chatReason: '',
    voiceAllowed: true,
    seatMap: { host: 'red', guest: 'black', spectator: 'spectator' }
  };
  const live = { imChatSas, imChatSasConfirm, imChatInput, imChatSend, imChatMic, imChatReason, quickSayMic };
  const deps = {
    getImChatSas: () => live.imChatSas,
    getImChatSasConfirm: () => live.imChatSasConfirm,
    getImChatInput: () => live.imChatInput,
    getImChatSend: () => live.imChatSend,
    getImChatMic: () => live.imChatMic,
    getImChatReason: () => live.imChatReason,
    getQuickSayMic: () => live.quickSayMic,
    getChatEnabled: () => state.chatEnabled,
    setChatEnabledState: (v) => { state.chatEnabled = v; },
    getChatReason: () => state.chatReason,
    setChatReasonState: (v) => { state.chatReason = v; },
    getVoiceAllowed: () => state.voiceAllowed,
    setVoiceAllowedState: (v) => { state.voiceAllowed = v; },
    setImSeatMap: (m) => { state.seatMap = m; },
    ...(over.deps || {})
  };
  return {
    state, deps,
    els: { imChatSas, sasCode, sasNote, sasLabel, imChatSasConfirm, imChatInput, imChatSend, imChatMic, imChatReason, quickSayMic },
    setLive: (k, v) => { live[k] = v; },
    controls: createChatControls(deps)
  };
}

/**
 * 同一判据函数：正样本喂好 deps 全项通过；注入式负样本喂坏 deps / 坏策略必须报警。
 * 覆盖：SAS verified 双态文案与按钮 hidden、禁言三控件 disabled/title 与可见 reason、
 *       voiceOk 组合、quickSayMic 与席位映射、speechBlockReason 文案、getter 跟随可变局部。
 */
function assertChatControlsContract(h) {
  const { controls, state, els } = h;
  const sas = 'ABCD-EFGH-IJKL-MNOP';

  // ① SAS 未核验 / 已核验 / 空码
  controls.setChatSas(sas, false);
  assert.equal(els.imChatSas.hidden, false, 'T-37 SAS 非空显示');
  assert.equal(els.sasCode.textContent, sas, 'T-37 SAS 文案逐字等价');
  assert.equal(els.sasLabel.textContent, '可选核验 · 与对方核对安全码', 'T-37 SAS 文案逐字等价');
  assert.equal(els.sasNote.textContent, '消息已加密、可直接发言；如需确认对方身份，逐字核对后点下方按钮', 'T-37 SAS 文案逐字等价');
  assert.equal(els.imChatSasConfirm.hidden, false, 'T-37 SAS 按钮未核验可见');
  controls.setChatSas(sas, true);
  assert.equal(els.sasLabel.textContent, '该棋友身份已核验', 'T-37 SAS verified 文案逐字等价');
  assert.equal(els.sasNote.textContent, '已核对并通过语音/其他 App 确认，消息始终端到端加密', 'T-37 SAS verified 文案逐字等价');
  assert.equal(els.imChatSasConfirm.hidden, true, 'T-37 SAS 已核验按钮 hidden');
  controls.setChatSas('', false);
  assert.equal(els.imChatSas.hidden, true, 'T-37 空 SAS 隐藏');
  assert.equal(els.sasCode.textContent, '', 'T-37 SAS 文案逐字等价');

  // ② 禁言：三控件 disabled/title + 可见 reason
  controls.setChatEnabled(false, '观战对局中禁言');
  assert.equal(state.chatEnabled, false, 'T-37 禁言状态更新');
  assert.equal(state.chatReason, '观战对局中禁言', 'T-37 禁言原因更新');
  assert.equal(els.imChatInput.disabled, true, 'T-37 禁言三控件 disabled/title');
  assert.equal(els.imChatInput.title, '观战对局中禁言', 'T-37 禁言三控件 disabled/title');
  assert.equal(els.imChatSend.disabled, true, 'T-37 禁言三控件 disabled/title');
  assert.equal(els.imChatSend.title, '观战对局中禁言', 'T-37 禁言三控件 disabled/title');
  assert.equal(els.imChatMic.disabled, true, 'T-37 禁言三控件 disabled/title');
  assert.equal(els.imChatMic.title, '观战对局中禁言', 'T-37 禁言三控件 disabled/title');
  assert.equal(els.imChatReason.textContent, '观战对局中禁言', 'T-37 可见 reason');
  assert.equal(controls.speechBlockReason(), '观战对局中禁言', 'T-37 speechBlockReason 文案');

  controls.setChatEnabled(false, '');
  assert.equal(els.imChatMic.title, '当前不能发言', 'T-37 禁言空 reason 兜底文案');
  assert.equal(els.imChatReason.textContent, '', 'T-37 可见 reason 空串等价');
  assert.equal(controls.speechBlockReason(), '当前不能发言', 'T-37 speechBlockReason 文案');

  // ③ 可发言 + 语音权限开：voiceOk 为 true
  controls.setVoiceAllowed(true);
  controls.setChatEnabled(true, '');
  assert.equal(state.chatEnabled, true, 'T-37 禁言状态更新');
  assert.equal(els.imChatInput.disabled, false, 'T-37 解禁三控件 disabled/title');
  assert.equal(els.imChatInput.title, '', 'T-37 解禁三控件 disabled/title');
  assert.equal(els.imChatSend.disabled, false, 'T-37 解禁三控件 disabled/title');
  assert.equal(els.imChatMic.disabled, false, 'T-37 voiceOk 组合');
  assert.equal(els.imChatMic.title, '按住说话', 'T-37 voiceOk 组合');
  assert.equal(els.imChatReason.textContent, '', 'T-37 可见 reason');
  assert.equal(controls.speechBlockReason(), '', 'T-37 speechBlockReason 文案');

  // ④ quickSayMic 同步 + voiceOk 组合（enabled=true 但 voiceAllowed=false）
  els.quickSayMic.disabled = false;
  controls.setVoiceAllowed(true);
  assert.equal(els.quickSayMic.disabled, false, 'T-37 quickSayMic 语音权限开启时不强制改写');
  controls.setVoiceAllowed(false);
  assert.equal(state.voiceAllowed, false, 'T-37 语音权限状态更新');
  assert.equal(els.quickSayMic.disabled, true, 'T-37 quickSayMic 语音权限关闭时禁用');
  controls.setChatEnabled(true, '');
  assert.equal(els.imChatInput.disabled, false, 'T-37 voiceOk 组合仅禁语音');
  assert.equal(els.imChatMic.disabled, true, 'T-37 voiceOk 组合');
  assert.equal(els.imChatMic.title, '当前不能发言', 'T-37 voiceOk 组合');
  assert.equal(controls.speechBlockReason(), '当前不能发言', 'T-37 speechBlockReason 文案');

  // ⑤ 席位映射
  controls.setChatSeats({ host: 'black', guest: 'red' });
  assert.deepEqual(state.seatMap, { host: 'black', guest: 'red', spectator: 'spectator' }, 'T-37 席位映射');

  // ⑥ getter 跟随可变局部（无构造快照）
  const liveInput = new T36El('input');
  const liveReason = new T36El('div');
  h.setLive('imChatInput', liveInput);
  h.setLive('imChatReason', liveReason);
  controls.setChatEnabled(false, '切换后禁言');
  assert.equal(liveInput.disabled, true, 'T-37 deps getter 跟随可变局部（无构造快照）');
  assert.equal(liveInput.title, '切换后禁言', 'T-37 deps getter 跟随可变局部（无构造快照）');
  assert.equal(liveReason.textContent, '切换后禁言', 'T-37 deps getter 跟随可变局部（无构造快照）');
  assert.equal(els.imChatInput.title, '', 'T-37 旧 DOM 不被写入（无构造快照）');
}

ok('T-37 正样本 1 · 全项契约通过（SAS/禁言/voiceOk/quickSayMic/席位/speechBlockReason/getter）', () => {
  t36WithDom(() => assertChatControlsContract(t37Harness()));
});

ok('T-37 正样本 2 · 非布尔 enabled 归一化与空 reason 兜底', () => {
  t36WithDom(() => {
    const h = t37Harness();
    h.controls.setVoiceAllowed(1);
    h.controls.setChatEnabled(0, '对局中');
    assert.equal(h.state.chatEnabled, false, 'T-37 非布尔 enabled 归一化');
    assert.equal(h.state.voiceAllowed, true, 'T-37 非布尔 allowed 归一化');
    assert.equal(h.els.imChatInput.disabled, true);
    assert.equal(h.controls.speechBlockReason(), '对局中');
    h.controls.setChatEnabled(null, '');
    assert.equal(h.state.chatReason, '', 'T-37 空 reason 归一化');
    assert.equal(h.els.imChatMic.title, '当前不能发言', 'T-37 空 reason 兜底文案');
    assert.equal(h.controls.speechBlockReason(), '当前不能发言', 'T-37 speechBlockReason 文案');
    h.controls.setVoiceAllowed(0);
    assert.equal(h.state.voiceAllowed, false, 'T-37 非布尔 allowed 归一化');
  });
});

ok('T-37 正样本 3 · DOM 节点全缺失时 no-op 降级且状态照常更新', () => {
  t36WithDom(() => {
    const h = t37Harness();
    for (const k of Object.keys(h.els)) h.setLive(k, null);
    h.controls.setChatSas('ABCD-EFGH-IJKL-MNOP', false);
    h.controls.setChatEnabled(false, '未连接');
    h.controls.setVoiceAllowed(false);
    h.controls.setChatSeats({ host: 'red', guest: 'black' });
    assert.equal(h.state.chatEnabled, false, 'T-37 空 DOM 仍更新状态');
    assert.equal(h.state.chatReason, '未连接', 'T-37 空 DOM 仍更新 reason');
    assert.equal(h.state.voiceAllowed, false, 'T-37 空 DOM 仍更新语音权限');
    assert.deepEqual(h.state.seatMap, { host: 'red', guest: 'black', spectator: 'spectator' }, 'T-37 空 DOM 仍更新席位');
    assert.equal(h.controls.speechBlockReason(), '未连接', 'T-37 speechBlockReason 文案');
  });
});

ok('T-37 正样本 4 · speechBlockReason 三态组合与 reason 透传', () => {
  t36WithDom(() => {
    const h = t37Harness();
    h.state.chatEnabled = true;
    h.state.voiceAllowed = true;
    h.state.chatReason = '残留旧原因';
    assert.equal(h.controls.speechBlockReason(), '', 'T-37 可发言且语音权限开时无阻断文案');
    h.state.voiceAllowed = false;
    assert.equal(h.controls.speechBlockReason(), '残留旧原因', 'T-37 语音权限关时透传 reason');
    h.state.voiceAllowed = true;
    h.state.chatEnabled = false;
    assert.equal(h.controls.speechBlockReason(), '残留旧原因', 'T-37 禁言时透传 reason');
    h.state.chatReason = '';
    assert.equal(h.controls.speechBlockReason(), '当前不能发言', 'T-37 speechBlockReason 文案');
    h.state.voiceAllowed = false;
    assert.equal(h.controls.speechBlockReason(), '当前不能发言', 'T-37 speechBlockReason 文案');
  });
});

ok('T-37 正样本 5 · 席位映射二次覆盖不残留旧字段，getter 替换依赖生效', () => {
  t36WithDom(() => {
    const h = t37Harness();
    h.controls.setChatSeats({ host: 'red', guest: 'black' });
    h.controls.setChatSeats({ host: 'black', guest: 'red' });
    assert.deepEqual(h.state.seatMap, { host: 'black', guest: 'red', spectator: 'spectator' }, 'T-37 席位映射');
    const alt = t37Harness();
    h.deps.getChatEnabled = () => alt.state.chatEnabled;
    h.deps.getChatReason = () => alt.state.chatReason;
    alt.state.chatEnabled = false;
    alt.state.chatReason = '外部注入原因';
    assert.equal(h.controls.speechBlockReason(), '外部注入原因', 'T-37 deps getter 跟随可变局部（无构造快照）');
  });
});

// 注入式负样本：坏 deps / 坏策略注入同一个 assertChatControlsContract，证明判据会报警
ok('T-37 注入式负样本 1 · 坏 getImChatSas（恒 null）被 SAS 判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatControlsContract(t37Harness({ deps: { getImChatSas: () => null } }))),
    /T-37 SAS 非空显示/
  );
});

ok('T-37 注入式负样本 2 · 坏 getImChatSasConfirm（恒 null）被核验按钮判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatControlsContract(t37Harness({ deps: { getImChatSasConfirm: () => null } }))),
    /T-37 SAS (按钮未核验可见|已核验按钮 hidden)/
  );
});

ok('T-37 注入式负样本 3 · 坏 setChatEnabledState（no-op）被状态/voiceOk 判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatControlsContract(t37Harness({ deps: { setChatEnabledState: () => {} } }))),
    /T-37 (禁言状态更新|voiceOk 组合|speechBlockReason 文案)/
  );
});

ok('T-37 注入式负样本 4 · 坏 setVoiceAllowedState（no-op）被语音权限判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatControlsContract(t37Harness({ deps: { setVoiceAllowedState: () => {} } }))),
    /T-37 (语音权限状态更新|voiceOk 组合)/
  );
});

ok('T-37 注入式负样本 5 · 坏 setImSeatMap / getChatReason 被席位与文案判据拒绝', () => {
  assert.throws(
    () => t36WithDom(() => assertChatControlsContract(t37Harness({ deps: { setImSeatMap: () => {} } }))),
    /T-37 席位映射/
  );
  assert.throws(
    () => t36WithDom(() => assertChatControlsContract(t37Harness({ deps: { getChatReason: () => '' } }))),
    /T-37 speechBlockReason 文案/
  );
});

ok('T-37 注入式负样本 6 · 快照式坏 getImChatInput 被禁言/getter 判据拒绝', () => {
  const h = t37Harness();
  const snapshot = h.els.imChatInput;
  assert.throws(
    () => t36WithDom(() => assertChatControlsContract(t37Harness({ deps: { getImChatInput: () => snapshot } }))),
    /T-37 (禁言三控件 disabled\/title|deps getter 跟随可变局部)/
  );
});

console.log('── T-38 · danmakuView 弹幕视图行为门禁（正样本 / 注入式负样本） ──');

const { createDanmakuView } = await import('../src/ui/chat/danmakuView.ts');
const { planDanmakuPlacement, danmakuMaxOnScreen, danmakuClearanceMs, planDanmakuRectCollision, danmakuScreenTier, DANMAKU_MOBILE_MAX, DANMAKU_TABLET_MAX } = await import('../src/ui/chat/danmakuPolicy.ts');
const { isMobileLayout } = await import('../src/ui/dom.ts');

/** T-38 DOM 桩：复用 T36El 并补 createElementNS / classList.toggle / style / dataset / isConnected，零浏览器/零网络。 */
function t38WithDom(fn, timers = []) {
  const prevDoc = globalThis.document;
  const prevTimeout = globalThis.setTimeout;
  globalThis.document = {
    createElement: (tag) => new T36El(tag),
    createElementNS: (ns, tag) => { const el = new T36El(tag); el.namespaceURI = ns; return el; }
  };
  globalThis.setTimeout = (cb, ms) => { timers.push({ fn: cb, ms }); return timers.length; };
  try { return fn(); } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevTimeout === undefined) delete globalThis.setTimeout;
    else globalThis.setTimeout = prevTimeout;
  }
}

/** 可录制、可注入坏 deps 的 harness；DOM 与可变局部按 getter 实时读取。 */
function t38Harness(over = {}) {
  const danmakuLayer = new T36El('div');
  const live = { danmakuLayer };
  const rec = {
    danmakuOn: true,
    reducedMotion: false,
    mobile: false,
    width: 1280,
    now: 0,
    speed: 1,
    voicePlayingKey: null,
    seatMap: { host: 'red', guest: 'black', spectator: 'spectator' },
    voiceMsgs: new Map(),
    plays: [],
    highlights: []
  };
  const deps = {
    getDanmakuLayer: () => live.danmakuLayer,
    getDanmakuOn: () => rec.danmakuOn,
    getImSeatMap: () => rec.seatMap,
    getVoiceMsgs: () => rec.voiceMsgs,
    getVoicePlayingKey: () => rec.voicePlayingKey,
    voiceKeyOf: (m) => `${m.uidShort || ''}:${typeof m.seq === 'number' ? m.seq : ''}`,
    playVoice: (m) => { rec.plays.push(m); },
    highlightChatRecord: (uidShort, seq) => { rec.highlights.push([uidShort, seq]); },
    getViewportWidth: () => rec.width,
    getNow: () => { rec.now += 2000; return rec.now; },
    getDanmakuSpeed: () => rec.speed,
    prefersReducedMotion: () => rec.reducedMotion,
    ...(over.deps || {})
  };
  return {
    rec, deps, danmakuLayer, timers: [],
    view: createDanmakuView(deps),
    setLayer: (v) => { live.danmakuLayer = v; }
  };
}

/**
 * 同一判据函数：正样本喂好 deps 全项通过；注入式负样本喂坏 deps / 坏策略必须报警。
 * 覆盖：关闭/reduced-motion/空容器早退、席位/is-mine/昵称/纯文本 60 字截断、
 *       语音喇叭 SVG 逐字属性/is-speaking/1.8s 静止、16/8 条上限与 2/4 轨 LRU 错峰/animationend、
 *       点击派发 playVoice 与 highlightChatRecord、setVoiceDanmakuSpeaking/clear、getter 跟随可变局部。
 */
function assertDanmakuViewContract(h) {
  const { view, rec, danmakuLayer, timers } = h;
  const msg = (i, over = {}) => ({ from: 'host', uidShort: `u${i}`, nick: `棋友${i}`, text: `弹幕${i}`, seq: i, ...over });

  // ① 关闭 / reduced-motion / 空容器早退
  rec.danmakuOn = false;
  view.pushDanmaku(msg(1));
  assert.equal(danmakuLayer.children.length, 0, 'T-38 开关关闭早退');
  assert.equal(danmakuLayer.classList.contains('is-visible'), false, 'T-38 开关关闭早退');
  rec.danmakuOn = true;
  rec.reducedMotion = true;
  view.pushDanmaku(msg(1));
  assert.equal(danmakuLayer.children.length, 0, 'T-38 reduced-motion 早退');
  rec.reducedMotion = false;
  view.pushDanmaku(msg(1));
  assert.equal(danmakuLayer.children.length, 1, 'T-38 开关关闭早退与 reduced-motion 早退后恢复渲染');
  view.clear();
  h.setLayer(null);
  view.pushDanmaku(msg(1));
  view.setVoiceDanmakuSpeaking('x', true);
  view.clear();
  h.setLayer(danmakuLayer);
  assert.equal(danmakuLayer.children.length, 0, 'T-38 空容器守卫');

  // ② 文字弹幕：席位/is-mine/title/昵称/纯文本 60 字截断/dataset/轨道/点击高亮
  const inject = '<img src=x onerror=alert(1)>好棋';
  view.pushDanmaku(msg(1, { text: inject, mine: true }));
  let items = danmakuLayer.querySelectorAll('.danmaku-item');
  assert.equal(items.length, 1, 'T-38 文字弹幕渲染');
  assert.equal(items[0].className, 'danmaku-item seat-red is-mine', 'T-38 席位映射与 is-mine');
  assert.equal(items[0].title, inject, 'T-38 文字 title 原文');
  assert.equal(items[0].querySelector('.dm-nick').textContent, '棋友1：', 'T-38 昵称「昵称：」格式');
  const textEl = items[0].querySelector('.dm-text');
  assert.equal(textEl.textContent, inject, 'T-38 纯 textContent 不解析 HTML');
  assert.equal(textEl.children.length, 0, 'T-38 纯 textContent 不解析 HTML');
  assert.equal(items[0].dataset.uid, 'u1', 'T-38 dataset.uid/seq');
  assert.equal(items[0].dataset.seq, '1', 'T-38 dataset.uid/seq');
  assert.equal(items[0].style.top, '4px', 'T-38 桌面 4 轨错峰');
  assert.equal(items[0].style.animationDuration, '9s', 'T-38 动画时长 9+(lanes%3)');
  assert.equal(danmakuLayer.classList.contains('is-visible'), true, 'T-38 容器 is-visible');
  items[0].click();
  assert.deepEqual(rec.highlights, [['u1', 1]], 'T-38 文字点击派发 highlightChatRecord');

  view.pushDanmaku(msg(2, { text: '棋'.repeat(65), from: 'ghost', seq: undefined }));
  items = danmakuLayer.querySelectorAll('.danmaku-item');
  assert.equal(items[1].className, 'danmaku-item seat-spectator', 'T-38 未知 from 回退观战席位');
  assert.equal(items[1].querySelector('.dm-text').textContent, '棋'.repeat(60) + '…', 'T-38 文字 60 字截断加省略号');
  assert.equal(items[1].dataset.seq, undefined, 'T-38 无 seq 不写 dataset.seq');
  assert.equal(items[1].style.top, '34px', 'T-38 桌面 4 轨错峰');
  assert.equal(items[1].style.animationDuration, '10s', 'T-38 动画时长 9+(lanes%3)');

  // ③ 语音弹幕：内联 SVG 逐字属性 / 缓存 / is-speaking / 1.8s 静止 / 点击派发
  const voice = msg(9, { uidShort: 'bbbb2222', from: 'guest', nick: '棋友乙', text: '', voiceMs: 1500, voiceData: 'AQID' });
  view.pushDanmaku(voice);
  items = danmakuLayer.querySelectorAll('.danmaku-item');
  const vEl = items[2];
  assert.equal(vEl.className, 'danmaku-item seat-black is-voice', 'T-38 语音类名与席位');
  assert.equal(vEl.title, '语音 1.5 秒（点击播放）', 'T-38 语音 title');
  assert.equal(vEl.dataset.voiceKey, 'bbbb2222:9', 'T-38 语音 voiceKeyOf 与缓存');
  assert.equal(rec.voiceMsgs.get('bbbb2222:9'), voice, 'T-38 语音 voiceKeyOf 与缓存');
  assert.equal(vEl.querySelector('.dm-text'), null, 'T-38 语音不渲染文字节点');
  assert.equal(vEl.querySelector('.dm-nick').textContent, '棋友乙：', 'T-38 昵称「昵称：」格式');
  const horn = vEl.querySelector('.dm-horn');
  assert.ok(horn, 'T-38 语音喇叭 SVG');
  assert.equal(horn.namespaceURI, 'http://www.w3.org/2000/svg', 'T-38 语音喇叭 SVG');
  assert.deepEqual(horn.attrs, { viewBox: '0 0 24 24', class: 'dm-horn', 'aria-hidden': 'true' }, 'T-38 语音喇叭 SVG 属性逐字等价');
  const paths = horn.querySelectorAll('path');
  assert.equal(paths.length, 2, 'T-38 语音喇叭 SVG 路径');
  assert.deepEqual(paths[0].attrs, { d: 'M4 9v6h4l5 4V5L8 9z', fill: 'currentColor' }, 'T-38 语音喇叭 SVG 路径逐字等价');
  assert.deepEqual(paths[1].attrs, { d: 'M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' }, 'T-38 语音喇叭 SVG 路径逐字等价');
  assert.equal(vEl.classList.contains('is-speaking'), false, 'T-38 播放状态驱动 is-speaking');
  vEl.click();
  assert.deepEqual(rec.plays, [voice], 'T-38 有 voiceData 点击派发 playVoice');
  assert.equal(rec.highlights.length, 1, 'T-38 语音点击不误触 highlightChatRecord');

  rec.voicePlayingKey = 'bbbb2222:9';
  const voice2 = msg(9, { uidShort: 'bbbb2222', from: 'guest', text: '', voiceMs: 2000 });
  view.pushDanmaku(voice2);
  const v2 = danmakuLayer.querySelectorAll('.danmaku-item')[3];
  assert.equal(v2.classList.contains('is-speaking'), true, 'T-38 播放中语音 is-speaking');
  v2.click();
  assert.deepEqual(rec.highlights[1], ['bbbb2222', 9], 'T-38 无 voiceData 点击派发 highlightChatRecord');
  assert.equal(rec.plays.length, 1, 'T-38 无 voiceData 不派发 playVoice');
  assert.equal(rec.voiceMsgs.has('bbbb2222:9') && rec.voiceMsgs.get('bbbb2222:9') !== voice2, true, 'T-38 无 voiceData 不写缓存');
  rec.voicePlayingKey = null;

  const mineVoice = msg(11, { uidShort: 'cccc3333', text: '', voiceMs: 1200, voiceData: 'AQ', mine: true });
  view.pushDanmaku(mineVoice);
  const mv = danmakuLayer.querySelectorAll('.danmaku-item')[4];
  assert.equal(mv.classList.contains('is-speaking'), true, 'T-38 自己语音 1.8s 静止');
  const t1800 = timers.find(t => t.ms === 1800);
  assert.ok(t1800, 'T-38 自己语音 1.8s 静止');
  t1800.fn();
  assert.equal(mv.classList.contains('is-speaking'), false, 'T-38 自己语音 1.8s 静止');

  const tBefore = timers.length;
  const detachedVoice = msg(12, { uidShort: 'dddd4444', text: '', voiceMs: 1000, voiceData: 'AQ', mine: true });
  view.pushDanmaku(detachedVoice);
  const dv = danmakuLayer.querySelectorAll('.danmaku-item')[5];
  dv.remove();
  timers.slice(tBefore).find(t => t.ms === 1800).fn();
  assert.equal(dv.classList.contains('is-speaking'), true, 'T-38 自己语音 1.8s 静止仅在 isConnected 时');

  // ④ setVoiceDanmakuSpeaking 按 voiceKey 切换 / clear
  view.setVoiceDanmakuSpeaking('bbbb2222:9', true);
  assert.equal(vEl.classList.contains('is-speaking'), true, 'T-38 setVoiceDanmakuSpeaking 切换 is-speaking');
  assert.equal(v2.classList.contains('is-speaking'), true, 'T-38 setVoiceDanmakuSpeaking 切换 is-speaking');
  view.setVoiceDanmakuSpeaking('bbbb2222:9', false);
  assert.equal(vEl.classList.contains('is-speaking'), false, 'T-38 setVoiceDanmakuSpeaking 切换 is-speaking');
  assert.equal(v2.classList.contains('is-speaking'), false, 'T-38 setVoiceDanmakuSpeaking 切换 is-speaking');
  view.setVoiceDanmakuSpeaking('not-exist', true);
  assert.equal(mv.classList.contains('is-speaking'), false, 'T-38 setVoiceDanmakuSpeaking 不误伤其他 key');

  view.clear();
  assert.equal(danmakuLayer.children.length, 0, 'T-38 clear 清空容器');
  assert.equal(danmakuLayer.classList.contains('is-visible'), false, 'T-38 clear 移除 is-visible');

  // ⑤ 桌面 30 条上限 / 4 轨 LRU 错峰（达上限后不堆 0 轨）/ animationend 移除
  for (let i = 1; i <= 31; i++) view.pushDanmaku(msg(100 + i));
  items = danmakuLayer.querySelectorAll('.danmaku-item');
  assert.equal(items.length, 30, 'T-38 桌面同屏 30 条上限移除最早一条');
  assert.equal(items[0].dataset.uid, 'u102', 'T-38 桌面同屏 30 条上限移除最早一条');
  assert.deepEqual([...new Set(items.map(el => Number(el.dataset.lane)))].sort((a, b) => a - b), [0, 1, 2, 3],
    'T-38 桌面 4 轨 LRU 错峰（不堆 0 轨重叠）');
  assert.ok(items.every((el, i) => i === 0 || el.style.top !== items[i - 1].style.top),
    'T-38 相邻弹幕不得同轨');
  assert.equal(items[items.length - 1].style.top, '64px', 'T-38 超限时选最久未用轨（第 2 轨）');
  assert.ok(items.every(el => el.style.animationDuration === `${9 + (Number(el.dataset.lane) % 3)}s`),
    'T-38 动画时长 9+(lane%3)');
  items[0].dispatch('animationend', { target: items[0] });
  assert.equal(danmakuLayer.children.length, 29, 'T-38 animationend 移除');

  // ⑥ 移动端 2 轨错峰（上限 10）与平板 4 轨（上限 20）
  view.clear();
  rec.mobile = true; rec.width = 360;
  for (let i = 1; i <= 4; i++) view.pushDanmaku(msg(200 + i));
  assert.deepEqual(danmakuLayer.querySelectorAll('.danmaku-item').map(el => el.style.top), ['4px', '34px', '4px', '34px'], 'T-38 移动端 2 轨错峰');
  for (let i = 5; i <= 11; i++) view.pushDanmaku(msg(200 + i));
  assert.equal(danmakuLayer.children.length, 10, 'T-38 移动端同屏 10 条上限');
  assert.deepEqual(danmakuLayer.querySelectorAll('.danmaku-item').map(el => el.style.top),
    ['34px', '4px', '34px', '4px', '34px', '4px', '34px', '4px', '34px', '4px'], 'T-38 移动端 2 轨 LRU 错峰');
  rec.mobile = false; rec.width = 900;
  view.clear();
  for (let i = 1; i <= 21; i++) view.pushDanmaku(msg(300 + i));
  items = danmakuLayer.querySelectorAll('.danmaku-item');
  assert.equal(items.length, 20, 'T-38 平板同屏 20 条上限');
  assert.equal(items[0].dataset.uid, 'u302', 'T-38 平板同屏 20 条上限移除最早一条');
  assert.deepEqual([...new Set(items.map(el => Number(el.dataset.lane)))].sort((a, b) => a - b), [0, 1, 2, 3],
    'T-38 平板 4 轨 LRU 错峰');
  rec.width = 1280;

  // ⑦ getter 跟随可变局部（无构造快照）：容器/席位表替换即时生效
  view.clear();
  const liveLayer = new T36El('div');
  h.setLayer(liveLayer);
  rec.seatMap = { host: 'black', guest: 'red', spectator: 'spectator' };
  view.pushDanmaku(msg(300, { from: 'host' }));
  assert.equal(danmakuLayer.children.length, 0, 'T-38 deps getter 跟随可变局部（无构造快照）');
  assert.equal(liveLayer.children.length, 1, 'T-38 deps getter 跟随可变局部（无构造快照）');
  assert.equal(liveLayer.querySelectorAll('.danmaku-item')[0].className, 'danmaku-item seat-black', 'T-38 deps getter 跟随可变局部（无构造快照）');
  view.setVoiceDanmakuSpeaking('k', true);
  view.clear();
  assert.equal(liveLayer.classList.contains('is-visible'), false, 'T-38 clear 跟随可变容器');
  h.setLayer(danmakuLayer);
}

ok('T-38 正样本 1 · 全项契约通过（早退/文字/语音SVG/1.8s/8条/2-4轨/speaking/clear/getter）', () => {
  const h = t38Harness();
  t38WithDom(() => assertDanmakuViewContract(h), h.timers);
});

ok('T-38 正样本 2 · 开关与 reduced-motion 动态切换后即时生效', () => {
  t38WithDom(() => {
    const h = t38Harness();
    h.rec.danmakuOn = false;
    h.rec.reducedMotion = true;
    h.view.pushDanmaku({ from: 'host', uidShort: 'u1', nick: '甲', text: 'a', seq: 1 });
    assert.equal(h.danmakuLayer.children.length, 0);
    h.rec.danmakuOn = true;
    h.view.pushDanmaku({ from: 'host', uidShort: 'u1', nick: '甲', text: 'a', seq: 1 });
    assert.equal(h.danmakuLayer.children.length, 0, 'T-38 reduced-motion 早退');
    h.rec.reducedMotion = false;
    h.view.pushDanmaku({ from: 'host', uidShort: 'u1', nick: '甲', text: 'a', seq: 1 });
    assert.equal(h.danmakuLayer.children.length, 1);
    h.rec.danmakuOn = false;
    h.view.pushDanmaku({ from: 'host', uidShort: 'u2', nick: '乙', text: 'b', seq: 2 });
    assert.equal(h.danmakuLayer.children.length, 1, 'T-38 开关关闭早退');
  });
});

ok('T-38 正样本 3 · 60/61 字截断边界与纯文本 XSS 防护', () => {
  t38WithDom(() => {
    const h = t38Harness();
    const m60 = { from: 'host', uidShort: 'u1', nick: '甲', text: '<b>' + 'a'.repeat(57), seq: 1 };
    const m61 = { from: 'host', uidShort: 'u2', nick: '乙', text: '<b>' + 'a'.repeat(58), seq: 2 };
    h.view.pushDanmaku(m60);
    h.view.pushDanmaku(m61);
    const items = h.danmakuLayer.querySelectorAll('.danmaku-item');
    assert.equal(items[0].querySelector('.dm-text').textContent, m60.text, 'T-38 文字 60 字截断加省略号');
    assert.equal(items[1].querySelector('.dm-text').textContent, m61.text.slice(0, 60) + '…', 'T-38 文字 60 字截断加省略号');
    assert.equal(items[0].querySelector('.dm-text').children.length, 0, 'T-38 纯 textContent 不解析 HTML');
    assert.equal(items[0].title, m60.text, 'T-38 文字 title 原文');
  });
});

ok('T-38 正样本 4 · 播放中 key 驱动 is-speaking 与 setVoiceDanmakuSpeaking 精确切换', () => {
  t38WithDom(() => {
    const h = t38Harness();
    const v1 = { from: 'host', uidShort: 'u1', nick: '甲', text: '', seq: 1, voiceMs: 1000, voiceData: 'AQ' };
    const v2 = { from: 'guest', uidShort: 'u2', nick: '乙', text: '', seq: 2, voiceMs: 2000, voiceData: 'Ag' };
    h.view.pushDanmaku(v1);
    h.view.pushDanmaku(v2);
    const items = h.danmakuLayer.querySelectorAll('.danmaku-item');
    assert.equal(items[0].classList.contains('is-speaking'), false);
    assert.equal(items[1].classList.contains('is-speaking'), false);
    h.rec.voicePlayingKey = 'u1:1';
    const v3 = { from: 'host', uidShort: 'u1', nick: '甲', text: '', seq: 1, voiceMs: 1000 };
    h.view.pushDanmaku(v3);
    const all = h.danmakuLayer.querySelectorAll('.danmaku-item');
    assert.equal(all[2].classList.contains('is-speaking'), true, 'T-38 播放中语音 is-speaking');
    h.view.setVoiceDanmakuSpeaking('u1:1', true);
    assert.equal(items[0].classList.contains('is-speaking'), true, 'T-38 setVoiceDanmakuSpeaking 切换 is-speaking');
    assert.equal(items[1].classList.contains('is-speaking'), false, 'T-38 setVoiceDanmakuSpeaking 不误伤其他 key');
    h.view.setVoiceDanmakuSpeaking('u1:1', false);
    assert.equal(items[0].classList.contains('is-speaking'), false, 'T-38 setVoiceDanmakuSpeaking 切换 is-speaking');
    assert.equal(all[2].classList.contains('is-speaking'), false, 'T-38 setVoiceDanmakuSpeaking 切换 is-speaking');
    all[2].click();
    assert.deepEqual(h.rec.highlights, [['u1', 1]], 'T-38 无 voiceData 点击派发 highlightChatRecord');
  });
});

ok('T-38 正样本 5 · 桌面 30 条上限与 animationend 交错滚动后仍守住上限', () => {
  t38WithDom(() => {
    const h = t38Harness();
    const push = (i) => h.view.pushDanmaku({ from: 'host', uidShort: 'u' + i, nick: '甲', text: 't' + i, seq: i });
    for (let i = 1; i <= 30; i++) push(i);
    assert.equal(h.danmakuLayer.children.length, 30, 'T-38 桌面同屏 30 条上限');
    assert.equal(h.danmakuLayer.querySelectorAll('.danmaku-item')[0].dataset.uid, 'u1', 'T-38 桌面 30 条上限');
    const third = h.danmakuLayer.querySelectorAll('.danmaku-item')[2];
    third.dispatch('animationend', { target: third });
    push(31); push(32);
    assert.equal(h.danmakuLayer.children.length, 30, 'T-38 桌面同屏 30 条上限移除最早一条');
    assert.equal(h.danmakuLayer.querySelectorAll('.danmaku-item')[0].dataset.uid, 'u2', 'T-38 animationend 移除');
    h.view.clear();
    assert.equal(h.danmakuLayer.children.length, 0, 'T-38 clear 清空容器');
    assert.equal(h.danmakuLayer.classList.contains('is-visible'), false, 'T-38 clear 移除 is-visible');
  });
});

ok('T-38 正样本 6 · 注入新回调与容器后无需重建视图即生效（无构造快照）', () => {
  t38WithDom(() => {
    const h = t38Harness();
    const altLayer = new T36El('div');
    const altPlays = [];
    const altHighlights = [];
    h.deps.getDanmakuLayer = () => altLayer;
    h.deps.playVoice = (m) => altPlays.push(m);
    h.deps.highlightChatRecord = (uid, seq) => altHighlights.push([uid, seq]);
    h.deps.getImSeatMap = () => ({ host: 'black', guest: 'red', spectator: 'spectator' });
    h.deps.voiceKeyOf = () => 'alt-key';
    const v = { from: 'host', uidShort: 'u1', nick: '甲', text: '', seq: 1, voiceMs: 500, voiceData: 'AQ' };
    h.view.pushDanmaku(v);
    assert.equal(h.danmakuLayer.children.length, 0, 'T-38 deps getter 跟随可变局部（无构造快照）');
    assert.equal(altLayer.children.length, 1, 'T-38 deps getter 跟随可变局部（无构造快照）');
    const item = altLayer.querySelectorAll('.danmaku-item')[0];
    assert.equal(item.className, 'danmaku-item seat-black is-voice', 'T-38 deps getter 跟随可变局部（无构造快照）');
    assert.equal(item.dataset.voiceKey, 'alt-key', 'T-38 语音 voiceKeyOf 与缓存');
    item.click();
    assert.deepEqual(altPlays, [v], 'T-38 有 voiceData 点击派发 playVoice');
    assert.equal(altHighlights.length, 0, 'T-38 语音点击不误触 highlightChatRecord');
    h.view.pushDanmaku({ from: 'host', uidShort: 'u2', nick: '乙', text: 'hi', seq: 2 });
    altLayer.querySelectorAll('.danmaku-item')[1].click();
    assert.deepEqual(altHighlights, [['u2', 2]], 'T-38 文字点击派发 highlightChatRecord');
  });
});

// 注入式负样本：坏 deps / 坏策略注入同一个 assertDanmakuViewContract，证明判据会报警
ok('T-38 注入式负样本 1 · 坏 getDanmakuOn（恒 false）被早退判据拒绝', () => {
  const h = t38Harness({ deps: { getDanmakuOn: () => false } });
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h), h.timers), /T-38 开关关闭早退/);
});

ok('T-38 注入式负样本 2 · 坏 prefersReducedMotion（恒 true）被早退判据拒绝', () => {
  const h = t38Harness({ deps: { prefersReducedMotion: () => true } });
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h), h.timers), /T-38 .*reduced-motion 早退/);
});

ok('T-38 注入式负样本 3 · 坏 getViewportWidth（恒手机宽）被桌面 4 轨判据拒绝', () => {
  const h = t38Harness({ deps: { getViewportWidth: () => 360 } });
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h), h.timers), /T-38 (桌面 4 轨错峰|桌面同屏 30 条上限)/);
});

ok('T-38 注入式负样本 4 · 坏 voiceKeyOf / getVoiceMsgs 被语音缓存与 SVG 判据拒绝', () => {
  const h1 = t38Harness({ deps: { voiceKeyOf: () => 'bad-key' } });
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h1), h1.timers), /T-38 语音 voiceKeyOf 与缓存/);
  const h2 = t38Harness({ deps: { getVoiceMsgs: () => new Map() } });
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h2), h2.timers), /T-38 语音 voiceKeyOf 与缓存/);
});

ok('T-38 注入式负样本 5 · 坏 playVoice / highlightChatRecord 被点击派发判据拒绝', () => {
  const h1 = t38Harness({ deps: { playVoice: () => {} } });
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h1), h1.timers), /T-38 有 voiceData 点击派发 playVoice/);
  const h2 = t38Harness({ deps: { highlightChatRecord: () => {} } });
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h2), h2.timers), /T-38 文字点击派发 highlightChatRecord/);
});

ok('T-38 注入式负样本 6 · 快照式坏 getDanmakuLayer 被 getter 跟随可变局部判据拒绝', () => {
  const h = t38Harness();
  const snapshot = h.danmakuLayer;
  h.deps.getDanmakuLayer = () => snapshot;
  assert.throws(() => t38WithDom(() => assertDanmakuViewContract(h), h.timers), /T-38 (桌面 4 轨错峰|桌面 4 轨 LRU 错峰|deps getter 跟随可变局部)/);
});

ok('T-38 正样本 7 · 屏幕分档上限、碰撞避让排队与速度倍率（移动 10 / 平板 20 / 桌面 30）', () => {
  assert.equal(danmakuMaxOnScreen(360), 10, '移动端同屏上限 10');
  assert.equal(danmakuMaxOnScreen(768), 10, '768px 归移动端');
  assert.equal(danmakuMaxOnScreen(900), 20, '平板同屏上限 20');
  assert.equal(danmakuMaxOnScreen(1199), 20, '1199px 归平板');
  assert.equal(danmakuMaxOnScreen(1280), 30, '桌面同屏上限 30');
  const tail = { enteredAt: 1000, durationSec: 10, itemWidth: 200 };
  const clearance = danmakuClearanceMs(tail, 1280);
  const pIdle = planDanmakuPlacement({ viewportWidth: 1280, activeCount: 1, now: 1000, speed: 1,
    laneLast: [tail, null, null, null] });
  assert.equal(pIdle.lane, 1, '优先选空闲轨');
  assert.equal(pIdle.delayMs, 0, '空闲轨零等待');
  const pBusy = planDanmakuPlacement({ viewportWidth: 1280, activeCount: 4, now: 1000, speed: 1,
    laneLast: [tail, tail, tail, tail] });
  assert.ok(pBusy.delayMs > 0, '全部轨道仍在碰撞窗口内必须排队而非硬塞重叠');
  const pFree = planDanmakuPlacement({ viewportWidth: 1280, activeCount: 4, now: 1000 + clearance + 50, speed: 1,
    laneLast: [tail, tail, tail, tail] });
  assert.equal(pFree.delayMs, 0, '前一条右缘离开后放行');
  const pFast = planDanmakuPlacement({ viewportWidth: 1280, activeCount: 0, now: 0, speed: 2,
    laneLast: [null, null, null, null] });
  assert.equal(pFast.durationSec, 4.5, '弹幕速度 2× 时飞行时长减半');
});

ok('T-38 注入式负样本 7 · 忽略碰撞窗口直接硬塞同轨必须被拒', () => {
  const tail = { enteredAt: 1000, durationSec: 10, itemWidth: 200 };
  const input = { viewportWidth: 1280, activeCount: 4, now: 1000, speed: 1, laneLast: [tail, tail, tail, tail] };
  assert.throws(() => assert.ok(planDanmakuPlacement(input).delayMs === 0, '坏实现：忽略碰撞窗口'));
});

/** 行为断言（A9：不再读源码正则）：用假 matchMedia 在给定视口宽度下调用 dom.isMobileLayout() */
function domIsMobileAt(width) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'matchMedia');
  const prev = globalThis.matchMedia;
  globalThis.matchMedia = (q) => {
    const m = /^\(max-width:\s*(\d+)px\)$/.exec(String(q));
    return { matches: m ? width <= Number(m[1]) : false };
  };
  try { return isMobileLayout(); } finally { if (had) globalThis.matchMedia = prev; else delete globalThis.matchMedia; }
}

/** policy（真实 import 的 danmakuScreenTier）/ dom.ts（真实 isMobileLayout + 假 matchMedia）/ CSS（样式文件结构）三处一致 */
function assertBreakpointConsistency(domMobileAt = domIsMobileAt, tierAt = danmakuScreenTier,
  css = fs.readFileSync(path.resolve(process.cwd(), 'styles/main.css'), 'utf8')) {
  for (const w of [320, 767, 768, 769, 1199, 1200, 1280]) {
    assert.equal(domMobileAt(w), tierAt(w) === 'mobile', `dom.ts 移动端断点须与弹幕策略一致（width=${w}）`);
  }
  assert.ok(css.includes(`@media (max-width: ${DANMAKU_MOBILE_MAX}px)`), '弹幕移动端断点须与 CSS 一致');
  assert.ok(css.includes(`@media (max-width: ${DANMAKU_TABLET_MAX}px)`), '弹幕平板断点须与 CSS 一致');
}

ok('T-38 正样本 8 · 断点一致（行为）：dom.isMobileLayout 与弹幕策略在 768/769 边界同步、CSS 两档媒体查询存在', () => {
  assertBreakpointConsistency();
});

ok('T-38 注入式负样本 8 · 断点漂移（策略 800 / CSS 800）必须被拒', () => {
  const wrongTier = (w) => (w <= 800 ? 'mobile' : w <= DANMAKU_TABLET_MAX ? 'tablet' : 'desktop');
  assert.throws(() => assertBreakpointConsistency(domIsMobileAt, wrongTier), /dom\.ts 移动端断点须与弹幕策略一致/);
  const badCss = fs.readFileSync(path.resolve(process.cwd(), 'styles/main.css'), 'utf8').replaceAll('(max-width: 768px)', '(max-width: 800px)');
  assert.throws(() => assertBreakpointConsistency(domIsMobileAt, danmakuScreenTier, badCss), /CSS 一致/);
});

ok('T-38 正样本 9 · 突发同帧弹幕：视图层有界排队延迟入场，绝不硬塞同轨重叠', () => {
  const timers = [];
  t38WithDom(() => {
    const h = t38Harness({ deps: { getNow: () => h.rec.now } });
    for (let i = 1; i <= 6; i++) {
      h.view.pushDanmaku({ from: 'host', uidShort: 'u' + i, nick: '甲', text: '弹幕' + i, seq: i });
    }
    assert.equal(h.danmakuLayer.children.length, 4, '4 轨各 1 条立即入场');
    const delays = timers.filter(t => t.ms > 0);
    assert.equal(delays.length, 2, '其余 2 条进入延迟队列而非重叠硬塞');
    h.rec.now = 1000;
    for (const t of delays) t.fn();
    assert.equal(h.danmakuLayer.children.length, 6, '碰撞窗口过后队列条目正常入场');
  }, timers);
});

ok('T-38 注入式负样本 9 · 突发 6 条全立即入场（无碰撞排队）必须被拒', () => {
  t38WithDom(() => {
    const h = t38Harness({ deps: { getNow: () => h.rec.now } });
    for (let i = 1; i <= 6; i++) {
      h.view.pushDanmaku({ from: 'host', uidShort: 'u' + i, nick: '甲', text: '弹幕' + i, seq: i });
    }
    assert.throws(() => assert.equal(h.danmakuLayer.children.length, 6, '坏实现：无碰撞排队'));
  });
});

ok('T-38 正样本 10 · 真实几何碰撞检测：按 getBoundingClientRect 右缘选最空轨并精确算等待', () => {
  const p = planDanmakuRectCollision({
    laneRights: [1290, 1300, 1320, 1285], laneSpeeds: [0.15, 0.15, 0.15, 0.15], layerRight: 1280
  });
  assert.equal(p.lane, 3, '选右缘最靠左（最空）的轨');
  assert.equal(p.delayMs, Math.ceil((1285 + 8 - 1280) / 0.15), '最空轨仍越界时按真实速度算等待');
  const free = planDanmakuRectCollision({
    laneRights: [1100, 1300, 1320, 1285], laneSpeeds: [0.15, 0.15, 0.15, 0.15], layerRight: 1280
  });
  assert.equal(free.lane, 0, '已清空轨优先');
  assert.equal(free.delayMs, 0, '无碰撞时零等待');
});

ok('T-38 注入式负样本 10 · 忽略真实右缘（恒零等待）必须被拒', () => {
  const input = { laneRights: [1290, 1300, 1320, 1285], laneSpeeds: [0.15, 0.15, 0.15, 0.15], layerRight: 1280 };
  assert.throws(() => assert.equal(planDanmakuRectCollision(input).delayMs, 0, '坏实现：忽略几何碰撞'));
});

ok('T-38 正样本 12 · 语音喇叭 animationend 冒泡不得提前移除弹幕本体', () => {
  t38WithDom(() => {
    const h = t38Harness();
    const v = { from: 'host', uidShort: 'u1', nick: '甲', text: '', seq: 1, voiceMs: 1000, voiceData: 'AQ', mine: true };
    h.view.pushDanmaku(v);
    const item = h.danmakuLayer.querySelectorAll('.danmaku-item')[0];
    item.dispatch('animationend', { target: { class: 'dm-horn' } });   // 冒泡的喇叭脉冲
    assert.equal(h.danmakuLayer.children.length, 1, '喇叭动画结束不得移除弹幕');
    item.dispatch('animationend', { target: item });                  // 本体 dm-fly 结束
    assert.equal(h.danmakuLayer.children.length, 0, '本体动画结束才移除');
  });
});

ok('T-38 正样本 11 · 视图层真实 rect 碰撞：同帧突发先占 4 轨，其余按真实右缘等待', () => {
  const timers = [];
  t38WithDom(() => {
    const h = t38Harness({ deps: { getNow: () => h.rec.now } });
    // 给容器与元素注入真实几何：容器右缘 1280，宽 1280；新入场元素右缘=1280+宽度
    h.danmakuLayer.getBoundingClientRect = () => ({ right: 1280, width: 1280, left: 0 });
    const origCreate = globalThis.document.createElement;
    globalThis.document.createElement = (tag) => {
      const el = origCreate(tag);
      let w = 0;
      el.getBoundingClientRect = () => ({ right: 1280 + w, width: w, left: 1280 });
      const append = el.appendChild.bind(el);
      el.appendChild = (child) => { if (child.className === 'dm-text') w = 60 + Math.min(60, child.textContent.length) * 13; return append(child); };
      return el;
    };
    for (let i = 1; i <= 6; i++) {
      h.view.pushDanmaku({ from: 'host', uidShort: 'u' + i, nick: '甲', text: '弹幕' + i, seq: i });
    }
    assert.equal(h.danmakuLayer.children.length, 4, '4 轨各放 1 条');
    assert.equal(timers.filter(t => t.ms > 0).length, 2, '其余按真实几何等待，不硬塞重叠');
  }, timers);
});

console.log(`\nCHAT: ${pass} passed`);
