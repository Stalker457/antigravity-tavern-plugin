/**
 * ACP 模式独立前端入口（engineMode === 'acp' 的整页接管）。
 *
 * 洁净双支路契约：index.ts 的 boot() 首跳读取 GET /ui/engine-mode，命中 acp 时
 * **直接运行本文件并立即 return**，完全不加载安全模式的 ui-lock 锁框 /
 * audio-keepalive / leader-standby / standby-guard / aux-pane-bridge 发送劫持 /
 * !go 捕获条 / pausedByMismatch / reconcile-assistant 等任何模块。
 *
 * 本文件只做四件事：
 * 1. 复用 settings-binder.ts 把酒馆 Custom OpenAI 端点绑定到 Bridge；
 * 2. 挂载独立极简 ACP 状态栏（不依赖安全模式锁框逻辑）；
 * 3. 人类意图预登记（GENERATION_STARTED + isTrusted 手势 + 250ms 去抖）；
 * 4. 轻量 SSE 订阅（HELLO / STATUS_UPDATE / BACKGROUND_LLM_REJECTED /
 *    ENGINE_MODE_CHANGED / ACP_TURN_ERROR / ACP_PROMPT_CHUNKED）。
 *
 * 硬红线：
 * - 绝不触碰 #send_textarea / #send_but / 重生成 / 划卡 / 续写 / 停止按钮，
 *   100% 保持 SillyTavern 原生直聊与原生流式体验；
 * - 零 node:* 导入、零 window.confirm / window.alert、零方向词。
 */
import {
  BridgeClient,
  normalizeAcpContextBreakdown,
  normalizeAcpContextUsage,
  normalizeAcpPromptChunkedEvent,
  normalizeAcpTurnErrorEvent,
  normalizeModelsUpdatedEvent,
  normalizeAcpUsageOverview,
  normalizeAcpUsageStats,
  normalizeEngineModeResponse,
  normalizeOfficialQuotaSnapshot,
  formatOfficialQuotaErrorText,
  readTailSwipeState,
  resolveAuthStatusAuthenticated,
  normalizeAcpAutoRefreshConfig,
  normalizeAcpCacheFreshness,
  normalizeAcpKeepAliveConfig,
  normalizeAcpSessionPolicy,
  normalizeAcpSessionRefreshHint,
  createDefaultAcpAutoRefreshConfig,
  type AcpAutoRefreshConfig,
  type AcpCacheFreshnessInfo,
  type AcpContextBreakdown,
  type AcpContextUsage,
  type AcpSessionPolicy,
  type AcpSessionRefreshHint,
  type AcpUsageDashboardResponse,
  type AcpUsageOverview,
  type AgyModelOption,
  type AgyModelsResponse,
  type BridgeHealthInfo,
  type BridgeReadiness,
  type AcpLedgerChatIdentity,
  type HumanIntentRequest,
  type OfficialQuotaSnapshot,
} from './bridge-client.js';
import type { AcpUsageLike } from '../shared/ui/acp-constants.js';
import {
  createPromptInspectorModal,
  type PromptInspectorHandle,
} from './prompt-inspector-modal.js';
import {
  createConsoleModal,
  type ConsoleModalClient,
  type ConsoleModalHandle,
} from './console-modal.js';
import {
  createTurnErrorAlertModal,
  shouldShowPersistentTurnErrorModal,
  type TurnErrorAlertModalHandle,
} from '../shared/ui/turn-error-alert-modal.js';
import {
  activateBridgeConnectionProfile,
  classifyBridgeEndpoint,
  hasBridgeHistory,
  migrateLegacyBridgeModelInPlace,
  isBridgeUrl,
  preserveBridgeMessageRoles,
  readApiRouteSnapshot,
  type ApiRouteSnapshot,
  type BridgeEndpointIdentity,
  ensureApiConnected,
  isApiConnected,
  restoreUserConnectionProfile,
  type BridgeBinding,
} from './settings-binder.js';
import {
  mountExtensionMenu,
  type ExtensionMenuHandle,
} from './extension-menu.js';
import {
  collectActivePresetSnapshot,
  collectPromptSourceHints,
  trimPresetSnapshotForTrace,
} from './preset-snapshot.js';

import {
  ACP_FRESH_SESSION_BUSY_TEXT,
  ACP_TURN_TICKET_RETRY_TEXT,
  ACP_FRESH_SESSION_SUCCESS_TEXT,
  ACP_FRESH_SESSION_DONE_FLASH_MS,
  ACP_FRESH_SESSION_CONFIRM_WINDOW_MS,
  ACP_FRESHNESS_TICK_MS,
  ACP_SWITCH_SAFE_LOCKED_TOOLTIP,
  formatAcpStatusText,
  applySelectedModel,
  ACP_QUOTA_COOLDOWN_HINT_TEXT,
  ACP_QUOTA_COOLDOWN_FALLBACK_SEC,
  formatQuotaCooldownHint,
  type AcpStatusBarHandle,
  mountAcpStatusBar,
} from '../shared/ui/acp-status-bar.js';
export * from '../shared/ui/acp-status-bar.js';
import {
  createToolPromptMacroSyncState,
  updateToolPromptMacroSyncCache,
  syncToolPromptsBeforeSend,
} from '../shared/ui/tool-prompt-sync.js';
export * from '../shared/ui/tool-prompt-sync.js';
/** 人类意图预登记去抖窗口（毫秒）。 */
export const ACP_HUMAN_INTENT_DEBOUNCE_MS = 250;
/** 「扩展程序」菜单暂停成功后的中文轻提示。 */
export const ACP_PAUSE_OK_TEXT =
  '桥接已暂停：后端 ACP 已停止，酒馆已恢复原 API 配置';
/** 「扩展程序」菜单开启成功后的中文轻提示。 */
export const ACP_RESUME_OK_TEXT =
  '桥接已开启：状态栏已恢复，正在重新同步模型与会话';
/** 暂停失败（后端未响应 / 旧服务端 404）。 */
export const ACP_PAUSE_FAILED_TEXT = '暂停桥接失败：后端未响应，请检查酒馆服务状态';
/** 开启失败。 */
export const ACP_RESUME_FAILED_TEXT = '开启桥接失败：后端未响应，请稍后重试';



/**
 * 一次性密签请求头（**小写读取名**）。
 *
 * 与 `src/st-server-plugin/acp-handler.ts` 的 {@link ACP_TURN_TICKET_HEADER}
 * 逐字一致：服务端 `/v1/chat/completions` 只认这个头。
 */
export const ACP_TURN_TICKET_HEADER = 'x-agy-turn-ticket';

/** 一次性密签请求头（**写入 YAML 名**，与 SillyTavern 自定义头的大小写一致）。 */
export const ACP_TURN_TICKET_HEADER_NAME = 'X-Agy-Turn-Ticket';

/**
 * 前端本地待签状态的有效期（毫秒）= 3 分钟。
 *
 * 必须显著大于两段耗时之和：
 * 1. 数据库召回插件在 `GENERATION_STARTED` 阶段用外部 API 做 30～60 秒召回；
 * 2. ST 提示词后处理（「无 / 严格 / 合并」）与正文拼接。
 *
 * 这样主对话抵达 `CHAT_COMPLETION_SETTINGS_READY` 时本地登记依然 100% 有效，
 * 慢速召回插件绝不会被误杀。
 */
export const ACP_PENDING_MAIN_TURN_TTL_MS = 180_000;

/** 允许贴签的主对话意图类型白名单（`''` 视作 normal）。 */
const ALLOWED_MAIN_TURN_TYPES = new Set([
  '',
  'normal',
  'regenerate',
  'swipe',
  'continue',
  'impersonate',
]);

/**
 * 严格判定是否为本插件桥接端点（纯函数，便于单测直调）。
 *
 * 只有 `custom_url` 确实指向本插件 `/api/plugins/agy-tavern-bridge/v1` 时才
 * 贴签；任何第三方端点 / 子路径 / 脏字符一律 false。
 */
export function isAcpBridgeCustomUrl(rawUrl: unknown): boolean {
  return typeof rawUrl === 'string' && isBridgeUrl(rawUrl);
}

/** 归一化 Bridge `/v1` URL：去首尾空白与尾随斜杠（纯函数）。 */
export function normalizeBridgeV1Url(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  return rawUrl.trim().replace(/\/+$/, '');
}

/**
 * 是否应把 `generateData.custom_url` 改写成最新的 `activeBridgeV1Url`（纯函数）。
 *
 * 判定（严格）：
 * 1. `activeBridgeV1Url` 必须是合法非空 URL；
 * 2. 当前 `custom_url` 必须**确实指向本插件**（{@link isAcpBridgeCustomUrl}）；
 * 3. 两者归一化后必须**不同**（同值绝不重复改写，避免无意义的抖动）。
 *
 * 红线：任何第三方 `custom_url` 一律返回 `false` —— 绝不改写别人的端点。
 */
export function shouldRewriteAcpBridgeCustomUrl(
  rawUrl: unknown,
  activeBridgeV1Url: unknown,
): boolean {
  const target = normalizeBridgeV1Url(activeBridgeV1Url);
  return isAcpBridgeCustomUrl(target) &&
    classifyBridgeEndpoint(rawUrl, { activeUrl: target }) === 'verified-legacy';
}

/**
 * 正向白名单校验：本次 `CHAT_COMPLETION_SETTINGS_READY` 载荷是否值得贴签
 * （纯函数，便于单测直调）。
 *
 * 逐条严格校验，任何一条不满足即 false：
 * 1. `generateData` 必须是非空普通对象；
 * 2. `chat_completion_source === 'custom'`（只认自定义 OpenAI 兼容端点）；
 * 3. `isAcpBridgeCustomUrl(custom_url)` 为 true（确实指向本插件桥接端点）；
 * 4. `type` 归一化小写后属于主对话白名单（`undefined` / `null` 视作 `''`）；
 *    `quiet` / `dry_run` / 其余任何值一律 false；
 * 5. 带 `tools[]` / `functions[]` 的请求一律 false（ACP 不代跑工具调用）。
 */
export function isAllowedMainChatSettingsPayload(generateData: unknown, identity?: BridgeEndpointIdentity): boolean {
  if (!generateData || typeof generateData !== 'object' || Array.isArray(generateData)) {
    return false;
  }
  const data = generateData as Record<string, unknown>;
  if (data.chat_completion_source !== 'custom') return false;
  if (!isBridgeUrl(data.custom_url as string, identity)) return false;
  const rawType = data.type === undefined || data.type === null ? '' : data.type;
  const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '\u0000';
  if (!ALLOWED_MAIN_TURN_TYPES.has(type)) return false;
  if (Array.isArray(data.tools) && data.tools.length > 0) return false;
  if (Array.isArray(data.functions) && data.functions.length > 0) return false;
  return true;
}

/**
 * 把一次性密签安全合并进 `generate_data.custom_include_headers`（纯函数）。
 *
 * SillyTavern 后端对该字段使用 `yaml.parse` + `Object.assign`，因此这里严格
 * 按它真正能解析的两种形态输出：
 * 1. 空 / 空白 → 直接给一行 `Header: value`；
 * 2. 以 `{` 开头的合法 JSON 对象 → 复制对象设置字段后 `JSON.stringify`
 *    （JSON 是合法 YAML 1.2，后端照样能解析）；
 * 3. 其余按 YAML 行处理：先过滤掉同名旧行（忽略大小写），再追加新行。
 *
 * **严禁**修改 `SillyTavern.getContext().chatCompletionSettings` 等持久配置：
 * 只改当次 `generateData.custom_include_headers`，票据绝不跨轮存活。
 */
export function mergeCustomIncludeHeadersYaml(
  existing: unknown,
  headerName: string,
  headerValue: string,
): string {
  const name = String(headerName ?? '').trim() || ACP_TURN_TICKET_HEADER_NAME;
  const value = String(headerValue ?? '').trim();
  const appended = name + ': ' + value;
  const raw = typeof existing === 'string' ? existing.trim() : '';
  if (!raw) return appended;

  if (raw.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const merged: Record<string, unknown> = {
          ...(parsed as Record<string, unknown>),
          [name]: value,
        };
        return JSON.stringify(merged);
      }
    } catch {
      // 非法 JSON：按 YAML 行处理。
    }
  }

  // YAML 行模式：剔除同名旧行（含不同大小写），其余原样保留。
  const lowerHeaderName = name.toLowerCase();
  const isSameHeaderLine = (line: string): boolean => {
    const trimmed = String(line ?? '').trim();
    const colon = trimmed.indexOf(':');
    if (colon <= 0) return false;
    return trimmed.slice(0, colon).trim().toLowerCase() === lowerHeaderName;
  };
  const lines = raw
    .split(/\r?\n/)
    .filter((line) => !isSameHeaderLine(line));
  // 允许多行块之间的空行保留，但末尾多余空行一律裁掉。
  while (lines.length > 0 && String(lines[lines.length - 1] ?? '').trim() === '') {
    lines.pop();
  }
  lines.push(appended);
  return lines.join('\n');
}

/**
 * 人类意图请求体归一化（纯函数，便于单测直调）。
 *
 * - type === 'quiet' 或 dryRun === true：一律 quiet:true（服务端 0ms 拒绝后台扩展）；
 * - 其余按 ST 官方 generate(type) 逐档映射，未知类型安全回落 normal。
 */
export function buildHumanIntentPayload(
  chatKey: string,
  type?: unknown,
  dryRun?: unknown,
): HumanIntentRequest {
  const key = String(chatKey ?? '').trim();
  const rawType = String(type ?? 'normal').trim().toLowerCase();
  if (rawType === 'quiet' || dryRun === true) {
    return { chatKey: key, type: 'quiet', quiet: true };
  }
  let kind: HumanIntentRequest['type'] = 'normal';
  if (rawType === 'regenerate') kind = 'regenerate';
  else if (rawType === 'swipe') kind = 'swipe';
  else if (rawType === 'continue') kind = 'continue';
  else if (rawType === 'impersonate') kind = 'impersonate';
  return {
    chatKey: key,
    type: kind,
    swiped: kind === 'swipe',
    isContinue: kind === 'continue',
    quiet: false,
  };
}

/**
 * 人类意图去抖器（纯逻辑 + 可注入时钟，便于单测）。
 *
 * 同一签名在窗口期内只放行一次：手势点击 + GENERATION_STARTED 常常几乎同时
 * 到达，绝不允许变成垃圾请求风暴。
 */
export function createHumanIntentDebouncer(
  windowMs = ACP_HUMAN_INTENT_DEBOUNCE_MS,
  now: () => number = () => Date.now(),
): (signature: string) => boolean {
  let lastSignature = '';
  let lastAt = 0;
  const span = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 0;
  return (signature: string): boolean => {
    const current = now();
    if (signature === lastSignature && current - lastAt < span) return false;
    lastSignature = signature;
    lastAt = current;
    return true;
  };
}

/**
 * 计算聊天键（角色名::聊天ID，与心跳 activeChat 口径一致）。
 *
 * 两者任一为空时返回空串 —— 调用方据此跳过意图登记。
 */
export function buildAcpChatKey(characterName: unknown, chatId: unknown): string {
  const name = String(characterName ?? '').trim();
  const id = String(chatId ?? '').trim();
  return name && id ? name + '::' + id : '';
}

/* ------------------------------------------------------------------ *
 * 可注入依赖（全部可注入，方便单测在无真实 ST 环境验证）
 * ------------------------------------------------------------------ */

/** ACP 前端的全部外部依赖（缺省实现读取真实浏览器环境）。 */
export interface AcpBootstrapDeps {
  /** 同源 HTTP/SSE 客户端（缺省新建一份）。 */
  client?: BridgeClient;
  /** 文档对象（缺省 globalThis.document）。 */
  document?: Document;
  /** 窗口对象（缺省 globalThis.window）。 */
  window?: Window & typeof globalThis;
  /** 轻提示（缺省读取 window.toastr，缺失时静默）。 */
  toast?: (message: string) => void;
  /** 页面重载（缺省 window.location.reload）。 */
  reload?: () => void;
  /**
   * 当前模式是否已被环境变量锁定（来自首跳 GET /ui/engine-mode）。
   *
   * 为 true 时「切换安全模式」入口禁用并给出可读 tooltip：环境变量优先级高于
   * 界面按钮，点了也只会失败，不如直接说明原因。
   */
  lockedByEnv?: boolean;
  /**
   * 本机是否检测到可用的 Launcher（来自首跳 GET /ui/engine-mode）。
   *
   * 决定「用量与控制台」弹窗里「重启服务」是否可用：无本机 Launcher 时
   * 入口禁用并给出可读原因，绝不让用户点了没反应。
   */
  canRestartService?: boolean;
}

/** ACP 前端端点绑定状态机（严格区分配置落盘与连接就绪，绝不在连接完成前置为已连接）。 */
export type AcpBindingState = 'idle' | 'binding' | 'configured' | 'connected' | 'failed';

/** bootAcpMode 的返回句柄（便于单测断言与手动清理）。 */
export interface AcpBootstrapHandle {
  /** 独立 ACP 状态栏根节点（挂载失败时为 null）。 */
  bar: HTMLElement | null;
  /** 当前接入引擎模式（恒为 acp）。 */
  engineMode: 'acp';
  /** 读取当前端点绑定状态（idle / binding / configured / connected / failed）。 */
  getBindingState?: () => AcpBindingState;
  /** 卸载：解绑全部事件监听并移除自建节点。 */
  dispose: () => void;
  /** 手动登记一条人类意图（测试与外部脚本复用）。 */
  reportHumanIntent: (payload: HumanIntentRequest) => Promise<boolean>;
  /** 一键换新会话（原位二次确认后调用）。 */
  freshSession: () => Promise<boolean>;
  /** 切回安全模式（POST /ui/engine-mode）。 */
  switchToSafeMode: () => Promise<boolean>;
  /** 「用量与控制台」弹窗句柄（挂载失败时为 null）。 */
  consoleModal: ConsoleModalHandle | null;
  /** 「429 / 外审强提醒」手动关闭弹窗句柄（挂载失败时为 null）。 */
  turnErrorAlertModal?: TurnErrorAlertModalHandle | null;
  /** 「提示词查看器」弹窗句柄（挂载失败时为 null）。 */
  promptInspector: PromptInspectorHandle | null;
  /**
   * 「扩展程序」抽屉里的桥接管理面板句柄（挂载失败时为 null）。
   *
   * 供单测与外部脚本直接驱动暂停 / 开启 / 检查更新 / 准备卸载。
   */
  extensionMenu: ExtensionMenuHandle | null;
  /**
   * 挂载自愈（O(1)、零轮询，已正常挂载时零 DOM 写操作）。
   *
   * 供 bfcache 恢复（pageshow persisted）等外部时机顺手确认状态栏、收起胶囊
   * 与「扩展程序」面板仍挂载完好；未挂载时为空操作。
   */
  ensureMounted?: () => void;
}

/* ------------------------------------------------------------------ *
 * 主入口
 * ------------------------------------------------------------------ */

/** 判断是否可信的真实人类手势（程序化合成事件绝不登记意图）。 */
export function isTrustedHumanGesture(event: unknown): boolean {
  return (event as { isTrusted?: boolean } | null)?.isTrusted === true;
}

/**
 * 读取酒馆当前打开聊天的角色名（群聊 / 角色卡两种身份都要认）。
 *
 * 读取顺序与 index.ts 的 `currentCharacterName` 完全一致：
 * 1. 群聊（`ctx.groupId` 非空）→ 从 `ctx.groups` 找匹配群名；
 * 2. 单聊 → 优先 `ctx.characters[Number(ctx.characterId)]?.name`；
 * 3. 兜底 `ctx.name2`。
 */
function readStCharacterName(ctx: any): string {
  const groupId = ctx.groupId;
  if (groupId !== undefined && groupId !== null && String(groupId) !== '') {
    const groups: unknown = ctx.groups;
    if (Array.isArray(groups)) {
      const group = groups.find(
        (item: any) => String(item?.id) === String(groupId),
      );
      if (group && typeof group.name === 'string') return group.name.trim();
    }
  }
  const characterId = ctx.characterId;
  if (
    characterId !== undefined &&
    characterId !== null &&
    String(characterId) !== ''
  ) {
    const index = Number(characterId);
    if (Number.isInteger(index) && index >= 0) {
      const character = (ctx.characters ?? [])[index];
      if (character && typeof character.name === 'string') {
        return character.name.trim();
      }
    }
  }
  return String(ctx.name2 ?? '').trim();
}

/**
 * 把「角色名 + 酒馆存档名」格式化为清爽易辨的下拉展示文案（纯函数，便于单测）。
 *
 * 例：
 * - `('离异少妇', '离异少妇 - 2026-12-05@22h41m37s674ms')` → `'离异少妇 · 2026-12-05 22:41'`
 * - `('埃瑟尔德大陆', '支线2')` → `'埃瑟尔德大陆 · 支线2'`
 */
export function formatStChatScopeLabel(characterName: unknown, chatId: unknown): string {
  const name = String(characterName ?? '').trim();
  const rawId = String(chatId ?? '').trim();
  if (!name) return rawId;
  if (!rawId || rawId === name) return name;
  let suffix = rawId;
  const dupPrefix = name + ' - ';
  if (suffix.startsWith(dupPrefix)) {
    suffix = suffix.slice(dupPrefix.length).trim();
  }
  const timeMatch = suffix.match(/^(\d{4}-\d{2}-\d{2})@(\d{2})h(\d{2})m(?:\d{2}s(?:\d+ms)?)?$/);
  if (timeMatch) {
    suffix = timeMatch[1] + ' ' + timeMatch[2] + ':' + timeMatch[3];
  }
  return suffix ? name + ' · ' + suffix : name;
}

/**
 * 解析酒馆最近聊天元数据列表为提示词编排候选对话（纯函数，异常安全）。
 *
 * 每一项都按 `buildAcpChatKey(characterName, chatId)` 构造，确保与发送消息时的
 * `chatKey` 100% 逐字一致，同角色多存档精准区分、绝不串台；当上下文已加载
 * `characters` 列表时，自动过滤已删除角色卡或系统内置孤儿目录。
 */
export function parseStRecentChatScopes(
  rawItems: unknown,
  ctx?: { characters?: unknown; groups?: unknown } | null,
): Array<{ chatKey: string; label: string }> {
  if (!Array.isArray(rawItems)) return [];
  const characters = Array.isArray(ctx?.characters) ? (ctx.characters as Array<any>) : [];
  const groups = Array.isArray(ctx?.groups) ? (ctx.groups as Array<any>) : [];
  const charByAvatar = new Map<string, string>();
  for (const ch of characters) {
    const avatar = typeof ch?.avatar === 'string' ? ch.avatar.trim() : '';
    const name = typeof ch?.name === 'string' ? ch.name.trim() : '';
    if (avatar && name) charByAvatar.set(avatar, name);
  }
  const hasKnownCharacters = charByAvatar.size > 0;
  const groupById = new Map<string, string>();
  for (const gr of groups) {
    const id = gr?.id !== undefined && gr?.id !== null ? String(gr.id).trim() : '';
    const name = typeof gr?.name === 'string' ? gr.name.trim() : '';
    if (id && name) groupById.set(id, name);
  }
  const list: Array<{ chatKey: string; label: string }> = [];
  const seen = new Set<string>();
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawFile = typeof rec.file_name === 'string' ? rec.file_name.trim() : '';
    if (!rawFile) continue;
    const chatId = rawFile.replace(/\.jsonl$/i, '').trim();
    if (!chatId) continue;
    let ownerName = '';
    const avatar = typeof rec.avatar === 'string' ? rec.avatar.trim() : '';
    const groupId =
      rec.group !== undefined && rec.group !== null ? String(rec.group).trim() : '';
    if (groupId) {
      ownerName = groupById.get(groupId) || groupId;
    } else if (avatar) {
      if (hasKnownCharacters && !charByAvatar.has(avatar)) continue;
      ownerName = charByAvatar.get(avatar) || avatar.replace(/\.png$/i, '').trim();
    }
    const chatKey = buildAcpChatKey(ownerName, chatId);
    if (!chatKey || seen.has(chatKey)) continue;
    seen.add(chatKey);
    list.push({ chatKey, label: formatStChatScopeLabel(ownerName, chatId) });
  }
  return list;
}

/** 通过本插件只读端点拉取酒馆真实最近聊天列表（零正文读取、不触碰宿主欢迎页端点）。 */
async function fetchStRecentChatScopes(): Promise<Array<{ chatKey: string; label: string }>> {
  try {
    const fetchFn = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
    if (typeof fetchFn !== 'function') return [];
    const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
      ?.SillyTavern?.getContext?.();
    const response = await fetchFn('/api/plugins/agy-tavern-bridge/ui/acp/st-chats', {
      method: 'GET',
    });
    if (!response || !response.ok) return [];
    const data = (await response.json()) as { chats?: unknown } | null;
    return parseStRecentChatScopes(data?.chats, ctx);
  } catch {
    return [];
  }
}

/** 读取 SillyTavern 当前聊天身份（缺失时返回空串）。 */
export function readStChatIdentity(): {
  chatIdentity?: AcpLedgerChatIdentity;
  characterName: string;
  chatId: string;
  chatKey: string;
} {
  try {
    const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
      ?.SillyTavern?.getContext?.();
    if (!ctx || typeof ctx !== 'object') {
      return { characterName: '', chatId: '', chatKey: '' };
    }
    const characterName = readStCharacterName(ctx);
    const chatId = String(ctx.chatId ?? ctx.getCurrentChatId?.() ?? '').trim();
    const groupId = String(ctx.groupId ?? '').trim();
    const avatar = groupId ? undefined : ctx.characters?.[ctx.characterId]?.avatar;
    const ownerId = groupId || (typeof avatar === 'string' ? avatar.trim() : '');
    const canonicalId = chatId.replace(/\.jsonl$/i, '').trim();
    const chatIdentity: AcpLedgerChatIdentity | undefined = ownerId && canonicalId
      ? { kind: groupId ? 'group' : 'character', ownerId, chatId: canonicalId }
      : undefined;
    return {
      characterName, chatId, chatKey: buildAcpChatKey(characterName, chatId),
      ...(chatIdentity ? { chatIdentity } : {}),
    };
  } catch {
    return { characterName: '', chatId: '', chatKey: '' };
  }
}

/** 后台刷新发现可用模型列表真正变化时弹出的非阻塞提示文案。 */
export const ACP_MODELS_UPDATED_TOAST_TEXT = '模型列表已更新';

/** 浏览器端模型列表本地缓存键（正常进入首帧 0ms 展示，随后由服务端与 SSE 静默更新）。 */
export const ACP_MODELS_LOCAL_CACHE_KEY = 'agy_tavern_acp_models_cache_v1';

/** 判断两份模型选项列表是否逐项一致（顺序、id、label 完全相同）。 */
export function areAcpModelOptionListsEqual(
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

/** 读取浏览器 localStorage 中缓存的模型列表（缺失 / 损坏 / 无 localStorage 一律安全返回 null）。 */
export function readAcpModelsLocalCache(): {
  models: AgyModelOption[];
  selectedModel: string;
} | null {
  try {
    const storage = (globalThis as unknown as { localStorage?: Storage })?.localStorage;
    if (!storage || typeof storage.getItem !== 'function') return null;
    const raw = storage.getItem(ACP_MODELS_LOCAL_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (!Array.isArray(rec.models) || rec.models.length === 0) return null;
    const models: AgyModelOption[] = [];
    const seen = new Set<string>();
    for (const item of rec.models) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id;
      models.push({ id, label });
    }
    if (models.length === 0) return null;
    const selectedModel =
      typeof rec.selectedModel === 'string' ? rec.selectedModel.trim() : '';
    return { models, selectedModel };
  } catch {
    return null;
  }
}

/** 将最新可用模型列表写入浏览器 localStorage（失败静默忽略，绝不阻断主流程）。 */
export function writeAcpModelsLocalCache(
  models: readonly AgyModelOption[],
  selectedModel: string,
): void {
  try {
    const storage = (globalThis as unknown as { localStorage?: Storage })?.localStorage;
    if (!storage || typeof storage.setItem !== 'function') return;
    if (!Array.isArray(models) || models.length === 0) return;
    storage.setItem(
      ACP_MODELS_LOCAL_CACHE_KEY,
      JSON.stringify({
        version: 1,
        models: models.map((item) => ({ id: item.id, label: item.label })),
        selectedModel: String(selectedModel ?? '').trim(),
        savedAt: Date.now(),
      }),
    );
  } catch {
    // 隐私模式或存储配额受限时静默忽略。
  }
}

/** 清除浏览器 localStorage 中的模型列表缓存（登出时调用，防止旧账号模型短暂复活）。 */
export function clearAcpModelsLocalCache(): void {
  try {
    const storage = (globalThis as unknown as { localStorage?: Storage })?.localStorage;
    if (!storage || typeof storage.removeItem !== 'function') return;
    storage.removeItem(ACP_MODELS_LOCAL_CACHE_KEY);
  } catch {
    // 忽略隐私模式异常。
  }
}

/** 读取酒馆原生的 `substituteParams` 宏展开函数（只读，缺失时返回 undefined）。 */
function readStSubstituteParams(): ((text: string) => string) | undefined {
  try {
    const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
      ?.SillyTavern?.getContext?.();
    if (typeof ctx?.substituteParams === 'function') {
      return (text: string) => String(ctx.substituteParams(text) ?? '');
    }
  } catch {
    // 静默降级。
  }
  return undefined;
}

/** 只读采集当前活跃 OpenAI 预设摘要（仅 id / name / contentHash，绝不修改 ST 状态）。 */
function readStPresetSnapshot(): HumanIntentRequest['presetSnapshot'] {
  try {
    const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
      ?.SillyTavern?.getContext?.();
    if (!ctx || typeof ctx !== 'object') return undefined;
    return trimPresetSnapshotForTrace(collectActivePresetSnapshot(ctx));
  } catch {
    return undefined;
  }
}

/**
 * `.swipe_right` 是否真的会触发一次**新生成**（纯函数，便于单测直调）。
 *
 * 只有「末尾非 system 助手楼层 + 已经停在最后一页」的末页 overswipe 才会真正新生成；
 * 浏览已有历史划卡（`1/3 → 2/3`）与开场白（`mesid === 0`）的多版本纯属原生浏览，
 * 绝不能预先登记票据，否则会留下一条 20s 有效、可被后台扩展盗用或被下一轮
 * 正常发送误消费的残留票据。
 *
 * 无 `ctx.chat`（如无 ST 上下文的纯 DOM 单测桩）时保持放行，兼容既有测试。
 */
export function shouldPreRegisterSwipeRight(trigger: Element): boolean {
  try {
    const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
      ?.SillyTavern?.getContext?.();
    const chat = ctx?.chat;
    if (!Array.isArray(chat)) return true;
    const mesElement = trigger.closest?.('.mes') ?? null;
    const rawMesId = mesElement?.getAttribute?.('mesid');
    if (rawMesId === null || rawMesId === undefined) return false;
    const mesId = Number(rawMesId);
    if (!Number.isFinite(mesId) || mesId <= 0) return false;
    const tail = readTailSwipeState(ctx);
    return (
      tail.tailIsAssistant &&
      mesId === tail.mesIndex &&
      tail.tailSwipeIndex >= tail.tailSwipeCount - 1
    );
  } catch {
    return false;
  }
}

/**
 * `#send_textarea` 是否为空（纯函数，便于单测直调）。
 *
 * 空输入框里按回车不会触发生成，绝不该登记闲置票据。元素没有 `.value`
 * 属性（纯 DOM 单测桩）时按「非空」兼容放行，避免误伤真实发送。
 */
export function isTextareaEmpty(target: unknown): boolean {
  const value = (target as { value?: unknown } | null)?.value;
  if (typeof value !== 'string') return false;
  return value.trim() === '';
}

/** ST 事件源最小形状（缺失时返回 null）。 */
export interface StEventSourceLike {
  on: (event: string, handler: (...args: any[]) => void) => void;
  /** 解绑（酒馆的 `eventSource` 同时提供 `off` / `removeListener`）。 */
  off?: (event: string, handler: (...args: any[]) => void) => void;
  removeListener?: (event: string, handler: (...args: any[]) => void) => void;
  generationStarted: string;
  chatChanged: string;
  /** 酒馆加载完成主信号（旧版酒馆可能没有，缺失时为空串）。 */
  appReady: string;
  /** 提示词装配完成、临发 HTTP 前一刻的主信号（缺失时为空串）。 */
  chatCompletionSettingsReady: string;
}

/**
 * 读取 ST 事件名映射（`ctx.eventTypes`，缺失时返回 null）。
 *
 * 独立于 {@link readStEventSource}：即使事件源暂未就绪，也能先拿到事件名。
 */
export function readStEventTypes(): Record<string, unknown> | null {
  try {
    const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
      ?.SillyTavern?.getContext?.();
    const types = ctx?.eventTypes;
    if (!types || typeof types !== 'object') return null;
    return types as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 读取 ST 事件源与其事件名映射（缺失时返回 null）。 */
export function readStEventSource(): StEventSourceLike | null {
  try {
    const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
      ?.SillyTavern?.getContext?.();
    const source = ctx?.eventSource;
    const types = ctx?.eventTypes;
    if (!source || typeof source.on !== 'function' || !types) return null;
    const generationStarted = String(types.GENERATION_STARTED ?? '');
    const chatChanged = String(types.CHAT_CHANGED ?? '');
    const off =
      typeof source.off === 'function'
        ? source.off.bind(source)
        : typeof source.removeListener === 'function'
          ? source.removeListener.bind(source)
          : undefined;
    return {
      on: source.on.bind(source),
      ...(off ? { off } : {}),
      ...(typeof source.removeListener === 'function'
        ? { removeListener: source.removeListener.bind(source) }
        : {}),
      generationStarted,
      chatChanged,
      appReady: String(types.APP_READY ?? ''),
      chatCompletionSettingsReady: String(types.CHAT_COMPLETION_SETTINGS_READY ?? ''),
    };
  } catch {
    return null;
  }
}

/** 读取宿主 Launcher 通过 iframe URL hash 传入的 AGY 对话 ID。 */
export function readHostConversationId(): string {
  try {
    const href = String((globalThis as unknown as { location?: { href?: string } })
      ?.location?.href ?? '');
    if (!href) return '';
    const url = new URL(href);
    const fromHash = new URLSearchParams(url.hash.replace(/^#/, '')).get('agyConversationId');
    if (fromHash) return fromHash;
    return url.searchParams.get('agyConversationId') ?? '';
  } catch {
    return '';
  }
}

/** 后端服务端插件路由明确返回 HTTP 404 时的友好引导文案（零方位词）。 */
export const ACP_SERVER_PLUGIN_404_NOTICE_TEXT =
  'Antigravity 前端控制台已加载，但酒馆服务端插件尚未启用：请在 config.yaml 中将 enableServerPlugins 设为 true（Windows 可双击酒馆目录中的 enable-agy-plugin.bat）并重启酒馆。';

const SERVER_PLUGIN_404_NOTICE_ID = 'agy-server-plugin-missing-notice';

/** 首跳分叉的引擎模式快照（缺字段一律按 safe 收口）。 */
export interface BootEngineModeInfo {
  engineMode: 'acp' | 'safe';
  lockedByEnv: boolean;
  acpAvailable: boolean;
  /** 本机是否检测到可用的 Launcher（决定「重启服务」入口是否可用）。 */
  canRestartService: boolean;
  /** 明确探测到后端桥接路由返回 HTTP 404（服务端插件未挂载）。 */
  serverPluginNotMounted?: boolean;
}

/**
 * 精准探测酒馆服务端桥接插件是否未挂载（仅在明确收到 HTTP 404 时返回 true）。
 *
 * 正常 200、401/403、5xx 或网络瞬断/离线一律返回 false，绝不误弹。
 */
export async function probeServerPluginNotMounted(
  fetchFn?: typeof fetch,
): Promise<boolean> {
  const fn =
    fetchFn ??
    (typeof globalThis.fetch === 'function'
      ? globalThis.fetch.bind(globalThis)
      : undefined);
  if (!fn) return false;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      timer = setTimeout(() => controller?.abort(), 4_000);
    }
    const response = await fn('/api/plugins/agy-tavern-bridge/health', {
      method: 'GET',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    return response?.status === 404;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 在酒馆页面挂出一条克制、可关闭的深色亮蓝提示条（仅用于明确收到后端 404）。
 *
 * 绝不劫持发送、绝不修改用户 API 配置、绝不阻塞原版酒馆使用。
 */
export function mountServerPluginMissingNotice(
  doc: Document,
): { root: HTMLElement; dismiss: () => void } {
  const existing = doc.getElementById(SERVER_PLUGIN_404_NOTICE_ID);
  if (existing) {
    return {
      root: existing,
      dismiss: () => {
        existing.remove?.();
      },
    };
  }
  const root = doc.createElement('div');
  root.id = SERVER_PLUGIN_404_NOTICE_ID;
  root.className = 'agy-server-plugin-missing-notice';
  root.setAttribute('role', 'status');
  root.dataset.agyServerPluginMissing = 'true';

  const textNode = doc.createElement('span');
  textNode.className = 'agy-server-plugin-missing-text';
  textNode.textContent = ACP_SERVER_PLUGIN_404_NOTICE_TEXT;

  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'agy-server-plugin-missing-close';
  closeBtn.dataset.agyAction = 'dismiss-server-plugin-notice';
  closeBtn.setAttribute('aria-label', '关闭提示');
  closeBtn.textContent = '×';

  const dismiss = (): void => {
    if (typeof root.remove === 'function') {
      root.remove();
    } else if (root.parentElement) {
      root.parentElement.removeChild(root);
    }
  };
  closeBtn.addEventListener('click', dismiss);
  root.append(textNode, closeBtn);

  const anchor = doc.getElementById('send_form');
  if (anchor?.parentElement) {
    anchor.parentElement.insertBefore(root, anchor);
  } else if (doc.body) {
    doc.body.append(root);
  }
  return { root, dismiss };
}

/**
 * 首跳分叉辅助：读取引擎模式并在失败时安全回落 safe。
 *
 * index.ts 的 boot() 第一步调用它，据此决定整页走哪条独立分支。
 */
export async function resolveBootEngineMode(
  client: Pick<BridgeClient, 'getEngineMode'>,
): Promise<BootEngineModeInfo> {
  try {
    return await client.getEngineMode();
  } catch {
    return {
      engineMode: 'safe',
      lockedByEnv: false,
      acpAvailable: false,
      canRestartService: false,
    };
  }
}

/**
 * 首跳启动探测（包含服务端插件 404 精准识别）。
 */
export async function resolveBootState(
  client: Pick<BridgeClient, 'getEngineMode'>,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<BootEngineModeInfo> {
  const info = await resolveBootEngineMode(client);
  if (info.engineMode === 'safe' && !info.acpAvailable) {
    const missing = await probeServerPluginNotMounted(opts.fetchFn);
    if (missing) {
      return { ...info, serverPluginNotMounted: true };
    }
  }
  return info;
}

/**
 * 启动 ACP 模式前端（整页接管，绝不加载任何安全模式模块）。
 *
 * 全部依赖可注入：单测可在无真实 ST / 无真实浏览器环境下完整验证
 * 端点绑定、状态栏渲染、human-intent 映射、缓存命中率与换新会话。
 *
 * @returns 句柄；任何一步失败都只降级对应能力，绝不抛错阻断整页。
 */
export async function bootAcpMode(
  deps: AcpBootstrapDeps = {},
): Promise<AcpBootstrapHandle> {
  const doc = deps.document ?? (globalThis as { document?: Document }).document;
  const win =
    deps.window ?? (globalThis as { window?: Window & typeof globalThis }).window;
  const client = deps.client ?? new BridgeClient();
  const reload =
    deps.reload ??
    ((): void => {
      try {
        win?.location?.reload();
      } catch {
        // 非浏览器环境忽略。
      }
    });
  const toast =
    deps.toast ??
    ((message: string): void => {
      try {
        const toastr = (win as unknown as { toastr?: { warning?: (m: string) => void } })
          ?.toastr;
        toastr?.warning?.(message);
      } catch {
        // 提示失败绝不影响主链路。
      }
    });
  /**
   * 成功轻提示（绿色通道）。
   *
   * 优先级：调用方显式注入的 `deps.toast`（单测注入契约 100% 兼容）→
   * `window.toastr.success` → 缺失时回落 `info` / `warning`。
   * 全部失败静默，绝不影响换新会话主链路。
   */
  const toastSuccess = (message: string): void => {
    if (deps.toast) {
      try {
        deps.toast(message);
      } catch {
        // 注入通道抛错同样静默。
      }
      return;
    }
    try {
      const toastr = (win as unknown as {
        toastr?: {
          success?: (m: string) => void;
          info?: (m: string) => void;
          warning?: (m: string) => void;
        };
      })?.toastr;
      const emit = toastr?.success ?? toastr?.info ?? toastr?.warning;
      if (typeof emit === 'function') {
        emit.call(toastr, message);
        return;
      }
    } catch {
      // 提示失败绝不影响主链路。
    }
    try {
      toast(message);
    } catch {
      // 兜底通道同样失败时静默收口。
    }
  };

  const disposers: Array<() => void> = [];
  let disposed = false;

  /**
   * 整页重载的唯一闸门。
   *
   * 点「切换安全模式」后，HTTP 响应回调与 SSE `ENGINE_MODE_CHANGED` 会几乎同时
   * 到达；两边都重载会让页面进入反复刷新。这里用局部一次性标记收口：
   * 同一页无论触发几路，只真正重载一次。
   */
  let reloadTriggered = false;
  const triggerReload = (): void => {
    if (reloadTriggered || disposed) return;
    reloadTriggered = true;
    reload();
  };

  /* ---------------- 1) 只读发现与主动绑定 ---------------- */
  const identity: BridgeEndpointIdentity = { activeUrl: '' };
  const snapshot = () => readApiRouteSnapshot(identity);
  let connectionRevision = 0;
  let switching = false;
  let switchFailed = false;
  let generating = false;
  let hostGenerating = false;
  let sawExternal = false;
  let settingsLoaded = false;
  const probeLifetime = new AbortController();
  disposers.push(() => probeLifetime.abort());
  const ensureBridgeApiConnected = async (fresh: boolean): Promise<boolean> => {
    try {
      if (disposed || isPaused || snapshot().route !== 'bridge') return false;
      if (!fresh && isApiConnected()) return true;
      return await ensureApiConnected(5_000, fresh, probeLifetime.signal);
    } catch {
      return false;
    }
  };

  // 只接受服务端下发的插件环回地址，手机浏览器的 origin 不是 ST 出站地址。
  const rememberActiveBridgeV1Url = (rawUrl: unknown): void => {
    const next = normalizeBridgeV1Url(rawUrl);
    if (isAcpBridgeCustomUrl(next)) identity.activeUrl = next;
  };

  /**
   * 阶段 2：先读 `/health`（暂停态 + 节点就绪态），再决定是否执行桥接绑定。
   *
   * 红线：
   * 1. `health.paused === true` 时绝不在重开/刷新页面时自动重新抢占用户原有 API；
   * 2. `readiness.status === 'needs-node'`（或 `requiresNodeSetup === true`）且用户此前
   *    尚未绑定过桥接 Profile 时，保留用户原本配置好的 Custom API 不被抢占，等用户明确
   *    点击「保存并启用」或手动切换启用节点后再执行桥接绑定；
   * 3. 已使用桥接 Profile 或已指向本插件 URL 的用户保持原有端口自愈逻辑。
   */
  let initialHealth: BridgeHealthInfo | null = null;
  try {
    if (typeof client.fetchHealthInfo === 'function') {
      initialHealth = await client.fetchHealthInfo();
    }
  } catch {
    initialHealth = null;
  }
  const initialReadiness: BridgeReadiness | undefined = initialHealth?.readiness;
  let isPaused = initialHealth?.paused === true;
  let noAvailableNodes =
    initialReadiness?.status === 'needs-node' || initialReadiness?.requiresNodeSetup === true;

  let deferredBindForNodeSetup = noAvailableNodes || initialReadiness?.activeNodeAvailable === false;

  /**
   * 自动绑定 ST Custom OpenAI 端点（幂等，显式区分 5 态绑定状态机）。
   *
   * 不在 `ensureBridgeApiConnected()` 完成前过早置为 `'connected'`；
   * 若连接失败或未就绪，停留在 `'configured'`（已配置）或 `'failed'`（配置失败）。
   *
   * @returns 是否真正完成了端点绑定与连接。
   */
  let bindingState: AcpBindingState = 'idle';
  let bindInFlight: Promise<boolean> | null = null;
  let versionPatch: Parameters<ConsoleModalHandle['updateState']>[0] = {
    ...(initialReadiness ? { readiness: initialReadiness } : {}),
  };
  let consoleModal: ConsoleModalHandle | null = null;
  let turnErrorAlertModal: TurnErrorAlertModalHandle | null = null;
  let accountContextGeneration = 0;
  let currentActiveNodeId = '';
  let quotaRefreshing = false;
  let quotaCooldownUntil = 0;
  let lastQuotaCooldownToastAt = 0;
  let lastKnownAuthenticated = false;
  let bridgeModel = 'antigravity-gemini';
  const discoverEndpoint = async (): Promise<void> => {
    try {
      const generation = accountContextGeneration;
      const status = await client.getAcpPluginStatus();
      if (generation === accountContextGeneration && !currentActiveNodeId && status?.ok) {
        currentActiveNodeId = status.activeNodeId?.trim() ?? '';
      }
      if (status?.ok) {
        rememberActiveBridgeV1Url(status.bridgeV1Url);
        if (status.paused === true) isPaused = true;
      }
      if (status?.ok && (status.pluginCommit !== undefined || status.dockerRemoteOnly !== undefined || status.updateMode !== undefined)) {
        const { pluginVersion, pluginCommit, installedVersion, installedCommit, restartRequired,
          agyVersion, agyOutdated, minRecommendedAgyVersion,
          agyCliUpdateRequired, updateMode, dockerRemoteOnly, canRestartService: statusCanRestart } = status;
        versionPatch = {
          ...versionPatch,
          pluginVersion,
          pluginCommit,
          ...(installedVersion ? { installedVersion } : {}),
          ...(installedCommit ? { installedCommit } : {}),
          ...(typeof restartRequired === 'boolean' ? { restartRequired } : {}),
          agyVersion,
          agyOutdated,
          minRecommendedAgyVersion,
          agyCliUpdateRequired,
          updateMode,
          activeNodeId: currentActiveNodeId || undefined,
          ...(typeof dockerRemoteOnly === 'boolean' ? { dockerRemoteOnly } : {}),
          ...(typeof statusCanRestart === 'boolean' ? { canRestartService: statusCanRestart } : {}),
        };
        consoleModal?.updateState(versionPatch);
      }
    } catch {
      // 旧服务端没有该端点：忽略。
    }
    if (!identity.activeUrl) {
      try {
        const config = await client.getConfig();
        rememberActiveBridgeV1Url(config?.bridgeV1Url);
        if (identity.activeUrl && config?.bridgeModel?.trim()) bridgeModel = config.bridgeModel.trim();
      } catch {
        // 缺少权威地址时等待宿主就绪。
      }
    }
  };
  await discoverEndpoint();

  const canAutoBind = (current: ApiRouteSnapshot): boolean => {
    if (!identity.activeUrl || sawExternal || deferredBindForNodeSetup || isPaused) return false;
    if (current.route === 'bridge') {
      return (
        classifyBridgeEndpoint(current.customUrl, identity) === 'verified-legacy' ||
        !hasBridgeHistory(identity)
      );
    }
    // 只有宿主明确加载完成且 Custom 配置为空，才视为首次安装。
    return settingsLoaded && current.emptyCustom && !hasBridgeHistory(identity);
  };

  const sameConnection = (a: ApiRouteSnapshot, b: ApiRouteSnapshot): boolean =>
    a.route === b.route && a.emptyCustom === b.emptyCustom && a.selectedId === b.selectedId && a.mainApi === b.mainApi &&
    a.chatCompletionSource === b.chatCompletionSource && a.customUrl === b.customUrl &&
    a.customModel === b.customModel && a.reverseProxy === b.reverseProxy;

  const ensureBound = async (explicit = false): Promise<boolean> => {
    if (disposed || isPaused || generating || hostGenerating || bindInFlight) return false;
    const before = snapshot();
    if (!explicit && !canAutoBind(before)) return false;
    const revision = connectionRevision;
    const run = async (): Promise<boolean> => {
      bindingState = 'binding';
      let previousSecret: string | null = null;
      try {
        const auto = await client.autoBind();
        if (auto.ok && auto.previousActiveSecretId && auto.previousActiveSecretId !== auto.bridgeSecretId) {
          previousSecret = auto.previousActiveSecretId;
        }
        const current = snapshot();
        if (!auto.ok || !auto.bridgeSecretId?.trim() || !auto.bridgeModel?.trim() ||
            !isAcpBridgeCustomUrl(auto.bridgeV1Url) || disposed || isPaused || generating || hostGenerating ||
            revision !== connectionRevision || !sameConnection(current, before)) return false;
        rememberActiveBridgeV1Url(auto.bridgeV1Url);
        const binding: BridgeBinding = {
          bridgeV1Url: identity.activeUrl,
          bridgeModel: auto.bridgeModel,
          bridgeSecretId: auto.bridgeSecretId,
        };
        const result = await activateBridgeConnectionProfile(binding, auto.previousActiveSecretId ?? null);
        const matches = () => {
          const live = snapshot();
          return !disposed && !isPaused && live.route === 'bridge' &&
            classifyBridgeEndpoint(live.customUrl, identity) === 'active' &&
            live.customModel === binding.bridgeModel && live.selectedId === result.activeProfileId &&
            !live.reverseProxy && live.streamOpenai;
        };
        if (!result.ok || !matches()) return false;
        updateRoute();
        const probeRevision = connectionRevision;
        bindingState = 'configured';
        if (!await ensureBridgeApiConnected(explicit) || !matches() || probeRevision !== connectionRevision) return false;
        bindingState = 'connected';
        return true;
      } catch {
        return false;
      } finally {
        if (bindingState === 'binding') {
          bindingState = 'failed';
          // auto-bind 已在服务端激活密钥。仅原外部配置未变时补偿，避免覆盖用户的新选择。
          if (explicit && previousSecret && before.route === 'external' && !disposed &&
              revision === connectionRevision && sameConnection(snapshot(), before)) {
            try {
              await client.restoreApi({ targetSecretId: previousSecret });
            } catch {
              // 保留本地恢复信息，由切换入口统一提示失败。
            }
          }
        }
      }
    };
    bindInFlight = run().finally(() => { bindInFlight = null; });
    return bindInFlight;
  };

  /* ---------------- 2) 挂载独立 ACP 状态栏 + 「用量与控制台」弹窗 ---------------- */
  const lockedByEnv = deps.lockedByEnv === true;
  const canRestartService = deps.canRestartService === true;

  /**
   * 「用量与控制台」弹窗（3-Tab）。
   *
   * 缓存命中率、说明文案、切换安全模式、重启服务与会话 ID 详情全部收进这里；
   * 外部极简状态栏只保留 5 项核心元素。
   */
  let promptInspector: PromptInspectorHandle | null = null;
  /** 登录 / 重连后模型补拉的账号去重键（空串 = 尚未补拉过）。 */
  let lastAuthModelRefreshKey = '';
  let explicitlySignedOutUi = false;
  let modelsGeneration = 0;

  function advanceAccountContext(): void {
    accountContextGeneration++;
    quotaCooldownUntil = 0;
    lastQuotaCooldownToastAt = 0;
    quotaRefreshing = false;
    statusBar?.setQuotaState(undefined, { loading: false });
  }

  function changeActiveNode(nodeId: string, name?: string): void {
    const hadNode = Boolean(currentActiveNodeId);
    currentActiveNodeId = nodeId;
    advanceAccountContext();
    lastKnownAuthenticated = false;
    explicitlySignedOutUi = false;
    lastAuthModelRefreshKey = '';
    if (hadNode) {
      modelsGeneration++;
      displayedModels = [];
      displayedSelectedModel = '';
      clearAcpModelsLocalCache();
      statusBar?.setModelUnavailable?.({ selectedModel: '', reason: '' });
      statusBar?.setQuotaState(null, { loading: false, accountLabel: '', authenticated: false });
    }
    consoleModal?.updateState({
      activeNodeId: nodeId, activeNodeType: nodeId === 'local' ? 'local' : 'remote',
      ...(name ? { activeNodeName: name } : {}),
      ...(hadNode ? { quota: null, accountLabel: '', authenticated: false } : {}),
    });
  }

  /**
   * 登录成功 / 重载 ACP 成功之后的**单次**模型补拉（同一账号去重；切号或无邮箱登录同样触发）。
   */
  async function refreshModelsAfterAuth(
    accountLabel: string,
    opts?: { force?: boolean; authenticated?: boolean },
  ): Promise<void> {
    const label = String(accountLabel ?? '').trim();
    const force = opts?.force === true;
    const isAuthed = opts?.authenticated === true || Boolean(label);
    if (disposed || (!label && !(force && isAuthed))) return;
    const dedupeKey = label || '__signed_in_unnamed__';
    if (!force && dedupeKey === lastAuthModelRefreshKey) return;
    lastAuthModelRefreshKey = dedupeKey;
    try {
      await refreshModels();
    } catch {
      // 模型补拉失败绝不影响登录成功的主链路。
    }
  }

  /** 显式退出登录后的前端收口：清空状态栏账号/额度/浏览器本地模型缓存，阻断在途模型回写。 */
  function handleAuthLoggedOutUi(): void {
    advanceAccountContext();
    lastKnownAuthenticated = false;
    explicitlySignedOutUi = true;
    modelsGeneration += 1;
    lastAuthModelRefreshKey = '';
    displayedModels = [];
    clearAcpModelsLocalCache();
    statusBar?.setAccountLabel('', false);
    statusBar?.setQuotaState(null, {
      loading: false,
      accountLabel: '',
      authenticated: false,
    });
    statusBar?.setModelUnavailable?.({
      selectedModel: displayedSelectedModel,
      reason: '',
    });
  }
  /**
   * 从控制台「调用明细」跳进提示词查看器时要恢复的 Tab。
   *
   * 关闭查看器后自动把控制台还原到该 Tab；从非控制台入口（悬停卡片
   * 「查看提示词 ›」等）打开查看器时恒为 null，关闭时绝不误开控制台。
   */
  let restoreConsoleTabOnInspectorClose: 'usage' | 'details' | 'control' | null = null;
  const toolPromptSyncState = createToolPromptMacroSyncState();
  if (doc) {
    // 「提示词查看器」：两处入口（上下文悬停卡片 / 调用明细行）共用一个实例。
    promptInspector = createPromptInspectorModal({
      client: client as unknown as { getAcpPrompts: typeof client.getAcpPrompts },
      doc,
      ...(win ? { win } : {}),
      onClose: () => {
        // 只有「关掉查看器」这一个动作会走到这里；收边（dock）不会触发。
        if (!restoreConsoleTabOnInspectorClose) return;
        const tab = restoreConsoleTabOnInspectorClose;
        restoreConsoleTabOnInspectorClose = null;
        // 查看器与大尺寸弹窗同类：用 applySize + applyPosition 的同一套夹取重新打开。
        consoleModal?.open(tab, { restoreDetails: true });
      },
    });
    consoleModal = createConsoleModal({
      ...versionPatch,
      ...(currentActiveNodeId ? {
        activeNodeId: currentActiveNodeId,
        activeNodeType: currentActiveNodeId === 'local' ? 'local' : 'remote',
      } : {}),
      noAvailableNodes,
      document: doc,
      client: client as unknown as ConsoleModalClient,
      onPromptLayersUpdated: (payload) => {
        updateToolPromptMacroSyncCache(toolPromptSyncState, payload);
      },
      toast,
      // Batch 2·5：⚡ 立刻保活的依赖注入。
      //
      // - `triggerAcpKeepAliveNow`：直接透传 BridgeClient 的同名方法，保持既有的
      //   「依赖注入而非模块耦合」风格，单测可注入假实现；
      // - `resolveKeepAliveChatKey`：**惰性**解析当前聊天键（`currentChatKey` 在本函数
      //   之后才定义，创建瞬间取值会踩 TDZ，因此只在真正点击时求值）。
      triggerAcpKeepAliveNow: (payload) => client.triggerAcpKeepAliveNow(payload),
      resolveKeepAliveChatKey: () => currentChatKey(),
      // 提示词编排专用：只认酒馆当前**真实打开**的对话（大厅态严格返回空串，绝不回落 default）。
      resolvePromptActiveChatKey: () => readStChatIdentity().chatKey,
      listPromptScopeChats: () => fetchStRecentChatScopes(),
      onSwitchMode: (mode) => {
        if (mode === 'safe') void onSwitchSafeMode();
      },
      canRestartService,
      lockedByEnv,
      engineMode: 'acp',
      onInspectPrompts: (opts) => {
        if (!promptInspector) return;
        restoreConsoleTabOnInspectorClose = 'details';
        consoleModal?.close();
        void promptInspector.open(opts);
      },
      onQuotaRefreshed: (opts) => {
        statusBar?.setQuotaState(opts.quota, {
          loading: false,
          accountLabel: opts.accountLabel,
          authenticated: opts.authenticated,
        });
        const refreshedCooldown = Math.max(
          0,
          Math.trunc(Number(opts.quota?.cooldownRemainingSec) || 0),
        );
        if (refreshedCooldown > 0) {
          quotaCooldownUntil = Math.max(quotaCooldownUntil, Date.now() + refreshedCooldown * 1000);
        } else if (opts.ok) {
          quotaCooldownUntil = Math.max(
            quotaCooldownUntil,
            Date.now() + ACP_QUOTA_COOLDOWN_FALLBACK_SEC * 1000,
          );
        }
        maybeSelfHealModelsAfterQuota(opts);
      },
      // 网页登录 / 账号刷新 / 重载 ACP / 退出登录之后：状态栏与模型缓存立即同步。
      onAccountLabelChange: (opts) => {
        if (opts.reason === 'logout') {
          handleAuthLoggedOutUi();
          return;
        }
        if (opts.reason === 'login' || opts.reason === 'reconnect') advanceAccountContext();
        if (opts.authenticated === true || opts.accountLabel) {
          lastKnownAuthenticated = true;
          explicitlySignedOutUi = false;
        }
        statusBar?.setAccountLabel(opts.accountLabel, opts.authenticated);
        if (opts.quota === null) {
          statusBar?.setQuotaState(null, {
            loading: false,
            accountLabel: opts.accountLabel,
            authenticated: opts.authenticated,
          });
        } else if (opts.quota) {
          statusBar?.setQuotaState(opts.quota, { loading: false });
        }
        const forceRefresh = opts.reason === 'login' || opts.reason === 'reconnect';
        if (forceRefresh) {
          modelsGeneration += 1;
          displayedModels = [];
          clearAcpModelsLocalCache();
        }
        // 刚完成登录 / 重连后模型列表通常才真正可用：按需补拉一次，
        // 让下拉框立刻从「暂不可用」恢复成真实模型（依旧零轮询）。
        // Passive account updates from quota responses use onQuotaRefreshed.
        if (forceRefresh || opts.reason === 'refresh') {
          void refreshModelsAfterAuth(opts.accountLabel, {
            force: forceRefresh,
            authenticated: opts.authenticated,
          });
        }
        // #1：网页登录成功 / 手动重载 ACP 成功后，顺手补一次静默自动连接。
        // 红线不变：只有 custom_url 仍指向本插件且尚未绿灯时才会真正点击。
        if (opts.authenticated !== false && !switching && !bindInFlight && !switchFailed) {
          void ensureBridgeApiConnected(false);
        }
      },
      onAuthLogout: () => {
        handleAuthLoggedOutUi();
      },
      // 阶段 2：用户在控制台显式点击「保存并启用」或手动切换启用节点后，
      // 清除零节点空态。只有首次安装或旧端口迁移可以自动绑定。
      onNodeActivated: async (nodeId) => {
        changeActiveNode(nodeId);
        noAvailableNodes = false;
        deferredBindForNodeSetup = false;
        if (versionPatch.readiness) {
          versionPatch = {
            ...versionPatch,
            readiness: {
              ...versionPatch.readiness,
              activeNodeAvailable: true,
              requiresNodeSetup: false,
              ...(versionPatch.readiness.status === 'needs-node'
                ? { status: 'ready' as const }
                : {}),
            },
          };
        }
        statusBar?.setNoAvailableNodes(false);
        consoleModal?.updateState({ noAvailableNodes: false });
        if (!isPaused) {
          await ensureBound();
          refreshRoute();
        }
        await syncFirstPaintAccount();
        void refreshModels();
      },
    });
  }

  let extensionMenu: ExtensionMenuHandle | null = null;
  let statusBar: AcpStatusBarHandle | null = null;
  let manualBridgeCollapsed = false;
  let externalCollapsed = true;
  let lastKnownRoute: ApiRouteSnapshot['route'] = 'unknown';
  let route: ApiRouteSnapshot['route'] = 'unknown';
  let refreshTimer = () => {};
  const externalHint = '当前正在使用外部 API，请先点「切回 ACP」';
  if (doc) {
    statusBar = mountAcpStatusBar(doc, {
      onBlocked: () => toast(externalHint),
      onToggleCollapsed: (collapsed) => {
        if (route === 'external') externalCollapsed = collapsed;
        else manualBridgeCollapsed = collapsed;
        refreshTimer();
        extensionMenu?.setStatusBarCollapsed(collapsed);
      },
      onSelectModel: (modelId) => {
        void onSelectAcpModel(modelId);
      },
      onFreshSession: () => {
        void onFreshSessionClick();
      },
      onOpenConsole: (tab) => {
        // 外部状态栏的「控制台」入口（tab 缺省）：已打开直接关闭，未打开恢复上次记忆 Tab（首次默认控制中心）；
        // 上下文 / 缓存胶囊等显式指定 tab 的入口仍直达对应 Tab。
        if (!consoleModal) return;
        if (tab) {
          if (consoleModal.isOpen() && consoleModal.getActiveTab() === tab) {
            consoleModal.close();
            return;
          }
          consoleModal.open(tab);
          return;
        }
        consoleModal.toggle();
      },
      onOpenAddNode: () => {
        if (!consoleModal) return;
        if (typeof consoleModal.openAddNode === 'function') {
          consoleModal.openAddNode();
          return;
        }
        consoleModal.open('control');
      },
      onRefreshQuota: () => {
        void onRefreshOfficialQuota();
      },
      onInspectPrompts: (opts) => {
        if (!promptInspector) return;
        // 非控制台入口：关闭查看器后绝不自动恢复控制台。
        restoreConsoleTabOnInspectorClose = null;
        const sessionId = String(opts?.sessionId ?? '').trim() || inspectorSessionId;
        const chatKey = String(opts?.chatKey ?? '').trim() || inspectorChatKey;
        void promptInspector.open({
          ...(opts?.nodeId ? { nodeId: opts.nodeId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(chatKey ? { chatKey } : {}),
        });
      },
    });
    const anchor = doc.getElementById('send_form');
    if (anchor?.parentElement) {
      anchor.parentElement.insertBefore(statusBar.root, anchor);
    } else {
      doc.body.append(statusBar.root);
    }
    statusBar.setModelOptions([], '');
    if (noAvailableNodes) {
      statusBar.setNoAvailableNodes(true);
    }
    if (isPaused) {
      statusBar.setPausedHidden(true);
    }
    if (consoleModal) doc.body.append(consoleModal.root as HTMLElement);
    turnErrorAlertModal = createTurnErrorAlertModal({
      doc,
      onOpenUsage: () => consoleModal?.open('usage'),
      onOpenLogs: () => consoleModal?.open('logs'),
    });
    doc.body.append(turnErrorAlertModal.root);
    // 挂载位就绪：解锁展开态观察器并做一次零副作用自愈检查（已挂载时不写 DOM）。
    statusBar.ensureMounted();
  }
  const bar: HTMLElement | null = statusBar?.root ?? null;

  /* ---------------- 2b) 「扩展程序」抽屉里的桥接管理面板 ---------------- */
  /**
   * 暂停 / 开启 / 准备卸载共用的「还原酒馆原 API」步骤。
   *
   * 红线：**失败绝不阻断主流程**——恢复 Connection Profile 抛错时仍要继续暂停
   * 后端并隐藏状态栏，否则用户会卡在「点了一半」的中间态。
   */
  const restoreOriginalApi = async (): Promise<boolean> => {
    try {
      if (snapshot().route !== 'bridge') return true;
      const restored = await restoreUserConnectionProfile();
      try {
        await client.restoreApi({
          targetSecretId: restored.restoredSecretId ?? null,
        });
      } catch {
        // 服务端还原接口失败：Connection Profile 已切回，仍按已还原处理。
      }
      return true;
    } catch {
      return false;
    }
  };

  const applyPausedUi = (hidden: boolean): void => {
    try {
      isPaused = hidden;
      statusBar?.setPausedHidden(hidden);
      refreshRoute();
    } catch {
      // 状态栏显隐失败绝不影响菜单本身。
    }
  };

  extensionMenu = doc
    ? mountExtensionMenu({
        document: doc,
        statusBarCollapsed: statusBar?.root.dataset.collapsed === 'true',
        onToggleStatusBar: (nextCollapsed) => {
          if (isPaused || !statusBar) return;
          statusBar.setCollapsed(nextCollapsed);
          if (!nextCollapsed) statusBar.ensureMounted();
        },
        ...(win ? { toast } : {}),
        fetchHealthInfo: () => client.fetchHealthInfo(),
        onPause: async (): Promise<boolean> => {
          const res = await client.pauseBridge();
          if (!res.ok) {
            toast(ACP_PAUSE_FAILED_TEXT);
            return false;
          }
          isPaused = true;
          bindingState = 'idle';
          // 恢复失败不阻断暂停：后端已经停下，原 API 由下次开启时再尝试还原。
          await restoreOriginalApi();
          applyPausedUi(true);
          toast(ACP_PAUSE_OK_TEXT);
          return true;
        },
        onResume: async (): Promise<boolean> => {
          const res = await client.resumeBridge();
          if (!res.ok) {
            toast(ACP_RESUME_FAILED_TEXT);
            return false;
          }
          isPaused = false;
          applyPausedUi(false);
          // 恢复时沿用首次安装判定，不抢占已选的外部 API。
          if (!deferredBindForNodeSetup) {
            try {
              await ensureBound();
              refreshRoute();
            } catch {
              // 重新绑定失败绝不阻断状态栏恢复显示。
            }
          }
          // 重新同步状态与模型：用户可能刚在别的端切过模型 / 换过会话。
          // 三步彼此独立，任一步失败都绝不阻断状态栏恢复显示。
          try {
            await refreshModels();
          } catch {
            // 模型同步失败绝不影响状态栏恢复显示。
          }
          try {
            syncCurrentActiveChat();
          } catch {
            // 聊天身份同步失败同样不阻断。
          }
          try {
            paintStatus();
          } catch {
            // 状态文案刷新失败（极早期点击）同样不阻断。
          }
          toast(ACP_RESUME_OK_TEXT);
          return true;
        },
        onOpenConsole: () => {
          // 暂停 / 收起 / 状态栏被隐藏时同样可用：这里是排查日志的唯一入口，沿用上次记忆页签。
          consoleModal?.open();
        },
        onPrepareUninstall: async () => {
          const restored = await restoreOriginalApi();
          const res = await client.pauseBridge();
          applyPausedUi(true);
          if (!restored && !res.ok) return false;
          // 顺带刷新一次健康快照，让卸载指引按真实环境（Docker / 非 Docker）渲染。
          const info = await client.fetchHealthInfo();
          return info ?? true;
        },
      })
    : null;
  extensionMenu?.setStatusBarCollapsed(statusBar?.root.dataset.collapsed === 'true');

  /**
   * 宿主后到补挂：一次性 DOM 观察器（**零 setInterval 轮询**）。
   *
   * 酒馆的 `#extensions_settings` 由原生扩展面板渲染，时机可能晚于本模块启动。
   * 这里只挂一个 childList 观察器，挂上即断开；即使宿主始终不出现，也会在
   * 少量回调后自行断开，绝不给整页留下长期观察者。
   */
  let extensionMenuObserver: MutationObserver | null = null;
  let extensionMenuWatchTicks = 0;
  const stopExtensionMenuObserver = (): void => {
    try {
      extensionMenuObserver?.disconnect();
    } catch {
      // 断开失败绝不影响主链路。
    }
    extensionMenuObserver = null;
  };
  const watchExtensionMenuHost = (): void => {
    if (!extensionMenu || !doc || extensionMenu.ensureMounted()) return;
    try {
      const ObserverCtor =
        (win as unknown as { MutationObserver?: typeof MutationObserver })
          ?.MutationObserver ??
        (globalThis as unknown as { MutationObserver?: typeof MutationObserver })
          .MutationObserver;
      if (typeof ObserverCtor !== 'function') return;
      extensionMenuObserver = new ObserverCtor(() => {
        extensionMenuWatchTicks += 1;
        // 上限只为防止「宿主永远不出现」时留下长期观察者，正常页面远到不了。
        if (extensionMenuWatchTicks > 2_000) {
          stopExtensionMenuObserver();
          return;
        }
        if (extensionMenu?.ensureMounted()) stopExtensionMenuObserver();
      });
      extensionMenuObserver.observe(doc.body as Node, {
        childList: true,
        subtree: true,
      });
      disposers.push(stopExtensionMenuObserver);
    } catch {
      // 观察器不可用：只依赖启动与 bfcache 补挂，绝不退化为定时轮询。
    }
  };
  watchExtensionMenuHost();

  /* ---------------- 3) 人类意图预登记 ---------------- */
  let activeChatKey = '';
  let freshSessionArmedUntil = 0;
  let freshSessionTimer: ReturnType<typeof setTimeout> | null = null;
  /** 换新会话请求是否在路上（防双击重入的唯一真值）。 */
  let freshSessionPending = false;
  /** 「✓ 已换新」确认态的自动恢复定时器（绝不留存到卸载之后）。 */
  let freshSessionDoneTimer: ReturnType<typeof setTimeout> | null = null;
  let debounce = createHumanIntentDebouncer();

  /** 清掉「✓ 已换新」确认态定时器，并把按钮恢复到默认文案。 */
  const clearFreshSessionDone = (): void => {
    if (freshSessionDoneTimer !== null) {
      clearTimeout(freshSessionDoneTimer);
      freshSessionDoneTimer = null;
    }
  };

  const clearFreshSessionArm = (): void => {
    freshSessionArmedUntil = 0;
    if (freshSessionTimer !== null) {
      clearTimeout(freshSessionTimer);
      freshSessionTimer = null;
    }
    // 解除武装态时绝不残留「换新中…」：只有请求真的在路上才保持 pending。
    if (!freshSessionPending) statusBar?.setFreshSessionState('idle');
  };

  /**
   * 前端本地待签状态（**只存内存**，绝不落 localStorage / 绝不跨轮存活）。
   *
   * 一次人类意图最多只允许给 1 个 HTTP 请求贴签：抵达
   * `CHAT_COMPLETION_SETTINGS_READY` 的瞬间就被**原地消费**并置 null。
   * 有效期 {@link ACP_PENDING_MAIN_TURN_TTL_MS}（3 分钟）确保数据库召回插件
   * 在 `GENERATION_STARTED` 阶段用外部 API 耗时 30～60 秒后依然 100% 有效。
   */
  interface PendingMainTurn {
    chatKey: string;
    type: HumanIntentRequest['type'];
    swiped: boolean;
    isContinue: boolean;
    revision: number;
    armedAt: number;
  }
  let pendingMainTurn: PendingMainTurn | null = null;
  let observed = snapshot();
  let observedPause = isPaused;
  function updateRoute(): void {
    const current = snapshot();
    if (!sameConnection(current, observed) || observedPause !== isPaused) {
      observedPause = isPaused;
      connectionRevision++;
      pendingMainTurn = null;
      debounce = createHumanIntentDebouncer();
      clearFreshSessionArm();
      clearFreshSessionDone();
      switchFailed = false;
    }
    observed = current;
    route = current.route;
    if (route === 'external') sawExternal = true;
  }
  function canSign(): boolean {
    updateRoute();
    return !disposed && !isPaused && !switching && !switchFailed && route === 'bridge';
  }

  /**
   * 当前聊天键。
   *
   * `buildAcpChatKey` 缺角色名或聊天 ID 时恒返回空串（纯函数语义保持不变），
   * 因此这里再按 `chatId → 角色名 → 上次活跃键` 逐级回落：群聊 / 特殊角色卡
   * 读不到完整身份时也绝不至于让意图登记整条链路落空。
   */
  const currentChatKey = (): string => {
    const identity = readStChatIdentity();
    return (
      identity.chatKey ||
      identity.chatId ||
      identity.characterName ||
      activeChatKey
    );
  };

  /**
   * 登记一次本地待签主对话意图（**不再提前调用 `POST /ui/human-intent`**）。
   *
   * 公共票池已彻底废除：票据只在 `CHAT_COMPLETION_SETTINGS_READY` 现场
   * 「一包一签」，签发前不会有任何明文票据在网络里漂流。
   */
  const armPendingMainTurn = (type: unknown, explicitChatKey = ''): boolean => {
    const payload = buildHumanIntentPayload(
      explicitChatKey || currentChatKey(),
      type,
      false,
    );
    const chatKey = String(payload.chatKey ?? '').trim();
    // 空键一律本地拦截，绝不登记无主意图。
    if (!chatKey) return false;
    // 后台静默扩展（quiet / dry_run）不登记，也绝不覆盖已有待签状态。
    if (payload.quiet === true || payload.type === 'quiet') return false;
    const normalized = String(payload.type ?? 'normal').trim().toLowerCase();
    if (!ALLOWED_MAIN_TURN_TYPES.has(normalized)) return false;
    pendingMainTurn = {
      chatKey,
      type: payload.type,
      swiped: payload.swiped === true,
      isContinue: payload.isContinue === true,
      revision: connectionRevision,
      armedAt: Date.now(),
    };
    return true;
  };

  /**
   * 人工调用的意图登记入口（`AcpBootstrapHandle.reportHumanIntent`）。
   *
   * 保留既有签名兼容外部测试 / 脚本：主对话意图只做**本地登记**（绝不提前
   * 往公共票池放票），后台静默意图则照旧上报服务端触发 0ms 拒绝标记。
   */
  const reportHumanIntent = async (
    payload: HumanIntentRequest,
  ): Promise<boolean> => {
    if (!canSign()) return false;
    const chatKey = String(payload?.chatKey ?? '').trim();
    // 空键一律本地拦截，绝不发出无主请求。
    if (!chatKey) return false;
    const signature =
      chatKey + '|' + payload.type + '|' + (payload.quiet === true ? 'q' : 'h');
    if (!debounce(signature)) return false;
    // 主对话意图：只登记本地待签状态，票据留到临发包那一刻再签发。
    if (payload.quiet !== true && payload.type !== 'quiet') {
      return armPendingMainTurn(payload.type, chatKey);
    }
    const current = readStChatIdentity();
    const chatIdentity = payload.chatIdentity ?? (chatKey === current.chatKey ? current.chatIdentity : undefined);
    const res = await client.postHumanIntent({
      ...payload,
      ...(chatIdentity ? { chatIdentity } : {}),
      chatKey,
    });
    return res.ok === true;
  };

  const triggerHumanIntent = (type: HumanIntentRequest['type']): void => {
    void reportHumanIntent({ chatKey: currentChatKey(), type, quiet: false });
  };

  /* 3a) GENERATION_STARTED：人肉可见的真实生成意图只在本地登记 */
  const stSource = readStEventSource();
  /** 解绑 ST 事件（`off` / `removeListener` 皆可用时统一走这里）。 */
  const offStEvent = (event: string, handler: (...args: any[]) => void): void => {
    try {
      if (stSource?.off) stSource.off(event, handler);
      else stSource?.removeListener?.(event, handler);
    } catch {
      // 解绑异常绝不影响整页卸载。
    }
  };

  if (stSource?.on && stSource.generationStarted) {
    const onGenerationStarted = (
      type?: unknown,
      _options?: unknown,
      dryRun?: unknown,
    ): void => {
      // dryRun 仅在前端内存计算 Prompt / Token 预览，不会发起 LLM 请求；
      // 既不登记待签状态，也不上报 quiet:true 避免在发送夹缝中误置 3 秒拒绝窗。
      if (dryRun === true) return;
      hostGenerating = true;
      if (!canSign()) return;
      // 真正的后台静默请求（type='quiet' 或 options.quiet_prompt 非空字符串/true）：
      // 既不登记，也绝不覆盖已有待签状态（并发后台插件不能把主对话挤掉）。
      const options = _options as Record<string, unknown> | undefined;
      const hasQuietPrompt =
        options?.quiet_prompt === true ||
        (typeof options?.quiet_prompt === 'string' &&
          options.quiet_prompt.trim().length > 0);
      if (
        String(type ?? '').trim().toLowerCase() === 'quiet' ||
        hasQuietPrompt
      ) {
        return;
      }
      armPendingMainTurn(type);
      // O(1) 兜底：正常挂载时零 DOM 写操作。
      statusBar?.ensureMounted?.();
    };
    stSource.on(stSource.generationStarted, onGenerationStarted);
    disposers.push(() =>
      offStEvent(stSource.generationStarted, onGenerationStarted),
    );
  }

  /* 3b) 双保险手势预登记：只认 isTrusted === true 的真实人类手势 */
  if (doc) {
    const onDocClick = (event: Event): void => {
      if (!isTrustedHumanGesture(event)) return;
      const target = event.target as Element | null;
      if (!target || typeof target.closest !== 'function') return;
      const trigger = target.closest(
        '#send_but, #option_regenerate, #mes_continue, #option_continue, .mes_continue, .swipe_right',
      );
      if (!trigger) return;
      if (trigger.closest('.swipe_left, .swipes-counter, #swipes-counter')) return;
      if (trigger.id === 'send_but') {
        triggerHumanIntent('normal');
        return;
      }
      if (trigger.id === 'option_regenerate') {
        triggerHumanIntent('regenerate');
        return;
      }
      if (
        trigger.id === 'mes_continue' ||
        trigger.id === 'option_continue' ||
        trigger.classList.contains('mes_continue')
      ) {
        triggerHumanIntent('continue');
        return;
      }
      if (
        trigger.classList.contains('swipe_right') &&
        shouldPreRegisterSwipeRight(trigger)
      ) {
        triggerHumanIntent('swipe');
      }
    };
    const onDocKeyDown = (event: KeyboardEvent): void => {
      if (!isTrustedHumanGesture(event)) return;
      if (event.key !== 'Enter' || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (!target || target.id !== 'send_textarea') return;
      // 空输入框回车不会真正触发生成：绝不发一条 20s 有效的闲置票据。
      if (isTextareaEmpty(target)) return;
      triggerHumanIntent('normal');
    };
    doc.addEventListener('click', onDocClick, true);
    doc.addEventListener('keydown', onDocKeyDown, true);
    disposers.push(() => {
      doc.removeEventListener('click', onDocClick, true);
      doc.removeEventListener('keydown', onDocKeyDown, true);
    });
  }

  /* 3c) CHAT_COMPLETION_SETTINGS_READY：临发包一瞬间「一包一签」 */

  /**
   * 提示词已装配完成、HTTP 即将发出的最后一刻。
   *
   * 正向白名单逐条校验 → 消费本地待签状态 → 现场签发一次性密签 → 只把密签
   * 合并进**当次** `generateData.custom_include_headers`（绝不改持久配置）。
   */
  const onChatCompletionSettingsReady = async (
    generateData: Record<string, unknown>,
  ): Promise<void> => {
    // 整段包 try/catch：这里一旦抛出，酒馆的生成链路会带着半截状态继续往下走。
    // 尤其糟糕的是「已消费 pendingMainTurn 但还没贴签」——人类的这一次点击被
    // 白白吃掉，HTTP 请求却连票据都没带上，只能收到 0ms 403。
    let consumed: PendingMainTurn | null = null;
    let stuck = false;
    try {
      if (disposed) return;
      const eligible = canSign();
      if (!preserveBridgeMessageRoles(generateData, identity)) return;
      if (shouldRewriteAcpBridgeCustomUrl(generateData.custom_url, identity.activeUrl)) {
        generateData.custom_url = identity.activeUrl;
      }
      if (!eligible || !isAllowedMainChatSettingsPayload(generateData, identity)) return;

      // 2) 本地待签状态必须存在且未超过 3 分钟有效期。
      const armed = pendingMainTurn;
      if (!armed || armed.revision !== connectionRevision || Date.now() - armed.armedAt > ACP_PENDING_MAIN_TURN_TTL_MS) {
        pendingMainTurn = null;
        return;
      }

      // 3) 立刻消费：一次人类意图最多只允许给 1 个 HTTP 请求贴签。
      pendingMainTurn = null;
      consumed = armed;

      // 4) 归一化本轮类型 / 聊天键 / 预设摘要（全部只读采集，绝不改 ST 状态）。
      const rawType = generateData.type;
      const normalizedType =
        typeof rawType === 'string' && rawType.trim()
          ? rawType.trim().toLowerCase()
          : armed.type;
      const current = readStChatIdentity();
      const chatKey = (current.chatKey || current.chatId || current.characterName || activeChatKey || armed.chatKey).trim();
      const presetSnapshot = readStPresetSnapshot();
      let promptSourceHints: HumanIntentRequest['promptSourceHints'];
      try {
        const ctx = (globalThis as any).SillyTavern?.getContext?.();
        promptSourceHints = collectPromptSourceHints(ctx, generateData, {
          intent: armed.isContinue ? 'continue' : armed.swiped ? 'swipe' : normalizedType,
          substituteParams: readStSubstituteParams(),
        });
      } catch {
        // 宿主上下文不可用时仍需签票。
      }
      const swiped = armed.swiped || normalizedType === 'swipe';
      const isContinue = armed.isContinue || normalizedType === 'continue';
      const { chatIdentity } = current;
      const payload: HumanIntentRequest = {
        chatKey,
        ...(chatIdentity ? { chatIdentity } : {}),
        type: normalizedType as HumanIntentRequest['type'],
        quiet: false,
        ...(swiped ? { swiped: true } : {}),
        ...(isContinue ? { isContinue: true } : {}),
        ...(presetSnapshot ? { presetSnapshot } : {}),
        ...(promptSourceHints ? { promptSourceHints } : {}),
      };

      // 4b) 按需工具提示词临发包宏展开同步（哈希未变时 0 请求；失败静默降级绝不阻塞）。
      await syncToolPromptsBeforeSend({
        chatKey,
        client,
        substituteParams: readStSubstituteParams(),
        state: toolPromptSyncState,
      });
      if (!canSign() || armed.revision !== connectionRevision || !isAllowedMainChatSettingsPayload(generateData, identity)) return;

      // 5) 现场签发（票据明文只在此处短暂存在，绝不打印）。
      const resp = await client.postHumanIntent(payload);
      if (!canSign() || armed.revision !== connectionRevision || !isAllowedMainChatSettingsPayload(generateData, identity)) return;

      // 6) 只写当次请求：拿到密签才贴，没拿到就保持原样（服务端会 0ms 403）。
      const ticketToken =
        resp?.ok === true && typeof resp.ticketToken === 'string'
          ? resp.ticketToken.trim()
          : '';
      if (!ticketToken) return;
      generateData.custom_include_headers = mergeCustomIncludeHeadersYaml(
        generateData.custom_include_headers,
        ACP_TURN_TICKET_HEADER_NAME,
        ticketToken,
      );
    } catch (error) {
      stuck = true;
      // 脱敏告警：只报错误类型，绝不打印 payload（聊天键 / 预设摘要都算敏感上下文）。
      console.warn(
        '[agy-tavern-bridge] human-intent 贴签失败：',
        error instanceof Error ? error.name : 'unknown',
      );
    } finally {
      // 收口：消费了却没能贴签 ⇒ 回滚待签状态，让人类这一次点击仍有机会被签上。
      // （下一次 CHAT_COMPLETION_SETTINGS_READY 会重新消费它。）
      if (stuck && consumed && canSign() && consumed.revision === connectionRevision) {
        if (pendingMainTurn === null) pendingMainTurn = consumed;
        toast(ACP_TURN_TICKET_RETRY_TEXT);
      }
    }
  };

  if (stSource?.on && stSource.chatCompletionSettingsReady) {
    stSource.on(stSource.chatCompletionSettingsReady, onChatCompletionSettingsReady);
    disposers.push(() =>
      offStEvent(stSource.chatCompletionSettingsReady, onChatCompletionSettingsReady),
    );
  }

  /* ---------------- 4) 轻量 SSE 订阅 ---------------- */
  /** 上游 ACP 子进程是否已连接（由 HELLO / STATUS_UPDATE 下发的 `acpConnected` 驱动）。 */
  let connected = false;
  /** 是否曾经建立过 SSE 连接（用于识别重启服务后的断线重连）。 */
  let sawConnection = false;
  /**
   * 是否已经收到过至少一条 `HELLO`（与 `sawConnection` 严格分离）。
   *
   * 方案 A：`_open` 会先把 `sawConnection` 置真，若直接拿它判断，
   * 首条 HELLO 一定会被误判成「重连」而弹出「服务已重启就绪」。
   * 因此「是否重连」只由这里判定，且真正的重启提示仍由 `consoleModal`
   * 内部的 `restarting` 前置条件二次收口。
   */
  let sawHello = false;
  /**
   * **SSE 通道自身**是否连通（由 `_open` / `_error` / `HELLO` 驱动）。
   *
   * 三态语义：
   * - `null`：刚发起连接、还没收到任何通道信号 —— 此时不做任何降级渲染，
   *   沿用历史行为（既不谎报绿灯，也不无端吓人）；
   * - `true`：通道连通（`_open` 或 `HELLO` 已到）；
   * - `false`：通道已断开（`_error`）—— 必须立刻把状态栏从绿灯「ACP 已连接」
   *   切到「连接已断开 / 正在重连」。
   *
   * 与 `connected`（上游 ACP 子进程态）彻底拆清：两者互不覆盖。
   */
  let sseOpen: boolean | null = null;
  /** 最近一次收到的 ACP 会话 ID（会话详情展示在弹窗里）。 */
  let acpSessionId = '';
  /** 提示词查看器最近一次打开时使用的会话标识 / 聊天键（供行点击复用）。 */
  let inspectorSessionId = '';
  let inspectorChatKey = '';

  /**
   * 同步「✨ 换新会话」按钮的生成期禁用外观。
   *
   * 硬红线：**绝不设原生 `button.disabled = true`** —— 一旦设了原生 disabled，
   * 浏览器会直接吞掉 click 事件，人类点下去毫无反应、也弹不出任何提示。
   * 这里只加 `.is-busy` 类与 `aria-disabled`，点击仍会被 onFreshSessionClick 拦住
   * 并给出可读轻提示。
   */
  const paintFreshSessionBusy = (): void => {
    const button = statusBar?.freshSessionButton as HTMLElement | undefined | null;
    if (!button) return;
    const busy = generating === true;
    try {
      button.classList.toggle('is-busy', busy);
      if (busy || switching || switchFailed || route === 'external') button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
      button.dataset.busy = busy ? 'true' : 'false';
    } catch {
      // 任何 DOM 异常都绝不影响状态栏主链路。
    }
  };

  const paintStatus = (): void => {
    const label = formatAcpStatusText({ connected, generating, sseOpen, sawConnection });
    const view = isPaused ? 'paused' : route === 'unknown' ? 'unknown' :
      switching ? 'switching' : switchFailed ? 'external' : route;
    statusBar?.setStatusText(label, view);
    consoleModal?.updateState({ statusText: label });
    paintFreshSessionBusy();
  };

  /** 同步服务端下发的模型选择到下拉框（多端一致）。 */
  const syncSelectedModel = (selected: unknown): void => {
    applySelectedModel(statusBar?.modelSelect, selected);
  };

  let latestContextUsage: AcpContextUsage | null = null;
  let latestContextBreakdown: AcpContextBreakdown | null = null;
  let latestUsageOverview: AcpUsageOverview | null = null;
  let latestTurnUsage: AcpUsageLike | null = null;
  /** Batch 2：最近一次服务端下发的会话保鲜提醒（null = 无需提醒）。 */
  let latestSessionRefreshHint: AcpSessionRefreshHint | null = null;
  /** Batch 2：最近一次服务端下发的会话保鲜策略（缺省 sticky）。 */
  let latestSessionPolicy: AcpSessionPolicy = 'sticky';
  let latestAutoRefreshConfig: AcpAutoRefreshConfig = createDefaultAcpAutoRefreshConfig();
  let latestSessionTurnCount = 0;
  /** Batch 2：方案 C 缓存保鲜估算（null = 无样本 / 刚换新）。 */
  let latestCacheFreshness: AcpCacheFreshnessInfo | null = null;
  /** 每分钟本地文本刷新的单次定时器句柄（**绝不是 setInterval**）。 */
  let freshnessTickTimer: ReturnType<typeof setTimeout> | null = null;

  /** 立刻取消排程中的本地热度文本刷新（换新 / 卸载 / 隐藏时必调）。 */
  const clearFreshnessTick = (): void => {
    if (freshnessTickTimer === null) return;
    clearTimeout(freshnessTickTimer);
    freshnessTickTimer = null;
  };

  /**
   * 排程一次「距上轮 Xm」的纯文本刷新。
   *
   * 红线：`setTimeout(..., 60_000)` **单次递归自调度**，绝不是 `setInterval`；
   * 只在「有有效 lastTurnAt 且未 disposed」时排程，且同一时刻最多一个定时器。
   * 全程零网络请求 —— 只按本机时间戳重算文本。
   */
  const scheduleFreshnessTick = (): void => {
    if (disposed || isPaused || (route === 'external' && externalCollapsed)) {
      clearFreshnessTick();
      return;
    }
    const info = latestCacheFreshness;
    if (!info || !(Number(info.lastTurnAt) > 0)) {
      clearFreshnessTick();
      return;
    }
    if (freshnessTickTimer !== null) return;
    freshnessTickTimer = setTimeout(() => {
      freshnessTickTimer = null;
      if (disposed) return;
      statusBar?.repaintCacheFreshness?.(Date.now());
      scheduleFreshnessTick();
    }, ACP_FRESHNESS_TICK_MS);
  };

  /**
   * 页面恢复可见时立即重绘一次热度文本（单次读取，零请求、零轮询）。
   *
   * 手机切后台会让浏览器节流 / 冻结定时器，回到前台必须先把「距上轮 Xm」
   * 拉回正确值，再按需重新排程下一次单次自调度。
   */
  const onVisibilityChange = (): void => {
    if (disposed) return;
    const hidden =
      (doc as unknown as { visibilityState?: string; hidden?: boolean } | undefined)
        ?.visibilityState === 'hidden' ||
      (doc as unknown as { hidden?: boolean } | undefined)?.hidden === true;
    if (hidden) {
      clearFreshnessTick();
      return;
    }
    statusBar?.repaintCacheFreshness?.(Date.now());
    scheduleFreshnessTick();
  };

  if (doc) {
    doc.addEventListener('visibilitychange', onVisibilityChange);
    disposers.push(() => {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      clearFreshnessTick();
    });
  }

  const onStatusPayload = (payload: unknown, hello = false): void => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const raw = payload as Record<string, unknown>;
    const nodeId = typeof raw.activeNodeId === 'string' ? raw.activeNodeId.trim() : '';
    if (nodeId && nodeId !== currentActiveNodeId) {
      changeActiveNode(nodeId, typeof raw.activeNodeName === 'string' ? raw.activeNodeName.trim() : '');
    }
    if (typeof raw.acpConnected === 'boolean') connected = raw.acpConnected;
    // 服务端下发的实际字段是 `busy`（见 ACP 状态载荷构造器）；`generating` 是
    // 旧口径的兼容字段。优先读 `busy`，否则状态胶囊永远切不到「ACP 生成中」。
    const busyField =
      typeof raw.busy === 'boolean' ? raw.busy : raw.generating;
    const wasGenerating = generating;
    if (typeof busyField === 'boolean') {
      generating = busyField;
      // 进入生成态时立刻收回「✓ 已换新」确认态，绝不与生成中禁用外观冲突。
      if (generating && !wasGenerating) clearFreshSessionDone();
    }

    // 上下文占用与构成拆分：只消费 SSE 推送，绝不轮询任何 HTTP 接口。
    const hasCtxUsage = 'contextUsage' in raw;
    const hasCtxBreakdown = 'contextBreakdown' in raw;
    if (hasCtxUsage) {
      latestContextUsage = normalizeAcpContextUsage(raw.contextUsage);
      if (!latestContextUsage) latestContextBreakdown = null;
      consoleModal?.updateState({ contextUsage: latestContextUsage });
    }
    if (hasCtxBreakdown) {
      latestContextBreakdown = normalizeAcpContextBreakdown(raw.contextBreakdown);
    }
    if (hasCtxUsage || hasCtxBreakdown) {
      statusBar?.setContextUsage(latestContextUsage, latestContextBreakdown);
    }

    // 缓存命中率与 Token 用量总览：供状态栏缓存胶囊与悬停卡片直读。
    const hasOverview = 'usageOverview' in raw;
    const hasLastUsage = 'lastUsage' in raw;
    if (hasOverview) {
      latestUsageOverview = normalizeAcpUsageOverview(raw.usageOverview);
    }
    if (hasLastUsage) {
      // 走归一化：脏字段（字符串 / 负数 / 缺键 / 嵌套对象）一律收口，
      // 绝不让 NaN 或 undefined 漏进缓存命中率计算与悬停卡片的数字里。
      // 显式 null 仍然清空旧值（与服务端「本轮无用量」语义一致）。
      latestTurnUsage =
        raw.lastUsage === null ? null : (normalizeAcpUsageStats(raw.lastUsage) ?? null);
    }
    if (hasOverview || hasLastUsage) {
      statusBar?.setCacheUsage(latestUsageOverview, latestTurnUsage);
    }

    if (typeof raw.acpSessionId === 'string') {
      acpSessionId = raw.acpSessionId;
      inspectorSessionId = acpSessionId;
      consoleModal?.updateState({ acpSessionId, currentSessionId: acpSessionId });
    } else if (raw.acpSessionId === null) {
      acpSessionId = '';
      inspectorSessionId = '';
      consoleModal?.updateState({ acpSessionId: '', currentSessionId: '' });
    }
    // 控制中心「兼容 assistant 续写预填」开关：只吸收服务端明确下发的布尔值，
    // 缺失时保持控制台当前状态（旧服务端绝不下发该字段）。
    if (typeof raw.compatAssistantPrefill === 'boolean') {
      consoleModal?.updateState({
        compatAssistantPrefill: raw.compatAssistantPrefill,
      });
    }
    // Batch 2·1：会话保鲜策略 —— 状态栏「无状态」警示徽章 + 控制中心分段按钮。
    if (typeof raw.acpSessionPolicy === 'string') {
      latestSessionPolicy = normalizeAcpSessionPolicy(raw.acpSessionPolicy);
      statusBar?.setSessionPolicy?.(latestSessionPolicy);
      consoleModal?.updateState({ acpSessionPolicy: latestSessionPolicy });
    }
    if (typeof raw.acpAutoCleanOnDirty === 'boolean') {
      consoleModal?.updateState({ acpAutoCleanOnDirty: raw.acpAutoCleanOnDirty });
    }
    let autoRefreshTouched = false;
    if ('acpAutoRefresh' in raw && raw.acpAutoRefresh !== null && raw.acpAutoRefresh !== undefined) {
      latestAutoRefreshConfig = normalizeAcpAutoRefreshConfig(raw.acpAutoRefresh);
      consoleModal?.updateState({ acpAutoRefresh: latestAutoRefreshConfig });
      autoRefreshTouched = true;
    }
    if (typeof raw.sessionTurnCount === 'number' && Number.isFinite(raw.sessionTurnCount)) {
      latestSessionTurnCount = Math.max(0, Math.trunc(raw.sessionTurnCount));
      consoleModal?.updateState({ sessionTurnCount: latestSessionTurnCount });
      autoRefreshTouched = true;
    }
    if (autoRefreshTouched) {
      statusBar?.setAutoRefreshStatus?.(latestAutoRefreshConfig, latestSessionTurnCount);
    }
    // Batch 2·2：会话保鲜提醒 —— 换新按钮的温和提示圆点与原因 tooltip。
    if ('sessionRefreshHint' in raw) {
      latestSessionRefreshHint = normalizeAcpSessionRefreshHint(raw.sessionRefreshHint);
      statusBar?.setSessionRefreshHint?.(latestSessionRefreshHint);
    }
    // Batch 2·3：长对话预设保活配置 —— 只同步控制中心，绝不改变发送行为。
    if ('acpKeepAlive' in raw && raw.acpKeepAlive !== null) {
      const keepAlive = normalizeAcpKeepAliveConfig(raw.acpKeepAlive);
      consoleModal?.updateState({ acpKeepAlive: keepAlive });
    }
    // Batch 2·5：⚡ 立刻保活的预约态 —— 只在服务端**显式下发布尔值**时透传，
    // 保证下一轮发送完成后的 `false` 推送与手动换新后的本地复位都能即时同步按钮。
    if (typeof raw.keepAlivePendingOnce === 'boolean') {
      consoleModal?.updateState({
        keepAlivePendingOnce: Boolean(raw.keepAlivePendingOnce),
        keepAliveChatKey: readStChatIdentity().chatKey,
      });
    }
    // Batch 2·4：方案 C 缓存热度指示灯 —— 纯本地渲染 + 分钟级文本自调度。
    if ('cacheFreshness' in raw) {
      latestCacheFreshness = normalizeAcpCacheFreshness(raw.cacheFreshness);
      statusBar?.setCacheFreshness?.(latestCacheFreshness);
      scheduleFreshnessTick();
    }
    if ('officialQuota' in raw && raw.officialQuota) {
      const snap = normalizeOfficialQuotaSnapshot(raw.officialQuota);
      statusBar?.setQuotaState(snap);
      consoleModal?.updateState({ quota: snap });
    }
    // #8 / W8 项 2：HELLO / STATUS_UPDATE 携带的**纯内存**账号快照。
    // 首屏不必等 `GET /ui/acp/usage` 落地，额度胶囊 tooltip 首行即可正确渲染；
    // 与控制台账号行共用同一条判定规则，保证两处文案逐字一致。
    if ('accountLabel' in raw || 'authenticated' in raw || 'authState' in raw) {
      const label = typeof raw.accountLabel === 'string' ? raw.accountLabel.trim() : '';
      const isAuthed = raw.authState === undefined
        ? resolveAuthStatusAuthenticated({
            authenticated: typeof raw.authenticated === 'boolean' ? raw.authenticated : undefined,
            accountLabel: label,
            quota: raw.officialQuota ? normalizeOfficialQuotaSnapshot(raw.officialQuota) : null,
          })
        : raw.authState === 'authenticated';
      const signedOut = raw.authState === 'unauthenticated' ||
        (raw.authState === undefined && raw.authenticated === false && !label && lastKnownAuthenticated);
      if (signedOut) {
        handleAuthLoggedOutUi();
        consoleModal?.updateState({ accountLabel: '', authenticated: false, quota: null });
      } else if (raw.authState === 'unknown') {
        lastKnownAuthenticated = false;
      } else {
        const needsModels = isAuthed && !lastKnownAuthenticated && displayedModels.length === 0;
        lastKnownAuthenticated = isAuthed;
        if (isAuthed) explicitlySignedOutUi = false;
        statusBar?.setAccountLabel(label, isAuthed);
        consoleModal?.updateState({ accountLabel: label, authenticated: isAuthed });
        if (needsModels && !hello) void refreshModels();
      }
      if (typeof raw.accountCooldownRemainingSec === 'number') {
        consoleModal?.updateState({
          accountRefreshCooldownSec: Math.max(0, Math.trunc(raw.accountCooldownRemainingSec)),
        });
      }
    }
    if (typeof raw.canRestartService === 'boolean') {
      consoleModal?.updateState({ canRestartService: raw.canRestartService });
    }
    if (typeof raw.noAvailableNodes === 'boolean') {
      noAvailableNodes = raw.noAvailableNodes;
      statusBar?.setNoAvailableNodes?.(noAvailableNodes);
      consoleModal?.updateState({ noAvailableNodes });
    }
    if (typeof raw.selectedModel === 'string') {
      syncSelectedModel(raw.selectedModel);
      statusBar?.setQuotaState(undefined, { selectedModel: raw.selectedModel });
      consoleModal?.updateState({ selectedModel: raw.selectedModel });
    }
    // 宿主可能先结束生成，等 ACP 也空闲后再重试延迟的模型迁移。
    if (wasGenerating && !generating && !hostGenerating) refreshRoute();
    else paintStatus();
    // O(1) 兜底：第三方脚本重建 DOM 后顺手确认状态栏 / 收起胶囊仍挂载完好。
    statusBar?.ensureMounted?.();
  };

  const offHello = client.on('HELLO', (payload: unknown) => {
    connected = true;
    // 收到 HELLO 说明通道是通的：即使 `_open` 没来（旧服务端 / 浏览器差异），
    // 这里也必须把 sseOpen 抢回来，否则状态栏会永远卡在「正在重连」。
    sseOpen = true;
    // 方案 A：只有**曾经收到过 HELLO** 才可能是断线重连（首次打开 / 刷新页面时
    // `_open` 已把 sawConnection 置真，绝不能拿它当判据，否则每次都误弹）。
    // 真正的「服务已重启就绪」还须 consoleModal 内部 restarting === true 才会弹。
    if (sawHello) consoleModal?.notifyServiceRestarted();
    sawHello = true;
    sawConnection = true;
    onStatusPayload(payload, true);
    paintStatus();
    if (!explicitlySignedOutUi) void refreshModels();
  });

  /**
   * SSE 通道建立 / 断开：只切状态栏文案，绝不主动重连（浏览器 EventSource 自己会重连）。
   *
   * 红线：`_error` 只把通道标成断开，绝不清理已有数据、绝不刷新页面——
   * 断线期间人类仍能正常读历史消息，恢复后 `_open` / `HELLO` 会自动把绿灯点回来。
   */
  const offSseOpen = client.on('_open', () => {
    if (disposed) return;
    sseOpen = true;
    sawConnection = true;
    paintStatus();
  });
  const offSseError = client.on('_error', () => {
    if (disposed) return;
    sseOpen = false;
    paintStatus();
  });
  const offStatus = client.on('STATUS_UPDATE', (payload: unknown) => {
    onStatusPayload(payload);
  });
  let lastBackgroundRejectToastAt = 0;
  const offRejected = client.on('BACKGROUND_LLM_REJECTED', () => {
    // 已自动拦截后台静默扩展：给出友好提示（15 秒节流，避免后台扩展高频重试刷屏）。
    const now = Date.now();
    if (now - lastBackgroundRejectToastAt < 15_000) return;
    lastBackgroundRejectToastAt = now;
    toast('已拦截后台静默扩展请求，以保护账号合规；正常聊天不受影响。');
  });
  const offEngineMode = client.on('ENGINE_MODE_CHANGED', (payload: unknown) => {
    const info = normalizeEngineModeResponse(payload);
    if (info.engineMode === 'safe') triggerReload();
  });

  /**
   * SSE `ACP_TURN_ERROR`：上游请求失败时立即弹一次包含具体错误代码的短提示。
   *
   * 红线：
   * - 只弹一次 Toast，绝不 window.alert / 绝不阻塞聊天流；
   * - 服务端已脱敏，这里只做展示，绝不回传任何上游正文；
   * - 顺带**仅在弹窗正停在「诊断日志」Tab 时**按需刷新一次，其它情况零额外请求。
   */
  const offTurnError = client.on('ACP_TURN_ERROR', (payload: unknown) => {
    if (disposed) return;
    const event = normalizeAcpTurnErrorEvent(payload);
    const code = event.errorCode;
    // 文案必须让人类一眼看到**具体错误代码**：有代码时永远把它带进提示。
    const detail = event.message
      ? event.message + '（错误码：' + (code || '未知') + '）'
      : code
        ? '请求失败（错误码：' + code + '）'
        : '请求失败，请稍后重试';
    toast(detail + '（可在控制台「诊断日志」展开查看含义）');
    if (shouldShowPersistentTurnErrorModal(event)) {
      turnErrorAlertModal?.show(event);
    }
    consoleModal?.refreshLogsIfVisible();
  });
  /**
   * SSE `ACP_PROMPT_CHUNKED`：超长输入被自动分片时立即弹一次非阻塞提示。
   *
   * 红线：
   * - 只弹一次 Toast，绝不 window.alert / 绝不阻塞聊天流；
   * - 优先展示服务端下发的 `message`，缺省时才用固定兜底文案，
   *   绝不让 `undefined` 拼进用户可见的提示里；
   * - 顺带**仅在弹窗正停在「诊断日志」Tab 时**按需刷新一次，其它情况零额外请求。
   */
  const offPromptChunked = client.on('ACP_PROMPT_CHUNKED', (payload: unknown) => {
    if (disposed) return;
    const event = normalizeAcpPromptChunkedEvent(payload);
    const detail = event.message
      ? event.message
      : '本轮输入共 ' +
        event.totalKb +
        ' KB，已自动分 ' +
        event.chunkCount +
        ' 片送入以防止截断；超大输入分片可能增加等待或影响正文质量';
    toast(detail);
    consoleModal?.refreshLogsIfVisible();
  });
  /**
   * SSE `MODELS_UPDATED`：后台静默刷新发现模型列表真正变化时实时更新下拉框并轻提示。
   *
   * 若列表内容与当前展示完全一致则静默不打扰；确有增删改时刷新下拉框并弹出短暂提示。
   */
  const offModelsUpdated = client.on('MODELS_UPDATED', (payload: unknown) => {
    if (disposed || explicitlySignedOutUi) return;
    const event = normalizeModelsUpdatedEvent(payload);
    if (event.models.length === 0) return;
    modelsGeneration += 1;
    applyFetchedModels(event.models, event.selectedModel || displayedSelectedModel, {
      notifyIfChanged: true,
    });
  });
  disposers.push(
    offHello,
    offStatus,
    offRejected,
    offEngineMode,
    offTurnError,
    offPromptChunked,
    offModelsUpdated,
    offSseOpen,
    offSseError,
  );

  /**
   * 把酒馆当前已打开的聊天身份同步给服务端（POST /ui/active-chat）。
   *
   * 刷新页面 / 重启服务后服务端 `activeChatKey` 为空，状态栏会一直显示「未建会话」。
   * 因此挂载完成、SSE 建连后必须立刻同步一次首屏身份，且 `APP_READY` 落地后
   * 再补一次（此时酒馆才真正把上次的聊天装配回上下文）。
   *
   * @returns 是否真的发出了同步请求。
   */
  const syncCurrentActiveChat = (): boolean => {
    const identity = readStChatIdentity();
    activeChatKey = identity.chatKey;
    inspectorChatKey = identity.chatKey;
    consoleModal?.updateState({ keepAliveChatKey: identity.chatKey });
    if (!identity.chatKey) return false;
    void client.postActiveChat({
      ...(identity.chatIdentity ? { chatIdentity: identity.chatIdentity } : {}),
      chatKey: identity.chatKey,
      chatId: identity.chatId,
      characterName: identity.characterName,
    });
    return true;
  };

  refreshTimer = scheduleFreshnessTick;
  function refreshRoute(): void {
    if (disposed) return;
    updateRoute();
    if (identity.activeUrl && !isPaused && !generating && !hostGenerating && !switching && !bindInFlight &&
        observed.route === 'bridge') {
      const result = migrateLegacyBridgeModelInPlace(identity, bridgeModel);
      // 占位名升级不代表用户切换连接，保留已就绪的主请求。
      if (result.runtimeUpdated) observed.customModel = bridgeModel;
      if (result.migrated) updateRoute();
    }
    if (!switching && !switchFailed && route !== 'unknown' && route !== lastKnownRoute) {
      if (route === 'external') externalCollapsed = true;
      lastKnownRoute = route;
      const collapsed = route === 'external' ? externalCollapsed : manualBridgeCollapsed;
      if ((statusBar?.root.dataset.collapsed === 'true') !== collapsed) statusBar?.setCollapsed(collapsed);
    }
    paintStatus();
    refreshTimer();
  }

  const switchToAcp = async () => {
    if (disposed || switching || isPaused || bindInFlight) return;
    refreshRoute();
    if (route !== 'external' && !switchFailed) return;
    if (generating || hostGenerating) {
      toast('请等待生成结束后再切回 ACP');
      return;
    }
    switching = true;
    paintStatus();
    try {
      const success = await ensureBound(true);
      updateRoute();
      switchFailed = !success && route !== 'unknown';
      if (!success && !disposed) toast('切回 ACP 失败，请检查连接配置后重试');
    } finally {
      switching = false;
      refreshRoute();
    }
  };
  statusBar?.badge.addEventListener('click', switchToAcp);
  disposers.push(() => statusBar?.badge.removeEventListener('click', switchToAcp));

  let queued = false;
  let discoveryPending = false;
  let retryDiscovery = false;
  const queueRoute = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(async () => {
      queued = false;
      if (disposed) return;
      refreshRoute();
      if (!identity.activeUrl && !discoveryPending && retryDiscovery && !switching) {
        retryDiscovery = false;
        discoveryPending = true;
        try { await discoverEndpoint(); } finally { discoveryPending = false; }
        refreshRoute();
      }
      if (!disposed && !switching && !bindInFlight && bindingState === 'idle' && canAutoBind(snapshot())) {
        await ensureBound();
        refreshRoute();
      }
    });
  };
  const types = readStEventTypes();
  const listen = (key: string, handler: () => void) => {
    const event = String(types?.[key] ?? '');
    if (!stSource?.on || !event) return;
    stSource.on(event, handler);
    disposers.push(() => offStEvent(event, handler));
  };
  let deletionTimer: ReturnType<typeof setTimeout> | undefined;
  for (const eventType of ['CHAT_DELETED', 'GROUP_CHAT_DELETED', 'CHARACTER_DELETED'] as const) {
    listen(eventType, () => {
      clearTimeout(deletionTimer);
      deletionTimer = setTimeout(async () => {
        if (disposed) return;
        try {
          const result = await client.reconcileDeletedAcpUsageChats({ eventType });
          if (!disposed && result.ok && result.archivedCount > 0) consoleModal?.invalidateUsage();
        } catch {
          // 旧服务端或离线时不影响酒馆删除流程。
        }
      }, 400);
    });
  }
  disposers.push(() => clearTimeout(deletionTimer));
  listen('CHAT_CHANGED', () => {
    clearFreshSessionArm();
    syncCurrentActiveChat();
    statusBar?.ensureMounted?.();
  });
  for (const key of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
    listen(key, () => {
      hostGenerating = false;
      refreshRoute();
    });
  }
  for (const key of ['APP_READY', 'SETTINGS_LOADED', 'MAIN_API_CHANGED', 'CHATCOMPLETION_SOURCE_CHANGED',
    'CONNECTION_PROFILE_LOADED', 'OAI_PRESET_CHANGED_AFTER', 'ONLINE_STATUS_CHANGED']) {
    listen(key, () => {
      if (key === 'APP_READY') syncCurrentActiveChat();
      if (key === 'APP_READY' || key === 'SETTINGS_LOADED') {
        settingsLoaded = true;
        retryDiscovery = true;
      }
      if (key !== 'ONLINE_STATUS_CHANGED') updateRoute();
      queueRoute();
    });
  }
  let typing: ReturnType<typeof setTimeout> | undefined;
  const routeInput = (event: Event) => {
    const id = (event.target as HTMLElement)?.id;
    if (id === 'custom_api_url_text') {
      if (route === 'bridge' || switching) updateRoute();
      clearTimeout(typing);
      if (event.type === 'input') {
        typing = setTimeout(queueRoute, 180);
        return;
      }
    } else if (event.type !== 'change' || !['main_api', 'chat_completion_source', 'connection_profiles'].includes(id)) {
      return;
    }
    if (event.isTrusted && id === 'connection_profiles') {
      connectionRevision++;
      pendingMainTurn = null;
      debounce = createHumanIntentDebouncer();
      clearFreshSessionArm();
    }
    queueRoute();
  };
  doc?.addEventListener('input', routeInput, true);
  doc?.addEventListener('change', routeInput, true);
  const onPageShow = () => {
    retryDiscovery = true;
    queueRoute();
  };
  win?.addEventListener?.('pageshow', onPageShow);
  disposers.push(() => {
    clearTimeout(typing);
    doc?.removeEventListener('input', routeInput, true);
    doc?.removeEventListener('change', routeInput, true);
    win?.removeEventListener?.('pageshow', onPageShow);
  });
  refreshRoute();
  // 先安装宿主监听器，避免异步建档、探测期间漏掉用户的新选择。
  if (canAutoBind(snapshot())) {
    await ensureBound();
    refreshRoute();
  } else if (!isPaused && snapshot().route === 'bridge') {
    void ensureBridgeApiConnected(false);
  }

  /* ---------------- 5) 状态栏交互实现 ---------------- */
  function maybeSelfHealModelsAfterQuota(opts: {
    ok: boolean;
    refreshed: boolean;
    cooldown: boolean;
    quota?: OfficialQuotaSnapshot | null;
    authenticated?: boolean;
  }): void {
    if (disposed || explicitlySignedOutUi || displayedModels.length > 0) return;
    if (opts.ok === true && opts.refreshed === true && opts.cooldown !== true && opts.quota?.available === true) {
      void refreshModels();
    }
  }

  const toastQuotaCooldown = (fallbackSec = ACP_QUOTA_COOLDOWN_FALLBACK_SEC): void => {
    const nowMs = Date.now();
    const remaining = quotaCooldownUntil > nowMs
      ? Math.max(1, Math.ceil((quotaCooldownUntil - nowMs) / 1000))
      : Math.max(1, Math.trunc(Number(fallbackSec) || ACP_QUOTA_COOLDOWN_FALLBACK_SEC));
    // 1 秒内狂点防刷屏，避免连点叠满一屏重复 Toast。
    if (nowMs - lastQuotaCooldownToastAt < 1000) return;
    lastQuotaCooldownToastAt = nowMs;
    toast(formatQuotaCooldownHint(remaining));
  };

  async function onRefreshOfficialQuota(): Promise<void> {
    if (quotaRefreshing || disposed) return;
    // 红线：冷却期内点击一律前端拦截，绝不发起任何网络请求，按真实剩余秒数提示一次。
    if (Date.now() < quotaCooldownUntil) {
      toastQuotaCooldown();
      return;
    }
    const reqGen = accountContextGeneration;
    const reqNodeId = currentActiveNodeId;
    quotaRefreshing = true;
    statusBar?.setQuotaState(undefined, { loading: true });
    try {
      const res = await client.refreshAcpQuota();
      if (disposed || reqGen !== accountContextGeneration || reqNodeId !== currentActiveNodeId ||
        (res.activeNodeId && currentActiveNodeId && res.activeNodeId !== currentActiveNodeId)) return;
      maybeSelfHealModelsAfterQuota(res);
      // 刷新额度同时带回当前登录账号：额度胶囊 tooltip 与控制台额度卡片一起更新。
      const label = typeof res.accountLabel === 'string' ? res.accountLabel.trim() : '';
      const authenticated =
        typeof res.authenticated === 'boolean' ? res.authenticated : Boolean(label);
      if (authenticated) lastKnownAuthenticated = true;
      const accountCooldown = Math.max(
        0,
        Math.trunc(Number(res.accountCooldownRemainingSec) || 0),
      );
      // 服务端下发的冷却剩余秒数只用于本地点击拦截，绝不渲染常驻倒计时。
      const quotaCooldown = Math.max(0, Math.trunc(Number(res.quota?.cooldownRemainingSec) || 0));
      if (quotaCooldown > 0) {
        quotaCooldownUntil = Math.max(quotaCooldownUntil, Date.now() + quotaCooldown * 1000);
      }
      if (res.quota) {
        statusBar?.setQuotaState(res.quota, {
          loading: false,
          accountLabel: label,
          authenticated,
        });
        consoleModal?.updateState({
          quota: res.quota,
          accountLabel: label,
          authenticated,
          ...(accountCooldown > 0 ? { accountRefreshCooldownSec: accountCooldown } : {}),
        });
      } else {
        statusBar?.setQuotaState(undefined, { loading: false });
        statusBar?.setAccountLabel(label, authenticated);
        consoleModal?.updateState({ accountLabel: label, authenticated });
      }
      if (!res.ok) {
        const code = res.quota?.error || '';
        toast(code ? formatOfficialQuotaErrorText(code) : '获取官方剩余额度失败，请稍后重试');
      } else if (res.cooldown) {
        // 本地未记录冷却但服务端拦截：同步本地截止时间并按真实剩余秒数提示。
        if (Date.now() >= quotaCooldownUntil) {
          quotaCooldownUntil = Date.now() + (quotaCooldown || ACP_QUOTA_COOLDOWN_FALLBACK_SEC) * 1000;
        }
        toastQuotaCooldown(quotaCooldown || ACP_QUOTA_COOLDOWN_FALLBACK_SEC);
      }
    } catch {
      if (!disposed && reqGen === accountContextGeneration) {
        statusBar?.setQuotaState(undefined, { loading: false });
        toast('获取官方剩余额度失败，请稍后重试');
      }
    } finally {
      if (!disposed && reqGen === accountContextGeneration) {
        quotaRefreshing = false;
        statusBar?.setQuotaState(undefined, { loading: false });
      }
    }
  }

  /**
   * 按需拉取一次模型列表并渲染状态栏下拉框。
   *
   * 红线：**纯按需单次请求**（启动 / HELLO / 登录成功 / 重载 ACP / 恢复桥接），
   * 绝不做任何 setInterval 轮询。列表不可用（未登录 / 云端暂不可用）时
   * 必须退出加载态，给出可读占位而不是永远卡在「加载模型中…」。
   */
  /**
   * 首屏账号同步：启动时拉一次用量看板，把 `accountLabel` / `authenticated`
   * 立刻喂给状态栏额度胶囊与控制台（#8 / W8 项 2）。
   *
   * 背景：W7 实测三套环境首屏 `#agy-acp-quota-badge` 恒为 `dataset.account="unset"`、
   * tooltip 首行「当前账号：未登录」，而控制台早已显示「已登录（未读到邮箱）」，
   * 两处自相矛盾。根因就是启动阶段只拉了 `/ui/models` 与 `/health`，
   * **从未**把 `/ui/acp/usage`（其后端已携带缓存账号与额度快照）落地到状态栏。
   *
   * 红线：纯内存 + 单次请求，绝不在浏览器里额外拉起任何子进程；失败一律静默
   * （后端首次探测未完成时如实保持「未登录」，等 HELLO / STATUS_UPDATE 再同步）。
   */
  async function syncFirstPaintAccount(): Promise<void> {
    if (disposed) return;
    const reqGen = accountContextGeneration;
    let response: AcpUsageDashboardResponse;
    try {
      response = await client.getAcpUsageDashboard('today');
    } catch {
      return;
    }
    if (disposed || reqGen !== accountContextGeneration ||
      (response.activeNodeId && currentActiveNodeId && response.activeNodeId !== currentActiveNodeId)) return;
    if (response.activeNodeId && !currentActiveNodeId) changeActiveNode(response.activeNodeId);
    const label = String(response.accountLabel ?? '').trim();
    const authenticated = resolveAuthStatusAuthenticated(response);
    if (authenticated) lastKnownAuthenticated = true;
    // 账号与额度必须同源落地：状态栏 tooltip 首行与「额度双环」都来自同一次响应，
    // 这样「不点刷新额度」时首屏 tooltip 就与控制台 100% 一致。
    if (response.quota) {
      statusBar?.setQuotaState(response.quota, {
        loading: false,
        accountLabel: label,
        authenticated,
      });
    } else {
      statusBar?.setAccountLabel(label, authenticated);
    }
    consoleModal?.updateState({
      accountLabel: label,
      authenticated,
      ...(response.quota ? { quota: response.quota } : {}),
    });
  }

  let displayedModels: AgyModelOption[] = [];
  let displayedSelectedModel = '';

  function applyFetchedModels(
    models: AgyModelOption[],
    selectedModel: string,
    opts: { notifyIfChanged: boolean },
  ): void {
    const nextSelected = String(selectedModel ?? '').trim() || displayedSelectedModel;
    const hadDisplayed = displayedModels.length > 0;
    const changed = hadDisplayed && !areAcpModelOptionListsEqual(displayedModels, models);
    displayedModels = models.map((item) => ({ id: item.id, label: item.label }));
    displayedSelectedModel = nextSelected;
    writeAcpModelsLocalCache(displayedModels, nextSelected);
    statusBar?.setModelOptions(displayedModels, nextSelected);
    if (opts.notifyIfChanged && changed) {
      toast(ACP_MODELS_UPDATED_TOAST_TEXT);
    }
  }

  async function refreshModels(): Promise<void> {
    // 较早的冷启动空列表不能覆盖认证确认后的补拉结果。
    const requestGeneration = ++modelsGeneration;
    // 正常进入且尚未拿到本次响应前：若浏览器本地有上次缓存（且未显式退出登录），先立即渲染。
    if (!explicitlySignedOutUi && displayedModels.length === 0) {
      const localCached = readAcpModelsLocalCache();
      if (localCached && localCached.models.length > 0) {
        displayedModels = localCached.models.map((item) => ({ id: item.id, label: item.label }));
        displayedSelectedModel = localCached.selectedModel;
        statusBar?.setModelOptions(displayedModels, displayedSelectedModel);
      }
    }
    let res: AgyModelsResponse;
    try {
      res = await client.listModels();
    } catch {
      // 极端情况下 client 自身抛错：无缓存时退出加载态；已有缓存时保留可用列表。
      if (!disposed && requestGeneration === modelsGeneration && displayedModels.length === 0) {
        statusBar?.setModelUnavailable?.({});
      }
      return;
    }
    if (disposed || requestGeneration !== modelsGeneration || explicitlySignedOutUi) return;
    const models = res?.models ?? [];
    if (res?.available === true && models.length > 0) {
      applyFetchedModels(models, res?.selectedModel ?? '', { notifyIfChanged: true });
      return;
    }
    displayedModels = [];
    statusBar?.setModelUnavailable?.({
      selectedModel: res?.selectedModel ?? '',
      reason: res?.error ?? '',
    });
  }

  async function onSelectAcpModel(modelId: string): Promise<void> {
    const next = String(modelId ?? '').trim();
    // 空值只可能来自加载占位：绝不发出一条 `{ model: '' }` 的伪请求，
    // 否则服务端会把驱动全局模型重置回官方默认档位，用户看到下拉框「自己跳走」。
    if (!next) return;
    const res = await client.saveModel(next);
    if (!res.ok) toast(res.error || '模型切换失败，请稍后重试');
  }

  /**
   * 切回安全模式。
   *
   * 环境变量锁定时入口本已禁用，这里再做一次幂等兜底（绝不白发一次注定
   * 失败的请求）；成功后与 SSE 的 `ENGINE_MODE_CHANGED` 共用同一个
   * `triggerReload()`，保证整页只重载一次。
   */
  async function onSwitchSafeMode(): Promise<void> {
    if (lockedByEnv) {
      toast(ACP_SWITCH_SAFE_LOCKED_TOOLTIP);
      return;
    }
    const res = await client.setEngineMode('safe');
    if (!res.ok) {
      toast(res.error || '切回安全模式失败，仍停留在 ACP 模式');
      return;
    }
    triggerReload();
  }

  /**
   * 「✨ 换新会话」点击入口。
   *
   * 用户明确需求：**AI 正在生成回复时绝不允许换新会话** —— 换新会直接把这个
   * 正在跑的会话丢掉。此处三重收口：
   * 1. busy 时立刻解除已存在的二次确认武装态；
   * 2. busy 时拦截点击、一个请求都不发；
   * 3. 给出清晰轻提示，告诉人类「先停止或等回复完成」。
   */
  async function onFreshSessionClick(): Promise<void> {
    // 硬红线：请求在路上时任何点击都必须原地返回，严防双击重入。
    if (freshSessionPending) return;
    if (generating) {
      // 武装态必须先清掉：否则人类等回复结束后再点一下就会「直接确认」换新。
      clearFreshSessionArm();
      clearFreshSessionDone();
      toast(ACP_FRESH_SESSION_BUSY_TEXT);
      return;
    }
    // 成功确认态下再点一次：先收回「✓ 已换新」，再按第 1 次点击重新武装。
    clearFreshSessionDone();
    const now = Date.now();
    if (now >= freshSessionArmedUntil) {
      // 第 1 次点击：只做原位武装，绝不下发任何网络请求。
      freshSessionArmedUntil = now + ACP_FRESH_SESSION_CONFIRM_WINDOW_MS;
      if (freshSessionTimer !== null) clearTimeout(freshSessionTimer);
      freshSessionTimer = setTimeout(() => {
        freshSessionTimer = null;
        clearFreshSessionArm();
      }, ACP_FRESH_SESSION_CONFIRM_WINDOW_MS);
      statusBar?.setFreshSessionState('armed');
      return;
    }
    // 第 2 次点击（仍在窗口内）：立即解除武装态并真正换新。
    clearFreshSessionArm();
    await freshSession();
  }

  async function freshSession(): Promise<boolean> {
    if (freshSessionPending) return false;
    freshSessionPending = true;
    clearFreshSessionDone();
    statusBar?.setFreshSessionState('pending');
    try {
      const chatKey = currentChatKey();
      const model = String(statusBar?.modelSelect.value ?? '').trim();
      let res: Awaited<ReturnType<typeof client.freshAcpSession>>;
      try {
        res = await client.freshAcpSession({
          ...(chatKey ? { chatKey } : {}),
          ...(model ? { model } : {}),
        });
      } catch {
        res = { ok: false } as Awaited<ReturnType<typeof client.freshAcpSession>>;
      }
      if (!res || res.ok !== true) {
        statusBar?.setFreshSessionState('idle');
        toast(res?.message || '重置 ACP 会话失败，原会话绑定未受影响');
        return false;
      }
      acpSessionId = res.sessionId ?? '';
      inspectorSessionId = acpSessionId;
      consoleModal?.updateState({ acpSessionId, currentSessionId: acpSessionId });
      // 立即清空内存里的旧上下文与缓存视图：绝不残留上一档的旧数字。
      latestContextUsage = null;
      latestContextBreakdown = null;
      latestUsageOverview = null;
      latestTurnUsage = null;
      // Batch 2：换新成功后保鲜提醒与缓存热度必须**立刻**清零并隐藏，
      // 绝不让上一档的「距上轮 Xm」或旧提示残留在新会话上。
      latestSessionRefreshHint = null;
      latestCacheFreshness = null;
      latestSessionTurnCount = 0;
      // Batch 2·5：手动换新后一次性立刻保活的预约必须就地复位，
      // 绝不让旧会话的「已预约」状态残留在新会话的按钮上。
      consoleModal?.updateState({ keepAlivePendingOnce: false, sessionTurnCount: 0 });
      clearFreshnessTick();
      statusBar?.setSessionRefreshHint?.(null);
      statusBar?.setAutoRefreshStatus?.(latestAutoRefreshConfig, 0);
      statusBar?.setCacheFreshness?.(null);
      statusBar?.setContextUsage(null, null);
      statusBar?.setCacheUsage(null, null);
      consoleModal?.updateState({ contextUsage: null });
      paintStatus();
      toastSuccess(ACP_FRESH_SESSION_SUCCESS_TEXT);
      // 换新已成功：顺手收掉可能残留的二次确认窗口，
      // 保证「✓ 已换新」的自动恢复定时器不会被武装截止时间挡住。
      clearFreshSessionArm();
      if (!disposed) {
        statusBar?.setFreshSessionState('done');
        freshSessionDoneTimer = setTimeout(() => {
          freshSessionDoneTimer = null;
          if (disposed || freshSessionPending) return;
          if (Date.now() < freshSessionArmedUntil) return;
          statusBar?.setFreshSessionState('idle');
        }, ACP_FRESH_SESSION_DONE_FLASH_MS);
      }
      return true;
    } finally {
      freshSessionPending = false;
    }
  }

  /* ---------------- 5b) 启动时只拉一次健康快照（绝不轮询） ---------------- */
  /**
   * 首次加载异步拉取一次 `GET /health`，仅用于：
   * 1. 回填「扩展程序」菜单里的前后端版本 / 运行环境；
   * 2. 若后端已处于暂停态，自动进入暂停 UI（隐藏状态栏与收起胶囊），
   *    **绝不主动抢占酒馆 API**。
   *
   * 红线：只在启动时拉一次，绝不 setInterval、绝不绑定任何轮询计时器。
   */
  if (extensionMenu) {
    try {
      const health = initialHealth ?? (await client.fetchHealthInfo());
      if (health) {
        extensionMenu.setHealth(health);
        if (health.paused === true) applyPausedUi(true);
      }
    } catch {
      // 后端不可达时菜单保持「未连接」，用户可手动点「检查更新」重试。
    }
  }

  /* ---------------- 6) 建立同源 SSE 长连接 ---------------- */
  // 红线：只做轻量订阅，绝不发送心跳 / 绝不抢主控 / 绝不上报写盘状态。
  try {
    client.connect({ conversationId: readHostConversationId(), hostBound: false });
  } catch {
    // SSE 建连失败不影响原生直聊：状态胶囊保持「ACP 就绪」。
  }
  paintStatus();

  // 挂载完成 + SSE 建连后立刻同步一次首屏聊天身份：刷新页面 / 重启服务后服务端
  // `activeChatKey` 为空，不补这一步状态栏会一直显示「未建会话」。
  syncCurrentActiveChat();

  // #8 / W8 项 2：首屏必须立刻把账号同步给状态栏额度胶囊（不点「刷新额度」也一样）。
  // 与首屏健康快照并行发起，绝不阻塞 SSE 建连，失败静默。
  void syncFirstPaintAccount();

  return {
    bar,
    engineMode: 'acp',
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearFreshSessionArm();
      clearFreshSessionDone();
      // Batch 2：卸载时立刻掐掉本地热度文本自调度，绝不留悬挂定时器。
      clearFreshnessTick();
      for (const dispose of disposers.splice(0)) {
        try {
          dispose();
        } catch {
          // 卸载异常绝不影响整页。
        }
      }
      client.close();
      statusBar?.cleanup();
      // 先销毁查看器，再销毁控制台：查看器的 onClose 恢复链路
      // 绝不能在一个已经被销毁的控制台上重开弹窗。
      restoreConsoleTabOnInspectorClose = null;
      promptInspector?.destroy();
      turnErrorAlertModal?.dispose();
      consoleModal?.dispose();
      // 「扩展程序」面板：清掉卸载防误触定时器并移除自建节点，不留任何残留。
      extensionMenu?.destroy();
    },
    reportHumanIntent,
    freshSession,
    ensureMounted: () => {
      statusBar?.ensureMounted?.();
      // 宿主（#extensions_settings）后到时补挂一次；已挂载时零 DOM 写操作。
      extensionMenu?.ensureMounted?.();
    },
    switchToSafeMode: async (): Promise<boolean> => {
      const res = await client.setEngineMode('safe');
      return res.ok === true;
    },
    getBindingState: () => bindingState,
    consoleModal,
    turnErrorAlertModal,
    promptInspector,
    extensionMenu,
  };
}
