/**
 * 官方原版 SillyTavern 安装器。
 *
 * 合规铁律：只将官方仓库克隆到 PLUGIN_DATA/sillytavern，绝不修改其源码；
 * 本仓库永远不包含 SillyTavern 源码或 node_modules。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  DEFAULT_ST_BRANCH,
  DEFAULT_ST_REPO,
  getStDir,
  getStServerEntry,
  getTavernDataDir,
} from '../shared/constants.js';
import { resolveSystemToolchain } from './node-resolver.js';

/** 当前正在运行的安装子进程（clone / npm install），用于退出时中止。 */
let activeInstallChild: ReturnType<typeof spawn> | null = null;

/** 中止正在进行的安装（Launcher 退出时调用），避免遗留 git/npm 进程。 */
export function abortInstallation(): void {
  killProcessTree(activeInstallChild);
}

/** 安装结果。 */
export interface StInstallResult {
  stDir: string;
  tavernDataDir: string;
  /** 当前 HEAD commit（短 hash 或完整 hash）；无法解析时为 null。 */
  commitHash: string | null;
  /** 本次是否刚完成 clone。 */
  freshlyInstalled: boolean;
}

/** 进度回调。 */
export type InstallProgress = (message: string) => void;

interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onProgress?: InstallProgress;
  /** 超时时间（毫秒），默认 30 分钟。 */
  timeoutMs?: number;
}

/** 逐行转发子进程输出。 */
function pipeLines(
  stream: NodeJS.ReadableStream | null,
  tag: string,
  onProgress?: InstallProgress,
): void {
  if (!stream) return;
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) onProgress?.(`[${tag}] ${trimmed}`);
    }
  });
  stream.on('end', () => {
    const trimmed = buffer.trim();
    if (trimmed) onProgress?.(`[${tag}] ${trimmed}`);
  });
}

/**
 * 强杀整棵子进程树（P1-6）。
 *
 * Windows 上 `child.kill()` 只会结束直接子进程，`npm` 派生的孙进程
 * （`node-gyp` / `postinstall`）会继续写 `node_modules`，留下半写目录被
 * 幂等判定误认为「已安装」。因此超时分支必须 `taskkill /T /F` 杀整棵树；
 * 其它平台仍走信号清理（进程组由 `SIGTERM` 兜底）。
 */
function killProcessTree(child: ReturnType<typeof spawn> | null): void {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
        stdio: 'ignore',
      });
      return;
    } catch {
      // 回退到 child.kill。
    }
  }
  try {
    child?.kill('SIGTERM');
  } catch {
    // 忽略。
  }
}

function runCommand(
  command: string,
  args: string[],
  options: RunOptions,
  tag: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeInstallChild = child;

    pipeLines(child.stdout, tag, options.onProgress);
    pipeLines(child.stderr, tag, options.onProgress);

    const timer = setTimeout(() => {
      // P1-6：超时分支必须杀整棵进程树，绝不让 npm 孙进程继续半写 node_modules。
      killProcessTree(child);
      if (activeInstallChild === child) activeInstallChild = null;
      reject(new Error(`${tag} 执行超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    child.on('error', (error) => {
      clearTimeout(timer);
      if (activeInstallChild === child) activeInstallChild = null;
      reject(new Error(`${tag} 启动失败：${error.message}`));
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (activeInstallChild === child) activeInstallChild = null;
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${tag} 退出码 ${String(code)}${signal ? `（信号 ${signal}）` : ''}，详见上方日志。`,
        ),
      );
    });
  });
}

/** `git rev-parse HEAD` 的超时上限：哈希解析绝不能拖慢启动流程。 */
const READ_COMMIT_HASH_TIMEOUT_MS = 3_000;

/**
 * 读取当前 HEAD 短 hash（P1-6）。
 *
 * 加了 3s 超时兜底：git 卡住 / 被占用 / 未安装时一律返回 `null`，
 * 绝不无限等待，也绝不因为读不到 hash 而阻断安装流程。
 */
function readCommitHash(stDir: string, gitPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(gitPath, ['-C', stDir, 'rev-parse', 'HEAD'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: READ_COMMIT_HASH_TIMEOUT_MS,
      });
    } catch {
      finish(null);
      return;
    }
    let out = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
    });
    // 双保险：`timeout` 选项在个别平台 / 旧版 git 上不一定触发，这里再兜一次。
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(null);
    }, READ_COMMIT_HASH_TIMEOUT_MS);
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const trimmed = out.trim();
      finish(code === 0 && /^[0-9a-f]{7,40}$/i.test(trimmed) ? trimmed : null);
    });
  });
}

/**
 * 确保官方原版 SillyTavern 已安装并可直接启动。
 *
 * 幂等：`server.js` 与 `node_modules` 均存在时只做目录校验，不重复 clone / install。
 */
export async function ensureSillyTavernInstalled(
  pluginDataDir: string,
  onProgress?: InstallProgress,
): Promise<StInstallResult> {
  const stDir = getStDir(pluginDataDir);
  const tavernDataDir = getTavernDataDir(pluginDataDir);
  const serverEntry = getStServerEntry(pluginDataDir);
  const nodeModulesDir = path.join(stDir, 'node_modules');

  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(tavernDataDir, { recursive: true });

  const toolchain = resolveSystemToolchain();
  onProgress?.(`系统 Node：${toolchain.nodePath}（${toolchain.nodeVersion}）`);

  let freshlyInstalled = false;

  const hasServer = fs.existsSync(serverEntry);
  // 用关键生产依赖判定 node_modules 是否完整，避免半途中断的安装被误认为可用。
  const hasNodeModules = fs.existsSync(path.join(nodeModulesDir, 'express', 'package.json'));

  if (!hasServer) {
    if (fs.existsSync(stDir) && fs.readdirSync(stDir).length > 0) {
      throw new Error(
        `目标目录已存在但缺少 server.js，拒绝覆盖疑似用户数据：${stDir}。` +
          '请手动确认并清理该目录后重试。',
      );
    }

    onProgress?.(`正在克隆官方 SillyTavern（${DEFAULT_ST_BRANCH} 分支）…`);
    await runCommand(
      toolchain.gitPath,
      [
        'clone',
        '--depth',
        '1',
        '--branch',
        DEFAULT_ST_BRANCH,
        DEFAULT_ST_REPO,
        stDir,
      ],
      { cwd: pluginDataDir, onProgress, timeoutMs: 30 * 60 * 1000 },
      'git clone',
    );
    freshlyInstalled = true;
    onProgress?.(`SillyTavern 已克隆至 ${stDir}`);
  } else {
    // 防止误用非官方目录：只做提示，不修改任何源码。
    onProgress?.(`检测到已安装的 SillyTavern：${stDir}`);
  }

  if (!hasNodeModules) {
    onProgress?.('正在安装 SillyTavern 生产依赖（npm install --omit=dev）…');
    if (toolchain.npmCliPath) {
      await runCommand(
        toolchain.nodePath,
        [
          toolchain.npmCliPath,
          'install',
          '--omit=dev',
          '--no-audit',
          '--no-fund',
        ],
        { cwd: stDir, onProgress, timeoutMs: 60 * 60 * 1000 },
        'npm install',
      );
    } else {
      // 理论上不会走到；兜底交给 PATH 中的 npm。
      await runCommand(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['install', '--omit=dev', '--no-audit', '--no-fund'],
        { cwd: stDir, onProgress, timeoutMs: 60 * 60 * 1000 },
        'npm install',
      );
    }
    onProgress?.('SillyTavern 依赖安装完成。');
  } else {
    onProgress?.('SillyTavern 依赖已存在，跳过 npm install。');
  }

  fs.mkdirSync(tavernDataDir, { recursive: true });
  const commitHash = await readCommitHash(stDir, toolchain.gitPath);

  return { stDir, tavernDataDir, commitHash, freshlyInstalled };
}
