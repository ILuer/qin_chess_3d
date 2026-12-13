// check-followcam.mjs —— 跟随相机「退出后回到场景居中」的判据（P4-CAM-RESTORE）
//
// 背景：退出跟随原本收敛到 controls.minDistance（6.5），而不是进入跟随前的棋盘视角（13.6）
//       ⇒ 走子/取消选中之后镜头停在「贴着棋盘中心的特写」，不是"场景居中"。
// 本脚本用假 camera/controls 跑真实 FollowCamera，逐帧推进，断言退出后的稳态半径。
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'vendor', 'three-r185');
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));

const BOARD_R = 13.6;     // VIEW_PRESETS.red.radius
const BOARD_MIN = 6.5;    // controls.minDistance
const BOARD_MAX = 30;
const FIT_R = 3.0;        // 跟随时的落点自适应半径

function makeRig(THREE) {
  // camera.position 必须是真 Vector3：FollowCamera 会调 .copy()/.normalize()
  const camera = {
    position: new THREE.Vector3(),
    lookAt() {}
  };
  const controls = {
    target: new THREE.Vector3(),
    minDistance: BOARD_MIN,
    maxDistance: BOARD_MAX,
    enabled: true,
    update() {}
  };
  // 初始：棋盘视角，phi=0.64 方向、半径 13.6、target 在棋盘中心
  const phi = 0.64;
  controls.target.set(0, 0.2, 0);
  camera.position.set(0, 0.2 + Math.cos(phi) * BOARD_R, Math.sin(phi) * BOARD_R);
  return { camera, controls };
}

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const len = (v) => Math.hypot(v.x, v.y, v.z);

async function main() {
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'render', 'followCamera.ts')],
    bundle: true, format: 'esm', write: false, platform: 'node', target: 'es2022', logLevel: 'silent',
    plugins: [{ name: 'tv', setup(b) { b.onResolve({ filter: /^three$/ }, () => ({ path: path.join(VENDOR, 'three.module.js') })); } }]
  });
  const tmp = path.join(os.tmpdir(), `followcam-${process.pid}.mjs`);
  fs.writeFileSync(tmp, r.outputFiles[0].text, 'utf8');
  const mod = await import(pathToFileURL(tmp).href);

  const THREE = await import(pathToFileURL(path.join(VENDOR, 'three.module.js')).href);
  const { camera, controls } = makeRig(THREE);
  const fc = mod.createFollowCamera();
  const dt = 1 / 60;
  const errs = [];
  const ok = (name, cond, detail) => {
    console.log((cond ? '  PASS ' : '  FAIL ') + name + (detail ? ' | ' + detail : ''));
    if (!cond) errs.push(name);
  };
  const radius = () => len(sub(camera.position, controls.target));

  // 0) 固定视角若干帧：捕获棋盘距离区间
  for (let i = 0; i < 5; i++) fc.update(dt, camera, controls);
  ok('初始半径保持 13.6', Math.abs(radius() - BOARD_R) < 0.05, 'r=' + radius().toFixed(3));

  // 1) 选中棋子（在 x=2,z=1），跟随半径 3.0
  const piece = {
    userData: { topY: 0.7 },
    getWorldPosition(v) { v.set(2, 0, 1); return v; }
  };
  fc.setTarget(piece, { fitRadius: FIT_R });
  for (let i = 0; i < 240; i++) fc.update(dt, camera, controls);
  const rFollow = radius();
  ok('跟随稳态半径 ≈ 3.0', Math.abs(rFollow - FIT_R) < 0.1, 'r=' + rFollow.toFixed(3));
  ok('跟随 target 落在棋子附近', Math.hypot(controls.target.x - 2, controls.target.z - 1) < 0.3,
    'target=(' + controls.target.x.toFixed(2) + ',' + controls.target.z.toFixed(2) + ')');

  // 2) 退出跟随 —— 关键断言：回到 13.6，不是 6.5
  fc.clearTarget();
  for (let i = 0; i < 600; i++) fc.update(dt, camera, controls);
  const rExit = radius();
  ok('退出后半径回到进入前的 13.6', Math.abs(rExit - BOARD_R) < 0.2, 'r=' + rExit.toFixed(3));
  ok('退出后**不是**停在 controls.minDistance(6.5)', Math.abs(rExit - BOARD_MIN) > 1.0,
    'r=' + rExit.toFixed(3) + ' vs 6.5');
  ok('退出后 target 回到棋盘中心', Math.hypot(controls.target.x, controls.target.z) < 0.05
    && Math.abs(controls.target.y - 0.2) < 0.05,
    'target=(' + controls.target.x.toFixed(3) + ',' + controls.target.y.toFixed(3) + ',' + controls.target.z.toFixed(3) + ')');
  ok('退出后距离区间恢复为棋盘区间', Math.abs(controls.minDistance - BOARD_MIN) < 1e-6,
    'min=' + controls.minDistance);

  fs.unlinkSync(tmp);

  // ── 负样本：把 _homeRadius 抹成 0（= 旧行为：退出退回 _boardMin）──
  // 若这条不产生 6.5，说明上面的「不是 6.5」断言其实恒真、等于没写。
  {
    const rig2 = makeRig(THREE);
    const fc2 = mod.createFollowCamera();
    for (let i = 0; i < 5; i++) fc2.update(dt, rig2.camera, rig2.controls);
    fc2.setTarget({ userData: { topY: 0.7 }, getWorldPosition(v) { v.set(2, 0, 1); return v; } }, { fitRadius: FIT_R });
    for (let i = 0; i < 240; i++) fc2.update(dt, rig2.camera, rig2.controls);
    fc2._homeRadius = 0;              // 模拟修复前：没记住进入前半径
    fc2.clearTarget();
    for (let i = 0; i < 600; i++) fc2.update(dt, rig2.camera, rig2.controls);
    const rOld = len(sub(rig2.camera.position, rig2.controls.target));
    ok('负样本：抹掉 homeRadius 后退回 6.5（证明判据有灵敏度）',
      Math.abs(rOld - BOARD_MIN) < 0.2, 'r=' + rOld.toFixed(3));
  }

  console.log('\n' + (errs.length ? `❌ check-followcam 失败 ${errs.length} 项` : '✓ check-followcam 通过'));
  process.exit(errs.length ? 1 : 0);
}

main();
