#!/usr/bin/env node
/**
 * visual-golden.mjs —— GPU 无头浏览器「视觉 golden」基线工具（G6 剩余：视觉回归）
 *
 * 做什么：
 *   - 用「硬件 GPU」无头 Edge（--enable-unsafe-webgpu，独立 profile；断言 adapter 不是软件光栅）
 *     打开在线开发服，把画面驱动到几个**确定的**状态，逐张截图；
 *   - --update：把截图降采样（1280×720 → 640×360，2×2 均值）存为基线（scripts/visual-golden/baselines/）；
 *   - 默认：重新截图并与基线逐像素比对，超过阈值 → 退出码 1（挡住「逻辑全绿但画面坏了」）。
 *
 * 如何做到「确定」（为什么截两次会一样）：
 *   1) 预置 localStorage：关掉 AI（默认人机 AI 会异步回子，截图会飘）；
 *   2) 页面就绪后**接管 rAF**：之后帧不自动跑，由本脚本用固定步长（1000/60 ms）从固定虚拟时刻
 *      T0=1,000,000ms 泵出固定帧数 → tIdle=now/1000 与补间 dt 都是确定的；
 *   3) performance.now 指向同一虚拟时钟（HUD 计时器不再跟墙钟走），计时器起点钉成固定值；
 *   4) 隐藏环境层（光尘/低雾/旗摆：其粒子位置由 Math.random + 累计时间决定，先天不定）；
 *   5) 截图前清空 toast（toast 生命周期走墙钟）；
 *   6) 固定视口 1280×720、deviceScaleFactor=1；adapter 断言硬件 GPU。
 *   注意：以上仅保证**同 GPU/驱动/视口**下逐次可比；换显卡/浏览器版本需 --update 重建基线。
 *
 * 用法：
 *   node scripts/visual-golden.mjs              # 比对（必要时先在线出图）
 *   node scripts/visual-golden.mjs --update     # 重建基线
 *   node scripts/visual-golden.mjs --only=01    # 只跑名字含 01 的镜头
 *   PROBE_BASE=... 可覆盖目标（默认在线开发服，带 ?webgpu=1&debug）
 *
 * 退出码：0 全部在阈值内；1 有镜头超阈 / 出错 / 缺基线。
 * 报告：默认写到系统临时目录 qin-visual-golden-report.json（可用 VGOLD_REPORT 覆盖）。
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_DIR = path.join(ROOT, 'scripts', 'visual-golden', 'baselines');
export const MANIFEST_PATH = path.join(BASELINE_DIR, 'manifest.json');

const EDGE = process.env.VGOLD_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = process.env.PROBE_BASE || 'https://dev.chess.game.iluer.com/?webgpu=1&debug';
export const VIEWPORT = Object.freeze({ width: 1280, height: 720 });
/** 基线降采样因子：截图 1280×720 → 基线 640×360（2×2 均值） */
export const DOWNSCALE = 2;
const STEP_MS = 1000 / 60;
/** 冻结后的虚拟时钟起点（ms）→ tIdle = 1000s，与真实耗时无关 */
const T0 = 1_000_000;
/** HUD 计时器钉死显示 01:05（_timerStart = T0 - 65000） */
const TIMER_OFFSET_MS = 65000;

/** 比对阈值（基线 640×360 口径）。实测：同环境重复截图逐像素一致（全 0）；阈值取「远离 0 但远小于任何可见回归」 */
export const THRESHOLDS = Object.freeze({ meanAbs: 0.5, pctOver24: 0.05, blockMean: 2.5 });

// ---------------------------------------------------------------------------
// PNG 工具（无三方依赖：Node 内置 zlib；只支持 8-bit RGB/RGBA 解码 + RGB 编码）
// ---------------------------------------------------------------------------
export function decodePng(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buf.subarray(0, 8).equals(sig)) throw new Error('not PNG');
  let off = 8, width = 0, height = 0, colorType = 0, bitDepth = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) throw new Error(`unsupported PNG ${bitDepth}/${colorType}`);
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[pos++];
    const line = raw.subarray(pos, pos + stride); pos += stride;
    const dst = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      dst[x] = v;
    }
  }
  return { width, height, bpp, data: out };
}

/** 统一转成 3 通道 RGB Buffer */
export function toRgb(png) {
  if (png.bpp === 3) return { width: png.width, height: png.height, data: png.data };
  const n = png.width * png.height;
  const out = Buffer.alloc(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = png.data[i * 4];
    out[i * 3 + 1] = png.data[i * 4 + 1];
    out[i * 3 + 2] = png.data[i * 4 + 2];
  }
  return { width: png.width, height: png.height, data: out };
}

/** 整数因子降采样（factor×factor 块均值；dim 必须整除 factor） */
export function downscaleRgb(rgb, factor = DOWNSCALE) {
  const { width, height, data } = rgb;
  if (width % factor !== 0 || height % factor !== 0) throw new Error(`无法整除降采样 ${width}x${height}/${factor}`);
  const w = width / factor, h = height / factor;
  const out = Buffer.alloc(w * h * 3);
  const area = factor * factor;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < factor; dy++) {
        const sy = y * factor + dy;
        for (let dx = 0; dx < factor; dx++) {
          const i = (sy * width + (x * factor + dx)) * 3;
          r += data[i]; g += data[i + 1]; b += data[i + 2];
        }
      }
      const o = (y * w + x) * 3;
      out[o] = Math.round(r / area);
      out[o + 1] = Math.round(g / area);
      out[o + 2] = Math.round(b / area);
    }
  }
  return { width: w, height: h, data: out };
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
/** 最小 PNG 编码器（8-bit RGB，filter 0）——用于保存降采样后的基线 */
export function encodePngRgb(rgb) {
  const { width, height, data } = rgb;
  const stride = width * 3;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0;
    data.copy(raw, y * (1 + stride) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

/** 逐像素比对（同尺寸 RGB）：均值绝对差 / 超阈像素比例（maxChannel>24）/ 8×8 块最大均值差 */
export function compareRgb(a, b, block = 8) {
  if (a.width !== b.width || a.height !== b.height) throw new Error(`尺寸不一致 ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  const { width, height } = a;
  const n = width * height;
  let sum = 0, over = 0;
  const bw = Math.ceil(width / block), bh = Math.ceil(height / block);
  const bsum = new Float64Array(bw * bh), bcnt = new Float64Array(bw * bh);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const dr = Math.abs(a.data[i] - b.data[i]);
      const dg = Math.abs(a.data[i + 1] - b.data[i + 1]);
      const db = Math.abs(a.data[i + 2] - b.data[i + 2]);
      const m = Math.max(dr, dg, db);
      sum += (dr + dg + db) / 3;
      if (m > 24) over++;
      const bi = Math.floor(y / block) * bw + Math.floor(x / block);
      bsum[bi] += (dr + dg + db) / 3; bcnt[bi]++;
    }
  }
  let blockMean = 0;
  for (let k = 0; k < bsum.length; k++) {
    const v = bsum[k] / bcnt[k];
    if (v > blockMean) blockMean = v;
  }
  return { meanAbs: sum / n, pctOver24: (over / n) * 100, blockMean };
}

export function withinThresholds(m, th = THRESHOLDS) {
  return m.meanAbs <= th.meanAbs && m.pctOver24 <= th.pctOver24 && m.blockMean <= th.blockMean;
}

// ---------------------------------------------------------------------------
// -shot 剧本（每个镜头 = 名字 + 冻结后要执行的 setup + 泵帧数）
// ---------------------------------------------------------------------------

export const SHOTS = [
  {
    name: '01-xiangqi-initial',
    pump: 150,
    setup: null
  },
  {
    name: '02-xiangqi-move',
    pump: 300,
    setup: `(() => {
      const g = window.__game, gs = g.gs;
      for (let f = 0; f < 9; f++) for (let r = 0; r < 10; r++) {
        const p = gs.board.get(f, r);
        if (!p || p.side !== gs.sideToMove) continue;
        const ms = gs.getLegalMoves(f, r) || [];
        if (!ms.length) continue;
        const ok = g.applyMove({ file: f, rank: r }, { file: ms[0].file, rank: ms[0].rank });
        return JSON.stringify({ from: [f, r], to: [ms[0].file, ms[0].rank], ok });
      }
      return 'no-move';
    })()`
  },
  {
    name: '03-flip-mode',
    pump: 720,
    setup: `(() => { window.__game.switchMode('flip'); return 'switched'; })()`
  },
  {
    // 04 承接 03（陷棋初始态）：本地翻一枚暗棋（井盖分开 + 棋子升起 + 亮相），验证翻牌演出与暗棋/明棋混合盘面
    name: '04-flip-first-flip',
    pump: 600,
    setup: `(() => {
      const g = window.__game;
      const ok = !!(g.flipRuntime && g.flipRuntime.requestFlip({ file: 0, rank: 0 }));
      return JSON.stringify({ ok, flipNo: g.flipRuntime && g.flipRuntime.state ? g.flipRuntime.state.flipNo : null });
    })()`
  },
  {
    // 05 切回象棋（等转场补间落定）→ 打开设置面板（等 CSS 过渡走完墙钟 → 画面稳定）
    name: '05-xiangqi-settings',
    pump: 60,
    setup: `(async () => {
      const g = window.__game;
      g.switchMode('xiangqi');
      for (let i = 0; i < 40; i++) {
        await window.__vg.pump(20, 1000 / 60);
        const flipActive = !!(g.flipRuntime && g.flipRuntime.active);
        if (g.gameMode === 'xiangqi' && !flipActive && !(g.animator && g.animator.isBusy)) break;
      }
      g.controls.toggleSettings();
      await new Promise((r) => setTimeout(r, 600));
      return JSON.stringify({ mode: g.gameMode, settingsOpen: g.controls.isSettingsOpen ? g.controls.isSettingsOpen() : null });
    })()`
  },
  {
    // 06 关闭设置 → 象棋单机认输 → 等溃散终局演出落定（rout 结束且动画器不忙）
    name: '06-xiangqi-resign',
    pump: 60,
    setup: `(async () => {
      const g = window.__game;
      try { g.controls.toggleSettings(false); } catch (e) {}
      await new Promise((r) => setTimeout(r, 500));
      g.doResign();
      for (let i = 0; i < 80; i++) {
        await window.__vg.pump(20, 1000 / 60);
        const routActive = !!(g.routSequence && g.routSequence.active);
        if (!routActive && !(g.animator && g.animator.isBusy)) break;
      }
      return JSON.stringify({ busy: !!(g.animator && g.animator.isBusy), routActive: !!(g.routSequence && g.routSequence.active) });
    })()`
  },
  {
    // 07 复位到新对局（关掉终局面板）→ 打开联机面板（邀请/二维码静态 UI，无真实连接）：等 CSS 过渡走完
    name: '07-net-panel',
    pump: 60,
    setup: `(async () => {
      const g = window.__game;
      g.doReset();
      for (let i = 0; i < 30; i++) {
        await window.__vg.pump(20, 1000 / 60);
        if (!(g.animator && g.animator.isBusy)) break;
      }
      g.toggleNetPanel();
      await new Promise((r) => setTimeout(r, 700));
      return JSON.stringify({ open: g.hud.isNetPanelOpen ? g.hud.isNetPanelOpen() : null });
    })()`
  },
  {
    // 08 关联机面板 → 中炮对黑马 → 炮五进四吃中卒：验证吃子战斗演出（combatDirector/rout 落定后的盘面与战果 HUD）
    name: '08-xiangqi-capture',
    pump: 120,
    setup: `(async () => {
      const g = window.__game;
      if (g.hud.isNetPanelOpen && g.hud.isNetPanelOpen()) g.toggleNetPanel();
      await new Promise((r) => setTimeout(r, 500));
      const idle = () => !(g.animator && g.animator.isBusy) && !(g.combatDirector && g.combatDirector.isBusy);
      // 固定段数 + 固定真实让步（不按 busy 提前退出）：战斗演出有 setTimeout 宏任务环节（顿帧/速度线），
      // 纯微任务泵动会卡锁；而「按条件提前退出」会让泵帧数随宏任务时机抖动 → 虚拟时刻/待机相位漂移。
      // 40 段 ×20 帧（13.3s 虚拟）+ 每段 10ms 真实让步，足够每步吃子演出走完且逐次帧数完全一致。
      const waitSettled = async () => { for (let i = 0; i < 40; i++) { await window.__vg.pump(20, 1000 / 60); await new Promise((r) => setTimeout(r, 10)); } };
      const moves = [[[1, 7], [4, 7]], [[7, 0], [6, 2]], [[4, 7], [4, 3]]];
      const res = [];
      for (const m of moves) {
        res.push(g.applyMove({ file: m[0][0], rank: m[0][1] }, { file: m[1][0], rank: m[1][1] }));
        await waitSettled();
      }
      // 清掉吃子演出的瞬态特效（闪白 CSS 过渡/粒子/刀光残留走墙钟，慢机偶发 >阈值）：
      // 只留「吃子后的静止盘面 + 战果 HUD（吃子数/着法表）」，与运行速度无关。
      try { g.effects.clearAll(); } catch (e) {}
      await window.__vg.pump(30, 1000 / 60);
      return JSON.stringify({ res, side: g.gs.sideToMove, anim: !!(g.animator && g.animator.isBusy), combat: !!(g.combatDirector && g.combatDirector.isBusy), rout: !!(g.routSequence && g.routSequence.active) });
    })()`
  },
  {
    // 09 承接 08（象棋已吃子）→ 打开帮助/规则面板（静态 UI 叠层，等 CSS 稳定）
    name: '09-xiangqi-help',
    pump: 60,
    setup: `(async () => {
      const g = window.__game;
      g.hud.toggleHelp(true);
      await new Promise((r) => setTimeout(r, 400));
      return JSON.stringify({ helpOpen: !!(g.hud.helpPanel && g.hud.helpPanel.classList.contains('is-open')) });
    })()`
  },
  {
    // 10 关帮助 → 进入复盘态（历史 3 步，光标停在第 2 手）：验证复盘条/步进 HUD 与局面回看
    name: '10-xiangqi-review',
    pump: 90,
    setup: `(async () => {
      const g = window.__game;
      g.hud.toggleHelp(false);
      await new Promise((r) => setTimeout(r, 300));
      g.enterReview(2);
      await window.__vg.pump(20, 1000 / 60);
      return JSON.stringify({ reviewActive: !!g.reviewActive, cursor: g.reviewCtrl ? g.reviewCtrl.cursor : null });
    })()`
  },
  {
    // 11 退出复盘 → 切换陷棋（等转场落定）：验证从有历史棋局进入陷棋的稳定初始盘面
    name: '11-flip-reenter',
    pump: 900,
    setup: `(async () => {
      const g = window.__game;
      g.exitReview();
      await window.__vg.pump(20, 1000 / 60);
      g.switchMode('flip');
      return JSON.stringify({ mode: g.gameMode });
    })()`
  },
  {
    // 12 陷棋连续翻两枚暗棋（井盖掀开 + 明棋混排 + 剩余池计数）：验证多枚翻牌后的稳定盘面
    name: '12-flip-two-flips',
    pump: 240,
    setup: `(async () => {
      const g = window.__game;
      const r1 = !!(g.flipRuntime && g.flipRuntime.requestFlip({ file: 0, rank: 0 }));
      await window.__vg.pump(120, 1000 / 60);
      const r2 = !!(g.flipRuntime && g.flipRuntime.requestFlip({ file: 1, rank: 0 }));
      await window.__vg.pump(120, 1000 / 60);
      try { g.effects.clearAll(); } catch (e) {}
      await window.__vg.pump(30, 1000 / 60);
      return JSON.stringify({ r1, r2, flipNo: g.flipRuntime && g.flipRuntime.state ? g.flipRuntime.state.flipNo : null });
    })()`
  }
];

// ---------------------------------------------------------------------------
// 浏览器驱动（CDP）
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0; const pending = new Map();
    ws.onopen = () => resolve({ ws, send(method, params = {}, sessionId) {
      const id = ++seq;
      return new Promise((res, rej) => { pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
    } });
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result);
      }
    };
    ws.onerror = reject;
  });
}

let child = null, cdp = null;
let PROFILE = '';
const killTree = (pid) => { try { execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' }); } catch { /* 进程已退 */ } };
const killProfileResidue = () => {
  try {
    const ps = `$all=@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'");` +
      `$ids=@($all|Where-Object{$_.CommandLine -match '${path.basename(PROFILE)}'}|ForEach-Object{[int]$_.ProcessId});` +
      `foreach($id in $ids){try{Stop-Process -Id $id -Force -ErrorAction SilentlyContinue}catch{}}` +
      `$r=@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'"|Where-Object{$_.CommandLine -match '${path.basename(PROFILE)}'});Write-Output "PROFILE_RESIDUE=$($r.Count)"`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
    if (out) console.log('[teardown]', out);
  } catch { /* 忽略 */ }
};
const teardown = () => {
  try { cdp?.ws?.close(); } catch { /* 忽略 */ }
  if (child?.pid) killTree(child.pid);
  if (PROFILE) killProfileResidue();
  try { if (PROFILE && fs.existsSync(PROFILE) && fs.readdirSync(PROFILE).length < 40) fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 忽略 */ }
};
process.on('exit', teardown);

/** 预置：固定种子 PRNG（mulberry32）替代 Math.random（棋盘木纹等程序化贴图用随机生成）；
 *  crypto.getRandomValues 也换成定种 xorshift32（陷棋单机翻牌抽子走 CSPRNG，见 core/flip/draw.ts：
 *  不钉死则「翻出哪枚」逐次不同 → 04 镜头不可比）；
 *  并关掉 AI（默认人机 AI 会异步回子 → 画面不确定）。 */
const PRESEED_JS = `(() => {
  let seed = 0x9E3779B9 >>> 0;
  Math.random = function () {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  try {
    let cs = 0x12345678 >>> 0;
    crypto.getRandomValues = function (arr) {
      const u = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      for (let i = 0; i < u.length; i++) {
        cs ^= cs << 13; cs >>>= 0; cs ^= cs >>> 17; cs ^= cs << 5; cs >>>= 0;
        u[i] = cs & 255;
      }
      return arr;
    };
  } catch (e) {}
})();
(() => { try {
  localStorage.setItem('qin-chess-settings-v1', JSON.stringify({
    v: 1, aiEnabled: false, difficulty: 2, nickname: '', flipView: false, topView: false,
    followCam: true, reviewInterval: 1000, voiceVol: 0.8, danmakuSpeed: 1
  }));
} catch (e) {} })();`;

/** 冻结时钟：rAF 由脚本泵动；performance.now 走同一虚拟时钟；隐藏环境粒子层；钉死 HUD 计时器 */
const FREEZE_JS = `(() => {
  const q = []; let seq = 1;
  window.requestAnimationFrame = (cb) => { const id = seq++; q.push({ id, cb }); return id; };
  window.cancelAnimationFrame = (id) => { const k = q.findIndex((x) => x.id === id); if (k >= 0) q.splice(k, 1); };
  window.__vg = {
    q, t: ${T0},
    async pump(n, step) {
      let t = window.__vg.t;
      for (let i = 0; i < n; i++) {
        t += step;
        const batch = q.splice(0);
        for (const it of batch) { try { it.cb(t); } catch (e) { /* 单帧异常不打断泵动 */ } }
        await Promise.resolve();
      }
      window.__vg.t = t;
      return t;
    }
  };
  try { Object.defineProperty(performance, 'now', { value: () => window.__vg.t, configurable: true }); } catch (e) {}
  try {
    const e = window.__game && window.__game.effects;
    if (e) {
      if (e._ambientGroup) e._ambientGroup.visible = false; // 光尘/低雾/旗摆：随机 + 累计时间 → 先天不确定
      e._time = 0; e._ambientTime = 0;
    }
  } catch (e) {}
  try {
    const h = window.__game && window.__game.hud;
    if (h) { h._timerStart = window.__vg.t - ${TIMER_OFFSET_MS}; h._timerText = ''; }
  } catch (e) {}
  return true;
})()`;

/** 截图前清 toast（toast 生命周期走墙钟，会把不确定状态带进画面） */
const CLEAR_TOASTS_JS = `(() => {
  try { document.querySelectorAll('#toast-container > *').forEach((n) => n.remove()); } catch (e) {}
  return true;
})()`;

async function main() {
  const args = process.argv.slice(2);
  const UPDATE = args.includes('--update');
  const onlyArg = args.find((a) => a.startsWith('--only='));
  const dumpArg = args.find((a) => a.startsWith('--dump='));
  const DUMP = dumpArg ? dumpArg.slice('--dump='.length) : null;
  const ONLY = onlyArg ? onlyArg.slice('--only='.length) : null;
  const shots = SHOTS.filter((s) => !ONLY || s.name.includes(ONLY));
  if (!shots.length) throw new Error(`--only=${ONLY} 没有匹配的镜头`);

  const report = { base: BASE, viewport: VIEWPORT, update: UPDATE, startedAt: new Date().toISOString(), shots: [] };
  const reportPath = process.env.VGOLD_REPORT || path.join(os.tmpdir(), 'qin-visual-golden-report.json');

  const stamp = Date.now();
  // 临时 profile 放 _alpha_u1 并以 _probe_ 前缀命名（收尾清理工具白名单覆盖）；目录不存在时回退系统临时目录
  const profRoot = process.env.VGOLD_PROFILE_DIR
    || (fs.existsSync('C:/Users/alan/WorkBuddy/_alpha_u1') ? 'C:/Users/alan/WorkBuddy/_alpha_u1' : os.tmpdir());
  PROFILE = path.join(profRoot, `_probe_vgold_${stamp}`);
  child = spawn(EDGE, [
    '--headless=new', '--enable-unsafe-webgpu', '--no-sandbox', '--disable-gpu-sandbox',
    `--user-data-dir=${PROFILE}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding', '--hide-scrollbars', 'about:blank'
  ], { stdio: 'ignore', detached: false });

  const portFile = path.join(PROFILE, 'DevToolsActivePort');
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    if (fs.existsSync(portFile)) {
      const l = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (/^\d+$/.test(l[0].trim())) port = l[0].trim();
    }
    if (!port) await sleep(250);
  }
  if (!port) throw new Error('CDP 启动失败（按纪律不重试）');
  let ver = null;
  for (let k = 0; k < 20 && !ver; k++) {
    try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(150); }
  }
  if (!ver) throw new Error('CDP /json/version 失败');
  cdp = await connect(ver.webSocketDebuggerUrl);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (m, p = {}) => cdp.send(m, p, sessionId);
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: 1, mobile: false
  });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: PRESEED_JS });
  await send('Page.navigate', { url: BASE });

  const ev = async (js) => {
    const r = await send('Runtime.evaluate', { expression: js, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('page eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result?.value;
  };

  // 就绪：__game.hud 存在 + 动画不忙（最多 60s）
  let ready = false;
  for (let i = 0; i < 240; i++) {
    ready = await ev('!!(window.__game && window.__game.hud)');
    if (ready) break; await sleep(250);
  }
  if (!ready) throw new Error('页面未就绪（__game.hud 超时）');

  // GPU 断言：必须硬件 GPU，拒绝软件光栅（SwiftShader/WARP）
  const gpu = await ev(`(async () => {
    try { const a = await navigator.gpu?.requestAdapter(); return a ? String(a.info?.vendor || '') + '/' + String(a.info?.architecture || '') : 'none'; }
    catch (e) { return 'err'; }
  })()`);
  report.gpu = gpu;
  console.log('[golden] GPU adapter =', gpu, '| backend =', await ev('window.__game.sceneSys?.backend ?? "?"'));
  if (!/nvidia|amd|intel|apple|qualcomm|arm|adreno|mali/i.test(gpu) || /swiftshader|warp|basic/i.test(gpu)) {
    throw new Error(`需要硬件 GPU（实得 ${gpu}）—— 拒绝在软件光栅下建基线/比对`);
  }

  await sleep(600); // 让收尾补间/首屏提示稳定
  await ev(FREEZE_JS);
  for (let i = 0; i < 60; i++) { // 等主循环那一帧把回调登记进我们的队列
    if (await ev('window.__vg.q.length > 0')) break; await sleep(100);
  }

  for (const shot of shots) {
    const rec = { name: shot.name };
    try {
      if (shot.setup) rec.setup = await ev(shot.setup);
      // 先按固定步长泵 shot.pump 帧，再用 4 个极小时步收尾：
      // 非行棋方在 idleFrame 奇数帧被整组节流跳过（shouldThrottleIdle），起点奇偶取决于冻结前帧数；
      // 末帧若为奇帧，黑子位姿停在上一帧 t。用 0.0001ms 的末帧把「差一帧」压到浮点精度以下 → 逐次一致。
      const t = await ev(`(async () => {
        await window.__vg.pump(${shot.pump}, ${STEP_MS});
        return await window.__vg.pump(4, 0.0001);
      })()`);
      rec.virtualT = t;
      await ev(CLEAR_TOASTS_JS);
      rec.state = await ev(`(() => { const g = window.__game; return {
        mode: g.gameMode, sideToMove: g.gs.sideToMove, busy: !!(g.animator && g.animator.isBusy),
        flipActive: !!(g.flipRuntime && g.flipRuntime.active), turn: g.gs.moveHistory ? g.gs.moveHistory.length : null
      }; })()`);
      const shotRes = await send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: false,
        clip: { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height, scale: 1 }
      });
      const png = decodePng(Buffer.from(shotRes.data, 'base64'));
      const small = downscaleRgb(toRgb(png));
      rec.size = `${png.width}x${png.height} -> ${small.width}x${small.height}`;

      const basePath = path.join(BASELINE_DIR, `${shot.name}.png`);
      if (UPDATE) {
        fs.mkdirSync(BASELINE_DIR, { recursive: true });
        fs.writeFileSync(basePath, encodePngRgb(small));
        rec.status = 'baseline-written';
        rec.bytes = fs.statSync(basePath).size;
      } else {
        if (!fs.existsSync(basePath)) throw new Error(`缺少基线 ${path.relative(ROOT, basePath)}（先跑 --update）`);
        const base = toRgb(decodePng(fs.readFileSync(basePath)));
        const m = compareRgb(small, base);
        rec.metrics = { meanAbs: +m.meanAbs.toFixed(3), pctOver24: +m.pctOver24.toFixed(3), blockMean: +m.blockMean.toFixed(2) };
        rec.pass = withinThresholds(m);
        rec.status = rec.pass ? 'pass' : 'FAIL';
        if (DUMP) {
          // 调试：写出当前图 + 差异热力图（差×8 放大）
          fs.mkdirSync(DUMP, { recursive: true });
          fs.writeFileSync(path.join(DUMP, shot.name + '.cur.png'), encodePngRgb(small));
          const heat = { width: small.width, height: small.height, data: Buffer.alloc(small.data.length) };
          for (let i = 0; i < small.data.length; i++) {
            const d = Math.abs(small.data[i] - base.data[i]);
            heat.data[i] = Math.min(255, d * 8);
          }
          fs.writeFileSync(path.join(DUMP, shot.name + '.diff.png'), encodePngRgb(heat));
        }
      }
    } catch (e) {
      rec.status = 'error';
      rec.error = String(e?.message || e).slice(0, 300);
    }
    report.shots.push(rec);
    console.log('[golden]', JSON.stringify(rec));
    if (rec.status === 'FAIL' || rec.status === 'error') process.exitCode = 1;

    // 回到初始状态，避免上一镜头影响下一镜头：仅 01 是初始态 → 后续镜头紧接 01 的开局
  }

  if (UPDATE) {
    const manifest = {
      note: '视觉 golden 基线：同 GPU/驱动/视口下逐次可比；换环境需 --update 重建',
      viewport: VIEWPORT, downscale: DOWNSCALE, thresholds: THRESHOLDS,
      gpu, base: BASE, updatedAt: new Date().toISOString(),
      shots: report.shots.map((s) => ({ name: s.name, status: s.status, size: s.size, bytes: s.bytes }))
    };
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
  }
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('[golden] report →', reportPath, '|', process.exitCode ? 'FAILED' : 'OK');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error('[golden] ERROR', String(e?.message || e).slice(0, 500));
    process.exitCode = 1;
    teardown();
    process.exit(1);
  }).finally(() => { teardown(); process.exit(process.exitCode || 0); });
}
