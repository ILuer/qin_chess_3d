/**
 * src/render/animatePieceFrame.ts —— 逐棋子帧动画共用入口（阶段 3 / T-50，D1=A）
 *
 * 背景：旧主循环在 `flipRuntime?.active` 时把整个逐棋子动画段跳过，导致迷阵明棋无待机 /
 * 步态 / 朝向，且 `animator.tickIdle` 不跑 ⇒ `_busy` 死手保险失效。本模块把这段动画抽成
 * 象棋 9×10 与陷棋 4×8 共用的唯一真源：
 *   tickIdle → L2.5 写回 → mixer.update → 七兵种状态分支 → applyIdleForPiece / steerFacing
 *
 * 依赖注入纪律：本模块零 three 静态依赖（渲染函数由 main.ts 装配后一次性注入），
 * 纯 Node 门禁可直接 import 真实实现做行为断言 + 注入式负样本。
 * 表现层只写骨骼/网格，绝不改游戏逻辑状态；迷阵态 board=null 时不消费 facingTarget。
 */
import { PT } from '../core/constants.ts';
import { shouldThrottleIdle } from './stageReset.ts';

export type PieceFrameStage = 'tickIdle' | 'l25Write' | 'mixerUpdate' | 'stateBranches';

/** 逐棋子动画注入的渲染依赖（由 main.ts 单一装配，主循环与 flipRuntime 共用同一实例） */
export interface PieceFrameDeps {
  tickIdle(pm: any, tIdle: number, selected: boolean, farView: boolean): void;
  updateMixer(key: string, charDt: number): void;
  markOrder(which: PieceFrameStage, index: number): void;
  applyPawnGait(subGroups: any, travelled: number, opts: { k: number; stride: number }): void;
  quantizeStride(total: number): number;
  applyElephantFlight(subGroups: any, t: number): void;
  applyElephantSummon(subGroups: any, state: any): void;
  applyKingSummon(subGroups: any, state: any): void;
  resetAdvisorIdle(subGroups: any): void;
  applyAdvisorGait(subGroups: any, dist: number, stride: number, k: number): void;
  applyAdvisorKill(subGroups: any, stage: 'windup' | 'strike' | 'settle', t: number): void;
  applyHorseGait(subGroups: any, d: number, hBY: number): void;
  applyHorseKill(subGroups: any, stage: 'windup' | 'strike' | 'settle', t: number, hBY: number): void;
  applyHorseDissolve(subGroups: any, t: number, hBY: number): void;
  resetHorsePose(subGroups: any, hBY: number, keepVignette?: boolean): void;
  applySpearDetach(spear: any, t: number): void;
  applyCannonGait(subGroups: any, phi: number, dist: number): void;
  resetCannonGait(subGroups: any): void;
  applyRookGait(subGroups: any, phi: number, dist: number): void;
  resetRookGait(subGroups: any): void;
  applyKingGait(
    subGroups: any, phi: number, rise: number, hBY: number, sitPhase: boolean, stepDown: number
  ): void;
  resetKingGait(subGroups: any, hBY: number): void;
  applySeatVisibility(subGroups: any, v: number): void;
  resetIdleForPiece(type: string, subGroups: any, opts: { hipsBaseY?: number }): void;
  applyIdleForPiece(
    type: string, subGroups: any, tIdle: number, ready: boolean,
    opts: { phase: number; hipsBaseY?: number }
  ): void;
  steerFacing(pm: any, board: any, file: number, rank: number, side: any, effectiveDt: number): void;
}

/** 每帧时间片与终局守卫（由主循环从 planFrameTiming / routSequence 派生） */
export interface PieceFrameTiming {
  tIdle: number;
  idleFrame: number;
  charDt: number;
  effectiveDt: number;
  farView: boolean;
  routHold: boolean;
  routOwned: ((pm: any) => boolean) | null;
}

/** 单枚棋子的完整帧上下文 */
export interface PieceFrameContext extends PieceFrameTiming {
  file: number;
  rank: number;
  /** 顺序标记与 mixer key 下标：象棋 f*RANKS+r、陷棋 r*4+f */
  index: number;
  selMesh: any;
  turnSide: string | null | undefined;
  /** 9×10 象棋棋盘；迷阵态恒 null（安全上下文：不消费 facingTarget，禁止 undefined 抛错） */
  board: any;
  deps: PieceFrameDeps;
}

/** 构造参数：file/rank/index/turnSide/board/selMesh 随玩法变化，其余同帧复用 */
export type PieceFrameContextArgs = PieceFrameTiming & {
  file: number;
  rank: number;
  index?: number;
  ranks?: number;
  selMesh: any;
  turnSide: string | null | undefined;
  board: any;
  deps: PieceFrameDeps;
};

/** 纯索引决策：象棋 9×10 用 f*RANKS+r，迷阵 4×8 用 r*4+f（调用方显式传 index） */
export function pieceFrameIndex(file: number, rank: number, ranks: number, flip = false): number {
  return flip ? rank * 4 + file : file * ranks + rank;
}

/** 安全上下文构造：默认 index=f*ranks+r；board=null 时迷阵态不消费 facingTarget */
export function buildPieceFrameContext(args: PieceFrameContextArgs): PieceFrameContext {
  return {
    file: args.file,
    rank: args.rank,
    index: args.index ?? pieceFrameIndex(args.file, args.rank, args.ranks ?? 10),
    selMesh: args.selMesh,
    turnSide: args.turnSide,
    board: args.board ?? null,
    tIdle: args.tIdle,
    idleFrame: args.idleFrame,
    charDt: args.charDt,
    effectiveDt: args.effectiveDt,
    farView: args.farView,
    routHold: args.routHold,
    routOwned: args.routOwned,
    deps: args.deps
  };
}

/** 演出中判定（与旧主循环逐字等价） */
export function isPieceInMotion(ud: any): boolean {
  return !!(ud && (ud._busy || ud._gait || ud._advisorKill || ud._advisorGait
    || ud._horseKill || ud._horseDissolve || ud._horseGait
    || ud._elephantFlight || ud._elephantSummon || ud._kingSummon
    || ud._cannonGait || ud._rookGait || ud._kingGait));
}

/** L2.5 前压意图值：N 恒 0，其余取 idleGroup.rotation.x（tickIdle 清零前保存） */
export function idleLeanFor(pm: any): number {
  if (!pm || pm.userData?.pieceType === 'N') return 0;
  const orient = pm.userData._orientRef || pm;
  const ig = pm.userData._idleGroup || pm.userData._idleGroupRef || orient;
  return ig.rotation.x || 0;
}

/** 统一待机相位：A 沿用原相位序列，其余兵种与 P 一致（同型多枚不同相观望） */
export function idlePhaseFor(file: number, rank: number, type: string): number {
  return type === 'A' ? (file * 0.61 + rank * 1.13) % 5 : (file * 0.73 + rank * 1.37) % 5;
}

/** 起步/收步淡入淡出：cos 相位 φ=0 是前极值，两头各留 RAMP 距离做线性 ramp */
export function gaitRampK(travelled: number, total: number, RAMP = 0.06): number {
  let k = 1;
  if (total > 1e-6) k = Math.min(1, travelled / RAMP, (total - travelled) / RAMP);
  return Math.max(0, k);
}

/** 整组跳过决策：终局 GroupBeat  owned 棋子 / CPU 待机节流（同进同退） */
export function shouldSkipPieceFrame(pm: any, ctx: PieceFrameContext): 'rout' | 'throttle' | null {
  if (ctx.routHold && ctx.routOwned && ctx.routOwned(pm)) return 'rout';
  const ud = pm?.userData;
  const inMotion = isPieceInMotion(ud);
  if (shouldThrottleIdle({
    pm, inMotion, selMesh: ctx.selMesh, pieceSide: ud?.pieceSide,
    turnSide: ctx.turnSide, idleFrame: ctx.idleFrame
  })) return 'throttle';
  return null;
}

function markSkipped(ctx: PieceFrameContext): void {
  // 终局/节流跳过时仍保留顺序标记，避免 anim-arch 顺序守卫误报
  ctx.deps.markOrder('tickIdle', ctx.index);
  ctx.deps.markOrder('l25Write', ctx.index);
  ctx.deps.markOrder('mixerUpdate', ctx.index);
  ctx.deps.markOrder('stateBranches', ctx.index);
}

/**
 * 逐棋子帧动画共用入口（象棋态主循环与迷阵态 flipRuntime.tick 唯一真源）。
 * 调用顺序铁律：tickIdle → L2.5 写回 → mixer.update → 七兵种状态分支。
 */
export function animatePieceFrame(pm: any, ctx: PieceFrameContext): void {
  if (!pm) return;
  const deps = ctx.deps;
  const { file: f, rank: r, index } = ctx;
  const ud = pm.userData;
  const skip = shouldSkipPieceFrame(pm, ctx);
  if (skip) { markSkipped(ctx); return; }
  const inMotion = isPieceInMotion(ud);

  // 🔴 阶段 A（#90）L2.5：updateTweens 已在 tickIdle 之前写入 idleGroup.rotation.x（隐式层），
  //   先保存其意图值；tickIdle 的 L0 会显式清零；随后在 L2.5 槽显式重写（N 恒 0）。
  const pLean = idleLeanFor(pm);
  // A5：传 sceneSys.farView（>12 单位远景）——tickIdle 远景关 L1/L2 早退（ADR-3）
  deps.tickIdle(pm, ctx.tIdle, pm === ctx.selMesh, ctx.farView);
  // 🔴 阶段 A（#90）调用顺序铁律：tickIdle → L2.5 写回 → mixer.update → 状态分支
  //   #101 D-2：markOrder 内部用单调 seq，传棋子下标仅作 debug 提示、不参与 > 比较。
  deps.markOrder('tickIdle', index);
  // L2.5 显式写回（N 恒 0）；非 N 保持现有 lean 行为不回归（按型接地钳制留待阶段 B/C 接 blend）
  {
    const orient = pm.userData._orientRef || pm;
    const ig = pm.userData._idleGroup || pm.userData._idleGroupRef || orient;
    ig.rotation.x = pLean;
    deps.markOrder('l25Write', index);
  }
  deps.updateMixer(`${f}:${r}`, ctx.charDt);
  deps.markOrder('mixerUpdate', index);

  /**
   * 🔴 P4-MOTION-01b：步态必须写在 tickIdle **之后**。
   *    tickIdle 在 _busy 档位会按 zeroChannels 把 legL/legR/armL/armR 的 rotation 清零，
   *    而 zeroChannels 正是从 POSE_TABLE 派生的 —— 里面包含步态用的腿/臂通道。
   *    上一版把步态写在 MoveAction 的 tween onUpdate 里，**同一帧就被 tickIdle 清零**，
   *    所以「根本没有行军动作」。顺序错了，不是幅度不够。
   */
  if (ud?._gait) {
    const g0 = ud._gait;
    const travelled = Math.hypot(pm.position.x - g0.x0, pm.position.z - g0.z0);
    const total = (g0.total as number) || 0;
    // 步幅量化：本次走子恰好走整数个摆腿周期，收势时腿不卡在「一脚前一脚后」
    deps.applyPawnGait(ud.subGroups, travelled, {
      k: gaitRampK(travelled, total),
      stride: deps.quantizeStride(total)
    });
  }
  /**
   * 🔴 2026-12-02：B 相/象腾空姿态必须写在 tickIdle **之后**——
   *   tickIdle 每帧 _writeBaseline/vignette 会覆盖 armL/armR/body/head，
   *   写在 MoveAction 的 tween onUpdate 里会被同帧清掉（与 P 步态同一坑）。
   */
  if (ud?._elephantFlight) deps.applyElephantFlight(ud.subGroups, ud._elephantFlight.t);
  // 🔴 #147 召唤击杀状态分支（tickIdle 之后、与飞行互斥：召唤时 _elephantFlight 已清）
  if (ud?._elephantSummon) deps.applyElephantSummon(ud.subGroups, ud._elephantSummon);
  if (ud?._kingSummon) deps.applyKingSummon(ud.subGroups, ud._kingSummon);

  /**
   * 🔴 2026-12-02（86 号规格）：A 士双态待机 + 稳重步态，必须写在 tickIdle **之后**——
   *   _advisorKill > _advisorGait > _busy > 待机（步态与 P 兵 1269 一样独立分支）。
   */
  if (ud?.pieceType === PT.ADVISOR) {
    if (ud._advisorKill) {
      deps.applyAdvisorKill(ud.subGroups, ud._advisorKill.stage, ud._advisorKill.t);
    } else if (ud._advisorGait) {
      if (ud._aidle) { deps.resetAdvisorIdle(ud.subGroups); ud._aidle = false; ud._aidleReady = false; }
      deps.applyAdvisorGait(ud.subGroups, ud._advisorGait.dist, ud._advisorGait.stride, ud._advisorGait.k);
    } else if (ud._busy) {
      if (ud._aidle) { deps.resetAdvisorIdle(ud.subGroups); ud._aidle = false; ud._aidleReady = false; }
    }
  }
  /**
   * 🔴 2026-12-02（86 号规格 §3-§5）：N 马动作姿态，必须写在 tickIdle 之后——
   *   顺序 _horseKill > _horseDissolve > _horseGait > _busy > 待机。
   *   规范通道：整马=bodyHorse、骑手=rider（N 不写 body、不写 horse）。
   */
  if (ud?.pieceType === PT.HORSE) {
    // 🔴 退回单 #2：hipsBaseY 从 subGroups 实取（procRig 出厂值，N figLift 后 =0.700）
    const hBY = (ud.subGroups && ud.subGroups.hipsBaseY != null) ? (ud.subGroups.hipsBaseY as number) : 0.700;
    if (ud._horseKill) {
      deps.applyHorseKill(ud.subGroups, ud._horseKill.stage, ud._horseKill.t, hBY);
    } else if (ud._horseDissolve) {
      deps.applyHorseDissolve(ud.subGroups, ud._horseDissolve.t, hBY);
      // 🔴 #72：N 销毁脱手演示——detachAnchors.spear 存在才写（非骨挂点，武器落盘不穿）
      if (pm.userData.detachAnchors && pm.userData.detachAnchors.spear && ud.subGroups.spear) {
        deps.applySpearDetach(ud.subGroups.spear, ud._horseDissolve.t);
      }
    } else if (ud._horseGait) {
      if (ud._hnidle) { deps.resetHorsePose(ud.subGroups, hBY); ud._hnidle = false; }
      deps.applyHorseGait(ud.subGroups, ud._horseGait.dist / ud._horseGait.distPerCell, hBY);
    } else if (ud._busy) {
      if (ud._hnidle) { deps.resetHorsePose(ud.subGroups, hBY); ud._hnidle = false; }
    } else {
      // 🔴 真调 resetHorsePose；第 3 参 keepVignette=true：保留 tickIdle 刚写的 vignette 待机旋转
      deps.resetHorsePose(ud.subGroups, hBY, true);
      ud._hnidle = true;
    }
  }
  /**
   * 🔴 2026-12-03（#60）：C/R/K 走子肢体可读化——必须在 tickIdle 之后写（同 A/N 契约）。
   */
  if (ud?._cannonGait) {
    deps.applyCannonGait(ud.subGroups, ud._cannonGait.phi, ud._cannonGait.dist);
  } else if (ud?.pieceType === PT.CANNON && ud._cnidle) {
    deps.resetCannonGait(ud.subGroups); ud._cnidle = false;
  }
  if (ud?._rookGait) {
    deps.applyRookGait(ud.subGroups, ud._rookGait.phi, ud._rookGait.dist);
  } else if (ud?.pieceType === PT.ROOK && ud._rnidle) {
    deps.resetRookGait(ud.subGroups); ud._rnidle = false;
  }
  if (ud?._kingGait) {
    const kBY = (ud.subGroups && ud.subGroups.hipsBaseY != null)
      ? (ud.subGroups.hipsBaseY as number) : 0.378;
    deps.applyKingGait(ud.subGroups, ud._kingGait.phi, ud._kingGait.rise, kBY,
      !!ud._kingGait.sitPhase, ud._kingGait.stepDown || 0);
    // 🔴 #120：席位可见度随五步状态写（tickIdle 之后、无 mixer 覆盖），默认 1 防 undefined
    deps.applySeatVisibility(ud.subGroups, ud._kingGait.seatV != null ? ud._kingGait.seatV : 1);
  } else if (ud?.pieceType === PT.KING && ud._knidle) {
    const kBY = (ud.subGroups && ud.subGroups.hipsBaseY != null)
      ? (ud.subGroups.hipsBaseY as number) : 0.378;
    deps.resetKingGait(ud.subGroups, kBY);
    deps.applySeatVisibility(ud.subGroups, 1);   // idle 复位席位必回原样
    ud._knidle = false;
  }
  /**
   * 🔴 七兵种统一待机 + 选中转向（L3）：
   *   · 必须在 tickIdle 之后写，否则 vignette/_writeBaseline 同帧覆盖。
   *   · 切态先归零，避免「非选中→选中」共用旋转通道残留。
   *   · 只有选中才消费 facingTarget；非选中保持各兵种自身观望朝向（P 语义）。
   *   · 迷阵态 ctx.board===null：不消费 facingTarget（无 9×10 gs.board），禁止 undefined 抛错。
   *   · 转向用指数逼近（facing.advanceYaw），与帧率无关，卡帧不跳。
   */
  if (ud) {
    const type = ud.pieceType as string;
    const sub = ud.subGroups;
    const opts = { hipsBaseY: sub && sub.hipsBaseY != null ? sub.hipsBaseY as number : undefined };
    if (inMotion) {
      if (ud._gidleActive) {
        deps.resetIdleForPiece(type, sub, opts);
        ud._gidleActive = false;
        ud._gidleReady = false;
      }
    } else {
      const ready = (pm === ctx.selMesh);
      if (ud._gidleReady !== ready) {
        if (ud._gidleActive) deps.resetIdleForPiece(type, sub, opts);
        ud._gidleActive = true;
        ud._gidleReady = ready;
      }
      // A 沿用原相位序列，其余兵种与 P 一致：同型多枚不同相观望。
      deps.applyIdleForPiece(type, sub, ctx.tIdle, ready, {
        phase: idlePhaseFor(f, r, type), hipsBaseY: opts.hipsBaseY
      });
      if (ready && ctx.board) deps.steerFacing(pm, ctx.board, f, r, ud.pieceSide, ctx.effectiveDt);
    }
  }
  deps.markOrder('stateBranches', index);
}
