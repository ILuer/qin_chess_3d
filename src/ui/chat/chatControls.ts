/**
 * chatControls.ts —— T-37 hud.ts 聊天控件组件化（ui 层）
 *
 * 职责：把 HUD 中 4 个聊天状态控件方法（setChatSas / setChatEnabled /
 *       setVoiceAllowed / setChatSeats）原样外迁，行为逐字等价，并提供
 *       speechBlockReason() 供按住说话的禁言 toast 复用。
 * 边界：允许 DOM，零 three；不 import main.ts / flipRuntime.ts / hud.ts。
 *       不持有 HUD 实例或 DOM 快照——所有可变局部（DOM 节点引用、禁言状态、
 *       原因文案、语音权限、席位映射）均通过 deps getter/回调实时读取。
 */

export interface ChatControlsDeps {
  getImChatSas(): any;
  getImChatSasConfirm(): any;
  getImChatInput(): any;
  getImChatSend(): any;
  getImChatMic(): any;
  getImChatReason(): any;
  getQuickSayMic(): any;
  getChatEnabled(): boolean;
  setChatEnabledState(enabled: boolean): void;
  getChatReason(): string;
  setChatReasonState(reason: string): void;
  getVoiceAllowed(): boolean;
  setVoiceAllowedState(allowed: boolean): void;
  setImSeatMap(map: Record<string, 'red' | 'black' | 'spectator'>): void;
}

export interface ChatControls {
  setChatSas(sas: string, verified: boolean): void;
  setChatEnabled(enabled: boolean, reason: string): void;
  setVoiceAllowed(allowed: boolean): void;
  setChatSeats(map: { host: 'red' | 'black'; guest: 'red' | 'black' }): void;
  speechBlockReason(): string;
}

/** 构造聊天状态控件；deps 每次调用时实时求值，跟随 hud 的可变局部。 */
export function createChatControls(deps: ChatControlsDeps): ChatControls {
  return {
    /** SAS 展示（可选核验）：4×4 等宽分组 + 核验按钮；verified=true 时只显示已核验徽章。 */
    setChatSas(sas: string, verified: boolean): void {
      const imChatSas = deps.getImChatSas();
      if (!imChatSas) return;
      imChatSas.hidden = !sas;
      const code = imChatSas.querySelector('.im-sas-code');
      const note = imChatSas.querySelector('.im-sas-note');
      const label = imChatSas.querySelector('.im-sas-label');
      const btn = deps.getImChatSasConfirm();
      if (code) code.textContent = sas || '';
      if (label) label.textContent = verified ? '该棋友身份已核验' : '可选核验 · 与对方核对安全码';
      if (note) note.textContent = verified
        ? '已核对并通过语音/其他 App 确认，消息始终端到端加密'
        : '消息已加密、可直接发言；如需确认对方身份，逐字核对后点下方按钮';
      if (btn) (btn as HTMLElement).hidden = verified;
    },

    /** 禁用态：输入/发送置灰，title 给原因（纯语义，不弹窗）。 */
    setChatEnabled(enabled: boolean, reason: string): void {
      deps.setChatEnabledState(!!enabled);
      deps.setChatReasonState(reason || '');
      const imChatInput = deps.getImChatInput();
      const imChatSend = deps.getImChatSend();
      const imChatMic = deps.getImChatMic();
      const imChatReason = deps.getImChatReason();
      if (imChatInput) {
        (imChatInput as HTMLInputElement).disabled = !enabled;
        (imChatInput as HTMLInputElement).title = reason || '';
      }
      if (imChatSend) {
        (imChatSend as HTMLButtonElement).disabled = !enabled;
        (imChatSend as HTMLButtonElement).title = reason || '';
      }
      if (imChatMic) {
        const voiceOk = enabled && deps.getVoiceAllowed();
        (imChatMic as HTMLButtonElement).disabled = !voiceOk;
        (imChatMic as HTMLButtonElement).title = voiceOk ? '按住说话' : (reason || '当前不能发言');
      }
      // 触屏无 hover：禁用原因必须在输入区旁可见（title 不足以传达）。
      if (imChatReason) imChatReason.textContent = enabled ? '' : (reason || '');
    },

    /** 语音权限按角色同步：观战席禁用语音按钮（文字仍可用）。 */
    setVoiceAllowed(allowed: boolean): void {
      deps.setVoiceAllowedState(!!allowed);
      const quickSayMic = deps.getQuickSayMic();
      if (quickSayMic && quickSayMic.disabled !== undefined && !deps.getVoiceAllowed()) {
        quickSayMic.disabled = true;
      }
    },

    /** 注入本局绝对阵营映射（host/guest 谁执红由 gameIndex 派生，观战恒灰）。 */
    setChatSeats(map: { host: 'red' | 'black'; guest: 'red' | 'black' }): void {
      deps.setImSeatMap({ host: map.host, guest: map.guest, spectator: 'spectator' });
    },

    /** 按住说话被拒时的 toast 文案：仅禁言或无语音权限时返回原 reason 或兜底文案。 */
    speechBlockReason(): string {
      if (deps.getChatEnabled() && deps.getVoiceAllowed()) return '';
      return deps.getChatReason() || '当前不能发言';
    }
  };
}
