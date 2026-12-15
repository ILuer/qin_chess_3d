/**
 * check-serviceprobe.mjs —— 公共信令服务择优门禁
 *
 * 覆盖：CONNECT→CONNACK 测速计时 / CONNACK 拒绝判失败 / 建连异常与超时判失败 /
 *       只发 CONNECT 不订阅不发布 / 按 RTT 排序且失败排末尾 / 全失败回退 /
 *       缓存新鲜度与编解码坏数据 / 候选目录国内优先且全 WSS /
 *       SIGNAL_CODES 追加不破坏旧短码索引 / CSP 放行全部候选。
 * 不触网（注入假 socket），node 可直接断言。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  probeOneBroker, probeAll, rankBrokers, pickBestBroker, isCacheFresh,
  encodeProbeCache, decodeProbeCache, PROBE_CONNECT_TIMEOUT_MS, PROBE_CACHE_TTL_MS
} from '../src/net/serviceProbe.ts';
import { DEFAULT_BROKERS } from '../src/net/signalTransport.ts';
import {
  SIGNAL_CODES, encodeRoomCode, decodeRoomCode, ROOM_LINK_VERSION
} from '../src/net/roomLink.ts';
import { STUN_SERVERS } from '../src/net/signaling.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

console.log('── 公共信令服务择优门禁 ──');

/** 假 socket：可配置建连即回 CONNACK / 回指定 code / 抛错 / 静默（超时）。 */
function fakeSocket(behavior, clock) {
  const L = {};
  const sent = [];
  const s = {
    sent,
    send(d) { sent.push(d); if (behavior === 'connack-now') setTimeout(() => L.message?.forEach(cb => cb(new Uint8Array([0x20, 0x02, 0x00, 0x00]))), 0); },
    close() { L.close?.forEach(cb => cb()); },
    onOpen(cb) { (L.open ||= []).push(cb); },
    onMessage(cb) { (L.message ||= []).push(cb); },
    onClose(cb) { (L.close ||= []).push(cb); },
    onError(cb) { (L.error ||= []).push(cb); },
    fireOpen() { L.open?.forEach(cb => cb()); },
    fireConnack(code = 0) { L.message?.forEach(cb => cb(new Uint8Array([0x20, 0x02, 0x00, code]))); },
    fireError() { L.error?.forEach(cb => cb()); }
  };
  return s;
}

await okAsync('CONNACK(0) 测得 RTT（注入时钟），只发 CONNECT 不订阅不发布', async () => {
  let t = 100;
  const sockets = [];
  const factory = () => { const s = fakeSocket('manual'); sockets.push(s); return s; };
  const p = probeOneBroker('wss://x.example/mqtt', factory, { nowMs: () => t });
  sockets[0].fireOpen();
  t += 42;
  sockets[0].fireConnack(0);
  const r = await p;
  assert.equal(r.url, 'wss://x.example/mqtt');
  assert.equal(r.rttMs, 42);
  assert.equal(sockets[0].sent.length, 1, '探测只发一个 CONNECT');
  assert.equal(sockets[0].sent[0][0] >> 4, 1, '报文类型必须是 MQTT CONNECT');
  const ascii = String.fromCharCode(...sockets[0].sent[0]);
  assert.ok(ascii.includes('MQTT'), 'CONNECT 含协议名');
  assert.ok(!ascii.includes('qin-chess'), '探测不得触碰房间 topic');
});

await okAsync('CONNACK 非 0（broker 拒绝）判为失败 null', async () => {
  const sockets = [];
  const p = probeOneBroker('wss://x.example/mqtt', () => { const s = fakeSocket('manual'); sockets.push(s); return s; });
  sockets[0].fireOpen();
  sockets[0].fireConnack(5);
  assert.equal((await p).rttMs, null);
});

await okAsync('建连抛错 / error 事件 / 超时 均判为失败 null', async () => {
  let r = await probeOneBroker('wss://bad.example/mqtt', () => { throw new Error('WS failed'); }, { connectTimeoutMs: 30 });
  assert.equal(r.rttMs, null, 'socketFactory 抛错');
  const sockets = [];
  const p = probeOneBroker('wss://e.example/mqtt', () => { const s = fakeSocket('manual'); sockets.push(s); return s; }, { connectTimeoutMs: 60 });
  sockets[0].fireOpen();
  sockets[0].fireError();
  assert.equal((await p).rttMs, null, 'error 事件');
  r = await probeOneBroker('wss://slow.example/mqtt', () => fakeSocket('silent'), { connectTimeoutMs: 30 });
  assert.equal(r.rttMs, null, '超时');
});

await okAsync('probeAll 并行：单个失败不影响其他结果', async () => {
  const sockets = [];
  const factory = () => { const s = fakeSocket('manual'); sockets.push(s); return s; };
  const pr = probeAll(['wss://a/mqtt', 'wss://b/mqtt'], factory, { connectTimeoutMs: 80 });
  await new Promise(r => setTimeout(r, 0)); // 等 probeAll 同步创建完两个 socket
  assert.equal(sockets.length, 2, '两个节点各建一个 socket');
  sockets[0].fireOpen(); sockets[0].fireConnack(0);
  sockets[1].fireOpen(); sockets[1].fireError();
  const res = await pr;
  assert.equal(res.length, 2);
  assert.equal(res[0].rttMs !== null, true, '第一个成功');
  assert.equal(res[1].rttMs, null, '第二个失败');
});

ok('rankBrokers：RTT 升序，失败排末尾且保序', () => {
  const ranked = rankBrokers([
    { url: 'wss://slow/mqtt', rttMs: 300 },
    { url: 'wss://fail1/mqtt', rttMs: null },
    { url: 'wss://fast/mqtt', rttMs: 40 },
    { url: 'wss://fail2/mqtt', rttMs: null },
    { url: 'wss://mid/mqtt', rttMs: 150 }
  ]);
  assert.deepEqual(ranked, ['wss://fast/mqtt', 'wss://mid/mqtt', 'wss://slow/mqtt', 'wss://fail1/mqtt', 'wss://fail2/mqtt']);
});

ok('pickBestBroker：最快者胜出；全失败保底返回首个候选（让 transport 继续回退）', () => {
  // 全失败时 rankBrokers 仍按原序返回全部候选：首个即国内主节点，transport 仍有完整回退链。
  const emptyAll = pickBestBroker([], DEFAULT_BROKERS[0]);
  assert.equal(emptyAll, DEFAULT_BROKERS[0], '空结果才用显式 fallback');
  const failed = pickBestBroker([
    { url: DEFAULT_BROKERS[0], rttMs: null },
    { url: DEFAULT_BROKERS[1], rttMs: null }
  ], DEFAULT_BROKERS[0]);
  assert.equal(failed, DEFAULT_BROKERS[0], '全失败保底为目录首节点（国内主）');
  assert.equal(pickBestBroker([{ url: 'wss://b', rttMs: 80 }, { url: 'wss://a', rttMs: 20 }], DEFAULT_BROKERS[0]), 'wss://a');
});

ok('缓存新鲜度与编解码坏数据', () => {
  const now = 100000;
  const probes = [{ url: 'wss://a', rttMs: 50 }];
  assert.equal(isCacheFresh({ at: now - 1000, probes }, now), true);
  assert.equal(isCacheFresh({ at: now - (PROBE_CACHE_TTL_MS + 1), probes }, now), false);
  assert.equal(isCacheFresh({ at: now + 100, probes }, now), false, '未来时间戳不可信');
  assert.equal(isCacheFresh(null, now), false);
  const enc = encodeProbeCache({ at: now, probes });
  assert.deepEqual(decodeProbeCache(enc), { at: now, probes });
  assert.equal(decodeProbeCache('not-json'), null);
  assert.equal(decodeProbeCache(JSON.stringify({ at: 'x', probes })), null);
});

ok('候选目录：国内节点优先、全部 WSS、含 443 穿透节点', () => {
  assert.ok(DEFAULT_BROKERS[0].includes('broker-cn'), '国内节点必须排第一作为回退基线');
  assert.ok(DEFAULT_BROKERS.length >= 5, '候选不少于 5 个');
  assert.ok(DEFAULT_BROKERS.every(u => u.startsWith('wss://')), '全部 WSS');
  assert.ok(DEFAULT_BROKERS.some(u => u.includes(':443/')), '含 443 端口穿透节点');
  assert.ok(DEFAULT_BROKERS.some(u => u.includes('codenow.cn')), '含国内 Bmob 节点');
});

ok('SIGNAL_CODES 追加不破坏旧短码索引（e/c/h = 1/2/3）', () => {
  const order = Object.keys(SIGNAL_CODES);
  assert.equal(order[0], 'e');
  assert.equal(order[1], 'c');
  assert.equal(order[2], 'h');
  const rid = 'a'.repeat(32), sec = 'A'.repeat(43);
  for (const key of ['e', 'c', 'h', 'b', 'w']) {
    const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: SIGNAL_CODES[key] };
    const code = encodeRoomCode(link);
    assert.ok(code, key + ' 应能编码为短码');
    assert.equal(decodeRoomCode(code)?.sig, SIGNAL_CODES[key], key + ' 短码往返 sig 一致');
  }
});

ok('CSP connect-src 放行全部 DEFAULT_BROKERS', () => {
  const headers = readFileSync(process.cwd() + '/_headers', 'utf8');
  const csp = headers.split('\n').find(l => l.trim().startsWith('Content-Security-Policy:'));
  assert.ok(csp);
  for (const url of DEFAULT_BROKERS) {
    const origin = url.replace(/\/mqtt\/?$/, '');
    assert.ok(csp.includes(origin), `CSP 缺少 ${origin}`);
  }
});

ok('STUN 池：国内 B 站节点置顶、无已知死节点、全 stun:', () => {
  assert.equal(STUN_SERVERS[0], 'stun:stun.chat.bilibili.com:3478', '国内最快节点置顶');
  assert.ok(!STUN_SERVERS.some(s => s.includes('miwifi')), '小米节点已死，不得回归');
  assert.ok(!STUN_SERVERS.some(s => s.includes('stun.qq.com') || s.includes('hitv')), 'qq/芒果节点已死');
  assert.ok(STUN_SERVERS.every(s => s.startsWith('stun:')), '无 TURN');
});

console.log(`\n✓ check-serviceprobe 通过：${pass} passed`);
