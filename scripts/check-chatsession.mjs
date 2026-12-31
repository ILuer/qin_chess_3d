/**
 * check-chatsession.mjs —— T-IM-A4 E2EE 会话状态机门禁（L1）
 *
 * 覆盖：hello→kem 握手双方同 SAS / 握手即可发（TOFU，SAS 可选核验）/ 消息加密往返 /
 *       标记核验只影响徽章不影响收发 / 伪造身份签名拒绝 / 坏帧不影响 / 观战门禁 / MITM SAS 不一致。
 */
import assert from 'node:assert/strict';
import { ChatSession } from '../src/im/chatSession.ts';
import { establishSession, acceptSession, sasBindingDigest } from '../src/im/chatCrypto.ts';
import { deriveIdentity } from '../src/im/identity.ts';
import { ChatStore, decodeChatWire, encodeChatWire, CHAT_MAX_CT_LEN } from '../src/net/chat.ts';
import { createInboundRateLimiter, createBurstGuard } from '../src/shared/rateLimit.ts';
import { decodeMoveWire, decodeMatchWire } from '../src/net/match.ts';
import { Outbox, outboxKeyOf, outboxBackoffMs, DELIVERY_STATES } from '../src/im/outbox.ts';
import { directConversationId, makeDirectConversation } from '../src/im/conversationModel.ts';

class MemStore {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, v); }
  removeItem(k) { this.m.delete(k); }
}

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

const idHost = deriveIdentity('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
const idGuest = deriveIdentity('legal winner thank year wave sausage worth useful legal winner thank yellow');
const idSpec = deriveIdentity('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong');
const gateReady = { connected: true, halted: false, ready: true, inInterGame: false };

function make(opts) {
  return new ChatSession({
    role: opts.role, identity: opts.identity, nick: opts.nick || '玩家',
    gameIndex: 1, initiator: !!opts.initiator,
    trustedUids: opts.trustedUids || new Set(), store: opts.store || new ChatStore(null)
  });
}

/** 把两实例用 wires 互泵至静默（模拟双方 qin-chat 通道直连）。 */
function pump(a, b, maxRounds = 10) {
  const log = { aSas: null, bSas: null };
  const deliver = (srcOut, dest) => {
    const back = [];
    for (const w of srcOut.wires) {
      const o = dest.onWire(w);
      for (const e of o.events) if (e.kind === 'ready') {
        if (dest === b) log.bSas = e.sas; else log.aSas = e.sas;
      }
      back.push(...o.wires);
    }
    return back;
  };
  let toB = a.start().wires;
  for (let r = 0; r < maxRounds && toB.length; r++) {
    const toA = deliver({ wires: toB }, b);
    toB = deliver({ wires: toA }, a);
  }
  return log;
}

console.log('── T-IM-A4 · E2EE 会话状态机门禁 ──');

ok('两实例握手：双方得到相同的 SAS', () => {
  const host = make({ role: 'host', identity: idHost, initiator: true });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  const log = pump(host, guest);
  assert.ok(log.aSas, 'host 有 SAS');
  assert.ok(log.bSas, 'guest 有 SAS');
  assert.equal(log.aSas, log.bSas, 'SAS 必须一致');
  assert.equal(host.isReady && guest.isReady, true);
});

ok('握手即可发（TOFU）；SAS 核验可选，消息加密上线且往返', () => {
  const trusted = new Set();
  const hostStore = new ChatStore(null), guestStore = new ChatStore(null);
  const host = make({ role: 'host', identity: idHost, initiator: true, trustedUids: trusted, store: hostStore });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false, trustedUids: trusted, store: guestStore });
  pump(host, guest);

  // 未核验 SAS 也能发言（死锁修复点）：会话密钥建立即可，加密不受影响。
  assert.equal(host.canSend, true, '握手后即可发，无需 SAS 核验');
  assert.equal(host.isVerified, false, '此时对方尚未核验');
  const sent = host.send('你好', gateReady);
  assert.equal(sent.wires.length, 1, '未核验也能发');
  const wire = decodeChatWire(sent.wires[0]);
  assert.equal(wire.t, 'chat');
  assert.notEqual(wire.ct.includes('你好'), true, '明文不上线');

  const recv = guest.onWire(sent.wires[0]);
  assert.equal(recv.messages.length, 1);
  assert.equal(recv.messages[0].text, '你好');
  assert.equal(guestStore.list().length, 1, '落库');
  // 同一帧重投去重
  assert.equal(guest.onWire(sent.wires[0]).messages.length, 0);

  // 标记核验：写 uid 入信任表 + 徽章变化，但发送能力不变（核验非门槛）。
  host.confirmTrust();
  assert.equal(host.isVerified, true, '核验后徽章为已核验');
  assert.equal(trusted.has(idGuest.uid), true, 'uid 入信任表');
  const after = host.send(' again', gateReady);
  assert.equal(after.wires.length, 1, '核验不影响继续发言');
});

ok('身份迟到不死锁：同一实例 construct 无身份 → setIdentity → kick 补发握手（真实代码路径）', () => {
  const trusted = new Set();
  const host = make({ role: 'host', identity: idHost, initiator: true, trustedUids: trusted });
  // 被动方先以无身份构造（模拟用户先进对局、后设恢复码），真实代码不会重建实例。
  const guest = make({ role: 'guest', identity: null, initiator: false, trustedUids: trusted });
  const hello = host.start().wires;

  // 无身份收到 hello：不抛异常、不产生 kem，但记住对方身份。
  const waitOut = guest.onWire(hello[0]);
  assert.equal(waitOut.wires.length, 0, '无身份不产生握手帧');
  assert.equal(guest.isReady, false, '尚未就绪');

  // 🔴 真实路径：只注入身份、不重建实例；kick 必须用同一实例续接完成握手。
  guest.setIdentity(idGuest);
  const g1 = guest.kick();
  assert.equal(g1.wires.length, 2, '注入身份后 kick 回 hello+kem');
  assert.equal(guest.isReady, true, '被动方就绪');

  // 发起方消费 hello+kem 完成握手，双方 SAS 一致。
  let hostSas = null;
  for (const w of g1.wires) {
    const o = host.onWire(w);
    for (const e of o.events) if (e.kind === 'ready') hostSas = e.sas;
  }
  assert.equal(hostSas, guest.sasCode, '双方 SAS 一致');
  assert.equal(host.isReady, true, '发起方就绪');
});

ok('握手帧重发不漂移 SAS：通道未 open 首帧丢弃后原样重发仍得同一会话密钥', () => {
  const host = make({ role: 'host', identity: idHost, initiator: true });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });

  // host 首帧 hello 被"通道未 open"丢弃（只 kick 不发）。
  const h1 = host.kick().wires;
  assert.equal(h1.length, 1);
  // 看门狗重发：拿到缓存的同一帧。
  const h2 = host.kick().wires;
  assert.equal(h2.length, 1, '未 ready 时重发 hello');
  assert.equal(h2[0], h1[0], '重发的是缓存的同一帧（非重新签名）');

  // guest 收到 hello → 回 hello+kem；kem 首帧同样"丢弃"，被动方 ready 后重发缓存帧。
  const g1 = [];
  for (const w of h2) g1.push(...guest.onWire(w).wires);
  assert.equal(g1.length, 2);
  const g2 = [];
  for (const w of h2) g2.push(...guest.onWire(w).wires);  // 收到重发 hello → 回缓存 hello+kem
  assert.equal(g2.length, 2, '被动方 ready 后收到重发 hello 回缓存两帧');
  assert.deepEqual(g2, g1, '重发帧字节一致，SAS 不漂移');

  let hostSas = null;
  for (const w of g2) {
    const o = host.onWire(w);
    for (const e of o.events) if (e.kind === 'ready') hostSas = e.sas;
  }
  assert.equal(hostSas, guest.sasCode, '重发后双方 SAS 仍一致');
  assert.equal(host.isReady, true);
});

ok('伪造身份签名（UID 与公钥不匹配）被拒', () => {
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  const forged = {
    v: 1, t: 'hello', from: 'host', uid: idHost.uid, nick: '假冒',
    sp: Buffer.from(idGuest.signPk).toString('base64url'),
    kp: Buffer.from(idHost.kemPk).toString('base64url'),
    sig: Buffer.from(new Uint8Array(3309)).toString('base64url')
  };
  const out = guest.onWire(JSON.stringify(forged));
  assert.equal(out.wires.length, 0, '伪造 hello 不产生 kem');
  assert.ok(out.events.some(e => e.text.includes('校验失败') || e.text.includes('拒绝')));
});

ok('坏帧不给信任、不产生密钥帧', () => {
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  const out = guest.onWire('not-json');
  assert.equal(out.wires.length, 0);
  assert.equal(out.messages.length, 0);
  assert.ok(out.events.some(e => e.text.includes('无法识别')));
});

ok('观战身份：对局中禁发，局间窗口可发（需先建立会话+信任）', () => {
  const host = make({ role: 'host', identity: idHost, initiator: true });
  const spec = make({ role: 'spectator', identity: idGuest, initiator: false });
  pump(host, spec);
  host.confirmTrust(); spec.confirmTrust();
  const inGame = spec.send('对局中发言', gateReady);
  assert.equal(inGame.wires.length, 0, '观战对局中禁言');
  const between = spec.send('局间发言', { ...gateReady, inInterGame: true });
  assert.equal(between.wires.length, 1, '局间可发言');
});

ok('未设置身份：会话不可用并提示', () => {
  const host = make({ role: 'host', identity: null, initiator: true });
  const out = host.start();
  assert.equal(out.wires.length, 0);
  assert.ok(out.events.some(e => e.text.includes('未设置身份')));
});

ok('观战 relay 中转：观众→host→guest 解密往返、身份保留、明文不上线', () => {
  // 两条链路：host↔guest（主）+ host↔spectator（观众席），host 各自持有独立会话。
  const hMain = make({ role: 'host', identity: idHost, initiator: true });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  const hSpec = make({ role: 'host', identity: idHost, initiator: true });
  const spec = make({ role: 'spectator', identity: idSpec, initiator: false });
  pump(hMain, guest); pump(hSpec, spec);
  hMain.confirmTrust(); guest.confirmTrust();

  // 观众局间发言 → 产出 relay 帧（不是 chat 帧），明文不上线。
  const gate = { ...gateReady, inInterGame: true };
  const fromSpec = spec.send('大家好，我是观众', gate);
  assert.equal(fromSpec.wires.length, 1);
  assert.equal(decodeChatWire(fromSpec.wires[0]).t, 'relay');
  assert.notEqual(fromSpec.wires[0].includes('大家好'), true);

  // host 观众链路收到 relay → 解密成来源=spectator 的消息。
  const atHost = hSpec.onWire(fromSpec.wires[0]);
  assert.equal(atHost.messages.length, 1, 'host 解出观众消息');
  const m = atHost.messages[0];
  assert.equal(m.from, 'spectator');
  assert.equal(m.text, '大家好，我是观众');
  assert.equal(m.mine, false);

  // host 用 host↔guest 主会话把消息重加密成 chat 帧 → guest 可解，身份保留。
  const relayWire = hMain.relayChat(m);
  assert.ok(relayWire, 'host 产出中转 chat 帧');
  assert.notEqual(relayWire.includes('大家好'), true, '中转仍为密文');
  const atGuest = guest.onWire(relayWire);
  assert.equal(atGuest.messages.length, 1, 'guest 收到中转消息');
  assert.equal(atGuest.messages[0].text, '大家好，我是观众');
  assert.equal(atGuest.messages[0].from, 'spectator', '来源身份保留为观战');

  // 非 host 的 relayChat 一律拒绝（观众无中转职责）。
  assert.equal(spec.relayChat(m), null);
});

ok('回归：刷新/重连后新会话 seq 从 0 起不被旧历史去重键误杀；自己发的消息也落库', () => {
  const storage = new MemStore();
  const gate = { ...gateReady };
  const mkPair = () => {
    const storeA = new ChatStore(storage, idHost.storageKey, idHost.uid);
    const storeB = new ChatStore(storage, idGuest.storageKey, idGuest.uid);
    const host = make({ role: 'host', identity: idHost, initiator: true, store: storeA });
    const guest = make({ role: 'guest', identity: idGuest, initiator: false, store: storeB });
    pump(host, guest);
    return { host, guest, storeA, storeB };
  };
  const p1 = mkPair();
  const h1 = p1.host.send('hello-1', gate);
  p1.guest.onWire(h1.wires[0]);
  assert.equal(p1.storeA.list().length, 1, 'host 自己发的消息也要落库');
  const g1 = p1.guest.send('reply-1', gate);
  p1.host.onWire(g1.wires[0]);
  assert.equal(p1.storeB.list().length, 2, 'guest 既有自己发的也有收到的');

  // 模拟刷新：同一 storage 重新构造 store（seen 带旧键），新 ChatSession seq 从 0 起
  const p2 = mkPair();
  assert.equal(p2.storeA.list().length, 2, '刷新后历史可读');
  const h2 = p2.host.send('hello-2', gate);
  const recvG = p2.guest.onWire(h2.wires[0]);
  assert.deepEqual(recvG.messages.map(m => m.text), ['hello-2'], '新会话首条不得被旧键吞掉');
  const g2 = p2.guest.send('reply-2', gate);
  const recvH = p2.host.onWire(g2.wires[0]);
  assert.deepEqual(recvH.messages.map(m => m.text), ['reply-2'], '反向同样不被吞');
});

ok('回归：帧内 uid/nick 与 hello 验签身份不符 → 拒收并提示', () => {
  const host = make({ role: 'host', identity: idHost, initiator: true });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  pump(host, guest);
  const sent = guest.send('冒充测试', gateReady);
  const w = decodeChatWire(sent.wires[0]);
  const fake = { ...w, uid: idSpec.uid, nick: '假名' };
  const out = host.onWire(encodeChatWire(fake));
  assert.equal(out.messages.length, 0, '身份不符必须丢弃');
  assert.ok(out.events.some(e => e.text.includes('身份')), '给出提示');
});

console.log('── A-09 / B3 · outbox 与会话/联系人视图结构预留门禁（正样本 / 注入式负样本） ──');

const B3_KEY = 'im-outbox-b3-test-v1';
const b3UidA = 'a'.repeat(32);
const b3UidB = 'b'.repeat(32);
const b3Draft = (over = {}) => ({
  uid: b3UidA, from: 'host', seq: 1, ts: 1000,
  conversationId: directConversationId(b3UidB), peerUid: b3UidB,
  payloadSummary: '好棋', ...over
});
const b3Storage = (mem) => ({
  getItem: (k) => mem.getItem(k),
  setItem: (k, v) => mem.setItem(k, v),
  removeItem: (k) => mem.removeItem(k)
});

/** 同一判据：注入好实现全项通过；注入坏实现 / 坏持久化必须报警（不写盘、不改既有 ChatSession）。 */
function assertOutboxContract(make) {
  const mem = new MemStore();
  const storage = b3Storage(mem);
  const box = make(storage, B3_KEY);

  // ① 去重口径 = ChatStore.key；同键重投被拒，跨会话 seq 复用但 ts 不同放行
  const e1 = box.enqueue(b3Draft(), 1000);
  assert.equal(outboxKeyOf(e1), `${b3UidA}:host:1:1000`, '去重键与 ChatStore.key 口径一致');
  assert.equal(box.enqueue(b3Draft(), 1001), null, '重复入队必须被去重');
  assert.equal(box.size(), 1);
  assert.ok(box.enqueue(b3Draft({ seq: 0, ts: 2000, payloadSummary: '新会话' }), 2000), '跨会话 seq 复用不被旧键误杀');
  assert.equal(box.size(), 2);

  // ② pending → sent → delivered；非法跃迁被拒；注入持久化跨实例恢复
  assert.throws(() => box.markDelivered(e1), /非法状态跃迁/, 'pending 不得直接 delivered');
  assert.equal(box.markSent(e1, 1100), true);
  assert.equal(box.list('sent').length, 1, 'list(state) 按状态过滤');
  assert.equal(box.list('pending').length, 1);
  assert.throws(() => box.markSent(e1, 1150), /非法状态跃迁/, 'sent 不得重复 markSent');
  assert.equal(box.markDelivered(e1, 1200), true, 'sent → delivered');
  assert.throws(() => box.markFailed(e1, '迟到的失败', 1250), /非法状态跃迁/, 'delivered 终态不得回退');
  assert.deepEqual([...DELIVERY_STATES], ['pending', 'sent', 'delivered', 'failed']);
  const reloaded = make(storage, B3_KEY);
  assert.equal(reloaded.size(), 2, '注入式持久化跨实例恢复');
  assert.equal(reloaded.list('delivered').length, 1);

  // ③ 失败重试退避 + maxAttempts 上限
  const e2 = reloaded.list('pending')[0];
  assert.equal(reloaded.markFailed(e2, '通道未就绪', 2100), true);
  assert.equal(reloaded.list('failed')[0].lastError, '通道未就绪');
  assert.deepEqual(reloaded.retryDue(2100, 2), [], '退避未到期不得重试');
  const due1 = reloaded.retryDue(2100 + outboxBackoffMs(0), 2);
  assert.equal(due1.length, 1, '退避到期回到 pending');
  assert.equal(due1[0].state, 'pending');
  assert.equal(due1[0].attempts, 0);
  assert.equal(reloaded.markSent(due1[0], 3200), true);
  assert.equal(reloaded.markFailed(due1[0], '超时', 3300), true);
  const due2 = reloaded.retryDue(3300 + outboxBackoffMs(1), 2);
  assert.equal(due2.length, 1, '第二次重试仍放行');
  assert.equal(reloaded.markSent(due2[0], 5600), true);
  assert.equal(reloaded.markFailed(due2[0], '仍超时', 5700), true);
  assert.equal(reloaded.list('failed')[0].attempts, 2);
  assert.deepEqual(reloaded.retryDue(5700 + outboxBackoffMs(2), 2), [], '超重试上限必须拒绝重投');
  assert.equal(reloaded.list('failed')[0].state, 'failed', '超上限条目保持 failed');

  // ④ prune 上限：优先剔除已送达，保留未完成，并释放去重键
  assert.equal(reloaded.prune(1), 1, 'prune 应剔除超上限条目');
  assert.equal(reloaded.size(), 1);
  assert.equal(reloaded.list()[0].state, 'failed', '优先剔除已送达条目，保留未完成');
  assert.ok(reloaded.enqueue(b3Draft(), 9800), '被 prune 剔除的去重键可重新入队');
}

ok('B3 正样本 1 · Outbox 全项契约通过（去重 / pending→sent→delivered / 重试上限 / prune / 持久化）', () => {
  assertOutboxContract((s, k) => new Outbox(s, k));
});

ok('B3 正样本 2 · 零注入纯内存模式：去重、状态流转、prune 与 list(state) 不触持久化', () => {
  const box = new Outbox(null);
  const e = box.enqueue(b3Draft(), 1000);
  assert.equal(e.state, 'pending');
  assert.equal(box.enqueue(b3Draft()), null);
  assert.equal(box.markSent(e, 1100), true);
  assert.equal(box.markDelivered(e, 1200), true);
  assert.equal(box.list('delivered').length, 1);
  assert.equal(box.prune(0), 1);
  assert.equal(box.size(), 0);
});

ok('B3 正样本 3 · 与 ChatStore.key 跨模块口径一致（同键同去重、跨会话 seq 复用不误杀）', () => {
  const chatStore = new ChatStore(null);
  const box = new Outbox(null);
  const msg = (seq, ts) => ({
    from: 'host', uid: b3UidA, uidShort: b3UidA.slice(0, 8), nick: '棋友甲',
    text: '消息', seq, gameIndex: 1, ts, mine: true
  });
  assert.equal(chatStore.add(msg(1, 1000)), true);
  assert.equal(chatStore.add(msg(1, 1000)), false);
  assert.equal(box.enqueue({ ...b3Draft(), seq: 1, ts: 1000 }) !== null, true);
  assert.equal(box.enqueue({ ...b3Draft(), seq: 1, ts: 1000 }), null);
  assert.equal(chatStore.add(msg(0, 2000)), true, 'ChatStore 跨会话 seq 复用放行');
  assert.ok(box.enqueue({ ...b3Draft(), seq: 0, ts: 2000 }), 'Outbox 跨会话 seq 复用放行');
  assert.equal(box.size(), chatStore.size());
});

ok('B3 正样本 4 · conversationModel 以 uid 为主键、与 gameIndex 解耦，可直接作为 outbox 目标', () => {
  const conv = makeDirectConversation(b3UidB, { uid: b3UidB, nick: '棋友乙' });
  assert.equal(conv.id, `direct:${b3UidB}`);
  assert.equal(conv.kind, 'direct');
  assert.equal(conv.peerUid, b3UidB);
  assert.equal(conv.contact.uid, b3UidB);
  assert.equal('gameIndex' in conv, false, '会话视图不绑定对局编号');
  const entry = new Outbox(null).enqueue({ ...b3Draft(), conversationId: conv.id, peerUid: conv.peerUid }, 1000);
  assert.equal(entry.conversationId, conv.id);
  assert.equal(entry.peerUid, conv.peerUid);
  assert.throws(() => directConversationId(''), /合法 peerUid/);
});

ok('B3 正样本 5 · 换注入式持久化适配器仍守同一判据（无全局 localStorage 依赖）', () => {
  assertOutboxContract((s, k) => new Outbox({
    getItem: (x) => s.getItem(x),
    setItem: (x, v) => s.setItem(x, String(v)),
    removeItem: (x) => s.removeItem(x)
  }, k));
});

ok('B3 注入式负样本 1 · 重复入队不去重的实现被同一判据拒绝', () => {
  class NoDedupeOutbox extends Outbox {
    enqueue(draft, now = 0) { this.seen.clear(); return super.enqueue(draft, now); }
  }
  assert.throws(() => assertOutboxContract((s, k) => new NoDedupeOutbox(s, k)), /重复入队必须被去重/);
});

ok('B3 注入式负样本 2 · 允许非法状态跃迁的实现被同一判据拒绝', () => {
  class PermissiveOutbox extends Outbox {
    markDelivered(target, now = 0) {
      const k = typeof target === 'string' ? target : outboxKeyOf(target);
      const next = this.entries.map((e) => outboxKeyOf(e) === k ? { ...e, state: 'delivered', updatedAt: now } : e);
      this.commit(next, new Set(this.seen));
      return true;
    }
  }
  assert.throws(() => assertOutboxContract((s, k) => new PermissiveOutbox(s, k)), /pending 不得直接 delivered/);
});

ok('B3 注入式负样本 3 · 忽略 maxAttempts 重试上限的实现被同一判据拒绝', () => {
  class NoCapOutbox extends Outbox {
    retryDue(now) { return super.retryDue(now, Number.MAX_SAFE_INTEGER); }
  }
  assert.throws(() => assertOutboxContract((s, k) => new NoCapOutbox(s, k)), /超重试上限必须拒绝重投/);
});

ok('B3 注入式负样本 4 · 坏持久化注入（接口不全 / 坏 JSON / 非法条目 / 重复键 / 写失败 / 静默不写）必须被拒', () => {
  assert.throws(() => new Outbox({}), /持久化注入非法/);
  const badJson = { getItem: () => '{bad', setItem() {}, removeItem() {} };
  assert.throws(() => new Outbox(badJson, B3_KEY), /JSON 损坏/);
  const badEntry = { getItem: () => JSON.stringify([{ uid: 'x' }]), setItem() {}, removeItem() {} };
  assert.throws(() => new Outbox(badEntry, B3_KEY), /条目字段不合法/);
  const good = new Outbox(null);
  const e = good.enqueue(b3Draft(), 1000);
  const dupBlob = JSON.stringify([e, e]);
  assert.throws(() => new Outbox({ getItem: () => dupBlob, setItem() {}, removeItem() {} }, B3_KEY), /重复去重键/);
  const mem = new MemStore();
  const thrower = { ...b3Storage(mem), setItem: () => { throw new Error('quota'); } };
  const box = new Outbox(thrower, B3_KEY);
  assert.throws(() => box.enqueue(b3Draft()), /持久化写入失败/);
  assert.equal(box.size(), 0, '写入失败内存态回滚');
  assert.throws(
    () => assertOutboxContract((s, k) => new Outbox({ ...s, setItem: () => {} }, k)),
    /注入式持久化跨实例恢复/
  );
});

// ── C5 / C6 / G4：聊天帧长度上限（hello 字段定长 + 总长上限）与入站令牌桶行为门禁 ──
ok('C5: hello 身份字段超长（sp/kp/sig）必须在验签前拒收', () => {
  const uid = 'a'.repeat(32);
  const mk = (over) => JSON.stringify({
    v: 1, t: 'hello', from: 'guest', uid, nick: '玩家',
    sp: 'AAAA', kp: 'AAAA', sig: 'AAAA', ...over
  });
  assert.ok(decodeChatWire(mk({})), '正常长度的 hello 应可解码');
  assert.equal(decodeChatWire(mk({ sp: 'A'.repeat(5000) })), null, 'sp 超长必须拒收');
  assert.equal(decodeChatWire(mk({ kp: 'A'.repeat(3000) })), null, 'kp 超长必须拒收');
  assert.equal(decodeChatWire(mk({ sig: 'A'.repeat(9000) })), null, 'sig 超长必须拒收');
});

ok('G4: CHAT_MAX_CT_LEN 行为断言 —— 密文 ct 超 4096 字符一律拒收（chat/voice/kem/relay）', () => {
  const uid = 'c'.repeat(32);
  const bigCt = 'A'.repeat(CHAT_MAX_CT_LEN + 1);
  const okCt = 'A'.repeat(CHAT_MAX_CT_LEN);
  assert.ok(decodeChatWire(JSON.stringify({ v: 1, t: 'kem', from: 'guest', ct: okCt })), '边界长度 ct 应可解码');
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'kem', from: 'guest', ct: bigCt })), null, 'kem ct 超限必须拒收');
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'chat', from: 'host', uid, nick: '玩家', seq: 1, gameIndex: 1, ts: 1, ct: bigCt })), null, 'chat ct 超限必须拒收');
  const hugeVoiceCt = 'A'.repeat(200_000);
  assert.equal(decodeChatWire(JSON.stringify({ v: 1, t: 'voice', from: 'host', uid, nick: '玩家', seq: 1, gameIndex: 1, ts: 1, durMs: 100, ct: hugeVoiceCt })), null, 'voice ct 超语音字节上限必须拒收');
});

ok('C6: decodeChatWire / decodeMoveWire / decodeMatchWire 超总长帧先拒后 parse', () => {
  const huge = '{"v":1,"t":"chat","from":"host","x":"' + 'A'.repeat(600_000) + '"}';
  assert.equal(decodeChatWire(huge), null, '聊天帧超总长必须拒收');
  const moveHuge = '{"t":"move","m":{},"h":"' + 'A'.repeat(600_000) + '"}';
  assert.equal(decodeMoveWire(moveHuge), null, '旧走法信封超总长必须拒收');
  assert.equal(decodeMatchWire(moveHuge), null, '走法帧超总长必须拒收');
  assert.equal(decodeMoveWire(''), null);
  assert.equal(decodeChatWire(''), null);
});

ok('G4: createInboundRateLimiter 令牌桶行为（突发 5 / 每秒回 5 / 非法时间拒）', () => {
  const lim = createInboundRateLimiter(5, 5);
  for (let i = 0; i < 5; i++) assert.equal(lim.tryTake(1000), true, `第 ${i + 1} 帧应放行`);
  assert.equal(lim.tryTake(1000), false, '突发额度用尽必须限流');
  assert.equal(lim.tryTake(1200), true, '0.2s × 5/s = 1 令牌，应恢复 1 次');
  assert.equal(lim.tryTake(1200), false, '仅恢复 1 次');
  assert.equal(lim.tryTake(NaN), false, '非法时间必须拒绝');
  const tight = createInboundRateLimiter(1, 0);
  assert.equal(tight.tryTake(0), true);
  assert.equal(tight.tryTake(999999), false, 'refill=0 不得恢复');
});

ok('C5: hello 握手帧同样计令牌（刷 hello 不再免费触发 ML-DSA 验签与转发放大）', () => {
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  const uid = 'b'.repeat(32);
  const hello = JSON.stringify({ v: 1, t: 'hello', from: 'host', uid, nick: '房主', sp: 'AAAA', kp: 'AAAA', sig: 'AAAA' });
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const out = guest.onWire(hello);
    seen.push(out.events.map(e => e.text).join('|'));
  }
  assert.ok(!/限流/.test(seen[0]), '首帧不应被限流');
  assert.ok(/限流/.test(seen[5]), '第 6 帧 hello 必须被令牌桶限流丢弃');
});

ok('C9: createBurstGuard 固定窗口突发闸（1s 窗口内超限即拒，跨窗口重置，非法时间拒）', () => {
  const g = createBurstGuard(3, 1000);
  assert.equal(g.allow(0), true);
  assert.equal(g.allow(100), true);
  assert.equal(g.allow(200), true);
  assert.equal(g.allow(300), false, '窗口内第 4 帧必须拒绝');
  assert.equal(g.allow(1000), true, '进入下一窗口重置计数');
  assert.equal(g.allow(NaN), false, '非法时间必须拒绝');
});


// ── C7：SAS 绑定双方身份公钥（防 MITM 换钥） ───────────────────────────────
ok('C7: sasBindingDigest 顺序无关、随 uid/signPk 变化；绑定后 SAS 随之变化', () => {
  const a = sasBindingDigest([{ uid: idHost.uid, signPk: idHost.signPk }, { uid: idGuest.uid, signPk: idGuest.signPk }]);
  const b = sasBindingDigest([{ uid: idGuest.uid, signPk: idGuest.signPk }, { uid: idHost.uid, signPk: idHost.signPk }]);
  assert.deepEqual(Array.from(a), Array.from(b), '与身份输入顺序无关（两侧独立排序一致）');
  const c = sasBindingDigest([{ uid: idHost.uid, signPk: idHost.signPk }, { uid: idSpec.uid, signPk: idSpec.signPk }]);
  assert.notDeepEqual(Array.from(a), Array.from(c), '换对端身份摘要必须变化');
  // 同一 KEM 密文：带绑定 vs 不带绑定 vs 换绑定，SAS 必须不同
  const est = establishSession(idGuest.kemPk);
  const s0 = acceptSession(est.kemCt, idGuest.kemSk).sas;
  const s1 = acceptSession(est.kemCt, idGuest.kemSk, a).sas;
  const s2 = acceptSession(est.kemCt, idGuest.kemSk, c).sas;
  assert.notEqual(s0, s1, 'C7: 绑定身份摘要后 SAS 必须变化（证明绑定进入 SAS）');
  assert.notEqual(s1, s2, 'C7: 换身份绑定 SAS 必须不同');
  assert.equal(acceptSession(est.kemCt, idGuest.kemSk, a).sas, s1, '同 binding 确定性一致');
});
ok('C7: 真实握手双方 SAS 仍一致（两侧用同一身份绑定派生）', () => {
  const host = make({ role: 'host', identity: idHost, initiator: true });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  const log = pump(host, guest);
  assert.ok(log.aSas && log.aSas === log.bSas, 'C7 绑定后双方 SAS 必须一致');
  assert.equal(host.sasCode, guest.sasCode);
});

ok('C7: hello 带一次性 nonce、kem 回显该 nonce；重放/串接的旧 kem 被发起方拒绝', () => {
  const host = make({ role: 'host', identity: idHost, initiator: true });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false });
  const hHello = host.start().wires[0];
  const n1 = decodeChatWire(hHello).n;
  assert.equal(typeof n1, 'string', 'C7：hello 必须携带握手 nonce');
  assert.ok(n1.length >= 8, 'nonce 长度下限');
  const gOut = guest.onWire(hHello);
  const gHello = gOut.wires.find(w => decodeChatWire(w).t === 'hello');
  const gKem = gOut.wires.find(w => decodeChatWire(w).t === 'kem');
  assert.equal(decodeChatWire(gKem).n, n1, 'C7：kem 必须原样回显 hello 的 nonce');
  host.onWire(gHello);
  const done = host.onWire(gKem);
  assert.equal(host.isReady && guest.isReady, true, 'nonce 匹配时握手应成功');
  assert.ok(done.events.some(e => e.kind === 'ready'), '发起方应收到 ready 事件');
  // 新发起方（不同 nonce）收到旧 kem：必须拒绝且不就绪
  const host2 = make({ role: 'host', identity: idHost, initiator: true });
  const guest2 = make({ role: 'guest', identity: idGuest, initiator: false });
  const h2Hello = host2.start().wires[0];
  const n2 = decodeChatWire(h2Hello).n;
  assert.notEqual(n2, n1, 'C7：每次握手 nonce 必须不同');
  const g2Out = guest2.onWire(h2Hello);
  const g2Hello = g2Out.wires.find(w => decodeChatWire(w).t === 'hello');
  host2.onWire(g2Hello);
  const replay = host2.onWire(gKem); // 旧 kem（n=n1）投给新握手（n=n2）
  assert.equal(host2.isReady, false, 'C7：重放旧 kem 不得就绪');
  assert.ok(replay.events.some(e => /nonce|不匹配/.test(e.text)), 'C7：nonce 不匹配须给出提示');
});
ok('C7: decodeChatWire 校验 nonce 字段格式并拒收未知字段/超长 nonce', () => {
  const mkHello = (n) => JSON.stringify({ v: 1, t: 'hello', from: 'host', uid: 'a'.repeat(32), nick: '房主', sp: 'AAAA', kp: 'AAAA', sig: 'AAAA', ...(n === undefined ? {} : { n }) });
  assert.ok(decodeChatWire(mkHello('abcdefgh')), '合法 nonce（>=8 字符）可解码');
  assert.equal(decodeChatWire(mkHello('short')), null, '过短 nonce 拒收');
  assert.equal(decodeChatWire(mkHello('A'.repeat(65))), null, '过长 nonce 拒收');
  assert.equal(decodeChatWire(mkHello('bad+char!')), null, '非 base64url 字符拒收');
  const extra = JSON.stringify({ v: 1, t: 'hello', from: 'host', uid: 'a'.repeat(32), nick: '房主', sp: 'AAAA', kp: 'AAAA', sig: 'AAAA', zzz: 1 });
  assert.equal(decodeChatWire(extra), null, 'hello 夹带未知字段必须拒收');
  const kemOk = JSON.stringify({ v: 1, t: 'kem', from: 'guest', ct: 'AQID', n: 'abcdefgh' });
  assert.equal(decodeChatWire(kemOk).n, 'abcdefgh', 'kem 可带 nonce');
  const relayWithN = JSON.stringify({ v: 1, t: 'relay', from: 'spectator', ct: 'AQID', n: 'abcdefgh' });
  assert.equal(decodeChatWire(relayWithN), null, 'relay 不得夹带 nonce 字段');
});

console.log(`\nCHATSESSION: ${pass} passed`);
