#!/usr/bin/env node
/**
 * sync-ort.mjs —— 同源同步官方 onnxruntime-web 运行时（P2/P4-ORT：不引三方 CDN，全面同源）
 *
 * 做什么：按版本锁定从官方 npm registry 下载 onnxruntime-web@<version> tarball，
 * 校验 registry 给出的 sha512 integrity，解出本项目需要的运行时文件到 vendor/ort-<version>/，
 * 并写出 SHA256SUMS 供门禁逐文件核对。零第三方运行时引用、零 CDN；MIT License 随包入库。
 *
 * 两套同源运行时（按设备能力分流，见 src/denoise/denoisePort.ts planOrtRuntime）：
 *   - WebGPU 可用：ort.webgpu.bundle.min.mjs（含 JSEP/WebGPU EP 胶水）
 *                 + ort-wasm-simd-threaded.jsep.wasm（20.66MiB，WebGPU EP + wasm）
 *   - 无 WebGPU  ：ort.wasm.min.mjs + ort-wasm-simd-threaded.mjs（glue）
 *                 + ort-wasm-simd-threaded.wasm（10.73MiB，仅 wasm EP）
 * 说明：1.20.1 官方只有 threaded wasm（无独立「非线程」件）；无 COOP+COEP 时自动单线程执行。
 *
 * 用法：node scripts/sync-ort.mjs            （下载→校验→解包→写 SHA256SUMS）
 *       node scripts/sync-ort.mjs --verify   （仅核对现有文件与 SHA256SUMS，不联网）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ORT_VERSION = '1.20.1';
export const ORT_VENDOR_REL = `vendor/ort-${ORT_VERSION}`;
export const ORT_FILES = Object.freeze([
  'ort.webgpu.bundle.min.mjs',
  'ort-wasm-simd-threaded.jsep.wasm',
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
  'LICENSE'
]);
const META_URL = `https://registry.npmjs.org/onnxruntime-web/${ORT_VERSION}`;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha512b64 = (buf) => crypto.createHash('sha512').update(buf).digest('base64');

function download(url, outFile) {
  // 优先 curl（兼容 http_proxy/https_proxy 环境）；无 curl 时回退 Node 原生下载
  const curl = spawnSync('curl', ['-sSL', '--fail', '--max-time', '300', '-o', outFile, url], { encoding: 'utf8' });
  if (curl.status === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 0) return;
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(outFile);
    https.get(url, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode} for ${url}`)); return; }
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve()));
    }).on('error', reject);
  });
}

/** 解析 ustar tar（支持 gzip 外层），返回 Map<name, Buffer> */
function extractTar(gzBuf) {
  const tar = zlib.gunzipSync(gzBuf);
  const out = new Map();
  let off = 0;
  while (off + 512 <= tar.length) {
    const nameRaw = tar.subarray(off, off + 100).toString('utf8').replace(/\0.*$/, '');
    if (!nameRaw) break;
    const sizeOctal = tar.subarray(off + 124, off + 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOctal || '0', 8);
    const prefix = tar.subarray(off + 345, off + 500).toString('utf8').replace(/\0.*$/, '');
    const type = String.fromCharCode(tar[off + 156] || 48);
    const name = prefix ? `${prefix}/${nameRaw}` : nameRaw;
    if (type === '0' || type === '\0') {
      out.set(name, Buffer.from(tar.subarray(off + 512, off + 512 + size)));
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

function writeSha256Sums(dir) {
  const lines = ORT_FILES.map((f) => `${sha256(fs.readFileSync(path.join(dir, f)))}  ${f}`);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), lines.join('\n') + '\n');
}

export function verifyVendor(dir) {
  const problems = [];
  const sumsPath = path.join(dir, 'SHA256SUMS');
  if (!fs.existsSync(sumsPath)) return [`缺少 ${path.relative(ROOT, sumsPath)}`];
  const sums = new Map();
  for (const line of fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+(.+)$/);
    if (m) sums.set(m[2], m[1]);
  }
  for (const f of ORT_FILES) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) { problems.push(`缺少文件 ${f}`); continue; }
    const expect = sums.get(f);
    if (!expect) { problems.push(`SHA256SUMS 未登记 ${f}`); continue; }
    const got = sha256(fs.readFileSync(p));
    if (got !== expect) problems.push(`${f} sha256 不符：期望 ${expect.slice(0, 12)}… 实得 ${got.slice(0, 12)}…`);
  }
  for (const f of sums.keys()) {
    if (!ORT_FILES.includes(f)) problems.push(`SHA256SUMS 含未登记文件 ${f}`);
  }
  return problems;
}

async function main() {
  const dir = path.join(ROOT, ORT_VENDOR_REL);
  if (process.argv.includes('--verify')) {
    const problems = verifyVendor(dir);
    if (problems.length) { console.error('ORT 同源校验失败：\n  - ' + problems.join('\n  - ')); process.exit(1); }
    console.log(`[sync-ort] 校验通过：${ORT_FILES.length} 个文件与 SHA256SUMS 一致（${ORT_VENDOR_REL}）`);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qin-ort-'));
  try {
    const metaFile = path.join(tmp, 'meta.json');
    await download(META_URL, metaFile);
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const integrity = String(meta?.dist?.integrity || '');
    const tarball = String(meta?.dist?.tarball || '');
    if (!integrity.startsWith('sha512-') || !tarball) throw new Error('registry 元数据缺少 dist.integrity/tarball');
    const expect = integrity.slice('sha512-'.length);
    const tgz = path.join(tmp, 'ort.tgz');
    await download(tarball, tgz);
    const actual = sha512b64(fs.readFileSync(tgz));
    if (actual !== expect) throw new Error(`tarball sha512 校验失败：期望 ${expect.slice(0, 16)}… 实得 ${actual.slice(0, 16)}…`);
    const files = extractTar(fs.readFileSync(tgz));
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ORT_FILES) {
      if (f === 'LICENSE') {
        // 官方 npm tarball 未随包携带 LICENSE 文件：从官方仓库 v1.20.1 标签取 MIT 原文（curl 优先）
        const licPath = path.join(tmp, 'LICENSE');
        await download('https://raw.githubusercontent.com/microsoft/onnxruntime/v1.20.1/LICENSE', licPath);
        const lic = fs.readFileSync(licPath, 'utf8');
        if (!/MIT License/i.test(lic)) throw new Error('官方 LICENSE 内容非 MIT');
        fs.writeFileSync(path.join(dir, 'LICENSE'), lic);
        continue;
      }
      const buf = files.get('package/' + f) || files.get('package/dist/' + f);
      if (!buf) throw new Error(`tarball 内缺少 ${f}`);
      fs.writeFileSync(path.join(dir, f), buf);
    }
    writeSha256Sums(dir);
    const problems = verifyVendor(dir);
    if (problems.length) throw new Error(problems.join('；'));
    console.log(`[sync-ort] 已同源同步 onnxruntime-web@${ORT_VERSION} → ${ORT_VENDOR_REL}/（${ORT_FILES.length} 文件，sha512 校验通过）`);
    for (const f of ORT_FILES) console.log(`  ${String(fs.statSync(path.join(dir, f)).size).padStart(10)}  ${f}`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录清理失败无妨 */ }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('[sync-ort] 失败：' + (e && e.message || e)); process.exit(1); });
}
