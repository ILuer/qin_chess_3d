/**
 * xiangqiBoardRestore.ts —— 切回象棋时的缓存复挂与严格初始校验（阶段 2 / T-22）
 *
 * 从 main.ts 的 FlipRuntime hooks 字典抽出；依赖全部注入，零 three / DOM 依赖，
 * 使「32 格唯一 + 出厂表现基线 + 复挂复位 + 严格初始校验」成为可测行为契约。
 */

export interface XiangqiBoardRestoreDeps {
  FILES: number;
  RANKS: number;
  RED: string;
  resetSharedStage(reason: string): void;
  netMode(): boolean;
  getMatchSession(): any;
  createGameState(firstSide: string): any;
  setGs(gs: any): void;
  getGs(): any;
  setRenderGs(gs: any): void;
  getController(): any;
  getNet(): any;
  netClearUndoPending(): void;
  setPieceMeshes(meshes: any): void;
  getPieceMeshes(): any;
  getHud(): any;
  getSceneSys(): any;
  toWorld(file: number, rank: number): any;
  resetPiecePresentation(mesh: any, world: any): void;
  hardHideSummons(): void;
  rebuildPieces(): void;
  updateCheckRing(): void;
  setCurrentLodFar(v: any): void;
}

/** 缓存完整性校验：必须恰好 FILES*RANKS 枚、格位唯一且具备出厂表现基线 */
export function isXiangqiCacheValid(deps: Pick<XiangqiBoardRestoreDeps, 'FILES' | 'RANKS'>, cachedPieceNodes?: any[] | null): boolean {
  if (!cachedPieceNodes || cachedPieceNodes.length !== deps.FILES * deps.RANKS) return false;
  const seen = new Set<string>();
  for (const m of cachedPieceNodes) {
    const c = m?.userData?.cell;
    const key = c ? `${c.file},${c.rank}` : '';
    if (!c || c.file < 0 || c.file >= deps.FILES || c.rank < 0 || c.rank >= deps.RANKS
      || seen.has(key) || !m.userData?.__poseBaseline) return false;
    seen.add(key);
  }
  return true;
}

/** 切回象棋：复位共享舞台 + 按联机轮红派生先手 + 复挂缓存（或全量重建） */
export function restoreXiangqiBoard(deps: XiangqiBoardRestoreDeps, cachedPieceNodes?: any[]): void {
  deps.resetSharedStage('xiangqi-reset');
  // 🔴 联机多轮对局切换玩法后，先手须从 matchSession.sideToMove() 派生（轮流执红），
  //    不能恒建红先 GameState，否则执黑方点黑子必报「现在不是你的回合」；
  //    同时 controller 必须 replaceGame 指向新 gs，否则后续走法校验仍读旧棋盘。
  const ms = deps.getMatchSession();
  const firstSide = deps.netMode() && ms ? ms.sideToMove() : deps.RED;
  const gs = deps.createGameState(firstSide);
  deps.setGs(gs);
  deps.setRenderGs(gs);
  const controller = deps.getController();
  if (controller) controller.replaceGame(gs);
  const net = deps.getNet();
  if (deps.netMode() && ms) {
    net.historyBaseline = 0;
    net.gameRecorded = false;
    net.lastScoreDigest = null;
    net.halted = false;
    deps.netClearUndoPending();
  }
  deps.setPieceMeshes([]);
  deps.getHud().hideGameOver();
  // 🔴 引用计数 dispose 可能不从父容器摘净（存档恢复残局时实测 31+32=63），显式清空
  const sceneSys = deps.getSceneSys();
  if (sceneSys) while (sceneSys.piecesGroup.children.length) sceneSys.piecesGroup.remove(sceneSys.piecesGroup.children[0]);
  if (isXiangqiCacheValid(deps, cachedPieceNodes)) {
    // 复挂缓存棋子（零 createPieceMesh / 零模板重建），并恢复出厂表现基线
    // （骨骼/材质/战旗降饱和/瞬态标记全部归零，杜绝歪倒的将/帅带进新局）
    const meshes = deps.getPieceMeshes();
    for (const m of cachedPieceNodes!) {
      const c = m.userData.cell;
      const w = deps.toWorld(c.file, c.rank);
      deps.resetPiecePresentation(m, w);
      sceneSys?.piecesGroup?.add(m);
      if (!meshes[c.file]) meshes[c.file] = new Array(deps.RANKS).fill(null);
      meshes[c.file]![c.rank] = m;
    }
    deps.setCurrentLodFar(null);
    deps.hardHideSummons();
    if (sceneSys) sceneSys.invalidateShadow('mode-resume');
  } else {
    deps.rebuildPieces();
  }
  deps.getHud().syncAll(gs, {});
  deps.updateCheckRing();
}

/** 严格初始校验：核对实际容器内子节点数与每枚格位归属，防缓存 64 枚或残破将/帅 */
export function isXiangqiBoardInitial(deps: Pick<XiangqiBoardRestoreDeps,
  'FILES' | 'RANKS' | 'getGs' | 'getSceneSys' | 'getPieceMeshes'>): boolean {
  const gs = deps.getGs();
  if (gs.history.length !== 0) return false;
  const pg = deps.getSceneSys()?.piecesGroup;
  if (!pg || pg.children.length !== deps.FILES * deps.RANKS) return false;
  const meshes = deps.getPieceMeshes();
  let n = 0;
  const seen = new Set<string>();
  for (let f = 0; f < deps.FILES; f++) for (let r = 0; r < deps.RANKS; r++) {
    const m = meshes[f]?.[r];
    if (!m) continue;
    const c = m.userData?.cell;
    if (!c || c.file !== f || c.rank !== r || m.parent !== pg) return false;
    seen.add(`${f},${r}`);
    n++;
  }
  return n === deps.FILES * deps.RANKS && seen.size === deps.FILES * deps.RANKS;
}
