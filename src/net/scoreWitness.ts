/**
 * scoreWitness.ts —— A-N1 观战端「双端 score 一致才记账」见证与账本
 *
 * 威胁：观战端收到的是房主单方快照，快照内 records 与 scoreDigest 自洽并不能证明记录真实
 * （房主可整单伪造战绩）。修法：观战端不直接采信快照里新增的战绩记录，而是挂为候选；
 * 只有收到对局双方（host 与 guest）各自发出的 score 帧且两方 digest 相同，并等于候选
 * 记录重算的摘要时，才把这批记录提交记账；两方 digest 不一致或与候选不符 → 停局。
 * 历史首份快照（本地尚无已确认记录时）无可对账基线，按现状接受（P2P 无权威边界）。
 *
 * 纯逻辑：零 DOM / 零 three；供 main 薄壳调用与门禁行为断言。
 */
import { sameGameRecord, scoreDigest, type GameRecord } from './match.ts';

export type ScoreWitnessVerdict =
  | { kind: 'pending' }
  | { kind: 'agree'; digest: string }
  | { kind: 'diverge'; hostDigest: string; guestDigest: string };

/** 按局收集 host/guest 两方的 score 摘要；两方齐备时判定一致/分叉。 */
export class ScoreWitness {
  private sides = new Map<number, { host?: string; guest?: string }>();

  observe(gameIndex: number, from: 'host' | 'guest', digest: string): ScoreWitnessVerdict {
    const rec = this.sides.get(gameIndex) ?? {};
    rec[from] = digest;
    this.sides.set(gameIndex, rec);
    if (rec.host !== undefined && rec.guest !== undefined) {
      if (rec.host === rec.guest) return { kind: 'agree', digest: rec.host };
      return { kind: 'diverge', hostDigest: rec.host, guestDigest: rec.guest };
    }
    return { kind: 'pending' };
  }

  hasAgreed(gameIndex: number): string | null {
    const rec = this.sides.get(gameIndex);
    if (!rec || rec.host === undefined || rec.guest === undefined || rec.host !== rec.guest) return null;
    return rec.host;
  }

  reset(): void { this.sides.clear(); }
}

export type SpectatorLedgerResult =
  | { action: 'ok' }
  | { action: 'commit'; records: GameRecord[] }
  | { action: 'halt'; reason: string };

function cloneRecord(r: GameRecord): GameRecord {
  return {
    gameIndex: r.gameIndex, startFen: r.startFen,
    moves: r.moves.map(m => ({ from: { ...m.from }, to: { ...m.to } })),
    end: { ...r.end }
  };
}

/**
 * 观战端战绩账本：proposeSnapshot 收房主快照候选，observeScore 收双端 score；
 * 只在「双端 score 一致 ∧ 与候选重算摘要一致」时返回 commit（由调用方写入 MatchSession）。
 */
export class SpectatorScoreLedger {
  private witness = new ScoreWitness();
  private agreedByGame = new Map<number, string>();
  private candidate: GameRecord[] | null = null;

  /** 收到一份房主快照的完整 records（含已确认前缀 + 可能新增局）。 */
  proposeSnapshot(
    confirmed: ReadonlyArray<GameRecord>,
    snapshotRecords: ReadonlyArray<GameRecord>
  ): SpectatorLedgerResult {
    if (snapshotRecords.length < confirmed.length) {
      return { action: 'halt', reason: '快照战绩少于已确认记录' };
    }
    for (let i = 0; i < confirmed.length; i++) {
      if (!sameGameRecord(confirmed[i]!, snapshotRecords[i]!)) {
        return { action: 'halt', reason: `快照战绩与已确认记录不一致（局号 ${confirmed[i]!.gameIndex}）` };
      }
    }
    this.candidate = snapshotRecords.map(cloneRecord);
    return this.tryCommit(confirmed);
  }

  /** 收到一帧 score（from 为 host 或 guest，来源已由席位门禁校验）。 */
  observeScore(
    gameIndex: number, from: 'host' | 'guest', digest: string,
    confirmed: ReadonlyArray<GameRecord>
  ): SpectatorLedgerResult {
    const v = this.witness.observe(gameIndex, from, digest);
    if (v.kind === 'diverge') {
      return { action: 'halt', reason: `战绩分叉：房主 ${v.hostDigest} ≠ 客人 ${v.guestDigest}` };
    }
    if (v.kind === 'agree') {
      this.agreedByGame.set(gameIndex, v.digest);
      return this.tryCommit(confirmed);
    }
    return { action: 'ok' };
  }

  reset(): void {
    this.witness.reset();
    this.agreedByGame.clear();
    this.candidate = null;
  }

  private tryCommit(confirmed: ReadonlyArray<GameRecord>): SpectatorLedgerResult {
    const cand = this.candidate;
    if (!cand || cand.length <= confirmed.length) return { action: 'ok' };
    for (let i = 0; i < confirmed.length; i++) {
      if (!sameGameRecord(confirmed[i]!, cand[i]!)) {
        return { action: 'halt', reason: `候选战绩与已确认记录不一致（局号 ${confirmed[i]!.gameIndex}）` };
      }
    }
    const last = cand[cand.length - 1]!;
    const agreed = this.agreedByGame.get(last.gameIndex);
    if (!agreed) return { action: 'ok' };   // 等双端 score 帧
    if (scoreDigest(cand) !== agreed) {
      return { action: 'halt', reason: '候选战绩与双端 score 摘要不一致' };
    }
    return { action: 'commit', records: cand };
  }
}
