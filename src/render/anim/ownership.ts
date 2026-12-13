/**
 * ownership.ts — 动画通道所有权表（91 §2.1，阶段 A）
 *
 * 零 three 依赖。R1 所有权唯一：L1 不写 L2 通道、L3 只写专用次级骨、L2.5 只写 idleGroup.rotation.x。
 * 这张表是**单一事实源**：门禁 G-Own 用它断言通道无冲突、N 的 L2.5 恒 0。
 */

export type LayerId = 'L0' | 'L1' | 'L2' | 'L2.5' | 'L3' | 'L4';

/** 每层的通道所有权（bone.axis 形态；整骨用 bone.* 表示） */
export const CHANNEL_OWNERSHIP: Record<LayerId, string[]> = {
  // L0 全骨基线：由 tickIdle 写绝对值（出厂姿态 + vignette 常驻）
  L0: ['*'],
  // L1 下身/位移：距离驱动，M0–M5
  L1: [
    'legL.rotation.x', 'legR.rotation.x',
    'shinL.rotation.x', 'shinR.rotation.x',
    'footL.rotation.x', 'footR.rotation.x',
    'hips.position.y',
    'bodyHorse.rotation.x', 'bodyHorse.position.y', 'bodyHorse.position.z',
    'horseForeL.*', 'horseForeR.*', 'horseHindL.*', 'horseHindR.*',
    'root.position.*'
  ],
  // L2 上身/武器：覆盖 L0/L1 同通道
  L2: [
    'armL.rotation.*', 'armR.rotation.*',
    'forearmL.rotation.*', 'forearmR.rotation.*',
    'handL.rotation.*', 'handR.rotation.*',
    'spear.rotation.*', 'spear.position.*',
    'neck.rotation.*', 'head.rotation.*',
    'body.rotation.*', 'rider.rotation.*', 'chest.rotation.*',
    'rArm.rotation.*', 'hem.rotation.*', 'banner.rotation.*'
  ],
  // L2.5 整枚前压：唯一通道 idleGroup.rotation.x，必须先清零再写、接地钳制
  'L2.5': ['idleGroup.rotation.x'],
  // L3 专用次级骨：additive，绝不写 L0–L2 主骨（建模侧专用次级骨尚未到位，先留接口）
  L3: [
    'sleeve.*', 'robe.*', 'cape.*', 'capeHem.*', 'mane.*', 'tail.*',
    'flag.*', 'armor.*', 'tremor.*', 'sash.*', 'bridle.*', 'reins.*'
  ],
  // L4 root 朝向 / look-at / 事件 VFX
  L4: ['root.rotation.y', 'head.lookAt', 'vfx.*']
};

/** L2.5 整枚前压：N 恒 0（接地实测 lean −0.30 → 马蹄穿盘 −0.0659wu） */
export const L25_FORCED_ZERO_TYPES = new Set(['N']);

/** 接地钳制上限（wu）：L2.5 写值必须过接地探针，阶段 A 先给静态上限，运行时断言在 mixerBridge */
export const L25_CONTACT_LIMIT = 0.0;   // 阶段 A：保守钳制为 0（等效禁写），后续阶段按型标定

/**
 * R1 通道冲突检测：L1/L2/L3 的显式通道集合必须两两不相交（'*'=L0 基线不参与比较）。
 * 返回冲突列表（空=无冲突）。
 */
export function ownershipConflicts(table: Record<LayerId, string[]> = CHANNEL_OWNERSHIP): string[] {
  const out: string[] = [];
  const explicit: LayerId[] = ['L1', 'L2', 'L2.5', 'L3', 'L4'];
  for (let i = 0; i < explicit.length; i++) {
    for (let j = i + 1; j < explicit.length; j++) {
      const li = explicit[i]!, lj = explicit[j]!;
      const a = new Set(table[li]);
      for (const ch of table[lj]) if (a.has(ch)) out.push(`${li}∩${lj}=${ch}`);
    }
  }
  return out;
}

/** L2.5 是否允许该型写整枚前压：N 恒 false */
export function canWriteWholeLean(type: string): boolean {
  return !L25_FORCED_ZERO_TYPES.has(type);
}
