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
import { createPieceMesh } from './render/pieceFactory.ts';
import { animator, Easing } from './render/animator.ts';
import { createBoard } from './render/boardMesh.ts';
import { createFlipBoard } from './render/flipBoardMesh.ts';
import { createFlipSiloBatch, type FlipSiloBatch, type FlipSiloHandle } from './render/flipSiloBatch.ts';
import { playBoardFlip, isBoardFlipping, isBoardFlippingAlive, abortBoardFlip } from './render/boardFlip.ts';
import { playBoardContractTransition, playBoardExpandTransition, abortBoardFold, isBoardFoldAlive } from './render/boardFold.ts';
import { playPieceExit, playSiloRowsDrop, playFlipExit, playPieceEnter, MODE_TRANSITION } from './render/modeTransition.ts';
import { decideFlipAction } from './ai/flipEngine.ts';
import { createFlipChain, chainTipHex, hexToBytes, bytesToHex, ChainVerifier, type FlipChain } from './net/flipChain.ts';
import { encodeFlipWire, decodeFlipWire, isFlipWireText, type FlipWire, type FlipMode } from './net/flipWire.ts';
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
import { FlipState, type FlipAction } from './core/flip/state.ts';
import { checkUndoFloor, maxUndoSteps } from './core/flip/undo.ts';
import { DEFAULT_MODE_ID, normalizeMode } from './core/defaultMode.ts';

export interface FlipRuntimeHooks {
  getSceneSys(): any;
  getBoardGroup(): any;       // sceneSys.boardGroup（翻转容器）
  getEffects(): any;
  getHud(): any;
  getInput(): any;
  getNet(): any;
  getNetModeRole(): 'host' | 'guest' | 'spectator' | null;
  getMySeat(): 'host' | 'guest' | null;
  getSeatColor(seat: 'host' | 'guest'): FlipSide;
  getAiEnabled(): boolean;
  getDifficulty(): number;
  getHumanSide(): string;
  sendPeer(text: string): boolean;
  fanoutSpectators(text: string): void;
  /** 传入缓存的象棋棋子网格时复挂，不重建（消除切回卡顿）；缺省首次构建 */
  resetXiangqiBoard(cachedPieceNodes?: any[]): void;
  /** 象棋是否处于初始 32 子（否则首次缓存前需归位，避免缓存到残局） */
  isXiangqiInitial(): boolean;
  /** 离开象棋前是否终局态（决定棋子退场用「残存破败原地消散」还是「飞起消隐」） */
  isXiangqiEndgame(): boolean;
  /** 共享舞台单一复位契约：演出/输入/AI/特效/终局标志/棋子表现一次性归零 */
  resetSharedStage(reason: string, opts?: { forceKillBoardFlip?: boolean; keepRoutPose?: boolean }): void;
  /** 离开象棋时只摘 pieceMeshes 引用，不 dispose（网格由 xiangqiCache 持有） */
  clearXiangqiVisualCache(): void;
  syncControls(): void;
  onGameOver(info: any): void;
  onGameReset(): void;
  /** 全面沿用象棋 CombatDirector 走子/吃子演出（步态、接近、击打、消散） */
  playCombatMove(move: FlipMove, movingMesh: any, captureMesh: any, onComplete: () => void): void;
  /** 全面沿用象棋 RoutSequence 溃散终局演出 */
  playRoutEnd(winner: FlipSide, onComplete: () => void): void;
  /** 切玩法前中止终局演出（其 worldDt=0 会冻结棋盘翻转补间） */
  abortRout(): void;
  /** 联机态是否「对局进行中」（已落子且未终局）——仅此时禁止切玩法 */
  isNetGameInProgress(): boolean;
  /** 联机切玩法后清理旧玩法的悔棋挂起 / 队列 / 战绩摘要 */
  onModeSwitchNetReset(): void;
}

type Snapshot = { board: FlipBoard; captured: FlipPiece[]; sideToMove: FlipSide; actions: FlipAction[] };
type FlipEndReason = { winner: FlipSide; loser: FlipSide; by: 'rout' | 'resign' };

const UNDO_FLOOR_TOAST = '最近一步是翻棋，不能悔棋——翻棋结果不可撤回';
const CHAIN_SEED_KEY = 'qin-flip-chain-seed-v1';

function sideName(s: FlipSide): string { return s === 'r' ? '红方' : '黑方'; }

export class FlipRuntime {
  readonly hooks: FlipRuntimeHooks;
  /** 当前画面是否为陷棋（boot 默认 false） */
  active = false;
  /** 房间级玩法契约（默认象棋；来源契约见 core/defaultMode.ts） */
  requestedMode: FlipMode = DEFAULT_MODE_ID;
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
  private aiCooldown = 0;
  private aiBusy = false;
  private flipBusy = false;
  /** 认输终局原因（FlipState.status() 只判溃散，不含认输语义） */
  private endReason: FlipEndReason | null = null;
  /** 本局终局浮层已上报标记（防 B2/演出收尾或竞态重复弹回） */
  private gameOverReported = false;

  // —— 联机哈希链状态 ——
  private myChain: FlipChain | null = null;
  private verifiers: { host: ChainVerifier | null; guest: ChainVerifier | null } = { host: null, guest: null };
  private tips: { host: string | null; guest: string | null } = { host: null, guest: null };
  private reveals = new Map<number, { host: string | null; guest: string | null }>();
  private pendingIntents = new Map<number, FlipCoord>();
  private modeProposal: { mode: FlipMode; from: string } | null = null;
  private flipUndoPending: { requester: 'host' | 'guest'; baseLen: number; steps: number } | null = null;
  /** 观众只读公开视图（由 flip-public-state 驱动，不持有私有 FlipState） */
  private spectatorView: FlipPublicView | null = null;

  // —— UI 元素 ——
  private btnMode: HTMLElement | null = null;
  private flipStatus: HTMLElement | null = null;
  private modeNegotiate: HTMLElement | null = null;
  private modeNegotiateTitle: HTMLElement | null = null;
  private modeNegotiateStatus: HTMLElement | null = null;
  private modeNegotiateActions: HTMLElement | null = null;
  private modeNegotiateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(hooks: FlipRuntimeHooks) {
    this.hooks = hooks;
    this.initUI();
  }

  // -------------------------------------------------------------------------
  // UI（textContent 渲染纪律，不改默认首屏结构）
  // -------------------------------------------------------------------------

  private initUI(): void {
    this.btnMode = document.getElementById('btn-mode');
    this.flipStatus = document.getElementById('flip-status');
    this.modeNegotiate = document.getElementById('mode-negotiate');
    this.modeNegotiateTitle = document.getElementById('mode-negotiate-title');
    this.modeNegotiateStatus = document.getElementById('mode-negotiate-status');
    this.modeNegotiateActions = document.getElementById('mode-negotiate-actions');
    // 🔴 玩法按钮由全局菜单统一接线（modeRegistry.active().requestModeSwitch()），
    //    本模块只提供 requestModeSwitch()，不再自行抢绑 DOM 事件。
    const negAccept = document.getElementById('btn-mode-negotiate-accept');
    const negReject = document.getElementById('btn-mode-negotiate-reject');
    if (negAccept) negAccept.addEventListener('click', () => this.respondModeProposal(true));
    if (negReject) negReject.addEventListener('click', () => this.respondModeProposal(false));
  }


  /** 联机玩法协商浮层：首行突出「切换玩法：玩法名称」，次行动态状态 */
  private showModeNegotiate(mode: FlipMode, status: string, showActions = false, autoHideMs = 0): void {
    if (this.modeNegotiateTimer) { clearTimeout(this.modeNegotiateTimer); this.modeNegotiateTimer = null; }
    if (!this.modeNegotiate) return;
    if (this.modeNegotiateTitle) {
      this.modeNegotiateTitle.textContent = `切换玩法：${mode === 'flip' ? '陷棋' : '象棋'}`;
    }
    if (this.modeNegotiateStatus) this.modeNegotiateStatus.textContent = status;
    if (this.modeNegotiateActions) this.modeNegotiateActions.hidden = !showActions;
    this.modeNegotiate.classList.add('is-visible');
    this.modeNegotiate.setAttribute('aria-hidden', 'false');
    if (autoHideMs > 0) {
      this.modeNegotiateTimer = setTimeout(() => this.hideModeNegotiate(), autoHideMs);
    }
  }

  private hideModeNegotiate(): void {
    if (this.modeNegotiateTimer) { clearTimeout(this.modeNegotiateTimer); this.modeNegotiateTimer = null; }
    if (!this.modeNegotiate) return;
    this.modeNegotiate.classList.remove('is-visible');
    this.modeNegotiate.setAttribute('aria-hidden', 'true');
  }

  /** 联机链路是否仍在线：所有协商发起/应答均以此为准，不靠浮层或缓存状态猜。 */
  private isLinkAlive(): boolean {
    const net = this.hooks.getNet();
    return !!(net?.ready && !net.halted && !net.disconnected && net.peer?.isOpen);
  }

  /** 断线 / 停局 / 离场：撤销全部挂起协商，杜绝浮层卡死与状态残留。 */
  cancelNegotiations(): void {
    this.modeProposal = null;
    this.flipUndoPending = null;
    this.hideModeNegotiate();
  }

  /** 是否存在真正挂起的协商（用于两类协商互斥；拒绝/提示浮层不算挂起）。 */
  hasPendingNegotiation(): boolean {
    return !!(this.modeProposal || this.flipUndoPending);
  }

  /** 协商浮层是否可见（断线看门狗用于兜底收起提示/转场中的残留浮层）。 */
  hasVisibleNegotiateUI(): boolean {
    return !!this.modeNegotiate?.classList.contains('is-visible');
  }

  private toast(msg: string, type = 'info', life = 2.6): void {
    this.hooks.getHud()?.showToast?.(msg, type, life);
  }

  private isNet(): boolean { return !!this.hooks.getNetModeRole(); }

  /** 补间被 killAll / 终局 worldDt=0 冻结后，_flipping / transitioning 残留 ⇒ 自愈 */
  private recoverStuckTransition(): void {
    if (isBoardFlipping() && !isBoardFlippingAlive()) abortBoardFlip();
    if (this.transitioning && !isBoardFlipping() && !isBoardFoldAlive()) {
      this.transitioning = false;
      this.hooks.getInput()?.setEnabled?.(true);
    }
  }

  /** 32 枚井盖 InstancedMesh 合批：整批一次挂载，32 枚共享 10 个 draw call */
  private ensureSiloBatch(): FlipSiloBatch {
    if (this.siloBatch && this.siloBatch.root.parent) return this.siloBatch;
    if (this.siloBatch) this.siloBatch.dispose();
    this.siloBatch = createFlipSiloBatch();
    this.siloGroup = this.siloBatch.root;
    this.hooks.getBoardGroup()?.add(this.siloBatch.root);
    return this.siloBatch;
  }

  /** 全局菜单「玩法」按钮的唯一入口（本地直切 / 联机协商） */
  requestModeSwitch(): void {
    const next: FlipMode = this.active ? 'xiangqi' : 'flip';
    if (this.isNet()) {
      // 联机态：功能菜单的「玩法」按钮直接发起协商，浮层显示目标玩法 + 正在协商
      if (!this.isLinkAlive()) { this.toast('连接已断开，无法发起玩法协商', 'warn'); return; }
      if (this.hooks.getNet()?.undoPending) { this.toast('悔棋协商中，请先完成或撤销', 'warn'); return; }
      if (this.hooks.getMySeat() === null) { this.toast('观战席不可发起玩法切换', 'warn'); return; }
      this.showModeNegotiate(next, '正在协商……', false);
      this.proposeMode(next);
      return;
    }
    this.recoverStuckTransition();
    if (this.transitioning) { this.toast('棋盘翻转中，请稍候', 'warn'); return; }
    this.setRequestedMode(next, false);
    void this.switchMode(next);
  }

  /** 房间级玩法契约设定；withTransition=true 时同步切换当前画面 */
  setRequestedMode(mode: FlipMode, withTransition = false): void {
    this.requestedMode = mode;
    if (this.btnMode) this.btnMode.textContent = mode === 'flip' ? '玩法：陷棋' : '玩法：象棋';
    if (withTransition && this.active !== (mode === 'flip')) void this.switchMode(mode);
  }

  /** 房间链接入房时带回的玩法；不静默降级，不一致则握手期拒绝开局 */
  applyRoomMode(mode: FlipMode | undefined): void {
    const target: FlipMode = normalizeMode(mode);
    this.setRequestedMode(target, false);
    if (this.requestedMode === 'flip' && !this.active) void this.switchMode('flip');
  }


  // -------------------------------------------------------------------------
  // 场景切换（棋盘翻转转场；默认 boot 不触发）
  // -------------------------------------------------------------------------

  async switchMode(target: FlipMode): Promise<void> {
    const wantFlip = target === 'flip';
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
    this.recoverStuckTransition();
    if (this.transitioning) return;   // 真转场进行中，防重入
    const holder = this.hooks.getBoardGroup();
    const sceneSys = this.hooks.getSceneSys();
    if (!holder || !sceneSys) return;
    if (isBoardFlipping()) abortBoardFlip();
    abortBoardFold();   // 清掉任何残留折页代理（含被 killAll 截断的旧转场）
    holder.rotation.x = 0;
    // killAll 后显式清本玩法瞬态，防新局锁盘
    this.flipBusy = false;
    this.aiBusy = false;
    this.hooks.getHud()?.hideGameOver?.();

    // 同玩法再点「玩法」＝重新开局（不静默无响应）
    if (wantFlip === this.active) {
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

    this.transitioning = true;
    this.hooks.getInput()?.setEnabled?.(false);
    this.clearSelection();
    this.requestedMode = target;
    if (this.btnMode) this.btnMode.textContent = wantFlip ? '玩法：陷棋' : '玩法：象棋';
    if (this.flipStatus) this.flipStatus.hidden = !wantFlip;
    const remainRow = document.getElementById('flip-remain-row');
    if (remainRow) remainRow.hidden = !wantFlip;

    const finishTransition = () => {
      this.transitioning = false;
      this.hideModeNegotiate();
      this.hooks.getInput()?.setEnabled?.(true);
      this.hooks.syncControls();
    };

    // 换盘点：清棋子 / 状态 / 联机瞬态；返回目标棋盘 Group 供落位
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
        if (emptyBoard) this.ensureSiloBatch().setDropAll(MODE_TRANSITION.siloDropHeight);
        return this.flipBoardCache || createFlipBoard();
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
      return this.xiangqiCache?.boards?.[0] || createBoard();
    };

    // 阶段②：象棋→陷棋 = 四周机械折叠收缩到陷棋台面尺寸；逆向 = 外翼机械展开回象棋台面
    const startFold = () => {
      if (wantFlip && !this.active) {
        let oldBoard = holder.children.find((c: any) => c.name === 'board') || holder.children[0];
        if (!oldBoard) { oldBoard = createBoard(); holder.add(oldBoard); }
        playBoardContractTransition({
          holder,
          oldBoard,
          onMidpoint: () => swapAtMidpoint([oldBoard], true, true),
          onComplete: () => playSiloRowsDrop(this.siloBatch, finishTransition)
        });
        return;
      }
      const oldBoards = holder.children.slice();
      const sourceBoard = this.xiangqiCache?.boards?.[0] || createBoard();
      playBoardExpandTransition({
        holder,
        sourceBoard,
        onMidpoint: () => {
          const b = swapAtMidpoint(oldBoards, true, false);
          // 延伸期间先隐藏在场棋子（可能由缓存复挂或全量重建），待阶段③随机错峰回落
          for (const p of sceneSys.piecesGroup.children) p.visible = false;
          return b;
        },
        onComplete: () => playPieceEnter(sceneSys.piecesGroup.children.slice(), finishTransition)
      });
    };

    // 阶段①：象棋→陷棋播棋子退场；陷棋→象棋按当下棋子/井盖状态退场
    //（终局：破败明棋先原地崩解，再井盖飞离；非终局：明棋与井盖同步飞离消隐）
    if (leavingXiangqi) playPieceExit(exitPieces, isEndgame, startFold);
    else if (leavingFlip) playFlipExit(this.siloBatch, closedCells, exitPieces, isEndgame, startFold);
    else startFold();
  }

  /** 进入陷棋：建立 32 暗格初始态并布置井盖 */
  enterFlipState(): void {
    this.hooks.getHud()?.setRuleMode?.('flip');   // 帮助面板规则随玩法切换
    setCoordMapper(flipToWorld);   // 棋子演出 / 落点提示 / 阻塞叉 / 声像全走 4×8 坐标
    // 落点/击杀提示抬到井盖之上（0.0605）、明棋之下（靠深度测试被明棋遮挡）
    this.hooks.getEffects()?.setHintLayer?.(0.068, 4);
    this.active = true;
    this.snapshots = [];
    this.endReason = null;
    this.gameOverReported = false;
    this.hooks.onGameReset();
    if (this.hooks.getMySeat() === null) {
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
    if (this.isNet()) this.startNetChain();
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
      }
      if (cell.k === 'open' || cell.k === 'stack') {
        const mesh = createPieceMesh(cell.p.type, cell.p.side);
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
      const mesh = createPieceMesh(cell.p.type, cell.p.side);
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
      isLocked: () => this.transitioning || this.flipBusy || animator.isBusy || this.aiBusy || this.isGameOver()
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
        if (this.selected) this.silos.get(this.selected.rank * 4 + this.selected.file)?.setSelected(false);
        this.selected = { file: sel.file, rank: sel.rank, side: sel.side, mesh: sel.mesh, moves: sel.moves };
        this.hooks.getEffects()?.highlightSelected?.(sel.mesh);
        this.hooks.getEffects()?.showMoveHints?.(sel.moves);
        this.silos.get(sel.rank * 4 + sel.file)?.setSelected(true);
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
        if (mesh) animator.shakeMesh(mesh, 0.12, 0.3);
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
    if (this.transitioning || this.flipBusy || animator.isBusy || this.isGameOver()) return false;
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
    const mesh = createPieceMesh(piece.type, piece.side);
    mesh.position.set(w.x, -0.55, w.z);
    mesh.userData.cell = cell;
    this.hooks.getSceneSys()?.piecesGroup?.add(mesh);
    this.pieceMeshes.set(idx, mesh);
    // 棋子升起与井盖对开同帧起步（0.42s 略长于 0.38s 掀盖）：
    // 升起过程中井盖完整掀开，井口环随盖瓣一并收没。
    animator.add({
      duration: 0.42, lock: true, easing: Easing.easeOutCubic,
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
    const preHash = !fromRemote && this.isNet()
      ? computePreMoveHash(this.state) : null;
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
    // 全面沿用象棋 CombatDirector：步态接地 / 接近 / 击打 / 吃子消散 / 冲击等级
    this.hooks.playCombatMove(move, mesh, victim, finish);
    if (!fromRemote && this.isNet() && preHash) this.sendFlipMove(move, preHash);
    return true;
  }

  /** 悔棋（单机与联机共用下限；不跨越最近翻棋） */
  requestUndo(stepsWanted: number): boolean {
    if (!this.state || this.transitioning || animator.isBusy || this.flipBusy || this.aiBusy) return false;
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

  /** 认输：本地终局面板 + 联机 flip-resign 同步（不复用 9×10 netResign） */
  requestResign(): boolean {
    if (!this.state || this.transitioning || this.isGameOver()) return false;
    const side = this.mySide();
    if (!side) { this.toast('观战席位不能认输', 'warn'); return false; }
    if (this.isNet() && !this.hooks.getNet()?.ready) {
      this.toast('联机未连接，认输无法同步给对方', 'warn'); return false;
    }
    this.endReason = { winner: flipOpposite(side), loser: side, by: 'resign' };
    this.aiBusy = false;
    this.flipUndoPending = null;
    this.clearSelection();
    if (this.isNet()) {
      const seat = this.mySeatOf();
      if (seat) this.send({ t: 'flip-resign', gameIndex: this.state.gameIndex || 1, from: seat });
    }
    this.finishWithRout();
    return true;
  }

  /** 终局溃散演出（沿用象棋 RoutSequence），演出后弹出终局面板 */
  private finishWithRout(): void {
    const w = this.endResult()?.winner ?? 'r';
    this.hooks.playRoutEnd(w, () => this.reportGameOver());
  }

  /** 房主开下一局：递增 matchSession 局号 → 复位 → 新哈希链 → 广播 flip-next */
  requestNextGame(): boolean {
    if (!this.isNet() || !this.state || this.hooks.getNetModeRole() !== 'host') return false;
    const ms = this.hooks.getNet()?.matchSession;
    if (!ms || this.hooks.getNet()?.halted) return false;
    const gi = ms.nextGame();
    // 🔴 先广播 flip-next 让客端同步局号，再建链广播 chain-tip(gi)。
    //    否则客端 gi 仍为上一局时会丢弃 chain-tip，导致「开下一局，房客翻棋即报错」。
    this.send({ t: 'flip-next', gameIndex: gi, from: 'host' });
    this.resetLocalGame();
    this.startNetChain();
    return true;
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
    this.flipUndoPending = { requester: seat, baseLen, steps };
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

  /** 已认证对端席位（观众无对端棋手，恒 null） */
  private peerSeat(): 'host' | 'guest' | null {
    const seat = this.mySeatOf();
    return seat === 'host' ? 'guest' : seat === 'guest' ? 'host' : null;
  }

  /** 取帧中声明的发送方席位；flip-move 的 from 是坐标，席位在 seat 字段 */
  private wireSeat(w: FlipWire): string | null {
    switch (w.t) {
      case 'flip-move': return w.seat;
      case 'flip-public-state': return null;
      case 'flip-gameover': return 'host';
      default: return w.from;
    }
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
    this.reveals.clear();
    this.pendingIntents.clear();
    // 🔴 转场途中可能已先收到对端 chain-tip：保留对端链尖/验证器，不随本次 startNetChain 清空
    const savedTips = this.tips;
    const savedVerifiers = this.verifiers;
    this.verifiers = { host: null, guest: null };
    this.tips = { host: null, guest: null };
    {
      this.tips[seat] = chainTipHex(this.myChain);
      // 🔴 本机也必须建自己的 ChainVerifier：tryResolveFlip 双源校验要求 host/guest 两个验证器齐备，
      //    仅靠 chain-tip 只会填对端槽，己方槽恒 null ⇒ 双端必报「链节校验失败」。
      this.verifiers[seat] = new ChainVerifier(this.myChain.tip);
      const peer = seat === 'host' ? 'guest' : 'host';
      if (savedTips[peer] && savedVerifiers[peer]) {
        this.tips[peer] = savedTips[peer];
        this.verifiers[peer] = savedVerifiers[peer];
      }
      this.send({ t: 'chain-tip', gameIndex: gi, tip: chainTipHex(this.myChain), from: seat });
    }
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
    if (!vA || !vB || !vA.canVerify(flipNo, nodeA) || !vB.canVerify(flipNo, nodeB)) {
      this.toast('链节校验失败，已拒绝本次翻牌', 'error', 5);
      return;
    }
    vA.verify(flipNo, nodeA);
    vB.verify(flipNo, nodeB);
    const pool = derivePool(this.state.board, this.state.captured);
    if (!pool.length) return;
    const idx = drawIndexChain(nodeA, nodeB, this.state.gameIndex, flipNo, cell, pool.length);
    const piece = pool[idx]!;
    this.pendingIntents.delete(flipNo);
    this.commitFlip(cell, piece);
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

  /** 收到联机帧；mode-* 可在象棋态提前到达。观众走只读白名单，host/guest 走对端席位绑定。 */
  handleWire(text: string): void {
    const w = decodeFlipWire(text);
    if (!w) { this.toast('收到无法识别的陷棋联机消息', 'warn'); return; }
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    if (this.mySeatOf() === null) { this.handleSpectatorWire(w, gi); return; }
    const fromPeer = this.hooks.getNetModeRole() !== 'spectator';
    // 对端帧席位绑定：from/seat 必须来自 DTLS 已认证的对端座位（C2/C3/C5/S07/S09）
    if (fromPeer) {
      const declared = this.wireSeat(w);
      if (declared !== null && declared !== this.peerSeat()) return;
    }
    switch (w.t) {
      case 'mode-propose': {
        // 仅「对局进行中」拒绝；终局 / 局间 / 未开局都允许协商切玩法
        // （此前额外判 isGameOver() 会把终局态误拒，导致陷棋分出胜负后无法切回象棋）
        if (this.hooks.isNetGameInProgress?.()) {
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
        if (this.tips[seat] === w.tip) return;
        const tipBytes = hexToBytes(w.tip);
        if (!tipBytes) return;
        this.tips[seat] = w.tip;
        this.verifiers[seat] = new ChainVerifier(tipBytes);
        // 🔴 回发本机 chain-tip 促成双向补齐：抵御 flip-next / chain-tip 乱序或丢帧。
        //    对端收到相同 tip 时会在开头 return，不构成消息风暴。
        const self = this.mySeatOf();
        if (self && self !== seat && this.tips[self]) {
          this.send({ t: 'chain-tip', gameIndex: gi, tip: this.tips[self]!, from: self });
        }
        return;
      }
      case 'flip-intent': {
        if (w.gameIndex !== gi || !this.state || w.flipNo !== this.state.flipNo + 1) return;
        this.pendingIntents.set(w.flipNo, w.cell);
        if (!this.flipBusy) this.revealLocal(w.flipNo);
        return;
      }
      case 'chain-reveal': {
        if (w.gameIndex !== gi || !this.state) return;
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
        if (!this.state || w.from !== 'host' && w.from !== 'guest') return;
        const floor = checkUndoFloor(this.state.actions, w.steps);
        if (w.baseLen !== this.state.actions.length || !floor.ok) {
          this.send({ t: 'flip-undo-nack', gameIndex: gi, baseLen: w.baseLen,
            steps: w.steps, from: this.mySeatOf() || 'guest', reason: floor.reason || '悔棋基准不符' });
          this.toast(floor.reason || UNDO_FLOOR_TOAST, 'warn');
          return;
        }
        const seat = this.mySeatOf();
        if (!seat) return;
        this.send({ t: 'flip-undo-ack', gameIndex: gi, baseLen: w.baseLen, steps: w.steps, from: seat });
        if (this.applyAgreedUndo(w.baseLen, w.steps)) this.toast('已同意对方悔棋', 'info', 2.2);
        return;
      }
      case 'flip-undo-ack': {
        this.flipUndoPending = null;
        if (this.applyAgreedUndo(w.baseLen, w.steps)) this.toast('对方同意悔棋', 'success', 2.2);
        return;
      }
      case 'flip-undo-nack': {
        this.flipUndoPending = null;
        this.toast(`对方拒绝悔棋：${w.reason || '跨越最近翻棋'}`, 'warn');
        return;
      }
      case 'flip-undo-cancel': {
        this.flipUndoPending = null;
        this.toast('对方撤回了悔棋请求', 'info', 2);
        return;
      }
      case 'flip-resign': {
        if (w.gameIndex !== gi || !this.state) return;
        if (w.from !== 'host' && w.from !== 'guest') return;
        const loser = this.hooks.getSeatColor(w.from);
        if (!this.endReason && !this.isGameOver()) {
          this.endReason = { winner: flipOpposite(loser), loser, by: 'resign' };
          this.aiBusy = false;
          this.flipUndoPending = null;
          this.clearSelection();
          this.finishWithRout();
        }
        return;
      }
      case 'flip-next': {
        if (w.gameIndex !== gi + 1) return;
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
        this.reportGameOver();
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
  proposeMode(target: FlipMode): void {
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
        const mesh = createPieceMesh(cell.p.type, cell.p.side);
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
    if (isBoardFlipping()) abortBoardFlip();
    this.transitioning = false;
    this.flipBusy = false;
    this.aiBusy = false;
    this.aiCooldown = 0.45;
    this.endReason = null;
    this.gameOverReported = false;
    this.flipUndoPending = null;
    this.pendingIntents.clear();
    this.reveals.clear();
    if (this.hooks.getMySeat() === null) {
      this.state = null;
      this.spectatorView = null;
      this.clearSelection();
      this.hooks.onGameReset();
      this.updateHud();
      this.hooks.syncControls();
      return;
    }
    this.state = new FlipState({ gameIndex: this.hooks.getNet()?.matchSession?.gameIndex ?? 0 });
    this.snapshots = [];
    this.checkpoint();
    this.clearSelection();
    this.rebuildScene();
    this.hooks.onGameReset();
    this.updateHud();
    this.hooks.syncControls();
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
    const s = this.state;
    const end = this.endResult();
    const view = viewOverride ?? (s ? projectPublicView(s) : null);
    if (!view || !end) return null;
    const mySide = this.mySide();
    const tone: 'win' | 'lose' | 'draw' = !mySide ? 'draw' : (end.winner === mySide ? 'win' : 'lose');
    const visible: Record<FlipSide, number> = { r: 0, b: 0 };
    for (const cell of view.cells) if (cell.k === 'open') visible[cell.p.side]++;
    return {
      title: `${sideName(end.winner)}胜`,
      detail: end.by === 'resign'
        ? `陷棋终局 · ${sideName(end.loser)}认输`
        : `陷棋终局 · ${sideName(end.loser)}溃散（无明棋可战 / 困毙）`,
      tone,
      stats: [
        ['终局方式', end.by === 'resign' ? '认输' : '溃散'],
        ['翻棋次数', String(view.flipNo)],
        ['牌池余量', String(view.pool.length)],
        ['红方明棋', String(visible.r)],
        ['黑方明棋', String(visible.b)]
      ],
      // 联机房主且未停局时开放「开下一局」；客端显示局间提示但不显示按钮
      canNext: this.isNet() && this.hooks.getNetModeRole() === 'host' && !this.hooks.getNet()?.halted,
      nextText: ''
    };
  }

  private reportGameOver(): void {
    if (this.gameOverReported) return;
    const view = this.state ? projectPublicView(this.state) : this.spectatorView;
    const end = this.endResult();   // 认输取 endReason，溃散由 FlipState.winner() 派生
    const info = this.buildGameOverInfo(view ?? undefined);
    if (info) {
      this.gameOverReported = true;
      this.hooks.onGameOver(info);
      // 公开视图不含终局语义：host 向观众广播终局帧，使观众同样弹终局面板并开启局间聊天窗口
      if (this.hooks.getNetModeRole() === 'host' && end && view) {
        const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
        this.hooks.fanoutSpectators(encodeFlipWire({
          t: 'flip-gameover', gameIndex: gi, winner: end.winner,
          loser: end.loser, by: end.by, from: 'host'
        }));
      }
    }
  }

  private afterAction(): void {
    if (!this.state) return;
    // 🔴 AI 动作落定即解锁：aiBusy 不在这里清零会使 adapter.isLocked() 永久为真（第二回合死锁）
    this.aiBusy = false;
    if (this.state.status() !== 'playing') {
      this.finishWithRout();
      return;
    }
    this.hooks.syncControls();
  }

  /** 井盖文字随视角正向可读：每帧按相机方位批量旋盖（InstancedMesh），与联机/AI/终局态无关 */
  private orientSilos(): void {
    if (!this.silos.size) return;
    const cam = this.hooks.getSceneSys()?.camera;
    if (!cam) return;
    this.siloBatch?.faceAll(cam);
  }

  /** 主循环每帧调用（仅陷棋态执行） */
  tick(dt: number): void {
    if (!this.active) return;
    this.orientSilos();
    if (!this.state || this.transitioning) return;
    if (this.isNet() || !this.hooks.getAiEnabled() || this.isGameOver()) return;
    if (this.state.sideToMove !== flipOpposite(this.hooks.getHumanSide() as FlipSide)) return;
    if (animator.isBusy || this.flipBusy || this.aiBusy) { this.aiCooldown = 0.18; return; }
    this.aiCooldown -= dt;
    if (this.aiCooldown > 0) return;
    this.aiCooldown = 0.18;
    this.aiBusy = true;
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
    const turnLabel = document.querySelector('#hud .turn-label');
    const turnMeta = document.querySelector('#hud .turn-meta');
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
