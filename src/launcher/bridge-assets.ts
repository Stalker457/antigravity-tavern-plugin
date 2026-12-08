/**
 * Bridge 资产同步：把仓库构建产物部署到官方扩展点。
 *
 * - Server Plugin → `<stDir>/plugins/agy-tavern-bridge/index.mjs`（官方加载目录）；
 * - UI Extension → `<tavernDataDir>/default-user/extensions/agy-tavern-bridge-ui/`
 *   （实测 `src/users.js`：URL 前缀 `third-party/` 是路由层固定前缀，磁盘无该子目录）。
 *
 * 绝不修改 SillyTavern 源码；只增删本插件自己的目录内容。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 同步结果。 */
export interface BridgeAssetsSyncResult {
  serverPlugin: { source: string; target: string; copied: boolean } | null;
  uiExtension: {
    sourceDir: string;
    targetDir: string;
    copiedFiles: string[];
    skipped: boolean;
  } | null;
  skippedReasons: string[];
}

const UI_EXTENSION_FILES = ['manifest.json', 'index.js', 'style.css'] as const;

/** Windows 上 `rename` 覆盖既有文件会报的错误码（就地覆盖而非先删后建）。 */
const ATOMIC_OVERWRITE_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

/**
 * 内容一致时跳过；否则原子替换目标文件。
 *
 * - 临时文件名带 `pid + Date.now() + 随机后缀`，同进程并发部署绝不互相覆盖；
 * - `renameSync` 失败时**绝不先 `rmSync(target)`**（删除空窗内二次失败即丢
 *   已部署产物），改为 `copyFileSync(temp, target)` 就地覆盖；
 * - `finally` 中始终安全清理临时文件。
 */
function copyIfChanged(source: string, target: string): boolean {
  const sourceBuffer = fs.readFileSync(source);
  try {
    const targetBuffer = fs.readFileSync(target);
    if (sourceBuffer.equals(targetBuffer)) return false;
  } catch {
    // 目标不存在，继续复制。
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 10)}.tmp`;
  fs.writeFileSync(temp, sourceBuffer);
  try {
    try {
      fs.renameSync(temp, target);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!ATOMIC_OVERWRITE_CODES.has(code)) throw error;
      // 就地覆盖：目标要么被完整替换，要么保持原样，绝不出现删除空窗。
      fs.copyFileSync(temp, target);
      return true;
    }
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // 临时文件清理失败不影响主流程。
    }
  }
}

/**
 * 每次启动 SillyTavern 之前同步 Bridge 插件与 UI 扩展。
 *
 * 源产物缺失（未构建）时跳过并记录原因，不阻塞 ST 启动。
 */
export function syncBridgeAssets(
  pluginRootDir: string,
  stDir: string,
  tavernDataDir: string,
): BridgeAssetsSyncResult {
  const result: BridgeAssetsSyncResult = {
    serverPlugin: null,
    uiExtension: null,
    skippedReasons: [],
  };

  // 1) Server Plugin
  const serverSource = path.join(pluginRootDir, 'dist', 'st-server-plugin', 'index.mjs');
  if (fs.existsSync(serverSource)) {
    const target = path.join(getStBridgePluginDirFrom(stDir), 'index.mjs');
    const copied = copyIfChanged(serverSource, target);
    result.serverPlugin = { source: serverSource, target, copied };
  } else {
    result.skippedReasons.push(`缺少 Server Plugin 构建产物：${serverSource}`);
  }

  // 2) UI Extension
  const uiSourceDir = path.join(pluginRootDir, 'dist', 'st-ui-extension');
  const uiTargetDir = getUiExtensionDirFrom(tavernDataDir);
  if (fs.existsSync(path.join(uiSourceDir, 'index.js'))) {
    fs.mkdirSync(uiTargetDir, { recursive: true });
    const copiedFiles: string[] = [];
    for (const file of UI_EXTENSION_FILES) {
      const source = path.join(uiSourceDir, file);
      if (!fs.existsSync(source)) {
        result.skippedReasons.push(`缺少 UI 扩展产物：${source}`);
        continue;
      }
      if (copyIfChanged(source, path.join(uiTargetDir, file))) {
        copiedFiles.push(file);
      }
    }
    result.uiExtension = {
      sourceDir: uiSourceDir,
      targetDir: uiTargetDir,
      copiedFiles,
      skipped: false,
    };
  } else {
    result.skippedReasons.push(`缺少 UI 扩展构建产物：${uiSourceDir}`);
  }

  return result;
}

/** 以 `stDir` 直接推导插件目录（避免依赖 PLUGIN_DATA 推断）。 */
function getStBridgePluginDirFrom(stDir: string): string {
  return path.join(stDir, 'plugins', 'agy-tavern-bridge');
}

/** 以 `tavernDataDir` 直接推导 UI 扩展目录。 */
function getUiExtensionDirFrom(tavernDataDir: string): string {
  return path.join(tavernDataDir, 'default-user', 'extensions', 'agy-tavern-bridge-ui');
}
