/**
 * chatMessageView.ts —— T-36 hud.ts 聊天消息渲染组件化（ui 层）
 *
 * 职责：把 HUD 中 4 个聊天消息 DOM 渲染方法（appendChatMessage /
 *       highlightChatRecord / appendChatNotice / appendGameoverChatLine）
 *       原样外迁，行为逐字等价。
 * 边界：允许 DOM，零 three；不 import main.ts / flipRuntime.ts / hud.ts。
 *       不持有 HUD 实例或 DOM 快照——所有可变局部（列表、席位表、语音缓存、
 *       未读数、徽章刷新、dock 显隐、播放回调）均通过 deps getter/回调实时读取。
 */

export interface ChatMessageViewMessage {
  from: string;
  uidShort: string;
  nick: string;
  text: string;
  mine?: boolean;
  seq?: number;
  voiceMs?: number;
  voiceData?: string;
}

export interface ChatMessageViewDeps {
  getImChatList(): any;
  getGameoverChatLog(): any;
  getImSeatMap(): Record<string, 'red' | 'black' | 'spectator'>;
  getVoiceMsgs(): Map<string, any>;
  voiceKeyOf(m: { uidShort?: string; seq?: number }): string;
  playVoice(m: { uidShort?: string; seq?: number; voiceData?: string }, mode?: 'auto' | 'manual'): void | Promise<void>;
  refreshChatBadge(): void;
  showDock(show: boolean): void;
  incUnread(): void;
  clearUnread(): void;
}

export interface ChatMessageView {
  appendChatMessage(m: ChatMessageViewMessage): void;
  highlightChatRecord(uidShort: string, seq: number | null): void;
  appendChatNotice(text: string): void;
  appendGameoverChatLine(text: string): void;
}

/** 构造聊天消息渲染视图；deps 每次调用时实时求值，跟随 hud 的可变局部。 */
export function createChatMessageView(deps: ChatMessageViewDeps): ChatMessageView {
  return {
    /** 追加一条消息（纯 textContent）；语音消息渲染为「语音 N 秒 + 播放」并尝试自动播放。 */
    appendChatMessage(m: ChatMessageViewMessage): void {
      const imChatList = deps.getImChatList();
      if (!imChatList) return;
      const empty = imChatList.querySelector('.im-chat-empty');
      if (empty) empty.remove();
      const row = document.createElement('div');
      const seat = deps.getImSeatMap()[m.from] || 'spectator';
      const isVoice = !!m.voiceMs;
      row.className = `im-chat-row seat-${seat}` + (m.mine ? ' is-mine' : '') + (isVoice ? ' is-voice' : '');
      if (typeof m.seq === 'number') row.dataset.seq = String(m.seq);
      row.dataset.uid = String(m.uidShort);
      const head = document.createElement('div');
      head.className = 'im-chat-head';
      const seatTag = seat === 'red' ? '红方' : seat === 'black' ? '黑方' : '观战';
      head.textContent = `${m.nick} · #${m.uidShort} · ${seatTag}${m.mine ? ' · 我' : ''}`;
      const body = document.createElement('div');
      body.className = 'im-chat-text' + (isVoice ? ' is-voice' : '');
      if (isVoice) {
        const key = deps.voiceKeyOf(m);
        if (m.voiceData) deps.getVoiceMsgs().set(key, m);
        const label = document.createElement('span');
        label.className = 'im-voice-label';
        label.textContent = `语音 ${(m.voiceMs! / 1000).toFixed(1)}s` + (m.voiceData ? '' : '（仅保留记录）');
        body.appendChild(label);
        const play = document.createElement('button');
        play.type = 'button';
        play.className = 'voice-play-btn';
        play.textContent = '播放';
        play.disabled = !m.voiceData;
        play.addEventListener('click', (ev) => { ev.stopPropagation(); void deps.playVoice(m, 'manual'); });
        body.appendChild(play);
      } else {
        body.textContent = m.text; // 纯文本，杜绝 HTML 注入
      }
      row.appendChild(head);
      row.appendChild(body);
      // 点击高亮：弹幕回溯时复用同一高亮类。
      row.addEventListener('click', () => {
        for (const r of deps.getImChatList().querySelectorAll('.im-chat-row.is-highlight')) r.classList.remove('is-highlight');
        row.classList.add('is-highlight');
      });
      imChatList.appendChild(row);
      imChatList.scrollTop = imChatList.scrollHeight;
      deps.incUnread();
      deps.refreshChatBadge();
      // 语音消息：收到对端语音按时序入队自动播放，绝不并发叠播（用户手势策略拦截时退化为点击播放）。
      if (isVoice && !m.mine && m.voiceData) void deps.playVoice(m, 'auto');
    },

    /** 弹幕回溯：按 uidShort + seq 定位抽屉里的对应记录并高亮、打开联机会话。 */
    highlightChatRecord(uidShort: string, seq: number | null): void {
      const imChatList = deps.getImChatList();
      if (!imChatList) return;
      const rows = Array.from(imChatList.querySelectorAll('.im-chat-row')) as HTMLElement[];
      let target: HTMLElement | null = null;
      if (seq != null) target = rows.find(r => r.dataset.seq === String(seq) && r.dataset.uid === uidShort) || null;
      if (!target) target = rows.slice().reverse().find(r => r.dataset.uid === uidShort) || null;
      for (const r of rows) r.classList.remove('is-highlight');
      if (target) {
        target.classList.add('is-highlight');
        target.scrollIntoView({ block: 'nearest' });
      }
      deps.showDock(true);
      deps.clearUnread();
      deps.refreshChatBadge();
    },

    /** 追加一条系统提示（SAS / 错误 / 门禁原因）。 */
    appendChatNotice(text: string): void {
      const imChatList = deps.getImChatList();
      if (!imChatList) return;
      const row = document.createElement('div');
      row.className = 'im-chat-notice';
      row.textContent = text;
      imChatList.appendChild(row);
      imChatList.scrollTop = imChatList.scrollHeight;
    },

    appendGameoverChatLine(text: string): void {
      const log = deps.getGameoverChatLog();
      if (!log) return;
      const line = document.createElement('div');
      line.className = 'im-chat-notice';
      line.textContent = text;
      log.appendChild(line);
      log.scrollTop = log.scrollHeight;
    }
  };
}
