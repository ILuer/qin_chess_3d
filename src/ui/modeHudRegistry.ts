/**
 * modeHudRegistry.ts —— 玩法 HUD 槽位注册表（零 DOM / 零玩法硬编码）
 *
 * 新玩法接入：只需 register 一份 ModeHudDescriptor，共用壳的 applySlots 无条件按
 * 当前 modeId 取描述符并刷新全量槽位显隐，不感知玩法种类与数量。
 */
import { assertHudDescriptor, planHudSlots, type HudSlotId, type ModeHudDescriptor } from './hudSlots.ts';

export class ModeHudRegistry {
  private readonly descriptors = new Map<string, ModeHudDescriptor>();

  register(desc: ModeHudDescriptor): void {
    assertHudDescriptor(desc);
    if (this.descriptors.has(desc.modeId)) throw new Error(`ModeHudDescriptor 重复注册: ${desc.modeId}`);
    this.descriptors.set(desc.modeId, desc);
  }

  byId(modeId: string): ModeHudDescriptor | undefined {
    return this.descriptors.get(modeId);
  }

  all(): readonly ModeHudDescriptor[] {
    return Array.from(this.descriptors.values());
  }

  /** 无条件统一出口：按激活玩法描述符刷新全部槽位（含未声明槽位的隐藏） */
  applySlots(
    modeId: string | null | undefined,
    getSlotEl: (id: HudSlotId) => { hidden?: boolean; classList?: { toggle(c: string, on: boolean): void } } | null
  ): void {
    const plan = planHudSlots(modeId ? this.byId(modeId) ?? null : null);
    for (const id of Object.keys(plan) as HudSlotId[]) {
      const el = getSlotEl(id);
      if (!el) continue;
      if (el.hidden !== undefined) el.hidden = !plan[id];
      else el.classList?.toggle('is-hidden', !plan[id]);
    }
  }
}

export const modeHudRegistry = new ModeHudRegistry();

// A7：内建玩法默认槽位在注册表模块登记一次（hud.ts 不再私有 new / 二次注册）；
// 新玩法接入时在自身模块调用 modeHudRegistry.register(...) 即可，共用壳零改动。
modeHudRegistry.register({ modeId: 'xiangqi', slots: ['status', 'moveLog', 'actionBar', 'help'] });
modeHudRegistry.register({ modeId: 'flip', slots: ['status', 'moveLog', 'actionBar', 'help'] });
