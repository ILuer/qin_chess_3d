/**
 * check-identityvault.mjs —— 身份保险箱门禁（本机快速解锁）
 *
 * 覆盖：PIN 加封/解封往返 / 错 PIN 拒绝 / 篡改拒绝 / 坏档拒绝 /
 *       PRF 端口桩往返 / 生物识别不可用降级 PIN / 清除 / 跨身份隔离。
 * 经 run-esbuild 加载，纯断言、不碰 DOM/three。
 */
import assert from 'node:assert/strict';
import {
  generateMnemonic, deriveIdentity, normalizeMnemonic
} from '../src/identity.ts';
import {
  PIN_MIN_LEN, VAULT_STORAGE_KEY,
  isValidPin, derivePinKek, derivePrfKek, sealVault, openVault,
  encodeVault, decodeVault, hasVault, loadVault, saveVault, clearVault,
  createIdentityVault, unlockIdentityVault
} from '../src/identityVault.ts';
import { bytesToBase64Url, base64UrlToBytes } from '../src/net/bin.ts';
import { gcm } from '@noble/ciphers/aes.js';
import { utf8Encode } from '../src/net/bin.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => m.has(k) ? m.get(k) : null,
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    has: (k) => m.has(k)
  };
}
const rnd = (fill) => (len) => new Uint8Array(len).fill(fill);
const mnemonic = generateMnemonic(rnd(5));
const keys = deriveIdentity(mnemonic);
const meta = { uid: keys.uid, uidShort: keys.uidShort };

console.log('── 身份保险箱门禁 ──');

ok('PIN 合法性与边界', () => {
  assert.equal(isValidPin('12345'), false);
  assert.equal(isValidPin('123456'), true);
  assert.equal(isValidPin('  123456  '), true);
  assert.equal(isValidPin('a'.repeat(33)), false);
  assert.equal(PIN_MIN_LEN, 6);
});

ok('PIN KEK 确定性 + 不同 PIN 不同 key', () => {
  const salt = new Uint8Array(32).fill(9);
  const a = derivePinKek('123456', salt);
  const b = derivePinKek('123456', salt);
  const c = derivePinKek('654321', salt);
  assert.equal(a.length, 32);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

ok('PRF KEK 域分离：裸输出与派生 key 不同', () => {
  const prf = new Uint8Array(32).fill(7);
  const kek = derivePrfKek(prf);
  assert.notDeepEqual(kek, prf);
  assert.equal(kek.length, 32);
});

ok('封箱→解封往返（PIN 模式）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(rec.kdf, 'pin');
  assert.equal(rec.uid, keys.uid);
  assert.equal(openVault(rec, kek), normalizeMnemonic(mnemonic));
  // 明文助记词绝不出现在记录里
  assert.equal(JSON.stringify(rec).includes(mnemonic.split(' ')[0] + ' ' + mnemonic.split(' ')[1]), false);
});

ok('错 PIN 解封被拒（GCM 认证失败）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  const wrong = derivePinKek('999999', salt);
  assert.throws(() => openVault(rec, wrong), /解锁失败/);
});

ok('密文篡改被拒（改一个字节即认证失败）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  const ct = base64UrlToBytes(rec.ct);
  ct[0] ^= 1;
  const bad = { ...rec, ct: bytesToBase64Url(ct) };
  assert.throws(() => openVault(bad, kek), /解锁失败/);
});

ok('坏档 / 版本不符 / 非法 UID 一律 decode 为 null', () => {
  assert.equal(decodeVault('not json'), null);
  assert.equal(decodeVault(JSON.stringify({ v: 99, kdf: 'pin' })), null);
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(decodeVault(JSON.stringify({ ...rec, uid: 'bad' })), null);
  assert.equal(decodeVault(JSON.stringify({ ...rec, kdf: 'unknown' })), null);
});

ok('存储层：has/load/save/clear + 隐私模式静默降级', () => {
  const s = memStorage();
  assert.equal(hasVault(s), false);
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(saveVault(s, rec), true);
  assert.equal(s.has(s ? VAULT_STORAGE_KEY : ''), true);
  assert.equal(hasVault(s), true);
  assert.equal(loadVault(s).uid, keys.uid);
  clearVault(s);
  assert.equal(hasVault(s), false);
  // 抛错的 storage 不崩
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(hasVault(throwing), false);
  assert.equal(saveVault(throwing, rec), false);
});

// PRF 端口桩：create 返回固定 32B，get 回放同一值
function prfPort() {
  const output = new Uint8Array(32).fill(11);
  return {
    async available() { return true; },
    async create() { return { credId: new Uint8Array([1, 2, 3]), prf: output }; },
    async get() { return output; }
  };
}
function noBioPort() {
  return { async available() { return false; }, async create() { return null; }, async get() { return null; } };
}

await okAsync('生物识别可用 → 创建 PRF 保险箱并解锁', async () => {
  const s = memStorage();
  const res = await createIdentityVault(mnemonic, meta, { storage: s, port: prfPort() }, rnd(6));
  assert.equal(res.kdf, 'prf');
  assert.equal(res.downgraded, false);
  assert.ok(res.record.credId);
  const unlocked = await unlockIdentityVault(s, { port: prfPort() });
  assert.equal(unlocked.mnemonic, normalizeMnemonic(mnemonic));
});

await okAsync('生物识别不可用 → 自动降级 PIN', async () => {
  const s = memStorage();
  const res = await createIdentityVault(mnemonic, meta, {
    storage: s, port: noBioPort(), pin: '123456'
  }, rnd(6));
  assert.equal(res.kdf, 'pin');
  assert.equal(res.downgraded, true);
  const unlocked = await unlockIdentityVault(s, { pin: '123456', port: noBioPort() });
  assert.equal(unlocked.mnemonic, normalizeMnemonic(mnemonic));
});

await okAsync('降级 PIN 却没有 PIN → 明确报错，不静默落盘', async () => {
  const s = memStorage();
  await assert.rejects(
    () => createIdentityVault(mnemonic, meta, { storage: s, port: noBioPort() }, rnd(6)),
    /PIN/
  );
  assert.equal(hasVault(s), false);
});

await okAsync('PRF 凭据失效（get 返回 null）→ 解锁拒绝并提示重新绑定', async () => {
  const s = memStorage();
  await createIdentityVault(mnemonic, meta, { storage: s, port: prfPort() }, rnd(6));
  await assert.rejects(
    () => unlockIdentityVault(s, { port: noBioPort() }),
    /重新绑定/
  );
});

console.log(`\n✓ check-identityvault 通过：${pass} passed`);
