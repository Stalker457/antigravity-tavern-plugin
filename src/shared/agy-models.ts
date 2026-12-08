/**
 * Antigravity 官方 `agy models` 模型列表拉取（全路线新建会话模型选择）。
 *
 * 为什么单独成文件（而不是并入 `agy-conversation-api.ts`）：
 * `src/hooks/rename-current.ts` 与 `src/hooks/pre-invocation.ts` 经
 * `src/hooks/agy-conversation-api.ts` 转发复用共享客户端，若模型拉取代码
 * 混在同一个模块里，`node:child_process` 与 `./protocol.js` 会被一并打进
 * Hook 产物，直接破坏 Hook 的「只允许 node 内置模块」纯度契约。
 * 因此这里把「需要子进程 / 需要 protocol 类型」的能力与纯 HTTP 客户端彻底隔离。
 *
 * 红线：
 * - 仅依赖 `node:child_process` 与 `import type`（编译期擦除）的 protocol 类型，
 *   运行时零第三方依赖；
 * - 子进程参数**恒为静态** `['models']`，绝不把任何外部输入拼进 shell 命令；
 * - 永不 throw，绝不打印环境变量或密钥。
 */
import { execFile } from 'node:child_process';
import type { AgyModelOption } from './protocol.js';

/** 官方模型 ID 的合法形状：无空白字符、长度 ≤ 128。 */
const AGY_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * 归一化任意来源的模型 ID（纯函数）。
 *
 * 去首尾空白；空串 / 非法形状 / 超长值一律返回空串（调用方据此不附带字段）。
 */
export function normalizeAgyModelId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value) return '';
  return AGY_MODEL_ID_PATTERN.test(value) ? value : '';
}

/** `agy models` 单行的展示名长度上限（防御异常服务端无限吐字节）。 */
const AGY_MODEL_LABEL_MAX_LENGTH = 160;

/**
 * 解析 `agy models` 的标准输出（纯函数）。
 *
 * 官方格式为每行 `<model_id>\t<Display Name>`；首行常含
 * `Fetching available models...` 之类的进度提示，需要自动跳过。
 * 规则：
 * - 每行按 **第一个** tab 切分为 `id` 与 `label`，没有 tab 时 `label = id`；
 * - `id` 必须匹配 {@link AGY_MODEL_ID_PATTERN}（无空白字符、长度 ≤ 128）；
 * - 按 `id` 去重（保留首次出现的顺序与展示名）；
 * - `label` 去首尾空白后为空则回落为 `id`。
 */
export function parseAgyModelsOutput(stdout: string): AgyModelOption[] {
  if (typeof stdout !== 'string' || !stdout) return [];
  const models: AgyModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIndex = line.indexOf('\t');
    const idPart = (tabIndex >= 0 ? line.slice(0, tabIndex) : line).trim();
    const labelPart =
      tabIndex >= 0 ? line.slice(tabIndex + 1).trim() : '';
    if (!AGY_MODEL_ID_PATTERN.test(idPart)) continue;
    if (seen.has(idPart)) continue;
    seen.add(idPart);
    const label = (labelPart || idPart).slice(0, AGY_MODEL_LABEL_MAX_LENGTH);
    models.push({ id: idPart, label: label || idPart });
  }
  return models;
}

/** `agy models` 的默认调用超时（毫秒）。 */
export const DEFAULT_FETCH_AGY_MODELS_TIMEOUT_MS = 8_000;

/** 候选命令「当前不可用，可继续尝试下一个」的错误码。 */
const CANDIDATE_UNAVAILABLE_CODES = new Set(['ENOENT', 'EINVAL']);

/** `agy models` 单次执行的 stdout 上限（防御异常子进程无限吐字节）。 */
const FETCH_AGY_MODELS_MAX_STDOUT_BYTES = 512 * 1024;

/** 归一化超时：只有有限正数才生效，其余回落默认值。 */
function normalizeTimeout(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.trunc(parsed);
}

/** 子进程执行器签名（仅供单测注入，默认走 `node:child_process`）。 */
export type AgyModelsExecRunner = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; shell?: boolean },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => void;

/** 模型列表拉取结果（永不 throw）。 */
export interface FetchAvailableAgyModelsResult {
  ok: boolean;
  available: boolean;
  models: AgyModelOption[];
  fetchedAt: number;
  error?: string;
}

/**
 * P1-5：Windows 上 Node >= 20 对 `.cmd` / `.bat` 直接 `execFile` 会抛
 * `EINVAL`，必须显式 `shell: true`；候选名始终来自静态常量表，绝不含用户输入。
 */
function needsShell(file: string): boolean {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file);
}

/**
 * 执行一次 `agy models` 并返回标准输出（内部工具函数，绝不 throw）。
 *
 * 参数**恒定**为静态的 `['models']`，绝不拼接任何用户输入；
 * Windows 下 `agy` 常以 `agy.cmd` 分发，`execFile` 直接调用 `agy` 会
 * `ENOENT`，因此按 `agy` → `agy.exe` → `agy.cmd` 顺序平滑重试。
 */
function runAgyModelsOnce(
  bin: string,
  timeoutMs: number,
  runner: AgyModelsExecRunner,
): Promise<{ ok: boolean; stdout: string; errorCode: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: boolean; stdout: string; errorCode: string }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      runner(
        bin,
        ['models'],
        {
          timeout: timeoutMs,
          windowsHide: true,
          ...(needsShell(bin) ? { shell: true } : {}),
        },
        (error: Error | null, stdout: string) => {
          const text = typeof stdout === 'string' ? stdout : '';
          if (error) {
            const code = String((error as NodeJS.ErrnoException)?.code ?? '').trim();
            finish({
              ok: false,
              stdout: text,
              errorCode: code || 'AGY_MODELS_FAILED',
            });
            return;
          }
          finish({ ok: true, stdout: text, errorCode: '' });
        },
      );
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException)?.code ?? '').trim();
      finish({ ok: false, stdout: '', errorCode: code || 'AGY_MODELS_THROW' });
    }
  });
}

/**
 * 动态拉取当前账号真实可用的模型列表（`agy models`）。
 *
 * - 默认超时 {@link DEFAULT_FETCH_AGY_MODELS_TIMEOUT_MS}（8 秒）；
 * - Windows 下依次尝试 `agy` / `agy.exe` / `agy.cmd`（其它平台只试 `agy`）；
 * - 参数**恒为静态** `['models']`，绝不把任何外部输入拼进 shell 命令；
 * - **永不 throw**：任何失败都降级为 `{ ok:false, available:false, models:[] }`；
 * - 绝不打印 / 返回环境变量或密钥，`error` 只保留脱敏错误码。
 */
export async function fetchAvailableAgyModels(
  options: {
    agyBin?: string;
    timeoutMs?: number;
    execRunner?: AgyModelsExecRunner;
  } = {},
): Promise<FetchAvailableAgyModelsResult> {
  const fetchedAt = Date.now();
  const timeoutMs = normalizeTimeout(
    options?.timeoutMs,
    DEFAULT_FETCH_AGY_MODELS_TIMEOUT_MS,
  );
  const explicitBin = String(options?.agyBin ?? '').trim();
  const candidates = explicitBin
    ? [explicitBin]
    : process.platform === 'win32'
      ? ['agy', 'agy.exe', 'agy.cmd']
      : ['agy'];
  const runner: AgyModelsExecRunner =
    typeof options?.execRunner === 'function'
      ? options.execRunner
      : (execFile as unknown as AgyModelsExecRunner);

  let lastCode = '';
  for (const bin of candidates) {
    const attempt = await runAgyModelsOnce(bin, timeoutMs, runner);
    if (attempt.ok) {
      const stdout = attempt.stdout.slice(0, FETCH_AGY_MODELS_MAX_STDOUT_BYTES);
      const models = parseAgyModelsOutput(stdout);
      if (models.length > 0) {
        return { ok: true, available: true, models, fetchedAt: Date.now() };
      }
      // CLI 可执行但无任何可解析模型：视为暂不可用，保留脱敏原因。
      return {
        ok: false,
        available: false,
        models: [],
        fetchedAt: Date.now(),
        error: 'AGY_MODELS_EMPTY',
      };
    }
    lastCode = attempt.errorCode || lastCode;
    // 「可执行文件不存在」（ENOENT）与「Windows 下无 shell 无法 exec .cmd」
    // （EINVAL）都只是**当前候选不可用**，值得换下一个候选名重试；
    // 超时 / 权限 / 其它异常一律立即收口，绝不让 UI 无限等待。
    if (!CANDIDATE_UNAVAILABLE_CODES.has(lastCode)) break;
  }
  return {
    ok: false,
    available: false,
    models: [],
    fetchedAt: Date.now(),
    error: lastCode || 'AGY_MODELS_UNAVAILABLE',
  };
}
