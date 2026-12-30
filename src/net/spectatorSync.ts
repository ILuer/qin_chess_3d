/**
 * spectatorSync.ts —— 观战同步扇出判据（G-17 迁移，2026-12-27）
 *
 * 观战同步是房主编排层契约：
 *   ── 任何「经房主落地的对局帧」都必须扇出给观众，否则观众从该帧起静默漏同步 ──
 *   - 客人走棋 / 客人认输经 onNetWire 的 move / resign 分支落地 → 必须扇出（停局时不扇出）；
 *   - 房主本地走棋经 controller.bus('net:move') → 必须扇出；
 *   - 非房主（guest/spectator）不得扇出；白名单通道由当前激活 ModeSession 的
 *     fanoutSpectators 端口执行，共用扇出层不感知玩法种类与数量。
 * 本模块只放纯判据，供 main.ts 与门禁 check-spectator-sync 共用（门禁改行为断言）。
 */

export type SpectatorFanoutChannel = 'passthrough' | 'whitelist';
export type SpectatorFanoutPlan = 'drop' | 'whitelist' | 'passthrough';

/** 扇出通道计划：非 host 一律 drop；host 按当前激活会话声明的通道分流（零玩法硬编码） */
export function planSpectatorFanout(
  modeRole: string | null | undefined,
  channel: SpectatorFanoutChannel
): SpectatorFanoutPlan {
  if (modeRole !== 'host') return 'drop';
  return channel === 'whitelist' ? 'whitelist' : 'passthrough';
}

/** 经房主落地的象棋帧是否必须在处理后扇出给观众（move / resign；停局 halted 不扇出） */
export function shouldFanoutGuestWire(wireType: string, halted: boolean): boolean {
  if (halted) return false;
  return wireType === 'move' || wireType === 'resign';
}

/** 本地走棋是否扇出（房主/客人均扇出；观众只读不得反向扇出） */
export function shouldFanoutLocalMove(modeRole: string | null | undefined): boolean {
  return modeRole !== 'spectator';
}
