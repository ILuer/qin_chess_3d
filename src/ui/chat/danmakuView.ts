/**
 * danmakuView.ts —— T-38 hud.ts 弹幕视图组件化（ui 层）
 *
 * 职责：把 HUD 中 3 处弹幕 DOM 行为（pushDanmaku / setVoiceDanmakuSpeaking /
 *       resetChat 弹幕清理）原样外迁，行为逐字等价。
 * 边界：允许 DOM，零 three；不 import main.ts / flipRuntime.ts / hud.ts。
 *       不持有 HUD 实例或 DOM 快照——所有可变局部（弹幕容器、开关、席位表、
 *       语音缓存、播放 key、点击回调、布局/无障碍判定）均通过 deps getter/回调实时读取。
 */
import { danmakuLaneCount, planDanmakuPlacement } from './danmakuPolicy.ts';

export interface DanmakuViewMessage {
  from: string;
  uidShort: string;
  nick: string;
  text: string;
  mine?: boolean;
  seq?: number;
  voiceMs?: number;
  voiceData?: string;
}

export interface DanmakuViewDeps {
  getDanmakuLayer(): any;
  getDanmakuOn(): boolean;
  getImSeatMap(): Record<string, 'red' | 'black' | 'spectator'>;
  getVoiceMsgs(): Map<string, any>;
  getVoicePlayingKey(): string | null;
  voiceKeyOf(m: { uidShort?: string; seq?: number }): string;
  playVoice(m: { uidShort?: string; seq?: number; voiceData?: string }): void | Promise<void>;
  highlightChatRecord(uidShort: string, seq: number | null): void;
  isMobileLayout(): boolean;
  getViewportWidth(): number;
  prefersReducedMotion(): boolean;
}

export interface DanmakuView {
  pushDanmaku(m: DanmakuViewMessage): void;
  setVoiceDanmakuSpeaking(key: string, on: boolean): void;
  clear(): void;
}

/** 构造弹幕视图；deps 每次调用时实时求值，跟随 hud 的可变局部。 */
export function createDanmakuView(deps: DanmakuViewDeps): DanmakuView {
  return {
    /**
     * 弹幕总线（两种格式，按消息类型区分）：
     *  - 文字弹幕：`玩家昵称：弹幕内容`
     *  - 语音弹幕：`玩家昵称：喇叭图标`（播放中动态脉冲；点击可重播）；同时播放语音（由 appendChatMessage 触发）
     * 三色 + 自己边框；移动端 2 轨；reduced-motion/开关关闭时不飞。
     */
    pushDanmaku(m: DanmakuViewMessage): void {
      if (!deps.getDanmakuOn()) return;
      const danmakuLayer = deps.getDanmakuLayer();
      if (!danmakuLayer) return;
      const reduced = deps.prefersReducedMotion();
      if (reduced) return;
      const seat = deps.getImSeatMap()[m.from] || 'spectator';
      const full = String(m.text || '');
      const isVoice = !!m.voiceMs;
      const key = deps.voiceKeyOf(m);
      const item = document.createElement('div');
      item.className = `danmaku-item seat-${seat}${m.mine ? ' is-mine' : ''}${isVoice ? ' is-voice' : ''}`;
      item.title = isVoice ? `语音 ${(m.voiceMs! / 1000).toFixed(1)} 秒（点击播放）` : full;
      const nickEl = document.createElement('span');
      nickEl.className = 'dm-nick';
      // 两种格式统一以「昵称：」开头
      nickEl.textContent = `${m.nick}：`;
      item.appendChild(nickEl);
      if (isVoice) {
        if (m.voiceData) deps.getVoiceMsgs().set(key, m);
        item.dataset.voiceKey = key;
        // 内联 SVG（不用 <use>：符号内部路径无法用 CSS 选中做动态）
        const NS = 'http://www.w3.org/2000/svg';
        const horn = document.createElementNS(NS, 'svg');
        horn.setAttribute('viewBox', '0 0 24 24');
        horn.setAttribute('class', 'dm-horn');
        horn.setAttribute('aria-hidden', 'true');
        const cone = document.createElementNS(NS, 'path');
        cone.setAttribute('d', 'M4 9v6h4l5 4V5L8 9z');
        cone.setAttribute('fill', 'currentColor');
        const waves = document.createElementNS(NS, 'path');
        waves.setAttribute('d', 'M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12');
        waves.setAttribute('fill', 'none');
        waves.setAttribute('stroke', 'currentColor');
        waves.setAttribute('stroke-width', '2');
        waves.setAttribute('stroke-linecap', 'round');
        horn.appendChild(cone); horn.appendChild(waves);
        item.appendChild(horn);
        // 语音：喇叭动态由播放状态驱动；自己刚发出发言动画 1.8s 后静止
        if (deps.getVoicePlayingKey() === key) item.classList.add('is-speaking');
        if (m.mine) {
          item.classList.add('is-speaking');
          setTimeout(() => { if (item.isConnected) item.classList.remove('is-speaking'); }, 1800);
        }
        item.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (m.voiceData) void deps.playVoice(m);
          else deps.highlightChatRecord(String(m.uidShort), typeof m.seq === 'number' ? m.seq : null);
        });
      } else {
        const textEl = document.createElement('span');
        textEl.className = 'dm-text';
        textEl.textContent = full.length > 60 ? full.slice(0, 60) + '…' : full;
        item.appendChild(textEl);
        item.addEventListener('click', () => deps.highlightChatRecord(String(m.uidShort), typeof m.seq === 'number' ? m.seq : null));
      }
      // 轨道错峰：按各轨最近入场时刻选最久未用轨（LRU），杜绝达上限后全堆 0 轨重叠；
      // 同屏上限按视口尺寸分档（移动 10 / 平板 20 / 桌面 30），超出移除最早一条。
      const viewportWidth = deps.getViewportWidth();
      const laneCount = danmakuLaneCount(viewportWidth);
      const lastByLane = Array.from({ length: laneCount }, () => -Infinity);
      for (const el of Array.from(danmakuLayer.children) as HTMLElement[]) {
        const lane = Number(el.dataset.lane);
        const enteredAt = Number(el.dataset.enteredAt);
        if (Number.isInteger(lane) && lane >= 0 && lane < laneCount && Number.isFinite(enteredAt)) {
          if (enteredAt > (lastByLane[lane] ?? -Infinity)) lastByLane[lane] = enteredAt;
        }
      }
      const plan = planDanmakuPlacement({
        viewportWidth,
        activeCount: danmakuLayer.childElementCount,
        laneLastEnteredAt: lastByLane
      });
      for (let i = 0; i < plan.evictCount; i++) danmakuLayer.firstElementChild?.remove();
      item.style.top = `${plan.top}px`;
      item.style.animationDuration = `${plan.durationSec}s`;
      item.dataset.lane = String(plan.lane);
      item.dataset.enteredAt = String(performance.now());
      item.dataset.uid = String(m.uidShort);
      if (typeof m.seq === 'number') item.dataset.seq = String(m.seq);
      item.addEventListener('animationend', () => item.remove());
      danmakuLayer.appendChild(item);
      danmakuLayer.classList.add('is-visible');
    },

    setVoiceDanmakuSpeaking(key: string, on: boolean): void {
      const danmakuLayer = deps.getDanmakuLayer();
      if (!danmakuLayer) return;
      const items = Array.from(danmakuLayer.querySelectorAll('.danmaku-item.is-voice')) as HTMLElement[];
      for (const el of items) if (el.dataset.voiceKey === key) el.classList.toggle('is-speaking', on);
    },

    clear(): void {
      const danmakuLayer = deps.getDanmakuLayer();
      if (!danmakuLayer) return;
      danmakuLayer.textContent = '';
      danmakuLayer.classList.remove('is-visible');
    }
  };
}
