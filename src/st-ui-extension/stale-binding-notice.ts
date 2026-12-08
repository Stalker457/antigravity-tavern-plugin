/**
 * Step 14-Fix9：失效绑定自动清理的一次性用户提示。
 *
 * 服务端清理「AGY 会话 ↔ 酒馆聊天」失效绑定后，会在 STATUS_UPDATE /
 * 心跳响应里携带 `staleBindingNotice`。本模块只负责：
 * 1. 校验提示是否适用于当前面板；
 * 2. 按「会话 ID + 清理时间」去重（同一次清理只提示一次，新一次清理仍可提示）；
 * 3. 可选地把最近去重键持久化到 localStorage，页面刷新后绝不重复弹出历史提示；
 * 4. 通过 toastr.warning 展示，toastr 不可用时回退到可见横幅。
 *
 * 文案红线：任何回退文本都不得包含方位词（左/右/侧栏等），避免
 * 内置面板与独立窗口出现方向相反的误导。
 */
import type { StaleBindingNotice } from '../shared/protocol.js';

/** 方向性词：回退文案与最终展示文本都必须清零。 */
const DIRECTIONAL_WORD_PATTERN = /左侧|右侧|左边|右边|侧边栏|侧栏/g;

/** 提示标题（与桥接状态条保持同一品牌）。 */
export const STALE_BINDING_NOTICE_TITLE = 'Antigravity Tavern';

/** 已展示提示 key 的默认持久化键。 */
export const STALE_BINDING_NOTICE_STORAGE_KEY = 'agy_tavern_seen_stale_notices_v1';

/** 默认最多持久化的去重键数量（FIFO 裁剪）。 */
export const STALE_BINDING_NOTICE_MAX_PERSISTED_KEYS = 50;

export interface StaleBindingNoticePanelScope {
  standaloneWindow: boolean;
  hostConversationId?: unknown;
  /** 独立窗口实时跟随的活跃会话（空串 = 设置页 / 未选中 / leaving 空窗）。 */
  activeConversationId?: unknown;
}

/**
 * 浏览器存储的最小结构。
 *
 * 只依赖 getItem / setItem，浏览器 `Storage` 与之结构兼容；单测可传入内存
 * fake。访问必须由调用方与本模块双重容错（隐私模式 / 受限 iframe 会抛错）。
 */
export interface StaleBindingNoticeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 去除方位词并压缩多余空白；最终仍为空时返回空串交给上层兜底。 */
export function sanitizeDirectionalWords(text: string): string {
  return String(text ?? '')
    .replace(DIRECTIONAL_WORD_PATTERN, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 与协议 `StaleBindingNotice` 对齐的运行时归一化（非法载荷返回 null）。 */
export function normalizeStaleBindingNotice(
  value: unknown,
): StaleBindingNotice | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const conversationId = readText(raw.conversationId);
  if (!conversationId) return null;
  const reason =
    raw.reason === 'conversation_missing' || raw.reason === 'chat_missing'
      ? raw.reason
      : '';
  if (!reason) return null;

  const clearedAtRaw = Number(raw.clearedAt);
  const clearedAt =
    Number.isFinite(clearedAtRaw) && clearedAtRaw > 0
      ? Math.trunc(clearedAtRaw)
      : 0;

  const notice: StaleBindingNotice = {
    conversationId,
    reason,
    clearedAt,
    message: readText(raw.message),
  };
  const characterName = readText(raw.characterName);
  if (characterName) notice.characterName = characterName;
  const chatId = readText(raw.chatId);
  if (chatId) notice.chatId = chatId;
  if (typeof raw.pendingForAgy === 'boolean') {
    notice.pendingForAgy = raw.pendingForAgy;
  }
  return notice;
}

/**
 * 提示是否适用于当前面板。
 *
 * - `conversation_missing` 是全局清理事件，任何面板都允许提示一次；
 * - 会话级 `chat_missing` 只允许通知会话与本面板当前会话一致时提示；
 * - 独立窗口以实时 `activeConversationId` 为准，内置面板以宿主
 *   `hostConversationId` 为准；
 * - 当前会话为空（设置页 / 未选中 / leaving 空窗）时，仅放行
 *   `conversation_missing`，绝不把别的会话的 `chat_missing` 弹到空面板上。
 */
export function shouldShowStaleBindingNotice(
  notice: StaleBindingNotice,
  scope: StaleBindingNoticePanelScope,
): boolean {
  if (notice.reason === 'conversation_missing') return true;
  const scopedConversationId = readText(
    scope.standaloneWindow
      ? scope.activeConversationId
      : scope.hostConversationId,
  );
  if (!scopedConversationId) return false;
  return notice.conversationId === scopedConversationId;
}

/**
 * 去重键：`${conversationId}#${clearedAt}`。
 *
 * 同一会话在不同时间点发生的新一次清理（clearedAt 不同）仍会提示一次；
 * 同一次历史清理（会话 + 清理时间均相同）绝不会重复弹。非法 clearedAt
 * 统一回退为 0，保证旧载荷也能稳定去重。
 */
export function staleBindingNoticeKey(notice: StaleBindingNotice): string {
  const clearedAtRaw = Number(notice.clearedAt);
  const clearedAt =
    Number.isFinite(clearedAtRaw) && clearedAtRaw > 0 ? clearedAtRaw : 0;
  return `${readText(notice.conversationId)}#${String(clearedAt)}`;
}

/**
 * 面向用户的纯文本；notice.message 缺失时使用中性兜底文案。
 *
 * 兜底文案只引导用户点击状态栏「开启桥接」重新绑定，不含旧版手动初始化指令，
 * 也不含任何方位词（内置面板与独立窗口方向相反）。
 */
export function formatStaleBindingNoticeText(notice: StaleBindingNotice): string {
  const fallback =
    notice.reason === 'conversation_missing'
      ? `原绑定的 AGY 会话（${notice.conversationId}）已不存在，已自动清理失效绑定。如需继续，点击状态栏「开启桥接」即可重新绑定。`
      : `原绑定的酒馆聊天「${notice.chatId || notice.conversationId}」已不存在，已自动清理失效绑定并解除暂停。打开目标聊天后点击状态栏「开启桥接」即可重新绑定。`;
  const text = sanitizeDirectionalWords(notice.message);
  return text || sanitizeDirectionalWords(fallback);
}

export interface StaleBindingNoticePresenterOptions {
  /** 每次展示前读取当前面板作用域（宿主会话可能因显式重绑而变化）。 */
  scope: () => StaleBindingNoticePanelScope;
  /** 首选通道：toastr.warning 包装；不可用 / 抛错时自动回退。 */
  warning?: (message: string, title: string) => void;
  /** 回退通道：必须创建用户可见的横幅 / 状态提示。 */
  fallback?: (message: string, title: string) => void;
  title?: string;
  /**
   * 外部去重集合（默认内部新建）。
   *
   * index.ts 传入进程级 `Set<string>`，便于源码契约与诊断直接观察
   * 「本次页面生命周期内展示过哪些清理」。持久化 key 会在构造时合并进来。
   */
  seenKeys?: Set<string>;
  /**
   * 可选持久层（通常为 localStorage）。未传时保持纯内存行为，单测完全隔离。
   *
   * 任何 getItem / setItem 异常都会被吞掉并安全降级为内存去重。
   */
  storage?: StaleBindingNoticeStorage;
  /** 持久化键，默认 {@link STALE_BINDING_NOTICE_STORAGE_KEY}。 */
  storageKey?: string;
  /** 最多持久化的去重键数量，默认 50；写入时按 FIFO 裁剪。 */
  maxPersistedKeys?: number;
}

function normalizeMaxPersistedKeys(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return STALE_BINDING_NOTICE_MAX_PERSISTED_KEYS;
  const truncated = Math.trunc(numeric);
  return truncated > 0 ? truncated : STALE_BINDING_NOTICE_MAX_PERSISTED_KEYS;
}

/**
 * 一次性提示展示器（进程内去重 + 可选跨刷新持久化）。
 *
 * 同一 `conversationId + clearedAt` 无论从 STATUS_UPDATE、心跳响应还是
 * `/ui/config` 重复送达，都只会触发一次 warning；同一会话的新一次清理
 * 因 clearedAt 不同仍会正常提示。
 */
export class StaleBindingNoticePresenter {
  private readonly seen: Set<string>;
  private readonly options: StaleBindingNoticePresenterOptions;
  private readonly storage: StaleBindingNoticeStorage | undefined;
  private readonly storageKey: string;
  private readonly maxPersistedKeys: number;

  constructor(options: StaleBindingNoticePresenterOptions) {
    this.options = options;
    this.seen = options.seenKeys ?? new Set<string>();
    let storage: StaleBindingNoticeStorage | undefined;
    try {
      storage = options.storage;
    } catch {
      // 受限 iframe 下读取 storage 属性本身都可能抛错：降级为纯内存。
      storage = undefined;
    }
    this.storage = storage;
    this.storageKey =
      readText(options.storageKey) || STALE_BINDING_NOTICE_STORAGE_KEY;
    this.maxPersistedKeys = normalizeMaxPersistedKeys(
      options.maxPersistedKeys,
    );
    this.hydrateSeenKeys();
  }

  /** 已展示过的去重键集合（只读快照，供单测断言）。 */
  get seenKeys(): string[] {
    return [...this.seen];
  }

  /**
   * 归一化 -> 作用域过滤 -> 去重 -> 展示 -> 持久化。
   *
   * @returns 本次是否真正展示（重复 / 不适用 / 非法载荷均为 false）。
   */
  maybeShow(value: unknown): boolean {
    const notice = normalizeStaleBindingNotice(value);
    if (!notice) return false;

    let scope: StaleBindingNoticePanelScope;
    try {
      scope = this.options.scope();
    } catch {
      scope = { standaloneWindow: false, hostConversationId: '' };
    }
    if (!shouldShowStaleBindingNotice(notice, scope)) return false;

    const key = staleBindingNoticeKey(notice);
    if (this.seen.has(key)) return false;
    this.seen.add(key);

    const title = this.options.title || STALE_BINDING_NOTICE_TITLE;
    const message = formatStaleBindingNoticeText(notice);
    let shown = false;
    if (typeof this.options.warning === 'function') {
      try {
        this.options.warning(message, title);
        shown = true;
      } catch {
        shown = false;
      }
    }
    if (!shown && typeof this.options.fallback === 'function') {
      try {
        this.options.fallback(message, title);
      } catch {
        // 展示失败也不能影响 SSE / 心跳主链路。
      }
    }
    // 新提示已通过作用域过滤并计入去重，展示通道异常也不回滚去重记录。
    this.persistSeenKeys();
    return true;
  }

  /** 清空内存去重集合（页面重新加载 / 单测复位使用）；持久化记录保留。 */
  reset(): void {
    this.seen.clear();
  }

  /** 构造时合并持久化记录；任何异常都安全降级为纯内存。 */
  private hydrateSeenKeys(): void {
    if (!this.storage) return;
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return;
    }
    if (typeof raw !== 'string' || raw.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) return;

    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const key = item.trim();
      if (!key) continue;
      this.seen.add(key);
    }
  }

  /** 成功展示后写回最近 N 条 key；FIFO 裁剪依赖 Set 的插入顺序。 */
  private persistSeenKeys(): void {
    if (!this.storage) return;
    try {
      const keys = [...this.seen].slice(-this.maxPersistedKeys);
      this.storage.setItem(this.storageKey, JSON.stringify(keys));
    } catch {
      // localStorage 配额耗尽 / 隐私模式 / 受限 iframe：保持内存去重即可。
    }
  }
}
