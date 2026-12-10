/**
 * esbuild 多入口构建脚本。
 *
 * 产物（4 类）：
 * 1. `dist/launcher/index.mjs` —— ESM，内联 `yaml`；
 * 2. `dist/hooks/{pre-invocation,stop,pre-tool-use}.mjs` —— ESM，**零第三方依赖**；
 * 3. `dist/st-server-plugin/index.mjs` —— ESM，SillyTavern Server Plugin；
 * 4. `dist/st-ui-extension/{manifest.json,index.js,style.css}` —— 浏览器 ESM。
 *
 * 说明：安全模式路线 1 已于 2026-12-01 合规加固中永久退役，hooks 产物只剩上述
 * 三个入口（无头环境统一走 `--headless-acp`），不存在任何「辅助改名脚本」产物。
 *
 * 硬约束：
 * - hooks / server plugin 只允许 `node:*` 导入；
 * - UI 扩展不得引用任何 Node 模块；
 * - Launcher 允许内联唯一第三方运行时依赖 `yaml`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function log(message) {
  console.log(`[build] ${message}`);
}

function fail(message) {
  console.error(`[build] ${message}`);
  process.exit(1);
}

/**
 * 以根目录 package.json#version 为唯一真相源读取插件版本号，并校验非空。
 */
function readPackageVersion() {
  const pkgPath = path.join(ROOT, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    fail(`缺少根目录 package.json：${pkgPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
  if (!version) {
    fail('根目录 package.json 缺少有效的 version 字段。');
  }
  return version;
}

/**
 * 同步 JSON 清单文件中的 version 字段，仅在值不一致时写回以避免无意义的 mtime 变动。
 */
function syncJsonManifestVersion(relativeFile, version) {
  const absolute = path.join(ROOT, relativeFile);
  if (!fs.existsSync(absolute)) {
    fail(`缺少清单文件：${relativeFile}`);
  }
  const raw = fs.readFileSync(absolute, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed?.version === version) {
    return false;
  }
  parsed.version = version;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const next = JSON.stringify(parsed, null, 2).replace(/\n/g, eol) + eol;
  fs.writeFileSync(absolute, next, 'utf8');
  log(`同步清单版本：${relativeFile} -> ${version}`);
  return true;
}

const PLUGIN_VERSION = readPackageVersion();
log(`插件版本真相源（package.json）：v${PLUGIN_VERSION}`);
syncJsonManifestVersion('plugin.json', PLUGIN_VERSION);
syncJsonManifestVersion('src/st-ui-extension/manifest.json', PLUGIN_VERSION);

/* ------------------------------------------------------------------ *
 * 1. 类型检查
 * ------------------------------------------------------------------ */

const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(tscBin)) {
  fail(`未找到 TypeScript：${tscBin}，请先运行 npm install。`);
}

log('tsc --noEmit …');
const tsc = spawnSync(process.execPath, [tscBin, '--noEmit'], {
  cwd: ROOT,
  stdio: 'inherit',
});
if (tsc.status !== 0) {
  fail(`类型检查失败（exit ${String(tsc.status)}）。`);
}

/* ------------------------------------------------------------------ *
 * 2. 入口表
 * ------------------------------------------------------------------ */

/**
 * @typedef {{
 *   name: string,
 *   entry: string,
 *   outfile: string,
 *   platform: 'node'|'browser',
 *   format: 'esm'|'iife',
 *   banner?: string,
 *   needsRequireShim?: boolean,
 * }} BuildEntry
 */

/** @type {BuildEntry[]} */
const ENTRIES = [
  {
    name: 'launcher',
    entry: 'src/launcher/index.ts',
    outfile: 'dist/launcher/index.mjs',
    platform: 'node',
    format: 'esm',
    // yaml 为 CJS 包；esbuild 打包进 ESM 时需注入 createRequire 以支持其内部 require。
    needsRequireShim: true,
  },
  {
    name: 'hooks/pre-invocation',
    entry: 'src/hooks/pre-invocation.ts',
    outfile: 'dist/hooks/pre-invocation.mjs',
    platform: 'node',
    format: 'esm',
  },
  {
    name: 'hooks/stop',
    entry: 'src/hooks/stop.ts',
    outfile: 'dist/hooks/stop.mjs',
    platform: 'node',
    format: 'esm',
  },
  {
    name: 'hooks/pre-tool-use',
    entry: 'src/hooks/pre-tool-use.ts',
    outfile: 'dist/hooks/pre-tool-use.mjs',
    platform: 'node',
    format: 'esm',
  },
  {
    name: 'st-server-plugin',
    entry: 'src/st-server-plugin/index.ts',
    outfile: 'dist/st-server-plugin/index.mjs',
    platform: 'node',
    format: 'esm',
  },
  {
    name: 'st-ui-extension',
    entry: 'src/st-ui-extension/index.ts',
    outfile: 'dist/st-ui-extension/index.js',
    platform: 'browser',
    format: 'esm',
    banner: '/* Antigravity Tavern Bridge UI — 由 esbuild 打包，零外部依赖。 */',
  },
];

for (const entry of ENTRIES) {
  if (!fs.existsSync(path.join(ROOT, entry.entry))) {
    fail(`必需入口缺失：${entry.entry}`);
  }
}

/* ------------------------------------------------------------------ *
 * 3. 打包
 * ------------------------------------------------------------------ */

fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });

for (const entry of ENTRIES) {
  const absoluteEntry = path.join(ROOT, entry.entry);
  const outfile = path.join(ROOT, entry.outfile);

  const bannerLines = [];
  if (entry.needsRequireShim) {
    bannerLines.push(
      "import { createRequire as __agyCreateRequire } from 'node:module';",
      'const require = __agyCreateRequire(import.meta.url);',
    );
  }
  if (entry.banner) bannerLines.push(entry.banner);

  await esbuild.build({
    entryPoints: [absoluteEntry],
    outfile,
    bundle: true,
    platform: entry.platform,
    target: entry.platform === 'browser' ? ['chrome120'] : ['node20'],
    format: entry.format,
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    logLevel: 'warning',
    banner: bannerLines.length > 0 ? { js: bannerLines.join('\n') } : undefined,
    external: entry.platform === 'node' ? ['node:*'] : [],
    define: {
      'process.env.NODE_ENV': '"production"',
      __AGY_PLUGIN_VERSION__: JSON.stringify(PLUGIN_VERSION),
    },
  });

  const size = fs.statSync(outfile).size;
  log(`构建完成：${entry.outfile}（${(size / 1024).toFixed(1)} KB）`);
}

/* ------------------------------------------------------------------ *
 * 4. UI 扩展静态资产
 * ------------------------------------------------------------------ */

const uiDistDir = path.join(ROOT, 'dist', 'st-ui-extension');
const uiSourceDir = path.join(ROOT, 'src', 'st-ui-extension');
for (const file of ['manifest.json', 'style.css']) {
  const source = path.join(uiSourceDir, file);
  if (!fs.existsSync(source)) fail(`缺少 UI 扩展静态资产：${source}`);
  fs.copyFileSync(source, path.join(uiDistDir, file));
  log(
    `复制 UI 资产：dist/st-ui-extension/${file}（${(fs.statSync(source).size / 1024).toFixed(1)} KB）`,
  );
}

/* ------------------------------------------------------------------ *
 * 5. 依赖纯度检查（hooks / server plugin 只允许 node:*）
 * ------------------------------------------------------------------ */

function assertNodeOnlyImports(relativeFile) {
  const absolute = path.join(ROOT, relativeFile);
  const source = fs.readFileSync(absolute, 'utf8');
  const specifiers = new Set();
  const importRe = /\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const requireRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = importRe.exec(source))) specifiers.add(match[1]);
  while ((match = requireRe.exec(source))) specifiers.add(match[1]);
  const offending = [...specifiers].filter(
    (specifier) => !specifier.startsWith('node:'),
  );
  if (offending.length > 0) {
    fail(`${relativeFile} 含非 node:* 依赖：${offending.join(', ')}`);
  }
  log(
    `依赖纯度通过：${relativeFile}（导入：${[...specifiers].join(', ') || '无'}）`,
  );
}

assertNodeOnlyImports('dist/hooks/pre-invocation.mjs');
assertNodeOnlyImports('dist/hooks/stop.mjs');
assertNodeOnlyImports('dist/hooks/pre-tool-use.mjs');
assertNodeOnlyImports('dist/st-server-plugin/index.mjs');

log('全部构建通过。');
