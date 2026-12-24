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
import { createFlipSilo, type FlipSiloHandle } from './render/flipSilo.ts';
import { playBoardFlip, isBoardFlipping, isBoardFlippingAlive, abortBoardFlip } from './render/boardFlip.ts';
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
import { projectPublicView, publicViewHash, assertPublicView, serializePublicView } from './core/flip/publicView.ts';
import { canFlipDarkCell, explainIllegalFlip, generateFlipMoves, type FlipMove } from './core/flip/rules.ts';
import { FlipState, type FlipAction } from './core/flip/state.ts';
import { checkUndoFloor, maxUndoSteps } from './core/flip/undo.ts';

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
  /** 房间级玩法契约（默认象棋） */
  requestedMode: FlipMode = 'xiangqi';
  state: FlipState | null = null;

  /** 玩法资源池常驻缓存：切换只摘挂节点，不销毁/不重建（消除切回象棋卡顿） */
  private xiangqiCache: { boards: any[]; pieces: any[] } | null = null;
  private flipBoardCache: any = null;

  private siloGroup: any = null;
  private silos = new Map<number, FlipSiloHandle>();
  private pieceMeshes = new Map<number, any>();
  private snapshots: Snapshot[] = [];
  private selected: { file: number; rank: number; side: FlipSide; mesh: any; moves: any[] } | null = null;
  private transitioning = false;
  private aiCooldown = 0;
  private aiBusy = false;
  private flipBusy = false;
  /** 认输终局原因（FlipState.status() 只判溃散，不含认输语义） */
  private endReason: FlipEndReason | null = null;

  // —— 联机哈希链状态 ——
  private myChain: FlipChain | null = null;
  private verifiers: { host: ChainVerifier | null; guest: ChainVerifier | null } = { host: null, guest: null };
  private tips: { host: string | null; guest: string | null } = { host: null, guest: null };
  private reveals = new Map<number, { host: string | null; guest: string | null }>();
  private pendingIntents = new Map<number, FlipCoord>();
  private modeProposal: { mode: FlipMode; from: string } | null = null;
  private flipUndoPending: { requester: 'host' | 'guest'; baseLen: number; steps: number } | null = null;

  // —— UI 元素 ——
  private btnMode: HTMLElement | null = null;
  private flipStatus: HTMLElement | null = null;
  private modeSelect: HTMLSelectElement | null = null;
  private modeProposeBtn: HTMLElement | null = null;
  private modeHint: HTMLElement | null = null;
  private modeProposalBox: HTMLElement | null = null;
  private modeProposalText: HTMLElement | null = null;
  private modeAcceptBtn: HTMLElement | null = null;
  private modeRejectBtn: HTMLElement | null = null;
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
    this.modeSelect = document.getElementById('flip-mode-select') as HTMLSelectElement | null;
    this.modeProposeBtn = document.getElementById('btn-flip-mode-propose');
    this.modeHint = document.getElementById('flip-mode-hint');
    this.modeProposalBox = document.getElementById('flip-mode-proposal');
    this.modeProposalText = document.getElementById('flip-mode-proposal-text');
    this.modeAcceptBtn = document.getElementById('btn-flip-mode-accept');
    this.modeRejectBtn = document.getElementById('btn-flip-mode-reject');
    this.modeNegotiate = document.getElementById('mode-negotiate');
    this.modeNegotiateTitle = document.getElementById('mode-negotiate-title');
    this.modeNegotiateStatus = document.getElementById('mode-negotiate-status');
    this.modeNegotiateActions = document.getElementById('mode-negotiate-actions');
    if (this.btnMode) this.btnMode.addEventListener('click', () => this.onModeButton());
    if (this.modeSelect) {
      this.modeSelect.addEventListener('change', () => {
        const v = this.modeSelect!.value === 'flip' ? 'flip' : 'xiangqi';
        // 非联机态：改玩法即切盘并重新开局；联机态仅暂存请求，走 mode-propose 协商
        this.setRequestedMode(v, !this.isNet());
      });
    }
    if (this.modeProposeBtn) this.modeProposeBtn.addEventListener('click', () => {
      const target = (this.modeSelect?.value === 'flip' ? 'flip' : 'xiangqi') as FlipMode;
      this.proposeMode(target);
    });
    if (this.modeAcceptBtn) this.modeAcceptBtn.addEventListener('click', () => this.respondModeProposal(true));
    if (this.modeRejectBtn) this.modeRejectBtn.addEventListener('click', () => this.respondModeProposal(false));
    const negAccept = document.getElementById('btn-mode-negotiate-accept');
    const negReject = document.getElementById('btn-mode-negotiate-reject');
    if (negAccept) negAccept.addEventListener('click', () => this.respondModeProposal(true));
    if (negReject) negReject.addEventListener('click', () => this.respondModeProposal(false));
  }

  /** 显示/隐藏收到的玩法切换提议（同意 / 拒绝） */
  private showModeProposal(show: boolean, mode?: FlipMode): void {
    if (this.modeProposalBox) this.modeProposalBox.hidden = !show;
    if (show && this.modeProposalText) {
      this.modeProposalText.textContent = `对方提议切换为「${mode === 'flip' ? '陷棋' : '象棋'}」`;
    }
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

  private toast(msg: string, type = 'info', life = 2.6): void {
    this.hooks.getHud()?.showToast?.(msg, type, life);
  }

  private isNet(): boolean { return !!this.hooks.getNetModeRole(); }

  /** 补间被 killAll / 终局 worldDt=0 冻结后，_flipping / transitioning 残留 ⇒ 自愈 */
  private recoverStuckTransition(): void {
    if (isBoardFlipping() && !isBoardFlippingAlive()) abortBoardFlip();
    if (this.transitioning && !isBoardFlipping()) {
      this.transitioning = false;
      this.hooks.getInput()?.setEnabled?.(true);
    }
  }

  private onModeButton(): void {
    const next: FlipMode = this.active ? 'xiangqi' : 'flip';
    if (this.isNet()) {
      // 联机态：功能菜单的「玩法」按钮直接发起协商，浮层显示目标玩法 + 正在协商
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
    if (this.modeSelect) this.modeSelect.value = mode;
    if (this.btnMode) this.btnMode.textContent = mode === 'flip' ? '玩法：陷棋' : '玩法：象棋';
    this.syncModeHint();
    if (withTransition && this.active !== (mode === 'flip')) void this.switchMode(mode);
  }

  /** 房间链接入房时带回的玩法；不静默降级，不一致则握手期拒绝开局 */
  applyRoomMode(mode: FlipMode | undefined): void {
    const target: FlipMode = mode === 'flip' ? 'flip' : 'xiangqi';
    this.setRequestedMode(target, false);
    if (this.requestedMode === 'flip' && !this.active) void this.switchMode('flip');
  }

  private syncModeHint(): void {
    if (!this.modeHint) return;
    const role = this.hooks.getNetModeRole();
    if (!role) {
      this.modeHint.textContent = '选择玩法后在下方创建或加入对局；非联机态可直接点「玩法」切换。';
      if (this.modeProposeBtn) this.modeProposeBtn.hidden = true;
      return;
    }
    this.modeHint.textContent = `当前玩法：${this.requestedMode === 'flip' ? '陷棋（暗棋）' : '象棋'}${role === 'spectator' ? '（观战只读）' : ''}`;
    if (this.modeProposeBtn) this.modeProposeBtn.hidden = !(role !== 'spectator' && this.hooks.getNet()?.ready);
    if (!this.modeProposal) this.showModeProposal(false);
  }

  /** 显示/隐藏联机面板中的玩法协商控件（由 main 调） */
  refreshNetUI(): void {
    this.syncModeHint();
    if (this.modeSelect) this.modeSelect.value = this.requestedMode;
    if (this.modeProposeBtn) this.modeProposeBtn.hidden = !(this.hooks.getNetModeRole() && this.hooks.getNetModeRole() !== 'spectator' && this.hooks.getNet()?.ready);
  }

  // -------------------------------------------------------------------------
  // 场景切换（棋盘翻转转场；默认 boot 不触发）
  // -------------------------------------------------------------------------

  async switchMode(target: FlipMode): Promise<void> {
    const wantFlip = target === 'flip';
    // 🔴 终局溃散演出期间 worldDt=0 会冻结棋盘翻转补间；先中止演出恢复世界时间
    this.hooks.abortRout?.();
    this.recoverStuckTransition();
    if (this.transitioning) return;   // 真转场进行中，防重入
    const holder = this.hooks.getBoardGroup();
    const sceneSys = this.hooks.getSceneSys();
    if (!holder || !sceneSys) return;
    if (isBoardFlipping()) abortBoardFlip();
    holder.rotation.x = 0;
    animator.killAll(false);
    // killAll(false) 跳过在途动画的 onComplete，必须显式清 flipBusy/aiBusy 防新局锁盘
    this.flipBusy = false;
    this.aiBusy = false;
    this.hooks.getHud()?.hideGameOver?.();

    // 同玩法再点「玩法」＝重新开局（不静默无响应）
    if (wantFlip === this.active) {
      this.requestedMode = target;
      if (wantFlip) this.resetLocalGame();
      else {
        setCoordMapper();
        this.hooks.getEffects()?.setHintLayer?.();
        this.hooks.getHud()?.setRuleMode?.('xiangqi');
        this.active = false;
        this.state = null;
        this.snapshots = [];
        this.endReason = null;
        this.hooks.onGameReset();
        this.hooks.resetXiangqiBoard();
      }
      this.toast(wantFlip ? '陷棋已重新开局' : '象棋已重新开局', 'info', 2.2);
      this.syncModeHint();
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

    playBoardFlip({
      holder,
      onMidpoint: () => {
        // 过 90° 边缘瞬间替换棋盘尺寸与设计：离开的玩法节点摘下缓存，不销毁
        const pg = sceneSys.piecesGroup;
        if (wantFlip && !this.xiangqiCache) {
          // 首次离开象棋：先归位到初始 32 子再缓存（避免缓存到残局导致切回缺子）
          if (!this.hooks.isXiangqiInitial()) this.hooks.resetXiangqiBoard();
          this.xiangqiCache = { boards: holder.children.slice(), pieces: pg.children.slice() };
        } else if (!wantFlip) {
          this.flipBoardCache = holder.children.find((c: any) => c.name !== 'flip-silos') || null;
        }
        while (holder.children.length) holder.remove(holder.children[0]);
        while (pg.children.length) pg.remove(pg.children[0]);
        this.silos.clear();
        this.pieceMeshes.clear();
        this.siloGroup = null;
        if (wantFlip) {
          holder.add(this.flipBoardCache || createFlipBoard());
          this.enterFlipState();
        } else {
          setCoordMapper();
          this.hooks.getEffects()?.setHintLayer?.();
          this.hooks.getHud()?.setRuleMode?.('xiangqi');
          holder.add(this.xiangqiCache?.boards?.[0] || createBoard());
          this.active = false;
          this.state = null;
          this.snapshots = [];
          this.endReason = null;
          this.hooks.onGameReset();
          // 有缓存则复挂 32 枚棋子，跳过 createPieceMesh ×32 全量重建（同悔棋卡顿根因）
          this.hooks.resetXiangqiBoard(this.xiangqiCache?.pieces);
        }
      },
      onComplete: () => {
        this.transitioning = false;
        this.hideModeNegotiate();
        this.hooks.getInput()?.setEnabled?.(true);
        this.hooks.onModeSwitchNetReset?.();
        this.hooks.syncControls();
        this.syncModeHint();
      }
    });
  }

  /** 进入陷棋：建立 32 暗格初始态并布置井盖 */
  enterFlipState(): void {
    this.hooks.getHud()?.setRuleMode?.('flip');   // 帮助面板规则随玩法切换
    setCoordMapper(flipToWorld);   // 棋子演出 / 落点提示 / 阻塞叉 / 声像全走 4×8 坐标
    // 落点/击杀提示抬到井盖之上（0.0605）、明棋之下（靠深度测试被明棋遮挡）
    this.hooks.getEffects()?.setHintLayer?.(0.068, 4);
    this.active = true;
    this.state = new FlipState({ gameIndex: this.hooks.getNet()?.matchSession?.gameIndex ?? 0 });
    this.snapshots = [];
    this.endReason = null;
    this.hooks.onGameReset();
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

    if (!this.siloGroup) {
      this.siloGroup = new (sceneSys.boardGroup.constructor as any)();
      this.siloGroup.name = 'flip-silos';
      sceneSys.boardGroup.add(this.siloGroup);
    } else {
      while (this.siloGroup.children.length) this.siloGroup.remove(this.siloGroup.children[0]);
    }

    for (let i = 0; i < FLIP_CELLS; i++) {
      const c = flipFromIndex(i);
      const w = flipToWorld(c.file, c.rank);
      const cell = this.state.board.get(c.file, c.rank);
      if (cell.k === 'dark' || cell.k === 'stack') {
        const silo = createFlipSilo(c.file, c.rank);
        silo.root.position.set(w.x, 0, w.z);
        if (cell.k === 'stack') silo.setPressed(true);
        this.siloGroup.add(silo.root);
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
    if (oldSilo) { this.siloGroup?.remove(oldSilo.root); oldSilo.dispose(); this.silos.delete(idx); }

    if (cell.k === 'dark' || cell.k === 'stack') {
      const silo = createFlipSilo(c.file, c.rank);
      silo.root.position.set(w.x, 0, w.z);
      if (cell.k === 'stack') silo.setPressed(true);
      this.siloGroup?.add(silo.root);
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

  /** 执行翻牌并播放井盖对开 → 棋子升起 */
  commitFlip(cell: FlipCoord, piece: FlipPiece): boolean {
    if (!this.state || !this.state.applyFlip(cell, piece)) return false;
    this.clearSelection();
    this.checkpoint();
    const idx = cell.rank * 4 + cell.file;
    const silo = this.silos.get(idx);
    this.flipBusy = true;
    const finish = () => {
      this.refreshCell(cell);
      this.flipBusy = false;
      this.updateHud();
      this.afterAction();
    };
    if (silo) {
      silo.open(() => {
        const w = flipToWorld(cell.file, cell.rank);
        const mesh = createPieceMesh(piece.type, piece.side);
        mesh.position.set(w.x, -0.55, w.z);
        mesh.userData.cell = cell;
        this.hooks.getSceneSys()?.piecesGroup?.add(mesh);
        this.pieceMeshes.set(idx, mesh);
        animator.add({
          duration: 0.34, lock: true, easing: Easing.easeOutCubic,
          onUpdate: (t: number) => { mesh.position.y = -0.55 * (1 - t); },
          onComplete: finish
        });
      });
    } else finish();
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
    if (!this.state || !this.state.applyMove(move)) return false;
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
    if (!fromRemote && this.isNet()) this.sendFlipMove(move);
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
    this.resetLocalGame();
    this.startNetChain();
    this.send({ t: 'flip-next', gameIndex: gi, from: 'host' });
    return true;
  }

  /** 联机悔棋请求：双方各自从公开历史独立计算 floor，超出即 nack（§1.4） */
  requestNetUndo(): boolean {
    if (!this.state || !this.isNet() || this.flipUndoPending) return false;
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

  private startNetChain(): void {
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
    this.verifiers = { host: null, guest: null };
    this.tips = { host: null, guest: null };
    const seat = this.mySeatOf();
    if (seat) this.tips[seat] = chainTipHex(this.myChain);
    if (seat) this.send({ t: 'chain-tip', gameIndex: gi, tip: chainTipHex(this.myChain), from: seat });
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
    // 双源验链：任一方节点不合法即停局（不私自采用）
    const vA = this.verifiers.host;
    const vB = this.verifiers.guest;
    if (vA && !vA.verify(flipNo, nodeA)) { this.toast('对方链节校验失败，已拒绝本次翻牌', 'error', 5); return; }
    if (vB && !vB.verify(flipNo, nodeB)) { this.toast('我方链节校验失败，已拒绝本次翻牌', 'error', 5); return; }
    const pool = derivePool(this.state.board, this.state.captured);
    if (!pool.length) return;
    const idx = drawIndexChain(nodeA, nodeB, this.state.gameIndex, flipNo, cell, pool.length);
    const piece = pool[idx]!;
    this.pendingIntents.delete(flipNo);
    this.commitFlip(cell, piece);
  }

  private sendFlipMove(move: FlipMove): void {
    if (!this.state) return;
    const view = projectPublicView(this.state);
    const h = publicViewHash(view);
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

  /** 收到联机帧；mode-* 可在象棋态提前到达 */
  handleWire(text: string): void {
    const w = decodeFlipWire(text);
    if (!w) { this.toast('收到无法识别的陷棋联机消息', 'warn'); return; }
    const gi = this.hooks.getNet()?.matchSession?.gameIndex ?? 1;
    switch (w.t) {
      case 'mode-propose': {
        // 已联机但未开局 / 局间允许协商切玩法；仅「对局进行中」拒绝（冻结红线）
        if (this.isGameOver() || this.hooks.isNetGameInProgress?.()) {
          this.send({ t: 'mode-reject', mode: w.mode, from: this.mySeatOf() || 'guest', reason: '对局进行中不能切换玩法' });
          this.toast('对局中不可切换玩法', 'warn');
          return;
        }
        this.modeProposal = { mode: w.mode, from: w.from };
        this.showModeProposal(true, w.mode);
        // 收到对方提议：浮层首行突出目标玩法，第二行提示，附「同意 / 拒绝」
        this.showModeNegotiate(w.mode, '对方提议切换，是否同意？', true);
        return;
      }
      case 'mode-accept': {
        this.modeProposal = null;
        this.showModeProposal(false);
        this.showModeNegotiate(w.mode, '对方已同意，正在切换…', false);
        this.setRequestedMode(w.mode, false);
        void this.switchMode(w.mode);
        return;
      }
      case 'mode-reject': {
        this.modeProposal = null;
        this.showModeProposal(false);
        this.showModeNegotiate(this.requestedMode === 'flip' ? 'xiangqi' : 'flip',
          `对方拒绝：${w.reason || '对方不同意'}`, false, 2600);
        this.toast(`玩法切换被拒绝：${w.reason || '对方不同意'}`, 'warn', 3.4);
        return;
      }
      case 'chain-tip': {
        if (w.gameIndex !== gi) return;
        const peer = w.from === 'host' ? 'guest' : 'host';
        if (this.tips[peer] === w.tip) return;
        const tipBytes = hexToBytes(w.tip);
        if (!tipBytes) return;
        this.tips[peer] = w.tip;
        this.verifiers[peer] = new ChainVerifier(tipBytes);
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
        const expectedHash = publicViewHash(projectPublicView(this.state));
        if (w.h !== expectedHash) {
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
        return;
      }
    }
  }

  /** 提议切换玩法（§7 先联机后选玩法） */
  proposeMode(target: FlipMode): void {
    if (!this.isNet() || this.hooks.getMySeat() === null) return;
    // 两个入口（玩法按钮 / 联机面板提议）统一展示协商浮层
    this.showModeNegotiate(target, '正在协商……', false);
    const decline = (reason: string) => {
      this.showModeNegotiate(target, reason, false, 2400);
      this.toast(reason, 'warn', 2.6);
    };
    if (this.hooks.isNetGameInProgress?.()) { decline('对局进行中不可切换玩法'); return; }
    if (target === this.requestedMode) { decline('当前已是该玩法'); return; }
    const seat = this.mySeatOf();
    if (!seat) { decline('未就绪，无法发起协商'); return; }
    this.send({ t: 'mode-propose', mode: target, from: seat });
    this.toast(`已提议切换玩法为「${target === 'flip' ? '陷棋' : '象棋'}」，等待对方确认`, 'info', 3);
  }

  /** 响应对方玩法提议（由 UI 确认按钮/快捷键调用） */
  respondModeProposal(accept: boolean): void {
    if (!this.modeProposal) return;
    const target = this.modeProposal.mode;
    const seat = this.mySeatOf();
    this.modeProposal = null;
    this.showModeProposal(false);
    if (!seat) return;
    this.showModeNegotiate(target, accept ? '已同意，正在切换…' : '已拒绝切换', false, accept ? 0 : 1800);
    this.send(accept
      ? { t: 'mode-accept', mode: target, from: seat }
      : { t: 'mode-reject', mode: target, from: seat, reason: '对方拒绝切换玩法' });
    if (accept) this.setRequestedMode(target, true);
  }

  private applySpectatorView(view: any): void {
    const pg = this.hooks.getSceneSys()?.piecesGroup;
    if (!pg) return;
    while (pg.children.length) pg.remove(pg.children[0]);
    if (!this.siloGroup) {
      this.siloGroup = new (this.hooks.getBoardGroup().constructor as any)();
      this.siloGroup.name = 'flip-silos';
      this.hooks.getBoardGroup().add(this.siloGroup);
    } else {
      while (this.siloGroup.children.length) this.siloGroup.remove(this.siloGroup.children[0]);
    }
    this.silos.clear(); this.pieceMeshes.clear();
    for (let i = 0; i < FLIP_CELLS; i++) {
      const c = flipFromIndex(i);
      const w = flipToWorld(c.file, c.rank);
      const cell = view.cells[i];
      if (cell?.k === 'dark' || cell?.k === 'open' && cell.pressed) {
        const silo = createFlipSilo(c.file, c.rank);
        silo.root.position.set(w.x, 0, w.z);
        if (cell.k === 'open') silo.setPressed(true);
        this.siloGroup.add(silo.root);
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
    this.flipUndoPending = null;
    this.pendingIntents.clear();
    this.reveals.clear();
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

  private isGameOver(): boolean {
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

  /** 终局信息只由公开视图派生，不泄露暗棋身份 */
  private buildGameOverInfo(): any | null {
    const s = this.state;
    const end = this.endResult();
    if (!s || !end) return null;
    const view = projectPublicView(s);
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
      canNext: false,
      nextText: ''
    };
  }

  private reportGameOver(): void {
    const info = this.buildGameOverInfo();
    if (info) this.hooks.onGameOver(info);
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

  /** 井盖文字随视角正向可读：每帧按相机方位旋盖，与联机/AI/终局态无关 */
  private orientSilos(): void {
    if (!this.silos.size) return;
    const cam = this.hooks.getSceneSys()?.camera;
    if (!cam) return;
    for (const silo of this.silos.values()) silo.faceCamera(cam);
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
