/**
 * 移动端跨端音频后台保活（Task 18 模块 1A）。
 *
 * 手机 Chrome / iOS WebKit / Firefox 在标签页切到后台后会把页面节流甚至
 * 直接冻结 / 重载酒馆页，导致召回期间主控断连。本模块用一段**整周期、
 * 超低频、约 -60 dBFS** 的无缝循环 WAV 时长驻留媒体播放，让浏览器把本页
 * 识别为「正在播放媒体的活动标签页」，从而尽量不被冻结。
 *
 * 关键设计：
 * - 25 Hz / 6 秒 = 严格 150 个完整正弦周期，首尾采样点平滑衔接；
 * - 手机扬声器物理频响 > 200 Hz，25 Hz 无法发声（用户完全听不到）；
 * - 振幅 0.001（PCM16 峰值约 33）远高于 Chromium `AudioPowerMonitor`
 *   的 -72.2 dBFS 静音检测线，绝不会被判定成静音而停止计费；
 * - 只做「保活」，绝不抢占用户的音乐 / 视频焦点：被其它音频暂停后进入
 *   `paused_external` 且绝不定时器重试 `play()`。
 *
 * 零第三方依赖：本文件只使用标准 DOM / Web Audio 可选 API 与纯 TypeScript
 * 计算，因此在 Node 单测中缺少 `Audio` 时会自然降级为 `unsupported`。
 */

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 采样率 8 kHz：整周期计算干净，WAV 体积最小。 */
export const KEEPALIVE_SAMPLE_RATE = 8000;

/** 循环时长 6 秒（>= 5 秒，同时满足 Chromium 与 iOS WebKit 的持续媒体识别）。 */
export const KEEPALIVE_DURATION_SECONDS = 6;

/** 25 Hz：6 秒内严格 150 个完整正弦周期，整周期循环零爆音。 */
export const KEEPALIVE_FREQUENCY_HZ = 25;

/** 振幅 0.001（约 -60 dBFS，PCM16 峰值约 33），高于 -72.2 dBFS 静音检测线。 */
export const KEEPALIVE_AMPLITUDE = 0.001;

/** 后台保活偏好键（`'1'` 表示用户开启过）。 */
export const AUDIO_KEEPALIVE_STORAGE_KEY = 'agy_tavern_audio_keepalive_enabled';

/** 系统媒体通知栏展示的元数据。 */
export const AUDIO_KEEPALIVE_METADATA = {
  title: '酒馆后台保活中',
  artist: 'Antigravity Tavern',
  album: '切换标签页不断联',
} as const;

/** 保活控制器状态。 */
export type AudioKeepaliveState =
  | 'off'
  | 'active'
  | 'armed'
  | 'paused_external'
  | 'unsupported';

/** 展开面板按钮文案（纯文本，绝不含方位词）。 */
export const AUDIO_KEEPALIVE_BUTTON_TEXT: Record<AudioKeepaliveState, string> = {
  off: '后台保活: 关',
  active: '后台保活: 开',
  armed: '后台保活: 待点击',
  paused_external: '后台保活: 已暂停',
  unsupported: '后台保活: 不可用',
};

/** 展开面板按钮 `data-keepalive` 取值（`paused_external` 显示为 `paused`）。 */
export const AUDIO_KEEPALIVE_BUTTON_DATA: Record<AudioKeepaliveState, string> = {
  off: 'off',
  active: 'active',
  armed: 'armed',
  paused_external: 'paused',
  unsupported: 'unsupported',
};

/** 展开面板按钮 tooltip（纯文本，绝不含方位词）。 */
export const AUDIO_KEEPALIVE_BUTTON_TOOLTIP: Record<AudioKeepaliveState, string> = {
  off: '开启后通过超低频不可闻音频防止手机切换标签页时酒馆被冻结或重载（默认关闭）',
  active: '正在通过超低频不可闻音频保持后台活跃；再次点击可关闭',
  armed: '已记住保活偏好，点击页面任意位置或此按钮即可恢复后台保活',
  paused_external:
    '保活音频已被其他应用音频暂停（未自动抢回焦点）；点击可重新开启',
  unsupported: '当前环境不支持后台保活音频',
};

/**
 * 手势监听需要跳过的目标选择器。
 *
 * 保活按钮自身的点击由按钮回调同步处理，一次性手势监听必须跳过它，
 * 否则「已记住偏好 → 点击按钮」会先被手势激活再被按钮关闭。
 */
export const AUDIO_KEEPALIVE_GESTURE_SKIP_SELECTOR = '[data-agy-keepalive-btn="1"]';

/** 一次性手势激活事件类型。 */
const GESTURE_EVENTS = ['pointerdown', 'click', 'touchend'] as const;

/* ------------------------------------------------------------------ *
 * WAV 合成（纯函数，Node 可直接单测）
 * ------------------------------------------------------------------ */

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    target[offset + index] = text.charCodeAt(index) & 0xff;
  }
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 纯 TS base64（浏览器与 Node 通用，避免依赖 `Buffer` 或 `btoa`）。 */
function encodeBase64(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1] ?? 0;
    const b2 = bytes[index + 2] ?? 0;
    output += BASE64_ALPHABET[b0 >> 2];
    output += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    output +=
      index + 1 < bytes.length
        ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)]
        : '=';
    output += index + 2 < bytes.length ? BASE64_ALPHABET[b2 & 0x3f] : '=';
  }
  return output;
}

/** PCM16 峰值（约 33，对应 0.001 振幅）。 */
export function keepalivePeakAmplitude(): number {
  return Math.max(1, Math.round(KEEPALIVE_AMPLITUDE * 0x7fff));
}

/**
 * 合成保活 WAV 字节（44 字节 RIFF/WAVE 头 + 96000 字节 PCM16 单声道数据）。
 *
 * 6 秒 × 8 kHz = 48000 个采样点 × 2 字节 = 96000 字节，总长 96044 字节。
 */
export function buildKeepaliveWavBytes(): Uint8Array {
  const totalSamples = KEEPALIVE_SAMPLE_RATE * KEEPALIVE_DURATION_SECONDS;
  const dataBytes = totalSamples * 2;
  const buffer = new Uint8Array(44 + dataBytes);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  writeAscii(buffer, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(buffer, 8, 'WAVE');
  writeAscii(buffer, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, KEEPALIVE_SAMPLE_RATE, true);
  view.setUint32(28, KEEPALIVE_SAMPLE_RATE * 2, true); // 字节率
  view.setUint16(32, 2, true); // 块对齐
  view.setUint16(34, 16, true); // 位深
  writeAscii(buffer, 36, 'data');
  view.setUint32(40, dataBytes, true);

  const peak = keepalivePeakAmplitude();
  const step = (2 * Math.PI * KEEPALIVE_FREQUENCY_HZ) / KEEPALIVE_SAMPLE_RATE;
  for (let index = 0; index < totalSamples; index += 1) {
    const raw = Math.round(peak * Math.sin(step * index));
    const sample = raw > 0x7fff ? 0x7fff : raw < -0x8000 ? -0x8000 : raw;
    view.setInt16(44 + index * 2, sample, true);
  }
  return buffer;
}

/** 保活 WAV 的 `data:audio/wav;base64,...` 形式（无 Blob / ObjectURL 时兜底）。 */
export function buildKeepaliveWavDataUri(): string {
  return `data:audio/wav;base64,${encodeBase64(buildKeepaliveWavBytes())}`;
}

/* ------------------------------------------------------------------ *
 * 依赖注入形状
 * ------------------------------------------------------------------ */

/** localStorage 兼容形状（仅用到三个方法）。 */
export interface AudioKeepaliveStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** `<audio>` 兼容形状（只声明控制器真正用到的成员）。 */
export interface AudioKeepaliveAudioLike {
  loop: boolean;
  muted: boolean;
  volume: number;
  preload: string;
  playsInline?: boolean;
  src: string;
  paused?: boolean;
  ended?: boolean;
  currentTime?: number;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
  setAttribute?(name: string, value: string): void;
  load?(): void;
}

/** `navigator.mediaSession` 兼容形状。 */
export interface AudioKeepaliveMediaSessionLike {
  metadata?: unknown;
  playbackState?: string;
  setActionHandler?(action: string, handler: (() => void) | null): void;
}

/** `document` 兼容形状（只用到事件监听）。 */
export interface AudioKeepaliveDocumentLike {
  addEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: unknown,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: unknown,
  ): void;
}

/** 元数据构造注入点（默认使用浏览器 `MediaMetadata`）。 */
export type AudioKeepaliveMetadataFactory = (info: {
  title: string;
  artist: string;
  album: string;
}) => unknown;

/** 控制器构造参数（全部可选，缺省时安全读取浏览器全局对象）。 */
export interface AudioKeepaliveControllerOptions {
  storage?: AudioKeepaliveStorageLike | null;
  createAudio?: ((source: string) => AudioKeepaliveAudioLike | null) | null;
  mediaSession?: AudioKeepaliveMediaSessionLike | null;
  documentTarget?: AudioKeepaliveDocumentLike | null;
  onStateChange?: (state: AudioKeepaliveState) => void;
  createObjectUrl?: ((blob: unknown) => string) | null;
  revokeObjectUrl?: ((url: string) => void) | null;
  createMediaMetadata?: AudioKeepaliveMetadataFactory | null;
}

/** 后台保活控制器（全部方法同步返回当前状态）。 */
export interface AudioKeepaliveController {
  getState(): AudioKeepaliveState;
  isEnabledPreference(): boolean;
  /**
   * 在同步手势栈内立即调用 `audio.play()`（硬红线：之前不允许任何 `await`）。
   */
  enableFromGesture(): AudioKeepaliveState;
  disable(options?: { clearPreference?: boolean }): AudioKeepaliveState;
  toggleFromGesture(): AudioKeepaliveState;
  dispose(): void;
}

/* ------------------------------------------------------------------ *
 * 浏览器全局安全探测
 * ------------------------------------------------------------------ */

function readGlobalStorage(): AudioKeepaliveStorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: AudioKeepaliveStorageLike })
      .localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // 隐私模式 / 沙箱内访问 localStorage 可能直接抛错。
  }
  return null;
}

function readGlobalDocument(): AudioKeepaliveDocumentLike | null {
  try {
    const candidate = (globalThis as { document?: AudioKeepaliveDocumentLike })
      .document;
    if (candidate && typeof candidate.addEventListener === 'function') {
      return candidate;
    }
  } catch {
    // 忽略。
  }
  return null;
}

function readGlobalMediaSession(): AudioKeepaliveMediaSessionLike | null {
  try {
    const candidate = (globalThis as {
      navigator?: { mediaSession?: AudioKeepaliveMediaSessionLike };
    }).navigator?.mediaSession;
    if (candidate && typeof candidate.setActionHandler === 'function') {
      return candidate;
    }
  } catch {
    // 忽略。
  }
  return null;
}

type AudioConstructorLike = new (source?: string) => AudioKeepaliveAudioLike;

function readGlobalAudioConstructor(): AudioConstructorLike | null {
  try {
    const candidate = (globalThis as { Audio?: unknown }).Audio;
    return typeof candidate === 'function'
      ? (candidate as AudioConstructorLike)
      : null;
  } catch {
    return null;
  }
}

/** 安全读取 `URL.createObjectURL`（Node / 老浏览器缺失时返回 null）。 */
function readGlobalCreateObjectUrl(): ((blob: unknown) => string) | null {
  try {
    if (typeof Blob !== 'function') return null;
    const url = (globalThis as { URL?: { createObjectURL?: unknown } }).URL;
    const create = url?.createObjectURL;
    if (typeof create !== 'function') return null;
    return (blob: unknown) => String(create.call(url, blob));
  } catch {
    return null;
  }
}

/** 安全读取 `URL.revokeObjectURL`（缺失时返回 null）。 */
function readGlobalRevokeObjectUrl(): ((url: string) => void) | null {
  try {
    const url = (globalThis as { URL?: { revokeObjectURL?: unknown } }).URL;
    const revoke = url?.revokeObjectURL;
    if (typeof revoke !== 'function') return null;
    return (value: string) => {
      revoke.call(url, value);
    };
  } catch {
    return null;
  }
}

function defaultMetadataFactory(info: {
  title: string;
  artist: string;
  album: string;
}): unknown {
  try {
    const MediaMetadataCtor = (globalThis as { MediaMetadata?: unknown })
      .MediaMetadata;
    if (typeof MediaMetadataCtor === 'function') {
      return new (MediaMetadataCtor as new (init: {
        title: string;
        artist: string;
        album: string;
      }) => unknown)(info);
    }
  } catch {
    // 忽略。
  }
  return { ...info };
}

/* ------------------------------------------------------------------ *
 * 控制器实现
 * ------------------------------------------------------------------ */

class DefaultAudioKeepaliveController implements AudioKeepaliveController {
  private state: AudioKeepaliveState = 'off';
  private readonly storage: AudioKeepaliveStorageLike | null;
  private readonly documentTarget: AudioKeepaliveDocumentLike | null;
  private readonly mediaSession: AudioKeepaliveMediaSessionLike | null;
  private readonly createAudio:
    | ((source: string) => AudioKeepaliveAudioLike | null)
    | null;
  private readonly createObjectUrl: ((blob: unknown) => string) | null;
  private readonly revokeObjectUrl: ((url: string) => void) | null;
  private readonly createMediaMetadata: AudioKeepaliveMetadataFactory;
  private readonly onStateChange: ((state: AudioKeepaliveState) => void) | null;

  private audio: AudioKeepaliveAudioLike | null = null;
  private objectUrl: string | null = null;
  private dataUri: string | null = null;
  private preference = false;
  private disposed = false;

  /** 当前音频是否真正进入过播放态（用于判断是否需要重新 `play()`）。 */
  private playStarted = false;
  /** 播放尝试序号：用于丢弃已被后续状态覆盖的过期 play() 回调。 */
  private playAttemptId = 0;
  /** 本次手势激活**之前**用户是否已持有保活偏好（拒绝时据此回落）。 */
  private attemptHadPreference = false;
  /** 内部主动 `pause()` 期间抑制 `pause` 事件误判。 */
  private suppressPauseEvent = false;
  /** 一次性手势监听是否已挂载。 */
  private gestureAttached = false;
  /** MediaSession action handler 是否已注册。 */
  private handlersAttached = false;

  private readonly handlePause = (): void => {
    if (this.disposed) return;
    if (this.suppressPauseEvent) return;
    // 播放自然结束绝不视为「外部抢焦点」。
    if (this.audio?.ended === true) return;
    if (this.state !== 'active') return;
    this.setSessionPlaybackState('paused');
    this.setState('paused_external');
  };

  /**
   * 一次性手势激活：必须在同步栈内直接 `play()`，绝不 `await`。
   */
  private readonly handleGesture = (event?: unknown): void => {
    if (this.disposed) return;
    // 保活按钮自身的点击交给按钮回调处理，避免「激活 + 立即关闭」。
    if (this.isKeepaliveButtonEvent(event)) return;
    this.detachGestureListeners();
    this.enableFromGesture();
  };

  private readonly handleMediaPause = (): void => {
    this.disable({ clearPreference: true });
  };

  private readonly handleMediaStop = (): void => {
    this.disable({ clearPreference: true });
  };

  private readonly handleMediaPlay = (): void => {
    this.enableFromGesture();
  };

  constructor(options: AudioKeepaliveControllerOptions = {}) {
    this.storage =
      options.storage === undefined ? readGlobalStorage() : options.storage;
    this.documentTarget =
      options.documentTarget === undefined
        ? readGlobalDocument()
        : options.documentTarget;
    this.mediaSession =
      options.mediaSession === undefined
        ? readGlobalMediaSession()
        : options.mediaSession;
    this.createAudio =
      options.createAudio === undefined
        ? this.buildDefaultAudioFactory()
        : options.createAudio;
    // 缺省时安全读取浏览器的 ObjectURL 能力（无 Blob / URL 时自然回落 data URI）。
    this.createObjectUrl =
      options.createObjectUrl === undefined
        ? readGlobalCreateObjectUrl()
        : options.createObjectUrl;
    this.revokeObjectUrl =
      options.revokeObjectUrl === undefined
        ? readGlobalRevokeObjectUrl()
        : options.revokeObjectUrl;
    this.createMediaMetadata =
      options.createMediaMetadata ?? defaultMetadataFactory;
    this.onStateChange = options.onStateChange ?? null;

    this.preference = this.readPreference();
    this.attachMediaSessionHandlers();

    // 环境完全不支持音频：无论偏好如何都只能是 unsupported。
    if (!this.createAudio) {
      this.state = 'unsupported';
      return;
    }
    if (this.preference) {
      // 重载后自动待命：下一次手势事件在同步栈内恢复播放。
      this.state = 'armed';
      this.attachGestureListeners();
    } else {
      this.state = 'off';
    }
  }

  private buildDefaultAudioFactory():
    | ((source: string) => AudioKeepaliveAudioLike | null)
    | null {
    // Node / 不支持媒体元素的宿主：直接判定不支持，自然降级 unsupported。
    if (!readGlobalAudioConstructor()) return null;
    return (source: string): AudioKeepaliveAudioLike | null => {
      const AudioCtor = readGlobalAudioConstructor();
      if (!AudioCtor) return null;
      try {
        return new AudioCtor(source);
      } catch {
        return null;
      }
    };
  }

  private readPreference(): boolean {
    if (!this.storage) return false;
    try {
      return this.storage.getItem(AUDIO_KEEPALIVE_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  private writePreference(enabled: boolean): void {
    if (!this.storage) return;
    try {
      if (enabled) {
        this.storage.setItem(AUDIO_KEEPALIVE_STORAGE_KEY, '1');
      } else {
        this.storage.removeItem(AUDIO_KEEPALIVE_STORAGE_KEY);
      }
    } catch {
      // 隐私模式 / 配额异常绝不影响控制器状态。
    }
  }

  private setState(next: AudioKeepaliveState): void {
    if (this.state === next) return;
    this.state = next;
    try {
      this.onStateChange?.(next);
    } catch {
      // 回调异常绝不影响控制器。
    }
  }

  getState(): AudioKeepaliveState {
    return this.state;
  }

  isEnabledPreference(): boolean {
    return this.preference;
  }

  /* ---------------- 音频元素 ---------------- */

  private resolveSource(): string {
    if (this.objectUrl) return this.objectUrl;
    if (this.dataUri) return this.dataUri;
    if (typeof this.createObjectUrl === 'function') {
      try {
        const blob = new Blob([buildKeepaliveWavBytes() as unknown as BlobPart], {
          type: 'audio/wav',
        });
        const url = this.createObjectUrl(blob);
        if (typeof url === 'string' && url) {
          this.objectUrl = url;
          return url;
        }
      } catch {
        // 回落 data URI。
      }
    }
    this.dataUri = buildKeepaliveWavDataUri();
    return this.dataUri;
  }

  private ensureAudio(): AudioKeepaliveAudioLike | null {
    if (this.audio) return this.audio;
    if (!this.createAudio) return null;
    try {
      const audio = this.createAudio(this.resolveSource());
      if (!audio) return null;
      audio.loop = true;
      audio.muted = false;
      audio.volume = 1.0;
      audio.preload = 'auto';
      try {
        audio.playsInline = true;
      } catch {
        // 部分旧实现是只读属性。
      }
      try {
        audio.setAttribute?.('playsinline', '');
      } catch {
        // 忽略。
      }
      audio.addEventListener?.('pause', this.handlePause);
      this.audio = audio;
      return audio;
    } catch {
      return null;
    }
  }

  private startPlayback(audio: AudioKeepaliveAudioLike): void {
    const attempt = this.playAttemptId + 1;
    this.playAttemptId = attempt;
    let result: unknown;
    try {
      result = audio.play();
      this.playStarted = true;
    } catch {
      this.playStarted = false;
      this.onPlayRejected(attempt);
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result as PromiseLike<unknown>).then(
        () => this.onPlayStarted(attempt),
        () => this.onPlayRejected(attempt),
      );
      return;
    }
    this.onPlayStarted(attempt);
  }

  /** 播放成功：写入通知栏元数据并进入 `active`（过期尝试一律丢弃）。 */
  private onPlayStarted(attempt: number): void {
    if (this.disposed) return;
    if (attempt !== this.playAttemptId) return;
    // 已被其它应用音频抢占焦点：绝不把状态改回 active，也绝不重试 play()。
    if (this.state === 'paused_external') return;
    this.playStarted = true;
    // 只有真正播放成功才算「偏好已确认生效」，并写入媒体通知栏元数据。
    this.preference = true;
    this.writePreference(true);
    this.setSessionMetadata();
    this.setSessionPlaybackState('playing');
    this.setState('active');
  }

  /**
   * 自动播放被拒绝（`NotAllowedError` 等）：用户偏好仍已开启则回到 `armed`
   * 等待下一次手势；偏好未持久化则回落 `off`。绝不抛错、绝不定时器重试。
   */
  private onPlayRejected(attempt: number): void {
    if (this.disposed) return;
    if (attempt !== this.playAttemptId) return;
    // 播放被拒绝即说明当前并未真正播放：必须让下一次手势能重新 try play()。
    this.playStarted = false;
    // 「用户偏好已开启」以**本次激活之前**的状态为准：首次开启即被拒绝时
    // 必须干净回落到 off，并撤掉刚刚乐观写入的偏好。
    const keepPreference = this.attemptHadPreference;
    this.preference = keepPreference;
    if (!keepPreference) this.writePreference(false);
    this.setSessionPlaybackState('paused');
    if (keepPreference) {
      this.attachGestureListeners();
      this.setState('armed');
    } else {
      this.setState('off');
    }
  }

  /* ---------------- MediaSession ---------------- */

  private attachMediaSessionHandlers(): void {
    const session = this.mediaSession;
    if (!session || this.handlersAttached) return;
    if (typeof session.setActionHandler !== 'function') return;
    this.handlersAttached = true;
    try {
      session.setActionHandler('pause', this.handleMediaPause);
      session.setActionHandler('stop', this.handleMediaStop);
      session.setActionHandler('play', this.handleMediaPlay);
    } catch {
      // 旧浏览器不支持某些 action 时安全忽略。
    }
  }

  private setSessionMetadata(): void {
    const session = this.mediaSession;
    if (!session) return;
    try {
      session.metadata = this.createMediaMetadata({
        title: AUDIO_KEEPALIVE_METADATA.title,
        artist: AUDIO_KEEPALIVE_METADATA.artist,
        album: AUDIO_KEEPALIVE_METADATA.album,
      });
    } catch {
      // 忽略。
    }
  }

  private setSessionPlaybackState(state: 'playing' | 'paused' | 'none'): void {
    const session = this.mediaSession;
    if (!session) return;
    try {
      session.playbackState = state;
    } catch {
      // 忽略。
    }
  }

  /* ---------------- 一次性手势监听 ---------------- */

  private isKeepaliveButtonEvent(event?: unknown): boolean {
    const target = (event as { target?: { closest?: unknown } } | undefined)?.target;
    const closest = target?.closest;
    if (typeof closest !== 'function') return false;
    try {
      return Boolean(
        (closest as (selector: string) => unknown)(
          AUDIO_KEEPALIVE_GESTURE_SKIP_SELECTOR,
        ),
      );
    } catch {
      return false;
    }
  }

  private attachGestureListeners(): void {
    const doc = this.documentTarget;
    if (!doc || this.gestureAttached || this.disposed) return;
    this.gestureAttached = true;
    for (const type of GESTURE_EVENTS) {
      try {
        doc.addEventListener(type, this.handleGesture, { capture: true });
      } catch {
        // 忽略。
      }
    }
  }

  private detachGestureListeners(): void {
    const doc = this.documentTarget;
    if (!doc || !this.gestureAttached) return;
    this.gestureAttached = false;
    for (const type of GESTURE_EVENTS) {
      try {
        doc.removeEventListener(type, this.handleGesture, { capture: true });
      } catch {
        // 忽略。
      }
    }
  }

  /* ---------------- 公开操作 ---------------- */

  enableFromGesture(): AudioKeepaliveState {
    if (this.disposed) return this.state;
    const audio = this.ensureAudio();
    if (!audio) {
      this.preference = false;
      this.writePreference(false);
      this.detachGestureListeners();
      this.setState('unsupported');
      return 'unsupported';
    }
    // 记录本次激活前的偏好：自动播放被拒绝时据此正确回落 armed / off。
    this.attemptHadPreference = this.preference || this.readPreference();
    // 偏好立即落盘：即使随后自动播放被拒绝，也记住用户开启意图，
    // 让重载后的 `armed` 自动待命与下一次手势恢复生效。
    this.preference = true;
    this.writePreference(true);
    this.detachGestureListeners();
    // 已在播放：保持 active，绝不重复 play() 抢焦点。
    if (
      this.state === 'active' &&
      this.playStarted &&
      audio.paused !== true
    ) {
      return 'active';
    }
    // 乐观置为 active，便于 UI 按钮在同一帧立即反馈；reject 时再回落。
    this.setState('active');
    // 硬红线：play() 必须在同步手势栈内直接调用（此处之前无任何 await）。
    // MediaSession 的 `playing` 状态与元数据只在真正播放成功后才写入，
    // 避免自动播放被拒绝时向系统媒体通知栏谎报「正在播放」。
    this.startPlayback(audio);
    return this.state;
  }

  disable(options: { clearPreference?: boolean } = {}): AudioKeepaliveState {
    const clearPreference = options.clearPreference !== false;
    this.detachGestureListeners();
    this.playStarted = false;
    this.suppressPauseEvent = true;
    try {
      this.audio?.pause();
    } catch {
      // 忽略。
    }
    this.suppressPauseEvent = false;
    this.preference = clearPreference ? false : this.preference;
    if (clearPreference) this.writePreference(false);
    this.setSessionPlaybackState('none');
    if (this.disposed) {
      this.state = 'off';
      return this.state;
    }
    this.setState(this.createAudio ? 'off' : 'unsupported');
    return this.state;
  }

  toggleFromGesture(): AudioKeepaliveState {
    if (this.state === 'active' || this.state === 'armed') {
      return this.disable({ clearPreference: true });
    }
    return this.enableFromGesture();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachGestureListeners();
    this.suppressPauseEvent = true;
    try {
      this.audio?.pause();
    } catch {
      // 忽略。
    }
    this.suppressPauseEvent = false;
    try {
      this.audio?.removeEventListener?.('pause', this.handlePause);
    } catch {
      // 忽略。
    }
    this.audio = null;
    this.setSessionPlaybackState('none');
    const session = this.mediaSession;
    if (session && typeof session.setActionHandler === 'function') {
      for (const action of ['pause', 'stop', 'play']) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // 忽略。
        }
      }
    }
    this.handlersAttached = false;
    if (this.objectUrl) {
      const url = this.objectUrl;
      this.objectUrl = null;
      try {
        this.revokeObjectUrl?.(url);
      } catch {
        // 忽略。
      }
    }
  }
}

/** 创建后台保活控制器（Node 环境缺少 `Audio` 时自然降级为 `unsupported`）。 */
export function createAudioKeepaliveController(
  options: AudioKeepaliveControllerOptions = {},
): AudioKeepaliveController {
  const controller = new DefaultAudioKeepaliveController(options);
  return {
    getState: () => controller.getState(),
    isEnabledPreference: () => controller.isEnabledPreference(),
    enableFromGesture: () => controller.enableFromGesture(),
    disable: (disableOptions) => controller.disable(disableOptions),
    toggleFromGesture: () => controller.toggleFromGesture(),
    dispose: () => controller.dispose(),
  };
}
