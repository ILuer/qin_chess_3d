/**
 * src/flipRuntime.ts —— 「秦风·陷棋」玩法运行时（只增不改，main.ts 仅做分流）
 *
 * 职责：
 *  - 陷棋态的唯一状态源（FlipState）、32 枚井盖与明棋网格同步
 *  - 翻棋（lazy draw）：单机 CSPRNG / 联机哈希链双揭示
 *  - 悔棋下限（§1.4）：flipNo 单调不回退、不跨越最近翻棋
 *  - 盲性 AI、联机封闭协议、观众白名单扇出、棋盘翻转转场
 *
 * 红线：
 *  - 默认 boot 不进入本模块，不触发转场；默认场景逐项不变。
 *  - 井盖网格不携带 type/side/id；公开视图是 AI / 观众 / 快照唯一入口。
 */
// A4：舞台/界面实现经构造期注入（flipStagePort 端口），本文件不再 import render/* 或 ui/* 模块
import type {
  FlipRuntimeDeps, FlipStageDeps, FlipUiDeps, FlipConsentDialog,
  FlipPieceFrameTiming, FlipPieceFrameContext, FlipSiloBatch, FlipSiloHandle
} from './core/flip/flipStagePort.ts';
import { decideFlipAction } from './ai/flipEngine.ts';
import { createFlipChain, chainTipHex, hexToBytes, bytesToHex, ChainVerifier, type FlipChain } from './net/flipChain.ts';
import { encodeFlipWire, decodeFlipWire, isFlipWireText, flipWireSeat, type FlipWire } from './net/flipWire.ts';
import { peerSeatOf as policyPeerSeatOf } from './net/wireSeatPolicy.ts';
import {
  FLIP_CELLS, flipFromIndex, flipToWorld, flipFromWorld, flipOpposite,
  type FlipCoord, type FlipPiece, type FlipSide
} from './core/flip/constants.ts';
import { setCoordMapper } from './core/constants.ts';
import { FlipBoard } from './core/flip/board.ts';
import { derivePool } from './core/flip/pool.ts';
import { drawIndexChain, drawIndexLocal } from './core/flip/draw.ts';
import { projectPublicView, publicViewHash, assertPublicView, serializePublicView, type FlipPublicView } from './core/flip/publicView.ts';
import { computePreMoveHash, matchesPreMoveHash } from './core/flip/moveHash.ts';
import { canFlipDarkCell, explainIllegalFlip, generateFlipMoves, type FlipMove } from './core/flip/rules.ts';
import { isSpectatorReadOnly } from './core/flip/spectatorPolicy.ts';
import { FlipState, type FlipAction } from './core/flip/state.ts';
import { checkUndoFloor, maxUndoSteps } from './core/flip/undo.ts';
import { undoConsensusFor } from './core/undoConsensus.ts';
import { DEFAULT_MODE_ID, normalizeMode, type GameModeId } from './core/defaultMode.ts';
import type { FlipDomPort } from './core/flip/flipDomPort.ts';
// 阶段 2d / T-48：统一玩法运行时 5 端口契约
import type { StagePort, CombatPort, NetPort, AiPort, UiPort, GameModeRuntime } from './core/gameModeRuntime.ts';
// G-03 / T-21：终局/认输/重开/第二回合纯策略（行为断言取代源码文本扫描）
import { planChainTipReply } from './core/flip/endgameFlow.ts';
// G-03a / T-G03a：终局/认输/重开/第二回合动作工厂（薄壳委托，导出行为断言取代源码文本扫描）
import {
  createFlipEndgameActions, type FlipEndgameActions, type FlipEndgameDeps
} from './core/flip/endgameRuntime.ts';
// 阶段 2 / T-26 + G-03b：玩法切换 / 卡死转场自愈 / 联机协商前置门禁纯决策
import {
  nextModeFromActive, planTransitionRecovery, isSameModeRestart,
  canProposeModeSwitch, shouldReenterSwitch,
  planSwitchMode, runStuckTransitionRecovery, canAcceptModeProposal, applyEnterFlipWiring,
  planModeSwitchPresentation, mountTargetBoard
} from './core/flip/modeSwitchPolicy.ts';
// G-03b：落子前哈希 / 走法帧 / 选中接线纯策略
import { planCommitPreHash, planCommitWire, applyFlipSelection } from './core/flip/commitPolicy.ts';
// G-03b：chain-tip 验证器与复位保留纯策略
import { planChainTipLock, planStartNetChainVerifiers, planFlipIntentGate, planChainRevealGate } from './core/flip/wiringPolicy.ts';
import { planChainLifecycle, planChainVerifyFailure } from './core/flip/chainLifecyclePolicy.ts';

// 阶段 2d / T-48：27 hook 按职责收为 5 端口（结构兼容，调用点零改动）
export interface FlipRuntimeHooks extends StagePort, CombatPort, NetPort, AiPort, UiPort {
  /** A4：陷棋 DOM 端口（可注入；缺省回退 ui/flipDomView 的浏览器实现，运行时不再直连 document） */
  getFlipDom?(): FlipDomPort | null | undefined;
}

type Snapshot = { board: FlipBoard; captured: FlipPiece[]; sideToMove: FlipSide; actions: FlipAction[] };
type FlipEndReason = { winner: FlipSide; loser: FlipSide; by: 'rout' | 'resign' };

const UNDO_FLOOR_TOAST = '最近一步是翻棋，不能悔棋——翻棋结果不可撤回';
const CHAIN_SEED_KEY = 'qin-flip-chain-seed-v1';
/** C2/N2：陷棋悔棋协商应答超时（与象棋 UNDO_REPLY_TIMEOUT_MS 同口径 20s）——对端不答自动解锁 */
export const FLIP_UNDO_REPLY_TIMEOUT_MS = 20_000;

function sideName(s: FlipSide): string { return s === 'r' ? '红方' : '黑方'; }

export class FlipRuntime implements GameModeRuntime {
  readonly id: GameModeId = 'flip';
  readonly hooks: FlipRuntimeHooks;
  /** 当前画面是否为陷棋（boot 默认 false） */
  active = false;
  /** 房间级玩法契约（默认象棋；来源契约见 core/defaultMode.ts） */
  requestedMode: GameModeId = DEFAULT_MODE_ID;
  state: FlipState | null = null;

  /** 玩法资源池常驻缓存：切换只摘挂节点，不销毁/不重建（消除切回象棋卡顿） */
  private xiangqiCache: { boards: any[]; pieces: any[] } | null = null;
  private flipBoardCache: any = null;

  private siloGroup: any = null;
  private siloBatch: FlipSiloBatch | null = null;
  private silos = new Map<number, FlipSiloHandle>();
  private pieceMeshes = new Map<number, any>();
  private snapshots: Snapshot[] = [];
  private selected: { file: number; rank: number; side: FlipSide; mesh: any; moves: any[] } | null = null;
  /** 棋盘翻转转场中；ModeSession.isBusy() 依赖它做全局菜单重入守卫 */
  transitioning = false;
  /** A2-2 / D2=A：当前转场跳过监听的幂等卸载句柄（转场结束即清） */
  private detachTransitionSkip: (() => void) | null = null;
  private aiCooldown = 0;
  private aiBusy = false;
  private flipBusy = false;
  /** 认输终局原因（FlipState.status() 只判溃散，不含认输语义） */
  private endReason: FlipEndReason | null = null;
  /** 本局终局浮层已上报标记（防 B2/演出收尾或竞态重复弹回） */
  private gameOverReported = false;

  // —— 联机哈希链状态 ——
  private myChain: FlipChain | null = null;
  /** 本局哈希链归属 gameIndex（幂等建链与跨局隔离的唯一真源） */
  private myChainGameIndex: number | null = null;
  /** 已收到的对端 chain-tip 归属 gameIndex（防跨局复用旧局验证器） */
  private peerTipGameIndex: number | null = null;
  /** 本局最后一次向对端发布过的链尖（通道打开时补齐重发判据） */
  private publishedTip: string | null = null;
  private publishedTipGi: number | null = null;
  private verifiers: { host: ChainVerifier | null; guest: ChainVerifier | null } = { host: null, guest: null };
  private tips: { host: string | null; guest: string | null } = { host: null, guest: null };
  private reveals = new Map<number, { host: string | null; guest: string | null }>();
  private pendingIntents = new Map<number, FlipCoord>();
  private modeProposal: { mode: GameModeId; from: string } | null = null;
  private flipUndoPending: { requester: 'host' | 'guest'; baseLen: number; steps: number } | null = null;
  /** C2/N2：悔棋协商看门狗（对端不答 20s 自动撤回/解除，防止 pending 永驻锁盘） */
  private flipUndoTimer: ReturnType<typeof setTimeout> | null = null;
  /** A4/A5：协议违规停局信号（由 handleWire 统一回传给 main → netHalt），处理中短暂存在 */
  private haltSignal: string | null = null;
  /** 观众只读公开视图（由 flip-public-state 驱动，不持有私有 FlipState） */
  private spectatorView: FlipPublicView | null = null;

  // —— UI 元素 ——
  private btnMode: HTMLElement | null = null;
  private flipStatus: HTMLElement | null = null;
  private consentDialog: FlipConsentDialog;
  /** A4：舞台/界面依赖（构造期注入一次；热路径 this.stage.xxx 单态调用） */
  private readonly stage: FlipStageDeps;
  private readonly ui: FlipUiDeps;
  /** P5 同款：陷棋态逐子帧上下文对象复用（每帧只改 file/rank/index 与共享时间片，零对象分配） */
  private _pieceFrameCtx: FlipPieceFrameContext | null = null;
  /** 复用默认时间片对象（timing 缺省时不再每帧新建） */
  private readonly _defaultTiming: FlipPieceFrameTiming = { tIdle: 0, idleFrame: 0, charDt: 0, effectiveDt: 0, farView: false, routHold: false, routOwned: null };
  /** 预计算 index → { file, rank, frameIndex }（每帧每子不再重复 flipFromIndex/pieceFrameIndex） */
  private _coordTable: Array<{ file: number; rank: number; frameIndex: number }> = [];
  /** G-03a / T-G03a：终局/认输/重开/下一局动作委托 */
  private readonly endgame: FlipEndgameActions;

  /** 逐棋子帧动画真实渲染依赖（由 main.ts 装配后注入，与象棋态共用同一实例） */
  pieceFrameDeps: any = null;
  private pieceIdleFrame = 0;

  constructor(hooks: FlipRuntimeHooks, deps: FlipRuntimeDeps, pieceFrameDeps?: any) {
    if (!deps || !deps.stage || !deps.ui) throw new Error('FlipRuntime 需要注入 FlipRuntimeDeps（stage/ui）');
    this.hooks = hooks;
    this.stage = deps.stage;
    this.ui = deps.ui;
    this.pieceFrameDeps = pieceFrameDeps ?? null;
    this.consentDialog = this.ui.createConsentDialog({
      onAccept: () => this.respondModeProposal(true),
      onReject: () => this.respondModeProposal(false)
    });
    this.endgame = createFlipEndgameActions(this.makeEndgameDeps());
    this.initUI();
  }

  /** 宿主私有状态的窄适配面：所有读写实时落到本实例，不缓存快照 */
  private makeEndgameDeps(): FlipEndgameDeps {
    const self = this;
    return {
      hooks: self.hooks,
      getActive: () => self.active,
      getTransitioning: () => self.transitioning,
      setTransitioning: v => { self.transitioning = v; },
      getState: () => self.state,
      setState: v => { self.state = v; },
      getSpectatorView: () => self.spectatorView,
      setSpectatorView: v => { self.spectatorView = v; },
      getFlipBusy: () => self.flipBusy,
      setFlipBusy: v => { self.flipBusy = v; },
      setAiBusy: v => { self.aiBusy = v; },
      getAiCooldown: () => self.aiCooldown,
      setAiCooldown: v => { self.aiCooldown = v; },
      getEndReason: () => self.endReason,
      setEndReason: v => { self.endReason = v; },
      getGameOverReported: () => self.gameOverReported,
      setGameOverReported: v => { self.gameOverReported = v; },
      getFlipUndoPending: () => self.flipUndoPending,
      setFlipUndoPending: v => { self.setFlipUndoPending(v); },
      isGameOver: () => self.isGameOver(),
      isNet: () => self.isNet(),
      mySide: () => self.mySide(),
      mySeatOf: () => self.mySeatOf(),
      clearSelection: () => self.clearSelection(),
      rebuildScene: () => self.rebuildScene(),
      checkpoint: () => self.checkpoint(),
      updateHud: () => self.updateHud(),
      toast: (m, t, l) => self.toast(m, t, l),
      clearNetTransient: () => { self.pendingIntents.clear(); self.reveals.clear(); },
      clearSnapshots: () => { self.snapshots = []; },
      onGameReset: () => self.hooks.onGameReset(),
      finishWithRout: () => self.finishWithRoutOnStage(),
      send: w => self.send(w),
      startNetChain: () => self.startNetChain(),
      projectView: s => projectPublicView(s),
      encodeWire: w => encodeFlipWire(w),
      createState: gi => new FlipState({ gameIndex: gi }),
      isBoardFlipping: () => this.stage.isBoardFlipping(),
      abortBoardFlip: () => this.stage.abortBoardFlip()
    };
  }

  // -------------------------------------------------------------------------
  // UI（textContent 渲染纪律，不改默认首屏结构）
  // -------------------------------------------------------------------------

  /** A4：DOM 统一经端口取（hooks.getFlipDom 注入优先，缺省 ui/flipDomView 浏览器实现） */
  private dom(): FlipDomPort { return this.ui.resolveFlipDom(this.hooks.getFlipDom); }

  private initUI(): void {
    const dom = this.dom();
    this.btnMode = dom.getBtnMode() as any;
    this.flipStatus = dom.getFlipStatus() as any;
    // 🔴 玩法按钮由全局菜单统一接线（modeRegistry.active().requestModeSwitch()），
    //    本模块只提供 requestModeSwitch()，不再自行抢绑 DOM 事件。
    this.consentDialog.init();
  }


  /** 联机玩法协商浮层：首行突出「切换玩法：玩法名称」，次行动态状态 */
  private showModeNegotiate(mode: GameModeId, status: string, showActions = false, autoHideMs = 0): void {
    this.consentDialog.show(mode, status, showActions, autoHideMs);
  }

  private hideModeNegotiate(): void {
    this.consentDialog.hide();
  }

  /** 联机链路是否仍在线：所有协商发起/应答均以此为准，不靠浮层或缓存状态猜。 */
  private isLinkAlive(): boolean {
    const net = this.hooks.getNet();
    return !!(net?.ready && !net.halted && !net.disconnected && net.peer?.isOpen);
  }

  /** 断线 / 停局 / 离场：撤销全部挂起协商，杜绝浮层卡死与状态残留。 */
  cancelNegotiations(): void {
    if (this.flipUndoPending && this.flipUndoPending.requester === this.peerSeat()) {
      this.hooks.getHud()?.hideUndoRequest?.();
    }
    this.modeProposal = null;
    this.setFlipUndoPending(null);
    this.hideModeNegotiate();
  }

  /** C2/N2：悔棋挂起态唯一写入口（同时管理看门狗定时器） */
  private setFlipUndoPending(p: { requester: 'host' | 'guest'; baseLen: number; steps: number } | null): void {
    this.flipUndoPending = p;
    this.clearFlipUndoTimer();
    if (p) this.armFlipUndoTimer(p);
  }

  private clearFlipUndoTimer(): void {
    if (this.flipUndoTimer !== null) {
      clearTimeout(this.flipUndoTimer);
      this.flipUndoTimer = null;
    }
  }

  /** 对端不答兜底：发起方超时自动发 flip-undo-cancel 撤回；应答方超时收起浮层并解除挂起 */
  private armFlipUndoTimer(p: { requester: 'host' | 'guest'; baseLen: number; steps: number }): void {
    this.flipUndoTimer = setTimeout(() => {
      this.flipUndoTimer = null;
      const cur = this.flipUndoPending;
      if (!cur || cur.requester !== p.requester || cur.baseLen !== p.baseLen || cur.steps !== p.steps) return;
      const mySeat = this.mySeatOf();
      const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
      this.flipUndoPending = null;
      if (cur.requester === mySeat) {
        if (this.isLinkAlive() && mySeat) {
          this.send({ t: 'flip-undo-cancel', gameIndex: gi, baseLen: cur.baseLen, steps: cur.steps, from: mySeat });
        }
        this.toast('对方未应答，已自动撤回悔棋请求', 'info', 3);
      } else {
        this.hooks.getHud()?.hideUndoRequest?.();
        this.toast('对方悔棋请求超时，已自动解除', 'info', 3);
      }
    }, FLIP_UNDO_REPLY_TIMEOUT_MS);
  }

  /** 是否存在真正挂起的协商（用于两类协商互斥；拒绝/提示浮层不算挂起）。 */
  hasPendingNegotiation(): boolean {
    return !!(this.modeProposal || this.flipUndoPending);
  }

  /** 协商浮层是否可见（断线看门狗用于兜底收起提示/转场中的残留浮层）。 */
  hasVisibleNegotiateUI(): boolean {
    return this.consentDialog.isVisible();
  }

  private toast(msg: string, type = 'info', life = 2.6): void {
    this.hooks.getHud()?.showToast?.(msg, type, life);
  }

  private isNet(): boolean { return !!this.hooks.getNetModeRole(); }

  /** 补间被 killAll / 终局 worldDt=0 冻结后，_flipping / transitioning 残留 ⇒ 自愈 */
  private recoverStuckTransition(): void {
    const plan = runStuckTransitionRecovery(this, {
      boardFlipping: this.stage.isBoardFlipping(),
      boardFlippingAlive: this.stage.isBoardFlippingAlive(),
      boardFoldAlive: this.stage.isBoardFoldAlive()
    }, { abortBoardFlip: () => this.stage.abortBoardFlip() });
    if (plan.clearTransitioning) { this.detachTransitionSkip?.(); this.detachTransitionSkip = null; }
  }

  /** 32 枚井盖 InstancedMesh 合批：整批一次挂载，32 枚共享 10 个 draw call */
  private ensureSiloBatch(): FlipSiloBatch {
    if (this.siloBatch && this.siloBatch.root.parent) return this.siloBatch;
    if (this.siloBatch) this.siloBatch.dispose();
    this.siloBatch = this.stage.createFlipSiloBatch();
    this.siloGroup = this.siloBatch.root;
    this.hooks.getBoardGroup()?.add(this.siloBatch.root);
    return this.siloBatch;
  }

  /** 全局菜单「玩法」按钮的唯一入口（本地直切 / 联机协商） */
  requestModeSwitch(): void {
    const next = nextModeFromActive(this.active);
    if (this.isNet()) {
      // 联机态：功能菜单的「玩法」按钮直接发起协商，浮层显示目标玩法 + 正在协商
      const gate = canProposeModeSwitch({
        linkAlive: this.isLinkAlive(),
        undoPending: !!this.hooks.getNet()?.undoPending,
        mySeat: this.hooks.getMySeat()
      });
      if (!gate.ok) { this.toast(gate.reason!, 'warn'); return; }
      this.showModeNegotiate(next, '正在协商……', false);
      this.proposeMode(next);
      return;
    }
    this.recoverStuckTransition();
    if (!shouldReenterSwitch(this.transitioning)) { this.toast('棋盘翻转中，请稍候', 'warn'); return; }
    this.setRequestedMode(next, false);
    void this.switchMode(next);
  }

  /** 房间级玩法契约设定；withTransition=true 时同步切换当前画面 */
  setRequestedMode(mode: GameModeId, withTransition = false): void {
    this.requestedMode = mode;
    if (this.btnMode) this.btnMode.textContent = mode === 'flip' ? '玩法：陷棋' : '玩法：象棋';
    if (withTransition && this.active !== (mode === 'flip')) void this.switchMode(mode);
  }

  /** 房间级玩法契约入房时双向同步（缺省象棋）：与房主玩法不一致时切到目标玩法，不静默降级 */
  applyRoomMode(mode: GameModeId | undefined): void {
    const target: GameModeId = normalizeMode(mode);
    this.setRequestedMode(target, false);
    // 🔴 双向对称 + 立即切换：入房握手期不播会被后续 resetSharedStage('net-match-reset') 强杀的异步转场，
    //    原实现只处理「进陷棋」且走完整转场，导致手动贴码房客 requestedMode 已同步但 active 仍为 false（L3 反馈）
    if (this.active !== (target === 'flip')) void this.switchMode(target, true);
  }


  // -------------------------------------------------------------------------
  // 场景切换（棋盘翻转转场；默认 boot 不触发）
  // -------------------------------------------------------------------------

  async switchMode(target: GameModeId, immediate = false): Promise<void> {
    const presentation = planModeSwitchPresentation({ immediate, transitioning: this.transitioning });
    const wantFlip = target === 'flip';
    // G-03b：切玩法接线决策走纯策略（转场文本与原字面保持不变，供 G-07/G-08 共用锚点）
    const switchPlan = planSwitchMode({
      transitioning: this.transitioning,
      boardFlipping: this.stage.isBoardFlipping(),
      boardFlippingAlive: this.stage.isBoardFlippingAlive(),
      boardFoldAlive: this.stage.isBoardFoldAlive(),
      wantFlip,
      active: this.active
    });
    // 先捕获离场棋子、仍盖着的井盖格与终局态：终局须保留破败姿态做「原地崩解」，绝不先 abort 回滚
    const leavingXiangqi = wantFlip && !this.active;
    const leavingFlip = !wantFlip && this.active;
    const exitPieces = leavingXiangqi
      ? (this.hooks.getSceneSys()?.piecesGroup?.children?.slice() || [])
      : leavingFlip ? this.openPieceMeshes : [];
    const closedCells = leavingFlip
      ? [...this.silos.keys()].map(idx => ({ file: idx % 4, rank: Math.floor(idx / 4) }))
      : [];
    const isEndgame = exitPieces.length > 0 ? !!this.hooks.isXiangqiEndgame?.() : false;
    // 终局离场前先摘主入口 pieceMeshes 引用：idle 层不得在崩解前覆写残破骨骼
    if (isEndgame && leavingXiangqi) this.hooks.clearXiangqiVisualCache();
    // 🔴 终局溃散演出期间 worldDt=0 会冻结棋盘转场补间；先走共享舞台单一复位契约，
    //    keepRoutPose 让终局只交还世界时间但保住破败姿态（abort 延到换盘中点）。
    this.hooks.resetSharedStage('mode-switch', { forceKillBoardFlip: true, keepRoutPose: isEndgame });
    // 上一次转场若被强杀/自愈中断，先清残留跳过监听与提示
    this.detachTransitionSkip?.();
    this.detachTransitionSkip = null;
    this.recoverStuckTransition();
    // 🔴 立即装配（入房/房间契约）不得被在途视觉转场拒绝：先强制收敛转场标志，
    //    否则动画折页未死时 shouldReenterSwitch 会直接 return，导致玩法不同步且棋盘空白（L3 反馈）
    if (presentation.forceClearTransitioning) this.transitioning = false;
    if (!shouldReenterSwitch(this.transitioning)) return;   // 真转场进行中，防重入
    const holder = this.hooks.getBoardGroup();
    const sceneSys = this.hooks.getSceneSys();
    if (!holder || !sceneSys) return;
    if (this.stage.isBoardFlipping()) this.stage.abortBoardFlip();
    this.stage.abortBoardFold();   // 清掉任何残留折页代理（含被 killAll 截断的旧转场）
    holder.rotation.x = 0;
    // killAll 后显式清本玩法瞬态，防新局锁盘
    this.flipBusy = false;
    this.aiBusy = false;
    this.hooks.getHud()?.hideGameOver?.();

    // 同玩法再点「玩法」＝重新开局（不静默无响应）
    if (switchPlan.sameModeRestart) {
      this.requestedMode = target;
      this.hooks.onModeSwitchNetReset?.();
      if (wantFlip) this.resetLocalGame();
      else {
        setCoordMapper();
        this.hooks.getEffects()?.setHintLayer?.();
        this.hooks.getHud()?.setRuleMode?.('xiangqi');
        this.active = false;
        this.state = null;
        this.snapshots = [];
        this.endReason = null;
        this.gameOverReported = false;
        this.hooks.onGameReset();
        this.hooks.resetXiangqiBoard();
      }
      this.toast(wantFlip ? '陷棋已重新开局' : '象棋已重新开局', 'info', 2.2);
      return;
    }

    const finishTransition = () => {
      this.detachTransitionSkip?.();
      this.detachTransitionSkip = null;
      this.transitioning = false;
      this.hideModeNegotiate();
      this.hooks.getInput()?.setEnabled?.(true);
      this.hooks.syncControls();
    };

    // 换盘点：清棋子 / 状态 / 联机瞬态；棋盘挂载由本函数独占，杜绝 animated / immediate 两条路径
    // 对 boardFold.ts「onMidpoint 返回值须由调用方 holder.add」这一隐式契约产生分叉（L3 空棋盘根因）
    const mountBoard = (board: any): any => mountTargetBoard(holder, board);
    const swapAtMidpoint = (realOldBoards: any[], clearHolder: boolean, emptyBoard: boolean): any => {
      const pg = sceneSys.piecesGroup;
      if (wantFlip && !this.xiangqiCache) {
        // 首次离开象棋：严格核对初始 32 子（含实际子节点数与唯一性），否则先归位再缓存，
        // 杜绝把终局变形 / 孤儿重复网格缓存进 xiangqiCache。
        if (!this.hooks.isXiangqiInitial()) this.hooks.resetXiangqiBoard();
        this.xiangqiCache = { boards: realOldBoards.slice(), pieces: pg.children.slice() };
      } else if (!wantFlip) {
        this.flipBoardCache = realOldBoards.find((c: any) => c.name !== 'flipSiloBatch' && c.name !== 'flip-silos') || null;
      }
      if (clearHolder) while (holder.children.length) holder.remove(holder.children[0]);
      while (pg.children.length) pg.remove(pg.children[0]);
      // 退场棋子已摘下且不可见：此刻才回滚溃散演出残留，避免提前抹掉「残存破败」姿态
      this.hooks.abortRout?.();
      this.silos.clear();
      this.pieceMeshes.clear();
      this.siloBatch?.dispose();
      this.siloBatch = null;
      this.siloGroup = null;
      this.hooks.onModeSwitchNetReset?.();
      if (wantFlip) {
        this.hooks.clearXiangqiVisualCache();
        this.enterFlipState();
        // 折叠展开全程保持「空棋盘」：井盖与井口环全部隐藏待落，直到阶段③逐格盖落
        if (emptyBoard) this.ensureSiloBatch().setDropAll(this.stage.MODE_TRANSITION.siloDropHeight);
        return mountBoard(this.flipBoardCache || this.stage.createFlipBoard());
      }
      setCoordMapper();
      this.hooks.getEffects()?.setHintLayer?.();
      this.hooks.getHud()?.setRuleMode?.('xiangqi');
      this.active = false;
      this.state = null;
      this.spectatorView = null;
      this.snapshots = [];
      this.endReason = null;
      this.gameOverReported = false;
      this.hooks.onGameReset();
      this.hooks.resetXiangqiBoard(this.xiangqiCache?.pieces);
      return mountBoard(this.xiangqiCache?.boards?.[0] || this.stage.createBoard());
    };

    // 入房握手期 / 房间契约同步（immediate）：纯状态装配，不锁输入、不播演出、不挂跳过提示；
    // 与动画路径共享同一 mountBoard 换盘点，杜绝「玩法同步了但棋盘空白」与「无演出却等演出时长」（L3 反馈）
    if (!presentation.playTweens) {
      this.clearSelection();
      this.requestedMode = target;
      if (this.btnMode) this.btnMode.textContent = wantFlip ? '玩法：陷棋' : '玩法：象棋';
      if (this.flipStatus) this.flipStatus.hidden = !wantFlip;
      const remainRow = this.dom().getRemainRow();
      if (remainRow) remainRow.hidden = !wantFlip;
      swapAtMidpoint(holder.children.slice(), true, false);
      finishTransition();
      return;
    }

    this.transitioning = true;
    if (presentation.lockInput) this.hooks.getInput()?.setEnabled?.(false);
    // D2=A：默认完整播；仅转场期间挂 Space / 点击画布跳过，快进同一补间链汇入同一 settle
    if (presentation.attachSkipHint)
      this.detachTransitionSkip = this.ui.attachTransitionSkip(() => { this.stage.finishModeTransitionTweens(this.stage.animator); });
    this.clearSelection();
    this.requestedMode = target;
    if (this.btnMode) this.btnMode.textContent = wantFlip ? '玩法：陷棋' : '玩法：象棋';
    if (this.flipStatus) this.flipStatus.hidden = !wantFlip;
    const remainRow2 = this.dom().getRemainRow();
    if (remainRow2) remainRow2.hidden = !wantFlip;

    // 阶段②：象棋→陷棋 = 四周机械折叠收缩到陷棋台面尺寸；逆向 = 外翼机械展开回象棋台面
    const startFold = () => {
      if (wantFlip && !this.active) {
        let oldBoard = holder.children.find((c: any) => c.name === 'board') || holder.children[0];
        if (!oldBoard) { oldBoard = this.stage.createBoard(); holder.add(oldBoard); }
        this.stage.playBoardContractTransition({
          holder,
          oldBoard,
          onMidpoint: () => swapAtMidpoint([oldBoard], true, true),
          onComplete: () => this.stage.playSiloRowsDrop(this.siloBatch, finishTransition)
        });
        return;
      }
      const oldBoards = holder.children.slice();
      const sourceBoard = this.xiangqiCache?.boards?.[0] || this.stage.createBoard();
      let enteringPieces: any[] = [];
      let enterStarted = false;
      let expandDone = false;
      let enterDone = false;
      // A2-1：阶段②与阶段③重叠交接，二者都落定才共用终态收尾（finishTransition 不变）
      const settle = () => { if (expandDone && enterDone) finishTransition(); };
      const beginEnter = () => {
        if (enterStarted) return;
        enterStarted = true;
        this.stage.playPieceEnter(enteringPieces, () => { enterDone = true; settle(); });
      };
      this.stage.playBoardExpandTransition({
        holder,
        sourceBoard,
        onMidpoint: () => {
          const b = swapAtMidpoint(oldBoards, true, false);
          enteringPieces = sceneSys.piecesGroup.children.slice();
          // 换盘点先隐藏复挂棋子，延伸首帧即同帧起落，杜绝「空盘等展开」
          for (const p of enteringPieces) p.visible = false;
          return b;
        },
        onProgress: (t: number) => {
          if (t >= this.stage.MODE_TRANSITION.enterOverlapAt) beginEnter();
        },
        onComplete: () => {
          expandDone = true;
          beginEnter();
          settle();
        }
      });
    };

    // 阶段①：象棋→陷棋播棋子退场；陷棋→象棋按当下棋子/井盖状态退场
    //（终局：破败明棋先原地崩解，再井盖飞离；非终局：明棋与井盖同步飞离消隐）
    if (leavingXiangqi) this.stage.playPieceExit(exitPieces, isEndgame, startFold);
    else if (leavingFlip) this.stage.playFlipExit(this.siloBatch, closedCells, exitPieces, isEndgame, startFold);
    else startFold();
  }

  /** 进入陷棋：建立 32 暗格初始态并布置井盖 */
  enterFlipState(): void {
    // G-03b：规则 / 4×8 坐标覆写 / 提示层抬升三件套走纯策略（依赖全注入）
    applyEnterFlipWiring({
      setRuleMode: mode => this.hooks.getHud()?.setRuleMode?.(mode),
      setCoordMapper,
      flipToWorld,
      setHintLayer: (lift, order) => this.hooks.getEffects()?.setHintLayer?.(lift, order)
    });
    this.active = true;
    this.snapshots = [];
    this.endReason = null;
    this.gameOverReported = false;
    this.hooks.onGameReset();
    // 🔴 仅「联机且无座位」才是观众；离线单机 getMySeat() 恒 null，不得误判为观战而拒建 FlipState（L3 翻棋故障根因）
    if (isSpectatorReadOnly(this.isNet(), this.hooks.getMySeat())) {
      // 观众只读：不建私有 FlipState / 链状态，全部画面由 flip-public-state 驱动（P2-1）
      this.state = null;
      this.spectatorView = null;
      // 先铺 32 枚暗格井盖，避免转场中点清空后、首条公开视图到达前出现空盘
      this.silos.clear();
      this.pieceMeshes.clear();
      const batch = this.ensureSiloBatch();
      batch.reset();
      for (let i = 0; i < FLIP_CELLS; i++) {
        const c = flipFromIndex(i);
        this.silos.set(i, batch.get(c.file, c.rank));
      }
      this.updateHud();
      this.toast('陷棋观战：32 枚暗棋待翻', 'info', 3.4);
      return;
    }
    this.state = new FlipState({ gameIndex: this.hooks.getNet()?.matchSession?.gameIndex ?? 0 });
    this.checkpoint();
    this.rebuildScene();
    if (this.isNet()) this.resyncNetChain();
    this.updateHud();
    this.toast('陷棋开局：32 枚暗棋待翻，翻棋占用回合', 'info', 3.4);
  }

  private checkpoint(): void {
    if (!this.state) return;
    const s = this.state;
    this.snapshots[s.actions.length] = {
      board: s.board.clone(), captured: s.captured.map(p => ({ ...p })),
      sideToMove: s.sideToMove, actions: s.actions.map(a => ({ ...a }))
    };
  }

  private clearSelection(): void {
    this.selected = null;
    this.hooks.getEffects()?.clearAllHints?.();
    this.hooks.getInput()?.reset?.();
  }

  /** 从 FlipState 重建 32 格井盖与明棋网格 */
  rebuildScene(): void {
    const sceneSys = this.hooks.getSceneSys();
    if (!sceneSys || !this.state) return;
    const pg = sceneSys.piecesGroup;
    while (pg.children.length) pg.remove(pg.children[0]);
    this.silos.clear();
    this.pieceMeshes.clear();

    const batch = this.ensureSiloBatch();
    batch.reset();

    for (let i = 0; i < FLIP_CELLS; i++) {
      const c = flipFromIndex(i);
      const w = flipToWorld(c.file, c.rank);
      const cell = this.state.board.get(c.file, c.rank);
      if (cell.k === 'dark' || cell.k === 'stack') {
        const silo = batch.get(c.file, c.rank);
        if (cell.k === 'stack') silo.setPressed(true);
        this.silos.set(i, silo);
      } else if (cell.k === 'open') {
        // 🔴 batch.reset() 把 32 槽全部恢复可见；已翻开格必须显式隐藏，
        //    否则悔棋/重开重建场景时所有井盖会错误地重新盖回明棋上（L3 悔棋反馈）
        batch.hideSlot(c.file, c.rank);
      }
      if (cell.k === 'open' || cell.k === 'stack') {
        const mesh = this.stage.createPieceMesh(cell.p.type, cell.p.side);
        mesh.position.set(w.x, 0, w.z);
        mesh.userData.cell = c;
        pg.add(mesh);
        this.pieceMeshes.set(i, mesh);
      }
    }
  }

  /** 仅重画一格（翻牌/走子后增量更新，避免整盘闪烁） */
  private refreshCell(c: FlipCoord): void {
    if (!this.state || c.file < 0 || c.file >= 4 || c.rank < 0 || c.rank >= 8) return;
    const idx = c.rank * 4 + c.file;
    const sceneSys = this.hooks.getSceneSys();
    const pg = sceneSys?.piecesGroup;
    const cell = this.state.board.get(c.file, c.rank);
    const oldMesh = this.pieceMeshes.get(idx);
    const oldSilo = this.silos.get(idx);
    const w = flipToWorld(c.file, c.rank);

    if (oldMesh) { pg?.remove(oldMesh); this.pieceMeshes.delete(idx); }
    if (oldSilo) { oldSilo.dispose(); this.silos.delete(idx); }

    if (cell.k === 'dark' || cell.k === 'stack') {
      const silo = this.ensureSiloBatch().get(c.file, c.rank);
      if (cell.k === 'stack') silo.setPressed(true);
      this.silos.set(idx, silo);
    }
    if (cell.k === 'open' || cell.k === 'stack') {
      const mesh = this.stage.createPieceMesh(cell.p.type, cell.p.side);
      mesh.position.set(w.x, 0, w.z);
      mesh.userData.cell = c;
      pg?.add(mesh);
      this.pieceMeshes.set(idx, mesh);
    }
  }

  // -------------------------------------------------------------------------
  // 输入适配器（main.ts 的 inputGame 在陷棋态分流到这里）
  // -------------------------------------------------------------------------

  /** 终局溃散演出用：当前全部明棋网格 */
  get openPieceMeshes(): any[] { return [...this.pieceMeshes.values()]; }

  get adapter(): any {
    return {
      fromWorld: (x: number, z: number) => this.active ? flipFromWorld(x, z) : null,
      pickRadius: 0.48,   // 4×8 格距 1.0，默认 0.7 粗筛球会跨格误拾
      isLocked: () => this.transitioning || this.flipBusy || this.stage.animator.isBusy || this.aiBusy || this.isGameOver()
        || (this.isNet() && (!this.hooks.getNet()?.ready || this.hooks.getNet()?.halted)),
      canControl: (side: string) => {
        if (!this.state || this.isGameOver() || this.aiBusy) return false;
        if (this.state.sideToMove !== side) return false;
        if (this.isNet()) {
          const seat = this.hooks.getMySeat();
          return seat !== null && side === this.hooks.getSeatColor(seat); // 观战恒不可落子
        }
        return !this.hooks.getAiEnabled() || side === this.hooks.getHumanSide();
      },
      pieceAt: (f: number, r: number) => {
        if (!this.state) return null;
        const cell = this.state.board.get(f, r);
        return cell.k === 'open' || cell.k === 'stack' ? { type: cell.p.type, side: cell.p.side } : null;
      },
      legalMoves: (f: number, r: number) => {
        if (!this.state) return [];
        const cell = this.state.board.get(f, r);
        if (cell.k !== 'open' && cell.k !== 'stack') return [];
        return generateFlipMoves(this.state.board, { file: f, rank: r }, cell.p.side)
          .map(m => ({ file: m.to.file, rank: m.to.rank, capture: m.kind === 'capture', kind: m.kind }));
      },
      blockedPoints: () => [],
      whyIllegal: (from: FlipCoord, to: FlipCoord) => this.state
        ? explainIllegalFlip(this.state.board, from, to, this.state.sideToMove) : '陷棋尚未就绪',
      meshAt: (f: number, r: number) => this.pieceMeshes.get(r * 4 + f) ?? null,
      onSelect: (sel: any) => {
        // 🔴 严禁调用 clearSelection()：其 input.reset() 会抹掉 InputSystem 刚设置的 selected，
        //    导致下一击永远走「尚未选中」分支（吃子/走子判定异常）。此处只清旧井盖高亮。
        this.selected = applyFlipSelection({
          selected: this.selected,
          sel,
          getSilo: idx => this.silos.get(idx),
          highlightSelected: mesh => this.hooks.getEffects()?.highlightSelected?.(mesh),
          showMoveHints: moves => this.hooks.getEffects()?.showMoveHints?.(moves)
        });
      },
      onDeselect: () => this.clearSelection(),
      onMove: (from: FlipCoord, to: FlipCoord) => this.requestMove(from, to),
      onNoop: (cell: FlipCoord, piece: any) => {
        if (!this.state) return;
        const c = this.state.board.get(cell.file, cell.rank);
        if (c.k === 'dark') { this.requestFlip(cell); return; }
        if (c.k === 'stack' && !piece) { this.toast('暗棋被压住，需先移走上方明棋', 'warn'); return; }
        if (piece && c.k === 'stack' && !this.adapter.canControl(piece.side)) {
          this.toast('暗棋被压住，需先移走上方明棋', 'warn');
          return;
        }
        if (this.isNet() && this.hooks.getMySeat() === null) this.toast('观战模式下不可落子', 'warn', 2.2);
      },
      onIllegal: (_from: any, _to: any, reason: string, mesh: any) => {
        if (mesh) this.stage.animator.shakeMesh(mesh, 0.12, 0.3);
        this.toast(reason || '这步棋走不了', 'warn');
      },
      onHover: (mesh: any) => {
        // 陷棋不复用 9×10 待机浮起，保持轻量
        void mesh;
      }
    };
  }

  // -------------------------------------------------------------------------
  // 动作执行：翻棋 / 走子 / 悔棋
  // -------------------------------------------------------------------------

  private canActNow(side: FlipSide): boolean {
    if (!this.state || this.state.sideToMove !== side) return false;
    if (this.transitioning || this.flipBusy || this.stage.animator.isBusy || this.isGameOver()) return false;
    if (this.isNet()) {
      const seat = this.hooks.getMySeat();
      return !!seat && this.hooks.getSeatColor(seat) === side
        && !!this.hooks.getNet()?.ready && !this.hooks.getNet()?.halted;
    }
    return !this.hooks.getAiEnabled() || side === this.hooks.getHumanSide();
  }

  /** 本地玩家点暗棋：单机直接抽牌；联机先发 flip-intent 再等双方链节 */
  requestFlip(cell: FlipCoord): boolean {
    if (!this.state || !this.canActNow(this.state.sideToMove)) {
      if (this.state && this.isNet() && this.hooks.getMySeat() === null) this.toast('观战模式下不可落子', 'warn', 2.2);
      return false;
    }
    const c = this.state.board.get(cell.file, cell.rank);
    if (!canFlipDarkCell(c)) {
      this.toast('这枚暗棋被压住，需先移走上方明棋', 'warn');
      return false;
    }
    if (this.isNet()) return this.requestChainFlip(cell);
    const pool = derivePool(this.state.board, this.state.captured);
    if (!pool.length) return false;
    const idx = drawIndexLocal(this.state.gameIndex, this.state.flipNo + 1, cell, pool.length);
    const piece = pool[idx]!;
    return this.commitFlip(cell, piece);
  }

  /** 执行翻牌：井盖自中缝分开与棋子升起同步，棋子升起过程中整座井（含井口环）完全消失 */
  commitFlip(cell: FlipCoord, piece: FlipPiece): boolean {
    if (!this.state || !this.state.applyFlip(cell, piece)) return false;
    this.clearSelection();
    this.checkpoint();
    const idx = cell.rank * 4 + cell.file;
    const silo = this.silos.get(idx);
    this.flipBusy = true;
    let pending = 2;
    const done = () => {
      if (--pending === 0) {
        this.refreshCell(cell);
        this.flipBusy = false;
        this.updateHud();
        this.afterAction();
      }
    };
    const w = flipToWorld(cell.file, cell.rank);
    const mesh = this.stage.createPieceMesh(piece.type, piece.side);
    mesh.position.set(w.x, -0.55, w.z);
    mesh.userData.cell = cell;
    this.hooks.getSceneSys()?.piecesGroup?.add(mesh);
    this.pieceMeshes.set(idx, mesh);
    // 棋子升起与井盖对开同帧起步（0.42s 略长于 0.38s 掀盖）：
    // 升起过程中井盖完整掀开，井口环随盖瓣一并收没。
    this.stage.animator.add({
      duration: 0.42, lock: true, easing: this.stage.Easing.easeOutCubic,
      onUpdate: (t: number) => { mesh.position.y = -0.55 * (1 - t); },
      onComplete: done
    });
    if (silo) silo.open(done);
    else done();
    return true;
  }

  /** 走 / 吃 / 压 */
  requestMove(from: FlipCoord, to: FlipCoord): boolean {
    if (!this.state || !this.canActNow(this.state.sideToMove)) return false;
    const cell = this.state.board.get(from.file, from.rank);
    if (cell.k !== 'open' && cell.k !== 'stack') return false;
    const move = generateFlipMoves(this.state.board, from, cell.p.side)
      .find(m => m.to.file === to.file && m.to.rank === to.rank);
    if (!move) return false;
    return this.commitMove(move, false);
  }

  commitMove(move: FlipMove, fromRemote: boolean): boolean {
    if (!this.state) return false;
    // 🔴 联机走法哈希取「落子前」公开视图：接收端在 commitMove 前用同一视图校验。
    //    此前在 applyMove 之后算 hash，导致接收端每次走子/吃子必报「局面哈希分叉」。
    const state = this.state;
    const preHash = planCommitPreHash({
      fromRemote, isNet: this.isNet(), computeHash: () => computePreMoveHash(state)
    });
    if (!this.state.applyMove(move)) return false;
    this.clearSelection();
    this.checkpoint();
    this.flipBusy = true;
    const fromIdx = move.from.rank * 4 + move.from.file;
    const toIdx = move.to.rank * 4 + move.to.file;
    const mesh = this.pieceMeshes.get(fromIdx);
    const victim = move.captured ? this.pieceMeshes.get(toIdx) : null;
    this.pieceMeshes.delete(fromIdx);
    if (victim) this.pieceMeshes.delete(toIdx);
    if (mesh) {
      mesh.userData.cell = { file: move.to.file, rank: move.to.rank };
      this.pieceMeshes.set(toIdx, mesh);
    }
    const finish = () => {
      this.refreshCell(move.from);
      this.refreshCell(move.to);
      this.flipBusy = false;
      this.updateHud();
      this.afterAction();
    };
    // 走子演出沿用象棋 CombatDirector：接近 / 击打 / 吃子消散 / 冲击等级；
    // 待机 / 步态 / 朝向与 _busy 死手保险由 tick() 共用 animatePieceFrame 提供（T-50 / D1=A）
    this.hooks.playCombatMove(move, mesh, victim, finish);
    planCommitWire({ fromRemote, isNet: this.isNet(), preHash, move, sendFlipMove: (m, h) => this.sendFlipMove(m, h) });
    return true;
  }

  /** 悔棋（单机与联机共用下限；不跨越最近翻棋） */
  requestUndo(stepsWanted: number): boolean {
    if (!this.state || this.transitioning || this.stage.animator.isBusy || this.flipBusy || this.aiBusy) return false;
    const g = checkUndoFloor(this.state.actions, stepsWanted);
    if (!g.ok) { this.toast(g.reason || UNDO_FLOOR_TOAST, 'warn'); return false; }
    const steps = Math.min(stepsWanted, g.maxSteps);
    if (steps <= 0) { this.toast(UNDO_FLOOR_TOAST, 'warn'); return false; }
    const keepFlipNo = this.state.flipNo;
    const snap = this.snapshots[this.state.actions.length - steps];
    if (!snap) { this.toast('无法回退到该步', 'warn'); return false; }
    this.state.board = snap.board.clone();
    this.state.captured = snap.captured.map(p => ({ ...p }));
    this.state.sideToMove = snap.sideToMove;
    this.state.actions = snap.actions.map(a => ({ ...a }));
    this.state.flipNo = keepFlipNo;   // 🔴 单调不回退
    this.snapshots.length = this.state.actions.length;
    this.clearSelection();
    this.rebuildScene();
    this.updateHud();
    this.toast(`已悔棋 ${steps} 步（最近翻棋之后）`, 'info', 2.2);
    return true;
  }

  /** 悔棋下限（§1.4）：可执行性统一判据（动画/演出/转场中一律不可回退） */
  private canUndoNow(): { ok: boolean; reason?: string } {
    if (!this.state) return { ok: false, reason: '陷棋尚未就绪' };
    if (this.transitioning || this.stage.animator.isBusy || this.flipBusy || this.aiBusy) {
      return { ok: false, reason: '当前演出未结束，暂时不能悔棋' };
    }
    return { ok: true };
  }

  /** A4：本地玩家在确认浮层答复对端的 `flip-undo-req`（同意=先发 ack 再回退；失败停局） */
  private respondFlipUndo(baseLen: number, steps: number, accept: boolean): void {
    this.hooks.getHud()?.hideUndoRequest?.();
    const p = this.flipUndoPending;
    const seat = this.mySeatOf();
    const peer = this.peerSeat();
    if (!p || !seat || !peer || p.requester !== peer || p.baseLen !== baseLen || p.steps !== steps) return;
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    const nack = (reason: string): void => {
      this.setFlipUndoPending(null);
      this.send({ t: 'flip-undo-nack', gameIndex: gi, baseLen, steps, from: seat, reason });
      this.toast(reason, 'warn');
    };
    if (!accept) {
      this.setFlipUndoPending(null);
      this.send({ t: 'flip-undo-nack', gameIndex: gi, baseLen, steps, from: seat, reason: '对方拒绝' });
      this.toast('已拒绝对方悔棋请求', 'info', 2.4);
      return;
    }
    const exe = this.canUndoNow();
    if (!exe.ok) { nack(exe.reason || '当前无法悔棋'); return; }
    const floor = checkUndoFloor(this.state?.actions ?? [], steps);
    if (!this.state || baseLen !== this.state.actions.length || !floor.ok) {
      nack(floor.reason || '悔棋基准不符');
      return;
    }
    // 🔴 B1：预检全部通过后才发 ack；发送后本地回退若仍失败必须停局（绝不静默分叉）
    this.setFlipUndoPending(null);
    this.send({ t: 'flip-undo-ack', gameIndex: gi, baseLen, steps, from: seat });
    if (!this.applyAgreedUndo(baseLen, steps)) {
      this.signalHalt('陷棋悔棋在本地回退失败，局面可能已分叉');
      return;
    }
    this.toast('已同意对方悔棋', 'info', 2.2);
  }

  /** 联机收到双方共识的悔棋（floor 由双方各自从公开历史独立计算） */
  applyAgreedUndo(baseLen: number, steps: number): boolean {
    if (!this.state) return false;
    if (baseLen !== this.state.actions.length) { this.toast('悔棋基准不符，已拒绝', 'warn'); return false; }
    const g = checkUndoFloor(this.state.actions, steps);
    if (!g.ok) { this.toast(g.reason || UNDO_FLOOR_TOAST, 'warn'); return false; }
    return this.requestUndo(steps);
  }

  /** 联机悔棋请求的下限校验（供 main 的 undo 门禁调用） */
  undoFloor(): { ok: boolean; maxSteps: number; reason?: string } {
    if (!this.state) return { ok: false, maxSteps: 0, reason: '陷棋尚未就绪' };
    return checkUndoFloor(this.state.actions, 1);
  }

  /** 终局溃散演出（沿用象棋 RoutSequence），演出后弹出终局面板 */
  private finishWithRoutOnStage(): void {
    const w = this.endResult()?.winner ?? 'r';
    this.hooks.playRoutEnd(w, () => this.reportGameOverOnStage());
  }

  /** 本局终局浮层单次上报（快关不再被演出收尾弹回） */
  private reportGameOverOnStage(): void {
    if (this.gameOverReported) return;
    if (this.endgame.reportGameOver()) this.gameOverReported = true;
  }

  /** 认输：本地终局面板 + 联机 flip-resign 同步（不复用 9×10 netResign） */
  requestResign(): boolean {
    return this.endgame.requestResign();
  }

  /** 房主开下一局：递增 matchSession 局号 → 复位 → 新哈希链 → 广播 flip-next */
  requestNextGame(): boolean {
    return this.endgame.requestNextGame();
  }

  /** 联机悔棋请求：双方各自从公开历史独立计算 floor，超出即 nack（§1.4） */
  requestNetUndo(): boolean {
    if (!this.state || !this.isNet() || this.flipUndoPending) return false;
    if (!this.isLinkAlive()) { this.toast('连接已断开，无法发起悔棋协商', 'warn'); return false; }
    if (this.hooks.getNet()?.undoPending || this.modeProposal) {
      this.toast('玩法协商中，请先完成或撤销', 'warn');
      return false;
    }
    const seat = this.mySeatOf();
    if (!seat) return false;
    const floor = checkUndoFloor(this.state.actions, 1);
    if (!floor.ok || floor.maxSteps <= 0) {
      this.toast(UNDO_FLOOR_TOAST, 'warn');
      return false;
    }
    const steps = Math.min(2, floor.maxSteps);
    const baseLen = this.state.actions.length;
    this.setFlipUndoPending({ requester: seat, baseLen, steps });
    this.send({ t: 'flip-undo-req', gameIndex: this.state.gameIndex || 1, baseLen, steps, from: seat });
    this.toast(`已请求悔棋 ${steps} 步，等待对方同意…`, 'info', 4);
    return true;
  }

  // -------------------------------------------------------------------------
  // 联机哈希链协议（§2.2）
  // -------------------------------------------------------------------------

  private mySeatOf(): 'host' | 'guest' | null {
    return this.hooks.getMySeat();
  }

  /** 已认证对端席位（观众无对端棋手，恒 null）——统一走 wireSeatPolicy.peerSeatOf（A2：唯一一份席位策略） */
  private peerSeat(): 'host' | 'guest' | null {
    return policyPeerSeatOf(this.mySeatOf());
  }

  private startNetChain(): void {
    const seat = this.mySeatOf();
    if (!seat) return;   // 观众不持有哈希链与验证器
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    const key = `${CHAIN_SEED_KEY}:${gi}`;
    let seedHex: string | null = null;
    try { seedHex = sessionStorage.getItem(key); } catch { /* 忽略存储禁用 */ }
    let seed: Uint8Array | undefined;
    if (seedHex && /^[0-9a-fA-F]{64}$/.test(seedHex)) {
      const bytes = hexToBytes(seedHex);
      if (bytes) seed = bytes;
    }
    this.myChain = seed ? createFlipChain(seed) : createFlipChain();
    // 保存 c_0 种子（nodeAt(N) === nodes[0]），断线重连可复原同一条链
    try { sessionStorage.setItem(key, bytesToHex(this.myChain.nodeAt(this.myChain.length))); } catch { /* 忽略 */ }
    this.myChainGameIndex = gi;
    this.reveals.clear();
    this.pendingIntents.clear();
    // 🔴 只保留同一 gameIndex 的对端链尖/验证器：跨局旧验证器会让新局首翻必报「链节校验失败」
    const keepPeer = this.peerTipGameIndex === gi;
    const plan = planStartNetChainVerifiers({
      seat,
      selfTip: chainTipHex(this.myChain),
      savedTips: keepPeer ? this.tips : { host: null, guest: null },
      savedVerifiers: keepPeer ? this.verifiers : { host: null, guest: null },
      createVerifier: bytes => new ChainVerifier(bytes),
      selfBytes: this.myChain.tip
    });
    this.tips = plan.tips;
    this.verifiers = plan.verifiers;
    this.publishedTip = null;
    this.publishedTipGi = null;
    // 通道未开时不发送也不记为已发布：onNetIce('connected') 会 forcePublish 补齐
    if (this.hooks.getNet()?.peer?.isOpen) this.publishChainTip();
  }

  /** 发布本机链尖（同局同 tip 幂等；force=true 时强制重发，供 N5 丢失补发；数据通道关闭时不记为已发布） */
  private publishChainTip(force = false): void {
    const seat = this.mySeatOf();
    const gi = this.myChainGameIndex;
    if (!seat || gi === null || !this.myChain) return;
    const tip = this.tips[seat];
    if (!tip) return;
    if (!force && this.publishedTipGi === gi && this.publishedTip === tip) return;
    this.send({ t: 'chain-tip', gameIndex: gi, tip, from: seat });
    this.publishedTipGi = gi;
    this.publishedTip = tip;
  }

  /**
   * 联机链生命周期唯一收敛点：netBegin / 入房立即装配 / ICE connected / 新局 / 翻棋缺链尖
   * 全部走同一纯策略，消除「离线先切陷棋再建房」「chain-tip 早于通道打开发出即丢失」等入口顺序回归。
   */
  resyncNetChain(forcePublish = false): void {
    const seat = this.mySeatOf();
    const peer: 'host' | 'guest' | null = seat === 'host' ? 'guest' : seat === 'guest' ? 'host' : null;
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    const selfTip = this.myChainGameIndex === gi && seat ? (this.tips[seat] ?? null) : null;
    const plan = planChainLifecycle({
      isNet: this.isNet(),
      active: this.active,
      hasState: !!this.state,
      seat, peer, gameIndex: gi,
      myChainGameIndex: this.myChainGameIndex,
      peerTipGameIndex: this.peerTipGameIndex,
      publishedTip: forcePublish ? null : (this.publishedTipGi === gi ? this.publishedTip : null),
      selfTip,
      channelOpen: !!this.hooks.getNet()?.peer?.isOpen
    });
    if (plan.initChain) { this.startNetChain(); return; }
    // N5：forcePublish 必须真正重发（此前 publishChainTip 幂等早退使其成空操作）
    if (plan.publishTip) this.publishChainTip(forcePublish);
  }

  private send(w: FlipWire): void {
    const text = encodeFlipWire(w);
    this.hooks.sendPeer(text);
    this.hooks.fanoutSpectators(text);
  }

  private requestChainFlip(cell: FlipCoord): boolean {
    if (!this.state || !this.myChain) return false;
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    const flipNo = this.state.flipNo + 1;
    const seat = this.mySeatOf();
    if (!seat) return false;
    const peer = this.peerSeat();
    // A5：发翻牌请求前必须已收到对端链尖（否则对端可等我方揭示后再挑一条有利链发布）
    if (!peer || !this.tips[peer] || !this.verifiers[peer] || this.peerTipGameIndex !== gi) {
      this.resyncNetChain(true);
      this.toast('等待对方链尖同步，请稍候重试', 'warn', 3);
      return false;
    }
    this.pendingIntents.set(flipNo, cell);
    this.send({ t: 'flip-intent', gameIndex: gi, flipNo, cell, from: seat });
    this.revealLocal(flipNo);
    return true;
  }

  private revealLocal(flipNo: number): void {
    if (!this.myChain || !this.state) return;
    const seat = this.mySeatOf();
    if (!seat) return;
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    const node = this.myChain.nodeAt(flipNo);
    const hex = bytesToHex(node);
    const rec = this.reveals.get(flipNo) ?? { host: null, guest: null };
    rec[seat] = hex;
    this.reveals.set(flipNo, rec);
    this.send({ t: 'chain-reveal', gameIndex: gi, flipNo, node: hex, from: seat });
    this.tryResolveFlip(flipNo);
  }

  private tryResolveFlip(flipNo: number): void {
    if (!this.state || flipNo !== this.state.flipNo + 1 || this.flipBusy) return;
    const rec = this.reveals.get(flipNo);
    const cell = this.pendingIntents.get(flipNo);
    if (!rec || !cell || !rec.host || !rec.guest) return;
    const nodeA = hexToBytes(rec.host);
    const nodeB = hexToBytes(rec.guest);
    if (!nodeA || !nodeB) return;
    // 双源验链：先非破坏性预检两条链，全部合法才推进 verifier 状态（避免单方成功造成漂移）
    const vA = this.verifiers.host;
    const vB = this.verifiers.guest;
    // 缺链尖/缺验证器是「同步未完成」，须补齐并重发，不得误报「链节校验失败」冤枉对端作弊
    if (planChainVerifyFailure({
      hasHostVerifier: !!vA, hasGuestVerifier: !!vB,
      hostCanVerify: !!vA && vA.canVerify(flipNo, nodeA),
      guestCanVerify: !!vB && vB.canVerify(flipNo, nodeB)
    }) === 'resync') {
      this.resyncNetChain(true);
      this.toast('等待对方链尖同步，请稍候重试', 'warn', 3);
      return;
    }
    if (!vA || !vB || !vA.canVerify(flipNo, nodeA) || !vB.canVerify(flipNo, nodeB)) {
      this.toast('链节校验失败，已拒绝本次翻牌', 'error', 5);
      return;
    }
    // B2：验证器推进前先校验「目标格确为暗棋且牌池非空」，否则改过的客户端可白耗 count
    const cellNow = this.state.board.get(cell.file, cell.rank);
    if (!canFlipDarkCell(cellNow)) {
      this.pendingIntents.delete(flipNo);
      this.toast('翻牌请求目标不是暗棋，已拒绝', 'warn', 3);
      return;
    }
    const pool = derivePool(this.state.board, this.state.captured);
    if (!pool.length) return;
    if (!vA.verify(flipNo, nodeA) || !vB.verify(flipNo, nodeB)) {
      this.toast('链节校验失败，已拒绝本次翻牌', 'error', 5);
      return;
    }
    const idx = drawIndexChain(nodeA, nodeB, this.state.gameIndex, flipNo, cell, pool.length);
    const piece = pool[idx]!;
    this.pendingIntents.delete(flipNo);
    // B2：验证器已推进后落子失败必须停局，不得静默留下永久错位的链计数
    if (!this.commitFlip(cell, piece)) {
      this.signalHalt('陷棋翻牌落子失败：链节已消耗但局面无法应用');
    }
  }

  /** @param preHash 走子前公开视图哈希（与接收端校验口径一致） */
  private sendFlipMove(move: FlipMove, preHash: string): void {
    if (!this.state) return;
    const h = preHash;
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    const seat = this.mySeatOf();
    if (!seat) return;
    this.send({ t: 'flip-move', gameIndex: gi, from: move.from, to: move.to, h, seat });
  }

  /** 观众白名单扇出：只转发 FlipWire 合法帧（结构上不含暗棋身份） */
  fanoutToSpectators(text: string): void {
    if (!decodeFlipWire(text)) return;   // 白名单：拒绝任何象棋原帧或未知字段
    this.hooks.fanoutSpectators(text);
    this.pushPublicStateToSpectators();
  }

  private pushPublicStateToSpectators(): void {
    if (!this.state || this.hooks.getNetModeRole() !== 'host') return;
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    const view = projectPublicView(this.state);
    try { assertPublicView(view); } catch (e) { console.error('[FLIP] 公开视图非法，拒绝扇出', e); return; }
    this.hooks.fanoutSpectators(encodeFlipWire({
      t: 'flip-public-state', gameIndex: gi, view,
      revealed: { host: this.revealsList('host'), guest: this.revealsList('guest') }
    }));
  }

  private revealsList(seat: 'host' | 'guest'): string[] {
    const out: string[] = [];
    for (let k = 1; k <= 32; k++) {
      const h = this.reveals.get(k)?.[seat];
      if (h) out.push(h);
    }
    return out;
  }

  /** A4/A5/B2：协议违规停局信号（由 handleWire 回传给 main 执行 netHalt） */
  private signalHalt(reason: string): void {
    this.haltSignal = reason;
  }

  /** 收到联机帧；mode-* 可在象棋态提前到达。观众走只读白名单，host/guest 走对端席位绑定。 */
  handleWire(text: string): string | null {
    try {
      this.dispatchWire(text);
    } catch (e) {
      console.error('[FLIP] 处理联机帧异常', e);
      this.signalHalt(`陷棋协议帧处理异常：${(e as Error)?.message || '未知错误'}`);
    }
    const reason = this.haltSignal;
    this.haltSignal = null;
    return reason;
  }

  private dispatchWire(text: string): void {
    const w = decodeFlipWire(text);
    if (!w) { this.toast('收到无法识别的陷棋联机消息', 'warn'); return; }
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    if (this.mySeatOf() === null) { this.handleSpectatorWire(w, gi); return; }
    const fromPeer = this.hooks.getNetModeRole() !== 'spectator';
    // 对端帧席位绑定：from/seat 必须来自 DTLS 已认证的对端座位（C2/C3/C5/S07/S09）
    // A2：席位取值统一走 net/flipWire.flipWireSeat（与 main 入口门禁同一份，不再保留私有副本）
    if (fromPeer) {
      const declared = flipWireSeat(w);
      if (declared !== null && declared !== this.peerSeat()) return;
    }
    switch (w.t) {
      case 'mode-propose': {
        // 仅「对局进行中」拒绝；终局 / 局间 / 未开局都允许协商切玩法
        // （此前额外判 isGameOver() 会把终局态误拒，导致陷棋分出胜负后无法切回象棋）
        if (!canAcceptModeProposal({ isNetGameInProgress: !!this.hooks.isNetGameInProgress?.() })) {
          this.send({ t: 'mode-reject', mode: w.mode, from: this.mySeatOf() || 'guest', reason: '对局进行中不能切换玩法' });
          this.toast('对局中不可切换玩法', 'warn');
          return;
        }
        this.modeProposal = { mode: w.mode, from: w.from };
        // 收到对方提议：浮层首行突出目标玩法，第二行提示，附「同意 / 拒绝」
        this.showModeNegotiate(w.mode, '对方提议切换，是否同意？', true);
        return;
      }
      case 'mode-accept': {
        // 无有效提议或玩法不符一律拒收（C5/S11）
        if (fromPeer && (!this.modeProposal || this.modeProposal.mode !== w.mode)) return;
        this.modeProposal = null;
        // host 收到 guest 同意后补扇出给观众：guest 侧 spectators 为空，必须由 host 转发（P1-1）
        if (this.hooks.getNetModeRole() === 'host') this.hooks.fanoutSpectators(text);
        this.showModeNegotiate(w.mode, '对方已同意，正在切换…', false);
        this.setRequestedMode(w.mode, false);
        void this.switchMode(w.mode);
        return;
      }
      case 'mode-reject': {
        this.modeProposal = null;
        this.showModeNegotiate(this.requestedMode === 'flip' ? 'xiangqi' : 'flip',
          `对方拒绝：${w.reason || '对方不同意'}`, false, 2600);
        this.toast(`玩法切换被拒绝：${w.reason || '对方不同意'}`, 'warn', 3.4);
        return;
      }
      case 'chain-tip': {
        if (w.gameIndex !== gi || (w.from !== 'host' && w.from !== 'guest')) return;
        // 🔴 按发件座位存自己的链尖（startNetChain 亦以自身 seat 存自己的 tip）；
        //    反转为 peer 会用对方链尖验己方链节，导致双端同时报「链节校验失败」。
        const seat = w.from;
        if (seat === this.mySeatOf()) { this.signalHalt('收到冒充本席位的哈希链链尖'); return; }
        // A5/A7 锁尖：每座位每局只许发布一次；同 tip 幂等；不同 tip 直接停局（禁止临场换链）
        const tipPlan = planChainTipLock({
          seat, tip: w.tip, knownTip: this.tips[seat], hexToBytes
        });
        if (tipPlan.action === 'ignore') return;
        if (tipPlan.action === 'halt') { this.signalHalt(tipPlan.reason); return; }
        this.tips[seat] = w.tip;
        this.verifiers[seat] = new ChainVerifier(tipPlan.bytes);
        this.peerTipGameIndex = gi;
        // 🔴 回发本机 chain-tip 促成双向补齐：抵御 flip-next / chain-tip 乱序或丢帧。
        //    对端收到相同 tip 时会在开头 return，不构成消息风暴。
        const self = this.mySeatOf();
        const reply = planChainTipReply({ seat, self, gameIndex: gi, selfTip: self ? this.tips[self] : null });
        if (reply) this.send(reply);
        return;
      }
      case 'flip-intent': {
        if (w.gameIndex !== gi || !this.state || w.flipNo !== this.state.flipNo + 1) return;
        // C1/N3：翻牌请求只能由行棋方席位发起（对手不得在你的回合强发翻牌偷一回合）
        const intentGate = planFlipIntentGate({
          sender: w.from,
          sideToMove: this.state.sideToMove,
          seatColorOf: seat => this.hooks.getSeatColor(seat),
          flipNo: w.flipNo,
          expectedFlipNo: this.state.flipNo + 1
        });
        if (intentGate.action !== 'accept') return;
        // B2：目标必须是当前局面的暗棋格（明棋/空格/越界不得白耗后续链节）
        if (!canFlipDarkCell(this.state.board.get(w.cell.file, w.cell.rank))) {
          this.toast('收到非法的翻棋请求（目标不是暗棋）', 'warn', 3);
          return;
        }
        this.pendingIntents.set(w.flipNo, w.cell);
        if (!this.flipBusy) this.revealLocal(w.flipNo);
        return;
      }
      case 'chain-reveal': {
        if (w.gameIndex !== gi || !this.state) return;
        // C1/N3：只接受当前待翻且本端已登记翻牌意图的链节揭示（阻断抢跑/预种揭示）
        const revealGate = planChainRevealGate({
          sender: w.from,
          flipNo: w.flipNo,
          expectedFlipNo: this.state.flipNo + 1,
          hasPendingIntent: this.pendingIntents.has(w.flipNo)
        });
        if (revealGate.action !== 'accept') return;
        const seat = w.from === 'host' ? 'host' : 'guest';
        const rec = this.reveals.get(w.flipNo) ?? { host: null, guest: null };
        rec[seat] = w.node;
        this.reveals.set(w.flipNo, rec);
        if (w.flipNo === this.state.flipNo + 1 && !this.flipBusy) this.tryResolveFlip(w.flipNo);
        return;
      }
      case 'flip-move': {
        if (w.gameIndex !== gi || !this.state) return;
        if (w.seat !== 'host' && w.seat !== 'guest') return;
        if (this.state.sideToMove !== this.hooks.getSeatColor(w.seat)) return;
        const cell = this.state.board.get(w.from.file, w.from.rank);
        if (cell.k !== 'open' && cell.k !== 'stack') return;
        const move = generateFlipMoves(this.state.board, w.from, cell.p.side)
          .find(m => m.to.file === w.to.file && m.to.rank === w.to.rank);
        if (!move) { this.toast('收到非法陷棋走法', 'warn'); return; }
        if (!matchesPreMoveHash(this.state, w.h)) {
          this.toast('陷棋局面哈希分叉，已拒绝该步', 'error', 5);
          return;
        }
        this.commitMove(move, true);
        return;
      }
      case 'flip-public-state': {
        if (w.gameIndex !== gi || this.hooks.getMySeat() !== null) return;  // 仅观众接收
        try { assertPublicView(w.view); } catch (e) { console.error('[FLIP] 观众帧含非法公开视图', e); return; }
        // 观众按公开视图重建只读画面（不落子、不持有暗棋身份）
        this.applySpectatorView(w.view);
        return;
      }
      case 'flip-undo-req': {
        // A4/B1：下限/基准/可执行性预检 → 人工确认浮层 → 同意后先发 ack 再回退（失败停局）
        if (w.from !== 'host' && w.from !== 'guest') return;
        const mySeat = this.mySeatOf();
        if (!mySeat) return;
        const actions = this.state?.actions ?? [];
        // A3：悔棋共识统一走 UndoConsensus 查表（陷棋策略注册在 core/flip/undo.ts，与象棋同一接口）
        const consensus = undoConsensusFor('flip');
        if (!consensus) return;
        const decision = consensus.planRequest({
          hasState: !!this.state,
          gameIndexOk: w.gameIndex === gi,
          baseLen: w.baseLen,
          steps: w.steps,
          actions,
          pending: this.flipUndoPending,
          requester: w.from,
          mySeat,
          executable: this.canUndoNow().ok
        });
        if (decision.kind === 'ignore') return;
        if (decision.kind === 'nack') {
          this.send({ t: 'flip-undo-nack', gameIndex: gi, baseLen: w.baseLen, steps: w.steps, from: mySeat, reason: decision.reason });
          this.toast(decision.reason, 'warn');
          return;
        }
        this.setFlipUndoPending({ requester: w.from, baseLen: w.baseLen, steps: w.steps });
        const turn = Math.floor(actions.length / 2) + 1;
        this.hooks.getHud()?.showUndoRequest?.({
          requesterName: w.from === 'host' ? '房主' : '客人',
          steps: w.steps,
          turn,
          onAccept: () => this.respondFlipUndo(w.baseLen, w.steps, true),
          onReject: () => this.respondFlipUndo(w.baseLen, w.steps, false)
        });
        return;
      }
      case 'flip-undo-ack': {
        const mySeat = this.mySeatOf();
        if (!mySeat) return;
        const actions = this.state?.actions ?? [];
        const consensus = undoConsensusFor('flip');
        if (!consensus) return;
        const decision = consensus.planAck({
          pending: this.flipUndoPending,
          mySeat,
          from: w.from,
          peer: this.peerSeat(),
          baseLen: w.baseLen,
          steps: w.steps,
          actions,
          executable: this.canUndoNow().ok
        });
        if (decision.kind === 'ignore') { this.toast(decision.reason, 'warn'); return; }
        if (decision.kind === 'halt') { this.signalHalt(decision.reason); return; }
        this.setFlipUndoPending(null);
        if (!this.applyAgreedUndo(w.baseLen, w.steps)) {
          this.signalHalt('陷棋悔棋回退失败：双方局面无法收敛');
          return;
        }
        this.toast('对方同意悔棋', 'success', 2.2);
        return;
      }
      case 'flip-undo-nack': {
        const p = this.flipUndoPending;
        if (!p || p.requester !== this.mySeatOf() || w.from !== this.peerSeat()) return;
        this.setFlipUndoPending(null);
        this.toast(`对方拒绝悔棋：${w.reason || '跨越最近翻棋'}`, 'warn');
        return;
      }
      case 'flip-undo-cancel': {
        const p = this.flipUndoPending;
        if (!p || p.requester !== w.from || w.from !== this.peerSeat()) return;
        if (p.requester === this.peerSeat()) this.hooks.getHud()?.hideUndoRequest?.();
        this.setFlipUndoPending(null);
        this.toast('对方撤回了悔棋请求', 'info', 2);
        return;
      }
      case 'flip-resign': {
        this.endgame.onResignWire(w, gi);
        return;
      }
      case 'flip-next': {
        if (w.gameIndex !== gi + 1) return;
        // A3 同源：下一局只能由房主发起
        if (w.from !== 'host') return;
        const ms = this.hooks.getNet()?.matchSession;
        if (ms) ms.nextGame();   // 客端镜像局号：drawIndexChain / chain seed 与房主同源
        this.resetLocalGame();
        this.startNetChain();
        this.pushPublicStateToSpectators();
        return;
      }
    }
  }

  /** 观众只读帧白名单：仅公开视图 / 终局 / 玩法契约 / 局号，绝不进入私有状态机 */
  private handleSpectatorWire(w: FlipWire, gi: number): void {
    switch (w.t) {
      case 'flip-public-state': {
        if (w.gameIndex !== gi) return;
        try { assertPublicView(w.view); } catch (e) { console.error('[FLIP] 观众帧含非法公开视图', e); return; }
        this.applySpectatorView(w.view);
        return;
      }
      case 'flip-gameover': {
        if (w.gameIndex !== gi) return;
        this.endReason = { winner: w.winner, loser: w.loser, by: w.by };
        this.reportGameOverOnStage();
        return;
      }
      case 'mode-accept': {
        this.modeProposal = null;
        this.showModeNegotiate(w.mode, '对方已同意，正在切换…', false);
        this.setRequestedMode(w.mode, false);
        void this.switchMode(w.mode);
        return;
      }
      case 'mode-reject': {
        this.modeProposal = null;
        this.hideModeNegotiate();
        return;
      }
      case 'flip-next': {
        if (w.gameIndex !== gi + 1) return;
        const ms = this.hooks.getNet()?.matchSession;
        if (ms) ms.nextGame();
        this.resetLocalGame();
        return;
      }
      default: return;   // 观众不处理 flip-intent / chain-reveal / flip-move / undo 等私有动作帧
    }
  }

  /** 提议切换玩法（§7 先联机后选玩法） */
  proposeMode(target: GameModeId): void {
    if (!this.isNet() || this.hooks.getMySeat() === null) return;
    if (!this.isLinkAlive()) { this.toast('连接已断开，无法发起玩法协商', 'warn'); return; }
    const decline = (reason: string) => {
      this.showModeNegotiate(target, reason, false, 2400);
      this.toast(reason, 'warn', 2.6);
    };
    if (this.hooks.isNetGameInProgress?.()) { decline('对局进行中不可切换玩法'); return; }
    if (target === this.requestedMode) { decline('当前已是该玩法'); return; }
    const seat = this.mySeatOf();
    if (!seat) { decline('未就绪，无法发起协商'); return; }
    this.modeProposal = { mode: target, from: seat };   // 供收到 mode-accept 时核对提议存在
    // 两个入口（玩法按钮 / 联机面板提议）统一展示协商浮层；校验通过后才挂起，避免失败也卡"正在协商"
    this.showModeNegotiate(target, '正在协商……', false);
    this.send({ t: 'mode-propose', mode: target, from: seat });
    this.toast(`已提议切换玩法为「${target === 'flip' ? '陷棋' : '象棋'}」，等待对方确认`, 'info', 3);
  }

  /** 响应对方玩法提议（由 UI 确认按钮/快捷键调用） */
  respondModeProposal(accept: boolean): void {
    if (!this.modeProposal) return;
    if (!this.isLinkAlive()) {
      this.cancelNegotiations();
      this.toast('连接已断开，协商已撤销', 'warn');
      return;
    }
    const target = this.modeProposal.mode;
    const seat = this.mySeatOf();
    this.modeProposal = null;
    if (!seat) return;
    this.showModeNegotiate(target, accept ? '已同意，正在切换…' : '已拒绝切换', false, accept ? 0 : 1800);
    this.send(accept
      ? { t: 'mode-accept', mode: target, from: seat }
      : { t: 'mode-reject', mode: target, from: seat, reason: '对方拒绝切换玩法' });
    if (accept) this.setRequestedMode(target, true);
  }

  private applySpectatorView(view: FlipPublicView): void {
    this.spectatorView = view;
    const pg = this.hooks.getSceneSys()?.piecesGroup;
    if (!pg) return;
    while (pg.children.length) pg.remove(pg.children[0]);
    const batch = this.ensureSiloBatch();
    batch.reset();
    this.silos.clear(); this.pieceMeshes.clear();
    for (let i = 0; i < FLIP_CELLS; i++) {
      const c = flipFromIndex(i);
      const w = flipToWorld(c.file, c.rank);
      const cell = view.cells[i];
      if (cell?.k === 'dark' || cell?.k === 'open' && cell.pressed) {
        const silo = batch.get(c.file, c.rank);
        if (cell.k === 'open') silo.setPressed(true);
        this.silos.set(i, silo);
      }
      if (cell?.k === 'open') {
        const mesh = this.stage.createPieceMesh(cell.p.type, cell.p.side);
        mesh.position.set(w.x, 0, w.z);
        mesh.userData.cell = c;
        pg.add(mesh);
        this.pieceMeshes.set(i, mesh);
      }
    }
    if (this.flipStatus) {
      this.flipStatus.textContent = `陷棋（观战）· 已翻 ${view.flipNo} 次 · 牌池 ${view.pool.length} 枚`;
    }
    this.hooks.getHud()?.renderFlipStates?.(view);
  }

  /** 重开/下一局：清终局与全部瞬态（animator.killAll 可能跳过 onComplete，flipBusy 必须显式归零） */
  resetLocalGame(): void {
    if (!this.active) return;
    this.endgame.resetLocalGame();
    this.gameOverReported = false;
  }

  // -------------------------------------------------------------------------
  // 终局面板 / 回合推进 / AI / HUD
  // -------------------------------------------------------------------------

  /** 是否已终局（含认输 endReason）；全局菜单契约据此区分对局进行中与局间 */
  isGameOver(): boolean {
    return !!this.endReason || (!!this.state && this.state.status() !== 'playing');
  }

  /** 终局语义：溃散由 FlipState 判，认输由 endReason 承载 */
  private endResult(): FlipEndReason | null {
    if (this.endReason) return this.endReason;
    if (!this.state) return null;
    const w = this.state.winner();
    return w ? { winner: w, loser: flipOpposite(w), by: 'rout' } : null;
  }

  /** 面板视角：联机取本座位阵营；单机人机取玩家阵营；单机双人保持中立 */
  private mySide(): FlipSide | null {
    if (this.isNet()) {
      const seat = this.hooks.getMySeat();
      return seat ? this.hooks.getSeatColor(seat) : null;
    }
    if (this.hooks.getAiEnabled()) return this.hooks.getHumanSide() as FlipSide;
    return this.state?.sideToMove ?? null;   // 双人本地：当前行棋方认输
  }

  /** 终局信息只由公开视图派生，不泄露暗棋身份（观众传 spectatorView） */
  private buildGameOverInfo(viewOverride?: FlipPublicView): any | null {
    return this.endgame.buildGameOverInfo(viewOverride);
  }

  private afterAction(): void {
    // 🔴 AI 动作落定即解锁：aiBusy 不在这里清零会使 adapter.isLocked() 永久为真（第二回合死锁）
    this.endgame.afterAction();
  }

  /** 井盖文字随视角正向可读：每帧按相机方位批量旋盖（InstancedMesh），与联机/AI/终局态无关 */
  private orientSilos(): void {
    if (!this.silos.size) return;
    const cam = this.hooks.getSceneSys()?.camera;
    if (!cam) return;
    this.siloBatch?.faceAll(cam);
  }

  /**
   * 迷阵明棋逐帧动画：与象棋态共用 animatePieceFrame（待机 / 步态 / 朝向 / _busy 死手保险）。
   * 安全上下文：无 9×10 gs.board ⇒ board=null，不消费 facingTarget；
   * 转场/终局崩解期间（this.transitioning）与 GroupBeat 持有（routHold/routOwned）一律跳过，
   * 绝不覆写崩解残破骨骼（见 switchMode 终局摘引用守卫）。
   */
  private animateOpenPieces(dt: number, timing?: FlipPieceFrameTiming): void {
    const deps = this.pieceFrameDeps;
    if (!deps || this.transitioning || !this.pieceMeshes.size) return;
    let frame: FlipPieceFrameTiming;
    if (timing) frame = timing;
    else {
      // 复用同一默认时间片对象：timing 缺省时不再每帧新建对象
      const d = this._defaultTiming;
      d.tIdle = performance.now() / 1000;
      d.idleFrame = ++this.pieceIdleFrame;
      d.charDt = dt; d.effectiveDt = dt; d.farView = false; d.routHold = false; d.routOwned = null;
      frame = d;
    }
    const selMesh = this.selected?.mesh ?? null;
    const turnSide = this.state?.sideToMove ?? this.spectatorView?.sideToMove ?? null;
    const farView = timing ? timing.farView : !!(this.hooks.getSceneSys()?.farView);
    // P5 同款：复用单个帧上下文对象（只改 file/rank/index 与共享时间片），消除每帧 × 明棋数 的对象分配
    if (!this._pieceFrameCtx) {
      this._pieceFrameCtx = this.stage.buildPieceFrameContext({
        file: 0, rank: 0, index: 0, selMesh: null, turnSide: null, board: null,
        tIdle: 0, idleFrame: 0, charDt: 0, effectiveDt: 0, farView: false, routHold: false, routOwned: null,
        deps
      });
    }
    const fc = this._pieceFrameCtx;
    fc.selMesh = selMesh; fc.turnSide = turnSide; fc.board = null;
    fc.tIdle = frame.tIdle; fc.idleFrame = frame.idleFrame;
    fc.charDt = frame.charDt; fc.effectiveDt = frame.effectiveDt;
    fc.farView = farView; fc.routHold = frame.routHold; fc.routOwned = frame.routOwned;
    fc.deps = deps;
    for (const [idx, pm] of this.pieceMeshes) {
      let c = this._coordTable[idx];
      if (!c) {
        const pos = flipFromIndex(idx);
        c = { file: pos.file, rank: pos.rank, frameIndex: this.stage.pieceFrameIndex(pos.file, pos.rank, 8, true) };
        this._coordTable[idx] = c;
      }
      fc.file = c.file; fc.rank = c.rank; fc.index = c.frameIndex;
      this.stage.animatePieceFrame(pm, fc);
    }
  }

  /** 主循环每帧调用（仅陷棋态执行） */
  tick(dt: number, timing?: FlipPieceFrameTiming): void {
    if (!this.active) return;
    this.orientSilos();
    this.animateOpenPieces(dt, timing);
    if (!this.state || this.transitioning) return;
    if (this.isNet() || !this.hooks.getAiEnabled() || this.isGameOver()) return;
    if (this.state.sideToMove !== flipOpposite(this.hooks.getHumanSide() as FlipSide)) return;
    if (this.stage.animator.isBusy || this.flipBusy || this.aiBusy) { this.aiCooldown = 0.18; return; }
    this.aiCooldown -= dt;
    if (this.aiCooldown > 0) return;
    this.aiCooldown = 0.18;
    this.endgame.beginAiTurn();
    try {
      const view = projectPublicView(this.state);
      // 难度接线：入门/进阶/高手/大师 → different determinizations（此前全档恒 4）
      const detByLevel: Record<number, number> = { 1: 2, 2: 4, 3: 8, 4: 12 };
      const decision = decideFlipAction({
        view, side: this.state.sideToMove,
        determinizations: detByLevel[this.hooks.getDifficulty()] ?? 4
      });
      if (!decision) { this.aiBusy = false; return; }
      let ok = false;
      if (decision.kind === 'flip' && decision.cell) {
        // AI 只决定翻哪一格，身份由 CSPRNG 抽取（与人类玩家同源，不存在偷看）
        const pool = derivePool(this.state.board, this.state.captured);
        const idx = drawIndexLocal(this.state.gameIndex, this.state.flipNo + 1, decision.cell, pool.length);
        ok = this.commitFlip(decision.cell, pool[idx]!);
      } else if (decision.kind === 'move' && decision.move) {
        ok = this.commitMove(decision.move, false);
      }
      if (!ok) this.aiBusy = false;
    } catch (e) {
      console.warn('[FLIP:ai] 思考异常', e);
      this.aiBusy = false;
    }
  }

  private updateHud(): void {
    if (!this.state) return;
    const hud = this.hooks.getHud();
    const dom = this.dom();
    const turnLabel = dom.getTurnLabel();
    const turnMeta = dom.getTurnMeta();
    if (turnLabel) turnLabel.textContent = `${sideName(this.state.sideToMove)}行动`;
    if (turnMeta) turnMeta.textContent = `第 ${Math.floor(this.state.actions.length / 2) + 1} 手`;
    const view = projectPublicView(this.state);
    const undoMax = maxUndoSteps(this.state.actions);
    if (this.flipStatus) {
      this.flipStatus.textContent = `陷棋 · 已翻 ${view.flipNo} 次 · 牌池 ${view.pool.length} 枚 · 可悔 ${undoMax} 步`;
    }
    // 三类公开棋子状态：存活（场上明棋）/ 击杀（已吃明棋）/ 剩余（牌池只报数量，不泄露暗棋身份）
    this.hooks.getHud()?.renderFlipStates?.(view);
    // 陷棋全部状态变更（翻棋/走吃/共识悔棋/开局/下一局）共用此出口向观众推公开视图（P1-2/2b）
    this.pushPublicStateToSpectators();
    void hud;
  }

  /** 调试句柄快照（只含公开视图） */
  debugSnapshot(): any {
    return {
      active: this.active,
      mode: this.requestedMode,
      view: this.state ? serializePublicView(projectPublicView(this.state)) : null,
      hash: this.state ? publicViewHash(projectPublicView(this.state)) : null,
      maxUndoSteps: this.state ? maxUndoSteps(this.state.actions) : 0,
      flipNo: this.state?.flipNo ?? 0
    };
  }
}

export default FlipRuntime;
