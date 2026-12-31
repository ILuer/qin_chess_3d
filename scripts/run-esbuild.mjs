#!/usr/bin/env node
/**
 * scripts/run-esbuild.mjs —— 门禁脚本的**版本无关加载器**
 *
 * 为什么需要它：
 *   check-piece-contract 直接 `import '../src/render/*.ts'`，历史靠
 *   `node --experimental-strip-types` 才能跑。该开关只在 Node ≥ 22.6 存在，
 *   CI 固定 Node 22 没问题，但 CF Pages 构建节点的 Node 版本不受我们控制
 *   （默认档位可能是 20）——一旦落到 20，命令直接报 `bad option:
 *   --experimental-strip-types`，构建失败 ⇒ 上线被阻断。
 *
 *   本加载器改用 esbuild（已在 devDependencies，CI/Pages 的 npm ci 必装）
 *   把目标脚本连同其 TS import 打成单文件后运行，彻底去掉 Node 版本依赖。
 *   项目内其余门禁脚本（gait/pawnidle/followcam/...）早已是同一范式。
 *
 * 用法：node scripts/run-esbuild.mjs <相对仓库根的 .mjs 路径>
 *   check:contract 里：node scripts/run-esbuild.mjs scripts/check-piece-contract.mjs
 *
 * 不改被加载脚本一行业务代码：断言逻辑、退出码语义（失败 process.exit(1)）原样保留。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'vendor', 'three-r185');
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));

/**
 * three 供应商别名（与 build.mjs 同源）：门禁脚本导入含 three 的 TS 模块时，
 * 必须解析到 vendor/three-r185 而非 node_modules（仓库不装 three 包）。
 * 单 bundle 编译保证门禁判据与真实模块共享同一份实例，绝不产生第二份副本。
 */
const threeVendorPlugin = {
  name: 'three-vendor',
  setup(build) {
    // P4 方案 A：与 build.mjs 同源 —— three 也解析到 three.webgpu.js（单引擎，门禁与产物一致）
    build.onResolve({ filter: /^three$/ }, () => ({ path: path.join(VENDOR, 'three.webgpu.js'), namespace: 'file' }));
    build.onResolve({ filter: /^three\/webgpu$/ }, () => ({ path: path.join(VENDOR, 'three.webgpu.js'), namespace: 'file' }));
    build.onResolve({ filter: /^three\/addons\// }, args => {
      const rel = args.path.slice('three/addons/'.length);
      const p = path.join(VENDOR, 'addons', rel);
      return { path: fs.existsSync(p) ? p : p + '.js', namespace: 'file' };
    });
  }
};

const target = process.argv[2];
if (!target) {
  console.error('[run-esbuild] 缺少目标脚本参数');
  process.exit(2);
}
const entry = path.resolve(ROOT, target);
if (!entry.startsWith(ROOT + path.sep)) {
  console.error(`[run-esbuild] 目标脚本必须在仓库内：${target}`);
  process.exit(2);
}

const result = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
  target: 'es2022',
  logLevel: 'silent',
  plugins: [threeVendorPlugin]
});

const tmp = path.join(os.tmpdir(), `qin-contract-${process.pid}-${path.basename(entry, '.mjs')}.mjs`);
fs.writeFileSync(tmp, result.outputFiles[0].text, 'utf8');
try {
  await import(pathToFileURL(tmp).href);
} finally {
  try { fs.unlinkSync(tmp); } catch { /* 临时文件清理失败不影响门禁结论 */ }
}
