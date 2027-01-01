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
import { astOf, stringLiteralsIn, identifiersOfFile, calleesOfFile, callArgsContain, memberAccessesOfFile } from './lib/static-graph.mjs';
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
import { createNetDiagnosticsView } from '../src/ui/hud/netDiagnosticsView.ts';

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

// ── A-04/05 · SIGNAL_CODES ↔ DEFAULT_BROKERS 目录对账（正样本 / 注入式负样本）──
/**
 * 单一判据：短码候选不得漂移出主目录（DEFAULT_BROKERS），旧短码 e/c/h 索引（1/2/3）锁定；
 * 新节点只能追加到末尾，顺序/短码映射变更须在 roomLink.ts 与提交说明中显式说明。
 */
function assertSignalCodesReconciled({ signalCodes, brokers }) {
  const catalog = new Set(brokers);
  const keys = Object.keys(signalCodes);
  assert.ok(keys.length >= 5, '短码表至少覆盖 5 个稳定节点');
  assert.deepEqual(keys.slice(0, 3), ['e', 'c', 'h'],
    '旧短码 e/c/h 索引（1/2/3）不得变更；如需变更须显式说明并处理历史二维码兼容');
  assert.ok(keys.every(k => /^[a-z]$/.test(k)), '短码必须为单字节小写字母');
  const seen = new Set();
  for (const [key, url] of Object.entries(signalCodes)) {
    assert.ok(catalog.has(url), `短码 ${key} 指向目录外 URL：${url}（须先登记 DEFAULT_BROKERS 并同步 _headers CSP）`);
    assert.ok(url.startsWith('wss://'), `短码 ${key} 必须是 WSS：${url}`);
    assert.ok(!seen.has(url), `多个短码指向同一 URL：${url}`);
    seen.add(url);
  }
}

ok('A-04/05 正样本 · SIGNAL_CODES 每个 URL 均属 DEFAULT_BROKERS，旧短码索引稳定', () => {
  assertSignalCodesReconciled({ signalCodes: SIGNAL_CODES, brokers: DEFAULT_BROKERS });
});

okNeg('neg: A-04/05 注入式负样本 · 短码指向目录外 URL 必须被拒', () => {
  const rogue = 'wss://rogue.example/mqtt';
  assert.equal(DEFAULT_BROKERS.includes(rogue), false, '注入 URL 须在主目录外');
  assert.throws(() => assertSignalCodesReconciled({
    signalCodes: { ...SIGNAL_CODES, w: rogue },
    brokers: DEFAULT_BROKERS
  }), /目录外 URL/);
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

ok('DOM 契约（模板结构 + HUD/诊断视图结构·AST）：快速建房区含信令下拉/测速按钮/提示；HUD 委托净诊断视图用 DOM API 填 option', () => {
  const html = readFileSync(process.cwd() + '/src/index.template.html', 'utf8');
  assert.ok(html.includes('id="net-signal-select"'), '缺少信令下拉 select');
  assert.ok(html.includes('id="btn-net-signal-probe"'), '缺少重新测速按钮');
  assert.ok(html.includes('id="net-signal-hint"'), '缺少测速提示');
  const quickPos = html.indexOf('id="net-quick"');
  const selectPos = html.indexOf('id="net-signal-select"');
  assert.ok(quickPos >= 0 && selectPos > quickPos, '下拉必须位于快速建房区内');
  const qrPos = html.indexOf('id="net-qr-box"');
  assert.ok(selectPos < qrPos, '下拉应排在二维码之前（先选节点再出码）');
  const hudCalls = calleesOfFile('src/ui/hud.ts');
  const hudIds = identifiersOfFile('src/ui/hud.ts');
  assert.ok(hudCalls.includes('createNetDiagnosticsView'), 'HUD 需创建 netDiagnosticsView');
  assert.ok(memberAccessesOfFile('src/ui/hud.ts').includes('this.netDiagnosticsView.setBrokerMenu'), 'HUD 需委托 netDiagnosticsView 渲染信令菜单');
  assert.ok(callArgsContain('src/ui/hud/netDiagnosticsView.ts', 'document.createElement', 'option'), '选项必须用 DOM API 创建');
  const hudLits = stringLiteralsIn(astOf('src/ui/hud.ts'));
  const hasName = (n) => hudIds.includes(n) || hudLits.includes(n);
  assert.ok(hasName('onNetBrokerSelect') && hasName('onNetSignalProbe'), 'HUD 需派发选择/测速回调');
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

/** main 探测接线判据（结构·AST）：无缓存符号 + 刷新/合并/锁定/标注全走策略 */
function probeWiringViolations(env) {
  const bad = [];
  if (env.ids.includes('PROBE_CACHE_KEY')) bad.push('不得再读写探测缓存（PROBE_CACHE_KEY）');
  if (env.ids.includes('isCacheFresh')) bad.push('不得再用 30min 缓存新鲜度（isCacheFresh）');
  for (const fn of ['initialBrokerProbes', 'mergeBrokerProgress', 'canRefreshBrokerMenu', 'withLiveTag']) {
    if (!env.calls.includes(fn)) bad.push('菜单刷新须走策略：' + fn);
  }
  return bad;
}
const probeEnv = () => ({ ids: identifiersOfFile('src/main.ts'), calls: calleesOfFile('src/main.ts') });
ok('main 探测接线（结构·AST）：无 PROBE_CACHE_KEY / isCacheFresh 缓存，菜单刷新/回填/锁定/标注全走 brokerMenuPolicy', () => {
  const bad = probeWiringViolations(probeEnv());
  assert.deepEqual(bad, [], 'main 探测接线违规：' + bad.join('; '));
});
okNeg('neg: main 回流探测缓存 / 绕过策略函数必须被拒', () => {
  const env = probeEnv();
  assert.throws(() => { const b = probeWiringViolations({ ...env, ids: [...env.ids, 'PROBE_CACHE_KEY'] }); if (b.length) throw new Error(b.join('; ')); }, /PROBE_CACHE_KEY/);
  assert.throws(() => { const b = probeWiringViolations({ ...env, ids: [...env.ids, 'isCacheFresh'] }); if (b.length) throw new Error(b.join('; ')); }, /isCacheFresh/);
  assert.throws(() => { const b = probeWiringViolations({ ...env, calls: env.calls.filter((c) => c !== 'withLiveTag') }); if (b.length) throw new Error(b.join('; ')); }, /withLiveTag/);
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

// ── T-41 · netDiagnosticsView 信令节点菜单 / 前置检测行为门禁（正样本 / 注入式负样本） ──
console.log('── T-41 · netDiagnosticsView 行为门禁（正样本 / 注入式负样本） ──');

const T41 = 'T-41 ';

/** 极简 DOM 桩：只实现视图实际用到的节点 API，零浏览器 / 零网络。 */
function t41Node(tag) {
  const n = {
    tag,
    textContent: '',
    className: '',
    hidden: false,
    disabled: false,
    selectedIndex: 0,
    attrs: {},
    classes: new Set(),
    children: [],
    get firstChild() { return this.children[0] || null; },
    appendChild(c) { c.parent = this; this.children.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    classList: {
      add: (c) => n.classes.add(c),
      remove: (c) => n.classes.delete(c),
      contains: (c) => n.classes.has(c)
    }
  };
  return n;
}
function t41Option() {
  const o = t41Node('option');
  let sel = false;
  Object.defineProperty(o, 'selected', {
    get() { return sel; },
    set(v) {
      sel = !!v;
      if (v && o.parent) {
        const i = o.parent.children.indexOf(o);
        if (i >= 0) o.parent.selectedIndex = i;
      }
    }
  });
  return o;
}
function t41Select() {
  const s = t41Node('select');
  const baseAppend = s.appendChild.bind(s);
  s.appendChild = (c) => {
    baseAppend(c);
    if (c.tag === 'option' && c.selected) s.selectedIndex = s.children.length - 1;
    return c;
  };
  Object.defineProperty(s, 'value', {
    get() { return s.children[s.selectedIndex]?.value || ''; },
    set(v) { const i = s.children.findIndex(o => o.value === v); if (i >= 0) s.selectedIndex = i; }
  });
  return s;
}
const t41RealDoc = globalThis.document;
const t41RealSetTimeout = globalThis.setTimeout;
const t41RealClearTimeout = globalThis.clearTimeout;
globalThis.document = { createElement: (tag) => tag === 'option' ? t41Option() : t41Node(tag) };

/** 同步接管 setTimeout/clearTimeout，断言 5200ms 计时与旧计时清空，不产生真实定时器。 */
function t41WithFakeTimers(fn) {
  const timers = [], cleared = [];
  globalThis.setTimeout = (cb, ms) => { timers.push({ cb, ms }); return timers.length; };
  globalThis.clearTimeout = (id) => { cleared.push(id); };
  try { return fn({ timers, cleared }); }
  finally { globalThis.setTimeout = t41RealSetTimeout; globalThis.clearTimeout = t41RealClearTimeout; }
}

function t41Harness(over = {}) {
  const live = {
    netPreflight: t41Node('div'), pfItems: t41Node('div'), pfSummary: t41Node('div'),
    pfTimer: null,
    netSignalSelect: t41Select(), btnNetSignalProbe: t41Node('button'), netSignalHint: t41Node('span')
  };
  const rec = { hideCalls: 0, pfTimerWrites: 0 };
  const base = {
    getNetPreflight: () => live.netPreflight,
    getPfItems: () => live.pfItems,
    getPfSummary: () => live.pfSummary,
    getPfTimer: () => live.pfTimer,
    setPfTimer: (t) => { live.pfTimer = t; rec.pfTimerWrites++; },
    hidePreflight: () => {
      rec.hideCalls++;
      if (live.pfTimer != null) { clearTimeout(live.pfTimer); live.pfTimer = null; }
    },
    getNetSignalSelect: () => live.netSignalSelect,
    getBtnNetSignalProbe: () => live.btnNetSignalProbe,
    getNetSignalHint: () => live.netSignalHint
  };
  const deps = { ...base, ...(over.deps || {}) };
  return { live, rec, deps, view: createNetDiagnosticsView(deps) };
}

/**
 * 同一判据函数：正样本全项通过；注入式负样本喂坏 deps 必须报警。
 * 覆盖：空态 option、选中与 selectedIndex 回退、locked/probing 锁定、
 *       preflight 条目与结论淡出、5200ms 计时、getter 跟随可变局部。
 */
function assertNetDiagnosticsViewContract(h) {
  const { view, live, rec } = h;
  t41WithFakeTimers(({ timers, cleared }) => {
    // ① 空态 option + 默认按钮/提示
    view.setBrokerMenu([], null);
    const sel = live.netSignalSelect;
    assert.equal(sel.children.length, 1, T41 + '空态 option');
    assert.equal(sel.children[0].tag, 'option', T41 + '空态 option');
    assert.equal(sel.children[0].value, '', T41 + '空态 option');
    assert.equal(sel.children[0].textContent, '暂无可用节点', T41 + '空态 option');
    assert.equal(sel.disabled, false, T41 + 'locked/probing 锁定');
    assert.equal(live.btnNetSignalProbe.disabled, false, T41 + 'locked/probing 锁定');
    assert.equal(live.btnNetSignalProbe.textContent, '重新测速', T41 + 'locked/probing 锁定');
    assert.equal(live.netSignalHint.textContent, '', T41 + 'locked/probing 锁定');

    // ② 逐项 option + selectedUrl 选中
    const items = [
      { url: 'wss://cn/mqtt', label: '国内主 · 42ms 优' },
      { url: 'wss://us/mqtt', label: '备用 · 180ms 良' }
    ];
    view.setBrokerMenu(items, 'wss://us/mqtt', { hint: '快检完成' });
    assert.equal(sel.children.length, 2, T41 + '逐项 option');
    assert.deepEqual(sel.children.map(o => [o.value, o.textContent]), [
      ['wss://cn/mqtt', '国内主 · 42ms 优'], ['wss://us/mqtt', '备用 · 180ms 良']
    ], T41 + '逐项 option');
    assert.equal(sel.children[1].selected, true, T41 + '选中与 selectedIndex 回退');
    assert.equal(sel.value, 'wss://us/mqtt', T41 + '选中与 selectedIndex 回退');
    assert.equal(live.netSignalHint.textContent, '快检完成', T41 + 'locked/probing 锁定');

    // ③ selectedUrl 不在列表 → selectedIndex = 0 回退
    view.setBrokerMenu(items, 'wss://missing/mqtt');
    assert.equal(sel.selectedIndex, 0, T41 + '选中与 selectedIndex 回退');
    assert.equal(sel.value, 'wss://cn/mqtt', T41 + '选中与 selectedIndex 回退');

    // ④ locked / probing 锁定
    view.setBrokerMenu(items, 'wss://cn/mqtt', { locked: true, hint: '建房后锁定' });
    assert.equal(sel.disabled, true, T41 + 'locked/probing 锁定');
    assert.equal(live.btnNetSignalProbe.disabled, true, T41 + 'locked/probing 锁定');
    assert.equal(live.btnNetSignalProbe.textContent, '重新测速', T41 + 'locked/probing 锁定');
    assert.equal(live.netSignalHint.textContent, '建房后锁定', T41 + 'locked/probing 锁定');
    view.setBrokerMenu(items, 'wss://cn/mqtt', { probing: true, hint: '测速中' });
    assert.equal(sel.disabled, false, T41 + 'locked/probing 锁定');
    assert.equal(live.btnNetSignalProbe.disabled, true, T41 + 'locked/probing 锁定');
    assert.equal(live.btnNetSignalProbe.textContent, '测速中…', T41 + 'locked/probing 锁定');

    // ⑤ setPreflight 逐项进度（conclusion = null）
    const checks = [
      { key: 'ws', label: '信令连接', state: 'ok', detail: '42ms' },
      { key: 'ice', label: 'ICE 连通', state: 'warn', detail: '检测中' }
    ];
    view.setPreflight(checks, null);
    assert.equal(live.pfItems.children.length, 2, T41 + 'preflight 条目与结论淡出');
    for (let i = 0; i < checks.length; i++) {
      const row = live.pfItems.children[i];
      assert.equal(row.className, 'pf-item', T41 + 'preflight 条目与结论淡出');
      assert.equal(row.getAttribute('data-state'), checks[i].state, T41 + 'preflight 条目与结论淡出');
      assert.deepEqual(row.children.map(c => c.className), ['pf-dot', 'pf-label', 'pf-detail'], T41 + 'preflight 条目与结论淡出');
      assert.equal(row.children[1].textContent, checks[i].label + '：', T41 + 'preflight 条目与结论淡出');
      assert.equal(row.children[2].textContent, checks[i].detail, T41 + 'preflight 条目与结论淡出');
    }
    assert.equal(live.pfSummary.hidden, true, T41 + 'preflight 条目与结论淡出');
    assert.equal(live.netPreflight.classes.has('is-open'), true, T41 + 'preflight 条目与结论淡出');
    assert.equal(live.netPreflight.getAttribute('aria-hidden'), 'false', T41 + 'preflight 条目与结论淡出');
    assert.equal(live.pfTimer, null, T41 + '5200ms 计时');

    // ⑥ 结论 + 5200ms 计时 + 清空旧 _pfTimer + 自动淡出回调
    view.setPreflight(checks, { verdict: 'ok', headline: '前置检测通过', advice: '可以建房' });
    assert.equal(live.pfSummary.hidden, false, T41 + 'preflight 条目与结论淡出');
    assert.equal(live.pfSummary.getAttribute('data-verdict'), 'ok', T41 + 'preflight 条目与结论淡出');
    assert.equal(live.pfSummary.children.length, 2, T41 + 'preflight 条目与结论淡出');
    assert.equal(live.pfSummary.children[0].textContent, '前置检测通过', T41 + 'preflight 条目与结论淡出');
    assert.equal(live.pfSummary.children[1].className, 'pf-advice', T41 + 'preflight 条目与结论淡出');
    assert.equal(live.pfSummary.children[1].textContent, '可以建房', T41 + 'preflight 条目与结论淡出');
    assert.equal(timers.length, 1, T41 + '5200ms 计时');
    assert.equal(timers[0].ms, 5200, T41 + '5200ms 计时');
    assert.equal(rec.pfTimerWrites, 1, T41 + '5200ms 计时');
    const firstTimer = live.pfTimer;
    timers[0].cb();
    assert.equal(rec.hideCalls, 1, T41 + 'preflight 条目与结论淡出');
    assert.equal(cleared.includes(firstTimer), true, T41 + '5200ms 计时');

    // ⑦ 新结论重置计时并清空旧条目
    view.setPreflight([], { verdict: 'fail', headline: '前置检测未通过', advice: '' });
    assert.equal(timers.length, 2, T41 + '5200ms 计时');
    assert.equal(timers[1].ms, 5200, T41 + '5200ms 计时');
    assert.equal(live.pfItems.children.length, 0, T41 + 'preflight 条目与结论淡出');
    assert.equal(live.pfSummary.children.length, 1, T41 + 'preflight 条目与结论淡出');

    // ⑧ getter 跟随可变局部（无构造快照）：换全部 DOM 与 pfTimer 后写入新对象
    const fresh = {
      netPreflight: t41Node('div'), pfItems: t41Node('div'), pfSummary: t41Node('div'),
      netSignalSelect: t41Select(), btnNetSignalProbe: t41Node('button'), netSignalHint: t41Node('span')
    };
    const old = { ...live };
    Object.assign(live, fresh);
    live.pfTimer = null;
    view.setBrokerMenu(items, 'wss://cn/mqtt', { hint: 'LIVE' });
    view.setPreflight(checks, { verdict: 'live', headline: 'LIVE', advice: '' });
    assert.equal(live.netSignalSelect.children.length, 2, T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(live.btnNetSignalProbe.textContent, '重新测速', T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(live.netSignalHint.textContent, 'LIVE', T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(live.pfItems.children.length, 2, T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(live.pfSummary.getAttribute('data-verdict'), 'live', T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(live.netPreflight.getAttribute('aria-hidden'), 'false', T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(old.netSignalHint.textContent, '测速中', T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(old.pfItems.children.length, 0, T41 + 'deps getter 跟随可变局部（无构造快照）');
    assert.equal(old.pfSummary.getAttribute('data-verdict'), 'fail', T41 + 'deps getter 跟随可变局部（无构造快照）');
    timers.at(-1).cb();
    assert.equal(rec.hideCalls, 2, T41 + 'deps getter 跟随可变局部（无构造快照）');
  });
}

ok('T-41 正样本 1 · 全项契约通过（空态/逐项 option、选中与回退、locked/probing、preflight 条目/结论、5200ms 计时、getter）', () => {
  assertNetDiagnosticsViewContract(t41Harness());
});

ok('T-41 正样本 2 · 全部 DOM 节点缺失时 no-op 降级，不抛错也不写计时', () => {
  t41WithFakeTimers(({ timers }) => {
    const h = t41Harness();
    h.live.netPreflight = null; h.live.pfItems = null; h.live.pfSummary = null;
    h.live.netSignalSelect = null; h.live.btnNetSignalProbe = null; h.live.netSignalHint = null;
    h.view.setBrokerMenu([{ url: 'wss://a', label: 'A' }], 'wss://a', { locked: true, probing: true });
    h.view.setPreflight([{ key: 'a', label: 'A', state: 'ok', detail: '1' }],
      { verdict: 'ok', headline: 'ok', advice: '' });
    assert.equal(timers.length, 0, T41 + '5200ms 计时');
    assert.equal(h.rec.hideCalls, 0, T41 + 'preflight 条目与结论淡出');
    assert.equal(h.live.pfTimer, null, T41 + '5200ms 计时');
  });
});

ok('T-41 正样本 3 · 部分 DOM 缺失（按钮/提示/select）安全跳过，下拉与浮层照常更新', () => {
  const h = t41Harness();
  h.live.btnNetSignalProbe = null;
  h.live.netSignalHint = null;
  h.view.setBrokerMenu([], null, { locked: true, probing: true, hint: '忽略' });
  assert.equal(h.live.netSignalSelect.children.length, 1, T41 + '空态 option');
  assert.equal(h.live.netSignalSelect.disabled, true, T41 + 'locked/probing 锁定');
  h.view.setPreflight([{ key: 'a', label: 'A', state: 'ok', detail: '1' }], null);
  assert.equal(h.live.pfItems.children.length, 1, T41 + 'preflight 条目与结论淡出');
});

ok('T-41 正样本 4 · getter 跟随可变局部（无构造快照）：换 DOM/状态局部后同一判据仍成立', () => {
  const h1 = t41Harness(), h2 = t41Harness();
  let current = h1.live;
  const dynDeps = {
    getNetPreflight: () => current.netPreflight,
    getPfItems: () => current.pfItems,
    getPfSummary: () => current.pfSummary,
    getPfTimer: () => current.pfTimer,
    setPfTimer: (t) => { current.pfTimer = t; h2.rec.pfTimerWrites++; },
    hidePreflight: () => {
      h2.rec.hideCalls++;
      if (current.pfTimer != null) { clearTimeout(current.pfTimer); current.pfTimer = null; }
    },
    getNetSignalSelect: () => current.netSignalSelect,
    getBtnNetSignalProbe: () => current.btnNetSignalProbe,
    getNetSignalHint: () => current.netSignalHint
  };
  const view = createNetDiagnosticsView(dynDeps);
  current = h2.live;
  assertNetDiagnosticsViewContract({ live: h2.live, rec: h2.rec, deps: dynDeps, view });
  assert.equal(h1.rec.hideCalls, 0, T41 + 'deps getter 跟随可变局部（无构造快照）');
  assert.equal(h1.live.netSignalHint.textContent, '', T41 + 'deps getter 跟随可变局部（无构造快照）');
});

// 注入式负样本：坏 deps / 坏 DOM 策略喂给同一个 assertNetDiagnosticsViewContract，证明判据会报警
ok('T-41 注入式负样本 1 · 快照式坏 getNetSignalSelect 被 getter 判据拒绝', () => {
  const h = t41Harness();
  const snapshot = h.live.netSignalSelect;
  h.deps.getNetSignalSelect = () => snapshot;
  assert.throws(() => assertNetDiagnosticsViewContract(h), /T-41 deps getter 跟随可变局部（无构造快照）/);
});

ok('T-41 注入式负样本 2 · 坏 setPfTimer（空转）被 5200ms 计时判据拒绝', () => {
  assert.throws(
    () => assertNetDiagnosticsViewContract(t41Harness({ deps: { setPfTimer: () => {} } })),
    /T-41 5200ms 计时/
  );
});

ok('T-41 注入式负样本 3 · 坏 hidePreflight（空转）被结论淡出判据拒绝', () => {
  assert.throws(
    () => assertNetDiagnosticsViewContract(t41Harness({ deps: { hidePreflight: () => {} } })),
    /T-41 (preflight 条目与结论淡出|5200ms 计时|deps getter 跟随可变局部（无构造快照）)/
  );
});

ok('T-41 注入式负样本 4 · 坏策略 getPfSummary（恒 null）被结论判据拒绝', () => {
  assert.throws(
    () => assertNetDiagnosticsViewContract(t41Harness({ deps: { getPfSummary: () => null } })),
    /T-41 preflight 条目与结论淡出/
  );
});

ok('T-41 注入式负样本 5 · 坏 DOM 策略（createElement 不产 option）被 DOM API 判据拒绝', () => {
  const realCreate = globalThis.document.createElement;
  globalThis.document.createElement = () => t41Node('div');
  try {
    assert.throws(() => assertNetDiagnosticsViewContract(t41Harness()), /T-41 空态 option/);
  } finally {
    globalThis.document.createElement = realCreate;
  }
});

if (t41RealDoc === undefined) delete globalThis.document;
else globalThis.document = t41RealDoc;

console.log(`\n✓ check-serviceprobe 通过：${pass} passed / ${neg} neg passed`);
