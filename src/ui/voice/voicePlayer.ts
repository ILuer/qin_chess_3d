/**
 * voicePlayer.ts —— 语音消息播放（零 HUD / 零玩法依赖，IM 主程可直接复用）
 *
 * WebAudio 直接按 μ-law 解码样本播放，无需 media-src/CSP 放行；音量由设置真源
 * voiceVol 经 GainNode 控制。播放状态通过 onSpeakingChange 回调外抛，不反向依赖弹幕视图。
 */
import { base64UrlToBytes } from '../../net/bin.ts';
import { adpcmToFloat32 } from '../../im/voiceClip.ts';
import { VOICE_SAMPLE_RATE } from '../../core/voiceLimits.ts';

export interface VoiceMessageRef {
  uidShort?: string;
  seq?: number;
  voiceData?: string;
}

export interface VoicePlayerDeps {
  toast(msg: string, type?: string, life?: number): void;
  keyOf(m: VoiceMessageRef): string;
  onSpeakingChange(key: string, on: boolean): void;
  getVoiceVolume(): number;
  /** 可选注入，便于 L1 门禁用假 AudioContext 验证 GainNode 接线 */
  createContext?(): AudioContext | null;
}

export interface VoicePlayer {
  play(m: VoiceMessageRef): Promise<void>;
  stop(): void;
  /** 用户手势内解锁 AudioContext（避免自动播放策略静默拦掉语音） */
  unlock(): void;
}

export function createVoicePlayer(deps: VoicePlayerDeps): VoicePlayer {
  let ctx: AudioContext | null = null;
  let source: AudioBufferSourceNode | null = null;
  let playingKey: string | null = null;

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

  function stop(): void {
    const oldKey = playingKey;
    if (source) {
      try { source.onended = null; source.stop(); } catch (e) { /* 已停止 */ }
    }
    source = null;
    playingKey = null;
    if (oldKey) deps.onSpeakingChange(oldKey, false);
  }

  async function play(m: VoiceMessageRef): Promise<void> {
    if (!m.voiceData) { deps.toast('该语音已过期（仅保留记录）', 'warn', 2.2); return; }
    const ac = ensureCtx();
    if (!ac) { deps.toast('当前浏览器不支持语音播放', 'warn', 2.2); return; }
    const key = deps.keyOf(m);
    stop();
    try { await ac.resume(); } catch (e) { /* 被自动播放策略拦截 */ }
    if (ac.state !== 'running') {
      deps.onSpeakingChange(key, false);
      deps.toast('点击语音消息或弹幕喇叭即可播放', 'info', 2.2);
      return;
    }
    try {
      const bytes = base64UrlToBytes(m.voiceData);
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
      playingKey = key;
      src.onended = () => {
        if (playingKey === key) {
          source = null;
          playingKey = null;
          deps.onSpeakingChange(key, false);
        }
      };
      deps.onSpeakingChange(key, true);
      src.start();
    } catch (e) {
      source = null;
      playingKey = null;
      deps.onSpeakingChange(key, false);
      deps.toast('语音播放失败', 'warn', 2.2);
    }
  }

  function unlock(): void {
    const ac = ensureCtx();
    if (ac && ac.state === 'suspended') { try { void ac.resume(); } catch (e) { /* 忽略 */ } }
  }

  return { play, stop, unlock };
}
