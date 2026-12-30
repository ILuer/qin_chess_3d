/**
 * voiceUiPolicy.ts —— 语音 UI 的纯策略（G-14 / T-16）
 *
 * 把原本只能读 hud.ts 源码文本锁定的「录音格式协商 / 麦克风错误文案 / 指针捕获」
 * 抽为可导入行为契约；不碰 DOM、不碰 MediaRecorder 全局。
 */

/** 桌面 Chrome/Android → webm/opus；iOS Safari → mp4/AAC；旧 Firefox → ogg */
export const VOICE_RECORDER_MIMES: readonly string[] = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus'
];

export interface VoiceCaptureAudioConstraints {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

/**
 * 麦克风采集约束：AGC / 回声消除 / 浏览器噪声抑制全部显式关闭。
 * 根因：浏览器 WebRTC NS 与 AGC/EC 同属采集端自动增益/抑制链，开启后会在录音中
 * 强制压低人声（L3 回归：第二条语音突然变小）；播放端无任何增益环节。
 * 降噪改由本地频谱减 suppressVoiceNoisePcm 完成：只削低于噪声画像的频谱分量，
 * 对语音分量不做任何强制增益衰减。
 */
export function voiceCaptureConstraints(): { audio: VoiceCaptureAudioConstraints } {
  return { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } };
}

/** 按 name 区分麦克风错误文案（权限拒绝 / 无设备 / 被占用 / 兜底） */
export function micErrorCopy(name: string): string {
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return '麦克风权限被拒绝：请在地址栏站点权限里允许麦克风后重试';
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return '未检测到可用的麦克风设备';
  if (name === 'NotReadableError')
    return '麦克风被其它应用占用，请关闭后重试';
  return '无法使用麦克风：请检查浏览器麦克风权限';
}

/** 指针捕获前置判据：仅当事件带有效 pointerId 时调用 setPointerCapture */
export function shouldCaptureVoicePointer(ev: { pointerId?: number }): boolean {
  return typeof ev.pointerId === 'number' && Number.isFinite(ev.pointerId);
}

/** pointercancel 取消标志（一次性消费，避免取消态泄漏到下一次录音） */
export interface VoiceCancelState { discard: boolean }

export function markVoiceCancel(state: VoiceCancelState): void {
  state.discard = true;
}

export function consumeVoiceDiscard(state: VoiceCancelState): boolean {
  const discard = state.discard;
  state.discard = false;
  return discard;
}

export interface RecorderProbe<T> {
  /** 可选能力探测；抛错视作「无法探测」，直接进入构造尝试 */
  isSupported?: (mime: string) => boolean;
  /** 按候选 mime 构造 recorder；返回 null 或抛错则继续下一候选 */
  create: (mime?: string) => T | null;
}

/** 逐个 isTypeSupported + 实际构造兜底，全部失败再回退默认构造 */
export function negotiateVoiceRecorder<T>(probe: RecorderProbe<T>): T | null {
  for (const mime of VOICE_RECORDER_MIMES) {
    try {
      if (probe.isSupported && !probe.isSupported(mime)) continue;
    } catch (e) { /* 无法探测则直接尝试构造 */ }
    try {
      const rec = probe.create(mime);
      if (rec) return rec;
    } catch (e) { /* 继续下一候选 */ }
  }
  try { return probe.create(); } catch (e) { return null; }
}
