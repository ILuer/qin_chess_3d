/**
 * consentDialog.ts —— 联机玩法切换协商浮层（阶段 2d / T-47；T-51 补等待反馈）
 *
 * 从 flipRuntime.ts 的 DOM 层外迁：textContent 渲染纪律、自动淡出计时与
 * 接受/拒绝按钮接线全部收口在此；零 three / 零入口依赖，flipRuntime 只留薄壳。
 *
 * T-51 ⑦：协商等待态补「谁在等 + 倒计时/进度 + 取消等待 + 超时结论」。
 * 纯 UI 层实现：超时/取消仅派发 qin:negotiate-timeout / qin:negotiate-cancel 事件，
 * 由 main.ts 薄接线调用既有 flipRuntime.cancelNegotiations()，不改协议与玩法决策。
 */
import type { GameModeId } from '../core/defaultMode.ts';
import { announce } from './a11y.ts';

export const NEGOTIATE_WAIT_MS = 20_000;
export const NEGOTIATE_TIMEOUT_EVENT = 'qin:negotiate-timeout';
export const NEGOTIATE_CANCEL_EVENT = 'qin:negotiate-cancel';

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

function emitWaitEvent(name: string): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(name));
    }
  } catch (e) { /* DOM 桩环境无 window，忽略 */ }
}

export function createConsentDialog(deps: ConsentDialogDeps): ConsentDialog {
  let panel: HTMLElement | null = null;
  let title: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  let actions: HTMLElement | null = null;
  let waitEl: HTMLElement | null = null;
  let waiterEl: HTMLElement | null = null;
  let countdownEl: HTMLElement | null = null;
  let progressEl: HTMLElement | null = null;
  let cancelBtn: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waitTimer: ReturnType<typeof setInterval> | null = null;

  const clearTimer = (): void => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
  };

  const setWaitVisible = (visible: boolean): void => {
    if (waitEl) waitEl.hidden = !visible;
  };

  const hide = (): void => {
    clearTimer();
    setWaitVisible(false);
    if (!panel) return;
    panel.classList.remove('is-visible');
    panel.setAttribute('aria-hidden', 'true');
  };

  /** 等待超时 / 主动取消：先收浮层，再由 main.ts 撤销本地协商并给用户结论 */
  const finishWait = (reason: 'timeout' | 'cancel'): void => {
    hide();
    if (reason === 'timeout') {
      announce('切换玩法等待超时，已自动撤销，可重新提议', 'assertive');
      emitWaitEvent(NEGOTIATE_TIMEOUT_EVENT);
    } else {
      announce('已取消等待对方确认切换玩法', 'polite');
      emitWaitEvent(NEGOTIATE_CANCEL_EVENT);
    }
  };

  const startWait = (waiter: string, modeLabel: string): void => {
    if (waitTimer) clearInterval(waitTimer);
    setWaitVisible(true);
    if (waiterEl) waiterEl.textContent = waiter;
    if (cancelBtn) cancelBtn.hidden = false;
    let leftMs = NEGOTIATE_WAIT_MS;
    const render = (): void => {
      const sec = Math.max(0, Math.ceil(leftMs / 1000));
      if (countdownEl) countdownEl.textContent = String(sec);
      if (progressEl) progressEl.style.width = `${Math.max(0, Math.round((leftMs / NEGOTIATE_WAIT_MS) * 100))}%`;
    };
    render();
    announce(`切换玩法：${modeLabel}，${waiter}，20 秒内无应答将自动取消`, 'polite');
    waitTimer = setInterval(() => {
      leftMs -= 1000;
      render();
      if (leftMs <= 0) finishWait('timeout');
    }, 1000);
  };

  return {
    init(): void {
      panel = document.getElementById('mode-negotiate');
      title = document.getElementById('mode-negotiate-title');
      statusEl = document.getElementById('mode-negotiate-status');
      actions = document.getElementById('mode-negotiate-actions');
      waitEl = document.getElementById('mode-negotiate-wait');
      waiterEl = document.getElementById('mode-negotiate-waiter');
      countdownEl = document.getElementById('mode-negotiate-countdown');
      progressEl = document.getElementById('mode-negotiate-progress');
      cancelBtn = document.getElementById('btn-mode-negotiate-cancel');
      const negAccept = document.getElementById('btn-mode-negotiate-accept');
      const negReject = document.getElementById('btn-mode-negotiate-reject');
      if (negAccept) negAccept.addEventListener('click', () => deps.onAccept());
      if (negReject) negReject.addEventListener('click', () => deps.onReject());
      if (cancelBtn) cancelBtn.addEventListener('click', () => finishWait('cancel'));
    },

    /** 联机玩法协商浮层：首行突出「切换玩法：玩法名称」，次行动态状态 */
    show(mode: GameModeId, status: string, showActions = false, autoHideMs = 0): void {
      clearTimer();
      if (!panel) return;
      const modeLabel = mode === 'flip' ? '陷棋' : '象棋';
      if (title) title.textContent = `切换玩法：${modeLabel}`;
      if (statusEl) statusEl.textContent = status;
      if (actions) actions.hidden = !showActions;
      panel.classList.add('is-visible');
      panel.setAttribute('aria-hidden', 'false');
      // 仅真正挂起的等待态启倒计时；提示/拒绝/切换中的瞬时浮层不倒计时
      const isWaiting = autoHideMs === 0 && /正在协商|对方提议切换/.test(status);
      if (isWaiting) {
        startWait(showActions ? '等待你确认（对方提议）' : '等待对方确认', modeLabel);
      } else {
        setWaitVisible(false);
      }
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
