/**
 * check-mode-transition.mjs —— 象棋→陷棋三段式转场门禁（A9：AST 事实 + 行为断言，不读 src 文本）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODE_TRANSITION } from '../src/render/transitionTiming.ts';
import { shuffleCells, siloDropDelay } from '../src/render/transitionRandom.ts';
import { playRoutEndOnStage } from '../src/core/flip/runtimeHooks.ts';
import { finishTaggedTweens } from '../src/core/flip/transitionSkipPolicy.ts';
import {
  fileFacts, fnFacts, hasFunction, exportedNames, classMemberNames
} from './lib/static-graph.mjs';

const TRANSITION_TAG = 'mode-transition';
const FOLD_TAG = 'board-fold';
const ROOT = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const hasCall = (f, name) => f.calls.some(c => c === name || c.endsWith('.' + name));
const hasId = (f, id) => f.identifiers.includes(id);
const hasMember = (f, m) => f.members.includes(m);
const hasMemberLike = (f, sub) => f.members.some(m => m.includes(sub));
const hasStr = (f, s) => f.strings.some(x => x.includes(s)) || f.templates.some(x => x.includes(s));
const hasNum = (f, n) => f.numbers.some(x => Math.abs(x - n) < 1e-9);
const evIdx = (f, kind, name) => f.events.findIndex(e => {
  if (!e.startsWith(kind + ':')) return false;
  const v = e.slice(kind.length + 1);
  return v === name || v.endsWith('.' + name) || v.includes(name);
});
const evBefore = (f, k1, n1, k2, n2) => {
  const a = evIdx(f, k1, n1), b = evIdx(f, k2, n2);
  return a >= 0 && b >= 0 && a < b;
};
const assignTo = (f, target, literal = undefined) => f.assigned.some(a =>
  a.target === target && (literal === undefined || a.literal === literal));
const assignLike = (f, targetSub, literal = undefined) => f.assigned.some(a =>
  String(a.target).includes(targetSub) && (literal === undefined || a.literal === literal));
const EMPTY = { calls: [], newCalls: [], ordered: [], assigned: [], members: [], strings: [], identifiers: [], numbers: [], templates: [], events: [], missing: true };
function FN(rel, name) { return hasFunction(rel, name) ? fnFacts(rel, name) : { ...EMPTY }; }

function buildEnv() {
  const T = 'src/render/modeTransition.ts', B = 'src/render/boardFold.ts', S = 'src/render/flipSiloBatch.ts';
  const R = 'src/flipRuntime.ts', M = 'src/main.ts', ROUT = 'src/render/combat/routSequence.ts', STAGE = 'src/render/stageReset.ts';
  return {
    files: {
      trans: fileFacts(T), fold: fileFacts(B), batch: fileFacts(S), rt: fileFacts(R), main: fileFacts(M),
      rout: fileFacts(ROUT), stage: fileFacts(STAGE),
      skipUi: fileFacts('src/ui/transitionSkip.ts'), skipPolicy: fileFacts('src/core/flip/transitionSkipPolicy.ts'),
      boardMesh: fileFacts('src/render/boardMesh.ts'), flipMesh: fileFacts('src/render/flipBoardMesh.ts')
    },
    fns: {
      launch: FN(T, 'playPieceExit'), siloDrop: FN(T, 'playSiloRowsDrop'), flipExit: FN(T, 'playFlipExit'),
      flipCovers: FN(T, 'playFlipCoversExit'), enter: FN(T, 'playPieceEnter'),
      foldContract: FN(B, 'playBoardContractTransition'), foldExpand: FN(B, 'playBoardExpandTransition'),
      setDrop: FN(S, 'setDrop'), setDropAll: FN(S, 'setDropAll'), hideSlot: FN(S, 'hideSlot'),
      setWellFade: FN(S, 'setWellFade'), createBatch: FN(S, 'createFlipSiloBatch'),
      switchMode: FN(R, 'switchMode'), finishTransition: FN(R, 'finishTransition')
    },
    flags: {
      collapseFn: hasFunction(T, 'collapseBatteredPiece'), setFade: hasFunction(B, 'setFade'),
      hideFrame: hasFunction(B, 'hideFrame'), restoreVisible: hasFunction(B, 'restoreVisible'),
      lerpFrame: hasFunction(B, 'lerpFrame'), frameProxy: hasFunction(B, 'createFrameProxy'), routClass: classMemberNames(ROUT, 'RoutSequence').length > 0,
      routHold: classMemberNames(ROUT, 'RoutSequence').includes('hold'), routRelease: hasFunction(ROUT, 'releaseWorldTime')
    },
    exports: { boardMesh: exportedNames('src/render/boardMesh.ts'), flipMesh: exportedNames('src/render/flipBoardMesh.ts') },
    html: read('src/index.template.html') + '\n' + read('styles/critical.css') + '\n' + read('styles/main.css')
  };
}

let pos = 0, neg = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { fail++; console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); }
}
function okNegative(name, fn) {
  try { fn(); fail++; console.error('  ❌ ' + name + '（负样本未触发拒绝）'); }
  catch { neg++; console.log('  ✅ [负] ' + name); }
}
function rejectWith(bad, re) {
  assert.ok(bad.length > 0, '负样本未触发拒绝');
  const msg = bad.join('; ');
  assert.match(msg, re, '拒绝原因不符（实际：' + msg + '）');
  throw new Error(msg);
}

const launchViolations = (env, cfg = MODE_TRANSITION) => {
  const bad = [];
  if (cfg.launchHeight !== 3.2) bad.push('起飞高度须足够高（3.2wu）');
  if (!(cfg.launchDelayMax > 0)) bad.push('起飞顺序须随机错峰');
  const f = env.fns.launch;
  if (!(assignTo(f, 'mesh.position.y') && hasMember(f, 'MODE_TRANSITION.launchHeight')
    && hasCall(f, 'cloneMaterialsForFade') && hasCall(f, 'setTreeOpacity'))) bad.push('普通态须原地高飞 + 材质淡出');
  if (hasMemberLike(f, 'mesh.scale')) bad.push('普通态起飞禁止缩小棋子');
  return bad;
};
const assertLaunchExit = (env, cfg = MODE_TRANSITION) => {
  const bad = launchViolations(env, cfg);
  assert.deepEqual(bad, [], bad.join('; '));
};

const batteredCollapseViolations = (env) => {
  const bad = [];
  const t = env.files.trans;
  if (!env.flags.collapseFn) bad.push('终局须有就地崩解函数');
  if (hasCall(t, 'dissolvePiece') || hasId(t, 'dissolvePiece')) bad.push('终局不得复用整体缩小淡出的 dissolvePiece');
  if (!(hasCall(t, 'start.set') && hasId(t, 'start'))) bad.push('崩解须以当前破败姿态为起点，绝不复位');
  if (!(hasMemberLike(t, 'sub.crown') && hasMemberLike(t, 'sub.banner') && hasMemberLike(t, 'sub.seat'))) bad.push('崩解须逐骨部件级散架');
  const stage = env.files.stage, rout = env.files.rout;
  if (!(hasCall(stage, 'rout.releaseWorldTime') && env.flags.routRelease)) bad.push('终局须交还世界时间但保留破败姿态');
  if (!(hasId(stage, 'keepRoutPose') && hasId(stage, 'hold'))) bad.push('终局无论演出中还是已播完（completed/hold），都不许 abort 复位');
  if (!(hasId(rout, 'completed') && hasMemberLike(rout, 'this.plan'))) bad.push('releaseWorldTime 须在 completed=true 时也能保住 hold 姿态');
  if (!hasId(rout, 'released') || !env.flags.routHold) bad.push('released 须保住 hold');
  if (!evBefore(env.files.rt, 'call', 'clearXiangqiVisualCache', 'call', 'resetSharedStage')) bad.push('终局离场前须摘主入口 pieceMeshes，防 idle 在崩解前覆写残破骨骼');
  return bad;
};
const assertBatteredCollapse = (env) => {
  const bad = batteredCollapseViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const twoCollapseViolations = (env) => {
  const bad = [];
  const t = env.files.trans, r = env.files.rout, rt = env.files.rt, main = env.files.main;
  if (!(env.flags.collapseFn && hasCall(t, 'collapseBatteredPiece') && !hasCall(t, 'playRoutEnd'))) bad.push('转场崩解须保留且与终局溃散职责分离（不得委托 playRoutEnd）');
  if (!(env.flags.routClass && env.flags.routHold && hasId(r, 'released') && !hasCall(r, 'collapseBatteredPiece'))) bad.push('终局溃散须保留 RoutSequence 契约并保住 hold 姿态，不得合并转场崩解');
  if (!(hasCall(rt, 'this.hooks.playRoutEnd') && (hasCall(main, 'new RoutSequence') || hasId(main, 'RoutSequence')))) bad.push('对局终局须实际接入 RoutSequence，不得只留转场崩解');
  if (!hasId(env.files.stage, 'keepRoutPose')) bad.push('A2-1 keepRoutPose 守卫须保住终局破败姿态（D-Z1）');
  return bad;
};
const assertTwoCollapseSystems = (env) => {
  const bad = twoCollapseViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const trueContractViolations = (env) => {
  const bad = [];
  const fold = env.files.fold;
  if (!(env.exports.boardMesh.includes('XIANGQI_TOP_W') && env.exports.flipMesh.includes('FLIP_TOP_W')
    && hasId(fold, 'SHRINK_SX') && hasId(fold, 'SHRINK_SZ') && hasId(fold, 'FLIP_TOP_W') && hasId(fold, 'XIANGQI_TOP_W'))) bad.push('收缩比例须由两种台面尺寸同源推导（9.70×10.70 → 4.70×8.70）');
  if (!(hasNum(fold, 0.82) && hasCall(env.fns.foldContract, 'oldBoard.scale.set') && hasCall(env.fns.foldExpand, 'newBoard.scale.set'))) bad.push('象棋→陷棋须整体收缩、陷棋→象棋须向外延伸，并复原全尺寸');
  if (!(env.flags.frameProxy && env.flags.hideFrame && env.flags.restoreVisible && env.flags.lerpFrame
    && hasCall(env.fns.foldContract, 'frame.set') && hasCall(env.fns.foldContract, 'lerpFrame')
    && hasCall(env.fns.foldContract, 'hideFrame') && hasCall(env.fns.foldContract, 'restoreVisible')
    && !hasId(fold, 'frameRail') && !hasId(fold, 'makeRotationZ') && !hasId(fold, 'sliceGeometryByRect'))) bad.push('红边须由常驻不透明代理连续形变，绝不收缩消失或突现');
  if (!(env.flags.setFade && hasId(fold, 'createFlipGridOverlay') && hasCall(env.fns.foldContract, 'setFade')
    && hasCall(env.fns.foldContract, 'createFlipGridOverlay') && hasMemberLike(env.fns.foldContract, 'flipGrid.root.scale')
    && !hasId(fold, 'gridFadeDuration'))) bad.push('双盘格子须与收缩/延伸进度严格同步交叉渐变，不得另起淡入淡出阶段');
  const rt = env.files.rt;
  if (!(hasCall(rt, 'playBoardContractTransition') && hasCall(rt, 'playBoardExpandTransition')
    && hasCall(rt, 'swapAtMidpoint') && !hasCall(rt, 'playBoardFlip'))) bad.push('象棋→陷棋须走收缩，逆向须走延伸，禁用整块 90° 翻转');
  if (!hasStr(env.files.stage, 'board-fold')) bad.push('收缩/延伸补间须在转场中复位保留');
  return bad;
};
const assertTrueContract = (env) => {
  const bad = trueContractViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const siloDropViolations = (env, cfg = MODE_TRANSITION) => {
  const bad = [];
  if (cfg.siloDropSpread !== 0.68) bad.push('32 枚井盖随机错峰总窗须冻结');
  if (cfg.siloDropJitter !== 0.015) bad.push('错峰抖动须冻结');
  const f = env.fns.siloDrop;
  if (!(hasCall(f, 'shuffleCells') && hasCall(f, 'siloDropDelay'))) bad.push('落盖须走可注入 rng 的洗牌与错峰函数');
  if (!((hasCall(f, 'Easing.easeOutCubic') || hasStr(f, 'easeOutCubic') || hasMember(f, 'Easing.easeOutCubic'))
    && !hasId(env.files.trans, 'siloRowDelay') && !hasId(env.files.trans, 'siloColDelay')
    && hasMember(f, 'MODE_TRANSITION.siloDropHeight'))) bad.push('落盖须细腻平滑，禁止按 rank/file 固定排队');
  return bad;
};
const assertRandomSiloDrop = (env, impl = { shuffleCells, siloDropDelay }, cfg = MODE_TRANSITION) => {
  const mkRng = seed => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const cells = Array.from({ length: 32 }, (_, i) => i);
  const a = impl.shuffleCells(cells, mkRng(7)), b = impl.shuffleCells(cells, mkRng(7)), c = impl.shuffleCells(cells, mkRng(99));
  assert.deepEqual(a.slice().sort((x, y) => x - y), cells, '32 格洗牌不得丢格/重复');
  assert.deepEqual(a, b, '同种子洗牌须复现');
  assert.notDeepEqual(a, c, '不同种子洗牌须分叉（禁止固定排队）');
  const delays = Array.from({ length: 32 }, (_, i) => impl.siloDropDelay(i, 32, cfg.siloDropSpread, cfg.siloDropJitter, mkRng(1)));
  assert.ok(delays.every(d => d >= 0), '延迟须非负');
  assert.ok(delays[31] > delays[0] + 0.5, '错峰总窗须覆盖 spread');
  const bad = siloDropViolations(env, cfg);
  assert.deepEqual(bad, [], bad.join('; '));
};

const emptyBoardViolations = (env) => {
  const bad = [];
  const b = env.files.batch;
  if (!(hasId(b, 'dropHidden') && assignLike(env.fns.setDropAll, 'dropHidden', true)
    && hasMember(b, 'st.dropHidden') && hasCall(b, 'Math.max') && hasNum(b, 0.00001))) bad.push('收缩完成后须全格隐藏为空棋盘');
  if (!(hasId(b, 'dropY') && hasId(b, 'STATIC_KEYS') && hasMember(b, 'st.dropY')
    && assignLike(env.fns.setDrop, 'dropHidden', false))) bad.push('落位须整座井（含井口环）从高处一同显现并下落');
  return bad;
};
const assertEmptyBoardSilo = (env) => {
  const bad = emptyBoardViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const glyphYawViolations = (env) => {
  const bad = [];
  const b = env.files.batch;
  if (!(hasId(b, '_qId') && hasCall(b, 'Math.atan2') && hasCall(b, 'setFromAxisAngle')
    && hasMember(b, '_mLocal.compose') && hasMember(b, '_m.compose'))) bad.push('井盖（含「秦风陷棋」文字）须绕 Y 随视角旋转，局部矩阵不得清掉 yaw 四元数');
  if (!(hasCall(b, '_q.setFromAxisAngle') && hasCall(b, 'Math.atan2') && hasMemberLike(b, 'st.yaw'))) bad.push('井盖 yaw 须按相机方位逐格更新');
  return bad;
};
const assertGlyphYaw = (env) => {
  const bad = glyphYawViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const reverseAnimViolations = (env, cfg = MODE_TRANSITION) => {
  const bad = [];
  const bt = env.files.batch, t = env.fns;
  if (!(cfg.siloLiftDuration === 0.42 && cfg.siloLiftSpread === 0.55 && cfg.siloLiftHeight === 3.2
    && hasCall(t.flipCovers, 'batch.setDrop') && hasCall(t.flipCovers, 'batch.setWellFade')
    && hasCall(t.flipCovers, 'batch.hideSlot') && hasCall(t.flipCovers, 'shuffleCells'))) bad.push('退场须按当下 silos 状态：未翻井盖高飞、已翻/空井口环渐隐，全格隐去（含翻转过的井盖）');
  if (!hasId(env.fns.flipExit, 'isEndgame') || !hasId(env.fns.flipExit, 'openPieces') || !hasCall(env.fns.flipExit, 'playPieceExit')) bad.push('陷棋终局须先破败棋子在原地崩解，再井盖飞离消失');
  if (!(hasFunction('src/render/flipSiloBatch.ts', 'hideSlot') && hasFunction('src/render/flipSiloBatch.ts', 'setWellFade')
    && hasId(bt, 'wellScale') && hasCall(env.fns.createBatch, 'Math.max'))) bad.push('井盖合批须支持已翻井口环渐隐与单格彻底隐去');
  if (!(hasId(bt, 'opened') && assignLike(env.fns.createBatch, 'dropHidden', false) && hasMemberLike(bt, 'st.opened'))) bad.push('已翻开井盖释放句柄时须保持消隐，重建暗格句柄时才恢复可见');
  const enter = env.fns.enter;
  if (!(cfg.enterDuration === 0.62 && cfg.enterHeight === 3.2 && cfg.enterLeadDelay === 0 && cfg.enterDelayMax === 0.16
    && hasCall(enter, 'Math.random') && assignTo(enter, 'mesh.position.y') && hasCall(enter, 'restoreMaterials')
    && !hasMemberLike(enter, 'mesh.scale'))) bad.push('棋子入场须零前置延迟随机错峰从高处回落淡入，保持原尺寸不缩小');
  return bad;
};
const assertReverseAnim = (env) => {
  const bad = reverseAnimViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const flipRevealViolations = (env) => {
  const bad = [];
  const b = env.files.batch, rt = env.files.rt;
  if (!(hasMember(b, 'st.wellScale') && hasCall(env.fns.createBatch, 'Math.max') && hasNum(b, 0.00001))) bad.push('翻盖过程中井口环/井底须与盖瓣同步收没，整座井（含井盖环）彻底消失');
  if (!(hasId(rt, 'pending') && hasCall(rt, 'animator.add') && hasCall(rt, 'silo.open')
    && hasNum(rt, 0.42) && evBefore(rt, 'call', 'animator.add', 'call', 'silo.open'))) bad.push('井盖自中缝分开与棋子升起须同帧并行，棋子升起过程中井盖完整掀开');
  return bad;
};
const assertFlipReveal = (env) => {
  const bad = flipRevealViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const sequenceViolations = (env) => {
  const bad = [];
  const rt = env.files.rt;
  if (!evBefore(rt, 'decl', 'exitPieces', 'call', 'resetSharedStage')) bad.push('离场棋子须在共享舞台复位前捕获');
  if (!hasId(rt, 'keepRoutPose')) bad.push('keepRoutPose: isEndgame 须保留');
  if (!hasCall(rt, 'playPieceExit')) bad.push('阶段①棋子退场完成后才进入阶段②收缩');
  if (!hasCall(env.fns.switchMode, 'playSiloRowsDrop')) bad.push('阶段②收缩完成后才进入阶段③井盖盖落');
  if (!(hasCall(rt, 'playFlipExit') && hasCall(rt, 'playBoardExpandTransition') && hasId(env.fns.switchMode, 'enteringPieces') && hasCall(env.fns.switchMode, 'playPieceEnter'))) bad.push('陷棋→象棋须按当下棋子/井盖状态退场、再延伸，且不得等延伸完全结束才起落棋子');
  if (!evBefore(rt, 'decl', 'swapAtMidpoint', 'call', 'abortRout')) bad.push('溃散演出回滚须延到换盘中点（退场棋子已摘下）');
  return bad;
};
const assertSequence = (env) => {
  const bad = sequenceViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const overlapViolations = (env, cfg = MODE_TRANSITION) => {
  const bad = [];
  if (cfg.enterOverlapAt !== 0) bad.push('棋子回落须与延伸同帧启动（不得留任何空盘前置等待）');
  if (!(cfg.enterLeadDelay === 0 && cfg.enterDelayMax > 0 && cfg.enterDelayMax <= 0.16)) bad.push('首批入场须零前置延迟且错峰窗收紧');
  const fold = env.files.fold, sw = env.fns.switchMode;
  if (!(hasId(fold, 'onProgress') && hasCall(sw, 'playBoardExpandTransition')
    && hasId(env.files.rt, 'enterOverlapAt') && hasId(env.files.rt, 'enterStarted'))) bad.push('棋盘延伸须暴露进度回调供阶段③接棒');
  if (!(hasId(sw, 'enterOverlapAt') && hasCall(sw, 'beginEnter') && hasId(sw, 'enterStarted') && hasId(sw, 'onProgress'))) bad.push('延伸达 overlapAt 即幂等启动棋子回落，杜绝空盘等待与重复入场');
  if (!(hasId(sw, 'enteringPieces') && hasCall(sw, 'playPieceEnter'))) bad.push('换盘点隐藏复挂棋子后由同一批棋子接续回落，终态可见度/材质还原不变');
  return bad;
};
const assertOverlapHandoff = (env, cfg = MODE_TRANSITION) => {
  const bad = overlapViolations(env, cfg);
  assert.deepEqual(bad, [], bad.join('; '));
};

const sharedFinalizationViolations = (env) => {
  const bad = [];
  const f = env.fns.switchMode, rt = env.files.rt;
  if (!(hasId(rt, 'settle') && hasId(rt, 'expandDone') && hasId(rt, 'enterDone')
    && hasCall(f, 'playPieceEnter') && hasCall(f, 'playBoardExpandTransition') && hasId(f, 'settle'))) bad.push('阶段②/③须都落定才共用 finishTransition 单次收尾');
  if (!(hasCall(f, 'playBoardExpandTransition') && hasCall(f, 'playPieceEnter') && hasId(f, 'settle'))) bad.push('延伸完成时须兜底启动入场并经 settle 汇合，不得提前结算');
  if (!(hasCall(f, 'playPieceEnter') && hasId(f, 'settle') && hasId(f, 'enterDone'))) bad.push('入场完成须经 settle 汇合后才解锁输入');
  return bad;
};
const assertSharedFinalization = (env) => {
  const bad = sharedFinalizationViolations(env);
  assert.deepEqual(bad, [], bad.join('; '));
};

const makeSkipChain = (opts = {}) => {
  const S = { piece: { visible: true, y: 0, opacity: 1, material: 'orig' }, board: { scale: 0.5 },
    finishCalls: 0, settleCalls: 0, expandDone: false, enterDone: false, transitioning: true, inputEnabled: false, detachCalls: 0, tweens: [] };
  const finishTransition = () => { S.detachCalls++; S.transitioning = false; S.inputEnabled = true; S.finishCalls++; };
  const settle = () => { S.settleCalls++; if (opts.bypassSettle) { finishTransition(); return; } if (S.expandDone && S.enterDone) finishTransition(); };
  const add = tw => { S.tweens.push(tw); return tw; };
  let enterStarted = false;
  const beginEnter = () => {
    if (enterStarted) return; enterStarted = true;
    add({ tag: TRANSITION_TAG, duration: 0.62, delay: 0.05, elapsed: 0, started: false, dead: false, easing: t => t,
      onUpdate: t => { S.piece.visible = true; S.piece.y = 3.2 * (1 - t); S.piece.opacity = Math.min(1, t * 2.4); },
      onComplete: () => { S.piece.y = 0; S.piece.opacity = 1; S.piece.material = 'restored'; S.enterDone = true; settle(); } });
  };
  add({ tag: TRANSITION_TAG, duration: 0.2, delay: 0.1, elapsed: 0, started: false, dead: false, easing: t => t,
    onUpdate: t => { S.piece.opacity = 1 - t; },
    onComplete: () => {
      S.piece.visible = false; S.piece.opacity = 0;
      add({ tag: FOLD_TAG, duration: 1.0, delay: 0, elapsed: 0, started: false, dead: false, easing: t => t,
        onUpdate: t => { S.board.scale = 0.5 + 0.5 * t; if (t >= 0) beginEnter(); },
        onComplete: () => { S.expandDone = true; beginEnter(); settle(); } });
    } });
  const anim = { tweens: S.tweens,
    finish(tw) { if (!tw || tw.dead) return; tw.elapsed = tw.duration; tw.delay = 0;
      if (!opts.skipOnUpdate && tw.onUpdate) tw.onUpdate(tw.easing(1), 1); tw.dead = true; if (tw.onComplete) tw.onComplete(); },
    update(dt) {
      for (const tw of S.tweens.slice()) {
        if (tw.dead) continue;
        if (tw.delay > 0) { tw.delay -= dt; if (tw.delay > 0) continue; }
        tw.elapsed += dt; const raw = Math.min(1, tw.elapsed / tw.duration);
        if (tw.onUpdate) tw.onUpdate(tw.easing(raw), raw);
        if (raw >= 1) { tw.dead = true; if (tw.onComplete) tw.onComplete(); }
      }
      for (let i = S.tweens.length - 1; i >= 0; i--) if (S.tweens[i].dead) S.tweens.splice(i, 1);
    } };
  S.snapshot = () => ({ ...S.piece, boardScale: S.board.scale, finishCalls: S.finishCalls, settleCalls: S.settleCalls,
    transitioning: S.transitioning, inputEnabled: S.inputEnabled, detachCalls: S.detachCalls });
  return { S, anim };
};
const fastForwardTagged = anim => finishTaggedTweens(anim, [TRANSITION_TAG, FOLD_TAG]);
const assertSkipEquivalence = (chainOpts = {}, fastForward = fastForwardTagged) => {
  const full = makeSkipChain(chainOpts);
  for (let i = 0; i < 400 && full.S.transitioning; i++) full.anim.update(0.016);
  const skipped = makeSkipChain(chainOpts);
  const finished = fastForward(skipped.anim);
  assert.equal(finished, 3, '跳过须按阶段①②③依次快进全部转场补间');
  assert.deepEqual(skipped.S.snapshot(), full.S.snapshot(), '跳过终态（可见度/位置/材质/finishTransition 次数/输入恢复）须与完整播逐项一致');
  assert.equal(skipped.S.finishCalls, 1, 'finishTransition 须只调 1 次');
  assert.equal(skipped.S.detachCalls, 1, '跳过也须走同一终态收尾并卸载监听');
  assert.equal(skipped.S.transitioning, false, 'transitioning 须归零');
  assert.equal(skipped.S.inputEnabled, true, '输入须恢复');
  assert.equal(fastForward(skipped.anim), 0, '终态后快进器幂等，不得重复收尾');
};

const skipWiringViolations = (env, trans, ui, html, rt) => {
  const bad = [];
  const policy = env.files.skipPolicy;
  if (!(hasFunction('src/render/modeTransition.ts', 'finishModeTransitionTweens') && hasCall(trans, 'finishTaggedTweens')
    && hasCall(policy, 'anim.finish') && hasId(policy, 'active'))) bad.push('跳过须沿原有转场补间标签快进到终态，不另起终态路径');
  if (!(hasCall(rt, 'attachTransitionSkip') && (hasStr(rt, 'finishModeTransitionTweens') || hasCall(rt, 'finishModeTransitionTweens')))) bad.push('跳过回调只能快进同一补间链，不得直接另起终态路径');
  if (!(!env.fns.finishTransition.missing && hasCall(env.fns.finishTransition, 'detachTransitionSkip')
    && hasMemberLike(env.fns.finishTransition, 'detachTransitionSkip'))) bad.push('终态收尾须同步卸载跳过监听与提示');
  if (!(hasCall(ui, 'window.addEventListener') && hasStr(ui, 'keydown') && hasStr(ui, 'pointerdown')
    && hasCall(ui, 'stopImmediatePropagation') && hasCall(ui, 'hint.remove') && hasStr(ui, 'canvas-container'))) bad.push('Space 捕获拦截 + 画布点击跳过，转场结束移除监听与提示');
  if (!(html.includes('.transition-skip-hint') && html.includes('pointer-events: none;') && html.includes('z-index: var(--z-check-banner);'))) bad.push('提示须轻量且 pointer-events:none，不新增面板、不挡触控');
  bad.push(...sharedFinalizationViolations(env));
  return bad;
};
const assertSkipWiring = (env) => {
  const bad = skipWiringViolations(env, env.files.trans, env.files.skipUi, env.html, env.files.rt);
  assert.deepEqual(bad, [], bad.join('; '));
};

const assertGameOverOnce = (env, playRout = playRoutEndOnStage) => {
  let done = 0;
  const shell = { RED: 'r', BLACK: 'b', getRoutSequence: () => ({ play(o) { o.onBeat('B2'); o.onComplete(); } }),
    getFlipRuntime: () => ({ openPieceMeshes: [{}, {}] }) };
  playRout(shell, 'r', () => done++);
  assert.ok(done === 1, 'B2 拍与演出收尾必须共用单次结算守卫');
  const rt = env.files.rt;
  if (!(hasId(rt, 'gameOverReported') && assignLike(rt, 'gameOverReported', true)
    && assignLike(rt, 'gameOverReported', false) && hasMemberLike(rt, 'this.gameOverReported'))) {
    throw new Error('FlipRuntime 须有本局终局浮层单次上报标记并在换局复位');
  }
};

const env = buildEnv();

console.log('── 象棋→陷棋三段式转场门禁 ──');
ok('普通态原地高飞 + 随机错峰 + 材质淡出（不缩小）', () => assertLaunchExit(env));
ok('终局残存破败棋子直接就地崩解（不复位/不缩小/不滑出）', () => assertBatteredCollapse(env));
ok('AN-15 两套崩解共存且职责分离：切玩法就地崩解 ≠ 对局终局溃散', () => assertTwoCollapseSystems(env));
ok('棋盘整体收缩 / 延伸，盘面格子渐隐渐显（红边随整体缩放）', () => assertTrueContract(env));
ok('空棋盘上 32 枚井盖随机错峰细腻落盖（含井口环同落）', () => { assertRandomSiloDrop(env); assertEmptyBoardSilo(env); });
ok('井盖整盖（含文字）随视角旋转，yaw 不被局部矩阵清掉', () => assertGlyphYaw(env));
ok('陷棋→象棋井盖随机掀离 + 棋子随机回落入场', () => assertReverseAnim(env));
ok('翻牌：井盖中缝分开与棋子升起同步，整座井（含井口环）消失', () => assertFlipReveal(env));
ok('终局浮层只上报一次（快关不再被演出收尾弹回）', () => assertGameOverOnce(env));
ok('三段顺序与终局回滚延后（陷阱向无串行空盘等待）', () => assertSequence(env));
ok('陷棋→象棋阶段②/③重叠交接：延伸首帧即起落、零空盘前置等待', () => assertOverlapHandoff(env));
ok('重叠交接共用 finishTransition 单次收尾且幂等防重入', () => assertSharedFinalization(env));
ok('D2=A 默认完整播 + 跳过与完整播终态逐项一致（行为断言）', () => assertSkipEquivalence());
ok('D2=A 跳过接线：Space/点击捕获、提示清理、只汇入同一 settle', () => assertSkipWiring(env));

okNegative('负样本：普通态起飞高度失守必须被拒', () => {
  rejectWith(launchViolations(env, { ...MODE_TRANSITION, launchHeight: 1 }), /起飞高度须足够高/);
});
okNegative('负样本：终局退回 dissolvePiece 整体缩小消失必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.trans.calls.push('animator.dissolvePiece');
  rejectWith(batteredCollapseViolations(badEnv), /不得复用整体缩小淡出的 dissolvePiece/);
});
okNegative('负样本（注入）：转场崩解改委托终局溃散（合并两套崩解）必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.trans.calls.push('this.hooks.playRoutEnd');
  rejectWith(twoCollapseViolations(badEnv), /职责分离/);
});
okNegative('负样本（注入）：RoutSequence 与转场崩解合并必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.rout.calls.push('collapseBatteredPiece');
  rejectWith(twoCollapseViolations(badEnv), /不得合并转场崩解/);
});
okNegative('负样本：终局演出已播完时 abort 复位必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.stage.identifiers = badEnv.files.stage.identifiers.filter(x => x !== 'hold');
  rejectWith(batteredCollapseViolations(badEnv), /不许 abort 复位/);
});
okNegative('负样本：棋盘退回整块 90° 翻转必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.rt.calls.push('playBoardFlip');
  rejectWith(trueContractViolations(badEnv), /禁用整块 90° 翻转/);
});
okNegative('负样本：棋盘不做 XZ 收缩必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.fns.foldContract.calls = badEnv.fns.foldContract.calls.filter(c => c !== 'oldBoard.scale.set');
  rejectWith(trueContractViolations(badEnv), /整体收缩/);
});
okNegative('负样本：逆向不做延伸或尺寸未复原必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.fns.foldExpand.calls = badEnv.fns.foldExpand.calls.filter(c => c !== 'newBoard.scale.set');
  rejectWith(trueContractViolations(badEnv), /向外延伸/);
});
okNegative('负样本：盘面格子无渐隐渐显（直接硬切）必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.flags.setFade = false;
  rejectWith(trueContractViolations(badEnv), /双盘格子须与收缩\/延伸进度严格同步交叉渐变/);
});
okNegative('负样本：红色长边恢复地下导轨（突现）必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.fold.identifiers.push('frameRail');
  rejectWith(trueContractViolations(badEnv), /常驻不透明代理连续形变/);
});
okNegative('负样本：井盖退回逐排固定波浪（洗牌失效）必须被拒', () => {
  assertRandomSiloDrop(env, { shuffleCells: arr => arr.slice(), siloDropDelay });
});
okNegative('负样本：井盖环预先出现（空棋盘失效）必须被拒', () => {
  const badEnv = structuredClone(env);
  badEnv.fns.setDropAll.assigned = badEnv.fns.setDropAll.assigned.map(a => String(a.target).includes('dropHidden') ? { ...a, literal: false } : a);
  rejectWith(emptyBoardViolations(badEnv), /全格隐藏为空棋盘/);
});
okNegative('负样本：井口环先于盖板贴盘必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.batch.identifiers = badEnv.files.batch.identifiers.filter(x => x !== 'STATIC_KEYS');
  rejectWith(emptyBoardViolations(badEnv), /整座井（含井口环）从高处一同显现/);
});
okNegative('负样本：局部矩阵复用 _q.identity() 清掉文字 yaw 必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.batch.identifiers = badEnv.files.batch.identifiers.filter(x => x !== '_qId');
  rejectWith(glyphYawViolations(badEnv), /局部矩阵不得清掉 yaw 四元数/);
});
okNegative('负样本：陷棋→象棋缺井盖/棋子状态退场必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.rt.calls = badEnv.files.rt.calls.filter(c => !c.endsWith('playFlipExit'));
  rejectWith(sequenceViolations(badEnv), /按当下棋子\/井盖状态退场/);
});
okNegative('负样本：翻转过的井盖不渐隐（残留井口环）必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.fns.flipCovers.calls = badEnv.fns.flipCovers.calls.filter(c => c !== 'batch.setWellFade');
  rejectWith(reverseAnimViolations(badEnv), /已翻\/空井口环渐隐/);
});
okNegative('负样本：dispose 释放已翻句柄时复位成可见盖板必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.batch.identifiers = badEnv.files.batch.identifiers.filter(x => x !== 'opened');
  rejectWith(reverseAnimViolations(badEnv), /已翻开井盖释放句柄时须保持消隐/);
});
okNegative('负样本：井盖开完才升起棋子（串行）必须被拒', () => {
  const badEnv = structuredClone(env);
  const seq = badEnv.files.rt.events.filter(e => e !== 'call:silo.open');
  const addAt = seq.indexOf('call:animator.add');
  if (addAt >= 0) seq.splice(addAt, 0, 'call:silo.open'); else seq.push('call:silo.open');
  badEnv.files.rt.events = seq;
  rejectWith(flipRevealViolations(badEnv), /同帧并行/);
});
okNegative('负样本：翻盖后井口环不消失必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.files.batch.members = badEnv.files.batch.members.filter(m => !m.includes('wellScale'));
  rejectWith(flipRevealViolations(badEnv), /井口环\/井底须与盖瓣同步收没/);
});
okNegative('负样本（注入）：终局浮层 B2 与收尾重复上报必须被拒', () => {
  assertGameOverOnce(env, (shell, _winner, onComplete) => {
    const o = { onBeat(b) { if (b === 'B2') onComplete(); }, onComplete };
    shell.getRoutSequence().play(o);
  });
});
okNegative('负样本：终局未先崩解破败棋子就飞井盖必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.fns.flipExit.identifiers = badEnv.fns.flipExit.identifiers.filter(x => x !== 'isEndgame');
  rejectWith(reverseAnimViolations(badEnv), /陷棋终局须先破败棋子在原地崩解/);
});
okNegative('负样本：棋子入场缩小或固定排队必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.fns.enter.members.push('mesh.scale');
  rejectWith(reverseAnimViolations(badEnv), /保持原尺寸不缩小/);
});
okNegative('负样本（注入）：恢复「等延伸完全结束才下落」串行空盘必须被拒', () => {
  assertOverlapHandoff(env, { ...MODE_TRANSITION, enterOverlapAt: 0.08 });
});
okNegative('负样本（注入）：延伸后延接棒留下空盘前置等待必须被拒', () => {
  assertOverlapHandoff(env, { ...MODE_TRANSITION, enterOverlapAt: 0.08 });
});
okNegative('负样本（注入）：首批入场恢复前置延迟必须被拒', () => {
  assertOverlapHandoff(env, { ...MODE_TRANSITION, enterLeadDelay: 0.3 });
});
okNegative('负样本（注入）：入场错峰窗放宽回串行长窗必须被拒', () => {
  assertOverlapHandoff(env, { ...MODE_TRANSITION, enterDelayMax: 0.52 });
});
okNegative('负样本（注入）：延伸/入场各自提前结算而非共用收尾必须被拒', () => {
  const badEnv = structuredClone(env); badEnv.fns.switchMode.identifiers = badEnv.fns.switchMode.identifiers.filter(x => x !== 'settle');
  rejectWith(sharedFinalizationViolations(badEnv), /共用 finishTransition|汇合|收尾/);
});
okNegative('负样本（注入）：跳过另起终态路径（直改 transitioning/输入）必须被拒', () => {
  const badEnv = structuredClone(env);
  badEnv.files.rt.calls = badEnv.files.rt.calls.filter(c => !c.endsWith('finishModeTransitionTweens'));
  badEnv.files.rt.strings = badEnv.files.rt.strings.filter(s => !s.includes('finishModeTransitionTweens'));
  badEnv.files.rt.templates = badEnv.files.rt.templates.filter(s => !s.includes('finishModeTransitionTweens'));
  rejectWith(skipWiringViolations(badEnv, badEnv.files.trans, badEnv.files.skipUi, badEnv.html, badEnv.files.rt), /只能快进同一补间链/);
});
okNegative('负样本（注入）：跳过漏调 settle / 重复收尾必须被拒', () => { assertSkipEquivalence({ bypassSettle: true }); });
okNegative('负样本（注入）：跳过只走 onComplete 不还原位置/材质必须被拒', () => {
  assertSkipEquivalence({}, anim => {
    for (const tw of anim.tweens.slice()) { if (tw.dead) continue; tw.dead = true; if (tw.onComplete) tw.onComplete(); }
    return 3;
  });
});
okNegative('负样本（注入）：finishTransition 漏卸跳过监听/提示必须被拒', () => {
  const badEnv = structuredClone(env);
  badEnv.fns.finishTransition.calls = badEnv.fns.finishTransition.calls.filter(c => !c.endsWith('detachTransitionSkip'));
  rejectWith(skipWiringViolations(badEnv, badEnv.files.trans, badEnv.files.skipUi, badEnv.html, badEnv.files.rt), /卸载跳过监听/);
});

console.log(`── 三段转场门禁：正 ${pos} / 负 ${neg} / 失败 ${fail} ──`);
if (fail) process.exitCode = 1;
