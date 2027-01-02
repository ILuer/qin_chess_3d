#!/usr/bin/env node
/**
 * verify-online-headers.mjs —— 线上响应头（Cache-Control）漂移检测 · 发布 runbook 配套（P1-7）
 *
 * 为什么需要：CF zone 级配置（Browser Cache TTL / Cache Rules）在仓库外；一旦被改回默认（如 4h），
 * 源站 _headers 的 no-cache / must-revalidate 会被边缘改写为 max-age=14400。仓库内门禁（读 _headers）
 * 测不到这种漂移，发布后须由本脚本对线上逐路径核对。
 *
 * 用法：node scripts/verify-online-headers.mjs [baseUrl ...]
 *       缺省校验 dev + prod；全部符合退出码 0，任一不符退出码 1。
 * 不进 run-gates（需联网，属发布后核对）。
 */
const DEFAULT_BASES = ['https://dev.chess.game.iluer.com', 'https://chess.game.iluer.com'];
/** 期望与仓库 _headers 一一对应（改 _headers 时同步本表；check-sw-cache 门禁守 _headers 内部一致性） */
const EXPECT = [
  ['/', ['no-cache', 'no-transform']],
  ['/index.html', ['no-cache', 'no-transform']],
  ['/sw.js', ['no-cache']],
  ['/dist/main.js', ['must-revalidate']],
  ['/dist/worker.js', ['must-revalidate']],
  ['/dist/assets-manifest.json', ['must-revalidate']],
  ['/styles/main.css', ['must-revalidate']],
];

async function head(base, path) {
  const res = await fetch(base + path, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
  return { status: res.status, cc: res.headers.get('cache-control') || '' };
}

async function checkBase(base) {
  const fails = [];
  for (const [p, want] of EXPECT) {
    try {
      const r = await head(base, p);
      if (r.status !== 200) { fails.push(`${p} HTTP ${r.status}`); continue; }
      for (const token of want) {
        if (!r.cc.includes(token)) fails.push(`${p} Cache-Control=${JSON.stringify(r.cc)} 缺少 ${token}`);
      }
    } catch (e) { fails.push(`${p} 请求失败：${e.message}`); }
  }
  // chunks：从线上 manifest 动态取一个真实 chunk（文件名含内容哈希 → 期望 immutable）
  try {
    const res = await fetch(base + '/dist/assets-manifest.json', { signal: AbortSignal.timeout(15000) });
    const m = await res.json();
    const chunk = (m.files || []).find((f) => String(f).startsWith('dist/chunks/'));
    if (!chunk) fails.push('assets-manifest.json 中找不到 dist/chunks/* 条目');
    else {
      const p = '/' + chunk;
      const r = await head(base, p);
      if (r.status !== 200 || !r.cc.includes('immutable')) {
        fails.push(`${p} Cache-Control=${JSON.stringify(r.cc)} 期望包含 immutable`);
      }
    }
  } catch (e) { fails.push(`assets-manifest.json 读取失败：${e.message}`); }
  return fails;
}

const bases = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const targets = bases.length ? bases : DEFAULT_BASES;
let bad = 0;
for (const base of targets) {
  let fails;
  try { fails = await checkBase(base); }
  catch (e) { fails = ['整体检查异常：' + e.message]; }
  if (fails.length) {
    bad += fails.length;
    console.error(`✗ ${base}`);
    for (const f of fails) console.error('   - ' + f);
  } else {
    console.log(`✓ ${base} 响应头符合 _headers 期望（${EXPECT.length + 1} 项）`);
  }
}
if (bad) {
  console.error(`\n[online-headers] FAIL（${bad} 项不符）——先查 CF zone 的 Browser Cache TTL / Cache Rules，不是改 _headers`);
  process.exit(1);
}
console.log('\n[online-headers] PASS：dev/prod 响应头未漂移');
