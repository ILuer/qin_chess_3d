/**
 * check-mode-transition.mjs —— 象棋→陷棋三段式转场门禁
 *
 * 时序：① 棋子退场（普通高飞随机错峰淡出，不缩小 / 终局破败就地部件级崩解，绝不先复位）→
 *      ② 棋盘四边两段 180° 覆盖折叠（长边先向内覆盖、短边后向内覆盖；象棋棋盘背面即
 *         陷棋盘面，折起即显露，不收入地下、不突然换盘）→
 *      ③ 空棋盘上 32 枚井盖（含井口环）随机错峰、细腻顺滑盖落。
 * 正负样本复用同一判据函数，负样本必须触发对应拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SRC = {
  trans: read('src/render/modeTransition.ts'),
  fold: read('src/render/boardFold.ts'),
  batch: read('src/render/flipSiloBatch.ts'),
  rt: read('src/flipRuntime.ts'),
  main: read('src/main.ts'),
  pose: read('src/render/piecePose.ts'),
  rout: read('src/render/combat/routSequence.ts'),
  boardMesh: read('src/render/boardMesh.ts'),
  flipMesh: read('src/render/flipBoardMesh.ts')
};

let pos = 0, neg = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { fail++; console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); }
}
function okNegative(name, fn) {
  try { fn(); fail++; console.error('  ❌ ' + name + '（负样本未触发拒绝）'); }
  catch { neg++; console.log('  ✅ [负] ' + name); }
}

const assertLaunchExit = t => {
  assert.ok(t.includes('launchHeight: 3.2'), '起飞高度须足够高（3.2wu）');
  assert.ok(t.includes('const delay = Math.random() *'), '起飞顺序须随机错峰');
  assert.ok(t.includes('mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t')
    && t.includes('cloneMaterialsForFade(mesh)') && t.includes('setTreeOpacity(mesh, fade)'),
    '普通态须原地高飞 + 材质淡出');
  const launch = t.slice(t.indexOf('// 普通态：原地高飞'), t.indexOf('export function playSiloRowsDrop'));
  assert.ok(!/mesh\.scale\b/.test(launch), '普通态起飞禁止缩小棋子');
};
const assertBatteredCollapse = (t, main, rout, rt) => {
  assert.ok(t.includes('function collapseBatteredPiece('), '终局须有就地崩解函数');
  assert.ok(!t.includes('dissolvePiece'), '终局不得复用整体缩小淡出的 dissolvePiece');
  assert.ok(t.includes('const start = new Map<any,'), '崩解须以当前破败姿态为起点，绝不复位');
  assert.ok(t.includes('for (const [b, s] of start)') && t.includes('sub.crown')
    && t.includes('sub.banner') && t.includes('sub.seat'), '崩解须逐骨部件级散架');
  assert.ok(main.includes('routSequence.releaseWorldTime()')
    && rout.includes('releaseWorldTime(): void'), '终局须交还世界时间但保留破败姿态');
  assert.ok(main.includes('if (opts?.keepRoutPose) routSequence.releaseWorldTime();')
    && !main.includes('if (opts?.keepRoutPose && routSequence.active)'),
    '终局无论演出中还是已播完（completed/hold），都不许 abort 复位');
  assert.ok(rout.includes('releaseWorldTime(): void {\n    if (!this.plan) return;'),
    'releaseWorldTime 须在 completed=true 时也能保住 hold 姿态');
  assert.ok(rout.includes('this.active || this.completed || this.released'), 'released 须保住 hold');
  assert.ok(rt.indexOf('if (isEndgame) this.hooks.clearXiangqiVisualCache();') < rt.indexOf("resetSharedStage('mode-switch'"),
    '终局离场前须摘主入口 pieceMeshes，防 idle 在崩解前覆写残破骨骼');
};
const assertTrueFold = (f, rt, main, bm, fm) => {
  assert.ok(bm.includes('export const XIANGQI_TOP_W = TOP_W;') && bm.includes('export const XIANGQI_TOP_TH = TOP_TH;')
    && fm.includes('export const FLIP_TOP_W = TOP_W;')
    && f.includes('CONTRACT_HALF_W = FLIP_TOP_W / 2') && f.includes('CONTRACT_HALF_D = FLIP_TOP_D / 2'),
    '收缩目标尺寸须与陷棋台面尺寸同源（4.70×8.70）');
  assert.ok(/foldAngle:\s*Math\.PI\s*,/.test(f)
    && f.includes('hingeY: -XIANGQI_TOP_TH / 2')
    && f.includes('longFoldDuration') && f.includes('shortFoldDuration')
    && !f.includes('sink:') && !f.includes('-p.sink * t'),
    '须 180° 平铺覆盖折叠（铰链在板厚中面），禁止 90° 竖起或收入地下');
  assert.ok(f.includes("name: 'left',") && f.includes("name: 'right',")
    && f.includes("name: 'near',") && f.includes("name: 'far',")
    && f.includes("center.name = 'foldCenter'")
    && f.includes("stage: 'long'") && f.includes("stage: 'short'")
    && f.includes('proxy, panels: proxy.longPanels, duration: FOLD_TIMING.longFoldDuration,')
    && f.includes('proxy, panels: proxy.shortPanels, duration: FOLD_TIMING.shortFoldDuration,')
    && f.includes('proxy.center.visible = false;') && f.includes('proxy.center.visible = true;'),
    '须先长边后短边两段覆盖，四片折页加中央核心，覆盖后藏起象棋核心防线框穿出背面');
  assert.ok(f.includes('createFlipBoard()') && f.includes('backRects')
    && f.includes('const backMatrices: Record<string, any> = {')
    && f.includes('makeRotationZ(Math.PI)')
    && f.includes('makeRotationX(Math.PI)') && f.includes('_flipback'),
    '象棋棋盘背面即陷棋盘面：须由 createFlipBoard 几何经逆折叠刚体映射铺到各折页背面');
  assert.ok(f.includes('frameRiseDepth: 0.55') && f.includes('frameRail_left') && f.includes('frameRail_right')
    && f.includes('setFrameRise(t: number)') && f.includes('animateFrameRise(proxy, 0, 1)')
    && f.includes('animateFrameRise(proxy, 1, 0)'),
    '陷棋红色长边须自板下平滑升起/沉回，禁止换盘瞬间突现');
  assert.ok(rt.includes('playBoardContractTransition({') && rt.includes('playBoardExpandTransition({')
    && rt.includes('onMidpoint: () => swapAtMidpoint([oldBoard], true, true)')
    && !rt.includes('playBoardFlip({'),
    '象棋→陷棋须走两阶段覆盖折叠，逆向须走反向展开，禁用整块 90° 翻转');
  assert.ok(main.includes("tw.tag === 'board-fold'"), '折叠补间须在转场中复位保留');
};
const assertRandomSiloDrop = t => {
  assert.ok(t.includes('siloDropSpread: 0.68') && t.includes('siloDropJitter: 0.015')
    && t.includes('Fisher–Yates') && t.includes('Math.floor(Math.random() * (i + 1))')
    && t.includes('cells.forEach((cell, order)'),
    '32 枚井盖须洗牌随机错峰落下');
  assert.ok(!t.includes('siloRowDelay') && !t.includes('siloColDelay')
    && t.includes('Easing.easeOutCubic') && t.includes('siloDropHeight * (1 - t)'),
    '落盖须细腻平滑，禁止按 rank/file 固定排队');
};
const assertGlyphYaw = b => {
  const dynStart = b.indexOf('for (const k of DYNAMIC_KEYS)');
  const dyn = b.slice(dynStart, b.indexOf('for (const k of ALL_KEYS)', dynStart));
  assert.ok(b.includes('const _qId = new THREE.Quaternion()')
    && !dyn.includes('_q.identity()')
    && dyn.includes('_mLocal.compose(_tLocal, _qId,')
    && dyn.includes('_m.compose(_t, _q, _s.set(1, 1, 1))'),
    '井盖（含「秦风陷棋」文字）须绕 Y 随视角旋转，局部矩阵不得清掉 yaw 四元数');
  assert.ok(b.includes('_q.setFromAxisAngle(_yAxis, st.yaw)')
    && b.includes('const yaw = Math.atan2(dx, dz)')
    && b.includes('st.yaw = yaw;'), '井盖 yaw 须按相机方位逐格更新');
};
const assertEmptyBoardSilo = b => {
  assert.ok(b.includes('dropHidden: boolean;') && b.includes('setDropAll(y: number)')
    && b.includes('dropHidden = true;  // 全部待落 ⇒ 空棋盘')
    && b.includes('show = !st.dropHidden'), '折叠完成后须全格隐藏为空棋盘');
  assert.ok(b.includes('dropY: number;')
    && b.includes('for (const k of STATIC_KEYS)') && b.includes('_t.y += st.dropY;')
    && !b.includes("if (k === 'pressed') _t.y += st.dropY;")
    && b.includes('setDrop(file: number, rank: number, y: number)')
    && b.includes('slots[i]!.dropHidden = false;'), '落位须整座井（含井口环）从高处一同显现并下落');
};
const assertSequence = rt => {
  assert.ok(rt.indexOf('const exitPieces =') < rt.indexOf("resetSharedStage('mode-switch'"),
    '离场棋子须在共享舞台复位前捕获');
  assert.ok(rt.includes('keepRoutPose: isEndgame'));
  assert.ok(rt.includes('playPieceExit(exitPieces, isEndgame, startFold)'),
    '阶段①棋子退场完成后才进入阶段②折叠');
  assert.ok(rt.includes('onComplete: () => playSiloRowsDrop(this.siloBatch, finishTransition)'),
    '阶段②折叠完成后才进入阶段③井盖盖落');
  assert.ok(rt.indexOf('this.hooks.abortRout?.();') > rt.indexOf('const swapAtMidpoint'),
    '溃散演出回滚须延到换盘中点（退场棋子已摘下）');
};
const all = (o = {}) => ({ ...SRC, ...o });

console.log('── 象棋→陷棋三段式转场门禁 ──');

ok('普通态原地高飞 + 随机错峰 + 材质淡出（不缩小）', () => assertLaunchExit(SRC.trans));
ok('终局残存破败棋子直接就地崩解（不复位/不缩小/不滑出）', () =>
  assertBatteredCollapse(SRC.trans, SRC.main, SRC.rout, SRC.rt));
ok('先长边后短边两段 180° 覆盖折叠，背面即陷棋盘面', () =>
  assertTrueFold(SRC.fold, SRC.rt, SRC.main, SRC.boardMesh, SRC.flipMesh));
ok('空棋盘上 32 枚井盖随机错峰细腻落盖（含井口环同落）', () => {
  assertRandomSiloDrop(SRC.trans);
  assertEmptyBoardSilo(SRC.batch);
});
ok('井盖整盖（含文字）随视角旋转，yaw 不被局部矩阵清掉', () => assertGlyphYaw(SRC.batch));
ok('三段严格串行且终局回滚延后', () => assertSequence(SRC.rt));

okNegative('负样本：普通态起飞缩小棋子必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t;',
    'mesh.position.y = baseY + 3 * t; mesh.scale.multiplyScalar(0.9);') });
  assertLaunchExit(s.trans);
});

okNegative('负样本：终局退回 dissolvePiece 整体缩小消失必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('function collapseBatteredPiece(', 'function collapseUnused(')
    .replace('collapseBatteredPiece(mesh, delay, done);', 'animator.dissolvePiece(mesh, { knockDist: 0 });') });
  assertBatteredCollapse(s.trans, s.main, s.rout, s.rt);
});

okNegative('负样本：终局演出已播完时 abort 复位必须被拒', () => {
  const s = all({ main: SRC.main.replace('if (opts?.keepRoutPose) routSequence.releaseWorldTime();',
    'if (opts?.keepRoutPose && routSequence.active) routSequence.releaseWorldTime();') });
  assertBatteredCollapse(s.trans, s.main, s.rout, s.rt);
});

okNegative('负样本：棋盘退回 90° 折起收入地下必须被拒', () => {
  const s = all({ fold: SRC.fold.replace('foldAngle: Math.PI,', 'foldAngle: Math.PI / 2,') });
  assertTrueFold(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：棋盘退回整块 90° 翻转必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('playBoardContractTransition({', 'playBoardFlip({') });
  assertTrueFold(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：背面不是陷棋盘面（无逆折叠映射）必须被拒', () => {
  const s = all({ fold: SRC.fold.replace('const backMatrices: Record<string, any> = {',
    'const backMatrices: any = {}; const _unused = {') });
  assertTrueFold(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：短边先折或长边缺失必须被拒', () => {
  const s = all({ fold: SRC.fold.replace('proxy.longPanels, duration: FOLD_TIMING.longFoldDuration,',
    'proxy.shortPanels, duration: FOLD_TIMING.longFoldDuration,') });
  assertTrueFold(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：覆盖后未藏起象棋核心（线框穿出背面）必须被拒', () => {
  const s = all({ fold: SRC.fold.replaceAll('proxy.center.visible = false;', 'proxy.center.visible = true;') });
  assertTrueFold(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：红色长边无地下升起（换盘突现）必须被拒', () => {
  const s = all({ fold: SRC.fold.replace('animateFrameRise(proxy, 0, 1);', '') });
  assertTrueFold(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：井盖退回逐排固定波浪必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('cells.forEach((cell, order) => {',
    'for (let order = 0; order < total; order++) { const cell = order;') });
  assertRandomSiloDrop(s.trans);
});

okNegative('负样本：井盖环预先出现（空棋盘失效）必须被拒', () => {
  const s = all({ batch: SRC.batch.replace('dropHidden = true;  // 全部待落 ⇒ 空棋盘', 'dropHidden = false;') });
  assertEmptyBoardSilo(s.batch);
});

okNegative('负样本：井口环先于盖板贴盘必须被拒', () => {
  const s = all({ batch: SRC.batch.replace('      _t.y += st.dropY;', "      if (k === 'pressed') _t.y += st.dropY;") });
  assertEmptyBoardSilo(s.batch);
});

okNegative('负样本：局部矩阵复用 _q.identity() 清掉文字 yaw 必须被拒', () => {
  const s = all({ batch: SRC.batch.replace('_mLocal.compose(_tLocal, _qId,', '_mLocal.compose(_tLocal, _q.identity(),') });
  assertGlyphYaw(s.batch);
});

console.log(`── 三段转场门禁：正 ${pos} / 负 ${neg} ──`);
if (fail) process.exitCode = 1;
