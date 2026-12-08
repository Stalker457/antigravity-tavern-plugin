/**
 * 外部 / Docker SillyTavern 独立部署工具（纯 Node ESM，零第三方依赖）。
 *
 * 用途：把 `dist/` 里已构建好的 Bridge 服务端插件与 UI 扩展，部署到**外部**
 * （非 Antigravity 宿主托管的）SillyTavern 实例中：
 *
 * 1. `<stPluginsDir>/agy-tavern-bridge/index.mjs` —— Server Plugin；
 * 2. `<stDataDir>/default-user/extensions/agy-tavern-bridge-ui/` —— UI 扩展三件套；
 * 3. `<pluginDataDir>/bridge-config.json` —— 端口 / 主机 / 强随机桥接密钥。
 *
 * 红线：
 * - 只使用 `node:*` 内置模块，绝不引入任何第三方 npm 依赖；
 * - 绝不打印完整明文密钥，摘要里只保留脱敏前缀；
 * - `bridge-config.json` 已存在时默认**绝不覆盖**，避免破坏既有密钥；
 * - 所有路径均由调用方显式传入，测试只在 `os.tmpdir()` 临时目录内运行；
 * - 仅在直接执行本脚本时运行 `main()`，被单测 `import` 时绝不触发 CLI。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 与 `plugin.json` 一致的插件标识。 */
const PLUGIN_ID = 'antigravity-tavern-plugin';
/** SillyTavern Server Plugin 目录名（与服务端插件路由前缀一致）。 */
const SERVER_PLUGIN_ID = 'agy-tavern-bridge';
/** UI 扩展目录名。 */
const UI_EXTENSION_ID = 'agy-tavern-bridge-ui';
/** `bridge-config.json` 文件名。 */
const BRIDGE_CONFIG_NAME = 'bridge-config.json';

/** 密钥随机字节数：32 字节 -> 64 位十六进制。 */
const BRIDGE_SECRET_BYTES = 32;
/** 默认 SillyTavern 端口 / 主机。 */
const DEFAULT_ST_PORT = 8000;
const DEFAULT_ST_HOST = '127.0.0.1';

/** 服务端插件必需产物（相对 `dist/`）。 */
const SERVER_PLUGIN_ARTIFACT = 'st-server-plugin/index.mjs';
/** UI 扩展必需产物（相对 `dist/st-ui-extension/`）。 */
const UI_EXTENSION_ARTIFACTS = ['index.js', 'style.css', 'manifest.json'];

/** 参数解析错误 / 部署校验错误统一使用该类，便于调用方精确区分。 */
export class ExportBundleError extends Error {
  /** @param {string} message 简体中文可读错误。 */
  constructor(message) {
    super(message);
    this.name = 'ExportBundleError';
  }
}

/* ------------------------------------------------------------------ *
 * 1. 参数解析
 * ------------------------------------------------------------------ */

/** 带取值的长参数 -> 结果字段名。 */
const VALUE_FLAGS = new Map([
  ['--dist-dir', 'distDir'],
  ['--st-root', 'stRoot'],
  ['--st-plugins-dir', 'stPluginsDir'],
  ['--st-data-dir', 'stDataDir'],
  ['--plugin-data-dir', 'pluginDataDir'],
  ['--st-port', 'stPort'],
  ['--st-host', 'stHost'],
]);

/** 无取值的布尔开关 -> 结果字段名。 */
const BOOLEAN_FLAGS = new Map([
  ['--force-secret', 'forceSecret'],
  ['--help', 'help'],
  ['-h', 'help'],
]);

/**
 * 校验并解析 SillyTavern 端口（1..65535 的整数）。
 *
 * @param {unknown} rawValue 命令行原始取值。
 * @returns {number} 合法端口。
 */
export function parseStPort(rawValue) {
  const text = String(rawValue ?? '').trim();
  const invalid = new ExportBundleError(
    `--st-port 必须为 1..65535 之间的整数，收到：${String(rawValue)}`,
  );
  if (!/^[0-9]+$/.test(text)) throw invalid;
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid;
  return port;
}

/**
 * 解析 CLI 参数（不触碰文件系统，可被单测直接调用）。
 *
 * 支持 `--flag value` 与 `--flag=value` 两种写法；`--help` / `-h` 立即短路。
 *
 * @param {string[]} argv 不含 node 与脚本路径的参数列表。
 * @returns {{
 *   distDir: string|null,
 *   stRoot: string|null,
 *   stPluginsDir: string|null,
 *   stDataDir: string|null,
 *   pluginDataDir: string|null,
 *   stPort: number,
 *   stHost: string,
 *   forceSecret: boolean,
 *   help: boolean,
 * }}
 */
export function parseExportArgs(argv = []) {
  if (!Array.isArray(argv)) {
    throw new ExportBundleError('参数列表必须为字符串数组。');
  }

  const options = {
    distDir: null,
    stRoot: null,
    stPluginsDir: null,
    stDataDir: null,
    pluginDataDir: null,
    stPort: DEFAULT_ST_PORT,
    stHost: DEFAULT_ST_HOST,
    forceSecret: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new ExportBundleError(
        `第 ${index + 1} 个参数无效：应为非空字符串。`,
      );
    }

    let flag = raw;
    let inlineValue = null;
    const equalsAt = raw.indexOf('=');
    if (raw.startsWith('--') && equalsAt > 2) {
      flag = raw.slice(0, equalsAt);
      inlineValue = raw.slice(equalsAt + 1);
    }

    if (BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== null) {
        throw new ExportBundleError(`${flag} 是开关参数，不接受取值。`);
      }
      options[BOOLEAN_FLAGS.get(flag)] = true;
      // 打印用法后即结束，无需再校验其它参数。
      if (flag === '--help' || flag === '-h') return options;
      continue;
    }

    const key = VALUE_FLAGS.get(flag);
    if (!key) {
      throw new ExportBundleError(
        `未知参数：${flag}（使用 --help 查看用法）。`,
      );
    }

    let value = inlineValue;
    if (value === null) {
      index += 1;
      value = argv[index];
      if (typeof value !== 'string' || value.length === 0) {
        throw new ExportBundleError(
          `参数 ${flag} 缺少取值（例如 ${flag} <path>）。`,
        );
      }
    }
    if (value.trim().length === 0) {
      throw new ExportBundleError(`参数 ${flag} 的取值为空。`);
    }

    options[key] = key === 'stPort' ? parseStPort(value) : value;
  }

  return options;
}

/* ------------------------------------------------------------------ *
 * 2. 路径解析与产物校验
 * ------------------------------------------------------------------ */

/** 默认 PLUGIN_DATA：`~/.gemini/antigravity-cli/plugin_data/<plugin-id>`。 */
function defaultPluginDataDir() {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity-cli',
    'plugin_data',
    PLUGIN_ID,
  );
}

/** 解析为绝对路径。 */
function resolvePath(value) {
  return path.resolve(String(value));
}

/**
 * 归一化并校验调用选项，解析出全部目标目录。
 *
 * @param {Record<string, unknown>} options
 */
function resolveOptions(options) {
  const stPluginsDir = options.stPluginsDir
    ? resolvePath(options.stPluginsDir)
    : options.stRoot
      ? path.join(resolvePath(options.stRoot), 'plugins')
      : null;
  const stDataDir = options.stDataDir
    ? resolvePath(options.stDataDir)
    : options.stRoot
      ? path.join(resolvePath(options.stRoot), 'data')
      : null;

  if (!stPluginsDir || !stDataDir) {
    throw new ExportBundleError(
      '缺少 SillyTavern 目录：请通过 --st-root 指定 ST 根目录，' +
        '或分别用 --st-plugins-dir 与 --st-data-dir 指定。',
    );
  }

  const stPort =
    options.stPort === undefined || options.stPort === null
      ? DEFAULT_ST_PORT
      : parseStPort(options.stPort);

  const rawHost =
    typeof options.stHost === 'string' ? options.stHost.trim() : '';
  const stHost = rawHost || DEFAULT_ST_HOST;

  return {
    distDir: options.distDir ? resolvePath(options.distDir) : path.join(ROOT, 'dist'),
    stPluginsDir,
    stDataDir,
    pluginDataDir: options.pluginDataDir
      ? resolvePath(options.pluginDataDir)
      : defaultPluginDataDir(),
    stPort,
    stHost,
    forceSecret: options.forceSecret === true,
  };
}

/** 是否为普通文件。 */
function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * 校验全部必需产物存在；缺失时给出「先运行 npm run build」的清晰提示。
 *
 * @param {string} distDir 构建产物根目录。
 */
function assertArtifacts(distDir) {
  const serverPluginEntry = path.join(distDir, SERVER_PLUGIN_ARTIFACT);
  const uiSourceDir = path.join(distDir, 'st-ui-extension');
  const uiEntries = UI_EXTENSION_ARTIFACTS.map((name) =>
    path.join(uiSourceDir, name),
  );

  const missing = [];
  if (!isFile(serverPluginEntry)) {
    missing.push(path.join('st-server-plugin', 'index.mjs'));
  }
  for (let index = 0; index < uiEntries.length; index += 1) {
    if (!isFile(uiEntries[index])) {
      missing.push(path.join('st-ui-extension', UI_EXTENSION_ARTIFACTS[index]));
    }
  }

  if (missing.length > 0) {
    throw new ExportBundleError(
      `缺少构建产物（${distDir}）：${missing.join('、')}。` +
        '请先在仓库根目录运行 npm run build 生成 dist/ 后重试。',
    );
  }

  return { serverPluginEntry, uiEntries };
}

/* ------------------------------------------------------------------ *
 * 3. 复制与配置写入
 * ------------------------------------------------------------------ */

/** 复制单个文件（自动创建父目录），返回目标路径。 */
function copyArtifact(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  return target;
}

/**
 * 读取既有 `bridge-config.json`。
 *
 * 文件不存在返回 `null`；存在但不可解析时**中止**——宁可报错也绝不
 * 静默覆盖，避免破坏调用方已有的桥接密钥。
 *
 * @param {string} configPath
 */
function readExistingBridgeConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new ExportBundleError(
      `读取 ${configPath} 失败：${error && error.message ? error.message : String(error)}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ExportBundleError(
      `${configPath} 不是合法的 JSON 对象，已中止以免覆盖已有密钥；` +
        '请修复或删除该文件后重试。',
    );
  }
  return parsed;
}

/** Windows 上 `rename` 覆盖既有文件会报的错误码（就地覆盖而非先删后建）。 */
const ATOMIC_OVERWRITE_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

/**
 * 原子写入 `bridge-config.json`；非 Windows 上尝试 `0o600` 保护密钥。
 *
 * @param {string} configPath
 * @param {Record<string, unknown>} payload
 */
function writeBridgeConfig(configPath, payload) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const temp = `${configPath}.${process.pid}.${Date.now()}.${crypto
    .randomBytes(4)
    .toString('hex')}.tmp`;
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });

  try {
    try {
      fs.renameSync(temp, configPath);
    } catch (error) {
      const code = error && error.code;
      if (!ATOMIC_OVERWRITE_CODES.has(code)) throw error;
      // 就地覆盖：绝不先 rmSync 目标，删除空窗内二次失败会永久丢掉密钥文件。
      fs.copyFileSync(temp, configPath);
    }
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // 临时文件清理失败绝不影响部署结果。
    }
  }

  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      // 权限收紧属于尽力而为，失败不影响部署结果。
    }
  }
}

/** 生成 32 字节（64 位十六进制）强随机桥接密钥。 */
function createBridgeSecret() {
  return crypto.randomBytes(BRIDGE_SECRET_BYTES).toString('hex');
}

/** 脱敏：只保留前 8 位十六进制前缀，绝不暴露完整密钥。 */
function maskSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return '';
  return secret.slice(0, Math.min(8, secret.length));
}

/* ------------------------------------------------------------------ *
 * 4. 核心导出逻辑
 * ------------------------------------------------------------------ */

/**
 * 把构建产物部署到外部 / Docker SillyTavern，并维护 `bridge-config.json`。
 *
 * @param {{
 *   distDir?: string,
 *   stRoot?: string,
 *   stPluginsDir?: string,
 *   stDataDir?: string,
 *   pluginDataDir?: string,
 *   stPort?: number,
 *   stHost?: string,
 *   forceSecret?: boolean,
 * }} [options]
 * @returns {{
 *   distDir: string,
 *   stPluginsDir: string,
 *   stDataDir: string,
 *   pluginDataDir: string,
 *   serverPluginTarget: string,
 *   uiExtensionDir: string,
 *   uiExtensionTargets: string[],
 *   bridgeConfigPath: string,
 *   bridgeSecretGenerated: boolean,
 *   preservedExistingConfig: boolean,
 *   bridgeSecretPrefix: string,
 *   bridgeSecretLength: number,
 *   stPort: number,
 *   stHost: string,
 *   configStPort: number|null,
 *   configStHost: string|null,
 *   copiedFiles: string[],
 * }}
 */
export function exportStBundle(options = {}) {
  const resolved = resolveOptions(options);
  const { serverPluginEntry, uiEntries } = assertArtifacts(resolved.distDir);

  const copiedFiles = [];

  // 1. Server Plugin：<stPluginsDir>/agy-tavern-bridge/index.mjs
  const serverPluginTarget = copyArtifact(
    serverPluginEntry,
    path.join(resolved.stPluginsDir, SERVER_PLUGIN_ID, 'index.mjs'),
  );
  copiedFiles.push(serverPluginTarget);

  // 2. UI 扩展：<stDataDir>/default-user/extensions/agy-tavern-bridge-ui/
  const uiExtensionDir = path.join(
    resolved.stDataDir,
    'default-user',
    'extensions',
    UI_EXTENSION_ID,
  );
  const uiExtensionTargets = [];
  for (let index = 0; index < uiEntries.length; index += 1) {
    const target = copyArtifact(
      uiEntries[index],
      path.join(uiExtensionDir, UI_EXTENSION_ARTIFACTS[index]),
    );
    uiExtensionTargets.push(target);
    copiedFiles.push(target);
  }

  // 3. bridge-config.json：默认保留既有密钥，绝不覆盖。
  const bridgeConfigPath = path.join(
    resolved.pluginDataDir,
    BRIDGE_CONFIG_NAME,
  );
  const existing = readExistingBridgeConfig(bridgeConfigPath);
  const existingSecret =
    existing && typeof existing.bridgeSecret === 'string'
      ? existing.bridgeSecret.trim()
      : '';

  const shouldGenerateSecret =
    resolved.forceSecret || !existing || existingSecret.length === 0;

  let bridgeSecret = existingSecret;
  let bridgeSecretGenerated = false;

  if (shouldGenerateSecret) {
    bridgeSecret = createBridgeSecret();
    bridgeSecretGenerated = true;
    writeBridgeConfig(bridgeConfigPath, {
      ...(existing || {}),
      stPort: resolved.stPort,
      stHost: resolved.stHost,
      bridgeSecret,
    });
  }

  const configStPort =
    existing && Number.isInteger(existing.stPort) ? existing.stPort : null;
  const configStHost =
    existing && typeof existing.stHost === 'string' ? existing.stHost : null;

  return {
    distDir: resolved.distDir,
    stPluginsDir: resolved.stPluginsDir,
    stDataDir: resolved.stDataDir,
    pluginDataDir: resolved.pluginDataDir,
    serverPluginTarget,
    uiExtensionDir,
    uiExtensionTargets,
    bridgeConfigPath,
    bridgeSecretGenerated,
    preservedExistingConfig: !shouldGenerateSecret,
    bridgeSecretPrefix: maskSecret(bridgeSecret),
    bridgeSecretLength: bridgeSecret.length,
    stPort: resolved.stPort,
    stHost: resolved.stHost,
    configStPort,
    configStHost,
    copiedFiles,
  };
}

/* ------------------------------------------------------------------ *
 * 5. CLI 文案
 * ------------------------------------------------------------------ */

/** 中文用法说明（`--help` / `-h`）。 */
export function formatUsage() {
  return [
    '用法：node scripts/export-st-bundle.mjs [选项]',
    '',
    '把 dist/ 中已构建的 Bridge 服务端插件与 UI 扩展，部署到外部 / Docker',
    'SillyTavern，并生成或沿用 bridge-config.json。',
    '',
    '选项：',
    '  --dist-dir <path>          构建产物目录，默认仓库根目录下的 dist',
    '  --st-root <path>           SillyTavern 根目录，自动推导 plugins 与 data',
    '  --st-plugins-dir <path>    单独覆盖 ST 的 plugins 目录',
    '  --st-data-dir <path>       单独覆盖 ST 的 data 目录',
    '  --plugin-data-dir <path>   PLUGIN_DATA 目录，默认',
    '                             ~/.gemini/antigravity-cli/plugin_data/antigravity-tavern-plugin',
    '  --st-port <number>         SillyTavern 端口，默认 8000（1..65535 整数）',
    '  --st-host <host>           SillyTavern 主机，默认 127.0.0.1',
    '  --force-secret             强制刷新桥接密钥（默认保留已有密钥）',
    '  --help, -h                 打印本用法说明并退出',
    '',
    '示例：',
    '  node scripts/export-st-bundle.mjs --st-root /srv/sillytavern',
    '  node scripts/export-st-bundle.mjs --st-plugins-dir ./st/plugins --st-data-dir ./st/data --st-port 8001',
    '',
    '提示：控制台绝不打印完整明文密钥，请直接查看 bridge-config.json。',
  ].join('\n');
}

/**
 * 中文部署指引（纯文本，可被单测直接断言）。
 *
 * @param {ReturnType<typeof exportStBundle>} summary
 */
export function formatDeploymentGuide(summary) {
  const lines = [
    '=== 外部 / Docker SillyTavern 部署完成 ===',
    '',
    `服务端插件：${summary.serverPluginTarget}`,
    `UI 扩展目录：${summary.uiExtensionDir}`,
    `桥接配置：  ${summary.bridgeConfigPath}`,
    '',
    `桥接密钥：${summary.bridgeSecretPrefix}…（已脱敏，共 ${summary.bridgeSecretLength} 位；` +
      '完整明文绝不打印，请直接查看 bridge-config.json）',
    summary.bridgeSecretGenerated
      ? '本次已生成新的桥接密钥。'
      : '已保留 bridge-config.json 中的既有密钥（未覆盖）。',
  ];

  const configMismatch =
    summary.preservedExistingConfig &&
    summary.configStPort !== null &&
    summary.configStPort !== summary.stPort;
  if (configMismatch) {
    lines.push(
      `注意：bridge-config.json 中已有的 stPort=${summary.configStPort} 与本次参数 stPort=${summary.stPort} 不一致，配置未被覆盖；如需更新请追加 --force-secret。`,
    );
  }

  lines.push(
    '',
    '后续步骤：',
    '1. 在 SillyTavern 的 config.yaml 中确保以下关键项已配置，然后重启 SillyTavern：',
    '     - enableServerPlugins: true（挂载 /api/plugins/agy-tavern-bridge）',
    '     - disableCsrfProtection: true（允许本机 Hook 调用 /prepare 等端点）',
    '     - 若从局域网设备打开酒馆界面，请设置 listen: true 并在 whitelist 中放行局域网段',
    '2. Docker 与外部 SillyTavern 同机部署时，容器需使用 network_mode: host，',
    '   并设置环境变量：',
    '     - AGY_TAVERN_PLUGIN_DATA=<本机 PLUGIN_DATA 绝对路径>',
    '     - AGY_TAVERN_ST_DATA_DIR=<SillyTavern 的 data 目录绝对路径>',
    '     - AGY_TAVERN_BRIDGE_SECRET 可直接从 bridge-config.json 的',
    '       bridgeSecret 字段读取后注入；未注入时插件会回退读取',
    '       <PLUGIN_DATA>/runtime.json。',
    `3. 确认浏览器能访问 http://${summary.stHost}:${String(summary.stPort)}/，`,
    '   再在 UI 扩展中连接桥接服务（无头模式 !init 均为 0 Token 秒回，如需自动同步对话标题可按需发送 !rename）。',
    '',
    '安全提示：bridge-config.json 含明文密钥，请勿提交到版本库或分享给他人。',
  );

  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 6. CLI 入口（仅直接执行时）
 * ------------------------------------------------------------------ */

/** 本脚本文件名：打包内联后仍能据此识别「是否作为脚本直接执行」。 */
const SELF_FILE_NAME = 'export-st-bundle.mjs';

/** Windows 路径大小写不敏感，统一小写后再比较。 */
function normalizeComparablePath(value) {
  const absolute = path.resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/**
 * 是否作为脚本被直接执行。
 *
 * 注意：测试链路会用 esbuild 把本文件内联进测试产物，此时 `import.meta.url`
 * 会指向产物自身，单看路径相等会误判。因此额外要求入口文件名与本源文件一致。
 */
function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  if (path.basename(entry) !== SELF_FILE_NAME) return false;
  try {
    return (
      normalizeComparablePath(entry) ===
      normalizeComparablePath(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

/** CLI 主流程。 */
export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseExportArgs(argv);
  } catch (error) {
    console.error(`[export-st] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    console.log(formatUsage());
    return;
  }

  try {
    const summary = exportStBundle(options);
    console.log(formatDeploymentGuide(summary));
  } catch (error) {
    console.error(`[export-st] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (isDirectExecution()) {
  main();
}
