/**
 * check-serviceprobe.mjs —— 公共信令服务快检择优门禁
 *
 * 覆盖：CONNECT→CONNACK 测速计时 / CONNACK 拒绝判无响应 / 建连异常与超时 /
 *       只发 CONNECT 不订阅不发布 / 三态（检测中/快检RTT/未响应）排序 /
 *       逐节点 onProgress 实时回调 / 整体硬超时兜底 / 未响应不阻塞建连 /
 *       候选目录国内优先且全 WSS / SIGNAL_CODES 旧短码兼容 / CSP 放行。
 * 🔴 语义纪律：快检 null = 「未响应」而非「不可用」，实测连接为唯一真源；主流程无缓存。
 * 不触网（注入假 socket），node 可直接断言。
 * 判据口径变更（G-11 / T-17，2026-12-27）：main.ts 文本断言 → src/net/brokerMenuPolicy.ts 行为断言。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  probeOneBroker, probeAll, rankBrokers, pickBestBroker,
  PROBE_CONNECT_TIMEOUT_MS, PROBE_OVERALL_TIMEOUT_MS,
  BROKER_LABELS, brokerLabel, signalQuality, brokerOptionLabel, brokerMenuItems
} from '../src/net/serviceProbe.ts';
import {
  DEFAULT_BROKERS, MqttSignalTransport
} from '../src/net/signalTransport.ts';
import {
  SIGNAL_CODES, encodeRoomCode, decodeRoomCode, ROOM_LINK_VERSION
} from '../src/net/roomLink.ts';
import { STUN_SERVERS } from '../src/net/signaling.ts';
import {
  initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker,
  canRefreshBrokerMenu, withLiveTag
} from '../src/net/brokerMenuPolicy.ts';

let pass = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ [pos] ' + name); }
  catch (e) { console.error('  ❌ [pos] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✅ [pos] ' + name); }
  catch (e) { console.error('  ❌ [pos] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [neg] ' + name); }
  catch (e) { console.error('  ❌ [neg] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

console.log('── 公共信令服务快检择优门禁 ──');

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

await okAsync('CONNACK 非 0（broker 拒绝）判为未响应 null', async () => {
  const sockets = [];
  const p = probeOneBroker('wss://x.example/mqtt', () => { const s = fakeSocket('manual'); sockets.push(s); return s; });
  sockets[0].fireOpen();
  sockets[0].fireConnack(5);
  assert.equal((await p).rttMs, null);
});

await okAsync('建连抛错 / error 事件 / 超时 均判为未响应 null', async () => {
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
  await new Promise(r => setTimeout(r, 0));
  assert.equal(sockets.length, 2, '两个节点各建一个 socket');
  sockets[0].fireOpen(); sockets[0].fireConnack(0);
  sockets[1].fireOpen(); sockets[1].fireError();
  const res = await pr;
  assert.equal(res.length, 2);
  assert.equal(res[0].rttMs !== null, true, '第一个成功');
  assert.equal(res[1].rttMs, null, '第二个失败');
});

await okAsync('probeAll onProgress 逐节点实时回调，完成一个报一个', async () => {
  const sockets = [];
  const factory = () => { const s = fakeSocket('manual'); sockets.push(s); return s; };
  const seen = [];
  const pr = probeAll(['wss://a/mqtt', 'wss://b/mqtt', 'wss://c/mqtt'], factory, {
    connectTimeoutMs: 100,
    onProgress: (r, done, total) => seen.push({ url: r.url, done, total })
  });
  await new Promise(r => setTimeout(r, 0));
  // 逐个完成，验证回调按完成序触发且 done/total 正确
  sockets[1].fireOpen(); sockets[1].fireConnack(0);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(seen.length, 1, '完成第一个节点回调一次');
  assert.equal(seen[0].url, 'wss://b/mqtt');
  assert.deepEqual([seen[0].done, seen[0].total], [1, 3]);
  sockets[0].fireOpen(); sockets[0].fireError();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(seen.length, 2, '完成第二个节点回调第二次');
  sockets[2].fireOpen(); sockets[2].fireConnack(0);
  const res = await pr;
  assert.equal(res.length, 3);
  assert.equal(seen.length, 3, '三个节点全部回调');
  assert.deepEqual(seen.map(s => s.done), [1, 2, 3]);
});

await okAsync('probeAll 整体硬超时兜底：socket 静默挂起也不会永久卡住', async () => {
  // 单节点超时设得很大，但整体 deadline 很短 → 必须到点强制结束
  const factory = () => fakeSocket('silent');
  const started = Date.now();
  const res = await probeAll(['wss://hang1/mqtt', 'wss://hang2/mqtt'], factory, {
    connectTimeoutMs: 5000,
    overallTimeoutMs: 40
  });
  const elapsed = Date.now() - started;
  assert.equal(res.length, 2, '每个挂起节点都返回结果');
  assert.ok(res.every(r => r.rttMs === null), '挂起节点记未响应');
  assert.ok(elapsed < 800, `整体硬超时应在 ~40ms 结束，实际 ${elapsed}ms`);
});

ok('rankBrokers：RTT 升序，未响应排末尾且保序', () => {
  const ranked = rankBrokers([
    { url: 'wss://slow/mqtt', rttMs: 300 },
    { url: 'wss://fail1/mqtt', rttMs: null },
    { url: 'wss://fast/mqtt', rttMs: 40 },
    { url: 'wss://fail2/mqtt', rttMs: null },
    { url: 'wss://mid/mqtt', rttMs: 150 }
  ]);
  assert.deepEqual(ranked, ['wss://fast/mqtt', 'wss://mid/mqtt', 'wss://slow/mqtt', 'wss://fail1/mqtt', 'wss://fail2/mqtt']);
});

ok('rankBrokers 三态：检测中（undefined）排末尾，不干扰已测节点', () => {
  const ranked = rankBrokers([
    { url: 'wss://pending/mqtt', rttMs: undefined },
    { url: 'wss://fast/mqtt', rttMs: 40 },
    { url: 'wss://fail/mqtt', rttMs: null }
  ]);
  assert.equal(ranked[0], 'wss://fast/mqtt', '已测最快节点置顶');
  // rest 保持输入静态序（国内优先）：pending 本就在 fail 之前，回填后仍维持该次序，不跳动。
  assert.deepEqual(ranked.slice(1), ['wss://pending/mqtt', 'wss://fail/mqtt'], '未响应与检测中保持静态序在末尾');
});

ok('pickBestBroker：最快者胜出；全未响应/检测中保底返回首个候选', () => {
  const emptyAll = pickBestBroker([], DEFAULT_BROKERS[0]);
  assert.equal(emptyAll, DEFAULT_BROKERS[0], '空结果才用显式 fallback');
  const failed = pickBestBroker([
    { url: DEFAULT_BROKERS[0], rttMs: null },
    { url: DEFAULT_BROKERS[1], rttMs: undefined }
  ], DEFAULT_BROKERS[0]);
  assert.equal(failed, DEFAULT_BROKERS[0], '全未响应保底为目录首节点（国内主）');
  assert.equal(pickBestBroker([{ url: 'wss://b', rttMs: 80 }, { url: 'wss://a', rttMs: 20 }], DEFAULT_BROKERS[0]), 'wss://a');
});

ok('超时常量：单节点快检短、整体兜底更短于用户可感等待', () => {
  assert.ok(PROBE_CONNECT_TIMEOUT_MS >= 800 && PROBE_CONNECT_TIMEOUT_MS <= 2000, '单节点快检应在 ~1s 量级');
  assert.ok(PROBE_OVERALL_TIMEOUT_MS >= PROBE_CONNECT_TIMEOUT_MS, '整体兜底不小于单节点超时');
  assert.ok(PROBE_OVERALL_TIMEOUT_MS <= 5000, '整体兜底不超过 5s，杜绝永久等待');
});

ok('候选目录：国内节点优先、全部 WSS、含 443 穿透节点', () => {
  assert.ok(DEFAULT_BROKERS[0].includes('broker-cn'), '国内节点必须排第一作为回退基线');
  assert.ok(DEFAULT_BROKERS.length >= 5, '候选不少于 5 个');
  assert.ok(DEFAULT_BROKERS.every(u => u.startsWith('wss://')), '全部 WSS');
  assert.ok(DEFAULT_BROKERS.some(u => u.includes(':443/')), '含 443 端口穿透节点');
  assert.ok(DEFAULT_BROKERS[DEFAULT_BROKERS.length - 1].includes('codenow.cn'),
    'Bmob 节点证书过期须降至末位兜底，不得抢首选');
  assert.ok(SIGNAL_CODES.b.includes('codenow.cn'), '旧短码 b 保持原映射兼容历史码');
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

ok('BROKER_LABELS 覆盖全部候选且简称非空', () => {
  for (const url of DEFAULT_BROKERS) {
    assert.ok(BROKER_LABELS[url], `缺少简称：${url}`);
    assert.ok(brokerLabel(url).length > 0);
  }
  assert.ok(brokerLabel('wss://unknown.example/mqtt').includes('unknown.example'), '未登记 url 回退为 host');
});

ok('signalQuality 分级边界（检测中/优/良/一般/较差/不可用）', () => {
  assert.equal(signalQuality(undefined), '检测中');
  assert.equal(signalQuality(null), '不可用');
  assert.equal(signalQuality(79), '优');
  assert.equal(signalQuality(80), '良');
  assert.equal(signalQuality(179), '良');
  assert.equal(signalQuality(180), '一般');
  assert.equal(signalQuality(399), '一般');
  assert.equal(signalQuality(400), '较差');
  assert.equal(signalQuality(1200), '较差');
});

ok('brokerOptionLabel：三态文案，未响应不得写成「不可用」（避免与实测已连接相悖）', () => {
  const url = DEFAULT_BROKERS[0];
  const good = brokerOptionLabel({ url, rttMs: 53 });
  assert.ok(good.includes(BROKER_LABELS[url]), '含简称');
  assert.ok(good.includes('53ms'), '含延迟');
  assert.ok(good.includes('优'), '含质量');
  const noResponse = brokerOptionLabel({ url, rttMs: null });
  assert.ok(noResponse.includes('快检未响应'), '未响应标注快检口径');
  assert.ok(!noResponse.includes('不可用'), '绝不断言不可用——实测可能照样连上');
  const pending = brokerOptionLabel({ url, rttMs: undefined });
  assert.ok(pending.includes('检测中'), '检测中态标注检测中');
});

ok('brokerMenuItems：按质量排序、检测中/未响应排末尾、标签与 url 一一对应', () => {
  const items = brokerMenuItems([
    { url: 'wss://slow/mqtt', rttMs: 500 },
    { url: 'wss://fast/mqtt', rttMs: 20 },
    { url: 'wss://down/mqtt', rttMs: null },
    { url: 'wss://wait/mqtt', rttMs: undefined },
    { url: 'wss://mid/mqtt', rttMs: 100 }
  ]);
  assert.deepEqual(items.map(i => i.url), ['wss://fast/mqtt', 'wss://mid/mqtt', 'wss://slow/mqtt', 'wss://down/mqtt', 'wss://wait/mqtt']);
  assert.equal(items[0].quality, '优');
  assert.equal(items[1].quality, '良');
  assert.equal(items[2].quality, '较差');
  assert.equal(items[3].quality, '不可用');
  assert.equal(items[4].quality, '检测中');
  assert.ok(items.every(i => i.label.includes('·')), '每条都有显示标签');
});

ok('MqttSignalTransport.activeBroker：仅实测 CONNACK 成功后返回当前 broker', () => {
  const rid = 'a'.repeat(32), sec = 'A'.repeat(43);
  const L = {};
  const socket = {
    send(d) { if (d[0] === 0x10) setTimeout(() => L.message?.forEach(cb => cb(new Uint8Array([0x20, 0x02, 0x00, 0x00]))), 0); },
    close() { L.close?.forEach(cb => cb()); },
    onOpen(cb) { (L.open ||= []).push(cb); },
    onMessage(cb) { (L.message ||= []).push(cb); },
    onClose(cb) { (L.close ||= []).push(cb); },
    onError(cb) { (L.error ||= []).push(cb); }
  };
  const urls = ['wss://primary.example/mqtt', 'wss://backup.example/mqtt'];
  const t = new MqttSignalTransport(rid, sec, 'host', { onFrame: () => {} }, () => socket, urls);
  assert.equal(t.activeBroker, null, 'start 前无实测节点');
  t.start();
  assert.equal(t.activeBroker, null, 'CONNACK 前不算实测在线');
  L.open?.forEach(cb => cb());
  // CONNACK 在 send 里 setTimeout 回，等微任务+定时器
  return new Promise(resolve => setTimeout(resolve, 5)).then(() => {
    assert.equal(t.activeBroker, urls[0], '实测连上后返回首选 broker');
    t.stop();
  });
});

ok('DOM 契约：快速建房区含信令下拉 + 重新测速按钮 + 提示，且 HUD 用 DOM API 填充', () => {
  const html = readFileSync(process.cwd() + '/index.html', 'utf8');
  assert.ok(html.includes('id="net-signal-select"'), '缺少信令下拉 select');
  assert.ok(html.includes('id="btn-net-signal-probe"'), '缺少重新测速按钮');
  assert.ok(html.includes('id="net-signal-hint"'), '缺少测速提示');
  const quickPos = html.indexOf('id="net-quick"');
  const selectPos = html.indexOf('id="net-signal-select"');
  assert.ok(quickPos >= 0 && selectPos > quickPos, '下拉必须位于快速建房区内');
  const qrPos = html.indexOf('id="net-qr-box"');
  assert.ok(selectPos < qrPos, '下拉应排在二维码之前（先选节点再出码）');
  const hud = readFileSync(process.cwd() + '/src/ui/hud.ts', 'utf8');
  assert.ok(hud.includes('setBrokerMenu'), 'HUD 需提供 setBrokerMenu');
  assert.ok(hud.includes("document.createElement('option')"), '选项必须用 DOM API 创建');
  assert.ok(hud.includes('onNetBrokerSelect') && hud.includes('onNetSignalProbe'), 'HUD 需派发选择/测速回调');
});

// —— main 契约：行为断言（brokerMenuPolicy）+ 无缓存窄锚点 ——
function assertBrokerMenuFlow(flow = {
  initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker, canRefreshBrokerMenu, withLiveTag
}) {
  const initial = flow.initialBrokerProbes(['u1', 'u2', 'u3']);
  assert.deepEqual(initial, [
    { url: 'u1', rttMs: undefined }, { url: 'u2', rttMs: undefined }, { url: 'u3', rttMs: undefined }
  ], '先把候选罗列为检测中（undefined），不得写成未响应 null');
  const merged = flow.mergeBrokerProgress(initial, { url: 'u2', rttMs: 53 });
  assert.equal(merged.length, 3, '回填不得丢候选');
  assert.deepEqual(merged[0], { url: 'u1', rttMs: undefined }, '回填不得改动其它节点');
  assert.deepEqual(merged[1], { url: 'u2', rttMs: 53 }, '逐节点实时回填');
  assert.equal(flow.resolveLiveBroker('wss://live', 'wss://planned'), 'wss://live', '实测连上节点优先于手选/预估');
  assert.equal(flow.resolveLiveBroker(null, 'wss://planned'), 'wss://planned', '无 activeBroker 回退 signalUrl');
  assert.equal(flow.resolveLiveBroker(undefined, undefined), null, '均无实测值返回 null');
  assert.equal(flow.canRefreshBrokerMenu(null), true, '建房前允许测速/改选');
  assert.equal(flow.canRefreshBrokerMenu({ activeBroker: 'wss://live' }), false, '建房后锁定下拉与测速');
  assert.ok(flow.withLiveTag('快检节点', 'u1', 'u1').includes('实测在线'), '实测节点菜单标注实测在线');
  assert.equal(flow.withLiveTag('快检节点', 'u2', 'u1'), '快检节点', '非实测节点不得标实测在线');
}

ok('main 契约：先罗列后检测 + 逐节点回填 + 实测真源 + 建房锁定 + 实测在线标注', () => assertBrokerMenuFlow());

ok('main 窄锚点：探测无缓存（无 PROBE_CACHE_KEY / isCacheFresh）', () => {
  const main = readFileSync(process.cwd() + '/src/main.ts', 'utf8');
  assert.ok(!main.includes('PROBE_CACHE_KEY'), '不得再读写探测缓存');
  assert.ok(!main.includes('isCacheFresh'), '不得再用 30min 缓存新鲜度');
  assert.ok(main.includes('initialBrokerProbes(') && main.includes('mergeBrokerProgress('), '菜单刷新须走策略');
  assert.ok(main.includes('canRefreshBrokerMenu(') && main.includes('withLiveTag('), '锁定与实测标注须走策略');
});

okNeg('neg: 初始探针写成未响应 null 必须被拒', () => {
  const leaky = { ...{ initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker, canRefreshBrokerMenu, withLiveTag },
    initialBrokerProbes: brokers => brokers.map(url => ({ url, rttMs: null })) };
  assert.throws(() => assertBrokerMenuFlow(leaky), /检测中/);
});
okNeg('neg: 逐节点回填覆盖其它节点必须被拒', () => {
  const leaky = { ...{ initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker, canRefreshBrokerMenu, withLiveTag },
    mergeBrokerProgress: (_probes, done) => [done] };
  assert.throws(() => assertBrokerMenuFlow(leaky), /不得丢候选/);
});
okNeg('neg: 实测真源被预估覆盖必须被拒', () => {
  const leaky = { ...{ initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker, canRefreshBrokerMenu, withLiveTag },
    resolveLiveBroker: (_active, planned) => planned };
  assert.throws(() => assertBrokerMenuFlow(leaky), /优先于/);
});
okNeg('neg: 建房后仍允许改选/重测必须被拒', () => {
  const leaky = { ...{ initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker, canRefreshBrokerMenu, withLiveTag },
    canRefreshBrokerMenu: () => true };
  assert.throws(() => assertBrokerMenuFlow(leaky), /建房后锁定/);
});
okNeg('neg: 非实测节点也标「实测在线」必须被拒', () => {
  const leaky = { ...{ initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker, canRefreshBrokerMenu, withLiveTag },
    withLiveTag: (label) => `● ${label} · 实测在线` };
  assert.throws(() => assertBrokerMenuFlow(leaky), /非实测节点/);
});

console.log(`\n✓ check-serviceprobe 通过：${pass} passed / ${neg} neg passed`);
