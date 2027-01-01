/**
 * gate-groups.mjs —— 门禁清单单一登记（T-06）
 *
 * 每项：{ file, how: 'direct' | 'esbuild', groups: [...] }
 *   - direct : node scripts/<file>
 *   - esbuild: node scripts/run-esbuild.mjs scripts/<file>（脚本直接 import src/**\/*.ts，跨 Node 版本可用）
 * 顺序 = 原 check:contract 的 39 步顺序（一字不动） + 2026-12-27 T-02/T-03/T-04/T-05 新增 4 个门禁追加在末尾。
 * 分组用于按域回归：`node scripts/run-gates.mjs <group...>`（无参数 = 全量）。
 * 约定：`im` 分组必须与旧 `check:im` 的 16 个脚本集合一致；`check:contract` = 全量。
 */
export const GATES = [
  // ── 原 check:contract 39 步（顺序保留）─────────────────────────────────
  { file: 'check-vendor-version.mjs', how: 'direct', groups: ['meta'] },
  { file: 'check-procrig.mjs', how: 'direct', groups: ['render', 'anim'] },
  { file: 'check-gait.mjs', how: 'direct', groups: ['render', 'anim'] },
  { file: 'check-pawnidle.mjs', how: 'direct', groups: ['render', 'anim'] },
  { file: 'check-followcam.mjs', how: 'direct', groups: ['render', 'ui'] },
  { file: 'check-shadow-distance.mjs', how: 'direct', groups: ['render'] },
  { file: 'check-piece-contract.mjs', how: 'esbuild', groups: ['render', 'anim'] },
  { file: 'check-identity.mjs', how: 'esbuild', groups: ['im'] },
  { file: 'check-identityvault.mjs', how: 'esbuild', groups: ['im'] },
  { file: 'check-chat.mjs', how: 'esbuild', groups: ['im'] },
  { file: 'check-chatsession.mjs', how: 'esbuild', groups: ['im'] },
  { file: 'check-voice.mjs', how: 'esbuild', groups: ['im', 'ui'] },
  { file: 'check-dualchannel.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-room.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-roomlink.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-qr.mjs', how: 'esbuild', groups: ['im', 'ui'] },
  { file: 'check-qrscan.mjs', how: 'esbuild', groups: ['ui'] },
  { file: 'check-transport.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-spectator-sync.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-netdiag.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-ipv6.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-serviceprobe.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-preflight.mjs', how: 'esbuild', groups: ['im', 'net'] },
  { file: 'check-netux.mjs', how: 'esbuild', groups: ['im', 'net', 'ui'] },
  { file: 'check-sw-cache.mjs', how: 'direct', groups: ['meta', 'ui'] },
  { file: 'check-firstload.mjs', how: 'esbuild', groups: ['ui', 'render'] },
  { file: 'check-flip-rules.mjs', how: 'esbuild', groups: ['flip'] },
  { file: 'check-flip-pool.mjs', how: 'esbuild', groups: ['flip'] },
  { file: 'check-flip-chain.mjs', how: 'esbuild', groups: ['flip', 'net'] },
  { file: 'check-flip-move-hash.mjs', how: 'esbuild', groups: ['flip', 'net'] },
  { file: 'check-flip-undo.mjs', how: 'esbuild', groups: ['flip'] },
  { file: 'check-flip-publicview.mjs', how: 'esbuild', groups: ['flip'] },
  { file: 'check-flip-ai-blind.mjs', how: 'esbuild', groups: ['flip'] },
  { file: 'check-flip-defaultscene.mjs', how: 'esbuild', groups: ['flip'] },
  { file: 'check-flip-endgame.mjs', how: 'esbuild', groups: ['flip', 'ui'] },
  { file: 'check-perf-quality.mjs', how: 'esbuild', groups: ['render'] },
  { file: 'check-lazy-resources.mjs', how: 'esbuild', groups: ['render', 'ui'] },
  { file: 'check-mode-stage.mjs', how: 'esbuild', groups: ['flip', 'render'] },
  { file: 'check-mode-transition.mjs', how: 'esbuild', groups: ['flip', 'render'] },
  // ── 2026-12-27 新增（T-02 / T-03 / T-04 / T-05）────────────────────────
  { file: 'check-anim-sot.mjs', how: 'direct', groups: ['anim', 'meta'] },
  { file: 'check-layering.mjs', how: 'direct', groups: ['meta'] },
  { file: 'check-a11y.mjs', how: 'direct', groups: ['ui', 'meta'] },
  { file: 'check-neterror.mjs', how: 'esbuild', groups: ['net', 'meta'] },
  // ── DTLN 通用语音降噪层（独立于玩法/IM/HUD，供语音消息与未来语音通话共用）──
  { file: 'check-denoise.mjs', how: 'esbuild', groups: ['meta'] },
  { file: 'check-voice-queue.mjs', how: 'esbuild', groups: ['ui'] },
  // ── 深度分析 P0：发送方座位绑定 / 陷棋锁尖 / 悔棋人工确认（A1-A5/A7/B1/B2）──
  { file: 'check-wire-binding.mjs', how: 'esbuild', groups: ['net', 'flip'] },
  // ── 深度分析 P4/G3：采样解码预算硬断言（独立 WAV/MP3 头复算）──
  { file: 'check-audio-budget.mjs', how: 'esbuild', groups: ['meta', 'ui'] },
  // ── 深度分析 G1：核心象棋规则引擎独立期望着法表 + 注入负样本 ──
  { file: 'check-xiangqi-rules.mjs', how: 'esbuild', groups: ['meta'] },
  // ── 深度分析 G3/G4：构建体积与 SW 预缓存预算（与 build.mjs 共用 bundle-budget.mjs）──
  { file: 'check-bundle-budget.mjs', how: 'direct', groups: ['meta'] },
  // ── 深度分析 G6：协议解码模糊门禁（变异输入零抛错）──
  { file: 'check-protocol-fuzz.mjs', how: 'esbuild', groups: ['net', 'meta'] },
  // ── 深度分析二轮 S2/S7：发布面收口（_redirects/404.html）+ 安全响应头上提断言 ──
  { file: 'check-publish-surface.mjs', how: 'direct', groups: ['meta'] },
  // ── 深度分析二轮 C1/C2/C3（N3/N2/N5）：陷棋跨回合 flip-intent / 悔棋超时 / 链尖 force 重发 ──
  { file: 'check-flip-cheat.mjs', how: 'esbuild', groups: ['flip', 'net'] },
  // ── 北极星 ② 第一步（A6）：ImRuntime 隔离 + 会话工厂 + canSpeak 注入 + outbox ──
  { file: 'check-imruntime.mjs', how: 'esbuild', groups: ['im', 'meta'] },
  // ── G6 局部：真实双 FlipRuntime 经假传输对打的双端时序剧本（链尖握手/翻牌收敛/越权/换链/resync）──
  { file: 'check-dual-timing.mjs', how: 'esbuild', groups: ['flip', 'net'] },
  // ── S5/S6：sec v3 局级 epoch/轮换/保险箱 + 握手帧 ML-DSA-65 签名 ──
  { file: 'check-signal-v3.mjs', how: 'esbuild', groups: ['net', 'meta'] },
  // ── G6 剩余（逻辑部分）：象棋双端时序剧本（走子收敛/座位门禁/悔棋共识/轮红/观战同步）──
  { file: 'check-dual-xiangqi.mjs', how: 'esbuild', groups: ['net', 'meta'] },
  // ── G6 剩余（视觉 golden）：视觉基线工具纯逻辑门禁（PNG 往返/降采样/比对阈值/基线清单）──
  { file: 'check-visual-golden.mjs', how: 'direct', groups: ['meta'] },
  // ── A9/G3：门禁源码文本锚点预算锁（只降不升；度量 scripts/anchor-audit.mjs）──
  { file: 'check-anchor-budget.mjs', how: 'direct', groups: ['meta'] },
  // ── G8 补充：three 类型垫片 ↔ 源码 THREE.X 使用 ↔ vendor 运行时导出 三方一致性（含 addons）──
  { file: 'check-three-types.mjs', how: 'direct', groups: ['meta', 'render'] }
];
