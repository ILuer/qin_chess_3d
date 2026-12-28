/**
 * voiceLimits.ts —— 语音消息采样率与时长/字节上限（core 层纯常量，零 import）
 *
 * 单一真源：net / ui / im 各层均从这里读取，避免 net→root / ui→root 反向边。
 * μ-law 编解码纯逻辑见 src/im/voiceClip.ts（对外原样 re-export 这三个常量）。
 */

export const VOICE_SAMPLE_RATE = 8000;
export const VOICE_MAX_MS = 15000;
export const VOICE_MAX_BYTES = (VOICE_SAMPLE_RATE * VOICE_MAX_MS) / 1000; // 120000
