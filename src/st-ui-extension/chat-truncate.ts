/**
 * 原始 `context.chat` 长度截断计划（Step 11.6，纯函数，便于回归测试）。
 *
 * 层回退游标 `targetLength` 是浏览器在**每轮生成前**直接读取的
 * `context.chat.length`，因此这里绝不再按「非 system 对话条数」换算，
 * 也绝不跳过 `is_system: true` 的插件召回楼层。
 */

export interface RawChatTruncationPlan {
  /** 截断前原始长度。 */
  before: number;
  /** 精确的数组截断下标（`splice(cutIndex)`）。 */
  cutIndex: number;
  /** 截断后原始长度。 */
  after: number;
  /** 被移除的消息条数。 */
  removed: number;
  /** 是否需要真正执行截断。 */
  shouldTruncate: boolean;
}

/** 截断计划可选策略（全部可选，旧调用点原行为逐字不变）。 */
export interface RawChatTruncationOptions {
  /**
   * 是否允许把整条聊天清空（`cutIndex === 0`）。
   *
   * 缺省 `false`：`targetLength === 0` 一律按「目标长度非法」处理，
   * 直接拒绝清空整条聊天，与服务端 P0-1 形成前后端双保险；
   * 只有显式传入 `{ allowEmpty: true }` 才会真正截断到 0 条。
   */
  allowEmpty?: boolean;
}

/**
 * 计算原始 chat 数组的截断计划。
 *
 * - `targetLength` 非法 / 负数 → 不截断；
 * - `targetLength === 0` 且未显式 `{ allowEmpty: true }` → 不截断
 *   （拒绝清空整条聊天，防止上游把「缺失游标」误判成「截断到 0」）；
 * - `targetLength >= chat.length` → 不截断（绝不反向补消息）；
 * - 其余情况：`cutIndex = Math.max(0, Math.trunc(targetLength))`，
 *   包含 `is_system` 在内的所有尾部消息一并移除。
 */
export function planRawChatTruncation(
  chatLength: number,
  targetLength: number,
  options: RawChatTruncationOptions = {},
): RawChatTruncationPlan {
  const safeLength =
    Number.isFinite(chatLength) && chatLength > 0 ? Math.trunc(chatLength) : 0;
  const unchanged: RawChatTruncationPlan = {
    before: safeLength,
    cutIndex: safeLength,
    after: safeLength,
    removed: 0,
    shouldTruncate: false,
  };
  if (!Number.isFinite(targetLength) || targetLength < 0) return unchanged;

  const cutIndex = Math.max(0, Math.trunc(targetLength));
  // 0 长度保护：未显式 allowEmpty 时绝不把整条聊天清空（前后端双保险）。
  if (cutIndex === 0 && options.allowEmpty !== true) return unchanged;
  if (cutIndex >= safeLength) return unchanged;

  return {
    before: safeLength,
    cutIndex,
    after: cutIndex,
    removed: safeLength - cutIndex,
    shouldTruncate: true,
  };
}
