/**
 * 后台 LLM 拦截提示：纯逻辑状态机 + 状态条徽标挂载。
 *
 * 服务端默认已做 60 秒节流，但 SSE 重连 / `Last-Event-ID` 回放仍可能在短时间
 * 内重复送达同一拦截事件。这里在前端再做一层轻量护栏：
 * - 累计拦截次数只增不减（`Math.max`）；
 * - 冷却期内的重复事件仍然更新徽标，但不再重复弹 Toast；
 * - 用户点击 `×` 关闭徽标后，下一次拦截会重新显示。
 *
 * `BackgroundRejectTracker` 不访问任何 DOM，便于在 Node 测试中完整覆盖。
 */
import type { BackgroundLlmRejectedPayload } from './bridge-client.js';

export const DEFAULT_BG_REJECT_COOLDOWN_MS = 60_000;
export const MIN_BG_REJECT_COOLDOWN_MS = 1_000;
export const MAX_BG_REJECT_COOLDOWN_MS = 60_000;

/** `BACKGROUND_LLM_REJECTED` 状态条徽标元素 ID。 */
export const BG_REJECT_PILL_ID = 'agy-bg-reject-pill';

export interface BackgroundRejectRecord {
  rejectedCount: number;
  text: string;
}

export interface BackgroundRejectNoticeResult extends BackgroundRejectRecord {
  /** 本次是否允许弹出 Toast（受客户端冷却时间保护）。 */
  showToast: boolean;
  /** 实际生效的冷却毫秒数。 */
  cooldownMs: number;
}

/** 把服务端 cooldown 归一化到 `[1s, 60s]`，缺省 60s。 */
export function normalizeBgRejectCooldown(cooldownMs?: number): number {
  const raw = Number(cooldownMs);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_BG_REJECT_COOLDOWN_MS;
  return Math.min(
    MAX_BG_REJECT_COOLDOWN_MS,
    Math.max(MIN_BG_REJECT_COOLDOWN_MS, Math.trunc(raw)),
  );
}

/**
 * 生成完整引导文案。
 *
 * 服务端 `message` 非空时优先展示；否则给出明确包含「后台扩展 / 非对话回合 /
 * HTTP 400 / 单独配置外部 API」的中文引导，并附加累计拦截次数。
 */
export function formatBackgroundRejectNotice(
  payload:
    | Partial<Pick<BackgroundLlmRejectedPayload, 'message' | 'rejectedCount'>>
    | null
    | undefined,
  rejectedCount?: number,
): string {
  const serverMessage = String(payload?.message ?? '').trim();
  const rawCount = Number(rejectedCount ?? payload?.rejectedCount ?? 0);
  const count = Number.isFinite(rawCount) ? Math.max(0, Math.trunc(rawCount)) : 0;
  const countSuffix = count > 0 ? `（累计已拦截 ${count} 次）` : '';

  if (serverMessage) return `${serverMessage}${countSuffix}`;

  const fallback =
    '检测到酒馆后台扩展在非对话回合尝试调用主 API，' +
    '已被单向触发安全门禁拦截（HTTP 400）。' +
    '请在该扩展的设置中为它单独配置外部 API，避免占用 Antigravity 主通道。';
  return count > 0 ? `${fallback}累计已拦截 ${count} 次。` : fallback;
}

/** 前端拦截提示状态机（无 DOM 依赖）。 */
export class BackgroundRejectTracker {
  private rejectedCountValue = 0;
  private noticeTextValue = '';
  private lastToastAt: number | null = null;
  private badgeVisibleValue = false;

  /** 累计拦截次数（只增不减）。 */
  get rejectedCount(): number {
    return this.rejectedCountValue;
  }

  /** 最近一次完整引导文案。 */
  get noticeText(): string {
    return this.noticeTextValue;
  }

  /** 状态条徽标当前是否可见。 */
  get badgeVisible(): boolean {
    return this.badgeVisibleValue;
  }

  /** 最近一次真正弹出 Toast 的时间戳（毫秒）；从未弹过时为 `null`。 */
  get lastToastAtMs(): number | null {
    return this.lastToastAt;
  }

  /**
   * 记录一次拦截事件：更新累计次数与徽标文案，并重新显示徽标。
   * 本方法不改变 Toast 冷却计时。
   */
  record(payload: BackgroundLlmRejectedPayload): BackgroundRejectRecord {
    const incoming = Number(payload?.rejectedCount);
    if (Number.isFinite(incoming)) {
      this.rejectedCountValue = Math.max(
        this.rejectedCountValue,
        Math.max(0, Math.trunc(incoming)),
      );
    }
    this.noticeTextValue = formatBackgroundRejectNotice(
      payload,
      this.rejectedCountValue,
    );
    this.badgeVisibleValue = true;
    return {
      rejectedCount: this.rejectedCountValue,
      text: this.noticeTextValue,
    };
  }

  /** 纯只读冷却判定，不修改任何状态。 */
  shouldShowToast(nowMs: number = Date.now(), cooldownMs?: number): boolean {
    if (this.lastToastAt === null) return true;
    const elapsed = nowMs - this.lastToastAt;
    // 时钟回拨时保守抑制，避免重复刷屏。
    if (!Number.isFinite(elapsed) || elapsed < 0) return false;
    return elapsed >= normalizeBgRejectCooldown(cooldownMs);
  }

  /** 记录本次 Toast 的实际展示时间。 */
  markToastShown(nowMs: number = Date.now()): void {
    this.lastToastAt = nowMs;
  }

  /**
   * 一次完整的拦截处理（记录 → 冷却判定 → 更新 Toast 时间）。
   *
   * `index.ts` 收到 SSE 事件后只调用本方法；测试可逐项验证拆分后的行为。
   */
  handle(
    payload: BackgroundLlmRejectedPayload,
    nowMs: number = Date.now(),
    cooldownMs?: number,
  ): BackgroundRejectNoticeResult {
    const record = this.record(payload);
    const effectiveCooldownMs = normalizeBgRejectCooldown(cooldownMs);
    const showToast = this.shouldShowToast(nowMs, effectiveCooldownMs);
    if (showToast) this.markToastShown(nowMs);
    return {
      ...record,
      showToast,
      cooldownMs: effectiveCooldownMs,
    };
  }

  /** 使用服务端载荷格式化文案（不修改状态）。 */
  formatNoticeText(payload: BackgroundLlmRejectedPayload): string {
    return formatBackgroundRejectNotice(payload, this.rejectedCountValue);
  }

  /** 用户关闭徽标：只隐藏 UI，保留累计次数与 Toast 冷却时间。 */
  dismiss(): void {
    this.badgeVisibleValue = false;
  }

  /** 测试 / 重新初始化时使用。 */
  reset(): void {
    this.rejectedCountValue = 0;
    this.noticeTextValue = '';
    this.lastToastAt = null;
    this.badgeVisibleValue = false;
  }
}

/* ------------------------------------------------------------------ *
 * 状态条徽标（DOM）
 * ------------------------------------------------------------------ */

export interface BackgroundRejectPillOptions {
  /** 点击徽标主体：再次弹出完整引导 Toast。 */
  onOpen: () => void;
  /** 点击 `×`：隐藏徽标并同步 tracker 状态。 */
  onDismiss: () => void;
}

export interface BackgroundRejectPillHandle {
  root: HTMLElement;
  /** 显示并更新徽标；`count` 至少为 1。 */
  show(count: number, titleText: string): void;
  hide(): void;
}

/**
 * 在状态条顶部挂载轻量、可关闭的拦截提醒徽标。
 *
 * 徽标默认隐藏（`.agy-hidden`），只有收到拦截事件后才显示；点击主体弹完整
 * 引导 Toast，点击 `×` 只消除徽标，不会清空累计次数或冷却时间。
 */
export function mountBackgroundRejectPill(
  host: HTMLElement,
  options: BackgroundRejectPillOptions,
): BackgroundRejectPillHandle {
  const doc = host.ownerDocument;
  host.querySelector(`#${BG_REJECT_PILL_ID}`)?.remove();

  const root = doc.createElement('div');
  root.id = BG_REJECT_PILL_ID;
  root.className = 'agy-hidden';

  const main = doc.createElement('button');
  main.type = 'button';
  main.className = 'agy-bg-reject-main';
  main.dataset.agyAction = 'bg-reject-open';
  main.textContent = '⚠ 已拦截后台请求';

  const dismiss = doc.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'agy-bg-reject-dismiss';
  dismiss.textContent = '×';
  dismiss.title = '忽略提醒（下次拦截时会重新显示）';
  dismiss.setAttribute('aria-label', '忽略后台拦截提醒');

  main.addEventListener('click', () => {
    try {
      options.onOpen();
    } catch {
      // 提示失败绝不影响 SSE 主链路。
    }
  });

  dismiss.addEventListener('click', (event) => {
    event.stopPropagation();
    root.classList.add('agy-hidden');
    try {
      options.onDismiss();
    } catch {
      // 状态同步失败时仍保持徽标隐藏。
    }
  });

  root.append(main, dismiss);
  host.prepend(root);

  return {
    root,
    show(count: number, titleText: string): void {
      const raw = Math.trunc(Number(count));
      const safeCount = Number.isFinite(raw) && raw > 0 ? raw : 1;
      const text =
        String(titleText ?? '').trim() ||
        formatBackgroundRejectNotice(null, safeCount);
      main.textContent = `⚠ 已拦截后台请求 (${safeCount})`;
      main.title = text;
      root.title = text;
      root.classList.remove('agy-hidden');
    },
    hide(): void {
      root.classList.add('agy-hidden');
    },
  };
}
