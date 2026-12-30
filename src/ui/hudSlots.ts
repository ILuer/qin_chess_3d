/**
 * hudSlots.ts —— 玩法 HUD 槽位单一契约（纯逻辑 / 零 DOM / 零玩法硬编码）
 *
 * 北极星：屏幕 HUD 随玩法变化，但共用壳不得按玩法写 if/早退。
 * 做法：把 HUD 拆成「共用壳（加载/Toast/终局/设置/IM/联机/浮层消隐）+ 玩法槽位」。
 * 每个玩法只登记一份 ModeHudDescriptor 声明启用哪些槽位；新玩法接入时共用壳零改动。
 * 预留槽位覆盖后续玩法：小地图 minimap、移动操控 movement、普攻/技能 combat。
 */

export const HUD_SLOTS = [
  'status',      // 回合/计时/血条/资源条
  'moveLog',     // 走子记录 / 战报
  'actionBar',   // 悔棋/认输/AI / 普攻/技能/交互
  'help',        // 玩法规则浮层入口
  'minimap',     // 小地图（后续玩法）
  'movement',    // 移动操控：虚拟摇杆/方向键（后续玩法）
  'combat'       // 普攻/技能快捷区（后续玩法）
] as const;

export type HudSlotId = typeof HUD_SLOTS[number];

export interface ModeHudDescriptor {
  readonly modeId: string;
  /** 本玩法启用的槽位；未声明的槽位由共用壳统一隐藏，不挂载 */
  readonly slots: readonly HudSlotId[];
}

/** 校验描述符合法性：未知槽位或重复槽位一律抛错，防止新玩法登记漂移 */
export function assertHudDescriptor(desc: ModeHudDescriptor): void {
  if (!desc || typeof desc.modeId !== 'string' || !desc.modeId) throw new Error('ModeHudDescriptor 缺少 modeId');
  if (!Array.isArray(desc.slots)) throw new Error('ModeHudDescriptor 缺少 slots');
  const seen = new Set<string>();
  for (const s of desc.slots) {
    if (!(HUD_SLOTS as readonly string[]).includes(s)) throw new Error(`未知 HUD 槽位: ${String(s)}`);
    if (seen.has(s)) throw new Error(`重复 HUD 槽位: ${s}`);
    seen.add(s);
  }
}

/** 由激活玩法描述符生成全量槽位显隐计划（未激活玩法返回全隐藏） */
export function planHudSlots(active: ModeHudDescriptor | null): Readonly<Record<HudSlotId, boolean>> {
  const enabled = new Set(active ? active.slots : []);
  const plan = {} as Record<HudSlotId, boolean>;
  for (const s of HUD_SLOTS) plan[s] = enabled.has(s);
  return plan;
}
