/**
 * vaultPanel.ts —— T-40 hud.ts 身份徽章 / 本机保险箱面板组件化（ui 层）
 *
 * 职责：把 HUD 中 3 个身份面板方法（setIdentityBadge / setVaultState /
 *       renderIdentityPanel）原样外迁，行为与文案逐字等价。
 * 边界：允许 DOM，零 three；不 import main.ts / flipRuntime.ts / hud.ts。
 *       不持有 HUD 实例或 DOM 快照——所有可变局部（短码、保险箱状态、
 *       11 个 DOM 节点引用、repositionDock 回调）均通过 deps getter/回调实时读取。
 */

export interface VaultState {
  has: boolean;
  kdf: 'prf' | 'pin' | null;
  unlocked: boolean;
  uidShort: string | null;
}

export interface IdentityBadgeDom {
  imIdentityBadge: any;
  imIdTitle: any;
  imIdDesc: any;
  imIdPrimaryRow: any;
  imVaultBox: any;
  imVaultStatus: any;
  imVaultPinRow: any;
  imVaultPin: any;
  imVaultUnlock: any;
  imVaultRemember: any;
  imVaultForget: any;
}

export interface VaultPanelDeps {
  getIdentityShort(): string | null;
  setIdentityShort(short: string | null): void;
  getVaultState(): VaultState | null;
  setVaultState(s: VaultState): void;
  getIdentityBadgeDom(): IdentityBadgeDom;
  repositionDock(): void;
}

export interface VaultPanel {
  setIdentityBadge(short: string | null): void;
  setVaultState(s: VaultState): void;
  renderIdentityPanel(): void;
}

/** 构造身份徽章 / 本机保险箱面板；deps 每次调用时实时求值，跟随 hud 的可变局部。 */
export function createVaultPanel(deps: VaultPanelDeps): VaultPanel {
  /**
   * 身份页唯一渲染入口：当前状态一句说清 + 只露一个主动作（创建/解锁/记住/忘记），
   * 技术说明收进折叠帮助，避免旧版“恢复码/PIN/保险箱/三个按钮同时堆叠”。
   */
  function renderIdentityPanel(): void {
    const short = deps.getIdentityShort();
    const v = deps.getVaultState();
    const dom = deps.getIdentityBadgeDom();
    const active = !!short;
    const hasVault = !!v?.has;
    const how = v?.kdf === 'prf' ? '生物识别' : 'PIN';
    if (dom.imIdentityBadge) dom.imIdentityBadge.textContent = active ? `#${short}` : (hasVault ? '本机已记住' : '未设身份');
    if (dom.imIdTitle) dom.imIdTitle.textContent = active ? '身份已就绪' : (hasVault ? '解锁本机身份' : '设置棋友身份');
    if (dom.imIdDesc) {
      dom.imIdDesc.textContent = active
        ? `当前身份 #${short}，可以正常聊天与发弹幕。`
        : (hasVault ? `本机已记住身份 #${v?.uidShort || ''}，解锁即可开始聊天。` : '用于联机聊天与弹幕的身份标识。无需注册、不上传服务器。');
    }
    if (dom.imIdPrimaryRow) (dom.imIdPrimaryRow as HTMLElement).hidden = active;

    if (dom.imVaultBox) {
      const showVault = hasVault || active;
      (dom.imVaultBox as HTMLElement).hidden = !showVault;
      if (showVault) {
        const needUnlock = hasVault && !active;
        const canRemember = active && !hasVault;
        if (dom.imVaultStatus) {
          if (active && hasVault && v?.unlocked) dom.imVaultStatus.textContent = `已记住本机（${how}）· #${short} · 已解锁`;
          else if (active) dom.imVaultStatus.textContent = '仅本次有效：刷新后需重新输入恢复码。可记住本机，下次免输。';
          else dom.imVaultStatus.textContent = `本机已记住（${how}）· #${v?.uidShort || ''} · ${v?.kdf === 'prf' ? '轻触下方按钮解锁' : '输入 PIN 解锁'}`;
        }
        if (dom.imVaultPinRow) (dom.imVaultPinRow as HTMLElement).hidden = !(needUnlock || canRemember);
        if (dom.imVaultPin) {
          (dom.imVaultPin as HTMLElement).hidden = !!(needUnlock && v?.kdf === 'prf'); // 生物识别解锁无需 PIN 输入
          (dom.imVaultPin as HTMLInputElement).placeholder = needUnlock ? '输入本机 PIN（8 位以上，非纯数字）' : '设置 PIN（8 位以上且非纯数字，可选）';
        }
        if (dom.imVaultUnlock) {
          (dom.imVaultUnlock as HTMLElement).hidden = !needUnlock;
          (dom.imVaultUnlock as HTMLButtonElement).textContent = v?.kdf === 'prf' ? '轻触解锁' : '输入 PIN 解锁';
        }
        if (dom.imVaultRemember) {
          (dom.imVaultRemember as HTMLElement).hidden = !canRemember;
          (dom.imVaultRemember as HTMLButtonElement).textContent = '记住本机（下次免输）';
        }
        if (dom.imVaultForget) (dom.imVaultForget as HTMLElement).hidden = !hasVault;
      }
    }
    deps.repositionDock();
  }

  return {
    /** 身份徽标：一行「短码 / 未设身份」，点击可直达身份页。 */
    setIdentityBadge(short: string | null): void {
      deps.setIdentityShort(short || null);
      renderIdentityPanel();
    },

    /** 本机保险箱状态：has=已记住；unlocked=当前身份即本机身份。只存状态，渲染统一收口。 */
    setVaultState(s: VaultState): void {
      deps.setVaultState(s);
      renderIdentityPanel();
    },

    renderIdentityPanel
  };
}
