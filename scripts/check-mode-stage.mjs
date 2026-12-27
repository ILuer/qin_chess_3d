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

const ROOT = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const MAIN = read('src/main.ts');
const RT = read('src/flipRuntime.ts');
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
  const loop = MAIN.slice(MAIN.indexOf('function startLoop('));
  assert.ok(loop.includes('shouldThrottleIdle({'), '主循环须走节流判据导出');
  assert.ok(loop.indexOf('shouldThrottleIdle({') < loop.indexOf('animator.tickIdle(pm, tIdle'),
    '节流判据必须在 tickIdle 之前，跳过时连 vignette 层一起跳过');
  assert.ok(loop.includes('if (throttleIdle)') && loop.includes("markOrder('tickIdle', idx)"),
    '跳过整组时仍须保留顺序标记');
  assert.ok(!loop.includes('const isTurnSide ='),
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
    && MAIN.includes('if (pm && routHold && routSequence!.isOwned(pm))'),
    '主循环须用 routHold 跳过 idle，用 routActive 拆 dt');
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

console.log(`── 共享舞台门禁：正 ${pos} / 负 ${neg} / 失败 ${fail} ──`);
if (fail) process.exitCode = 1;
