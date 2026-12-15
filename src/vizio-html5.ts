import Hls, { FetchLoader, XhrLoader } from 'hls.js';
import { hasSourceAuthorization } from './source-authorization';
import { checkedMediaDelivery, sessionMediaRequest } from './session-media-fetch';
import { SessionPlayer } from './session';
import { mediaFailure } from './browser-policy';
import { nonNegative, supportsNativeHls } from './primitives';
import { subtitleIntent } from './subtitle-intent';
import {
  type OpenPlayerRequest,
  PlayerOperationError,
  boundedPosition,
  growOnlyDuration,
  timelineDuration,
  type PlayerCapabilities,
  type PlayerTrack,
  type PlayerTracks,
} from './types';

export interface HtmlTextTrack {
  readonly kind: string;
  readonly label: string;
  readonly language: string;
  mode: 'disabled' | 'hidden' | 'showing';
}

export interface HtmlMediaLike {
  crossOrigin?: string | null;
  readonly audioTracks?: ArrayLike<{ label: string; language: string; enabled: boolean }>;
  src: string;
  volume?: number;
  muted?: boolean;
  readonly videoWidth?: number;
  readonly videoHeight?: number;
  readonly readyState?: number;
  readonly seeking?: boolean;
  readonly webkitDecodedFrameCount?: number;
  readonly mozDecodedFrames?: number;
  getVideoPlaybackQuality?(): { readonly totalVideoFrames: number; readonly droppedVideoFrames?: number };
  requestVideoFrameCallback?(callback: (now: number, metadata: { mediaTime: number; presentedFrames: number }) => void): number;
  cancelVideoFrameCallback?(handle: number): void;
  currentTime: number;
  readonly duration: number;
  readonly buffered?: { readonly length: number; start(index: number): number; end(index: number): number } | null;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly error: { readonly code: number; readonly message?: string } | null;
  readonly textTracks?: ArrayLike<HtmlTextTrack> & {
    addEventListener?(type: string, listener: () => void): void;
    removeEventListener?(type: string, listener: () => void): void;
  };
  canPlayType?(type: string): string;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  removeAttribute?(name: string): void;
}

/** Chromium 66 added the streamed fetch body hls.js' FetchLoader needs. */
export function supportsFetchStreaming(): boolean {
  return typeof fetch === 'function' &&
    typeof Request !== 'undefined' &&
    typeof ReadableStream !== 'undefined' &&
    typeof AbortController !== 'undefined';
}

export function selectHlsLoader(
  streaming = supportsFetchStreaming(),
): typeof FetchLoader | typeof XhrLoader {
  return streaming ? FetchLoader : XhrLoader;
}

/** Low-RAM Smart TV forks cannot hold a 45/75-second forward buffer. */
export function hlsBufferLimits(lowMemory: boolean): {
  maxBufferLength: number;
  maxMaxBufferLength: number;
  backBufferLength: number;
} {
  return lowMemory
    ? { maxBufferLength: 20, maxMaxBufferLength: 30, backBufferLength: 15 }
    : { maxBufferLength: 45, maxMaxBufferLength: 75, backBufferLength: 30 };
}

export function isLowMemoryTvBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /\b(?:VIZIO|SmartCast|Conjure|Web0S|webOS|Tizen)\b/i.test(navigator.userAgent ?? '');
}

export function isAutoplayBlocked(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'NotAllowedError';
}

/** CORS is needed only for same-origin, gateway, or text-track deliveries. */
export function shouldRequestAnonymousCors(url: URL, request: OpenPlayerRequest): boolean {
  if (typeof location === 'undefined') return false;
  const sameOrigin = url.origin === location.origin;
  const texts = typeof request.textTrackId === 'string' || Boolean(request.preferredSubtitleLanguage);
  return sameOrigin || url.pathname.startsWith('/media/') || texts;
}

export const VIZIO_HTML5_CAPABILITIES: PlayerCapabilities = {
  platform: 'vizio',
  engine: 'HTMLMediaElement',
  directNative: 'probe-required',
  adaptiveStreaming: 'probe-required',
  drm: 'probe-required',
  canSetVolume: true,
  canPause: true,
  canSeek: true,
  canSelectAudioTrack: false,
  canSelectTextTrack: true,
  canDisableTextTrack: true,
  canUseCookies: false,
  canUseUserAgent: false,
  limitations: [
    'No public Vizio playback capability table is assumed; test the exact TV, firmware, source and duration.',
    'This adapter does not set request headers, cookies or audio tracks. Supply a backend-compatible signed/direct URL.',
    'HLS uses hls.js/MSE first on non-Safari browsers and native HLS on Apple Safari or when MSE is unavailable; WebCodecs is not a decoder path.',
    'Adaptive, DRM, seek and subtitle behavior are runtime probes, not platform-wide claims.',
  ],
};

/**
 * Vizio SmartCast uses the browser-native path. It owns no delivery fallback:
 * the backend selects direct/copy/remux/audio/full transcode before this URL is
 * handed to the adapter and records the selected rung.
 */
export class VizioHtml5Adapter extends SessionPlayer {
  get capabilities(): PlayerCapabilities { return { ...VIZIO_HTML5_CAPABILITIES, canSelectAudioTrack: !!this.hls || !!this.media.audioTracks?.length }; }
  private readonly handlers: Record<string, () => void>;
  private hls: Hls | null = null;
  private firstFrameTimer?: ReturnType<typeof setTimeout>;
  private expectedVideo = true;
  private frameProgressStart: { position: number; at: number } | undefined;
  private mediaPoll?: ReturnType<typeof setInterval>;
  private controlGeneration = 0;
  private frameCallback?: number;
  private frameObservationGeneration = 0;
  private presentedFrame?: { position: number; count: number };
  private frameObservation?: { count: number; at: number; position: number };
  private videoFrameProgress: 'unavailable' | 'observing' | 'advancing' | 'stalled' = 'unavailable';
  private lastMediaPosition: number | undefined;
  private frameProgressVerified = false;
  private startupDeadline?: number;
  private nativeHlsFallback: ((stalled?: boolean) => boolean) | null = null;
  private pauseRequested = false;
  private activeKind: OpenPlayerRequest['kind'] | null = null;
  private timelineOffsetSeconds = 0;
  private timelineDurationSeconds: number | undefined;
  private adoptEngineDuration = false;
  private observedTitleDuration: number | null = null;
  private subtitleRequest?: OpenPlayerRequest;
  private subtitleTimer?: ReturnType<typeof setTimeout>;
  private readonly textTrackAdded = () => this.onMetadata();
  private pendingOpen: { readonly sessionId: number; readonly cancel: () => void } | null = null;

  constructor(private readonly media: HtmlMediaLike, private readonly options: { unreliableFrameReporting?: boolean } = {}) {
    super();
    this.handlers = {
      volumechange: () => this.onVolume(),
      loadedmetadata: () => this.onMetadata(),
      canplay: () => this.onCanPlay(),
      play: () => this.onPlay(),
      pause: () => this.onPause(),
      waiting: () => this.onWaiting(),
      playing: () => this.onPlay(),
      seeking: () => this.resetProgressObservation(),
      timeupdate: () => this.onTimeUpdate(),
      progress: () => this.onProgress(),
      ended: () => this.onEnded(),
      error: () => this.onError(),
    };
    for (const [event, handler] of Object.entries(this.handlers)) this.media.addEventListener(event, handler);
    this.media.textTracks?.addEventListener?.('addtrack', this.textTrackAdded);
  }

  open(request: OpenPlayerRequest): Promise<void> {
    clearTimeout(this.subtitleTimer);
    let delivery: URL;
    try { delivery = checkedMediaDelivery(request.url); }
    catch (error) { return Promise.reject(error); }
    if (hasSourceAuthorization(request.authorization)) {
      return Promise.reject(new PlayerOperationError(
        'authorization-unsupported',
        'The Vizio HTML player cannot attach credentials. Use a backend-compatible URL instead.',
      ));
    }
    this.nativeHlsFallback = null;
    this.controlGeneration++;
    this.stopMediaObservation();
    this.clearFirstFrameWatchdog();
    this.cancelPendingOpen();
    this.destroyHls();
    this.invalidateSession();
    this.pauseRequested = request.paused ?? false;
    this.expectedVideo = request.expectedVideo !== false;
    this.resetProgressObservation();
    this.frameProgressVerified = false;
    this.presentedFrame = undefined;
    this.frameObservation = undefined;
    this.videoFrameProgress = 'unavailable';
    this.startupDeadline = request.startupBudgetMs === undefined ? undefined : performance.now() + Math.max(0, Math.min(120_000, request.startupBudgetMs));
    const sessionId = this.startSession(request.kind);
    const isHls = isHlsRequest(request);
    this.update(sessionId, { diagnostics: { decision: request.deliveryDecision, engine: 'native-html', networkTransport: new URL(request.url, location.href).pathname.startsWith('/media/') ? 'browser-proxy' : 'direct', transport: isHls ? 'hls' : 'file' }, volume: { level: this.media.volume ?? 1, muted: this.media.muted ?? false } });
    this.activeKind = request.kind;
    this.timelineOffsetSeconds = nonNegative(request.timelineOffsetSeconds ?? 0);
    this.timelineDurationSeconds = request.timelineDurationSeconds;
    this.adoptEngineDuration = request.adoptEngineDuration === true;
    this.observedTitleDuration = null;
    this.subtitleRequest = request;
    this.media.pause();
    this.media.crossOrigin = shouldRequestAnonymousCors(delivery, request) ? 'anonymous' : null;
    return new Promise<void>((resolve, reject) => {
      let openingTimer: ReturnType<typeof setTimeout> | undefined;
      let targetPosition = request.startAtSeconds ?? 0;
      let attempt = 0;
      const cleanup = () => {
        clearTimeout(openingTimer);
        this.media.removeEventListener('loadedmetadata', onReady);
        this.media.removeEventListener('error', onFailure);
      };
      const onReady = () => {
        if (!this.isCurrent(sessionId)) {
          cleanup();
          resolve();
          return;
        }
        cleanup();
        const readyAttempt = attempt;
        this.watchFirstFrame(sessionId);
        const target = request.kind === 'live'
          ? Math.max(0, this.hls?.liveSyncPosition ?? this.media.currentTime ?? 0)
          : boundedPosition(targetPosition, knownDuration(this.media.duration));
        try { this.resetProgressObservation(); this.media.currentTime = target; } catch { /* browser may delay seek until a later ready state */ }
        this.update(sessionId, {
          state: this.pauseRequested ? 'paused' : 'ready',
          time: this.publishableTime(this.timelineOffsetSeconds + target),
          tracks: this.tracks(),
          error: null,
        });
        if (!this.hls && request.preferredSubtitleLanguage && request.textTrackId !== null) {
          clearTimeout(this.subtitleTimer);
          this.subtitleTimer = setTimeout(() => {
            // A native HLS MIME hint does not establish WebVTT rendition
            // support. Retry the same URL with MSE if no text track appeared.
            if (this.isCurrent(sessionId) && this.subtitleRequest && !this.hls && !this.tracks().text.length)
              this.nativeHlsFallback?.(true);
          }, 750);
        }
        if (this.pauseRequested) {
          this.media.pause();
          this.pendingOpen = null;
          resolve();
          return;
        }
        this.media.play().then(
          () => { if (this.isCurrent(sessionId) && readyAttempt === attempt) { this.pendingOpen = null; resolve(); } },
          (cause) => {
            if (!this.isCurrent(sessionId)) return resolve();
            if (readyAttempt !== attempt) return;
            if (isAutoplayBlocked(cause)) {
              this.pauseRequested = true;
              this.pendingOpen = null;
              this.update(sessionId, {
                state: 'paused',
                notice: 'Select Play to enable playback.',
                error: null,
              });
              resolve();
              return;
            }
            if (this.snapshot.state === 'error' && this.snapshot.error) {
              const failure = this.snapshot.error;
              reject(new PlayerOperationError(failure.code, failure.message, cause, failure.reason, failure.selection));
              return;
            }
            if (this.nativeHlsFallback?.()) return;
            const error = this.media.error ? mediaError(this.media, 'prepare-failed')
              : new PlayerOperationError('prepare-failed', 'The browser could not start the selected source.', cause);
            this.fail(sessionId, error.toFailure());
            reject(error);
          },
        );
      };
      const onFailure = () => {
        // load() clears an obsolete native error while the same dispatch is
        // switching to MSE. That old event must not reject the new attempt.
        if (!this.media.error) return;
        if (this.nativeHlsFallback?.()) return;
        if (!this.isCurrent(sessionId)) {
          cleanup();
          resolve();
          return;
        }
        cleanup();
        const error = mediaError(this.media, 'prepare-failed');
        this.nativeHlsFallback = null;
        this.destroyHls();
        this.fail(sessionId, error.toFailure());
        this.pendingOpen = null;
        reject(error);
      };
      // Metadata is the earliest portable point at which the resume target and
      // finite VOD duration are meaningful. Old TV browsers need not emit the
      // later canplay event before play() is allowed.
      this.media.addEventListener('loadedmetadata', onReady);
      this.media.addEventListener('error', onFailure);
      this.pendingOpen = { sessionId, cancel: () => { cleanup(); resolve(); } };
      const failOpen = (error: PlayerOperationError) => {
        if (!this.isCurrent(sessionId)) return;
        cleanup();
        this.pendingOpen = null;
        this.nativeHlsFallback = null;
        this.destroyHls();
        this.fail(sessionId, error.toFailure());
        reject(error);
      };
      openingTimer = setTimeout(() => failOpen(new PlayerOperationError('prepare-failed', 'The selected source did not become ready in time.')), this.startupDeadline === undefined ? 20000 : Math.max(1, Math.min(20000, this.startupDeadline - performance.now())));
      const startMse = () => {
        this.update(sessionId, { diagnostics: { decision: request.deliveryDecision, engine: 'hls.js', networkTransport: 'browser-proxy', transport: 'hls' } });
        if (!Hls.isSupported()) throw new PlayerOperationError('unsupported-format', 'This browser cannot play HLS. Native HLS or MediaSource support is required.');
        const url = checkedMediaDelivery(request.url);
        const buffers = hlsBufferLimits(isLowMemoryTvBrowser());
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          startFragPrefetch: true,
          maxBufferLength: buffers.maxBufferLength,
          maxMaxBufferLength: buffers.maxMaxBufferLength,
          backBufferLength: buffers.backBufferLength,
          maxBufferSize: 60 * 1000 * 1000,
          maxBufferHole: 0.5,
          capLevelToPlayerSize: true,
          manifestLoadingTimeOut: 12000,
          manifestLoadingRetryDelay: 500,
          levelLoadingTimeOut: 12000,
          levelLoadingRetryDelay: 500,
          fragLoadingTimeOut: 20000,
          fragLoadingRetryDelay: 500,
          loader: selectHlsLoader(),
          fetchSetup: (context, init) => sessionMediaRequest(url.href, context.url, init),
        });
        this.hls = hls;
        if (request.textTrackId === null) hls.subtitleDisplay = false;
        // Consecutive non-fatal network failures stall the video silently
        // (buffer drains, spinner forever). hls.js keeps retrying internally,
        // so three in a row with no successful load in between escalates to a
        // classified error the UI can surface; any successful load resets it.
        let consecutiveNetworkFailures = 0;
        let mediaErrorRecoveries = 0;
        let networkErrorRecoveries = 0;
        const publishTracks = () => {
          if (!this.isCurrent(sessionId)) return;
          this.update(sessionId, { tracks: this.tracks(), qualities: (hls.levels ?? []).map((level, index) => ({
            id: `hls:${index}`, label: `${level.height}p`, width: level.width, height: level.height, bitrate: level.bitrate,
          })), selectedQualityId: hls.autoLevelEnabled ? 'auto' : `hls:${hls.currentLevel}` });
          // hls.js finishes its own default selection after dispatching the
          // track-list event. Apply the server intent once that stack returns.
          void Promise.resolve().then(() => {
            if (this.isCurrent(sessionId) && this.hls === hls) this.applySubtitleIntent();
          });
        };
        const publishBuffered = () => {
          if (this.isCurrent(sessionId) && this.hls === hls) this.onProgress();
        };
        hls.on(Hls.Events.MANIFEST_PARSED, publishTracks);
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, publishTracks);
        hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, publishTracks);
        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, publishTracks);
        hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, publishTracks);
        hls.on(Hls.Events.BUFFER_APPENDED, publishBuffered);
        hls.on(Hls.Events.FRAG_BUFFERED, publishBuffered);
        hls.on(Hls.Events.LEVEL_UPDATED, () => { consecutiveNetworkFailures = 0; });
        hls.on(Hls.Events.FRAG_LOADED, () => { consecutiveNetworkFailures = 0; });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!this.isCurrent(sessionId)) return;
          const status = data.response?.code;
          const details = data.details as string | undefined;
          const isSubtitleError = data.frag?.type === 'subtitle'
            || details === (Hls.ErrorDetails?.SUBTITLE_LOAD_ERROR ?? 'subtitleTrackLoadError')
            || details === (Hls.ErrorDetails?.SUBTITLE_TRACK_LOAD_TIMEOUT ?? 'subtitleTrackLoadTimeOut');
          if (!data.fatal && status !== 406) {
            // Missing or transient subtitle segment/playlist failures must never
            // tear down active video playback.
            if (isSubtitleError) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && ++consecutiveNetworkFailures >= 3) {
              failOpen(new PlayerOperationError('connection-failed', 'The stream connection kept failing. Retry playback or choose another source.', undefined, 'network'));
            }
            return;
          }
          if (status !== 406 && this.frameProgressVerified) {
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaErrorRecoveries < 1) {
              mediaErrorRecoveries += 1;
              hls.recoverMediaError();
              return;
            }
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkErrorRecoveries < 1 && ![401, 403, 404, 406, 410].includes(status ?? 0)) {
              networkErrorRecoveries += 1;
              hls.startLoad();
              return;
            }
          }
          const code = status === 406 ? 'unsupported-format' : data.type === Hls.ErrorTypes.NETWORK_ERROR ? 'connection-failed' : 'unsupported-format';
          const message = status !== 406 && this.frameProgressVerified
            ? 'Playback was interrupted. Retry playback or choose another source.'
            : 'The selected HLS source could not be played.';
          failOpen(new PlayerOperationError(code, message, undefined, status === 406 ? 'container' : undefined));
        });
        hls.attachMedia(this.media as HTMLMediaElement);
        hls.loadSource(url.href);
      };
      try {
        const mseSupported = typeof Hls?.isSupported === 'function' && Hls.isSupported();
        // Smart TV Chromium builds (Vizio SmartCast Chrome 85, webOS/Tizen forks)
        // advertise native HLS via canPlayType("maybe") then stall for up to 8s on
        // fMP4 CMAF or WebVTT playlists. Prefer MSE hls.js first on all non-Safari
        // browsers, keeping native HLS for Apple Safari or when MSE is unavailable.
        const preferNativeHls = supportsNativeHls(this.media) && (!mseSupported || isAppleSafari());
        if (isHls && !preferNativeHls) startMse();
        else {
          if (isHls && mseSupported) {
            // A native MIME hint is not decode evidence. Some Chromium builds
            // advertise HLS, then reject valid MPEG-TS playlists after metadata.
            // Retry that exact capability locally once, before server escalation.
            this.nativeHlsFallback = (stalled = false) => {
              if (!this.isCurrent(sessionId) || !stalled && ![3, 4].includes(this.media.error?.code ?? 0)) return false;
              this.nativeHlsFallback = null;
              this.controlGeneration++;
              this.stopMediaObservation();
              this.clearFirstFrameWatchdog();
              this.resetProgressObservation();
              this.frameProgressVerified = false;
              this.presentedFrame = undefined;
              attempt++;
              if (request.kind !== 'live' && Number.isFinite(this.media.currentTime) && this.media.currentTime > 0)
                targetPosition = this.media.currentTime;
              cleanup();
              this.media.removeAttribute?.('src');
              this.media.load();
              this.update(sessionId, { state: 'buffering', error: null });
              this.media.addEventListener('loadedmetadata', onReady);
              this.media.addEventListener('error', onFailure);
              this.pendingOpen = { sessionId, cancel: () => { cleanup(); resolve(); } };
              openingTimer = setTimeout(() => failOpen(new PlayerOperationError('prepare-failed', 'The selected source did not become ready in time.')), this.startupDeadline === undefined ? 20000 : Math.max(1, Math.min(20000, this.startupDeadline - performance.now())));
              try { startMse(); }
              catch (cause) { failOpen(cause instanceof PlayerOperationError ? cause : new PlayerOperationError('prepare-failed', 'The browser could not prepare the selected source.', cause)); }
              return true;
            };
            // A native HLS engine may stall before loadedmetadata, so the
            // decoded-frame watchdog has not started yet. Give this MIME
            // hint the same eight-second discovery bound, then try MSE once.
            clearTimeout(openingTimer);
            openingTimer = setTimeout(() => {
              if (this.startupDeadline === undefined || performance.now() < this.startupDeadline) {
                if (this.nativeHlsFallback?.(true)) return;
              }
              failOpen(new PlayerOperationError('prepare-failed', 'The selected source did not become ready in time.'));
            }, this.startupDeadline === undefined ? 8000 : Math.max(1, Math.min(8000, this.startupDeadline - performance.now())));
          }
          this.media.src = request.url;
          this.media.load();
        }
      } catch (cause) {
        failOpen(cause instanceof PlayerOperationError ? cause : new PlayerOperationError('prepare-failed', 'The browser could not prepare the selected source.', cause));
      }
    });
  }

  async play(): Promise<void> {
    const sessionId = this.activeSessionOrThrow();
    const control = ++this.controlGeneration;
    this.pauseRequested = false;
    try {
      await this.media.play();
      if (!this.isCurrent(sessionId) || control !== this.controlGeneration) return;
      this.startMediaObservation(sessionId);
      this.watchFirstFrame(sessionId);
      this.update(sessionId, { state: 'playing', error: null });
    } catch (cause) {
      if (!this.isCurrent(sessionId) || control !== this.controlGeneration) return;
      if (isAutoplayBlocked(cause)) {
        this.pauseRequested = true;
        this.stopMediaObservation();
        this.clearFirstFrameWatchdog();
        this.update(sessionId, {
          state: 'paused',
          notice: 'Select Play to enable playback.',
          error: null,
        });
        return;
      }
      const error = mediaFailure(cause);
      this.fail(sessionId, error.toFailure());
      throw error;
    }
  }

  async pause(): Promise<void> {
    this.controlGeneration++;
    this.pauseRequested = true;
    this.stopMediaObservation();
    this.clearFirstFrameWatchdog();
    const sessionId = this.activeSessionOrThrow();
    this.media.pause();
    this.onTimeUpdate();
    this.update(sessionId, { state: 'paused' });
  }

  async seek(positionSeconds: number): Promise<void> {
    const sessionId = this.activeSessionOrThrow();
    if (this.activeKind === 'live') throw new PlayerOperationError('unsupported-operation', 'Live playback does not expose VOD seeking.');
    if (!Number.isFinite(positionSeconds) || positionSeconds < 0) throw new PlayerOperationError('seek-failed', 'Seek position must be a non-negative number.');
    try {
      const target = boundedPosition(positionSeconds - this.timelineOffsetSeconds, knownDuration(this.media.duration));
      this.resetProgressObservation();
      this.media.currentTime = target;
      this.update(sessionId, { time: this.publishableTime(this.timelineOffsetSeconds + target) });
    } catch (cause) {
      const error = new PlayerOperationError('seek-failed', 'The browser could not seek the selected source.', cause);
      this.fail(sessionId, error.toFailure());
      throw error;
    }
  }

  async stop(): Promise<void> {
    clearTimeout(this.subtitleTimer);
    this.subtitleRequest = undefined;
    this.nativeHlsFallback = null;
    this.controlGeneration++;
    this.stopMediaObservation();
    this.clearFirstFrameWatchdog();
    this.cancelPendingOpen();
    this.destroyHls();
    this.invalidateSession();
    this.activeKind = null;
    this.media.pause();
    this.media.removeAttribute?.('src');
    this.media.load();
    this.terminal('stopped');
  }

  async dispose(): Promise<void> {
    await this.stop();
    this.media.textTracks?.removeEventListener?.('addtrack', this.textTrackAdded);
    for (const [event, handler] of Object.entries(this.handlers)) this.media.removeEventListener(event, handler);
    this.terminal('disposed');
  }

  async selectAudioTrack(id: string): Promise<void> {
    if (!this.hls) {
      const index = /^audio:(\d+)$/.exec(id)?.[1];
      const tracks = Array.from(this.media.audioTracks ?? []);
      if (index === undefined || !tracks[Number(index)]) throw new PlayerOperationError('unsupported-operation', 'This audio track is unavailable.');
      tracks.forEach((track, at) => { track.enabled = at === Number(index); });
      this.update(this.snapshot.sessionId, { tracks: this.tracks() }); return;
    }
    const index = /^hls-audio:(\d+)$/.exec(id)?.[1];
    if (!this.hls || index === undefined || !this.hls.audioTracks[Number(index)]) throw new PlayerOperationError('unsupported-operation', 'This audio track is unavailable.');
    this.hls.audioTrack = Number(index); this.update(this.snapshot.sessionId, { tracks: this.tracks() });
  }
  async selectQuality(id: string): Promise<void> {
    if (!this.hls) throw new PlayerOperationError('unsupported-operation', 'Quality selection is unavailable.');
    const index = id === 'auto' ? -1 : Number(/^hls:(\d+)$/.exec(id)?.[1]);
    if (!Number.isInteger(index) || index < -1 || index >= this.hls.levels.length) throw new PlayerOperationError('unsupported-operation', 'Quality is unavailable.');
    this.hls.currentLevel = index; this.update(this.snapshot.sessionId, { selectedQualityId: id });
  }
  private tracks(): PlayerTracks {
    if (!this.hls) return tracksFromMedia(this.media);
    return {
      audio: (this.hls.audioTracks ?? []).map((track, index) => ({ id: `hls-audio:${index}`, label: track.name || track.lang || `Audio ${index + 1}`, language: track.lang, available: true })),
      text: (this.hls.subtitleTracks ?? []).map((track, index) => ({ id: `hls-text:${index}`, label: track.name || track.lang || `Subtitle ${index + 1}`, language: track.lang, available: true })),
      selectedAudioId: this.hls.audioTrack >= 0 ? `hls-audio:${this.hls.audioTrack}` : null,
      selectedTextId: this.hls.subtitleTrack >= 0 ? `hls-text:${this.hls.subtitleTrack}` : null,
    };
  }

  async selectTextTrack(trackId: string | null): Promise<void> {
    clearTimeout(this.subtitleTimer);
    this.subtitleRequest = undefined;
    const sessionId = this.activeSessionOrThrow();
    if (this.hls) {
      const index = trackId === null ? -1 : Number(/^hls-text:(\d+)$/.exec(trackId)?.[1]);
      if (!Number.isInteger(index) || index < -1 || index >= this.hls.subtitleTracks.length) throw new PlayerOperationError('unsupported-operation', 'Subtitle is unavailable.');
      this.hls.subtitleTrack = index; this.hls.subtitleDisplay = index >= 0;
      this.update(sessionId, { tracks: this.tracks() }); return;
    }
    const tracks = selectableTextTracks(this.media);
    if (trackId === null) {
      for (const { track } of tracks) track.mode = 'disabled';
      this.update(sessionId, { tracks: { ...this.snapshot.tracks, selectedTextId: null } });
      return;
    }
    const selected = tracks.find((entry) => entry.id === trackId);
    if (!selected) throw new PlayerOperationError('unsupported-operation', `Subtitle track ${trackId} is not available.`);
    for (const { track } of tracks) track.mode = track === selected.track ? 'showing' : 'disabled';
    this.update(sessionId, { tracks: { ...tracksFromMedia(this.media), selectedTextId: trackId } });
  }

  async setVolume(level: number): Promise<void> {
    this.media.volume = Math.min(1, Math.max(0, Number.isFinite(level) ? level : 1));
    if (this.media.volume > 0) this.media.muted = false;
    this.onVolume();
  }
  async setMuted(muted: boolean): Promise<void> { this.media.muted = muted; this.onVolume(); }
  private onVolume(): void { this.update(this.snapshot.sessionId, { volume: { level: this.media.volume ?? 1, muted: this.media.muted ?? false } }); }
  private clearFirstFrameWatchdog(): void {
    clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = undefined;
  }
  private startMediaObservation(sessionId: number): void {
    this.observePresentedFrames(sessionId);
    if (!this.options.unreliableFrameReporting || this.mediaPoll || this.pauseRequested) return;
    this.mediaPoll = setInterval(() => {
      if (!this.isCurrent(sessionId) || this.media.paused || this.media.ended || this.media.error) {
        this.stopMediaObservation();
        return;
      }
      this.onTimeUpdate();
    }, 250);
  }
  private observePresentedFrames(sessionId: number): void {
    if (!this.media.requestVideoFrameCallback || this.frameCallback !== undefined || this.pauseRequested) return;
    const generation = this.frameObservationGeneration;
    const frame = (_now: number, metadata: { mediaTime: number; presentedFrames: number }) => {
      if (!this.isCurrent(sessionId) || generation !== this.frameObservationGeneration) return;
      const previous = this.presentedFrame;
      this.presentedFrame = { position: metadata.mediaTime, count: metadata.presentedFrames };
      if (!previous || metadata.presentedFrames > previous.count) this.frameProgressVerified = true;
      this.clearFirstFrameWatchdog();
      this.frameCallback = this.media.requestVideoFrameCallback!(frame);
    };
    this.frameCallback = this.media.requestVideoFrameCallback(frame);
  }
  private stopMediaObservation(): void {
    this.frameObservationGeneration++;
    if (this.frameCallback !== undefined) this.media.cancelVideoFrameCallback?.(this.frameCallback);
    this.frameCallback = undefined;
    clearInterval(this.mediaPoll);
    this.mediaPoll = undefined;
  }
  private resetProgressObservation(): void {
    this.frameProgressStart = undefined;
    this.lastMediaPosition = undefined;
    this.frameObservation = undefined;
    this.videoFrameProgress = 'unavailable';
  }
  private observeMediaProgress(): boolean {
    const position = this.media.currentTime;
    if (this.pauseRequested || this.media.paused || this.media.seeking || this.media.error || !Number.isFinite(position)) {
      this.resetProgressObservation();
      return false;
    }
    const advancing = this.lastMediaPosition !== undefined && position > this.lastMediaPosition;
    this.lastMediaPosition = position;
    if (!this.frameProgressVerified) {
      const at = performance.now(), start = this.frameProgressStart;
      const elapsed = start ? (at - start.at) / 1000 : 0;
      const delta = start ? position - start.position : 0;
      if (!start || delta < 0 || delta > Math.max(2, elapsed * 4))
        this.frameProgressStart = { position, at };
      else if (elapsed >= 0.5 && delta >= 0.5)
        this.frameProgressVerified = true;
    }
    return advancing;
  }
  private frameDiagnostics(): Partial<NonNullable<typeof this.snapshot.diagnostics>> {
    const quality = this.media.getVideoPlaybackQuality?.();
    const decodedFrames = this.media.webkitDecodedFrameCount ?? this.media.mozDecodedFrames;
    const count = this.presentedFrame?.count ?? (decodedFrames && decodedFrames > 0 ? decodedFrames : undefined) ?? (quality ? quality.totalVideoFrames - (quality.droppedVideoFrames ?? 0) : undefined);
    const position = this.media.currentTime, at = performance.now();
    if (count !== undefined && count > 0 && !this.media.paused && !this.pauseRequested && !this.media.seeking) {
      const previous = this.frameObservation;
      if (!previous || count < previous.count || position < previous.position) {
        this.frameObservation = { count, at, position };
        this.videoFrameProgress = 'observing';
      } else if (count > previous.count) {
        this.frameObservation = { count, at, position };
        this.videoFrameProgress = 'advancing';
        this.frameProgressVerified = true;
      } else if (at - previous.at >= 2000 && position - previous.position >= 1) {
        this.videoFrameProgress = 'stalled';
      }
    }
    return {
      decodedFrames,
      videoFrames: quality?.totalVideoFrames,
      droppedFrames: quality?.droppedVideoFrames,
      presentedFrames: this.presentedFrame?.count,
      presentedPositionSeconds: this.presentedFrame ? this.timelineOffsetSeconds + this.presentedFrame.position : undefined,
      mediaPositionSeconds: this.timelineOffsetSeconds + position,
      videoFrameProgress: this.videoFrameProgress,
      videoFrameAgeMs: this.frameObservation ? Math.max(0, at - this.frameObservation.at) : undefined,
    };
  }
  private hasVideoFrame(): boolean {
    const quality = this.media.getVideoPlaybackQuality?.();
    const frames = quality ? Math.max(0, quality.totalVideoFrames - (quality.droppedVideoFrames ?? 0)) : undefined;
    if (this.presentedFrame !== undefined) return true;
    const dimensionsPresent = (this.media.videoWidth ?? 0) > 0 && (this.media.readyState ?? 0) >= 2;
    if (dimensionsPresent && (frames === undefined || frames > 0)) return true;
    // Hardware overlay planes can report zero decoded frames while the clock advances.
    return (
      (dimensionsPresent && this.frameProgressVerified && !this.media.paused) ||
      (this.options.unreliableFrameReporting === true && this.frameProgressVerified)
    );
  }
  private watchFirstFrame(sessionId: number): void {
    if (!this.expectedVideo || this.pauseRequested || this.media.videoWidth === undefined || this.hasVideoFrame() || this.firstFrameTimer) return;
    this.firstFrameTimer = setTimeout(() => {
      this.clearFirstFrameWatchdog();
      if (!this.isCurrent(sessionId) || this.pauseRequested || this.hasVideoFrame() || this.snapshot.state === 'error') return;
      if ((this.startupDeadline === undefined || performance.now() < this.startupDeadline) && this.nativeHlsFallback?.(true)) return;
      this.nativeHlsFallback = null;
      this.fail(sessionId, { code: 'unsupported-format', message: 'The selected source did not produce a decoded video frame.' });
      this.stopMediaObservation();
      this.media.pause(); this.destroyHls();
    }, this.startupDeadline === undefined ? 8000 : Math.max(1, this.startupDeadline - performance.now()));
  }
  /** The seek bar's length: the server total, raised only by an original file. */
  private titleDuration(): number | null {
    const next = timelineDuration(this.timelineDurationSeconds, knownDuration(this.media.duration), this.adoptEngineDuration);
    return (this.observedTitleDuration = growOnlyDuration(this.observedTitleDuration, next));
  }

  private onMetadata(): void {
    if (this.hasVideoFrame()) this.clearFirstFrameWatchdog();
    const sessionId = this.snapshot.sessionId;
    if (!this.isCurrent(sessionId)) return;
    this.applySubtitleIntent();
    this.update(sessionId, { diagnostics: this.snapshot.diagnostics ? { ...this.snapshot.diagnostics, width: this.media.videoWidth, height: this.media.videoHeight, ...this.frameDiagnostics() } : undefined, time: this.publishableTime(), tracks: this.tracks() });
  }

  private onCanPlay(): void { this.onMetadata(); }

  private applySubtitleIntent(): void {
    const request = this.subtitleRequest;
    if (!request) return;
    const tracks = this.tracks().text;
    if (!tracks.length) return; // Native renditions can arrive after metadata.
    const id = subtitleIntent(request, tracks);
    if (id === undefined) return;
    clearTimeout(this.subtitleTimer);
    this.subtitleRequest = undefined;
    // Selection is synchronous here; avoid an unobserved rejected promise.
    if (this.hls) {
      this.hls.subtitleTrack = id === null ? -1 : Number(id.slice('hls-text:'.length));
      this.hls.subtitleDisplay = id !== null;
    } else {
      for (const entry of selectableTextTracks(this.media))
        entry.track.mode = entry.id === id ? 'showing' : 'disabled';
    }
    this.update(this.snapshot.sessionId, { tracks: this.tracks() });
  }
  private onPlay(): void {
    if (this.media.error || this.snapshot.state === 'error') return;
    const sessionId = this.snapshot.sessionId;
    if (this.pauseRequested) {
      this.media.pause();
      this.update(sessionId, { state: 'paused' });
      return;
    }
    this.startMediaObservation(sessionId);
    this.update(sessionId, { state: 'playing', error: null });
  }
  private onPause(): void {
    this.stopMediaObservation();
    this.resetProgressObservation();
    if (this.pauseRequested) this.clearFirstFrameWatchdog();
    const sessionId = this.snapshot.sessionId;
    if (!this.media.ended && !this.media.error && this.snapshot.state !== 'error')
      this.update(sessionId, { state: 'paused' });
  }
  private onWaiting(): void {
    if (this.pauseRequested) return;
    if (this.media.error || this.snapshot.state === 'error') return;
    const sessionId = this.snapshot.sessionId;
    this.update(sessionId, { state: 'buffering' });
  }
  private onTimeUpdate(): void {
    if (this.media.error || this.snapshot.state === 'error' || !this.activeKind) return;
    const advancing = this.observeMediaProgress();
    if (this.hasVideoFrame()) this.clearFirstFrameWatchdog();
    const sessionId = this.snapshot.sessionId;
    this.update(sessionId, { ...(advancing && !this.pauseRequested && !this.media.paused && !this.media.seeking &&
      this.hasVideoFrame() && ['ready', 'buffering'].includes(this.snapshot.state) ? { state: 'playing' as const } : {}),
      diagnostics: this.snapshot.diagnostics ? { ...this.snapshot.diagnostics, width: this.media.videoWidth, height: this.media.videoHeight, ...this.frameDiagnostics(), presentationEvidence: this.frameProgressVerified ? 'media-progress' : undefined } : undefined, time: this.publishableTime() });
  }
  /**
   * `progress` fires while data downloads even when `timeupdate` is silent
   * (mid-stall buffering, paused prefetch). Publishing here keeps the UI's
   * buffered ranges advancing during exactly the states where the viewer
   * watches the bar; ranges stay engine-reported, never invented.
   */
  private onProgress(): void {
    if (this.media.error || this.snapshot.state === 'error') return;
    this.update(this.snapshot.sessionId, { time: this.publishableTime() });
  }
  private publishableTime(positionOverride?: number): { positionSeconds: number; durationSeconds: number | null; bufferedRanges?: { start: number; end: number }[]; bufferedEndSeconds?: number | null } {
    const time = { positionSeconds: positionOverride ?? (this.timelineOffsetSeconds + this.media.currentTime), durationSeconds: this.titleDuration() };
    const ranges = this.engineBufferedRanges();
    if (!ranges) return time;
    return { ...time, bufferedRanges: ranges, bufferedEndSeconds: ranges[ranges.length - 1]?.end ?? null };
  }
  private engineBufferedRanges(): { start: number; end: number }[] | null {
    const buffered = this.media.buffered;
    if (!buffered || !buffered.length) return null;
    const ranges: { start: number; end: number }[] = [];
    for (let index = 0; index < buffered.length; index += 1) {
      const start = this.timelineOffsetSeconds + buffered.start(index);
      const end = this.timelineOffsetSeconds + buffered.end(index);
      if (end > start) ranges.push({ start, end });
    }
    return ranges.length ? ranges : null;
  }
  private onEnded(): void {
    this.stopMediaObservation();
    if (this.media.error || this.snapshot.state === 'error') return;
    const sessionId = this.snapshot.sessionId;
    this.update(sessionId, { state: 'ended' });
  }
  private onError(): void {
    if (this.nativeHlsFallback?.()) return;
    if (!this.media.error) return;
    this.stopMediaObservation();
    const sessionId = this.snapshot.sessionId;
    this.fail(sessionId, mediaError(this.media, 'connection-failed').toFailure());
  }

  private destroyHls(): void {
    this.hls?.destroy();
    this.hls = null;
  }

  private cancelPendingOpen(): void {
    if (this.pendingOpen) {
      this.pendingOpen.cancel();
      this.pendingOpen = null;
    }
  }
}

function listTextTracks(media: HtmlMediaLike): HtmlTextTrack[] {
  if (!media.textTracks) return [];
  return Array.from({ length: media.textTracks.length }, (_, index) => media.textTracks![index]);
}

/** Preserve native indices: filtered-array indices cannot select the right cue. */
function selectableTextTracks(media: HtmlMediaLike): readonly { readonly id: string; readonly track: HtmlTextTrack }[] {
  return listTextTracks(media).flatMap((track, index) => (
    track.kind === 'captions' || track.kind === 'subtitles'
      ? [{ id: `text:${index}`, track }]
      : []
  ));
}

function tracksFromMedia(media: HtmlMediaLike): PlayerTracks {
  const tracks = selectableTextTracks(media);
  const text = tracks
    .map(({ id, track }, index): PlayerTrack => ({
      id,
      label: track.label || `Subtitle ${index + 1}`,
      language: track.language || undefined,
      available: true,
    }));
  const selectedTextId = tracks.find((entry) => entry.track.mode === 'showing')?.id ?? null;
  const audio = Array.from(media.audioTracks ?? []).map((track, index) => ({ id: `audio:${index}`, label: track.label || track.language || `Audio ${index + 1}`, language: track.language, available: true }));
  const selectedAudio = Array.from(media.audioTracks ?? []).findIndex(track => track.enabled);
  return { audio, text, selectedAudioId: selectedAudio >= 0 ? `audio:${selectedAudio}` : null, selectedTextId };
}

function isAppleSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  const vendor = navigator.vendor ?? '';
  return /\bSafari\b/i.test(ua)
    && /\bApple Computer\b/i.test(vendor)
    && !/\b(?:Chrome|CriOS|Chromium|Edg|OPR|VIZIO|SmartCast|Conjure|Web0S|webOS|Tizen)\b/i.test(ua);
}

function isHlsRequest(request: OpenPlayerRequest): boolean {
  const format = request.deliveryFormat?.toLowerCase();
  if (format === 'mp4' || format === 'm4v' || format === 'mov' || format === 'mkv' || format === 'webm') return false;
  if (/\.(?:mp4|m4v|mov|mkv|webm)(?:[?#]|$)/i.test(request.url)) return false;
  return format === 'hls' || /\.m3u8(?:[?#]|$)/i.test(request.url);
}

function knownDuration(duration: number): number | null {
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function mediaError(media: HtmlMediaLike, code: 'prepare-failed' | 'connection-failed'): PlayerOperationError {
  const message = media.error?.message ?? `HTML media error ${media.error?.code ?? 'unknown'}.`;
  return new PlayerOperationError(media.error?.code === 3 || media.error?.code === 4 ? 'unsupported-format' : code, message, media.error);
}
