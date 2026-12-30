/**
 * modeSession.ts —— 玩法会话契约（全局菜单 ↔ 玩法解耦）
 *
 * 设计铁律：
 *  - 全局菜单（重新开局 / 认输 / 下一局 / 玩法切换 / 终局面板 / 联机对局中判定）
 *    只依赖 ModeSession，绝不写 `if (flipRuntime?.active)` 式的玩法硬编码。
 *  - 每个玩法自行注册一个 ModeSession，声明自己「此刻能不能做这件事、怎么做」。
 *  - 新增第 3 / 第 4 种玩法时，只需注册新会话，不改全局菜单与主循环。
 *
 * 与网络层的关系：会话只表达自己的能力与状态，不碰 SDP / ICE / 信令。
 * 面向 N 玩法：默认玩法（DEFAULT_MODE_ID）的激活态由「无其它玩法激活」派生，
 * 注册表按「非默认优先于默认」选激活会话，新增玩法只需注册，不改共用关注点。
 */
import { DEFAULT_MODE_ID } from './defaultMode.ts';

export interface ModeGameOverInfo {
  title: string;
  detail: string;
  tone?: 'win' | 'lose' | 'draw';
  stats?: Array<[string, string]>;
  canNext?: boolean;
  nextText?: string;
}

export interface ModeSession {
  readonly id: string;
  readonly label: string;
  /** 当前画面是否属于本玩法（active() 依赖它，默认玩法应返回 !其它玩法激活） */
  isActive(): boolean;
  /** 玩法转场/演出忙；全局菜单在忙时必须拒绝重入，防止状态写串 */
  isBusy?(): boolean;
  /** 全局菜单「重新开局」：由本玩法按单机/联机/终局状态自行决定 */
  restart(): void;
  /** 联机对局进行中（终局、局间、未开局一律 false） */
  isNetGameInProgress(): boolean;
  /** 终局「开下一局」是否可用（房主且未停局且战绩摘要对齐） */
  canNextGame(): boolean;
  /** 终局「开下一局」（房主递增局号并同步对端） */
  nextGame(): void;
  /** 玩法认输 */
  resign(): void;
  /** 全局菜单「玩法」按钮：由本玩法决定本地直切或联机协商 */
  requestModeSwitch(): void;
  /** 玩法私有联机帧；返回 true 表示已消费 */
  handleWire?(text: string): boolean;
  /** 观战扇出通道：passthrough=原样转发，whitelist=由本会话 fanoutSpectators 白名单化 */
  readonly fanoutChannel: 'passthrough' | 'whitelist';
  /** whitelist 通道的扇出实现；共用扇出层只经此端口调用，零玩法硬编码 */
  fanoutSpectators?(text: string): void;
}

import type { GameModeRuntime } from './gameModeRuntime.ts';

export class ModeRegistry {
  private readonly sessions: ModeSession[] = [];
  private readonly runtimes = new Map<string, GameModeRuntime>();

  register(session: ModeSession): void {
    if (this.sessions.some(s => s.id === session.id)) {
      throw new Error(`ModeSession 重复注册: ${session.id}`);
    }
    this.sessions.push(session);
  }

  /** 注册统一玩法运行时（与 ModeSession 同 id 对齐） */
  registerRuntime(runtime: GameModeRuntime): void {
    if (this.runtimes.has(runtime.id)) {
      throw new Error(`GameModeRuntime 重复注册: ${runtime.id}`);
    }
    this.runtimes.set(runtime.id, runtime);
  }

  /** 当前激活的非默认玩法；用于默认玩法派生自身激活态，与注册顺序无关 */
  nonDefaultActive(): ModeSession | null {
    return this.sessions.find(s => s.id !== DEFAULT_MODE_ID && s.isActive()) ?? null;
  }

  /** 当前激活玩法（非默认优先于默认）；注册表为空时返回 null */
  active(): ModeSession | null {
    return this.nonDefaultActive()
      ?? this.sessions.find(s => s.id === DEFAULT_MODE_ID && s.isActive())
      ?? null;
  }

  /** 当前激活玩法对应的统一运行时（未注册返回 null） */
  activeRuntime(): GameModeRuntime | null {
    const active = this.active();
    return active ? (this.runtimes.get(active.id) ?? null) : null;
  }

  byId(id: string): ModeSession | undefined {
    return this.sessions.find(s => s.id === id);
  }

  runtimeById(id: string): GameModeRuntime | undefined {
    return this.runtimes.get(id);
  }

  all(): readonly ModeSession[] {
    return this.sessions;
  }
}

export const modeRegistry = new ModeRegistry();
