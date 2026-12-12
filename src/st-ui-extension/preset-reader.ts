/**
 * SillyTavern OpenAI 预设只读解析器（用于「按需工具提示词」一键读取当前预设 & 导入预设 JSON）。
 *
 * 设计红线：
 * - 纯函数、零 DOM 依赖、零网络调用、零写盘操作；
 * - 严格只读访问 `context` / `chatCompletionSettings` / `oai_settings`，
 *   绝不写入、删除或重新赋值任何属性，绝不调用 `saveSettings` / `saveSettingsDebounced`；
 * - 复用与 `preset-snapshot.ts` 一致的系统占位符过滤与 `prompt_order` 排序规则。
 */
import { measureToolPromptText } from '../shared/prompt-layers.js';

/** SillyTavern 全局默认 prompt_order 分组使用的虚拟角色 ID（`DUMMY_ID`）。 */
const ST_DUMMY_CHARACTER_ID = 100001;

/** 常见系统占位符标识符（动态填充的角色卡 / 世界书 / 聊天历史，不属于静态预设正文）。 */
export const BUILTIN_MARKER_IDENTIFIERS: ReadonlySet<string> = new Set<string>([
  'chatHistory',
  'worldInfoBefore',
  'worldInfoAfter',
  'charDescription',
  'charPersonality',
  'scenario',
  'dialogueExamples',
  'personaDescription',
]);

/** 预设解析出的单条候选提示词（供勾选导入弹窗展示）。 */
export interface PresetCandidateEntry {
  identifier: string;
  name: string;
  content: string;
  enabledInPreset: boolean;
  bytes: number;
  lines: number;
  exceedsWarning: boolean;
}

/** 预设只读解析成功结果。 */
export interface PresetReadSuccess {
  ok: true;
  presetName: string;
  entries: PresetCandidateEntry[];
}

/** 预设只读解析失败结果（只含可读中文错误，绝不含正文）。 */
export interface PresetReadError {
  ok: false;
  error: string;
}

export type PresetReadResult = PresetReadSuccess | PresetReadError;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function safeString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function parseCharacterId(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return undefined;
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    return Math.trunc(Number(trimmed));
  }
  return undefined;
}

function selectOrderItems(
  promptOrder: unknown[],
  characterId: number | undefined,
): Array<Record<string, unknown>> {
  const groups: Array<{ group: Record<string, unknown>; items: unknown[] }> = [];
  for (const rawGroup of promptOrder) {
    const group = asPlainObject(rawGroup);
    if (!group) continue;
    if (!Array.isArray(group.order) || group.order.length === 0) continue;
    groups.push({ group, items: group.order });
  }
  if (groups.length === 0) return [];

  const toItems = (items: unknown[]): Array<Record<string, unknown>> =>
    items
      .map((item) => asPlainObject(item))
      .filter((item): item is Record<string, unknown> => item !== undefined);

  if (characterId !== undefined) {
    const matched = groups.find(({ group }) => Number(group.character_id) === characterId);
    if (matched) return toItems(matched.items);
  }

  const dummy = groups.find(({ group }) => Number(group.character_id) === ST_DUMMY_CHARACTER_ID);
  if (dummy) return toItems(dummy.items);

  return toItems(groups[0]!.items);
}

function isSystemMarker(prompt: Record<string, unknown>, identifier: string): boolean {
  if (prompt.marker === true) return true;
  return BUILTIN_MARKER_IDENTIFIERS.has(identifier);
}

function extractEntriesFromOaiObject(
  source: Record<string, unknown>,
  characterId: number | undefined,
): PresetCandidateEntry[] {
  const prompts = Array.isArray(source.prompts) ? source.prompts : [];
  const promptByIdentifier = new Map<string, Record<string, unknown>>();
  const orderedPromptIds: string[] = [];

  for (const rawPrompt of prompts) {
    const prompt = asPlainObject(rawPrompt);
    if (!prompt) continue;
    const identifier = safeString(prompt.identifier);
    if (!identifier || promptByIdentifier.has(identifier)) continue;
    promptByIdentifier.set(identifier, prompt);
    orderedPromptIds.push(identifier);
  }

  const promptOrder = Array.isArray(source.prompt_order) ? source.prompt_order : [];
  const orderItems = selectOrderItems(promptOrder, characterId);

  const entries: PresetCandidateEntry[] = [];
  const seen = new Set<string>();

  const pushCandidate = (
    identifier: string,
    prompt: Record<string, unknown>,
    enabledInPreset: boolean,
  ): void => {
    if (seen.has(identifier)) return;
    if (isSystemMarker(prompt, identifier)) return;
    const content = typeof prompt.content === 'string' ? prompt.content : '';
    if (content.trim().length === 0) return;
    seen.add(identifier);
    const name = safeString(prompt.name) || identifier;
    const metrics = measureToolPromptText(content);
    entries.push({
      identifier,
      name,
      content,
      enabledInPreset,
      bytes: metrics.bytes,
      lines: metrics.lines,
      exceedsWarning: metrics.exceedsWarning,
    });
  };

  if (orderItems.length > 0) {
    for (const orderItem of orderItems) {
      const identifier = safeString(orderItem.identifier);
      if (!identifier) continue;
      const prompt = promptByIdentifier.get(identifier);
      if (!prompt) continue;
      pushCandidate(identifier, prompt, orderItem.enabled === true);
    }
  }

  // 补全未出现在 prompt_order 中但存在于 prompts 里的非占位符条目（保持原序）。
  for (const identifier of orderedPromptIds) {
    if (seen.has(identifier)) continue;
    const prompt = promptByIdentifier.get(identifier);
    if (!prompt) continue;
    pushCandidate(identifier, prompt, prompt.enabled === true);
  }

  return entries;
}

/**
 * 只读读取酒馆当前活跃的 OpenAI 预设条目列表。
 *
 * 严禁修改 `context` 或 `chatCompletionSettings` / `oai_settings`。
 */
export function readActivePresetEntries(context: unknown): PresetReadResult {
  try {
    const ctx = asPlainObject(context);
    if (!ctx) {
      return { ok: false, error: '未检测到酒馆上下文，请确认当前处于酒馆页面。' };
    }
    const oaiSettings =
      asPlainObject(ctx.chatCompletionSettings) ?? asPlainObject(ctx.oai_settings);
    if (!oaiSettings) {
      return { ok: false, error: '未检测到当前 OpenAI 预设配置（chatCompletionSettings）。' };
    }
    const presetName = safeString(oaiSettings.preset_settings_openai) || '当前预设';
    const characterId = parseCharacterId(ctx.characterId);
    const entries = extractEntriesFromOaiObject(oaiSettings, characterId);
    if (entries.length === 0) {
      return { ok: false, error: '当前预设中没有可导入的非空静态提示词条目。' };
    }
    return { ok: true, presetName, entries };
  } catch {
    return { ok: false, error: '读取当前预设时发生异常，请重试。' };
  }
}

/**
 * 解析上传的标准 SillyTavern OpenAI 预设 `.json` 文件文本。
 */
export function parsePresetJsonEntries(
  jsonText: string,
  fallbackPresetName = '',
): PresetReadResult {
  if (typeof jsonText !== 'string' || jsonText.trim().length === 0) {
    return { ok: false, error: '预设 JSON 文件为空。' };
  }
  // 兼容 Windows 记事本 / 部分下载工具写入的 UTF-8 BOM：RFC 8259 允许解析器忽略。
  // 若不剥离，BOM + 合法 JSON 会被 JSON.parse 误判为非法格式，导致预设无法导入。
  const normalizedText = jsonText.replace(/^\uFEFF+/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalizedText);
  } catch {
    return { ok: false, error: '预设文件不是合法的 JSON 格式，请检查后重试。' };
  }
  const obj = asPlainObject(parsed);
  if (!obj) {
    return { ok: false, error: '预设 JSON 顶层必须是对象。' };
  }
  if (!Array.isArray(obj.prompts)) {
    return { ok: false, error: '预设 JSON 缺少 prompts 数组，请确认导入的是酒馆 OpenAI 预设文件。' };
  }
  const presetName =
    safeString(obj.name) ||
    safeString(obj.preset_settings_openai) ||
    safeString(fallbackPresetName).replace(/\.json$/i, '') ||
    '导入的预设';
  const entries = extractEntriesFromOaiObject(obj, undefined);
  if (entries.length === 0) {
    return { ok: false, error: '该预设文件中没有可导入的非空静态提示词条目。' };
  }
  return { ok: true, presetName, entries };
}
