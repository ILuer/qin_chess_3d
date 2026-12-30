/**
 * danmakuView.ts —— T-38 hud.ts 弹幕视图组件化（ui 层）
 *
 * 职责：把 HUD 中 3 处弹幕 DOM 行为（pushDanmaku / setVoiceDanmakuSpeaking /
 *       resetChat 弹幕清理）外迁，轨道分配与碰撞避让交给 danmakuPolicy.ts。
 * 边界：允许 DOM，零 three；不 import main.ts / flipRuntime.ts / hud.ts。
 *       不持有 HUD 实例或 DOM 快照——所有可变局部（弹幕容器、开关、席位表、
 *       语音缓存、播放 key、点击回调、布局/无障碍判定）均通过 deps getter/回调实时读取。
 */
import {
  danmakuLaneCount, danmakuMaxOnScreen, planDanmakuPlacement, planDanmakuRectCollision,
  type DanmakuLaneTail
} from './danmakuPolicy.ts';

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
  playVoice(m: { uidShort?: string; seq?: number; voiceData?: string }, mode?: 'auto' | 'manual'): void | Promise<void>;
  highlightChatRecord(uidShort: string, seq: number | null): void;
  getViewportWidth(): number;
  getNow(): number;
  getDanmakuSpeed(): number;
  prefersReducedMotion(): boolean;
}

export interface DanmakuView {
  pushDanmaku(m: DanmakuViewMessage): void;
  setVoiceDanmakuSpeaking(key: string, on: boolean): void;
  clear(): void;
}

/** 有界排队上限：突发消息超出时丢弃弹幕动画（聊天记录不受影响） */
const MAX_PENDING = 30;

/** 构造弹幕视图；deps 每次调用时实时求值，跟随 hud 的可变局部。 */
export function createDanmakuView(deps: DanmakuViewDeps): DanmakuView {
  const pending: Array<{ m: DanmakuViewMessage; timer: any }> = [];

  function pushNow(m: DanmakuViewMessage): void {
    if (!deps.getDanmakuOn()) return;
    const danmakuLayer = deps.getDanmakuLayer();
    if (!danmakuLayer) return;
    if (deps.prefersReducedMotion()) return;
    const seat = deps.getImSeatMap()[m.from] || 'spectator';
    const full = String(m.text || '');
    const isVoice = !!m.voiceMs;
    const key = deps.voiceKeyOf(m);
    const viewportWidth = deps.getViewportWidth();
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
        if (m.voiceData) void deps.playVoice(m, 'manual');
        else deps.highlightChatRecord(String(m.uidShort), typeof m.seq === 'number' ? m.seq : null);
      });
    } else {
      const textEl = document.createElement('span');
      textEl.className = 'dm-text';
      textEl.textContent = full.length > 60 ? full.slice(0, 60) + '…' : full;
      item.appendChild(textEl);
      item.addEventListener('click', () => deps.highlightChatRecord(String(m.uidShort), typeof m.seq === 'number' ? m.seq : null));
    }

    // 真实几何碰撞避让：优先读已渲染元素的 getBoundingClientRect()，不靠估算宽度/假时钟。
    const laneCount = danmakuLaneCount(viewportWidth);
    const layerRect = danmakuLayer.getBoundingClientRect?.();
    const speed = deps.getDanmakuSpeed();
    const maxOnScreen = danmakuMaxOnScreen(viewportWidth);
    const evictCount = Math.max(0, danmakuLayer.childElementCount - maxOnScreen + 1);
    let lane: number;
    let delayMs: number;
    let durationSec: number;
    let top: number;

    if (layerRect && layerRect.width > 0) {
      const laneRights = Array.from({ length: laneCount }, () => -Infinity);
      const laneSpeeds = Array.from({ length: laneCount }, () => 0);
      for (const el of Array.from(danmakuLayer.children) as HTMLElement[]) {
        const l = Number(el.dataset.lane);
        const r = el.getBoundingClientRect?.();
        if (!Number.isInteger(l) || l < 0 || l >= laneCount || !r) continue;
        if (r.right > laneRights[l]!) laneRights[l] = r.right;
        const dur = Number(el.dataset.durationSec) || 9;
        laneSpeeds[l] = (layerRect.width + r.width) / (dur * 1000);
      }
      const rectPlan = planDanmakuRectCollision({
        laneRights, laneSpeeds, layerRight: layerRect.right
      });
      lane = rectPlan.lane;
      delayMs = rectPlan.delayMs;
      durationSec = Number(((9 + (lane % 3)) / speed).toFixed(2));
      top = lane * 30 + 4;
    } else {
      // 无布局信息降级（L1 DOM 桩）：沿用时间窗口策略
      const laneLast: Array<DanmakuLaneTail | null> = Array.from({ length: laneCount }, () => null);
      for (const el of Array.from(danmakuLayer.children) as HTMLElement[]) {
        const l = Number(el.dataset.lane);
        const enteredAt = Number(el.dataset.enteredAt);
        const d = Number(el.dataset.durationSec);
        const w = Number(el.dataset.itemWidth);
        if (!Number.isInteger(l) || l < 0 || l >= laneCount
          || !Number.isFinite(enteredAt) || !Number.isFinite(d) || !Number.isFinite(w)) continue;
        const tail = { enteredAt, durationSec: d, itemWidth: w };
        if (!laneLast[l] || enteredAt > laneLast[l]!.enteredAt) laneLast[l] = tail;
      }
      const plan = planDanmakuPlacement({
        viewportWidth, activeCount: danmakuLayer.childElementCount,
        now: deps.getNow(), speed, laneLast
      });
      lane = plan.lane;
      delayMs = plan.delayMs;
      durationSec = plan.durationSec;
      top = plan.top;
    }

    if (delayMs > 0) {
      if (pending.length >= MAX_PENDING) return;
      const timer = setTimeout(() => {
        const idx = pending.findIndex(p => p.timer === timer);
        if (idx >= 0) pending.splice(idx, 1);
        pushNow(m);
      }, delayMs);
      pending.push({ m, timer });
      return;
    }

    for (let i = 0; i < evictCount; i++) danmakuLayer.firstElementChild?.remove();
    item.style.top = `${top}px`;
    item.style.animationDuration = `${durationSec}s`;
    item.dataset.lane = String(lane);
    item.dataset.durationSec = String(durationSec);
    item.dataset.enteredAt = String(deps.getNow());
    item.dataset.itemWidth = String((item as any).offsetWidth
      || Math.min(viewportWidth * 0.7, 60 + Math.min(60, full.length) * 13 + (isVoice ? 24 : 0)));
    item.dataset.uid = String(m.uidShort);
    if (typeof m.seq === 'number') item.dataset.seq = String(m.seq);
    // 只响应弹幕自身 dm-fly 结束；语音喇叭 is-speaking 的 animationend 会冒泡，不得提前移除
    item.addEventListener('animationend', (ev: Event) => {
      if (ev.target === item) item.remove();
    });
    danmakuLayer.appendChild(item);
    danmakuLayer.classList.add('is-visible');
  }

  return {
    pushDanmaku(m: DanmakuViewMessage): void {
      pushNow(m);
    },

    setVoiceDanmakuSpeaking(key: string, on: boolean): void {
      const danmakuLayer = deps.getDanmakuLayer();
      if (!danmakuLayer) return;
      const items = Array.from(danmakuLayer.querySelectorAll('.danmaku-item.is-voice')) as HTMLElement[];
      for (const el of items) if (el.dataset.voiceKey === key) el.classList.toggle('is-speaking', on);
    },

    clear(): void {
      for (const p of pending) { try { clearTimeout(p.timer); } catch (e) { /* 忽略 */ } }
      pending.length = 0;
      const danmakuLayer = deps.getDanmakuLayer();
      if (!danmakuLayer) return;
      danmakuLayer.textContent = '';
      danmakuLayer.classList.remove('is-visible');
    }
  };
}
