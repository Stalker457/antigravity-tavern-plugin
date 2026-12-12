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
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from './atomic-fs.js';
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

/** `agy models` 的默认调用超时（毫秒；兼容无头 Linux / NAS 代理冷启动）。 */
export const DEFAULT_FETCH_AGY_MODELS_TIMEOUT_MS = 25_000;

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
 * - 默认超时 {@link DEFAULT_FETCH_AGY_MODELS_TIMEOUT_MS}（25 秒）；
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

/* ------------------------------------------------------------------ *
 * 磁盘持久化 + Stale-While-Revalidate (SWR) 模型列表缓存
 * ------------------------------------------------------------------ */

/** 模型列表持久化缓存文件名（位于 `<pluginDataDir>/agy-models-cache.json`）。 */
export const AGY_MODELS_CACHE_FILE_NAME = 'agy-models-cache.json';

/** 默认后台静默刷新周期（30 分钟；模型列表变动极少，命中期间零子进程）。 */
export const DEFAULT_MODELS_SWR_TTL_MS = 30 * 60 * 1000;

/** 落盘缓存结构（只含模型 ID 与展示名，绝不含凭据或正文）。 */
export interface PersistedAgyModelsCache {
  version: 1;
  fetchedAt: number;
  models: AgyModelOption[];
}

/** 判断两份模型列表是否完全一致（按顺序比对 id 与 label）。 */
export function areAgyModelOptionsEqual(
  left: readonly AgyModelOption[] | null | undefined,
  right: readonly AgyModelOption[] | null | undefined,
): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i]!.id !== right[i]!.id || left[i]!.label !== right[i]!.label) {
      return false;
    }
  }
  return true;
}

/** 归一化模型选项数组：过滤非法 ID、去重、截断过长展示名。 */
export function normalizeAgyModelOptions(raw: unknown): AgyModelOption[] {
  if (!Array.isArray(raw)) return [];
  const models: AgyModelOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = normalizeAgyModelId(rec.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawLabel = typeof rec.label === 'string' ? rec.label.trim() : '';
    const label = (rawLabel || id).slice(0, AGY_MODEL_LABEL_MAX_LENGTH);
    models.push({ id, label: label || id });
  }
  return models;
}

/** 只读加载 `<dataDir>/agy-models-cache.json`；缺失或损坏一律返回 null。 */
export function readPersistedAgyModelsCache(
  dataDir: string,
): PersistedAgyModelsCache | null {
  const dir = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (!dir) return null;
  const filePath = path.join(path.resolve(dir), AGY_MODELS_CACHE_FILE_NAME);
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const models = normalizeAgyModelOptions(rec.models);
    if (models.length === 0) return null;
    const rawFetchedAt = Number(rec.fetchedAt);
    const fetchedAt =
      Number.isFinite(rawFetchedAt) && rawFetchedAt > 0
        ? Math.trunc(rawFetchedAt)
        : 0;
    return { version: 1, fetchedAt, models };
  } catch {
    return null;
  }
}

/** 原子持久化模型列表缓存（`0o600`）；写盘失败静默返回 false 绝不阻断 UI。 */
export function writePersistedAgyModelsCache(
  dataDir: string,
  models: AgyModelOption[],
  fetchedAt: number = Date.now(),
): boolean {
  const dir = typeof dataDir === 'string' ? dataDir.trim() : '';
  const normalized = normalizeAgyModelOptions(models);
  if (!dir || normalized.length === 0) return false;
  const safeFetchedAt =
    Number.isFinite(fetchedAt) && fetchedAt > 0 ? Math.trunc(fetchedAt) : Date.now();
  const payload: PersistedAgyModelsCache = {
    version: 1,
    fetchedAt: safeFetchedAt,
    models: normalized,
  };
  try {
    writeJsonAtomicSync(
      path.join(path.resolve(dir), AGY_MODELS_CACHE_FILE_NAME),
      payload,
      { mode: 0o600, pretty: true },
    );
    return true;
  } catch {
    return false;
  }
}

/** Stale-While-Revalidate 模型列表缓存控制器。 */
export interface AgyModelsSwrCache {
  /** 读取当前内存/磁盘快照（零 I/O、零子进程）。 */
  peek(): PersistedAgyModelsCache | null;
  /**
   * 获取模型列表：
   * - `refresh === false` 且存在缓存：立即返回缓存（0ms）；若已过 TTL 则在后台静默去重刷新；
   * - `refresh === false` 且无任何缓存（全新首次）：等待一次去重拉取并落盘；
   * - `refresh === true`：等待一次去重实时拉取；失败时若已有缓存则保底返回缓存，无缓存时返回失败结果。
   */
  get(refresh: boolean): Promise<FetchAvailableAgyModelsResult>;
  /** 用外部已获取的最新模型列表（如 ACP `session/new`）同步更新内存与磁盘缓存。 */
  seed(models: AgyModelOption[], fetchedAt?: number): void;
  /** 将缓存标为待刷新（如换号完成后）：下次请求立刻返回旧值并触发后台更新。 */
  markStale(): void;
  /** 释放控制器（退出后在途后台刷新不再落盘或改状态）。 */
  dispose(): void;
}

/** 缓存更新回调附带的变更元信息。 */
export interface AgyModelsSwrUpdateInfo {
  /** 本次写入的模型列表相对先前缓存是否真正发生变化（顺序 / id / label 任一不同）。 */
  changed: boolean;
  /** 本次写入前是否已存在旧缓存（首次空→满为 false，可用于抑制首次启动误弹「已更新」）。 */
  hadPrevious: boolean;
}

/** 创建带磁盘持久化与后台静默刷新的 SWR 模型缓存控制器。 */
export function createAgyModelsSwrCache(options: {
  pluginDataDir: string;
  ttlMs?: number;
  fetcher?: () => Promise<FetchAvailableAgyModelsResult>;
  now?: () => number;
  onUpdated?: (entry: PersistedAgyModelsCache, info: AgyModelsSwrUpdateInfo) => void;
}): AgyModelsSwrCache {
  const dataDir = typeof options?.pluginDataDir === 'string' ? options.pluginDataDir.trim() : '';
  const ttlMs = normalizeTimeout(options?.ttlMs, DEFAULT_MODELS_SWR_TTL_MS);
  const fetcher =
    typeof options?.fetcher === 'function' ? options.fetcher : () => fetchAvailableAgyModels();
  const now = typeof options?.now === 'function' ? options.now : () => Date.now();

  let cached: PersistedAgyModelsCache | null = readPersistedAgyModelsCache(dataDir);
  /**
   * 从磁盘恢复旧缓存时标记一次「首访静默后台校验」：
   * 前台立刻 0ms 展示磁盘模型，后台顺手校验一次是否真的有模型变动；
   * 校验完成后清零，之后按正常 TTL 周期静默刷新。
   */
  let needsInitialDiskRevalidate = cached !== null;
  let lastBackgroundAttemptAt = 0;
  let inFlight: Promise<FetchAvailableAgyModelsResult> | null = null;
  let disposed = false;

  const commit = (models: AgyModelOption[], fetchedAt: number): PersistedAgyModelsCache | null => {
    const normalized = normalizeAgyModelOptions(models);
    if (normalized.length === 0 || disposed) return null;
    const hadPrevious = cached !== null;
    const changed = hadPrevious ? !areAgyModelOptionsEqual(cached!.models, normalized) : true;
    const safeFetchedAt =
      Number.isFinite(fetchedAt) && fetchedAt > 0 ? Math.trunc(fetchedAt) : now();
    const next: PersistedAgyModelsCache = {
      version: 1,
      fetchedAt: safeFetchedAt,
      models: normalized,
    };
    cached = next;
    needsInitialDiskRevalidate = false;
    writePersistedAgyModelsCache(dataDir, normalized, safeFetchedAt);
    try {
      options.onUpdated?.(
        {
          version: 1,
          fetchedAt: next.fetchedAt,
          models: next.models.map((item) => ({ ...item })),
        },
        { changed, hadPrevious },
      );
    } catch {
      // 回调异常绝不影响主流程。
    }
    return next;
  };

  const runLiveFetch = (): Promise<FetchAvailableAgyModelsResult> => {
    if (inFlight) return inFlight;
    const task = (async (): Promise<FetchAvailableAgyModelsResult> => {
      try {
        const fetched = await fetcher();
        if (fetched && fetched.available === true && Array.isArray(fetched.models) && fetched.models.length > 0) {
          const saved = commit(fetched.models, fetched.fetchedAt);
          if (saved) {
            return {
              ok: true,
              available: true,
              models: saved.models.map((item) => ({ ...item })),
              fetchedAt: saved.fetchedAt,
            };
          }
        }
        return fetched ?? {
          ok: false,
          available: false,
          models: [],
          fetchedAt: now(),
          error: 'AGY_MODELS_UNAVAILABLE',
        };
      } catch (error) {
        const code = String((error as NodeJS.ErrnoException)?.code ?? '').trim();
        return {
          ok: false,
          available: false,
          models: [],
          fetchedAt: now(),
          error: code || 'AGY_MODELS_FAILED',
        };
      } finally {
        inFlight = null;
      }
    })();
    inFlight = task;
    return task;
  };

  return {
    peek(): PersistedAgyModelsCache | null {
      if (!cached) return null;
      return {
        version: 1,
        fetchedAt: cached.fetchedAt,
        models: cached.models.map((item) => ({ ...item })),
      };
    },
    async get(refresh: boolean): Promise<FetchAvailableAgyModelsResult> {
      if (!refresh && cached) {
        const nowTs = now();
        const age = nowTs - cached.fetchedAt;
        const stale = !Number.isFinite(age) || age < 0 || age >= ttlMs;
        const attemptElapsed =
          lastBackgroundAttemptAt > 0
            ? nowTs - lastBackgroundAttemptAt
            : Number.POSITIVE_INFINITY;
        const attemptCooled =
          !Number.isFinite(attemptElapsed) ||
          attemptElapsed < 0 ||
          attemptElapsed >= ttlMs;
        if ((stale || needsInitialDiskRevalidate) && attemptCooled) {
          needsInitialDiskRevalidate = false;
          lastBackgroundAttemptAt = nowTs;
          // Stale-While-Revalidate：立即返回缓存，后台去重静默刷新（失败同样受 TTL 冷却约束）。
          void runLiveFetch().catch(() => {});
        }
        return {
          ok: true,
          available: true,
          models: cached.models.map((item) => ({ ...item })),
          fetchedAt: cached.fetchedAt,
        };
      }
      const live = await runLiveFetch();
      if (live.available && live.models.length > 0) {
        return live;
      }
      // 显式刷新遇到临时波动时，若已有本地持久化缓存则保底返回，避免下拉框突然变灰。
      if (cached) {
        return {
          ok: true,
          available: true,
          models: cached.models.map((item) => ({ ...item })),
          fetchedAt: cached.fetchedAt,
        };
      }
      return live;
    },
    seed(models: AgyModelOption[], fetchedAt?: number): void {
      const normalized = normalizeAgyModelOptions(models);
      if (normalized.length === 0 || disposed) return;
      const ts =
        typeof fetchedAt === 'number' && Number.isFinite(fetchedAt) && fetchedAt > 0
          ? Math.trunc(fetchedAt)
          : now();
      if (cached && cached.fetchedAt >= ts) {
        const same =
          cached.models.length === normalized.length &&
          cached.models.every(
            (m, i) => m.id === normalized[i]!.id && m.label === normalized[i]!.label,
          );
        if (same) return;
      }
      commit(normalized, ts);
    },
    markStale(): void {
      lastBackgroundAttemptAt = 0;
      if (cached) {
        cached = { ...cached, fetchedAt: 0 };
      }
    },
    dispose(): void {
      disposed = true;
    },
  };
}
