/**
 * 「用量与控制台」独立弹窗（4-Tab，深色毛玻璃风格）。
 *
 * 设计要点：
 * 1. 纯原生 DOM + 纯原生 <svg> 面积折线图 —— 零第三方图表库、零 node:* 导入；
 * 2. 零 window.confirm / window.alert：危险操作一律「5 秒原地二次点击确认」；
 * 3. 零后台轮询：官方额度只在人类手动点击「刷新额度」时单次请求，
 *    用量看板只在打开弹窗 / 切换 Tab / 切换周期时单次请求，
 *    诊断日志只在切到该 Tab / 点击「刷新」/ 清空后单次请求；
 * 4. 用户可见文案零方位词；
 * 5. 所有动态文本一律走 textContent，绝不用 innerHTML 拼接日志 / 错误文本。
 *
 * 这里导出的纯格式化函数全部无副作用，便于单测直调。
 */
import type { BridgeClient } from './bridge-client.js';
import { EXTENSION_UI_VERSION } from './extension-menu.js';
import {
  ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS,
  ACP_KEEP_ALIVE_INTERVAL_MAX,
  ACP_KEEP_ALIVE_INTERVAL_MIN,
  ACP_KEEP_ALIVE_TEXT_MAX_LENGTH,
  clampAcpKeepAliveIntervalTurns,
  createDefaultAcpKeepAliveConfig,
  createEmptyAcpAuthStatus,
  normalizeAcpContextUsage,
  formatOfficialQuotaErrorText,
  normalizeAcpKeepAliveConfig,
  normalizeAcpLogsClearResponse,
  normalizeAcpLogsResponse,
  normalizeAcpSessionPolicy,
  resolveAuthStatusAuthenticated,
  type AcpAuthFlowState,
  type AcpAuthStatusResponse,
  type AcpContextUsage,
  type AcpDiagnosticLogEntry,
  type AcpKeepAliveConfig,
  type AcpKeepAliveMode,
  type AcpKeepAliveNowRequest,
  type AcpKeepAliveNowResponse,
  type AcpLogsResponse,
  type AcpSessionPolicy,
  type AcpUsageDashboardResponse,
  type AcpUsageLedgerRecord,
  type AcpUsagePeriod,
  type AcpUsageRankItem,
  type AcpUsageSummary,
  type AcpUsageTrendBucket,
  type OfficialQuotaPool,
  type OfficialQuotaSnapshot,
  type OfficialQuotaWindow,
  type LanAccessAuthMode,
  type LanAccessStatusResponse,
  type LanAccessUpdateRequest,
  type LanAccessUpdateResponse,
  type RestartServiceResponse,
} from './bridge-client.js';
import { ACP_MODE_NOTICE_TEXT, ENGINE_MODE_CONFIRM_NOTICE_TEXT } from './ui-lock.js';
import { beginCopyText } from './clipboard.js';

/* ------------------------------------------------------------------ *
 * 节点 ID 与文案常量（全部零方位词）
 * ------------------------------------------------------------------ */

/** 弹窗遮罩层根节点 ID。 */
export const CONSOLE_MODAL_BACKDROP_ID = 'agy-console-modal-backdrop';
/** 弹窗内容面板 ID。 */
export const CONSOLE_MODAL_ID = 'agy-console-modal';
/** 外部状态栏「控制台」开关按钮 ID（ACP 分支与安全模式共用同一枚按钮）。 */
export const CONSOLE_TOGGLE_BUTTON_ID = 'agy-console-toggle-btn';
/** 外部状态栏「控制台」按钮文案。 */
export const CONSOLE_TOGGLE_BUTTON_TEXT = '控制台';
/** 外部状态栏「控制台」按钮 tooltip。 */
export const CONSOLE_TOGGLE_BUTTON_TOOLTIP =
  '打开「用量与控制台」（用量统计 / 调用明细 / 控制中心 / 诊断日志）';
/** 外部状态栏上下文百分比胶囊 ID。 */
export const ACP_CONTEXT_BADGE_ID = 'agy-acp-context-badge';

/** 弹窗标题。 */
export const CONSOLE_MODAL_TITLE = '用量与控制台';
/** 弹窗关闭按钮文案。 */
export const CONSOLE_CLOSE_BUTTON_TEXT = '×';
/** 关闭按钮 tooltip。 */
export const CONSOLE_CLOSE_BUTTON_TOOLTIP = '关闭「用量与控制台」';

/** 4 个 Tab 的标识。 */
export type ConsoleTab = 'usage' | 'details' | 'control' | 'logs';

/** Tab 文案表（顺序即导航栏渲染顺序）。 */
export const CONSOLE_TAB_LABELS = {
  usage: '用量统计',
  details: '调用明细',
  control: '控制中心',
  logs: '诊断日志',
} as const;

/** 周期切换胶囊文案。 */
export const CONSOLE_PERIOD_LABELS = {
  today: '今天',
  '7d': '7天',
  '30d': '30天',
  all: '全部',
} as const;

/** 排行维度文案。 */
export const CONSOLE_RANK_KIND_LABELS = {
  model: '模型排行',
  chat: '会话排行',
} as const;

/** 排行排序维度文案（零费用排序）。 */
export const CONSOLE_RANK_SORT_LABELS = {
  tokens: 'Token',
  speed: '均速',
  calls: '调用次数',
} as const;

/** 排行维度与排序维度类型。 */
export type ConsoleRankKind = keyof typeof CONSOLE_RANK_KIND_LABELS;
export type ConsoleRankSort = keyof typeof CONSOLE_RANK_SORT_LABELS;

/** 官方额度卡片标题。 */
export const CONSOLE_QUOTA_TITLE = '官方剩余额度';
/** 官方额度刷新按钮文案（仅为外部兼容导出，刷新入口已迁至状态栏双环胶囊）。 */
export const CONSOLE_QUOTA_REFRESH_TEXT = '刷新额度';
/** 官方额度未获取时的精简占位文案。 */
export const CONSOLE_QUOTA_EMPTY_HINT = '';
/** 官方额度获取中提示。 */
export const CONSOLE_QUOTA_LOADING_TEXT = '正在获取官方剩余额度…';
/** 「刷新额度」按钮的获取中文案。 */
export const CONSOLE_QUOTA_BUSY_TEXT = '获取中…';
/**
 * 冷却期内再次点击刷新时的一次性短提示（约 2.8 秒后自动隐藏）。
 *
 * 说明：控制台不再常驻倒计时 / 不再禁用按钮，只在人类强行重复点击的瞬间
 * 温和提示一次冷却窗口长度；文案严格固定，绝不含剩余秒数拼接。
 */
export const CONSOLE_QUOTA_COOLDOWN_HINT_TEXT = '30秒后可再次查询';
/** 短提示的自动隐藏时长（毫秒）。 */
export const CONSOLE_COOLDOWN_HINT_MS = 2800;
/**
 * 官方额度刷新的本地冷却兜底窗口（秒）。
 *
 * 服务端未下发剩余秒数时按此起步，保证「冷却期内点击绝不发请求」的严格防连点；
 * 它只参与点击拦截判定，绝不渲染成任何常驻倒计时。
 */
export const CONSOLE_QUOTA_REFRESH_COOLDOWN_SEC = 30;
/** 额度窗口缺失时的占位文案。 */
export const CONSOLE_QUOTA_NO_DATA_TEXT = '-';
/** 未消耗时的占位文案（绝不显示 1970 年）。 */
export const CONSOLE_QUOTA_UNUSED_TEXT = '未消耗 / 满额';
/** 已到达重置时间的文案。 */
export const CONSOLE_QUOTA_REACHED_TEXT = '已到达重置时间';

/** 「重启服务」按钮文案。 */
export const CONSOLE_RESTART_TEXT = '重启服务';
/** 「重启服务」第 1 击后的原地确认文案前缀（后缀为剩余秒数）。 */
export const CONSOLE_RESTART_ARMED_TEXT = '确认重启？';
/** 无本机 Launcher 时的禁用原因文案。 */
export const CONSOLE_RESTART_UNSUPPORTED_TEXT =
  '未检测到本机 Launcher，暂不支持在此重启';
/** 重启进行中的提示文案。 */
export const CONSOLE_RESTART_BUSY_TEXT = '正在重启服务…';
/** 重启完成后（SSE 重连收到新 HELLO）的恢复提示。 */
export const CONSOLE_RESTART_READY_TEXT = '服务已重启就绪';

/** 「清空本地统计」按钮文案。 */
export const CONSOLE_CLEAR_USAGE_TEXT = '清空本地统计';
/** 「清空本地统计」第 1 击后的原地确认文案前缀。 */
export const CONSOLE_CLEAR_USAGE_ARMED_TEXT = '确认清空？';

/** 5 秒原地二次点击确认窗口（毫秒）。 */
export const CONSOLE_CONFIRM_WINDOW_MS = 5_000;

/** ACP 模式下切换回安全模式的按钮文案。 */
export const CONSOLE_SWITCH_SAFE_TEXT = '切换安全模式';
/** 安全模式下切换至 ACP 模式的按钮文案。 */
export const CONSOLE_SWITCH_ACP_TEXT = '切换 ACP 模式';
/** 安全模式切换风险确认条的确认按钮文案。 */
export const CONSOLE_SWITCH_ACP_CONFIRM_TEXT = '确认切换 ACP';
/** 安全模式切换风险确认条的取消按钮文案。 */
export const CONSOLE_SWITCH_CANCEL_TEXT = '取消';

/** 引擎模式被环境变量锁定时的提示（零方位词）。 */
export const CONSOLE_ENV_LOCKED_TEXT =
  '当前模式已由环境变量锁定，暂不支持在界面切换';

/** 趋势图空数据占位文案。 */
export const CONSOLE_TREND_EMPTY_TEXT =
  '还没有可展示的用量趋势，开始聊天后自动统计';

/** 明细表空数据占位文案。 */
export const CONSOLE_DETAILS_EMPTY_TEXT =
  '还没有调用明细，发起一次对话后自动记录';
/** 明细表首次读取中的提示文案。 */
export const CONSOLE_DETAILS_LOADING_TEXT = '正在读取调用明细…';

/** 明细行可点击查看提示词的 tooltip（零方位词）。 */
export const CONSOLE_DETAILS_INSPECT_TOOLTIP = '点击查看本轮提示词原文';

/** 「调用明细」对话筛选下拉的首项文案（空串值 = 全部对话）。 */
export const CONSOLE_DETAILS_FILTER_ALL_LABEL = '全部对话';
/** 「调用明细」按酒馆对话筛选的游戏内标签。 */
export const CONSOLE_DETAILS_FILTER_LABEL = '对话';
/** 「调用明细」按酒馆对话筛选的无障碍名称。 */
export const CONSOLE_DETAILS_FILTER_ARIA = '按酒馆对话筛选';
/** 「调用明细」筛选后零结果的温和空提示。 */
export const CONSOLE_DETAILS_FILTER_EMPTY_TEXT =
  '当前筛选下没有调用明细，切换为「全部对话」即可查看全部记录';

/** 边缘收起标签节点 ID。 */
export const CONSOLE_MODAL_DOCK_ID = 'agy-console-modal-dock';
/** 标题栏收边按钮 tooltip（绝不出现「收边」二字之外的方位词）。 */
export const CONSOLE_DOCK_TOOLTIP = '收起到浏览器边缘';
/** 边缘收起标签展开 tooltip。 */
export const CONSOLE_UNDOCK_TOOLTIP = '展开「用量与控制台」';
/** 边缘收起标签展示短标题。 */
export const CONSOLE_DOCK_TAB_LABEL = '控制台';

/** 弹窗最小宽度（像素）。 */
export const CONSOLE_MODAL_MIN_WIDTH = 520;
/** 弹窗最小高度（像素）。 */
export const CONSOLE_MODAL_MIN_HEIGHT = 420;
/** 弹窗默认宽度（像素，7 列明细完整铺开）。 */
export const CONSOLE_MODAL_DEFAULT_WIDTH = 760;
/** 弹窗默认高度（像素）。 */
export const CONSOLE_MODAL_DEFAULT_HEIGHT = 680;
/** 视口边缘保留的安全留白（像素）。 */
export const CONSOLE_VIEWPORT_GUTTER = 16;

/** 控制中心「兼容 assistant 续写预填」开关卡片的开关节点 ID。 */
export const CONSOLE_PREFILL_COMPAT_TOGGLE_ID = 'agy-console-prefill-compat-toggle';
/** 控制中心「兼容 assistant 续写预填」开关标题。 */
export const CONSOLE_PREFILL_COMPAT_TITLE = '兼容 assistant 续写预填';
/** 控制中心「兼容 assistant 续写预填」开关说明。 */
export const CONSOLE_PREFILL_COMPAT_DESCRIPTION =
  '开启后自动剥离预设末尾的 assistant 预填楼层，避免增量引擎误判历史分叉（默认关闭）';
/** 开关保存中的提示文案。 */
export const CONSOLE_PREFILL_COMPAT_SAVING_TEXT = '正在保存…';
/** 开关保存失败后的提示文案。 */
export const CONSOLE_PREFILL_COMPAT_SAVE_FAILED_TEXT =
  '偏好保存失败，已恢复原状态，请稍后重试';

/* ------------------------------------------------------------------ *
 * Batch 2：「会话保鲜策略 / 长对话预设保活」文案与动作常量
 *（全部零方位词、零原生确认框、零预填规则）
 * ------------------------------------------------------------------ */

/** 会话保鲜策略卡片标题。 */
export const CONSOLE_SESSION_POLICY_CARD_TITLE = '会话保鲜策略';
/** 会话保鲜策略三档的展示文案（顺序即渲染顺序）。 */
export const CONSOLE_SESSION_POLICY_LABELS: ReadonlyArray<{
  value: AcpSessionPolicy;
  label: string;
}> = Object.freeze([
  { value: 'sticky', label: '常规增量（推荐）' },
  { value: 'auto_clean', label: '大改自动洗白' },
  { value: 'stateless', label: '每轮无状态（实验）' },
]);
/** 三档各自的简明说明（切换后随档位更新，零方位词）。 */
export const CONSOLE_SESSION_POLICY_DESCRIPTIONS: Readonly<
  Record<AcpSessionPolicy, string>
> = Object.freeze({
  sticky: '保持 1:1 有状态增量，仅在检测到明显分歧时温和提醒换新，绝不自动换新。',
  auto_clean:
    '平时同样走有状态增量，仅在命中实质脏改时于下一轮发送前自动重建成全新会话。',
  stateless:
    '每轮都新建会话并全量发送，放弃前缀缓存；耗额与首字延迟都会明显上升。',
});
/** 会话保鲜分段按钮的 data-agy-action。 */
export const CONSOLE_SESSION_POLICY_ACTION = 'set-session-policy';
/** 「每轮无状态（实验）」的 5 秒原地二次确认警示文案。 */
export const CONSOLE_STATELESS_CONFIRM_TEXT =
  '开启后每轮都会新建会话并全量发送，将放弃前缀缓存、显著增加配额消耗与首字延迟，且高频新建会话存在风控风险。5 秒内再次点击确认开启';
/** 二次确认窗口（毫秒，与既有原位二次点击确认一致）。 */
export const CONSOLE_STATELESS_CONFIRM_WINDOW_MS = 5_000;
/** 会话保鲜策略保存失败提示。 */
export const CONSOLE_SESSION_POLICY_SAVE_FAILED_TEXT =
  '会话保鲜策略保存失败，已恢复原状态，请稍后重试';
/** 会话保鲜策略保存中提示。 */
export const CONSOLE_SESSION_POLICY_SAVING_TEXT = '正在保存…';

/** 长对话预设保活卡片标题。 */
export const CONSOLE_KEEP_ALIVE_CARD_TITLE = '长对话预设保活';
/** 保活三档的展示文案（顺序即渲染顺序）。 */
export const CONSOLE_KEEP_ALIVE_MODE_LABELS: ReadonlyArray<{
  value: AcpKeepAliveMode;
  label: string;
}> = Object.freeze([
  { value: 'off', label: '关闭' },
  { value: 'custom', label: '自定义保活' },
  { value: 'full_preset', label: '完整预设保活' },
]);
/** 保活分段按钮的 data-agy-action。 */
export const CONSOLE_KEEP_ALIVE_MODE_ACTION = 'set-keepalive-mode';
/** 保存按钮的 data-agy-action。 */
export const CONSOLE_KEEP_ALIVE_SAVE_ACTION = 'save-keepalive';
/** 间隔设置行的前缀 / 后缀文案。 */
export const CONSOLE_KEEP_ALIVE_INTERVAL_PREFIX = '每隔';
export const CONSOLE_KEEP_ALIVE_INTERVAL_SUFFIX = '轮增量刷新';
/** 间隔输入框的 aria-label。 */
export const CONSOLE_KEEP_ALIVE_INTERVAL_LABEL = '每隔多少轮刷新一次';
/** 间隔输入框的类名。 */
export const CONSOLE_KEEP_ALIVE_INTERVAL_CLASS = 'agy-console-keepalive-interval';
/** 自定义保活多行文本框的占位文案（绝不预填任何默认规则）。 */
export const CONSOLE_KEEP_ALIVE_TEXTAREA_PLACEHOLDER =
  '粘贴你希望每隔几轮重申的字数、文风、人称或格式要点（留空不会触发，仅存本机不写入日志）';
/** 自定义保活多行文本框的类名。 */
export const CONSOLE_KEEP_ALIVE_TEXTAREA_CLASS = 'agy-console-keepalive-textarea';
/** 保活自定义文本的上限（与服务端逐字对齐）。 */
export const CONSOLE_KEEP_ALIVE_TEXT_MAX_LENGTH = ACP_KEEP_ALIVE_TEXT_MAX_LENGTH;
/** `custom` 档切入时的建议间隔（轮）。 */
export const CONSOLE_KEEP_ALIVE_CUSTOM_SUGGEST_INTERVAL = 5;
/** `full_preset` 档切入时的建议间隔（轮）。 */
export const CONSOLE_KEEP_ALIVE_FULL_PRESET_SUGGEST_INTERVAL = 10;
/** 完整预设保活的说明文案。 */
export const CONSOLE_KEEP_ALIVE_FULL_PRESET_DESCRIPTION =
  '每隔设定轮数自动刷新酒馆原生静态预设与角色卡（自动排除历史对话与动态召回）';
/** 保存按钮文案。 */
export const CONSOLE_KEEP_ALIVE_SAVE_TEXT = '保存保活设置';
/** 保存成功轻反馈文案。 */
export const CONSOLE_KEEP_ALIVE_SAVED_TEXT = '已保存';
/** 保存失败提示文案。 */
export const CONSOLE_KEEP_ALIVE_SAVE_FAILED_TEXT = '保活设置保存失败，请稍后重试';
/** 保存中提示文案。 */
export const CONSOLE_KEEP_ALIVE_SAVING_TEXT = '正在保存…';
/** 自定义保活留空时的温和提示（绝不会触发任何内容）。 */
export const CONSOLE_KEEP_ALIVE_EMPTY_TEXT_HINT =
  '留空不会触发保活，切回「关闭」可彻底停用';

/* ------------------------------------------------------------------ *
 * ⚡ 立刻保活（一次性下轮保活）文案常量
 * ------------------------------------------------------------------ */

/** 「⚡ 立刻保活」按钮的 data-agy-action（便于单测与事件定位）。 */
export const CONSOLE_KEEP_ALIVE_NOW_ACTION = 'keepalive-now';
/** 「⚡ 立刻保活」按钮的 DOM id。 */
export const CONSOLE_KEEP_ALIVE_NOW_ID = 'agy-console-keepalive-now';
/** 「⚡ 立刻保活」按钮的类名（普通态 / 已预约高亮态共用）。 */
export const CONSOLE_KEEP_ALIVE_NOW_CLASS = 'agy-console-keepalive-now';
/** 普通态按钮文案。 */
export const CONSOLE_KEEP_ALIVE_NOW_TEXT = '⚡ 立刻保活';
/** 请求进行中的禁用态文案（防重入）。 */
export const CONSOLE_KEEP_ALIVE_NOW_BUSY_TEXT = '处理中…';
/** 已预约态按钮文案（再次点击即取消预约）。 */
export const CONSOLE_KEEP_ALIVE_NOW_PENDING_TEXT = '✓ 已预约下轮立刻保活（点击取消）';
/** 已预约高亮态类名。 */
export const CONSOLE_KEEP_ALIVE_NOW_PENDING_CLASS = 'is-pending';
/** 已预约高亮态别名类名（与 `is-pending` 同时挂载，便于主题覆盖）。 */
export const CONSOLE_KEEP_ALIVE_NOW_ARMED_CLASS = 'is-armed';

/** `off` 档下的一次性完整预设救援说明（绝不影响定期关闭配置）。 */
export const CONSOLE_KEEP_ALIVE_NOW_OFF_DESCRIPTION =
  '当前未开定期保活，点击将在下一轮执行一次完整预设保活（不改动定期关闭配置）';
/** `custom` / `full_preset` 档下的简洁说明。 */
export const CONSOLE_KEEP_ALIVE_NOW_ACTIVE_DESCRIPTION =
  '点击后下一轮对话立刻执行一次保活，成功后重置间隔计数';

/** 自定义保活文本为空时的阻断提示（绝不发网络请求）。 */
export const CONSOLE_KEEP_ALIVE_NOW_EMPTY_CUSTOM_TEXT =
  '请先填写自定义保活内容后再点立刻保活';
/** 已预约「下一轮立刻保活」的成功提示。 */
export const CONSOLE_KEEP_ALIVE_NOW_PENDING_NOTICE = '已预约下轮立刻保活，下一轮对话会立刻执行一次';
/** 取消预约成功提示。 */
export const CONSOLE_KEEP_ALIVE_NOW_CANCELLED_NOTICE = '已取消下轮立刻保活预约';
/** 预约失败提示（服务端无中文原因时的兜底）。 */
export const CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT = '立刻保活预约失败，请稍后重试';
/** 取消预约失败提示（服务端无中文原因时的兜底）。 */
export const CONSOLE_KEEP_ALIVE_NOW_CANCEL_FAILED_TEXT = '取消预约失败，请稍后重试';
/** 草稿自动保存失败提示（保存失败必须中止预约）。 */
export const CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT =
  '保活草稿自动保存失败，已中止本次预约';

/**
 * 按当前保活档位挑选「立刻保活」的说明文案（纯函数，便于单测直调）。
 *
 * - `off`：明确说明这是**一次性**完整预设救援，定期关闭配置绝不被改动；
 * - `custom` / `full_preset`：说明下一轮立刻保活并重置间隔计数。
 */
export function formatKeepAliveNowDescription(mode: AcpKeepAliveMode): string {
  return mode === 'off'
    ? CONSOLE_KEEP_ALIVE_NOW_OFF_DESCRIPTION
    : CONSOLE_KEEP_ALIVE_NOW_ACTIVE_DESCRIPTION;
}

/**
 * 从服务端回执里挑出可读的失败原因（只透传中文文案，其余一律回落兜底）。
 *
 * 红线：绝不把英文错误码 / 堆栈直接怼到用户面前。
 */
export function pickKeepAliveNowErrorText(
  response: AcpKeepAliveNowResponse | null | undefined,
  fallback: string,
): string {
  const candidates = [response?.message, response?.error];
  for (const candidate of candidates) {
    const text = String(candidate ?? '').trim();
    if (text && /[一-龥]/.test(text)) return text;
  }
  return fallback;
}

/* ------------------------------------------------------------------ *
 * 「账号与网页登录」文案常量（全部零方位词、零原生确认框）
 * ------------------------------------------------------------------ */

/** 控制中心「账号登录」卡片标题。 */
export const CONSOLE_AUTH_CARD_TITLE = '账号登录';
/** 账号信息行前缀（额度卡片与登录卡片共用）。 */
export const CONSOLE_ACCOUNT_LABEL_PREFIX = '当前账号：';
/** 确认未登录时的精简占位文案。 */
export const CONSOLE_ACCOUNT_EMPTY_TEXT = '未登录';
/**
 * 已确认登录、但本次没能从官方横幅读到邮箱时的中性展示文案（#8）。
 *
 * 红线：绝不允许把它渲染成「未登录」——那会让有效登录态被误判成掉线。
 */
export const CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT = '已登录（未读到邮箱）';
/** 登录卡片取消按钮文案。 */
export const CONSOLE_AUTH_CANCEL_TEXT = '取消';
/** 账号展示名最大长度（超出截断，绝不撑破单行）。 */
export const CONSOLE_ACCOUNT_LABEL_MAX_LENGTH = 64;
/**
 * 账号刷新图标的静态内联 SVG 路径（常量，绝不含任何动态数据）。
 *
 * 红线：只有这类静态固定图标允许写进 innerHTML；动态文本一律 textContent。
 */
export const CONSOLE_ACCOUNT_REFRESH_GLYPH =
  '<path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1" />' +
  '<path d="M20.5 3.5v4.5h-4.5" />';
/** 账号手动刷新的服务端冷却窗口（秒，仅用于本地冷却判定，绝不常驻倒计时）。 */
export const CONSOLE_ACCOUNT_REFRESH_COOLDOWN_SEC = 30;
/** 账号手动刷新图标按钮的 data-action。 */
export const CONSOLE_ACCOUNT_REFRESH_ACTION = 'auth-refresh-account';
/**
 * 账号手动刷新按钮的 tooltip（#9：与额度区「刷新额度」彻底去歧义）。
 *
 * 红线：零方位词、与额度区按钮零语义重叠；明确说出「只刷新账号邮箱、不查额度」。
 */
export const CONSOLE_ACCOUNT_REFRESH_TOOLTIP = '刷新当前账号邮箱（不查额度）';
/** 账号手动刷新进行中的 tooltip。 */
export const CONSOLE_ACCOUNT_REFRESHING_TOOLTIP = '正在刷新当前账号邮箱…';
/** 账号手动刷新冷却期内重复点击时的一次性短提示（约 2.8 秒后自动隐藏）。 */
export const CONSOLE_ACCOUNT_REFRESH_COOLDOWN_HINT_TEXT = CONSOLE_QUOTA_COOLDOWN_HINT_TEXT;
/** 账号手动刷新成功提示。 */
export const CONSOLE_ACCOUNT_REFRESH_DONE_TEXT = '已刷新当前账号邮箱';
/**
 * #7：服务端「未能读取官方横幅邮箱，已保留当前账号显示。」的同源文案。
 *
 * 前端与服务端必须逐字一致，否则人类会以为刷新静默失败了。
 */
export const CONSOLE_ACCOUNT_KEPT_LABEL_NOTICE =
  '未能读取官方横幅邮箱，已保留当前账号显示。';
/** #7：原本就没有邮箱、本次也仍未读到时服务端回的同源文案。 */
export const CONSOLE_ACCOUNT_UNREAD_NOTICE = '官方 CLI 处于首次引导或响应超时，暂未读到邮箱。';
/**
 * #6（W7 实测结论）：命中官方首次终端引导页且确实没有邮箱时的同源可操作提示。
 *
 * 与后端 `ACP_AUTH_MESSAGES.accountOnboardingNoEmail` 逐字一致，
 * 让人类知道「已登录但暂未读到邮箱」以及可按需自行完成引导。
 */
export const CONSOLE_ACCOUNT_ONBOARDING_NO_EMAIL_NOTICE =
  '官方 CLI 尚未完成首次终端引导，当前已正常登录但暂未读到邮箱；如需显示邮箱，可按需运行一次 agy 完成引导。';
/** 账号手动刷新失败兜底提示。 */
export const CONSOLE_ACCOUNT_REFRESH_FAILED_TEXT = '刷新当前账号失败，请稍后重试';

/**
 * #5：控制中心「账号登录」卡片里的**额度刷新**按钮 data-action。
 *
 * 与账号探测小图标（{@link CONSOLE_ACCOUNT_REFRESH_ACTION}）严格区分：
 * 一个查额度、一个查邮箱，两者的动作、文案与提示词绝不重叠。
 */
export const CONSOLE_ACCOUNT_QUOTA_REFRESH_ACTION = 'account-quota-refresh';
/**
 * #5：账号区「刷新额度」按钮的 tooltip。
 *
 * 红线：零方位词；明确「查询官方剩余额度」与「账号区就近可点」两件事，
 * 与账号探测按钮的「刷新当前账号邮箱（不查额度）」彻底互斥。
 */
export const CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP =
  '查询官方剩余额度（与「用量统计」页签同一份数据，按钮就近放在当前账号旁）';
/** #5：账号区「刷新额度」按钮加载态文案。 */
export const CONSOLE_ACCOUNT_QUOTA_BUSY_TOOLTIP = CONSOLE_QUOTA_BUSY_TEXT;

/** 额度卡片内的「网页登录 / 换号」快捷入口文案。 */
export const CONSOLE_QUOTA_AUTH_SHORTCUT_TEXT = '网页登录 / 换号';
/** 控制中心主操作「网页登录 / 切换账号」按钮文案。 */
export const CONSOLE_AUTH_START_TEXT = '网页登录 / 切换账号';
/** 「重连 ACP」按钮文案（桌面端在客户端切号后零重启重载）。 */
export const CONSOLE_AUTH_RECONNECT_TEXT = '重连 ACP';
/** 正在重连 ACP 的提示文案。 */
export const CONSOLE_AUTH_RECONNECT_BUSY_TEXT = '正在重连 ACP…';
/** 「打开 Google 登录」链接按钮文案。 */
export const CONSOLE_AUTH_OPEN_LINK_TEXT = '打开 Google 登录';
/** 「复制链接」按钮文案。 */
export const CONSOLE_AUTH_COPY_LINK_TEXT = '复制链接';
/** 已复制链接的轻提示文案。 */
export const CONSOLE_AUTH_COPIED_TEXT = '登录链接已复制';
/** 剪贴板不可用时的降级提示文案。 */
export const CONSOLE_AUTH_COPY_FALLBACK_TEXT =
  '当前环境无法自动复制，请长按选中链接后手动复制';
/** 授权码输入框占位文案。 */
export const CONSOLE_AUTH_CODE_PLACEHOLDER = '粘贴授权码或回调网址';
/** 「完成登录」按钮文案。 */
export const CONSOLE_AUTH_SUBMIT_TEXT = '完成登录';
/** 提交中的按钮文案。 */
export const CONSOLE_AUTH_SUBMIT_BUSY_TEXT = '正在验证授权…';
/** 登录进行中的提示文案。 */
export const CONSOLE_AUTH_STARTING_TEXT = '正在发起网页登录…';
/** 登录成功的状态提示。 */
export const CONSOLE_AUTH_SUCCESS_TEXT = '登录成功，已自动重连 ACP 并刷新额度';
/** 登录取消成功的提示。 */
export const CONSOLE_AUTH_CANCELLED_TEXT = '已取消网页登录';
/** 重连成功的状态提示。 */
export const CONSOLE_AUTH_RECONNECT_OK_TEXT = '已重连 ACP 并刷新额度';
/** 登录链接已失效时的提示。 */
export const CONSOLE_AUTH_EXPIRED_TEXT = '登录链接已失效，请重新发起网页登录';
/** 授权码为空时的本地拦截提示。 */
export const CONSOLE_AUTH_CODE_REQUIRED_TEXT = '请先粘贴授权码或回调网址';
/** 未配置 Bridge 客户端时的提示。 */
export const CONSOLE_AUTH_NO_CLIENT_TEXT = '当前环境不支持网页登录';
/** 登录失败且服务端未给出可读文案时的兜底提示。 */
export const CONSOLE_AUTH_FAILED_TEXT = '网页登录失败，请稍后重试';
/** 登录链接节点 ID。 */
export const CONSOLE_AUTH_LINK_ID = 'agy-console-auth-link';
/** 授权码输入框节点 ID。 */
export const CONSOLE_AUTH_CODE_INPUT_ID = 'agy-console-auth-code';
/** 只读授权链接输入框节点 ID（极端环境下供人类手动选中复制）。 */
export const CONSOLE_AUTH_URL_INPUT_ID = 'agy-console-auth-url';
/** 只读授权链接输入框的无障碍名称（同时用作提示）。 */
export const CONSOLE_AUTH_URL_INPUT_ARIA_LABEL = '登录授权链接';

/* ------------------------------------------------------------------ *
 * 诊断日志 Tab 文案（全部零方位词，且一律纯静态，绝无拼接耗时）
 * ------------------------------------------------------------------ */

/**
 * 诊断日志级别筛选值。
 *
 * - `all`：服务端返回的全部条目（默认，含 `debug`）；
 * - `warn`：告警 + 报错；
 * - `error`：仅报错；
 * - `debug`：仅 Debug 详细日志（服务端开关关闭时该筛选天然为空态）。
 */
export type ConsoleLogLevelFilter = 'all' | 'warn' | 'error' | 'debug';

/** 级别筛选按钮组文案（顺序即渲染顺序）。 */
export const CONSOLE_LOG_FILTER_LABELS = {
  all: '全部',
  warn: '告警/报错',
  error: '仅报错',
  debug: 'Debug',
} as const;

/** 日志级别徽标文案（`debug` 为 W5 新增的详细日志级别）。 */
export const CONSOLE_LOG_LEVEL_LABELS = {
  debug: '调试',
  info: '信息',
  warn: '警告',
  error: '报错',
} as const;

/* ------------------------------------------------------------------ *
 * 「Debug 详细诊断日志」开关文案（默认关闭，纯按需切换）
 * ------------------------------------------------------------------ */

/** 开关标签文案。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_TEXT = 'Debug 详细日志';
/** 开关说明（简短、零方位词）。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_HINT = '默认关闭省性能，排障时开启';
/** 开关切换失败后的轻提示。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_FAILED_TEXT =
  '切换 Debug 详细日志失败，已恢复原状态';
/** 开关请求进行中的无障碍提示。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_BUSY_TEXT = '正在切换 Debug 详细日志…';
/** 开关切换成功的轻提示（开启 / 关闭各一条）。 */
export const CONSOLE_LOG_DEBUG_ON_TEXT = 'Debug 详细日志已开启，将记录更详细条目';
export const CONSOLE_LOG_DEBUG_OFF_TEXT = 'Debug 详细日志已关闭，已恢复默认性能';

/** 日志分类标签文案。 */
export const CONSOLE_LOG_CATEGORY_LABELS = {
  turn: '对话',
  diff: '增量',
  session: '会话',
  quota: '额度',
  auth: '账号',
  guard: '拦截',
  error: '报错',
  system: '系统',
} as const;

/** 「刷新」按钮文案（按需拉一次，绝不轮询）。 */
export const CONSOLE_LOG_REFRESH_TEXT = '刷新';
/** 「复制报告」按钮文案。 */
export const CONSOLE_LOG_COPY_TEXT = '复制报告';
/** 「清空」按钮文案。 */
export const CONSOLE_LOG_CLEAR_TEXT = '清空';
/** 复制进行中的按钮文案。 */
export const CONSOLE_LOG_COPY_BUSY_TEXT = '复制中…';
/** 清空进行中的按钮文案。 */
export const CONSOLE_LOG_CLEAR_BUSY_TEXT = '清空中…';
/** 诊断报告已复制提示。 */
export const CONSOLE_LOG_COPIED_TEXT = '诊断报告已复制到剪贴板';
/** 剪贴板不可用时的降级提示（绝不弹原生对话框）。 */
export const CONSOLE_LOG_COPY_FALLBACK_TEXT =
  '当前环境不支持自动复制，请手动选中诊断报告复制';
/** 报告为空时的提示。 */
export const CONSOLE_LOG_COPY_EMPTY_TEXT = '暂无可复制的诊断日志';
/** 清空成功提示。 */
export const CONSOLE_LOG_CLEARED_TEXT = '诊断日志已清空';
/** 清空失败提示。 */
export const CONSOLE_LOG_CLEAR_FAILED_TEXT = '清空诊断日志失败，请稍后重试';
/** 拉取失败提示。 */
export const CONSOLE_LOG_LOAD_FAILED_TEXT = '读取诊断日志失败，请稍后重试';
/** 官方额度刷新在 catch 分支（网络异常 / 服务端 5xx）的兜底提示。 */
export const CONSOLE_QUOTA_REFRESH_FAILED_TEXT = '官方额度查询失败，请稍后重试';
/** 正在读取提示。 */
export const CONSOLE_LOG_LOADING_TEXT = '正在读取诊断日志…';
/** 空态友好提示。 */
export const CONSOLE_LOG_EMPTY_TEXT = '暂无诊断日志（产生对话、刷新或报错后会自动记录）';
/** 错误代码缺失含义时的兜底说明。 */
export const CONSOLE_LOG_EXPLAIN_FALLBACK_TEXT =
  '该错误码暂无内置说明，可复制诊断报告进一步排查。';
/** 小箭头按钮的展开态 tooltip。 */
export const CONSOLE_LOG_EXPAND_TOOLTIP = '展开查看代码含义';
/** 小箭头按钮的收起态 tooltip。 */
export const CONSOLE_LOG_COLLAPSE_TOOLTIP = '收起代码含义';
/** 折叠态箭头字形。 */
export const CONSOLE_LOG_ARROW_COLLAPSED = '▸';
/** 展开态箭头字形。 */
export const CONSOLE_LOG_ARROW_EXPANDED = '▾';
/** 展开面板里的「可能含义」小标题。 */
export const CONSOLE_LOG_MEANING_LABEL = '可能含义';
/** 展开面板里的「脱敏参数」小标题。 */
export const CONSOLE_LOG_META_LABEL = '脱敏参数';
/** 小箭头按钮的无障碍标签。 */
export const CONSOLE_LOG_ARROW_ARIA_LABEL = '展开或收起该错误代码的可能含义';
/** 日志列表默认条数（与后端 limit 口径一致）。 */
export const CONSOLE_LOG_DEFAULT_LIMIT = 200;
/** 报告抬头文案。 */
export const CONSOLE_LOG_REPORT_TITLE = 'ACP 诊断日志报告';
/** 报告里「可能含义」的行首标签。 */
const CONSOLE_LOG_REPORT_MEANING_PREFIX = '  可能含义：';
/** 报告里「脱敏参数」的行首标签。 */
const CONSOLE_LOG_REPORT_META_PREFIX = '  脱敏参数：';
/** 报告里时间不可用时的占位。 */
const CONSOLE_LOG_REPORT_TIME_PLACEHOLDER = '--:--:--';
/* ------------------------------------------------------------------ *
 * 纯格式化函数（无副作用，便于单测直调）
 * ------------------------------------------------------------------ */

/** 去掉定点小数末尾多余的 0（1.60 → 1.6，1.00 → 1）。 */
function trimFixed(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

/**
 * 紧凑 Token 数：15600 → 15.6k，1000000 → 1M，79470000 → 79.47M。
 *
 * 负数 / NaN / 缺失一律收口为 0，绝不渲染 NaNk 这种脏值。
 */
export function formatCompactTokenCount(n: number): string {
  const numeric = Number(n);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0';
  if (numeric >= 1_000_000) {
    const millions = numeric / 1_000_000;
    return trimFixed(millions, millions >= 100 ? 0 : 2) + 'M';
  }
  if (numeric >= 1_000) {
    return trimFixed(numeric / 1_000, 1) + 'k';
  }
  return String(Math.trunc(numeric));
}

/** 百分比文案（最多一位小数，70 → 70%）。 */
export function formatPercent(value: number | null | undefined): string {
  const numeric = Number(value);
  if (value === null || value === undefined || !Number.isFinite(numeric)) return '--';
  return trimFixed(Math.min(100, Math.max(0, numeric)), 1) + '%';
}

/** 上下文胶囊视图（纯数据）。 */
export interface ContextBadgeView {
  /** 胶囊正文，例如「上下文 1.6%」。 */
  text: string;
  /** 悬浮详情，例如「上下文：15.6k / 1M (1.6%) · 点击打开控制台」。 */
  tooltip: string;
  /** 告警级别：>= 85 危险，>= 70 警告，其余正常。 */
  level: 'normal' | 'warn' | 'danger';
  /** 占用百分比（0..100，保留一位小数）。 */
  percent: number;
}

/**
 * 计算外部状态栏上下文百分比胶囊（纯函数）。
 *
 * - percent = Math.min(100, Math.round((used / size) * 1000) / 10)；
 * - >= 85 危险（红），>= 70 警告（橙），其余正常；
 * - 无数据 / 分母非正时回落「上下文 --」，绝不显示 NaN%。
 */
export function formatContextBadge(
  usage: AcpContextUsage | null | undefined,
): ContextBadgeView {
  const normalized = normalizeAcpContextUsage(usage);
  if (!normalized) {
    return {
      text: '上下文 --',
      tooltip: '上下文占用暂不可用 · 点击打开控制台',
      level: 'normal',
      percent: 0,
    };
  }
  const percent = Math.min(
    100,
    Math.round((normalized.used / normalized.size) * 1000) / 10,
  );
  const level: ContextBadgeView['level'] =
    percent >= 85 ? 'danger' : percent >= 70 ? 'warn' : 'normal';
  return {
    text: '上下文 ' + trimFixed(percent, 1) + '%',
    tooltip:
      '上下文：' +
      formatCompactTokenCount(normalized.used) +
      ' / ' +
      formatCompactTokenCount(normalized.size) +
      ' (' +
      trimFixed(percent, 1) +
      '%) · 点击打开控制台',
    level,
    percent,
  };
}

/** 1970-01-01 及更早的重置时间一律视为「未消耗」。 */
const QUOTA_EPOCH_CUTOFF_MS = Date.UTC(1971, 0, 1);

/**
 * 官方额度重置倒计时文案（纯函数）。
 *
 * - 窗口缺失 → -；
 * - unused === true 或重置时间为空 / 1970 前后 → 未消耗 / 满额（绝不显示 1970 年）；
 * - 已过重置时间 → 已到达重置时间；
 * - 其余按相对倒计时展示，例如「3小时 12分后重置」/「5天 12小时后重置」。
 */
export function formatQuotaResetText(
  win: OfficialQuotaWindow | null | undefined,
  now: number = Date.now(),
): string {
  if (!win) return CONSOLE_QUOTA_NO_DATA_TEXT;
  if (win.unused === true) return CONSOLE_QUOTA_UNUSED_TEXT;
  const raw = String(win.resetAt ?? '').trim();
  if (!raw) return CONSOLE_QUOTA_UNUSED_TEXT;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return CONSOLE_QUOTA_UNUSED_TEXT;
  if (parsed <= QUOTA_EPOCH_CUTOFF_MS) return CONSOLE_QUOTA_UNUSED_TEXT;
  const diff = parsed - now;
  if (diff <= 0) return CONSOLE_QUOTA_REACHED_TEXT;
  const totalMinutes = Math.floor(diff / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? days + '天 ' + hours + '小时后重置' : days + '天后重置';
  }
  if (hours > 0) {
    return minutes > 0
      ? hours + '小时 ' + minutes + '分后重置'
      : hours + '小时后重置';
  }
  return minutes > 0 ? minutes + '分后重置' : '即将重置';
}

/* ------------------------------------------------------------------ *
 * 诊断日志纯格式化函数（无副作用，便于单测直调）
 * ------------------------------------------------------------------ */

/** 时钟文案 HH:MM:SS（时间戳非法时回落占位，绝不抛错）。 */
export function formatLogClockTime(ts: number): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return CONSOLE_LOG_REPORT_TIME_PLACEHOLDER;
  }
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return CONSOLE_LOG_REPORT_TIME_PLACEHOLDER;
  return (
    String(date.getHours()).padStart(2, '0') +
    ':' +
    String(date.getMinutes()).padStart(2, '0') +
    ':' +
    String(date.getSeconds()).padStart(2, '0')
  );
}

/** 级别徽标文案（脏值按「信息」收口）。 */
export function formatLogLevelLabel(level: unknown): string {
  const raw = String(level ?? '') as keyof typeof CONSOLE_LOG_LEVEL_LABELS;
  return CONSOLE_LOG_LEVEL_LABELS[raw] ?? CONSOLE_LOG_LEVEL_LABELS.info;
}

/** 分类标签文案（脏值按「系统」收口）。 */
export function formatLogCategoryLabel(category: unknown): string {
  const raw = String(category ?? '') as keyof typeof CONSOLE_LOG_CATEGORY_LABELS;
  return CONSOLE_LOG_CATEGORY_LABELS[raw] ?? CONSOLE_LOG_CATEGORY_LABELS.system;
}

/**
 * 把脱敏参数对象摊平成稳定的「键 / 值」列表（按原始键名排序，绝不抛错）。
 *
 * 只接受标量：对象 / 数组 / 函数等一律跳过，绝不把结构化数据塞进可见文本。
 */
export function formatLogMetaPairs(
  meta: Record<string, string | number | boolean> | null | undefined,
): Array<{ key: string; value: string }> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return [];
  const pairs: Array<{ key: string; value: string }> = [];
  for (const key of Object.keys(meta).sort()) {
    const raw = (meta as Record<string, unknown>)[key];
    if (typeof raw === 'string') {
      if (raw.length > 0) pairs.push({ key: String(key), value: raw });
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      pairs.push({ key: String(key), value: String(raw) });
    }
  }
  return pairs.filter((pair) => pair.key.length > 0);
}

/** 该条目是否需要展示「错误代码 + 小箭头」：有代码或有内置含义即可。 */
export function hasLogExplainable(
  entry: AcpDiagnosticLogEntry | null | undefined,
): boolean {
  if (!entry) return false;
  const code = String(entry.errorCode ?? '').trim();
  const explain = String(entry.errorExplanation ?? '').trim();
  return code.length > 0 || explain.length > 0;
}

/** 规整级别筛选入参：只认 warn / error / debug，其余一律 all。 */
export function normalizeLogLevelFilter(value: unknown): ConsoleLogLevelFilter {
  return value === 'warn' || value === 'error' || value === 'debug' ? value : 'all';
}

/**
 * 把任意脏级别收口成四档（渲染配色 / 筛选兜底共用）。
 *
 * 与 {@link normalizeAcpLogLevel} 同口径：只认 `debug` / `warn` / `error`，
 * 其余（含 `info` / 脏值）一律回落 `info`。
 */
export function normalizeConsoleLogLevel(
  value: unknown,
): 'debug' | 'info' | 'warn' | 'error' {
  return value === 'debug' || value === 'warn' || value === 'error' ? value : 'info';
}

/**
 * 生成本地脱敏纯文本诊断报告（供「复制报告」按钮与单测断言）。
 *
 * 红线：只输出时间 / 级别 / 分类 / 摘要 / 错误代码 / 可能含义 / 脱敏参数，
 * 绝不含会话正文、提示词原文或任何凭据。
 */
export function formatAcpDiagnosticReport(
  entries: ReadonlyArray<AcpDiagnosticLogEntry> | null | undefined,
): string {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return '';
  const lines: string[] = [
    CONSOLE_LOG_REPORT_TITLE,
    '共 ' + String(list.length) + ' 条 · 已脱敏',
  ];
  for (const entry of list) {
    const time = formatLogClockTime(Number(entry?.ts));
    const level = formatLogLevelLabel(entry?.level);
    const category = formatLogCategoryLabel(entry?.category);
    const code = String(entry?.errorCode ?? '').trim();
    const summary = String(entry?.summary ?? '').trim();
    const head = '[' + time + '] ' + level + ' · ' + category;
    lines.push(code ? head + ' · ' + code : head);
    if (summary) lines.push('  ' + summary);
    const explanation = String(entry?.errorExplanation ?? '').trim();
    if (explanation) {
      lines.push(CONSOLE_LOG_REPORT_MEANING_PREFIX + explanation);
    }
    const pairs = formatLogMetaPairs(entry?.meta);
    if (pairs.length > 0) {
      const flatten = pairs.map((pair) => pair.key + '=' + pair.value).join(', ');
      lines.push(CONSOLE_LOG_REPORT_META_PREFIX + flatten);
    }
  }
  return lines.join('\n');
}

/** 时钟文案 HH:mm（时间戳非法时回落 --:--）。 */
export function formatClockTime(ts: number): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) return '--:--';
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return '--:--';
  return (
    String(date.getHours()).padStart(2, '0') +
    ':' +
    String(date.getMinutes()).padStart(2, '0')
  );
}

/** 本地自然日键值 YYYY-MM-DD（时间戳非法时返回空串）。 */
export function formatLocalDateKey(ts: number): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return '';
  return (
    String(date.getFullYear()) +
    '-' +
    String(date.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getDate()).padStart(2, '0')
  );
}

/**
 * 调用明细跨天分割行文案（按本地自然日计算）。
 *
 * - 当天：`今天 · MM-DD`
 * - 昨天：`昨天 · MM-DD`
 * - 前天：`前天 · MM-DD`
 * - 同年更早：`MM-DD`
 * - 跨年：`YYYY-MM-DD`
 */
export function formatDetailsDayDividerLabel(
  ts: number,
  referenceNowMs: number = Date.now(),
): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  const target = new Date(numeric);
  if (Number.isNaN(target.getTime())) return '';

  const mmdd =
    String(target.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(target.getDate()).padStart(2, '0');
  const full = String(target.getFullYear()) + '-' + mmdd;

  const refNumeric = Number(referenceNowMs);
  if (!Number.isFinite(refNumeric) || refNumeric <= 0) return full;
  const ref = new Date(refNumeric);
  if (Number.isNaN(ref.getTime())) return full;

  const targetMid = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();
  const refMid = new Date(
    ref.getFullYear(),
    ref.getMonth(),
    ref.getDate(),
  ).getTime();
  const dayDiff = Math.round((refMid - targetMid) / 86_400_000);

  if (dayDiff === 0) return '今天 · ' + mmdd;
  if (dayDiff === 1) return '昨天 · ' + mmdd;
  if (dayDiff === 2) return '前天 · ' + mmdd;
  return target.getFullYear() === ref.getFullYear() ? mmdd : full;
}

/** 官方额度的「上次更新时间」文案。 */
export function formatQuotaUpdatedAt(fetchedAt: number | null | undefined): string {
  const numeric = Number(fetchedAt);
  if (
    fetchedAt === null ||
    fetchedAt === undefined ||
    !Number.isFinite(numeric) ||
    numeric <= 0
  ) {
    return '尚未获取';
  }
  return '更新于 ' + formatClockTime(numeric);
}

/** 生成速度文案，例如 81.9 tok/s（缺失回落 --）。 */
export function formatTokenSpeed(value: number | null | undefined): string {
  const numeric = Number(value);
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(numeric) ||
    numeric <= 0
  ) {
    return '--';
  }
  return (numeric >= 100 ? numeric.toFixed(0) : numeric.toFixed(1)) + ' tok/s';
}

/** 首字延迟文案，例如 3.2s / 820ms（缺失回落 --）。 */
export function formatFirstTokenLatency(value: number | null | undefined): string {
  const numeric = Number(value);
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(numeric) ||
    numeric < 0
  ) {
    return '--';
  }
  if (numeric < 1000) return Math.round(numeric) + 'ms';
  return (numeric / 1000).toFixed(1) + 's';
}

/** 缓存命中率文案，例如 92.1%（缺失回落 --）。 */
export function formatCacheHitRate(value: number | null | undefined): string {
  const numeric = Number(value);
  if (value === null || value === undefined || !Number.isFinite(numeric)) return '--';
  return trimFixed(Math.min(100, Math.max(0, numeric)), 1) + '%';
}

/** 缓存命中率告警级别：>= 80% 绿，< 50% 橙，其余中性。 */
export function cacheHitRateLevel(
  value: number | null | undefined,
): 'good' | 'warn' | 'normal' {
  const numeric = Number(value);
  if (value === null || value === undefined || !Number.isFinite(numeric)) {
    return 'normal';
  }
  if (numeric >= 80) return 'good';
  if (numeric < 50) return 'warn';
  return 'normal';
}

/** 明细行的「上下文 / 思考 / 正文」合并文案，例如 15.6k / 478 / 385。 */
export function formatRecordBreakdown(record: AcpUsageLedgerRecord): string {
  return (
    formatCompactTokenCount(record?.contextUsed ?? 0) +
    ' / ' +
    formatCompactTokenCount(record?.thoughtTokens ?? 0) +
    ' / ' +
    formatCompactTokenCount(record?.outputTokens ?? 0)
  );
}

/** 排行条目按维度排序（纯函数，绝不改动入参数组）。 */
export function sortRankItems(
  items: readonly AcpUsageRankItem[],
  sort: ConsoleRankSort,
): AcpUsageRankItem[] {
  const value = (item: AcpUsageRankItem): number => {
    if (sort === 'speed') {
      return typeof item.avgTokensPerSec === 'number' &&
        Number.isFinite(item.avgTokensPerSec)
        ? item.avgTokensPerSec
        : -1;
    }
    if (sort === 'calls') return item.calls;
    return item.totalTokens;
  };
  return [...(items ?? [])].sort((left, right) => value(right) - value(left));
}
/* ------------------------------------------------------------------ *
 * 纯原生 <svg> 面积折线图
 * ------------------------------------------------------------------ */

/** 趋势图 viewBox 宽高。 */
const TREND_VIEW_WIDTH = 600;
const TREND_VIEW_HEIGHT = 180;
/** 趋势图内边距（起始侧留给 48M / 1.2B 级刻度文案，上沿留给峰值胶囊）。 */
const TREND_PADDING = { left: 54, right: 16, top: 38, bottom: 28 } as const;

/** 1e6 精度取整：抹掉 1.2000000000000002 这类浮点脏值。 */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * 全量级自适应纵轴刻度（纯函数，无副作用）。
 *
 * 目标：无论数据是几百、几十万、几千万还是几十亿 Token，纵轴都只画 5 条
 * 干净刻度（0 / step / 2step / 3step / max），且顶部预留 10%～12% 呼吸空间，
 * 保证曲线与峰值胶囊绝不顶破网格、绝不跌破 0 轴。
 *
 * - 非法 / 非正入参回落 { max: 4, ticks: [0, 1, 2, 3, 4] }；
 * - 其余按 1 / 1.2 / 1.5 / 2 / 2.5 / 3 / 4 / 5 / 6 / 8 / 10 倍的「好步长」上取整。
 */
export function computeNiceTrendYAxis(rawMax: number): {
  max: number;
  ticks: number[];
} {
  const numeric = Number(rawMax);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return { max: 4, ticks: [0, 1, 2, 3, 4] };
  }
  // 顶部留出 10%～12% 呼吸余量，保证峰值曲线绝不贴边。
  const target = numeric * 1.12;
  const rawStep = target / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const multipliers = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  let mult = multipliers[multipliers.length - 1]!;
  for (const candidate of multipliers) {
    if (candidate * magnitude >= rawStep) {
      mult = candidate;
      break;
    }
  }
  const step = round6(mult * magnitude);
  const max = round6(step * 4);
  return { max, ticks: [0, step, round6(step * 2), round6(step * 3), max] };
}

/** XML 转义（SVG 直接以字符串拼接，必须逐字转义）。 */
function escapeXml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 坐标保留两位小数，避免超长小数撑爆 SVG。 */
function round2(value: number): string {
  return (Math.round(value * 100) / 100).toString();
}

/**
 * 单调保形的平滑曲线路径（Fritsch-Carlson Monotone Cubic Hermite）。
 *
 * 相较 Catmull-Rom，单调三次赫米特插值在数学上**严格保形**：
 * 每段贝塞尔控制点的纵坐标都被夹紧在两端点的 [min, max] 之间，因此曲线
 * 既不会在峰值处向上冲出网格，也不会在低谷处跌破 0 轴。
 */
function buildSmoothPath(points: ReadonlyArray<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  const first = points[0]!;
  if (points.length === 1) {
    return 'M ' + round2(first.x) + ' ' + round2(first.y);
  }
  let path = 'M ' + round2(first.x) + ' ' + round2(first.y);
  if (points.length === 2) {
    const last = points[1]!;
    const dx = last.x - first.x;
    return (
      path +
      ' C ' +
      round2(first.x + dx / 3) +
      ' ' +
      round2(first.y) +
      ', ' +
      round2(last.x - dx / 3) +
      ' ' +
      round2(last.y) +
      ', ' +
      round2(last.x) +
      ' ' +
      round2(last.y)
    );
  }

  // 1) 每段割线斜率（分母兜底 1e-6，杜绝除零产生 Infinity / NaN）。
  const slopes: number[] = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    slopes.push((next.y - current.y) / Math.max(1e-6, next.x - current.x));
  }

  // 2) 节点切线：端点取邻段斜率，内部点按加权调和平均（极值 / 平段取 0）。
  const tangents: number[] = new Array(points.length);
  tangents[0] = slopes[0]!;
  tangents[points.length - 1] = slopes[slopes.length - 1]!;
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = slopes[index - 1]!;
    const current = slopes[index]!;
    if (previous * current <= 0) {
      tangents[index] = 0;
      continue;
    }
    const prevPoint = points[index - 1]!;
    const nextPoint = points[index + 1]!;
    const hPrev = Math.max(1e-6, points[index]!.x - prevPoint.x);
    const hNext = Math.max(1e-6, nextPoint.x - points[index]!.x);
    const wPrev = 2 * hNext + hPrev;
    const wNext = hNext + 2 * hPrev;
    tangents[index] = (wPrev + wNext) / (wPrev / previous + wNext / current);
  }

  // 3) Fritsch-Carlson 缩放：抑制任何可能的过冲。
  for (let index = 0; index < slopes.length; index += 1) {
    const slope = slopes[index]!;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const alpha = tangents[index]! / slope;
    const beta = tangents[index + 1]! / slope;
    const magnitude = alpha * alpha + beta * beta;
    if (magnitude > 9) {
      const tau = 3 / Math.hypot(alpha, beta);
      tangents[index] = tau * alpha * slope;
      tangents[index + 1] = tau * beta * slope;
    }
  }

  // 4) 转标准三次贝塞尔控制点，并把纵坐标夹紧在两端点之间（100% 保形）。
  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    const dx = next.x - current.x;
    const lower = Math.min(current.y, next.y);
    const upper = Math.max(current.y, next.y);
    const control1x = current.x + dx / 3;
    const control1y = Math.min(
      upper,
      Math.max(lower, current.y + (tangents[index]! * dx) / 3),
    );
    const control2x = next.x - dx / 3;
    const control2y = Math.min(
      upper,
      Math.max(lower, next.y - (tangents[index + 1]! * dx) / 3),
    );
    path +=
      ' C ' +
      round2(control1x) +
      ' ' +
      round2(control1y) +
      ', ' +
      round2(control2x) +
      ' ' +
      round2(control2y) +
      ', ' +
      round2(next.x) +
      ' ' +
      round2(next.y);
  }
  return path;
}

/** 空数据占位 SVG（温和提示，绝不渲染空坐标轴）。 */
function buildEmptyTrendSvg(): string {
  return [
    '<svg class="agy-console-trend-svg" viewBox="0 0 ' +
      TREND_VIEW_WIDTH +
      ' ' +
      TREND_VIEW_HEIGHT +
      '" role="img" aria-label="' +
      escapeXml(CONSOLE_TREND_EMPTY_TEXT) +
      '" preserveAspectRatio="none">',
    '<rect x="0" y="0" width="' +
      TREND_VIEW_WIDTH +
      '" height="' +
      TREND_VIEW_HEIGHT +
      '" rx="12" fill="rgba(59,130,246,0.06)" />',
    '<text x="' +
      TREND_VIEW_WIDTH / 2 +
      '" y="' +
      TREND_VIEW_HEIGHT / 2 +
      '" text-anchor="middle" dominant-baseline="middle" fill="rgba(148,163,184,0.85)" font-size="12">' +
      escapeXml(CONSOLE_TREND_EMPTY_TEXT) +
      '</text>',
    '</svg>',
  ].join('');
}

/**
 * 构建用量趋势面积折线图（纯原生 <svg> 字符串，零第三方库）。
 *
 * - 平滑贝塞尔曲线（Catmull-Rom 转 cubic）；
 * - 蓝色线性渐变填充面积；
 * - 虚线参考网格 + X 轴刻度标签；
 * - 峰值胶囊标牌（例如「峰值 09:00 · 13.12M」）；
 * - 每个数据点带 <title>，悬停即可看到精确数值；
 * - 空数据渲染温和占位提示。
 */
export function buildUsageTrendSvg(
  buckets: readonly AcpUsageTrendBucket[],
  peak: AcpUsageTrendBucket | null,
): string {
  const points = (buckets ?? []).filter(
    (bucket) =>
      Boolean(bucket) &&
      typeof bucket === 'object' &&
      Number.isFinite(Number(bucket.totalTokens)),
  );
  if (points.length === 0) return buildEmptyTrendSvg();

  const innerWidth = TREND_VIEW_WIDTH - TREND_PADDING.left - TREND_PADDING.right;
  const innerHeight = TREND_VIEW_HEIGHT - TREND_PADDING.top - TREND_PADDING.bottom;
  const maxValue = Math.max(
    0,
    ...points.map((bucket) => Math.max(0, Number(bucket.totalTokens) || 0)),
  );
  // 全量级自适应纵轴：从几百到上亿 Token 都只画 5 条干净刻度。
  const yAxis = computeNiceTrendYAxis(maxValue);
  const coordinates = points.map((bucket, index) => {
    const ratio = points.length === 1 ? 0.5 : index / (points.length - 1);
    const x = TREND_PADDING.left + ratio * innerWidth;
    const value = Math.max(0, Number(bucket.totalTokens) || 0);
    const ratioY = Math.min(1, Math.max(0, value / yAxis.max));
    const y = TREND_PADDING.top + innerHeight - ratioY * innerHeight;
    return { x, y, bucket };
  });

  const linePath = buildSmoothPath(coordinates);
  const baseline = TREND_PADDING.top + innerHeight;
  const firstPoint = coordinates[0]!;
  const lastPoint = coordinates[coordinates.length - 1]!;
  const areaPath =
    linePath +
    ' L ' +
    round2(lastPoint.x) +
    ' ' +
    round2(baseline) +
    ' L ' +
    round2(firstPoint.x) +
    ' ' +
    round2(baseline) +
    ' Z';

  const parts: string[] = [];
  parts.push(
    '<svg class="agy-console-trend-svg" viewBox="0 0 ' +
      TREND_VIEW_WIDTH +
      ' ' +
      TREND_VIEW_HEIGHT +
      '" role="img" aria-label="用量趋势面积折线图" preserveAspectRatio="none">',
  );
  parts.push(
    '<defs><linearGradient id="agy-console-trend-fill" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#3b82f6" stop-opacity="0.55" />' +
      '<stop offset="100%" stop-color="#3b82f6" stop-opacity="0.02" />' +
      '</linearGradient></defs>',
  );

  // 虚线参考网格 + 纵轴精确刻度（5 条：ticks[4] 在顶、ticks[0] = 0 在底）。
  for (let index = 0; index <= 4; index += 1) {
    const y = TREND_PADDING.top + (innerHeight / 4) * index;
    const tick = yAxis.ticks[4 - index] ?? 0;
    parts.push(
      '<line x1="' +
        TREND_PADDING.left +
        '" y1="' +
        round2(y) +
        '" x2="' +
        (TREND_VIEW_WIDTH - TREND_PADDING.right) +
        '" y2="' +
        round2(y) +
        '" stroke="rgba(148,163,184,0.16)" stroke-width="1" stroke-dasharray="4 6" />',
    );
    parts.push(
      '<text class="agy-console-trend-y-label" x="' +
        (TREND_PADDING.left - 8) +
        '" y="' +
        round2(y) +
        '" text-anchor="end" dominant-baseline="middle" fill="rgba(148,163,184,0.82)" font-size="10">' +
        escapeXml(tick === 0 ? '0' : formatCompactTokenCount(tick)) +
        '</text>',
    );
  }

  parts.push(
    '<path d="' +
      areaPath +
      '" fill="url(#agy-console-trend-fill)" stroke="none" />',
  );
  parts.push(
    '<path d="' +
      linePath +
      '" fill="none" stroke="#60a5fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />',
  );

  // X 轴刻度标签（最多 6 个，避免拥挤）。
  const labelStep = Math.max(1, Math.ceil(coordinates.length / 6));
  coordinates.forEach((point, index) => {
    if (index % labelStep !== 0 && index !== coordinates.length - 1) return;
    parts.push(
      '<text x="' +
        round2(point.x) +
        '" y="' +
        (TREND_VIEW_HEIGHT - 8) +
        '" text-anchor="middle" fill="rgba(148,163,184,0.85)" font-size="10">' +
        escapeXml(point.bucket.label) +
        '</text>',
    );
  });

  // 数据点（带 title，悬停即可查看精确数值）。
  for (const point of coordinates) {
    const title =
      point.bucket.label +
      ' · ' +
      formatCompactTokenCount(point.bucket.totalTokens) +
      ' Token · ' +
      String(point.bucket.calls ?? 0) +
      ' 次调用';
    parts.push(
      '<circle class="agy-console-trend-dot" cx="' +
        round2(point.x) +
        '" cy="' +
        round2(point.y) +
        '" r="3.2" fill="#0d1117" stroke="#60a5fa" stroke-width="1.8">' +
        '<title>' +
        escapeXml(title) +
        '</title></circle>',
    );
  }

  // 峰值胶囊标牌。
  const peakBucket =
    peak ??
    points.reduce<AcpUsageTrendBucket | null>(
      (best, item) =>
        best === null || item.totalTokens > best.totalTokens ? item : best,
      null,
    );
  if (peakBucket) {
    const peakPoint = coordinates.find((point) => point.bucket.key === peakBucket.key);
    if (peakPoint) {
      const label =
        '峰值 ' + peakBucket.label + ' · ' + formatCompactTokenCount(peakBucket.totalTokens);
      const width = Math.max(96, label.length * 7 + 22);
      const x = Math.min(
        Math.max(TREND_PADDING.left, peakPoint.x - width / 2),
        TREND_VIEW_WIDTH - TREND_PADDING.right - width,
      );
      // 峰值胶囊稳落顶部留白区：绝不遮挡曲线，也绝不顶破网格。
      const y = Math.max(6, Math.min(TREND_PADDING.top - 26, peakPoint.y - 30));
      parts.push(
        '<g class="agy-console-trend-peak">' +
          '<rect x="' +
          round2(x) +
          '" y="' +
          round2(y) +
          '" width="' +
          round2(width) +
          '" height="22" rx="11" fill="rgba(59,130,246,0.22)" stroke="rgba(96,165,250,0.65)" stroke-width="1" />' +
          '<text x="' +
          round2(x + width / 2) +
          '" y="' +
          round2(y + 15) +
          '" text-anchor="middle" fill="#bfdbfe" font-size="11">' +
          escapeXml(label) +
          '</text>' +
          '</g>',
      );
    }
  }

  parts.push('</svg>');
  return parts.join('');
}
/* ------------------------------------------------------------------ *
 * 弹窗控制器
 * ------------------------------------------------------------------ */

/** 弹窗依赖的 BridgeClient 子集（便于单测注入假客户端）。 */
export type ConsoleModalClient = Pick<
  BridgeClient,
  | 'getAcpUsageDashboard'
  | 'refreshAcpQuota'
  | 'clearAcpUsage'
  | 'restartService'
  | 'setAcpPreferences'
  | 'triggerAcpKeepAliveNow'
  | 'getAcpAuthStatus'
  | 'startAcpWebLogin'
  | 'submitAcpWebLogin'
  | 'cancelAcpWebLogin'
  | 'refreshAcpAccount'
  | 'reconnectAcpAuth'
  | 'getAcpLogs'
  | 'clearAcpLogs'
  | 'setAcpDiagnosticDebug'
> &
  Partial<Pick<BridgeClient, 'getLanAccessStatus' | 'setLanAccess'>>;

/** 弹窗可更新的状态字段。 */
export interface ConsoleModalStatePatch {
  engineMode?: 'acp' | 'safe';
  lockedByEnv?: boolean;
  canRestartService?: boolean;
  acpSessionId?: string;
  bindingSummary?: string;
  contextUsage?: AcpContextUsage | null;
  quota?: OfficialQuotaSnapshot | null;
  statusText?: string;
  selectedModel?: string;
  /** 「兼容 assistant 续写预填」开关的实时状态（来自 STATUS_UPDATE 等推送）。 */
  compatAssistantPrefill?: boolean;
  /** 当前 ACP 会话保鲜策略（来自 STATUS_UPDATE 等推送）。 */
  acpSessionPolicy?: AcpSessionPolicy;
  /** 当前长对话预设保活配置（来自 STATUS_UPDATE 等推送）。 */
  acpKeepAlive?: AcpKeepAliveConfig;
  /**
   * 是否已预约「下一轮立刻保活」（来自 HELLO / STATUS_UPDATE 的实时推送）。
   *
   * 下一轮发送完成后服务端推送 `false`，按钮即时复位为普通态。
   */
  keepAlivePendingOnce?: boolean;
  /**
   * 「立刻保活」请求要携带的酒馆聊天键（空串 = 由服务端按活跃聊天解析）。
   *
   * 只影响 `POST /ui/acp/keepalive-now` 的 `chatKey` 字段，绝不参与渲染。
   */
  keepAliveChatKey?: string;
  /** 明细行可点击打开提示词查看器时的回调目标会话（缺省用行内 sessionId）。 */
  currentSessionId?: string;
  /** 当前登录账号展示名（后端探测到的真实谷歌邮箱，空串 = 未读到邮箱）。 */
  accountLabel?: string;
  /**
   * 是否已确认登录（#8）。
   *
   * 为 `true` 且 `accountLabel` 为空时必须展示「已登录（未读到邮箱）」。
   */
  authenticated?: boolean;
  /** 账号手动刷新的服务端冷却剩余秒数（由后端下发，缺省 0）。 */
  accountRefreshCooldownSec?: number;
}

/** 事件绑定目标的最小形状（Fake DOM / 真实 DOM 通吃）。 */
interface EventTargetLike {
  addEventListener?: (type: string, listener: (event: any) => void) => void;
  removeEventListener?: (type: string, listener: (event: any) => void) => void;
}

/** 安全绑定事件（缺失 / 抛错一律静默跳过）。 */
function attach(
  target: EventTargetLike | null | undefined,
  type: string,
  listener: (event: any) => void,
): void {
  try {
    target?.addEventListener?.(type, listener);
  } catch {
    // 环境不支持该事件：静默跳过，绝不影响其余交互。
  }
}

/** 安全解绑事件。 */
function detach(
  target: EventTargetLike | null | undefined,
  type: string,
  listener: (event: any) => void,
): void {
  try {
    target?.removeEventListener?.(type, listener);
  } catch {
    // 解绑失败绝不影响卸载流程。
  }
}

/** createConsoleModal 的可注入依赖。 */
export interface ConsoleModalOptions extends ConsoleModalStatePatch {
  client?: ConsoleModalClient;
  document?: Document;
  /** 可注入窗口（读取视口尺寸用，缺省读全局 window）。 */
  win?: Window;
  /** 轻提示（缺省静默）。 */
  toast?: (message: string) => void;
  /** 可注入时钟（单测用）。 */
  now?: () => number;
  /** 引擎模式切换回调（acp 表示切至 ACP，safe 表示切回安全模式）。 */
  onSwitchMode?: (mode: 'acp' | 'safe') => void | Promise<void>;
  /** 「清空本地统计」确认后的回调（缺省走 client.clearAcpUsage）。 */
  onClearUsage?: () => Promise<{ ok: boolean }> | { ok: boolean } | void;
  /** 「重启服务」确认后的回调（缺省走 client.restartService）。 */
  onRestartService?: () =>
    | Promise<RestartServiceResponse>
    | RestartServiceResponse
    | void;
  /** 可选局域网访问状态拉取钩子（缺省走 client.getLanAccessStatus）。 */
  fetchLanAccessStatus?: () => Promise<LanAccessStatusResponse>;
  /** 可选局域网访问切换钩子（缺省走 client.setLanAccess）。 */
  updateLanAccess?: (payload: LanAccessUpdateRequest) => Promise<LanAccessUpdateResponse>;
  /**
   * 「调用明细」某一行的提示词查看回调（缺省不启用行点击）。
   *
   * 只有记录确实携带 sessionId 时才会触发，绝不给无主记录伪造入口。
   */
  onInspectPrompts?: (opts: { sessionId?: string; chatKey?: string }) => void;
  /**
   * 账号 / 额度变化回调（网页登录、账号刷新、重连 ACP 成功之后触发）。
   *
   * acp-bootstrap.ts 借此同步状态栏额度胶囊 tooltip 里的账号名；
   * 回调自身抛错绝不影响弹窗渲染与后续交互。
   */
  onAccountLabelChange?: (opts: {
    accountLabel: string;
    /** 是否已确认登录（#8；状态栏 tooltip 据此渲染「已登录（未读到邮箱）」）。 */
    authenticated?: boolean;
    quota?: OfficialQuotaSnapshot;
  }) => void;
  /**
   * ⚡ 立刻保活的请求实现（缺省走 `client.triggerAcpKeepAliveNow`）。
   *
   * 由 acp-bootstrap 透传，保持既有「依赖注入而非模块耦合」的风格；
   * 单测可直接注入假实现，绝不触碰真实网络。
   */
  triggerAcpKeepAliveNow?: (
    payload: AcpKeepAliveNowRequest,
  ) => Promise<AcpKeepAliveNowResponse>;
  /**
   * 惰性解析当前酒馆聊天键（每次点击「立刻保活」时才求值）。
   *
   * 惰性求值是硬要求：宿主在弹窗创建瞬间可能还没拿到聊天身份，
   * 且人类可能在两次点击之间切换了聊天。
   */
  resolveKeepAliveChatKey?: () => string;
}

/** 弹窗控制器句柄。 */
export interface ConsoleModalHandle {
  /** 弹窗遮罩层根节点（恒存在，挂载由调用方负责）。 */
  root: HTMLElement;
  /** 打开弹窗（可指定初始 Tab；收边态下会先自动展开）。 */
  open(initialTab?: ConsoleTab): void;
  /** 关闭弹窗（同时隐藏边缘收起标签）。 */
  close(): void;
  /** 收起到浏览器边缘（隐藏面板，只保留边缘标签）。 */
  dock(): void;
  /** 从边缘标签展开悬浮窗。 */
  undock(): void;
  /** 是否处于边缘收起态。 */
  isDocked(): boolean;
  /** 打开 / 关闭切换（可指定初始 Tab）。 */
  toggle(initialTab?: ConsoleTab): void;
  /** 弹窗是否打开。 */
  isOpen(): boolean;
  /** 当前激活的 Tab。 */
  getActiveTab(): ConsoleTab;
  /** 当前周期（用量统计）。 */
  getActivePeriod(): AcpUsagePeriod;
  /** 当前周期（调用明细，独立于用量统计）。 */
  getDetailsPeriod(): AcpUsagePeriod;
  /** 合并状态并重渲染（弹窗关闭时只记录，不发任何请求）。 */
  updateState(patch: ConsoleModalStatePatch): void;
  /**
   * 服务重启完成后的恢复提示（收到新 HELLO 时由调用方触发）。
   *
   * 只做本地 UI 状态更新与一次轻提示，绝不发起任何网络请求。
   */
  notifyServiceRestarted(): void;
  /**
   * 按需刷新一次「诊断日志」（仅当弹窗已打开且停在「诊断日志」Tab 时真正发请求）。
   *
   * 给 SSE `ACP_TURN_ERROR` 的实时提示链路用：不在该 Tab 时零额外请求。
   */
  refreshLogsIfVisible(): void;
  /** 卸载：解绑全部事件、清理定时器并移除自建节点。 */
  dispose(): void;
}

function normalizeTab(value: unknown): ConsoleTab {
  return value === 'details' || value === 'control' || value === 'logs'
    ? value
    : 'usage';
}

function normalizePeriod(value: unknown): AcpUsagePeriod {
  return value === '7d' || value === '30d' || value === 'all' ? value : 'today';
}

/** 保活配置逐字段比较（两者皆按同一归一化口径）。 */
export function keepAliveConfigsEqual(
  left: AcpKeepAliveConfig | null | undefined,
  right: AcpKeepAliveConfig | null | undefined,
): boolean {
  const a = normalizeAcpKeepAliveConfig(left);
  const b = normalizeAcpKeepAliveConfig(right);
  return (
    a.mode === b.mode &&
    a.intervalTurns === b.intervalTurns &&
    a.customText === b.customText
  );
}

/** 保活文本字数提示（千分位，与服务端上限逐字对齐）。 */
export function formatKeepAliveCounter(length: number): string {
  const numeric = Number(length);
  const safe = Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
  return (
    safe.toLocaleString('en-US') +
    ' / ' +
    CONSOLE_KEEP_ALIVE_TEXT_MAX_LENGTH.toLocaleString('en-US') +
    ' 字'
  );
}

/** 创建 DOM 节点（带类名与文本）。 */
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

/** 创建按钮（统一 type / 类名 / 文案）。 */
function createButton(
  doc: Document,
  className: string,
  text: string,
): HTMLButtonElement {
  const button = createNode(doc, 'button', className, text);
  button.type = 'button';
  return button;
}

/** 把 SVG 字符串注入容器（非浏览器 DOM 下安全退化为纯文本）。 */
function setMarkup(node: HTMLElement, markup: string): void {
  try {
    const target = node as unknown as { innerHTML?: unknown };
    if (typeof target.innerHTML === 'string') {
      target.innerHTML = markup;
      return;
    }
  } catch {
    // 忽略：下面的文本回落同样能给出可读结果。
  }
  node.textContent = markup;
}
/**
 * 创建「用量与控制台」弹窗控制器。
 *
 * 返回句柄可直接挂到外部状态栏的「控制台」按钮上；弹窗根节点由调用方
 * 挂载进文档（便于单测在 Fake DOM 下完整验证 DOM 契约）。
 */
export function createConsoleModal(
  options: ConsoleModalOptions = {},
): ConsoleModalHandle {
  const doc: Document =
    options.document ?? (globalThis as { document: Document }).document;
  const client = options.client;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  /** 当前毫秒时间戳（统一走可注入时钟，便于单测精确控制二次确认窗口）。 */
  const nowMs = (): number => {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  };
  const toast = typeof options.toast === 'function' ? options.toast : () => {};
  /** ⚡ 立刻保活的请求实现：优先用注入实现，其次回落 BridgeClient 方法。 */
  const requestKeepAliveNow = async (
    payload: AcpKeepAliveNowRequest,
  ): Promise<AcpKeepAliveNowResponse> => {
    if (typeof options.triggerAcpKeepAliveNow === 'function') {
      return options.triggerAcpKeepAliveNow(payload);
    }
    if (client) return client.triggerAcpKeepAliveNow(payload);
    return {
      ok: false,
      pending: false,
      effectiveKind: null,
      chatKey: String(payload.chatKey ?? ''),
      engineMode: 'acp',
      error: CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT,
    };
  };
  /** 惰性解析本次预约要携带的聊天键（空串 = 交给服务端按活跃聊天解析）。 */
  const resolveKeepAliveChatKey = (): string => {
    if (typeof options.resolveKeepAliveChatKey === 'function') {
      try {
        return String(options.resolveKeepAliveChatKey() ?? '').trim();
      } catch {
        return keepAliveChatKey;
      }
    }
    return keepAliveChatKey;
  };

  /* ---------------- 本地状态 ---------------- */
  let disposed = false;
  let opened = false;
  let activeTab: ConsoleTab = 'usage';
  let period: AcpUsagePeriod = 'today';
  let dashboard: AcpUsageDashboardResponse | null = null;
  let detailsPeriod: AcpUsagePeriod = 'today';
  let detailsDashboard: AcpUsageDashboardResponse | null = null;
  let quota: OfficialQuotaSnapshot | null = options.quota ?? null;
  let usageLoading = false;
  let detailsLoading = false;
  let quotaBusy = false;
  let rankKind: ConsoleRankKind = 'model';
  let rankSort: ConsoleRankSort = 'tokens';
  let modeConfirmExpanded = false;
  let engineMode: 'acp' | 'safe' = options.engineMode === 'acp' ? 'acp' : 'safe';
  let lockedByEnv = options.lockedByEnv === true;
  let canRestartService = options.canRestartService === true;
  let lanAccess: LanAccessStatusResponse | null = null;
  let lanAccessLoading = false;
  let lanAccessBusy = false;
  let lanWizardMode: 'closed' | 'enable' | 'disable' = 'closed';
  let lanAuthChoice: 'password' | 'no_password' = 'password';
  let lanUsernameDraft = 'user';
  let lanPasswordDraft = '';
  let lanNotice: { kind: 'ok' | 'error'; text: string } | null = null;
  let acpSessionId = String(options.acpSessionId ?? '').trim();
  let bindingSummary = String(options.bindingSummary ?? '').trim();
  let contextUsage = normalizeAcpContextUsage(options.contextUsage);
  let statusText = String(options.statusText ?? '').trim();
  let selectedModel = String(options.selectedModel ?? '').trim();
  /** 「兼容 assistant 续写预填」开关状态（默认关闭，由服务端推送同步）。 */
  let compatAssistantPrefill = options.compatAssistantPrefill === true;
  /** 开关请求进行中（期间禁用，防连点重复提交）。 */
  let prefillSaving = false;

  /* ---------------- Batch 2：会话保鲜 / 长对话保活本地状态 ---------------- */

  /** 当前生效的会话保鲜策略（缺省 `sticky`，由服务端推送同步）。 */
  let sessionPolicy: AcpSessionPolicy = normalizeAcpSessionPolicy(
    options.acpSessionPolicy,
  );
  /** 策略请求进行中（期间分段按钮只换文案，绝不重复提交）。 */
  let sessionPolicySaving = false;
  /**
   * 「每轮无状态」二次确认截止时间戳（`0` = 当前不在确认态）。
   *
   * 首次点击只武装、绝不发请求；5 秒内再次点击才真正提交；
   * 超时 / 切档 / 关窗 / dispose 一律复位并清理定时器。
   */
  let statelessArmedUntil = 0;
  let statelessConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  /** 服务端已生效的保活配置（唯一可信真值，SSE 推送回写）。 */
  let keepAliveSaved: AcpKeepAliveConfig = normalizeAcpKeepAliveConfig(
    options.acpKeepAlive,
  );
  /**
   * 用户正在编辑的保活草稿（`null` = 当前没有未保存草稿）。
   *
   * 编辑保护的核心：草稿非 `null` 时后台 SSE 的 `updateState` 绝不覆盖，
   * 保证人类正在输入的多行文本不会被一次推送吞掉。
   */
  let keepAliveDraft: AcpKeepAliveConfig | null = null;
  /** 间隔输入框 / 多行文本框是否持有焦点（持焦期间同样不覆盖草稿）。 */
  let keepAliveEditing = false;
  /** 保活保存请求进行中。 */
  let keepAliveSaving = false;
  /** 保活保存的一次性轻反馈（成功绿 / 失败红，重绘后保留）。 */
  let keepAliveNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 多行文本框 / 间隔输入框的实时引用（重绘后重新绑定）。 */
  let keepAliveTextareaNode: HTMLTextAreaElement | null = null;
  let keepAliveIntervalNode: HTMLInputElement | null = null;
  /** 多行文本框的实时字数提示节点。 */
  let keepAliveCounterNode: HTMLElement | null = null;

  /* ---------------- ⚡ 立刻保活（一次性下轮保活）本地状态 ---------------- */

  /**
   * 是否已预约「下一轮立刻保活」。
   *
   * 唯一真值来自服务端 SSE 推送（`keepAlivePendingOnce`）；点击成功后用回执
   * 就地乐观更新，任何失败一律回滚，绝不留幻觉预约态。
   */
  let keepAlivePendingOnce = options.keepAlivePendingOnce === true;
  /** 「立刻保活」请求进行中（防重入，期间按钮禁用并显示「处理中…」）。 */
  let keepAliveNowBusy = false;
  /** 「立刻保活」的一次性轻反馈（成功 / 失败 / 取消，重绘后保留）。 */
  let keepAliveNowNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 目标酒馆聊天键（空串 = 由服务端按当前活跃聊天解析）。 */
  let keepAliveChatKey = String(options.keepAliveChatKey ?? '').trim();

  /** 当前生效的保活配置（有未保存草稿时以草稿为准，仅影响渲染）。 */
  const currentKeepAlive = (): AcpKeepAliveConfig =>
    keepAliveDraft ?? keepAliveSaved;
  /** 指定行点击时要用的目标会话 ID（空串表示按行内 sessionId 走）。 */
  let currentSessionId = String(options.currentSessionId ?? '').trim();

  /* ---------------- 账号与网页登录本地状态 ---------------- */

  /** 当前登录账号展示名（后端探测到的真实谷歌邮箱，空串 = 未读到邮箱）。 */
  let accountLabel = String(options.accountLabel ?? '').trim();
  /**
   * 是否已确认登录（#8）。
   *
   * `accountLabel` 为空**不**等于未登录：本字段为 `true` 时展示
   * {@link CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT}，只有 `false` 才展示「未登录」。
   */
  let authenticated = Boolean(options.accountLabel);
  /** 服务端最近一次下发的登录状态（waiting_code 时展开紧凑登录向导）。 */
  let authStatus: AcpAuthStatusResponse = createEmptyAcpAuthStatus();
  /** 「账号登录」卡片根节点（额度卡片快捷入口跳转后滚进可视区）。 */
  let authCardNode: HTMLElement | null = null;
  /** 网页登录发起 / 取消进行中。 */
  let authStarting = false;
  /** 授权码提交进行中（按钮显示「正在验证授权…」）。 */
  let authSubmitting = false;
  /** 重连 ACP 进行中。 */
  let authReconnecting = false;
  /** 账号手动刷新进行中（期间图标旋转且禁用）。 */
  let accountRefreshing = false;
  /**
   * 账号手动刷新的本地冷却截止时间戳。
   *
   * 额度卡片与「账号登录」卡片共享同一份冷却：任一处刷新两边同步。
   * 冷却期内**绝不常驻倒计时**，也绝不禁用按钮：只在重复点击时短时提示一次。
   */
  let accountCooldownUntil = 0;
  /** 授权码输入框草稿与实机引用（提交成功后清空并原位复位）。 */
  let authCodeDraft = '';
  let authCodeNode: HTMLInputElement | null = null;
  /** 登录卡片的一次性状态提示（成功绿 / 失败红，重绘后保留）。 */
  let authNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 「调用明细」按酒馆对话筛选（空串 = 全部对话）。 */
  let detailsChatFilter = '';

  /* ---------------- 诊断日志本地状态（纯按需加载，零轮询） ---------------- */

  /** 最近一次成功拉取的日志响应（空态也保留，用于区分「加载中」与「确实没有」）。 */
  let logsData: AcpLogsResponse | null = null;
  /** 当前级别筛选（只影响下一次手动拉取，绝不后台轮询）。 */
  let logLevelFilter: ConsoleLogLevelFilter = 'all';
  /** 已展开含义面板的日志 ID 集合（前端内存态，切换条目不重置）。 */
  const expandedLogIds = new Set<number>();
  /** 日志请求飞行中（期间「刷新」按钮只换文案，绝不重复发请求）。 */
  let logsLoading = false;
  /** 「复制报告」进行中。 */
  let logsCopying = false;
  /** 「清空」进行中。 */
  let logsClearing = false;
  /** 是否处于边缘收起态。 */
  let docked = false;
  /** 拖动中的位置与缩放后的尺寸（切换 Tab / 收边展开 / 关闭再打开全部保留）。 */
  let currentWidth = 0;
  let currentHeight = 0;
  let currentLeft = 0;
  let currentTop = 0;
  let hasPosition = false;
  let dockTop = 0;
  let hasDockTop = false;
  let resizing = false;
  let dragging = false;
  let dockDragged = false;
  /** 排行卡片宿主节点 / 胶囊组引用：切换排行维度时只原地重绘卡片内容。 */
  let rankCardHost: HTMLElement | null = null;
  let rankKindGroup: HTMLElement | null = null;
  let rankSortGroup: HTMLElement | null = null;
  const onInspectPrompts =
    typeof options.onInspectPrompts === 'function' ? options.onInspectPrompts : null;

  /** 官方额度冷却截止时间戳（本地时钟，仅用于点击拦截判定，绝不常驻倒计时）。 */
  let cooldownUntil = 0;
  /**
   * 「Debug 详细诊断日志」开关的本地镜像（默认关闭）。
   *
   * 完全由服务端 `debugEnabled` 回执驱动：切换成功后才采纳响应值，
   * 失败时回滚到调用前的旧值，绝不让界面与后端状态分叉。
   */
  let debugEnabled = false;
  /** Debug 开关请求飞行中（期间禁用，绝不重复提交）。 */
  let debugToggling = false;
  /** 「重启服务」原地二次确认截止时间戳。 */
  let restartArmedUntil = 0;
  /** 「清空本地统计」原地二次确认截止时间戳。 */
  let clearArmedUntil = 0;
  /** 服务重启进行中（收到新 HELLO 后复位）。 */
  let restarting = false;
  /** 重启完成提示（收到新 HELLO 后展示）。 */
  let restartReady = false;

  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let restartWatchdog: ReturnType<typeof setTimeout> | null = null;

  /** 控制中心两个原地二次确认按钮的实时引用（渲染后才会存在）。 */
  let restartButton: HTMLButtonElement | null = null;
  let clearButton: HTMLButtonElement | null = null;
  let quotaRefreshButton: HTMLButtonElement | null = null;
  /**
   * 全部「刷新额度」按钮（额度卡片标题行 + 控制中心账号区，#5）。
   *
   * 两处共用同一套 `refreshQuota()` 回调、加载态、冷却态与结果反馈：
   * 点击任一处刷新后两边数据同步更新，绝不允许出现两份互不相干的额度请求。
   */
  let quotaRefreshButtons: HTMLButtonElement[] = [];
  /** 账号区独有文案的「刷新额度」按钮（title / aria-label 与额度卡片区分）。 */
  let accountQuotaRefreshButtons: HTMLButtonElement[] = [];
  /** 账号刷新图标按钮（额度卡片 / 登录卡片共享同一份状态）。 */
  let accountRefreshButtons: HTMLButtonElement[] = [];
  /**
   * 冷却期内重复点击时的一次性短提示节点与定时器。
   *
   * 两个提示各自独立：额度卡片标题行一枚，账号行（两处卡片）各一枚；
   * 隐藏时统一走 `hidden` 属性，隐藏态不占任何纵向空间。
   */
  let quotaCooldownHints: HTMLElement[] = [];
  let accountCooldownHints: HTMLElement[] = [];
  /**
   * 两组冷却短提示的自动隐藏截止时间戳（0 = 当前不展示）。
   *
   * 提示状态只存时间戳：任何一次重绘重建节点后都能按 `now() < until` 恢复，
   * 绝不会因为一次列表刷新就把刚弹出的提示吞掉。
   */
  let quotaCooldownHintUntil = 0;
  let accountCooldownHintUntil = 0;
  let quotaCooldownHintTimer: ReturnType<typeof setTimeout> | null = null;
  let accountCooldownHintTimer: ReturnType<typeof setTimeout> | null = null;

  /* ---------------- 根节点骨架 ---------------- */
  const backdrop = createNode(doc, 'div', 'agy-console-backdrop agy-hidden');
  backdrop.id = CONSOLE_MODAL_BACKDROP_ID;
  backdrop.dataset.open = 'false';
  backdrop.dataset.docked = 'false';

  const modal = createNode(doc, 'div', 'agy-console-modal');
  modal.id = CONSOLE_MODAL_ID;
  modal.setAttribute('role', 'dialog');
  // 非阻塞悬浮层：外层透明穿透，绝不阻断底层酒馆操作。
  modal.setAttribute('aria-modal', 'false');
  modal.setAttribute('aria-label', CONSOLE_MODAL_TITLE);
  modal.dataset.open = 'false';
  modal.dataset.docked = 'false';

  /** 边缘收起标签（竖排黑曜石胶囊，点击一键展开）。 */
  const dockTab = createButton(doc, 'agy-console-dock agy-hidden', '');
  dockTab.id = CONSOLE_MODAL_DOCK_ID;
  dockTab.dataset.agyAction = 'undock';
  dockTab.dataset.open = 'false';
  dockTab.title = CONSOLE_UNDOCK_TOOLTIP;
  dockTab.setAttribute('aria-label', CONSOLE_UNDOCK_TOOLTIP);
  dockTab.append(
    createNode(doc, 'span', 'agy-console-dock-arrow', '‹'),
    createNode(doc, 'span', 'agy-console-dock-label', CONSOLE_DOCK_TAB_LABEL),
  );

  const head = createNode(doc, 'div', 'agy-console-head');
  const titleGroup = createNode(doc, 'div', 'agy-console-title-group');
  const title = createNode(doc, 'span', 'agy-console-title', CONSOLE_MODAL_TITLE);
  const versionBadge = createNode(
    doc,
    'span',
    'agy-console-version',
    `v${EXTENSION_UI_VERSION}`,
  );
  versionBadge.dataset.agyRole = 'console-version';
  titleGroup.append(title, versionBadge);
  const headActions = createNode(doc, 'div', 'agy-console-head-actions');
  const dockButton = createButton(doc, 'agy-console-icon-btn agy-console-dock-btn', '');
  dockButton.dataset.agyAction = 'dock';
  dockButton.title = CONSOLE_DOCK_TOOLTIP;
  dockButton.setAttribute('aria-label', CONSOLE_DOCK_TOOLTIP);
  // 收边按钮纯图标化：圆角矩形边框 + 内部实心竖条，全部由 style.css 绘制。
  const dockGlyph = createNode(doc, 'span', 'agy-dock-glyph');
  dockGlyph.setAttribute('aria-hidden', 'true');
  dockGlyph.append(createNode(doc, 'span', 'agy-dock-glyph-bar'));
  dockButton.append(dockGlyph);
  const closeButton = createButton(
    doc,
    'agy-console-icon-btn agy-console-close',
    CONSOLE_CLOSE_BUTTON_TEXT,
  );
  closeButton.dataset.agyAction = 'close';
  closeButton.setAttribute('aria-label', CONSOLE_CLOSE_BUTTON_TOOLTIP);
  closeButton.title = CONSOLE_CLOSE_BUTTON_TOOLTIP;
  headActions.append(dockButton, closeButton);
  head.append(titleGroup, headActions);

  const tabBar = createNode(doc, 'div', 'agy-console-tabs');
  tabBar.setAttribute('role', 'tablist');
  const tabButtons = new Map<ConsoleTab, HTMLButtonElement>();
  (Object.keys(CONSOLE_TAB_LABELS) as ConsoleTab[]).forEach((tab) => {
    const button = createButton(doc, 'agy-console-tab', CONSOLE_TAB_LABELS[tab]);
    button.dataset.tab = tab;
    button.setAttribute('role', 'tab');
    button.addEventListener('click', () => {
      setTab(tab);
    });
    tabButtons.set(tab, button);
    tabBar.append(button);
  });

  const body = createNode(doc, 'div', 'agy-console-body');

  /* ---------------- 三个缩放手柄 ---------------- */
  const resizeE = createNode(doc, 'div', 'agy-console-resize-e');
  resizeE.dataset.agyAction = 'resize-e';
  const resizeS = createNode(doc, 'div', 'agy-console-resize-s');
  resizeS.dataset.agyAction = 'resize-s';
  const resizeSE = createNode(doc, 'div', 'agy-console-resize-se');
  resizeSE.dataset.agyAction = 'resize-se';

  modal.append(head, tabBar, body, resizeE, resizeS, resizeSE);
  backdrop.append(modal, dockTab);

  /* ---------------- 视口与尺寸计算 ---------------- */

  const win: Window | undefined =
    options.win ?? (globalThis as unknown as { window?: Window }).window;

  const readViewport = (): { width: number; height: number } => {
    const rawWin = win as unknown as
      | { innerWidth?: number; innerHeight?: number }
      | undefined;
    const width = Number(rawWin?.innerWidth);
    const height = Number(rawWin?.innerHeight);
    return {
      width: Number.isFinite(width) && width > 0 ? width : 1280,
      height: Number.isFinite(height) && height > 0 ? height : 720,
    };
  };

  /**
   * 把窗口尺寸夹取到视口可用范围内。
   *
   * 最小保护尺寸同样要随视口收敛：横屏 844x390 等矮视口下，
   * `Math.max(MIN_HEIGHT, 可用高度)` 会强行撑破屏幕，因此这里先把
   * 最小值收敛到可用高度内，再用它做下界夹取。
   */
  const clampSize = (
    width: number,
    height: number,
  ): { width: number; height: number } => {
    const view = readViewport();
    const availWidth = Math.max(240, view.width - CONSOLE_VIEWPORT_GUTTER * 2);
    const availHeight = Math.max(220, view.height - CONSOLE_VIEWPORT_GUTTER * 2);
    const effectiveMinWidth = Math.min(CONSOLE_MODAL_MIN_WIDTH, availWidth);
    const effectiveMinHeight = Math.min(CONSOLE_MODAL_MIN_HEIGHT, availHeight);
    const wantWidth = Number.isFinite(width)
      ? Math.round(width)
      : CONSOLE_MODAL_DEFAULT_WIDTH;
    const wantHeight = Number.isFinite(height)
      ? Math.round(height)
      : CONSOLE_MODAL_DEFAULT_HEIGHT;
    return {
      width: Math.min(availWidth, Math.max(effectiveMinWidth, wantWidth)),
      height: Math.min(availHeight, Math.max(effectiveMinHeight, wantHeight)),
    };
  };

  /**
   * 把弹窗位置夹取到视口内：窗口四边始终完整可见，绝不只剩一条可见窄带。
   *
   * - 起始边界固定为视口安全留白；
   * - 终止边界 = 视口尺寸 - 窗口尺寸 - 安全留白；
   * - 窗口大于视口时终止边界退化为起始边界，标题栏依旧停在可抓取的位置。
   */
  const clampPosition = (
    left: number,
    top: number,
    width: number,
    height: number,
  ): { left: number; top: number } => {
    const view = readViewport();
    const gutter = CONSOLE_VIEWPORT_GUTTER;
    const minLeft = gutter;
    const maxLeft = Math.max(minLeft, view.width - width - gutter);
    const minTop = gutter;
    const maxTop = Math.max(minTop, view.height - height - gutter);
    return {
      left: Math.min(maxLeft, Math.max(minLeft, Math.round(left))),
      top: Math.min(maxTop, Math.max(minTop, Math.round(top))),
    };
  };

  /** 写入位置（只写 left / top，绝不触碰 width / height 等尺寸属性）。 */
  const writePosition = (left: number, top: number): void => {
    currentLeft = left;
    currentTop = top;
    hasPosition = true;
    modal.style.left = left + 'px';
    modal.style.top = top + 'px';
  };

  const applySize = (width: number, height: number): void => {
    const next = clampSize(width, height);
    currentWidth = next.width;
    currentHeight = next.height;
    modal.style.width = next.width + 'px';
    modal.style.height = next.height + 'px';
    // 放大后若窗口边缘越出视口，立即按新尺寸重新夹取位置，
    // 保证缩放手柄与标题栏始终留在可点击区域内。
    if (hasPosition) {
      const clamped = clampPosition(
        currentLeft,
        currentTop,
        next.width,
        next.height,
      );
      writePosition(clamped.left, clamped.top);
    }
  };

  const applyPosition = (left: number, top: number): void => {
    const size = measureSize();
    const next = clampPosition(left, top, size.width, size.height);
    writePosition(next.left, next.top);
  };

  const ensureInitialPosition = (): void => {
    if (docked) return;
    const view = readViewport();
    const size = clampSize(
      currentWidth > 0 ? currentWidth : CONSOLE_MODAL_DEFAULT_WIDTH,
      currentHeight > 0 ? currentHeight : CONSOLE_MODAL_DEFAULT_HEIGHT,
    );
    if (!hasPosition) {
      const left = Math.max(
        CONSOLE_VIEWPORT_GUTTER,
        Math.round((view.width - size.width) / 2),
      );
      const top = Math.max(
        CONSOLE_VIEWPORT_GUTTER,
        Math.round((view.height - size.height) / 2),
      );
      applyPosition(left, top);
      return;
    }
    applyPosition(currentLeft, currentTop);
  };

  /**
   * 纵向拖动收边标签：只写 top，绝不覆写 bottom / left / height。
   *
   * 使用函数声明而非 const 箭头函数：`dock()` 与标签拖动都要在模块装配
   * 完成后才调用它，避免与 `readViewport` 形成初始化期的循环依赖。
   */
  function applyDockTop(top: number): void {
    const view = readViewport();
    const minTop = 48;
    const maxTop = Math.max(minTop, view.height - 120);
    dockTop = Math.min(maxTop, Math.max(minTop, Math.round(top)));
    hasDockTop = true;
    dockTab.style.top = dockTop + 'px';
  }

  const measureSize = (): { width: number; height: number } => {
    if (currentWidth > 0 && currentHeight > 0) {
      return { width: currentWidth, height: currentHeight };
    }
    const view = readViewport();
    return clampSize(
      Math.min(CONSOLE_MODAL_DEFAULT_WIDTH, view.width * 0.92),
      Math.min(CONSOLE_MODAL_DEFAULT_HEIGHT, view.height * 0.84),
    );
  };

  /* ---------------- 拖拽缩放（pointerdown + setPointerCapture） ---------------- */

  const startResize = (mode: 'e' | 's' | 'se', event: any): void => {
    if (disposed || resizing || docked) return;
    const startX = Number(event?.clientX) || 0;
    const startY = Number(event?.clientY) || 0;
    const base = measureSize();
    const handleTarget = event?.currentTarget as EventTargetLike | null;
    resizing = true;
    try {
      event?.preventDefault?.();
    } catch {
      // 无 preventDefault 的合成事件：忽略即可。
    }
    try {
      const handle = handleTarget as { setPointerCapture?: (id: any) => void } | null;
      if (handle && typeof handle.setPointerCapture === 'function') {
        handle.setPointerCapture(event?.pointerId);
      }
    } catch {
      // 指针捕获不被支持：退化为普通移动监听。
    }

    const onMove = (moveEvent: any): void => {
      if (!resizing) return;
      const dx = (Number(moveEvent?.clientX) || 0) - startX;
      const dy = (Number(moveEvent?.clientY) || 0) - startY;
      applySize(
        mode === 's' ? base.width : base.width + dx,
        mode === 'e' ? base.height : base.height + dy,
      );
    };

    const finish = (upEvent: any): void => {
      resizing = false;
      detach(doc as unknown as EventTargetLike, 'pointermove', onMove);
      detach(doc as unknown as EventTargetLike, 'pointerup', finish);
      detach(doc as unknown as EventTargetLike, 'pointercancel', finish);
      detach(handleTarget, 'pointermove', onMove);
      detach(handleTarget, 'pointerup', finish);
      detach(handleTarget, 'pointercancel', finish);
      try {
        const handle = handleTarget as {
          releasePointerCapture?: (id: any) => void;
        } | null;
        if (handle && typeof handle.releasePointerCapture === 'function') {
          handle.releasePointerCapture(upEvent?.pointerId);
        }
      } catch {
        // 释放指针捕获失败绝不影响后续拖拽。
      }
    };

    attach(doc as unknown as EventTargetLike, 'pointermove', onMove);
    attach(doc as unknown as EventTargetLike, 'pointerup', finish);
    attach(doc as unknown as EventTargetLike, 'pointercancel', finish);
    attach(handleTarget, 'pointermove', onMove);
    attach(handleTarget, 'pointerup', finish);
    attach(handleTarget, 'pointercancel', finish);
  };

  attach(resizeE as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startResize('e', event);
  });
  attach(resizeS as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startResize('s', event);
  });
  attach(resizeSE as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startResize('se', event);
  });

  /* ---------------- 标题栏拖动移动 ---------------- */

  const startDrag = (event: any): void => {
    if (disposed || resizing || dragging || docked) return;
    if (typeof event?.button === 'number' && event.button !== 0) return;
    const rawTarget = event?.target as { closest?: (sel: string) => unknown } | null;
    if (rawTarget && typeof rawTarget.closest === 'function') {
      if (
        rawTarget.closest(
          'button, input, select, textarea, a, .agy-console-head-actions',
        )
      ) {
        return;
      }
    }
    ensureInitialPosition();
    const startX = Number(event?.clientX) || 0;
    const startY = Number(event?.clientY) || 0;
    const baseLeft = currentLeft;
    const baseTop = currentTop;
    const handleTarget = head as unknown as EventTargetLike;
    dragging = true;
    modal.classList.add('is-dragging');
    try {
      event?.preventDefault?.();
    } catch {
      // 无 preventDefault 的合成事件忽略即可。
    }
    try {
      const handle = handleTarget as { setPointerCapture?: (id: any) => void };
      if (typeof handle.setPointerCapture === 'function') {
        handle.setPointerCapture(event?.pointerId);
      }
    } catch {
      // 不支持指针捕获时退化为全局移动监听。
    }

    const onMove = (moveEvent: any): void => {
      if (!dragging) return;
      const dx = (Number(moveEvent?.clientX) || 0) - startX;
      const dy = (Number(moveEvent?.clientY) || 0) - startY;
      applyPosition(baseLeft + dx, baseTop + dy);
    };

    const finish = (upEvent: any): void => {
      dragging = false;
      modal.classList.remove('is-dragging');
      detach(doc as unknown as EventTargetLike, 'pointermove', onMove);
      detach(doc as unknown as EventTargetLike, 'pointerup', finish);
      detach(doc as unknown as EventTargetLike, 'pointercancel', finish);
      detach(handleTarget, 'pointermove', onMove);
      detach(handleTarget, 'pointerup', finish);
      detach(handleTarget, 'pointercancel', finish);
      try {
        const handle = handleTarget as { releasePointerCapture?: (id: any) => void };
        if (handle && typeof handle.releasePointerCapture === 'function') {
          handle.releasePointerCapture(upEvent?.pointerId);
        }
      } catch {
        // 释放捕获失败不影响后续交互。
      }
    };

    attach(doc as unknown as EventTargetLike, 'pointermove', onMove);
    attach(doc as unknown as EventTargetLike, 'pointerup', finish);
    attach(doc as unknown as EventTargetLike, 'pointercancel', finish);
    attach(handleTarget, 'pointermove', onMove);
    attach(handleTarget, 'pointerup', finish);
    attach(handleTarget, 'pointercancel', finish);
  };

  attach(head as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startDrag(event);
  });

  /* ---------------- 边缘标签纵向拖动 ---------------- */

  attach(dockTab as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    if (disposed || !docked) return;
    if (typeof event?.button === 'number' && event.button !== 0) return;
    const startY = Number(event?.clientY) || 0;
    const view = readViewport();
    const baseTop = hasDockTop ? dockTop : Math.round(view.height * 0.56);
    let moved = false;
    dockDragged = false;
    const handleTarget = dockTab as unknown as EventTargetLike;

    const onMove = (moveEvent: any): void => {
      const dy = (Number(moveEvent?.clientY) || 0) - startY;
      if (!moved && Math.abs(dy) < 5) return;
      moved = true;
      dockDragged = true;
      applyDockTop(baseTop + dy);
    };

    const finish = (): void => {
      detach(doc as unknown as EventTargetLike, 'pointermove', onMove);
      detach(doc as unknown as EventTargetLike, 'pointerup', finish);
      detach(doc as unknown as EventTargetLike, 'pointercancel', finish);
      detach(handleTarget, 'pointermove', onMove);
      detach(handleTarget, 'pointerup', finish);
      detach(handleTarget, 'pointercancel', finish);
    };

    attach(doc as unknown as EventTargetLike, 'pointermove', onMove);
    attach(doc as unknown as EventTargetLike, 'pointerup', finish);
    attach(doc as unknown as EventTargetLike, 'pointercancel', finish);
    attach(handleTarget, 'pointermove', onMove);
    attach(handleTarget, 'pointerup', finish);
    attach(handleTarget, 'pointercancel', finish);
  });

  /* ---------------- 边缘收起 / 展开 ---------------- */

  /**
   * 收边标签首次落位的明确 `top` 像素值。
   *
   * 酒馆手机端 `html` 高度会退化为 0，CSS 里的视口百分比一旦退化，
   * 两枚收边标签就会全部挤到同一个纵坐标而重叠。因此首次收边时
   * 直接按视口高度算出互不重叠的像素值：控制台标签排在提示词标签之后，
   * 且始终给底部输入区留出安全余量。
   */
  const resolveDockTop = (view: { height: number }): number => {
    const preferred = Math.max(
      Math.round(view.height * 0.56),
      Math.round(view.height * 0.28) + 124,
    );
    return Math.min(
      preferred,
      Math.max(16, view.height - 96),
    );
  };

  const dock = (): void => {
    if (disposed || !opened || docked) return;
    docked = true;
    modal.classList.add('agy-hidden');
    modal.dataset.docked = 'true';
    backdrop.dataset.docked = 'true';
    dockTab.classList.remove('agy-hidden');
    dockTab.dataset.open = 'true';
    // 首次收边即写入明确像素值：绝不听任 % 在退化包含块里算成 0。
    if (!hasDockTop) {
      applyDockTop(resolveDockTop(readViewport()));
      return;
    }
    dockTab.style.top = dockTop + 'px';
  };

  const undock = (): void => {
    if (disposed || !opened || !docked) return;
    docked = false;
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.docked = 'false';
    backdrop.dataset.docked = 'false';
    ensureInitialPosition();
  };

  /* ---------------- 通用小组件 ---------------- */

  const sectionCard = (
    titleText: string,
  ): { card: HTMLElement; content: HTMLElement } => {
    const card = createNode(doc, 'section', 'agy-console-card');
    const header = createNode(doc, 'div', 'agy-console-card-head');
    const heading = createNode(doc, 'span', 'agy-console-card-title', titleText);
    header.append(heading);
    const content = createNode(doc, 'div', 'agy-console-card-body');
    card.append(header, content);
    return { card, content };
  };

  const meterBar = (
    percent: number,
    tone: 'blue' | 'orange' | 'green' | 'red',
  ): HTMLElement => {
    const track = createNode(doc, 'div', 'agy-console-meter');
    const fill = createNode(doc, 'i', 'agy-console-meter-fill agy-console-tone-' + tone);
    const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
    fill.style.width = clamped + '%';
    track.append(fill);
    track.dataset.percent = String(Math.round(clamped));
    return track;
  };

  /** 按剩余百分比取色调：越少越危险。 */
  const remainingTone = (percent: number): 'green' | 'orange' | 'red' => {
    if (percent >= 70) return 'green';
    if (percent >= 30) return 'orange';
    return 'red';
  };

  const pillGroup = <T extends string>(
    items: ReadonlyArray<{ value: T; label: string }>,
    active: T,
    onPick: (value: T) => void,
    className: string,
  ): HTMLElement => {
    const group = createNode(doc, 'div', className);
    group.setAttribute('role', 'group');
    for (const item of items) {
      const button = createButton(
        doc,
        'agy-console-pill' + (item.value === active ? ' is-active' : ''),
        item.label,
      );
      button.dataset.value = item.value;
      button.setAttribute('aria-pressed', item.value === active ? 'true' : 'false');
      button.addEventListener('click', () => onPick(item.value));
      group.append(button);
    }
    return group;
  };

  /** 就地同步胶囊组的激活态（不重建节点，绝不丢焦点）。 */
  const syncPillGroup = (group: HTMLElement | null, active: string): void => {
    if (!group) return;
    for (const child of group.children) {
      const button = child as unknown as {
        dataset?: { value?: string };
        classList?: { toggle: (name: string, force?: boolean) => boolean };
        setAttribute: (name: string, value: string) => void;
      };
      const matched = button?.dataset?.value === active;
      button.classList?.toggle('is-active', matched);
      button.setAttribute('aria-pressed', matched ? 'true' : 'false');
    }
  };

  /* ---------------- 数据加载（纯按需，绝不轮询） ---------------- */

  /**
   * 把服务端下发的额度冷却秒数落到本地截止时间戳。
   *
   * 红线：只**延长**本地冷却，绝不因为一次 0 冷却的投影把人类刚点出来的
   * 30 秒保护期提前解除；本函数只影响点击拦截，绝不渲染常驻倒计时。
   */
  const syncQuotaCooldown = (seconds: unknown): void => {
    const sec = Math.max(0, Math.trunc(Number(seconds) || 0));
    if (sec <= 0) return;
    cooldownUntil = Math.max(cooldownUntil, now() + sec * 1000);
  };

  /**
   * 用量看板请求序号：只允许**最后一次**发起的周期请求落地。
   *
   * 人类快速连点「今日 → 本周 → 本月」时，三次请求可能乱序返回；没有这道
   * 闸门时先发的旧周期响应会覆盖后发的新周期，图表与周期按钮直接对不上。
   */
  let usageRequestSeq = 0;
  let detailsRequestSeq = 0;

  /** 同步用量看板响应中附带的额度 / 账号元数据（两个 Tab 共用同源口径）。 */
  const syncMetadataFromDashboard = (response: AcpUsageDashboardResponse): void => {
    if (response.quota) {
      quota = response.quota;
      syncQuotaCooldown(response.quota.cooldownRemainingSec);
    }
    // 用量看板可能带回当前登录账号：只采纳非空真实值，绝不用占位覆盖；
    // 账号真的变化时同步给状态栏额度胶囊 tooltip（只同步账号，绝不回灌旧额度）。
    //
    // #8 / W8 U-10：`accountLabel` 与 `authenticated` 必须**同源更新**，
    // 服务端本轮明确回空串时必须按同一套规则重新判定，绝不残留上一轮的已登录态。
    const previousLabel = accountLabel;
    const previousAuthenticated = authenticated;
    accountLabel = response.accountLabel || '';
    authenticated = resolveAuthStatusAuthenticated(response);
    if (previousLabel !== accountLabel || previousAuthenticated !== authenticated) {
      emitAccountChange(false);
    }
    syncAccountCooldown(response.accountCooldownRemainingSec);
  };

  const loadUsage = async (nextPeriod: AcpUsagePeriod): Promise<void> => {
    if (disposed || !client) return;
    const seq = ++usageRequestSeq;
    usageLoading = true;
    render();
    try {
      const response = await client.getAcpUsageDashboard(nextPeriod);
      // 竞态守卫：已销毁 / 已有更新请求 / 响应周期与本次请求不符，一律丢弃。
      if (disposed || seq !== usageRequestSeq || response.period !== nextPeriod) return;
      dashboard = response;
      // 若「调用明细」恰好处于同一周期且没有独立请求在途，顺带刷新明细快照，
      // 避免跨 Tab 切换瞬间出现旧快照闪动；周期不同时绝不互串。
      if (nextPeriod === detailsPeriod && !detailsLoading) {
        detailsDashboard = response;
      }
      syncMetadataFromDashboard(response);
    } catch {
      // 请求失败只保留既有快照，绝不弹错打断阅读。
    } finally {
      // 只有最后一次请求才有权收掉加载态：过期请求若在这里清标志，
      // 会把仍在飞行中的新周期请求误标成「已加载完成」。
      if (seq === usageRequestSeq) {
        usageLoading = false;
        if (!disposed) render();
      }
    }
  };

  const loadDetails = async (nextPeriod: AcpUsagePeriod): Promise<void> => {
    if (disposed || !client) return;
    const seq = ++detailsRequestSeq;
    detailsLoading = true;
    render();
    try {
      const response = await client.getAcpUsageDashboard(nextPeriod);
      // 竞态守卫：已销毁 / 已有更新请求 / 响应周期与本次请求不符，一律丢弃。
      if (disposed || seq !== detailsRequestSeq || response.period !== nextPeriod) return;
      detailsDashboard = response;
      syncMetadataFromDashboard(response);
    } catch {
      // 请求失败只保留既有快照，绝不弹错打断阅读。
    } finally {
      if (seq === detailsRequestSeq) {
        detailsLoading = false;
        if (!disposed) render();
      }
    }
  };

  const refreshQuota = async (): Promise<void> => {
    if (disposed || !client || quotaBusy) return;
    // 红线：冷却期内点击一律前端拦截，绝不发起任何网络请求。
    if (remainingCooldownSec() > 0) {
      showQuotaCooldownHint();
      return;
    }
    quotaBusy = true;
    render();
    try {
      const response = await client.refreshAcpQuota();
      if (disposed) return;
      quota = response.quota;
      syncQuotaCooldown(response.quota.cooldownRemainingSec);
      // 刷新额度同时带回当前登录账号：与状态栏额度胶囊 tooltip 保持同步。
      // #8 / W8 U-10：同样按「本次响应」重新判定，绝不残留上一轮已登录态。
      const previousLabel = accountLabel;
      const previousAuthenticated = authenticated;
      accountLabel = response.accountLabel || '';
      authenticated = resolveAuthStatusAuthenticated(response);
      if (previousLabel !== accountLabel || previousAuthenticated !== authenticated) {
        emitAccountChange(false);
      }
      syncAccountCooldown(response.accountCooldownRemainingSec);
      // 服务端明确拦截（或成功但未下发剩余秒数）时，本地都要落到 30 秒兜底，
      // 保证冷却期内再点绝不发请求。
      if (response.cooldown || response.ok) {
        if (remainingCooldownSec() <= 0) {
          syncQuotaCooldown(CONSOLE_QUOTA_REFRESH_COOLDOWN_SEC);
        }
      }
      if (!response.ok) {
        toast('获取官方剩余额度失败，请稍后重试');
      } else if (response.cooldown) {
        // 本地未记录冷却但服务端拦截：同步本地截止时间并给出同一条短提示。
        showQuotaCooldownHint();
      }
    } catch {
      // 不再完全静默：网络异常 / 服务端 5xx 也要给出可读反馈，
      // 否则人类只会看到按钮转一圈又恢复，误以为「额度就是这么低」。
      if (!disposed) toast(CONSOLE_QUOTA_REFRESH_FAILED_TEXT);
    } finally {
      quotaBusy = false;
      if (!disposed) render();
    }
  };

  /* ---------------- 账号与网页登录（纯按需，绝不轮询） ---------------- */

  /** 服务端文案可读性过滤：只接受含中文的人类可读文案，英文机器码一律本地兜底。 */
  const readableAuthMessage = (raw: string): string => {
    const text = String(raw ?? '').trim();
    return /[\u4e00-\u9fa5]/.test(text) ? text : '';
  };

  /** 登录链接安全校验：必须严格以 Google 账号域名开头且不含空白字符。 */
  const isSafeAuthUrl = (url: string | null | undefined): boolean => {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed.startsWith('https://accounts.google.com/')) return false;
    return !/[\s\u0000-\u001f]/.test(trimmed);
  };

  /**
   * 账号展示文案（#8：严格三态，两处展示共用）。
   *
   * 1. 有真实邮箱 → 直接展示邮箱；
   * 2. 无邮箱但已确认登录 → 「已登录（未读到邮箱）」；
   * 3. 其余（真正未登录）→ 「未登录」。
   */
  const accountDisplayText = (): string => {
    if (accountLabel) return accountLabel;
    return authenticated
      ? CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT
      : CONSOLE_ACCOUNT_EMPTY_TEXT;
  };

  /**
   * 通知外部（状态栏额度胶囊 tooltip）同步账号与额度。
   *
   * `withQuota === false` 时只同步账号名，避免把控制台里较旧的额度快照
   * 反向覆盖状态栏刚刷新到的新值。
   */
  const emitAccountChange = (withQuota = true): void => {
    const callback = options.onAccountLabelChange;
    if (typeof callback !== 'function') return;
    try {
      callback({
        accountLabel,
        authenticated,
        ...(withQuota && quota ? { quota } : {}),
      });
    } catch {
      // 回调异常绝不影响弹窗自身渲染。
    }
  };

  /**
   * 吸收服务端登录状态（只采纳确实下发过的字段，绝不用占位覆盖真实邮箱）。
   *
   * 关键规则（#8 / W8 U-10 回归）：服务端 `accountLabel` 为空串时，`authenticated`
   * **必须按本次响应重新判定**，绝不允许上一轮的 `true`（例如切号前的真实邮箱）
   * 泄漏到本轮未登录响应上：
   * 1. 显式收到 `authenticated: true` → 设为 `true`（渲染「已登录（未读到邮箱）」）；
   * 2. 显式收到 `authenticated: false` → 设为 `false`（渲染「未登录」）；
   * 3. 收到 `authenticated === undefined` 时，只有仍在「登录进行中」或本轮额度确实可用
   *    （`quota.available === true`）才算已登录；否则一律复位为 `false`。
   *
   * 同时兼容 `state === 'success'`：登录流程刚成功时后端可能还没探测到邮箱，
   * 此时 `authenticated === undefined` 也必须视为已登录。
   */
  const applyAuthStatus = (status: AcpAuthStatusResponse | null): void => {
    if (!status) return;
    authStatus = status;
    // 真实邮箱优先：拿到非空邮箱就重置内存账号展示值。
    if (status.accountLabel) accountLabel = status.accountLabel;
    else accountLabel = '';
    authenticated = resolveAuthStatusAuthenticated(status);
    if (status.quota) quota = status.quota;
    syncAccountCooldown(status.accountCooldownRemainingSec);
  };

  /** 是否为「登录进行中」状态（决定主按钮禁用与向导展开）。 */
  const isAuthRunning = (): boolean =>
    authStarting ||
    authStatus.state === 'starting' ||
    authStatus.state === 'waiting_code' ||
    authStatus.state === 'exchanging';

  /* ---------------- 账号手动刷新（30 秒本地冷却，绝不后台轮询） ---------------- */

  /**
   * 把服务端下发的冷却秒数落到本地截止时间戳。
   *
   * 红线：只在服务端确实下发正数时**延长**本地冷却，绝不因为一次
   * 0 冷却的投影把人类刚点出来的 30 秒保护期提前解除。
   */
  const syncAccountCooldown = (seconds: unknown): void => {
    const sec = Math.max(0, Math.trunc(Number(seconds) || 0));
    if (sec <= 0) return;
    accountCooldownUntil = Math.max(accountCooldownUntil, now() + sec * 1000);
  };

  /** 账号手动刷新剩余冷却秒数（点击时实时判定，绝不常驻读秒 / 绝不发请求）。 */
  const remainingAccountCooldownSec = (): number =>
    Math.max(0, Math.ceil((accountCooldownUntil - now()) / 1000));

  /**
   * 同步账号刷新图标按钮的旋转态：只有请求飞行中才旋转 + 禁用。
   *
   * 红线：冷却期内按钮保持可点（`disabled = false`）、tooltip 恒为默认文案，
   * 绝不常驻 `冷却中 (XXs)` 字样，也绝不挂任何每秒重绘的定时器。
   */
  const paintAccountBusy = (): void => {
    const spinning = accountRefreshing;
    for (const button of accountRefreshButtons) {
      button.disabled = spinning;
      button.dataset.spinning = spinning ? 'true' : 'false';
      button.classList.toggle('is-spinning', spinning);
      // 静态图标只补一次，绝不每次重绘都重建节点打断旋转动画。
      if (button.children.length === 0) button.append(buildAccountRefreshGlyph());
      button.title = spinning
        ? CONSOLE_ACCOUNT_REFRESHING_TOOLTIP
        : CONSOLE_ACCOUNT_REFRESH_TOOLTIP;
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-busy', spinning ? 'true' : 'false');
    }
  };

  /** 手动刷新一次当前登录账号（单次请求 + 30 秒本地冷却）。 */
  const refreshAccount = async (): Promise<void> => {
    if (disposed || accountRefreshing) return;
    // 红线：冷却期内点击一律前端拦截，绝不发起任何网络请求，只短时提示一次。
    if (remainingAccountCooldownSec() > 0) {
      showAccountCooldownHint();
      return;
    }
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    accountRefreshing = true;
    render();
    let failure = '';
    try {
      const result = await client.refreshAcpAccount();
      if (disposed) return;
      applyAuthStatus(result);
      if (result.ok !== true) {
        failure = readableAuthMessage(result.message) || CONSOLE_ACCOUNT_REFRESH_FAILED_TEXT;
      } else if (typeof result.message === 'string' && result.message.includes('冷却')) {
        // 本地未记录冷却但服务端拦截：同步本地冷却并统一走 30 秒短提示，不误报「已刷新」。
        showAccountCooldownHint();
      } else {
        // #7：引导页 / 超时下服务端会回「未能读取官方横幅邮箱，已保留当前账号显示。」
        // 这类脱敏提示——必须如实展示，绝不用「已刷新」把真实原因盖掉。
        const notice = readableAuthMessage(String(result.message ?? ''));
        const keptLabelNotice =
          notice === CONSOLE_ACCOUNT_KEPT_LABEL_NOTICE ||
          notice === CONSOLE_ACCOUNT_UNREAD_NOTICE ||
          notice === CONSOLE_ACCOUNT_ONBOARDING_NO_EMAIL_NOTICE;
        authNotice = {
          tone: keptLabelNotice ? 'error' : 'ok',
          text: keptLabelNotice ? notice : CONSOLE_ACCOUNT_REFRESH_DONE_TEXT,
        };
        if (keptLabelNotice) toast(notice);
      }
    } catch {
      failure = CONSOLE_ACCOUNT_REFRESH_FAILED_TEXT;
    }
    if (disposed) return;
    accountRefreshing = false;
    // 服务端没有下发冷却时也按 30 秒起步，绝不允许连点轰炸后端。
    if (remainingAccountCooldownSec() <= 0) {
      syncAccountCooldown(CONSOLE_ACCOUNT_REFRESH_COOLDOWN_SEC);
    }
    if (failure) {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    }
    emitAccountChange();
    render();
  };

  /**
   * 写入剪贴板（不可用 / 被拒绝时返回 false，由调用方给出手动复制提示）。
   *
   * 红线：局域网非 HTTPS（`http://192.168.x.x:8000`）下 navigator.clipboard 恒为空，
   * 此处必须复用共享模块在**同步栈内**降级到 `execCommand('copy')`，
   * 否则浏览器会判定 user activation 已耗尽而静默失败。
   */
  const copyToClipboard = (text: string): Promise<boolean> =>
    beginCopyText(text, doc).result;

  /** 复制登录链接（降级为手动复制提示，绝不弹原生对话框）。 */
  const copyAuthLink = async (): Promise<void> => {
    const url = authStatus.authUrl;
    if (!isSafeAuthUrl(url)) {
      toast(CONSOLE_AUTH_EXPIRED_TEXT);
      return;
    }
    const copied = await copyToClipboard(String(url));
    if (disposed) return;
    toast(copied ? CONSOLE_AUTH_COPIED_TEXT : CONSOLE_AUTH_COPY_FALLBACK_TEXT);
  };

  /** 发起网页登录（单次请求，成功后展开紧凑登录向导）。 */
  const startWebLogin = async (): Promise<void> => {
    if (disposed || authStarting) return;
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    authStarting = true;
    authNotice = null;
    render();
    let failure = '';
    try {
      const result = await client.startAcpWebLogin();
      if (disposed) return;
      applyAuthStatus(result);
      if (result.ok !== true) {
        failure = readableAuthMessage(result.message) || CONSOLE_AUTH_FAILED_TEXT;
      } else if (!isSafeAuthUrl(result.authUrl)) {
        failure = CONSOLE_AUTH_EXPIRED_TEXT;
      }
    } catch {
      failure = CONSOLE_AUTH_FAILED_TEXT;
    }
    if (disposed) return;
    authStarting = false;
    if (failure) {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    } else {
      authNotice = null;
    }
    render();
  };

  /** 取消进行中的网页登录。 */
  const cancelWebLogin = async (): Promise<void> => {
    if (disposed || authStarting) return;
    if (!client) return;
    authStarting = true;
    render();
    let failure = '';
    try {
      const result = await client.cancelAcpWebLogin();
      if (disposed) return;
      applyAuthStatus(result);
      if (result.ok !== true) {
        failure = readableAuthMessage(result.message) || '取消网页登录失败，请稍后重试';
      }
    } catch {
      failure = '取消网页登录失败，请稍后重试';
    }
    if (disposed) return;
    authStarting = false;
    authCodeDraft = '';
    authNotice = failure
      ? { tone: 'error', text: failure }
      : { tone: 'ok', text: CONSOLE_AUTH_CANCELLED_TEXT };
    if (failure) toast(failure);
    render();
  };

  /** 提交授权码（成功后清空输入框、更新账号与额度、通知状态栏）。 */
  const submitWebLogin = async (): Promise<void> => {
    if (disposed || authSubmitting) return;
    const code = String(authCodeDraft ?? '').trim();
    if (!code) {
      authNotice = { tone: 'error', text: CONSOLE_AUTH_CODE_REQUIRED_TEXT };
      render();
      return;
    }
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    authSubmitting = true;
    authNotice = null;
    render();
    let failure = '';
    let succeeded = false;
    try {
      const result = await client.submitAcpWebLogin(code);
      if (disposed) return;
      applyAuthStatus(result);
      if (result.ok !== true || result.state === 'error') {
        failure = readableAuthMessage(result.message) || CONSOLE_AUTH_FAILED_TEXT;
      } else {
        succeeded = true;
      }
    } catch {
      failure = CONSOLE_AUTH_FAILED_TEXT;
    }
    if (disposed) return;
    authSubmitting = false;
    if (succeeded) {
      authCodeDraft = '';
      authNotice = { tone: 'ok', text: CONSOLE_AUTH_SUCCESS_TEXT };
      emitAccountChange();
    } else {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    }
    render();
  };

  /** 重连 ACP（桌面端在 Antigravity 客户端切号后零重启重载并刷新额度）。 */
  const reconnectAcp = async (): Promise<void> => {
    if (disposed || authReconnecting) return;
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    authReconnecting = true;
    authNotice = null;
    render();
    let failure = '';
    try {
      const result = await client.reconnectAcpAuth();
      if (disposed) return;
      applyAuthStatus(result);
      if (result.ok !== true) {
        failure = readableAuthMessage(result.message) || '重连 ACP 失败，请稍后重试';
      }
    } catch {
      failure = '重连 ACP 失败，请稍后重试';
    }
    if (disposed) return;
    authReconnecting = false;
    if (failure) {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    } else {
      authNotice = { tone: 'ok', text: CONSOLE_AUTH_RECONNECT_OK_TEXT };
      emitAccountChange();
    }
    render();
  };

  /** 从额度卡片一键跳到控制中心的「账号登录」卡片（并把它滚进可视区）。 */
  const jumpToAuthCard = (): void => {
    authNotice = null;
    if (activeTab === 'control') {
      render();
    } else {
      activeTab = 'control';
      render({ resetScroll: true });
    }
    focusAuthCard();
  };

  /** 把「账号登录」卡片滚动到控制台可视区内（真实 DOM 下才生效）。 */
  function focusAuthCard(): void {
    const node = authCardNode as unknown as {
      scrollIntoView?: (options?: { block?: string; behavior?: string }) => void;
      offsetTop?: number;
    } | null;
    if (!node) return;
    try {
      if (typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
    } catch {
      // 老 WebView 不支持参数对象：静默回落为不滚动。
    }
  }

  /** 账号手动刷新图标（纯内联圆形循环箭头 SVG，静态常量，绝不含任何动态文案）。 */
  const buildAccountRefreshGlyph = (): HTMLElement => {
    const svgNs = 'http://www.w3.org/2000/svg';
    const glyph = (
      typeof doc.createElementNS === 'function'
        ? doc.createElementNS(svgNs, 'svg')
        : doc.createElement('svg')
    ) as unknown as HTMLElement;
    glyph.setAttribute('width', '14');
    glyph.setAttribute('height', '14');
    glyph.setAttribute('viewBox', '0 0 24 24');
    glyph.setAttribute('fill', 'none');
    glyph.setAttribute('stroke', 'currentColor');
    glyph.setAttribute('stroke-width', '2');
    glyph.setAttribute('stroke-linecap', 'round');
    glyph.setAttribute('stroke-linejoin', 'round');
    glyph.setAttribute('aria-hidden', 'true');
    setMarkup(glyph, CONSOLE_ACCOUNT_REFRESH_GLYPH);
    return glyph;
  };

  /** 账号信息行：真实邮箱 + 一枚小巧的圆形刷新图标按钮（30 秒冷却）。 */
  const buildAccountRow = (): HTMLElement => {
    const row = createNode(doc, 'div', 'agy-console-account-row');
    const text = createNode(
      doc,
      'span',
      'agy-console-account-label',
      CONSOLE_ACCOUNT_LABEL_PREFIX + accountDisplayText(),
    );
    text.dataset.agyAccount = 'true';
    // 三态标记：有真实邮箱 / 已登录但未读到邮箱 / 真正未登录（样式与断言共用）。
    text.dataset.agyAccountState = accountLabel
      ? 'named'
      : authenticated
        ? 'signed-in-unnamed'
        : 'signed-out';
    text.title = CONSOLE_ACCOUNT_LABEL_PREFIX + accountDisplayText();

    const refresh = createButton(doc, 'agy-console-account-refresh', '');
    refresh.dataset.agyAction = CONSOLE_ACCOUNT_REFRESH_ACTION;
    refresh.setAttribute('aria-label', CONSOLE_ACCOUNT_REFRESH_TOOLTIP);
    refresh.title = CONSOLE_ACCOUNT_REFRESH_TOOLTIP;
    refresh.append(buildAccountRefreshGlyph());
    refresh.addEventListener('click', () => {
      void refreshAccount();
    });
    accountRefreshButtons.push(refresh);

    // 冷却期内重复点击才出现的一枚轻提示：隐藏态不占任何纵向空间。
    const hint = createNode(doc, 'span', 'agy-console-cooldown-hint agy-hidden');
    hint.setAttribute('data-agy-cooldown-hint', 'account');
    hint.hidden = true;
    hint.setAttribute('role', 'status');
    hint.setAttribute('aria-live', 'polite');
    accountCooldownHints.push(hint);

    row.append(text, refresh, hint);
    return row;
  };

  /** 紧凑登录向导：一行入口 + 一行输入与提交，绝不出现任何步骤说明长句。 */
  const buildAuthWizard = (): HTMLElement => {
    const wizard = createNode(doc, 'div', 'agy-console-auth-wizard');
    const safeUrl = isSafeAuthUrl(authStatus.authUrl) ? String(authStatus.authUrl).trim() : '';

    const entryActions = createNode(doc, 'div', 'agy-console-auth-actions');
    if (safeUrl) {
      const link = createNode(
        doc,
        'a',
        'agy-console-btn is-primary agy-console-auth-link',
        CONSOLE_AUTH_OPEN_LINK_TEXT,
      );
      link.id = CONSOLE_AUTH_LINK_ID;
      link.setAttribute('href', safeUrl);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      link.setAttribute('role', 'button');
      entryActions.append(link);
    } else {
      entryActions.append(
        createNode(doc, 'span', 'agy-console-hint', CONSOLE_AUTH_EXPIRED_TEXT),
      );
    }
    const copy = createButton(doc, 'agy-console-btn', CONSOLE_AUTH_COPY_LINK_TEXT);
    copy.dataset.agyAction = 'auth-copy-link';
    copy.disabled = !safeUrl;
    copy.addEventListener('click', () => {
      void copyAuthLink();
    });
    entryActions.append(copy);

    // 极端环境兜底：即使浏览器把一切自动复制（Clipboard API 与 execCommand 全部）
    // 都禁用了，人类也必须能真正选中并手动复制这条授权链接。
    // 只读文本框 + 点击 / 聚焦自动全选，移动端长按即可复制。
    const urlInput = createNode(
      doc,
      'input',
      'agy-console-auth-url-input',
    );
    urlInput.id = CONSOLE_AUTH_URL_INPUT_ID;
    urlInput.type = 'text';
    urlInput.readOnly = true;
    urlInput.value = safeUrl;
    urlInput.setAttribute('readonly', 'readonly');
    urlInput.setAttribute('aria-label', CONSOLE_AUTH_URL_INPUT_ARIA_LABEL);
    urlInput.setAttribute('autocomplete', 'off');
    urlInput.setAttribute('spellcheck', 'false');
    urlInput.title = safeUrl || CONSOLE_AUTH_URL_INPUT_ARIA_LABEL;
    const selectUrl = (): void => {
      try {
        urlInput.focus({ preventScroll: true });
      } catch {
        // 老 WebView 不支持参数对象：忽略，focus 本身仍会生效。
      }
      try {
        urlInput.select();
      } catch {
        // 极老内核没有 select()：用户仍可手动长按选中。
      }
    };
    urlInput.addEventListener('click', selectUrl);
    urlInput.addEventListener('focus', selectUrl);

    const code = createNode(doc, 'input', 'agy-console-auth-input');
    code.id = CONSOLE_AUTH_CODE_INPUT_ID;
    code.type = 'text';
    code.setAttribute('autocomplete', 'off');
    code.setAttribute('placeholder', CONSOLE_AUTH_CODE_PLACEHOLDER);
    code.setAttribute('aria-label', CONSOLE_AUTH_CODE_PLACEHOLDER);
    code.value = authCodeDraft;
    code.disabled = authSubmitting;
    authCodeNode = code;
    code.addEventListener('input', () => {
      authCodeDraft = String(code.value ?? '');
    });

    const submitActions = createNode(doc, 'div', 'agy-console-auth-actions');
    const submit = createButton(
      doc,
      'agy-console-btn is-primary agy-console-auth-submit',
      authSubmitting ? CONSOLE_AUTH_SUBMIT_BUSY_TEXT : CONSOLE_AUTH_SUBMIT_TEXT,
    );
    submit.dataset.agyAction = 'auth-submit';
    submit.disabled = authSubmitting;
    submit.addEventListener('click', () => {
      void submitWebLogin();
    });

    const cancel = createButton(doc, 'agy-console-btn', CONSOLE_AUTH_CANCEL_TEXT);
    cancel.dataset.agyAction = 'auth-cancel';
    cancel.disabled = authSubmitting;
    cancel.addEventListener('click', () => {
      void cancelWebLogin();
    });
    submitActions.append(submit, cancel);

    // 链接行 / 只读 URL 框 / 授权码输入 / 提交行：零步骤说明，纵向紧凑排布。
    if (safeUrl) wizard.append(entryActions, urlInput, code, submitActions);
    else wizard.append(entryActions, code, submitActions);
    return wizard;
  };

  /** 卡片内的状态提示（成功绿 / 失败红）。 */
  const buildAuthNotice = (): HTMLElement | null => {
    if (!authNotice) return null;
    const node = createNode(
      doc,
      'p',
      authNotice.tone === 'ok' ? 'agy-console-ok' : 'agy-console-error',
      authNotice.text,
    );
    node.dataset.tone = authNotice.tone;
    node.setAttribute('role', authNotice.tone === 'ok' ? 'status' : 'alert');
    return node;
  };

  /** 控制中心「账号登录」卡片（零长说明、零步骤句，输入区只保留授权码一项）。 */
  const renderAuthCard = (): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-auth-card');
    card.dataset.agyAuthCardRoot = 'true';
    authCardNode = card;
    const header = createNode(doc, 'div', 'agy-console-card-head');
    header.append(
      createNode(doc, 'span', 'agy-console-card-title', CONSOLE_AUTH_CARD_TITLE),
    );
    const content = createNode(doc, 'div', 'agy-console-card-body agy-console-auth-body');
    content.dataset.agyAuthCard = 'true';
    content.append(buildAccountRow());

    const actions = createNode(doc, 'div', 'agy-console-card-actions');
    const start = createButton(
      doc,
      'agy-console-btn is-primary agy-console-auth-start',
      authStarting ? CONSOLE_AUTH_STARTING_TEXT : CONSOLE_AUTH_START_TEXT,
    );
    start.dataset.agyAction = 'auth-start';
    start.disabled = authStarting || authSubmitting;
    start.addEventListener('click', () => {
      void startWebLogin();
    });
    const reconnect = createButton(
      doc,
      'agy-console-btn agy-console-auth-reconnect',
      authReconnecting ? CONSOLE_AUTH_RECONNECT_BUSY_TEXT : CONSOLE_AUTH_RECONNECT_TEXT,
    );
    reconnect.dataset.agyAction = 'auth-reconnect';
    reconnect.disabled = authReconnecting;
    reconnect.addEventListener('click', () => {
      void reconnectAcp();
    });
    // #5：账号区就近再给一枚「刷新额度」——人类在这里登完 / 切完账号后，
    // 第一反应就是就地刷新额度，而不是切去「用量统计」找按钮。
    // 与额度卡片完全共用 refreshQuota / loading / 冷却 / 结果反馈。
    const quotaRefresh = createButton(
      doc,
      'agy-console-btn is-tiny agy-console-account-quota-refresh',
      quotaBusy ? CONSOLE_QUOTA_BUSY_TEXT : CONSOLE_QUOTA_REFRESH_TEXT,
    );
    quotaRefresh.dataset.agyAction = CONSOLE_ACCOUNT_QUOTA_REFRESH_ACTION;
    quotaRefresh.title = CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP;
    quotaRefresh.setAttribute('aria-label', CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP);
    quotaRefresh.disabled = quotaBusy;
    quotaRefresh.addEventListener('click', () => {
      void refreshQuota();
    });
    accountQuotaRefreshButtons.push(quotaRefresh);

    actions.append(start, reconnect, quotaRefresh);
    content.append(actions);

    if (isAuthRunning()) content.append(buildAuthWizard());
    const notice = buildAuthNotice();
    if (notice) content.append(notice);
    card.append(header, content);
    return card;
  };

  /** 加载一次网页登录状态（打开控制台 / 切到控制中心时单次请求）。 */
  const loadAuthStatus = async (): Promise<void> => {
    if (disposed || !client) return;
    try {
      const result = await client.getAcpAuthStatus();
      if (disposed) return;
      if (result.ok !== true && result.state === 'idle' && !result.message) return;
      applyAuthStatus(result);
      if (opened) render();
    } catch {
      // 请求失败保留既有状态，绝不弹错打断阅读。
    }
  };
  /* ---------------- 原地二次确认（5 秒） ---------------- */

  const scheduleConfirmTick = (): void => {
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    if (disposed || (restartArmedUntil === 0 && clearArmedUntil === 0)) return;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      paintConfirmButtons();
    }, 250);
  };

  const syncConfirmWindows = (): void => {
    const current = now();
    if (restartArmedUntil > 0 && current >= restartArmedUntil) restartArmedUntil = 0;
    if (clearArmedUntil > 0 && current >= clearArmedUntil) clearArmedUntil = 0;
  };

  /** 只更新两个确认按钮的文案 / 禁用态，绝不重建整个 Tab（避免闪烁与丢焦点）。 */
  const paintConfirmButtons = (): void => {
    syncConfirmWindows();
    const current = now();
    if (restartButton) {
      if (restarting) {
        restartButton.textContent = CONSOLE_RESTART_BUSY_TEXT;
        restartButton.disabled = true;
        restartButton.dataset.armed = 'false';
      } else if (!canRestartService) {
        restartButton.textContent = CONSOLE_RESTART_TEXT;
        restartButton.disabled = true;
        restartButton.title = CONSOLE_RESTART_UNSUPPORTED_TEXT;
        restartButton.dataset.armed = 'false';
      } else if (restartArmedUntil > current) {
        const remain = Math.max(1, Math.ceil((restartArmedUntil - current) / 1000));
        restartButton.textContent = CONSOLE_RESTART_ARMED_TEXT + '(' + remain + 's)';
        restartButton.disabled = false;
        restartButton.title = CONSOLE_RESTART_ARMED_TEXT;
        restartButton.dataset.armed = 'true';
      } else {
        restartButton.textContent = CONSOLE_RESTART_TEXT;
        restartButton.disabled = false;
        restartButton.title = CONSOLE_RESTART_TEXT;
        restartButton.dataset.armed = 'false';
      }
    }
    if (clearButton) {
      if (clearArmedUntil > current) {
        const remain = Math.max(1, Math.ceil((clearArmedUntil - current) / 1000));
        clearButton.textContent = CONSOLE_CLEAR_USAGE_ARMED_TEXT + '(' + remain + 's)';
        clearButton.dataset.armed = 'true';
      } else {
        clearButton.textContent = CONSOLE_CLEAR_USAGE_TEXT;
        clearButton.dataset.armed = 'false';
      }
    }
    scheduleConfirmTick();
  };

  /* ---------------- 冷却短提示（零网络请求 / 零常驻倒计时） ---------------- */

  /** 额度刷新剩余冷却秒数：点击时实时判定，绝不常驻读秒。 */
  const remainingCooldownSec = (): number =>
    Math.max(0, Math.ceil((cooldownUntil - now()) / 1000));

  /**
   * 按截止时间戳把短提示刷成可见 / 隐藏（重绘后同样会被调用）。
   *
   * 红线：文案恒为固定常量，纯 textContent 写入；隐藏态走 hidden 属性，
   * 不占任何纵向空间。
   */
  const paintCooldownHints = (): void => {
    const current = now();
    const paintGroup = (nodes: HTMLElement[], until: number, text: string): void => {
      const visible = until > current;
      for (const node of nodes) {
        node.textContent = visible ? text : '';
        node.hidden = !visible;
        if (visible) node.removeAttribute('hidden');
        else node.setAttribute('hidden', '');
        node.classList.toggle('agy-hidden', !visible);
      }
    };
    paintGroup(quotaCooldownHints, quotaCooldownHintUntil, CONSOLE_QUOTA_COOLDOWN_HINT_TEXT);
    paintGroup(
      accountCooldownHints,
      accountCooldownHintUntil,
      CONSOLE_ACCOUNT_REFRESH_COOLDOWN_HINT_TEXT,
    );
  };

  /** 隐藏某一组短提示并清掉它的定时器（关闭 / dispose 走这里）。 */
  const hideCooldownHints = (which: 'quota' | 'account'): void => {
    const timer = which === 'quota' ? quotaCooldownHintTimer : accountCooldownHintTimer;
    if (timer !== null) clearTimeout(timer);
    if (which === 'quota') {
      quotaCooldownHintTimer = null;
      quotaCooldownHintUntil = 0;
    } else {
      accountCooldownHintTimer = null;
      accountCooldownHintUntil = 0;
    }
    paintCooldownHints();
  };

  /** 展示某一组短提示，并在约 2.8 秒后自动隐藏（再次触发即重新计时）。 */
  const showCooldownHints = (which: 'quota' | 'account'): void => {
    const until = now() + CONSOLE_COOLDOWN_HINT_MS;
    const previous = which === 'quota' ? quotaCooldownHintTimer : accountCooldownHintTimer;
    if (previous !== null) clearTimeout(previous);
    if (which === 'quota') quotaCooldownHintUntil = until;
    else accountCooldownHintUntil = until;
    paintCooldownHints();
    const timer = setTimeout(() => {
      if (disposed) return;
      // 只清自己这一组：另一组的提示可能刚刚被重新触发。
      if (which === 'quota') {
        quotaCooldownHintTimer = null;
        if (now() >= quotaCooldownHintUntil) quotaCooldownHintUntil = 0;
      } else {
        accountCooldownHintTimer = null;
        if (now() >= accountCooldownHintUntil) accountCooldownHintUntil = 0;
      }
      paintCooldownHints();
    }, CONSOLE_COOLDOWN_HINT_MS);
    if (which === 'quota') quotaCooldownHintTimer = timer;
    else accountCooldownHintTimer = timer;
  };

  /** 额度刷新按钮命中冷却：短提示一次，绝不发请求。 */
  const showQuotaCooldownHint = (): void => {
    showCooldownHints('quota');
  };

  /** 账号刷新命中冷却：短提示一次，绝不发请求（两处卡片同步展示）。 */
  const showAccountCooldownHint = (): void => {
    showCooldownHints('account');
  };

  /**
   * 只更新「刷新额度」按钮的加载态文案，绝不发起任何请求。
   *
   * 红线：非加载态（**包含冷却期内**）恒显示「刷新额度」且保持可点击，
   * 绝不改写为 `冷却中 XXs`，冷却只由点击时的短提示表达。
   */
  const paintQuotaButton = (): void => {
    const all: HTMLButtonElement[] = [
      ...(quotaRefreshButton ? [quotaRefreshButton] : []),
      ...quotaRefreshButtons,
      ...accountQuotaRefreshButtons,
    ];
    for (const button of all) {
      button.disabled = quotaBusy;
      button.dataset.busy = quotaBusy ? 'true' : 'false';
      button.textContent = quotaBusy
        ? CONSOLE_QUOTA_BUSY_TEXT
        : CONSOLE_QUOTA_REFRESH_TEXT;
      if (accountQuotaRefreshButtons.includes(button)) {
        // #5：账号区按钮的提示词必须与账号探测小图标彻底区分，且明确「查额度」。
        button.title = quotaBusy
          ? CONSOLE_ACCOUNT_QUOTA_BUSY_TOOLTIP
          : CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP;
      } else {
        button.title = quotaBusy
          ? CONSOLE_QUOTA_BUSY_TEXT
          : CONSOLE_QUOTA_REFRESH_TEXT;
      }
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-busy', quotaBusy ? 'true' : 'false');
    }
  };

  /* ---------------- Tab 1：用量统计 ---------------- */

  const renderQuotaWindowRow = (
    label: string,
    win: OfficialQuotaWindow | null,
  ): HTMLElement => {
    const row = createNode(doc, 'div', 'agy-console-quota-row');
    const name = createNode(doc, 'span', 'agy-console-quota-label', label);
    const percent = win ? Math.min(100, Math.max(0, win.remainingPercent)) : 0;
    const value = createNode(
      doc,
      'span',
      'agy-console-quota-value',
      win ? formatPercent(percent) : CONSOLE_QUOTA_NO_DATA_TEXT,
    );
    const reset = createNode(
      doc,
      'span',
      'agy-console-quota-reset',
      formatQuotaResetText(win, now()),
    );
    row.append(name, meterBar(percent, remainingTone(percent)), value, reset);
    return row;
  };

  const renderQuotaPool = (pool: OfficialQuotaPool): HTMLElement => {
    const wrapper = createNode(doc, 'div', 'agy-console-quota-pool');
    wrapper.append(
      createNode(doc, 'div', 'agy-console-quota-pool-name', pool.pool),
      renderQuotaWindowRow('5 小时剩余', pool.fiveHour),
      renderQuotaWindowRow('每周剩余', pool.weekly),
    );
    return wrapper;
  };

  const renderQuotaCard = (): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-quota');
    const header = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
    const titleWrap = createNode(doc, 'div', 'agy-console-card-title-group');
    titleWrap.append(
      createNode(doc, 'span', 'agy-console-card-title', CONSOLE_QUOTA_TITLE),
    );
    const updatedText = quota?.fetchedAt ? formatQuotaUpdatedAt(quota.fetchedAt) : '';
    if (updatedText) {
      titleWrap.append(createNode(doc, 'span', 'agy-console-muted', updatedText));
    }

    // 标题行内的「刷新额度」轻巧按钮（只有加载态改写文案，冷却期绝不改字）。
    const refresh = createButton(
      doc,
      'agy-console-btn is-tiny agy-console-quota-refresh',
      quotaBusy ? CONSOLE_QUOTA_BUSY_TEXT : CONSOLE_QUOTA_REFRESH_TEXT,
    );
    refresh.dataset.agyAction = 'quota-refresh';
    refresh.disabled = quotaBusy;
    refresh.title = CONSOLE_QUOTA_REFRESH_TEXT;
    refresh.addEventListener('click', () => {
      void refreshQuota();
    });
    quotaRefreshButton = refresh;
    quotaRefreshButtons.push(refresh);

    // 冷却期内重复点击才出现的一枚轻提示：隐藏态不占任何纵向空间。
    const quotaHint = createNode(doc, 'span', 'agy-console-cooldown-hint agy-hidden');
    quotaHint.setAttribute('data-agy-cooldown-hint', 'quota');
    quotaHint.hidden = true;
    quotaHint.setAttribute('role', 'status');
    quotaHint.setAttribute('aria-live', 'polite');
    quotaCooldownHints.push(quotaHint);
    titleWrap.append(quotaHint);
    header.append(titleWrap, refresh);

    const content = createNode(doc, 'div', 'agy-console-card-body');
    // 额度池列表之前：一条紧凑的「当前账号」行 + 账号刷新图标 + 换号快捷入口。
    const accountRow = buildAccountRow();
    const shortcut = createButton(
      doc,
      'agy-console-btn is-tiny',
      CONSOLE_QUOTA_AUTH_SHORTCUT_TEXT,
    );
    shortcut.dataset.agyAction = 'quota-auth-shortcut';
    shortcut.addEventListener('click', () => jumpToAuthCard());
    accountRow.append(shortcut);
    content.append(accountRow);
    const pools = quota?.pools ?? [];
    if (pools.length === 0) {
      if (quota && quota.error) {
        // #4：账号资格类错误码统一走 formatOfficialQuotaErrorText，
        // 两个新码给出可执行的清晰中文，其余既有错误码文案保持原样。
        const errText = formatOfficialQuotaErrorText(quota.error);
        content.append(createNode(doc, 'p', 'agy-console-hint', errText));
      } else {
        content.append(createNode(doc, 'p', 'agy-console-muted', '暂无数据'));
      }
    } else {
      for (const pool of pools) content.append(renderQuotaPool(pool));
    }
    card.append(header, content);
    return card;
  };

  const renderPeriodSwitcher = (): HTMLElement =>
    pillGroup<AcpUsagePeriod>(
      (Object.keys(CONSOLE_PERIOD_LABELS) as AcpUsagePeriod[]).map((value) => ({
        value,
        label: CONSOLE_PERIOD_LABELS[value],
      })),
      period,
      (value) => {
        period = normalizePeriod(value);
        void loadUsage(period);
      },
      'agy-console-pill-group agy-console-periods',
    );

  const renderSummaryCard = (summary: AcpUsageSummary): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-summary-card');
    const header = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
    header.append(
      createNode(doc, 'span', 'agy-console-card-title', 'Token 用量'),
      renderPeriodSwitcher(),
    );
    const content = createNode(doc, 'div', 'agy-console-card-body');

    // 顶部大数字 + 缓存命中率徽章（与状态栏悬浮卡片同源排版）
    const hero = createNode(doc, 'div', 'agy-console-hero');
    const heroValue = createNode(doc, 'div', 'agy-console-hero-num');
    const formattedTotal = Math.max(0, Math.trunc(Number(summary.totalTokens) || 0)).toLocaleString('en-US');
    heroValue.append(
      createNode(doc, 'strong', 'agy-console-hero-big', formattedTotal),
      createNode(doc, 'span', 'agy-console-hero-unit', 'toks'),
    );
    const heroHit = createNode(doc, 'div', 'agy-console-hero-hit');
    heroHit.append(
      createNode(doc, 'span', 'agy-console-muted', '缓存命中'),
      createNode(doc, 'span', 'agy-console-hit-badge', formatPercent(summary.cacheHitRate)),
    );
    hero.append(heroValue, heroHit);
    content.append(hero);

    // 三色构成比例条（缓存读取 / 未缓存输入 / 输出）。
    const bar = createNode(doc, 'div', 'agy-console-composite');
    const segments: Array<[number, string, string]> = [
      [summary.cachedReadPercent, 'agy-console-composite-cached', '缓存读取'],
      [summary.newInputPercent, 'agy-console-composite-new', '未缓存输入'],
      [summary.outputPercent, 'agy-console-composite-output', '输出'],
    ];
    for (const [percent, className, label] of segments) {
      const segment = createNode(doc, 'i', 'agy-console-composite-seg ' + className);
      const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
      segment.style.width = clamped + '%';
      segment.title = label + ' ' + formatPercent(clamped);
      segment.dataset.percent = String(Math.round(clamped));
      bar.append(segment);
    }
    content.append(bar);

    const legend = createNode(doc, 'div', 'agy-console-legend');
    for (const [percent, className, label] of segments) {
      const item = createNode(
        doc,
        'span',
        'agy-console-legend-item ' + className,
        label + ' ' + formatPercent(Number(percent) || 0),
      );
      item.dataset.level = className;
      legend.append(item);
    }
    content.append(legend);

    // 三列主构成（无边框细分割线排版，与悬浮卡片一致）
    const metricCell = (label: string, value: string, unit?: string): HTMLElement => {
      const cell = createNode(doc, 'div', 'agy-console-metric');
      cell.append(createNode(doc, 'span', 'agy-console-metric-label', label));
      const valLine = createNode(doc, 'div', 'agy-console-metric-val');
      valLine.append(createNode(doc, 'strong', undefined, value));
      if (unit) valLine.append(createNode(doc, 'span', 'agy-console-metric-unit', unit));
      cell.append(valLine);
      return cell;
    };

    const splitGrid = createNode(doc, 'div', 'agy-console-metric-grid');
    splitGrid.append(
      metricCell('缓存读取', formatCompactTokenCount(summary.cachedReadTokens), ' toks'),
      metricCell('未缓存输入', formatCompactTokenCount(summary.newInputTokens), ' toks'),
      metricCell('输出（含思考）', formatCompactTokenCount(summary.outputWithThoughtTokens), ' toks'),
    );
    content.append(splitGrid);

    const metaGrid = createNode(doc, 'div', 'agy-console-metric-grid');
    metaGrid.append(
      metricCell('调用次数', String(summary.calls), ' 次'),
      metricCell('总 Token', formatCompactTokenCount(summary.totalTokens), ' toks'),
      metricCell('缓存命中率', formatPercent(summary.cacheHitRate)),
    );
    content.append(metaGrid);

    card.append(header, content);
    return card;
  };

  const renderTrendCard = (summary: AcpUsageSummary): HTMLElement => {
    const { card, content } = sectionCard(
      summary.trendGranularity === 'day' ? '用量趋势（按天）' : '用量趋势（按小时）',
    );
    content.append(
      createNode(doc, 'span', 'agy-console-muted', '悬停数据点可查看单点数值'),
    );
    const chart = createNode(doc, 'div', 'agy-console-trend');
    setMarkup(chart, buildUsageTrendSvg(summary.trend, summary.peakBucket));
    content.append(chart);
    return card;
  };

  /** 排行列表本体（切换维度时只重绘这一块，绝不重建整个 body）。 */
  const renderRankList = (content: HTMLElement): void => {
    content.replaceChildren();
    const summary = dashboard?.summary;
    if (!summary) {
      content.append(createNode(doc, 'p', 'agy-console-hint', '暂无排行数据'));
      return;
    }
    const source = rankKind === 'chat' ? summary.chatRanking : summary.modelRanking;
    const items = sortRankItems(source, rankSort);
    if (items.length === 0) {
      content.append(createNode(doc, 'p', 'agy-console-hint', '暂无排行数据'));
      return;
    }
    const list = createNode(doc, 'ol', 'agy-console-rank-list');
    items.slice(0, 20).forEach((item, index) => {
      const row = createNode(doc, 'li', 'agy-console-rank-item');
      row.append(
        createNode(doc, 'span', 'agy-console-rank-index', String(index + 1)),
        createNode(doc, 'span', 'agy-console-rank-label', item.label),
        createNode(
          doc,
          'span',
          'agy-console-rank-meta',
          formatCompactTokenCount(item.totalTokens) +
            ' · ' +
            formatTokenSpeed(item.avgTokensPerSec) +
            ' · ' +
            String(item.calls) +
            ' 次',
        ),
      );
      list.append(row);
    });
    content.append(list);
  };

  const renderRankCard = (): HTMLElement => {
    const { card, content } = sectionCard('排行');
    rankKindGroup = pillGroup<ConsoleRankKind>(
      [
        { value: 'model', label: CONSOLE_RANK_KIND_LABELS.model },
        { value: 'chat', label: CONSOLE_RANK_KIND_LABELS.chat },
      ],
      rankKind,
      (value) => {
        rankKind = value;
        // 原地重绘排行卡片：绝不 body.replaceChildren()，滚动位置完全不动。
        repaintRankCard();
      },
      'agy-console-pill-group agy-console-rank-kind',
    );
    rankSortGroup = pillGroup<ConsoleRankSort>(
      [
        { value: 'tokens', label: CONSOLE_RANK_SORT_LABELS.tokens },
        { value: 'speed', label: CONSOLE_RANK_SORT_LABELS.speed },
        { value: 'calls', label: CONSOLE_RANK_SORT_LABELS.calls },
      ],
      rankSort,
      (value) => {
        rankSort = value;
        repaintRankCard();
      },
      'agy-console-pill-group agy-console-rank-sort',
    );
    const listHost = createNode(doc, 'div', 'agy-console-rank-host');
    rankCardHost = listHost;
    renderRankList(listHost);
    content.append(rankKindGroup, rankSortGroup, listHost);
    return card;
  };

  /**
   * 原地重绘排行卡片内容（保持滚动位置与其余卡片实例不变）。
   *
   * 同时就地刷新两枚胶囊的激活态，避免出现「列表已切换但高亮没跟上」的错觉。
   */
  function repaintRankCard(): void {
    if (disposed) return;
    syncPillGroup(rankKindGroup, rankKind);
    syncPillGroup(rankSortGroup, rankSort);
    if (rankCardHost) renderRankList(rankCardHost);
  }

  const renderUsageTab = (): void => {
    const summary = dashboard?.summary;
    if (!summary) {
      body.append(
        renderQuotaCard(),
        renderPeriodSwitcher(),
        createNode(doc, 'p', 'agy-console-hint', '正在读取本地统计…'),
      );
      return;
    }
    body.append(
      renderSummaryCard(summary),
      renderQuotaCard(),
      renderTrendCard(summary),
      renderRankCard(),
    );
  };

  /* ---------------- Tab 2：调用明细 ---------------- */

  /** 明细表 7 列（零美元费用列）。 */
  const DETAILS_HEADERS = [
    '步序',
    '对话',
    '模型',
    '速度',
    '首字',
    '上下文 / 思考 / 正文',
    '缓存',
  ] as const;

  /** 按出现顺序统计去重后的非空酒馆对话标签（含各自条数）。 */
  const collectChatLabels = (
    records: ReadonlyArray<AcpUsageLedgerRecord>,
  ): Array<{ label: string; count: number }> => {
    const order: string[] = [];
    const counts = new Map<string, number>();
    for (const record of records) {
      const label = String(record?.chatLabel ?? '').trim();
      if (!label) continue;
      if (!counts.has(label)) order.push(label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return order.map((label) => ({ label, count: counts.get(label) ?? 0 }));
  };

  const renderDetailsPeriodSwitcher = (): HTMLElement =>
    pillGroup<AcpUsagePeriod>(
      (Object.keys(CONSOLE_PERIOD_LABELS) as AcpUsagePeriod[]).map((value) => ({
        value,
        label: CONSOLE_PERIOD_LABELS[value],
      })),
      detailsPeriod,
      (value) => {
        detailsPeriod = normalizePeriod(value);
        void loadDetails(detailsPeriod);
      },
      'agy-console-pill-group agy-console-periods agy-console-details-periods',
    );

  const renderDetailsTab = (): void => {
    const records = (detailsDashboard?.records ?? []).slice(0, 500);
    const options = collectChatLabels(records);
    // 数据刷新后当前筛选若已不存在，自动平滑回落为「全部对话」。
    if (
      detailsChatFilter &&
      !options.some((item) => item.label === detailsChatFilter)
    ) {
      detailsChatFilter = '';
    }
    const visibleRecords = detailsChatFilter
      ? records.filter(
          (record) => String(record?.chatLabel ?? '').trim() === detailsChatFilter,
        )
      : records;

    // 工具条常驻：对话筛选下拉 + 独立时间范围胶囊 + 实时计数（空态也保留，随时可切换周期）。
    const toolsBar = createNode(doc, 'div', 'agy-console-details-bar');
    const filterLabel = createNode(
      doc,
      'span',
      'agy-console-details-filter-label',
      CONSOLE_DETAILS_FILTER_LABEL,
    );
    const select = createNode(doc, 'select', 'agy-console-chat-filter');
    select.setAttribute('aria-label', CONSOLE_DETAILS_FILTER_ARIA);
    const allOption = createNode(
      doc,
      'option',
      undefined,
      CONSOLE_DETAILS_FILTER_ALL_LABEL,
    );
    allOption.value = '';
    select.append(allOption);
    for (const item of options) {
      const option = createNode(
        doc,
        'option',
        undefined,
        item.label + ' (' + item.count + ')',
      );
      option.value = item.label;
      select.append(option);
    }
    // 只接受真实存在于候选列表里的筛选值，其余一律回落「全部对话」。
    const selectedLabel =
      detailsChatFilter &&
      options.some((item) => item.label === detailsChatFilter)
        ? detailsChatFilter
        : '';
    select.value = selectedLabel;
    select.dataset.value = selectedLabel;
    select.disabled = records.length === 0;
    select.addEventListener('change', () => {
      if (disposed) return;
      const picked = String(select.value ?? '');
      detailsChatFilter = options.some((item) => item.label === picked)
        ? picked
        : '';
      select.dataset.value = detailsChatFilter;
      repaintDetailsTable();
    });
    const countText = createNode(
      doc,
      'span',
      'agy-console-details-count',
      detailsChatFilter
        ? '显示 ' + visibleRecords.length + ' / ' + records.length + ' 条'
        : '共 ' + records.length + ' 条',
    );
    toolsBar.append(filterLabel, select, renderDetailsPeriodSwitcher(), countText);
    body.append(toolsBar);

    if (detailsDashboard === null && detailsLoading) {
      body.append(createNode(doc, 'p', 'agy-console-hint', CONSOLE_DETAILS_LOADING_TEXT));
      return;
    }

    if (records.length === 0) {
      body.append(createNode(doc, 'p', 'agy-console-hint', CONSOLE_DETAILS_EMPTY_TEXT));
      return;
    }

    const wrapper = createNode(doc, 'div', 'agy-console-table-wrap');
    const table = createNode(doc, 'table', 'agy-console-table');
    const thead = createNode(doc, 'thead');
    const headRow = createNode(doc, 'tr');
    for (const label of DETAILS_HEADERS) {
      headRow.append(createNode(doc, 'th', undefined, label));
    }
    thead.append(headRow);
    const tbody = createNode(doc, 'tbody');
    const referenceNow = nowMs();
    const todayKey = formatLocalDateKey(referenceNow);
    let previousDayKey: string | null = null;
    for (const record of visibleRecords) {
      const recordDayKey = formatLocalDateKey(record.ts);
      const shouldInsertDayDivider =
        recordDayKey.length > 0 &&
        ((previousDayKey !== null && recordDayKey !== previousDayKey) ||
          (previousDayKey === null &&
            detailsPeriod !== 'today' &&
            todayKey.length > 0 &&
            recordDayKey !== todayKey));
      if (shouldInsertDayDivider) {
        const dividerLabel = formatDetailsDayDividerLabel(record.ts, referenceNow);
        if (dividerLabel) {
          const dividerRow = createNode(doc, 'tr', 'agy-console-day-divider');
          dividerRow.dataset.day = recordDayKey;
          const dividerCell = createNode(doc, 'td', 'agy-console-day-divider-cell');
          dividerCell.setAttribute('colspan', String(DETAILS_HEADERS.length));
          dividerCell.append(
            createNode(doc, 'span', 'agy-console-day-divider-label', dividerLabel),
          );
          dividerRow.append(dividerCell);
          tbody.append(dividerRow);
        }
      }
      if (recordDayKey) previousDayKey = recordDayKey;

      const row = createNode(doc, 'tr');
      // 行点击打开提示词查看器：仅在确实携带 sessionId 且外部提供了回调时启用，
      // 绝不给无主记录伪造入口，也不新增任何噪声列。
      const rowSessionId =
        String(record.sessionId ?? '').trim() ||
        String(record.shortSessionId ?? '').trim();
      const inspectable = Boolean(onInspectPrompts) && rowSessionId.length > 0;
      if (inspectable) {
        row.classList.add('is-clickable');
        row.dataset.inspectable = 'true';
        row.title = CONSOLE_DETAILS_INSPECT_TOOLTIP;
        row.addEventListener('click', () => {
          if (disposed || !onInspectPrompts) return;
          onInspectPrompts({
            sessionId: currentSessionId || rowSessionId,
          });
        });
      }
      const stepCell = createNode(doc, 'td', 'agy-console-step');
      stepCell.append(
        createNode(doc, 'span', 'agy-console-step-id', '#' + String(record.id)),
        createNode(doc, 'span', 'agy-console-step-time', formatClockTime(record.ts)),
      );
      // 「对话」列：约 6 个中文字符宽，超出省略号，悬停 title 看全名。
      const chatLabel = String(record.chatLabel ?? '').trim();
      const chatCell = createNode(doc, 'td', 'agy-console-chat');
      const chatText = createNode(
        doc,
        'span',
        'agy-console-chat-text',
        chatLabel || '--',
      );
      chatText.title = chatLabel;
      chatCell.title = chatLabel;
      chatCell.append(chatText);
      const cacheLevel = cacheHitRateLevel(record.cacheHitRate);
      row.append(
        stepCell,
        chatCell,
        createNode(doc, 'td', 'agy-console-model', record.modelId || '--'),
        createNode(doc, 'td', undefined, formatTokenSpeed(record.tokensPerSec)),
        createNode(doc, 'td', undefined, formatFirstTokenLatency(record.ttftMs)),
        createNode(doc, 'td', undefined, formatRecordBreakdown(record)),
        createNode(
          doc,
          'td',
          'agy-console-cache agy-console-cache-' + cacheLevel,
          formatCacheHitRate(record.cacheHitRate),
        ),
      );
      tbody.append(row);
    }
    table.append(thead, tbody);
    wrapper.append(table);
    body.append(wrapper);
    if (visibleRecords.length === 0) {
      body.append(
        createNode(doc, 'p', 'agy-console-hint', CONSOLE_DETAILS_FILTER_EMPTY_TEXT),
      );
    }
  };

  /**
   * 原地重绘「调用明细」（切换对话筛选时调用）。
   *
   * 只重绘明细 Tab 自身的工具条 + 表格，重绘后把滚动位置原样还原，
   * 因此绝不会「筛选一下跳回第一行」。
   */
  function repaintDetailsTable(): void {
    if (disposed) return;
    const previousScrollTop =
      Number((body as unknown as { scrollTop?: number }).scrollTop) || 0;
    body.replaceChildren();
    renderDetailsTab();
    body.scrollTop = previousScrollTop;
  }

  /* ---------------- 诊断日志（纯按需加载，零轮询） ---------------- */

  /**
   * 按需拉取一次诊断日志（切到该 Tab / 点击「刷新」/ 清空后刷新空态时调用）。
   *
   * 红线：绝不 setInterval、绝不在其它 Tab 或弹窗关闭时偷偷请求；失败只做
   * 一次性轻提示并保留既有列表，绝不打断阅读。
   */
  const loadLogs = async (): Promise<void> => {
    // 防御式收口：注入的客户端若来自旧版本（无该接口）就保持空态，绝不抛错。
    if (disposed || !client || typeof client.getAcpLogs !== 'function') {
      if (!disposed) render();
      return;
    }
    if (logsLoading) return;
    logsLoading = true;
    render();
    let failed = false;
    try {
      const response = await client.getAcpLogs({
        level: logLevelFilter,
        limit: CONSOLE_LOG_DEFAULT_LIMIT,
      });
      if (disposed) return;
      const next = normalizeAcpLogsResponse(response);
      logsData = next;
      // 开关状态以服务端回执为唯一真值：旧服务端没有该字段时按 false 收口。
      // 切换请求飞行中绝不被一次并发的列表刷新覆盖，避免开关自己打自己。
      if (!debugToggling) debugEnabled = next.debugEnabled === true;
      // 拉取成功后顺手剔除已经不存在的展开项，避免集合无限增长。
      const alive = new Set(next.entries.map((entry) => entry.id));
      for (const id of [...expandedLogIds]) {
        if (!alive.has(id)) expandedLogIds.delete(id);
      }
    } catch {
      // 旧服务端 404 / 网络异常都由 client 归一化成空列表，这里只兜底极端情况。
      failed = true;
    }
    if (disposed) return;
    logsLoading = false;
    if (failed) toast(CONSOLE_LOG_LOAD_FAILED_TEXT);
    render();
  };

  /** 把本地诊断报告写入剪贴板（不可用时降级为手动复制提示）。 */
  const copyLogsReport = async (): Promise<void> => {
    if (disposed || logsCopying) return;
    const entries = logsData?.entries ?? [];
    const report = formatAcpDiagnosticReport(entries);
    if (!report) {
      toast(CONSOLE_LOG_COPY_EMPTY_TEXT);
      return;
    }
    logsCopying = true;
    render();
    let copied = false;
    try {
      copied = await copyToClipboard(report);
    } catch {
      // 剪贴板实现意外抛错同样只降级为「请手动复制」，绝不卡死按钮。
      copied = false;
    } finally {
      // 红线：无论成功、失败还是异常，logsCopying 必须复位并重绘，
      // 否则「复制中…」会永久卡在禁用态，人类再也点不动这个按钮。
      if (!disposed) {
        logsCopying = false;
        if (!disposed) render();
      }
    }
    if (disposed) return;
    toast(copied ? CONSOLE_LOG_COPIED_TEXT : CONSOLE_LOG_COPY_FALLBACK_TEXT);
  };

  /** 清空服务端诊断日志并立即刷新为空态（单次请求，绝不重试）。 */
  const clearLogs = async (): Promise<void> => {
    if (disposed || logsClearing) return;
    if (!client || typeof client.clearAcpLogs !== 'function') {
      toast(CONSOLE_LOG_CLEAR_FAILED_TEXT);
      return;
    }
    logsClearing = true;
    render();
    let cleared = false;
    try {
      const result = normalizeAcpLogsClearResponse(await client.clearAcpLogs());
      if (disposed) return;
      cleared = result.ok === true;
      // 清空不改变开关：如实采纳服务端回显，省掉一次额外 GET。
      if (cleared && !debugToggling) debugEnabled = result.debugEnabled === true;
    } catch {
      cleared = false;
    }
    if (disposed) return;
    logsClearing = false;
    if (cleared) {
      // 清空成功：本地立即落空态，再按需拉一次确认服务端确实已空。
      // 红线：清空**绝不改变** Debug 开关，响应里如实回显当前状态。
      logsData = { ok: true, total: 0, entries: [], debugEnabled };
      expandedLogIds.clear();
      toast(CONSOLE_LOG_CLEARED_TEXT);
      await loadLogs();
      return;
    }
    toast(CONSOLE_LOG_CLEAR_FAILED_TEXT);
    render();
  };

  /**
   * 切换「Debug 详细诊断日志」开关（单次请求 + 防重入 + 失败回滚）。
   *
   * 红线：
   * - `debugToggling` 期间一律早退，绝不连点连发；
   * - 只有后端明确回执 `ok === true` 才采纳新状态，否则回滚开关并轻提示一次；
   * - 成功后立刻按需刷新一次日志列表（人类刚开开关就想看到 debug 条目）；
   * - 纯按需单次请求，绝不 setInterval 轮询。
   */
  const toggleDebugLog = async (next: boolean): Promise<void> => {
    if (disposed || debugToggling) return;
    if (!client || typeof client.setAcpDiagnosticDebug !== 'function') {
      toast(CONSOLE_LOG_DEBUG_TOGGLE_FAILED_TEXT);
      render();
      return;
    }
    const previous = debugEnabled;
    debugToggling = true;
    render();
    let applied = false;
    try {
      const result = await client.setAcpDiagnosticDebug(next === true);
      if (disposed) return;
      applied = result?.ok === true;
      if (applied) debugEnabled = result.debugEnabled === true;
    } catch {
      applied = false;
    }
    if (disposed) return;
    debugToggling = false;
    if (!applied) {
      // 回滚到调用前的旧值：界面绝不停在一个后端并未生效的状态上。
      debugEnabled = previous;
      toast(CONSOLE_LOG_DEBUG_TOGGLE_FAILED_TEXT);
      render();
      return;
    }
    if (debugEnabled) {
      // 刚开启：立刻按需拉一次，让徽章与条目即时可见。
      await loadLogs();
    } else {
      render();
    }
    if (disposed) return;
    toast(debugEnabled ? CONSOLE_LOG_DEBUG_ON_TEXT : CONSOLE_LOG_DEBUG_OFF_TEXT);
  };

  /* ---------------- Tab 4：诊断日志 ---------------- */

  /** 把任意脏级别收口成四档（渲染配色用）。 */
  const readLogLevel = normalizeConsoleLogLevel;

  /**
   * 取当前应展示的日志条目（服务端已按 level 过滤，这里只做兜底再筛一次）。
   *
   * 兜底的必要性：旧服务端可能忽略 `level` 查询参数，前端再筛一次可保证
   * 「仅报错 / 告警+报错」在任何服务端版本下都名副其实。
   */
  function visibleLogEntries(): AcpDiagnosticLogEntry[] {
    const entries = logsData?.entries ?? [];
    if (logLevelFilter === 'all') return entries;
    return entries.filter((entry) => {
      const level = readLogLevel(entry.level);
      if (logLevelFilter === 'error') return level === 'error';
      if (logLevelFilter === 'debug') return level === 'debug';
      // warn：告警 + 报错（debug / info 一律不进入该筛选）。
      return level === 'warn' || level === 'error';
    });
  }

  /**
   * 渲染单条日志：时间 / 级别徽标 / 分类标签 / 摘要；
   * 报错条目额外渲染「错误代码 + 小箭头」与可折叠含义面板。
   */
  const renderLogItem = (entry: AcpDiagnosticLogEntry): HTMLElement => {
    const level = readLogLevel(entry.level);
    const item = createNode(doc, 'div', 'agy-console-log-item is-' + level);
    item.setAttribute('data-log-id', String(entry.id));
    item.setAttribute('data-level', level);

    const head = createNode(doc, 'div', 'agy-console-log-head');
    const summary = createNode(
      doc,
      'span',
      'agy-console-log-summary',
      String(entry.summary ?? ''),
    );
    summary.title = String(entry.summary ?? '');
    head.append(
      createNode(doc, 'span', 'agy-console-log-time', formatLogClockTime(entry.ts)),
      createNode(
        doc,
        'span',
        'agy-console-log-level agy-console-log-level-' + level,
        formatLogLevelLabel(level),
      ),
      createNode(
        doc,
        'span',
        'agy-console-log-category',
        formatLogCategoryLabel(entry.category),
      ),
      summary,
    );
    item.append(head);

    if (!hasLogExplainable(entry)) return item;

    const codeRow = createNode(doc, 'div', 'agy-console-log-code-row');
    const code = String(entry.errorCode ?? '').trim();
    const codeBadge = createNode(doc, 'code', 'agy-console-log-code', code);
    codeBadge.setAttribute('data-log-code', code);
    const explain = String(entry.errorExplanation ?? '').trim();
    if (explain) codeBadge.title = explain;

    let expanded = expandedLogIds.has(entry.id);
    const arrow = createButton(
      doc,
      'agy-console-log-arrow',
      expanded ? CONSOLE_LOG_ARROW_EXPANDED : CONSOLE_LOG_ARROW_COLLAPSED,
    );
    arrow.setAttribute('data-agy-action', 'toggle-log-explain');
    arrow.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    arrow.setAttribute('aria-label', CONSOLE_LOG_ARROW_ARIA_LABEL);
    arrow.title = expanded ? CONSOLE_LOG_COLLAPSE_TOOLTIP : CONSOLE_LOG_EXPAND_TOOLTIP;
    arrow.setAttribute('data-log-id', String(entry.id));

    const panel = createNode(doc, 'div', 'agy-console-log-explain');
    panel.setAttribute('data-log-explain-id', String(entry.id));
    panel.hidden = !expanded;
    const meaningTitle = createNode(
      doc,
      'p',
      'agy-console-log-explain-title',
      CONSOLE_LOG_MEANING_LABEL,
    );
    const meaningText = createNode(
      doc,
      'p',
      'agy-console-log-explain-text',
      explain || CONSOLE_LOG_EXPLAIN_FALLBACK_TEXT,
    );
    panel.append(meaningTitle, meaningText);
    const pairs = formatLogMetaPairs(entry.meta);
    if (pairs.length > 0) {
      panel.append(
        createNode(
          doc,
          'p',
          'agy-console-log-explain-title',
          CONSOLE_LOG_META_LABEL,
        ),
      );
      const metaList = createNode(doc, 'div', 'agy-console-log-meta');
      for (const pair of pairs) {
        const row = createNode(doc, 'span', 'agy-console-log-meta-pair');
        const key = createNode(doc, 'span', 'agy-console-log-meta-key', pair.key);
        const value = createNode(doc, 'span', 'agy-console-log-meta-value', pair.value);
        row.append(key, value);
        metaList.append(row);
      }
      panel.append(metaList);
    }

    arrow.addEventListener('click', () => {
      if (disposed) return;
      // 纯本地展开 / 收起：绝不发任何网络请求，也不重建列表（滚动位置零跳动）。
      expanded = !expanded;
      if (expanded) expandedLogIds.add(entry.id);
      else expandedLogIds.delete(entry.id);
      arrow.textContent = expanded ? CONSOLE_LOG_ARROW_EXPANDED : CONSOLE_LOG_ARROW_COLLAPSED;
      arrow.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      arrow.title = expanded ? CONSOLE_LOG_COLLAPSE_TOOLTIP : CONSOLE_LOG_EXPAND_TOOLTIP;
      panel.hidden = !expanded;
    });

    codeRow.append(codeBadge, arrow);
    item.append(codeRow, panel);
    return item;
  };

  /* ---------------- Tab 3：控制中心 ---------------- */

  const renderEngineModeCard = (): HTMLElement => {
    const { card, content } = sectionCard('引擎模式');
    content.append(
      createNode(
        doc,
        'p',
        'agy-console-mode-current',
        engineMode === 'acp' ? '当前：ACP 模式' : '当前：安全模式',
      ),
    );
    if (lockedByEnv) {
      content.append(createNode(doc, 'p', 'agy-console-hint', CONSOLE_ENV_LOCKED_TEXT));
    }
    if (engineMode === 'acp') {
      const switchSafe = createButton(
        doc,
        'agy-console-btn agy-console-switch-mode',
        CONSOLE_SWITCH_SAFE_TEXT,
      );
      switchSafe.dataset.agyAction = 'switch-safe-mode';
      switchSafe.disabled = lockedByEnv;
      switchSafe.title = lockedByEnv
        ? CONSOLE_ENV_LOCKED_TEXT
        : CONSOLE_SWITCH_SAFE_TEXT;
      switchSafe.addEventListener('click', () => {
        if (lockedByEnv) {
          toast(CONSOLE_ENV_LOCKED_TEXT);
          return;
        }
        void options.onSwitchMode?.('safe');
      });
      content.append(switchSafe);
      return card;
    }

    const switchAcp = createButton(
      doc,
      'agy-console-btn agy-console-switch-mode',
      CONSOLE_SWITCH_ACP_TEXT,
    );
    switchAcp.dataset.agyAction = 'switch-acp-mode';
    switchAcp.setAttribute('aria-expanded', modeConfirmExpanded ? 'true' : 'false');
    switchAcp.disabled = lockedByEnv;
    switchAcp.classList.toggle('is-armed', modeConfirmExpanded);

    const confirm = createNode(doc, 'div', 'agy-console-mode-confirm');
    confirm.setAttribute('role', 'note');
    confirm.classList.toggle('agy-hidden', !modeConfirmExpanded);
    const confirmText = createNode(
      doc,
      'span',
      'agy-console-mode-confirm-text',
      ENGINE_MODE_CONFIRM_NOTICE_TEXT,
    );
    const confirmActions = createNode(doc, 'div', 'agy-console-mode-confirm-actions');
    const accept = createButton(
      doc,
      'agy-console-btn is-primary',
      CONSOLE_SWITCH_ACP_CONFIRM_TEXT,
    );
    accept.dataset.agyAction = 'switch-acp-confirm';
    const cancel = createButton(doc, 'agy-console-btn', CONSOLE_SWITCH_CANCEL_TEXT);
    cancel.dataset.agyAction = 'switch-acp-cancel';
    accept.addEventListener('click', () => {
      modeConfirmExpanded = false;
      render();
      void options.onSwitchMode?.('acp');
    });
    cancel.addEventListener('click', () => {
      modeConfirmExpanded = false;
      render();
    });
    confirmActions.append(accept, cancel);
    confirm.append(confirmText, confirmActions);

    switchAcp.addEventListener('click', () => {
      if (lockedByEnv) {
        toast(CONSOLE_ENV_LOCKED_TEXT);
        return;
      }
      modeConfirmExpanded = !modeConfirmExpanded;
      render();
    });
    content.append(switchAcp, confirm);
    return card;
  };

  const runRestart = async (): Promise<void> => {
    restarting = true;
    restartReady = false;
    render();
    if (restartWatchdog !== null) {
      clearTimeout(restartWatchdog);
      restartWatchdog = null;
    }
    let failed = false;
    try {
      const result = options.onRestartService
        ? await options.onRestartService()
        : client
          ? await client.restartService()
          : ({ ok: false, message: '无法连接 Bridge 服务' } as RestartServiceResponse);
      if (disposed) return;
      if (result && (result as RestartServiceResponse).ok === false) {
        failed = true;
        toast(
          (result as RestartServiceResponse).message || '重启服务失败，请稍后重试',
        );
      }
    } catch {
      failed = true;
      if (!disposed) toast('重启服务失败，请稍后重试');
    }
    if (disposed) return;
    if (failed) {
      restarting = false;
      render();
      return;
    }
    // 重启进行中：等待 SSE 断线重连收到新 HELLO 后由 notifyServiceRestarted 收尾。
    restartWatchdog = setTimeout(() => {
      restartWatchdog = null;
      if (disposed || !restarting) return;
      restarting = false;
      toast('服务重连超时，请稍后手动刷新页面');
      render();
    }, 45_000);
    render();
  };

  const loadLanAccessStatus = async (): Promise<void> => {
    if (disposed || lanAccessLoading) return;
    const fetcher =
      typeof options.fetchLanAccessStatus === 'function'
        ? options.fetchLanAccessStatus
        : typeof client?.getLanAccessStatus === 'function'
          ? () => client.getLanAccessStatus!()
          : null;
    if (!fetcher) return;
    lanAccessLoading = true;
    try {
      const result = await fetcher();
      if (disposed) return;
      if (result && typeof result === 'object') {
        lanAccess = result;
        if (lanWizardMode === 'closed' && result.username) {
          lanUsernameDraft = result.username;
        }
      }
    } catch {
      // 探测失败静默降级，绝不阻断控制中心其它卡片。
    } finally {
      lanAccessLoading = false;
      if (!disposed && opened && activeTab === 'control') render();
    }
  };

  const submitLanAccess = async (payload: LanAccessUpdateRequest): Promise<void> => {
    if (disposed || lanAccessBusy || restarting) return;
    const updater =
      typeof options.updateLanAccess === 'function'
        ? options.updateLanAccess
        : typeof client?.setLanAccess === 'function'
          ? (req: LanAccessUpdateRequest) => client.setLanAccess!(req)
          : null;
    if (!updater) {
      lanNotice = { kind: 'error', text: '当前环境不支持在此修改局域网访问' };
      render();
      return;
    }
    lanAccessBusy = true;
    lanNotice = null;
    render();
    let result: LanAccessUpdateResponse | null = null;
    try {
      result = await updater(payload);
    } catch {
      result = {
        ok: false,
        supported: false,
        enabled: lanAccess?.enabled === true,
        hasPassword: lanAccess?.hasPassword === true,
        username: lanAccess?.username || 'user',
        host: lanAccess?.host || '127.0.0.1',
        port: lanAccess?.port || 0,
        lanUrls: lanAccess?.lanUrls || [],
        loopbackClient: true,
        message: '更新局域网配置失败，请稍后重试',
      };
    }
    if (disposed) return;
    lanAccessBusy = false;
    if (!result || result.ok !== true) {
      const msg = result?.message || '更新局域网配置失败，请稍后重试';
      lanNotice = { kind: 'error', text: msg };
      toast(msg);
      render();
      return;
    }
    lanAccess = {
      ok: true,
      supported: result.supported,
      enabled: result.enabled,
      hasPassword: result.hasPassword,
      username: result.username || 'user',
      host: result.host || '127.0.0.1',
      port: result.port || 0,
      lanUrls: Array.isArray(result.lanUrls) ? result.lanUrls : [],
      loopbackClient: result.loopbackClient !== false,
    };
    lanUsernameDraft = lanAccess.username;
    lanPasswordDraft = '';
    lanWizardMode = 'closed';
    lanNotice = {
      kind: 'ok',
      text: result.enabled
        ? '已保存局域网访问配置，正在重启服务生效…'
        : '已关闭局域网访问，正在重启服务生效…',
    };
    if (result.restarting === true) {
      restarting = true;
      restartReady = false;
      if (restartWatchdog !== null) {
        clearTimeout(restartWatchdog);
        restartWatchdog = null;
      }
      restartWatchdog = setTimeout(() => {
        restartWatchdog = null;
        if (disposed || !restarting) return;
        restarting = false;
        toast('服务重连超时，请稍后手动刷新页面');
        render();
      }, 45_000);
    }
    toast(lanNotice.text);
    render();
  };

  const renderLanAccessBlock = (): HTMLElement => {
    const block = createNode(doc, 'div', 'agy-console-lan-block');
    const row = createNode(doc, 'div', 'agy-console-option-row');
    const textWrap = createNode(doc, 'div', 'agy-console-option-text');
    const enabled = lanAccess?.enabled === true;
    const supported = canRestartService && (lanAccess === null || lanAccess.supported === true);
    const loopbackClient = lanAccess?.loopbackClient !== false;
    const statusSuffix = enabled
      ? lanAccess?.hasPassword
        ? '（已开启 · 密码保护）'
        : '（已开启 · 无密码）'
      : '（仅本机 127.0.0.1）';

    textWrap.append(
      createNode(doc, 'span', 'agy-console-option-title', '局域网访问' + statusSuffix),
      createNode(
        doc,
        'p',
        'agy-console-option-desc',
        '开启后允许同局域网手机或平板访问本机酒馆（/v1 模型接口仍严格锁定本机）。',
      ),
    );

    const switchWrap = createNode(doc, 'label', 'agy-console-switch');
    const toggle = createNode(doc, 'input', 'agy-console-switch-input');
    toggle.id = 'agy-console-lan-toggle';
    toggle.type = 'checkbox';
    toggle.checked = enabled || lanWizardMode === 'enable';
    toggle.disabled = !supported || !loopbackClient || lanAccessBusy || restarting;
    toggle.dataset.agyAction = 'lan-access-toggle';
    toggle.setAttribute('aria-label', '局域网访问开关');
    toggle.setAttribute('aria-checked', toggle.checked ? 'true' : 'false');
    const track = createNode(doc, 'span', 'agy-console-switch-track');
    track.append(createNode(doc, 'i', 'agy-console-switch-knob'));
    toggle.addEventListener('change', () => {
      if (!supported || !loopbackClient || lanAccessBusy || restarting) return;
      lanNotice = null;
      if (!enabled) {
        lanWizardMode = lanWizardMode === 'enable' ? 'closed' : 'enable';
        lanAuthChoice = 'password';
        lanPasswordDraft = '';
      } else {
        lanWizardMode = lanWizardMode === 'disable' ? 'closed' : 'disable';
      }
      render();
    });
    switchWrap.append(toggle, track);
    row.append(textWrap, switchWrap);
    block.append(row);

    if (!supported) {
      block.append(
        createNode(
          doc,
          'p',
          'agy-console-hint',
          '当前由外部酒馆或 Docker 托管，请在其启动参数或 config.yaml 中调整监听地址。',
        ),
      );
    } else if (!loopbackClient) {
      block.append(
        createNode(
          doc,
          'p',
          'agy-console-hint',
          '为保护本机安全，请在本机浏览器中修改局域网访问设置。',
        ),
      );
    }

    if (lanWizardMode === 'enable' && supported && loopbackClient) {
      const wizard = createNode(doc, 'div', 'agy-console-lan-wizard');
      wizard.dataset.agyLanWizard = 'enable';
      wizard.append(
        createNode(
          doc,
          'p',
          'agy-console-option-title',
          '开启局域网访问前，是否设置访问密码？',
        ),
      );
      const seg = createNode(doc, 'div', 'agy-console-segmented');
      const btnPass = createButton(
        doc,
        'agy-console-segment' + (lanAuthChoice === 'password' ? ' is-active' : ''),
        '设置密码（推荐）',
      );
      btnPass.dataset.agyLanChoice = 'password';
      btnPass.addEventListener('click', () => {
        lanAuthChoice = 'password';
        lanNotice = null;
        render();
      });
      const btnNoPass = createButton(
        doc,
        'agy-console-segment' + (lanAuthChoice === 'no_password' ? ' is-active' : ''),
        '不设密码（关闭白名单）',
      );
      btnNoPass.dataset.agyLanChoice = 'no_password';
      btnNoPass.addEventListener('click', () => {
        lanAuthChoice = 'no_password';
        lanNotice = null;
        render();
      });
      seg.append(btnPass, btnNoPass);
      wizard.append(seg);

      if (lanAuthChoice === 'password') {
        if (lanAccess?.hasPassword) {
          const keepNote = createNode(
            doc,
            'p',
            'agy-console-hint',
            '当前已配置 SillyTavern 访问密码，可直接沿用，也可在此输入新密码更新。',
          );
          const keepBtn = createButton(doc, 'agy-console-btn', '沿用已有密码并开启（将重启服务）');
          keepBtn.dataset.agyAction = 'lan-confirm-keep-password';
          keepBtn.disabled = lanAccessBusy || restarting;
          keepBtn.addEventListener('click', () => {
            void submitLanAccess({ enabled: true, authMode: 'keep_password' });
          });
          wizard.append(keepNote, keepBtn);
        }
        const fields = createNode(doc, 'div', 'agy-console-lan-fields');
        const userInput = createNode(doc, 'input', 'agy-console-lan-input');
        userInput.type = 'text';
        userInput.value = lanUsernameDraft;
        userInput.placeholder = '访问用户名（默认 user）';
        userInput.dataset.agyField = 'lan-username';
        userInput.addEventListener('input', () => {
          lanUsernameDraft = userInput.value;
        });
        const passInput = createNode(doc, 'input', 'agy-console-lan-input');
        passInput.type = 'password';
        passInput.value = lanPasswordDraft;
        passInput.placeholder = '输入访问密码（仅写入本机 config.yaml）';
        passInput.dataset.agyField = 'lan-password';
        passInput.addEventListener('input', () => {
          lanPasswordDraft = passInput.value;
        });
        fields.append(userInput, passInput);
        wizard.append(fields);

        const actions = createNode(doc, 'div', 'agy-console-lan-actions');
        const submitBtn = createButton(
          doc,
          'agy-console-btn agy-console-primary',
          '保存密码并开启（将重启服务）',
        );
        submitBtn.dataset.agyAction = 'lan-confirm-password';
        submitBtn.disabled = lanAccessBusy || restarting;
        submitBtn.addEventListener('click', () => {
          if (!lanPasswordDraft.trim()) {
            lanNotice = { kind: 'error', text: '请输入非空访问密码，或切换为「不设密码」确认开启。' };
            render();
            return;
          }
          void submitLanAccess({
            enabled: true,
            authMode: 'password',
            username: lanUsernameDraft.trim() || 'user',
            password: lanPasswordDraft,
          });
        });
        const cancelBtn = createButton(doc, 'agy-console-btn', '取消');
        cancelBtn.dataset.agyAction = 'lan-cancel';
        cancelBtn.addEventListener('click', () => {
          lanWizardMode = 'closed';
          lanPasswordDraft = '';
          lanNotice = null;
          render();
        });
        actions.append(submitBtn, cancelBtn);
        wizard.append(actions);
      } else {
        wizard.append(
          createNode(
            doc,
            'p',
            'agy-console-risk-note',
            '不设密码将自动关闭 SillyTavern IP 白名单，同局域网内任意设备均可直接打开本机酒馆页面（仅限可信家庭局域网，公共 Wi-Fi 请勿使用）。',
          ),
        );
        const actions = createNode(doc, 'div', 'agy-console-lan-actions');
        const confirmNoPassBtn = createButton(
          doc,
          'agy-console-btn agy-console-danger',
          '确认不设密码并开启（将重启服务）',
        );
        confirmNoPassBtn.dataset.agyAction = 'lan-confirm-no-password';
        confirmNoPassBtn.disabled = lanAccessBusy || restarting;
        confirmNoPassBtn.addEventListener('click', () => {
          void submitLanAccess({
            enabled: true,
            authMode: 'no_password',
            confirmNoPassword: true,
          });
        });
        const cancelBtn = createButton(doc, 'agy-console-btn', '取消');
        cancelBtn.dataset.agyAction = 'lan-cancel';
        cancelBtn.addEventListener('click', () => {
          lanWizardMode = 'closed';
          lanNotice = null;
          render();
        });
        actions.append(confirmNoPassBtn, cancelBtn);
        wizard.append(actions);
      }
      block.append(wizard);
    } else if (lanWizardMode === 'disable' && supported && loopbackClient) {
      const wizard = createNode(doc, 'div', 'agy-console-lan-wizard');
      wizard.dataset.agyLanWizard = 'disable';
      wizard.append(
        createNode(
          doc,
          'p',
          'agy-console-option-desc',
          '关闭局域网访问将收回监听至本机 127.0.0.1 并恢复 IP 白名单，确认后将自动重启服务生效。',
        ),
      );
      const actions = createNode(doc, 'div', 'agy-console-lan-actions');
      const confirmOffBtn = createButton(
        doc,
        'agy-console-btn agy-console-primary',
        '确认关闭并重启服务',
      );
      confirmOffBtn.dataset.agyAction = 'lan-confirm-disable';
      confirmOffBtn.disabled = lanAccessBusy || restarting;
      confirmOffBtn.addEventListener('click', () => {
        void submitLanAccess({ enabled: false });
      });
      const cancelBtn = createButton(doc, 'agy-console-btn', '取消');
      cancelBtn.dataset.agyAction = 'lan-cancel';
      cancelBtn.addEventListener('click', () => {
        lanWizardMode = 'closed';
        lanNotice = null;
        render();
      });
      actions.append(confirmOffBtn, cancelBtn);
      wizard.append(actions);
      block.append(wizard);
    }

    if (enabled && Array.isArray(lanAccess?.lanUrls) && lanAccess.lanUrls.length > 0) {
      const urlsWrap = createNode(doc, 'div', 'agy-console-lan-urls');
      for (const lanUrl of lanAccess.lanUrls) {
        const urlRow = createNode(doc, 'div', 'agy-console-lan-url-row');
        urlRow.append(createNode(doc, 'span', '', lanUrl));
        const copyBtn = createButton(doc, 'agy-console-btn', '复制地址');
        copyBtn.dataset.agyAction = 'lan-copy-url';
        copyBtn.addEventListener('click', () => {
          void copyToClipboard(lanUrl)
            .then((copied) => {
              if (disposed) return;
              toast(copied ? '局域网地址已复制' : '请手动选中地址复制');
            })
            .catch(() => {
              if (!disposed) toast('请手动选中地址复制');
            });
        });
        urlRow.append(copyBtn);
        urlsWrap.append(urlRow);
      }
      block.append(urlsWrap);
    }

    if (lanNotice) {
      block.append(
        createNode(
          doc,
          'p',
          lanNotice.kind === 'ok' ? 'agy-console-ok' : 'agy-console-error',
          lanNotice.text,
        ),
      );
    }

    return block;
  };

  const renderServiceCard = (): HTMLElement => {
    const { card, content } = sectionCard('服务管理');
    content.append(renderLanAccessBlock());
    const button = createButton(
      doc,
      'agy-console-btn agy-console-restart',
      CONSOLE_RESTART_TEXT,
    );
    button.dataset.agyAction = 'restart-service';
    button.dataset.armed = 'false';
    restartButton = button;
    if (!canRestartService) {
      content.append(
        createNode(doc, 'p', 'agy-console-hint', CONSOLE_RESTART_UNSUPPORTED_TEXT),
      );
    }
    if (restartReady) {
      content.append(createNode(doc, 'p', 'agy-console-ok', CONSOLE_RESTART_READY_TEXT));
    }
    button.addEventListener('click', () => {
      if (restarting || !canRestartService) return;
      const current = now();
      if (restartArmedUntil <= current) {
        // 第 1 击：只做原地武装，绝不下发任何请求。
        restartArmedUntil = current + CONSOLE_CONFIRM_WINDOW_MS;
        paintConfirmButtons();
        return;
      }
      // 第 2 击（仍在窗口内）：立即执行重启。
      restartArmedUntil = 0;
      paintConfirmButtons();
      void runRestart();
    });
    content.append(button);
    return card;
  };

  const runClearUsage = async (): Promise<void> => {
    let failed = false;
    try {
      const result = options.onClearUsage
        ? await options.onClearUsage()
        : client
          ? await client.clearAcpUsage()
          : { ok: false };
      if (result && (result as { ok?: boolean }).ok === false) failed = true;
    } catch {
      failed = true;
    }
    if (disposed) return;
    if (failed) {
      toast('清空本地统计失败，请稍后重试');
    } else {
      toast('本地统计已清空');
      dashboard = null;
      detailsDashboard = null;
      if (opened && activeTab === 'usage') void loadUsage(period);
      if (opened && activeTab === 'details') void loadDetails(detailsPeriod);
    }
    render();
  };

  const renderSessionCard = (): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-session-card');
    const header = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
    header.append(createNode(doc, 'span', 'agy-console-card-title', '运行状态与会话'));

    // 原外部状态栏里的「ACP 就绪 / ACP 已连接 / ACP 生成中」统一收纳在这里
    const effectiveStatus = statusText || (engineMode === 'acp' ? 'ACP 就绪' : '安全模式');
    const statusCode =
      effectiveStatus.includes('生成')
        ? 'generating'
        : effectiveStatus.includes('已连接') || effectiveStatus.includes('就绪')
          ? 'ready'
          : 'idle';
    const statusPill = createNode(doc, 'span', 'agy-console-status-pill');
    statusPill.dataset.acpStatus = statusCode;
    statusPill.append(
      createNode(doc, 'i', 'agy-console-status-dot'),
      createNode(doc, 'span', 'agy-console-status-text', effectiveStatus),
    );
    header.append(statusPill);

    const content = createNode(doc, 'div', 'agy-console-card-body');
    const infoGrid = createNode(doc, 'div', 'agy-console-info-grid');

    const sessionCell = createNode(doc, 'div', 'agy-console-info-item');
    sessionCell.append(createNode(doc, 'span', 'agy-console-metric-label', '会话标识'));
    const sessionText = acpSessionId
      ? 'ACP 会话：' + acpSessionId
      : bindingSummary || '尚未建立会话（首轮自动创建）';
    const sessionNode = createNode(doc, 'p', 'agy-console-session', sessionText);
    sessionNode.title = sessionText;
    sessionCell.append(sessionNode);

    const modelCell = createNode(doc, 'div', 'agy-console-info-item');
    modelCell.append(createNode(doc, 'span', 'agy-console-metric-label', '当前模型'));
    modelCell.append(
      createNode(doc, 'p', 'agy-console-model-name', selectedModel || '--'),
    );

    infoGrid.append(sessionCell, modelCell);
    content.append(infoGrid);

    const contextView = formatContextBadge(contextUsage);
    const contextNode = createNode(
      doc,
      'p',
      'agy-console-muted',
      contextView.tooltip.replace(' · 点击打开控制台', ''),
    );
    contextNode.dataset.level = contextView.level;
    content.append(contextNode);

    const actions = createNode(doc, 'div', 'agy-console-card-actions');
    const button = createButton(
      doc,
      'agy-console-btn agy-console-clear-usage',
      CONSOLE_CLEAR_USAGE_TEXT,
    );
    button.dataset.agyAction = 'clear-usage';
    button.dataset.armed = 'false';
    clearButton = button;
    button.addEventListener('click', () => {
      const current = now();
      if (clearArmedUntil <= current) {
        clearArmedUntil = current + CONSOLE_CONFIRM_WINDOW_MS;
        paintConfirmButtons();
        return;
      }
      clearArmedUntil = 0;
      paintConfirmButtons();
      void runClearUsage();
    });
    actions.append(button);
    content.append(actions);
    card.append(header, content);
    return card;
  };

  const renderNoticeCard = (): HTMLElement => {
    const { card, content } = sectionCard('使用说明');
    content.append(createNode(doc, 'p', 'agy-console-notice', ACP_MODE_NOTICE_TEXT));
    return card;
  };

  /**
   * 切换「兼容 assistant 续写预填」开关。
   *
   * 乐观更新 + 失败回滚：请求期间禁用开关并就地给出「正在保存…」，
   * 失败则立刻恢复原状态并轻提示，绝不留下与服务端不一致的幻觉状态。
   */
  const togglePrefillCompat = async (next: boolean): Promise<void> => {
    if (disposed || prefillSaving) return;
    const previous = compatAssistantPrefill;
    compatAssistantPrefill = next;
    prefillSaving = true;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({
          compatAssistantPrefill: next,
        });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          // 服务端回的是英文机器可读文案时统一改用本地化可读提示。
          errorMessage = /[\u4e00-\u9fa5]/.test(rawMessage) ? rawMessage : '';
        } else {
          compatAssistantPrefill = result.compatAssistantPrefill === true;
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return;
    prefillSaving = false;
    if (failed) {
      compatAssistantPrefill = previous;
      toast(errorMessage || CONSOLE_PREFILL_COMPAT_SAVE_FAILED_TEXT);
    }
    render();
  };

  const renderPrefillCompatCard = (): HTMLElement => {
    const { card, content } = sectionCard('增量引擎兼容');
    const row = createNode(doc, 'div', 'agy-console-option-row');
    const textWrap = createNode(doc, 'div', 'agy-console-option-text');
    textWrap.append(
      createNode(doc, 'span', 'agy-console-option-title', CONSOLE_PREFILL_COMPAT_TITLE),
      createNode(
        doc,
        'p',
        'agy-console-option-desc',
        CONSOLE_PREFILL_COMPAT_DESCRIPTION,
      ),
    );

    const switchWrap = createNode(doc, 'label', 'agy-console-switch');
    const toggle = createNode(doc, 'input', 'agy-console-switch-input');
    toggle.id = CONSOLE_PREFILL_COMPAT_TOGGLE_ID;
    toggle.type = 'checkbox';
    toggle.checked = compatAssistantPrefill;
    toggle.disabled = prefillSaving;
    toggle.setAttribute(
      'aria-label',
      CONSOLE_PREFILL_COMPAT_TITLE,
    );
    toggle.setAttribute('aria-checked', compatAssistantPrefill ? 'true' : 'false');
    toggle.dataset.checked = compatAssistantPrefill ? 'true' : 'false';
    const track = createNode(doc, 'span', 'agy-console-switch-track');
    track.append(createNode(doc, 'i', 'agy-console-switch-knob'));
    toggle.addEventListener('change', () => {
      const checked = !compatAssistantPrefill;
      void togglePrefillCompat(checked);
    });
    switchWrap.append(toggle, track);

    row.append(textWrap, switchWrap);
    content.append(row);
    if (prefillSaving) {
      content.append(
        createNode(doc, 'p', 'agy-console-muted', CONSOLE_PREFILL_COMPAT_SAVING_TEXT),
      );
    }
    return card;
  };

  /* ---------------- Batch 2：会话保鲜策略 ---------------- */

  /** 立即清掉「每轮无状态」的原地二次确认态与定时器。 */
  const clearStatelessConfirm = (): void => {
    statelessArmedUntil = 0;
    if (statelessConfirmTimer !== null) {
      clearTimeout(statelessConfirmTimer);
      statelessConfirmTimer = null;
    }
  };

  /**
   * 真正提交一次会话保鲜策略切换（乐观更新 + 失败回滚）。
   *
   * 红线：只在人类明确点击（且无状态档已通过 5 秒二次确认）时才发请求，
   * 绝不在任何渲染 / 推送回调里顺手提交。
   */
  const applySessionPolicy = async (next: AcpSessionPolicy): Promise<void> => {
    if (disposed || sessionPolicySaving) return;
    const previous = sessionPolicy;
    if (previous === next) return;
    sessionPolicy = next;
    sessionPolicySaving = true;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({ acpSessionPolicy: next });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          // 服务端回英文机器可读文案时统一改用本地化可读提示。
          errorMessage = /[一-龥]/.test(rawMessage) ? rawMessage : '';
        } else {
          sessionPolicy = normalizeAcpSessionPolicy(result.acpSessionPolicy ?? next);
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return;
    sessionPolicySaving = false;
    if (failed) {
      sessionPolicy = previous;
      toast(errorMessage || CONSOLE_SESSION_POLICY_SAVE_FAILED_TEXT);
    }
    render();
  };

  /**
   * 分段按钮点击入口。
   *
   * - `sticky` / `auto_clean`：立刻乐观更新并提交；
   * - 从非 `stateless` 点击 `stateless`：**首次点击绝不发请求**，
   *   原地展开 5 秒二次确认警示条；5 秒内再点一次才真正提交。
   */
  const onPickSessionPolicy = (next: AcpSessionPolicy): void => {
    if (disposed || sessionPolicySaving) return;
    const target = normalizeAcpSessionPolicy(next);
    const now = nowMs();
    if (target !== 'stateless') {
      // 切到其它档位：一律取消确认态，绝不让武装窗口跨档位残留。
      if (statelessArmedUntil > 0) {
        clearStatelessConfirm();
        render();
      }
      void applySessionPolicy(target);
      return;
    }
    if (sessionPolicy === 'stateless') return;
    if (statelessArmedUntil > now) {
      // 第 2 击（仍在 5 秒窗口内）：解除确认态并真正提交。
      clearStatelessConfirm();
      void applySessionPolicy('stateless');
      return;
    }
    // 第 1 击：只武装 + 起一个单次超时，绝不下发任何请求。
    statelessArmedUntil = now + CONSOLE_STATELESS_CONFIRM_WINDOW_MS;
    if (statelessConfirmTimer !== null) clearTimeout(statelessConfirmTimer);
    statelessConfirmTimer = setTimeout(() => {
      statelessConfirmTimer = null;
      if (disposed) return;
      statelessArmedUntil = 0;
      if (opened) render();
    }, CONSOLE_STATELESS_CONFIRM_WINDOW_MS);
    render();
  };

  const renderSessionPolicyCard = (): HTMLElement => {
    const { card, content } = sectionCard(CONSOLE_SESSION_POLICY_CARD_TITLE);
    const group = createNode(doc, 'div', 'agy-console-segmented agy-console-policy-group');
    group.setAttribute('role', 'group');
    for (const item of CONSOLE_SESSION_POLICY_LABELS) {
      const active = item.value === sessionPolicy;
      const button = createButton(
        doc,
        'agy-console-segment' + (active ? ' is-active' : ''),
        item.label,
      );
      button.dataset.agyAction = CONSOLE_SESSION_POLICY_ACTION;
      button.dataset.policy = item.value;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.disabled = sessionPolicySaving;
      button.addEventListener('click', () => onPickSessionPolicy(item.value));
      group.append(button);
    }
    content.append(group);
    content.append(
      createNode(
        doc,
        'p',
        'agy-console-option-desc',
        CONSOLE_SESSION_POLICY_DESCRIPTIONS[sessionPolicy],
      ),
    );
    if (sessionPolicySaving) {
      content.append(
        createNode(doc, 'p', 'agy-console-muted', CONSOLE_SESSION_POLICY_SAVING_TEXT),
      );
    }
    // 5 秒原地二次确认风险条：只在等待第 2 击时渲染，绝不使用 window.confirm。
    if (statelessArmedUntil > nowMs()) {
      const confirm = createNode(doc, 'div', 'agy-console-risk-note');
      confirm.setAttribute('data-confirm-stateless', 'true');
      confirm.setAttribute('role', 'alert');
      confirm.append(
        createNode(doc, 'span', 'agy-console-risk-text', CONSOLE_STATELESS_CONFIRM_TEXT),
      );
      content.append(confirm);
    }
    return card;
  };

  /* ---------------- Batch 2：长对话预设保活 ---------------- */

  /** 按当前模式与草稿值渲染多行文本框 / 间隔输入框 / 说明（含编辑保护）。 */
  const enterKeepAliveDraft = (patch: Partial<AcpKeepAliveConfig>): void => {
    const base = currentKeepAlive();
    keepAliveDraft = normalizeAcpKeepAliveConfig({ ...base, ...patch });
    keepAliveNotice = null;
  };


  /**
   * 点击保活三档分段按钮。
   *
   * - `off`：保持用户已填过的 `customText`，直接保存（不清空草稿）；
   * - `custom` / `full_preset`：只更新本地草稿并展开对应输入区，
   *   由「保存保活设置」按钮显式提交（切入时给出建议间隔）。
   */
  const onPickKeepAliveMode = (next: AcpKeepAliveMode): void => {
    if (disposed || keepAliveSaving) return;
    const mode: AcpKeepAliveMode =
      next === 'custom' || next === 'full_preset' ? next : 'off';
    const base = currentKeepAlive();
    if (mode === 'off') {
      // 关闭：直接保存，且保留已填过的 customText 方便日后切回。
      keepAliveDraft = null;
      keepAliveEditing = false;
      void saveKeepAlive({ ...base, mode: 'off' });
      return;
    }
    if (base.mode === mode) return;
    // 已有自定义间隔则保留，未动过才给建议值。
    const customised =
      base.intervalTurns !== ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS &&
      base.intervalTurns > 0;
    const suggested =
      mode === 'custom'
        ? CONSOLE_KEEP_ALIVE_CUSTOM_SUGGEST_INTERVAL
        : CONSOLE_KEEP_ALIVE_FULL_PRESET_SUGGEST_INTERVAL;
    keepAliveDraft = normalizeAcpKeepAliveConfig({
      ...base,
      mode,
      intervalTurns: customised ? base.intervalTurns : suggested,
    });
    keepAliveNotice = null;
    render();
  };

  /**
   * 提交一次保活配置（显式点击「保存保活设置」或点击「关闭」档）。
   *
   * @param config 本次要提交的保活配置。
   * @param feedback `true`（缺省）时按人类点击的常规口径渲染轻反馈与 toast；
   *   内部流程（例如「⚡ 立刻保活」的草稿自动保存）传 `false`，
   *   由调用方自己决定提示文案，避免把「已保存」误报成预约结果。
   * @returns 是否保存成功（`true` 表示服务端回执已落定本地配置）。
   *
   * 失败一律回到原状态并给出可读提示，绝不留下与服务端不一致的幻觉状态。
   */
  const saveKeepAlive = async (
    config: AcpKeepAliveConfig,
    feedback = true,
  ): Promise<boolean> => {
    if (disposed || keepAliveSaving) return false;
    const previous = keepAliveSaved;
    const next = normalizeAcpKeepAliveConfig(config);
    keepAliveSaving = true;
    keepAliveNotice = null;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({ acpKeepAlive: next });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          errorMessage = /[一-龥]/.test(rawMessage) ? rawMessage : '';
        } else {
          keepAliveSaved = normalizeAcpKeepAliveConfig(result.acpKeepAlive ?? next);
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return false;
    keepAliveSaving = false;
    if (failed) {
      // 失败：回滚服务端已生效配置，但**保留本次尝试的内容为草稿**，
      // 绝不让人类刚输入的多行文本随一次失败悄悄蒸发。
      keepAliveSaved = previous;
      keepAliveDraft = next;
      if (feedback) {
        keepAliveNotice = {
          tone: 'error',
          text: errorMessage || CONSOLE_KEEP_ALIVE_SAVE_FAILED_TEXT,
        };
        toast(keepAliveNotice.text);
        render();
      }
      return false;
    }
    // 保存成功：清空草稿（以服务端回执为准）。
    keepAliveDraft = null;
    keepAliveEditing = false;
    if (feedback) {
      // 显式保存才给「已保存」轻反馈；内部自动保存交由调用方提示。
      keepAliveNotice = { tone: 'ok', text: CONSOLE_KEEP_ALIVE_SAVED_TEXT };
      render();
    }
    return true;
  };

  /* ---------------- ⚡ 立刻保活（一次性下轮保活）交互流 ---------------- */

  /** 当前草稿与已保存配置是否存在未保存差异（决定是否需要先自动保存）。 */
  const hasUnsavedKeepAliveDraft = (): boolean =>
    !keepAliveConfigsEqual(currentKeepAlive(), keepAliveSaved);

  /**
   * 直接落一次轻反馈（写进卡片正文 + 走同一条 toast 通道）。
   *
   * 红线：绝不使用 `window.alert/confirm/prompt`，全部走 `textContent`。
   */
  const setKeepAliveNowNotice = (tone: 'ok' | 'error', text: string): void => {
    keepAliveNowNotice = { tone, text };
  };

  /** 读取当前的一次性轻反馈（走函数读取可避免控制流分析把变量收窄成 never）。 */
  const keepAliveNowNoticeState = (): { tone: 'ok' | 'error'; text: string } | null =>
    keepAliveNowNotice;

  /**
   * 自动保存当前保活草稿（仅在有未保存差异时触发）。
   *
   * 直接复用既有的 {@link saveKeepAlive}（`feedback = false`）：保存成功的草稿
   * 落定、失败回滚与草稿保留等语义全部与人类显式点击「保存保活设置」逐字一致。
   *
   * @returns `true` 表示草稿与已保存配置一致（无需保存 / 保存成功），可以继续预约。
   */
  const autoSaveKeepAliveDraft = async (): Promise<boolean> => {
    if (!hasUnsavedKeepAliveDraft()) return true;
    if (!client) {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT);
      return false;
    }
    const saved = await saveKeepAlive(currentKeepAlive(), false);
    if (disposed) return false;
    if (!saved) {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT);
    }
    return saved;
  };

  /** 取消已预约的「下一轮立刻保活」。 */
  const cancelKeepAliveNow = async (): Promise<void> => {
    if (!client && typeof options.triggerAcpKeepAliveNow !== 'function') {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_CANCEL_FAILED_TEXT);
      render();
      return;
    }
    keepAliveNowBusy = true;
    keepAliveNowNotice = null;
    render();
    let response: AcpKeepAliveNowResponse | null = null;
    let thrown = false;
    try {
      const chatKey = resolveKeepAliveChatKey();
      response = await requestKeepAliveNow({
        ...(chatKey ? { chatKey } : {}),
        cancel: true,
      });
    } catch {
      thrown = true;
    }
    if (disposed) return;
    keepAliveNowBusy = false;
    // 取消一旦被服务端确认（或本来就是未预约），预约态必须立刻归零。
    if (!thrown && response && response.ok === true) {
      keepAlivePendingOnce = response.pending === true;
      setKeepAliveNowNotice('ok', CONSOLE_KEEP_ALIVE_NOW_CANCELLED_NOTICE);
      render();
      return;
    }
    const text = pickKeepAliveNowErrorText(
      response,
      CONSOLE_KEEP_ALIVE_NOW_CANCEL_FAILED_TEXT,
    );
    setKeepAliveNowNotice('error', text);
    render();
    toast(text);
  };

  /**
   * 预约「下一轮立刻保活」。
   *
   * 完整交互流（零 `window.alert/confirm/prompt`）：
   * 1. `custom` 档文本为空 → 就地阻断，绝不发任何网络请求；
   * 2. 草稿未保存 → 先自动保存，失败即中止；
   * 3. `off` 档 → 附带 `modeOverride: 'full_preset'` 做一次性救援，
   *    **绝不把定期保活模式改成开启**；
   * 4. 成功后乐观更新 `keepAlivePendingOnce = true` 并切高亮态，
   *    失败则回滚可点击态并回显脱敏错误。
   */
  const armKeepAliveNow = async (): Promise<void> => {
    const draft = currentKeepAlive();
    // 1) 空文本硬阻断：一个字节都不发出去。
    if (draft.mode === 'custom' && draft.customText.trim() === '') {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_EMPTY_CUSTOM_TEXT);
      render();
      return;
    }
    if (!client && typeof options.triggerAcpKeepAliveNow !== 'function') {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT);
      render();
      return;
    }
    keepAliveNowBusy = true;
    keepAliveNowNotice = null;
    render();

    // 2) 未保存草稿：先自动保存一次完整配置，失败则中止预约。
    const saved = await autoSaveKeepAliveDraft();
    if (disposed) return;
    if (!saved) {
      keepAliveNowBusy = false;
      // autoSaveKeepAliveDraft 已经把可读失败原因写进卡片轻反馈，
      // 这里只负责恢复按钮可点击态并同步一条 toast。
      const current = keepAliveNowNoticeState();
      const text = current?.text ?? CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT;
      setKeepAliveNowNotice('error', text);
      render();
      toast(text);
      return;
    }

    // 3) 真正发起预约（`off` 档走一次性 full_preset 救援）。
    const chatKey = resolveKeepAliveChatKey();
    const request: AcpKeepAliveNowRequest = {
      ...(chatKey ? { chatKey } : {}),
      ...(draft.mode === 'off' ? { modeOverride: 'full_preset' as const } : {}),
    };
    let response: AcpKeepAliveNowResponse | null = null;
    let thrown = false;
    try {
      response = await requestKeepAliveNow(request);
    } catch {
      thrown = true;
    }
    if (disposed) return;
    keepAliveNowBusy = false;

    const ok = !thrown && response !== null && response.ok === true;
    if (ok) {
      keepAlivePendingOnce = response!.pending === true;
      setKeepAliveNowNotice(
        'ok',
        response!.pending === true
          ? CONSOLE_KEEP_ALIVE_NOW_PENDING_NOTICE
          : CONSOLE_KEEP_ALIVE_NOW_CANCELLED_NOTICE,
      );
      render();
      return;
    }
    // 失败：预约态绝不乐观点亮，按钮恢复可点击态并回显脱敏错误。
    const text = pickKeepAliveNowErrorText(response, CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT);
    setKeepAliveNowNotice('error', text);
    render();
    toast(text);
  };

  /** 「⚡ 立刻保活」按钮点击入口：已预约即取消，未预约即预约。 */
  const onKeepAliveNowClick = (): void => {
    if (disposed || keepAliveNowBusy || keepAliveSaving) return;
    if (keepAlivePendingOnce) {
      void cancelKeepAliveNow();
      return;
    }
    void armKeepAliveNow();
  };

  const renderKeepAliveCard = (): HTMLElement => {
    const { card, content } = sectionCard(CONSOLE_KEEP_ALIVE_CARD_TITLE);
    const view = currentKeepAlive();

    /**
     * 「⚡ 立刻保活」按钮 + 说明。
     *
     * 说明**恒在**渲染（`off` 档同样可见），保证人类在任何档位都能看到
     * 「这次点击到底会发生什么」，且绝不改动定期保活配置。
     */
    const renderKeepAliveNow = (host?: HTMLElement): void => {
      // 与「保存保活设置」同处一条操作行；`off` 档没有保存按钮时自建一条。
      const nowActions = host ?? createNode(doc, 'div', 'agy-console-card-actions');
      const nowButton = createButton(doc, CONSOLE_KEEP_ALIVE_NOW_CLASS, '');
      nowButton.id = CONSOLE_KEEP_ALIVE_NOW_ID;
      nowButton.dataset.agyAction = CONSOLE_KEEP_ALIVE_NOW_ACTION;
      const pending = keepAlivePendingOnce === true;
      nowButton.classList.toggle(
        CONSOLE_KEEP_ALIVE_NOW_PENDING_CLASS,
        pending,
      );
      nowButton.classList.toggle(CONSOLE_KEEP_ALIVE_NOW_ARMED_CLASS, pending);
      nowButton.dataset.state = keepAliveNowBusy
        ? 'busy'
        : pending
          ? 'pending'
          : 'idle';
      nowButton.setAttribute('aria-pressed', pending ? 'true' : 'false');
      if (keepAliveNowBusy) {
        nowButton.textContent = CONSOLE_KEEP_ALIVE_NOW_BUSY_TEXT;
        nowButton.setAttribute('aria-busy', 'true');
      } else {
        nowButton.textContent = pending
          ? CONSOLE_KEEP_ALIVE_NOW_PENDING_TEXT
          : CONSOLE_KEEP_ALIVE_NOW_TEXT;
        nowButton.removeAttribute('aria-busy');
      }
      nowButton.disabled = keepAliveNowBusy || keepAliveSaving;
      nowButton.title = pending
        ? CONSOLE_KEEP_ALIVE_NOW_CANCELLED_NOTICE
        : formatKeepAliveNowDescription(view.mode);
      nowButton.addEventListener('click', () => onKeepAliveNowClick());
      nowActions.append(nowButton);
      if (!host) content.append(nowActions);
      content.append(
        createNode(
          doc,
          'p',
          'agy-console-muted agy-console-keepalive-now-desc',
          formatKeepAliveNowDescription(view.mode),
        ),
      );
      if (keepAliveNowNotice) {
        content.append(
          createNode(
            doc,
            'p',
            keepAliveNowNotice.tone === 'ok' ? 'agy-console-ok' : 'agy-console-error',
            keepAliveNowNotice.text,
          ),
        );
      }
    };

    const group = createNode(doc, 'div', 'agy-console-segmented agy-console-keepalive-group');
    group.setAttribute('role', 'group');
    for (const item of CONSOLE_KEEP_ALIVE_MODE_LABELS) {
      const active = item.value === view.mode;
      const button = createButton(
        doc,
        'agy-console-segment' + (active ? ' is-active' : ''),
        item.label,
      );
      button.dataset.agyAction = CONSOLE_KEEP_ALIVE_MODE_ACTION;
      button.dataset.mode = item.value;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.disabled = keepAliveSaving;
      button.addEventListener('click', () => onPickKeepAliveMode(item.value));
      group.append(button);
    }
    content.append(group);

    if (view.mode === 'off') {
      content.append(
        createNode(doc, 'p', 'agy-console-option-desc', CONSOLE_KEEP_ALIVE_EMPTY_TEXT_HINT),
      );
      // `off` 档同样提供「⚡ 立刻保活」：一次性完整预设救援，
      // 绝不把定期保活配置改成开启（说明文案已明确写清）。
      renderKeepAliveNow();
      return card;
    }

    // 间隔设置行：每隔 [ N ] 轮增量刷新
    const intervalRow = createNode(doc, 'div', 'agy-console-keepalive-interval-row');
    intervalRow.append(
      createNode(doc, 'span', 'agy-console-keepalive-label', CONSOLE_KEEP_ALIVE_INTERVAL_PREFIX),
    );
    const intervalInput = createNode(doc, 'input', CONSOLE_KEEP_ALIVE_INTERVAL_CLASS);
    intervalInput.type = 'number';
    intervalInput.min = String(ACP_KEEP_ALIVE_INTERVAL_MIN);
    intervalInput.max = String(ACP_KEEP_ALIVE_INTERVAL_MAX);
    intervalInput.step = '1';
    intervalInput.value = String(view.intervalTurns);
    intervalInput.disabled = keepAliveSaving;
    intervalInput.setAttribute('aria-label', CONSOLE_KEEP_ALIVE_INTERVAL_LABEL);
    intervalInput.addEventListener('focus', () => {
      keepAliveEditing = true;
    });
    intervalInput.addEventListener('blur', () => {
      keepAliveEditing = false;
    });
    intervalInput.addEventListener('change', () => {
      const parsed = clampAcpKeepAliveIntervalTurns(intervalInput.value);
      // 非法 / 越界输入立刻就地回写夹取后的值，绝不留一个脏数字在框里。
      intervalInput.value = String(parsed);
      enterKeepAliveDraft({ intervalTurns: parsed });
      if (opened) render();
    });
    intervalRow.append(
      intervalInput,
      createNode(doc, 'span', 'agy-console-keepalive-label', CONSOLE_KEEP_ALIVE_INTERVAL_SUFFIX),
    );
    content.append(intervalRow);
    keepAliveIntervalNode = intervalInput;

    if (view.mode === 'custom') {
      // 多行文本框：**绝不预填任何默认规则**，一律由用户自填。
      const textarea = createNode(doc, 'textarea', CONSOLE_KEEP_ALIVE_TEXTAREA_CLASS);
      textarea.rows = 4;
      textarea.value = view.customText;
      textarea.placeholder = CONSOLE_KEEP_ALIVE_TEXTAREA_PLACEHOLDER;
      textarea.disabled = keepAliveSaving;
      textarea.setAttribute('aria-label', CONSOLE_KEEP_ALIVE_CARD_TITLE);
      const counter = createNode(
        doc,
        'span',
        'agy-console-keepalive-counter',
        formatKeepAliveCounter(view.customText.length),
      );
      textarea.addEventListener('focus', () => {
        keepAliveEditing = true;
      });
      textarea.addEventListener('blur', () => {
        keepAliveEditing = false;
      });
      textarea.addEventListener('input', () => {
        const raw = String(textarea.value ?? '');
        const clipped = raw.slice(0, CONSOLE_KEEP_ALIVE_TEXT_MAX_LENGTH);
        if (clipped !== raw) textarea.value = clipped;
        enterKeepAliveDraft({ customText: clipped });
        if (keepAliveCounterNode) {
          keepAliveCounterNode.textContent = formatKeepAliveCounter(clipped.length);
        }
      });
      content.append(textarea, counter);
      keepAliveTextareaNode = textarea;
      keepAliveCounterNode = counter;
      content.append(
        createNode(doc, 'p', 'agy-console-muted', CONSOLE_KEEP_ALIVE_EMPTY_TEXT_HINT),
      );
    } else {
      content.append(
        createNode(
          doc,
          'p',
          'agy-console-option-desc',
          CONSOLE_KEEP_ALIVE_FULL_PRESET_DESCRIPTION,
        ),
      );
    }

    // 显式保存按钮 + 一次性轻反馈。
    const actions = createNode(doc, 'div', 'agy-console-card-actions');
    const save = createButton(
      doc,
      'agy-console-btn agy-console-keepalive-save',
      keepAliveSaving ? CONSOLE_KEEP_ALIVE_SAVING_TEXT : CONSOLE_KEEP_ALIVE_SAVE_TEXT,
    );
    save.setAttribute('data-agy-action', CONSOLE_KEEP_ALIVE_SAVE_ACTION);
    save.disabled = keepAliveSaving;
    save.addEventListener('click', () => {
      if (disposed || keepAliveSaving) return;
      void saveKeepAlive(currentKeepAlive());
    });
    actions.append(save);
    // 「⚡ 立刻保活」与「保存保活设置」并排落在同一条操作行。
    renderKeepAliveNow(actions);
    content.append(actions);
    if (keepAliveNotice) {
      content.append(
        createNode(
          doc,
          keepAliveNotice.tone === 'ok' ? 'p' : 'p',
          keepAliveNotice.tone === 'ok' ? 'agy-console-ok' : 'agy-console-error',
          keepAliveNotice.text,
        ),
      );
    }
    return card;
  };

  const renderControlTab = (): void => {
    restartButton = null;
    clearButton = null;
    keepAliveTextareaNode = null;
    keepAliveIntervalNode = null;
    keepAliveCounterNode = null;
    body.append(
      renderSessionCard(),
      renderAuthCard(),
      renderEngineModeCard(),
      renderPrefillCompatCard(),
      renderSessionPolicyCard(),
      renderKeepAliveCard(),
      renderServiceCard(),
      renderNoticeCard(),
    );
    paintConfirmButtons();
  };

  /**
   * 「Debug 详细诊断日志」开关行（工具区首行，默认关闭）。
   *
   * 用原生 checkbox 承载真实状态（`checked` 即服务端回执值），
   * 动态文案一律走 `textContent`，绝不拼接任何 HTML 字符串。
   */
  function renderLogDebugToggle(): HTMLElement {
    const row = createNode(doc, 'div', 'agy-console-log-debug-toggle');
    row.append(
      createNode(doc, 'span', 'agy-console-log-debug-label', CONSOLE_LOG_DEBUG_TOGGLE_TEXT),
      createNode(doc, 'span', 'agy-console-log-debug-hint', CONSOLE_LOG_DEBUG_TOGGLE_HINT),
    );
    row.dataset.enabled = debugEnabled ? 'true' : 'false';
    if (debugToggling) row.setAttribute('aria-busy', 'true');

    const label = createNode(doc, 'label', 'agy-console-switch');
    if (debugToggling) label.title = CONSOLE_LOG_DEBUG_TOGGLE_BUSY_TEXT;
    const input = createNode(doc, 'input', 'agy-console-switch-input');
    input.type = 'checkbox';
    input.checked = debugEnabled;
    input.disabled = debugToggling;
    input.setAttribute('data-agy-action', 'log-debug-toggle');
    input.setAttribute(
      'aria-label',
      CONSOLE_LOG_DEBUG_TOGGLE_TEXT + '（' + CONSOLE_LOG_DEBUG_TOGGLE_HINT + '）',
    );
    input.addEventListener('change', () => {
      if (disposed || debugToggling) return;
      const next = Boolean((input as unknown as { checked?: boolean }).checked);
      void toggleDebugLog(next);
    });
    label.append(input, createNode(doc, 'span', 'agy-console-switch-track'));
    row.append(label);
    return row;
  }

  /** 「诊断日志」Tab：工具条（Debug 开关 + 级别筛选 + 刷新 / 复制报告 / 清空）+ 条目列表。 */
  function renderLogsTab(): void {
    const toolbar = createNode(doc, 'div', 'agy-console-log-toolbar');
    toolbar.append(renderLogDebugToggle());

    const filterGroup = createNode(doc, 'div', 'agy-console-pill-group agy-console-log-filters');
    filterGroup.setAttribute('role', 'group');
    for (const value of ['all', 'warn', 'error', 'debug'] as ConsoleLogLevelFilter[]) {
      const button = createButton(
        doc,
        'agy-console-pill' + (value === logLevelFilter ? ' is-active' : ''),
        CONSOLE_LOG_FILTER_LABELS[value],
      );
      button.dataset.value = value;
      button.setAttribute('aria-pressed', value === logLevelFilter ? 'true' : 'false');
      button.setAttribute('data-agy-action', 'log-filter');
      button.addEventListener('click', () => {
        if (disposed) return;
        const next = normalizeLogLevelFilter(value);
        if (next === logLevelFilter) return;
        logLevelFilter = next;
        // 切换筛选：只发这一条按需请求（绝不轮询）；无客户端时仅就地重绘高亮。
        if (client && typeof client.getAcpLogs === 'function') void loadLogs();
        else render();
      });
      filterGroup.append(button);
    }
    toolbar.append(filterGroup);

    const actions = createNode(doc, 'div', 'agy-console-log-actions');
    const refreshBtn = createButton(doc, 'agy-console-btn agy-console-log-refresh', CONSOLE_LOG_REFRESH_TEXT);
    refreshBtn.setAttribute('data-agy-action', 'log-refresh');
    refreshBtn.disabled = logsLoading;
    refreshBtn.addEventListener('click', () => {
      if (disposed || logsLoading) return;
      void loadLogs();
    });
    const copyBtn = createButton(
      doc,
      'agy-console-btn agy-console-log-copy',
      logsCopying ? CONSOLE_LOG_COPY_BUSY_TEXT : CONSOLE_LOG_COPY_TEXT,
    );
    copyBtn.setAttribute('data-agy-action', 'log-copy');
    copyBtn.disabled = logsCopying;
    copyBtn.addEventListener('click', () => {
      if (disposed || logsCopying) return;
      void copyLogsReport();
    });
    const clearBtn = createButton(
      doc,
      'agy-console-btn agy-console-log-clear',
      logsClearing ? CONSOLE_LOG_CLEAR_BUSY_TEXT : CONSOLE_LOG_CLEAR_TEXT,
    );
    clearBtn.setAttribute('data-agy-action', 'log-clear');
    clearBtn.disabled = logsClearing;
    clearBtn.addEventListener('click', () => {
      if (disposed || logsClearing) return;
      void clearLogs();
    });
    actions.append(refreshBtn, copyBtn, clearBtn);
    toolbar.append(actions);
    body.append(toolbar);

    const entries = visibleLogEntries();
    if (entries.length === 0) {
      body.append(
        createNode(
          doc,
          'p',
          'agy-console-hint agy-console-log-empty',
          logsLoading ? CONSOLE_LOG_LOADING_TEXT : CONSOLE_LOG_EMPTY_TEXT,
        ),
      );
      return;
    }

    const list = createNode(doc, 'div', 'agy-console-log-list');
    list.setAttribute('role', 'list');
    for (const entry of entries) {
      const item = renderLogItem(entry);
      item.setAttribute('role', 'listitem');
      list.append(item);
    }
    body.append(list);
    // 本 Tab 零定时器：只在切到该 Tab、点击「刷新」、切换筛选与「清空」后按需请求。
  }
  /* ---------------- 总渲染 ---------------- */

  const render = (renderOptions?: { resetScroll?: boolean }): void => {
    if (disposed) return;
    const prevScrollTop =
      Number((body as unknown as { scrollTop?: number }).scrollTop) || 0;
    restartButton = null;
    clearButton = null;
    quotaRefreshButton = null;
    quotaRefreshButtons = [];
    accountQuotaRefreshButtons = [];
    accountRefreshButtons = [];
    quotaCooldownHints = [];
    accountCooldownHints = [];
    authCardNode = null;
    authCodeNode = null;
    rankCardHost = null;
    rankKindGroup = null;
    rankSortGroup = null;

    for (const [tab, button] of tabButtons) {
      const active = tab === activeTab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.dataset.active = active ? 'true' : 'false';
    }

    body.replaceChildren();
    body.dataset.tab = activeTab;
    if (activeTab === 'usage') renderUsageTab();
    else if (activeTab === 'details') renderDetailsTab();
    else if (activeTab === 'control') renderControlTab();
    else renderLogsTab();

    if (
      (activeTab === 'usage' && usageLoading) ||
      (activeTab === 'details' && detailsLoading)
    ) {
      body.classList.add('is-loading');
    } else {
      body.classList.remove('is-loading');
    }

    // 同 Tab 内重绘保留滚动位置；只有切 Tab / 首次打开才归零。
    body.scrollTop = renderOptions?.resetScroll ? 0 : prevScrollTop;

    // 重绘后节点引用已换新：就地同步按钮的加载态与冷却短提示（零请求、零倒计时）。
    paintQuotaButton();
    paintAccountBusy();
    paintCooldownHints();
  };

  /* ---------------- 打开 / 关闭 / 切换 ---------------- */

  /**
   * 记录当前正在编辑的保活输入区（重绘前调用）。
   *
   * 返回 null 表示焦点不在保活草稿上，无需任何恢复动作。
   */
  const captureEditingFocus = (): 'textarea' | 'interval' | null => {
    try {
      const active = (doc.activeElement ?? null) as HTMLElement | null;
      if (!active) return null;
      if (keepAliveTextareaNode && active === (keepAliveTextareaNode as unknown)) {
        return 'textarea';
      }
      if (keepAliveIntervalNode && active === (keepAliveIntervalNode as unknown)) {
        return 'interval';
      }
      return null;
    } catch {
      return null;
    }
  };

  /**
   * 重绘后把焦点还回对应的保活输入区（并把光标复位到末尾）。
   *
   * 红线：只做本地 DOM 聚焦与光标复位，绝不触发任何请求、绝不改动草稿内容。
   */
  const restoreEditingFocus = (kind: 'textarea' | 'interval' | null): void => {
    if (!kind) return;
    try {
      const target =
        kind === 'textarea'
          ? (keepAliveTextareaNode as unknown as HTMLElement | null)
          : (keepAliveIntervalNode as unknown as HTMLElement | null);
      if (!target) return;
      (target as unknown as { focus?: () => void }).focus?.();
      const selectable = target as unknown as {
        setSelectionRange?: (start: number, end: number) => void;
        value?: unknown;
      };
      if (kind === 'textarea' && typeof selectable.setSelectionRange === 'function') {
        const length = String(selectable.value ?? '').length;
        selectable.setSelectionRange(length, length);
      }
    } catch {
      // 聚焦失败绝不打断主链路。
    }
  };

  /**
   * 当前焦点是否停在控制台内「正在输入且已有内容」的可编辑控件上。
   *
   * 这类情形下按 Esc 一律只 `blur()`（放弃本次按键的关闭语义），
   * 绝不让人类辛辛苦苦粘贴进来的授权码 / 筛选词随窗口一起消失。
   */
  const shouldProtectDraftFocus = (): boolean => {
    try {
      const active = (doc.activeElement ?? null) as HTMLElement | null;
      if (!active || !modal.contains(active as unknown as Node)) return false;
      const tag = String(active.tagName ?? '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
      // 选择框没有「草稿」概念（选完即生效），一律放行关闭。
      if (tag === 'SELECT') return false;
      const value = String((active as HTMLInputElement).value ?? '');
      const hasContent = value.trim().length > 0;
      // Batch 2：控制中心的保活草稿输入区（多行文本框 / 间隔输入框）只要持焦，
      // 第一次 Esc 一律只失焦，绝不因为「还没打字」就把整个控制台一并关掉。
      if (active === (keepAliveTextareaNode as unknown) || active === (keepAliveIntervalNode as unknown)) {
        return true;
      }
      const isEditing =
        typeof (active as unknown as { setSelectionRange?: unknown }).setSelectionRange ===
          'function' && hasContent;
      return hasContent || isEditing;
    } catch {
      // 任何环境异常都不影响关闭主链路。
      return false;
    }
  };

  /** Esc 优先放弃草稿焦点：只收起输入态，绝不关闭弹窗、绝不丢内容。 */
  const blurActiveDraft = (): boolean => {
    try {
      const active = (doc.activeElement ?? null) as HTMLElement | null;
      if (!active || typeof active.blur !== 'function') return false;
      active.blur();
      return true;
    } catch {
      return false;
    }
  };

  const onDocumentKeyDown = (event: Event): void => {
    const key = (event as KeyboardEvent).key;
    if (key !== 'Escape' && key !== 'Esc') return;
    if (!opened) return;
    // 收边态下 Esc 绝不关闭：边缘标签必须一直停靠到人类主动展开为止。
    if (docked) return;
    // 焦点保护：正在输入且有内容时，第一次 Esc 只失焦（保留草稿），
    // 再按一次（此时焦点已不在输入框上）才真正关闭弹窗。
    if (shouldProtectDraftFocus() && blurActiveDraft()) {
      try {
        event.preventDefault?.();
      } catch {
        // 合成事件缺少 preventDefault 时忽略。
      }
      return;
    }
    close();
  };

  const open = (initialTab?: ConsoleTab): void => {
    if (disposed) return;
    // 收边态下再点「控制台」：先展开悬浮窗，而不是立刻关闭。
    if (docked) undock();
    activeTab = normalizeTab(initialTab ?? activeTab);
    opened = true;
    backdrop.classList.remove('agy-hidden');
    backdrop.dataset.open = 'true';
    backdrop.dataset.docked = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.open = 'true';
    modal.dataset.docked = 'false';
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    ensureInitialPosition();
    doc.addEventListener('keydown', onDocumentKeyDown);
    render({ resetScroll: true });
    paintQuotaButton();
    paintAccountBusy();
    // 仅在打开弹窗时单次请求当前 Tab 对应数据（绝不轮询）。
    if (activeTab === 'usage') void loadUsage(period);
    if (activeTab === 'details') void loadDetails(detailsPeriod);
    // 控制中心：同样只在真正打开时单次拉取网页登录与局域网状态（绝不后台轮询）。
    if (activeTab === 'control') {
      void loadAuthStatus();
      void loadLanAccessStatus();
    }
    // 诊断日志：只在真正打开且停在该 Tab 时单次拉取（绝不后台轮询）。
    if (activeTab === 'logs') void loadLogs();
  };

  const close = (): void => {
    if (!opened) return;
    opened = false;
    docked = false;
    backdrop.classList.add('agy-hidden');
    backdrop.dataset.open = 'false';
    backdrop.dataset.docked = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.open = 'false';
    modal.dataset.docked = 'false';
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    doc.removeEventListener('keydown', onDocumentKeyDown);
    restartArmedUntil = 0;
    clearArmedUntil = 0;
    lanWizardMode = 'closed';
    lanPasswordDraft = '';
    // 关窗即取消「每轮无状态」的确认态：绝不让武装窗口跨窗口残留。
    clearStatelessConfirm();
    keepAliveEditing = false;
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    // 定点清理重启看门狗：**仅当并未处于重启等待中**（restarting === false）时
    // 才取消。重启进行中关闭弹窗时看门狗必须继续跑完，这样才能在 SSE 重连
    // 收不到新 HELLO 时给出「服务重连超时」提示；重开后 notifyServiceRestarted
    // 或看门狗自身的到期回调都会把 restarting 复位。
    if (restartWatchdog !== null && !restarting) {
      clearTimeout(restartWatchdog);
      restartWatchdog = null;
    }
    // 关窗即彻底清理冷却短提示的定时器并隐藏提示，绝不留悬挂回调。
    hideCooldownHints('quota');
    hideCooldownHints('account');
  };

  const setTab = (tab: ConsoleTab): void => {
    const next = normalizeTab(tab);
    if (activeTab === next) {
      // 同一个 Tab 内点击：保留滚动位置原地重绘。
      render();
      return;
    }
    activeTab = next;
    modeConfirmExpanded = false;
    // 只有真正跨 Tab 切换才把滚动位置归零。
    render({ resetScroll: true });
    // 切换 Tab 时单次按需请求对应数据（绝不轮询）。
    if (next === 'usage') void loadUsage(period);
    if (next === 'details') void loadDetails(detailsPeriod);
    // 切到控制中心：单次拉取网页登录与局域网状态，绝不重复轮询。
    if (next === 'control') {
      void loadAuthStatus();
      void loadLanAccessStatus();
    }
    // 切到诊断日志：单次按需拉取，同样绝不重复轮询。
    if (next === 'logs') void loadLogs();
  };

  attach(closeButton as unknown as EventTargetLike, 'click', () => {
    close();
  });
  attach(dockButton as unknown as EventTargetLike, 'click', () => {
    dock();
  });
  attach(dockTab as unknown as EventTargetLike, 'click', () => {
    // 纵向拖动后松手的那一下不算点击，绝不误触发展开。
    if (dockDragged) {
      dockDragged = false;
      return;
    }
    undock();
  });
  // 非阻塞悬浮层：外层遮罩透明穿透，绝不因点击空白处误关弹窗。

  /* ---------------- 视口尺寸变化：竖屏转横屏瞬间自动收敛 ---------------- */

  /**
   * 视口尺寸变化后按新视口重算尺寸与位置。
   *
   * 手机竖屏转横屏时可用高度会骤降（例如 844x390），若不重算，
   * 已打开的弹窗会保持旧的大尺寸并越出屏幕边界。
   */
  const onViewportResize = (): void => {
    if (disposed || !opened || docked) return;
    applySize(
      currentWidth > 0 ? currentWidth : CONSOLE_MODAL_DEFAULT_WIDTH,
      currentHeight > 0 ? currentHeight : CONSOLE_MODAL_DEFAULT_HEIGHT,
    );
    if (hasPosition) applyPosition(currentLeft, currentTop);
  };
  attach(win as unknown as EventTargetLike, 'resize', onViewportResize);

  return {
    root: backdrop,
    open,
    close,
    dock,
    undock,
    isDocked: () => docked,
    toggle: (initialTab?: ConsoleTab) => {
      if (opened && !docked) close();
      else open(initialTab);
    },
    // 收边态下面板已隐藏：对外语义上不再算「打开」，
    // 外部状态栏再点「控制台」时 open() 会先展开，而不是立刻关闭。
    isOpen: () => opened && !docked,
    getActiveTab: () => activeTab,
    getActivePeriod: () => period,
    getDetailsPeriod: () => detailsPeriod,
    updateState: (patch: ConsoleModalStatePatch) => {
      if (!patch || typeof patch !== 'object') return;
      if (patch.engineMode === 'acp' || patch.engineMode === 'safe') {
        engineMode = patch.engineMode;
      }
      if (typeof patch.lockedByEnv === 'boolean') lockedByEnv = patch.lockedByEnv;
      if (typeof patch.canRestartService === 'boolean') {
        canRestartService = patch.canRestartService;
      }
      if (typeof patch.acpSessionId === 'string') {
        acpSessionId = patch.acpSessionId.trim();
      }
      if (typeof patch.bindingSummary === 'string') {
        bindingSummary = patch.bindingSummary.trim();
      }
      if ('contextUsage' in patch) {
        contextUsage = normalizeAcpContextUsage(patch.contextUsage);
      }
      if ('quota' in patch && patch.quota !== undefined) {
        quota = patch.quota;
      }
      if (typeof patch.statusText === 'string') statusText = patch.statusText.trim();
      if (typeof patch.selectedModel === 'string') selectedModel = patch.selectedModel.trim();
      if (typeof patch.compatAssistantPrefill === 'boolean') {
        compatAssistantPrefill = patch.compatAssistantPrefill;
      }
      if (patch.acpSessionPolicy !== undefined) {
        sessionPolicy = normalizeAcpSessionPolicy(patch.acpSessionPolicy);
      }
      // 编辑保护：用户正在输入保活草稿（或输入框持焦）时，后台 SSE 的推送
      // 绝不粗暴覆盖正在打字的草稿；草稿与服务端回执完全一致时顺手清空。
      if (patch.acpKeepAlive !== undefined) {
        const incoming = normalizeAcpKeepAliveConfig(patch.acpKeepAlive);
        keepAliveSaved = incoming;
        if (!keepAliveEditing && !keepAliveSaving && keepAliveDraft) {
          if (keepAliveConfigsEqual(keepAliveDraft, incoming)) keepAliveDraft = null;
        }
      }
      // ⚡ 立刻保活预约态：SSE 推送（`false ↔ true`）必须**即时**同步按钮，
      // 但不覆盖正在进行的本地请求（请求回执自己会落定最终态）。
      if (typeof patch.keepAlivePendingOnce === 'boolean' && !keepAliveNowBusy) {
        keepAlivePendingOnce = patch.keepAlivePendingOnce;
      }
      if (typeof patch.keepAliveChatKey === 'string') {
        keepAliveChatKey = patch.keepAliveChatKey.trim();
      }
      if (typeof patch.currentSessionId === 'string') {
        currentSessionId = patch.currentSessionId.trim();
      }
      if (typeof patch.accountLabel === 'string') {
        accountLabel = patch.accountLabel.trim().slice(0, CONSOLE_ACCOUNT_LABEL_MAX_LENGTH);
        // 外部直接写入真实邮箱 = 明确的已登录证据；显式清空 = 明确未登录。
        // 两者都只在调用方**没有**显式下发 authenticated 时生效。
        //
        // #8 / W8 U-10：这里同样必须**每次按本次 patch 重新判定**，绝不能保留
        // 上一轮的 `authenticated = true`（否则未登录 mock 下会错误渲染成
        // 「已登录（未读到邮箱）」，正是 E2E 02 U-10 三连失败的根因）。
        if (typeof patch.authenticated !== 'boolean') authenticated = Boolean(accountLabel);
      }
      if (typeof patch.authenticated === 'boolean') {
        authenticated = patch.authenticated;
      } else if (!('accountLabel' in patch)) {
        // 既没下发邮箱也没下发布尔值：只在本次 patch 带额度且额度确实可用时
        // 才保留已登录证据，其余情况一律不改变既有状态（调用方未涉及账号）。
        if (patch.quota && patch.quota.available === true) authenticated = true;
      }
      if (typeof patch.accountRefreshCooldownSec === 'number') {
        syncAccountCooldown(patch.accountRefreshCooldownSec);
      }
      // 重绘会用全新节点替换旧树，正在编辑的输入框会被摘掉。
      // 必须先把草稿写回、重新聚焦到新节点上，绝不打断人类的输入。
      if (opened) {
        const restoreFocus = captureEditingFocus();
        render();
        restoreEditingFocus(restoreFocus);
      }
    },
    notifyServiceRestarted: () => {
      if (disposed) return;
      // 方案 A：仅在用户主动触发过「重启服务」（restarting === true）后收到重连 HELLO 才提示，
      // 普通首次加载、休眠唤醒、网络闪断重连一律静默，绝不误弹「服务已重启就绪」。
      if (!restarting) return;
      restarting = false;
      restartReady = true;
      modeConfirmExpanded = false;
      if (restartWatchdog !== null) {
        clearTimeout(restartWatchdog);
        restartWatchdog = null;
      }
      void loadLanAccessStatus();
      if (opened) render();
      toast(CONSOLE_RESTART_READY_TEXT);
    },
    refreshLogsIfVisible: () => {
      if (disposed || !opened) return;
      // 不在「诊断日志」Tab 时零额外请求：只提示，不打扰后端。
      if (activeTab !== 'logs') return;
      void loadLogs();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      detach(win as unknown as EventTargetLike, 'resize', onViewportResize);
      close();
      if (confirmTimer !== null) clearTimeout(confirmTimer);
      if (restartWatchdog !== null) clearTimeout(restartWatchdog);
      clearStatelessConfirm();
      confirmTimer = null;
      restartWatchdog = null;
      keepAliveDraft = null;
      keepAliveEditing = false;
      keepAliveNotice = null;
      keepAliveSaving = false;
      keepAliveNowBusy = false;
      keepAliveNowNotice = null;
      keepAliveTextareaNode = null;
      keepAliveIntervalNode = null;
      keepAliveCounterNode = null;
      // dispose 同样要彻底清掉冷却短提示的定时器并隐藏提示。
      hideCooldownHints('quota');
      hideCooldownHints('account');
      backdrop.remove();
    },
  };
}
