/**
 * spectatorPolicy.ts —— 陷棋「观众只读」判据单一真源（L3 翻棋故障修复）
 *
 * 仅「联机且无座位」才是观众；离线单机 getMySeat() 恒为 null，
 * 若直接以 getMySeat() === null 判观众，会把本机玩家误判为观战、拒建 FlipState，
 * 导致陷棋完全无法翻棋（且联机五端探针因有座位覆盖不到）。
 */

export function isSpectatorReadOnly(isNet: boolean, mySeat: string | null | undefined): boolean {
  return isNet && mySeat === null;
}
