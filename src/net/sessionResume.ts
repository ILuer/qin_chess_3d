/**
 * sessionResume.ts —— 页面刷新后的房间会话恢复（纯逻辑，零 DOM / 零 three；S5 sec v3 改造）
 *
 * 为什么需要：enterFromRoomLink 入房后会 history.replaceState 清掉 URL #qin=...
 * （避免刷新重复入房），而 netReconnect 全依赖内存态，刷新即全丢。本模块把房间
 * 会话坐标持久化到 sessionStorage（刷新保留、关闭标签自动清除），启动时自动恢复。
 *
 * 安全边界（v2 升级）：
 *   - sessionStorage 只存坐标（rid/g/role/sig/mode/nick/savedAt），**不再存 sec 明文**；
 *   - sec 由 net/signalVault.ts 用不可导出 CryptoKey 包裹后存 IndexedDB，刷新时解密还原；
 *   - 旧 v1 记录含明文 sec → 不读取、直接丢弃（由 main 启动时清掉 legacy key，用户重新扫码）。
 *
 * 恢复 host 身份时保留 role='host'，不经过 planRoomLinkEntry 的 host→guest 派生：
 * 房主刷新后以原 rid/sec 重新订阅 topic 并发出 offer，guest 在 shouldHandleAutoFrame
 * 的 disconnected 态自动接受，房间无需迁移、房客无需重新扫码（sec 从保险箱取回）。
 */
import { normalizeRoomLink, ROOM_LINK_VERSION, type RoomLink, type RoomLinkRole } from './roomLink.ts';
import type { GameModeId } from '../core/defaultMode.ts';

export const RESUME_STORAGE_KEY = 'qin-chess-session-resume-v2';
/** 旧版（含 sec 明文）恢复键：启动时清除，不再读取 */
export const LEGACY_RESUME_STORAGE_KEY = 'qin-chess-session-resume-v1';
export const RESUME_MAX_AGE_MS = 30 * 60 * 1000;   // 30 分钟未活动即过期，避免陈旧房间误恢复

export interface ResumeRecord {
  v: 2;
  rid: string;
  g: number;
  role: RoomLinkRole;            // 本机实际角色（host 刷新后仍为 host）
  sig?: string;
  mode?: GameModeId;
  nick?: string;
  savedAt: number;
}

export type ResumePlan =
  | { kind: 'none' }
  | { kind: 'expired' }
  | { kind: 'resume'; role: RoomLinkRole; record: ResumeRecord };

function isRole(v: unknown): v is RoomLinkRole {
  return v === 'host' || v === 'guest' || v === 'spectator';
}

/** 严格校验持久化记录；坏数据/旧 v1（含明文 sec）/夹带 sec 字段一律拒绝 */
export function normalizeResumeRecord(raw: unknown): ResumeRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 2) return null;
  if ('sec' in r) return null;  // v2 记录绝不允许携带明文 sec
  if (typeof r.rid !== 'string' || !/^[0-9a-f]{32}$/.test(r.rid)) return null;
  if (!Number.isInteger(r.g) || (r.g as number) < 1) return null;
  if (!isRole(r.role)) return null;
  if (typeof r.savedAt !== 'number' || !Number.isFinite(r.savedAt) || r.savedAt <= 0) return null;
  if (r.sig !== undefined && (typeof r.sig !== 'string' || !/^wss:\/\//.test(r.sig))) return null;
  if (r.mode !== undefined && typeof r.mode !== 'string') return null;
  if (r.nick !== undefined && typeof r.nick !== 'string') return null;
  return {
    v: 2, rid: r.rid, g: r.g as number, role: r.role, savedAt: r.savedAt,
    ...(r.sig !== undefined ? { sig: r.sig as string } : {}),
    ...(r.mode !== undefined ? { mode: r.mode as GameModeId } : {}),
    ...(r.nick !== undefined ? { nick: r.nick as string } : {})
  };
}

/**
 * 从记录 + 保险箱取回的 sec 恢复 RoomLink：role 保留本机实际角色，供 enterFromRoomLink 覆写。
 * sec 缺失/格式非法 → null（不回退任何明文来源）。
 */
export function resumeRecordToLink(rec: ResumeRecord, sec: string | null | undefined): RoomLink | null {
  if (typeof sec !== 'string' || !sec) return null;
  return normalizeRoomLink({
    v: ROOM_LINK_VERSION, rid: rec.rid, sec, g: rec.g, role: rec.role,
    ...(rec.sig !== undefined ? { sig: rec.sig } : {}),
    ...(rec.mode !== undefined ? { mode: rec.mode } : {}),
    ...(rec.nick !== undefined ? { nick: rec.nick } : {})
  });
}

/** 恢复决策纯策略：过期记录必须丢弃；有效记录产出本机角色 + 记录（sec 需调用方从保险箱异步取回） */
export function planResumeEntry(
  raw: unknown,
  now: number,
  maxAgeMs: number = RESUME_MAX_AGE_MS
): ResumePlan {
  const rec = normalizeResumeRecord(raw);
  if (!rec) return { kind: 'none' };
  if (now - rec.savedAt > maxAgeMs || now < rec.savedAt - 60000) return { kind: 'expired' };
  return { kind: 'resume', role: rec.role, record: rec };
}

/** 构造持久化记录（仅由入房成功后调用；不含 sec） */
export function createResumeRecord(input: {
  rid: string; g: number; role: RoomLinkRole;
  sig?: string | null; mode?: GameModeId; nick?: string; now: number;
}): ResumeRecord {
  return {
    v: 2, rid: input.rid, g: input.g, role: input.role, savedAt: input.now,
    ...(input.sig ? { sig: input.sig } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.nick ? { nick: input.nick } : {})
  };
}
