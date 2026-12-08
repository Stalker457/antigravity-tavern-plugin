/**
 * PreInvocation `action=block` 的统一决策层。
 *
 * Step 12B-Split-Fix：窗口启动已迁移到持久 ST Server（`BridgeCoordinator`），
 * 本模块严格只做 0 Token 纯文本阻断：
 * - 从 Bridge 响应中提取干净的纯文本（绝不输出 Markdown / `sidecar://`）；
 * - 永远返回 `errorMessage + terminate` 的唯一阻断形态；
 * - 绝不 spawn 浏览器 / PowerShell，也不读取任何窗口状态。
 *
 * 本模块无副作用，便于单元测试。
 */
import { blockOutput, type PrepareResponse } from './common.js';

/** 历史兼容依赖（Step 12B-Split-Fix 起 Hook 侧永不再启动窗口）。 */
export interface PrepareBlockDecisionDeps {
  /** @deprecated 仅为旧调用签名兼容保留，传入后也会被忽略。 */
  launch?: (url: string) => unknown;
}

/** 阻断文案兜底：任何字段都为空时的最终纯文本。 */
export const PREPARE_BLOCK_FALLBACK_TEXT = '已由酒馆插件拦截。';

/** 提取干净的纯文本：优先 userMarkdown，其次 message，最后中文兜底。 */
export function resolvePrepareBlockText(
  response: Pick<PrepareResponse, 'userMarkdown' | 'message'>,
): string {
  return (
    response.userMarkdown?.trim() ||
    response.message?.trim() ||
    PREPARE_BLOCK_FALLBACK_TEXT
  );
}

/**
 * 处理 `action=block`：只输出纯文本 + terminate。
 *
 * 入参刻意只声明 `userMarkdown` / `message` 两个字段：Bridge 响应里任何
 * 窗口类指令（历史字段已从 `PrepareResponse` 移除）都不会被本模块读取，
 * 更不会被转成任何副作用；真正的开窗由持久 ST Server 在 `/prepare` 内
 * fire-and-forget 完成。
 *
 * @param deps 历史兼容参数，当前实现完全忽略。
 */
export function handlePrepareBlockDecision(
  response: Pick<PrepareResponse, 'userMarkdown' | 'message'>,
  _deps: PrepareBlockDecisionDeps = {},
): Record<string, unknown> {
  return blockOutput(resolvePrepareBlockText(response));
}
