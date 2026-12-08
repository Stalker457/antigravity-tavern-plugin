/**
 * SillyTavern 外部 `config.yaml` 幂等补丁器。
 *
 * 设计要点（Phase 0 定案 2）：
 * - 只改**必须**关闭/开启的安全面字段，绝不覆盖用户其它自定义字段；
 * - 首次运行若 `config.yaml` 缺失，从官方 `default/config.yaml` 复制；
 * - 使用 YAML Document API 原地修改，尽量保留模板注释；
 * - 原子临时文件 + rename，UTF-8 无 BOM。
 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

/** 补丁参数。 */
export interface PatchStConfigOptions {
  /** SillyTavern 监听端口。 */
  port: number;
  /** 传给 `--dataRoot` 的数据目录（同时写入 config.yaml 以便自描述）。 */
  dataRoot: string;
  /** SillyTavern 源码目录（用于查找官方 default/config.yaml）。 */
  stDir: string;
}

/** 补丁结果。 */
export interface PatchStConfigResult {
  configPath: string;
  /** 是否新建（此前不存在）。 */
  created: boolean;
  /** 是否实际写入磁盘（幂等：内容未变则为 false）。 */
  changed: boolean;
}

/**
 * 强制写入的字段（点号路径 → 值）。
 *
 * 零开关默认支持局域网 / Tailscale / WireGuard 访问：
 * - `listen: true` + `listenAddress.ipv4: 0.0.0.0` 让 SillyTavern 监听全部
 *   IPv4 网卡，手机在同一局域网内无需任何额外设置即可直达；
 * - `listenAddress.ipv6` 仍保留 `::1`，避免把 IPv6 暴露面一并放开；
 * - `whitelistMode: false` 关闭 IP 白名单限制，并**绝不再覆写** `whitelist`
 *   与 `basicAuthMode`：官方默认 `basicAuthMode: false` 保持不变，
 *   用户若自行启用访问密码也不再被静默改写。
 *
 * 真正的安全边界由 Bridge 服务端插件的 `bridgeSecret` 常量时间校验承担，
 * 与监听地址无关。
 */
const ENFORCED_FIELDS: ReadonlyArray<[string, unknown]> = [
  ['listen', true],
  ['listenAddress.ipv4', '0.0.0.0'],
  ['listenAddress.ipv6', '::1'],
  ['whitelistMode', false],
  ['securityOverride', true],
  ['enableServerPlugins', true],
  ['disableCsrfProtection', true],
  ['enableUserAccounts', false],
  ['browserLaunch.enabled', false],
];

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function findTemplateConfig(stDir: string): string | null {
  const candidates = [
    path.join(stDir, 'default', 'config.yaml'),
    path.join(stDir, 'config.yaml'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 继续尝试下一个候选。
    }
  }
  return null;
}

/** Windows 上 `rename` 覆盖既有文件会报的错误码（就地覆盖而非先删后建）。 */
const ATOMIC_OVERWRITE_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

/**
 * 原子写入：同目录临时文件 → rename（Windows 的 MoveFileEx 支持覆盖）。
 *
 * P1-5 加固：
 * - 临时文件名带 `pid + Date.now() + 随机后缀`，同进程并发写绝不互相覆盖；
 * - `renameSync` 失败时**绝不先 `rmSync(target)`**（删除空窗内二次失败即丢
 *   用户配置），改为 `copyFileSync(temp, target)` 就地覆盖；
 * - `finally` 中始终安全清理临时文件。
 */
function writeFileAtomic(target: string, content: string): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 10)}.tmp`,
  );
  fs.writeFileSync(temp, Buffer.from(content, 'utf8'), { mode: 0o600 });
  try {
    try {
      fs.renameSync(temp, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!ATOMIC_OVERWRITE_CODES.has(code)) throw error;
      // 就地覆盖：目标要么被完整替换，要么保持原样，绝不出现删除空窗。
      fs.copyFileSync(temp, target);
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
 * 幂等写入外部 `config.yaml`。
 *
 * @param configPath 外部 config.yaml 的绝对路径（位于 PLUGIN_DATA）。
 * @param options 端口 / dataRoot / ST 源码目录。
 */
export function patchStConfig(
  configPath: string,
  options: PatchStConfigOptions,
): PatchStConfigResult {
  const exists = fs.existsSync(configPath);
  let sourceText: string;

  if (exists) {
    sourceText = stripBom(fs.readFileSync(configPath, 'utf8'));
  } else {
    const template = findTemplateConfig(options.stDir);
    if (!template) {
      throw new Error(
        `未找到官方 default/config.yaml（已尝试 ${options.stDir}），无法初始化外部配置。`,
      );
    }
    sourceText = stripBom(fs.readFileSync(template, 'utf8'));
  }

  const doc = YAML.parseDocument(sourceText, { keepSourceTokens: true });
  if (doc.errors.length > 0) {
    // 用户配置损坏时拒绝改动，交由人工处理，避免半写坏。
    throw new Error(
      `config.yaml 解析失败，已中止补丁以避免损坏用户配置：${doc.errors[0]?.message ?? 'unknown'}`,
    );
  }

  doc.set('dataRoot', options.dataRoot);
  doc.set('port', options.port);
  for (const [keyPath, value] of ENFORCED_FIELDS) {
    doc.setIn(keyPath.split('.'), value);
  }

  const nextText = doc.toString({ lineWidth: 0 });
  const changed = !exists || nextText !== sourceText;

  if (changed) {
    writeFileAtomic(configPath, nextText);
  }

  return { configPath, created: !exists, changed };
}

/** 读取当前 config.yaml 中的强制字段（自测/排障用，只读）。 */
export function readPatchedConfig(
  configPath: string,
): Record<string, unknown> | null {
  try {
    const text = stripBom(fs.readFileSync(configPath, 'utf8'));
    const parsed = YAML.parse(text);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
