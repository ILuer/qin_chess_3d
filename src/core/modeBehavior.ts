/**
 * modeBehavior.ts —— 主程 ↔ 玩法行为分派注册表（纯逻辑 / 零 DOM / 零玩法硬编码）
 *
 * 北极星：main.ts 不得写任何 `if (某玩法?.active)` 链式分派。
 * 做法：每个玩法注册一份 ModeBehavior（只需声明与默认实现不同的端口）；
 * 主程只取当前激活玩法的「完整解析行为」并**无条件**调用端口 —— 未声明的端口自动回退
 * 默认实现（DEFAULT_MODE_BEHAVIOR = 默认玩法象棋基线），main.ts 不再出现 `activeBehavior()?.x?.() ?? 默认`
 * 式的早退判断（A6：默认实现 + 玩法覆盖）。新增第 3/N 玩法只需注册行为，共用控制流与主程零改动。
 */
import { DEFAULT_MODE_ID, registerSupportedMode, type GameModeId } from './defaultMode.ts';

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

/** 主程使用面：全部端口必有实现（默认实现 + 玩法覆盖后的解析结果） */
export interface ResolvedModeBehavior {
  readonly id: GameModeId;
  tick(dt: number, frameTiming?: any): boolean;
  drivesOwnAI(): boolean;
  undo(): boolean;
  masterBlockedBySliced(): boolean;
  syncControls(): boolean;
  consumesUndoWire(): boolean;
  matchResetKind(): 'flip' | 'xiangqi';
  rejectsXiangqiWire(): boolean;
  leaveToDefault(): void;
  drivesOwnIdleFrame(): boolean;
  input?: ModeInputBehavior;
}

/** 默认实现＝默认玩法（象棋）基线：未注册/未声明的端口一律落到这里 */
export const DEFAULT_MODE_BEHAVIOR: ResolvedModeBehavior = Object.freeze({
  id: DEFAULT_MODE_ID,
  tick: () => false,
  drivesOwnAI: () => false,
  undo: () => false,
  masterBlockedBySliced: () => false,
  syncControls: () => false,
  consumesUndoWire: () => false,
  matchResetKind: () => 'xiangqi' as const,
  rejectsXiangqiWire: () => false,
  leaveToDefault: () => {},
  drivesOwnIdleFrame: () => false
});

/** 把（可能不完整的）注册行为与默认实现合并成完整主程端口（默认实现 + 玩法覆盖） */
export function resolveModeBehavior(
  behavior: ModeBehavior | null | undefined,
  defaults: ResolvedModeBehavior = DEFAULT_MODE_BEHAVIOR
): ResolvedModeBehavior {
  if (!behavior) return defaults;
  const b = behavior;
  return {
    id: b.id || defaults.id,
    tick: (dt, frameTiming) => (b.tick ? !!b.tick(dt, frameTiming) : defaults.tick(dt, frameTiming)),
    drivesOwnAI: () => (b.drivesOwnAI ? !!b.drivesOwnAI() : defaults.drivesOwnAI()),
    undo: () => (b.undo ? !!b.undo() : defaults.undo()),
    masterBlockedBySliced: () => (b.masterBlockedBySliced ? !!b.masterBlockedBySliced() : defaults.masterBlockedBySliced()),
    syncControls: () => (b.syncControls ? !!b.syncControls() : defaults.syncControls()),
    consumesUndoWire: () => (b.consumesUndoWire ? !!b.consumesUndoWire() : defaults.consumesUndoWire()),
    matchResetKind: () => (b.matchResetKind ? b.matchResetKind() : defaults.matchResetKind()),
    rejectsXiangqiWire: () => (b.rejectsXiangqiWire ? !!b.rejectsXiangqiWire() : defaults.rejectsXiangqiWire()),
    leaveToDefault: () => { if (b.leaveToDefault) b.leaveToDefault(); else defaults.leaveToDefault(); },
    drivesOwnIdleFrame: () => (b.drivesOwnIdleFrame ? !!b.drivesOwnIdleFrame() : defaults.drivesOwnIdleFrame()),
    input: b.input ?? defaults.input
  };
}

export class ModeBehaviorRegistry {
  private readonly behaviors = new Map<GameModeId, ModeBehavior>();
  private readonly defaultMode: GameModeId;
  private readonly defaults: ResolvedModeBehavior;

  constructor(defaultMode: GameModeId = DEFAULT_MODE_ID, defaults: ResolvedModeBehavior = DEFAULT_MODE_BEHAVIOR) {
    this.defaultMode = defaultMode;
    this.defaults = defaults;
  }

  register(behavior: ModeBehavior): void {
    if (!behavior?.id) throw new Error('ModeBehavior 缺少 id');
    if (this.behaviors.has(behavior.id)) throw new Error(`ModeBehavior 重复注册: ${behavior.id}`);
    this.behaviors.set(behavior.id, behavior);
    // A5：注册即登记为受支持玩法（SUPPORTED_MODES 由注册表导出，而非闭集常量）
    registerSupportedMode(behavior.id);
  }

  has(id: GameModeId): boolean {
    return this.behaviors.has(id);
  }

  /**
   * 无条件取当前激活玩法的完整行为（默认实现 + 玩法覆盖；永远非 null）：
   * 未注册时回退默认玩法行为，未声明端口回退 DEFAULT_MODE_BEHAVIOR。
   */
  active(activeModeId: GameModeId): ResolvedModeBehavior {
    return resolveModeBehavior(this.behaviors.get(activeModeId) ?? this.behaviors.get(this.defaultMode) ?? null, this.defaults);
  }

  ids(): readonly GameModeId[] {
    return Array.from(this.behaviors.keys());
  }
}

export const modeBehaviorRegistry = new ModeBehaviorRegistry();
