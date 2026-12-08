/**
 * ACP 独立模式控制器（engineMode = 'acp'）—— Task W1 洁净双支路核心。
 *
 * 设计红线：
 * 1. **完全独立于 Safe Mode**：本文件完全不依赖安全模式协调器，也绝不触碰
 *    'enabled' / 'pausedByMismatch' / 'leader-standby' 等安全模式状态机；
 * 2. 内部组合 'AcpSessionManager' + 'AcpChatEngine' + **独立 SSE 客户端池**
 *    （含 25 秒 ': keep-alive' 心跳），与安全模式 SSE 池物理隔离；
 * 3. 拥有干净的 HELLO / STATUS_UPDATE / BACKGROUND_LLM_REJECTED /
 *    ENGINE_MODE_CHANGED 广播；
 * 4. 模式解析与持久化（resolveInitialEngineMode / persistEngineMode）
 *    同样落在本文件：**唯一真相源**，缺省 'acp'（P1-1：ACP 是默认形态，
 *    显式 'safe' 时 100% 走安全模式链路，热切换始终可用）。
 *
 * 依赖纯度：仅 node:* 与本地相对模块，零第三方依赖。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AcpSessionManager } from '../acp-driver/index.js';
import type {
  AcpCacheFreshnessInfo,
  AcpContextBreakdown,
  AcpKeepAliveConfig,
  AcpKeepAliveMode,
  AcpSessionPolicy,
  AcpSessionRefreshHint,
  AcpUsageOverview,
  BridgeEngineMode,
  StatusUpdatePayload,
} from '../shared/protocol.js';
import {
  createAcpUsageLedger,
  type AcpContextUsage,
  type AcpQuotaRefreshResponse,
  type AcpUsageDashboardResponse,
  type AcpUsageLedger,
  type AcpUsageLedgerOptions,
} from './acp-usage-ledger.js';
import {
  AcpChatEngine,
  HumanIntentGate,
  normalizeAcpChatKey,
  type AcpBackgroundRejectPayload,
  type AcpEngineBridge,
  type AcpFallbackModels,
  type AcpManagerLike,
  type AcpRequestLike,
  type AcpResponseLike,
  type AcpStatusPayload,
  type HumanIntentIssueResult,
  type HumanIntentPayload,
} from './acp-handler.js';
import {
  emptyAcpPromptsResponse,
  type AcpPromptsResponse,
} from './acp-prompt-inspector.js';
import type { AcpPromptChunkedNotice } from './acp-prompt-chunker.js';
import {
  AcpDiagnosticLog,
  type AcpTurnErrorPayload,
} from './acp-diagnostic-log.js';

/* ------------------------------------------------------------------ *
 * 常量契约
 * ------------------------------------------------------------------ */

/** 插件 ID（与入口 info.id 严格一致）。 */
const PLUGIN_ID = 'agy-tavern-bridge';

/** Bridge v1 基础路径（与 Safe Mode 完全一致）。 */
const BRIDGE_V1_PATH = '/api/plugins/' + PLUGIN_ID + '/v1';

/** ACP 模式使用的 OpenAI 兼容模型名（与入口 BRIDGE_MODEL 同值）。 */
export const ACP_BRIDGE_MODEL = 'antigravity-bridge';

/** ACP SSE 客户端池心跳间隔（25 秒，与任务书契约逐字一致）。 */
export const ACP_MODE_SSE_KEEPALIVE_MS = 25_000;

/**
 * SSE 客户端「连续背压」容忍上限（P2-13）。
 *
 * 'res.write()' 连续这么多次返回 'false' 且期间没有任何 'drain'，说明对端
 * 早已不再读取（半开断连 / 手机休眠）：主动清理该连接，防止事件在内存里
 * 无限堆积。阈值刻意留足余量，正常的慢网络客户端绝不会被误杀。
 */
export const ACP_SSE_MAX_BACKPRESSURE = 64;

/** 'bridge-config.json' 文件名（模式持久化的唯一落盘位置）。 */
export const BRIDGE_CONFIG_FILE_NAME = 'bridge-config.json';

/** ACP 会话记录文件名（懒创建控制器时据此判定是否需要继承模型）。 */
export const ACP_SESSIONS_FILE_NAME = 'acp-sessions.json';

/** Safe Mode 的状态文件名（模型继承来源）。 */
export const BRIDGE_STATE_FILE_NAME = 'bridge-state.json';

/** 引擎模式切换的 SSE 事件名。 */
export const ENGINE_MODE_CHANGED_EVENT = 'ENGINE_MODE_CHANGED';

/** 引擎模式切换载荷（Safe / ACP 两侧 SSE 逐字一致）。 */
export interface EngineModeChangedPayload {
  engineMode: BridgeEngineMode;
  previousMode: BridgeEngineMode;
}

/* ------------------------------------------------------------------ *
 * 模式解析与持久化（唯一真相源）
 * ------------------------------------------------------------------ */

/** 严格归一化引擎模式：只认 'acp' / 'safe'，其余一律视为未配置。 */
export function normalizeEngineMode(raw: unknown): BridgeEngineMode | '' {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().toLowerCase();
  if (value === 'acp' || value === 'safe') return value;
  return '';
}

/** 读取 JSON 对象文件（缺失 / 损坏 / 非对象一律返回 null，绝不抛错）。 */
function readJsonObject(filePath: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 解析启动时的引擎模式（唯一真相源）。
 *
 * 优先级（严格）：
 * 1. process.env.AGY_TAVERN_ENGINE_MODE（合法 'acp' / 'safe'）；
 * 2. <pluginDataDir>/bridge-config.json 的 engineMode（合法值）；
 * 3. **缺省 'acp'**（P1-1 Option A：ACP 是默认形态）。
 *
 * 缺省 'acp' 绝不牺牲热切换：`POST /ui/engine-mode` 仍可随时切到 'safe'，
 * 且显式 'safe'（环境变量或配置文件）永远是安全模式链路的最高优先判定。
 * 非法值一律视为未配置，绝不让脏配置把引擎降级成意外形态。
 */
export function resolveInitialEngineMode(pluginDataDir: string): BridgeEngineMode {
  const injected = normalizeEngineMode(process.env.AGY_TAVERN_ENGINE_MODE);
  if (injected) return injected;
  const dir = String(pluginDataDir ?? '').trim();
  if (dir) {
    const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
    const configured = normalizeEngineMode(config?.engineMode);
    if (configured) return configured;
  }
  return 'acp';
}

/**
 * 原子持久化引擎模式到 <pluginDataDir>/bridge-config.json。
 *
 * 保留文件内既有其它字段（remoteStUrl / acpAppDataDir / bridgeSecret 等），
 * 只覆盖 engineMode；写入采用 '*.tmp' + renameSync 原子落盘，绝不产生半截 JSON。
 *
 * @returns 是否确实写盘成功（目录不可写时返回 false，由调用方决定是否回滚）。
 */
export function persistEngineMode(
  pluginDataDir: string,
  mode: BridgeEngineMode,
): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  const next = normalizeEngineMode(mode);
  if (!dir || !next) return false;
  const target = path.join(dir, BRIDGE_CONFIG_FILE_NAME);
  // P1-14：临时文件名必须带 pid + 时间 + 随机后缀，避免并发写互相覆盖；
  // Windows 上 renameSync 可能因目标被短暂占用而失败，此时退化为覆盖复制
  // （**绝不先删目标**），临时文件恒在 finally 清理。
  const tempPath =
    target +
    '.' +
    String(process.pid) +
    '.' +
    String(Date.now()) +
    '.' +
    crypto.randomBytes(6).toString('hex') +
    '.tmp';
  const existing = readJsonObject(target) ?? {};
  const payload = { ...existing, engineMode: next };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    try {
      fs.renameSync(tempPath, target);
    } catch {
      // Windows 上目标可能被短暂占用：退化为覆盖复制，绝不先删目标。
      fs.copyFileSync(tempPath, target);
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 临时文件清理失败绝不影响主链路。
    }
  }
}

/* ------------------------------------------------------------------ *
 * 兼容 assistant 预填偏好（bridge-config.json）
 * ------------------------------------------------------------------ */

/** `bridge-config.json` 中「兼容末尾 assistant 预填」的字段名。 */
export const COMPAT_ASSISTANT_PREFILL_KEY = 'compatAssistantPrefill';

/**
 * 从 `<pluginDataDir>/bridge-config.json` 解析 `compatAssistantPrefill`。
 *
 * 语义（严格 fail-safe）：
 * - 只有**显式布尔 `true`** 才开启；
 * - 缺失 / 非布尔 / 文件损坏 / 目录缺失一律返回 `false`（默认关闭 = 100% 旧行为）。
 */
export function resolveCompatAssistantPrefill(pluginDataDir: string): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return false;
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return config?.[COMPAT_ASSISTANT_PREFILL_KEY] === true;
}

/**
 * 原子持久化 `compatAssistantPrefill` 到 `<pluginDataDir>/bridge-config.json`。
 *
 * 硬约束：
 * 1. **保留文件内既有全部字段**（engineMode / remoteStUrl / acpAppDataDir /
 *    bridgeSecret 等），只覆盖 `compatAssistantPrefill`；
 * 2. Windows 安全原子写：唯一 `.tmp`（含 pid + 时间 + 随机数）→ `renameSync`，
 *    目标被短暂占用时回退 `copyFileSync` 覆盖，`.tmp` 恒在 `finally` 清理；
 * 3. 任何异常只返回 `false`，绝不抛出、绝不产生半截 JSON。
 *
 * @returns 是否确实写盘成功。
 */
export function persistCompatAssistantPrefill(
  pluginDataDir: string,
  enabled: boolean,
): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return false;
  const target = path.join(dir, BRIDGE_CONFIG_FILE_NAME);
  const tempPath =
    target +
    '.' +
    String(process.pid) +
    '.' +
    String(Date.now()) +
    '.' +
    crypto.randomBytes(6).toString('hex') +
    '.tmp';
  const existing = readJsonObject(target) ?? {};
  const payload = { ...existing, [COMPAT_ASSISTANT_PREFILL_KEY]: enabled === true };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    try {
      fs.renameSync(tempPath, target);
    } catch {
      // Windows 上目标可能被短暂占用：退化为覆盖复制，绝不先删目标。
      fs.copyFileSync(tempPath, target);
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 临时文件清理失败绝不影响主链路。
    }
  }
}

/* ------------------------------------------------------------------ *
 * Batch 2：会话保鲜策略 / 长对话保活偏好（bridge-config.json）
 * ------------------------------------------------------------------ */

/** `bridge-config.json` 中「ACP 会话保鲜策略」的字段名。 */
export const ACP_SESSION_POLICY_KEY = 'acpSessionPolicy';
/** `bridge-config.json` 中「长对话预设保活」的字段名。 */
export const ACP_KEEP_ALIVE_KEY = 'acpKeepAlive';
/** 会话保鲜策略白名单（顺序即 UI 展示顺序）。 */
export const ACP_SESSION_POLICIES: readonly AcpSessionPolicy[] = Object.freeze([
  'sticky',
  'auto_clean',
  'stateless',
]);
/** 长对话保活模式白名单。 */
export const ACP_KEEP_ALIVE_MODES: readonly AcpKeepAliveMode[] = Object.freeze([
  'off',
  'custom',
  'full_preset',
]);
/** 保活刷新间隔的合法范围（轮）。 */
export const ACP_KEEP_ALIVE_INTERVAL_MIN = 1;
export const ACP_KEEP_ALIVE_INTERVAL_MAX = 50;
/** 保活自定义文本的最大字符数。 */
export const ACP_KEEP_ALIVE_TEXT_MAX_LENGTH = 12_000;
/** 缺省保活刷新间隔（轮）。 */
export const ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS = 5;

/** 缺省保活配置（关闭，0 字节）。 */
export function defaultAcpKeepAliveConfig(): AcpKeepAliveConfig {
  return {
    mode: 'off',
    intervalTurns: ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS,
    customText: '',
  };
}

/**
 * 严格归一化会话保鲜策略（白名单外一律返回空串，由调用方 fail-safe 回落）。
 *
 * @param raw 任意来源的原始值（磁盘 / 请求体）。
 */
export function normalizeAcpSessionPolicy(raw: unknown): AcpSessionPolicy | '' {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().toLowerCase();
  return (ACP_SESSION_POLICIES as readonly string[]).includes(value)
    ? (value as AcpSessionPolicy)
    : '';
}

/** 严格归一化保活模式（白名单外返回空串）。 */
export function normalizeAcpKeepAliveMode(raw: unknown): AcpKeepAliveMode | '' {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().toLowerCase();
  return (ACP_KEEP_ALIVE_MODES as readonly string[]).includes(value)
    ? (value as AcpKeepAliveMode)
    : '';
}

/** 把刷新间隔夹取到 `[1, 50]` 的整数（非法值回落默认 5）。 */
export function clampAcpKeepAliveIntervalTurns(raw: unknown): number {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS;
  }
  return Math.min(
    ACP_KEEP_ALIVE_INTERVAL_MAX,
    Math.max(ACP_KEEP_ALIVE_INTERVAL_MIN, Math.trunc(numeric)),
  );
}

/** 防御式归一化保活配置（缺失 / 非法字段各自回落默认值）。 */
export function normalizeAcpKeepAliveConfig(raw: unknown): AcpKeepAliveConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaultAcpKeepAliveConfig();
  }
  const source = raw as Record<string, unknown>;
  const mode = normalizeAcpKeepAliveMode(source.mode);
  const customText =
    typeof source.customText === 'string'
      ? source.customText.slice(0, ACP_KEEP_ALIVE_TEXT_MAX_LENGTH)
      : '';
  return {
    mode: mode || 'off',
    intervalTurns: clampAcpKeepAliveIntervalTurns(source.intervalTurns),
    customText,
  };
}

/** 从 `<pluginDataDir>/bridge-config.json` 解析会话保鲜策略（缺省 `sticky`）。 */
export function resolveAcpSessionPolicy(pluginDataDir: string): AcpSessionPolicy {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return 'sticky';
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return normalizeAcpSessionPolicy(config?.[ACP_SESSION_POLICY_KEY]) || 'sticky';
}

/** 从 `<pluginDataDir>/bridge-config.json` 解析保活配置（缺省关闭）。 */
export function resolveAcpKeepAliveConfig(pluginDataDir: string): AcpKeepAliveConfig {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return defaultAcpKeepAliveConfig();
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return normalizeAcpKeepAliveConfig(config?.[ACP_KEEP_ALIVE_KEY]);
}

/** `POST /ui/acp/preferences` 的单次 Patch 载荷（三者任意子集）。 */
export interface AcpPreferencesPatch {
  compatAssistantPrefill?: boolean;
  acpSessionPolicy?: AcpSessionPolicy;
  acpKeepAlive?: AcpKeepAliveConfig;
}

/** Patch 校验结果。 */
export type AcpPreferencesValidation =
  | { ok: true; patch: AcpPreferencesPatch }
  | { ok: false; message: string };

/**
 * 严格校验 `POST /ui/acp/preferences` 的 Patch 载荷（纯函数，零副作用）。
 *
 * 语义（100% 向后兼容旧的「只传 compatAssistantPrefill」请求）：
 * 1. 三者**至少**传 1 个，全空 → 校验失败（路由层回 400 `invalid_preference`）；
 * 2. `compatAssistantPrefill` 必须是布尔；
 * 3. `acpSessionPolicy` 必须命中白名单；
 * 4. `acpKeepAlive` 必须是对象：`mode` 命中白名单、`intervalTurns` 为有限数值
 *    （随后夹取 `1..50`）、`customText` 为字符串（随后截断至 12000 字符）。
 */
export function validateAcpPreferencesPatch(body: unknown): AcpPreferencesValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'preferences payload must be a JSON object.' };
  }
  const source = body as Record<string, unknown>;
  const hasPrefill = Object.prototype.hasOwnProperty.call(
    source,
    COMPAT_ASSISTANT_PREFILL_KEY,
  );
  const hasPolicy = Object.prototype.hasOwnProperty.call(source, ACP_SESSION_POLICY_KEY);
  const hasKeepAlive = Object.prototype.hasOwnProperty.call(source, ACP_KEEP_ALIVE_KEY);
  if (!hasPrefill && !hasPolicy && !hasKeepAlive) {
    return {
      ok: false,
      message:
        'at least one of compatAssistantPrefill / acpSessionPolicy / acpKeepAlive is required.',
    };
  }
  const patch: AcpPreferencesPatch = {};
  if (hasPrefill) {
    const raw = source[COMPAT_ASSISTANT_PREFILL_KEY];
    if (typeof raw !== 'boolean') {
      return { ok: false, message: 'compatAssistantPrefill must be a boolean.' };
    }
    patch.compatAssistantPrefill = raw;
  }
  if (hasPolicy) {
    const raw = source[ACP_SESSION_POLICY_KEY];
    const policy = normalizeAcpSessionPolicy(raw);
    if (!policy) {
      return {
        ok: false,
        message:
          'acpSessionPolicy must be one of: ' + ACP_SESSION_POLICIES.join(' / ') + '.',
      };
    }
    patch.acpSessionPolicy = policy;
  }
  if (hasKeepAlive) {
    const raw = source[ACP_KEEP_ALIVE_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, message: 'acpKeepAlive must be a JSON object.' };
    }
    const keepAliveSource = raw as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(keepAliveSource, 'mode')) {
      if (!normalizeAcpKeepAliveMode(keepAliveSource.mode)) {
        return {
          ok: false,
          message:
            'acpKeepAlive.mode must be one of: ' + ACP_KEEP_ALIVE_MODES.join(' / ') + '.',
        };
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(keepAliveSource, 'intervalTurns') &&
      (typeof keepAliveSource.intervalTurns !== 'number' ||
        !Number.isFinite(keepAliveSource.intervalTurns))
    ) {
      return { ok: false, message: 'acpKeepAlive.intervalTurns must be a number.' };
    }
    if (
      Object.prototype.hasOwnProperty.call(keepAliveSource, 'customText') &&
      typeof keepAliveSource.customText !== 'string'
    ) {
      return { ok: false, message: 'acpKeepAlive.customText must be a string.' };
    }
    patch.acpKeepAlive = normalizeAcpKeepAliveConfig(keepAliveSource);
  }
  return { ok: true, patch };
}

/**
 * 原子持久化一次 ACP 偏好 Patch 到 `<pluginDataDir>/bridge-config.json`。
 *
 * 硬约束（与 {@link persistCompatAssistantPrefill} / {@link persistEngineMode} 同构）：
 * 1. **保留文件内既有全部字段**（engineMode / bridgeSecret / acpPaused / ...）；
 * 2. Windows 安全原子写：唯一 `.tmp`（含 pid + 时间 + 随机数）→ `renameSync`，
 *    目标被短暂占用时回退 `copyFileSync` 覆盖，`.tmp` 恒在 `finally` 清理；
 * 3. 任何异常只返回 `false`，绝不抛出、绝不产生半截 JSON。
 *
 * @returns 是否确实写盘成功。
 */
export function persistAcpPreferences(
  pluginDataDir: string,
  patch: AcpPreferencesPatch,
): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir || !patch || typeof patch !== 'object') return false;
  const target = path.join(dir, BRIDGE_CONFIG_FILE_NAME);
  const tempPath =
    target +
    '.' +
    String(process.pid) +
    '.' +
    String(Date.now()) +
    '.' +
    crypto.randomBytes(6).toString('hex') +
    '.tmp';
  const existing = readJsonObject(target) ?? {};
  const payload: Record<string, unknown> = { ...existing };
  if (typeof patch.compatAssistantPrefill === 'boolean') {
    payload[COMPAT_ASSISTANT_PREFILL_KEY] = patch.compatAssistantPrefill;
  }
  if (patch.acpSessionPolicy) {
    payload[ACP_SESSION_POLICY_KEY] =
      normalizeAcpSessionPolicy(patch.acpSessionPolicy) || 'sticky';
  }
  if (patch.acpKeepAlive) {
    payload[ACP_KEEP_ALIVE_KEY] = normalizeAcpKeepAliveConfig(patch.acpKeepAlive);
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    try {
      fs.renameSync(tempPath, target);
    } catch {
      // Windows 上目标可能被短暂占用：退化为覆盖复制，绝不先删目标。
      fs.copyFileSync(tempPath, target);
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 临时文件清理失败绝不影响主链路。
    }
  }
}

/* ------------------------------------------------------------------ *
 * SSE 客户端池（独立于 Safe Mode）
 * ------------------------------------------------------------------ */

/** 本控制器使用的最小请求形状（在 AcpRequestLike 之上补 body）。 */
export interface AcpModeRequestLike extends AcpRequestLike {
  body?: Record<string, any>;
}

/** 本控制器使用的最小响应形状（与 BridgeResponseLike 同构子集）。 */
export interface AcpSseResponseLike extends AcpResponseLike {
  flush?: () => void;
}

interface AcpSseClient {
  id: number;
  res: AcpSseResponseLike;
  keepAlive: ReturnType<typeof setInterval>;
  /** 连续背压次数（res.write() 返回 false 且尚未 drain 时累加）。 */
  backpressure: number;
  /** 解绑 res / req 上全部监听（dropClient 收尾时调用，绝不留悬挂监听）。 */
  detach?: () => void;
}

/** SSE 事件兑现结构（'event:' 名即 type，'data:' 为单行 JSON）。 */
interface AcpSseEvent {
  eventId: number;
  type: string;
  ts: string;
  payload: unknown;
}

/* ------------------------------------------------------------------ *
 * 控制器选项
 * ------------------------------------------------------------------ */

export interface AcpModeControllerOptions {
  /** 插件数据目录（bridge-config.json / acp-sessions.json 所在目录）。 */
  pluginDataDir: string;
  /** 已就绪的 ACP 引擎（单测注入桩；缺省按 manager 新建）。 */
  engine?: AcpChatEngine;
  /** 已就绪的会话管理器（engine 缺省时使用）。 */
  manager?: AcpManagerLike;
  /** 人类意图门禁（缺省新建）。 */
  humanIntentGate?: HumanIntentGate;
  /** Bridge 稳定 UUID 提供者（/ui/config 只暴露 UUID，绝不暴露密钥）。 */
  resolveBridgeSecretId?: () => string;
  /**
   * 对外暴露的 `/v1` 端口提供者（可选）。
   *
   * `index.ts` 注入 {@link resolveEffectiveV1Port}：当「仅回环的 `/v1` 监听器」
   * 处于 listening 状态时，`bridgeV1Url` 必须指向它而不是 ST 自身端口
   * （#10：酒馆默认开启 CSRF 时，ST 自身的插件路由会被自家 CSRF 中间件拦 403）。
   * 缺省返回 `0`（= 沿用调用方给的 ST 端口，100% 旧行为）。
   */
  resolveV1Port?: (fallbackPort: number) => number;
  /**
   * 建档能力判定提供者（可选）。
   *
   * ACP 模式不提供 AGY 建档能力，缺省恒为 `false`；调用方可注入真实判定，
   * 但绝不允许控制器凭空谎报。状态载荷始终显式下发该 boolean。
   */
  canCreateConversation?: () => boolean;
  /** 日志出口（缺省静默）。 */
  logger?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** 上游对话链路明确命中登录失效（401 / -32000）时的联动回调（可选）。 */
  onAuthInvalidated?: () => void;
  /**
   * 本地用量账本（可选注入）。
   *
   * 生产由 `index.ts` 统一持有并注入同一实例，保证「安全模式 / ACP 模式」都能
   * 读到同一份持久化账本；缺省时本控制器按 `pluginDataDir` 自建一份。
   */
  usageLedger?: AcpUsageLedger;
  /** 官方额度 CLI 执行器（仅单测注入；缺省走账本自己的真实实现）。 */
  execUsageCli?: AcpUsageLedgerOptions['execUsageCli'];
  /**
   * 兼容末尾 assistant 预填（可选）。
   *
   * 缺省时按 {@link resolveCompatAssistantPrefill} 从 `bridge-config.json`
   * 读取（**缺省 `false`**）；显式传入时以调用方为准（主要供单测注入）。
   */
  compatAssistantPrefill?: boolean;
  /**
   * 会话保鲜策略（可选）。
   *
   * 缺省时按 {@link resolveAcpSessionPolicy} 从 `bridge-config.json` 读取
   * （**缺省 `sticky`**）；显式传入时以调用方为准（主要供单测注入）。
   */
  acpSessionPolicy?: AcpSessionPolicy;
  /**
   * 长对话预设保活配置（可选）。
   *
   * 缺省时按 {@link resolveAcpKeepAliveConfig} 从 `bridge-config.json` 读取
   * （**缺省 `{ mode: 'off', intervalTurns: 5, customText: '' }`**）。
   */
  acpKeepAlive?: AcpKeepAliveConfig;
  /** ACP 数据目录（仅用于只读解析 transcript，可选；主要供单测注入）。 */
  acpAppDataDir?: string;
  /** 内存环形诊断日志（可选注入；缺省自建一份，绝不落盘）。 */
  diagnosticLog?: AcpDiagnosticLog;
}

/* ------------------------------------------------------------------ *
 * 控制器实现
 * ------------------------------------------------------------------ */

/**
 * ACP 独立模式控制器。
 *
 * 一个实例服务全部 chatKey；dispose() 必须清理 SSE 心跳定时器并关闭
 * AcpSessionManager（销毁 'agy acp' 子进程），切换回安全模式时由调用方在
 * 广播 ENGINE_MODE_CHANGED 之后立即调用。
 */
export class AcpModeController {
  readonly engine: AcpChatEngine;
  /**
   * 本地用量账本（与引擎共享同一实例）。
   *
   * 安全模式下同样可读：账本是纯粹的持久化文件 + 按需 CLI 刷新，
   * 绝不依赖任何 ACP 子进程存活。
   */
  readonly usageLedger: AcpUsageLedger;
  /** 内存环形诊断日志（与引擎共享同一实例，供 `/ui/acp/logs` 读取）。 */
  readonly diagnosticLog: AcpDiagnosticLog;
  /** 插件数据目录（`bridge-config.json` 所在目录，偏好持久化使用）。 */
  private readonly pluginDataDir: string;
  /**
   * 兼容末尾 assistant 预填的当前值（与引擎保持同一真相源）。
   *
   * 引擎由外部注入时读引擎的实时值，否则用构造期解析出的值。
   */
  private compatPrefill = false;
  /** 会话保鲜策略的当前值（缺省 `sticky`）。 */
  private sessionPolicy: AcpSessionPolicy = 'sticky';
  /** 长对话预设保活配置的当前值（缺省关闭）。 */
  private keepAlive: AcpKeepAliveConfig = defaultAcpKeepAliveConfig();
  private readonly manager: AcpManagerLike | null;
  private readonly resolveBridgeSecretId: () => string;
  /** 对外暴露的 `/v1` 端口提供者（缺省恒 `0` = 沿用 ST 端口）。 */
  private readonly resolveV1Port: (fallbackPort: number) => number;
  private readonly canCreateConversation: () => boolean;
  private readonly logger: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** 独立 SSE 客户端池（与 Safe Mode 的池物理隔离）。 */
  private readonly clients = new Set<AcpSseClient>();
  private clientSeq = 0;
  private eventSeq = 0;
  private disposed = false;

  constructor(options: AcpModeControllerOptions) {
    if (!options || !options.pluginDataDir) {
      throw new TypeError('AcpModeController 需要合法的 pluginDataDir');
    }
    this.logger = typeof options.logger === 'function' ? options.logger : () => {};
    this.pluginDataDir = String(options.pluginDataDir).trim();
    this.resolveBridgeSecretId =
      typeof options.resolveBridgeSecretId === 'function'
        ? options.resolveBridgeSecretId
        : () => '';
    this.resolveV1Port =
      typeof options.resolveV1Port === 'function' ? options.resolveV1Port : () => 0;
    this.canCreateConversation =
      typeof options.canCreateConversation === 'function'
        ? options.canCreateConversation
        : () => false;
    this.usageLedger =
      options.usageLedger ??
      createAcpUsageLedger({
        dataDir: String(options.pluginDataDir).trim(),
        ...(typeof options.execUsageCli === 'function'
          ? { execUsageCli: options.execUsageCli }
          : {}),
        // 账本日志是单参数字符串：包一层再对齐控制器的四段式日志出口。
        ...(typeof options.logger === 'function'
          ? { logger: (message: string) => options.logger!('warn', String(message ?? '')) }
          : {}),
      });
    this.diagnosticLog = options.diagnosticLog ?? new AcpDiagnosticLog();
    // 兼容预填：显式注入优先，否则从 bridge-config.json 读取（缺省关闭）。
    const compatPrefill =
      typeof options.compatAssistantPrefill === 'boolean'
        ? options.compatAssistantPrefill
        : resolveCompatAssistantPrefill(String(options.pluginDataDir).trim());
    // 会话保鲜策略 / 保活配置：同样「显式注入优先，否则读盘」（缺省 sticky / off）。
    const sessionPolicy =
      normalizeAcpSessionPolicy(options.acpSessionPolicy) ||
      resolveAcpSessionPolicy(String(options.pluginDataDir).trim());
    const keepAlive = options.acpKeepAlive
      ? normalizeAcpKeepAliveConfig(options.acpKeepAlive)
      : resolveAcpKeepAliveConfig(String(options.pluginDataDir).trim());
    const acpAppDataDir =
      typeof options.acpAppDataDir === 'string' ? options.acpAppDataDir.trim() : '';
    const engine =
      options.engine ??
      (options.manager
        ? new AcpChatEngine({
            manager: options.manager,
            gate: options.humanIntentGate,
            // Diff 基线必须跨进程存活：ST 重启后命中同一 `sessionId` 的
            // `session/resume` 直接走增量，绝不再重灌整包静态预设。
            // 外部注入的 engine 自带配置，绝不覆盖。
            dataDir: String(options.pluginDataDir).trim(),
            // #15：显式传入插件数据目录，保证引擎解析 `bridge-config.json` 里的
            // `acpAppDataDir` 时与 `buildAcpPromptsResponse` 用的是同一份目录；
            // 否则未显式配置 acpAppDataDir 时 transcript 恒解析失败、绝对轮号恒为 1。
            pluginDataDir: String(options.pluginDataDir).trim(),
            // 账本统一在这里注入（生产唯一装配点）：引擎负责按回合记账，
            // 控制器负责把账本暴露给 /ui/acp/usage 等只读端点。
            usageLedger: this.usageLedger,
            diagnosticLog: this.diagnosticLog,
            compatAssistantPrefill: compatPrefill,
            acpSessionPolicy: sessionPolicy,
            acpKeepAlive: keepAlive,
            ...(acpAppDataDir ? { acpAppDataDir } : {}),
            ...(typeof options.onAuthInvalidated === 'function'
              ? { onAuthInvalidated: options.onAuthInvalidated }
              : {}),
            // 单轮 USER_INPUT 触发语义分片时立刻广播 ACP_PROMPT_CHUNKED，
            // 让前端弹一次明确 Toast（载荷只含字节数 / 片数，绝不含正文）。
            onPromptChunked: (notice: AcpPromptChunkedNotice) =>
              this.broadcastPromptChunked(notice),
            ...(typeof options.logger === 'function' ? { logger: options.logger } : {}),
          })
        : null);
    if (!engine) {
      throw new TypeError('AcpModeController 需要合法的 engine 或 manager');
    }
    this.engine = engine;
    // 外部注入的 engine 自带配置：以引擎实时值为准，避免控制器与引擎说谎不一致。
    this.compatPrefill =
      typeof options.engine === 'object' && options.engine
        ? typeof options.engine.getCompatAssistantPrefill === 'function'
          ? options.engine.getCompatAssistantPrefill() === true
          : compatPrefill
        : compatPrefill;
    // 会话保鲜策略 / 保活配置同样以引擎实时值为准（外部注入引擎自带配置）。
    this.sessionPolicy =
      typeof options.engine === 'object' && options.engine
        ? normalizeAcpSessionPolicy(options.engine.getSessionPolicy?.()) || sessionPolicy
        : sessionPolicy;
    this.keepAlive =
      typeof options.engine === 'object' && options.engine
        ? normalizeAcpKeepAliveConfig(options.engine.getKeepAliveConfig?.() ?? keepAlive)
        : keepAlive;
    this.manager = options.manager ?? null;
    // 引擎的广播出口指向本控制器自己的 SSE 池（绝不经过安全模式协调器）。
    const bridge: AcpEngineBridge = {
      broadcastAcpStatus: (chatKey) => this.broadcastStatus(chatKey),
      broadcastBackgroundRequestRejected: (payload) =>
        this.broadcastBackgroundRejected(payload),
      broadcastTurnError: (payload) => this.broadcastTurnError(payload),
    };
    try {
      this.engine.attachBridge(bridge);
    } catch {
      // 引擎不接受注入时静默降级（广播缺失绝不影响回合）。
    }
  }

  /** 当前活跃聊天键（透传引擎，供 /ui/status 展示）。 */
  getActiveChatKey(): string {
    try {
      return this.engine.getActiveChatKey();
    } catch {
      return '';
    }
  }

  /** 当前 SSE 客户端数量（诊断 / 单测断言）。 */
  getSseClientCount(): number {
    return this.clients.size;
  }

  /** 控制器是否已 dispose（幂等判定）。 */
  isDisposed(): boolean {
    return this.disposed === true;
  }

  /* ---------------- 用量账本（安全 / ACP 双模式通用） ---------------- */

  /** 当前上下文窗口占用（无 ACP 引擎 / 无数据时恒为 `null`）。 */
  getContextUsage(): AcpContextUsage | null {
    try {
      return this.engine.getContextUsage() ?? null;
    } catch {
      return null;
    }
  }

  /** 当前上下文窗口构成拆分（无数据时恒为 `null`）。 */
  getContextBreakdown(): AcpContextBreakdown | null {
    try {
      return this.engine.getContextBreakdown?.() ?? null;
    } catch {
      return null;
    }
  }

  /** 状态栏「缓存命中率」悬浮卡片的本地账本轻量总览（纯缓存读取）。 */
  getUsageOverview(chatKey?: string, sessionId?: string | null): AcpUsageOverview | null {
    try {
      if (typeof this.usageLedger.getUsageOverview !== 'function') return null;
      const key = normalizeAcpChatKey(chatKey) || this.getActiveChatKey();
      const idx = key.indexOf('::');
      const chatLabel = idx >= 0 ? key.slice(0, idx) : key;
      return this.usageLedger.getUsageOverview({
        sessionId: String(sessionId ?? ''),
        chatLabel,
      });
    } catch {
      return null;
    }
  }

  /**
   * `GET /ui/acp/usage`：本地用量看板。
   *
   * 无论当前是安全模式还是 ACP 模式都能读：账本是持久化文件，安全模式下
   * 只是 `contextUsage` 恒为 `null`。绝不发起任何网络 / 子进程调用。
   */
  getUsageDashboard(periodRaw: unknown): AcpUsageDashboardResponse {
    return this.usageLedger.getDashboard(periodRaw, this.getContextUsage());
  }

  /**
   * `POST /ui/acp/quota/refresh`：按需拉取一次官方额度。
   *
   * 只在用户显式点击时执行**一次**（带缓存与并发去重由账本负责），
   * 绝不注册任何 `setInterval` 轮询。
   */
  async refreshOfficialQuota(
    options?: { bypassCooldown?: boolean },
  ): Promise<AcpQuotaRefreshResponse> {
    const result = await this.usageLedger.refreshOfficialQuota(options);
    if (result.refreshed) {
      this.broadcastStatus();
    }
    return result;
  }

  /**
   * 回收并重连后台 `agy acp --stdio` 子进程（**绝不销毁控制器**）。
   *
   * 用途：官方网页登录换号成功后立即调用，让新账号秒级生效。
   *
   * 语义：
   * 1. 引擎支持 `reconnect()` 时透传（清空加载标记 + 回收子进程 + 清空内存态）；
   * 2. 无论重连成败都广播一次状态，让前端立刻反映「正在重连」；
   * 3. 异常一律吞掉：重连失败绝不影响后续按需懒启动，绝不置控制器为已释放。
   *
   * @returns 是否确实完成了主动重连。
   */
  async reconnectAcp(): Promise<boolean> {
    if (this.disposed) return false;
    const engine = this.engine as AcpChatEngine & { reconnect?: () => Promise<boolean> };
    let reconnected = false;
    if (typeof engine.reconnect === 'function') {
      try {
        reconnected = (await engine.reconnect()) === true;
      } catch (error) {
        this.log('warn', 'ACP 重连失败 code=' + describeControllerErrorCode(error));
      }
    }
    try {
      this.broadcastStatus();
    } catch {
      // 广播异常绝不影响重连结果。
    }
    return reconnected;
  }

  /** `POST /ui/acp/usage/clear`：清空本地账本（幂等，异常一律吞掉）。 */
  clearUsageLedger(): void {
    try {
      this.usageLedger.clear();
    } catch {
      // 清理失败绝不影响端点返回。
    }
    // 清空账本 = 用户要求「全部清零」：运行期提示词检视轨迹同样一并清空
    // （只清 RAM，绝不触碰任何磁盘文件）。
    try {
      this.engine.clearPromptTrace();
    } catch {
      // 同上：清理失败绝不影响端点返回。
    }
    this.broadcastStatus();
  }

  /* ---------------- 提示词检视 / 偏好（ACP 模式） ---------------- */

  /**
   * `GET /ui/acp/prompts`：逐回合提示词检视（ACP 模式）。
   *
   * 纯只读：RAM 轨迹 + `agy acp` 自己的 transcript（只读），绝不写盘、绝不写日志。
   */
  getPrompts(query?: { sessionId?: string; chatKey?: string }): AcpPromptsResponse {
    try {
      return this.engine.handleGetPrompts(query);
    } catch {
      return emptyAcpPromptsResponse({
        engineMode: 'acp',
        sessionId: query?.sessionId ?? null,
        chatKey: query?.chatKey ?? null,
      });
    }
  }

  /** `GET /ui/acp/prompts` 的 HTTP 处理器（ACP 模式）。 */
  handleGetPrompts(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const sessionId = readQueryValue(req, 'sessionId');
    const chatKey = readQueryValue(req, 'chatKey');
    this.writeJson(
      res,
      200,
      this.getPrompts({
        ...(sessionId ? { sessionId } : {}),
        ...(chatKey ? { chatKey } : {}),
      }),
    );
  }

  /** 当前「兼容末尾 assistant 预填」开关。 */
  getCompatAssistantPrefill(): boolean {
    try {
      if (typeof this.engine.getCompatAssistantPrefill === 'function') {
        this.compatPrefill = this.engine.getCompatAssistantPrefill() === true;
      }
    } catch {
      // 读取失败保持上一次已知值。
    }
    return this.compatPrefill === true;
  }

  /**
   * 设置「兼容末尾 assistant 预填」开关（运行期内存态）。
   *
   * 只在本控制器的引擎上生效；持久化由 `persistAcpPreferences` 统一负责，
   * 由 `handleSetPreferences` 在写盘成功后调用本方法。
   *
   * @returns 规范化后的最终开关值。
   */
  setCompatAssistantPrefill(enabled: boolean): boolean {
    try {
      this.compatPrefill = this.engine.setCompatAssistantPrefill(enabled === true) === true;
    } catch {
      this.compatPrefill = enabled === true;
    }
    return this.compatPrefill;
  }

  /** 当前会话保鲜策略（缺省 `sticky`）。 */
  getSessionPolicy(): AcpSessionPolicy {
    try {
      const live = normalizeAcpSessionPolicy(this.engine.getSessionPolicy?.());
      if (live) this.sessionPolicy = live;
    } catch {
      // 读取失败保持上一次已知值。
    }
    return this.sessionPolicy;
  }

  /**
   * 设置会话保鲜策略（运行期内存态）。
   *
   * 只改内存并广播一次状态；持久化由 {@link persistAcpPreferences} 负责。
   */
  setSessionPolicy(policy: AcpSessionPolicy): AcpSessionPolicy {
    const next = normalizeAcpSessionPolicy(policy) || 'sticky';
    try {
      this.sessionPolicy = normalizeAcpSessionPolicy(this.engine.setSessionPolicy?.(next)) || next;
    } catch {
      this.sessionPolicy = next;
    }
    this.broadcastStatus(this.getActiveChatKey());
    return this.sessionPolicy;
  }

  /** 当前长对话预设保活配置（缺省关闭）。 */
  getKeepAliveConfig(): AcpKeepAliveConfig {
    try {
      if (typeof this.engine.getKeepAliveConfig === 'function') {
        this.keepAlive = normalizeAcpKeepAliveConfig(this.engine.getKeepAliveConfig());
      }
    } catch {
      // 读取失败保持上一次已知值。
    }
    return { ...this.keepAlive };
  }

  /**
   * 设置长对话预设保活配置（运行期内存态）。
   *
   * 只改内存并广播一次状态；持久化由 {@link persistAcpPreferences} 负责。
   */
  setKeepAliveConfig(config: AcpKeepAliveConfig): AcpKeepAliveConfig {
    const next = normalizeAcpKeepAliveConfig(config);
    try {
      this.keepAlive = normalizeAcpKeepAliveConfig(
        this.engine.setKeepAliveConfig?.(next) ?? next,
      );
    } catch {
      this.keepAlive = next;
    }
    this.broadcastStatus(this.getActiveChatKey());
    return { ...this.keepAlive };
  }

  /* ---------------- 诊断日志（「Debug 详细诊断日志」开关） ---------------- */

  /**
   * 当前「Debug 详细诊断日志」开关状态（**默认恒为 `false`**）。
   *
   * 纯内存只读，绝不落盘、绝不触发任何子进程或定时任务。
   */
  getDebugLogEnabled(): boolean {
    try {
      return this.diagnosticLog.isDebugEnabled() === true;
    } catch {
      return false;
    }
  }

  /**
   * 切换「Debug 详细诊断日志」开关（`POST /ui/acp/logs/debug`）。
   *
   * 语义：
   * 1. 纯内存切换，**绝不落盘**：进程重启后必然回到关闭；
   * 2. 关闭时所有 `recordDebug` 立即 return，连工厂函数都不执行（真·零开销）；
   * 3. 切换本身由日志器记一条简洁 `info` 留痕，这里不再重复记录；
   * 4. 异常一律吞掉并返回切换前的状态，绝不让端点抛 500。
   *
   * @returns 切换**之后**的真实开关状态。
   */
  setDebugLogEnabled(enabled: boolean): boolean {
    try {
      return this.diagnosticLog.setDebugEnabled(enabled === true) === true;
    } catch {
      return this.getDebugLogEnabled();
    }
  }

  /** 当前待下发的会话保鲜提醒（无提醒时为 `null`）。 */
  getSessionRefreshHint(chatKey?: string): AcpSessionRefreshHint | null {
    try {
      return this.engine.getSessionRefreshHint?.(chatKey) ?? null;
    } catch {
      return null;
    }
  }

  /** 某个 `chatKey` 是否已预约「下一轮立刻保活」（纯内存一次性预约）。 */
  getKeepAlivePendingOnce(chatKey?: string): boolean {
    try {
      return this.engine.getKeepAlivePendingOnce?.(chatKey) === true;
    } catch {
      return false;
    }
  }

  /**
   * 方案 C 缓存保鲜估算（只读，零 IO）。
   *
   * 无账本 / 无数据时同样返回结构化结果（`ttlSource: 'unknown'`），绝不抛错。
   */
  getCacheFreshness(chatKey?: string): AcpCacheFreshnessInfo | null {
    try {
      if (typeof this.engine.getCacheFreshness === 'function') {
        return this.engine.getCacheFreshness(chatKey);
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * `POST /ui/acp/preferences`：更新 ACP 偏好（**Patch 语义**）。
   *
   * 语义（100% 向后兼容旧的「只传 compatAssistantPrefill」请求）：
   * 1. 接受 `compatAssistantPrefill?` / `acpSessionPolicy?` / `acpKeepAlive?`
   *    任意子集；三者全空或类型 / 白名单非法 → HTTP 400 `invalid_preference`；
   * 2. 先原子写盘（保留 `bridge-config.json` 其余全部字段），写盘成功才更新
   *    运行期引擎，保证「磁盘与内存永远一致」；
   * 3. 写盘失败 → HTTP 500 `preferences_persist_failed` 且**不**改运行时；
   * 4. 成功 → 200 回完整当前生效偏好，并广播一次状态。
   */
  handleSetPreferences(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const validated = validateAcpPreferencesPatch(readBody(req));
    if (!validated.ok) {
      this.writeJson(res, 400, {
        ok: false,
        engineMode: 'acp',
        error: {
          message: validated.message,
          type: 'invalid_preference',
        },
      });
      return;
    }
    const patch = validated.patch;
    const persisted = persistAcpPreferences(
      String(this.pluginDataDir ?? '').trim(),
      patch,
    );
    if (!persisted) {
      this.writeJson(res, 500, {
        ok: false,
        engineMode: 'acp',
        error: {
          message: 'failed to persist preferences.',
          type: 'preferences_persist_failed',
        },
      });
      return;
    }
    if (typeof patch.compatAssistantPrefill === 'boolean') {
      this.setCompatAssistantPrefill(patch.compatAssistantPrefill);
    }
    if (patch.acpSessionPolicy) this.setSessionPolicy(patch.acpSessionPolicy);
    if (patch.acpKeepAlive) this.setKeepAliveConfig(patch.acpKeepAlive);
    // 逐字段 setter 已各广播一次；这里只回执完整当前生效偏好。
    this.writeJson(res, 200, {
      ok: true,
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      acpSessionPolicy: this.getSessionPolicy(),
      acpKeepAlive: this.getKeepAliveConfig(),
      engineMode: 'acp',
    });
  }

  /**
   * `POST /ui/acp/keepalive-now`：预约 / 取消「⚡ 立刻保活」。
   *
   * 语义（与引擎 `requestKeepAliveNow` 完全一致，本方法只做 HTTP 映射）：
   * 1. 校验失败（`custom` 模式下 `customText` 为空）→ HTTP 400
   *    `{ ok: false, error: 'keepalive_custom_text_empty', message } `；
   * 2. 成功 → 立刻广播一次状态（`keepAlivePendingOnce` 随即下发），
   *    HTTP 200 回 `{ ok, pending, effectiveKind, chatKey, engineMode: 'acp' }`。
   *
   * 红线：预约是**纯内存**的一次性标记，绝不落盘、绝不后台静默发送任何消息。
   */
  handleKeepAliveNow(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const body = readBody(req);
    const result = this.engine.requestKeepAliveNow({
      ...(typeof body.chatKey === 'string' ? { chatKey: body.chatKey } : {}),
      ...(body.cancel === true ? { cancel: true } : {}),
      ...(body.modeOverride === 'full_preset' || body.modeOverride === 'configured'
        ? { modeOverride: body.modeOverride }
        : {}),
    });
    if (result.ok !== true) {
      this.writeJson(res, result.statusCode, {
        ok: false,
        engineMode: 'acp',
        error: result.error,
        message: result.message,
      });
      return;
    }
    // 预约状态必须立刻下发，前端按钮才有即时反馈（无需等下一轮生成）。
    this.broadcastStatus(result.chatKey);
    this.writeJson(res, 200, {
      ok: true,
      pending: result.pending,
      effectiveKind: result.effectiveKind,
      chatKey: result.chatKey,
      engineMode: 'acp',
    });
  }

  /* ---------------- SSE 通道 ---------------- */

  /**
   * 挂载一个 ACP SSE 客户端：立即推送干净的 HELLO，随后按 25 秒心跳保活。
   *
   * HELLO 载荷严格只含 ACP 字段，绝不混入安全模式的
   * pausedByMismatch / leaderClientId / pendingBind 等状态机字段。
   */
  attachSseClient(req: AcpModeRequestLike, res: AcpSseResponseLike): void {
    if (this.disposed) return;
    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
    } catch {
      return;
    }
    const nextId = this.clientSeq + 1;
    this.clientSeq = nextId;
    const client: AcpSseClient = {
      id: nextId,
      res,
      backpressure: 0,
      keepAlive: setInterval(() => {
        if (res.writableEnded === true || res.destroyed === true) {
          this.dropClient(client);
          return;
        }
        // keep-alive 本身也是「对端是否还在读」的探针：连续背压超限由
        // writeSse 内部统一清理，这里只需保证异常被兜住。
        try {
          this.writeSse(res, ': keep-alive\n\n', client);
        } catch {
          this.dropClient(client);
        }
      }, ACP_MODE_SSE_KEEPALIVE_MS),
    };
    client.keepAlive.unref?.();
    this.clients.add(client);

    // P1-9：客户端半开断连时，向 SSE 响应写帧会触发响应流自身的 'error' 事件；
    // 若无人监听，Node 会把它升级为进程级 uncaughtException 直接打挂宿主。
    // 监听必须**在写第一帧之前**挂好，否则 HELLO 阶段出错仍会漏网。
    // cleanup 本身幂等（dropClient 内部先 delete 再收尾），重复调用绝无副作用。
    const cleanup = (): void => this.dropClient(client);
    const bind = (target: unknown, event: string): void => {
      try {
        (target as { on?: (name: string, listener: () => void) => unknown })?.on?.(
          event,
          cleanup,
        );
      } catch {
        // 测试桩不接受监听时静默降级。
      }
    };
    bind(res, 'error');
    bind(res, 'close');
    bind(req, 'close');
    client.detach = () => {
      for (const [target, event] of [
        [res, 'error'],
        [res, 'close'],
        [req, 'close'],
      ] as const) {
        try {
          (
            target as { removeListener?: (name: string, listener: () => void) => unknown }
          )?.removeListener?.(event, cleanup);
        } catch {
          // 清理失败绝不影响收尾。
        }
      }
    };

    // HELLO 只发给当前客户端，且绝不写入任何安全模式字段。
    try {
      this.writeSse(client.res, this.formatEvent(this.allocateEvent('HELLO', this.buildHelloPayload())), client);
    } catch {
      this.dropClient(client);
      return;
    }
  }

  /** 向 ACP SSE 池广播 STATUS_UPDATE（chatKey 缺省为当前活跃键）。 */
  broadcastStatus(chatKey?: string): void {
    if (this.disposed) return;
    const key = normalizeAcpChatKey(chatKey) || this.getActiveChatKey();
    this.broadcast('STATUS_UPDATE', this.buildStatusPayload(key));
  }

  /** 向 ACP SSE 池广播 BACKGROUND_LLM_REJECTED（复用弹窗协议）。 */
  broadcastBackgroundRejected(payload: AcpBackgroundRejectPayload): void {
    if (this.disposed) return;
    this.broadcast('BACKGROUND_LLM_REJECTED', {
      reason: String(payload?.reason ?? 'background_extension_blocked'),
      statusCode: Number.isFinite(Number(payload?.statusCode))
        ? Math.trunc(Number(payload.statusCode))
        : 403,
      path: String(payload?.path ?? '/v1/chat/completions'),
      cooldownMs: Number.isFinite(Number(payload?.cooldownMs))
        ? Math.trunc(Number(payload.cooldownMs))
        : 60_000,
      rejectedCount: Number.isFinite(Number(payload?.rejectedCount))
        ? Math.trunc(Number(payload.rejectedCount))
        : 0,
      message: String(payload?.message ?? ''),
    });
  }

  /** 向 ACP SSE 池广播 ACP_TURN_ERROR（含具体脱敏错误码与解释，供前端及时提示）。 */
  broadcastTurnError(payload: AcpTurnErrorPayload): void {
    if (this.disposed) return;
    this.broadcast('ACP_TURN_ERROR', {
      ts: Number.isFinite(Number(payload?.ts)) ? Math.trunc(Number(payload.ts)) : Date.now(),
      errorCode: String(payload?.errorCode ?? 'UNKNOWN').slice(0, 80),
      message: String(payload?.message ?? '').slice(0, 240),
      explanation: String(payload?.explanation ?? '').slice(0, 400),
      httpStatus: Number.isFinite(Number(payload?.httpStatus))
        ? Math.trunc(Number(payload.httpStatus))
        : 502,
      ...(payload?.modelId ? { modelId: String(payload.modelId).slice(0, 128) } : {}),
    });
  }

  /**
   * 向 ACP SSE 池广播 `ACP_PROMPT_CHUNKED`（本轮输入已被语义分片）。
   *
   * 载荷只含字节数 / 片数 / 模式与中性中文提示，**绝不含任何提示词正文**；
   * 前端据此弹一次明确 Toast，避免用户以为插件把长输入悄悄丢了。
   */
  broadcastPromptChunked(notice: AcpPromptChunkedNotice): void {
    if (this.disposed) return;
    this.broadcast('ACP_PROMPT_CHUNKED', {
      totalBytes: Number.isFinite(Number(notice?.totalBytes))
        ? Math.max(0, Math.trunc(Number(notice.totalBytes)))
        : 0,
      totalKb: Number.isFinite(Number(notice?.totalKb))
        ? Math.max(0, Math.trunc(Number(notice.totalKb)))
        : 0,
      chunkCount: Number.isFinite(Number(notice?.chunkCount))
        ? Math.max(0, Math.trunc(Number(notice.chunkCount)))
        : 0,
      mode: String(notice?.mode ?? 'unknown').slice(0, 32),
      message: String(notice?.message ?? '').slice(0, 400),
      ts: Number.isFinite(Number(notice?.ts)) ? Math.trunc(Number(notice.ts)) : Date.now(),
    });
  }

  /**
   * 向 ACP SSE 池广播 ENGINE_MODE_CHANGED。
   *
   * 载荷与安全模式侧逐字一致：{ engineMode, previousMode }。
   */
  broadcastEngineModeChanged(
    nextMode: BridgeEngineMode,
    previousMode: BridgeEngineMode,
  ): void {
    this.broadcast(ENGINE_MODE_CHANGED_EVENT, {
      engineMode: nextMode,
      previousMode,
    });
  }

  /* ---------------- HTTP 处理 ---------------- */

  /** GET /ui/config：干净的 ACP 配置（零安全模式字段）。 */
  handleUiConfig(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
    localPort?: number,
  ): void {
    void req;
    const snapshot = this.safeSnapshot(this.getActiveChatKey());
    const stPort =
      Number.isInteger(localPort) && Number(localPort) > 0 ? Number(localPort) : 0;
    // #10：环回 `/v1` 监听器就绪时必须指向它（ST 自身路由会被 ST 的 CSRF 拦截）。
    const resolvedV1Port = this.resolveV1Port(stPort);
    const port = resolvedV1Port > 0 ? resolvedV1Port : stPort;
    let bridgeSecretId = '';
    try {
      bridgeSecretId = String(this.resolveBridgeSecretId() ?? '').trim();
    } catch {
      bridgeSecretId = '';
    }
    this.writeJson(res, 200, {
      ok: true,
      engineMode: 'acp',
      enabled: true,
      conversationEnabled: true,
      bridgeV1Url: 'http://127.0.0.1:' + String(port) + BRIDGE_V1_PATH,
      bridgeModel: ACP_BRIDGE_MODEL,
      bridgeSecretId,
      sseUrl: '/api/plugins/' + PLUGIN_ID + '/events',
      acpConnected: snapshot.acpConnected,
      acpSessionId: snapshot.acpSessionId,
      // 与 acpSessionId 严格同源：无会话时同为 null，绝不下发空串。
      activeConversationId: snapshot.acpSessionId,
      selectedModel: snapshot.selectedModel,
      lastUsage: snapshot.lastUsage,
      // 与 /ui/status 同源：无数据时为 null，前端不显示百分比胶囊。
      contextUsage: snapshot.contextUsage,
      contextBreakdown: this.getContextBreakdown(),
      usageOverview: this.getUsageOverview(this.getActiveChatKey(), snapshot.acpSessionId),
      officialQuota: this.usageLedger.getQuotaSnapshot(),
      busy: snapshot.busy,
      activeChatKey: this.getActiveChatKey(),
      // 兼容预填总开关：前端据此回显设置项，无需额外请求。
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      ...this.buildBatch2Fields(this.getActiveChatKey()),
    });
  }

  /** GET /ui/status + GET /status：ACP 状态载荷（与 STATUS_UPDATE 同一构造器）。 */
  handleStatus(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const chatKey =
      readQueryValue(req, 'chatKey') ||
      readQueryValue(req, 'conversationId') ||
      '';
    this.writeJson(res, 200, this.buildStatusPayload(chatKey));
  }

  /** GET /ui/models：优先 ACP 真实列表，为空时如实不可用（绝不触达安全模式）。 */
  async handleListModels(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
    fallback?: () => Promise<AcpFallbackModels | null>,
  ): Promise<void> {
    const refresh = readQueryValue(req, 'refresh');
    const payload = await this.engine.listModels({
      refresh: refresh === '1' || refresh === 'true',
      ...(typeof fallback === 'function' ? { fallback } : {}),
    });
    this.writeJson(res, 200, {
      ok: payload.ok,
      available: payload.available,
      models: payload.models,
      selectedModel: payload.selectedModel,
      staleSelectedModel: payload.staleSelectedModel,
      fetchedAt: payload.fetchedAt,
      ...(payload.error ? { error: payload.error } : {}),
      engineMode: 'acp',
    });
  }

  /** POST /ui/model：写入 ACP 全局模型并广播状态。 */
  handleSetModel(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const result = this.engine.handleSetModel(readBody(req));
    this.broadcastStatus(this.getActiveChatKey());
    this.writeJson(res, 200, result);
  }

  /** POST /ui/fresh-session 与 POST /fresh-session：换新档（resetSession）。 */
  async handleFreshSession(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
  ): Promise<void> {
    const result = await this.engine.handleFreshSession(readBody(req));
    this.writeJson(res, result.ok ? 200 : 400, result);
  }

  /** POST /ui/active-chat：同步当前活跃酒馆聊天键。 */
  handleActiveChat(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const body = readBody(req);
    const chatKey = normalizeAcpChatKey(
      body.chatKey ?? buildChatKeySafe(body.characterName, body.chatId),
    );
    const active = this.engine.setActiveChatKey(chatKey);
    this.broadcastStatus(active);
    this.writeJson(res, 200, { ok: true, engineMode: 'acp', chatKey: active });
  }

  /**
   * POST /ui/sync：强制下一轮全量重同步（ACP 侧只同步活跃聊天键并广播状态）。
   *
   * ACP 模式不维护安全模式的层栈锚点，因此只做「活跃键跟随」这一必要动作。
   */
  handleUiSync(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const body = readBody(req);
    const nextKey = normalizeAcpChatKey(
      body.chatKey ?? body.chatId ?? body.characterName,
    );
    const active = nextKey ? this.engine.setActiveChatKey(nextKey) : this.getActiveChatKey();
    this.broadcastStatus(active);
    this.writeJson(res, 200, { ok: true, engineMode: 'acp', chatKey: active });
  }

  /** POST /ui/human-intent：签发人类意图票据（ACP 唯一放行凭证）。 */
  handleHumanIntent(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const result: HumanIntentIssueResult = this.engine.handleHumanIntent(
      readBody(req) as HumanIntentPayload,
    );
    this.writeJson(res, 200, result);
  }

  /**
   * POST /v1/chat/completions：完整正向真流式。
   *
   * 引擎内部完成「人类意图门禁 → Diff 装配 → ACP 真流式 → 基线提交」全流程，
   * 并自行写出 HTTP 403 / SSE / JSON 响应；本方法只做转发并吞掉一切异常。
   */
  async handleChatCompletions(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
  ): Promise<void> {
    try {
      await this.engine.handleChatCompletions(readBody(req), res, req);
    } catch {
      try {
        if (res.writableEnded !== true && res.destroyed !== true) {
          this.writeJson(res, 502, {
            error: { message: 'acp_prompt_failed', type: 'acp_prompt_failed' },
          });
        }
      } catch {
        // 连接已断开：静默收口。
      }
    }
  }

  /* ---------------- 载荷构造 ---------------- */

  /** 干净的 ACP HELLO 载荷（绝不含任何安全模式字段）。 */
  buildHelloPayload(): Record<string, unknown> {
    const snapshot = this.safeSnapshot('');
    return {
      engineMode: 'acp',
      enabled: true,
      acpConnected: snapshot.acpConnected,
      acpSessionId: snapshot.acpSessionId,
      activeConversationId: snapshot.acpSessionId,
      selectedModel: snapshot.selectedModel,
      lastUsage: snapshot.lastUsage,
      // HELLO 必须首屏就带上上下文占用、账本总览与缓存额度，刷新页面立刻可见。
      contextUsage: snapshot.contextUsage,
      contextBreakdown: this.getContextBreakdown(),
      usageOverview: this.getUsageOverview(this.getActiveChatKey(), snapshot.acpSessionId),
      officialQuota: this.usageLedger.getQuotaSnapshot(),
      busy: snapshot.busy,
      activeChatKey: this.getActiveChatKey(),
      // 兼容预填总开关：HELLO 首屏即可回显设置项。
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      ...this.buildBatch2Fields(this.getActiveChatKey()),
    };
  }

  /** 干净的 ACP 状态载荷（/ui/status 与 STATUS_UPDATE 共用）。 */
  buildStatusPayload(chatKeyHint?: string): AcpStatusPayload & Record<string, unknown> {
    let capability = false;
    try {
      capability = this.canCreateConversation() === true;
    } catch {
      capability = false;
    }
    const fields = this.engine.buildStatusFields(chatKeyHint, capability);
    return {
      ok: true,
      ...fields,
      // 兼容预填总开关（与 /ui/config 同一真相源）。
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      // 上下文窗口占用：无数据时恒为 null（前端据此隐藏百分比胶囊）。
      contextUsage: this.getContextUsage(),
      // 与 acpSessionId 严格同源：无会话时同为 null，绝不自相矛盾。
      activeConversationId:
        (fields.acpSessionId as string | null | undefined) ?? null,
      engineMode: 'acp',
      enabled: true,
      conversationEnabled: true,
      ...this.buildBatch2Fields(chatKeyHint),
    } as AcpStatusPayload & Record<string, unknown>;
  }

  /**
   * Batch 2 统一状态字段（HELLO / STATUS_UPDATE / /ui/config / /ui/status 共用）。
   *
   * 全部为只读透传，绝不触发任何 IO、子进程或定时器。
   */
  private buildBatch2Fields(chatKey?: string): {
    acpSessionPolicy: AcpSessionPolicy;
    sessionRefreshHint: AcpSessionRefreshHint | null;
    acpKeepAlive: AcpKeepAliveConfig;
    cacheFreshness: AcpCacheFreshnessInfo | null;
    keepAlivePendingOnce: boolean;
  } {
    return {
      acpSessionPolicy: this.getSessionPolicy(),
      sessionRefreshHint: this.getSessionRefreshHint(chatKey),
      acpKeepAlive: this.getKeepAliveConfig(),
      cacheFreshness: this.getCacheFreshness(chatKey),
      keepAlivePendingOnce: this.getKeepAlivePendingOnce(chatKey),
    };
  }

  /* ---------------- 生命周期 ---------------- */

  /**
   * 销毁控制器：先清理全部 SSE 心跳定时器，再关闭 AcpSessionManager
   * （'agy acp' 子进程与 ACP SSE 连接随之终止）。
   *
   * 幂等：重复调用绝不做第二次清理；清理异常一律吞掉。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const client of [...this.clients]) {
      try {
        clearInterval(client.keepAlive);
      } catch {
        // 忽略。
      }
      try {
        if (client.res.writableEnded !== true) client.res.end();
      } catch {
        // 忽略。
      }
      this.clients.delete(client);
    }
    const manager = this.manager as unknown as
      | { dispose?: () => Promise<void> | void }
      | null;
    if (manager && typeof manager.dispose === 'function') {
      try {
        await manager.dispose();
      } catch {
        this.log('warn', 'acp manager dispose failed');
      }
    }
    this.log('info', 'acp mode controller disposed');
  }

  /* ---------------- 内部实现 ---------------- */

  private safeSnapshot(chatKey: string): {
    acpConnected: boolean;
    acpSessionId: string | null;
    selectedModel: string;
    lastUsage: AcpStatusPayload['lastUsage'];
    contextUsage: AcpContextUsage | null;
    busy: boolean;
  } {
    try {
      const raw = this.engine.getStatusSnapshot(chatKey);
      return {
        acpConnected: raw.acpConnected === true,
        acpSessionId: raw.acpSessionId ?? null,
        selectedModel: String(raw.selectedModel ?? ''),
        lastUsage: raw.lastUsage ?? null,
        contextUsage: this.getContextUsage(),
        busy: raw.busy === true,
      };
    } catch {
      return {
        acpConnected: false,
        acpSessionId: null,
        selectedModel: '',
        lastUsage: null,
        contextUsage: null,
        busy: false,
      };
    }
  }

  private allocateEvent(type: string, payload: unknown): AcpSseEvent {
    this.eventSeq += 1;
    return { eventId: this.eventSeq, type, ts: new Date().toISOString(), payload };
  }

  private formatEvent(event: AcpSseEvent): string {
    return (
      'id: ' +
      String(event.eventId) +
      '\nevent: ' +
      event.type +
      '\ndata: ' +
      JSON.stringify(event) +
      '\n\n'
    );
  }

  private broadcast(type: string, payload: unknown): void {
    if (this.disposed || this.clients.size === 0) return;
    const frame = this.formatEvent(this.allocateEvent(type, payload));
    for (const client of [...this.clients]) {
      try {
        this.writeSse(client.res, frame, client);
      } catch {
        this.dropClient(client);
      }
    }
  }

  /**
   * 写一帧 SSE，并做**背压保护**（P2-13）。
   *
   * 语义：
   * 1. 响应已结束 / 已销毁 → 立即返回，绝不向死连接写帧；
   * 2. 'res.write()' 返回 'false' 表示内核发送缓冲已满（客户端读得很慢或
   *    半开断连）：累加背压计数，连续超过 'ACP_SSE_MAX_BACKPRESSURE' 次即
   *    主动清理该客户端，绝不把事件堆在内存里无限膨胀；
   * 3. 'drain' 事件到来即归零，正常慢客户端绝不被误杀。
   */
  private writeSse(res: AcpSseResponseLike, chunk: string, client?: AcpSseClient): void {
    if (res.writableEnded === true || res.destroyed === true) {
      if (client) this.dropClient(client);
      return;
    }
    const accepted = res.write(chunk);
    try {
      res.flush?.();
    } catch {
      // 连接已结束：忽略。
    }
    if (!client) return;
    if (accepted === false) {
      client.backpressure += 1;
      if (client.backpressure >= ACP_SSE_MAX_BACKPRESSURE) {
        this.dropClient(client);
        return;
      }
      try {
        (
          res as { once?: (event: string, listener: () => void) => unknown }
        )?.once?.('drain', () => {
          client.backpressure = 0;
        });
      } catch {
        // 测试桩不支持 once 时忽略：背压计数会在 keepAlive 恢复后自然归零。
      }
      return;
    }
    client.backpressure = 0;
  }

  private dropClient(client: AcpSseClient): void {
    if (!this.clients.delete(client)) return;
    try {
      clearInterval(client.keepAlive);
    } catch {
      // 忽略。
    }
    try {
      client.detach?.();
    } catch {
      // 解绑失败绝不影响收尾。
    }
    client.backpressure = 0;
  }

  private writeJson(res: AcpResponseLike, statusCode: number, payload: unknown): void {
    try {
      if (res.writableEnded === true || res.destroyed === true) return;
      const statusFn = res.status;
      const jsonFn = res.json;
      if (typeof statusFn === 'function' && typeof jsonFn === 'function') {
        const withStatus = statusFn.call(res, statusCode) ?? res;
        jsonFn.call(withStatus, payload);
        return;
      }
      res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      res.write(JSON.stringify(payload));
      res.end();
    } catch {
      // 连接已断开：静默跳过。
    }
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    try {
      this.logger(level, message);
    } catch {
      // 日志出口异常绝不影响协议流程。
    }
  }
}

/* ------------------------------------------------------------------ *
 * 内部工具
 * ------------------------------------------------------------------ */

/** 仅保留可脱敏的错误码 / 名称，绝不回显错误正文（控制器内部日志专用）。 */
function describeControllerErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) return code.slice(0, 64);
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name ? name.slice(0, 64) : 'UNKNOWN';
}

/** 读取请求体（非对象一律返回空对象，绝不抛错）。 */
function readBody(req: AcpModeRequestLike): Record<string, any> {
  const body = req?.body;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, any>)
    : {};
}

/** 读取可选 query 参数（URL 不可解析时返回空串）。 */
function readQueryValue(req: AcpRequestLike, name: string): string {
  try {
    const url = new URL(String(req.url ?? ''), 'http://127.0.0.1');
    return (url.searchParams.get(name) ?? '').trim();
  } catch {
    return '';
  }
}

/** 由角色名 + 聊天 ID 构造酒馆聊天键（全空时返回空串）。 */
function buildChatKeySafe(characterName: unknown, chatId: unknown): string {
  const name = String(characterName ?? '').trim();
  const id = String(chatId ?? '').trim();
  if (name && id) return name + '::' + id;
  return name || id;
}

/* ------------------------------------------------------------------ *
 * 会话管理器装配（懒创建 ACP 控制器时使用）
 * ------------------------------------------------------------------ */

/** bridge-config.json 中的 ACP 子进程配置片段（全部字段可选）。 */
export interface AcpRuntimeConfig {
  acpAppDataDir?: string;
  acpCommand?: string;
  acpArgs?: string[];
}

/** 读取 bridge-config.json 的 ACP 片段（缺失一律返回空对象，绝不抛错）。 */
export function readAcpRuntimeConfig(pluginDataDir: string): AcpRuntimeConfig {
  const config = readJsonObject(
    path.join(String(pluginDataDir ?? '').trim(), BRIDGE_CONFIG_FILE_NAME),
  );
  if (!config) return {};
  const result: AcpRuntimeConfig = {};
  const appDataDir = String(config.acpAppDataDir ?? '').trim();
  if (appDataDir) result.acpAppDataDir = appDataDir;
  const command = String(config.acpCommand ?? '').trim();
  if (command) result.acpCommand = command;
  if (Array.isArray(config.acpArgs)) {
    const args = config.acpArgs
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0);
    if (args.length > 0) result.acpArgs = args;
  }
  return result;
}

/**
 * 懒创建独立的 ACP 模式控制器（生产唯一入口）。
 *
 * 模型继承：
 * - <pluginDataDir>/acp-sessions.json 尚不存在时，自动从
 *   <pluginDataDir>/bridge-state.json 的 selectedModel 继承用户原有已选模型，
 *   让 safe → acp 切换后模型选择器绝不回弹；
 * - acp-sessions.json 已存在时一律以该文件为权威（绝不覆盖用户已有选择）。
 */
export function createAcpModeController(
  pluginDataDir: string,
  options: {
    logger?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
    manager?: AcpSessionManager | AcpManagerLike;
    engine?: AcpChatEngine;
    humanIntentGate?: HumanIntentGate;
    resolveBridgeSecretId?: () => string;
    /** 对外暴露的 `/v1` 端口提供者（生产注入 resolveEffectiveV1Port）。 */
    resolveV1Port?: (fallbackPort: number) => number;
    canCreateConversation?: () => boolean;
    /** 复用外部持有的账本实例（生产由 index.ts 注入同一份）。 */
    usageLedger?: AcpUsageLedger;
    /** 复用外部持有的内存诊断日志实例（生产由 index.ts 注入同一份）。 */
    diagnosticLog?: AcpDiagnosticLog;
    /** 官方额度 CLI 执行器（仅单测注入）。 */
    execUsageCli?: AcpUsageLedgerOptions['execUsageCli'];
    /** 兼容末尾 assistant 预填（缺省从 bridge-config.json 读取）。 */
    compatAssistantPrefill?: boolean;
    /** 会话保鲜策略（缺省从 bridge-config.json 读取，再缺省 `sticky`）。 */
    acpSessionPolicy?: AcpSessionPolicy;
    /** 长对话预设保活配置（缺省从 bridge-config.json 读取，再缺省关闭）。 */
    acpKeepAlive?: AcpKeepAliveConfig;
    /** ACP 数据目录（仅只读解析 transcript，可选）。 */
    acpAppDataDir?: string;
    /** 上游对话链路明确命中登录失效（401 / -32000）时的联动回调（可选）。 */
    onAuthInvalidated?: () => void;
  } = {},
): AcpModeController {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) throw new TypeError('createAcpModeController 需要合法的 pluginDataDir');
  const acpConfig = readAcpRuntimeConfig(dir);
  // `AcpSessionManager` 只读 `clientOptions.{appDataDir, command, args}`：
  // 绝不能把三项平铺在顶层（那样参数会被静默丢弃，子进程仍走默认命令）。
  const acpClientOptions: Record<string, unknown> = {};
  if (acpConfig.acpAppDataDir) acpClientOptions.appDataDir = acpConfig.acpAppDataDir;
  if (acpConfig.acpCommand) acpClientOptions.command = acpConfig.acpCommand;
  if (acpConfig.acpArgs) acpClientOptions.args = acpConfig.acpArgs;
  const manager: AcpSessionManager | AcpManagerLike =
    options.manager ??
    new AcpSessionManager({
      dataDir: dir,
      ...(Object.keys(acpClientOptions).length > 0
        ? { clientOptions: acpClientOptions }
        : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
  if (!options.engine && !fs.existsSync(path.join(dir, ACP_SESSIONS_FILE_NAME))) {
    // 仅当 ACP 侧从无持久化记录时才继承安全模式的已选模型。
    const prevState = readJsonObject(path.join(dir, BRIDGE_STATE_FILE_NAME));
    const inherited =
      typeof prevState?.selectedModel === 'string'
        ? String(prevState.selectedModel).trim()
        : '';
    const setter = (manager as unknown as { setGlobalModel?: (id: string) => string })
      .setGlobalModel;
    if (inherited && typeof setter === 'function') {
      try {
        setter.call(manager, inherited);
      } catch {
        // 模型非法 / 驱动拒绝：静默保持驱动默认值。
      }
    }
  }
  return new AcpModeController({
    pluginDataDir: dir,
    manager,
    ...(options.engine ? { engine: options.engine } : {}),
    ...(options.humanIntentGate ? { humanIntentGate: options.humanIntentGate } : {}),
    ...(options.resolveBridgeSecretId
      ? { resolveBridgeSecretId: options.resolveBridgeSecretId }
      : {}),
    ...(options.resolveV1Port ? { resolveV1Port: options.resolveV1Port } : {}),
    ...(options.canCreateConversation
      ? { canCreateConversation: options.canCreateConversation }
      : {}),
    ...(options.usageLedger ? { usageLedger: options.usageLedger } : {}),
    ...(options.diagnosticLog ? { diagnosticLog: options.diagnosticLog } : {}),
    ...(options.execUsageCli ? { execUsageCli: options.execUsageCli } : {}),
    ...(typeof options.compatAssistantPrefill === 'boolean'
      ? { compatAssistantPrefill: options.compatAssistantPrefill }
      : {}),
    ...(options.acpSessionPolicy ? { acpSessionPolicy: options.acpSessionPolicy } : {}),
    ...(options.acpKeepAlive ? { acpKeepAlive: options.acpKeepAlive } : {}),
    ...(options.acpAppDataDir ? { acpAppDataDir: options.acpAppDataDir } : {}),
    ...(typeof options.onAuthInvalidated === 'function'
      ? { onAuthInvalidated: options.onAuthInvalidated }
      : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

/** 未使用类型占位（保持类型导入与既有实现同构，避免悬空导出）。 */
export type AcpModeStatusPayload = StatusUpdatePayload & AcpStatusPayload;
