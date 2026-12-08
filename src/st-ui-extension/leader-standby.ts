/**
 * Step 14-Fix8：静默待机「外部接管」判定器。
 *
 * 现场问题：单个浏览器标签页切到后台后，Chrome 会深度节流心跳定时器
 * （常规 15s，极端情况下整页冻结），服务端按心跳超时把主控租约判为过期
 * 并清空主控。页面切回前台重新拿到主控时，旧逻辑只凭「曾做过主控」或
 * 「待机超过 3 秒」就把内存判为陈旧并 location.reload()，于是出现
 * 「没有任何其它标签页接管过，却被强制刷新」的假故障。
 *
 * 正确契约：
 * 1. 只有**另一个 clientId 真的持有（或持有过）主控**时，才允许标记陈旧；
 * 2. 心跳节流 / 租约过期 / 主控短暂清空绝不算外部修改，切回前台后
 *    静默恢复主控、零刷新；
 * 3. 从未做过主控的新开页（内存刚从磁盘读出）永远不标记陈旧。
 *
 * 判定依据（均可缺失，缺失时退化为只看 leaderClientId）：
 * - leaderClientId：服务端当前主控（空串 = 暂无存活主控）；
 * - leaderExternalRevision / leaderExternalClientId：服务端按 clientId
 *   记录的「最近一次由**其它** clientId 上台」的修订号与主控。
 */

/** 陈旧来源：仅两个「确有外部主控」的分支，绝不包含时间 / 曾做主控。 */
export type StandbyStaleReason =
  | 'external_leader_active'
  | 'external_leader_takeover';

/** 任意来源的主控快照（心跳 / SSE / claim / /ui/config 归一化后）。 */
export interface LeaderObservation {
  /** 服务端指定的全局主控 clientId（空串 = 暂无存活主控）。 */
  leaderClientId?: unknown;
  /** 本页是否主控（服务端显式计算，优先于 leaderClientId）。 */
  isLeader?: unknown;
  /** 本页是否已经从服务端收到过 leader 字段（未知时不武装判定器）。 */
  leaderKnown?: unknown;
  /** 全局单调主控修订号（缺失 / 0 = 旧服务端不支持，仅诊断）。 */
  leaderRevision?: unknown;
  /** 本页失权后「其它 clientId 上台」的修订号（0 = 从未发生）。 */
  leaderExternalRevision?: unknown;
  /** 上述上台的 clientId（空串 = 从未发生）。 */
  leaderExternalClientId?: unknown;
}

/** 判定器只读快照（诊断 / 单测用，绝不参与写盘决策）。 */
export interface StandbyStaleSnapshot {
  /** 是否需要「接管后重载」刷新磁盘状态。 */
  stale: boolean;
  /** 陈旧来源；stale === false 时为空串。 */
  reason: StandbyStaleReason | '';
  /** 当前是否处于静默待机（服务端明确本页非主控）。 */
  standby: boolean;
  /** 是否曾由服务端确认本页为主控（判定器武装标志）。 */
  armed: boolean;
  /** 页面是否已完成加载门禁。 */
  ready: boolean;
  /** 最近一次观测到的全局主控修订号（仅诊断）。 */
  leaderRevision: number;
  /** 服务端告知「其它 clientId 上台」的修订号。 */
  externalRevision: number;
  /** 服务端告知「其它 clientId 上台」的那个 clientId。 */
  externalClientId: string;
  /** 本页上次「成为主控」时已消化掉的外部接管修订号基线。 */
  baselineExternalRevision: number;
  /** 已持续待机时长（毫秒；仅诊断，绝不作为陈旧依据）。 */
  standbyForMs: number;
}

/** 归一化修订号：非有限正数一律视为「旧服务端不支持」（0）。 */
function normalizeRevision(value: unknown): number {
  const raw = Number(value);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

/** 归一化 clientId：只接受字符串，其余一律空串。 */
function normalizeClientId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 静默待机陈旧判定器。
 *
 * 纯内存、零 IO、零 DOM 依赖，便于在 Node 单测中直接实例化验证；
 * index.ts 只负责把服务端快照喂进来并按结论决定是否重载。
 */
export class StandbyStaleTracker {
  private readonly myClientId: string;
  /** 页面加载就绪门禁（就绪前绝不武装、绝不过期）。 */
  private ready = false;
  /** 是否曾由服务端明确指派本页为主控。 */
  private armed = false;
  /** 当前是否处于静默待机。 */
  private standby = false;
  /** 本轮待机起始时间（0 = 当前非待机）。 */
  private standbySinceMs = 0;
  /** 判定结论（一旦置位保持粘性，仅 clear() 可清除）。 */
  private stale = false;
  private staleReason: StandbyStaleReason | '' = '';
  /** 最近一次观测到的全局主控修订号（仅诊断）。 */
  private leaderRevision = 0;
  /** 服务端告知的「其它 clientId 上台」修订号与其 clientId。 */
  private externalRevision = 0;
  private externalClientId = '';
  /** 本页上次成为主控时已消化掉的外部接管修订号基线。 */
  private baselineExternalRevision = 0;
  /**
   * 是否已建立「外部接管基线」。
   *
   * 首次观测（尤其是刚加载完的新页）里携带的是服务端**历史**接管记录，
   * 与本页内存新鲜度无关；必须先把它记为基线，绝不计入陈旧判定，否则
   * 每次正常加载都会被判陈旧并陷入 reload 循环。
   */
  private baselineEstablished = false;
  /** 当前服务端主控 clientId（空串 = 暂无存活主控）。 */
  private currentLeaderId = '';
  /** 最近一次快照里显式的 isLeader。 */
  private lastObservedIsLeader = false;
  /** 服务端是否已下发过 leader 字段（旧服务端兼容：未知时不武装）。 */
  private leaderKnown = false;

  constructor(myClientId: string) {
    this.myClientId = normalizeClientId(myClientId);
  }

  /** 本页 clientId（只读）。 */
  getMyClientId(): string {
    return this.myClientId;
  }

  /** 页面加载就绪：此前的所有观测都只是启动过程，绝不算外部修改。 */
  markReady(): void {
    this.ready = true;
    this.evaluate();
    if (this.currentIsOwnLeadership()) this.noteOwnLeadership();
  }

  /**
   * 吸收一份主控快照（心跳响应 / SSE / claim 响应 / /ui/config）。
   *
   * 顺序至关重要：先用**旧基线**评估是否存在外部接管，再把本次
   * 「本页为主控」的观测消化进基线。反过来的话，切回前台首次心跳里
   * 携带的「B 曾上台」证据会被自己刚刚夺回主控的动作抹掉。
   */
  observe(input: LeaderObservation): StandbyStaleSnapshot {
    if (!input || typeof input !== "object") return this.snapshot();

    if (
      (typeof input.leaderKnown === "boolean" && input.leaderKnown) ||
      typeof input.leaderClientId === "string" ||
      typeof input.isLeader === "boolean"
    ) {
      this.leaderKnown = true;
    }

    const leaderRevision = normalizeRevision(input.leaderRevision);
    if (leaderRevision > this.leaderRevision) {
      this.leaderRevision = leaderRevision;
    }

    const externalRevision = normalizeRevision(input.leaderExternalRevision);
    const externalClientId = normalizeClientId(input.leaderExternalClientId);
    // 外部接管证据只增不减：迟到的旧快照绝不清掉「确有他人上台」的事实。
    if (externalRevision >= this.externalRevision) {
      this.externalRevision = externalRevision;
      if (externalClientId) this.externalClientId = externalClientId;
    }

    const rawLeaderId = normalizeClientId(input.leaderClientId);
    const isLeader = input.isLeader === true;
    // 部分响应通道（心跳 / claim）可能只带 isLeader 或只带 leaderClientId：
    // 缺省字段一律保留上一次已知值，绝不用空串把主控观测抹掉。
    const hasLeaderClientIdField = typeof input.leaderClientId === "string";
    const hasIsLeaderField = typeof input.isLeader === "boolean";
    if (hasIsLeaderField) this.lastObservedIsLeader = isLeader;
    if (hasLeaderClientIdField) {
      this.currentLeaderId = rawLeaderId || (isLeader ? this.myClientId : "");
    } else if (hasIsLeaderField && isLeader) {
      this.currentLeaderId = this.myClientId;
    }

    if (this.currentIsOwnLeadership()) {
      this.standby = false;
      this.standbySinceMs = 0;
    } else if (!this.standby) {
      this.standby = true;
      this.standbySinceMs = Date.now();
    }

    this.evaluate();
    if (this.currentIsOwnLeadership()) this.noteOwnLeadership();
    if (!this.baselineEstablished) {
      // 首份快照只用来建立基线：其中的外部接管记录属于服务端历史，
      // 本页内存刚从磁盘读出，绝不能被它判定为陈旧。
      this.baselineEstablished = true;
      this.baselineExternalRevision = this.externalRevision;
      this.stale = false;
      this.staleReason = '';
    }
    return this.snapshot();
  }

  /** 当前是否已判定为「确有其它 clientId 接管过，接管后必须重载刷新」。 */
  isStale(): boolean {
    return this.stale;
  }

  /** 陈旧来源（未陈旧时为空串）。 */
  getStaleReason(): StandbyStaleReason | '' {
    return this.staleReason;
  }

  /**
   * 接管成功时是否需要重载页面。
   *
   * 唯一答案来源：只有「确有其它 clientId 持有过主控」才返回 true；
   * 单纯的心跳节流 / 租约过期 / 主控清空一律 false（静默恢复主控）。
   */
  shouldReloadOnResume(): boolean {
    return this.stale;
  }

  /** 清除陈旧标记（重载前 / 防环闸门放弃重载 / 新页接管完成时调用）。 */
  clear(): void {
    this.stale = false;
    this.staleReason = '';
  }

  /** 只读快照副本。 */
  snapshot(): StandbyStaleSnapshot {
    return {
      stale: this.stale,
      reason: this.staleReason,
      standby: this.standby,
      armed: this.armed,
      ready: this.ready,
      leaderRevision: this.leaderRevision,
      externalRevision: this.externalRevision,
      externalClientId: this.externalClientId,
      baselineExternalRevision: this.baselineExternalRevision,
      standbyForMs:
        this.standby && this.standbySinceMs > 0
          ? Math.max(0, Date.now() - this.standbySinceMs)
          : 0,
    };
  }

  /* ------------------------------------------------------------------ *
   * 内部实现
   * ------------------------------------------------------------------ */

  /** 当前快照是否由本页持有主控。 */
  private currentIsOwnLeadership(): boolean {
    if (this.currentLeaderId) return this.currentLeaderId === this.myClientId;
    // leaderClientId 为空（暂无存活主控 / 旧服务端无 leader 概念）时，
    // 严格以快照里显式的 isLeader 为准，绝不擅自推断。
    return this.lastObservedIsLeader === true;
  }

  /** 记录「本页为主控」：武装判定器并消化此前的外部接管历史。 */
  private noteOwnLeadership(): void {
    if (this.ready && this.leaderKnown) this.armed = true;
    this.baselineExternalRevision = this.externalRevision;
  }

  /**
   * 陈旧判定：只认「确有其它 clientId 持有主控」这两条证据。
   *
   * - (a) 当前主控就是另一个 clientId（直接观测到的在线外部主控）；
   * - (b) 服务端记录本页失权后有其它 clientId 上台
   *   （leaderExternalRevision > 本页已消化的基线）。
   *
   * 时间流逝、「曾做过主控」、主控清空（leaderClientId === ""）
   * 一律**不**构成陈旧——这正是修复「后台被节流后无端重载」的关键。
   */
  private evaluate(): void {
    if (this.stale) return;
    if (!this.ready) return;
    if (!this.armed) return;

    if (this.currentLeaderId && this.currentLeaderId !== this.myClientId) {
      this.stale = true;
      this.staleReason = "external_leader_active";
      return;
    }

    if (
      this.baselineEstablished &&
      this.externalClientId &&
      this.externalClientId !== this.myClientId &&
      this.externalRevision > this.baselineExternalRevision
    ) {
      this.stale = true;
      this.staleReason = "external_leader_takeover";
    }
  }
}

/** 便捷工厂：index.ts 与单测共用同一构造形态。 */
export function createStandbyStaleTracker(
  myClientId: string,
): StandbyStaleTracker {
  return new StandbyStaleTracker(myClientId);
}
