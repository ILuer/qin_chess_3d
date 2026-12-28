/**
 * check-identity.mjs —— T-IM-A1 身份根纯逻辑门禁（L1）
 *
 * 覆盖：确定性派生 / UID 复核 / 签名验签 / KEM 封装往返 / 域分离 / 坏恢复码。
 * 通过 run-esbuild 加载（免 Node 版本依赖），纯断言、不碰 DOM/three。
 */
import assert from 'node:assert/strict';
import {
  generateMnemonic, mnemonicFromEntropy, normalizeMnemonic, isValidMnemonic,
  deriveIdentity, verifyUid, verifySignature, signMessage, UID_SHORT_CHARS
} from '../src/im/identity.ts';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { concatBytes, bytesToHex } from '../src/net/bin.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

const fixedRnd = (fill) => (len) => new Uint8Array(len).fill(fill);

console.log('── T-IM-A1 · 身份根纯逻辑门禁 ──');

ok('固定熵 → 确定性 12 词助记词（BIP-39 已知向量）', () => {
  const m = mnemonicFromEntropy(new Uint8Array(16).fill(0));
  assert.equal(m, 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  assert.equal(isValidMnemonic(m), true);
});

ok('随机源生成 12 词且规范化幂等', () => {
  const m = generateMnemonic(fixedRnd(7));
  assert.equal(m.split(' ').length, 12);
  assert.equal(normalizeMnemonic('  ' + m.toUpperCase() + '  '), m);
  assert.equal(isValidMnemonic(m), true);
});

ok('坏恢复码被拒（校验和 / 词数）', () => {
  assert.equal(isValidMnemonic('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon'), false);
  assert.equal(isValidMnemonic('not a valid mnemonic phrase at all here'), false);
  assert.throws(() => deriveIdentity('bad'), /恢复码无效/);
});

let keysA, keysB;
ok('同一恢复码 → 逐字节相同的密钥材料（确定性派生）', () => {
  const m = generateMnemonic(fixedRnd(3));
  keysA = deriveIdentity(m);
  const again = deriveIdentity(m);
  assert.equal(keysA.uid, again.uid);
  assert.deepEqual(keysA.signPk, again.signPk);
  assert.deepEqual(keysA.kemPk, again.kemPk);
  assert.deepEqual(keysA.storageKey, again.storageKey);
  assert.equal(keysA.signPk.length, 1952);
  assert.equal(keysA.signSk.length, 4032);
  assert.equal(keysA.kemPk.length, 1184);
  assert.equal(keysA.kemSk.length, 2400);
  assert.equal(keysA.storageKey.length, 32);
});

ok('不同恢复码 → 不同 UID（唯一性）', () => {
  keysB = deriveIdentity(generateMnemonic(fixedRnd(9)));
  assert.notEqual(keysA.uid, keysB.uid);
  assert.equal(keysA.uid.length, 32);            // 16B hex
  assert.equal(keysA.uidShort.length, UID_SHORT_CHARS);
  assert.ok(keysA.uid.startsWith(keysA.uidShort));
});

ok('UID 可由公钥当场复核；篡改公钥即失配（钱包同构）', () => {
  assert.equal(verifyUid(keysA.uid, keysA.signPk), true);
  assert.equal(verifyUid(keysB.uid, keysA.signPk), false);
  const tampered = keysA.signPk.slice(); tampered[0] ^= 1;
  assert.equal(verifyUid(keysA.uid, tampered), false);
  assert.equal(verifyUid('deadbeef', keysA.signPk), false);
});

ok('ML-DSA 签名验签：合法通过、篡改消息/公钥拒绝', () => {
  const msg = new TextEncoder().encode('qin-chess hello');
  const sig = signMessage(keysA, msg);
  assert.equal(verifySignature(keysA.uid, keysA.signPk, msg, sig), true);
  const bad = msg.slice(); bad[0] ^= 1;
  assert.equal(verifySignature(keysA.uid, keysA.signPk, bad, sig), false);
  // UID 与公钥不匹配 → 拒绝（即使签名本身对）
  assert.equal(verifySignature(keysB.uid, keysA.signPk, msg, sig), false);
});

ok('域分离：三把派生 key 互不相同', () => {
  const s = bytesToHex(keysA.storageKey);
  const sign = bytesToHex(keysA.signSk.slice(0, 32));
  const kem = bytesToHex(keysA.kemSk.slice(0, 32));
  assert.notEqual(s, sign);
  assert.notEqual(s, kem);
  assert.notEqual(sign, kem);
});

ok('ML-KEM-768 封装往返：A 用 B 公钥封装 → B 解封装同密钥', () => {
  const enc = ml_kem768.encapsulate(keysB.kemPk);
  const dec = ml_kem768.decapsulate(enc.cipherText, keysB.kemSk);
  assert.deepEqual(enc.sharedSecret, dec);
  assert.equal(enc.sharedSecret.length, 32);
  assert.equal(enc.cipherText.length, 1088);
  // 错误私钥解不出同一密钥（KEM 不报错但结果不同 → 印证需 SAS 认证）
  const wrong = ml_kem768.decapsulate(enc.cipherText, keysA.kemSk);
  assert.notEqual(bytesToHex(wrong), bytesToHex(enc.sharedSecret));
});

console.log(`\nIDENTITY: ${pass} passed`);
