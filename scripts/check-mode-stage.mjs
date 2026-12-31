/**
 * check-mode-stage.mjs —— 多玩法共享舞台 / 棋子表现基线门禁（G-07 / T-18 迁移，2026-12-27）
 *
 * 判据口径变更：main.ts 整段源码扫描 → src/render/stageReset.ts 依赖注入行为断言 + 窄接线锚点。
 * 锁定「对局中切玩法 + 走一步认输再切玩法 + 连续多局」极端序列的三类根因：
 *  ① 败方将/帅终局歪倒（RoutSequence 漏存 king + 动态抓错棋子）
 *  ② 缓存棋子未复位 / 重复（缺出厂表现基线与缓存完整性校验）
 *  ③ 执红先手无法走棋（共享舞台无单一复位契约 + 转场期全局菜单重入）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capturePiecePoseBaseline, resetPiecePresentation } from '../src/render/piecePose.ts';
import {
  resetSharedStageOnStage, shouldThrottleIdle, isTransitionTween, TRANSITION_TWEEN_TAGS
} from '../src/render/stageReset.ts';
import {
  isXiangqiCacheValid, restoreXiangqiBoard, isXiangqiBoardInitial
} from '../src/core/flip/xiangqiBoardRestore.ts';
import { createModeSessionDescriptors } from '../src/core/modeSessions.ts';
import { planMatchBoardReset, planMatchNetResetFields } from '../src/core/matchResetPolicy.ts';
import {
  planFrameTiming, shouldSyncChatSeats, shouldDriveChatHandshake,
  shouldRefreshUndoOnBusyFall, shouldLogLoopError
} from '../src/core/loopFramePolicy.ts';
// 阶段 3 / T-50（D1=A）：逐棋子帧动画共用入口的行为断言 + 注入式负样本
import {
  animatePieceFrame, buildPieceFrameContext, pieceFrameIndex,
  isPieceInMotion, idleLeanFor, idlePhaseFor, gaitRampK, shouldSkipPieceFrame
} from '../src/render/animatePieceFrame.ts';

const ROOT = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const MAIN = read('src/main.ts');
const RT = read('src/flipRuntime.ts');
const PIECE_FRAME = read('src/render/animatePieceFrame.ts');
const ROUT = read('src/render/combat/routSequence.ts');
const PROCRIG = read('src/render/procRig.ts');
const FACTORY = read('src/render/pieceFactory.ts');
const SESSION = read('src/core/modeSession.ts');

let pos = 0, neg = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ [pos] ' + name); }
  catch (e) { fail++; console.error('  ❌ [pos] ' + name + '\n     ' + (e.stack || e.message)); }
}
function okNegative(name, fn) {
  try { fn(); fail++; console.error('  ❌ [neg] ' + name + '（负样本未触发拒绝）'); }
  catch (e) { neg++; console.log('  ✅ [neg] ' + name); }
}
function fnBody(src, name) {
  const at = src.indexOf('function ' + name + '(');
  const start = at >= 0 ? at : src.indexOf('async ' + name + '(');
  assert.ok(start >= 0, '找不到函数 ' + name);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('找不到 ' + name + ' 结束');
}

console.log('── 多玩法共享舞台与棋子表现基线门禁 ──');

ok('piecePose 捕获/恢复出厂骨骼、朝向、材质与瞬态标记（真实对象行为验证）', () => {
  const vec = (x = 0, y = 0, z = 0) => ({ x, y, z, set(a, b, c) { this.x = a; this.y = b; this.z = c; } });
  const hips = { rotation: vec(), position: vec(0, 1, 0), scale: vec(1, 1, 1) };
  const crown = { rotation: vec(), position: vec(), scale: vec(1, 1, 1) };
  const origMat = { color: { hex: 0xabcdef, getHex() { return this.hex; }, setHex(h) { this.hex = h; } } };
  const desatMat = { color: { hex: 0x555555, getHex() { return this.hex; }, setHex(h) { this.hex = h; } } };
  const mesh = { isMesh: true, material: origMat };
  const orient = { rotation: vec() };
  const idleGroup = { rotation: vec() };
  const root = {
    rotation: vec(), position: vec(3, 0, 4), scale: vec(1, 1, 1),
    userData: { subGroups: { hips, crown }, _orient: orient, _idleGroup: idleGroup, _busy: true, __homeY: 0.2 },
    traverse(fn) { fn(mesh); }
  };
  capturePiecePoseBaseline(root);
  hips.rotation.z = 0.59; hips.position.y = 0.7; crown.rotation.z = 0.26;
  orient.rotation.y = 1.2; idleGroup.rotation.x = 0.3;
  root.rotation.set(0.2, 0.3, 0.4); root.position.set(9, 0, 9); root.scale.set(0.8, 0.8, 0.8);
  mesh.material = desatMat; origMat.color.setHex(0x333333);
  resetPiecePresentation(root, { x: -2, z: 1.5 });
  assert.equal(hips.rotation.z, 0);
  assert.equal(hips.position.y, 1);
  assert.equal(crown.rotation.z, 0);
  assert.equal(orient.rotation.y, 0);
  assert.equal(idleGroup.rotation.x, 0);
  assert.equal(origMat.color.getHex(), 0xabcdef);
  assert.equal(mesh.material, origMat);
  assert.equal(root.position.x, -2);
  assert.equal(root.position.z, 1.5);
  assert.equal(root.rotation.z, 0);
  assert.equal(root.scale.x, 1);
  assert.equal(root.userData._busy, false);
});

/** 依赖注入的共享舞台行为断言（取代 fnBody(MAIN,'resetSharedStage') 文本扫描） */
function makeStageDeps(overrides = {}) {
  const log = [];
  const base = {
    routSequence: {
      active: true, hold: false,
      releaseWorldTime() { log.push('rout.releaseWorldTime'); },
      abort() { log.push('rout.abort'); }
    },
    combatDirector: { isBusy: true, abort() { log.push('combat.abort'); } },
    animator: {
      killAll(_reset, keep) { log.push(keep ? 'killAll:keep' : 'killAll:all'); },
      timeScale: 2,
      unhover() { log.push('animator.unhover'); }
    },
    sceneSys: {
      clearCombatLight() { log.push('clearCombatLight'); },
      invalidateShadow(reason) { log.push('invalidateShadow:' + reason); }
    },
    hardHideSummons() { log.push('hardHideSummons'); },
    effects: { clearAll() { log.push('effects.clearAll'); } },
    aiEngine: { cancel() { log.push('ai.cancel'); } },
    setAiBusy(v) { log.push('aiBusy=' + v); },
    setAiCooldown(v) { log.push('aiCooldown=' + v); },
    input: { reset() { log.push('input.reset'); } },
    hoverMesh: { id: 'hover' },
    setHoverMesh(v) { log.push('hoverMesh=' + (v ? 'set' : 'null')); },
    followCam: { clearTarget() { log.push('followCam.clearTarget'); } },
    setGameOver(v) { log.push('gameOver=' + v); },
    setLastGameOverInfo(v) { log.push('lastGameOverInfo=' + (v ? 'set' : 'null')); },
    setRenderGs(v) { log.push('renderGs=' + (v && v.id)); },
    gs: { id: 'gs' },
    netClearUndoPending() { log.push('netClearUndoPending'); },
    netQueue: ['pending'],
    hud: { hideGameOver() { log.push('hud.hideGameOver'); } },
    refreshChatGate() { log.push('refreshChatGate'); },
    isTransitioning: () => false
  };
  return { deps: { ...base, ...overrides }, log };
}

function assertStageReset(resetFn = resetSharedStageOnStage) {
  const { deps, log } = makeStageDeps();
  resetFn(deps, 'unit-reason');
  assert.deepEqual(log, [
    'rout.abort', 'combat.abort', 'killAll:all', 'clearCombatLight', 'hardHideSummons',
    'effects.clearAll', 'ai.cancel', 'aiBusy=false', 'aiCooldown=0', 'input.reset',
    'animator.unhover', 'hoverMesh=null', 'followCam.clearTarget',
    'gameOver=false', 'lastGameOverInfo=null', 'renderGs=gs',
    'netClearUndoPending', 'hud.hideGameOver', 'refreshChatGate', 'invalidateShadow:unit-reason'
  ], '共享舞台复位顺序与动作集合必须完整');
  assert.equal(deps.animator.timeScale, 1);
  assert.equal(deps.netQueue.length, 0);
  return { deps, log };
}

function assertStageResetOptions(resetFn = resetSharedStageOnStage) {
  // keepRoutPose：终局态切玩法只交还世界时间，绝不 abort 复位
  {
    const { deps, log } = makeStageDeps();
    resetFn(deps, 'keep', { keepRoutPose: true });
    assert.equal(log.includes('rout.releaseWorldTime'), true, 'keepRoutPose 须交还世界时间');
    assert.equal(log.includes('rout.abort'), false, 'keepRoutPose 不得 abort 破败姿态');
  }
  // 转场中保留三类补间；forceKillBoardFlip 才强杀
  {
    const a = makeStageDeps({ isTransitioning: () => true });
    resetFn(a.deps, 'trans');
    assert.equal(a.log.includes('killAll:keep'), true, '转场中须保留补间');
    const b = makeStageDeps({ isTransitioning: () => true });
    resetFn(b.deps, 'kill', { forceKillBoardFlip: true });
    assert.equal(b.log.includes('killAll:all'), true, '主动发起新转场须强杀旧补间');
  }
  assert.deepEqual(TRANSITION_TWEEN_TAGS, ['board-flip', 'board-fold', 'mode-transition']);
  for (const tag of TRANSITION_TWEEN_TAGS) assert.equal(isTransitionTween({ tag }), true);
  assert.equal(isTransitionTween({ tag: 'other' }), false);
  assert.equal(isTransitionTween(null), false);
}

function assertThrottleIdle(fn = shouldThrottleIdle) {
  const base = { pm: { id: 'p' }, inMotion: false, selMesh: null, pieceSide: 'b', turnSide: 'r', idleFrame: 1 };
  assert.equal(fn(base), true, '非行棋方奇数帧应整组跳过');
  assert.equal(fn({ ...base, idleFrame: 0 }), false, '偶数帧不跳过');
  assert.equal(fn({ ...base, pieceSide: 'r' }), false, '行棋方不跳过');
  assert.equal(fn({ ...base, selMesh: base.pm }), false, '选中棋子不跳过');
  assert.equal(fn({ ...base, inMotion: true }), false, '演出中棋子不跳过');
  assert.equal(fn({ ...base, pm: null }), false, '空棋子不跳过');
  assert.equal(fn({ ...base, pieceSide: undefined }), false, '缺 userData.pieceSide 的棋子不得抛错或误节流');
}

ok('共享舞台单一复位契约覆盖演出/输入/AI/特效/终局标志（行为断言）', () => {
  assertStageReset();
  assertStageResetOptions();
  // 窄锚点：所有换局/换玩法路径必须走 resetSharedStage，flipRuntime hooks 必须提供该入口
  const HOOKS = read('src/core/flip/runtimeHooks.ts');
  for (const site of [
    fnBody(RT, 'switchMode'),
    HOOKS.slice(HOOKS.indexOf('resetXiangqiBoard: ('), HOOKS.indexOf('syncControls:')),
    fnBody(MAIN, 'doResetLocalXiangqi'),
    fnBody(MAIN, 'resetBoardForMatch'),
    HOOKS.slice(HOOKS.indexOf('onGameReset: ('), HOOKS.indexOf('playCombatMove:'))
  ]) assert.ok(site.includes('resetSharedStage(') || site.includes('restoreXiangqiBoard('),
    '所有换局/换玩法路径必须走 resetSharedStage（含 restoreXiangqiBoard 薄壳委托）');
  assert.ok(fnBody(MAIN, 'resetSharedStage').includes('resetSharedStageOnStage('), 'main 须走薄壳委托');
});

ok('待机节流整组同进同退（行为断言 + 顺序锚点）', () => {
  assertThrottleIdle();
  // T-50 等价同步：逐棋子动画段外迁到共用 animatePieceFrame，原主循环锚点平移到共用模块
  const loop = MAIN.slice(MAIN.indexOf('function startLoop('));
  assert.ok(loop.includes('animatePieceFrame(pm, fc)') && loop.includes('const fc = _pieceFrameCtx;'),
    '主循环须走共用 animatePieceFrame 入口（P5：逐子复用同一帧上下文对象，零每帧分配）');
  assert.ok(PIECE_FRAME.includes('shouldThrottleIdle({'), '共用动画模块须走节流判据导出');
  assert.ok(PIECE_FRAME.indexOf('shouldThrottleIdle({') < PIECE_FRAME.indexOf('deps.tickIdle(pm, ctx.tIdle'),
    '节流判据必须在 tickIdle 之前，跳过时连 vignette 层一起跳过');
  assert.ok(PIECE_FRAME.includes('if (skip) { markSkipped(ctx); return; }')
    && PIECE_FRAME.includes("ctx.deps.markOrder('tickIdle', ctx.index)"),
    '跳过整组时仍须保留顺序标记');
  assert.ok(!PIECE_FRAME.includes('const isTurnSide ='),
    '禁止只在状态分支隔帧跳过 applyIdleForPiece（与 tickIdle 写同一根骨会抽动）');
});

ok('procRig / pieceFactory 均在 subGroups 装配完成后捕获出厂基线', () => {
  assert.ok(PROCRIG.includes('capturePiecePoseBaseline(root)'), 'procRig 必须捕获基线');
  assert.ok(PROCRIG.indexOf('root.userData.subGroups =') < PROCRIG.indexOf('capturePiecePoseBaseline(root)'),
    'procRig 捕获须晚于 subGroups 装配');
  assert.ok(FACTORY.includes('capturePiecePoseBaseline(group)'), 'pieceFactory 必须捕获基线');
  assert.ok(FACTORY.indexOf('group.userData.subGroups = {}') < FACTORY.indexOf('capturePiecePoseBaseline(group)'),
    'pieceFactory 捕获须晚于 subGroups 装配');
});

ok('RoutSequence 完整存档并回滚败方将/帅，且不动态抓错棋子（窄锚点）', () => {
  assert.ok(ROUT.includes('savedKing: SavedState | null = null'), '必须单独保存败方 king 状态');
  assert.ok(ROUT.includes('this.savedKing = this.kingPiece ? this.saveState(this.kingPiece) : null'),
    'play 必须保存 king 出厂姿态');
  assert.ok(ROUT.includes('if (this.savedKing) this.restoreState(this.savedKing)'),
    'abort 必须回滚 king 姿态');
  assert.ok(ROUT.includes("setBattleBannerAngle?.('r', 0)") && ROUT.includes("setBattleBannerAngle?.('b', 0)"),
    'abort 必须复位两方战旗角度');
  assert.ok(!ROUT.includes('this.deps.getPieces?.()'), 'applyKingAndFlags 不得动态抓棋子（会抓到已摘下的缓存棋子）');
  assert.ok(ROUT.includes('const king = this.kingPiece;') && ROUT.includes('king.parent'),
    'applyKingAndFlags 必须锁定本场 king 且仅写在场棋子');
  assert.ok(ROUT.includes('this.kingPiece === piece'), 'isOwned 必须包含 king');
  const finish = ROUT.slice(ROUT.indexOf('private finish('), ROUT.indexOf('private saveState('));
  assert.ok(finish.includes('this.active = false'), 'finish 必须交还世界时间（active=false），否则后续切玩法补间永久冻结');
  assert.ok(ROUT.includes('get hold(): boolean'), '须有 hold 判据保住终态姿态而不冻结世界时间');
  assert.ok(MAIN.includes('const routHold = !!(routSequence && routSequence.hold)')
    && MAIN.includes('const _routOwnedPiece = (p: any): boolean => !!routSequence && routSequence.isOwned(p)')
    && MAIN.includes('routHold ? _routOwnedPiece : null')
    && PIECE_FRAME.includes('ctx.routHold && ctx.routOwned && ctx.routOwned(pm)'),
    '主循环须用 routHold 跳过 idle（经共用模块 isOwned 早退），用 routActive 拆 dt');
  assert.ok(read('src/render/boardFlip.ts').includes("_handle.tag = 'board-flip'")
    && RT.includes("resetSharedStage('mode-switch', { forceKillBoardFlip: true"),
    '转场中复位须保留 board-flip/board-fold/mode-transition 补间（判据见 stageReset.isTransitionTween），主动发起新转场才强杀');
});

/** 缓存复挂与严格初始校验的行为断言（负样本注入同一组函数） */
function makeCacheDeps(opts = {}) {
  const log = [];
  const pg = {
    children: [],
    remove(c) { const i = pg.children.indexOf(c); if (i >= 0) pg.children.splice(i, 1); log.push('remove'); },
    add(c) { c.parent = pg; pg.children.push(c); log.push('add'); }
  };
  let meshGrid = [];
  const net = { matchSession: opts.matchSession || null, controller: null };
  let gs = { history: [] };
  const hud = { hideGameOver() { log.push('hideGameOver'); }, syncAll() { log.push('syncAll'); } };
  const deps = {
    FILES: 9, RANKS: 10, RED: 'r',
    resetSharedStage(reason) { log.push('reset:' + reason); },
    netMode: () => !!opts.netMode,
    getMatchSession: () => net.matchSession,
    createGameState: firstSide => { log.push('create:' + firstSide); gs = { history: [], firstSide }; return gs; },
    setGs: v => { gs = v; }, getGs: () => gs, setRenderGs: () => {},
    getController: () => net.controller, getNet: () => net,
    netClearUndoPending() { log.push('netClearUndoPending'); },
    setPieceMeshes: v => { meshGrid = v; },
    getPieceMeshes: () => meshGrid,
    getHud: () => hud, getSceneSys: () => ({ piecesGroup: pg, invalidateShadow() { log.push('invalidateShadow'); } }),
    toWorld: (f, r) => ({ x: f, z: r }),
    resetPiecePresentation(m, w) { log.push('resetPose'); m.userData.poseReset = true; },
    hardHideSummons() { log.push('hardHideSummons'); },
    rebuildPieces() { log.push('rebuildPieces'); },
    updateCheckRing() { log.push('updateCheckRing'); },
    setCurrentLodFar: () => {}
  };
  return { deps, log, pg, net, getGs: () => gs };
}
function makeValidCache(deps) {
  const out = [];
  for (let f = 0; f < deps.FILES; f++) for (let r = 0; r < deps.RANKS; r++) {
    out.push({ userData: { cell: { file: f, rank: r }, __poseBaseline: true } });
  }
  return out;
}
function toMeshGrid(deps, cache) {
  const grid = [];
  for (let f = 0; f < deps.FILES; f++) grid[f] = cache.slice(f * deps.RANKS, (f + 1) * deps.RANKS);
  return grid;
}
function assertCacheRestore(cacheValidFn = isXiangqiCacheValid, restoreFn = restoreXiangqiBoard) {
  const { deps, log, pg } = makeCacheDeps();
  const cache = makeValidCache(deps);
  assert.equal(cacheValidFn(deps, cache), true, '32 枚唯一且带出厂基线的缓存须有效');
  assert.equal(cacheValidFn(deps, cache.slice(0, 31)), false, '缺 1 枚须失效');
  assert.equal(cacheValidFn(deps, cache.map((m, i) => i === 5 ? cache[4] : m)), false, '重复格位须失效');
  assert.equal(cacheValidFn(deps, cache.map((m, i) => i === 5 ? { userData: { cell: m.userData.cell } } : m)), false, '缺出厂基线须失效');
  restoreFn(deps, cache);
  assert.equal(log.includes('reset:xiangqi-reset'), true);
  assert.equal(log.includes('create:r'), true, '单机默认红先');
  assert.equal(log.filter(x => x === 'resetPose').length, deps.FILES * deps.RANKS,
    '复挂全部槽位均须恢复出厂表现');
  assert.equal(log.includes('rebuildPieces'), false, '缓存有效时不得全量重建');
  assert.equal(log.includes('updateCheckRing'), true, '切回象棋须刷新将军环');
  // 缓存失效 → 回退全量重建
  const bad = makeCacheDeps();
  restoreFn(bad.deps, [cache[0]]);
  assert.equal(bad.log.includes('rebuildPieces'), true, '缓存失效须回退全量重建');
  // 联机轮红先手
  const netMode = makeCacheDeps({ netMode: true, matchSession: { sideToMove: () => 'b' } });
  netMode.net.controller = { replaceGame(g) { netMode.log.push('replaceGame'); } };
  restoreFn(netMode.deps, makeValidCache(netMode.deps));
  assert.equal(netMode.log.includes('create:b'), true, '联机先手须从 matchSession.sideToMove() 派生');
  assert.equal(netMode.log.includes('replaceGame'), true, 'controller 须 replaceGame');
  assert.ok(pg !== null);
}
function assertStrictInitial(initialFn = isXiangqiBoardInitial) {
  const okCase = makeCacheDeps();
  const cache = makeValidCache(okCase.deps);
  cache.forEach(c => okCase.pg.add(c));
  okCase.deps.setPieceMeshes(toMeshGrid(okCase.deps, cache));
  assert.equal(initialFn(okCase.deps), true, '90 子节点 + 全槽唯一归属须通过初始校验');
  const dirty = makeCacheDeps();
  cache.forEach(c => dirty.pg.add(c));
  dirty.deps.setPieceMeshes(toMeshGrid(dirty.deps, cache.map((m, i) => i === 0 ? { userData: { cell: { file: 9, rank: 0 } } } : m)));
  assert.equal(initialFn(dirty.deps), false, '格位越界须拒绝');
  const hist = makeCacheDeps();
  hist.getGs().history.push({});
  assert.equal(initialFn(hist.deps), false, '非空历史不得视为初始态');
}

ok('切玩法摘引用 + 严格初始校验 + 缓存完整性与表现基线复位（行为断言）', () => {
  assert.ok(RT.includes('this.hooks.clearXiangqiVisualCache()'), '进入陷棋必须摘 pieceMeshes 引用');
  const HOOKS = read('src/core/flip/runtimeHooks.ts');
  assert.ok(HOOKS.includes('clearXiangqiVisualCache: shell.clearXiangqiVisualCache'),
    'hooks 必须提供 clearXiangqiVisualCache');
  assert.ok(HOOKS.includes('restoreXiangqiBoard(boardDeps') && HOOKS.includes('isXiangqiBoardInitial(boardDeps)'),
    'hooks 工厂须委托棋盘缓存复挂/初始校验模块');
  assertCacheRestore();
  assertStrictInitial();
});

ok('ModeSession 转场忙守卫杜绝重入（窄锚点）', () => {
  assert.ok(SESSION.includes('isBusy?(): boolean;'), 'ModeSession 契约须声明 isBusy');
  assert.ok(fnBody(MAIN, 'doReset').includes('active?.isBusy?.()'), 'doReset 须检查转场忙');
  assert.ok(fnBody(MAIN, 'doResign').includes('active?.isBusy?.()'), 'doResign 须检查转场忙');
  const flipRuntime = { transitioning: true };
  const deps = {
    netMode: () => false, getNet: () => ({ modeRole: null, halted: false, historyBaseline: 0 }),
    getGameOver: () => false, getGs: () => ({ history: [] }),
    getModeRegistry: () => ({ nonDefaultActive: () => flipRuntime.active ? { id: 'flip' } : null }),
    getFlipRuntime: () => flipRuntime, getHud: () => ({ showToast() {}, hideGameOver() {} }),
    getAnimator: () => ({ killAll() {} }),
    netNextGame() {}, doResetLocalXiangqi() {}, doNetNextGameXiangqi() {}, doResignXiangqi() {}
  };
  const sessions = createModeSessionDescriptors(deps);
  assert.equal(sessions.length, 2, '须注册两个玩法会话');
  assert.ok(sessions.every(s => s.isBusy?.() === true), '两个玩法会话均须声明转场忙 isBusy');
  flipRuntime.transitioning = false;
  assert.ok(sessions.every(s => s.isBusy?.() === false), '转场结束后 isBusy 须解除');
});

/** 负样本用独立判据函数：坏实现必须让异常冒泡给 okNegative（不嵌套 assert.throws） */
function assertRoutKingAndFinish(rout) {
  assert.ok(rout.includes('this.savedKing = this.kingPiece ? this.saveState(this.kingPiece) : null;'),
    '必须保存败方 king 出厂姿态');
  const finish = rout.slice(rout.indexOf('private finish('), rout.indexOf('private saveState('));
  assert.ok(finish.includes('this.active = false'), 'finish 必须交还世界时间');
}

// —— 负样本守恒：坏实现注入同一断言函数，全部必须被拒 ——
okNegative('负样本：resetSharedStage 漏清 aiBusy 必须被拒', () => {
  const leaky = (deps, reason, opts) => {
    deps.setAiBusy = () => { /* 漏清 aiBusy */ };
    return resetSharedStageOnStage(deps, reason, opts);
  };
  assertStageReset(leaky);
});
okNegative('负样本：keepRoutPose 仍 abort 破败姿态必须被拒', () => {
  const leaky = (deps, reason, opts) => resetSharedStageOnStage(deps, reason, { ...opts, keepRoutPose: false });
  assertStageResetOptions(leaky);
});
okNegative('负样本：forceKillBoardFlip 未强杀转场补间必须被拒', () => {
  const leaky = (deps, reason) => resetSharedStageOnStage(deps, reason, { forceKillBoardFlip: false });
  assertStageResetOptions(leaky);
});
okNegative('负样本：节流忽略 idleFrame（非整组同进同退）必须被拒', () => {
  const leaky = i => !!i.pm && !i.inMotion && i.pm !== i.selMesh && i.pieceSide !== i.turnSide;
  assertThrottleIdle(leaky);
});
okNegative('负样本：节流漏掉选中/演出中保护必须被拒', () => {
  const leaky = i => !!i.pm && i.pieceSide !== i.turnSide && (i.idleFrame & 1) === 1;
  assertThrottleIdle(leaky);
});
okNegative('负样本：RoutSequence 漏存 king / finish 不交还世界时间必须被拒（窄锚点）', () => {
  const r = ROUT.replace('this.savedKing = this.kingPiece ? this.saveState(this.kingPiece) : null;', 'this.savedKing = null;')
    .replace('    this.active = false;\n    try { this.deps.onComplete?.(skipped); }', '    try { this.deps.onComplete?.(skipped); }');
  assertRoutKingAndFinish(r);
});
okNegative('负样本：缓存复挂漏恢复出厂表现基线必须被拒', () => {
  const leaky = (deps, cache) => {
    const orig = deps.resetPiecePresentation;
    deps.resetPiecePresentation = () => { void orig; };
    return restoreXiangqiBoard(deps, cache);
  };
  assertCacheRestore(isXiangqiCacheValid, leaky);
});
okNegative('负样本：严格初始校验漏查格位归属必须被拒', () => {
  const leaky = d => d.getGs().history.length === 0 && d.getSceneSys().piecesGroup.children.length === d.FILES * d.RANKS;
  assertStrictInitial(leaky);
});

// ── T-33：对局复位纯决策（matchResetPolicy）行为断言 + 注入式负样本 ──
const NET_RESET_FIELDS = { gameRecorded: false, lastScoreDigest: null, historyBaseline: 0, halted: false };

/**
 * 同一判据函数：正样本走真实实现，负样本注入坏策略 / 坏输入 / 坏接线，
 * 任何漂移都必须抛错报警（含 flip / xiangqi 分支、toast 派生、清零同源、首行锚点）。
 */
function assertMatchResetPolicy(
  planFn = planMatchBoardReset,
  fieldsFn = planMatchNetResetFields,
  mainSrc = MAIN,
  inputTransform = x => x
) {
  // 1) flip 分支：只返回纯标签，不携带 side / toastText，不重建 9×10 GameState
  assert.deepEqual(planFn(inputTransform({ flipActive: true, side: 'b', gameIndex: 3, redSeatName: '房主' })),
    { kind: 'flip' }, 'flip 分支须只返回 {kind:flip}，不重建 9×10 GameState');
  assert.deepEqual(planFn(inputTransform({ flipActive: true, side: 'r', gameIndex: 1, redSeatName: '客人' })),
    { kind: 'flip' }, 'flip 分支须与局号/执红座位无关');

  // 2) xiangqi 分支：side 透传 + toast 文案随局号与执红座位派生（逐字等价）
  for (const [side, gameIndex, redSeatName] of [
    ['r', 1, '房主'], ['b', 2, '客人'], ['r', 7, '张三']
  ]) {
    assert.deepEqual(planFn(inputTransform({ flipActive: false, side, gameIndex, redSeatName })), {
      kind: 'xiangqi', side, toastText: `第 ${gameIndex} 局开始：${redSeatName}执红先走`
    }, 'xiangqi 分支 side / toast 文案须逐字等价');
  }

  // 3) 清零字段完整且两路径同源（单一真源、可复现）
  const fields = fieldsFn();
  assert.deepEqual(fields, NET_RESET_FIELDS, '联机清零字段须四项完整且值固定');
  assert.deepEqual(Object.keys(fields).sort(), ['gameRecorded', 'halted', 'historyBaseline', 'lastScoreDigest'],
    '联机清零字段不得多/少键');
  assert.deepEqual(fieldsFn(), fields, '同一策略重复调用须完全可复现');

  // 4) 接线锚点：首行 resetSharedStage + 两分支同源清零 + 副作用顺序
  const body = fnBody(mainSrc, 'resetBoardForMatch');
  const lines = body.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//'));
  assert.equal(lines[1], "resetSharedStage('net-match-reset');",
    "resetBoardForMatch 首行须保留 resetSharedStage('net-match-reset')");
  assert.ok(body.includes('planMatchBoardReset({'), '须委托 planMatchBoardReset');
  assert.equal((body.match(/planMatchNetResetFields\(\)/g) || []).length, 1,
    '两条路径须共用同一次 planMatchNetResetFields 调用');
  for (const key of Object.keys(NET_RESET_FIELDS)) {
    assert.equal((body.match(new RegExp(`net\\.${key} = netReset\\.${key};`, 'g')) || []).length, 2,
      `net.${key} 须在 flip / xiangqi 两分支同源清零`);
  }
  const atStage = body.indexOf("resetSharedStage('net-match-reset')");
  const atPlan = body.indexOf('planMatchBoardReset({');
  const atExitReview = body.indexOf('exitReviewIfActive()');
  const atFlip = body.indexOf("if (plan.kind === 'flip')");
  const atFlipReset = body.search(/flipRuntime!?\.resetLocalGame\(\)/);
  assert.ok(atStage < atPlan && atPlan < atExitReview && atExitReview < atFlip && atFlip < atFlipReset,
    '复位副作用顺序须与 HEAD 逐字等价');
  const flipBranch = body.slice(atFlip, body.indexOf('return;', atFlip));
  assert.ok(/flipRuntime!?\.resetLocalGame\(\)/.test(flipBranch), 'flip 分支须调用 flipRuntime.resetLocalGame()');
  assert.ok(!flipBranch.includes('new GameState('), 'flip 分支不得重建 9×10 GameState');
  assert.ok(body.includes('gs = new GameState(undefined, plan.side);'),
    'xiangqi 分支须按 plan.side 重建 GameState');
  assert.ok(body.includes("hud.showToast(plan.toastText, 'success', 3);"),
    "xiangqi 分支 toast 文案/类型/时长须委托策略并保持 'success'/3 秒");
  assert.ok(!body.includes('局开始：'), 'toast 文案不得残留在 main.ts（单一真源在 core）');
  assert.ok(fnBody(mainSrc, 'startNextGameLocal').includes('resetBoardForMatch(ms.sideToMove(), ms);'),
    'startNextGameLocal 须零改动继续走同一复位入口');
}

function okNeg(name, re, fn) {
  ok('neg: ' + name, () => assert.throws(fn, re));
}
const resetBody = () => fnBody(MAIN, 'resetBoardForMatch');

ok('matchResetPolicy 正样本①：flip 与 xiangqi 分支 + 清零字段 + 首行接线锚点', () =>
  assertMatchResetPolicy());
ok('matchResetPolicy 正样本②：toast 随局号与执红座位派生（输入冻结注入同一判据）', () =>
  assertMatchResetPolicy(p => planMatchBoardReset(p), planMatchNetResetFields, MAIN, Object.freeze));
ok('matchResetPolicy 正样本③：JSON 往返输入不改判定（同一判据函数）', () =>
  assertMatchResetPolicy(p => planMatchBoardReset(JSON.parse(JSON.stringify(p)))));
ok('matchResetPolicy 正样本④：核心层零 three/DOM/入口依赖 + main 唯一导入接线', () => {
  assert.match(MAIN, /import \{ planMatchBoardReset, planMatchNetResetFields \} from '\.\/core\/matchResetPolicy\.ts';/);
  const code = read('src/core/matchResetPolicy.ts').replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.equal(/three|main\.ts|flipRuntime\.ts|hud\.ts|document\.|window\./.test(code), false,
    '对局复位策略不得依赖 three/DOM/入口/表现层');
  assert.deepEqual([...code.matchAll(/\bfrom\s+'([^']+)'/g)].map(m => m[1]), [],
    '对局复位策略须自洽零 import');
});

okNeg('坏策略：flip 分支误判为 xiangqi 必须被拒', /flip 分支须只返回/,
  () => assertMatchResetPolicy(p => planMatchBoardReset({ ...p, flipActive: false })));
okNeg('坏输入：flipActive 被污染为非迷阵态必须被拒', /flip 分支须只返回/,
  () => assertMatchResetPolicy(planMatchBoardReset, planMatchNetResetFields, MAIN, p => ({ ...p, flipActive: false })));
okNeg('坏输入：局号被钉死为 1 导致 toast 不随局号派生必须被拒', /toast 文案须逐字等价/,
  () => assertMatchResetPolicy(planMatchBoardReset, planMatchNetResetFields, MAIN, p => ({ ...p, gameIndex: 1 })));
okNeg('坏策略：toast 写死执红座位必须被拒', /toast 文案须逐字等价/,
  () => assertMatchResetPolicy(p => planMatchBoardReset({ ...p, redSeatName: '房主' })));
okNeg('坏清零字段：漏清 halted 必须被拒', /联机清零字段须四项完整/,
  () => assertMatchResetPolicy(planMatchBoardReset, () => ({ ...NET_RESET_FIELDS, halted: true })));
okNeg('坏接线：丢掉首行 resetSharedStage(\'net-match-reset\') 必须被拒', /首行须保留 resetSharedStage/,
  () => assertMatchResetPolicy(planMatchBoardReset, planMatchNetResetFields,
    MAIN.replace(resetBody(), resetBody().replace("  resetSharedStage('net-match-reset');", ''))));
okNeg('坏接线：flip 分支漏清单一字段（双轨漂移）必须被拒', /两分支同源清零/,
  () => assertMatchResetPolicy(planMatchBoardReset, planMatchNetResetFields,
    MAIN.replace(resetBody(), resetBody().replace('    net.halted = netReset.halted;\n    flipRuntime!.resetLocalGame();',
      '    flipRuntime!.resetLocalGame();'))));
okNeg('坏接线：toast 文案退回 main.ts 内联模板必须被拒', /toast 文案\/类型\/时长须委托策略/,
  () => assertMatchResetPolicy(planMatchBoardReset, planMatchNetResetFields,
    MAIN.replace("hud.showToast(plan.toastText, 'success', 3);",
      'hud.showToast(`第 ${ms.gameIndex} 局开始：${seatOwnerName(ms.redSeat())}执红先走`, \'success\', 3);')));

// ── T-35：大循环纯决策（loopFramePolicy）行为断言 + 注入式负样本 ──
const HANDSHAKE_CTX = Object.freeze({
  modeRole: 'host', identity: { uid: 'u1' },
  chatSessionNotReady: true, anySpectatorChatNotReady: false
});

/**
 * 同一判据函数：正样本走真实实现，负样本注入坏策略 / 坏输入 / 坏接线，
 * 任何漂移（时间片上限、世界/环境时间分流、节流边界、副作用残留、渲染锚点）均抛错报警。
 */
function assertLoopFramePolicy(
  timingFn = planFrameTiming,
  seatFn = shouldSyncChatSeats,
  handshakeFn = shouldDriveChatHandshake,
  busyFn = shouldRefreshUndoOnBusyFall,
  errFn = shouldLogLoopError,
  mainSrc = MAIN,
  pieceSrc = PIECE_FRAME
) {
  // 1) 常规帧 / dt 上限 0.05 / timeScale=0 hitstop / routActive 世界归零且 envDt 走墙钟
  assert.deepEqual(timingFn(1016, 1000, 1, false),
    { dt: 0.016, effectiveDt: 0.016, worldDt: 0.016, charDt: 0.016, envDt: 0.016 },
    '常规帧五个时间片须逐字等价');
  assert.deepEqual(timingFn(100000, 0, 1, false),
    { dt: 0.05, effectiveDt: 0.05, worldDt: 0.05, charDt: 0.05, envDt: 0.05 },
    'dt 上限须钳位 0.05s');
  assert.deepEqual(timingFn(1032, 1000, 0, false),
    { dt: 0.032, effectiveDt: 0, worldDt: 0, charDt: 0, envDt: 0 },
    'timeScale=0 hitstop 须冻结全部时间片');
  assert.deepEqual(timingFn(1016, 1000, 1, true),
    { dt: 0.016, effectiveDt: 0, worldDt: 0, charDt: 0, envDt: 0.016 },
    'routActive 须世界时间归零且 envDt 走墙钟 dt');
  assert.deepEqual(timingFn(1016, 1000, 0.5, true),
    { dt: 0.016, effectiveDt: 0, worldDt: 0, charDt: 0, envDt: 0.016 },
    'routActive 下 envDt 须忽略 timeScale');
  assert.deepEqual(Object.keys(timingFn(1016, 1000, 1, false)).sort(),
    ['charDt', 'dt', 'effectiveDt', 'envDt', 'worldDt'], '时间片键集合须固定为五项');

  // 2) gameIndex 变化触发；null 与 number 比较同原语义，双侧 null 不触发
  assert.equal(seatFn(2, 1), true, 'gameIndex 变化须触发座位同步');
  assert.equal(seatFn(null, 1), true, 'null 与 number 比较须同原语义');
  assert.equal(seatFn(1, null), true, 'number 与 null 比较须同原语义');
  assert.equal(seatFn(null, null), false, '双侧 null 同值不触发座位同步');
  assert.equal(seatFn(3, 3), false, '同局号不触发座位同步');

  // 3) T-IM 握手看门狗：1s 节流（严格 >）+ 身份就位 + 本机/任一观众未 ready
  assert.equal(handshakeFn(1000, 1000, HANDSHAKE_CTX), false, '1s 节流边界须严格 >');
  assert.equal(handshakeFn(1001, 1000, HANDSHAKE_CTX), false, '1s 节流边界须严格 >');
  assert.equal(handshakeFn(1002, 0, HANDSHAKE_CTX), true, '超 1s 且身份/通道就须驱动握手');
  assert.equal(handshakeFn(1002, 0, { ...HANDSHAKE_CTX, modeRole: '' }), false, 'modeRole 为空须不驱动握手');
  assert.equal(handshakeFn(1002, 0, { ...HANDSHAKE_CTX, modeRole: null }), false, 'modeRole 为空须不驱动握手');
  assert.equal(handshakeFn(1002, 0, { ...HANDSHAKE_CTX, identity: null }), false, 'identity 为空须不驱动握手');
  assert.equal(handshakeFn(1002, 0, { ...HANDSHAKE_CTX, chatSessionNotReady: false, anySpectatorChatNotReady: false }),
    false, '本机与观众通道全部 ready 须不驱动握手');
  assert.equal(handshakeFn(1002, 0, { ...HANDSHAKE_CTX, chatSessionNotReady: false, anySpectatorChatNotReady: true }),
    true, '任一观众未 ready 须驱动握手');

  // 4) T-011 busy 下降沿
  assert.equal(busyFn(true, false), true, 'busy 下降沿须触发');
  assert.equal(busyFn(true, true), false, 'busy 持续中不得触发');
  assert.equal(busyFn(false, false), false, 'busy 持续空闲不得触发');
  assert.equal(busyFn(false, true), false, 'busy 上升沿不得触发');

  // 5) 主循环异常日志 3s 去抖（严格 >）
  assert.equal(errFn(3000, 0), false, '错误日志去抖须严格 >3000ms');
  assert.equal(errFn(3001, 0), true, '超过 3s 须允许报错');
  assert.equal(errFn(5000, 3000), false, '错误日志去抖须严格 >3000ms');
  assert.equal(errFn(6001, 3000), true, '超过 3s 须允许报错');

  // 6) main.ts 薄壳接线锚点：五处委托 + 全部副作用与顺序守卫逐字保留
  const loop = mainSrc.slice(mainSrc.indexOf('function startLoop('));
  assert.ok(loop.length > 0, 'main 须保留 startLoop');
  for (const [needle, msg] of [
    ['const lastMs = last;\n    last = now;', 'startLoop 须先存 lastMs 再回写 last = now'],
    ['planFrameTiming(now, lastMs, animator.timeScale, routActive)', '帧时间片须委托 planFrameTiming'],
    ['if (routActive) routSequence!.update(dt);', 'routSequence.update(dt) 须保留原调用'],
    ['updateTweens(worldDt);', 'updateTweens(worldDt) 须保留原调用'],
    ['shouldSyncChatSeats(chatSeatGi, prevChatSeatGi)', '座位同步须委托 shouldSyncChatSeats'],
    ['prevChatSeatGi = chatSeatGi;\n      syncChatSeats();', '座位同步副作用须留在 main'],
    ['shouldDriveChatHandshake(now, handshakeLastAt, {', '握手看门狗须委托 shouldDriveChatHandshake'],
    ['chatHandshakeAt = now;', '握手节流时间戳回写须留在 main'],
    ['driveChatHandshake();', 'driveChatHandshake() 副作用须留在 main'],
    ['shouldRefreshUndoOnBusyFall(prevUndoBusy, undoBusyNow)', 'busy 下降沿须委托 shouldRefreshUndoOnBusyFall'],
    ['prevUndoBusy = undoBusyNow;', 'prevUndoBusy 回写须留在 main'],
    ['loopErrCount++;', 'loopErrCount 计数须留在 main'],
    ['const t = performance.now();', '错误日志时间戳须取 performance.now()'],
    ['shouldLogLoopError(t, lastLoopErrAt)', '错误日志去抖须委托 shouldLogLoopError'],
    ['lastLoopErrAt = t;', 'lastLoopErrAt 回写须留在 main'],
    ["console.error('[MAIN:loop] 主循环单帧异常（已跳过该帧，循环继续）', { loopErrCount }, err);",
      '主循环异常日志文案须逐字不变'],
    ['animatePieceFrame(pm, fc)', '主循环须委托共用 animatePieceFrame（P5 复用帧上下文对象）'],
    ['shouldRecoverShadowOnLoopError(msg) && sceneSys', '阴影自愈分支须逐字保留']
  ]) assert.ok(loop.includes(needle), msg);
  // T-50 等价同步：节流/顺序锚点随逐棋子动画段平移至共用模块，判据强度不变
  for (const [needle, msg] of [
    ['shouldThrottleIdle({', 'shouldThrottleIdle 顺序锚点须保留'],
    ['if (skip) { markSkipped(ctx); return; }', 'throttleIdle 分支须保留'],
    ["ctx.deps.markOrder('tickIdle', ctx.index)", '跳过整组时顺序标记须保留']
  ]) assert.ok(pieceSrc.includes(needle), msg);
  assert.ok(loop.indexOf('planFrameTiming(') < loop.indexOf('updateTweens(worldDt);'),
    'planFrameTiming 须在 updateTweens 之前');
  assert.ok(pieceSrc.indexOf('shouldThrottleIdle({') < pieceSrc.indexOf('deps.tickIdle(pm, ctx.tIdle'),
    'shouldThrottleIdle 须在 animator.tickIdle 之前');
}

ok('loopFramePolicy 正样本①：时间片三项边界 + 四大判据 + 薄壳接线锚点', () =>
  assertLoopFramePolicy());
ok('loopFramePolicy 正样本②：冻结上下文注入同一判据（可复现、零副作用）', () =>
  assertLoopFramePolicy(planFrameTiming, shouldSyncChatSeats,
    (n, a, c) => shouldDriveChatHandshake(n, a, Object.freeze({ ...c }))));
ok('loopFramePolicy 正样本③：JSON 往返上下文不改握手判定（同一判据函数）', () =>
  assertLoopFramePolicy(planFrameTiming, shouldSyncChatSeats,
    (n, a, c) => shouldDriveChatHandshake(n, a, JSON.parse(JSON.stringify(c)))));
ok('loopFramePolicy 正样本④：core 层零 import / 零 three / 零 DOM / 零入口依赖 + main 唯一导入接线', () => {
  assert.match(MAIN, /import \{\s*planFrameTiming, shouldSyncChatSeats, shouldDriveChatHandshake,\s*shouldRefreshUndoOnBusyFall, shouldLogLoopError\s*\} from '\.\/core\/loopFramePolicy\.ts';/);
  const code = read('src/core/loopFramePolicy.ts').replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.equal(/three|main\.ts|flipRuntime\.ts|hud\.ts|document\.|window\./.test(code), false,
    '大循环策略不得依赖 three/DOM/入口/表现层');
  assert.deepEqual([...code.matchAll(/\bfrom\s+'([^']+)'/g)].map(m => m[1]), [],
    '大循环策略须自洽零 import');
});
ok('loopFramePolicy 正样本⑤：渲染调用顺序与 shouldThrottleIdle / 阴影自愈锚点逐字等价', () => {
  const loop = MAIN.slice(MAIN.indexOf('function startLoop('));
  // T-50 等价同步：主循环 → 共用 animatePieceFrame → 帧内顺序，相对顺序逐段守恒
  const anchors = [
    'planFrameTiming(', 'updateTweens(worldDt);',
    'animatePieceFrame(pm, fc)',
    'pumpAI(dt, _aiPumpTiming)', 'tickFps(dt);', 'effects.update(envDt);',
    'sceneSys.update(worldDt, dt);', 'sceneSys.render();', 'hud.updateTimer();'
  ];
  for (let i = 0; i < anchors.length - 1; i++) {
    assert.ok(loop.indexOf(anchors[i]) >= 0 && loop.indexOf(anchors[i]) < loop.indexOf(anchors[i + 1]),
      `主循环调用顺序须保持 ${anchors[i]} → ${anchors[i + 1]}`);
  }
  const frameAnchors = [
    'shouldThrottleIdle({', 'deps.tickIdle(pm, ctx.tIdle',
    "deps.markOrder('tickIdle', index)", "deps.markOrder('l25Write', index)",
    "deps.markOrder('mixerUpdate', index)", "deps.markOrder('stateBranches', index)"
  ];
  for (let i = 0; i < frameAnchors.length - 1; i++) {
    assert.ok(PIECE_FRAME.indexOf(frameAnchors[i]) >= 0
      && PIECE_FRAME.indexOf(frameAnchors[i]) < PIECE_FRAME.indexOf(frameAnchors[i + 1]),
      `共用动画模块调用顺序须保持 ${frameAnchors[i]} → ${frameAnchors[i + 1]}`);
  }
  const catchAt = loop.indexOf('} catch (err) {');
  assert.ok(catchAt >= 0 && loop.indexOf('shouldRecoverShadowOnLoopError(msg) && sceneSys') > catchAt,
    '阴影自愈分支须保留在 catch 内');
});

/** 注入式负样本：必须抛错且拒绝原因命中指定判据，否则门禁直接失败。 */
function okNegLoop(name, re, fn) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  assert.ok(err, name + '：负样本未触发拒绝');
  assert.match(String(err.message || err), re, name + '：拒绝原因不符');
  neg++; console.log('  ✅ [neg] ' + name);
}

okNegLoop('负样本（注入）：dt 上限失效必须被拒', /dt 上限须钳位 0\.05s/, () =>
  assertLoopFramePolicy((now, lastMs, ts, ra) => ({
    ...planFrameTiming(now, lastMs, ts, ra), dt: (now - lastMs) / 1000
  })));
okNegLoop('负样本（注入）：routActive 未归零世界时间或 envDt 未走墙钟必须被拒',
  /routActive 须世界时间归零且 envDt 走墙钟 dt/, () =>
    assertLoopFramePolicy((now, lastMs, ts, ra) => {
      const t = planFrameTiming(now, lastMs, ts, ra);
      const v = t.dt * ts;
      return { ...t, effectiveDt: v, worldDt: v, charDt: v, envDt: v };
    }));
okNegLoop('负样本（注入）：timeScale=0 hitstop 未冻结世界时间必须被拒',
  /timeScale=0 hitstop 须冻结全部时间片/, () =>
    assertLoopFramePolicy((now, lastMs, ts, ra) => planFrameTiming(now, lastMs, 1, ra)));
okNegLoop('负样本（注入）：座位同步判据取反必须被拒', /gameIndex 变化须触发座位同步/, () =>
  assertLoopFramePolicy(planFrameTiming, (c, p) => c === p));
okNegLoop('负样本（注入）：握手看门狗漏查 modeRole 必须被拒', /modeRole 为空须不驱动握手/, () =>
  assertLoopFramePolicy(planFrameTiming, shouldSyncChatSeats,
    (n, a, c) => shouldDriveChatHandshake(n, a, { ...c, modeRole: 'host' })));
okNegLoop('负样本（注入）：busy 下降沿写成上升沿必须被拒', /busy 下降沿须触发/, () =>
  assertLoopFramePolicy(planFrameTiming, shouldSyncChatSeats, shouldDriveChatHandshake,
    (p, b) => !p && b));
okNegLoop('负样本（注入）：错误日志去抖阈值放宽到 >=3000 必须被拒', /错误日志去抖须严格 >3000ms/, () =>
  assertLoopFramePolicy(planFrameTiming, shouldSyncChatSeats, shouldDriveChatHandshake,
    shouldRefreshUndoOnBusyFall, (n, a) => n - a >= 3000));
okNegLoop('负样本（注入）：丢掉 shouldThrottleIdle 顺序锚点必须被拒', /shouldThrottleIdle/, () =>
  assertLoopFramePolicy(planFrameTiming, shouldSyncChatSeats, shouldDriveChatHandshake,
    shouldRefreshUndoOnBusyFall, shouldLogLoopError, MAIN,
    PIECE_FRAME.replace('shouldThrottleIdle({', '__removedThrottleCheck({')));
okNegLoop('负样本（注入）：丢掉阴影自愈分支必须被拒', /阴影自愈分支须逐字保留/, () =>
  assertLoopFramePolicy(planFrameTiming, shouldSyncChatSeats, shouldDriveChatHandshake,
    shouldRefreshUndoOnBusyFall, shouldLogLoopError,
    MAIN.replace('if (shouldRecoverShadowOnLoopError(msg) && sceneSys)', 'if (sceneSys)')));

// ── T-50 / D1=A：animatePieceFrame 共用逐棋子帧动画行为断言 + 注入式负样本 ──
const FRAME_FN_NAMES = [
  'tickIdle', 'updateMixer', 'applyPawnGait', 'applyElephantFlight',
  'applyElephantSummon', 'applyKingSummon', 'resetAdvisorIdle', 'applyAdvisorGait',
  'applyAdvisorKill', 'applyHorseGait', 'applyHorseKill', 'applyHorseDissolve',
  'resetHorsePose', 'applySpearDetach', 'applyCannonGait', 'resetCannonGait',
  'applyRookGait', 'resetRookGait', 'applyKingGait', 'resetKingGait',
  'applySeatVisibility', 'resetIdleForPiece', 'applyIdleForPiece', 'steerFacing'
];

function makeFrameDeps(overrides = {}) {
  const log = [], calls = [];
  const record = (name, ...args) => { log.push(name); calls.push({ name, args }); };
  const deps = {
    markOrder: (which, idx) => log.push(`markOrder:${which}:${idx}`),
    quantizeStride: total => Math.max(1, Math.round(total / 0.4))
  };
  for (const name of FRAME_FN_NAMES) deps[name] = (...args) => record(name, ...args);
  Object.assign(deps, overrides);
  return { deps, log, calls };
}

function makePieceCtx(deps) {
  const ig = { rotation: { x: 0 } };
  const subGroups = { hipsBaseY: 0.700, spear: {} };
  const pm = {
    userData: {
      pieceType: 'P', pieceSide: 'r', subGroups, detachAnchors: { spear: {} },
      _idleGroup: ig, _idleGroupRef: ig, _orientRef: { rotation: { x: 0, y: 0 } }
    },
    position: { x: 0, z: 0 },
    rotation: { y: 0 }
  };
  const ctx = buildPieceFrameContext({
    file: 2, rank: 3, selMesh: null, turnSide: 'r',
    board: { get: () => null, forEach: () => {} },
    tIdle: 12.5, idleFrame: 0, charDt: 0.016, effectiveDt: 0.016,
    farView: false, routHold: false, routOwned: null, deps
  });
  return { pm, ctx, ig, subGroups };
}

/** 同一判据：正样本走真实 animatePieceFrame，注入式负样本注入坏 order/坏 deps/坏 wrapper */
function assertAnimatePieceFrame(frameFn = animatePieceFrame, depsOverrides = {}) {
  // ① 调用顺序铁律 + L2.5 pLean + mixer key + 统一待机/朝向参数
  {
    const { deps, log, calls } = makeFrameDeps(depsOverrides);
    const { pm, ctx, ig } = makePieceCtx(deps);
    ig.rotation.x = 0.11;
    ctx.selMesh = pm;
    const origTickIdle = deps.tickIdle;
    deps.tickIdle = (p, t, sel, far) => { ig.rotation.x = 0; origTickIdle(p, t, sel, far); };
    frameFn(pm, ctx);
    assert.deepEqual(log, [
      'tickIdle', 'markOrder:tickIdle:23', 'markOrder:l25Write:23', 'updateMixer',
      'markOrder:mixerUpdate:23', 'applyIdleForPiece', 'steerFacing', 'markOrder:stateBranches:23'
    ], '调用顺序铁律：tickIdle → L2.5 → mixer.update → 状态分支，markOrder 逐字齐备');
    assert.equal(ig.rotation.x, 0.11, 'L2.5 写回须保留 tickIdle 之前保存的 pLean 意图');
    assert.deepEqual(calls.find(c => c.name === 'tickIdle').args.slice(1), [12.5, true, false]);
    assert.deepEqual(calls.find(c => c.name === 'updateMixer').args, ['2:3', 0.016]);
    const idleCall = calls.find(c => c.name === 'applyIdleForPiece');
    assert.equal(idleCall.args[3], true, '选中须 ready=true');
    assert.equal(idleCall.args[4].phase, (2 * 0.73 + 3 * 1.37) % 5);
  }
  // ② 整组节流与终局 GroupBeat 早退（仅保留 4 个顺序标记）
  {
    const { deps, log } = makeFrameDeps(depsOverrides);
    const { pm, ctx } = makePieceCtx(deps);
    ctx.idleFrame = 1; ctx.turnSide = 'b';
    frameFn(pm, ctx);
    assert.deepEqual(log, [
      'markOrder:tickIdle:23', 'markOrder:l25Write:23',
      'markOrder:mixerUpdate:23', 'markOrder:stateBranches:23'
    ], '非行棋方奇数帧须整组跳过（含 tickIdle 与 applyIdleForPiece），仅保留 4 个顺序标记');
  }
  {
    const { deps, log } = makeFrameDeps(depsOverrides);
    const { pm, ctx } = makePieceCtx(deps);
    ctx.selMesh = pm; ctx.routHold = true; ctx.routOwned = p => p === pm;
    frameFn(pm, ctx);
    assert.deepEqual(log, [
      'markOrder:tickIdle:23', 'markOrder:l25Write:23',
      'markOrder:mixerUpdate:23', 'markOrder:stateBranches:23'
    ], '终局 GroupBeat 持有棋子须早退，不得覆写残破骨骼');
  }
  // ③ A / N 优先级矩阵与 B/C/R/K / P 步态
  {
    const { deps, log } = makeFrameDeps(depsOverrides);
    const { pm, ctx } = makePieceCtx(deps);
    pm.userData.pieceType = 'A';
    pm.userData._advisorKill = { stage: 'strike', t: 0.5 };
    pm.userData._advisorGait = { dist: 1, stride: 1, k: 1 };
    pm.userData._busy = true;
    frameFn(pm, ctx);
    assert.ok(log.includes('applyAdvisorKill') && !log.includes('applyAdvisorGait')
      && !log.includes('resetAdvisorIdle'), 'A 优先级 _advisorKill > _advisorGait > _busy');
  }
  {
    const { deps, log } = makeFrameDeps(depsOverrides);
    const { pm, ctx } = makePieceCtx(deps);
    pm.userData.pieceType = 'A';
    pm.userData._aidle = true;
    pm.userData._advisorGait = { dist: 1.2, stride: 1, k: 0.9 };
    pm.userData._busy = true;
    frameFn(pm, ctx);
    assert.ok(log.includes('applyAdvisorGait') && log.includes('resetAdvisorIdle')
      && !log.includes('applyIdleForPiece'),
      'A _advisorGait 须抢在 _busy 前，切态先 resetAdvisorIdle');
  }
  {
    const cases = [
      ['_horseKill', { _horseKill: { stage: 'strike', t: 0.4 }, _horseDissolve: { t: 0.1 },
        _horseGait: { dist: 1, distPerCell: 1 }, _busy: true },
      ['applyHorseKill'], ['applyHorseDissolve', 'applyHorseGait', 'resetHorsePose']],
      ['_horseDissolve', { _horseDissolve: { t: 0.4 }, _horseGait: { dist: 1, distPerCell: 1 }, _busy: true },
      ['applyHorseDissolve', 'applySpearDetach'], ['applyHorseGait', 'resetHorsePose']],
      ['_horseGait', { _horseGait: { dist: 1, distPerCell: 1 }, _busy: true },
      ['applyHorseGait'], ['applyHorseDissolve', 'resetHorsePose']],
      ['_busy', { _busy: true, _hnidle: true },
      ['resetHorsePose'], ['applyHorseGait', 'applyIdleForPiece']],
      ['idle', {}, ['resetHorsePose', 'applyIdleForPiece'], ['applyHorseGait', 'applyHorseKill']]
    ];
    for (const [tag, state, want, forbid] of cases) {
      const { deps, log } = makeFrameDeps(depsOverrides);
      const { pm, ctx } = makePieceCtx(deps);
      pm.userData.pieceType = 'N';
      Object.assign(pm.userData, state);
      frameFn(pm, ctx);
      for (const w of want) assert.ok(log.includes(w), `N ${tag} 须调用 ${w}`);
      for (const f of forbid) assert.ok(!log.includes(f), `N ${tag} 不得调用 ${f}`);
    }
  }
  {
    const { deps, log, calls } = makeFrameDeps(depsOverrides);
    const { pm, ctx } = makePieceCtx(deps);
    pm.userData._elephantFlight = { t: 0.3 };
    pm.userData._elephantSummon = { t: 0.2 };
    pm.userData._kingSummon = { t: 0.1 };
    pm.userData._cannonGait = { phi: 0.5, dist: 1 };
    pm.userData._rookGait = { phi: 0.6, dist: 1 };
    pm.userData._kingGait = { phi: 0.7, rise: 0.2, seatV: 0.5 };
    pm.position.x = 0.03;
    pm.userData._gait = { x0: 0, z0: 0, total: 0.6 };
    frameFn(pm, ctx);
    for (const w of ['applyPawnGait', 'applyElephantFlight', 'applyElephantSummon', 'applyKingSummon',
      'applyCannonGait', 'applyRookGait', 'applyKingGait', 'applySeatVisibility']) {
      assert.ok(log.includes(w), `须调用 ${w}`);
    }
    const gaitArgs = calls.find(c => c.name === 'applyPawnGait').args[2];
    assert.equal(gaitArgs.k, 0.5, 'P 步态须按 RAMP=0.06 做起步 ramp（0.03/0.06=0.5）');
    assert.equal(calls.find(c => c.name === 'applySeatVisibility').args[1], 0.5);
  }
  // ④ 迷阵安全上下文 + _busy 死手保险经 tickIdle 触达
  {
    const { deps, log, calls } = makeFrameDeps(depsOverrides);
    const { pm, ctx } = makePieceCtx(deps);
    pm.userData.pieceType = 'K';
    ctx.board = null; ctx.turnSide = 'b'; ctx.selMesh = pm;
    frameFn(pm, ctx);
    assert.ok(log.includes('applyIdleForPiece') && !log.includes('steerFacing'),
      '迷阵态 board=null 须仍走统一待机，但禁止消费 facingTarget 抛错');
    assert.equal(calls.find(c => c.name === 'applyIdleForPiece').args[4].phase, idlePhaseFor(2, 3, 'K'));

    const busy = makeFrameDeps(depsOverrides);
    const bp = makePieceCtx(busy.deps);
    bp.pm.userData._busy = true;
    bp.pm.userData._gidleActive = true;
    frameFn(bp.pm, bp.ctx);
    assert.ok(busy.log.includes('tickIdle') && busy.log.includes('resetIdleForPiece')
      && !busy.log.includes('applyIdleForPiece'),
      '_busy 死手保险须经 tickIdle 触达，演出中复位待机');
  }
}

ok('animatePieceFrame 正样本①：顺序铁律 / L2.5 pLean / 节流与终局早退（真实行为断言）', () =>
  assertAnimatePieceFrame());
ok('animatePieceFrame 正样本②：七兵种优先级与迷阵安全上下文（冻结上下文注入同一判据）', () =>
  assertAnimatePieceFrame((pm, ctx) => animatePieceFrame(pm, Object.freeze({ ...ctx }))));
ok('animatePieceFrame 正样本③：纯决策函数（索引/相位/lean/ramp/跳过）+ 双端共用接线', () => {
  assert.equal(pieceFrameIndex(2, 3, 10), 23);
  assert.equal(pieceFrameIndex(2, 3, 8, true), 14);
  assert.equal(idlePhaseFor(2, 3, 'A'), (2 * 0.61 + 3 * 1.13) % 5);
  assert.equal(idlePhaseFor(2, 3, 'P'), (2 * 0.73 + 3 * 1.37) % 5);
  assert.equal(gaitRampK(0, 0.6), 0);
  assert.equal(gaitRampK(0.03, 0.6), 0.5);
  assert.equal(gaitRampK(0.3, 0.6), 1);
  assert.ok(Math.abs(gaitRampK(0.58, 0.6) - 1 / 3) < 1e-9, '收步 ramp 须按剩余距离线性衰减');
  const { deps } = makeFrameDeps();
  const { pm, ctx, ig } = makePieceCtx(deps);
  ig.rotation.x = 0.09;
  assert.equal(idleLeanFor(pm), 0.09);
  pm.userData.pieceType = 'N';
  assert.equal(idleLeanFor(pm), 0, 'N 恒 0');
  assert.equal(isPieceInMotion({ _busy: true }), true);
  assert.equal(isPieceInMotion({}), false);
  assert.equal(shouldSkipPieceFrame(pm, { ...ctx, idleFrame: 1, turnSide: 'b' }), 'throttle');
  assert.equal(shouldSkipPieceFrame(pm, { ...ctx, routHold: true, routOwned: p => p === pm }), 'rout');
  assert.equal(shouldSkipPieceFrame(pm, ctx), null);
  // 接线锚点：主循环与 flipRuntime 共用同一 animatePieceFrame，迷阵态转场/崩解不覆写
  assert.ok(MAIN.includes('animatePieceFrame(pm, fc)'), '主循环须走 P5 复用上下文调用');
  assert.ok(MAIN.includes('}), buildFlipRuntimeDeps(), pieceFrameDeps);'), 'main 须把真实依赖注入 FlipRuntime（A4：构造期注入 stage/ui）');
  assert.ok(RT.includes('this.stage.animatePieceFrame(pm, fc)') && RT.includes('this._pieceFrameCtx = this.stage.buildPieceFrameContext({'),
    'A4/P5：迷阵态须经注入舞台调用 animatePieceFrame，并复用单帧上下文对象（零每帧分配）');
  assert.ok(RT.includes('if (!deps || this.transitioning || !this.pieceMeshes.size) return;'),
    '迷阵转场/终局崩解期间不得覆写残破骨骼');
  assert.ok(RT.includes('selMesh: null, turnSide: null, board: null,') && RT.includes('fc.board = null;'), '迷阵态须提供无 gs.board 的安全上下文');
  assert.ok(!MAIN.includes('flipRuntime?.active ? 0 : FILES'), '主循环不得再按迷阵态跳过逐棋子动画');
  assert.ok(!RT.includes('全面沿用象棋 CombatDirector：步态接地'), '误导注释须订正');
});

okNegLoop('负样本（注入 animatePieceFrame）：mixer.update 抢在 tickIdle 之前必须被拒',
  /调用顺序铁律/, () => assertAnimatePieceFrame((pm, ctx) => {
    const orig = ctx.deps.markOrder;
    let first = true;
    ctx.deps.markOrder = (which, idx) => {
      if (first && which === 'tickIdle') {
        first = false;
        ctx.deps.updateMixer(`${ctx.file}:${ctx.rank}`, ctx.charDt);
      }
      orig(which, idx);
    };
    return animatePieceFrame(pm, ctx);
  }));
okNegLoop('负样本（注入 animatePieceFrame）：整组跳过漏打顺序标记必须被拒',
  /仅保留 4 个顺序标记/, () => assertAnimatePieceFrame((pm, ctx) => {
    const orig = ctx.deps.markOrder;
    ctx.deps.markOrder = (which, idx) => {
      if (shouldSkipPieceFrame(pm, ctx)) return;
      orig(which, idx);
    };
    return animatePieceFrame(pm, ctx);
  }));
okNegLoop('负样本（注入 animatePieceFrame）：_busy 吞掉 _advisorGait 必须被拒',
  /_advisorGait 须抢在 _busy 前/, () => assertAnimatePieceFrame((pm, ctx) => {
    if (pm.userData?._busy && pm.userData?._advisorGait) delete pm.userData._advisorGait;
    return animatePieceFrame(pm, ctx);
  }));
okNegLoop('负样本（注入 animatePieceFrame）：迷阵态消费 facingTarget 必须被拒',
  /禁止消费 facingTarget/, () => assertAnimatePieceFrame((pm, ctx) => {
    if (!ctx.board) ctx.board = { get: () => null, forEach: () => {} };
    return animatePieceFrame(pm, ctx);
  }));
okNegLoop('负样本（注入 animatePieceFrame）：统一待机依赖被清空必须被拒',
  /调用顺序铁律|选中须 ready=true/, () =>
    assertAnimatePieceFrame(animatePieceFrame, { applyIdleForPiece: () => {} }));

console.log(`── 共享舞台门禁：正 ${pos} / 负 ${neg} / 失败 ${fail} ──`);
if (fail) process.exitCode = 1;
