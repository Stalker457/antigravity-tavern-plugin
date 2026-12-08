/**
 * Bridge 统一脱敏日志辅助。
 *
 * 硬约束（零敏感信息）：
 * - 绝不输出 `bridgeSecret`、Bearer token、`userInput`、角色设定或回复正文；
 * - 只允许阶段名、短 ID（前 8 位）、布尔、计数、长度、状态与错误原因；
 * - 所有日志走 `console.log`，由 Launcher 记录进 `PLUGIN_DATA/launcher.log` 的 `[st:out]`。
 */

/** `/ui/trace` 常规阶段请求体上限：4 KB。 */
export const TRACE_BODY_LIMIT_BYTES = 4 * 1024;

/** `calling_generate` 阶段请求体上限：32 KB（容纳完整活跃预设快照，避免截断尾部条目）。 */
export const CALLING_GENERATE_TRACE_LIMIT_BYTES = 32 * 1024;

/** 追踪详情最大嵌套深度（避免深层对象撑爆日志）。 */
const TRACE_MAX_DEPTH = 3;

/** 明确丢弃的敏感字段名（大小写不敏感，完全匹配）。 */
const DROPPED_KEY =
  /^(?:userinput|content|mes|secret|token|authorization|bridgesecret|apikey|api_key|password|bearer)$/i;

/** 需要截断成短 ID 的字段名。 */
const ID_KEY = /^(?:turnToken|clientId|conversationId)$/i;

/** 单条日志中字符串的最大长度。 */
const MAX_STRING_LENGTH = 160;

/** 只保留前 8 位，足够关联同一次回合又不泄露完整令牌。 */
export function shortId(value: unknown): string {
  const text = String(value ?? '');
  return text.length > 8 ? text.slice(0, 8) : text;
}

/** 把任意值压成单行短文本（用于错误原因 / 状态）。 */
export function previewText(value: unknown, maxLength = MAX_STRING_LENGTH): string {
  const text = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** `[bridge]` 里程碑日志统一出口。 */
export function bridgeLog(message: string): void {
  console.log(`[bridge] ${message}`);
}

/** `[bridge:ui]` 前端追踪日志统一出口。 */
export function bridgeUiLog(payload: Record<string, unknown>): void {
  console.log(`[bridge:ui] ${JSON.stringify(payload)}`);
}

/** 递归脱敏：丢弃敏感键，ID 截短，字符串压单行并限长。 */
function sanitizeTraceValue(value: unknown, depth: number): unknown {
  if (value === null) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return previewText(value);

  if (depth >= TRACE_MAX_DEPTH) return '[depth]';

  if (Array.isArray(value)) {
    return value
      .slice(0, 10)
      .map((item) => sanitizeTraceValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const safe: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (DROPPED_KEY.test(key) || item === undefined) continue;
      if (ID_KEY.test(key)) {
        safe[key] = shortId(item);
        continue;
      }
      if (
        key === 'presetSnapshot' &&
        item &&
        typeof item === 'object' &&
        !Array.isArray(item)
      ) {
        const snap = item as Record<string, unknown>;
        safe[key] = {
          presetName: previewText(snap.presetName ?? ''),
          entryCount: Array.isArray(snap.entries) ? snap.entries.length : 0,
        };
        continue;
      }
      safe[key] = sanitizeTraceValue(item, depth + 1);
    }
    return safe;
  }

  return null;
}

/** `/ui/trace` 校验与脱敏结果。 */
export type TraceSanitizeResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: 'invalid_body' | 'payload_too_large' };

/**
 * 校验并脱敏 `/ui/trace` 请求体。
 *
 * 先按原始序列化大小做 4 KB 门禁，超限返回 `payload_too_large`（路由映射 413）；
 * 再递归剔除敏感字段并截短 `turnToken` / `clientId` / `conversationId`。
 */
export function sanitizeTraceBody(input: unknown): TraceSanitizeResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'invalid_body' };
  }

  let serialized = '';
  try {
    serialized = JSON.stringify(input) ?? '';
  } catch {
    return { ok: false, reason: 'invalid_body' };
  }
  const stage = String((input as Record<string, unknown>).stage ?? '').trim();
  const limitBytes =
    stage === 'calling_generate'
      ? CALLING_GENERATE_TRACE_LIMIT_BYTES
      : TRACE_BODY_LIMIT_BYTES;
  if (Buffer.byteLength(serialized, 'utf8') > limitBytes) {
    return { ok: false, reason: 'payload_too_large' };
  }

  return { ok: true, value: sanitizeTraceValue(input, 0) as Record<string, unknown> };
}
