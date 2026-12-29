/* ==========================================================================
 * qin-chess-3d · src/audio/core/audioBus.ts
 * 秦风 · 音频公共总线与音量单一真源（A5）
 *
 * 职责：AudioContext、全部分组总线节点、共享缓冲、持久化设置与音量契约、
 *       AUDIO_INTERNALS 只读视图、以及 sfx 事件播放器的依赖倒置注册点。
 *
 * 依赖方向：data ← core ← {sfx, ambience}；本模块不 import sfx / ambience，
 *           故 ambience 可直连本真源而无需反向依赖 sfx。
 * ========================================================================== */

import { clamp } from '../../shared/math.ts';
import { STORAGE_KEYS } from '../../shared/storageKeys.ts';
import { FACTION_SHIFT, LEVEL, WET } from '../data/recipes.ts';

const LS_KEY = STORAGE_KEYS.audio;
export const HEADROOM = 0.9;
export const FLOOR = 0.0001;
/** 棋子音效相对背景音效的最小倍数契约（用户硬性要求：棋子音效应比背景高 1.2×） */
export const SFX_AMBIENT_MIN_RATIO = 1.2;

/* --- 音频上下文 --- */
export let ctx: any = null;
export let ready = false;
export let hasPanner = false;
export let hasPanner3D = false;
export let activeNodeCount = 0;

/* --- 3D 定位状态（C2：松耦合，坐标由调用方传入，不 import render） --- */
export let sourceWorldPos: { x: number, y: number, z: number } | null = null;

/* --- 总线节点 --- */
export let hitBus: any = null;
export let sfxBus: any = null;
export let sfxDuck: any = null;
export let hitLP: any = null;
export let idleBus: any = null;
export let idleDuck: any = null;
export let ambientBus: any = null;
export let ambLimit: any = null;
export let ambDuck: any = null;
export let masterGain: any = null;
export let compressor: any = null;
export let dryBus: any = null;
export let wetBus: any = null;
export let convolver: any = null;

/* --- 共享资源 --- */
export let noiseBuf: any = null;
export let irBuf: any = null;

/* --- 降级 --- */
export let degradation = 'full';    // 'full' | 'lean' | 'off'

/* --- 持久化设置（音量单一真源） --- */
export const settings = {
  enabled: true,
  volume: 0.8,        // 主音量（masterGain）
  ambient: true,
  ambientVol: 0.34,   // 背景音量系数（缩放 ambientBus，红线 ≤0.50 等效）
  sfxVol: 1.0         // 棋子音效系数（缩放 sfxBus，含命中 hitBus）
};

export function loadSettings(): void {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return;
    const o = JSON.parse(raw);
    if (typeof o.enabled === 'boolean') settings.enabled = o.enabled;
    if (typeof o.volume === 'number' && isFinite(o.volume)) settings.volume = clamp(o.volume, 0, 1);
    if (typeof o.ambient === 'boolean') settings.ambient = o.ambient;
    if (typeof o.ambientVol === 'number' && isFinite(o.ambientVol)) settings.ambientVol = clamp(o.ambientVol, 0, 1);
    if (typeof o.sfxVol === 'number' && isFinite(o.sfxVol)) settings.sfxVol = clamp(o.sfxVol, 0, 1);
  } catch (e) { /* 静默降级 */ }
}

export function saveSettings(): void {
  try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch (e) { /* 忽略 */ }
}

export const t0 = () => ctx.currentTime + 0.002;

/** 由 sfx/engine.ts 的 buildGraph() / init() 回写单一真源（避免 ESM 只读绑定） */
export function applyGraphState(patch: {
  ctx?: any; ready?: boolean; hasPanner?: boolean; hasPanner3D?: boolean;
  sourceWorldPos?: { x: number, y: number, z: number } | null;
  hitBus?: any; sfxBus?: any; sfxDuck?: any; hitLP?: any;
  idleBus?: any; idleDuck?: any; ambientBus?: any; ambLimit?: any; ambDuck?: any;
  masterGain?: any; compressor?: any; dryBus?: any; wetBus?: any; convolver?: any;
  noiseBuf?: any; irBuf?: any; degradation?: string;
}): void {
  if ('ctx' in patch) ctx = patch.ctx;
  if ('ready' in patch) ready = patch.ready!;
  if ('hasPanner' in patch) hasPanner = patch.hasPanner!;
  if ('hasPanner3D' in patch) hasPanner3D = patch.hasPanner3D!;
  if ('sourceWorldPos' in patch) sourceWorldPos = patch.sourceWorldPos!;
  if ('hitBus' in patch) hitBus = patch.hitBus;
  if ('sfxBus' in patch) sfxBus = patch.sfxBus;
  if ('sfxDuck' in patch) sfxDuck = patch.sfxDuck;
  if ('hitLP' in patch) hitLP = patch.hitLP;
  if ('idleBus' in patch) idleBus = patch.idleBus;
  if ('idleDuck' in patch) idleDuck = patch.idleDuck;
  if ('ambientBus' in patch) ambientBus = patch.ambientBus;
  if ('ambLimit' in patch) ambLimit = patch.ambLimit;
  if ('ambDuck' in patch) ambDuck = patch.ambDuck;
  if ('masterGain' in patch) masterGain = patch.masterGain;
  if ('compressor' in patch) compressor = patch.compressor;
  if ('dryBus' in patch) dryBus = patch.dryBus;
  if ('wetBus' in patch) wetBus = patch.wetBus;
  if ('convolver' in patch) convolver = patch.convolver;
  if ('noiseBuf' in patch) noiseBuf = patch.noiseBuf;
  if ('irBuf' in patch) irBuf = patch.irBuf;
  if ('degradation' in patch) degradation = patch.degradation!;
}

/** 设置 PannerNode 位置（兼容 positionX AudioParam 与旧 setPosition 两代 API） */
export function setPannerPosition(p: any, pos: { x: number, y: number, z: number }): void {
  if (!ctx || !pos) return;
  const t = ctx.currentTime;
  try {
    if (p.positionX && typeof p.positionX.setValueAtTime === 'function') {
      p.positionX.setValueAtTime(pos.x, t);
      p.positionY.setValueAtTime(pos.y, t);
      p.positionZ.setValueAtTime(pos.z, t);
    } else if (typeof p.setPosition === 'function') {
      p.setPosition(pos.x, pos.y, pos.z);
    }
  } catch (e) {
    console.warn('[AUDIO:sfx] setPannerPosition 位置设置失败（降级为非空间化发声）', e);
  }
}

/** 更新 AudioListener 位置与朝向（由 main.js 每帧传相机 world pos；Safari 回退无操作） */
export function setListener(position: { x: number, y: number, z: number },
                            forward?: { x: number, y: number, z: number },
                            up?: { x: number, y: number, z: number }): void {
  if (!ctx || !hasPanner3D) return;
  const l = ctx.listener;
  if (!l) return;
  const t = ctx.currentTime;
  try {
    if (l.positionX && typeof l.positionX.setValueAtTime === 'function') {
      l.positionX.setValueAtTime(position.x, t);
      l.positionY.setValueAtTime(position.y, t);
      l.positionZ.setValueAtTime(position.z, t);
      if (forward && l.forwardX && typeof l.forwardX.setValueAtTime === 'function') {
        l.forwardX.setValueAtTime(forward.x, t);
        l.forwardY.setValueAtTime(forward.y, t);
        l.forwardZ.setValueAtTime(forward.z, t);
      }
      if (up && l.upX && typeof l.upX.setValueAtTime === 'function') {
        l.upX.setValueAtTime(up.x, t);
        l.upY.setValueAtTime(up.y, t);
        l.upZ.setValueAtTime(up.z, t);
      }
    } else if (typeof l.setPosition === 'function') {
      l.setPosition(position.x, position.y, position.z);
      if (forward && up && typeof l.setOrientation === 'function') {
        l.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z);
      }
    }
  } catch (e) {
    console.warn('[AUDIO:sfx] setListener 监听者设置失败（降级为非空间化发声）', e);
  }
}

/** 更新棋子世界坐标通道（吃子/走子前调用；后续 makeBus 自动走 PannerNode） */
export function updateSourceWorldPos(pos: { x: number, y: number, z: number }): void {
  if (pos) sourceWorldPos = pos;
}

/* --- 音量单一真源（SFX 与 AmbienceSystem 共用同一口径） --- */

export function getAmbientVolume(): number {
  return settings.ambientVol;
}

export function getSFXVolume(): number {
  return settings.sfxVol;
}

/**
 * 背景音量系数（独立于主音量）：缩放整条 ambientBus。
 * 红线：等效绝对增益 ≤ 0.50（背景绝不高于棋子音效）。
 * @param {number} v 0..1，相对默认基准(0.34)的比例（保存为 ambientVol）
 */
export function setAmbientVolume(v: number): number {
  const n = clamp(typeof v === 'number' && isFinite(v) ? v : settings.ambientVol, 0, 1);
  settings.ambientVol = n;
  saveSettings();
  if (ambientBus && ctx) {
    const t = ctx.currentTime;
    ambientBus.gain.cancelScheduledValues(t);
    ambientBus.gain.setValueAtTime(ambientBus.gain.value, t);
    // 背景绝对上限 = 棋子总线实际增益 / 1.2 契约（同时不超过独立红线 0.50）。
    // 无论滑块如何调，背景始终 ≤ 棋子÷1.2，即棋子 ≥ 背景×1.2。
    const sfxActual = sfxBus ? sfxBus.gain.value : 1.0;
    const ceiling = Math.min(0.32 * (n / 0.34), 0.50, sfxActual / SFX_AMBIENT_MIN_RATIO);
    ambientBus.gain.linearRampToValueAtTime(ceiling, t + 0.3);
  }
  return n;
}

/**
 * 棋子音效系数（独立于主音量）：缩放整条 sfxBus（含命中 hitBus、移动/待机/进攻采样）。
 * @param {number} v 0..1，相对默认(1.0)的比例（保存为 sfxVol）
 */
export function setSFXVolume(v: number): number {
  const n = clamp(typeof v === 'number' && isFinite(v) ? v : settings.sfxVol, 0, 1);
  settings.sfxVol = n;
  saveSettings();
  if (sfxBus && ctx) {
    const t = ctx.currentTime;
    sfxBus.gain.cancelScheduledValues(t);
    sfxBus.gain.setValueAtTime(sfxBus.gain.value, t);
    sfxBus.gain.linearRampToValueAtTime(n, t + 0.1);
  }
  // 棋子调高后，背景仍须满足 ≤ 棋子÷1.2；若背景已越线立即回收。
  if (ambientBus && ctx) {
    const t = ctx.currentTime;
    const ceiling = n / SFX_AMBIENT_MIN_RATIO;
    if (ambientBus.gain.value > ceiling) {
      ambientBus.gain.cancelScheduledValues(t);
      ambientBus.gain.setValueAtTime(ambientBus.gain.value, t);
      ambientBus.gain.linearRampToValueAtTime(ceiling, t + 0.3);
    }
  }
  return n;
}

/* --- 供 ambience 与 main 读取的只读内部视图（原 SFX._internals 零行为等价） --- */

export const AUDIO_INTERNALS = {
  get ctx() { return ctx; },
  get ready() { return ready; },
  get ambientBus() { return ambientBus; },
  get ambDuck() { return ambDuck; },
  get masterGain() { return masterGain; },
  get dryBus() { return dryBus; },
  get convolver() { return convolver; },
  get noiseBuf() { return noiseBuf; },
  get WET() { return WET; },
  get LEVEL() { return LEVEL; },
  get degradation() { return degradation; },
  get settings() { return settings; },
  get t0() { return t0(); },
  get FLOOR() { return FLOOR; },
  get FACTION_SHIFT() { return FACTION_SHIFT; },

  /* C2：3D 定位通道（松耦合 —— 坐标由调用方传入，不 import render 内容） */
  get hasPanner3D() { return hasPanner3D; },
  setListener,
  updateSourceWorldPos
};

/* --- 依赖倒置：ambience 不 import sfx；播放单点事件由 sfx 引擎注册 --- */
let sfxEventPlayer: ((name: string) => boolean) | null = null;

export function registerSfxEventPlayer(fn: (name: string) => boolean): void {
  sfxEventPlayer = fn;
}

/** 等价 SFX.play(name)（opts 为空对象）；未注册时安全返回 false */
export function playSfxEvent(name: string): boolean {
  return sfxEventPlayer ? sfxEventPlayer(name) : false;
}

// 模块加载时读取持久化设置（与原 sfx.ts 模块尾 loadSettings() 等价）
loadSettings();
