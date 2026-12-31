/**
 * runtimeHooks.ts —— FlipRuntime 依赖注入装配（阶段 2 / T-23）
 *
 * 从 main.ts 的 `new FlipRuntime({...})` hooks 字典抽出；只保留薄壳接线，
 * 零 three / DOM 依赖，使「战斗演出委托 / 终局面板注入 / 座位真源 /
 * 象棋棋盘恢复」成为可对工厂实例直接验证的行为契约。
 */
import { restoreXiangqiBoard, isXiangqiBoardInitial, type XiangqiBoardRestoreDeps } from './xiangqiBoardRestore.ts';
import type { FlipDomPort } from './flipDomPort.ts';

export interface FlipRuntimeShellDeps {
  FILES: number;
  RANKS: number;
  RED: string;
  BLACK: string;
  getGs(): any;
  setGs(gs: any): void;
  setRenderGs(gs: any): void;
  getPieceMeshes(): any;
  setPieceMeshes(v: any): void;
  getGameOver(): boolean;
  getSceneSys(): any;
  getEffects(): any;
  getHud(): any;
  getInput(): any;
  getNet(): any;
  getCombatDirector(): any;
  getRoutSequence(): any;
  getFlipRuntime(): any;
  getModeRegistry(): any;
  getAiEnabled(): boolean;
  getDifficulty(): number;
  getHumanSide(): any;
  getNetModeRole(): 'host' | 'guest' | 'spectator' | null;
  getMySeat(): 'host' | 'guest' | null;
  getSeatColor(seat: 'host' | 'guest'): any;
  sendPeer(text: string): boolean;
  fanoutSpectators(text: string): void;
  netMode(): boolean;
  netClearUndoPending(): void;
  resetSharedStage(reason: string, opts?: any): void;
  clearXiangqiVisualCache(): void;
  syncControls(): void;
  onFlipGameOver(info: any): void;
  hudHideGameOver(): void;
  toWorld(file: number, rank: number): any;
  resetPiecePresentation(mesh: any, world: any): void;
  hardHideSummons(): void;
  rebuildPieces(): void;
  updateCheckRing(): void;
  getCurrentLodFar(): any;
  setCurrentLodFar(v: any): void;
  createGameState(firstSide: string): any;
  /** A4：陷棋 DOM 端口（可选注入；缺省由 flipRuntime 回退 ui/flipDomView 浏览器实现） */
  getFlipDom?(): FlipDomPort | null | undefined;
}

/** 座位判定：只认 modeRole（host/guest），不把阵营色 r/b 当座位 */
export function resolveMySeat(modeRole: any): 'host' | 'guest' | null {
  return modeRole === 'host' || modeRole === 'guest' ? modeRole : null;
}

export function createBoardRestoreDeps(shell: FlipRuntimeShellDeps): XiangqiBoardRestoreDeps {
  return {
    FILES: shell.FILES,
    RANKS: shell.RANKS,
    RED: shell.RED,
    resetSharedStage: shell.resetSharedStage,
    netMode: shell.netMode,
    getMatchSession: () => shell.getNet().matchSession,
    createGameState: shell.createGameState,
    setGs: shell.setGs,
    getGs: shell.getGs,
    setRenderGs: shell.setRenderGs,
    getController: () => shell.getNet().controller,
    getNet: shell.getNet,
    netClearUndoPending: shell.netClearUndoPending,
    setPieceMeshes: shell.setPieceMeshes,
    getPieceMeshes: shell.getPieceMeshes,
    getHud: shell.getHud,
    getSceneSys: shell.getSceneSys,
    toWorld: shell.toWorld,
    resetPiecePresentation: shell.resetPiecePresentation,
    hardHideSummons: shell.hardHideSummons,
    rebuildPieces: shell.rebuildPieces,
    updateCheckRing: shell.updateCheckRing,
    setCurrentLodFar: shell.setCurrentLodFar
  };
}

/**
 * 走子/吃子演出委托：沿用象棋 CombatDirector，不另写简易位移；
 * 无论演出成功与否都必须释放 _busy 并回调 onComplete，防输入永久锁死。
 */
export function playCombatMoveOnStage(
  shell: FlipRuntimeShellDeps,
  move: any,
  movingMesh: any,
  captureMesh: any,
  onComplete: () => void
): void {
  const from = move.from, to = move.to;
  const effects = shell.getEffects();
  if (movingMesh) movingMesh.userData._busy = true;
  if (captureMesh) captureMesh.userData._busy = true;
  const done = () => {
    if (movingMesh) movingMesh.userData._busy = false;
    if (captureMesh) captureMesh.userData._busy = false;
    effects.clearAllHints();
    effects.showLastMoveMarker(from, to);
    const sceneSys = shell.getSceneSys();
    if (sceneSys) sceneSys.invalidateShadow('move');
    onComplete();
  };
  const director = shell.getCombatDirector();
  if (!director) { done(); return; }
  if (captureMesh) {
    const vType = captureMesh.userData.pieceType;
    director.playCapture(movingMesh, captureMesh, from, to, {
      aiFast: false,
      impactLevel: vType === 'P' ? 'L3' : 'L4',
      onComplete: done
    });
  } else {
    director.playMove(movingMesh, from, to, { aiFast: false, onComplete: done });
  }
}

/** 溃散终局演出：B2 拍与演出收尾只触发一次终局浮层（防快关被二次弹回） */
export function playRoutEndOnStage(
  shell: FlipRuntimeShellDeps,
  winner: any,
  onComplete: () => void
): void {
  const routSequence = shell.getRoutSequence();
  const pieces = shell.getFlipRuntime()?.openPieceMeshes ?? [];
  if (!routSequence || !pieces.length) { onComplete(); return; }
  let settled = false;
  const once = () => { if (settled) return; settled = true; onComplete(); };
  routSequence.play({
    status: 'rout',
    winner: winner === 'r' ? shell.RED : shell.BLACK,
    pieces,
    onBeat: (beat: string) => { if (beat === 'B2') once(); },
    onComplete: () => once()
  });
}

/** 返回结构由 `new FlipRuntime(...)` 的构造参数在 main.ts 静态校验，避免 core 反向依赖 entry */
export function createFlipRuntimeHooks(shell: FlipRuntimeShellDeps) {
  const boardDeps = createBoardRestoreDeps(shell);
  return {
    getSceneSys: shell.getSceneSys,
    getBoardGroup: () => shell.getSceneSys()?.boardGroup,
    getEffects: shell.getEffects,
    getHud: shell.getHud,
    getInput: shell.getInput,
    getNet: shell.getNet,
    getNetModeRole: shell.getNetModeRole,
    // 🔴 net.mySeat 是阵营色 'r'/'b'，不是座位名；FlipWire 的 from 与链 key 用 modeRole 'host'/'guest'
    getMySeat: shell.getMySeat ?? (() => resolveMySeat(shell.getNetModeRole())),
    getSeatColor: shell.getSeatColor,
    getAiEnabled: shell.getAiEnabled,
    getDifficulty: shell.getDifficulty,
    getHumanSide: shell.getHumanSide,
    // A4：DOM 端口透传（宿主可选注入；缺省由 flipRuntime 回退 ui/flipDomView）
    ...(shell.getFlipDom ? { getFlipDom: shell.getFlipDom } : {}),
    sendPeer: shell.sendPeer,
    fanoutSpectators: shell.fanoutSpectators,
    resetSharedStage: shell.resetSharedStage,
    clearXiangqiVisualCache: shell.clearXiangqiVisualCache,
    resetXiangqiBoard: (cachedPieceNodes?: any[]) => restoreXiangqiBoard(boardDeps, cachedPieceNodes),
    syncControls: shell.syncControls,
    onGameOver: (info: any) => shell.onFlipGameOver(info),
    onGameReset: () => {
      shell.resetSharedStage('mode-reset');
      const net = shell.getNet();
      net.gameRecorded = false;
      net.lastScoreDigest = null;
      shell.syncControls();
    },
    playCombatMove: (move: any, movingMesh: any, captureMesh: any, onComplete: () => void) =>
      playCombatMoveOnStage(shell, move, movingMesh, captureMesh, onComplete),
    playRoutEnd: (winner: any, onComplete: () => void) => playRoutEndOnStage(shell, winner, onComplete),
    abortRout: () => {
      const routSequence = shell.getRoutSequence();
      if (routSequence && (routSequence.active || routSequence.hold)) routSequence.abort();
    },
    isXiangqiEndgame: () => shell.getGameOver()
      || !!(shell.getRoutSequence()?.active || shell.getRoutSequence()?.hold),
    isXiangqiInitial: () => isXiangqiBoardInitial(boardDeps),
    isNetGameInProgress: () => shell.getNet().ready && !!(shell.getModeRegistry().active()?.isNetGameInProgress()),
    onModeSwitchNetReset: () => {
      const net = shell.getNet();
      shell.netClearUndoPending();
      net.queue.length = 0;
      net.gameRecorded = false;
      net.lastScoreDigest = null;
    }
  };
}
