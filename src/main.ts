/**
 * main.js —— 启动流程、主循环、集成（engineering-lead）
 *
 * 职责：把 core / render / ui / ai / 美术(art) / 音频(audio) 各模块拼成完整游戏。
 *  - 分阶段加载（场景 → 棋盘/环境 → 棋子 → 效果 → 输入/控件 → AI），进度条 + 秦风文案
 *  - 主循环：updateTweens → input.update → effects.update → scene.update → scene.render
 *  - 全局错误捕获：出错时在加载界面显示可读信息，绝不白屏
 *  - window.__game 调试句柄
 *
 * 所有 import 路径与符号均按 `docs/CONTRACT.md` 与各模块实际导出对齐（见文末自查）。
 */

import * as THREE from 'three';
import {
  RED, BLACK, PT, FILES, RANKS, GRID, BOARD_HALF_W, PALETTE, TIMING, toWorld, fromWorld, INITIAL_FEN
} from './core/constants.ts';
import { GameState, type MoveRecord } from './core/gameState.ts';
import { modeRegistry, type ModeSession } from './core/modeSession.ts';
// 阶段 2 / T-24：全局菜单 ↔ ModeSession 装配点（从 main.ts 抽出）
// G-03a / T-G03a：全局菜单动作分流
import { installModeSessions, dispatchModeResign, dispatchModeRestart, dispatchModeNextGame } from './core/modeSessions.ts';
import { modeBehaviorRegistry, type ResolvedModeBehavior } from './core/modeBehavior.ts';
import { createFlipModeBehavior } from './core/flip/modeBehaviorAdapter.ts';
import { DEFAULT_MODE_ID } from './core/defaultMode.ts';
import { undoConsensusFor } from './core/undoConsensus.ts';
import './core/xiangqiUndoConsensus.ts';  // A3：注册象棋悔棋共识策略（查表键 'xiangqi'）
import { presentFlipGameOver } from './core/flip/endgameRuntime.ts';
import { ReviewController } from './core/reviewController.ts';   // L2：复盘状态机（纯逻辑）
import { loadSave, writeSave, clearSave, buildSave, type SaveData } from './core/save.ts';   // M4 对局存档/恢复
// T-009：非音频设置的单一真源；与对局存档解耦（存档字段仅保留兼容，不再作为回填真源）
import { getSettings, saveSettings, migrateLegacyAiConfig } from './core/settings.ts';
import { createSceneSystem, probeGraphics, type SceneSystem } from './render/scene.ts';
import { createEffects, type Effects } from './render/effects.ts';
import { animator, updateTweens } from './render/animator.ts';
import { applyPawnGait, quantizeStride } from './render/combat/gait.ts';
import { applyElephantFlight } from './render/combat/elephantFlight.ts';
import { resetAdvisorIdle, applyAdvisorGait, applyAdvisorKill } from './render/combat/advisor.ts';
import { applyIdleForPiece, resetIdleForPiece } from './render/combat/genericIdle.ts';
import { applyHorseGait, applyHorseKill, applyHorseDissolve, resetHorsePose, applySpearDetach } from './render/combat/horseRig.ts';
import { applyCannonGait, resetCannonGait } from './render/combat/cannonGait.ts';
import { applyRookGait, resetRookGait } from './render/combat/rookGait.ts';
import { applyKingGait, resetKingGait } from './render/combat/kingGait.ts';
// 🔴 #120 K 五步席位消隐：#109 applySeatVisibility(sub,v)（v=1 可见 / 0 视觉消隐 / 中间可插值）
import { applySeatVisibility, applyGuardVisibility, applyMeteorVisibility } from './render/procRig.ts';
// 🔴 #147 召唤击杀：main 在 tickIdle 之后读状态写侍卫/陨石姿态（避免同帧被 _writeBaseline 覆盖）
import { applyKingSummon, applyElephantSummon } from './render/combat/summonAction.ts';
import { steerFacing } from './render/combat/facing.ts';
import { createFollowCamera, computeFollowFitRadius, type FollowCamera } from './render/followCamera.ts';
// 🔴 阶段 A（#90）：ClipBank 四层架构地基——mixer 接线 + 调用顺序守卫
import { PieceMixerRegistry } from './render/anim/mixerBridge.ts';
import { markOrder, assertRuntimeOrder, staticOrderGuard, staticLeanClearGuard } from './render/anim/orderGuard.ts';
import { ownershipConflicts } from './render/anim/ownership.ts';
import { createInputSystem, type InputSystem, type InputGameAdapter, type InputSelection, type BoardCell, type InputMove, type InputPiece } from './ui/input.ts';
import { createHUD, HOST_AFTER_OFFER_PHASE, type NetPhase, type HUD } from './ui/hud.ts';
import { createControls, type Controls } from './ui/controls.ts';
import { createAIEngine, type AIEngine } from './ai/engine.ts';
import { createPieceMesh, disposePieceFactory, setPieceLod } from './render/pieceFactory.ts';
import { resetPiecePresentation } from './render/piecePose.ts';
// G-07 共享舞台单一复位契约（行为断言取代 main.ts 源码扫描；待机节流判据已归位共用动画模块）
import { resetSharedStageOnStage, type StageResetOpts } from './render/stageReset.ts';
// 阶段 3 / T-50（D1=A）：逐棋子帧动画共用入口（象棋态主循环与迷阵态 flipRuntime 共用）
import {
  animatePieceFrame, buildPieceFrameContext, type PieceFrameContext,
  type PieceFrameDeps, type PieceFrameTiming
} from './render/animatePieceFrame.ts';
// 阶段 2 / T-22/T-23：象棋棋盘缓存复挂与 FlipRuntime hooks 装配（从 main 抽出）
import { createFlipRuntimeHooks } from './core/flip/runtimeHooks.ts';
// 阶段 2 / T-25：拾取坐标 / 联机帧分流 / 认输帧序 / 阴影自愈触发纯决策
import {
  shouldRouteFlipWire,
  runNetResignSync, shouldRecoverShadowOnLoopError
} from './core/flip/wiringPolicy.ts';
// G-03b：重建前孤儿网格清理纯策略
import { clearOrphanPieces } from './core/flip/commitPolicy.ts';
import { preloadGlbPieces, glbAssemblyEnabled } from './render/glbAssembly.ts';
import { createBoard, createEnvironment } from './render/boardMesh.ts';
import { getMaterials, disposeMaterials } from './render/materials.ts';
import { SFX } from './audio/sfx.ts';
import { AmbienceSystem } from './audio/ambience.ts';
import { shouldStartAmbientOnGesture, nextAmbientEnabled } from './audio/ambientPolicy.ts';
import * as recipes from './audio/recipes.ts';
// T-002：P2P 纯逻辑层（不 import Three.js；WebRTC 只做薄适配）
import {
  SignalingSession, NetPeer, isSignalText, decodeSignalMessage, shouldHandleAutoFrame,
  STUN_SERVERS, type Role, type SignalErrorCode
} from './net/signaling.ts';
import { netDiag } from './net/diagnostics.ts';
import { planSpectatorFanout, shouldFanoutLocalMove } from './net/spectatorSync.ts';
import { toUserError } from './net/errorCopy.ts';
import {
  attachLiveness, nextBackoffMsWithJitter, shouldAutoReconnect, MAX_AUTO_RECONNECT_ATTEMPTS
} from './net/liveness.ts';
// T-IM/room：房间邀请码（可群发）+ 观众加入请求/房主回执（一对一）
import {
  createRoomId, createRoomInvite, decodeRoomInvite, DEFAULT_ROOM_CAPACITY,
  type RoomScope
} from './net/room.ts';
// 房间链接/扫码紧凑码：点开链接自动进入对应角色，二维码供手机互扫
import {
  createRoomSecret, parseRoomQrText, isAllowedSignalUrl,
  type RoomLink, type RoomLinkRole
} from './net/roomLink.ts';
// 二维码渲染：紧凑码 → QR 矩阵 → SVG data URL（<img src>，不碰 innerHTML）
import { encodeQr, qrToSvg } from './ui/qr/qr.ts';
// 公共信令传输（可选）：房间 topic + 帧加密，把 SDP 码自动送到对端，零第三方运行时依赖
import {
  MqttSignalTransport, wsSocketFactory, SIG_CTRL_HELLO, DEFAULT_BROKERS
} from './net/signalTransport.ts';
// 入房/重连/自动接观众的路径决策（G-09 行为契约）
import {
  reconnectViaSignal, inheritRoomId, isHostBroken, planHostOnHello,
  shouldSpectatorAutoJoin, shouldAutoAcceptSpectatorJoin, planAttachRoomLink
} from './net/roomFlow.ts';
// 公共信令网络质量择优：建房时并行 CONNECT→CONNACK 测速，最快节点写进房间链接
import {
  probeAll, rankBrokers, brokerMenuItems, brokerLabel, type BrokerProbe
} from './net/serviceProbe.ts';
// 信令节点快检菜单状态策略（G-11 行为契约）
import {
  initialBrokerProbes, mergeBrokerProgress, resolveLiveBroker,
  canRefreshBrokerMenu, withLiveTag
} from './net/brokerMenuPolicy.ts';
// T-30：悔棋协商纯决策外迁（副作用仍留在 main 同名薄壳）
import {
  isSelfUndoRequester, planAbortOnDisconnect, planAbortOnGameOver,
  planUndoRequest, planUndoTimerFiring
} from './net/undoConsensusPolicy.ts';
// T-31：联机出帧桥（getter 跟随 net/gs/hud 可变局部；薄壳函数一行委托）
import { createMatchWireBridge } from './net/matchWireBridge.ts';
// T-32：联机收帧路由纯决策外迁（副作用仍留在 onNetWire 薄壳）
import { planMatchWireRoute } from './net/matchWireRouter.ts';
// A9/G3：收帧入口守卫（B4 try/catch + C9 突发闸）纯编排外迁，行为由 check-wire-binding 断言
import { createNetWireIngress } from './net/wireIngress.ts';
// A9/G3：象棋悔棋帧分派状态机外迁（观众见证 / 先校验后扇出 / 人工确认），main 仅依赖装配
import { createXiangqiUndoWireHandler } from './net/xiangqiUndoWire.ts';
import { planWireSenderGate, planDeclaredSeatGate, isMoveSenderOnTurn, peerSeatOf } from './net/wireSeatPolicy.ts';
import { createBurstGuard } from './shared/rateLimit.ts';
// T-33：对局复位纯决策外迁（副作用仍留在 resetBoardForMatch 薄壳）
import { planMatchBoardReset, planMatchNetResetFields } from './core/matchResetPolicy.ts';
// T-34：入房/QR/预检胶水纯决策外迁（副作用仍留在 main 同名薄壳）
import {
  parseHashRoomLink, planRoomLinkEntry, planScannedTextRoute, scanAttachReject,
  buildRoomLinkPayload, planQuickRoomPanel, shouldApplyPreflightResult
} from './net/roomEntryPolicy.ts';
// 页面刷新后房间会话坐标恢复（sessionStorage；刷新保留、关标签清除）
import {
  RESUME_STORAGE_KEY, LEGACY_RESUME_STORAGE_KEY, createResumeRecord, planResumeEntry, resumeRecordToLink
} from './net/sessionResume.ts';
import { wrapSignalSecret, unwrapSignalSecret, deleteSignalSecret } from './net/signalVault.ts';
// T-35：大循环纯决策外迁（渲染调用顺序 / markOrder / 看门狗锚点均留在 main.ts）
import {
  planFrameTiming, shouldSyncChatSeats, shouldDriveChatHandshake,
  shouldRefreshUndoOnBusyFall, shouldLogLoopError
} from './core/loopFramePolicy.ts';
// 联机前置网络检测：后台隐性检测网络/STUN/信令，浮层展示进度与简洁结论
import {
  runPreflight, analyzeIceCandidates, parseCloudflareTrace, type IceObservation
} from './net/preflight.ts';
// T-IM：P2P 即时通讯（身份根 + E2EE 会话 + 本地存储 + 双通道）
import type { IdentityKeys } from './im/identity.ts';
import { ChatSession } from './im/chatSession.ts';
import { ImRuntime } from './im/imRuntime.ts';
import { canChat, chatDisabledReason, CHAT_QUICK_PHRASES } from './net/chat.ts';
import { createChatBridge } from './im/chatBridge.ts';
// T-29：身份胶水桥（getter 跟随 net/hud/storage 可变局部；薄壳函数一行委托）
import { createIdentityBridge, type IdentityVaultState } from './im/identityBridge.ts';
import type { VaultKdf } from './im/identityVault.ts';
import { preheatSpeechDenoiseOnIntent } from './ui/voice/denoiseRuntime.ts';
import {
  MatchController, encodeMoveWire, decodeMoveWire, type MovePayload,
  MatchSession, encodeMatchWire, decodeMatchWire, normalizeSnapshot,
  redSeatOf, seatColorOf, otherSeat, expectedSideToMove, computeScoreboard, scoreDigest,
  shouldPumpNetQueue,
  canRequestUndo, canApproveUndo, verifyUndoBasis, applyAgreedUndo, undoTargetFor,
  type SessionSnapshot, type Seat, type UndoPending, type UndoRequestCtx, type UndoWire
} from './net/match.ts';
import { SpectatorScoreLedger } from './net/scoreWitness.ts';
import { RemoteIllegalMoveGuard } from './net/illegalMoveGuard.ts';
import { flipFromWorld } from './core/flip/constants.ts';
import { isFlipWireText, decodeFlipWire, flipWireSeat } from './net/flipWire.ts';
import type { GameModeId } from './core/defaultMode.ts';
import { FlipRuntime } from './flipRuntime.ts';
import { buildFlipRuntimeDeps } from './flipStageAssembly.ts';
import type { FlipGameOverInfo } from './core/flip/endgameFlow.ts';
import { createIdentitySigner, createEphemeralSigner, type SignalSigner } from './net/signalSignature.ts';
import { abortBoardFlip } from './render/boardFlip.ts';
import { CombatDirector } from './render/combat/CombatDirector.ts';
// 🔴 59 §7.1：终局 GroupBeat（溃散/弃械待缚/双方同退），与主循环 dt 拆通道接线。
import { RoutSequence } from './render/combat/routSequence.ts';
import { trackEvent, trackError, flush as flushTelemetry, tickFps, elapsedMs, telemetryDebugEnabled } from './platform/telemetry.ts';
import { STORAGE_KEYS } from './core/storageKeys.ts';

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------

// 模块级单例：boot 装配（引用前均已由守卫/启动流程保证就绪）。
// 保留 `= null` 运行期初值（与旧实现一致），类型上用延迟初始化断言表达「使用点必已装配」。
let sceneSys = null as unknown as SceneSystem;
let boardGroup = null as unknown as THREE.Group;  // 棋盘组（含河界文字 updateRiverText，供主循环按相机侧同步）
let effects = null as unknown as Effects;
let input = null as unknown as InputSystem;
let hud = null as unknown as HUD;
let controls = null as unknown as Controls;
let aiEngine = null as unknown as AIEngine;
let gs = null as unknown as GameState;
let followCam = null as unknown as FollowCamera;  // 棋子检查跟随；T 键切换

// 🔴 阶段 A（#90）：ClipBank 地基——mixer 注册表（clip 跨枚共享、mixer per-piece）
const animMixers = new PieceMixerRegistry();
let animOrderWarned = false;   // #101 D-2：顺序违规只告警一次（状态翻转），不每帧刷屏

/** 逐棋子帧动画真实渲染依赖：单一装配，主循环与 flipRuntime 共用同一实例（T-50） */
const pieceFrameDeps: PieceFrameDeps = {
  tickIdle: (pm, tIdle, selected, farView) => animator.tickIdle(pm, tIdle, selected, farView),
  updateMixer: (key, charDt) => animMixers.updateIfPresent(key, charDt),
  markOrder,
  applyPawnGait, quantizeStride,
  applyElephantFlight, applyElephantSummon, applyKingSummon,
  resetAdvisorIdle, applyAdvisorGait, applyAdvisorKill,
  applyHorseGait, applyHorseKill, applyHorseDissolve, resetHorsePose, applySpearDetach,
  applyCannonGait, resetCannonGait, applyRookGait, resetRookGait,
  applyKingGait, resetKingGait, applySeatVisibility,
  resetIdleForPiece, applyIdleForPiece, steerFacing
};

/**
 * 静态守卫（模块加载时跑一次）：① 调用顺序 tickIdle < mixer.update < 状态分支；
 * ② L2.5 清零守卫由 animator.ts 的 idleGroup.rotation.x=0 承担；
 * ③ 通道所有权 R1 无冲突。失败直接 console.error（不静默失效）。
 */
{
  // 顺序断言由主循环 assertRuntimeOrder() 承担；这里只做所有权运行时自检（零 IO）
  const conflicts = ownershipConflicts();
  if (conflicts.length) console.error('[ANIM-ARCH] 通道所有权冲突:', conflicts);
}

/** 棋子网格映射：pieceMeshes[file][rank] = THREE.Group | null */
let pieceMeshes: (THREE.Object3D | null)[][] = [];

/** 人机对战开关；默认开启，人类执红，AI 执黑。T-009：真源取本地设置而非对局存档 */
const _bootSettings = getSettings();
let aiEnabled = _bootSettings.aiEnabled;
const humanSide = RED;
const aiSide = BLACK;
let difficulty = _bootSettings.difficulty;

let aiBusy = false;       // AI 思考中
let gameOver = false;
// 🔴 终局判定与浮层呈现的唯一幂等令牌（按对局实例绑定）：
//    胜负判定 / 认输 / 对端 resign 帧 / 溃散演出 onBeat·onComplete 都汇聚到同一 token，
//    杜绝「判定弹一次、演出又弹一次」的同族回归；新局复位时置 null。
let gameOverSettledToken: symbol | null = null;
let gameOverPanelShownToken: symbol | null = null;
let hoverMesh: THREE.Object3D | null = null;  // 当前悬停浮起的棋子
let started = false;
let combatDirector = null as unknown as CombatDirector; // 战场演出总调度
let routSequence: RoutSequence | null = null; // 终局 GroupBeat（59 §7.1）
let ambience: AmbienceSystem | null = null; // 8 层战场环境音（T1 · 死代码复活）
let flipRuntime: FlipRuntime | null = null; // 迷阵玩法运行时（默认 null，boot 不触发转场）
/** 主程唯一玩法分派入口：经 ModeRegistry 取当前激活玩法 id，再查行为注册表（零玩法 if/早退） */
const activeModeId = (): GameModeId => (modeRegistry.active()?.id as GameModeId) || DEFAULT_MODE_ID;
const activeBehavior = (): ResolvedModeBehavior => modeBehaviorRegistry.active(activeModeId());

// ---------------------------------------------------------------------------
// T-002 · P2P 联机会话状态（逻辑层只做预校验；唯一落子入口仍是 applyMove）
// ---------------------------------------------------------------------------

interface NetSpectator {
  id: string;                         // 观众 join 请求的 sessionId
  session: SignalingSession;
  peer: NetPeer;
  ready: boolean;
  uid: string | null;                 // 观众稳定 UID（未来好友/群关系以它为准）
  uidShort: string | null;
  chatSession: ChatSession | null;    // host↔该观众 的独立 E2EE 会话（解密 relay / 扇出 chat）
}
/** B6：对端远端来步等待队列上限（动画期间刷帧不得无界增长） */
const MAX_NET_QUEUE = 8;
interface NetRuntime {
  modeRole: Role | null;              // 已选角色：host / guest / spectator
  session: SignalingSession | null;
  peer: NetPeer | null;
  controller: MatchController | null; // 注入共享 gs；不持第二份棋盘
  readonly mySeat: string | null;     // 派生只读：由 MatchSession.mySeat(role) 实时计算，观战恒 null
  ready: boolean;                     // ICE + 数据通道就绪
  halted: boolean;                    // 分叉 / ICE 失败 → 停局
  queue: MovePayload[];               // 演出中到达的对端走法，按序补偿
  prevAiEnabled: boolean;             // 离开对局时恢复人机开关
  matchSession: MatchSession | null;  // 🔴 gameIndex 唯一真源（三处共用，不另存）
  spectators: NetSpectator[];         // host 侧每个观众一条独立 data channel
  roomId: string | null;              // 房间邀请码根：跨下一局稳定，离场即弃
  roomHostUid: string | null;         // 邀请码签发者 UID（未来好友/群关系锚点）
  roomCapacity: number;               // 建议席位数（默认 10），非硬上限
  roomScope: RoomScope;               // open / friends / group：未来社交域扩展位
  roomSecret: string | null;          // 会话临时密钥 base64url（信令帧 AES-GCM，非用户私钥）
  roomLinkIsLegacy: boolean;          // S6：v1 旧链接（兼容模式：允许对方无签名握手帧）
  signalUrl: string | null;           // 公共信令地址（wss://...）；null=离线手动换码
  preferredBroker: string | null;     // 用户在快速建房下拉里手动选的节点；null=跟随探测择优（默认最快）
  brokerProbes: BrokerProbe[] | null; // 最近一次网络质量探测结果（下拉菜单数据源）
  probeAt: number | null;             // 最近一次探测时间戳（提示"测于 xx:xx"）
  signalTransport: MqttSignalTransport | null; // 公共信令传输实例（可选）
  signalLiveBroker: string | null;    // 实测连上的 broker（transport.onStatus 回写）；下拉显示的唯一真源
  publishedOfferCode: string | null;  // 已投递到信令层的 offer 码；同码不重复 publish（重连码不同会重发）
  roomShareRole: RoomLinkRole;        // 快速房间当前分享的邀请类型（guest=对战 / spectator=观战）
  disconnected: boolean;              // 断线态（可重连），区别于 halted 停局
  pendingSnapshot: SessionSnapshot | null; // 重连建连后由 host 推送的权威快照
  gameRecorded: boolean;              // 本局是否已记账（认输/自然终局只记一次）
  lastScoreDigest: string | null;     // 本端最近一次战绩摘要，用于跨端比对
  historyBaseline: number;            // 进入联机时的 gs.history 长度（排除恢复的本地存档）
  undoPending: UndoPending | null;    // T-008：悔棋挂起态唯一真源（不另存第二份）
  undoTimer: ReturnType<typeof setTimeout> | null; // 无应答兜底定时器（只服务于 undoPending）
  undoWaitInterval: ReturnType<typeof setInterval> | null; // T-51 ⑦：等待倒计时刷新（与 undoTimer 同生命周期）
  spectatorUndo: { from: string; baseLen: number; steps: number } | null; // C4：观众端最近见证的 undo-req（仅同基准 ack 允许回退）
  uiPhase: NetPhase;                  // T-004：联机面板阶段（唯一交给 HUD 的刷新入参）
  // A6：IM 字段（identity/chatStore/chatSession/trustedUids）已迁出至 src/im/imRuntime.ts（ImRuntime）
}
// —— T-IM：本机存储适配（隐私模式静默降级为内存态，游戏照常运行）——
function imStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const probe = '__qin_im_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch (e) { return null; }
}
const TRUSTED_UIDS_KEY = STORAGE_KEYS.trustedUids;
function loadTrustedUids(): Set<string> {
  const out = new Set<string>();
  try {
    const raw = imStorage()?.getItem(TRUSTED_UIDS_KEY);
    if (!raw) return out;
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) for (const u of arr) if (typeof u === 'string' && /^[0-9a-f]{32}$/.test(u)) out.add(u);
  } catch (e) { /* 坏数据 → 空信任表 */ }
  return out;
}
/** 北极星 ②：IM 运行时（身份根/聊天记录/主会话/信任表/outbox 的唯一所有者，与游戏 NetRuntime 解耦） */
const im = new ImRuntime({
  storage: imStorage(),
  loadTrusted: loadTrustedUids,
  persistTrusted: (uids) => {
    try { imStorage()?.setItem(TRUSTED_UIDS_KEY, JSON.stringify([...uids])); }
    catch (e) { /* 静默降级 */ }
  }
});
// 发言许可（局间窗口）：游戏侧回调注入，IM 自身不读 gameOver/net.gameRecorded
im.registerCanSpeak(() => !!(gameOver && net.gameRecorded));
// 发送通道适配器：主链路 qin-chat 经 NetPeer.sendChat（通道未开/发送失败由 ImRuntime 记入 outbox）
im.attachTransport({
  isOpen: () => !!net.peer?.isOpen,
  sendRaw: (text) => { try { return !!net.peer?.sendChat(text); } catch (e) { return false; } },
  roleOf: () => net.modeRole
});

/** S6：握手帧签名者 —— 有身份用长期身份密钥；无身份用一次性房间/会话密钥（首次使用时生成） */
let _ephemeralSignalSigner: SignalSigner | null = null;
function getSignalSigner(): SignalSigner {
  const id = im.identity;
  if (id) return createIdentitySigner({ uid: id.uid, signPk: id.signPk, signSk: id.signSk });
  if (!_ephemeralSignalSigner) _ephemeralSignalSigner = createEphemeralSigner();
  return _ephemeralSignalSigner;
}

const net: NetRuntime = {
  modeRole: null, session: null, peer: null, controller: null,
  // gameIndex 唯一真源在 matchSession；mySeat 必须是实时派生，不持有第二份缓存
  get mySeat(): string | null {
    return this.matchSession && this.modeRole ? this.matchSession.mySeat(this.modeRole) : null;
  },
  ready: false, halted: false, queue: [], prevAiEnabled: true,
  matchSession: null, spectators: [], roomId: null, roomHostUid: null,
  roomCapacity: DEFAULT_ROOM_CAPACITY, roomScope: 'open', roomSecret: null, roomLinkIsLegacy: false, signalUrl: null, preferredBroker: null, brokerProbes: null, probeAt: null, signalTransport: null, signalLiveBroker: null, publishedOfferCode: null, roomShareRole: 'guest', disconnected: false,
  pendingSnapshot: null, gameRecorded: false, lastScoreDigest: null, historyBaseline: 0,
  undoPending: null, undoTimer: null, undoWaitInterval: null, spectatorUndo: null,
  uiPhase: 'idle'
};
/** B-N1：统一写 roomSecret 并同步到已建 SignalingSession（宿主会话 + 全部观战席位会话） */
function setNetRoomSecret(sec: string | null): void {
  net.roomSecret = sec;
  net.session?.setRoomSecret(sec);
  for (const sp of net.spectators) sp.session.setRoomSecret(sec);
}
/** A-N1：观战端战绩账本（双端 score 一致才记账；进入/离开联机时重置） */
const spectatorLedger = new SpectatorScoreLedger();
/** A-N3 / P1-5：对端连续非法走法频率闸（10 次 / 10s → 停局 DIVERGENCE） */
const remoteIllegalGuard = new RemoteIllegalMoveGuard();
/** T-29：身份胶水桥（getter 跟随 hud/net/storage 可变局部；薄壳函数一行委托） */
const identityBridge = createIdentityBridge({
  getNet: () => net,
  getIm: () => im,
  getHud: () => hud,
  getStorage: () => imStorage(),
  refreshChatGate: () => refreshChatGate(),
  driveChatHandshake: () => driveChatHandshake()
});
/** T-28：聊天胶水桥（getter 跟随 hud/gameOver/net 可变局部；薄壳函数一行委托） */
const chatBridge = createChatBridge({
  getNet: () => net,
  getIm: () => im,
  getGameOver: () => gameOver,
  getHud: () => hud,
  refreshChatGate: () => refreshChatGate(),
  persistTrustedUids: () => im.persistTrusted()
});
/** T-31：联机出帧桥（getter/回调跟随 net/gs/hud 可变局部；薄壳函数一行委托） */
const matchWireBridge = createMatchWireBridge({
  getNet: () => net,
  getGs: () => gs,
  getHud: () => hud,
  fanoutSpectators: text => netFanoutToSpectators(text),
  startNextGameLocal: () => startNextGameLocal(),
  netHalt: reason => netHalt(reason)
});
/**
 * 挂起期间没有应答就解锁：对端标签被关闭 / 切后台 / 通道假活时，
 * 不能让棋盘永久停在「双方都不能落子」的中间态。
 */
const UNDO_REPLY_TIMEOUT_MS = 20_000;
/** C9：非聊天联机帧入站突发闸（1s 窗口最多 120 帧；聊天帧走独立 qin-chat 通道不在此计） */
const netWireBurstGuard = createBurstGuard(120, 1000);
/** 是否处于联机模式（含握手大厅）：用于冻结 AI / 悔棋 / 重开等本地破坏性操作。 */
function netMode(): boolean { return net.modeRole !== null; }

// C2（ADR-2）：AudioListener 每帧更新用的临时前向向量（复用避免每帧分配）
const _listenerFwd = new THREE.Vector3();
// P5：主循环逐子帧上下文 / 回合泵时间片对象复用（每帧 90 枚棋子不再各造对象 + 闭包；animatePieceFrame 同步只读不持有引用）
let _pieceFrameCtx: PieceFrameContext | null = null;
let _aiPumpTiming: PieceFrameTiming | null = null;
const _routOwnedPiece = (p: THREE.Object3D): boolean => !!routSequence && routSequence.isOwned(p);

// L4b · 当前应用中的几何 LOD 档位（null=尚未评估；true=低模/远景）
let currentLodFar: boolean | null = null;

// L2 · REVIEW 复盘状态（docs/design/review-export-design.md §5）
let reviewCtrl = null as unknown as ReviewController;  // 纯逻辑状态机，boot 中创建
let reviewGs = null as unknown as GameState;           // scratch 局面：从 gs.startFen 重放 history[0..cursor)（进入复盘时赋值）
let renderGs: GameState | null = null;   // 显示局面：PLAY=gs，REVIEW=reviewGs（rebuildPieces/updateCheckRing 读它）
let reviewActive = false;     // 镜像 reviewCtrl.active（输入/AI 冻结快速判断）
let reviewTimer: ReturnType<typeof setTimeout> | null = null;       // 自动播放定时器句柄
let reviewHidGameOver = false;// 进入复盘时是否隐藏了结束面板（退出时恢复）
let lastGameOverInfo: FlipGameOverInfo | null = null;  // 结束面板内容缓存（复盘退出后重新展示，避免重复音效/埋点）

// ---------------------------------------------------------------------------
// 棋子网格管理
// ---------------------------------------------------------------------------

/** 依据当前显示局面（renderGs）重建全部棋子网格（悔棋 / 重开 / 复盘游标变化时使用） */
function rebuildPieces() {
  // 终局演完的棋子仍在场；棋盘重建前必须归还被 GroupBeat 写过的 TRS/材质。
  if (routSequence && (routSequence.active || routSequence.hold)) routSequence.abort();
  const src = renderGs || gs;
  if (sceneSys) {
    const disposed = new Set<THREE.Object3D>();
    for (let f = 0; f < FILES; f++) {
      if (!pieceMeshes[f]) continue;
      for (let r = 0; r < RANKS; r++) {
        const m = pieceMeshes[f]?.[r];
        if (!m) continue;
        // H3：引用计数释放（内部 remove + tpl.count--；模板几何收口到 disposePieceFactory）
        if (typeof m.userData.dispose === 'function') m.userData.dispose();
        else sceneSys.piecesGroup.remove(m);
        disposed.add(m);
      }
    }
    // 🔴 兜底：pieceMeshes 与 piecesGroup 可能因终局演出/切玩法缓存复挂/异步回调脱节，
    //    只按 pieceMeshes 释放会漏掉孤儿网格 ⇒ 房主每开一局多一重棋子。
    //    重建前强制容器归零；已 dispose 的只摘除，绝不重复减模板引用计数。
    clearOrphanPieces({
      children: sceneSys.piecesGroup.children,
      remove: c => sceneSys.piecesGroup.remove(c),
      disposed
    });
  }
  pieceMeshes = [];
  for (let f = 0; f < FILES; f++) pieceMeshes[f] = new Array(RANKS).fill(null);

  // L4b：重建后棋子默认高模（lod0）；下一帧 applyLodByDistance 按当前距离收敛
  currentLodFar = null;

  src.board.forEach((p, f: number, r: number) => {
    const mesh = createPieceMesh(p.type, p.side);
    const w = toWorld(f, r);
    mesh.position.set(w.x, 0, w.z);
    mesh.userData.cell = { file: f, rank: r };
    mesh.userData.__homeY = 0;
    mesh.userData.idlePhase = ((f * 137 + r * 53) % 1000) / 1000 * Math.PI * 2;
    mesh.userData._busy = false;
    // 热路径缓存：主循环每帧都要 orient / idleGroup，旧实现每帧每枚棋子两次
    // getObjectByName（递归遍历子树，32 枚 × 2 × 60fps）。建棋子时解析一次即可。
    const _orient = (typeof mesh.getObjectByName === 'function' ? mesh.getObjectByName('orient') : null) || mesh;
    mesh.userData._orientRef = _orient;
    mesh.userData._idleGroupRef = (typeof _orient.getObjectByName === 'function' ? _orient.getObjectByName('idleGroup') : null) || _orient;
    if (sceneSys) sceneSys.piecesGroup.add(mesh);
    pieceMeshes[f]![r] = mesh;
  });
  // 🔴 #153 C5：rebuildPieces 后硬收——新 mesh 由 C1 出厂隐藏，复用旧 mesh 则此处显式 v=0 + 清 state
  hardHideSummons();
  // L6 · T7：全量换网格 ⇒ caster 集合 + 世界变换全变（覆盖 T9 悔棋 / T10 重开 / T11 复盘 seek / T12 进出复盘）
  if (sceneSys) sceneSys.invalidateShadow('rebuild');
}

/**
 * 共享舞台单一复位契约 —— 所有「换局 / 换玩法 / 重开」的唯一入口。
 *
 * 根因治理：过去终局演出、AI 思考、输入、特效、战旗、全局 gameOver 由各玩法
 * 各自清零，极端连续操作（对局中切玩法 / 走一步认输再切玩法）必然残留某一位，
 * 表现为「执红先手无法走棋」「棋子没有复位」「将/帅歪倒」。
 * 现在由本函数按固定顺序一次性归零，玩法只描述自己的棋盘/状态，不碰共享舞台。
 */
function resetSharedStage(reason: string, opts?: StageResetOpts): void {
  resetSharedStageOnStage({
    routSequence, combatDirector, animator, sceneSys, hardHideSummons, effects, aiEngine,
    setAiBusy: v => { aiBusy = v; }, setAiCooldown: v => { aiCooldown = v; },
    input, hoverMesh, setHoverMesh: v => { hoverMesh = v; },
    followCam, setGameOver: v => { gameOver = v; },
    setLastGameOverInfo: v => { lastGameOverInfo = v; },
    setRenderGs: v => { renderGs = v; }, gs,
    netClearUndoPending, netQueue: net.queue, hud, refreshChatGate,
    isTransitioning: () => !!flipRuntime?.transitioning
  }, reason, opts);
}

// ---------------------------------------------------------------------------
// L4b · 距离驱动的几何 LOD 切换（联动 L4a farView + H5 lowMesh）
// ---------------------------------------------------------------------------

/**
 * 按 sceneSys 节流评估出的远景状态，把棋子几何切到高模/低模。
 * 保护：动画中（animator.isBusy）/ 选中态（input.getSelection()）跳过；
 * 复盘期间由 setInteractionBusy 冻结 sceneSys 的 farView 评估，本函数自然收敛。
 * H5 联动：降档到 L0 时 lowMesh=true → 强制低模（即使近景）。
 */
function applyLodByDistance() {
  if (!sceneSys || sceneSys.disposed) return;
  const far = sceneSys.farView;
  if (far == null) return;                       // 距离尚未评估（节流首拍前）
  if (animator.isBusy) return;                   // 动画中跳过（开启动画/移动/吃子/震屏）
  const sel = input ? input.getSelection() : null;
  if (sel) return;                               // 选中态跳过（避免特写时抖动）
  const target = (!!sceneSys.lowMesh) || far;    // H5 L0 强制低模
  if (target === currentLodFar) return;
  currentLodFar = target;

  let changed = 0;
  for (let f = 0; f < FILES; f++) {
    const col = pieceMeshes[f];
    if (!col) continue;
    for (let r = 0; r < RANKS; r++) {
      const m = col[r];
      if (m && setPieceLod(m, target ? 1 : 0)) changed++;
    }
  }
  if (changed > 0) trackEvent('lod_switch', { far: target, changed });   // H1 埋点
}

// ---------------------------------------------------------------------------
// 走子流程
// ---------------------------------------------------------------------------

/**
 * 执行一步走子（用户或 AI 均走此入口）。
 * 先改逻辑模型（gs.move），再委托 CombatDirector 驱动视觉演出。
 * @returns 是否真正落子；false 时由走法队列决定是否保留队首等待下一帧。
 */
function applyMove(from: BoardCell, to: BoardCell, opts: { fromRemote?: boolean } = {}): boolean {
  if (reviewActive) return false;   // L2：复盘期间冻结一切落子（防幽灵落子兜底）
  if (gameOver) return false;
  // T-008：挂起 = 锁盘。本地落子直接拒绝；远端来步则属时序违规，必须停局而非静默丢弃。
  if (netMode() && net.undoPending) {
    if (!opts.fromRemote) { hud.showToast('悔棋请求处理中，暂不能落子', 'warn', 2.2); return false; }
    netHalt('悔棋请求期间收到对端走法', 'DIVERGENCE');
    return false;
  }
  if ((combatDirector && combatDirector.isBusy) || aiBusy) {
    // 对端走法到达时本地仍在演出：按序入队，等动画结束补演，绝不丢步
    if (opts.fromRemote && netMode() && !net.halted) {
      // B6：队列有界（对端在动画期间刷帧不得无界增长）
      if (net.queue.length >= MAX_NET_QUEUE) {
        netHalt('对端走法队列溢出（动画期间刷帧）', 'DIVERGENCE');
        return false;
      }
      net.queue.push({ from: { file: from.file, rank: from.rank }, to: { file: to.file, rank: to.rank } });
    }
    return false;
  }
  if (netMode()) {
    if (net.halted) return false;
    if (!opts.fromRemote) {
      // 本地入口绑定本席位色：禁止非当前行棋方替对手落子（C1）
      if (net.mySeat === null || gs.sideToMove !== net.mySeat) {
        hud.showToast('现在不是你的回合', 'warn', 2);
        return false;
      }
      if (net.controller) {
        // 本地落子：MatchController 只在共享 gs 的快照上预校验 + 发送；不在这里落子
        const pre = net.controller.localMove(from, to);
        if (!pre.ok || net.halted) return false;
      }
    }
  }
  // 唯一一次真实落子（本地 / 远端都走这条入口，force=false）
  const res = gs.move(from, to);
  if (!res.ok) {
    hud.showToast(res.error || '这步棋不合法', 'warn');
    return false;
  }
  const rec = res.record!;

  const movingMesh = pieceMeshes[from.file]?.[from.rank] ?? null;
  const captureMesh = rec.captured ? (pieceMeshes[to.file]?.[to.rank] ?? null) : null;

  // 更新网格映射（逻辑已先行变更）
  pieceMeshes[from.file]![from.rank] = null;
  pieceMeshes[to.file]![to.rank] = movingMesh;
  if (movingMesh) {
    movingMesh.userData.cell = { file: to.file, rank: to.rank };
    movingMesh.position.y = 0;
  }

  // 清选择 / 提示 / 悬停
  effects.clearAllHints();
  input.reset();
  // 🔴 P4-CAM-RESTORE：跟随相机**不在走子开头复位**。
  //    原来在这里 `clearTarget()` ⇒ 演出还没开始，镜头就已经掉头回棋盘中心，
  //    整段接近/击打/消散都在"已经拉远"的视角里演完 —— 等于看不见动作。
  //    改为：演出期间保持跟随（目标物件未变，镜头的目标点仍是这枚棋子），
  //    由 `done()` 在**CombatDirector 全部动作结束之后**统一复位到棋盘中心。
  //    `input.reset()` 只清 selected 字段、不触发 onDeselect，所以不会提前打断跟随。
  if (hoverMesh) { animator.unhover(hoverMesh); hoverMesh = null; }

  // 标记移动中：待机微动让位
  if (movingMesh) movingMesh.userData._busy = true;
  if (captureMesh) captureMesh.userData._busy = true;

  const aiFast = aiEnabled && gs.sideToMove === aiSide;

  // 收尾回调：CombatDirector 演出完成后调用（保留 afterMove 语义）
  const done = () => {
    effects.showLastMoveMarker(from, to);
    // 🔴 P4-CAM-RESTORE：**全部动作结束后**才把跟随相机复位到棋盘中心。
    //    这里的时机是 CombatDirector 的 onComplete —— 走子的接近/击打、吃子的消散都已在此时演完，
    //    所以"看动作"与"回居中"两件事不再互相牺牲。
    //    `viewAutoFit` 与 onDeselect 对称恢复（跟随期间它是让位的）。
    if (followCam) {
      followCam.clearTarget();
      if (sceneSys) sceneSys.viewAutoFit = true;
    }
    // L6 · T8：落子完成 ⇒ 棋子世界变换已变，重算一次阴影（离散步；演出期间的逐帧运动由 T16 覆盖）
    if (sceneSys) sceneSys.invalidateShadow('move');

    if (gs.status === 'check' || gs.status === 'checkmate') {
      const k = gs.board.findKing(gs.sideToMove);
      const km = k ? (pieceMeshes[k.file]?.[k.rank] ?? null) : null;
      effects.setCheckedKing(km);
      hud.setCheck(true, gs.sideToMove);
      SFX.play('check');
      effects.checkPulse(0.55);
      sceneSys.screenShake(0.12, 0.3);
    } else {
      effects.setCheckedKing(null);
      hud.setCheck(false);
    }

    hud.syncAll(gs, { activeIndex: gs.history.length - 1 });
    syncControls();

    if (gs.isGameOver()) { onGameOver(); return; }
    // 轮到 AI 时由 pumpAI 每帧轮询自动接管
    if (netMode() && net.queue.length) setTimeout(flushNetQueue, 0);
  };

  // ★ 委托 CombatDirector（若已就绪；否则走兜底）
  if (combatDirector) {
    if (rec.captured) {
      // 判定冲击级
      const vType = captureMesh ? captureMesh.userData.pieceType : null;
      let impactLevel = 'L3';
      if (gs.status === 'checkmate') impactLevel = 'L5';
      else if (gs.status === 'check' || (vType && (vType === 'K' || vType === 'R' || vType === 'C' || vType === 'N' || vType === 'B' || vType === 'A'))) {
        // 大子（车/炮/马/象/士）及将军 → L4
        impactLevel = (vType === 'P') ? 'L3' : 'L4';
        if (gs.status === 'check') impactLevel = 'L4';
      }
      combatDirector.playCapture(movingMesh!, captureMesh!, from, to, {
        aiFast,
        impactLevel,
        onComplete: done
      });
    } else {
      combatDirector.playMove(movingMesh!, from, to, {
        aiFast,
        onComplete: done
      });
    }
  } else {
    // 兜底：CombatDirector 未就绪时直接走 afterMove
    done();
    if (movingMesh) movingMesh.userData._busy = false;
    if (captureMesh) captureMesh.userData._busy = false;
  }
  return true;
}

/** 走子完成后的统一收尾：记谱 / 将军提示 / 胜负判定 / 触发 AI */
function afterMove(rec: MoveRecord, from: BoardCell, to: BoardCell): void {
  effects.showLastMoveMarker(from, to);

  if (gs.status === 'check' || gs.status === 'checkmate') {
    const k = gs.board.findKing(gs.sideToMove);
    const km = k ? (pieceMeshes[k.file]?.[k.rank] ?? null) : null;
    effects.setCheckedKing(km);
    hud.setCheck(true, gs.sideToMove);
    SFX.play('check');
    effects.checkPulse(0.55);
    sceneSys.screenShake(0.12, 0.3);
  } else {
    effects.setCheckedKing(null);
    hud.setCheck(false);
  }

  hud.syncAll(gs, { activeIndex: gs.history.length - 1 });
  syncControls();

  if (gs.isGameOver()) { onGameOver(); return; }
  // 轮到 AI 时由 pumpAI 每帧轮询自动接管，不在此处一次性触发
}

/**
 * AI 回合泵 —— 每帧轮询「是否该轮到 AI 落子」。
 *
 * 【为什么不用事件触发】
 * 原实现是一次性事件触发：走子动画结束时调一次 maybeRequestAI，
 * 再 setTimeout 60ms 兜底调一次，两次都带 `animator.isBusy` 判断。
 * 但吃子时被吃方的消散动画（延迟 0.19s + 时长 0.42s，0.61s 才解锁）
 * 活得比主移动动画（0.38s）更久 —— 60ms 兜底在 0.44s 触发时锁还没放，
 * 两次触发全部落空，且此后再无任何重试，AI 就此永久失联。
 * 这正是「AI 棋子被吃后回合流转中断」的根因：
 * 不吃子时消散动画不存在，所以只有吃子这一条路径会挂。
 *
 * 【为什么轮询是对的】
 * 回合该不该流转是一个**持续为真的状态**，不是一个瞬时事件。
 * 用状态轮询表达状态，触发条件只要成立就必然被命中，
 * 结构上不存在「错过时间窗」这种失败模式——多晚都会自愈。
 */
const AI_THINK_DELAY = 0.16;   // 动画落定后的短暂停顿，避免 AI 抢拍显得机械
let aiCooldown = 0;

// OQ-6：选中棋子时周期性播放专属待机音（未选中不触发），营造"被托在掌心"的气场
const IDLE_SOUND_INTERVAL = 1.1; // 触发周期（秒）
let idleSoundTimer = 0;          // 倒计时

function pumpAI(dt: number, frameTiming?: PieceFrameTiming): void {
  if (activeBehavior().tick(dt, frameTiming)) return;
  if (netMode()) return;      // T-002：联机模式由远端走法驱动，AI 回合泵冻结
  if (reviewActive) return;   // L2：复盘期间 AI 回合泵停止
  if (!gs || !aiEnabled || gameOver || aiBusy) return;
  if (gs.sideToMove !== aiSide) return;
  if (animator.isBusy) { aiCooldown = AI_THINK_DELAY; return; }  // 动画未落定，重置节奏
  aiCooldown -= dt;
  if (aiCooldown > 0) return;
  aiCooldown = AI_THINK_DELAY;
  requestAI();
}

/** 异步请求 AI 思考；完成后落子 */
async function requestAI(): Promise<void> {
  if (activeBehavior().drivesOwnAI()) return;  // 玩法自驱 AI，不吃 FEN
  aiEngine?.ensureWorker();         // 首次 AI 回合才创建 Worker
  if (aiBusy) return;
  aiBusy = true;
  hud.setTurn(aiSide, { aiThinking: true, moveNumber: gs.moveNumber });
  const fen = gs.board.toFen();
  try {
    const res = await aiEngine.think(fen, aiSide) as { from?: BoardCell; to?: BoardCell } | null | undefined;
    if (reviewActive) return;   // L2：思考返回时若已进入复盘，丢弃（防幽灵落子）
    if (gameOver || gs.sideToMove !== aiSide) return;
    if (!res || !res.from || !res.to) {
      // AI 无着可走。正常情况下 gs 早已判定将死/困毙并结束对局，
      // 能走到这里说明逻辑状态与 AI 认知不同步——重判一次兜底，别让回合死等。
      console.warn('[MAIN:ai] 未返回着法，重新判定局面', { status: gs.status, fen: gs.board.toFen() });
      if (gs.isGameOver()) onGameOver();
      return;
    }
    // 先解锁 AI：落子后的输入拦截交给 animator 的锁接管。
    // 万一此刻 animator 仍忙导致 applyMove 空转，pumpAI 下一帧会自动重试。
    aiBusy = false;
    applyMove(res.from, res.to);
  } catch (e) {
    console.warn('[MAIN:ai] 思考异常', { fen, side: aiSide }, e);
  } finally {
    aiBusy = false;
    syncControls();
  }
}

// ---------------------------------------------------------------------------
// 游戏控制：悔棋 / 重开 / 认输 / 切换 AI / 难度
// ---------------------------------------------------------------------------

/**
 * T-009：本地回退的唯一执行口 —— 全文件仅此处调用一次 GameState 回退入口。
 * gs.undo 同步回退 history / board / captured / sideToMove / _posKeys / status 并 emit 'undo'；
 * 'undo' 钩子已挂 saveGame + exitReviewIfActive，因此这里**不重复写档、不造重放机制**。
 * @param steps 回退的半回合数
 * @param focusIndex 恢复后要高亮的着法下标（0-based）；缺省由 syncAll 取末步
 */
function applyUndoSteps(steps: number, focusIndex?: number): void {
  const undone = gs.undo(steps);
  if (!undone.length) return;

  gameOver = false;
  effects.clearAll();
  input.reset();
  if (hoverMesh) { animator.unhover(hoverMesh); hoverMesh = null; }
  rebuildPieces();
  // syncAll 内部 renderMoveLog(activeIndex)；显式传 idx 即该步起终点高亮
  hud.syncAll(gs, focusIndex != null ? { activeIndex: focusIndex } : {});
  updateCheckRing();
  SFX.play('undo');
  syncControls();
}

function doUndo(): void {
  exitReviewIfActive();   // L2：E9/E10 —— 破坏性操作优先退出复盘再执行
  if (activeBehavior().undo()) return;
  if (netMode()) { netRequestUndo(); return; }   // T-008：联机走双方共识，不在这里单边回退
  if (gameOver || animator.isBusy || aiBusy) return;
  if (!gs.canUndo()) return;

  aiEngine.cancel();
  aiBusy = false;

  // 人机模式退两步（退回玩家上一次决策点），双人模式退一步
  const last = gs.history[gs.history.length - 1];
  const steps = (aiEnabled && last && last.side !== humanSide) ? 2 : 1;

  applyUndoSteps(steps);
}

/**
 * T-009：单机棋谱条目单击 = 恢复到该步并截断后续着法（可直接接着下）。
 * data-move-index 为 0-based 着法下标：目标 history 长度 = idx+1，
 * steps = history.length-(idx+1)。复用上面的唯一回退执行口，不另造棋盘灌入。
 */
function restoreToMove(idx: number): void {
  if (!gs) return;
  // 联机（含观战）：禁跳步，提示走悔棋请求；保留该步预览反馈
  if (netMode()) {
    hud.showToast('联机对局请走悔棋请求，暂不支持棋谱跳步', 'info', 2.6);
    hud.renderMoveLog(gs.getMoveLog(), idx);
    const rec = gs.history[idx];
    if (rec) effects.showLastMoveMarker(rec.from, rec.to);
    return;
  }
  if (reviewActive) { previewMove(idx); return; }   // 复盘态单击仍是只读游标跳转
  if (animator.isBusy || aiBusy) {
    hud.showToast('动画或思考进行中，请稍候', 'warn', 2.0);
    return;
  }
  exitReviewIfActive();   // E9/E10 前置；gs.undo 的 'undo' 钩子也会再兜一次（幂等）
  if (!Number.isInteger(idx) || idx < 0 || idx >= gs.history.length) return;

  const steps = gs.history.length - (idx + 1);
  if (steps <= 0) {
    // 点末步：不改局面，仅重画高亮（负样本：steps=0 不改 history / FEN）
    hud.renderMoveLog(gs.getMoveLog(), idx);
    const rec = gs.history[idx];
    if (rec) effects.showLastMoveMarker(rec.from, rec.to);
    return;
  }

  aiEngine.cancel();
  aiBusy = false;
  // 终局残留：status 由 undo 内 refreshStatus 重算；这里只清 UI / 单机残留标志
  gameOver = false;
  gameOverSettledToken = null;
  gameOverPanelShownToken = null;
  hud.hideGameOver();
  net.gameRecorded = false;
  if (followCam) followCam.clearTarget();
  if (sceneSys) sceneSys.viewAutoFit = true;
  applyUndoSteps(steps, idx);
  // 恢复步的起终点高亮（syncAll 已画棋谱高亮，这里补 3D 落点标记）
  const rec = gs.history[idx];
  if (rec) effects.showLastMoveMarker(rec.from, rec.to);
}

/** 全局菜单「重新开局」：只把动作交给当前 ModeSession，绝不感知玩法实现 */
function doReset(): void {
  exitReviewIfActive();   // L2：E9/E10 —— 破坏性操作优先退出复盘再执行
  abortBoardFlip();       // killAll 会跳过 onComplete；先解锁转场标志，否则之后切玩法永久无响应
  const active = modeRegistry.active();
  if (active?.isBusy?.()) { hud.showToast('棋盘翻转中，请稍候', 'warn'); return; }
  dispatchModeRestart({ getModeRegistry: () => modeRegistry, getHud: () => hud });
}

/** 单机象棋本地重开（联机态由 ModeSession 按对局/终局状态决定） */
function doResetLocalXiangqi(): void {
  if (netMode()) {
    if (gameOver) {
      if (net.modeRole === 'host') netNextGame();
      else hud.showToast('等待房主开下一局', 'info', 2.4);
    } else {
      hud.showToast('联机对局中不可重开（请先离开对局）', 'warn');
    }
    return;
  }
  if (animator.isBusy) return;          // 动画中忽略；AI 思考中也会先 cancel
  resetSharedStage('local-restart');
  gs.reset();
  sceneSys.resetView(false);
  saveSettings({ topView: false });   // T-009：复位会关俯视，同步设置避免刷新后回弹
  rebuildPieces();
  gameOverSettledToken = null;
  gameOverPanelShownToken = null;
  hud.hideGameOver();
  hud.syncAll(gs, {});
  updateCheckRing();
  hud.startTimer();
  SFX.play('start');
  syncControls();
  openingAnimation();
  aiCooldown = 0.9;                     // 开局动画期间不打扰；之后由 pumpAI 接管
  trackEvent('game_start', { aiEnabled, difficulty });   // H1 事件
}

/** 全局菜单「认输」：委托当前 ModeSession */
function doResign(): void {
  exitReviewIfActive();   // L2：E9/E10 —— 破坏性操作优先退出复盘再执行
  const active = modeRegistry.active();
  if (active?.isBusy?.()) { hud.showToast('棋盘翻转中，请稍候', 'warn'); return; }
  dispatchModeResign({ getModeRegistry: () => modeRegistry, getHud: () => hud });
}

/** 单机象棋认输 / 联机象棋认输 */
function doResignXiangqi(): void {
  if (netMode()) { netResign(); return; }   // T-003：联机认输经 net 同步双方终局
  if (gameOver) return;
  const side = aiEnabled ? humanSide : gs.sideToMove;
  gs.resign(side);
  gameOver = true;
  onGameOver();
  syncControls();
}

/**
 * 玩法会话注册（全局菜单 ↔ 玩法解耦的唯一装配点）。
 * 新增玩法只需 register 一份 ModeSession，不必改 doReset / doResign / netNextGame /
 * isNetGameInProgress / onGameOver 等全局菜单函数。
 */
function registerModeSessions(): void {
  installModeSessions({
    netMode,
    getNet: () => net,
    getGameOver: () => gameOver,
    clearGameOver: () => { gameOver = false; },
    getGs: () => gs,
    getModeRegistry: () => modeRegistry,
    getFlipRuntime: () => flipRuntime,
    getHud: () => hud,
    getAnimator: () => animator,
    netNextGame,
    doResetLocalXiangqi,
    doNetNextGameXiangqi,
    doResignXiangqi
  }, modeRegistry, document);
  // 玩法行为注册表：主程全部玩法分派只查此表，零玩法布尔链式 if
  modeBehaviorRegistry.register({
    id: 'xiangqi',
    masterBlockedBySliced: () => !!(aiEngine && aiEngine.mode === 'sliced'),
    matchResetKind: () => 'xiangqi'
  });
  if (flipRuntime) {
    modeBehaviorRegistry.register(createFlipModeBehavior(flipRuntime, {
      netMode,
      aiEnabled: () => aiEnabled,
      isBusy: () => animator.isBusy || aiBusy,
      gameOver: () => gameOver,
      netHaltedOrUndoPending: () => netMode() && (net.halted || !!net.undoPending),
      flipFromWorld,
      controls: () => controls
    }));
    modeRegistry.registerRuntime(flipRuntime);
  }
}

function toggleAI(): void {
  if (netMode()) { hud.showToast('联机对局中不能切换 AI', 'warn'); return; }
  aiEnabled = !aiEnabled;
  if (aiEnabled) aiEngine?.ensureWorker();   // 首次启用 AI 才拉起 Worker
  hud.showToast(aiEnabled ? '已开启人机对战（你执红）' : '已切换为双人对战', 'info', 2.0);
  saveSettings({ aiEnabled });   // T-009：独立设置真源
  saveGame();       // 兼容：buildSave 仍带 aiEnabled（观战快照 / 存档 Schema v1 不变）
  syncControls();
  trackEvent('ai_mode', { aiEnabled, difficulty });   // H1 事件
  // 若切回人机且此刻正轮到 AI，pumpAI 会在下一帧自动接手
}

function setDifficulty(level: number): void {
  // D10：大师档（4）仅 worker 模式开放——controls 已灰显，此处兜底拦截
  if (Number(level) === 4 && aiEngine && aiEngine.mode === 'sliced' && !activeBehavior().drivesOwnAI()) {
    hud.showToast('大师难度仅在 AI 独立线程模式可用（已保持当前难度）', 'warn', 2.4);
    syncControls();
    return;
  }
  difficulty = aiEngine.setDifficulty(level);
  saveSettings({ difficulty });   // T-009：独立设置真源
  saveGame();       // 兼容：buildSave 仍带 difficulty（存档 Schema v1 不变）
  syncControls();
  trackEvent('ai_mode', { difficulty, aiEnabled });   // H1 事件
}

function toggleSound(): void {
  const on = !SFX.isEnabled();
  SFX.setEnabled(on);
  if (on) {
    // 修复：开启后 AudioContext 可能因浏览器自动暂停策略仍处于 suspended，
    // playEvent 当帧会早返回吞掉声音；且 setEnabled 内的 resume 是异步的，
    // 单帧 retry 不可靠。此处等待 resume 真正完成后（Promise 回调 / 兜底延时）
    // 再播一声「select」，确保重开棋子音效必定可闻，彻底解决「开了没声」。
    const ctxAny = SFX._internals && SFX._internals.ctx;
    const playProbe = () => { try { SFX.play('select'); } catch (e) { /* 忽略 */ } };
    if (ctxAny && ctxAny.state === 'suspended') {
      try {
        const p = ctxAny.resume();
        if (p && typeof p.then === 'function') p.then(playProbe).catch(playProbe);
        else setTimeout(playProbe, 60);
      } catch (e) { setTimeout(playProbe, 60); }
    } else {
      requestAnimationFrame(playProbe);
    }
  }
  syncControls();
  hud.showToast(on ? '棋子音效已开启' : '棋子音效已静音', 'info', 1.6);
}

/** 环境音（战场氛围）独立开关 —— A+B+C 改造：与棋子音效解耦，不绑快捷键 */
function toggleAmbient(): void {
  // 首次手势前也可能点设置：惰性初始化音频，但关闭态绝不 start()/建层/加载环境采样
  SFX.init();
  if (!ambience) ambience = new AmbienceSystem();
  const on = nextAmbientEnabled(SFX.isAmbient());
  // 先落持久化真源，再 setEnabled：setEnabled(true) 内部惰性 start() 会读 settings.ambient
  SFX.setAmbient(on);
  ambience.setEnabled(on);
  syncControls();
  hud.showToast(on ? '环境音效已开启' : '环境音效已静音', 'info', 1.6);
}

/** 切换跟随相机模式（T 键；调试辅助：跟随 ↔ 固定对比） */
function toggleFollowCamera(): void {
  const on = followCam.toggleEnabled();
  saveSettings({ followCam: on });   // T-009：跟随相机开关持久化（T 键与按钮同走此处）
  // 跟随激活：fixed 视图窄屏适配让位；关闭后恢复
  if (sceneSys) sceneSys.viewAutoFit = !on;
  if (on) {
    // 开启：若已有选中棋子，立即平滑聚焦（携带落点适配距离，保证落点可见）
    const sel = input ? input.getSelection() : null;
    if (sel && sel.mesh) followCam.setTarget(sel.mesh, { fitRadius: followFitRadiusFor(sel) });
    hud.showToast('跟随相机：开（选中棋子自动聚焦）', 'info', 1.8);
  } else {
    hud.showToast('固定相机：开（选中棋子不移动视角）', 'info', 1.8);
  }
  syncControls();   // 与按钮状态同源（UI-FIX-123：开关与 T 键互相同步）
}

/**
 * 计算选中棋子的落点自适应跟随距离（UI-FIX-123）。
 * 保证跟随模式下选中棋子的全部落点标记投影进视口。
 * @param {{mesh:THREE.Object3D, moves:Array}} sel input.getSelection()
 * @returns {number|null}
 */
function followFitRadiusFor(sel: InputSelection | null | undefined): number | null {
  if (!sel || !sel.mesh || !sceneSys) return null;
  return computeFollowFitRadius({
    camera: sceneSys.camera,
    controls: sceneSys.controls,
    moves: sel.moves,
    piece: sel.mesh
  });
}

/** 走子记录单击：PLAY=轻量预览（高亮该步起终点）；REVIEW=游标跳到该步之后 */
function previewMove(idx: number): void {
  if (!gs) return;
  if (reviewActive) { reviewCtrl.seek(idx + 1); return; }
  hud.renderMoveLog(gs.getMoveLog(), idx);
  const rec = gs.history[idx];
  if (rec) effects.showLastMoveMarker(rec.from, rec.to);
}

// ---------------------------------------------------------------------------
// L2 · REVIEW 复盘 / 棋谱导出（docs/design/review-export-design.md §4-§5）
// ---------------------------------------------------------------------------

/**
 * REVIEW 渲染钩子：游标/子状态每次变化都会触发。
 * 重建 scratch 局面（fromFen(startFen) + 重放 history[0..cursor)）、
 * 切换显示局面 renderGs、重建棋子网格、同步 HUD。
 */
function renderReview(cursor: number, len: number, sub: string, active: boolean): void {
  reviewActive = active;
  if (active) {
    reviewGs = GameState.fromFen(gs.startFen || INITIAL_FEN);
    for (let i = 0; i < cursor && i < gs.history.length; i++) {
      const rec = gs.history[i]!;
      reviewGs.move(rec.from, rec.to, { force: true });
    }
    renderGs = reviewGs;
  } else {
    renderGs = gs;
  }

  rebuildPieces();
  if (effects) {
    effects.clearAllHints();
    if (active && cursor > 0) {
      const rec = gs.history[cursor - 1]!;
      effects.showLastMoveMarker(rec.from, rec.to);
    }
  }
  if (hud) {
    if (active) {
      hud.renderMoveLog(gs.getMoveLog(), cursor - 1);
      hud.setTurn(reviewGs.sideToMove, { moveNumber: reviewGs.moveNumber });
      hud.renderCaptured(reviewGs.captured);
    } else {
      hud.syncAll(gs, {});   // 退出复盘：完整恢复 live HUD
    }
    hud.setReviewState({ active, cursor, len, playing: sub === 'playing' });
  }
  updateCheckRing();
}

/** E1：进入复盘（move-log「复盘」按钮 / 着法双击 / 结束面板「复盘本局」） */
function enterReview(entryIndex?: number): void {
  if (reviewActive) return;
  if (!reviewCtrl || !gs) return;
  if (gs.history.length === 0) {
    hud.showToast('尚无着法可复盘', 'warn', 2.0);
    return;
  }
  if (aiBusy || (animator && animator.isBusy)) {
    hud.showToast('当前动画进行中，请稍候', 'warn', 2.0);
    return;
  }
  // AI 兜底取消（E1 前置已保证非 busy；杜绝退出复盘后 AI 幽灵落子）
  if (aiEngine) aiEngine.cancel();
  aiBusy = false;
  // 冻结输入：清选择与提示
  if (input) input.deselect('review');
  if (effects) effects.clearAllHints();
  if (hoverMesh) { animator.unhover(hoverMesh); hoverMesh = null; }
  if (followCam) followCam.clearTarget();
  // 结束面板：进入复盘先隐藏，退出时恢复（避免模态遮挡棋盘）
  if (gameOver && hud.gameOver && hud.gameOver.classList.contains('is-visible')) {
    reviewHidGameOver = true;
    hud.hideGameOver();
  }
  const ok = reviewCtrl.enter(entryIndex);
  if (!ok) return;
  hud.showToast('复盘模式：←→ 逐步 · Space 自动播放 · Esc 退出', 'info', 2.8);
  syncControls();
  trackEvent('review_enter', { moves: gs.history.length, entry: entryIndex != null ? entryIndex : gs.history.length });
}

/** E9：退出复盘（Esc / 复盘条「退出」 / 破坏性操作前置） */
function exitReview(): void {
  if (!reviewActive || !reviewCtrl) return;
  reviewCtrl.exit();   // 停定时器、复位状态；onChange → renderReview(active=false) 恢复 live 渲染
  hud.setReviewState({ active: false, cursor: 0, len: gs.history.length, playing: false });
  // 对局已结束时：恢复结束面板（不重复音效 / 埋点）
  if (reviewHidGameOver && gameOver) {
    reviewHidGameOver = false;
    if (lastGameOverInfo) hud.showGameOver(lastGameOverInfo);
  }
  updateCheckRing();
  syncControls();
  SFX.play('select');
}

/** 破坏性操作前置：先退出复盘再执行（E9/E10 语义） */
/**
 * 🔴 #153 C5/C6：对所有 K/B 棋子硬收召唤物（v=0 + 清 state）。
 *   用于 rebuildPieces 后（若复用旧 mesh）、复盘退出、killAll/abort 兜底——C1 出厂隐藏覆盖新建情形。
 */
function hardHideSummons(): void {
  try {
    for (const col of pieceMeshes) {
      if (!col) continue;
      for (const m of col) {
        const sg = m && m.userData && m.userData.subGroups;
        if (!sg) continue;
        const t = m.userData.pieceType;
        if (t === 'K') {
          applyGuardVisibility(sg, 1, 0); applyGuardVisibility(sg, 2, 0);
          m.userData._kingSummon = null;
        } else if (t === 'B') {
          applyMeteorVisibility(sg, 0); m.userData._elephantSummon = null;
        }
      }
    }
  } catch (e) { /* 桩兼容 */ }
}

function exitReviewIfActive(): void {
  if (reviewActive) exitReview();
  hardHideSummons();   // C6 复盘退出：默认隐藏（重放击杀须走 §2 状态机，禁直接置 v=1）
}

/** 走子记录双击：PLAY=进入复盘到该步之后；REVIEW=游标跳到该步之后 */
function onMoveLogDblClick(idx: number): void {
  if (reviewActive) { reviewCtrl.seek(idx + 1); return; }
  enterReview(idx + 1);
}

/** 导出棋谱入口（move-log「导出棋谱」按钮） */
function openExportPanelFlow(): void {
  if (!gs || gs.history.length === 0) {
    hud.showToast('尚无着法可导出', 'warn', 2.0);
    return;
  }
  hud.openExportPanel({ ucci: gs.exportUcci(), chinese: gs.exportChinese() });
  trackEvent('export_open', { moves: gs.history.length });
}

// ---------------------------------------------------------------------------
// 视觉辅助
// ---------------------------------------------------------------------------

/** 根据当前显示局面（renderGs）刷新将军红光 / 横幅（REVIEW 时读 scratch 局面） */
function updateCheckRing(): void {
  const src = renderGs || gs;
  if (src.status === 'check' || src.status === 'checkmate') {
    const k = src.board.findKing(src.sideToMove);
    const km = k ? (pieceMeshes[k.file]?.[k.rank] ?? null) : null;
    effects.setCheckedKing(km);
    hud.setCheck(true, src.sideToMove);
  } else {
    effects.setCheckedKing(null);
    hud.setCheck(false);
  }
}

/** 开局动画：棋子贴地列阵入场归位（R-1：整枚绝不离地） */
function openingAnimation(): void {
  let i = 0;
  for (let f = 0; f < FILES; f++) {
    for (let r = 0; r < RANKS; r++) {
      const m = pieceMeshes[f] && pieceMeshes[f]![r];
      if (!m) continue;
      const home = toWorld(f, r);
      // ★ R-1（冻结红线·最高优先级）：原实现 `m.position.set(home.x, 2.6, home.z)` +
      //   `arcMove(..., { lift: 0.18 })` 是「整体浮起 2.6 → 抛物落下」的 LiftAndMove 范式，
      //   违反「禁止整体（root）离地」（判定：每帧 piece.position.y === 0，容差 ≤0.02；
      //   2.6 是容差的 130 倍）。
      //   改为**贴地列阵入场**：自本方一侧（红 +Z / 黑 −Z）场外沿棋盘平面滑入归位。
      //   「错落」由每枚递进的起步延迟承担，「落定顿挫」由 squashLand（纯缩放，
      //   绕 root 原点 y=0 压缩，不产生位移与穿透）承担。
      const outZ = (m.userData.pieceSide === RED ? 1 : -1) * GRID * 1.6;
      m.position.set(home.x, 0, home.z + outZ);
      animator.arcMove(m, new THREE.Vector3(home.x, 0, home.z), {
        duration: 0.5, lift: 0, lock: false,
        delay: (i % 9) * 0.03,
        onComplete: () => animator.squashLand(m, 0.18)
      });
      i++;
    }
  }
  if (input) input.setEnabled(false);
  setTimeout(() => { if (input) input.setEnabled(true); }, 820);
}

/** 结束面板 */
function onGameOver(): void {
  // 根因收敛：终局判定与浮层呈现均以本局唯一 token 幂等；
  // 胜负判定、认输、对端帧、溃散演出 onBeat/onComplete 共享同一出口，杜绝重复弹出。
  if (gameOverSettledToken) return;
  const token = Symbol('xiangqi-game-over');
  gameOverSettledToken = token;
  gameOver = true;
  netUndoAbortOnGameOver();   // 终局时不能留着挂起态锁盘
  controls.setUndoEnabled(false);
  // T-003：联机终局只记「局面事件」，胜负仍由 startFen+moves 重算；随后交换计数摘要。
  if (netMode() && net.matchSession && !net.gameRecorded) {
    net.gameRecorded = true;
    net.matchSession.recordGame(gs, 'board');
    netExchangeScore();
  }
  refreshChatGate();   // T-IM：终局后观战进入局间窗口，开放发言
  const winner = gs.winner;
  const tone = winner === humanSide ? 'win' : (winner ? 'lose' : 'draw');
  SFX.play(winner ? (winner === humanSide ? 'win' : 'lose') : 'start');
  // H1 事件：对局结束（result 以执棋方视角记 win/lose/draw，turns=已过回合数）
  trackEvent('game_over', {
    result: winner ? (winner === RED ? 'red' : 'black') : 'draw',
    tone,
    turns: Math.max(0, gs.moveNumber - 1),
    moves: gs.history.length,
    aiEnabled,
    difficulty
  });
  // L2：缓存面板内容（复盘退出后重新展示时复用，避免重复音效/埋点）
  const ms = net.matchSession;
  const sb = ms ? computeScoreboard(ms.records) : null;
  const nextRedSeat: Seat | null = (netMode() && ms) ? redSeatOf(ms.gameIndex + 1) : null;
  lastGameOverInfo = {
    title: winner ? (winner === RED ? '红方胜' : '黑方胜') : '和棋',
    detail: gs.getResultText(),
    tone,
    stats: [
      ['回合数', String(Math.max(0, gs.moveNumber - 1))],
      ['着法总数', String(gs.history.length)],
      ['我方吃子', String(gs.captured[aiSide]!.length)],
      ['对方吃子', String(gs.captured[humanSide]!.length)],
      ...(sb ? [['累计战绩', `房主 ${sb.host.win}胜/${sb.host.loss}负/${sb.host.draw}和 · 客人 ${sb.guest.win}胜/${sb.guest.loss}负/${sb.guest.draw}和`] as [string, string]] : [])
    ],
    // T-003：双方都看到「下一局由 X 执红先走」，但只有房主有「开下一局」按钮
    nextText: nextRedSeat ? `下一局由${seatOwnerName(nextRedSeat)}执红先走` : '',
    canNext: !!(netMode() && net.modeRole === 'host' && !net.halted)
  };
  const showPanel = () => {
    if (gameOverPanelShownToken === token) return;   // 唯一呈现出口：本局只弹一次
    gameOverPanelShownToken = token;
    hud.showGameOver(lastGameOverInfo);
    refreshChatGate();   // 面板显示后再判定局间聊天条（观战可发言）
  };
  if (routSequence && !reviewActive) {
    const pieces: THREE.Object3D[] = [];
    for (let f = 0; f < FILES; f++) for (let r = 0; r < RANKS; r++) {
      const m = pieceMeshes[f]?.[r];
      if (m) pieces.push(m);
    }
    routSequence.play({
      status: gs.status,
      winner,
      pieces,
      onBeat: (beat) => { if (beat === 'B2') showPanel(); },
      onComplete: () => showPanel()
    });
  } else {
    showPanel();
  }
}

/**
 * 迷阵终局面板：只取 flipRuntime 的公开视图派生信息，不复用 9×10 GameState 的
 * winner / getResultText / captured；迷阵不记 MatchSession 战绩（其 recordGame 依赖 FEN）。
 */
function onFlipGameOver(info: FlipGameOverInfo): void {
  presentFlipGameOver(info, {
    setGameOver: v => { gameOver = v; },
    onNetGameOver: () => { netUndoAbortOnGameOver(); net.gameRecorded = true; net.lastScoreDigest = null; },
    netMode,
    getMatchSession: () => net.matchSession,
    computeScoreboard,
    redSeatOf,
    seatOwnerName,
    canNextGame: () => !!modeRegistry.active()?.canNextGame(),
    showGameOver: v => { lastGameOverInfo = v; hud.showGameOver(v); },
    refreshChatGate,
    syncControls
  });
}

/** 同步控件启用 / 状态显示 */
/**
 * 跨玩法共用设置同步（音效 / 环境 / 音量 / 人机与难度 / 视角 / 跟随相机 / 联机按钮）。
 * 🔴 必须与玩法分流解耦，绝不含玩法布尔早退：
 *    此前把共用设置同步塞进「陷棋早退」之前的象棋分支，导致陷棋态点任何设置按钮都只改真源、不刷按钮状态（L3 反馈根因）。
 */
function syncSharedControls(): void {
  if (!controls) return;
  controls.setNetState(netMode());
  controls.setAIState(aiEnabled, difficulty);
  controls.setSoundState(SFX.isEnabled());
  if (ambience) controls.setAmbientState(ambience.isEnabled());
  // 音量滑块初始同步（背景 / 棋子 / 语音，独立于主音量）+ 弹幕速度
  try { controls.setVolumeStates(SFX.getAmbientVolume(), SFX.getSFXVolume(), getSettings().voiceVol); } catch (e) { /* 忽略 */ }
  try { controls.setDanmakuSpeedState(getSettings().danmakuSpeed); } catch (e) { /* 忽略 */ }
  if (sceneSys) {
    controls.setFlipState(sceneSys.viewSide);
    controls.setTopViewState(sceneSys.isTopView);
  }
  if (followCam) controls.setFollowCamState(followCam.enabled);
}

/** 玩法专属控件同步：悔棋按钮可用性与文案、大师档可用性 */
function syncModeControls(): void {
  if (!controls) return;
  if (activeBehavior().syncControls()) return;
  if (aiEngine) controls.setMasterAvailable(aiEngine.mode !== 'sliced');
  // T-008：联机按钮不再一刀切禁用——可请求时放行，挂起且自己是请求方时变成「撤回请求」。
  const myUndoRequest = !!(net.undoPending && net.undoPending.requester === net.modeRole);
  const localUndo = !netMode() && gs.canUndo() && !animator.isBusy && !aiBusy && !gameOver;
  const canUndo = netMode()
    ? (net.undoPending ? myUndoRequest : canRequestUndo(gs, undoRequestCtx()).ok)
    : localUndo;
  controls.setUndoEnabled(canUndo);
  controls.setUndoLabel(myUndoRequest ? '撤回请求' : '悔棋');
}

/** 唯一总入口：先刷跨玩法共用设置，再刷玩法专属控件，任一玩法下设置按钮都不漏同步 */
function syncControls(): void {
  syncSharedControls();
  syncModeControls();
}

// ---------------------------------------------------------------------------
// M4 对局存档/恢复
// ---------------------------------------------------------------------------

/** 落子 / 悔棋 / AI 开关 / 难度变更后写入存档（localStorage 不可用时静默降级） */
function saveGame(): void {
  if (!gs) return;
  writeSave(buildSave(gs, { aiEnabled, difficulty }));
}

/** 对局结束 / 重开时清除存档 */
function clearGameSave(): void {
  clearSave();
}

/**
 * 启动读档恢复：fromFen(startFen) + 重放 moves（复用 gs.move(force=true)）+ 回填配置。
 * 重放后 toFen() === 存档 fen（当前局面快照）才视为完整恢复；
 * 不一致（坏档 / 版本漂移 / 历史缺失）降级为仅按 fen 恢复（保棋盘与行棋方，丢走子记录）。
 * @param {object} save normalizeSave 后的存档对象
 * @returns {{restored:boolean, full:boolean}}
 */
function restoreFromSave(save: SaveData): { restored: boolean, full: boolean } {
  let full = true;
  // 冗余字段校验：sideToMove 必须与当前局面 FEN 第 2 段一致
  const fenSide = save.fen.trim().split(/\s+/)[1] === 'b' ? 'b' : 'r';
  if (save.sideToMove !== fenSide) full = false;

  try {
    gs = GameState.fromFen(save.startFen);   // 从起始局面开始重放（不可用当前局面，否则双重落子）
  } catch (e) {
    return { restored: false, full: false };
  }

  if (full) {
    for (const mv of save.moves) {
      const res = gs.move(mv.from, mv.to, { force: true });
      if (!res.ok) { full = false; break; }   // 历史与起始局面不一致 → 降级
    }
  }

  if (full) {
    try { if (gs.toFen() !== save.fen) full = false; } catch (e) { full = false; }
  }

  if (!full) {
    // 降级：只按当前局面 fen 恢复（丢走子记录，保棋盘与行棋方）
    try { gs = GameState.fromFen(save.fen); } catch (e) { return { restored: false, full: false }; }
  }

  // T-009：aiEnabled / difficulty 不再以存档为真源（由 settings + 一次性迁移决定）。
  // buildSave 仍保留这两字段仅为 Schema v1 / 观战快照兼容，读档一律忽略。
  return { restored: true, full };
}

// ---------------------------------------------------------------------------
// 输入适配器（input.js 通过此对象回调，实现 Oil 交互）
// ---------------------------------------------------------------------------

/** 输入端口只判「方法是否存在」，绝不对返回值用 ??（null 是合法的棋盘外/空格结果） */
const activeInput = () => activeBehavior().input;

const inputGame: InputGameAdapter = {
  // 🔴 玩法返回 null 表示点击在棋盘外，必须原样返回；回退 9×10 fromWorld 会触发 flipIndex 越界崩溃
  fromWorld: (x: number, z: number): BoardCell | null => {
    const i = activeInput();
    return i?.fromWorld ? i.fromWorld(x, z) : fromWorld(x, z);
  },
  isLocked: (): boolean => {
    const i = activeInput();
    if (i?.isLocked) return i.isLocked();
    return reviewActive || animator.isBusy || aiBusy || gameOver
      || (netMode() && (net.queue.length > 0 || net.halted || net.undoPending !== null));
  },
  canControl: (side: string): boolean => {
    const i = activeInput();
    if (i?.canControl) return i.canControl(side);
    if (reviewActive || gameOver || aiBusy) return false;
    if (side !== gs.sideToMove) return false;
    if (netMode()) {
      if (net.halted || !net.ready || net.queue.length > 0 || net.undoPending) return false;
      return net.mySeat !== null && side === net.mySeat; // 观战恒不可落子
    }
    return !aiEnabled || side === humanSide;
  },
  pieceAt: (f: number, r: number): InputPiece | null => {
    const i = activeInput();
    return i?.pieceAt ? i.pieceAt(f, r) : gs.pieceAt(f, r);
  },
  legalMoves: (f: number, r: number): InputMove[] => {
    const i = activeInput();
    return i?.legalMoves ? i.legalMoves(f, r) : gs.getLegalMoves(f, r);
  },
  blockedPoints: (f: number, r: number): BoardCell[] => {
    const i = activeInput();
    return i?.blockedPoints ? i.blockedPoints(f, r) : gs.getBlockedPoints(f, r);
  },
  whyIllegal: (from: BoardCell, to: BoardCell): string | null => {
    const i = activeInput();
    return i?.whyIllegal ? i.whyIllegal(from, to) : gs.whyIllegal(from, to);
  },
  meshAt: (f: number, r: number): THREE.Object3D | null => {
    const i = activeInput();
    return i?.meshAt ? i.meshAt(f, r) : (pieceMeshes[f]?.[r] ?? null);
  },

  onSelect: (sel: InputSelection): void => {
    const i = activeInput();
    if (i?.onSelect) { i.onSelect(sel); return; }
    if (hoverMesh && hoverMesh === sel.mesh) { animator.unhover(hoverMesh); hoverMesh = null; }
    effects.highlightSelected(sel.mesh);          // 选中光环（Windex）
    effects.showMoveHints(sel.moves);             // 合法落点光圈 / 危险环
    effects.showBlockedHints(sel.blocked);        // 蹩马腿 / 塞象眼 灰叉
    if (followCam) {
      followCam.setTarget(sel.mesh, { fitRadius: followFitRadiusFor(sel) });
      if (sceneSys) sceneSys.viewAutoFit = false;
    }
    SFX.play('select', { piece: sel.type, faction: sel.side });
  },
  onDeselect: (): void => {
    const i = activeInput();
    if (i?.onDeselect) { i.onDeselect(); return; }
    effects.clearAllHints();
    if (hoverMesh) { animator.unhover(hoverMesh); hoverMesh = null; }
    if (followCam) {
      followCam.clearTarget();
      if (sceneSys) sceneSys.viewAutoFit = true;
    }
  },
  onMove: (from: BoardCell, to: BoardCell): void => {
    const i = activeInput();
    if (i?.onMove) { i.onMove(from, to); return; }
    applyMove(from, to);
  },
  /** 联机态点不可控棋子时给明确 toast（canControl 只是判定，不负责提示） */
  onNoop: (_cell: BoardCell, piece: InputPiece | null): void => {
    const i = activeInput();
    if (i?.onNoop) { i.onNoop(_cell, piece); return; }
    if (!netMode() || !piece || net.halted) return;
    if (net.undoPending) hud.showToast('悔棋请求处理中，暂不能落子', 'warn', 2.2);
    else if (net.mySeat === null) hud.showToast('观战模式下不可落子', 'warn', 2.2);
    else if (!net.ready) hud.showToast('联机尚未连接，暂不能落子', 'warn', 2.2);
    else if (piece.side !== gs.sideToMove) hud.showToast('现在不是你的回合', 'warn', 2.2);
  },
  onIllegal: (from: BoardCell, to: BoardCell, reason: string, mesh: THREE.Object3D | null): void => {
    const i = activeInput();
    if (i?.onIllegal) { i.onIllegal(from, to, reason, mesh); return; }
    if (mesh) animator.shakeMesh(mesh, 0.12, 0.3);
    SFX.play('illegal');
    hud.showToast(reason || '这步棋走不了', 'warn');
  },
  onHover: (mesh: THREE.Object3D | null): void => {
    const i = activeInput();
    if (i?.onHover) { i.onHover(mesh); return; }
    if (hoverMesh && hoverMesh !== mesh) { animator.unhover(hoverMesh); }
    const sel = input && input.getSelection();
    if (mesh && (!sel || sel.mesh !== mesh)) {
      animator.hover(mesh, 0.12, 0.14);
      hoverMesh = mesh;
    } else {
      hoverMesh = null;
    }
  }
};

// ---------------------------------------------------------------------------
// T-002 · P2P 联机接线（语义事件 → 唯一落子入口；本层不含 WebRTC 细节）
// ---------------------------------------------------------------------------

/** 座位名字也只从 MatchSession 的 hostName/guestName 取，不各存一份昵称。 */
function seatOwnerName(seat: Seat): string {
  const ms = net.matchSession;
  return seat === 'host' ? (ms?.hostName || '房主') : (ms?.guestName || '客人');
}

/**
 * T-004：状态文字前缀（局号 / 座位 / 身份）。连接状态词由 HUD 阶段表给出，
 * 这里不再拼信令 state —— 技术细节对用户不可见，也避免两处写法漂移。
 */
function netPhaseDetail(): string {
  const role = net.modeRole;
  if (!role) return '';
  const ms = net.matchSession;
  const seat = ms ? ms.mySeat(role) : (role === 'host' ? RED : role === 'guest' ? BLACK : null);
  const seatText = `${seatName(seat)}${role === 'spectator' ? ' · 观战只读'
    : ` · ${role === 'host' ? '创建者' : '加入者'}`}`;
  const spectatorText = role === 'host' && net.spectators.length
    ? ` · 观战 ${net.spectators.filter(s => s.ready).length} 席（建议 ${net.roomCapacity}）` : '';
  const gi = ms ? `第 ${ms.gameIndex} 局` : '';
  return [gi, seatText + spectatorText].filter(Boolean).join(' · ');
}

/** 唯一阶段刷新入口：所有握手迁移点只经这里，禁止只改 label/按钮/状态之一。 */
function netRefreshPhase(phase: NetPhase, code?: string | null, shareCode?: string | null): void {
  net.uiPhase = phase;
  if (hud) hud.setNetPhase(phase, { code, shareCode, detail: netPhaseDetail() });
}

/**
 * 观战握手中间态：这些阶段必须等用户贴码/确认，不能被 net.ready 收敛回 connected。
 * 房主是在对局「已连接」状态生成邀请码的，若不保护，走子/对端事件触发的
 * netStatusUpdate 会把贴码框刷没——正是「回执码没地方贴」的第二层根因。
 * spectator-answer-accepted 不在集合内：回执确认后 ICE 连上应正常进入 connected。
 */
const SPECTATOR_HANDSHAKE_PHASES: ReadonlySet<NetPhase> = new Set<NetPhase>([
  'host-await-join', 'host-join-answer-ready',
  'spectator-await-invite', 'spectator-join-ready'
]);

function netStatusUpdate(): void {
  if (!hud) return;
  const role = net.modeRole;
  if (!role) {
    netRefreshPhase('idle', '');
    hud.setNetSeats([]);
    hud.setNetReconnectAvailable(false);
    hud.setNetNextInfo('', false);
    if (controls) controls.setNetState(false);
    return;
  }
  // 连接性事件优先于显式阶段：net:connected / net:disconnected 一律收敛到 connected/disconnected。
  // 🔴 只有 net.ready（ICE 连通 + 主通道 open）才算 connected；session.state==='connected'
  //    在 acceptAnswer 时就已置位（SDP 交换完成 ≠ 直连成功），旧判据会提前显示「已连接」。
  let phase: NetPhase = net.uiPhase;
  const inSpecHandshake = SPECTATOR_HANDSHAKE_PHASES.has(net.uiPhase);
  if (net.halted) phase = 'failed';
  else if (net.disconnected) phase = 'disconnected';
  else if (!inSpecHandshake && net.ready) phase = 'connected';
  net.uiPhase = phase;
  hud.setNetPhase(phase, { detail: netPhaseDetail() });

  const ms = net.matchSession;
  const state = net.session ? net.session.state : 'idle';
  const seat = ms ? ms.mySeat(role) : (role === 'host' ? RED : role === 'guest' ? BLACK : null);
  const sb = ms ? ms.scoreboard() : null;
  // 胜场按座位颜色从权威记分板取；观战无席位，不显示胜场
  const winsOf = (color: string | null): number | undefined => {
    if (!ms || !sb || color == null) return undefined;
    const hostIsRed = ms.redSeat() === 'host';
    return ((color === RED) === hostIsRed ? sb.host : sb.guest).win;
  };
  const selfName = net.session ? net.session.nickname : (role === 'host' ? ms?.hostName : ms?.guestName) || '我';
  const seats: Array<{ name: string, seat: string, wins?: number }> = [
    { name: selfName, seat: role === 'spectator' ? '观战' : seatName(seat), wins: winsOf(seat) }
  ];
  if (ms) {
    const peerSeat: Seat = role === 'host' ? 'guest' : 'host';
    const peerName = role === 'host' ? ms.guestName : ms.hostName;
    if (peerName) seats.push({
      name: peerName, seat: seatName(seatColorOf(ms.redSeat(), peerSeat)),
      wins: winsOf(seatColorOf(ms.redSeat(), peerSeat))
    });
  }
  hud.setNetSeats(seats);
  hud.setNetReconnectAvailable(!!(net.disconnected || net.halted
    || (state !== 'idle' && state !== 'connected')));
  if (controls) controls.setNetState(true);
}

function seatName(seat: string | null): string {
  return seat === RED ? '红方' : seat === BLACK ? '黑方' : '观战';
}

/** 统一停局：错误 / 战绩分叉 / ICE 失败都走这里，绝不静默。 */
function netHalt(reason: string, code: SignalErrorCode = 'ICE_FAILED'): void {
  if (net.halted) return;
  netClearUndoPending();   // 停局 / 分叉时也必须解锁，杜绝挂起态残留
  flipRuntime?.cancelNegotiations();
  net.halted = true;
  net.ready = false;
  net.disconnected = false;
  net.pendingSnapshot = null;
  net.queue.length = 0;
  if (hud) hud.showToast(`联机已停局：${reason}`, 'error', 5, toUserError({ code, raw: reason }).tech);
  if (net.session && net.session.state !== 'failed') net.session.fail(code, reason);
  netStatusUpdate();
  syncControls();
}

/** 帧泵判据：与主循环共用 match.ts 的纯函数，杜绝两处条件漂移。 */
function netPumpGateOpen(): boolean {
  return shouldPumpNetQueue({
    netMode: netMode(),
    halted: net.halted,
    gameOver,
    reviewActive,
    queueLength: net.queue.length,
    busy: !!(combatDirector && combatDirector.isBusy) || aiBusy
  });
}

/** 防重入：done() 的 setTimeout 与帧泵可能同拍请求消费，一次只放行一条。 */
let netQueuePumping = false;

/**
 * 消费队首一步（每次恰好一条）：先判据后出队，真正落子后才 shift。
 * 未落子（仍在忙碌 / 中断态）保留队首，下一帧由 pumpNetQueueFrame 重试：
 * 不丢步、不重复落子，且不再依赖 done() 这一个触发点。
 */
function flushNetQueue(): void {
  if (netQueuePumping || !netPumpGateOpen()) return;
  const next = net.queue[0] as MovePayload | undefined;
  if (!next) return;
  netQueuePumping = true;
  try {
    if (applyMove(next.from, next.to, { fromRemote: true })) net.queue.shift();
  } catch (e) {
    console.warn('[MAIN:net] 走法队列消费异常，保留队首等待下一帧', e);
  } finally {
    netQueuePumping = false;
  }
}

/**
 * 主循环每帧兜底：任意一次入队最终都有消费路径。
 * 观战席没有落子席位（mySeat=null），这里只消费「远端来步」的展示重放，
 * 绝不会走 controller.localMove 产生本地走法。
 */
function pumpNetQueueFrame(): void {
  if (!netMode() || !net.controller) return;
  flushNetQueue();
}

/** 把一条线协议转发给全部观战席（观众只读：只有 host 侧调用）。 */
function netFanoutToSpectators(text: string): void {
  // G-17：扇出通道判据由 net/spectatorSync.ts 提供（host 限定 + 会话声明通道），门禁行为断言。
  // 面向 N 玩法：白名单通道经当前激活 ModeSession 的 fanoutSpectators 端口执行，零玩法硬编码。
  const active = modeRegistry.active();
  const plan = planSpectatorFanout(net.modeRole, active?.fanoutChannel ?? 'passthrough');
  if (plan === 'drop') return;
  if (plan === 'whitelist') { active?.fanoutSpectators?.(text); return; }
  for (const sp of net.spectators) if (sp.ready) sp.peer.send(text);
}

// ---------------------------------------------------------------------------
// T-IM：即时通讯（独立 qin-chat 通道，棋局协议保持封闭；T-28 胶水已外迁到 chatBridge.ts）
// ---------------------------------------------------------------------------

function chatGateCtx(): import('./net/chat.ts').ChatGateCtx { return chatBridge.chatGateCtx(); }
function flushChatWires(out: import('./im/chatSession.ts').ChatSessionOut): void { chatBridge.flushChatWires(out); }
function driveChatHandshake(): void { chatBridge.driveChatHandshake(); }
function fanoutChatToSpectators(m: import('./net/chat.ts').ChatMessage): void { chatBridge.fanoutChatToSpectators(m); }
function relaySpectatorMessage(m: import('./net/chat.ts').ChatMessage, fromSp: NetSpectator): void { chatBridge.relaySpectatorMessage(m, fromSp); }
function handleChatEvents(out: import('./im/chatSession.ts').ChatSessionOut): void { chatBridge.handleChatEvents(out); }
function chatLineFor(m: import('./net/chat.ts').ChatMessage): string { return chatBridge.chatLineFor(m); }
function onChatWire(text: string): void { chatBridge.onChatWire(text); }
function netSendChat(raw: string): void { chatBridge.netSendChat(raw); }
function netSendVoice(pcm: Uint8Array, durMs: number): void { chatBridge.netSendVoice(pcm, durMs); }
function netConfirmChatTrust(): void { chatBridge.netConfirmChatTrust(); }

// T-29：身份胶水已外迁到 identityBridge.ts；以下薄壳函数一行委托，调用点零改动
function identityGenerateMnemonic(): string { return identityBridge.generateMnemonic(); }
function identityInstall(keys: IdentityKeys): string { return identityBridge.install(keys); }
function identityRestore(mnemonic: string): string { return identityBridge.restore(mnemonic); }
function vaultStateSnapshot(): IdentityVaultState { return identityBridge.vaultStateSnapshot(); }
function identityRemember(pin: string, preferBiometric: boolean): Promise<{ kdf: VaultKdf; downgraded: boolean }> { return identityBridge.remember(pin, preferBiometric); }
function identityQuickUnlock(pin: string): Promise<string> { return identityBridge.quickUnlock(pin); }
function identityForget(): void { identityBridge.forget(); }

// —— 房间链接：点开 / 扫码自动入房 ——

/** 从当前地址栏解析 RoomLink：支持完整链接(#qin=<json>)与扫码紧凑码(#qin=Q1<...>)。 */
function currentRoomLink(): RoomLink | null {
  if (typeof window === 'undefined') return null;
  return parseHashRoomLink(window.location.hash || '');
}

/**
 * 点开房间链接 / 扫码后自动进入对应角色。
 * 🔴 身份不是连接前置：无身份也能进房看棋/走棋，身份异步旁路（聊天需设身份）。
 * link.role 是「生成者期望接收方扮演的角色」：guest=对战、spectator=观战。
 */
function saveResumeRecord(role: RoomLinkRole): void {
  try {
    if (!net.roomId || !net.roomSecret) return;
    const rid = net.roomId;
    // S5：sessionStorage 只存坐标（无 sec）；sec 交由不可导出 CryptoKey 包裹进 IndexedDB 保险箱
    const rec = createResumeRecord({
      rid, g: net.matchSession?.gameIndex ?? 1,
      role, sig: net.signalUrl, mode: flipRuntime?.requestedMode,
      nick: net.session?.nickname, now: Date.now()
    });
    sessionStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(rec));
    void wrapSignalSecret(rid, net.roomSecret);
  } catch (e) { /* 隐私模式或存储禁用时静默降级，不影响联机 */ }
}

function clearResumeRecord(): void {
  try { sessionStorage.removeItem(RESUME_STORAGE_KEY); sessionStorage.removeItem(LEGACY_RESUME_STORAGE_KEY); } catch (e) { /* 忽略 */ }
  const rid = net.roomId;
  if (rid) void deleteSignalSecret(rid);
}

function enterFromRoomLink(link: RoomLink, restoredRole?: RoomLinkRole): void {
  const plan = restoredRole
    ? {
        kind: 'enter' as const, role: restoredRole,
        toastText: `已恢复${restoredRole === 'host' ? '房主' : restoredRole === 'guest' ? '对战' : '观战'}会话`,
        toastKind: 'info' as const, life: 4,
        startSignal: !!link.sig, joinReady: !link.sig && restoredRole === 'spectator'
      }
    : planRoomLinkEntry(link, net.modeRole);
  if (plan.kind === 'reject-busy') {
    hud.showToast(plan.toastText, 'warn', plan.life);
    return;
  }
  const role = plan.role;
  net.roomLinkIsLegacy = link.v === 1;
  netBegin(role);
  // 把链接里的房间号 / 局号 / 信令地址接入当前会话，供码校验与后续信令层使用。
  net.roomId = link.rid;
  if (net.session) { net.session.roomId = link.rid; net.session.gameIndex = link.g; }
  setNetRoomSecret(link.sec);                 // 会话临时密钥（信令帧加密用）
  // R-14：链接里的 sig 仅在白名单节点内才作为建连目标（自定义 wss 一律忽略，退回手动换码）
  net.signalUrl = isAllowedSignalUrl(link.sig) ? link.sig : null;
  // 🔴 无条件应用房间级玩法契约（缺省象棋）：房主象棋 + 房客陷棋时也必须把房客切回象棋（L3 反馈）
  flipRuntime?.applyRoomMode(link.mode);
  saveResumeRecord(role);
  if (link.nick) hud.setNetNickname(link.nick);
  hud.showToast(plan.toastText, plan.toastKind, plan.life);
  // 有信令地址 → 启动公共信令，SDP 码自动送达，无需手动复制。
  if (plan.startSignal) {
    // 🔴 信令模式全程不弹「待输入对局码」空浮层：握手由帧自动完成。
    // netBegin 默认落到 guest-await-input/spectator-await-invite，这里立即纠正。
    netRefreshPhase('signal-connecting', '', '');
    hud.setQuickRoom({ visible: false });
    startSignalTransport(role);
  } else if (plan.joinReady) {
    // 离线观战链接：链接已带房间号，观众可直接生成「加入请求」发给房主（无需再要邀请码）。
    // 生成请求要等 ICE 收集（最长约 8s）：先切到 spectator-join-ready（贴回执框），
    // 避免这 8s 里停在「等待粘贴房间邀请码」的误导界面。
    netRefreshPhase('spectator-join-ready', '', '');
    void netSpectatorJoinRequest();
  }
  // 消费 hash，避免刷新后重复自动入房
  try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch (e) { /* 静默 */ }
}

/** 断线重连中的防重入闸：重复 HELLO / 多次点击只发起一轮重握手。 */
let netReconnecting = false;
/** T-05：自动重连计数（连通成功 / 离开联机清零；耗尽只提示一次） */
let autoReconnectAttempts = 0;
let autoReconnectExhaustedNotified = false;
let netLivenessDetach: (() => void) | null = null;

/**
 * 观众加入请求（有信令 → 自动发布给房主；无信令 → 生成手动加入请求码并落 spectator-join-ready）。
 * 观战链接与观众重连共用此入口，避免两处各写一套码流程。
 */
async function netSpectatorJoinRequest(): Promise<void> {
  if (!net.peer || !net.session || net.halted) return;
  try {
    const join = await net.peer.createJoinOfferCode();
    if (net.signalTransport) {
      net.publishedOfferCode = join;             // 同码只投一次；重连会生成新 join 码
      net.signalTransport.publish(join);
      netRefreshPhase('signal-connecting', '', '');
      hud.showToast('观战请求已自动发出，等待房主接入…', 'info', 3.5);
    } else {
      netRefreshPhase('spectator-join-ready', '', join);
      hud.showToast('观战请求已生成，发给房主；收到回执后贴回浮层即可观战', 'info', 4.5);
    }
  } catch (e) { onNetError(e, '生成观战请求失败'); }
}

/**
 * 扫码成功回调：把识别出的文本还原为 RoomLink 并接入联机流程。
 * - 尚未选角色（idle）：等价「点开房间链接」，直接进入 guest/spectator 自动握手；
 * - 已经点了「加入对局 / 观战」但尚未连接：把房间坐标接到当前会话再走信令（免退出重来）；
 * - 已连接 / 角色不符：提示先离开。
 */
function netHandleScannedText(text: string): void {
  const link = parseRoomQrText(text);
  const route = planScannedTextRoute(text, net.modeRole, link);
  if (route.kind === 'invalid' || route.kind === 'reject-busy') {
    hud.showToast(route.toastText, 'warn', route.life);
    return;
  }
  if (route.kind === 'enter-room') { enterFromRoomLink(route.link); return; }
  if (attachRoomLinkToCurrent(route.link, route.target)) return;
  const busy = scanAttachReject();
  hud.showToast(busy.toastText, 'warn', busy.life);
}

/** 把扫到的房间坐标接到「已选角但未连接」的当前会话；不可接入返回 false。 */
function attachRoomLinkToCurrent(link: RoomLink, target: 'guest' | 'spectator'): boolean {
  const plan = planAttachRoomLink({
    modeRole: net.modeRole, target, ready: net.ready,
    hasSignalTransport: !!net.signalTransport, halted: net.halted, linkSig: link.sig
  });
  if (plan === 'reject') return false;
  if (plan === 'manual-code-hint') {
    hud.showToast('该二维码是离线房间链接（无公共信令），仍需对方发对局码手动加入', 'warn', 4);
    return true;
  }
  net.roomLinkIsLegacy = link.v === 1;
  net.roomId = link.rid;
  if (net.session) { net.session.roomId = link.rid; net.session.gameIndex = link.g; }
  setNetRoomSecret(link.sec);
  net.signalUrl = isAllowedSignalUrl(link.sig) ? link.sig : null;   // R-14 白名单约束
  netRefreshPhase('signal-connecting', '', '');
  startSignalTransport(target);
  hud.showToast('已扫码识别房间，正在自动连接…', 'info', 3);
  return true;
}

/**
 * 启动公共信令：以链接提供的 sig 为首选 broker，按房间号派生 topic 订阅。
 * 收到的加密帧经 onAutoSignal 自动推进握手（host/guest 对战链路；观战仍需手动三步）。
 */
function startSignalTransport(role: RoomLinkRole): void {
  if (!net.roomId || !net.roomSecret || !net.signalUrl || net.signalTransport) return;
  const preferred = net.signalUrl;
  // 回退列表用完整候选目录（含无短码节点）；preferred 打头，探测择优结果已写入 signalUrl。
  const brokers = [preferred, ...DEFAULT_BROKERS.filter(u => u !== preferred)];
  net.signalTransport = new MqttSignalTransport(
    net.roomId, net.roomSecret, role,
    {
      onFrame: (code) => void onAutoSignal(code),
      onDebug: (msg) => console.info(`[NET:sig] ${msg}`),
      onControl: (kind) => {
        // 客人上线后请求 offer：房主已出码则重发；若房主自己正处于断线/停局，则自动重走握手
        // （客先点「重连」、房后到的场景：只重发旧 offer 会让房主无法 acceptAnswer）。
        // 🔴 不用 retain：retained 旧帧会在重连/重订阅瞬间回放，把 idle 状态机打崩。
        // 可靠性由 hello 请求-应答保证（客人每次订阅都会发 hello）。
        const hostBroken = isHostBroken({
          halted: net.halted, disconnected: net.disconnected,
          sessionState: net.session?.state, ready: net.ready
        });
        const action = planHostOnHello({
          kind, helloKind: SIG_CTRL_HELLO, role, hostBroken, netReconnecting,
          publishedOfferCode: net.publishedOfferCode
        });
        if (action === 'ignore') return;
        if (action === 'reconnect') { void netReconnect(); return; }
        if (net.publishedOfferCode && net.signalTransport) net.signalTransport.publish(net.publishedOfferCode);
      },
      onStatus: (status) => {
        if (status === 'connected' || status === 'fallback') {
          // 🔴 实测真源：把真正连上的 broker 回写菜单，覆盖「快检未响应」预估，
          // 让下拉显示与下面的「已连接」toast 以同一事实说话，杜绝相悖提示。
          const live = resolveLiveBroker(net.signalTransport?.activeBroker, net.signalUrl);
          net.signalLiveBroker = live;
          // 🔴 根治「选 A 连 B」：房主把实测连上的节点写回 signalUrl，并重生成二维码/链接。
          // 二维码在建房瞬间就可能已按手选/探测节点生成；一旦 transport 回退到别的节点，
          // 旧链接 sig 指向房主并不在的节点，客人连过去必然错配、永远收不到帧。
          // 实测连上后统一真源：链接 sig == 房主实际所在 broker，再发出的码一定可用。
          if (role === 'host' && live && live !== net.signalUrl) {
            net.signalUrl = live;
            saveResumeRecord(role);   // 实测 broker 回写后同步刷新恢复凭据，避免刷新后连旧节点
            console.info(`[NET:signal] 实测节点与选定节点不同，链接 sig 更新为：${live}`);
            if (net.roomId && net.roomSecret) showQuickRoomPanel(net.roomShareRole, true); // 按实测节点重出二维码/链接
          }
          console.info(`[NET:signal] 实测连接节点：${live}${status === 'fallback' ? '（自动切换备用节点）' : ''}`);
          paintBrokerMenu();
          // 🔴 客人订阅成功后主动报到了 broker —— 房主若早发了 offer，收此请求会重发。
          // 不依赖 broker retained（实测公共 EMQX 的 QoS0 retained 不回放给晚订阅者）。
          if (role === 'guest') net.signalTransport?.publish(SIG_CTRL_HELLO);
          // 观战链接：订阅成功后自动发「加入请求」，房主自动回执，无需任何手动换码。
          if (shouldSpectatorAutoJoin({
            role, publishedOfferCode: net.publishedOfferCode, hasPeer: !!net.peer,
            sessionState: net.session?.state, roomId: net.roomId
          })) {
            void netSpectatorJoinRequest();
          }
          // 房主晚上线（客人可能已先发 hello 但当时无人订阅）：连上即主动重发一次 offer。
          if (role === 'host' && net.publishedOfferCode) net.signalTransport?.publish(net.publishedOfferCode);
        }
        if (status === 'connected') hud.showToast('公共信令已连接，等待对方加入', 'success', 3);
        else if (status === 'fallback') hud.showToast('首选信令未响应，已自动切换备用节点；房间链接已同步更新', 'warn', 4);
        else if (status === 'failed') {
          net.signalLiveBroker = null;   // 实测失败：清掉在线标记
          // B-N1 降级：信令不可用转手动贴码时，对端（无链接）没有 roomSecret → 放松 roomMac 强制（带了仍校验）
          net.session?.setRoomMacRequired(false);
          paintBrokerMenu();
          // 全部 broker 失败：退出 signal-connecting（modalVisible=false），
          // 回退到对应角色的手动贴码阶段，浮层重新可用，不把用户锁死在空等待态。
          const fallback: NetPhase = role === 'host' ? HOST_AFTER_OFFER_PHASE
            : role === 'spectator' ? 'spectator-await-invite' : 'guest-await-input';
          netRefreshPhase(fallback, '', net.publishedOfferCode ?? '');
          hud.showToast('公共信令不可用，已切换手动换码：在浮层内贴对方的码', 'warn', 5);
        }
      }
    },
    wsSocketFactory,
    brokers,
    // S5/sec v3：局级 epoch 派生（rid+g → 新 topic/key）；旧 v1 链接走 legacy 兼容模式
    net.roomLinkIsLegacy ? undefined : { gameIndex: net.matchSession?.gameIndex ?? 1 }
  );
  net.signalTransport.start();
}

/** 公共信令自动搬运：把收到的信令码喂进现有握手流程，等价于用户手动贴码。 */
async function onAutoSignal(code: string): Promise<void> {
  if (!net.peer || net.halted) return;
  const role = net.modeRole;
  try {
    const msg = decodeSignalMessage(code);
    console.info(`[NET:sig] 收到帧 kind=${msg?.kind ?? '?'} sid=${msg?.sessionId ?? '?'} g=${msg?.gameIndex ?? '?'} room=${msg?.roomId ?? '-'}（本机 ${net.session?.state ?? 'idle'} · sid=${net.session?.sessionId ?? '-'} · g=${net.matchSession?.gameIndex ?? '-'}）`);

    // 🔴 状态门禁 + 分类配对校验：公共 broker 上的残留旧帧、重连残留、重复投递
    // 会把「过期帧」送进这里。若不看状态就 acceptAnswerCode，状态机在 idle 收到
    // answer 会抛 IllegalTransitionError（曾导致快速房间建连失败）。
    // 纯函数集中规则：host 的 answer 严格配对 sid/g；guest 的 offer 在 idle 直接受理
    // 并继承帧内 sid/g；join/join-answer 按房间号配对。
    const allowed = shouldHandleAutoFrame(
      msg, role ?? 'guest',
      net.session?.state ?? 'idle',
      net.session?.sessionId ?? '',
      net.matchSession?.gameIndex ?? 1,
      net.roomId
    );
    if (!allowed) {
      console.info(`[NET:sig] 帧被状态门禁丢弃（kind=${msg.kind} · 本机 ${net.session?.state ?? 'idle'} · sid=${net.session?.sessionId ?? '-'} · g=${net.matchSession?.gameIndex ?? '-'} · room=${net.roomId ?? '-'}）`);
      return;
    }

    if (role === 'guest' && msg.kind === 'offer') {
      const m = msg.ext?.mode;
      flipRuntime?.applyRoomMode(typeof m === 'string' ? (m as GameModeId) : undefined);   // 自动信令同口径同步房主玩法
      await net.peer.acceptOfferCode(code);
      const answer = await net.peer.createAnswerCode();
      // 不用 retain：房主持续订阅，answer 直发即可；retained 旧 answer 会污染后续会话。
      net.signalTransport?.publish(answer);  // 自动回执，无需手动贴回
      // 信令模式不弹「把这段发给对方」浮层——answer 已自动投递，用户无需操作。
      netRefreshPhase('signal-connecting', '', '');
      hud.showToast('已自动回应房主，正在建立连接…', 'info', 3);
    } else if (role === 'host' && msg.kind === 'answer') {
      await net.peer.acceptAnswerCode(code);
      // SDP 已确认 ≠ 直连成功：保持「正在建立直连」，由 onNetIce('connected') 收敛为 connected。
      netRefreshPhase('connecting');
      netStatusUpdate();
      hud.showToast('对方已加入，正在建立直连…', 'info', 3);
    } else if (role === 'spectator' && msg.kind === 'join-answer') {
      await netAcceptJoinAnswer(code);
    } else if (role === 'host' && msg.kind === 'join') {
      // 观众加入请求：走房主回执生成逻辑（复用 netAcceptJoin 的码，但来源是帧不来自输入框）
      await netAutoAcceptSpectator(code);
    } else {
      return; // 非本角色关心的帧，忽略
    }
  } catch (e) {
    console.warn('[signal] 自动握手帧处理失败', e);
  }
}

/** 房主自动接入一位观众（信令版）：与 netAcceptJoin 同构，但码来自帧而非输入框。 */
async function netAutoAcceptSpectator(code: string): Promise<void> {
  const ms = net.matchSession;
  if (!ms || !net.controller || !net.roomId || net.halted) return;
  const msg = decodeSignalMessage(code);
  if (!shouldAutoAcceptSpectatorJoin(msg, net.roomId, net.halted)) return;
  const old = net.spectators.find(s => s.id === msg.sessionId);
  if (old) dropSpectatorLink(old);
  const session = new SignalingSession({
    role: 'host', gameIndex: msg.gameIndex, roomId: net.roomId,
    nickname: net.session?.nickname || ms.hostName,
    sessionId: msg.sessionId, uid: im.identity?.uid,
    roomSecret: net.roomSecret, roomMacRequired: false, signer: getSignalSigner(), requireSignature: !net.roomLinkIsLegacy
  });
  const specChat = im.createSpectatorSession({ nick: net.session?.nickname || ms.hostName, gameIndex: msg.gameIndex });
  const link: NetSpectator = {
    id: msg.sessionId, session, peer: null as unknown as NetPeer, ready: false,
    uid: msg.uid ?? null, uidShort: msg.uidShort ?? null, chatSession: specChat
  };
  const peer = new NetPeer(session, {
    onMessage: () => { hud.showToast('观战席只读，已忽略上行消息', 'warn', 2); },
    onChatMessage: (text) => {
      const out = specChat.onWire(text, chatGateCtx());
      for (const m of out.messages) relaySpectatorMessage(m, link);
      for (const w of out.wires) peer.sendChat(w);
    },
    onChatOpen: () => { const out = specChat.kick(); for (const w of out.wires) peer.sendChat(w); },
    // 🔴 与手动接入（netAcceptJoin）保持同一语义：连通才算 ready、推快照、失败回收席位。
    // 旧实现直接挂 onNetIce：会把观战席的 connected 当成本人对局通道连通，且从不置 ready/推快照。
    onIce: (kind) => {
      if (kind === 'connected') {
        try { if (session.state === 'joinAnswerReady') session.markConnected(); } catch (e) { /* 幂等 */ }
        link.ready = true;
        peer.send(encodeMatchWire({ t: 'session', s: ms.buildSnapshot(gs), from: 'host' }));
        hud.showToast(`一位观众已加入（当前 ${net.spectators.filter(s => s.ready).length} 席，只读）`, 'success', 3);
      } else if (net.modeRole === 'host' && dropSpectatorLink(link)) {
        hud.showToast('观众连接失败，席位已回收，可重新分享观战链接', 'warn', 4);
      }
    }
  }, 'qin-spectator', true);
  link.peer = peer;
  net.spectators.push(link);
  // 🔴 只订阅本席位错误；绝不再走主对局那套 wireNetSession 绑定 —— 那会给共享
  // controller.bus 叠加一条 net:move 监听，每自动接入一位观众本地走法就重复发一份。
  wireSpectatorSession(link);
  await peer.acceptJoinOfferCode(code);
  const answer = await peer.createJoinAnswerCode();
  net.signalTransport?.publish(answer);
  hud.showToast('一位观众已自动加入观战（等待直连…）', 'info', 3);
}

/** 刷新聊天输入禁用态（拼接门禁原因 + 身份/信任前置），并同步终局内嵌聊天条。 */
function refreshChatGate(): void {
  const gate = chatGateCtx();
  const role = net.modeRole || 'spectator';
  let enabled = canChat(role, gate);
  let reason = chatDisabledReason(role, gate);
  if (enabled && !im.identity) { enabled = false; reason = '请先设置身份（生成或恢复恢复码）'; }
  // SAS 核验为可选，不再作为发言门槛（旧逻辑在此处常驻"请核对安全码"造成死锁）。
  // 会话密钥尚未建立时给准确状态，而不是让用户去找一个可能还没出现的安全码。
  if (enabled && im.chatSession && !im.chatSession.isReady) {
    enabled = false; reason = '加密会话建立中…';
  }
  // 语音按钮按角色开关：观战席仅支持文字；其余与发言门禁同源。
  hud.setVoiceAllowed(role !== 'spectator');
  hud.setChatEnabled(enabled, reason);
  // 屏上快捷发言条：仅在「联机且当前可发言」时出现（极简：禁用态不挂一条灰条占屏）。
  hud.setQuickSayVisible(netMode() && enabled, enabled, reason);
  // 观战席的局间发言窗口落在终局面板里：面板打开且可发言时显示内嵌聊天条。
  const gameOverVisible = !!(hud.gameOver && hud.gameOver.classList.contains('is-visible'));
  hud.showGameoverChat(gameOverVisible && role === 'spectator', reason || (enabled ? '可发言' : ''));
}

/** 把本局 host/guest 的绝对阵营色同步给 HUD（红黑按 gameIndex 轮换）。 */
function syncChatSeats(): void {
  const ms = net.matchSession;
  if (!ms) return;
  // ms.mySeat() 返回 'r'/'b'，而 CSS 语义类是 seat-red/seat-black；直接由 redSeat 映射到 CSS 值域，
  // 避免把 'r'/'b' 强转成 'red'/'black' 导致 CSS 失配、红黑标签全灰。
  const red = ms.redSeat();
  hud.setChatSeats({ host: red === 'host' ? 'red' : 'black', guest: red === 'guest' ? 'red' : 'black' });
}

/** 收到走法信封：MatchController 权威预校验 → 唯一落子入口（不在这里落子）。 */
function handleMoveWire(m: MovePayload, h: string): void {
  if (!net.controller || net.halted) return;
  try { net.controller.receiveMove(m, h); }
  catch (e) {
    const msg = (e as Error)?.message || '走法校验失败';
    if (!net.halted) netHalt(msg);
  }
}

/**
 * A-N1：观战端应用快照 —— 快照里新追加的战绩记录不直接记账，挂为候选；
 * 只有 host/guest 双方 score 一致（见 handleSpectatorScore）后才由账本提交。
 */
function applySpectatorSnapshot(s: SessionSnapshot): boolean {
  const ms = net.matchSession;
  if (!ms) return false;
  const res = spectatorLedger.proposeSnapshot(ms.records, s.records);
  if (res.action === 'halt') { netHalt(`观战战绩对账失败：${res.reason}`, 'DIVERGENCE'); return false; }
  if (res.action === 'commit') ms.commitConfirmedRecords(res.records);
  try {
    // 局号/执红/昵称照常采用；records 只保留已确认部分（未确认局留在账本候选里）
    ms.adoptSnapshot({ ...s, records: ms.records.slice() });
  } catch (e) {
    netHalt(`观战快照校验失败：${(e as Error).message || '快照战绩对账失败'}`, 'DIVERGENCE');
    return false;
  }
  return true;
}

/** A-N1：host 收到校验通过的 guest score 后转发给观众，供观战端做双端一致判定（非 host 不扇出） */
function fanoutGuestScoreToSpectators(text: string): void {
  if (net.modeRole !== 'host') return;
  netFanoutToSpectators(text);
}

/** A-N1：观战端收到一帧 score —— 双端一致且与候选战绩相符才记账；分叉/不符停局 */
function handleSpectatorScore(gameIndex: number, from: 'host' | 'guest', digest: string): void {
  const ms = net.matchSession;
  if (!ms) return;
  const res = spectatorLedger.observeScore(gameIndex, from, digest, ms.records);
  if (res.action === 'halt') { netHalt(`观战战绩对账失败：${res.reason}`, 'DIVERGENCE'); return; }
  if (res.action === 'commit') ms.commitConfirmedRecords(res.records);
}

/** 把收到的全量会话快照回写唯一真源并复原局面；失败一律停局。 */
function applySnapshotWire(raw: unknown): boolean {
  const ms = net.matchSession;
  if (!ms || !net.controller) return false;
  exitReviewIfActive();
  netClearUndoPending();   // 棋盘将被换掉，旧基准立即失效
  const r = ms.restoreSnapshot(raw);
  const s = normalizeSnapshot(raw);
  if (!r.ok || !s) {
    netHalt(`会话复原失败：${r.errors.join('；') || '快照非法'}`, 'DIVERGENCE');
    return false;
  }
  if (net.modeRole === 'spectator') {
    if (!applySpectatorSnapshot(s)) return false;   // A-N1：观战端双端 score 一致才记账
  } else {
    try {
      ms.adoptSnapshot(s);      // 回写同一个 MatchSession 实例，不 new 第二份 gameIndex
    } catch (e) {
      netHalt(`会话复原失败：${(e as Error).message || '快照战绩对账失败'}`, 'DIVERGENCE');
      return false;
    }
  }
  gs = r.gs!;
  net.controller.replaceGame(gs);
  renderGs = gs;
  // mySeat 与弹幕阵营色均由 matchSession 实时派生，不另存缓存
  net.gameRecorded = ms.records.some(rec => rec.gameIndex === ms.gameIndex);
  gameOver = gs.isGameOver();
  net.queue.length = 0;
  if (routSequence && (routSequence.active || routSequence.hold)) routSequence.abort();
  effects.clearAll();
  input.reset();
  rebuildPieces();
  if (!gameOver) hud.hideGameOver();
  hud.syncAll(gs, {});
  updateCheckRing();
  syncControls();
  netStatusUpdate();
  hud.showToast(`第 ${ms.gameIndex} 局局面已复原：${seatOwnerName(ms.redSeat())}执红`, 'success', 3.2);
  return true;
}

/** 终局双方交换计数摘要；不一致即「战绩分叉」停局，绝不取一方为准。 */
function netExchangeScore(): void { matchWireBridge.exchangeScore(); }

// ---------------------------------------------------------------------------
// T-008 · 联机悔棋共识：pending 唯一真源 + baseLen 基准 + 观战跟随
// ---------------------------------------------------------------------------

/** 请求判据的全部入参都取自 net / gs / 演出状态，纯函数不持有状态。 */
function undoRequestCtx(): UndoRequestCtx {
  return {
    netMode: netMode(),
    role: net.modeRole || 'spectator',
    mySide: net.mySeat,
    pending: net.undoPending,
    halted: net.halted,
    gameOver,
    gameRecorded: net.gameRecorded,
    reviewActive,
    busy: !!animator?.isBusy || !!(combatDirector && combatDirector.isBusy) || aiBusy,
    ready: net.ready
  };
}

/** 悔棋帧只发基准+步数，不携带任何棋盘；观众收到的同一份文本由房主转发。 */
function undoSend(t: UndoWire['t'], baseLen: number, steps: number, reason?: string): boolean {
  return matchWireBridge.sendUndo(t, baseLen, steps, reason);
}

/** 请求方判定只读 pending 真源，不另设 flag。 */
function selfIsRequester(p: UndoPending): boolean {
  return isSelfUndoRequester(p, net.modeRole);
}

/** 断连即撤回全部挂起协商（悔棋 + 玩法切换），防止“对方永远不答”导致浮层卡死与锁盘。 */
function netUndoAbortOnDisconnect(): void {
  const p = net.undoPending;
  const decision = planAbortOnDisconnect({
    pending: p,
    hasFlipNeg: !!(flipRuntime?.hasPendingNegotiation?.() || flipRuntime?.hasVisibleNegotiateUI?.()),
    peerOpen: !!net.peer?.isOpen,
    halted: net.halted,
    modeRole: net.modeRole
  });
  if (!decision.shouldAct) return;
  if (decision.sendCancel && p) undoSend('undo-cancel', p.baseLen, p.steps, '连接已断开');
  if (decision.clearPending) netClearUndoPending();
  if (decision.cancelFlipNeg) flipRuntime?.cancelNegotiations();
  if (decision.toast) hud.showToast(decision.toast.text, decision.toast.kind, decision.toast.duration);
}

/** 终局兜底：能发就补发撤回，随后一律清 pending 解锁。 */
function netUndoAbortOnGameOver(): void {
  const p = net.undoPending;
  const decision = planAbortOnGameOver({
    pending: p,
    peerOpen: !!net.peer?.isOpen,
    halted: net.halted,
    modeRole: net.modeRole
  });
  if (!decision.clearPending) return;
  if (decision.sendCancel && p) undoSend('undo-cancel', p.baseLen, p.steps, '对局已结束');
  netClearUndoPending();
}

/** 按钮 / 快捷键统一入口：请求 → 挂起锁盘；再点 → 撤回。 */
function netRequestUndo(): void {
  const decision = planUndoRequest({
    modeRole: net.modeRole,
    hasMatchSession: !!net.matchSession,
    hasController: !!net.controller,
    hasHud: !!hud,
    pending: net.undoPending,
    peerOpen: !!net.peer?.isOpen,
    ready: net.ready,
    halted: net.halted,
    disconnected: net.disconnected,
    hasFlipNegotiation: !!flipRuntime?.hasPendingNegotiation(),
    canRequestGate: canRequestUndo(gs, undoRequestCtx()),
    baseLen: gs.history.length
  });
  switch (decision.kind) {
    case 'noop': return;
    case 'toast':
      hud.showToast(decision.toast.text, decision.toast.kind, decision.toast.duration);
      return;
    case 'cancel':
      netClearUndoPending();
      if (undoSend('undo-cancel', decision.baseLen, decision.steps)) {
        hud.showToast(decision.toast.text, decision.toast.kind, decision.toast.duration);
      }
      return;
    case 'request':
      net.undoPending = { requester: decision.requester, baseLen: decision.baseLen, steps: decision.steps };
      armUndoTimer();
      if (!undoSend('undo-req', decision.baseLen, decision.steps)) { netClearUndoPending(); return; }
      hud.showToast(decision.toast.text, decision.toast.kind, decision.toast.duration);
      syncControls();
      return;
  }
}

/** 解锁的唯一入口：清定时器 + 清 pending + 收起浮层 + 同步按钮。 */
function netClearUndoPending(): void {
  if (net.undoTimer !== null) { clearTimeout(net.undoTimer); net.undoTimer = null; }
  if (net.undoWaitInterval !== null) { clearInterval(net.undoWaitInterval); net.undoWaitInterval = null; }
  net.undoPending = null;
  if (hud) { hud.hideUndoRequest(); hud.hideUndoWait(); }
  syncControls();
}

/** 无应答兜底：避免对端标签关闭 / 切后台后双方永久锁盘，到时自动撤回 / 解锁。 */
function armUndoTimer(): void {
  if (net.undoTimer !== null) clearTimeout(net.undoTimer);
  if (net.undoWaitInterval !== null) clearInterval(net.undoWaitInterval);
  const p = net.undoPending;
  if (p && hud) {
    const requester = selfIsRequester(p);
    const deadline = Date.now() + UNDO_REPLY_TIMEOUT_MS;
    hud.showUndoWait({
      requester,
      requesterName: seatOwnerName(p.requester),
      steps: p.steps,
      totalMs: UNDO_REPLY_TIMEOUT_MS,
      onCancel: () => netRequestUndo()
    });
    net.undoWaitInterval = setInterval(() => {
      hud?.updateUndoWait(Math.max(0, deadline - Date.now()));
    }, 1000);
  }
  net.undoTimer = setTimeout(() => {
    net.undoTimer = null;
    const p = net.undoPending;
    const decision = planUndoTimerFiring({ pending: p, modeRole: net.modeRole, halted: net.halted });
    if (!p) return;
    if (decision.sendCancel) undoSend('undo-cancel', p.baseLen, p.steps, '对方未应答');
    netClearUndoPending();
    if (decision.toast) hud?.showToast(decision.toast.text, decision.toast.kind, decision.toast.duration);
  }, UNDO_REPLY_TIMEOUT_MS);
}

/** 双方（含观众）共同的回退落盘：先清残留来步，再退 steps 步，再双源 FEN 校验。 */
function netCompleteUndo(baseLen: number, steps: number): void {
  if (!net.matchSession || !net.controller || net.halted) return;
  if (!verifyUndoBasis(gs, baseLen)) {
    netHalt('回退基准不一致', 'DIVERGENCE');
    return;
  }
  if (!Number.isInteger(steps) || steps < 1 || steps > baseLen) {
    netHalt('回退步数非法', 'DIVERGENCE');
    return;
  }
  net.queue.length = 0;   // 回退前清空，防残留远端来步在退步后重放
  const r = applyAgreedUndo(gs, steps, baseLen);
  if (!r.ok) {
    netHalt(`局面分叉：${r.error || '回退校验失败'}`, 'DIVERGENCE');
    return;
  }
  netClearUndoPending();
  exitReviewIfActive();
  gameOver = false;
  effects.clearAll();
  input.reset();
  if (hoverMesh) { animator.unhover(hoverMesh); hoverMesh = null; }
  if (followCam) { followCam.clearTarget(); if (sceneSys) sceneSys.viewAutoFit = true; }
  rebuildPieces();
  hud.syncAll(gs, {});
  updateCheckRing();
  SFX.play('undo');
  syncControls();
  hud.showToast(`已退回 ${steps} 步`, 'success', 2.6);
}

/** 四个悔棋帧的分派：状态机在 net/xiangqiUndoWire（A9/G3 外迁），此处仅装配同一真源依赖。 */
const handleUndoWire = createXiangqiUndoWireHandler({
  activeModeId: () => activeModeId(),
  gameIndex: () => net.matchSession?.gameIndex ?? null,
  isHalted: () => net.halted,
  modeRole: () => net.modeRole,
  undoPending: () => net.undoPending,
  setUndoPending: (p) => { net.undoPending = p; },
  clearUndoPending: () => netClearUndoPending(),
  spectatorUndo: () => (net.spectatorUndo as { from: 'host' | 'guest'; baseLen: number; steps: number } | null),
  setSpectatorUndo: (w) => { net.spectatorUndo = w; },
  verifyBasis: (baseLen) => verifyUndoBasis(gs, baseLen),
  canApprove: (steps) => canApproveUndo(gs, steps, undoRequestCtx()),
  moveNumber: () => gs.moveNumber,
  showToast: (text, kind, duration) => { hud.showToast(text, kind, duration); },
  showUndoRequest: (req) => { hud.showUndoRequest(req); },
  hideUndoRequest: () => { hud.hideUndoRequest(); },
  completeUndo: (baseLen, steps) => netCompleteUndo(baseLen, steps),
  halt: (reason, code) => netHalt(reason, code),
  fanout: (text) => netFanoutToSpectators(text),
  sendUndo: (t, baseLen, steps, reason) => undoSend(t, baseLen, steps, reason),
  armUndoTimer: () => armUndoTimer(),
  seatOwnerName: (seat) => seatOwnerName(seat),
  otherSeat: (seat) => otherSeat(seat),
  syncControls: () => syncControls()
});

/** 联机认输：本地终局 + 记录认输事件 + 同步对端与观众。 */
function netResign(): void {
  if (!netMode() || !net.controller || !net.matchSession || net.halted || gameOver) return;
  if (net.undoPending) { hud.showToast('悔棋请求处理中，暂不能认输', 'warn', 2.4); return; }
  if (!net.ready) { hud.showToast('联机未连接，认输无法同步给对方', 'warn'); return; }
  if (net.mySeat === null) { hud.showToast('观战席位不能认输', 'warn'); return; }
  const side = net.mySeat;
  gs.resign(side);
  net.matchSession.recordGame(gs, 'resigned', side);
  net.gameRecorded = true;
  gameOver = true;
  hud.syncAll(gs, {});
  onGameOver();              // net.gameRecorded=true → 面板只展示，不重复记账
  const text = encodeMatchWire({
    t: 'resign', side, gameIndex: net.matchSession.gameIndex, from: net.modeRole as Role
  });
  // 🔴 必须先发 resign 再发 score：对端按帧序先 recordGame 再校验摘要，
  //    否则 score 先到会因对端尚未记录认输战绩而误判「战绩分叉」停局断链。
  runNetResignSync({
    encodeMatchWire: () => text,
    sendPeer: t => !!net.peer?.send(t),
    fanoutSpectators: netFanoutToSpectators,
    exchangeScore: netExchangeScore,
    onDeliverFailed: () => hud.showToast('认输已本地生效，但可能未送达对方（请重连核对）', 'warn', 4)
  });
  syncControls();
}

/** 房主开下一局：公共门禁后委托当前 ModeSession，不再按玩法硬编码 */
function netNextGame(): void {
  const ms = net.matchSession;
  if (!ms || !net.controller) return;
  if (net.halted) { hud.showToast('已停局，不能开下一局；请先重连或离开对局', 'warn'); return; }
  if (net.modeRole !== 'host') { hud.showToast('只有房主可以开下一局', 'warn'); return; }
  if (gameOver && net.lastScoreDigest && net.lastScoreDigest !== ms.digest()) {
    hud.showToast('战绩摘要尚未对齐，暂不能开下一局', 'warn'); return;
  }
  const okNext = dispatchModeNextGame({ getModeRegistry: () => modeRegistry, getHud: () => hud });
  if (okNext) rotateSignalSecretForNextGame();   // S5：房主开下一局 → 轮换 sec（新局新钥；旧链接失效）
}

/**
 * S5：每局轮换 sec —— 新局号派生新 topic/key；在连 guest 经已认证 DTLS 通道接收新 sec；
 * 房主重建信令传输订阅新局 topic，并刷新房间链接/二维码（旧链接对下一局既收不到也解不开）。
 */
function rotateSignalSecretForNextGame(): void {
  if (net.modeRole !== 'host' || !net.roomId) return;
  const gi = net.matchSession?.gameIndex ?? 1;
  if (gi < 2) return;
  const newSec = createRoomSecret();
  setNetRoomSecret(newSec);
  net.roomLinkIsLegacy = false;
  saveResumeRecord('host');
  try { if (net.peer?.isOpen) net.peer.send(JSON.stringify({ t: 'signal-key', gi, sec: newSec })); } catch (e) { /* 通道瞬断忽略 */ }
  if (net.signalTransport) {
    const shareRole = net.roomShareRole;
    net.signalTransport.clearQueuedFrames();   // C-N1：轮换前清空旧密钥排队帧，绝不带旧 topic/旧 epoch 重放
    net.signalTransport.stop();
    net.signalTransport = null;
    if (net.signalUrl) startSignalTransport('host');
    try { showQuickRoomPanel(shareRole, true); } catch (e) { /* UI 未就绪忽略 */ }
  }
}

/** 象棋联机下一局：唯一真源 nextGame() → 正确 sideToMove 重开 → 广播新快照 */
function doNetNextGameXiangqi(): void { matchWireBridge.nextGameXiangqi(); }

/**
 * 联机开局 / 下一局共用的唯一棋盘复位入口。
 * ① 只 new 一次 GameState（标准初始布局 + 指定行棋方），第 1 局即 INITIAL_FEN 红先；
 * ② controller 创建时可能仍指向旧 gs，这里 replaceGame 修正，杜绝两个棋盘；
 * ③ 存档钩子挂在 boot 的旧 gs 上，这里既不 reset 旧局也不清档，单机存档原样保留，
 *    联机期间的落子不会回写单机存档。
 * ④ 演出中断后若队列非空，由帧级 pumpNetQueueFrame 自动接手消费。
 */
function resetBoardForMatch(side: string, ms: MatchSession): void {
  resetSharedStage('net-match-reset');
  const plan = planMatchBoardReset({
    flipActive: activeBehavior().matchResetKind() === 'flip',
    side,
    gameIndex: ms.gameIndex,
    redSeatName: seatOwnerName(ms.redSeat())
  });
  const netReset = planMatchNetResetFields();
  net.spectatorUndo = null;
  exitReviewIfActive();
  if (plan.kind === 'flip') {
    // 迷阵联机：棋盘与牌池由 flipRuntime 独占，不重建 9×10 GameState
    net.gameRecorded = netReset.gameRecorded;
    net.lastScoreDigest = netReset.lastScoreDigest;
    net.historyBaseline = netReset.historyBaseline;
    net.halted = netReset.halted;
    flipRuntime!.resetLocalGame();
    flipRuntime!.resyncNetChain();
    return;
  }
  gs = new GameState(undefined, plan.side);
  if (net.controller) net.controller.replaceGame(gs);
  renderGs = gs;
  net.gameRecorded = netReset.gameRecorded;
  net.lastScoreDigest = netReset.lastScoreDigest;
  net.historyBaseline = netReset.historyBaseline;
  net.halted = netReset.halted;
  // mySeat 与弹幕阵营色均由 matchSession 实时派生，不另存缓存
  rebuildPieces();
  gameOverSettledToken = null;
  gameOverPanelShownToken = null;
  hud.hideGameOver();
  hud.syncAll(gs, {});
  updateCheckRing();
  hud.startTimer();
  syncControls();
  netStatusUpdate();
  refreshChatGate();   // T-IM：新局开始，关闭观战局间发言窗口
  hud.showToast(plan.toastText, 'success', 3);
}

/** 双方共用的「新一局重置」：与开局走同一个复位入口，不新增 gs.move 调用点。 */
function startNextGameLocal(): void {
  const ms = net.matchSession;
  if (!ms || !net.controller) return;
  resetBoardForMatch(ms.sideToMove(), ms);
}

/** 收到线协议文本：按 t 分派；观众上行一律拒绝（只读）。入口门禁/突发闸/异常隔离见 net/wireIngress。 */
const onNetWire = createNetWireIngress({
  isBlocked: () => !netMode() || net.halted || !net.controller || !net.matchSession,
  allowBurst: (now) => netWireBurstGuard.allow(now),
  handle: (text) => handleNetWireText(text),
  // C9：非聊天联机帧入站突发闸（1s 窗口 > 120 帧判刷帧违规停局），防对端刷帧造成弹幕护屏/主线程过载
  onBurstViolation: () => netHalt('收到异常高频的联机帧（疑似刷帧），已停局', 'DIVERGENCE'),
  onError: (e) => {
    // B4：任何未预期异常不得冒泡到 DataChannel 监听器 → window.onerror 白屏；记日志 + 停局
    console.error('[MAIN:net] 处理联机帧异常', e);
    const msg = (e as Error)?.message || '未知错误';
    hud.showToast('收到无法处理的联机消息，已停局', 'error', 4);
    if (!net.halted) netHalt(`处理联机帧异常：${msg}`, 'DIVERGENCE');
  }
});

function handleNetWireText(text: string): void {
  const ms = net.matchSession;
  if (!ms || !net.controller) return;
  // S5：房主开新局轮换 sec 的控制帧（经已认证 DTLS 通道；仅 guest 接受且 gi 必须等于当前局号）
  if (text.startsWith('{"t":"signal-key"')) {
    if (net.modeRole !== 'guest') return;
    let k: { t?: unknown; gi?: unknown; sec?: unknown } | null = null;
    try { k = JSON.parse(text); } catch (e) { return; }
    if (!k || k.t !== 'signal-key' || k.gi !== ms.gameIndex) return;
    if (typeof k.sec !== 'string' || k.sec.length !== 43) return;
    setNetRoomSecret(k.sec);
    net.roomLinkIsLegacy = false;
    saveResumeRecord('guest');
    if (net.signalTransport) {
      net.signalTransport.clearQueuedFrames();   // C-N1：轮换前清空旧密钥排队帧
      net.signalTransport.stop();
      net.signalTransport = null;
      if (net.signalUrl) startSignalTransport('guest');
    }
    return;
  }
  // 迷阵协议（封闭联合白名单）：全部合法 FlipWire 均交 flipRuntime；
  // 🔴 chain-tip 会在棋盘翻转转场途中（active 尚未置真）到达，若按 active 过滤会丢链尖 ⇒ 双端「链节校验失败」。
  //    handleWire 内部对需要 state 的帧自有 state 判空，不会误处理。
  // A1/A2：座位门禁统一前置到玩法路由之前 —— 陷棋帧与象棋帧共用同一道发送方席位门禁
  //    （此前 flip 帧先 return、门禁只覆盖象棋分支）。flip 帧的声明席位由 net/flipWire.flipWireSeat 统一取值。
  if (shouldRouteFlipWire(text, modeBehaviorRegistry.has('flip'), isFlipWireText)) {
    const flipWire = decodeFlipWire(text);
    if (flipWire) {
      const flipGate = planDeclaredSeatGate(flipWireSeat(flipWire), { modeRole: net.modeRole });
      if (flipGate.action === 'ignore') {
        hud.showToast('观战席位只读，已忽略该上行消息', 'warn', 2);
        return;
      }
      if (flipGate.action === 'halt') {
        netHalt(flipGate.reason, 'DIVERGENCE');
        return;
      }
    }
    const haltReason = flipRuntime!.handleWire(text);
    if (haltReason) netHalt(haltReason, 'DIVERGENCE');
    return;
  }
  if (activeBehavior().rejectsXiangqiWire()) return;   // 当前玩法拒绝象棋帧，避免串线
  const wire = decodeMatchWire(text);
  if (!wire) {
    const legacy = decodeMoveWire(text);   // 兼容 T-001 老走法信封
    if (legacy) {
      // 旧版信封无 from：发送者必为 DTLS 对端，仍须满足「对端席位 = 当前行棋方」（A2 不可从旧信封绕过）
      const peer = peerSeatOf(net.modeRole);
      if (!peer || !isMoveSenderOnTurn(ms.redSeat(), gs.sideToMove, peer)) {
        netHalt('收到非行棋方席位的走法', 'DIVERGENCE');
        return;
      }
      handleMoveWire(legacy.m, legacy.h);
      return;
    }
    hud.showToast('收到无法识别的联机消息', 'warn');
    return;
  }
  // A1/A2/A3 发送方座位绑定：帧内 from 只是字符串，必须等于对端席位才允许进入路由。
  const senderGate = planWireSenderGate(wire, { modeRole: net.modeRole });
  if (senderGate.action === 'ignore') {
    hud.showToast('观战席位只读，已忽略该上行消息', 'warn', 2);
    return;
  }
  if (senderGate.action === 'halt') {
    netHalt(senderGate.reason, 'DIVERGENCE');
    return;
  }
  // A-N1：观战端 score 帧走「双端一致见证账本」，不按单方摘要与本地摘要直接比对
  if (net.modeRole === 'spectator' && wire.t === 'score') {
    handleSpectatorScore(wire.gameIndex, wire.from === 'guest' ? 'guest' : 'host', wire.digest);
    return;
  }
  const plan = planMatchWireRoute(wire, {
    ms,
    modeRole: net.modeRole,
    halted: net.halted,
    gameOver,
    undoPending: net.undoPending
  });
  switch (plan.kind) {
    case 'ignore': return;
    case 'toast':
      if (plan.toast.duration === undefined) hud.showToast(plan.toast.text, plan.toast.kind);
      else hud.showToast(plan.toast.text, plan.toast.kind, plan.toast.duration);
      return;
    case 'halt': netHalt(plan.reason, plan.code); return;
    case 'handle-move': {
      // A2 替对方走棋：走法发送方席位的颜色必须是当前行棋方
      if ((wire.from !== 'host' && wire.from !== 'guest')
        || !isMoveSenderOnTurn(ms.redSeat(), gs.sideToMove, wire.from)) {
        netHalt('收到非行棋方席位的走法', 'DIVERGENCE');
        return;
      }
      handleMoveWire(plan.m, plan.h);
      // 🔴 观战同步根因：客人走棋经房主落地（走的是 onNetWire，不是本地 net:move 事件），
      // 此前只有房主本地走棋那条事件扇出给观众，客人走棋从未扇出 → 观众从第一步起就漏棋，
      // 到房主下一手才因棋序错位被判非法、悔棋基准不符而停局。原样扇出，观众走同一状态机。
      // 落子可能触发 handleMoveWire 停局，扇出门禁须实时复读 net.halted（等价原 shouldFanoutGuestWire）。
      if (plan.fanout && !net.halted) netFanoutToSpectators(text);
      return;
    }
    case 'apply-snapshot': applySnapshotWire(plan.snapshot); return;
    case 'adopt-next':
      if (net.modeRole === 'spectator') {
        if (!applySpectatorSnapshot(plan.snapshot)) return;   // A-N1：观战端双端 score 一致才记账
      } else {
        try {
          ms.adoptSnapshot(plan.snapshot);  // 回写同一个真源实例
        } catch (e) {
          netHalt(`下一局快照校验失败：${(e as Error).message || '战绩对账不一致'}`, 'DIVERGENCE');
          return;
        }
      }
      startNextGameLocal();
      return;
    case 'handle-undo': handleUndoWire(plan.wire, text); return;
    case 'resign': {
      gs.resign(plan.side);
      ms.recordGame(gs, 'resigned', plan.side);
      net.gameRecorded = true;
      hud.syncAll(gs, {});
      onGameOver();
      // 客人认输经房主落地，同样要扇出给观众；否则观众状态不含认输，
      // 紧随其后的 score 摘要会比对失败而误判「战绩分叉」停局。
      // onGameOver 可能触发停局，扇出门禁须实时复读 net.halted（等价原 shouldFanoutGuestWire）。
      if (plan.fanout && !net.halted) netFanoutToSpectators(text);
      netExchangeScore();
      return;
    }
    case 'score-ok':
      // A-N1：host 收到校验通过的 guest score 须转发给观众（经专用薄壳，保持 move/resign 两处扇出风控计数不变）
      if (wire.t === 'score') fanoutGuestScoreToSpectators(text);
      return;
  }
}

function onNetIce(kind: 'connected' | 'failed', detail: string): void {
  console.info(`[NET:ice] ${kind}：${detail}`);
  if (!netMode() || net.halted) return;
  if (kind === 'connected') {
    try {
      if (net.session && (net.session.state === 'answerReady' || net.session.state === 'joinAnswerReceived')) {
        net.session.markConnected();
      }
    } catch (e) { /* 已连接时忽略重复回调 */ }
    const wasReady = net.ready;
    net.ready = true;
    net.disconnected = false;
    // 🔴 数据通道打开后强制收敛陷棋哈希链：入房期早于 ICE 发出的 chain-tip 可能已丢失，
    //    且「离线先切陷棋再建房」时 startNetChain 从未被触发 ⇒ 首次翻棋报「链节校验失败」（L3 回归根治）
    flipRuntime?.resyncNetChain(true);
    // T-05：自动重连成功（或首次连通）→ 计数清零，下次断线重新给自救机会
    autoReconnectAttempts = 0;
    autoReconnectExhaustedNotified = false;
    if (net.modeRole === 'host' && net.pendingSnapshot && net.peer?.isOpen) {
      net.peer.send(encodeMatchWire({ t: 'session', s: net.pendingSnapshot, from: 'host' }));
      net.pendingSnapshot = null;
    }
    netStatusUpdate();
    syncControls();
    refreshChatGate();
    if (!wasReady) hud.showToast('联机已连接，可以开始走子', 'success', 3);
  } else {
    // 只有「真正连通之后又断开」（wasReady=true）才进入可重连的断线态；
    // 从未连通就失败（握手期 ICE 失败 / 数据通道一直没开）走统一停局，给明确失败原因。
    // 旧实现用 detail 字符串分流，把「从未连通的 connectionState=failed」误报成「对方已离线」，
    // 且 host/guest 两条失败路径结论不同。
    const wasReady = net.ready;
    net.ready = false;
    netUndoAbortOnDisconnect();
    if (wasReady) {
      net.disconnected = true;
      if (net.session && net.session.state === 'connected') net.session.drop();
      hud.showToast('对方已离线，可点「重连」重走握手', 'warn', 4);
      netStatusUpdate();
      syncControls();
      scheduleReconnectProbe();   // P11：断线后定时探测，不再只等切后台/恢复网络
    } else {
      netHalt(detail || 'ICE 连接失败，请换一个网络再试');
    }
  }
}

function wireNetSession(session: SignalingSession, controller: MatchController): void {
  remoteIllegalGuard.reset();   // A-N3：新会话/重连（新控制器）重新计数
  session.on('net:signaling-state', () => netStatusUpdate());
  session.on('net:connected', () => netStatusUpdate());
  session.on('net:disconnected', () => {
    net.ready = false;
    net.disconnected = true;
    netUndoAbortOnDisconnect();
    netStatusUpdate();
    syncControls();
  });
  session.on('net:error', (payload) => {
    const p = payload as { detail?: string; code?: string } | null | undefined;
    netHalt(`信令失败：${p?.detail || p?.code || '未知错误'}`);
  });

  controller.bus.on('net:move', (payload) => {
    const p = payload as { origin?: string; payload: MovePayload; hash: string } | null | undefined;
    if (!p || p.origin !== 'local') return; // 远端来步由 onAcceptedMove 落子，不回传
    if (!shouldFanoutLocalMove(net.modeRole)) return; // 只读兜底：观众绝不发走法
    const text = encodeMatchWire({
      t: 'move', m: p.payload, h: p.hash,
      from: net.modeRole as Role, gameIndex: net.matchSession!.gameIndex
    });
    if (!net.peer || !net.peer.send(text)) {
      netHalt('走法发送失败，连接可能已断开');
      return;
    }
    netFanoutToSpectators(text);
  });
  controller.bus.on('net:move-rejected', (payload) => {
    const p = payload as { origin?: string; reason?: string } | null | undefined;
    if (p && p.origin === 'remote') {
      hud.showToast(`已拒绝对方非法走法：${p.reason || '不合法'}`, 'warn', 3);
      // A-N3：对端持续非法走法（10 次 / 10s）升级停局，防恶意对端无限消耗本地校验/渲染
      if (remoteIllegalGuard.hit()) netHalt('对端连续发送非法走法（10 次 / 10 秒），已停局', 'DIVERGENCE');
    }
  });
  controller.bus.on('net:divergence', (payload) => {
    const p = payload as { local?: string; remote?: string } | null | undefined;
    netHalt(`局面分叉（本地 ${p?.local || '?'} ≠ 对端 ${p?.remote || '?'}）`, 'DIVERGENCE');
  });
}

/** 释放一条观战链路并回收席位；不触碰主对局 session/peer。 */
function dropSpectatorLink(link: NetSpectator): boolean {
  const i = net.spectators.indexOf(link);
  if (i < 0) return false;   // 已回收：onIce / session error / 主动关闭可能双触发
  link.ready = false;
  net.spectators.splice(i, 1);
  try { link.peer.close(); } catch (e) { /* 幂等释放 */ }
  return true;
}

/** 观战席只订阅错误，不接 controller.bus，也不让观众状态事件覆盖主对局阶段。 */
function wireSpectatorSession(link: NetSpectator): void {
  link.session.on('net:error', (payload: unknown) => {
    if (dropSpectatorLink(link)) {
      const p = payload as { code?: string; detail?: string } | null | undefined;
      const ue = toUserError({ code: p?.code, raw: p?.detail, ctx: 'connect' });
    hud.showToast(`观战席连接失败：${ue.title}。${ue.next}（席位已回收）`, 'warn', 4, ue.tech);
    }
  });
}

/** 选角色：一次会话只建一个 Session/Peer/Controller，且 controller 注入共享 gs。 */
function netBegin(role: Role): void {
  if (!hud) return;
  if (net.modeRole) { hud.showToast('请先离开当前对局再切换角色', 'warn'); return; }
  if (role !== 'host' && role !== 'guest' && role !== 'spectator') return;
  exitReviewIfActive();
  spectatorLedger.reset();

  // T-009：昵称真源取本地设置；输入框为空时回退设置值 / 默认'玩家'，点角色按钮即写回
  const typedNickname = hud.getNetNickname();
  const nickname = typedNickname || getSettings().nickname || '玩家';
  saveSettings({ nickname });
  net.modeRole = role;
  autoReconnectAttempts = 0;
  autoReconnectExhaustedNotified = false;
  netDiag.reset(role);
  net.halted = false;
  net.ready = false;
  net.disconnected = false;
  net.pendingSnapshot = null;
  net.gameRecorded = false;
  net.lastScoreDigest = null;
  net.publishedOfferCode = null;     // 新会话：旧 offer 码失效，允许重新生成并投递
  // 房间邀请码根：host 自建；观众从邀请码继承。跨下一局稳定，离场即弃。
  net.roomId = role === 'host' ? createRoomId() : null;
  // 房主 uid：有身份用真实 uid；无身份用临时会话 uid（与 roomId 同格式），供邀请码/关系域锚点使用。
  net.roomHostUid = role === 'host' ? (im.identity?.uid || createRoomId()) : null;
  net.roomCapacity = DEFAULT_ROOM_CAPACITY;
  net.roomScope = 'open';
  net.roomShareRole = 'guest';
  // 🔴 唯一真源在此创建一次；座位颜色由它派生（奇数局房主红、偶数局客人红）
  net.matchSession = new MatchSession({ gameIndex: 1,
    hostName: role === 'host' ? nickname : '房主',
    guestName: role === 'guest' ? nickname : '客人' });
  net.historyBaseline = gs.history.length;
  net.prevAiEnabled = aiEnabled;
  net.session = new SignalingSession({ role, gameIndex: net.matchSession.gameIndex, nickname,
    uid: im.identity?.uid, roomId: net.roomId ?? undefined,
    roomSecret: net.roomSecret, roomMacRequired: role === 'guest', signer: getSignalSigner(), requireSignature: !net.roomLinkIsLegacy });
  net.controller = new MatchController(gs, {
    onAcceptedMove: (m: MovePayload) => applyMove(m.from, m.to, { fromRemote: true })
  });
  // T-IM：建立 host↔guest 的 E2EE 会话（host 先发 hello）。
  im.createMainSession({ role, nick: nickname, gameIndex: net.matchSession.gameIndex, initiator: role === 'host' });
  net.peer = new NetPeer(net.session, {
    onMessage: onNetWire,
    onChatMessage: onChatWire,
    onChatOpen: () => {
      // chat 通道就绪：发起方开握手；被动方静默等对方 hello。
      // 用 kick（幂等）而非 start：身份若尚未就绪，等 identityRestore 后续接，不会漏发 hello。
      if (im.chatSession) flushChatWires(im.chatSession.kick());
    },
    onIce: onNetIce
    // 观战端必须收 host 的 qin-spectator 主通道；否则 label 不匹配会被 NetPeer 丢帧/误判未连接。
  }, role === 'spectator' ? 'qin-spectator' : 'qin-move', true); // T-IM：同一 PC / 同一次握手挂 qin-chat
  wireNetSession(net.session, net.controller);

  aiEnabled = false;
  if (aiEngine) aiEngine.cancel();
  aiBusy = false;

  hud.setNetRole(role);
  hud.setNetNicknameLocked(true);   // 观众同样不可改昵称（只读判据之一）
  hud.setNetBusy(false);
  hud.openNetPanel();
  hud.resetChat();                  // T-IM：新对局重置聊天视图（记录本身保留），并隐藏停靠面板
  if (!im.identity) hud.setImTab('id');   // 未设身份：进入联机直达「身份」页（一屏只露"创建我的身份"）
  hud.setQuickRoom({ visible: false }); // 新对局：旧房间二维码/链接失效
  hud.showDock(true);               // L1：仅联机态挂载停靠面板；单机态 DOM 不可见
  refreshChatGate();
  netRefreshPhase(role === 'host' ? 'host-input' : role === 'spectator' ? 'spectator-await-invite' : 'guest-await-input', '');
  // 房主在浮层里可选「快速房间（一键连接）」或「离线房间链接」，降低换码操作复杂度。
  // 🔴 进入联机态即启动隐性前置检测：浮层逐项显示网络/STUN/信令进度与结论，全程不阻塞。
  //    host 含信令快检（顺带填下拉，效果同原 refreshBrokerMenu）；客人沿用房间 sig，不二次探测。
  if (role === 'host') {
    hud.setQuickRoom({ visible: true, quickEnabled: true });
    startPreflight(true);
  } else {
    startPreflight(false);
  }
  // 🔴 T-006 Bug1：进入联机立刻复位到标准初始局面（第 1 局红先），两台机器 startFen 一致。
  // controller 上面用旧 gs 创建，resetBoardForMatch 内 replaceGame 指向新 gs，杜绝两个棋盘。
  // 单机存档仍留在 localStorage：新 gs 没有 boot 时挂的 saveGame 钩子，联机落子不回写。
  resetBoardForMatch(net.matchSession.sideToMove(), net.matchSession);
  hud.showToast(
    role === 'host' ? '已创建对局，浮层内发码并等待对方'
      : role === 'guest' ? '在浮层内贴对方发来的码，加入对局'
        : '已选择观战（只读：不可落子 / 开下一局 / 改昵称）',
    'info', 3.2
  );
  // 创建对局即发码：房主不必回主面板找入口，同一浮层内闭环。
  if (role === 'host') void netOffer();
}

function onNetError(e: unknown, prefix: string): void {
  const err = e as { message?: string, code?: string };
  // T-05：原始异常只进日志/tech，不再直出上屏；统一翻译为「发生了什么 → 为什么 → 下一步」
  const ue = toUserError({ code: err?.code, raw: err?.message ?? e, ctx: 'connect' });
  const human = `${ue.title}${ue.detail ? `：${ue.detail}` : ''}。${ue.next}`;
  console.warn(`[NET:error] ${prefix}：${ue.tech || '(no tech)'}`);
  if (net.halted) {
    hud.showToast(`联机已停局：${human}`, 'error', 6, ue.tech);
    return;
  }
  netHalt(human, err?.code === 'NO_IPV6' ? 'NO_IPV6' : 'ICE_FAILED');
}

/** T-05：统一用户错误 toast（原始 message 经 errorCopy 清洗 + 附下一步） */
function userErrorToast(label: string, e: unknown, life = 6): void {
  const err = e as { message?: string, code?: string };
  const ue = toUserError({ code: err?.code, raw: err?.message ?? e, ctx: 'connect' });
  console.warn(`[NET:userError] ${label}：${ue.tech || '(no tech)'}`);
  hud.showToast(`${label}${ue.detail ? `：${ue.detail}` : ''}。${ue.next}`, 'error', life, ue.tech);
}

/**
 * T-05：online / 回到前台触发自动重连（最多 MAX_AUTO_RECONNECT_ATTEMPTS 次，退避后调用既有 netReconnect）。
 * 仅由 attachLiveness 的事件回调进入；不改协议、不新建连接路径。
 */
/** P11：页面保持可见时也要能自愈——断线后定时探测重连（不依赖 online/visible 事件） */
let reconnectProbeTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleReconnectProbe(): void {
  if (reconnectProbeTimer !== null) return;
  reconnectProbeTimer = setTimeout(() => {
    reconnectProbeTimer = null;
    if (net.modeRole && !net.ready && (net.disconnected || net.halted) && !netReconnecting
      && autoReconnectAttempts < MAX_AUTO_RECONNECT_ATTEMPTS) {
      tryAutoReconnect('probe');
      scheduleReconnectProbe();
    }
  }, 3000);
}

function tryAutoReconnect(trigger: 'online' | 'visible' | 'probe'): void {
  const snap = {
    modeRole: net.modeRole, disconnected: net.disconnected, halted: net.halted,
    ready: net.ready, reconnecting: netReconnecting, autoAttempt: autoReconnectAttempts
  };
  if (!shouldAutoReconnect(snap)) {
    const exhausted = net.modeRole != null && !net.ready && (net.disconnected || net.halted)
      && !netReconnecting && autoReconnectAttempts >= MAX_AUTO_RECONNECT_ATTEMPTS;
    if (exhausted && !autoReconnectExhaustedNotified) {
      autoReconnectExhaustedNotified = true;
      hud.showToast(`自动重连未成功。${toUserError({ code: 'ICE_FAILED', ctx: 'reconnect' }).next}`, 'warn', 6);
    }
    return;
  }
  autoReconnectAttempts += 1;
  const n = autoReconnectAttempts;
  // P11：退避加 ±20% 抖动（nextBackoffMs 纯表保留给门禁与日志对照）
  const waitMs = nextBackoffMsWithJitter(n);
  console.info(`[NET:liveness] ${trigger} → 自动重连 第 ${n}/${MAX_AUTO_RECONNECT_ATTEMPTS} 次（退避 ${waitMs}ms）`);
  hud.showToast(`自动重连中（第 ${n}/${MAX_AUTO_RECONNECT_ATTEMPTS} 次）…`, 'info', 2.6);
  setTimeout(() => {
    if (netReconnecting || !net.modeRole || net.ready) return;
    if (!(net.disconnected || net.halted)) return;
    void netReconnect();
  }, waitMs);
}

/** T-51 ⑦：协商浮层超时/取消薄接线（复用既有 cancelNegotiations，不发新协议帧） */
function startNegotiateWaitBridge(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('qin:negotiate-timeout', () => {
    flipRuntime?.cancelNegotiations();
    hud?.showToast('切换玩法等待超时，已自动撤销，可重新提议', 'warn', 3.6);
    syncControls();
  });
  window.addEventListener('qin:negotiate-cancel', () => {
    flipRuntime?.cancelNegotiations();
    hud?.showToast('已取消等待对方确认切换玩法', 'info', 2.6);
    syncControls();
  });
}

/** T-05：挂 online / 可见性监听（仅「由隐藏变可见」触发，首挂不触发） */
function startNetLiveness(): void {
  if (netLivenessDetach) return;
  netLivenessDetach = attachLiveness({
    onOnline: () => tryAutoReconnect('online'),
    onVisible: () => tryAutoReconnect('visible')
  });
}

async function netOffer(): Promise<void> {
  if (!net.peer || net.halted) return;
  hud.setNetBusy(true);
  try {
    const code = await net.peer.createOfferCode(flipRuntime?.requestedMode ?? 'xiangqi');
    if (net.signalTransport) {
      // 快速房间：offer 码经加密帧自动发布；分享房间链接/二维码即可，无需手动贴码。
      // 幂等去重：建局时已发布过同一码（用户再点快速房间 / 并发 netOffer），
      // 重复 publish 会让对方收到两份 offer 触发 ILLEGAL_TRANSITION；同码只投一次。
      if (net.publishedOfferCode !== code) {
        // 不用 retain：客人订阅后会发 hello 触发房主重发 offer，无需 broker 保留旧帧。
        net.signalTransport.publish(code);
        net.publishedOfferCode = code;
      }
      showQuickRoomPanel(net.roomShareRole, true);
      netRefreshPhase('signal-connecting', '', ''); // 信令自动握手，不弹待贴码浮层
      hud.showToast('快速房间已就绪：把房间链接或二维码发给对方，对方点开即自动连接', 'info', 4.5);
    } else {
      // 离线：发码后落到可贴码 + 确认连接阶段。
      netRefreshPhase(HOST_AFTER_OFFER_PHASE, '', code);
      hud.showToast('对局码已生成，发给对方；收到对方的码后贴回浮层即可连接', 'info', 3.6);
    }
  } catch (e) { onNetError(e, '生成对局码失败'); }
  finally { hud.setNetBusy(false); }
}

/** 房主构造自己的房间链接（含会话密钥与信令地址，放 #fragment，不上送服务器）。 */
function buildMyRoomLink(role: RoomLinkRole): string | null {
  return buildRoomLinkPayload(location.origin + location.pathname, {
    rid: net.roomId, sec: net.roomSecret,
    g: net.matchSession?.gameIndex ?? 1, role,
    sig: net.signalUrl,
    mode: flipRuntime?.requestedMode
  });
}

/**
 * 一键分享房间：移动端走系统分享面板（微信/QQ/短信/隔空投送等）；
 * 浏览器不支持或分享失败（非用户取消）时回退复制链接，保证永远有可用结果。
 */
async function shareRoomLink(link: string): Promise<void> {
  if (!link) { hud?.showToast('请先开启快速房间生成房间链接', 'warn'); return; }
  const nav = navigator as Navigator & { share?: (data: { title?: string; text?: string; url?: string }) => Promise<void> };
  if (typeof nav.share === 'function') {
    try {
      await nav.share({ title: '秦风·列棋 3D', text: '点开链接直接加入我的对局：', url: link });
      return;
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') return;   // 用户主动取消，不兜底
    }
  }
  await hud.copyText(link);
}

/**
 * 把房间链接与二维码交给 HUD。
 *
 * 🔴 二维码内容必须是「可直接点开的 URL」，不是裸紧凑码 —— 手机扫到 Q1... 纯文本
 * 只会当普通文字，不会打开浏览器。短链把紧凑码放进 #qin=，currentRoomLink 可解析，
 * 扫码即入房；复制的链接用完整版（信息更全，含昵称/自定义信令地址）。
 * 任一环节失败都降级为纯链接，不阻塞联机。
 */
function showQuickRoomPanel(role: RoomLinkRole, quick: boolean): void {
  net.roomShareRole = role === 'spectator' ? 'spectator' : 'guest';
  const link = buildMyRoomLink(role);
  const plan = planQuickRoomPanel(role, quick, link, !!net.signalTransport);
  let qrDataUrl: string | null = null;
  if (plan.qrTarget) {
    const qr = encodeQr(plan.qrTarget);
    if (qr) {
      const svg = qrToSvg(qr);
      qrDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    }
  }
  hud.setQuickRoom({
    visible: true,
    qrDataUrl,
    link,
    role: plan.panelRole,
    status: plan.statusText,
    quickEnabled: plan.quickEnabled
  });
}

/** 当前探测轮次：递增用于丢弃过期回调（进入建房态的后台探测与点建房的重测可能重叠）。 */
let probeRound = 0;

/** ICE 收集硬超时：预检是隐性的，超时即结束，绝不让浮层久悬「检测中」。 */
const PREFLIGHT_ICE_TIMEOUT_MS = 2600;

/**
 * Cloudflare 官方运行时信号：同源 /cdn-cgi/trace 的 warp=on。
 * 项目部署在 Pages（Cloudflare 边缘），该信号比任何 IP 段都精确，且不受出口 IP 轮换影响。
 * 非 Cloudflare 环境 / 离线 / 超时一律返回 null，静默降级，不阻塞联机（离线优先）。
 */
async function probeCloudflareWarp(): Promise<boolean | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1800);
    try {
      // 时间戳绕过 SW / HTTP 缓存，确保拿到本次请求的真实 warp 标记
      const res = await fetch(`/cdn-cgi/trace?_=${Date.now()}`, {
        signal: ctrl.signal, cache: 'no-store', credentials: 'omit'
      });
      if (!res.ok) return null;
      return parseCloudflareTrace(await res.text());
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/**
 * 浏览器侧 ICE 探测：临时 RTCPeerConnection（带 STUN 池）收集候选，统计候选分布。
 * 只建临时 PC 探测，不碰真实对局 peer；收集完成或超时即关闭，无残留。
 * 并行取一次官方 warp 信号：判定仍只看候选结构，信号仅用于准确点名隧道。
 */
function probeIceForPreflight(): Promise<IceObservation> {
  const ice = new Promise<IceObservation>((resolve) => {
    const started = performance.now();
    const lines: string[] = [];
    let settled = false;
    let pc: RTCPeerConnection | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      try { pc?.close(); } catch (e) { /* 关闭失败无妨 */ }
      resolve(analyzeIceCandidates(lines, Math.round(performance.now() - started), timedOut));
    };
    try {
      pc = new RTCPeerConnection({ iceServers: STUN_SERVERS.map(url => ({ urls: url })) });
      pc.onicecandidate = (ev) => {
        const text = ev.candidate?.candidate;
        if (text) lines.push(text);
      };
      pc.onicegatheringstatechange = () => {
        if (pc?.iceGatheringState === 'complete') finish(false);
      };
      pc.createDataChannel('qin-preflight');   // 触发 m=application 候选收集
      void pc.createOffer()
        .then(offer => pc!.setLocalDescription(offer))
        .catch(() => finish(false));
    } catch (e) {
      finish(false);
      return;
    }
    timer = setTimeout(() => finish(true), PREFLIGHT_ICE_TIMEOUT_MS);
  });
  return Promise.all([ice, probeCloudflareWarp()])
    .then(([obs, warpTrace]) => ({ ...obs, warpTrace }));
}

/** 联机前置检测轮次：只让最新一轮刷新浮层，避免建房重测与入房检测交错。 */
let preflightRound = 0;

/**
 * 启动隐性前置检测：网络状态 + STUN 可达性 + 信令质量，逐项回填浮层，结论简洁自动淡出。
 * 全程不阻塞建房/入房——调用方 void 之即可，检测失败也从不当作联机失败。
 */
function startPreflight(includeSignal: boolean): void {
  const round = ++preflightRound;
  const report = runPreflight({
    isOnline: () => navigator.onLine,
    probeIce: probeIceForPreflight,
    probeSignal: includeSignal ? () => loadProbeResults() : undefined,
    onProgress: (checks) => {
      if (!shouldApplyPreflightResult(round, preflightRound)) return;
      hud.setPreflight(checks, null);   // 逐项进度
    }
  });
  void report.then((r) => {
    if (!shouldApplyPreflightResult(round, preflightRound)) return;
    hud.setPreflight(r.checks, { verdict: r.verdict, headline: r.headline, advice: r.advice });
    console.info(`[NET:preflight] ${r.verdict}：${r.headline}｜${r.checks.map(c => `${c.label}=${c.state}(${c.detail})`).join(' ')}`);
  });
}

/**
 * 一轮全新探测（无缓存）：先把全部候选以「检测中…」罗列到菜单，再逐节点回填实时质量，
 * 整体硬超时到点强制结束，杜绝 UI 永久停在检测中。只发 CONNECT/CONNACK，不碰房间 topic。
 * 客人不调用（节点由链接 sig 决定）。
 */
async function loadProbeResults(): Promise<BrokerProbe[]> {
  const round = ++probeRound;
  // 先罗列：三态 rttMs=undefined 让每个候选立即显示「检测中…」，用户不必等测速完才看到列表。
  net.brokerProbes = initialBrokerProbes(DEFAULT_BROKERS);
  net.probeAt = null;
  paintBrokerMenu();
  const probes = await probeAll(DEFAULT_BROKERS, wsSocketFactory, {
    onProgress: (done) => {
      if (round !== probeRound) return;   // 过期轮次的回调一律丢弃，防止旧结果污染新列表
      net.brokerProbes = mergeBrokerProgress(net.brokerProbes || [], done);
      net.probeAt = Date.now();
      paintBrokerMenu();                  // 每完成一个节点就刷新，实时显示网络质量
    }
  });
  if (round !== probeRound) return net.brokerProbes || probes;  // 已被更新一轮接管
  net.brokerProbes = probes;
  net.probeAt = Date.now();
  paintBrokerMenu();
  return probes;
}

/** 当前应使用的节点：用户手选优先（须仍在候选内），否则取探测最快；全超时回退国内主节点。 */
function currentBrokerUrl(): string {
  const probes = net.brokerProbes || [];
  const ranked = rankBrokers(probes);
  if (net.preferredBroker && ranked.includes(net.preferredBroker)) return net.preferredBroker;
  return ranked[0] ?? DEFAULT_BROKERS[0];
}

/** 把探测结果渲染到下拉菜单：简称+快检延迟/状态，按质量排序，默认选中当前节点。 */
function paintBrokerMenu(): void {
  const probes = net.brokerProbes || [];
  // rttMs=undefined 是「检测中」第三态，不能算作已测节点。
  const completed = probes.filter(p => p.rttMs !== null && p.rttMs !== undefined).length;
  const pending = probes.filter(p => p.rttMs === undefined).length;
  const probing = pending > 0;            // 只要还有节点在测，按钮就显示「测速中…」并禁用防重入
  const locked = !!net.signalTransport;   // 建房后锁定，杜绝「选 A 连 B」
  const live = net.signalLiveBroker;      // 实测连上的节点（唯一真源），覆盖快检预估
  const selected = live || currentBrokerUrl();
  const hhmm = net.probeAt ? new Date(net.probeAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
  let items = brokerMenuItems(probes);
  let hint: string;

  if (live) {
    // 实测口径：连上的节点置顶并标「● 实测在线」，其它节点保留快检信息但仅作参考。
    items = items.map(it => ({ ...it, label: withLiveTag(brokerLabel(it.url), it.url, live) }));
    hint = `实测已连接：${brokerLabel(live)} · 以实测为准（快检仅供建房前参考）`;
  } else if (probing) {
    hint = `正在快检网络质量：已完成 ${completed}/${probes.length}，结果实时刷新…`;
  } else if (completed === 0) {
    // 快检未响应不等于不可用：transport 会用更长超时 + 多节点回退实际尝试。
    hint = `快检均无响应，建房时将自动逐个尝试全部节点（快检仅供参考）`;
  } else {
    hint = `快检 ${hhmm}${hhmm ? ' · ' : ''}延迟越低越流畅 · 双方自动使用同一节点${locked ? '（建房后已锁定）' : ''}`;
  }
  hud.setBrokerMenu(items, selected, { locked, hint, probing: live ? false : probing });
}

/**
 * 刷新信令下拉菜单：每次调用都做一轮全新探测（无缓存），先把全部候选罗列为「检测中…」，
 * 再逐节点回填实时质量。进入建房态（force=false 静默预填）、点「重新测速」（force=true 报结果）。
 */
async function refreshBrokerMenu(force: boolean): Promise<void> {
  if (!canRefreshBrokerMenu(net.signalTransport)) return;        // 建房后节点已锁定，不再重测
  const probes = await loadProbeResults();
  if (force) {
    const measured = probes.filter(p => p.rttMs !== null && p.rttMs !== undefined).length;
    hud.showToast(measured ? `快检完成：${measured} 个节点有响应，已按延迟排序（建房时以实测为准）` : '快检均未响应，建房时将自动逐个尝试（快检仅供参考）', measured ? 'info' : 'warn', 3);
  }
}

/**
 * 建房时确定最终节点：每次快速建房都重新探测一轮（用户明确要求实时质量、不缓存 30min），
 * 探测结果先罗列后回填，再按「手选优先 → 探测最快 → 国内主节点」返回。
 * 选出的节点写进房间链接 sig，客人沿用。
 */
async function selectBestSignalBroker(): Promise<string> {
  await refreshBrokerMenu(false);
  const best = currentBrokerUrl();
  console.info(`[NET:signal] 建房选定节点：${best}${net.preferredBroker ? '（用户手选）' : '（探测择优）'}`);
  return best;
}

/** 房主开启「快速房间」：测速择优 → 生成会话密钥 → 启用公共信令 → 重建 offer 发布。 */
async function netQuickRoom(): Promise<void> {
  if (net.modeRole !== 'host' || !net.peer) {
    hud.showToast('请先创建对局再开启快速房间', 'warn'); return;
  }
  if (net.signalTransport) {
    // 幂等重入也必须「可恢复」：重新出二维码/链接并展开联机面板，
    // 而不是只弹一句 toast 就什么都不做（曾导致二维码被关后点按钮无反应）。
    hud.openNetPanel();
    showQuickRoomPanel(net.roomShareRole, true);
    hud.showToast('快速房间已开启，房间二维码已重新显示', 'info', 3);
    return;
  }
  if (!net.roomSecret) setNetRoomSecret(createRoomSecret());
  net.signalUrl = await selectBestSignalBroker();
  startSignalTransport('host');
  paintBrokerMenu();                      // 建房后锁定下拉与测速，状态单一真源
  hud.openNetPanel();                     // 二维码在常驻面板，确保面板可见
  showQuickRoomPanel(net.roomShareRole, true);      // 立即出二维码/链接，对方可先扫码订阅
  void netOffer();                        // offer 码生成后经信令自动发布
}

/** 房主开启「离线快速房间」：生成会话密钥但不启用信令，仅产出可扫码的房间链接。 */
function netOfflineRoomLink(): string | null {
  if (!net.roomId) return null;
  if (!net.roomSecret) setNetRoomSecret(createRoomSecret());
  return buildMyRoomLink('guest');
}

/** 观众：粘贴房间邀请码 → 生成自己的加入请求（一人一码，房主逐个回执）。 */
async function netJoinByInvite(code: string): Promise<void> {
  if (!net.peer || net.halted) return;
  let invite;
  try { invite = decodeRoomInvite(code); }
  catch (e) {
    userErrorToast('房间邀请码无效', e);
    return;
  }
  net.roomId = invite.roomId;
  net.roomHostUid = invite.host.uid;
  net.roomCapacity = invite.capacity;
  net.roomScope = invite.scope;
  if (net.session) {
    net.session.roomId = invite.roomId;
    net.session.gameIndex = invite.gameIndex;
  }
  hud.setNetBusy(true);
  try {
    const join = await net.peer.createJoinOfferCode();
    netRefreshPhase('spectator-join-ready', '', join);
    hud.showToast('加入请求已生成，发回房主；收到回执后贴回浮层', 'info', 4);
  } catch (e) {
    userErrorToast('生成加入请求失败', e);
  } finally { hud.setNetBusy(false); }
}

/** 观众：粘贴房主为本人生成的回执，ICE 连通后自动进入只读观战。 */
async function netAcceptJoinAnswer(code: string): Promise<void> {
  if (!net.peer || net.halted) return;
  hud.setNetBusy(true);
  try {
    await net.peer.acceptJoinAnswerCode(code);
    netRefreshPhase('spectator-answer-accepted', '');
    hud.showToast('房主回执已确认，等待连接', 'info', 3);
  } catch (e) {
    userErrorToast('观战回执无效', e);
  } finally { hud.setNetBusy(false); }
}

async function netAnswer(): Promise<void> {
  if (!net.peer || net.halted) return;
  const code = hud.getNetCode().trim();
  if (!isSignalText(code)) {
    hud.showToast(net.modeRole === 'spectator' ? '请先粘贴房主发来的房间邀请码' : '请先粘贴创建者发来的对局码', 'warn');
    return;
  }
  if (net.modeRole === 'spectator') { await netJoinByInvite(code); return; }
  // 🔴 手动贴码路径无房间链接 → 从 offer 码 ext.mode 同步房主玩法（缺省象棋），杜绝双端玩法分叉
  const offerMode = decodeSignalMessage(code).ext?.mode;
  try { flipRuntime?.applyRoomMode(typeof offerMode === 'string' ? (offerMode as GameModeId) : undefined); }
  catch (e) { onNetError(e, '对局码无效或建连失败'); return; }
  try { await net.peer.acceptOfferCode(code); }
  catch (e) { onNetError(e, '对局码无效或建连失败'); return; }
  hud.setNetBusy(true);
  try {
    const answer = await net.peer.createAnswerCode();
    netRefreshPhase('guest-code-ready', '', answer);
    hud.showToast('已生成对局码，把这段发给对方', 'info', 3);
  } catch (e) { onNetError(e, '生成对局码失败'); }
  finally { hud.setNetBusy(false); }
}

async function netConnect(): Promise<void> {
  if (!net.peer || net.halted) return;
  const code = hud.getNetCode().trim();
  if (!isSignalText(code)) {
    hud.showToast(net.modeRole === 'spectator' ? '请先粘贴房主回复的回执' : '请先粘贴对方发来的对局码', 'warn');
    return;
  }
  if (net.modeRole === 'spectator') { await netAcceptJoinAnswer(code); return; }

  hud.setNetBusy(true);
  try {
    await net.peer.acceptAnswerCode(code);
    // SDP 交换成功 ≠ ICE 打通：这里只报"码已确认/正在连接"，真实连通由 onNetIce('connected') 报成功。
    netRefreshPhase('connecting');
    netStatusUpdate();
    hud.showToast('对局码已确认，正在建立连接…', 'info', 3);
  } catch (e) { onNetError(e, '对方发来的码无效或建连失败'); }
  finally { hud.setNetBusy(false); }
}

function netCopy(): void {
  // 发码区优先（房主/加入者生成后要发回的那段），无发码区时才取贴码框。
  const text = hud.getNetShareCode() || hud.getNetCode();
  if (!text.trim()) { hud.showToast('当前没有可复制的对局码', 'warn'); return; }
  void hud.copyText(text);
}

/**
 * 断线重连：用唯一真源的 gameIndex 重建会话 → 重走握手。
 * - 公共信令房间（快速房间/房间链接）：复用现有 signalTransport 自动重握手（host 自动发新 offer、
 *   guest 发 HELLO 催房主重发、观众自动再发加入请求），全程不需要手动贴码；
 * - 离线手动房间：换下一个 STUN 后回落到手动换码。
 * 本端先用 startFen+moves 回放校验，host 建连后再把权威快照推给对端。
 */
async function netReconnect(): Promise<void> {
  const role = net.modeRole;
  const ms = net.matchSession;
  if (!role || !ms || !net.peer || !net.session || !net.controller) return;
  if (netReconnecting) return;
  netReconnecting = true;
  try {
    // 公共信令模式：每次新建 PC 都会重新并行取全池候选，无需再逐次轮换 STUN；
    // 仅离线手动模式保留「换下一个 STUN」的旧重试语义。
    const viaSignal = reconnectViaSignal(net);
    if (!viaSignal) {
      const url = net.peer.retryStun();
      if (!url) {
        hud.showToast('所有免费 STUN 均已尝试仍连不通，请换网络后再试', 'error', 6);
        netHalt('STUN 池耗尽：全部免费节点均失败', 'ICE_FAILED');
        return;
      }
    }
    const ownSnapshot = ms.buildSnapshot(gs);
    if (!applySnapshotWire(ownSnapshot)) return;   // 回放 + toFen/sideToMove 校验

    const nickname = net.session.nickname;
    const sessionId = net.session.sessionId;
    netDiag.reset(`${role}(重连)`);
    // roomId 必须带进新会话：guest/spectator 的自动帧配对（answer/join-answer）都按房间号校验。
    const fresh = new SignalingSession({
      role, gameIndex: ms.gameIndex, nickname, sessionId,
      roomId: inheritRoomId(net.roomId), uid: im.identity?.uid,
      roomSecret: net.roomSecret, roomMacRequired: role === 'guest', signer: getSignalSigner(), requireSignature: !net.roomLinkIsLegacy
    });
    // T-IM：重连重建 E2EE 会话（双方重新握手，SAS 沿用信任表 TOFU）。
    im.createMainSession({ role, nick: nickname, gameIndex: ms.gameIndex, initiator: role === 'host' });
    const peer = new NetPeer(fresh, {
      onMessage: onNetWire,
      onChatMessage: onChatWire,
      onChatOpen: () => { if (im.chatSession) flushChatWires(im.chatSession.kick()); },
      onIce: onNetIce
    }, role === 'spectator' ? 'qin-spectator' : 'qin-move', true);
    // 换控制器 = 换一条干净的事件总线：避免重连后 net:move 监听器叠加导致重复发包
    const freshCtrl = new MatchController(gs, {
      onAcceptedMove: (m: MovePayload) => applyMove(m.from, m.to, { fromRemote: true })
    });
    net.session = fresh;
    net.peer = peer;
    net.controller = freshCtrl;
    net.ready = false;
    net.disconnected = false;
    net.halted = false;
    net.publishedOfferCode = null;   // 新会话：旧码作废（房主/观众重连都会重发新码）
    wireNetSession(fresh, freshCtrl);
    netRefreshPhase(
      viaSignal ? 'signal-connecting'
        : role === 'host' ? 'host-input' : role === 'spectator' ? 'spectator-await-invite' : 'guest-await-input',
      ''
    );

    hud.setNetBusy(true);
    if (role === 'host') {
      net.pendingSnapshot = ms.buildSnapshot(gs);
      const code = await peer.createOfferCode(flipRuntime?.requestedMode ?? 'xiangqi');
      if (viaSignal) {
        net.publishedOfferCode = code;
        net.signalTransport?.publish(code);
        hud.openNetPanel();
        showQuickRoomPanel(net.roomShareRole, true);
        netRefreshPhase('signal-connecting', '', '');
        hud.showToast(`重连已自动发起（第 ${ms.gameIndex} 局），等待对方重新连接…`, 'info', 4.5);
      } else {
        netRefreshPhase(HOST_AFTER_OFFER_PHASE, '', code);
        hud.showToast(`重连对局码已生成（第 ${ms.gameIndex} 局），发给对方；收到对方的码贴回浮层即可连接`, 'info', 4.5);
      }
    } else if (role === 'guest') {
      if (viaSignal) {
        // 请房主重发 offer（或由房主侧收到 HELLO 后自动发起重连）；answer 由后续 offer 触发。
        net.signalTransport?.publish(SIG_CTRL_HELLO);
        netRefreshPhase('signal-connecting', '', '');
        hud.showToast('已通知房主重新握手，等待对方发来新的连接请求…', 'info', 4.5);
      } else {
        const code = hud.getNetCode().trim();
        if (!isSignalText(code)) { hud.showToast('请先粘贴创建者重连发来的对局码', 'warn'); return; }
        await peer.acceptOfferCode(code);
        const answer = await peer.createAnswerCode();
        netRefreshPhase('guest-code-ready', '', answer);
        hud.showToast('重连对局码已生成，发给对方', 'info', 4);
      }
    } else {
      // spectator：信令下自动重发加入请求；离线则重新给出手动加入请求码（等房主回执）。
      if (!viaSignal) netRefreshPhase('spectator-join-ready', '', '');
      await netSpectatorJoinRequest();
      if (!viaSignal) hud.showToast('观战重连请求已生成，发给房主；收到回执后贴回浮层', 'info', 4.5);
    }
  } catch (e) {
    onNetError(e, '重连握手失败');
  } finally {
    netReconnecting = false;
    hud.setNetBusy(false);
    netStatusUpdate();
  }
}

/** host：生成房间邀请码（可群发，跨下一局稳定）。容量仅建议，不设硬上限。 */
async function netRoomInvite(): Promise<void> {
  const ms = net.matchSession;
  if (net.modeRole !== 'host' || !ms || !net.roomId) {
    hud.showToast('只有房主可以生成房间邀请码', 'warn'); return;
  }
  // 🔴 无身份也能发观战邀请码：房主 uid 缺省时由 createRoomInvite 生成临时会话 uid 兜底。
  //    观战看棋不依赖长期身份；聊天仍要求房主设身份（ChatSession 门禁），UI 明确提示。
  const invite = createRoomInvite({
    roomId: net.roomId,
    host: {
      uid: net.roomHostUid || undefined,
      uidShort: im.identity?.uidShort,
      nickname: net.session?.nickname || ms.hostName
    },
    gameIndex: ms.gameIndex,
    capacity: net.roomCapacity,
    scope: net.roomScope
  });
  netRefreshPhase('host-await-join', '', invite);
  hud.showToast(
    im.identity
      ? `房间邀请码已生成（建议 ${net.roomCapacity} 席，不限人数）；可群发，收到加入请求后贴回浮层`
      : `观战邀请码已生成（未设身份：观众可看棋，聊天需房主先设置身份）`,
    'info', 4.5
  );
}

/** host：粘贴一位观众的加入请求，为 TA 单独生成回执码；可反复处理多人。 */
async function netAcceptJoin(): Promise<void> {
  const ms = net.matchSession;
  if (net.modeRole !== 'host' || !ms || !net.controller || !net.roomId || net.halted) {
    hud.showToast('只有房主可以接入观众', 'warn'); return;
  }
  const code = hud.getNetCode().trim();
  if (!isSignalText(code)) { hud.showToast('请先粘贴观众发来的加入请求', 'warn'); return; }
  let msg;
  try { msg = decodeSignalMessage(code); }
  catch (e) {
    userErrorToast('加入请求无效', e); return;
  }
  if (msg.kind !== 'join' || msg.role !== 'spectator' || msg.roomId !== net.roomId) {
    hud.showToast('这不是本房间的观众加入请求，已忽略', 'warn', 4); return;
  }
  // 同一观众重发请求：回收旧链路，避免重复扇出。
  const old = net.spectators.find(s => s.id === msg.sessionId);
  if (old) dropSpectatorLink(old);

  const session = new SignalingSession({
    role: 'host', gameIndex: msg.gameIndex, roomId: net.roomId,
    nickname: net.session?.nickname || ms.hostName,
    sessionId: msg.sessionId, uid: im.identity?.uid,
    roomSecret: net.roomSecret, roomMacRequired: false, signer: getSignalSigner(), requireSignature: !net.roomLinkIsLegacy
  });
  const specChat = im.createSpectatorSession({ nick: net.session?.nickname || ms.hostName, gameIndex: ms.gameIndex });
  const link: NetSpectator = {
    id: msg.sessionId, session, peer: null as unknown as NetPeer, ready: false,
    uid: msg.uid ?? null, uidShort: msg.uidShort ?? null, chatSession: specChat
  };
  const peer = new NetPeer(session, {
    onMessage: () => { hud.showToast('观战席只读，已忽略上行消息', 'warn', 2); },
    onChatMessage: (text) => {
      const out = specChat.onWire(text, chatGateCtx());
      for (const m of out.messages) relaySpectatorMessage(m, link);
      for (const w of out.wires) peer.sendChat(w);
    },
    onChatOpen: () => {
      const out = specChat.kick();
      for (const w of out.wires) peer.sendChat(w);
    },
    onIce: (kind) => {
      if (kind === 'connected') {
        try { if (session.state === 'joinAnswerReady') session.markConnected(); }
        catch (e) { /* 已连接：幂等 */ }
        link.ready = true;
        peer.send(encodeMatchWire({ t: 'session', s: ms.buildSnapshot(gs), from: 'host' }));
        hud.showToast(`一位观众已加入（当前 ${net.spectators.filter(s => s.ready).length} 席，只读）`, 'success', 3);
      } else if (net.modeRole === 'host' && dropSpectatorLink(link)) {
        hud.showToast('观众连接失败，席位已回收，可重新处理加入请求', 'warn', 4);
      }
    }
  }, 'qin-spectator', true);
  link.peer = peer;
  net.spectators.push(link);
  wireSpectatorSession(link);
  hud.setNetBusy(true);
  try {
    await peer.acceptJoinOfferCode(code);
    const answer = await peer.createJoinAnswerCode();
    netRefreshPhase('host-join-answer-ready', '', answer);
    hud.showToast(`回执已生成，发回该观众（第 ${net.spectators.length} 位）`, 'info', 4);
  } catch (e) {
    dropSpectatorLink(link);
    userErrorToast('生成观战回执失败', e);
  } finally { hud.setNetBusy(false); }
}

function netLeave(): void {
  clearResumeRecord();                    // 主动离房清除刷新恢复凭据
  spectatorLedger.reset();
  remoteIllegalGuard.reset();
  activeBehavior().leaveToDefault();   // 离场回到默认场景
  netClearUndoPending();
  flipRuntime?.cancelNegotiations();
  preflightRound++;  // 作废在途预检回调，避免离场后浮层又冒出来
  hud.hidePreflight();
  hud.closeQrScan?.();   // 离场同时关摄像头扫码，避免相机长开耗电/隐私误解
  if (net.peer) net.peer.close();
  for (const sp of net.spectators) sp.peer.close();
  net.spectators.length = 0;
  net.signalTransport?.stop();
  net.signalTransport = null;
  net.signalLiveBroker = null;  // 清掉实测在线标记，下次建房回到快检预估口径
  net.publishedOfferCode = null;
  hud.setQuickRoom({ visible: false });
  net.roomId = null;
  net.roomHostUid = null;
  setNetRoomSecret(null);
  net.roomLinkIsLegacy = false;
  net.signalUrl = null;
  net.preferredBroker = null;   // 离场清除手动选择，下次建房重新以探测择优为默认
  net.roomCapacity = DEFAULT_ROOM_CAPACITY;
  net.roomScope = 'open';
  net.roomShareRole = 'guest';
  netReconnecting = false;
  autoReconnectAttempts = 0;
  autoReconnectExhaustedNotified = false;
  im.chatSession = null;           // T-IM：会话密钥仅内存，离开即弃
  hud.resetChat();
  hud.setChatEnabled(false, '请先进入联机对局并设置身份');
  hud.setQuickSayVisible(false, false, '');
  net.modeRole = null;
  net.session = null;
  net.peer = null;
  net.controller = null;
  net.ready = false;
  net.halted = false;
  net.disconnected = false;
  net.matchSession = null;
  net.pendingSnapshot = null;
  net.gameRecorded = false;
  net.lastScoreDigest = null;
  net.queue.length = 0;
  aiEnabled = net.prevAiEnabled;
  hud.closeNetPanel();
  hud.setNetRole('');
  hud.setNetNicknameLocked(false);
  hud.setNetBusy(false);
  netRefreshPhase('idle', '');
  netStatusUpdate();
  syncControls();
  hud.showToast('已离开联机对局', 'info', 2);
}

function toggleNetPanel(): void {
  if (!hud) return;
  if (hud.isNetPanelOpen()) hud.closeNetPanel();
  else { hud.openNetPanel(); netStatusUpdate(); }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function raf(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()));
}

/**
 * 图形后端门禁：WebGPU 或 WebGL **任一可用**即放行，实际后端由 createRenderer() 决定。
 *
 * 【2026-08-29 线上事故修复 + 精准降级】原实现只探测 `getContext('webgl')`，而渲染器
 * 工厂是「WebGPU 优先、WebGL 回退」；Edge 151 上 WebGPU 可用但 WebGL 被禁时会被误杀。
 * 现判定与渲染路径对齐：任一可用即通过。
 *
 * 两者都不可用时，按探测细节给出**精准**指引而非笼统的「请开启硬件加速」：
 * - 若 navigator.gpu 存在但两端都起不来 → 典型「GPU 进程崩溃后被强制禁用」场景，
 *   此时用户即使已开硬件加速也救不了，必须去 edge://gpu 看崩溃原因 + 更新驱动。
 * - 否则 → 常规「未启用/不支持」提示，给出开启硬件加速的链接。
 */
/** 图形门禁错误：kind 判别 + 排查步骤 + 诊断链接（boot catch 透传给加载屏，不走通用 onFatal） */
interface GraphicsGateError extends Error {
  kind: 'graphics-gate';
  detail: string;
  links: { label: string; url: string }[];
}
function graphicsGateError(message: string, detail: string, links: { label: string; url: string }[]): GraphicsGateError {
  return Object.assign(new Error(message), { kind: 'graphics-gate' as const, detail, links });
}
async function graphicsGate(): Promise<{
  webgpu: boolean; webgl: boolean; webgl2: boolean; gpuApi: boolean; gpuAdapter: boolean;
}> {
  const caps = await probeGraphics();
  if (caps.webgpu || caps.webgl) return caps;

  if (caps.gpuApi) {
    throw graphicsGateError(
      '当前浏览器的 GPU 加速已被强制关闭——WebGPU 与 WebGL 均无法初始化。' +
      '这通常是因为 GPU 进程反复崩溃后，浏览器出于保护自动禁用了所有图形硬件加速；' +
      '即便已在「设置 → 系统」中打开硬件加速，该崩溃保护仍会强制关闭，并非开关没开。',
      '建议排查步骤：\n' +
      '① 关闭所有 Edge 窗口后重新打开（崩溃计数器会在新会话重置）；\n' +
      '② 打开 edge://gpu，查看顶部 Graphics Feature Status 与底部 “Problems Detected”；\n' +
      '③ 若显示 “GPU process crashed too many times”，删除 Edge 的 ShaderCache 目录后重启；\n' +
      '④ 更新显卡驱动（务必用官网完整版，勿用 Windows 更新的精简驱动）；\n' +
      '⑤ 排查是否在快捷方式 / 注册表中加了 --disable-gpu 等命令行参数。',
      [
        { label: '在地址栏访问 edge://gpu 查看诊断', url: 'edge://gpu' },
        { label: 'Chromium GPU 故障排查文档（新窗口）', url: 'https://support.google.com/chrome/answer/95290' }
      ]
    );
  }

  throw graphicsGateError(
    '当前浏览器未启用 WebGL 或 WebGPU，无法渲染 3D 画面。' +
    '请在「设置 → 系统 → 使用硬件加速」中开启后重启浏览器，' +
    '或改用较新版本的 Chrome / Edge / Firefox / Safari。',
    '',
    [
      { label: 'Chrome 帮助：启用硬件加速', url: 'https://support.google.com/chrome/answer/14087447' },
      { label: 'Firefox 帮助：硬件加速', url: 'https://support.mozilla.org/kb/use-hardware-acceleration' }
    ]
  );
}

/**
 * H3：卸载期全量释放（先几何→材质→renderer；tweens 先停避免回调引用已释放对象）。
 * 顺序依赖：disposePieceFactory（模板几何）→ disposeMaterials（材质/贴图）→ sceneSys.dispose（renderer）。
 */
function disposeAll(): void {
  try { animator && animator.killAll(false); } catch (e) { /* 幂等 */ }
  try { disposePieceFactory(); } catch (e) { /* 幂等 */ }
  try { disposeMaterials(); } catch (e) { /* 幂等 */ }
  try { if (sceneSys) sceneSys.dispose(); } catch (e) { /* 幂等 */ }
}

function onFatal(e: unknown): void {
  const err = e as { message?: string; error?: { stack?: string }; reason?: { stack?: string; message?: string } } | null | undefined;
  const msg = (err && err.message) || '初始化失败';
  const detail = (err && err.error && err.error.stack) ||
    (err && err.reason && (err.reason.stack || err.reason.message)) || '';
  if (hud) hud.showFatalError(msg, detail);
  else {
    const ls = document.getElementById('loading-screen');
    const t = ls && ls.querySelector('.loading-text');
    if (t) t.textContent = msg;
  }
  console.error('[MAIN:fatal]', msg, detail);
  trackError(msg, detail);   // H1：本地埋点错误（不上报外部）
}

function onFatalRejection(e: unknown): void {
  const reason = (e as { reason?: { message?: string } } | null | undefined)?.reason;
  onFatal({ message: '未处理的异步错误：' + (reason && reason.message ? reason.message : String(reason)), error: reason });
}

async function boot(): Promise<void> {
  const container = document.getElementById('canvas-container');

  trackEvent('session_start', { viewport: `${window.innerWidth}x${window.innerHeight}` });   // H1 事件

  // HUD 先建，便于显示进度与错误
  hud = createHUD({
    onRestart: doReset,
    onPreviewMove: restoreToMove,   // T-009：单击=恢复；函数内分流联机守卫 / 复盘 seek
    // L2：复盘 / 棋谱导出回调
    onMoveLogDblClick: onMoveLogDblClick,
    onExport: openExportPanelFlow,
    onReviewEnter: () => enterReview(),
    onReviewFirst: () => { if (reviewCtrl) reviewCtrl.first(); },
    onReviewPrev: () => { if (reviewCtrl) reviewCtrl.prev(); },
    onReviewNext: () => { if (reviewCtrl) reviewCtrl.next(); },
    onReviewLast: () => { if (reviewCtrl) reviewCtrl.last(); },
    onReviewTogglePlay: () => { if (reviewCtrl) reviewCtrl.togglePlay(); },
    onReviewExit: () => exitReview(),
    onReviewInterval: (ms: number): void => {
      if (reviewCtrl) reviewCtrl.setInterval(ms);
      saveSettings({ reviewInterval: ms });   // T-009：复盘间隔持久化
    },
    // T-009：昵称 change / 失焦即写本地设置（纯文本，不触网）
    onNetNicknameChange: (value: string): void => { saveSettings({ nickname: String(value || '').slice(0, 24) }); },
    // T-002：联机面板回调（UI 只派发语义动作，逻辑留在 main / net 层）
    onNetRole: (role: string) => netBegin(role as Role),
    // 扫码加入：识别文本 → 房间链接解析 → 自动入房；手动回退 = 走「加入对局」手动贴码流程
    onNetScanText: (text: string) => netHandleScannedText(text),
    onQrScanManualFallback: () => { if (!net.modeRole) netBegin('guest'); },
    onNetOffer: () => { void netOffer(); },
    onNetAnswer: () => { void netAnswer(); },
    onNetConnect: () => { void netConnect(); },
    onNetJoin: () => { void netAcceptJoin(); },
    onNetCopy: () => netCopy(),
    onNetLeave: () => netLeave(),
    onNetClose: () => hud.closeNetPanel(),
    // 浮层被用户关闭：观战码浮层关闭后房主主面板回到已连接视图
    onNetModalClosed: () => {
      if (net.modeRole && net.uiPhase === 'host-code-ready' && net.ready) {
        netRefreshPhase('connected');
        netStatusUpdate();
      }
    },
    // T-003：重连 / 观战码 / 开下一局（观众按钮由 HUD 隐藏，逻辑侧再 gate 一次）
    onNetReconnect: () => { void netReconnect(); },
    onNetSpectator: () => { void netRoomInvite(); },
    onNetNextGame: () => netNextGame(),
    // 快速房间 / 离线链接 / 二维码
    onNetQuickRoom: () => { void netQuickRoom(); },
    // 房间邀请类型切换（对战 / 观战）：重新生成对应链接与二维码（同一房间密钥与信令节点）
    onNetRoomRole: (role: string) => {
      if (role !== 'guest' && role !== 'spectator') return;
      if (!net.roomId || !net.roomSecret) { hud.showToast('请先开启快速房间或离线模式', 'warn', 2.6); return; }
      showQuickRoomPanel(role, !!net.signalTransport);
    },
    // 信令服务下拉：手选节点 / 重新测速（建房后 UI 已锁定，回调里再 gate 一次防绕过）
    onNetBrokerSelect: (url: string) => {
      if (!canRefreshBrokerMenu(net.signalTransport)) { hud.showToast('房间已开启，信令节点已锁定；如需更换请离开对局重建', 'warn', 3); paintBrokerMenu(); return; }
      net.preferredBroker = url;
      paintBrokerMenu();
    },
    onNetSignalProbe: () => { if (canRefreshBrokerMenu(net.signalTransport)) void refreshBrokerMenu(true); },
    onNetOfflineCode: () => {
      const link = netOfflineRoomLink();
      if (!link) { hud.showToast('请先创建对局再生成房间链接', 'warn'); return; }
      hud.openNetPanel();
      showQuickRoomPanel(net.roomShareRole, false);
      hud.showToast('离线手动模式已生成：对方扫码/点链接后按浮层互贴对局码', 'info', 4);
    },
    onNetLinkCopy: (link: string) => { void hud.copyText(link); },
    onNetShare: (link: string) => { void shareRoomLink(link); },
    // T-IM：即时通讯语义回调（UI 只派发，逻辑在 main/net 层）
    onChatSend: (text: string) => netSendChat(text),
    onVoiceSend: (bytes: Uint8Array, ms: number) => netSendVoice(bytes, ms),
    // P2：语音入口意图（悬停/聚焦/按下麦克风）才预热 DTLN，且过设备/网络门控；与身份就绪解耦
    onVoiceIntent: () => preheatSpeechDenoiseOnIntent(),
    onChatConfirmTrust: () => netConfirmChatTrust(),
    onIdentityGenerate: () => identityGenerateMnemonic(),
    onIdentityRestore: (m: string) => identityRestore(m),
    onIdentityRemember: (pin: string, preferBio: boolean) => identityRemember(pin, preferBio),
    onVaultUnlock: (pin: string) => identityQuickUnlock(pin),
    onVaultForget: () => identityForget()
  });
  // T-009：昵称启动回填（HUD 输入框来自设置真源，不再是空框）
  hud.setNetNickname(getSettings().nickname);
  // T-IM：快捷短语 chip + 初始门禁禁用态
  hud.setChatQuickPhrases(CHAT_QUICK_PHRASES);
  hud.setQuickSayVisible(false, false, '');
  hud.setIdentityBadge(null);
  hud.setVaultState(vaultStateSnapshot()); // 保险箱状态：提示本机是否有可快速解锁的身份
  hud.setChatEnabled(false, '请先进入联机对局并设置身份');

  // 全局错误兜底（绝不白屏）
  window.addEventListener('error', onFatal);
  window.addEventListener('unhandledrejection', onFatalRejection);
  // 音频：首个用户手势初始化（SFX 未 init 时 play 静默返回）
  const audioInit = () => {
    SFX.init();
    // 🔴 仅当持久化环境音开关为真才实例化并 start；关闭态不加载任何 ambient 采样床
    if (shouldStartAmbientOnGesture(SFX.isAmbient())) {
      if (!ambience) ambience = new AmbienceSystem();
      if (!ambience._active) ambience.start();
    }
    syncControls();
  };
  window.addEventListener('pointerdown', audioInit, { once: true });
  window.addEventListener('keydown', audioInit, { once: true });

  // H3：页面卸载释放全部 WebGL 资源（几何→材质→renderer 顺序）。
  // BFCache 兜底：若页面被缓存后恢复（persisted=true），直接刷新重开（WebGL 游戏常见做法）。
  window.addEventListener('pagehide', () => {
    flushTelemetry();
    disposeAll();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) window.location.reload();
  });

  try {
    // 图形后端门禁：任一可用即放行（WebGPU 优先，详见 graphicsGate 注释）
    const caps = await graphicsGate();
    console.info('[MAIN:boot] 图形后端探测', caps);

    hud.setLoadingProgress(0.05, '正在搭建秦风棋枰…');
    await raf();

    // 1) 场景 / 相机 / 渲染器 / 灯光 / 视角控制
    // L5：异步渲染器工厂 —— WebGPU 可用则 WebGPURenderer，否则 WebGLRenderer 回退
    sceneSys = await createSceneSystem(container!, {
      onQualityDrop: (fps: number): void => { hud.showToast(`帧率偏低（约 ${fps}fps），已自动降低画质以保障流畅`, 'warn', 3.2); }
    });
    // 棋子检查跟随相机（Phase 1.5）：选中棋子平滑聚焦；T 键切换跟随 / 固定
    followCam = createFollowCamera();
    // T-009：视角三件套启动回填（默认值与出厂态一致，故只在需要时翻转，避免多余动画）
    const bootLs = getSettings();
    if (bootLs.flipView) sceneSys.flipView(BLACK);
    if (bootLs.topView) sceneSys.toggleTopView();
    if (!bootLs.followCam && followCam.enabled) followCam.toggleEnabled();
    hud.setLoadingProgress(0.2, '点亮宫灯与青铜辉光…');
    await raf();

    // 2) 棋盘 + 环境（美术模块）
    getMaterials();                 // 预热材质，供棋子 / 棋盘复用
    boardGroup = createBoard();
    sceneSys.boardGroup.add(boardGroup);
    sceneSys.envGroup.add(createEnvironment());
    hud.setLoadingProgress(0.44, '摆放三十二枚棋子…');
    await raf();

    // 3) 初始局面 + 棋子
    gs = new GameState();
    // —— M4：启动读档恢复（无档 / 坏档 / localStorage 禁用时静默跳过）——
    let restoreToast = null;
    const save = loadSave();
    // T-009：迁移——settings 已有 aiEnabled/difficulty 就绝不覆盖；无键才取旧存档回填一次
    if (save) {
      const migrated = migrateLegacyAiConfig(save);
      aiEnabled = migrated.aiEnabled;
      difficulty = migrated.difficulty;
    } else {
      const s = getSettings();
      aiEnabled = s.aiEnabled;
      difficulty = s.difficulty;
    }
    if (save) {
      const r = restoreFromSave(save);
      if (r.restored) {
        restoreToast = r.full
          ? `已恢复上次对局（第 ${gs.moveNumber} 回合）`
          : '存档校验不一致，已按棋盘局面恢复（走子记录已丢失）';
        hud.setLoadingProgress(0.62, r.full ? '恢复上次对局…' : '按棋盘局面恢复…');
      } else {
        clearGameSave();   // 无法恢复的坏档直接清除，避免每次启动反复报错
      }
    }
    // M4：状态变更钩子（落子 / 悔棋 / 重开 / 结束）。
    // 注意：恢复重放发生在监听器挂载之前，重放触发的 'move' 不会重复写盘。
    gs.on('move', saveGame);
    gs.on('undo', saveGame);
    gs.on('gameover', clearGameSave);
    gs.on('reset', clearGameSave);
    // L2 · E10：外部变更（undo/reset/gameover）强制退出复盘，避免 reviewGs 与 live gs 失同步
    gs.on('undo', exitReviewIfActive);
    gs.on('reset', exitReviewIfActive);
    gs.on('gameover', exitReviewIfActive);

    // L2：复盘状态机（纯逻辑；renderReview 为渲染钩子，定时器用 setTimeout 单拍续期）
    reviewCtrl = new ReviewController({
      getHistory: () => gs.history,
      onChange: renderReview,
      interval: 1000,
      timer: {
        set: (fn, ms) => { reviewTimer = setTimeout(fn, ms); },
        clear: () => { if (reviewTimer != null) { clearTimeout(reviewTimer); reviewTimer = null; } }
      }
    });
    // T-009：复盘间隔回填必须在 reviewCtrl 创建之后（控制器 + HUD 下拉框同源）
    reviewCtrl.setInterval(getSettings().reviewInterval);
    hud.setReviewInterval(getSettings().reviewInterval);

    renderGs = gs;   // L2：显示局面默认 = live gs
    // P4-WIRE-02：`?glb=1` 时先预加载 GLB 模板再建棋（否则首帧会全走程序化）。
    // 失败/超时均**不阻塞**（preloadGlbPieces 内部吞错并返回成功数）⇒ 自动回退程序化。
    if (glbAssemblyEnabled()) {
      hud.setLoadingProgress(0.62, '装配甲胄模型…');
      const n = await preloadGlbPieces([RED, BLACK]);
      console.info('[MAIN:glb] GLB 模板预加载', { ok: n });
    }
    rebuildPieces();
    hud.setLoadingProgress(0.68, '凝聚将 / 帅之气…');
    await raf();

    // 4) 效果层（Juice / Windex）
    effects = createEffects(sceneSys);
    hud.setLoadingProgress(0.8, '校准落子涟漪与将军红光…');
    await raf();

    // 4.5) 战场演出总调度（CombatDirector）
    combatDirector = new CombatDirector({
      animator, sceneSys, effects,
      sfx: SFX,
      boardGroup: sceneSys.boardGroup,
      piecesGroup: sceneSys.piecesGroup,
      // 🔴 2026-12-10 镜头仲裁：follow 态跳过"微推"（会被 followCam.update 覆盖并抖动），
      //   灯光/震动不受影响。用回调而非直接引用，followCam 生命周期独立、无循环依赖。
      isFollowActive: () => !!(followCam && followCam.isFollowing)
    });
    hud.setLoadingProgress(0.84, '布阵士卒冲锋、蓄势、斩击之姿…');
    await raf();

    // 终局 GroupBeat：演出期间由它直接驱动棋子；结算面板在 B2 回调中构建（59 §R5）。
    routSequence = new RoutSequence({
      effects,
      sceneSys,
      getPieces: () => {
        const out: THREE.Object3D[] = [];
        for (let f = 0; f < FILES; f++) for (let r = 0; r < RANKS; r++) {
          const m = pieceMeshes[f]?.[r];
          if (m) out.push(m);
        }
        return out;
      }
    });

    // 5) 输入 + 控件
    input = createInputSystem({
      domElement: sceneSys.renderer.domElement,
      camera: sceneSys.camera,
      piecesGroup: sceneSys.piecesGroup,
      game: inputGame
    });
    controls = createControls({
      restart: doReset,
      undo: doUndo,
      resetView: () => { sceneSys.resetView(); syncControls(); },
      // T-009：视角翻转 / 俯视写本地设置（按钮与快捷键都走这两个 action）
      flipView: () => { sceneSys.flipView(); saveSettings({ flipView: sceneSys.viewSide === BLACK }); syncControls(); },
      toggleTopView: () => { sceneSys.toggleTopView(); saveSettings({ topView: sceneSys.isTopView }); syncControls(); },
      toggleSound,
      toggleAmbient,
      toggleAI,
      setDifficulty,
      // 音量（背景 / 棋子，独立于主音量）— 滑块实时调节
      setAmbientVolume: (v: number) => { try { SFX.setAmbientVolume(v); } catch (e) { /* 忽略 */ } },
      setSFXVolume: (v: number) => { try { SFX.setSFXVolume(v); } catch (e) { /* 忽略 */ } },
      setVoiceVolume: (v: number) => { try { saveSettings({ voiceVol: v }); } catch (e) { /* 忽略 */ } },
      setDanmakuSpeed: (v: number) => { try { saveSettings({ danmakuSpeed: v }); } catch (e) { /* 忽略 */ } },
      toggleFollowCamera,
      resign: doResign,
      toggleNet: () => toggleNetPanel(),
      toggleHelp: (force?: boolean): boolean => hud.toggleHelp(force),   // UI-FIX-123：force=false 供 Esc / 关闭按钮强制关闭
      cancelSelection: () => input.deselect('esc'),
      // L2：复盘快捷键分流（controls._bindKeys 按 isReviewActive 覆盖 ←→⏮⏭ Space Esc）
      reviewEnter: () => enterReview(),
      reviewExit: () => exitReview(),
      reviewFirst: () => { if (reviewCtrl) reviewCtrl.first(); },
      reviewPrev: () => { if (reviewCtrl) reviewCtrl.prev(); },
      reviewNext: () => { if (reviewCtrl) reviewCtrl.next(); },
      reviewLast: () => { if (reviewCtrl) reviewCtrl.last(); },
      reviewTogglePlay: () => { if (reviewCtrl) reviewCtrl.togglePlay(); },
      isReviewActive: () => reviewActive
    });
    // 59 §7.3：Enter 跳过终局演出；snap-to-end 与完整播放共用同一终态函数。
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && routSequence && routSequence.active && !routSequence.completed) {
        e.preventDefault();
        routSequence.skip();
      }
    });

    hud.setLoadingProgress(0.92, '唤醒 AI 心智…');
    await raf();

    // 6) AI 引擎（优先 Worker，失败降级主线程时间切片）
    aiEngine = createAIEngine({
      difficulty,
      onModeChange: (mode, reason) => {
        // D10：大师档仅 worker 开放——engine 降级 sliced 时自动回高手档并同步 UI
        if (mode === 'sliced' && difficulty === 4) {
          difficulty = aiEngine.setDifficulty(3);
          hud.showToast('AI 引擎降级为主线程模式，大师难度不可用，已自动切换为高手', 'warn', 3.0);
        } else {
          hud.showToast(`AI 引擎：${mode === 'worker' ? '独立线程' : '主线程时间切片'}${reason ? '（' + reason + '）' : ''}`, 'info', 2.4);
        }
        if (controls) controls.setMasterAvailable(mode !== 'sliced');
        syncControls();
      }
    });
    hud.setLoadingProgress(1.0, '红方先行');
    await raf();
    await raf();

    // 迷阵运行时（只增分流：默认 requestedMode='xiangqi'，不触发转场、不改默认首屏）
    flipRuntime = new FlipRuntime(createFlipRuntimeHooks({
      FILES, RANKS, RED, BLACK,
      getGs: () => gs,
      setGs: (v: GameState) => { gs = v; },
      setRenderGs: (v: GameState) => { renderGs = v; },
      getPieceMeshes: () => pieceMeshes,
      setPieceMeshes: (v: (THREE.Object3D | null)[][]) => { pieceMeshes = v; },
      getGameOver: () => gameOver,
      getSceneSys: () => sceneSys,
      getEffects: () => effects,
      getHud: () => hud,
      getInput: () => input,
      getNet: () => net,
      getCombatDirector: () => combatDirector,
      getRoutSequence: () => routSequence,
      getFlipRuntime: () => flipRuntime,
      getModeRegistry: () => modeRegistry,
      getAiEnabled: () => aiEnabled,
      getDifficulty: () => difficulty,
      getHumanSide: () => humanSide,
      getNetModeRole: () => net.modeRole,
      getMySeat: () => (net.modeRole === 'host' || net.modeRole === 'guest' ? net.modeRole : null),
      getSeatColor: (seat: 'host' | 'guest') => (net.matchSession?.redSeat() === seat ? RED : BLACK),
      sendPeer: (text: string) => !!(net.peer && net.peer.send(text)),
      fanoutSpectators: (text: string) => { for (const sp of net.spectators) if (sp.ready) sp.peer.send(text); },
      netMode,
      netClearUndoPending,
      resetSharedStage,
      clearXiangqiVisualCache: () => {
        // 只摘主入口引用，网格仍由 flipRuntime.xiangqiCache 持有；
        // 否则陷棋终局演出 / LOD / 将军环会写已摘下的象棋缓存棋子。
        pieceMeshes = [];
      },
      syncControls: () => syncControls(),
      onFlipGameOver,
      hudHideGameOver: () => hud.hideGameOver(),
      toWorld,
      resetPiecePresentation,
      hardHideSummons,
      rebuildPieces,
      updateCheckRing,
      getCurrentLodFar: () => currentLodFar,
      setCurrentLodFar: (v: boolean | null) => { currentLodFar = v; },
      createGameState: (firstSide: string) => new GameState(undefined, firstSide)
    }), buildFlipRuntimeDeps(), pieceFrameDeps);

    // 注册玩法会话并接好功能菜单（全局菜单从此只依赖 ModeSession 契约）
    registerModeSessions();

    // 初始 HUD 同步
    hud.syncAll(gs, {});
    updateCheckRing();
    syncControls();
    if (controls) controls.setMasterAvailable(aiEngine.mode !== 'sliced');   // D10：同步大师档可用态（unknown/worker 开放）
    hud.startTimer();
    SFX.play('start');
    openingAnimation();

    // T-05：联机自救监听（online / 回到前台 → 自动重连）
    startNetLiveness();
    // T-51 ⑦：协商等待超时/取消只撤本地挂起并给结论，不改协议
    startNegotiateWaitBridge();

    // 主循环
    startLoop();

    // 淡出加载界面
    hud.hideLoading(320);
    // M4：读档恢复提示（遮罩淡出后可见）
    if (restoreToast) hud.showToast(restoreToast, 'info', 3.4);

    // 房间链接 / 扫码：点开即进入对应角色（身份异步旁路，不阻塞连接）
    const incomingLink = currentRoomLink();
    if (incomingLink) enterFromRoomLink(incomingLink);
    else {
      // 页面刷新恢复：URL hash 已被入房时消费，改从 sessionStorage 恢复房间坐标与本机角色
      // S5：旧 v1 记录含明文 sec，直接丢弃；v2 记录无 sec，凭据从不可导出密钥保险箱异步取回
      try { sessionStorage.removeItem(LEGACY_RESUME_STORAGE_KEY); } catch (e) { /* 忽略 */ }
      let resumeRaw: unknown = null;
      try { resumeRaw = JSON.parse(sessionStorage.getItem(RESUME_STORAGE_KEY) || 'null'); } catch (e) { /* 坏数据忽略 */ }
      const resume = planResumeEntry(resumeRaw, Date.now());
      if (resume.kind === 'expired') clearResumeRecord();
      else if (resume.kind === 'resume') {
        const sec = await unwrapSignalSecret(resume.record.rid).catch(() => null);
        const link = resumeRecordToLink(resume.record, sec);
        if (link) enterFromRoomLink(link, resume.role);
        else { clearResumeRecord(); hud.showToast('房间凭据已失效，请重新扫码或打开新链接', 'warn', 3.6); }
      }
    }

    // 调试句柄
    window.__game = {
      // T-006：复位会换 gs 实例，调试句柄必须 getter 实时跟随，否则 QA 仍读到旧残局棋盘。
      THREE, get gs() { return gs; }, sceneSys, effects, animator, aiEngine, input, hud, controls, SFX,
      get flipRuntime() { return flipRuntime; },
      get gameMode(): GameModeId { return flipRuntime?.requestedMode ?? 'xiangqi'; },
      switchMode: (m: GameModeId) => flipRuntime?.switchMode(m),
      flipDebug: () => flipRuntime?.debugSnapshot() ?? null,
      // ambience 由首个用户手势惰性创建（audioInit），此处用 getter 实时反映，
      // 避免 __game 在 boot 时快照到 null 后永远读不到实例。
      get ambience() { return ambience; },
      recipes,
      combatDirector, followCam, computeFollowFitRadius,
      get routSequence() { return routSequence; },
      skipRout: () => { if (routSequence && routSequence.active && !routSequence.completed) routSequence.skip(); },
      applyMove, rebuildPieces, doReset, doUndo, doResign, toggleAI, setDifficulty, previewMove,
      restoreToMove,   // T-009：棋谱跳步恢复（QA 真机直接调用 / 断言）
      // T-002：联机调试句柄（QA 双标签 / 权限断言用；不写 UI 状态）
      get net() { return { ...net, queue: net.queue.slice(), spectators: net.spectators.map(s => ({ id: s.id, ready: s.ready, uid: s.uid })) }; },
      // A6：IM 运行时只读投影（脱敏：绝不暴露身份私钥 / 会话密钥，只给联机探针可观测状态）
      get imDebug() {
        return {
          hasIdentity: !!im.identity,
          uidShort: im.identity?.uidShort ?? null,
          chatSessionReady: !!im.chatSession?.isReady,
          sas: im.chatSession?.sasCode ?? null,
          storeSize: im.chatStore.size(),
          conversationId: im.conversationId,
          trustedCount: im.trustedUids.size
        };
      },
      netBegin, netLeave, netOffer, netAnswer, netConnect, toggleNetPanel,
      // T-006：帧泵可观察 / 可手动驱动，供 QA 验证「无 done() 也能消费队列」。
      flushNetQueue, pumpNetQueueFrame, shouldPumpNetQueue,
      // T-003：真源/战绩/重连/观战/轮红调试句柄（QA 只读断言用）
      netReconnect, netRoomInvite, netAcceptJoin, netNextGame, netResign, netExchangeScore,
      netRequestUndo, netClearUndoPending, undoSend, undoRequestCtx,
      // 网络诊断：控制台执行 __game.netDiagText() 复制文本给我，无需抓包
      netDiagSnapshot: () => netDiag.snapshot(),
      netDiagText: () => netDiag.formatText(),
      applySnapshotWire, startNextGameLocal, seatOwnerName,
      get gameIndex() { return net.matchSession ? net.matchSession.gameIndex : null; },
      get redSeat() { return net.matchSession ? net.matchSession.redSeat() : null; },
      get scoreboard() { return net.matchSession ? net.matchSession.scoreboard() : null; },
      get scoreDigest() { return net.matchSession ? net.matchSession.digest() : null; },
      get snapshot() { return net.matchSession && net.matchSession.buildSnapshot(gs); },
      toggleFollowCamera, saveGame, clearGameSave,   // M4：QA 调试存档读写
      reviewCtrl, get renderGs() { return renderGs; }, enterReview, exitReview, // L2：QA 复盘调试（reviewGs / 状态机）
      get reviewGs() { return reviewGs; },
      get reviewActive() { return reviewActive; },
      // Phase 3 · 可观测性基线（docs/fight/63 §6.2 / §7.5.2）：仅 ?debug 返回实测值。
      // calls/tris 是 renderer.info 的单帧累计快照，必须与 quality/backend 同读；
      // pass 口径未统一前，不可直接与 dc 260 / 满盘 217,200 tri 对比。
      stats: () => {
        if (!telemetryDebugEnabled()) return null;
        const info = sceneSys?.renderer?.info;
        return {
          backend: sceneSys?.backend ?? 'unknown',
          quality: sceneSys?.qualityLevel ?? null,
          qualityDegraded: sceneSys?.qualityDegraded ?? null,
          calls: info?.render?.calls ?? null,
          tris: info?.render?.triangles ?? null,
          geometries: info?.memory?.geometries ?? null,
          textures: info?.memory?.textures ?? null,
          programs: Array.isArray(info?.programs) ? info.programs.length : null,
          // L6 阴影按需更新（ADR 66 §4 可观测契约）：供 L2 探针断言「不漏触发/不误触发」
          shadowOnDemand: sceneSys?.shadowOnDemand ?? null,
          shadowUpdates: sceneSys?.shadowUpdates ?? null,
          shadowSkips: sceneSys?.shadowSkips ?? null,
          shadowCasters: sceneSys?.shadowCasters ?? null,
          shadowInvalidations: sceneSys?.shadowInvalidations ?? null,
          shadowIdleHz: sceneSys?.shadowIdleHz ?? null,
          timestamp: Date.now()
        };
      }
    };
    started = true;

    // H1：启动完成探针（TTI）+ 首局事件
    trackEvent('tti', { ms: elapsedMs(), backend: sceneSys.backend });
    trackEvent('game_start', { aiEnabled, difficulty });
  } catch (err) {
    // 图形门禁失败：精准指引 + 诊断链接已在 graphicsGate 内构造，直接透传给加载屏，
    // 不走通用 onFatal（否则 links / detail 丢失，且会被当成未分类错误）。
    const gerr = err as Partial<GraphicsGateError> | null | undefined;
    if (gerr?.kind === 'graphics-gate') {
      const msg = ((err as Error)?.message) || '当前浏览器不支持 3D 渲染';
      const detail = gerr.detail || '';
      const links = gerr.links || [];
      if (hud) hud.showFatalError(msg, detail, links);
      trackError('graphics_gate_failed', msg);
      console.error('[MAIN:boot] 图形门禁未通过', msg);
      return;
    }
    onFatal({ message: ((err as Error) && (err as Error).message) || '初始化失败', error: err });
  }
}

// ---------------------------------------------------------------------------
// T1 · 战场环境音张力五因子（每帧计算，喂给 AmbienceSystem.updateTension）
// 注意：ambience 的 materialAdv 以 /18 归一，故此处用「独立归一子力表」而非
// constants.PIECE_VALUE（后者 KING=100000 会直接打爆归一尺度）。归一后：
//   兵=1 / 士象=1.5 / 炮=3 / 马=3.5 / 车=5 / 将=0（将不计入，避免被吃瞬间异常）
// ---------------------------------------------------------------------------

const _TENSION_MAT: Record<string, number> = {
  [PT.KING]: 0, [PT.ADVISOR]: 1.5, [PT.ELEPHANT]: 1.5,
  [PT.CANNON]: 3, [PT.HORSE]: 3.5, [PT.ROOK]: 5, [PT.PAWN]: 1
};

function computeTensionState(): { materialAdv: number; pieceCount: number; inCheck: boolean; recentCaptures: number; enemyAdvancement: number } | null {
  const g = renderGs || gs;
  if (!g || !g.board) return null;
  let redMat = 0, blackMat = 0, pieceCount = 0, enemyAdv = 0;
  const enemySide = g.sideToMove === RED ? BLACK : RED;
  g.board.forEach((p, _f: number, r: number) => {
    pieceCount++;
    redMat += p.side === RED ? (_TENSION_MAT[p.type] || 0) : 0;
    blackMat += p.side === BLACK ? (_TENSION_MAT[p.type] || 0) : 0;
    // 敌方推进度：敌方棋子越过河界越深越高（0..1，河在 rank 4/5 之间）
    if (p.side === enemySide) {
      const adv = enemySide === RED ? r : (9 - r);
      if (adv > enemyAdv) enemyAdv = adv;
    }
  });
  const recent = g.history.slice(-6).filter((h) => h && h.captured).length;
  const inCheck = g.status === 'check' || g.status === 'checkmate';
  return {
    materialAdv: redMat - blackMat,
    pieceCount,
    inCheck,
    recentCaptures: recent,
    enemyAdvancement: enemyAdv / 9
  };
}

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------

function startLoop(): void {
  let last = performance.now();
  let loopErrCount = 0;
  let lastLoopErrAt = 0;
  let idleFrame = 0;
  // T-IM 看门狗：每 ~1s 幂等重驱 chat 握手，兜住"首帧在通道 open 前被丢弃"的时序死锁。
  let chatHandshakeAt = 0;
  // T-011：悔棋按钮刷新的"busy 下降沿"影子状态。
  // 根因：走子收尾 done() 在 CombatDirector 的 onComplete 内触发，此刻 _state 尚未归 IDLE，
  // isBusy 仍为 true ⇒ canRequestUndo 因 busy 拒绝 ⇒ 按钮被刷灰；随后 _state 归 IDLE 但无人再刷新。
  // 这里在每帧检测 busy 由 true→false 的下降沿，补一次 syncControls()（同构 T-007 的墙钟兜底）。
  let prevUndoBusy = false;
  // 弹幕/战绩阵营色由 gameIndex 唯一真源驱动：任何路径（象棋下一局 / flip-next / 重连 / 切玩法）
  // 只要 gameIndex 变化即同步一次，杜绝再漏某条新局路径。
  let prevChatSeatGi: number | null = null;
  function frame(now: number): void {
    const lastMs = last;
    last = now;
    try {
    const chatSeatGi = net.matchSession?.gameIndex ?? null;
    if (shouldSyncChatSeats(chatSeatGi, prevChatSeatGi)) {
      prevChatSeatGi = chatSeatGi;
      syncChatSeats();
    }
    // T-IM 握手看门狗：联机态且尚未 ready 时每秒幂等重发缓存握手帧，直到会话就绪。
    // 会话一旦 ready，driveChatHandshake 内全部跳过，零开销。
    const handshakeDue = now - chatHandshakeAt > 1000;
    if (handshakeDue) {
      const handshakeLastAt = chatHandshakeAt;
      chatHandshakeAt = now;
      if (shouldDriveChatHandshake(now, handshakeLastAt, {
        modeRole: net.modeRole,
        identity: im.identity,
        chatSessionNotReady: !!(im.chatSession && !im.chatSession.isReady),
        anySpectatorChatNotReady: net.spectators.some(s => s.chatSession && !s.chatSession.isReady)
      })) driveChatHandshake();
    }
    // ★ timeScale 集成：hitstop 期间 worldDt=0 ⇒ 世界冻（补间/粒子/相机）；屏震走墙钟 rawDt
    // 🔴 59 §7.2：终局 GroupBeat 直接驱动棋子，角色世界时间归零；粒子/旗/光尘另走 envDt。
    const routActive = !!(routSequence && routSequence.active);
    const routHold = !!(routSequence && routSequence.hold);
    const { dt, effectiveDt, worldDt, charDt, envDt } =
      planFrameTiming(now, lastMs, animator.timeScale, routActive);
    if (routActive) routSequence!.update(dt);
    updateTweens(worldDt);               // 方案 b：timeScale 已在此处读取，animator 内部不再二次乘
    // 阶段三待机微动：遍历全部棋子施加轻量呼吸 / 摆臂（移动中自动让位）
    const tIdle = now / 1000;
    const sel = input ? input.getSelection() : null;
    const selMesh = sel ? sel.mesh : null;
    idleFrame++;
    // 阶段 3 / T-50（D1=A）：逐棋子动画唯一真源在 animatePieceFrame。
    // 迷阵态由 flipRuntime.tick() 共用同一入口驱动 4×8 明棋；象棋态在此走 9×10 网格。
    if (!activeBehavior().drivesOwnIdleFrame()) {
      // P5：复用同一帧上下文对象（只改 file/rank/index 与共享时间片），消除每帧 ~90 次对象/闭包分配
      if (!_pieceFrameCtx) {
        _pieceFrameCtx = buildPieceFrameContext({
          file: 0, rank: 0, index: 0, selMesh: null, turnSide: undefined, board: null,
          tIdle: 0, idleFrame: 0, charDt: 0, effectiveDt: 0, farView: false, routHold: false, routOwned: null,
          deps: pieceFrameDeps
        });
      }
      const fc = _pieceFrameCtx;
      fc.selMesh = selMesh; fc.turnSide = gs.sideToMove; fc.board = gs.board;
      fc.tIdle = tIdle; fc.idleFrame = idleFrame; fc.charDt = charDt; fc.effectiveDt = effectiveDt;
      fc.farView = sceneSys ? !!sceneSys.farView : false;
      fc.routHold = routHold; fc.routOwned = routHold ? _routOwnedPiece : null; fc.deps = pieceFrameDeps;
      for (let f = 0; f < FILES; f++) {
        if (!pieceMeshes[f]) continue;
        for (let r = 0; r < RANKS; r++) {
          const pm = pieceMeshes[f]![r];
          fc.file = f; fc.rank = r; fc.index = f * RANKS + r;
          animatePieceFrame(pm, fc);
        }
      }
    }
    // 🔴 阶段 A：运行时顺序断言（每帧一次，失败只告警不改语义；由 orderGuard 提供判据）
    //   #101 D-2：正常帧 ok===true 不再刷 warn；仅在**违规状态翻转时**告警一次，避免每帧刷屏。
    {
      const ord = assertRuntimeOrder();
      if (!ord.ok && !animOrderWarned) {
        console.warn('[ANIM-ARCH] 调用顺序违规（tickIdle → L2.5 → mixer → 状态分支）:', ord.detail);
        animOrderWarned = true;
      } else if (ord.ok) {
        animOrderWarned = false;
      }
    }
    // OQ-6：仅对当前选中棋子播放专属待机音（被吃/移动中跳过，避免抢拍）
    if (selMesh && !selMesh.userData._busy) {
      idleSoundTimer -= dt;
      if (idleSoundTimer <= 0) {
        SFX.idle(selMesh.userData.pieceType, { faction: selMesh.userData.pieceSide });
        idleSoundTimer = IDLE_SOUND_INTERVAL;
      }
    } else {
      idleSoundTimer = 0;
    }
    // P5：回合泵时间片对象复用（同上，零每帧分配 + 稳定 routOwned 引用）
    if (!_aiPumpTiming) {
      _aiPumpTiming = { tIdle: 0, idleFrame: 0, charDt: 0, effectiveDt: 0, farView: false, routHold: false, routOwned: null };
    }
    _aiPumpTiming.tIdle = tIdle; _aiPumpTiming.idleFrame = idleFrame;
    _aiPumpTiming.charDt = charDt; _aiPumpTiming.effectiveDt = effectiveDt;
    _aiPumpTiming.farView = sceneSys ? !!sceneSys.farView : false;
    _aiPumpTiming.routHold = routHold; _aiPumpTiming.routOwned = routHold ? _routOwnedPiece : null;
    pumpAI(dt, _aiPumpTiming);                       // 回合泵：rawDt（不冻回合泵）；迷阵态同帧时间片由此透传
    pumpNetQueueFrame();              // T-006 兜底：无 done() 也能按帧消费对端来步队列
    // 协商看门狗：链路一旦不在线，立即撤销所有挂起的悔棋 / 玩法切换协商，不依赖断线事件必达
    if (netMode() && (net.undoPending || flipRuntime?.hasPendingNegotiation() || flipRuntime?.hasVisibleNegotiateUI())) {
      const linkAlive = !!(net.peer?.isOpen && net.ready && !net.halted && !net.disconnected);
      if (!linkAlive) netUndoAbortOnDisconnect();
    }
    // T-011 兜底：演出 busy 的下降沿补刷按钮，治"走完子按钮永久灰"。
    // 与 undoRequestCtx().busy 同源，确保判定和刷新引用同一个信号，避免两处口径漂移。
    const undoBusyNow = !!animator?.isBusy || !!(combatDirector && combatDirector.isBusy) || aiBusy;
    if (shouldRefreshUndoOnBusyFall(prevUndoBusy, undoBusyNow)) syncControls();
    prevUndoBusy = undoBusyNow;
    tickFps(dt);                      // H1：fps_bucket 探针（墙钟，与 scene._trackFps(rawDt) 同口径）
    if (input) input.update();        // 悬停射线（rawDt）
    if (effects) effects.update(envDt);  // 粒子/涟漪/旗/光尘走 envDt；死寂窗仍推进
    if (sceneSys) {
      // L4a/L4b：busy/selected/复盘期间冻结距离评估与 LOD 切换（防动画中抖动）
      sceneSys.setInteractionBusy(!!selMesh || animator.isBusy || reviewActive);
      sceneSys.update(worldDt, dt);    // 第2参 rawDt：屏震/FPS 走墙钟
    }
    // 河界文字跟随相机实际所在侧翻转（不是 viewSide：它在相机 tween 第 0 帧就变）。
    // 放在 sceneSys.update 之后，用本帧 controls.update 后的真实相机位。
    if (boardGroup && sceneSys && sceneSys.camera && sceneSys.controls) {
      boardGroup.userData.updateRiverText?.(sceneSys.camera, sceneSys.controls.target);
    }
    // L4b：按节流后的远景状态切换棋子几何档位（内部再查 busy/selected）
    applyLodByDistance();
    // 跟随相机：scene.update 之后（拿到 controls.update 后的真实相机位）、render 之前
    // 第4参 rawDt：跟随仍走 envDt（hitstop 冻结演出），但 done 之后的回中走墙钟，不受 timeScale 牵连。
    if (followCam && sceneSys) followCam.update(envDt, sceneSys.camera, sceneSys.controls, dt);
    // C2（ADR-2）：每帧把相机 world pos/朝向喂给 AudioListener（PannerNode HRTF 定位）。
    // 仅当 SFX 已就绪且 hasPanner3D 时生效；Safari 回退 StereoPanner（标量 pan）不受影响。
    if (sceneSys && SFX && SFX._internals && SFX._internals.setListener && SFX._internals.hasPanner3D) {
      const cam = sceneSys.camera;
      if (cam) {
        cam.getWorldDirection(_listenerFwd);
        SFX._internals.setListener(cam.position, _listenerFwd, cam.up);
      }
    }
    // T1 · 战场环境音：每帧喂养张力五因子（首个手势后才存在）。
    // 若 start() 因 AudioContext 恢复竞态未成功，这里每帧重试直到 _active。
    if (SFX.isAmbient() && SFX._internals && SFX._internals.ready) {
      if (!ambience) ambience = new AmbienceSystem();
      if (!ambience._active) ambience.start();
      if (ambience._active) ambience.updateTension(computeTensionState(), dt);
    }
    if (sceneSys) sceneSys.render();
    if (hud) hud.updateTimer();
    } catch (err) {
      // WebGPU 阴影目标失效（depthTexture=null）会让每帧 render 被跳过 ⇒ 棋盘假卡死；
      // 首次命中即关闭阴影投影并自愈，DOM 与棋盘交互立即恢复。
      const msg = `${err && typeof err === 'object' && 'message' in err ? (err as { message?: unknown }).message : ''} ${String(err)}`;
      if (shouldRecoverShadowOnLoopError(msg) && sceneSys) {
        sceneSys.recoverFromShadowError?.();
        try { sceneSys.render(); } catch (e) { console.warn('[MAIN:loop] 阴影自愈后首帧仍异常', e); }
      }
      // 主循环绝不能因单帧异常停摆：记录但继续调度下一帧。
      loopErrCount++;
      const t = performance.now();
      if (shouldLogLoopError(t, lastLoopErrAt)) {   // 去抖：同类错误 3s 内只报一次，避免每帧刷屏
        lastLoopErrAt = t;
        console.error('[MAIN:loop] 主循环单帧异常（已跳过该帧，循环继续）', { loopErrCount }, err);
      }
    } finally {
      requestAnimationFrame(frame);
    }
  }
  requestAnimationFrame(frame);
}

// 启动
boot();

// ---------------------------------------------------------------------------
// L1 PWA · Service Worker 注册（release-ops-lead）
// 仅在支持 SW 的环境注册；注册失败不阻塞游戏。注册时显式传 scope '/'，
// 保证 SW 接管整站根路径（manifest scope 同此）。
// ---------------------------------------------------------------------------
if ('serviceWorker' in navigator) {
  // window 'load' 之后注册，避免与首屏资源争抢
  window.addEventListener('load', () => {
    // S3 兜底：updateViaCache:'none' 让 SW 脚本与 importScripts 更新不使用 HTTP 缓存（配合 CF Respect Existing Headers / Bypass 规则）
    navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' })
      .then((reg) => {
        // 仅调试可观察；正式可静默
        if (window.console && console.info) console.info('[MAIN:sw] registered, scope=', reg.scope);
      })
      .catch((err) => {
        // 注册失败不应影响游戏（SW 是渐进增强）
        if (window.console && console.warn) console.warn('[MAIN:sw] register failed', { message: err && err.message }, err);
      });
  });
}
