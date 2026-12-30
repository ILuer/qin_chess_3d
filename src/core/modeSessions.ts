/**
 * modeSessions.ts —— 全局菜单 ↔ ModeSession 唯一装配点（阶段 2 / T-24）
 *
 * 从 main.ts 的 registerModeSessions() 抽出；doReset / doResign / netNextGame /
 * isNetGameInProgress / onFlipGameOver 等全局菜单不再感知玩法实现，
 * 全部由本模块构造的两份 ModeSession 描述符承接（先 flip 后 xiangqi）。
 */

export interface ModeSessionsDeps {
  netMode(): boolean;
  getNet(): { modeRole: string | null; halted: boolean; historyBaseline: number };
  getGameOver(): boolean;
  clearGameOver?(): void;
  getGs(): { history: any[] };
  getModeRegistry(): { nonDefaultActive(): ModeSession | null };
  getFlipRuntime(): any;
  getHud(): { showToast(msg: string, kind?: string, duration?: number): void; hideGameOver(): void };
  getAnimator(): { killAll(...args: any[]): void };
  netNextGame(): void;
  doResetLocalXiangqi(): void;
  doNetNextGameXiangqi(): void;
  doResignXiangqi(): void;
}

import type { ModeSession, ModeRegistry } from './modeSession.ts';

export type ModeSessionDescriptor = ModeSession;

/** 联机终局态由全局菜单触发下一局；对局中禁止重开（防局面分叉） */
export function restartWithNetGate(deps: ModeSessionsDeps, localRestart: () => void): void {
  if (!deps.netMode()) { localRestart(); return; }
  if (deps.getGameOver()) {
    if (deps.getNet().modeRole === 'host') deps.netNextGame();
    else deps.getHud().showToast('等待房主开下一局', 'info', 2.4);
  } else {
    deps.getHud().showToast('联机对局中不可重开（请先离开对局）', 'warn');
  }
}

/** N 玩法会话描述符：非默认玩法在前，默认玩法（DEFAULT_MODE_ID）殿后 */
export function createModeSessionDescriptors(deps: ModeSessionsDeps): ModeSessionDescriptor[] {
  const restart = (localRestart: () => void) => restartWithNetGate(deps, localRestart);
  const netCanNext = (): boolean => !!(deps.netMode() && deps.getNet().modeRole === 'host' && !deps.getNet().halted);
  const switchMode = (): void => deps.getFlipRuntime()?.requestModeSwitch();
  const isTransitioning = (): boolean => !!deps.getFlipRuntime()?.transitioning;

  const flip: ModeSessionDescriptor = {
    id: 'flip', label: '陷棋',
    isActive: () => !!deps.getFlipRuntime()?.active,
    isBusy: isTransitioning,
    restart: () => restart(() => {
      const rt = deps.getFlipRuntime();
      if (!rt) return;
      deps.getAnimator().killAll(false);
      deps.getHud().hideGameOver();
      // 由装配层通过 setGameOver 注入清标志（见 main.ts 薄壳）
      deps.clearGameOver?.();
      rt.resetLocalGame();
    }),
    isNetGameInProgress: () => !!deps.getFlipRuntime()?.state?.actions.length && !deps.getFlipRuntime().isGameOver(),
    canNextGame: netCanNext,
    nextGame: () => {
      if (deps.getFlipRuntime()?.requestNextGame()) deps.getHud().showToast('陷棋下一局开始', 'success', 2.4);
      else deps.getHud().showToast('无法开始陷棋下一局', 'warn');
    },
    resign: () => deps.getFlipRuntime()?.requestResign(),
    requestModeSwitch: switchMode,
    fanoutChannel: 'whitelist',
    fanoutSpectators: text => deps.getFlipRuntime()?.fanoutToSpectators(text)
  };

  const xiangqi: ModeSessionDescriptor = {
    id: 'xiangqi', label: '象棋',
    // 默认玩法由「无任何非默认玩法激活」派生，新增第 3/N 玩法无需改此处
    isActive: () => !deps.getModeRegistry().nonDefaultActive(),
    isBusy: isTransitioning,
    restart: () => restart(deps.doResetLocalXiangqi),
    isNetGameInProgress: () => deps.getGs().history.length > deps.getNet().historyBaseline && !deps.getGameOver(),
    canNextGame: netCanNext,
    nextGame: deps.doNetNextGameXiangqi,
    resign: deps.doResignXiangqi,
    requestModeSwitch: switchMode,
    fanoutChannel: 'passthrough'
  };

  return [flip, xiangqi];
}

/** 注册两份会话并给功能菜单「玩法」按钮做唯一全局接线 */
export function installModeSessions(
  deps: ModeSessionsDeps,
  registry: ModeRegistry,
  doc?: { getElementById(id: string): { addEventListener(type: string, fn: () => void): void } | null }
): void {
  for (const session of createModeSessionDescriptors(deps)) registry.register(session);
  doc?.getElementById('btn-mode')?.addEventListener('click', () => {
    registry.active()?.requestModeSwitch();
  });
}

/** 全局菜单动作的唯一分流面：只经 ModeRegistry 激活会话，禁止玩法硬编码 */
export interface MenuDispatchDeps {
  getModeRegistry(): { active(): ModeSession | null };
  getHud(): { showToast(msg: string, kind?: string, duration?: number): void };
}

/** 全局菜单「认输」：委托当前激活 ModeSession */
export function dispatchModeResign(deps: MenuDispatchDeps): void {
  deps.getModeRegistry().active()?.resign();
}

/** 全局菜单「重新开局」：委托当前激活 ModeSession */
export function dispatchModeRestart(deps: MenuDispatchDeps): void {
  deps.getModeRegistry().active()?.restart();
}

/** 全局菜单「开下一局」：由会话声明能力后再派发 */
export function dispatchModeNextGame(deps: MenuDispatchDeps): boolean {
  const mode = deps.getModeRegistry().active();
  if (mode && mode.canNextGame()) { mode.nextGame(); return true; }
  deps.getHud().showToast('当前无法开下一局', 'warn');
  return false;
}
