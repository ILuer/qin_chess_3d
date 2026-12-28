#!/usr/bin/env node
/**
 * check-layering.mjs —— 源码分层依赖门禁（T-03，纯 Node / 零 three）
 *
 * 目的：把「core 零外依 / ai 只依赖 core / render 只依赖 render+core / audio 自洽 /
 *       net 不碰 three / ui 只碰 core+局部 net / 只有入口可任意跨层」固化成自动门禁。
 * 做法：正则解析 src/**\/*.ts 的静态 import / export-from / 动态 import('...')（支持 .js→.ts 说明符），
 *       按相对路径解析到 src 内文件后判层；外部包只做禁入矩阵（three）。
 * 纪律：只读扫描，不改任何源码；白名单写死并注明「待哪张票消除」——只允许收紧，不允许新增。
 * 负样本在内存伪文件上跑（不写盘）：跨层 / three 禁入 / DOM 禁入 / 白名单外 root 跨层。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  /** net 允许 import 的 root 模块（A-01 归位 voiceClip 后收紧为空） */
  netRoot: ['src/voiceClip.ts'],
  /** ui 允许 import 的 net / root 模块（A-01 归位后收紧） */
  uiNet: ['src/net/bin.ts'],
  uiRoot: ['src/voiceClip.ts'],
  /** core 允许出现 browser 全局的文件（本地存储适配；待设置/存档包一层 storage 端口后收紧） */
  coreDom: ['src/core/settings.ts', 'src/core/save.ts'],
  /** root 非入口文件允许依赖的层（当前：core/net/root；禁止 render/ui/audio/ai/three） */
  rootTargets: ['core', 'net', 'root']
};

export function layerOf(rel) {
  if (rel === 'src/main.ts' || rel === 'src/flipRuntime.ts') return 'entry';
  if (rel.startsWith('src/core/')) return 'core';
  if (rel.startsWith('src/ai/')) return 'ai';
  if (rel.startsWith('src/render/')) return 'render';
  if (rel.startsWith('src/audio/')) return 'audio';
  if (rel.startsWith('src/net/')) return 'net';
  if (rel.startsWith('src/ui/')) return 'ui';
  if (rel.startsWith('src/types/')) return 'types';
  return 'root';
}

const ALLOW = {
  core: ['core'],
  ai: ['ai', 'core'],
  render: ['render', 'core'],
  audio: ['audio'],
  net: ['net', 'core'],
  ui: ['ui', 'core'],
  root: WL.rootTargets,
  types: []
};
const THREE_BAN = new Set(['core', 'ai', 'audio', 'net', 'root']); // 不得 import three / three/*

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
      const toLayer = layerOf(tgt);
      const okBase = (ALLOW[fromLayer] || []).includes(toLayer);
      if (okBase) continue;

      // 白名单例外
      if (fromLayer === 'net' && toLayer === 'root' && WL.netRoot.includes(tgt)) { whitelistHits.push(`${f.rel} → ${tgt}（netRoot 白名单，待 A-01）`); continue; }
      if (fromLayer === 'ui' && toLayer === 'net' && WL.uiNet.includes(tgt)) { whitelistHits.push(`${f.rel} → ${tgt}（uiNet 白名单，待 A-01）`); continue; }
      if (fromLayer === 'ui' && toLayer === 'root' && WL.uiRoot.includes(tgt)) { whitelistHits.push(`${f.rel} → ${tgt}（uiRoot 白名单，待 A-01）`); continue; }
      note(`${f.rel}（${fromLayer}）禁止 import ${tgt}（${toLayer}）`);
    }

    // core / ai 禁 browser 全局（document./window.）
    if (fromLayer === 'core' || fromLayer === 'ai') {
      if (WL.coreDom.includes(f.rel)) { /* 白名单 */ }
      else {
        const code = stripComments(f.text);
        if (/\b(?:document|window)\s*\./.test(code)) note(`${f.rel}（${fromLayer}）禁止访问 document./window.（应保持纯逻辑）`);
      }
    }
  }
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
ok('A · 基线无分层违规（core/ai/render/audio/net/ui/root）', () => {
  assert.deepEqual(res.violations, []);
});
ok('B · 白名单未扩大（仅 5 个文件级白名单条目，均已注明消除去向）', () => {
  assert.deepEqual(Object.keys(WL).sort(), ['coreDom', 'netRoot', 'rootTargets', 'uiNet', 'uiRoot']);
  assert.ok(WL.netRoot.length <= 1 && WL.uiNet.length <= 1 && WL.uiRoot.length <= 1 && WL.coreDom.length <= 2);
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
ok('正样本：白名单内 net → voiceClip 不误报', () => {
  const v = neg([
    { rel: 'src/net/a.ts', text: "import { x } from '../voiceClip.ts';\n" },
    { rel: 'src/voiceClip.ts', text: 'export const x = 1;\n' }
  ]);
  assert.deepEqual(v, []);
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

console.log(`\nLAYERING: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'} | 违规 ${res.violations.length} | 白名单命中 ${res.whitelistHits.length}`);
if (res.violations.length) {
  for (const v of res.violations) console.error('  ❌ ' + v);
}
