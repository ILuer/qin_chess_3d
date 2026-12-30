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
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DENOISE_SAMPLE_RATE, DTLN_BLOCK_LEN, DTLN_BLOCK_SHIFT, DTLN_BINS, DTLN_STATE_DIMS,
  ORT_VERSION, ORT_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
  planDenoiseBackend, shouldLoadDtln
} from '../src/denoise/denoisePort.ts';
import { createDenoiseService } from '../src/denoise/denoiseService.ts';
import { createDtlnProvider } from '../src/denoise/dtlnDenoise.ts';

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
    ort: { InferenceSession: { create: async () => mkSession(++created === 1) } },
    executionProviders: ['wasm'],
    model1Url: DTLN_MODEL_1_URL,
    model2Url: DTLN_MODEL_2_URL
  };
}

function assertDenoiseContract(c = {
  DENOISE_SAMPLE_RATE, DTLN_BLOCK_LEN, DTLN_BLOCK_SHIFT, DTLN_BINS, DTLN_STATE_DIMS,
  ORT_VERSION, ORT_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
  planDenoiseBackend, shouldLoadDtln
}) {
  assert.equal(c.DENOISE_SAMPLE_RATE, 16000, 'DTLN 模型固定 16kHz');
  assert.equal(c.DTLN_BLOCK_LEN, 512, 'DTLN 32ms block');
  assert.equal(c.DTLN_BLOCK_SHIFT, 128, 'DTLN 8ms hop');
  assert.equal(c.DTLN_BINS, 257, '512 点 rfft 半谱 257 bin');
  assert.deepEqual([...c.DTLN_STATE_DIMS], [1, 2, 128, 2], 'DTLN LSTM 状态维度');
  assert.equal(c.ORT_VERSION, '1.20.1', 'ORT 版本化目录');
  assert.ok(c.ORT_MODULE_URL.endsWith('ort.webgpu.bundle.min.mjs'), 'ORT 同源版本化模块');
  assert.ok(c.ORT_WASM_DIR.startsWith('./vendor/ort-'), 'WASM 同源版本化目录');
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
    ORT_VERSION, ORT_MODULE_URL, ORT_WASM_DIR, DTLN_MODEL_1_URL, DTLN_MODEL_2_URL,
    planDenoiseBackend, shouldLoadDtln
  }, DTLN_BLOCK_SHIFT: 256 }), /8ms hop/);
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

await ok('资产合规：MIT 权重与 ORT 均在同源版本化目录且低于 CF Pages 单文件上限', () => {
  const files = [
    'assets/models/dtln/model_1.onnx', 'assets/models/dtln/model_2.onnx',
    'assets/models/dtln/LICENSE',
    `vendor/ort-${ORT_VERSION}/ort.webgpu.bundle.min.mjs`,
    `vendor/ort-${ORT_VERSION}/ort-wasm-simd-threaded.jsep.wasm`,
    `vendor/ort-${ORT_VERSION}/LICENSE`
  ];
  for (const rel of files) {
    const p = path.join(ROOT, rel);
    assert.ok(fs.existsSync(p), `缺少资产 ${rel}`);
    assert.ok(fs.statSync(p).size > 0, `资产为空 ${rel}`);
  }
  const wasm = fs.statSync(path.join(ROOT, `vendor/ort-${ORT_VERSION}/ort-wasm-simd-threaded.jsep.wasm`)).size;
  assert.ok(wasm < 25 * 1024 * 1024, '单文件须低于 CF Pages 25MiB 上限');
  const m1 = fs.statSync(path.join(ROOT, DTLN_MODEL_1_URL.slice(2))).size;
  const m2 = fs.statSync(path.join(ROOT, DTLN_MODEL_2_URL.slice(2))).size;
  assert.ok(m1 + m2 < 5 * 1024 * 1024, 'DTLN 双模型合计 <5MB');
  assert.match(read('assets/models/dtln/LICENSE'), /MIT License/);
  assert.match(read(`vendor/ort-${ORT_VERSION}/LICENSE`), /MIT License/);
});

function assertDecoupling(voiceRecorderSrc, runtimeSrc) {
  assert.match(voiceRecorderSrc, /\(deps\.denoise \?\? getSpeechDenoise\(\)\)\.enhance\(pcm\)/, '录音须走统一降噪端口');
  assert.doesNotMatch(voiceRecorderSrc, /suppressVoiceNoisePcm|dtlnDenoise|InferenceSession/, '录音不得直连具体降噪后端');
  assert.match(runtimeSrc, /await import\(spec\)/, 'ORT 须变量拼接动态 import 以避免打进首屏 bundle');
  assert.doesNotMatch(runtimeSrc, /import\s+\*\s+as\s+ort\s+from/, 'ORT 不得静态 import');
  assert.match(runtimeSrc, /requestAdapter\(\)/, '须显式探测 GPU 并打印探针');
  for (const f of fs.readdirSync(path.join(ROOT, 'src/denoise'))) {
    const src = read(`src/denoise/${f}`);
    assert.doesNotMatch(src, /\b(?:flipRuntime|activeBehavior|modeRegistry|ModeSession|document\.|window\.)/,
      `src/denoise/${f} 不得含玩法分支或 DOM`);
  }
}

await ok('解耦与懒加载：录音只依赖端口、ORT 运行时按需加载、降噪层零玩法零 DOM', () => {
  assertDecoupling(read('src/ui/voice/voiceRecorder.ts'), read('src/ui/voice/denoiseRuntime.ts'));
});

okNeg('neg: 录音绕过端口直连 DSP 必须被拒', () => {
  const bad = read('src/ui/voice/voiceRecorder.ts') + '\nconst clean = suppressVoiceNoisePcm(pcm);\n';
  assert.throws(() => assertDecoupling(bad, read('src/ui/voice/denoiseRuntime.ts')), /不得直连具体降噪后端/);
});

okNeg('neg: 静态 import ORT 打进首屏 bundle 必须被拒', () => {
  const bad = read('src/ui/voice/denoiseRuntime.ts')
    + '\nimport * as ort from "./vendor/ort-1.20.1/ort.webgpu.bundle.min.mjs";\n';
  assert.throws(() => assertDecoupling(read('src/ui/voice/voiceRecorder.ts'), bad), /不得静态 import/);
});

console.log(`\nDENOISE: ${pos} passed / ${neg} neg passed`);
