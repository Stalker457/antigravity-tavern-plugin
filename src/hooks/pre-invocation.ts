/**
 * PreInvocation Hook（极薄零依赖）。
 *
 * 执行顺序严格遵循 Phase 0 定案 4 / 6：
 * 1. `invocationNum > 0` → 立即 `{}`（同轮工具重入幂等）；
 * 2. 控制指令（`!init` / `!on` / `!off` / `!status` / `!sync` /
 *    `!retry` / `!go`）即使在关闭态也交给 Bridge 执行；
 * 3. 普通消息且桥接关闭 → 立即 `{}`；默认**零网络调用**，
 *    仅当独立酒馆窗口在线时做一次 250ms 上限的轻量活跃会话上报（Step 13D-Fix2）；
 * 4. 桥接开启 → POST `/prepare`，按 action 映射注入 / 阻断 / 放行；
 * 5. 桥接开启却拿不到 `/prepare` 结果（服务异常 / 超时 / 连接中断）→
 *    **fail-closed 0 Token 阻断**，绝不放行让 AGY 裸跑烧 Token；
 * 6. 随 `/prepare` 透传 `/compact` 的 `CHECKPOINT` 信号
 *    （`latestCompactionId` / `compactionCount`），只读扫描 transcript。
 *
 * 任何异常都必须以 `{}` + 退出码 0 结束。
 */
import fs from 'node:fs';
import {
  applySystemMessageTemplate,
  blockOutput,
  flushPendingCompletions,
  getHookSession,
  isAcpEngineModeActive,
  isDirectBypassInput,
  normalizeLeadingCommandBang,
  offlineMarkdown,
  postBridgeJson,
  PREPARE_UNAVAILABLE_BLOCK_TEXT,
  readHookConfig,
  readRuntimeInfo,
  readStdinJson,
  resolveOverflowCacheDir,
  resolvePluginDataDir,
  upsertHookSession,
  writeStdoutJson,
  type PrepareResponse,
  type RuntimeInfo,
} from './common.js';
import { handlePrepareBlockDecision } from './prepare-block.js';
import {
  fetchConversationTitleInfo,
  resolveConversationServiceEnv,
  updateConversationTitle,
  type ConversationTitleInfo,
} from './agy-conversation-api.js';
import {
  inspectPreInvocationTranscript,
  readCompactionSignal,
  type CompactionSignal,
} from './transcript.js';

/** Antigravity 下发的 PreInvocation 载荷（只声明本 Hook 关心的字段）。 */
interface PreInvocationPayload {
  conversationId?: string;
  /** 宿主 snake_case 别名，部分版本只下发该字段。 */
  conversation_id?: string;
  lastUserInput?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  /** 宿主下发的 transcript 绝对路径（camelCase）。 */
  transcriptPath?: string;
  /** 宿主下发的 transcript 绝对路径（snake_case，官方字段名）。 */
  transcript_path?: string;
  [key: string]: unknown;
}

/** 会话 ID 净化（防路径穿越，只保留 `[a-zA-Z0-9_-]`）。 */
function sanitizeConversationId(conversationId: string): string {
  return String(conversationId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * 溢出分片目录的会话名净化。
 *
 * 与 `pre-tool-use.ts` 的 `sanitizeConversationDir` 逐字一致：净化后为空时
 * 回落到 `default`，保证「Hook 写盘目录」与「只读白名单目录」永远是同一个。
 */
function sanitizeOverflowDir(conversationId: string): string {
  return sanitizeConversationId(conversationId) || 'default';
}

/**
 * 推导会话的标准 `transcript.jsonl` 只读路径。
 *
 * `pluginDataDir` 形如 `<appDataDir>/plugin_data/<pluginId>`，因此 Antigravity
 * 根目录为 `<pluginDataDir>/../..`，官方 transcript 落在
 * `<root>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`。
 */
function deriveTranscriptPath(
  pluginDataDir: string,
  conversationId: string,
): string {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return '';
  const root = pluginDataDir
    .replace(/[\\/]+$/, '')
    .split(/[\\/]+/)
    .slice(0, -2)
    .join('/');
  if (!root) return '';
  return `${root}/brain/${safeId}/.system_generated/logs/transcript.jsonl`;
}

/**
 * 解析本次调用应扫描的 transcript 路径。
 *
 * 优先使用宿主下发的 `transcriptPath` / `transcript_path`（任意工作区都准确），
 * 缺失时再按 `conversation_id` 推导标准路径；两者都没有时返回空串。
 */
function resolveTranscriptPath(
  payload: PreInvocationPayload,
  pluginDataDir: string,
  conversationId: string,
): string {
  const injected = String(
    payload.transcriptPath ?? payload.transcript_path ?? '',
  ).trim();
  if (injected) return injected;
  return deriveTranscriptPath(pluginDataDir, conversationId);
}

/**
 * `/prepare` 请求体里的官方 LS 环境能力宣告。
 *
 * 安全模式路线 1 已于 2026-12-01 合规加固中永久退役：Hook 绝不再向宿主 /
 * 服务端宣告任何「辅助脚本路径」，因此这里只剩 `hasLsEnv` 一个布尔能力位，
 * 服务端据此决定走 Hook 兜底直改还是要求用户手动改名。
 */
export interface HeadlessRenameHint {
  hasLsEnv: boolean;
}

/**
 * 构造 `/prepare` 请求体。
 *
 * `CHECKPOINT` 信号只在真实存在时透传，避免给服务端塞无意义的空字段：
 * - `compactionCount > 0` 才带 `compactionCount`；
 * - `latestCompactionId` 非空才带 `latestCompactionId`。
 *
 * 标题信息同样只在确有值时携带（`conversationTitle` /
 * `conversationTitleSource` / `conversationHasAnnotation`），缺省时请求体与
 * 旧版逐字节一致；无官方 LS 环境时调用方直接省略，绝不拖慢主流程。
 *
 * 注意：`transcriptPath` 仅用于 Hook 侧只读扫描，**绝不写进请求体**——
 * 它来自宿主载荷、不可信，没必要也不应该外发给桥接服务端。
 */
function buildPrepareBody(params: {
  conversationId: string;
  lastUserInput: string;
  invocationNum: number;
  initialNumSteps: number;
  transcriptPath: string;
  bridgeSecret: string;
  /** 调用方单次读盘已得到的压缩信号；未传时保持原逻辑自行扫描。 */
  compaction?: CompactionSignal;
  /** 当前 Hook 解析出的 PLUGIN_DATA（非空时携带，供服务端落盘对齐）。 */
  pluginDataDir?: string;
  /** 当前 Hook 解析出的中性溢出缓存根目录（Step 2.1：切分与落盘分离）。 */
  overflowCacheDir?: string;
  /**
   * 官方对话标题（可选）。
   *
   * 只有 Hook 环境确实存在官方 `ANTIGRAVITY_LS_ADDRESS` &
   * `ANTIGRAVITY_CSRF_TOKEN` 时才带上，避免给服务端塞无意义的空字段；
   * 缺失时请求体与旧版逐字节一致。
   */
  conversationTitle?: string;
  /** 标题来源：用户手动注解 / 模型摘要 / 无。 */
  conversationTitleSource?: string;
  /** 官方是否已有用户手动写入的标题（服务端据此永不复写）。 */
  conversationHasAnnotation?: boolean;
  /** 官方 LS 环境能力宣告（只有 `hasLsEnv`，绝不含任何脚本路径）。 */
  headlessRename?: HeadlessRenameHint;
}): Record<string, unknown> {
  const compaction =
    params.compaction ?? readCompactionSignal(params.transcriptPath);
  const body: Record<string, unknown> = {
    conversationId: params.conversationId,
    lastUserInput: params.lastUserInput,
    invocationNum: params.invocationNum,
    initialNumSteps: params.initialNumSteps,
    secret: params.bridgeSecret,
  };
  const pluginDataDir = String(params.pluginDataDir ?? '').trim();
  if (pluginDataDir) body.hookPluginDataDir = pluginDataDir;
  const overflowCacheDir = String(params.overflowCacheDir ?? '').trim();
  if (overflowCacheDir) body.hookOverflowCacheDir = overflowCacheDir;
  const conversationTitle = String(params.conversationTitle ?? '').trim();
  if (conversationTitle) body.conversationTitle = conversationTitle;
  const titleSource = String(params.conversationTitleSource ?? '').trim();
  if (titleSource) body.conversationTitleSource = titleSource;
  if (typeof params.conversationHasAnnotation === 'boolean') {
    body.conversationHasAnnotation = params.conversationHasAnnotation;
  }
  const headlessRename = params.headlessRename;
  if (headlessRename) {
    // 路线 1 已退役：只上报布尔能力位，绝不向服务端宣告任何脚本路径。
    body.headlessRename = { hasLsEnv: headlessRename.hasLsEnv === true };
  }
  if (compaction.compactionCount > 0) {
    body.compactionCount = compaction.compactionCount;
  }
  if (compaction.latestCompactionId) {
    body.latestCompactionId = compaction.latestCompactionId;
  }
  return body;
}

/**
 * 保留的控制指令白名单（指令瘦身后的唯一条目集合）。
 *
 * `!initp` / `!initq` / `!open` 已下线：它们不再被识别为控制指令，
 * 因此也不会被路由到 Bridge，而是作为普通消息走既定桥接判定。
 */
const CONTROL_COMMANDS = new Set([
  '!on',
  '!off',
  '!status',
  '!init',
  '!rename',
  '!sync',
  '!retry',
  '!go',
]);

/**
 * 控制指令识别（全角 `！` 与半角 `!` 等价，英文大小写不敏感）。
 *
 * `!go` 接力支持带补充文本：`!go <补充说明>`（含 Shift+Enter 多行补充），
 * 但必须要求 `!go` 之后是空白分隔，绝不误匹配 `!google` 这类普通词。
 *
 * 红线：只把「开头单个感叹号」规范化为半角，补充文本 / 正文里的全角标点
 * 与大小写一律原样保留。
 */
export function isControlCommand(input: string): boolean {
  const normalized = normalizeLeadingCommandBang(input);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  if (CONTROL_COMMANDS.has(lower)) return true;
  return /^!go(?:\s+[\s\S]+)?$/.test(lower);
}

/**
 * 独立酒馆窗口在线标记文件（Step 13D-Fix2，与 ST Server 侧同名）。
 *
 * PreInvocation 只在「存在在线独立窗口」时才允许上报活跃会话切换，
 * 保证普通开发对话默认仍是零网络快路径。
 */
const STANDALONE_PRESENCE_FILE = 'ui-standalone.json';

/** 在线标记新鲜期（毫秒），与 ST Server 侧保持一致。 */
const STANDALONE_PRESENCE_FRESH_MS = 15_000;

/** 会话切换上报的短超时：绝不阻塞普通对话（毫秒）。 */
const ACTIVE_CONVERSATION_TIMEOUT_MS = 250;

/** 轻量路径拼接（保持 Hook 极薄，避免加载 node:path）。 */
function joinPluginDataPath(directory: string, file: string): string {
  return `${directory.replace(/[\\/]+$/, '')}/${file}`;
}

/** 独立窗口在线标记（与 ST Server 侧 `ui-standalone.json` 完全同构）。 */
interface StandalonePresence {
  online: boolean;
  /** 服务端记录的当前活跃会话 ID；缺失 / 过期一律为空串。 */
  activeConversationId: string;
}

/**
 * 读取独立酒馆窗口在线标记（零网络）。
 *
 * 只有标记存在、`online === true` 且未过期时才视为在线；任何异常都按
 * 「无独立窗口」处理，确保普通开发对话绝不因此产生网络调用。
 */
function readStandalonePresence(pluginDataDir: string): StandalonePresence {
  const offline: StandalonePresence = { online: false, activeConversationId: '' };
  try {
    const raw = fs.readFileSync(
      joinPluginDataPath(pluginDataDir, STANDALONE_PRESENCE_FILE),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return offline;
    }
    const value = parsed as Record<string, unknown>;
    if (value.online !== true) return offline;
    const updatedAt = Date.parse(String(value.updatedAt ?? ''));
    if (
      !Number.isFinite(updatedAt) ||
      Date.now() - updatedAt >= STANDALONE_PRESENCE_FRESH_MS
    ) {
      return offline;
    }
    return {
      online: true,
      activeConversationId: String(value.activeConversationId ?? '').trim(),
    };
  } catch {
    return offline;
  }
}

/**
 * 轻量上报当前活跃会话（fire-and-forget，250ms 短超时）。
 *
 * 仅在独立酒馆窗口在线时调用：在「未绑定、未开启桥接」的普通对话发消息时，
 * 立即把 `activeConversationId` 切到该对话并让服务端广播干净状态，
 * 从而清掉旧对话的绑定残留。
 *
 * 红线：
 * - 绝不发送用户输入正文（只发 conversationId + reason）；
 * - 任何失败 / 超时都静默吞掉，绝不阻塞或变慢普通对话；
 * - 绝不改写 Hook 的 stdout；
 * - 绝不使用全局 `fetch`（undici 的 300s `headersTimeout` 无法关闭），
 *   统一走 `postBridgeJson` 的 `node:http` 原生实现。
 */
function notifyActiveConversationFromHook(
  runtime: RuntimeInfo,
  conversationId: string,
): void {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return;
  void postBridgeJson<Record<string, unknown>>(
    runtime,
    '/active-conversation',
    { conversationId: cid, reason: 'hook_switch' },
    ACTIVE_CONVERSATION_TIMEOUT_MS,
  ).catch(() => {
    // 短超时 / 服务端拒绝：静默降级，绝不影响普通对话。
  });
}

/**
 * 读取官方对话标题的短超时（毫秒）：绝不阻塞 / 变慢普通回合。
 *
 * 只有 Hook 环境确实存在官方 `ANTIGRAVITY_LS_ADDRESS` &
 * `ANTIGRAVITY_CSRF_TOKEN` 时才会走到网络；否则本函数立即返回空串。
 */
const PREPARE_TITLE_TIMEOUT_MS = 200;

/** 中性分片文件名白名单：`ctx-<token>-<n>.md`（单层、无目录分隔符）。 */
const OVERFLOW_CHUNK_FILE_NAME_RE = /^ctx-[a-zA-Z0-9_-]+-\d+\.md$/i;

/** 容器分片落盘结果（供 `/prepare` 调试与单测断言）。 */
export interface HostOverflowWriteResult {
  /** 成功落盘的分片数。 */
  written: number;
  /** 被拒绝 / 写入失败的分片数。 */
  failed: number;
}

/**
 * 严格校验容器下发的分片文件名。
 *
 * 全部满足才放行，其余一律拒绝（fail-closed）：
 * - 非空字符串，且不含正斜杠、反斜杠、`..`、空字节；
 * - 严格匹配 `turn-<token>-chunk-<n>.md`；
 * - 不是 `.` / `..` 之类的纯目录名。
 */
export function isSafeOverflowChunkFileName(fileName: unknown): boolean {
  if (typeof fileName !== 'string') return false;
  const name = fileName.trim();
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  if (name.includes('..')) return false;
  if (name.includes('\u0000')) return false;
  return OVERFLOW_CHUNK_FILE_NAME_RE.test(name);
}

/**
 * 把 `/prepare` 下发的容器分片安全落盘到本机 `<PLUGIN_DATA>`。
 *
 * 落盘路径与 `pre-tool-use.ts` 的只读白名单目录逐字一致：
 * `<pluginDataDir>/prompt-overflow/<sanitizedConversationId>/<fileName>`。
 *
 * 红线：
 * - 文件名非法一律跳过（计入 `failed`），绝不尝试任何路径拼接；
 * - 单条写入异常只影响该条，绝不向调用方抛错；
 * - 绝不读写 stdin / stdout，纯文件系统副作用，便于单测直接调用。
 */
export function writeHostOverflowChunks(
  overflowBaseDir: string,
  conversationId: string,
  chunks: unknown,
): HostOverflowWriteResult {
  const result: HostOverflowWriteResult = { written: 0, failed: 0 };
  if (!Array.isArray(chunks) || chunks.length === 0) return result;
  const baseDir = String(overflowBaseDir ?? '').trim();
  if (!baseDir) {
    result.failed = chunks.length;
    return result;
  }
  let directory: string;
  try {
    directory = joinPluginDataPath(
      baseDir,
      sanitizeOverflowDir(conversationId),
    );
    fs.mkdirSync(directory, { recursive: true });
    // 清理本会话上一轮残留的旧分片文件，避免缓存目录无限膨胀。
    try {
      for (const entry of fs.readdirSync(directory)) {
        if (/^(?:ctx|turn)-.*\.md$/i.test(entry)) {
          fs.rmSync(joinPluginDataPath(directory, entry), { force: true });
        }
      }
    } catch {
      // 旧分片清理失败不影响本轮落盘。
    }
  } catch {
    result.failed = chunks.length;
    return result;
  }
  for (const chunk of chunks) {
    try {
      const entry =
        chunk && typeof chunk === 'object' && !Array.isArray(chunk)
          ? (chunk as Record<string, unknown>)
          : null;
      const fileName = entry?.fileName;
      const content = entry?.content;
      if (!isSafeOverflowChunkFileName(fileName) || typeof content !== 'string') {
        result.failed += 1;
        continue;
      }
      fs.writeFileSync(
        joinPluginDataPath(directory, String(fileName).trim()),
        content,
        'utf8',
      );
      result.written += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

/** Hook 兜底改名的短超时（毫秒）。 */
const PREPARE_RENAME_TIMEOUT_MS = 400;

/**
 * 在有官方环境时读取当前 AGY 对话的标题细粒度信息。
 *
 * 返回 `null` 表示「读不到 / 无官方环境 / 超时」，调用方据此完全省略标题
 * 字段；本函数绝不 throw、绝不写 stdout、绝不影响本轮 `/prepare` 与注入。
 */
async function readOfficialConversationTitleInfo(
  conversationId: string,
): Promise<ConversationTitleInfo | null> {
  try {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return null;
    if (!resolveConversationServiceEnv()) return null;
    const info = await fetchConversationTitleInfo(cid, {
      timeoutMs: PREPARE_TITLE_TIMEOUT_MS,
    });
    if (!info) return null;
    const title = String(info.title ?? '').trim();
    if (!title) return null;
    return { ...info, title };
  } catch {
    return null;
  }
}

/**
 * `/prepare` 返回 `pendingRenameTitle` 时用官方环境补做一次改名（兜底）。
 *
 * 场景：Launcher 尚未重启（本机代理端点还是 404）导致服务端改名失败。
 * 这里用 400ms 短超时静默执行，失败绝不阻塞主流程、绝不改变 Hook 输出。
 */
async function flushPendingRenameTitle(
  conversationId: string,
  response: PrepareResponse,
): Promise<void> {
  try {
    const title = String(response?.pendingRenameTitle ?? '').trim();
    const cid = String(conversationId ?? '').trim();
    if (!cid || !title) return;
    if (!resolveConversationServiceEnv()) return;
    await updateConversationTitle(cid, title, {
      timeoutMs: PREPARE_RENAME_TIMEOUT_MS,
    });
  } catch {
    // 兜底改名失败绝不影响 Hook 的任何输出。
  }
}

async function main(): Promise<void> {
  // ACP 隔离守卫（必须在读取 stdin 之前）：
  // 1. ACP 子进程：ACP 引擎拉起 `agy acp` 子进程时注入 `AGY_TAVERN_ACP_CHILD=1`
  //    （键名与 `src/shared/constants.ts` 的 `ACP_CHILD_ENV_KEY` 逐字一致，此处
  //    刻意用字面量以维持 Hook 的依赖纯度红线）；
  // 2. ACP 引擎模式：用户切换到 `"engineMode": "acp"`（或环境变量
  //    `AGY_TAVERN_ENGINE_MODE=acp`）时，桌面端日常对话同样必须与本 Hook 100% 隔离。
  // 命中任一条即立即静默退出：退出码 0 且 stdout 严格 0 字节，绝不再向对话链路
  // 输出任何 `{}` / inject / terminate 协议，从根上避免自激冲突。只守入口，
  // 不改任何纯决策函数，现有安全模式行为 100% 不变。
  if (
    process.env.AGY_TAVERN_ACP_CHILD === '1' ||
    isAcpEngineModeActive()
  ) {
    return;
  }

  const payload = readStdinJson<PreInvocationPayload>();

  // 定案 6：同轮重入必须幂等放行，且不产生任何网络与磁盘读取。
  const invocationNum = Number(payload.invocationNum);
  if (Number.isFinite(invocationNum) && invocationNum > 0) {
    writeStdoutJson({});
    return;
  }

  const lastUserInput = String(payload.lastUserInput ?? '');
  const trimmedInput = lastUserInput.trim();

  // 显式旁路快路径：默认仅 `!agy`（零磁盘、零网络直通）。
  if (isDirectBypassInput(trimmedInput)) {
    writeStdoutJson({});
    return;
  }

  const pluginDataDir = resolvePluginDataDir();
  const hookConfig = readHookConfig(pluginDataDir);
  // 用户在 bridge-config.json 配置的自定义旁路前缀（bypassPrefixes）。
  if (
    hookConfig.bypassPrefixes.length > 0 &&
    isDirectBypassInput(trimmedInput, hookConfig.bypassPrefixes)
  ) {
    writeStdoutJson({});
    return;
  }

  const control = isControlCommand(trimmedInput);
  const conversationId = String(
    payload.conversationId ?? payload.conversation_id ?? '',
  ).trim();
  const initialNumSteps = Number(payload.initialNumSteps ?? 0);

  // Step 2.4：跨机轻量会话缓存（hook-sessions.json），不再直接读取 bridge-state.json。
  // - 已知 passthrough 开发会话 → 零网络直通；
  // - 未知且 initialNumSteps > 1 的存量会话 → 零网络直通；
  // - 未知且 initialNumSteps <= 1 的全新会话 → 仅在 runtime 可用时探测一次 /prepare
  //   （支持跨机 pendingBind 预约认领；未预约则服务端回 passthrough 并缓存为直通，
  //    服务离线时 fail-open 放行，绝不阻塞普通开发）；
  // - 已知 bridge 会话 → 必须走 /prepare，失败严格 fail-closed。
  const hookSession = getHookSession(pluginDataDir, conversationId);
  const isKnownBridgeSession = hookSession?.mode === 'bridge';
  const isUnknownFreshProbe =
    !control && !hookSession && conversationId.length > 0 && initialNumSteps <= 1;

  const notifyStandaloneIfIdle = (): void => {
    if (!conversationId) return;
    const presence = readStandalonePresence(pluginDataDir);
    const activeSession = presence.activeConversationId
      ? getHookSession(pluginDataDir, presence.activeConversationId)
      : null;
    const activeProtected =
      presence.online &&
      presence.activeConversationId.length > 0 &&
      (activeSession?.mode === 'bridge' || activeSession?.pausedByMismatch === true);
    if (presence.online && !activeProtected) {
      const rt = readRuntimeInfo(pluginDataDir);
      if (rt) {
        notifyActiveConversationFromHook(rt, conversationId);
      }
    }
  };

  if (!control && !isKnownBridgeSession && !isUnknownFreshProbe) {
    notifyStandaloneIfIdle();
    writeStdoutJson({});
    return;
  }

  // 单次读盘：同时拿到压缩信号与触发步骤，避免同一个 transcript 读两遍。
  const transcriptPath = resolveTranscriptPath(
    payload,
    pluginDataDir,
    conversationId,
  );
  const inspection = inspectPreInvocationTranscript(
    transcriptPath,
    initialNumSteps,
  );
  if (inspection.trigger.isSystemWakeup) {
    writeStdoutJson({});
    return;
  }

  const runtime = readRuntimeInfo(pluginDataDir);
  if (!runtime) {
    if (control) {
      writeStdoutJson(blockOutput(offlineMarkdown(trimmedInput)));
      return;
    }
    if (isUnknownFreshProbe) {
      // 全新未知会话且本机无 runtime：fail-open 放行普通开发会话。
      writeStdoutJson({});
      return;
    }
    // 桥接开启但运行态缺失：fail-closed 0 Token 拦截。
    writeStdoutJson(blockOutput(PREPARE_UNAVAILABLE_BLOCK_TEXT));
    return;
  }

  // Step 2.3：优先冲刷本机 pending-completions.json 补传队列，防跨机网络抖动导致账本分裂。
  await flushPendingCompletions(pluginDataDir, runtime).catch(() => {
    // 冲刷异常绝不阻塞本轮 /prepare。
  });

  // 官方对话标题顺带同步（可选旁路）：只有 Hook 环境确实具备官方变量时才发起。
  const titleInfo = await readOfficialConversationTitleInfo(conversationId);

  const effectiveUserInput = inspection.trigger.auxUserText || lastUserInput;
  const overflowCacheDir = resolveOverflowCacheDir(pluginDataDir, hookConfig);
  const response = await postBridgeJson<PrepareResponse>(
    runtime,
    '/prepare',
    buildPrepareBody({
      conversationId,
      lastUserInput: effectiveUserInput,
      invocationNum: Number.isFinite(invocationNum) ? invocationNum : 0,
      initialNumSteps: Number.isFinite(initialNumSteps) ? initialNumSteps : 0,
      transcriptPath,
      bridgeSecret: runtime.bridgeSecret,
      compaction: inspection.compaction,
      pluginDataDir,
      overflowCacheDir,
      ...(titleInfo
        ? {
            conversationTitle: titleInfo.title,
            conversationTitleSource: titleInfo.source,
            conversationHasAnnotation: titleInfo.hasAnnotation,
          }
        : {}),
      // 只宣告「本 Hook 是否具备官方 LS 环境」；路线 1 的脚本诱导载荷已永久移除。
      headlessRename: {
        hasLsEnv: Boolean(resolveConversationServiceEnv()),
      },
    }),
  );

  // 网络失败：控制指令给出可读提示；未知新会话探测 fail-open；已开启桥接会话 fail-closed。
  if (!response) {
    if (control) {
      writeStdoutJson(blockOutput(offlineMarkdown(trimmedInput)));
      return;
    }
    if (isUnknownFreshProbe) {
      writeStdoutJson({});
      return;
    }
    writeStdoutJson(blockOutput(PREPARE_UNAVAILABLE_BLOCK_TEXT));
    return;
  }

  // Step 2.4：同步更新 hook-sessions.json（轻量会话模式、中性溢出目录白名单与 turnToken）。
  if (conversationId) {
    const sessionOverflowDir = joinPluginDataPath(
      overflowCacheDir,
      sanitizeOverflowDir(conversationId),
    );
    if (response.bridgeSession === true || response.action === 'inject') {
      upsertHookSession(pluginDataDir, conversationId, {
        mode: 'bridge',
        pausedByMismatch: response.pausedByMismatch === true,
        overflowDir: sessionOverflowDir,
        ...(response.turnToken ? { lastTurnToken: response.turnToken } : {}),
      });
    } else if (
      response.bridgeSession === false ||
      (isUnknownFreshProbe && response.action === 'passthrough')
    ) {
      upsertHookSession(pluginDataDir, conversationId, {
        mode: 'passthrough',
        pausedByMismatch: false,
        lastTurnToken: '',
      });
      if (isUnknownFreshProbe) {
        notifyStandaloneIfIdle();
      }
    }
  }

  // `/prepare` 若带回待改名目标：用官方环境补做一次（短超时，绝不阻塞）。
  if (response.pendingRenameTitle) {
    await flushPendingRenameTitle(conversationId, response);
  }

  switch (response.action) {
    case 'inject': {
      // 容器分片安全落盘：必须在输出 `injectSteps` 之前完成，保证宿主注入的
      // read_file 指引指向真实存在的分片；文件名非法一律跳过拒绝，
      // 任何写盘异常都不会影响注入内容本身。
      if (Array.isArray(response.overflowChunks) && response.overflowChunks.length > 0) {
        writeHostOverflowChunks(
          overflowCacheDir,
          conversationId,
          response.overflowChunks,
        );
      }
      const rawSystemMessage = String(response.systemMessage ?? '');
      if (!rawSystemMessage) {
        writeStdoutJson({});
        return;
      }
      const systemMessage = applySystemMessageTemplate(
        rawSystemMessage,
        hookConfig.systemMessageTemplate,
      );
      writeStdoutJson({
        injectSteps: [{ systemMessage: { systemMessage } }],
      });
      return;
    }
    case 'block': {
      // 唯一实机验证的 0 Token 秒拦路径：errorMessage.userMessage + terminate。
      // Step 12B-Split-Fix：开窗由持久 ST Server 完成；Hook 严格只输出纯文本，
      // 绝不 spawn 浏览器 / PowerShell，避免 Job Object 连带终止子进程。
      writeStdoutJson(handlePrepareBlockDecision(response));
      return;
    }
    case 'passthrough':
    default: {
      writeStdoutJson({});
    }
  }
}

/**
 * 是否由宿主直接执行本文件（而非被单测 `import`）。
 *
 * 部署产物名 `pre-invocation.mjs`（hooks.json 固定入口）必须永远按 CLI 运行；
 * 测试打包产物（`*.test.mjs` / `*.test.js`）通过 `import` 调用纯逻辑时绝不
 * 执行 `main()`，否则会同步读取 fd 0 并污染 stdout。
 */
function isDirectHookRun(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    const base = entry.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
    if (
      base === 'pre-invocation.mjs' ||
      base === 'pre-invocation.js' ||
      base === 'pre-invocation.cjs'
    ) {
      return true;
    }
    if (
      process.env.VITEST ||
      process.env.VITEST_POOL_ID ||
      process.env.VITEST_WORKER_ID
    ) {
      return false;
    }
    return !base.includes('.test.');
  } catch {
    return true;
  }
}

if (isDirectHookRun()) {
  main().catch(() => {
    // 兜底：绝不让异常泄漏到宿主。
    writeStdoutJson({});
  });
}