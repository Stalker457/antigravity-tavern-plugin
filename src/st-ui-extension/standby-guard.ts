/**
 * Step 14-Fix2：静默待机页的写盘硬冻结。
 *
 * 多开酒馆页面时，只有「主控」页面允许写 SillyTavern 的持久化数据。
 * 静默待机页即使仍能接收 SSE / 心跳，也绝不能把过期内存状态写回磁盘：
 * - `fetch` / `XMLHttpRequest` / `navigator.sendBeacon` 三个入口统一拦截；
 * - 命中 ST 持久化接口时直接返回静默 200 OK，让 jQuery `$.ajax`、
 *   后台自动保存等调用方安静成功，避免红窗报错或重试风暴；
 * - 桥接自身接口（心跳 / 接管 / trace / 开关）一律放行；
 * - 绝不中断降级之前已经发出的在途请求，卸载函数仅还原包装。
 */

/** 桥接自身 API 前缀：心跳 / 接管 / trace / 开关等绝不拦截。 */
const BRIDGE_API_PREFIX = '/api/plugins/agy-tavern-bridge';

/** SillyTavern 真正会写盘的持久化接口（pathname 精确 / 子路径后缀匹配）。 */
const PROTECTED_ST_WRITE_PATHS: ReadonlySet<string> = new Set([
  // 设置 / 预设 / 密钥
  '/api/settings/save',
  '/api/settings/make-snapshot',
  '/api/settings/restore-snapshot',
  '/api/presets/save',
  '/api/secrets/write',
  '/api/secrets/delete',
  '/api/secrets/rotate',
  // 聊天记录
  '/api/chats/save',
  '/api/chats/delete',
  '/api/chats/group/save',
  '/api/chats/group/delete',
  // 角色卡（含头像 / 属性）
  '/api/characters/edit',
  '/api/characters/rename',
  '/api/characters/delete',
  '/api/characters/edit-avatar',
  '/api/characters/edit-attribute',
  '/api/characters/merge-attributes',
  // 群组
  '/api/groups/create',
  '/api/groups/edit',
  '/api/groups/delete',
  // 世界书 / 快速回复
  '/api/worldinfo/edit',
  '/api/worldinfo/delete',
  '/api/quick-replies/save',
]);

/** 拦截成功时返回的静默 JSON 正文。 */
export const STANDBY_BLOCKED_BODY = '{"ok":true,"blockedByStandby":true}';

/** 设置落盘接口：静默待机期间被拦截时保留最新快照，恢复主控后回放。 */
const SETTINGS_SAVE_PATH = '/api/settings/save';

/** 拦截来源。 */
export type StandbyWriteTransport = 'fetch' | 'xhr' | 'beacon';

/** 拦截回调载荷（只含方法 / 路径，绝不含正文或密钥）。 */
export interface StandbyWriteBlockedInfo {
  transport: StandbyWriteTransport;
  method: string;
  url: string;
}

/**
 * 被静默冻结的 `/api/settings/save` 请求快照。
 *
 * 只保留回放必需的最小字段：URL、方法、请求头与正文。
 * 绝不记录任何额外诊断信息，也绝不落盘（纯内存，页面卸载即丢弃）。
 */
export interface PendingSettingsSaveSnapshot {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** 归一化后的 fetch init，供直接回放 / 单测断言。 */
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    cache: RequestCache;
    credentials: RequestCredentials;
  };
  capturedAt: number;
  transport: StandbyWriteTransport;
}

/** 写盘闸门可选项（全部可选，旧调用点保持原行为）。 */
export interface StandbyWriteGuardOptions {
  /**
   * 是否允许缓存被拦截的设置落盘请求。
   *
   * 接管重载期间必须返回 `false`：页面马上刷新，内存态会被磁盘覆盖，
   * 回放旧快照只会用过期数据覆盖用户刚做的确认。
   */
  shouldCaptureSettingsSave?: () => boolean;
  /**
   * 是否临时放行一次设置落盘。
   *
   * 仅用于「接管重载前主动 flush」：此时本页已是主控，但写盘闸门仍因
   * `staleInStandby` 处于冻结态；放行这次 flush 才能把
   * preset_allowed_regex / accountStorage AlertRegex_* 等确认真正写入磁盘，
   * 避免刷新后重新弹出「Preset contains regex」。
   */
  allowSettingsSaveWrite?: () => boolean;
  /** 自定义回放实现（单测注入）；缺省使用安装时捕获的原始 fetch。 */
  replayFetch?: (url: string, init: RequestInit) => Promise<unknown>;
}

/**
 * 写盘闸门句柄。
 *
 * 保持可调用（`guard()` 即卸载），与旧调用点 / 既有单测完全兼容；
 * 额外方法用于回放被冻结的最新设置落盘请求。
 */
export interface StandbyWriteGuardHandle {
  (): void;
  hasPendingSettingsSave(): boolean;
  peekPendingSettingsSave(): PendingSettingsSaveSnapshot | null;
  clearPendingSettingsSave(): void;
  flushPendingSettingsSave(): Promise<boolean>;
}

interface RequestLike {
  url?: string;
  method?: string;
}

function isRequestLike(value: unknown): value is RequestLike {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as RequestLike).url === 'string' &&
    typeof (value as RequestLike).method === 'string'
  );
}

function extractPathname(input: unknown): string {
  let raw: unknown = input;
  if (isRequestLike(raw)) raw = raw.url;
  else if (
    raw &&
    typeof raw === 'object' &&
    typeof (raw as { href?: unknown }).href === 'string'
  ) {
    raw = (raw as { href: string }).href;
  }

  const text = String(raw ?? '').trim();
  if (!text) return '';
  try {
    return new URL(text, 'http://127.0.0.1').pathname;
  } catch {
    // URL 解析失败时只取第一段，避免把 query / hash 当路径。
    return text.split(/[?#]/, 1)[0] ?? '';
  }
}

function normalizeMethod(method: unknown): string {
  return String(method ?? '').trim().toUpperCase();
}

/**
 * 判断一次请求是否属于「必须被静默待机冻结的 ST 写盘请求」。
 *
 * - `GET` / `HEAD` / `OPTIONS` 等只读方法一律放行；
 * - `/api/plugins/agy-tavern-bridge/*` 桥接自身接口一律放行；
 * - 仅命中上方 `PROTECTED_ST_WRITE_PATHS` 持久化写盘 pathname（含子路径）时返回 `true`。
 */
export function isProtectedStWriteRequest(
  url: string | URL | Request,
  method?: string,
): boolean {
  const fromRequest = isRequestLike(url);
  const upper = normalizeMethod(
    method ?? (fromRequest ? (url as RequestLike).method : 'GET'),
  );
  if (
    upper === 'GET' ||
    upper === 'HEAD' ||
    upper === 'OPTIONS'
  ) {
    return false;
  }

  const pathname = extractPathname(
    fromRequest ? (url as RequestLike).url : url,
  );
  if (!pathname) return false;
  // 兼容酒馆部署在子路径下的形态（如 `/st/api/...`），桥接自身接口绝不误拦。
  if (
    pathname === BRIDGE_API_PREFIX ||
    pathname.startsWith(`${BRIDGE_API_PREFIX}/`) ||
    pathname.includes(`${BRIDGE_API_PREFIX}/`)
  ) {
    return false;
  }

  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  for (const path of PROTECTED_ST_WRITE_PATHS) {
    if (normalizedPath === path || normalizedPath.endsWith(path)) return true;
  }
  return false;
}

/** 兼容无 `Response` 构造器的 WebView / Node 测试环境。 */
function createBlockedResponse(target: any): any {
  const ResponseCtor = target?.Response ?? (globalThis as any).Response;
  if (typeof ResponseCtor === 'function') {
    try {
      return new ResponseCtor(STANDBY_BLOCKED_BODY, {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      });
    } catch {
      // 继续使用兼容对象。
    }
  }
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    url: '',
    bodyUsed: false,
    redirected: false,
    type: 'basic',
    headers: {
      get: () => 'application/json',
      forEach: () => {},
    },
    json: async () => JSON.parse(STANDBY_BLOCKED_BODY),
    text: async () => STANDBY_BLOCKED_BODY,
    clone() {
      return createBlockedResponse(target);
    },
  };
}

function reportBlocked(
  onBlocked: ((info: StandbyWriteBlockedInfo) => void) | undefined,
  info: StandbyWriteBlockedInfo,
): void {
  if (typeof onBlocked !== 'function') return;
  try {
    onBlocked(info);
  } catch {
    // 诊断回调异常绝不影响静默拦截。
  }
}

function describeRequest(input: any, init?: any): { method: string; url: string } {
  const method = normalizeMethod(
    init?.method ?? (isRequestLike(input) ? input.method : 'GET'),
  );
  const url = isRequestLike(input)
    ? String(input.url ?? '')
    : input && typeof input === 'object' &&
        typeof (input as { href?: unknown }).href === 'string'
      ? String((input as { href: string }).href)
      : String(input ?? '');
  return { method: method || 'GET', url };
}

/** 是否为设置落盘 POST（精确 / 子路径后缀匹配，兼容部署在子路径下的酒馆）。 */
function isSettingsSaveRequest(input: any, method: string): boolean {
  if (normalizeMethod(method) !== 'POST') return false;
  const pathname = extractPathname(
    isRequestLike(input) ? (input as RequestLike).url : input,
  );
  if (!pathname) return false;
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  return (
    normalizedPath === SETTINGS_SAVE_PATH ||
    normalizedPath.endsWith(SETTINGS_SAVE_PATH)
  );
}

/** 把 Headers / 元组数组 / 普通对象统一为可序列化的请求头记录。 */
function headersToRecord(headers: unknown): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  try {
    const candidate = headers as {
      forEach?: (callback: (value: unknown, key: unknown) => void) => void;
    };
    if (typeof candidate.forEach === 'function' && !Array.isArray(headers)) {
      candidate.forEach((value, key) => {
        if (key !== undefined && key !== null && value !== undefined) {
          record[String(key)] = String(value);
        }
      });
      return record;
    }
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && pair.length >= 2 && pair[0] != null) {
          record[String(pair[0])] = String(pair[1]);
        }
      }
      return record;
    }
    if (typeof headers === 'object') {
      for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        if (value !== undefined && value !== null) record[key] = String(value);
      }
    }
  } catch {
    // 非法 Headers 实现按空记录处理，回放仍可依赖浏览器默认头。
  }
  return record;
}

/** 合并 Request / init 的请求头；init 覆盖 Request。 */
function mergeHeaders(input: any, init?: any): Record<string, string> {
  const fromInput = isRequestLike(input)
    ? headersToRecord((input as any).headers)
    : {};
  return {
    ...fromInput,
    ...headersToRecord(init?.headers),
  };
}

/**
 * 归一化可回放正文。
 *
 * 字符串 / URLSearchParams 可安全重放；流式 Body / FormData 无法无损快照，
 * 返回 `undefined` 并放弃缓存（宁可静默成功也绝不回放错误正文）。
 */
function normalizeReplayBody(body: unknown): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return body.toString();
  }
  return undefined;
}

/** 创建请求快照；无法无损重放时返回 null。 */
function createSettingsSaveSnapshot(
  transport: StandbyWriteTransport,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): PendingSettingsSaveSnapshot | null {
  const text = normalizeReplayBody(body);
  if (text === undefined && body !== undefined && body !== null) return null;
  const init: PendingSettingsSaveSnapshot['init'] = {
    method: 'POST',
    headers,
    ...(text !== undefined ? { body: text } : {}),
    cache: 'no-store',
    credentials: 'same-origin',
  };
  return {
    url,
    method: 'POST',
    headers,
    ...(text !== undefined ? { body: text } : {}),
    init,
    capturedAt: Date.now(),
    transport,
  };
}

/** 为被拦截的 XHR 模拟一次静默 200 OK 完成态。 */
function simulateBlockedXhr(xhr: any, target: any): void {
  const apply = (): void => {
    const setValue = (name: string, value: any): void => {
      try {
        Object.defineProperty(xhr, name, {
          configurable: true,
          enumerable: true,
          get: () => value,
        });
      } catch {
        try {
          xhr[name] = value;
        } catch {
          // 只读属性无法覆写时保持原样。
        }
      }
    };

    setValue('readyState', 4);
    setValue('status', 200);
    setValue('statusText', 'OK');
    setValue('responseText', STANDBY_BLOCKED_BODY);
    setValue('response', STANDBY_BLOCKED_BODY);
    setValue('responseURL', '');
    try {
      xhr.getAllResponseHeaders = () =>
        'content-type: application/json\r\n';
    } catch {
      // 忽略只读实现。
    }

    const fire = (type: string, handlerName: string): void => {
      let dispatched = false;
      if (typeof xhr.dispatchEvent === 'function') {
        const EventCtor =
          target?.Event ??
          (typeof globalThis !== 'undefined' ? (globalThis as any).Event : undefined);
        if (typeof EventCtor === 'function') {
          try {
            xhr.dispatchEvent(new EventCtor(type));
            dispatched = true;
          } catch {
            dispatched = false;
          }
        }
      }
      if (dispatched) return;
      const handler = xhr[handlerName];
      if (typeof handler !== 'function') return;
      try {
        handler.call(xhr, {
          type,
          target: xhr,
          currentTarget: xhr,
          lengthComputable: false,
          loaded: 0,
          total: 0,
        });
      } catch {
        // 单个回调异常不得影响后续 readyState / load 通知。
      }
    };

    fire('readystatechange', 'onreadystatechange');
    fire('load', 'onload');
    fire('loadend', 'onloadend');
  };

  // 短异步：与真实 XHR 的完成态保持同一事件循环语义，
  // 同时保证 jQuery `$.ajax` 的 success / complete 链路完整执行。
  setTimeout(apply, 0);
}

/**
 * 安装静默待机写盘闸门。
 *
 * @param isWriteBlocked 是否处于静默待机（含接管重载的冻结窗口）。
 * @param onBlocked 拦截诊断回调（节流由调用方负责）。
 * @param targetGlobal 可注入的全局对象（单测 / iframe 用）。
 * @param options 可选的设置落盘缓存 / 回放策略。
 * @returns 写盘闸门句柄：可调用（卸载）+ 待回放设置快照管理。
 */
export function installStandbyWriteGuard(
  isWriteBlocked: () => boolean,
  onBlocked?: (info: StandbyWriteBlockedInfo) => void,
  targetGlobal: typeof globalThis = globalThis,
  options: StandbyWriteGuardOptions = {},
): StandbyWriteGuardHandle {
  const target: any = targetGlobal ?? globalThis;
  const restores: Array<() => void> = [];
  let pendingSettingsSave: PendingSettingsSaveSnapshot | null = null;
  let flushInFlight: Promise<boolean> | null = null;

  const canCaptureSettingsSave = (): boolean => {
    try {
      return options.shouldCaptureSettingsSave?.() !== false;
    } catch {
      // 策略异常时按「可缓存」处理，绝不丢失用户确认。
      return true;
    }
  };

  const canBypassSettingsSave = (): boolean => {
    try {
      return options.allowSettingsSaveWrite?.() === true;
    } catch {
      return false;
    }
  };

  const rememberSettingsSave = (
    transport: StandbyWriteTransport,
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): void => {
    if (!canCaptureSettingsSave()) return;
    const snapshot = createSettingsSaveSnapshot(transport, url, headers, body);
    if (snapshot) pendingSettingsSave = snapshot;
  };

  /* ---------------- fetch ---------------- */
  const originalFetch = target.fetch;
  if (typeof originalFetch === 'function') {
    const wrappedFetch = function (
      this: unknown,
      input: any,
      init?: any,
    ): any {
      const { method, url } = describeRequest(input, init);
      let blocked = false;
      try {
        blocked =
          isWriteBlocked() &&
          isProtectedStWriteRequest(input, method);
      } catch {
        blocked = false;
      }
      if (blocked && isSettingsSaveRequest(input, method)) {
        // 接管重载前的主动 flush：本页已是主控，放行这一次真实落盘。
        if (canBypassSettingsSave()) {
          return originalFetch.call(this, input, init);
        }
        reportBlocked(onBlocked, { transport: 'fetch', method, url });
        rememberSettingsSave('fetch', url, mergeHeaders(input, init), init?.body);
        return Promise.resolve(createBlockedResponse(target));
      }
      if (blocked) {
        reportBlocked(onBlocked, { transport: 'fetch', method, url });
        return Promise.resolve(createBlockedResponse(target));
      }
      return originalFetch.call(this, input, init);
    };
    target.fetch = wrappedFetch;
    restores.push(() => {
      target.fetch = originalFetch;
    });
  }

  /* ---------------- XMLHttpRequest ---------------- */
  const XhrCtor = target.XMLHttpRequest;
  if (typeof XhrCtor === 'function' && XhrCtor.prototype) {
    const proto = XhrCtor.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    const originalSetRequestHeader = proto.setRequestHeader;
    const recorded = new WeakMap<
      object,
      { method: string; url: string; headers: Record<string, string> }
    >();

    if (typeof originalOpen === 'function') {
      proto.open = function (
        this: any,
        method?: string,
        url?: string,
        ...rest: any[]
      ): any {
        try {
          recorded.set(this, {
            method: normalizeMethod(method),
            url: String(url ?? ''),
            headers: {},
          });
        } catch {
          // WeakMap 失败时退化为放行。
        }
        return originalOpen.apply(this, [method, url, ...rest]);
      };
    }

    if (typeof originalSetRequestHeader === 'function') {
      proto.setRequestHeader = function (
        this: any,
        name?: string,
        value?: string,
      ): any {
        try {
          const record = recorded.get(this);
          if (record && name !== undefined) {
            record.headers[String(name)] = String(value ?? '');
          }
        } catch {
          // 请求头记录失败绝不能阻断真实 XHR。
        }
        return originalSetRequestHeader.apply(this, [name, value]);
      };
    }

    if (typeof originalSend === 'function') {
      proto.send = function (this: any, body?: any): any {
        const record = recorded.get(this);
        let blocked = false;
        if (record) {
          try {
            blocked =
              isWriteBlocked() &&
              isProtectedStWriteRequest(record.url, record.method);
          } catch {
            blocked = false;
          }
        }
        if (blocked && record) {
          const settingsSave = isSettingsSaveRequest(record.url, record.method);
          if (settingsSave && canBypassSettingsSave()) {
            return originalSend.apply(this, [body]);
          }
          reportBlocked(onBlocked, {
            transport: 'xhr',
            method: record.method,
            url: record.url,
          });
          if (settingsSave) {
            rememberSettingsSave('xhr', record.url, record.headers, body);
          }
          simulateBlockedXhr(this, target);
          return undefined;
        }
        return originalSend.apply(this, [body]);
      };
    }

    restores.push(() => {
      if (typeof originalOpen === 'function') proto.open = originalOpen;
      if (typeof originalSend === 'function') proto.send = originalSend;
      if (typeof originalSetRequestHeader === 'function') {
        proto.setRequestHeader = originalSetRequestHeader;
      }
    });
  }

  /* ---------------- navigator.sendBeacon ---------------- */
  try {
    const navigatorObj = target.navigator;
    const originalBeacon = navigatorObj?.sendBeacon;
    if (navigatorObj && typeof originalBeacon === 'function') {
      const wrappedBeacon = function (
        this: unknown,
        url?: string,
        data?: any,
      ): boolean {
        const text = String(url ?? '');
        let blocked = false;
        try {
          blocked =
            isWriteBlocked() &&
            isProtectedStWriteRequest(text, 'POST');
        } catch {
          blocked = false;
        }
        if (blocked) {
          if (isSettingsSaveRequest(text, 'POST') && canBypassSettingsSave()) {
            return originalBeacon.call(this, url, data);
          }
          reportBlocked(onBlocked, { transport: 'beacon', method: 'POST', url: text });
          return true;
        }
        return originalBeacon.call(this, url, data);
      };
      try {
        navigatorObj.sendBeacon = wrappedBeacon;
      } catch {
        Object.defineProperty(navigatorObj, 'sendBeacon', {
          configurable: true,
          writable: true,
          value: wrappedBeacon,
        });
      }
      restores.push(() => {
        try {
          navigatorObj.sendBeacon = originalBeacon;
        } catch {
          Object.defineProperty(navigatorObj, 'sendBeacon', {
            configurable: true,
            writable: true,
            value: originalBeacon,
          });
        }
      });
    }
  } catch {
    // 受限 WebView 不允许改写 navigator：保留 fetch / xhr 防线。
  }

  let uninstalled = false;
  const uninstall = (): void => {
    if (uninstalled) return;
    uninstalled = true;
    for (let index = restores.length - 1; index >= 0; index -= 1) {
      try {
        restores[index]!();
      } catch {
        // 单个还原失败绝不影响其它入口。
      }
    }
  };

  const handle = uninstall as StandbyWriteGuardHandle;
  handle.hasPendingSettingsSave = () => pendingSettingsSave !== null;
  handle.peekPendingSettingsSave = () => {
    if (!pendingSettingsSave) return null;
    const snapshot = pendingSettingsSave;
    return {
      ...snapshot,
      headers: { ...snapshot.headers },
      init: { ...snapshot.init, headers: { ...snapshot.init.headers } },
    };
  };
  handle.clearPendingSettingsSave = () => {
    pendingSettingsSave = null;
  };
  handle.flushPendingSettingsSave = (): Promise<boolean> => {
    if (flushInFlight) return flushInFlight;
    const snapshot = pendingSettingsSave;
    if (!snapshot) return Promise.resolve(false);
    // 先消费再回放：即使并发调用 / 网络挂起也绝不会重复提交。
    pendingSettingsSave = null;
    const replay = options.replayFetch;
    flushInFlight = (async (): Promise<boolean> => {
      try {
        if (typeof replay === 'function') {
          await replay(snapshot.url, snapshot.init);
        } else if (typeof originalFetch === 'function') {
          await originalFetch.call(target, snapshot.url, snapshot.init);
        } else if (typeof target.fetch === 'function') {
          await target.fetch.call(target, snapshot.url, snapshot.init);
        } else {
          // 没有可用 fetch：保留快照，等待后续环境恢复。
          if (!pendingSettingsSave) pendingSettingsSave = snapshot;
          return false;
        }
        return true;
      } catch {
        // 回放失败：保留最新快照（若期间没有更新的请求），下一次恢复可重试。
        if (!pendingSettingsSave) pendingSettingsSave = snapshot;
        return false;
      } finally {
        flushInFlight = null;
      }
    })();
    return flushInFlight;
  };
  return handle;
}
