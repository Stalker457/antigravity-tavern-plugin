/**
 * Step 14-Fix4：JS-Slash-Runner 脚本桥接启动期无害预置。
 *
 * 背景：
 * 第三方 `JS-Slash-Runner` 脚本（如 `shujuku@naiv1.3`）会在自身启动时按 2s
 * 轮询 `window.__ACU_USERSCRIPT_BRIDGE__`。当酒馆配置 / 角色卡体量很大
 * （~39 MB）时，该轮询容易超时，脚本退回空白 IndexedDB 并把运行时设置
 * 覆写成空白默认值，甚至反向覆盖 `settings.json`。
 *
 * 本模块只做一件事：在本扩展启动的最早期，纯内存读取 ST 原生
 * `window.SillyTavern.getContext()`，把 `extensionSettings` 与
 * `saveSettingsDebounced` / `saveSettings` 提前预置到桥接对象上，让第三方
 * 脚本在 ~200-300ms 内即可拿到真实设置。
 *
 * 硬约束：
 * - 只读 ST context，绝不修改 ST 自身对象；
 * - 只补齐缺失字段，绝不覆盖桥接对象已有属性；
 * - 绝不写第三方脚本自己的注入哨兵键（保留其自身兜底路径）；
 * - 绝不调用 `saveSettingsDebounced()` / `saveSettings()`，绝不触网 / 写盘；
 * - 任何异常静默忽略，绝不影响主链路。
 */

/** 第三方脚本约定的全局桥接对象键名。 */
export const ACU_USERSCRIPT_BRIDGE_KEY = '__ACU_USERSCRIPT_BRIDGE__';

/** 轮询缺省间隔（毫秒）。 */
export const PREWARM_DEFAULT_INTERVAL_MS = 50;

/** 轮询缺省最长时长（毫秒）：覆盖 ST 慢启动，超时后自动收尾。 */
export const PREWARM_DEFAULT_MAX_DURATION_MS = 15_000;

export interface PrewarmUserscriptBridgeOptions {
  /** 注入的全局对象（缺省 `globalThis`），便于单测替换。 */
  targetGlobal?: Record<string, any>;
  /** 轮询间隔，默认 50ms。 */
  intervalMs?: number;
  /** 最长轮询时长，默认 15_000ms。 */
  maxDurationMs?: number;
}

export interface PrewarmUserscriptBridgeHandle {
  /** 立即停止轮询（幂等）。 */
  stop: () => void;
  /** 桥接字段是否已就绪（`extension_settings` + `saveSettingsDebounced`）。 */
  isComplete: () => boolean;
}

/** 是否为可用作桥接容器的普通对象（排除 null / 数组 / 函数）。 */
function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 是否为非空普通对象（空对象视为「尚未就绪」）。 */
function isNonEmptyObject(value: unknown): boolean {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

/** 规范化轮询间隔：非法值回退缺省，最小 1ms。 */
function normalizeInterval(value: unknown, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(1, Math.trunc(numeric));
}

/** 规范化最长时长：非法值回退缺省，允许 0（首个轮询即收尾）。 */
function normalizeDuration(value: unknown, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.trunc(numeric);
}

/**
 * 启动期无害预置第三方桥接字段。
 *
 * 同步立即尝试一次；仍未就绪则按 `intervalMs` 轻量轮询，满足
 * 「`bridge.extension_settings` 为非空对象 + `bridge.saveSettingsDebounced`
 * 为函数」或超过 `maxDurationMs` 后自动停止，绝不泄漏定时器。
 */
export function prewarmUserscriptSettingsBridge(
  options: PrewarmUserscriptBridgeOptions = {},
): PrewarmUserscriptBridgeHandle {
  const intervalMs = normalizeInterval(
    options.intervalMs,
    PREWARM_DEFAULT_INTERVAL_MS,
  );
  const maxDurationMs = normalizeDuration(
    options.maxDurationMs,
    PREWARM_DEFAULT_MAX_DURATION_MS,
  );

  let complete = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const startedAt = Date.now();

  const clearTimer = (): void => {
    if (timer === null) return;
    try {
      clearInterval(timer);
    } catch {
      // 定时器不可用时无需额外处理。
    }
    timer = null;
  };

  const stop: PrewarmUserscriptBridgeHandle['stop'] = () => {
    clearTimer();
  };

  /**
   * 只读尝试补齐一次。
   *
   * @returns 桥接字段是否全部就绪。
   */
  const attempt = (): boolean => {
    const target = options.targetGlobal ?? (globalThis as Record<string, any>);
    if (!isPlainObject(target)) return false;

    try {
      // 1. 只读读取 ST 上下文（受限 WebView / 未就绪时静默返回 false）。
      const st = target.SillyTavern;
      if (!st || typeof st.getContext !== 'function') return false;
      const context = st.getContext();
      if (!isPlainObject(context)) return false;

      // 2. 仅在 ST 已提供非空 extensionSettings 时确保桥接容器存在。
      if (isNonEmptyObject(context.extensionSettings)) {
        if (!isPlainObject(target[ACU_USERSCRIPT_BRIDGE_KEY])) {
          target[ACU_USERSCRIPT_BRIDGE_KEY] = {};
        }
        const owned = target[ACU_USERSCRIPT_BRIDGE_KEY] as Record<string, any>;
        if (!owned.extension_settings) {
          owned.extension_settings = context.extensionSettings;
        }
      }

      const bridge = target[ACU_USERSCRIPT_BRIDGE_KEY];
      if (!isPlainObject(bridge)) return false;

      // 3. 只补齐缺失的保存入口，绝不覆盖第三方脚本已有实现。
      if (
        typeof context.saveSettingsDebounced === 'function' &&
        typeof bridge.saveSettingsDebounced !== 'function'
      ) {
        bridge.saveSettingsDebounced = context.saveSettingsDebounced;
      }
      if (
        typeof context.saveSettings === 'function' &&
        typeof bridge.saveSettings !== 'function'
      ) {
        bridge.saveSettings = context.saveSettings;
      }

      // 4. 就绪条件：真实设置 + ST 官方防抖保存入口。
      return (
        isNonEmptyObject(bridge.extension_settings) &&
        typeof bridge.saveSettingsDebounced === 'function'
      );
    } catch {
      // ST context / 全局对象异常时静默忽略，绝不影响主链路。
      return false;
    }
  };

  // 同步立即尝试：就绪则直接返回，绝不创建定时器。
  complete = attempt();
  if (complete) return { stop, isComplete: () => complete };

  const tick = (): void => {
    if (attempt()) {
      complete = true;
      clearTimer();
      return;
    }
    if (Date.now() - startedAt >= maxDurationMs) clearTimer();
  };

  try {
    timer = setInterval(tick, intervalMs);
  } catch {
    // 定时器不可用时保持未就绪状态，静默收尾。
    timer = null;
  }

  return { stop, isComplete: () => complete };
}
