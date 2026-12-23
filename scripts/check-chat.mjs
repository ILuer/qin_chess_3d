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

console.log(`\nCHAT: ${pass} passed`);
