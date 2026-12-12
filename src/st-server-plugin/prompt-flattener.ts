/**
 * 提示词解析 / 压平 / XML 分区格式化。
 *
 * Phase 1 的全量压平逻辑完整保留；Phase 2 在同一个解析结果之上提供结构化视图，
 * 供 Diff 引擎按段落哈希做增量注入。
 *
 * 关键点：
 * - 剥离末尾与 `lastUserInput` 重复的 user 消息（Antigravity 会原生发送用户原文）；
 * - system 消息按首次非 system 消息分为 prefix（预设/角色卡）与 inline（深度世界书/
 *   Author's Note / Post-History Instructions）；
 * - 全部 system 区块按 `\n\n+` 拆分为语义段落，便于逐段哈希；
 * - 标签字面量统一转义，避免内容中的 `<tavern_*>` 破坏 XML 分区闭合；
 * - **绝不拼装插件自造的人设/输出规则**：酒馆预设本身已含 Main Prompt、
 *   Post-History Instructions 与叙事人称要求，插件只负责原样搬运原生上下文。
 */
import type { ChatMessage } from '../shared/protocol.js';

/** 需要转义的 XML 分区标签名（含历史标签，防止旧内容残留破坏分区闭合）。 */
const SECTION_TAGS = [
  'tavern_system_context',
  'tavern_dialogue_and_notes',
  'tavern_incremental_update',
  'tavern_recent_context_sync',
  'tavern_core_reminder',
  'tavern_preset_delta',
  'tavern_retry_user_input',
  // 历史标签：Step 11.4 起不再输出，仅保留转义以防旧提示词残留破坏分区闭合。
  'tavern_output_rules',
] as const;

/** 预编译的标签字面量匹配器（仅匹配真实标签，不影响自然语言）。 */
const SECTION_TAG_PATTERNS = SECTION_TAGS.map(
  (tag) => new RegExp(`</?${tag}>`, 'gi'),
);

/**
 * 兼容占位：历史版本曾输出 `<tavern_output_rules>`，Step 11.4 起彻底废弃。
 *
 * 酒馆预设自带的 Main Prompt / Post-History Instructions 已完整定义叙事人称
 * 与文风，插件再追加一段自造规则只会造成三段提示词互相冲突；工具调用早已由
 * `PreToolUse` Hook 在底层拦截，无需靠提示词喊话。保留该函数仅为兼容旧调用点，
 * 永远返回空字符串（绝不产生任何 `<tavern_output_rules>` 文本）。
 */
export function formatOutputRules(): string {
  return '';
}

/** 对话历史中的一条消息。 */
export interface PromptDialogueMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** 按原始顺序排列的对话/穿插注释，供模式 A 还原上下文顺序。 */
export type PromptOrderedEntry =
  | { kind: 'dialogue'; role: 'user' | 'assistant'; content: string }
  | { kind: 'note'; content: string };

/** `parsePromptMessages()` 的结构化结果。 */
export interface ParsedPromptMessages {
  /** 首个非 system 消息之前的 system 区块，已按语义段落拆分。 */
  prefixSystemBlocks: string[];
  /** 历史对话（已剥离末尾与原生输入重复 / 已被尾部 system 块完整承载的 user 消息）。 */
  dialogueMessages: PromptDialogueMessage[];
  /** 穿插在历史中或末尾的 system / tool 注释区块，已按语义段落拆分。 */
  inlineSystemBlocks: string[];
  /** 是否剥离了与 `lastUserInput` 重复的末尾 user 消息。 */
  hadDuplicateTailUser: boolean;
  /** 被剥离的末尾 user 消息正文（酒馆实际写入聊天的那一条，已转义标签）。 */
  duplicateTailUserContent?: string;
  /**
   * 是否剥离了「已被尾部内联 system 块完整包含」的末尾 user 消息。
   *
   * 典型场景：数据库插件在发送前把最新用户楼层改写为上万字的 NAI 召回文本，
   * 而预设又把这条改写后的内容通过 `<latest_human_message>` 等宏原样嵌进
   * 尾部内联 system 块。此时对话视图里再输出一份 `[User] ...` 纯属重复。
   */
  hadCoveredTailUser: boolean;
  /**
   * 被「尾部内联 system 块完整包含」而剥离的末尾 user 消息正文。
   *
   * 必须原样写入层快照（`dialogueAdded`）：酒馆聊天里存的就是这段改写后的
   * 文本，只有原样记录才能让下一轮的历史对齐检测（`findDialogueDivergence`）
   * 不出假分叉。
   */
  coveredTailUserContent?: string;
  /** 原始顺序视图（仅对话与穿插注释），用于模式 A 渲染。 */
  orderedEntries: PromptOrderedEntry[];
  /**
   * 兼容预填（`compatAssistantPrefill`）从历史里剥离出来的末尾 assistant 预填。
   *
   * 只在 `options.compatAssistantPrefill === true` 且**非续写轮**、且末尾确实是
   * 一条 assistant 消息（其之前至少还有一条 user 消息）时才会被填充；调用方据此
   * 把这段前缀作为 `### Prefill Hint` 干净地追加到提示词尾部，而**绝不**让它
   * 污染 `dialogueMessages` / `dialogueAdded` / `turnLayers`（否则下一轮的历史
   * 对齐会稳定多出一条，触发 `findDialogueDivergence` 假分叉）。
   */
  trailingAssistantPrefill?: string;
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const value = part as Record<string, unknown>;
          if (typeof value.text === 'string') return value.text;
          if (typeof value.content === 'string') return value.content;
        }
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object') {
    const value = content as Record<string, unknown>;
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
  }
  return '';
}

function normalizeForCompare(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * 判断末尾 user 消息是否与 Antigravity 原生发送的用户原文重复。
 *
 * 除精确相等外，还容忍宿主在前后附加空白、换行或轻微裁剪的「高度一致」情况：
 * 较短者为较长者的子串，且长度比 >= 0.75。
 */
function isDuplicateUserMessage(messageContent: string, lastUserInput: string): boolean {
  const left = normalizeForCompare(messageContent);
  const right = normalizeForCompare(lastUserInput);
  if (!left || !right) return false;
  if (left === right) return true;

  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  if (shorter.length / longer.length < 0.75) return false;
  return longer.includes(shorter);
}

/** 判定「已被尾部 system 块覆盖」时的最小正文长度（短句绝不参与包含判定）。 */
const MIN_COVERED_TAIL_USER_LENGTH = 120;

/**
 * 「`[User] ...` 整行被原样渲染进尾部 system 块」这条证据的最小正文长度。
 *
 * 该形态通常由酒馆宏（`{{lastUserMessage}}` 一类）渲染产生，误伤概率极低；但为
 * 彻底杜绝「玩家只发了一个词，恰好命中预设示例」的极端情况，仍设一个保守下限。
 */
const MIN_DIRECT_EMBED_LENGTH = 60;

/**
 * 只有「专用于承载最新用户楼层」的外层容器标签才允许放宽长度闸门。
 *
 * 普通词条 / 世界书里出现一句「好」「继续」是常态，绝不能仅凭标签匹配就丢弃
 * 真实用户输入；这里的标签都是明确表达「这就是最新人类消息」的容器。
 */
const LATEST_USER_CONTAINER_TAGS = [
  'latest_human_message',
  'latest_user_message',
  'user_input',
];

/**
 * 尾部 system 块达到该体积时，才视为「真正的 Post-History 后处理块」。
 *
 * 兼容契约：`tests/prompt-recall-dedup.test.ts` 要求「尾部只有一句短小系统提示、
 * 且完全没有覆盖该 user 消息」时保留对话视图。真实预设的 Post-History
 * Instructions / 图灵尾部静态规则都是成段的规则文本，远超该阈值；而一句临时
 * 系统提示（十余字）绝不会被误当成后处理块。达标后才允许对末尾 user 消息继续
 * 执行原生输入去重，从而修掉「有尾块就整段跳过去重」的互斥盲区。
 */
const MIN_TAIL_BLOCK_FOR_DUP_DEDUPE = 60;

/** 尾部 system 块的总正文是否已达到 Post-History 后处理块的规模。 */
function tailBlocksReachPostHistoryScale(tailBlocks: readonly string[]): boolean {
  let total = 0;
  for (const block of tailBlocks) total += normalizeForCompare(block).length;
  return total >= MIN_TAIL_BLOCK_FOR_DUP_DEDUPE;
}

/** 尾部 system 块中允许携带「与本条 user 消息直接相关」的运行时标签。 */
const TAIL_USER_SIBLING_TAGS = [
  'mode',
  'mode_name',
  "character's_mode",
  'character_mode',
];

/**
 * 两段正文的「空白无关」包含判定。
 *
 * 双方先忽略 CRLF / 空白差异折叠为单空格并裁剪首尾，再判断包含关系；这一步
 * 与 {@link normalizeForCompare} 完全同口径，保证「酒馆侧看到的」与
 * 「system 块里嵌入的」只要文字一致就一定命中。
 */
function containsNormalized(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  return haystack.includes(needle);
}

/**
 * 判断尾部内联 system 块是否**完整包含**了这条 user 消息。
 *
 * 除纯文本包含外，还容忍 `＞` / `＜` 与 `>` / `<` 的转义差异（插件自身的
 * {@link escapeTavernTags} 只对分区标签做尖括号替换）。
 */
function blockCoversUserContent(block: string, needle: string): boolean {
  if (containsNormalized(block, needle)) return true;
  const unescaped = block.replace(/＜/g, "<").replace(/＞/g, ">");
  return unescaped !== block && containsNormalized(unescaped, needle);
}

/**
 * 尾部 user 消息是否带 NAI 数据库召回改写特征。
 *
 * `<nai>` 是数据库插件「剧情推进」的固定外层标签；`<User_Input>` 则是召回
 * 改写后原始输入的固定回包裹标签。命中任一即说明这条 user 消息早已不是用户的
 * 裸输入，而是被外部插件扩写过的大块正文。
 */
function hasNaiRecallSignature(content: string): boolean {
  const lower = content.toLowerCase();
  return (
    lower.includes('<nai>') ||
    lower.includes('</nai>') ||
    lower.includes('<user_input>') ||
    lower.includes('</user_input>')
  );
}

/**
 * 提取 NAI 召回正文中 `<User_Input>` 包裹的原始用户输入核心。
 *
 * NAI 数据库插件会把用户本轮的原话原样回包进 `<User_Input>...</User_Input>`，
 * 前后再附加大量召回 / 审查正文。这里只取这段核心并做空白归一化，供历史对齐
 * （`diff-engine.ts` 的 `dialogueContentMatches`）与未剥离召回识别复用。
 *
 * 兼容两种形态：
 * 1. 完整标签 `<User_Input>...</User_Input>`（既有行为完全不变）；
 * 2. 闭合标签被 ST 正则替换为 `[hide]` 或直接截断到消息尾部 —— 此时取
 *    `<User_Input>` 之后到 `[hide]`（或结尾）的正文，避免历史对齐误判分叉。
 *
 * @returns 归一化后的核心文本；无标签 / 标签内为空时返回 `null`。
 */
export function extractUserInputTagCore(value: string): string | null {
  const source = typeof value === 'string' ? value : '';
  // 1) 完整标签：既有行为 100% 保持不变。
  const closed = /<user_input>([\s\S]*?)<\/user_input>/i.exec(source);
  if (closed) {
    const core = normalizeForCompare(closed[1] ?? '');
    return core.length > 0 ? core : null;
  }
  // 2) 酒馆正则（如 NAI 剧情推进预设）会把历史楼层里 </User_Input> 及其后的
  //    召回正文整体替换为 [hide]，闭合标签随之消失；也可能直接截断到消息
  //    尾部。此时只取 <User_Input> 之后到 [hide]（或到结尾）的正文，让历史
  //    对齐仍然只比用户真实输入的这段核心，避免整块历史重灌。
  const truncated = /<user_input>([\s\S]*?)(?:\[hide\]|$)/i.exec(source);
  if (!truncated) return null;
  const core = normalizeForCompare(truncated[1] ?? '');
  return core.length > 0 ? core : null;
}

/**
 * 判断一条「未被尾部 system 块覆盖」的末尾 user 消息是否为本轮的 NAI 扩写召回。
 *
 * 判定顺序：
 * 1. 原生输入归一化后必须非空，且消息带 {@link hasNaiRecallSignature} 特征；
 * 2. 消息里有 `<User_Input>` 核心时：核心与本轮原生输入完全一致，或按
 *    {@link isDuplicateUserMessage} 的口径高度一致；
 * 3. 没有 `<User_Input>` 标签时：仅当归一化输入长度 `>= 12` 且整段正文包含
 *    该输入，才认定为扩写（防止极短口头语误判）。
 *
 * 该函数只做识别、绝不改写入参；是否剥离由调用方（`diff-engine.ts`）决定。
 */
export function isExpandedTailUserMessage(
  messageContent: string,
  lastUserInput: string,
): boolean {
  const normalizedInput = normalizeForCompare(String(lastUserInput ?? ''));
  if (!normalizedInput) return false;
  const message = String(messageContent ?? '');
  if (!hasNaiRecallSignature(message)) return false;

  const core = extractUserInputTagCore(message);
  if (core) {
    return core === normalizedInput || isDuplicateUserMessage(core, lastUserInput);
  }
  return (
    normalizedInput.length >= 12 &&
    normalizeForCompare(message).includes(normalizedInput)
  );
}

/** 尾部块中出现的全部标签名（小写，去重后保持出现顺序）。 */
function collectTagNames(value: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of value.matchAll(/<\/?([A-Za-z_][\w:-]*)[^<>]*>/g)) {
    const name = (match[1] ?? "").toLowerCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * 判断末尾 user 消息是否已被尾部（历史之后的）system / tool 块完整承载。
 *
 * 三条独立证据，任一成立即判定为「重复」：
 * 1. **标签直包裹**：这条 `[User] ...` 一整行原样出现在尾部 system 块里 —— 酒馆
 *    预设用宏把最新楼层渲染进了尾部提示词，删掉对话视图里的这一份绝对无损；
 * 2. **宏级覆盖**：user 正文被 `<latest_human_message>` / `<User_Input>` 这类「最新
 *    人类消息」容器完整包裹；未达 {@link MIN_COVERED_TAIL_USER_LENGTH} 时还要求
 *    该尾部块带着本轮的运行时标签（防止世界书里恰好写着同一句话而被误删）；
 * 3. **NAI 改写覆盖**：user 消息带 {@link hasNaiRecallSignature} 特征（说明它是数据库
 *    插件改写后的大块召回正文）且被尾部 system 块完整包含，同样要求运行时标签。
 *
 * 只要尾部 system 块**没有**包含这条 user 消息的完整正文（例如预设只嵌入了原始
 * 80 字输入、而召回主体只存在于对话里），上述三条都不会命中，正文 100% 保留。
 *
 * @param tailBlocks 历史之后出现的 system / tool 正文（按出现顺序）。
 * @param userContent 末尾 user 消息正文（已转义分区标签）。
 */
export function isTailUserCoveredBySystemBlocks(
  tailBlocks: readonly string[],
  userContent: string,
): boolean {
  const needle = normalizeForCompare(userContent);
  if (!needle) return false;
  const longEnough = userContent.trim().length >= MIN_COVERED_TAIL_USER_LENGTH;

  const userTags = new Set(collectTagNames(userContent));
  const directEmbedEligible = userContent.trim().length >= MIN_DIRECT_EMBED_LENGTH;

  for (const block of tailBlocks) {
    if (!block) continue;
    const normalizedBlock = normalizeForCompare(block);
    // 证据 1：标签直包裹 —— 这一条 `[User] ...` 整行原样出现在尾部块里。
    if (directEmbedEligible && normalizedBlock.includes(`[User] ${needle}`)) {
      return true;
    }

    if (!blockCoversUserContent(normalizedBlock, needle)) continue;
    const siblingTags = collectTagNames(block).filter((name) => !userTags.has(name));
    // 证据 2：宏级覆盖 —— 明确的「最新人类消息」容器。
    // 短文本要求该块还带着**本块独有**的运行时标签，防止世界书里恰好写着同一句话。
    if (siblingTags.some((name) => LATEST_USER_CONTAINER_TAGS.includes(name))) {
      if (longEnough) return true;
      if (siblingTags.some((name) => TAIL_USER_SIBLING_TAGS.includes(name))) return true;
      continue;
    }
    // 证据 3：NAI 改写覆盖 —— 完整的数据库召回正文被尾部块整段承载。
    // 这里不再要求「标签为尾部块独有」：召回正文自身就带 `<mode>` / `<User_Input>`，
    // 真正的判定依据是「整段万字正文一字不差地被尾部块包住 + 该块是本轮运行时块」。
    if (
      longEnough &&
      hasNaiRecallSignature(userContent) &&
      collectTagNames(block).some((name) => TAIL_USER_SIBLING_TAGS.includes(name))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 判断本轮原生 `userInput` 是否已被当轮实际下发的 `contextText`（`diff.systemMessage`）中
 * 明确的「最新人类消息容器」完整承载。
 *
 * 典型场景：图灵预设等配合记忆召回插件时，会在 `system` 块（无论位于 `prefix` 还是
 * `tail`）里用 `<latest_human_message>` / `<latest_user_message>` / `<user_input>`
 * 容器完整嵌入改写后的本轮用户消息（含 `<本轮用户输入>` + `<recall>` + `<supplement>`）。
 *
 * 安全边界：
 * 1. 仅在 `contextText` 中匹配上述显式配对容器（大小写不敏感、容忍属性与多行、兼容
 *    `escapeTavernTags` 的全角尖括号转义）；普通世界书 / 规则文本一律返回 `false`；
 * 2. 当归一化后的 `userInput` 长度 `>= 60` 且被容器完整包含时返回 `true`；
 * 3. 当长度 `< 60`（短句输入，如「继续」「好的」）时，仅当容器正文去空白后与输入严格相等，
 *    或容器为 `latest_human_message` / `latest_user_message` 且内部含 `<本轮用户输入>` /
 *    `<recall>` / `<supplement>` 之一并完整包含输入时才返回 `true`，防示例词条误伤；
 * 4. 增量轮若因哈希去重未下发该容器，`contextText` 中搜不到容器 → 必然返回 `false`，
 *    保证绝不丢失用户输入。
 */
export function isUserInputCoveredInContext(
  contextText: string,
  userInput: string,
): boolean {
  const rawContext = typeof contextText === 'string' ? contextText : '';
  const rawUser = typeof userInput === 'string' ? userInput : '';
  const normalizedUser = normalizeForCompare(rawUser);
  if (!rawContext.trim() || !normalizedUser) return false;

  const normalizedEscapedUser = normalizeForCompare(escapeTavernTags(rawUser));
  const needles =
    normalizedEscapedUser && normalizedEscapedUser !== normalizedUser
      ? [normalizedUser, normalizedEscapedUser]
      : [normalizedUser];

  const structuredRecallTagPattern =
    /[<＜]\s*(?:本轮用户输入|recall|supplement)(?:\s+[^<>＜＞]*)?\s*[>＞]/i;

  for (const tag of LATEST_USER_CONTAINER_TAGS) {
    const containerPattern = new RegExp(
      `[<＜]\\s*${tag}(?:\\s+[^<>＜＞]*)?\\s*[>＞]([\\s\\S]*?)[<＜]\\s*\\/\\s*${tag}\\s*[>＞]`,
      'gi',
    );
    for (const match of rawContext.matchAll(containerPattern)) {
      const innerRaw = match[1] ?? '';
      const normalizedInner = normalizeForCompare(innerRaw);
      if (!normalizedInner) continue;
      const unescapedNormalizedInner = normalizedInner
        .replace(/＜/g, '<')
        .replace(/＞/g, '>');

      const matchedNeedle = needles.find(
        (needle) =>
          normalizedInner.includes(needle) || unescapedNormalizedInner.includes(needle),
      );
      if (!matchedNeedle) continue;

      if (matchedNeedle.length >= MIN_DIRECT_EMBED_LENGTH) {
        return true;
      }
      if (
        normalizedInner === matchedNeedle ||
        unescapedNormalizedInner === matchedNeedle
      ) {
        return true;
      }
      if (
        (tag === 'latest_human_message' || tag === 'latest_user_message') &&
        structuredRecallTagPattern.test(innerRaw)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 转义会破坏 XML 分区闭合的标签字面量。
 *
 * 只替换尖括号，不改变自然语言内容；覆盖全部分区标签（含 Phase 2 新增的
 * `tavern_incremental_update` / `tavern_core_reminder` 与无感预设变更声明
 * `tavern_preset_delta`）。
 */
export function escapeTavernTags(value: string): string {
  let result = value;
  for (const pattern of SECTION_TAG_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (tag) =>
      tag.replace(/</g, '＜').replace(/>/g, '＞'),
    );
  }
  return result;
}

/**
 * 安全收敛「连续多余空行」与行尾水平空白（纯函数，不改写任何正文语义）。
 *
 * 处理口径（逐字符保真，绝不重排、绝不改写内容）：
 * 1. 先把 `\r\n` / `\r` 统一规范为 `\n`；
 * 2. 识别 Markdown fenced code block（以三个反引号或三个波浪号开头的围栏）：
 *    **围栏内部逐字原样保留**，包括缩进、行尾空白与 3 个以上连续空行；
 * 3. 围栏外部：
 *    - 去掉每行末尾多余的水平空白（`[ \t]+`），连续空行因此也一并收敛；
 *    - 把 3 个及以上连续空行（含仅由空格 / 制表符组成的空行）收敛为标准双换行
 *      `\n\n`，单换行与标准双换行（段落分隔）完全保持不变。
 *
 * 该函数只用于**输出侧**的空行压缩：哈希采集与匹配仍基于原始文本，因此同一
 * 语义内容在前后两轮得到的指纹始终一致，绝不会因压缩而误判为新增内容。
 *
 * @param text 原始文本（可为空串 / 非法输入）。
 * @returns 收敛后的文本；无任何可收敛内容时原样返回（含空串）。
 */
export function collapseExcessBlankLines(text: string): string {
  const source = typeof text === 'string' ? text : '';
  if (!source) return source;
  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized) return '';

  // 第一遍：定位全部 fenced code block 的字符区间（含开闭围栏行本身）。
  // 未闭合的围栏保守地一直保护到文本结尾，绝不误改半开的代码块。
  const fenceRanges: Array<{ start: number; end: number }> = [];
  let inFence = false;
  let fenceChar = '';
  let fenceStart = 0;
  let lineStart = 0;
  for (const line of normalized.split('\n')) {
    const lineEnd = lineStart + line.length;
    const fenceMatch = /^\s*(```|~~~)/.exec(line);
    if (!inFence) {
      if (fenceMatch) {
        inFence = true;
        fenceChar = fenceMatch[1]?.charAt(0) ?? '`';
        fenceStart = lineStart;
      }
    } else if (fenceMatch && fenceMatch[1]?.charAt(0) === fenceChar) {
      inFence = false;
      fenceRanges.push({ start: fenceStart, end: lineEnd });
    }
    lineStart = lineEnd + 1;
  }
  if (inFence) fenceRanges.push({ start: fenceStart, end: normalized.length });

  // 第二遍：围栏区间逐字保留，区间之外只做两项无损清理。
  const cleanPlainSegment = (segment: string): string =>
    segment
      .replace(/[ \t]+$/gm, '')
      .replace(/\n(?:[ \t]*\n){2,}/g, '\n\n');
  let result = '';
  let cursor = 0;
  for (const range of fenceRanges) {
    result += cleanPlainSegment(normalized.slice(cursor, range.start));
    result += normalized.slice(range.start, range.end);
    cursor = range.end;
  }
  result += cleanPlainSegment(normalized.slice(cursor));
  return result;
}

/** 按 `\n\n+` 拆分为语义段落，去除空白并丢弃空段。 */
export function splitSemanticBlocks(value: string): string[] {
  return value
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
}

function cleanupMessageContent(content: unknown): string {
  return escapeTavernTags(contentToText(content).trim());
}

/** `parsePromptMessages()` 的可选行为开关（缺省时与旧版逐字节一致）。 */
export interface ParsePromptMessagesOptions {
  /**
   * 兼容「末尾 assistant 预填」的历史（可选，默认 `false`）。
   *
   * 部分酒馆预设会在最后一层放一条 assistant 消息作为**本轮回复的起始前缀**
   * （预填 / prefill）。它并不是历史对话：若原样进入 `dialogueMessages`，
   * 下一轮的层快照就会多出一条 assistant，而酒馆侧此时并没有这条消息，
   * `findDialogueDivergence` 会稳定判定分叉并每轮灌入 `### Synced Dialogue`。
   *
   * 开启后：`parsePromptMessages` 把这条预填从历史里剥离并记录到
   * {@link ParsedPromptMessages.trailingAssistantPrefill}，调用方再以
   * `### Prefill Hint` 的形式把它干净地追加到提示词尾部。
   */
  compatAssistantPrefill?: boolean;
  /**
   * 本轮是否为「续写」（Continue）。
   *
   * 续写轮末尾的 assistant 消息是**上一轮真实回复**（酒馆里确实存在），
   * 绝不能当作预填剥离，否则历史对齐会少一条。因此该开关对续写轮一律不生效。
   */
  isContinue?: boolean;
}

/**
 * 解析 Chat Completion 消息为结构化视图（不产生任何输出文本）。
 *
 * 同一份结果同时服务 `flattenPromptMessages()`（模式 A 兼容层）与
 * `diff-engine.ts`（模式 A/B 段落哈希）。
 *
 * @param messages SillyTavern 后端构造的 OpenAI 消息数组。
 * @param lastUserInput Antigravity 原生用户输入（用于末尾 user 消息去重）。
 * @param options 可选行为开关；缺省时与旧版逐字节一致（100% 向后兼容）。
 */
export function parsePromptMessages(
  messages: readonly ChatMessage[] | undefined | null,
  lastUserInput: string,
  options?: ParsePromptMessagesOptions,
): ParsedPromptMessages {
  const empty: ParsedPromptMessages = {
    prefixSystemBlocks: [],
    dialogueMessages: [],
    inlineSystemBlocks: [],
    hadDuplicateTailUser: false,
    hadCoveredTailUser: false,
    orderedEntries: [],
  };
  if (!Array.isArray(messages) || messages.length === 0) return empty;

  const normalized: Array<{ role: string; content: string }> = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const content = cleanupMessageContent(message.content);
    if (!content) continue;
    normalized.push({ role: String(message.role ?? 'user'), content });
  }
  if (normalized.length === 0) return empty;

  // 末尾 user 消息去重（覆盖判定优先，两条路径互斥、绝不重叠）：
  //   1) 已被尾部内联 system 块完整承载 —— NAI 数据库召回改写场景；
  //   2) 与 Antigravity 原生输入重复 —— 有 Post-History 尾块时同样生效。
  let hadDuplicateTailUser = false;
  let duplicateTailUserContent: string | undefined;
  let hadCoveredTailUser = false;
  let coveredTailUserContent: string | undefined;
  /** 兼容预填：被剥离的末尾 assistant 预填正文（绝不进入历史视图）。 */
  let trailingAssistantPrefill: string | undefined;

  // 末尾对话消息（user / assistant）以及它**之后**出现的 system / tool 正文。
  // 只有「最后一条对话消息」才允许参与去重，历史楼层永远不受影响。
  let tailBlocks: string[] = [];
  let lastDialogueIndex = normalized.length - 1;
  while (lastDialogueIndex >= 0) {
    const candidate = normalized[lastDialogueIndex];
    if (!candidate || (candidate.role !== 'system' && candidate.role !== 'tool')) break;
    tailBlocks.unshift(candidate.content);
    lastDialogueIndex -= 1;
  }
  let tailDialogue = lastDialogueIndex >= 0 ? normalized[lastDialogueIndex] : undefined;

  // ---- 兼容预填（compatAssistantPrefill）------------------------------
  // 末尾是一条 assistant 预填，且它之前**至少还有一条 user 消息**时，才把它
  // 当作「本轮回复的起始前缀」剥离：
  // 1. 续写轮（isContinue）绝不剥离 —— 那条 assistant 是上一轮的真实回复；
  // 2. 只有问候语（其前没有 user 消息）的空聊天绝不剥离；
  // 3. 剥离后必须重新扫描 `lastDialogueIndex`：把这条预填与真实末尾 user 消息
  //    之间的 system / tool 块收进 `tailBlocks`，让真实末尾 user 消息继续走
  //    标准的 hadCoveredTailUser / hadDuplicateTailUser 去重口径。
  if (
    options?.compatAssistantPrefill === true &&
    options?.isContinue !== true &&
    tailDialogue &&
    tailDialogue.role === 'assistant' &&
    normalized
      .slice(0, lastDialogueIndex)
      .some((message) => message.role === 'user')
  ) {
    trailingAssistantPrefill = tailDialogue.content;
    normalized.splice(lastDialogueIndex, 1);
    // 重新扫描新的末尾：从「已删除位置」继续向前吸收 system / tool 块。
    let scanIndex = lastDialogueIndex - 1;
    const betweenBlocks: string[] = [];
    while (scanIndex >= 0) {
      const candidate = normalized[scanIndex];
      if (!candidate || (candidate.role !== 'system' && candidate.role !== 'tool')) break;
      betweenBlocks.unshift(candidate.content);
      scanIndex -= 1;
    }
    if (betweenBlocks.length > 0) tailBlocks = [...betweenBlocks, ...tailBlocks];
    lastDialogueIndex = scanIndex;
    tailDialogue = scanIndex >= 0 ? normalized[scanIndex] : undefined;
  }

  if (tailDialogue && tailDialogue.role === 'user') {
    // 路径 1（优先）：已被尾部 system 块完整承载 —— 直接剥离，绝不重复。
    if (
      tailBlocks.length > 0 &&
      isTailUserCoveredBySystemBlocks(tailBlocks, tailDialogue.content)
    ) {
      coveredTailUserContent = tailDialogue.content;
      normalized.splice(lastDialogueIndex, 1);
      hadCoveredTailUser = true;
    } else if (
      // 路径 2：与 Antigravity 原生输入重复 —— 不再受 tailBlocks.length === 0
      // 的互斥限制。修复「有尾块即盲区」：ST 后处理为 None 时，尾部仍可能有
      // Post-History system 块，旧逻辑会整段跳过本判定，把本轮普通用户输入留在
      // dialogueMessages 里，导致下一轮历史多一条、触发假分叉。
      // 仅当尾部块达到 Post-History 规则块规模时才启用，保持短提示的既有语义。
      isDuplicateUserMessage(tailDialogue.content, lastUserInput) &&
      (tailBlocks.length === 0 || tailBlocksReachPostHistoryScale(tailBlocks))
    ) {
      duplicateTailUserContent = tailDialogue.content;
      normalized.splice(lastDialogueIndex, 1);
      hadDuplicateTailUser = true;
    }
  }
  if (normalized.length === 0) {
    return {
      ...empty,
      hadDuplicateTailUser,
      ...(duplicateTailUserContent ? { duplicateTailUserContent } : {}),
      hadCoveredTailUser,
      ...(coveredTailUserContent ? { coveredTailUserContent } : {}),
      ...(trailingAssistantPrefill ? { trailingAssistantPrefill } : {}),
    };
  }

  const prefixSystemBlocks: string[] = [];
  const inlineSystemBlocks: string[] = [];
  const dialogueMessages: PromptDialogueMessage[] = [];
  const orderedEntries: PromptOrderedEntry[] = [];
  let sawNonSystem = false;

  for (const message of normalized) {
    if (message.role === 'system') {
      if (!sawNonSystem) {
        prefixSystemBlocks.push(...splitSemanticBlocks(message.content));
      } else {
        inlineSystemBlocks.push(...splitSemanticBlocks(message.content));
        orderedEntries.push({ kind: 'note', content: message.content });
      }
      continue;
    }

    sawNonSystem = true;
    if (message.role === 'assistant') {
      dialogueMessages.push({ role: 'assistant', content: message.content });
      orderedEntries.push({
        kind: 'dialogue',
        role: 'assistant',
        content: message.content,
      });
    } else if (message.role === 'tool') {
      inlineSystemBlocks.push(...splitSemanticBlocks(message.content));
      orderedEntries.push({ kind: 'note', content: message.content });
    } else {
      dialogueMessages.push({ role: 'user', content: message.content });
      orderedEntries.push({ kind: 'dialogue', role: 'user', content: message.content });
    }
  }

  return {
    prefixSystemBlocks,
    dialogueMessages,
    inlineSystemBlocks,
    hadDuplicateTailUser,
    ...(duplicateTailUserContent ? { duplicateTailUserContent } : {}),
    hadCoveredTailUser,
    ...(coveredTailUserContent ? { coveredTailUserContent } : {}),
    orderedEntries,
    ...(trailingAssistantPrefill ? { trailingAssistantPrefill } : {}),
  };
}

/**
 * 渲染 `### Prefill Hint` 分区（兼容预填的落地形态）。
 *
 * 只搬运预设自己写下的起始前缀正文，绝不附加任何插件自造的人设 / 文风规则。
 *
 * @param prefillText 被剥离的末尾 assistant 预填正文。
 * @returns 可直接追加到提示词尾部的分区文本；空正文返回空串。
 */
export function formatPrefillHint(prefillText: string): string {
  const content = String(prefillText ?? '').trim();
  if (!content) return '';
  return `### Prefill Hint\nContinue or align your reply with this requested opening prefix/format:\n${content}`;
}

/* ------------------------------------------------------------------ *
 * XML 分区格式化工具
 * ------------------------------------------------------------------ */

/** 中性 Markdown 分段标题：全部 prefix system 段落。 */
export function formatSystemContext(blocks: readonly string[]): string {
  if (blocks.length === 0) return '';
  return `### Context\n${blocks.join('\n\n')}`;
}

/** 中性 Markdown 分段标题：按原始顺序的对话与穿插 `[System Note]`。 */
export function formatDialogueAndNotes(entries: readonly PromptOrderedEntry[]): string {
  if (entries.length === 0) return '';
  const lines = entries.map((entry) => {
    if (entry.kind === 'note') return `[System Note] ${entry.content}`;
    return entry.role === 'assistant'
      ? `[Assistant] ${entry.content}`
      : `[User] ${entry.content}`;
  });
  return `### Recent Dialogue\n${lines.join('\n\n')}`;
}

/** 中性 Markdown 分段标题：仅本轮新增或变更的段落。 */
export function formatIncrementalUpdate(blocks: readonly string[]): string {
  if (blocks.length === 0) return '';
  return `### Updated Context\n${blocks.join('\n\n')}`;
}

/**
 * 中性 Markdown 分段标题：已对齐到当前层的对话事实。
 *
 * 仅在层回退或编辑/划卡/删除导致历史分叉时输出，用于将剧情上下文严格对齐；
 * 正常前进轮次绝不输出，避免重复灌历史。
 */
export function formatRecentContextSync(
  messages: readonly PromptDialogueMessage[],
  note = '以下是当前已对齐的剧情对话（按时间顺序，截止到本轮用户消息之前），请以此为唯一剧情基准继续叙事，不要复述这些内容。',
): string {
  if (messages.length === 0) return '';
  const lines = messages.map((message) =>
    message.role === 'assistant'
      ? `[Assistant] ${message.content}`
      : `[User] ${message.content}`,
  );
  return `### Synced Dialogue\n${note}\n${lines.join('\n\n')}`;
}

/** 中性 Markdown 分段标题：防遗忘刷新的核心设定/规则（绝不含历史对话）。 */
export function formatCoreReminder(blocks: readonly string[]): string {
  if (blocks.length === 0) return '';
  return `### Key Notes\n${blocks.join('\n\n')}`;
}

/**
 * 中性 Markdown 分段标题：本轮相对上一轮的规则条目停用 / 更新 / 切换声明。
 *
 * 只搬运「旧规则已作废」这一最小事实，由 Diff 引擎在检测到配置变化时输出；
 * 无变化时该函数根本不会被调用，正常轮次仍是 0 字节。
 */
export function formatPresetDelta(lines: readonly string[]): string {
  const body = (Array.isArray(lines) ? lines : [])
    .map((line) => String(line ?? '').trim())
    .filter((line) => line.length > 0)
    .join('\n');
  if (!body) return '';
  return `### Configuration Changes\n${body}`;
}

/** `formatRetryUserInput` 的可选行为开关（缺省时与旧版逐字节一致）。 */
export interface RetryUserInputOptions {
  /**
   * 并行 Swipe 重抽（保留原楼层为 `1/N`、把新回复写到 `N/N`）。
   *
   * 为 `true` 时只额外声明「请生成一份全新的替代回复，忽略同一输入下的任何
   * 既有草稿」，绝不重复搬运原文台词的语义说明，也不含任何品牌字样；
   * 为 `false` / 缺省时输出与旧版 100% 相同（`### Retried Input\n${content}`）。
   */
  isParallelSwipe?: boolean;
}

/**
 * 中性 Markdown 分段标题：`!retry` 重抽时透传被重抽轮的原用户台词。
 *
 * 仅做原文透传，绝不附加任何插件自造的人设 / 输出格式规则。
 *
 * @param userInput 被重抽轮的真实用户台词（绝不是 `!retry` 本身）。
 * @param options 可选行为开关；缺省时输出与旧版逐字节一致（100% 向后兼容）。
 */
export function formatRetryUserInput(
  userInput: string,
  options?: RetryUserInputOptions,
): string {
  const content = escapeTavernTags(String(userInput ?? '').trim());
  if (!content) return '';
  if (options?.isParallelSwipe === true) {
    // 并行 Swipe：旧版本仍在酒馆楼层里（`1/N`），必须明确告知模型这是同一
    // 输入下的**另一份草稿**，避免它把上方同轮回复当成已经定稿的历史续写。
    return `### Retried Input\nGenerate a fresh alternative response to the input below, disregarding any previous draft reply to this same input.\n\n${content}`;
  }
  return `### Retried Input\n${content}`;
}

/**
 * 中性极短定稿声明（情况 A：同轮并行草稿已存在，但玩家就停留在最新版）。
 *
 * 场景：上一轮在酒馆里抽过多张并行卡（`1/N` … `N/N`），玩家最终选了最新
 * 一版并继续发下一句。此时绝不重复灌入原文（那会把同轮废弃草稿又放大一遍），
 * 只用一句最小事实声明「上一轮只有最终选中版本才是定稿」，防止模型被提示词
 * 里残留的旧草稿串戏。
 *
 * 红线：纯中性英文，绝不含任何 SillyTavern / Tavern / AGY 品牌字样，也绝不
 * 附加插件自造的人设 / 角色扮演规则。
 */
export function formatCanonicalSelectionNotice(): string {
  return `### Canonical Selection\nFor the previous turn, only the final selected response is canonical. Disregard all earlier alternative drafts from that same turn and continue solely from the final version.`;
}

/**
 * 压平 Chat Completion 消息（Phase 1 行为兼容）。
 *
 * 只输出酒馆原生内容：`<tavern_system_context>`（预设 Main Prompt / 角色卡 /
 * 世界书 / 示例对话）+ `<tavern_dialogue_and_notes>`（开场白、对话与 inline
 * `[System Note]`）。插件不再追加任何自造的 `<tavern_output_rules>`。
 *
 * @param messages SillyTavern 后端构造的 OpenAI 消息数组。
 * @param lastUserInput Antigravity `PreInvocation` 的原生用户输入。
 * @returns 可直接注入的系统提示词；无有效上下文时返回空字符串。
 */
export function flattenPromptMessages(
  messages: readonly ChatMessage[] | undefined | null,
  lastUserInput: string,
): string {
  if (!Array.isArray(messages) || messages.length === 0) return '';

  const parsed = parsePromptMessages(messages, lastUserInput);
  if (
    parsed.prefixSystemBlocks.length === 0 &&
    parsed.orderedEntries.length === 0
  ) {
    return '';
  }

  const sections: string[] = [];
  const systemContext = formatSystemContext(parsed.prefixSystemBlocks);
  if (systemContext) sections.push(systemContext);

  const dialogue = formatDialogueAndNotes(parsed.orderedEntries);
  if (dialogue) sections.push(dialogue);

  // 只压缩「连续多余空行」与行尾水平空白，绝不改动任何正文语义。
  return collapseExcessBlankLines(sections.join('\n\n'));
}
