/**
 * voicePlayer.ts —— 语音消息顺序播放队列（零 HUD / 零玩法依赖，IM 主程可直接复用）
 *
 * WebAudio 直接按 ADPCM 解码样本播放，无需 media-src/CSP 放行；音量由设置真源
 * voiceVol 经 GainNode 控制。播放状态通过 onSpeakingChange 回调外抛，不反向依赖弹幕视图。
 *
 * 播放纪律：
 *  - 实时新语音（mode='auto'，默认）按到达时序 FIFO 排队，绝不并发叠播；
 *  - 手动点击聊天记录/弹幕喇叭（mode='manual'）优先级最高：中断当前播放并清空待播队列，立即播放。
 */
import { base64UrlToBytes } from '../../net/bin.ts';
import { adpcmToFloat32 } from '../../im/voiceClip.ts';
import { VOICE_SAMPLE_RATE } from '../../core/voiceLimits.ts';

export interface VoiceMessageRef {
  uidShort?: string;
  seq?: number;
  voiceData?: string;
}

export type VoicePlayMode = 'auto' | 'manual';

export interface VoicePlayerDeps {
  toast(msg: string, type?: string, life?: number): void;
  keyOf(m: VoiceMessageRef): string;
  onSpeakingChange(key: string, on: boolean): void;
  getVoiceVolume(): number;
  /** 可选注入，便于 L1 门禁用假 AudioContext 验证 GainNode 接线 */
  createContext?(): AudioContext | null;
}

export interface VoicePlayer {
  play(m: VoiceMessageRef, mode?: VoicePlayMode): Promise<void>;
  /** 录音优先级：暂停当前语音播放（保留队列与当前条目），录音结束后 resume() 续播 */
  pause(): void;
  resume(): void;
  stop(): void;
  /** 用户手势内解锁 AudioContext（避免自动播放策略静默拦掉语音） */
  unlock(): void;
}

interface QueueItem {
  m: VoiceMessageRef;
  key: string;
}

export function createVoicePlayer(deps: VoicePlayerDeps): VoicePlayer {
  let ctx: AudioContext | null = null;
  let source: AudioBufferSourceNode | null = null;
  let playingKey: string | null = null;
  let finishActive: (() => void) | null = null;
  let draining = false;
  let paused = false;
  let resumeWait: (() => void) | null = null;
  let activeItem: QueueItem | null = null;
  let interruptedItem: QueueItem | null = null;
  const queue: QueueItem[] = [];

  function ensureCtx(): AudioContext | null {
    try {
      if (!ctx) {
        if (deps.createContext) return deps.createContext();
        const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!AC) return null;
        ctx = new AC() as AudioContext;
      }
      return ctx;
    } catch (e) { return null; }
  }

  /** 中断当前播放（保留待播队列，供手动播放前的清队单独处理） */
  function stopCurrent(): void {
    const oldKey = playingKey;
    if (source) {
      try { source.onended = null; source.stop(); } catch (e) { /* 已停止 */ }
    }
    source = null;
    playingKey = null;
    const fin = finishActive; finishActive = null;
    if (oldKey) deps.onSpeakingChange(oldKey, false);
    fin?.();   // 唤醒等待该条结束的队列循环
  }

  function releaseResumeWait(): void {
    const r = resumeWait;
    resumeWait = null;
    r?.();
  }

  function pause(): void {
    if (paused) return;
    paused = true;
    if (playingKey && activeItem) interruptedItem = activeItem;
    stopCurrent();   // 只停当前音源；drain 回到循环开头遇到 paused 会等待，不继续播队列
  }

  function resume(): void {
    if (!paused) return;
    paused = false;
    if (interruptedItem) { queue.unshift(interruptedItem); interruptedItem = null; }
    releaseResumeWait();
    if (!draining) void drain();
  }

  function stop(): void {
    queue.length = 0;
    interruptedItem = null;
    paused = false;
    releaseResumeWait();
    stopCurrent();
  }

  async function startOne(item: QueueItem): Promise<void> {
    const ac = ensureCtx();
    if (!ac) { deps.toast('当前浏览器不支持语音播放', 'warn', 2.2); return; }
    try { await ac.resume(); } catch (e) { /* 被自动播放策略拦截 */ }
    if (ac.state !== 'running') {
      deps.onSpeakingChange(item.key, false);
      deps.toast('点击语音消息或弹幕喇叭即可播放', 'info', 2.2);
      return;
    }
    try {
      const bytes = base64UrlToBytes(item.m.voiceData!);
      const samples = adpcmToFloat32(bytes);
      const buf = ac.createBuffer(1, Math.max(1, samples.length), VOICE_SAMPLE_RATE);
      buf.copyToChannel(samples as unknown as Float32Array<ArrayBuffer>, 0);
      const src = ac.createBufferSource();
      src.buffer = buf;
      const gain = ac.createGain();
      gain.gain.value = deps.getVoiceVolume();
      src.connect(gain);
      gain.connect(ac.destination);
      source = src;
      playingKey = item.key;
      deps.onSpeakingChange(item.key, true);
      await new Promise<void>((resolve) => {
        finishActive = resolve;
        src.onended = () => {
          if (playingKey === item.key) {
            source = null;
            playingKey = null;
            deps.onSpeakingChange(item.key, false);
          }
          if (finishActive === resolve) finishActive = null;
          resolve();
        };
        src.start();
      });
    } catch (e) {
      stopCurrent();
      deps.toast('语音播放失败', 'warn', 2.2);
    }
  }

  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        if (paused) await new Promise<void>((r) => { resumeWait = r; });
        const item = queue.shift()!;
        activeItem = item;
        await startOne(item);
        activeItem = null;
      }
    } finally {
      draining = false;
    }
  }

  async function play(m: VoiceMessageRef, mode: VoicePlayMode = 'auto'): Promise<void> {
    if (!m.voiceData) { deps.toast('该语音已过期（仅保留记录）', 'warn', 2.2); return; }
    const key = deps.keyOf(m);
    if (mode === 'manual') {
      paused = false;         // 手动播放最高优先级：解除录音暂停态
      releaseResumeWait();
      queue.length = 0;       // 清空待播实时队列，播完不再蹦出旧语音
      interruptedItem = null;
      stopCurrent();          // 中断正在播放的实时语音
      return startOne({ m, key });
    }
    if (playingKey === key || queue.some(q => q.key === key)) return;  // 同条去重
    queue.push({ m, key });
    if (!playingKey && !draining) void drain();
  }

  function unlock(): void {
    const ac = ensureCtx();
    if (ac && ac.state === 'suspended') { try { void ac.resume(); } catch (e) { /* 忽略 */ } }
  }

  return { play, pause, resume, stop, unlock };
}
