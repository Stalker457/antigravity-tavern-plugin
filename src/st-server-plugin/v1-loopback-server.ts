/**
 * 仅回环的 `/v1` 监听器（纯 `node:http`，零第三方依赖）。
 *
 * 背景（#10，P0）：
 * 官方 SillyTavern 默认 `disableCsrfProtection: false`，全局 CSRF 中间件挂在
 * 插件路由之前；酒馆 Node 后端自己发出的 OpenAI 兼容 `POST /v1/chat/completions`
 * 只带 `Authorization: Bearer <bridgeSecret>`（没有浏览器 Cookie / `X-CSRF-Token`），
 * 会在 0.6ms 内被酒馆自己的 CSRF 中间件拒成 403，请求根本进不到插件代码。
 *
 * 解法（**绝不关闭酒馆 CSRF、绝不改 config.yaml**）：
 * 由插件自己另起一台**只绑定 `127.0.0.1`** 的极简 `http.Server`，只暴露
 * `GET  /api/plugins/agy-tavern-bridge/v1/models`
 * `POST /api/plugins/agy-tavern-bridge/v1/chat/completions`
 * 两条路由（并兼容 `/v1/models` / `/v1/chat/completions` 别名），鉴权与业务
 * 逻辑完全复用 Express 路由同一份实现（严格回环 + Bearer 常量时间比对 + fail-closed）。
 *
 * 安全红线（逐条不可回退）：
 * 1. 监听地址**恒为 `127.0.0.1`**：容器外 / 局域网 / Tailscale 全部不可达，
 *    因此无需任何 Docker 端口映射变更；
 * 2. 每个请求都再做一次来源地址校验（双保险：即便有人误绑到其它地址也拒绝）；
 * 3. 绝不记录任何请求正文、密钥或账号信息；
 * 4. 关闭流程幂等：重复 `stop()` / `close()` 绝不抛错。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** 唯一允许的监听地址（绝不使用 `0.0.0.0` / `::`）。 */
export const V1_LOOPBACK_HOST = '127.0.0.1';

/** 默认起始端口（被占用时按 {@link V1_LOOPBACK_PORT_SPAN} 依次递增）。 */
export const V1_LOOPBACK_DEFAULT_PORT = 18766;

/** 起始端口之后的连续尝试次数上限（18766 → 18775 共 10 个）。 */
export const V1_LOOPBACK_PORT_SPAN = 10;

/** 选择端口的显式环境变量名（合法正整数才生效）。 */
export const V1_LOOPBACK_PORT_ENV_KEY = 'AGY_TAVERN_V1_PORT';

/** 单测 / 显式禁用环境下是否仍需启动环回服务器（缺省不启动）。 */
export const V1_LOOPBACK_ENABLE_ENV_KEY = 'AGY_TAVERN_V1_LOOPBACK';

/** 请求体上限（字节）：酒馆 prompt 可达数 MB，这里给到 50MB。 */
export const V1_LOOPBACK_MAX_BODY_BYTES = 50 * 1024 * 1024;

/** 插件 `/v1` 路由路径前缀（与 Express 路由逐字一致）。 */
export const V1_LOOPBACK_ROUTE_PREFIX = '/api/plugins/agy-tavern-bridge/v1';

/** 从环境变量读取合法端口（非法 / 缺失一律回 0）。 */
export function resolveV1LoopbackPortFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = String(env?.[V1_LOOPBACK_PORT_ENV_KEY] ?? '').trim();
  if (!/^[0-9]+$/.test(raw)) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65_535) return 0;
  return Math.trunc(parsed);
}

/** 是否为「显式允许启动」（`AGY_TAVERN_V1_LOOPBACK=1`）。 */
export function isV1LoopbackExplicitlyEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return String(env?.[V1_LOOPBACK_ENABLE_ENV_KEY] ?? '').trim() === '1';
}

/** 是否为「显式禁止启动」（`AGY_TAVERN_V1_LOOPBACK=0`）。 */
export function isV1LoopbackExplicitlyDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return String(env?.[V1_LOOPBACK_ENABLE_ENV_KEY] ?? '').trim() === '0';
}

/** 归一化请求路径：去掉查询串与尾随斜杠（`''` 表示根）。 */
export function normalizeV1RequestPath(rawUrl: unknown): string {
  const text = String(rawUrl ?? '').trim();
  if (!text) return '';
  const withoutQuery = text.split('?')[0] ?? '';
  const withoutHash = withoutQuery.split('#')[0] ?? '';
  const trimmed = withoutHash.replace(/\/+$/, '');
  return trimmed;
}

/** 环回服务器能处理的唯一两条业务路由。 */
export type V1LoopbackRoute = 'models' | 'chat/completions';

/**
 * 解析路径 → 业务路由（纯函数）。
 *
 * 同时接受插件全路径与 `/v1` 短别名；其它任何路径一律返回 `null`（调用方回 404）。
 */
export function resolveV1LoopbackRoute(rawUrl: unknown): V1LoopbackRoute | null {
  const pathname = normalizeV1RequestPath(rawUrl);
  if (!pathname) return null;
  const candidates: readonly [string, V1LoopbackRoute][] = [
    [V1_LOOPBACK_ROUTE_PREFIX + '/models', 'models'],
    ['/v1/models', 'models'],
    [V1_LOOPBACK_ROUTE_PREFIX + '/chat/completions', 'chat/completions'],
    ['/v1/chat/completions', 'chat/completions'],
  ];
  for (const [expected, route] of candidates) {
    if (pathname.toLowerCase() === expected.toLowerCase()) return route;
  }
  return null;
}

/** 环回服务器的请求处理器（生产由插件注入真实实现）。 */
export interface V1LoopbackHandlers {
  /** `GET /v1/models` 处理器（与 Express 路由同一份实现）。 */
  handleModels: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;
  /** `POST /v1/chat/completions` 处理器（与 Express 路由同一份实现）。 */
  handleChatCompletions: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>;
  /** 可选脱敏日志出口。 */
  logger?: (message: string) => void;
}

/** 已启动的环回服务器句柄。 */
export interface V1LoopbackHandle {
  /** 真正监听的地址（恒为 `127.0.0.1`）。 */
  host: string;
  /** 真正监听的端口（OS 分配时也如实回填）。 */
  port: number;
  /** 底层 `http.Server`（只读，供诊断 / 单测断言）。 */
  server: http.Server;
  /** 优雅关闭（幂等，绝不抛错）。 */
  close(): Promise<void>;
}

/**
 * 读取并解析 JSON 请求体（与酒馆同口径的大上下文容忍度）。
 *
 * 严格语义：
 * - 声明 / 实际超过 {@link V1_LOOPBACK_MAX_BODY_BYTES} → 413 JSON；
 * - 非法 JSON / 非对象 JSON → 400 JSON；
 * - 空请求体 → `{}`（与酒馆 body-parser 一致）。
 *
 * @returns `{ ok: true, body }` 或 `{ ok: false }`（此时响应已写完）。
 */
export function readV1LoopbackJsonBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number = V1_LOOPBACK_MAX_BODY_BYTES,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  return new Promise((resolve) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      writeJson(res, 413, {
        error: {
          message: `JSON request body exceeds the bridge limit of ${maxBytes} bytes.`,
          type: 'bridge_payload_too_large',
          limitBytes: maxBytes,
        },
      });
      try {
        req.resume();
      } catch {
        // 忽略。
      }
      resolve({ ok: false });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      result: { ok: true; body: Record<string, unknown> } | { ok: false },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buffer.length;
      if (total > maxBytes) {
        writeJson(res, 413, {
          error: {
            message: `JSON request body exceeds the bridge limit of ${maxBytes} bytes.`,
            type: 'bridge_payload_too_large',
            limitBytes: maxBytes,
          },
        });
        try {
          req.resume();
        } catch {
          // 忽略。
        }
        finish({ ok: false });
        return;
      }
      chunks.push(buffer);
    };

    const onEnd = (): void => {
      if (settled) return;
      if (total === 0) {
        finish({ ok: true, body: {} });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        );
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          writeJson(res, 400, {
            error: {
              message: 'JSON body must be an object.',
              type: 'bridge_invalid_json',
            },
          });
          finish({ ok: false });
          return;
        }
        finish({ ok: true, body: parsed as Record<string, unknown> });
      } catch {
        writeJson(res, 400, {
          error: { message: 'Invalid JSON body.', type: 'bridge_invalid_json' },
        });
        finish({ ok: false });
      }
    };

    const onError = (): void => {
      writeJson(res, 400, {
        error: { message: 'Failed to read JSON body.', type: 'bridge_invalid_json' },
      });
      finish({ ok: false });
    };

    try {
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    } catch {
      finish({ ok: false });
    }
  });
}

/** 环回监听器请求形状（在原生 `IncomingMessage` 上补 `body`）。 */
export type V1LoopbackRequest = http.IncomingMessage & {
  body?: Record<string, unknown>;
  ip?: string;
};

/**
 * 把原生 `http.ServerResponse` 包装成插件内部使用的 **Express 兼容**响应。
 *
 * 为什么必须有这一层：插件的 `sendJson()` / SSE 写出逻辑全是按
 * `res.status(code).json(payload)` / `res.flushHeaders?.()` / `res.flush?.()`
 * 这套 Express 语义写的；原生 `http.ServerResponse` 没有 `status` / `json`，
 * 直接复用会让回包静默失败并把连接挂死。这里只补齐**这些**方法，其余全部原样透传。
 */
export function createV1LoopbackResponse(
  res: http.ServerResponse,
): http.ServerResponse & {
  status(code: number): unknown;
  json(payload: unknown): unknown;
  flush(): void;
} {
  const target = res as http.ServerResponse & {
    status?: (code: number) => unknown;
    json?: (payload: unknown) => unknown;
    flush?: () => void;
    flushHeaders?: () => void;
  };
  if (typeof target.status !== 'function') {
    target.status = function status(code: number): unknown {
      res.statusCode = code;
      return res;
    };
  }
  if (typeof target.json !== 'function') {
    target.json = function json(payload: unknown): unknown {
      try {
        if (res.writableEnded || (res as { destroyed?: boolean }).destroyed) return res;
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          // 与插件其它敏感只读端点同口径：环回回执绝不允许任何中间层缓存。
          res.setHeader('Cache-Control', 'no-store');
        }
        res.end(JSON.stringify(payload));
      } catch {
        // 连接已断开：静默跳过，绝不抛给进程。
      }
      return res;
    };
  }
  // Node 原生响应没有压缩中间件，这两个「强制刷出」出口是纯 no-op 兜底。
  if (typeof target.flushHeaders !== 'function') {
    target.flushHeaders = function flushHeaders(): void {};
  }
  if (typeof target.flush !== 'function') {
    target.flush = function flush(): void {};
  }
  return target as http.ServerResponse & {
    status(code: number): unknown;
    json(payload: unknown): unknown;
    flush(): void;
  };
}

/** 写 JSON（连接已断开时静默跳过）。 */
function writeJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  try {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) {
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    }
    res.end(JSON.stringify(payload));
  } catch {
    // 连接已断开：静默跳过，绝不抛给进程。
  }
}

/** 事件循环单次让出（让被拒绝的连接立刻释放，绝不做定时轮询）。 */
function nextTick(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * 选一个可用端口：显式端口 → 默认起始端口 → 依次递增 → OS 随机分配。
 *
 * 只把 `EADDRINUSE` 当作「换下一个端口」，其它错误如实抛出（由调用方吞掉）。
 */
async function listenWithFallback(
  server: http.Server,
  preferredPort: number,
): Promise<number> {
  const attempts: number[] = [];
  if (preferredPort > 0) attempts.push(preferredPort);
  for (let index = 0; index < V1_LOOPBACK_PORT_SPAN; index += 1) {
    const candidate = V1_LOOPBACK_DEFAULT_PORT + index;
    if (!attempts.includes(candidate)) attempts.push(candidate);
  }
  // 兜底：让 OS 分配空闲端口（端口 0）。
  attempts.push(0);

  let lastError: unknown = null;
  for (const candidate of attempts) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: unknown): void => {
          server.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        try {
          server.listen(candidate, V1_LOOPBACK_HOST);
        } catch (error) {
          server.removeListener('error', onError);
          server.removeListener('listening', onListening);
          reject(error);
        }
      });
    } catch (error) {
      lastError = error;
      const code = String((error as NodeJS.ErrnoException)?.code ?? '');
      if (candidate === 0 || code !== 'EADDRINUSE') throw error;
      // 被占用：继续下一个候选端口（短暂让出事件循环，避免同步重试抖动）。
      await nextTick();
      continue;
    }
    const address = server.address() as AddressInfo | null;
    const port = address && typeof address.port === 'number' ? address.port : candidate;
    return port > 0 ? port : 0;
  }
  throw lastError ?? new Error('v1 loopback listen failed');
}

/**
 * 启动仅回环的 `/v1` 监听器。
 *
 * @returns 已启动句柄；端口全部不可用 / 构造失败时返回 `null`（绝不抛错）。
 */
export async function startV1LoopbackServer(
  handlers: V1LoopbackHandlers,
  options: { port?: number } = {},
): Promise<V1LoopbackHandle | null> {
  if (!handlers || typeof handlers.handleModels !== 'function') return null;
  if (typeof handlers.handleChatCompletions !== 'function') return null;
  const log = (message: string): void => {
    try {
      handlers.logger?.(message);
    } catch {
      // 日志出口异常绝不影响监听器。
    }
  };

  const server = http.createServer((req, res) => {
    const method = String(req.method ?? 'GET').toUpperCase();
    const route = resolveV1LoopbackRoute(req.url);
    if (!route) {
      writeJson(res, 404, {
        error: { message: 'Not Found', type: 'v1_loopback_not_found' },
      });
      return;
    }
    // 双保险：即便有人把监听地址改成别的，也在这里按来源地址再拒一次（严格 fail-closed）。
    const remote = String(req.socket?.remoteAddress ?? '').trim().toLowerCase();
    const loopback =
      Boolean(remote) &&
      (remote === '::1' ||
        remote === '::ffff:127.0.0.1' ||
        /^127\./.test(remote.startsWith('::ffff:') ? remote.slice(7) : remote));
    if (!loopback) {
      writeJson(res, 403, {
        error: { message: 'Loopback access only', type: 'access_denied' },
      });
      return;
    }
    const expectedMethod = route === 'models' ? 'GET' : 'POST';
    if (method !== expectedMethod) {
      writeJson(res, 405, {
        error: { message: 'Method Not Allowed', type: 'v1_loopback_method' },
      });
      return;
    }
    // 原生 http 响应不具备 Express 的 status() / json()：这里统一补齐后再交给插件。
    const adapted = createV1LoopbackResponse(res);
    const run =
      route === 'models'
        ? handlers.handleModels
        : async (request: http.IncomingMessage, response: http.ServerResponse) => {
            // 与 Express 中间件同口径：POST 先解析 JSON body（50MB 上限 / 400 / 413）。
            const parsed = await readV1LoopbackJsonBody(request, response);
            if (!parsed.ok) return;
            (request as http.IncomingMessage & { body?: Record<string, unknown> }).body =
              parsed.body;
            await handlers.handleChatCompletions(request, response);
          };
    try {
      const pending = run(req, adapted);
      if (pending && typeof (pending as Promise<void>).then === 'function') {
        void (pending as Promise<void>).catch(() => {
          // 处理器自身已负责回包；这里只保证绝无未处理的 Promise 拒绝。
          try {
            if (!res.writableEnded) {
              writeJson(res, 500, {
                error: { message: 'Internal Error', type: 'v1_loopback_error' },
              });
            }
          } catch {
            // 忽略。
          }
        });
      }
    } catch {
      try {
        if (!res.writableEnded) {
          writeJson(res, 500, {
            error: { message: 'Internal Error', type: 'v1_loopback_error' },
          });
        }
      } catch {
        // 忽略。
      }
    }
  });

  // 长连接 / 慢客户端绝不允许把进程拖住；同时放开长流式生成请求上限（避免 Node 24 默认 300s 掐断长对话）。
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 30_000;
  server.requestTimeout = 0;
  server.timeout = 0;

  let port = 0;
  try {
    port = await listenWithFallback(server, Math.trunc(Number(options.port) || 0));
  } catch (error) {
    try {
      server.close();
    } catch {
      // 忽略。
    }
    log('v1 loopback listen failed code=' + String((error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN'));
    return null;
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        // 忽略。
      }
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  log('v1 loopback listening host=' + V1_LOOPBACK_HOST + ' port=' + String(port));
  return { host: V1_LOOPBACK_HOST, port, server, close };
}
