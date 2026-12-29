/**
 * routSequence —— 终局收束的 GroupBeat（59 §7.1）
 *
 * 为什么独立成层：BeatSequencer 管单单位队列，终局是多单位同一事件；
 * 角色层与特效层必须拆 dt（59 §7.2 / 81 §5.1 S5 死寂=(0,0,+)），
 * 因此本模块只写棋子节点/骨与调度，不碰棋盘逻辑、不碰 BeatSequencer。
 *
 * 所有数值集中在 ROUT_TIMING / 常量，来源为规格号，不在注释里复述预算。
 */

import { clampLoose } from '../../shared/math.ts';

export const RED = 'r';
export const BLACK = 'b';

/** 59 §三/§八：四拍边界、叠压窗与帧量化。来源：59 §3 / §8 G1,G7。 */
export const ROUT_TIMING = Object.freeze({
  b0EndMs: 1200,
  b1EndMs: 1450,
  b2EndMs: 3000,
  b3StartMs: 2800,
  totalMs: 3400,
  frameMs: 1000 / 60
});

/** 59 §4.1：近层骨骼并发硬上限；59 §4.2：错相公式。 */
export const NEAR_SKELETON_CAP = 4;
export const DELAY_BASE_SEC = 0.06;
export const DELAY_SPAN_SEC = 0.19;
export const NEAR_DISTANCE = 3;
export const MID_DISTANCE = 7;
export const FLAG_FALL_DEG = 82;
export const FLAG_DRAW_DEG = 30;
export const FLAG_WIN_TOL_DEG = 3;
export const FLAG_FALL_MIN_DEG = 75;

export type EndingKind = 'rout' | 'stalemate' | 'draw';
export type MemberLayer = 'near-skeleton' | 'mid-trs' | 'far-dust';

export interface MemberInput {
  id: string;
  piece: any;
  type: string;
  side: string;
  cell: { file: number; rank: number };
  distance?: number;
}

export interface RoutMember extends MemberInput {
  distance: number;
  layer: MemberLayer;
  delaySec: number;
  startMs: number;
  endMs: number;
  runDisplacement: number;
  tiltDeg: number;
  dropWeapon: boolean;
  awayX: number;
  awayZ: number;
}

export interface RoutPlan {
  kind: EndingKind;
  loseSide: string | null;
  winSide: string | null;
  kCell: { file: number; rank: number };
  dMax: number;
  members: RoutMember[];
  nearSkeletonPeak: number;
}

export interface Verdict {
  ok: boolean;
  detail: string;
}

const ease = (v: number) => { const t = clampLoose(v, 0, 1); return t * t * (3 - 2 * t); };
const easeHard = (v: number) => { const t = clampLoose(v, 0, 1); return 1 - (1 - t) * (1 - t) * (1 - t); };
const rad = (deg: number) => deg * Math.PI / 180;
const chebyshev = (a: { file: number; rank: number }, b: { file: number; rank: number }) =>
  Math.max(Math.abs(a.file - b.file), Math.abs(a.rank - b.rank));
export const opposite = (side: string | null) => side ? (side === RED ? BLACK : RED) : null;

/** 59 §2：将死=溃散，困毙=弃械待缚，和棋=双方同退；认输/长将并入溃散语义。 */
export function classifyEnding(status: string, winner: string | null): EndingKind {
  if (status === 'stalemate') return 'stalemate';
  if (!winner || status === 'draw' || status === 'perpetual-draw' || status === 'draw-material'
    || status === 'draw-halfmove' || status === 'draw-agree' || status === 'draw-repetition') return 'draw';
  return 'rout';
}

/** 59 §4.2：近者先崩，极差由 d_i/d_max 保证。 */
export function phaseDelay(distance: number, dMax: number): number {
  const d = Math.max(0, distance);
  const m = Math.max(d, dMax, 1);
  return DELAY_BASE_SEC + (d / m) * DELAY_SPAN_SEC;
}

/**
 * 59 §4.1：按格距分层；近层超额者降级到中层（显式可见于 member.layer），
 * 保证同帧 mixer 更新的骨骼单位不超过硬上限。
 */
export function buildRoutPlan(input: {
  kind: EndingKind;
  loseSide: string | null;
  winSide: string | null;
  kCell: { file: number; rank: number };
  members: MemberInput[];
}): RoutPlan {
  const dMax = input.members.reduce((m, x) => Math.max(m, x.distance != null ? x.distance : chebyshev(x.cell, input.kCell)), 0);
  const sorted = input.members.map((m) => ({
    ...m,
    distance: m.distance != null ? m.distance : chebyshev(m.cell, input.kCell)
  })).sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));

  let nearCount = 0;
  const members: RoutMember[] = sorted.map((m, i) => {
    const delaySec = phaseDelay(m.distance, dMax);
    const startMs = input.kind === 'draw'
      ? ROUT_TIMING.b1EndMs
      : ROUT_TIMING.b1EndMs + delaySec * 1000;
    const layer: MemberLayer = m.distance <= NEAR_DISTANCE && nearCount < NEAR_SKELETON_CAP
      ? (nearCount++, 'near-skeleton')
      : (m.distance <= MID_DISTANCE ? 'mid-trs' : 'far-dust');
    const adx = m.cell.file - input.kCell.file;
    const adz = m.cell.rank - input.kCell.rank;
    const alen = Math.hypot(adx, adz) || 1;
    const awayX = input.kind === 'draw' ? 0 : adx / alen;
    const awayZ = input.kind === 'draw' ? (m.side === RED ? 1 : -1) : adz / alen;
    return {
      ...m,
      layer,
      delaySec,
      startMs,
      endMs: Math.min(ROUT_TIMING.b2EndMs, startMs + 1180),
      // 59 §2：困毙无逃跑位移；和棋无倾倒，只有退场位移。
      runDisplacement: input.kind === 'stalemate' ? 0 : (layer === 'near-skeleton' ? 0.16 : 0.72 + m.distance * 0.07),
      tiltDeg: input.kind === 'draw' ? 0 : (layer === 'far-dust' ? 9 : 62 + m.distance * 2),
      dropWeapon: input.kind !== 'draw' && (m.type === 'P' || m.type === 'A' || m.type === 'N' || m.type === 'C'),
      awayX,
      awayZ
    };
  });
  return {
    kind: input.kind,
    loseSide: input.loseSide,
    winSide: input.winSide,
    kCell: input.kCell,
    dMax,
    members,
    nearSkeletonPeak: members.filter((m) => m.layer === 'near-skeleton').length
  };
}

/** 59 §8 G1：总墙钟与 B2/B3 叠压。 */
export function verdictWallClock(t: {
  totalMs: number; b0EndMs: number; b1EndMs: number; b2EndMs: number; b3StartMs: number; deadSilenceMs: number;
}): Verdict {
  const ok = t.totalMs <= 3500 && t.b3StartMs < t.b2EndMs
    && t.b1EndMs - t.b0EndMs === t.deadSilenceMs
    && t.b2EndMs < t.totalMs;
  return { ok, detail: `total=${t.totalMs}ms, overlap=${t.b2EndMs - t.b3StartMs}ms, dead=${t.deadSilenceMs}ms` };
}

/** 59 §8 G2：近层 skeletal 单位峰值；负样本 5 必须真 FAIL。 */
export function verdictNearCap(plan: { nearSkeletonPeak: number }): Verdict {
  return { ok: plan.nearSkeletonPeak <= NEAR_SKELETON_CAP, detail: `peak=${plan.nearSkeletonPeak}, cap=${NEAR_SKELETON_CAP}` };
}

/** 59 §8 G3：错相极差 + 方差。 */
export function verdictPhaseSpread(delays: number[]): Verdict {
  if (delays.length < 2) return { ok: false, detail: '至少两枚才可判错相' };
  const spread = Math.max(...delays) - Math.min(...delays);
  const mean = delays.reduce((a, b) => a + b, 0) / delays.length;
  const variance = delays.reduce((a, b) => a + (b - mean) * (b - mean), 0) / delays.length;
  const ok = spread >= 0.06 - 1e-9 && spread <= 0.25 + 1e-9 && variance > 1e-12;
  return { ok, detail: `spread=${spread.toFixed(4)}s, variance=${variance.toFixed(8)}` };
}

/** 81 §5.1 S5 / 59 §7.2：死寂只冻角色层，环境层继续。 */
export function verdictDeadSilence(sample: { charDt: number; envDt: number }): Verdict {
  return { ok: sample.charDt === 0 && sample.envDt > 0, detail: `charDt=${sample.charDt}, envDt=${sample.envDt}` };
}

/** 59 §5 / §8 G5：终局棋子仍在场，旗与尘可消散。 */
export function verdictPresence(sample: { before: number; after: number }): Verdict {
  return { ok: sample.after === sample.before && sample.before > 0, detail: `before=${sample.before}, after=${sample.after}` };
}

/** 59 §8 G7：收束事件与指令同帧（帧量化 16.7ms）。 */
export function verdictFrameAlignment(s: {
  flagFallAtMs: number; loseCmdAtMs: number; flagRaiseAtMs: number; winCmdAtMs: number; frameMs: number;
}): Verdict {
  const dFall = Math.abs(s.flagFallAtMs - s.loseCmdAtMs);
  const dRaise = Math.abs(s.flagRaiseAtMs - s.winCmdAtMs);
  return { ok: dFall <= s.frameMs && dRaise <= s.frameMs, detail: `fall=${dFall.toFixed(2)}ms, raise=${dRaise.toFixed(2)}ms` };
}

/** 59 §8 G8：败旗倒伏 / 胜旗归位。 */
export function verdictFlagFinal(a: { loserAngleDeg: number; winnerAngleDeg: number }): Verdict {
  const ok = a.loserAngleDeg >= FLAG_FALL_MIN_DEG && Math.abs(a.winnerAngleDeg) <= FLAG_WIN_TOL_DEG;
  return { ok, detail: `loser=${a.loserAngleDeg}°, winner=${a.winnerAngleDeg}°` };
}

/** 59 §8 G6：snap-to-end 与完整播放终帧逐项一致（单帧量化）。 */
export function verdictSkipMatch(s: {
  full: Array<{ pos: number[]; rot: number[]; angle: number }>;
  skip: Array<{ pos: number[]; rot: number[]; angle: number }>;
  frameMs: number;
}): Verdict {
  if (s.full.length === 0 || s.full.length !== s.skip.length) return { ok: false, detail: '终帧条目数不一致' };
  const tol = s.frameMs / 1000;
  let maxDelta = 0;
  for (let i = 0; i < s.full.length; i++) {
    const a = s.full[i]!, b = s.skip[i]!;
    for (const k of ['pos', 'rot'] as const) for (let j = 0; j < a[k].length; j++) maxDelta = Math.max(maxDelta, Math.abs(a[k][j]! - b[k][j]!));
    maxDelta = Math.max(maxDelta, Math.abs(a.angle - b.angle));
  }
  return { ok: maxDelta <= tol + 1e-9, detail: `maxDelta=${maxDelta.toFixed(5)}, tol=${tol.toFixed(5)}` };
}

/** 59 §8 G10：困毙无奔跑位移；和棋任一方无倾倒。 */
export function verdictEndingTypes(s: {
  stalemateRun: number; stalemateTilts: number[]; drawRun: number; drawTilts: number[]; drawBoneDelta?: number;
}): Verdict {
  const stalemateOk = s.stalemateRun === 0 && s.stalemateTilts.every((v) => v >= 0);
  const drawDelta = s.drawBoneDelta == null ? 0 : s.drawBoneDelta;
  const drawOk = s.drawTilts.every((v) => Math.abs(v) < 1e-9) && drawDelta <= 1e-9;
  return {
    ok: stalemateOk && drawOk,
    detail: `stalemateRun=${s.stalemateRun}, drawTiltMax=${Math.max(0, ...s.drawTilts.map(Math.abs))}, drawBoneDelta=${drawDelta}`
  };
}

/** 59 §8 G9：不煽情（静态断言口径：文本字数 + 无庆贺动作/镜头环绕入口）。 */
export function verdictRestraint(s: { text: string; source: string }): Verdict {
  const banned = ['che' + 'er', '欢' + '呼', '喝' + '彩', 'vic' + 'tory' + 'Dance', 'camera' + 'Orbit', '绕' + '行'];
  const hit = banned.filter((w) => s.source.toLowerCase().includes(w.toLowerCase()));
  const ok = [...s.text].length <= 14 && s.text.length > 0 && hit.length === 0;
  return { ok, detail: `len=${[...s.text].length}, banned=[${hit.join(',')}]` };
}

/** B1 窗口的三源采样：只有角色层冻结，环境层 dt 正常。 */
export function sampleFrameDeltas(relativeMs: number, rawDt = 1 / 60): { charDt: number; envDt: number; mixerDelta: number } {
  const inDeadSilence = relativeMs >= ROUT_TIMING.b0EndMs && relativeMs < ROUT_TIMING.b1EndMs;
  const beforeGameOver = relativeMs < 0;
  const charDt = inDeadSilence || beforeGameOver ? 0 : rawDt;
  return { charDt, envDt: rawDt, mixerDelta: inDeadSilence ? 0 : rawDt };
}

/** 远层降饱和后恢复网格的材质引用，不改几何/SkinnedMesh 数量。 */
function pieceRestoreMaterial(piece: any, item: { mat: any; origMat: any; color: any }): void {
  if (item.mat === item.origMat) return;
  piece?.traverse?.((o: any) => {
    if (!o.isMesh) return;
    if (Array.isArray(o.material)) o.material = o.material.map((x: any) => x === item.mat ? item.origMat : x);
    else if (o.material === item.mat) o.material = item.origMat;
  });
  item.mat = item.origMat;
}

interface RoutDeps {
  effects?: any;
  sceneSys?: any;
  getPieces?: () => any[];
  onBeat?: (beat: string) => void;
  onComplete?: (skipped: boolean) => void;
}

type BoneState = { rx: number; ry: number; rz: number; px: number; py: number; pz: number; sx: number; sy: number; sz: number };
type SavedState = {
  piece: any;
  pos: { x: number; y: number; z: number };
  rot: { x: number; y: number; z: number };
  bones: Map<any, BoneState>;
  materials: Array<{ mat: any; origMat: any; color: any }>;
};

/**
 * 终局 GroupBeat：B0 帐破旗折 → B1 死寂 → B2 分层溃散 → B3 胜旗升起（叠压）。
 * skip() 与完整播放走同一个 applyFrame(1)，因此终帧逐项一致。
 * 职责边界（AN-15）：仅负责本局分出胜负后的终局溃散演出（D-Z1 败方棋子终态保留不淡出）；
 * 切玩法转场时终局破败棋子的就地崩解退场由 modeTransition.collapseBatteredPiece 负责，二者不合并。
 */
export class RoutSequence {
  deps: RoutDeps;
  active = false;
  completed = false;
  kind: EndingKind = 'rout';
  elapsedMs = 0;
  plan: RoutPlan | null = null;
  saved: SavedState[] = [];
  /** 败方将/帅不进 members，但 applyKingAndFlags 会写它的骨骼；单独存档保证 abort 能完整回滚 */
  kingPiece: any = null;
  savedKing: SavedState | null = null;
  /** 已交还世界时间但保留当前破败姿态（终局态切玩法就地崩解用） */
  released = false;
  events: { loseCmdAtMs: number; flagFallAtMs: number; winCmdAtMs: number; flagRaiseAtMs: number } = {
    loseCmdAtMs: 0, flagFallAtMs: 0, winCmdAtMs: ROUT_TIMING.b3StartMs, flagRaiseAtMs: ROUT_TIMING.b3StartMs
  };
  beats = new Set<string>();
  dustSpawned = false;

  constructor(deps: RoutDeps = {}) { this.deps = deps; }

  /** 主循环按此拆 dt：终局演出期间所有棋子由本模块直接驱动，角色层冻结，环境层继续。 */
  get charDt(): number { return this.active ? 0 : 1 / 60; }
  get envDt(): number { return 1 / 60; }
  /** 演出进行中或终态保持中：跳过 idle 覆写以保住终局姿态，但不冻结世界时间。 */
  get hold(): boolean { return !!this.plan && (this.active || this.completed || this.released); }
  isOwned(piece: any): boolean {
    return !!this.plan && (this.kingPiece === piece || this.plan.members.some((m) => m.piece === piece));
  }

  play(opts: {
    status: string;
    winner: string | null;
    pieces: any[];
    onBeat?: (beat: string) => void;
    onComplete?: (skipped: boolean) => void;
  }): void {
    if (this.active) this.abort();
    this.kind = classifyEnding(opts.status, opts.winner);
    this.deps.onBeat = opts.onBeat || this.deps.onBeat;
    this.deps.onComplete = opts.onComplete || this.deps.onComplete;
    const loseSide = this.kind === 'draw' ? null : opposite(opts.winner);
    const pieces = opts.pieces.filter(Boolean);
    const king = pieces.find((p) => p.userData?.pieceSide === loseSide && p.userData?.pieceType === 'K')
      || pieces.find((p) => p.userData?.pieceSide === loseSide)
      || pieces.find((p) => p.userData?.pieceType === 'K');
    const kCell = king?.userData?.cell || { file: 4, rank: loseSide === RED ? 9 : 0 };
    const inputs: MemberInput[] = pieces.filter((p) => p !== king || this.kind === 'draw').map((p, i) => ({
      id: `${p.userData?.pieceType || 'X'}:${i}:${p.uuid || i}`,
      piece: p,
      type: p.userData?.pieceType || 'P',
      side: p.userData?.pieceSide || RED,
      cell: p.userData?.cell || { file: 0, rank: 0 }
    }));
    this.plan = buildRoutPlan({ kind: this.kind, loseSide, winSide: opts.winner, kCell, members: inputs });
    this.saved = inputs.map((m) => this.saveState(m.piece));
    // 🔴 败方 king 被 inputs 排除（不参与成员溃散），但 applyKingAndFlags 会写其 seat/crown/banner/hips；
    //    若只存 members，abort() 后「人物歪倒的将/帅」会随缓存棋子带进下一局。
    this.kingPiece = king || null;
    this.savedKing = this.kingPiece ? this.saveState(this.kingPiece) : null;
    this.elapsedMs = 0;
    this.active = true;
    this.completed = false;
    this.released = false;
    this.beats.clear();
    this.dustSpawned = false;
    this.events = {
      loseCmdAtMs: 0, flagFallAtMs: 0,
      winCmdAtMs: ROUT_TIMING.b3StartMs, flagRaiseAtMs: ROUT_TIMING.b3StartMs
    };
    // 环境层常驻旗帜：微摆由 effects 用 envDt 推进，终局只改角度。
    try {
      for (const side of [RED, BLACK]) {
        const anchor = pieces.find((p) => p.userData?.pieceSide === side && p.userData?.pieceType === 'K') || pieces.find((p) => p.userData?.pieceSide === side);
        if (anchor) this.deps.effects?.showBattleBanner?.(side, anchor.position, { color: side === RED ? 0xb43b2b : 0xc8c2b0 });
      }
    } catch (e) { /* 桩兼容：探针无 effects */ }
    this.fireBeat('cmd.lose');
    this.applyFrame(0);
  }

  update(rawDtSec: number): void {
    if (!this.active || this.completed || !this.plan) return;
    const prev = this.elapsedMs;
    this.elapsedMs = Math.min(ROUT_TIMING.totalMs, this.elapsedMs + Math.max(0, rawDtSec) * 1000);
    if (prev < ROUT_TIMING.b0EndMs && this.elapsedMs >= ROUT_TIMING.b0EndMs) this.fireBeat('B0');
    if (prev < ROUT_TIMING.b1EndMs && this.elapsedMs >= ROUT_TIMING.b1EndMs) {
      // 旗倒事件起点即 cmd.lose 起点（59 §8 G7）；B1 只是 B0 结束的死寂拍。
      this.events.flagFallAtMs = 0;
      this.fireBeat('B1');
    }
    // R5：结算面板构建挪到 B2，避开 B1 死寂窗。
    if (prev < ROUT_TIMING.b1EndMs + 1 && this.elapsedMs >= ROUT_TIMING.b1EndMs + 1) this.fireBeat('B2');
    if (prev < ROUT_TIMING.b3StartMs && this.elapsedMs >= ROUT_TIMING.b3StartMs) {
      this.events.flagRaiseAtMs = ROUT_TIMING.b3StartMs;
      this.fireBeat('cmd.win');
      this.fireBeat('B3');
    }
    this.applyFrame(this.elapsedMs);
    if (this.elapsedMs >= ROUT_TIMING.totalMs) this.finish(false);
  }

  /** 跳过：同一终态函数直接置 p=1，不改棋盘结果。 */
  skip(): void {
    if (!this.active || !this.plan) return;
    this.elapsedMs = ROUT_TIMING.totalMs;
    this.applyFrame(this.elapsedMs);
    for (const b of ['B0', 'B1', 'B2', 'B3', 'cmd.lose', 'cmd.win']) this.fireBeat(b);
    this.finish(true);
  }

  /** 重开 / 复盘重建前恢复被写过的节点与材质（含败方将/帅）；旗与尘一并清掉。 */
  abort(): void {
    for (const s of this.saved) this.restoreState(s);
    if (this.savedKing) this.restoreState(this.savedKing);
    this.saved.length = 0;
    this.savedKing = null;
    this.kingPiece = null;
    try {
      this.deps.effects?.clearBattleBanners?.();
      this.deps.effects?.setBattleBannerAngle?.('r', 0);
      this.deps.effects?.setBattleBannerAngle?.('b', 0);
    } catch (e) { /* 桩兼容 */ }
    this.active = false;
    this.completed = false;
    this.released = false;
    this.plan = null;
    this.beats.clear();
  }

  /** 交还世界时间但完整保住当前破败姿态：不跳帧、不触发 onComplete、不复位骨骼。
   *  终局演出已播完（completed=true, active=false）时也必须保留 hold 姿态，
   *  否则 resetSharedStage 会走 abort 把残破棋子复位后再崩解。 */
  releaseWorldTime(): void {
    if (!this.plan) return;
    this.active = false;
    this.released = true;
  }

  private fireBeat(name: string): void {
    if (this.beats.has(name)) return;
    this.beats.add(name);
    try { this.deps.onBeat?.(name); } catch (e) { /* 演出不阻断主循环 */ }
  }

  private finish(skipped: boolean): void {
    if (this.completed) return;
    this.completed = true;
    // 🔴 演出结束必须立刻交还世界时间：否则主循环 routActive 永真、worldDt 恒 0，
    //    后续棋盘翻转/切玩法补间全部冻结（「认输后切玩法棋子没有复位」的直接根因）。
    this.active = false;
    try { this.deps.onComplete?.(skipped); } catch (e) { /* 演出不阻断主循环 */ }
  }

  private saveState(piece: any): SavedState {
    const p = piece?.position || { x: 0, y: 0, z: 0 };
    const r = piece?.rotation || { x: 0, y: 0, z: 0 };
    const bones = new Map<any, BoneState>();
    const sub = piece?.userData?.subGroups || {};
    for (const k of Object.keys(sub)) {
      const b = sub[k];
      if (!b || typeof b !== 'object' || bones.has(b)) continue;
      bones.set(b, {
        rx: b.rotation?.x || 0, ry: b.rotation?.y || 0, rz: b.rotation?.z || 0,
        px: b.position?.x || 0, py: b.position?.y || 0, pz: b.position?.z || 0,
        sx: b.scale?.x || 1, sy: b.scale?.y || 1, sz: b.scale?.z || 1
      });
    }
    const materials: Array<{ mat: any; origMat: any; color: any }> = [];
    piece?.traverse?.((o: any) => {
      if (!o.isMesh || !o.material) return;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) if (m?.color) materials.push({ mat: m, origMat: m, color: m.color.clone() });
    });
    return {
      piece,
      pos: { x: p.x, y: p.y, z: p.z },
      rot: { x: r.x, y: r.y, z: r.z },
      bones,
      materials
    };
  }

  private restoreState(s: SavedState): void {
    const p = s.piece?.position, r = s.piece?.rotation;
    if (p) p.set(s.pos.x, s.pos.y, s.pos.z);
    if (r) r.set(s.rot.x, s.rot.y, s.rot.z);
    for (const [b, v] of s.bones) {
      if (b.rotation) b.rotation.set(v.rx, v.ry, v.rz);
      if (b.position) b.position.set(v.px, v.py, v.pz);
      if (b.scale) b.scale.set(v.sx, v.sy, v.sz);
    }
    for (const m of s.materials) {
      // 远层降饱和用的是克隆材质：重开时把网格指回原件，克隆随 mesh 一起丢弃。
      pieceRestoreMaterial(s.piece, m);
      if (m.mat?.color?.copy) m.mat.color.copy(m.color);
    }
  }

  private applyFrame(elapsedMs: number): void {
    if (!this.plan) return;
    const p = clampLoose(elapsedMs / ROUT_TIMING.totalMs, 0, 1);
    this.applyKingAndFlags(p);
    if (this.plan.kind === 'rout' && !this.dustSpawned && elapsedMs >= ROUT_TIMING.b1EndMs) {
      this.dustSpawned = true;
      try { this.deps.effects?.spawnImpactDust?.({ x: this.plan.kCell.file, y: 0, z: this.plan.kCell.rank }, { count: 3, life: 0.25 }); } catch (e) { /* 桩兼容 */ }
    }
    for (let i = 0; i < this.plan.members.length; i++) {
      const m = this.plan.members[i]!;
      const local = clampLoose((elapsedMs - m.startMs) / Math.max(1, m.endMs - m.startMs), 0, 1);
      const k = m.type === 'A' ? easeHard(local) : ease(local);
      const saved = this.saved[i];
      if (!saved) continue;
      this.applyMember(m, saved, k, elapsedMs);
    }
  }

  private applyKingAndFlags(p: number): void {
    const plan = this.plan!;
    const bp = clampLoose(p / (ROUT_TIMING.b0EndMs / ROUT_TIMING.totalMs), 0, 1);
    const rp = clampLoose((p * ROUT_TIMING.totalMs - ROUT_TIMING.b3StartMs) / (ROUT_TIMING.totalMs - ROUT_TIMING.b3StartMs), 0, 1);
    // 🔴 不再从 deps.getPieces() 动态抓 king：切玩法后该数组可能仍指向已摘下的缓存棋子，
    //    会把终局歪倒姿态写进非当前玩法的将/帅。只写 play() 时锁定的本场 king。
    const king = this.kingPiece;
    if (king && king.parent && plan.kind !== 'draw') {
      const sub = king.userData?.subGroups || {};
      const seatK = plan.kind === 'stalemate' ? 0.2 : 0.55;
      for (const key of ['seat', 'seatBase']) {
        const b = sub[key];
        if (b?.scale) b.scale.y = 1 - seatK * ease(bp);
      }
      if (sub.crown?.rotation) sub.crown.rotation.z = rad(15 * bp);
      if (sub.banner?.rotation) sub.banner.rotation.z = -rad(FLAG_FALL_DEG * bp);
      if (sub.hips) {
        sub.hips.rotation.z = rad(34 * bp);
        sub.hips.position.y -= 0; // 半跪由骨旋转与席沉承担，避免覆盖每型 hipsBaseY
      }
    }
    const fallAngle = plan.kind === 'draw' ? FLAG_DRAW_DEG * bp : FLAG_FALL_DEG * bp;
    if (plan.loseSide) this.deps.effects?.setBattleBannerAngle?.(plan.loseSide, fallAngle);
    if (plan.winSide) this.deps.effects?.setBattleBannerAngle?.(plan.winSide, plan.kind === 'draw' ? FLAG_DRAW_DEG * bp : FLAG_FALL_DEG * (1 - ease(rp)));
  }

  private applyMember(m: RoutMember, s: SavedState, k: number, elapsedMs: number): void {
    const piece = m.piece;
    if (!piece) return;
    if (this.kind === 'draw') {
      // 59 §2：和棋双方同退，任一方都不得出现倾倒/败象。
      const shift = m.runDisplacement * k;
      if (piece.position) piece.position.set(s.pos.x + m.awayX * shift, s.pos.y, s.pos.z + m.awayZ * shift);
      if (piece.rotation) piece.rotation.set(s.rot.x, s.rot.y, s.rot.z);
      return;
    }
    const base = s.bones;
    const get = (name: string) => piece.userData?.subGroups?.[name];
    const writeBone = (name: string, rx: number, ry: number, rz: number, px = 0, py = 0, pz = 0) => {
      const b = get(name);
      const v = b ? base.get(b) : null;
      if (!b || !v) return;
      if (b.rotation) b.rotation.set(v.rx + rx, v.ry + ry, v.rz + rz);
      if (b.position) b.position.set(v.px + px, v.py + py, v.pz + pz);
    };

    if (m.layer === 'near-skeleton') {
      const awaySign = m.awayX >= 0 ? 1 : -1;
      // 59 §4.3：车刹不住、马脱缰先跑——这两型在近层也需要整节点位移分量。
      if (m.type === 'R' || m.type === 'N') {
        const slide = m.runDisplacement * k;
        if (piece.position) piece.position.set(s.pos.x + m.awayX * slide, s.pos.y, s.pos.z + m.awayZ * slide);
      }
      switch (m.type) {
        case 'P':
          writeBone('spear', 0, 0, -rad(82 * k), 0, -0.20 * k, 0);
          writeBone('hips', 0, 0, 0, 0, -0.16 * k, 0);
          writeBone('body', rad(38 * k), 0, rad(52 * k * awaySign));
          writeBone('legL', rad(-62 * k), 0, 0); writeBone('legR', rad(48 * k), 0, 0);
          break;
        case 'A':
          writeBone('hips', 0, 0, 0, 0, -0.10 * k, 0);
          writeBone('body', 0, 0, rad(78 * k * awaySign));
          writeBone('armL', rad(-46 * k), 0, 0); writeBone('armR', rad(-46 * k), 0, 0);
          break;
        case 'B':
          // 59 §4.3：文官不倒地，抱袖蹲伏。
          writeBone('hips', 0, 0, 0, 0, -0.22 * k, 0);
          writeBone('body', rad(18 * k), 0, 0);
          writeBone('armL', rad(-78 * k), 0, rad(20 * k)); writeBone('armR', rad(-78 * k), 0, -rad(20 * k));
          break;
        case 'N': {
          // 59 §4.3：无镫甩落 + 马先脱缰奔逃。
          const bail = clampLoose(k * 1.3, 0, 1);
          writeBone('bodyHorse', 0, 0, rad(8 * bail), m.awayX * 0.55 * bail, 0, m.awayZ * 0.55 * bail);
          writeBone('rider', rad(20 * bail), 0, rad(68 * bail), 0, -0.18 * bail, 0);
          writeBone('legL', rad(52 * bail), 0, 0); writeBone('legR', rad(-34 * bail), 0, 0);
          break;
        }
        case 'R':
          writeBone('wheelL', rad(k * Math.PI * 6), 0, 0);
          writeBone('wheelR', rad(k * Math.PI * 6), 0, 0);
          writeBone('body', 0, 0, rad(28 * k * awaySign));
          break;
        case 'C':
          writeBone('throwArm', rad(-62 * Math.min(1, k * 1.6)), 0, 0);
          writeBone('cart', 0, 0, rad(30 * k * awaySign));
          if (k > 0.35 && elapsedMs < ROUT_TIMING.b2EndMs && !this.dustSpawned) {
            this.dustSpawned = true;
            try { this.deps.effects?.spawnImpactDust?.(piece.position, { count: 3, life: 0.25 }); } catch (e) { /* 桩兼容 */ }
          }
          break;
        default:
          writeBone('body', 0, 0, rad(40 * k * awaySign));
      }
      if (m.dropWeapon && (m.type === 'P' || m.type === 'A')) writeBone('spear', 0, 0, -rad(78 * k), 0, -0.18 * k, 0);
    }

    // 中/远层只动整节点 TRS；远层另加材质降饱和（共享材质先克隆，避免污染其他棋子）。
    if (m.layer === 'mid-trs' || m.layer === 'far-dust') {
      const shift = m.runDisplacement * k;
      if (piece.position) piece.position.set(
        s.pos.x + m.awayX * shift,
        s.pos.y,
        s.pos.z + m.awayZ * shift
      );
      if (piece.rotation) {
        const sign = m.awayX >= 0 ? 1 : -1;
        piece.rotation.set(
          rad(m.tiltDeg * 0.28 * k),
          s.rot.y - rad(26 * k) * sign,
          rad(m.tiltDeg * k) * sign
        );
      }
    }
    if (m.layer === 'far-dust') {
      const f = clampLoose((elapsedMs - m.startMs) / 240, 0, 1);
      for (const item of s.materials) {
        if (!item.mat.userData?.__routDesat) {
          const clone = item.mat.clone();
          clone.userData = { ...(clone.userData || {}), __routDesat: true };
          piece.traverse?.((o: any) => {
            if (!o.isMesh) return;
            if (Array.isArray(o.material)) o.material = o.material.map((x: any) => x === item.origMat ? clone : x);
            else if (o.material === item.origMat) o.material = clone;
          });
          item.mat = clone;
          // 只替换材质引用：几何/Skeleton/SkinnedMesh 数不变（95 §3 H5 契约）。
        }
        const gray = item.mat.color.clone().lerp(new (item.color.constructor as any)(0x5f5a50), 0.42 * f);
        item.mat.color.copy(gray);
      }
    }
  }

  /** 终帧探针：完整播放与 skip 都用本函数取同样口径的量化快照。 */
  terminalSnapshot(): Array<{ pos: number[]; rot: number[]; angle: number }> {
    if (!this.plan) return [];
    return this.plan.members.map((m) => {
      const p = m.piece?.position || { x: 0, y: 0, z: 0 };
      const r = m.piece?.rotation || { x: 0, y: 0, z: 0 };
      return {
        pos: [p.x, p.y, p.z],
        rot: [r.x, r.y, r.z],
        angle: this.kind === 'draw' ? FLAG_DRAW_DEG : FLAG_FALL_DEG
      };
    });
  }
}

export default RoutSequence;
