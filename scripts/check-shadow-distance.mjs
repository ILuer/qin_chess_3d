/**
 * check-shadow-distance.mjs — P0「默认视野零 caster」修复的可执行守卫（纯 Node）
 *
 * 背景：scene.ts 原把 SHADOW_DIST_ON=7 / OFF=12 当绝对距离，而默认预设 radius=13.6
 * （窄屏 fitted 可达 FIXED_VIEW_FIT.maxR=30）恒 > 12 ⇒ 棋子全部 castShadow=false，
 * 观众看到棋子悬浮、且门禁全绿（因为「无 caster 跳过 shadow pass」本来就是合法分支）。
 *
 * 方法：用 esbuild 把真实 scene.ts bundle 成临时 ESM（three/vendor 重定位，与 check-x12 同法），
 * 实例化**真 SceneSystem 原型**但只喂被测方法所需字段（绕开 WebGL/DOM），实测：
 *   D1/D2 默认视野（桌面 + 窄屏）caster>0；D3 远视角 caster=0；D4 迟滞带不抖；
 *   D5 无 caster 跳过 pass；D6 有 caster 的 30Hz 节流 + busy 立即唤醒；D7 双后端控制面一致；
 *   S1-S8 守卫（B9b + B7a：import shadowScheduler.ts 纯常量/纯函数做行为断言；S3/S5 常量核对）。
 *
 * 负样本（禁止恒真断言）：N1 把阈值打回旧绝对 12 ⇒ D1 的谓词必须翻假；
 *   N2 把阈值改成常开 ⇒ D3 的谓词必须翻假；N3 证明 390×844 fitted>18（单抬绝对 OFF 不够）。
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

// 兼容直接运行（node scripts/check-shadow-distance.mjs）与 run-esbuild 打包后运行
const _HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(_HERE, '..'), process.cwd()].find(
  (p) => fs.existsSync(path.join(p, 'vendor', 'three-r185', 'three.module.js')) &&
         fs.existsSync(path.join(p, 'node_modules', 'esbuild'))
) || path.resolve(_HERE, '..');
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
const VENDOR_DIR = path.join(ROOT, 'vendor', 'three-r185');

const errs = [];
let THREE_LIB;   // 由 main() 从 vendor three.module.js 注入（ESM namespace 不可扩展，故放模块变量）
const ok = (name, cond, detail) => {
  console.log((cond ? '  PASS ' : '  FAIL ') + name + (detail ? ' | ' + detail : ''));
  if (!cond) errs.push(name + (detail ? ' | ' + detail : ''));
};

async function loadModules() {
  const threePlugin = {
    name: 'three-vendor-shadow',
    setup(b) {
      b.onResolve({ filter: /^three$/ }, () => ({ path: path.join(VENDOR_DIR, 'three.module.js') }));
      b.onResolve({ filter: /^three\/addons\// }, (args) => ({
        path: path.join(VENDOR_DIR, args.path.replace(/^three\/addons\//, 'addons/'))
      }));
    }
  };
  const entry = [
    "export { SceneSystem, VIEW_PRESETS, SHADOW_DIST_ON, SHADOW_DIST_OFF,",
    "        SHADOW_ON_REF_FACTOR, SHADOW_OFF_REF_FACTOR, SHADOW_DIST_INTERVAL,",
    "        SHADOW_IDLE_HZ, FIXED_VIEW_FIT, computeFixedViewFitRadius } from './render/scene.ts';",
    "export * as P from './render/shadowScheduler.ts';"
  ].join('\n');
  const r = await esbuild.build({
    stdin: { contents: entry, resolveDir: path.join(ROOT, 'src'), sourcefile: 'shadow-entry.ts', loader: 'ts' },
    bundle: true, format: 'esm', write: false, platform: 'node', target: 'es2022',
    logLevel: 'silent', plugins: [threePlugin]
  });
  const tmp = path.join(os.tmpdir(), `shadow-bundle-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(tmp, r.outputFiles[0].text, 'utf8');
  return import(pathToFileURL(tmp).href);
}

/** 假灯：同时服务 _countShadowCasters / _shadowCastingLights / _markShadowNeedsUpdate */
function fakeLight(castShadow) {
  return { castShadow: !!castShadow, shadow: { autoUpdate: true, needsUpdate: false } };
}

/**
 * 造一个只含被测字段的 SceneSystem 实例（绕过 WebGL/DOM 构造）。
 * camera / controls.target 用真 THREE 对象，故 _fittedRadius / _applyPreset 可真跑。
 */
function bareScene(M, { backend = 'webgl', aspect = 16 / 9, radius = 13.6, phi = 0.64, theta = 0 } = {}) {
  const THREE = THREE_LIB;
  const s = Object.create(M.SceneSystem.prototype);
  s.backend = backend;
  s.disposed = false;
  s.currentView = 'red';
  s.viewAutoFit = true;
  s._viewTween = null;
  s._shake = { t: 0, dur: 0, intensity: 0 };
  s._shakeOffset = new THREE.Vector3();
  s._cameraPush = null;
  s._combatLight = null;
  s._lastDt = 1 / 60;
  s._qualityLocked = true;
  s._qualityCooldown = 0;
  s._fpsWindow = [];
  s.headLight = null;

  s.camera = new THREE.PerspectiveCamera(46, aspect, 0.1, 200);
  s.controls = { target: new THREE.Vector3(0, 0.2, 0), update() {} };
  s._applyPreset({ radius, phi, theta });
  s.camera.updateMatrixWorld(true);

  s.renderer = {
    shadowMap: { enabled: true, autoUpdate: true, needsUpdate: false, type: 1 },
    render() {}
  };
  s.scene = { children: [] };
  const mesh = { isMesh: true, castShadow: true };
  s.piecesGroup = { traverse(cb) { cb(mesh); } };
  s._pieceMesh = mesh;
  s.keyLight = fakeLight(true);
  s.fillLight = fakeLight(false);
  s.headLight = fakeLight(false);
  s.rimLight = fakeLight(false);
  s.underLight = fakeLight(false);
  s.bottomLightR = fakeLight(false);
  s.bottomLightB = fakeLight(false);

  s._shadowDistTimer = 0;
  s._pieceShadowsOn = null;
  s._farView = null;
  s._shadowDistEnabled = true;
  s._interactionBusy = false;
  s._shadowOnDemand = true;
  s._shadowDirty = true;
  s._shadowUpdates = 0;
  s._shadowSkips = 0;
  s._shadowInvalidations = {};
  s._shadowIdleTimer = 0;
  s._shadowSceneBaseline = -1;
  return s;
}

async function main() {
  console.log('=== P0 默认视野阴影守卫（check-shadow-distance）===');
  const M = await loadModules();
  // three 只在 bundle 内部；另载一份 vendor three 供假场景构造真 Vector3/Camera
  THREE_LIB = await import(pathToFileURL(path.join(VENDOR_DIR, 'three.module.js')).href);

  const { VIEW_PRESETS, SHADOW_DIST_ON, SHADOW_DIST_OFF, SHADOW_ON_REF_FACTOR,
          SHADOW_OFF_REF_FACTOR, SHADOW_DIST_INTERVAL, SHADOW_IDLE_HZ,
          FIXED_VIEW_FIT, computeFixedViewFitRadius } = M;

  // ---------- D1 默认桌面视野：caster>0（修复的核心判据） ----------
  const desk = bareScene(M, { radius: VIEW_PRESETS.red.radius });
  const deskTh = desk._shadowDistanceThresholds();
  desk._evaluateDistanceLod();
  ok('D1 默认桌面视野 caster>0（默认 radius ≤ offDist）',
     desk.shadowCasters > 0 && desk._pieceShadowsOn === true && desk._farView === false,
     `r=13.6 on=${deskTh.on.toFixed(2)} off=${deskTh.off.toFixed(2)} casters=${desk.shadowCasters} mesh.castShadow=${desk._pieceMesh.castShadow}`);

  // ---------- D2 默认窄屏视野：fitted 后仍 caster>0 ----------
  const mobile = bareScene(M, { aspect: 390 / 844, radius: VIEW_PRESETS.red.radius });
  mobile._applyFinalPreset(VIEW_PRESETS.red);   // 真·窄屏默认视野：相机拉到 fitted 半径（≈28.8）
  const mobileTh = mobile._shadowDistanceThresholds();
  const fitted = mobile.camera.position.distanceTo(mobile.controls.target);
  mobile._evaluateDistanceLod();
  ok('D2 默认窄屏（390×844）fitted 视野 caster>0',
     mobile.shadowCasters > 0 && mobile._pieceShadowsOn === true,
     `fitted=${fitted.toFixed(2)} on=${mobileTh.on.toFixed(2)} off=${mobileTh.off.toFixed(2)} casters=${mobile.shadowCasters}`);

  // ---------- D3 远视角：按阈值关阴影（ADR 66 无 caster 态仍可达） ----------
  const far = bareScene(M, { radius: 25 });
  const farTh = far._shadowDistanceThresholds();
  far._evaluateDistanceLod();
  ok('D3 桌面远视角（r=25>offDist）caster=0 且 farView=true',
     far.shadowCasters === 0 && far._pieceShadowsOn === false && far._farView === true,
     `on=${farTh.on.toFixed(2)} off=${farTh.off.toFixed(2)} casters=${far.shadowCasters}`);
  const farMobile = bareScene(M, { aspect: 390 / 844, radius: FIXED_VIEW_FIT.maxR });
  farMobile._evaluateDistanceLod();
  ok('D3b 窄屏拉到 maxDistance=30 仍可关闭（offDist 封顶 maxR-0.5）',
     farMobile.shadowCasters === 0, `off=${farMobile._shadowDistanceThresholds().off.toFixed(2)} casters=${farMobile.shadowCasters}`);

  // ---------- D4 迟滞带：中间距离不来回抖 ----------
  {
    const s = bareScene(M, { radius: 25 });
    s._evaluateDistanceLod();                       // off
    const mid = (s._shadowDistanceThresholds().on + s._shadowDistanceThresholds().off) / 2;
    s._applyPreset({ radius: mid, phi: 0.64, theta: 0 });
    s._evaluateDistanceLod();
    ok('D4 迟滞带内保持 off（不抖动回开）', s._pieceShadowsOn === false && s.shadowCasters === 0,
       `mid=${mid.toFixed(2)} casters=${s.shadowCasters}`);
    s._applyPreset({ radius: s._shadowDistanceThresholds().on - 0.1, phi: 0.64, theta: 0 });
    s._evaluateDistanceLod();
    ok('D4b 回到 onDist 内重新开阴影', s._pieceShadowsOn === true && s.shadowCasters > 0,
       `r=${(s._shadowDistanceThresholds().on - 0.1).toFixed(2)} casters=${s.shadowCasters}`);
  }

  // ---------- D4c 从远视角回到默认半径：必须重开（ON 系数 >1 的意义） ----------
  {
    const s = bareScene(M, { radius: 25 });
    s._evaluateDistanceLod();
    const offCasters = s.shadowCasters;
    s._applyPreset({ radius: VIEW_PRESETS.red.radius, phi: 0.64, theta: 0 });   // 等同 R 复位落点
    s._evaluateDistanceLod();
    ok('D4c 远视角→R复位默认半径：caster 从 0 恢复 >0（防 ON<1 迟滞陷阱）',
       offCasters === 0 && s.shadowCasters > 0 && s._pieceShadowsOn === true,
       `off=${offCasters} afterReset=${s.shadowCasters} onDist=${s._shadowDistanceThresholds().on.toFixed(2)}`);
  }

  // ---------- D5 无 caster ⇒ 完全跳过 shadow pass（ADR 66 主收益保留） ----------
  {
    const s = bareScene(M, { radius: 25 });
    s._evaluateDistanceLod();
    s._shadowUpdates = 0; s._shadowSkips = 0; s._shadowDirty = true;
    let marks = 0;
    s._markShadowNeedsUpdate = () => { marks++; };
    s._applyShadowPolicy(1 / 30);
    ok('D5 无 caster：shadow pass 完全跳过（never mark）、skips+1',
       marks === 0 && s.shadowUpdates === 0 && s.shadowSkips === 1,
       `casters=${s.shadowCasters} marks=${marks} updates=${s.shadowUpdates} skips=${s.shadowSkips}`);
  }

  // ---------- D6 有 caster：30Hz 待机节流 + busy 立即唤醒 ----------
  {
    const s = bareScene(M, { radius: 13.6 });
    s._evaluateDistanceLod();
    s._shadowUpdates = 0; s._shadowSkips = 0; s._shadowDirty = true;
    s._shadowIdleTimer = 0; s._shadowSceneBaseline = s.shadowCasters;
    s._applyShadowPolicy(1 / 120);   // 首帧 dirty → 更新
    ok('D6a dirty 首帧立即更新', s.shadowUpdates === 1, `updates=${s.shadowUpdates}`);
    s._applyShadowPolicy(1 / 120);   // 节流内 → 跳过
    ok('D6b 30Hz 节流窗口内跳过', s.shadowUpdates === 1 && s.shadowSkips === 1,
       `updates=${s.shadowUpdates} skips=${s.shadowSkips}`);
    s._applyShadowPolicy(1 / 30);    // idleDue → 更新
    ok('D6c 达到 1/SHADOW_IDLE_HZ 自动唤醒', s.shadowUpdates === 2,
       `hz=${SHADOW_IDLE_HZ} updates=${s.shadowUpdates}`);
    s.invalidateShadow('busy');      // 真实运动立即唤醒
    s._applyShadowPolicy(1 / 120);
    ok('D6d busy invalidate 立即更新（非恒真：前一步已跳过验证过）', s.shadowUpdates === 3,
       `updates=${s.shadowUpdates}`);
  }

  // ---------- D7 双后端：控制面不同但策略计数完全一致 ----------
  {
    const states = [];
    for (const backend of ['webgl', 'webgpu']) {
      const s = bareScene(M, { backend, radius: 13.6 });
      s._evaluateDistanceLod();
      s._shadowDirty = true; s._shadowSceneBaseline = s.shadowCasters;
      s._shadowIdleTimer = 0;
      s._applyShadowPolicy(1 / 120);
      states.push({
        backend,
        updates: s.shadowUpdates, skips: s.shadowSkips, casters: s.shadowCasters,
        gl: { auto: s.renderer.shadowMap.autoUpdate, need: s.renderer.shadowMap.needsUpdate },
        gpu: s.keyLight.shadow.autoUpdate === false && s.keyLight.shadow.needsUpdate === true
      });
    }
    const gl = states[0], gpu = states[1];
    // P4 方案 A：统一 three/webgpu 后 'webgl' 也是 WebGPURenderer(WebGL2 backend) →
    // 两后端都走 per-light 控制面，均不得写 renderer.shadowMap.autoUpdate/needsUpdate（对 WebGPURenderer 无效）
    ok('D7a WebGL(WebGL2 backend) 同走 per-light shadow.needsUpdate（不写 renderer 全局）',
       gl.gpu === true && gl.gl.need !== true, 'perLight=' + gl.gpu + ' rendererNeed=' + gl.gl.need);
    ok('D7b WebGPU 写 per-light shadow.needsUpdate（不碰 renderer 全局）',
       gpu.gpu === true && gpu.gl.need === false, `perLight=${gpu.gpu} rendererNeed=${gpu.gl.need}`);
    ok('D7c 双后端策略计数/ caster 判定一致',
       gl.updates === gpu.updates && gl.skips === gpu.skips && gl.casters === gpu.casters,
       `gl=${gl.updates}/${gl.skips}/${gl.casters} gpu=${gpu.updates}/${gpu.skips}/${gpu.casters}`);
  }

  // ---------- S 守卫：import shadowScheduler.ts 常量/纯函数行为断言（B9b + B7a） ----------
  // 不再读 scene.ts 源码文本；D1-D7b 仍用真 SceneSystem 原型验证薄壳委托等价。
  const P = M.P;
  {
    const t1 = P.shadowDistanceThresholds(10, FIXED_VIEW_FIT.maxR);
    const t2 = P.shadowDistanceThresholds(VIEW_PRESETS.red.radius, FIXED_VIEW_FIT.maxR);
    ok('S1 阈值由 shadowDistanceThresholds 相对 ref 推导（非写死绝对距离）',
       t1.on > P.SHADOW_DIST_ON && t1.off > P.SHADOW_DIST_OFF &&
       t2.on > t1.on && t2.off > t1.off &&
       Math.abs(t2.off / t1.off - VIEW_PRESETS.red.radius / 10) < 0.01 &&
       Math.abs(t2.on - VIEW_PRESETS.red.radius * SHADOW_ON_REF_FACTOR) < 1e-9,
       `ref=10→${t1.on.toFixed(2)}/${t1.off.toFixed(2)} ref=13.6→${t2.on.toFixed(2)}/${t2.off.toFixed(2)}`);
  }
  {
    const th = P.shadowDistanceThresholds(VIEW_PRESETS.red.radius, FIXED_VIEW_FIT.maxR);
    ok('S2 无 dist <= SHADOW_DIST_ON / OFF 硬编码判定（由推导阈值驱动）',
       8 > P.SHADOW_DIST_ON && P.decideShadowLod(8, th, null) === true &&
       12.5 > P.SHADOW_DIST_OFF && P.decideShadowLod(12.5, th, false) === true &&
       P.decideShadowLod(25, th, true) === false,
       `on=${th.on.toFixed(2)} off=${th.off.toFixed(2)} lod(8)=${P.decideShadowLod(8, th, null)} lod(12.5)=${P.decideShadowLod(12.5, th, false)}`);
  }
  ok('S3 ON 系数 >1（默认半径必在重开区）、OFF 系数 > ON 系数（迟滞带存在）',
     SHADOW_ON_REF_FACTOR > 1 && SHADOW_OFF_REF_FACTOR > SHADOW_ON_REF_FACTOR,
     `on×${SHADOW_ON_REF_FACTOR} off×${SHADOW_OFF_REF_FACTOR}`);
  {
    const cap = FIXED_VIEW_FIT.maxR - P.SHADOW_OFF_CAP_MARGIN;
    const tHuge = P.shadowDistanceThresholds(1e6, FIXED_VIEW_FIT.maxR);
    const tMax = P.shadowDistanceThresholds(FIXED_VIEW_FIT.maxR, FIXED_VIEW_FIT.maxR);
    ok('S4 offDist 受 maxR-0.5 封顶（远视角仍有可关闭区间）',
       P.SHADOW_OFF_CAP_MARGIN === 0.5 && tHuge.off === cap && tMax.off === cap &&
       P.decideShadowLod(FIXED_VIEW_FIT.maxR, tMax, true) === false,
       `cap=${cap} hugeOff=${tHuge.off} maxOff=${tMax.off}`);
  }
  ok('S5 节流常量未漂移（0.25s / 30Hz）',
     SHADOW_DIST_INTERVAL === 0.25 && SHADOW_IDLE_HZ === 30,
     `interval=${SHADOW_DIST_INTERVAL} hz=${SHADOW_IDLE_HZ}`);
  {
    const a = P.planShadowUpdate({ casters: 0, dirty: true, idleTimer: 1, dt: 1 / 30 });
    const b = P.planShadowUpdate({ casters: 0, dirty: false, idleTimer: 0, dt: 10 });
    ok('S6 无 caster 跳过分支保留（planShadowUpdate 必拒更新）',
       a.action === 'skip-no-casters' && a.nextIdleTimer === 1 &&
       b.action === 'skip-no-casters' && b.nextIdleTimer === 0,
       `dirty→${a.action} idle→${b.action}`);
  }
  ok('S7 后端分支保留（P4-A 统一引擎后两后端均 per-light；WebGPU 阴影仍禁）',
     P.initShadowAutoUpdatePolicy('webgpu', true) === 'disable-webgpu' &&
     P.initShadowAutoUpdatePolicy('webgl', true) === 'freeze-webgl' &&
     P.initShadowAutoUpdatePolicy('webgl', false) === 'keep-default' &&
     P.markShadowNeedsUpdatePolicy('webgpu') === 'per-light' &&
     // P4 方案 A：WebGL 也由 WebGPURenderer(WebGL2 backend) 渲染 → 两后端同走 per-light 控制面
     P.markShadowNeedsUpdatePolicy('webgl') === 'per-light' &&
     P.shouldAllowShadowEnable(true, 'webgpu', false) === false &&
     P.shouldAllowShadowEnable(true, 'webgl', true) === false &&
     P.shouldAllowShadowEnable(true, 'webgl', false) === true &&
     P.shadowRecoveryPolicy() === 'disable-webgpu',
     `webgpu=${P.initShadowAutoUpdatePolicy('webgpu', true)}/${P.markShadowNeedsUpdatePolicy('webgpu')} webgl=${P.initShadowAutoUpdatePolicy('webgl', true)}/${P.markShadowNeedsUpdatePolicy('webgl')}`);
  // 复核 P2-1：0.25s 节流窗口在 boot 首帧未到点 ⇒ 需由 boot 策略立刻评估一次 LOD
  ok('S8 构造末尾首帧即评估 LOD（无 boot 250ms 无投影窗口）',
     P.shouldEvaluateLodAtBoot() === true &&
     !P.isDistanceLodDue(0) && !P.isDistanceLodDue(P.SHADOW_DIST_INTERVAL - 0.001) &&
     P.isDistanceLodDue(P.SHADOW_DIST_INTERVAL),
     `boot=${P.shouldEvaluateLodAtBoot()} due(0)=${P.isDistanceLodDue(0)} due(0.25)=${P.isDistanceLodDue(0.25)}`);

  // ---------- 负样本：证明 D1/D3 判据有灵敏度，不是恒真 ----------
  {
    // N1 把阈值打回旧绝对 OFF=12 ⇒ 默认视野 caster 必须变 0（D1 谓词翻假）
    const s = bareScene(M, { radius: 13.6 });
    s._shadowDistanceThresholds = () => ({ on: SHADOW_DIST_ON, off: SHADOW_DIST_OFF });
    s._evaluateDistanceLod();
    ok('N1 负样本：旧绝对 OFF=12 下默认视野 caster=0（证明 D1 非恒真）',
       s.shadowCasters === 0, `casters=${s.shadowCasters}`);
  }
  {
    // N2 改成常开 ⇒ 远视角 caster 必须变 1（D3 谓词翻假）
    const s = bareScene(M, { radius: 25 });
    s._shadowDistanceThresholds = () => ({ on: SHADOW_DIST_ON, off: 1e9 });
    s._evaluateDistanceLod();
    ok('N2 负样本：常开阈值下远视角 caster>0（证明 D3 非恒真）',
       s.shadowCasters > 0, `casters=${s.shadowCasters}`);
  }
  {
    // N4 把 ON 系数退回 0.75 ⇒ 远视角回默认半径落在迟滞带，caster 仍为 0（D4c 谓词翻假）
    const s = bareScene(M, { radius: 40 });   // 先越过伪造的 OFF=31.25，确保进入「关」态
    s._shadowDistanceThresholds = () => ({ on: VIEW_PRESETS.red.radius * 0.75, off: 25 * 1.25 });
    s._evaluateDistanceLod();
    s._applyPreset({ radius: VIEW_PRESETS.red.radius, phi: 0.64, theta: 0 });
    s._evaluateDistanceLod();
    ok('N4 负样本：ON 系数 0.75 时 R 复位后仍 caster=0（证明 D4c 非恒真）',
       s.shadowCasters === 0, `casters=${s.shadowCasters}`);
  }
  {
    // N3 390×844 的实际 fitted 半径 > 18 ⇒ 单抬绝对 OFF 到 18 不足以修复移动端
    const dir = new THREE_LIB.Vector3(0, Math.cos(0.64), Math.sin(0.64)).normalize();
    const fittedN3 = computeFixedViewFitRadius({
      fov: 46, aspect: 390 / 844, dir,
      target: new THREE_LIB.Vector3(0, 0.2, 0), baseRadius: VIEW_PRESETS.red.radius
    });
    ok('N3 负样本：390×844 fitted>18（证明绝对阈值方案不够，必须相对 ref）',
       fittedN3 > 18, `fitted=${fittedN3.toFixed(2)}`);
  }

  {
    // N5 注入式负样本（新纯策略）：offDist 封顶被绕过 ⇒ D3b「maxDistance=30 仍可关」谓词翻假
    const uncapped = (ref) => {
      const th = P.shadowDistanceThresholds(ref, FIXED_VIEW_FIT.maxR);
      return { on: th.on, off: Math.max(P.SHADOW_DIST_OFF, ref * P.SHADOW_OFF_REF_FACTOR) };
    };
    const bad = uncapped(FIXED_VIEW_FIT.maxR);
    const s = bareScene(M, { aspect: 390 / 844, radius: FIXED_VIEW_FIT.maxR });
    s._shadowDistanceThresholds = () => bad;
    s._evaluateDistanceLod();
    ok('N5 注入负样本：offDist 封顶被绕过时 maxDistance=30 仍 caster>0（证明 D3b/S4 非恒真）',
       bad.off > FIXED_VIEW_FIT.maxR - 0.5 && s.shadowCasters > 0 &&
       P.decideShadowLod(FIXED_VIEW_FIT.maxR, bad, true) === true,
       `badOff=${bad.off.toFixed(2)} casters=${s.shadowCasters}`);
  }
  {
    // N6 注入式负样本（新纯策略）：无 caster 仍更新 ⇒ D5「marks=0, updates=0, skips=1」谓词翻假
    const applyPlan = (planFn, s, dt) => {
      const plan = planFn({ casters: s._countShadowCasters(), dirty: s._shadowDirty,
                            idleTimer: s._shadowIdleTimer, dt });
      s._shadowIdleTimer = plan.nextIdleTimer;
      let marks = 0;
      if (plan.action === 'skip-no-casters') { s._shadowDirty = false; return { marks, skips: 1 }; }
      if (plan.action === 'update') { marks++; s._shadowDirty = false; return { marks, skips: 0 }; }
      return { marks, skips: 1 };
    };
    const sReal = bareScene(M, { radius: 25 });
    sReal._evaluateDistanceLod();
    sReal._shadowDirty = true;
    const sBad = bareScene(M, { radius: 25 });
    sBad._evaluateDistanceLod();
    sBad._shadowDirty = true;
    const badPlan = (input) => ({ action: 'update', idleDue: true, nextIdleTimer: 0 });
    const realOut = applyPlan(P.planShadowUpdate, sReal, 1 / 30);
    const badOut = applyPlan(badPlan, sBad, 1 / 30);
    ok('N6 注入负样本：无 caster 仍更新时 D5 谓词翻假（证明 S6/D5 非恒真）',
       realOut.marks === 0 && realOut.skips === 1 && badOut.marks === 1 && badOut.skips === 0,
       `real=${realOut.marks}/${realOut.skips} injected=${badOut.marks}/${badOut.skips}`);
  }

  console.log(errs.length ? `\nRESULT: FAIL (${errs.length})` : '\nRESULT: ALL PASS');
  if (errs.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error('check-shadow-distance 运行异常:', e);
  process.exitCode = 1;
});
