/**
 * consentDialog.ts —— 联机玩法切换协商浮层（阶段 2d / T-47）
 *
 * 从 flipRuntime.ts 的 DOM 层外迁：textContent 渲染纪律、自动淡出计时与
 * 接受/拒绝按钮接线全部收口在此；零 three / 零入口依赖，flipRuntime 只留薄壳。
 */
import type { GameModeId } from '../core/defaultMode.ts';

export interface ConsentDialogDeps {
  onAccept(): void;
  onReject(): void;
}

export interface ConsentDialog {
  init(): void;
  show(mode: GameModeId, status: string, showActions?: boolean, autoHideMs?: number): void;
  hide(): void;
  isVisible(): boolean;
  clearTimer(): void;
}

export function createConsentDialog(deps: ConsentDialogDeps): ConsentDialog {
  let panel: HTMLElement | null = null;
  let title: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  let actions: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer) { clearTimeout(timer); timer = null; }
  };

  const hide = (): void => {
    clearTimer();
    if (!panel) return;
    panel.classList.remove('is-visible');
    panel.setAttribute('aria-hidden', 'true');
  };

  return {
    init(): void {
      panel = document.getElementById('mode-negotiate');
      title = document.getElementById('mode-negotiate-title');
      statusEl = document.getElementById('mode-negotiate-status');
      actions = document.getElementById('mode-negotiate-actions');
      const negAccept = document.getElementById('btn-mode-negotiate-accept');
      const negReject = document.getElementById('btn-mode-negotiate-reject');
      if (negAccept) negAccept.addEventListener('click', () => deps.onAccept());
      if (negReject) negReject.addEventListener('click', () => deps.onReject());
    },

    /** 联机玩法协商浮层：首行突出「切换玩法：玩法名称」，次行动态状态 */
    show(mode: GameModeId, status: string, showActions = false, autoHideMs = 0): void {
      clearTimer();
      if (!panel) return;
      if (title) title.textContent = `切换玩法：${mode === 'flip' ? '陷棋' : '象棋'}`;
      if (statusEl) statusEl.textContent = status;
      if (actions) actions.hidden = !showActions;
      panel.classList.add('is-visible');
      panel.setAttribute('aria-hidden', 'false');
      if (autoHideMs > 0) {
        timer = setTimeout(hide, autoHideMs);
      }
    },

    hide,

    isVisible(): boolean {
      return !!panel?.classList.contains('is-visible');
    },

    clearTimer
  };
}
