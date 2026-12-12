/**
 * ACP 会话管理器：把 `stChatKey` 绑定到 `agy acp` 会话，并负责模型选择与持久化。
 *
 * 核心契约（Phase 0 实测）：
 * - `session/resume` 之后服务端会把活跃模型回退到默认值，因此**每次恢复成功必须
 *   立即 `session/set_model` 还原绑定模型**（坑 1）；
 * - 恢复失败（远端会话已丢失）或无记录时必须新建会话，并让调用方拿到
 *   `recreated: true` 以触发全量首轮 Diff；
 * - 同一 `chatKey` 的提问串行排队，不同 `chatKey` 可并发（多会话隔离）。
 *
 * 依赖纯度：仅 `node:fs` / `node:path` 与本地相对路径。
 * 日志红线：绝不输出密钥、令牌或用户对话正文，只记录 key 短形式与状态。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  AcpProtocolError,
  createDefaultAcpLogger,
  normalizeAcpContextUsage,
  normalizeAcpModelId,
  normalizeAcpSessionId,
  normalizeAcpUsageStats,
  type AcpContextUsage,
  type AcpDriverStatus,
  type AcpEnsureSessionResult,
  type AcpLogLevel,
  type AcpLogger,
  type AcpModelInfo,
  type AcpPromptResult,
  type AcpPromptStreamOptions,
  type AcpSessionManagerOptions,
  type AcpSessionRecord,
  type AcpSessionStatus,
  type AcpSessionStoreData,
  type AcpStreamCallbacks,
  type AcpTransport,
} from './types.js';
import { AcpClient } from './acp-client.js';
import {
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_MANDATORY_TOOLS,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_ON_DEMAND_TOOLS,
  ensureAcpNarrativeWorkspace,
  resolveNarrativeSystemPromptGuardrail,
  type NarrativeToolGuardrailMode,
} from './workspace-guard.js';

const BUILTIN_GUARDRAIL_PREFIXES = [
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_MANDATORY_TOOLS,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_ON_DEMAND_TOOLS,
] as const;

/**
 * 归一化「自定义 systemPrompt 追加」文本。
 *
 * 关键契约：调用方即使把完整拼接结果（内置护栏 + 自定义）原样传进来，
 * 也会被剥掉护栏前缀，保证护栏永远只有一份且恒在最前。
 */
function normalizeCustomSystemPromptAppend(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  if (!value) return '';
  for (const guard of BUILTIN_GUARDRAIL_PREFIXES) {
    if (value === guard) return '';
    if (value.startsWith(guard)) {
      value = value.slice(guard.length).trim();
      break;
    }
  }
  return value;
}

/**
 * 合成下发给 `session/new` 的 `systemPrompt.append`。
 *
 * 硬红线：无论 `customAppend` 传入什么，结果**永远**以内置叙事护栏开头；
 * 自定义内容只能追加在护栏之后，绝不允许覆盖护栏。
 * 未传 `toolGuardrailMode` 或传 `'none'` 时与既有 3 行护栏逐字节一致。
 */
export function composeNarrativeSystemPromptAppend(
  customAppend?: string,
  toolGuardrailMode: NarrativeToolGuardrailMode = 'none',
): string {
  const guard = resolveNarrativeSystemPromptGuardrail(toolGuardrailMode);
  const custom = normalizeCustomSystemPromptAppend(customAppend);
  return custom ? guard + '\n\n' + custom : guard;
}

/**
 * 解析构造期的初始自定义追加文本。
 *
 * 兼容历史字段 `systemPromptAppend`：优先 `customSystemPromptAppend`，
 * 其次把历史字段当作自定义内容处理（护栏仍强制前置）。
 */
function resolveInitialCustomSystemPromptAppend(
  options: { systemPromptAppend?: string; customSystemPromptAppend?: string } | undefined,
): string {
  const custom = normalizeCustomSystemPromptAppend(options?.customSystemPromptAppend);
  if (custom) return custom;
  return normalizeCustomSystemPromptAppend(options?.systemPromptAppend);
}

/** 会话记录文件名（位于 `<dataDir>/acp-sessions.json`）。 */
export const ACP_SESSIONS_FILE_NAME = 'acp-sessions.json';

/** 会话记录文件结构版本号。 */
export const ACP_SESSIONS_STORE_VERSION = 1;

/** 全局默认模型（与官方默认值一致）。 */
export const DEFAULT_ACP_MODEL_ID = 'gemini-4-neon-high';

/** `stChatKey` 的长度上限（防御异常超长键撑爆记录文件）。 */
const CHAT_KEY_MAX_LENGTH = 256;

/** 会话标题长度上限。 */
const SESSION_TITLE_MAX_LENGTH = 120;

/** 归一化 `stChatKey`：去首尾空白，空串 / 超长一律返回空串。 */
export function normalizeAcpChatKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value || value.length > CHAT_KEY_MAX_LENGTH) return '';
  return value;
}

/** 归一化会话标题。 */
function normalizeTitle(raw: unknown, fallback: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return (value || fallback).slice(0, SESSION_TITLE_MAX_LENGTH);
}

/** 归一化磁盘记录：任何字段非法都视为无效记录（返回 null）。 */
function normalizeSessionRecord(raw: unknown): AcpSessionRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sessionId = normalizeAcpSessionId(record.sessionId);
  if (!sessionId) return null;
  const modelId = normalizeAcpModelId(record.modelId);
  const createdAt = Number(record.createdAt);
  const updatedAt = Number(record.updatedAt);
  return {
    sessionId,
    modelId,
    title: normalizeTitle(record.title, sessionId),
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.trunc(createdAt) : Date.now(),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.trunc(updatedAt) : Date.now(),
    lastUsage: normalizeAcpUsageStats(record.lastUsage) ?? null,
    // 向后兼容旧 acp-sessions.json：字段缺失或非法时一律置 null（前端按无数据降级）。
    lastContextUsage: normalizeAcpContextUsage(record.lastContextUsage),
  };
}

/**
 * ACP 会话管理器。
 *
 * 持久化：`<dataDir>/acp-sessions.json`（临时文件 + rename 原子写入）。
 */
export class AcpSessionManager {
  private readonly dataDir: string;
  private readonly sessionsFile: string;
  private readonly workspaceDir: string;
  /** 自定义 systemPrompt 追加（护栏永远由 compose 强制前置，绝不存完整拼接结果）。 */
  private customSystemPromptAppend: string;
  /** 工具提示词护栏放行模式（缺省 `'none'`，仅在对话启用工具提示词时切换为 `'always'` / `'on_demand'`）。 */
  private toolGuardrailMode: NarrativeToolGuardrailMode = 'none';
  private readonly logger: AcpLogger;
  private readonly transport: AcpTransport;

  private readonly sessions = new Map<string, AcpSessionRecord>();
  /** chatKey -> 当前 ACP 进程内已加载的连接代际。 */
  private readonly loadedEpoch = new Map<string, number>();
  /** chatKey -> 串行队列尾。 */
  private readonly queues = new Map<string, Promise<void>>();
  /** chatKey -> 排队中 + 进行中的提问数。 */
  private readonly busy = new Map<string, number>();

  private selectedModel: string;
  private availableModels: AcpModelInfo[] = [];
  private modelsFetchedAt = 0;
  private disposed = false;

  constructor(options: AcpSessionManagerOptions) {
    const dataDir = String(options?.dataDir ?? '').trim();
    if (!dataDir) {
      throw new AcpProtocolError('AcpSessionManager 需要合法的 dataDir', 'ACP_BAD_ARGUMENT');
    }
    this.dataDir = path.resolve(dataDir);
    this.sessionsFile = path.join(this.dataDir, ACP_SESSIONS_FILE_NAME);
    this.logger =
      typeof options?.logger === 'function' ? options.logger : createDefaultAcpLogger();
    this.customSystemPromptAppend = resolveInitialCustomSystemPromptAppend(options);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.workspaceDir =
      typeof options?.workspaceDir === 'string' && options.workspaceDir.trim()
        ? ensureAcpNarrativeWorkspace(path.resolve(options.workspaceDir.trim()))
        : ensureAcpNarrativeWorkspace(this.dataDir);
    this.transport =
      options?.client ?? new AcpClient({ ...(options?.clientOptions ?? {}), logger: this.logger });
    this.selectedModel =
      normalizeAcpModelId(options?.defaultModelId) || DEFAULT_ACP_MODEL_ID;
    this.loadStore();
  }

  /* ---------------- 持久化 ---------------- */

  private loadStore(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.sessionsFile, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.log('warn', '会话记录文件损坏，已按空记录启动');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const store = parsed as Record<string, unknown>;
    const selectedModel = normalizeAcpModelId(store.selectedModel);
    if (selectedModel) this.selectedModel = selectedModel;
    const sessions = store.sessions;
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return;
    for (const [rawKey, rawRecord] of Object.entries(sessions as Record<string, unknown>)) {
      const key = normalizeAcpChatKey(rawKey);
      if (!key) continue;
      const record = normalizeSessionRecord(rawRecord);
      if (!record) continue;
      this.sessions.set(key, record);
    }
  }

  /** 原子写入：先写临时文件再 rename，杜绝半截 JSON。 */
  private persist(): void {
    const data: AcpSessionStoreData = {
      version: ACP_SESSIONS_STORE_VERSION,
      updatedAt: Date.now(),
      selectedModel: this.selectedModel,
      sessions: {},
    };
    for (const key of Array.from(this.sessions.keys()).sort()) {
      const record = this.sessions.get(key);
      if (record) data.sessions[key] = record;
    }
    // 唯一临时文件名：同一进程内串行覆盖，绝不残留半截 JSON。
    const tempPath = `${this.sessionsFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
      fs.renameSync(tempPath, this.sessionsFile);
    } catch (error) {
      // Windows 上目标文件被杀毒 / 索引服务短暂占用时 rename 会失败：
      // 退化为「同目录 copyFileSync 覆盖」同样保证不会写出半截内容。
      try {
        fs.copyFileSync(tempPath, this.sessionsFile);
        this.log('debug', '会话记录已用 copy fallback 写入 code=' + describeErrorCode(error));
      } catch {
        this.log('warn', '会话记录写入失败 code=' + describeErrorCode(error));
      }
    } finally {
      // 无论成功失败都清理临时文件（copy fallback 后同样必须删除）。
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // 忽略。
      }
    }
  }

  /* ---------------- 会话生命周期 ---------------- */

  /**
   * 确保 `chatKey` 有可用的 ACP 会话。
   *
   * - 已在本进程加载：必要时切换模型，直接复用；
   * - 有磁盘记录但未加载：`session/resume` + **立即 `session/set_model`**；
   * - 恢复失败或无记录：`session/new` + `session/set_model`，`recreated: true`。
   */
  async ensureSession(
    chatKey: string,
    requestedModel?: string,
    options: { switchModel?: boolean; title?: string } = {},
  ): Promise<AcpEnsureSessionResult> {
    this.assertUsable();
    const key = normalizeAcpChatKey(chatKey);
    if (!key) {
      throw new AcpProtocolError('ensureSession 需要合法 chatKey', 'ACP_BAD_ARGUMENT');
    }
    const explicitModel = normalizeAcpModelId(requestedModel);
    const allowSwitch = options?.switchModel !== false && explicitModel !== '';

    await this.transport.ensureConnected();
    const epoch = this.transport.getConnectionEpoch();
    const record = this.sessions.get(key);

    if (record && this.isLoaded(key, epoch)) {
      if (allowSwitch && explicitModel !== record.modelId) {
        await this.transport.setModel({ sessionId: record.sessionId, modelId: explicitModel });
        record.modelId = explicitModel;
        record.updatedAt = Date.now();
        this.persist();
      }
      return {
        sessionId: record.sessionId,
        resumed: false,
        recreated: false,
        modelId: record.modelId,
      };
    }

    if (record) {
      const targetModel = allowSwitch ? explicitModel : record.modelId;
      try {
        const resumed = await this.transport.resumeSession({
          sessionId: record.sessionId,
          cwd: this.workspaceDir,
        });
        const sessionId = resumed.sessionId || record.sessionId;
        // 坑 1：resume 会让活跃模型回退到默认值，必须立即还原。
        await this.transport.setModel({
          sessionId,
          modelId: targetModel || this.selectedModel || DEFAULT_ACP_MODEL_ID,
        });
        record.sessionId = sessionId;
        record.modelId = targetModel || this.selectedModel || DEFAULT_ACP_MODEL_ID;
        record.updatedAt = Date.now();
        this.captureModels(resumed.models?.availableModels);
        this.markLoaded(key, epoch);
        this.persist();
        return {
          sessionId,
          resumed: true,
          recreated: false,
          modelId: record.modelId,
        };
      } catch (error) {
        // 远端会话可能已被回收：降级为新建，并让调用方触发全量 Diff。
        this.log('warn', '恢复会话失败，将重建 key=' + shortKey(key) + ' ' + describeErrorCode(error));
        this.sessions.delete(key);
        this.loadedEpoch.delete(key);
      }
    }

    const targetModel =
      explicitModel || record?.modelId || this.selectedModel || DEFAULT_ACP_MODEL_ID;
    const created = await this.transport.createSession({
      cwd: this.workspaceDir,
      systemPromptAppend: this.buildSystemPromptAppend(),
    });
    // 记录「服务端实际生效的模型」：`set_model` 失败时绝不能把失败的脏模型 ID 落盘，
    // 否则下一次 ensure 会拿这条错误记录去恢复 / 切换，服务端与本地记录彻底漂移。
    let activeModelId = targetModel;
    try {
      await this.transport.setModel({ sessionId: created.sessionId, modelId: targetModel });
    } catch (error) {
      // 服务端建会话时自带的当前模型优先，其次才回落默认模型。
      activeModelId = created.models?.currentModelId || DEFAULT_ACP_MODEL_ID;
      this.log('warn', '新建会话设置模型失败 ' + describeErrorCode(error));
    }
    const now = Date.now();
    const next: AcpSessionRecord = {
      sessionId: created.sessionId,
      modelId: activeModelId,
      title: normalizeTitle(options?.title, record?.title ?? key),
      createdAt: record?.createdAt ?? now,
      updatedAt: now,
      lastUsage: record?.lastUsage ?? null,
      // 重建会话绝不清空上一轮的上下文占用：刷新浏览器后胶囊仍需立即可用。
      lastContextUsage: record?.lastContextUsage ?? null,
    };
    this.sessions.set(key, next);
    this.captureModels(created.models?.availableModels);
    this.markLoaded(key, epoch);
    this.persist();
    return { sessionId: next.sessionId, resumed: false, recreated: true, modelId: next.modelId };
  }

  /**
   * 单轮流式提问（同一 `chatKey` 串行，不同 `chatKey` 并发）。
   *
   * 结果中的 `recreated` 供调用方决定是否触发全量首轮 Diff。
   */
  async promptStream(options: AcpPromptStreamOptions): Promise<AcpPromptResult> {
    this.assertUsable();
    const key = normalizeAcpChatKey(options?.chatKey);
    if (!key) {
      throw new AcpProtocolError('promptStream 需要合法 chatKey', 'ACP_BAD_ARGUMENT');
    }
    const text = typeof options?.text === 'string' ? options.text : '';
    if (!text) {
      throw new AcpProtocolError('promptStream 需要非空正文', 'ACP_BAD_ARGUMENT');
    }
    // 逐条归一化暂存：流式过程中就同步进内存记录，前端下一次轮询即可拿到最新值。
    let streamedContextUsage: AcpContextUsage | null = null;
    const callbacks: AcpStreamCallbacks = {
      onThoughtDelta: options.onThoughtDelta,
      onContentDelta: options.onContentDelta,
      onUsageUpdate: (usage) => {
        const normalized = normalizeAcpContextUsage(usage);
        if (normalized) {
          streamedContextUsage = normalized;
          // 实时更新内存记录（尚未落盘，回合结束统一原子持久化）。
          const live = this.sessions.get(key);
          if (live) live.lastContextUsage = normalized;
        }
        // 红线：无论归一化结果如何，都必须继续回调调用方。
        options.onUsageUpdate?.(usage);
      },
    };

    return this.runExclusive(key, async () => {
      const ensured = await this.ensureSession(key, options.modelId, {
        switchModel: options.switchModel,
        title: options.title,
      });
      const result = await this.transport.prompt(
        ensured.sessionId,
        text,
        callbacks,
        options.abortSignal,
      );
      const record = this.sessions.get(key);
      if (record) {
        record.updatedAt = Date.now();
        // 取消 / 打断轮次返回的 usage 是残缺口径（cachedReadTokens 恒为 0），
        // 绝不能覆盖上一轮真实命中率，否则 UI 状态栏会从真实值跳回 0%。
        const cancelled = result.cancelled === true || result.stopReason === 'cancelled';
        if (result.usage && !cancelled) record.lastUsage = result.usage;
        // 上下文占用：优先用回合终值，其次用本轮流式收到的最新值；
        // 两者都没有时保留既有记录（绝不把已知占用清空成 null）。
        const finalContextUsage =
          normalizeAcpContextUsage(result.contextUsage) ?? streamedContextUsage;
        if (finalContextUsage) record.lastContextUsage = finalContextUsage;
        this.persist();
      }
      return {
        ...result,
        sessionId: ensured.sessionId,
        modelId: ensured.modelId,
        recreated: ensured.recreated,
      };
    });
  }

  /**
   * `✨ 换新会话`：关闭旧会话（静默容错）并清除绑定，下轮强制新建。
   *
   * P1-18：必须走同一 `chatKey` 的 `runExclusive` 串行队列。
   *
   * 换新会话会在中途向服务端下发 `session/close`：如果在途回合（`promptStream`）
   * 尚未收尾就撞进来，服务端会立刻对正在执行的 `session/prompt` 回
   * `-32002 session not found`，在途回合被迫以协议错误收口、用户看到的是
   * 「换新档把本轮打挂了」。排队后两者严格串行：在途回合正常收尾，换新动作
   * 再执行，绝不互相踩踏。
   *
   * 重入边界：队列内部（`promptStream` / `ensureSession`）**绝不**调用本方法，
   * 一律走不排队的私有 `resetSessionUnlocked`，因此同键永远不会重入死锁。
   */
  async resetSession(chatKey: string, requestedModel?: string): Promise<void> {
    this.assertUsable();
    const key = normalizeAcpChatKey(chatKey);
    if (!key) {
      throw new AcpProtocolError('resetSession 需要合法 chatKey', 'ACP_BAD_ARGUMENT');
    }
    await this.runExclusive(key, () => this.resetSessionUnlocked(key, requestedModel));
  }

  /**
   * `resetSession` 的无锁实现：**只允许**在 `runExclusive(key, ...)` 内部调用。
   *
   * 供队列内部复用（如同键重入场景）；对外公开入口一律走 `resetSession`。
   */
  private async resetSessionUnlocked(key: string, requestedModel?: string): Promise<void> {
    const record = this.sessions.get(key);
    this.sessions.delete(key);
    this.loadedEpoch.delete(key);
    this.persist();
    if (record) {
      try {
        await this.transport.closeSession(record.sessionId);
      } catch (error) {
        // 关闭失败不影响换新：会话可能早已被服务端回收。
        this.log('debug', '关闭旧会话失败 ' + describeErrorCode(error));
      }
    }
    const requested = normalizeAcpModelId(requestedModel);
    if (requested && requested !== this.selectedModel) {
      this.selectedModel = requested;
      this.persist();
    }
  }

  /** 丢弃内存绑定（不触碰远端会话），供进程退出/重连场景使用。 */
  clearRuntimeState(): void {
    this.loadedEpoch.clear();
  }

  /* ---------------- systemPrompt（Layer 0 系统层） ---------------- */

  /**
   * 更新自定义 systemPrompt 追加。
   *
   * 只保存自定义部分；下发时恒由 `composeNarrativeSystemPromptAppend` 前置内置护栏。
   */
  setCustomSystemPromptAppend(customAppend: string): void {
    this.customSystemPromptAppend = normalizeCustomSystemPromptAppend(customAppend);
  }

  /** 当前自定义 systemPrompt 追加（不含内置护栏，空串表示无自定义内容）。 */
  getCustomSystemPromptAppend(): string {
    return this.customSystemPromptAppend;
  }

  /** 更新工具提示词护栏放行模式（`none` / `always` / `on_demand`）。 */
  setToolGuardrailMode(mode: NarrativeToolGuardrailMode): void {
    this.toolGuardrailMode =
      mode === 'always' || mode === 'on_demand' ? mode : 'none';
  }

  /** 当前工具提示词护栏放行模式。 */
  getToolGuardrailMode(): NarrativeToolGuardrailMode {
    return this.toolGuardrailMode;
  }

  /** 只读返回内置护栏（默认仍返回 3 行基础禁工具护栏）。 */
  getBuiltinSystemPromptAppend(): string {
    return resolveNarrativeSystemPromptGuardrail(this.toolGuardrailMode);
  }

  /** 当前实际下发给 `session/new` 的完整 append（内置护栏 + 自定义）。 */
  getNarrativeSystemPromptAppend(): string {
    return this.buildSystemPromptAppend();
  }

  /** 内部统一出口：绝不允许任何调用点绕过护栏拼接。 */
  private buildSystemPromptAppend(): string {
    return composeNarrativeSystemPromptAppend(
      this.customSystemPromptAppend,
      this.toolGuardrailMode,
    );
  }

  /* ---------------- 模型 ---------------- */

  /** 归一化后的全局默认模型。 */
  getSelectedModel(): string {
    return this.selectedModel;
  }

  /** 设置全局默认模型；返回归一化后的模型 ID（空串表示被拒绝）。 */
  setGlobalModel(modelId: string): string {
    const normalized = normalizeAcpModelId(modelId);
    if (!normalized) return '';
    if (normalized === this.selectedModel) return normalized;
    this.selectedModel = normalized;
    this.persist();
    return normalized;
  }

  /**
   * 拉取真实可用模型列表。
   *
   * 缓存来源：`createSession` / `resumeSession` 返回的 `availableModels`；
   * 从未建过会话时懒建一个轻量会话（建完立即关闭）以取得真实列表。
   */
  async getAvailableModels(forceRefresh = false): Promise<AcpModelInfo[]> {
    this.assertUsable();
    if (!forceRefresh && this.availableModels.length > 0) {
      return [...this.availableModels];
    }
    try {
      const created = await this.transport.createSession({
        cwd: this.workspaceDir,
        systemPromptAppend: this.buildSystemPromptAppend(),
      });
      this.captureModels(created.models?.availableModels);
      try {
        await this.transport.closeSession(created.sessionId);
      } catch (error) {
        this.log('debug', '关闭探测会话失败 ' + describeErrorCode(error));
      }
    } catch (error) {
      this.log('warn', '拉取模型列表失败 ' + describeErrorCode(error));
    }
    return [...this.availableModels];
  }

  private captureModels(models: AcpModelInfo[] | undefined): void {
    if (!Array.isArray(models) || models.length === 0) return;
    this.availableModels = models;
    this.modelsFetchedAt = Date.now();
  }

  /** 最近一次模型列表的抓取时间（0 表示从未抓取）。 */
  getModelsFetchedAt(): number {
    return this.modelsFetchedAt;
  }

  /* ---------------- 状态与释放 ---------------- */

  /** 当前驱动层状态快照（纯内存读取，无需等待任何 I/O）。 */
  getStatus(chatKey?: string): AcpDriverStatus {
    const epoch = this.transport.getConnectionEpoch();
    let loadedSessions = 0;
    let busyChats = 0;
    for (const key of this.sessions.keys()) {
      if (this.isLoaded(key, epoch)) loadedSessions += 1;
    }
    for (const count of this.busy.values()) {
      if (count > 0) busyChats += 1;
    }
    const key = normalizeAcpChatKey(chatKey);
    return {
      connected: this.transport.isConnected(),
      totalSessions: this.sessions.size,
      loadedSessions,
      busyChats,
      selectedModel: this.selectedModel,
      availableModels: [...this.availableModels],
      session: key ? this.buildSessionStatus(key, epoch) : null,
    };
  }

  /**
   * 读取单个 `chatKey` 的会话状态快照（无绑定记录时返回 `null`）。
   *
   * `lastContextUsage` 恒为显式值（缺失时回落 `null`），供状态栏上下文胶囊直接取用。
   */
  getSessionStatus(chatKey: string): AcpSessionStatus | null {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return null;
    return this.buildSessionStatus(key, this.transport.getConnectionEpoch());
  }

  /** 当前绑定的全部会话记录（按 `updatedAt` 倒序，供调试面板展示）。 */
  listSessionRecords(): AcpSessionRecord[] {
    return Array.from(this.sessions.values())
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((record) => ({ ...record }));
  }

  /**
   * 主动回收并重连底层传输层（**绝不置 `disposed`**）。
   *
   * 用途：官方网页登录换号成功后，让 `agy acp --stdio` 以新账号重新拉起。
   *
   * 语义：
   * 1. 先清空 `loadedEpoch`（下一次 `ensureSession` 必然重新 `session/resume`）；
   * 2. 传输层支持 `reconnect()` 时调用它（回收子进程但保持对象可用）；
   *    否则**不**调用 `dispose()`（那会永久销毁连接），仅将内存态标记为未加载；
   * 3. 任何异常都只记脱敏错误码：重连失败绝不影响后续按需懒启动。
   */
  async reconnect(): Promise<void> {
    this.assertUsable();
    this.loadedEpoch.clear();
    const transport = this.transport as AcpTransport & { reconnect?: () => Promise<void> };
    if (typeof transport.reconnect !== 'function') {
      this.log('debug', '传输层不支持主动重连，已仅清理加载标记');
      return;
    }
    try {
      await transport.reconnect();
    } catch (error) {
      this.log('warn', '重连传输层失败 ' + describeErrorCode(error));
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.persist();
    try {
      await this.transport.dispose();
    } catch (error) {
      this.log('warn', '释放传输层失败 ' + describeErrorCode(error));
    }
    this.queues.clear();
    this.busy.clear();
    this.loadedEpoch.clear();
  }

  /* ---------------- 内部工具 ---------------- */

  private buildSessionStatus(key: string, epoch: number): AcpSessionStatus | null {
    const record = this.sessions.get(key);
    if (!record) return null;
    return {
      chatKey: key,
      sessionId: record.sessionId,
      modelId: record.modelId,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastUsage: record.lastUsage,
      lastContextUsage: record.lastContextUsage ?? null,
      loaded: this.isLoaded(key, epoch),
      busy: (this.busy.get(key) ?? 0) > 0,
    };
  }

  private isLoaded(key: string, epoch: number): boolean {
    return this.loadedEpoch.get(key) === epoch;
  }

  private markLoaded(key: string, epoch: number): void {
    this.loadedEpoch.set(key, epoch);
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw new AcpProtocolError('会话管理器已释放', 'ACP_DISPOSED');
    }
  }

  /** 单会话互斥队列：同一 chatKey 串行，不同 chatKey 并发。 */
  private runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    this.busy.set(key, (this.busy.get(key) ?? 0) + 1);
    const release = (): void => {
      const remaining = (this.busy.get(key) ?? 1) - 1;
      if (remaining > 0) {
        this.busy.set(key, remaining);
      } else {
        this.busy.delete(key);
      }
    };
    // 前序任务无论成功失败都不得阻塞后续提问。
    const run = previous.then(() => task(), () => task());
    run.then(release, release);
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  private log(level: AcpLogLevel, message: string): void {
    try {
      this.logger(level, message);
    } catch {
      // 日志出口异常绝不影响会话流程。
    }
  }
}

/** 仅保留 chatKey 的短形式，避免日志泄露完整会话标识。 */
function shortKey(key: string): string {
  return key.length <= 8 ? key : key.slice(0, 4) + '…' + key.slice(-4);
}

/** 仅保留可脱敏的错误码/名称，绝不回显错误正文。 */
function describeErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) return code.slice(0, 64);
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name ? name.slice(0, 64) : 'UNKNOWN';
}
