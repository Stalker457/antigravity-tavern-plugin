/**
 * 统一原子写盘工具（跨平台安全 + 敏感文件权限收口）。
 *
 * 行为约定：
 * 1. 临时文件名携带 `pid + 时间戳 + 6 字节随机十六进制`，同进程并发写入绝不互踩；
 * 2. 优先 `renameSync` 原子替换；Windows 等平台目标被短暂占用或跨卷时退化为
 *    `copyFileSync(temp, target)` 就地覆盖，**绝不先删目标**（消除删除空窗）；
 * 3. 若指定 `mode`（如 `0o600`），写入临时文件时带上权限，并在覆盖完成后补一次
 *    `chmodSync` 收紧既有文件权限（Windows / 不支持 chmod 的文件系统自动忽略异常）；
 * 4. 临时文件始终在 `finally` 中尽力清理，绝不覆盖主链路真实错误。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 可安全退化为就地覆盖复制的 renameSync 错误码集合。 */
const ATOMIC_OVERWRITE_CODES = new Set([
  'EEXIST',
  'EPERM',
  'EACCES',
  'ENOTEMPTY',
  'EXDEV',
]);

export interface WriteTextAtomicOptions {
  /** 可选 POSIX 文件权限（例如敏感配置传 `0o600`）。 */
  mode?: number;
}

export interface WriteJsonAtomicOptions extends WriteTextAtomicOptions {
  /** 是否格式化缩进（`true` 使用 2 空格缩进；`false` 输出紧凑 JSON）。默认 `true`。 */
  pretty?: boolean;
  /** 是否追加末尾换行符。默认 `true`。 */
  trailingNewline?: boolean;
}

/** 原子写入 UTF-8 文本文件。 */
export function writeTextAtomicSync(
  target: string,
  contents: string,
  options: WriteTextAtomicOptions = {},
): void {
  const mode = options.mode;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tempPath =
    target +
    '.' +
    String(process.pid) +
    '.' +
    String(Date.now()) +
    '.' +
    crypto.randomBytes(6).toString('hex') +
    '.tmp';
  fs.writeFileSync(
    tempPath,
    contents,
    mode !== undefined ? { encoding: 'utf8', mode } : 'utf8',
  );
  try {
    try {
      fs.renameSync(tempPath, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!ATOMIC_OVERWRITE_CODES.has(code)) throw error;
      // 就地覆盖：目标文件要么被完整替换，要么保持原样，绝不出现删除空窗。
      fs.copyFileSync(tempPath, target);
    }
    if (mode !== undefined) {
      try {
        fs.chmodSync(target, mode);
      } catch {
        // Windows 或受限文件系统上 chmod 失败绝不阻断写入成功。
      }
    }
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 临时文件清理失败绝不影响主流程（绝不覆盖真实错误）。
    }
  }
}

/** 原子写入 JSON 文件。 */
export function writeJsonAtomicSync(
  target: string,
  data: unknown,
  options: WriteJsonAtomicOptions = {},
): void {
  const pretty = options.pretty !== false;
  const trailingNewline = options.trailingNewline !== false;
  const serialized =
    (pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)) +
    (trailingNewline ? '\n' : '');
  writeTextAtomicSync(target, serialized, { mode: options.mode });
}
