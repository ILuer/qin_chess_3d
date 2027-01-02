/**
 * check-transport.mjs —— 公共信令传输层门禁
 *
 * 覆盖：MQTT 报文编解码 / 剩余长度 / 分包粘包 / 帧密封解封往返 /
 *       篡改与错密钥拒绝 / envelope / 帧加密不含明文 SDP / 假 socket 端到端收发。
 * 不触网（注入假 socket），node 可直接断言。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  encodeRemainingLength, decodeRemainingLength, encodeConnect, encodeSubscribe,
  encodePublish, encodePingReq, decodePacket, MqttClient
} from '../src/net/mqtt.ts';
import {
  DEFAULT_BROKERS, deriveFrameKey, roomTopic, sealFrame, openFrame,
  clientNonce, encodeEnvelope, decodeEnvelope, MqttSignalTransport, SIG_CTRL_HELLO
} from '../src/net/signalTransport.ts';
import { utf8Decode, utf8Encode } from '../src/net/bin.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
const roomId = 'a'.repeat(32);
const secret = 'A'.repeat(43); // base64url 32B 近似（deriveFrameKey 只需 ≥16B）
const rnd = (fill) => (n) => new Uint8Array(n).fill(fill);

console.log('── 公共信令传输层门禁 ──');

ok('MQTT 剩余长度编解码往返（1/2/3 字节边界）', () => {
  for (const n of [0, 1, 127, 128, 255, 256, 16383, 16384, 268435455]) {
    const enc = encodeRemainingLength(n);
    const dec = decodeRemainingLength(enc);
    assert.deepEqual(dec, [n, enc.length], 'len=' + n);
  }
  assert.equal(decodeRemainingLength(new Uint8Array([0x80, 0x80, 0x80, 0x80])), null, '超 4 字节非法');
});

ok('CONNECT / SUBSCRIBE / PUBLISH / PING 报文类型正确', () => {
  assert.equal(encodeConnect('qin')[0], 0x10);
  assert.equal(encodeSubscribe('t')[0], 0x82);
  assert.equal(encodePublish('t', utf8Encode('hi'))[0], 0x30);
  assert.deepEqual(Array.from(encodePingReq()), [0xc0, 0x00]);
  assert.equal(utf8Decode(encodeConnect('cid')).includes('MQTT'), true);
});

ok('CONNECT 报文必须含 clientId payload（缺失会被公共 broker 直接断链）', () => {
  const cid = 'qin-signal-client-42';
  const pkt = encodeConnect(cid, 30);
  // MQTT 3.1.1：variable header 之后必须跟 Client Identifier payload
  const tail = pkt.subarray(pkt.length - utf8Encode(cid).length);
  assert.equal(utf8Decode(tail), cid, 'clientId 必须拼在 CONNECT 末尾');
  const rl = decodeRemainingLength(pkt, 1);
  assert.ok(rl, '剩余长度可解析');
  assert.equal(1 + rl[1] + rl[0], pkt.length, '剩余长度必须覆盖整个 payload');
  // 用 decodePacket 反向确认 clientId 被纳入长度而非漏拼
  assert.equal(utf8Decode(encodeConnect('LEAKED-CID')).includes('LEAKED-CID'), true);
});

ok('decodePacket 解析 PUBLISH 往返（topic + payload）', () => {
  const pkt = encodePublish('qin-chess/v1/abc', utf8Encode('hello'));
  const parsed = decodePacket(pkt);
  assert.ok(parsed);
  assert.equal(parsed.packet.type, 'publish');
  if (parsed.packet.type === 'publish') {
    assert.equal(parsed.packet.topic, 'qin-chess/v1/abc');
    assert.equal(utf8Decode(parsed.packet.payload), 'hello');
  }
  assert.equal(parsed.total, pkt.length);
});

ok('PUBLISH retain 标志位可置位（报文编码能力；上层握手不依赖 retain）', () => {
  const normal = encodePublish('qin-chess/v1/t', utf8Encode('x'));
  const retained = encodePublish('qin-chess/v1/t', utf8Encode('x'), true);
  assert.equal(normal[0], 0x30, '普通 PUBLISH 固定头 0x30');
  assert.equal(retained[0], 0x31, 'retain PUBLISH 固定头 0x31');
  // retain 位不影响报文其余部分与解析
  assert.deepEqual(normal.subarray(1), retained.subarray(1));
  assert.equal(decodePacket(retained)?.packet.type, 'publish');
});

ok('decodePacket 处理 CONNACK / SUBACK / PINGRESP', () => {
  assert.equal(decodePacket(new Uint8Array([0x20, 0x02, 0x00, 0x00]))?.packet.type, 'connack');
  assert.equal(decodePacket(new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]))?.packet.type, 'suback');
  assert.equal(decodePacket(new Uint8Array([0xd0, 0x00]))?.packet.type, 'pingresp');
});

ok('帧密封→解封往返；密封文本不含明文 SDP', () => {
  const sdp = 'v=0\r\no=- 123 456 IN IP4 192.168.1.7\r\na=candidate:1 1 udp 1 10.0.0.2 9999 typ host';
  const sealed = sealFrame(secret, sdp, rnd(5));
  assert.equal(sealed.includes('v=0'), false);
  assert.equal(sealed.includes('192.168'), false);
  assert.equal(openFrame(secret, sealed), sdp);
});

ok('错密钥 / 篡改帧一律拒绝', () => {
  const sealed = sealFrame(secret, 'offer-sdp-code', rnd(6));
  assert.throws(() => openFrame('B'.repeat(43), sealed), /认证失败|长度/);
  const b = sealed.slice(0, -2) + (sealed.endsWith('A') ? 'B' : 'A') + 'A';
  assert.throws(() => openFrame(secret, b), /认证失败|损坏/);
});

ok('房间 topic 稳定且不含房间明文；clientId 因角色而异', () => {
  const t = roomTopic(roomId);
  assert.equal(roomTopic(roomId), t);
  assert.equal(t.includes(roomId), false);
  assert.notEqual(clientNonce(roomId, 'host'), clientNonce(roomId, 'guest'));
  assert.throws(() => roomTopic('bad'), /房间号非法/);
});

ok('envelope 往返 + 坏数据 null', () => {
  const e = { from: 'abc', sealed: 'xyz', ts: 12345 };
  assert.deepEqual(decodeEnvelope(encodeEnvelope(e)), e);
  assert.equal(decodeEnvelope('not-base64'), null);
});

ok('默认 broker 列表含 cn 优先且均为 wss', () => {
  assert.ok(DEFAULT_BROKERS.length >= 2);
  assert.ok(DEFAULT_BROKERS[0].includes('broker-cn'));
  assert.ok(DEFAULT_BROKERS.every(u => u.startsWith('wss://')));
});

ok('CSP connect-src 白名单覆盖全部 DEFAULT_BROKERS（否则线上全被拦截）', () => {
  // G-13 分类保留（与 G-12 同类）：_headers 是 CF Pages 部署拓扑配置，非业务源码文本可导出的运行时常量；
  // 运行时 JS 无法自证 CDN CSP 覆盖，故本条对部署配置的文本对账属合理保留，不强行迁移。
  // 读根目录 _headers（CF Pages 原生集成部署时读取此文件）。
  // 经 run-esbuild 打包后 import.meta.url 指向临时目录，故用 cwd（runner 从仓库根启动）。
  const headers = readFileSync(process.cwd() + '/_headers', 'utf8');
  const cspLine = headers.split('\n').find(l => l.trim().startsWith('Content-Security-Policy:'));
  assert.ok(cspLine, '_headers 必须包含 Content-Security-Policy');
  for (const url of DEFAULT_BROKERS) {
    const origin = url.replace(/\/mqtt\/?$/, '');
    assert.ok(cspLine.includes(origin), `CSP connect-src 缺少 ${origin} —— 浏览器会直接拦截 WebSocket`);
  }
});

/** 假 socket：成对连接，A 发 → B 收。 */
function pairSockets() {
  const aListeners = {}, bListeners = {};
  const mk = (self, other) => ({
    send(data) {
      setTimeout(() => {
        // 模拟 broker：收到 CONNECT 后回 CONNACK(0)，否则客户端会一直等授权。
        if (data[0] === 0x10) self.listeners.message?.forEach(cb => cb(new Uint8Array([0x20, 0x02, 0x00, 0x00])));
        else other.listeners.message?.forEach(cb => cb(data));
      }, 0);
    },
    close() { self.listeners.close?.forEach(cb => cb()); },
    onOpen(cb) { (self.listeners.open ||= []).push(cb); },
    onMessage(cb) { (self.listeners.message ||= []).push(cb); },
    onClose(cb) { (self.listeners.close ||= []).push(cb); },
    onError(cb) { (self.listeners.error ||= []).push(cb); }
  });
  const a = { listeners: aListeners }, b = { listeners: bListeners };
  a.socket = mk(a, b); b.socket = mk(b, a);
  return { a: a.socket, b: b.socket, openA: () => a.listeners.open?.forEach(cb => cb()), openB: () => b.listeners.open?.forEach(cb => cb()) };
}

try {
  const pair = pairSockets();
  const received = [];
  const topic = roomTopic(roomId);
  const b = new MqttClient({
    socket: pair.b, clientId: 'b',
    onPublish: (t, payload) => {
      if (t !== topic) return;
      const env = decodeEnvelope(utf8Decode(payload));
      if (env) received.push(openFrame(secret, env.sealed));
    }
  });
  b.subscribe(topic);
  pair.openB();
  const a = new MqttClient({ socket: pair.a, clientId: 'a' });
  pair.openA();
  const env = encodeEnvelope({ from: 'a-client', sealed: sealFrame(secret, 'ANSWER-CODE-XYZ', rnd(7)), ts: Date.now() });
  a.publish(topic, utf8Encode(env));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(received.length, 1, 'B 应收到 1 条');
  assert.equal(received[0], 'ANSWER-CODE-XYZ');
  a.close(); b.close();
  pass++; console.log('  ✅ MqttClient 端到端收发（假 socket）：A 发布 → B 解封收到明文码');
} catch (e) {
  console.error('  ❌ MqttClient 端到端收发\n     ' + (e.stack || e.message));
  process.exitCode = 1;
}

/**
 * 真实 WebSocket 语义的假 socket：CONNECTING 期间 send 抛 InvalidStateError，
 * 只有 triggerOpen() 后才可发。用来锁死「OPEN 前不得 send」这条门禁。
 */
function gatedSocket() {
  const listeners = {};
  const sent = [];
  let open = false;
  return {
    sent,
    get open() { return open; },
    send(data) {
      if (!open) throw new Error("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.");
      sent.push(data);
    },
    close() { listeners.close?.forEach(cb => cb()); },
    onOpen(cb) { (listeners.open ||= []).push(cb); },
    onMessage(cb) { (listeners.message ||= []).push(cb); },
    onClose(cb) { (listeners.close ||= []).push(cb); },
    onError(cb) { (listeners.error ||= []).push(cb); },
    triggerOpen() { open = true; listeners.open?.forEach(cb => cb()); },
    /** 模拟 broker 回 CONNACK；不调它则客户端停在"已连接但未授权"。 */
    triggerConnack(code = 0) { listeners.message?.forEach(cb => cb(new Uint8Array([0x20, 0x02, 0x00, code]))); },
    triggerMessage(data) { listeners.message?.forEach(cb => cb(data)); },
    triggerError() { listeners.error?.forEach(cb => cb()); },
    triggerClose() { open = false; listeners.close?.forEach(cb => cb()); }
  };
}

ok('CONNECTING 期间不发包；OPEN 只发 CONNECT，CONNACK 后才 SUBSCRIBE→PUBLISH', () => {
  const s = gatedSocket();
  const statuses = [];
  const c = new MqttClient({ socket: s, clientId: 'qin-test', onStatus: (x) => statuses.push(x) });
  c.subscribe('qin-chess/v1/test');
  assert.equal(c.publish('qin-chess/v1/test', utf8Encode('hello')), true, 'CONNECTING 期间发布应排队而非失败');
  assert.equal(s.sent.length, 0, 'OPEN 前不得 send 任何字节');
  s.triggerOpen();
  assert.deepEqual(s.sent.map(p => p[0]), [0x10], 'OPEN 后只能先发 CONNECT，等 CONNACK');
  assert.equal(c.isReady, false, 'CONNACK 前 isReady 必须为 false');
  assert.equal(statuses.length, 0, 'CONNACK 前不应上报 open');
  s.triggerConnack(0);
  assert.equal(statuses[0], 'open');
  assert.equal(c.isReady, true);
  const types = s.sent.map(p => p[0]);
  assert.deepEqual(types, [0x10, 0x82, 0x30], 'CONNACK 后顺序必须是 SUBSCRIBE→PUBLISH');
  assert.equal(decodePacket(s.sent[2])?.packet.type, 'publish');
  assert.equal(utf8Decode(decodePacket(s.sent[2]).packet.payload), 'hello');
  c.close();
});

ok('CONNACK 非 0（broker 拒绝）立即上报失败，不订阅不发布', () => {
  const s = gatedSocket();
  const statuses = [];
  const c = new MqttClient({ socket: s, clientId: 'bad-id', onStatus: (x) => statuses.push(x) });
  c.subscribe('qin-chess/v1/test');
  s.triggerOpen();
  s.triggerConnack(5); // 5 = Not authorized
  assert.deepEqual(statuses, ['error'], '拒绝连接应上报 error，触发上层切 broker');
  assert.deepEqual(s.sent.map(p => p[0]), [0x10], '被拒后不得发 SUBSCRIBE/PUBLISH');
  assert.equal(c.isReady, false);
  c.close();
});

ok('CONNECTING / CONNACK 超时兜底：socket 静默不回时也会切 broker', async () => {
  for (const [optKey, open] of [['connectTimeoutMs', false], ['connackTimeoutMs', true]]) {
    const s = gatedSocket();
    const statuses = [];
    const c = new MqttClient({
      socket: s, clientId: 'timeout-test', onStatus: (x) => statuses.push(x), [optKey]: 15
    });
    if (open) { c.subscribe('qin-chess/v1/test'); s.triggerOpen(); }
    await new Promise(r => setTimeout(r, 45));
    assert.deepEqual(statuses, ['error'], optKey + ' 超时应上报 error');
    c.close();
  }
});

ok('MQTT 失败连接 error+close 只上报一次（真实 WebSocket 会连发两个事件）', () => {
  const s = gatedSocket();
  const statuses = [];
  new MqttClient({ socket: s, clientId: 'qin-test', onStatus: (x) => statuses.push(x) });
  s.triggerError();
  s.triggerClose();
  assert.equal(statuses.length, 1, 'error 与 close 只应上报一个失败状态');
  assert.ok(statuses[0] === 'error' || statuses[0] === 'closed');
});

ok('MqttSignalTransport：首 broker 失败 → error+close 双事件只切一次、落到第二 broker', () => {
  const urls = [];
  const sockets = [];
  const mk = (url) => {
    urls.push(url);
    const s = gatedSocket();
    sockets.push(s);
    return s;
  };
  const statuses = [];
  const t = new MqttSignalTransport(
    roomId, secret, 'host',
    { onFrame: () => {}, onStatus: (x) => statuses.push(x) },
    mk,
    ['wss://a.example/mqtt', 'wss://b.example/mqtt', 'wss://c.example/mqtt']
  );
  t.start();
  assert.equal(urls.length, 1, 'start 只连第一个 broker');
  // CONNECTING 期间触发失败：error + close 连发，旧实现会切两次跳到第三个 broker
  sockets[0].triggerError();
  sockets[0].triggerClose();
  assert.equal(urls.length, 2, 'error+close 只应切一次 broker');
  assert.equal(urls[1], 'wss://b.example/mqtt');
  assert.equal(statuses[0], 'connecting');
  t.stop();
});

ok('首 broker CONNECTING 期间发布的 offer，切备用节点 OPEN 后仍补发（不随旧 client 丢失）', () => {
  const sockets = [];
  const mk = () => { const s = gatedSocket(); sockets.push(s); return s; };
  const t = new MqttSignalTransport(roomId, secret, 'host', { onFrame: () => {} }, mk,
    ['wss://a.example/mqtt', 'wss://b.example/mqtt']);
  t.start();
  // 首节点还在 CONNECTING 就生成并发布 offer
  assert.equal(t.publish('OFFER-CODE-XYZ'), true);
  assert.equal(sockets[0].sent.length, 0, 'CONNECTING 期间不得 send');
  // 首节点失败 → error/close 双事件 → 只切一次到备用
  sockets[0].triggerError();
  sockets[0].triggerClose();
  assert.equal(sockets.length, 2, '应只创建一个备用 socket');
  // 备用节点 OPEN → CONNACK：CONNECT → SUBSCRIBE → 补发的 PUBLISH
  sockets[1].triggerOpen();
  sockets[1].triggerConnack(0);
  const types = sockets[1].sent.map(p => p[0]);
  assert.deepEqual(types, [0x10, 0x82, 0x30], '备用节点应补发 offer');
  const parsed = decodePacket(sockets[1].sent[2]);
  const env = decodeEnvelope(utf8Decode(parsed.packet.payload));
  assert.equal(openFrame(secret, env.sealed), 'OFFER-CODE-XYZ');
  t.stop();
});

ok('控制帧 hello 走 onControl，不混入 onFrame（避免被当非法信令码丢弃）', () => {
  const sockets = [];
  const mk = () => { const s = gatedSocket(); sockets.push(s); return s; };
  const frames = [], controls = [];
  const t = new MqttSignalTransport(roomId, secret, 'guest',
    { onFrame: (c) => frames.push(c), onControl: (k) => controls.push(k) }, mk,
    ['wss://a.example/mqtt']);
  t.start();
  sockets[0].triggerOpen(); sockets[0].triggerConnack(0);
  // 模拟房主发来 hello 控制帧：必须包成 MQTT PUBLISH 报文才能进 onData→onPublish
  const topic = roomTopic(roomId);
  const topicForClient = topic; // transport 监听的是 roomTopic(roomId)
  const env = encodeEnvelope({ from: 'host-client', sealed: sealFrame(secret, SIG_CTRL_HELLO, rnd(9)), ts: Date.now() });
  sockets[0].triggerMessage(encodePublish(topicForClient, utf8Encode(env)));
  assert.deepEqual(controls, [SIG_CTRL_HELLO], 'hello 应走 onControl');
  assert.equal(frames.length, 0, 'hello 不应进 onFrame');
  // 正常信令码仍走 onFrame
  const env2 = encodeEnvelope({ from: 'host-client', sealed: sealFrame(secret, 'OFFER-CODE', rnd(10)), ts: Date.now() });
  sockets[0].triggerMessage(encodePublish(topicForClient, utf8Encode(env2)));
  assert.deepEqual(frames, ['OFFER-CODE']);
  t.stop();
});


ok('C-N1 轮换前 clearQueuedFrames：清空后 OPEN 不补发旧密钥排队帧（对照：不清空则补发）', () => {
  const run = (clear) => {
    const sockets = [];
    const mk = () => { const s = gatedSocket(); sockets.push(s); return s; };
    const tr = new MqttSignalTransport(roomId, secret, 'host', { onFrame: () => {} }, mk, ['wss://a.example/mqtt']);
    tr.start();
    assert.equal(tr.publish('OLD-OFFER'), true);
    if (clear) tr.clearQueuedFrames();
    sockets[0].triggerOpen();
    sockets[0].triggerConnack(0);
    const publishes = sockets[0].sent.filter(p => p[0] === 0x30).length;
    tr.stop();
    return publishes;
  };
  assert.equal(run(true), 0, '清空后 OPEN 不得补发旧排队帧');
  assert.equal(run(false), 1, '对照：未清空时 OPEN 后应补发 1 帧（防恒真判据）');
});
console.log(`\n✓ check-transport 通过：${pass} passed`);
