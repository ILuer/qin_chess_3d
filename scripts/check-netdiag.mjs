/**
 * check-netdiag.mjs —— 网络诊断纯逻辑门禁
 *
 * 覆盖：SDP 候选分类（host/srflx/prflx/relay）/ 四类判定文案 /
 *       gathering 记录（含 8s 超时标记）/ 状态序列与失败原因 / reset 清爽 /
 *       ICE 宽限常量存在。诊断只读不改行为，故全部可在 node 侧断言。
 */
import assert from 'node:assert/strict';
import {
  countSdpCandidates, candidateVerdict, NetDiagnostics, netDiag
} from '../src/net/diagnostics.ts';
import { ICE_DISCONNECT_GRACE_MS, ICE_GATHER_TIMEOUT_MS } from '../src/net/signaling.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

const SDP_HOST = [
  'v=0',
  'a=candidate:1 1 UDP 2130706431 192.168.1.7 50000 typ host',
  'a=candidate:2 1 UDP 2130706431 10.0.0.2 50001 typ host'
].join('\r\n');
const SDP_SRFLX = [
  'v=0',
  'a=candidate:1 1 UDP 2130706431 192.168.1.7 50000 typ host',
  'a=candidate:3 1 UDP 1694498815 203.0.113.9 50002 typ srflx raddr 192.168.1.7 rport 50000'
].join('\r\n');
const SDP_RELAY = 'a=candidate:4 1 UDP 16777215 198.51.100.3 50003 typ relay raddr 203.0.113.9 rport 50002';

ok('SDP 候选分类：host/srflx/prflx/relay 精确计数', () => {
  assert.deepEqual(countSdpCandidates(SDP_HOST), { host: 2, srflx: 0, prflx: 0, relay: 0 });
  assert.deepEqual(countSdpCandidates(SDP_SRFLX), { host: 1, srflx: 1, prflx: 0, relay: 0 });
  assert.equal(countSdpCandidates(SDP_RELAY).relay, 1);
  assert.deepEqual(countSdpCandidates(''), { host: 0, srflx: 0, prflx: 0, relay: 0 });
});

ok('判定：两端无反射候选 → STUN 不可达/UDP 被封', () => {
  const h = countSdpCandidates(SDP_HOST);
  assert.match(candidateVerdict(h, h), /STUN 不可达|UDP/);
});

ok('判定：仅一端有反射候选 → 对端 STUN 不可达/对称 NAT', () => {
  const h = countSdpCandidates(SDP_HOST);
  const s = countSdpCandidates(SDP_SRFLX);
  assert.match(candidateVerdict(s, h), /仅一端/);
});

ok('判定：两端均有反射候选仍失败 → 对称 NAT/CGNAT', () => {
  const s = countSdpCandidates(SDP_SRFLX);
  assert.match(candidateVerdict(s, s), /对称 NAT|CGNAT/);
});

ok('判定：含 relay → 提示 TURN 拓扑', () => {
  const s = countSdpCandidates(SDP_RELAY);
  assert.match(candidateVerdict(s, s), /relay|TURN/);
});

ok('诊断记录：gathering 超时标记 + 状态序列 + 失败原因 + reset 清爽', () => {
  const d = new NetDiagnostics();
  d.reset('host');
  d.setLocalSdp(SDP_HOST);
  d.setRemoteSdp(SDP_SRFLX);
  d.setStunTried(3);
  d.gatheringDone(8100, true);
  d.iceState('checking');
  d.iceState('failed');
  d.fail('ICE 连接失败');
  const s = d.snapshot();
  assert.equal(s.role, 'host');
  assert.equal(s.stunTried, 3);
  assert.equal(s.gathering.timedOut, true);
  assert.equal(s.gathering.candidates.host, 2);
  assert.equal(s.localCandidates.host, 2);
  assert.equal(s.remoteCandidates.srflx, 1);
  assert.equal(s.failure, 'ICE 连接失败');
  assert.equal(s.connected, false);
  assert.ok(s.events.length >= 4);
  const text = d.formatText();
  assert.match(text, /连接诊断/);
  assert.match(text, /8s 超时/);
  assert.match(text, /判定:/);
  // reset 后干净
  d.reset('guest');
  const s2 = d.snapshot();
  assert.equal(s2.failure, null);
  assert.equal(s2.connected, false);
  assert.equal(s2.localCandidates.host, 0);
});

ok('全局单例可用 + 宽限/超时常量就位', () => {
  assert.equal(typeof netDiag.formatText, 'function');
  assert.ok(ICE_DISCONNECT_GRACE_MS >= 3000, 'disconnected 宽限至少 3s');
  assert.equal(ICE_GATHER_TIMEOUT_MS, 8000);
});

console.log(`\nNETDIAG: ${pass} passed`);
