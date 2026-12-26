/**
 * ACP 回合关键告警弹窗（需用户手动关闭，绝不自动消失）。
 *
 * 解决痛点：用户在生成期间切出标签页或窗口，2 分钟后返回时 5 秒短 Toast 早已消失，
 * 聊天框又无新回复，完全不知道刚才发生了什么。
 *
 * 设计红线：
 * - 零第三方依赖、纯原生 DOM API（`textContent` 逐字渲染，零 `innerHTML` 拼装）；
 * - **绝不设任何自动关闭定时器**，且点击暗色遮罩也不关闭，用户可点按钮或按 Escape 关闭；
 * - 绝不调用 `window.alert` / `window.confirm`；
 * - Safari 16 语法兼容，全部文案零方位词。
 */
import type { AcpTurnErrorEvent } from './acp-types.js';

export const TURN_ERROR_ALERT_MODAL_ID = 'agy-turn-error-alert-modal';

export interface TurnErrorAlertBullet {
  lead: string;
  body: string;
}

export interface TurnErrorAlertCopy {
  kind: 'rate_or_moderation_429' | 'content_safety';
  badge: string;
  title: string;
  happened: string;
  reasons: readonly TurnErrorAlertBullet[];
  actions: readonly TurnErrorAlertBullet[];
}

export interface TurnErrorAlertModalOptions {
  doc?: Document;
  onOpenUsage?: () => void;
  onOpenLogs?: () => void;
}

export interface TurnErrorAlertModalHandle {
  readonly root: HTMLElement;
  show: (event: AcpTurnErrorEvent) => void;
  close: () => void;
  isOpen: () => boolean;
  dispose: () => void;
}

function isRateOrModeration429(event: AcpTurnErrorEvent): boolean {
  if (event.httpStatus === 429) return true;
  const upper = String(event.errorCode ?? '').trim().toUpperCase();
  return (
    upper.includes('429') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA_EXHAUSTED') ||
    upper.includes('RATE_LIMIT')
  );
}

function isContentSafetyError(event: AcpTurnErrorEvent): boolean {
  const upper = String(event.errorCode ?? '').trim().toUpperCase();
  return upper.includes('SAFETY') || upper.includes('RECITATION');
}

/**
 * 判定该回合错误是否需要弹出「必须手动关闭」的强提醒弹窗。
 *
 * 仅对容易被用户切出后错过的 429（外审 / 限流 / 额度）与内容安全拦截启用，
 * 避免对普通瞬态操作造成过度弹窗打扰。
 */
export function shouldShowPersistentTurnErrorModal(event: AcpTurnErrorEvent): boolean {
  return isRateOrModeration429(event) || isContentSafetyError(event);
}

/** 根据脱敏后的错误事件组装「发生了什么 / 为什么 / 怎么做」三段清晰说明。 */
export function buildTurnErrorAlertCopy(event: AcpTurnErrorEvent): TurnErrorAlertCopy {
  const code = String(event.errorCode ?? '').trim() || '429 RESOURCE_EXHAUSTED';
  if (isContentSafetyError(event)) {
    return {
      kind: 'content_safety',
      badge: '内容安全拦截',
      title: '本轮生成已被上游内容安全审查拦截',
      happened:
        '上游返回内容安全或引用审查拦截（' + code + '），本轮生成已中止。',
      reasons: [
        {
          lead: '触发上游安全审查策略：',
          body: '本轮用户输入、角色卡设定、世界书条目或预设规则中包含命中上游安全审查的表达。',
        },
      ],
      actions: [
        {
          lead: '调整触发内容：',
          body: '排查并温和改写本轮输入或最近新增的设定/预设词句后重新发送。',
        },
        {
          lead: '查看完整记录：',
          body: '可前往控制台「诊断日志」核对具体错误码与时间戳。',
        },
      ],
    };
  }

  return {
    kind: 'rate_or_moderation_429',
    badge: '429 拦截 / 限流提醒',
    title: '本轮生成失败：上游返回 429',
    happened: '上游返回 ' + code + '，本次生成已中止。仅凭错误码无法确定具体原因。',
    reasons: [
      {
        lead: '可能触发上游内容外审或风控路由：',
        body: '即使账号仍有剩余额度，本轮输入、预设、世界书或对话内容也可能触发审查。',
      },
      {
        lead: '可能是额度耗尽或短时限流：',
        body: '当前模型池的 5 小时或每周额度可能已用尽，短时间内请求过于密集也可能触发限流。',
      },
    ],
    actions: [
      {
        lead: '先核对剩余额度：',
        body: '可在状态栏直接查看当前模型池剩余额度，或点击「打开用量统计」查看详情。',
      },
      {
        lead: '若仍有剩余额度：',
        body: '可稍后重试。若问题持续，可检查并精简本轮输入、预设规则、角色卡或世界书中最近新增的内容。',
      },
      {
        lead: '若额度已耗尽或遇短时限流：',
        body: '请切换其他模型池、等待额度刷新，或在控制台切换其他可用账号。',
      },
    ],
  };
}

function formatClockTime(ts: number): string {
  const value = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
  const date = new Date(value);
  const pad = (n: number): string => (n < 10 ? '0' + String(n) : String(n));
  return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}

function createEl<K extends keyof HTMLElementTagNameMap>(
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

export function createTurnErrorAlertModal(
  options: TurnErrorAlertModalOptions = {},
): TurnErrorAlertModalHandle {
  const doc = options.doc ?? globalThis.document;
  let disposed = false;
  let open = false;
  let previousFocus: HTMLElement | null = null;

  const backdrop = createEl(doc, 'div', 'agy-turn-alert-backdrop agy-hidden');
  backdrop.id = TURN_ERROR_ALERT_MODAL_ID;
  backdrop.dataset.open = 'false';
  backdrop.setAttribute('role', 'alertdialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', TURN_ERROR_ALERT_MODAL_ID + '-title');

  const card = createEl(doc, 'div', 'agy-turn-alert-card');

  const header = createEl(doc, 'div', 'agy-turn-alert-header');
  const headerMain = createEl(doc, 'div', 'agy-turn-alert-header-main');
  const badgeEl = createEl(doc, 'span', 'agy-turn-alert-badge');
  const titleEl = createEl(doc, 'h3', 'agy-turn-alert-title');
  titleEl.id = TURN_ERROR_ALERT_MODAL_ID + '-title';
  headerMain.append(badgeEl, titleEl);

  const closeIconBtn = createEl(doc, 'button', 'agy-turn-alert-close', '×');
  closeIconBtn.type = 'button';
  closeIconBtn.setAttribute('aria-label', '关闭弹窗');
  header.append(headerMain, closeIconBtn);

  const metaRow = createEl(doc, 'div', 'agy-turn-alert-meta');
  const body = createEl(doc, 'div', 'agy-turn-alert-body');

  const footer = createEl(doc, 'div', 'agy-turn-alert-footer');
  const actionsRow = createEl(doc, 'div', 'agy-turn-alert-actions');

  const usageBtn = createEl(doc, 'button', 'agy-turn-alert-btn', '打开用量统计');
  usageBtn.type = 'button';
  const logsBtn = createEl(doc, 'button', 'agy-turn-alert-btn', '查看诊断日志');
  logsBtn.type = 'button';
  const ackBtn = createEl(
    doc,
    'button',
    'agy-turn-alert-btn agy-turn-alert-btn-primary',
    '我知道了',
  );
  ackBtn.type = 'button';

  if (options.onOpenUsage) actionsRow.append(usageBtn);
  if (options.onOpenLogs) actionsRow.append(logsBtn);
  actionsRow.append(ackBtn);
  footer.append(actionsRow);

  card.append(header, metaRow, body, footer);
  backdrop.append(card);

  const clearChildren = (node: HTMLElement): void => {
    if (typeof node.replaceChildren === 'function') {
      node.replaceChildren();
      return;
    }
    node.textContent = '';
  };

  const renderSection = (
    heading: string,
    items: readonly (string | TurnErrorAlertBullet)[],
    ordered = false,
  ): HTMLElement => {
    const section = createEl(doc, 'section', 'agy-turn-alert-section');
    const h = createEl(doc, 'div', 'agy-turn-alert-section-title', heading);
    section.append(h);
    if (items.length === 1 && typeof items[0] === 'string') {
      section.append(createEl(doc, 'p', 'agy-turn-alert-paragraph', items[0]));
    } else {
      const list = createEl(doc, ordered ? 'ol' : 'ul', 'agy-turn-alert-list');
      for (const item of items) {
        const li = createEl(doc, 'li', 'agy-turn-alert-list-item');
        if (typeof item === 'string') {
          li.textContent = item;
        } else {
          const strong = createEl(doc, 'strong', 'agy-turn-alert-lead', item.lead);
          const span = createEl(doc, 'span', undefined, item.body);
          li.append(strong, span);
        }
        list.append(li);
      }
      section.append(list);
    }
    return section;
  };

  const close = (): void => {
    doc.removeEventListener('keydown', onKeyDown, true);
    open = false;
    backdrop.dataset.open = 'false';
    backdrop.classList.add('agy-hidden');
    const target = previousFocus;
    previousFocus = null;
    if (target && target.isConnected !== false) target.focus?.();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    event.preventDefault?.();
    const buttons = Array.from(card.querySelectorAll('button')).filter((button) => {
      if (button.disabled || button.hidden || button.isConnected === false) return false;
      const style = doc.defaultView?.getComputedStyle(button);
      return style?.display !== 'none' && style?.visibility !== 'hidden';
    });
    if (!buttons.length) return;
    const index = buttons.findIndex((button) => button === doc.activeElement);
    const next = event.shiftKey
      ? (index <= 0 ? buttons.length - 1 : index - 1)
      : (index + 1) % buttons.length;
    buttons[next]?.focus?.();
  };

  const show = (event: AcpTurnErrorEvent): void => {
    if (disposed) return;
    if (!open) {
      doc.addEventListener('keydown', onKeyDown, true);
      const active = doc.activeElement;
      const ElementType = doc.defaultView?.HTMLElement;
      if (active && (!ElementType || active instanceof ElementType) &&
          'focus' in active && typeof active.focus === 'function' && !backdrop.contains?.(active)) {
        previousFocus = active as HTMLElement;
      }
    }
    const copy = buildTurnErrorAlertCopy(event);
    backdrop.dataset.kind = copy.kind;
    badgeEl.textContent = copy.badge;
    titleEl.textContent = copy.title;

    clearChildren(metaRow);
    const codeChip = createEl(
      doc,
      'span',
      'agy-turn-alert-chip is-code',
      '错误码：' + (String(event.errorCode ?? '').trim() || '未知'),
    );
    metaRow.append(codeChip);
    const model = String(event.modelId ?? '').trim();
    if (model) {
      metaRow.append(createEl(doc, 'span', 'agy-turn-alert-chip', '模型：' + model));
    }
    metaRow.append(
      createEl(doc, 'span', 'agy-turn-alert-chip', '时间：' + formatClockTime(event.ts)),
    );

    clearChildren(body);
    body.append(
      renderSection('一、刚才发生了什么', [copy.happened]),
      renderSection('二、为什么会发生', copy.reasons),
      renderSection('三、接下来怎么做', copy.actions, true),
    );

    open = true;
    backdrop.dataset.open = 'true';
    backdrop.classList.remove('agy-hidden');
    ackBtn.focus?.();
  };

  const onCloseClick = (): void => close();
  const onUsageClick = (): void => {
    close();
    try {
      options.onOpenUsage?.();
    } catch {
      // 外部回调异常绝不影响关闭本身。
    }
  };
  const onLogsClick = (): void => {
    close();
    try {
      options.onOpenLogs?.();
    } catch {
      // 外部回调异常绝不影响关闭本身。
    }
  };

  closeIconBtn.addEventListener('click', onCloseClick);
  ackBtn.addEventListener('click', onCloseClick);
  usageBtn.addEventListener('click', onUsageClick);
  logsBtn.addEventListener('click', onLogsClick);

  return {
    root: backdrop,
    show,
    close,
    isOpen: () => open,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      close();
      closeIconBtn.removeEventListener('click', onCloseClick);
      ackBtn.removeEventListener('click', onCloseClick);
      usageBtn.removeEventListener('click', onUsageClick);
      logsBtn.removeEventListener('click', onLogsClick);
      try {
        backdrop.remove();
      } catch {
        // 节点已脱离文档时静默忽略。
      }
    },
  };
}
