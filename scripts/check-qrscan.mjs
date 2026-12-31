/**
 * check-qrscan.mjs —— 扫码加入闭环门禁（生成 → 像素渲染 → 独立解码器 jsQR → 协议解析）
 *
 * 为什么用独立基准 jsQR：本仓库的 QR 生成器（src/qr.ts）自带矩阵自检，但那只能证明
 * 「生成器与自检验证器一致」；必须用第三方解码器（jsQR，Apache-2.0，与生成器无共享代码）
 * 把渲染成像素的二维码真正解出来，才能证明「摄像头扫得到」。
 */
import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import { encodeQr } from '../src/ui/qr/qr.ts';
import {
  encodeRoomLink, encodeRoomShortLink, createRoomSecret, parseRoomQrText,
  SIGNAL_CODES, ROOM_LINK_VERSION, ROOM_CODE_PREFIX, ROOM_CODE_PREFIX_V2, encodeRoomCode, decodeRoomLink
} from '../src/net/roomLink.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

/** 把 QR 矩阵渲染成 RGBA 像素（白底黑块，quiet zone=4、每模块 4px），模拟摄像头拍到的干净帧。 */
function renderQrToRgba(text) {
  const qr = encodeQr(text);
  assert.ok(qr, 'encodeQr 无法编码（超出容量？）：' + text.slice(0, 60));
  const scale = 4, quiet = 4;
  const n = qr.size + quiet * 2;
  const px = n * scale;
  const data = new Uint8ClampedArray(px * px * 4).fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const idx = (((y + quiet) * scale + dy) * px + (x + quiet) * scale + dx) * 4;
          data[idx] = 0; data[idx + 1] = 0; data[idx + 2] = 0; data[idx + 3] = 255;
        }
      }
    }
  }
  return { data, px };
}

const rid = 'b'.repeat(32);
const sec = createRoomSecret((len) => new Uint8Array(len).fill(5));
const base = 'https://dev-chess.pages.dev/';

console.log('── 扫码加入闭环门禁 ──');

ok('生成→像素→jsQR→parseRoomQrText：对战短链二维码可被独立解码器还原为 guest 房间链接', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: SIGNAL_CODES.c };
  const shortLink = encodeRoomShortLink(base, link);
  assert.ok(shortLink, '短链应生成成功');
  const { data, px } = renderQrToRgba(shortLink);
  const hit = jsQR(data, px, px, { inversionAttempts: 'attemptBoth' });
  assert.ok(hit && hit.data, 'jsQR 未能解出短链二维码');
  assert.equal(hit.data, shortLink, '解码文本必须与短链逐字一致');
  assert.deepEqual(parseRoomQrText(hit.data), link, '解析结果必须还原为原 RoomLink（含 role/sig）');
});

ok('观战邀请二维码：解出后 role=spectator（扫码仍进观战而非对战）', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 2, role: 'spectator', sig: SIGNAL_CODES.c };
  const shortLink = encodeRoomShortLink(base, link);
  const { data, px } = renderQrToRgba(shortLink);
  const hit = jsQR(data, px, px);
  assert.ok(hit && hit.data === shortLink);
  const out = parseRoomQrText(hit.data);
  assert.equal(out?.role, 'spectator');
  assert.equal(out?.g, 2);
  assert.equal(out?.rid, rid);
});

ok('裸紧凑码二维码（Q1...）同样可识别解析', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest', sig: SIGNAL_CODES.e };
  const code = encodeRoomCode(link);
  assert.ok(code && code.startsWith(ROOM_CODE_PREFIX_V2), 'sec v2：紧凑码须发 Q2 前缀');
  const { data, px } = renderQrToRgba(code);
  const hit = jsQR(data, px, px);
  assert.ok(hit && hit.data === code);
  assert.deepEqual(parseRoomQrText(hit.data), link);
});

ok('完整房间链接（含 #qin=base64 原文，不二维码也能被解析）', () => {
  const link = { v: ROOM_LINK_VERSION, rid, sec, g: 1, role: 'guest' };
  const url = encodeRoomLink(base, link);
  assert.deepEqual(parseRoomQrText(url), decodeRoomLink(url));
  assert.equal(parseRoomQrText(url)?.rid, rid);
});

ok('负样本：普通网址 / 其它二维码 / 空串 / 超长串 → null（不误入房）', () => {
  assert.equal(parseRoomQrText('https://example.com/hello'), null);
  assert.equal(parseRoomQrText('WIFI:S:foo;T:WPA;P:bar;;'), null);
  assert.equal(parseRoomQrText(''), null);
  assert.equal(parseRoomQrText('Q1bad'), null);
  assert.equal(parseRoomQrText('x'.repeat(5000)), null);
});

console.log(`\nQRSCAN: ${pass} passed`);
