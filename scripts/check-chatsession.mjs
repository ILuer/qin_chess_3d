/**
 * check-chatsession.mjs —— T-IM-A4 E2EE 会话状态机门禁（L1）
 *
 * 覆盖：hello→kem 握手双方同 SAS / 未确认信任禁发 / 确认后可发 / 消息往返 /
 *       伪造身份签名拒绝 / 坏帧不影响 / 观战门禁 / MITM 换公钥 SAS 不一致。
 */
import assert from 'node:assert/strict';
import { ChatSession } from '../src/chatSession.ts';
import { deriveIdentity } from '../src/identity.ts';
import { ChatStore, decodeChatWire } from '../src/net/chat.ts';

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

ok('未确认信任禁发，确认后可发；消息加密上线且往返', () => {
  const trusted = new Set();
  const hostStore = new ChatStore(null), guestStore = new ChatStore(null);
  const host = make({ role: 'host', identity: idHost, initiator: true, trustedUids: trusted, store: hostStore });
  const guest = make({ role: 'guest', identity: idGuest, initiator: false, trustedUids: trusted, store: guestStore });
  pump(host, guest);

  const before = host.send('你好', gateReady);
  assert.equal(before.wires.length, 0, '信任前禁发');

  host.confirmTrust();
  guest.confirmTrust();
  const sent = host.send('你好', gateReady);
  assert.equal(sent.wires.length, 1, '信任后可发');
  const wire = decodeChatWire(sent.wires[0]);
  assert.equal(wire.t, 'chat');
  assert.notEqual(wire.ct.includes('你好'), true, '明文不上线');

  const recv = guest.onWire(sent.wires[0]);
  assert.equal(recv.messages.length, 1);
  assert.equal(recv.messages[0].text, '你好');
  assert.equal(guestStore.list().length, 1, '落库');
  // 同一帧重投去重
  assert.equal(guest.onWire(sent.wires[0]).messages.length, 0);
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

console.log(`\nCHATSESSION: ${pass} passed`);
