/**
 * storageKeys.ts —— localStorage 键单一真源（纯数据 / 零 src 依赖 / 零 DOM）
 *
 * T-53 / A-06：把散落在 audio/core/im/net/ui/entry 的 localStorage 键集中登记为一处，
 * 所有业务代码必须通过 STORAGE_KEYS.* 读取，禁止再写裸字面量。
 *
 * 边界与纪律：
 *  - 🔴 键名即用户本地数据地址（存档 / 身份保险箱 / 信誉信任表 / 聊天历史），
 *    任何一字漂移都会导致用户数据丢失，严禁改名、复用或重编号。
 *  - 仅登记 localStorage 业务键：不含 sessionStorage 键（flipRuntime 哈希链种子）、
 *    不含可用性探针临时键（__qin_im_probe__）、不含动态分片后缀（chat 的 :uidShort）、
 *    不含 WebRTC 通道标签 / HKDF 域分离常量 / MQTT clientIdPrefix。
 *  - 置于 shared 纯逻辑层，使自洽的 audio 层（仅可依赖 audio+shared）也能直连真源；
 *    core/storageKeys.ts 从本模块再导出并补充键名校验函数。
 */
export const STORAGE_KEYS = Object.freeze({
  /** 音频五件套设置 · src/audio/sfx.ts */
  audio: 'qin-chess-audio',
  /** M4 单机对局存档 · src/core/save.ts */
  save: 'qin-chess-save-v1',
  /** 非音频本地设置 · src/core/settings.ts */
  settings: 'qin-chess-settings-v1',
  /** 身份保险箱密文 · src/im/identityVault.ts */
  vault: 'qin-identity-vault-v1',
  /** SAS 首次确认后的可信 uid 表 · src/main.ts */
  trustedUids: 'qin-chat-trusted-v1',
  /** 加密聊天历史（可按 :uidShort 分片）· src/net/chat.ts */
  chatHistory: 'qin-chat-history-v1',
  /** 弹幕开关 · src/ui/hud.ts */
  danmakuOn: 'qin-danmaku-on',
  /** IM 气泡位置 · src/ui/hud.ts */
  imBubblePos: 'qin-im-bubble-pos'
} as const);

export type StorageKeyName = keyof typeof STORAGE_KEYS;
export type StorageKeyValue = typeof STORAGE_KEYS[StorageKeyName];

/** 冻结的有序键名表，供遍历与校验使用 */
export const STORAGE_KEY_VALUES: readonly StorageKeyValue[] = Object.freeze(
  Object.values(STORAGE_KEYS)
);
