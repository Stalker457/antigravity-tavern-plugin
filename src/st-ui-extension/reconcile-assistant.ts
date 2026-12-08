/**
 * TURN_COMPLETED 正文兜底补写纯逻辑模块。
 *
 * 关键保护：
 * 当流式长连接在生成途中意外中断、SillyTavern 尚未创建本轮新助手占位楼层时，
 * `context.chat` 的末尾仍停留在用户消息（`is_user: true`）。
 * 此时绝不能从末尾倒查并覆盖上一轮的历史助手楼层，而应追加新的助手楼层、
 * 渲染入 DOM、落盘并派发 `MESSAGE_RECEIVED`（让数据库填表等扩展正常收尾）。
 */

export interface ReconcileChatMessage {
  name?: string;
  mes?: string;
  is_user?: boolean;
  is_system?: boolean;
  send_date?: string;
  swipes?: string[];
  swipe_id?: number;
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ReconcileChatContext {
  chat?: ReconcileChatMessage[];
  name2?: string;
  characterName?: string;
  eventSource?: {
    emit?: (event: unknown, ...args: any[]) => Promise<unknown> | unknown;
  };
  eventTypes?: Record<string, string>;
  updateMessageBlock?: (index: number, message: ReconcileChatMessage) => void;
  addOneMessage?: (
    message: ReconcileChatMessage,
    options?: Record<string, unknown>,
  ) => void;
  saveChat?: () => Promise<void>;
  reloadCurrentChat?: () => Promise<void>;
}

export type ReconcileAssistantResult =
  | { action: 'noop' }
  | { action: 'updated'; index: number }
  | { action: 'appended'; index: number };

/**
 * 把 Antigravity 完成回执对齐到 `context.chat`。
 *
 * 规则：
 * 1. 只检查末尾最后一条非 system 消息：
 *    - 若它已是助手消息且正文一致 → `noop`；
 *    - 若它已是助手消息但正文为空或未写完 → 就地补全并保存（`updated`）；
 *    - 若末尾已是用户消息（或尚无非 system 消息）→ 在末尾追加新的助手消息，
 *      绝不跨越用户消息覆盖更早的历史回复（`appended`）。
 */
export async function reconcileAssistantMessageInContext(
  context: ReconcileChatContext | null | undefined,
  reply: string,
  fallbackName?: string,
): Promise<ReconcileAssistantResult> {
  if (!context || !Array.isArray(context.chat) || context.chat.length === 0) {
    return { action: 'noop' };
  }
  if (!reply) return { action: 'noop' };

  let lastNonSystemIndex = -1;
  for (let index = context.chat.length - 1; index >= 0; index -= 1) {
    const message = context.chat[index];
    if (!message || message.is_system === true) continue;
    lastNonSystemIndex = index;
    break;
  }

  const tailMessage =
    lastNonSystemIndex >= 0 ? context.chat[lastNonSystemIndex] : undefined;

  if (tailMessage && tailMessage.is_user !== true) {
    const existing = String(tailMessage.mes ?? '');
    if (existing === reply) return { action: 'noop' };

    tailMessage.mes = reply;
    if (Array.isArray(tailMessage.swipes)) {
      const rawIndex = Number(tailMessage.swipe_id);
      const swipeIndex =
        Number.isFinite(rawIndex) && rawIndex >= 0 ? Math.trunc(rawIndex) : 0;
      // 并行 Swipe 的关键兜底：酒馆原生 `animateSwipe()` 会先把
      // `swipe_id` 推进到 `swipes.length`（新槽位），再由 `Generate('swipe')`
      // 写入正文。若流式连接中途断掉、ST 还没 push 新文本就走到这里，
      // 旧实现（`swipeIndex < swipes.length`）会把这次回复**直接丢弃**，
      // 刷新后新并行版本变成空白 `...` 死槽。
      // 因此：`swipeIndex <= swipes.length` 一律直接写入该槽位（`=` 即追加）。
      if (swipeIndex <= tailMessage.swipes.length) {
        tailMessage.swipes[swipeIndex] = reply;
      } else {
        // 索引越界（脏数据 / 并发竞态）：安全夹紧到末尾并同步 `swipe_id`，
        // 保证正文一定落盘、绝不产生空洞或 `undefined` 索引。
        tailMessage.swipes.push(reply);
        tailMessage.swipe_id = tailMessage.swipes.length - 1;
      }
    }
    try {
      context.updateMessageBlock?.(lastNonSystemIndex, tailMessage);
    } catch {
      // DOM 更新失败时正文仍已写入聊天数组并落盘。
    }
    try {
      await context.saveChat?.();
    } catch {
      // 保存失败不影响 UI。
    }
    return { action: 'updated', index: lastNonSystemIndex };
  }

  const resolvedName =
    String(fallbackName ?? '').trim() ||
    String(context.characterName ?? '').trim() ||
    String(context.name2 ?? '').trim() ||
    'Assistant';
  const newMessage: ReconcileChatMessage = {
    name: resolvedName,
    is_user: false,
    is_system: false,
    send_date: new Date().toISOString(),
    mes: reply,
    swipes: [reply],
    swipe_id: 0,
    extra: {},
  };

  context.chat.push(newMessage);
  const newIndex = context.chat.length - 1;

  if (typeof context.addOneMessage === 'function') {
    try {
      context.addOneMessage(newMessage, { forceId: newIndex });
    } catch {
      // DOM 追加失败时继续落盘，确保刷新后可见。
    }
    try {
      await context.saveChat?.();
    } catch {
      // 保存失败不影响 UI。
    }
  } else {
    try {
      await context.saveChat?.();
    } catch {
      // 忽略。
    }
    try {
      await context.reloadCurrentChat?.();
    } catch {
      // 忽略。
    }
  }

  const messageReceivedEvent = context.eventTypes?.MESSAGE_RECEIVED;
  if (messageReceivedEvent && typeof context.eventSource?.emit === 'function') {
    try {
      await context.eventSource.emit(messageReceivedEvent, newIndex);
    } catch {
      // 第三方扩展监听器异常绝不破坏主链路。
    }
  }

  return { action: 'appended', index: newIndex };
}
