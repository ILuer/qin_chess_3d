/**
 * stageReset.ts —— 多玩法共享舞台单一复位契约 + 待机整组节流判据（G-07 / T-18）
 *
 * 纯逻辑、零 three / DOM 依赖；main.ts 仅以依赖注入薄壳调用，
 * 使门禁可直接对真实复位行为与节流决策做断言，不再扫描 main.ts 整段源码。
 */

/** 转场期必须保留的补间标签（主动发起新转场 forceKillBoardFlip 时才强杀） */
export const TRANSITION_TWEEN_TAGS = ['board-flip', 'board-fold', 'mode-transition'] as const;

export function isTransitionTween(tw: any): boolean {
  const tag = tw && tw.tag;
  return tag === 'board-flip' || tag === 'board-fold' || tag === 'mode-transition';
}

export interface StageResetDeps {
  routSequence: { active: boolean; hold: boolean; releaseWorldTime(): void; abort(): void } | null;
  combatDirector: { isBusy: boolean; abort(): void } | null;
  animator: {
    killAll(reset: boolean, keep?: (tw: any) => boolean): void;
    timeScale: number;
    unhover(mesh: any): void;
  };
  sceneSys: { clearCombatLight?: () => void; invalidateShadow(reason: string): void } | null;
  hardHideSummons(): void;
  effects: { clearAll(): void } | null;
  aiEngine: { cancel(): void } | null;
  setAiBusy(v: boolean): void;
  setAiCooldown(v: number): void;
  input: { reset(): void } | null;
  hoverMesh: any;
  setHoverMesh(v: any): void;
  followCam: { clearTarget(): void } | null;
  setGameOver(v: boolean): void;
  setLastGameOverInfo(v: any): void;
  setRenderGs(gs: any): void;
  gs: any;
  netClearUndoPending(): void;
  netQueue: any[];
  hud: { hideGameOver(): void };
  refreshChatGate(): void;
  isTransitioning(): boolean;
}

export interface StageResetOpts {
  forceKillBoardFlip?: boolean;
  keepRoutPose?: boolean;
}

/**
 * 按固定顺序一次性归零演出/输入/AI/特效/终局标志；
 * 任一玩法切换或换局路径都必须走此单一契约，避免残留导致「执红先手无法走棋」。
 */
export function resetSharedStageOnStage(deps: StageResetDeps, reason: string, opts?: StageResetOpts): void {
  const rout = deps.routSequence;
  if (rout && (rout.active || rout.hold)) {
    // keepRoutPose：终局态切玩法只交还世界时间并保住破败姿态供「原地消散」，
    // 真正 abort 延到换盘中点（退场棋子已摘下）。
    if (opts?.keepRoutPose) rout.releaseWorldTime();
    else rout.abort();
  }
  if (deps.combatDirector && deps.combatDirector.isBusy) deps.combatDirector.abort();
  const keepFlip = !opts?.forceKillBoardFlip && deps.isTransitioning();
  deps.animator.killAll(false, keepFlip ? isTransitionTween : undefined);
  deps.animator.timeScale = 1;
  if (deps.sceneSys && deps.sceneSys.clearCombatLight) deps.sceneSys.clearCombatLight();
  deps.hardHideSummons();
  if (deps.effects) deps.effects.clearAll();
  deps.aiEngine?.cancel();
  deps.setAiBusy(false);
  deps.setAiCooldown(0);
  deps.input?.reset();
  if (deps.hoverMesh) {
    deps.animator.unhover(deps.hoverMesh);
    deps.setHoverMesh(null);
  }
  if (deps.followCam) deps.followCam.clearTarget();
  deps.setGameOver(false);
  deps.setLastGameOverInfo(null);
  deps.setRenderGs(deps.gs);
  deps.netClearUndoPending();
  deps.netQueue.length = 0;
  deps.hud.hideGameOver();
  deps.refreshChatGate();
  if (deps.sceneSys) deps.sceneSys.invalidateShadow(reason);
}

/** 待机整组节流判据：tickIdle 与 applyIdleForPiece 写同一根骨，必须整组同进同退 */
export function shouldThrottleIdle(input: {
  pm: any;
  inMotion: boolean;
  selMesh: any;
  pieceSide: string | undefined | null;
  turnSide: string | undefined | null;
  idleFrame: number;
}): boolean {
  return !!input.pm && !input.inMotion && input.pm !== input.selMesh
    && input.pieceSide != null && input.turnSide != null
    && input.pieceSide !== input.turnSide && (input.idleFrame & 1) === 1;
}
