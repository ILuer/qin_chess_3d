/**
 * settings.ts —— 非音频本地设置的单一真源（纯逻辑 / node 可跑）
 *
 * 边界：
 *  - 只管非音频设置；音频五件套仍归 audio/sfx.ts 自己的独立 LS_KEY，本模块不碰。
 *  - 不 import Three.js、不碰 DOM；localStorage 经 safeStorage() 适配，node 下可注入假 storage。
 *  - 与对局存档解耦：aiEnabled / difficulty 的启动真源是本模块；save.ts 的 Schema v1 字段
 *    仅为兼容观战快照 / 网络层保留，读档不再以存档为真源。
 *  - localStorage 不可用（隐私模式 / 被禁 / 抛错）时静默降级为内存态，游戏照常运行。
 *
 * 迁移约定（migrateLegacyAiConfig）：
 *  - settings 里已有 aiEnabled/difficulty 两个键 → 一律不覆盖（用户显式设置优先）。
 *  - settings 无键而旧对局存档有 → 一次性回填并写回 settings；非法值仍回默认。
 */

/** 独立 storage key，与音频 LS_KEY / 对局存档 SAVE_KEY 三者互不干扰 */
import { STORAGE_KEYS } from './storageKeys.ts';

export const SETTINGS_KEY = STORAGE_KEYS.settings;
export const SETTINGS_VERSION = 1;

/** 复盘自动播放间隔合法值（ms）；与 index.html #rv-interval 的三个选项严格一致 */
export const REVIEW_INTERVALS = [500, 1000, 2000] as const;
/** 昵称长度上限，与 index.html #net-nickname maxlength=24 对齐 */
export const NICKNAME_MAX_LEN = 24;

/** 全部非音频本地设置字段 */
export interface LocalSettings {
  aiEnabled: boolean;
  difficulty: number;      // 1..4（4 = 大师，仅 worker 模式）
  nickname: string;        // 纯文本，最长 24
  flipView: boolean;       // true = 黑方视角（sceneSys.viewSide === BLACK）
  topView: boolean;        // true = 俯视
  followCam: boolean;      // true = 跟随相机启用（followCam.enabled）
  reviewInterval: number;  // 复盘自动播放间隔 ms
  voiceVol: number;        // 语音消息播放音量 0..1
  danmakuSpeed: number;    // 弹幕飞行速度倍率 0.5..2（越大越快）
}

/** 默认值与当前运行时默认值一致：人机开 / 难度2 / 红方斜视 / 跟随开 / 1s / 语音0.8 / 弹幕1× */
export const DEFAULT_SETTINGS: LocalSettings = {
  aiEnabled: true,
  difficulty: 2,
  nickname: '',
  flipView: false,
  topView: false,
  followCam: true,
  reviewInterval: 1000,
  voiceVol: 0.8,
  danmakuSpeed: 1
};

/** 模块内缓存：一次加载后供 getSettings() 同步读取，写操作同步更新 */
let cached: LocalSettings | null = null;

/** 取 localStorage；不可用返回 null（沿用 save.ts safeStorage 策略） */
function safeStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch (e) {
    return null;
  }
}

/** 读原始 JSON；任何异常（不可用 / 坏 JSON）都返回 null */
function readRaw(storage: Storage | null): Record<string, unknown> | null {
  try {
    if (!storage) return null;
    const raw = storage.getItem(SETTINGS_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    return o && typeof o === 'object' ? o as Record<string, unknown> : null;
  } catch (e) {
    return null;
  }
}

/** 写盘；不可用 / 抛错静默失败（返回 false，不阻断游戏） */
function writeRaw(value: LocalSettings, storage: Storage | null): boolean {
  try {
    if (!storage) return false;
    storage.setItem(SETTINGS_KEY, JSON.stringify({ v: SETTINGS_VERSION, ...value }));
    return true;
  } catch (e) {
    return false;
  }
}

function validDifficulty(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 4;
}

function validInterval(v: unknown): boolean {
  return typeof v === 'number' && REVIEW_INTERVALS.some(ms => ms === v);
}

function validUnit(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

function validDanmakuSpeed(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0.5 && v <= 2;
}

/** 字段逐个校验归一化；非法值逐字段回默认，绝不整体丢弃 */
export function normalizeSettings(raw: unknown): LocalSettings {
  const r = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  return {
    aiEnabled: typeof r.aiEnabled === 'boolean' ? r.aiEnabled : DEFAULT_SETTINGS.aiEnabled,
    difficulty: validDifficulty(r.difficulty) ? r.difficulty as number : DEFAULT_SETTINGS.difficulty,
    nickname: typeof r.nickname === 'string' ? r.nickname.slice(0, NICKNAME_MAX_LEN) : DEFAULT_SETTINGS.nickname,
    flipView: typeof r.flipView === 'boolean' ? r.flipView : DEFAULT_SETTINGS.flipView,
    topView: typeof r.topView === 'boolean' ? r.topView : DEFAULT_SETTINGS.topView,
    followCam: typeof r.followCam === 'boolean' ? r.followCam : DEFAULT_SETTINGS.followCam,
    reviewInterval: validInterval(r.reviewInterval) ? r.reviewInterval as number : DEFAULT_SETTINGS.reviewInterval,
    voiceVol: validUnit(r.voiceVol) ? r.voiceVol as number : DEFAULT_SETTINGS.voiceVol,
    danmakuSpeed: validDanmakuSpeed(r.danmakuSpeed) ? r.danmakuSpeed as number : DEFAULT_SETTINGS.danmakuSpeed
  };
}

/** 读盘并刷新缓存；无档 / 坏档 / 不可用一律返回默认设置 */
export function loadSettings(storage: Storage | null = safeStorage()): LocalSettings {
  cached = normalizeSettings(readRaw(storage));
  return cached;
}

/** 同步读取（首次自动 load）；写盘后返回的始终是同一份缓存对象内容 */
export function getSettings(): LocalSettings {
  if (!cached) cached = loadSettings();
  return cached;
}

/**
 * 局部更新并写盘（merge + 归一化）；localStorage 不可用时只更新内存态。
 * @param patch 仅传需要改的字段，未传字段保持当前值
 */
export function saveSettings(patch: Partial<LocalSettings>, storage: Storage | null = safeStorage()): LocalSettings {
  const base = cached || loadSettings(storage);
  const next = normalizeSettings({ ...base, ...patch });
  cached = next;
  writeRaw(next, storage);
  return next;
}

/** settings 里是否已显式存过 aiEnabled / difficulty 两个键（迁移判据） */
function hasStoredAiKeys(raw: Record<string, unknown> | null): boolean {
  if (!raw || Number(raw.v) !== SETTINGS_VERSION) return false;
  return Object.prototype.hasOwnProperty.call(raw, 'aiEnabled')
    && Object.prototype.hasOwnProperty.call(raw, 'difficulty');
}

/**
 * 老用户迁移：settings 无 aiEnabled/difficulty 而旧对局存档有 → 回填一次并写回。
 * settings 已有键时**不覆盖**（负样本判据）；legacy 非法值回默认，不写坏值。
 * @param legacy 旧存档对象（SaveData 的子集即可：aiEnabled / difficulty）
 */
export function migrateLegacyAiConfig(
  legacy: { aiEnabled?: unknown, difficulty?: unknown } | null | undefined,
  storage: Storage | null = safeStorage()
): LocalSettings {
  const raw = readRaw(storage);
  const current = normalizeSettings(raw);
  cached = current;
  if (hasStoredAiKeys(raw) || !legacy) return current;

  const patch: Partial<LocalSettings> = {};
  if (typeof legacy.aiEnabled === 'boolean') patch.aiEnabled = legacy.aiEnabled;
  if (validDifficulty(legacy.difficulty)) patch.difficulty = legacy.difficulty as number;
  if (!Object.keys(patch).length) return current;   // legacy 两字段都非法：不制造无谓写盘

  cached = normalizeSettings({ ...current, ...patch });
  writeRaw(cached, storage);
  return cached;
}

/** QA / 调试：仅清空内存缓存，不动 disk（重新 getSettings 会重读） */
export function resetSettingsCache(): void { cached = null; }

export default {
  SETTINGS_KEY, SETTINGS_VERSION, DEFAULT_SETTINGS,
  normalizeSettings, loadSettings, getSettings, saveSettings, migrateLegacyAiConfig, resetSettingsCache
};
