/**
 * 一键构建 + 全局部署 + 官方校验。
 *
 * 部署目标：`~/.gemini/config/plugins/antigravity-tavern-plugin/`
 * 运行时数据：`~/.gemini/antigravity/plugin_data/antigravity-tavern-plugin/`
 *
 * 红线：
 * - 只清理/写入本插件自己的全局目录与 PLUGIN_DATA；
 * - 绝不修改 `~/.gemini/config/config.json` 或任何其他插件目录；
 * - 升级 / 热部署**绝不覆盖**用户既有的 bridge-state.json（全部会话绑定与层栈）；
 *   只有首次安装（文件不存在）或显式传 `--reset-state` 时才写默认 `enabled: false`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ID = 'antigravity-tavern-plugin';
const TARGET = path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_ID);
const PLUGIN_DATA = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  PLUGIN_ID,
);

function log(message) {
  console.log(`[install] ${message}`);
}

function fail(message) {
  console.error(`[install] ${message}`);
  process.exit(1);
}

/**
 * Windows 上 Node >= 20 对 `.cmd` / `.bat` 直接 `spawn` 会抛 `EINVAL`，
 * 历史上的规避手段是开启 shell 选项，但那会让 Node 24/26 打印
 * `[DEP0190] DeprecationWarning: Passing args to a child process with shell option ...`。
 *
 * 现行契约（0 DEP0190）：`.cmd` / `.bat` 一律改由 `%ComSpec%`（`cmd.exe`）以
 * `['/d', '/s', '/c', 命令行]` 转派且显式关闭 shell；其余二进制直接 exec。
 *
 * 关于「不拼接未转义外部输入」：这里的参数来源被严格限制为**本脚本内部的
 * 静态常量与内部路径**（`agy plugin validate` / `.exe` 候选名 / `TARGET` / `ROOT`），
 * 绝不接受命令行、环境变量或用户输入。仍额外做一次保守转义 + 拒绝双引号，
 * 双重保证即使将来误传外部输入也不可能注入 `cmd.exe` 元字符。
 */
const CMD_SHIM_PATTERN = /\.(?:cmd|bat)$/i;

/** `cmd.exe` 需要引用保护的元字符（保守超集）。 */
const CMD_META_PATTERN = /[ \t"&|<>^()%!;,=]/;

/** 判定一个候选命令是否必须经 `cmd.exe` 转派（仅 Windows 脚本垫片）。 */
function needsCmdShim(candidate) {
  return process.platform === 'win32' && CMD_SHIM_PATTERN.test(String(candidate ?? ''));
}

/**
 * 单个 token 的保守引用：无需保护时原样返回，否则用双引号包裹。
 * 含双引号直接拒绝——本脚本的参数集里不该出现，出现即视为编程错误。
 */
function quoteCmdToken(value) {
  const text = String(value);
  if (!CMD_META_PATTERN.test(text)) return text;
  if (text.includes('"')) throw new Error(`拒绝把含双引号的参数交给 cmd.exe：${text}`);
  return `"${text}"`;
}

/**
 * 构造 `cmd /d /s /c` 的命令行文本。
 *
 * `cmd.exe` 的 `/s` 会剥掉最外层一对引号，因此**整体再包一层双引号**；
 * 若只写 `["/c", shim, arg]`，当 shim 路径含空格时 `cmd` 会在首个空格处截断
 * （实测报 `'C:\Users\...\agy' is not recognized`）。配合
 * `windowsVerbatimArguments: true` 原样投递，绝不二次转义。
 */
function buildCmdLine(command, args) {
  const tokens = [command, ...args].map(quoteCmdToken);
  return `"${tokens.join(' ')}"`;
}

/**
 * 统一进程入口：**任何分支都不开启 shell 选项**（Node 24/26 会因此打印 DEP0190）。
 *
 * @param {string} command 静态候选名或本脚本内部路径。
 * @param {string[]} args 静态参数（绝不来自外部输入）。
 * @param {import('node:child_process').SpawnSyncOptions} options
 */
function spawnCommand(command, args, options) {
  const target = String(command);
  if (needsCmdShim(target)) {
    // `.cmd` / `.bat`：交给 ComSpec 解释执行，shell 保持关闭。
    const comSpec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comSpec, ['/d', '/s', '/c', buildCmdLine(target, args)], {
      ...options,
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  // `.exe` / 无后缀二进制：直接 exec，彻底绕开 shell 与 DEP0190 路径。
  return spawnSync(target, args, { ...options, shell: false });
}

function run(label, command, args, options = {}) {
  log(`${label}：${command} ${args.join(' ')}`);
  const result = spawnCommand(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    timeout: options.timeout ?? 30 * 60 * 1000,
    windowsHide: true,
  });
  if (result.status !== 0) {
    const stderr = result.stderr ? `\n${String(result.stderr).trim()}` : '';
    fail(`${label}失败（exit ${String(result.status)}）${stderr}`);
  }
  return result;
}

function copyFile(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

/** Windows 上 `rename` 覆盖既有文件会报的错误码（就地覆盖而非先删后建）。 */
const ATOMIC_OVERWRITE_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

/**
 * 原子写入：同目录唯一临时文件 → rename；rename 不被允许时就地复制覆盖。
 *
 * - 临时文件名带 `pid + Date.now() + 随机后缀`，同进程并发写绝不互相覆盖；
 * - `renameSync` 失败时**绝不先 `rmSync(target)`**（删除空窗内二次失败即丢文件），
 *   改为 `copyFileSync(temp, target)` 就地覆盖；
 * - `finally` 中始终安全清理临时文件。
 */
function writeFileAtomic(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 10)}.tmp`;
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  try {
    try {
      fs.renameSync(temp, target);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : '';
      if (!ATOMIC_OVERWRITE_CODES.has(code)) throw error;
      // 就地覆盖：目标要么被完整替换，要么保持原样，绝不出现删除空窗。
      fs.copyFileSync(temp, target);
    }
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // 临时文件清理失败绝不影响主流程。
    }
  }
}

function copyDirectory(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(sourcePath, targetPath);
    } else if (entry.isFile()) {
      copyFile(sourcePath, targetPath);
    }
  }
}

/**
 * 安全删除部署目标。
 *
 * Windows 下运行中的旧 Sidecar 可能以 `<TARGET>/sidecars/tavern` 为 CWD，
 * 导致 `rmSync` 报 EBUSY / EPERM。此时不中断部署，跳过删除并由随后的
 * copyDirectory / copyFile 原地覆盖最新文件（热更新部署）。
 *
 * @returns {boolean} 是否成功完成删除。
 */
function safeRemove(target, label) {
  try {
    fs.rmSync(target, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 150,
    });
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : '';
    if (
      process.platform === 'win32' &&
      (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')
    ) {
      log(
        `跳过 ${label} 清理（${code}，可能被运行中的旧 Sidecar 占用），改为原地覆盖复制。`,
      );
      return false;
    }
    throw error;
  }
}

/**
 * 确保 bridge-state.json 存在，且**绝不覆盖用户既有绑定**。
 *
 * 实机验收问题：早期版本每次升级 / 热部署都无条件把 bridge-state.json 重置为
 * `{ enabled: false }`，导致用户全部会话绑定与层栈被清空。修正后的契约：
 * - 文件已存在且未显式传 `--reset-state` → 原样保留（一个字节都不改）；
 * - 首次安装（文件不存在）或显式传 `--reset-state` → 原子写入默认 `enabled: false`。
 */
function ensureBridgeStateFile() {
  fs.mkdirSync(PLUGIN_DATA, { recursive: true });
  const statePath = path.join(PLUGIN_DATA, 'bridge-state.json');
  const resetRequested = process.argv.includes('--reset-state');
  if (!resetRequested && fs.existsSync(statePath)) {
    // 红线：升级 / 热部署绝不覆盖已有会话绑定与层栈。
    log(`保留现有 bridge-state.json（不覆盖已有会话绑定）：${statePath}`);
    return;
  }
  const state = {
    enabled: false,
    pendingNewConversationEnabled: false,
    updatedAt: new Date().toISOString(),
  };
  writeFileAtomic(statePath, JSON.stringify(state, null, 2));
  log(
    resetRequested
      ? `bridge-state.json 已按 --reset-state 重置为默认 enabled=false：${statePath}`
      : `bridge-state.json 已初始化为默认 enabled=false：${statePath}`,
  );
}

/**
 * Windows 下 `agy` 官方 CLI 的探测顺序（**优先无需 shell 的原生可执行文件**）：
 *
 * 1. `agy.exe`：官方 `install.ps1` 安装到 `%LOCALAPPDATA%\agy\bin` 后由 PATH 暴露；
 * 2. `agy`：无后缀原生二进制（Git Bash / WSL 风格或 scoop 式包装）；
 * 3. `%LOCALAPPDATA%\agy\bin\agy.exe`：PATH 尚未刷新（用户未重开终端）时直接探测；
 * 4. `agy.cmd`：最后兜底，仅此项走 `%ComSpec% /d /s /c` 转派，**绝不开启 shell 选项**。
 *
 * 顺序即防回归契约：把 `.cmd` 放前面的旧实现会在 Node 24/26 触发 DEP0190。
 */
function agyCandidates() {
  if (process.platform !== 'win32') return ['agy'];
  const candidates = ['agy.exe', 'agy'];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData && String(localAppData).trim() !== '') {
    const direct = path.join(String(localAppData), 'agy', 'bin', 'agy.exe');
    // 仅在文件确实存在时插入；不存在就别浪费一次 spawn。
    if (fs.existsSync(direct)) candidates.push(direct);
  }
  candidates.push('agy.cmd');
  return candidates;
}

/** 候选不可用（不存在 / 无法在 Windows 上直接 exec）时的错误码。 */
const CANDIDATE_UNAVAILABLE_CODES = new Set(['ENOENT', 'EINVAL']);

function findAgy() {
  for (const candidate of agyCandidates()) {
    const result = spawnCommand(candidate, ['--version'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    // ENOENT（不存在）与 EINVAL（Node >= 20 拒绝无 shell 的 .cmd）同等视为
    // 「当前候选不可用」，继续尝试下一个，绝不直接中断安装。
    if (result.error && CANDIDATE_UNAVAILABLE_CODES.has(result.error.code)) continue;
    if (result.status === 0) return candidate;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 1. 构建
 * ------------------------------------------------------------------ */

run('构建', process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')]);

/* ------------------------------------------------------------------ *
 * 2. 干净部署
 * ------------------------------------------------------------------ */

log(`部署目标：${TARGET}`);
fs.mkdirSync(TARGET, { recursive: true });
safeRemove(path.join(TARGET, 'dist'), 'dist');
safeRemove(path.join(TARGET, 'sidecars'), 'sidecars');
safeRemove(path.join(TARGET, 'hooks.json'), 'hooks.json');
safeRemove(path.join(TARGET, 'plugin.json'), 'plugin.json');

copyFile(path.join(ROOT, 'plugin.json'), path.join(TARGET, 'plugin.json'));
copyFile(path.join(ROOT, 'hooks.json'), path.join(TARGET, 'hooks.json'));
copyFile(
  path.join(ROOT, 'sidecars', 'tavern', 'sidecar.json'),
  path.join(TARGET, 'sidecars', 'tavern', 'sidecar.json'),
);
copyDirectory(path.join(ROOT, 'dist'), path.join(TARGET, 'dist'));
log('已部署 plugin.json / hooks.json / sidecars/tavern/sidecar.json / dist/');

/* ------------------------------------------------------------------ *
 * 3. 安装官方 ST + 同步 Bridge 资产
 * ------------------------------------------------------------------ */

const env = {
  ...process.env,
  PLUGIN_DATA,
  AGY_TAVERN_PLUGIN_DATA: PLUGIN_DATA,
};
delete env.ANTIGRAVITY_SIDECAR_WEB_PORT;
run(
  '预装 SillyTavern 并同步 Bridge 资产',
  process.execPath,
  [path.join(TARGET, 'dist', 'launcher', 'index.mjs'), '--install-only'],
  { cwd: TARGET, env, timeout: 60 * 60 * 1000 },
);

/* ------------------------------------------------------------------ *
 * 4. 保留既有绑定 + 官方校验
 * ------------------------------------------------------------------ */

// 升级 / 热部署绝不覆盖用户既有 bridge-state.json；只有首次安装或
// 显式传 `--reset-state` 时才写入默认 `enabled: false`。
ensureBridgeStateFile();

const agy = findAgy();
if (!agy) {
  fail(
    [
      '未找到 agy CLI，无法执行 `agy plugin validate`。',
      '',
      '注意：Antigravity 桌面端安装包**不包含**独立的 `agy` CLI，',
      '装完桌面端后仍需单独安装官方 CLI。请先安装官方 CLI，',
      '然后**重新打开终端**（让 PATH 生效）再重试 `npm run deploy`：',
      '',
      '  Windows PowerShell：',
      '    irm https://antigravity.google/cli/install.ps1 | iex',
      '',
      '  Linux / macOS：',
      '    curl -fsSL https://antigravity.google/cli/install.sh | bash',
      '',
      'Windows 默认安装位置：%LOCALAPPDATA%\\agy\\bin\\agy.exe（本脚本会自动直接探测该路径）。',
    ].join('\n'),
  );
}
const validate = run('官方插件校验', agy, ['plugin', 'validate', TARGET], {
  quiet: true,
});
// 显式校验退出码：绝不把非 0 的校验结果当成通过（run 已 fail，此处二次设防）。
if (validate.status !== 0) {
  fail(`agy plugin validate 失败（exit ${String(validate.status)}）。`);
}
const output = `${String(validate.stdout ?? '')}${String(validate.stderr ?? '')}`.trim();
console.log(output);
// 新版 CLI 文案为 `Validation passed`，旧版为 `[ok]`：两者都必须认可。
if (!/\[ok\]|Validation passed/i.test(output)) {
  fail('agy plugin validate 未返回通过状态（[ok] / Validation passed）。');
}
// hooks 计数在新版输出里可能写成 `hooks 1`（无冒号 / 无 processed）。
if (!/(?:hooks\s*:\s*1\s+processed|hooks\s+1\b)/i.test(output)) {
  fail('agy plugin validate 未报告 hooks 计数为 1。');
}

log(`部署完成：${TARGET}`);
log(`运行时数据根：${PLUGIN_DATA}`);
log(
  'bridge-state.json 已存在时原样保留（会话绑定与层栈零丢失）；' +
    '仅首次安装或显式 --reset-state 才初始化为 enabled=false。',
);
