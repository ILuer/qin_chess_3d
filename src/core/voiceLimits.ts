/**
 * voiceLimits.ts —— 语音消息采样率与时长/字节上限（core 层纯常量，零 import）
 *
 * 单一真源：net / ui / im 各层均从这里读取，避免 net→root / ui→root 反向边。
 * IMA ADPCM 编解码纯逻辑见 src/im/voiceClip.ts（对外原样 re-export 这三个常量）。
 */

/**
 * 16kHz 宽带语音 + 4-bit IMA ADPCM：
 * 16000 × 15s × 0.5 byte = 120000 B，与旧 8kHz μ-law 同帧预算，
 * 但 Nyquist 从 4kHz 提到 8kHz（风扇高频不再混叠进人声带），动态范围大幅提升。
 */
export const VOICE_SAMPLE_RATE = 16000;
export const VOICE_MAX_MS = 15000;
export const VOICE_MAX_BYTES = (VOICE_SAMPLE_RATE * VOICE_MAX_MS) / 1000 / 2; // 120000
