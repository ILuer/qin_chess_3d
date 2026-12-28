/**
 * gameModeRuntime.ts —— 统一玩法运行时端口契约（阶段 2d / T-48）
 *
 * 把原先散在 FlipRuntimeHooks 的 27 个 hook 归并为 5 个职责端口：
 * stage / combat / net / ai / ui。结构完全兼容旧 hooks 字典，调用点零改动；
 * 同时定义 GameModeRuntime 统一运行时接口，供 ModeRegistry 后续对接。
 * 零 DOM / 零 three / 零入口依赖。
 */
import type { GameModeId } from './defaultMode.ts';
import type { FlipSide } from './flip/constants.ts';
import type { FlipMove } from './flip/rules.ts';

/** 27 hook → 5 端口的唯一映射（门禁据此断言无遗漏、无重复） */
export const RUNTIME_PORTS = {
  stage: [
    'getSceneSys', 'getBoardGroup', 'getEffects', 'getInput',
    'resetXiangqiBoard', 'isXiangqiInitial', 'isXiangqiEndgame',
    'resetSharedStage', 'clearXiangqiVisualCache'
  ],
  combat: ['playCombatMove', 'playRoutEnd', 'abortRout', 'syncControls'],
  net: [
    'getNet', 'getNetModeRole', 'getMySeat', 'getSeatColor',
    'sendPeer', 'fanoutSpectators', 'isNetGameInProgress', 'onModeSwitchNetReset'
  ],
  ai: ['getAiEnabled', 'getDifficulty', 'getHumanSide'],
  ui: ['getHud', 'onGameOver', 'onGameReset']
} as const;

export interface StagePort {
  getSceneSys(): any;
  getBoardGroup(): any;       // sceneSys.boardGroup（翻转容器）
  getEffects(): any;
  getInput(): any;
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
}

export interface CombatPort {
  /** 全面沿用象棋 CombatDirector 走子/吃子演出（步态、接近、击打、消散） */
  playCombatMove(move: FlipMove, movingMesh: any, captureMesh: any, onComplete: () => void): void;
  /** 全面沿用象棋 RoutSequence 溃散终局演出 */
  playRoutEnd(winner: FlipSide, onComplete: () => void): void;
  /** 切玩法前中止终局演出（其 worldDt=0 会冻结棋盘翻转补间） */
  abortRout(): void;
  syncControls(): void;
}

export interface NetPort {
  getNet(): any;
  getNetModeRole(): 'host' | 'guest' | 'spectator' | null;
  getMySeat(): 'host' | 'guest' | null;
  getSeatColor(seat: 'host' | 'guest'): FlipSide;
  sendPeer(text: string): boolean;
  fanoutSpectators(text: string): void;
  /** 联机态是否「对局进行中」（已落子且未终局）——仅此时禁止切玩法 */
  isNetGameInProgress(): boolean;
  /** 联机切玩法后清理旧玩法的悔棋挂起 / 队列 / 战绩摘要 */
  onModeSwitchNetReset(): void;
}

export interface AiPort {
  getAiEnabled(): boolean;
  getDifficulty(): number;
  getHumanSide(): string;
}

export interface UiPort {
  getHud(): any;
  onGameOver(info: any): void;
  onGameReset(): void;
}

/** 5 端口交叉类型：与旧 FlipRuntimeHooks 27 成员结构等价 */
export type FlipRuntimePorts = StagePort & CombatPort & NetPort & AiPort & UiPort;

/** 玩法运行时的统一对外契约（供 ModeRegistry 与入口消费，不绑定具体协议栈） */
export interface GameModeRuntime {
  readonly id: GameModeId;
  readonly active: boolean;
  readonly transitioning: boolean;
  readonly requestedMode: GameModeId;
  isNetGameInProgress(): boolean;
  hasPendingNegotiation(): boolean;
  hasVisibleNegotiateUI(): boolean;
  cancelNegotiations(): void;
  handleWire(text: string): void;
  requestModeSwitch(): void;
  resetLocalGame(): void;
}
