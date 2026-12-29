/**
 * commitPolicy.ts —— 陷棋落子前哈希 / 走法帧发送 / 孤儿网格清理纯策略（G-03b）
 *
 * 从 flipRuntime.commitMove 与 main.rebuildPieces 抽出可注入的接线决策；
 * 零 three / DOM 依赖，使「哈希取落子前公开视图」「委托 CombatDirector」
 * 「重建前清空 containers 孤儿网格」成为坏依赖可验证的行为契约。
 */

export interface CommitPreHashDeps {
  fromRemote: boolean;
  isNet: boolean;
  /** 必须在 applyMove 之前求值；返回落子前公开视图哈希 */
  computeHash(): string | null;
}

/** 仅本机联机走子需要落子前哈希；接收端与单机不得计算 */
export function planCommitPreHash(deps: CommitPreHashDeps): string | null {
  return !deps.fromRemote && deps.isNet ? deps.computeHash() : null;
}

export interface CommitWireDeps {
  fromRemote: boolean;
  isNet: boolean;
  preHash: string | null;
  move: any;
  sendFlipMove(move: any, preHash: string): void;
}

/** 落子前哈希存在时才广播 flip-move，防接收端必报局面分叉 */
export function planCommitWire(deps: CommitWireDeps): boolean {
  if (deps.fromRemote || !deps.isNet || !deps.preHash) return false;
  deps.sendFlipMove(deps.move, deps.preHash);
  return true;
}

/** 选中格位时只清旧井盖高亮，严禁调用 clearSelection()（会抹掉 input.selected） */
export function applyFlipSelection(deps: {
  selected: { file: number; rank: number } | null;
  sel: any;
  getSilo(idx: number): { setSelected(v: boolean): void } | undefined;
  highlightSelected(mesh: any): void;
  showMoveHints(moves: any): void;
}): { file: number; rank: number; side: any; mesh: any; moves: any } {
  if (deps.selected) deps.getSilo(deps.selected.rank * 4 + deps.selected.file)?.setSelected(false);
  deps.getSilo(deps.sel.rank * 4 + deps.sel.file)?.setSelected(true);
  deps.highlightSelected(deps.sel.mesh);
  deps.showMoveHints(deps.sel.moves);
  return {
    file: deps.sel.file, rank: deps.sel.rank, side: deps.sel.side,
    mesh: deps.sel.mesh, moves: deps.sel.moves
  };
}

/**
 * 重建棋子前清空 piecesGroup 孤儿网格：已 dispose 的只摘除，
 * 绝不重复减模板引用计数（防房主每开一局多一重棋子）。
 */
export function clearOrphanPieces(deps: {
  children: any[];
  remove(child: any): void;
  disposed: Set<any>;
}): number {
  let removed = 0;
  while (deps.children.length) {
    const orphan = deps.children[0];
    deps.remove(orphan);
    if (!deps.disposed.has(orphan) && typeof orphan?.userData?.dispose === 'function') orphan.userData.dispose();
    removed++;
  }
  return removed;
}
