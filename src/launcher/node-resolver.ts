/**
 * 系统 Node / npm 可执行文件解析。
 *
 * Phase 0 铁律：Sidecar 内的 `process.execPath` 是 `Antigravity.exe`，
 * 绝不能用它启动 SillyTavern；必须显式定位**系统 node**。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** 解析结果。 */
export interface SystemToolchain {
  nodePath: string;
  npmCliPath: string | null;
  nodeVersion: string;
  gitPath: string;
}

/** 明确禁止被当成 node 使用的宿主可执行文件名。 */
const FORBIDDEN_EXECUTABLE = /^antigravity(\.exe)?$/i;

/** Windows 下合法的 node 文件名。 */
const NODE_BASENAME = /^node(\.exe)?$/i;

function isForbidden(candidate: string): boolean {
  return FORBIDDEN_EXECUTABLE.test(path.basename(candidate));
}

function isNodeBasename(candidate: string): boolean {
  return NODE_BASENAME.test(path.basename(candidate));
}

/**
 * 列出 PATH 中所有名为 node 的候选（Windows 用 `where.exe`，其它平台用 `which -a`）。
 */
function listPathCandidates(): string[] {
  const results = new Set<string>();
  try {
    if (process.platform === 'win32') {
      const raw = execFileSync('where.exe', ['node'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) results.add(trimmed);
      }
    } else {
      const raw = execFileSync('which', ['-a', 'node'], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) results.add(trimmed);
      }
    }
  } catch {
    // where/which 不可用时继续走静态候选。
  }
  return [...results];
}

/** 常见安装位置的静态候选（PATH 缺失时的兜底）。 */
function listStaticCandidates(): string[] {
  if (process.platform === 'win32') {
    return [
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'nodejs', 'node.exe'),
      path.join(process.env.APPDATA ?? '', 'npm', 'node.exe'),
    ];
  }
  return ['/usr/local/bin/node', '/usr/bin/node', '/opt/homebrew/bin/node'];
}

/** Node 版本号解析：`v20.11.0` → 主版本 `20`；无法解析时返回 `null`。 */
const NODE_VERSION_PATTERN = /^v(\d+)\.\d+\.\d+/;

/** 官方 SillyTavern 要求的 Node 主版本下限（`engines.node = ">=20.0.0"`）。 */
export const MIN_NODE_MAJOR = 20;

/**
 * 解析 `node --version` 输出的主版本号。
 *
 * 只有形如 `v<major>.<minor>.<patch>` 的合法输出才返回数字；
 * 任何无法解析 / 非有限值的输入一律返回 `null`（调用方据此拒绝该候选）。
 */
export function parseNodeMajorVersion(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const matched = NODE_VERSION_PATTERN.exec(raw.trim());
  if (!matched) return null;
  const major = Number(matched[1]);
  if (!Number.isInteger(major) || major <= 0) return null;
  return major;
}

/** 校验候选是否真的是系统 Node（可执行、版本号可解析且主版本 >= 20）。 */
function probeNode(candidate: string): string | null {
  if (!candidate) return null;
  if (isForbidden(candidate)) return null;
  if (!isNodeBasename(candidate)) return null;

  const resolved = path.resolve(candidate);
  const execPath = path.resolve(process.execPath);
  // Sidecar 内 process.execPath 为 Antigravity.exe，必须排除；
  // 独立用系统 node 运行 Launcher 时，process.execPath 本身就是合法 node。
  if (
    resolved.toLowerCase() === execPath.toLowerCase() &&
    !NODE_BASENAME.test(path.basename(execPath))
  ) {
    return null;
  }
  try {
    if (!fs.statSync(resolved).isFile()) return null;
  } catch {
    return null;
  }
  try {
    const version = execFileSync(resolved, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    // P1-6：真正兑现「要求 Node >= 20」契约 —— 解析主版本并拒绝过低版本，
    // 否则 SillyTavern 会在启动瞬间因语法 / API 不兼容而崩溃。
    const major = parseNodeMajorVersion(version);
    if (major === null || major < MIN_NODE_MAJOR) return null;
    return version;
  } catch {
    return null;
  }
}

/** 从 node 安装目录推导 npm-cli.js。 */
function locateNpmCli(nodePath: string): string | null {
  const nodeDir = path.dirname(nodePath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch {
      // 继续尝试下一个。
    }
  }
  return null;
}

function locateGit(): string {
  try {
    if (process.platform === 'win32') {
      const raw = execFileSync('where.exe', ['git'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const first = raw.split(/\r?\n/).map((x) => x.trim()).find(Boolean);
      if (first) return first;
    } else {
      const raw = execFileSync('which', ['git'], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const first = raw.split(/\r?\n/).map((x) => x.trim()).find(Boolean);
      if (first) return first;
    }
  } catch {
    // 落到 git 默认名。
  }
  return 'git';
}

/**
 * 解析系统 Node / npm / git。
 *
 * @throws 当找不到合法系统 Node 时抛错（绝不回落到 `process.execPath`）。
 */
/**
 * 候选路径去重（P1-6）。
 *
 * Windows 文件系统大小写不敏感：`C:\\Program Files\\nodejs\\node.exe` 与
 * `c:\\program files\\nodejs\\node.exe` 是同一个可执行文件，必须按
 * 小写归一后去重；其它平台按原样（大小写敏感）比较。
 */
function dedupeCandidates(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of candidates) {
    const raw = String(candidate ?? '').trim();
    if (!raw) continue;
    const key = process.platform === 'win32' ? raw.toLowerCase() : raw;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(raw);
  }
  return result;
}

export function resolveSystemToolchain(): SystemToolchain {
  const candidates = dedupeCandidates([
    ...listPathCandidates(),
    ...listStaticCandidates(),
  ]);
  for (const candidate of candidates) {
    const version = probeNode(candidate);
    if (!version) continue;
    const nodePath = path.resolve(candidate);
    return {
      nodePath,
      npmCliPath: locateNpmCli(nodePath),
      nodeVersion: version,
      gitPath: locateGit(),
    };
  }

  throw new Error(
    '未找到可用的系统 Node.js（要求 Node >= 20）。Sidecar 内的 process.execPath 是 Antigravity.exe，' +
      '因此必须在本机安装官方 Node.js 并确保 `where node` 可解析到 node.exe。',
  );
}
