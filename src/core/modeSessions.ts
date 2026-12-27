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

/** 两份 ModeSession 描述符：陷棋必须先于默认象棋注册 */
export function createModeSessionDescriptors(deps: ModeSessionsDeps): [ModeSessionDescriptor, ModeSessionDescriptor] {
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
    requestModeSwitch: switchMode
  };

  const xiangqi: ModeSessionDescriptor = {
    id: 'xiangqi', label: '象棋',
    isActive: () => !deps.getFlipRuntime()?.active,
    isBusy: isTransitioning,
    restart: () => restart(deps.doResetLocalXiangqi),
    isNetGameInProgress: () => deps.getGs().history.length > deps.getNet().historyBaseline && !deps.getGameOver(),
    canNextGame: netCanNext,
    nextGame: deps.doNetNextGameXiangqi,
    resign: deps.doResignXiangqi,
    requestModeSwitch: switchMode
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
