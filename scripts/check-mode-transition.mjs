/**
 * check-mode-transition.mjs —— 象棋→陷棋三段式转场门禁
 *
 * 时序：① 棋子退场（普通高飞随机错峰淡出，不缩小 / 终局破败就地部件级崩解，绝不先复位）→
 *      ② 棋盘整体收缩 / 延伸（9.70×10.70 → 4.70×8.70），盘面格子/纹样渐隐渐显，
 *         红边随整体缩放自然过渡 →
 *      ③ 空棋盘上 32 枚井盖（含井口环）随机错峰、细腻顺滑盖落。
 * A2-1 陷棋→象棋：阶段②延伸首帧即接棒阶段③棋子回落（零空盘前置等待、零入场前置延迟），
 * 二者重叠并行且都落定后共用 finishTransition 收尾。
 * 正负样本复用同一判据函数，负样本必须触发对应拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODE_TRANSITION } from '../src/render/transitionTiming.ts';
import { shuffleCells, siloDropDelay } from '../src/render/transitionRandom.ts';
// 阶段 2 / T-23：溃散终局单次结算行为断言（取代 main.ts 字面量扫描）
import { playRoutEndOnStage } from '../src/core/flip/runtimeHooks.ts';
// A2-2 / D2=A：跳过快进器纯策略行为断言（与完整播逐项对比终态）
import { finishTaggedTweens } from '../src/core/flip/transitionSkipPolicy.ts';

const TRANSITION_TAG = 'mode-transition';
const FOLD_TAG = 'board-fold';

const ROOT = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
/** A4：flipRuntime 舞台/界面调用改经构造期注入（this.stage./this.ui.）；文本锚点门禁按注入前形态归一比对 */
const normalizeRtDeps = (src) => String(src).replace(/this\.stage\./g, '').replace(/this\.ui\./g, '');
const SRC = {
  trans: read('src/render/modeTransition.ts'),
  fold: read('src/render/boardFold.ts'),
  batch: read('src/render/flipSiloBatch.ts'),
  rt: normalizeRtDeps(read('src/flipRuntime.ts')),
  main: read('src/main.ts'),
  pose: read('src/render/piecePose.ts'),
  rout: read('src/render/combat/routSequence.ts'),
  boardMesh: read('src/render/boardMesh.ts'),
  flipMesh: read('src/render/flipBoardMesh.ts'),
  stage: read('src/render/stageReset.ts'),
  skipUi: read('src/ui/transitionSkip.ts'),
  skipPolicy: read('src/core/flip/transitionSkipPolicy.ts'),
  // 首屏样式已外置 styles/critical.css（零 unsafe-inline 收敛）；CSS 断言同时覆盖外置样式
  html: read('src/index.template.html') + '\n' + read('styles/critical.css') + '\n' + read('styles/main.css')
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

/** 判据口径变更（G-08 / T-19）：起飞与落盖时序常量 → 导出行为断言；几何/材质/编排保留窄锚点 */
const assertLaunchExit = (t, cfg = MODE_TRANSITION) => {
  assert.equal(cfg.launchHeight, 3.2, '起飞高度须足够高（3.2wu）');
  assert.ok(cfg.launchDelayMax > 0, '起飞顺序须随机错峰');
  assert.ok(t.includes('mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t')
    && t.includes('cloneMaterialsForFade(mesh)') && t.includes('setTreeOpacity(mesh, fade)'),
    '普通态须原地高飞 + 材质淡出');
  const launch = t.slice(t.indexOf('// 普通态：原地高飞'), t.indexOf('export function playSiloRowsDrop'));
  assert.ok(!/mesh\.scale\b/.test(launch), '普通态起飞禁止缩小棋子');
};
const assertBatteredCollapse = (t, main, rout, rt, stage = SRC.stage) => {
  assert.ok(t.includes('function collapseBatteredPiece('), '终局须有就地崩解函数');
  assert.ok(!t.includes('dissolvePiece'), '终局不得复用整体缩小淡出的 dissolvePiece');
  assert.ok(t.includes('const start = new Map<any,'), '崩解须以当前破败姿态为起点，绝不复位');
  assert.ok(t.includes('for (const [b, s] of start)') && t.includes('sub.crown')
    && t.includes('sub.banner') && t.includes('sub.seat'), '崩解须逐骨部件级散架');
  assert.ok(stage.includes('rout.releaseWorldTime()')
    && rout.includes('releaseWorldTime(): void'), '终局须交还世界时间但保留破败姿态');
  assert.ok(stage.includes('if (opts?.keepRoutPose) rout.releaseWorldTime();')
    && !stage.includes('&& rout.active'),
    '终局无论演出中还是已播完（completed/hold），都不许 abort 复位');
  assert.ok(rout.includes('releaseWorldTime(): void {\n    if (!this.plan) return;'),
    'releaseWorldTime 须在 completed=true 时也能保住 hold 姿态');
  assert.ok(rout.includes('this.active || this.completed || this.released'), 'released 须保住 hold');
  assert.ok(rt.indexOf('if (isEndgame) this.hooks.clearXiangqiVisualCache();') < rt.indexOf("resetSharedStage('mode-switch'"),
    '终局离场前须摘主入口 pieceMeshes，防 idle 在崩解前覆写残破骨骼');
};
/** AN-15：转场就地崩解与终局溃散两套实现共存且职责分离（不得合并/删除） */
const assertTwoCollapseSystems = (t, rout, rt, main, stage) => {
  assert.ok(t.includes('function collapseBatteredPiece(')
    && t.includes('collapseBatteredPiece(mesh, delay, done);')
    && t.includes('职责边界（AN-15）：仅用于切玩法转场'),
    '转场崩解须保留且标注「切玩法转场就地崩解」职责边界');
  assert.ok(rout.includes('export class RoutSequence')
    && rout.includes('职责边界（AN-15）：仅负责本局分出胜负后的终局溃散')
    && rout.includes('this.active || this.completed || this.released'),
    '终局溃散须保留且标注「对局终局溃散」职责边界并保住 hold 姿态');
  assert.ok(rt.includes('this.hooks.playRoutEnd(') && main.includes('routSequence = new RoutSequence('),
    '对局终局须实际接入 RoutSequence，不得只留转场崩解');
  assert.ok(stage.includes('if (opts?.keepRoutPose) rout.releaseWorldTime();'),
    'A2-1 keepRoutPose 守卫须保住终局破败姿态（D-Z1）');
};
const assertTrueContract = (f, rt, main, bm, fm) => {
  assert.ok(bm.includes('export const XIANGQI_TOP_W = TOP_W;')
    && fm.includes('export const FLIP_TOP_W = TOP_W;')
    && f.includes('SHRINK_SX = FLIP_TOP_W / XIANGQI_TOP_W')
    && f.includes('SHRINK_SZ = FLIP_TOP_D / XIANGQI_TOP_D'),
    '收缩比例须由两种台面尺寸同源推导（9.70×10.70 → 4.70×8.70）');
  assert.ok(f.includes('shrinkDuration: 0.82') && f.includes('extendDuration: 0.82')
    && f.includes('const sx = 1 + (SHRINK_SX - 1) * t, sz = 1 + (SHRINK_SZ - 1) * t;')
    && f.includes('oldBoard.scale.set(sx, 1, sz)')
    && f.includes('const sx = SHRINK_SX + (1 - SHRINK_SX) * t, sz = SHRINK_SZ + (1 - SHRINK_SZ) * t;')
    && f.includes('newBoard.scale.set(sx, 1, sz)')
    && f.includes('newBoard.scale.set(1, 1, 1)'),
    '象棋→陷棋须整体收缩、陷棋→象棋须向外延伸，并复原全尺寸');
  assert.ok(f.includes('createFrameProxy') && f.includes('FRAME_XQ') && f.includes('FRAME_FLIP')
    && f.includes('lerpFrame(t)') && f.includes('frame.set(...lerpFrame(t))')
    && f.includes('hideFrame(oldBoard)') && f.includes('restoreVisible(hiddenFrame)')
    && !f.includes('frameRail') && !f.includes('makeRotationZ') && !f.includes('sliceGeometryByRect'),
    '红边须由常驻不透明代理连续形变，绝不收缩消失或突现');
  assert.ok(f.includes('function setFade(meshes: any[], v: number)')
    && f.includes('createFlipGridOverlay') && f.includes('setFade(xqGrid, 1 - t)')
    && f.includes('setFade(flipGrid.meshes, t)') && f.includes('setFade(newGrid, t)')
    && f.includes('setFade(flipGrid.meshes, 1 - t)')
    && f.includes('flipGrid.root.scale.set(sx / SHRINK_SX, 1, sz / SHRINK_SZ)')
    && !f.includes('gridFadeDuration'),
    '双盘格子须与收缩/延伸进度严格同步交叉渐变，不得另起淡入淡出阶段');
  assert.ok(rt.includes('playBoardContractTransition({') && rt.includes('playBoardExpandTransition({')
    && rt.includes('onMidpoint: () => swapAtMidpoint([oldBoard], true, true)')
    && !rt.includes('playBoardFlip({'),
    '象棋→陷棋须走收缩，逆向须走延伸，禁用整块 90° 翻转');
  assert.ok(SRC.stage.includes("'board-fold'"), '收缩/延伸补间须在转场中复位保留');
};
const assertRandomSiloDrop = (t, impl = { shuffleCells, siloDropDelay }, cfg = MODE_TRANSITION) => {
  assert.equal(cfg.siloDropSpread, 0.68, '32 枚井盖随机错峰总窗须冻结');
  assert.equal(cfg.siloDropJitter, 0.015, '错峰抖动须冻结');
  const mkRng = seed => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const cells = Array.from({ length: 32 }, (_, i) => i);
  const a = impl.shuffleCells(cells, mkRng(7));
  const b = impl.shuffleCells(cells, mkRng(7));
  const c = impl.shuffleCells(cells, mkRng(99));
  assert.deepEqual(a.slice().sort((x, y) => x - y), cells, '32 格洗牌不得丢格/重复');
  assert.deepEqual(a, b, '同种子洗牌须复现');
  assert.notDeepEqual(a, c, '不同种子洗牌须分叉（禁止固定排队）');
  const delays = Array.from({ length: 32 }, (_, i) => impl.siloDropDelay(i, 32, cfg.siloDropSpread, cfg.siloDropJitter, mkRng(1)));
  assert.ok(delays.every(d => d >= 0), '延迟须非负');
  assert.ok(delays[31] > delays[0] + 0.5, '错峰总窗须覆盖 spread');
  assert.ok(t.includes('Fisher–Yates') && t.includes('shuffleCells(') && t.includes('siloDropDelay('),
    '落盖须走可注入 rng 的洗牌与错峰函数');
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
    && b.includes('show = !st.dropHidden'), '收缩完成后须全格隐藏为空棋盘');
  assert.ok(b.includes('dropY: number;')
    && b.includes('for (const k of STATIC_KEYS)') && b.includes('_t.y += st.dropY;')
    && !b.includes("if (k === 'pressed') _t.y += st.dropY;")
    && b.includes('setDrop(file: number, rank: number, y: number)')
    && b.includes('slots[i]!.dropHidden = false;'), '落位须整座井（含井口环）从高处一同显现并下落');
};
const assertFlipReveal = (rt, b) => {
  assert.ok(b.includes('st.wellScale = Math.max(0.00001, 1 - t);')
    && b.includes('st.wellScale = 0.00001;'),
    '翻盖过程中井口环/井底须与盖瓣同步收没，整座井（含井盖环）彻底消失');
  assert.ok(rt.includes('let pending = 2;') && rt.includes('duration: 0.42, lock: true, easing: Easing.easeOutCubic')
    && rt.includes('mesh.position.y = -0.55 * (1 - t);')
    && rt.includes('if (silo) silo.open(done);')
    && rt.indexOf('animator.add({\n      duration: 0.42') < rt.indexOf('if (silo) silo.open(done);'),
    '井盖自中缝分开与棋子升起须同帧并行，棋子升起过程中井盖完整掀开');
};
const assertSequence = rt => {
  assert.ok(rt.indexOf('const exitPieces =') < rt.indexOf("resetSharedStage('mode-switch'"),
    '离场棋子须在共享舞台复位前捕获');
  assert.ok(rt.includes('keepRoutPose: isEndgame'));
  assert.ok(rt.includes('playPieceExit(exitPieces, isEndgame, startFold)'),
    '阶段①棋子退场完成后才进入阶段②收缩');
  assert.ok(rt.includes('onComplete: () => playSiloRowsDrop(this.siloBatch, finishTransition)'),
    '阶段②收缩完成后才进入阶段③井盖盖落');
  assert.ok(rt.includes('playFlipExit(this.siloBatch, closedCells, exitPieces, isEndgame, startFold)')
    && rt.includes('playBoardExpandTransition({')
    && !rt.includes('onComplete: () => playPieceEnter(sceneSys.piecesGroup.children.slice(), finishTransition)'),
    '陷棋→象棋须按当下棋子/井盖状态退场、再延伸，且不得等延伸完全结束才起落棋子');
  assert.ok(rt.indexOf('this.hooks.abortRout?.();') > rt.indexOf('const swapAtMidpoint'),
    '溃散演出回滚须延到换盘中点（退场棋子已摘下）');
};
const assertReverseAnim = (t, b) => {
  assert.ok(t.includes('export function playFlipExit(') && t.includes('function playFlipCoversExit(')
    && MODE_TRANSITION.siloLiftDuration === 0.42 && MODE_TRANSITION.siloLiftSpread === 0.55
    && MODE_TRANSITION.siloLiftHeight === 3.2 && t.includes('Easing.easeInCubic')
    && t.includes('batch.setDrop(file, rank, MODE_TRANSITION.siloLiftHeight * t)')
    && t.includes('batch.setWellFade(file, rank, 1 - t)')
    && t.includes('batch.hideSlot(file, rank)')
    && t.includes('const closed = new Set(closedCells.map(')
    && t.includes('const hasCover = closed.has(cell)'),
    '退场须按当下 silos 状态：未翻井盖高飞、已翻/空井口环渐隐，全格隐去（含翻转过的井盖）');
  assert.ok(t.includes('if (isEndgame) {\n    playPieceExit(openPieces, true, covers);'),
    '陷棋终局须先破败棋子在原地崩解，再井盖飞离消失');
  assert.ok(b.includes('hideSlot(file: number, rank: number): void')
    && b.includes('setWellFade(file: number, rank: number, fade: number): void')
    && b.includes('wellScale: number;')
    && b.includes('const sc = show ? Math.max(0.00001, st.wellScale) : 0.00001;')
    && b.includes('return { root, get, faceAll, setDrop, setDropAll, hideSlot, isOpen, setWellFade,'),
    '井盖合批须支持已翻井口环渐隐与单格彻底隐去');
  assert.ok(b.includes('if (st.opened) {\n          // 🔴 已翻开格：refreshCell 释放句柄时绝不能复位成可见盖板')
    && b.includes('st.scale = 0.00001; st.fade = 0.001; st.dropY = 0; st.dropHidden = false;')
    && b.includes('// 已翻开格被重建句柄（如悔棋回退到暗格）时，恢复完整可见盖板'),
    '已翻开井盖释放句柄时须保持消隐，重建暗格句柄时才恢复可见');
  assert.ok(t.includes('export function playPieceEnter(') && MODE_TRANSITION.enterDuration === 0.62
    && MODE_TRANSITION.enterHeight === 3.2 && MODE_TRANSITION.enterLeadDelay === 0
    && MODE_TRANSITION.enterDelayMax === 0.16
    && t.includes('delay: rmDelay(MODE_TRANSITION.enterLeadDelay + Math.random() * MODE_TRANSITION.enterDelayMax)')
    && t.includes('mesh.position.y = baseY + MODE_TRANSITION.enterHeight * (1 - t)')
    && t.includes('restoreMaterials(backup)')
    && !/playPieceEnter[\s\S]*?mesh\.scale/.test(t.slice(t.indexOf('export function playPieceEnter'))),
    '棋子入场须零前置延迟随机错峰从高处回落淡入，保持原尺寸不缩小');
};
/** A2-1：阶段②延伸首帧即接棒阶段③，零空盘前置等待（延伸全程都有棋子起落） */
const assertOverlapHandoff = (rt, fold, cfg = MODE_TRANSITION) => {
  assert.ok(cfg.enterOverlapAt === 0,
    '棋子回落须与延伸同帧启动（不得留任何空盘前置等待）');
  assert.ok(cfg.enterLeadDelay === 0 && cfg.enterDelayMax > 0 && cfg.enterDelayMax <= 0.16,
    '首批入场须零前置延迟且错峰窗收紧');
  assert.ok(fold.includes('onProgress?: (t: number) => void') && fold.includes('onProgress?.(t)'),
    '棋盘延伸须暴露进度回调供阶段③接棒');
  assert.ok(rt.includes('onProgress: (t: number) =>')
    && rt.includes('if (t >= MODE_TRANSITION.enterOverlapAt) beginEnter();')
    && rt.includes('let enterStarted = false;') && rt.includes('if (enterStarted) return;'),
    '延伸达 overlapAt 即幂等启动棋子回落，杜绝空盘等待与重复入场');
  assert.ok(rt.includes('for (const p of enteringPieces) p.visible = false;')
    && rt.includes('playPieceEnter(enteringPieces,'),
    '换盘点隐藏复挂棋子后由同一批棋子接续回落，终态可见度/材质还原不变');
};
/** A2-1：延伸与入场共用 finishTransition 单次收尾 */
const assertSharedFinalization = rt => {
  assert.ok(rt.includes('const settle = () => { if (expandDone && enterDone) finishTransition(); };'),
    '阶段②/③须都落定才共用 finishTransition 单次收尾');
  assert.ok(rt.includes('onComplete: () => {\n          expandDone = true;\n          beginEnter();\n          settle();\n        }'),
    '延伸完成时须兜底启动入场并经 settle 汇合，不得提前结算');
  assert.ok(rt.includes('playPieceEnter(enteringPieces, () => { enterDone = true; settle(); });'),
    '入场完成须经 settle 汇合后才解锁输入');
};
/** A2-2 / D2=A：默认完整播 + Space/点击跳过，跳过仅快进同一补间链并汇入同一 settle */
const makeSkipChain = (opts = {}) => {
  const S = {
    piece: { visible: true, y: 0, opacity: 1, material: 'orig' },
    board: { scale: 0.5 },
    finishCalls: 0, settleCalls: 0, expandDone: false, enterDone: false,
    transitioning: true, inputEnabled: false, detachCalls: 0,
    tweens: []
  };
  const finishTransition = () => {
    S.detachCalls++;
    S.transitioning = false;
    S.inputEnabled = true;
    S.finishCalls++;
  };
  const settle = () => {
    S.settleCalls++;
    if (opts.bypassSettle) { finishTransition(); return; }
    if (S.expandDone && S.enterDone) finishTransition();
  };
  const add = tw => { S.tweens.push(tw); return tw; };
  let enterStarted = false;
  const beginEnter = () => {
    if (enterStarted) return;
    enterStarted = true;
    add({
      tag: TRANSITION_TAG, duration: 0.62, delay: 0.05, elapsed: 0, started: false, dead: false,
      easing: t => t,
      onUpdate: t => {
        S.piece.visible = true;
        S.piece.y = 3.2 * (1 - t);
        S.piece.opacity = Math.min(1, t * 2.4);
      },
      onComplete: () => {
        S.piece.y = 0; S.piece.opacity = 1; S.piece.material = 'restored';
        S.enterDone = true; settle();
      }
    });
  };
  // 阶段① 退场 → 阶段② 延伸（onProgress 首帧接棒阶段③）→ 阶段③ 入场 → settle
  add({
    tag: TRANSITION_TAG, duration: 0.2, delay: 0.1, elapsed: 0, started: false, dead: false,
    easing: t => t,
    onUpdate: t => { S.piece.opacity = 1 - t; },
    onComplete: () => {
      S.piece.visible = false; S.piece.opacity = 0;
      add({
        tag: FOLD_TAG, duration: 0.82, delay: 0, elapsed: 0, started: false, dead: false,
        easing: t => t,
        onUpdate: t => { S.board.scale = 0.5 + 0.5 * t; if (t >= 0) beginEnter(); },
        onComplete: () => { S.expandDone = true; beginEnter(); settle(); }
      });
    }
  });
  const anim = {
    tweens: S.tweens,
    finish(tw) {
      if (!tw || tw.dead) return;
      tw.elapsed = tw.duration; tw.delay = 0;
      if (!opts.skipOnUpdate && tw.onUpdate) tw.onUpdate(tw.easing(1), 1);
      tw.dead = true;
      if (tw.onComplete) tw.onComplete();
    },
    update(dt) {
      for (const tw of S.tweens.slice()) {
        if (tw.dead) continue;
        if (tw.delay > 0) { tw.delay -= dt; if (tw.delay > 0) continue; }
        tw.elapsed += dt;
        const raw = Math.min(1, tw.elapsed / tw.duration);
        if (tw.onUpdate) tw.onUpdate(tw.easing(raw), raw);
        if (raw >= 1) { tw.dead = true; if (tw.onComplete) tw.onComplete(); }
      }
      for (let i = S.tweens.length - 1; i >= 0; i--) if (S.tweens[i].dead) S.tweens.splice(i, 1);
    }
  };
  S.snapshot = () => ({
    ...S.piece, boardScale: S.board.scale, finishCalls: S.finishCalls,
    settleCalls: S.settleCalls, transitioning: S.transitioning,
    inputEnabled: S.inputEnabled, detachCalls: S.detachCalls
  });
  return { S, anim };
};
const fastForwardTagged = anim => finishTaggedTweens(anim, [TRANSITION_TAG, FOLD_TAG]);
const assertSkipEquivalence = (chainOpts = {}, fastForward = fastForwardTagged) => {
  const full = makeSkipChain(chainOpts);
  for (let i = 0; i < 300 && full.S.transitioning; i++) full.anim.update(0.016);
  const skipped = makeSkipChain(chainOpts);
  const finished = fastForward(skipped.anim);
  assert.equal(finished, 3, '跳过须按阶段①②③依次快进全部转场补间');
  assert.deepEqual(skipped.S.snapshot(), full.S.snapshot(),
    '跳过终态（可见度/位置/材质/finishTransition 次数/输入恢复）须与完整播逐项一致');
  assert.equal(skipped.S.finishCalls, 1, 'finishTransition 须只调 1 次');
  assert.equal(skipped.S.detachCalls, 1, '跳过也须走同一终态收尾并卸载监听');
  assert.equal(skipped.S.transitioning, false, 'transitioning 须归零');
  assert.equal(skipped.S.inputEnabled, true, '输入须恢复');
  assert.equal(fastForward(skipped.anim), 0, '终态后快进器幂等，不得重复收尾');
};
const assertSkipWiring = (rt, ui, html, trans = SRC.trans, policy = SRC.skipPolicy) => {
  assert.ok(trans.includes('export function finishModeTransitionTweens(')
    && trans.includes('finishTaggedTweens(anim, [TRANSITION_TAG, FOLD_TAG]')
    && policy.includes('anim.finish(tw)')
    && policy.includes('if (!active.length) break;'),
    '跳过须沿原有转场补间标签快进到终态，不另起终态路径');
  const skipCall = rt.slice(rt.indexOf('attachTransitionSkip('), rt.indexOf('attachTransitionSkip(') + 110);
  assert.ok(skipCall.includes('finishModeTransitionTweens(animator)')
    && !skipCall.includes('finishTransition') && !skipCall.includes('transitioning = false'),
    '跳过回调只能快进同一补间链，不得直接另起终态路径');
  assert.ok(rt.includes('const finishTransition = () => {\n      this.detachTransitionSkip?.();')
    && rt.includes('this.detachTransitionSkip = null;'),
    '终态收尾须同步卸载跳过监听与提示');
  assert.ok(ui.includes("window.addEventListener('keydown', onKey, true)")
    && ui.includes("window.addEventListener('pointerdown', onPointer, true)")
    && ui.includes('ev.stopImmediatePropagation()')
    && ui.includes('hint.remove()')
    && ui.includes("target.closest('#canvas-container')"),
    'Space 捕获拦截 + 画布点击跳过，转场结束移除监听与提示');
  assert.ok(html.includes('.transition-skip-hint')
    && html.includes('pointer-events: none;')
    && html.includes('z-index: var(--z-check-banner);'),
    '提示须轻量且 pointer-events:none，不新增面板、不挡触控');
  assertSharedFinalization(rt);
};
const all = (o = {}) => ({ ...SRC, ...o });

console.log('── 象棋→陷棋三段式转场门禁 ──');

ok('普通态原地高飞 + 随机错峰 + 材质淡出（不缩小）', () => assertLaunchExit(SRC.trans));
ok('终局残存破败棋子直接就地崩解（不复位/不缩小/不滑出）', () =>
  assertBatteredCollapse(SRC.trans, SRC.main, SRC.rout, SRC.rt, SRC.stage));
ok('AN-15 两套崩解共存且职责分离：切玩法就地崩解 ≠ 对局终局溃散', () =>
  assertTwoCollapseSystems(SRC.trans, SRC.rout, SRC.rt, SRC.main, SRC.stage));
ok('棋盘整体收缩 / 延伸，盘面格子渐隐渐显（红边随整体缩放）', () =>
  assertTrueContract(SRC.fold, SRC.rt, SRC.main, SRC.boardMesh, SRC.flipMesh));
ok('空棋盘上 32 枚井盖随机错峰细腻落盖（含井口环同落）', () => {
  assertRandomSiloDrop(SRC.trans);
  assertEmptyBoardSilo(SRC.batch);
});
ok('井盖整盖（含文字）随视角旋转，yaw 不被局部矩阵清掉', () => assertGlyphYaw(SRC.batch));
ok('陷棋→象棋井盖随机掀离 + 棋子随机回落入场', () =>
  assertReverseAnim(SRC.trans, SRC.batch));
ok('翻牌：井盖中缝分开与棋子升起同步，整座井（含井口环）消失', () =>
  assertFlipReveal(SRC.rt, SRC.batch));
const assertGameOverOnce = (main, rt, playRout = playRoutEndOnStage) => {
  let done = 0;
  const shell = {
    RED: 'r', BLACK: 'b',
    getRoutSequence: () => ({ play(o) { o.onBeat('B2'); o.onComplete(); } }),
    getFlipRuntime: () => ({ openPieceMeshes: [{}, {}] })
  };
  playRout(shell, 'r', () => done++);
  assert.ok(done === 1, 'B2 拍与演出收尾必须共用单次结算守卫');
  assert.ok(rt.includes('private gameOverReported = false;')
    && rt.includes('if (this.gameOverReported) return;')
    && rt.includes('this.gameOverReported = true;')
    && rt.includes('this.gameOverReported = false;'),
    'FlipRuntime 须有本局终局浮层单次上报标记并在换局复位');
};
ok('终局浮层只上报一次（快关不再被演出收尾弹回）', () =>
  assertGameOverOnce(SRC.main, SRC.rt));
ok('三段顺序与终局回滚延后（陷阱向无串行空盘等待）', () => assertSequence(SRC.rt));
ok('陷棋→象棋阶段②/③重叠交接：延伸首帧即起落、零空盘前置等待', () =>
  assertOverlapHandoff(SRC.rt, SRC.fold));
ok('重叠交接共用 finishTransition 单次收尾且幂等防重入', () =>
  assertSharedFinalization(SRC.rt));
ok('D2=A 默认完整播 + 跳过与完整播终态逐项一致（行为断言）', () =>
  assertSkipEquivalence());
ok('D2=A 跳过接线：Space/点击捕获、提示清理、只汇入同一 settle', () =>
  assertSkipWiring(SRC.rt, SRC.skipUi, SRC.html, SRC.trans));

okNegative('负样本：普通态起飞高度失守/缩小棋子必须被拒', () => {
  assertLaunchExit(SRC.trans, { ...MODE_TRANSITION, launchHeight: 1 });
});

okNegative('负样本：终局退回 dissolvePiece 整体缩小消失必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('function collapseBatteredPiece(', 'function collapseUnused(')
    .replace('collapseBatteredPiece(mesh, delay, done);', 'animator.dissolvePiece(mesh, { knockDist: 0 });') });
  assertBatteredCollapse(s.trans, s.main, s.rout, s.rt);
});

okNegative('负样本（注入）：转场崩解改委托终局溃散（合并两套崩解）必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('collapseBatteredPiece(mesh, delay, done);',
    'this.hooks.playRoutEnd?.("r", done);') });
  assertTwoCollapseSystems(s.trans, s.rout, s.rt, s.main, s.stage);
});

okNegative('负样本（注入）：RoutSequence 职责边界改成与转场崩解合并必须被拒', () => {
  const s = all({ rout: SRC.rout.replace('职责边界（AN-15）：仅负责本局分出胜负后的终局溃散',
    '职责边界（AN-15）：已与转场崩解合并') });
  assertTwoCollapseSystems(s.trans, s.rout, s.rt, s.main, s.stage);
});

okNegative('负样本：终局演出已播完时 abort 复位必须被拒', () => {
  const s = all({ stage: SRC.stage.replace('if (opts?.keepRoutPose) rout.releaseWorldTime();',
    'if (opts?.keepRoutPose && rout.active) rout.releaseWorldTime();') });
  assertBatteredCollapse(s.trans, s.main, s.rout, s.rt, s.stage);
});

okNegative('负样本：棋盘退回整块 90° 翻转必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('playBoardContractTransition({', 'playBoardFlip({') });
  assertTrueContract(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：棋盘不做 XZ 收缩必须被拒', () => {
  const s = all({ fold: SRC.fold.replace('const sx = 1 + (SHRINK_SX - 1) * t, sz = 1 + (SHRINK_SZ - 1) * t;', '') });
  assertTrueContract(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：逆向不做延伸或尺寸未复原必须被拒', () => {
  const s = all({ fold: SRC.fold.replace('const sx = SHRINK_SX + (1 - SHRINK_SX) * t, sz = SHRINK_SZ + (1 - SHRINK_SZ) * t;', '') });
  assertTrueContract(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：盘面格子无渐隐渐显（直接硬切）必须被拒', () => {
  const s = all({ fold: SRC.fold.replace('function setFade(meshes: any[], v: number): void {',
    'function setFadeUnused(meshes: any[], v: number): void {') });
  assertTrueContract(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：红色长边恢复地下导轨（突现）必须被拒', () => {
  const s = all({ fold: SRC.fold + '\nconst frameRail_left = 1;' });
  assertTrueContract(s.fold, s.rt, s.main, s.boardMesh, s.flipMesh);
});

okNegative('负样本：井盖退回逐排固定波浪（洗牌失效）必须被拒', () => {
  assertRandomSiloDrop(SRC.trans, { shuffleCells: arr => arr.slice(), siloDropDelay });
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

okNegative('负样本：陷棋→象棋缺井盖/棋子状态退场必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('playFlipExit(this.siloBatch, closedCells, exitPieces, isEndgame, startFold)', 'startFold()') });
  assertSequence(s.rt);
});

okNegative('负样本：翻转过的井盖不渐隐（残留井口环）必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('batch.setWellFade(file, rank, 1 - t);', '') });
  assertReverseAnim(s.trans, SRC.batch);
});

okNegative('负样本：dispose 释放已翻句柄时复位成可见盖板必须被拒', () => {
  const s = all({ batch: SRC.batch.replace('if (st.opened) {\n          // 🔴 已翻开格：refreshCell 释放句柄时绝不能复位成可见盖板',
    'if (false) {\n          // 🔴 已翻开格：refreshCell 释放句柄时绝不能复位成可见盖板') });
  assertReverseAnim(s.trans, s.batch);
});

okNegative('负样本：井盖开完才升起棋子（串行）必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('if (silo) silo.open(done);\n    else done();',
    'if (silo) silo.open(() => { animator.add({ duration: 0.34, onUpdate: () => {}, onComplete: done }); });\n    else done();') });
  assertFlipReveal(s.rt, SRC.batch);
});

okNegative('负样本：翻盖后井口环不消失必须被拒', () => {
  const s = all({ batch: SRC.batch.replace('st.wellScale = Math.max(0.00001, 1 - t);', '') });
  assertFlipReveal(SRC.rt, s.batch);
});

okNegative('负样本（注入）：终局浮层 B2 与收尾重复上报必须被拒', () => {
  assertGameOverOnce(SRC.main, SRC.rt,
    (shell, _winner, onComplete) => {
      const o = { onBeat(b) { if (b === 'B2') onComplete(); }, onComplete };
      shell.getRoutSequence().play(o);
    });
});

okNegative('负样本：终局未先崩解破败棋子就飞井盖必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('playPieceExit(openPieces, true, covers);', 'covers();') });
  assertReverseAnim(s.trans, SRC.batch);
});

okNegative('负样本：棋子入场缩小或固定排队必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('mesh.position.y = baseY + MODE_TRANSITION.enterHeight * (1 - t);',
    'mesh.position.y = baseY + MODE_TRANSITION.enterHeight * (1 - t); mesh.scale.multiplyScalar(0.9);') });
  assertReverseAnim(s.trans, SRC.batch);
});

okNegative('负样本（注入）：恢复「等延伸完全结束才下落」串行空盘必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('if (t >= MODE_TRANSITION.enterOverlapAt) beginEnter();', '') });
  assertOverlapHandoff(s.rt, s.fold);
});

okNegative('负样本（注入）：延伸后延接棒留下空盘前置等待必须被拒', () => {
  assertOverlapHandoff(SRC.rt, SRC.fold, { ...MODE_TRANSITION, enterOverlapAt: 0.08 });
});

okNegative('负样本（注入）：首批入场恢复前置延迟必须被拒', () => {
  assertOverlapHandoff(SRC.rt, SRC.fold, { ...MODE_TRANSITION, enterLeadDelay: 0.3 });
});

okNegative('负样本（注入）：入场错峰窗放宽回串行长窗必须被拒', () => {
  assertOverlapHandoff(SRC.rt, SRC.fold, { ...MODE_TRANSITION, enterDelayMax: 0.52 });
});

okNegative('负样本（注入）：延伸/入场各自提前结算而非共用收尾必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('const settle = () => { if (expandDone && enterDone) finishTransition(); };',
    'const settle = () => { finishTransition(); };') });
  assertSharedFinalization(s.rt);
});

okNegative('负样本（注入）：跳过另起终态路径（直改 transitioning/输入）必须被拒', () => {
  const rt = SRC.rt.replace('attachTransitionSkip(() => { finishModeTransitionTweens(animator); })',
    'attachTransitionSkip(() => { this.transitioning = false; this.hooks.getInput()?.setEnabled?.(true); });');
  assertSkipWiring(rt, SRC.skipUi, SRC.html);
});

okNegative('负样本（注入）：跳过漏调 settle / 重复收尾必须被拒', () => {
  assertSkipEquivalence({ bypassSettle: true });
});

okNegative('负样本（注入）：跳过只走 onComplete 不还原位置/材质必须被拒', () => {
  assertSkipEquivalence({}, anim => {
    for (const tw of anim.tweens.slice()) {
      if (tw.dead) continue;
      tw.dead = true;
      if (tw.onComplete) tw.onComplete();
    }
    return 3;
  });
});

okNegative('负样本（注入）：finishTransition 漏卸跳过监听/提示必须被拒', () => {
  const rt = SRC.rt.replace('const finishTransition = () => {\n      this.detachTransitionSkip?.();',
    'const finishTransition = () => {');
  assertSkipWiring(rt, SRC.skipUi, SRC.html);
});

console.log(`── 三段转场门禁：正 ${pos} / 负 ${neg} ──`);
if (fail) process.exitCode = 1;
