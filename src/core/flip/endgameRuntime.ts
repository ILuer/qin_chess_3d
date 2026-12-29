/**
 * endgameRuntime.ts —— 迷阵终局 / 认输 / 重开 / 第二回合的可注入动作工厂（G-03a / T-G03a）
 *
 * 从 FlipRuntime 抽出协议与状态迁移动作：零 three / DOM / WebRTC 依赖，
 * 状态读写与演出/发送全部经 deps 注入，使门禁以「导出 + 注入坏依赖」行为断言
 * 取代对 main.ts / flipRuntime.ts 的窄源码文本锚点。
 * 所有动作语义与抽出前逐行等价，不改变任何联机协议或运行时行为。
 */
import { flipOpposite, type FlipSide } from './constants.ts';
import {
  buildFlipResignWire, shouldAcceptFlipResign, deriveResignEndReason,
  buildFlipGameOverInfo, planAfterAction, buildFlipNextWire,
  planGameOverPresentation,
  type FlipEndReason, type FlipGameOverInfo, type FlipPublicViewLike
} from './endgameFlow.ts';
import { isSpectatorReadOnly } from './spectatorPolicy.ts';

export interface FlipEndgameHooks {
  getNet(): any;
  getNetModeRole(): 'host' | 'guest' | 'spectator' | null;
  getMySeat(): 'host' | 'guest' | null;
  getSeatColor(seat: 'host' | 'guest'): FlipSide;
  playRoutEnd(winner: FlipSide, onComplete: () => void): void;
  onGameOver(info: any): void;
  syncControls(): void;
  fanoutSpectators(text: string): void;
}

export interface FlipEndgameDeps {
  hooks: FlipEndgameHooks;
  // FlipRuntime 私有状态的窄适配面（get/set 均在调用时读取宿主，不缓存快照）
  getActive(): boolean;
  getTransitioning(): boolean;
  setTransitioning(v: boolean): void;
  getState(): any;
  setState(v: any): void;
  getSpectatorView(): any;
  setSpectatorView(v: any): void;
  getFlipBusy(): boolean;
  setFlipBusy(v: boolean): void;
  setAiBusy(v: boolean): void;
  getAiCooldown(): number;
  setAiCooldown(v: number): void;
  getEndReason(): FlipEndReason | null;
  setEndReason(v: FlipEndReason | null): void;
  getGameOverReported(): boolean;
  setGameOverReported(v: boolean): void;
  getFlipUndoPending(): any;
  setFlipUndoPending(v: any): void;
  isGameOver(): boolean;
  isNet(): boolean;
  mySide(): FlipSide | null;
  mySeatOf(): 'host' | 'guest' | null;
  clearSelection(): void;
  rebuildScene(): void;
  checkpoint(): void;
  updateHud(): void;
  toast(msg: string, type?: string, life?: number): void;
  clearNetTransient(): void;
  clearSnapshots(): void;
  // 可注入外部行为（门禁据此注入坏依赖构造等价负样本）
  onGameReset(): void;
  finishWithRout(): void;
  send(w: any): void;
  startNetChain(): void;
  projectView(state: any): FlipPublicViewLike | null;
  encodeWire(w: any): string;
  createState(gameIndex: number): any;
  isBoardFlipping(): boolean;
  abortBoardFlip(): void;
  // 纯策略可覆盖；默认复用 endgameFlow.ts 单一真源
  flipOpposite?: (s: FlipSide) => FlipSide;
  buildResignWire?: typeof buildFlipResignWire;
  shouldAcceptResign?: typeof shouldAcceptFlipResign;
  deriveResignEndReason?: typeof deriveResignEndReason;
  buildNextWire?: typeof buildFlipNextWire;
  planAfter?: typeof planAfterAction;
  buildGameOverInfo?: typeof buildFlipGameOverInfo;
}

export interface FlipEndgameActions {
  requestResign(): boolean;
  onResignWire(w: { t: string; from?: string; gameIndex?: number }, gameIndex: number): boolean;
  afterAction(): void;
  requestNextGame(): boolean;
  resetLocalGame(): void;
  /** 返回是否真正上报了终局面板（宿主据此维护单次上报标记） */
  reportGameOver(): boolean;
  finishWithRout(): void;
  beginAiTurn(): void;
  buildGameOverInfo(viewOverride?: FlipPublicViewLike): FlipGameOverInfo | null;
}

export function createFlipEndgameActions(deps: FlipEndgameDeps): FlipEndgameActions {
  const opposite = deps.flipOpposite ?? flipOpposite;

  /** 终局语义：溃散由 FlipState 判，认输由 endReason 承载 */
  function endResult(): FlipEndReason | null {
    const reason = deps.getEndReason();
    if (reason) return reason;
    const s = deps.getState();
    if (!s) return null;
    const w = s.winner();
    return w ? { winner: w, loser: opposite(w), by: 'rout' } : null;
  }

  /** 终局信息只由公开视图派生，不泄露暗棋身份（观众传 spectatorView） */
  function buildGameOverInfo(viewOverride?: FlipPublicViewLike): FlipGameOverInfo | null {
    const s = deps.getState();
    const view = viewOverride ?? (s ? deps.projectView(s) : null);
    return (deps.buildGameOverInfo ?? buildFlipGameOverInfo)({
      view, end: endResult(), mySide: deps.mySide(),
      isNet: deps.isNet(), isHost: deps.hooks.getNetModeRole() === 'host',
      netHalted: !!deps.hooks.getNet()?.halted
    });
  }

  function reportGameOver(): boolean {
    if (deps.getGameOverReported()) return false;
    const view = deps.getState() ? deps.projectView(deps.getState()) : deps.getSpectatorView();
    const end = endResult();   // 认输取 endReason，溃散由 FlipState.winner() 派生
    const info = buildGameOverInfo(view ?? undefined);
    if (!info) return false;
    deps.setGameOverReported(true);
    deps.hooks.onGameOver(info);
    // 公开视图不含终局语义：host 向观众广播终局帧，使观众同样弹终局面板并开启局间聊天窗口
    if (deps.hooks.getNetModeRole() === 'host' && end && view) {
      const gi = deps.hooks.getNet()?.matchSession?.gameIndex ?? 1;
      deps.hooks.fanoutSpectators(deps.encodeWire({
        t: 'flip-gameover', gameIndex: gi, winner: end.winner,
        loser: end.loser, by: end.by, from: 'host'
      }));
    }
    return true;
  }

  /** 终局溃散演出（沿用象棋 RoutSequence），演出后弹出终局面板；由宿主注入可观测依赖 */
  function finishWithRout(): void {
    deps.finishWithRout();
  }

  /** 认输：本地终局面板 + 联机 flip-resign 同步（不复用 9×10 netResign） */
  function requestResign(): boolean {
    const state = deps.getState();
    if (!state || deps.getTransitioning() || deps.isGameOver()) return false;
    const side = deps.mySide();
    if (!side) { deps.toast('观战席位不能认输', 'warn'); return false; }
    if (deps.isNet() && !deps.hooks.getNet()?.ready) {
      deps.toast('联机未连接，认输无法同步给对方', 'warn'); return false;
    }
    deps.setEndReason({ winner: opposite(side), loser: side, by: 'resign' });
    deps.setAiBusy(false);
    deps.setFlipUndoPending(null);
    deps.clearSelection();
    if (deps.isNet()) {
      const seat = deps.mySeatOf();
      if (seat) deps.send((deps.buildResignWire ?? buildFlipResignWire)(seat, state.gameIndex || 1));
    }
    deps.finishWithRout();
    return true;
  }

  /** 对端 flip-resign 帧：准入校验 → 派生败方 → 统一溃散上报 */
  function onResignWire(w: { t: string; from?: string; gameIndex?: number }, gameIndex: number): boolean {
    if (!(deps.shouldAcceptResign ?? shouldAcceptFlipResign)({
      kind: w.t, wire: w, gameIndex, hasState: !!deps.getState(),
      hasEndReason: !!deps.getEndReason(), isGameOver: deps.isGameOver()
    })) return false;
    deps.setEndReason((deps.deriveResignEndReason ?? deriveResignEndReason)(
      w.from as 'host' | 'guest', deps.hooks.getSeatColor
    ));
    deps.setAiBusy(false);
    deps.setFlipUndoPending(null);
    deps.clearSelection();
    deps.finishWithRout();
    return true;
  }

  /** 重开/下一局：清终局与全部瞬态（animator.killAll 可能跳过 onComplete，flipBusy 必须显式归零） */
  function resetLocalGame(): void {
    if (!deps.getActive()) return;
    if (deps.isBoardFlipping()) deps.abortBoardFlip();
    deps.setTransitioning(false);
    deps.setFlipBusy(false);
    deps.setAiBusy(false);
    deps.setAiCooldown(0.45);
    deps.setEndReason(null);
    deps.setGameOverReported(false);
    deps.setFlipUndoPending(null);
    deps.clearNetTransient();
    // 🔴 仅「联机且无座位」才是观众；离线单机 getMySeat() 恒 null，重开必须重建 FlipState（L3 翻棋故障连带修复）
    if (isSpectatorReadOnly(deps.isNet(), deps.hooks.getMySeat())) {
      deps.setState(null);
      deps.setSpectatorView(null);
      deps.clearSelection();
      deps.onGameReset();
      deps.updateHud();
      deps.hooks.syncControls();
      return;
    }
    deps.setState(deps.createState(deps.hooks.getNet()?.matchSession?.gameIndex ?? 0));
    deps.clearSnapshots();
    deps.checkpoint();
    deps.clearSelection();
    deps.rebuildScene();
    deps.onGameReset();
    deps.updateHud();
    deps.hooks.syncControls();
  }

  /** 房主开下一局：递增 matchSession 局号 → 复位 → 新哈希链 → 广播 flip-next */
  function requestNextGame(): boolean {
    const net = deps.hooks.getNet();
    if (!deps.isNet() || !deps.getState() || deps.hooks.getNetModeRole() !== 'host') return false;
    const ms = net?.matchSession;
    if (!ms || net?.halted) return false;
    const gi = ms.nextGame();
    // 🔴 先广播 flip-next 让客端同步局号，再建链广播 chain-tip(gi)。
    //    否则客端 gi 仍为上一局时会丢弃 chain-tip，导致「开下一局，房客翻棋即报错」。
    deps.send((deps.buildNextWire ?? buildFlipNextWire)(gi));
    resetLocalGame();
    deps.startNetChain();
    return true;
  }

  /** AI 动作落定后的分支决策：aiBusy 必须在终局分支之前清零（防第二回合死锁） */
  function afterAction(): void {
    const plan = (deps.planAfter ?? planAfterAction)({
      hasState: !!deps.getState(), status: deps.getState()?.status() ?? ''
    });
    if (!plan.unlockAi) return;
    deps.setAiBusy(false);
    if (plan.finishWithRout) { finishWithRout(); return; }
    if (plan.syncControls) deps.hooks.syncControls();
  }

  /** tick 进入 AI 思考前锁定输入 */
  function beginAiTurn(): void {
    deps.setAiBusy(true);
  }

  return {
    requestResign, onResignWire, afterAction, requestNextGame,
    resetLocalGame, reportGameOver, finishWithRout, beginAiTurn, buildGameOverInfo
  };
}

export interface FlipGameOverPresentationDeps {
  setGameOver(v: boolean): void;
  onNetGameOver(): void;
  netMode(): boolean;
  getMatchSession(): { records: any[]; gameIndex: number } | null;
  computeScoreboard(records: any[]): any;
  redSeatOf(gameIndex: number): 'host' | 'guest';
  seatOwnerName(seat: 'host' | 'guest'): string;
  canNextGame(): boolean;
  showGameOver(info: any): void;
  refreshChatGate(): void;
  syncControls(): void;
}

/** 迷阵终局面板薄壳动作：置全局标志 → 派生展示信息 → 显示面板并同步局间控件 */
export function presentFlipGameOver(info: any, deps: FlipGameOverPresentationDeps): void {
  deps.setGameOver(true);
  deps.onNetGameOver();
  const presentation = planGameOverPresentation(info, deps);
  deps.showGameOver(presentation);
  deps.refreshChatGate();
  deps.syncControls();
}
