/**
 * check-roomlink.mjs —— 房间链接协议门禁
 *
 * 覆盖：往返 / fragment 不外泄 / 字段严格校验 / SDP 与私钥绝不入链 /
 *       信令地址可选 / 坏链降级 / 从链接取房间号。
 */
import assert from 'node:assert/strict';
import {
  ROOM_LINK_VERSION, ROOM_LINK_HASH_KEY, SIGNAL_CODES, ROOM_CODE_PREFIX,
  createRoomSecret, normalizeRoomLink, encodeRoomLink, decodeRoomLink, roomIdFromLink,
  encodeRoomCode, decodeRoomCode, roomCodeToLink, encodeRoomShortLink
} from '../src/net/roomLink.ts';
import { encodeQr } from '../src/qr.ts';
import { base64UrlToBytes } from '../src/net/bin.ts';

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
  assert.ok(code && code.startsWith(ROOM_CODE_PREFIX));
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
  assert.equal(decodeRoomCode(ROOM_CODE_PREFIX + 'short'), null);
  const code = encodeRoomCode({ v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest' });
  const flipped = ROOM_CODE_PREFIX + (code.slice(2, 3) === 'A' ? 'B' : 'A') + code.slice(3);
  assert.equal(decodeRoomCode(flipped)?.rid === rid, false, '篡改后 rid 不应保持');
});

ok('扫码短链是真实可点开的 URL，且 #qin=Q1 可被 currentRoomLink 解析', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: SIGNAL_CODES.c };
  const base = 'https://dev-chess.pages.dev/';
  const short = encodeRoomShortLink(base, link);
  assert.ok(short, '短链应生成成功');
  assert.ok(short.startsWith('https://dev-chess.pages.dev/#qin=Q1'), '必须是站点 URL + #qin=Q1 紧凑码');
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

console.log(`\n✓ check-roomlink 通过：${pass} passed`);
