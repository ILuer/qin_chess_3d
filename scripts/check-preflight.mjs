/**
 * check-preflight.mjs —— 联机前置网络检测门禁
 *
 * 覆盖：候选行解析 / WARP 隧道段识别 / ICE 候选分布统计 / 三态分类
 *      （原生 IPv6 / 仅反射 / 隧道 / 离线 / STUN 可达与超时 / 信令快检三态）
 *      / 整体结论分级 / runPreflight 编排（并发、逐项回调、异常不抛、恒 resolve）。
 */
import assert from 'node:assert/strict';
import {
  isTunnelV6, parseCandidate, analyzeIceCandidates, parseCloudflareTrace, warpSuspected,
  classifyNetwork, classifyStun, classifySignal, summarizePreflight, runPreflight
} from '../src/net/preflight.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function cand(addr, type, idx = 1) {
  return `candidate:${idx} 1 udp 2130706431 ${addr} 5${String(idx).padStart(4, '0')} typ ${type}`;
}

ok('parseCandidate 兼容 onicecandidate 与 a= SDP 两种形态', () => {
  assert.deepEqual(parseCandidate(cand('2408:8207::5', 'host')), { address: '2408:8207::5', type: 'host' });
  assert.deepEqual(parseCandidate('a=' + cand('2a09:bac5::26b', 'srflx')), { address: '2a09:bac5::26b', type: 'srflx' });
  assert.equal(parseCandidate('v=0'), null);
});

ok('isTunnelV6 识别 WARP 段，且不影响普通全局 IPv6', () => {
  assert.equal(isTunnelV6('2a09:bac5:1f4c:1846::26b:a1'), true);
  assert.equal(isTunnelV6('2606:4700:cf1:1000::4'), true);
  assert.equal(isTunnelV6('2606:4700:0cf1:1000::4'), true); // 前导零写法：0cf1 === cf1（旧字符串匹配会漏）
  assert.equal(isTunnelV6('2408:8207:1941::5'), false);
  assert.equal(isTunnelV6('2606:4700:4700::1111'), false); // 1.1.1.1 公共 DNS 不是隧道
  assert.equal(isTunnelV6('192.168.1.7'), false);          // IPv4 不算
  assert.equal(isTunnelV6('fd00::1'), false);
});

ok('parseCloudflareTrace 解析官方 warp 标记，其它字段不干扰', () => {
  const trace = 'fl=619f187\nh=dev-chess.pages.dev\nip=104.28.240.153\nwarp=on\ngateway=on\n';
  assert.equal(parseCloudflareTrace(trace), true);
  assert.equal(parseCloudflareTrace('warp=on'), true);
  assert.equal(parseCloudflareTrace('warp=off\n'), false);
  assert.equal(parseCloudflareTrace('ip=1.2.3.4\nloc=CN\n'), null);
  assert.equal(parseCloudflareTrace('swarp=on\n'), null);   // 不能把子串当信号
  assert.equal(parseCloudflareTrace(''), null);
});

ok('analyzeIceCandidates 正确分布 host/srflx/tunnel/IPv4', () => {
  const lines = [
    cand('7a4a0abd.local', 'host', 1),                       // mDNS，忽略
    cand('2408:8207:1941::5', 'host', 2),                    // 原生 IPv6 host
    cand('2a09:bac5:1f4c::26b', 'srflx', 3),                 // WARP srflx
    cand('104.28.158.223', 'srflx', 4),                      // IPv4 srflx
    cand('111.196.132.30', 'srflx', 5),
    'garbage'
  ];
  const o = analyzeIceCandidates(lines, 1234, false);
  assert.equal(o.hostV6, 1);
  assert.equal(o.srflxV6, 1);
  assert.equal(o.tunnelV6, 1);
  assert.equal(o.srflxV4, 2);
  assert.equal(o.gatherMs, 1234);
  assert.equal(o.timedOut, false);
});

const baseObs = (over = {}) => ({ hostV6: 0, srflxV6: 0, tunnelV6: 0, srflxV4: 0, gatherMs: 800, timedOut: false, warpTrace: null, ...over });

ok('warpSuspected：官方 trace 优先，前缀兜底，均缺则不猜', () => {
  assert.equal(warpSuspected(baseObs({ srflxV6: 1, tunnelV6: 1 })), true);        // 前缀命中
  assert.equal(warpSuspected(baseObs({ srflxV6: 1 }), true), true);               // trace=on，无前缀也认
  assert.equal(warpSuspected(baseObs({ srflxV6: 1 }), false), false);             // trace=off 且无前缀
  assert.equal(warpSuspected(baseObs({ srflxV6: 1 }), null), false);
  assert.equal(warpSuspected(baseObs({ srflxV6: 1, warpTrace: true })), true);    // 走 obs 内嵌字段
});

ok('classifyNetwork：原生 IPv6 host 为 ok', () => {
  assert.deepEqual(classifyNetwork(true, baseObs({ hostV6: 1 })), { state: 'ok', detail: '原生 IPv6 就绪' });
});

ok('classifyNetwork：WARP 隧道仅反射为 warn 且点名 WARP', () => {
  const r = classifyNetwork(true, baseObs({ srflxV6: 2, tunnelV6: 2 }));
  assert.equal(r.state, 'warn');
  assert.match(r.detail, /WARP/);
});

ok('classifyNetwork：非隧道仅反射 warn；无 IPv6 fail；离线 fail', () => {
  assert.equal(classifyNetwork(true, baseObs({ srflxV6: 1 })).state, 'warn');
  assert.equal(classifyNetwork(true, baseObs()).state, 'fail');
  assert.equal(classifyNetwork(false, baseObs({ hostV6: 1 })).state, 'fail');
});

ok('classifyNetwork：官方 trace 只改文案点名，不改 warn 分级', () => {
  const on = classifyNetwork(true, baseObs({ srflxV6: 2 }), true);
  assert.equal(on.state, 'warn');
  assert.match(on.detail, /WARP/);
  const off = classifyNetwork(true, baseObs({ srflxV6: 2 }), false);
  assert.equal(off.state, 'warn');
  assert.doesNotMatch(off.detail, /WARP/);
  const host = classifyNetwork(true, baseObs({ hostV6: 1 }), true);
  assert.equal(host.state, 'ok');   // 有原生 host 时即使 trace=on 也判就绪
});

ok('classifyStun：反射候选 ok；超时与无反射 warn', () => {
  assert.equal(classifyStun(baseObs({ srflxV6: 1 })).state, 'ok');
  assert.equal(classifyStun(baseObs({ srflxV4: 3 })).state, 'ok');
  assert.equal(classifyStun(baseObs({ timedOut: true })).state, 'warn');
  assert.equal(classifyStun(baseObs()).state, 'warn');
});

ok('classifySignal：三态（已测/未响应）与最快延迟', () => {
  assert.equal(classifySignal([]).state, 'warn');
  assert.equal(classifySignal([{ url: 'a', rttMs: null }]).state, 'warn');
  assert.equal(classifySignal([{ url: 'a', rttMs: undefined }]).state, 'warn');
  const r = classifySignal([{ url: 'a', rttMs: 45 }, { url: 'b', rttMs: 210 }]);
  assert.equal(r.state, 'ok');
  assert.match(r.detail, /最快 45ms/);
});

ok('summarizePreflight：blocked / caution(WARP) / ready 分级', () => {
  const mk = (network, stun, signal, nd = '', warpLikely = false) => [
    { key: 'network', label: '网络', state: network, detail: nd, warpLikely },
    { key: 'stun', label: 'STUN', state: stun, detail: '' },
    { key: 'signal', label: '信令', state: signal, detail: '' }
  ];
  assert.equal(summarizePreflight(mk('fail', 'ok', 'ok')).verdict, 'blocked');
  const warp = summarizePreflight(mk('warn', 'ok', 'ok', '疑似 WARP/隧道，仅反射地址', true));
  assert.equal(warp.verdict, 'caution');
  assert.match(warp.headline, /WARP/);
  // 🔴 结论读结构化信号：即便文案含 WARP，未标记 warpLikely 也不该点名 WARP
  const noFlag = summarizePreflight(mk('warn', 'ok', 'ok', '疑似 WARP/隧道，仅反射地址', false));
  assert.equal(noFlag.verdict, 'caution');
  assert.doesNotMatch(noFlag.headline, /WARP/);
  assert.equal(summarizePreflight(mk('ok', 'ok', 'ok')).verdict, 'ready');
  assert.equal(summarizePreflight(mk('ok', 'warn', 'warn')).verdict, 'caution');
});

await okAsync('runPreflight：并发完成、逐项回调、结论就绪', async () => {
  const seen = [];
  const report = await runPreflight({
    isOnline: () => true,
    probeIce: async () => baseObs({ hostV6: 1, srflxV6: 1 }),
    probeSignal: async () => [{ url: 'a', rttMs: 50 }],
    onProgress: (checks) => seen.push(checks.map(c => c.state).join('/'))
  });
  assert.equal(report.verdict, 'ready');
  assert.equal(report.checks.length, 3);
  assert.ok(seen.length >= 2, '应至少回调初始态与完成态');
  assert.equal(seen[0], 'checking/checking/checking');
  assert.equal(seen[seen.length - 1], 'ok/ok/ok');
});

await okAsync('runPreflight：探测抛异常时不 reject，标为 warn', async () => {
  const report = await runPreflight({
    isOnline: () => true,
    probeIce: async () => { throw new Error('boom'); },
    probeSignal: async () => { throw new Error('boom'); }
  });
  assert.equal(report.verdict, 'caution');
  assert.ok(report.checks.every(c => c.state === 'warn'));
});

await okAsync('runPreflight：未注入探测时恒 resolve 且全部 warn', async () => {
  const report = await runPreflight({ isOnline: () => true });
  assert.equal(report.checks.length, 3);
  assert.ok(report.checks.every(c => c.state === 'warn'));
});

console.log(`\nPREFLIGHT: ${pass} passed`);
