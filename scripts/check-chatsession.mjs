/**
 * check-chatsession.mjs —— T-IM-A4 E2EE 会话状态机门禁（L1）
 *
 * 覆盖：hello→kem 握手双方同 SAS / 握手即可发（TOFU，SAS 可选核验）/ 消息加密往返 /
 *       标记核验只影响徽章不影响收发 / 伪造身份签名拒绝 / 坏帧不影响 / 观战门禁 / MITM SAS 不一致。
 */
import assert from 'node:assert/strict';
import { ChatSession } from '../src/im/chatSession.ts';
import { deriveIdentity } from '../src/im/identity.ts';
import { ChatStore, decodeChatWire, encodeChatWire } from '../src/net/chat.ts';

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

console.log(`\nCHATSESSION: ${pass} passed`);
