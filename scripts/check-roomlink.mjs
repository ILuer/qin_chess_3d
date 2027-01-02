/**
 * check-roomlink.mjs —— 房间链接协议门禁
 *
 * 覆盖：往返 / fragment 不外泄 / 字段严格校验 / SDP 与私钥绝不入链 /
 *       信令地址可选 / 坏链降级 / 从链接取房间号。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  RESUME_STORAGE_KEY, RESUME_MAX_AGE_MS, createResumeRecord,
  normalizeResumeRecord, resumeRecordToLink, planResumeEntry
} from '../src/net/sessionResume.ts';
import {
  ROOM_LINK_VERSION, ROOM_LINK_HASH_KEY, SIGNAL_CODES, ROOM_CODE_PREFIX, ROOM_CODE_PREFIX_V2,
  createRoomSecret, normalizeRoomLink, encodeRoomLink, decodeRoomLink, roomIdFromLink,
  encodeRoomCode, decodeRoomCode, roomCodeToLink, encodeRoomShortLink
} from '../src/net/roomLink.ts';
import { encodeQr } from '../src/ui/qr/qr.ts';
import { SUPPORTED_MODES, registerSupportedMode } from '../src/core/defaultMode.ts';
import { base64UrlToBytes } from '../src/net/bin.ts';
import { calleesOf, calleesOfFile, callArgsContain } from './lib/static-graph.mjs';
import { SignalingSession, decodeSignalMessage } from '../src/net/signaling.ts';
import {
  parseHashRoomLink, planRoomLinkEntry, planScannedTextRoute, scanAttachReject,
  buildRoomLinkPayload, planQuickRoomPanel, shouldApplyPreflightResult,
  planPreflightProgress
} from '../src/net/roomEntryPolicy.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
const rnd = (fill) => (len) => new Uint8Array(len).fill(fill);
const rid = 'a'.repeat(32);
const sec = createRoomSecret(rnd(3));

console.log('── 房间链接协议门禁 ──');

ok('会话临时密钥：32B base64url', () => {
  const s = createRoomSecret(rnd(9));
  assert.equal(typeof s, 'string');
  assert.equal(base64UrlToBytes(s).length, 32);
});

ok('链接往返：字段全等（rid/sec/g/role/nick/sig）', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 2, role: 'spectator', nick: '棋友', sig: 'wss://broker.emqx.io:8084/mqtt' };
  const url = encodeRoomLink('https://talk.qin-chess-3d.pages.dev/', link);
  const out = decodeRoomLink(url);
  assert.deepEqual(out, link);
});

ok('链接不含 SDP 明文 / 不含助记词 / 不含 wss 之外的服务器数据', () => {
  const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', nick: mnemonic };
  const url = encodeRoomLink('https://x/', link);
  // nick 被截到 24 字符，完整助记词不会整体出现
  assert.equal(url.includes(mnemonic), false);
  // 不含典型 SDP 字段
  assert.equal(url.toLowerCase().includes('v=0'), false);
  assert.equal(url.toLowerCase().includes('a=candidate'), false);
});

ok('全部内容在 #fragment：# 之前不含任何坐标载荷', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'host' };
  const url = encodeRoomLink('https://talk.qin-chess-3d.pages.dev/#old=1', link);
  const before = url.split('#')[0];
  assert.equal(before, 'https://talk.qin-chess-3d.pages.dev/');
  assert.equal(url.includes('#' + ROOM_LINK_HASH_KEY + '='), true);
  assert.equal(url.includes('old=1'), false, '旧 hash 被替换');
});

ok('信令地址可选：缺省链接无 sig', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: ' spectator' };
  link.role = 'spectator';
  const out = normalizeRoomLink(link);
  assert.ok(out);
  assert.equal(out.sig, undefined);
});

ok('核心字段非法一律拒绝（rid/sec/g/role/版本）', () => {
  const base = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest' };
  assert.equal(normalizeRoomLink({ ...base, v: 99 }), null);
  assert.equal(normalizeRoomLink({ ...base, rid: 'xyz' }), null);
  assert.equal(normalizeRoomLink({ ...base, sec: 'short' }), null);
  assert.equal(normalizeRoomLink({ ...base, g: 0 }), null);
  assert.equal(normalizeRoomLink({ ...base, role: 'hacker' }), null);
});

ok('sig 非 wss / 非法格式 → 宽容忽略（链接仍有效，sig 不落地）', () => {
  const base = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest' };
  assert.equal(normalizeRoomLink({ ...base, sig: 'http://insecure' })?.sig, undefined);
  assert.equal(normalizeRoomLink({ ...base, sig: 'wss://broker host/x' })?.sig, undefined);
  assert.equal(normalizeRoomLink({ ...base, sig: 'wss://broker.emqx.io:8084/mqtt' })?.sig, 'wss://broker.emqx.io:8084/mqtt');
});

ok('坏链 / 无 hash / 非本协议的 hash → null', () => {
  assert.equal(decodeRoomLink(''), null);
  assert.equal(decodeRoomLink('https://x/'), null);
  assert.equal(decodeRoomLink('https://x/#other=1'), null);
  assert.equal(decodeRoomLink('https://x/#qin=notbase64!!'), null);
});

ok('roomIdFromLink 便捷提取；坏链返回 null', () => {
  const url = encodeRoomLink('https://x/', { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'spectator' });
  assert.equal(roomIdFromLink(url), rid);
  assert.equal(roomIdFromLink('bad'), null);
});

ok('紧凑码往返：rid/sec/g/role/sig 全等（nick 不入码）', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 3, role: 'spectator', sig: SIGNAL_CODES.c };
  const code = encodeRoomCode(link);
  assert.ok(code && code.startsWith(ROOM_CODE_PREFIX_V2), 'P3/sec v2：紧凑码须发 Q2（QUERY）前缀');
  const out = decodeRoomCode(code);
  assert.deepEqual(out, link);
  // 紧凑码要短到能塞进 QR v5（M 级 data 86B → 约 114 base64url 字符）
  assert.ok(code.length <= 100, '紧凑码长度 ' + code.length + ' 需 ≤100 才能进二维码');
});

ok('紧凑码可被 QR 编码并装下（扫码路径可用）', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: SIGNAL_CODES.e };
  const code = encodeRoomCode(link);
  const qr = encodeQr(code);
  assert.ok(qr, '紧凑码必须能编码为二维码');
  assert.ok(qr.size <= 37, '应落在 v5(size=37) 以内，实际 size=' + qr.size);
});

ok('紧凑码→完整链接→RoomLink 一致', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 2, role: 'spectator', sig: SIGNAL_CODES.h };
  const full = roomCodeToLink(encodeRoomCode(link), 'https://talk.qin-chess-3d.pages.dev/');
  assert.ok(full);
  assert.deepEqual(decodeRoomLink(full), link);
});

ok('紧凑码负样本：自定义 sig / 坏前缀 / 坏长度 / 篡改 → null', () => {
  assert.equal(encodeRoomCode({ v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: 'wss://my.server/x' }), null);
  assert.equal(decodeRoomCode('X1abc'), null);
  assert.equal(decodeRoomCode(ROOM_CODE_PREFIX_V2 + 'short'), null);
  const code = encodeRoomCode({ v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest' });
  const flipped = ROOM_CODE_PREFIX_V2 + (code.slice(2, 3) === 'A' ? 'B' : 'A') + code.slice(3);
  assert.equal(decodeRoomCode(flipped)?.rid === rid, false, '篡改后 rid 不应保持');
});

ok('扫码短链是真实可点开的 URL，且 #qin=Q2 可被 currentRoomLink 解析', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: SIGNAL_CODES.c };
  const base = 'https://dev-chess.pages.dev/';
  const short = encodeRoomShortLink(base, link);
  assert.ok(short, '短链应生成成功');
  assert.ok(short.startsWith('https://dev-chess.pages.dev/#qin=Q2'), '必须是站点 URL + #qin=Q2 紧凑码');
  assert.equal(short.includes('#old'), false);
  // 模拟 currentRoomLink 的 fragment 兜底解析：取出 qin= 后的值喂 decodeRoomCode
  const part = short.slice(short.indexOf('#') + 1).split('&').find(p => p.startsWith(ROOM_LINK_HASH_KEY + '='));
  assert.ok(part, '短链应含 qin= 段');
  const fragVal = part.slice(ROOM_LINK_HASH_KEY.length + 1);
  assert.deepEqual(decodeRoomCode(fragVal), link, '短链解析回的 RoomLink 必须全等');
  // 短链可作为二维码内容（真实扫码路径）
  const qr = encodeQr(short);
  assert.ok(qr, '短链必须能被 QR 编码');
  assert.ok(qr.size <= 45, '短链应落在 v7(size=45) 内，实际 size=' + qr.size);
});

ok('扫码短链负样本：自定义 sig / 空 base → null', () => {
  const base = 'https://x/';
  const customSig = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: 'wss://custom.example/mqtt' };
  assert.equal(encodeRoomShortLink(base, customSig), null, '自定义信令地址压不成短码，应让调用方降级完整链接');
  assert.equal(encodeRoomShortLink('', { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest' }), null);
});

// ── T-34：roomEntryPolicy 行为断言（≥5 正样本 + ≥4 注入式负样本）────────────
// 判据口径：不扫描 main.ts 文本，直接对纯决策模块注入正/负输入与坏策略变体。
const P = {
  parseHashRoomLink, planRoomLinkEntry, planScannedTextRoute, scanAttachReject,
  buildRoomLinkPayload, planQuickRoomPanel, shouldApplyPreflightResult, planPreflightProgress
};
const base = 'https://dev-chess.pages.dev/';
const sig = SIGNAL_CODES.c;
const hostLink = { v: ROOM_LINK_VERSION, rid, sec, g: 2, role: 'host', nick: '棋友', sig };
const fullLink = encodeRoomLink(base, hostLink);
const compact = encodeRoomCode(hostLink);
const { nick: _compactNick, ...compactLink } = hostLink; // 紧凑码不含 nick
const preventry = (role, modeRole) => P.planRoomLinkEntry({ ...hostLink, role }, modeRole);

function assertHashParse(policy) {
  const frag = fullLink.slice(fullLink.indexOf('#'));
  assert.deepEqual(policy.parseHashRoomLink(frag), hostLink, 'direct #qin=<json> 必须解析');
  assert.deepEqual(policy.parseHashRoomLink('#qin=' + compact), compactLink, '#qin=Q2 短链必须解析');
  assert.deepEqual(policy.parseHashRoomLink('#code=' + compact), compactLink, '#code=Q2 紧凑码兜底必须解析');
  assert.deepEqual(policy.parseHashRoomLink('#foo=1&code=' + compact), compactLink, '多段 fragment 兜底必须解析');
  assert.deepEqual(policy.parseHashRoomLink('#foo&code=' + compact), compactLink, '无 = 段跳过，其余段仍可解析');
  // 注入式坏输入：非法 fragment 一律 null，不静默放行
  assert.equal(policy.parseHashRoomLink(''), null);
  assert.equal(policy.parseHashRoomLink('#other=1'), null);
  assert.equal(policy.parseHashRoomLink('#foo&bar=1'), null);
  assert.equal(policy.parseHashRoomLink('#qin=notbase64!!'), null);
  assert.equal(policy.parseHashRoomLink('#code=Q2garbage'), null);
}

function assertEntryPlan(policy) {
  const signalEnter = policy.planRoomLinkEntry(hostLink, null);
  assert.deepEqual(signalEnter, {
    kind: 'enter', role: 'guest', how: '公共信令房间',
    toastText: '已按链接进入对战（公共信令房间）', toastKind: 'info', life: 4,
    startSignal: true, joinReady: false
  }, '收到 host 链接必须派生 guest，有 sig 走公共信令');
  const offlineSpec = policy.planRoomLinkEntry({ ...hostLink, role: 'spectator', sig: undefined }, null);
  assert.deepEqual(offlineSpec, {
    kind: 'enter', role: 'spectator', how: '离线房间',
    toastText: '已按链接进入观战（离线房间）', toastKind: 'info', life: 4,
    startSignal: false, joinReady: true
  }, '无 sig 观战链接必须落 spectator-join-ready');
  const offlineGuest = P.planRoomLinkEntry({ ...hostLink, role: 'guest', sig: undefined }, undefined);
  assert.equal(offlineGuest.startSignal, false);
  assert.equal(offlineGuest.joinReady, false);
  assert.equal(offlineGuest.toastText, '已按链接进入对战（离线房间）');
  // 注入式忙碌判据
  assert.deepEqual(policy.planRoomLinkEntry(hostLink, 'guest'), {
    kind: 'reject-busy', toastText: '已在联机对局中，请先离开再点开新房间链接', life: 4
  });
}

function assertScanRoute(policy) {
  assert.deepEqual(policy.planScannedTextRoute('不是二维码', null), {
    kind: 'invalid', toastText: '未识别到本游戏的房间二维码，请对准房主分享的二维码重试', life: 3.4
  });
  assert.equal(policy.planScannedTextRoute('乱文本', null, null).kind, 'invalid', '注入坏解析结果必须判 invalid');
  assert.deepEqual(policy.planScannedTextRoute(fullLink, null), { kind: 'enter-room', link: hostLink });
  assert.deepEqual(policy.planScannedTextRoute(fullLink, 'guest'), {
    kind: 'attach', link: hostLink, target: 'guest'
  });
  assert.deepEqual(policy.planScannedTextRoute(fullLink, 'spectator', { ...hostLink, role: 'spectator' }), {
    kind: 'attach', link: { ...hostLink, role: 'spectator' }, target: 'spectator'
  });
  assert.deepEqual(policy.scanAttachReject(), {
    kind: 'reject-busy', toastText: '已在联机对局中，请先离开当前对局再扫码加入', life: 3.6
  });
}

function assertLinkPayload(policy) {
  const withSig = policy.buildRoomLinkPayload(base, { rid, sec, g: 3, role: 'guest', sig, mode: 'flip' });
  assert.ok(withSig);
  // sec v3：新链接必须写 v2（v1 会让入房端走 legacy 信令 → 与新房主的 v3 局级 topic 错配，永远连不上）
  assert.deepEqual(decodeRoomLink(withSig), { v: ROOM_LINK_VERSION, rid, sec, g: 3, role: 'guest', sig, mode: 'flip' });
  assert.equal(ROOM_LINK_VERSION, 2);
  const offline = policy.buildRoomLinkPayload(base, { rid, sec, g: 1, role: 'spectator' });
  assert.deepEqual(decodeRoomLink(offline), { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'spectator' });
  // 注入式坏字段
  assert.equal(policy.buildRoomLinkPayload(base, { rid: '', sec, g: 1, role: 'guest' }), null);
  assert.equal(policy.buildRoomLinkPayload(base, { rid, sec: 'short', g: 1, role: 'guest' }), null);
  const badSig = policy.buildRoomLinkPayload(base, { rid, sec, g: 1, role: 'guest', sig: 'http://insecure' });
  assert.equal(decodeRoomLink(badSig)?.sig, undefined, '非 wss sig 不得落地');
}

function assertQuickPanel(policy) {
  const quickGuest = policy.planQuickRoomPanel('guest', true, fullLink, true);
  assert.equal(quickGuest.qrTarget, encodeRoomShortLink(base, hostLink), '首选短链供二维码');
  assert.ok(quickGuest.qrTarget.startsWith(base + '#qin=Q2'));
  assert.equal(quickGuest.statusText, '公共信令已开启：对方扫码/点链接即自动连接');
  assert.equal(quickGuest.panelRole, 'guest');
  assert.equal(quickGuest.quickEnabled, false, '已有信令 transport 时禁用快捷房间');
  assert.equal(policy.planQuickRoomPanel('guest', true, fullLink, false).quickEnabled, true);
  assert.equal(policy.planQuickRoomPanel('spectator', true, fullLink).statusText,
    '观战链接已生成：对方扫码/点链接即自动进入只读观战');
  assert.equal(policy.planQuickRoomPanel('spectator', false, fullLink).statusText,
    '离线观战链接：对方打开后把加入请求发给你，你贴回执即可观战');
  assert.equal(policy.planQuickRoomPanel('guest', false, fullLink).statusText,
    '离线手动模式：对方扫码/点链接后仍需在浮层互贴对局码');
  assert.equal(policy.planQuickRoomPanel('guest', false, fullLink).panelRole, 'guest');
  assert.equal(policy.planQuickRoomPanel('spectator', false, fullLink).panelRole, 'spectator');
  // 自定义 sig 压不成短码 → 降级完整链接；坏/空 link → null
  const custom = encodeRoomLink(base, { ...hostLink, sig: 'wss://custom.example/mqtt' });
  assert.equal(policy.planQuickRoomPanel('guest', true, custom).qrTarget, custom);
  assert.equal(policy.planQuickRoomPanel('guest', true, null).qrTarget, null);
  assert.equal(policy.planQuickRoomPanel('guest', true, 'https://x/#qin=bad').qrTarget, null);
}

function assertPreflightGuard(policy) {
  const checks = [
    { key: 'network', label: '网络', state: 'ok', detail: '原生 IPv6 就绪' },
    { key: 'stun', label: 'STUN', state: 'ok', detail: '可达' }
  ];
  assert.equal(policy.shouldApplyPreflightResult(2, 2), true);
  assert.equal(policy.shouldApplyPreflightResult(1, 2), false, '过期轮次必须丢弃');
  assert.equal(policy.shouldApplyPreflightResult(3, 2), false);
  assert.deepEqual(policy.planPreflightProgress(checks, 2, 2), checks);
  assert.equal(policy.planPreflightProgress(checks, 1, 2), null, '过期进度回调必须丢弃');
}

function assertRoomEntryPolicy(policy) {
  assertHashParse(policy);
  assertEntryPlan(policy);
  assertScanRoute(policy);
  assertLinkPayload(policy);
  assertQuickPanel(policy);
  assertPreflightGuard(policy);
}

console.log('── T-34 roomEntryPolicy 纯决策门禁 ──');
ok('T-34 正样本①：hash direct/#qin=/#code= 解析与非法 fragment 拒绝', () => assertHashParse(P));
ok('T-34 正样本②：host 派生 guest、有 sig 信令 vs 无 sig 观战 join-ready、忙碌拒绝', () => assertEntryPlan(P));
ok('T-34 正样本③：扫码 text 解析失败/新入房/已选角 attach/忙碌拒绝', () => assertScanRoute(P));
ok('T-34 正样本④：房间链接 payload 字段录制等价与坏字段兜底', () => assertLinkPayload(P));
ok('T-34 正样本⑤：quickRoom 短链与 4 条状态文案', () => assertQuickPanel(P));
ok('T-34 正样本⑥：预检过期轮次守卫', () => assertPreflightGuard(P));
ok('T-34 正样本⑦：完整判据集合通过', () => assertRoomEntryPolicy(P));

// 注入式负样本：把坏策略塞进同一判据函数，证明门禁报警（而非漏放）
ok('T-34 注入负样本①：坏策略忽略忙碌门禁必须报警', () => {
  const bad = { ...P, planRoomLinkEntry: (link, role) => P.planRoomLinkEntry(link, role ? null : role) };
  assert.throws(() => assertRoomEntryPolicy(bad), /reject-busy/);
});
ok('T-34 注入负样本②：坏策略把 host 链接保留 host 角色必须报警', () => {
  const bad = { ...P, planRoomLinkEntry: (link, role) =>
    role ? P.planRoomLinkEntry(link, role) : { ...P.planRoomLinkEntry(link, role), role: link.role } };
  assert.throws(() => assertRoomEntryPolicy(bad), /guest/);
});
ok('T-34 注入负样本③：坏策略对非法扫码文本仍放行必须报警', () => {
  const bad = { ...P, planScannedTextRoute: (text, role, parsed) =>
    parsed ? P.planScannedTextRoute(text, role, parsed) : { kind: 'enter-room', link: hostLink } };
  assert.throws(() => assertRoomEntryPolicy(bad), /invalid/);
});
ok('T-34 注入负样本④：坏策略 quickRoom 篡改状态文案必须报警', () => {
  const bad = { ...P, planQuickRoomPanel: (...a) => ({ ...P.planQuickRoomPanel(...a), statusText: '错文案' }) };
  assert.throws(() => assertRoomEntryPolicy(bad), /公共信令已开启/);
});
ok('T-34 注入负样本⑤：坏策略预检轮次守卫恒真必须报警', () => {
  const bad = { ...P, shouldApplyPreflightResult: () => true, planPreflightProgress: (checks) => checks };
  assert.throws(() => assertRoomEntryPolicy(bad), /false/);
});
ok('T-34 注入负样本⑥：坏策略 payload 补默认 rid 漏检空字段必须报警', () => {
  const bad = { ...P, buildRoomLinkPayload: (b, f) => P.buildRoomLinkPayload(b, { ...f, rid: f.rid || rid }) };
  assert.throws(() => assertRoomEntryPolicy(bad), /null/);
});
ok('T-34 注入负样本⑦：payload 仍写旧链接版本 v:1 必须报警（否则入房端走 legacy 信令连不上）', () => {
  const bad = { ...P, buildRoomLinkPayload: (b, f) => encodeRoomLink(b, { v: 1, rid: f.rid, sec: f.sec, g: f.g, role: f.role }) };
  assert.throws(() => assertLinkPayload(bad), /Array|object|toEqual|v/i);
});

// —— L3 手动贴码房间玩法同步：offer 码 ext.mode 传递契约 ——
function assertOfferRoomMode(impl = SignalingSession.prototype.createOffer) {
  for (const mode of ['flip', 'xiangqi']) {
    const s = new SignalingSession({ role: 'host' });
    const code = impl.call(s, 'v=0\r\nc=IN IP4 127.0.0.1\r\n', mode);
    assert.equal(decodeSignalMessage(code).ext?.mode, mode, `offer 码须携带房间玩法 ${mode}`);
  }
  const plain = new SignalingSession({ role: 'host' });
  assert.equal(decodeSignalMessage(impl.call(plain, 'v=0\r\nc=IN IP4 127.0.0.1\r\n')).ext?.mode, undefined,
    '缺省不写 ext.mode（老码兼容）');
}
ok('L3 手动贴码玩法同步正样本：offer 码 ext.mode 携带 flip/xiangqi 且缺省留空', () => assertOfferRoomMode());
ok('L3 注入负样本：offer 码忽略 roomMode 必须报警', () => {
  assert.throws(() => assertOfferRoomMode(function (sdp) {
    return SignalingSession.prototype.createOffer.call(this, sdp);
  }), /offer 码须携带房间玩法/);
});

// —— 页面刷新后房间会话恢复（sessionStorage 坐标 + host 身份保留）——
const RESUME_BASE = {
  rid: '0123456789abcdef0123456789abcdef',
  sec: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  g: 1, role: 'host', sig: 'wss://broker.emqx.io:8084/mqtt', mode: 'flip', now: 1000000
};

function assertResumeRoundtrip(planFn = planResumeEntry) {
  const rec = createResumeRecord(RESUME_BASE);
  // S5：v2 恢复记录只存坐标，绝不含明文 sec
  assert.equal('sec' in rec, false, 'v2 恢复记录不得包含明文 sec');
  const raw = JSON.stringify(rec);
  assert.equal(raw.includes(RESUME_BASE.sec), false, '序列化后的 sessionStorage 记录不得出现 sec 明文');
  const p = planFn(rec, rec.savedAt + 1000);
  assert.equal(p.kind, 'resume', '有效记录须可恢复');
  assert.equal(p.role, 'host', '房主刷新后必须保留 host 身份（不经 host→guest 派生）');
  assert.equal(p.record.rid, RESUME_BASE.rid);
  assert.equal(p.record.g, 1);
  assert.equal(p.record.sig, RESUME_BASE.sig);
  assert.equal(p.record.mode, 'flip');
  // sec 由保险箱取回后重建链接
  const link = resumeRecordToLink(p.record, RESUME_BASE.sec);
  assert.equal(link.rid, RESUME_BASE.rid);
  assert.equal(link.sec, RESUME_BASE.sec);
  assert.equal(link.sig, RESUME_BASE.sig);
  assert.equal(link.mode, 'flip');
  assert.equal(link.v, ROOM_LINK_VERSION, '恢复链接须为当前链接版本 v2');
  assert.equal(resumeRecordToLink(p.record, null), null, '无 sec 不得恢复链接（绝不回退明文来源）');
  assert.equal(planFn(rec, rec.savedAt + RESUME_MAX_AGE_MS + 1).kind, 'expired', '超龄记录须过期');
  assert.equal(planFn(null, rec.savedAt).kind, 'none', '空记录须忽略');
  assert.equal(planFn({ ...rec, role: 'other' }, rec.savedAt).kind, 'none', '非法角色须拒绝');
  assert.equal(normalizeResumeRecord({ ...rec, mnemonic: 'secret' })?.mnemonic, undefined, '私钥字段不得透传');
  assert.equal(normalizeResumeRecord({ ...rec, sec: RESUME_BASE.sec }), null, 'S5：带明文 sec 的 v2 记录必须拒绝');
  assert.equal(normalizeResumeRecord({ v: 1, rid: rec.rid, sec: RESUME_BASE.sec, g: 1, role: 'host', savedAt: rec.savedAt }), null,
    'S5：旧 v1 明文记录不再读取');
}
ok('刷新恢复正样本：host 身份保留、房间坐标往返一致、超龄过期、坏数据拒绝、无明文 sec', () => assertResumeRoundtrip());
ok('刷新恢复负样本：把 host 派生为 guest 必须被拒', () => {
  const rec = createResumeRecord(RESUME_BASE);
  assert.throws(() => {
    const bad = planResumeEntry(rec, rec.savedAt + 1000);
    assert.equal(bad.kind === 'resume' && bad.role, 'guest', '坏实现：房主刷新被降为房客');
  }, /房主刷新被降为房客/);
});
/** 刷新恢复接线判据（结构·AST）：输入 boot 调用集/文件调用集/带参调用查询 → 违规列表（负样本可注入） */
function roomResumeWiringViolations(env) {
  const bad = [];
  if (!env.bootCalls.includes('currentRoomLink')) bad.push('启动须先解析 URL 房间链接');
  if (!env.bootCalls.includes('planResumeEntry')) bad.push('启动须仅无 hash 时经 planResumeEntry 恢复');
  if (!env.bootCalls.includes('unwrapSignalSecret')) bad.push('恢复须从保险箱异步取回 sec');
  if (!env.bootCalls.includes('enterFromRoomLink')) bad.push('恢复须保留本机角色走 enterFromRoomLink');
  if (!env.setResume) bad.push('入房须持久化会话坐标（sessionStorage.setItem(RESUME_STORAGE_KEY)）');
  if (!env.removeResume) bad.push('主动离房须清除坐标（sessionStorage.removeItem(RESUME_STORAGE_KEY)）');
  if (!env.fileCalls.includes('wrapSignalSecret')) bad.push('入房须把 sec 包裹进保险箱（wrapSignalSecret）');
  return bad;
}
function assertRoomResumeWiring(env) {
  const bad = roomResumeWiringViolations(env);
  assert.deepEqual(bad, [], '刷新恢复接线违规：' + bad.join('; '));
}
const realRoomResumeEnv = () => ({
  bootCalls: calleesOf('src/main.ts', 'boot'),
  fileCalls: calleesOfFile('src/main.ts'),
  setResume: callArgsContain('src/main.ts', 'sessionStorage.setItem', 'RESUME_STORAGE_KEY'),
  removeResume: callArgsContain('src/main.ts', 'sessionStorage.removeItem', 'RESUME_STORAGE_KEY')
});
ok('刷新恢复接线（结构·AST）：boot 走 currentRoomLink→planResumeEntry→unwrapSignalSecret→enterFromRoomLink；入房写坐标+包裹 sec、离房清除', () => {
  assertRoomResumeWiring(realRoomResumeEnv());
});
ok('负样本：刷新恢复缺任一接线（不持久化/不包裹 sec/不查保险箱）必须被拒', () => {
  const base = realRoomResumeEnv();
  assert.throws(() => assertRoomResumeWiring({ ...base, setResume: false }), /持久化会话坐标/);
  assert.throws(() => assertRoomResumeWiring({ ...base, removeResume: false }), /清除坐标/);
  assert.throws(() => assertRoomResumeWiring({ ...base, fileCalls: base.fileCalls.filter((c) => c !== 'wrapSignalSecret') }), /包裹进保险箱/);
  assert.throws(() => assertRoomResumeWiring({ ...base, bootCalls: base.bootCalls.filter((c) => c !== 'planResumeEntry') }), /planResumeEntry/);
});

// S5/sec v2：旧 Q1 紧凑码（版本字节=1）仍可解析（legacy 兼容）
ok('S5 兼容：Q1 旧紧凑码（ver=1）仍可解析为 v1 链接', () => {
  const rid = '0123456789abcdef0123456789abcdef';
  const sec = createRoomSecret();
  const secBytes = base64UrlToBytes(sec);
  const ridBytes = Buffer.from(rid, 'hex');
  const body = Buffer.concat([Buffer.from([1]), ridBytes, Buffer.from(secBytes), Buffer.from([1, 0, 0])]);
  const oldCode = 'Q1' + body.toString('base64url');
  const link = decodeRoomCode(oldCode);
  assert.ok(link, '旧 Q1 码须可解析');
  assert.equal(link.v, 1);
  assert.equal(link.rid, rid);
  assert.equal(link.sec, sec);
  assert.equal(link.role, 'host');
});


// —— 北极星① 玩法开集：mode 编解码 / 链接 / payload 由 SUPPORTED_MODES 注册表驱动（不写死双玩法）——
const NEW_MODE = 'test-mode-x';
function withRegisteredMode(mode, fn) {
  registerSupportedMode(mode);
  try { return fn(); }
  finally {
    const i = SUPPORTED_MODES.indexOf(mode);
    if (i >= 0) SUPPORTED_MODES.splice(i, 1);
  }
}

ok('玩法开集正样本：注册新玩法后链接/紧凑码/payload 自动支持（零代码改动）', () => {
  withRegisteredMode(NEW_MODE, () => {
    const link = normalizeRoomLink({ v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', mode: NEW_MODE });
    assert.equal(link?.mode, NEW_MODE, '受支持的新玩法 mode 必须保留');
    const url = encodeRoomLink('https://x/', link);
    assert.equal(decodeRoomLink(url)?.mode, NEW_MODE, '完整链接往返保留新玩法');
    const code = encodeRoomCode(link);
    assert.ok(code && code.startsWith(ROOM_CODE_PREFIX_V2), '新玩法须能编进紧凑码');
    assert.equal(decodeRoomCode(code)?.mode, NEW_MODE, '紧凑码须解码回同一新玩法');
    const flipCode = encodeRoomCode({ ...link, mode: 'flip' });
    assert.ok(flipCode);
    assert.equal(decodeRoomCode(flipCode)?.mode, 'flip', 'flip 历史槽位必须保持兼容');
    assert.equal(normalizeRoomLink({ v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', mode: 'xiangqi' })?.mode, undefined,
      '默认象棋不写 mode（老链接兼容）');
    const payload = buildRoomLinkPayload('https://x/', { rid, sec, g: 2, role: 'guest', mode: NEW_MODE });
    assert.equal(decodeRoomLink(payload)?.mode, NEW_MODE, 'buildRoomLinkPayload 必须透传受支持玩法');
  });
});

ok('玩法开集负样本：未注册 mode 不得进链接；写死闭集编码器必须被拒', () => {
  const unknown = normalizeRoomLink({ v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', mode: 'not-registered' });
  assert.equal(unknown?.mode, undefined, '未注册玩法不得进入链接');
  const url = encodeRoomLink('https://x/', { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', mode: 'not-registered' });
  assert.equal(decodeRoomLink(url)?.mode, undefined, '未注册玩法经编码后仍不得落地');
  const payload = buildRoomLinkPayload('https://x/', { rid, sec, g: 1, role: 'guest', mode: 'not-registered' });
  assert.equal(decodeRoomLink(payload)?.mode, undefined, '未注册玩法不得由 payload 写出');
  // 负样本：写死双玩法表会把受支持的新玩法拒之门外
  const closedEncode = (mode) => (['xiangqi', 'flip'].indexOf(mode) < 0 ? null : 'ok');
  withRegisteredMode(NEW_MODE, () => {
    assert.equal(closedEncode(NEW_MODE), null, '写死双玩法表必然拒绝受支持的新玩法（负样本判据成立）');
    assert.throws(() => assert.ok(closedEncode(NEW_MODE), '闭集编码器拒绝受支持的新玩法'), /闭集编码器/);
  });
});

console.log(`\n✓ check-roomlink 通过：${pass} passed`);
