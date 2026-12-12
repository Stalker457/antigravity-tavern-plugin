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
  OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE,
  OFFICIAL_QUOTA_NOT_SIGNED_IN,
  ACP_QUOTA_NOT_ELIGIBLE_TEXT,
  ACP_QUOTA_NOT_SIGNED_IN_TEXT,
  readTailSwipeState,
  resolveAuthStatusAuthenticated,
  normalizeAcpCacheFreshness,
  normalizeAcpKeepAliveConfig,
  normalizeAcpSessionPolicy,
  normalizeAcpSessionRefreshHint,
  type AcpCacheFreshnessInfo,
  type AcpCacheTtlSource,
  type AcpContextBreakdown,
  type AcpContextUsage,
  type AcpKeepAliveConfig,
  type AcpSessionPolicy,
  type AcpSessionRefreshHint,
  type AcpUsageDashboardResponse,
  type AcpUsageOverview,
  type AgyModelOption,
  type AgyModelsResponse,
  type HumanIntentRequest,
  type OfficialQuotaPool,
  type AcpPromptLayersApiPayload,
  type OfficialQuotaSnapshot,
} from './bridge-client.js';
import {
  getEnabledToolPrompts,
  type PromptLayersScope,
  type ToolPromptItem,
} from '../shared/prompt-layers.js';
import {
  ACP_CACHE_BADGE_ID,
  ACP_MODE_BADGE_ID,
  ACP_MODE_BADGE_TEXT,
  ACP_MODE_BADGE_TOOLTIP,
  ACP_MODE_NOTICE_TEXT,
  computeAcpCacheHit,
  type AcpCacheHitView,
  type AcpUsageLike,
} from './ui-lock.js';
import {
  createPromptInspectorModal,
  type PromptInspectorHandle,
} from './prompt-inspector-modal.js';
import {
  ACP_CONTEXT_BADGE_ID,
  CONSOLE_TOGGLE_BUTTON_ID,
  CONSOLE_TOGGLE_BUTTON_TEXT,
  CONSOLE_TOGGLE_BUTTON_TOOLTIP,
  createConsoleModal,
  formatCompactTokenCount,
  formatContextBadge,
  formatPercent,
  formatQuotaResetText,
  type ConsoleModalClient,
  type ConsoleModalHandle,
  type ConsoleTab,
} from './console-modal.js';
import {
  activateBridgeConnectionProfile,
  applyBridgeSettings,
  ensureApiConnected,
  ensureBridgeConnectionProfile,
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
  trimPresetSnapshotForTrace,
} from './preset-snapshot.js';

/* ------------------------------------------------------------------ *
 * 文案常量（全部零方向词、零模态弹窗）
 * ------------------------------------------------------------------ */

/** 独立 ACP 状态栏根节点 ID（与安全模式面板 ID 完全区分）。 */
export const ACP_STATUS_BAR_ID = 'agy-tavern-status-bar';
/** 状态栏官方剩余额度双环胶囊 ID。 */
export const ACP_QUOTA_BADGE_ID = 'agy-acp-quota-badge';
/** 状态栏悬浮详情卡片（上下文窗口 / Token 用量）浮动门户 ID。 */
export const ACP_POPOVER_PORTAL_ID = 'agy-acp-popover-portal';
/** 收起后挂进快捷回复按钮栏的紧凑恢复胶囊 ID。 */
export const ACP_COLLAPSE_TRIGGER_ID = 'agy-acp-collapse-trigger';
/** 无快捷回复栏时的轻量居中回退行 ID。 */
export const ACP_FALLBACK_BAR_ID = 'agy-acp-fallback-bar';
/**
 * ACP 会话信息 ID。
 *
 * 会话 ID 详情已收进「用量与控制台」弹窗的控制中心 Tab：外部极简状态栏
 * 只保留 5 项核心元素，因此这里只保留常量供既有外部引用继续解析。
 */
export const ACP_SESSION_INFO_ID = 'agy-bound-conversation-info';
/** 模型下拉框 ID（与安全模式同名同契约，便于共用样式与用户肌肉记忆）。 */
export const ACP_MODEL_SELECT_ID = 'agy-model-select';
/**
 * 模式胶囊的状态文案（就绪 / 生成中 / 已连接 / 断线）。
 *
 * `disconnected` / `reconnecting` 是 **SSE 通道自身** 的连通态，与上游
 * `acpConnected`（ACP 子进程是否连上）严格分开：通道断了却继续显示绿灯
 * 「ACP 已连接」会让人类在手机切后台、路由器抖动、服务重启时完全摸不着头脑。
 */
export const ACP_STATUS_TEXT = {
  ready: 'ACP 就绪',
  generating: 'ACP 生成中',
  connected: 'ACP 已连接',
  reconnecting: 'ACP 正在重连',
  disconnected: 'ACP 连接已断开',
} as const;
/**
 * 模型下拉框加载占位文案。
 *
 * ACP 模式恒有具体的真实模型 ID，不存在「跟随默认模型」这一档：列表就绪前只
 * 显示这个禁用的加载占位，绝不合成空值哨兵选项误导用户。
 */
export const ACP_MODEL_LOADING_LABEL = '加载模型中…';
/**
 * 模型列表因未登录 / 云端暂不可用时的占位文案。
 *
 * 红线：下拉框绝不允许永远卡在「加载模型中…」，必须落到可读的不可用态。
 */
export const ACP_MODEL_UNAVAILABLE_LABEL = '模型暂不可用（请先登录）';
/** 已保存模型当前不可用时的选项文案后缀。 */
export const ACP_MODEL_UNAVAILABLE_SUFFIX = '（暂不可用）';
/** 模型列表不可用且服务端未给出可读原因时的兜底 tooltip。 */
export const ACP_MODEL_UNAVAILABLE_TOOLTIP =
  '未登录或模型列表暂不可用，请打开控制台完成登录';
/**
 * 旧「跟随默认模型」哨兵文案（仅为既有外部引用保留导出）。
 *
 * ACP 前端**不再渲染**该选项：`agy acp` 永远运行一个具体模型 ID，合成空值
 * 选项会让下拉框在下一轮跳到别的档位。
 */
export const ACP_MODEL_DEFAULT_LABEL = '默认模型';
/** 模型下拉框 tooltip。 */
export const ACP_MODEL_SELECT_TOOLTIP = '切换当前 ACP 会话使用的模型（立即生效并同步全端）';
/** 上下文悬停卡片末尾「查看提示词 ›」入口文案。 */
export const ACP_PROMPT_INSPECTOR_LINK_TEXT = '查看提示词 ›';
/** 「查看提示词 ›」入口 tooltip。 */
export const ACP_PROMPT_INSPECTOR_LINK_TOOLTIP = '查看本轮发往 ACP 的完整提示词原文';
/** 说明按钮文案（点击原位展开合规与风险说明）。 */
export const ACP_NOTICE_BUTTON_TEXT = '说明';
/** 切回安全模式按钮文案。 */
export const ACP_SWITCH_SAFE_BUTTON_TEXT = '切换安全模式';
/** 换新会话按钮文案。 */
export const ACP_FRESH_SESSION_BUTTON_TEXT = '✨ 换新会话';
/**
 * AI 正在生成回复时点击「✨ 换新会话」的拦截提示。
 *
 * 换新会直接丢弃正在跑的会话，因此生成期间必须拦住并说清楚原因。
 */
export const ACP_FRESH_SESSION_BUSY_TEXT =
  '正在生成回复，请先停止或等待回复完成后再换新会话';
/**
 * 贴签链路异常时的一次性轻提示。
 *
 * 本地待签状态已回滚，下一次发往 ACP 的请求仍会重新尝试签发，因此文案只做
 * 低调告知，绝不渲染任何错误码或载荷细节。
 */
export const ACP_TURN_TICKET_RETRY_TEXT = '本轮意图登记异常，已自动重试，请重新发送一次';
/** 换新会话的第二击确认文案（原位 2 次点击，零模态弹窗）。 */
export const ACP_FRESH_SESSION_ARMED_TEXT = '确认换新？';
/** 换新会话请求进行中的禁用态文案（防重入，点击一律不再发请求）。 */
export const ACP_FRESH_SESSION_PENDING_TEXT = '换新中…';
/** 换新会话成功后的短暂确认文案（约 2 秒后自动恢复默认文案）。 */
export const ACP_FRESH_SESSION_DONE_TEXT = '✓ 已换新';
/** 换新会话成功后的轻提示文案。 */
export const ACP_FRESH_SESSION_SUCCESS_TEXT =
  '已换新会话，下一轮将从全新上下文开始';
/** 换新会话成功确认态的展示时长（毫秒），到期自动恢复默认文案。 */
export const ACP_FRESH_SESSION_DONE_FLASH_MS = 2_000;
/** 换新会话二次点击确认窗口（毫秒）。 */
export const ACP_FRESH_SESSION_CONFIRM_WINDOW_MS = 5_000;
/* ------------------------------------------------------------------ *
 * Batch 2：会话保鲜提醒 / 无状态徽章 / 方案 C 缓存热度指示灯
 *（全部零 setInterval、零后台请求、零方位词）
 * ------------------------------------------------------------------ */

/** 「✨ 换新会话」按钮上温和提示圆点的触发标记。 */
export const ACP_REFRESH_HINT_FLAG = 'refreshHint';
/** 换新按钮已带提醒时的 tooltip 后缀。 */
export const ACP_FRESH_SESSION_HINT_SUFFIX = '（点击两次确认换新会话）';

/** 状态栏「无状态」警示徽章的类名。 */
export const ACP_STATELESS_BADGE_CLASS = 'agy-acp-stateless-badge';
/** 状态栏「无状态」警示徽章文案。 */
export const ACP_STATELESS_BADGE_TEXT = '无状态';
/** 状态栏「无状态」警示徽章 tooltip（零方位词）。 */
export const ACP_STATELESS_BADGE_TOOLTIP =
  '当前为每轮无状态实验模式，不走前缀缓存、耗额较高；可在控制中心切回常规增量';

/** 状态栏「无状态」警示徽章节点 ID。 */
export const ACP_STATELESS_BADGE_ID = 'agy-acp-stateless-badge';
/** 方案 C 缓存热度指示灯节点 ID。 */
export const ACP_FRESHNESS_PILL_ID = 'agy-acp-freshness-pill';
/** 方案 C 缓存热度指示灯的类名。 */
export const ACP_FRESHNESS_PILL_CLASS = 'agy-acp-freshness-pill';
/** 缓存热度指示灯本地文本刷新间隔（毫秒，单次 setTimeout 递归自调度）。 */
export const ACP_FRESHNESS_TICK_MS = 60_000;

/** 缓存热度分档。 */
export type CacheFreshnessHeat = 'hidden' | 'neutral' | 'fresh' | 'aging' | 'cold';

/** 缓存热度指示灯的渲染视图。 */
export interface CacheFreshnessView {
  visible: boolean;
  text: string;
  title: string;
  heat: CacheFreshnessHeat;
}

/** 缓存 TTL 来源的中文说明（measured / reference / unknown）。 */
export function describeCacheTtlSource(
  source: AcpCacheTtlSource | null | undefined,
): string {
  if (source === 'measured') return '本机实测';
  if (source === 'reference') return '模型参考';
  return '暂缺样本';
}

/** 把秒级间隔格式化为紧凑文本（不到 1 分钟 / Xm / XhYm）。 */
export function formatCacheElapsedText(elapsedSec: number): string {
  const safe = Number.isFinite(elapsedSec) && elapsedSec > 0 ? Math.floor(elapsedSec) : 0;
  if (safe < 60) return '<1m';
  if (safe < 3600) return Math.floor(safe / 60) + 'm';
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  return minutes > 0 ? hours + 'h' + minutes + 'm' : hours + 'h';
}

/**
 * 格式化「距上轮间隔 / 缓存热度指示灯」的完整渲染视图（纯函数，零副作用）。
 *
 * 红线：只做客观计时与温和热度分档，**绝不**触发任何计时器、网络请求或写盘；
 * 计时器由调用方（bootAcpMode）用单次 setTimeout 递归自调度负责。
 *
 * @param info 服务端下发的缓存保鲜估算（null / 非法值时整体隐藏）。
 * @param nowMs 当前毫秒时间戳（可注入，便于单测精确控制）。
 */
export function formatCacheFreshnessIndicator(
  info: AcpCacheFreshnessInfo | null | undefined,
  nowMs?: number,
): CacheFreshnessView {
  const hidden: CacheFreshnessView = { visible: false, text: '', title: '', heat: 'hidden' };
  if (!info || typeof info !== 'object') return hidden;
  const lastTurnAt = Number(info.lastTurnAt);
  if (!Number.isFinite(lastTurnAt) || lastTurnAt <= 0) return hidden;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const elapsedSec = Math.max(0, Math.floor((now - lastTurnAt) / 1000));
  const text = '距上轮 ' + formatCacheElapsedText(elapsedSec);
  const elapsedLabel = formatCacheElapsedText(elapsedSec);

  const rawTtl = Number(info.estimatedTtlSec);
  const ttlSec =
    info.estimatedTtlSec === null || !Number.isFinite(rawTtl) || rawTtl <= 0
      ? null
      : rawTtl;
  if (ttlSec === null || info.ttlSource === 'unknown') {
    return {
      visible: true,
      text,
      title:
        '距离上一轮已过 ' +
        elapsedLabel +
        '（当前模型暂缺缓存有效期样本，仅作客观计时）',
      heat: 'neutral',
    };
  }

  const sourceLabel = describeCacheTtlSource(info.ttlSource);
  const ttlMinutes = Math.max(1, Math.round(ttlSec / 60));
  if (elapsedSec < ttlSec * 0.8) {
    return {
      visible: true,
      text,
      title:
        '距离上一轮已过 ' +
        elapsedLabel +
        '（' +
        sourceLabel +
        '缓存有效期约 ' +
        ttlMinutes +
        ' 分钟），当前仍在前缀缓存有效期内',
      heat: 'fresh',
    };
  }
  if (elapsedSec < ttlSec) {
    return {
      visible: true,
      text,
      title:
        '距离上一轮已过 ' +
        elapsedLabel +
        '（' +
        sourceLabel +
        '缓存有效期约 ' +
        ttlMinutes +
        ' 分钟），已接近缓存有效期边界，下一轮可能开始掉缓存',
      heat: 'aging',
    };
  }
  return {
    visible: true,
    text,
    title:
      '距离上一轮已过 ' +
      elapsedLabel +
      '（' +
      sourceLabel +
      '缓存有效期约 ' +
      ttlMinutes +
      ' 分钟），下轮可能已掉缓存；若上下文偏高，可顺手点「✨ 换新会话」。',
    heat: 'cold',
  };
}

/** 未建会话时的会话信息占位文案。 */
export const ACP_SESSION_EMPTY_TEXT = '未建会话（首轮自动创建）';
/** 折叠 / 展开状态栏按钮文案。 */
export const ACP_COLLAPSE_TEXT = '收起';
export const ACP_EXPAND_TEXT = '展开';
/** 折叠 / 展开状态栏按钮 tooltip（收起态与展开态各一份）。 */
export const ACP_COLLAPSE_TOOLTIP = '收起状态栏详情（只保留一行精简状态，点击可随时恢复）';
export const ACP_EXPAND_TOOLTIP = '展开状态栏详情（恢复模型与会话信息）';
/** 模式已被环境变量锁定时的 tooltip（不出现任何方向词）。 */
export const ACP_SWITCH_SAFE_LOCKED_TOOLTIP =
  '当前模式已由环境变量锁定，暂不支持在界面切换';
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
/** 暂停 / 开启 / 卸载时隐藏桥接节点的统一类名（样式见 style.css）。 */
export const ACP_PAUSED_HIDDEN_CLASS = 'agy-bridge-paused-hidden';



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
  if (typeof rawUrl !== 'string') return false;
  return /\/api\/plugins\/agy-tavern-bridge\/v1\/?$/i.test(rawUrl.trim());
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
  if (!target) return false;
  // 目标地址本身也必须指向本插件：绝不把任何第三方端点写进 ST 的 custom_url。
  if (!isAcpBridgeCustomUrl(target)) return false;
  if (!isAcpBridgeCustomUrl(rawUrl)) return false;
  const current = normalizeBridgeV1Url(rawUrl);
  if (!current) return false;
  return current !== target;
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
export function isAllowedMainChatSettingsPayload(generateData: unknown): boolean {
  if (!generateData || typeof generateData !== 'object' || Array.isArray(generateData)) {
    return false;
  }
  const data = generateData as Record<string, unknown>;
  if (data.chat_completion_source !== 'custom') return false;
  if (!isAcpBridgeCustomUrl(data.custom_url)) return false;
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

/** 会话信息行文案（纯函数，便于单测直调）。 */
export function formatAcpSessionInfo(sessionId: unknown): string {
  const raw = String(sessionId ?? '').trim();
  if (!raw) return ACP_SESSION_EMPTY_TEXT;
  const short = raw.length > 8 ? raw.slice(0, 8) : raw;
  return 'ACP 会话: #' + short;
}

/**
 * 缓存命中率视图（无数据 / 分母为 0 时返回 null 表示隐藏）。
 *
 * 外部极简状态栏已不再渲染缓存胶囊：命中率收进「用量与控制台」弹窗。
 * 该纯函数与 ACP_CACHE_BADGE_ID 常量继续导出，只为不破坏既有外部引用。
 */
export function formatAcpCacheBadge(
  usage?: AcpUsageLike | null,
): AcpCacheHitView | null {
  return computeAcpCacheHit(usage);
}

/** 兼容再导出：缓存胶囊节点 ID（弹窗接管后外部状态栏不再使用）。 */
export { ACP_CACHE_BADGE_ID };

/**
 * ACP 状态胶囊文案（按 SSE 通道态 / 上游连接态 / 生成态取值）。
 *
 * 判定优先级（从高到低）：
 * 1. `sseOpen === false` 且曾建立过连接 → 「正在重连」（通道掉了，浏览器会自动重连）；
 * 2. `sseOpen === false` 且从未连上 → 「连接已断开」；
 * 3. 生成中 → 「ACP 生成中」；
 * 4. 上游已连接 → 「ACP 已连接」；
 * 5. 其余 → 「ACP 就绪」。
 *
 * 兼容旧调用：不传 `sseOpen` / `sawConnection` 时行为与历史版本逐字一致。
 */
export function formatAcpStatusText(
  state: {
    connected?: boolean;
    generating?: boolean;
    /** `null` / 缺省 = 通道态未知（刚发起连接）；只有明确 false 才降级。 */
    sseOpen?: boolean | null;
    sawConnection?: boolean;
  } = {},
): string {
  // SSE 通道态的优先级最高：通道断了绝不能再显示绿灯「ACP 已连接」。
  if (state.sseOpen === false) {
    return state.sawConnection === true
      ? ACP_STATUS_TEXT.reconnecting
      : ACP_STATUS_TEXT.disconnected;
  }
  if (state.generating === true) return ACP_STATUS_TEXT.generating;
  if (state.connected === true) return ACP_STATUS_TEXT.connected;
  return ACP_STATUS_TEXT.ready;
}

/**
 * 把服务端下发的模型选择同步到下拉框（纯函数，便于单测直调）。
 *
 * 多端同步场景下另一端的模型切换会经 SSE 下发 `selectedModel`：这里只在对应
 * option 已经存在时切换。模型列表尚未加载完成时绝不把下拉框打到空值上，
 * 也绝不在用户正下拉选择时打断交互。
 */
export function applySelectedModel(
  select: HTMLSelectElement | null | undefined,
  selected: unknown,
): boolean {
  if (!select) return false;
  const wanted = String(selected ?? '').trim();
  // 空串一律拒绝：ACP 模块恒有具体模型 ID，绝不把真实选择打回空值 / 占位。
  if (!wanted) return false;
  if (select.value === wanted) return false;
  const options: ArrayLike<{ value: string }> = select.options;
  const found =
    options && typeof options.length === 'number'
      ? Array.from(options).some((option) => option.value === wanted)
      : false;
  if (!found) return false;
  select.value = wanted;
  return true;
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

/** bootAcpMode 的返回句柄（便于单测断言与手动清理）。 */
export interface AcpBootstrapHandle {
  /** 独立 ACP 状态栏根节点（挂载失败时为 null）。 */
  bar: HTMLElement | null;
  /** 当前接入引擎模式（恒为 acp）。 */
  engineMode: 'acp';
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
 * 极简 DOM 构建助手
 * ------------------------------------------------------------------ */

/**
 * 安全写入属性。
 *
 * 极简 Fake DOM 可能不实现 `setAttribute`：这里做容错包装，
 * 绝不让一个装饰性属性写入失败拖垮整条状态切换链路。
 */
function safeSetAttribute(
  element: { setAttribute?: (name: string, value: string) => void } | null | undefined,
  name: string,
  value: string,
): void {
  try {
    element?.setAttribute?.(name, value);
  } catch {
    // 属性写入失败绝不影响主链路。
  }
}

/** 安全移除属性（同样容忍极简 Fake DOM 缺失该方法）。 */
function safeRemoveAttribute(
  element: { removeAttribute?: (name: string) => void } | null | undefined,
  name: string,
): void {
  try {
    element?.removeAttribute?.(name);
  } catch {
    // 属性移除失败绝不影响主链路。
  }
}

function createNode<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * 构建纯原生 SVG 环形进度圈（零第三方依赖）。
 *
 * - `loading=true`：显示持续旋转的动态加载弧，让用户一眼感知正在后台获取数据；
 * - `percent=null`：显示暗灰底环（无数据占位）；
 * - 其余按百分比绘制从 12 点钟方向顺时针展开的进度弧。
 */
export function buildProgressRingSvg(
  percent: number | null,
  tone: 'blue' | 'green' | 'orange' | 'red' | 'muted',
  loading = false,
): string {
  const cls = 'agy-ring-svg agy-ring-tone-' + tone + (loading ? ' is-loading' : '');
  const track =
    '<circle class="agy-ring-track" cx="9" cy="9" r="6.5" fill="none" stroke-width="2.4" />';
  if (loading) {
    return (
      '<svg class="' +
      cls +
      '" viewBox="0 0 18 18" width="14" height="14" aria-hidden="true">' +
      track +
      '<circle class="agy-ring-arc agy-ring-spin" cx="9" cy="9" r="6.5" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="14 27" />' +
      '</svg>'
    );
  }
  if (percent === null || !Number.isFinite(percent)) {
    return (
      '<svg class="' +
      cls +
      '" viewBox="0 0 18 18" width="14" height="14" aria-hidden="true">' +
      track +
      '</svg>'
    );
  }
  const clamped = Math.min(100, Math.max(0, Number(percent)));
  const filled = Math.round(((clamped / 100) * RING_CIRCUMFERENCE) * 100) / 100;
  const rest = Math.max(0, Math.round((RING_CIRCUMFERENCE - filled) * 100) / 100);
  return (
    '<svg class="' +
    cls +
    '" viewBox="0 0 18 18" width="14" height="14" aria-hidden="true">' +
    track +
    '<circle class="agy-ring-arc" cx="9" cy="9" r="6.5" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="' +
    filled +
    ' ' +
    rest +
    '" transform="rotate(-90 9 9)" />' +
    '</svg>'
  );
}

/** 剩余额度色调（越少越警惕：>=70 绿，30~69 橙，<30 红）。 */
function quotaRemainingTone(percent: number | null): 'green' | 'orange' | 'red' | 'muted' {
  if (percent === null || !Number.isFinite(percent)) return 'muted';
  if (percent >= 70) return 'green';
  if (percent >= 30) return 'orange';
  return 'red';
}

/** 从池名称生成超短前缀（Gemini -> G，Claude/GPT -> C，其余取首字母）。 */
function poolShortPrefix(poolName: string): string {
  const lower = poolName.toLowerCase();
  if (lower.includes('gemini')) return 'G';
  if (lower.includes('claude') || lower.includes('gpt')) return 'C';
  const match = /[A-Za-z0-9]/.exec(poolName);
  return match ? match[0].toUpperCase() : '';
}

/** 根据当前选中的模型挑选最贴合的额度池，未命中时回落首个池子。 */
function pickQuotaPool(
  pools: ReadonlyArray<OfficialQuotaPool>,
  selectedModelId: string,
): OfficialQuotaPool | null {
  if (!Array.isArray(pools) || pools.length === 0) return null;
  const lower = String(selectedModelId ?? '').toLowerCase();
  if (/claude|sonnet|opus|haiku|gpt|o1|o3|o4/.test(lower)) {
    const claudePool = pools.find((p) => /claude|gpt/i.test(p.pool));
    if (claudePool) return claudePool;
  }
  const geminiPool = pools.find((p) => /gemini/i.test(p.pool));
  return geminiPool ?? pools[0] ?? null;
}

/** 状态栏官方额度双环胶囊的格式化视图（纯函数，便于单测）。 */
export interface StatusBarQuotaView {
  fiveHourPercent: number | null;
  weeklyPercent: number | null;
  fiveHourLabel: string;
  weeklyLabel: string;
  fiveHourTone: 'green' | 'orange' | 'red' | 'muted';
  weeklyTone: 'green' | 'orange' | 'red' | 'muted';
  loading: boolean;
  /** 额度胶囊 tooltip 首行文案：`当前账号：<真实邮箱>`。 */
  accountLabelText: string;
  tooltip: string;
}

/** 额度胶囊 tooltip 首行的「当前账号」前缀（与控制台额度卡片同源）。 */
export const ACP_QUOTA_ACCOUNT_PREFIX = '当前账号：';
/** 确认未登录时的精简占位文案。 */
export const ACP_QUOTA_ACCOUNT_UNNAMED_TEXT = '未登录';
/**
 * 已确认登录但本次没读到邮箱时的占位文案（#8）。
 *
 * 与 console-modal.ts 的 CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT 逐字一致：
 * 状态栏额度胶囊 tooltip 首行与控制中心当前账号行必须完全一致。
 */
export const ACP_QUOTA_ACCOUNT_SIGNED_IN_UNNAMED_TEXT = '已登录（未读到邮箱）';

/**
 * 账号展示文案（#8 三态，纯函数；两处展示共用同一份判定）。
 *
 * 1. 有真实邮箱 → 展示邮箱；
 * 2. 无邮箱但已确认登录 → 「已登录（未读到邮箱）」；
 * 3. 其余（真正未登录）→ 「未登录」。
 */
export function resolveAccountDisplayText(
  accountLabel: unknown,
  authenticated: boolean = false,
): string {
  const label = String(accountLabel ?? '').trim();
  if (label) return label;
  return authenticated
    ? ACP_QUOTA_ACCOUNT_SIGNED_IN_UNNAMED_TEXT
    : ACP_QUOTA_ACCOUNT_UNNAMED_TEXT;
}
/**
 * 额度刷新冷却期内重复点击额度胶囊时的短时 Toast 文案。
 *
 * 与控制台「刷新额度」/ 账号 ↻ 的冷却短提示严格同源，绝不含剩余秒数拼接。
 */
export const ACP_QUOTA_COOLDOWN_HINT_TEXT = '30秒后可再次查询';
/** 本地冷却兜底窗口（秒）：服务端未下发剩余秒数时按此起步，绝不连点轰炸后端。 */
export const ACP_QUOTA_COOLDOWN_FALLBACK_SEC = 30;

/**
 * 格式化状态栏官方额度双环胶囊（如 `G5h 93% | G周 49%`）。
 *
 * tooltip 首行恒为 `当前账号：<展示名>`（#8 三态）：
 * 真实邮箱 → 「已登录（未读到邮箱）」→ 「未登录」；绝不留空行。
 */
export function formatStatusBarQuota(
  quota: OfficialQuotaSnapshot | null | undefined,
  selectedModelId = '',
  loading = false,
  nowMs: number = Date.now(),
  accountLabel = '',
  authenticated = false,
): StatusBarQuotaView {
  const pools = quota?.pools ?? [];
  const activePool = pickQuotaPool(pools, selectedModelId);
  const prefix = activePool ? poolShortPrefix(activePool.pool) : '';
  const fiveHourPct = activePool?.fiveHour ? Math.round(activePool.fiveHour.remainingPercent) : null;
  const weeklyPct = activePool?.weekly ? Math.round(activePool.weekly.remainingPercent) : null;

  const accountLabelText =
    ACP_QUOTA_ACCOUNT_PREFIX + resolveAccountDisplayText(accountLabel, authenticated);

  const lines: string[] = [accountLabelText];
  if (loading) {
    lines.push('正在获取官方剩余额度…');
  }
  if (pools.length > 0) {
    for (const pool of pools) {
      const p5 = pool.fiveHour
        ? `${Math.round(pool.fiveHour.remainingPercent)}% (${formatQuotaResetText(pool.fiveHour, nowMs)})`
        : '--';
      const pw = pool.weekly
        ? `${Math.round(pool.weekly.remainingPercent)}% (${formatQuotaResetText(pool.weekly, nowMs)})`
        : '--';
      lines.push(`${pool.pool}：5小时 ${p5} · 每周 ${pw}`);
    }
    if (quota?.fetchedAt) {
      const d = new Date(quota.fetchedAt);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      lines.push(`上次获取 ${hh}:${mm} · 点击重新获取`);
    } else {
      lines.push('点击刷新官方剩余额度');
    }
  } else if (!loading) {
    lines.push('点击获取官方剩余额度');
  }

  return {
    fiveHourPercent: fiveHourPct,
    weeklyPercent: weeklyPct,
    fiveHourLabel:
      fiveHourPct !== null ? `${prefix}5h ${fiveHourPct}%` : `${prefix || ''}5h --`,
    weeklyLabel:
      weeklyPct !== null ? `${prefix}周 ${weeklyPct}%` : `${prefix || ''}周 --`,
    fiveHourTone: quotaRemainingTone(fiveHourPct),
    weeklyTone: quotaRemainingTone(weeklyPct),
    loading,
    accountLabelText,
    tooltip: lines.join('\n'),
  };
}

/**
 * 判断节点是否仍连接在文档中。
 *
 * 真实 DOM 直接读原生 `isConnected`；FakeDOM / 受限桩环境没有该属性时，
 * 沿 `parentElement` 一路上溯到 `doc.body` 兜底判定（绝不做任何 DOM 写操作）。
 */
function isNodeConnected(doc: Document, node: Element | null | undefined): boolean {
  if (!node) return false;
  const native = (node as unknown as { isConnected?: unknown }).isConnected;
  if (typeof native === 'boolean') return native;
  let current: Element | null = node;
  for (let guard = 0; current && guard < 10_000; guard += 1) {
    if (current === doc.body) return true;
    current = current.parentElement;
  }
  return false;
}

/**
 * 元素是否被显式隐藏。
 *
 * 只看零布局成本的显式标记：`hidden` 属性、`agy-hidden` 类、行内
 * `display:none` / `visibility:hidden`。任何属性缺失都按「未隐藏」处理。
 */
function isElementMarkedHidden(element: Element | null | undefined): boolean {
  if (!element) return true;
  const probe = element as unknown as {
    hidden?: unknown;
    classList?: { contains?: (name: string) => boolean } | null;
    style?: { display?: string; visibility?: string } | null;
  };
  if (probe.hidden === true) return true;
  try {
    if (probe.classList?.contains?.('agy-hidden') === true) return true;
  } catch {
    // 受限环境 classList 不可用：忽略，继续看行内样式。
  }
  if (probe.style?.display === 'none') return true;
  if (probe.style?.visibility === 'hidden') return true;
  return false;
}

/**
 * 读取元素计算样式。
 *
 * 依次尝试 `ownerDocument.defaultView` → `window` → 全局 `getComputedStyle`；
 * FakeDOM / 无布局环境一律优雅降级返回 null（绝不抛错）。
 */
function readComputedStyleOf(element: Element): CSSStyleDeclaration | null {
  const call = (owner: unknown): CSSStyleDeclaration | null => {
    const getter = (owner as { getComputedStyle?: (el: Element) => CSSStyleDeclaration } | null)
      ?.getComputedStyle;
    if (typeof getter !== 'function') return null;
    return getter.call(owner, element);
  };
  try {
    const view = (element.ownerDocument as unknown as { defaultView?: unknown } | null)
      ?.defaultView;
    const fromView = call(view);
    if (fromView) return fromView;
  } catch {
    // 忽略：继续尝试窗口 / 全局实现。
  }
  try {
    const fromWindow = call((globalThis as unknown as { window?: unknown }).window);
    if (fromWindow) return fromWindow;
  } catch {
    // 忽略：继续尝试全局实现。
  }
  try {
    return call(globalThis);
  } catch {
    // 无布局环境：按「可见」处理。
    return null;
  }
}

/** 计算样式判定显隐（无 `getComputedStyle` 环境一律按「可见」处理）。 */
function isComputedHidden(element: Element): boolean {
  const style = readComputedStyleOf(element);
  if (!style) return false;
  const display = String(style.display ?? '');
  const visibility = String(style.visibility ?? '');
  return display === 'none' || visibility === 'hidden';
}

/**
 * 定位酒馆输入区可见的快捷回复按钮栏（与 HELP / New Chat 同行）。
 *
 * SillyTavern 的 `ButtonUi.refresh()` 会整块销毁重建 `#qr--bar`，其内部可能同时
 * 存在隐藏的空壳与真正承载按钮的 `.qr--buttons`：这里逐个筛选，跳过被显式隐藏
 * 的容器，只返回第一个真正可见的 `.qr--buttons`；无可见容器时返回 null，
 * 由调用方回退到 `#agy-acp-fallback-bar`。
 */
function findVisibleQrButtons(doc: Document): HTMLElement | null {
  const qrBar = doc.getElementById('qr--bar');
  if (!qrBar) return null;
  // 快捷回复栏整体不可见时，其下任何子容器同样不可见：直接按「无可见栏」处理。
  if (isElementMarkedHidden(qrBar) || isComputedHidden(qrBar)) return null;
  const candidates = Array.from(qrBar.querySelectorAll('.qr--buttons'));
  for (const candidate of candidates) {
    if (isElementMarkedHidden(candidate) || isComputedHidden(candidate)) continue;
    return candidate as HTMLElement;
  }
  return null;
}

/** 向上寻找 `node` 在 `host` 下的直接子容器（用于回退行精确定位）。 */
function topLevelChildWithin(host: HTMLElement, node: HTMLElement | null): HTMLElement | null {
  let current = node;
  while (current && current.parentElement && current.parentElement !== host) {
    current = current.parentElement;
  }
  return current && current.parentElement === host ? current : null;
}

/** 把收起后的紧凑恢复胶囊挂载到快捷回复栏（无快捷回复栏时回退到发送表单轻量行）。 */
function ensureAcpTriggerMounted(doc: Document, trigger: HTMLButtonElement): void {
  const buttons = findVisibleQrButtons(doc);
  if (buttons) {
    if (trigger.parentElement !== buttons) buttons.append(trigger);
    const fallback = doc.getElementById(ACP_FALLBACK_BAR_ID);
    if (fallback && !fallback.querySelector('#' + ACP_COLLAPSE_TRIGGER_ID)) {
      fallback.remove();
    }
    return;
  }
  let fallback = doc.getElementById(ACP_FALLBACK_BAR_ID);
  if (!fallback) {
    fallback = createNode(doc, 'div', 'agy-fallback-bar agy-acp-fallback-bar');
    fallback.id = ACP_FALLBACK_BAR_ID;
  }
  const sendForm = doc.getElementById('send_form');
  const nonQrItems = doc.getElementById('nonQRFormItems');
  if (sendForm) {
    const anchor = topLevelChildWithin(sendForm, nonQrItems);
    if (anchor) {
      if (fallback.parentElement !== sendForm || fallback.nextSibling !== anchor) {
        sendForm.insertBefore(fallback, anchor);
      }
    } else if (fallback.parentElement !== sendForm) {
      sendForm.append(fallback);
    }
  } else if (fallback.parentElement !== doc.body) {
    doc.body.append(fallback);
  }
  if (trigger.parentElement !== fallback) fallback.append(trigger);
}

/**
 * mountAcpStatusBar 的返回句柄。
 */
export interface AcpStatusBarHandle {
  root: HTMLElement;
  badge: HTMLElement;
  /** 上下文百分比胶囊（ID：agy-acp-context-badge，内含纯原生 SVG 环形进度圈，悬停弹出上下文窗口卡片）。 */
  contextBadge: HTMLElement;
  /** 缓存命中率胶囊（ID：agy-acp-cache-badge，内含纯原生 SVG 环形进度圈，悬停弹出 Token 用量卡片）。 */
  cacheBadge: HTMLElement;
  /** 官方剩余额度双环胶囊（ID：agy-acp-quota-badge，点击按需获取，绝不自动轮询）。 */
  quotaBadge: HTMLElement;
  /** 模型下拉菜单。 */
  modelSelect: HTMLSelectElement;
  /** ✨ 换新会话按钮。 */
  freshSessionButton: HTMLElement;
  /** 「无状态」警示徽章（默认隐藏，仅 stateless 策略下显示）。 */
  statelessBadge: HTMLElement;
  /** 方案 C 缓存热度指示灯（默认隐藏，零 setInterval）。 */
  freshnessPill: HTMLElement;
  /** 「控制台」开关按钮。 */
  consoleToggleButton: HTMLElement;
  /** 折叠按钮。 */
  collapseButton: HTMLElement;
  /** 收起后挂进快捷回复栏的紧凑恢复胶囊。 */
  collapseTrigger: HTMLButtonElement;
  /** 悬浮详情卡片门户节点（悬停上下文 / 缓存胶囊时弹出）。 */
  popoverPortal: HTMLElement;
  setStatusText: (text: string) => void;
  /** 刷新上下文百分比胶囊与上下文窗口悬浮卡片数据。 */
  setContextUsage: (
    usage?: AcpContextUsage | null,
    breakdown?: AcpContextBreakdown | null,
  ) => void;
  /** 刷新缓存命中率胶囊与 Token 用量悬浮卡片数据。 */
  setCacheUsage: (
    overview?: AcpUsageOverview | null,
    lastUsage?: AcpUsageLike | null,
  ) => void;
  /** 刷新状态栏官方剩余额度双环胶囊（支持加载态与多模型池自动匹配）。 */
  setQuotaState: (
    quota: OfficialQuotaSnapshot | null | undefined,
    options?: {
      loading?: boolean;
      selectedModel?: string;
      accountLabel?: string;
      /** #8：已确认登录但未读到邮箱时须展示「已登录（未读到邮箱）」。 */
      authenticated?: boolean;
    },
  ) => void;
  /** 同步额度胶囊 tooltip 首行的当前登录账号展示名（空串按三态回落）。 */
  setAccountLabel: (accountLabel: string, authenticated?: boolean) => void;
  setModelOptions: (
    models: ReadonlyArray<{ id: string; label: string }>,
    selected?: string,
  ) => void;
  /**
   * 模型列表不可用（未登录 / 云端暂不可用）时的显式收口。
   *
   * 红线：必须退出「加载模型中…」加载态，给出可读占位与 tooltip，
   * 绝不让下拉框永远冻结在加载文案上。
   */
  setModelUnavailable: (options?: {
    /** 服务端下发的已保存模型（可能当前不可用）。 */
    selectedModel?: string;
    /** 服务端下发的可读原因（如「请先登录」）。 */
    reason?: string;
  }) => void;
  /**
   * 换新会话按钮四态切换（idle / armed / pending / done）。
   *
   * 只有 pending 会真正设置原生 disabled（请求在路上，双击必须绝对无效）；
   * 其余三态保持可点击，保证人类任何一次点击都能得到可读反馈。
   */
  setFreshSessionState: (state: AcpFreshSessionState) => void;
  /** 兼容入口：true → armed，false → idle。 */
  setFreshSessionArmed: (armed: boolean) => void;
  /**
   * 「✨ 换新会话」智能提醒微高亮。
   *
   * hint 非空时给按钮挂上 `data-refresh-hint="true"`（温和呼吸圆点）并把原因
   * 文案拼进 title；hint 为空时移除标记并恢复四态文案的原始 title。
   */
  setSessionRefreshHint: (hint: AcpSessionRefreshHint | null) => void;
  /** 「无状态」警示徽章显隐（仅 `stateless` 策略下显示，防忘关）。 */
  setSessionPolicy: (policy: AcpSessionPolicy) => void;
  /**
   * 方案 C「距上轮间隔 / 缓存热度指示灯」。
   *
   * 纯渲染：只把服务端下发的客观计时与热度分档画出来，**绝不**发请求，
   * 也**绝不**自己起任何 `setInterval` 轮询。
   */
  setCacheFreshness: (
    info: AcpCacheFreshnessInfo | null | undefined,
    nowMs?: number,
  ) => void;
  /** 按当前时间就地重绘一次热度指示灯文本（可见性恢复 / 本地每分钟自调度）。 */
  repaintCacheFreshness: (nowMs?: number) => void;
  setCollapsed: (collapsed: boolean) => void;
  /**
   * 暂停态显隐（「扩展程序」菜单暂停 / 开启 / 准备卸载时调用）。
   *
   * 只切换 `.agy-bridge-paused-hidden`（`display: none !important`），绝不销毁
   * 任何节点：开启时一次调用即可完整恢复，也不会残留事件监听。
   */
  setPausedHidden: (hidden: boolean) => void;
  /**
   * 自愈检查（O(1)、零轮询、纯读为主）。
   *
   * - 收起态：恢复胶囊必须仍连接在可见 `.qr--buttons`（有可见栏时）或
   *   `#agy-acp-fallback-bar`（无可见栏时），否则立即原位重挂；
   * - 展开态：状态栏根节点必须仍连接在文档中，被第三方脚本移出时立即插回
   *   `#send_form` 之前（无 `#send_form` 时回退到 `doc.body`）。
   *
   * 已正常挂载时完全零 DOM 写操作，可安全地在任意高频回调中调用。
   */
  ensureMounted: () => void;
  /** 彻底清理收起胶囊、悬浮门户与监听（在 bootAcpMode.dispose 中调用）。 */
  cleanup: () => void;
}

/** 「✨ 换新会话」按钮的四态。 */
export type AcpFreshSessionState = 'idle' | 'armed' | 'pending' | 'done';

/** 格式化千分位整数（纯数字，非法值回落 0）。 */
function formatIntegerWithCommas(n: number): string {
  const numeric = Number(n);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0';
  return Math.trunc(numeric).toLocaleString('en-US');
}

/** 缓存命中率环形色调（>= 80 绿，>= 50 蓝，< 50 橙，无数据灰）。 */
function cacheRingTone(percent: number | null): 'green' | 'blue' | 'orange' | 'muted' {
  if (percent === null || !Number.isFinite(percent)) return 'muted';
  if (percent >= 80) return 'green';
  if (percent >= 50) return 'blue';
  return 'orange';
}

/**
 * 挂载独立 ACP 状态栏（极简单行结构，完全不依赖安全模式锁框逻辑）。
 *
 * 排布顺序：
 * `ACP 模式` → 模型下拉 → `上下文 XX%`（悬停弹窗）→ `缓存 XX.X%`（悬停弹窗）→
 * 官方额度双环胶囊（点击刷新）→ `✨ 换新会话` → 弹性留白 → `控制台` → `收起`。
 * 原「ACP 就绪 / 生成中」状态文字已收纳进控制台「控制中心」。
 */
export function mountAcpStatusBar(
  doc: Document,
  hooks: {
    onSelectModel?: (modelId: string) => void;
    onFreshSession?: () => void;
    /** 打开「用量与控制台」弹窗（指定 tab 时直达对应页签；缺省时由控制台开关按上次页签记忆切换开合）。 */
    onOpenConsole?: (tab?: ConsoleTab) => void;
    /** 打开「提示词查看器」（上下文悬停卡片末尾的入口）。 */
    onInspectPrompts?: (opts: { sessionId?: string; chatKey?: string }) => void;
    /** 人类手动点击状态栏额度胶囊时触发一次按需获取（绝不自动轮询）。 */
    onRefreshQuota?: () => void;
    onToggleCollapsed?: (collapsed: boolean) => void;
  } = {},
): AcpStatusBarHandle {
  doc.getElementById(ACP_STATUS_BAR_ID)?.remove();
  doc.getElementById(ACP_COLLAPSE_TRIGGER_ID)?.remove();
  doc.getElementById(ACP_FALLBACK_BAR_ID)?.remove();
  doc.getElementById(ACP_POPOVER_PORTAL_ID)?.remove();

  const root = createNode(doc, 'div', 'agy-acp-status-bar');
  root.id = ACP_STATUS_BAR_ID;
  root.dataset.engineMode = 'acp';

  /* ---------------- 唯一一行：按顺序排布 ---------------- */
  const row = createNode(doc, 'div', 'agy-acp-row agy-acp-status-row');

  // 1. ACP 模式胶囊（状态文案已移入控制台，本节点仅保留 data-acp-status 驱动生成脉动）
  const badge = createNode(doc, 'span', 'agy-acp-badge', ACP_MODE_BADGE_TEXT);
  badge.id = ACP_MODE_BADGE_ID;
  badge.dataset.acpMode = 'true';
  badge.dataset.acpStatus = 'ready';
  badge.title = ACP_MODE_BADGE_TOOLTIP;
  badge.setAttribute('role', 'status');
  badge.setAttribute('aria-live', 'polite');

  // 2. 模型选择下拉菜单（紧贴 ACP 模式胶囊）
  const modelSelect = createNode(doc, 'select', 'agy-model-select');
  modelSelect.id = ACP_MODEL_SELECT_ID;
  modelSelect.dataset.agyAction = 'model-select';
  modelSelect.title = ACP_MODEL_SELECT_TOOLTIP;
  modelSelect.setAttribute('aria-label', ACP_MODEL_SELECT_TOOLTIP);

  const renderModelLoadingPlaceholder = (): void => {
    const placeholder = createNode(doc, 'option', undefined, ACP_MODEL_LOADING_LABEL);
    placeholder.value = '';
    placeholder.disabled = true;
    modelSelect.disabled = true;
    modelSelect.replaceChildren(placeholder);
    modelSelect.value = '';
  };

  // 3. 上下文百分比胶囊（纯原生 SVG 环形进度圈 + 悬停弹出「上下文窗口」卡片）
  const contextBadge = createNode(doc, 'button', 'agy-acp-context-badge');
  contextBadge.id = ACP_CONTEXT_BADGE_ID;
  contextBadge.type = 'button';
  contextBadge.dataset.agyAction = 'open-console-usage';
  contextBadge.dataset.level = 'normal';
  contextBadge.setAttribute('role', 'status');
  contextBadge.setAttribute('aria-live', 'polite');
  const contextRingSlot = createNode(doc, 'span', 'agy-ring-slot');
  const contextTextNode = createNode(doc, 'span', 'agy-acp-context-text', '上下文 --');
  contextBadge.append(contextRingSlot, contextTextNode);

  // 4. 缓存命中率胶囊（纯原生 SVG 环形进度圈 + 悬停弹出「Token 用量」卡片）
  const cacheBadge = createNode(doc, 'button', 'agy-acp-cache-badge');
  cacheBadge.id = ACP_CACHE_BADGE_ID;
  cacheBadge.type = 'button';
  cacheBadge.dataset.agyAction = 'open-console-usage';
  cacheBadge.dataset.level = 'normal';
  cacheBadge.setAttribute('role', 'status');
  cacheBadge.setAttribute('aria-live', 'polite');
  const cacheRingSlot = createNode(doc, 'span', 'agy-ring-slot');
  const cacheTextNode = createNode(doc, 'span', 'agy-acp-cache-text', '缓存 --');
  cacheBadge.append(cacheRingSlot, cacheTextNode);

  // 5. 官方剩余额度双环胶囊（平时不轮询，点击按需获取并呈现清晰旋转加载态）
  const quotaBadge = createNode(doc, 'button', 'agy-acp-quota-badge');
  quotaBadge.id = ACP_QUOTA_BADGE_ID;
  quotaBadge.type = 'button';
  quotaBadge.dataset.agyAction = 'refresh-quota';
  quotaBadge.dataset.loading = 'false';
  const quota5hSlot = createNode(doc, 'span', 'agy-acp-quota-item');
  const quota5hRing = createNode(doc, 'span', 'agy-ring-slot');
  const quota5hText = createNode(doc, 'span', 'agy-acp-quota-text', '5h --');
  quota5hSlot.append(quota5hRing, quota5hText);
  const quotaSep = createNode(doc, 'span', 'agy-acp-quota-sep', '|');
  const quotaWeekSlot = createNode(doc, 'span', 'agy-acp-quota-item');
  const quotaWeekRing = createNode(doc, 'span', 'agy-ring-slot');
  const quotaWeekText = createNode(doc, 'span', 'agy-acp-quota-text', '周 --');
  quotaWeekSlot.append(quotaWeekRing, quotaWeekText);
  quotaBadge.append(quota5hSlot, quotaSep, quotaWeekSlot);

  // 6. ✨ 换新会话按钮
  const freshSessionButton = createNode(
    doc,
    'button',
    'agy-acp-btn agy-acp-fresh-session',
    ACP_FRESH_SESSION_BUTTON_TEXT,
  );
  freshSessionButton.type = 'button';
  freshSessionButton.id = 'agy-acp-fresh-session-btn';
  freshSessionButton.dataset.agyAction = 'fresh-session';
  freshSessionButton.dataset.armed = 'false';
  freshSessionButton.title = ACP_FRESH_SESSION_BUTTON_TEXT;

  // 6b. 「无状态」警示徽章（默认隐藏，仅 stateless 策略下显示，防忘关）
  const statelessBadge = createNode(
    doc,
    'span',
    ACP_STATELESS_BADGE_CLASS + ' agy-hidden',
    ACP_STATELESS_BADGE_TEXT,
  );
  statelessBadge.id = ACP_STATELESS_BADGE_ID;
  statelessBadge.dataset.policy = 'stateless';
  statelessBadge.dataset.activePolicy = 'sticky';
  statelessBadge.dataset.visible = 'false';
  statelessBadge.title = ACP_STATELESS_BADGE_TOOLTIP;
  safeSetAttribute(statelessBadge, 'aria-label', ACP_STATELESS_BADGE_TOOLTIP);
  safeSetAttribute(statelessBadge, 'role', 'status');

  // 6c. 方案 C「距上轮间隔 / 缓存热度指示灯」（默认隐藏，零 setInterval）
  const freshnessPill = createNode(doc, 'span', ACP_FRESHNESS_PILL_CLASS + ' agy-hidden', '');
  freshnessPill.id = ACP_FRESHNESS_PILL_ID;
  freshnessPill.dataset.heat = 'hidden';
  safeSetAttribute(freshnessPill, 'role', 'status');
  safeSetAttribute(freshnessPill, 'aria-live', 'polite');

  // 弹性留白：将「控制台」与「收起」成组靠向行末
  const spacer = createNode(doc, 'span', 'agy-acp-spacer');
  spacer.setAttribute('aria-hidden', 'true');

  // 7. 控制台按钮（与收起按钮紧邻）
  const consoleToggleButton = createNode(
    doc,
    'button',
    'agy-acp-btn agy-acp-console-toggle',
    CONSOLE_TOGGLE_BUTTON_TEXT,
  );
  consoleToggleButton.type = 'button';
  consoleToggleButton.id = CONSOLE_TOGGLE_BUTTON_ID;
  consoleToggleButton.dataset.agyAction = 'open-console';
  consoleToggleButton.title = CONSOLE_TOGGLE_BUTTON_TOOLTIP;
  consoleToggleButton.setAttribute('aria-label', CONSOLE_TOGGLE_BUTTON_TOOLTIP);

  // 8. 收起按钮
  const collapseButton = createNode(
    doc,
    'button',
    'agy-acp-btn agy-acp-collapse',
    ACP_COLLAPSE_TEXT,
  );
  collapseButton.type = 'button';
  collapseButton.dataset.agyAction = 'collapse';
  collapseButton.setAttribute('aria-expanded', 'true');
  collapseButton.title = ACP_COLLAPSE_TOOLTIP;

  // 收起态紧凑恢复胶囊：收进快捷回复按钮栏（与 HELP / New Chat 同行），零额外占行。
  const collapseTrigger = createNode(
    doc,
    'button',
    'qr--button menu_button interactable agy-acp-collapse-trigger',
  );
  collapseTrigger.type = 'button';
  collapseTrigger.id = ACP_COLLAPSE_TRIGGER_ID;
  collapseTrigger.dataset.agyAction = 'expand-acp-bar';
  collapseTrigger.dataset.status = 'ready';
  collapseTrigger.title = ACP_EXPAND_TOOLTIP;
  collapseTrigger.setAttribute('aria-label', ACP_EXPAND_TOOLTIP);
  const triggerDot = createNode(doc, 'span', 'agy-acp-trigger-dot');
  const triggerLabel = createNode(doc, 'span', 'agy-acp-trigger-label', 'ACP');
  collapseTrigger.append(triggerDot, triggerLabel);

  // 悬浮详情卡片浮动门户（挂在 body，彻底免受祖先 overflow 裁切）
  const popoverPortal = createNode(doc, 'div', 'agy-acp-popover-portal agy-hidden');
  popoverPortal.id = ACP_POPOVER_PORTAL_ID;
  popoverPortal.dataset.kind = '';
  // 触控模式下点按卡片内部（含「查看提示词 ›」/「查看用量统计 ›」）绝不触发外部关闭。
  popoverPortal.dataset.agyPopoverKeep = 'true';
  popoverPortal.setAttribute('role', 'tooltip');
  doc.body?.append(popoverPortal);

  row.append(
    badge,
    modelSelect,
    contextBadge,
    cacheBadge,
    quotaBadge,
    freshSessionButton,
    statelessBadge,
    freshnessPill,
    spacer,
    consoleToggleButton,
    collapseButton,
  );
  root.append(row);

  /* ---------------- 本地渲染状态 ---------------- */
  let collapsed = false;
  let lastContextText = '';
  let lastContextUsage: AcpContextUsage | null = null;
  let lastContextBreakdown: AcpContextBreakdown | null = null;
  let lastUsageOverview: AcpUsageOverview | null = null;
  let lastTurnUsage: AcpUsageLike | null = null;
  let lastQuotaSnapshot: OfficialQuotaSnapshot | null = null;
  /** 当前「✨ 换新会话」按钮的四态（setSessionRefreshHint 恢复 title 时复用）。 */
  let currentFreshState: AcpFreshSessionState = 'idle';
  /** 最近一次下发的缓存保鲜估算（本地每分钟文本刷新与可见性重绘共用）。 */
  let lastCacheFreshness: AcpCacheFreshnessInfo | null = null;
  let quotaLoading = false;
  let selectedModelForQuota = '';
  /** 额度胶囊 tooltip 首行展示的当前登录账号名（网页登录 / 账号刷新后同步）。 */
  let lastAccountLabel = '';
  /**
   * 是否已确认登录（#8）。
   *
   * 为 `true` 且 `lastAccountLabel` 为空时，tooltip 首行展示
   * 「已登录（未读到邮箱）」，绝不回落成「未登录」。
   */
  let lastAuthenticated = false;
  let qrObserver: MutationObserver | null = null;
  /** 展开态父容器观察器（`#send_form` 的父节点）。 */
  let hostObserver: MutationObserver | null = null;
  /**
   * 状态栏是否已由调用方插入挂载位。
   *
   * 只有首次确认 root 真的连接在文档中之后，才会启用「被移出即插回」的自愈，
   * 避免在挂载方尚未插入时抢先把状态栏塞进 `doc.body`。
   */
  let mountedOnce = false;
  /** 重入锁：`ensureAcpTriggerMounted` 自身会改 `#send_form` 子树，必须防死循环。 */
  let remounting = false;
  let currentStatusCode: 'ready' | 'connected' | 'generating' = 'ready';

  /* ---------------- 悬浮卡片控制器（上下文窗口 / Token 用量） ---------------- */
  let activePopover: 'context' | 'cache' | null = null;
  let popoverCloseTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelPopoverClose = (): void => {
    if (popoverCloseTimer !== null) {
      clearTimeout(popoverCloseTimer);
      popoverCloseTimer = null;
    }
  };

  const hidePopover = (): void => {
    cancelPopoverClose();
    activePopover = null;
    popoverPortal.dataset.kind = '';
    popoverPortal.classList.add('agy-hidden');
    contextBadge.classList.remove('is-popover-open');
    cacheBadge.classList.remove('is-popover-open');
  };

  const scheduleHidePopover = (): void => {
    cancelPopoverClose();
    popoverCloseTimer = setTimeout(() => {
      popoverCloseTimer = null;
      hidePopover();
    }, 180);
  };

  /** 读取当前视口尺寸：优先注入的 window，其次全局，最后回落到安全默认值。 */
  const readPopoverViewport = (): { width: number; height: number } => {
    const candidates = [
      (globalThis as { window?: { innerWidth?: number; innerHeight?: number } }).window,
      globalThis as { innerWidth?: number; innerHeight?: number },
    ];
    for (const candidate of candidates) {
      const width = Number(candidate?.innerWidth);
      const height = Number(candidate?.innerHeight);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width, height };
      }
    }
    return { width: 1280, height: 720 };
  };

  /** 距视口边缘的固定安全留白：整张卡片四边必须 100% 落在视口内。 */
  const POPOVER_VIEWPORT_GUTTER = 8;
  /** 卡片与锚点胶囊之间的间距。 */
  const POPOVER_ANCHOR_GAP = 8;
  /** 卡片高度的安全预估值（无真实布局的 Fake DOM 下回落到此值）。 */
  const POPOVER_FALLBACK_CARD_HEIGHT = 224;
  /** 测量卡片实际高度；布局不可用时回落到安全预估值。 */
  const measurePopoverHeight = (): number => {
    try {
      const candidate = popoverPortal as unknown as {
        getBoundingClientRect?: () => { height?: number };
        offsetHeight?: number;
      };
      if (typeof candidate.getBoundingClientRect === 'function') {
        const height = Number(candidate.getBoundingClientRect()?.height);
        if (Number.isFinite(height) && height > 0) return Math.round(height);
      }
      const offset = Number(candidate.offsetHeight);
      if (Number.isFinite(offset) && offset > 0) return Math.round(offset);
    } catch {
      // 非浏览器布局环境：直接回落到安全预估值。
    }
    return POPOVER_FALLBACK_CARD_HEIGHT;
  };

  /**
   * 把悬浮卡片放进视口内的 `top` + `left` 像素坐标。
   *
   * 酒馆手机端会把 `body` 设为 `position: fixed` 且 `html` 高度退化为 0，
   * 任何依赖 `bottom` 的定位都会相对退化的包含块计算而飞到视口之外，
   * 因此这里彻底弃用 `bottom`，只用**视口尺寸**推导明确的 `top` 像素值：
   *
   * - 优先摆在锚点之前（{@link POPOVER_ANCHOR_GAP} 之上）；
   * - 空间不足时改摆在锚点之后；
   * - 最后严格夹紧在 `[gutter, vh - 卡片高度 - gutter]`，四边全部可见。
   */
  const positionPopover = (anchor: HTMLElement): void => {
    if (typeof anchor.getBoundingClientRect !== 'function') return;
    const view = readPopoverViewport();
    const vw = view.width;
    const vh = view.height;
    const rect = anchor.getBoundingClientRect();
    const cardWidth = Math.min(360, Math.max(240, vw - 16));
    const cardHeight = measurePopoverHeight();
    const aboveTop = Math.round(rect.top - cardHeight - POPOVER_ANCHOR_GAP);
    const belowTop = Math.round(rect.bottom + POPOVER_ANCHOR_GAP);
    const preferredTop =
      aboveTop >= POPOVER_VIEWPORT_GUTTER ? aboveTop : belowTop;
    const maxTop = Math.max(
      POPOVER_VIEWPORT_GUTTER,
      vh - cardHeight - POPOVER_VIEWPORT_GUTTER,
    );
    const finalTop = Math.min(
      maxTop,
      Math.max(POPOVER_VIEWPORT_GUTTER, preferredTop),
    );
    const maxLeft = Math.max(
      POPOVER_VIEWPORT_GUTTER,
      vw - cardWidth - POPOVER_VIEWPORT_GUTTER,
    );
    const finalLeft = Math.min(
      maxLeft,
      Math.max(POPOVER_VIEWPORT_GUTTER, Math.round(rect.left)),
    );
    popoverPortal.style.bottom = 'auto';
    popoverPortal.style.top = finalTop + 'px';
    popoverPortal.style.left = finalLeft + 'px';
    popoverPortal.style.width = cardWidth + 'px';
  };

  const buildContextPopoverContent = (): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-popover-card agy-popover-context');
    const head = createNode(doc, 'div', 'agy-popover-head');
    const titleWrap = createNode(doc, 'div', 'agy-popover-title');
    const iconSlot = createNode(doc, 'span', 'agy-popover-icon');
    iconSlot.innerHTML =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
      '<path d="M12 2L2 7l10 5 10-5-10-5z" stroke-linejoin="round"/>' +
      '<path d="M2 12l10 5 10-5" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M2 17l10 5 10-5" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>';
    titleWrap.append(iconSlot, createNode(doc, 'span', undefined, '上下文窗口'));

    const usage = lastContextUsage;
    const used = usage ? Math.max(0, usage.used) : 0;
    const size = usage ? Math.max(0, usage.size) : 0;
    const pct = size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;
    const summaryText =
      size > 0
        ? formatCompactTokenCount(used) +
          ' / ' +
          formatCompactTokenCount(size) +
          ' (' +
          formatPercent(pct) +
          ')'
        : '暂无数据';
    head.append(titleWrap, createNode(doc, 'span', 'agy-popover-ratio', summaryText));
    card.append(head);

    const bd = lastContextBreakdown;
    const prefixTokens = bd ? bd.prefixSystemTokens : 0;
    const inlineTokens = bd ? bd.inlineSystemTokens : 0;
    const userTokens = bd ? bd.userTokens : 0;
    const assistantTokens = bd ? bd.assistantTokens : 0;
    const overheadTokens = bd ? bd.frameworkOverheadTokens : used;
    const remainTokens = size > 0 ? Math.max(0, size - used) : 0;

    // 多色分段进度条（占整个窗口容量比例）
    const bar = createNode(doc, 'div', 'agy-popover-bar');
    const segDefs: Array<[number, string]> = [
      [prefixTokens, '#f97316'],
      [inlineTokens, '#8b9dc3'],
      [userTokens, '#a855f7'],
      [assistantTokens, '#60a5fa'],
      [overheadTokens, '#64748b'],
    ];
    for (const [tokens, color] of segDefs) {
      if (size <= 0 || tokens <= 0) continue;
      const seg = createNode(doc, 'i', 'agy-popover-seg');
      seg.style.width = Math.max(0.8, Math.min(100, (tokens / size) * 100)) + '%';
      seg.style.background = color;
      bar.append(seg);
    }
    card.append(bar);

    // 两列明细分项（总和严格等于 ACP 实测 used + 剩余可用 = size）
    const grid = createNode(doc, 'div', 'agy-popover-grid-2');
    const rows: Array<{ label: string; tokens: number; color: string; accent?: boolean }> = [
      { label: '前缀系统', tokens: prefixTokens, color: '#f97316' },
      { label: '内联注入', tokens: inlineTokens, color: '#8b9dc3' },
      { label: '用户消息', tokens: userTokens, color: '#a855f7' },
      { label: '模型回复', tokens: assistantTokens, color: '#60a5fa' },
      { label: 'ACP 框架', tokens: overheadTokens, color: '#64748b' },
      { label: '剩余可用', tokens: remainTokens, color: '#334155', accent: true },
    ];
    for (const item of rows) {
      const rowEl = createNode(doc, 'div', 'agy-popover-kv');
      const leftEl = createNode(doc, 'span', 'agy-popover-kv-label');
      const dot = createNode(doc, 'i', 'agy-popover-square');
      dot.style.background = item.color;
      leftEl.append(dot, createNode(doc, 'span', undefined, item.label));
      const valEl = createNode(
        doc,
        'span',
        'agy-popover-kv-val' + (item.accent ? ' is-accent' : ''),
        size > 0 ? formatCompactTokenCount(item.tokens) : '--',
      );
      rowEl.append(leftEl, valEl);
      grid.append(rowEl);
    }
    card.append(grid);

    const foot = createNode(
      doc,
      'div',
      'agy-popover-foot',
      size > 0 ? '总占用取自 ACP 实测 · 各段按消息权重对齐' : '发起对话后自动展示上下文构成',
    );
    card.append(foot);

    // 末尾操作行：与 Token 用量卡片的「查看用量统计 ›」完全对称，
    // 点击后立刻收起悬停卡片并打开提示词查看器。
    const bottom = createNode(doc, 'div', 'agy-popover-bottom');
    const spacer = createNode(doc, 'span', 'agy-popover-totals');
    const promptLink = createNode(
      doc,
      'button',
      'agy-popover-link agy-popover-link-prompts',
      ACP_PROMPT_INSPECTOR_LINK_TEXT,
    );
    promptLink.type = 'button';
    promptLink.dataset.agyAction = 'popover-open-prompts';
    promptLink.title = ACP_PROMPT_INSPECTOR_LINK_TOOLTIP;
    promptLink.setAttribute('aria-label', ACP_PROMPT_INSPECTOR_LINK_TOOLTIP);
    promptLink.addEventListener('click', (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      hidePopover();
      hooks.onInspectPrompts?.({});
    });
    bottom.append(spacer, promptLink);
    card.append(bottom);
    return card;
  };

  const buildCachePopoverContent = (): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-popover-card agy-popover-cache');
    const head = createNode(doc, 'div', 'agy-popover-head');
    const titleWrap = createNode(doc, 'div', 'agy-popover-title');
    const iconSlot = createNode(doc, 'span', 'agy-popover-icon');
    iconSlot.innerHTML =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">' +
      '<ellipse cx="12" cy="5" rx="8" ry="3"/>' +
      '<path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/>' +
      '<path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/>' +
      '</svg>';
    const ov = lastUsageOverview;
    const scopeLabel = ov?.scope === 'chat' ? '当前会话' : '今日累计';
    titleWrap.append(iconSlot, createNode(doc, 'span', undefined, 'Token 用量'));
    head.append(titleWrap, createNode(doc, 'span', 'agy-popover-scope', scopeLabel));
    card.append(head);

    const total = ov ? ov.totalTokens : 0;
    const cached = ov ? ov.cachedReadTokens : 0;
    const uncached = ov ? ov.newInputTokens : 0;
    const output = ov ? ov.outputTokens : 0;
    const hitRate = ov?.cacheHitRate ?? computeAcpCacheHit(lastTurnUsage)?.percent ?? null;

    const hero = createNode(doc, 'div', 'agy-popover-hero');
    const heroNumWrap = createNode(doc, 'div', 'agy-popover-hero-num');
    heroNumWrap.append(
      createNode(doc, 'strong', 'agy-popover-big', formatIntegerWithCommas(total)),
      createNode(doc, 'span', 'agy-popover-unit', 'toks'),
    );
    const hitBadge = createNode(
      doc,
      'span',
      'agy-popover-hit-badge',
      hitRate !== null ? formatPercent(hitRate) : '--',
    );
    hero.append(heroNumWrap, hitBadge);
    card.append(hero);

    // 三色占比进度条（蓝=缓存读取、灰蓝=未缓存输入、浅灰=输出）
    const bar = createNode(doc, 'div', 'agy-popover-bar');
    const denom = cached + uncached + output;
    if (denom > 0) {
      const segs: Array<[number, string]> = [
        [cached, '#4f86f7'],
        [uncached, '#64748b'],
        [output, '#94a3b8'],
      ];
      for (const [val, color] of segs) {
        if (val <= 0) continue;
        const seg = createNode(doc, 'i', 'agy-popover-seg');
        seg.style.width = Math.max(1, (val / denom) * 100) + '%';
        seg.style.background = color;
        bar.append(seg);
      }
    }
    card.append(bar);

    // 三列构成明细
    const cols = createNode(doc, 'div', 'agy-popover-grid-3');
    const makeMetric = (label: string, val: number): HTMLElement => {
      const box = createNode(doc, 'div', 'agy-popover-metric');
      box.append(createNode(doc, 'div', 'agy-popover-metric-label', label));
      const vRow = createNode(doc, 'div', 'agy-popover-metric-val');
      vRow.append(
        createNode(doc, 'strong', undefined, formatCompactTokenCount(val)),
        createNode(doc, 'span', 'agy-popover-unit', ' toks'),
      );
      box.append(vRow);
      return box;
    };
    cols.append(
      makeMetric('缓存读取', cached),
      makeMetric('未缓存输入', uncached),
      makeMetric('输出', output),
    );
    card.append(cols);

    // 底部行：今日用量 / 本月用量 + 查看用量统计 ›
    const bottom = createNode(doc, 'div', 'agy-popover-bottom');
    const totalsGroup = createNode(doc, 'div', 'agy-popover-totals');
    totalsGroup.append(
      makeMetric('今日用量', ov ? ov.todayTotalTokens : 0),
      makeMetric('本月用量', ov ? ov.monthTotalTokens : 0),
    );
    const linkBtn = createNode(doc, 'button', 'agy-popover-link', '查看用量统计 ›');
    linkBtn.type = 'button';
    linkBtn.dataset.agyAction = 'popover-open-usage';
    linkBtn.addEventListener('click', (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      hidePopover();
      hooks.onOpenConsole?.('usage');
    });
    bottom.append(totalsGroup, linkBtn);
    card.append(bottom);

    return card;
  };

  /** 气泡渲染：额度胶囊已彻底移除悬浮卡片，只剩上下文与缓存两种情况。 */
  const renderActivePopover = (): void => {
    if (!activePopover || collapsed) return;
    const content =
      activePopover === 'context'
        ? buildContextPopoverContent()
        : buildCachePopoverContent();
    popoverPortal.replaceChildren(content);
    popoverPortal.dataset.kind = activePopover;
    popoverPortal.classList.remove('agy-hidden');
    contextBadge.classList.toggle('is-popover-open', activePopover === 'context');
    cacheBadge.classList.toggle('is-popover-open', activePopover === 'cache');
    positionPopover(activePopover === 'context' ? contextBadge : cacheBadge);
  };

  const openPopover = (kind: 'context' | 'cache'): void => {
    if (collapsed) return;
    cancelPopoverClose();
    activePopover = kind;
    renderActivePopover();
  };

  /* ---------------- 触控 / 无悬停环境识别 ---------------- */

  /** 最近一次指针交互的类型与时间戳（触控合成 mouseenter 的判定依据）。 */
  let lastPointerType = '';
  let lastPointerAt = 0;
  /** 最近一次指针类型为 mouse 的时间戳：真实鼠标交互优先，绝不误判为触控。 */
  let lastMouseAt = 0;
  /** 触控指针类型的有效期：超过该窗口的旧记录不再影响判定。 */
  const TOUCH_POINTER_TTL_MS = 800;

  const isPointerKind = (value: unknown): value is 'touch' | 'pen' | 'mouse' =>
    value === 'touch' || value === 'pen' || value === 'mouse';

  /** 记录胶囊上的最近一次指针类型（触控设备点按时为 touch / pen）。 */
  const recordPointerType = (event: Event): void => {
    const pointerType = (event as PointerEvent)?.pointerType;
    if (!isPointerKind(pointerType)) return;
    lastPointerType = pointerType;
    lastPointerAt = Date.now();
    if (pointerType === 'mouse') lastMouseAt = lastPointerAt;
  };

  /** 无悬停媒体查询是否命中（触屏 / 手写笔设备；不支持则视为有悬停）。 */
  const prefersNoHover = (): boolean => {
    const candidates = [
      (globalThis as { window?: { matchMedia?: unknown } }).window,
      globalThis as { matchMedia?: unknown },
    ];
    for (const candidate of candidates) {
      const matchMedia = candidate?.matchMedia as
        | ((query: string) => { matches?: boolean } | null)
        | undefined;
      if (typeof matchMedia !== 'function') continue;
      try {
        const result = matchMedia.call(candidate, '(hover: none), (pointer: coarse)');
        if (result && typeof result === 'object' && 'matches' in result) {
          return result.matches === true;
        }
      } catch {
        // 媒体查询不被支持：继续尝试下一个候选对象。
      }
    }
    return false;
  };

  /**
   * 当前交互是否属于触控 / 无悬停模式。
   *
   * - 最近 {@link TOUCH_POINTER_TTL_MS} 内胶囊上出现过 `touch` / `pen` 指针 → 触控；
   * - 或环境本身无悬停（`hover: none` / `pointer: coarse`），且最近没有鼠标指针；
   * - 桌面鼠标交互永远返回 false，保持既有的悬停手感。
   */
  const isTouchLikeInteraction = (): boolean => {
    const now = Date.now();
    const recentPointer =
      lastPointerType && now - lastPointerAt <= TOUCH_POINTER_TTL_MS
        ? lastPointerType
        : '';
    if (recentPointer === 'touch' || recentPointer === 'pen') return true;
    if (recentPointer === 'mouse') return false;
    if (lastMouseAt > 0 && now - lastMouseAt <= TOUCH_POINTER_TTL_MS) return false;
    return prefersNoHover();
  };

  /**
   * 触控模式下由 click 稳定驱动的胶囊切换。
   *
   * 同一 kind 已展开则收起；否则直接展开对应卡片，绝不误开控制台。
   */
  const togglePopoverForTouch = (kind: 'context' | 'cache'): void => {
    if (collapsed) return;
    if (activePopover === kind && !popoverPortal.classList.contains('agy-hidden')) {
      hidePopover();
      return;
    }
    openPopover(kind);
  };

  /** 触控模式下点按卡片 / 胶囊之外的任意位置即收起卡片。 */
  const isInsidePopoverTree = (node: unknown): boolean => {
    const target = node as { closest?: (selector: string) => unknown } | null;
    if (target && typeof target.closest === 'function') {
      try {
        if (target.closest('[data-agy-popover-keep]')) return true;
      } catch {
        // 选择器不被支持时回落到下面的包含关系判定。
      }
    }
    const container = target as unknown as (Node & { parentElement?: unknown }) | null;
    let cursor: any = container;
    while (cursor) {
      if (cursor === popoverPortal || cursor === contextBadge || cursor === cacheBadge) {
        return true;
      }
      cursor = cursor.parentElement ?? cursor.parentNode ?? null;
    }
    return false;
  };

  const onPopoverDocDismiss = (event: Event): void => {
    if (!activePopover) return;
    if (!isTouchLikeInteraction()) return;
    if (isInsidePopoverTree(event?.target)) return;
    hidePopover();
  };

  const onBadgePointerDown = (event: Event): void => recordPointerType(event);

  // 红线：额度胶囊不再挂任何气泡，因此只为上下文 / 缓存胶囊登记指针类型。
  for (const badge of [contextBadge, cacheBadge]) {
    badge.addEventListener('pointerdown', onBadgePointerDown);
  }
  doc.addEventListener('pointerdown', onPopoverDocDismiss);
  doc.addEventListener('click', onPopoverDocDismiss);

  contextBadge.addEventListener('mouseenter', () => {
    // 触控设备会先合成 mouseenter：触控模式下忽略，交给 click 稳定切换。
    if (isTouchLikeInteraction()) return;
    openPopover('context');
  });
  contextBadge.addEventListener('mouseleave', () => {
    if (isTouchLikeInteraction()) return;
    scheduleHidePopover();
  });
  cacheBadge.addEventListener('mouseenter', () => {
    if (isTouchLikeInteraction()) return;
    openPopover('cache');
  });
  cacheBadge.addEventListener('mouseleave', () => {
    if (isTouchLikeInteraction()) return;
    scheduleHidePopover();
  });
  popoverPortal.addEventListener('mouseenter', () => cancelPopoverClose());
  popoverPortal.addEventListener('mouseleave', () => {
    if (isTouchLikeInteraction()) return;
    scheduleHidePopover();
  });

  const onPopoverDocKeyDown = (event: Event): void => {
    if (!activePopover) return;
    const key = (event as KeyboardEvent).key;
    if (key === 'Escape' || key === 'Esc') hidePopover();
  };
  doc.addEventListener('keydown', onPopoverDocKeyDown);

  const syncTriggerSummary = (): void => {
    triggerLabel.textContent = lastContextText ? 'ACP · ' + lastContextText : 'ACP';
    collapseTrigger.dataset.status = currentStatusCode;
  };

  const stopQrObserver = (): void => {
    if (qrObserver) {
      try {
        qrObserver.disconnect();
      } catch {
        // ignore
      }
      qrObserver = null;
    }
  };

  /**
   * 稳定观察宿主：`#send_form` 是酒馆输入区的稳定父容器。
   *
   * 红线：**绝不**把观察器挂在 `#qr--bar` 上——SillyTavern 的 `ButtonUi.refresh()`
   * 会整块 `remove()` 旧 `#qr--bar` 再插入一个全新节点，挂在它自身的观察器
   * 随之一起失效，收起胶囊会永久丢失在已销毁的旧子树里。
   */
  const resolveStableHost = (): HTMLElement | null => {
    const sendForm = doc.getElementById('send_form');
    if (sendForm) return sendForm;
    return (doc.body as HTMLElement | null) ?? null;
  };

  /** 收起态自愈：胶囊断链或不在可见按钮行内时立即原位重挂（带重入锁）。 */
  const healCollapsedTrigger = (): void => {
    if (!collapsed || remounting) return;
    const buttons = findVisibleQrButtons(doc);
    // 有可见按钮行时胶囊必须恰在其中；无可见按钮行时必须落在回退行内。
    const inVisibleButtons = buttons !== null && collapseTrigger.parentElement === buttons;
    const inFallback =
      buttons === null && collapseTrigger.parentElement === doc.getElementById(ACP_FALLBACK_BAR_ID);
    if (isNodeConnected(doc, collapseTrigger) && (inVisibleButtons || inFallback)) return;
    remounting = true;
    try {
      ensureAcpTriggerMounted(doc, collapseTrigger);
    } catch {
      // 受限环境重挂失败绝不抛出：下一次自愈检查会再次尝试。
    } finally {
      remounting = false;
    }
    // 重挂过程中若观察器因宿主替换被清空，确保它仍处于监听状态。
    if (!qrObserver) startQrObserver();
  };

  const startQrObserver = (): void => {
    stopQrObserver();
    const MO = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    if (typeof MO !== 'function') return;
    const host = resolveStableHost();
    if (!host) return;
    try {
      qrObserver = new MO(() => {
        healCollapsedTrigger();
      });
      qrObserver.observe(host, { childList: true, subtree: true });
    } catch {
      qrObserver = null;
    }
  };

  /**
   * 展开态自愈：把状态栏根节点插回 `#send_form` 之前。
   *
   * 第三方脚本（或 DOM 重建）把 `#agy-tavern-status-bar` 移出文档时，
   * 这里负责把它原位插回；无 `#send_form` 时回退到 `doc.body`。
   */
  const reattachStatusBar = (): void => {
    if (collapsed || isNodeConnected(doc, root)) return;
    if (!mountedOnce) return;
    const anchor = doc.getElementById('send_form');
    try {
      if (anchor?.parentElement) anchor.parentElement.insertBefore(root, anchor);
      else doc.body.append(root);
    } catch {
      // 受限环境插入失败绝不抛出：下一次自愈检查会再次尝试。
    }
  };

  const stopHostObserver = (): void => {
    if (hostObserver) {
      try {
        hostObserver.disconnect();
      } catch {
        // ignore
      }
      hostObserver = null;
    }
  };

  /** 展开态父容器观察器（零轮询，只监听 `#form_sheld` / `#send_form` 的直接子节点变化）。 */
  const startHostObserver = (): void => {
    stopHostObserver();
    // 只在状态栏首次插入挂载位之后才开始观察（避免观察自身插入动作）。
    if (collapsed || !mountedOnce) return;
    const MO = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    if (typeof MO !== 'function') return;
    const sendForm = doc.getElementById('send_form');
    const host: Element | null = sendForm?.parentElement ?? sendForm ?? doc.body ?? null;
    if (!host) return;
    try {
      hostObserver = new MO(() => {
        if (collapsed) return;
        reattachStatusBar();
      });
      hostObserver.observe(host, { childList: true });
    } catch {
      hostObserver = null;
    }
  };

  /**
   * 收起 / 展开状态栏。
   *
   * 收起时彻底隐藏整条 `#agy-tavern-status-bar`，把紧凑恢复胶囊挂进快捷回复栏
   * （与 `HELP` / `New Chat` 同行），真正释放整行空间；点击胶囊即刻还原展开。
   */
  /**
   * 暂停态显隐唯一切换点（只改类名，绝不销毁节点）。
   *
   * 隐藏时顺手收起悬浮卡片，避免一个被隐藏的状态栏仍挂着可见气泡。
   */
  const setPausedHidden = (hidden: boolean): void => {
    const want = hidden === true;
    root.classList.toggle(ACP_PAUSED_HIDDEN_CLASS, want);
    collapseTrigger.classList.toggle(ACP_PAUSED_HIDDEN_CLASS, want);
    doc.getElementById(ACP_FALLBACK_BAR_ID)?.classList.toggle(
      ACP_PAUSED_HIDDEN_CLASS,
      want,
    );
    if (want) hidePopover();
  };

  const setCollapsed = (next: boolean): void => {
    collapsed = next === true;
    if (collapsed) hidePopover();
    root.dataset.collapsed = collapsed ? 'true' : 'false';
    root.classList.toggle('agy-hidden', collapsed);
    collapseButton.textContent = collapsed ? ACP_EXPAND_TEXT : ACP_COLLAPSE_TEXT;
    collapseButton.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    collapseButton.title = collapsed ? ACP_EXPAND_TOOLTIP : ACP_COLLAPSE_TOOLTIP;
    if (collapsed) {
      syncTriggerSummary();
      ensureAcpTriggerMounted(doc, collapseTrigger);
      startQrObserver();
      stopHostObserver();
    } else {
      stopQrObserver();
      collapseTrigger.remove();
      doc.getElementById(ACP_FALLBACK_BAR_ID)?.remove();
      reattachStatusBar();
      if (mountedOnce) startHostObserver();
    }
    hooks.onToggleCollapsed?.(collapsed);
  };

  /**
   * 切换「✨ 换新会话」按钮的四态外观。
   *
   * - idle：默认文案，可点击（生成期由 .is-busy 做视觉禁用，点击仍会给出可读提示）；
   * - armed：原位二次确认态，可点击；
   * - pending：请求在路上，原生 disabled +「换新中…」，双击绝对无效；
   * - done：成功确认态，可点击（再次点击会重新走第 1 次武装）。
   */
  const setFreshSessionState = (state: AcpFreshSessionState): void => {
    const next: AcpFreshSessionState =
      state === 'armed' || state === 'pending' || state === 'done' ? state : 'idle';
    currentFreshState = next;
    const armed = next === 'armed';
    freshSessionButton.dataset.armed = armed ? 'true' : 'false';
    freshSessionButton.dataset.freshState = next;
    freshSessionButton.classList.toggle('is-armed', armed);
    freshSessionButton.classList.toggle('is-pending', next === 'pending');
    freshSessionButton.classList.toggle('is-done', next === 'done');
    freshSessionButton.disabled = next === 'pending';
    // 极简 Fake DOM 可能不实现属性助手：一律走容错包装，绝不让状态切换抛错。
    safeSetAttribute(freshSessionButton, 'aria-pressed', armed ? 'true' : 'false');
    if (next === 'pending') {
      safeSetAttribute(freshSessionButton, 'aria-busy', 'true');
      freshSessionButton.textContent = ACP_FRESH_SESSION_PENDING_TEXT;
      freshSessionButton.title = ACP_FRESH_SESSION_PENDING_TEXT;
      return;
    }
    safeRemoveAttribute(freshSessionButton, 'aria-busy');
    if (next === 'done') {
      freshSessionButton.textContent = ACP_FRESH_SESSION_DONE_TEXT;
      freshSessionButton.title = ACP_FRESH_SESSION_SUCCESS_TEXT;
      return;
    }
    freshSessionButton.textContent = armed
      ? ACP_FRESH_SESSION_ARMED_TEXT
      : ACP_FRESH_SESSION_BUTTON_TEXT;
    // 带提醒圆点时 title 必须保留原因文案，绝不被四态切换顺手抹掉。
    const hintTitle = freshSessionButton.dataset[ACP_REFRESH_HINT_FLAG] === 'true'
      ? String(freshSessionButton.title ?? '')
      : '';
    if (hintTitle) {
      freshSessionButton.title = hintTitle;
    } else {
      freshSessionButton.title = armed
        ? ACP_FRESH_SESSION_ARMED_TEXT
        : ACP_FRESH_SESSION_BUTTON_TEXT;
    }
  };

  /** 兼容入口：既有单测与外部调用只用布尔语义。 */
  const setFreshSessionArmed = (next: boolean): void => {
    setFreshSessionState(next === true ? 'armed' : 'idle');
  };

  /**
   * 「✨ 换新会话」智能提醒微高亮。
   *
   * hint 非空时给按钮打上 data-refresh-hint 标记（CSS 画一枚温和呼吸圆点），
   * 并把原因文案拼进 title；hint 为空时移除标记并恢复四态文案的原始 title。
   * 红线：只改属性与文本，绝不发请求、绝不弹窗、绝不打断生成。
   */
  const setSessionRefreshHint = (hint: AcpSessionRefreshHint | null): void => {
    const normalized = hint === null ? null : normalizeAcpSessionRefreshHint(hint);
    try {
      if (normalized) {
        freshSessionButton.dataset[ACP_REFRESH_HINT_FLAG] = 'true';
        const reason = String(normalized.message ?? '').trim();
        freshSessionButton.title = reason
          ? reason + ACP_FRESH_SESSION_HINT_SUFFIX
          : ACP_FRESH_SESSION_BUTTON_TEXT + ACP_FRESH_SESSION_HINT_SUFFIX;
        return;
      }
      delete freshSessionButton.dataset[ACP_REFRESH_HINT_FLAG];
      // 恢复当前四态文案对应的原始 title（绝不留上一轮提醒的原因）。
      setFreshSessionState(currentFreshState);
    } catch {
      // 极简 Fake DOM 缺少 dataset 时静默跳过，绝不影响主链路。
    }
  };

  /**
   * 「无状态」警示徽章显隐（防忘关）。
   *
   * 仅 policy === 'stateless' 时显示，其余一律隐藏；不改变任何开关行为。
   */
  const setSessionPolicy = (policy: AcpSessionPolicy): void => {
    const next = normalizeAcpSessionPolicy(policy);
    const active = next === 'stateless';
    // data-policy 是徽章的**身份标记**（恒为 stateless），当前生效策略另存
    // 到 data-active-policy，避免样式选择器随策略漂移而失效。
    statelessBadge.dataset.policy = 'stateless';
    statelessBadge.dataset.activePolicy = next;
    statelessBadge.dataset.visible = active ? 'true' : 'false';
    statelessBadge.classList.toggle('agy-hidden', !active);
  };

  /**
   * 刷新方案 C「距上轮间隔 / 缓存热度指示灯」。
   *
   * 红线：**零 setInterval、零后台网络请求** —— 这里只按传入的时间戳重算纯文本；
   * 每分钟的文本刷新由调用方的单次 setTimeout 递归自调度负责。
   */
  const setCacheFreshness = (
    info: AcpCacheFreshnessInfo | null | undefined,
    nowMs?: number,
  ): void => {
    const normalized = info === null || info === undefined ? null : normalizeAcpCacheFreshness(info);
    lastCacheFreshness = normalized;
    const view = formatCacheFreshnessIndicator(normalized, nowMs ?? Date.now());
    freshnessPill.dataset.heat = view.heat;
    freshnessPill.textContent = view.text;
    freshnessPill.title = view.title;
    safeSetAttribute(freshnessPill, 'aria-label', view.title);
    freshnessPill.classList.toggle('agy-hidden', !view.visible);
  };

  /** 本地重绘一次热度指示灯文本（visibilitychange / 每分钟自调度共用）。 */
  const repaintCacheFreshness = (nowMs?: number): void => {
    if (!lastCacheFreshness) return;
    setCacheFreshness(lastCacheFreshness, nowMs);
  };

  /** 刷新上下文百分比胶囊（纯原生 SVG 环形进度圈 + 颜色分级 + 悬浮卡片联动）。 */
  const setContextUsage = (
    usage?: AcpContextUsage | null,
    breakdown?: AcpContextBreakdown | null,
  ): void => {
    const normalized = normalizeAcpContextUsage(usage);
    lastContextUsage = normalized;
    if (breakdown !== undefined) lastContextBreakdown = breakdown;
    else if (!normalized) lastContextBreakdown = null;
    const view = formatContextBadge(normalized);
    const hasUsage = Boolean(normalized);
    const ringTone = !hasUsage
      ? 'muted'
      : view.level === 'danger'
        ? 'red'
        : view.level === 'warn'
          ? 'orange'
          : 'blue';
    contextRingSlot.innerHTML = buildProgressRingSvg(hasUsage ? view.percent : null, ringTone, false);
    contextTextNode.textContent = view.text;
    contextBadge.title = view.tooltip;
    contextBadge.setAttribute('aria-label', view.tooltip);
    contextBadge.dataset.level = view.level;
    contextBadge.dataset.percent = String(view.percent);
    lastContextText = hasUsage ? view.text.replace(/^上下文\s*/, '') : '';
    if (collapsed) syncTriggerSummary();
    if (activePopover === 'context') renderActivePopover();
  };

  /** 刷新缓存命中率胶囊与「Token 用量」悬浮卡片数据。 */
  const setCacheUsage = (
    overview?: AcpUsageOverview | null,
    lastUsage?: AcpUsageLike | null,
  ): void => {
    if (overview !== undefined) lastUsageOverview = overview;
    if (lastUsage !== undefined) lastTurnUsage = lastUsage;
    const hitFromTurn = computeAcpCacheHit(lastTurnUsage);
    const percent =
      lastUsageOverview?.cacheHitRate !== undefined && lastUsageOverview?.cacheHitRate !== null
        ? lastUsageOverview.cacheHitRate
        : hitFromTurn?.percent ?? null;
    const tone = cacheRingTone(percent);
    cacheRingSlot.innerHTML = buildProgressRingSvg(percent, tone, false);
    cacheTextNode.textContent = percent !== null ? '缓存 ' + formatPercent(percent) : '缓存 --';
    cacheBadge.dataset.percent = percent !== null ? String(percent) : '';
    cacheBadge.dataset.level =
      percent === null ? 'normal' : percent >= 80 ? 'good' : percent < 50 ? 'warn' : 'normal';
    const tip =
      percent !== null
        ? '缓存命中 ' + formatPercent(percent) + ' · 点击打开用量统计'
        : '缓存命中暂不可用 · 点击打开用量统计';
    cacheBadge.title = tip;
    cacheBadge.setAttribute('aria-label', tip);
    if (activePopover === 'cache') renderActivePopover();
  };

  /** 刷新状态栏官方剩余额度双环胶囊（支持明显加载动效与多池自动切换）。 */
  const paintQuotaBadge = (): void => {
    const view = formatStatusBarQuota(
      lastQuotaSnapshot,
      selectedModelForQuota || modelSelect.value,
      quotaLoading,
      Date.now(),
      lastAccountLabel,
      lastAuthenticated,
    );
    quotaBadge.dataset.account = lastAccountLabel
      ? 'set'
      : lastAuthenticated
        ? 'signed-in-unnamed'
        : 'unset';
    quotaBadge.dataset.loading = quotaLoading ? 'true' : 'false';
    quotaBadge.classList.toggle('is-loading', quotaLoading);
    quotaBadge.setAttribute('aria-busy', quotaLoading ? 'true' : 'false');
    quotaBadge.title = view.tooltip;
    quotaBadge.setAttribute('aria-label', view.tooltip);
    if (quotaLoading) {
      quota5hRing.innerHTML = buildProgressRingSvg(null, 'blue', true);
      quota5hText.textContent = '获取额度中…';
      quotaSep.classList.add('agy-hidden');
      quotaWeekSlot.classList.add('agy-hidden');
    } else {
      quota5hRing.innerHTML = buildProgressRingSvg(view.fiveHourPercent, view.fiveHourTone, false);
      quota5hText.textContent = view.fiveHourLabel;
      quotaSep.classList.remove('agy-hidden');
      quotaWeekSlot.classList.remove('agy-hidden');
      quotaWeekRing.innerHTML = buildProgressRingSvg(view.weeklyPercent, view.weeklyTone, false);
      quotaWeekText.textContent = view.weeklyLabel;
    }
  };

  const setQuotaState = (
    quota: OfficialQuotaSnapshot | null | undefined,
    opts: {
      loading?: boolean;
      selectedModel?: string;
      accountLabel?: string;
      authenticated?: boolean;
    } = {},
  ): void => {
    if (quota !== undefined) lastQuotaSnapshot = quota;
    if (typeof opts.loading === 'boolean') quotaLoading = opts.loading;
    if (typeof opts.selectedModel === 'string') selectedModelForQuota = opts.selectedModel;
    if (typeof opts.accountLabel === 'string') {
      lastAccountLabel = opts.accountLabel.trim();
      if (lastAccountLabel) lastAuthenticated = true;
    }
    if (typeof opts.authenticated === 'boolean') lastAuthenticated = opts.authenticated;
    paintQuotaBadge();
  };

  /** 同步额度胶囊 tooltip 中的当前账号展示名（空串按已登录态回落到中性文案）。 */
  const setAccountLabel = (
    accountLabel: string,
    authenticated?: boolean,
  ): void => {
    const next = String(accountLabel ?? '').trim();
    lastAccountLabel = next;
    if (typeof authenticated === 'boolean') {
      lastAuthenticated = authenticated;
    } else {
      // 未显式给 authenticated 时按邮箱推断：非空 = 已登录，显式清空 = 未登录。
      lastAuthenticated = Boolean(next);
    }
    paintQuotaBadge();
  };

  collapseButton.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    setCollapsed(!collapsed);
  });

  collapseTrigger.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    setCollapsed(false);
  });

  // 上下文胶囊：桌面鼠标点击打开「用量统计」Tab；触控无悬停设备点击稳定切换上下文卡片。
  contextBadge.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (isTouchLikeInteraction()) {
      togglePopoverForTouch('context');
      return;
    }
    hidePopover();
    hooks.onOpenConsole?.('usage');
  });

  // 缓存命中率胶囊：桌面鼠标点击打开「用量统计」Tab；触控无悬停设备点击稳定切换 Token 用量卡片。
  cacheBadge.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (isTouchLikeInteraction()) {
      togglePopoverForTouch('cache');
      return;
    }
    hidePopover();
    hooks.onOpenConsole?.('usage');
  });

  // 官方额度双环胶囊：**零气泡**。
  // 桌面鼠标点击与手机触屏轻点一律直达额度刷新（顺手收起已展开的上下文 / 缓存卡片），
  // 绝不再被悬浮卡片拦截，也绝不额外发起除刷新以外的任何请求。
  quotaBadge.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    hidePopover();
    hooks.onRefreshQuota?.();
  });

  // 「控制台」开关：已打开时直接关闭；未打开时按上次记忆页签打开（首次默认控制中心）。
  consoleToggleButton.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    hidePopover();
    hooks.onOpenConsole?.();
  });

  freshSessionButton.addEventListener('click', () => hooks.onFreshSession?.());
  modelSelect.addEventListener('change', () => {
    selectedModelForQuota = modelSelect.value;
    paintQuotaBadge();
    hooks.onSelectModel?.(modelSelect.value);
  });

  setContextUsage(null, null);
  setCacheUsage(null, null);
  paintQuotaBadge();
  setFreshSessionArmed(false);
  // 首屏先按默认（sticky / 无提醒 / 无热度样本）收口，绝不留任何半初始化外观；
  // 随后 HELLO 一到就由 setSessionPolicy / setSessionRefreshHint /
  // setCacheFreshness 覆盖成服务端真实状态。
  setSessionPolicy('sticky');
  setSessionRefreshHint(null);
  setCacheFreshness(null);
  setCollapsed(false);
  renderModelLoadingPlaceholder();
  // 首个自愈信号：bootAcpMode 在调用方把 root 插进挂载位之后会立即调用一次
  // ensureMounted()，届时才真正开始观察展开态父容器（绝不观察自身插入动作）。

  /**
   * 统一自愈入口（O(1) 检查，已挂载时零 DOM 写操作）。
   *
   * - 收起态：胶囊必须连接且位于可见 `.qr--buttons` 或 `#agy-acp-fallback-bar`；
   * - 展开态：状态栏根节点必须仍连接在文档中，否则原位插回 `#send_form` 之前。
   */
  const ensureMounted = (): void => {
    if (collapsed) {
      healCollapsedTrigger();
      return;
    }
    if (isNodeConnected(doc, root)) mountedOnce = true;
    reattachStatusBar();
    if (!hostObserver && mountedOnce) startHostObserver();
  };

  return {
    root,
    badge,
    contextBadge: contextBadge as unknown as HTMLElement,
    cacheBadge: cacheBadge as unknown as HTMLElement,
    quotaBadge: quotaBadge as unknown as HTMLElement,
    modelSelect,
    freshSessionButton,
    statelessBadge,
    freshnessPill,
    consoleToggleButton,
    collapseButton,
    collapseTrigger,
    popoverPortal,
    setStatusText: (text: string) => {
      currentStatusCode =
        text === ACP_STATUS_TEXT.generating
          ? 'generating'
          : text === ACP_STATUS_TEXT.connected
            ? 'connected'
            : 'ready';
      badge.dataset.acpStatus = currentStatusCode;
      badge.title = text + ' · ' + ACP_MODE_BADGE_TOOLTIP;
      if (collapsed) syncTriggerSummary();
    },
    setContextUsage,
    setCacheUsage,
    setQuotaState,
    setAccountLabel,
    setModelOptions: (
      models: ReadonlyArray<{ id: string; label: string }>,
      selected = '',
    ) => {
      const wanted = String(selected ?? '').trim();
      const seen = new Set<string>();
      const options: Array<{ value: string; label: string }> = [];
      for (const model of models ?? []) {
        const id = String(model?.id ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        options.push({ value: id, label: String(model?.label ?? '').trim() || id });
      }
      if (options.length === 0) {
        renderModelLoadingPlaceholder();
        return;
      }
      modelSelect.replaceChildren(
        ...options.map((option) => {
          const node = createNode(doc, 'option', undefined, option.label);
          node.value = option.value;
          return node;
        }),
      );
      modelSelect.disabled = false;
      modelSelect.title = ACP_MODEL_SELECT_TOOLTIP;
      modelSelect.value = seen.has(wanted) ? wanted : options[0]!.value;
      selectedModelForQuota = modelSelect.value;
      paintQuotaBadge();
    },
    setModelUnavailable: (options = {}) => {
      const savedModel = String(options?.selectedModel ?? '').trim();
      const reason = String(options?.reason ?? '').trim();
      // 有已保存值：保留真实模型 ID，只在文案上标注暂不可用（绝不伪造空值档位）。
      const placeholder = savedModel
        ? createNode(
            doc,
            'option',
            undefined,
            savedModel + ACP_MODEL_UNAVAILABLE_SUFFIX,
          )
        : createNode(doc, 'option', undefined, ACP_MODEL_UNAVAILABLE_LABEL);
      placeholder.value = savedModel;
      // 没有真实可选模型：占位项禁用且不可交互，但**绝不停留在加载文案**。
      placeholder.disabled = !savedModel;
      modelSelect.replaceChildren(placeholder);
      modelSelect.disabled = true;
      modelSelect.value = savedModel;
      modelSelect.title = reason || ACP_MODEL_UNAVAILABLE_TOOLTIP;
      selectedModelForQuota = savedModel;
      paintQuotaBadge();
    },
    setFreshSessionState,
    setFreshSessionArmed,
    setSessionRefreshHint,
    setSessionPolicy,
    setCacheFreshness,
    repaintCacheFreshness,
    setCollapsed,
    setPausedHidden,
    ensureMounted,
    cleanup: () => {
      hidePopover();
      // 暂停态类名必须一并摘除，避免热重载后状态栏被永久隐藏。
      root.classList.remove(ACP_PAUSED_HIDDEN_CLASS);
      doc.removeEventListener('keydown', onPopoverDocKeyDown);
      doc.removeEventListener('pointerdown', onPopoverDocDismiss);
      doc.removeEventListener('click', onPopoverDocDismiss);
      for (const badge of [contextBadge, cacheBadge]) {
        badge.removeEventListener('pointerdown', onBadgePointerDown);
      }
      popoverPortal.remove();
      stopQrObserver();
      stopHostObserver();
      collapseTrigger.remove();
      doc.getElementById(ACP_FALLBACK_BAR_ID)?.remove();
      root.remove();
    },
  };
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
    return { characterName, chatId, chatKey: buildAcpChatKey(characterName, chatId) };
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

/** 只读采集当前活跃 OpenAI 预设摘要（仅 id / name / contentHash，绝不修改 ST 状态）。 */
/** 纯 JS 双 32 位 FNV-1a 哈希（对宏展开后的精确正文去重，保留空白与换行）。 */
export function hashToolPromptExpandedContent(content: string): string {
  const text = typeof content === 'string' ? content : '';
  const prime = 0x01000193;
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h1 ^= text.charCodeAt(i);
    h1 = Math.imul(h1, prime) >>> 0;
  }
  let h2 = 0x9e3779b9;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    h2 ^= text.charCodeAt(i);
    h2 = Math.imul(h2, prime) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** 临发包宏展开同步的内存状态（按会话缓存模板 + 哈希去重）。 */
export interface ToolPromptMacroSyncState {
  hydratedChatKey: string | null;
  effectiveScope: PromptLayersScope;
  effectiveChatKey: string;
  enabledItems: ToolPromptItem[];
  lastSyncedHashes: Map<string, string>;
}

/** 创建空的临发包宏同步状态。 */
export function createToolPromptMacroSyncState(): ToolPromptMacroSyncState {
  return {
    hydratedChatKey: null,
    effectiveScope: 'global',
    effectiveChatKey: '',
    enabledItems: [],
    lastSyncedHashes: new Map<string, string>(),
  };
}

/** 控制台加载 / 保存 / 切换覆盖后刷新本地工具提示词模板缓存。 */
export function updateToolPromptMacroSyncCache(
  state: ToolPromptMacroSyncState,
  payload: AcpPromptLayersApiPayload | null | undefined,
): void {
  if (!payload || !payload.config) return;
  const isChatOverride =
    payload.scope === 'chat' &&
    payload.hasOverride === true &&
    typeof payload.chatKey === 'string' &&
    payload.chatKey.trim().length > 0;
  const nextScope: PromptLayersScope = isChatOverride ? 'chat' : 'global';
  const nextChatKey = isChatOverride ? payload.chatKey!.trim() : '';
  const nextEnabled = getEnabledToolPrompts(payload.config.toolPrompts);

  // 保存或切换后，重置本作用域哈希缓存中已变化/不存在的条目，确保下次发消息能重新核对。
  const scopePrefix = nextScope === 'chat' ? 'chat:' + nextChatKey + ':' : 'global:';
  for (const key of Array.from(state.lastSyncedHashes.keys())) {
    if (key.startsWith(scopePrefix)) {
      state.lastSyncedHashes.delete(key);
    }
  }
  state.hydratedChatKey =
    payload.scope === 'chat' && typeof payload.chatKey === 'string'
      ? payload.chatKey.trim()
      : '';
  state.effectiveScope = nextScope;
  state.effectiveChatKey = nextChatKey;
  state.enabledItems = nextEnabled.map((item) => ({ ...item }));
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

/**
 * 在 `CHAT_COMPLETION_SETTINGS_READY` 中按需展开工具提示词宏并哈希去重同步到服务端。
 *
 * 红线：
 * - 无启用条目时 0 网络请求；
 * - 展开结果哈希未变时 0 网络请求、0 磁盘写入；
 * - 任何失败一律静默降级，绝不阻塞正常发言，绝不输出提示词正文。
 */
export async function syncToolPromptsBeforeSend(options: {
  chatKey: string;
  client: Pick<BridgeClient, 'fetchPromptLayers' | 'syncAcpToolPrompts'>;
  substituteParams?: (text: string) => string;
  state: ToolPromptMacroSyncState;
}): Promise<{ syncedCount: number; skipped: boolean }> {
  const { client, state } = options;
  const chatKey = typeof options.chatKey === 'string' ? options.chatKey.trim() : '';
  try {
    if (state.hydratedChatKey !== chatKey) {
      const payload = await client.fetchPromptLayers(
        chatKey ? { scope: 'chat', chatKey } : undefined,
      );
      const isChatOverride =
        payload.scope === 'chat' &&
        payload.hasOverride === true &&
        typeof payload.chatKey === 'string' &&
        payload.chatKey.trim().length > 0;
      state.hydratedChatKey = chatKey;
      state.effectiveScope = isChatOverride ? 'chat' : 'global';
      state.effectiveChatKey = isChatOverride ? payload.chatKey!.trim() : '';
      state.enabledItems = getEnabledToolPrompts(payload.config.toolPrompts).map((item) => ({
        ...item,
      }));
    }

    if (state.enabledItems.length === 0) {
      return { syncedCount: 0, skipped: true };
    }

    const scopePrefix =
      state.effectiveScope === 'chat' && state.effectiveChatKey
        ? 'chat:' + state.effectiveChatKey + ':'
        : 'global:';

    const changedItems: Array<{ id: string; content: string }> = [];
    const pendingHashes: Array<[string, string]> = [];

    for (const item of state.enabledItems) {
      let expanded = item.content;
      if (typeof options.substituteParams === 'function') {
        try {
          expanded = options.substituteParams(item.content);
        } catch {
          expanded = item.content;
        }
      }
      if (typeof expanded !== 'string' || expanded.trim().length === 0) {
        expanded = item.content;
      }
      const hashKey = scopePrefix + item.id;
      const nextHash = hashToolPromptExpandedContent(expanded);
      if (state.lastSyncedHashes.get(hashKey) === nextHash) {
        continue;
      }
      changedItems.push({ id: item.id, content: expanded });
      pendingHashes.push([hashKey, nextHash]);
    }

    if (changedItems.length === 0) {
      return { syncedCount: 0, skipped: true };
    }

    await client.syncAcpToolPrompts({
      scope: state.effectiveScope,
      ...(state.effectiveChatKey ? { chatKey: state.effectiveChatKey } : {}),
      items: changedItems,
    });

    for (const [hashKey, nextHash] of pendingHashes) {
      state.lastSyncedHashes.set(hashKey, nextHash);
    }
    return { syncedCount: changedItems.length, skipped: false };
  } catch {
    return { syncedCount: 0, skipped: true };
  }
}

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
    if (!generationStarted && !chatChanged) return null;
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

/** 首跳分叉的引擎模式快照（缺字段一律按 safe 收口）。 */
export interface BootEngineModeInfo {
  engineMode: 'acp' | 'safe';
  lockedByEnv: boolean;
  acpAvailable: boolean;
  /** 本机是否检测到可用的 Launcher（决定「重启服务」入口是否可用）。 */
  canRestartService: boolean;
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

  /* ---------------- 1) 自动绑定 ST Custom OpenAI 端点 ---------------- */
  /**
   * 读取 ST 当前内存态的 `custom_url`（只读；缺失 / 非字符串一律空串）。
   *
   * 绝不写盘、绝不改 ST 配置对象：本函数只用于判定是否需要同步一次。
   */
  const readStCustomUrl = (): string => {
    try {
      const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
        ?.SillyTavern?.getContext?.();
      const settings = ctx?.chatCompletionSettings ?? ctx?.oai_settings;
      return typeof settings?.custom_url === 'string' ? settings.custom_url : '';
    } catch {
      return '';
    }
  };

  /**
   * 本插件 Bridge `/v1` 端点存在时，静默补一次 ST 官方 API 连接（#1）。
   *
   * 背景：Windows 裸机实测发现，全新酒馆冷启动时 `ensureBound()` 已经把
   * `custom_url` / Key / 模型全部填好，却没有像安全模式那样点一次官方
   * `Connect`，于是界面长期停在 `🔴 No connection...`，人类被迫手点红插头。
   *
   * 红线（防误触）：
   * 1. 只有当前 `custom_url` **确实指向本插件**（{@link isAcpBridgeCustomUrl}）
   *    时才允许代点 Connect；任何第三方端点一律原样保留，绝不替用户连接别人的服务；
   * 2. 已绿灯（`isApiConnected()`）时只做一次零成本判定，绝不重复点击；
   * 3. 任何异常（DOM 未就绪 / 宿主拒绝点击）一律吞掉，绝不阻断主启动链路；
   * 4. 纯按需单次调用，绝不引入任何定时轮询。
   *
   * @param viaProfile 本轮是否刚经 Connection Profile 激活（存在重放 `/preset` 风险）。
   */
  const ensureBridgeApiConnected = async (
    viaProfile: boolean,
  ): Promise<boolean> => {
    try {
      if (!isAcpBridgeCustomUrl(readStCustomUrl())) return false;
      if (isApiConnected()) return true;
      // Profile 激活刚重放过 `applyConnectionProfile()` 时先让出一拍：
      // 等 ST 把新的 custom_url 真正写进 DOM 之后再点，避免探测到旧端点。
      if (viaProfile) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (disposed) return false;
        if (!isAcpBridgeCustomUrl(readStCustomUrl())) return false;
      }
      return (await ensureApiConnected(5_000)) === true;
    } catch {
      // 自动连接是纯体验增强：任何失败都静默收口，绝不影响聊天主链路。
      return false;
    }
  };

  /**
   * 把**本插件**的旧端口 `custom_url` 对齐到最新地址（#10 无缝迁移）。
   *
   * 红线：`shouldRewriteAcpBridgeCustomUrl` 已保证只改写指向本插件的 URL；
   * 任何第三方端点一律原样保留。失败静默忽略，绝不阻断聊天主链路。
   *
   * #1：改写成功后立即补一次静默自动连接 —— 端口迁移会把酒馆重置成
   * `No connection`，不补这一下人类同样会被迫手点 Connect。
   */
  const applyActiveBridgeCustomUrl = async (nextUrl: string): Promise<boolean> => {
    const target = normalizeBridgeV1Url(nextUrl);
    if (!target) return false;
    if (!shouldRewriteAcpBridgeCustomUrl(readStCustomUrl(), target)) return false;
    try {
      await applyBridgeSettings({
        bridgeV1Url: target,
        bridgeModel: readStBridgeModel(),
      });
    } catch {
      return false;
    }
    // 先完成改写再自动连接：`readStCustomUrl()` 此时已指向最新端口，
    // 红线校验天然只对本插件端点生效。
    await ensureBridgeApiConnected(false);
    return true;
  };

  /** 读取 ST 内存态的 `custom_model`（只读；缺失回空串，由调用方决定写入策略）。 */
  const readStBridgeModel = (): string => {
    try {
      const ctx = (globalThis as unknown as { SillyTavern?: { getContext?: () => any } })
        ?.SillyTavern?.getContext?.();
      const settings = ctx?.chatCompletionSettings ?? ctx?.oai_settings;
      return typeof settings?.custom_model === 'string' ? settings.custom_model : '';
    } catch {
      return '';
    }
  };

  /**
   * 当前真实生效的 Bridge `/v1` 地址（#10）。
   *
   * 来源优先级：`GET /ui/acp/status` 的 `bridgeV1Url` → `POST /ui/auto-bind` 的
   * `bridgeV1Url`。拿到后：`CHAT_COMPLETION_SETTINGS_READY` 只改写**本插件**的
   * 旧端口 URL，第三方 `custom_url` 一律原样保留。
   */
  let activeBridgeV1Url = '';

  /** 记住最新地址（只接受非空字符串，空值绝不覆盖已知地址）。 */
  const rememberActiveBridgeV1Url = (rawUrl: unknown): void => {
    const next = normalizeBridgeV1Url(rawUrl);
    if (!next) return;
    activeBridgeV1Url = next;
  };

  /**
   * 自动绑定 ST Custom OpenAI 端点（幂等）。
   *
   * 启动时先跑一次；若首次因酒馆尚未装配完成而失败，`APP_READY` 落地后再补跑
   * 一次，确保用户零手动配置即可直接聊天。
   *
   * @returns 是否真正完成了端点绑定。
   */
  let bound = false;
  const ensureBound = async (): Promise<boolean> => {
    if (bound) return true;
    let activatedProfile = false;
    try {
      const auto = await client.autoBind();
      rememberActiveBridgeV1Url(auto.bridgeV1Url);
      if (auto.ok && auto.bridgeV1Url) {
        const binding: BridgeBinding = {
          bridgeV1Url: activeBridgeV1Url || auto.bridgeV1Url,
          bridgeModel: auto.bridgeModel,
          ...(auto.bridgeSecretId ? { bridgeSecretId: auto.bridgeSecretId } : {}),
        };
        ensureBridgeConnectionProfile(binding, auto.previousActiveSecretId ?? null);
        await activateBridgeConnectionProfile(binding, auto.previousActiveSecretId ?? null);
        bound = true;
        activatedProfile = true;
      }
      // #10：启动拉取 /ui/acp/status 记住最新地址，并把旧端口的 custom_url 无缝对齐。
      try {
        const status = await client.getAcpPluginStatus();
        rememberActiveBridgeV1Url(status?.bridgeV1Url);
      } catch {
        // 旧服务端没有该端点：忽略。
      }
      let rewrote = false;
      if (shouldRewriteAcpBridgeCustomUrl(readStCustomUrl(), activeBridgeV1Url)) {
        rewrote = await applyActiveBridgeCustomUrl(activeBridgeV1Url);
      }
      // #1：绑定 + 对齐完成后**自动连接**，彻底省掉人类手点红插头里的 Connect。
      // 冷启动（rewrote === true）与常规绑定（activatedProfile === true）各补一次；
      // 已绿灯 / 第三方端点 / 已改写路径内部已连好时，这里都只做零成本判定。
      if (rewrote || activatedProfile) {
        await ensureBridgeApiConnected(activatedProfile);
      }
    } catch {
      // 端点绑定失败时仍继续挂载状态栏：原生直聊不受影响，用户可手动切配置。
    }
    return bound;
  };
  await ensureBound();

  /* ---------------- 2) 挂载独立 ACP 状态栏 + 「用量与控制台」弹窗 ---------------- */
  const lockedByEnv = deps.lockedByEnv === true;
  const canRestartService = deps.canRestartService === true;

  /**
   * 「用量与控制台」弹窗（3-Tab）。
   *
   * 缓存命中率、说明文案、切换安全模式、重启服务与会话 ID 详情全部收进这里；
   * 外部极简状态栏只保留 5 项核心元素。
   */
  let consoleModal: ConsoleModalHandle | null = null;
  let promptInspector: PromptInspectorHandle | null = null;
  /** 登录 / 重连后模型补拉的账号去重键（空串 = 尚未补拉过）。 */
  let lastAuthModelRefreshKey = '';

  /**
   * 登录成功 / 重连 ACP 成功之后的**单次**模型补拉（同一账号去重）。
   *
   * 红线：
   * - 只在账号真的可用（本次回调已带回账号名）时触发，登出 / 取消绝不打请求；
   * - 纯按需单次请求 + 同账号去重，**绝不 setInterval 轮询**；
   * - 任何失败静默收口，绝不影响状态栏额度胶囊早已完成的账号同步。
   */
  async function refreshModelsAfterAuth(accountLabel: string): Promise<void> {
    const label = String(accountLabel ?? '').trim();
    if (disposed || !label) return;
    if (label === lastAuthModelRefreshKey) return;
    lastAuthModelRefreshKey = label;
    try {
      await refreshModels();
    } catch {
      // 模型补拉失败绝不影响登录成功的主链路。
    }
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
        consoleModal?.open(tab);
      },
    });
    consoleModal = createConsoleModal({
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
        void promptInspector.open({
          ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(opts?.chatKey ? { chatKey: opts.chatKey } : {}),
        });
      },
      // 网页登录 / 账号刷新 / 重连 ACP 成功之后：状态栏额度胶囊 tooltip 立即同步账号。
      onAccountLabelChange: (opts) => {
        statusBar?.setAccountLabel(opts.accountLabel, opts.authenticated);
        if (opts.quota) statusBar?.setQuotaState(opts.quota, { loading: false });
        // 刚完成登录 / 重连后模型列表通常才真正可用：按需补拉一次，
        // 让下拉框立刻从「暂不可用」恢复成真实模型（依旧零轮询）。
        void refreshModelsAfterAuth(opts.accountLabel);
        // #1：网页登录成功 / 手动重连 ACP 成功后，顺手补一次静默自动连接。
        // 红线不变：只有 custom_url 仍指向本插件且尚未绿灯时才会真正点击。
        void ensureBridgeApiConnected(false);
      },
    });
  }

  let statusBar: AcpStatusBarHandle | null = null;
  if (doc) {
    statusBar = mountAcpStatusBar(doc, {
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
    if (consoleModal) doc.body.append(consoleModal.root as HTMLElement);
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
      statusBar?.setPausedHidden(hidden);
    } catch {
      // 状态栏显隐失败绝不影响菜单本身。
    }
  };

  const extensionMenu: ExtensionMenuHandle | null = doc
    ? mountExtensionMenu({
        document: doc,
        ...(win ? { toast } : {}),
        fetchHealthInfo: () => client.fetchHealthInfo(),
        onPause: async (): Promise<boolean> => {
          const res = await client.pauseBridge();
          if (!res.ok) {
            toast(ACP_PAUSE_FAILED_TEXT);
            return false;
          }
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
          applyPausedUi(false);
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
  const debounce = createHumanIntentDebouncer();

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
    armedAt: number;
  }
  let pendingMainTurn: PendingMainTurn | null = null;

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
    const res = await client.postHumanIntent({
      ...payload,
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
      // 0) #10：`custom_url` 仍是本插件旧端口时，当轮就地改写成最新地址。
      //    红线：只改写确实指向本插件的 URL，任何第三方端点一律原样保留。
      if (
        !disposed &&
        activeBridgeV1Url &&
        shouldRewriteAcpBridgeCustomUrl(generateData?.custom_url, activeBridgeV1Url)
      ) {
        generateData.custom_url = activeBridgeV1Url;
        void applyActiveBridgeCustomUrl(activeBridgeV1Url);
      }
      // 1) 正向白名单：非本插件桥接端点 / 非 custom 源 / quiet / 带 tools[] 一律不贴签。
      if (disposed || !isAllowedMainChatSettingsPayload(generateData)) return;

      // 2) 本地待签状态必须存在且未超过 3 分钟有效期。
      const armed = pendingMainTurn;
      if (!armed || Date.now() - armed.armedAt > ACP_PENDING_MAIN_TURN_TTL_MS) {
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
      const chatKey = (currentChatKey() || armed.chatKey).trim();
      const presetSnapshot = readStPresetSnapshot();
      const swiped = armed.swiped || normalizedType === 'swipe';
      const isContinue = armed.isContinue || normalizedType === 'continue';
      const payload: HumanIntentRequest = {
        chatKey,
        type: normalizedType as HumanIntentRequest['type'],
        quiet: false,
        ...(swiped ? { swiped: true } : {}),
        ...(isContinue ? { isContinue: true } : {}),
        ...(presetSnapshot ? { presetSnapshot } : {}),
      };

      // 4b) 按需工具提示词临发包宏展开同步（哈希未变时 0 请求；失败静默降级绝不阻塞）。
      await syncToolPromptsBeforeSend({
        chatKey,
        client,
        substituteParams: readStSubstituteParams(),
        state: toolPromptSyncState,
      });
      if (disposed) return;

      // 5) 现场签发（票据明文只在此处短暂存在，绝不打印）。
      const resp = await client.postHumanIntent(payload);
      if (disposed) return;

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
      if (stuck && consumed && !disposed) {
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
  let generating = false;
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
      if (busy) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
      button.dataset.busy = busy ? 'true' : 'false';
    } catch {
      // 任何 DOM 异常都绝不影响状态栏主链路。
    }
  };

  const paintStatus = (): void => {
    const label = formatAcpStatusText({ connected, generating, sseOpen, sawConnection });
    statusBar?.setStatusText(label);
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
    if (disposed) return;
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

  const onStatusPayload = (payload: unknown): void => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const raw = payload as Record<string, unknown>;
    if (typeof raw.acpConnected === 'boolean') connected = raw.acpConnected;
    // 服务端下发的实际字段是 `busy`（见 ACP 状态载荷构造器）；`generating` 是
    // 旧口径的兼容字段。优先读 `busy`，否则状态胶囊永远切不到「ACP 生成中」。
    const busyField =
      typeof raw.busy === 'boolean' ? raw.busy : raw.generating;
    if (typeof busyField === 'boolean') {
      const wasGenerating = generating;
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
    if ('accountLabel' in raw || 'authenticated' in raw) {
      const label = typeof raw.accountLabel === 'string' ? raw.accountLabel.trim() : '';
      const isAuthed = resolveAuthStatusAuthenticated({
        authenticated: typeof raw.authenticated === 'boolean' ? raw.authenticated : undefined,
        accountLabel: label,
        quota:
          'officialQuota' in raw && raw.officialQuota
            ? normalizeOfficialQuotaSnapshot(raw.officialQuota)
            : null,
      });
      statusBar?.setAccountLabel(label, isAuthed);
      consoleModal?.updateState({ accountLabel: label, authenticated: isAuthed });
      if (typeof raw.accountCooldownRemainingSec === 'number') {
        consoleModal?.updateState({
          accountRefreshCooldownSec: Math.max(0, Math.trunc(raw.accountCooldownRemainingSec)),
        });
      }
    }
    if (typeof raw.canRestartService === 'boolean') {
      consoleModal?.updateState({ canRestartService: raw.canRestartService });
    }
    if (typeof raw.selectedModel === 'string') {
      syncSelectedModel(raw.selectedModel);
      statusBar?.setQuotaState(undefined, { selectedModel: raw.selectedModel });
      consoleModal?.updateState({ selectedModel: raw.selectedModel });
    }
    paintStatus();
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
    onStatusPayload(payload);
    paintStatus();
    void refreshModels();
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
    if (disposed) return;
    const event = normalizeModelsUpdatedEvent(payload);
    if (event.models.length === 0) return;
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
      chatKey: identity.chatKey,
      chatId: identity.chatId,
      characterName: identity.characterName,
    });
    return true;
  };

  /* 4b) CHAT_CHANGED：同步当前活跃聊天 */
  if (stSource?.on && stSource.chatChanged) {
    stSource.on(stSource.chatChanged, () => {
      clearFreshSessionArm();
      syncCurrentActiveChat();
      // O(1) 兜底：切聊天常伴随第三方扩展刷新快捷回复栏。
      statusBar?.ensureMounted?.();
    });
  }

  /* 4c) APP_READY：酒馆真正装配完成后再补一次身份同步与绑定复检 */
  const appReady = String(readStEventTypes()?.APP_READY ?? '');
  if (stSource?.on && appReady) {
    stSource.on(appReady, () => {
      // 两件事都必须幂等：身份未变时重复 POST 由服务端就地覆盖；
      // 端点已绑定时 `ensureBound()` 直接早退，绝不重复激活 Profile。
      syncCurrentActiveChat();
      void ensureBound();
    });
  }

  /* ---------------- 5) 状态栏交互实现 ---------------- */
  let quotaRefreshing = false;
  /** 官方额度刷新的本地冷却截止时间戳（只做点击拦截，绝不常驻倒计时）。 */
  let quotaCooldownUntil = 0;

  async function onRefreshOfficialQuota(): Promise<void> {
    if (quotaRefreshing || disposed) return;
    // 红线：冷却期内点击一律前端拦截，绝不发起任何网络请求，只短时 Toast 一次。
    if (Date.now() < quotaCooldownUntil) {
      toast(ACP_QUOTA_COOLDOWN_HINT_TEXT);
      return;
    }
    quotaRefreshing = true;
    statusBar?.setQuotaState(undefined, { loading: true });
    try {
      const res = await client.refreshAcpQuota();
      if (disposed) return;
      // 刷新额度同时带回当前登录账号：额度胶囊 tooltip 与控制台额度卡片一起更新。
      const label = typeof res.accountLabel === 'string' ? res.accountLabel.trim() : '';
      const authenticated =
        typeof res.authenticated === 'boolean' ? res.authenticated : Boolean(label);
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
        // #4：账号资格类错误码必须给出可执行的清晰文案（其余代码保持既有文案）。
        const reason =
          code === OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE
            ? ACP_QUOTA_NOT_ELIGIBLE_TEXT
            : code === OFFICIAL_QUOTA_NOT_SIGNED_IN
              ? ACP_QUOTA_NOT_SIGNED_IN_TEXT
              : code === 'OFFICIAL_QUOTA_TIMEOUT'
                ? '获取官方额度超时，请稍后重试'
                : code === 'OFFICIAL_QUOTA_UNAVAILABLE' || code === 'ENOENT'
                  ? '未找到 agy CLI，请确认已安装'
                  : '获取官方剩余额度失败，请稍后重试';
        toast(reason);
      } else if (res.cooldown) {
        // 本地未记录冷却但服务端拦截：同步本地截止时间并给出同一条短提示。
        if (Date.now() >= quotaCooldownUntil) {
          quotaCooldownUntil = Date.now() + ACP_QUOTA_COOLDOWN_FALLBACK_SEC * 1000;
        }
        toast(ACP_QUOTA_COOLDOWN_HINT_TEXT);
      }
    } catch {
      if (!disposed) {
        statusBar?.setQuotaState(undefined, { loading: false });
        toast('获取官方剩余额度失败，请稍后重试');
      }
    } finally {
      quotaRefreshing = false;
      if (!disposed) statusBar?.setQuotaState(undefined, { loading: false });
    }
  }

  /**
   * 按需拉取一次模型列表并渲染状态栏下拉框。
   *
   * 红线：**纯按需单次请求**（启动 / HELLO / 登录成功 / 重连 ACP / 恢复桥接），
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
    let response: AcpUsageDashboardResponse;
    try {
      response = await client.getAcpUsageDashboard('today');
    } catch {
      return;
    }
    if (disposed) return;
    const label = String(response.accountLabel ?? '').trim();
    const authenticated = resolveAuthStatusAuthenticated(response);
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
    // 正常进入且尚未拿到本次响应前：若浏览器本地有上次缓存，先立即渲染供用户正常查看与选型。
    if (displayedModels.length === 0) {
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
      if (!disposed && displayedModels.length === 0) {
        statusBar?.setModelUnavailable?.({});
      }
      return;
    }
    if (disposed) return;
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
      // Batch 2·5：手动换新后一次性立刻保活的预约必须就地复位，
      // 绝不让旧会话的「已预约」状态残留在新会话的按钮上。
      consoleModal?.updateState({ keepAlivePendingOnce: false });
      clearFreshnessTick();
      statusBar?.setSessionRefreshHint?.(null);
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
      const health = await client.fetchHealthInfo();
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
    consoleModal,
    promptInspector,
    extensionMenu,
  };
}
