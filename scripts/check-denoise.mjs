/**
 * check-denoise.mjs —— 通用语音降噪层（DTLN + DSP 可插拔）契约与解耦门禁
 *
 * 判据设计纪律：
 *  - 身份映射入场测试：mock ONNX 两阶段全通（mask=1, refine=identity）时，
 *    enhance(pcm) 必须逐样本还原输入（除对齐边界），证明 FFT/IFFT/overlap-add 链路正确；
 *  - 负样本一律注入与正样本相同的断言函数，杜绝恒真判据；
 *  - 资产/许可证/体积/CF Pages 单文件上限均实测文件，不凭记忆。
 */
import assert from 'node:assert/strict';
import {
  astOf, fnBody, calleesOf, calleesOfFile, calleesIn, identifiersOfFile, stringLiteralsIn, moduleSpecifiers,
  callArgsContain, hasFunction, propertyInitializerCallees, hasDynamicVarImport, memberAccessesIn
} from './lib/static-graph.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DENOISE_SAMPLE_RATE, DTLN_BLOCK_LEN, DTLN_BLOCK_SHIFT, DTLN_BINS, DTLN_STATE_DIMS,
  ORT_VERSION, ORT_MODULE_URL, ORT_WASM_ONLY_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
  planDenoiseBackend, planOrtRuntime, shouldLoadDtln
} from '../src/denoise/denoisePort.ts';
import { createDenoiseService } from '../src/denoise/denoiseService.ts';
import { createDtlnProvider } from '../src/denoise/dtlnDenoise.ts';
import { createWorkerDenoiseService } from '../src/ui/voice/denoiseRuntime.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(here, '..'), process.cwd(), path.resolve(process.cwd(), 'qin-chess-3d')]
  .find(d => fs.existsSync(path.join(d, 'src', 'denoise', 'denoisePort.ts'))) ?? process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let pos = 0, neg = 0;
async function ok(name, fn) {
  try { await fn(); pos++; console.log('  ✅ [pos] ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [neg] ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

/**
 * 身份映射 mock：stage1 输出全通 mask=1，stage2 输出 0.25×输入
 * （DTLN 预训练 model_2 权重已内置 1/4 overlap-add 补偿，75% 重叠 4 项相加后还原原幅值）。
 * 用于验证 FFT→mask→IFFT→overlap-add 全链路数学正确性，不依赖真实模型权重。
 */
function identityOrtPort() {
  const stateShape = [...DTLN_STATE_DIMS];
  let created = 0;
  const mkSession = (stage1) => ({
    inputNames: ['in', 'state'],
    outputNames: ['out', 'state'],
    inputMetadata: { state: { shape: stateShape } },
    async run(feeds) {
      const key = Object.keys(feeds)[0];
      const data = stage1
        ? new Float32Array(feeds[key].data.length).fill(1)
        : new Float32Array(feeds[key].data).map(v => v * 0.25);
      return { out: { data, dims: feeds[key].dims }, state: feeds.state };
    },
    async release() {}
  });
  return {
    ort: {
      InferenceSession: { create: async () => mkSession(++created === 1) },
      Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
    },
    executionProviders: ['wasm'],
    model1Url: DTLN_MODEL_1_URL,
    model2Url: DTLN_MODEL_2_URL
  };
}

function assertDenoiseContract(c = {
  DENOISE_SAMPLE_RATE, DTLN_BLOCK_LEN, DTLN_BLOCK_SHIFT, DTLN_BINS, DTLN_STATE_DIMS,
  ORT_VERSION, ORT_MODULE_URL, ORT_WASM_ONLY_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
  planDenoiseBackend, planOrtRuntime, shouldLoadDtln
}) {
  assert.equal(c.DENOISE_SAMPLE_RATE, 16000, 'DTLN 模型固定 16kHz');
  assert.equal(c.DTLN_BLOCK_LEN, 512, 'DTLN 32ms block');
  assert.equal(c.DTLN_BLOCK_SHIFT, 128, 'DTLN 8ms hop');
  assert.equal(c.DTLN_BINS, 257, '512 点 rfft 半谱 257 bin');
  assert.deepEqual([...c.DTLN_STATE_DIMS], [1, 2, 128, 2], 'DTLN LSTM 状态维度');
  assert.equal(c.ORT_VERSION, '1.20.1', 'ORT 版本化目录');
  assert.ok(c.ORT_MODULE_URL.startsWith('/vendor/ort-') && c.ORT_MODULE_URL.endsWith('ort.webgpu.bundle.min.mjs'),
    'ORT 须站点根绝对路径（Worker 位于 /dist/，相对路径会 404）');
  assert.ok(c.ORT_WASM_ONLY_MODULE_URL.startsWith('/vendor/ort-') && c.ORT_WASM_ONLY_MODULE_URL.endsWith('ort.wasm.min.mjs'),
    'wasm-only 运行时须站点根同源绝对路径');
  assert.ok(c.ORT_WASM_DIR.startsWith('/vendor/ort-'), 'WASM 同源版本化目录须站点根绝对路径');
  // P2 分流：WebGPU 可用走 jsep/WebGPU 套件；否则走 wasm-only 套件（同 wasm 目录）
  const pGpu = c.planOrtRuntime(true), pWasm = c.planOrtRuntime(false);
  assert.equal(pGpu.runtime, 'webgpu'); assert.equal(pGpu.moduleUrl, c.ORT_MODULE_URL);
  assert.equal(pWasm.runtime, 'wasm-only'); assert.equal(pWasm.moduleUrl, c.ORT_WASM_ONLY_MODULE_URL);
  assert.equal(pGpu.wasmDir, c.ORT_WASM_DIR); assert.equal(pWasm.wasmDir, c.ORT_WASM_DIR);
  assert.ok(c.DTLN_MODEL_1_URL.startsWith('/assets/') && c.DTLN_MODEL_2_URL.startsWith('/assets/'),
    '模型 URL 须站点根绝对路径（不得相对 /dist/denoise-worker-v8.js 解析）');
  assert.ok(c.DTLN_MODEL_1_URL.includes('dtln/model_1.onnx') && c.DTLN_MODEL_2_URL.includes('dtln/model_2.onnx'));
  assert.equal(c.planDenoiseBackend({ dtlnReady: true, webgpuReady: true }), 'dtln-webgpu');
  assert.equal(c.planDenoiseBackend({ dtlnReady: true, webgpuReady: false }), 'dtln-wasm');
  assert.equal(c.planDenoiseBackend({ dtlnReady: false, webgpuReady: true }), 'dsp');
  assert.equal(c.planDenoiseBackend({ dtlnReady: false, webgpuReady: false, dspReady: false }), 'bypass');
  assert.equal(c.shouldLoadDtln('idle'), true, '首次可尝试加载');
  assert.equal(c.shouldLoadDtln('failed'), false, '失败后不反复重试');
}

await ok('端口契约：DTLN 帧参数 + 降级链 + 单次加载策略', () => assertDenoiseContract());

okNeg('neg: 篡改 hop 或降级策略必须被拒', () => {
  assert.throws(() => assertDenoiseContract({ ...{
    DENOISE_SAMPLE_RATE, DTLN_BLOCK_LEN, DTLN_BLOCK_SHIFT, DTLN_BINS, DTLN_STATE_DIMS,
    ORT_VERSION, ORT_MODULE_URL, ORT_WASM_ONLY_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
    planDenoiseBackend, planOrtRuntime, shouldLoadDtln
  }, DTLN_BLOCK_SHIFT: 256 }), /8ms hop/);
});

okNeg('neg: 资产 URL 退回相对路径（Worker 内解析成 /dist/vendor 404、静默降级 DSP）必须被拒', () => {
  assert.throws(() => assertDenoiseContract({ ...{
    DENOISE_SAMPLE_RATE, DTLN_BLOCK_LEN, DTLN_BLOCK_SHIFT, DTLN_BINS, DTLN_STATE_DIMS,
    ORT_VERSION, ORT_MODULE_URL, ORT_WASM_ONLY_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
    planDenoiseBackend, planOrtRuntime, shouldLoadDtln
  }, ORT_MODULE_URL: './vendor/ort-1.20.1/ort.webgpu.bundle.min.mjs' }), /站点根绝对路径/);
});

await ok('DTLN 身份映射：FFT→mask→IFFT→overlap-add 全通时逐样本还原输入', async () => {
  const provider = await createDtlnProvider(identityOrtPort(), 'dtln-wasm');
  assert.equal(typeof provider.processHop, 'function', '须暴露流式 processHop 供语音通话复用');
  const n = 2048;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(Math.sin(2 * Math.PI * 440 * i / 16000) * 8000);
  const out = await provider.enhance(pcm);
  assert.equal(out.length, pcm.length, '整段输出须与输入等长');
  let maxErr = 0;
  for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(out[i] - pcm[i]));
  assert.ok(maxErr <= 3, `全通链路最大样本误差须 ≤3 LSB（实测 ${maxErr}）`);
  await provider.dispose?.();
});

await ok('降级链：DTLN 加载失败自动回退 DSP，不阻塞录音', async () => {
  const calls = [];
  const svc = createDenoiseService({
    loadDtln: async () => { throw new Error('simulated model 404'); },
    onBackend: r => calls.push(r.backend)
  });
  const pcm = new Int16Array(4096).fill(1000);
  const r = await svc.enhance(pcm);
  assert.equal(r.backend, 'dsp');
  assert.equal(r.pcm.length, pcm.length);
  assert.ok(r.reason?.includes('404'), '降级原因须可诊断');
  assert.deepEqual(calls, ['dsp']);
  assert.equal(svc.status().state, 'failed', '失败后只尝一次');
  await svc.dispose();
});

await ok('降噪统一入口：DTLN 就绪时走 DTLN 且被调用方零感知', async () => {
  let created = 0;
  const svc = createDenoiseService({
    loadDtln: async () => {
      created++;
      return { webgpuReady: false, port: identityOrtPort() };
    }
  });
  const pcm = new Int16Array(1024).fill(500);
  const r = await svc.enhance(pcm);
  assert.equal(r.backend, 'dtln-wasm');
  assert.equal(created, 1);
  await svc.enhance(pcm);
  assert.equal(created, 1, '单例复用，不重复加载模型');
  await svc.dispose();
});

const ORT_VENDOR_FILES = [
  'ort.webgpu.bundle.min.mjs', 'ort-wasm-simd-threaded.jsep.wasm', 'ort-wasm-simd-threaded.jsep.mjs',
  'ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm', 'LICENSE'
];
/** 同一断言函数：正样本跑真实 vendor 目录；负样本注入坏 SHA256SUMS/缺文件必须被拒。 */
function assertOrtVendorCompliance(v) {
  const base = `vendor/ort-${ORT_VERSION}/`;
  const m = fs.existsSync(v.dir) ? fs.readdirSync(v.dir) : [];
  for (const f of v.files) {
    const rel = base + f;
    if (!v.exists(rel)) throw new Error(`缺少资产 ${rel}`);
    if (!v.size(rel)) throw new Error(`资产为空 ${rel}`);
    if (/\.wasm$/.test(f) && v.size(rel) >= 25 * 1024 * 1024) throw new Error('单文件须低于 CF Pages 25MiB 上限：' + f);
  }
  if (!m.includes('SHA256SUMS')) throw new Error('缺少 SHA256SUMS（同源同步校验清单）');
  const sums = v.sums();
  const registered = new Map();
  for (const line of sums.split(/\r?\n/)) {
    const mm = line.trim().match(/^([0-9a-f]{64})\s+(.+)$/);
    if (mm) registered.set(mm[2], mm[1]);
  }
  for (const f of v.files) {
    const expect = registered.get(f);
    if (!expect) throw new Error('SHA256SUMS 未登记 ' + f);
    if (v.sha256(f) !== expect) throw new Error('SHA256 不符：' + f);
  }
  if (registered.size !== v.files.length) throw new Error('SHA256SUMS 含未登记文件');
  if (!/MIT License/.test(v.read(base + 'LICENSE'))) throw new Error('ORT LICENSE 须为 MIT');
}
await ok('资产合规（同源 ORT + SHA256SUMS）：两套运行时文件齐全、逐文件 sha256 一致、MIT LICENSE、<25MiB 单文件', () => {
  const dir = path.join(ROOT, `vendor/ort-${ORT_VERSION}`);
  assertOrtVendorCompliance({
    dir, files: ORT_VENDOR_FILES,
    exists: (rel) => fs.existsSync(path.join(ROOT, rel)),
    size: (rel) => fs.statSync(path.join(ROOT, rel)).size,
    read: (rel) => read(rel),
    sums: () => read(`vendor/ort-${ORT_VERSION}/SHA256SUMS`),
    sha256: (f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')
  });
  const files = [
    'assets/models/dtln/model_1.onnx', 'assets/models/dtln/model_2.onnx',
    'assets/models/dtln/LICENSE',
    `vendor/ort-${ORT_VERSION}/ort.webgpu.bundle.min.mjs`,
    `vendor/ort-${ORT_VERSION}/ort-wasm-simd-threaded.jsep.wasm`,
    `vendor/ort-${ORT_VERSION}/ort.wasm.min.mjs`,
    `vendor/ort-${ORT_VERSION}/ort-wasm-simd-threaded.mjs`,
    `vendor/ort-${ORT_VERSION}/ort-wasm-simd-threaded.wasm`,
    `vendor/ort-${ORT_VERSION}/LICENSE`
  ];
  for (const rel of files) {
    const p = path.join(ROOT, rel);
    assert.ok(fs.existsSync(p), `缺少资产 ${rel}`);
    assert.ok(fs.statSync(p).size > 0, `资产为空 ${rel}`);
  }
  const m1 = fs.statSync(path.join(ROOT, DTLN_MODEL_1_URL.slice(1))).size;
  const m2 = fs.statSync(path.join(ROOT, DTLN_MODEL_2_URL.slice(1))).size;
  assert.ok(m1 + m2 < 5 * 1024 * 1024, 'DTLN 双模型合计 <5MB');
  assert.match(read('assets/models/dtln/LICENSE'), /MIT License/);
  // 零三方引用（结构·AST 字符串字面量扫描）：端口与 Worker 内不得出现 http(s) 外部 URL
  const extUrl = (rel) => stringLiteralsIn(astOf(rel)).filter((t) => /^https?:\/\//.test(t));
  assert.deepEqual(extUrl('src/denoise/denoisePort.ts'), [], 'ORT 运行时 URL 不得引用外域');
  assert.deepEqual(extUrl('src/ui/voice/denoiseWorker.ts'), [], 'Worker 不得引用外域');
});
okNeg('neg: SHA256SUMS 被篡改（哈希不符）必须被拒', () => {
  const dir = path.join(ROOT, `vendor/ort-${ORT_VERSION}`);
  const realSums = read(`vendor/ort-${ORT_VERSION}/SHA256SUMS`);
  const badSums = realSums.replace(/^[0-9a-f]{64}/m, '0'.repeat(64));
  assert.notEqual(badSums, realSums);
  assert.throws(() => assertOrtVendorCompliance({
    dir, files: ORT_VENDOR_FILES,
    exists: (rel) => fs.existsSync(path.join(ROOT, rel)),
    size: (rel) => fs.statSync(path.join(ROOT, rel)).size,
    read: (rel) => read(rel),
    sums: () => badSums,
    sha256: (f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')
  }), /SHA256 不符/);
});
okNeg('neg: 缺少 wasm-only 运行时文件必须被拒', () => {
  const dir = path.join(ROOT, `vendor/ort-${ORT_VERSION}`);
  assert.throws(() => assertOrtVendorCompliance({
    dir, files: ORT_VENDOR_FILES,
    exists: (rel) => rel.endsWith('ort-wasm-simd-threaded.wasm') ? false : fs.existsSync(path.join(ROOT, rel)),
    size: (rel) => fs.statSync(path.join(ROOT, rel)).size,
    read: (rel) => read(rel),
    sums: () => read(`vendor/ort-${ORT_VERSION}/SHA256SUMS`),
    sha256: (f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')
  }), /缺少资产/);
});

/** 线程解耦/懒加载判据（结构·AST）：输入各模块调用/标识符/字面量集合 → 违规列表（负样本可注入） */
function decouplingViolations(env) {
  const bad = [];
  if (!env.recCalls.includes('getSpeechDenoise')) bad.push('录音须走统一降噪端口');
  for (const id of ['suppressVoiceNoisePcm', 'dtlnDenoise', 'InferenceSession']) {
    if (env.recIds.includes(id)) bad.push('录音不得直连具体降噪后端：' + id);
  }
  if (!env.recCalls.includes('svc.encodeSpeech')) bad.push('录音须走 Worker 整条编码管线');
  if (!env.wkLits.includes('encode')) bad.push('Worker 须支持 encode 消息');
  if (!env.rtCalls.includes('new Worker')) bad.push('主线程须创建独立 Worker');
  for (const id of ['InferenceSession', 'requestAdapter']) {
    if (env.rtIds.includes(id)) bad.push('主线程不得执行 ONNX 或探测 GPU：' + id);
  }
  if (!env.wkHasDynamicVarImport) bad.push('ORT 须在 Worker 内变量拼接动态 import');
  if (env.wkStaticImports.some((sp) => /onnxruntime|(^|\/)ort(\.|-|$)/i.test(sp))) bad.push('ORT 不得静态 import');
  if (!env.wkCalls.includes('planOrtRuntime')) bad.push('P2：Worker 须按 GPU 能力选同源运行时');
  if (!env.wkIds.includes('moduleUrl')) bad.push('P2：动态 import 须取所选运行时的 moduleUrl');
  if (!env.wkIds.includes('requestAdapter')) bad.push('Worker 内须显式探测 GPU');
  if (!env.buildHasOutfile) bad.push('build.mjs 须显式产出版本化 denoise-worker-v8.js');
  for (const id of ['flipRuntime', 'activeBehavior', 'modeRegistry', 'ModeSession', 'document', 'window']) {
    if (env.denoiseIds.includes(id)) bad.push('src/denoise 不得含玩法分支或 DOM：' + id);
  }
  return bad;
}
const decouplingEnv = () => {
  const denoiseFiles = fs.readdirSync(path.join(ROOT, 'src/denoise')).filter((f) => f.endsWith('.ts'));
  return {
    recCalls: calleesOfFile('src/ui/voice/voiceRecorder.ts'),
    recIds: identifiersOfFile('src/ui/voice/voiceRecorder.ts'),
    rtCalls: calleesOfFile('src/ui/voice/denoiseRuntime.ts'),
    rtIds: identifiersOfFile('src/ui/voice/denoiseRuntime.ts'),
    wkCalls: calleesOfFile('src/ui/voice/denoiseWorker.ts'),
    wkIds: identifiersOfFile('src/ui/voice/denoiseWorker.ts'),
    wkLits: stringLiteralsIn(astOf('src/ui/voice/denoiseWorker.ts')),
    wkStaticImports: moduleSpecifiers('src/ui/voice/denoiseWorker.ts').static,
    wkHasDynamicVarImport: hasDynamicVarImport('src/ui/voice/denoiseWorker.ts'),
    buildHasOutfile: callArgsContain('build.mjs', 'path.join', 'denoise-worker-v8.js'),
    denoiseIds: denoiseFiles.flatMap((f) => identifiersOfFile('src/denoise/' + f))
  };
};
function assertDecoupling() {
  const bad = decouplingViolations(decouplingEnv());
  assert.deepEqual(bad, [], '线程解耦违规：' + bad.join('; '));
}

await ok('线程解耦与懒加载：主线程零 ONNX、Worker 独立推理、ORT 按需加载、降噪层零玩法零 DOM', () => {
  assertDecoupling();
});

/** 可控 mock Worker：验证 transfer 副本、结果回填与失败降级 */
function makeMockWorker(behavior = 'ok') {
  const listeners = {};
  let created = 0;
  const sent = [];
  const factory = () => {
    created++;
    return {
      addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
      terminate() { listeners.terminated = true; },
      postMessage(msg, transfer) {
        sent.push({ msg, transfer });
        queueMicrotask(() => {
          if (behavior === 'error') {
            for (const fn of listeners.error || []) fn({ message: 'mock worker crash' });
            return;
          }
          const out = behavior === 'empty' ? new Int16Array(0) : new Int16Array(msg.pcm);
          for (const fn of listeners.message || []) {
            fn({ data: { type: 'result', id: msg.id, pcm: out, backend: 'dtln-wasm' } });
          }
        });
      }
    };
  };
  return { factory, sent, get created() { return created; }, get terminated() { return !!listeners.terminated; } };
}

await ok('Worker 桥接：transfer 副本、原 pcm 不 detach、结果回填且 Worker 懒创建', async () => {
  const w = makeMockWorker('ok');
  const dspCalls = [];
  const svc = createWorkerDenoiseService({
    createWorker: w.factory,
    dspFallback: createDenoiseService({ loadDtln: async () => { throw new Error('unused'); } })
  });
  assert.equal(w.created, 0, '首次 enhance 前不得创建 Worker');
  const pcm = new Int16Array(64).fill(1234);
  const r = await svc.enhance(pcm);
  assert.equal(w.created, 1);
  assert.equal(r.backend, 'dtln-wasm');
  assert.deepEqual([...r.pcm], [...pcm]);
  assert.equal(pcm.length, 64, '原 pcm 不得被 detach（durMs 与降级依赖）');
  assert.equal(w.sent[0].transfer.length, 1, '副本 buffer 须 transfer 给 Worker');
  assert.equal(dspCalls.length, 0);
  await svc.dispose();
});

await ok('Worker 故障降级：error / 空响应均回退主线程 DSP，绝不阻塞发送', async () => {
  const mockDsp = {
    id: 'dsp',
    enhance: async (pcm) => ({ pcm: new Int16Array(pcm), backend: 'dsp' })
  };
  const w1 = makeMockWorker('error');
  const svc1 = createWorkerDenoiseService({ createWorker: w1.factory, dspFallback: mockDsp });
  const r1 = await svc1.enhance(new Int16Array(32).fill(7));
  assert.equal(r1.pcm.length, 32, 'Worker 崩溃后须返回 DSP 结果');
  assert.equal(w1.terminated, true, '故障 Worker 须被终止');
  assert.equal(svc1.status().state, 'failed');

  const w2 = makeMockWorker('empty');
  const svc2 = createWorkerDenoiseService({ createWorker: w2.factory, dspFallback: mockDsp });
  const r2 = await svc2.enhance(new Int16Array(32).fill(9));
  assert.equal(r2.pcm.length, 32, 'Worker 空响应须回退 DSP');
  await svc1.dispose();
  await svc2.dispose();
});

okNeg('neg: 录音绕过端口直连 DSP 必须被拒', () => {
  const env = decouplingEnv();
  assert.throws(() => {
    const b = decouplingViolations({ ...env, recIds: [...env.recIds, 'suppressVoiceNoisePcm'] });
    if (b.length) throw new Error(b.join('; '));
  }, /不得直连具体降噪后端/);
});

okNeg('neg: 主线程直接 import ORT（不进 Worker）必须被拒', () => {
  const env = decouplingEnv();
  assert.throws(() => {
    const b = decouplingViolations({ ...env, rtIds: [...env.rtIds, 'InferenceSession'] });
    if (b.length) throw new Error(b.join('; '));
  }, /主线程不得执行 ONNX/);
});

function assertOrtCsp(headers = read('_headers')) {
  const lines = headers.split(/\r?\n/).map(l => l.trim());
  const csps = lines.filter(l => l.startsWith('Content-Security-Policy:'));
  assert.equal(csps.length, 1, 'CF Pages 多 CSP 头是交集，不得额外下发 Worker 专用 CSP 头');
  const csp = csps[0];
  assert.doesNotMatch(csp, /'unsafe-eval'/, '不得放行裸 unsafe-eval（允许 eval/new Function）');
  assert.match(csp, /script-src[^;]*'wasm-unsafe-eval'/,
    '须放行 CSP3 wasm-unsafe-eval：仅允许 WASM 编译，GPU 优先死线不动且不放行 JS 动态执行');
  assert.doesNotMatch(csp, /'unsafe-inline'/, '不得放行 unsafe-inline（防 inline script / on*= / style 属性注入）');
}

function assertNoInlineSources(html = read('src/index.template.html')) {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, '不得残留 inline <script>（importmap 须外置）');
  assert.doesNotMatch(html, /<style[\s>]/i, '不得残留 inline <style>（首屏样式须外置）');
  assert.doesNotMatch(html, /\sstyle\s*=/i, '不得残留 HTML style 属性');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '不得残留 on*= 事件属性');
  assert.ok(fs.existsSync(path.join(ROOT, 'importmap.json')), 'importmap.json 须存在');
  assert.ok(fs.existsSync(path.join(ROOT, 'styles/critical.css')), 'styles/critical.css 须存在');
}

await ok('CSP 可控 unsafe：仅放行 wasm-unsafe-eval，禁止裸 unsafe-eval / unsafe-inline / 多头交集', () => assertOrtCsp());
await ok('零内联来源：importmap 与首屏 CSS 已外置，无 inline script/style/on*= 事件属性', () => assertNoInlineSources());
okNeg('neg: 回退 inline <script> 或 style 属性必须被拒', () => {
  assert.throws(() => assertNoInlineSources(read('src/index.template.html') + '\n<script>alert(1)</script>'), /inline <script>/);
  assert.throws(() => assertNoInlineSources(read('src/index.template.html').replace('<body>', '<body style="color:red">')), /style 属性/);
});
okNeg('neg: 放宽为裸 unsafe-eval 必须被拒', () => {
  const bad = read('_headers').replace("script-src 'self' 'wasm-unsafe-eval'", "script-src 'self' 'unsafe-eval'");
  assert.throws(() => assertOrtCsp(bad), /不得放行裸 unsafe-eval/);
});
okNeg('neg: 移除 wasm-unsafe-eval（致 DTLN 静默降级 DSP）必须被拒', () => {
  const bad = read('_headers').replace("script-src 'self' 'wasm-unsafe-eval'", "script-src 'self'");
  assert.throws(() => assertOrtCsp(bad), /wasm-unsafe-eval/);
});
okNeg('neg: 回退 unsafe-inline 必须被拒', () => {
  const bad = read('_headers').replace("script-src 'self' 'wasm-unsafe-eval'", "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'");
  assert.throws(() => assertOrtCsp(bad), /不得放行 unsafe-inline/);
});

// —— DTLN 语音帧有界电平补偿（音量持恒，噪声帧不放大）——
import { compensateSpeechLevel } from '../src/denoise/speechLevelCompensator.ts';

function makeDenoiseSignal() {
  const n = 16000, sr = 16000, rms = (a, s, e) => {
    let q = 0; for (let i = s; i < e; i++) q += a[i] * a[i];
    return Math.sqrt(q / (e - s));
  };
  let seed = 7;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 4294967296) * 2 - 1; };
  const input = new Int16Array(n), dtlnOut = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const speech = (t > 0.3 && t < 0.7) ? Math.round(Math.sin(2 * Math.PI * 220 * t) * 5000) : 0;
    const fan = Math.round(Math.sin(2 * Math.PI * 80 * t) * 1200 + rand() * 900);
    const v = Math.max(-32768, Math.min(32767, speech + fan));
    input[i] = v;
    // 模拟线上真实 DTLN：停顿 -76%（×0.24）、说话帧不均等压缩（交替 ×0.87 / ×0.75）
    dtlnOut[i] = Math.round(v * (speech ? ((Math.floor(i / 320) % 2) ? 0.87 : 0.75) : 0.24));
  }
  return { input, dtlnOut, rms };
}

function assertSpeechLevelHold(fn = compensateSpeechLevel) {
  const { input, dtlnOut, rms } = makeDenoiseSignal();
  const out = fn(input, dtlnOut);
  assert.equal(out.length, input.length);
  const speechRatio = rms(out, 4800, 11200) / rms(input, 4800, 11200);
  const pauseRatio = rms(out, 0, 4000) / rms(input, 0, 4000);
  assert.ok(speechRatio >= 0.98, `说话帧电平须持恒 ≥0.98（实测 ${speechRatio.toFixed(3)}）`);
  assert.ok(pauseRatio <= 0.5, `停顿底噪帧不得被放大（实测 ${pauseRatio.toFixed(3)}）`);
  // 身份映射：输出==输入时逐样本不变
  const identity = fn(input, input);
  let maxErr = 0;
  for (let i = 0; i < input.length; i++) maxErr = Math.max(maxErr, Math.abs(identity[i] - input[i]));
  assert.ok(maxErr <= 3, `身份映射最大误差须 ≤3 LSB（实测 ${maxErr}）`);
}

await ok('DTLN 语音帧有界电平补偿：说话帧 ≥0.98 持恒、停顿噪声不放大、身份映射不变', () => assertSpeechLevelHold());
await okNeg('neg: 整帧无差别放大（把噪声帧也补回）必须被拒', () => {
  assert.throws(() => assertSpeechLevelHold((input, output) => {
    const out = compensateSpeechLevel(input, output);
    for (let i = 0; i < out.length; i++) out[i] = Math.round(out[i] * 2.5);
    return out;
  }), /停顿底噪帧不得被放大/);
});

await ok('Worker 整条编码管线：encode 消息 transfer 原始声道并回传 ADPCM，原声道不 detach', async () => {
  const sent = [];
  const listeners = {};
  const mockWorker = {
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    terminate() {},
    postMessage(msg, transfer) {
      sent.push({ msg, transfer });
      queueMicrotask(() => {
        for (const fn of listeners.message || []) {
          fn({ data: { type: 'encode-result', id: msg.id, bytes: new Uint8Array([1, 2, 3]), durMs: 1000, backend: 'dtln-webgpu' } });
        }
      });
    }
  };
  const svc = createWorkerDenoiseService({ createWorker: () => mockWorker });
  const ch = [new Float32Array(64).fill(0.1), new Float32Array(64).fill(0.1)];
  const r = await svc.encodeSpeech(ch, 48000);
  assert.equal(sent[0].msg.type, 'encode');
  assert.equal(sent[0].transfer.length, 2, '原始声道 buffer 须 transfer 给 Worker');
  assert.equal(ch[0].length, 64, '主线程声道副本不得被 detach');
  assert.deepEqual([...r.bytes], [1, 2, 3]);
  assert.equal(r.durMs, 1000);
  assert.equal(r.backend, 'dtln-webgpu');
  await svc.dispose();
});

/** P2 预热门控契约：身份就绪不再拉 26MB DTLN；首次语音入口意图 → 设备/网络门控 → warmup */
import { shouldPreheatDenoise, readPreheatEnv } from '../src/ui/voice/denoisePreheatPolicy.ts';

function preheatWiringViolations(env) {
  const bad = [];
  if (!(env.bridgeIds.includes('onIdentityReady') && env.bridgeCalls.includes('deps.onIdentityReady'))) {
    bad.push('身份就绪旁路回调 onIdentityReady 须保留并在 install() 触发');
  }
  if (env.mainIdReadyCallees.some((c) => c === 'preloadSpeechDenoise' || c === 'preheatSpeechDenoiseOnIntent')) {
    bad.push('P2：身份就绪不得触发 26MB DTLN 预热');
  }
  if (!env.mainVoiceCallees.includes('preheatSpeechDenoiseOnIntent')) bad.push('main 须把首次语音入口意图接到预热');
  if (!env.rtHasPreload) bad.push('须有独立预热入口 preloadSpeechDenoise');
  if (!env.rtHasIntent) bad.push('须有语音入口意图预热入口 preheatSpeechDenoiseOnIntent');
  if (!env.preloadCalls.includes('shouldPreheatDenoise')) bad.push('预热入口须过设备/网络门控（shouldPreheatDenoise）');
  if (!env.preloadCalls.includes('readPreheatEnv')) bad.push('预热入口须读取环境做门控（readPreheatEnv）');
  if (!env.preloadCalls.includes('svc.warmup')) bad.push('预热入口须调用 warmup');
  if (!env.intentCalls.includes('preloadSpeechDenoise')) bad.push('入口意图预热须汇聚到 preloadSpeechDenoise');
  if (!env.wkLits.includes('warmup')) bad.push('Worker 须支持 warmup 消息');
  if (!env.svcHasQuietHop) bad.push('预热须跑一次静音 hop（provider.processHop(new Float32Array(DTLN_BLOCK_SHIFT))）');
  if (!env.bindMicLits.includes('pointerenter')) bad.push('HUD 麦克风入口须监听 pointerenter');
  if (!env.bindMicMembers.includes('this.opts.onVoiceIntent')) bad.push('HUD 麦克风入口须派发 onVoiceIntent');
  return bad;
}
const preheatEnv = () => ({
  bridgeIds: identifiersOfFile('src/im/identityBridge.ts'),
  bridgeCalls: calleesOfFile('src/im/identityBridge.ts'),
  mainIdReadyCallees: propertyInitializerCallees('src/main.ts', 'onIdentityReady'),
  mainVoiceCallees: propertyInitializerCallees('src/main.ts', 'onVoiceIntent'),
  rtHasPreload: hasFunction('src/ui/voice/denoiseRuntime.ts', 'preloadSpeechDenoise'),
  rtHasIntent: hasFunction('src/ui/voice/denoiseRuntime.ts', 'preheatSpeechDenoiseOnIntent'),
  preloadCalls: calleesOf('src/ui/voice/denoiseRuntime.ts', 'preloadSpeechDenoise'),
  intentCalls: calleesOf('src/ui/voice/denoiseRuntime.ts', 'preheatSpeechDenoiseOnIntent'),
  wkLits: stringLiteralsIn(astOf('src/ui/voice/denoiseWorker.ts')),
  svcHasQuietHop: callArgsContain('src/denoise/denoiseService.ts', 'provider.processHop', 'DTLN_BLOCK_SHIFT'),
  bindMicLits: stringLiteralsIn(fnBody('src/ui/hud.ts', 'bindMic')),
  bindMicMembers: memberAccessesIn(fnBody('src/ui/hud.ts', 'bindMic'))
});
function assertIdentityPreloadWiring(env) {
  const bad = preheatWiringViolations(env);
  assert.deepEqual(bad, [], 'P2 预热门控接线违规：' + bad.join('; '));
}

await ok('P2 语音入口意图 + 门控预热 DTLN（不再随身份就绪下载 26MB）：全链接线（结构·AST）', () => {
  assertIdentityPreloadWiring(preheatEnv());
});

okNeg('neg: 身份就绪直接触发 DTLN 预热（P2 回归）必须被拒', () => {
  const bad = preheatWiringViolations({ ...preheatEnv(), mainIdReadyCallees: ['preloadSpeechDenoise'] });
  assert.equal(bad.some((x) => /身份就绪不得触发/.test(x)), true, '判据须识别身份就绪预热回归');
});

okNeg('neg: 预热入口绕过设备/网络门控必须被拒', () => {
  const env = preheatEnv();
  const bad = preheatWiringViolations({ ...env, preloadCalls: env.preloadCalls.filter((c) => c !== 'shouldPreheatDenoise') });
  assert.throws(() => { if (bad.length) throw new Error(bad.join('; ')); }, /设备\/网络门控/);
});

/** 门控纯策略：正样本 + 负样本（注入恒真实现必须被拒） */
function assertPreheatGate(fn = shouldPreheatDenoise) {
  const okEnv = { online: true, saveData: false, effectiveType: '4g', deviceMemoryGb: 4 };
  assert.equal(fn(okEnv).ok, true, '正常 4g 设备应允许预热');
  assert.equal(fn({ ...okEnv, online: false }).ok, false, '离线不得预热');
  assert.equal(fn({ ...okEnv, saveData: true }).ok, false, 'saveData 不得预热');
  assert.equal(fn({ ...okEnv, effectiveType: '2g' }).ok, false, '2g 不得预热');
  assert.equal(fn({ ...okEnv, effectiveType: 'slow-2g' }).ok, false, 'slow-2g 不得预热');
  assert.equal(fn({ ...okEnv, deviceMemoryGb: 1 }).ok, false, '低内存不得预热');
  assert.equal(fn({ ...okEnv, deviceMemoryGb: null }).ok, true, '未知内存不阻塞');
  // readPreheatEnv 缺省/异常 navigator 不抛错
  assert.equal(readPreheatEnv(null).saveData, false, '无 navigator 时默认不 saveData');
  assert.equal(readPreheatEnv({ onLine: false }).online, false, 'onLine=false 如实读出');
}

await ok('P2 预热门控纯策略：saveData/2g/低内存/离线一律延迟', () => assertPreheatGate());
okNeg('neg: 忽略门控恒真实现必须被拒', () => {
  assert.throws(() => assertPreheatGate(() => ({ ok: true })), /离线不得预热|saveData 不得预热/);
});

await ok('预热服务：warmup 完成模型加载与一次 hop，后续 enhance 不再重复加载', async () => {
  let loads = 0;
  const svc = createDenoiseService({
    loadDtln: async () => {
      loads++;
      return { webgpuReady: true, port: identityOrtPort() };
    }
  });
  const st = await svc.warmup();
  assert.equal(st.state, 'ready');
  assert.equal(st.backend, 'dtln-webgpu');
  assert.equal(loads, 1, '身份就绪时即完成 ORT/DTLN 加载');
  await svc.enhance(new Int16Array(1024).fill(500));
  assert.equal(loads, 1, '录音时模型已就绪，不再等待加载');
  await svc.dispose();
});

await ok('Worker 预热协议：warmup 幂等，多次调用只发一次消息', async () => {
  const sent = [];
  const listeners = {};
  const mockWorker = {
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    terminate() {},
    postMessage(msg) {
      sent.push(msg);
      queueMicrotask(() => {
        for (const fn of listeners.message || []) {
          fn({ data: { type: 'warmup-result', id: msg.id, status: { state: 'ready', backend: 'dtln-webgpu' } } });
        }
      });
    }
  };
  const svc = createWorkerDenoiseService({ createWorker: () => mockWorker });
  const [a, b] = await Promise.all([svc.warmup(), svc.warmup()]);
  assert.equal(sent.length, 1, '幂等预热只发一条 warmup 消息');
  assert.equal(sent[0].type, 'warmup');
  assert.deepEqual([a.backend, b.backend], ['dtln-webgpu', 'dtln-webgpu']);
  assert.equal(svc.status().backend, 'dtln-webgpu');
  await svc.dispose();
});

console.log(`\nDENOISE: ${pos} passed / ${neg} neg passed`);
