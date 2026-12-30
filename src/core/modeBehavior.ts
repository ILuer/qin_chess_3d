/**
 * modeBehavior.ts —— 主程 ↔ 玩法行为分派注册表（纯逻辑 / 零 DOM / 零玩法硬编码）
 *
 * 北极星：main.ts 不得写任何 `if (某玩法?.active)` 链式分派。
 * 做法：每个玩法注册一份 ModeBehavior，主程只取当前激活玩法的行为对象并调用其端口；
 * 新增第 3/N 玩法只需注册新行为与主循环交互槽，共用控制流与主程零改动。
 */
import { DEFAULT_MODE_ID, type GameModeId } from './defaultMode.ts';

/** 输入适配器端口：缺省方法回退到默认玩法（象棋 9×10）实现 */
export interface ModeInputBehavior {
  fromWorld?(x: number, z: number): any;
  isLocked?(): boolean;
  canControl?(side: string): boolean;
  pieceAt?(f: number, r: number): any;
  legalMoves?(f: number, r: number): any;
  blockedPoints?(f: number, r: number): any;
  whyIllegal?(from: any, to: any): any;
  meshAt?(f: number, r: number): any;
  onSelect?(sel: any): void;
  onDeselect?(): void;
  onMove?(from: any, to: any): void;
  onNoop?(cell: any, piece: any): void;
  onIllegal?(from: any, to: any, reason: string, mesh: any): void;
  onHover?(mesh: any): void;
}

export interface ModeBehavior {
  readonly id: GameModeId;
  /** 帧级驱动；返回 true 表示本玩法已消费本帧 */
  tick?(dt: number, frameTiming?: any): boolean;
  /** 本玩法是否自行驱动 AI（不走 FEN worker） */
  drivesOwnAI?(): boolean;
  /** 悔棋分派；返回 true 表示已消费 */
  undo?(): boolean;
  /** 大师档是否受 sliced worker 限制 */
  masterBlockedBySliced?(): boolean;
  /** 玩法专属控件同步；返回 true 表示已接管 */
  syncControls?(): boolean;
  /** 悔棋帧是否由本玩法独立共识消费 */
  consumesUndoWire?(): boolean;
  /** 联机棋盘复位类型 */
  matchResetKind?(): 'flip' | 'xiangqi';
  /** 是否拒绝象棋协议帧 */
  rejectsXiangqiWire?(): boolean;
  /** 离场回到默认玩法 */
  leaveToDefault?(): void;
  /** 待机微动是否由本玩法 tick 驱动 */
  drivesOwnIdleFrame?(): boolean;
  input?: ModeInputBehavior;
}

export class ModeBehaviorRegistry {
  private readonly behaviors = new Map<GameModeId, ModeBehavior>();
  private readonly defaultMode: GameModeId;

  constructor(defaultMode: GameModeId = DEFAULT_MODE_ID) {
    this.defaultMode = defaultMode;
  }

  register(behavior: ModeBehavior): void {
    if (!behavior?.id) throw new Error('ModeBehavior 缺少 id');
    if (this.behaviors.has(behavior.id)) throw new Error(`ModeBehavior 重复注册: ${behavior.id}`);
    this.behaviors.set(behavior.id, behavior);
  }

  has(id: GameModeId): boolean {
    return this.behaviors.has(id);
  }

  /** 无条件取当前激活玩法行为；未注册时回退默认玩法 */
  active(activeModeId: GameModeId): ModeBehavior | null {
    return this.behaviors.get(activeModeId) ?? this.behaviors.get(this.defaultMode) ?? null;
  }

  ids(): readonly GameModeId[] {
    return Array.from(this.behaviors.keys());
  }
}

export const modeBehaviorRegistry = new ModeBehaviorRegistry();
