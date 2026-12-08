/**
 * Bridge 核心协调器：单次令牌门禁、同源 SSE 通道、活跃回合槽位与状态持久化。
 *
 * 合规要点：
 * - `/v1/chat/completions` 仅在「回环 + Bearer bridgeSecret + activeTurn.state === 'awaiting_prompt'」
 *   同时满足时放行；其余请求一律 HTTP 400 + bridge_gate_closed；
 * - 绝不把 bridgeSecret 下发给浏览器；
 * - 所有运行时文件均位于 PLUGIN_DATA。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BackgroundLlmRejectedPayload,
  BridgeDebugEvent,
  BridgeEngineMode,
  BridgeState,
  ChatMessage,
  ConversationBridgeState,
  ConversationTokenSummary,
  CurrentChatBindingSummary,
  DebugClientSummary,
  DebugConversationSummary,
  DebugEventCategory,
  DebugEventLevel,
  DebugTelemetrySnapshot,
  PendingBindSlot,
  PendingCardAction,
  PendingWritebackEntry,
  PrepareTurnPayload,
  PresetEntrySummary,
  PresetSnapshot,
  StaleBindingNotice,
  StatusUpdatePayload,
  TurnCompletedPayload,
  TurnDebugRecord,
  TurnTriggerSource,
  UiSyncPayload,
  UiSyncResponse,
} from '../shared/protocol.js';
import type {
  ConversationSummaryItem,
  ConversationTitleInfo,
} from '../shared/agy-conversation-api.js';
import {
  DEFAULT_FETCH_AGY_MODELS_TIMEOUT_MS,
  normalizeAgyModelId,
} from '../shared/agy-models.js';
import type { AgyModelOption, AgyModelsResponse } from '../shared/protocol.js';
import { bridgeLog, previewText, shortId } from './bridge-log.js';
import { BridgeDebugTelemetry } from './debug-telemetry.js';
import {
  buildChatKey,
  buildDiffPrompt,
  clearExpiredStaleBindingNotices,
  computeTurnRollback,
  dedupeChatBindings,
  isConversationBridgeEnabled,
  markConversationForceSync,
  normalizeBridgeState,
  predictDiffMode,
  resolveBoundChatKey,
  resolveRetryTarget,
  syncBridgeStateEnabled,
  type ConversationPromptState,
  type DiffPromptOptions,
  type RetryTargetSuccess,
} from './diff-engine.js';
import {
  escapeTavernTags,
  formatRetryUserInput,
} from './prompt-flattener.js';
import {
  applyPromptOverflowIfNeeded,
  arePluginDataDirsEquivalent,
  DEFAULT_MAX_INLINE_BYTES,
  PROMPT_OVERFLOW_DIR_NAME,
  sanitizeTurnToken,
  type OverflowChunkFile,
  type PromptOverflowResult,
} from './prompt-overflow.js';

/** SillyTavern 服务端插件 ID（与 URL 前缀一致）。 */
export const BRIDGE_PLUGIN_ID = 'agy-tavern-bridge';

/** 对 ST 暴露的模型名。 */
export const BRIDGE_MODEL = 'antigravity-gemini';

/** Bridge `/v1` 基础路径。 */
export const BRIDGE_V1_PATH = `/api/plugins/${BRIDGE_PLUGIN_ID}/v1`;

/** 门禁拒绝文案（红线 #3/#4，必须逐字稳定）。 */
export const GATE_CLOSED_MESSAGE =
  '[Antigravity Tavern Bridge] 拒绝请求：当前无 Antigravity 官方输入框触发的活跃对话槽位。本桥接仅限主对话单向闭环，请勿将翻译/总结等后台扩展指向本端点，请为该扩展单独配置外部 API。';

/**
 * 全量模式装配为空时的提示（酒馆既无 system 块也无任何对话条目）。
 *
 * 增量模式的 0 字节注入属于正常前进轮次，绝不走这里。
 */
const EMPTY_FULL_ASSEMBLY_MESSAGE =
  'SillyTavern 本轮未返回任何系统提示词与对话内容（提示词装配为空），请确认酒馆预设与角色卡已正确加载后重试';

/** `!go` 接力：直发型卡片（无正文）的简短模型指引。 */
export const CARD_ACTION_TRIGGER_PROMPT =
  '【人物卡接力触发】用户通过 SillyTavern 人物卡 UI 发起了生成请求并发送 !go 接力，请直接依据上方最新上下文与状态继续剧情，忽略 "!go" 指令本身。';

/**
 * `!go` 接力：草稿型卡片（有正文）的用户真实输入说明。
 *
 * Antigravity 原生气泡里只有 `"!go"`，因此必须把卡片实际提交的正文
 * 单独透传给模型；正文中的分区标签同样转义，避免破坏 XML 闭合。
 *
 * @param userInput 本轮真实用户输入（卡片正文 / 卡片正文 + 补充指令）。
 * @param heading 自定义标题（直发型卡片 + 补充指令时使用）。
 */
export function formatCardActionUserInput(
  userInput: string,
  heading = '【人物卡交互触发的本轮用户输入】',
): string {
  const content = escapeTavernTags(String(userInput ?? '').trim());
  if (!content) return '';
  return `${heading}\n${content}`;
}

/** 预设快照中预设名的最大长度（与前端采集口径一致）。 */
const PRESET_SNAPSHOT_MAX_NAME_LENGTH = 100;
/** 预设快照中单条目的 id / name 最大长度。 */
const PRESET_SNAPSHOT_MAX_ID_LENGTH = 80;
/** 预设快照中内容哈希的最大长度（16 位 hex，留出兼容余量）。 */
const PRESET_SNAPSHOT_MAX_HASH_LENGTH = 32;
/** 预设快照最多保留的条目数。 */
const PRESET_SNAPSHOT_MAX_ENTRIES = 200;

/**
 * 归一化浏览器上报的预设快照（Step 16）。
 *
 * 追踪负载来自页面上下文，必须按「零信任」重建：
 * - 只保留 `presetName` 与条目的 `id` / `name` / `contentHash`，
 *   预设正文永远不会进入服务端内存；
 * - 逐字段裁剪长度、按 `id` 去重、最多 {@link PRESET_SNAPSHOT_MAX_ENTRIES} 条；
 * - `name` 缺失时兜底取 `id`；`id` 或 `contentHash` 为空的条目直接丢弃；
 * - 预设名与条目都为空时返回 `undefined`（视为「本轮无预设信息」）。
 *
 * 本函数为纯函数：不修改入参，也不产生任何副作用。
 */
export function normalizePresetSnapshot(
  raw: unknown,
): PresetSnapshot | undefined {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const source = raw as { presetName?: unknown; entries?: unknown };

    const presetName =
      typeof source.presetName === 'string'
        ? source.presetName
            .replace(/[\r\n\t]+/g, ' ')
            .trim()
            .slice(0, PRESET_SNAPSHOT_MAX_NAME_LENGTH)
        : '';

    const entries: PresetEntrySummary[] = [];
    const seenIds = new Set<string>();
    if (Array.isArray(source.entries)) {
      for (const rawEntry of source.entries) {
        if (entries.length >= PRESET_SNAPSHOT_MAX_ENTRIES) break;
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
          continue;
        }
        const entry = rawEntry as {
          id?: unknown;
          name?: unknown;
          contentHash?: unknown;
        };
        const id =
          typeof entry.id === 'string'
            ? entry.id.replace(/[\r\n\t]+/g, ' ').trim().slice(0, PRESET_SNAPSHOT_MAX_ID_LENGTH)
            : '';
        const contentHash =
          typeof entry.contentHash === 'string'
            ? entry.contentHash
                .replace(/[\r\n\t]+/g, ' ')
                .trim()
                .slice(0, PRESET_SNAPSHOT_MAX_HASH_LENGTH)
            : '';
        if (!id || !contentHash) continue;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const name =
          (typeof entry.name === 'string'
            ? entry.name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, PRESET_SNAPSHOT_MAX_ID_LENGTH)
            : '') || id;
        entries.push({ id, name, contentHash });
      }
    }

    if (!presetName && entries.length === 0) return undefined;
    return { presetName, entries };
  } catch {
    return undefined;
  }
}

/** SillyTavern 的默认回环端口（无法从请求 / runtime.json 获取端口时的兜底）。 */
export const DEFAULT_ST_PORT = 8000;

function normalizePort(value: unknown): number {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 && numeric < 65536
    ? numeric
    : 0;
}

/**
 * 阶段 ① 的默认短等时长：无在线前端时挂起等待最多 30 秒。
 *
 * 仅当有在线前端（电脑或手机）时才会以 0ms 走原有快路径；裸构造函数默认
 * 为 0，保证既有单元测试仍在毫秒级结束，绝不会挂起 30 秒。
 */
export const DEFAULT_UI_WAIT_TIMEOUT_MS = 30_000;

/**
 * 阶段 ① 暂存原话的默认有效期（10 分钟）。
 *
 * 30 秒等待超时后把用户原话暂存在内存里，打开酒馆后发送 `!retry` 直接续发；
 * 过期即丢弃，绝不无限期保留用户输入。
 */
export const DEFAULT_DEFERRED_INPUT_TTL_MS = 10 * 60 * 1000;

/**
 * 阶段 ② 回复断联暂存的默认有效期（15 分钟）。
 *
 * 生成途中手机锁屏 / 切后台 / 浏览器被杀重开导致错失写回时，Bridge 保留该
 * 回复并轻量持久化，重连后按严格身份匹配自动补写回；到期即丢弃。
 */
export const DEFAULT_PENDING_WRITEBACK_TTL_MS = 15 * 60 * 1000;

/**
 * 双阶段顺序防乱：等待上一楼补写回 ACK 的上限（8 秒）。
 *
 * 前端重连后若同时存在「上一轮未确认的 pendingWriteback」与「新一轮
 * PREPARE_TURN」，必须先补写回上一楼再派发新一轮，保证楼层顺序严格正确。
 */
export const DEFAULT_WRITEBACK_FLUSH_TIMEOUT_MS = 8_000;

/** 回复补推的最小间隔（毫秒）：避免前端写盘期间被常规心跳重复触发。 */
export const PENDING_WRITEBACK_REDELIVER_INTERVAL_MS = 5_000;

/**
 * 探测本机可被局域网 / Tailscale / WireGuard 访问的 IPv4 地址。
 *
 * 纯函数，便于单元测试确定性注入：
 * - 兼容 Node 返回 `family === 'IPv4'` 或数字 `4`；
 * - 排除回环（`internal`）与 `169.254.*` 链路本地地址；
 * - 排序优先 `192.168.*` > `10.*` > `172.16-31.*` > 其它私网 / VPN；
 * - 去重后返回，绝不含任何用户可见文案。
 */
export function detectLanIpv4Addresses(): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();
  let interfaces: ReturnType<typeof os.networkInterfaces>;
  try {
    interfaces = os.networkInterfaces();
  } catch {
    return [];
  }
  for (const entries of Object.values(interfaces ?? {})) {
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry) continue;
      const family = entry.family as unknown;
      const isIpv4 = family === 'IPv4' || family === 4;
      if (!isIpv4) continue;
      if (entry.internal === true) continue;
      const address = String(entry.address ?? '').trim();
      if (!address) continue;
      if (address.startsWith('169.254.')) continue;
      if (seen.has(address)) continue;
      seen.add(address);
      collected.push(address);
    }
  }
  return collected.sort((left, right) => {
    const rankDiff = lanAddressRank(left) - lanAddressRank(right);
    if (rankDiff !== 0) return rankDiff;
    return left.localeCompare(right);
  });
}

/** 局域网地址排序权重：数值越小越优先展示。 */
function lanAddressRank(address: string): number {
  if (/^192\.168\./.test(address)) return 0;
  if (/^10\./.test(address)) return 1;
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(address)) return 2;
  return 3;
}

/** 正则元字符转义（分片文件名精确匹配用）。 */
function escapeRegExp(value: string): string {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 全角感叹号（U+FF01）与半角感叹号（U+0021）等价。
 *
 * 只规范化「一整个输入的开头单个感叹号」，绝不改动补充文本 / 正文里的
 * 任何全角标点与大小写（例如 `！GO 顺便观察四周！` → `!GO 顺便观察四周！`）。
 */
function withLeadingHalfwidthBang(input: string): string {
  const trimmed = String(input ?? '').trim();
  return trimmed.startsWith('\uFF01') ? `!${trimmed.slice(1)}` : trimmed;
}

/**
 * 无参数控制指令的规范化集合（小写、半角）。
 *
 * 只登记「整串精确命中」的指令；带补充文本的 `!go` 接力另行按正则判定，
 * 绝不把 `！google` / `！gogogo` 这类普通词误判成命令。
 *
 * `!initp` / `!initq` / `!open` 已彻底下线：它们不再是控制指令，而是按
 * 普通消息走既定桥接判定。
 */
const COMMAND_INPUT_SET = new Set([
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
 * 解析 SSE 可选的三态布尔 query（`1/true` / `0/false` / 缺失）。
 *
 * 与普通 `Boolean(value)` 不同，缺失必须保持 `undefined`，用于兼容
 * Step 12B 旧测试桩（未声明窗口类型时按「独立窗口」处理）。
 */
function parseOptionalBooleanQuery(value: unknown): boolean | undefined {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  return undefined;
}

/**
 * 构造独立酒馆窗口地址（Step 11.2 铁律：会话 ID 只能走 hash）。
 *
 * 查询字符串会破坏 SillyTavern 的 jQuery UI tabs，因此永远使用
 * `#agyConversationId=`，绝不生成 `?agyConversationId=`。
 */
export function buildTavernOpenUrl(
  port: number,
  conversationId: string,
): string {
  const safePort = normalizePort(port) || DEFAULT_ST_PORT;
  return `http://127.0.0.1:${safePort}/#agyConversationId=${encodeURIComponent(
    String(conversationId ?? '').trim(),
  )}`;
}

/**
 * `/prepare` 等待 ST 拼装提示词的默认主动超时（W1-NoTimeout：`0` = 不设主动超时）。
 *
 * 用户明确要求：桥接插件侧绝不再对「发送前的数据库召回」额外设置超时，
 * 彻底交给数据库插件自身的超时机制管理，避免桥接与数据库双重限制
 * 互相冲突把正常召回误杀在途中。
 *
 * 因此默认（未传 / 传 `0` / 传非正数）时**不创建任何定时器**，
 * `/prepare` 只能由三种真实事件结束：
 * 1. ST 正常到达的 `/v1/chat/completions`（零额外延迟放行）；
 * 2. 前端 `reportTurnError`（含 `AbortError`）触发的立即中止；
 * 3. 用户主动取消 / 关闭桥接。
 *
 * 仍可通过 `CoordinatorOptions.promptTimeoutMs` 传入**有限正数**覆写，
 * 仅供测试快速验证超时分支。
 */
export const DEFAULT_PROMPT_TIMEOUT_MS = 0;

/** 层栈水位提醒阈值（仅状态条温和提示，绝不自动清空历史）。 */
export const LAYER_WATERLINE_THRESHOLD = 30;

/**
 * `leaving` 会话切换过渡窗默认时长（毫秒，Step 13D-Fix2）。
 *
 * 旧会话已离开、宿主 2–3 秒后才上报新 `GET`。若用户切到的普通对话没有
 * 打开酒馆面板，则永远不会再有 `navigation` 到达；必须在窗口到期后
 * 主动落定为「无活跃会话」的干净状态，绝不让 UI 卡在「同步对话中…」。
 */
export const LEAVING_WINDOW_MS = 3_000;

/** 旧槽位判定为残留的阈值。 */
const STALE_TURN_MS = 120_000;

/**
 * 「下一回合触发来源」提示的有效期（5 分钟）。
 *
 * `!sync` / 面板重同步与真正下一条消息之间可能隔着任意时长的等待，
 * 该窗口既覆盖正常阅读停顿，又能防止过期提示污染很久之后的普通回合。
 */
const TRIGGER_SOURCE_HINT_TTL_MS = 300_000;

/** UI 心跳有效期。 */
const UI_HEARTBEAT_WINDOW_MS = 8_000;

/** SSE 保活间隔。 */
const SSE_KEEP_ALIVE_MS = 5_000;

/** SSE 断线补发环形缓冲大小。 */
const EVENT_BUFFER_SIZE = 20;

/** 人物卡暂存兜底键（未传 conversationId 时使用）。 */
export const DEFAULT_CARD_ACTION_KEY = '__default__';

/**
 * 人物卡暂存的酒馆聊天槽位键前缀。
 *
 * 暂存主维度跟随酒馆聊天（`characterName::chatId`）而不是 AGY 会话：
 * 同一个酒馆聊天里，无论在哪个 AGY 会话、未选会话态还是桥接关闭态捕获，
 * 之后切到任意新会话并 `!init` / `!initq` 绑定该聊天，`!go` 都能直接命中。
 *
 * 前缀 `chat::` 加固定分隔，保证与任意 AGY `conversationId` 以及
 * {@link DEFAULT_CARD_ACTION_KEY} 永不冲突。
 */
const CHAT_CARD_ACTION_SLOT_PREFIX = 'chat::';

/**
 * 人物卡暂存的内部记录形状。
 *
 * 在共享协议 {@link PendingCardAction} 之上追加 `chatKey`：
 * 记录该暂存是在哪个酒馆聊天捕获的，会话槽位命中时据此二次校验，
 * 绝不让另一个酒馆聊天的暂存串过来。仅服务端内存使用，绝不落盘。
 */
interface CardActionRecord extends PendingCardAction {
  /** 捕获时所在的酒馆聊天键（`characterName::chatId`）。 */
  chatKey?: string;
}

/**
 * `!go` 消费前的原始卡片捕获（含聊天身份）。
 *
 * 在共享协议 {@link PendingCardAction} 之上追加 `characterName` / `chatId` /
 * `chatKey`（直接使用协议里的 `PendingCardAction` 无法携带身份）。
 * 与 {@link CardActionRecord} 一样仅服务端内存使用，绝不落盘。
 */
interface ConsumedCardAction extends PendingCardAction {
  /** 消费时解析出的酒馆角色名。 */
  characterName?: string;
  /** 消费时解析出的酒馆聊天 ID。 */
  chatId?: string;
  /** 消费时解析出的酒馆聊天键（`characterName::chatId`）。 */
  chatKey?: string;
}

/**
 * 人物卡草稿文本长度上限（字符）。
 *
 * 超过时截断并保留前 100k 字符（内部换行与排版不变），防止异常长文本
 * 占用过多内存或污染注入提示词。
 */
const PENDING_CARD_ACTION_MAX_CHARS = 100_000;

/**
 * 「空 trigger 不得覆盖刚写入的非空 textarea 草稿」保护窗口（毫秒）。
 *
 * 直发型卡片通常在草稿捕获后极短时间内触发后台请求，若此时用空的
 * `trigger` 覆盖草稿，`!go` 就拿不到用户真正提交的内容。
 */
const PENDING_CARD_ACTION_TRIGGER_GUARD_MS = 2_000;

/**
 * 独立酒馆窗口在线标记文件名（Step 13D-Fix2）。
 *
 * 由本插件在独立窗口 SSE 连接 / 心跳时刷新，供 PreInvocation Hook 以
 * **零网络读取** 判断「现在是否有独立酒馆窗口在线」。只有在线时才允许
 * Hook 用 250ms 短超时上报活跃会话，从而保证普通开发对话默认零网络。
 */
const STANDALONE_PRESENCE_FILE = 'ui-standalone.json';

/** 独立窗口在线标记的新鲜期（毫秒）。 */
const STANDALONE_PRESENCE_FRESH_MS = 15_000;

/** 独立窗口在线标记的最小写入间隔（避免每次 3 秒心跳都写盘）。 */
const STANDALONE_PRESENCE_WRITE_INTERVAL_MS = 5_000;

/** 活跃槽位状态。 */
export type TurnState = 'idle' | 'awaiting_prompt' | 'awaiting_completion';

/** 最小 Express Request 形状（避免引入 @types/express 运行时依赖）。 */
export interface BridgeRequestLike {
  body?: Record<string, any>;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  socket: {
    remoteAddress?: string;
    localPort?: number;
    setNoDelay?: (noDelay?: boolean) => unknown;
  };
  on(event: string, listener: () => void): unknown;
}

/** 最小 Express Response 形状。 */
export interface BridgeResponseLike {
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  flushHeaders(): void;
  /** Express `compression` 中间件提供的立即刷出方法。 */
  flush?: () => void;
  write(chunk: string): boolean;
  end(chunk?: string): unknown;
  status(code: number): BridgeResponseLike;
  json(payload: unknown): unknown;
  readonly writableEnded: boolean;
  readonly destroyed: boolean;
  socket?: {
    remoteAddress?: string;
    localPort?: number;
    setNoDelay?: (noDelay?: boolean) => unknown;
  };
  on(event: string, listener: () => void): unknown;
  /** 卸载监听（`/prepare` 提前断连监听必须在放行后立即移除）。 */
  removeListener?(event: string, listener: () => void): unknown;
}

/** SSE 事件名。 */
export type BridgeEventType =
  | 'HELLO'
  | 'PREPARE_TURN'
  | 'TURN_COMPLETED'
  | 'TURN_ABORTED'
  | 'STATUS_UPDATE'
  | 'BACKGROUND_LLM_REJECTED'
  | 'HOOK_ALERT'
  /** 引擎模式热切换（Safe / ACP 两侧 SSE 同时广播）。 */
  | 'ENGINE_MODE_CHANGED';

interface SseEvent {
  eventId: number;
  type: BridgeEventType;
  ts: string;
  payload: unknown;
}

interface SseClient {
  id: number;
  /** 前端页面级唯一标识（无则由服务端分配 `sse-<id>`）。 */
  clientId: string;
  /** 宿主传入的 Antigravity 对话 ID（可为空）。 */
  conversationId: string;
  /** 该面板是否由宿主 iframe URL 显式绑定 conversationId。 */
  hostBound: boolean;
  /**
   * 是否由服务端显式重绑（`!init` / `!on` / 单主路由兜底）。
   *
   * 显式重绑后，过期心跳携带的旧 conversationId 不得再把面板抢回旧会话。
   */
  explicitlyBound: boolean;
  /** 是否为独立 Edge/PWA 窗口（Step 13B：允许跨旧 hash 服务当前活跃会话）。 */
  standaloneWindow?: boolean;
  visible: boolean;
  hasOpenChat: boolean;
  generating: boolean;
  apiConnected: boolean;
  characterName: string;
  chatId: string;
  /** 最近一次心跳上报的角色卡头像文件名（Step 17 换新会话的头像继承来源）。 */
  avatar?: string;
  /** 最近一次心跳/追踪上报的原始 `context.chat.length`（Step 11.6 兜底）。 */
  chatLength?: number;
  /**
   * 酒馆前端是否已声明冷启动就绪（Step 16 稳定性修复）。
   *
   * `undefined` / `true` 视为已就绪（旧客户端兼容）；显式 `false` 表示
   * SillyTavern 刚热重启、前端仍在加载页或等待自动恢复聊天。
   */
  appReady?: boolean;
  connectedAt: number;
  lastHeartbeatAt: number;
  lastHeartbeatSeq: number;
  res: BridgeResponseLike;
  keepAlive: NodeJS.Timeout;
  /** 本条连接上是否还没做过「重连后首次心跳」回复补推（仅内存）。 */
  writebackProbePending?: boolean;
  /**
   * 该连接是否来自局域网 / 远程客户端（非回环来源）。
   *
   * 为 true 时该客户端必须按「自己当前打开的酒馆聊天」反查绑定会话，
   * 绝不跟随 PC 桌面侧的 `activeAgyConversationId`，也绝不接收 PC 焦点
   * 切换类广播，从根上消除手机被刷新成「他绑 / 待机」的串台现场。
   */
  remoteLan?: boolean;
}

interface PendingCompletion {
  isStream: boolean;
  model: string;
  res: BridgeResponseLike;
  keepAlive: NodeJS.Timeout | null;
  done: boolean;
}

/**
 * 补推回复所需的最小客户端视图。
 *
 * 真实对象始终是 {@link SseClient}；这里放宽为结构化类型，让 `LeaderAwareBridgeCoordinator`
 * 的最小客户端视图也能直接复用同一套补推逻辑。
 */
export interface WritebackClientView {
  clientId: string;
  hasOpenChat: boolean;
  generating: boolean;
  chatId: string;
  characterName: string;
  res: BridgeResponseLike;
  /**
   * 本条 SSE 连接上是否还没做过「重连后首次心跳」补推。
   *
   * 建连时置为 true，首次带 `hasOpenChat` 的心跳消费后置为 false；
   * 该次补推忽略 5 秒节流，保证手机重连后立刻拿回断联期间完成的回复。
   */
  writebackProbePending?: boolean;
}

/**
 * 阶段 ① 暂存的用户原话（仅内存，绝不写入 bridge-state.json）。
 *
 * 30 秒等待超时仍无前端上线时登记；打开酒馆后发送 `!retry` 直接消费，
 * 因为该原话**从未成功发送过**，所以绝不回滚上一轮已完成的楼层。
 */
interface DeferredUserInput {
  conversationId: string;
  /** 用户当时的原始输入（已做完 `!go` / `!retry` 的有效输入归一化）。 */
  userInput: string;
  /** 暂存时刻（毫秒时间戳）。 */
  savedAt: number;
  /** 过期时刻（毫秒时间戳），到期自动丢弃。 */
  expiresAt: number;
  /** 暂存来源：普通消息 / 超时前正在消费的 `!retry`（仅诊断用）。 */
  source: 'message' | 'retry' | 'card_action';
}

/** 等待前端主控上线的挂起项（事件唤醒，绝无粗粒度轮询）。 */
interface UiLeaderWaiter {
  conversationId: string;
  resolve: (client: SseClient | null) => void;
  /** 定时器句柄（到期解析为 null）。 */
  timer: NodeJS.Timeout | null;
}

/** 等待上一楼补写回 ACK 的挂起项（阶段 ② / 模块 4）。 */
interface WritebackAckWaiter {
  conversationId: string;
  resolve: (acked: boolean) => void;
  timer: NodeJS.Timeout | null;
}

/**
 * 持久化的压缩锚点字段（Worker 1 通过 `/prepare` 透传）。
 *
 * 以结构化类型的形式声明在本地，避免触碰 `src/shared/protocol.ts`
 * （其它并发 Worker 正在编辑该文件）。
 */
interface CompactionAnchorState {
  /** `transcript.jsonl` 中最新一条 `CHECKPOINT` 行的唯一标识。 */
  lastSeenCompactionId?: string;
  /** `transcript.jsonl` 中 `CHECKPOINT` 的总条数。 */
  lastSeenCompactionCount?: number;
}

/** `ConversationPromptState` + 压缩锚点的组合视图（仅本文件内部使用）。 */
type CompactionAwareConversationState = ConversationPromptState &
  CompactionAnchorState;

/** 本轮尚未落盘的压缩锚点（只有 `/complete` 成功时才提交）。 */
interface ActiveTurnCompactionAnchor extends CompactionAnchorState {
  /** 本轮 `/prepare` 收到的原始 `latestCompactionId`（未收到则为空串）。 */
  latestCompactionId: string;
  /** 本轮 `/prepare` 收到的 `compactionCount`（未收到则为 0）。 */
  compactionCount: number;
  /** 本轮是否触发了「检测到 /compact → 全量无损重建」。 */
  triggeredFullRebuild: boolean;
}

interface ActiveTurn {
  turnToken: string;
  conversationId: string;
  /** 唯一负责执行本轮 UI 的客户端（其余面板不得中断本回合）。 */
  leaderClientId: string;
  userInput: string;
  state: 'awaiting_prompt' | 'awaiting_completion';
  createdAt: number;
  /** 本轮执行面板的聊天 ID / 角色名（随 TURN_COMPLETED 广播给其它面板）。 */
  chatId: string;
  characterName: string;
  /** `PreInvocation` 上报的 transcript 步数锚点。 */
  initialNumSteps: number;
  /** `/prepare` 阶段已弹出的层数（任意深度回退 / `!retry`）。 */
  poppedLayers: number;
  /** `/prepare` 要求酒馆截断到的原始 chat 长度（null 表示无需回退）。 */
  rollbackToChatLength: number | null;
  /** 是否由 `!retry` 触发（绝不把 `"!retry"` 写入酒馆或透传给 Gemini）。 */
  isRetry?: boolean;
  /** `!retry` 提取出的原用户台词 / `!go` 接力的真实卡片输入。 */
  effectiveUserInput?: string;
  /**
   * 本回合是否为**并行 Swipe 重抽**（保留原楼层为 `1/N`、把新回复写到 `N/N`）。
   *
   * 为 true 时：绝不删酒馆楼层（不下发 `rollbackToChatLength`）、
   * `PREPARE_TURN` 载荷带 `generateMode: 'swipe'`，且新栈顶层复用原栈顶层的
   * `stChatLengthBefore` / `stChatLengthAfter`。
   */
  isParallelSwipe?: boolean;
  /** 上一版并行 Swipe 次数（新栈顶层写入 `previousSwipeCount + 1`）。 */
  previousSwipeCount?: number;
  /**
   * 情况 C：AGY 撤回了栈顶层，但玩家在酒馆里选中了历史 swipe（如 `2/3`）
   * 继续发下一句 —— 绝不删酒馆楼层，改为补回所选版本正文与增量哈希。
   */
  preserveSwipedTopLayer?: boolean;
  /**
   * 被重抽轮 / 本轮的**真实用户台词**（绝不含 `"!retry"`）。
   *
   * 用于在 `handleChatCompletions` / `handleComplete` 确保栈顶层的
   * `userInput` 始终保存原用户台词，支持连续点 `>` 3 次、10 次都能取回。
   */
  retryOriginalUserInput?: string;
  /** `!retry` 计算层回退时使用的步数（弹出被重抽层）。 */
  retryRollbackSteps?: number;
  /** 是否由 `!go` 人物卡接力触发。 */
  isCardAction?: boolean;
  /**
   * 本轮 `!go` 消费前的**原始**卡片捕获快照（含 `kind` / `text` / `source` /
   * `characterName` / `chatId` / `chatKey`，绝不包含 `!go` 后的补充文本）。
   *
   * 用途：
   * - 中途停止 / 取消未落层时原样恢复到 `pendingCardActions`；
   * - 正常落层时写入层快照 `cardAction`，供事后撤回该楼层重发 `!go` 还原。
   */
  consumedCardAction?: ConsumedCardAction;
  /** `!go` 接力来源是否为直发型卡片（`trigger` 暂存）。 */
  isCardActionTrigger?: boolean;
  /**
   * 是否仅触发生成、不写入新用户消息（直发型卡片 `!go` 接力）。
   *
   * 为 true 时前端绝不向 `#send_textarea` 注入内容，直接以当前 `chat[]`
   * 尾部触发原生 Generate。
   */
  isTriggerOnly?: boolean;
  /**
   * 浏览器在 `context.generate('normal')` 前上报的原始 `context.chat.length`。
   *
   * Step 11.6：这是本轮层快照 `stChatLengthBefore` 的唯一权威来源，
   * 包含数据库插件等 1-to-N 额外楼层。
   */
  stChatLengthBefore?: number;
  /**
   * 浏览器 `calling_generate` 追踪上报的活跃 OpenAI 预设摘要快照。
   *
   * Step 16：仅保存在内存（不落盘、不回写酒馆），随本轮
   * `/v1/chat/completions` 透传给 `buildDiffPrompt`，让服务端能够
   * 无感感知用户停用 / 修改 / 切换预设。
   */
  presetSnapshot?: PresetSnapshot;
  /** 由 `/v1/chat/completions` 暂存，仅在正常完成时原子落盘。 */
  pendingConversationState: ConversationBridgeState | null;
  /** 本轮实际使用的 Diff 模式（日志/状态观测用）。 */
  diffMode: 'full' | 'incremental' | null;
  promptTimer: NodeJS.Timeout | null;
  /**
   * 召回期间主控断连的宽限自动中止计时器（Task 18 模块 1B，仅内存）。
   *
   * 只有 `state === 'awaiting_prompt'` 且主控客户端**全部** SSE 连接断开时
   * 才会启动；同名客户端重新连上并在原聊天继续生成 / 进入
   * `awaiting_completion` 时必须立刻清除，绝不误杀正常重连。
   */
  disconnectAbortTimer?: ReturnType<typeof setTimeout> | null;
  resolvePrepare: ((response: PrepareResponse) => void) | null;
  pendingCompletion: PendingCompletion | null;

  /* ---- Step 15：调试遥测分段计时（纯内存，绝不影响主链路） ---- */

  /** 回合开始时刻（`/prepare` 分配槽位，与 `createdAt` 同步）。 */
  turnStartedAt: number;
  /** 回合触发来源（normal / card_go / retry / sync）。 */
  triggerSource: TurnTriggerSource;
  /** ST 提示词到达（`/v1/chat/completions` 放行）时刻。 */
  promptReceivedAt: number | null;
  /** Stop Hook `/complete` 到达时刻。 */
  completeReceivedAt: number | null;
  /** SSE 回写完成时刻。 */
  writebackDoneAt: number | null;
  /** 本轮已被 PreToolUse 放行读取的溢出分片数。 */
  overflowChunksRead: number;
  /**
   * 本轮未去重的分片读取命中数（含重复读取 / 大小写差异）。
   *
   * `PreToolUse` 上报只携带路径，同一分片被重复读取时会重复计数；
   * `/complete` 时用 `stop.ts` 的去重统计兜底，二者取大即可自愈。
   */
  overflowChunksReadHits: number;
  /** 已写入遥测的回合记录 ID（null 表示尚未落库）。 */
  debugRecordId: number | null;

  /* ---- Item 4：/compact 压缩锚点（本轮未落盘，/complete 成功才提交） ---- */

  /** 本轮 `/prepare` 收到的原始 `latestCompactionId`。 */
  compactionLatestId: string;
  /** 本轮 `/prepare` 收到的 `compactionCount`。 */
  compactionCount: number;
  /** 本轮是否检测到新的 `CHECKPOINT` 并强制全量无损重建。 */
  compactionRebuild: boolean;
  /**
   * 本轮 `/prepare` 收到的 Hook 侧 `<PLUGIN_DATA>`（容器路径解耦）。
   *
   * 与当前 `pluginDataDir` 不等价时，提示词分片改由 Hook 在宿主机落盘。
   */
  hookPluginDataDir?: string;
  /** 本轮 `/prepare` 收到的 Hook 侧中性溢出缓存根目录（Step 2.1）。 */
  hookOverflowCacheDir?: string;

  /** 酒馆本轮传入的消息条数（诊断用）。 */
  debugRawMessageCount?: number;
  /** 酒馆原始提示词 UTF-8 字节数（诊断用）。 */
  debugRawPromptBytes?: number;
  /** 最终注入 `systemMessage` 的 UTF-8 字节数（诊断用）。 */
  debugInjectedPromptBytes?: number;
  /** 本轮新增注入的 system 段落数（诊断用）。 */
  debugAddedSystemBlocks?: number;
  /** 本轮跳过的既有 system 段落数（诊断用）。 */
  debugSkippedSystemBlocks?: number;
  /** 提示词溢出分片总数（诊断用）。 */
  debugOverflowChunkCount?: number;
  /** 溢出时内联字节数（诊断用）。 */
  debugOverflowInlineBytes?: number;
  /** 溢出前提示词总字节数（诊断用）。 */
  debugOverflowTotalBytes?: number;
}

/** `/prepare` 返回给 Hook 的行动指令。 */
export interface PrepareResponse {
  action: 'passthrough' | 'inject' | 'block';
  systemMessage?: string;
  /** action=block 时的纯文本提示（零 Token 渲染，禁止 Markdown 标记）。 */
  message?: string;
  /** 旧版 Hook 兼容字段；Step 12B 起与 `message` 一样只包含纯文本。 */
  userMarkdown?: string;
  turnToken?: string;
  /**
   * Launcher 尚未完成改名时，交给 Hook 用官方环境变量补做的目标标题。
   *
   * 仅在确有未完成的内存待改名标记时出现；Hook 侧静默执行、失败忽略。
   */
  pendingRenameTitle?: string;
  /**
   * 容器分片落盘载荷（与 `systemMessage` 正交）。
   *
   * 只有当 Hook 上报的 `hookPluginDataDir` 与服务端 `pluginDataDir` 指向不同
   * 挂载路径时才下发：此时服务端不写本机磁盘，改由 Hook 在宿主机落盘。
   */
  overflowChunks?: Array<{ fileName: string; content: string }>;
  /** Step 2.4：服务端宣告该会话是否属于已开启桥接会话。 */
  bridgeSession?: boolean;
  /** Step 2.4：该会话是否因左右不一致处于自动暂停态。 */
  pausedByMismatch?: boolean;
}

/** Step 2.2：通用预约开档默认 TTL（5 分钟）。 */
export const DEFAULT_PENDING_BIND_TTL_MS = 5 * 60_000;

/** `/complete` 响应。 */
export interface CompleteResponse {
  ok: boolean;
  /** 是否与当前活跃回合的 conversationId 匹配。 */
  matched?: boolean;
  messageIndex?: number;
  error?: string;
  /** Step 2.3：命中已结算 turnToken 的幂等重复提交。 */
  duplicate?: boolean;
  /**
   * 本回合被完整跳过（未写回 SillyTavern）。
   *
   * `skipped=true` 时 Bridge 未向 SillyTavern 推送任何消息、未新增层快照，
   * Stop Hook 只需静默退出。
   *
   * 合规硬化（2026-12-01）后，服务端不再注入任何会诱导模型执行
   * shell 命令或提权沙箱的一次性改名回合，因此本字段与 `reason`
   * 仅作为协议兼容位保留，正常链路恒不返回。
   */
  skipped?: boolean;
  /** 跳过原因（协议兼容位；正常情况下不返回）。 */
  reason?: string;
}

/** UI 心跳状态。 */
export interface UiPresence {
  characterName: string;
  chatId: string;
  generating: boolean;
  /** ST 官方 Connect 探测是否成功（`.online_status_indicator.success`）。 */
  apiConnected: boolean;
  /** 最近一次心跳是否明确上报「酒馆已打开聊天」（Step 13D-Fix2）。 */
  hasOpenChat?: boolean;
  /**
   * 最近一次心跳上报的角色卡头像文件名（Step 17）。
   *
   * 仅用于「✨ 换新会话」建档后继承头像，保证重开面板时身份恢复不丢；
   * 缺省视为未上报，绝不覆盖既有值。
   */
  avatar?: string;
  /**
   * 末尾非 system 消息是否为助手楼层（并行 Swipe 与情况 C 的判定依据）。
   *
   * 仅在心跳显式传入时更新，缺省保持 `undefined`（旧客户端 100% 向后兼容）。
   */
  tailIsAssistant?: boolean;
  /** 末尾助手楼层当前的并行 swipe 总数（无或非助手时缺省）。 */
  tailSwipeCount?: number;
  /** 末尾助手楼层当前选中的 0-based `swipe_id`（无或非助手时缺省）。 */
  tailSwipeIndex?: number;
}

export interface CoordinatorOptions {
  /** `<PLUGIN_DATA>`。 */
  pluginDataDir: string;
  /** `<PLUGIN_DATA>/tavern-data`（`--dataRoot`）。 */
  tavernDataDir: string;
  /** 回环通讯密钥（仅服务端持有）。 */
  bridgeSecret: string;
  /**
   * 后台 LLM 拦截通知的 SSE 冷却窗口（毫秒），默认 60s。
   *
   * 冷却期内仍返回 HTTP 400 并累计计数，但不重复广播，避免后台插件轰炸前端。
   */
  backgroundRejectCooldownMs?: number;
  /**
   * `/prepare` 等待 ST 拼装提示词的主动超时（毫秒），默认 {@link DEFAULT_PROMPT_TIMEOUT_MS}（0）。
   *
   * - 未传入 / 传入 `0` / 传入非正数 → **不启用**主动定时超时（交给数据库自身
   *   超时机制、ST 正常放行、前端 `reportTurnError` 或用户取消来结束）；
   * - 仅显式传入有限正数时按该毫秒数启用定时超时，仅供测试快速验证超时分支。
   */
  promptTimeoutMs?: number;
  /**
   * `leaving` 会话切换过渡窗时长（毫秒），默认 {@link LEAVING_WINDOW_MS}。
   *
   * 测试可覆写成极小值以快速验证「无新导航到达时自动落定」分支。
   */
  leavingWindowMs?: number;
  /**
   * SillyTavern 回环端口兜底值（可选）。
   *
   * 真实请求优先使用 `req.socket.localPort`；直接调用协调器（单元测试）时可
   * 通过该字段或 `handlePrepare(body, localPort)` 注入随机端口。
   */
  stPort?: number;
  /**
   * SillyTavern 聊天目录（`<dataRoot>/default-user/chats`），Step 14-Fix9。
   *
   * 仅用于「绑定聊天文件是否已被删除」的保守检查：缺省依次尝试
   * `tavernDataDir/default-user/chats` 与 `pluginDataDir/tavern-data/default-user/chats`。
   * 单元测试可注入 os.tmpdir() 下的临时目录，绝不触碰真实 PLUGIN_DATA。
   */
  chatsDir?: string;
  /**
   * Antigravity 应用数据目录（包含 `conversations/` 与 `brain/`），Step 14-Fix9。
   *
   * 缺省只在标准 `.../antigravity/plugin_data/<plugin>` 布局下解析为
   * `plugin_data` 的父目录；无法确定时**绝不**执行 AGY 会话清理。
   */
  agyAppDataDir?: string;
  /**
   * 失效绑定定时巡检周期（毫秒），默认 5 分钟；`0` 表示关闭周期巡检。
   *
   * 启动时仍会同步巡检一次持久化的 `bridge-state.json`。
   */
  stalePruneIntervalMs?: number;
  /**
   * 无在线前端时 `/prepare` 的短等时长（毫秒），默认 `0`。
   *
   * - 裸构造函数默认 `0`：既有单元测试仍在毫秒级结束，绝不挂起；
   * - 生产 `init(router)` 显式传入 {@link DEFAULT_UI_WAIT_TIMEOUT_MS}（30 秒），
   *   并支持环境变量 `AGY_TAVERN_UI_WAIT_TIMEOUT_MS` 覆盖；
   * - 为 `0` 时保持原有无面板提示文案不变。
   */
  uiWaitTimeoutMs?: number;
  /** 阶段 ① 暂存原话的有效期（毫秒），默认 {@link DEFAULT_DEFERRED_INPUT_TTL_MS}。 */
  deferredInputTtlMs?: number;
  /** 阶段 ② 回复断联暂存的有效期（毫秒），默认 {@link DEFAULT_PENDING_WRITEBACK_TTL_MS}。 */
  pendingWritebackTtlMs?: number;
  /** 双阶段顺序防乱：等待上一楼补写回 ACK 的上限（毫秒），默认 8 秒。 */
  writebackFlushTimeoutMs?: number;
  /**
   * 局域网地址探测注入点（仅测试用）。
   *
   * 缺省使用 {@link detectLanIpv4Addresses}；注入后 `!status` 与超时提示
   * 的局域网地址展示完全确定性，绝不依赖当前机器的真实网卡。
   */
  lanHostsProvider?: () => string[];
  /**
   * 读取 AGY 官方对话标题的实现（默认走 Launcher 本机回环代理端点）。
   *
   * 缺省时完全不发起任何网络调用；返回值只用于展示与落盘缓存，
   * 绝不参与任何绑定 / 开关判定。
   */
  fetchConversationTitle?: (conversationId: string) => Promise<string | null>;
  /**
   * 读取 AGY 官方对话标题的**细粒度**信息（区分手动改名与模型摘要）。
   *
   * 缺省时不注入；此时 {@link fetchConversationTitle} 保持 100% 原有行为，
   * 也绝不会触发存量会话的补改名（旧的纯读取刷新语义不变）。
   */
  fetchConversationTitleInfo?: (
    conversationId: string,
  ) => Promise<ConversationTitleInfo | null>;
  /**
   * 写入 AGY 官方对话标题的实现（默认走 Launcher 本机回环代理端点）。
   *
   * 返回 `true` 表示官方服务已确认写入；缺省实现恒为 `false`，
   * 此时保留内存「待改名」标记交由 Hook 兜底。
   */
  renameConversationTitle?: (
    conversationId: string,
    title: string,
  ) => Promise<boolean>;
  /**
   * 同步探测桌面 Launcher 标题代理当前是否可用（纯只读、零副作用）。
   *
   * 生产环境 `renameConversationTitle` 恒为 async 包装函数（内部懒解析
   * `launcherPort`）；无头 Linux 模式下 `launcherPort === 0`，必须靠本回调
   * 精确判定桌面代理不可用，绝不在判定函数里盲调 `renameConversationTitle`。
   */
  isLauncherTitleProxyAvailable?: () => boolean;
  /** 对话标题刷新的最短间隔（毫秒），默认 {@link DEFAULT_TITLE_REFRESH_TTL_MS}。 */
  titleRefreshTtlMs?: number;
  /**
   * 召回期间主控断连的宽限自动收敛窗口（毫秒），默认
   * {@link DEFAULT_DISCONNECT_ABORT_GRACE_MS}（5 秒）。
   *
   * 传入 `0` 或负数时**禁用**宽限自动中止（保持旧行为：只等前端心跳 /
   * `/complete` 自己收口）。
   */
  disconnectAbortGraceMs?: number;
  /**
   * Step 3：创建空白 AGY 会话（可选，由 Launcher 代理或 CLI cli-ls-creds 直连提供）。
   *
   * 第二个参数向后兼容地携带 `sourceConversationId`：Launcher 据此只读取
   * **该会话自身**的权威元数据来确定性解析同名项目的 `projectId`（绝不猜测
   * 最近活跃会话）。调用方**绝不传入任何 prompt**，因此是一次 0 Token 空白建档。
   */
  createConversation?: (
    title?: string,
    options?: {
      sourceConversationId?: string;
      /** 新建会话锁定的模型 ID（`''` / 缺省表示跟随 Antigravity 默认）。 */
      model?: string;
    },
  ) => Promise<{ ok: boolean; conversationId?: string; error?: string } | null>;
  /** Step 3：拉取 AGY 会话列表（供面板选择绑定空白会话）。 */
  listConversations?: () => Promise<ConversationSummaryItem[] | null>;
  /**
   * 拉取当前账号真实可用的模型列表（`agy models`）。
   *
   * 生产环境由 Server Plugin 注入：桌面 Launcher 代理可用时优先走
   * `GET /_launcher/models`，无头 / 远端 ST 时在本机带 10 分钟缓存直连 CLI。
   * 缺省时 {@link BridgeCoordinator.handleListModels} 返回不可用（绝不 throw）。
   */
  fetchModels?: (options?: {
    refresh?: boolean;
  }) => Promise<AgyModelsResponse | null>;
  /**
   * 模型列表内存缓存有效期（毫秒），默认 {@link DEFAULT_AGY_MODELS_CACHE_TTL_MS}。
   *
   * 传入非正数表示禁用缓存（每次请求都真的重新拉取）。
   */
  modelsCacheTtlMs?: number;
  /** Step 3：酒馆 → AGY 改名防抖时长（毫秒，默认 400ms）。 */
  titleSyncDebounceMs?: number;
  /**
   * @deprecated AGY → 酒馆反向标题轮询已停用，本字段仅为兼容旧调用方保留，
   * 传任何值都不会启动任何定时器（`isTitlePollingActive()` 恒为 `false`）。
   */
  titlePollIntervalMs?: number;
  /**
   * 对外暴露的 `/v1` 端口提供者（可选，#10）。
   *
   * 生产由 `index.ts` 注入 {@link resolveEffectiveV1Port}：插件启动「仅回环的
   * `/v1` 监听器」后，所有 `bridgeV1Url` 必须指向它；未启动 / 缺省时恒为
   * `0`，回落到 `req.socket.localPort`（既有行为逐字不变）。
   */
  resolveV1Port?: (fallbackPort: number) => number;
}

/** Step 12A 命名兼容：与 {@link CoordinatorOptions} 完全一致。 */
export type BridgeCoordinatorOptions = CoordinatorOptions;

/** 后台 LLM 拦截默认冷却窗口（60 秒）。 */
export const DEFAULT_BACKGROUND_REJECT_COOLDOWN_MS = 60_000;

/**
 * AGY 官方对话标题刷新的最短间隔（15 秒）。
 *
 * 心跳每 3 秒一拍，若每次都去官方服务取标题会把一条极轻的心跳链路放大成
 * 持续网络请求；这里用内存短 TTL 节流，既让用户手动改名后能自动同步，
 * 又保证心跳绝不因此变慢。
 */
export const DEFAULT_TITLE_REFRESH_TTL_MS = 15_000;

/** 新建会话全局默认模型的内存缓存有效期（10 分钟，与 Launcher 完全一致）。 */
export const DEFAULT_AGY_MODELS_CACHE_TTL_MS = 600_000;

/** 官方模型 ID 的合法形状：无空白字符、长度 ≤ 128。 */
const SELECTED_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * 归一化全局默认模型 ID（`''` 表示跟随 Antigravity 默认）。
 *
 * 去首尾空白；空串直接返回空串；仅保留合法形状的模型 ID，非法值一律返回
 * 空串——绝不把脏值写进 `bridge-state.json`、更不会透传给 `CreateConversation`。
 */
export function normalizeSelectedModel(raw: unknown): string {
  return normalizeAgyModelId(raw);
}

/** 判定单个字符串是否是合法模型 ID（供路由层做形状校验）。 */
export function isSelectableModelId(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  return value.length > 0 && value.length <= 128 && SELECTED_MODEL_PATTERN.test(value);
}

/**
 * 召回期间主控断连的宽限自动收敛窗口（毫秒，Task 18 模块 1B）。
 *
 * `activeTurn.state === 'awaiting_prompt'` 时主控酒馆面板的 SSE 断开，
 * 若 5 秒内没有在原聊天恢复生成（重连回原聊天并 `generating === true`，
 * 或已进入 `awaiting_completion`），服务端自动 `abortTurn`：解除 AGY 的死等、
 * 返回 0 Token 的清晰提示、记录回退游标，并恢复 `!go` 卡片暂存 /
 * 写入 `!retry` 原话暂存。传入 `0` 或负数时禁用宽限自动中止。
 */
export const DEFAULT_DISCONNECT_ABORT_GRACE_MS = 5_000;

/**
 * 判定前端上报的 `POST /ui/turn-error` 是否属于「浏览器主动中止」。
 *
 * 覆盖三类真实来源：
 * - 显式标记：`body.aborted === true` / `body.browserAbort === true`；
 * - Chrome 卸载期的标准 AbortError 文案（`signal is aborted without reason`）；
 * - 第三方改写过的 `AbortError` / `The operation was aborted` 文案。
 *
 * 只做只读判定，绝不修改任何状态。
 */
function isBrowserAbortTurnError(
  body: Record<string, any>,
  message: string,
): boolean {
  if (body?.aborted === true || body?.browserAbort === true) return true;
  return /signal is aborted|AbortError|aborted/i.test(String(message ?? ''));
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * 读取会话已绑定的酒馆身份键（Step 13B）。
 *
 * 空字符串与历史遗留的 `::` 都视为「待首次绑定」。优先按
 * `characterName + chatId` 现场计算，确保旧版文件即使 `chatKey` 缺失/过期
 * 也不会误判为已绑定。实现与 `diff-engine` 的启动自愈共用同一口径。
 */
function boundChatKeyOf(
  conversation:
    | Pick<ConversationBridgeState, 'characterName' | 'chatId' | 'chatKey'>
    | null
    | undefined,
): string {
  return resolveBoundChatKey(conversation);
}

/** 酒馆当前 UI 的观测结果（`known=false` 表示从未收到明确上报）。 */
export interface CurrentStPresence {
  known: boolean;
  characterName: string;
  chatId: string;
  /** `characterName::chatId`；欢迎页 / 无打开聊天时为空字符串。 */
  chatKey: string;
}

/** 读取会话 `updatedAt` 的毫秒时间戳；缺失 / 非法一律视为最旧（0）。 */
function conversationUpdatedAtMs(
  conversation:
    | Pick<ConversationBridgeState, 'updatedAt'>
    | null
    | undefined,
): number {
  const parsed = Date.parse(String(conversation?.updatedAt ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 会话身份不一致时的纯文本原因（绝不包含 Markdown 标记与方位词）。 */
const MISMATCH_REASON_WELCOME = '酒馆当前停留在欢迎页（尚未打开聊天）';
const MISMATCH_REASON_OTHER_CHAT = '酒馆当前聊天与已绑定聊天不一致';

/** `/prepare` 二次兜底的 0 Token 纯文本提示（无具体绑定目标时的兜底）。 */
const PREPARE_MISMATCH_MESSAGE =
  '⚠️ 当前会话与酒馆对话不一致，已自动暂停桥接以防止串台。请切回原酒馆对话自动恢复，或点击桥接开关改绑到当前对话。';

/**
 * 构造 `/prepare` 不一致拦截的具体纯文本提示（Step 13D）。
 *
 * 有绑定目标时明确指出「角色名 / 聊天 ID」，让用户一眼知道该切回哪个酒馆
 * 对话；禁止任何 Markdown 标记，保持零 Token 明文渲染。
 */
function buildPrepareMismatchMessage(
  conversation:
    | Pick<ConversationBridgeState, 'characterName' | 'chatId'>
    | null
    | undefined,
): string {
  const characterName = String(conversation?.characterName ?? '').trim();
  const chatId = String(conversation?.chatId ?? '').trim();
  const target =
    characterName && chatId
      ? `「${characterName} / ${chatId}」`
      : characterName
        ? `「${characterName}」`
        : '';
  if (!target) return PREPARE_MISMATCH_MESSAGE;
  return `⚠️ 当前会话与酒馆对话不一致，已自动暂停桥接以防止串台。本会话对应${target}，请切回该酒馆对话自动恢复，或点击桥接开关改绑到当前对话。`;
}

/**
 * 单主节点排序：可见 > 有打开聊天 > API 已连接 > 空闲
 * > 后挂起的新面板（connectedAt 降序） > 最近心跳降序。
 *
 * 心跳只用于同连接时间下的兜底，绝不让 3 秒心跳抖动把主节点抢回后台旧面板。
 */
function compareLeaderCandidates(a: SseClient, b: SseClient): number {
  const visibleDiff = Number(b.visible) - Number(a.visible);
  if (visibleDiff !== 0) return visibleDiff;

  const openChatDiff = Number(b.hasOpenChat) - Number(a.hasOpenChat);
  if (openChatDiff !== 0) return openChatDiff;

  const apiDiff = Number(b.apiConnected) - Number(a.apiConnected);
  if (apiDiff !== 0) return apiDiff;

  const idleDiff = Number(a.generating) - Number(b.generating);
  if (idleDiff !== 0) return idleDiff;

  const connectedDiff = b.connectedAt - a.connectedAt;
  if (connectedDiff !== 0) return connectedDiff;

  const heartbeatDiff = b.lastHeartbeatAt - a.lastHeartbeatAt;
  if (heartbeatDiff !== 0) return heartbeatDiff;

  return a.id - b.id;
}

/* ------------------------------------------------------------------ *
 * Step 14-Fix9：失效绑定巡检 / 诊断日志 / 目录解析
 * ------------------------------------------------------------------ */

/** 失效绑定定时巡检周期（5 分钟，无活跃 SSE 时的默认值）。 */
const STALE_BINDING_PRUNE_INTERVAL_MS = 5 * 60_000;

/**
 * 有活跃 SSE 时的失效绑定巡检周期（10 秒，准实时清理已删会话）。
 *
 * 巡检本身只做微秒级本地 `fs.existsSync` / `readdirSync` 判定，绝不发起
 * 网络请求，因此 10 秒一次也完全无压力；只有在最后一条 SSE 断开后才回到
 * 5 分钟的低频兜底，避免空转。
 */
const ACTIVE_STALE_BINDING_PRUNE_INTERVAL_MS = 1_500;

/**
 * AGY 会话「疑似已删除」所需的最短静默期（5 分钟）。
 *
 * 只有持久化快照的 `updatedAt` 早于该窗口、且当前没有任何在线 SSE 面板 /
 * 活跃回合使用它时，才允许进入删除判定，绝不在会话刚创建时误判。
 */
const STALE_AGY_CONVERSATION_MIN_IDLE_MS = 5 * 60_000;

/** 全局 UI 失效提示在内存中的保留时长（10 分钟）。 */
const GLOBAL_STALE_NOTICE_TTL_MS = 10 * 60_000;

/** 聊天文件存在性检查的进程内缓存时长（避免每次心跳全量扫描聊天目录）。 */
const ST_CHAT_FILE_CHECK_CACHE_MS = 30_000;

/** `entering` 信号防抖窗口（毫秒）：后台 iframe 反复补发绝不能刷屏。 */
const ENTERING_SIGNAL_DEBOUNCE_MS = 1_500;

/**
 * `focused` 抢跑兜底窗口（毫秒，Step 17）。
 *
 * 窗口恢复聚焦时，后台保活壳页的无焦点 `entering` 会比真正前台会话早到
 * 约 1 毫秒；只有这个极短窗口内到达的 `focused === true` 信号才允许覆盖
 * 受保护会话，其余一切情形继续维持既有 `active_conversation_protected` 保护。
 */
const FOCUSED_OVERTAKE_WINDOW_MS = 250;

/** 扫描酒馆聊天目录的最大深度 / 目录数上限（防御性上限）。 */
const CHAT_SCAN_MAX_DEPTH = 4;
const CHAT_SCAN_MAX_DIRS = 2_000;

/** 目录存在性判定（任何异常一律视为不存在）。 */
function isDirectory(target: string): boolean {
  if (!target) return false;
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** chatId 的短哈希（sha1 前 8 位，足以区分同一角色名下的不同聊天）。 */
function chatIdDigest(value: string): string {
  return crypto
    .createHash('sha1')
    .update(String(value ?? ''))
    .digest('hex')
    .slice(0, 8);
}

/** chatId 尾部片段（仅用于人工对读，绝不输出完整聊天 ID）。 */
function chatIdTail(value: string): string {
  const text = String(value ?? '').trim();
  return text.length > 8 ? text.slice(-6) : text;
}

/**
 * 可区分的 chatKey 日志文本（Step 14-Fix9）。
 *
 * 旧实现直接 `shortId()` 截断前 8 个字符：中文角色名（例如「埃瑟尔德大陆」）
 * 恰好占满 8 个字符，同名角色下的所有聊天都被记成同一个键「埃瑟尔德大陆::」，
 * 日志完全失去定位能力。
 *
 * 新格式：`<角色名>/<chatId 尾 4 位>#<chatId sha1 前 8 位>`：
 * - 保留角色名便于人工识别；
 * - 尾部片段 + 哈希保证同角色下的不同聊天可区分；
 * - 仍然不输出完整聊天 ID，不泄露用户聊天内容。
 */
function formatChatKeyParts(characterName: string, chatId: string): string {
  const name = String(characterName ?? '').trim() || '(none)';
  const id = String(chatId ?? '').trim();
  if (!id) return name + '/(empty)';
  return name + '/' + chatIdTail(id) + '#' + chatIdDigest(id);
}

/** 任意 `characterName::chatId` 复合键的日志文本。 */
function formatChatKeyLog(chatKey: unknown): string {
  const raw = String(chatKey ?? '').trim();
  if (!raw) return '(unbound)';
  const separator = raw.indexOf('::');
  if (separator > 0) {
    return formatChatKeyParts(raw.slice(0, separator), raw.slice(separator + 2));
  }
  return '(legacy)/' + chatIdTail(raw) + '#' + chatIdDigest(raw);
}

/** 会话已绑定身份的日志文本（未绑定稳定输出 `(unbound)`）。 */
function boundChatKeyLog(
  conversation:
    | Pick<ConversationBridgeState, 'characterName' | 'chatId' | 'chatKey'>
    | null
    | undefined,
): string {
  if (!conversation) return '(unbound)';
  const characterName = String(conversation.characterName ?? '').trim();
  const chatId = String(conversation.chatId ?? '').trim();
  if (characterName && chatId) return formatChatKeyParts(characterName, chatId);
  return formatChatKeyLog(conversation.chatKey);
}

/** 角色卡头像文件名去掉扩展名（`Seraphina.png` -> `Seraphina`）。 */
function avatarBaseName(avatar: unknown): string {
  const raw = String(avatar ?? '').trim();
  if (!raw) return '';
  return raw.replace(/\.(png|jpe?g|webp|gif)$/i, '').trim();
}

/**
 * 扫描 `chatsDir` 中是否真的存在 `<chatId>.jsonl`（绝不整目录盲删）。
 *
 * 返回值语义（保守原则）：
 * - `present`：在任意子目录里找到了该聊天文件；
 * - `missing`：`chatsDir` 存在且可读，完整扫描后确实找不到；
 * - `unknown`：目录缺失 / 不可读 / 扫描出错 —— 调用方必须放弃清理。
 */
function classifyStChatFile(
  chatsDir: string,
  chatId: string,
  preferredFolders: string[] = [],
): 'present' | 'missing' | 'unknown' {
  const id = String(chatId ?? '').trim();
  if (!chatsDir || !id) return 'unknown';
  const fileName = id + '.jsonl';
  const visited = new Set<string>();
  const normalizedPreferred = preferredFolders
    .map((name) => String(name ?? '').trim())
    .filter((name) => name.length > 0);

  // 快速路径：先只看角色名 / 头像对应的子目录（含「名字1」这类重名后缀目录）。
  let rootEntries: string[] = [];
  try {
    rootEntries = fs.readdirSync(chatsDir);
  } catch {
    return 'unknown';
  }
  for (const entry of rootEntries) {
    const folder = path.join(chatsDir, entry);
    if (!isDirectory(folder)) continue;
    const matched = normalizedPreferred.some(
      (name) => entry === name || entry.startsWith(name),
    );
    if (!matched) continue;
    try {
      if (fs.readdirSync(folder).includes(fileName)) return 'present';
    } catch {
      // 单个子目录不可读：继续走全量扫描，最终仍可能判定 missing。
    }
  }

  // 全量扫描：任意层级（角色目录 / 群聊目录 / 嵌套子目录）都检查一遍。
  let scannedDirs = 0;
  let readError = false;
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: chatsDir, depth: 0 },
  ];
  while (stack.length > 0) {
    if (scannedDirs >= CHAT_SCAN_MAX_DIRS) return 'unknown';
    const current = stack.pop()!;
    scannedDirs += 1;
    let entries: string[];
    try {
      entries = fs.readdirSync(current.dir);
    } catch {
      readError = true;
      continue;
    }
    if (entries.includes(fileName)) return 'present';
    if (current.depth >= CHAT_SCAN_MAX_DEPTH) continue;
    for (const entry of entries) {
      const child = path.join(current.dir, entry);
      if (visited.has(child)) continue;
      visited.add(child);
      if (!isDirectory(child)) continue;
      stack.push({ dir: child, depth: current.depth + 1 });
    }
  }
  if (readError) return 'unknown';
  return 'missing';
}

/**
 * 判定持久化会话对应的 AGY 会话是否已被彻底删除（极度保守）。
 *
 * 只有以下证据同时成立才返回 `missing`：
 * - `<appDataDir>/conversations` 存在且至少有一个条目；
 * - 其中既没有 `<cid>.db`，也没有 `<cid>.pb`（大小写不敏感）；
 * - `<appDataDir>/brain/<cid>` 目录同样不存在。
 */
function classifyAgyConversation(
  appDataDir: string,
  conversationId: string,
  listedConversations: ReadonlySet<string>,
): 'present' | 'missing' | 'unknown' {
  const cid = String(conversationId ?? '').trim();
  if (!appDataDir || !cid) return 'unknown';
  if (listedConversations.size === 0) return 'unknown';
  return hasLocalAgyConversationEvidence(
    appDataDir,
    cid,
    listedConversations,
  )
    ? 'present'
    : 'missing';
}

/**
 * 本地是否仍能找到该 AGY 会话的存活证据（**纯本地、微秒级**）。
 *
 * 证据口径与 {@link classifyAgyConversation} 完全一致：
 * `<cid>.db` / `<cid>.pb`（大小写不敏感）或 `brain/<cid>` 目录任一存在即存活。
 * 调用方必须先自行确认 `conversations/` 目录存在且非空，否则本函数恒为
 * `false`，绝不能被单独用作「已删除」的证据。
 */
function hasLocalAgyConversationEvidence(
  appDataDir: string,
  conversationId: string,
  listedConversations: ReadonlySet<string>,
): boolean {
  const cid = String(conversationId ?? '').trim();
  if (!appDataDir || !cid || listedConversations.size === 0) return false;
  const lower = cid.toLowerCase();
  if (listedConversations.has(lower + '.db')) return true;
  if (listedConversations.has(lower + '.pb')) return true;
  return isDirectory(path.join(appDataDir, 'brain', cid));
}

/**
 * 请求是否显式声明「来自内置 Aux Pane 的空白 + 页」（Step 20 防误绑护栏）。
 *
 * 前端在 `POST /ui/toggle` 携带空白页标志；为兼容不同调用方，同时识别
 * `blankAuxPane` / `isBlankAuxPane` / `blankPane` / `blank` / `isBlank`。
 */
function isBlankAuxPaneRequest(body: Record<string, any>): boolean {
  if (!body || typeof body !== 'object') return false;
  for (const flag of [
    'blankAuxPane',
    'isBlankAuxPane',
    'blankPane',
    'blank',
    'isBlank',
  ]) {
    if (body[flag] === true) return true;
  }
  return false;
}
/**
 * 活跃回合协调器。
 *
 * 单线程事件循环内使用，无需额外加锁；所有对 activeTurn 的读写都在同步段内完成。
 */
export class BridgeCoordinator {
  private readonly statePath: string;
  private readonly bridgeSecret: string;
  private readonly state: BridgeState;
  private readonly backgroundRejectCooldownMs: number;
  private readonly promptTimeoutMs: number;
  private readonly leavingWindowMs: number;
  /** 最近一次 HTTP 请求观测到的 ST 回环端口（供诊断与局域网地址展示）。 */
  private localPort = 0;

  private readonly sseClients = new Set<SseClient>();
  private readonly eventBuffer: SseEvent[] = [];
  private eventSeq = 0;
  private clientSeq = 0;

  /** 后台插件调用主 API 的累计拦截次数（只增不减）。 */
  private backgroundRejectedCount = 0;
  /** 上次广播 `BACKGROUND_LLM_REJECTED` 的毫秒时间戳（0 表示尚未通知）。 */
  private lastBackgroundRejectNotifyAt = 0;

  private activeTurn: ActiveTurn | null = null;
  private lastUiHeartbeatAt = 0;

  /**
   * 当前活跃的 Antigravity 会话 ID（Step 13B，仅内存，绝不持久化）。
   *
   * 由 `POST /active-conversation` 与每次携带非空 conversationId 的 `/prepare`
   * 更新；左右一致性对账、独立窗口 leader 选路都以此为准。
   */
  private activeAgyConversationId = '';

  /**
   * `leaving` 过渡窗截止时间（Step 13C，仅内存，绝不持久化）。
   *
   * 旧会话已离开、宿主 2–3 秒后才上报新 `GET` 的空窗期内，
   * 独立窗口据此展示「同步 Antigravity 会话中…」，不再把按钮误判为「未选中对话」。
   */
  private leftSwitchingUntilMs = 0;

  /**
   * `leaving` 过渡窗到期计时器（Step 13D-Fix2，仅内存）。
   *
   * 到期后必须主动结束 `switchingLeft` 并广播一次干净的未绑定状态；
   * 任何新导航 / Hook 切换 / 关闭都必须 `clearTimeout`，绝不泄漏句柄。
   */
  private leftSwitchingTimer: NodeJS.Timeout | null = null;

  /** 最近一次刷新独立窗口在线标记的时间（0 表示本次进程尚未写过）。 */
  private lastStandalonePresenceWriteAt = 0;

  /**
   * 全局记住的默认模型 ID（新建会话时透传给 `CreateConversation`）。
   *
   * 持久化在 `bridge-state.json.selectedModel`；空串表示跟随 Antigravity 默认。
   * 任何写入前的非法值都会被 {@link normalizeSelectedModel} 归一化为空串。
   */
  private selectedModel = '';

  /**
   * 最近一次模型列表拉取结果（仅内存，绝不落盘）。
   *
   * 同时为 `POST /ui/model` 的 `staleSelectedModel` 判定提供依据，
   * 并让连续打开面板不再反复调用 CLI。
   */
  private modelsCache: { fetchedAt: number; response: AgyModelsResponse } | null =
    null;

  /**
   * 是否已明确收到「离开旧会话」的信号（Step 13D-Fix2，仅内存）。
   *
   * 此标记用于区分两种 `activeAgyConversationId === ''`：
   * - `false`：进程启动后尚未收到任何导航 / 离开信号，
   *   此时允许按在线面板自带的 conversationId 做兜底对账（兼容旧行为）；
   * - `true`：Antigravity 侧已明确离开旧会话（leaving / 空态导航），
   *   此后绝不允许任何残留面板用旧 conversationId 把旧绑定复活。
   */
  private leftDeparted = false;

  /**
   * 下一拍状态快照是否必须保留目标会话自身的状态（仅内存，单拍有效）。
   *
   * 生产环境在 `LeaderAwareBridgeCoordinator` 子类中运行，而该子类的
   * `buildStatusPayload` override 只转发前三个参数，会把
   * `options.preserveConversation` 丢掉；父类于是误判为「未要求保留会话」，
   * 在 `leftDeparted` 态下把 `handleComplete` 后台回合完成的广播强制清成
   * `enabled=false`。`broadcastStatus` 在真正构造载荷前把本拍意图暂存在本
   * 字段，父类构造器读取后立即由 `finally` 复位，保证子类丢参时语义依然
   * 正确，且绝不跨拍泄漏。
   */
  private preserveConversationOnNextBuild = false;
  private heartbeatSeq = 0;
  /** Step 2.2：内存一次性预约开档槽位（5 分钟 TTL）。 */
  private pendingBind: PendingBindSlot | null = null;
  /** Step 2.3：已结算 turnToken 幂等去重表（token -> settledAtMs）。 */
  private readonly completedTurnTokens = new Map<string, number>();
  /** Step 3 护栏 3：最近已同步的标题记录（conversationId -> title），防止双向改名死循环。 */
  private readonly lastSyncedTitles = new Map<string, string>();
  /** Step 3：酒馆 → AGY 改名防抖计时器表。 */
  private readonly titleSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * 人物卡操作意图暂存（Step 14-Fix7，仅内存，绝不持久化）。
   *
   * 键有三种形态：
   * - `chat::<characterName>::<chatId>`：酒馆聊天槽位（主维度），
   *   同一个人物卡 / 聊天跨 AGY 会话共享，是实现跨会话接力的关键；
   * - `conversationId`：AGY 会话槽位（兼容所有按会话直接读写的调用方）；
   * - {@link DEFAULT_CARD_ACTION_KEY}：未传会话时的兜底槽位。
   *
   * 前端通过回环 `POST /ui/pending-card-action` 写入，用户发送 `!go` 时消费。
   */
  private readonly pendingCardActions = new Map<string, CardActionRecord>();

  /**
   * 失效绑定定时巡检计时器（Step 14-Fix9，仅内存句柄）。
   *
   * `unref()` 后绝不阻止进程 / 测试退出；`shutdown()` 必须显式清理。
   */
  private stalePruneTimer: NodeJS.Timeout | null = null;

  /**
   * 巡检是否处于「有活跃 SSE」的 10 秒高频模式（仅内存）。
   *
   * 只用于避免重复重建计时器；若单测显式传入 `stalePruneIntervalMs`，
   * 该字段恒为 `false`，外部配置的周期永远优先。
   */
  private stalePruneActiveMode = false;

  /** 是否已进入 `shutdown()`（仅内存）：停机过程中绝不再重建任何定时器。 */
  private stopRequested = false;

  /**
   * 最近一次「AGY 会话已不存在」的全局 UI 提示（Step 14-Fix9）。
   *
   * 死会话条目会从 `bridge-state.json` 整体删除，没有会话级载荷可以挂载
   * 提示，因此必须单独保存一份短期全局提示，让在线酒馆面板也能收到通知。
   */
  private recentGlobalStaleNotice: {
    notice: StaleBindingNotice;
    at: number;
  } | null = null;

  /** 最近一次 `entering` 信号（毫秒级防抖，抵御后台 iframe 风暴）。 */
  private lastEnteringSignal: {
    conversationId: string;
    at: number;
    focused?: boolean;
  } = {
    conversationId: '',
    at: 0,
  };

  /**
   * Step 15：调试遥测聚合器（纯内存，绝不落盘、绝不影响任何既有行为）。
   *
   * 采集分段耗时、Diff 省流、提示词溢出、官方 Token 用量与结构化事件流，
   * 由 `GET /debug/telemetry` 回环鉴权端点对外暴露。
   */
  protected readonly debugTelemetry = new BridgeDebugTelemetry();

  /**
   * 下一回合的触发来源提示（仅内存，带会话与时间戳）。
   *
   * `!sync` 与面板「🔄 重同步」只标记「下一轮为强制全量」，来源必须跨请求
   * 保留到下一次 `/prepare` 才生效；因此必须同时校验会话一致且未过期，
   * 绝不让残留提示污染其它会话或很久之后的普通回合。
   */
  private readonly triggerSourceHints = new Map<
    string,
    { source: TurnTriggerSource; at: number }
  >();

  /** 聊天文件存在性检查缓存：`chatsDir::chatId` -> 判定结果。 */
  private readonly stChatFileCache = new Map<
    string,
    { result: 'present' | 'missing' | 'unknown'; at: number }
  >();

  /**
   * 自动首绑被拒的最近一次签名（`reason|chatKey`，仅内存）。
   *
   * 心跳每次 3 秒都可能重复送达同一份「聊天已被其它会话持有」的观测，
   * 必须只在状态变化时记录日志，绝不高频刷屏。
   */
  private readonly autoBindRefusalSignatures = new Map<string, string>();

  /**
   * 尚未通过 Launcher 完成官方改名的会话（`conversationId -> 目标标题`）。
   *
   * 纯内存、绝不落盘：Launcher 尚未重启（代理端点 404）时改名仍不能丢，
   * 下一次该会话的 `/prepare` 会把它作为 `pendingRenameTitle` 交给 Hook，
   * 由 Hook 侧用官方环境变量在同一次调用内补做。
   */
  private readonly pendingRenameTitles = new Map<string, string>();

  /** 已启用官方标题刷新的会话及其最近一次刷新时刻（毫秒，仅内存）。 */
  private readonly titleRefreshedAt = new Map<string, number>();

  /**
   * 阶段 ① 暂存的用户原话（仅内存，绝不写入 bridge-state.json）。
   *
   * 30 秒等待超时仍无前端上线时登记；用户打开酒馆后发送 `!retry` 直接
   * 消费并续发。到期（默认 10 分钟）自动失效，绝不无限期保留。
   */
  private readonly deferredInputs = new Map<string, DeferredUserInput>();

  /**
   * P0-3：`/prepare` 的**同步占位互斥**。
   *
   * `handlePrepare` 在拿到 `activeTurn` 槽位前要跨过 `await waitForLeaderClient`
   * （默认 30s）与 `await waitForWritebackAck`（默认 8s）。旧实现在进入等待**之前**
   * 只检查 `this.activeTurn`，并发 `/prepare` 会双双越过校验并互相覆盖
   * `this.activeTurn`：前一个 `resolvePrepare` 永不 settle（HTTP 请求挂死），
   * 它已消费的卡片暂存也随之丢失。这里用一个同步写入的占位标记把并发请求挡在门外。
   */
  private prepareInFlightConversationId: string | null = null;

  /** 等待前端主控上线的挂起项（事件唤醒，绝无粗粒度轮询）。 */
  private readonly uiLeaderWaiters = new Set<UiLeaderWaiter>();

  /** 等待上一楼补写回 ACK 的挂起项（双阶段顺序防乱）。 */
  private readonly writebackAckWaiters = new Set<WritebackAckWaiter>();

  /** 无在线前端时 `/prepare` 的短等时长（毫秒，`0` 表示不等待）。 */
  private readonly uiWaitTimeoutMs: number;
  /** 阶段 ① 暂存原话的有效期（毫秒）。 */
  private readonly deferredInputTtlMs: number;
  /** 阶段 ② 回复断联暂存的有效期（毫秒）。 */
  private readonly pendingWritebackTtlMs: number;
  /** 等待上一楼补写回 ACK 的上限（毫秒）。 */
  private readonly writebackFlushTimeoutMs: number;
  /**
   * 手机断联恢复总开关（阶段 ①②/模块 4）。
   *
   * 由 `uiWaitTimeoutMs > 0`（生产入口默认 30 秒）统一开启；裸构造函数保持
   * `false`，让既有单元测试与电脑桌面路径 100% 沿用原有零延迟行为。
   */
  private readonly recoveryEnabled: boolean;

  /** 官方对话标题刷新的最短间隔（毫秒，0 表示不节流）。 */
  private readonly titleRefreshTtlMs: number;

  /**
   * 召回期间主控断连的宽限自动收敛窗口（毫秒，Task 18 模块 1B）。
   *
   * `0` 表示禁用宽限自动中止（保持旧行为）。
   */
  private readonly disconnectAbortGraceMs: number;

  private uiPresence: UiPresence = {
    characterName: '',
    chatId: '',
    generating: false,
    apiConnected: false,
    hasOpenChat: false,
  };

  constructor(private readonly options: CoordinatorOptions) {
    this.statePath = path.join(options.pluginDataDir, 'bridge-state.json');
    this.bridgeSecret = options.bridgeSecret;
    const configuredCooldown = Number(options.backgroundRejectCooldownMs);
    this.backgroundRejectCooldownMs =
      Number.isFinite(configuredCooldown) && configuredCooldown >= 0
        ? Math.trunc(configuredCooldown)
        : DEFAULT_BACKGROUND_REJECT_COOLDOWN_MS;
    // W1-NoTimeout：默认 `0` 表示不设主动定时超时。这里绝不能用 `||` 或
    // `Math.max(..., 1000)` 之类的兜底把合法的 `0` 覆盖成非零值，否则又会
    // 在数据库召回途中主动掐断；只有显式传入的有限正数才启用定时超时。
    const configuredPromptTimeout = Number(options.promptTimeoutMs);
    this.promptTimeoutMs =
      Number.isFinite(configuredPromptTimeout) && configuredPromptTimeout > 0
        ? Math.trunc(configuredPromptTimeout)
        : DEFAULT_PROMPT_TIMEOUT_MS;
    const configuredLeavingWindow = Number(options.leavingWindowMs);
    this.leavingWindowMs =
      Number.isFinite(configuredLeavingWindow) && configuredLeavingWindow > 0
        ? Math.trunc(configuredLeavingWindow)
        : LEAVING_WINDOW_MS;
    // 阶段 ①：裸构造函数默认 `0`，保证既有单测毫秒级结束；生产入口
    // （`init(router)`）会显式传入 30 秒或以环境变量覆盖。
    const configuredUiWait = Number(options.uiWaitTimeoutMs);
    this.uiWaitTimeoutMs =
      Number.isFinite(configuredUiWait) && configuredUiWait > 0
        ? Math.trunc(configuredUiWait)
        : 0;
    const configuredDeferredTtl = Number(options.deferredInputTtlMs);
    this.deferredInputTtlMs =
      Number.isFinite(configuredDeferredTtl) && configuredDeferredTtl > 0
        ? Math.trunc(configuredDeferredTtl)
        : DEFAULT_DEFERRED_INPUT_TTL_MS;
    const configuredWritebackTtl = Number(options.pendingWritebackTtlMs);
    this.pendingWritebackTtlMs =
      Number.isFinite(configuredWritebackTtl) && configuredWritebackTtl > 0
        ? Math.trunc(configuredWritebackTtl)
        : DEFAULT_PENDING_WRITEBACK_TTL_MS;
    const configuredFlushTimeout = Number(options.writebackFlushTimeoutMs);
    this.writebackFlushTimeoutMs =
      Number.isFinite(configuredFlushTimeout) && configuredFlushTimeout > 0
        ? Math.trunc(configuredFlushTimeout)
        : DEFAULT_WRITEBACK_FLUSH_TIMEOUT_MS;
    // 手机断联恢复仅在显式开启短等（生产入口默认 30 秒）时生效：裸构造
    // 函数的既有单元测试与电脑桌面路径保持 100% 原有零延迟行为。
    this.recoveryEnabled = this.uiWaitTimeoutMs > 0;
    const configuredTitleTtl = Number(options.titleRefreshTtlMs);
    this.titleRefreshTtlMs =
      Number.isFinite(configuredTitleTtl) && configuredTitleTtl >= 0
        ? Math.trunc(configuredTitleTtl)
        : DEFAULT_TITLE_REFRESH_TTL_MS;
    // Task 18 模块 1B：缺省启用 5 秒宽限；显式传入非正数表示禁用，
    // 因此这里绝不能用「大于 0 才取值」把合法的 0 覆盖回 5 秒。
    const configuredDisconnectGrace = Number(options.disconnectAbortGraceMs);
    this.disconnectAbortGraceMs = Number.isFinite(configuredDisconnectGrace)
      ? Math.max(0, Math.trunc(configuredDisconnectGrace))
      : DEFAULT_DISCONNECT_ABORT_GRACE_MS;
    this.localPort = normalizePort(options.stPort);
    this.state = this.loadState();
    // 全局默认模型：与持久化状态严格同步；缺省 / 非法值一律归一化为空串
    //（跟随 Antigravity 默认），绝不让旧文件里的脏值透传给建档请求。
    this.selectedModel = normalizeSelectedModel(this.state.selectedModel);
    // 阶段 ②：加载持久化快照后立即剔除已过期的回复暂存（向后兼容旧文件）。
    try {
      this.prunePendingWritebacks();
    } catch {
      // 过期清理失败绝不影响启动。
    }
    // Step 14-Fix9：加载持久化快照后立即做一次保守的失效绑定巡检
    //（酒馆聊天文件 / AGY 会话），之后按周期巡检；任何异常都绝不影响启动。
    try {
      this.pruneStaleBindings('startup');
    } catch (error) {
      bridgeLog(
        'stale binding prune failed reason=startup error=' +
          previewText(error instanceof Error ? error.message : String(error)),
      );
    }
    this.startStalePruneTimer();
  }

  /* ------------------------------------------------------------------ *
   * 状态持久化
   * ------------------------------------------------------------------ */

  private loadState(): BridgeState {
    fs.mkdirSync(this.options.pluginDataDir, { recursive: true });

    try {
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        // 归一化后立即回写：清除旧版 pending 标志，并把顶层 enabled
        // 收敛为「仅由显式开启会话聚合」，避免旧文件继续误导 UI/Hook。
        const normalized = normalizeBridgeState(parsed);
        // Item 4：`normalizeBridgeState` 位于 diff-engine（其它 Worker 的
        // 只读范围），不会搬运压缩锚点；这里在加载后立即补回，保证重启后
        // 仍能精准判定「是否有新的 /compact」，绝不把旧压缩误判为新压缩。
        this.restoreCompactionAnchors(parsed, normalized);
        // 阶段 ②：`normalizeBridgeState` 位于 diff-engine（只读范围），不会
        // 搬运新增的回复暂存；这里在加载后立即按字段白名单校验并补回，
        // 向后兼容缺省该字段的旧 `bridge-state.json`。
        this.restorePendingWritebacks(parsed, normalized);
        // 全局默认模型：`normalizeBridgeState` 位于 diff-engine（其它 Worker 的
        // 只读范围），不会搬运新增的 `selectedModel`；这里在加载后立即按字段
        // 白名单补回，向后兼容缺省该字段的旧 `bridge-state.json`。
        this.restoreSelectedModel(parsed, normalized);
        this.persistState(normalized);
        return normalized;
      }
    } catch {
      // 缺失或损坏：使用默认关闭状态。
    }

    const fallback = normalizeBridgeState({ enabled: false });
    this.persistState(fallback);
    return fallback;
  }

  /**
   * 把 `bridge-state.json` 中的压缩锚点补回归一化后的状态（Item 4）。
   *
   * `normalizeBridgeState` 只保留既有 Diff 字段，不认识新增的
   * `lastSeenCompactionId` / `lastSeenCompactionCount`。若不在这里补回，
   * 服务重启后锚点会被静默丢弃，下一轮就会把「已消费过的旧 /compact」
   * 误判成新压缩而反复全量重建。只接受非空字符串 / 有限正整数。
   */
  private restoreCompactionAnchors(raw: unknown, target: BridgeState): void {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const rawConversations = (raw as Record<string, unknown>).conversations;
      if (
        !rawConversations ||
        typeof rawConversations !== 'object' ||
        Array.isArray(rawConversations)
      ) {
        return;
      }
      const conversations = target.conversations;
      if (!conversations) return;
      for (const [conversationId, item] of Object.entries(
        rawConversations as Record<string, unknown>,
      )) {
        const conversation = conversations[conversationId];
        if (!conversation || !item || typeof item !== 'object' || Array.isArray(item)) {
          continue;
        }
        const source = item as Record<string, unknown>;
        const anchorState = conversation as CompactionAwareConversationState;
        const latestId = String(source.lastSeenCompactionId ?? '').trim();
        if (latestId) anchorState.lastSeenCompactionId = latestId.slice(0, 200);
        const count = Number(source.lastSeenCompactionCount);
        if (Number.isFinite(count) && count > 0) {
          anchorState.lastSeenCompactionCount = Math.trunc(count);
        }
      }
    } catch {
      // 锚点恢复异常绝不影响启动。
    }
  }

  /**
   * 把 `bridge-state.json` 中的全局默认模型补回归一化后的状态。
   *
   * `normalizeBridgeState` 只保留既有 Diff 字段，不认识新增的
   * `selectedModel`。只接受合法形状的模型 ID，非法 / 缺失一律按空串
   *（跟随 Antigravity 默认）处理，绝不把脏值带进内存。
   */
  private restoreSelectedModel(raw: unknown, target: BridgeState): void {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const selected = normalizeSelectedModel(
        (raw as Record<string, unknown>).selectedModel,
      );
      if (selected) target.selectedModel = selected;
      else delete target.selectedModel;
    } catch {
      // 模型恢复异常绝不影响启动。
    }
  }

  /**
   * 把 `bridge-state.json` 中的回复暂存补回归一化后的状态（阶段 ②）。
   *
   * `normalizeBridgeState` 只保留既有 Diff 字段，不认识新增的
   * `pendingWritebacks`。若不在这里补回，ST 重启后暂存会被静默丢弃，
   * 手机重连就再也补不回断联期间的回复。逐字段白名单校验，任何脏值一律丢弃。
   */
  private restorePendingWritebacks(raw: unknown, target: BridgeState): void {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const source = (raw as Record<string, unknown>).pendingWritebacks;
      if (!source || typeof source !== 'object' || Array.isArray(source)) return;
      const now = Date.now();
      const restored: Record<string, PendingWritebackEntry> = {};
      for (const [conversationId, item] of Object.entries(
        source as Record<string, unknown>,
      )) {
        const key = String(conversationId ?? '').trim();
        if (!key) continue;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        const reply = typeof record.assistantReply === 'string'
          ? record.assistantReply
          : '';
        if (reply.trim().length === 0) continue;
        const expiresAt = Number(record.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
        const createdAt = Number(record.createdAt);
        const lastDeliveredAt = Number(record.lastDeliveredAt);
        const stepIndex = Number(record.stepIndex);
        restored[key] = {
          conversationId: String(record.conversationId ?? key).trim() || key,
          turnToken: String(record.turnToken ?? '').trim(),
          assistantReply: reply,
          stepIndex: Number.isFinite(stepIndex) ? Math.trunc(stepIndex) : -1,
          chatId: String(record.chatId ?? '').trim(),
          characterName: String(record.characterName ?? '').trim(),
          createdAt: Number.isFinite(createdAt) ? Math.trunc(createdAt) : now,
          expiresAt: Math.trunc(expiresAt),
          lastDeliveredAt: Number.isFinite(lastDeliveredAt)
            ? Math.trunc(lastDeliveredAt)
            : 0,
        };
      }
      if (Object.keys(restored).length > 0) {
        target.pendingWritebacks = restored;
      }
    } catch {
      // 暂存恢复异常绝不影响启动。
    }
  }

  /**
   * 剔除所有已过期的回复暂存（阶段 ②）。
   *
   * @param options.save 是否有条目被删除时立即落盘（默认 true）。
   * @returns 被删除的条目数。
   */
  private prunePendingWritebacks(options: { save?: boolean } = {}): number {
    const store = this.state.pendingWritebacks;
    if (!store) return 0;
    const now = Date.now();
    let removed = 0;
    for (const [conversationId, entry] of Object.entries(store)) {
      if (!entry || !Number.isFinite(Number(entry.expiresAt))) {
        delete store[conversationId];
        removed += 1;
        continue;
      }
      if (Number(entry.expiresAt) <= now) {
        delete store[conversationId];
        removed += 1;
      }
    }
    if (Object.keys(store).length === 0) {
      delete this.state.pendingWritebacks;
    }
    if (removed > 0 && options.save !== false) {
      this.saveState();
    }
    return removed;
  }

  /** 读取某会话仍未过期的回复暂存（顺带惰性清理过期条目）。 */
  private validPendingWriteback(
    conversationId: string,
  ): PendingWritebackEntry | null {
    const key = String(conversationId ?? '').trim();
    if (!key) return null;
    const entry = this.state.pendingWritebacks?.[key];
    if (!entry) return null;
    if (Number(entry.expiresAt) <= Date.now()) {
      this.clearPendingWriteback(key, 'expired');
      return null;
    }
    return entry;
  }

  /** 删除某会话的回复暂存（命中时落盘并唤醒 ACK 等待者）。 */
  private clearPendingWriteback(
    conversationId: string,
    reason: string,
  ): boolean {
    const store = this.state.pendingWritebacks;
    if (!store) return false;
    const key = String(conversationId ?? '').trim();
    if (!key || !store[key]) return false;
    delete store[key];
    if (Object.keys(store).length === 0) delete this.state.pendingWritebacks;
    this.saveState();
    bridgeLog(
      `pending writeback cleared conversationId=${shortId(key)} reason=${reason}`,
    );
    return true;
  }

  private persistState(state: BridgeState = this.state): void {
    const temp = `${this.statePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      // Step 11.5：无论内存中残留什么，落盘一律写 pending=false。
      const serialized: BridgeState = {
        ...state,
        pendingNewConversationEnabled: false,
      };
      fs.writeFileSync(temp, JSON.stringify(serialized, null, 2), 'utf8');
      fs.renameSync(temp, this.statePath);
    } catch {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // 忽略清理失败。
      }
    }
  }

  private saveState(): void {
    this.state.pendingNewConversationEnabled = false;
    this.state.updatedAt = nowIso();
    this.persistState();
    this.syncLocalHookSessionsIfPresent();
  }

  /**
   * 同机场景便捷同步：若本机 pluginDataDir 与 Hook 共享目录，同步更新
   * `hook-sessions.json` 中的会话模式，使酒馆 UI 开关立即对 PreToolUse / Stop 生效；
   * 跨机场景下 Hook 侧独立维护自身 `hook-sessions.json`，互不依赖。
   */
  private syncLocalHookSessionsIfPresent(): void {
    try {
      const file = path.join(this.options.pluginDataDir, 'hook-sessions.json');
      let existingSessions: Record<string, Record<string, unknown>> = {};
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        if (parsed && typeof parsed.sessions === 'object' && parsed.sessions && !Array.isArray(parsed.sessions)) {
          existingSessions = { ...(parsed.sessions as Record<string, Record<string, unknown>>) };
        }
      }
      const conversations = this.state.conversations ?? {};
      const now = Date.now();
      let changed = false;
      for (const [cid, conv] of Object.entries(conversations)) {
        if (!cid || !conv) continue;
        const prev = existingSessions[cid];
        const nextMode = conv.enabled === true ? 'bridge' : 'passthrough';
        const nextPaused = conv.pausedByMismatch === true;
        if (
          !prev ||
          prev.mode !== nextMode ||
          Boolean(prev.pausedByMismatch) !== nextPaused
        ) {
          existingSessions[cid] = {
            ...(prev ?? {}),
            mode: nextMode,
            ...(nextPaused ? { pausedByMismatch: true } : {}),
            updatedAt: now,
          };
          if (!nextPaused) delete existingSessions[cid].pausedByMismatch;
          changed = true;
        }
      }
      if (!changed) return;
      const tmp = `${file}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessions: existingSessions }, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      // 同机同步失败静默忽略，绝不影响核心状态持久化。
    }
  }

  /* ------------------------------------------------------------------ *
   * 失效绑定自动巡检（Step 14-Fix9）
   *
   * 两件事都必须在「完整扫描确认」之后才允许执行，宁可漏清理也绝不
   * 误删用户的绑定：
   * 1. 酒馆聊天文件已不存在 → 清空绑定 / 解除暂停 / 关闭开关 + 双向提示；
   * 2. AGY 会话已不存在 → 删除死会话条目 + 全局 UI 提示。
   * ------------------------------------------------------------------ */

  /**
   * 解析当前应当使用的巡检周期（毫秒，`0` 表示关闭巡检）。
   *
   * - 单测 / 调用方显式传入 `stalePruneIntervalMs`：永远尊重传入值；
   * - 未显式传入：有活跃 SSE 时 `ACTIVE_STALE_BINDING_PRUNE_INTERVAL_MS`（10 秒），
   *   最后一条 SSE 断开后恢复 `STALE_BINDING_PRUNE_INTERVAL_MS`（5 分钟）。
   */
  private resolveStalePruneIntervalMs(): number {
    const configured = Number(this.options.stalePruneIntervalMs);
    if (
      this.options.stalePruneIntervalMs !== undefined &&
      Number.isFinite(configured) &&
      configured >= 0
    ) {
      return Math.trunc(configured);
    }
    return this.sseClients.size > 0
      ? ACTIVE_STALE_BINDING_PRUNE_INTERVAL_MS
      : STALE_BINDING_PRUNE_INTERVAL_MS;
  }

  /** 开启 / 重建失效绑定定时巡检（`unref()`，绝不阻止进程退出）。 */
  private startStalePruneTimer(): void {
    const intervalMs = this.resolveStalePruneIntervalMs();
    const nextActiveMode = intervalMs === ACTIVE_STALE_BINDING_PRUNE_INTERVAL_MS;
    if (this.stalePruneTimer) {
      clearInterval(this.stalePruneTimer);
      this.stalePruneTimer = null;
    }
    this.stalePruneActiveMode = nextActiveMode;
    if (intervalMs <= 0) return;
    const timer = setInterval(() => {
      try {
        this.pruneStaleBindings('periodic');
      } catch (error) {
        bridgeLog(
          'stale binding prune failed reason=periodic error=' +
            previewText(
              error instanceof Error ? error.message : String(error),
            ),
        );
      }
    }, intervalMs);
    timer.unref?.();
    this.stalePruneTimer = timer;
  }

  /**
   * SSE 在线数变化（0 ↔ 非 0）时切换巡检频率（Step 20 准实时清理）。
   *
   * 仅在 `options.stalePruneIntervalMs` 未显式指定时生效；显式配置的周期
   * 永远优先，绝不因为面板上下线被悄悄改写。任何异常都只记日志，绝不影响
   * SSE 连接本身。
   */
  private syncStalePruneCadence(): void {
    if (this.stopRequested) return;
    if (this.options.stalePruneIntervalMs !== undefined) return;
    const shouldUseActiveMode = this.sseClients.size > 0;
    if (shouldUseActiveMode === this.stalePruneActiveMode) return;
    try {
      this.startStalePruneTimer();
      bridgeLog(
        'stale binding prune cadence=' +
          (shouldUseActiveMode ? 'active_10s' : 'idle_5m') +
          ' sseClients=' +
          this.sseClients.size,
      );
    } catch (error) {
      bridgeLog(
        'stale binding prune cadence switch failed error=' +
          previewText(error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /**
   * 启动 / 周期巡检入口：先聊天文件，再 AGY 会话；任何异常都只记日志。
   *
   * @param broadcast 是否广播一次状态。启动巡检发生在构造函数内（此时既无
   *   SSE 客户端、也无活跃会话），必须保持静默，避免在子类字段初始化完成
   *   之前触碰 leader 状态。
   */
  private pruneStaleBindings(
    reason: 'startup' | 'periodic',
    options: { broadcast?: boolean } = {},
  ): void {
    let removedChats = 0;
    let removedConversations = 0;
    let dedupedBindings = 0;
    let expiredNotices = 0;
    // Step 15-Fix10：启动自愈只做两件纯内存修复，且必须在聊天 / 会话巡检之前
    // 完成，避免失效提示与重复绑定继续参与后续判定：
    // 1. 同一聊天的多会话历史绑定去重（优先 enabled / 最新 updatedAt）；
    // 2. 清理超过 24 小时的 chat_missing 旧提示（显式传入 nowMs）。
    if (reason === 'startup') {
      try {
        const dedupeResults = dedupeChatBindings(this.state);
        for (const result of dedupeResults) {
          dedupedBindings += result.clearedConversationIds.length;
          bridgeLog(
            'binding duplicate deduped chat=' +
              formatChatKeyLog(result.chatKey) +
              ' winner=' +
              shortId(result.winnerConversationId) +
              ' cleared=' +
              result.clearedConversationIds.length,
          );
          this.recordDebugEvent({
            level: 'warn',
            category: 'binding',
            event: 'binding_duplicate_cleared',
            conversationId: result.winnerConversationId,
            summary:
              '检测到多个 AGY 会话绑定同一酒馆聊天，已保留唯一持有者并关闭其余会话',
            details: {
              chat: formatChatKeyLog(result.chatKey),
              cleared: result.clearedConversationIds.length,
              clearedIds: result.clearedConversationIds
                .map((conversationId) => shortId(conversationId))
                .join(','),
            },
          });
        }
        if (dedupeResults.length > 0) {
          syncBridgeStateEnabled(this.state);
        }
      } catch (error) {
        bridgeLog(
          'stale binding prune failed reason=startup stage=dedupe error=' +
            previewText(
              error instanceof Error ? error.message : String(error),
            ),
        );
      }
      try {
        const cleared = clearExpiredStaleBindingNotices(
          this.state,
          Date.now(),
        );
        expiredNotices = cleared.length;
        if (expiredNotices > 0) {
          bridgeLog(
            'stale binding notice expired reason=startup count=' +
              expiredNotices,
          );
        }
      } catch (error) {
        bridgeLog(
          'stale binding prune failed reason=startup stage=notice_expiry error=' +
            previewText(
              error instanceof Error ? error.message : String(error),
            ),
        );
      }
    }
    try {
      removedChats = this.pruneStaleChatBindings(reason);
    } catch (error) {
      bridgeLog(
        'stale binding prune failed reason=' +
          reason +
          ' stage=chat error=' +
          previewText(error instanceof Error ? error.message : String(error)),
      );
    }
    try {
      removedConversations = this.pruneStaleAgyConversations(reason);
    } catch (error) {
      bridgeLog(
        'stale binding prune failed reason=' +
          reason +
          ' stage=conversation error=' +
          previewText(error instanceof Error ? error.message : String(error)),
      );
    }
    if (
      removedChats + removedConversations + dedupedBindings + expiredNotices >
      0
    ) {
      this.saveState();
      if (options.broadcast !== false && reason !== 'startup') {
        this.broadcastStatus(this.activeAgyConversationId);
      }
      bridgeLog(
        'stale binding prune reason=' +
          reason +
          ' chatMissing=' +
          removedChats +
          ' conversationMissing=' +
          removedConversations +
          ' dedupedBindings=' +
          dedupedBindings +
          ' expiredNotices=' +
          expiredNotices,
      );
    }
  }

  /**
   * 巡检所有持久化绑定：酒馆聊天文件已不存在时清空失效绑定。
   *
   * 在线面板 / 活跃回合 / 当前活跃会话正在使用的聊天一律跳过，
   * 避免「刚打开还没落盘的空聊天」被误判为已删除。
   */
  private pruneStaleChatBindings(reason: string): number {
    const chatsDir = this.resolveChatsDir();
    if (!chatsDir) return 0;
    const live = this.liveAgyConversationIds();
    let removed = 0;
    for (const [conversationId, rawConversation] of Object.entries(
      this.state.conversations ?? {},
    )) {
      if (!rawConversation || typeof rawConversation !== 'object') continue;
      if (live.has(conversationId)) continue;
      const conversation = rawConversation as ConversationPromptState;
      if (!String(conversation.chatId ?? '').trim()) continue;
      if (
        this.clearStaleChatBindingIfMissing(conversationId, conversation, {
          broadcast: false,
        })
      ) {
        removed += 1;
        bridgeLog(
          'binding stale pruned reason=' +
            reason +
            ' conversationId=' +
            shortId(conversationId),
        );
      }
    }
    return removed;
  }

  /**
   * 巡检所有持久化会话：AGY 会话确实不存在时删除死条目。
   *
   * 极度保守：只有 conversations 目录存在且非空、该会话不在线、
   * `updatedAt` 早于 5 分钟、且 .db / .pb / brain 目录全部缺失时才清理。
   *
   * 提示策略（真机验收修复）：
   * - 清理前确有酒馆绑定或显式开启（`hadBinding === true`）：留存一次性
   *   `conversation_missing` 全局提示，如实告知用户绑定已失效；
   * - 未绑定（`bound=(unbound)`）且从未开启：**静默删除**，绝不设置全局
   *   提示。这类条目只是预约预建 / 空白草稿留下的残留，弹框纯属打扰。
   */
  private pruneStaleAgyConversations(reason: string): number {
    const appDataDir = this.resolveAgyAppDataDir();
    if (!appDataDir) return 0;
    const conversationsDir = path.join(appDataDir, 'conversations');
    if (!isDirectory(conversationsDir)) return 0;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(conversationsDir);
    } catch {
      return 0;
    }
    if (entries.length === 0) return 0;
    const listed = new Set(entries.map((entry) => entry.toLowerCase()));
    const live = this.liveAgyConversationIds();
    const now = Date.now();
    let removed = 0;
    for (const [conversationId, rawConversation] of Object.entries(
      this.state.conversations ?? {},
    )) {
      if (!rawConversation || typeof rawConversation !== 'object') continue;
      if (live.has(conversationId)) continue;
      const updatedAtMs = conversationUpdatedAtMs(
        rawConversation as ConversationPromptState,
      );
      // 时间戳缺失 / 非法 / 仍在 5 分钟静默期内：绝不判定为已删除。
      if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) continue;
      if (now - updatedAtMs < STALE_AGY_CONVERSATION_MIN_IDLE_MS) continue;
      if (
        classifyAgyConversation(appDataDir, conversationId, listed) !== 'missing'
      ) {
        continue;
      }
      const conversation = rawConversation as ConversationPromptState;
      const characterName = String(conversation.characterName ?? '').trim();
      const chatId = String(conversation.chatId ?? '').trim();
      // 清理前的真实归属：只有确实绑定过酒馆聊天（或显式开启过桥接）的
      // 条目才有资格弹全局提示。`bound=(unbound)` 且从未开启的裸条目属于
      // 预约预建 / 空白草稿留下的历史残留，必须静默删除，绝不打扰用户。
      const hadBinding = Boolean(
        chatId || characterName || conversation.enabled === true,
      );
      const bound = boundChatKeyLog(conversation);
      delete this.state.conversations![conversationId];
      removed += 1;
      if (!hadBinding) {
        bridgeLog(
          'binding stale pruned silently reason=' +
            reason +
            ' code=conversation_missing conversationId=' +
            shortId(conversationId) +
            ' bound=' +
            bound,
        );
        this.recordDebugEvent({
          level: 'info',
          category: 'binding',
          event: 'unbound_conversation_pruned',
          conversationId,
          summary: '未绑定的 AGY 会话已不存在，已静默清理其残留条目',
          details: {
            reason: 'conversation_missing',
            stage: reason,
            bound,
          },
        });
        continue;
      }
      const notice: StaleBindingNotice = {
        conversationId,
        reason: 'conversation_missing',
        ...(characterName ? { characterName } : {}),
        ...(chatId ? { chatId } : {}),
        clearedAt: now,
        message:
          '原绑定的 AGY 会话（' +
          shortId(conversationId) +
          '）已不存在，已自动清理失效绑定。' +
          '如需继续，点击顶栏「开启桥接」即可重新绑定。',
      };
      this.rememberGlobalStaleNotice(notice);
      bridgeLog(
        'binding stale pruned reason=' +
          reason +
          ' code=conversation_missing conversationId=' +
          shortId(conversationId) +
          ' bound=' +
          bound,
      );
      this.recordDebugEvent({
        level: 'warn',
        category: 'binding',
        event: 'stale_binding_cleared',
        conversationId,
        summary: '原绑定的 AGY 会话已不存在，已自动清理其失效绑定',
        details: {
          reason: 'conversation_missing',
          stage: reason,
          bound,
        },
      });
    }
    if (removed > 0) {
      syncBridgeStateEnabled(this.state);
      this.saveState();
    }
    return removed;
  }

  /**
   * 准实时校验目标 AGY 会话是否已被删除（只走本地 `fs`，`< 0.1ms`）。
   *
   * 与 {@link classifyAgyConversation} / {@link pruneStaleAgyConversations}
   * 的保守语义**逐字对齐**，绝不额外放宽判定：
   * - 未配置 AGY 数据目录 → `unknown`（放弃判定）；
   * - `conversations/` 目录不存在或为空 → `unknown`（放弃判定）；
   * - ``<cid>`.db`` / ``<cid>`.pb``（大小写不敏感）/ `brain/<cid>` 任一存在 → `present`；
   * - 以上全部不存在 → `missing`（唯一允许触发清理的结论）。
   *
   * 任一 `fs` 异常都降级为 `unknown`，宁可漏判也绝不错杀用户绑定。
   */
  private checkAgyConversationExistence(
    conversationId: string,
  ): 'present' | 'missing' | 'unknown' {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return 'unknown';
    try {
      const appDataDir = this.resolveAgyAppDataDir();
      if (!appDataDir) return 'unknown';
      const conversationsDir = path.join(appDataDir, 'conversations');
      if (!isDirectory(conversationsDir)) return 'unknown';
      const listed = new Set(
        fs
          .readdirSync(conversationsDir)
          .map((entry) => String(entry).toLowerCase()),
      );
      if (listed.size === 0) return 'unknown';
      return hasLocalAgyConversationEvidence(appDataDir, cid, listed)
        ? 'present'
        : 'missing';
    } catch {
      return 'unknown';
    }
  }

  /**
   * 当前在线 / 活跃的 AGY 会话集合。
   *
   * 命中集合的会话绝不允许被巡检清理（正在使用即视为存活）。
   */
  private liveAgyConversationIds(): Set<string> {
    const ids = new Set<string>();
    if (this.activeAgyConversationId) ids.add(this.activeAgyConversationId);
    const turnConversationId = String(
      this.activeTurn?.conversationId ?? '',
    ).trim();
    if (turnConversationId) ids.add(turnConversationId);
    for (const client of this.sseClients) {
      const cid = String(client.conversationId ?? '').trim();
      if (cid) ids.add(cid);
    }
    return ids;
  }

  /**
   * 该 UI 客户端是否仍处于酒馆冷启动预热期（Step 16 稳定性修复）。
   *
   * 显式上报 `appReady: false` 表示 SillyTavern 刚热重启：前端可能还停在
   * 加载页 / 欢迎页，或正在等待自动恢复上次的聊天。这种面板的观测值
   * 绝不能被当成「玩家真的退出了聊天」，否则会立刻触发误暂停。
   */
  private isUiClientWarmingUp(client: { appReady?: boolean }): boolean {
    // 只有显式 `appReady: false` 才算预热；缺省（旧客户端）按已就绪处理，
    // 保证玩家真正手动退出聊天时仍能毫秒级精准暂停。
    return client.appReady === false;
  }

  /** 解析酒馆聊天目录；无法可靠定位时返回空串（绝不猜测）。 */
  private resolveChatsDir(): string {
    const injected = String(this.options.chatsDir ?? '').trim();
    if (injected) return injected;
    const candidates: string[] = [];
    const tavernDataDir = String(this.options.tavernDataDir ?? '').trim();
    if (tavernDataDir) {
      candidates.push(path.join(tavernDataDir, 'default-user', 'chats'));
    }
    candidates.push(
      path.join(this.options.pluginDataDir, 'tavern-data', 'default-user', 'chats'),
    );
    for (const candidate of candidates) {
      if (isDirectory(candidate)) return candidate;
    }
    return '';
  }

  /** 解析 Antigravity 应用数据目录；非标准布局一律返回空串（绝不猜测）。 */
  private resolveAgyAppDataDir(): string {
    const injected = String(this.options.agyAppDataDir ?? '').trim();
    if (injected) return injected;
    const pluginDataDir = path.resolve(this.options.pluginDataDir);
    const base = path.basename(pluginDataDir).toLowerCase();
    const parent = path.dirname(pluginDataDir);
    if (base === 'plugin_data') return parent;
    if (path.basename(parent).toLowerCase() === 'plugin_data') {
      return path.dirname(parent);
    }
    return '';
  }

  /** 保守判定会话绑定的聊天文件状态（带 30 秒进程内缓存）。 */
  private stChatFileVerdict(
    conversation: Pick<ConversationBridgeState, 'characterName' | 'chatId' | 'avatar'>,
  ): 'present' | 'missing' | 'unknown' {
    const chatsDir = this.resolveChatsDir();
    const chatId = String(conversation.chatId ?? '').trim();
    if (!chatsDir || !chatId) return 'unknown';
    const cacheKey = chatsDir + '::' + chatId;
    const now = Date.now();
    const cached = this.stChatFileCache.get(cacheKey);
    // 只缓存「缺失 / 无法判定」这类需要走全量扫描的结论；`present` 每次都
    // 重新走廉价快速路径，保证用户刚删掉聊天文件就能被及时清理。
    if (cached && now - cached.at < ST_CHAT_FILE_CHECK_CACHE_MS) {
      return cached.result;
    }
    const result = classifyStChatFile(chatsDir, chatId, [
      String(conversation.characterName ?? '').trim(),
      avatarBaseName(conversation.avatar),
    ]);
    if (result === 'present') {
      this.stChatFileCache.delete(cacheKey);
    } else {
      this.stChatFileCache.set(cacheKey, { result, at: now });
    }
    return result;
  }

  /**
   * 绑定聊天文件确认不存在时清空失效绑定（保守清理，唯一入口）。
   *
   * 清理后：绑定身份 / 层栈 / 哈希 / 强制全量标记全部归零，暂停标记解除，
   * 并关闭该会话开关，避免用户下一条消息打到「当前刚好打开的其它聊天」。
   * 同时写入一次性的 {@link StaleBindingNotice}（UI 侧按 clearedAt 去重）。
   *
   * @returns 是否真的执行了清理。
   */
  private clearStaleChatBindingIfMissing(
    conversationId: string,
    conversation?: ConversationPromptState | null,
    options: { broadcast?: boolean; broadcastScope?: 'all' | 'target' } = {},
  ): boolean {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return false;
    const conversationState = conversation ?? this.conversationStateFor(cid);
    if (!conversationState) return false;
    const chatId = String(conversationState.chatId ?? '').trim();
    if (!chatId) return false;
    if (this.stChatFileVerdict(conversationState) !== 'missing') return false;

    const characterName = String(conversationState.characterName ?? '').trim();
    const notice: StaleBindingNotice = {
      conversationId: cid,
      reason: 'chat_missing',
      ...(characterName ? { characterName } : {}),
      chatId,
      clearedAt: Date.now(),
      pendingForAgy: true,
      message:
        '原绑定的酒馆聊天「' +
        (characterName ? characterName + ' / ' : '') +
        chatId +
        '」已不存在，已自动清理失效绑定并解除暂停。' +
        '打开目标聊天后点击顶栏「开启桥接」即可重新绑定。',
    };

    this.clearChatBinding(conversationState);
    conversationState.pausedByMismatch = false;
    conversationState.turnLayers = [];
    conversationState.injectedSystemHashes = [];
    conversationState.forceFullNextTurn = false;
    conversationState.totalTurns = 0;
    conversationState.turnsSinceRefresh = 0;
    conversationState.lastFullInjectTurn = 0;
    conversationState.pendingRollbackChatLength = undefined;
    // 绑定已失效：关闭开关，避免下一条消息自动绑定到「当前刚好打开」的聊天。
    conversationState.enabled = false;
    conversationState.staleBindingNotice = notice;
    conversationState.updatedAt = nowIso();
    syncBridgeStateEnabled(this.state);
    this.saveState();
    bridgeLog(
      'binding stale cleared reason=chat_missing conversationId=' +
        shortId(cid) +
        ' chatId=' +
        chatIdTail(chatId) +
        '#' +
        chatIdDigest(chatId) +
        ' character=' +
        previewText(characterName, 40),
    );
    this.recordDebugEvent({
      level: 'warn',
      category: 'binding',
      event: 'stale_binding_cleared',
      conversationId: cid,
      summary: '酒馆聊天文件已不存在，已自动清理失效绑定',
      details: {
        reason: 'chat_missing',
        ...(characterName ? { characterName: previewText(characterName, 40) } : {}),
        chatIdTail: chatIdTail(chatId),
      },
    });
    if (options.broadcast !== false) {
      this.emitBindingStatus(cid, options.broadcastScope ?? 'all');
    }
    return true;
  }

  /** 记录一份短期全局 UI 失效提示（AGY 会话被删除后无会话载荷可挂载）。 */
  private rememberGlobalStaleNotice(notice: StaleBindingNotice): void {
    this.recentGlobalStaleNotice = { notice, at: Date.now() };
  }

  /**
   * 统一清除会话级失效绑定提示（Step 15-Fix10）。
   *
   * 只要发生「恢复 / 重绑 / 显式初始化」，旧提示即失去意义：继续保留会让
   * 幽灵提示在重绑后的新聊天、甚至其它会话的面板上无限复活。这里直接
   * `delete`，保证内存对象与持久化 JSON 中都不再残留该字段。
   */
  private clearStaleNotice(
    conversationState: ConversationPromptState | null | undefined,
    reason = 'rebind',
  ): void {
    if (!conversationState?.staleBindingNotice) return;
    const conversationId = this.conversationIdOfState(conversationState);
    delete conversationState.staleBindingNotice;
    bridgeLog(
      'binding stale notice cleared conversationId=' +
        shortId(conversationId) +
        ' reason=' +
        previewText(reason, 40),
    );
  }

  /**
   * 状态载荷需要顺带下发的失效绑定提示（Step 14-Fix9 / Step 15-Fix10）。
   *
   * **空 cid 绝不扫描其它会话**：`leaving` 过渡窗或独立窗口尚未选中会话时，
   * 若回落到全表扫描，就会把别的会话的 `chat_missing` 提示广播出去，
   * 形成跨会话幽灵提示。空 cid 直接返回 undefined，全局提示只走
   * {@link currentGlobalStaleNotice}（仅承载 `conversation_missing`）。
   *
   * 非空 cid 只返回该会话自身尚未消费的提示，保留「同一会话切回时
   * 仍能看到自己提示」的既有能力。
   */
  private pendingStaleNoticeForStatus(
    conversationId: string,
  ): StaleBindingNotice | undefined {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return undefined;
    const notice = this.conversationStateFor(cid)?.staleBindingNotice;
    if (!notice || notice.reason !== 'chat_missing') return undefined;
    if (notice.pendingForAgy !== true) return undefined;
    return notice;
  }

  /** 读取仍未过期的全局失效提示（过期即清空；只承载 conversation_missing）。 */
  private currentGlobalStaleNotice(): StaleBindingNotice | undefined {
    const entry = this.recentGlobalStaleNotice;
    if (!entry) return undefined;
    // 全局通道只允许承载「AGY 会话已被删除」的提示。会话级 chat_missing
    // 绝不走全局通道，避免被聚合载荷广播给所有在线面板。
    if (entry.notice.reason !== 'conversation_missing') {
      this.recentGlobalStaleNotice = null;
      return undefined;
    }
    if (Date.now() - entry.at > GLOBAL_STALE_NOTICE_TTL_MS) {
      this.recentGlobalStaleNotice = null;
      return undefined;
    }
    return entry.notice;
  }

  /** 消费一次性提示（持久化 pendingForAgy=false），返回消费前的快照。 */
  private consumeStaleNotice(conversationId: string): StaleBindingNotice | null {
    const conversation = this.conversationStateFor(conversationId);
    const notice = conversation?.staleBindingNotice;
    if (!conversation || !notice || notice.pendingForAgy !== true) return null;
    conversation.staleBindingNotice = { ...notice, pendingForAgy: false };
    conversation.updatedAt = nowIso();
    this.saveState();
    return notice;
  }

  /**
   * 入参会话是否必须让位于「已有活跃且已开启」的桥接会话（Step 14-Fix9）。
   *
   * 三条同时成立才拦截：
   * 1. 入参会话未开启桥接；
   * 2. 入参会话没有任何持久化绑定；
   * 3. 当前已有另一个已开启 / 已暂停的桥接会话。
   *
   * 显式开启的会话、已有绑定的会话，以及所有 `!` 控制指令都不受影响。
   */
  private shouldPreserveActiveConversation(
    incomingConversationId: string,
    options: { isCommand?: boolean } = {},
  ): boolean {
    if (options.isCommand === true) return false;
    const incoming = String(incomingConversationId ?? '').trim();
    const active = this.activeAgyConversationId;
    if (!incoming || !active || incoming === active) return false;
    if (isConversationBridgeEnabled(this.state, incoming)) return false;
    const incomingConversation = this.conversationStateFor(incoming);
    if (boundChatKeyOf(incomingConversation).length > 0) return false;
    const activeConversation = this.conversationStateFor(active);
    const activeProtected =
      activeConversation?.enabled === true ||
      activeConversation?.pausedByMismatch === true;
    return activeProtected;
  }

  /* ------------------------------------------------------------------ *
   * Step 15：调试遥测（零敏感信息 / 纯内存 / 绝不影响既有行为）
   * ------------------------------------------------------------------ */

  /** 遥测只读实例（供测试与外部诊断复用）。 */
  get debugTelemetryStore(): BridgeDebugTelemetry {
    return this.debugTelemetry;
  }

  /**
   * 记录一条结构化桥接事件。
   *
   * `summary` / `details` 的脱敏由 `BridgeDebugTelemetry` 统一负责；
   * 调用方只允许传入计数、状态、短 ID 与原因码，绝不传入正文。
   */
  protected recordDebugEvent(input: {
    level: DebugEventLevel;
    category: DebugEventCategory;
    event: string;
    conversationId?: string;
    summary: string;
    details?: Record<string, unknown>;
  }): BridgeDebugEvent {
    return this.debugTelemetry.recordEvent(input);
  }

  /**
   * 计算酒馆本轮原始提示词的 UTF-8 字节数（JSON 序列化口径，含 role 与分段标记）。
   *
   * 与 `injectedPromptBytes` 使用同一字节口径，保证省流百分比可解释。
   */
  private measureRawPromptBytes(messages: readonly ChatMessage[]): number {
    let total = 0;
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue;
      try {
        total += Buffer.byteLength(JSON.stringify(message), 'utf8');
      } catch {
        total += Buffer.byteLength(String((message as ChatMessage).content ?? ''), 'utf8');
      }
    }
    return total;
  }

  /** 计算 Diff 省流百分比（0..100，保留 1 位小数；raw<=0 时返回 0）。 */
  private computeSavedBytesPercent(
    rawBytes: number | undefined,
    injectedBytes: number | undefined,
  ): number {
    const raw = Number(rawBytes);
    const injected = Number(injectedBytes);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    if (!Number.isFinite(injected) || injected < 0) return 0;
    const percent = (1 - injected / raw) * 100;
    const clamped = Math.min(100, Math.max(0, percent));
    return Math.round(clamped * 10) / 10;
  }

  /** 回合触发来源判定（失败 / 超时 / 中止等分支同样需要准确来源）。 */
  private triggerSourceOf(turn: ActiveTurn): TurnTriggerSource {
    if (turn.isRetry === true) return 'retry';
    if (turn.isCardAction === true) return 'card_go';
    return turn.triggerSource ?? 'normal';
  }

  /**
   * 把活跃槽位落库为一条 `TurnDebugRecord`（幂等，成功结束时只落一次）。
   *
   * 任何异常都绝不影响主链路：UI 追踪缺字段时按已有值如实记录。
   */
  protected finalizeTurnDebug(
    turn: ActiveTurn,
    outcome: TurnDebugRecord['outcome'],
    extra: {
      errorReason?: string;
      reply?: string;
      messageIndex?: number;
      stChatLengthAfter?: number;
      tokenUsage?: unknown;
      conversationTokens?: unknown;
    } = {},
  ): TurnDebugRecord | null {
    if (turn.debugRecordId !== null) return null;
    try {
      const now = Date.now();
      const startedAt = Number.isFinite(turn.turnStartedAt)
        ? turn.turnStartedAt
        : turn.createdAt;
      const prepareMs =
        turn.promptReceivedAt !== null
          ? Math.max(0, turn.promptReceivedAt - startedAt)
          : null;
      const modelMs =
        turn.promptReceivedAt !== null && turn.completeReceivedAt !== null
          ? Math.max(0, turn.completeReceivedAt - turn.promptReceivedAt)
          : null;
      const writebackMs =
        turn.completeReceivedAt !== null && turn.writebackDoneAt !== null
          ? Math.max(0, turn.writebackDoneAt - turn.completeReceivedAt)
          : null;
      const reply = typeof extra.reply === 'string' ? extra.reply : '';
      const conversationState = this.conversationStateFor(turn.conversationId);
      const stChatLengthAfter =
        Number.isFinite(Number(extra.stChatLengthAfter))
          ? Math.trunc(Number(extra.stChatLengthAfter))
          : this.latestLayerChatLengthAfter(turn.conversationId);

      const record = this.debugTelemetry.recordTurn({
        conversationId: turn.conversationId,
        ...(turn.characterName ? { characterName: turn.characterName } : {}),
        ...(turn.chatId ? { chatId: turn.chatId } : {}),
        triggerSource: this.triggerSourceOf(turn),
        ...(turn.diffMode ? { mode: turn.diffMode } : {}),
        outcome,
        ...(extra.errorReason ? { errorReason: extra.errorReason } : {}),
        startedAt,
        prepareMs,
        modelMs,
        writebackMs,
        totalMs: Math.max(0, now - startedAt),
        ...(turn.debugRawMessageCount !== undefined
          ? { rawMessageCount: turn.debugRawMessageCount }
          : {}),
        ...(turn.debugRawPromptBytes !== undefined
          ? { rawPromptBytes: turn.debugRawPromptBytes }
          : {}),
        ...(turn.debugInjectedPromptBytes !== undefined
          ? { injectedPromptBytes: turn.debugInjectedPromptBytes }
          : {}),
        ...(turn.debugRawPromptBytes !== undefined &&
        turn.debugInjectedPromptBytes !== undefined
          ? {
              savedBytesPercent: this.computeSavedBytesPercent(
                turn.debugRawPromptBytes,
                turn.debugInjectedPromptBytes,
              ),
            }
          : {}),
        ...(turn.debugAddedSystemBlocks !== undefined
          ? { addedSystemBlocks: turn.debugAddedSystemBlocks }
          : {}),
        ...(turn.debugSkippedSystemBlocks !== undefined
          ? { skippedSystemBlocks: turn.debugSkippedSystemBlocks }
          : {}),
        ...(turn.debugOverflowChunkCount !== undefined
          ? { overflowChunkCount: turn.debugOverflowChunkCount }
          : {}),
        ...(turn.debugOverflowInlineBytes !== undefined
          ? { overflowInlineBytes: turn.debugOverflowInlineBytes }
          : {}),
        ...(turn.debugOverflowTotalBytes !== undefined
          ? { overflowTotalBytes: turn.debugOverflowTotalBytes }
          : {}),
        overflowChunksRead: Math.max(0, Math.trunc(turn.overflowChunksRead || 0)),
        ...(reply ? { replyChars: reply.length, replyBytes: Buffer.byteLength(reply, 'utf8') } : {}),
        ...(Number.isFinite(Number(extra.messageIndex))
          ? { messageIndex: Math.trunc(Number(extra.messageIndex)) }
          : {}),
        ...(turn.stChatLengthBefore !== undefined
          ? { stChatLengthBefore: turn.stChatLengthBefore }
          : conversationState?.pendingRollbackChatLength !== undefined
            ? { stChatLengthBefore: conversationState.pendingRollbackChatLength }
            : {}),
        ...(stChatLengthAfter !== undefined ? { stChatLengthAfter } : {}),
        ...(turn.rollbackToChatLength !== null
          ? { rollbackToChatLength: turn.rollbackToChatLength }
          : {}),
        poppedLayers: Math.max(0, Math.trunc(turn.poppedLayers || 0)),
        ...(extra.tokenUsage !== undefined ? { tokenUsage: extra.tokenUsage } : {}),
      });

      turn.debugRecordId = record.id;
      if (extra.tokenUsage !== undefined || extra.conversationTokens !== undefined) {
        this.debugTelemetry.updateConversationTokens(
          turn.conversationId,
          extra.conversationTokens,
          extra.tokenUsage,
        );
      }
      return record;
    } catch {
      // 遥测绝不影响回合主链路。
      return null;
    }
  }


  /**
   * 记录一条指令执行事件（`command` 类别 `info`）。
   *
   * 只允许阶段名、计数与状态；绝不记录指令参数中的用户正文。
   */
  private recordCommandDebug(
    command: string,
    conversationId: string,
    details: Record<string, unknown> = {},
  ): void {
    try {
      this.recordDebugEvent({
        level: 'info',
        category: 'command',
        event: 'command_executed',
        conversationId,
        summary: '执行指令 ' + command,
        details: {
          command,
          ...details,
        },
      });
    } catch {
      // 遥测异常绝不影响指令主链路。
    }
  }
  /**
   * 记录一次「未进入槽位即被阻断」的回合（超时 / 无面板 / 防串台 / 其他会话活跃）。
   *
   * 只在 `/prepare` 已确认要处理普通消息（非控制指令、非 passthrough）
   * 之后调用，保证遥测里不会出现海量无关的 passthrough 记录。
   */
  private recordBlockedTurnDebug(
    conversationId: string,
    outcome: TurnDebugRecord['outcome'],
    errorReason: string,
    startedAt: number,
    extra: {
      characterName?: string;
      chatId?: string;
      mode?: 'full' | 'incremental' | 'rewind';
      stChatLengthBefore?: unknown;
      rollbackToChatLength?: number | null;
      poppedLayers?: number;
    } = {},
  ): TurnDebugRecord {
    const now = Date.now();
    const chatLengthBefore = Number(extra.stChatLengthBefore);
    const record = this.debugTelemetry.recordTurn({
      conversationId,
      ...(extra.characterName ? { characterName: extra.characterName } : {}),
      ...(extra.chatId ? { chatId: extra.chatId } : {}),
      triggerSource: this.peekTriggerSourceHint(conversationId),
      ...(extra.mode ? { mode: extra.mode } : {}),
      outcome,
      errorReason,
      startedAt,
      prepareMs: Math.max(0, now - startedAt),
      modelMs: null,
      writebackMs: null,
      totalMs: Math.max(0, now - startedAt),
      ...(Number.isFinite(chatLengthBefore) && chatLengthBefore >= 0
        ? { stChatLengthBefore: Math.trunc(chatLengthBefore) }
        : {}),
      ...(Number.isFinite(Number(extra.rollbackToChatLength))
        ? { rollbackToChatLength: Math.trunc(Number(extra.rollbackToChatLength)) }
        : {}),
      poppedLayers: Math.max(0, Math.trunc(Number(extra.poppedLayers) || 0)),
      overflowChunksRead: 0,
    });
    try {
      this.recordDebugEvent({
        level: outcome === 'skipped' ? 'info' : 'warn',
        category: 'turn',
        event: 'turn_blocked',
        conversationId,
        summary:
          '回合未开始 outcome=' + outcome + ' reason=' + errorReason,
        details: {
          outcome,
          reason: errorReason,
          triggerSource: record.triggerSource,
          ...(extra.mode ? { mode: extra.mode } : {}),
        },
      });
    } catch {
      // 遥测异常绝不影响主链路。
    }
    return record;
  }

  /**
   * 消费下一回合触发来源提示（槽位分配时调用，一次性）。
   *
   * 提示严格按 `conversationId` 隔离：其它会话的回合既读不到也清不掉，
   * 超过 {@link TRIGGER_SOURCE_HINT_TTL_MS} 的陈旧提示自动失效。
   */
  private consumeTriggerSourceHint(conversationId: string): TurnTriggerSource {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return 'normal';
    const hint = this.triggerSourceHints.get(cid);
    if (!hint) return 'normal';
    this.triggerSourceHints.delete(cid);
    if (Date.now() - hint.at > TRIGGER_SOURCE_HINT_TTL_MS) return 'normal';
    return hint.source;
  }

  /** 只读取提示（不消费），供阻断分支记录来源用。 */
  private peekTriggerSourceHint(conversationId: string): TurnTriggerSource {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return 'normal';
    const hint = this.triggerSourceHints.get(cid);
    if (!hint) return 'normal';
    if (Date.now() - hint.at > TRIGGER_SOURCE_HINT_TTL_MS) return 'normal';
    return hint.source;
  }

  /** 标记下一回合的触发来源（`!sync` / 面板重同步，按会话隔离）。 */
  private markTriggerSourceHint(
    conversationId: string,
    source: TurnTriggerSource,
  ): void {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return;
    this.triggerSourceHints.set(cid, { source, at: Date.now() });
  }
  /** 读取该会话栈顶层已提交的 `stChatLengthAfter`（缺失时返回 undefined）。 */
  private latestLayerChatLengthAfter(conversationId: string): number | undefined {
    const layers = this.conversationStateFor(conversationId)?.turnLayers;
    const topLayer = layers && layers.length > 0 ? layers[layers.length - 1] : null;
    const value = Number(topLayer?.stChatLengthAfter);
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
  }

  /** 回合结束时统一落库 + 记录一条 `turn` 事件（幂等）。 */
  protected settleTurnDebug(
    turn: ActiveTurn,
    outcome: TurnDebugRecord['outcome'],
    extra: {
      errorReason?: string;
      reply?: string;
      messageIndex?: number;
      stChatLengthAfter?: number;
      tokenUsage?: unknown;
      conversationTokens?: unknown;
      summary?: string;
      details?: Record<string, unknown>;
    } = {},
  ): TurnDebugRecord | null {
    const record = this.finalizeTurnDebug(turn, outcome, extra);
    if (!record) return null;
    try {
      this.recordDebugEvent({
        level: outcome === 'ok' ? 'info' : outcome === 'skipped' ? 'info' : 'warn',
        category: 'turn',
        event: 'turn_finished',
        conversationId: turn.conversationId,
        summary:
          extra.summary ??
          '回合结束 outcome=' +
            outcome +
            ' trigger=' +
            record.triggerSource +
            ' total=' +
            record.totalMs +
            'ms prepare=' +
            (record.prepareMs ?? -1) +
            'ms model=' +
            (record.modelMs ?? -1) +
            'ms writeback=' +
            (record.writebackMs ?? -1) +
            'ms',
        details: {
          outcome,
          triggerSource: record.triggerSource,
          ...(record.mode ? { mode: record.mode } : {}),
          ...(turn.compactionRebuild
            ? {
                compactionRebuild: true,
                compactionDetected: 'new_checkpoint',
              }
            : {}),
          ...(record.errorReason ? { reason: record.errorReason } : {}),
          prepareMs: record.prepareMs,
          modelMs: record.modelMs,
          writebackMs: record.writebackMs,
          totalMs: record.totalMs,
          ...(record.savedBytesPercent !== undefined
            ? { savedBytesPercent: record.savedBytesPercent }
            : {}),
          ...(record.overflowChunkCount !== undefined
            ? { overflowChunkCount: record.overflowChunkCount }
            : {}),
          overflowChunksRead: record.overflowChunksRead ?? 0,
          ...(extra.details ?? {}),
        },
      });
    } catch {
      // 忽略遥测异常。
    }
    return record;
  }
  /* ------------------------------------------------------------------ *
   * 快照
   * ------------------------------------------------------------------ */

  isEnabled(): boolean {
    return this.state.enabled;
  }

  getActiveTurnState(): TurnState {
    return this.activeTurn ? this.activeTurn.state : 'idle';
  }

  isUiOnline(): boolean {
    if (this.sseClients.size > 0) return true;
    return (
      this.lastUiHeartbeatAt > 0 &&
      Date.now() - this.lastUiHeartbeatAt < UI_HEARTBEAT_WINDOW_MS
    );
  }

  getUiPresence(): UiPresence {
    return { ...this.uiPresence };
  }

  /** 当前活跃会话 ID（诊断 / 测试只读入口，Step 13B）。 */
  getActiveAgyConversationId(): string {
    return this.activeAgyConversationId;
  }

  /** 活跃会话 ID 的语义别名（`/ui/*` 路由回退用）。 */
  getActiveConversationId(): string {
    return this.activeAgyConversationId;
  }

  /** Antigravity 侧是否处于 `leaving` 会话切换过渡窗（Step 13C）。 */
  isLeftSwitching(): boolean {
    return !this.activeAgyConversationId && Date.now() < this.leftSwitchingUntilMs;
  }

  /** 清除 leaving 过渡窗及其到期计时器（新导航 / Hook 切换 / 关闭时调用）。 */
  private clearLeftSwitching(): void {
    this.leftSwitchingUntilMs = 0;
    if (this.leftSwitchingTimer) {
      clearTimeout(this.leftSwitchingTimer);
      this.leftSwitchingTimer = null;
    }
  }

  /**
   * 开启 `leaving` 过渡窗，并安排到期自动落定（Step 13D-Fix2）。
   *
   * 到期时若仍无新会话到达（`activeAgyConversationId` 仍为空），必须主动
   * 广播一次干净的未绑定状态，让 UI 从「同步对话中…」平滑落定，
   * 绝不回弹旧会话绑定。计时器 `.unref()`，绝不阻止进程 / 测试退出。
   */
  private beginLeftSwitching(): void {
    this.leftSwitchingUntilMs = Date.now() + this.leavingWindowMs;
    if (this.leftSwitchingTimer) clearTimeout(this.leftSwitchingTimer);
    const timer = setTimeout(() => {
      this.leftSwitchingTimer = null;
      // 期间已收到新会话 / 已关闭过渡窗：以最新状态为准，绝不重复广播。
      if (this.activeAgyConversationId || this.leftSwitchingUntilMs === 0) return;
      this.leftSwitchingUntilMs = 0;
      bridgeLog('left switching window expired: settle to unbound state');
      // 仅通知独立窗口与未绑定面板落定，绝不向已绑定其它会话的内置面板广播空态。
      this.broadcastStatusToStandalone('');
    }, this.leavingWindowMs);
    timer.unref?.();
    this.leftSwitchingTimer = timer;
  }

  /**
   * 刷新独立窗口在线标记（供 PreInvocation Hook 零网络读取）。
   *
   * 只有存在在线独立窗口时才写；独立窗口全部下线后写一次 `online=false`，
   * 使 Hook 立刻回到完全零网络快路径。写入节流，绝不每次心跳都落盘。
   */
  private refreshStandalonePresence(force = false): void {
    const now = Date.now();
    if (
      !force &&
      now - this.lastStandalonePresenceWriteAt <
        STANDALONE_PRESENCE_WRITE_INTERVAL_MS
    ) {
      return;
    }
    const online = [...this.sseClients].some(
      (client) =>
        client.standaloneWindow === true &&
        !client.res.writableEnded &&
        !client.res.destroyed,
    );
    if (!online && this.lastStandalonePresenceWriteAt === 0 && !force) return;
    this.lastStandalonePresenceWriteAt = now;
    const file = path.join(this.options.pluginDataDir, STANDALONE_PRESENCE_FILE);
    const temp = `${file}.${process.pid}.tmp`;
    const serialized = JSON.stringify({
      online,
      activeConversationId: this.activeAgyConversationId,
      updatedAt: nowIso(),
    });
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temp, serialized, 'utf8');
      fs.renameSync(temp, file);
    } catch {
      // Windows 偶发 rename 占用：退化为直接覆盖，尽量保证标记可用。
      try {
        fs.writeFileSync(file, serialized, 'utf8');
      } catch {
        // 忽略。
      }
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // 忽略清理失败。
      }
    }
  }

  /** 单个 UI 客户端当前打开的聊天键；欢迎页 / 无打开聊天恒为空。 */
  private clientChatKey(client: SseClient | null | undefined): string {
    if (!client || client.hasOpenChat !== true) return '';
    const characterName = String(client.characterName ?? '').trim();
    const chatId = String(client.chatId ?? '').trim();
    if (!characterName || !chatId) return '';
    return buildChatKey(characterName, chatId);
  }

  /**
   * 观测当前活跃酒馆 UI（Step 13B）。
   *
   * 优先级：可见独立窗口 > 可见面板 > 独立窗口 > 最新心跳。欢迎页或无打开
   * 聊天返回空 `chatKey`（仍然 `known=true`，表示已明确观测到欢迎页）。
   * 完全没有在线 UI 且没有近期心跳时返回 `known=false`，调用方据此跳过
   * 不一致暂停，避免“浏览器还没打开”被误判为串台。
   */
  private currentStPresence(): CurrentStPresence {
    const now = Date.now();
    const online = [...this.sseClients].filter(
      (client) => !client.res.writableEnded && !client.res.destroyed,
    );
    // Step 13D-Fix2：只采信仍在心跳有效期内的面板。旧面板 / 已切走面板的
    // 残留心跳若继续参与排序，会把「酒馆已在欢迎页」误判成「打开了别的聊天」，
    // 进而让 UI 显示「应切回」而不是「请打开」。
    const reported = online.filter(
      (client) =>
        client.lastHeartbeatAt > 0 &&
        now - client.lastHeartbeatAt < UI_HEARTBEAT_WINDOW_MS,
    );

    if (reported.length > 0) {
      const ranked = [...reported]
        .filter((client) => !this.isUiClientWarmingUp(client))
        .sort((left, right) => {
        const rank = (client: SseClient): number =>
          (client.visible ? 4 : 0) +
          (client.standaloneWindow ? 2 : 0) +
          (client.hasOpenChat ? 1 : 0);
        const rankDiff = rank(right) - rank(left);
        if (rankDiff !== 0) return rankDiff;
        const heartbeatDiff = right.lastHeartbeatAt - left.lastHeartbeatAt;
        if (heartbeatDiff !== 0) return heartbeatDiff;
        const heartbeatSeqDiff = right.lastHeartbeatSeq - left.lastHeartbeatSeq;
        if (heartbeatSeqDiff !== 0) return heartbeatSeqDiff;
        return compareLeaderCandidates(left, right);
      });
      // Step 16：冷启动尚未就绪的面板只算「在线」，绝不算「已明确观测」。
      // 全部面板都在预热时直接落到下面的汇总 / 未知分支，绝不误暂停。
      const primary = ranked[0];
      if (!primary) return { known: false, characterName: '', chatId: '', chatKey: '' };
      const characterName = String(primary.characterName ?? '').trim();
      const chatId = String(primary.chatId ?? '').trim();
      return {
        known: true,
        characterName,
        chatId,
        chatKey: this.clientChatKey(primary),
      };
    }

    // 无在线 / 尚无心跳的 SSE 连接：仅在近期明确心跳过时使用汇总观测。
    const fresh =
      this.lastUiHeartbeatAt > 0 &&
      Date.now() - this.lastUiHeartbeatAt < UI_HEARTBEAT_WINDOW_MS;
    if (fresh) {
      const characterName = String(this.uiPresence.characterName ?? '').trim();
      const chatId = String(this.uiPresence.chatId ?? '').trim();
      // Step 13D-Fix2：心跳已明确上报「欢迎页 / 未打开聊天」时同样是可信观测，
      // 必须返回 known=true + 空 chatKey（而不是「未知」），
      // 否则欢迎页暂停会被误判为「无法观测」而继续保留旧暂停原因。
      if (this.uiPresence.hasOpenChat === false) {
        return {
          known: true,
          characterName: '',
          chatId: '',
          chatKey: '',
        };
      }
      if (characterName && chatId) {
        return {
          known: true,
          characterName,
          chatId,
          chatKey: buildChatKey(characterName, chatId),
        };
      }
    }

    return { known: false, characterName: '', chatId: '', chatKey: '' };
  }

  /**
   * 按「酒馆聊天」反查已绑定的 AGY 会话（局域网远程视角的唯一入口）。
   *
   * 排序规则（严格稳定）：
   * 1. `enabled === true`（权重 2）：当前正在接管该聊天的会话优先；
   * 2. `pausedByMismatch === true`（权重 1）：曾因欢迎页自动暂停、可自动恢复；
   * 3. 其他历史绑定（权重 0）：仅作只读展示与手动恢复来源。
   *
   * 同权重按 `updatedAt` 降序（缺失 / 非法视为最旧）。空角色名 / 空聊天
   * ID 一律返回空串，绝不猜测绑定目标。
   */
  resolveBoundConversationForChat(
    characterName: string,
    chatId: string,
  ): string {
    const name = String(characterName ?? '').trim();
    const chat = String(chatId ?? '').trim();
    if (!name || !chat) return '';
    const chatKey = buildChatKey(name, chat);
    if (!chatKey) return '';

    const candidates: Array<{ conversationId: string; weight: number; updatedAtMs: number }> = [];
    for (const [conversationId, item] of Object.entries(
      this.state.conversations ?? {},
    )) {
      if (!item || typeof item !== 'object') continue;
      const conversation = item as ConversationPromptState;
      if (boundChatKeyOf(conversation) !== chatKey) continue;
      const weight =
        conversation.enabled === true
          ? 2
          : conversation.pausedByMismatch === true
            ? 1
            : 0;
      candidates.push({
        conversationId,
        weight,
        updatedAtMs: conversationUpdatedAtMs(conversation),
      });
    }
    if (candidates.length === 0) return '';
    candidates.sort((left, right) => {
      if (left.weight !== right.weight) return right.weight - left.weight;
      if (left.updatedAtMs !== right.updatedAtMs) {
        return right.updatedAtMs - left.updatedAtMs;
      }
      return left.conversationId < right.conversationId
        ? -1
        : left.conversationId > right.conversationId
          ? 1
          : 0;
    });
    return candidates[0]!.conversationId;
  }

  /**
   * 局域网远程客户端「自己当前打开的酒馆聊天」。
   *
   * 优先按本次请求携带的 `clientId` 找到对应 SSE 连接上报的聊天；找不到
   * 时回落到全局观测（`currentStPresence()`），保证刚连上尚未发心跳的
   * 手机也能按 `currentStPresence()` 得到同一口径结果。
   */
  private remoteClientPresence(
    clientId?: string,
    client?: SseClient | null,
  ): { characterName: string; chatId: string; chatKey: string } {
    const target =
      client ?? (String(clientId ?? '').trim() ? this.findClientById(String(clientId).trim()) : null);
    if (target) {
      if (target.hasOpenChat === true) {
        const characterName = String(target.characterName ?? '').trim();
        const chatId = String(target.chatId ?? '').trim();
        if (characterName && chatId) {
          return { characterName, chatId, chatKey: buildChatKey(characterName, chatId) };
        }
      }
      // 远程客户端已上报过心跳且明确停在欢迎页（无打开聊天）：绝不回落到全局
      // uiPresence，避免误把其他窗口或历史残留聊天当成手机当前页面。
      if (target.lastHeartbeatAt > 0) {
        return { characterName: '', chatId: '', chatKey: '' };
      }
    }
    const presence = this.currentStPresence();
    return {
      characterName: presence.characterName,
      chatId: presence.chatId,
      chatKey: presence.chatKey,
    };
  }

  /**
   * 计算酒馆当前打开聊天的反向绑定归属摘要（Step 13D）。
   *
   * 用于底栏提示：酒馆停在哪个对话、该对话是否正绑定在当前 Antigravity 会话，
   * 或被其它哪些历史会话绑定（按 `updatedAt` 降序，缺失/非法时间视为最旧）。
   *
   * @param activeConversationId 当前活跃 Antigravity 会话 ID（可为空）。
   * @param presence 本次观测结果；缺省重新采样 `currentStPresence()`。
   */
  computeCurrentChatBinding(
    activeConversationId: string,
    presence?: CurrentStPresence,
  ): CurrentChatBindingSummary {
    const activeId = String(activeConversationId ?? '').trim();
    const observed = presence ?? this.currentStPresence();
    if (!observed.known || !observed.chatKey) {
      return { status: 'none' };
    }

    const boundEntries: Array<[string, ConversationPromptState]> = [];
    for (const [cid, conversation] of Object.entries(
      this.state.conversations ?? {},
    )) {
      if (!conversation || typeof conversation !== 'object') continue;
      if (boundChatKeyOf(conversation) !== observed.chatKey) continue;
      boundEntries.push([cid, conversation as ConversationPromptState]);
    }
    boundEntries.sort(
      (left, right) =>
        conversationUpdatedAtMs(right[1]) - conversationUpdatedAtMs(left[1]),
    );

    if (activeId && boundEntries.some(([cid]) => cid === activeId)) {
      return {
        status: 'matched_current',
        currentConversationId: activeId,
      };
    }

    const others = boundEntries.filter(([cid]) => cid !== activeId);
    if (others.length > 0) {
      return {
        status: 'bound_other',
        otherConversationIds: others.map(([cid]) => cid),
        otherCount: others.length,
      };
    }

    return { status: 'unbound' };
  }

  /**
   * 局域网远程视角的反向绑定归属摘要。
   *
   * 与 {@link computeCurrentChatBinding} 的唯一区别：本机术语「此聊天已绑
   * 其他 AGY 对话」（`bound_other`）在远程视角下毫无意义——手机只关心
   * 「这个聊天绑没绑、绑的是不是正在服务它的那个会话」。因此这里只产出
   * `none` / `unbound` / `matched_current` 三种状态，绝不出 `bound_other`。
   */
  computeRemoteChatBinding(
    remoteConversationId: string,
    presence?: CurrentStPresence,
  ): CurrentChatBindingSummary {
    const remoteId = String(remoteConversationId ?? '').trim();
    const observed = presence ?? this.currentStPresence();
    if (!observed.known || !observed.chatKey) {
      return { status: 'none' };
    }
    if (!remoteId) return { status: 'unbound' };
    return { status: 'matched_current', currentConversationId: remoteId };
  }

  private mismatchReasonFor(
    presence: CurrentStPresence,
    conversation?: ConversationPromptState | null,
  ): string {
    if (presence.chatKey) return MISMATCH_REASON_OTHER_CHAT;
    const boundName = String(conversation?.characterName ?? '').trim();
    return boundName
      ? `酒馆当前停留在欢迎页，请点开「${boundName}」聊天自动恢复`
      : MISMATCH_REASON_WELCOME;
  }

  /** 通过对象引用反查会话 ID（绝不猜测 / 自造 ID）。 */
  private conversationIdOfState(
    conversation: ConversationPromptState | null | undefined,
  ): string {
    if (!conversation) return '';
    for (const [conversationId, item] of Object.entries(
      this.state.conversations ?? {},
    )) {
      if (item === conversation) return conversationId;
    }
    return '';
  }

  /** 收集除指定会话外、已持有该聊天键的所有会话（按对象引用二次排除）。 */
  private collectOtherBoundConversations(
    chatKey: string,
    excludeConversationId: string,
    excludeConversation?: ConversationPromptState | null,
  ): Array<{ conversationId: string; conversation: ConversationPromptState }> {
    const targetKey = String(chatKey ?? '').trim();
    if (!targetKey) return [];
    const excluded = String(excludeConversationId ?? '').trim();
    const others: Array<{
      conversationId: string;
      conversation: ConversationPromptState;
    }> = [];
    for (const [conversationId, item] of Object.entries(
      this.state.conversations ?? {},
    )) {
      if (!item || typeof item !== 'object') continue;
      if (excluded && conversationId === excluded) continue;
      const conversation = item as ConversationPromptState;
      if (excludeConversation && conversation === excludeConversation) continue;
      if (boundChatKeyOf(conversation) !== targetKey) continue;
      others.push({ conversationId, conversation });
    }
    return others;
  }

  /**
   * 查找其它持有同一酒馆聊天的 AGY 会话（Step 15-Fix10，1:1 互斥基础）。
   *
   * 用于自动首绑互斥判定与显式接管的原子解绑；`excludeConversationId`
   * 永远是当前会话自身。
   */
  private findOtherConversationsBoundToChat(
    chatKey: string,
    excludeConversationId?: string,
  ): Array<{ conversationId: string; conversation: ConversationPromptState }> {
    return this.collectOtherBoundConversations(
      chatKey,
      String(excludeConversationId ?? '').trim(),
    );
  }

  /** 自动首绑被拒日志（仅在会话 / 目标变化时记录一次，绝不刷屏）。 */
  private recordAutoBindRefusal(
    conversationId: string,
    chatKey: string,
    reason: 'conversation_disabled' | 'chat_already_bound',
  ): void {
    const cid = String(conversationId ?? '').trim();
    const targetKey = String(chatKey ?? '').trim();
    const signature = reason + '|' + targetKey;
    if (this.autoBindRefusalSignatures.get(cid) === signature) return;
    this.autoBindRefusalSignatures.set(cid, signature);
    bridgeLog(
      'binding auto bind refused conversationId=' +
        shortId(cid) +
        ' reason=' +
        reason +
        ' target=' +
        formatChatKeyLog(targetKey),
    );
  }

  /** 成功绑定后重置拒绝签名，后续再次冲突仍可被记录。 */
  private clearAutoBindRefusal(conversationId: string): void {
    const cid = String(conversationId ?? '').trim();
    if (cid) this.autoBindRefusalSignatures.delete(cid);
  }

  /**
   * 显式接管：把目标聊天从其它 AGY 会话原子转交给当前会话（Step 15-Fix10）。
   *
   * 用户主动开启 / 重绑 / `!init` 即视为明确授权，必须保证同一聊天在任意
   * 时刻只有唯一持有者。原持有者一律：清空绑定 → 关闭开关 → 解除暂停 →
   * 重置层栈与增量哈希（避免残留脏层栈）→ 写一条绑定转移遥测。
   *
   * 本方法只修改内存与记录日志，落盘 / 广播由调用方在完整事务末尾执行。
   *
   * @returns 被解除持有的原会话 ID 列表（供调用方广播状态更新）。
   */
  private reassignChatBindingOwnership(
    chatKey: string,
    ownerConversationId: string,
    source = 'explicit',
  ): string[] {
    const targetKey = String(chatKey ?? '').trim();
    if (!targetKey) return [];
    const ownerId = String(ownerConversationId ?? '').trim();
    const holders = this.findOtherConversationsBoundToChat(targetKey, ownerId);
    if (holders.length === 0) return [];
    const formerConversationIds: string[] = [];
    for (const { conversationId, conversation } of holders) {
      const previousBound = boundChatKeyLog(conversation);
      this.clearChatBinding(conversation);
      conversation.enabled = false;
      conversation.pausedByMismatch = false;
      conversation.turnLayers = [];
      conversation.injectedSystemHashes = [];
      conversation.totalTurns = 0;
      conversation.turnsSinceRefresh = 0;
      conversation.lastFullInjectTurn = 0;
      conversation.pendingRollbackChatLength = undefined;
      conversation.forceFullNextTurn = false;
      conversation.updatedAt = nowIso();
      this.clearStaleNotice(conversation, 'binding_reassigned');
      this.clearAutoBindRefusal(conversationId);
      formerConversationIds.push(conversationId);
      bridgeLog(
        'binding reassigned from=' +
          shortId(conversationId) +
          ' to=' +
          shortId(ownerId) +
          ' chat=' +
          formatChatKeyLog(targetKey) +
          ' previous=' +
          previousBound +
          ' source=' +
          previewText(source, 40),
      );
      this.debugTelemetry.recordEvent({
        level: 'info',
        category: 'binding',
        event: 'binding_reassigned',
        conversationId,
        summary: '酒馆聊天绑定已转移至新的 AGY 会话，原会话桥接已自动关闭',
        details: {
          source: previewText(source, 40),
          chat: formatChatKeyLog(targetKey),
          assignedTo: shortId(ownerId),
        },
      });
    }
    syncBridgeStateEnabled(this.state);
    return formerConversationIds;
  }

  /**
   * 写入首次绑定 / 显式重绑的酒馆侧身份与头像（Step 13B）。
   *
   * Step 15-Fix10：默认拒绝「关闭态会话」与「已被其它会话持有」的自动写入，
   * 保证心跳 / 导航切换等自动路径绝不会抢占聊天；显式接管路径必须先调用
   * {@link reassignChatBindingOwnership} 并以 `explicit: true` 放行。
   *
   * 只要写入了新的有效绑定，旧 `staleBindingNotice` 一律失效并删除。
   *
   * @returns 是否真的写入了绑定。
   */
  private applyChatBinding(
    conversation: ConversationPromptState,
    characterName: string,
    chatId: string,
    avatar?: string,
    options: { explicit?: boolean } = {},
  ): boolean {
    const nextName = String(characterName ?? '').trim();
    const nextChatId = String(chatId ?? '').trim();
    if (!nextName || !nextChatId) return false;
    const targetKey = buildChatKey(nextName, nextChatId);
    const ownerConversationId = this.conversationIdOfState(conversation);
    if (options.explicit !== true) {
      if (conversation.enabled !== true) {
        this.recordAutoBindRefusal(
          ownerConversationId,
          targetKey,
          'conversation_disabled',
        );
        return false;
      }
      const otherHolders = this.collectOtherBoundConversations(
        targetKey,
        ownerConversationId,
        conversation,
      );
      if (otherHolders.length > 0) {
        this.recordAutoBindRefusal(
          ownerConversationId,
          targetKey,
          'chat_already_bound',
        );
        return false;
      }
    }
    conversation.characterName = nextName;
    conversation.chatId = nextChatId;
    conversation.chatKey = boundChatKeyOf(conversation);
    const nextAvatar = String(avatar ?? '').trim();
    if (nextAvatar) conversation.avatar = nextAvatar;
    conversation.updatedAt = nowIso();
    // 新绑定已生效：任何旧的失效绑定提示都必须彻底消失。
    this.clearStaleNotice(conversation, 'binding_written');
    this.clearAutoBindRefusal(ownerConversationId);
    return true;
  }

  /** 清空绑定（仅用于手动开启时酒馆侧明确停留在欢迎页）。 */
  private clearChatBinding(conversation: ConversationPromptState): void {
    conversation.characterName = '';
    conversation.chatId = '';
    conversation.chatKey = '';
    conversation.avatar = undefined;
    conversation.updatedAt = nowIso();
  }

  /* ------------------------------------------------------------------ *
   * 官方对话标题：绑定自动改名 + 标题缓存同步
   *
   * 全部为「旁路增强」：任何一步失败都只是少一条展示信息，绝不阻断、
   * 绝不回滚、绝不改变任何既有绑定 / 开关判定。
   * ------------------------------------------------------------------ */

  /**
   * 绑定成功后按角色卡名自动改一次官方对话名（每个绑定关系仅一次）。
   *
   * 去重键是持久化的 `autoRenamedForChatKey`：首次绑定或显式重绑到另一张
   * 角色卡时才写入并尝试改名；之后的聊天、心跳、重启都不会再次改名，
   * 因此绝不会覆盖用户事后在 AGY / Remote 里手动设置的标题。
   *
   * 名字先落盘 + 落内存待改名标记，再异步调用官方接口：即使 Launcher 尚未
   * 重启（代理端点 404）导致本次改名失败，标记仍会随下一次 `/prepare`
   * 作为 `pendingRenameTitle` 交给 Hook 兜底，改名绝不会静默丢失。
   */
  /**
   * 当前是否具备可用的桌面 Launcher 标题代理（纯只读、零副作用）。
   *
   * 生产环境 `renameConversationTitle` 始终是 async 包装函数（内部懒解析
   * `launcherPort`）；无头 Linux 模式下 `launcherPort === 0`，必须以
   * `isLauncherTitleProxyAvailable()` 为准，避免误标 `autoRenamedForChatKey`
   * 或阻断无头 `!init` 改名注入。
   */
  private hasLauncherTitleProxy(): boolean {
    if (typeof this.options.isLauncherTitleProxyAvailable === 'function') {
      try {
        return this.options.isLauncherTitleProxyAvailable() === true;
      } catch {
        return false;
      }
    }
    return typeof this.options.renameConversationTitle === 'function';
  }

  private maybeAutoRenameConversation(
    conversationId: string,
    conversation: ConversationPromptState | null | undefined,
  ): void {
    try {
      const cid = String(conversationId ?? '').trim();
      if (!cid || !conversation) return;
      const characterName = String(conversation.characterName ?? '').trim();
      const chatKey = boundChatKeyOf(conversation);
      if (!characterName || !chatKey) return;
      if (conversation.autoRenamedForChatKey === chatKey) return;
      // 没有任何可用的桌面改名通道（无头 / 容器 CLI 未注入或未运行 Launcher 代理）时，
      // 绝不写入去重键：改名从未发生，保留「尚未完成改名」状态，交由无头
      // `!init` 的一次性改名脚本处理（见 `shouldInjectHeadlessRename`）。
      if (!this.hasLauncherTitleProxy()) {
        bridgeLog(
          'conversation auto rename skipped reason=no_launcher_proxy conversationId=' +
            shortId(cid),
        );
        return;
      }

      conversation.autoRenamedForChatKey = chatKey;
      this.pendingRenameTitles.set(cid, characterName);
      conversation.updatedAt = nowIso();
      this.saveState();
      bridgeLog(
        'conversation auto rename queued conversationId=' +
          shortId(cid) +
          ' title=' +
          previewText(characterName, 40) +
          ' chat=' +
          formatChatKeyLog(chatKey),
      );
      void this.flushConversationRename(cid, characterName);
    } catch (error) {
      bridgeLog(
        'conversation auto rename failed conversationId=' +
          shortId(conversationId) +
          ' reason=' +
          previewText(error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /**
   * 真正调用官方改名接口（异步、静默、绝不阻塞调用方）。
   *
   * 成功：写回 `conversationTitle`、清掉内存待改名标记、落盘并定向广播；
   * 失败：保留内存待改名标记，等 `!init` / `!on` 等控制指令的 `/prepare`
   * 把它带给 Hook 补做。
   */
  private async flushConversationRename(
    conversationId: string,
    title: string,
  ): Promise<void> {
    const rename = this.options.renameConversationTitle;
    if (typeof rename !== 'function') return;
    let renamed = false;
    try {
      renamed = (await rename(conversationId, title)) === true;
    } catch {
      renamed = false;
    }
    if (!renamed) {
      bridgeLog(
        'conversation auto rename pending fallback conversationId=' +
          shortId(conversationId),
      );
      return;
    }
    this.pendingRenameTitles.delete(conversationId);
    this.lastSyncedTitles.set(conversationId, title);
    const conversation = this.conversationStateFor(conversationId);
    if (!conversation) return;
    conversation.conversationTitle = title;
    conversation.updatedAt = nowIso();
    this.saveState();
    bridgeLog(
      'conversation auto renamed conversationId=' +
        shortId(conversationId) +
        ' title=' +
        previewText(title, 40),
    );
    this.emitBindingStatus(conversationId, 'target');
  }

  /**
   * 异步、节流地刷新某会话的官方对话标题（绝不阻塞心跳）。
   *
   * 15 秒内存 TTL 既保证用户手动改名后能自动同步，又避免每拍心跳都发请求；
   * 只有标题真的变化时才写盘并定向广播，静默失败一律忽略。
   */
  private maybeRefreshConversationTitle(
    conversationId: string,
    options: { force?: boolean } = {},
  ): void {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return;
    const infoFetcher = this.options.fetchConversationTitleInfo;
    const titleFetcher = this.options.fetchConversationTitle;
    const useInfo = typeof infoFetcher === 'function';
    if (!useInfo && typeof titleFetcher !== 'function') return;
    const now = Date.now();
    const last = this.titleRefreshedAt.get(cid) ?? 0;
    if (options.force !== true && last > 0 && now - last < this.titleRefreshTtlMs) {
      return;
    }
    this.titleRefreshedAt.set(cid, now);
    void (async () => {
      /**
       * `knownAnnotationStatus === false` 表示本次标题**来源未知**（旧注入点只给了
       * 纯字符串），此时只能保持原有的纯读取刷新行为，绝不允许触发任何改名，
       * 以免破坏既有单测与用户手动设置过的历史标题。
       */
      let knownAnnotationStatus = useInfo;
      let info: ConversationTitleInfo | null = null;
      try {
        if (useInfo) {
          info = await infoFetcher!(cid);
        }
      } catch {
        info = null;
      }
      if (!info && !useInfo && typeof titleFetcher === 'function') {
        let title: string | null = null;
        try {
          title = await titleFetcher(cid);
        } catch {
          title = null;
        }
        const plain = String(title ?? '').trim();
        info = plain
          ? { title: plain, source: 'none', hasAnnotation: false }
          : null;
        knownAnnotationStatus = false;
      }
      const next = String(info?.title ?? '').trim();
      if (!next) return;
      const conversation = this.conversationStateFor(cid);
      if (!conversation) return;

      const titleChanged =
        String(conversation.conversationTitle ?? '') !== next;
      if (titleChanged) {
        conversation.conversationTitle = next;
        conversation.updatedAt = nowIso();
        this.saveState();
        bridgeLog(
          'conversation title refreshed conversationId=' +
            shortId(cid) +
            ' title=' +
            previewText(next, 40),
        );
        this.emitBindingStatus(cid, 'target');
      }

      // 存量未手动改名会话的安全补改（Task 18 模块 3D）。
      // 只有明确知道官方标题来源（`annotation` / `summary`，绝不含旧版未知来源
      // `none`）且没有 `annotations.title` 时才敢自动补改角色卡名，
      // 用户手动改过的标题永远原样保留。
      if (!knownAnnotationStatus || !info || info.source === 'none') return;
      const characterName = String(conversation.characterName ?? '').trim();
      const chatKey = boundChatKeyOf(conversation);
      if (!characterName || !chatKey) return;
      if (conversation.autoRenamedForChatKey === chatKey) return;

      if (info.hasAnnotation === true) {
        // 用户已手动改名：绝不覆盖，只把去重键补上并落盘。
        conversation.autoRenamedForChatKey = chatKey;
        conversation.updatedAt = nowIso();
        this.saveState();
        bridgeLog(
          'conversation title keep user annotation conversationId=' +
            shortId(cid) +
            ' chat=' +
            formatChatKeyLog(chatKey),
        );
        // 标题展示已在上面按需刷新并广播过一次，这里绝不重复广播。
        return;
      }

      // 官方目前只有模型摘要：安全补改一次角色卡名。
      bridgeLog(
        'conversation title legacy summary auto rename conversationId=' +
          shortId(cid) +
          ' title=' +
          previewText(next, 40) +
          ' chat=' +
          formatChatKeyLog(chatKey),
      );
      this.maybeAutoRenameConversation(cid, conversation);
    })();
  }

  /** 该会话尚未完成的待改名目标（消费后清除，供 `/prepare` 一次性下发）。 */
  private consumePendingRenameTitle(conversationId: string): string {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return '';
    const pending = this.pendingRenameTitles.get(cid) ?? '';
    if (!pending) return '';
    this.pendingRenameTitles.delete(cid);
    return pending;
  }

  /**
   * `!init` / `!initq` / `!initp` 初始化时，若酒馆侧**明确**停留在欢迎页，
   * 清空旧绑定，回到「待首次绑定」态（Step 13B 规则 2）。
   *
   * 只在已明确观测到欢迎页时执行：无在线 UI（`known=false`）或酒馆已打开
   * 其它聊天时保留既有绑定，绝不因信息不足而误清。
   */
  private resetBindingOnWelcomePage(conversation: ConversationPromptState): void {
    const presence = this.currentStPresence();
    if (!presence.known || presence.chatKey) return;
    const hadBinding = boundChatKeyOf(conversation).length > 0;
    if (!hadBinding) return;
    this.clearChatBinding(conversation);
    bridgeLog(
      `init clear binding conversationId=${shortId(this.activeAgyConversationId)} reason=welcome_page`,
    );
  }

  /**
   * 显式初始化（`!init` / `!initq` / `!initp`）时按当前酒馆观测建立 1:1 绑定
   * （Step 15-Fix10）。
   *
   * 用户主动发送初始化指令即视为明确授权：酒馆当前已打开聊天时，若该聊天
   * 正被其它 AGY 会话持有则原子接管；欢迎页 / 无法观测时保持「待首次绑定」。
   *
   * @returns 被解除持有的原会话 ID 列表（由调用方在落盘后广播）。
   */
  private bindExplicitInitConversation(
    conversation: ConversationPromptState,
    conversationId: string,
    source: string,
  ): string[] {
    const presence = this.currentStPresence();
    if (!presence.known || !presence.chatKey) return [];
    const previousKey = boundChatKeyOf(conversation);
    const formerHolderIds = this.reassignChatBindingOwnership(
      presence.chatKey,
      conversationId,
      source,
    );
    if (presence.chatKey !== previousKey) {
      if (previousKey) conversation.avatar = undefined;
      if (
        this.applyChatBinding(
          conversation,
          presence.characterName,
          presence.chatId,
          undefined,
          { explicit: true },
        )
      ) {
        bridgeLog(
          `init explicit bind conversationId=${shortId(conversationId)} from=${formatChatKeyLog(previousKey)} to=${formatChatKeyLog(presence.chatKey)} source=${previewText(source, 20)} reassigned=${formerHolderIds.length}`,
        );
        // 首次绑定 / 显式重绑到另一张角色卡：把官方对话名改成角色卡名（只做一次）。
        this.maybeAutoRenameConversation(conversationId, conversation);
      }
    }
    return formerHolderIds;
  }

  /**
   * 绑定状态广播（Step 14-Fix9）。
   *
   * - `all`：既有全局广播（开关切换 / 显式重绑，所有面板都应收敛）；
   * - `target`：只发给独立窗口与目标会话自身面板，绝不让后台 iframe /
   *   `entering` 风暴把其它会话的内置面板卷进暂停广播。
   */
  private emitBindingStatus(
    conversationId: string,
    scope: 'all' | 'target' = 'all',
  ): void {
    if (scope === 'target') {
      this.broadcastStatusToStandalone(conversationId);
      return;
    }
    this.broadcastStatus(conversationId);
  }

  /** 不一致自动暂停：enabled=false + pausedByMismatch=true，落盘并广播。 */
  private pauseConversationByMismatch(
    conversationId: string,
    reason: 'left_switch' | 'right_switch' | 'prepare',
    scope: 'all' | 'target' = 'all',
  ): void {
    const conversation = this.conversationStateFor(conversationId);
    if (!conversation) return;
    conversation.enabled = false;
    conversation.pausedByMismatch = true;
    conversation.updatedAt = nowIso();
    syncBridgeStateEnabled(this.state);
    this.saveState();
    this.emitBindingStatus(conversationId, scope);
    bridgeLog(
      `binding mismatch pause conversationId=${shortId(conversationId)} trigger=${reason} bound=${boundChatKeyLog(conversation)} current=${formatChatKeyLog(this.currentStPresence().chatKey)} scope=${scope}`,
    );
    this.recordDebugEvent({
      level: 'warn',
      category: 'binding',
      event: 'binding_paused_by_mismatch',
      conversationId,
      summary: '酒馆聊天与绑定不一致，已自动暂停桥接',
      details: {
        trigger: reason,
        scope,
        bound: boundChatKeyLog(conversation),
        current: formatChatKeyLog(this.currentStPresence().chatKey),
      },
    });
  }

  /** 切回原绑定聊天：自动恢复 enabled=true 并清除暂停标记与旧提示。 */
  private resumeConversationFromMismatch(
    conversationId: string,
    conversation: ConversationPromptState,
    scope: 'all' | 'target' = 'all',
  ): void {
    conversation.enabled = true;
    conversation.pausedByMismatch = false;
    this.clearStaleNotice(conversation, 'resume_from_mismatch');
    conversation.updatedAt = nowIso();
    syncBridgeStateEnabled(this.state);
    this.saveState();
    this.emitBindingStatus(conversationId, scope);
    bridgeLog(
      `binding mismatch resume conversationId=${shortId(conversationId)} bound=${boundChatKeyLog(conversation)} scope=${scope}`,
    );
    this.recordDebugEvent({
      level: 'info',
      category: 'binding',
      event: 'binding_resumed_from_mismatch',
      conversationId,
      summary: '已切回原绑定聊天，桥接自动恢复',
      details: {
        scope,
        bound: boundChatKeyLog(conversation),
      },
    });
  }

  /**
   * 左右会话一致性自动暂停 / 恢复引擎（Step 13B）。
   *
   * `left_switch`：Antigravity 切换对话后按 `activeAgyConversationId` 对账；
   * `right_switch`：酒馆心跳上报角色 / 聊天 / 欢迎页后对账（优先当前活跃会话）。
   *
   * 关键安全约束：没有在线 UI 且没有近期明确观测（`presence.known=false`）时，
   * 绝不因为“浏览器还没打开”把已开启会话误暂停。
   */
  private reconcileActiveBinding(
    trigger: 'left_switch' | 'right_switch',
    options: {
      fallbackConversationId?: string;
      broadcastOnNoop?: boolean;
      /**
       * 广播范围（Step 14-Fix9）。
       *
       * `entering` 等「可能来自后台 / 瞬态」的信号必须传 `target`：只通知
       * 独立窗口与目标会话自身面板，绝不让其它会话的内置面板收到暂停广播。
       */
      broadcastScope?: 'all' | 'target';
    } = {},
  ): {
    conversationId: string;
    enabled: boolean;
    pausedByMismatch: boolean;
    boundChatKey: string;
    currentStChatKey: string;
  } {
    const scope = options.broadcastScope === 'target' ? 'target' : 'all';
    const fallbackConversationId = String(
      options.fallbackConversationId ?? '',
    ).trim();
    const conversationId =
      this.activeAgyConversationId ||
      (trigger === 'right_switch' ? fallbackConversationId : '');
    const emptyResult = {
      conversationId: '',
      enabled: false,
      pausedByMismatch: false,
      boundChatKey: '',
      currentStChatKey: '',
    };

    if (!conversationId) {
      // 情况 A：Antigravity 切到设置页 / 草稿页 / 尚未收到新导航。
      // 绝不改动任何会话的持久化开关，但必须显式下发干净的未绑定状态
      // （Step 13D-Fix2：旧会话绑定 / 暂停态 / 层数一律不得残留）。
      if (trigger === 'left_switch') {
        this.emitBindingStatus('', scope);
      }
      return emptyResult;
    }

    const conversation = this.conversationStateFor(conversationId);
    const wasEnabled = conversation?.enabled === true;
    const wasPaused = conversation?.pausedByMismatch === true;

    // 情况 B：从未开启过，或被用户主动关闭（pausedByMismatch 一定已被清除）。
    if (!conversation || (!wasEnabled && !wasPaused)) {
      if (trigger === 'left_switch' || options.broadcastOnNoop === true) {
        this.emitBindingStatus(conversationId, scope);
      }
      return {
        conversationId,
        enabled: false,
        pausedByMismatch: false,
        boundChatKey: boundChatKeyOf(conversation),
        currentStChatKey: this.currentStPresence().chatKey,
      };
    }

    const presence = this.currentStPresence();
    const boundKey = boundChatKeyOf(conversation);
    // Step 14-Fix9：已暂停 / 即将因不一致暂停的会话，必须先保守确认原绑定的
    // 酒馆聊天文件是否仍然存在；只有目录存在且完整扫描确认缺失时才清理，
    // 绝不能把「酒馆只是切到了别的聊天」误判成「聊天已被删除」。
    const mismatchOrPaused =
      !!boundKey &&
      (wasPaused || (presence.known && presence.chatKey !== boundKey));
    if (
      mismatchOrPaused &&
      this.clearStaleChatBindingIfMissing(conversationId, conversation, {
        broadcast: false,
      })
    ) {
      this.emitBindingStatus(conversationId, scope);
      return {
        conversationId,
        enabled: conversation.enabled === true,
        pausedByMismatch: false,
        boundChatKey: boundChatKeyOf(conversation),
        currentStChatKey: presence.chatKey,
      };
    }
    let changed = false;

    if (!boundKey) {
      // 待首次绑定：欢迎页绝不触发不一致暂停。
      if (!wasEnabled) {
        conversation.enabled = true;
        conversation.pausedByMismatch = false;
        conversation.updatedAt = nowIso();
        changed = true;
      } else if (wasPaused) {
        conversation.pausedByMismatch = false;
        conversation.updatedAt = nowIso();
        changed = true;
      }
      if (wasEnabled && presence.known && presence.chatKey) {
        // Step 15-Fix10：自动首绑必须严格互斥，目标聊天已被其它 AGY 会话
        // 持有时绝不抢占，保持未绑状态让 currentChatBinding 返回 bound_other。
        const otherHolders = this.findOtherConversationsBoundToChat(
          presence.chatKey,
          conversationId,
        );
        if (otherHolders.length === 0) {
          if (
            this.applyChatBinding(
              conversation,
              presence.characterName,
              presence.chatId,
            )
          ) {
            conversation.pausedByMismatch = false;
            changed = true;
            bridgeLog(
              `binding first bind conversationId=${shortId(conversationId)} target=${formatChatKeyLog(presence.chatKey)} trigger=${trigger}`,
            );
            // Task 18 模块 3B：自动首绑成功后同步官方对话名（每个绑定关系一次）。
            this.maybeAutoRenameConversation(conversationId, conversation);
          }
        } else {
          this.recordAutoBindRefusal(
            conversationId,
            presence.chatKey,
            'chat_already_bound',
          );
        }
      }
      if (changed) {
        syncBridgeStateEnabled(this.state);
        this.saveState();
      }
      if (trigger === 'left_switch' || options.broadcastOnNoop === true || changed) {
        this.emitBindingStatus(conversationId, scope);
      }
      return {
        conversationId,
        enabled: conversation.enabled === true,
        pausedByMismatch: conversation.pausedByMismatch === true,
        boundChatKey: boundChatKeyOf(conversation),
        currentStChatKey: presence.chatKey,
      };
    }

    // 已绑定但当前没有任何明确在线观测：保持现状，绝不误暂停。
    if (!presence.known) {
      if (trigger === 'left_switch') this.emitBindingStatus(conversationId, scope);
      return {
        conversationId,
        enabled: conversation.enabled === true,
        pausedByMismatch: conversation.pausedByMismatch === true,
        boundChatKey: boundKey,
        currentStChatKey: '',
      };
    }

    if (presence.chatKey === boundKey) {
      // 一致：暂停态自动恢复；原本开启则保持亮灯。
      if (wasPaused) {
        this.resumeConversationFromMismatch(conversationId, conversation, scope);
        changed = true;
      } else if (!wasEnabled) {
        conversation.enabled = true;
        conversation.updatedAt = nowIso();
        syncBridgeStateEnabled(this.state);
        this.saveState();
        changed = true;
      }
    } else if (wasEnabled) {
      // 不一致：自动暂停（含酒馆停在其它角色 / 其它聊天 / 欢迎页）。
      this.pauseConversationByMismatch(conversationId, trigger, scope);
      changed = true;
    }

    if (!changed && (trigger === 'left_switch' || options.broadcastOnNoop === true)) {
      this.emitBindingStatus(conversationId, scope);
    }

    return {
      conversationId,
      enabled: conversation.enabled === true,
      pausedByMismatch: conversation.pausedByMismatch === true,
      boundChatKey: boundKey,
      currentStChatKey: presence.chatKey,
    };
  }

  /**
   * 处理 `POST /active-conversation`（Step 13B）。
   *
   * 两种调用形态：
   * - `(req, res)`：真实路由，自行校验回环 + `body.secret` / `Authorization: Bearer`；
   * - `(body)`：单元测试 / 内部复用，直接返回对账结果。
   */
  handleActiveConversation(
    reqOrBody: BridgeRequestLike | Record<string, any>,
    res?: BridgeResponseLike,
  ): Record<string, unknown> | void {
    const isHttpRequest = !!res;
    const req = isHttpRequest ? (reqOrBody as BridgeRequestLike) : null;
    const body =
      isHttpRequest && req
        ? req.body && typeof req.body === 'object'
          ? req.body
          : {}
        : (reqOrBody as Record<string, any>);

    if (isHttpRequest && req && res) {
      // 零开关默认支持局域网 / Tailscale / WireGuard：不再按来源地址拦截，
      // 只保留 `bridgeSecret` 常量时间强校验作为唯一的鉴权边界。
      if (!this.verifyActiveConversationAuth(req, body)) {
        res.status(403).json({
          error: {
            message: 'Invalid bridge secret.',
            type: 'bridge_unauthorized',
          },
        });
        return;
      }
    }

    const conversationId = String(body.conversationId ?? '').trim();
    const reason = String(body?.reason ?? '').trim();
    // 可选焦点标记：旧客户端完全不传，缺省 undefined 时必须完全保持旧行为。
    const focused =
      typeof body?.focused === 'boolean' ? (body.focused as boolean) : undefined;
    // Step 14-Fix9：壳页 / 后台 iframe 的 `entering` 补发信号必须先防抖，
    // 且只允许定向广播；绝不能让瞬态信号触发其它会话面板的暂停广播。
    if (reason === 'entering') {
      const status = this.handleEnteringSignal(conversationId, { focused });
      const result = {
        ok: true,
        activeConversationId: this.activeAgyConversationId,
        conversationId: conversationId || undefined,
        payloadConversationId: String(status.conversationId ?? ''),
        enabled: status.enabled,
        pausedByMismatch: status.pausedByMismatch === true,
        switchingLeft: status.switchingLeft === true,
        boundCharacterName: status.boundCharacterName,
        boundChatId: status.boundChatId,
        currentStCharacterName: status.currentStCharacterName,
        currentStChatId: status.currentStChatId,
        mismatchReason: status.mismatchReason,
        status,
      };
      bridgeLog(
        'active-conversation entering conversationId=' +
          shortId(conversationId) +
          ' active=' +
          shortId(this.activeAgyConversationId) +
          ' applied=' +
          String(this.activeAgyConversationId === conversationId),
      );
      if (isHttpRequest && res) {
        res.status(200).json(result);
        return;
      }
      return result;
    }
    // Step 13D-Fix2：PreInvocation 在「未绑定、未开启桥接」的普通对话发消息时
    // 发来的轻量切换信号。与导航语义分开处理：
    // - 只在真正跨会话时广播一次，同会话重复调用保持 0 广播；
    // - 只发给独立窗口 / 目标会话面板，绝不惊动其它会话的内置面板。
    if (reason === 'hook_switch') {
      this.syncActiveConversationFromHook(conversationId, {
        isCommand: false,
      });
      const status = this.buildStatusPayload(conversationId);
      const result = {
        ok: true,
        activeConversationId: this.activeAgyConversationId,
        conversationId: conversationId || undefined,
        enabled: status.enabled,
        pausedByMismatch: status.pausedByMismatch === true,
        switchingLeft: status.switchingLeft === true,
        boundCharacterName: status.boundCharacterName,
        boundChatId: status.boundChatId,
        mismatchReason: status.mismatchReason,
        status,
      };
      if (isHttpRequest && res) {
        res.status(200).json(result);
        return;
      }
      return result;
    }
    if (!conversationId && reason === 'leaving') {
      // 旧会话已离开、宿主尚未上报新 GET：开启温和过渡窗并安排超时落定
      // （Step 13D-Fix2：到点无新导航也必须主动退出，绝不回弹旧对话）。
      this.beginLeftSwitching();
      this.leftDeparted = true;
    } else {
      // 收到非空会话，或明确的非 leaving 空态（如点击 + 新建空白会话）：立即结束过渡窗。
      this.clearLeftSwitching();
      this.leftDeparted = conversationId === '';
    }
    this.activeAgyConversationId = conversationId;
    // 空会话（leaving / 空白导航）仅定向通知独立窗口与未绑定面板，
    // 绝不向其它已绑定会话的内置面板广播熄灯状态。
    this.reconcileActiveBinding(
      'left_switch',
      conversationId ? undefined : { broadcastScope: 'target' },
    );
    const status = this.buildStatusPayload(conversationId);
    const result = {
      ok: true,
      activeConversationId: conversationId,
      conversationId: conversationId || undefined,
      enabled: status.enabled,
      pausedByMismatch: status.pausedByMismatch === true,
      switchingLeft: status.switchingLeft === true,
      boundCharacterName: status.boundCharacterName,
      boundChatId: status.boundChatId,
      currentStCharacterName: status.currentStCharacterName,
      currentStChatId: status.currentStChatId,
      mismatchReason: status.mismatchReason,
      status,
    };
    bridgeLog(
      `active-conversation conversationId=${shortId(conversationId)} reason=${reason || 'none'} enabled=${status.enabled} pausedByMismatch=${status.pausedByMismatch === true} switchingLeft=${status.switchingLeft === true}`,
    );

    if (isHttpRequest && res) {
      res.status(200).json(result);
      return;
    }
    return result;
  }

  /** `/active-conversation` 鉴权（fail-closed）：必须配置非空 bridgeSecret 并携带匹配的 body.secret / Bearer / x-bridge-secret。 */
  private verifyActiveConversationAuth(
    req: BridgeRequestLike,
    body: Record<string, any>,
  ): boolean {
    if (!this.bridgeSecret) return false;
    const headerValue = (name: string): string => {
      const raw = req.headers[name.toLowerCase()];
      return Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '');
    };
    const bearer =
      /^Bearer\s+(.+)$/i.exec(headerValue('authorization').trim())?.[1]?.trim() ??
      '';
    const provided =
      bearer || String(body.secret ?? '').trim() || headerValue('x-bridge-secret').trim();
    if (!provided) return false;
    const left = Buffer.from(provided, 'utf8');
    const right = Buffer.from(this.bridgeSecret, 'utf8');
    if (left.length !== right.length) return false;
    try {
      return crypto.timingSafeEqual(left, right);
    } catch {
      return false;
    }
  }

  /** 读取指定会话的 Diff 快照与绑定信息（缺失/旧格式时返回 undefined）。 */
  private conversationStateFor(
    conversationId: string,
  ): ConversationPromptState | undefined {
    if (!conversationId) return undefined;
    const state = this.state.conversations?.[conversationId];
    return state && typeof state === 'object'
      ? (state as ConversationPromptState)
      : undefined;
  }

  /** 获取（必要时创建）会话投影，供心跳绑定与开关切换使用。 */
  private ensureConversationState(conversationId: string): ConversationPromptState {
    const existing = this.conversationStateFor(conversationId);
    if (existing) return existing;

    if (!this.state.conversations) this.state.conversations = {};
    const created: ConversationPromptState = {
      characterName: '',
      chatId: '',
      chatKey: '',
      injectedSystemHashes: [],
      totalTurns: 0,
      turnsSinceRefresh: 0,
      lastFullInjectTurn: 0,
      lastInitialNumSteps: 0,
      updatedAt: nowIso(),
    };
    this.state.conversations[conversationId] = created;
    return created;
  }

  /**
   * UI 配置查询：按会话返回绑定角色/聊天与开关态。
   *
   * Step 13D-Fix2 口径（与 HELLO / STATUS_UPDATE / `/ui/heartbeat` 完全一致）：
   * - 已有活跃会话时，一律以**活跃会话**为准，旧 hash 查询绝不返回旧绑定；
   * - 无活跃会话（未选中 / 已离开）时：
   *   - 显式传入 conversationId 仍允许只读回查该会话的持久化绑定
   *     （F5 恢复 / 诊断兼容），但 `activeConversationId` 如实下发空串；
   *   - 未传 conversationId 时绝不再回落到「最近绑定的历史会话」，
   *     一律下发空绑定，避免旧对话的 Seraphina 串到未绑定对话。
   */
  getUiConfig(
    conversationId?: string,
    options: { remoteLan?: boolean; clientId?: string } = {},
  ): {
    enabled: boolean;
    conversationEnabled: boolean;
    conversationId?: string;
    boundCharacterName: string;
    boundChatId: string;
    boundConversationTitle: string;
    remoteLan: boolean;
    activeConversationId: string;
    currentChatBinding: CurrentChatBindingSummary;
    pausedByMismatch: boolean;
    mismatchReason: string;
    switchingLeft: boolean;
    layerCount: number;
    forceFullNextTurn: boolean;
  } {
    if (options?.remoteLan === true) {
      return this.getUiConfigForRemoteClient(conversationId, options.clientId);
    }
    const wanted = String(conversationId ?? '').trim();
    const activeId = this.activeAgyConversationId;
    // Step 13D-Fix2：
    // - 有活跃会话时：显式查询按该会话只读回查（调用方随后会按 active 过滤）；
    // - 无活跃会话但从未观测到「离开」：允许 F5 / 诊断只读回查持久化绑定；
    // - 已明确离开（leaving 或空态导航）：即使带旧 hash 也一律下发空绑定，
    //   绝不让旧对话的 Seraphina 在离开后重新串回页面。
    const effectiveId = activeId
      ? wanted || activeId
      : wanted && !this.leftDeparted
        ? wanted
        : '';
    const conversation = effectiveId
      ? this.conversationStateFor(effectiveId)
      : undefined;
    const conversationEnabled = isConversationBridgeEnabled(
      this.state,
      effectiveId,
    );
    const presence = this.currentStPresence();
    const pausedByMismatch =
      effectiveId !== '' && conversation?.pausedByMismatch === true;
    return {
      enabled: conversationEnabled,
      conversationEnabled,
      conversationId: effectiveId || undefined,
      // Step 13D：完整绑定身份始终下发（从未绑定 → 空串），已关闭会话也保留。
      boundCharacterName: String(conversation?.characterName ?? ''),
      boundChatId: String(conversation?.chatId ?? ''),
      // 空串表示「当前没有具体对话」，前端据此熄灭按钮 / 清空旧绑定。
      activeConversationId: activeId,
      // 反向归属必须与本份配置实际查询的 effectiveId 对齐，避免按 cid 回查时
      // 误拿其他 activeId 对比，对本会话自己报 bound_other。
      currentChatBinding: this.computeCurrentChatBinding(effectiveId, presence),
      pausedByMismatch,
      mismatchReason: pausedByMismatch
        ? this.mismatchReasonFor(presence, conversation)
        : '',
      switchingLeft: this.isLeftSwitching(),
      layerCount: effectiveId
        ? this.conversationLayerMetrics(effectiveId).layerCount ?? 0
        : 0,
      forceFullNextTurn: effectiveId
        ? conversation?.forceFullNextTurn === true
        : false,
      boundConversationTitle: String(conversation?.conversationTitle ?? ''),
      remoteLan: false,
    };
  }

  /**
   * `/ui/config` 的局域网远程视角实现。
   *
   * 完全忽略 `activeAgyConversationId`：只按该远程客户端（优先 `clientId`
   * 对应连接上报的聊天，否则回落全局观测）当前打开的酒馆聊天反查绑定会话，
   * 再按该会话返回同一口径的数据。无绑定即稳定返回干净的空绑定态。
   */
  private getUiConfigForRemoteClient(
    conversationId?: string,
    clientId?: string,
  ): {
    enabled: boolean;
    conversationEnabled: boolean;
    conversationId?: string;
    boundCharacterName: string;
    boundChatId: string;
    boundConversationTitle: string;
    remoteLan: boolean;
    activeConversationId: string;
    currentChatBinding: CurrentChatBindingSummary;
    pausedByMismatch: boolean;
    mismatchReason: string;
    switchingLeft: boolean;
    layerCount: number;
    forceFullNextTurn: boolean;
  } {
    const reported = this.remoteClientPresence(clientId);
    // 兼容旧客户端仍携带 conversationId 参数：远程视角下该参数不参与定位，
    // 绑定目标永远由「该客户端当前打开的酒馆聊天」唯一决定。
    void conversationId;
    const effectiveId = reported.chatKey
      ? this.resolveBoundConversationForChat(reported.characterName, reported.chatId)
      : '';
    const conversation = effectiveId
      ? this.conversationStateFor(effectiveId)
      : undefined;
    const conversationEnabled = isConversationBridgeEnabled(
      this.state,
      effectiveId,
    );
    const presence: CurrentStPresence = {
      known: reported.chatKey.length > 0,
      characterName: reported.characterName,
      chatId: reported.chatId,
      chatKey: reported.chatKey,
    };
    if (effectiveId) this.maybeRefreshConversationTitle(effectiveId);
    return {
      enabled: conversationEnabled,
      conversationEnabled,
      conversationId: effectiveId || undefined,
      boundCharacterName: String(conversation?.characterName ?? ''),
      boundChatId: String(conversation?.chatId ?? ''),
      boundConversationTitle: String(conversation?.conversationTitle ?? ''),
      remoteLan: true,
      // 远程视角下 activeConversationId 就是「该手机当前打开聊天绑定的会话」。
      activeConversationId: effectiveId,
      currentChatBinding: this.computeRemoteChatBinding(effectiveId, presence),
      pausedByMismatch: false,
      mismatchReason: '',
      switchingLeft: false,
      layerCount: effectiveId
        ? this.conversationLayerMetrics(effectiveId).layerCount ?? 0
        : 0,
      forceFullNextTurn: effectiveId
        ? conversation?.forceFullNextTurn === true
        : false,
    };
  }

  /**
   * 解析当前会话身份：主客户端 > UI 心跳汇总 > 上一轮持久化快照。
   *
   * 这样即使 UI 尚未上报角色/聊天 ID，也能保持 `chatKey` 稳定，避免误判切换角色。
   */
  private resolveConversationIdentity(
    conversationId: string,
    leaderClientId?: string,
  ): { characterName: string; chatId: string } {
    const previous = this.conversationStateFor(conversationId);
    const leader =
      (leaderClientId ? this.findClientById(leaderClientId) : null) ??
      this.selectLeaderClient(conversationId);

    const characterName =
      String(leader?.characterName ?? '').trim() ||
      this.uiPresence.characterName.trim() ||
      String(previous?.characterName ?? '').trim();
    const chatId =
      String(leader?.chatId ?? '').trim() ||
      this.uiPresence.chatId.trim() ||
      String(previous?.chatId ?? '').trim();
    return { characterName, chatId };
  }

  /* ------------------------------------------------------------------ *
   * 人物卡意图暂存（`!go` 接力，仅内存）
   * ------------------------------------------------------------------ */

  /**
   * 克隆一份「消费前的原始卡片捕获」，附带本轮酒馆聊天身份。
   *
   * 红线：只搬运 `kind` / `text` / `source` / `capturedAt` 与聊天身份，
   * **绝不**混入本轮 `!go` 后的补充文本（那属于 `effectiveUserInput`）。
   */
  private cloneConsumedCardAction(
    action: PendingCardAction,
    identity: { characterName: string; chatId: string } | null,
  ): ConsumedCardAction {
    const characterName = String(identity?.characterName ?? '').trim();
    const chatId = String(identity?.chatId ?? '').trim();
    const chatKey =
      characterName && chatId ? buildChatKey(characterName, chatId) : '';
    const capturedAt = Number(action.capturedAt);
    return {
      kind: action.kind,
      source: action.source,
      text: action.text,
      capturedAt:
        Number.isFinite(capturedAt) && capturedAt > 0 ? Math.trunc(capturedAt) : Date.now(),
      ...(characterName ? { characterName } : {}),
      ...(chatId ? { chatId } : {}),
      ...(chatKey ? { chatKey } : {}),
    };
  }

  /**
   * 撤回 / 中止后把「被 `!go` 消费的原始卡片」恢复回内存暂存。
   *
   * 严格规则：
   * 1. 本回合不是 `!go` 消费轮（`consumedCardAction` 缺失）→ 直接返回 false；
   * 2. 用户已在酒馆重新点了选项 / 写了新草稿（存在新鲜暂存）→ 绝不覆盖，返回 false；
   * 3. 否则按原始捕获双写聊天槽位与会话槽位（刷新 `capturedAt` 防止旧时间戳
   *    被 2 秒保护窗 / 过期判定误伤），并广播一次状态让捕获条立刻恢复显示。
   *
   * 注意：这里恢复到内存暂存对 `!off` 关闭桥接同样无害 —— 用户重新 `!on`
   * 之后或直接点复制依然可用。
   */
  private restoreConsumedCardActionIfEmpty(turn: ActiveTurn, reason: string): boolean {
    const consumed = turn.consumedCardAction;
    if (!consumed) return false;
    const identity = {
      characterName: String(consumed.characterName ?? turn.characterName ?? '').trim(),
      chatId: String(consumed.chatId ?? turn.chatId ?? '').trim(),
    };
    let existing: PendingCardAction | null = null;
    try {
      existing = this.getPendingCardAction(turn.conversationId, identity);
    } catch {
      existing = null;
    }
    // 用户在此期间已经新点了选项 / 写了新草稿：新鲜暂存永远优先，绝不覆盖。
    if (existing) return false;

    const restored: PendingCardAction = {
      kind: consumed.kind,
      source: consumed.source,
      text: consumed.text,
      capturedAt: Date.now(),
    };
    try {
      this.setPendingCardAction(turn.conversationId, restored, identity);
    } catch {
      return false;
    }
    bridgeLog(
      `card-action restored reason=${previewText(reason, 40)} kind=${restored.kind} source=${restored.source} textLength=${restored.text.length} conversationId=${shortId(turn.conversationId)}`,
    );
    // 捕获条（含一键复制与发 !go 提示）必须立刻恢复显示。
    try {
      this.broadcastStatus(turn.conversationId);
    } catch {
      // 广播异常绝不影响恢复结果。
    }
    return true;
  }

  /**
   * 在会话持久化层栈里找回「被本轮撤回命中的 `!go` 层」原始卡片。
   *
   * 命中规则完全对齐 `computeTurnRollback`（绝不误复用正常上一楼）：
   * - 仅 `initialNumSteps > 0` 才尝试；
   * - 先用 `computeTurnRollback(layers, normalizedSteps)` 求回退计划：
   *   `poppedLayers.length === 0`（正常前进）直接返回 `null`；
   * - 优先精确命中 `layer.initialNumSteps === normalizedSteps` 的层；
   * - 撤回后酒馆侧步数与原层不完全相等时，回退取最早被弹出层
   *   `poppedLayers[0]` —— 与真实 `/prepare` 回滚目标完全一致；
   * - 该层必须带合法 `cardAction`，且 `textarea` 正文非空 / `trigger` 直接合法；
   * - 当前绑定聊天必须与该层一致（切聊天 / 重建后自然落空）。
   */
  private restoreCardActionFromRolledBackLayer(
    conversationId: string,
    initialNumSteps: number,
    identity: { characterName: string; chatId: string },
  ): PendingCardAction | null {
    const steps = Number(initialNumSteps);
    if (!Number.isFinite(steps) || steps <= 0) return null;
    const normalizedSteps = Math.trunc(steps);
    const conversation = this.conversationStateFor(conversationId);
    const layers = Array.isArray(conversation?.turnLayers)
      ? conversation.turnLayers
      : [];
    if (layers.length === 0) return null;

    // 与 `/prepare` 的回退口径 100% 一致：正常前进绝不弹出任何层。
    const rollbackPlan = computeTurnRollback(layers, normalizedSteps);
    if (rollbackPlan.poppedLayers.length === 0) return null;
    const layer =
      rollbackPlan.poppedLayers.find(
        (item) => Math.trunc(Number(item?.initialNumSteps)) === normalizedSteps,
      ) ?? rollbackPlan.poppedLayers[0];
    if (!layer) return null;
    const card = layer.cardAction;
    if (!card || typeof card.text !== 'string') return null;
    if (card.kind === 'textarea' && card.text.trim().length === 0) return null;
    if (card.kind !== 'textarea' && card.kind !== 'trigger') return null;

    // 绑定聊天必须与当前会话一致：切聊天 / 重建 / `!init` 清层后自然不命中。
    const boundKey = boundChatKeyOf(conversation);
    const currentKey =
      identity.characterName && identity.chatId
        ? buildChatKey(identity.characterName, identity.chatId)
        : '';
    if (boundKey && currentKey && boundKey !== currentKey) return null;

    const action: PendingCardAction = {
      kind: card.kind,
      source: card.source,
      text: card.text,
      capturedAt: Date.now(),
      ...(identity.characterName ? { characterName: identity.characterName } : {}),
      ...(identity.chatId ? { chatId: identity.chatId } : {}),
    };
    bridgeLog(
      `go restored from rolled-back layer conversationId=${shortId(conversationId)} initialNumSteps=${normalizedSteps} turnNumber=${Number(layer.turnNumber) || 0} kind=${action.kind} textLength=${action.text.length}`,
    );
    return action;
  }

  /** 归一化暂存键：空 conversationId 回落到兜底键。 */
  private cardActionKey(conversationId?: string | null): string {
    const cid = String(conversationId ?? '').trim();
    return cid || DEFAULT_CARD_ACTION_KEY;
  }

  /**
   * 酒馆聊天槽位键（`chat::<characterName>::<chatId>`）。
   *
   * 空 `chatKey` 返回空串，调用方据此跳过聊天槽位读写。
   */
  private chatCardActionSlot(chatKey: string): string {
    const key = String(chatKey ?? '').trim();
    return key ? `${CHAT_CARD_ACTION_SLOT_PREFIX}${key}` : '';
  }

  /**
   * 解析人物卡暂存的有效 `chatKey`（跨 AGY 会话接力的唯一主维度）。
   *
   * 优先级严格按任务书：
   * 1. 调用方 hint 里携带的 `characterName` / `chatId` 现场拼出的聊天键；
   * 2. 当前主控 `leader`（或在线 SSE 面板）正在打开的聊天；
   * 3. 本 `conversationId` 已持久化的绑定聊天；
   * 4. 均无 → 空串（调用方只按会话 / 兜底槽位工作）。
   *
   * 口径 100% 复用 `buildChatKey` / `resolveBoundChatKey`，绝不另造格式。
   */
  private resolveCardActionChatKey(
    conversationId?: string,
    hint?: { characterName?: string; chatId?: string },
  ): string {
    const hintCharacter = String(hint?.characterName ?? '').trim();
    const hintChatId = String(hint?.chatId ?? '').trim();
    if (hintCharacter && hintChatId) {
      return buildChatKey(hintCharacter, hintChatId);
    }

    const cid = String(conversationId ?? '').trim();
    // 既没有会话 ID 也没有聊天提示时，属于纯兜底查询（`getPendingCardAction()`
    // 老语义只看兜底键），绝不猜测聊天维度，避免兜底查询误取会话级草稿。
    if (!cid) return '';

    // 优先级 2：当前主控 / 在线面板正在打开的聊天。
    // 这里必须用**只读**观测：暂存解析是纯内存读写，绝不能顺手重绑客户端。
    const leaderKey = this.observeOnlineChatKey(cid);
    if (leaderKey) return leaderKey;

    // 优先级 2 的补充：聚合观测（含最近一次有效心跳）。
    const observed = this.currentStPresence();
    if (observed.known && observed.chatKey) return observed.chatKey;

    // 优先级 3：本会话已持久化的绑定聊天。
    const boundKey = boundChatKeyOf(this.conversationStateFor(cid));
    if (boundKey) return boundKey;
    return '';
  }

  /**
   * 只读观测在线面板当前打开的聊天键（绝不重绑 / 绝不改客户端状态）。
   *
   * 优先精确服务 `conversationId` 的面板（hostBound 优先），其次才用全局
   * 排序第一名，保证与 `selectLeaderClient` 的口径一致但不产生副作用。
   */
  private observeOnlineChatKey(conversationId: string): string {
    const cid = String(conversationId ?? '').trim();
    const online = [...this.sseClients].filter(
      (client) =>
        !client.res.writableEnded &&
        !client.res.destroyed &&
        !this.isUiClientWarmingUp(client),
    );
    const exact = cid
      ? online.filter((client) => String(client.conversationId ?? '').trim() === cid)
      : [];
    if (exact.length > 0) {
      const hostBound = exact.filter((client) => client.hostBound);
      const pool = hostBound.length > 0 ? hostBound : exact;
      const key = this.clientChatKey([...pool].sort(compareLeaderCandidates)[0]);
      if (key) return key;
    }
    return this.clientChatKey([...online].sort(compareLeaderCandidates)[0]);
  }

  /**
   * 读取指定槽位上的暂存记录（含「草稿优先于空 trigger」修正）。
   *
   * `blockedChatKey` 非空时，来源聊天不一致的记录一律视为不可用：哪怕同一个
   * AGY 会话里切了酒馆聊天，也 100% 绝不串话。
   */
  private readCardActionSlot(
    slot: string,
    blockedChatKey: string,
  ): CardActionRecord | null {
    const key = String(slot ?? '').trim();
    if (!key) return null;
    const record = this.pendingCardActions.get(key);
    if (!record) return null;
    const recordChatKey = String(record.chatKey ?? '').trim();
    if (blockedChatKey && recordChatKey && recordChatKey !== blockedChatKey) {
      return null;
    }
    return record;
  }

  /**
   * 写入 / 清除人物卡意图暂存。
   *
   * 双写规则（Step 17 跨会话接力）：
   * - 解析出酒馆 `chatKey` 时同时写入 `chat::<chatKey>` 槽位，
   *   让暂存跟着酒馆聊天走，而不是跟着 AGY 会话走；
   * - 同时写入 `conversationId` 槽位，完全兼容所有按会话直接读写的旧调用方。
   *
   * 保护规则：
   * - `kind === 'textarea'` 且正文为空 → 视为清除（聊天槽位 + 会话键 + 兜底键）；
   * - 正文超过 100k 字符时截断（内部换行与排版原样保留）；
   * - `kind === 'trigger'` 的空文本绝不覆盖 {@link PENDING_CARD_ACTION_TRIGGER_GUARD_MS}
   *   内刚捕获的非空 `textarea` 草稿，也绝不让空 trigger 遮蔽它。
   */
  setPendingCardAction(
    conversationId: string | undefined,
    action: PendingCardAction,
    hint?: { characterName?: string; chatId?: string },
  ): { conversationId: string; pendingCardAction: PendingCardAction | null } {
    const key = this.cardActionKey(conversationId);
    const chatKey = this.resolveCardActionChatKey(conversationId, hint);
    const chatSlot = this.chatCardActionSlot(chatKey);
    const rawText = typeof action.text === 'string' ? action.text : '';
    const text =
      rawText.length > PENDING_CARD_ACTION_MAX_CHARS
        ? rawText.slice(0, PENDING_CARD_ACTION_MAX_CHARS)
        : rawText;
    const rawCapturedAt = Number(action.capturedAt);
    const capturedAt =
      Number.isFinite(rawCapturedAt) && rawCapturedAt > 0
        ? Math.trunc(rawCapturedAt)
        : Date.now();

    if (action.kind === 'textarea' && !text.trim()) {
      if (chatSlot) this.pendingCardActions.delete(chatSlot);
      this.pendingCardActions.delete(key);
      this.pendingCardActions.delete(DEFAULT_CARD_ACTION_KEY);
      bridgeLog(
        `pending-card-action cleared reason=empty_textarea key=${key === DEFAULT_CARD_ACTION_KEY ? 'default' : shortId(key)} chat=${chatKey ? 'yes' : 'none'}`,
      );
      return { conversationId: key, pendingCardAction: null };
    }

    if (action.kind === 'trigger' && !text.trim()) {
      // 直发型卡片：保留刚刚捕获的正文草稿，绝不让空 trigger 覆盖，也绝不
      // 让精确会话键 / 聊天槽位上的空 trigger 遮蔽真实草稿。
      const freshDraft =
        this.freshCardDraftFor(key, capturedAt) ??
        (chatSlot ? this.freshCardDraftFor(chatSlot, capturedAt) : null);
      if (freshDraft) {
        bridgeLog(
          `pending-card-action kept kind=textarea source=${freshDraft.source} textLength=${freshDraft.text.length} ignored=trigger key=${key === DEFAULT_CARD_ACTION_KEY ? 'default' : shortId(key)} chat=${chatKey ? 'yes' : 'none'}`,
        );
        return { conversationId: key, pendingCardAction: { ...freshDraft } };
      }
    }

    const next: CardActionRecord = {
      kind: action.kind,
      source: action.source,
      text,
      capturedAt,
      ...(chatKey ? { chatKey } : {}),
    };
    if (chatSlot) this.pendingCardActions.set(chatSlot, { ...next });
    this.pendingCardActions.set(key, next);
    bridgeLog(
      `pending-card-action set kind=${next.kind} source=${next.source} textLength=${next.text.length} key=${key === DEFAULT_CARD_ACTION_KEY ? 'default' : shortId(key)} chat=${chatKey ? 'yes' : 'none'}`,
    );
    return { conversationId: key, pendingCardAction: { ...next } };
  }

  /**
   * 清除人物卡暂存（聊天维度为主，绝不落盘）。
   *
   * - 有 `chatKey` 时：删除 `chat::<chatKey>`，并遍历删除所有
   *   `value.chatKey === chatKey` 的残留条目，彻底清除旧 AGY 会话名下
   *   挂着同一酒馆聊天的旧条目，防止切回旧会话时二次触发；
   * - 同时删除本次 `conversationId` 与兜底键。
   */
  clearPendingCardAction(
    conversationId?: string,
    hint?: { characterName?: string; chatId?: string },
  ): void {
    const cid = String(conversationId ?? '').trim();
    const chatKey = this.resolveCardActionChatKey(conversationId, hint);
    const chatSlot = this.chatCardActionSlot(chatKey);
    if (chatSlot) this.pendingCardActions.delete(chatSlot);
    if (chatKey) {
      for (const [slot, record] of [...this.pendingCardActions]) {
        if (String(record?.chatKey ?? '').trim() === chatKey) {
          this.pendingCardActions.delete(slot);
        }
      }
    }
    if (cid) this.pendingCardActions.delete(cid);
    this.pendingCardActions.delete(DEFAULT_CARD_ACTION_KEY);
  }

  /**
   * 读取人物卡暂存。
   *
   * 候选顺序（遵循「草稿优先于空 trigger」）：
   * 1. `chat::<chatKey>`（酒馆聊天槽位，跨 AGY 会话接力主维度）；
   * 2. `conversationId`（精确会话槽位，兼容老调用方）；
   * 3. {@link DEFAULT_CARD_ACTION_KEY}（兜底槽位）。
   *
   * 防串话：已解析出 `chatKey` 时，候选记录若带有不同的 `chatKey` 直接跳过；
   * 最先命中的只是空 `trigger` 时，继续查看后续候选中的非空 `textarea` 草稿，
   * 让真实正文始终压过弱意图的空 trigger。
   */
  getPendingCardAction(
    conversationId?: string,
    hint?: { characterName?: string; chatId?: string },
  ): PendingCardAction | null {
    const cid = String(conversationId ?? '').trim();
    const chatKey = this.resolveCardActionChatKey(conversationId, hint);
    const candidates = [
      this.chatCardActionSlot(chatKey),
      cid,
      DEFAULT_CARD_ACTION_KEY,
    ];
    const seen = new Set<string>();
    let firstWeakTrigger: PendingCardAction | null = null;
    for (const candidate of candidates) {
      const slot = String(candidate ?? '').trim();
      if (!slot || seen.has(slot)) continue;
      seen.add(slot);
      const record = this.readCardActionSlot(slot, chatKey);
      if (!record) continue;
      if (record.kind === 'textarea' && record.text.trim()) {
        return { ...record };
      }
      if (!firstWeakTrigger) firstWeakTrigger = record;
    }
    return firstWeakTrigger ? { ...firstWeakTrigger } : null;
  }

  /**
   * 目标键上是否刚捕获了非空 `textarea` 草稿（默认 2 秒保护窗）。
   *
   * 用于后台拦截兜底：绝不把刚刚捕获的正文草稿降级成空 `trigger`。
   */
  private hasFreshCardDraft(
    conversationId: string | undefined,
    now = Date.now(),
  ): boolean {
    return this.freshCardDraftFor(this.cardActionKey(conversationId), now) !== null;
  }

  /**
   * 读取指定键上 2 秒内的非空 `textarea` 草稿。
   *
   * 若当前键不是兜底键，则同时查兜底键：`getPendingCardAction(cid)` 会
   * 回退到兜底键，因此精确键上的空 trigger 同样会遮蔽兜底键上的正文草稿。
   */
  private freshCardDraftFor(
    key: string,
    now = Date.now(),
  ): PendingCardAction | null {
    const normalized = String(key ?? '').trim();
    if (!normalized) return null;
    const keys =
      normalized === DEFAULT_CARD_ACTION_KEY
        ? [DEFAULT_CARD_ACTION_KEY]
        : [normalized, DEFAULT_CARD_ACTION_KEY];
    for (const candidate of keys) {
      const existing = this.pendingCardActions.get(candidate);
      if (!existing || existing.kind !== 'textarea') continue;
      if (!existing.text.trim()) continue;
      if (now - existing.capturedAt >= PENDING_CARD_ACTION_TRIGGER_GUARD_MS) {
        continue;
      }
      return existing;
    }
    return null;
  }

  getSnapshot(): Record<string, unknown> {
    const activeConversation = this.activeAgyConversationId
      ? this.conversationStateFor(this.activeAgyConversationId)
      : undefined;
    return {
      enabled: this.state.enabled,
      uiOnline: this.isUiOnline(),
      activeTurnState: this.getActiveTurnState(),
      activeConversationId: this.activeAgyConversationId,
      switchingLeft: this.isLeftSwitching(),
      pausedByMismatch: activeConversation?.pausedByMismatch === true,
      ui: this.getUiPresence(),
      sseClients: this.sseClients.size,
      clients: [...this.sseClients].map((client) => ({
        clientId: client.clientId,
        conversationId: client.conversationId,
        hostBound: client.hostBound,
        standaloneWindow: client.standaloneWindow,
        visible: client.visible,
        hasOpenChat: client.hasOpenChat,
        generating: client.generating,
        apiConnected: client.apiConnected,
        characterName: client.characterName,
        chatLength: client.chatLength,
        appReady: client.appReady,
        connectedAt: client.connectedAt,
      })),
    };
  }

  /**
   * 构造酒馆自访问的 Bridge v1 基础 URL。
   *
   * `#10`：插件若已启动「仅回环的 `/v1` 监听器」，`resolveV1Port` 会返回它
   * 实际监听的端口（酒馆默认开启 CSRF 时，ST 自身的插件路由会被自家 CSRF 中间件
   * 拦 403）；未启动时恒回落到调用方给的 ST 端口，历史行为逐字不变。
   */
  buildBridgeV1Url(localPort: number | undefined): string {
    const fallback =
      Number.isInteger(localPort) && Number(localPort) > 0 ? Number(localPort) : 0;
    const resolved = this.resolveV1Port(fallback);
    const port = Number.isInteger(resolved) && resolved > 0 ? resolved : fallback;
    return `http://127.0.0.1:${port}${BRIDGE_V1_PATH}`;
  }

  /** 对外暴露的 `/v1` 端口提供者（缺省恒 `0` = 沿用 ST 端口）。 */
  private resolveV1Port(fallbackPort: number): number {
    const provider = this.options.resolveV1Port;
    if (typeof provider !== 'function') return 0;
    try {
      const value = Number(provider(fallbackPort));
      return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * 记录本次 HTTP 请求实际命中的 ST 端口。
   *
   * `/prepare` 由 Hook 直接发往 ST 的插件路由，因此 `req.socket.localPort`
   * 就是随机端口场景下最可靠的来源；直接调用协调器时回退到构造参数 /
   * `runtime.json` / 环境变量 / 8000。
   */
  private rememberLocalPort(localPort: unknown): number {
    const observed = normalizePort(localPort);
    if (observed > 0) this.localPort = observed;
    return this.resolveTavernPort();
  }

  private resolveTavernPort(): number {
    if (this.localPort > 0) return this.localPort;
    const configured = normalizePort(this.options.stPort);
    if (configured > 0) {
      this.localPort = configured;
      return configured;
    }
    const envPort = normalizePort(
      process.env.AGY_TAVERN_ST_PORT ?? process.env.PORT,
    );
    if (envPort > 0) {
      this.localPort = envPort;
      return envPort;
    }
    try {
      const raw = fs.readFileSync(
        path.join(this.options.pluginDataDir, 'runtime.json'),
        'utf8',
      );
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const runtimePort = normalizePort(
          (parsed as Record<string, unknown>).stPort,
        );
        if (runtimePort > 0) {
          this.localPort = runtimePort;
          return runtimePort;
        }
      }
    } catch {
      // runtime.json 缺失或损坏：使用默认端口兜底。
    }
    return DEFAULT_ST_PORT;
  }

  /**
   * 本机可被局域网 / Tailscale / WireGuard 访问的 IPv4 地址（去重、已排序）。
   *
   * 纯读取，绝不触发任何网络探测；测试可注入 `lanHostsProvider` 保证确定性。
   */
  getLanHosts(): string[] {
    let hosts: string[];
    try {
      hosts = this.options.lanHostsProvider
        ? this.options.lanHostsProvider()
        : detectLanIpv4Addresses();
    } catch {
      return [];
    }
    if (!Array.isArray(hosts)) return [];
    const seen = new Set<string>();
    const cleaned: string[] = [];
    for (const raw of hosts) {
      const host = String(raw ?? '').trim();
      if (!host || seen.has(host)) continue;
      seen.add(host);
      cleaned.push(host);
    }
    // 注入来源也统一按私网优先级排序，保证 `!status` / 超时提示口径一致。
    return cleaned.sort((left, right) => {
      const rankDiff = lanAddressRank(left) - lanAddressRank(right);
      if (rankDiff !== 0) return rankDiff;
      return left.localeCompare(right);
    });
  }

  /**
   * 局域网访问地址列表；ST 端口未知（`0`）或没有任何局域网地址时返回空数组。
   */
  getLanUrls(): string[] {
    const port = this.stPort;
    if (port <= 0) return [];
    return this.getLanHosts().map((host) => `http://${host}:${port}`);
  }

  /**
   * 紧凑的局域网地址提示（含 1 个地址时为空串，绝不产生噪音）。
   *
   * 供 `!status` 与 30 秒等待超时文案直接拼接，展示口径完全一致。
   */
  formatLanHint(): string {
    const urls = this.getLanUrls();
    if (urls.length === 0) return '';
    return `，或手机局域网访问：${urls.join(' / ')}`;
  }

  /** 当前已知的 ST 端口（`0` 表示尚未解析）。 */
  get stPort(): number {
    try {
      return this.resolveTavernPort();
    } catch {
      return 0;
    }
  }

  /**
   * 是否已有活跃 SSE 面板绑定到指定会话。
   *
   * 严格精确匹配 conversationId：A 会话面板在线绝不代表 B 会话可复用，
   * 否则用户在新会话执行 `!init` 时窗口不会自动打开。
   */
  hasActiveUiForConversation(conversationId: string): boolean {
    const wanted = String(conversationId ?? '').trim();
    if (!wanted) return false;
    for (const client of this.sseClients) {
      if (client.conversationId !== wanted) continue;
      if (client.res.writableEnded || client.res.destroyed) continue;
      return true;
    }
    return false;
  }

  /**
   * 是否已有**独立窗口**在线服务指定会话（Step 13C）。
   *
   * `!init` 只据此决定是否跳过弹窗：
   * - `standaloneWindow === false`（内置 Aux Pane iframe）不算已打开独立窗口；
   * - `true` / `undefined`（未声明窗口类型的旧测试桩）才视为已有独立窗口在线。
   */
  hasActiveStandaloneUiForConversation(conversationId: string): boolean {
    const wanted = String(conversationId ?? '').trim();
    if (!wanted) return false;
    for (const client of this.sseClients) {
      if (client.conversationId !== wanted) continue;
      if (client.res.writableEnded || client.res.destroyed) continue;
      if (client.standaloneWindow === false) continue;
      return true;
    }
    return false;
  }

  /**
   * `/prepare` 入口的 0ms 活跃会话同步（Step 13C）。
   *
   * 宿主从切回 `94d` 到发出 `GET` 可能延迟 2–3 秒；只要 Hook 已经带着
   * 非空 conversationId 到达，就立即更新活跃会话，让独立窗口按钮
   * 无需等待下一轮心跳即可对齐。
   *
   * 广播范围严格受限（跨会话隔离红线）：
   * - 只有明确声明 `standalone=1` 的独立窗口、当前会话已开启、正处于
   *   leaving 过渡窗，或控制命令才接收 STATUS_UPDATE；
   * - 普通未开启会话的 `/prepare` 绝不能被广播给其它已开启会话的面板
   *   （旧测试桩未声明窗口类型时同样按内置面板处理，不广播）。
   *
   * 注意：本方法绝不修改任何会话的 `enabled` / `pausedByMismatch`，
   * 一致性对账与防串台校验仍由既有 `reconcileActiveBinding` / 派发前兜底完成。
   */
  private syncActiveConversationFromHook(
    conversationId: string,
    options: { isCommand?: boolean } = {},
  ): void {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return;
    // Step 14-Fix9：普通非酒馆会话（未开启桥接 + 无绑定）的 hook_switch /
    // 普通消息绝不允许抢走「已有活跃且已开启」的桥接会话身份，
    // 否则一个开发对话的心跳就能把全局 activeAgyConversationId 改成它自己，
    // 让酒馆面板整体串台。
    if (
      this.shouldPreserveActiveConversation(cid, {
        isCommand: options.isCommand === true,
      })
    ) {
      bridgeLog(
        `hook switch ignored reason=active_conversation_protected conversationId=${shortId(cid)} active=${shortId(this.activeAgyConversationId)}`,
      );
      return;
    }
    const wasLeftSwitching = this.isLeftSwitching();
    // 已收到真实会话 ID，任何 leaving 过渡窗都必须立即结束（并清掉到期计时器）。
    this.clearLeftSwitching();
    const activeChanged = this.activeAgyConversationId !== cid;
    if (!activeChanged) {
      // 同会话重复调用：状态无变化，绝不广播（step11 SSE 计数契约）。
      return;
    }
    this.activeAgyConversationId = cid;
    this.leftDeparted = false;

    const conversationEnabled = isConversationBridgeEnabled(this.state, cid);
    if (wasLeftSwitching || options.isCommand === true || conversationEnabled) {
      // 过渡窗 / 控制指令 / 已开启会话：与既有行为一致，全量广播并允许显式重绑。
      this.broadcastStatus(cid, cid);
      return;
    }

    // Step 13D-Fix2：跨会话切到「未绑定、未开启桥接」的普通对话（如开发对话）。
    // 必须立刻广播一次干净状态，清掉旧对话的绑定 / 暂停残留；
    // 但只发给独立窗口与绑定新会话的面板，绝不惊动其它会话的内置面板
    //（严守 step11「未开启会话不得向其它会话派发事件」契约）。
    this.broadcastStatusToStandalone(cid);
  }

  /**
   * 定向广播状态：独立窗口 + 绑定目标会话的面板。
   *
   * 用于跨会话 Hook 切换：旧会话的内置面板必须保持零事件，
   * 独立 Edge 窗口则必须立刻收到干净状态。
   */
  private broadcastStatusToStandalone(conversationId: string): void {
    const payload = this.buildStatusPayload(conversationId);
    const event = this.allocateEvent('STATUS_UPDATE', payload);
    this.rememberEvent(event);
    const frame = this.formatEvent(event);
    for (const client of [...this.sseClients]) {
      // 局域网远程客户端绝不接收 PC 焦点切换类广播（绝不被刷成待机 / 他绑）。
      if (client.remoteLan === true) continue;
      const clientCid = String(client.conversationId ?? '').trim();
      const targeted =
        client.standaloneWindow === true || !clientCid || clientCid === conversationId;
      if (!targeted) continue;
      try {
        this.writeSse(client.res, frame);
      } catch {
        this.dropClient(client);
      }
    }
    // 会话自身状态变更同样只定向推给「正在服务该会话」的远程客户端。
    if (conversationId) this.pushRemoteStatusForConversation(conversationId);
  }

  /**
   * `entering` 信号的安全对账（Step 14-Fix9）。
   *
   * 现场问题：壳页 / 后台 iframe 反复补发 `entering` 会：
   * - 把全局活跃会话拉回旧对话（串台）；
   * - 每次都对账并触发其它会话面板的 `pausedByMismatch` 广播（风暴）。
   *
   * 规则（按顺序短路）：
   * 1. 空 cid：不改变任何状态、不广播（离开语义只属于 `leaving`）；
   * 2. 与当前活跃会话相同：纯心跳级信号，0 对账 / 0 广播；
   * 3. 防抖窗口内的重复 entering：直接忽略；
   * 4. 已有活跃且已开启 / 已暂停的桥接会话时，普通非酒馆会话绝不抢活跃身份；
   *   唯一例外：上一条 entering 是刚到的**无焦点**后台壳页信号，而本条明确
   *   `focused === true`（窗口恢复聚焦时后台壳页抢跑 1ms 的真实事故形态）；
   * 5. 真正跨会话切换：只做定向广播（独立窗口 + 目标会话自身面板）。
   */
  private handleEnteringSignal(
    conversationId: string,
    options: { focused?: boolean } = {},
  ): StatusUpdatePayload {
    const cid = String(conversationId ?? '').trim();
    const now = Date.now();
    const previous = this.lastEnteringSignal;
    const focused =
      typeof options.focused === 'boolean' ? options.focused : undefined;
    this.lastEnteringSignal = { conversationId: cid, at: now, focused };
    if (!cid) {
      return this.buildStatusPayload(this.activeAgyConversationId);
    }
    if (cid === this.activeAgyConversationId && !this.isLeftSwitching()) {
      return this.buildStatusPayload(cid);
    }
    if (
      previous.conversationId === cid &&
      now - previous.at < ENTERING_SIGNAL_DEBOUNCE_MS
    ) {
      bridgeLog(
        'entering ignored reason=debounce conversationId=' + shortId(cid),
      );
      return this.buildStatusPayload(this.activeAgyConversationId || cid);
    }
    if (this.shouldPreserveActiveConversation(cid)) {
      // Step 17：窗口恢复聚焦兜底。上一条 entering 是极短时间内刚写入的
      // **无焦点**信号时，它只是后台保活壳页抢跑；本条明确带 focused=true
      // 才是用户真正停着的前台会话，允许其覆盖，绝不被误挡。
      if (this.isFocusedEnteringOvertake(previous, focused, now)) {
        bridgeLog(
          'entering allowed reason=focused_overtake conversationId=' +
            shortId(cid) +
            ' active=' +
            shortId(this.activeAgyConversationId) +
            ' previous=' +
            shortId(previous.conversationId) +
            ' gapMs=' +
            String(now - previous.at),
        );
      } else {
        bridgeLog(
          'entering ignored reason=active_conversation_protected conversationId=' +
            shortId(cid) +
            ' active=' +
            shortId(this.activeAgyConversationId),
        );
        return this.buildStatusPayload(this.activeAgyConversationId);
      }
    }
    this.clearLeftSwitching();
    this.leftDeparted = false;
    this.activeAgyConversationId = cid;
    // 定向广播：绝不让其它会话的内置面板收到本次 pause / resume。
    this.reconcileActiveBinding('left_switch', { broadcastScope: 'target' });
    return this.buildStatusPayload(cid);
  }

  /**
   * entering 抢跑兜底判定（Step 17）。
   *
   * 三条同时成立才允许覆盖受保护会话：
   * 1. 上一条 entering 距本条不超过 {@link FOCUSED_OVERTAKE_WINDOW_MS}；
   * 2. 上一条明确是 `focused === false`（无焦点后台壳页抢跑）；
   * 3. 本条明确是 `focused === true`（真正聚焦的前台会话）。
   *
   * 旧客户端不携带 `focused` → 恒为 undefined → 永不触发，完全向后兼容。
   */
  private isFocusedEnteringOvertake(
    previous: { conversationId: string; at: number; focused?: boolean },
    focused: boolean | undefined,
    now: number,
  ): boolean {
    if (focused !== true) return false;
    if (previous.focused !== false) return false;
    if (!previous.conversationId) return false;
    const gap = now - Number(previous.at);
    return Number.isFinite(gap) && gap >= 0 && gap <= FOCUSED_OVERTAKE_WINDOW_MS;
  }

  /* ------------------------------------------------------------------ *
   * SSE 通道
   * ------------------------------------------------------------------ */

  private formatEvent(event: SseEvent): string {
    return `id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  }

  /**
   * 零缓冲写出一帧 SSE（Step 13B-InstantSwitch）。
   *
   * SillyTavern Express 全局挂载了 `compression`，小体积 `STATUS_UPDATE`
   * 可能被压进内部缓冲直到 keep-alive / 超时才下发。每次 write 后立即
   * `res.flush?.()`，让按钮熄灭 / 亮起以毫秒级到达独立窗口。
   */
  private writeSse(res: BridgeResponseLike, chunk: string): void {
    res.write(chunk);
    try {
      res.flush?.();
    } catch {
      // 连接已结束或中间件已卸载时 flush 可能抛错，绝不影响主链路。
    }
  }

  private allocateEvent(type: BridgeEventType, payload: unknown): SseEvent {
    this.eventSeq += 1;
    return { eventId: this.eventSeq, type, ts: nowIso(), payload };
  }

  private rememberEvent(event: SseEvent): void {
    this.eventBuffer.push(event);
    while (this.eventBuffer.length > EVENT_BUFFER_SIZE) {
      this.eventBuffer.shift();
    }
  }

  private broadcast(type: BridgeEventType, payload: unknown): SseEvent {
    const event = this.allocateEvent(type, payload);
    this.rememberEvent(event);
    const frame = this.formatEvent(event);
    for (const client of [...this.sseClients]) {
      try {
        this.writeSse(client.res, frame);
      } catch {
        this.dropClient(client);
      }
    }
    return event;
  }

  /**
   * 红线 #4 UX：记录一次后台插件调用的安全拦截，并按冷却窗口节流通知前端。
   *
   * 无论是否广播，调用方都必须继续返回 HTTP 400（绝不放行）。日志只含
   * `rejectedCount` / `notified`，绝不记录请求正文、密钥或 Bearer token。
   */
  private recordBackgroundLlmRejection(): void {
    this.backgroundRejectedCount += 1;
    const now = Date.now();
    const cooldownMs = this.backgroundRejectCooldownMs;
    // Step 15：后台 LLM 拦截事件（gate / warn），绝不记录请求正文或令牌。
    try {
      this.recordDebugEvent({
        level: 'warn',
        category: 'gate',
        event: 'background_llm_rejected',
        summary:
          '已拦截酒馆后台扩展对主 API 的调用（累计 ' +
          this.backgroundRejectedCount +
          ' 次）',
        details: {
          path: '/v1/chat/completions',
          reason: 'bridge_gate_closed',
          statusCode: 400,
          rejectedCount: this.backgroundRejectedCount,
          cooldownMs,
        },
      });
    } catch {
      // 遥测异常绝不影响门禁主链路。
    }

    // 人物卡直发兜底（Step 14-Fix7）：后台请求被拦截往往正是人物卡按钮
    // 直发 `generate()` 后的副作用，因此顺手为当前活跃会话（及兜底键）
    // 武装一条 `trigger` 意图，让用户可以直接发送 `!go` 接力。
    // 保护规则：2 秒内刚捕获的非空 textarea 草稿绝不会被空 trigger 覆盖，
    // 也不会被精确会话键上的空 trigger 遮蔽。
    // 绝不打印正文，仅记录长度 / 类型 / 来源。
    const action: PendingCardAction = {
      kind: 'trigger',
      source: 'background_reject',
      text: '',
      capturedAt: now,
    };
    const activeConversationId = this.activeAgyConversationId;
    // 草稿保护（Step 14-Fix7 / Step 17）：只要当前活跃会话、该会话所属酒馆
    // 聊天槽位或兜底键上仍有 2 秒内刚捕获的非空 `textarea` 草稿，整条
    // trigger 兜底都不写入。
    // 理由：`getPendingCardAction(cid)` 优先查精确键，若在精确键写入空
    // trigger，就会遮蔽只存在于聊天槽位 / 兜底键上的真实草稿，直接丢掉用户
    // 刚提交的卡片正文；宁可暂时没有 trigger 兜底，也绝不覆盖/遮蔽正文草稿。
    const activeChatSlot = this.chatCardActionSlot(
      this.resolveCardActionChatKey(activeConversationId),
    );
    const hasFreshDraft =
      this.hasFreshCardDraft(activeConversationId, now) ||
      (activeChatSlot.length > 0 && this.freshCardDraftFor(activeChatSlot, now) !== null) ||
      this.hasFreshCardDraft(undefined, now);
    if (!hasFreshDraft) {
      if (activeConversationId) {
        this.setPendingCardAction(activeConversationId, action);
      }
      this.setPendingCardAction(undefined, action);
    }

    const notify =
      this.lastBackgroundRejectNotifyAt === 0 ||
      now - this.lastBackgroundRejectNotifyAt >= cooldownMs;

    if (!notify) {
      bridgeLog(
        `background llm rejected rejectedCount=${this.backgroundRejectedCount} notified=false`,
      );
      return;
    }

    this.lastBackgroundRejectNotifyAt = now;
    const payload: BackgroundLlmRejectedPayload = {
      reason: 'bridge_gate_closed',
      statusCode: 400,
      path: '/v1/chat/completions',
      cooldownMs,
      rejectedCount: this.backgroundRejectedCount,
      message:
        '检测到酒馆后台扩展在非对话回合尝试调用主 API，已按单向触发规范拦截（HTTP 400）。如需使用自动总结、自动翻译或数据库后台提取，请在该扩展设置中为其单独配置外部 API 端点。若为你刚刚点击人物卡触发，请在 AGY 输入框发送 !go 接力。',
    };
    this.broadcast('BACKGROUND_LLM_REJECTED', payload);
    bridgeLog(
      `background llm rejected rejectedCount=${this.backgroundRejectedCount} notified=true`,
    );
  }

  /**
   * 选出唯一主节点客户端（严格按 conversationId 隔离）。
   *
   * 规则：
   * 1. 精确匹配当前 conversationId 的客户端优先（hostBound 优先）；
   * 2. 其次允许尚未绑定的客户端（`!client.conversationId`）接管并完成绑定；
   * 3. 仅当该会话已被**显式开启**、且只有一个可见面板仍携带旧会话 hash 时，
   *    才允许把它重绑到当前会话；
   * 4. 其它任何 `client.conversationId !== conversationId` 的客户端一律不参与，
   *    绝不把 A 会话的回合静默路由到 B 会话面板。
   */
  selectLeaderClient(conversationId: string): SseClient | null {
    const clients = [...this.sseClients];
    if (clients.length === 0) return null;

    const wanted = String(conversationId ?? '').trim();
    if (!wanted) {
      // 空会话不猜测：只接受真正未绑定的草稿面板。
      const unbound = clients.filter(
        (client) => !String(client.conversationId ?? '').trim(),
      );
      return unbound.sort(compareLeaderCandidates)[0] ?? null;
    }

    const exactMatches = clients.filter(
      (client) => client.conversationId === wanted,
    );
    if (exactMatches.length > 0) {
      const hostBoundMatches = exactMatches.filter((client) => client.hostBound);
      const pool = hostBoundMatches.length > 0 ? hostBoundMatches : exactMatches;
      return pool.sort(compareLeaderCandidates)[0] ?? null;
    }

    // Step 13B：独立 Edge 窗口允许跨旧 session hash 服务当前已开启会话。
    // 内置 Aux Pane 的 hostBound 精确匹配已在上方优先返回，绝不会被抢走。
    if (this.state.conversations?.[wanted]?.enabled === true) {
      // P0-4：局域网远程手机（`remoteLan`）只允许走上面的精确匹配分支服务
      // 它自己绑定的会话。它一旦被这里重绑到 PC 的会话，就会把 PC 面板挤成
      // 隐藏态并触发 `pausedByMismatch` 误暂停。
      const standalone = clients.filter(
        (client) =>
          client.standaloneWindow &&
          !client.remoteLan &&
          !client.res.writableEnded &&
          !client.res.destroyed,
      );
      if (standalone.length > 0) {
        const chosen = standalone.sort(compareLeaderCandidates)[0] ?? null;
        if (chosen) {
          const previous = chosen.conversationId;
          chosen.conversationId = wanted;
          chosen.hostBound = true;
          chosen.explicitlyBound = true;
          bridgeLog(
            `leader rebound standalone clientId=${shortId(chosen.clientId)} from=${shortId(previous)} to=${shortId(wanted)}`,
          );
        }
        return chosen;
      }
    }

    // P0-4：兜底分支同样只接受本机面板（PC Aux Pane / 独立窗口），
    // 远程手机绝不接管当前会话。
    const unbound = clients.filter(
      (client) =>
        !client.remoteLan && !String(client.conversationId ?? '').trim(),
    );
    if (unbound.length > 0) {
      const chosen = unbound.sort(compareLeaderCandidates)[0] ?? null;
      if (chosen) {
        const previous = chosen.conversationId;
        chosen.conversationId = wanted;
        chosen.hostBound = true;
        chosen.explicitlyBound = true;
        bridgeLog(
          `leader rebound unbound clientId=${shortId(chosen.clientId)} from=${shortId(previous)} to=${shortId(wanted)}`,
        );
      }
      return chosen;
    }

    // 允许唯一可见面板（仍带旧 hash）为显式开启的会话重绑；
    // 后台隐藏的旧会话面板绝不参与，避免跨会话抢占。
    // 注意：本分支**刻意不**过滤 `remoteLan` —— 它是远程手机「显式打开会话后
    // 唯一可见面板」的既有兜底通道，任务书指定只收紧上方的独立窗口与未绑定
    // 两个重绑分支；额外收紧会破坏既有远程接力流程（见 mobile-recovery 单测）。
    if (this.state.conversations?.[wanted]?.enabled === true) {
      const visible = clients.filter((client) => client.visible);
      if (visible.length === 1) {
        const chosen = visible[0] ?? null;
        if (chosen) {
          const previous = chosen.conversationId;
          chosen.conversationId = wanted;
          chosen.hostBound = true;
          chosen.explicitlyBound = true;
          bridgeLog(
            `leader rebound visible clientId=${shortId(chosen.clientId)} from=${shortId(previous)} to=${shortId(wanted)}`,
          );
        }
        return chosen;
      }
    }

    return null;
  }

  /** 单播事件：只写目标连接，不进共享环形缓冲，避免其它面板幽灵重放。 */
  sendToClient(
    client: WritebackClientView,
    type: BridgeEventType,
    payload: unknown,
  ): SseEvent {
    const event = this.allocateEvent(type, payload);
    try {
      this.writeSse(client.res, this.formatEvent(event));
    } catch {
      // 只有真正的 SSE 客户端才需要摘除；子类的最小视图无法（也不必）摘除。
      const managed = [...this.sseClients].find(
        (item) => item.clientId === client.clientId,
      );
      if (managed) this.dropClient(managed);
    }
    return event;
  }

  private dropClient(client: SseClient): void {
    clearInterval(client.keepAlive);
    const removed = this.sseClients.delete(client);
    if (removed) {
      if (this.sseClients.size === 0) {
        this.stopTitlePolling();
      }
      // Step 20：最后一条 SSE 断开后恢复 5 分钟低频巡检（显式配置的周期不受影响）。
      this.syncStalePruneCadence();
      bridgeLog(
        `sse disconnect clientId=${shortId(client.clientId)} conversationId=${shortId(client.conversationId)} sseClients=${this.sseClients.size}`,
      );
      this.recordDebugEvent({
        level: 'info',
        category: 'client',
        event: 'sse_disconnected',
        conversationId: client.conversationId,
        summary: '酒馆面板 SSE 连接已断开',
        details: {
          clientId: shortId(client.clientId),
          standaloneWindow: client.standaloneWindow === true,
          sseClients: this.sseClients.size,
        },
      });
      if (client.standaloneWindow === true) {
        this.refreshStandalonePresence(true);
      }
      // Task 18 模块 1B：召回期间主控断连 → 启动 5 秒宽限自动收敛。
      this.maybeScheduleDisconnectAbort(client);
    }
    try {
      if (!client.res.writableEnded) client.res.end();
    } catch {
      // 连接可能已断开。
    }
  }

  /* ------------------------------------------------------------------ *
   * 召回期间主控断连的宽限自动收敛（Task 18 模块 1B）
   * ------------------------------------------------------------------ */

  /** 清掉当前活跃回合的断连宽限计时器（幂等，绝不泄漏句柄）。 */
  private clearDisconnectAbortTimer(turn: ActiveTurn | null = this.activeTurn): void {
    if (!turn?.disconnectAbortTimer) return;
    clearTimeout(turn.disconnectAbortTimer);
    turn.disconnectAbortTimer = null;
  }

  /**
   * 心跳显示主控已在原聊天恢复生成 → 立刻取消断连宽限自动中止。
   *
   * 严格条件（全部满足才取消，避免被无关心跳误清除）：
   * - 存在活跃回合且仍处于 `awaiting_prompt`；
   * - 心跳来源就是本轮主控 `clientId`；
   * - 心跳明确 `hasOpenChat === true` 且 `generating === true`；
   * - 上报的聊天身份与本轮回合一致（缺省视为一致）。
   */
  private cancelDisconnectAbortOnProgress(
    client: SseClient | null,
    body: Record<string, any>,
  ): void {
    const turn = this.activeTurn;
    if (!turn?.disconnectAbortTimer) return;
    if (turn.state !== 'awaiting_prompt') return;
    const clientId = String(body?.clientId ?? client?.clientId ?? '').trim();
    if (!clientId || clientId !== turn.leaderClientId) return;
    if (body?.hasOpenChat !== true || body?.generating !== true) return;
    const reportedName = String(
      body?.characterName ?? client?.characterName ?? '',
    ).trim();
    const reportedChatId = String(body?.chatId ?? client?.chatId ?? '').trim();
    if (reportedName && reportedChatId) {
      const reportedKey = buildChatKey(reportedName, reportedChatId);
      const turnKey =
        turn.characterName && turn.chatId
          ? buildChatKey(turn.characterName, turn.chatId)
          : '';
      if (turnKey && reportedKey !== turnKey) return;
    }
    this.clearDisconnectAbortTimer(turn);
    bridgeLog(
      `prepare leader reconnect generating turnToken=${shortId(turn.turnToken)} clientId=${shortId(clientId)} source=${previewText(body?.source ?? 'heartbeat', 20)}`,
    );
  }

  /** 是否存在同一 `clientId` 的其它存活 SSE 连接。 */
  private hasLiveClientWithId(clientId: string): boolean {
    const target = String(clientId ?? '').trim();
    if (!target) return false;
    for (const candidate of this.sseClients) {
      if (candidate.clientId !== target) continue;
      if (candidate.res.writableEnded || candidate.res.destroyed) continue;
      return true;
    }
    return false;
  }

  /**
   * 主控 SSE 断开后按需启动宽限自动中止计时器。
   *
   * 触发条件（全部满足）：
   * - 本次断开真的移除了连接（`removed === true`）；
   * - 存在活跃回合且正处于 `awaiting_prompt`（召回期间死等提示词）；
   * - 断开的连接正是本轮主控；
   * - 已无同 `clientId` 的其它存活连接；
   * - 宽限窗口大于 0（`0` / 负数表示禁用）。
   */
  private maybeScheduleDisconnectAbort(client: SseClient): void {
    const turn = this.activeTurn;
    if (!turn) return;
    if (turn.state !== 'awaiting_prompt') return;
    if (this.disconnectAbortGraceMs <= 0) return;
    if (turn.leaderClientId !== client.clientId) return;
    if (this.hasLiveClientWithId(client.clientId)) return;
    if (turn.disconnectAbortTimer) return;
    const graceMs = this.disconnectAbortGraceMs;
    bridgeLog(
      `prepare leader disconnected grace started turnToken=${shortId(turn.turnToken)} clientId=${shortId(client.clientId)} graceMs=${graceMs}`,
    );
    const timer = setTimeout(() => {
      turn.disconnectAbortTimer = null;
      this.settleDisconnectedPrepareTurn(turn);
    }, graceMs);
    turn.disconnectAbortTimer = timer;
  }

  /**
   * 宽限到期回调：确认主控确实没有在原聊天里继续跑着才自动收敛。
   *
   * 只有「同一 `clientId` 的存活客户端已重连、打开了原聊天、且正在生成」
   * 才取消中止；页面重载落回欢迎页（`hasOpenChat !== true`）同样必须收敛。
   */
  private settleDisconnectedPrepareTurn(turn: ActiveTurn): void {
    if (this.activeTurn !== turn) return;
    if (turn.state !== 'awaiting_prompt') return;
    const liveClient = this.findLiveClientByClientId(turn.leaderClientId);
    if (liveClient) {
      const chatKey = this.clientChatKey(liveClient);
      const boundKey = boundChatKeyOf(
        this.conversationStateFor(turn.conversationId),
      );
      const sameChat =
        liveClient.hasOpenChat === true &&
        chatKey.length > 0 &&
        (!boundKey || boundKey === chatKey);
      if (sameChat && liveClient.generating === true) {
        bridgeLog(
          `prepare leader reconnected generating turnToken=${shortId(turn.turnToken)} clientId=${shortId(turn.leaderClientId)}`,
        );
        return;
      }
    }

    const reason = this.buildDisconnectAbortReason(turn);
    bridgeLog(
      `prepare leader disconnected grace expired turnToken=${shortId(turn.turnToken)} clientId=${shortId(turn.leaderClientId)} conversationId=${shortId(turn.conversationId)} isCardAction=${turn.isCardAction === true} reconnected=${liveClient !== null}`,
    );
    this.abortTurn(reason, true);
  }

  /** 查找同 `clientId` 的第一条存活 SSE 连接（无则 null）。 */
  private findLiveClientByClientId(clientId: string): SseClient | null {
    const target = String(clientId ?? '').trim();
    if (!target) return null;
    for (const candidate of this.sseClients) {
      if (candidate.clientId !== target) continue;
      if (candidate.res.writableEnded || candidate.res.destroyed) continue;
      return candidate;
    }
    return null;
  }

  /**
   * 构造断连自动收敛的 0 Token 提示，并按需暂存原话 / 卡片操作。
   *
   * - `!go` 卡片轮：不动 `pendingCardActions`，由 `abortTurn` 自动恢复
   *   `consumedCardAction`，提示用户重新发送「!go」接力；
   * - 普通消息轮：把原话写入 `deferredInputs`，提示用户发送「!retry」续发；
   * - 其余情况：只给出通用的断连提示。
   */
  private buildDisconnectAbortReason(turn: ActiveTurn): string {
    const base = '酒馆页面在召回期间断开连接或被浏览器重载';
    if (turn.isCardAction === true) {
      if (turn.consumedCardAction) {
        return (
          base +
          '（已保留刚才捕获的卡片操作）。请切回酒馆确认页面在线后重新发送「!go」即可接力'
        );
      }
      return base;
    }
    const input = String(turn.userInput ?? '').trim();
    if (!input) return base;
    try {
      this.rememberDeferredInput(
        turn.conversationId,
        turn.userInput,
        turn.isRetry ? 'retry' : 'message',
      );
    } catch {
      return base;
    }
    return (
      base +
      '（已暂存你刚才这条消息）。请切回酒馆确认页面在线后发送「!retry」即可续发'
    );
  }

  /**
   * `/events` 路由入口（Step 13C）。
   *
   * 路由层可提前解析 `standalone` query 并显式传入；未传时 `handleSse`
   * 仍会从 URL 兜底解析，兼容直接调用协调器的旧测试桩。
   */
  attachSseClient(
    req: BridgeRequestLike,
    res: BridgeResponseLike,
    standalone?: boolean,
    remoteLan?: boolean,
  ): void {
    this.handleSse(req, res, { standalone, remoteLan });
  }

  /** 建立同源 SSE 长连接，支持 Last-Event-ID 断线补发。 */
  handleSse(
    req: BridgeRequestLike,
    res: BridgeResponseLike,
    options: { standalone?: boolean; remoteLan?: boolean } = {},
  ): void {
    // Step 13B-InstantSwitch：关闭 Nagle，保证每条 STATUS_UPDATE 立刻发出。
    try {
      req.socket?.setNoDelay?.(true);
    } catch {
      // 某些测试桩 / 已关闭连接没有 setNoDelay，安全忽略。
    }
    try {
      res.socket?.setNoDelay?.(true);
    } catch {
      // 同上。
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    let requestedClientId = '';
    let requestedConversationId = '';
    let requestedHostBound = false;
    let requestedStandaloneWindow: boolean | undefined =
      options.standalone;
    try {
      const url = new URL(String(req.url ?? ''), 'http://127.0.0.1');
      requestedClientId = (url.searchParams.get('clientId') ?? '').trim();
      requestedConversationId = (url.searchParams.get('conversationId') ?? '').trim();
      const hostBoundParam = url.searchParams.get('hostBound');
      requestedHostBound =
        hostBoundParam === '1' ||
        (requestedConversationId.length > 0 && hostBoundParam !== '0');
      if (requestedStandaloneWindow === undefined) {
        // 新客户端显式传 `standalone=0/1`；旧客户端兼容 `standaloneWindow=1`。
        requestedStandaloneWindow =
          parseOptionalBooleanQuery(url.searchParams.get('standalone')) ??
          parseOptionalBooleanQuery(url.searchParams.get('standaloneWindow'));
      }
    } catch {
      // URL 不可解析时使用兼容默认值（undefined 视为旧版独立窗口桩）。
    }

    const nextId = this.clientSeq + 1;
    const clientId = requestedClientId || `sse-${nextId}`;

    // P0-3：同一页面重连（相同 clientId）中，旧连接必须等新连接**入册之后**
    // 再清理。旧实现「先 drop 再 add」会让 `dropClient` 内的
    // `hasLiveClientWithId(clientId)` 恒为 false，从而误启 5 秒断连中止计时器，
    // 把用户正在原聊天里继续生成的回合直接杀掉。
    const superseded = [...this.sseClients].filter(
      (existing) => existing.clientId === clientId,
    );

    this.clientSeq = nextId;
    const connectedAt = Date.now();
    const client: SseClient = {
      id: nextId,
      clientId,
      conversationId: requestedConversationId,
      hostBound: requestedHostBound,
      explicitlyBound: false,
      standaloneWindow: requestedStandaloneWindow,
      visible: false,
      hasOpenChat: false,
      generating: false,
      apiConnected: false,
      characterName: '',
      chatId: '',
      connectedAt,
      lastHeartbeatAt: 0,
      lastHeartbeatSeq: 0,
      // 阶段 ②：新 SSE 连接上的第一拍「已打开聊天」心跳立刻补推，不受节流限制。
      writebackProbePending: true,
      // 局域网远程客户端：按自己打开的酒馆聊天反查绑定，绝不跟随 PC 活动会话。
      remoteLan: options.remoteLan === true,
      res,
      keepAlive: setInterval(() => {
        try {
          this.writeSse(res, ': keep-alive\n\n');
        } catch {
          this.dropClient(client);
        }
      }, SSE_KEEP_ALIVE_MS),
    };
    client.keepAlive.unref?.();
    this.sseClients.add(client);
    // 新连接已登记：此刻再摘除同 clientId 的旧连接，`hasLiveClientWithId` 能
    // 看到存活的新连接，绝不会误触发断连中止。
    for (const existing of superseded) {
      this.dropClient(existing);
    }
    // Step 20：有活跃面板时把失效会话巡检切到 10 秒（准实时清理已删会话）。
    this.syncStalePruneCadence();
    // Step 3 护栏 4：仅存在活跃 SSE 连接时启动 AGY → 酒馆轻量标题轮询。
    this.ensureTitlePolling();
    // 让 PreInvocation 能以零网络方式判断「是否有独立窗口在线」。
    this.refreshStandalonePresence(client.standaloneWindow === true);
    // 阶段 ①：前端上线瞬间唤醒所有等待中的 `/prepare`（< 5ms 送达）。
    this.notifyUiWaiters();
    bridgeLog(
      `sse connect clientId=${shortId(client.clientId)} conversationId=${shortId(client.conversationId)} hostBound=${client.hostBound} sseClients=${this.sseClients.size}`,
    );
    this.recordDebugEvent({
      level: 'info',
      category: 'client',
      event: 'sse_connected',
      conversationId: client.conversationId,
      summary: '酒馆面板已建立 SSE 连接',
      details: {
        clientId: shortId(client.clientId),
        hostBound: client.hostBound,
        standaloneWindow: client.standaloneWindow === true,
        sseClients: this.sseClients.size,
      },
    });

    // 断线补发：只发比客户端最后确认事件更新的缓冲事件。
    // PREPARE_TURN 是回合专属单播事件，绝不补发（避免重连触发幽灵重发）。
    const rawLastEventId = req.headers['last-event-id'];
    const lastEventId = Number(
      Array.isArray(rawLastEventId) ? rawLastEventId[0] : rawLastEventId,
    );
    if (Number.isFinite(lastEventId) && lastEventId >= 0) {
      for (const event of this.eventBuffer) {
        if (event.eventId <= lastEventId) continue;
        if (event.type === 'PREPARE_TURN') continue;
        // Step 13D-Fix2：STATUS_UPDATE 是「全量快照」而非增量事件。
        // 重连补发陈旧快照会在 HELLO 之前把旧会话的 cid / paused / 绑定
        // 重新画到页面上（实测两条 status_paint：旧 cid 紧跟空 cid）。
        // HELLO 紧随其后且携带权威最新快照，因此快照类事件一律不补发。
        if (event.type === 'STATUS_UPDATE') continue;
        try {
          this.writeSse(res, this.formatEvent(event));
        } catch {
          // 忽略补发失败，后续 keep-alive 会暴露断线。
        }
      }
    }

    // HELLO 只发给当前客户端，且不进入断线补发缓冲（连接专属事件）。
    // Step 13D-Fix2：HELLO / STATUS_UPDATE / `/ui/config` / `/ui/heartbeat`
    // 必须字段口径完全一致，且绝不把旧会话的绑定身份发给已离开的面板。
    // - 独立 Edge 窗口：只跟随活跃会话，旧 hash 绝不复活旧绑定；
    // - 内置 Aux Pane：严格按宿主绑定会话隔离，有活跃会话时也不串台。
    // 独立窗口只跟随活跃会话：active 为空（离开 / 未选中）时一律下发
    // 空绑定，绝不用连接时的历史 hash 复活旧会话身份（SSE 重连串话根因）。
    // 局域网远程客户端：完全不看 PC 桌面的 activeAgyConversationId，只按
    // 「该客户端自己当前打开的酒馆聊天」反查已绑定会话（无绑定即空串）。
    // 这样手机打开新聊天 / 欢迎页只会看到干净的未绑定态，绝不出「他绑」。
    const helloConversationId =
      client.remoteLan === true
        ? this.resolveBoundConversationForChat(
            ...(() => {
              const reported = this.remoteClientPresence('', client);
              return [reported.characterName, reported.chatId] as const;
            })(),
          )
        : client.standaloneWindow === true
          ? this.activeAgyConversationId
          : requestedConversationId;
    const helloBound = helloConversationId
      ? this.conversationStateFor(helloConversationId)
      : undefined;
    const helloEnabled = isConversationBridgeEnabled(
      this.state,
      helloConversationId,
    );
    const helloRemote = client.remoteLan === true;
    // 局域网远程视角：观测值 / 反向归属 / 活跃会话 ID 全部只看该客户端
    // 自己打开的酒馆聊天，绝不把 PC 桌面的活跃会话与绑定身份套到手机上。
    const helloPresence = helloRemote
      ? (() => {
          const reported = this.remoteClientPresence('', client);
          return {
            known: reported.chatKey.length > 0,
            characterName: reported.characterName,
            chatId: reported.chatId,
            chatKey: reported.chatKey,
          };
        })()
      : this.currentStPresence();
    const helloPaused = helloBound?.pausedByMismatch === true;
    // Step 14-Fix9：F5 / 重连也必须能收到失效绑定清理提示。
    const helloStaleNotice =
      helloBound?.staleBindingNotice ?? this.currentGlobalStaleNotice();
    const hello = this.allocateEvent('HELLO', {
      enabled: helloEnabled,
      conversationEnabled: helloEnabled,
      bridgeV1Url: this.buildBridgeV1Url(req.socket.localPort),
      bridgeModel: BRIDGE_MODEL,
      uiOnline: this.isUiOnline(),
      activeTurnState: this.getActiveTurnState(),
      conversationId: helloConversationId || undefined,
      // Step 14-Fix9：HELLO / STATUS_UPDATE / 心跳字段口径完全一致。
      payloadConversationId: helloConversationId,
      activeConversationId: helloRemote
        ? helloConversationId
        : this.activeAgyConversationId,
      switchingLeft: helloRemote ? false : this.isLeftSwitching(),
      pausedByMismatch: helloPaused,
      mismatchReason: helloPaused
        ? this.mismatchReasonFor(helloPresence, helloBound)
        : '',
      ...(helloPresence.known
        ? {
            currentStCharacterName: helloPresence.characterName,
            currentStChatId: helloPresence.chatId,
          }
        : {}),
      boundCharacterName: String(helloBound?.characterName ?? ''),
      boundChatId: String(helloBound?.chatId ?? ''),
      boundConversationTitle: String(helloBound?.conversationTitle ?? ''),
      ...(helloRemote ? { remoteLan: true } : {}),
      currentChatBinding: helloRemote
        ? this.computeRemoteChatBinding(helloConversationId, helloPresence)
        : this.computeCurrentChatBinding(helloConversationId, helloPresence),
      layerCount: helloConversationId
        ? this.conversationLayerMetrics(helloConversationId).layerCount ?? 0
        : 0,
      forceFullNextTurn:
        helloConversationId !== '' && helloBound?.forceFullNextTurn === true,
      ...(helloStaleNotice ? { staleBindingNotice: helloStaleNotice } : {}),
      // 新建会话模型选择：首屏 HELLO 即可拿到全局默认模型与建档能力，
      // 与 STATUS_UPDATE / /ui/config 字段口径完全一致。
      selectedModel: this.selectedModel,
      canCreateConversation: this.hasCreateConversationCapability(),
    });
    try {
      this.writeSse(res, this.formatEvent(hello));
    } catch {
      // 忽略。
    }

    const cleanup = (): void => {
      this.dropClient(client);
    };
    res.on('close', cleanup);
    req.on('close', cleanup);
  }

  /* ------------------------------------------------------------------ *
   * UI HTTP 上报
   * ------------------------------------------------------------------ */

  private findClientById(clientId: string): SseClient | null {
    if (!clientId) return null;
    for (const client of this.sseClients) {
      if (client.clientId === clientId) return client;
    }
    return null;
  }

  /** 把单个面板显式绑定到会话；绑定后旧心跳不得再抢回旧 conversationId。 */
  private bindClientToConversation(
    client: SseClient,
    conversationId: string,
  ): boolean {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return false;
    const previous = client.conversationId;
    client.conversationId = cid;
    client.hostBound = true;
    client.explicitlyBound = true;
    if (previous !== cid) {
      bridgeLog(
        `sse rebind clientId=${shortId(client.clientId)} from=${shortId(previous)} to=${shortId(cid)} visible=${client.visible}`,
      );
      return true;
    }
    return false;
  }

  /**
   * 显式开启会话时重绑面板：
   * - 未绑定（空白草稿面板 `conversationId === ""`）必须接管；
   * - 当前可见面板可能还带着旧会话 hash，也必须接管；
   * - 后台隐藏的其它会话面板保持原绑定，绝不跨会话抢占。
   */
  private bindConversationClients(conversationId: string): number {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return 0;

    let rebound = 0;
    for (const client of [...this.sseClients]) {
      const currentConversationId = String(client.conversationId ?? '').trim();
      if (currentConversationId === cid) continue;
      const unbound = !currentConversationId;
      if (!unbound) {
        // 后台隐藏的其它会话面板保持原绑定，绝不跨会话抢占。
        if (!client.visible) continue;
        // Step 14-Fix9：可见面板若正服务「另一个已开启会话」，也绝不允许被
        // 本次显式开启抢走，否则 A 会话的酒馆面板会被 B 会话的 !init 直接
        // 劫持，A 从此再也拿不到回合。
        if (
          currentConversationId &&
          isConversationBridgeEnabled(this.state, currentConversationId)
        ) {
          bridgeLog(
            'sse rebind skipped reason=serving_enabled_conversation clientId=' +
              shortId(client.clientId) +
              ' from=' +
              shortId(currentConversationId) +
              ' to=' +
              shortId(cid),
          );
          continue;
        }
      }
      if (this.bindClientToConversation(client, cid)) rebound += 1;
    }
    if (rebound > 0) {
      bridgeLog(
        `sse rebind summary conversationId=${shortId(cid)} rebound=${rebound} sseClients=${this.sseClients.size}`,
      );
    }
    return rebound;
  }

  /**
   * 从一团心跳 / 客户端观测里读取「末尾楼层是否助手」与并行 swipe 观测。
   *
   * 只在字段**显式传入**时返回对应键，缺省一律省略 —— 这样旧客户端的心跳
   * 绝不会把已记录的值误清成 `undefined`，也绝不写入任何额外字段。
   */
  private readTailSwipePresence(source: Record<string, any> | undefined): {
    tailIsAssistant?: boolean;
    tailSwipeCount?: number;
    tailSwipeIndex?: number;
  } {
    const result: {
      tailIsAssistant?: boolean;
      tailSwipeCount?: number;
      tailSwipeIndex?: number;
    } = {};
    if (!source) return result;
    if (typeof source.tailIsAssistant === 'boolean') {
      result.tailIsAssistant = source.tailIsAssistant;
    }
    const count = Number(source.tailSwipeCount);
    if (Number.isFinite(count) && count >= 0) {
      result.tailSwipeCount = Math.trunc(count);
    }
    const index = Number(source.tailSwipeIndex);
    if (Number.isFinite(index) && index >= 0) {
      result.tailSwipeIndex = Math.trunc(index);
    }
    return result;
  }

  /**
   * 读取本轮的末尾 swipe 观测：请求体优先，回退到最近一次心跳。
   *
   * 只接受有限非负整数；任何脏值一律按 0 处理（`tailSwipeCount <= 1` 即
   * 说明该楼层根本没有并行版本，绝不会误命中情况 C）。
   */
  private readEffectiveTailSwipe(
    body: Record<string, any> | undefined,
    field: 'tailSwipeCount' | 'tailSwipeIndex',
  ): number {
    const fromBody = Number(body?.[field]);
    if (Number.isFinite(fromBody) && fromBody >= 0) return Math.trunc(fromBody);
    const fromPresence = Number(this.uiPresence[field]);
    if (Number.isFinite(fromPresence) && fromPresence >= 0) {
      return Math.trunc(fromPresence);
    }
    return 0;
  }

  /** 用「主/最近活跃客户端」刷新对外 UI 摘要。 */
  private refreshUiPresence(fallback?: Record<string, any>): void {
    // Step 16：冷启动预热中的面板绝不写入全局观测，避免把欢迎页空状态
    // 当成「玩家真的退出了聊天」而误暂停已绑定会话。
    const reporting = [...this.sseClients]
      .filter((client) => client.lastHeartbeatAt > 0)
      .filter((client) => !this.isUiClientWarmingUp(client));
    // 尾部 swipe 观测：只有心跳显式传入时才更新，且必须整体沿用上一拍的值，
    // 绝不让旧客户端的一次缺省心跳把已有观测清空。
    const tailSwipe = this.readTailSwipePresence(fallback);
    const tailPresence: Pick<
      UiPresence,
      'tailIsAssistant' | 'tailSwipeCount' | 'tailSwipeIndex'
    > = {
      ...(this.uiPresence.tailIsAssistant !== undefined
        ? { tailIsAssistant: this.uiPresence.tailIsAssistant }
        : {}),
      ...(this.uiPresence.tailSwipeCount !== undefined
        ? { tailSwipeCount: this.uiPresence.tailSwipeCount }
        : {}),
      ...(this.uiPresence.tailSwipeIndex !== undefined
        ? { tailSwipeIndex: this.uiPresence.tailSwipeIndex }
        : {}),
      ...tailSwipe,
    };

    if (reporting.length > 0) {
      const primary = reporting.sort(compareLeaderCandidates)[0];
      if (primary) {
        // Step 17：头像只取最近一次显式上报值，缺省时沿用上一拍，
        // 绝不让一次不带头像的心跳把已记录头像清空。
        const primaryAvatar =
          String(primary.avatar ?? '').trim() || String(this.uiPresence.avatar ?? '').trim();
        this.uiPresence = {
          characterName: primary.characterName,
          chatId: primary.chatId,
          generating: primary.generating,
          apiConnected: primary.apiConnected,
          hasOpenChat: primary.hasOpenChat,
          ...(primaryAvatar ? { avatar: primaryAvatar } : {}),
          ...tailPresence,
        };
        return;
      }
    }

    if (fallback) {
      const fallbackAvatar = String(fallback.avatar ?? '').trim();
      this.uiPresence = {
        characterName: String(fallback.characterName ?? ''),
        chatId: String(fallback.chatId ?? ''),
        generating: fallback.generating === true,
        apiConnected: fallback.apiConnected === true,
        hasOpenChat: fallback.hasOpenChat === true,
        // 头像只在显式上报时更新，缺省心跳绝不清空已记录的头像。
        ...(fallbackAvatar
          ? { avatar: fallbackAvatar }
          : this.uiPresence.avatar
            ? { avatar: this.uiPresence.avatar }
            : {}),
        ...tailPresence,
      };
    }
  }

  /**
   * 心跳响应应归属的会话 ID（Step 14-Fix9）。
   *
   * 宿主显式绑定的内置面板（`hostBound === true` 且不是独立窗口）只应看到
   * **自己那个** AGY 会话的绑定 / 暂停状态：绝不能把全局
   * `activeAgyConversationId` 的历史状态套到它头上，否则 A 会话的
   * `pausedByMismatch` 会污染 B 面板（多开串台根因）。
   */
  protected hostScopedHeartbeatConversationId(
    body: Record<string, any>,
    client?: { conversationId?: string; standaloneWindow?: boolean } | null,
  ): string {
    const reported = String(body?.conversationId ?? '').trim();
    const hostBound = body?.hostBound === true;
    const standalone =
      body?.standaloneWindow === true || client?.standaloneWindow === true;
    if (!hostBound || standalone || !reported) return '';
    const own = String(client?.conversationId ?? '').trim();
    return own || reported;
  }

  protected heartbeatConversationId(
    body: Record<string, any>,
    client?: { conversationId?: string; standaloneWindow?: boolean } | null,
  ): string {
    return (
      this.hostScopedHeartbeatConversationId(body, client) ||
      this.activeAgyConversationId
    );
  }

  /**
   * 心跳响应会话级字段（基类与 Leader 子类共用同一份口径）。
   *
   * 与 HELLO / STATUS_UPDATE 保持一致：`payloadConversationId` 必须精确
   * 声明本份数据归属的 AGY 会话；`activeConversationId` 仍如实下发 Antigravity 侧
   * 当前活跃会话，供独立窗口跟随。
   */
  protected buildHeartbeatStatusFields(
    conversationId: string,
    options: { hostScoped?: boolean } = {},
  ): Record<string, unknown> {
    const cid = String(conversationId ?? '').trim();
    const conversation = cid ? this.conversationStateFor(cid) : undefined;
    const presence = this.currentStPresence();
    const pausedByMismatch = conversation?.pausedByMismatch === true;
    const layerMetrics = cid ? this.conversationLayerMetrics(cid) : {};
    const staleBindingNotice =
      conversation?.staleBindingNotice ?? this.currentGlobalStaleNotice();
    return {
      enabled: isConversationBridgeEnabled(this.state, cid),
      conversationEnabled: isConversationBridgeEnabled(this.state, cid),
      conversationId: cid || undefined,
      payloadConversationId: cid,
      activeConversationId: this.activeAgyConversationId,
      switchingLeft:
        options.hostScoped === true ? false : this.isLeftSwitching(),
      boundCharacterName: String(conversation?.characterName ?? ''),
      boundChatId: String(conversation?.chatId ?? ''),
      currentChatBinding: this.computeCurrentChatBinding(cid, presence),
      pausedByMismatch,
      mismatchReason: pausedByMismatch
        ? this.mismatchReasonFor(presence, conversation)
        : '',
      ...(presence.known
        ? {
            currentStCharacterName: presence.characterName,
            currentStChatId: presence.chatId,
          }
        : {}),
      layerCount: Number(layerMetrics.layerCount ?? 0),
      forceFullNextTurn: layerMetrics.forceFullNextTurn === true,
      ...(staleBindingNotice ? { staleBindingNotice } : {}),
    };
  }

  handleHeartbeat(
    body: Record<string, any>,
    options: { remoteLan?: boolean } = {},
  ): Record<string, unknown> {
    const now = Date.now();
    this.lastUiHeartbeatAt = now;

    const clientId = String(body.clientId ?? '').trim();
    const conversationId = String(body.conversationId ?? '').trim();
    const client = this.findClientById(clientId);

    const isRemoteLan = options?.remoteLan === true || client?.remoteLan === true;
    // 明确来自局域网的客户端：本拍起永久按远程视角处理（即使它由旧版
    // 路由首次带进来没有标记，也会在此完成标记并保持后续一致）。
    if (isRemoteLan && client) client.remoteLan = true;

    if (client) {
      // 只有宿主显式绑定的面板才允许声明/更新 conversationId。
      // 未绑定的草稿面板即使心跳里带着 activeConversationId，也绝不覆盖服务端身份。
      // Step 11.5：服务端已通过 !init / !on 显式重绑的面板同样不接受旧心跳抢回。
      if (
        body.hostBound === true &&
        conversationId &&
        (!client.explicitlyBound || conversationId === client.conversationId)
      ) {
        client.hostBound = true;
        client.conversationId = conversationId;
      }
      client.visible = body.visible === true;
      client.hasOpenChat = body.hasOpenChat === true;
      client.generating = body.generating === true;
      client.apiConnected = body.apiConnected === true;
      // Step 16：记录前端冷启动就绪状态。缺省 / true 一律按已就绪处理，
      // 保持旧客户端与旧面板的向后兼容。
      if (body.appReady !== undefined) {
        client.appReady = body.appReady !== false;
      }
      if (body.standaloneWindow !== undefined) {
        client.standaloneWindow = body.standaloneWindow === true;
      }
      // Step 13D-Fix2：心跳同样刷新独立窗口在线标记（Connection 可能复用旧标签页）。
      this.refreshStandalonePresence();
      if (body.characterName !== undefined) {
        client.characterName = String(body.characterName ?? '');
      }
      if (body.chatId !== undefined) {
        client.chatId = String(body.chatId ?? '');
      }
      // Step 17：记录面板上报的头像文件名，供「✨ 换新会话」建档后继承。
      const reportedAvatar = String(body.avatar ?? '').trim();
      if (reportedAvatar) client.avatar = reportedAvatar;
      if (body.chatLength !== undefined) {
        const chatLength = Number(body.chatLength);
        if (Number.isFinite(chatLength) && chatLength >= 0) {
          client.chatLength = Math.trunc(chatLength);
        }
      }
      client.lastHeartbeatAt = now;
      client.lastHeartbeatSeq = ++this.heartbeatSeq;
      // 阶段 ①：心跳同样可能先于 / 伴随前端上线到达，唤醒等待中的 `/prepare`。
      this.notifyUiWaiters();
    } else if (clientId) {
      // 尚未建立 SSE 的心跳客户端也可能是即将上线的合法主控。
      this.notifyUiWaiters();
    }

    this.refreshUiPresence(body);

    // Task 18 模块 1B：主控在宽限窗口内重连回原聊天并恢复生成 → 立刻取消中止。
    this.cancelDisconnectAbortOnProgress(client, body);

    // 宿主显式绑定的内置面板只看自己那个 AGY 会话（Step 14-Fix9）。
    const hostScopedConversationId = this.hostScopedHeartbeatConversationId(
      body,
      client,
    );
    // Step 13D-Fix2：只有 Antigravity 侧存在明确活跃会话时才允许心跳改动持久化状态。
    // 若进程启动后尚未收到任何导航（leftDeparted=false），仍允许按面板自带
    // conversationId 兜底对账，兼容旧行为；一旦已明确离开旧会话，
    // 绝不接受残留面板用旧 hash 把旧绑定复活。
    // Step 14-Fix9：宿主面板只在「自己的会话就是当前活跃会话」时才允许
    // 对账 / 首次绑定，绝不用 A 会话的观测改写 B 会话的持久化绑定。
    const bindingConversationId =
      this.activeAgyConversationId ||
      (this.leftDeparted
        ? ''
        : String(client?.conversationId ?? '').trim() || conversationId);
    const reportedName = String(
      body.characterName ?? client?.characterName ?? '',
    ).trim();
    const reportedChatId = String(
      body.chatId ?? client?.chatId ?? '',
    ).trim();
    const reportedAvatar = String(body.avatar ?? '').trim();
    const bindingAllowed =
      !hostScopedConversationId ||
      hostScopedConversationId === bindingConversationId;

    // ---- 局域网远程视角（Chat-Bound Follow） ----
    // 远程客户端完全不参与 PC 桌面的首绑 / right_switch 对账：既不会把
    // PC 开发对话错绑到手机聊天，也绝不会把 PC 的开发对话状态刷到手机。
    if (isRemoteLan) {
      return this.handleRemoteLanHeartbeat(body, {
        client,
        clientId,
        reportedName,
        reportedChatId,
      });
    }

    if (bindingConversationId && bindingAllowed) {
      // 只对已存在（曾显式开启 / 初始化）的会话做首次绑定，绝不为普通开发会话
      // 或后台面板静默创建快照。
      const conversation = this.conversationStateFor(bindingConversationId);
      const boundKey = boundChatKeyOf(conversation);
      // Step 13D-Fix：首次心跳绑定写入 boundKey 后，紧随其后的对账会因
      // boundKey 与当前聊天一致而 changed=false；必须显式广播一次，避免
      // 顶栏永远停在「Layer 0 · 待选择聊天」。普通心跳仍保持零额外广播。
      let didFirstBind = false;

      // 关键规则：只有「已显式开启且待首次绑定」时心跳才允许写身份；
      // 一旦绑定绝不静默覆盖。已被关闭（含失效绑定自动关闭）的会话
      // 绝不能被心跳静默绑定。
      if (conversation && conversation.enabled === true && !boundKey) {
        if (body.hasOpenChat === true && reportedName && reportedChatId) {
          const targetKey = buildChatKey(reportedName, reportedChatId);
          // Step 15-Fix10：自动首绑严格互斥，聊天已被其它 AGY 会话持有
          // 时绝不抢占，保持未绑并让 UI 显示 bound_other。
          const otherHolders = this.findOtherConversationsBoundToChat(
            targetKey,
            bindingConversationId,
          );
          if (otherHolders.length === 0) {
            if (
              this.applyChatBinding(
                conversation,
                reportedName,
                reportedChatId,
                reportedAvatar,
              )
            ) {
              conversation.pausedByMismatch = false;
              this.saveState();
              didFirstBind = true;
              bridgeLog(
                `heartbeat first bind conversationId=${shortId(bindingConversationId)} target=${formatChatKeyLog(targetKey)}`,
              );
              // 首次自动绑定成功：把官方对话名改成角色卡名（每个绑定关系只做一次）。
              this.maybeAutoRenameConversation(
                bindingConversationId,
                conversation,
              );
            }
          } else {
            this.recordAutoBindRefusal(
              bindingConversationId,
              targetKey,
              'chat_already_bound',
            );
          }
        }
      } else if (
        conversation &&
        boundKey &&
        body.hasOpenChat === true &&
        reportedName &&
        reportedChatId
      ) {
        // 已绑定：仅允许刷新头像等非身份字段，身份变化交给一致性对账。
        const nextAvatar =
          reportedAvatar || String(conversation.avatar ?? '');
        if (nextAvatar && conversation.avatar !== nextAvatar) {
          conversation.avatar = nextAvatar;
          conversation.updatedAt = nowIso();
          this.saveState();
        }
      }

      // Step 16：酒馆刚热重启、前端仍在冷启动阶段（`appReady === false`）时
      // 绝不执行 `right_switch` 对账。现场日志：UI 扩展比 ST `APP_READY` 早
      // 约 900ms 发出首条空心跳（current=(unbound)），服务端立刻把 enabled=true
      // 的会话改成 enabled=false + pausedByMismatch=true，页面停在欢迎页并跳过
      // 自动恢复聊天。这里只记录在线 / 心跳时间戳，等前端就绪后再正常对账。
      if (body.appReady === false) {
        bridgeLog(
          'heartbeat readiness skip conversationId=' +
            shortId(bindingConversationId) +
            ' clientId=' +
            shortId(clientId) +
            ' hasOpenChat=' +
            String(body.hasOpenChat === true),
        );
      } else {
        // 酒馆侧切换角色 / 切聊天 / 退回欢迎页：统一走一致性对账。
        this.reconcileActiveBinding('right_switch', {
          fallbackConversationId: bindingConversationId,
          // 仅首次绑定补发一次广播；普通心跳必须继续保持零额外广播契约。
          broadcastOnNoop: didFirstBind,
        });
      }
    } else if (
      bindingConversationId &&
      !bindingAllowed &&
      body.appReady === false
    ) {
      // 宿主面板尚未就绪且不属于当前活跃会话：同样只记录在线状态。
      bridgeLog(
        'heartbeat readiness skip conversationId=' +
          shortId(bindingConversationId) +
          ' clientId=' +
          shortId(clientId) +
          ' reason=host_scoped',
      );
    }

    // 阶段 ②：常规心跳（含手机切回前台的立即心跳）若发现本面板打开了匹配
    // 的聊天且不在生成中，自动补推断联期间完成的回复。
    this.maybeDeliverPendingWriteback(client, 'heartbeat');

    const heartbeatConversationId =
      hostScopedConversationId || this.heartbeatConversationId(body, client);
    // 标题是「旁路增强」：异步节流刷新，绝不阻塞本拍心跳响应。
    this.maybeRefreshConversationTitle(heartbeatConversationId);
    const heartbeatConversation = heartbeatConversationId
      ? this.conversationStateFor(heartbeatConversationId)
      : undefined;

    return {
      ok: true,
      ...this.buildHeartbeatStatusFields(heartbeatConversationId, {
        hostScoped: Boolean(hostScopedConversationId),
      }),
      boundConversationTitle: String(
        heartbeatConversation?.conversationTitle ?? '',
      ),
      activeTurnState: this.getActiveTurnState(),
      bridgeModel: BRIDGE_MODEL,
    };
  }

  /**
   * 局域网远程客户端心跳（Chat-Bound Follow 的唯一状态来源）。
   *
   * 严格规则：
   * 1. 只用该客户端本次心跳上报的聊天反查绑定，绝不看 PC 的活跃会话；
   * 2. 绝不执行 PC 侧的首绑与 `right_switch` 对账，绝不把 PC 开发对话
   *    的状态刷到手机；
   * 3. 命中「曾因欢迎页自动暂停」的绑定时，`appReady !== false` 且
   *    `hasOpenChat === true` 自动恢复为开启态；
   * 4. 依然调用 `maybeDeliverPendingWriteback`，保证手机切回前台能自动
   *    补写 AI 回复；
   * 5. 返回字段全部以远程反查结果为准，`currentChatBinding` 用该客户端
   *    自己的聊天计算，绝不被其它客户端覆盖。
   */
  private handleRemoteLanHeartbeat(
    body: Record<string, any>,
    context: {
      client: SseClient | null;
      clientId: string;
      reportedName: string;
      reportedChatId: string;
    },
  ): Record<string, unknown> {
    if (context.client) context.client.remoteLan = true;
    // Task 18 模块 1B：局域网主控同样在宽限窗口内重连即取消中止。
    this.cancelDisconnectAbortOnProgress(context.client, body);
    const hasOpenChat = body.hasOpenChat === true;
    const remoteName = hasOpenChat ? context.reportedName : '';
    const remoteChatId = hasOpenChat ? context.reportedChatId : '';
    const remoteCid = this.resolveBoundConversationForChat(
      remoteName,
      remoteChatId,
    );
    const conversation = remoteCid
      ? this.conversationStateFor(remoteCid)
      : undefined;

    // 曾因欢迎页自动暂停：手机真正打开该聊天后自动恢复为开启态。
    if (
      conversation &&
      conversation.pausedByMismatch === true &&
      body.appReady !== false &&
      hasOpenChat
    ) {
      conversation.enabled = true;
      conversation.pausedByMismatch = false;
      conversation.updatedAt = nowIso();
      this.clearStaleNotice(conversation, 'remote_lan_resume');
      syncBridgeStateEnabled(this.state);
      this.saveState();
      bridgeLog(
        'remote_lan_resume_paused conversationId=' +
          shortId(remoteCid) +
          ' clientId=' +
          shortId(context.clientId),
      );
      this.recordDebugEvent({
        level: 'info',
        category: 'binding',
        event: 'remote_lan_resume_paused',
        conversationId: remoteCid,
        summary: '局域网客户端打开已绑定聊天，桥接自动恢复开启',
        details: { clientId: shortId(context.clientId) },
      });
    }

    // 标题异步刷新（15 秒 TTL），绝不阻塞本拍心跳。
    this.maybeRefreshConversationTitle(remoteCid);

    const presence: CurrentStPresence = {
      known: hasOpenChat && Boolean(remoteName && remoteChatId),
      characterName: remoteName,
      chatId: remoteChatId,
      chatKey:
        remoteName && remoteChatId
          ? buildChatKey(remoteName, remoteChatId)
          : '',
    };
    const enabled = isConversationBridgeEnabled(this.state, remoteCid);
    const layerMetrics = remoteCid
      ? this.conversationLayerMetrics(remoteCid)
      : {};
    const staleBindingNotice =
      conversation?.staleBindingNotice ?? this.currentGlobalStaleNotice();

    // 阶段 ②：手机切回前台自动补写 AI 回复完全正常工作。
    this.maybeDeliverPendingWriteback(context.client, 'remote_lan_heartbeat');

    return {
      ok: true,
      enabled,
      conversationEnabled: enabled,
      conversationId: remoteCid || undefined,
      payloadConversationId: remoteCid,
      activeConversationId: remoteCid,
      switchingLeft: false,
      pausedByMismatch: false,
      mismatchReason: '',
      boundCharacterName: String(conversation?.characterName ?? ''),
      boundChatId: String(conversation?.chatId ?? ''),
      boundConversationTitle: String(conversation?.conversationTitle ?? ''),
      remoteLan: true,
      currentChatBinding: this.computeRemoteChatBinding(remoteCid, presence),
      ...(presence.known
        ? {
            currentStCharacterName: presence.characterName,
            currentStChatId: presence.chatId,
          }
        : {}),
      layerCount: Number(layerMetrics.layerCount ?? 0),
      forceFullNextTurn: layerMetrics.forceFullNextTurn === true,
      ...(staleBindingNotice ? { staleBindingNotice } : {}),
      activeTurnState: this.getActiveTurnState(),
      bridgeModel: BRIDGE_MODEL,
    };
  }

  /**
   * 处理 UI 阶段追踪（`POST /ui/trace`，Step 11.6）。
   *
   * 路由层传入**未脱敏**的原始 body（仅用于内存匹配），日志仍使用脱敏副本。
   * 关键职责：
   * - `calling_generate.chatLengthBefore`：在 SillyTavern 真正发出
   *   `/v1/chat/completions` 之前，把浏览器真实 `context.chat.length` 写入
   *   活跃回合，成为本轮 `stChatLengthBefore` 的权威来源；
   * - `turn_completed_chat_length.chatLengthAfter`：回合完成后回填顶层的
   *   `stChatLengthAfter`（兼容数据库插件 1-to-N 楼层）。
   */
  handleUiTrace(body: Record<string, any>): void {
    const stage = String(body.stage ?? '').trim();
    if (!stage) return;
    const detail =
      body.detail && typeof body.detail === 'object' && !Array.isArray(body.detail)
        ? (body.detail as Record<string, any>)
        : {};
    const clientId = String(body.clientId ?? '').trim();
    const turnToken = String(body.turnToken ?? '').trim();
    const client = this.findClientById(clientId);

    if (stage === 'calling_generate') {
      const raw = Number(detail.chatLengthBefore);
      if (!Number.isFinite(raw) || raw < 0) return;
      const chatLength = Math.trunc(raw);
      if (client) client.chatLength = chatLength;

      const turn = this.activeTurn;
      if (!turn) return;
      const tokenMatches =
        !turnToken ||
        turnToken === turn.turnToken ||
        shortId(turnToken) === shortId(turn.turnToken);
      const clientMatches =
        !client ||
        !turn.leaderClientId ||
        client.clientId === turn.leaderClientId;
      if (!tokenMatches || !clientMatches) return;

      turn.stChatLengthBefore = chatLength;
      // Step 16：预设快照只保存在内存，日志仅追加极简摘要
      // `preset=<name>(<n>)`，绝不打印任何条目清单 / 内容哈希。
      const presetSnapshot = normalizePresetSnapshot(detail.presetSnapshot);
      if (presetSnapshot) turn.presetSnapshot = presetSnapshot;
      const presetLog = presetSnapshot
        ? ` preset=${presetSnapshot.presetName || 'unnamed'}(${presetSnapshot.entries.length})`
        : '';
      bridgeLog(
        `trace calling_generate conversationId=${shortId(turn.conversationId)} turnToken=${shortId(turn.turnToken)} chatLengthBefore=${chatLength}${presetLog}`,
      );
      return;
    }

    if (stage === 'turn_completed_chat_length') {
      const raw = Number(detail.chatLengthAfter);
      if (!Number.isFinite(raw) || raw < 0) return;
      const chatLength = Math.trunc(raw);
      const conversationId =
        String(detail.conversationId ?? '').trim() ||
        client?.conversationId ||
        this.activeTurn?.conversationId ||
        '';
      if (!conversationId) return;

      const conversation = this.conversationStateFor(conversationId);
      const layers = conversation?.turnLayers;
      const topLayer = layers && layers.length > 0 ? layers[layers.length - 1] : null;
      if (!conversation || !topLayer) return;

      // 实际完成长度必须不小于本层开始游标；同时绝不把已记录的真实游标
      // 反向缩小（可能已有更新层的追踪或更完整的实际长度）。
      topLayer.stChatLengthAfter = Math.max(
        topLayer.stChatLengthAfter,
        topLayer.stChatLengthBefore,
        chatLength,
      );
      conversation.updatedAt = nowIso();
      this.saveState();
      bridgeLog(
        `trace turn_completed_chat_length conversationId=${shortId(conversationId)} layer=${topLayer.turnNumber} stChatLengthBefore=${topLayer.stChatLengthBefore} stChatLengthAfter=${topLayer.stChatLengthAfter}`,
      );
      // 阶段 ②：旧客户端仍只上报 `turn_completed_chat_length`，这是「正文已
      // 落库」的等效确认，必须同样清除回复暂存（双保险，幂等）。
      if (this.recoveryEnabled && this.state.pendingWritebacks?.[conversationId]) {
        this.clearPendingWriteback(conversationId, 'trace_ack');
        this.notifyWritebackAckWaiters(conversationId);
      }
      // Step 15：把真实楼层变化回填到该会话最近一条调试记录。
      try {
        const latest = this.debugTelemetry
          .getTurns(conversationId)
          .find((record) => record.conversationId === conversationId);
        if (latest) {
          this.debugTelemetry.updateTurn(latest.id, {
            stChatLengthAfter: topLayer.stChatLengthAfter,
          });
        }
      } catch {
        // 遥测异常绝不影响追踪主链路。
      }
    }
  }

  /**
   * UI 开关（`POST /ui/toggle`）。
   *
   * 严格按 `conversationId` 生效：
   * - 有 cid：只切换该会话，绝不写 `pendingNewConversationEnabled`；
   * - 空 cid + enabled=true：说明当前空白标签页尚未获得会话 ID，绝不创建
   *   全局通配开关，返回 `requiresInit` 让 UI 提示用户在 Antigravity 输入 `!init`；
   * - 空 cid + enabled=false：全局关闭所有会话（一键止血）。
   */
  handleToggle(
    body: Record<string, any>,
    options: { remoteLan?: boolean } = {},
  ): Record<string, unknown> {
    const enabled = body.enabled === true;
    const requestedConversationId = String(body.conversationId ?? '').trim();
    const rawConversationId =
      requestedConversationId ||
      (enabled ? this.activeAgyConversationId : '');
    const clientId = String(body.clientId ?? '').trim();
    const requester = this.findClientById(clientId);
    const isRemoteLan =
      options?.remoteLan === true || requester?.remoteLan === true;

    // ---- P0 防误绑护栏：内置 Aux Pane 的空白 `+` 页绝不许回退绑定 ----
    // 现场事故：用户在空白 `+` 页点「开启桥接」，请求不带 conversationId，
    // 旧实现会回退到全局 `activeAgyConversationId`，直接把别的普通开发
    // 对话误绑成酒馆会话。只要本次请求来自「已登记 + 非宿主绑定 + 非独立
    // 窗口」的内置面板，或请求显式声明自己是空白页，就必须直接拒绝；
    // 独立窗口（`standalone: true`）与不传 `clientId` 的旧调用方契约保持不变。
    const registeredBlankAuxPane =
      requester !== null &&
      requester.hostBound === false &&
      requester.standaloneWindow !== true;
    const declaredBlankAuxPane = isBlankAuxPaneRequest(body);
    if (
      enabled &&
      !requestedConversationId &&
      !isRemoteLan &&
      (registeredBlankAuxPane || declaredBlankAuxPane)
    ) {
      this.state.pendingNewConversationEnabled = false;
      this.saveState();
      bridgeLog(
        'toggle rejected reason=blank_aux_pane clientId=' +
          shortId(clientId) +
          ' hostBound=' +
          String(requester?.hostBound === true) +
          ' standalone=' +
          String(requester?.standaloneWindow === true) +
          ' declared=' +
          String(declaredBlankAuxPane) +
          ' active=' +
          shortId(this.activeAgyConversationId),
      );
      this.recordDebugEvent({
        level: 'warn',
        category: 'binding',
        event: 'blank_aux_pane_toggle_rejected',
        conversationId: '',
        summary:
          '内置空白 + 页请求开启桥接，已拒绝回退绑定当前活跃 AGY 会话',
        details: {
          clientId: shortId(clientId),
          declared: declaredBlankAuxPane,
          active: shortId(this.activeAgyConversationId),
        },
      });
      return {
        ok: false,
        enabled: false,
        requiresInit: true,
        error: 'blank_aux_pane',
        message:
          '当前是空白 + 页（尚未选中对话），为避免误绑其他会话，已取消开启。请在 Antigravity 输入框发送 !init（或 !on）完成初始化后再开启桥接。',
      };
    }

    const conversationId = rawConversationId;

    // ---- 局域网远程视角：只操作「该手机当前打开聊天所绑定的会话」 ----
    // 绝不回落到 PC 的 `activeAgyConversationId`，从根上杜绝「手机一点开启
    // 就把 PC 当前开发对话错绑过去」这一现场事故。
    if (isRemoteLan) {
      return this.handleRemoteLanToggle(body, { requester, clientId, enabled });
    }

    if (!enabled) {
      if (!conversationId) {
        this.setConversationEnabled('', false);
        this.abortTurn('用户关闭了 Antigravity Tavern Bridge', true);
      } else {
        this.setConversationEnabled(conversationId, false);
        if (this.activeTurn?.conversationId === conversationId) {
          this.abortTurn('用户关闭了当前会话的 Antigravity Tavern Bridge', true);
        }
      }
      return { ok: true, enabled: false };
    }

    if (!conversationId) {
      // 空白草稿页：绝不设置全局待认领标志。
      this.state.pendingNewConversationEnabled = false;
      this.saveState();
      bridgeLog('toggle rejected reason=empty_conversation_id requiresInit=true');
      return {
        ok: true,
        enabled: false,
        requiresInit: true,
        message:
          '当前新会话尚未初始化 ID，请在 Antigravity 输入框发送 !init（或 !on）开启当前会话桥接',
      };
    }

    // ---- 准实时清理：绑定前先做 <0.1ms 的本地会话存在性校验 ----
    // 目标 AGY 会话若已被彻底删除（conversations/<cid>.pb 与 brain/<cid> 均
    // 不存在），绝不允许把它重新开启成「死绑定」，而是立刻清理并如实告知。
    if (this.checkAgyConversationExistence(conversationId) === 'missing') {
      let pruned = 0;
      try {
        pruned = this.pruneStaleAgyConversations('toggle');
      } catch (error) {
        bridgeLog(
          'toggle stale prune failed conversationId=' +
            shortId(conversationId) +
            ' error=' +
            previewText(
              error instanceof Error ? error.message : String(error),
            ),
        );
      }
      this.broadcastStatus(this.activeAgyConversationId);
      bridgeLog(
        'toggle rejected reason=conversation_deleted conversationId=' +
          shortId(conversationId) +
          ' pruned=' +
          pruned,
      );
      this.recordDebugEvent({
        level: 'warn',
        category: 'binding',
        event: 'toggle_rejected_conversation_deleted',
        conversationId,
        summary: '开启桥接时检测到目标 AGY 会话已不存在，已自动清理失效绑定',
        details: { pruned, clientId: shortId(clientId) },
      });
      return {
        ok: false,
        enabled: false,
        error: 'conversation_deleted',
        message: '目标 AGY 会话已不存在，已自动清理失效绑定。',
      };
    }

    // 请求方面板如果尚未绑定，先按本次显式请求绑定，确保后续主节点路由精确。
    if (requester) this.bindClientToConversation(requester, conversationId);

    // Step 13B：用户手动开启 = 显式重绑（右键当前酒馆聊天优先于旧绑定）。
    const explicit = this.enableConversationExplicit(conversationId, {
      requestedName: body.characterName,
      requestedChatId: body.chatId,
      requestedAvatar: body.avatar,
      source: body.forceRebind === true ? 'ui_force_rebind' : 'ui_toggle',
    });
    return {
      ok: true,
      enabled: true,
      conversationId,
      activeConversationId: conversationId,
      pausedByMismatch: false,
      rebound: explicit.rebound,
      boundCharacterName: explicit.boundCharacterName,
      boundChatId: explicit.boundChatId,
    };
  }

  /**
   * 局域网远程客户端的开关实现（只作用于「自己聊天绑定的会话」）。
   *
   * - 关闭：仅当反查到该聊天确实有绑定会话时才关闭它；无绑定直接
   *   `{ ok: true, enabled: false }`，绝不关全局、也绝不关 PC 会话；
   * - 开启：反查到绑定会话即恢复该历史会话；反查不到**绝不**回落 PC 的
   *   `activeAgyConversationId`，而是温和返回 `requiresInit`，引导用户
   *   先在目标 AGY 对话里发送 `!init` / `!on` 完成绑定。
   */
  private handleRemoteLanToggle(
    body: Record<string, any>,
    context: {
      requester: SseClient | null;
      clientId: string;
      enabled: boolean;
    },
  ): Record<string, unknown> {
    const requester = context.requester;
    if (requester) requester.remoteLan = true;
    const bodyName = String(body.characterName ?? '').trim();
    const bodyChatId = String(body.chatId ?? '').trim();
    const reportedName =
      bodyName || String(requester?.characterName ?? '').trim();
    const reportedChatId =
      bodyChatId || String(requester?.chatId ?? '').trim();
    const remoteCid = this.resolveBoundConversationForChat(
      reportedName,
      reportedChatId,
    );

    if (context.enabled !== true) {
      if (!remoteCid) {
        bridgeLog(
          'remote lan toggle OFF ignored reason=no_bound_chat clientId=' +
            shortId(context.clientId),
        );
        return { ok: true, enabled: false, remoteLan: true };
      }
      this.setConversationEnabled(remoteCid, false);
      if (this.activeTurn?.conversationId === remoteCid) {
        this.abortTurn('用户关闭了当前会话的 Antigravity Tavern Bridge', true);
      }
      if (requester) this.bindClientToConversation(requester, remoteCid);
      bridgeLog(
        'remote lan toggle OFF conversationId=' +
          shortId(remoteCid) +
          ' clientId=' +
          shortId(context.clientId),
      );
      return {
        ok: true,
        enabled: false,
        conversationId: remoteCid,
        activeConversationId: remoteCid,
        remoteLan: true,
      };
    }

    if (!remoteCid) {
      // 绝不回落 PC 的 activeAgyConversationId：宁可什么都不做，也绝不误绑。
      bridgeLog(
        'remote lan toggle ON rejected reason=requires_init clientId=' +
          shortId(context.clientId) +
          ' chat=' +
          formatChatKeyParts(reportedName, reportedChatId),
      );
      return {
        ok: true,
        enabled: false,
        requiresInit: true,
        remoteLan: true,
        message:
          '局域网模式下请先在目标 AGY 对话发送 !init 或 !on 完成绑定，避免误绑 PC 当前对话。',
      };
    }

    if (requester) this.bindClientToConversation(requester, remoteCid);
    const restored = this.enableConversationExplicit(remoteCid, {
      // 远程侧不带身份时绝不用 PC 桌面的观测去改写绑定，只恢复历史会话。
      requestedName: reportedName,
      requestedChatId: reportedChatId,
      requestedAvatar: body.avatar,
      source: body.forceRebind === true ? 'ui_force_rebind' : 'ui_toggle',
    });
    bridgeLog(
      'remote lan toggle ON conversationId=' +
        shortId(remoteCid) +
        ' clientId=' +
        shortId(context.clientId) +
        ' rebound=' +
        String(restored.rebound),
    );
    return {
      ok: true,
      enabled: true,
      conversationId: remoteCid,
      activeConversationId: remoteCid,
      pausedByMismatch: false,
      rebound: restored.rebound,
      boundCharacterName: restored.boundCharacterName,
      boundChatId: restored.boundChatId,
      remoteLan: true,
    };
  }

  /**
   * 用户手动开启会话（UI 开关 / `!on`）的显式重绑入口（Step 13B）。
   *
   * - 酒馆有打开聊天：绑定；旧绑定不同则完整重置层栈并强制下一轮 full；
   * - 酒馆明确停留在欢迎页：清空绑定，允许下一个聊天自动首次绑定；
   * - 无在线 UI（无法观测）：保留既有绑定，仅开启开关。
   */
  private enableConversationExplicit(
    conversationId: string,
    options: {
      requestedName?: unknown;
      requestedChatId?: unknown;
      requestedAvatar?: unknown;
      bindClients?: boolean;
      source?: string;
    } = {},
  ): {
    rebound: boolean;
    boundCharacterName?: string;
    boundChatId?: string;
  } {
    const cid = String(conversationId ?? '').trim();
    if (!cid) {
      return { rebound: false };
    }

    const conversation = this.ensureConversationState(cid);
    const previousKey = boundChatKeyOf(conversation);
    const presence = this.currentStPresence();
    const requestedName = String(options.requestedName ?? '').trim();
    const requestedChatId = String(options.requestedChatId ?? '').trim();
    const hasRequestedIdentity = !!requestedName && !!requestedChatId;
    // 酒馆当前打开的聊天只属于「当前活跃会话」。若本次显式开启的是后台的
    // 其它会话且请求体没有明确身份，绝不能把当前聊天绑定过去（否则会与
    // 活跃会话抢同一个聊天）；这类调用只保留其原有绑定，等待它自己成为
    // 活跃会话后再按真实观测首绑。
    const activeId = String(this.activeAgyConversationId ?? '').trim();
    const observedForThis =
      hasRequestedIdentity || !activeId || activeId === cid;
    const nextName = hasRequestedIdentity
      ? requestedName
      : observedForThis
        ? presence.characterName
        : '';
    const nextChatId = hasRequestedIdentity
      ? requestedChatId
      : observedForThis
        ? presence.chatId
        : '';
    const nextKey =
      nextName && nextChatId ? buildChatKey(nextName, nextChatId) : '';
    const requestedAvatar = String(options.requestedAvatar ?? '').trim();

    let rebound = false;
    // Step 15-Fix10：用户显式开启 / 重绑 = 明确授权，目标聊天若已被其它
    // AGY 会话持有，必须原子解绑原持有者，保证 1:1 唯一绑定。
    const formerHolderIds: string[] = [];
    if (nextKey) {
      formerHolderIds.push(
        ...this.reassignChatBindingOwnership(
          nextKey,
          cid,
          options.source ?? 'manual',
        ),
      );
      if (nextKey !== previousKey) {
        if (previousKey) conversation.avatar = undefined;
        const bound = this.applyChatBinding(
          conversation,
          nextName,
          nextChatId,
          requestedAvatar,
          { explicit: true },
        );
        if (bound && previousKey) {
          // 显式重绑：旧酒馆聊天的层栈 / 哈希 / 回退锚点全部作废。
          conversation.turnLayers = [];
          conversation.injectedSystemHashes = [];
          conversation.totalTurns = 0;
          conversation.turnsSinceRefresh = 0;
          conversation.lastFullInjectTurn = 0;
          conversation.pendingRollbackChatLength = undefined;
          conversation.forceFullNextTurn = true;
        }
        if (bound) {
          rebound = true;
          bridgeLog(
            `toggle explicit bind conversationId=${shortId(cid)} from=${formatChatKeyLog(previousKey)} to=${formatChatKeyLog(nextKey)} source=${options.source ?? 'manual'} reassigned=${formerHolderIds.length}`,
          );
          // 首次绑定 / 显式重绑到另一张角色卡：把官方对话名改成角色卡名（只做一次）。
          this.maybeAutoRenameConversation(cid, conversation);
        }
      }
    } else if (presence.known && !presence.chatKey && previousKey) {
      // 酒馆明确停留在欢迎页：清空绑定，允许用户进入下一个对话自动首次绑定。
      this.clearChatBinding(conversation);
      conversation.turnLayers = [];
      conversation.injectedSystemHashes = [];
      conversation.totalTurns = 0;
      conversation.turnsSinceRefresh = 0;
      conversation.lastFullInjectTurn = 0;
      conversation.pendingRollbackChatLength = undefined;
      conversation.forceFullNextTurn = true;
      rebound = true;
      bridgeLog(
        `toggle clear binding conversationId=${shortId(cid)} reason=welcome_page source=${options.source ?? 'manual'}`,
      );
    }

    conversation.enabled = true;
    conversation.pausedByMismatch = false;
    // 显式开启 / 重绑后旧失效提示必须失效（含欢迎页清空绑定场景）。
    this.clearStaleNotice(conversation, 'explicit_enable');
    conversation.updatedAt = nowIso();
    this.clearLeftSwitching();
    this.activeAgyConversationId = cid;
    this.leftDeparted = false;
    this.state.pendingNewConversationEnabled = false;
    if (options.bindClients === true) {
      this.bindConversationClients(cid);
    }
    syncBridgeStateEnabled(this.state);
    this.saveState();
    // 先通知被原子解绑的原持有者，再广播当前会话的最终绑定状态。
    for (const formerHolderId of formerHolderIds) {
      this.emitBindingStatus(formerHolderId);
    }
    this.broadcastStatus(
      cid,
      options.bindClients === true ? cid : undefined,
    );
    // Step 15：绑定变更事件（只记录键位摘要与来源，绝不记录正文）。
    this.recordDebugEvent({
      level: 'info',
      category: 'binding',
      event: rebound ? 'binding_changed' : 'conversation_enabled',
      conversationId: cid,
      summary: rebound
        ? '已更新酒馆聊天绑定，桥接开启'
        : '已开启当前会话的酒馆桥接',
      details: {
        source: String(options.source ?? 'manual'),
        rebound,
        bound: boundChatKeyLog(conversation),
        ...(previousKey ? { previous: formatChatKeyLog(previousKey) } : {}),
      },
    });

    return {
      rebound,
      boundCharacterName:
        String(conversation.characterName ?? '').trim() || undefined,
      boundChatId: String(conversation.chatId ?? '').trim() || undefined,
    };
  }

  /**
   * 酒馆界面「🔄 重同步」（`POST /ui/sync`）。
   *
   * 与 `!sync` 完全同语义：标记下一轮强制 full，清空哈希，
   * **完整保留** 全部 `turnLayers` 回退游标（不占 Antigravity 楼层、不消耗模型）。
   */
  handleUiSync(payload: UiSyncPayload): UiSyncResponse {
    const conversationId = String(payload?.conversationId ?? '').trim();
    const clientId = String(payload?.clientId ?? '').trim();

    if (!conversationId) {
      bridgeLog(
        `ui sync rejected reason=empty_conversation_id clientId=${shortId(clientId)}`,
      );
      return {
        ok: false,
        error: 'empty_conversation_id',
        message:
          '当前面板尚未绑定 Antigravity 会话，请先在 1 楼发送 !init。',
      };
    }

    if (!isConversationBridgeEnabled(this.state, conversationId)) {
      bridgeLog(
        `ui sync rejected reason=conversation_not_enabled conversationId=${shortId(conversationId)} clientId=${shortId(clientId)}`,
      );
      return {
        ok: false,
        error: 'conversation_not_enabled',
        message:
          '当前会话尚未开启桥接，请先发送 !init 或开启开关。',
      };
    }

    const conversation = this.ensureConversationState(conversationId);
    const marked = markConversationForceSync(conversation);
    if (marked) {
      this.state.conversations = this.state.conversations ?? {};
      this.state.conversations[conversationId] = {
        ...conversation,
        ...marked,
      };
    }
    this.state.pendingNewConversationEnabled = false;
    this.saveState();
    this.broadcastStatus(conversationId);

    const layerCount =
      this.conversationLayerMetrics(conversationId).layerCount ?? 0;
    bridgeLog(
      `ui sync marked conversationId=${shortId(conversationId)} layers=${layerCount}`,
    );
    // Step 15：面板「🔄 重同步」触发的下一轮同样按 sync 来源记录。
    this.markTriggerSourceHint(conversationId, 'sync');

    return {
      ok: true,
      conversationId,
      layerCount,
      forceFullNextTurn: true,
      message: '已标记下轮全量重同步（保留全部回退锚点），下一条消息生效。',
    };
  }

  handleTurnError(body: Record<string, any>): Record<string, unknown> {
    const turn = this.activeTurn;
    const turnToken = String(body.turnToken ?? '').trim();
    const clientId = String(body.clientId ?? '').trim();
    const message = String(body.message ?? 'SillyTavern 处理本轮请求失败。');

    const ignored = (reason: string): Record<string, unknown> => {
      bridgeLog(
        `turn-error received ignored=true reason=${reason} turnToken=${shortId(turnToken)} message=${previewText(message)}`,
      );
      return { ok: true, ignored: true, reason };
    };

    if (!turn) return ignored('no_active_turn');
    if (turnToken && turnToken !== turn.turnToken) return ignored('stale_turn_token');
    if (clientId && turn.leaderClientId && clientId !== turn.leaderClientId) {
      return ignored('non_leader_client');
    }

    /**
     * 缺陷 2 根治：`/prepare` 已解析、回合已进入等待模型回复阶段时，
     * 旧 `iframe` 卸载让位引发的浏览器中止（Chrome 先抛
     * `AbortError: signal is aborted without reason`）绝不能再误杀回合。
     *
     * 判定口径严格对齐真实字段：`pendingCompletion` 非空（SSE 响应体已挂到
     * 槽位上）且 `resolvePrepare` 已置空（不再等待 ST 拼装提示词）。此时模型
     * 正在生成，随后 Stop Hook 的 `/complete` 必须仍能命中并写回酒馆。
     * 召回阶段（`resolvePrepare` 仍挂着）一律维持既有处理与中止逻辑不变。
     */
    const prepareResolved = !turn.resolvePrepare && !!turn.pendingCompletion;
    if (prepareResolved && isBrowserAbortTurnError(body, message)) {
      return ignored('abort_after_prepare_resolved');
    }

    bridgeLog(
      `turn-error received ignored=false reason=abort turnToken=${shortId(turnToken || turn.turnToken)} message=${previewText(message)}`,
    );
    // Step 15：酒馆侧生成错误先落一条 error 回合记录，再走统一中止。
    this.settleTurnDebug(turn, 'error', {
      errorReason: 'st_generation_error',
      stChatLengthAfter: this.latestLayerChatLengthAfter(turn.conversationId),
    });
    this.abortTurn(message, true);
    return { ok: true, message };
  }

  /**
   * 按会话设置桥接开关（唯一写入口）。
   *
   * - `enabled=true` 必须携带非空 conversationId；空 cid 绝不创建通配开关；
   * - `enabled=false` + 非空 cid：只关闭该会话；
   * - `enabled=false` + 空 cid：全局关闭所有会话（一键止血）；
   * - `bindClients=true`：用于 `!init` / `!on`，把未绑定或当前可见面板重绑到该会话；
   * - `pendingNewConversationEnabled` 永远写 false。
   */
  private setConversationEnabled(
    conversationId: string,
    enabled: boolean,
    options?: { globalOnDisable?: boolean; bindClients?: boolean },
  ): void {
    const cid = String(conversationId ?? '').trim();

    if (!enabled) {
      if (cid && options?.globalOnDisable !== true) {
        const conversation = this.ensureConversationState(cid);
        const wasPaused = conversation.pausedByMismatch === true;
        conversation.updatedAt = nowIso();
        if (conversation.enabled === false && !wasPaused) {
          this.state.pendingNewConversationEnabled = false;
          return;
        }
        conversation.enabled = false;
        // 用户主动关闭必须清除自动暂停标记：之后无论两边怎么切换都绝不自动恢复。
        conversation.pausedByMismatch = false;
        syncBridgeStateEnabled(this.state);
        this.saveState();
        this.broadcastStatus(cid);
        bridgeLog(`toggle conversation OFF conversationId=${shortId(cid)}`);
        this.recordDebugEvent({
          level: 'info',
          category: 'binding',
          event: 'conversation_disabled',
          conversationId: cid,
          summary: '已关闭当前会话的酒馆桥接',
          details: { wasPaused, source: 'toggle' },
        });
        return;
      }

      const anyEnabled = Object.values(this.state.conversations ?? {}).some(
        (item) => item?.enabled === true,
      );
      const anyPaused = Object.values(this.state.conversations ?? {}).some(
        (item) => item?.pausedByMismatch === true,
      );
      const changed =
        this.state.enabled ||
        this.state.pendingNewConversationEnabled === true ||
        anyEnabled ||
        anyPaused;
      this.state.pendingNewConversationEnabled = false;
      for (const conversation of Object.values(this.state.conversations ?? {})) {
        if (conversation && typeof conversation === 'object') {
          conversation.enabled = false;
          conversation.pausedByMismatch = false;
        }
      }
      syncBridgeStateEnabled(this.state);
      if (changed) {
        this.saveState();
        this.broadcastStatus('');
        bridgeLog('toggle global OFF: all conversations disabled');
        this.recordDebugEvent({
          level: 'info',
          category: 'binding',
          event: 'all_conversations_disabled',
          summary: '已全局关闭所有会话的酒馆桥接',
          details: { source: 'toggle' },
        });
      }
      return;
    }

    if (!cid) {
      // 绝不猜测/认领未知会话：只清理任何残留 pending 标志。
      this.state.pendingNewConversationEnabled = false;
      syncBridgeStateEnabled(this.state);
      this.saveState();
      bridgeLog('toggle conversation ON ignored reason=empty_conversation_id');
      return;
    }

    const conversation = this.ensureConversationState(cid);
    conversation.enabled = true;
    conversation.pausedByMismatch = false;
    conversation.updatedAt = nowIso();
    this.state.pendingNewConversationEnabled = false;
    if (options?.bindClients === true) {
      this.bindConversationClients(cid);
    }
    syncBridgeStateEnabled(this.state);
    this.saveState();
    this.broadcastStatus(
      cid,
      options?.bindClients === true ? cid : undefined,
    );
    bridgeLog(
      `toggle conversation ON conversationId=${shortId(cid)} bindClients=${options?.bindClients === true}`,
    );
    this.recordDebugEvent({
      level: 'info',
      category: 'binding',
      event: 'conversation_enabled',
      conversationId: cid,
      summary: '已通过酒馆开关开启当前会话的酒馆桥接',
      details: {
        source: 'toggle',
        bindClients: options?.bindClients === true,
      },
    });
  }

  /**
   * 计算当前会话可下发给酒馆状态条的层栈指标。
   *
   * 无会话状态时返回空对象；顶层无层时省略 `lastMode`。
   */
  private conversationLayerMetrics(
    conversationId: string,
  ): Pick<
    StatusUpdatePayload,
    'layerCount' | 'lastMode' | 'forceFullNextTurn' | 'waterlineThreshold'
  > {
    const conversation = this.conversationStateFor(conversationId);
    if (!conversation) return {};

    const layers = Array.isArray(conversation.turnLayers)
      ? conversation.turnLayers
      : [];
    const totalTurns = Number(conversation.totalTurns);
    const layerCount =
      layers.length > 0
        ? layers.length
        : Number.isFinite(totalTurns) && totalTurns > 0
          ? Math.trunc(totalTurns)
          : 0;
    const topLayer = layers.length > 0 ? layers[layers.length - 1] : null;

    return {
      layerCount,
      ...(topLayer ? { lastMode: topLayer.mode } : {}),
      forceFullNextTurn: conversation.forceFullNextTurn === true,
      waterlineThreshold: LAYER_WATERLINE_THRESHOLD,
    };
  }

  /**
   * 构造完整的会话状态载荷（Step 13B）。
   *
   * 同时用于 `/status`、SSE `STATUS_UPDATE` 与 `/active-conversation` 响应，
   * 保证 `activeConversationId` / 绑定身份 / 自动暂停字段永远不会因入口不同
   * 而缺失。
   */
  /* ------------------------------------------------------------------ *
   * 引擎模式切换广播（Safe Mode 唯一公开钩子）
   * ------------------------------------------------------------------ */

  /**
   * 向 Safe Mode SSE 客户端广播 `ENGINE_MODE_CHANGED`。
   *
   * 这是 Safe Mode 为热切换保留的**唯一**公开钩子：除本方法外，协调器不含
   * 任何 ACP 引擎 / 模式状态（`enabled` / `pausedByMismatch` / `leader-standby`
   * 状态机 100% 保持原貌）。事件同时写入断线补发环形缓冲。
   *
   * @param nextMode 切换后的目标模式（`'safe'` / `'acp'`）。
   * @param previousMode 切换前的原模式。
   */
  broadcastEngineModeChanged(
    nextMode: BridgeEngineMode,
    previousMode: BridgeEngineMode,
  ): void {
    this.broadcast('ENGINE_MODE_CHANGED', {
      engineMode: nextMode,
      previousMode,
    });
  }

  /**
   * 安全模式状态载荷构造器（`STATUS_UPDATE` 的唯一基座实现）。
   */
  buildStatusPayload(
    conversationId = '',
    boundConversationId?: string,
    overrides: Partial<StatusUpdatePayload> = {},
    options: { preserveConversation?: boolean } = {},
  ): StatusUpdatePayload {
    return this.buildBaseStatusPayload(
      conversationId,
      boundConversationId,
      overrides,
      options,
    );
  }

  /** 载荷基座本体（绝不回调任何可被 override 的公开方法）。 */
  protected buildBaseStatusPayload(
    conversationId = '',
    boundConversationId?: string,
    overrides: Partial<StatusUpdatePayload> = {},
    options: { preserveConversation?: boolean } = {},
  ): StatusUpdatePayload {
    const cid = String(conversationId ?? '').trim();
    // 显式 overrides（如离开态传空串）优先，反向归属必须与下发的
    // `activeConversationId` 严格一致，避免同一载荷内自相矛盾。
    const activeId =
      typeof overrides.activeConversationId === 'string'
        ? overrides.activeConversationId.trim()
        : this.activeAgyConversationId;
    // Step 13D-Fix2：已明确离开（leaving / 空态导航）后，即使调用方仍带着
    // 旧 conversationId，也一律下发干净未绑定状态，绝不复活旧会话。
    // 例外：后台完成回合广播时显式指定 `preserveConversation: true`，
    // 保留该后台会话自身的状态与绑定，不被其它窗口的 leaving 抹掉。
    // 该意图既可能来自入参 `options`，也可能来自 `broadcastStatus` 为子类
    // override 丢参而暂存的单拍标记（见 `preserveConversationOnNextBuild`）。
    const preserveConversation =
      options.preserveConversation === true ||
      this.preserveConversationOnNextBuild === true;
    // 调用方明确给出了会话 ID 时，`leftDeparted` 只描述「全局导航已离开」，
    // 与该会话自身在后台的启用 / 绑定 / 层数状态无关，绝不允许据此清空它
    //（用户切走再切回原对话时，原对话的绑定与 enabled 必须毫发无损）。
    // 空 cid（无 preserveConversation / 独立窗口 leaving）严格保持既有压制行为。
    const preserveSession = preserveConversation && cid !== '';
    const suppressSession =
      !preserveSession && activeId === '' && this.leftDeparted;
    const conversation =
      cid && !suppressSession ? this.conversationStateFor(cid) : undefined;
    const presence = this.currentStPresence();
    const pausedByMismatch =
      !suppressSession && cid !== ''
        ? conversation?.pausedByMismatch === true
        : false;
    const layerMetrics =
      cid && !suppressSession ? this.conversationLayerMetrics(cid) : {};
    // Step 14-Fix9 / Step 15-Fix10：失效绑定提示只允许本会话自身携带；
    // 空 cid（leaving / 未选中）绝不扫描全表，避免把别的会话的 chat_missing
    // 通过聚合载荷广播出去。全局提示（AGY 会话被删除）只作为兜底。
    const staleBindingNotice =
      conversation?.staleBindingNotice ??
      this.currentGlobalStaleNotice() ??
      (suppressSession ? undefined : this.pendingStaleNoticeForStatus(cid));
    // 卡片暂存回显：让酒馆底栏捕获条能随状态广播立刻恢复 / 熄灭。
    // 只回显 `kind` / `source` / `text` / `capturedAt`，绝不触碰任何补充文本；
    // 离开压制态或未绑定会话一律不下发。
    let pendingCardAction: PendingCardAction | undefined;
    if (!suppressSession && cid) {
      try {
        pendingCardAction =
          this.getPendingCardAction(cid, {
            characterName: String(conversation?.characterName ?? ''),
            chatId: String(conversation?.chatId ?? ''),
          }) ?? undefined;
      } catch {
        pendingCardAction = undefined;
      }
    }
    return {
      enabled: suppressSession
        ? false
        : isConversationBridgeEnabled(this.state, cid),
      conversationEnabled: suppressSession
        ? false
        : isConversationBridgeEnabled(this.state, cid),
      conversationId: cid || undefined,
      // Step 14-Fix9：显式声明本份快照实际归属的 AGY 会话 ID，
      // 前端据此严格过滤，绝不让其它会话的暂停态 / 绑定身份串台。
      payloadConversationId: suppressSession ? '' : cid,
      ...(boundConversationId ? { boundConversationId } : {}),
      topLevelEnabled: this.state.enabled,
      uiOnline: this.isUiOnline(),
      activeTurnState: this.getActiveTurnState(),
      activeConversationId: activeId,
      switchingLeft: this.isLeftSwitching(),
      // Step 13D：无论会话已开启 / 自动暂停 / 用户关闭，只要存有持久化绑定
      // 记录就如实下发；从未绑定过则稳定下发空串（UI 据此显示「待选择聊天」）。
      boundCharacterName: String(conversation?.characterName ?? ''),
      boundChatId: String(conversation?.chatId ?? ''),
      boundConversationTitle: String(conversation?.conversationTitle ?? ''),
      // 反向归属始终按本份载荷实际归属的会话与酒馆真实观测计算：
      // 离开压制态 → 空串；明确传入 cid → 按该 cid（绝不对本会话自己报 bound_other）；
      // 否则按 activeId。后台完成回合（preserveConversation）同样按该 cid。
      currentChatBinding: this.computeCurrentChatBinding(
        suppressSession ? '' : cid || activeId,
        presence,
      ),
      pausedByMismatch,
      mismatchReason: pausedByMismatch
        ? this.mismatchReasonFor(presence, conversation)
        : '',
      ...(presence.known
        ? {
            currentStCharacterName: presence.characterName,
            currentStChatId: presence.chatId,
          }
        : {}),
      ...layerMetrics,
      // Step 13D-Fix2：无论有无会话状态，层指标永远显式下发，
      // 未绑定 / 已离开时稳定为 0 / false，绝不让前端沿用上一会话缓存。
      layerCount: Number(layerMetrics.layerCount ?? 0),
      ...(layerMetrics.lastMode ? { lastMode: layerMetrics.lastMode } : {}),
      forceFullNextTurn: layerMetrics.forceFullNextTurn === true,
      waterlineThreshold:
        layerMetrics.waterlineThreshold ?? LAYER_WATERLINE_THRESHOLD,
      ...(staleBindingNotice ? { staleBindingNotice } : {}),
      ...(pendingCardAction
        ? {
            pendingCardAction: {
              kind: pendingCardAction.kind,
              source: pendingCardAction.source,
              text: pendingCardAction.text,
              capturedAt: pendingCardAction.capturedAt,
            },
          }
        : {}),
      pendingBind: this.getActivePendingBind(),
      // 新建会话模型选择（全路线）：全局默认模型 + 当前形态是否支持建档。
      // 两者永远显式下发，绝不让前端沿用上一会话缓存。
      selectedModel: this.selectedModel,
      canCreateConversation: this.hasCreateConversationCapability(),
      ...overrides,
    };
  }

  /* ------------------------------------------------------------------ *
   * Step 2.2：通用 pendingBind 预约开档（Arm Next Session）
   * ------------------------------------------------------------------ */

  /** 读取当前有效的预约开档槽位；已过期则自动清理并返回 null。 */
  getActivePendingBind(): PendingBindSlot | null {
    const slot = this.pendingBind;
    if (!slot) return null;
    if (Date.now() >= slot.expiresAt) {
      this.pendingBind = null;
      return null;
    }
    return { ...slot };
  }

  /**
   * 预约下一个新 Antigravity 会话自动绑定到指定酒馆聊天（默认 5 分钟 TTL，一次性）。
   *
   * 仅认领全新会话（`initialNumSteps <= 1`），绝不误伤已有开发会话。
   */
  handleArmNextSession(body: Record<string, unknown> = {}): {
    ok: boolean;
    pendingBind: PendingBindSlot | null;
    error?: string;
    message?: string;
  } {
    const presence = this.currentStPresence();
    const chatId = String(body.chatId ?? '').trim() || presence.chatId;
    const charName =
      String(body.charName ?? body.characterName ?? '').trim() ||
      presence.characterName;
    if (!chatId && !charName) {
      return {
        ok: false,
        pendingBind: this.getActivePendingBind(),
        error: 'no_chat_target',
        message: '请先在 SillyTavern 打开一个角色聊天后再预约新会话。',
      };
    }
    const rawTtl = Number(body.ttlMs);
    const ttlMs =
      Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.min(Math.trunc(rawTtl), 30 * 60_000)
        : DEFAULT_PENDING_BIND_TTL_MS;
    const now = Date.now();
    this.pendingBind = {
      chatId,
      charName,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
    bridgeLog(
      `pendingBind armed char=${previewText(charName, 40)} chatId=${previewText(chatId, 40)} ttlMs=${ttlMs}`,
    );
    this.broadcastStatus(this.activeAgyConversationId);
    return { ok: true, pendingBind: { ...this.pendingBind } };
  }

  /** Step 4：接收 Hook 异常中断告警并经 SSE 推送给酒馆状态栏（最大化模式盲区兜底）。 */
  handleHookError(body: Record<string, unknown> = {}): { ok: boolean } {
    const conversationId = String(body.conversationId ?? '').trim();
    const code = String(body.code ?? 'hook_error').trim().slice(0, 64);
    const message = String(body.message ?? 'Hook 捕获异常中断，请切换检查 Antigravity 对话区。')
      .trim()
      .slice(0, 300);
    bridgeLog(
      `hook-error conversationId=${shortId(conversationId)} code=${code} message=${previewText(message, 80)}`,
    );
    this.broadcast('HOOK_ALERT', {
      conversationId,
      code,
      message,
      timestamp: Date.now(),
      // 看门狗「运行中 60 秒无新输出提醒」必须携带该标记，才能不提前破坏回合锁；
      // 缺省（未显式传 false）时载荷结构与旧版逐字节一致。
      ...(body?.releaseLock === false ? { releaseLock: false } : {}),
    });
    return { ok: true };
  }

  /** 取消当前预约开档槽位并广播状态。 */
  handleDisarmNextSession(): { ok: boolean; pendingBind: null } {
    if (this.pendingBind !== null) {
      this.pendingBind = null;
      bridgeLog('pendingBind disarmed');
      this.broadcastStatus(this.activeAgyConversationId);
    }
    return { ok: true, pendingBind: null };
  }

  /* ------------------------------------------------------------------ *
   * Step 3：免模型双向改名 + 预建预绑 + ListConversations 选择绑定
   * ------------------------------------------------------------------ */

  /**
   * 护栏 3：酒馆 → AGY 防抖改名（默认 400ms）。
   *
   * 仅当目标标题与 `lastSyncedTitles` 不同时才发 `UpdateConversation`，
   * 彻底杜绝双向同步死循环。
   */
  scheduleDebouncedTitleSyncToAgy(conversationId: string, title: string): void {
    // P1-1：停机后绝不允许再创建任何定时器（否则进程 / 测试退出时句柄泄漏，
    // 且改名请求会在进程销毁阶段复活）。
    if (this.stopRequested) return;
    const cid = String(conversationId ?? '').trim();
    const nextTitle = String(title ?? '').trim();
    if (!cid || !nextTitle) return;
    if (typeof this.options.renameConversationTitle !== 'function') return;
    if (this.lastSyncedTitles.get(cid) === nextTitle) return;

    const existing = this.titleSyncTimers.get(cid);
    if (existing) clearTimeout(existing);

    const rawDebounce = Number(this.options.titleSyncDebounceMs);
    const debounceMs =
      Number.isFinite(rawDebounce) && rawDebounce >= 0 ? Math.trunc(rawDebounce) : 400;

    const timer = setTimeout(() => {
      this.titleSyncTimers.delete(cid);
      if (this.lastSyncedTitles.get(cid) === nextTitle) return;
      void this.options
        .renameConversationTitle?.(cid, nextTitle)
        .then((ok) => {
          if (!ok) return;
          this.lastSyncedTitles.set(cid, nextTitle);
          const conv = this.conversationStateFor(cid);
          if (conv) {
            conv.conversationTitle = nextTitle;
            this.saveState();
            this.broadcastStatus(cid);
          }
        })
        .catch(() => {
          // 静默降级，绝不阻塞聊天。
        });
    }, debounceMs);
    timer.unref?.();
    this.titleSyncTimers.set(cid, timer);
  }

  /**
   * AGY → 酒馆标题轮询（**已停用**）。
   *
   * 按用户要求，AGY → 酒馆的后台定时反向同步已彻底下线：它只服务于
   * 「AGY 侧改名 → 酒馆顶栏跟随」，却要在每个有在线面板的会话上周期性
   * 发起 LS `GetConversation` 请求，属于多余开销。酒馆角色名 → AGY 对话名
   * 的**单向**自动同步（`scheduleDebouncedTitleSyncToAgy` /
   * `maybeAutoRenameConversation` / `flushConversationRename`）完全不经过
   * 本方法，因此功能完整保留。
   *
   * 方法本体保留为空实现，是为了守住既有单测与外部调用契约：无论 SSE
   * 在线数、轮询周期配置如何，都恒不创建任何定时器。
   */
  private ensureTitlePolling(): void {
    // P1-1：停机后（`stopRequested`）绝不允许任何轮询被复活。
    // 方法本体仍保留为空实现，守住既有单测与外部调用契约。
    if (this.stopRequested) return;
    // 有意为空：反向标题轮询已停用，绝不创建 `titlePollTimer`。
  }

  /**
   * 反向标题轮询已停用（保留空操作以守住既有调用契约）。
   *
   * 历史上此处维护 `titlePollTimer`；现在 `ensureTitlePolling()` 恒不创建
   * 任何定时器，本方法因此永远不会真的清掉什么，仅作为停机路径的统一入口。
   */
  private stopTitlePolling(): void {
    // 有意为空：反向标题轮询已停用。
  }

  /**
   * 是否正在运行 AGY → 酒馆标题轮询。
   *
   * 反向标题轮询已按用户要求彻底停用，本方法**恒为 `false`**；保留它是为了
   * 守住既有单测与诊断端点的调用契约。
   */
  isTitlePollingActive(): boolean {
    return false;
  }

  /**
   * 升级版一键开新档：有有效 LS 凭据（且 `preferCreate !== false`）时首选
   * `CreateConversation` + 改名预绑；不可用或失败时自动降级为 `pendingBind`。
   *
   * Step 17「✨ 换新会话」增量语义（`freshSession === true`）：
   * - 必须真的 0 Token 空白建档（绝不静默降级成 `pendingBind` 去破坏原绑定）；
   * - 建档时把 `sourceConversationId` 透传给 Launcher，由后者只读该会话自身的
   *   权威元数据确定性解析 `projectId`（**绝不猜测**最近活跃会话），使新会话
   *   与旧会话归属完全相同的项目；
   * - 建档成功后把当前酒馆聊天**无损转交**给新会话，旧会话仅解绑（保留在
   *   Antigravity 会话列表里，绝不删除），并立即落盘 / 广播 / 同步 Hook 缓存；
   * - 建档失败或 `createConversation` 不可用时，原绑定 100% 毫发无损。
   */
  async handleArmOrCreateSession(body: Record<string, unknown> = {}): Promise<{
    ok: boolean;
    mode: 'created' | 'pending_bind';
    conversationId?: string;
    title?: string;
    pendingBind: PendingBindSlot | null;
    error?: string;
    message?: string;
  }> {
    const presence = this.currentStPresence();
    const chatId = String(body.chatId ?? '').trim() || presence.chatId;
    const charName =
      String(body.charName ?? body.characterName ?? '').trim() ||
      presence.characterName;
    if (!chatId && !charName) {
      return {
        ok: false,
        mode: 'pending_bind',
        pendingBind: this.getActivePendingBind(),
        error: 'no_chat_target',
        message: '请先在 SillyTavern 打开一个角色聊天后再开新档。',
      };
    }

    // 「✨ 换新会话」专用位：`freshSession === true` 时只允许真建档，
    // 任何失败都必须原样保留既有绑定（`preferCreate` 绝不参与降级判定）。
    const freshSession = body.freshSession === true;
    const sourceConversationId = String(
      body.sourceConversationId ?? body.conversationId ?? '',
    ).trim();
    // 新建会话锁定模型与思考强度：显式 `body.model` 优先，否则回落全局默认值。
    // 归一化后为空串表示「跟随 Antigravity 默认」，绝不附带 `model` 字段。
    const explicitModel = normalizeSelectedModel(body.model);
    const effectiveModel = explicitModel || this.selectedModel;
    const createOptions =
      sourceConversationId || effectiveModel
        ? {
            ...(sourceConversationId ? { sourceConversationId } : {}),
            ...(effectiveModel ? { model: effectiveModel } : {}),
          }
        : undefined;

    if (freshSession) {
      if (typeof this.options.createConversation !== 'function') {
        return {
          ok: false,
          mode: 'pending_bind',
          pendingBind: this.getActivePendingBind(),
          error: 'create_failed',
          message:
            '创建全新干净会话失败（Antigravity 服务暂不可用），原会话绑定未受影响。',
        };
      }
      const desiredTitle = charName || chatId;
      let freshConversationId = '';
      try {
        const created = await this.options.createConversation(
          desiredTitle,
          createOptions,
        );
        if (created?.ok && created.conversationId) {
          freshConversationId = String(created.conversationId).trim();
        }
      } catch {
        // 建档异常一律按失败处理：绝不改动既有绑定。
        freshConversationId = '';
      }
      if (!freshConversationId) {
        return {
          ok: false,
          mode: 'pending_bind',
          pendingBind: this.getActivePendingBind(),
          error: 'create_failed',
          message:
            '创建全新干净会话失败（Antigravity 服务暂不可用），原会话绑定未受影响。',
        };
      }

      const handover = this.handoverFreshSession({
        newCid: freshConversationId,
        sourceConversationId,
        charName,
        chatId,
        desiredTitle,
        requestAvatar: body.avatar,
      });
      bridgeLog(
        'fresh-session created old=' +
          shortId(sourceConversationId) +
          ' new=' +
          shortId(freshConversationId) +
          ' title=' +
          previewText(desiredTitle, 40) +
          ' model=' +
          (effectiveModel || 'default'),
      );
      this.recordDebugEvent({
        level: 'info',
        category: 'binding',
        event: 'fresh_session_created',
        conversationId: freshConversationId,
        summary: '已创建全新干净会话并完成绑定转交，原会话桥接已关闭',
        details: {
          old: shortId(sourceConversationId),
          reassigned: handover.reassigned.length,
          bound: formatChatKeyLog(handover.chatKey),
        },
      });
      return {
        ok: true,
        mode: 'created',
        conversationId: freshConversationId,
        title: desiredTitle,
        pendingBind: null,
      };
    }

    const preferCreate = body.preferCreate !== false;
    if (preferCreate && typeof this.options.createConversation === 'function') {
      try {
        const desiredTitle = charName || chatId;
        const created = await this.options.createConversation(
          desiredTitle,
          createOptions,
        );
        if (created?.ok && created.conversationId) {
          const newCid = String(created.conversationId).trim();
          const chatKey = buildChatKey(charName, chatId);
          this.pendingBind = null;
          this.state.conversations = this.state.conversations ?? {};
          this.state.conversations[newCid] = {
            chatKey,
            characterName: charName,
            chatId,
            enabled: true,
            pausedByMismatch: false,
            forceFullNextTurn: true,
            totalTurns: 0,
            turnsSinceRefresh: 0,
            lastFullInjectTurn: 0,
            lastInitialNumSteps: 0,
            injectedSystemHashes: [],
            turnLayers: [],
            conversationTitle: desiredTitle,
            autoRenamedForChatKey: chatKey || undefined,
            updatedAt: new Date().toISOString(),
          };
          this.lastSyncedTitles.set(newCid, desiredTitle);
          this.state.enabled = syncBridgeStateEnabled(this.state);
          this.activeAgyConversationId = newCid;
          this.leftDeparted = false;
          this.saveState();
          this.bindConversationClients(newCid);
          this.broadcastStatus(newCid, newCid);
          bridgeLog(
            `precreate bound conversationId=${shortId(newCid)} title=${previewText(desiredTitle, 40)}`,
          );
          return {
            ok: true,
            mode: 'created',
            conversationId: newCid,
            title: desiredTitle,
            pendingBind: null,
          };
        }
      } catch {
        // 静默降级走 pendingBind。
      }
    }

    const fallback = this.handleArmNextSession(body);
    return {
      ...fallback,
      mode: 'pending_bind',
    };
  }

  /**
   * 「✨ 换新会话」绑定无损转交（Step 17）。
   *
   * 前置条件：`newCid` 是刚刚 0 Token 空白建档成功的全新会话。本方法只做
   * 内存事务，落盘 / 广播 / Hook 缓存同步统一在末尾一次完成：
   * 1. 写入干净的全新会话状态（层栈 / 哈希 / 回合计数全部归零，
   *    `forceFullNextTurn = true` 让首轮直接全量注入）；
   * 2. 用既有 `reassignChatBindingOwnership` 原子解绑其它持有者 +
   *    `dedupeChatBindings` 兜底历史脏数据，彻底消除 `bound_other` 冲突；
   * 3. 旧会话（`sourceConversationId`）只解绑并关闭，**绝不删除**；
   * 4. 清理旧会话残留的回复暂存，避免干扰新会话首轮。
   */
  private handoverFreshSession(input: {
    newCid: string;
    sourceConversationId: string;
    charName: string;
    chatId: string;
    desiredTitle?: string;
    requestAvatar?: unknown;
  }): { chatKey: string; reassigned: string[] } {
    const newCid = String(input.newCid ?? '').trim();
    const sourceCid = String(input.sourceConversationId ?? '').trim();
    const charName = String(input.charName ?? '').trim();
    const chatId = String(input.chatId ?? '').trim();
    const desiredTitle =
      String(input.desiredTitle ?? '').trim() || charName || chatId;
    const chatKey = buildChatKey(charName, chatId);
    const requestedAvatar = String(input.requestAvatar ?? '').trim();

    // 旧会话判定必须在覆盖 `state.conversations` 之前取，保证头像继承可用。
    const sourceConversation =
      sourceCid && sourceCid !== newCid
        ? this.conversationStateFor(sourceCid)
        : undefined;
    const inheritedAvatar =
      requestedAvatar ||
      String(sourceConversation?.avatar ?? '').trim() ||
      String(this.uiPresence.avatar ?? '').trim();

    this.pendingBind = null;
    this.state.conversations = this.state.conversations ?? {};
    this.state.conversations[newCid] = {
      chatKey,
      characterName: charName,
      chatId,
      ...(inheritedAvatar ? { avatar: inheritedAvatar } : {}),
      enabled: true,
      pausedByMismatch: false,
      forceFullNextTurn: true,
      totalTurns: 0,
      turnsSinceRefresh: 0,
      lastFullInjectTurn: 0,
      lastInitialNumSteps: 0,
      injectedSystemHashes: [],
      turnLayers: [],
      conversationTitle: desiredTitle,
      autoRenamedForChatKey: chatKey || undefined,
      updatedAt: new Date().toISOString(),
    };
    this.lastSyncedTitles.set(newCid, desiredTitle);

    // 1:1 互斥：原子解绑同聊天的其它持有者（含 `sourceConversationId`），
    // 再跑一次既有去重兜底，保证任何时刻只有新会话持有该聊天。
    const reassigned: string[] = [];
    if (chatKey) {
      reassigned.push(
        ...this.reassignChatBindingOwnership(chatKey, newCid, 'fresh_session'),
      );
    }
    try {
      const deduped = dedupeChatBindings(this.state);
      for (const result of deduped) {
        for (const clearedConversationId of result.clearedConversationIds) {
          if (!reassigned.includes(clearedConversationId)) {
            reassigned.push(clearedConversationId);
          }
        }
      }
    } catch {
      // 兜底去重失败绝不影响主链路：前面的显式接管已保证互斥。
    }

    // 旧会话显式落成「关闭 + 已解绑 + 未暂停」：保留在会话列表里，
    // 绝不删除，同时也不再出现在 `bound_other` 归属提示中。
    const sourceState =
      sourceCid && sourceCid !== newCid
        ? this.conversationStateFor(sourceCid)
        : undefined;
    if (sourceState) {
      sourceState.enabled = false;
      sourceState.pausedByMismatch = false;
      sourceState.forceFullNextTurn = false;
      sourceState.turnLayers = [];
      sourceState.injectedSystemHashes = [];
      sourceState.updatedAt = nowIso();
      this.clearStaleNotice(sourceState, 'fresh_session');
    }
    // 旧会话的回复暂存必须清空：否则断联补推会把上一会话的回复塞进新会话。
    if (sourceCid && sourceCid !== newCid && this.state.pendingWritebacks?.[sourceCid]) {
      delete this.state.pendingWritebacks[sourceCid];
      if (Object.keys(this.state.pendingWritebacks).length === 0) {
        delete this.state.pendingWritebacks;
      }
    }

    this.state.enabled = syncBridgeStateEnabled(this.state);
    this.activeAgyConversationId = newCid;
    this.leftDeparted = false;
    this.state.pendingNewConversationEnabled = false;
    this.saveState();
    this.bindConversationClients(newCid);
    // 先通知被解绑的原持有者面板，再广播新会话的最终状态。
    for (const formerHolderId of reassigned) {
      if (formerHolderId === newCid) continue;
      this.emitBindingStatus(formerHolderId);
    }
    this.broadcastStatus(newCid, newCid);
    return { chatKey, reassigned };
  }

  /* ------------------------------------------------------------------ *
   * 新建会话模型选择（全局默认模型 + 动态模型列表）
   * ------------------------------------------------------------------ */

  /** 读取当前持久化的全局默认模型（'' 表示跟随 Antigravity 默认）。 */
  getSelectedModel(): string {
    return this.selectedModel;
  }

  /**
   * 当前运行形态是否支持「新建会话」。
   *
   * 桌面 Launcher 代理可用（isLauncherTitleProxyAvailable，内部已按
   * launcherPort > 0 || 有有效 CLI 凭据 判定）或直接注入了
   * createConversation 实现时返回 true；否则前端必须禁用「✨ 换新会话」。
   */
  hasCreateConversationCapability(): boolean {
    if (typeof this.options.createConversation !== 'function') return false;
    try {
      if (typeof this.options.isLauncherTitleProxyAvailable === 'function') {
        return this.options.isLauncherTitleProxyAvailable() === true;
      }
    } catch {
      return false;
    }
    // 未注入探测回调时保守按「建档实现存在即可用」处理。
    return true;
  }

  /** 模型列表内存缓存有效期（毫秒；非正数表示禁用缓存）。 */
  private resolveModelsCacheTtlMs(): number {
    const configured = Number(this.options.modelsCacheTtlMs);
    if (Number.isFinite(configured)) return Math.trunc(configured);
    return DEFAULT_AGY_MODELS_CACHE_TTL_MS;
  }

  /**
   * 基于最近一次「成功」的模型列表缓存判定持久化模型是否已失效。
   *
   * 列表不可用（CLI 未就绪 / 网络异常）时恒为 false，绝不误报。
   */
  private computeStaleSelectedModel(
    selectedModel: string,
    models: AgyModelOption[],
  ): boolean {
    if (!selectedModel || models.length === 0) return false;
    return !models.some((model) => model.id === selectedModel);
  }

  /**
   * 拉取当前账号真实可用的模型列表（带 10 分钟内存缓存）。
   *
   * - refresh === true 时无条件重新拉取；
   * - fetchModels 缺省 / 抛错 / 返回 null 时降级为 available: false；
   * - **永不 throw**，绝不让 UI 因 CLI 缺失而阻断。
   */
  async handleListModels(
    body: Record<string, unknown> = {},
  ): Promise<AgyModelsResponse> {
    const rawRefresh = body.refresh;
    const refresh = rawRefresh === true || rawRefresh === 1 || rawRefresh === '1';
    const selectedModel = this.selectedModel;
    const ttlMs = this.resolveModelsCacheTtlMs();
    if (!refresh && this.modelsCache && ttlMs > 0) {
      const age = Date.now() - this.modelsCache.fetchedAt;
      if (Number.isFinite(age) && age >= 0 && age < ttlMs) {
        const cached = this.modelsCache.response;
        return {
          ...cached,
          selectedModel,
          staleSelectedModel: this.computeStaleSelectedModel(
            selectedModel,
            cached.models,
          ),
        };
      }
    }

    let response: AgyModelsResponse;
    if (typeof this.options.fetchModels !== 'function') {
      response = {
        ok: false,
        available: false,
        models: [],
        selectedModel,
        staleSelectedModel: false,
        fetchedAt: Date.now(),
        error: 'MODELS_UNAVAILABLE',
      };
    } else {
      try {
        const fetched = await this.options.fetchModels({ refresh });
        if (fetched && typeof fetched === 'object') {
          const models = Array.isArray(fetched.models) ? fetched.models : [];
          response = {
            ok: fetched.ok === true,
            available: fetched.available === true,
            models,
            selectedModel,
            staleSelectedModel: this.computeStaleSelectedModel(
              selectedModel,
              models,
            ),
            fetchedAt: Number.isFinite(Number(fetched.fetchedAt))
              ? Math.trunc(Number(fetched.fetchedAt))
              : Date.now(),
            ...(fetched.error ? { error: String(fetched.error) } : {}),
          };
        } else {
          response = {
            ok: false,
            available: false,
            models: [],
            selectedModel,
            staleSelectedModel: false,
            fetchedAt: Date.now(),
            error: 'MODELS_UNAVAILABLE',
          };
        }
      } catch (error) {
        response = {
          ok: false,
          available: false,
          models: [],
          selectedModel,
          staleSelectedModel: false,
          fetchedAt: Date.now(),
          error: String((error as NodeJS.ErrnoException)?.code || 'MODELS_FAILED'),
        };
      }
    }

    // 只缓存成功结果：CLI 恢复后下一拍立刻可用，绝不让失败结果卡满 10 分钟。
    if (response.available && response.models.length > 0) {
      this.modelsCache = {
        fetchedAt: response.fetchedAt ?? Date.now(),
        response: { ...response },
      };
    }
    return response;
  }

  /**
   * 持久化全局默认模型并广播状态（POST /ui/model）。
   *
   * 非法 / 空值一律归一化为空串（跟随 Antigravity 默认），绝不写入脏值；
   * 返回的 staleSelectedModel 基于最近一次缓存的模型列表判定。
   */
  handleSetModel(body: Record<string, unknown> = {}): {
    ok: boolean;
    selectedModel: string;
    staleSelectedModel: boolean;
  } {
    const selectedModel = normalizeSelectedModel(body.model);
    this.selectedModel = selectedModel;
    if (selectedModel) this.state.selectedModel = selectedModel;
    else delete this.state.selectedModel;
    this.saveState();
    // 与其它 /ui/* 写操作一致：立即可见的状态变化一律广播，
    // 保证所有面板（含远端 ST）的模型选择器同步刷新。
    this.broadcastStatus(this.activeAgyConversationId);
    bridgeLog('selected model updated value=' + (selectedModel || 'default'));
    const cachedModels = this.modelsCache?.response.models ?? [];
    return {
      ok: true,
      selectedModel,
      staleSelectedModel: this.computeStaleSelectedModel(
        selectedModel,
        cachedModels,
      ),
    };
  }
/**
 * POST /fresh-session 的处理器（全路线「✨ 换新会话」唯一后端入口）。
 *
 * 语义与 handleArmOrCreateSession({ freshSession: true }) 完全一致：
 * 必须真的 0 Token 空白建档（createConversation），绝不静默降级成 pendingBind
 * 去破坏原绑定；建档时透传当前全局默认模型（body.model 可显式覆盖）。
 *
 * 只做入参归一化与错误码投影，转交动作全部复用 handleArmOrCreateSession，
 * 保证两条路线的行为、日志与状态落盘 100% 一致。
 */
async handleFreshSession(body: Record<string, unknown> = {}): Promise<{
  ok: boolean;
  mode: 'created' | 'pending_bind';
  conversationId?: string;
  title?: string;
  pendingBind: PendingBindSlot | null;
  error?: string;
  message?: string;
}> {
  const explicitModel = normalizeSelectedModel(body.model);
  const effectiveModel = explicitModel || this.selectedModel;
  const result = await this.handleArmOrCreateSession({
    ...body,
    freshSession: true,
    ...(effectiveModel ? { model: effectiveModel } : {}),
  });
  // 建档语义：freshSession 路径从不真的起到 pendingBind，这里只做投影兜底，
  // 保证返回值字段集合与 POST /fresh-session 的契约完全一致。
  return {
    ...result,
    mode: result.mode === 'created' ? 'created' : 'pending_bind',
  };
}
  /** Step 3：拉取官方会话列表（供面板选择 Remote Control 已建未发言的空白会话）。 */
  async handleListLsConversations(): Promise<{
    ok: boolean;
    available: boolean;
    conversations: ConversationSummaryItem[];
  }> {
    if (typeof this.options.listConversations !== 'function') {
      return { ok: false, available: false, conversations: [] };
    }
    try {
      const list = await this.options.listConversations();
      if (!list) return { ok: false, available: false, conversations: [] };
      return { ok: true, available: true, conversations: list };
    } catch {
      return { ok: false, available: false, conversations: [] };
    }
  }

  /** Step 3：绑定面板选中的已有/空白 AGY 会话到当前酒馆聊天，并按需同步名称。 */
  async handleBindExistingConversation(body: Record<string, unknown> = {}): Promise<{
    ok: boolean;
    conversationId?: string;
    error?: string;
    message?: string;
  }> {
    const cid = String(body.conversationId ?? '').trim();
    if (!cid) {
      return { ok: false, error: 'missing_conversation_id', message: '缺少目标会话 ID。' };
    }
    const presence = this.currentStPresence();
    const chatId = String(body.chatId ?? '').trim() || presence.chatId;
    const charName =
      String(body.charName ?? body.characterName ?? '').trim() ||
      presence.characterName;
    if (!chatId && !charName) {
      return {
        ok: false,
        error: 'no_chat_target',
        message: '请先在 SillyTavern 打开一个角色聊天后再绑定。',
      };
    }
    const chatKey = buildChatKey(charName, chatId);
    const prev = this.conversationStateFor(cid);
    this.pendingBind = null;
    this.state.conversations = this.state.conversations ?? {};
    this.state.conversations[cid] = {
      ...(prev ?? {
        totalTurns: 0,
        turnsSinceRefresh: 0,
        lastFullInjectTurn: 0,
        lastInitialNumSteps: 0,
        injectedSystemHashes: [],
        turnLayers: [],
      }),
      chatKey,
      characterName: charName,
      chatId,
      enabled: true,
      pausedByMismatch: false,
      forceFullNextTurn: true,
      updatedAt: new Date().toISOString(),
    };
    this.state.enabled = syncBridgeStateEnabled(this.state);
    this.activeAgyConversationId = cid;
    this.leftDeparted = false;
    this.saveState();
    this.bindConversationClients(cid);
    this.broadcastStatus(cid, cid);
    if (charName) {
      this.scheduleDebouncedTitleSyncToAgy(cid, charName);
    }
    return { ok: true, conversationId: cid };
  }

  /**
   * 广播开关变化。
   *
   * `conversationId` 为空表示全局关闭，所有面板都应响应；`boundConversationId`
   * 仅在服务端显式重绑（`!init` / `!on`）时下发，UI 扩展据此更新 URL hash，
   * 使之后的心跳、`/ui/config`、`/ui/toggle` 都携带新的会话 ID。
   *
   * 局域网隔离：本方法只服务 PC 本机视角的广播，因此绝不向
   * `remoteLan === true` 的客户端下发（它们由独立的远程收口逐条定制）。
   */
  private broadcastStatus(
    conversationId: string,
    boundConversationId?: string,
    overrides: Partial<StatusUpdatePayload> = {},
    options: { preserveConversation?: boolean } = {},
  ): void {
    // 子类（生产环境 `LeaderAwareBridgeCoordinator`）的 `buildStatusPayload`
    // override 可能只转发前三个参数而丢掉 `options`；这里把本拍意图暂存，
    // 父类构造器读取后立刻复位，确保 `preserveConversation` 语义绝不丢失。
    const previousPreserve = this.preserveConversationOnNextBuild;
    this.preserveConversationOnNextBuild = options.preserveConversation === true;
    let payload: StatusUpdatePayload;
    try {
      payload = this.buildStatusPayload(
        conversationId,
        boundConversationId,
        overrides,
        options,
      );
    } finally {
      this.preserveConversationOnNextBuild = previousPreserve;
    }
    this.broadcastToLocalClients('STATUS_UPDATE', payload);
    // 会话自身状态变更（`!init` / `!on` / `!off` / 回合结束 / 绑定更新 /
    // 标题刷新）：只有当前打开聊天就绑定在该会话上的远程客户端才收到
    // 一份专属的远程视角快照，其余远程客户端保持完全静默。
    if (conversationId) this.pushRemoteStatusForConversation(conversationId);
  }

  /**
   * 向所有非远程客户端广播（PC 本机视角的原有语义，逐字节保持不变）。
   *
   * 事件仍会进入共享环形缓冲（供 PC 侧断线补发使用），但不写入任何
   * `remoteLan === true` 连接，避免 PC 焦点切换把手机刷成待机 / 他绑。
   */
  private broadcastToLocalClients(type: BridgeEventType, payload: unknown): SseEvent {
    const event = this.allocateEvent(type, payload);
    this.rememberEvent(event);
    const frame = this.formatEvent(event);
    for (const client of [...this.sseClients]) {
      if (client.remoteLan === true) continue;
      try {
        this.writeSse(client.res, frame);
      } catch {
        this.dropClient(client);
      }
    }
    return event;
  }

  /**
   * 把某会话自身的状态变更定向推送给「正在服务该会话」的远程客户端。
   *
   * 匹配口径：该远程客户端当前打开聊天反查出的绑定会话 === `conversationId`；
   * 刚连上尚未发心跳的远程客户端按全局 `currentStPresence()` 兜底判断，
   * 保证初始化瞬间手机也能立刻拿到最新状态。不匹配的远程客户端一律不发。
   */
  private pushRemoteStatusForConversation(conversationId: string): void {
    const targetCid = String(conversationId ?? '').trim();
    if (!targetCid) return;
    const conversation = this.conversationStateFor(targetCid);
    const remoteClients = [...this.sseClients].filter(
      (client) => client.remoteLan === true,
    );
    if (remoteClients.length === 0) return;
    const enabled = isConversationBridgeEnabled(this.state, targetCid);
    const layerMetrics = this.conversationLayerMetrics(targetCid);
    const staleBindingNotice =
      conversation?.staleBindingNotice ?? this.currentGlobalStaleNotice();
    for (const client of remoteClients) {
      const reported = this.remoteClientPresence('', client);
      const clientCid = reported.chatKey
        ? this.resolveBoundConversationForChat(
            reported.characterName,
            reported.chatId,
          )
        : '';
      if (clientCid !== targetCid) continue;
      const presence: CurrentStPresence = {
        known: reported.chatKey.length > 0,
        characterName: reported.characterName,
        chatId: reported.chatId,
        chatKey: reported.chatKey,
      };
      const payload: StatusUpdatePayload = {
        enabled,
        conversationEnabled: enabled,
        conversationId: targetCid,
        payloadConversationId: targetCid,
        activeConversationId: targetCid,
        topLevelEnabled: this.state.enabled,
        uiOnline: this.isUiOnline(),
        activeTurnState: this.getActiveTurnState(),
        switchingLeft: false,
        pausedByMismatch: false,
        mismatchReason: '',
        boundCharacterName: String(conversation?.characterName ?? ''),
        boundChatId: String(conversation?.chatId ?? ''),
        boundConversationTitle: String(conversation?.conversationTitle ?? ''),
        remoteLan: true,
        currentChatBinding: this.computeRemoteChatBinding(targetCid, presence),
        ...(presence.known
          ? {
              currentStCharacterName: presence.characterName,
              currentStChatId: presence.chatId,
            }
          : {}),
        layerCount: Number(layerMetrics.layerCount ?? 0),
        ...(layerMetrics.lastMode ? { lastMode: layerMetrics.lastMode } : {}),
        forceFullNextTurn: layerMetrics.forceFullNextTurn === true,
        waterlineThreshold:
          layerMetrics.waterlineThreshold ?? LAYER_WATERLINE_THRESHOLD,
        ...(staleBindingNotice ? { staleBindingNotice } : {}),
        // 远端 ST（remoteStUrl 跨机代理）同样需要模型选择器上下文。
        selectedModel: this.selectedModel,
        canCreateConversation: this.hasCreateConversationCapability(),
      };
      try {
        this.writeSse(
          client.res,
          this.formatEvent(this.allocateEvent('STATUS_UPDATE', payload)),
        );
      } catch {
        this.dropClient(client);
      }
    }
  }

  /**
   * 兼容旧入口。
   *
   * 开启不再代表「允许任意新会话认领」；没有 conversationId 时什么也不做。
   * 关闭仍然执行全局止血。
   */
  setEnabled(enabled: boolean): void {
    if (enabled) {
      bridgeLog('setEnabled(true) ignored: conversationId is required');
      return;
    }
    this.setConversationEnabled('', false);
  }

  /* ------------------------------------------------------------------ *
   * /prepare
   * ------------------------------------------------------------------ */

  private statusMessage(conversationId = ''): string {
    const ui = this.getUiPresence();
    const online = this.isUiOnline();
    const turnState = this.getActiveTurnState();
    const turnText =
      turnState === 'idle'
        ? '空闲'
        : turnState === 'awaiting_prompt'
          ? '正在等待 SillyTavern 拼装提示词'
          : '等待 Gemini 回复';
    const uiText = online
      ? `✅ 在线${ui.characterName ? `（角色：${ui.characterName}）` : ''}`
      : '⚠️ 未连接';
    const currentEnabled = isConversationBridgeEnabled(this.state, conversationId);
    const conversation = conversationId
      ? this.conversationStateFor(conversationId)
      : undefined;
    const layers = conversation?.turnLayers ?? [];
    const stackText =
      layers.length > 0
        ? `${layers.length} 层（step ${layers[0]?.initialNumSteps ?? 0} → ${layers[layers.length - 1]?.initialNumSteps ?? 0}）`
        : '空（下一轮将全量注入）';

    const conversationStates = Object.values(this.state.conversations ?? {}).filter(
      (item): item is ConversationBridgeState => !!item && typeof item === 'object',
    );
    const totalTurns = conversationStates.reduce((sum, item) => {
      const value = Number(item.totalTurns);
      return sum + (Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);
    }, 0);
    const diffText =
      conversationStates.length > 0
        ? `${conversationStates.length} 个会话 / 累计 ${totalTurns} 轮`
        : '尚无快照（下一轮将全量注入）';

    // 零开关默认支持局域网：手机在同一网络 / Tailscale / WireGuard 下可直接访问。
    const lanUrls = this.getLanUrls();
    const lanSegment =
      lanUrls.length > 0 ? ` · 局域网访问：${lanUrls.join(' / ')}` : '';
    return [
      `Antigravity Tavern Bridge 状态：${currentEnabled ? '✅ 当前会话已开启' : '⏸ 当前会话已关闭'} · 酒馆面板${uiText} · 当前回合：${turnText}`,
      `层快照栈：${stackText} · ${diffText}。!init / !on / !off / !status / !sync / !retry / !go 均为零模型消耗指令。${lanSegment}`,
    ].join('\n');
  }

  /**
   * `!status` 的零 Token 纯文本（紧凑 1～2 行，绝不使用 Markdown 标记）。
   *
   * 只展示开关、角色/聊天元数据、层数与待同步标记，绝不含密钥或对话正文。
   */
  private statusMarkdown(conversationId: string): string {
    const currentEnabled = isConversationBridgeEnabled(this.state, conversationId);
    const conversation = conversationId
      ? this.conversationStateFor(conversationId)
      : undefined;
    const layers = conversation?.turnLayers ?? [];
    const totalTurns = Number(conversation?.totalTurns);
    const layerCount =
      layers.length > 0
        ? layers.length
        : Number.isFinite(totalTurns) && totalTurns > 0
          ? Math.trunc(totalTurns)
          : 0;

    const cleanLabel = (value: unknown): string =>
      previewText(value, 40).replace(/`/g, '');
    const characterName = cleanLabel(conversation?.characterName ?? '');
    const chatId = cleanLabel(conversation?.chatId ?? '');
    const pausedByMismatch = conversation?.pausedByMismatch === true;

    const segments = [
      `酒馆桥接：${
        pausedByMismatch
          ? '⏸ 已自动暂停（左右会话不一致）'
          : currentEnabled
            ? '✅ 已开启'
            : '⏸ 已关闭'
      }`,
      `Layer ${layerCount}`,
    ];
    if (characterName) segments.push(`角色 ${characterName}`);
    if (chatId) segments.push(`聊天 ${chatId}`);
    if (conversation?.forceFullNextTurn === true) {
      segments.push('⏳ 待全量同步');
    }

    const lines = [segments.join(' · ')];
    // 零开关默认支持局域网：把手机可直接访问的地址并入指令行，绝不额外占行。
    const lanUrls = this.getLanUrls();
    const lanSuffix =
      lanUrls.length > 0
        ? ` · 局域网访问：${lanUrls.map((url) => String(url)).join(' / ')}`
        : '';
    if (layerCount >= LAYER_WATERLINE_THRESHOLD) {
      lines.push(
        `💧 已累计 ${layerCount} 层回退快照；可发送 !sync 重同步 · !status 查看状态${lanSuffix}`,
      );
    } else {
      lines.push(
        `指令：!init 静默初始化 · !sync 重同步 · !retry 重抽 · !go 接力 · !status 查看状态${lanSuffix}`,
      );
    }
    return lines.join('\n');
  }

  /**
   * 重置会话 Diff 快照（`!init` 与旧版回退共用）。
   *
   * 清空层栈与全部哈希锚点，使下一轮必然重新全量注入角色卡；同时保留
   * 角色/聊天绑定与开关状态。
   */
  private resetConversationSnapshot(
    conversationId: string,
    initialNumSteps: number,
  ): ConversationPromptState {
    const conversation = this.ensureConversationState(conversationId);
    conversation.injectedSystemHashes = [];
    conversation.turnLayers = [];
    conversation.totalTurns = 0;
    conversation.turnsSinceRefresh = 0;
    conversation.lastFullInjectTurn = 0;
    conversation.lastInitialNumSteps = initialNumSteps;
    conversation.pendingRollbackChatLength = undefined;
    conversation.forceFullNextTurn = undefined;
    conversation.updatedAt = nowIso();
    return conversation;
  }

  /* ------------------------------------------------------------------ *
   * 阶段 ①：无前端时的短等（事件唤醒）与原话暂存
   * ------------------------------------------------------------------ */

  /**
   * 唤醒所有正在等待前端主控上线的挂起项（前端上线瞬间 < 5ms 送达）。
   *
   * 必须由 `handleSse` / `handleHeartbeat` / `claimLeader` / `setLeader` /
   * `attachSseClient` 在状态真正变化后同步调用，绝不依赖任何粗粒度轮询。
   * 通知后各挂起项自行重新执行 `selectLeaderClient` 做权威判定，
   * 所以这里不做任何筛选，宁可多唤醒一次也绝不漏唤醒。
   */
  protected notifyUiWaiters(): void {
    if (this.uiLeaderWaiters.size === 0) return;
    for (const waiter of [...this.uiLeaderWaiters]) {
      // 仅当该会话确实已存在可用主控时才唤醒结束等待：避免心跳先于 SSE 到达、
      // 或无关标签页心跳把 30 秒等待提前打断导致误报超时。
      if (!this.selectLeaderClient(waiter.conversationId)) continue;
      this.settleUiWaiter(waiter, undefined);
    }
  }

  /** 结束单个等待项：清除定时器并从集合移除，只 resolve 一次。 */
  private settleUiWaiter(
    waiter: UiLeaderWaiter,
    resolved: SseClient | null | undefined,
  ): void {
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    const removed = this.uiLeaderWaiters.delete(waiter);
    if (!removed) return;
    waiter.resolve(resolved ?? null);
  }

  /**
   * 挂起等待任意合法主控上线，直到超时 / 被唤醒 / `shutdown()`。
   *
   * 事件唤醒模型：等待期间不做任何轮询；`notifyUiWaiters()` 触发后立即
   * 返回，由调用方重新执行一次权威的 `selectLeaderClient(conversationId)`。
   */
  protected waitForLeaderClient(
    conversationId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const waitMs = Number(timeoutMs);
    if (!Number.isFinite(waitMs) || waitMs <= 0) return Promise.resolve();
    if (signal?.aborted === true) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter: UiLeaderWaiter = {
        conversationId,
        resolve: () => resolve(),
        timer: null,
      };
      const onAbort = (): void => {
        signal?.removeEventListener?.('abort', onAbort);
        this.settleUiWaiter(waiter, null);
      };
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        signal?.removeEventListener?.('abort', onAbort);
        this.settleUiWaiter(waiter, null);
      }, Math.trunc(waitMs));
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.uiLeaderWaiters.add(waiter);
      // 注册后立刻补一次检查：避免在 add 之前恰好已有前端上线而漏唤醒。
      if (this.selectLeaderClient(conversationId)) {
        signal?.removeEventListener?.('abort', onAbort);
        this.settleUiWaiter(waiter, null);
      }
    });
  }

  /** 唤醒所有等待补写回 ACK 的挂起项（ACK 到达 / 提前清理时调用）。 */
  private notifyWritebackAckWaiters(conversationId: string): void {
    if (this.writebackAckWaiters.size === 0) return;
    const wanted = String(conversationId ?? '').trim();
    for (const waiter of [...this.writebackAckWaiters]) {
      if (wanted && waiter.conversationId !== wanted) continue;
      this.settleWritebackWaiter(waiter, true);
    }
  }

  /** 结束单个 ACK 等待项：清除定时器并从集合移除，只 resolve 一次。 */
  private settleWritebackWaiter(
    waiter: WritebackAckWaiter,
    acked: boolean,
  ): void {
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    const removed = this.writebackAckWaiters.delete(waiter);
    if (!removed) return;
    waiter.resolve(acked);
  }

  /**
   * 等待上一楼补写回 ACK（上限 {@link writebackFlushTimeoutMs}）。
   *
   * @returns `true` 表示已收到 ACK，`false` 表示超时 / 被 `AbortSignal` 取消。
   */
  protected waitForWritebackAck(
    conversationId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const waitMs = Number(timeoutMs);
    if (!Number.isFinite(waitMs) || waitMs <= 0) return Promise.resolve(false);
    if (signal?.aborted === true) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const waiter: WritebackAckWaiter = {
        conversationId,
        resolve,
        timer: null,
      };
      const onAbort = (): void => {
        signal?.removeEventListener?.('abort', onAbort);
        this.settleWritebackWaiter(waiter, false);
      };
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        signal?.removeEventListener?.('abort', onAbort);
        bridgeLog(
          `pending writeback ack timeout conversationId=${shortId(conversationId)} waitMs=${Math.trunc(waitMs)}`,
        );
        this.settleWritebackWaiter(waiter, false);
      }, Math.trunc(waitMs));
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.writebackAckWaiters.add(waiter);
      // 暂存已被清除（例如 ACK 恰好先到）时立刻结束等待。
      if (!this.state.pendingWritebacks?.[conversationId]) {
        signal?.removeEventListener?.('abort', onAbort);
        this.settleWritebackWaiter(waiter, true);
      }
    });
  }

  /** 读取仍有效的暂存原话（过期即惰性清除并返回 null）。 */
  private getValidDeferredInput(conversationId: string): DeferredUserInput | null {
    const key = String(conversationId ?? '').trim();
    if (!key) return null;
    const entry = this.deferredInputs.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.deferredInputs.delete(key);
      bridgeLog(`deferred input expired conversationId=${shortId(key)}`);
      return null;
    }
    return entry;
  }

  /** 登记 / 续期暂存原话（仅内存，绝不写入 bridge-state.json）。 */
  private rememberDeferredInput(
    conversationId: string,
    userInput: string,
    source: DeferredUserInput['source'],
  ): DeferredUserInput {
    const now = Date.now();
    const entry: DeferredUserInput = {
      conversationId,
      userInput,
      savedAt: now,
      expiresAt: now + this.deferredInputTtlMs,
      source,
    };
    this.deferredInputs.set(conversationId, entry);
    return entry;
  }

  /** 清理某会话的暂存原话（正常派发 / `!init` / `!initq` / `!off` 时调用）。 */
  private clearDeferredInput(conversationId: string, reason: string): void {
    const key = String(conversationId ?? '').trim();
    if (!key) return;
    if (!this.deferredInputs.delete(key)) return;
    bridgeLog(
      `deferred input cleared conversationId=${shortId(key)} reason=${reason}`,
    );
  }

  /** 暂存原话剩余有效期（分钟，向上取整，至少 1 分钟）。 */
  private deferredInputTtlMinutes(): number {
    return Math.max(1, Math.round(this.deferredInputTtlMs / 60_000));
  }

  /**
   * 给 `/prepare` 响应补上「Hook 兜底改名」指令（仅在确有未完成标记时）。
   *
   * 绝不在没有待改名标记时附加任何字段，保持既有响应形状逐字节不变。
   */
  private withPendingRename(
    response: PrepareResponse,
    conversationId: string,
  ): PrepareResponse {
    const pending = this.consumePendingRenameTitle(conversationId);
    if (!pending) return response;
    return { ...response, pendingRenameTitle: pending };
  }

  /**
   * 吸收 Hook 顺带上报的官方对话标题（可选字段，缺失时完全零行为变化）。
   *
   * 只有真的发生变化时才写盘并定向刷新绑定状态，避免每轮 `/prepare` 都写盘。
   */
  private applyReportedConversationTitle(
    conversationId: string,
    rawTitle: unknown,
  ): void {
    const cid = String(conversationId ?? '').trim();
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (!cid || !title) return;
    const conversation = this.conversationStateFor(cid);
    if (!conversation) return;
    if (String(conversation.conversationTitle ?? '') === title) return;
    conversation.conversationTitle = title;
    conversation.updatedAt = nowIso();
    this.saveState();
    this.emitBindingStatus(cid, 'target');
  }

  /**
   * 读取 Hook 上报的「官方 LS 环境」能力宣告（缺失 / 脏值一律降级为「具备」）。
   *
   * 合规硬化（2026-12-01）后服务端**绝不**再据此诱导模型执行任何 shell 命令：
   * 该字段仅用于判断 Hook 自身能否兜底直改标题（桌面端无 Launcher 代理场景），
   * 其中的 `scriptPath` 一律忽略，绝不读取、绝不回显、绝不拼进任何提示词。
   *
   * 缺省 `hasLsEnv: true` 保持旧客户端行为：没有该字段时按「具备」处理。
   */
  private readHeadlessRenameHint(body: Record<string, any>): {
    hasLsEnv: boolean;
  } {
    const raw = body?.headlessRename;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { hasLsEnv: true };
    }
    const value = raw as Record<string, unknown>;
    return {
      hasLsEnv: value.hasLsEnv === false ? false : true,
    };
  }

  /**
   * 吸收 Hook 上报的「官方已有用户手动标题」标记（手动标题保护）。
   *
   * 只在 `conversationHasAnnotation === true` 且已绑定 `chatKey` 时写入去重键，
   * 保证 `maybeAutoRenameConversation` 与摘要补改都不会覆盖玩家手动设置的标题。
   * `conversationTitleSource === 'summary'` 且无注解时保持未改名态，允许自动
   * 改名为角色名。
   */
  private applyReportedTitleAnnotation(
    conversationId: string,
    body: Record<string, any>,
  ): void {
    const cid = String(conversationId ?? '').trim();
    if (!cid) return;
    if (body?.conversationHasAnnotation !== true) return;
    const conversation = this.conversationStateFor(cid);
    if (!conversation) return;
    const chatKey = boundChatKeyOf(conversation);
    if (!chatKey) return;
    if (conversation.autoRenamedForChatKey === chatKey) return;
    conversation.autoRenamedForChatKey = chatKey;
    conversation.updatedAt = nowIso();
    this.saveState();
    bridgeLog(
      'conversation title annotation protected conversationId=' +
        shortId(cid) +
        ' chat=' +
        formatChatKeyLog(chatKey),
    );
  }

  /**
   * 无头改名回执（`POST /rename-ack`）。
   *
   * 写入去重键 `autoRenamedForChatKey`（优先传入 `chatKey`，否则按当前绑定推导）
   * 与 `conversationTitle`（传入非空标题时），并原子持久化 `bridge-state.json`。
   * 任何缺失 / 未绑定场景都返回 `{ ok: false }`，绝不抛错、绝不写脏数据。
   */
  handleRenameAck(body: Record<string, any>): {
    ok: boolean;
    conversationId?: string;
    chatKey?: string;
    conversationTitle?: string;
    error?: string;
  } {
    const conversationId = String(body?.conversationId ?? '').trim();
    if (!conversationId) {
      return { ok: false, error: 'missing_conversation_id' };
    }
    const conversation = this.conversationStateFor(conversationId);
    if (!conversation) {
      bridgeLog(
        `rename ack ignored reason=unknown_conversation conversationId=${shortId(conversationId)}`,
      );
      return { ok: false, error: 'unknown_conversation' };
    }
    const requestedChatKey = String(body?.chatKey ?? '').trim();
    const chatKey = requestedChatKey || boundChatKeyOf(conversation);
    if (!chatKey) {
      return { ok: false, error: 'unbound_conversation' };
    }
    const requestedTitle =
      typeof body?.title === 'string' ? body.title.trim() : '';
    const title = requestedTitle.slice(0, 200);
    let changed = false;
    if (conversation.autoRenamedForChatKey !== chatKey) {
      conversation.autoRenamedForChatKey = chatKey;
      changed = true;
    }
    if (title && String(conversation.conversationTitle ?? '') !== title) {
      conversation.conversationTitle = title;
      changed = true;
    }
    // 官方写入已确认：清掉可能残留的内存待改名标记，避免 Hook 侧重复兜底。
    this.pendingRenameTitles.delete(conversationId);
    if (changed) {
      conversation.updatedAt = nowIso();
      this.saveState();
      this.emitBindingStatus(conversationId, 'target');
    }
    bridgeLog(
      `rename ack conversationId=${shortId(conversationId)} chat=${formatChatKeyLog(
        chatKey,
      )} title=${previewText(title, 40)} changed=${changed}`,
    );
    return {
      ok: true,
      conversationId,
      chatKey,
      ...(title ? { conversationTitle: title } : {}),
    };
  }

  /** 统一的零 Token 纯文本阻断响应（message / userMarkdown 永远一致）。 */
  private plainBlock(message: string): PrepareResponse {
    return {
      action: 'block',
      message,
      userMarkdown: message,
    };
  }

  /**
   * 处理 `!init`：纯静默 1 楼会话初始化（支持双向顺序）。
   *
   * 严格 0 Token、0 弹窗、0 分屏：
   * - **顺序 A**（酒馆已打开角色后再发 `!init`）：立即开启桥接、按当前观测建立
   *   1:1 绑定、把该会话设为本机活跃会话并强制下一轮全量注入；
   * - **顺序 B**（先发 `!init`，酒馆仍停在欢迎页 / 尚无在线前端）：同样开启桥接
   *   并记录活跃会话，但保持「待首次绑定」，由后续心跳 / 一致性对账自动绑定，
   *   绝不误写 `autoRenamedForChatKey`。
   *
   * **绝无任何模型诱导**：本分支永远只返回 0 Token `block`，绝不返回 `inject`、
   * 绝不创建活跃回合、绝不触发 SillyTavern 生成，也绝不要求模型调用任何
   * shell 工具或在提权沙箱中执行脚本（Safe Mode Route 1 已永久下线）。
   *
   * 无头（Linux CLI / 容器）且没有桌面 Launcher 标题代理时，仅跳过
   * 「由 Agent 执行改名脚本」这一步，改为在文案里提示玩家手动同步标题 /
   * 走 Hook 自带的官方标题通道；桌面 Launcher 代理可用时行为完全不变。
   */
  private handleInit(
    conversationId: string,
    initialNumSteps: number,
    headlessRename: { hasLsEnv: boolean } = {
      hasLsEnv: true,
    },
  ): PrepareResponse {
    this.state.pendingNewConversationEnabled = false;

    if (!conversationId) {
      syncBridgeStateEnabled(this.state);
      this.saveState();
      bridgeLog(
        `init ignored reason=empty_conversation_id initialNumSteps=${initialNumSteps}`,
      );
      return this.plainBlock(
        [
          '⚠️ 当前会话尚未获得 Antigravity 会话 ID，无法初始化桥接。',
          '请等待会话建立后重新发送「!init」（或「!on」）。',
        ].join('\n'),
      );
    }

    // 必须在 bindConversationClients 之前判断：旧会话面板不应被误判为新会话在线。
    const hasActiveUi = this.hasActiveUiForConversation(conversationId);

    const conversation = this.resetConversationSnapshot(
      conversationId,
      initialNumSteps,
    );
    conversation.enabled = true;
    conversation.pausedByMismatch = false;
    this.resetBindingOnWelcomePage(conversation);
    const formerHolderIds = this.bindExplicitInitConversation(
      conversation,
      conversationId,
      'init',
    );
    // 显式初始化后旧失效提示必须彻底失效。
    this.clearStaleNotice(conversation, 'init');
    // 空层栈本身已足以触发 full，这里再显式标记，状态条与诊断更直观。
    conversation.forceFullNextTurn = true;
    syncBridgeStateEnabled(this.state);
    this.saveState();

    // 用户在新会话显式执行 !init：把空白草稿或仍带旧 hash 的可见面板重绑过来。
    this.bindConversationClients(conversationId);
    for (const formerHolderId of formerHolderIds) {
      this.emitBindingStatus(formerHolderId);
    }
    this.state.conversations = this.state.conversations ?? {};
    this.state.conversations[conversationId] = conversation;
    this.activeAgyConversationId = conversationId;
    this.leftDeparted = false;
    // 初始化后紧接的下一条消息必然是全量注入，UI 侧无需预热。
    this.broadcastStatus(conversationId, conversationId);

    const boundCharacterName = String(conversation.characterName ?? '').trim();
    const boundChatKey = boundChatKeyOf(conversation);
    const isHeadless =
      headlessRename.hasLsEnv === false && !this.hasLauncherTitleProxy();
    bridgeLog(
      `init conversationId=${shortId(conversationId)} initialNumSteps=${initialNumSteps} enabled=true turnLayers=0 forceFullNextTurn=true boundConversationId=${shortId(conversationId)} hasActiveUi=${hasActiveUi} bound=${formatChatKeyLog(boundChatKey)} headless=${isHeadless}`,
    );

    if (!boundCharacterName || !boundChatKey) {
      // 顺序 B：酒馆尚未打开角色（欢迎页 / 尚无在线前端）。
      return this.plainBlock(
        [
          '✅ 已静默初始化并开启桥接，当前酒馆尚未打开角色。',
          '请直接在酒馆打开目标角色即可自动绑定开始对话',
          isHeadless
            ? '（无头环境下服务端不会驱动任何脚本，需要同步标题时请发送 !rename 查看可用通道或直接在界面手动改名）。'
            : '。',
        ].join(''),
      );
    }

    if (isHeadless) {
      return this.plainBlock(
        `✅ 1 楼初始化完成：已静默开启桥接并绑定角色「${previewText(
          boundCharacterName,
          40,
        )}」。直接开始对话即可（如需同步对话标题，可发送 !rename 或在界面手动改名）。`,
      );
    }

    return this.plainBlock(
      `✅ 1 楼初始化完成：已静默开启桥接并绑定角色「${previewText(
        boundCharacterName,
        40,
      )}」。选好角色卡后，从 2 楼直接开始对话即可。`,
    );
  }

  /**
   * 处理 `!rename`：显式按当前绑定角色名同步官方对话标题。
   *
   * 红线：
   * - 绝不重置 `turnLayers` / `forceFullNextTurn`，绝不创建活跃回合、绝不触发 ST 生成；
   * - 桌面端（存在 Launcher 代理或 Hook 具备 LS 环境）：0-Token `block`，后台直改；
   * - 无头端且无任何官方标题通道：同样 0-Token `block`，明确告知只能手动改名。
   *   **绝不**返回 `inject`，更绝不诱导模型调用 `run_command` / 提权沙箱执行脚本
   *   （Safe Mode Route 1 已按 2026-12-01 合规要求永久下线）。
   */
  private handleRename(
    conversationId: string,
    headlessRename: { hasLsEnv: boolean },
  ): PrepareResponse {
    if (!conversationId) {
      return this.plainBlock(
        '⚠️ 当前会话尚未获得 Antigravity 会话 ID，无法同步对话标题。请等待会话建立后重试。',
      );
    }

    const conversation = this.conversationStateFor(conversationId);
    const boundCharacterName = String(conversation?.characterName ?? '').trim();
    const boundChatKey = conversation ? boundChatKeyOf(conversation) : '';
    if (!conversation || !boundCharacterName || !boundChatKey) {
      return this.plainBlock(
        '⚠️ 当前会话尚未绑定酒馆角色，无法同步对话标题。请先在酒馆打开目标角色（并发送 !init 开启桥接）后再执行 !rename。',
      );
    }

    // 桌面 Launcher 代理可用：0-Token 立即后台改名。
    if (this.hasLauncherTitleProxy()) {
      conversation.autoRenamedForChatKey = boundChatKey;
      this.pendingRenameTitles.set(conversationId, boundCharacterName);
      conversation.updatedAt = nowIso();
      this.saveState();
      void this.flushConversationRename(conversationId, boundCharacterName);
      bridgeLog(
        `rename desktop queued conversationId=${shortId(conversationId)} title=${previewText(boundCharacterName, 40)}`,
      );
      return this.withPendingRename(
        this.plainBlock(
          `✅ 已同步对话标题为「${previewText(boundCharacterName, 40)}」。`,
        ),
        conversationId,
      );
    }

    // Hook 自身具备官方 LS 环境（例如桌面端无 Launcher 场景）：交给 Hook 兜底直改。
    if (headlessRename.hasLsEnv === true) {
      conversation.autoRenamedForChatKey = boundChatKey;
      this.pendingRenameTitles.set(conversationId, boundCharacterName);
      conversation.updatedAt = nowIso();
      this.saveState();
      bridgeLog(
        `rename hook fallback queued conversationId=${shortId(conversationId)} title=${previewText(boundCharacterName, 40)}`,
      );
      return this.withPendingRename(
        this.plainBlock(
          `✅ 已请求同步对话标题为「${previewText(boundCharacterName, 40)}」。`,
        ),
        conversationId,
      );
    }

    // 无头模式（Linux CLI / 容器）且没有任何官方标题通道：
    // 合规硬化后绝不注入「让模型跑脚本」的提示词，只给 0-Token 的手动改名指引。
    bridgeLog(
      `rename headless skipped reason=no_title_channel conversationId=${shortId(conversationId)} title=${previewText(boundCharacterName, 40)}`,
    );
    return this.plainBlock(
      '⚠️ 当前无头环境没有可用的自动标题同步通道，请直接在 Antigravity 界面手动修改对话标题。',
    );
  }

  /**
   * 核查 `activeTurn` 槽位冲突（P0-3）。
   *
   * 与 `handlePrepare` 的既有语义完全一致：同会话或超期旧槽位就地清理，
   * 其它会话仍在有效期内的回合返回与旧实现逐字相同的阻断响应；无冲突返回 `null`。
   * 抽成方法是为了让每个 `await` 返回后都能复用同一份判定，避免双槽位覆盖。
   */
  private activeTurnConflict(
    conversationId: string,
    stage: string,
  ): PrepareResponse | null {
    const turn = this.activeTurn;
    if (!turn) return null;
    const sameConversation =
      !!conversationId && turn.conversationId === conversationId;
    const stale = Date.now() - turn.createdAt > STALE_TURN_MS;
    if (sameConversation || stale) {
      bridgeLog(
        `prepare reclaim slot stage=${previewText(stage, 24)} conversationId=${shortId(conversationId)} turnToken=${shortId(turn.turnToken)}`,
      );
      this.abortTurn('检测到同会话或超期旧槽位，已清理', true);
      return null;
    }
    bridgeLog(
      `prepare blocked reason=other_conversation_active stage=${previewText(stage, 24)}`,
    );
    this.recordBlockedTurnDebug(
      conversationId,
      'aborted',
      'other_conversation_active',
      Date.now(),
    );
    return this.plainBlock(
      '⚠️ 已存在其他 Antigravity 会话的活跃桥接回合，请等待该回合结束或发送「!off」后重试。',
    );
  }

  /**
   * 处理 PreInvocation 请求。
   *
   * 控制指令在任何状态下都优先处理；普通消息在关闭 / 重入 / UI 离线时直接阻断或放行，
   * 只有真正获得活跃槽位后才挂起等待 `/v1/chat/completions`。
   *
   * @param options.signal 调用方（`POST /prepare` 路由）传入的「HTTP 连接被提前掐断」
   *   信号。用户点停止时宿主会立刻杀掉 `pre-invocation.mjs`，连向 `/prepare` 的连接
   *   随之断开，本回合就永远等不到提示词：必须在挂起等待期间响应中止，释放槽位并
   *   广播 `TURN_ABORTED`。该监听只覆盖「进入挂起等待之后」的窗口，且一放行立刻卸载，
   *   绝不在正常返回 200 之后再因客户端关连接误杀 `awaiting_completion`。
   */
  async handlePrepare(
    body: Record<string, any>,
    localPort?: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<PrepareResponse> {
    // P0-3：同步占位互斥 —— 必须在任何 `await` 之前同步写入。
    //
    // 旧实现只在拿到 `activeTurn` 之前检查一次 `this.activeTurn`，而中间隔着
    // `await waitForLeaderClient`（默认 30s）与 `await waitForWritebackAck`（默认 8s）。
    // 并发 `/prepare` 会双双越过校验、在派发点互相覆盖 `this.activeTurn`：
    // 前一个 `resolvePrepare` 永不 settle（HTTP 请求挂死），它已消费的卡片暂存也丢失。
    // 这里用与 `activeTurn` 冲突完全一致的错误语义把并发请求挡在门外。
    const requestedConversationId = String(body.conversationId ?? '').trim();
    // 只在「当前根本没有活跃槽位」时才需要占位：这正是两个请求都能越过
    // `activeTurn` 校验并在异步等待后互相覆盖的唯一窗口。已有槽位时保持旧语义
    // （同会话就地回收 / 其它会话阻断），由既有 `activeTurn` 分支负责，绝不被本占位干扰。
    let claimedInFlight = false;
    if (this.activeTurn === null) {
      if (this.prepareInFlightConversationId !== null) {
        bridgeLog(
          `prepare blocked reason=prepare_in_flight conversationId=${shortId(requestedConversationId)} inflight=${shortId(this.prepareInFlightConversationId)}`,
        );
        // 串行占位冲突属于并发入口的瞬时拒绝，不计入回合遥测（避免刷屏）；
        // 真正的槽位冲突仍走下方 `activeTurnConflict` 的既有留痕路径。
        return this.plainBlock(
          '⚠️ 已存在其他 Antigravity 会话的活跃桥接回合，请等待该回合结束或发送「!off」后重试。',
        );
      }
      this.prepareInFlightConversationId = requestedConversationId;
      claimedInFlight = true;
    }
    try {
      return await this.runPrepare(body, localPort, options);
    } finally {
      // 任何异常 / 早退 / 正常派发都必须可靠释放占位，绝不能永久锁死后续 `/prepare`。
      if (claimedInFlight) this.prepareInFlightConversationId = null;
    }
  }

  /** {@link handlePrepare} 的实际实现（并发占位互斥由外层负责）。 */
  private async runPrepare(
    body: Record<string, any>,
    localPort?: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<PrepareResponse> {
    const abortSignal = options?.signal;
    this.rememberLocalPort(localPort);
    // Step 15：先按原始输入锁定本回合触发来源，后续任何分支都能如实上报。
    const prepareStartedAt = Date.now();
    const lastUserInput = String(body.lastUserInput ?? '');
    const trimmed = lastUserInput.trim();
    // 全角 `！`（U+FF01）与半角 `!` 等价：仅把**开头单个**感叹号规范化为
    // 半角，补充文本 / 正文里的原始大小写与全角标点一律原样保留。
    const normalizedInput = withLeadingHalfwidthBang(trimmed);
    const command = normalizedInput.toLowerCase();
    const conversationId = String(body.conversationId ?? '').trim();
    // 控制指令判定统一收敛到「已识别的控制指令」，绝不因为一句话以感叹号
    // 开头（例如剧情台词「！什么声音？」）就误判成命令、误消费失效提示。
    // 必须在任何状态变更（含 syncActiveConversationFromHook）之前算出。
    const goMatch = /^!go(?:\s+([\s\S]*))?$/i.exec(normalizedInput);
    const isGo = goMatch !== null;
    const isCommandInput = COMMAND_INPUT_SET.has(command) || isGo;
    // Step 13B/13C：任何携带非空会话 ID 的 /prepare 都顺手同步当前活跃会话。
    // Step 13C：即使宿主 GET 尚未到达，也必须在 0ms 内点亮 / 对齐 Edge 按钮，
    // 并立即结束 leaving 过渡窗；绝不修改会话 enabled 或绕过防串台校验。
    if (conversationId) {
      this.syncActiveConversationFromHook(conversationId, {
        isCommand: isCommandInput,
      });
    }
    // 官方对话标题透传（可选）：Hook 在有官方环境时顺带上报，这里只做只读
    // 同步与落盘，绝不参与任何绑定 / 开关判定。
    this.applyReportedConversationTitle(conversationId, body.conversationTitle);
    // 手动标题保护：Hook 明确上报官方已有用户注解时，立刻写入去重键，
    // 保证后续任何自动改名 / 摘要补改都不会覆盖玩家手动设置的标题。
    this.applyReportedTitleAnnotation(conversationId, body);

    // 容器路径解耦：Hook 侧解析出的 `<PLUGIN_DATA>` 与中性溢出缓存根目录。
    const hookPluginDataDir = String(body.hookPluginDataDir ?? '').trim();
    const hookOverflowCacheDir = String(body.hookOverflowCacheDir ?? '').trim();

    const rawInitialNumSteps = Number(body.initialNumSteps);
    const initialNumSteps =
      Number.isFinite(rawInitialNumSteps) && rawInitialNumSteps > 0
        ? Math.trunc(rawInitialNumSteps)
        : 0;

    bridgeLog(
      `prepare received conversationId=${shortId(conversationId)} inputLen=${lastUserInput.length} enabled=${isConversationBridgeEnabled(this.state, conversationId)} turnState=${this.getActiveTurnState()} invocationNum=${Number(body.invocationNum) || 0} initialNumSteps=${initialNumSteps}`,
    );

    // Step 14-Fix9：失效绑定清理后的 AGY 侧一次性提示。
    // `!status` 需要把提示展示出来（见下方分支）；其余已识别的控制指令
    // 本身就属于恢复 / 重绑 / 关闭操作，静默消费即可，绝不阻断用户操作。
    // 反例：以感叹号开头的普通台词（`！什么声音？`）绝不在此时被吞掉提示。
    if (conversationId && isCommandInput && command !== '!status') {
      this.consumeStaleNotice(conversationId);
    }

    if (command === '!init') {
      // 显式初始化：旧暂存原话已失效（层栈被重置），必须一并清理。
      this.clearDeferredInput(conversationId, 'init');
      const headlessRename = this.readHeadlessRenameHint(body);
      const response = this.withPendingRename(
        this.handleInit(conversationId, initialNumSteps, headlessRename),
        conversationId,
      );
      this.recordCommandDebug('!init', conversationId, {
        initialNumSteps,
        action: response.action,
        headless: headlessRename.hasLsEnv === false,
      });
      return {
        ...response,
        bridgeSession: isConversationBridgeEnabled(this.state, conversationId),
      };
    }

    if (command === '!rename') {
      if ((Number(body.invocationNum) || 0) > 0) return { action: 'passthrough' };
      const headlessRename = this.readHeadlessRenameHint(body);
      const response = this.handleRename(conversationId, headlessRename);
      this.recordCommandDebug('!rename', conversationId, {
        action: response.action,
        headless: headlessRename.hasLsEnv === false,
      });
      return response;
    }

    if (command === '!on') {
      const targetConversationId =
        conversationId || this.activeAgyConversationId;
      if (!targetConversationId) {
        this.state.pendingNewConversationEnabled = false;
        this.saveState();
        return this.plainBlock(
          [
            '⚠️ 当前会话尚未获得 Antigravity 会话 ID，无法开启桥接。',
            '请等待会话建立后在 Antigravity 官方输入框发送「!on」（或「!init」）。',
          ].join('\n'),
        );
      }
      // Step 13B：`!on` 是显式重绑入口，按酒馆当前聊天更新绑定。
      this.enableConversationExplicit(targetConversationId, {
        bindClients: true,
        source: 'command_on',
      });
      this.recordCommandDebug('!on', targetConversationId, { source: 'command_on' });
      return {
        ...this.withPendingRename(
          this.plainBlock(
            '✅ 已开启当前 Antigravity 会话的 Tavern 桥接。发送「!off」可关闭本会话，发送「!status」可查看状态。',
          ),
          targetConversationId,
        ),
        bridgeSession: true,
      };
    }

    if (command === '!off') {
      // 关闭会话：暂存原话与回复暂存都必须失效，绝不在重新开启后幽灵续发。
      this.clearDeferredInput(conversationId, 'off');
      if (!conversationId) {
        this.setConversationEnabled('', false);
        this.abortTurn('用户关闭了 Antigravity Tavern Bridge', true);
      } else {
        this.setConversationEnabled(conversationId, false, {
          globalOnDisable: false,
        });
        if (this.activeTurn?.conversationId === conversationId) {
          this.abortTurn('用户关闭了当前会话的 Antigravity Tavern Bridge', true);
        }
      }
      this.recordCommandDebug('!off', conversationId, {
        scope: conversationId ? 'conversation' : 'global',
      });
      return {
        ...this.plainBlock(
          '⏸ 当前会话已暂停酒馆桥接。发送「!on」或「!init」可恢复对话。',
        ),
        bridgeSession: false,
      };
    }

    if (command === '!status') {
      // Step 14-Fix9：失效绑定清理提示必须先于常规状态展示（一次性）。
      const staleNotice = this.consumeStaleNotice(conversationId);
      const statusText = this.statusMessage(conversationId);
      const statusTextMarkdown = this.statusMarkdown(conversationId);
      this.recordCommandDebug('!status', conversationId, {
        layerCount: this.conversationStateFor(conversationId)?.turnLayers?.length ?? 0,
        staleNotice: staleNotice !== null,
      });
      return {
        action: 'block',
        message: staleNotice
          ? staleNotice.message + '\n' + statusText
          : statusText,
        userMarkdown: staleNotice
          ? staleNotice.message + '\n' + statusTextMarkdown
          : statusTextMarkdown,
      };
    }

    const invocationNum = Number(body.invocationNum) || 0;

    // Step 12A：`!sync` —— 零 Token 标记下一轮全量重同步。
    if (command === '!sync') {
      if (invocationNum > 0) return { action: 'passthrough' };
      if (!conversationId) {
        return this.plainBlock(
          '⚠️ 当前会话尚未获得 Antigravity 会话 ID，无法执行「!sync」。请等待会话建立后重试。',
        );
      }
      if (!isConversationBridgeEnabled(this.state, conversationId)) {
        return this.plainBlock(
          '⚠️ 当前会话尚未开启 Tavern 桥接，无法执行「!sync」。请先在 Antigravity 官方输入框发送「!init」开启当前会话桥接。',
        );
      }

      const conversation = this.ensureConversationState(conversationId);
      const marked = markConversationForceSync(conversation);
      if (marked) {
        this.state.conversations = this.state.conversations ?? {};
        this.state.conversations[conversationId] = {
          ...conversation,
          ...marked,
        };
      }
      this.state.pendingNewConversationEnabled = false;
      this.saveState();
      this.broadcastStatus(conversationId);
      bridgeLog(
        `sync conversationId=${shortId(conversationId)} forceFullNextTurn=true layers=${conversation.turnLayers?.length ?? 0}`,
      );
      // Step 15：下一轮按 sync 来源记录（槽位分配时消费）。
      this.markTriggerSourceHint(conversationId, 'sync');

      const layerCount = conversation.turnLayers?.length ?? 0;
      this.recordCommandDebug('!sync', conversationId, {
        layerCount,
        forceFullNextTurn: true,
      });
      return this.plainBlock(
        `✅ 已标记下轮强制全量重同步：保留 ${layerCount} 层回退锚点，下一条消息将重新装配最新的酒馆预设、角色卡与世界书。`,
      );
    }

    // Step 12A：`!retry` —— 免打字重抽上一轮（用户输入绝不写入酒馆）。
    let retryTarget: RetryTargetSuccess | null = null;
    /**
     * 阶段 ①：命中的暂存原话（30 秒等待超时后登记）。
     *
     * 该原话**从未成功发送过**、也从未在酒馆落过层，因此绝不能走
     * `resolveRetryTarget` 回滚上一轮已完成的楼层，只能原样续发。
     */
    let deferredResume: DeferredUserInput | null = null;
    if (command === '!retry') {
      if (invocationNum > 0) return { action: 'passthrough' };
      if (!conversationId) {
        return this.plainBlock(
          '⚠️ 当前会话尚未获得 Antigravity 会话 ID，无法执行「!retry」。请等待会话建立后重试。',
        );
      }
      if (!isConversationBridgeEnabled(this.state, conversationId)) {
        return this.plainBlock(
          '⚠️ 当前会话尚未开启 Tavern 桥接，无法执行「!retry」。请先在 AGY 官方输入框发送「!init」开启当前会话桥接。',
        );
      }

      // 关键防误回滚：优先消费「等待超时后暂存的原话」。该原话此前从未
      // 成功发送，酒馆里根本没有它的楼层，所以绝不能回滚上一轮已完成的层。
      deferredResume = this.getValidDeferredInput(conversationId);
      if (deferredResume) {
        bridgeLog(
          `retry resume deferred conversationId=${shortId(conversationId)} inputLen=${deferredResume.userInput.length} source=${deferredResume.source} savedAt=${deferredResume.savedAt}`,
        );
        this.recordCommandDebug('!retry', conversationId, {
          deferredResume: true,
          deferredInputLength: deferredResume.userInput.length,
        });
      } else {
        const retryResult = resolveRetryTarget(
          this.conversationStateFor(conversationId),
          initialNumSteps,
        );
        if (!retryResult.ok) {
          bridgeLog(
            `retry blocked reason=no_previous_turn conversationId=${shortId(conversationId)} initialNumSteps=${initialNumSteps}`,
          );
          return this.plainBlock(
            '当前会话尚无可供重抽的上一轮发言，请先正常对话后再使用「!retry」。',
          );
        }
        retryTarget = retryResult;
        bridgeLog(
          `retry resolved conversationId=${shortId(conversationId)} targetTurn=${retryTarget.retriedTurnNumber} popped=${retryTarget.poppedLayersCount} rollbackToChatLength=${retryTarget.rollbackToChatLength} effectiveRollbackSteps=${retryTarget.effectiveRollbackSteps}`,
        );
        this.recordCommandDebug('!retry', conversationId, {
          targetTurn: retryTarget.retriedTurnNumber,
          poppedLayers: retryTarget.poppedLayersCount,
          rollbackToChatLength: retryTarget.rollbackToChatLength,
        });
      }
    }

    // Step 14-Fix7：`!go` / `!go <补充内容>` —— 人物卡意图接力。
    // 绝不把 `"!go"` 当成本轮台词：真实用户输入来自前端暂存的卡片正文，
    // 或由直发型卡片自身的 Generate 承担（triggerOnly）。
    // 补充文本必须精确保留原始大小写与全角标点（例如「！GO 顺便观察四周！」→
    // 「顺便观察四周！」），只裁掉分隔用的空白。
    const goExtraText = isGo ? String(goMatch[1] ?? '').trim() : '';
    let cardAction: {
      userInput: string;
      triggerOnly: boolean;
      fromTrigger: boolean;
    } | null = null;
    /** `!go` 消费前的原始卡片捕获（含撤回还原命中的旧层快照）。 */
    let consumedPendingAction: PendingCardAction | null = null;
    /** `!go` 消费时解析出的酒馆聊天身份（写入消费快照供撤回还原校验）。 */
    let cardActionIdentity: { characterName: string; chatId: string } | null = null;
    if (isGo) {
      if (invocationNum > 0) return { action: 'passthrough' };
      if (!conversationId) {
        return this.plainBlock(
          '⚠️ 当前会话尚未获得 Antigravity 会话 ID，无法执行「!go」接力。请等待会话建立后重试。',
        );
      }
      if (!isConversationBridgeEnabled(this.state, conversationId)) {
        return this.plainBlock(
          '⚠️ 当前会话尚未开启 Tavern 桥接，无法执行「!go」接力。请先在 AGY 输入框发送「!init」开启当前会话桥接。',
        );
      }

      // Task 18 模块 2：必须在读取 `pendingCardAction` **之前**先回收同会话的
      // 僵尸 `activeTurn`。旧回合若被锁在 `awaiting_prompt`（召回期间主控断连、
      // 页面重载等），它持有的 `consumedCardAction` 只存在于旧槽位里，
      // `pendingCardActions` 早已被消费清空；先 `abortTurn` 才能同步把卡片
      // 行动选项放回暂存，紧随其后的读取才稳定命中（根治 08:34:53 现场 Bug）。
      //
      // 只回收 `awaiting_prompt` 的死等槽位：`awaiting_completion` 表示模型正在
      // 生成，必须继续由 `TURN_COMPLETED` / `TURN_ABORTED` 正常收口，
      // 新 `!go` 按原有语义返回「尚未检测到待触发的人物卡操作」阻断。
      // 属于**其他会话**且仍在有效期内的活跃槽位绝不清理，仍然走下方
      // `other_conversation_active` 的既有拦截逻辑。
      const sameConversationTurn =
        !this.activeTurn || !conversationId
          ? null
          : this.activeTurn.conversationId === conversationId
            ? this.activeTurn
            : null;
      if (sameConversationTurn?.state === 'awaiting_prompt') {
        bridgeLog(
          `go reclaim stale slot conversationId=${shortId(conversationId)} turnToken=${shortId(sameConversationTurn.turnToken)} isCardAction=${sameConversationTurn.isCardAction === true} hasConsumedCard=${Boolean(sameConversationTurn.consumedCardAction)}`,
        );
        this.abortTurn('检测到同会话未结束旧槽位，已自动清理', true);
      }

      // Step 17：按酒馆聊天（`chatKey`）主维度查找，支持跨 AGY 会话接力：
      // 旧会话 / 未选会话态 / 桥接关闭态捕获的行动选项，只要仍在同一个酒馆
      // 聊天，新会话初始化绑定后发送 `!go` 依然能直接命中。
      const goIdentity = this.resolveConversationIdentity(conversationId);
      // 用户新点的选项 / 新写的草稿永远优先：先读暂存，读不到才回看被撤回层。
      let pendingAction = this.getPendingCardAction(conversationId, {
        characterName: goIdentity.characterName,
        chatId: goIdentity.chatId,
      });
      const restoredCardAction = pendingAction
        ? null
        : this.restoreCardActionFromRolledBackLayer(
            conversationId,
            initialNumSteps,
            goIdentity,
          );
      if (!pendingAction && restoredCardAction) pendingAction = restoredCardAction;
      if (!pendingAction) {
        bridgeLog(
          `go blocked reason=no_pending_card_action conversationId=${shortId(conversationId)}`,
        );
        return this.plainBlock(
          '当前尚未检测到待触发的人物卡操作或输入框内容。请先在 SillyTavern 中点击人物卡按钮/选项（底栏出现捕获提示后再发送 !go），或直接在 AGY 输入框发送消息。',
        );
      }
      // 消费前的**原始**捕获必须原样留存：既不含本次 `!go` 附言，也不含
      // 被拼接进层快照的 `effectiveUserInput`，撤回后才能干净地还原。
      consumedPendingAction = { ...pendingAction };
      cardActionIdentity = {
        characterName: goIdentity.characterName,
        chatId: goIdentity.chatId,
      };

      if (pendingAction.kind === 'textarea' && pendingAction.text.trim()) {
        // 情况 B：草稿型卡片 —— 用捕获到的正文（可附加补充指令）作为本轮输入。
        const effectiveCardInput = goExtraText
          ? `${pendingAction.text}\n\n${goExtraText}`
          : pendingAction.text;
        cardAction = {
          userInput: effectiveCardInput,
          triggerOnly: false,
          fromTrigger: false,
        };
        bridgeLog(
          `go prepare kind=textarea source=${pendingAction.source} textLength=${effectiveCardInput.length} extra=${goExtraText.length > 0} conversationId=${shortId(conversationId)}`,
        );
      } else {
        // 情况 C：直发型卡片 —— 前端不注入任何文本，直接以酒馆 chat 尾部触发生成。
        cardAction = {
          userInput: goExtraText,
          triggerOnly: goExtraText.length === 0,
          fromTrigger: true,
        };
        bridgeLog(
          `go prepare kind=${pendingAction.kind} source=${pendingAction.source} triggerOnly=${goExtraText.length === 0} extra=${goExtraText.length > 0} conversationId=${shortId(conversationId)}`,
        );
      }
      this.recordCommandDebug('!go', conversationId, {
        triggerOnly: cardAction?.triggerOnly === true,
        hasExtra: goExtraText.length > 0,
      });
    }

    /* ---- 并行 Swipe 判定（保留原楼层为 `1/N`、输出新回复到 `N/N`） ---- */
    // 仅当本次是 `!retry`、且没有命中「等待超时后暂存的原话」时才可能成立。
    let isParallelSwipe = false;
    if (command === '!retry' && !deferredResume && retryTarget) {
      // a) 酒馆侧点 `>` / 「重新生成」：显式 `retryMode: 'swipe'`，且末尾不是
      //    明确的用户消息（缺省视为助手楼层，兼容尚未上报新字段的旧客户端）；
      // b) AGY 侧手动撤回正好 1 层后再发 `!retry`，且酒馆末尾确为助手楼层。
      const swipeRequested =
        body.retryMode === 'swipe' && this.uiPresence.tailIsAssistant !== false;
      const manualWithdrawRetry =
        retryTarget.poppedLayersCount === 1 &&
        this.uiPresence.tailIsAssistant === true;
      isParallelSwipe = swipeRequested || manualWithdrawRetry;
    }

    const effectiveUserInput = deferredResume
      ? deferredResume.userInput
      : retryTarget
        ? retryTarget.userInput
        : cardAction
          ? cardAction.userInput
          : lastUserInput;
    const isTriggerOnly = cardAction?.triggerOnly === true;

    // 定案 6：invocationNum 为 0-based；同轮重入直接放行。
    if (invocationNum > 0) {
      return { action: 'passthrough' };
    }

    if (!trimmed) {
      return { action: 'passthrough' };
    }

    // Step 14-Fix9：失效绑定已被自动清理（通常同时关闭了会话开关）。
    // 只阻断这一次并给出明确的重新绑定指引，随后 pendingForAgy=false，
    // 后续消息绝不被永久拦截。
    if (!isCommandInput) {
      const staleNotice = this.consumeStaleNotice(conversationId);
      if (staleNotice) {
        bridgeLog(
          `prepare blocked reason=stale_binding_notice conversationId=${shortId(conversationId)} code=${staleNotice.reason} clearedAt=${staleNotice.clearedAt}`,
        );
        return this.plainBlock(staleNotice.message);
      }
    }

    // Step 13D：已因左右不一致自动暂停的会话，普通消息必须返回包含具体
    // 绑定目标（角色名 / 聊天 ID）的 0 Token 纯文本提示，而不是静默放行。
    // 用户手动关闭会清除 pausedByMismatch，绝不进入本分支。
    const pausedConversation = this.conversationStateFor(conversationId);
    if (pausedConversation?.pausedByMismatch === true) {
      // P1-1：暂停早退前先释放本会话的陈旧槽位。旧实现直接 return，
      // 若上一轮被锁在 `awaiting_prompt`（召回期间断连等），槽位会一直占着
      // 并让用户手动恢复后仍然收到 `other_conversation_active`。
      const staleTurn = this.activeTurn;
      if (
        staleTurn &&
        staleTurn.conversationId === conversationId &&
        staleTurn.state === 'awaiting_prompt'
      ) {
        bridgeLog(
          `prepare reclaim paused slot conversationId=${shortId(conversationId)} turnToken=${shortId(staleTurn.turnToken)}`,
        );
        this.abortTurn('会话已暂停，清理陈旧桥接槽位', true);
      }
      // Step 14-Fix9：暂停态下先保守确认原绑定的酒馆聊天文件是否还在；
      // 只有聊天目录完整扫描确认缺失时才清理失效绑定，绝不误删。
      if (
        this.clearStaleChatBindingIfMissing(conversationId, pausedConversation)
      ) {
        const staleNotice = this.consumeStaleNotice(conversationId);
        bridgeLog(
          `prepare blocked reason=stale_binding_notice conversationId=${shortId(conversationId)} code=chat_missing stage=paused`,
        );
        return this.plainBlock(
          staleNotice ? staleNotice.message : buildPrepareMismatchMessage(pausedConversation),
        );
      }
      bridgeLog(
        `prepare blocked reason=paused_by_mismatch conversationId=${shortId(conversationId)} bound=${boundChatKeyLog(pausedConversation)}`,
      );
      return {
        ...this.plainBlock(buildPrepareMismatchMessage(pausedConversation)),
        bridgeSession: true,
        pausedByMismatch: true,
      };
    }

    // Step 2.2：通用 pendingBind 预约开档 —— 仅在捕获全新会话（initialNumSteps <= 1）
    // 且该会话尚无历史回合时一次性认领，写入正式绑定并走首轮全量注入；
    // 未预约或已有历史的开发会话零开销直通放行。
    if (!isConversationBridgeEnabled(this.state, conversationId)) {
      const armed = this.getActivePendingBind();
      const existingConv = this.conversationStateFor(conversationId);
      const isFreshSession =
        !isCommandInput &&
        conversationId.length > 0 &&
        initialNumSteps <= 1 &&
        !(existingConv && Number(existingConv.totalTurns ?? 0) > 0) &&
        !(existingConv?.turnLayers && existingConv.turnLayers.length > 0);
      if (armed && isFreshSession) {
        this.pendingBind = null;
        const chatKey = buildChatKey(armed.charName, armed.chatId);
        this.state.conversations = this.state.conversations ?? {};
        this.state.conversations[conversationId] = {
          chatKey,
          characterName: armed.charName,
          chatId: armed.chatId,
          enabled: true,
          pausedByMismatch: false,
          forceFullNextTurn: true,
          totalTurns: 0,
          turnsSinceRefresh: 0,
          lastFullInjectTurn: 0,
          lastInitialNumSteps: 0,
          injectedSystemHashes: [],
          turnLayers: [],
          updatedAt: new Date().toISOString(),
        };
        this.state.enabled = syncBridgeStateEnabled(this.state);
        this.activeAgyConversationId = conversationId;
        this.leftDeparted = false;
        this.saveState();
        this.bindConversationClients(conversationId);
        this.broadcastStatus(conversationId, conversationId);
        bridgeLog(
          `pendingBind claimed conversationId=${shortId(conversationId)} target=${formatChatKeyLog(chatKey)} initialNumSteps=${initialNumSteps}`,
        );
      } else {
        return { action: 'passthrough', bridgeSession: false };
      }
    }

    let leader = this.selectLeaderClient(conversationId);

    // 阶段 ①（方案 A）：有在线前端时 0ms 走原路径，电脑体验零变化；
    // 只有在无在线前端且显式开启短等（生产默认 30 秒）时才挂起等待。
    if (!leader && this.uiWaitTimeoutMs > 0) {
      bridgeLog(
        `prepare waiting for ui client conversationId=${shortId(conversationId)} timeoutMs=${this.uiWaitTimeoutMs} isGo=${isGo}`,
      );
      await this.waitForLeaderClient(
        conversationId,
        this.uiWaitTimeoutMs,
        options.signal,
      );
      // 用户点停止（AbortSignal）后必须立刻放弃本轮，绝不写入暂存原话。
      if (options.signal?.aborted === true) {
        bridgeLog(
          `prepare aborted while waiting for ui conversationId=${shortId(conversationId)}`,
        );
        return this.plainBlock('⚠️ 已取消等待酒馆面板上线。本轮未消耗模型调用。');
      }
      leader = this.selectLeaderClient(conversationId);
      // P0-3：等待期间可能已有其它 `/prepare` 抢到槽位。返回后必须复查，
      // 绝不能因为跨过 await 就盲目继续覆盖 `this.activeTurn`。
      const conflicting = this.activeTurnConflict(conversationId, 'wait_ui');
      if (conflicting) return conflicting;
    }

    if (!leader) {
      // 阶段 ①：短等超时仍无前端 —— 暂存原话供 `!retry` 续发（`!go` 例外）。
      if (this.uiWaitTimeoutMs > 0) {
        const lanHint = this.formatLanHint();
        const waitedSeconds = Math.round(this.uiWaitTimeoutMs / 1000);
        if (isGo) {
          // Case 3E：`!go` 必须严格保持既有 `pendingCardAction` 不被消费，
          // 引导用户打开酒馆后重新发送 `!go` 即可接力。
          bridgeLog(
            `prepare blocked reason=ui_wait_timeout_go conversationId=${shortId(conversationId)} waitMs=${this.uiWaitTimeoutMs}`,
          );
          this.recordBlockedTurnDebug(
            conversationId,
            'aborted',
            'ui_wait_timeout_card_action',
            prepareStartedAt,
          );
          return this.plainBlock(
            `⚠️ SillyTavern 面板未连接（已等待 ${waitedSeconds} 秒仍未检测到酒馆页面上线，已保留刚才捕获的卡片操作）。请先在酒馆页面打开目标角色${lanHint}，打开后重新发送「!go」即可接力。`,
          );
        }
        const resumeInput = effectiveUserInput;
        const deferredSource: DeferredUserInput['source'] = deferredResume
          ? 'retry'
          : cardAction
            ? 'card_action'
            : 'message';
        if (resumeInput.trim().length > 0) {
          const deferred = this.rememberDeferredInput(
            conversationId,
            resumeInput,
            deferredSource,
          );
          bridgeLog(
            `prepare deferred input conversationId=${shortId(conversationId)} inputLen=${resumeInput.length} expiresAt=${deferred.expiresAt} source=${deferredSource}`,
          );
        }
        this.recordBlockedTurnDebug(
          conversationId,
          'aborted',
          'ui_wait_timeout',
          prepareStartedAt,
        );
        return this.plainBlock(
          `⚠️ SillyTavern 面板未连接（已等待 ${waitedSeconds} 秒仍未检测到酒馆页面上线，已暂存你刚才这条消息，保留 ${this.deferredInputTtlMinutes()} 分钟）。请先在酒馆页面打开目标角色${lanHint}，打开后发送「!retry」即可直接续发，无需重写。`,
        );
      }
      bridgeLog('prepare blocked reason=no_ui_client');
      this.recordBlockedTurnDebug(
        conversationId,
        'aborted',
        'no_ui_client',
        prepareStartedAt,
      );
      return this.plainBlock(
        '⚠️ SillyTavern 面板未连接。请先打开 SillyTavern 页面，等待页面与 Antigravity Tavern Bridge 扩展加载完成后再发送。',
      );
    }

    bridgeLog(
      `prepare leader clientId=${shortId(leader.clientId)} conversationId=${shortId(conversationId)} hostBound=${leader.hostBound} visible=${leader.visible} hasOpenChat=${leader.hasOpenChat} apiConnected=${leader.apiConnected} generating=${leader.generating}`,
    );

    const identity = this.resolveConversationIdentity(conversationId, leader.clientId);

    if (this.activeTurn) {
      const sameConversation =
        !!conversationId && this.activeTurn.conversationId === conversationId;
      const stale = Date.now() - this.activeTurn.createdAt > STALE_TURN_MS;
      if (sameConversation || stale) {
        this.abortTurn('检测到同会话或超期旧槽位，已清理', true);
      } else {
        bridgeLog('prepare blocked reason=other_conversation_active');
        this.recordBlockedTurnDebug(
          conversationId,
          'aborted',
          'other_conversation_active',
          prepareStartedAt,
        );
        return this.plainBlock(
          '⚠️ 已存在其他 Antigravity 会话的活跃桥接回合，请等待该回合结束或发送「!off」后重试。',
        );
      }
    }

    // Step 13B：派发前二次防串台兜底（酒馆心跳可能尚未到达服务端）。
    // 已绑定会话必须与 leader 上报的当前酒馆聊天严格一致；不一致立即自动暂停，
    // 返回 0 Token 纯文本阻断，绝不派发 PREPARE_TURN。
    const bindingConversation = this.conversationStateFor(conversationId);
    const boundKey = boundChatKeyOf(bindingConversation);
    if (boundKey && leader.lastHeartbeatAt > 0) {
      const leaderKey = this.clientChatKey(leader);
      if (leaderKey !== boundKey) {
        // Step 14-Fix9：绑定聊天文件确认不存在时直接清理失效绑定，
        // 不再继续暂停 / 反复派发防串台提示。
        if (
          this.clearStaleChatBindingIfMissing(conversationId, bindingConversation)
        ) {
          const staleNotice = this.consumeStaleNotice(conversationId);
          bridgeLog(
            `prepare blocked reason=stale_binding_notice conversationId=${shortId(conversationId)} code=chat_missing stage=binding`,
          );
          return this.plainBlock(
            staleNotice
              ? staleNotice.message
              : buildPrepareMismatchMessage(bindingConversation),
          );
        }
        this.pauseConversationByMismatch(conversationId, 'prepare');
        bridgeLog(
          `prepare blocked reason=binding_mismatch conversationId=${shortId(conversationId)} bound=${formatChatKeyLog(boundKey)} leader=${formatChatKeyLog(leaderKey)}`,
        );
        this.recordBlockedTurnDebug(
          conversationId,
          'aborted',
          'binding_mismatch',
          prepareStartedAt,
        );
        return this.plainBlock(
          buildPrepareMismatchMessage(bindingConversation),
        );
      }
    }

    // 任意深度回退：必须在派发 PREPARE_TURN 之前算出目标聊天长度，
    // 让酒馆在写入新用户消息之前先截断到第 K 层。
    const conversation = this.conversationStateFor(conversationId);
    const rollbackSteps = retryTarget
      ? retryTarget.effectiveRollbackSteps
      : initialNumSteps;
    const rollbackPlan = computeTurnRollback(
      conversation?.turnLayers,
      rollbackSteps,
    );
    let rollbackToChatLength = rollbackPlan.rollbackToChatLength;
    let poppedLayerCount = rollbackPlan.poppedLayers.length;
    /**
     * 情况 C：AGY 撤回了栈顶 1 层，但玩家在酒馆里选中了该轮的历史 swipe
     * （如 `2/3`）继续发下一句 —— 绝不删酒馆楼层，改为补回所选版本正文。
     */
    let preserveSwipedTopLayer = false;

    if (retryTarget && isParallelSwipe) {
      // 并行 Swipe：酒馆楼层总数根本没增加（原楼层保留为 `1/N`，新回复写到
      // `N/N`），因此**绝不下发**任何截断目标；层栈侧仍按栈顶旧层步数弹出，
      // 由 diff 引擎释放该层的世界书增量并重建新栈顶层。
      rollbackToChatLength = null;
      poppedLayerCount = rollbackPlan.poppedLayers.length;
      if (conversation?.pendingRollbackChatLength !== undefined) {
        conversation.pendingRollbackChatLength = undefined;
        conversation.updatedAt = nowIso();
        this.saveState();
      }
      bridgeLog(
        `prepare parallel swipe conversationId=${shortId(conversationId)} initialNumSteps=${initialNumSteps} rollbackSteps=${rollbackSteps} popped=${poppedLayerCount} previousSwipeCount=${Math.max(0, Math.trunc(Number((conversation?.turnLayers ?? [])[(conversation?.turnLayers ?? []).length - 1]?.swipeCount) || 0))} rollbackToChatLength=none`,
      );
    } else if (retryTarget) {
      // `!retry`：取「目标层开始前游标」与「被中止回合待清理游标」的较小值，
      // 确保上一轮旧回复及任何 1-to-N 插件召回楼层一并清干净。
      const candidates: number[] = [retryTarget.rollbackToChatLength];
      const pending = conversation?.pendingRollbackChatLength;
      if (
        typeof pending === 'number' &&
        Number.isFinite(pending) &&
        pending >= 0
      ) {
        candidates.push(Math.trunc(pending));
      }
      rollbackToChatLength = Math.max(0, Math.min(...candidates));
      poppedLayerCount = Math.max(
        poppedLayerCount,
        retryTarget.poppedLayersCount,
      );
      if (conversation) {
        conversation.pendingRollbackChatLength = undefined;
        conversation.updatedAt = nowIso();
        this.saveState();
      }
      bridgeLog(
        `prepare retry rollback conversationId=${shortId(conversationId)} initialNumSteps=${initialNumSteps} rollbackSteps=${rollbackSteps} popped=${poppedLayerCount} rollbackToChatLength=${rollbackToChatLength}`,
      );
    } else if (rollbackPlan.poppedLayers.length > 0) {
      // 回退优先级：最早被弹出层的浏览器游标 > 被中止回合的待清理游标。
      if (conversation?.pendingRollbackChatLength !== undefined) {
        conversation.pendingRollbackChatLength = undefined;
        conversation.updatedAt = nowIso();
        this.saveState();
      }
      bridgeLog(
        `prepare rollback conversationId=${shortId(conversationId)} initialNumSteps=${initialNumSteps} popped=${rollbackPlan.poppedLayers.length} surviving=${rollbackPlan.survivingLayers.length} rollbackToChatLength=${rollbackPlan.rollbackToChatLength}`,
      );
      // 情况 C：AGY 只撤回了栈顶 1 层，且玩家在酒馆里选中了该轮的历史 swipe
      // （末尾助手楼层的 `swipe_id < swipe_count - 1`）。此时酒馆里的楼层必须
      // 原样保留，改为补回所选版本正文并释放栈顶层增量哈希。
      const effectiveTailSwipeCount = this.readEffectiveTailSwipe(
        body,
        'tailSwipeCount',
      );
      const effectiveTailSwipeIndex = this.readEffectiveTailSwipe(
        body,
        'tailSwipeIndex',
      );
      const poppedTop = rollbackPlan.poppedLayers[0];
      if (
        !retryTarget &&
        !isGo &&
        rollbackPlan.poppedLayers.length === 1 &&
        ((Number(poppedTop?.swipeCount) || 0) > 0 ||
          effectiveTailSwipeCount > 1) &&
        effectiveTailSwipeCount > 1 &&
        effectiveTailSwipeIndex >= 0 &&
        effectiveTailSwipeIndex < effectiveTailSwipeCount - 1
      ) {
        preserveSwipedTopLayer = true;
        rollbackToChatLength = null;
        bridgeLog(
          `prepare case_c selected historical swipe conversationId=${shortId(conversationId)} initialNumSteps=${initialNumSteps} swipeCount=${effectiveTailSwipeCount} swipeIndex=${effectiveTailSwipeIndex} poppedSwipeCount=${Math.max(0, Math.trunc(Number(poppedTop?.swipeCount) || 0))} rollbackToChatLength=none`,
        );
      }
    } else if (
      conversation &&
      conversation.pendingRollbackChatLength !== undefined
    ) {
      // Step 11.6：上一回合已开始生成但被中止，层栈没有对应快照；
      // 下次发送前必须把酒馆里半成品用户消息 / 插件楼层清掉。
      const pending = Number(conversation.pendingRollbackChatLength);
      rollbackToChatLength =
        Number.isFinite(pending) && pending >= 0 ? Math.trunc(pending) : null;
      conversation.pendingRollbackChatLength = undefined;
      conversation.updatedAt = nowIso();
      this.saveState();
      if (rollbackToChatLength !== null) {
        bridgeLog(
          `prepare pending rollback conversationId=${shortId(conversationId)} initialNumSteps=${initialNumSteps} rollbackToChatLength=${rollbackToChatLength}`,
        );
      }
    }
    /* ---- 模块 4：双阶段顺序防乱 ---- */
    // 必须在派发新一轮 PREPARE_TURN 之前完成：否则酒馆里会先写进新的用户
    // 消息，上一轮已生成但尚未写回的 AI 回复就再也插不回正确位置。
    if (this.recoveryEnabled && this.state.pendingWritebacks?.[conversationId]) {
      const isRollbackTurn = poppedLayerCount > 0 || retryTarget !== null;
      if (isRollbackTurn) {
        // 本轮属于撤回 / 回退：被撤回的回复绝不能复活写回，直接丢弃暂存。
        this.clearPendingWriteback(conversationId, 'rollback');
        this.notifyWritebackAckWaiters(conversationId);
        bridgeLog(
          `pending writeback dropped reason=rollback conversationId=${shortId(conversationId)} popped=${poppedLayerCount}`,
        );
      } else {
        // 正常前进的新一轮：若 leader 当前聊天匹配（或刚重连 SSE 尚未发首拍心跳，
        // 前端 handleTurnCompleted 同样会严格校验聊天身份防误写），先补推上一楼并等待 ACK。
        const pendingWriteback = this.validPendingWriteback(conversationId);
        if (pendingWriteback) {
          const canDeliverForFlush =
            this.pendingWritebackMatchesClient(pendingWriteback, leader) ||
            (leader.lastHeartbeatAt === 0 && leader.generating !== true);
          if (canDeliverForFlush) {
            this.deliverPendingWriteback(leader, pendingWriteback, 'prepare_flush');
            const acked = await this.waitForWritebackAck(
              conversationId,
              this.writebackFlushTimeoutMs,
              options.signal,
            );
            if (options.signal?.aborted === true) {
              bridgeLog(
                `prepare aborted while awaiting writeback ack conversationId=${shortId(conversationId)}`,
              );
              return this.plainBlock(
                '⚠️ 已取消等待上一楼补写回。本轮未消耗模型调用。',
              );
            }
            if (!acked) {
              bridgeLog(
                `prepare writeback flush timeout conversationId=${shortId(conversationId)}`,
              );
            }
            // P0-3：跨过 await 后复查槽位，杜绝并发 / 陈旧结账造成的双槽位覆盖。
            const conflicting = this.activeTurnConflict(conversationId, 'wait_writeback');
            if (conflicting) return conflicting;
          } else {
            bridgeLog(
              `prepare writeback flush skipped reason=chat_mismatch conversationId=${shortId(conversationId)} entryChat=${formatChatKeyLog(
                buildChatKey(pendingWriteback.characterName, pendingWriteback.chatId),
              )}`,
            );
          }
          // 保持严格顺序：上一楼 AI 回复 -> 新一轮用户消息。
        }
      }
    }

    // Item 4：AGY `/compact` 自动检测 —— 新 `CHECKPOINT` 出现时必须让
    // 本轮走 Mode A 全量无损重建，把当前完整预设 / 世界书 / 数据库召回 /
    // 近期对话重新注入压缩后的 AGY 上下文。
    const compaction = this.detectCompactionRebuild(
      conversationId,
      conversation,
      body,
      initialNumSteps,
    );
    const effectiveConversation = compaction.state ?? conversation;
    if (compaction.triggered) {
      const previousAnchor = conversation as
        | CompactionAwareConversationState
        | undefined;
      bridgeLog(
        `compaction detected conversationId=${shortId(conversationId)} latestId=${previewText(compaction.latestCompactionId, 40)} prevId=${previewText(previousAnchor?.lastSeenCompactionId ?? 'none', 40)} count=${compaction.compactionCount} prevCount=${Math.max(0, Math.trunc(Number(previousAnchor?.lastSeenCompactionCount) || 0))} action=full_rebuild`,
      );
      this.recordDebugEvent({
        level: 'info',
        category: 'turn',
        event: 'compaction_detected_full_rebuild',
        conversationId,
        summary: '检测到 AGY 上下文压缩，本轮强制全量无损重建',
        details: {
          reason: 'compaction_detected',
          compactionCount: compaction.compactionCount,
          previousCompactionCount: Math.max(
            0,
            Math.trunc(
              Number(
                (conversation as CompactionAwareConversationState | undefined)
                  ?.lastSeenCompactionCount,
              ) || 0,
            ),
          ),
          hadSyncedState: compaction.hadSyncedState,
          previousLayers: Math.max(
            0,
            Array.isArray(conversation?.turnLayers)
              ? conversation.turnLayers.length
              : 0,
          ),
        },
      });
    }

    const expectedMode = predictDiffMode(
      effectiveConversation,
      identity.characterName,
      identity.chatId,
      false,
      rollbackSteps,
    );
    // 重建轮的完整对话必须重新下发：清空本轮回退目标，避免把压缩后的
    // AGY 上下文再按旧层栈截断（旧 `initialNumSteps` 锚点已随压缩失效）。
    if (compaction.triggered) {
      rollbackToChatLength = null;
      poppedLayerCount = 0;
    }

    // 人物卡意图消费（Step 14-Fix7）：只有真正走到派发点才清空暂存，
    // 前面任何提前阻断（无 UI / 防串台 / 其他会话活跃）都不会误丢用户刚
    // 捕获的卡片内容；普通消息 / `!retry` 同样在此清理过期暂存。
    // Step 17：连带清理该酒馆聊天名下的所有残留条目（含旧 AGY 会话槽位），
    // 保证同一份卡片正文绝不会被二次触发。
    this.clearPendingCardAction(conversationId, {
      characterName: identity.characterName,
      chatId: identity.chatId,
    });

    // 阶段 ①：只有真正拿到 leader 且即将派发 PREPARE_TURN 时才消费暂存原话。
    // `!retry` 命中的暂存原话在此删除；普通新消息成功派发同样清理旧暂存。
    this.clearDeferredInput(conversationId, deferredResume ? 'retry_dispatched' : 'new_turn');

    const turnStartedAt = Date.now();
    const turnTriggerSource = this.consumeTriggerSourceHint(conversationId);
    const turn: ActiveTurn = {
      turnToken: crypto.randomBytes(16).toString('hex'),
      conversationId,
      leaderClientId: leader.clientId,
      userInput: effectiveUserInput,
      state: 'awaiting_prompt',
      createdAt: turnStartedAt,
      chatId: identity.chatId,
      characterName: identity.characterName,
      initialNumSteps,
      poppedLayers: poppedLayerCount,
      rollbackToChatLength,
      ...(retryTarget
        ? {
            isRetry: true,
            effectiveUserInput: retryTarget.userInput,
            retryRollbackSteps: retryTarget.effectiveRollbackSteps,
            // 连续点 `>` 3 次、10 次都能取回**原**用户台词（绝不是 "!retry"）。
            retryOriginalUserInput: retryTarget.userInput,
          }
        : {}),
      ...(isParallelSwipe
        ? {
            isParallelSwipe: true,
            previousSwipeCount: Math.max(
              0,
              Math.trunc(
                Number(
                  (conversation?.turnLayers ?? [])[
                    (conversation?.turnLayers ?? []).length - 1
                  ]?.swipeCount,
                ) || 0,
              ),
            ),
          }
        : {}),
      ...(preserveSwipedTopLayer ? { preserveSwipedTopLayer: true } : {}),
      ...(cardAction
        ? {
            isCardAction: true,
            effectiveUserInput: cardAction.userInput,
            ...(cardAction.fromTrigger ? { isCardActionTrigger: true } : {}),
            ...(cardAction.triggerOnly ? { isTriggerOnly: true } : {}),
          }
        : {}),
      ...(consumedPendingAction
        ? { consumedCardAction: this.cloneConsumedCardAction(consumedPendingAction, cardActionIdentity) }
        : {}),
      pendingConversationState: null,
      diffMode: null,
      promptTimer: null,
      disconnectAbortTimer: null,
      resolvePrepare: null,
      pendingCompletion: null,
      turnStartedAt,
      triggerSource: turnTriggerSource,
      promptReceivedAt: null,
      completeReceivedAt: null,
      writebackDoneAt: null,
      overflowChunksRead: 0,
      overflowChunksReadHits: 0,
      debugRecordId: null,
      compactionLatestId: compaction.latestCompactionId,
      compactionCount: compaction.compactionCount,
      compactionRebuild: compaction.triggered,
      ...(hookPluginDataDir ? { hookPluginDataDir } : {}),
      ...(hookOverflowCacheDir ? { hookOverflowCacheDir } : {}),
    };
    this.activeTurn = turn;

    const payload: PrepareTurnPayload = {
      conversationId,
      userInput: effectiveUserInput,
      turnToken: turn.turnToken,
      mode: expectedMode,
      ...(isTriggerOnly ? { triggerOnly: true } : {}),
      ...(isParallelSwipe ? { generateMode: 'swipe' as const } : {}),
      ...(rollbackToChatLength !== null
        ? {
            rollbackToChatLength,
            poppedLayers: poppedLayerCount,
          }
        : {}),
    };
    // 单主节点路由：仅主客户端执行本轮，其余面板保持静默。
    this.sendToClient(leader, 'PREPARE_TURN', payload);
    bridgeLog(
      `prepare dispatched clientId=${shortId(leader.clientId)} turnToken=${shortId(turn.turnToken)} expectedMode=${expectedMode} initialNumSteps=${initialNumSteps} isCardAction=${cardAction !== null} triggerOnly=${isTriggerOnly}`,
    );

    return await new Promise<PrepareResponse>((resolve) => {
      /**
       * 收口：无论走到哪个分支，都必须先卸掉提前中止监听再 resolve。
       *
       * 这样 `/prepare` 正常写出 200 JSON 之后 Hook 进程退出、连接关闭时，
       * 绝不会再触发中止，让已放行并进入 `awaiting_completion` 的回合被误杀。
       */
      const settle = (response: PrepareResponse): void => {
        detachAbortListener();
        resolve(this.withPendingRename(response, conversationId));
      };
      turn.resolvePrepare = settle;

      /**
       * 只在本次回合「进入挂起等待之后」挂载提前中止监听。
       *
       * 挂载点刻意放在这里而不是函数入口：控制指令、早退阻断等同步分支
       * 立即返回，既不会留下任何监听器，也绝不会因为一个早已结束的连接
       * 误中止其它回合。回调里再次精准校验 turnToken 与状态，确保本回合
       * 已被替换（新 turnToken）或已进入 `awaiting_completion` 时绝不误杀。
       */
      const detachAbortListener = (): void => {
        if (!abortSignal) return;
        try {
          abortSignal.removeEventListener('abort', onAbort);
        } catch {
          // 信号对象不可用时安全忽略。
        }
      };
      const onAbort = (): void => {
        detachAbortListener();
        if (this.activeTurn !== turn || turn.state !== 'awaiting_prompt') return;
        bridgeLog(
          `prepare aborted by client disconnect turnToken=${shortId(turn.turnToken)} conversationId=${shortId(conversationId)}`,
        );
        this.abortTurn('AGY 已中止本轮请求', true);
      };

      if (abortSignal) {
        if (abortSignal.aborted === true) {
          // 连接在挂起等待之前就已掐断：立即释放槽位，绝不空等提示词。
          onAbort();
          return;
        }
        try {
          abortSignal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // 信号对象不可用时安全忽略。
        }
      }

      // W1-NoTimeout：`promptTimeoutMs === 0`（默认）时绝不创建任何定时器，
      // 槽位只由 ST 正常放行 / 前端 reportTurnError（含 AbortError）/
      // 用户取消来结束，避免桥接侧与数据库自身超时双重限制互相冲突。
      if (!(this.promptTimeoutMs > 0)) return;
      turn.promptTimer = setTimeout(() => {
        if (this.activeTurn !== turn || turn.state !== 'awaiting_prompt') return;
        bridgeLog(
          `prompt timeout after ${this.promptTimeoutMs}ms turnToken=${shortId(turn.turnToken)} conversationId=${shortId(conversationId)}`,
        );
        this.activeTurn = null;
        turn.resolvePrepare = null;
        this.settleTurnDebug(turn, 'timeout', {
          errorReason: 'prompt_timeout',
        });
        // Task 18 模块 2：超时分支必须与 `abortTurn()` 保持完全一致的收尾顺序：
        // 先记录被中止回合的回退游标，再广播 `TURN_ABORTED`，最后把被 `!go`
        // 消费的卡片行动选项放回暂存（`restoreConsumedCardActionIfEmpty`
        // 内部还会广播一次 STATUS_UPDATE 点亮底栏捕获条）。
        this.rememberAbortedTurnRollback(turn);
        this.broadcast('TURN_ABORTED', {
          conversationId,
          reason: '等待 SillyTavern 拼装提示词超时',
        });
        this.restoreConsumedCardActionIfEmpty(turn, 'prompt_timeout');
        settle(
          this.plainBlock(
            `⏱ SillyTavern 未能在 ${Math.round(this.promptTimeoutMs / 1000)} 秒内拼装提示词（可能正忙或扩展未响应）。本轮未消耗模型调用，请稍后重试。`,
          ),
        );
      }, this.promptTimeoutMs);
    });
  }

  /* ------------------------------------------------------------------ *
   * Item 4：AGY `/compact` 自动检测 → 全量无损重建
   * ------------------------------------------------------------------ */

  /**
   * 读取 `/prepare` 请求体中的压缩锚点字段（Worker 1 透传）。
   *
   * 只接受非空字符串 / 有限非负整数，任何脏值一律降级为「未上报」，
   * 绝不因为宿主新增字段缺失而影响既有 `/prepare` 行为。
   */
  private readCompactionAnchor(body: Record<string, any>): {
    latestCompactionId: string;
    compactionCount: number;
  } {
    const rawId =
      body?.latestCompactionId ??
      body?.latest_compaction_id ??
      body?.latestCheckpointId;
    const latestCompactionId =
      typeof rawId === 'string' && rawId.trim().length > 0
        ? rawId.trim().slice(0, 200)
        : '';
    const rawCount = Number(
      body?.compactionCount ?? body?.compaction_count ?? body?.checkpointCount,
    );
    const compactionCount =
      Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 0;
    return { latestCompactionId, compactionCount };
  }

  /**
   * 判定本轮是否需要因 `/compact` 触发全量无损重建（Item 4）。
   *
   * 触发条件（精准且绝不误伤首轮）：
   * 1. 本次 `/prepare` 带有非空 `latestCompactionId` 或 `compactionCount > 0`；
   * 2. 该会话此前**已有已同步状态**（`injectedSystemHashes` 非空或
   *    `totalTurns > 0`）—— 全新会话首轮本来就走 Mode A，无需额外重置；
   * 3. `latestCompactionId` 与已持久化的 `lastSeenCompactionId` 不同
   *    （含「本来是 `undefined`、刚刚第一次发生压缩」的情形）。
   *
   * 触发动作：清空该会话的已注入哈希并把层栈折叠为「保留回退游标但
   * 哈希归零」的全量重建态，使本轮 `buildDiffPrompt` 必然返回 `mode === 'full'`，
   * 从而让酒馆把当前完整的预设 / 世界书 / 数据库召回与近期对话无损重新注入。
   *
   * 关键：**绝不**在此提交 `lastSeenCompactionId`。该字段只允许在
   * `/complete` 成功落盘时提交，确保中途 abort / 取消 / 回滚后重试仍会重建。
   */
  private detectCompactionRebuild(
    conversationId: string,
    conversation: ConversationPromptState | undefined,
    body: Record<string, any>,
    initialNumSteps: number,
  ): {
    triggered: boolean;
    latestCompactionId: string;
    compactionCount: number;
    hadSyncedState: boolean;
    state: ConversationPromptState | undefined;
  } {
    const { latestCompactionId, compactionCount } =
      this.readCompactionAnchor(body);
    const previous = conversation as CompactionAwareConversationState | undefined;
    const hashes = Array.isArray(previous?.injectedSystemHashes)
      ? previous.injectedSystemHashes
      : [];
    const totalTurns = Math.max(0, Math.trunc(Number(previous?.totalTurns) || 0));
    const hadSyncedState = hashes.length > 0 || totalTurns > 0;
    const prevLastSeenId = String(previous?.lastSeenCompactionId ?? '').trim();
    const prevLastSeenCount = Math.max(
      0,
      Math.trunc(Number(previous?.lastSeenCompactionCount) || 0),
    );
    const hasCheckpoint = latestCompactionId.length > 0 || compactionCount > 0;
    // 有稳定 ID 时按 ID 比对（含「首次出现」）；只有计数时按计数递增判定，
    // 绝不因为缺 ID 就每轮重复重建。
    const anchorChanged = latestCompactionId
      ? latestCompactionId !== prevLastSeenId
      : compactionCount > prevLastSeenCount;
    const triggered = hasCheckpoint && hadSyncedState && anchorChanged;

    if (!triggered) {
      return {
        triggered: false,
        latestCompactionId,
        compactionCount,
        hadSyncedState,
        state: conversation,
      };
    }

    const state = this.resetConversationForCompaction(
      conversationId,
      initialNumSteps,
    );
    return {
      triggered: true,
      latestCompactionId,
      compactionCount,
      hadSyncedState,
      state,
    };
  }

  /**
   * 把会话状态重置为「本轮必然全量重建」的形态（Item 4）。
   *
   * - 清空 `injectedSystemHashes` 与全部 `turnLayers`：`/compact` 后 AGY 的
   *   transcript 步数锚点已整体重写，旧层栈的回退游标不再可靠；
   * - 置 `forceFullNextTurn = true`，保证 `predictDiffMode` / `buildDiffPrompt`
   *   本轮必然走 Mode A 全量；
   * - `totalTurns` 刻意保留，作为「本会话此前已同步过」的判据。
   *
   * 绝不修改 `lastSeenCompactionId` / `lastSeenCompactionCount`：它们只允许
   * 在 `/complete` 成功落盘时由 {@link commitCompactionAnchor} 提交。
   */
  private resetConversationForCompaction(
    conversationId: string,
    initialNumSteps: number,
  ): ConversationPromptState {
    const conversation = this.ensureConversationState(conversationId);
    // 与 `!init` 同一语义：压缩后 AGY 的步数锚点已整体重写，旧层栈不再可靠。
    // 必须清空哈希与全部回退层，让本轮 `buildDiffPrompt` 以
    // `baseDialogue = 当前完整酒馆历史` 重建「第 1 层」，从而实现无损全量。
    conversation.injectedSystemHashes = [];
    conversation.turnLayers = [];
    // `totalTurns` 必须保留：它同时承担「该会话此前已同步过」的判据，
    // 清零会让「重建轮中途 abort」后的重试被误判成首轮连接而漏记遥测。
    // 真正落盘时由 `layerStackStats` 从新层栈重新推导。
    conversation.turnsSinceRefresh = 0;
    conversation.lastFullInjectTurn = 0;
    conversation.lastInitialNumSteps = Math.max(
      0,
      Math.trunc(Number(initialNumSteps) || 0),
    );
    conversation.pendingRollbackChatLength = undefined;
    // 双保险：即使层栈被其它路径补齐，也强制本轮走 Mode A 全量。
    conversation.forceFullNextTurn = true;
    conversation.updatedAt = nowIso();
    this.state.conversations = this.state.conversations ?? {};
    this.state.conversations[conversationId] = conversation;
    this.saveState();
    return conversation;
  }

  /**
   * 对本轮最终 `systemMessage` 施加 Prompt 溢出防护（Step 14-Fix8）。
   *
   * 未超限时原样返回（0 目录、0 文件写入）；超限时把中段无损分片落盘到
   * `<PLUGIN_DATA>/prompt-overflow/<safeConvId>/`，并把内联消息严格收敛到
   * `<= DEFAULT_MAX_INLINE_BYTES` 字节。
   *
   * 容器解耦（Batch N / Wave 2）：`hookPluginDataDir` 与当前 `pluginDataDir`
   * 不等价时（宿主机与容器挂载路径不同）绝不写本机磁盘，而是把分片内容收集到
   * `overflowChunks` 交回 PreInvocation Hook 在宿主机落盘。
   *
   * 任何异常都必须优雅降级：宁可返回未加工的原文，也绝不让 `/prepare`
   * 放行链路崩溃（宿主侧仍有 46,080 字节硬截断兜底）。
   */
  private applyPromptOverflow(
    turn: ActiveTurn,
    systemMessage: string,
    hookPluginDataDir?: string,
    hookOverflowCacheDir?: string,
  ): PromptOverflowResult {
    if (!systemMessage) {
      return {
        systemMessage,
        overflowed: false,
        totalBytes: 0,
        inlineBytes: 0,
        overflowBytes: 0,
        chunkPaths: [],
        headText: systemMessage,
        tailText: '',
        chunkDir: '',
      };
    }
    try {
      const targetOverflowBaseDir = String(hookOverflowCacheDir ?? '').trim();
      const targetPluginDataDir = String(hookPluginDataDir ?? '').trim();
      const crossContainer =
        targetOverflowBaseDir.length > 0 ||
        (targetPluginDataDir.length > 0 &&
          !arePluginDataDirsEquivalent(targetPluginDataDir, this.options.pluginDataDir));
      if (crossContainer) {
        // 切分与落盘分离：服务端仅在内存中切分，由宿主机 Hook 落盘至中性缓存目录。
        const deferred = applyPromptOverflowIfNeeded({
          systemMessage,
          pluginDataDir: this.options.pluginDataDir,
          ...(targetOverflowBaseDir ? { targetOverflowBaseDir } : { targetPluginDataDir }),
          deferDiskWrite: true,
          conversationId: turn.conversationId,
          turnToken: turn.turnToken,
          maxInlineBytes: DEFAULT_MAX_INLINE_BYTES,
        });
        const chunks = deferred.overflowChunks;
        bridgeLog(
          `prompt overflow deferred conversationId=${shortId(
            turn.conversationId,
          )} target=${previewText(targetOverflowBaseDir || targetPluginDataDir, 60)} chunks=${chunks?.length ?? 0}`,
        );
        return deferred;
      }
      return applyPromptOverflowIfNeeded({
        systemMessage,
        pluginDataDir: this.options.pluginDataDir,
        conversationId: turn.conversationId,
        turnToken: turn.turnToken,
        maxInlineBytes: DEFAULT_MAX_INLINE_BYTES,
      });
    } catch (error) {
      bridgeLog(
        `prompt overflow failed conversationId=${shortId(turn.conversationId)} reason=${previewText(error instanceof Error ? error.message : error)}`,
      );
      return {
        systemMessage,
        overflowed: false,
        totalBytes: Buffer.byteLength(systemMessage, 'utf8'),
        inlineBytes: Buffer.byteLength(systemMessage, 'utf8'),
        overflowBytes: 0,
        chunkPaths: [],
        headText: systemMessage,
        tailText: '',
        chunkDir: '',
      };
    }
  }

  /* ------------------------------------------------------------------ *
   * /v1/chat/completions 门禁
   * ------------------------------------------------------------------ */

  /**
   * 尝试通过门禁。返回 true 表示请求已接管（调用方不得再写响应）。
   *
   * 失败时必须由调用方返回 HTTP 400 + GATE_CLOSED_MESSAGE。
   */
  async handleChatCompletions(
    body: Record<string, any>,
    res: BridgeResponseLike,
    req: BridgeRequestLike,
  ): Promise<boolean> {
    const turn = this.activeTurn;
    const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];
    const isStream = body.stream !== false;
    const accepted = !!turn && turn.state === 'awaiting_prompt';
    bridgeLog(
      `chat-completions received messagesCount=${messages.length} stream=${isStream} turnState=${this.getActiveTurnState()} accepted=${accepted}`,
    );
    if (!accepted || !turn) {
      // 红线 #4 不变：无活跃槽位一律 HTTP 400；同时按冷却节流推送友好提示。
      this.recordBackgroundLlmRejection();
      return false;
    }

    const identity = this.resolveConversationIdentity(
      turn.conversationId,
      turn.leaderClientId,
    );
    const conversationState = this.conversationStateFor(turn.conversationId);
    const layers = conversationState?.turnLayers;
    const previousLayer =
      layers && layers.length > 0 ? layers[layers.length - 1] : null;
    const leaderClient =
      this.findClientById(turn.leaderClientId) ??
      this.selectLeaderClient(turn.conversationId);

    // Step 11.6 权威游标优先级：
    // 1) 浏览器 `calling_generate` 追踪（含 1-to-N 插件楼层，最准确）；
    // 2) 本轮 `/prepare` 下发的回退目标；
    // 3) 主客户端心跳上报的 chatLength（不得小于上一层完成游标）；
    // 4) 交给 diff 引擎按存活层 / priorDialogue 兜底。
    let stChatLengthBefore: number | undefined;
    const tracedBefore = Number(turn.stChatLengthBefore);
    const rollbackTarget = Number(turn.rollbackToChatLength);
    const heartbeatBefore = Number(leaderClient?.chatLength);
    if (Number.isFinite(tracedBefore) && tracedBefore >= 0) {
      stChatLengthBefore = Math.trunc(tracedBefore);
    } else if (
      turn.rollbackToChatLength !== null &&
      Number.isFinite(rollbackTarget) &&
      rollbackTarget >= 0
    ) {
      stChatLengthBefore = Math.trunc(rollbackTarget);
    } else if (
      Number.isFinite(heartbeatBefore) &&
      heartbeatBefore > 0 &&
      (!previousLayer || heartbeatBefore >= previousLayer.stChatLengthAfter)
    ) {
      stChatLengthBefore = Math.trunc(heartbeatBefore);
    }

    const isRetry = turn.isRetry === true;
    const isCardAction = turn.isCardAction === true;
    const isTriggerOnly = turn.isTriggerOnly === true;
    const isCardActionTrigger = turn.isCardActionTrigger === true;
    const effectiveUserInput =
      isRetry || isCardAction
        ? String(turn.effectiveUserInput ?? turn.userInput)
        : turn.userInput;
    const isParallelSwipe = turn.isParallelSwipe === true;
    const preserveSwipedTopLayer = turn.preserveSwipedTopLayer === true;
    const diffOptions: DiffPromptOptions = {};
    if (stChatLengthBefore !== undefined) {
      diffOptions.stChatLengthBefore = stChatLengthBefore;
    }
    if (isRetry) {
      const retryRollbackSteps = Number(turn.retryRollbackSteps);
      if (Number.isFinite(retryRollbackSteps) && retryRollbackSteps >= 0) {
        diffOptions.rollbackSteps = Math.trunc(retryRollbackSteps);
      }
    }
    // 并行 Swipe：必须把栈顶旧层按 `topLayer.initialNumSteps` 弹出，从而自动
    // 释放该层的 `addedSystemHashes`（手动撤回后点 `>` 绝不丢世界书 / 角色卡）。
    if (isParallelSwipe) {
      diffOptions.isParallelSwipe = true;
      diffOptions.previousSwipeCount = Math.max(
        0,
        Math.trunc(Number(turn.previousSwipeCount) || 0),
      );
      const topSteps = Number(previousLayer?.initialNumSteps);
      diffOptions.rollbackSteps =
        Number.isFinite(topSteps) && topSteps > 0
          ? Math.trunc(topSteps)
          : Math.trunc(Number(turn.initialNumSteps) || 0);
    }
    // 情况 C：AGY 撤回了栈顶层，但玩家在酒馆选中了历史 swipe 继续发下一句。
    if (preserveSwipedTopLayer) {
      diffOptions.preserveSwipedTopLayer = true;
      const topSteps = Number(previousLayer?.initialNumSteps);
      if (Number.isFinite(topSteps) && topSteps > 0 && !isParallelSwipe) {
        diffOptions.rollbackSteps = Math.trunc(topSteps);
      }
    }
    // Step 16：把本回合采到的活跃预设摘要透传给 diff 装配层，
    // 仅供服务端无感感知预设变化，不注入任何提示词正文。
    if (turn.presetSnapshot) {
      diffOptions.presetSnapshot = turn.presetSnapshot;
    }

    // Step 15：记录 ST 提示词到达时刻，用于换算「准备 / 装配」分段耗时。
    turn.promptReceivedAt = Date.now();

    const diff = buildDiffPrompt(
      messages,
      effectiveUserInput,
      conversationState,
      identity.characterName,
      identity.chatId,
      turn.initialNumSteps,
      diffOptions,
    );
    turn.pendingConversationState = diff.nextState;
    turn.diffMode = diff.mode;
    turn.debugRawMessageCount = messages.length;
    turn.debugRawPromptBytes = this.measureRawPromptBytes(messages);
    turn.debugAddedSystemBlocks = Math.max(0, Number(diff.stats.newSegmentsInjected) || 0);
    turn.debugSkippedSystemBlocks = Math.max(
      0,
      (Number(diff.stats.prefixSystemSegments) || 0) +
        (Number(diff.stats.inlineSystemSegments) || 0) -
        (Number(diff.stats.newSegmentsInjected) || 0),
    );
    // `!go` 草稿型接力：层快照必须记录本轮的**真实**卡片输入（可能含补充
    // 指令），绝不能因为酒馆末尾 user 消息只写了卡片原文而丢失补充部分，
    // 保证后续 `!retry` 能精确重放同一段指令。`triggerOnly` 无正文，不写入。
    if (isCardAction && !isTriggerOnly && effectiveUserInput.trim()) {
      const cardLayers = diff.nextState.turnLayers;
      const cardTopLayer =
        cardLayers && cardLayers.length > 0
          ? cardLayers[cardLayers.length - 1]
          : null;
      if (cardTopLayer) {
        cardTopLayer.userInput = escapeTavernTags(effectiveUserInput.trim());
      }
    }
    // 场景 B：把 `!go` **消费前的原始卡片捕获**精简载荷写进栈顶层，
    // 供用户在 AGY 撤回该楼层后原地重发 `!go` 自动还原继续接力。
    // 红线：只写 `kind` / `text` / `source`（原始卡片正文），
    // 绝不写拼接后的 `effectiveUserInput`（那会把旧 `!go` 附言复制两遍）。
    if (isCardAction && turn.consumedCardAction) {
      const consumedLayers = diff.nextState.turnLayers;
      const consumedTopLayer =
        consumedLayers && consumedLayers.length > 0
          ? consumedLayers[consumedLayers.length - 1]
          : null;
      if (consumedTopLayer) {
        const consumed = turn.consumedCardAction;
        consumedTopLayer.cardAction = {
          kind: consumed.kind,
          text: consumed.text,
          source: consumed.source,
        };
      }
    }
    // 并行 Swipe：酒馆楼层总数**没增加**（原楼层保留为 `1/N`，新回复写到
    // `N/N`），新栈顶层必须复用原栈顶层的 `stChatLengthBefore/After`；
    // 否则后续任意深度撤回锚点会整体偏移一条。`userInput` 保留原用户台词，
    // 保证连续点 `>` 3 次、10 次都还能取回它。
    if (isParallelSwipe) {
      const swipeLayers = diff.nextState.turnLayers;
      const swipeTopLayer =
        swipeLayers && swipeLayers.length > 0
          ? swipeLayers[swipeLayers.length - 1]
          : null;
      if (swipeTopLayer) {
        if (previousLayer) {
          swipeTopLayer.stChatLengthBefore = previousLayer.stChatLengthBefore;
          swipeTopLayer.stChatLengthAfter = previousLayer.stChatLengthAfter;
        }
        const originalUserInput = escapeTavernTags(
          String(
            turn.retryOriginalUserInput ?? effectiveUserInput ?? turn.userInput,
          ).trim(),
        );
        if (originalUserInput) swipeTopLayer.userInput = originalUserInput;
      }
    }
    // `triggerOnly` 直发轮不写新用户消息：酒馆本轮只新增 1 条助手回复，
    // 默认的「+2」估算会把回退游标高估一条，这里按真实增量收敛。
    if (isTriggerOnly) {
      const triggerLayers = diff.nextState.turnLayers;
      const triggerTopLayer =
        triggerLayers && triggerLayers.length > 0
          ? triggerLayers[triggerLayers.length - 1]
          : null;
      if (triggerTopLayer) {
        triggerTopLayer.stChatLengthAfter =
          triggerTopLayer.stChatLengthBefore + 1;
      }
    }
    // `!retry`：原用户台词必须单独透传给 Gemini（Antigravity 气泡里只有 "!retry"）。
    // 只附标签，不附加任何插件自造的人设 / 输出规则。
    // 并行 Swipe 必须使用中性「请生成全新替代回复」版本，绝不复述旧草稿。
    const retryPrompt = isRetry
      ? formatRetryUserInput(
          effectiveUserInput,
          isParallelSwipe ? { isParallelSwipe: true } : undefined,
        )
      : '';
    // `!go` 接力（Step 14-Fix7）：
    // - 草稿型卡片：用户真实输入必须单独说明，绝不把 "!go" 当本轮台词；
    // - 直发型卡片（无补充）：只给一句接力指引，剧情仍由上方上下文驱动；
    // - 直发型卡片 + 补充指令：补充指令即本轮真实输入，仍归入卡片说明段。
    const cardActionPrompt = isCardAction
      ? isTriggerOnly
        ? CARD_ACTION_TRIGGER_PROMPT
        : formatCardActionUserInput(
            effectiveUserInput,
            isCardActionTrigger ? '【人物卡接力触发的补充指令】' : undefined,
          )
      : '';
    const systemMessage = [diff.systemMessage, retryPrompt, cardActionPrompt]
      .filter((section) => section.length > 0)
      .join('\n\n');
    const model = String(body.model ?? BRIDGE_MODEL);

    bridgeLog(
      `diff mode=${diff.mode} newBlocks=${diff.stats.newSegmentsInjected} refreshedCore=${diff.stats.refreshedCore} promptLen=${diff.stats.promptLength} totalTurns=${diff.nextState.totalTurns} turnsSinceRefresh=${diff.nextState.turnsSinceRefresh} poppedLayers=${diff.stats.poppedLayers} rollbackToChatLength=${diff.stats.rollbackToChatLength ?? 'none'} synced=${diff.stats.syncedDialogueCount} layers=${diff.nextState.turnLayers?.length ?? 0} stChatLengthBefore=${stChatLengthBefore ?? 'fallback'} preset=${diffOptions.presetSnapshot ? `${diffOptions.presetSnapshot.presetName || 'unnamed'}(${diffOptions.presetSnapshot.entries.length})` : 'none'}`,
    );

    // Step 11.4：增量模式 `prompt === ''` 是**合法**的正常前进轮次
    // （无新增世界书、无回退、无核心刷新）——绝不视为装配失败，槽位保持存活，
    // `/prepare` 以 passthrough 放行，Antigravity 正常调用 Gemini 后由 Stop Hook
    // 的 `/complete` 把回复写回酒馆。只有全量模式仍为空才代表酒馆既无 system
    // 块也无任何对话条目（无效装配），必须零模型消耗中止本轮。
    if (diff.mode === 'full' && systemMessage.length === 0) {
      bridgeLog(
        `chat-completions invalid empty full assembly messagesCount=${messages.length} turnToken=${shortId(turn.turnToken)}`,
      );
      // 统一走 abort：清理槽位、解除 /prepare 挂起，并广播 TURN_ABORTED。
      this.settleTurnDebug(turn, 'aborted', {
        errorReason: 'empty_full_assembly',
      });
      this.abortTurn(EMPTY_FULL_ASSEMBLY_MESSAGE, true);
      try {
        res.status(400).json({
          error: { message: EMPTY_FULL_ASSEMBLY_MESSAGE, type: 'bridge_empty_prompt' },
        });
      } catch {
        // 客户端可能已断开。
      }
      return true;
    }

    // 槽位立即转为 awaiting_completion，防止同一槽位被重复占用。
    turn.state = 'awaiting_completion';
    turn.createdAt = Date.now();
    if (turn.promptTimer) {
      clearTimeout(turn.promptTimer);
      turn.promptTimer = null;
    }
    // Task 18 模块 1B：提示词已成功接管，主控确实在原聊天里继续跑着，
    // 必须立刻取消断连宽限计时器，绝不误杀正常重连的回合。
    this.clearDisconnectAbortTimer(turn);

    if (isStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
    }

    const keepAlive = setInterval(() => {
      try {
        if (!res.writableEnded && !res.destroyed) res.write(': keep-alive\n\n');
      } catch {
        // 连接断开由 close 监听处理。
      }
    }, SSE_KEEP_ALIVE_MS);
    keepAlive.unref?.();

    const pending: PendingCompletion = {
      isStream,
      model,
      res,
      keepAlive,
      done: false,
    };
    turn.pendingCompletion = pending;

    const cleanupKeepAlive = (): void => {
      if (pending.keepAlive) {
        clearInterval(pending.keepAlive);
        pending.keepAlive = null;
      }
    };
    res.on('close', cleanupKeepAlive);
    req.on('close', () => {
      // POST 请求体读完后 req 也会 close；只有响应已断开时才清理。
      if (res.destroyed || res.writableEnded) cleanupKeepAlive();
    });

    // Step 14-Fix8：Antigravity 宿主会在约 46,080 UTF-8 字节处硬截断
    // `systemMessage` 尾部（预设后半段 `<成文设定>` / `<面板规则 · 四选一>` /
    // `<choices>` / `<build>` 会被整段砍掉）。这里在放行 Hook 之前做
    // 「精确字节预算 + 头尾高优保活 + 中段无损分片落盘」，把最终注入严格
    // 收敛到 `DEFAULT_MAX_INLINE_BYTES` 以内；未超限时 0 文件写入、0 变更。
    const overflow = this.applyPromptOverflow(
      turn,
      systemMessage,
      turn.hookPluginDataDir,
      turn.hookOverflowCacheDir,
    );
    const injectedSystemMessage = overflow.systemMessage;
    turn.debugInjectedPromptBytes = Buffer.byteLength(injectedSystemMessage, 'utf8');
    if (overflow.overflowed) {
      bridgeLog(
        `prompt overflow applied conversationId=${shortId(turn.conversationId)} totalBytes=${overflow.totalBytes} inlineBytes=${overflow.inlineBytes} overflowBytes=${overflow.overflowBytes} chunks=${overflow.chunkPaths.length}`,
      );
      turn.debugOverflowChunkCount = Math.max(0, overflow.chunkPaths.length);
      turn.debugOverflowInlineBytes = Math.max(0, Number(overflow.inlineBytes) || 0);
      turn.debugOverflowTotalBytes = Math.max(0, Number(overflow.totalBytes) || 0);
      this.recordDebugEvent({
        level: 'info',
        category: 'overflow',
        event: 'prompt_overflow_applied',
        conversationId: turn.conversationId,
        summary:
          '提示词超限，已顺序分片 ' +
          turn.debugOverflowChunkCount +
          ' 片（内联 ' +
          turn.debugOverflowInlineBytes +
          ' 字节 / 原文 ' +
          turn.debugOverflowTotalBytes +
          ' 字节）',
        details: {
          chunkCount: turn.debugOverflowChunkCount,
          inlineBytes: turn.debugOverflowInlineBytes,
          totalBytes: turn.debugOverflowTotalBytes,
          overflowBytes: Math.max(0, Number(overflow.overflowBytes) || 0),
          mode: turn.diffMode ?? 'none',
        },
      });
    } else {
      turn.debugOverflowChunkCount = 0;
      turn.debugOverflowInlineBytes = turn.debugInjectedPromptBytes;
      turn.debugOverflowTotalBytes = turn.debugInjectedPromptBytes;
    }

    // 先放行 Hook，让 Antigravity 立即拿到注入上下文并开始生成。
    const resolvePrepare = turn.resolvePrepare;
    turn.resolvePrepare = null;
    if (resolvePrepare) {
      bridgeLog(
        `prepare resolved turnToken=${shortId(turn.turnToken)} action=${injectedSystemMessage ? 'inject' : 'passthrough'} promptLen=${injectedSystemMessage.length}`,
      );
      const overflowChunks = overflow.overflowChunks ?? [];
      const baseResponse: PrepareResponse = injectedSystemMessage
        ? {
            action: 'inject',
            systemMessage: injectedSystemMessage,
            turnToken: turn.turnToken,
            bridgeSession: true,
          }
        : {
            action: 'passthrough',
            turnToken: turn.turnToken,
            bridgeSession: true,
          };
      resolvePrepare(
        this.withPendingRename(
          overflowChunks.length > 0
            ? { ...baseResponse, overflowChunks }
            : baseResponse,
          turn.conversationId,
        ),
      );
    }

    return true;
  }

  /* ------------------------------------------------------------------ *
   * /complete
   * ------------------------------------------------------------------ */

  private finishCompletion(pending: PendingCompletion | null, reply: string | null): void {
    if (!pending || pending.done) return;
    pending.done = true;
    if (pending.keepAlive) {
      clearInterval(pending.keepAlive);
      pending.keepAlive = null;
    }

    const res = pending.res;
    if (res.writableEnded || res.destroyed) return;

    try {
      if (reply === null) {
        res.end();
        return;
      }

      if (pending.isStream) {
        const id = `chatcmpl-agy-${crypto.randomBytes(8).toString('hex')}`;
        const created = Math.floor(Date.now() / 1000);
        const roleChunk = {
          id,
          object: 'chat.completion.chunk',
          created,
          model: pending.model,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: reply },
              finish_reason: null,
            },
          ],
        };
        const stopChunk = {
          id,
          object: 'chat.completion.chunk',
          created,
          model: pending.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        };
        res.write(`data: ${JSON.stringify(roleChunk)}\n\n`);
        res.write(`data: ${JSON.stringify(stopChunk)}\n\n`);
        res.write('data: [DONE]\n\n');
      } else {
        res.status(200).json({
          id: `chatcmpl-agy-${crypto.randomBytes(8).toString('hex')}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: pending.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reply },
              finish_reason: 'stop',
            },
          ],
        });
        return;
      }
    } catch {
      // 客户端可能已断开。
    }

    try {
      res.end();
    } catch {
      // 忽略。
    }
  }

  /** 处理 Stop Hook 上报的完整回复 / 取消 / 错误。 */
  handleComplete(body: Record<string, any>): CompleteResponse {
    const turn = this.activeTurn;
    const reply = String(body.assistantReply ?? '');
    const terminationReason = String(body.terminationReason ?? '');
    const payloadConversationId = String(body.conversationId ?? '').trim();
    const reqTurnToken = String(body.turnToken ?? '').trim();

    // Step 2.3：按 turnToken 严格幂等去重（重复提交直接返回 200 OK，不重复写账本或推进 Diff 快照）。
    if (reqTurnToken && this.completedTurnTokens.has(reqTurnToken)) {
      bridgeLog(
        `complete idempotent duplicate turnToken=${shortId(reqTurnToken)} conversationId=${shortId(payloadConversationId)}`,
      );
      return { ok: true, matched: true, duplicate: true };
    }

    const matched = !!turn && turn.state === 'awaiting_completion';
    // Step 15：记录 Stop Hook 到达时刻（模型生成分段耗时的终点）。
    const completeReceivedAt = Date.now();
    if (turn) turn.completeReceivedAt = completeReceivedAt;

    bridgeLog(
      `complete received conversationId=${shortId(payloadConversationId)} activeConversationId=${shortId(turn?.conversationId ?? '')} terminationReason=${terminationReason || 'none'} replyLen=${reply.length} matched=${matched}`,
    );

    if (!turn || !matched) {
      return { ok: false, matched: false, error: 'no_active_turn' };
    }

    // Step 11.5：Stop Hook 可能为任意 Antigravity 会话触发；只接受与当前
    // 活跃回合完全相同的 conversationId，绝不把其它会话的回复写进本回合。
    if (payloadConversationId !== turn.conversationId) {
      bridgeLog(
        `complete rejected reason=conversation_mismatch payload=${shortId(payloadConversationId)} active=${shortId(turn.conversationId)}`,
      );
      return { ok: false, matched: false, error: 'conversation_mismatch' };
    }

    const conversationId = turn.conversationId;
    const isAbort =
      terminationReason === 'USER_CANCELED' ||
      terminationReason === 'TERMINAL_CUSTOM_HOOK' ||
      terminationReason === 'ERROR' ||
      reply.trim().length === 0;

    // Item 5：把本轮真实读取的溢出分片数收敛为可信值。
    // `PreToolUse` 上报（可能重复 / 大小写差异）与 `stop.ts` 的 transcript
    // 去重统计取大，且绝不超过本轮实际落盘的分片总数。
    this.settleOverflowChunksRead(turn, body);

    const pending = turn.pendingCompletion;
    this.activeTurn = null;
    if (turn.turnToken) {
      this.completedTurnTokens.set(turn.turnToken, Date.now());
      if (this.completedTurnTokens.size > 500) {
        const oldest = this.completedTurnTokens.keys().next().value;
        if (oldest) this.completedTurnTokens.delete(oldest);
      }
    }

    if (isAbort) {
      // 取消/中止的回合绝不落盘，避免污染已注入哈希表；
      // 但必须记住原始 chat 游标，下一次发送前清掉半成品楼层。
      this.rememberAbortedTurnRollback(turn);
      turn.pendingConversationState = null;
      turn.diffMode = null;
      this.finishCompletion(pending, null);
      turn.writebackDoneAt = Date.now();
      const abortOutcome =
        terminationReason === 'ERROR'
          ? ('error' as const)
          : terminationReason === 'USER_CANCELED' ||
              terminationReason === 'TERMINAL_CUSTOM_HOOK'
            ? ('canceled' as const)
            : ('aborted' as const);
      this.settleTurnDebug(turn, abortOutcome, {
        errorReason: terminationReason || 'EMPTY_REPLY',
        stChatLengthAfter: this.latestLayerChatLengthAfter(conversationId),
      });
      this.broadcast('TURN_ABORTED', {
        conversationId,
        reason: terminationReason || 'EMPTY_REPLY',
      });
      // 场景 A：`/complete` 取消 / 空回复 → 本轮确实没有落层，
      // 必须在 `TURN_ABORTED` 之后再恢复并广播状态，确保前端先退出 generating 态，
      // 紧随其后的 `STATUS_UPDATE` 才能立即点亮底栏捕获条（正常完成分支绝不调用）。
      this.restoreConsumedCardActionIfEmpty(turn, 'complete_cancelled');
      return { ok: true, matched: true };
    }

    this.finishCompletion(pending, reply);
    // Step 15：SSE / JSON 写回完成时刻（回写分段耗时的终点）。
    turn.writebackDoneAt = Date.now();

    // 仅在本轮正常结束时原子提交 Diff 快照。
    if (turn.pendingConversationState) {
      if (!this.state.conversations) this.state.conversations = {};
      const previous = this.conversationStateFor(turn.conversationId);
      const pendingState = turn.pendingConversationState;
      // 把助手回复补进顶层层的增量对话：下一层据此发现任意深度的酒馆侧改动。
      const layers = pendingState.turnLayers;
      const topLayer = layers && layers.length > 0 ? layers[layers.length - 1] : null;
      if (topLayer) {
        const replyContent = escapeTavernTags(reply.trim());
        if (replyContent) {
          topLayer.dialogueAdded = [
            ...topLayer.dialogueAdded,
            { role: 'assistant', content: replyContent },
          ];
          // `triggerOnly` 直发轮没有写入新用户消息，真实增量只有 1 条助手回复。
          // 并行 Swipe 的楼层总数同样没增加（原楼层保留为 `1/N`），
          // 因此绝不允许按「+2」虚增回退游标。
          if (turn.isParallelSwipe === true) {
            topLayer.stChatLengthAfter = topLayer.stChatLengthBefore;
          } else {
            topLayer.stChatLengthAfter =
              topLayer.stChatLengthBefore + (turn.isTriggerOnly === true ? 1 : 2);
          }
        }
        // 校准手动撤回后的真实层锚点：`/prepare` 读到的磁盘步数可能滞后，
        // 而 Stop Hook 上报的 `turnStartStepIndex` 是本轮真实落盘起点。
        const reportedStart = Number(body.turnStartStepIndex);
        if (
          Number.isFinite(reportedStart) &&
          reportedStart >= 0 &&
          Math.trunc(reportedStart) < topLayer.initialNumSteps
        ) {
          const calibrated = Math.trunc(reportedStart);
          bridgeLog(
            `complete calib turnStartStepIndex conversationId=${shortId(turn.conversationId)} previousSteps=${topLayer.initialNumSteps} calibratedSteps=${calibrated} parallelSwipe=${turn.isParallelSwipe === true}`,
          );
          topLayer.initialNumSteps = calibrated;
          pendingState.lastInitialNumSteps = calibrated;
        }
      }
      const previousBoundKey = boundChatKeyOf(previous);
      // 落盘后的绑定键：上一轮已绑定则沿用旧身份，否则采用本轮 Diff 快照。
      const nextBoundKey = previousBoundKey
        ? String(previous?.chatKey ?? '')
        : pendingState.chatKey;
      const committed: ConversationPromptState = {
        ...pendingState,
        // Diff 快照绝不能覆盖心跳绑定的头像、用户设置的会话开关与自动暂停标记。
        // Step 13B：绑定身份只允许首次绑定 / 显式重绑修改，回合提交不得静默覆盖。
        characterName: previousBoundKey
          ? String(previous?.characterName ?? '')
          : pendingState.characterName,
        chatId: previousBoundKey
          ? String(previous?.chatId ?? '')
          : pendingState.chatId,
        chatKey: previousBoundKey
          ? String(previous?.chatKey ?? '')
          : pendingState.chatKey,
        avatar: previous?.avatar,
        enabled: previous?.enabled,
        ...(previous?.pausedByMismatch === true
          ? { pausedByMismatch: true }
          : {}),
        // Task 18 模块 3A：官方对话标题与「已自动改名」去重键属于旁路状态，
        // 绝不能因为本轮 Diff 快照没有携带它们就被覆盖丢失。
        // 只有绑定键确实发生了变化（改绑到另一张角色卡）时才让位给新值。
        ...(previous && (!previousBoundKey || previousBoundKey === nextBoundKey)
          ? {
              ...(previous.conversationTitle !== undefined
                ? { conversationTitle: previous.conversationTitle }
                : {}),
              ...(previous.autoRenamedForChatKey !== undefined
                ? { autoRenamedForChatKey: previous.autoRenamedForChatKey }
                : {}),
            }
          : {}),
      };
      // Item 4：压缩锚点只在**本轮成功落盘**时才提交。中途 abort / 取消 /
      // 回滚会直接 return，绝不推进 `lastSeenCompactionId`，保证重试时仍能
      // 正确触发全量无损重建。
      this.commitCompactionAnchor(committed, previous, turn);
      this.state.conversations[turn.conversationId] = committed;
      this.saveState();
      bridgeLog(
        `diff state persisted conversationId=${shortId(turn.conversationId)} mode=${turn.diffMode ?? 'none'} totalTurns=${pendingState.totalTurns} hashes=${pendingState.injectedSystemHashes.length} turnsSinceRefresh=${pendingState.turnsSinceRefresh} layers=${layers?.length ?? 0}`,
      );
      // Task 18 模块 3A：首次在 `/complete` 落盘建立绑定（`!previousBoundKey`，例如
      // 局域网 `!initq` 后首轮对话完成）时立即触发一次官方对话名同步。
      // 已有绑定的存量会话绝不在此盲改，而是交由 `maybeRefreshConversationTitle`
      // 确认 `hasAnnotation === false` 后再安全补改，避免覆盖用户手动改过的标题。
      const committedChatKey = boundChatKeyOf(committed);
      if (
        !previousBoundKey &&
        String(committed.characterName ?? '').trim() &&
        committedChatKey &&
        committed.autoRenamedForChatKey !== committedChatKey
      ) {
        this.maybeAutoRenameConversation(turn.conversationId, committed);
      }
    }

    // Step 15：正常回合落库（含官方 Token 用量与会话累计摘要）。
    this.settleTurnDebug(turn, 'ok', {
      reply,
      messageIndex: 0,
      stChatLengthAfter: this.latestLayerChatLengthAfter(conversationId),
      tokenUsage: body.tokenUsage,
      conversationTokens: body.conversationTokens,
    });

    // 提交后立即刷新酒馆状态条（Layer N / lastMode / forceFullNextTurn）。
    // 后台回合完成时，即便 AGY 侧正处于 leaving / 空态导航，也必须保留该
    // 会话自身的完整状态与 payloadConversationId。
    this.broadcastStatus(conversationId, undefined, {}, {
      preserveConversation: true,
    });

    const completed: TurnCompletedPayload & { turnToken?: string } = {
      conversationId,
      assistantReply: reply,
      stepIndex: Number(body.stepIndex ?? -1),
      turnToken: turn.turnToken,
      chatId: turn.chatId || this.uiPresence.chatId,
      characterName: turn.characterName || this.uiPresence.characterName,
    };
    // 阶段 ②：正常提交回复时登记暂存（15 分钟，轻量持久化）。
    // 前端写回完成 / 对账确认正文已存在后回传 ACK，Bridge 立刻清除；
    // 若手机在生成途中锁屏 / 切后台 / 浏览器被杀重开导致错失写回，
    // 重连 SSE 或唤醒心跳会按严格身份匹配自动补推 pendingRecovery。
    this.rememberPendingWriteback(completed);
    // TurnCompletedPayload 不含 turnToken；扩展为带令牌的兜底事件。
    this.broadcast('TURN_COMPLETED', completed);

    return { ok: true, matched: true, messageIndex: 0 };
  }

  /* ------------------------------------------------------------------ *
   * 阶段 ②：回复断联暂存 + 醒来自动补写回
   * ------------------------------------------------------------------ */

  /**
   * 登记一条待确认的回复暂存，并随 `saveState()` 原子落盘。
   *
   * 只保留重新构造 `TURN_COMPLETED` 所需的最小字段；同一会话重复登记时
   * 以最新一轮覆盖（旧回复已被新一轮取代，绝不再补写）。
   */
  private rememberPendingWriteback(
    payload: TurnCompletedPayload & { turnToken?: string },
  ): void {
    const conversationId = String(payload.conversationId ?? '').trim();
    const reply = String(payload.assistantReply ?? '');
    if (!conversationId || reply.trim().length === 0) return;
    // 自动补写回属于「手机断联恢复」能力；未开启短等的裸构造场景保持原状。
    if (!this.recoveryEnabled) return;
    const now = Date.now();
    if (!this.state.pendingWritebacks) this.state.pendingWritebacks = {};
    this.state.pendingWritebacks[conversationId] = {
      conversationId,
      turnToken: String(payload.turnToken ?? '').trim(),
      assistantReply: reply,
      stepIndex: Number.isFinite(Number(payload.stepIndex))
        ? Math.trunc(Number(payload.stepIndex))
        : -1,
      chatId: String(payload.chatId ?? '').trim(),
      characterName: String(payload.characterName ?? '').trim(),
      createdAt: now,
      expiresAt: now + this.pendingWritebackTtlMs,
      // 0 表示「尚未补推过」：重连后的首次补推绝不能被 5 秒节流吞掉。
      lastDeliveredAt: 0,
    };
    this.saveState();
    bridgeLog(
      `pending writeback registered conversationId=${shortId(conversationId)} replyLen=${reply.length} expiresAt=${now + this.pendingWritebackTtlMs}`,
    );
  }

  /**
   * 处理前端写回确认（`POST /ui/writeback-ack`）。
   *
   * - 必须携带 `conversationId`；携带 `turnToken` 时按令牌二次校验，
   *   绝不把过期回合的 ACK 误认成当前暂存的确认；
   * - 命中即删除暂存、回填顶层 `stChatLengthAfter`（若上报了正整数）、
   *   原子落盘并唤醒所有等待该会话 ACK 的挂起项。
   */
  handleWritebackAck(body: Record<string, any>): Record<string, unknown> {
    const conversationId = String(body?.conversationId ?? '').trim();
    if (!conversationId) {
      return { ok: false, error: 'conversationId is required.' };
    }
    const entry = this.state.pendingWritebacks?.[conversationId] ?? null;
    const turnToken = String(body?.turnToken ?? '').trim();
    if (!entry) {
      // 幂等：暂存已被（另一面板 / 上一条 ACK）清除时同样返回成功。
      this.notifyWritebackAckWaiters(conversationId);
      return { ok: true, cleared: false, conversationId };
    }
    if (
      turnToken &&
      entry.turnToken &&
      turnToken !== entry.turnToken &&
      shortId(turnToken) !== shortId(entry.turnToken)
    ) {
      bridgeLog(
        `pending writeback ack ignored reason=turn_token_mismatch conversationId=${shortId(conversationId)}`,
      );
      return { ok: false, error: 'turn_token_mismatch', conversationId };
    }
    this.applyWritebackChatLength(conversationId, body?.chatLengthAfter);
    this.clearPendingWriteback(conversationId, 'ack');
    this.notifyWritebackAckWaiters(conversationId);
    return { ok: true, cleared: true, conversationId };
  }

  /**
   * 把前端上报的真实 `context.chat.length` 回填到顶层层快照。
   *
   * 只接受有限正整数，且绝不把已记录的真实游标反向缩小。
   */
  private applyWritebackChatLength(
    conversationId: string,
    rawChatLength: unknown,
  ): void {
    const raw = Number(rawChatLength);
    if (!Number.isFinite(raw) || raw <= 0) return;
    const chatLength = Math.trunc(raw);
    const conversation = this.conversationStateFor(conversationId);
    const layers = conversation?.turnLayers;
    const topLayer = layers && layers.length > 0 ? layers[layers.length - 1] : null;
    if (!conversation || !topLayer) return;
    const next = Math.max(
      Number(topLayer.stChatLengthAfter) || 0,
      Number(topLayer.stChatLengthBefore) || 0,
      chatLength,
    );
    if (next === topLayer.stChatLengthAfter) return;
    topLayer.stChatLengthAfter = next;
    conversation.updatedAt = nowIso();
    this.saveState();
  }

  /** 判定回复暂存是否与目标客户端当前打开的聊天严格匹配。 */
  private pendingWritebackMatchesClient(
    entry: PendingWritebackEntry,
    client: WritebackClientView | null | undefined,
  ): boolean {
    if (!client) return false;
    if (client.hasOpenChat !== true) return false;
    if (client.generating === true) return false;
    const entryChatId = String(entry.chatId ?? '').trim();
    const clientChatId = String(client.chatId ?? '').trim();
    if (entryChatId) return clientChatId === entryChatId;
    const entryName = String(entry.characterName ?? '').trim();
    if (entryName) {
      return String(client.characterName ?? '').trim() === entryName;
    }
    // 身份信息完全缺失时保守拒绝：宁可保留暂存，也绝不误写其它聊天。
    return false;
  }

  /**
   * 向指定主控补推一条带 `pendingRecovery: true` 的 `TURN_COMPLETED`。
   *
   * 补推只更新 `lastDeliveredAt`，绝不删除暂存：只有前端回传 ACK（或对账
   * 确认正文已存在）后才会真正清除。
   */
  private deliverPendingWriteback(
    client: WritebackClientView,
    entry: PendingWritebackEntry,
    reason: string,
  ): boolean {
    const payload: TurnCompletedPayload & { turnToken?: string } = {
      conversationId: entry.conversationId,
      assistantReply: entry.assistantReply,
      stepIndex: Number.isFinite(entry.stepIndex) ? entry.stepIndex : -1,
      turnToken: entry.turnToken,
      chatId: entry.chatId,
      characterName: entry.characterName,
      pendingRecovery: true,
    };
    try {
      this.sendToClient(client, 'TURN_COMPLETED', payload);
    } catch {
      return false;
    }
    entry.lastDeliveredAt = Date.now();
    bridgeLog(
      `pending writeback delivered conversationId=${shortId(entry.conversationId)} clientId=${shortId(client.clientId)} reason=${reason} replyLen=${entry.assistantReply.length}`,
    );
    return true;
  }

  /**
   * SSE 建连 / 主控心跳时的自动补推入口。
   *
   * 匹配条件全部满足才推送：未过期暂存、`hasOpenChat`、非生成中、角色卡 +
   * 聊天 ID 严格匹配。节流 5 秒，避免前端写盘期间被常规心跳重复触发。
   */
  protected maybeDeliverPendingWriteback(
    client: WritebackClientView | null | undefined,
    reason: string,
    options: { bypassThrottle?: boolean } = {},
  ): boolean {
    // 未开启断联恢复时绝不做任何额外工作，电脑桌面路径保持零变化。
    if (!this.recoveryEnabled) return false;
    if (!client) return false;
    if (client.generating === true) return false;
    if (client.hasOpenChat !== true) return false;
    // 新连接上的第一拍「已打开聊天」心跳立刻补推一次，不受 5 秒节流限制。
    const firstProbe = client.writebackProbePending === true;
    if (firstProbe) client.writebackProbePending = false;
    const bypassThrottle = options.bypassThrottle === true || firstProbe;
    this.prunePendingWritebacks();
    const store = this.state.pendingWritebacks;
    if (!store) return false;
    const now = Date.now();
    for (const entry of Object.values(store)) {
      if (!entry) continue;
      if (Number(entry.expiresAt) <= now) continue;
      if (!this.pendingWritebackMatchesClient(entry, client)) continue;
      if (!bypassThrottle) {
        const lastDelivered = Number(entry.lastDeliveredAt);
        if (
          Number.isFinite(lastDelivered) &&
          lastDelivered > 0 &&
          now - lastDelivered < PENDING_WRITEBACK_REDELIVER_INTERVAL_MS
        ) {
          continue;
        }
      }
      return this.deliverPendingWriteback(client, entry, reason);
    }
    return false;
  }

  /* ------------------------------------------------------------------ *
   * Item 4：压缩锚点提交（只允许在 `/complete` 成功落盘时调用）
   * ------------------------------------------------------------------ */

  /**
   * 把本轮 `/prepare` 收到的压缩锚点提交到会话持久化状态。
   *
   * 红线：
   * - 只在 `handleComplete` 的成功分支（Diff 快照已原子提交）调用；
   * - 只接受非空字符串 / 非负整数，任何脏值一律不覆盖既有锚点；
   * - 绝不写入 `lastSeenCompactionId` 以外的任何状态。
   */
  private commitCompactionAnchor(
    committed: ConversationPromptState,
    previous: ConversationPromptState | undefined,
    turn: ActiveTurn,
  ): void {
    try {
      const latestId = String(turn.compactionLatestId ?? '').trim();
      const count = Number(turn.compactionCount);
      const target = committed as CompactionAwareConversationState;
      const source = previous as CompactionAwareConversationState | undefined;
      // 普通轮次不带压缩字段时必须**继承**旧锚点：`pendingState` 由
      // diff-engine 生成，不含本字段，直接覆盖会导致锚点在下一轮丢失。
      const previousId = String(source?.lastSeenCompactionId ?? '').trim();
      const previousCount = Number(source?.lastSeenCompactionCount);
      if (latestId) {
        target.lastSeenCompactionId = latestId;
      } else if (previousId) {
        target.lastSeenCompactionId = previousId;
      }
      if (Number.isFinite(count) && count > 0) {
        target.lastSeenCompactionCount = Math.trunc(count);
      } else if (Number.isFinite(previousCount) && previousCount > 0) {
        target.lastSeenCompactionCount = Math.trunc(previousCount);
      }
      if (turn.compactionRebuild) {
        bridgeLog(
          `compaction anchor persisted conversationId=${shortId(turn.conversationId)} latestId=${previewText(latestId, 40)} count=${Math.max(0, Math.trunc(Number(count) || 0))}`,
        );
      }
    } catch {
      // 锚点提交异常绝不影响回合落盘。
    }
  }

  /* ------------------------------------------------------------------ *
   * Item 5：溢出分片实际读取数的最终收敛
   * ------------------------------------------------------------------ */

  /**
   * 把「PreToolUse 上报」与「stop.ts transcript 统计」合并为可信读取数。
   *
   * 规则（严格按任务书）：
   * - 取 `Math.max(activeTurn.overflowChunksRead, reportedOverflowChunksRead)`；
   * - 若本轮 `overflowChunkCount > 0`，结果必须收敛到 `[0, overflowChunkCount]`；
   * - 本轮没有溢出的历史分片读取一律按 0 计（绝不虚报）；
   * - 任何异常都静默忽略，绝不影响 `/complete` 主链路。
   */
  private settleOverflowChunksRead(
    turn: ActiveTurn,
    body: Record<string, any>,
  ): void {
    try {
      const chunkCount = Math.max(
        0,
        Math.trunc(Number(turn.debugOverflowChunkCount) || 0),
      );
      const reportedRaw = Number(
        body?.overflowChunksRead ?? body?.overflow_chunks_read,
      );
      const reported =
        Number.isFinite(reportedRaw) && reportedRaw > 0
          ? Math.trunc(reportedRaw)
          : 0;
      const rawRead = Math.max(
        0,
        Math.trunc(Number(turn.overflowChunksRead) || 0),
      );
      // 报文口径：`Math.max(activeTurn.overflowChunksRead, reported)`。
      let settled = Math.max(rawRead, reported);
      // 硬上限：本轮实际落盘的分片总数（防止重复上报 / 跨轮路径虚高）。
      if (chunkCount > 0) {
        settled = Math.min(settled, chunkCount);
      } else {
        // 本轮完全没溢出：历史分片读取一律不计入本轮。
        settled = 0;
      }
      turn.overflowChunksRead = Math.max(0, settled);
      if (turn.debugRecordId !== null) {
        this.debugTelemetry.updateTurn(turn.debugRecordId, {
          overflowChunksRead: turn.overflowChunksRead,
        });
      }
      if (reported > 0 || rawRead > 0) {
        bridgeLog(
          `overflow chunks read conversationId=${shortId(turn.conversationId)} hook=${rawRead} stop=${reported} settled=${turn.overflowChunksRead} total=${chunkCount}`,
        );
      }
    } catch {
      // 统计合并异常绝不影响 /complete。
    }
  }

  /* ------------------------------------------------------------------ *
   * Step 15：PreToolUse 溢出分片读取遥测
   * ------------------------------------------------------------------ */

  /**
   * 读取本会话的溢出分片目录（`<PLUGIN_DATA>/prompt-overflow/<safeConvId>`）。
   *
   * 路径清洗规则与 `prompt-overflow.ts` / `hooks/pre-tool-use.ts` 逐字一致。
   */
  private promptOverflowDirFor(conversationId: string): string {
    const safeConvId = String(conversationId ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(
      this.options.pluginDataDir,
      PROMPT_OVERFLOW_DIR_NAME,
      safeConvId || 'default',
    );
  }

  /**
   * 判定目标路径是否为「本回合当前溢出的分片文件」。
   *
   * 只做字符串层面的目录 / 文件名比对（绝不 stat 磁盘）：
   * - 必须恰好落在本会话分片目录下一层；
   * - 文件名必须匹配 `turn-<本轮令牌>-chunk-<n>.md`；
   * - 本回合未溢出的历史分片（旧 turnToken）一律不算。
   */
  private matchesCurrentTurnOverflowChunk(
    turn: ActiveTurn,
    rawPath: unknown,
  ): boolean {
    if (typeof rawPath !== 'string') return false;
    const candidate = rawPath.trim();
    if (!candidate || candidate.includes('\0')) return false;
    if (!turn.debugOverflowChunkCount) return false;

    const safeConvDir =
      String(turn.conversationId ?? '')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
    const allowedDir = turn.hookOverflowCacheDir
      ? path.resolve(turn.hookOverflowCacheDir, safeConvDir)
      : this.promptOverflowDirFor(turn.conversationId);
    const resolvedTarget = path.resolve(candidate);
    const normalize = (value: string): string =>
      process.platform === 'win32' ? value.toLowerCase() : value;
    const relative = path.relative(normalize(allowedDir), normalize(resolvedTarget));
    if (!relative || relative === '.') return false;
    if (path.isAbsolute(relative)) return false;
    if (relative === '..' || relative.startsWith('..')) return false;
    if (relative.includes('/') || relative.includes('\\')) return false;

    const safeToken = sanitizeTurnToken(turn.turnToken);
    const expected = new RegExp(
      '^ctx-' + escapeRegExp(safeToken) + '-\\d+\\.md$',
      'i',
    );
    return expected.test(relative);
  }

  /**
   * 记录一次 `PreToolUse` 工具校验结果（`overflow` 类别）。
   *
   * 放行：累加 `activeTurn.overflowChunksRead` 并记一条 `info` 事件；
   * 拒绝：记一条 `warn` 事件。两者都**绝不**记录工具参数正文。
   */
  recordToolCheck(input: {
    conversationId?: string;
    toolName?: string;
    decision: 'allow' | 'deny';
    targetPath?: string;
    reason?: string;
  }): void {
    try {
      const conversationId = String(input?.conversationId ?? '').trim();
      const toolName = previewText(input?.toolName, 60);
      const decision = input?.decision === 'allow' ? 'allow' : 'deny';
      const turn = this.activeTurn;
      const sameTurn =
        !!turn &&
        turn.state === 'awaiting_completion' &&
        turn.conversationId === conversationId;

      if (decision === 'allow') {
        if (sameTurn && this.matchesCurrentTurnOverflowChunk(turn, input?.targetPath)) {
          // 未去重命中数：同一分片被重复读取时会重复累加，
          // `/complete` 时用 `stop.ts` 的去重统计取大自愈。
          turn.overflowChunksReadHits += 1;
          const chunkCount = Math.max(
            0,
            Math.trunc(Number(turn.debugOverflowChunkCount) || 0),
          );
          turn.overflowChunksRead = Math.min(
            turn.overflowChunksRead + 1,
            chunkCount > 0 ? chunkCount : turn.overflowChunksRead + 1,
          );
          if (turn.debugRecordId !== null) {
            this.debugTelemetry.updateTurn(turn.debugRecordId, {
              overflowChunksRead: turn.overflowChunksRead,
            });
          }
        }
        this.recordDebugEvent({
          level: 'info',
          category: 'overflow',
          event: 'overflow_chunk_read',
          conversationId,
          summary: '已放行读取本轮提示词分片',
          details: {
            tool: toolName,
            decision,
            chunksRead: sameTurn ? turn.overflowChunksRead : 0,
            ...(sameTurn && turn.debugOverflowChunkCount
              ? { chunkCount: turn.debugOverflowChunkCount }
              : {}),
          },
        });
        return;
      }

      this.recordDebugEvent({
        level: 'warn',
        category: 'overflow',
        event: 'tool_denied',
        conversationId,
        summary: '已拦截工具调用（叙事护栏）',
        details: {
          tool: toolName,
          decision,
          ...(input?.reason ? { reason: previewText(input.reason, 60) } : {}),
        },
      });
    } catch {
      // 遥测异常绝不影响工具门禁主链路。
    }
  }
  /* ------------------------------------------------------------------ *
   * Step 15：调试遥测对外入口
   * ------------------------------------------------------------------ */

  /** 当前在线客户端的脱敏摘要（clientId 截短为 8 位）。 */
  private buildDebugClientSummaries(): DebugClientSummary[] {
    const leaderId = this.getActiveLeaderClientIdForDebug();
    const summaries: DebugClientSummary[] = [];
    for (const client of this.sseClients) {
      const conversationId = String(client.conversationId ?? '').trim();
      const hostKind: DebugClientSummary['hostKind'] =
        client.standaloneWindow === true
          ? 'external'
          : client.hostBound === true
            ? 'panel'
            : 'unknown';
      summaries.push({
        clientId: shortId(client.clientId),
        ...(conversationId ? { conversationId } : {}),
        hostKind,
        isLeader: leaderId !== '' && client.clientId === leaderId,
        visible: client.visible === true,
        ...(client.characterName ? { characterName: client.characterName } : {}),
        ...(client.chatId ? { chatId: client.chatId } : {}),
      });
    }
    return summaries;
  }

  /** 主控 clientId（子类覆盖提供；基类无主控概念时返回空串）。 */
  protected getActiveLeaderClientIdForDebug(): string {
    return '';
  }

  /** 该会话的层栈长度与水位阈值（缺省 0 / 默认阈值）。 */
  private buildDebugConversationSummaries(): DebugConversationSummary[] {
    const conversations = this.state.conversations ?? {};
    const summaries: DebugConversationSummary[] = [];
    for (const [conversationId, rawConversation] of Object.entries(conversations)) {
      if (!rawConversation || typeof rawConversation !== 'object') continue;
      const conversation = rawConversation as ConversationBridgeState;
      const layers = Array.isArray(conversation.turnLayers)
        ? conversation.turnLayers
        : [];
      const totalTurns = Number(conversation.totalTurns);
      const layerCount =
        layers.length > 0
          ? layers.length
          : Number.isFinite(totalTurns) && totalTurns > 0
            ? Math.trunc(totalTurns)
            : 0;
      const characterName = String(conversation.characterName ?? '').trim();
      const chatId = String(conversation.chatId ?? '').trim();
      const tokenSummary = this.debugTelemetry.getConversationTokenSummary(
        conversationId,
      );
      summaries.push({
        conversationId,
        shortConversationId: shortId(conversationId),
        enabled: conversation.enabled === true,
        pausedByMismatch: conversation.pausedByMismatch === true,
        ...(characterName ? { characterName } : {}),
        ...(chatId ? { chatId } : {}),
        totalTurns:
          Number.isFinite(totalTurns) && totalTurns > 0 ? Math.trunc(totalTurns) : 0,
        layerCount,
        layerWaterline: LAYER_WATERLINE_THRESHOLD,
        forceFullNextTurn: conversation.forceFullNextTurn === true,
        ...(tokenSummary ? { tokenSummary } : {}),
        ...(conversation.updatedAt ? { updatedAt: conversation.updatedAt } : {}),
      });
    }
    summaries.sort((left, right) => {
      const leftAt = Date.parse(String(left.updatedAt ?? ''));
      const rightAt = Date.parse(String(right.updatedAt ?? ''));
      const leftMs = Number.isFinite(leftAt) ? leftAt : 0;
      const rightMs = Number.isFinite(rightAt) ? rightAt : 0;
      return rightMs - leftMs;
    });
    return summaries;
  }

  /**
   * 聚合完整调试遥测快照（`GET /debug/telemetry`）。
   *
   * 传入 `filterConversationId` 时只筛选 `turns` / `events`；`clients` 与
   * `conversations` 仍完整返回，便于概览展示当前桥接全局状态。
   */
  getDebugTelemetrySnapshot(filterConversationId?: string): DebugTelemetrySnapshot {
    const cid = String(filterConversationId ?? '').trim();
    const now = Date.now();
    const turn = this.activeTurn;
    const elapsed = turn ? Math.max(0, now - turn.turnStartedAt) : undefined;
    const snapshot: DebugTelemetrySnapshot = {
      generatedAt: nowIso(),
      uptimeMs: this.debugTelemetry.getUptimeMs(now),
      activeAgyConversationId: this.activeAgyConversationId,
      activeTurnState: this.getActiveTurnState(),
      ...(turn?.conversationId ? { activeTurnConversationId: turn.conversationId } : {}),
      ...(elapsed !== undefined ? { activeTurnElapsedMs: elapsed } : {}),
      backgroundRejectedTotal: this.backgroundRejectedCount,
      clients: this.buildDebugClientSummaries(),
      conversations: this.buildDebugConversationSummaries(),
      turns: cid ? this.debugTelemetry.getTurns(cid) : this.debugTelemetry.getTurns(),
      events: cid ? this.debugTelemetry.getEvents(cid) : this.debugTelemetry.getEvents(),
    };
    return snapshot;
  }

  /**
   * 清空内存调试遥测（`POST /debug/clear`）。
   *
   * 默认只清空 `turns` / `events`，活跃绑定、会话状态与 Token 摘要保持不变
   * （既有单测明的契约）。需要连带清理有上限的 `conversationTokens` 时，
   * 显式传 `{ includeConversationTokens: true }`（P1-2：提供可清理能力）。
   */
  clearDebugTelemetry(options: { includeConversationTokens?: boolean } = {}): void {
    this.debugTelemetry.clear({
      includeConversationTokens: options?.includeConversationTokens === true,
    });
  }
  /* ------------------------------------------------------------------ *
   * 中止 / 退出
   * ------------------------------------------------------------------ */

  /**
   * 记录被中止回合的原始 chat 游标（Step 11.6）。
   *
   * 只有浏览器已经在 `context.generate` 前上报过 `chatLengthBefore` 才会记录：
   * 此时酒馆可能已写入新用户消息 / 插件召回楼层，但层栈没有对应快照。
   * 下一次 `/prepare`（无层可弹时）会先把酒馆截断回该游标。
   */
  private rememberAbortedTurnRollback(turn: ActiveTurn): void {
    const raw = Number(turn.stChatLengthBefore);
    if (!Number.isFinite(raw) || raw < 0) return;
    const chatLength = Math.trunc(raw);
    const conversation = this.ensureConversationState(turn.conversationId);
    conversation.pendingRollbackChatLength = chatLength;
    conversation.updatedAt = nowIso();
    this.saveState();
    bridgeLog(
      `abort rollback checkpoint conversationId=${shortId(turn.conversationId)} turnToken=${shortId(turn.turnToken)} rollbackToChatLength=${chatLength}`,
    );
  }

  private abortTurn(reason: string, resolvePrepare: boolean): void {
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = null;
    this.rememberAbortedTurnRollback(turn);
    // Step 15：被中止的回合同样留痕（幂等，已落库的记录不会被重复写入）。
    try {
      this.settleTurnDebug(turn, 'aborted', {
        errorReason: previewText(reason, 120),
        stChatLengthAfter: this.latestLayerChatLengthAfter(turn.conversationId),
      });
    } catch {
      // 遥测异常绝不影响中止主链路。
    }

    // abort 的回合不提交 Diff 快照，用户重发时仍能获得正确注入。
    turn.pendingConversationState = null;
    turn.diffMode = null;

    bridgeLog(
      `abort turn reason=${previewText(reason)} turnToken=${shortId(turn.turnToken)} conversationId=${shortId(turn.conversationId)} pendingCompletion=${!!turn.pendingCompletion} hasPrepareResolver=${!!turn.resolvePrepare}`,
    );

    if (turn.promptTimer) {
      clearTimeout(turn.promptTimer);
      turn.promptTimer = null;
    }
    // Task 18 模块 1B：中止即收口，绝不能留下悬挂的断连宽限计时器。
    this.clearDisconnectAbortTimer(turn);

    this.finishCompletion(turn.pendingCompletion, null);

    const resolver = turn.resolvePrepare;
    turn.resolvePrepare = null;
    if (resolvePrepare && resolver) {
      resolver(
        this.plainBlock(`⚠️ ${reason}。本轮未消耗模型调用。`),
      );
    }

    this.broadcast('TURN_ABORTED', {
      conversationId: turn.conversationId,
      reason,
    });
    // 场景 A：中途停止 / 发送前处理中止 / 提前断连 —— 本轮没有落层，
    // 必须在 `TURN_ABORTED` 之后再恢复并广播状态，确保前端先退出 generating 态，
    // 紧随其后的 `STATUS_UPDATE` 才能立即点亮底栏捕获条（`shutdown()` 走单独路径不广播）。
    this.restoreConsumedCardActionIfEmpty(turn, 'abort_turn');
  }

  /** 停用/退出时释放所有连接与定时器。 */
  shutdown(): void {
    // 进入停机态：后续 `dropClient` 绝不再按 SSE 计数重建巡检定时器。
    this.stopRequested = true;
    // 阶段 ①/②：必须先唤醒并清理所有挂起项，绝不留下永不 resolve 的
    // Promise 让进程 / 测试退出时挂起。
    for (const waiter of [...this.uiLeaderWaiters]) {
      this.settleUiWaiter(waiter, null);
    }
    for (const waiter of [...this.writebackAckWaiters]) {
      this.settleWritebackWaiter(waiter, false);
    }
    this.deferredInputs.clear();
    if (this.stalePruneTimer) {
      clearInterval(this.stalePruneTimer);
      this.stalePruneTimer = null;
    }
    this.stopTitlePolling();
    for (const timer of this.titleSyncTimers.values()) {
      clearTimeout(timer);
    }
    this.titleSyncTimers.clear();
    this.clearLeftSwitching();
    const turn = this.activeTurn;
    this.activeTurn = null;
    if (turn?.promptTimer) clearTimeout(turn.promptTimer);
    // Task 18 模块 1B：退出时一并清理断连宽限计时器，杜绝句柄泄漏。
    this.clearDisconnectAbortTimer(turn);
    this.finishCompletion(turn?.pendingCompletion ?? null, null);
    // P1-1：停机 / 重载时若仍有挂起的 `/prepare`，必须像 `abortTurn()` 一样结算
    // `resolvePrepare`，否则 HTTP 请求永不返回（Hook 进程与前端一起挂死）。
    if (turn?.resolvePrepare) {
      const resolver = turn.resolvePrepare;
      turn.resolvePrepare = null;
      try {
        resolver(
          this.plainBlock('⚠️ 桥接已停止。本轮未消耗模型调用。'),
        );
      } catch {
        // 结算异常绝不影响停机主链路。
      }
    }

    for (const client of [...this.sseClients]) {
      this.dropClient(client);
    }
    this.sseClients.clear();
    // 明确下线：让 PreInvocation 立即回到零网络快路径。
    this.refreshStandalonePresence(true);
  }

  /** `shutdown()` 的语义别名（与外部 dispose 约定保持一致）。 */
  dispose(): void {
    this.shutdown();
  }
}
