/**
 * 状态条纯逻辑：层数徽标文案与双向绑定唯一状态胶囊。
 *
 * 本模块零 DOM / 零网络依赖，便于在 Node 测试中完整覆盖：
 * - `formatLayerBadge` 统一「层数 · 装配模式 · 待全量同步 · 30 层水位」文案；
 * - `formatBoundTargetLabel` 把已绑定角色 / 聊天压成可读标签（完整保留酒馆聊天原名）；
 * - `formatBindingStatus` / `formatLayerBadge` 共同消费 `currentChatBinding`，
 *   在唯一状态胶囊里提示「此聊天已绑定其他 AGY 对话」等双向归属；
 * - `buildWidescreenUrl` 严格使用 URL hash 传递 conversationId，避免 jQuery UI
 *   tabs 因 query 误判远程地址而克隆整页（Step 11.2 铁律）；
 * - `formatConversationBadge` 给出归属会话短 ID 的展示判定；唯一状态胶囊在
 *   已绑定 / 已开启 / 自动暂停态追加 ` · #8位短ID`，未绑定或空会话自动省略，
 *   既能让用户看清这枚开关属于哪个会话，又不留残缺的 `#`。
 */
import type { CurrentChatBindingSummary } from './bridge-client.js';

/** 服务端下发的水位阈值缺省值：30 层温和提醒，不阻断任何回合。 */
export const DEFAULT_WATERLINE_THRESHOLD = 30;

/** 不一致暂停的兜底原因（服务端未下发 mismatchReason 时使用）。 */
export const DEFAULT_MISMATCH_REASON = '酒馆当前聊天与已绑定聊天不一致';

/** 装配模式：全量 / 增量。 */
export type LayerStatusMode = 'full' | 'incremental';

/** 层数徽标输入。 */
export interface LayerStatusInput {
  enabled: boolean;
  layerCount?: number;
  lastMode?: LayerStatusMode;
  forceFullNextTurn?: boolean;
  waterlineThreshold?: number;
  /** 是否因会话不一致被自动暂停（Step 13B）。 */
  pausedByMismatch?: boolean;
  /** 不一致暂停原因（纯文本）。 */
  mismatchReason?: string;
  /** 已绑定聊天 ID；显式空串表示「已开启但待首次绑定」。 */
  boundChatId?: string;
  /** 已绑定角色名（tooltip 展示）。 */
  boundCharacterName?: string;
  /** 当前面板是否为独立 Edge 窗口（仅影响关闭态 tooltip）。 */
  standaloneWindow?: boolean;
  /** 当前活跃 Antigravity 会话 ID（空串表示设置页）。 */
  activeConversationId?: string;
  /** 是否正处于 leaving 会话切换过渡窗（Step 13C）。 */
  switchingLeft?: boolean;
  /** Step 13D-Fix：酒馆当前打开聊天的反向绑定归属摘要。 */
  currentChatBinding?: CurrentChatBindingSummary;
  /** 当前绑定的 AGY 官方对话标题（读不到时为空串）。 */
  boundConversationTitle?: string;
  /** 本份状态是否来自局域网远程客户端视角。 */
  remoteLan?: boolean;
}

/* ------------------------------------------------------------------ *
 * 正向绑定目标短标签 / 反向聊天归属提示
 * ------------------------------------------------------------------ */

/** 欢迎页类暂停原因的识别（服务端 / 兜底文案均覆盖）。 */
const WELCOME_MISMATCH_PATTERN = /欢迎页|未打开|尚未打开/;

/**
 * 判断本次暂停是否因「酒馆停留在欢迎页」而非「打开了别的聊天」。
 *
 * 优先采信最新反向观测 `currentChatBinding.status`：
 * - `none`：欢迎页 / 尚未观测到已打开聊天 → 请打开；
 * - `unbound` / `bound_other` / `matched_current`：酒馆确实打开了某个聊天 → 应切回。
 *
 * 观测缺失时才回退 mismatchReason 文案，避免欢迎页被误判成「应切回」。
 */
export function isWelcomePagePause(input: {
  mismatchReason?: string;
  currentChatBinding?: CurrentChatBindingSummary | null;
}): boolean {
  // 任一信号指向欢迎页即按欢迎页处理（任务口径为「或」关系）：
  // - `none`：酒馆尚未打开任何聊天 → 只可能「请打开」；
  // - 原因文案含欢迎页 / 未打开：服务端 presence 可能滞后，但原因已明确。
  // 只有明确观测到打开了某个聊天且原因也非欢迎页时才判为「应切回」。
  if (input?.currentChatBinding?.status === 'none') return true;
  return WELCOME_MISMATCH_PATTERN.test(String(input?.mismatchReason ?? ''));
}

/**
 * 把已绑定角色名 / 聊天 ID 压成顶部状态栏可直接明文展示的标签（Step 13D-Fix2）。
 *
 * - 两项均空 → 空串（调用方据此回落旧文案）；
 * - 仅角色名 → 角色名；
 * - 仅聊天 ID → **原样完整返回**（酒馆聊天名是用户可改的真实名字，绝不截断压缩）；
 * - 两者都有 → 仅去掉重复的 `${角色名} - ` 前缀后拼成 `角色名 · 聊天原名`；
 *   去重后为空 / 与角色名相同则只保留角色名。
 *
 * 正文永不暴露完整聊天 ID：完整 ID 只进入 tooltip，符合用户「平时看不到编号」。
 */
export function formatBoundTargetLabel(
  characterName?: string,
  chatId?: string,
): string {
  const name = String(characterName ?? '').trim();
  const chat = String(chatId ?? '').trim();
  if (!name && !chat) return '';
  if (!name) return chat;
  if (!chat) return name;

  let displayChat = chat;
  const namePrefix = `${name} - `;
  if (displayChat.startsWith(namePrefix)) {
    displayChat = displayChat.slice(namePrefix.length).trim();
  }
  if (!displayChat || displayChat === name) return name;
  return `${name} · ${displayChat}`;
}

/** 反向归属 tooltip 最多列出的其他会话数（更多用「等共 N 个」）。 */
const OTHER_BINDING_MAX_IDS = 3;

/** 短会话 ID 长度：与 Launcher 日志口径一致（前 8 位）。 */
export const CONVERSATION_SHORT_ID_LENGTH = 8;

/**
 * 8 位短会话 ID（不带 `#` 前缀）。
 *
 * 只输出前 8 位，绝不下发完整会话 ID；空值 / 空白一律返回空串，
 * 调用方据此避免渲染残缺的 `#`。
 */
export function formatConversationShortId(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, CONVERSATION_SHORT_ID_LENGTH);
}

/** 反向归属 tooltip 使用的 8 位短会话 ID。 */
function shortConversationId(value: unknown): string {
  return formatConversationShortId(value);
}

/**
 * 当前绑定 AGY 对话的可读标签（标题 + 8 位短 ID）。
 *
 * - 标题与 ID 都有 → `埃瑟尔德大陆 (#4b496be7)`；
 * - 只有标题 → `埃瑟尔德大陆`（官方还没给 ID 时绝不渲染残缺的 `#`）；
 * - 只有 ID → `#4b496be7`（读不到标题时的优雅降级）；
 * - 都没有 → 空串，调用方据此省略整段文案。
 */
export function formatBoundConversationLabel(
  title?: string,
  conversationId?: string,
): string {
  const cleanTitle = String(title ?? '').trim();
  const shortId = formatConversationShortId(conversationId);
  if (cleanTitle && shortId) return `${cleanTitle} (#${shortId})`;
  if (cleanTitle) return cleanTitle;
  if (shortId) return `#${shortId}`;
  return '';
}

/**
 * 本机（`remoteLan !== true`）tooltip 末尾的温和补充句。
 *
 * 只在确实读到标题时追加；读不到标题一律返回空串，绝不用短 ID 凭空
 * 补出一段本机从未有过的新文案，保证既有 tooltip 契约逐字节兼容。
 */
function boundConversationNote(
  title: string,
  conversationId: string,
): string {
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle) return '';
  const label = formatBoundConversationLabel(cleanTitle, conversationId);
  return label ? `绑定对话：${label}。` : '';
}

/* ------------------------------------------------------------------ *
 * Step 17：桥接条归属会话短 ID 徽章
 * ------------------------------------------------------------------ */

/** 「仅控制本会话」的标准说明句（无方位词）。 */
export function formatConversationScopeHint(shortId: string): string {
  const id = String(shortId ?? '').trim();
  return id
    ? `此开关仅控制 AGY 会话 #${id}，不影响其他会话。`
    : '';
}

/** 唯一状态胶囊 tooltip 里的归属会话说明句（无方位词 / 无残缺 #）。 */
function conversationScopeHint(activeConversationId: unknown): string {
  return formatConversationScopeHint(
    formatConversationShortId(activeConversationId),
  );
}

/** 归属会话短 ID 展示视图（纯判定结果，供调用方决定是否渲染）。 */
export interface ConversationBadgeView {
  visible: boolean;
  /** 短 ID 文本（如 `#815c22cf`）；不可见时为空串。 */
  text: string;
  /** 说明句：此开关只作用于该 AGY 会话。 */
  title: string;
}

/** 归属会话短 ID 展示判定的纯输入。 */
export interface ConversationBadgeInput {
  /** 当前会话桥接是否开启。 */
  enabled?: boolean;
  /** 是否因会话不一致被自动暂停。 */
  pausedByMismatch?: boolean;
  /** 已绑定聊天 ID；非空表示已绑定态。 */
  boundChatId?: string;
  /** 当前活跃 AGY 会话 ID；空串表示设置页 / 未选中。 */
  activeConversationId?: string;
}

/**
 * 归属会话短 ID 的展示判定（Step 17）。
 *
 * 只有在「已绑定 / 已开启 / 自动暂停」态且存在活跃会话时才返回可见，
 * 未绑定或空会话一律不可见，绝不留下一枚残缺的 `#`。
 * 唯一状态胶囊正文里是否追加后缀由 {@link conversationScopeSuffix} 决定，
 * 两者口径完全一致。
 */
export function formatConversationBadge(
  input: ConversationBadgeInput,
): ConversationBadgeView {
  const shortId = formatConversationShortId(input?.activeConversationId);
  const boundChatId = String(input?.boundChatId ?? '').trim();
  const engaged =
    input?.enabled === true ||
    input?.pausedByMismatch === true ||
    boundChatId.length > 0;
  if (!shortId || !engaged) {
    return { visible: false, text: '', title: '' };
  }
  return {
    visible: true,
    text: `#${shortId}`,
    title: formatConversationScopeHint(shortId),
  };
}

/**
 * 格式化「其他 AGY 对话」的 tooltip 片段（Step 13D-Fix）。
 *
 * 前 3 个用 `#8位短ID` 展示，超过 3 个追加「等共 N 个」；正文绝不使用该片段。
 */
function formatOtherConversationIds(
  binding?: CurrentChatBindingSummary | null,
): string {
  const allIds = (binding?.otherConversationIds ?? [])
    .map((value) => shortConversationId(value))
    .filter(Boolean);
  const shownIds = allIds.slice(0, OTHER_BINDING_MAX_IDS);
  const otherCount = Number(binding?.otherCount);
  const total =
    Number.isFinite(otherCount) && otherCount > shownIds.length
      ? Math.trunc(otherCount)
      : allIds.length;
  let idsText = shownIds.map((id) => `#${id}`).join('、');
  if (idsText && total > shownIds.length) {
    idsText += ` 等共 ${total} 个`;
  }
  return idsText;
}

/** 其他 AGY 对话的首个短 ID（用于单句 tooltip 追述）。 */
function firstOtherConversationId(
  binding?: CurrentChatBindingSummary | null,
): string {
  const first = (binding?.otherConversationIds ?? []).find(
    (value) => String(value ?? '').trim().length > 0,
  );
  return shortConversationId(first);
}

/** 去掉服务端/兜底文案中的方位词，保证唯一胶囊口径统一。 */
function normalizeMismatchReason(reason: string): string {
  return String(reason ?? '')
    .replace(/左侧|右侧|左边|右边/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 「此聊天已绑定其他 AGY」的完整 tooltip 说明。 */
function boundOtherTitle(binding?: CurrentChatBindingSummary | null): string {
  const idsText = formatOtherConversationIds(binding);
  return (
    '当前 AGY 对话未绑定；此酒馆聊天已绑定到其他 AGY 对话' +
    (idsText ? `（${idsText}）` : '') +
    '。请切回原 AGY 对话继续，或点「开启桥接」改绑到当前。'
  );
}

/** 已关闭 / 暂停态追述「当前聊天已绑其他 AGY」的单句。 */
function boundOtherNote(binding?: CurrentChatBindingSummary | null): string {
  if (binding?.status !== 'bound_other') return '';
  const shortId = firstOtherConversationId(binding);
  return shortId
    ? `当前酒馆聊天已绑定到其他 AGY 对话（#${shortId}）。`
    : '当前酒馆聊天已绑定到其他 AGY 对话。';
}

/** 给 tooltip 追加当前活跃 AGY 会话的 8 位短 ID（如有）。 */
function currentConversationNote(
  binding?: CurrentChatBindingSummary | null,
): string {
  const shortId = shortConversationId(binding?.currentConversationId);
  return shortId ? `当前 AGY 对话（#${shortId}）。` : '';
}

/** 层数徽标视图（供状态条直接渲染）。 */
export interface LayerBadgeView {
  visible: boolean;
  text: string;
  title: string;
  pendingSync: boolean;
  highWaterline: boolean;
  /** 因会话不一致自动暂停（状态胶囊需要琥珀色高亮）。 */
  mismatchPaused?: boolean;
  /** 已开启但尚未绑定具体聊天（状态胶囊需要虚线提示）。 */
  waitingForBinding?: boolean;
  /** 当前 AGY 未绑定/未选中，但酒馆当前打开的聊天已绑定到其他 AGY 对话（温和琥珀黄提醒）。 */
  boundOtherWarning?: boolean;
}

/* ------------------------------------------------------------------ *
 * Step 13B：顶部开关按钮 / 状态胶囊的三种状态映射
 * ------------------------------------------------------------------ */

/** 顶部开关按钮状态。 */
export type BindingUiStateKind =
  | 'enabled_bound'
  | 'enabled_waiting_binding'
  | 'paused_by_mismatch'
  | 'disabled';

/** 开关按钮 / 状态胶囊纯输入。 */
export interface BindingStatusInput {
  enabled: boolean;
  pausedByMismatch?: boolean;
  mismatchReason?: string;
  standaloneWindow?: boolean;
  activeConversationId?: string;
  /** 当前面板是否处于 leaving 会话切换过渡窗（Step 13C）。 */
  switchingLeft?: boolean;
  boundCharacterName?: string;
  boundChatId?: string;
  /** Step 13D-Fix：酒馆当前打开聊天的反向绑定归属摘要。 */
  currentChatBinding?: CurrentChatBindingSummary;
  /** 当前绑定的 AGY 官方对话标题（读不到时为空串）。 */
  boundConversationTitle?: string;
  /** 本份状态是否来自局域网远程客户端视角。 */
  remoteLan?: boolean;
}

/** 开关按钮 / 状态胶囊视图。 */
export interface BindingStatusView {
  state: BindingUiStateKind;
  /** 状态胶囊文本（层徽标隐藏时作为兜底展示）。 */
  text: string;
  /** 开关按钮 tooltip（含操作指引）。 */
  title: string;
  /** 按钮文案。 */
  buttonLabel: string;
  /** 是否亮绿（只有已开启态点亮）。 */
  buttonLit: boolean;
  /** 已开启但尚未绑定具体聊天。 */
  waitingForBinding: boolean;
}

/**
 * 生成顶部开关按钮 / 状态胶囊的三态文案（Step 13B）。
 *
 * 1. `enabled_bound`：已开启且已绑定聊天 → 亮绿；
 * 2. `enabled_waiting_binding`：已开启但欢迎页尚未绑定 → 亮绿 + 待选择聊天；
 * 3. `paused_by_mismatch`：因会话不一致自动暂停 → 熄灭 + 原因与恢复指引；
 * 4. `disabled`：普通关闭态（独立窗口可提示尚未选中具体对话）。
 *
 * 纯函数零 DOM / 零网络依赖，便于单测完整覆盖。
 */
export function formatBindingStatus(
  input: BindingStatusInput,
): BindingStatusView {
  const enabled = input?.enabled === true;
  const paused = input?.pausedByMismatch === true;
  const boundChatId = String(input?.boundChatId ?? '').trim();
  const boundCharacterName = String(input?.boundCharacterName ?? '').trim();
  const activeConversationId = String(input?.activeConversationId ?? '').trim();
  const currentChatBinding = input?.currentChatBinding;
  const remoteLan = input?.remoteLan === true;
  // 远程（局域网）视角绝不出现「他绑」概念，只展示自己的绑定状态。
  const boundOther = !remoteLan && currentChatBinding?.status === 'bound_other';
  const boundConversationTitle = String(input?.boundConversationTitle ?? '').trim();
  const conversationNote = remoteLan && boundChatId
    ? `绑定对话：${formatBoundConversationLabel(boundConversationTitle, activeConversationId)}。`
    : boundConversationNote(boundConversationTitle, activeConversationId);
  const waitingForBinding = enabled && !paused && boundChatId.length === 0;
  // Step 13D：正文只展示可读短标签，完整角色名 / 聊天 ID 仅进入 tooltip。
  const target = formatBoundTargetLabel(boundCharacterName, boundChatId);

  if (paused) {
    const rawReason =
      String(input?.mismatchReason ?? '').trim() || DEFAULT_MISMATCH_REASON;
    const reason =
      normalizeMismatchReason(rawReason) ||
      normalizeMismatchReason(DEFAULT_MISMATCH_REASON);
    const reasonText = /[。！？.!?]$/.test(reason) ? reason : `${reason}。`;
    const fullTarget =
      boundCharacterName && boundChatId
        ? `「${boundCharacterName}」聊天（${boundChatId}）`
        : boundCharacterName
          ? `「${boundCharacterName}」聊天`
          : boundChatId
            ? `聊天（${boundChatId}）`
            : '';
    if (isWelcomePagePause(input)) {
      // Step 13C：欢迎页触发的暂停不是「串台」，用「请打开角色」直白文案，
      // 但 state / 琥珀黄样式契约保持 paused_by_mismatch 完全不变。
      // Step 13D-Fix2：判定优先采信最新 `currentChatBinding`，避免欢迎页误显示「应切回」。
      return {
        state: 'paused_by_mismatch',
        text: target ? `请打开 ${target}` : '酒馆在欢迎页',
        title: fullTarget
          ? `${reasonText}点开${fullTarget}会自动恢复，也可点击桥接开关改绑到当前聊天。`
          : `${reasonText}点开原聊天会自动恢复，也可点击桥接开关改绑到当前聊天。`,
        buttonLabel: '开启桥接',
        buttonLit: false,
        waitingForBinding: false,
      };
    }
    const otherNote = boundOther ? boundOtherNote(currentChatBinding) : '';
    return {
      state: 'paused_by_mismatch',
      // Step 13D：明文指出「应切回哪个聊天」，避免用户只看到抽象的「不一致」。
      text: target ? `应切回 ${target}` : '已暂停 · 会话不一致',
      title: fullTarget
        ? `${reasonText}切回${fullTarget}自动恢复，再点一次桥接开关可改绑到当前聊天。${otherNote}`
        : `${reasonText}切回原酒馆对话自动恢复，点击桥接开关可重绑到当前聊天。${otherNote}`,
      buttonLabel: '开启桥接',
      buttonLit: false,
      waitingForBinding: false,
    };
  }

  if (enabled) {
    if (waitingForBinding) {
      return {
        state: 'enabled_waiting_binding',
        text: '已开启 · 待选择聊天',
        title: `桥接已开启；待选择聊天（选中后自动绑定）。${conversationScopeHint(
          activeConversationId,
        )}请在 SillyTavern 中打开角色聊天，选中后徽标会自动更新。`,
        buttonLabel: '关闭桥接',
        buttonLit: true,
        waitingForBinding: true,
      };
    }
    const fullTarget =
      boundCharacterName && boundChatId
        ? `「${boundCharacterName}」聊天（${boundChatId}）`
        : boundCharacterName
          ? `「${boundCharacterName}」聊天`
          : `聊天（${boundChatId}）`;
    return {
      state: 'enabled_bound',
      // Step 13D：正向明文绑定目标（角色 · 时间），不再只写「已绑定」。
      text: target ? `已绑定 · ${target}` : '已开启 · 已绑定',
      title: `桥接已开启；已绑定${fullTarget}。${currentConversationNote(
        currentChatBinding,
      )}${conversationScopeHint(activeConversationId)}${conversationNote}点击开关可关闭当前会话桥接。`,
      buttonLabel: '关闭桥接',
      buttonLit: true,
      waitingForBinding: false,
    };
  }

  if (input?.standaloneWindow === true && !activeConversationId) {
    if (input?.switchingLeft === true) {
      // Step 13C：旧会话 leaving、新 GET 尚未到达的 2–3 秒空窗期。
      return {
        state: 'disabled',
        text: '同步对话中…',
        title:
          'AGY 正在切换对话，通常 2–3 秒同步完成；也可直接在 AGY 官方输入框发消息立即生效。',
        buttonLabel: '开启桥接',
        buttonLit: false,
        waitingForBinding: false,
      };
    }
    if (boundOther) {
      return {
        state: 'disabled',
        text: '未选中 AGY · 此聊天已绑其他 AGY',
        title: `${boundOtherTitle(currentChatBinding).replace(
          '当前 AGY 对话未绑定；',
          '当前未选中 AGY 对话；',
        )}`,
        buttonLabel: '开启桥接',
        buttonLit: false,
        waitingForBinding: false,
      };
    }
    return {
      state: 'disabled',
      text: '未选中 AGY 对话',
      title: '当前未选中 AGY 对话；请先在 AGY 选中具体对话，再点击「开启桥接」。',
      buttonLabel: '开启桥接',
      buttonLit: false,
      waitingForBinding: false,
    };
  }

  if (!boundChatId && activeConversationId) {
    if (boundOther) {
      return {
        state: 'disabled',
        text: 'AGY 未绑 · 此聊天已绑其他 AGY',
        title: boundOtherTitle(currentChatBinding),
        buttonLabel: '开启桥接',
        buttonLit: false,
        waitingForBinding: false,
      };
    }
    // Step 13D：AGY 有具体会话、但从未绑定过酒馆聊天 → 顶栏不再一片空白。
    return {
      state: 'disabled',
      text: 'AGY 未绑定',
      title:
        '当前 AGY 对话尚未绑定酒馆聊天；打开目标聊天后点「开启桥接」即可绑定。',
      buttonLabel: '开启桥接',
      buttonLit: false,
      waitingForBinding: false,
    };
  }

  if (boundChatId) {
    // Step 13D：曾绑定但被手动关闭 → 保留原绑定目标，方便用户随时恢复。
    // Step 13D-Fix2：旁边已有「待机 (OFF)」与熄灭的「开启桥接」，
    // 正文不再重复「已关闭」，只保留「原绑 谁」。
    const fullTarget =
      boundCharacterName && boundChatId
        ? `「${boundCharacterName}」聊天（${boundChatId}）`
        : boundCharacterName
          ? `「${boundCharacterName}」聊天`
          : `聊天（${boundChatId}）`;
    const otherNote = boundOther ? ` ${boundOtherNote(currentChatBinding)}` : '';
    return {
      state: 'disabled',
      text: target ? `原绑 ${target}` : '已关闭',
      title: `桥接当前处于待机 / 关闭状态；原绑定${fullTarget}。${otherNote}${conversationNote}点击「开启桥接」可重新绑定到当前酒馆聊天。`,
      buttonLabel: '开启桥接',
      buttonLit: false,
      waitingForBinding: false,
    };
  }

  return {
    state: 'disabled',
    text: '已关闭',
    title: '桥接未开启；点击「开启桥接」会按酒馆当前聊天显式绑定。',
    buttonLabel: '开启桥接',
    buttonLit: false,
    waitingForBinding: false,
  };
}

/** 会话级层状态快照（前端内存）。 */
export interface LayerStatusSnapshot {
  layerCount: number;
  lastMode?: LayerStatusMode;
  forceFullNextTurn: boolean;
  waterlineThreshold?: number;
}

/** `STATUS_UPDATE` / `HELLO` / `/ui/sync` 响应中的层状态字段。 */
export interface LayerStatusPatch {
  enabled?: unknown;
  layerCount?: unknown;
  lastMode?: unknown;
  forceFullNextTurn?: unknown;
  waterlineThreshold?: unknown;
}

function hiddenView(): LayerBadgeView {
  return {
    visible: false,
    text: '',
    title: '',
    pendingSync: false,
    highWaterline: false,
  };
}

/** 层数归一化：非有限 / 负数 → 0，其余向下取整。 */
function normalizeLayerCount(value: number | undefined): number {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.trunc(raw);
}

/** 水位阈值归一化：非法 / 非正数 → 30。 */
function normalizeWaterlineThreshold(value: number | undefined): number {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_WATERLINE_THRESHOLD;
  return Math.trunc(raw);
}

/**
 * 生成状态条层数徽标（Step 13D-Fix 起同时承担唯一双向绑定状态胶囊）。
 *
 * 规则：
 * - 未开启且无层数、无绑定 / 归属提示 → 隐藏；
 * - `forceFullNextTurn` → 「待全量同步」高亮态；
 * - 正常开启 → `Layer n · 增量/全量`，0 层显示「待开场」；
 * - 达到水位阈值 → `⚠` 前缀 + 温和瘦身建议（琥珀色提醒，不阻断回合）；
 * - 酒馆当前聊天已绑其他 AGY 对话 → `boundOtherWarning` 温和琥珀黄提醒。
 */
export function formatLayerBadge(status: LayerStatusInput): LayerBadgeView {
  const enabled = status?.enabled === true;
  const layerCount = normalizeLayerCount(status?.layerCount);
  const threshold = normalizeWaterlineThreshold(status?.waterlineThreshold);
  const pendingSync = status?.forceFullNextTurn === true;
  const pausedByMismatch = status?.pausedByMismatch === true;
  const boundChatId = String(status?.boundChatId ?? '').trim();
  const boundCharacterName = String(status?.boundCharacterName ?? '').trim();
  const activeConversationId = String(status?.activeConversationId ?? '').trim();
  const standaloneWindow = status?.standaloneWindow === true;
  const switchingLeft = status?.switchingLeft === true;
  const currentChatBinding = status?.currentChatBinding;
  const remoteLan = status?.remoteLan === true;
  // 远程（局域网）视角绝不出现「他绑」提示：该概念只对 PC 本机多会话有意义。
  const boundOther = !remoteLan && currentChatBinding?.status === 'bound_other';
  const boundConversationTitle = String(status?.boundConversationTitle ?? '').trim();
  const boundConversationLabel = formatBoundConversationLabel(
    boundConversationTitle,
    activeConversationId,
  );
  const remoteConversationNote = remoteLan && boundChatId
    ? `绑定对话：${boundConversationLabel}。`
    : '';
  // 显式传入空 boundChatId 才视为「待首次绑定」；旧调用不传该字段时保持原契约。
  const waitingForBinding =
    enabled &&
    !pausedByMismatch &&
    status?.boundChatId !== undefined &&
    boundChatId.length === 0;
  // 0 层不触发水位：从未产生层记录的会话不应被误标为「已累计」。
  const highWaterline = layerCount > 0 && layerCount >= threshold;
  // Step 13D：正文只展示可读短标签，完整角色名 / 聊天 ID 仅进入 tooltip。
  const target = formatBoundTargetLabel(boundCharacterName, boundChatId);
  const fullTarget =
    boundCharacterName && boundChatId
      ? `「${boundCharacterName}」聊天（${boundChatId}）`
      : boundCharacterName
        ? `「${boundCharacterName}」聊天`
        : boundChatId
          ? `聊天（${boundChatId}）`
          : '';
  // Step 13D-Fix：曾绑定后被手动关闭 / AGY 有会话但从未绑定 / 独立窗口未选中，
  // 唯一状态胶囊都不再是一片空白。
  const closedWithBinding = !enabled && !pausedByMismatch && boundChatId.length > 0;
  const unboundCurrent =
    !enabled &&
    !pausedByMismatch &&
    !boundChatId &&
    activeConversationId.length > 0;
  const standaloneUnselected =
    standaloneWindow && !enabled && !activeConversationId;
  const currentNote = currentConversationNote(currentChatBinding);

  // 局域网远程视角：未绑定新聊天 / 欢迎页一律显示干净的「未绑定」，
  // 绝不出现「未选中 AGY 对话」「此聊天已绑其他 AGY」等本机专属提示。
  if (remoteLan && !enabled && boundChatId.length === 0) {
    return {
      visible: true,
      text: '未绑定',
      title:
        '当前酒馆聊天尚未绑定 AGY 对话；请在目标 AGY 对话发送 !init 或 !on 完成绑定。',
      pendingSync: false,
      highWaterline: false,
      mismatchPaused: false,
      waitingForBinding: false,
      boundOtherWarning: false,
    };
  }

  if (
    !enabled &&
    layerCount === 0 &&
    !pausedByMismatch &&
    !closedWithBinding &&
    !unboundCurrent &&
    !standaloneUnselected
  ) {
    return hiddenView();
  }

  if (pausedByMismatch) {
    const rawReason =
      String(status?.mismatchReason ?? '').trim() || DEFAULT_MISMATCH_REASON;
    const reason =
      normalizeMismatchReason(rawReason) ||
      normalizeMismatchReason(DEFAULT_MISMATCH_REASON);
    const reasonText = /[。！？.!?]$/.test(reason) ? reason : `${reason}。`;
    if (isWelcomePagePause(status)) {
      // Step 13C：欢迎页暂停保持 mismatchPaused=true（琥珀黄契约不变），
      // Step 13D-Fix 起正文改「请打开」并彻底去掉方位词；
      // Step 13D-Fix2：判定优先采信最新 `currentChatBinding`，避免欢迎页误显示「应切回」。
      return {
        visible: true,
        text: target
          ? layerCount > 0
            ? `Layer ${layerCount} · 请打开 ${target}`
            : `请打开 ${target}`
          : '酒馆在欢迎页',
        title: fullTarget
          ? `${reasonText}点开${fullTarget}会自动恢复，也可点击桥接开关改绑到当前聊天。`
          : `${reasonText}点开原聊天会自动恢复，也可点击桥接开关改绑到当前聊天。`,
        pendingSync,
        highWaterline,
        mismatchPaused: true,
        waitingForBinding: false,
        boundOtherWarning: false,
      };
    }
    const otherNote = boundOther ? boundOtherNote(currentChatBinding) : '';
    return {
      visible: true,
      text: target
        ? layerCount > 0
          ? `Layer ${layerCount} · 应切回 ${target}`
          : `应切回 ${target}`
        : '已暂停 · 会话不一致',
      title: fullTarget
        ? `${reasonText}切回${fullTarget}自动恢复，再点一次桥接开关可改绑到当前聊天。${otherNote}`
        : `${reasonText}切回原酒馆对话自动恢复，点击桥接开关可重绑到当前聊天。${otherNote}`,
      pendingSync,
      highWaterline,
      mismatchPaused: true,
      waitingForBinding: false,
      boundOtherWarning: false,
    };
  }

  if (closedWithBinding) {
    // Step 13D：手动关闭后保留原绑定目标，明确「原绑谁」，而不是只写已暂停。
    // Step 13D-Fix2：正文去掉冗余「已关闭」前缀（相位徽标已显示「待机 (OFF)」）。
    const otherNote = boundOther ? ` ${boundOtherNote(currentChatBinding)}` : '';
    const closedTitle = `桥接当前处于待机 / 关闭状态；原绑定${fullTarget}。${
      layerCount > 0 ? `当前会话保留 ${layerCount} 层记录，` : ''
    }${otherNote}点击「开启桥接」可重新绑定到当前酒馆聊天。`;
    return {
      visible: true,
      text:
        layerCount > 0
          ? `Layer ${layerCount} · 原绑 ${target}`
          : `原绑 ${target}`,
      title:
        closedTitle +
        (remoteLan
          ? remoteConversationNote
          : boundConversationNote(boundConversationTitle, activeConversationId)),
      pendingSync,
      highWaterline,
      mismatchPaused: false,
      waitingForBinding: false,
      boundOtherWarning: boundOther,
    };
  }

  if (standaloneUnselected) {
    // Step 13C/D-Fix：独立窗口未选中 AGY 对话。过渡窗优先，其次提示聊天已绑其他 AGY。
    if (switchingLeft) {
      return {
        visible: true,
        text: '同步对话中…',
        title:
          'AGY 正在切换对话，通常 2–3 秒同步完成；也可直接在 AGY 官方输入框发消息立即生效。',
        pendingSync,
        highWaterline,
        mismatchPaused: false,
        waitingForBinding: false,
        boundOtherWarning: false,
      };
    }
    if (boundOther) {
      return {
        visible: true,
        text: '未选中 AGY · 此聊天已绑其他 AGY',
        title: boundOtherTitle(currentChatBinding).replace(
          '当前 AGY 对话未绑定；',
          '当前未选中 AGY 对话；',
        ),
        pendingSync,
        highWaterline,
        mismatchPaused: false,
        waitingForBinding: false,
        boundOtherWarning: true,
      };
    }
    return {
      visible: true,
      text: '未选中 AGY 对话',
      title: '当前未选中 AGY 对话；请先在 AGY 选中具体对话，再点击「开启桥接」。',
      pendingSync,
      highWaterline,
      mismatchPaused: false,
      waitingForBinding: false,
      boundOtherWarning: false,
    };
  }

  if (unboundCurrent) {
    // Step 13D-Fix：AGY 具体会话未被绑定过 → 在唯一胶囊内明文提示。
    if (boundOther) {
      return {
        visible: true,
        text: 'AGY 未绑 · 此聊天已绑其他 AGY',
        title: boundOtherTitle(currentChatBinding),
        pendingSync,
        highWaterline,
        mismatchPaused: false,
        waitingForBinding: false,
        boundOtherWarning: true,
      };
    }
    return {
      visible: true,
      text: layerCount > 0 ? `Layer ${layerCount} · AGY 未绑定` : 'AGY 未绑定',
      title:
        '当前 AGY 对话尚未绑定酒馆聊天；打开目标聊天后点「开启桥接」即可绑定。',
      pendingSync,
      highWaterline,
      mismatchPaused: false,
      waitingForBinding: false,
      boundOtherWarning: false,
    };
  }

  let text: string;
  let title: string;
  // Step 17：tooltip 里明确这枚开关服务于哪个 AGY 会话（正文契约保持不变）。
  const scopeHint = conversationScopeHint(activeConversationId);
  const bindingNote = enabled && target ? `已绑定${fullTarget}。` : '';
  // 正常开启且存在绑定目标时，用可读绑定目标替代「增量 / 全量」后缀。
  const targetSuffix = enabled && target ? ` · ${target}` : '';

  if (pendingSync) {
    text =
      layerCount === 0
        ? `待全量同步${targetSuffix}`
        : `Layer ${layerCount} · 待全量同步${targetSuffix}`;
    title = `${bindingNote}${
      layerCount === 0
        ? '下一条消息将按当前最新预设 / 角色卡全量装配（不占用 AGY 会话楼层）。'
        : `当前已记录 ${layerCount} 层；下一条消息将按当前最新预设 / 角色卡全量装配（不占用 AGY 会话楼层）。`
    }${scopeHint}`;
  } else if (!enabled) {
    text = `Layer ${layerCount} · 已暂停`;
    title = `桥接已关闭；当前会话保留 ${layerCount} 层记录，重新开启后可继续。`;
  } else if (layerCount === 0) {
    text = target ? `待开场 · ${target}` : 'Layer 0 · 待开场';
    title = `${bindingNote}当前会话尚未产生桥接层记录，下一条消息将进行开场装配。${scopeHint}`;
  } else if (status.lastMode === 'full') {
    text = target ? `Layer ${layerCount} · ${target}` : `Layer ${layerCount} · 全量`;
    title = `${bindingNote}当前会话已记录 ${layerCount} 层；最近一轮使用全量装配模式。${scopeHint}`;
  } else {
    text = target
      ? `Layer ${layerCount} · ${target}`
      : `Layer ${layerCount} · 增量`;
    title = `${bindingNote}当前会话已记录 ${layerCount} 层；最近一轮使用增量装配模式。${scopeHint}`;
  }

  if (waitingForBinding) {
    text =
      layerCount === 0
        ? 'Layer 0 · 待选择聊天'
        : `Layer ${layerCount} · 待选择聊天`;
    title = `已开启；待选择聊天（选中后自动绑定）。${
      layerCount > 0 ? `当前已记录 ${layerCount} 层；` : ''
    }${scopeHint}请在 SillyTavern 中选中具体聊天。`;
  }

  if (currentNote) title = `${title}${currentNote}`;
  // 绑定 AGY 对话名：远程视角必显示（含短 ID），本机仅在读到标题时温和补充。
  const conversationNote = remoteLan
    ? remoteConversationNote
    : boundConversationNote(boundConversationTitle, activeConversationId);
  if (conversationNote) title = `${title}${conversationNote}`;

  if (highWaterline) {
    text = `⚠ ${text}`;
    title = `${title}已累计 ${layerCount} 层，建议在酒馆归档总结后回退或点击重同步瘦身上下文。`;
  }

  return {
    visible: true,
    text,
    title,
    pendingSync,
    highWaterline,
    mismatchPaused: false,
    waitingForBinding,
    boundOtherWarning: false,
  };
}

/**
 * 合并服务端下发的层状态字段。
 *
 * 规则：
 * - 合法 `layerCount` 优先；
 * - `enabled === false` 且**完全未携带**层指标（全局关闭广播）→ 重置为隐藏态，
 *   绝不让旧会话层数残留在徽标上；
 * - 缺失 / 非法字段保持原值，避免心跳类局部更新误清零。
 */
export function mergeLayerStatus(
  current: LayerStatusSnapshot,
  payload: LayerStatusPatch | null | undefined,
): LayerStatusSnapshot {
  if (!payload || typeof payload !== 'object') return current;

  const next: LayerStatusSnapshot = { ...current };
  const rawCount = Number(payload.layerCount);
  if (Number.isFinite(rawCount) && rawCount >= 0) {
    next.layerCount = Math.trunc(rawCount);
  } else if (payload.enabled === false) {
    next.layerCount = 0;
    next.lastMode = undefined;
    next.forceFullNextTurn = false;
    next.waterlineThreshold = undefined;
  }

  if (payload.lastMode === 'full' || payload.lastMode === 'incremental') {
    next.lastMode = payload.lastMode;
  }

  if (typeof payload.forceFullNextTurn === 'boolean') {
    next.forceFullNextTurn = payload.forceFullNextTurn;
  }

  const rawThreshold = Number(payload.waterlineThreshold);
  if (Number.isFinite(rawThreshold) && rawThreshold > 0) {
    next.waterlineThreshold = Math.trunc(rawThreshold);
  }

  return next;
}

/**
 * 生成带 `#agyConversationId=` 绑定的本机宽屏地址。
 *
 * **必须使用 hash**：`?agyConversationId=` 会让 SillyTavern 的 jQuery UI tabs
 * 把 fragment 链接误判为远程地址，进而 AJAX 克隆整个 index.html，产生第二套
 * 隐藏的 `#sheld/#chat`（Step 11.2 已修复的根因）。
 *
 * @param origin 本机回环地址（如 `http://127.0.0.1:8000`）
 * @param conversationId Antigravity 会话 ID；空值时仅返回站点根路径
 */
export function buildWidescreenUrl(
  origin: string,
  conversationId: string,
): string {
  const cleanOrigin = String(origin ?? '').trim().replace(/\/+$/, '');
  const cid = String(conversationId ?? '').trim();
  if (!cid) return `${cleanOrigin}/`;
  return `${cleanOrigin}/#agyConversationId=${encodeURIComponent(cid)}`;
}
