/**
 * summonCamera.ts — K/B 召唤「镜头克制三件套」编排（纯数据 + 纯函数，零 three 依赖）
 *
 * 用户拍板（2026-12-10 问卷）：镜头走「克制三件套」——
 *   fixed 态微推 + 命中短震 + 冷光L3/爆光L4 分层；follow 态自动退化为仅灯光+震动。
 *   禁 tweenToView 那种 controls.enabled=false 强接管（会打断连续对局）。
 *
 * 🔴 主循环仲裁事实（main.ts 实测）：sceneSys.update() 内部应用 cameraPush，
 *   随后 followCam.update() 会重写 camera.position ⇒ follow 态推镜被吃掉。
 *   故 push 只在 !followActive 时调用；shake 在 render 前后 add/sub、light 改灯光，
 *   二者不受 follow 影响，两态都生效。
 *
 * 仅被 CaptureAction.executeSummon 经 applySummonCamera 调用；本文件不 import three，
 * 契约校验脚本可在纯 Node 下 import 验证（同 gait/CombatConstants 零依赖契约）。
 */

export type SummonKind = 'K' | 'B';
export type SummonPhase = 'S0' | 'S1' | 'S2' | 'S3';

export interface CameraBeat {
  /** cameraPush 强度（世界单位）；0 = 不推镜。上限见 MAX_PUSH（克制红线）。 */
  push: number;
  /** screenShake 强度；0 = 不震。命中帧定点。 */
  shake: number;
  /** pulseCombatLight 级别；null = 不脉冲。 */
  light: 'L2' | 'L3' | 'L4' | null;
}

/** 震屏 / 推镜时长（秒）：短促，不拖尾。与 SUMMON 拍长解耦（S2 命中定点对齐 T_ZERO）。 */
export const CAMERA_BEAT_DUR = 0.30;
/** 克制红线：单次推镜强度上限。超过即"戏剧档"，需重新拍板。 */
export const MAX_PUSH = 0.35;

/**
 * 镜头编排表（唯一真相源）。语义：
 *   K S0 冷光L3 蓄势 + fixed 微推（主帅发令的压迫感）；S2 命中短震 + 爆光L4；
 *   B S0 微光L2 观天（文官克制，无推镜）；S1 沿坠微推（fixed）；S2 命中短震 + 爆光L4；
 *   S3 两型均无主动镜头 —— 灯光自身衰减回基线，不写残留。
 */
export const SUMMON_CAMERA_PLAN: Record<SummonKind, Record<SummonPhase, CameraBeat>> = {
  K: {
    S0: { push: 0.30, shake: 0, light: 'L3' },
    S1: { push: 0, shake: 0, light: null },
    S2: { push: 0, shake: 0.12, light: 'L4' },
    S3: { push: 0, shake: 0, light: null }
  },
  B: {
    S0: { push: 0, shake: 0, light: 'L2' },
    S1: { push: 0.22, shake: 0, light: null },
    S2: { push: 0, shake: 0.12, light: 'L4' },
    S3: { push: 0, shake: 0, light: null }
  }
};

/** 纯函数：取某兵种某阶段的镜头拍（不可变语义，调用方不得改写返回值）。 */
export function summonCameraBeat(kind: SummonKind, phase: SummonPhase): CameraBeat {
  return SUMMON_CAMERA_PLAN[kind][phase];
}

/**
 * 副作用应用：把镜头拍落到 sceneSys 三件套。
 * @param followActive 当前是否处于 followCam 跟随态 —— true 时跳过 push（会被 followCam 覆盖）。
 */
export function applySummonCamera(sceneSys: any, kind: SummonKind, phase: SummonPhase, followActive: boolean): void {
  if (!sceneSys) return;
  const beat = SUMMON_CAMERA_PLAN[kind] && SUMMON_CAMERA_PLAN[kind][phase];
  if (!beat) return;
  if (beat.light && typeof sceneSys.pulseCombatLight === 'function') {
    sceneSys.pulseCombatLight(beat.light);
  }
  if (beat.shake && typeof sceneSys.screenShake === 'function') {
    sceneSys.screenShake(beat.shake, CAMERA_BEAT_DUR);
  }
  if (beat.push && !followActive && typeof sceneSys.cameraPush === 'function') {
    sceneSys.cameraPush(beat.push, CAMERA_BEAT_DUR);
  }
}

/**
 * 门禁判定纯函数（H6：真样本与负样本同源判定）。
 * 校验编排满足克制三件套契约：
 *   ① K/B 的 S2 命中帧必有 shake>0 且 light='L4'（击杀点定点对齐 T_ZERO）；
 *   ② push 只出现在 K.S0 / B.S1，其余阶段禁推镜（防抖动叠加）；
 *   ③ 所有 push ≤ MAX_PUSH（克制档红线）；
 *   ④ 无 phase 同时 push>0 且 shake>0（推镜与震动不同拍，避免观感打架）；
 *   ⑤ shake 只出现在 S2（命中定点），S0/S1/S3 禁震。
 */
export function verdictCameraPlan(plan: Record<SummonKind, Record<SummonPhase, CameraBeat>> = SUMMON_CAMERA_PLAN): {
  ok: boolean; failed: string[]; checks: number;
} {
  const failed: string[] = [];
  let checks = 0;
  const kinds: SummonKind[] = ['K', 'B'];
  const phases: SummonPhase[] = ['S0', 'S1', 'S2', 'S3'];
  const pushAllowed = (k: SummonKind, p: SummonPhase) => (k === 'K' && p === 'S0') || (k === 'B' && p === 'S1');

  for (const k of kinds) {
    for (const p of phases) {
      const b = plan[k] && plan[k][p];
      checks++;
      if (!b) { failed.push(`${k}.${p} 缺拍`); continue; }
      // ① S2 命中定点
      if (p === 'S2') {
        checks += 2;
        if (!(b.shake > 0)) failed.push(`${k}.S2 缺命中短震`);
        if (b.light !== 'L4') failed.push(`${k}.S2 非爆光L4`);
      }
      // ② push 位置
      checks++;
      if (b.push > 0 && !pushAllowed(k, p)) failed.push(`${k}.${p} 越界推镜`);
      // ③ 推镜上限
      if (b.push > 0) { checks++; if (b.push > MAX_PUSH) failed.push(`${k}.${p} 推镜>${MAX_PUSH}`); }
      // ④ 推震不同拍
      checks++;
      if (b.push > 0 && b.shake > 0) failed.push(`${k}.${p} 推镜与震动同拍`);
      // ⑤ 震动只在 S2
      checks++;
      if (b.shake > 0 && p !== 'S2') failed.push(`${k}.${p} 非命中帧震动`);
    }
  }
  return { ok: failed.length === 0, failed, checks };
}

/** 门禁：follow 态必须跳过 push（纯函数判定，供 Node 探针断言分支）。 */
export function cameraPushAllowed(followActive: boolean, pushStrength: number): boolean {
  return pushStrength > 0 && !followActive;
}
