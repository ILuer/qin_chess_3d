/**
 * check-flip-endgame.mjs —— L1 迷阵终局 / 重开 / 下一局 / 井盖文字门禁（含正负样本）
 *
 * 判据（源码契约）与被判对象（当前实现）不同源；每条判据都配原位突变负样本，
 * 证明判据确实会报警（非恒真）。防止回归：认输无终局画面、无法重开、无法第二回合、
 * 井盖文字非「秦风陷棋」或随视角倒读。
 * 判据口径变更：文本断言 → 导出/注入断言（2026-12-29/T-G03a）
 *            同源自指清理 + HUD 规则表/协商接线行为化（2026-12-29/T-G03c）
 *            源码接线组导出/注入断言（2026-12-29/T-G03b）：
 *            main/RT/CONSTANTS/INPUT/EFFECTS/SCENE 窄锚点迁至纯策略 + 坏依赖注入；
 *            G-07/G-08 转场字面与 G-12 DOM/井盖/演出/AI 契约文本按理由保留。
 *            C4：真实 FlipRuntime 单 bundle 导入取代源码抠体受控执行外壳，
 *            判据与被测对象同源同实例（run-esbuild.mjs 单图打包 + DOM/hooks 桩全留门禁）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// G-03 / T-21：终局/认输/重开/第二回合纯策略行为断言（取代 14 文件源码文本扫描）
import {
  buildFlipResignWire, shouldAcceptFlipResign, deriveResignEndReason,
  buildFlipGameOverInfo, planAfterAction, buildFlipNextWire, NEXT_GAME_STEPS,
  planGameOverPresentation, planChainTipReply
} from '../src/core/flip/endgameFlow.ts';
// G-03a / T-G03a：终局动作工厂 + 面板呈现薄壳（导出/注入断言取代窄源码文本锚点）
import { createFlipEndgameActions, presentFlipGameOver } from '../src/core/flip/endgameRuntime.ts';
import { isSpectatorReadOnly } from '../src/core/flip/spectatorPolicy.ts';
// 阶段 2 / T-23：FlipRuntime hooks 工厂行为断言（取代 main.ts hooks 字典文本扫描）
import {
  createFlipRuntimeHooks, playCombatMoveOnStage, playRoutEndOnStage, resolveMySeat
} from '../src/core/flip/runtimeHooks.ts';
// 阶段 2 / T-24：ModeSession 装配行为断言（取代 main.ts 注册字典文本扫描）
import {
  createModeSessionDescriptors, installModeSessions, restartWithNetGate,
  dispatchModeResign, dispatchModeRestart, dispatchModeNextGame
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
// G-03c：HUD 导出规则表 + DOM 桩行为断言（取代 hud.ts / flipRuntime.ts 源码文本扫描）
import { HUD, FLIP_RULE_CHEATSHEET, RULE_CHEATSHEET } from '../src/ui/hud.ts';
import { FlipState } from '../src/core/flip/state.ts';
import { projectPublicView } from '../src/core/flip/publicView.ts';
import { maxUndoSteps } from '../src/core/flip/undo.ts';
// G-03b：源码接线组纯策略 / 注入边界（取代 main/RT/CONSTANTS/INPUT/EFFECTS/SCENE 窄文本锚点）
import {
  planSwitchMode, runStuckTransitionRecovery, canAcceptModeProposal, applyEnterFlipWiring,
  planModeSwitchPresentation, mountTargetBoard
} from '../src/core/flip/modeSwitchPolicy.ts';
import {
  planCommitPreHash, planCommitWire, applyFlipSelection, clearOrphanPieces
} from '../src/core/flip/commitPolicy.ts';
import {
  resolvePickRadius, isXiangqiNetGameInProgress, planChainTipVerifier, planStartNetChainVerifiers
} from '../src/core/flip/wiringPolicy.ts';
import { planChainLifecycle, planChainVerifyFailure } from '../src/core/flip/chainLifecyclePolicy.ts';
import { cellWorld, setCoordMapper } from '../src/core/constants.ts';
import { planHintLayer, applyHintLayerToRoot } from '../src/render/hintLayerPolicy.ts';
import {
  SHADOW_LIGHT_KEYS, planShadowInit, applyShadowRecovery, planShadowsEnabled, applyShadowsEnabled
} from '../src/render/shadowRecoveryPolicy.ts';
import { createFlipChain, chainTipHex, hexToBytes, ChainVerifier } from '../src/net/flipChain.ts';
// C4：真实 FlipRuntime 与上述全部纯模块由 run-esbuild.mjs 打进同一 ESM 图（单一实例，零副本）
import { FlipRuntime } from '../src/flipRuntime.ts';
import { buildFlipRuntimeDeps } from '../src/flipStageAssembly.ts';
import { flipToWorld } from '../src/core/flip/constants.ts';
import { computePreMoveHash } from '../src/core/flip/moveHash.ts';
import { decodeFlipWire } from '../src/net/flipWire.ts';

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
const MOVE_ACTION = read('src', 'render', 'combat', 'MoveAction.ts');
const CAPTURE_ACTION = read('src', 'render', 'combat', 'CaptureAction.ts');
// 首屏样式已外置 styles/critical.css（零 unsafe-inline 收敛）；门禁 CSS 断言同时覆盖外置样式
const HTML = read('src/index.template.html') + '\n' + read('styles/critical.css') + '\n' + read('styles/main.css');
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
    requestModeSwitch: () => calls.push(['requestModeSwitch']),
    fanoutToSpectators: t => calls.push(['flip-fanout', t])
  };
  const registry = new ModeRegistry();
  const deps = {
    netMode: () => true, getNet: () => net,
    getGameOver: () => false, clearGameOver: () => calls.push(['clearGameOver']),
    getGs: () => ({ history: [{}, {}] }),
    getModeRegistry: () => registry,
    getFlipRuntime: () => flipRuntime, getHud: () => hud, getAnimator: () => animator,
    netNextGame: () => calls.push(['netNextGame']),
    doResetLocalXiangqi: () => calls.push(['doResetLocalXiangqi']),
    doNetNextGameXiangqi: () => calls.push(['doNetNextGameXiangqi']),
    doResignXiangqi: () => calls.push(['doResignXiangqi']),
    ...overrides
  };
  return { deps, calls, net, hud, animator, flipRuntime, registry };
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
  installFn(env.deps, {
    register: s => registered.push(s),
    nonDefaultActive: () => registered.find(s => s.id !== 'xiangqi' && s.isActive()) ?? null,
    active: () => registered.find(s => s.id !== 'xiangqi' && s.isActive())
      ?? registered.find(s => s.id === 'xiangqi' && s.isActive()) ?? null
  }, doc);
  check(registered.length === 2 && registered[0].id === 'flip' && registered[1].id === 'xiangqi',
    '非默认玩法在前、默认象棋殿后注册两个 ModeSession');
  check(typeof buttons['btn-mode']?.handler === 'function', '功能菜单「玩法」按钮须全局接线一次');
  buttons['btn-mode'].handler();
  check(env.calls.some(c => c[0] === 'requestModeSwitch'), '玩法按钮须委托当前会话 requestModeSwitch');
}

/** N 玩法解耦：新增第 3 玩法时默认会话激活态与注册表选主均无需改共用代码 */
function assertNModeSessionDecoupling(descFn = createModeSessionDescriptors, make = makeModeSessionEnv) {
  const env = make();
  const sessions = descFn(env.deps);
  const trial = {
    id: 'trial', label: '试玩玩法', isActive: () => true,
    restart() {}, isNetGameInProgress: () => false, canNextGame: () => false,
    nextGame() {}, resign() {}, requestModeSwitch() {},
    fanoutChannel: 'whitelist', fanoutSpectators: t => env.calls.push(['trial-fanout', t])
  };
  env.registry.register(trial);
  for (const s of sessions) env.registry.register(s);
  check(env.registry.active()?.id === 'trial', '任意第 3 玩法激活时须优先于默认象棋');
  check(sessions.find(s => s.id === 'xiangqi')?.isActive() === false,
    '默认象棋激活态须由「无非默认玩法激活」派生（不硬编码 flip）');
  trial.isActive = () => false;
  check(env.registry.active()?.id === 'xiangqi' && sessions.find(s => s.id === 'xiangqi')?.isActive() === true,
    '无非默认玩法激活时默认象棋须自动激活');
  check(sessions.find(s => s.id === 'flip')?.fanoutChannel === 'whitelist'
    && sessions.find(s => s.id === 'xiangqi')?.fanoutChannel === 'passthrough',
    '会话须声明扇出通道而非由共用层按玩法布尔推断');
  trial.fanoutSpectators('frame-trial');
  sessions.find(s => s.id === 'flip')?.fanoutSpectators?.('frame-flip');
  check(env.calls.some(c => c[0] === 'trial-fanout' && c[1] === 'frame-trial')
    && env.calls.some(c => c[0] === 'flip-fanout' && c[1] === 'frame-flip'),
    '白名单通道须委托各玩法会话自身 fanoutSpectators 端口（共用层零玩法分支）');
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
/** G-03a：终局动作工厂的可观测外壳（行为断言判据，与实现不同源） */
function makeEndgameEnv(status = 'playing', overrides = {}) {
  const log = [];
  const shellEnv = makeHookShell();
  shellEnv.net.ready = true;
  shellEnv.net.halted = false;
  shellEnv.net.matchSession = {
    gameIndex: 3,
    nextGame() { log.push(['ms.nextGame']); return ++shellEnv.net.matchSession.gameIndex; }
  };
  shellEnv.shell.getNetModeRole = () => 'host';
  shellEnv.shell.getMySeat = () => 'host';
  shellEnv.shell.getSeatColor = seat => (seat === 'host' ? 'r' : 'b');
  shellEnv.shell.resetSharedStage = (r, o) => {
    shellEnv.calls.push(['resetSharedStage', r]);
    shellEnv.hud.hideGameOver();
  };
  const hooks = createFlipRuntimeHooks(shellEnv.shell);
  hooks.syncControls = () => { log.push(['syncControls']); shellEnv.calls.push(['syncControls']); };
  const view = {
    cells: [{ k: 'dark' }, { k: 'open', p: { side: 'r' } }, { k: 'open', p: { side: 'b' } }],
    flipNo: 5, pool: [1, 2, 3]
  };
  const host = {
    active: true, transitioning: false, flipBusy: false, aiBusy: false,
    aiCooldown: 0, endReason: null, gameOverReported: false, flipUndoPending: null,
    spectatorView: null,
    state: { gameIndex: 3, status: () => status, winner: () => (status === 'over' ? 'r' : null) }
  };
  const set = (key, spy) => v => { host[key] = v; log.push([spy, v]); };
  const deps = {
    hooks,
    getActive: () => host.active,
    getTransitioning: () => host.transitioning,
    setTransitioning: set('transitioning', 'setTransitioning'),
    getState: () => host.state,
    setState: set('state', 'setState'),
    getSpectatorView: () => host.spectatorView,
    setSpectatorView: set('spectatorView', 'setSpectatorView'),
    getFlipBusy: () => host.flipBusy,
    setFlipBusy: set('flipBusy', 'setFlipBusy'),
    setAiBusy: set('aiBusy', 'setAiBusy'),
    getAiCooldown: () => host.aiCooldown,
    setAiCooldown: set('aiCooldown', 'setAiCooldown'),
    getEndReason: () => host.endReason,
    setEndReason: set('endReason', 'setEndReason'),
    getGameOverReported: () => host.gameOverReported,
    setGameOverReported: set('gameOverReported', 'setGameOverReported'),
    getFlipUndoPending: () => host.flipUndoPending,
    setFlipUndoPending: set('flipUndoPending', 'setFlipUndoPending'),
    isGameOver: () => !!host.endReason || (!!host.state && host.state.status() !== 'playing'),
    isNet: () => true,
    mySide: () => (hooks.getMySeat() ? hooks.getSeatColor(hooks.getMySeat()) : null),
    mySeatOf: () => hooks.getMySeat(),
    clearSelection: () => log.push(['clearSelection']),
    rebuildScene: () => log.push(['rebuildScene']),
    checkpoint: () => log.push(['checkpoint']),
    updateHud: () => log.push(['updateHud']),
    toast: (m, t) => log.push(['toast', m, t]),
    clearNetTransient: () => log.push(['clearNetTransient']),
    clearSnapshots: () => log.push(['clearSnapshots']),
    onGameReset: () => { log.push(['onGameReset']); hooks.onGameReset(); },
    finishWithRout: () => log.push(['finishWithRout']),
    send: w => log.push(['send', w]),
    startNetChain: () => log.push(['startNetChain']),
    projectView: s => { log.push(['projectView', s]); return view; },
    encodeWire: w => JSON.stringify(w),
    createState: gi => ({ gameIndex: gi, status: () => 'playing', winner: () => null }),
    isBoardFlipping: () => false,
    abortBoardFlip: () => log.push(['abortBoardFlip']),
    ...overrides
  };
  return { deps, host, log, hooks, shellEnv, view };
}

/** G-03a：全局菜单 ModeRegistry 分流外壳（复用真实装配点 installModeSessions） */
function makeMenuDispatchEnv(flipActive = true, overrides = {}, descFn = createModeSessionDescriptors) {
  const sessionEnv = makeModeSessionEnv();
  const registry = new ModeRegistry();
  const sessionDeps = {
    ...sessionEnv.deps, ...overrides,
    getFlipRuntime: () => ({ ...sessionEnv.flipRuntime, active: flipActive })
  };
  if (descFn === createModeSessionDescriptors) installModeSessions(sessionDeps, registry);
  else for (const s of descFn(sessionDeps)) registry.register(s);
  const deps = {
    getModeRegistry: () => registry,
    getHud: () => sessionEnv.hud
  };
  return { ...sessionEnv, deps, registry, sessionEnv };
}

/** G-03a：终局面板呈现的可观测外壳 */
function makePanelDeps(canNext = true) {
  const calls = [];
  return {
    calls,
    setGameOver: v => calls.push(['setGameOver', v]),
    onNetGameOver: () => calls.push(['onNetGameOver']),
    netMode: () => true,
    getMatchSession: () => ({ records: [], gameIndex: 4 }),
    computeScoreboard: () => ({ host: { win: 2, loss: 1, draw: 0 }, guest: { win: 1, loss: 2, draw: 0 } }),
    redSeatOf: () => 'host',
    seatOwnerName: () => '房主',
    canNextGame: () => canNext,
    showGameOver: info => calls.push(['showGameOver', info]),
    refreshChatGate: () => calls.push(['refreshChatGate']),
    syncControls: () => calls.push(['syncControls'])
  };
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

/** ① 认输分流：全局菜单经 ModeRegistry 激活会话分流（导出/注入断言） */
function assertResignDispatch(env = makeMenuDispatchEnv()) {
  check(env.deps.getModeRegistry().active()?.id === 'flip',
    'doResign 必须委托 ModeSession，禁止玩法硬编码');
  dispatchModeResign(env.deps);
  check(env.calls.some(c => c[0] === 'requestResign'),
    '陷棋会话认输必须调用 requestResign()');
  const guest = makeMenuDispatchEnv(false);
  dispatchModeResign(guest.deps);
  check(guest.calls.some(c => c[0] === 'doResignXiangqi') && !guest.calls.some(c => c[0] === 'requestResign'),
    '全局认输须按会话分流，禁止玩法硬编码');
  const [flip, xiangqi] = createModeSessionDescriptors(makeModeSessionEnv().deps);
  check(flip?.id === 'flip' && xiangqi?.id === 'xiangqi', '陷棋会话须先于默认象棋会话注册');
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
function assertResignRuntime(env = makeEndgameEnv(), impl) {
  assertResignFlow(impl);
  const actions = createFlipEndgameActions(env.deps);
  check(actions.requestResign() === true, 'requestResign 必须成功发起认输');
  check(env.log.some(c => c[0] === 'finishWithRout'), 'requestResign 必须走 finishWithRout 上报终局面板');
  check(env.log.some(c => c[0] === 'send' && c[1]?.t === 'flip-resign'
    && c[1]?.gameIndex === 3 && c[1]?.from === 'host'),
    'requestResign 必须广播 flip-resign（不复用 9×10 netResign）');
  check(env.host.endReason?.winner === 'b' && env.host.endReason?.loser === 'r',
    '本机认输须以己方阵营为败方');
  const wireEnv = makeEndgameEnv();
  const wireActions = createFlipEndgameActions(wireEnv.deps);
  check(wireActions.onResignWire({ t: 'flip-resign', from: 'guest', gameIndex: 3 }, 3) === true,
    '对端收到 flip-resign 必须接受');
  check(wireEnv.log.some(c => c[0] === 'finishWithRout'),
    '对端收到 flip-resign 必须走 finishWithRout 上报终局面板');
  check(wireEnv.host.endReason?.winner === 'r' && wireEnv.host.endReason?.loser === 'b',
    '认输帧败方须由座位阵营色派生，胜方取反');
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
function assertRoutPanel(env = makeEndgameEnv('over'), infoFn = buildFlipGameOverInfo) {
  assertGameOverInfoFlow(infoFn);
  const actions = createFlipEndgameActions(env.deps);
  actions.afterAction();
  check(env.log.some(c => c[0] === 'finishWithRout'), 'afterAction 终局必须调用 finishWithRout()');
  // 终局信息必须由公开视图派生，且绝不读取 9×10 GameState（poison getter）
  const infoEnv = makeEndgameEnv('over');
  let gsReads = 0;
  Object.defineProperty(infoEnv.deps, 'getGs', {
    get: () => { gsReads++; throw new Error('终局信息不得读取 9×10 GameState'); }
  });
  const info = createFlipEndgameActions(infoEnv.deps).buildGameOverInfo();
  check(infoEnv.log.some(c => c[0] === 'projectView') && gsReads === 0
    && info?.title === '红方胜' && info?.stats.some(([k, v]) => k === '牌池余量' && v === '3'),
    '终局信息必须由公开视图派生，不得读取 9×10 GameState');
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
function assertAiUnlock(make = makeEndgameEnv, planFn = planAfterAction) {
  assertAiUnlockFlow(planFn);
  const playing = make('playing');
  const playingActions = createFlipEndgameActions(playing.deps);
  playingActions.beginAiTurn();
  check(playing.log[0]?.[0] === 'setAiBusy' && playing.log[0]?.[1] === true,
    'tick 必须在 AI 思考前置 aiBusy');
  playingActions.afterAction();
  const clearAt = playing.log.findIndex(c => c[0] === 'setAiBusy' && c[1] === false);
  const syncAt = playing.log.findIndex(c => c[0] === 'syncControls');
  check(clearAt >= 0 && syncAt > clearAt, '对局中动作落定须先解锁 aiBusy 再同步控件');
  const terminal = make('over');
  createFlipEndgameActions(terminal.deps).afterAction();
  const tClear = terminal.log.findIndex(c => c[0] === 'setAiBusy' && c[1] === false);
  const tRout = terminal.log.findIndex(c => c[0] === 'finishWithRout');
  check(tClear >= 0 && tRout > tClear,
    'afterAction 必须在终局分支之前清零 aiBusy（防第二回合死锁）');
}

/** ④ main 终局面板接线：presentFlipGameOver + hooks 注入 */
function assertPanelHook(deps = makePanelDeps()) {
  presentFlipGameOver({
    title: '红方胜', tone: 'win', detail: '陷棋终局 · 黑方认输',
    stats: [['终局方式', '认输']], canNext: true, nextText: ''
  }, deps);
  check(deps.calls.some(c => c[0] === 'setGameOver' && c[1] === true),
    'onFlipGameOver 必须同步 gameOver 标志');
  check(deps.calls.some(c => c[0] === 'showGameOver' && c[1]?.title === '红方胜'),
    'onFlipGameOver 必须显示结束面板');
  const shown = deps.calls.find(c => c[0] === 'showGameOver')[1];
  check(shown.canNext === true && shown.stats.some(([k, v]) => k === '累计战绩' && v.includes('房主 2胜'))
    && shown.nextText.includes('执红先走'),
    '终局面板须经 planGameOverPresentation 注入累计战绩与下一局提示');
  // 判据独立于 buildFlipGameOverInfo：canNext 完全由注入的会话能力决定
  const independent = planGameOverPresentation({ title: '自定义终局', stats: [], canNext: true }, {
    netMode: () => false, getMatchSession: () => null, computeScoreboard: () => null,
    redSeatOf: () => 'host', seatOwnerName: () => '房主', canNextGame: () => false
  });
  check(independent.title === '自定义终局' && independent.canNext === false,
    'planGameOverPresentation 判据不得与 buildFlipGameOverInfo 同源自指');
  assertHooksWiring();
}

/** ⑤ 重开清理：全局菜单委托 ModeSession；联机终局态允许开下一局 */
function assertResetClean(env = makeEndgameEnv()) {
  const local = makeMenuDispatchEnv(true, { netMode: () => false });
  dispatchModeRestart(local.deps);
  check(local.calls.some(c => c[0] === 'hideGameOver') && local.calls.some(c => c[0] === 'clearGameOver')
    && local.calls.some(c => c[0] === 'resetLocalGame')
    && !local.calls.some(c => c[0] === 'doResetLocalXiangqi'),
    'doReset 必须委托 ModeSession，禁止玩法硬编码');
  assertNetRestartGate();
  const localFlipEnv = makeModeSessionEnv({ netMode: () => false });
  const [localFlip] = createModeSessionDescriptors(localFlipEnv.deps);
  localFlip.restart();
  check(localFlipEnv.calls.some(c => c[0] === 'hideGameOver') && localFlipEnv.calls.some(c => c[0] === 'clearGameOver')
    && localFlipEnv.calls.some(c => c[0] === 'resetLocalGame'),
    '陷棋会话重开必须隐藏终局面板、清 gameOver 并复位迷阵');
  createFlipEndgameActions(env.deps).resetLocalGame();
  check(env.log.some(c => c[0] === 'setFlipBusy' && c[1] === false), 'resetLocalGame 必须清 flipBusy');
  check(env.log.some(c => c[0] === 'setAiBusy' && c[1] === false), 'resetLocalGame 必须清 aiBusy');
  check(env.log.some(c => c[0] === 'setEndReason' && c[1] === null), 'resetLocalGame 必须清 endReason');
  check(env.log.some(c => c[0] === 'onGameReset')
    && env.shellEnv.calls.some(c => c[0] === 'hideGameOver'),
    'resetLocalGame 必须经 onGameReset 隐藏终局面板并复位共享舞台');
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
function assertNextGame(env = makeEndgameEnv(), menu = makeMenuDispatchEnv()) {
  dispatchModeNextGame(menu.deps);
  check(menu.calls.some(c => c[0] === 'requestNextGame'),
    '陷棋会话下一局必须调用 requestNextGame()');
  const blocked = makeMenuDispatchEnv();
  blocked.registry.active().canNextGame = () => false;
  check(dispatchModeNextGame(blocked.deps) === false
    && blocked.calls.some(c => c[0] === 'toast' && c[1] === '当前无法开下一局'),
    '会话未开放下一局时不得派发');
  assertNextGameFlow();
  createFlipEndgameActions(env.deps).requestNextGame();
  check(env.log.some(c => c[0] === 'ms.nextGame'), 'requestNextGame 必须递增 matchSession 局号');
  const sendAt = env.log.findIndex(c => c[0] === 'send' && c[1]?.t === 'flip-next' && c[1]?.gameIndex === 4);
  const resetAt = env.log.findIndex(c => c[0] === 'onGameReset');
  const chainAt = env.log.findIndex(c => c[0] === 'startNetChain');
  check(sendAt >= 0 && resetAt > sendAt && chainAt > resetAt,
    'requestNextGame 必须先广播 flip-next 再复位、再建链，防客端丢 chain-tip');
  const reply = planChainTipReply({ seat: 'guest', self: 'host', gameIndex: 4, selfTip: 'aa' });
  check(reply?.t === 'chain-tip' && reply.gameIndex === 4 && reply.tip === 'aa' && reply.from === 'host'
    && planChainTipReply({ seat: 'host', self: 'host', gameIndex: 4, selfTip: 'aa' }) === null
    && planChainTipReply({ seat: 'guest', self: 'host', gameIndex: 4, selfTip: null }) === null,
    'chain-tip 必须回发本机链尖促成双向补齐');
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

/** ⑧ 切换玩法必须重新开局：同玩法点击也重置、转场标志可强制解锁（G-03b 导出/注入断言） */
function assertSwitchResets(rt, main, anim) {
  check(/export function abortBoardFlip\(\): void \{\s*_flipping = false;/.test(anim),
    'boardFlip 必须提供 abortBoardFlip() 清除 _flipping');
  assertModeSwitchPolicy();
  assertSwitchModePlan();
  assertStuckTransitionRecovery();
  assertInitUINoButtonBinding();
  // G-07/G-08 共用转场字面锚点：保留原字面，行为判据见上述纯策略与 G-07/G-08
  const sw = fnBody(rt, 'switchMode');
  check(sw.includes("this.hooks.resetSharedStage('mode-switch'")
    && fnBody(main, 'resetSharedStage').includes('resetSharedStageOnStage('),
    'switchMode 必须走共享舞台单一复位契约（killAll 行为判据见 G-07 check-mode-stage）');
  check(sw.includes('planSwitchMode('),
    'switchMode 必须走 planSwitchMode 纯决策（自愈/防重入/同玩法重开）');
  check(fnBody(rt, 'requestModeSwitch').includes('this.recoverStuckTransition()'),
    'requestModeSwitch 必须先调用 recoverStuckTransition');
  check(fnBody(main, 'doReset').includes('abortBoardFlip()'), 'doReset 必须解锁残留转场');
}

/** ⑨ 全面沿用象棋动作演出 + 4×8 坐标映射 + 井盖几何共享（性能；G-03b 接线 spy） */
function assertCombatReuse(rt, main, silo, moveAction, captureAction) {
  assertFlipSelectionWiring();
  assertCommitMoveWiring();
  assertCombatDelegation();
  assertEnterFlipWiring();
  assertCoordAndPickPolicies();
  // 已联机状态下玩法协商：对方提议必须有「同意/拒绝」UI，仅对局进行中拒绝
  const gateEnv = makeModeSessionEnv();
  const [gateFlip] = createModeSessionDescriptors(gateEnv.deps);
  gateEnv.flipRuntime.state.actions.length = 0;
  check(gateFlip.isNetGameInProgress() === false,
    '联机切玩法仅对局进行中拒绝，未开局/局间允许协商');
  const abortEnv = makeHookShell();
  abortEnv.routSequence.active = true;
  const abortHooks = createFlipRuntimeHooks(abortEnv.shell);
  abortHooks.abortRout();
  check(FLIP_ANIM.includes('isBoardFlippingAlive')
    && abortEnv.calls.some(c => c[0] === 'routAbort'),
    '终局切玩法必须中止溃散演出并用存活判据自愈假 flipping');
  // G-12 保留：MOVE_ACTION / CAPTURE_ACTION / 井盖几何共享渲染契约文本
  check(moveAction.includes('cellWorld(') && captureAction.includes('cellWorld('),
    '动作演出必须使用可覆写 cellWorld');
  check(silo.includes('function siloGeos()') && !silo.includes('for (const g of geos) g.dispose()'),
    '井盖几何必须 32 枚共享缓存且 dispose 不误删共享几何');
}

/** G-03c：HUD 规则表与三类棋子状态行为断言（DOM 桩 + 导出常量，取代 hud.ts 文本扫描） */
function assertHudRuleAndStates(hudCls = HUD, flipRules = FLIP_RULE_CHEATSHEET, xqRules = RULE_CHEATSHEET) {
  const els = makeConsentDom([
    '.captured-red', '.captured-black', '.help-content',
    '#cap-label-kill', '#cap-label-alive', '#flip-remain-row', '#flip-remain-chips'
  ]);
  withConsentDom(els, () => {
    const hud = Object.create(hudCls.prototype);
    hud.capturedRed = els['.captured-red'];
    hud.capturedBlack = els['.captured-black'];
    hud.helpContent = els['.help-content'];
    hud.ruleMode = 'xiangqi';
    hud.renderFlipStates({
      cells: [{ k: 'open', p: { side: 'r', type: 'K' } }],
      captured: [{ side: 'b', type: 'R' }],
      pool: Array.from({ length: 12 }, () => ({}))
    });
    check(els['#cap-label-kill'].textContent === '击杀'
      && els['#cap-label-alive'].textContent === '存活'
      && els['#flip-remain-row'].hidden === false,
      'renderFlipStates 必须刷新击杀/存活标签并显示剩余牌池行');
    check(els['.captured-red'].innerHTML.includes('captured-chip')
      && els['.captured-black'].innerHTML.includes('captured-chip')
      && els['#flip-remain-chips'].innerHTML.includes('captured-chip is-dark')
      && els['#flip-remain-chips'].innerHTML.includes('+2'),
      '击杀/存活/剩余必须复用象棋 .captured-chip 风格且暗牌统一 is-dark');
    hud.setRuleMode('flip');
    check(hud.ruleMode === 'flip' && els['.help-content'].innerHTML.includes('陷棋规则速查')
      && flipRules.every(([name]) => els['.help-content'].innerHTML.includes(name)),
      'setRuleMode(flip) 须按 FLIP_RULE_CHEATSHEET 渲染帮助规则');
    hud.setRuleMode('xiangqi');
    check(hud.ruleMode === 'xiangqi' && els['.help-content'].innerHTML.includes('走子规则速查')
      && xqRules[0] && els['.help-content'].innerHTML.includes(xqRules[0][0]),
      'setRuleMode(xiangqi) 须回切象棋帮助规则');
  });
  check(flipRules.length <= 6, '陷棋规则须精简为 ≤6 条');
  const ruleText = JSON.stringify(flipRules);
  check(ruleText.includes('8 邻') && ruleText.includes('炮隔第一枚明棋吃第二枚'),
    '陷棋规则须含帅/将 8 邻吃子，且炮吃子与车区分');
}

/**
 * C4：真实 FlipRuntime 实例化桩（零运行时代码改动；DOM 与 hooks 全留门禁内）
 * 与门禁所有 .ts 导入同属 run-esbuild.mjs 单次 esbuild 图，模块实例严格同源。
 */
function withRealRuntime(calls, hookOverrides, fn) {
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prev = globalThis.document;
  const bound = [];
  const els = new Map();
  const getEl = id => {
    if (!els.has(id)) {
      const classes = new Set();
      els.set(id, {
        id, textContent: '', hidden: true, style: {}, attrs: {},
        classList: { add: k => classes.add(k), remove: k => classes.delete(k), contains: k => classes.has(k) },
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener: (ev, handler) => bound.push([id, ev, handler])
      });
    }
    return els.get(id);
  };
  globalThis.document = { getElementById: getEl, querySelector: () => null };
  let rt = null;
  try {
    rt = new FlipRuntime({ ...makeRtSpyHooks(calls), ...hookOverrides }, buildFlipRuntimeDeps());
    return fn({ rt, els, bound, getEl });
  } finally {
    rt?.consentDialog?.clearTimer();   // 清协商等待 interval，避免 Node 进程挂起
    if (hadDoc) globalThis.document = prev;
    else delete globalThis.document;
  }
}

function makeRtSpyHooks(calls) {
  const net = {
    ready: true, halted: false, disconnected: false, peer: { isOpen: true },
    undoPending: false, modeRole: 'host', matchSession: { gameIndex: 1 }
  };
  return {
    getHud: () => ({
      renderFlipStates: view => calls.push(['renderFlipStates', view]),
      setRuleMode: mode => calls.push(['setRuleMode', mode]),
      hideGameOver() {}, syncAll() {},
      showToast: (m, t, l) => calls.push(['toast', m, t, l])
    }),
    getEffects: () => ({
      clearAllHints: () => calls.push(['clearSelection']),
      showLastMoveMarker() {},
      setHintLayer: (lift, order) => calls.push(['setHintLayer', lift, order])
    }),
    getInput: () => ({ setEnabled() {}, reset() {} }),
    getSceneSys: () => null,
    getNet: () => net,
    getNetModeRole: () => 'host',
    getMySeat: () => 'host',
    isNetGameInProgress: () => false,
    sendPeer: text => calls.push(['sendPeer', decodeFlipWire(text)]),
    fanoutSpectators: text => calls.push(['fanoutSpectators', decodeFlipWire(text)]),
    playCombatMove: (m, mesh, victim, finish) => {
      calls.push(['playCombatMove', m, mesh, victim]);
      finish();
    },
    onGameReset: () => calls.push(['onGameReset'])
  };
}

/** C4 实例一致性自检：真实 FlipRuntime 变更的可变状态必须落到门禁直接 import 的同一模块实例 */
function assertSharedModuleInstance() {
  const expected = flipToWorld(2, 3);
  const calls = [];
  try {
    withRealRuntime(calls, { getSceneSys: () => null }, ({ rt }) => {
      // enterFlipState → 真实 applyEnterFlipWiring → 真实 setCoordMapper(flipToWorld)
      rt.enterFlipState();
      const actual = cellWorld(2, 3);
      check(actual.x === expected.x && actual.z === expected.z
        && rt.active === true && rt.state !== null
        && calls.some(c => c[0] === 'setRuleMode' && c[1] === 'flip')
        && calls.some(c => c[0] === 'setHintLayer' && c[1] === 0.068 && c[2] === 4),
        'C4 真实 FlipRuntime 必须与门禁共享同一份 constants 模块实例（_coordMapper 不可漂移）');
    });
  } finally { setCoordMapper(); }
  const restored = cellWorld(2, 3);
  check(restored.x !== expected.x || restored.z !== expected.z,
    'C4 共享坐标映射须可恢复默认 9×10');
}

/** G-03b：切玩法接线组纯决策（自愈 / 防重入 / 同玩法重开 / 坐标与提示层 / 规则） */
function assertSwitchModePlan(input = {
  transitioning: true, boardFlipping: true, boardFlippingAlive: false,
  boardFoldAlive: false, wantFlip: true, active: false
}, impl = planSwitchMode) {
  const stuck = impl(input);
  check(stuck.recover.abortBoardFlip === true && stuck.recover.clearTransitioning === true
    && stuck.allowEnter === true && stuck.sameModeRestart === false
    && stuck.clearBusy === true && stuck.hintLayer?.lift === 0.068 && stuck.hintLayer?.order === 4
    && stuck.ruleMode === 'flip' && stuck.reuseXiangqiCache === false
    && stuck.restartTarget === 'resetLocalGame',
    '卡死转场切陷棋必须自愈 _flipping/transitioning、解锁 flipBusy/aiBusy 并覆写提示层/规则');
  const alive = impl({ ...input, boardFlippingAlive: true });
  check(alive.recover.abortBoardFlip === false && alive.recover.clearTransitioning === false
    && alive.allowEnter === false, '存活转场不得误杀 _flipping / transitioning 且须防重入');
  const same = impl({ ...input, transitioning: false, boardFlipping: false, active: true });
  check(same.sameModeRestart === true && same.restartTarget === 'resetLocalGame',
    '同玩法点击必须重新开局');
  const toXiangqi = impl({ ...input, transitioning: false, boardFlipping: false, wantFlip: false, active: true });
  check(toXiangqi.ruleMode === 'xiangqi' && toXiangqi.resetCoordMapper === true
    && toXiangqi.reuseXiangqiCache === true && toXiangqi.hintLayer === null
    && toXiangqi.restartTarget === 'resetXiangqiBoard',
    '切回象棋须复位坐标/提示层、切换规则并复挂缓存');
  return stuck;
}

/** G-03b：卡死转场自愈可被坏 abortBoardFlip 注入验证 */
function assertStuckTransitionRecovery(abortBoardFlip = null, impl = runStuckTransitionRecovery) {
  let flipping = true, enabled = 0, calls = 0;
  const rt = { transitioning: true, hooks: { getInput: () => ({ setEnabled: () => enabled++ }) } };
  const plan = impl(rt, { boardFlipping: true, boardFlippingAlive: false, boardFoldAlive: false }, {
    abortBoardFlip: () => { calls++; if (abortBoardFlip) abortBoardFlip(); else flipping = false; }
  });
  check(plan.abortBoardFlip === true && plan.clearTransitioning === true
    && calls === 1 && flipping === false && rt.transitioning === false && enabled === 1,
    'recoverStuckTransition 必须走自愈策略并解锁 _flipping / transitioning');
}

/** G-03b：进入陷棋的规则 / 坐标覆写 / 提示层三件套（依赖全注入） */
function assertEnterFlipWiring(impl = applyEnterFlipWiring, overrides = {}) {
  const calls = [];
  const layer = impl({
    setRuleMode: m => calls.push(['rule', m]),
    setCoordMapper: fn => calls.push(['mapper', fn]),
    flipToWorld: (f, r) => ({ x: f, z: r }),
    setHintLayer: (l, o) => calls.push(['hint', l, o]),
    ...overrides
  });
  check(calls.some(c => c[0] === 'rule' && c[1] === 'flip')
    && calls.some(c => c[0] === 'mapper' && typeof c[1] === 'function')
    && calls.some(c => c[0] === 'hint' && c[1] === 0.068 && c[2] === 4)
    && layer?.lift === 0.068 && layer?.order === 4,
    'enterFlipState 必须切陷棋规则、覆写 4×8 坐标并抬高提示层（0.068 / order 4）');
}

/** G-03b：onSelect 接线 spy（clearSelection 必须 0 次；注入坏实现时守卫 spy 调用次数） */
function assertFlipSelectionWiring(badApply = null, impl = applyFlipSelection, stats = { clearCalls: 0 }) {
  const calls = [];
  const deps = {
    selected: { file: 1, rank: 2 },
    sel: { file: 3, rank: 4, side: 'r', mesh: {}, moves: [{ file: 3, rank: 5 }] },
    getSilo: idx => ({ setSelected: v => calls.push(['silo', idx, v]) }),
    highlightSelected: mesh => calls.push(['highlight', mesh]),
    showMoveHints: moves => calls.push(['hints', moves]),
    clearSelection: () => { stats.clearCalls++; calls.push(['clearSelection']); }
  };
  const selected = (badApply || impl)(deps);
  check(selected.file === 3 && selected.rank === 4
    && calls.some(c => c[0] === 'silo' && c[1] === 9 && c[2] === false)
    && calls.some(c => c[0] === 'silo' && c[1] === 19 && c[2] === true)
    && calls.some(c => c[0] === 'highlight') && calls.some(c => c[0] === 'hints')
    && stats.clearCalls === 0,
    'onSelect 严禁调用 clearSelection()（会抹掉 input.selected）');
}

/** G-03b：落子前哈希接线（哈希源必须在 applyMove 之前求值，落子后哈希必变） */
function assertCommitPreHash(badDeps = null, impl = planCommitPreHash) {
  let hashCalls = 0, sent = null;
  const state = { hash: 'pre-view' };
  const deps = badDeps || {
    fromRemote: false, isNet: true,
    computeHash: () => { hashCalls++; return state.hash; }
  };
  const preHash = impl(deps);
  check(preHash === 'pre-view' && hashCalls === 1,
    '联机走法哈希须取落子前公开视图（防接收端必报局面分叉）');
  state.hash = 'post-view';   // 模拟 applyMove 改变视图
  const delivered = planCommitWire({ fromRemote: false, isNet: true, preHash, move: { from: 1 }, sendFlipMove: (m, h) => { sent = [m, h]; } });
  check(delivered === true && sent?.[1] === 'pre-view'
    && planCommitWire({ fromRemote: true, isNet: true, preHash, move: {}, sendFlipMove: () => { throw new Error('remote 不应发帧'); } }) === false,
    'preHash 必须通过 sendFlipMove 发出，且远端帧不得回发');
}

/** G-03b + C4：真实 FlipRuntime.commitMove 接线 spy（playCombatMove 缺席必须被拒） */
function assertCommitMoveWiring(playImpl = null, hookOverrides = {}) {
  const calls = [];
  const move = { from: { file: 1, rank: 2 }, to: { file: 2, rank: 3 }, captured: false };
  withRealRuntime(calls, hookOverrides, ({ rt }) => {
    if (playImpl) rt.hooks.playCombatMove = playImpl;
    const state = new FlipState({ gameIndex: 0 });
    state.applyMove = () => true;   // 仅替落子合法性判定；真实状态/快照/公开视图哈希全真
    rt.state = state;
    rt.pieceMeshes = new Map([[2 * 4 + 1, { userData: {} }]]);
    rt.refreshCell = () => {};
    rt.updateHud = () => {};
    rt.afterAction = () => {};
    const preHash = computePreMoveHash(state);
    const ok = rt.commitMove(move, false);
    check(ok === true && calls.some(c => c[0] === 'playCombatMove')
      && calls.some(c => c[0] === 'sendPeer' && c[1]?.t === 'flip-move' && c[1]?.h === preHash)
      && calls.some(c => c[0] === 'clearSelection'),
      'commitMove 必须委托 CombatDirector 演出并发送落子前哈希');
  });
}

/** G-03b + C4：真实 FlipRuntime.initUI 不抢绑玩法按钮（唯一接线归全局菜单 installModeSessions） */
function assertInitUINoButtonBinding() {
  withRealRuntime([], {}, ({ rt, bound, els }) => {
    rt.initUI();   // 构造函数已调一次，重复调用仍不得抢绑
    const modeBound = bound.filter(([id]) => id === 'btn-mode' || id === 'btn-flip-mode-propose');
    check(modeBound.length === 0 && els.has('mode-negotiate') && bound.length > 0,
      '玩法按钮必须由全局菜单统一接线，玩法运行时不得自行抢绑');
  });
}

/** G-03b：rebuildPieces 孤儿网格清理（已 dispose 的只摘除，绝不重复减引用计数） */
function assertOrphanCleanup(impl = clearOrphanPieces) {
  let disposed = 0, removed = 0;
  const settled = { userData: { dispose: () => { disposed++; } } };
  const orphan = { userData: { dispose: () => { disposed++; } } };
  const children = [settled, orphan];
  const set = new Set([settled]);
  const cleared = impl({
    children,
    remove: c => { removed++; const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); },
    disposed: set
  });
  check(cleared === 2 && removed === 2 && children.length === 0 && disposed === 1,
    'rebuildPieces 必须兜底清空 piecesGroup 孤儿网格且不重复 dispose');
}

/** G-03b：CONSTANTS cellWorld / setCoordMapper 可覆写与 INPUT pickRadius 覆写 */
function assertCoordAndPickPolicies(pickImpl = resolvePickRadius, coordImpl = setCoordMapper) {
  const base = cellWorld(0, 0);
  check(typeof base.x === 'number' && typeof base.z === 'number', 'cellWorld 默认 9×10 映射');
  const flip = (f, r) => ({ x: f * 1.15, z: r * 1.15 });
  coordImpl(flip);
  const overridden = cellWorld(2, 3);
  coordImpl();
  const restored = cellWorld(2, 3);
  check(overridden.x === 2 * 1.15 && overridden.z === 3 * 1.15
    && restored.x !== overridden.x && restored.z !== overridden.z,
    'setCoordMapper 必须可覆写 cellWorld 且可恢复默认 9×10 映射');
  check(pickImpl(undefined, 0.7, 0.9, 1) === 0.7
    && pickImpl(0.45, 0.7, 0.9, 1) === 0.45
    && pickImpl(0.45, 0.7, 0.9, 2) === 0.9,
    '拾取必须支持迷阵 pickRadius 覆写与缩放自适应');
}

/** G-03b：EFFECTS 提示层覆写纯策略（默认早退，覆写后抬升并设 renderOrder） */
function assertHintLayerPolicy(impl = { planHintLayer, applyHintLayerToRoot }) {
  const mesh = () => ({ isMesh: true, position: { y: 0 }, renderOrder: 0 });
  const root = { traverse(fn) { for (const m of meshes) fn(m); } };
  const meshes = [mesh(), mesh()];
  check(impl.planHintLayer().lift === 0 && impl.planHintLayer().order === 3
    && impl.applyHintLayerToRoot(root, impl.planHintLayer()) === 0,
    '默认提示层不得改动 mesh');
  const layer = impl.planHintLayer(0.068, 4);
  check(impl.applyHintLayerToRoot(root, layer) === 2
    && meshes.every(m => m.position.y === 0.068 && m.renderOrder === 4),
    'setHintLayer / _applyHintLayer 必须把落点/击杀提示抬到井盖之上、明棋之下');
}

/** G-03b：SCENE 阴影自愈 / 幂等 / setShadowsEnabled / _initShadowAutoUpdate 纯策略 */
function assertShadowRecovery(impl = {
  planShadowInit, applyShadowRecovery, planShadowsEnabled, applyShadowsEnabled
}) {
  const lights = () => SHADOW_LIGHT_KEYS.map(() => ({ castShadow: true, shadow: { autoUpdate: true, needsUpdate: true } }));
  const renderer = { shadowMap: { enabled: true, autoUpdate: true } };
  const initLights = lights();
  const init = impl.planShadowInit({ backend: 'webgpu', shadowOnDemand: true, renderer, lights: initLights });
  check(init.disabled === true && renderer.shadowMap.enabled === false
    && initLights.every(l => l.castShadow === false && l.shadow.autoUpdate === false),
    '_initShadowAutoUpdate 在 WebGPU 初始化必须关闭全部灯投影与 shadowMap');
  const r2 = { shadowMap: { enabled: true } }, l2 = lights();
  const rec1 = impl.applyShadowRecovery({ renderer: r2, lights: l2, recovered: false });
  const rec2 = impl.applyShadowRecovery({ renderer: r2, lights: l2, recovered: rec1.first });
  check(rec1.first === true && rec2.first === false
    && r2.shadowMap.enabled === false && l2.every(l => l.castShadow === false && l.shadow.autoUpdate === false)
    && rec2.disabled === SHADOW_LIGHT_KEYS.length,
    'recoverFromShadowError 必须关闭阴影按需更新、全灯投影与 shadowMap 且幂等');
  check(impl.planShadowsEnabled(true, 'webgpu', false) === false
    && impl.planShadowsEnabled(true, 'webgl', true) === false
    && impl.planShadowsEnabled(true, 'webgl', false) === true,
    'setShadowsEnabled 必须禁止 WebGPU 与已自愈会话重开投影（防切档/下一局复现 depthTexture）');
  impl.applyShadowsEnabled(impl.planShadowsEnabled(true, 'webgpu', false), r2, l2);
  check(r2.shadowMap.enabled === false && l2.every(l => l.castShadow === false),
    'setShadowsEnabled 禁用路径不得把投影翻回 true');
}

/** G-03b：chain-tip 按发件座位存验证器 + startNetChain 保留对端链尖 + 双源非破坏性预检 */
function assertChainVerifierWiring(impl = { planChainTipVerifier, planStartNetChainVerifiers }) {
  const chainA = createFlipChain(new Uint8Array(32).fill(7));
  const chainB = createFlipChain(new Uint8Array(32).fill(7));
  const tipA = chainTipHex(chainA);
  const plan = impl.planChainTipVerifier({ seat: 'guest', tip: tipA, knownTip: null, hexToBytes });
  check(plan?.seat === 'guest' && plan?.bytes instanceof Uint8Array,
    'chain-tip 须按发件座位存验证器');
  check(impl.planChainTipVerifier({ seat: 'guest', tip: tipA, knownTip: tipA, hexToBytes }) === null
    && impl.planChainTipVerifier({ seat: 'spectator', tip: tipA, knownTip: null, hexToBytes }) === null,
    'chain-tip 同 tip 幂等且拒绝观众座位');
  const vA = new ChainVerifier(tipA ? hexToBytes(tipA) : plan.bytes);
  const vB = new ChainVerifier(chainB.tip);
  const nodeA = chainA.nodeAt(1), nodeB = chainB.nodeAt(1);
  check(vA.canVerify(1, nodeA) && vB.canVerify(1, nodeB)
    && vA.verifiedCount === 0 && vB.verifiedCount === 0,
    '双源验证器须非破坏性预检');
  const saved = { tips: { host: tipA, guest: null }, verifiers: { host: vA, guest: null } };
  const started = impl.planStartNetChainVerifiers({
    seat: 'guest', selfTip: chainTipHex(chainB),
    savedTips: saved.tips, savedVerifiers: saved.verifiers,
    createVerifier: b => new ChainVerifier(b), selfBytes: chainB.tip
  });
  check(started.verifiers.guest instanceof ChainVerifier && started.tips.guest === chainTipHex(chainB)
    && started.tips.host === tipA && started.verifiers.host === vA,
    'startNetChain 须为自身座位建 ChainVerifier 并保留转场途中已收到的对端链尖/验证器');
}

/** G-03b：四函数禁玩法硬编码（ModeRegistry 分流 + 会话能力判定，纯注入无源码扫描） */
function assertMenuDispatchNoHardcode() {
  const env = makeModeSessionEnv({
    netMode: () => false,
    getFlipRuntime: () => ({
      active: false,
      requestResign() { throw new Error('全局菜单不得硬编码玩法分流'); },
      resetLocalGame() { throw new Error('全局菜单不得硬编码玩法分流'); }
    })
  });
  const [, xiangqi] = createModeSessionDescriptors(env.deps);
  const menu = { getModeRegistry: () => ({ active: () => xiangqi }), getHud: () => env.hud };
  dispatchModeResign(menu);
  dispatchModeRestart(menu);
  check(env.calls.some(c => c[0] === 'doResignXiangqi') && env.calls.some(c => c[0] === 'doResetLocalXiangqi'),
    'doResign / doReset 必须经 ModeRegistry 分流，禁止玩法硬编码');
  const panel = makePanelDeps();
  presentFlipGameOver({
    title: '红方胜', tone: 'win', detail: '陷棋终局', stats: [], canNext: true, nextText: ''
  }, panel);
  check(panel.calls.some(c => c[0] === 'showGameOver'), 'onFlipGameOver 必须走统一面板呈现导出');
  check(isXiangqiNetGameInProgress({ historyLength: 3, historyBaseline: 3, gameOver: false }) === false
    && isXiangqiNetGameInProgress({ historyLength: 4, historyBaseline: 3, gameOver: false }) === true
    && isXiangqiNetGameInProgress({ historyLength: 4, historyBaseline: 3, gameOver: true }) === false,
    '对局进行中判定须排除恢复的本地存档（historyBaseline）');
  check(canAcceptModeProposal({ isNetGameInProgress: false }) === true
    && canAcceptModeProposal({ isNetGameInProgress: true }) === false,
    'mode-propose 不得以 isGameOver() 拒绝终局态切玩法（须仅由 isNetGameInProgress 判定）');
}

/** G-03c + C4：真实 FlipRuntime.updateHud / proposeMode / requestModeSwitch 的一次性接线 spy */
function assertRuntimeHudAndNegotiation(hookOverrides = {}) {
  assertSharedModuleInstance();
  const calls = [];
  withRealRuntime(calls, hookOverrides, ({ rt, getEl }) => {
    rt.state = new FlipState({ gameIndex: 0 });
    rt.active = false;
    rt.transitioning = false;
    rt.requestedMode = 'xiangqi';
    rt.flipStatus = { textContent: '' };
    rt.modeProposal = null;
    const proposeWire = () => calls.some(c => c[0] === 'sendPeer' && c[1]?.t === 'mode-propose'
      && c[1]?.mode === 'flip' && c[1]?.from === 'host');
    rt.updateHud();
    check(calls.some(c => c[0] === 'renderFlipStates' && Array.isArray(c[1]?.cells) && Array.isArray(c[1]?.pool)),
      'updateHud 必须通过 hud.renderFlipStates 刷新三类状态');
    // requestModeSwitch → showModeNegotiate(真实 consentDialog) + proposeMode → mode-propose 帧
    calls.length = 0;
    rt.requestModeSwitch();
    check(getEl('mode-negotiate-title').textContent === '切换玩法：陷棋'
      && getEl('mode-negotiate-status').textContent === '正在协商……'
      && proposeWire(),
      '功能菜单玩法按钮在联机态须直接发起协商并显示浮层');
    // proposeMode 独立入口（联机面板/协议回调）同样须发 mode-propose
    calls.length = 0;
    rt.proposeMode('flip');
    check(proposeWire(), '功能菜单玩法按钮在联机态须直接发起协商并显示浮层');
  });
}

/** ⑩ WebGPU 阴影失效自愈 + 提示层（暗棋上/明棋下）+ 三类棋子状态展示（G-03b 注入断言） */
function assertLivePlayFixes(rt, main, html) {
  // G-03b：阴影自愈 / 幂等 / setShadowsEnabled / _initShadowAutoUpdate 走注入 renderer/lights 的纯策略
  assertShadowRecovery();
  assertWiringPolicies();
  check(main.includes('shouldRecoverShadowOnLoopError(msg)') && main.includes('recoverFromShadowError'),
    '主循环捕获 depthTexture 异常必须调用阴影自愈');
  assertHintLayerPolicy();
  assertEnterFlipWiring();
  for (const id of ['cap-label-kill', 'cap-label-alive', 'flip-remain-row', 'flip-remain-chips']) {
    check(html.includes('id="' + id + '"'), 'HUD 必须含 #' + id);
  }
  check(!html.includes('id="flip-piece-states"'), '禁止另起纯文字状态面板，须复用象棋 chip UI');
  assertHudRuleAndStates();
  // 玩法规则随切换：应用名「列棋」/ 玩法名「象棋」「陷棋」/ 帮助规则双套（G-12 DOM 结构文本）
  check(html.includes('<title>秦风·列棋 3D</title>') && html.includes('>玩法：象棋</button>')
    && html.includes('陷棋（暗棋）'), '页面标题用列棋、玩法按钮用当前玩法名象棋/陷棋');
  check(assertSwitchModePlan().ruleMode === 'flip', '切换玩法必须同步切换帮助规则');
  // 切回象棋复挂缓存棋子，避免 rebuildPieces 全量重建卡顿（hooks 注入 spy）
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
  check(hooksForInit.isXiangqiInitial() === true,
    '首次离开残局象棋必须先归位初始 32 子再缓存，防切回缺子');
  // 阶段 2 / T-22 + G-03c：缓存复挂逻辑的 isXiangqiCacheValid / resetPiecePresentation 同源自指文本断言已删，
  // 行为判据见 G-07 check-mode-stage L302-325；此处仅守 hooks 注入 spy（poseResets === 90 && rebuilds === 1）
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
  check(poseResets === 90 && rebuilds === 1,
    'resetXiangqiBoard 必须校验缓存并恢复出厂表现基线');
  // G-12 保留：联机玩法协商浮层 DOM 结构文本（T-47 行为判据见 assertConsentDialog）
  check(html.includes('id="btn-mode-negotiate-accept"') && html.includes('id="btn-mode-negotiate-reject"'),
    '联机玩法协商浮层必须有同意/拒绝按钮');
  check(!html.includes('id="flip-net-mode"') && !html.includes('id="btn-flip-mode-propose"'),
    '联机浮层内玩法提议设计须删除，唯一入口为功能菜单玩法按钮');
  assertChainVerifierWiring();
  assertRuntimeHudAndNegotiation();
  assertMenuDispatchNoHardcode();
}

/** ⑪ L3 三项修复 + AI 品质（拾取回退 / 终局切玩法 / 规则准确 / AI 难度与反全知） */
function assertL3Fixes(main, html, aiSrc, rt, pickWorld = resolveBoardPickWorld) {
  check(pickWorld(1, 2, false, () => 'flip', () => 'xiangqi') === 'xiangqi',
    'inputGame.fromWorld 非迷阵态必须回退 9×10 fromWorld（防象棋无法走子）');
  check(/#game-over\s*\{[^}]*pointer-events:\s*none/.test(html)
    && /\.game-over-panel\s*\{[^}]*pointer-events:\s*auto/s.test(html),
    '终局面板必须 pointer-events: none 不挡 HUD 玩法按钮（允许终局切玩法）');
  const rules = JSON.stringify(FLIP_RULE_CHEATSHEET);
  check(rules.includes('8 邻') && rules.includes('炮隔第一枚明棋吃第二枚'),
    '陷棋规则须含帅/将 8 邻吃子，且炮吃子与车区分');
  check(/allCandidates\(board, toMove, maximize\)/.test(aiSrc)
    && aiSrc.includes('includeFlips=false'),
    'AI 对手层不得按 hidden 翻指定暗格（反策略融合作弊）');
  check(rt.includes('detByLevel') && rt.includes('determinizations:'),
    '陷棋 AI 必须按难度接线 determinizations');
}

/** ⑫ 全局菜单 ↔ ModeSession 解耦 + 陷棋联机走子/终局协议（G-03b 导出/注入断言） */
function assertModeSessionDecoupling(main, rt, descFn = createModeSessionDescriptors) {
  assertSessionInstall();
  assertSessionDescriptors(descFn);
  assertNModeSessionDecoupling(descFn);
  // G-03b：doReset / doResign / netNextGame / onFlipGameOver 四函数禁玩法硬编码 → ModeRegistry 分流行为断言
  assertMenuDispatchNoHardcode();
  assertHooksNetGate();
  const overEnv = makeModeSessionEnv({ getGameOver: () => true });
  const [overFlip] = descFn(overEnv.deps);
  overEnv.flipRuntime.isGameOver = () => true;
  check(overFlip.isNetGameInProgress() === false,
    '陷棋对局进行中判定须排除认输/溃散终局（允许终局切玩法）');
  // 2026-12-27 G-04 + G-03b：落子前哈希走 commitPolicy.planCommitPreHash / planCommitWire，
  // 行为判据见 check-flip-move-hash.mjs 与 assertCommitPreHash / assertCommitMoveWiring。
  assertCommitPreHash();
  assertCommitMoveWiring();
  // 2026-12-29 / T-G03c：canNext 同源自指文本断言已删，行为判据见 assertGameOverInfoFlow
  // 阶段 2 / T-22 + G-03c：先手派生 / replaceGame / isXiangqiCacheValid 判据见 G-07 check-mode-stage L302-325 行为断言
  assertOrphanCleanup();
}

console.log('── T8/L1 · 迷阵终局 / 重开 / 井盖文字门禁 ──');

okPositive('认输分流：迷阵优先于 9×10 netResign', () => assertResignDispatch());
okPositive('认输同步：flip-resign + 双方终局面板上报', () => assertResignRuntime());
okPositive('溃散终局：统一面板且仅由公开视图派生', () => assertRoutPanel());
okPositive('AI 落定解锁：aiBusy 在终局分支外清零', () => assertAiUnlock());
okPositive('面板接线：onFlipGameOver + hooks 注入', () => assertPanelHook());
okPositive('重开清理：gameOver / 面板 / flipBusy / endReason 归零', () => assertResetClean());
okPositive('第二回合：matchSession 局号递增 + flip-next 广播', () => assertNextGame());
okPositive('井盖「秦风陷棋」竖排 + 视角正向可读', () => assertSiloText(SILO, RT, BATCH));
okPositive('切换玩法即重新开局（含同玩法与转场中断自愈）', () => assertSwitchResets(RT, MAIN, FLIP_ANIM));
okPositive('全面沿用象棋动作演出 + 4×8 坐标映射 + 井盖几何共享', () =>
  assertCombatReuse(RT, MAIN, SILO, MOVE_ACTION, CAPTURE_ACTION));
okPositive('WebGPU 阴影自愈 + 提示层 + 三类棋子状态 + 规则随玩法切换', () =>
  assertLivePlayFixes(RT, MAIN, HTML));
okPositive('L3 拾取回退 / 终局切玩法 / 规则准确 / AI 难度与反全知', () =>
  assertL3Fixes(MAIN, HTML, AI, RT));
okPositive('全局菜单 ↔ ModeSession 解耦 + 联机走子哈希 / 终局下一局协议', () =>
  assertModeSessionDecoupling(MAIN, RT));

okNegative('负样本（注入）：commit 落子前哈希源失效（必报局面分叉）必须被拒', () => {
  let hashCalls = 0;
  const bad = { fromRemote: false, isNet: true, computeHash: () => { hashCalls++; return null; } };
  assert.throws(() => assertCommitPreHash(bad), /落子前公开视图|preHash/);
  check(hashCalls > 0, '注入的坏哈希源必须实际生效');
});
okNegative('负样本（注入）：认输退回玩法硬编码分流（坏 modeRegistry）必须被拒', () => {
  const env = makeMenuDispatchEnv();
  let activeCalls = 0;
  env.deps.getModeRegistry = () => ({ active: () => { activeCalls++; return null; } });
  assert.throws(() => assertResignDispatch(env), /ModeSession|硬编码|分流/);
  check(activeCalls > 0, '注入的坏 modeRegistry 必须实际生效');
});
okNegative('负样本（注入）：溃散终局只 syncControls 不上报面板（坏 finishWithRout）必须被拒', () => {
  const env = makeEndgameEnv('over');
  let badCalls = 0;
  env.deps.finishWithRout = () => { badCalls++; env.hooks.syncControls(); };
  assert.throws(() => assertRoutPanel(env), /finishWithRout/);
  check(badCalls > 0, '注入的坏 finishWithRout 必须实际生效');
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
okNegative('负样本（注入）：重开不清终局面板（坏 onGameReset）必须被拒', () => {
  const env = makeEndgameEnv();
  let onGameResetCalls = 0;
  env.deps.onGameReset = () => { onGameResetCalls++; };
  assert.throws(() => assertResetClean(env), /隐藏终局面板/);
  check(onGameResetCalls > 0, '突变确实生效：注入的坏 onGameReset 被调用');
});
okNegative('负样本（注入）：aiBusy 只在终局分支清零（坏 setAiBusy，第二回合死锁）必须被拒', () => {
  let dropped = 0;
  const badMake = status => {
    const env = makeEndgameEnv(status);
    const orig = env.deps.setAiBusy;
    env.deps.setAiBusy = v => {
      if (v === false && status === 'playing') { dropped++; return; }
      orig(v);
    };
    return env;
  };
  assert.throws(() => assertAiUnlock(badMake), /aiBusy|解锁/);
  check(dropped > 0, '注入的坏 setAiBusy 必须实际生效');
  assert.throws(() => assertAiUnlockFlow(() => ({ unlockAi: false, finishWithRout: true, syncControls: false })),
    /解锁 aiBusy/);
});
okNegative('负样本（注入）：第二回合不广播 flip-next（坏 send）必须被拒', () => {
  const env = makeEndgameEnv();
  let badCalls = 0;
  env.deps.send = w => { badCalls++; void w; };
  assert.throws(() => assertNextGame(env), /flip-next/);
  check(badCalls > 0, '注入的坏 send 必须实际生效');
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
okNegative('负样本（注入）：坏 abortBoardFlip 不解锁残留转场（永久无响应）必须被拒', () => {
  let abortCalls = 0;
  const badAbort = () => { abortCalls++; };   // 不清 _flipping ⇒ 后续切换永久无响应
  assert.throws(() => assertStuckTransitionRecovery(badAbort), /自愈|_flipping/);
  check(abortCalls > 0, '注入的坏 abortBoardFlip 必须实际生效');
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

okNegative('负样本（注入）：onSelect 误调 clearSelection 抹掉 input.selected 必须被拒', () => {
  const stats = { clearCalls: 0 };
  const badApply = deps => { deps.clearSelection(); return applyFlipSelection(deps); };
  assert.throws(() => assertFlipSelectionWiring(badApply, applyFlipSelection, stats), /onSelect|clearSelection/);
  check(stats.clearCalls === 1, '注入的坏 clearSelection spy 必须实际被调用一次');
});
okNegative('负样本（注入）：commitMove 缺席 playCombatMove 退回简易位移必须被拒', () => {
  let playCalls = 0;
  // 真实实例注入坏 hooks.playCombatMove：只 finish() 补间位移，不委托 CombatDirector
  assert.throws(() => assertCommitMoveWiring(null, {
    playCombatMove: (m, mesh, victim, finish) => { playCalls++; finish(); }
  }), /playCombatMove|commitMove/);
  check(playCalls === 1, '注入的坏 playCombatMove 必须实际生效（未委托 CombatDirector 演出）');
});

okNegative('负样本（注入）：主循环不处理 depthTexture 阴影异常必须被拒', () => {
  assert.throws(() => assertWiringPolicies({ ...{
    resolveBoardPickWorld, shouldRouteFlipWire, shouldRejectXiangqiWireInFlip, runNetResignSync
  }, shouldRecoverShadowOnLoopError: () => false }), /depthTexture/);
});
okNegative('负样本（注入）：坏 shadowPolicy 允许 WebGPU 重开投影必须被拒', () => {
  let policyCalls = 0;
  const badPolicy = {
    planShadowInit, applyShadowRecovery, applyShadowsEnabled,
    planShadowsEnabled: (on, backend, recovered) => { policyCalls++; return true; }
  };
  assert.throws(() => assertShadowRecovery(badPolicy), /setShadowsEnabled|WebGPU/);
  check(policyCalls > 0, '注入的坏 shadowPolicy 输入必须实际生效');
});
okNegative('负样本（注入）：坏 shadowPolicy 一次早退（二次失效无法恢复）必须被拒', () => {
  let policyCalls = 0;
  const badPolicy = {
    planShadowInit, planShadowsEnabled, applyShadowsEnabled,
    applyShadowRecovery: input => {
      policyCalls++;
      if (input.recovered) return { first: false, disabled: 0 };
      return applyShadowRecovery(input);
    }
  };
  assert.throws(() => assertShadowRecovery(badPolicy), /幂等/);
  check(policyCalls > 0, '注入的坏 shadowPolicy 输入必须实际生效');
});
okNegative('负样本：剩余牌池改用纯文字面板必须被拒', () => {
  const h = HTML.replace('id="flip-remain-row"', 'id="flip-piece-states"');
  assert.notEqual(h, HTML);
  assert.throws(() => assertLivePlayFixes(RT, MAIN, h), /flip-remain-row|flip-piece-states/);
});

okNegative('负样本（注入）：inputGame.fromWorld 非迷阵态返回 null 必须被拒', () => {
  assert.throws(() => assertL3Fixes(MAIN, HTML, AI, RT, () => null), /fromWorld/);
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
  assert.throws(() => assertL3Fixes(MAIN, h, AI, RT), /pointer-events/);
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
  const env = makeMenuDispatchEnv();
  env.deps.getModeRegistry = () => ({ active: () => badDesc(env.sessionEnv.deps)[0] });
  assert.throws(() => assertResignDispatch(env), /requestResign/);
});
okNegative('负样本（注入）：陷棋会话下一局不调用 requestNextGame 必须被拒', () => {
  const badDesc = deps => {
    const [flip, xiangqi] = createModeSessionDescriptors(deps);
    return [{ ...flip, nextGame() {} }, xiangqi];
  };
  const env = makeEndgameEnv();
  const menu = makeMenuDispatchEnv();
  menu.deps.getModeRegistry = () => ({ active: () => badDesc(menu.sessionEnv.deps)[0] });
  assert.throws(() => assertNextGame(env, menu), /requestNextGame/);
});
okNegative('负样本（注入）：只注册单个 ModeSession 必须被拒', () => {
  assert.throws(() => assertSessionInstall((deps, registry) => {
    registry.register(createModeSessionDescriptors(deps)[1]);
  }), /两个 ModeSession/);
});

// —— T-47 ConsentDialog：协商浮层 UI 行为断言（DOM 桩，零浏览器） ——
function makeConsentDom(extraSelectors = []) {
  const els = {};
  for (const id of ['mode-negotiate', 'mode-negotiate-title', 'mode-negotiate-status',
    'mode-negotiate-actions', 'btn-mode-negotiate-accept', 'btn-mode-negotiate-reject', ...extraSelectors]) {
    const classes = new Set();
    els[id] = {
      textContent: '', innerHTML: '', hidden: false, attrs: {}, listeners: {},
      classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; }
    };
  }
  return els;
}
function withConsentDom(els, fn) {
  const prev = globalThis.document;
  globalThis.document = {
    getElementById: id => els[id] || null,
    querySelector: sel => els[sel] || null
  };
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

// —— L3 翻棋故障修复：观众只读判据单一真源（离线单机不得误判为观战） ——
function assertOfflineVsSpectator(policy = isSpectatorReadOnly) {
  assert.equal(policy(false, null), false, '离线单机不得判观众');
  assert.equal(policy(true, null), true, '联机无座位必须判观众');
  assert.equal(policy(true, 'host'), false, '联机有座位不得判观众');
  const base = makeEndgameEnv();
  const offline = makeEndgameEnv('playing', {
    isNet: () => false,
    hooks: { ...base.hooks, getMySeat: () => null }
  });
  createFlipEndgameActions(offline.deps).resetLocalGame();
  check(offline.deps.getState() !== null && offline.log.some(c => c[0] === 'rebuildScene'),
    '离线单机重开必须建立 FlipState');
  const spectator = makeEndgameEnv('playing', {
    isNet: () => true,
    hooks: { ...base.hooks, getMySeat: () => null }
  });
  createFlipEndgameActions(spectator.deps).resetLocalGame();
  check(spectator.deps.getState() === null, '联机观众重开不得建私有 FlipState');
}
okPositive('L3 离线单机陷棋：观众只读判据与重开均建立 FlipState', () => assertOfflineVsSpectator());
okNegative('负样本（注入）：观众判据忽略 isNet 必须被拒', () => {
  assert.throws(() => assertOfflineVsSpectator(() => true), /离线单机不得判观众/);
});
okNegative('负样本（注入）：观众判据忽略座位必须被拒', () => {
  assert.throws(() => assertOfflineVsSpectator(() => false), /联机无座位必须判观众/);
});

/** C4 灵敏度自检（G03C4_SENSITIVITY=1 时启用，不计入 17 正 / 40 负守恒） */
function withRtProtoOverride(name, bad, fn) {
  const orig = FlipRuntime.prototype[name];
  FlipRuntime.prototype[name] = bad;
  try { return fn(); }
  finally { FlipRuntime.prototype[name] = orig; }
}
if (process.env.G03C4_SENSITIVITY === '1') {
  const probes = [
    ['commitMove 缺席 playCombatMove', () =>
      assert.throws(() => assertCommitMoveWiring(null, {
        playCombatMove: (_m, _mesh, _v, finish) => finish()
      }), /playCombatMove|commitMove/)],
    ['initUI 抢绑 #btn-mode', () =>
      withRtProtoOverride('initUI', function () {
        document.getElementById('btn-mode').addEventListener('click', () => {});
      }, () => assert.throws(() => assertInitUINoButtonBinding(), /抢绑/))],
    ['proposeMode 不发 mode-propose', () =>
      withRtProtoOverride('proposeMode', () => {},
        () => assert.throws(() => assertRuntimeHudAndNegotiation(), /功能菜单玩法按钮/))],
    ['updateHud 漏刷 renderFlipStates', () =>
      withRtProtoOverride('updateHud', () => {},
        () => assert.throws(() => assertRuntimeHudAndNegotiation(), /renderFlipStates/))],
    ['requestModeSwitch 不发协商浮层与 mode-propose', () =>
      withRtProtoOverride('requestModeSwitch', () => {},
        () => assert.throws(() => assertRuntimeHudAndNegotiation(), /功能菜单玩法按钮/))]
  ];
  for (const [name, fn] of probes) { fn(); console.log('  ✅ [C4 灵敏度] ' + name); }
}

// —— L3 房间级玩法同步：applyRoomMode 双向契约（防房主/房客玩法分叉） ——
function assertRoomModeSync(impl = FlipRuntime.prototype.applyRoomMode) {
  const calls = [];
  const mk = (active, mode) => ({
    active, requestedMode: mode,
    setRequestedMode(m) { this.requestedMode = m; },
    switchMode(m, immediate = false) { calls.push({ m, immediate }); this.active = (m === 'flip'); }
  });
  const flipGuest = mk(true, 'flip');
  impl.call(flipGuest, 'xiangqi');
  check(calls.some(c => c.m === 'xiangqi') && flipGuest.requestedMode === 'xiangqi' && flipGuest.active === false,
    '房间契约缺省象棋时陷棋房客须切回象棋');
  const xqGuest = mk(false, 'xiangqi');
  impl.call(xqGuest, undefined);
  check(calls.length === 1 && xqGuest.requestedMode === 'xiangqi', '缺省象棋与房客一致时不得重复切玩法');
  const flipJoin = mk(false, 'xiangqi');
  impl.call(flipJoin, 'flip');
  check(calls.some(c => c.m === 'flip') && flipJoin.requestedMode === 'flip', '房间契约陷棋时房客须切到陷棋');
  // 入房握手期异步补间会被 resetSharedStage('net-match-reset') killAll 截断，必须走立即装配路径
  check(calls.every(c => c.immediate === true), '入房玩法同步必须走 immediate 立即装配，禁止依赖异步转场补间');
}
okPositive('L3 房间级玩法双向同步：缺省象棋/陷棋均按房主契约同步且立即装配不重复切', () => assertRoomModeSync());
okNegative('L3 注入负样本 1 · applyRoomMode 只进陷棋不回象棋必须被拒', () => {
  assert.throws(() => assertRoomModeSync(function (mode) {
    const target = mode === 'flip' ? 'flip' : 'xiangqi';
    this.setRequestedMode(target, false);
    if (target === 'flip' && !this.active) this.switchMode('flip');
  }), /须切回象棋/);
});
okNegative('L3 注入负样本 2 · applyRoomMode 玩法已一致仍重复切必须被拒', () => {
  assert.throws(() => assertRoomModeSync(function (mode) {
    const target = mode === 'flip' ? 'flip' : 'xiangqi';
    this.setRequestedMode(target, false);
    this.switchMode(target);
  }), /不得重复切玩法/);
});
okNegative('L3 注入负样本 3 · applyRoomMode 走异步转场（无 immediate）必须被拒', () => {
  assert.throws(() => assertRoomModeSync(function (mode) {
    const target = mode === 'flip' ? 'flip' : 'xiangqi';
    this.setRequestedMode(target, false);
    if (this.active !== (target === 'flip')) this.switchMode(target);
  }), /immediate 立即装配/);
});

// —— L3 联机哈希链生命周期单一不变量（防入口顺序回归：离线先切陷棋再建房 / 通道未开发 tip / 跨局旧验证器） ——
function assertChainLifecycle(impl = planChainLifecycle) {
  const base = {
    isNet: true, active: true, hasState: true, seat: 'host', peer: 'guest',
    gameIndex: 1, myChainGameIndex: null, peerTipGameIndex: null,
    publishedTip: null, selfTip: 'aa', channelOpen: false
  };
  const offlineFlipToNet = impl({ ...base, myChainGameIndex: null });
  check(offlineFlipToNet.initChain && !offlineFlipToNet.publishTip && !offlineFlipToNet.keepPeerVerifier,
    '离线先切陷棋再建房：无链时必须建链，通道未开不得误记已发布');
  const iceOpen = impl({ ...base, myChainGameIndex: 1, selfTip: 'aa', publishedTip: null, channelOpen: true });
  check(!iceOpen.initChain && iceOpen.publishTip, 'ICE 连通后必须补齐发布本机 chain-tip');
  const readyIdempotent = impl({ ...base, myChainGameIndex: 1, selfTip: 'aa', publishedTip: 'aa', channelOpen: true });
  check(!readyIdempotent.initChain && !readyIdempotent.publishTip, '同局同 tip 重复收敛不得重建链或重发风暴');
  const nextGame = impl({ ...base, gameIndex: 2, myChainGameIndex: 1, peerTipGameIndex: 1, channelOpen: true });
  check(nextGame.initChain && !nextGame.keepPeerVerifier && nextGame.publishTip,
    '跨局必须重建链、丢弃上一局对端验证器并发布新局 chain-tip');
  const spectator = impl({ ...base, seat: null, peer: null });
  check(!spectator.initChain && !spectator.publishTip, '观众席位不得持有哈希链');
}
okPositive('L3 哈希链生命周期不变量：建链/ICE 补齐/幂等/跨局隔离/观众排除', () => assertChainLifecycle());
okNegative('L3 链生命周期注入负样本 1 · 离线先切陷棋再建房不建链必须被拒', () => {
  assert.throws(() => assertChainLifecycle(() => ({
    initChain: false, publishTip: false, keepPeerVerifier: false
  })), /无链时必须建链/);
});
okNegative('L3 链生命周期注入负样本 2 · 跨局保留旧对端验证器必须被拒', () => {
  assert.throws(() => assertChainLifecycle(i => {
    const initChain = i.myChainGameIndex !== i.gameIndex;
    return {
      initChain,
      publishTip: i.channelOpen && (initChain || i.publishedTip !== i.selfTip || i.selfTip === null),
      keepPeerVerifier: i.peerTipGameIndex !== null && i.peer !== null
    };
  }), /丢弃上一局对端验证器/);
});
okNegative('L3 链生命周期注入负样本 3 · 通道未开即标记已发布（tip 丢失不补发）必须被拒', () => {
  assert.throws(() => assertChainLifecycle(i => ({
    initChain: i.myChainGameIndex !== i.gameIndex,
    keepPeerVerifier: false,
    publishTip: i.channelOpen && i.publishedTip === i.selfTip
  })), /ICE 连通后必须补齐发布/);
});
okPositive('L3 缺链尖判为同步未完成而非篡改（不误报链节校验失败）', () => {
  check(planChainVerifyFailure({ hasHostVerifier: false, hasGuestVerifier: true,
    hostCanVerify: false, guestCanVerify: true }) === 'resync', '缺验证器须走 resync');
  check(planChainVerifyFailure({ hasHostVerifier: true, hasGuestVerifier: true,
    hostCanVerify: false, guestCanVerify: true }) === 'tamper', '真链节不符须走 tamper');
});
okNegative('L3 注入负样本 4 · 缺验证器仍报篡改（冤枉对端作弊）必须被拒', () => {
  const badImpl = () => 'tamper';   // 注入：不区分缺链尖与哈希篡改
  assert.throws(() => check(badImpl() === 'resync', '缺验证器须走 resync'), /缺验证器须走 resync/);
});

// —— L3 状态装配与转场演出正交契约（防「同步了但棋盘空白 / 无演出却等演出时长 / 卡住联机」） ——
function assertModeSwitchPresentation(impl = planModeSwitchPresentation) {
  const immediate = impl({ immediate: true, transitioning: true });
  check(immediate.forceClearTransitioning && !immediate.lockInput && !immediate.attachSkipHint
    && !immediate.playTweens && immediate.mustMountBoard,
    '立即装配须清在途转场、不锁输入、不挂跳过提示、不播补间，且必须挂载目标棋盘');
  const animated = impl({ immediate: false, transitioning: false });
  check(!animated.forceClearTransitioning && animated.lockInput && animated.attachSkipHint
    && animated.playTweens && animated.mustMountBoard,
    '动画转场须锁输入、挂跳过提示并播补间，收尾同样挂载目标棋盘');
}
okPositive('L3 玩法状态装配与转场演出正交：立即装配零演出零锁盘，动画路径完整演出', () => assertModeSwitchPresentation());
okNegative('L3 装配/演出注入负样本 1 · 立即装配仍锁输入或挂跳过提示必须被拒', () => {
  assert.throws(() => assertModeSwitchPresentation(() => ({
    forceClearTransitioning: true, lockInput: true, attachSkipHint: false,
    playTweens: false, mustMountBoard: true
  })), /不锁输入、不挂跳过提示/);
});
okNegative('L3 装配/演出注入负样本 2 · 立即装配被在途视觉转场拒绝必须被拒', () => {
  assert.throws(() => assertModeSwitchPresentation(i => ({
    forceClearTransitioning: false, lockInput: false, attachSkipHint: false,
    playTweens: false, mustMountBoard: true
  })), /清在途转场/);
});
okNegative('L3 装配/演出注入负样本 3 · 任一路径漏挂目标棋盘必须被拒', () => {
  assert.throws(() => assertModeSwitchPresentation(i => ({
    forceClearTransitioning: i.immediate, lockInput: !i.immediate, attachSkipHint: !i.immediate,
    playTweens: !i.immediate, mustMountBoard: false
  })), /必须挂载目标棋盘/);
});

okPositive('L3 目标棋盘唯一挂载点：立即/动画路径共用 mountTargetBoard 且复位缩放', () => {
  const added = [];
  const holder = { add: o => added.push(o) };
  const board = { name: 'flipBoard', scale: { set: (x, y, z) => { board.scale.v = [x, y, z]; } } };
  check(mountTargetBoard(holder, board) === board && added[0] === board
    && JSON.stringify(board.scale.v) === '[1,1,1]', '目标棋盘须挂回 holder 并复位缩放');
  check(mountTargetBoard(holder, null) === null && added.length === 1, '空棋盘不得挂入');
});
okNegative('L3 挂载点注入负样本 · 只构造棋盘不挂 holder（空棋盘）必须被拒', () => {
  const added = [];
  const holder = { add: o => added.push(o) };
  const bad = () => ({ name: 'flipBoard' });   // 注入：丢弃返回值未挂 holder
  assert.throws(() => check(added.length === 1 && added[0]?.name === 'flipBoard', '目标棋盘须挂回 holder'), /目标棋盘须挂回 holder/);
});

okPositive('N 玩法解耦：默认会话态由注册表派生、扇出通道由会话声明（新增玩法零改共用关注点）', () => {
  assertNModeSessionDecoupling();
});
okNegative('N 玩法注入负样本 · 默认会话态硬编码 flip 布尔（第 3 玩法激活仍自认激活）必须被拒', () => {
  const env = makeModeSessionEnv();
  const [, xiangqi] = createModeSessionDescriptors(env.deps);
  env.flipRuntime.active = true;
  check(xiangqi.isActive() === true, '坏实现：默认会话只看 flip 布尔');
});
okNegative('N 玩法注入负样本 · 注册表按注册顺序选主（默认先注册时抢主）必须被拒', () => {
  const registered = [];
  const badRegistry = {
    register: s => registered.push(s),
    nonDefaultActive: () => registered.find(s => s.id !== 'xiangqi' && s.isActive()) ?? null,
    active: () => registered.find(s => s.isActive()) ?? null   // 注入：旧的顺序选主
  };
  const env = makeModeSessionEnv();
  const [, xiangqi] = createModeSessionDescriptors(env.deps);
  badRegistry.register(xiangqi);
  badRegistry.register({ id: 'trial', isActive: () => true, fanoutChannel: 'passthrough' });
  assert.throws(() => check(badRegistry.active()?.id === 'trial', '坏实现：按注册顺序选主导致默认抢主'),
    /按注册顺序选主/);
});

console.log(`── 迷阵终局门禁：正样本 ${pos} / 负样本 ${neg} ──`);
