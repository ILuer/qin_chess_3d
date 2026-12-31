/**
 * sessionResume.ts —— 页面刷新后的房间会话恢复（纯逻辑，零 DOM / 零 three）
 *
 * 为什么需要：enterFromRoomLink 入房后会 history.replaceState 清掉 URL #qin=...
 * （避免刷新重复入房），而 netReconnect 全依赖内存态，刷新即全丢。本模块把房间
 * 会话坐标持久化到 sessionStorage（刷新保留、关闭标签自动清除），启动时自动恢复。
 *
 * 恢复 host 身份时保留 role='host'，不经过 planRoomLinkEntry 的 host→guest 派生：
 * 房主刷新后以原 rid/sec 重新订阅 topic 并发出 offer，guest 在 shouldHandleAutoFrame
 * 的 disconnected 态自动接受，房间无需迁移、房客无需重新扫码。
 *
 * 安全边界：只存房间临时会话坐标（rid/sec/sig/g/role/mode/nick），绝不含身份私钥/助记词。
 */
import { normalizeRoomLink, type RoomLink, type RoomLinkRole } from './roomLink.ts';
import type { GameModeId } from '../core/defaultMode.ts';

export const RESUME_STORAGE_KEY = 'qin-chess-session-resume-v1';
export const RESUME_MAX_AGE_MS = 30 * 60 * 1000;   // 30 分钟未活动即过期，避免陈旧房间误恢复

export interface ResumeRecord {
  v: 1;
  rid: string;
  sec: string;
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
  | { kind: 'resume'; role: RoomLinkRole; link: RoomLink };

function isRole(v: unknown): v is RoomLinkRole {
  return v === 'host' || v === 'guest' || v === 'spectator';
}

/** 严格校验持久化记录；坏数据返回 null，绝不静默透传 */
export function normalizeResumeRecord(raw: unknown): ResumeRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return null;
  if (typeof r.rid !== 'string' || !/^[0-9a-f]{32}$/.test(r.rid)) return null;
  if (typeof r.sec !== 'string' || r.sec.length < 16) return null;
  if (!Number.isInteger(r.g) || (r.g as number) < 1) return null;
  if (!isRole(r.role)) return null;
  if (typeof r.savedAt !== 'number' || !Number.isFinite(r.savedAt) || r.savedAt <= 0) return null;
  if (r.sig !== undefined && (typeof r.sig !== 'string' || !/^wss:\/\//.test(r.sig))) return null;
  if (r.mode !== undefined && r.mode !== 'xiangqi' && r.mode !== 'flip') return null;
  if (r.nick !== undefined && typeof r.nick !== 'string') return null;
  return {
    v: 1, rid: r.rid, sec: r.sec, g: r.g as number, role: r.role, savedAt: r.savedAt,
    ...(r.sig !== undefined ? { sig: r.sig as string } : {}),
    ...(r.mode !== undefined ? { mode: r.mode as GameModeId } : {}),
    ...(r.nick !== undefined ? { nick: r.nick as string } : {})
  };
}

/** 从记录恢复 RoomLink：role 保留本机实际角色，供 enterFromRoomLink 覆写 */
export function resumeRecordToLink(rec: ResumeRecord): RoomLink | null {
  return normalizeRoomLink({
    v: 1, rid: rec.rid, sec: rec.sec, g: rec.g, role: rec.role,
    ...(rec.sig !== undefined ? { sig: rec.sig } : {}),
    ...(rec.mode !== undefined ? { mode: rec.mode } : {}),
    ...(rec.nick !== undefined ? { nick: rec.nick } : {})
  });
}

/** 恢复决策纯策略：过期记录必须丢弃；有效记录产出本机角色 + RoomLink */
export function planResumeEntry(
  raw: unknown,
  now: number,
  maxAgeMs: number = RESUME_MAX_AGE_MS
): ResumePlan {
  const rec = normalizeResumeRecord(raw);
  if (!rec) return { kind: 'none' };
  if (now - rec.savedAt > maxAgeMs || now < rec.savedAt - 60000) return { kind: 'expired' };
  const link = resumeRecordToLink(rec);
  if (!link) return { kind: 'none' };
  return { kind: 'resume', role: rec.role, link };
}

/** 构造持久化记录（仅由入房成功后调用） */
export function createResumeRecord(input: {
  rid: string; sec: string; g: number; role: RoomLinkRole;
  sig?: string | null; mode?: GameModeId; nick?: string; now: number;
}): ResumeRecord {
  return {
    v: 1, rid: input.rid, sec: input.sec, g: input.g, role: input.role, savedAt: input.now,
    ...(input.sig ? { sig: input.sig } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.nick ? { nick: input.nick } : {})
  };
}
