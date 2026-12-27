/**
 * check-chat.mjs —— T-IM-A2 聊天纯逻辑 + 加解密门禁（L1）
 *
 * 覆盖：编解码往返 / 坏帧拒绝 / 清洗打码 / 门禁负样本 / 去重存储 /
 *       E2EE 会话往返 / SAS 一致 / 篡改密文拒绝 / MITM 换公钥 SAS 不同。
 */
import assert from 'node:assert/strict';
import {
  encodeChatWire, decodeChatWire, sanitizeChat, canChat, chatDisabledReason,
  ChatStore, CHAT_MAX_TEXT, CHAT_QUICK_PHRASES, CHAT_STORE_LIMIT
} from '../src/net/chat.ts';
import { establishSession, acceptSession, sealChat, openChat } from '../src/chatCrypto.ts';
import { deriveIdentity } from '../src/identity.ts';
import { base64UrlToBytes, bytesToBase64Url } from '../src/net/bin.ts';
import { createChatBridge } from '../src/chatBridge.ts';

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
  const blob = s.getItem('qin-chat-history-v1');
  assert.ok(blob);
  assert.notEqual(blob.includes('机密内容'), true, '明文不落盘');
  assert.notEqual(blob.includes('host'), true, '结构不落盘');
  // 无 key：不落盘（写一条后 blob 不变）
  const nokey = new ChatStore(s);
  nokey.add({ from: 'guest', uid, uidShort: uid.slice(0, 8), nick, text: '再次写入', seq: 2, gameIndex: 1, ts: 2, mine: false });
  assert.equal(s.getItem('qin-chat-history-v1'), blob, '无 key 不写盘');
  // 错 key 解不开 → 空
  assert.equal(new ChatStore(s, storeKeyB).list().length, 0);
  // 坏 blob → 空
  s.setItem('qin-chat-history-v1', '{bad json');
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
  assert.equal(s.getItem('qin-chat-history-v1:' + uidA.slice(0, 8)) != null, true, 'A 的历史独立分片保留');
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
    ready: true, halted: false, identity: { uid: 'host' },
    matchSession: { gameIndex: 3 }, gameRecorded: true,
    spectators: [sp, otherSp], chatSession: mainSession,
    ...(over.net || {})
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
    getGameOver: () => (over.gameOver !== undefined ? over.gameOver : true),
    getHud: () => (over.hud || hud),
    refreshChatGate: over.refreshChatGate || (() => { rec.refreshes++; }),
    persistTrustedUids: over.persistTrustedUids || (() => { rec.persists++; })
  };
  return { rec, net, hud, deps, sp, otherSp, mainSession, spSession, bridge: createChatBridge(deps) };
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
  const { rec, deps, net, sp } = h;
  const wrap = (patch) => createChatBridge({ ...deps, ...patch });
  const bridge = createChatBridge(deps);
  const host = wrap({ getNet: () => ({ ...net, modeRole: 'host' }) });
  const guest = wrap({ getNet: () => ({ ...net, modeRole: 'guest' }) });
  t28Reset(rec);

  // ① gateCtx().inInterGame：仅「有 matchSession + 已终局 + 已记账」同时成立才开
  assert.equal(bridge.gateCtx().inInterGame, expectInterGame, 'gateCtx 终局+记账条件');
  assert.equal(wrap({ getNet: () => ({ ...net, matchSession: null }) }).gateCtx().inInterGame, false, '无 matchSession 不可开');
  assert.equal(wrap({ getNet: () => ({ ...net, gameRecorded: false }) }).gateCtx().inInterGame, false, '未记账不可开');
  assert.equal(wrap({ getGameOver: () => false }).gateCtx().inInterGame, false, '未终局不可开');
  assert.equal(
    wrap({ getNet: () => ({ ...net, matchSession: {}, gameRecorded: true }), getGameOver: () => true })
      .gateCtx().inInterGame, true, '三项齐备必须开'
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
  wrap({ getGameOver: () => false }).relaySpectatorMessage(t28Msg(), sp);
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
  const deps = {
    getNet: () => liveNet,
    getGameOver: () => liveOver,
    getHud: () => liveHud,
    refreshChatGate: () => { h.rec.refreshes++; },
    persistTrustedUids: () => { h.rec.persists++; }
  };
  const bridge = createChatBridge(deps);
  liveHud = { ...h.hud, appendChatNotice: (t) => h.rec.notices.push('LIVE:' + t) };
  liveOver = false;
  liveNet = { ...h.net, modeRole: 'guest', gameRecorded: false };
  assert.equal(bridge.chatGateCtx().inInterGame, false, '跟随新 gameOver/gameRecorded');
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

ok('T-28 注入式负样本 2 · 坏 getNet 策略（未记账却已终局）被 gateCtx 判据拒绝', () => {
  assert.throws(
    () => assertBridgeContract(t28Harness({ net: { gameRecorded: false } })),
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

console.log(`\nCHAT: ${pass} passed`);
