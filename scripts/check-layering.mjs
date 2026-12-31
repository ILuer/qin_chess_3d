#!/usr/bin/env node
/**
 * check-layering.mjs —— 源码分层依赖门禁（T-03，纯 Node / 零 three）
 *
 * 目的：把「core 零外依 / ai 只依赖 core / render 只依赖 render+core / audio 自洽 /
 *       net 只碰 net+core（不碰 im/root/three）/ ui 只碰 ui+core+im+局部 net /
 *       im 只碰 im+core+net / denoise 独立纯逻辑层（供语音消息与语音通话共用） /
 *       只有入口可任意跨层」固化成自动门禁。
 * 做法：正则解析 src/**\/*.ts 的静态 import / export-from / 动态 import('...')（支持 .js→.ts 说明符），
 *       按相对路径解析到 src 内文件后判层；外部包只做禁入矩阵（three）。
 * 纪律：只读扫描，不改任何源码；白名单写死并注明「待哪张票消除」——只允许收紧，不允许新增。
 * 负样本在内存伪文件上跑（不写盘）：跨层 / three 禁入 / DOM 禁入 / 白名单外 root 跨层。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const posix = (p) => p.split(path.sep).join('/');

function walk(dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(p));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

function readSources() {
  return walk(SRC).map((abs) => ({
    rel: posix(path.relative(ROOT, abs)),
    text: fs.readFileSync(abs, 'utf8')
  }));
}

// ── 白名单（仅允许收紧；每条注明消除去向 / 原因）─────────────────────────────
const WL = {
  /** net 允许 import 的 root 模块（T-45 已清零：常量统一从 core/voiceLimits 读取） */
  netRoot: [],
  /** ui 允许 import 的 net / root 模块（T-45 仅保留底层的 bin；voiceClip 归位 im 层） */
  uiNet: ['src/net/bin.ts'],
  uiRoot: [],
  /** core 允许出现 browser 全局的文件（本地存储适配；待设置/存档包一层 storage 端口后收紧） */
  coreDom: ['src/core/settings.ts', 'src/core/save.ts'],
  /** root 非入口文件允许依赖的层（当前：core/net/root；禁止 render/ui/audio/ai/im/three） */
  rootTargets: ['core', 'net', 'root']
};

/** A5：audio 子目录职责分层（data ← core ← {sfx, ambience}；sfx 与 ambience 互不依赖） */
const AUDIO_LEVEL = { data: 0, core: 1, sfx: 2, ambience: 2, root: 1 };
export function audioGroupOf(rel) {
  if (!rel.startsWith('src/audio/')) return null;
  const sub = rel.slice('src/audio/'.length);
  if (sub.startsWith('core/') || sub === 'ambientPolicy.ts') return 'core';
  if (sub.startsWith('data/') || sub === 'recipes.ts' || sub === 'sampleBank.ts') return 'data';
  if (sub.startsWith('sfx/') || sub === 'sfx.ts') return 'sfx';
  if (sub.startsWith('ambience/') || sub === 'ambience.ts') return 'ambience';
  return 'root';
}

export function layerOf(rel) {
  // A4：flipRuntime 归独立 flip 层（禁 import render/ui/ai-外部等，仅允许 core/net/ai 纯逻辑/shared）；
  // 舞台表现装配唯一入口 flipStageAssembly.ts 为 entry（唯一直接 import render/* 与 ui/* 的装配点）。
  if (rel === 'src/main.ts' || rel === 'src/flipStageAssembly.ts') return 'entry';
  if (rel === 'src/flipRuntime.ts') return 'flip';
  if (rel.startsWith('src/core/')) return 'core';
  // T-52：src/shared/ 为独立纯逻辑公共工具层（零 src 依赖、禁 three/DOM），非白名单例外
  if (rel.startsWith('src/shared/')) return 'shared';
  if (rel.startsWith('src/denoise/')) return 'denoise';
  if (rel.startsWith('src/ai/')) return 'ai';
  if (rel.startsWith('src/im/')) return 'im';
  if (rel.startsWith('src/render/')) return 'render';
  if (rel.startsWith('src/audio/')) return 'audio';
  if (rel.startsWith('src/net/')) return 'net';
  if (rel.startsWith('src/ui/')) return 'ui';
  if (rel.startsWith('src/types/')) return 'types';
  return 'root';
}

const ALLOW = {
  core: ['core', 'shared'],
  ai: ['ai', 'core', 'shared'],
  render: ['render', 'core', 'shared'],
  audio: ['audio', 'shared', 'denoise'],
  net: ['net', 'core', 'shared', 'denoise'],
  ui: ['ui', 'core', 'im', 'shared', 'denoise'], // ui 可用 im 纯逻辑（如 voiceClip 编解码），不得直连 root
  im: ['im', 'core', 'net', 'shared', 'denoise'],
  denoise: ['denoise', 'shared'], // 独立通用语音降噪层：零 DOM/three/玩法/IM 绑定
  root: WL.rootTargets,
  types: [],
  shared: [], // T-52：公共工具层零 src 依赖
  flip: ['flip', 'core', 'net', 'ai', 'shared', 'denoise'] // A4：陷棋运行时=编排层（舞台/界面经构造期注入，不直连 render/ui）
};
const THREE_BAN = new Set(['core', 'ai', 'audio', 'net', 'im', 'root', 'shared', 'denoise', 'flip']); // 不得 import three / three/*

/** 去掉行注释与块注释的粗略近似（只为减少 JSDoc `import('...')` 噪声；不动字符串行） */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => (/^\s*(\/\/|\*)/.test(line) ? '' : line))
    .join('\n');
}

export function extractSpecifiers(text, strip = true) {
  const t = strip ? stripComments(text) : text;
  const specs = [];
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(t))) specs.push(m[1]);
  }
  return specs;
}

function resolveRel(fromRel, spec, exists) {
  if (!spec.startsWith('.')) return { external: spec };
  const base = path.posix.join(path.posix.dirname(fromRel), spec);
  const cands = [base, base.replace(/\.js$/, '.ts'), base + '.ts', base + '/index.ts'];
  for (const c of cands) {
    const norm = path.posix.normalize(c);
    if (exists(norm)) return { target: norm };
  }
  return { unresolved: spec };
}

/**
 * 纯分析（负样本可复用于内存文件表）
 * @param {Array<{rel:string,text:string}>} files
 */
export function analyze(files) {
  const relSet = new Set(files.map((f) => f.rel));
  const exists = (r) => relSet.has(r);
  const violations = [];
  const whitelistHits = [];
  const note = (msg) => violations.push(msg);
  const audioEdges = [];

  for (const f of files) {
    const fromLayer = layerOf(f.rel);
    if (fromLayer === 'entry') continue;

    for (const spec of extractSpecifiers(f.text)) {
      const r = resolveRel(f.rel, spec, exists);
      if (r.external) {
        const pkg = r.external === 'three' || r.external.startsWith('three/');
        if (pkg && THREE_BAN.has(fromLayer)) note(`${f.rel}（${fromLayer}）禁止 import ${r.external}`);
        continue;
      }
      if (r.unresolved) continue; // 非源码说明符（如 css? 无）
      const tgt = r.target;
      // A5：audio 内部子目录单向依赖（与跨层规则共用同一 analyze 判据）
      const fromGroup = audioGroupOf(f.rel);
      const toGroup = audioGroupOf(tgt);
      if (fromGroup && toGroup && fromGroup !== 'root' && toGroup !== 'root') {
        audioEdges.push([f.rel, tgt]);
        if (fromGroup !== toGroup && AUDIO_LEVEL[fromGroup] <= AUDIO_LEVEL[toGroup]) {
          note(`${f.rel}（audio/${fromGroup}）禁止依赖 ${tgt}（audio/${toGroup}）`);
        }
      }
      const toLayer = layerOf(tgt);
      const okBase = (ALLOW[fromLayer] || []).includes(toLayer);
      if (okBase) continue;

      // 白名单例外
      if (fromLayer === 'net' && toLayer === 'root' && WL.netRoot.includes(tgt)) { whitelistHits.push(`${f.rel} → ${tgt}（netRoot 白名单，待 A-01）`); continue; }
      if (fromLayer === 'ui' && toLayer === 'net' && WL.uiNet.includes(tgt)) { whitelistHits.push(`${f.rel} → ${tgt}（uiNet 白名单，待 A-01）`); continue; }
      if (fromLayer === 'ui' && toLayer === 'root' && WL.uiRoot.includes(tgt)) { whitelistHits.push(`${f.rel} → ${tgt}（uiRoot 白名单，待 A-01）`); continue; }
      note(`${f.rel}（${fromLayer}）禁止 import ${tgt}（${toLayer}）`);
    }

    // core / ai / shared / denoise 禁 browser 全局（document./window.）
    if (fromLayer === 'core' || fromLayer === 'ai' || fromLayer === 'shared' || fromLayer === 'denoise' || fromLayer === 'flip') {
      if (WL.coreDom.includes(f.rel)) { /* 白名单 */ }
      else {
        const code = stripComments(f.text);
        if (/\b(?:document|window)\s*\./.test(code)) note(`${f.rel}（${fromLayer}）禁止访问 document./window.（应保持纯逻辑）`);
      }
    }
  }
  // A5：audio 内部有向图不得出现循环依赖
  const adj = new Map();
  for (const [from, to] of audioEdges) {
    if (!adj.has(from)) adj.set(from, []);
    adj.get(from).push(to);
  }
  const state = new Map();
  const stack = [];
  const visit = (n) => {
    state.set(n, 1); stack.push(n);
    for (const nxt of adj.get(n) || []) {
      if (state.get(nxt) === 1) {
        note(`${[...stack.slice(stack.indexOf(nxt)), nxt].join(' → ')}（audio 内部循环依赖）`);
      } else if (!state.get(nxt)) visit(nxt);
    }
    stack.pop(); state.set(n, 2);
  };
  for (const n of adj.keys()) if (!state.get(n)) visit(n);

  for (const f of files) {
    if (WL.coreDom.includes(f.rel)) whitelistHits.push(`${f.rel}（coreDom 白名单：本地存储适配待抽离）`);
  }
  return { violations, whitelistHits };
}

// ── 真实仓库 ─────────────────────────────────────────────────
const real = readSources();
const res = analyze(real);

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}

console.log('── 源码分层依赖门禁（T-03） ──');
ok('A · 基线无分层违规（core/ai/im/render/audio/net/ui/root）', () => {
  assert.deepEqual(res.violations, []);
});
ok('B · 白名单未扩大（netRoot/uiRoot 已清零，仅 5 个文件级白名单条目）', () => {
  assert.deepEqual(Object.keys(WL).sort(), ['coreDom', 'netRoot', 'rootTargets', 'uiNet', 'uiRoot']);
  assert.ok(WL.netRoot.length <= 0 && WL.uiNet.length <= 1 && WL.uiRoot.length <= 0 && WL.coreDom.length <= 2);
  console.log(`     ℹ 白名单命中 ${res.whitelistHits.length} 条：${[...new Set(res.whitelistHits)].length} 个去重项`);
});

// ── 负样本（内存伪文件）──────────────────────────────────────
const neg = (files) => analyze(files).violations;

ok('负样本：core 跨层 import render 必须被拒', () => {
  const v = neg([
    { rel: 'src/core/a.ts', text: "import { x } from '../render/b.ts';\n" },
    { rel: 'src/render/b.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('core') && m.includes('render')));
});
ok('负样本：ai import net 必须被拒', () => {
  const v = neg([
    { rel: 'src/ai/a.ts', text: "import { x } from '../net/b.ts';\n" },
    { rel: 'src/net/b.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('ai') && m.includes('net')));
});
ok('负样本：net 直接 import three 必须被拒', () => {
  const v = neg([{ rel: 'src/net/a.ts', text: "import * as THREE from 'three';\n" }]);
  assert.ok(v.some((m) => m.includes('three')));
});
ok('负样本：core 访问 document 必须被拒（非白名单文件）', () => {
  const v = neg([{ rel: 'src/core/a.ts', text: 'export const x = document.title;\n' }]);
  assert.ok(v.some((m) => m.includes('document')));
});
ok('负样本：root 非入口文件 import render 必须被拒', () => {
  const v = neg([
    { rel: 'src/foo.ts', text: "import { x } from './render/b.ts';\n" },
    { rel: 'src/render/b.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('foo.ts') && m.includes('render')));
});
ok('负样本：ui import net 非白名单文件必须被拒（仅 bin 白名单）', () => {
  const v = neg([
    { rel: 'src/ui/a.ts', text: "import { x } from '../net/match.ts';\n" },
    { rel: 'src/net/match.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('ui/a.ts') && m.includes('net/match.ts')));
});
ok('负样本：动态 import 同样受检（render → net 被拒）', () => {
  const v = neg([
    { rel: 'src/render/a.ts', text: "export const f = () => import('../net/b.ts');\n" },
    { rel: 'src/net/b.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('render/a.ts') && m.includes('net/b.ts')));
});
ok('A4 正样本：flip 层可 import core/net/ai/shared；entry 装配模块可 import render/ui', () => {
  const v = neg([
    { rel: 'src/flipRuntime.ts', text: "import { x } from './core/a.ts';\nimport { y } from './ai/b.ts';\nimport { z } from './net/c.ts';\n" },
    { rel: 'src/flipStageAssembly.ts', text: "import { b } from './render/b.ts';\nimport { c } from './ui/c.ts';\n" },
    { rel: 'src/core/a.ts', text: 'export const x = 1;\n' },
    { rel: 'src/ai/b.ts', text: 'export const y = 1;\n' },
    { rel: 'src/net/c.ts', text: 'export const z = 1;\n' },
    { rel: 'src/render/b.ts', text: 'export const b = 1;\n' },
    { rel: 'src/ui/c.ts', text: 'export const c = 1;\n' }
  ]);
  assert.deepEqual(v, []);
});
ok('A4 负样本：flipRuntime 直接 import render/ui/three 或访问 document 必须被拒', () => {
  const v = neg([
    { rel: 'src/flipRuntime.ts', text: "import { x } from './render/b.ts';\nimport { y } from './ui/c.ts';\nimport * as THREE from 'three';\nexport const d = document.title;\n" },
    { rel: 'src/render/b.ts', text: 'export const x = 1;\n' },
    { rel: 'src/ui/c.ts', text: 'export const y = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('flipRuntime.ts') && m.includes('render/b.ts')), 'flip→render 必须被拒');
  assert.ok(v.some((m) => m.includes('flipRuntime.ts') && m.includes('ui/c.ts')), 'flip→ui 必须被拒');
  assert.ok(v.some((m) => m.includes('three')), 'flip→three 必须被拒');
  assert.ok(v.some((m) => m.includes('document')), 'flip 访问 document 必须被拒');
});
ok('负样本：net 直接 import ../im/voiceClip.ts 必须被拒（netRoot 清零，net→im 禁止）', () => {
  assert.equal(WL.netRoot.length, 0, 'netRoot 白名单必须为空');
  const v = neg([
    { rel: 'src/net/a.ts', text: "import { x } from '../im/voiceClip.ts';\n" },
    { rel: 'src/im/voiceClip.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('src/net/a.ts') && m.includes('src/im/voiceClip.ts')));
});
ok('负样本：ui 直接 import 旧根路径 ../voiceClip.ts 必须被拒（uiRoot 清零）', () => {
  assert.equal(WL.uiRoot.length, 0, 'uiRoot 白名单必须为空');
  const v = neg([
    { rel: 'src/ui/a.ts', text: "import { x } from '../voiceClip.ts';\n" },
    { rel: 'src/voiceClip.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('src/ui/a.ts') && m.includes('src/voiceClip.ts')));
});

// ── T-44 / A-01：qr 与 telemetry 归位后收紧白名单的正负样本 ────────────────
ok('正样本：ui → ui/qr/* 静态与动态 import 均不违规（qr 归位 ui 层）', () => {
  const v = neg([
    { rel: 'src/ui/a.ts', text: "import { encodeQr } from './qr/qr.ts';\nexport const f = () => import('./qr/qrScan.ts');\n" },
    { rel: 'src/ui/qr/qr.ts', text: 'export const encodeQr = () => null;\n' },
    { rel: 'src/ui/qr/qrScan.ts', text: "import jsQR from 'jsqr';\nexport const start = jsQR;\n" }
  ]);
  assert.deepEqual(v, []);
});
ok('正样本：platform/telemetry.ts 归位 root 层，entry 与 root 引用均不违规', () => {
  const v = neg([
    { rel: 'src/main.ts', text: "import { trackEvent } from './platform/telemetry.ts';\n" },
    { rel: 'src/foo.ts', text: "import { trackEvent } from './platform/telemetry.ts';\n" },
    { rel: 'src/platform/telemetry.ts', text: 'export const trackEvent = () => {};\n' }
  ]);
  assert.deepEqual(v, []);
});
ok('负样本：ui 直接 import 旧路径 src/qrScan.ts 必须被拒（uiRoot 已不含该项）', () => {
  assert.equal(WL.uiRoot.includes('src/qrScan.ts'), false, 'uiRoot 白名单不得保留 src/qrScan.ts');
  const v = neg([
    { rel: 'src/ui/a.ts', text: "export const f = () => import('../qrScan.ts');\n" },
    { rel: 'src/qrScan.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('ui/a.ts') && m.includes('src/qrScan.ts')));
});
ok('负样本：归位后的 ui/qr/* 与 platform/telemetry.ts 跨层 import render 必须被拒', () => {
  const v = neg([
    { rel: 'src/ui/qr/qrScan.ts', text: "import { x } from '../../render/scene.ts';\n" },
    { rel: 'src/platform/telemetry.ts', text: "import { x } from '../render/scene.ts';\n" },
    { rel: 'src/render/scene.ts', text: 'export const x = 1;\n' }
  ]);
  assert.ok(v.some((m) => m.includes('ui/qr/qrScan.ts') && m.includes('render/scene.ts')));
  assert.ok(v.some((m) => m.includes('platform/telemetry.ts') && m.includes('render/scene.ts')));
});
ok('归位核对：三个新路径存在且三个旧路径已从真实源码移除', () => {
  const rels = new Set(real.map((f) => f.rel));
  for (const p of ['src/ui/qr/qr.ts', 'src/ui/qr/qrScan.ts', 'src/platform/telemetry.ts']) {
    assert.ok(rels.has(p), `缺少归位文件 ${p}`);
  }
  for (const p of ['src/qr.ts', 'src/qrScan.ts', 'src/telemetry.ts']) {
    assert.equal(rels.has(p), false, `旧路径仍存在 ${p}`);
  }
});

// ── T-45 / A-01：src/im/ 七文件归位 + core/voiceLimits.ts 单一真源 ──────────
const IM_FILES = [
  'src/im/chatBridge.ts', 'src/im/chatCrypto.ts', 'src/im/chatSession.ts',
  'src/im/identity.ts', 'src/im/identityBridge.ts', 'src/im/identityVault.ts',
  'src/im/voiceClip.ts'
];
const IM_OLD = IM_FILES.map((p) => p.replace('src/im/', 'src/'));
const VL = 'src/core/voiceLimits.ts';

/** 同一判据：归位后的跨层 import 必须零违规（正样本与注入式负样本共用） */
function assertImLayering(files) {
  assert.deepEqual(analyze(files).violations, []);
}

ok('正样本：net/ui → core/voiceLimits 常量真源 + ui → im/voiceClip 编解码均合法', () => {
  assertImLayering([
    { rel: 'src/net/chat.ts', text: "import { VOICE_MAX_MS, VOICE_MAX_BYTES } from '../core/voiceLimits.ts';\n" },
    { rel: 'src/ui/hud.ts', text: "import { encodeMuLawPcm } from '../im/voiceClip.ts';\nimport { VOICE_SAMPLE_RATE, VOICE_MAX_MS } from '../core/voiceLimits.ts';\nimport { base64UrlToBytes } from '../net/bin.ts';\n" },
    { rel: 'src/im/voiceClip.ts', text: "export { VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES } from '../core/voiceLimits.ts';\n" },
    { rel: VL, text: 'export const VOICE_SAMPLE_RATE = 8000;\n' },
    { rel: 'src/net/bin.ts', text: 'export const base64UrlToBytes = () => {};\n' }
  ]);
});
ok('正样本：src/im/ 七文件归位后的内部 net/core 依赖全部合法', () => {
  assertImLayering([
    { rel: 'src/im/chatBridge.ts', text: "import { canChat } from '../net/chat.ts';\nimport type { Role } from '../net/signaling.ts';\nimport type { ChatSessionOut } from './chatSession.ts';\n" },
    { rel: 'src/im/chatCrypto.ts', text: "import { concatBytes } from '../net/bin.ts';\n" },
    { rel: 'src/im/chatSession.ts', text: "import { signMessage } from './identity.ts';\nimport { utf8Encode } from '../net/bin.ts';\nimport { VOICE_MAX_MS } from '../core/voiceLimits.ts';\n" },
    { rel: 'src/im/identity.ts', text: "import { concatBytes } from '../net/bin.ts';\n" },
    { rel: 'src/im/identityBridge.ts', text: "import { deriveIdentity } from './identity.ts';\nimport { openVault } from './identityVault.ts';\n" },
    { rel: 'src/im/identityVault.ts', text: "import { isValidMnemonic } from './identity.ts';\nimport { concatBytes } from '../net/bin.ts';\n" },
    { rel: 'src/im/voiceClip.ts', text: "export { VOICE_SAMPLE_RATE } from '../core/voiceLimits.ts';\n" },
    { rel: VL, text: 'export const VOICE_SAMPLE_RATE = 8000;\n' },
    { rel: 'src/net/chat.ts', text: 'export const canChat = () => true;\n' },
    { rel: 'src/net/signaling.ts', text: 'export type Role = string;\n' },
    { rel: 'src/net/bin.ts', text: 'export const concatBytes = () => {};\nexport const utf8Encode = () => {};\n' }
  ]);
});
ok('正样本：core/voiceLimits.ts 零外依且入口直连 im/* 不违规', () => {
  assertImLayering([
    { rel: VL, text: 'export const VOICE_SAMPLE_RATE = 8000;\nexport const VOICE_MAX_MS = 15000;\nexport const VOICE_MAX_BYTES = (VOICE_SAMPLE_RATE * VOICE_MAX_MS) / 1000;\n' },
    { rel: 'src/main.ts', text: "import { ChatSession } from './im/chatSession.ts';\nimport { VOICE_MAX_MS } from './core/voiceLimits.ts';\nexport const f = () => import('./im/chatSession.ts');\n" }
  ]);
});
ok('注入式负样本 1：net/chat.ts 注入旧 im/voiceClip 直连被同一判据拒绝', () => {
  const files = [
    { rel: 'src/net/chat.ts', text: "import { VOICE_MAX_MS } from '../core/voiceLimits.ts';\n" },
    { rel: 'src/im/voiceClip.ts', text: "export { VOICE_MAX_MS } from '../core/voiceLimits.ts';\n" },
    { rel: VL, text: 'export const VOICE_MAX_MS = 15000;\n' }
  ];
  assertImLayering(files);
  files[0].text += "import { VOICE_MAX_BYTES } from '../im/voiceClip.ts';\n";
  assert.throws(() => assertImLayering(files), /src\/net\/chat\.ts.*src\/im\/voiceClip\.ts/);
});
ok('注入式负样本 2：core/voiceLimits.ts 注入 net 依赖或 DOM 全局被同一判据拒绝', () => {
  const files = [{ rel: VL, text: 'export const VOICE_SAMPLE_RATE = 8000;\n' }, { rel: 'src/net/bin.ts', text: 'export const x = 1;\n' }];
  assertImLayering(files);
  files[0].text += "import { x } from '../net/bin.ts';\n";
  assert.throws(() => assertImLayering(files), /src\/core\/voiceLimits\.ts（core）禁止 import src\/net\/bin\.ts（net）/);
  files[0].text = 'export const x = document.title;\n';
  assert.throws(() => assertImLayering(files), /document/);
});
ok('注入式负样本 3：im/voiceClip.ts 注入 render 依赖被同一判据拒绝', () => {
  const files = [
    { rel: 'src/im/voiceClip.ts', text: "export { VOICE_MAX_MS } from '../core/voiceLimits.ts';\n" },
    { rel: VL, text: 'export const VOICE_MAX_MS = 15000;\n' },
    { rel: 'src/render/scene.ts', text: 'export const x = 1;\n' }
  ];
  assertImLayering(files);
  files[0].text += "import { x } from '../render/scene.ts';\n";
  assert.throws(() => assertImLayering(files), /src\/im\/voiceClip\.ts（im）禁止 import src\/render\/scene\.ts（render）/);
});
ok('归位核对：src/im/ 七文件与 core/voiceLimits.ts 存在，七个旧根路径已移除，常量单一真源', () => {
  const rels = new Set(real.map((f) => f.rel));
  for (const p of [...IM_FILES, VL]) assert.ok(rels.has(p), `缺少归位文件 ${p}`);
  for (const p of IM_OLD) assert.equal(rels.has(p), false, `旧路径仍存在 ${p}`);
  const byRel = new Map(real.map((f) => [f.rel, f.text]));
  assert.match(byRel.get(VL), /export const VOICE_SAMPLE_RATE = 16000;/);
  assert.match(byRel.get(VL), /export const VOICE_MAX_MS = 15000;/);
  assert.match(byRel.get(VL), /VOICE_MAX_BYTES = \(VOICE_SAMPLE_RATE \* VOICE_MAX_MS\) \/ 1000 \/ 2; \/\/ 120000/);
  assert.match(byRel.get('src/im/voiceClip.ts'), /import \{ VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES \} from '\.\.\/core\/voiceLimits\.ts';/);
  assert.match(byRel.get('src/im/voiceClip.ts'), /export \{ VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES \};/);
  assert.match(byRel.get('src/net/chat.ts'), /from '\.\.\/core\/voiceLimits\.ts'/);
  // 语音采集/播放已外迁到 src/ui/voice/，常量与编解码真源仍归 core/voiceLimits + im/voiceClip
  assert.match(byRel.get('src/ui/voice/voiceRecorder.ts'), /from '\.\.\/\.\.\/im\/voiceClip\.ts'/);
  assert.match(byRel.get('src/ui/voice/voicePlayer.ts'), /from '\.\.\/\.\.\/core\/voiceLimits\.ts'/);
  assert.match(byRel.get('src/ui/voice/voicePlayer.ts'), /from '\.\.\/\.\.\/im\/voiceClip\.ts'/);
});

// ── T-52：src/shared/ 纯逻辑公共工具层（独立层，非白名单例外）───────────────
ok('T-52 正样本：audio/render/ui/net/core → src/shared/* 零违规，shared 零 src 依赖', () => {
  assert.deepEqual(neg([
    { rel: 'src/shared/math.ts', text: 'export const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));\n' },
    { rel: 'src/shared/bytes.ts', text: 'export const bytesToHex = (b) => b.length.toString(16);\n' },
    { rel: 'src/audio/ambience.ts', text: "import { clamp } from '../shared/math.ts';\n" },
    { rel: 'src/render/combat/horseRig.ts', text: "import { clamp01 } from '../../shared/math.ts';\n" },
    { rel: 'src/ui/controls.ts', text: "import { clamp } from '../shared/math.ts';\n" },
    { rel: 'src/net/bin.ts', text: "import { bytesToHex } from '../shared/bytes.ts';\n" },
    { rel: 'src/core/reviewController.ts', text: "import { clampLoose } from '../shared/math.ts';\n" }
  ]), []);
});
ok('注入式负样本：src/shared/* 注入 core/net 依赖、three 或 DOM 全局必须被拒', () => {
  const base = [
    { rel: 'src/shared/math.ts', text: 'export const clamp = (v) => v;\n' },
    { rel: 'src/core/x.ts', text: 'export const x = 1;\n' },
    { rel: 'src/net/bin.ts', text: 'export const y = 1;\n' }
  ];
  assert.deepEqual(neg(base), []);
  base[0].text += "import { x } from '../core/x.ts';\n";
  assert.throws(() => { const v = neg(base); assert.deepEqual(v, []); }, /src\/shared\/math\.ts/);
  base[0].text = "import * as THREE from 'three';\n";
  assert.throws(() => { const v = neg(base); assert.deepEqual(v, []); }, /three/);
  base[0].text = 'export const f = () => document.title;\n';
  assert.throws(() => { const v = neg(base); assert.deepEqual(v, []); }, /document/);
});
ok('注入式负样本：src/denoise/* 注入 ui/im 依赖、three 或 DOM 全局必须被拒', () => {
  const base = [
    { rel: 'src/denoise/denoisePort.ts', text: 'export const x = 1;\n' },
    { rel: 'src/ui/hud.ts', text: 'export const y = 1;\n' },
    { rel: 'src/im/chatSession.ts', text: 'export const z = 1;\n' }
  ];
  assert.deepEqual(neg(base), []);
  const bad = (text) => {
    const v = neg([{ ...base[0], text }, ...base.slice(1)]);
    assert.deepEqual(v, [], `坏实现应被拒：${text.slice(0, 48)}`);
  };
  assert.throws(() => bad("import { y } from '../ui/hud.ts';\n"), /denoise/);
  assert.throws(() => bad("import { z } from '../im/chatSession.ts';\n"), /denoise/);
  assert.throws(() => bad("import * as THREE from 'three';\n"), /three/);
  assert.throws(() => bad('export const f = () => window.innerWidth;\n'), /window/);
});

// ── T-53 / A-06：localStorage 键单一真源登记（core/storageKeys.ts）───────────
const REGISTRY_FILES = new Set(['src/shared/storageKeys.ts', 'src/core/storageKeys.ts']);
const CANONICAL_REGISTRY = 'src/shared/storageKeys.ts';
/** 2026-12-29 迁移前实查快照：8 个 localStorage 业务键，逐字锚定，零漂移 */
const EXPECTED_STORAGE_KEYS = Object.freeze({
  audio: 'qin-chess-audio',
  save: 'qin-chess-save-v1',
  settings: 'qin-chess-settings-v1',
  vault: 'qin-identity-vault-v1',
  trustedUids: 'qin-chat-trusted-v1',
  chatHistory: 'qin-chat-history-v1',
  danmakuOn: 'qin-danmaku-on',
  imBubblePos: 'qin-im-bubble-pos'
});
const STORAGE_CONSUMERS = [
  'src/audio/core/audioBus.ts', 'src/core/save.ts', 'src/core/settings.ts',
  'src/im/identityVault.ts', 'src/main.ts', 'src/net/chat.ts', 'src/ui/hud.ts'
];
const CORE_FACADE = [
  "import { STORAGE_KEYS, STORAGE_KEY_VALUES } from '../shared/storageKeys.ts';",
  'export { STORAGE_KEYS, STORAGE_KEY_VALUES };',
  'export function isKnownStorageKey(key) { return STORAGE_KEY_VALUES.includes(key); }',
  'export function assertUniqueStorageKeys() {}'
].join('\n');

function parseRegistryPairs(text) {
  const m = text.match(/export const STORAGE_KEYS\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\s*as const\)/);
  if (!m) return null;
  const pairs = [];
  const re = /^\s*([A-Za-z_$][\w$]*)\s*:\s*'(qin-[^']+)'/gm;
  let mm;
  while ((mm = re.exec(m[1]))) pairs.push([mm[1], mm[2]]);
  return pairs;
}

/** 同一判据：真实回归与注入式负样本共用（纯文本分析，不写盘） */
function analyzeStorageKeys(files) {
  const byRel = new Map(files.map((f) => [f.rel, f.text]));
  const violations = [];
  const canonical = byRel.get(CANONICAL_REGISTRY);
  if (!canonical) { violations.push(`缺少 ${CANONICAL_REGISTRY} 单一真源`); return { violations, pairs: [] }; }
  const pairs = parseRegistryPairs(canonical);
  if (!pairs) { violations.push(`${CANONICAL_REGISTRY} 缺少 Object.freeze 的 STORAGE_KEYS 字面量登记`); return { violations, pairs: [] }; }
  // 1) 键名唯一
  const seen = new Map();
  for (const [name, value] of pairs) {
    if (seen.has(value)) violations.push(`STORAGE_KEYS 键值重复：${name} 与 ${seen.get(value)} 同为 ${value}`);
    seen.set(value, name);
  }
  // 2) 既有 8 键逐字一致、零未登记（含 probe / sessionStorage 混入）
  const expected = Object.entries(EXPECTED_STORAGE_KEYS);
  const actual = new Map(pairs);
  for (const [name, value] of expected) {
    if (!actual.has(name)) violations.push(`STORAGE_KEYS 缺少既有键 ${name}`);
    else if (actual.get(name) !== value) violations.push(`STORAGE_KEYS.${name} 键名漂移：${actual.get(name)} != ${value}`);
  }
  for (const [name, value] of pairs) {
    if (!Object.prototype.hasOwnProperty.call(EXPECTED_STORAGE_KEYS, name)) {
      violations.push(`STORAGE_KEYS 含未登记项 ${name}=${value}`);
    }
    if (value.includes('__qin_im_probe__') || value === 'qin-flip-chain-seed-v1') {
      violations.push(`STORAGE_KEYS 禁止混入探针或 sessionStorage 键 ${value}`);
    }
  }
  // 3) core 门面导出校验函数并接线真源
  const core = byRel.get('src/core/storageKeys.ts');
  if (!core) violations.push('缺少 src/core/storageKeys.ts');
  else {
    const fromShared = /from\s*'\.\.\/shared\/storageKeys\.ts'/.test(core);
    const exportsCanonical = /export\s*\{[^}]*\bSTORAGE_KEYS\b[^}]*\}/.test(core);
    if (!fromShared || !exportsCanonical) {
      violations.push('src/core/storageKeys.ts 未从 shared 单一真源导出 STORAGE_KEYS');
    }
    for (const fn of ['isKnownStorageKey', 'assertUniqueStorageKeys']) {
      if (!new RegExp(`export function ${fn}\\b`).test(core)) {
        violations.push(`src/core/storageKeys.ts 缺少 ${fn}`);
      }
    }
  }
  // 4) 跨文件无重复字面量 / 存储调用无未登记 qin- 键
  const expectedValues = expected.map(([, v]) => v);
  for (const f of files) {
    if (REGISTRY_FILES.has(f.rel)) continue;
    const code = stripComments(f.text);
    for (const v of expectedValues) {
      if (code.includes(`'${v}'`) || code.includes(`"${v}"`)) {
        violations.push(`${f.rel} 散落既有键字面量 ${v}（应 import STORAGE_KEYS）`);
      }
    }
    const call = /\b(?:getItem|setItem|removeItem)\s*\(\s*['"](qin-[^'"]+)['"]/g;
    let cm;
    while ((cm = call.exec(code))) violations.push(`${f.rel} 存储调用含未登记键字面量 ${cm[1]}`);
  }
  return { violations, pairs };
}

/** 用 esbuild 加载真实 core/storageKeys.ts，校验运行时行为与冻结性 */
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
const keyBundle = esbuild.buildSync({
  entryPoints: [path.join(SRC, 'core', 'storageKeys.ts')],
  bundle: true, format: 'esm', write: false, platform: 'node', target: 'es2022', logLevel: 'silent'
});
const LIVE = await import('data:text/javascript;base64,' + Buffer.from(keyBundle.outputFiles[0].text).toString('base64'));

function assertStorageKeyContract(files) {
  assert.deepEqual(analyzeStorageKeys(files).violations, []);
}
function storageRegistrySource(pairs) {
  return 'export const STORAGE_KEYS = Object.freeze({\n' +
    pairs.map(([n, v]) => `  ${n}: '${v}'`).join(',\n') + '\n} as const);\n';
}

ok('T-53 正样本 1 · STORAGE_KEYS 8 键逐字一致、只读冻结、唯一且校验函数真实生效', () => {
  assert.deepEqual({ ...LIVE.STORAGE_KEYS }, EXPECTED_STORAGE_KEYS);
  assert.equal(Object.isFrozen(LIVE.STORAGE_KEYS), true);
  assert.equal(Object.isFrozen(LIVE.STORAGE_KEY_VALUES), true);
  assert.equal(LIVE.STORAGE_KEY_VALUES.length, 8);
  assert.doesNotThrow(() => LIVE.assertUniqueStorageKeys(LIVE.STORAGE_KEYS));
  assert.throws(() => LIVE.assertUniqueStorageKeys({ a: 'qin-chess-audio', b: 'qin-chess-audio' }), /重复 localStorage 键名/);
});
ok('T-53 正样本 2 · 真实源码 8 键全量登记、跨文件零散落字面量、7 个消费文件全部接线', () => {
  assertStorageKeyContract(real);
  const byRel = new Map(real.map((f) => [f.rel, f.text]));
  for (const rel of STORAGE_CONSUMERS) {
    assert.match(byRel.get(rel), /import \{ STORAGE_KEYS \} from/, `${rel} 未接线 STORAGE_KEYS`);
  }
  assert.equal(analyzeStorageKeys(real).pairs.length, 8);
});
ok('T-53 正样本 3 · isKnownStorageKey 接受既有 8 键并拒绝探针/sessionStorage/分片/通道标签', () => {
  for (const v of Object.values(EXPECTED_STORAGE_KEYS)) assert.equal(LIVE.isKnownStorageKey(v), true, v);
  for (const bad of ['__qin_im_probe__', 'qin-flip-chain-seed-v1', 'qin-flip-chain-seed-v1:1',
                     'qin-chat-history-v1:deadbeef', 'qin-move', 'qin-chat', 'qin-nonexistent-v1', '']) {
    assert.equal(LIVE.isKnownStorageKey(bad), false, bad);
  }
});
ok('T-53 注入式负样本 1 · 消费文件注入散落既有键字面量被同一判据拒绝', () => {
  const files = [
    { rel: CANONICAL_REGISTRY, text: storageRegistrySource(Object.entries(EXPECTED_STORAGE_KEYS)) },
    { rel: 'src/core/storageKeys.ts', text: CORE_FACADE },
    { rel: 'src/main.ts', text: "import { STORAGE_KEYS } from './core/storageKeys.ts';\nconst k = STORAGE_KEYS.trustedUids;\n" }
  ];
  assertStorageKeyContract(files);
  files[2].text += "localStorage.setItem('qin-chess-save-v1', '{}');\n";
  assert.throws(() => assertStorageKeyContract(files), /散落既有键字面量/);
});
ok('T-53 注入式负样本 2 · 真源注入重复键值被唯一性判据拒绝', () => {
  const pairs = Object.entries(EXPECTED_STORAGE_KEYS);
  const files = [
    { rel: CANONICAL_REGISTRY, text: storageRegistrySource(pairs) },
    { rel: 'src/core/storageKeys.ts', text: CORE_FACADE }
  ];
  assertStorageKeyContract(files);
  files[0].text = storageRegistrySource([...pairs, ['dup', 'qin-chess-audio']]);
  assert.throws(() => assertStorageKeyContract(files), /键值重复/);
});
ok('T-53 注入式负样本 3 · 真源注入探针/sessionStorage 键、删减既有键或键名漂移被拒绝', () => {
  const pairs = Object.entries(EXPECTED_STORAGE_KEYS);
  const files = [
    { rel: CANONICAL_REGISTRY, text: storageRegistrySource(pairs) },
    { rel: 'src/core/storageKeys.ts', text: CORE_FACADE }
  ];
  assertStorageKeyContract(files);
  files[0].text = storageRegistrySource([...pairs, ['probe', '__qin_im_probe__'], ['flipSeed', 'qin-flip-chain-seed-v1']]);
  assert.throws(() => assertStorageKeyContract(files), /禁止混入探针或 sessionStorage 键/);
  files[0].text = storageRegistrySource(pairs.filter(([n]) => n !== 'danmakuOn'));
  assert.throws(() => assertStorageKeyContract(files), /缺少既有键 danmakuOn/);
  files[0].text = storageRegistrySource([...pairs.filter(([n]) => n !== 'audio'), ['audio', 'qin-chess-audio-v2']]);
  assert.throws(() => assertStorageKeyContract(files), /键名漂移/);
});
ok('T-53 注入式负样本 4 · 消费文件存储调用注入未登记 qin- 键被同一判据拒绝', () => {
  const files = [
    { rel: CANONICAL_REGISTRY, text: storageRegistrySource(Object.entries(EXPECTED_STORAGE_KEYS)) },
    { rel: 'src/core/storageKeys.ts', text: CORE_FACADE },
    { rel: 'src/ui/hud.ts', text: "import { STORAGE_KEYS } from '../core/storageKeys.ts';\n" }
  ];
  assertStorageKeyContract(files);
  files[2].text += "localStorage.getItem('qin-new-unregistered-v1');\n";
  assert.throws(() => assertStorageKeyContract(files), /未登记键字面量/);
});

// ── T-54：src/ 相对导入说明符统一为 .ts（零相对 .js 说明符）──────────────────
/** 同一判据：复用 extractSpecifiers（静态 import / export-from / 动态 import），仅约束相对说明符 */
function analyzeSpecifiers(files) {
  const violations = [];
  for (const f of files) {
    for (const spec of extractSpecifiers(f.text)) {
      if (spec.startsWith('.') && spec.endsWith('.js')) {
        violations.push(`${f.rel} 相对导入说明符必须使用 .ts：${spec}`);
      }
    }
  }
  return violations;
}
function assertSpecifiers(files) {
  assert.deepEqual(analyzeSpecifiers(files), []);
}

ok('T-54 正样本 1 · 真实 src/ 全量相对导入说明符统一 .ts、零 .js 相对说明符，裸包 .js 不受影响', () => {
  assertSpecifiers(real);
  let tsRel = 0;
  for (const f of real) for (const spec of extractSpecifiers(f.text)) if (spec.startsWith('.') && spec.endsWith('.ts')) tsRel++;
  assert.ok(tsRel >= 200, `相对 .ts 说明符数量异常偏少：${tsRel}`);
  const byRel = new Map(real.map((f) => [f.rel, f.text]));
  assert.match(byRel.get('src/im/chatCrypto.ts'), /from '\.\.\/net\/bin\.ts'/);
  assert.match(byRel.get('src/net/chat.ts'), /from '\.\.\/core\/voiceLimits\.ts'/);
  assert.match(byRel.get('src/im/chatCrypto.ts'), /from '@noble\/hashes\/sha2\.js'/);
  assert.match(byRel.get('src/render/boardMesh.ts'), /from 'three\/addons\/utils\/BufferGeometryUtils\.js'/);
});
ok('T-54 正样本 2 · 静态 / 再导出 / 动态 .ts 相对说明符与裸包 .js import、运行时 worker 字符串均不误报', () => {
  assertSpecifiers([
    { rel: 'src/im/a.ts', text: [
      "import { concatBytes } from '../net/bin.ts';",
      "export { utf8Encode } from '../net/bin.ts';",
      "import { sha256 } from '@noble/hashes/sha2.js';",
      "import jsQR from 'jsqr';",
      "const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });",
      "export const f = () => import('./identity.ts');",
      "// 注释中的 './legacy.js' 非模块说明符"
    ].join('\n') }
  ]);
});
ok('T-54 注入式负样本 1 · 假模块注入 .js 相对 import / 再导出 / 动态 import 被同一判据拒绝', () => {
  const files = [
    { rel: 'src/im/a.ts', text: "import { concatBytes } from '../net/bin.ts';\nexport const f = () => import('./identity.ts');\n" },
    { rel: 'src/im/b.ts', text: "import { sha256 } from '@noble/hashes/sha2.js';\n" }
  ];
  assertSpecifiers(files);
  files[0].text += "import { x } from '../net/bin.js';\n";
  assert.throws(() => assertSpecifiers(files), /src\/im\/a\.ts.*\.\.\/net\/bin\.js/);
  files[0].text = "export { x } from './identity.js';\n";
  assert.throws(() => assertSpecifiers(files), /src\/im\/a\.ts.*\.\/identity\.js/);
  files[0].text = "export const f = () => import('./identity.js');\n";
  assert.throws(() => assertSpecifiers(files), /src\/im\/a\.ts.*\.\/identity\.js/);
  files[0].text = "import { sha256 } from '@noble/hashes/sha2.js';\n";
  assertSpecifiers(files); // 裸包 .js 不得误报
});
ok('T-54 注入式负样本 2 · 真实源码注入 .js 相对说明符被同一判据拒绝（裸包 import 不误报）', () => {
  const src = real.map((f) => ({ ...f }));
  assertSpecifiers(src);
  const chat = src.find((f) => f.rel === 'src/net/chat.ts');
  assert.ok(chat && chat.text.includes("from './bin.ts'"));
  chat.text = chat.text.replace("from './bin.ts'", "from './bin.js'");
  assert.throws(() => assertSpecifiers(src), /src\/net\/chat\.ts.*\.\/bin\.js/);
  chat.text = chat.text.replace("from './bin.js'", "from '@noble/ciphers/aes.js'");
  assertSpecifiers(src);
});

// ── A5：audio 子目录化 + ambience 不依赖 sfx / audio 内部无循环依赖 ─────────
const A5_BASE = [
  { rel: 'src/audio/data/recipes.ts', text: 'export const FACTION_SHIFT = { r: 1.06, b: 0.94 };\n' },
  { rel: 'src/audio/data/sampleBank.ts', text: 'export const SAMPLE_MANIFEST = {};\n' },
  { rel: 'src/audio/core/audioBus.ts', text: [
    "import { clamp } from '../../shared/math.ts';",
    "import { FACTION_SHIFT } from '../data/recipes.ts';",
    'export const settings = { sfxVol: 1.0, ambientVol: 0.34 };',
    'export const AUDIO_INTERNALS = {};',
    'export function getSFXVolume() { return settings.sfxVol; }',
    'export function getAmbientVolume() { return settings.ambientVol; }',
    'export function playSfxEvent() { return false; }'
  ].join('\n') + '\n' },
  { rel: 'src/audio/core/ambientPolicy.ts', text: 'export const decideAmbientStart = () => "start";\n' },
  { rel: 'src/audio/sfx/engine.ts', text: [
    "import { AUDIO_INTERNALS } from '../core/audioBus.ts';",
    "import { FACTION_SHIFT } from '../data/recipes.ts';",
    'export const SFX = { _internals: AUDIO_INTERNALS, getSFXVolume: () => 1.0 };'
  ].join('\n') + '\n' },
  { rel: 'src/audio/ambience/ambience.ts', text: [
    "import { AUDIO_INTERNALS, getAmbientVolume, getSFXVolume, playSfxEvent } from '../core/audioBus.ts';",
    "import { decideAmbientStart } from '../core/ambientPolicy.ts';",
    "import { FACTION_SHIFT } from '../data/recipes.ts';",
    'export class AmbienceSystem { start() { return decideAmbientStart(); } }'
  ].join('\n') + '\n' },
  { rel: 'src/audio/sfx.ts', text: "export { SFX } from './sfx/engine.ts';\n" },
  { rel: 'src/audio/ambience.ts', text: "export { AmbienceSystem } from './ambience/ambience.ts';\n" },
  { rel: 'src/audio/ambientPolicy.ts', text: "export * from './core/ambientPolicy.ts';\n" },
  { rel: 'src/audio/recipes.ts', text: "export * from './data/recipes.ts';\n" },
  { rel: 'src/audio/sampleBank.ts', text: "export * from './data/sampleBank.ts';\n" }
];
const a5Clone = () => A5_BASE.map((f) => ({ ...f }));
function assertA5(files) {
  assert.deepEqual(analyze(files).violations, []);
}

ok('A5 正样本：data ← core ← {sfx, ambience} 单向依赖 + 门面再导出零违规（ambience 不依赖 sfx）', () => {
  assertA5(a5Clone());
  assert.equal(audioGroupOf('src/audio/ambience/ambience.ts'), 'ambience');
  assert.equal(audioGroupOf('src/audio/sfx/engine.ts'), 'sfx');
  assert.equal(audioGroupOf('src/audio/core/audioBus.ts'), 'core');
});
ok('A5 注入式负样本 1：ambience/ambience.ts 注入 ../sfx/engine.ts 必须被同一判据拒绝', () => {
  const files = a5Clone();
  assertA5(files);
  files[5].text += "import { SFX } from '../sfx/engine.ts';\n";
  assert.throws(() => assertA5(files), /ambience\/ambience\.ts.*sfx\/engine\.ts/);
});
ok('A5 注入式负样本 2：ambience 门面注入 ./sfx.ts、core 注入 sfx 形成反向/循环依赖必须被拒', () => {
  const files = a5Clone();
  assertA5(files);
  files[7].text += "import { SFX } from './sfx.ts';\n";
  assert.throws(() => assertA5(files), /ambience\.ts.*sfx\.ts/);
  files[7].text = "export { AmbienceSystem } from './ambience/ambience.ts';\n";
  files[2].text += "import { SFX } from '../sfx/engine.ts';\n";
  assert.throws(() => assertA5(files), /core\/audioBus\.ts.*sfx\/engine\.ts/);
  files[2].text = A5_BASE[2].text + "import { AmbienceSystem } from '../ambience/ambience.ts';\n";
  files[4].text += "import { AmbienceSystem } from '../ambience/ambience.ts';\n";
  assert.throws(() => assertA5(files), /循环依赖/);
});
ok('A5 真实源码核对：子目录齐全、ambience 零 sfx import、音量与总线单一真源在 core/audioBus.ts', () => {
  const rels = new Set(real.map((f) => f.rel));
  for (const p of ['src/audio/core/audioBus.ts', 'src/audio/core/ambientPolicy.ts',
                   'src/audio/sfx/engine.ts', 'src/audio/ambience/ambience.ts',
                   'src/audio/data/recipes.ts', 'src/audio/data/sampleBank.ts',
                   'src/audio/sfx.ts', 'src/audio/ambience.ts']) {
    assert.ok(rels.has(p), `缺少子目录/门面文件 ${p}`);
  }
  const byRel = new Map(real.map((f) => [f.rel, f.text]));
  const amb = byRel.get('src/audio/ambience/ambience.ts');
  assert.match(amb, /from '\.\.\/core\/audioBus\.ts'/);
  assert.equal(/from ['"][^'"]*sfx(\/[^'"]*)?\.ts['"]/.test(amb), false, 'ambience 不得 import sfx');
  assert.match(byRel.get('src/audio/core/audioBus.ts'), /export function getSFXVolume\(\)/);
  assert.match(byRel.get('src/audio/core/audioBus.ts'), /export const AUDIO_INTERNALS/);
  assert.match(byRel.get('src/audio/sfx/engine.ts'), /_internals: AUDIO_INTERNALS/);
  assert.equal(analyze(real).violations.length, 0);
});

console.log(`\nLAYERING: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'} | 违规 ${res.violations.length} | 白名单命中 ${res.whitelistHits.length}`);
if (res.violations.length) {
  for (const v of res.violations) console.error('  ❌ ' + v);
}
