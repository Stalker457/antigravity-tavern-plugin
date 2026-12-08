/**
 * 零依赖共享剪贴板模块（局域网非 HTTPS 兼容）。
 *
 * 背景：navigator.clipboard 只在**安全上下文**（HTTPS / localhost）可用。
 * 人类通过 http://192.168.x.x:8000 这类局域网地址访问酒馆时该 API 恒为
 * undefined，旧的「有就写、没有就静默」实现会让「复制链接 / 复制报告 /
 * 复制提示词」在移动端与桌面浏览器里全部失效且谎报成功。
 *
 * 本模块提供唯一入口 {@link copyTextToClipboard}：
 * 1. 优先走 navigator.clipboard.writeText（安全上下文且可用时）；
 * 2. 不可用 / 抛错时**同步**降级到 document.execCommand("copy")。
 *
 * 硬红线：当 navigator.clipboard.writeText 不存在（局域网 HTTP 最常见情况）时，
 * 绝不能在降级前插入任何 await —— 必须在当前用户点击事件的同步调用栈内直接
 * 执行 execCommand("copy")，否则浏览器会判定 user activation 已耗尽并拒绝复制。
 */

/** 临时 textarea 的宿主文档类型别名（无 body 时退到 documentElement）。 */
type ClipboardDocument = Document;

/**
 * 同步降级复制：临时 textarea + execCommand("copy")。
 *
 * 兼容性要点：
 * - position: fixed + 负偏移：绝不引起任何滚动跳动；
 * - readonly + aria-hidden：不会被读屏器朗读，也不会弹出移动端软键盘；
 * - focus({ preventScroll: true }) 包 try/catch：老 WebView 不支持参数对象；
 * - setSelectionRange(0, length)：iOS Safari 必须靠它才真正选中全文。
 *
 * @returns 是否真的写入成功。
 */
function copyWithExecCommand(
  text: string,
  targetDoc: ClipboardDocument | null | undefined,
): boolean {
  const doc = targetDoc;
  if (!doc || typeof doc.execCommand !== "function") return false;
  let host: HTMLElement | null = null;
  try {
    host = (doc.body as HTMLElement | null) ?? (doc.documentElement as HTMLElement | null);
  } catch {
    host = null;
  }
  if (!host || typeof doc.createElement !== "function") return false;

  // 记录先前的焦点元素：复制完成后尽量原位恢复，绝不把焦点丢到 body 上。
  let previousFocus: Element | null = null;
  try {
    previousFocus = doc.activeElement ?? null;
  } catch {
    previousFocus = null;
  }

  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = doc.createElement("textarea") as HTMLTextAreaElement;
    textarea.value = text;
    textarea.setAttribute("readonly", "readonly");
    textarea.setAttribute("aria-hidden", "true");
    textarea.tabIndex = -1;
    // 内联样式写成一条字符串：任何宿主预设样式都无法把它挤进可视区。
    textarea.style.cssText =
      "position: fixed; top: -1000px; left: -1000px; opacity: 0; " +
      "pointer-events: none; width: 1px; height: 1px; margin: 0; padding: 0; border: 0;";
    host.appendChild(textarea as unknown as Node);

    try {
      // 老 WebView 不支持 preventScroll 参数对象：抛错就退回无参调用。
      textarea.focus({ preventScroll: true });
    } catch {
      try {
        textarea.focus();
      } catch {
        // 焦点拿不到也不阻断：execCommand 在多数浏览器里仍能成功。
      }
    }
    try {
      textarea.select();
      textarea.setSelectionRange(0, text.length);
    } catch {
      // 极老内核没有 setSelectionRange：select() 已足够。
    }
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    try {
      // 优先用原生 Element.remove()：老内核没有它时再回退到 parentNode。
      const node = textarea as unknown as {
        remove?: () => void;
        parentNode?: { removeChild?: (child: unknown) => unknown } | null;
      } | null;
      if (node && typeof node.remove === "function") {
        node.remove();
      } else if (node?.parentNode && typeof node.parentNode.removeChild === "function") {
        node.parentNode.removeChild(node);
      }
    } catch {
      // 移除失败绝不影响复制结果。
    }
    // 尽力恢复原焦点：抛错（例如元素已脱离文档）直接忽略。
    try {
      const target = previousFocus as unknown as { focus?: (options?: unknown) => void };
      if (target && typeof target.focus === "function" && target !== doc.body) {
        target.focus({ preventScroll: true });
      }
    } catch {
      // 焦点恢复失败绝不影响复制结果。
    }
  }
}

/** 读取当前可用的 `navigator.clipboard.writeText`（不存在时返回 null）。 */
function readClipboardWriter():
  | ((value: string) => unknown)
  | null {
  const clipboard = (
    globalThis as unknown as {
      navigator?: { clipboard?: { writeText?: (value: string) => unknown } };
    }
  ).navigator?.clipboard;
  if (!clipboard || typeof clipboard.writeText !== "function") return null;
  return clipboard.writeText.bind(clipboard);
}

/** 把任意返回值安全地包成 Promise（同步抛错也收敛为 reject 之外的 false）。 */
function toSettledBoolean(result: unknown): Promise<boolean> {
  return Promise.resolve(result).then(
    () => true,
    () => false,
  );
}

/**
 * **同步**发起一次剪贴板写入，并返回「立即就能用的反馈 + 真实结果」。
 *
 * 为什么需要它：真实点击入口（提示词查看器 / 控制台）必须在**同一帧**内给出
 * 视觉反馈，否则按钮会先闪回「复制」再跳成「已复制」。而局域网 HTTP 下的
 * execCommand 路径本身是纯同步的，结果**当场即可确定**；只有安全上下文下的
 * writeText 是异步的（调用瞬间仍持有 user activation）。
 */
export interface ClipboardCopyAttempt {
  /**
   * 立即可以展示的**乐观**结果：
   * - 同步路径（execCommand / 空串 / API 完全不可用）：就是真实结果；
   * - 异步路径（writeText 已发起）：代表「已提交写入」，最终以 {@link ClipboardCopyAttempt.result} 为准。
   */
  immediate: boolean;
  /** 真实结果：成功 resolve true，被拒 / 抛错 resolve false。 */
  result: Promise<boolean>;
}

/**
 * **同步发起**一次复制（用户手势栈内绝不 await）。
 *
 * 这是所有真实点击入口应当使用的函数：
 * - writeText 存在 → 立刻在用户手势栈内同步调用它发起写入，再把返回值包成
 *   Promise；调用方既能在同一帧内画出反馈，也不会丢失 user activation；
 * - writeText 不存在（局域网 HTTP 最常见）→ **本函数内部绝无任何 `await`**，
 *   直接在当前同步栈执行 execCommand('copy')，immediate 即真实结果，
 *   user activation 100% 有效。
 */
export function beginCopyText(text: string, doc?: Document): ClipboardCopyAttempt {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (!value) {
    return { immediate: false, result: Promise.resolve(false) };
  }

  const targetDoc: ClipboardDocument | null =
    doc ?? ((globalThis as unknown as { document?: ClipboardDocument }).document ?? null);

  const writeText = readClipboardWriter();
  if (writeText) {
    try {
      const pending = toSettledBoolean(writeText(value));
      return { immediate: true, result: pending };
    } catch {
      // 同步抛错（权限被拒 / 非安全上下文）：落到下面的纯同步降级。
    }
  }

  // 关键：本分支是纯同步的，绝无 await 打断 user activation。
  let ok = false;
  try {
    ok = copyWithExecCommand(value, targetDoc);
  } catch {
    ok = false;
  }
  return { immediate: ok, result: Promise.resolve(ok) };
}

/**
 * 复制一段纯文本到系统剪贴板（局域网 HTTP / 移动端 / 桌面浏览器全兼容）。
 *
 * 调用约定（**非常重要**）：
 * - 必须在用户真实点击事件的**同步调用栈**内调用，且调用方绝不可以在本函数
 *   返回前插入 await 派生的额外异步等待——否则 Safari / 移动端 Chrome 会
 *   判定 user activation 失效并静默拒绝写剪贴板；
 * - 本函数除 doc 外不读取任何全局可写状态，便于单测注入假文档；
 * - 内部先尝试 `writeText`、失败后再**同步**降级 `execCommand`，
 *   两条路径都不插入额外 await 间隙。
 *
 * @param text 要复制的文本（空串直接返回 false，绝不触碰任何 DOM）。
 * @param doc  目标文档（缺省读取 globalThis.document）。
 * @returns 是否真的写入成功；false 时调用方必须给出「请手动选中复制」的提示。
 */
export async function copyTextToClipboard(
  text: string,
  doc?: Document,
): Promise<boolean> {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (!value) return false;

  const targetDoc: ClipboardDocument | null =
    doc ?? ((globalThis as unknown as { document?: ClipboardDocument }).document ?? null);

  const writeText = readClipboardWriter();
  if (writeText) {
    try {
      // 安全上下文下 writeText 在调用瞬间就已捕获 user activation，await 安全。
      await Promise.resolve(writeText(value));
      return true;
    } catch {
      // 权限被拒 / 文档未聚焦 / 非安全上下文：继续走同步 execCommand 降级。
    }
  }

  // 同步降级：此时绝无任何 await 残留，user activation 100% 仍在有效期内。
  return copyWithExecCommand(value, targetDoc);
}
