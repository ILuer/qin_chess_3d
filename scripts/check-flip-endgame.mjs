/**
 * check-flip-endgame.mjs —— L1 迷阵终局 / 重开 / 下一局 / 井盖文字门禁（含正负样本）
 *
 * 判据（源码契约）与被判对象（当前实现）不同源；每条判据都配原位突变负样本，
 * 证明判据确实会报警（非恒真）。防止回归：认输无终局画面、无法重开、无法第二回合、
 * 井盖文字非「秦风陷棋」或随视角倒读。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// G-03 / T-21：终局/认输/重开/第二回合纯策略行为断言（取代 14 文件源码文本扫描）
import {
  buildFlipResignWire, shouldAcceptFlipResign, deriveResignEndReason,
  buildFlipGameOverInfo, planAfterAction, buildFlipNextWire, NEXT_GAME_STEPS
} from '../src/core/flip/endgameFlow.ts';
// 阶段 2 / T-23：FlipRuntime hooks 工厂行为断言（取代 main.ts hooks 字典文本扫描）
import {
  createFlipRuntimeHooks, playCombatMoveOnStage, playRoutEndOnStage, resolveMySeat
} from '../src/core/flip/runtimeHooks.ts';
// 阶段 2 / T-24：ModeSession 装配行为断言（取代 main.ts 注册字典文本扫描）
import {
  createModeSessionDescriptors, installModeSessions, restartWithNetGate
} from '../src/core/modeSessions.ts';
// 阶段 2 / T-25：拾取坐标 / 联机帧分流 / 认输帧序 / 阴影自愈触发行为断言
import {
  resolveBoardPickWorld, shouldRouteFlipWire, shouldRejectXiangqiWireInFlip,
  runNetResignSync, shouldRecoverShadowOnLoopError, NET_RESIGN_WIRE_ORDER
} from '../src/core/flip/wiringPolicy.ts';
// 阶段 2d / T-47：ConsentDialog 协商浮层行为断言
import { createConsentDialog } from '../src/ui/consentDialog.ts';
// 阶段 2d / T-48：统一玩法运行时 5 端口映射契约
import { RUNTIME_PORTS } from '../src/core/gameModeRuntime.ts';
// 阶段 2d / T-49：ModeRegistry 统一运行时注册行为
import { ModeRegistry } from '../src/core/modeSession.ts';
// 阶段 2 / T-26：切玩法 / 卡死转场自愈 / 联机协商前置门禁行为断言
import {
  nextModeFromActive, planTransitionRecovery, isSameModeRestart,
  canProposeModeSwitch, shouldReenterSwitch
} from '../src/core/flip/modeSwitchPolicy.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(here, '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
// 归一 CRLF→LF：merge(main) 后部分源码为 CRLF，否则 LF 字面量断言会静默失配（恒假/空判负样本）
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const MAIN = read('src', 'main.ts');
const RT = read('src', 'flipRuntime.ts');
const SILO = read('src', 'render', 'flipSilo.ts');
const BATCH = read('src', 'render', 'flipSiloBatch.ts');
const FLIP_ANIM = read('src', 'render', 'boardFlip.ts');
const INPUT = read('src', 'ui', 'input.ts');
const CONSTANTS = read('src', 'core', 'constants.ts');
const MOVE_ACTION = read('src', 'render', 'combat', 'MoveAction.ts');
const CAPTURE_ACTION = read('src', 'render', 'combat', 'CaptureAction.ts');
const SCENE = read('src', 'render', 'scene.ts');
const EFFECTS = read('src', 'render', 'effects.ts');
const HTML = read('index.html');
const HUD = read('src', 'ui', 'hud.ts');
const AI = read('src', 'ai', 'flipEngine.ts');

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg); };

/** 构造 hooks 工厂的最小可观测外壳（判据与实现不同源：记录行为而非读源码） */
function makeHookShell(overrides = {}) {
  const calls = [];
  const net = { ready: true, gameRecorded: true, lastScoreDigest: 'd', queue: ['q'], modeRole: 'host', matchSession: null, controller: null };
  const sceneSys = {
    piecesGroup: {
      children: [],
      add(m) { m.parent = this; this.children.push(m); },
      remove(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); }
    },
    invalidateShadow: r => calls.push(['invalidateShadow', r])
  };
  const effects = { clearAllHints: () => calls.push(['clearAllHints']), showLastMoveMarker: (f, t) => calls.push(['marker', f, t]) };
  const hud = { hideGameOver: () => calls.push(['hideGameOver']), syncAll: () => calls.push(['syncAll']) };
  const combatDirector = {
    playCapture: (m, v, f, t, o) => { calls.push(['playCapture', f, t, o.impactLevel]); o.onComplete(); },
    playMove: (m, f, t, o) => { calls.push(['playMove', f, t]); o.onComplete(); }
  };
  const routSequence = {
    active: false, hold: false,
    play: o => { calls.push(['routPlay', o.status, o.winner]); o.onBeat('B2'); o.onComplete(); },
    abort: () => calls.push(['routAbort'])
  };
  const modeRegistry = { active: () => ({ isNetGameInProgress: () => true }) };
  const shell = {
    FILES: 9, RANKS: 10, RED: 'r', BLACK: 'b',
    getGs: () => ({ history: [] }), setGs() {}, setRenderGs() {},
    getPieceMeshes: () => [], setPieceMeshes() {},
    getGameOver: () => false,
    getSceneSys: () => sceneSys, getEffects: () => effects, getHud: () => hud, getInput: () => ({}),
    getNet: () => net, getCombatDirector: () => combatDirector, getRoutSequence: () => routSequence,
    getFlipRuntime: () => ({ openPieceMeshes: [{}, {}] }), getModeRegistry: () => modeRegistry,
    getAiEnabled: () => false, getDifficulty: () => 1, getHumanSide: () => 'r',
    getNetModeRole: () => 'host', getMySeat: () => 'host', getSeatColor: () => 'r',
    sendPeer: () => true, fanoutSpectators: () => {},
    netMode: () => true, netClearUndoPending: () => calls.push(['netClearUndoPending']),
    resetSharedStage: r => calls.push(['resetSharedStage', r]),
    clearXiangqiVisualCache: () => calls.push(['clearXiangqiVisualCache']),
    syncControls: () => calls.push(['syncControls']),
    onFlipGameOver: info => calls.push(['onFlipGameOver', info]),
    hudHideGameOver: () => calls.push(['hudHideGameOver']),
    toWorld: (f, r) => ({ f, r }), resetPiecePresentation() {}, hardHideSummons() {},
    rebuildPieces() {}, updateCheckRing() {}, getCurrentLodFar: () => null, setCurrentLodFar() {},
    createGameState: side => ({ side, history: [] }),
    ...overrides
  };
  return { shell, calls, net, hud, effects, combatDirector, routSequence, sceneSys, modeRegistry };
}

/** ④ 工厂行为：onGameOver / onGameReset 接线（取代 main.hooks 正则） */
function assertHooksWiring(hookFn = createFlipRuntimeHooks, make = makeHookShell) {
  const env = make();
  const hooks = hookFn(env.shell);
  hooks.onGameOver({ title: '红方胜' });
  check(env.calls.some(c => c[0] === 'onFlipGameOver' && c[1]?.title === '红方胜'),
    'hooks.onGameOver 必须注入 onFlipGameOver');
  hooks.onGameReset();
  check(env.calls.some(c => c[0] === 'resetSharedStage' && c[1] === 'mode-reset')
    && env.net.gameRecorded === false && env.net.lastScoreDigest === null
    && env.calls.some(c => c[0] === 'syncControls'),
    'hooks.onGameReset 必须复位共享舞台、战绩摘要并同步控件');
}

/** ⑨ 演出委托行为：CombatDirector / RoutSequence 与座位真源 */
function assertCombatDelegation(playMove = playCombatMoveOnStage, playRout = playRoutEndOnStage, seatFn = resolveMySeat, make = makeHookShell) {
  const env = make();
  const moving = { userData: {} }, victim = { userData: { pieceType: 'P' } };
  let doneCount = 0;
  playMove(env.shell, { from: 1, to: 2 }, moving, victim, () => doneCount++);
  check(env.calls.some(c => c[0] === 'playCapture' && c[3] === 'L3')
    && moving.userData._busy === false && victim.userData._busy === false && doneCount === 1
    && env.calls.some(c => c[0] === 'clearAllHints') && env.calls.some(c => c[0] === 'marker'),
    '必须沿用 combatDirector.playCapture 吃子演出并释放 _busy');
  const env2 = make();
  playMove(env2.shell, { from: 3, to: 4 }, moving, null, () => doneCount++);
  check(env2.calls.some(c => c[0] === 'playMove' && c[1] === 3 && c[2] === 4) && doneCount === 2,
    '必须沿用 combatDirector.playMove 走子演出');
  let routDone = 0;
  playRout(env.shell, 'r', () => routDone++);
  check(env.calls.some(c => c[0] === 'routPlay' && c[2] === env.shell.RED) && routDone === 1,
    '必须沿用 routSequence.play 溃散终局演出且 B2 与收尾只回调一次');
  check(seatFn('host') === 'host' && seatFn('guest') === 'guest' && seatFn('r') === null && seatFn('b') === null,
    '座位真源必须取 modeRole（host/guest），不能用阵营色');
}

/** ModeSession 装配的最小可观测外壳（行为断言判据，与实现不同源） */
function makeModeSessionEnv(overrides = {}) {
  const calls = [];
  const net = { modeRole: 'host', halted: false, historyBaseline: 0 };
  const hud = {
    showToast: (msg, kind) => calls.push(['toast', msg, kind]),
    hideGameOver: () => calls.push(['hideGameOver'])
  };
  const animator = { killAll: (...a) => calls.push(['killAll', ...a]) };
  const flipRuntime = {
    active: false, transitioning: false,
    state: { actions: [] },
    isGameOver: () => false,
    requestResign: () => calls.push(['requestResign']),
    requestNextGame: () => { calls.push(['requestNextGame']); return true; },
    resetLocalGame: () => calls.push(['resetLocalGame']),
    requestModeSwitch: () => calls.push(['requestModeSwitch'])
  };
  const deps = {
    netMode: () => true, getNet: () => net,
    getGameOver: () => false, clearGameOver: () => calls.push(['clearGameOver']),
    getGs: () => ({ history: [{}, {}] }),
    getFlipRuntime: () => flipRuntime, getHud: () => hud, getAnimator: () => animator,
    netNextGame: () => calls.push(['netNextGame']),
    doResetLocalXiangqi: () => calls.push(['doResetLocalXiangqi']),
    doNetNextGameXiangqi: () => calls.push(['doNetNextGameXiangqi']),
    doResignXiangqi: () => calls.push(['doResignXiangqi']),
    ...overrides
  };
  return { deps, calls, net, hud, animator, flipRuntime };
}

/** ①⑤⑥⑫ 两份 ModeSession 描述符的顺序与行为 */
function assertSessionDescriptors(descFn = createModeSessionDescriptors, make = makeModeSessionEnv) {
  const env = make();
  const [flip, xiangqi] = descFn(env.deps);
  check(flip?.id === 'flip' && xiangqi?.id === 'xiangqi', '陷棋会话须先于默认象棋会话注册');
  // 认输：陷棋委托 requestResign，象棋仍走 doResignXiangqi
  flip.resign(); xiangqi.resign();
  check(env.calls.some(c => c[0] === 'requestResign') && env.calls.some(c => c[0] === 'doResignXiangqi'),
    '全局认输须按会话分流，禁止玩法硬编码');
  // 重开：联机终局态房主走 netNextGame；本地态走会话重开并清终局面板/标志
  const termEnv = make({ getGameOver: () => true });
  const [termFlip] = descFn(termEnv.deps);
  termFlip.restart();
  check(termEnv.calls.some(c => c[0] === 'netNextGame'), '联机终局态重开须开下一局');
  const local = make({ netMode: () => false });
  const [localFlip] = descFn(local.deps);
  localFlip.restart();
  check(local.calls.some(c => c[0] === 'killAll') && local.calls.some(c => c[0] === 'hideGameOver')
    && local.calls.some(c => c[0] === 'clearGameOver')
    && local.calls.some(c => c[0] === 'resetLocalGame'),
    '陷棋会话重开必须隐藏终局面板、清 gameOver 并复位迷阵');
  // 下一局 / 对局进行中判定
  flip.nextGame();
  check(env.calls.some(c => c[0] === 'requestNextGame'), '陷棋会话下一局必须调用 requestNextGame()');
  env.flipRuntime.state.actions.push({});
  check(flip.isNetGameInProgress() === true, '陷棋落子未终局应为进行中');
  const over = make({ getGameOver: () => true });
  const [overFlip, overXiangqi] = descFn(over.deps);
  over.flipRuntime.isGameOver = () => true;
  check(overFlip.isNetGameInProgress() === false && overXiangqi.isNetGameInProgress() === false,
    '终局态不得判为对局进行中（允许终局切玩法）');
}

/** 重开联机门禁行为 */
function assertNetRestartGate(gateFn = restartWithNetGate, make = makeModeSessionEnv) {
  const local = make({ netMode: () => false });
  gateFn(local.deps, () => local.calls.push(['localRestart']));
  check(local.calls.filter(c => c[0] === 'localRestart').length === 1, '单机须直接本地重开');
  const inGame = make({ getGameOver: () => false });
  gateFn(inGame.deps, () => inGame.calls.push(['localRestart']));
  check(!inGame.calls.some(c => c[0] === 'localRestart') && inGame.calls.some(c => c[0] === 'toast' && c[2] === 'warn'),
    '联机对局中不得重开');
  const terminal = make({ getGameOver: () => true });
  gateFn(terminal.deps, () => terminal.calls.push(['localRestart']));
  check(terminal.calls.some(c => c[0] === 'netNextGame'), '联机终局态可用（开下一局）');
  const guest = make({ getGameOver: () => true, getNet: () => ({ ...make().net, modeRole: 'guest', historyBaseline: 0 }) });
  gateFn(guest.deps, () => guest.calls.push(['localRestart']));
  check(!guest.calls.some(c => c[0] === 'netNextGame') && guest.calls.some(c => c[0] === 'toast' && c[1].includes('等待房主')),
    '客端终局态须等待房主开下一局');
}

/** 安装入口：两份会话 + 功能菜单按钮全局唯一接线 */
function assertSessionInstall(installFn = installModeSessions, make = makeModeSessionEnv) {
  const env = make();
  const registered = [];
  const buttons = {};
  const doc = { getElementById: id => (buttons[id] = { handler: null, addEventListener(_t, fn) { this.handler = fn; } }) };
  installFn(env.deps, { register: s => registered.push(s), active: () => registered.find(s => s.isActive()) ?? null }, doc);
  check(registered.length === 2 && registered[0].id === 'flip' && registered[1].id === 'xiangqi',
    '必须按 flip → xiangqi 注册两个 ModeSession');
  check(typeof buttons['btn-mode']?.handler === 'function', '功能菜单「玩法」按钮须全局接线一次');
  buttons['btn-mode'].handler();
  check(env.calls.some(c => c[0] === 'requestModeSwitch'), '玩法按钮须委托当前会话 requestModeSwitch');
}

/** ⑩⑪⑫ main 薄接线纯决策行为 */
function assertWiringPolicies(impl = {
  resolveBoardPickWorld, shouldRouteFlipWire, shouldRejectXiangqiWireInFlip,
  runNetResignSync, shouldRecoverShadowOnLoopError
}) {
  check(impl.resolveBoardPickWorld(1, 2, false, () => 'flip', () => 'xiangqi') === 'xiangqi'
    && impl.resolveBoardPickWorld(1, 2, true, () => 'flip', () => 'xiangqi') === 'flip',
    'inputGame.fromWorld 非迷阵态必须回退 9×10 fromWorld（防象棋无法走子）');
  check(impl.shouldRouteFlipWire('{"t":"chain-tip"}', true, t => t.includes('chain-tip')) === true
    && impl.shouldRouteFlipWire('{"t":"move"}', true, () => false) === false
    && impl.shouldRouteFlipWire('{"t":"chain-tip"}', false, () => true) === false,
    'onNetWire 不得按 active 过滤 chain-tip（转场途中到达须放行）');
  check(impl.shouldRejectXiangqiWireInFlip(true) === true && impl.shouldRejectXiangqiWireInFlip(false) === false,
    '迷阵态须拒绝象棋帧，防串线');
  const calls = [];
  const r = impl.runNetResignSync({
    encodeMatchWire: () => 'wire',
    sendPeer: t => { calls.push('send-resign:' + t); return true; },
    fanoutSpectators: () => calls.push('fanout-spectators'),
    exchangeScore: () => calls.push('exchange-score')
  });
  check(r.steps.join(',') === NET_RESIGN_WIRE_ORDER.join(',')
    && calls[0] === 'send-resign:wire' && calls[2] === 'exchange-score',
    'netResign 必须先发 resign 再发 score，防对端战绩分叉停局');
  check(impl.shouldRecoverShadowOnLoopError('depthTexture=null') === true
    && impl.shouldRecoverShadowOnLoopError('updateShadow failed') === true
    && impl.shouldRecoverShadowOnLoopError('other error') === false,
    '主循环捕获 depthTexture 异常必须调用阴影自愈');
}

/** ⑫ hooks 的联机进行中判定行为 */
function assertHooksNetGate(hookFn = createFlipRuntimeHooks, make = makeHookShell) {
  const env = make();
  const hooks = hookFn(env.shell);
  check(hooks.isNetGameInProgress() === true, '联机进行中应返回 true');
  env.net.ready = false;
  check(hooks.isNetGameInProgress() === false, '未建链不得判为对局进行中');
  env.net.ready = true;
  env.modeRegistry.active = () => ({ isNetGameInProgress: () => false });
  check(hooks.isNetGameInProgress() === false, '须由 ModeSession 提供 isNetGameInProgress');
}
/** 同时兼容顶层 function 与类方法（按同缩进闭合大括号截断） */
function fnBody(src, name) {
  const re = new RegExp('^[ \\t]{0,6}(?:export[ \\t]+)?(?:private[ \\t]+)?(?:async[ \\t]+)?(?:function[ \\t]+)?' + name + '[ \\t]*\\([^)\\n]*\\)[ \\t]*(?::[^\\{\\n;]+)?[ \\t]*\\{', 'm');
  const m = re.exec(src);
  check(!!m, '找不到 ' + name);
  const start = m.index;
  const indent = src.slice(src.lastIndexOf('\n', start) + 1, start).length;
  // 顶格写的类方法（async switchMode 等）闭合缩进为 +2；顶层 function 闭合为 +0
  const isClassMethod = m[0].startsWith('async') || (indent === 0 && !m[0].includes('function'));
  const deltas = isClassMethod ? [2, 0] : [0, 2];
  for (const d of deltas) {
    const closeRe = new RegExp('^[ \\t]{' + (indent + d) + '}\\}', 'm');
    const cm = closeRe.exec(src.slice(start + m[0].length));
    if (cm) return src.slice(start, start + m[0].length + cm.index + cm[0].length);
  }
  throw new Error('找不到 ' + name + ' 结束');
}

/** ① 认输分流：全局菜单委托 ModeSession，陷棋会话走 requestResign */
function assertResignDispatch(main, descFn = createModeSessionDescriptors) {
  const body = fnBody(main, 'doResign');
  check(body.includes('modeRegistry.active()') && body.includes('active?.resign()'),
    'doResign 必须委托 ModeSession，禁止玩法硬编码');
  check(!body.includes('flipRuntime?.active'), 'doResign 不得出现 flipRuntime?.active 分流');
  const env = makeModeSessionEnv();
  const [flip, xiangqi] = descFn(env.deps);
  check(flip?.id === 'flip' && xiangqi?.id === 'xiangqi', '陷棋会话须先于默认象棋会话注册');
  flip.resign(); xiangqi.resign();
  check(env.calls.some(c => c[0] === 'requestResign') && env.calls.some(c => c[0] === 'doResignXiangqi'),
    '陷棋会话认输必须调用 requestResign()');
}

/** ② 认输协议与终局上报：发 flip-resign + reportGameOver，对端分支也上报（行为断言） */
function assertResignFlow(impl = { buildFlipResignWire, shouldAcceptFlipResign, deriveResignEndReason }) {
  const wire = impl.buildFlipResignWire('host', 3);
  check(wire.t === 'flip-resign' && wire.gameIndex === 3 && wire.from === 'host',
    'requestResign 必须广播 flip-resign（不复用 9×10 netResign）');
  const base = { kind: 'flip-resign', wire, gameIndex: 3, hasState: true, hasEndReason: false, isGameOver: false };
  check(impl.shouldAcceptFlipResign(base) === true, '同局号合法座位认输帧必须被接受');
  check(impl.shouldAcceptFlipResign({ ...base, wire: { ...wire, gameIndex: 2 } }) === false, '异局号认输帧必须拒绝');
  check(impl.shouldAcceptFlipResign({ ...base, wire: { ...wire, from: 'spectator' } }) === false, '观众认输帧必须拒绝');
  check(impl.shouldAcceptFlipResign({ ...base, hasEndReason: true }) === false, '已有终局不得重复认输');
  check(impl.shouldAcceptFlipResign({ ...base, isGameOver: true }) === false, '已终局不得重复认输');
  const end = impl.deriveResignEndReason('guest', seat => (seat === 'host' ? 'r' : 'b'));
  check(end.loser === 'b' && end.winner === 'r' && end.by === 'resign',
    '认输帧败方须由座位阵营色派生，胜方取反');
}
function assertResignRuntime(rt, impl) {
  assertResignFlow(impl);
  // 窄接线锚点：两端均须走统一 finishWithRout 上报终局面板
  const req = fnBody(rt, 'requestResign');
  check(req.includes('this.finishWithRout()'), 'requestResign 必须走 finishWithRout 上报终局面板');
  const handle = rt.slice(rt.indexOf('handleWire('));
  const resignCase = handle.slice(handle.indexOf("case 'flip-resign'"), handle.indexOf("case 'flip-next'"));
  check(resignCase.includes('this.finishWithRout()'), '对端收到 flip-resign 必须走 finishWithRout 上报终局面板');
}

/** ③ 溃散终局走统一面板信息，且公开视图派生（行为断言） */
function assertGameOverInfoFlow(infoFn = buildFlipGameOverInfo) {
  const view = { cells: [{ k: 'dark' }, { k: 'open', p: { side: 'r' } }, { k: 'open', p: { side: 'b' } }], flipNo: 5, pool: [1, 2, 3] };
  const end = { winner: 'r', loser: 'b', by: 'resign' };
  const info = infoFn({ view, end, mySide: 'r', isNet: true, isHost: true, netHalted: false });
  check(info && info.title === '红方胜' && info.tone === 'win', '终局信息须由公开视图派生胜方/色调');
  check(info.detail.includes('认输') && info.stats.some(([k, v]) => k === '牌池余量' && v === '3'),
    '终局信息须含终局方式与牌池余量');
  check(info.canNext === true, '联机房主未停局须开放开下一局');
  check(infoFn({ view, end, mySide: 'b', isNet: true, isHost: false, netHalted: false })?.canNext === false,
    '客端不得开放开下一局');
  check(infoFn({ view, end, mySide: 'r', isNet: false, isHost: true, netHalted: false })?.canNext === false,
    '单机不得开放联机下一局');
  check(infoFn({ view: null, end, mySide: 'r', isNet: true, isHost: true, netHalted: false }) === null,
    '无公开视图时不得生成终局信息');
  // 暗格身份不得进入终局信息
  const darkView = { ...view, cells: [{ k: 'dark', p: { side: 'b' } }] };
  const darkInfo = infoFn({ view: darkView, end, mySide: 'r', isNet: true, isHost: true, netHalted: false });
  check(!JSON.stringify(darkInfo).includes('暗棋'), '终局信息不得泄露暗格身份');
}
function assertRoutPanel(rt, infoFn) {
  assertGameOverInfoFlow(infoFn);
  const after = fnBody(rt, 'afterAction');
  check(after.includes('this.finishWithRout()'), 'afterAction 终局必须调用 finishWithRout()');
  const info = fnBody(rt, 'buildGameOverInfo');
  check(/projectPublicView\(s\)/.test(info), '终局信息必须由公开视图派生');
  check(!/\bgs\./.test(info), '终局信息不得读取 9×10 GameState');
}

/** ③b AI 落定解锁：aiBusy 必须在终局分支之外清零，否则第二回合输入永久锁死（行为断言） */
function assertAiUnlockFlow(planFn = planAfterAction) {
  const playing = planFn({ hasState: true, status: 'playing' });
  check(playing.unlockAi === true && playing.syncControls === true && playing.finishWithRout === false,
    '对局中动作落定须解锁 aiBusy 并同步控件');
  const terminal = planFn({ hasState: true, status: 'over' });
  check(terminal.unlockAi === true && terminal.finishWithRout === true && terminal.syncControls === false,
    '终局动作落定须先解锁 aiBusy 再走溃散上报（防第二回合死锁）');
  check(planFn({ hasState: false, status: '' }).unlockAi === false, '无状态不得解锁');
}
function assertAiUnlock(rt, planFn) {
  assertAiUnlockFlow(planFn);
  const tick = fnBody(rt, 'tick');
  check(tick.includes('this.aiBusy = true'), 'tick 必须在 AI 思考前置 aiBusy');
  const after = fnBody(rt, 'afterAction');
  const clearAt = after.indexOf('this.aiBusy = false');
  const routAt = after.indexOf('if (plan.finishWithRout)');
  check(clearAt > 0 && routAt > 0 && clearAt < routAt,
    'afterAction 必须在终局分支之前清零 this.aiBusy = false（防第二回合死锁）');
}

/** ④ main 终局面板接线：onFlipGameOver + hooks 注入 */
function assertPanelHook(main) {
  const fn = fnBody(main, 'onFlipGameOver');
  check(fn.includes('hud.showGameOver('), 'onFlipGameOver 必须显示结束面板');
  check(fn.includes('gameOver = true'), 'onFlipGameOver 必须同步 gameOver 标志');
  assertHooksWiring();
}

/** ⑤ 重开清理：全局菜单委托 ModeSession；联机终局态允许开下一局 */
function assertResetClean(main, rt, descFn = createModeSessionDescriptors) {
  const body = fnBody(main, 'doReset');
  check(body.includes('modeRegistry.active()') && body.includes('active?.restart()'),
    'doReset 必须委托 ModeSession');
  check(!body.includes('flipRuntime?.active'), 'doReset 不得出现玩法硬编码');
  assertNetRestartGate();
  const local = makeModeSessionEnv({ netMode: () => false });
  const [localFlip] = descFn(local.deps);
  localFlip.restart();
  check(local.calls.some(c => c[0] === 'hideGameOver') && local.calls.some(c => c[0] === 'clearGameOver')
    && local.calls.some(c => c[0] === 'resetLocalGame'),
    '陷棋会话重开必须隐藏终局面板、清 gameOver 并复位迷阵');
  const reset = fnBody(rt, 'resetLocalGame');
  for (const key of ['this.flipBusy = false', 'this.aiBusy = false', 'this.endReason = null', 'this.hooks.onGameReset()']) {
    check(reset.includes(key), 'resetLocalGame 必须清 ' + key);
  }
}

/** ⑥ 第二回合行为判据 */
function assertNextGameFlow(buildWire = buildFlipNextWire, steps = NEXT_GAME_STEPS) {
  check(steps[0] === 'broadcast-flip-next' && steps[1] === 'resetLocalGame' && steps[2] === 'startNetChain',
    '第二回合协议顺序须冻结：先广播 flip-next 再复位、再建链');
  const wire = buildWire(7);
  check(wire.t === 'flip-next' && wire.gameIndex === 7 && wire.from === 'host',
    'flip-next 帧须携带递增后的局号与 host 来源');
}
/** ⑥ 第二回合：全局菜单委托 ModeSession；flip-next 先于 chain-tip，chain-tip 双向补齐 */
function assertNextGame(main, rt, descFn = createModeSessionDescriptors) {
  const netNext = fnBody(main, 'netNextGame');
  check(netNext.includes('modeRegistry.active()') && !netNext.includes('flipRuntime?.active'),
    'netNextGame 必须委托 ModeSession，禁止玩法硬编码');
  const env = makeModeSessionEnv();
  const [flip] = descFn(env.deps);
  flip.nextGame();
  check(env.calls.some(c => c[0] === 'requestNextGame'), '陷棋会话下一局必须调用 requestNextGame()');
  assertNextGameFlow();
  const req = fnBody(rt, 'requestNextGame');
  check(req.includes('ms.nextGame()'), 'requestNextGame 必须递增 matchSession 局号');
  check(req.indexOf('buildFlipNextWire(gi)') >= 0 && req.indexOf('buildFlipNextWire(gi)') < req.indexOf('this.startNetChain()'),
    'requestNextGame 必须先广播 flip-next 再建链，防客端丢 chain-tip');
  check(req.includes('this.resetLocalGame()'), 'requestNextGame 必须复位本地局面');
  const tip = fnBody(rt, 'handleWire').slice(fnBody(rt, 'handleWire').indexOf("case 'chain-tip'"));
  check(tip.includes("t: 'chain-tip'"), 'chain-tip 必须回发本机链尖促成双向补齐');
}

/** ⑦ 井盖「秦风陷棋」竖排 + 随视角正向可读 */
function assertSiloText(silo, rt, batch) {
  const tex = fnBody(silo, 'createFlipSiloTexture');
  for (const ch of ['秦', '风', '陷', '棋']) check(tex.includes("'" + ch + "'"), '井盖贴图必须刻「' + ch + '」');
  check(/VERTICAL_COLUMNS\s*=\s*GLYPH_H\s*>=\s*GLYPH_W/.test(silo), '竖排须按规格尺寸派生');
  const face = fnBody(batch, 'faceAll');
  check(/Math\.atan2\(dx,\s*dz\)/.test(face), 'faceAll 必须按相机水平方位 Math.atan2(dx,dz) 求 yaw');
  check(batch.includes('setFromAxisAngle(_yAxis, st.yaw)'), 'faceAll 必须按 yaw 旋转盖面实例');
  check(batch.includes('new THREE.InstancedMesh(G[geoKey], mapMat(k), 32)'),
    '井盖须跨 32 枚 InstancedMesh 合批（10 类几何各 1 draw call）');
  check(batch.includes("const ALL_KEYS = [...STATIC_KEYS, ...DYNAMIC_KEYS] as const;"),
    '井盖合批类别须完整（4 静态 + 6 动态）');
  check(rt.includes('this.siloBatch?.faceAll(cam)'), 'tick 必须每帧刷新全部井盖朝向');
}

/** ⑧ 切玩法 / 卡死转场自愈 / 联机协商前置门禁的行为断言 */
function assertModeSwitchPolicy(impl = {
  nextModeFromActive, planTransitionRecovery, isSameModeRestart,
  canProposeModeSwitch, shouldReenterSwitch
}) {
  check(impl.nextModeFromActive(false) === 'flip' && impl.nextModeFromActive(true) === 'xiangqi',
    '玩法按钮须在 flip ↔ xiangqi 间切换');
  const stuck = impl.planTransitionRecovery({
    transitioning: true, boardFlipping: true, boardFlippingAlive: false, boardFoldAlive: false
  });
  check(stuck.abortBoardFlip === true && stuck.clearTransitioning === true,
    'recoverStuckTransition 必须自愈 _flipping 与 transitioning 残留标志');
  const alive = impl.planTransitionRecovery({
    transitioning: true, boardFlipping: true, boardFlippingAlive: true, boardFoldAlive: false
  });
  const folding = impl.planTransitionRecovery({
    transitioning: true, boardFlipping: false, boardFlippingAlive: false, boardFoldAlive: true
  });
  check(alive.abortBoardFlip === false && alive.clearTransitioning === false
    && folding.clearTransitioning === false, '存活转场不得误杀 _flipping / transitioning');
  check(impl.isSameModeRestart(true, true) === true && impl.isSameModeRestart(false, false) === true
    && impl.isSameModeRestart(true, false) === false && impl.isSameModeRestart(false, true) === false,
    '同玩法点击必须重新开局（wantFlip === active）');
  check(impl.canProposeModeSwitch({ linkAlive: true, undoPending: false, mySeat: 'host' }).ok === true
    && impl.canProposeModeSwitch({ linkAlive: false, undoPending: false, mySeat: 'host' }).ok === false
    && impl.canProposeModeSwitch({ linkAlive: true, undoPending: true, mySeat: 'host' }).ok === false
    && impl.canProposeModeSwitch({ linkAlive: true, undoPending: false, mySeat: null }).ok === false,
    '联机协商须拦截断链/悔棋协商中/观战席');
  check(impl.shouldReenterSwitch(false) === true && impl.shouldReenterSwitch(true) === false,
    '真转场进行中须防重入');
}

/** ⑧ 切换玩法必须重新开局：同玩法点击也重置、下拉非联机即切盘、转场标志可强制解锁 */
function assertSwitchResets(rt, main, anim) {
  check(/export function abortBoardFlip\(\): void \{\s*_flipping = false;/.test(anim),
    'boardFlip 必须提供 abortBoardFlip() 清除 _flipping');
  assertModeSwitchPolicy();
  const sw = fnBody(rt, 'switchMode');
  check(/if \(isBoardFlipping\(\)\) abortBoardFlip\(\)/.test(sw), 'switchMode 必须先 if (isBoardFlipping()) abortBoardFlip() 解锁残留转场');
  const rec = fnBody(rt, 'recoverStuckTransition');
  check(rec.includes('planTransitionRecovery('), 'recoverStuckTransition 必须走自愈策略');
  check(sw.includes("this.hooks.resetSharedStage('mode-switch'")
    && fnBody(main, 'resetSharedStage').includes('resetSharedStageOnStage(')
    && read('src/render/stageReset.ts').includes('deps.animator.killAll(false'),
    'switchMode 必须走共享舞台单一复位契约清理旧补间');
  check(sw.includes('this.flipBusy = false') && sw.includes('this.aiBusy = false'),
    'switchMode 必须显式清 flipBusy / aiBusy（killAll 跳过 onComplete）');
  check(sw.includes('isSameModeRestart(wantFlip, this.active)'), 'switchMode 必须走同玩法重新开局策略');
  check(sw.includes('this.resetLocalGame()') && sw.includes('this.hooks.resetXiangqiBoard()'),
    'switchMode 同玩法分支必须重建目标玩法棋盘');
  const init = fnBody(rt, 'initUI');
  check(init.includes("document.getElementById('btn-mode')") && !init.includes('flip-mode-select'),
    '玩法切换唯一入口为功能菜单按钮，联机面板下拉已删除');
  check(fnBody(rt, 'requestModeSwitch').includes('this.recoverStuckTransition()')
    && rt.includes('canProposeModeSwitch(') && rt.includes('shouldReenterSwitch('),
    'requestModeSwitch 必须调用 recoverStuckTransition 与联机协商前置门禁');
  check(!rt.includes("this.btnMode.addEventListener('click'"),
    '玩法按钮必须由全局菜单统一接线，玩法运行时不得自行抢绑');
  check(fnBody(main, 'doReset').includes('abortBoardFlip()'), 'doReset 必须解锁残留转场');
}

/** ⑨ 全面沿用象棋动作演出 + 4×8 坐标映射 + 井盖几何共享（性能） */
function assertCombatReuse(rt, main, silo, input, constants, moveAction, captureAction) {
  const onSelect = rt.slice(rt.indexOf('onSelect: (sel: any)'), rt.indexOf('onDeselect: ()'));
  check(!onSelect.includes('this.clearSelection()'), 'onSelect 严禁调用 clearSelection()（会抹掉 input.selected）');
  check(fnBody(rt, 'commitMove').includes('this.hooks.playCombatMove('),
    'commitMove 必须委托 CombatDirector 演出，不得另写简易位移');
  assertCombatDelegation();
  check(rt.includes('setCoordMapper(flipToWorld)'), '迷阵态必须覆写全局格→世界映射');
  // 已联机状态下玩法协商：对方提议必须有「同意/拒绝」UI，仅对局进行中拒绝
  const gateEnv = makeModeSessionEnv();
  const [gateFlip] = createModeSessionDescriptors(gateEnv.deps);
  gateEnv.flipRuntime.state.actions.length = 0;
  check(rt.includes('this.hooks.isNetGameInProgress?.()')
    && gateFlip.isNetGameInProgress() === false,
    '联机切玩法仅对局进行中拒绝，未开局/局间允许协商');
  const abortEnv = makeHookShell();
  abortEnv.routSequence.active = true;
  const abortHooks = createFlipRuntimeHooks(abortEnv.shell);
  abortHooks.abortRout();
  check(FLIP_ANIM.includes('isBoardFlippingAlive') && rt.includes('isBoardFlippingAlive()')
    && rt.includes('this.hooks.abortRout?.()')
    && abortEnv.calls.some(c => c[0] === 'routAbort'),
    '终局切玩法必须中止溃散演出并用存活判据自愈假 flipping');
  check(constants.includes('export function cellWorld(') && constants.includes('export function setCoordMapper('),
    'constants 必须提供可覆写 cellWorld 映射');
  check(moveAction.includes('cellWorld(') && captureAction.includes('cellWorld('),
    '动作演出必须使用可覆写 cellWorld');
  check(input.includes('this.game.pickRadius'), '拾取必须支持迷阵 pickRadius 防跨格误拾');
  check(silo.includes('function siloGeos()') && !silo.includes('for (const g of geos) g.dispose()'),
    '井盖几何必须 32 枚共享缓存且 dispose 不误删共享几何');
}

/** ⑩ WebGPU 阴影失效自愈 + 提示层（暗棋上/明棋下）+ 三类棋子状态展示 */
function assertLivePlayFixes(rt, main, scene, effects, html, hudSrc) {
  const rec = fnBody(scene, 'recoverFromShadowError');
  check(rec.includes('this._shadowOnDemand = false') && rec.includes('l.castShadow = false')
    && rec.includes('this.renderer.shadowMap.enabled = false'),
    'recoverFromShadowError 必须关闭阴影按需更新、全灯投影与 shadowMap');
  check(!rec.includes('if (this._shadowRecoveryDone) return;'),
    'recoverFromShadowError 必须幂等（禁止一次早退导致二次失效无法自愈）');
  const enable = fnBody(scene, 'setShadowsEnabled');
  check(enable.includes("this.backend !== 'webgpu'") && enable.includes('!this._shadowRecoveryDone'),
    'setShadowsEnabled 必须禁止 WebGPU 与已自愈会话重开投影（防切档/下一局复现 depthTexture）');
  assertWiringPolicies();
  check(main.includes('shouldRecoverShadowOnLoopError(msg)') && main.includes('recoverFromShadowError'),
    '主循环捕获 depthTexture 异常必须调用阴影自愈');
  check(effects.includes('setHintLayer(') && effects.includes('_applyHintLayer('),
    'Effects 必须支持落点/击杀提示层级覆写');
  check(rt.includes('setHintLayer?.(0.068, 4)'),
    '迷阵态必须把落点/击杀提示抬到井盖之上、明棋之下（0.068 / order 4）');
  for (const id of ['cap-label-kill', 'cap-label-alive', 'flip-remain-row', 'flip-remain-chips']) {
    check(html.includes('id="' + id + '"'), 'HUD 必须含 #' + id);
  }
  check(!html.includes('id="flip-piece-states"'), '禁止另起纯文字状态面板，须复用象棋 chip UI');
  check(hudSrc.includes('renderFlipStates(') && hudSrc.includes('captured-chip is-dark'),
    '击杀/存活/剩余必须复用象棋 .captured-chip 风格且暗牌统一 is-dark');
  const hud = fnBody(rt, 'updateHud');
  check(hud.includes('renderFlipStates'), 'updateHud 必须通过 hud.renderFlipStates 刷新三类状态');
  // WebGPU 侧根治：初始化即关主光投影，杜绝 updateShadow 读 null.depthTexture
  const initShadow = fnBody(scene, '_initShadowAutoUpdate');
  check(initShadow.includes('l.castShadow = false') && initShadow.includes('this.renderer.shadowMap.enabled = false'),
    'WebGPU 后端初始化必须关闭全部灯投影与 shadowMap（防 depthTexture=null 崩溃）');
  // 玩法规则随切换：应用名「列棋」/ 玩法名「象棋」「陷棋」/ 帮助规则双套
  check(html.includes('<title>秦风·列棋 3D</title>') && html.includes('>玩法：象棋</button>')
    && html.includes('陷棋（暗棋）'), '页面标题用列棋、玩法按钮用当前玩法名象棋/陷棋');
  check(hudSrc.includes('FLIP_RULE_CHEATSHEET') && hudSrc.includes('setRuleMode(')
    && hudSrc.includes('isFlip ? FLIP_RULE_CHEATSHEET : RULE_CHEATSHEET'),
    '帮助规则必须按玩法切换（象棋 ↔ 陷棋）');
  check(rt.includes("setRuleMode?.('flip')") && rt.includes("setRuleMode?.('xiangqi')"),
    '切换玩法必须同步切换帮助规则');
  // 切回象棋复挂缓存棋子，避免 rebuildPieces 全量重建卡顿
  check(rt.includes('xiangqiCache') && rt.includes('this.hooks.resetXiangqiBoard(this.xiangqiCache?.pieces)'),
    '切回象棋必须复挂缓存棋子，禁止全量重建');
  const hookEnv = makeHookShell();
  const initialMeshes = [];
  hookEnv.sceneSys.piecesGroup.children.length = 0;
  for (let f = 0; f < 9; f++) for (let r = 0; r < 10; r++) {
    const m = { userData: { cell: { file: f, rank: r }, __poseBaseline: true } };
    hookEnv.sceneSys.piecesGroup.add(m);
    initialMeshes[f] ??= []; initialMeshes[f][r] = m;
  }
  hookEnv.shell.getPieceMeshes = () => initialMeshes;
  const hooksForInit = createFlipRuntimeHooks(hookEnv.shell);
  check(rt.includes('if (!this.hooks.isXiangqiInitial()) this.hooks.resetXiangqiBoard();')
    && hooksForInit.isXiangqiInitial() === true,
    '首次离开残局象棋必须先归位初始 32 子再缓存，防切回缺子');
  // 阶段 2 / T-22：缓存复挂逻辑已抽到 core/flip/xiangqiBoardRestore.ts（行为断言见 check-mode-stage）
  const restoreSrc = read('src', 'core', 'flip', 'xiangqiBoardRestore.ts');
  const restoreEnv = makeHookShell();
  let poseResets = 0, rebuilds = 0;
  restoreEnv.shell.resetPiecePresentation = () => poseResets++;
  restoreEnv.shell.rebuildPieces = () => rebuilds++;
  const restoreHooks = createFlipRuntimeHooks(restoreEnv.shell);
  const goodCache = [];
  for (let f = 0; f < 9; f++) for (let r = 0; r < 10; r++) {
    goodCache.push({ userData: { cell: { file: f, rank: r }, __poseBaseline: true } });
  }
  restoreHooks.resetXiangqiBoard(goodCache);
  restoreHooks.resetXiangqiBoard([{ userData: { cell: { file: 0, rank: 0 }, __poseBaseline: true } }]);
  check(restoreSrc.includes('isXiangqiCacheValid(')
    && restoreSrc.includes('deps.resetPiecePresentation(m, w)')
    && poseResets === 90 && rebuilds === 1,
    'resetXiangqiBoard 必须校验缓存并恢复出厂表现基线');
  const flipRules = hudSrc.slice(hudSrc.indexOf('FLIP_RULE_CHEATSHEET = ['), hudSrc.indexOf('];', hudSrc.indexOf('FLIP_RULE_CHEATSHEET = [')));
  check((flipRules.match(/\['/g) || []).length <= 6, '陷棋规则须精简为 ≤6 条');
  check(html.includes('id="btn-mode-negotiate-accept"') && html.includes('id="btn-mode-negotiate-reject"')
    && rt.includes('respondModeProposal(true)') && rt.includes('respondModeProposal(false)'),
    '联机玩法协商浮层必须有同意/拒绝按钮并绑定 respondModeProposal');
  check(!html.includes('id="flip-net-mode"') && !html.includes('id="btn-flip-mode-propose"')
    && !rt.includes('refreshNetUI'),
    '联机浮层内玩法提议设计须删除，唯一入口为功能菜单玩法按钮');
  check(rt.includes('const seat = w.from;') && rt.includes('this.verifiers[seat] = new ChainVerifier(tipBytes);')
    && rt.includes('vA.canVerify(flipNo, nodeA)'),
    'chain-tip 须按发件座位存验证器，且双源非破坏性预检');
  check(rt.includes('savedTips[peer] && savedVerifiers[peer]'),
    'startNetChain 须保留转场途中已收到的对端链尖/验证器');
  check(rt.includes('this.verifiers[seat] = new ChainVerifier(this.myChain.tip)'),
    'startNetChain 须为自身座位建 ChainVerifier（双源校验要求 host/guest 均存在）');
  check(main.includes('shouldRouteFlipWire(') && main.includes('shouldRejectXiangqiWireInFlip(')
    && !main.includes("fw.t === 'mode-propose' || fw.t === 'mode-accept'"),
    'onNetWire 不得按 active 过滤 chain-tip（转场途中到达须放行）');
  check(html.includes('id="mode-negotiate"') && html.includes('id="mode-negotiate-title"')
    && html.includes('id="mode-negotiate-status"') && html.includes('正在协商……'),
    '联机玩法协商浮层须含「切换玩法：玩法名称」与「正在协商……」');
  check(rt.includes('this.showModeNegotiate(next, \'正在协商……\', false)')
    && rt.includes('this.proposeMode(next)'),
    '功能菜单玩法按钮在联机态须直接发起协商并显示浮层');
  check(main.includes('historyBaseline') && main.includes('net.historyBaseline = gs.history.length'),
    '对局进行中判定须排除恢复的本地存档（historyBaseline）');
  check(main.includes('runNetResignSync('),
    'netResign 必须先发 resign 再发 score，防对端战绩分叉停局');
}

/** ⑪ L3 三项修复 + AI 品质（拾取回退 / 终局切玩法 / 规则准确 / AI 难度与反全知） */
function assertL3Fixes(main, html, hudSrc, aiSrc, rt, pickWorld = resolveBoardPickWorld) {
  check(main.includes('resolveBoardPickWorld(')
    && pickWorld(1, 2, false, () => 'flip', () => 'xiangqi') === 'xiangqi',
    'inputGame.fromWorld 非迷阵态必须回退 9×10 fromWorld（防象棋无法走子）');
  check(/#game-over\s*\{[^}]*pointer-events:\s*none/.test(html)
    && /\.game-over-panel\s*\{[^}]*pointer-events:\s*auto/s.test(html),
    '终局面板必须 pointer-events: none 不挡 HUD 玩法按钮（允许终局切玩法）');
  const rules = hudSrc.slice(hudSrc.indexOf('FLIP_RULE_CHEATSHEET = ['), hudSrc.indexOf('];', hudSrc.indexOf('FLIP_RULE_CHEATSHEET = [')));
  check(rules.includes('8 邻') && rules.includes('炮隔第一枚明棋吃第二枚'),
    '陷棋规则须含帅/将 8 邻吃子，且炮吃子与车区分');
  check(/allCandidates\(board, toMove, maximize\)/.test(aiSrc)
    && aiSrc.includes('includeFlips=false'),
    'AI 对手层不得按 hidden 翻指定暗格（反策略融合作弊）');
  check(rt.includes('detByLevel') && rt.includes('determinizations:'),
    '陷棋 AI 必须按难度接线 determinizations');
}

/** ⑫ 全局菜单 ↔ ModeSession 解耦 + 陷棋联机走子/终局协议 */
function assertModeSessionDecoupling(main, rt, descFn = createModeSessionDescriptors) {
  assertSessionInstall();
  assertSessionDescriptors(descFn);
  for (const fn of ['doReset', 'doResign', 'netNextGame', 'onFlipGameOver']) {
    check(!fnBody(main, fn).includes('flipRuntime?.active'), fn + ' 不得硬编码玩法分流');
  }
  assertHooksNetGate();
  const overEnv = makeModeSessionEnv({ getGameOver: () => true });
  const [overFlip] = descFn(overEnv.deps);
  overEnv.flipRuntime.isGameOver = () => true;
  check(overFlip.isNetGameInProgress() === false,
    '陷棋对局进行中判定须排除认输/溃散终局（允许终局切玩法）');
  const commit = fnBody(rt, 'commitMove');
  // 2026-12-27 G-04 迁移：落子前哈希计算已抽到 core/flip/moveHash.ts（computePreMoveHash），
  // 行为断言见 check-flip-move-hash.mjs；此处仍守「commitMove 走导出函数 + 把 preHash 发出」的接线。
  check(commit.includes('computePreMoveHash(this.state)')
    && commit.includes('preHash') && commit.includes('this.sendFlipMove(move, preHash)'),
    '陷棋联机走法哈希须取落子前公开视图（防接收端必报局面分叉）');
  const info = fnBody(rt, 'buildGameOverInfo');
  check(info.includes('buildFlipGameOverInfo(')
    && read('src/core/flip/endgameFlow.ts').includes('canNext: input.isNet && input.isHost && !input.netHalted'),
    '陷棋终局信息不得写死 canNext:false（须允许房主开下一局）');
  const wire = fnBody(rt, 'handleWire');
  const propose = wire.slice(wire.indexOf("case 'mode-propose'"), wire.indexOf("case 'mode-accept'"));
  check(!propose.includes('this.isGameOver()'),
    'mode-propose 不得以 isGameOver() 拒绝终局态切玩法（须仅由 isNetGameInProgress 判定）');
  // 阶段 2 / T-22：先手派生与 controller.replaceGame 已抽到 xiangqiBoardRestore.ts
  const restoreSrc = read('src', 'core', 'flip', 'xiangqiBoardRestore.ts');
  check(restoreSrc.includes('ms.sideToMove()') && restoreSrc.includes('controller.replaceGame(gs)'),
    '切回象棋须按联机轮红派生先手并 replaceGame（防多轮切玩法后现在不是你的回合）');
  check(fnBody(main, 'rebuildPieces').includes('while (sceneSys.piecesGroup.children.length)'),
    'rebuildPieces 必须兜底清空 piecesGroup 孤儿网格（防房主开下一局棋子重复）');
}

console.log('── T8/L1 · 迷阵终局 / 重开 / 井盖文字门禁 ──');

okPositive('认输分流：迷阵优先于 9×10 netResign', () => assertResignDispatch(MAIN));
okPositive('认输同步：flip-resign + 双方终局面板上报', () => assertResignRuntime(RT));
okPositive('溃散终局：统一面板且仅由公开视图派生', () => assertRoutPanel(RT));
okPositive('AI 落定解锁：aiBusy 在终局分支外清零', () => assertAiUnlock(RT));
okPositive('面板接线：onFlipGameOver + hooks 注入', () => assertPanelHook(MAIN));
okPositive('重开清理：gameOver / 面板 / flipBusy / endReason 归零', () => assertResetClean(MAIN, RT));
okPositive('第二回合：matchSession 局号递增 + flip-next 广播', () => assertNextGame(MAIN, RT));
okPositive('井盖「秦风陷棋」竖排 + 视角正向可读', () => assertSiloText(SILO, RT, BATCH));
okPositive('切换玩法即重新开局（含同玩法与转场中断自愈）', () => assertSwitchResets(RT, MAIN, FLIP_ANIM));
okPositive('全面沿用象棋动作演出 + 4×8 坐标映射 + 井盖几何共享', () =>
  assertCombatReuse(RT, MAIN, SILO, INPUT, CONSTANTS, MOVE_ACTION, CAPTURE_ACTION));
okPositive('WebGPU 阴影自愈 + 提示层 + 三类棋子状态 + 规则随玩法切换', () =>
  assertLivePlayFixes(RT, MAIN, SCENE, EFFECTS, HTML, HUD));
okPositive('L3 拾取回退 / 终局切玩法 / 规则准确 / AI 难度与反全知', () =>
  assertL3Fixes(MAIN, HTML, HUD, AI, RT));
okPositive('全局菜单 ↔ ModeSession 解耦 + 联机走子哈希 / 终局下一局协议', () =>
  assertModeSessionDecoupling(MAIN, RT));

okNegative('负样本：陷棋走法哈希取落子后视图（必报局面分叉）必须被拒', () => {
  const r = RT.replace('      ? computePreMoveHash(this.state) : null;', '      ? null : null;');
  assert.notEqual(r, RT);
  assert.throws(() => assertModeSessionDecoupling(MAIN, r), /落子前公开视图|preHash/);
});
okNegative('负样本：认输退回玩法硬编码分流必须被拒', () => {
  const m = MAIN.replace('active?.resign();',
    "if (flipRuntime?.active) flipRuntime.requestResign(); else doResignXiangqi();");
  assert.notEqual(m, MAIN);
  assert.throws(() => assertResignDispatch(m), /ModeSession|硬编码/);
});
okNegative('负样本：溃散终局只 syncControls 不上报面板必须被拒', () => {
  const r = RT.replace('    if (plan.finishWithRout) { this.finishWithRout(); return; }',
    '    if (plan.finishWithRout) { this.hooks.syncControls(); return; }');
  assert.notEqual(r, RT);
  assert.throws(() => assertRoutPanel(r), /finishWithRout/);
});
okNegative('负样本：终局信息泄露暗格身份必须被拒', () => {
  assert.throws(() => assertGameOverInfoFlow(i => i.view ? {
    title: '红方胜', detail: '陷棋终局 · 黑方认输', tone: 'win',
    stats: [['终局方式', '认输'], ['牌池余量', '3'], ['暗棋', 'b']],
    canNext: i.isNet && i.isHost && !i.netHalted, nextText: ''
  } : null), /暗格身份/);
});
okNegative('负样本：认输帧接受异局号/观众来源必须被拒', () => {
  assert.throws(() => assertResignFlow({
    ...{ buildFlipResignWire, deriveResignEndReason },
    shouldAcceptFlipResign: () => true
  }), /异局号/);
});
okNegative('负样本（注入）：重开不清终局面板必须被拒', () => {
  const badDesc = deps => {
    const [flip, xiangqi] = createModeSessionDescriptors(deps);
    return [{ ...flip, restart: () => {
      deps.getFlipRuntime().resetLocalGame();
    } }, xiangqi];
  };
  assert.throws(() => assertResetClean(MAIN, RT, badDesc), /隐藏终局面板/);
});
okNegative('负样本：aiBusy 只在终局分支清零（第二回合死锁）必须被拒', () => {
  const r = RT.replace(
    '    this.aiBusy = false;\n    if (plan.finishWithRout)',
    '    if (plan.finishWithRout) {\n      this.aiBusy = false;'
  );
  assert.notEqual(r, RT);
  assert.throws(() => assertAiUnlock(r), /aiBusy/);
  assert.throws(() => assertAiUnlockFlow(() => ({ unlockAi: false, finishWithRout: true, syncControls: false })),
    /解锁 aiBusy/);
});
okNegative('负样本：第二回合不广播 flip-next 必须被拒', () => {
  const r = RT.replace('this.send(buildFlipNextWire(gi));', 'void gi;');
  assert.notEqual(r, RT);
  assert.throws(() => assertNextGame(MAIN, r), /flip-next/);
  assert.throws(() => assertNextGameFlow(() => ({ t: 'noop' })), /flip-next/);
});
okNegative('负样本：井盖文字不随视角旋转必须被拒', () => {
  const b = BATCH.replace('Math.atan2(dx, dz)', '0');
  assert.notEqual(b, BATCH);
  assert.throws(() => assertSiloText(SILO, RT, b), /atan2/);
});
okNegative('负样本：井盖只剩「陷棋」二字必须被拒', () => {
  const s = SILO.split("drawGlyph(ctx, '秦'").join("drawGlyph(ctx, '迷'");
  assert.notEqual(s, SILO);
  assert.throws(() => assertSiloText(s, RT, BATCH), /秦/);
});
okNegative('负样本：切换玩法不解锁残留转场（永久无响应）必须被拒', () => {
  const sw = fnBody(RT, 'switchMode');
  const r = RT.replace(sw, sw.replace('if (isBoardFlipping()) abortBoardFlip();', 'void isBoardFlipping();'));
  assert.notEqual(r, RT);
  assert.throws(() => assertSwitchResets(r, MAIN, FLIP_ANIM), /abortBoardFlip/);
});
okNegative('负样本（注入）：同玩法点击不重新开局必须被拒', () => {
  assert.throws(() => assertModeSwitchPolicy({
    ...{ nextModeFromActive, planTransitionRecovery, canProposeModeSwitch, shouldReenterSwitch },
    isSameModeRestart: () => false
  }), /同玩法点击/);
});
okNegative('负样本（注入）：卡死转场不解锁 _flipping/transitioning 必须被拒', () => {
  assert.throws(() => assertModeSwitchPolicy({
    ...{ nextModeFromActive, isSameModeRestart, canProposeModeSwitch, shouldReenterSwitch },
    planTransitionRecovery: () => ({ abortBoardFlip: false, clearTransitioning: false })
  }), /自愈/);
});
okNegative('负样本（注入）：观战席/断链可发起玩法协商必须被拒', () => {
  assert.throws(() => assertModeSwitchPolicy({
    ...{ nextModeFromActive, planTransitionRecovery, isSameModeRestart, shouldReenterSwitch },
    canProposeModeSwitch: () => ({ ok: true })
  }), /观战席/);
});

okNegative('负样本：onSelect 调用 clearSelection 抹掉 input.selected 必须被拒', () => {
  const r = RT.replace('        if (this.selected) this.silos.get(this.selected.rank * 4 + this.selected.file)?.setSelected(false);',
    '        this.clearSelection();');
  assert.notEqual(r, RT);
  assert.throws(() => assertCombatReuse(r, MAIN, SILO, INPUT, CONSTANTS, MOVE_ACTION, CAPTURE_ACTION), /onSelect/);
});
okNegative('负样本：迷阵走子退回简易位移（不沿用 CombatDirector）必须被拒', () => {
  const r = RT.replace('this.hooks.playCombatMove(move, mesh, victim, finish);', 'finish();');
  assert.notEqual(r, RT);
  assert.throws(() => assertCombatReuse(r, MAIN, SILO, INPUT, CONSTANTS, MOVE_ACTION, CAPTURE_ACTION), /commitMove|playCombatMove/);
});

okNegative('负样本（注入）：主循环不处理 depthTexture 阴影异常必须被拒', () => {
  assert.throws(() => assertWiringPolicies({ ...{
    resolveBoardPickWorld, shouldRouteFlipWire, shouldRejectXiangqiWireInFlip, runNetResignSync
  }, shouldRecoverShadowOnLoopError: () => false }), /depthTexture/);
});
okNegative('负样本：setShadowsEnabled 允许 WebGPU 重开投影必须被拒', () => {
  const s = SCENE.replace("this.backend !== 'webgpu' && !this._shadowRecoveryDone", 'true');
  assert.notEqual(s, SCENE);
  assert.throws(() => assertLivePlayFixes(RT, MAIN, s, EFFECTS, HTML, HUD), /setShadowsEnabled/);
});
okNegative('负样本：阴影自愈一次早退（二次失效无法恢复）必须被拒', () => {
  const s = SCENE.replace('    const first = !this._shadowRecoveryDone;',
    '    if (this._shadowRecoveryDone) return;\n    const first = true;');
  assert.notEqual(s, SCENE);
  assert.throws(() => assertLivePlayFixes(RT, MAIN, s, EFFECTS, HTML, HUD), /幂等/);
});
okNegative('负样本：剩余牌池改用纯文字面板必须被拒', () => {
  const h = HTML.replace('id="flip-remain-row"', 'id="flip-piece-states"');
  assert.notEqual(h, HTML);
  assert.throws(() => assertLivePlayFixes(RT, MAIN, SCENE, EFFECTS, h, HUD), /flip-remain-row|flip-piece-states/);
});

okNegative('负样本（注入）：inputGame.fromWorld 非迷阵态返回 null 必须被拒', () => {
  assert.throws(() => assertL3Fixes(MAIN, HTML, HUD, AI, RT, () => null), /fromWorld/);
});
okNegative('负样本（注入）：认输先发 score 再发 resign 必须被拒', () => {
  assert.throws(() => assertWiringPolicies({ ...{
    resolveBoardPickWorld, shouldRouteFlipWire, shouldRejectXiangqiWireInFlip, shouldRecoverShadowOnLoopError
  }, runNetResignSync: deps => {
    const text = deps.encodeMatchWire();
    deps.exchangeScore();
    deps.fanoutSpectators(text);
    deps.sendPeer(text);
    return { text, delivered: true, steps: ['exchange-score', 'fanout-spectators', 'send-resign'] };
  } }), /resign/);
});
okNegative('负样本（注入）：onNetWire 按 active 过滤 chain-tip 必须被拒', () => {
  assert.throws(() => assertWiringPolicies({ ...{
    resolveBoardPickWorld, shouldRejectXiangqiWireInFlip, runNetResignSync, shouldRecoverShadowOnLoopError
  }, shouldRouteFlipWire: (t, hasRt, isFlip) => hasRt && isFlip(t) && t.includes('chain-tip') === false
    ? false
    : (hasRt && isFlip(t) && !t.includes('chain-tip')) }), /chain-tip/);
});
okNegative('负样本：终局面板挡住 HUD 玩法按钮必须被拒', () => {
  const h = HTML.replace('pointer-events: none; }   /* 终局面板不挡 HUD 玩法按钮，允许终局直接切玩法 */', 'pointer-events: auto; }');
  assert.notEqual(h, HTML);
  assert.throws(() => assertL3Fixes(MAIN, h, HUD, AI, RT), /pointer-events/);
});
okNegative('负样本（注入）：hooks.onGameOver 不注入 onFlipGameOver 必须被拒', () => {
  assert.throws(() => assertHooksWiring(shell => ({ ...createFlipRuntimeHooks(shell), onGameOver() {} })),
    /onGameOver/);
});
okNegative('负样本（注入）：combatDirector 吃子演出被简易位移替代必须被拒', () => {
  assert.throws(() => assertCombatDelegation(
    (shell, move, m, v, done) => { void shell; void move; void m; void v; done(); }
  ), /playCapture/);
});
okNegative('负样本（注入）：座位真源误用阵营色必须被拒', () => {
  assert.throws(() => assertCombatDelegation(
    playCombatMoveOnStage, playRoutEndOnStage, () => 'r'
  ), /modeRole/);
});
okNegative('负样本（注入）：isNetGameInProgress 恒真必须被拒', () => {
  assert.throws(() => assertHooksNetGate(shell => ({
    ...createFlipRuntimeHooks(shell), isNetGameInProgress: () => true
  })), /ModeSession|不得判为|进行中/);
});
okNegative('负样本（注入）：陷棋会话认输不调用 requestResign 必须被拒', () => {
  const badDesc = deps => {
    const [flip, xiangqi] = createModeSessionDescriptors(deps);
    return [{ ...flip, resign() {} }, xiangqi];
  };
  assert.throws(() => assertResignDispatch(MAIN, badDesc), /requestResign/);
});
okNegative('负样本（注入）：陷棋会话下一局不调用 requestNextGame 必须被拒', () => {
  const badDesc = deps => {
    const [flip, xiangqi] = createModeSessionDescriptors(deps);
    return [{ ...flip, nextGame() {} }, xiangqi];
  };
  assert.throws(() => assertNextGame(MAIN, RT, badDesc), /requestNextGame/);
});
okNegative('负样本（注入）：只注册单个 ModeSession 必须被拒', () => {
  assert.throws(() => assertSessionInstall((deps, registry) => {
    registry.register(createModeSessionDescriptors(deps)[1]);
  }), /两个 ModeSession/);
});

// —— T-47 ConsentDialog：协商浮层 UI 行为断言（DOM 桩，零浏览器） ——
function makeConsentDom() {
  const els = {};
  for (const id of ['mode-negotiate', 'mode-negotiate-title', 'mode-negotiate-status',
    'mode-negotiate-actions', 'btn-mode-negotiate-accept', 'btn-mode-negotiate-reject']) {
    const classes = new Set();
    els[id] = {
      textContent: '', hidden: false, attrs: {}, listeners: {},
      classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; }
    };
  }
  return els;
}
function withConsentDom(els, fn) {
  const prev = globalThis.document;
  globalThis.document = { getElementById: id => els[id] || null };
  try { return fn(); } finally { globalThis.document = prev; }
}
function assertConsentDialog(factory = createConsentDialog) {
  const els = makeConsentDom();
  let accepted = 0, rejected = 0;
  const dlg = withConsentDom(els, () => {
    const d = factory({ onAccept: () => accepted++, onReject: () => rejected++ });
    d.init();
    return d;
  });
  withConsentDom(els, () => {
    dlg.show('flip', '正在协商……', false, 0);
    check(els['mode-negotiate-title'].textContent === '切换玩法：陷棋', '标题须含目标玩法名');
    check(els['mode-negotiate-status'].textContent === '正在协商……', '状态行文案');
    check(els['mode-negotiate-actions'].hidden === true, '协商中隐藏接受/拒绝按钮');
    check(els['mode-negotiate'].attrs['aria-hidden'] === 'false' && dlg.isVisible() === true, '浮层须可见');
    dlg.show('xiangqi', '对方提议切换，是否同意？', true, 0);
    check(els['mode-negotiate-title'].textContent === '切换玩法：象棋', '切回象棋标题');
    check(els['mode-negotiate-actions'].hidden === false, '对端提议时须露按钮');
    els['btn-mode-negotiate-accept'].listeners.click();
    els['btn-mode-negotiate-reject'].listeners.click();
    check(accepted === 1 && rejected === 1, '接受/拒绝按钮须各派发一次回调');
    dlg.hide();
    check(dlg.isVisible() === false && els['mode-negotiate'].attrs['aria-hidden'] === 'true', '隐藏须同步 aria-hidden');
    dlg.show('flip', '提示', false, 2400);
    dlg.clearTimer();
    check(dlg.isVisible() === true, '清计时器不得误关浮层');
    dlg.hide();
  });
}
okPositive('T-47 ConsentDialog：协商标题/状态/按钮/显隐/计时行为', () => assertConsentDialog());
okNegative('负样本（注入）：协商浮层标题不写「切换玩法：」必须被拒', () => {
  assert.throws(() => assertConsentDialog(() => ({
    init() {}, isVisible() { return false; }, hide() {}, clearTimer() {},
    show(mode, status) {
      globalThis.document.getElementById('mode-negotiate-title').textContent = mode;
      globalThis.document.getElementById('mode-negotiate-status').textContent = status;
    }
  })), /标题须含目标玩法名/);
});
okNegative('负样本（注入）：接受/拒绝按钮不派发回调必须被拒', () => {
  assert.throws(() => assertConsentDialog(factory => {
    const d = createConsentDialog(factory);
    return { ...d, init() {
      d.init();
      globalThis.document.getElementById('btn-mode-negotiate-accept').listeners.click = () => {};
    } };
  }), /派发一次回调/);
});

// —— T-48 统一玩法运行时：27 hook → 5 端口（结构兼容，调用点零改动） ——
function assertRuntimePorts(ports = RUNTIME_PORTS, factory = createFlipRuntimeHooks) {
  const names = Object.keys(ports);
  check(names.length >= 4 && names.length <= 6, '端口数须在 4–6 之间');
  const flat = names.flatMap(k => ports[k]);
  check(new Set(flat).size === flat.length, '端口成员不得重复');
  check(flat.length === 27, '须恰好覆盖 27 个 hook');
  const hooks = factory(makeHookShell().shell);
  const missing = flat.filter(k => typeof hooks[k] !== 'function');
  check(missing.length === 0, '5 端口成员须在 hooks 工厂返回对象中全部可用，缺=' + missing.join(','));
  check(Object.keys(hooks).length === flat.length, 'hooks 工厂不得引入端口外成员');
}
okPositive('T-48 统一玩法运行时：27 hook 收为 5 端口且与工厂同构', () => assertRuntimePorts());
okNegative('负样本（注入）：端口漏掉一个 hook 必须被拒', () => {
  const bad = Object.fromEntries(Object.entries(RUNTIME_PORTS)
    .map(([k, v], i) => [k, i === 0 ? v.slice(0, -1) : v]));
  assert.throws(() => assertRuntimePorts(bad), /27 个 hook/);
});
okNegative('负样本（注入）：端口重复成员必须被拒', () => {
  const bad = { ...RUNTIME_PORTS, ui: [...RUNTIME_PORTS.ui, RUNTIME_PORTS.stage[0]] };
  assert.throws(() => assertRuntimePorts(bad), /不得重复/);
});
okNegative('负样本（注入）：端口数超出 4–6 上限必须被拒', () => {
  const bad = { ...RUNTIME_PORTS, extra1: ['a'], extra2: ['b'] };
  assert.throws(() => assertRuntimePorts(bad), /4–6/);
});

// —— T-49 ModeRegistry ↔ GameModeRuntime：注册/激活跟随/重复拒绝 ——
function assertRuntimeRegistry(makeRegistry = () => new ModeRegistry()) {
  const reg = makeRegistry();
  let flipActive = false;
  const flipSession = { id: 'flip', label: '陷棋', isActive: () => flipActive, restart() {}, isNetGameInProgress: () => false, canNextGame: () => false, nextGame() {}, resign() {}, requestModeSwitch() {} };
  const xiangqiSession = { ...flipSession, id: 'xiangqi', label: '象棋', isActive: () => !flipActive };
  reg.register(flipSession);
  reg.register(xiangqiSession);
  const flipRt = { id: 'flip', active: false, transitioning: false, requestedMode: 'xiangqi', hasPendingNegotiation: () => false, hasVisibleNegotiateUI: () => false, cancelNegotiations() {}, handleWire() {}, requestModeSwitch() {}, resetLocalGame() {} };
  reg.registerRuntime(flipRt);
  check(reg.runtimeById('flip') === flipRt, 'runtimeById 须返回已注册运行时');
  check(reg.runtimeById('xiangqi') === undefined, '未注册运行时不得凭空出现');
  check(reg.activeRuntime() === null, '当前默认象棋未注册运行时，须为 null');
  flipActive = true;
  check(reg.activeRuntime() === flipRt, '激活陷棋后 activeRuntime 须跟随');
  check(reg.active()?.id === 'flip', 'active session 须为 flip');
  let dupRejected = false;
  try { reg.registerRuntime(flipRt); } catch (e) { dupRejected = /重复注册/.test(String(e)); }
  check(dupRejected, '重复运行时注册须被拒');
}
okPositive('T-49 ModeRegistry ↔ GameModeRuntime：注册/激活跟随/重复拒绝', () => assertRuntimeRegistry());
okNegative('负样本（注入）：registerRuntime 不拒重复注册必须被拒', () => {
  assert.throws(() => assertRuntimeRegistry(() => {
    const reg = new ModeRegistry();
    const orig = reg.registerRuntime.bind(reg);
    return Object.assign(reg, { registerRuntime(r) { try { orig(r); } catch {} } });
  }), /重复运行时注册须被拒/);
});
okNegative('负样本（注入）：activeRuntime 不跟随激活态必须被拒', () => {
  assert.throws(() => assertRuntimeRegistry(() => {
    const reg = new ModeRegistry();
    return Object.assign(reg, { activeRuntime: () => null });
  }), /activeRuntime 须跟随/);
});

console.log(`── 迷阵终局门禁：正样本 ${pos} / 负样本 ${neg} ──`);
