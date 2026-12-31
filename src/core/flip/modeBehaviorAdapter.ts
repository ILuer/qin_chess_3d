/**
 * modeBehaviorAdapter.ts —— 陷棋运行时 → ModeBehavior 适配器（纯工厂 / 零 main 依赖）
 *
 * 把 FlipRuntime 的全部玩法分派封装为注册表端口，主程只经 ModeBehaviorRegistry 调用，
 * 不再出现 `if (flipRuntime?.active)` 链式耦合。
 */
import type { ModeBehavior } from '../modeBehavior.ts';
import type { GameModeId } from '../defaultMode.ts';

export interface FlipRuntimeLike {
  readonly active: boolean;
  readonly transitioning: boolean;
  tick(dt: number, frameTiming?: any): void;
  requestNetUndo(): void;
  requestUndo(steps: number): void;
  undoFloor(): { maxSteps: number };
  switchMode(target: GameModeId): Promise<void> | void;
  adapter: {
    isLocked(): boolean;
    canControl(side: string): boolean;
    pieceAt(f: number, r: number): any;
    legalMoves(f: number, r: number): any;
    blockedPoints(f: number, r: number): any;
    whyIllegal(from: any, to: any): any;
    meshAt(f: number, r: number): any;
    onSelect(sel: any): void;
    onDeselect(): void;
    onMove(from: any, to: any): void;
    onNoop(cell: any, piece: any): void;
    onIllegal(from: any, to: any, reason: string, mesh: any): void;
    onHover(mesh: any): void;
  };
}

export interface FlipBehaviorDeps {
  netMode(): boolean;
  aiEnabled(): boolean;
  isBusy(): boolean;
  gameOver(): boolean;
  netHaltedOrUndoPending(): boolean;
  flipFromWorld(x: number, z: number): any;
  controls(): {
    setMasterAvailable(available: boolean): void;
    setUndoEnabled(enabled: boolean): void;
    setUndoLabel(label: string): void;
  } | null;
}

export function createFlipModeBehavior(rt: FlipRuntimeLike, deps: FlipBehaviorDeps): ModeBehavior {
  return {
    id: 'flip',
    tick: (dt, frameTiming) => { rt.tick(dt, frameTiming); return true; },
    drivesOwnAI: () => true,
    undo: () => {
      if (deps.netMode()) rt.requestNetUndo();
      else rt.requestUndo(deps.aiEnabled() ? 2 : 1);
      return true;
    },
    masterBlockedBySliced: () => false,
    syncControls: () => {
      const c = deps.controls();
      if (!c) return false;
      c.setMasterAvailable(true);
      const f = rt.undoFloor();
      c.setUndoEnabled(f.maxSteps > 0 && !deps.isBusy() && !deps.gameOver() && !deps.netHaltedOrUndoPending());
      c.setUndoLabel('悔棋');
      return true;
    },
    consumesUndoWire: () => true,
    matchResetKind: () => 'flip',
    rejectsXiangqiWire: () => true,
    leaveToDefault: () => { void rt.switchMode('xiangqi'); },
    drivesOwnIdleFrame: () => true,
    input: {
      fromWorld: (x, z) => deps.flipFromWorld(x, z),
      isLocked: () => rt.adapter.isLocked(),
      canControl: side => rt.adapter.canControl(side),
      pieceAt: (f, r) => rt.adapter.pieceAt(f, r),
      legalMoves: (f, r) => rt.adapter.legalMoves(f, r),
      blockedPoints: (f, r) => rt.adapter.blockedPoints(f, r),
      whyIllegal: (from, to) => rt.adapter.whyIllegal(from, to),
      meshAt: (f, r) => rt.adapter.meshAt(f, r),
      onSelect: sel => rt.adapter.onSelect(sel),
      onDeselect: () => rt.adapter.onDeselect(),
      onMove: (from, to) => rt.adapter.onMove(from, to),
      onNoop: (cell, piece) => rt.adapter.onNoop(cell, piece),
      onIllegal: (from, to, reason, mesh) => rt.adapter.onIllegal(from, to, reason, mesh),
      onHover: mesh => rt.adapter.onHover(mesh)
    }
  };
}
