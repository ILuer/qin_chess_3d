/**
 * check-ipv6.mjs —— IPv6 优先 + 局域网直连（默认候选全保留）门禁
 *
 * 2026-12-25 用户裁定取代旧「强制 IPv6 / 剔除 IPv4」红线：
 *   signaling.ts 不再过滤本地 SDP（observeLocalSdp 仅统计，原样返回）；
 *   filterSdpToGlobalIpv6 保留为纯统计工具，供 netDiag 观测全局 IPv6 候选数。
 */
import assert from 'node:assert/strict';
import {
  isGlobalIpv6, candidateAddress, filterSdpToGlobalIpv6, hasGlobalIpv6
} from '../src/net/ipv6.ts';
import { NetDiagnostics } from '../src/net/diagnostics.ts';
import { SignalError } from '../src/net/signaling.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = [path.resolve(here, '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'net', 'signaling.ts'))) ?? process.cwd();

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); console.error('  ❌ ' + name + '\n     Missing expected exception'); process.exitCode = 1; }
  catch (e) { pass++; console.log('  ✅ ' + name); }
}

const V6_GLOBAL = '240e:3b1:4c2:900::5';       // 中国电信全局单播
const V6_CF = '2606:4700:4700::1111';           // Cloudflare 全局单播
const V6_ULA = 'fd00:1234:5678::1';
const V6_LL = 'fe80::1a2b:3c4d';
const V6_LOOP = '::1';
const V6_MAPPED = '::ffff:192.168.1.7';

function cand(addr, type = 'host', idx = 1) {
  return `a=candidate:${idx} 1 udp 2130706431 ${addr} 5${String(idx).padStart(4, '0')} typ ${type}`;
}

ok('全局单播 IPv6（2000::/3）判定为真', () => {
  assert.equal(isGlobalIpv6(V6_GLOBAL), true);
  assert.equal(isGlobalIpv6(V6_CF), true);
  assert.equal(isGlobalIpv6('2a01:4f8:c2c:123::1'), true);   // 2xxx 段
  assert.equal(isGlobalIpv6('3fff:ffff::1'), true);          // 3fff 上界
});

ok('IPv4 / mDNS / ULA / link-local / loopback / mapped / zone id 全部剔除', () => {
  for (const bad of ['192.168.1.7', '203.0.113.9', 'abc-1234.local', V6_ULA,
    V6_LL, V6_LOOP, V6_MAPPED, '::', V6_GLOBAL + '%eth0', '', 'garbage']) {
    assert.equal(isGlobalIpv6(bad), false, `不应通过: ${bad}`);
  }
});

ok('candidateAddress 精确取出第六字段（不被 IPv6 冒号干扰）', () => {
  assert.equal(candidateAddress(cand(V6_GLOBAL)), V6_GLOBAL);
  assert.equal(candidateAddress(cand('192.168.1.7')), '192.168.1.7');
  assert.equal(candidateAddress('v=0'), '');
});

ok('SDP 过滤：只留全局 IPv6，非候选行原样保真', () => {
  const lines = [
    'v=0',
    'o=- 123456 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    cand('192.168.1.7', 'host', 1),
    cand('abc-1234.local', 'host', 2),
    cand('203.0.113.9', 'srflx', 3),
    cand(V6_ULA, 'host', 4),
    cand(V6_GLOBAL, 'host', 5),
    cand(V6_CF, 'srflx', 6),
    'a=ice-ufrag:ABCD',
    'a=ice-pwd:xyzxyzxyz',
    'a=fingerprint:sha-256 AA:BB',
    'a=end-of-candidates'
  ];
  const r = filterSdpToGlobalIpv6(lines.join('\r\n'));
  assert.equal(r.stats.total, 6);
  assert.equal(r.stats.globalV6, 2);
  assert.equal(r.stats.dropped, 4);
  const out = r.sdp.split('\r\n');
  assert.ok(out.includes(lines[0]) && out.includes(lines[4]));
  assert.ok(out.includes(cand(V6_GLOBAL, 'host', 5)) && out.includes(cand(V6_CF, 'srflx', 6)));   // 两条全局 IPv6
  assert.ok(out.includes('a=ice-ufrag:ABCD') && out.includes('a=end-of-candidates'));
  assert.ok(!out.some(l => l.includes('192.168.1.7') || l.includes('.local') || l.includes('fd00:')));
});

ok('无全局 IPv6 的 SDP：globalV6=0，hasGlobalIpv6=false', () => {
  const sdp = ['v=0', cand('192.168.1.7'), cand('abc.local')].join('\n');
  const r = filterSdpToGlobalIpv6(sdp);
  assert.equal(r.stats.globalV6, 0);
  assert.equal(r.stats.dropped, 2);
  assert.equal(hasGlobalIpv6(sdp), false);
  assert.equal(hasGlobalIpv6(['v=0', cand(V6_GLOBAL)].join('\n')), true);
});

ok('空串 / 畸形输入：不抛异常，统计归零', () => {
  assert.deepEqual(filterSdpToGlobalIpv6('').stats, { total: 0, globalV6: 0, dropped: 0 });
  assert.deepEqual(filterSdpToGlobalIpv6(null).stats, { total: 0, globalV6: 0, dropped: 0 });
  assert.equal(filterSdpToGlobalIpv6('v=0\n').sdp, 'v=0\n');
});

ok('NO_IPV6 错误码可被 SignalError 携带且 code 可读', () => {
  const e = new SignalError('NO_IPV6', '无 IPv6');
  assert.equal(e.code, 'NO_IPV6');
  assert.equal(e.name, 'SignalError');
});

ok('诊断记录 IPv6 过滤统计并在文本中体现', () => {
  const d = new NetDiagnostics();
  d.reset('host');
  d.setIpv6Filter({ total: 6, globalV6: 2, dropped: 4 });
  const s = d.snapshot();
  assert.deepEqual(s.ipv6Filter, { total: 6, globalV6: 2, dropped: 4 });
  assert.match(d.formatText(), /IPv6 候选统计\(IPv6优先·未过滤\): 原始=6 全局IPv6=2 其余=4/);
  d.reset('guest');
  assert.equal(d.snapshot().ipv6Filter, null);
});

function assertDefaultCandidates(src) {
  const fnAt = src.indexOf('function observeLocalSdp(');
  assert.ok(fnAt >= 0, '必须存在 observeLocalSdp 而非 enforceIpv6LocalSdp');
  assert.ok(!src.includes('enforceIpv6LocalSdp'), '禁止恢复强制 IPv6 硬过滤');
  const body = src.slice(fnAt, src.indexOf('\n}', fnAt) + 2);
  assert.ok(body.includes('return sdp;'), 'observeLocalSdp 必须原样返回 SDP');
  assert.ok(!body.includes('return r.sdp;'), 'observeLocalSdp 不得返回过滤后的 SDP');
  assert.ok(!body.includes('NO_IPV6'), '不得因无全局 IPv6 抛错阻断局域网直连');
  assert.equal((src.match(/observeLocalSdp\(gathered\)/g) || []).length, 2, 'offer 与 answer 均走原样观察');
}

const signalingSrc = fs.readFileSync(path.join(root, 'src', 'net', 'signaling.ts'), 'utf8');
ok('signaling.ts 本地 SDP 原样发送（IPv6 优先 + 局域网 host 候选保留）', () => {
  assertDefaultCandidates(signalingSrc);
});

okNegative('负样本：恢复强制 IPv6 硬过滤（返回 r.sdp）必须被拒', () => {
  assertDefaultCandidates(signalingSrc.replace('return sdp;', 'return r.sdp;'));
});

console.log(`\nIPV6: ${pass} passed`);
