/**
 * quickRoomView.ts —— T-43 hud.ts 快速房间二维码 / 链接 / 角色切换视图组件化（ui 层）
 *
 * 职责：把 HUD.setQuickRoom 全文原样外迁，逐字等价保留可见性、角色切换条、
 *       二维码 img src / 降级提示、链接回填与快速按钮两分支文案。
 * 边界：仅 DOM，零 three；不 import main.ts / flipRuntime.ts / hud.ts。
 *       不持有 HUD 实例或 DOM 快照——所有可变局部与 DOM 节点均通过 deps getter/回调实时读取。
 */

export type QuickRoomRole = 'guest' | 'spectator';

export interface QuickRoomState {
  visible: boolean;
  qrDataUrl?: string | null;
  link?: string | null;
  status?: string;
  quickEnabled?: boolean;
  role?: QuickRoomRole;
}

export interface QuickRoomDeps {
  getNetQuick(): any;
  getNetRoomRole(): any;
  getBtnNetRoomGuest(): any;
  getBtnNetRoomSpectator(): any;
  getNetQrBox(): any;
  getNetQrImg(): any;
  getNetQrHint(): any;
  getNetLinkField(): any;
  getNetLink(): any;
  getBtnNetQuick(): any;
  getRoomRole(): QuickRoomRole;
  setRoomRole(role: QuickRoomRole): void;
}

export interface QuickRoomView {
  setQuickRoom(s: QuickRoomState): void;
}

/** 构造快速房间视图；deps 每次调用时实时求值，跟随 hud 的可变局部。 */
export function createQuickRoomView(deps: QuickRoomDeps): QuickRoomView {
  return {
    /**
     * 快速房间区：显隐 + 二维码（img src=data URL，绝不 innerHTML）+ 房间链接（textContent/value）。
     * qrDataUrl 为 null 时表示紧凑码过长降级为纯链接。
     */
    setQuickRoom(s: QuickRoomState): void {
      if (!deps.getNetQuick()) return;
      (deps.getNetQuick() as HTMLElement).hidden = !s.visible;
      if (!s.visible) return;
      if (s.role === 'guest' || s.role === 'spectator') deps.setRoomRole(s.role);
      // 邀请类型切换条：有可分享链接时显示（对战/观战同房同密钥）
      const hasShare = !!s.link || !!s.qrDataUrl;
      if (deps.getNetRoomRole()) (deps.getNetRoomRole() as HTMLElement).hidden = !hasShare;
      for (const [btn, role] of [[deps.getBtnNetRoomGuest(), 'guest'], [deps.getBtnNetRoomSpectator(), 'spectator']] as Array<[any, string]>) {
        if (!btn) continue;
        const on = deps.getRoomRole() === role;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      }
      if (deps.getNetQrBox()) {
        const showQr = !!s.qrDataUrl;
        (deps.getNetQrBox() as HTMLElement).hidden = !showQr;
        if (showQr && deps.getNetQrImg()) (deps.getNetQrImg() as HTMLImageElement).src = s.qrDataUrl!;
        if (deps.getNetQrHint()) deps.getNetQrHint().textContent = showQr
          ? (s.status || '手机扫码或复制链接发给对方')
          : '二维码不可用，请直接复制下方房间链接';
      }
      if (deps.getNetLinkField()) {
        const showLink = !!s.link;
        (deps.getNetLinkField() as HTMLElement).hidden = !showLink;
        if (showLink && deps.getNetLink()) (deps.getNetLink() as HTMLTextAreaElement).value = s.link!;
      }
      if (deps.getBtnNetQuick()) {
        const btn = deps.getBtnNetQuick() as HTMLButtonElement;
        // 🔴 房间已开启时按钮仍可点：语义从「开启」转为「重新显示二维码」。
        // 禁用它曾导致二维码一旦被收起，用户点按钮毫无反应（UX 死胡同）。
        // 点击走 netQuickRoom 幂等分支，重绘二维码并展开面板，始终给得出反馈。
        btn.disabled = false;
        btn.textContent = s.quickEnabled === false ? '重新显示房间二维码' : '开启快速房间（一键连接）';
      }
    }
  };
}
