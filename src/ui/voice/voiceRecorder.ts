/**
 * voiceRecorder.ts —— 按住说话录音 → 16kHz 4-bit ADPCM（零 HUD / 零玩法依赖，IM 主程可直接复用）
 *
 * 采集约束走 voiceCaptureConstraints() 单一策略（只降噪不降音量），编码前统一电平归一化；
 * 降噪走 shared/denoise 通用端口（DTLN 优先、DSP 兜底），语音消息与未来语音通话同源。
 * DOM/WebAudio 装配集中在此，HUD 只做事件接线与按钮反馈。
 */
import { base64UrlToBytes } from '../../net/bin.ts';
import {
  VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES,
  downmixResampleToInt16, encodeAdpcmPcm16, adpcmToFloat32, normalizeVoiceChannels
} from '../../im/voiceClip.ts';
import type { DenoiseService } from '../../denoise/denoiseService.ts';
import { getSpeechDenoise } from './denoiseRuntime.ts';
import {
  micErrorCopy, voiceCaptureConstraints, negotiateVoiceRecorder,
  markVoiceCancel, consumeVoiceDiscard, type VoiceCancelState
} from '../voiceUiPolicy.ts';

export { VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES, adpcmToFloat32 };

export interface VoiceRecorderDeps {
  toast(msg: string, type?: string, life?: number): void;
  canRecord(): boolean;
  speechBlockReason(): string;
  onSend(bytes: Uint8Array, durMs: number): void;
  onRecordingUI(on: boolean): void;
  /** 可选注入，便于 L1 门禁验证采集约束接线 */
  getMediaDevices?(): any;
  createContext?(): AudioContext | null;
  /** 可选注入通用降噪服务，默认 DTLN→DSP 降级链 */
  denoise?: DenoiseService;
  /** 录音优先级高于语音播放：录音开始暂停、录音结束续播 */
  onRecordStart?(): void;
  onRecordEnd?(): void;
}

export interface VoiceRecorder {
  start(): Promise<void>;
  stop(): void;
  cancel(): void;
}

export function createVoiceRecorder(deps: VoiceRecorderDeps): VoiceRecorder {
  let recorder: any = null;
  let stream: MediaStream | null = null;
  let chunks: Blob[] = [];
  let startAt = 0;
  let recording = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ctx: AudioContext | null = null;
  const cancelState: VoiceCancelState = { discard: false };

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

  function clearTimer(): void {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  async function finish(): Promise<void> {
    deps.onRecordEnd?.();      // 录音结束（无论发送与否）恢复语音消息播放
    const discard = consumeVoiceDiscard(cancelState);
    const collected = chunks; chunks = [];
    const s = stream; stream = null;
    const rec = recorder; recorder = null;
    const elapsed = Math.round(performance.now() - startAt);
    try { s?.getTracks?.().forEach((t: MediaStreamTrack) => t.stop()); } catch (e) { /* 忽略 */ }
    if (discard) return;                 // 手势被系统取消（来电/切后台）：丢弃，不误发
    if (collected.length === 0) return;
    const blob = new Blob(collected, { type: rec?.mimeType || 'audio/webm' });
    if (blob.size < 200 || elapsed < 250) { deps.toast('说话时间太短', 'info', 1.8); return; }
    try {
      const ac = ensureCtx();
      if (!ac) { deps.toast('当前环境不支持语音处理', 'warn', 2.2); return; }
      const ab = await blob.arrayBuffer();
      let audioBuf: AudioBuffer;
      try {
        audioBuf = await new Promise<AudioBuffer>((resolve, reject) => {
          try {
            const p = ac.decodeAudioData(ab, resolve, reject);
            if (p && typeof (p as any).then === 'function') (p as any).then(resolve).catch(reject);
          } catch (e) { reject(e); }
        });
      } catch (e) {
        deps.toast('当前浏览器无法解码录音格式，请改用文字或快捷发言', 'warn', 3.2);
        return;
      }
      const rawCh: Float32Array[] = [];
      for (let c = 0; c < audioBuf.numberOfChannels; c++) rawCh.push(audioBuf.getChannelData(c));
      const svc = deps.denoise ?? getSpeechDenoise();
      if (svc.encodeSpeech) {
        // 整条归一化→抗混叠重采样→DTLN→ADPCM 在 Worker 内执行，主线程零 173ms 长任务，
        // 棋子待机动画不再被音频处理冻结（性能原因，非耦合）
        const { bytes, durMs } = await svc.encodeSpeech(rawCh, audioBuf.sampleRate);
        deps.onSend(bytes, durMs);
        return;
      }
      // 仅注入式测试 mock 的兼容路径
      const ch = normalizeVoiceChannels(rawCh);
      const pcm = downmixResampleToInt16(ch, audioBuf.sampleRate, VOICE_MAX_MS);
      if (!pcm.length) { deps.toast('录音为空，请重试', 'warn', 2.0); return; }
      const { pcm: clean } = await svc.enhance(pcm);
      const adpcm = encodeAdpcmPcm16(clean);
      const durMs = Math.max(1, Math.min(VOICE_MAX_MS, Math.round((pcm.length / VOICE_SAMPLE_RATE) * 1000)));
      deps.onSend(adpcm, durMs);
    } catch (e) {
      deps.toast('语音处理失败，请重试', 'warn', 2.4);
    }
  }

  async function start(): Promise<void> {
    if (recording) return;
    if (!deps.canRecord()) {
      deps.toast(deps.speechBlockReason(), 'warn', 2.2);
      return;
    }
    const md = deps.getMediaDevices ? deps.getMediaDevices() : (navigator.mediaDevices as any);
    if (!md || typeof md.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      deps.toast('当前浏览器不支持语音消息（建议用 Chrome/Edge 或手机浏览器）', 'warn', 2.8);
      return;
    }
    let media: MediaStream;
    try {
      media = await md.getUserMedia(voiceCaptureConstraints() as any);
    } catch (e) {
      const name = String((e as { name?: string })?.name || '');
      deps.toast(micErrorCopy(name), 'warn', 3.2);
      return;
    }
    // 在用户手势内解锁音频上下文
    const ac = ensureCtx();
    try { await ac?.resume(); } catch (e) { /* 忽略 */ }
    const rec = negotiateVoiceRecorder<MediaRecorder>({
      isSupported: (t) => {
        if (typeof (MediaRecorder as any).isTypeSupported === 'function') return (MediaRecorder as any).isTypeSupported(t);
        return true;
      },
      create: (t) => (t ? new MediaRecorder(media, { mimeType: t }) : new MediaRecorder(media))
    });
    if (!rec) {
      try { media.getTracks().forEach(t => t.stop()); } catch (e2) { /* 忽略 */ }
      deps.toast('无法启动录音：当前浏览器不支持可用的录音格式，请改用文字/快捷发言', 'warn', 3.2);
      return;
    }
    stream = media;
    recorder = rec;
    chunks = [];
    startAt = performance.now();
    recording = true;
    rec.ondataavailable = (ev: BlobEvent) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
    rec.onstop = () => { void finish(); };
    try { rec.start(); } catch (e) {
      recording = false;
      try { media.getTracks().forEach(t => t.stop()); } catch (e2) { /* 忽略 */ }
      recorder = null; stream = null;
      deps.toast('无法启动录音', 'warn', 2.2);
      return;
    }
    deps.onRecordingUI(true);
    deps.onRecordStart?.();    // 录音开始：暂停语音消息播放（保留队列与当前条目）
    timer = setTimeout(() => stop(), VOICE_MAX_MS);
  }

  function stop(): void {
    clearTimer();
    if (!recording) return;
    recording = false;
    deps.onRecordingUI(false);
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      else void finish();
    } catch (e) { void finish(); }
  }

  function cancel(): void {
    clearTimer();
    if (!recording) return;
    markVoiceCancel(cancelState);
    recording = false;
    deps.onRecordingUI(false);
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      else void finish();
    } catch (e) { void finish(); }
  }

  return { start, stop, cancel };
}
