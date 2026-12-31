/* ==========================================================================
 * qin-chess-3d · src/audio/sampleBank.ts
 * 秦风 · 采样加载管线（C4：sample / sampleLoop 指令的数据源）
 *
 * 设计引用: docs/design/audio/piece-sfx-design.md §4.2（采样/合成混合策略）
 *
 * 职责:
 *   - SAMPLE_MANIFEST 采样清单（key → 资源 URL；现已登记 44 个战场采样：
 *     29 foley + 12 vox + 3 ambient loop。其中原始 29 条为离线物理建模合成干声，
 *     另 Sprint1 新增 9 条真实录音、Sprint2 新增 6 条真实录音，见下方清单注释）
 *   - 加载：init 时 `preloadCoreSamples()` **核心集后台分批预载且不 await**（不阻塞首帧/首次交互）；
 *     ambient 3 条仅环境音开启时由 `_mountSampleBed` 按需加载；
 *     R/C 6 条大体积 MP3 空闲补载（受 12MB PCM 预算保护，失败静默降级）
 *   - Foley 采样未加载 → 由 executeInst 回退程序化积木；Vocal 采样未加载 →
 *     静默跳过（不降级为合成，避免电子音破功）
 *
 * ⚠️ 加载策略红线：触发点 `getSample()` 是**同步读缓存**（见 sfx.ts），首次触发若未
 *    就绪即静默丢失；且音频序列走 ctx 绝对时间锚定（ADR-4）等不及异步解码。
 *    故**不得**改为纯懒加载，必须保持核心集后台预载 + 扩展集空闲补载。
 *
 * 依赖: 无（仅持 AudioContext 引用，由 sfx.js init() 时 bind）
 * ========================================================================== */

/** 采样内存预算：解码 PCM 上限。
 *
 *  ⚠️ 数值沿革（勿再引用旧值）：
 *   - 历史：piece-sfx-design §5.1 原估 ≤6MB → 实际 8.1MB → 上调至 12MB；2026-09-10 实测 44 条解码
 *     37.605MB（313.4%，严重超闸）。
 *   - 2026-12-31 深度分析 P4 整改后换算：裁剪 rook.idle（18.42→0.61MB）/ cannon.move（5.87→0.49MB）/
 *     cannon.capture（4.56→0.49MB）三条最响段 + 32k mono 后，**44 条解码总量 ≈ 10.29MiB（约 10.79MB，
 *     占 12MiB 预算 85.8%）**，44/44 可全部装下（无静默跳过）。
 *   - 预算口径：解码后 PCM float32 = 帧数 × 声道 × 4B；`scripts/check-audio-budget.mjs` 独立按
 *     文件头（WAV fmt/data、MP3 帧头）复算并断言不超 `MAX_SAMPLE_BYTES`，防再次悄然增长。
 *   🔴 门禁：`node scripts/run-gates.mjs` 的 check-audio-budget 不通过即禁止合入。
 *  移动端可在 init 时按 navigator.deviceMemory 下调。 */
export const MAX_SAMPLE_BYTES = 12 * 1024 * 1024;

/** 采样清单：key → 相对站点根的资源 URL。
 *
 *  资产来源说明（诚实标注）：清单内 **原始 29 条**（foley17 + vox9 + ambient3，均 WAV）
 *  由离线物理建模合成产出（模态叠加 / 颗粒堆叠 / 声门源 + 共振峰轨迹），**不是实地录音**；全部为
 *  「干声」，房间感统一由引擎石殿 Convolver（1.5s IR，design §0.1）负责，避免
 *  双重混响糊成一团。用户后续如有真实录音，同名替换即可热接管，无需改代码
 *  （前提：`/assets/*` 走 must-revalidate 而非 immutable，见 `_headers`）。
 *
 *  预算：单文件 ≤MAX_SAMPLE_BYTES，解码总量 ≤MAX_SAMPLE_BYTES（12MiB，闸门；由 check-audio-budget 断言）。
 *  ⚠️ 实测（2026-12-31 P4 整改后，44 条清单口径）：解码 float32 ≈ 10.29MiB（85.8%），
 *   全部可载入不再静默跳过。旧值 37.605MB（313.4%）为整改前档案（三条大 MP3 裁剪/降采样换算见下）。
 *    · foley  29 条（17 合成 ≤0.5s@32k + Sprint1 6 条 + Sprint2 6 条：3 条 MP3 + 3 条裁剪 32k mono WAV）
 *    · vox    12 条（9 合成 ≤1.15s@32k + Sprint1 3 条）
 *    · ambient 3 条（8.0s@22k mono 无缝循环床，各 0.673MB）
 *  换算表（P4）：foley.rook.idle 50.3s/48k stereo→5.0s/32k mono（18.42→0.61MB）/
 *  foley.cannon.move 16.0s→4.0s（5.87→0.49MB）/ foley.cannon.capture 27.1s→4.0s（4.56→0.49MB）。
 *
 *  Sprint1 真实录音（K/P/A 九事件）：来源 Kenney.nl CC0 整包（ui-audio / sci-fi-sounds /
 *  impact-sounds / rpg-audio / voiceover-pack-fighter），经解码（OGG→WAV）统一为
 *  32k mono PCM16、峰值 -3dBFS、时长裁剪到 idle 0.1-0.4s / move 0.4-0.8s / capture
 *  0.6-1.0s。新增 9 key（vox.king.idle / vox.king.capture / vox.advisor.capture /
 *  foley.king.move / foley.pawn.idle / foley.pawn.move / foley.pawn.capture /
 *  foley.advisor.idle / foley.advisor.move），磁盘合计 ~0.84MB。CC0 协议记录见
 *  assets/audio/ATTRIBUTION.md。详见 docs/design/audio/sprint1-real-sfx-integration.md。
 *
 *  Sprint2 真实录音（R/C 六事件）：来源 Freesound.org CC0 预览（mp3），新增 6 key
 *  （foley.rook.idle/move/capture / foley.cannon.idle/move/capture）。CC0 协议记录见
 *  ATTRIBUTION.md。详见 qa/probes/audio/freesound-fetch.mjs（拉取脚本，gitignore 不入库）。
 */
export const SAMPLE_MANIFEST: Record<string, string> = {
  /* ---- Foley：材质接触（决定「是什么在动」）---- */
  'foley.step.light':   'assets/audio/foley/step_light.wav',    // 兵/仕 轻甲踏沙
  'foley.step.heavy':   'assets/audio/foley/step_heavy.wav',    // 帅/象 重甲踏地
  'foley.hoof':         'assets/audio/foley/hoof.wav',          // 马 蹄铁三连
  'foley.wheel':        'assets/audio/foley/wheel.wav',         // 车/炮 木轮碾地辚辚
  'foley.armor':        'assets/audio/foley/armor.wav',         // 甲片簇 + 余韵
  'foley.cloth':        'assets/audio/foley/cloth.wav',         // 布帛/丝帛摩挲
  'foley.whoosh.light': 'assets/audio/foley/whoosh_light.wav',  // 戈/剑 破空
  'foley.whoosh.heavy': 'assets/audio/foley/whoosh_heavy.wav',  // 钺/车戈/王剑 破空
  'foley.clash.bronze': 'assets/audio/foley/clash_bronze.wav',  // 青铜交击（BAR/BELL）
  'foley.clash.iron':   'assets/audio/foley/clash_iron.wav',    // 铁箍交击（IRON，最暗）
  'foley.clash.blade':  'assets/audio/foley/clash_blade.wav',   // 短剑/戟 交击（最亮）
  'foley.thud.light':   'assets/audio/foley/thud_light.wav',    // 轻甲命中闷击
  'foley.thud.heavy':   'assets/audio/foley/thud_heavy.wav',    // 重甲命中闷击
  'foley.stone.crush':  'assets/audio/foley/stone_crush.wav',   // 炮 石弹落地碎裂
  'foley.wood.creak':   'assets/audio/foley/wood_creak.wav',    // 炮 木车吱呀
  'foley.drum.war':     'assets/audio/foley/war_drum.wav',      // 落位战鼓（圆膜本征模）
  'foley.land.heavy':   'assets/audio/foley/land_heavy.wav',    // 重量落地

  /* ---- Foley：Sprint1 真实录音（K/P/A · Kenney.nl CC0 整包）---- */
  'foley.king.move':    'assets/audio/foley/king.move.wav',      // 步辇（木轮辚辚）
  'foley.pawn.idle':    'assets/audio/foley/pawn.idle.wav',      // 戈柄轻叩盾面（木+金属）
  'foley.pawn.move':    'assets/audio/foley/pawn.move.long.wav', // 皮靴踏地 + 甲片摩擦（双段拼接拉长）
  'foley.pawn.capture': 'assets/audio/foley/pawn.capture.wav',   // 戈劈砍破空 + 盾格金属
  'foley.advisor.idle': 'assets/audio/foley/advisor.idle.wav',   // 剑鞘轻碰
  'foley.advisor.move': 'assets/audio/foley/advisor.move.long.wav', // 护卫碎步（双段拼接拉长）

  /* ---- Foley：Sprint2 真实录音（R/C · Freesound CC0）---- */
  // 2026-12-31 深度分析 P4 整改：三条超大采样裁剪为最响段 + 32k mono PCM16 WAV（原为长时 MP3）：
  // rook.idle 50.3s→5.0s（18.42→0.61MB 解码）、cannon.move 16.0s→4.0s（5.87→0.49MB）、
  // cannon.capture 27.1s→4.0s（4.56→0.49MB）；原 MP3 留旧账于 git 历史，文件名同源替换。
  'foley.rook.idle':    'assets/audio/foley/rook.idle.wav',       // 车·轮轴吱呀（Freesound CC0 #662519，裁剪 5s/32k mono）
  'foley.rook.move':    'assets/audio/foley/rook.move.mp3',       // 车·轮滚（Freesound BY #44230）
  'foley.rook.capture': 'assets/audio/foley/rook.capture.mp3',    // 车·急刹/撞击（Freesound BY #429166）
  'foley.cannon.idle':  'assets/audio/foley/cannon.idle.mp3',     // 炮·木架吱呀（Freesound CC0 #151886）
  'foley.cannon.move':  'assets/audio/foley/cannon.move.wav',     // 炮·推行（Freesound CC0 #406192，裁剪 4s/32k mono）
  'foley.cannon.capture':'assets/audio/foley/cannon.capture.wav', // 炮·巨石落地（Freesound CC0 #369981，裁剪 4s/32k mono）

  /* ---- Vocal：人声/兽声（决定「谁在动、情绪如何」·拟真突破关键）---- */
  'vox.shout.kill':     'assets/audio/vox/shout_kill.wav',      // 「杀！」九人齐吼（A2）
  'vox.shout.charge':   'assets/audio/vox/shout_charge.wav',    // 冲锋嘶吼（A0）
  'vox.shout.drive':    'assets/audio/vox/shout_drive.wav',     // 车·御者「驾！」（M1）
  'vox.shout.fire':     'assets/audio/vox/shout_fire.wav',      // 炮·「放！」（发射瞬间）
  'vox.shout.heave':    'assets/audio/vox/shout_heave.wav',     // 号子「嘿！/起！」（M1）
  'vox.king.roar':      'assets/audio/vox/king_roar.wav',       // 帅·低沉一喝（A2）
  'vox.horse.neigh':    'assets/audio/vox/horse_neigh.wav',     // 冲锋马嘶（A0）
  'vox.horse.snort':    'assets/audio/vox/horse_snort.wav',     // 响鼻（idle）
  'vox.breath':         'assets/audio/vox/breath.wav',          // 待机呼吸

  /* ---- Vocal：Sprint1 真实录音（K/P/A · Kenney.nl CC0 整包）---- */
  'vox.king.idle':      'assets/audio/vox/king.idle.wav',        // 帅旗猎猎 + 低沉呼吸
  'vox.king.capture':   'assets/audio/vox/king.capture.wav',     // 帅旗前指 + 一喝
  'vox.advisor.capture':'assets/audio/vox/advisor.capture.wav', // 战吼 + 劈砍

  /* ---- Ambient：8s 无缝循环床 ---- */
  'ambient.loop.wind':  'assets/audio/ambient/wind_loop.wav',   // 风沙席卷
  'ambient.loop.crowd': 'assets/audio/ambient/crowd_loop.wav',  // 远处军阵嗡鸣
  'ambient.loop.drum':  'assets/audio/ambient/drum_loop.wav'    // 远处行军鼓点
};

let _ctx: any = null;
const _cache = new Map<string, AudioBuffer>();
const _state = new Map<string, 'pending' | 'loaded' | 'failed'>();
const _inflight = new Map<string, Promise<AudioBuffer | null>>();
/** 已解码 PCM 累计字节（预算闸门：超预算后续采样静默跳过，不抛错） */
let _bytes = 0;

/** 绑定 AudioContext（sfx.js init() 时调用） */
export function bindSampleContext(ctx: any): void {
  _ctx = ctx;
}

/** 采样是否已加载 */
export function hasSample(key: string): boolean {
  return _cache.has(key);
}

/** 获取已解码采样（未加载/失败返回 null → 调用方静默回退） */
export function getSample(key: string): AudioBuffer | null {
  return _cache.get(key) || null;
}

/** 采样加载状态：'pending' | 'loaded' | 'failed' */
export function sampleState(key: string): string {
  return _state.get(key) || 'pending';
}

/**
 * 懒加载单个采样（幂等：并发去重；失败静默置 failed 返回 null）。
 * 仅当有 URL、有 ctx、运行环境支持 fetch + decodeAudioData 时才真正拉取。
 */
export async function loadSample(key: string): Promise<AudioBuffer | null> {
  const url = SAMPLE_MANIFEST[key];
  if (!url) {
    _state.set(key, 'failed');
    return null;
  }
  if (_cache.has(key)) return _cache.get(key)!;
  if (_inflight.has(key)) return _inflight.get(key)!;
  if (!_ctx || typeof fetch !== 'function' || typeof _ctx.decodeAudioData !== 'function') {
    _state.set(key, 'failed');
    return null;
  }

  const p = (async (): Promise<AudioBuffer | null> => {
    try {
      if (_bytes >= MAX_SAMPLE_BYTES) throw new Error('采样内存预算已满');
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_SAMPLE_BYTES) throw new Error('sample 超预算');
      const audio = await _ctx.decodeAudioData(buf);
      // 解码后 PCM 体积 = 帧数 × 声道 × 4B(float32)，累计闸门（design §5.1 ≤6MB）
      const decoded = audio.length * audio.numberOfChannels * 4;
      if (_bytes + decoded > MAX_SAMPLE_BYTES) throw new Error('采样内存预算已满');
      _bytes += decoded;
      _cache.set(key, audio);
      _state.set(key, 'loaded');
      return audio;
    } catch (e) {
      // 失败静默降级：不抛错、不打断游戏流程；但记录上下文便于 QA 真机自检
      // （key + url + 原始错误）。采样缺失时由 executeInst 自动回退程序化/Foley，
      // 或 Vocal 静默跳过，不影响战斗进程。
      console.warn('[AUDIO:sampleBank] 采样加载失败（降级回退）', key, url, (e as Error).message);
      _state.set(key, 'failed');
      return null;
    }
  })();

  _inflight.set(key, p);
  try {
    return await p;
  } finally {
    _inflight.delete(key);
  }
}

/** 批量预加载（keys 缺省 = 全清单）。
 *  优先级：ambient 循环床优先（进场即需常驻），再 vox（拟真突破关键），最后 foley
 *  （未到位期间有程序化 fallback 兜底，可最后落地）。
 *  加载改为「分批并行」（每批 6 条 Promise.all），避免逐条 await 在软件解码/
 *  弱网下被拖成 20s+；单条失败静默，不阻断其余。
 */
export async function preloadSamples(keys?: string[]): Promise<void> {
  const all = keys || Object.keys(SAMPLE_MANIFEST);
  const rank = (k: string): number =>
    k.startsWith('ambient.') ? 0 : (k.startsWith('vox.') ? 1 : 2);
  const ks = all.slice().sort((a, b) => rank(a) - rank(b));
  const BATCH = 6;
  for (let i = 0; i < ks.length; i += BATCH) {
    const batch = ks.slice(i, i + BATCH);
    await Promise.all(batch.map(k => loadSample(k).catch(() => null)));
  }
}

export type SampleGroup = 'core' | 'ambient' | 'heavy';

/** 6 条 R/C 大体积 MP3（单条解码可达 18MB，超 12MB PCM 预算；仅空闲补载） */
export const HEAVY_SAMPLE_KEYS: readonly string[] = [
  'foley.rook.idle', 'foley.rook.move', 'foley.rook.capture',
  'foley.cannon.idle', 'foley.cannon.move', 'foley.cannon.capture'
];
/** 核心集：除 ambient（开关门控）与 heavy（空闲补载）外的全部采样 */
export const CORE_SAMPLE_KEYS: readonly string[] = Object.keys(SAMPLE_MANIFEST)
  .filter(k => !k.startsWith('ambient.') && !HEAVY_SAMPLE_KEYS.includes(k));

export function sampleKeysOf(group: SampleGroup): string[] {
  if (group === 'ambient') return Object.keys(SAMPLE_MANIFEST).filter(k => k.startsWith('ambient.'));
  if (group === 'heavy') return HEAVY_SAMPLE_KEYS.slice();
  return CORE_SAMPLE_KEYS.slice();
}

/** 核心集后台分批预载；扩展集（heavy）空闲补载，ambient 由环境音开关按需加载 */
export async function preloadCoreSamples(): Promise<void> {
  await preloadSamples(CORE_SAMPLE_KEYS.slice());
  const idle: (cb: () => void) => void = (globalThis as any).requestIdleCallback
    ? (cb: () => void) => (globalThis as any).requestIdleCallback(cb, { timeout: 3000 })
    : (cb: () => void) => setTimeout(cb, 1200);
  idle(() => { void preloadSamples(HEAVY_SAMPLE_KEYS.slice()); });
}

/** 加载统计（诊断/日志用） */
export function sampleStats(): { total: number; loaded: number; failed: number; bytes: number } {
  let loaded = 0, failed = 0;
  for (const k of Object.keys(SAMPLE_MANIFEST)) {
    const s = _state.get(k);
    if (s === 'loaded') loaded++;
    else if (s === 'failed') failed++;
  }
  return { total: Object.keys(SAMPLE_MANIFEST).length, loaded, failed, bytes: _bytes };
}

/** 清空缓存（测试/热更新用） */
export function clearSamples(): void {
  _cache.clear();
  _state.clear();
  _inflight.clear();
  _bytes = 0;
}
