/**
 * 全局常量与路径解析。
 *
 * 红线约束：
 * - 所有运行时数据必须落在工作区之外的 PLUGIN_DATA 下；
 * - 禁止把任何运行数据写入插件根目录（会随插件升级被覆盖）或系统临时目录。
 */
import os from 'node:os';
import path from 'node:path';

/** Antigravity 插件 ID（与根目录 plugin.json 的 name 一致）。 */
export const PLUGIN_ID = 'antigravity-tavern-plugin';

/** SillyTavern 服务端插件 ID（挂载于 /api/plugins/<id>）。 */
export const BRIDGE_PLUGIN_ID = 'agy-tavern-bridge';

/** Bridge 服务端插件在本机回环上的 API 前缀。 */
export const BRIDGE_API_PREFIX = `/api/plugins/${BRIDGE_PLUGIN_ID}`;

/** 前端第三扩展目录名（<dataRoot>/default-user/extensions/<name>）。 */
export const UI_EXTENSION_DIR_NAME = 'agy-tavern-bridge-ui';

/** 优先使用的 SillyTavern 端口；被占用时顺延寻找空闲端口。 */
export const PREFERRED_ST_PORT = 18765;

/** 官方原版 SillyTavern 仓库地址。 */
export const DEFAULT_ST_REPO = 'https://github.com/SillyTavern/SillyTavern.git';

/** 官方原版 SillyTavern 跟踪分支。 */
export const DEFAULT_ST_BRANCH = 'release';

/** 严格回环主机。 */
export const LOOPBACK_HOST = '127.0.0.1';

/**
 * ACP 子进程隔离标记环境变量键名。
 *
 * 当 ACP 引擎拉起 `agy acp` 子进程时，会为该子进程注入
 * `AGY_TAVERN_ACP_CHILD=1`；本机已安装的全局安全模式 Hooks 一旦读到该标记，
 * 必须在读取 stdin 之前静默退出（退出码 0、stdout 严格 0 字节），
 * 绝不再向 ACP 子进程的对话链路注入任何协议输出，从根上避免自激冲突。
 */
export const ACP_CHILD_ENV_KEY = 'AGY_TAVERN_ACP_CHILD';

/**
 * ACP 模式默认的 `appDataDir` 目录名。
 *
 * 仅作为 `agy acp` 默认应用数据目录的末级名称常量；与插件自身的
 * `<PLUGIN_DATA>` 完全解耦，绝不用于拼接任何本机运行数据路径。
 */
export const ACP_APP_DATA_DIR_DEFAULT = 'antigravity-tavern-acp';

/** 数据根目录下的子路径常量。 */
export const ST_DIR_NAME = 'sillytavern';
export const TAVERN_DATA_DIR_NAME = 'tavern-data';
export const RUNTIME_JSON_NAME = 'runtime.json';
export const BRIDGE_STATE_JSON_NAME = 'bridge-state.json';
export const ST_CONFIG_YAML_NAME = 'config.yaml';
export const LAUNCHER_LOG_NAME = 'launcher.log';

/** SillyTavern 官方模板配置相对 ST 根目录的路径。 */
export const ST_DEFAULT_CONFIG_RELATIVE = path.join('default', 'config.yaml');

/** 最小可用的 SillyTavern 端口号（避免落到特权端口）。 */
export const MIN_ST_PORT = 1024;

/** 可分配的最大端口号。 */
export const MAX_ST_PORT = 65535;

/**
 * 解析唯一合法数据根目录。
 *
 * 优先 `PLUGIN_DATA`（宿主注入，Sidecar 与 Hooks 同路径）；
 * 本地独立测试未注入时回退到 `~/.gemini/antigravity/plugin_data/<plugin-id>`。
 */
export function resolvePluginDataDir(): string {
  const injected = String(process.env.PLUGIN_DATA ?? '').trim();
  if (injected) {
    return path.resolve(injected);
  }
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    PLUGIN_ID,
  );
}

/** `<PLUGIN_DATA>/runtime.json` —— 端口、PIDs 与 bridgeSecret 的唯一来源。 */
export function getRuntimeJsonPath(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(pluginDataDir, RUNTIME_JSON_NAME);
}

/** `<PLUGIN_DATA>/bridge-state.json` —— 会话 Diff 快照与总开关状态。 */
export function getBridgeStatePath(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(pluginDataDir, BRIDGE_STATE_JSON_NAME);
}

/** `<PLUGIN_DATA>/launcher.log` —— Launcher 与 SillyTavern 子进程日志。 */
export function getLauncherLogPath(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(pluginDataDir, LAUNCHER_LOG_NAME);
}

/** `<PLUGIN_DATA>/sillytavern` —— 官方原版 SillyTavern 源码与 node_modules。 */
export function getStDir(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(pluginDataDir, ST_DIR_NAME);
}

/** `<PLUGIN_DATA>/tavern-data` —— 传给 SillyTavern `--dataRoot` 的独立数据目录。 */
export function getTavernDataDir(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(pluginDataDir, TAVERN_DATA_DIR_NAME);
}

/** 外部 `config.yaml` 路径（位于 PLUGIN_DATA，绝不写入 ST 源码目录）。 */
export function getStConfigYamlPath(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(pluginDataDir, ST_CONFIG_YAML_NAME);
}

/** 官方 SillyTavern 服务端插件目录（`<stDir>/plugins`）。 */
export function getStPluginsDir(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(getStDir(pluginDataDir), 'plugins');
}

/** 官方前端第三扩展目录（`<tavernDataDir>/default-user/extensions`）。 */
export function getTavernExtensionsDir(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(getTavernDataDir(pluginDataDir), 'default-user', 'extensions');
}

/** Bridge Server Plugin 部署目录（`<stDir>/plugins/agy-tavern-bridge`）。 */
export function getStBridgePluginDir(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(getStPluginsDir(pluginDataDir), BRIDGE_PLUGIN_ID);
}

/**
 * Bridge UI 扩展部署目录。
 *
 * 实测 `src/users.js`：URL `/scripts/extensions/third-party/<name>/...` 映射到
 * `<dataRoot>/default-user/extensions/<name>/`，磁盘上**没有** `third-party/` 子目录。
 */
export function getUiExtensionDir(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(getTavernExtensionsDir(pluginDataDir), UI_EXTENSION_DIR_NAME);
}

/** `<PLUGIN_DATA>/sillytavern/server.js` —— 安装完成的判定标志。 */
export function getStServerEntry(pluginDataDir = resolvePluginDataDir()): string {
  return path.join(getStDir(pluginDataDir), 'server.js');
}
