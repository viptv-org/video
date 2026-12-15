import { afterEach, describe, expect, it, vi } from 'vitest';
import { FetchLoader, XhrLoader } from 'hls.js';
import {
  hlsBufferLimits,
  isAutoplayBlocked,
  isLowMemoryTvBrowser,
  selectHlsLoader,
  shouldRequestAnonymousCors,
  supportsFetchStreaming,
  VizioHtml5Adapter,
  type HtmlMediaLike,
} from '../src/vizio-html5';
import type { OpenPlayerRequest } from '../src/types';

const hls = vi.hoisted(() => ({ supported: true, instances: [] as Array<{ config: Record<string, unknown> }> }));
vi.mock('hls.js', () => ({
  FetchLoader: class FetchLoader {},
  XhrLoader: class XhrLoader {},
  default: class {
    static isSupported = () => hls.supported;
    static Events = {};
    static ErrorTypes = {};
    static ErrorDetails = {};
    destroy = vi.fn();
    loadSource = vi.fn();
    attachMedia = vi.fn();
    on = vi.fn();
    constructor(readonly config: Record<string, unknown>) { hls.instances.push(this); }
  },
}));

const defaultUa = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
function setUserAgent(userAgent: string) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
}
function restoreBrowser() {
  if (defaultUa) Object.defineProperty(navigator, 'userAgent', defaultUa);
  else delete (navigator as unknown as Record<string, unknown>).userAgent;
}

type FakeMedia = HtmlMediaLike & {
  fire(type: string): void;
  playbackQuality: { totalVideoFrames: number; droppedVideoFrames?: number };
  paused: boolean;
  readyState: number;
  videoWidth: number;
  seeking: boolean;
};

function fakeMedia(overrides: Partial<FakeMedia> = {}): FakeMedia {
  const listeners = new Map<string, Set<() => void>>();
  const fire = (type: string) => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener();
  };
  const media = {
    src: '',
    crossOrigin: null as string | null,
    volume: 1,
    muted: false,
    videoWidth: 0,
    videoHeight: 0,
    readyState: 0,
    seeking: false,
    paused: true,
    ended: false,
    error: null,
    currentTime: 0,
    duration: Number.NaN,
    playbackQuality: { totalVideoFrames: 0, droppedVideoFrames: 0 },
    textTracks: Object.assign([], { addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    getVideoPlaybackQuality() { return media.playbackQuality; },
    play: vi.fn(async () => { media.paused = false; fire('play'); }),
    pause: vi.fn(() => { media.paused = true; fire('pause'); }),
    load: vi.fn(),
    canPlayType: vi.fn(() => ''),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener);
    }),
    removeAttribute: vi.fn(),
    fire,
    ...overrides,
  } as unknown as FakeMedia;
  return media;
}

const request: OpenPlayerRequest = {
  url: 'https://cdn.example/movie.mp4',
  kind: 'vod',
  deliveryFormat: 'mp4',
};

const adapters: VizioHtml5Adapter[] = [];
function adapter(media: FakeMedia, options: { unreliableFrameReporting?: boolean } = {}) {
  const instance = new VizioHtml5Adapter(media as unknown as HtmlMediaLike, options);
  adapters.push(instance);
  return instance;
}

afterEach(async () => {
  await Promise.all(adapters.splice(0).map(instance => instance.dispose()));
  restoreBrowser();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Vizio HTML5 recovery evidence', () => {
  it('verifies forward media progress on every platform, not only PS4', () => {
    const media = fakeMedia({ paused: false });
    const player = adapter(media) as unknown as {
      observeMediaProgress(): boolean;
      frameProgressVerified: boolean;
    };
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValueOnce(1_000);
    media.currentTime = 10;
    expect(player.observeMediaProgress()).toBe(false);
    expect(player.frameProgressVerified).toBe(false);
    now.mockReturnValueOnce(1_700);
    media.currentTime = 10.7;
    expect(player.observeMediaProgress()).toBe(true);
    expect(player.frameProgressVerified).toBe(true);
  });

  it('rejects a clock jump as playback evidence on every platform', () => {
    const media = fakeMedia({ paused: false });
    const player = adapter(media) as unknown as {
      observeMediaProgress(): boolean;
      frameProgressVerified: boolean;
    };
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValueOnce(1_000);
    media.currentTime = 10;
    player.observeMediaProgress();
    now.mockReturnValueOnce(1_100);
    media.currentTime = 60;
    expect(player.observeMediaProgress()).toBe(true);
    expect(player.frameProgressVerified).toBe(false);
  });

  it('marks progress verified when decoded frame counters advance', () => {
    const media = fakeMedia({ paused: false });
    const player = adapter(media) as unknown as {
      frameDiagnostics(): { videoFrameProgress?: string };
      frameProgressVerified: boolean;
    };
    media.playbackQuality = { totalVideoFrames: 10, droppedVideoFrames: 0 };
    player.frameDiagnostics();
    expect(player.frameProgressVerified).toBe(false);
    media.playbackQuality = { totalVideoFrames: 42, droppedVideoFrames: 0 };
    expect(player.frameDiagnostics().videoFrameProgress).toBe('advancing');
    expect(player.frameProgressVerified).toBe(true);
  });

  it('marks progress verified when presented frame callbacks arrive', () => {
    const media = fakeMedia({ paused: false });
    const callbacks: Array<(now: number, metadata: { mediaTime: number; presentedFrames: number }) => void> = [];
    Object.assign(media, {
      requestVideoFrameCallback: vi.fn((callback: (typeof callbacks)[number]) => {
        callbacks.push(callback);
        return callbacks.length;
      }),
      cancelVideoFrameCallback: vi.fn(),
    });
    const player = adapter(media, { unreliableFrameReporting: true });
    const opening = player.open(request);
    media.fire('loadedmetadata');
    void opening;
    return opening.then(async () => {
      const internals = player as unknown as {
        startMediaObservation(sessionId: number): void;
        frameProgressVerified: boolean;
      };
      internals.startMediaObservation(player.snapshot.sessionId);
      callbacks[0]!(0, { mediaTime: 0.5, presentedFrames: 1 });
      expect(internals.frameProgressVerified).toBe(true);
    });
  });

  it('treats a hardware-overlay zero frame count as a picture when the clock advances', () => {
    const media = fakeMedia({
      paused: false,
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 2,
      playbackQuality: { totalVideoFrames: 0, droppedVideoFrames: 0 },
    });
    const player = adapter(media) as unknown as {
      hasVideoFrame(): boolean;
      frameProgressVerified: boolean;
    };
    expect(player.hasVideoFrame()).toBe(false);
    player.frameProgressVerified = true;
    expect(player.hasVideoFrame()).toBe(true);
    media.paused = true;
    expect(player.hasVideoFrame()).toBe(false);
    media.paused = false;
    media.readyState = 0;
    expect(player.hasVideoFrame()).toBe(false);
  });

  it('keeps the unreliable-frame-reporting bypass before dimensions settle', () => {
    const media = fakeMedia({ paused: true, videoWidth: 0, readyState: 0 });
    const player = adapter(media, { unreliableFrameReporting: true }) as unknown as {
      hasVideoFrame(): boolean;
      frameProgressVerified: boolean;
    };
    expect(player.hasVideoFrame()).toBe(false);
    player.frameProgressVerified = true;
    expect(player.hasVideoFrame()).toBe(true);
  });
});

describe('Vizio HTML5 autoplay and CORS classification', () => {
  it('classifies NotAllowedError and pauses instead of emitting a fatal prepare error', async () => {
    const media = fakeMedia({
      play: vi.fn(async () => {
        throw new DOMException('Autoplay denied', 'NotAllowedError');
      }),
    });
    const player = adapter(media);
    const opening = player.open(request);
    media.src = 'https://cdn.example/movie.mp4';
    media.fire('loadedmetadata');
    await expect(opening).resolves.toBeUndefined();
    expect(player.snapshot.state).toBe('paused');
    expect(player.snapshot.error).toBeNull();
    expect(player.snapshot.notice).toBe('Select Play to enable playback.');
    expect(media.crossOrigin).toBeNull();
    expect(isAutoplayBlocked(new DOMException('x', 'NotAllowedError'))).toBe(true);
    expect(isAutoplayBlocked(new DOMException('x', 'AbortError'))).toBe(false);
    expect(isAutoplayBlocked(new Error('Autoplay denied'))).toBe(false);
  });

  it('handles an autoplay refusal from play() as paused playback with a prompt', async () => {
    const media = fakeMedia();
    const player = adapter(media);
    const opening = player.open({ ...request, paused: true });
    media.fire('loadedmetadata');
    await opening;
    media.play = vi.fn(async () => {
      throw new DOMException('Autoplay denied', 'NotAllowedError');
    });
    await expect(player.play()).resolves.toBeUndefined();
    expect(player.snapshot.state).toBe('paused');
    expect(player.snapshot.error).toBeNull();
    expect(player.snapshot.notice).toBe('Select Play to enable playback.');
  });

  it('keeps the media element free of CORS on direct third-party files but requires it for text/gateway playback', () => {
    const thirdParty = new URL('https://cdn.example/movie.mp4');
    expect(shouldRequestAnonymousCors(thirdParty, request)).toBe(false);
    expect(shouldRequestAnonymousCors(thirdParty, { ...request, preferredSubtitleLanguage: 'en' })).toBe(true);
    expect(shouldRequestAnonymousCors(thirdParty, { ...request, textTrackId: 'text:0' })).toBe(true);
    expect(shouldRequestAnonymousCors(thirdParty, { ...request, textTrackId: null })).toBe(false);
    expect(shouldRequestAnonymousCors(new URL('https://tv.example/media/movie.mp4'), request)).toBe(true);
    expect(shouldRequestAnonymousCors(new URL(`${location.origin}/movie.mp4`), request)).toBe(true);
  });

  it('applies the CORS decision to the media element on open', async () => {
    const direct = fakeMedia();
    const directPlayer = adapter(direct);
    const directOpening = directPlayer.open(request);
    direct.fire('loadedmetadata');
    await directOpening;
    expect(direct.crossOrigin).toBeNull();

    const gateway = fakeMedia();
    const gatewayPlayer = adapter(gateway);
    const gatewayOpening = gatewayPlayer.open({ ...request, url: 'https://tv.example/media/movie.mp4' });
    gateway.fire('loadedmetadata');
    await gatewayOpening;
    expect(gateway.crossOrigin).toBe('anonymous');
  });
});

describe('Vizio HTML5 hls.js engine tuning', () => {
  it('uses conservative buffers on low-RAM Smart TVs and keeps the desktop budget', () => {
    expect(hlsBufferLimits(true)).toEqual({ maxBufferLength: 20, maxMaxBufferLength: 30, backBufferLength: 15 });
    expect(hlsBufferLimits(false)).toEqual({ maxBufferLength: 45, maxMaxBufferLength: 75, backBufferLength: 30 });
  });

  it('falls back to the XHR loader before Chromium 66 exposes streamed fetch bodies', () => {
    expect(selectHlsLoader(true)).toBe(FetchLoader);
    expect(selectHlsLoader(false)).toBe(XhrLoader);
  });

  it('detects streamed fetch support and chooses the loader automatically', () => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', undefined);
    expect(supportsFetchStreaming()).toBe(false);
    expect(selectHlsLoader()).toBe(XhrLoader);
    vi.stubGlobal('fetch', originalFetch);
    expect(supportsFetchStreaming()).toBe(true);
    expect(selectHlsLoader()).toBe(FetchLoader);
  });

  it('detects low-memory Smart TV browsers by user agent', () => {
    const browsers = [
      'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 Chrome/85 Safari/537.36 VIZIO/1.0 SmartCast',
      'Mozilla/5.0 (Linux) AppleWebKit/537.36 Conjure/1.0',
      'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36',
      'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36',
    ];
    for (const ua of browsers) {
      setUserAgent(ua);
      expect(isLowMemoryTvBrowser()).toBe(true);
    }
    setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36');
    expect(isLowMemoryTvBrowser()).toBe(false);
    setUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15');
    expect(isLowMemoryTvBrowser()).toBe(false);
  });

  it('selects the hls.js loader based on streamed fetch support when opening HLS', async () => {
    hls.instances.length = 0;
    const media = fakeMedia();
    const player = adapter(media);
    const opening = player.open({
      url: 'https://cdn.example/movie.m3u8',
      kind: 'vod',
      deliveryFormat: 'hls',
      paused: true,
    });
    media.fire('loadedmetadata');
    await opening;
    expect(hls.instances).toHaveLength(1);
    expect(hls.instances[0]!.config.loader).toBe(FetchLoader);
  });

  it('uses XhrLoader when streamed fetch is unavailable on older TV WebViews', async () => {
    hls.instances.length = 0;
    vi.stubGlobal('fetch', undefined);
    const media = fakeMedia();
    const player = adapter(media);
    const opening = player.open({
      url: 'https://cdn.example/movie.m3u8',
      kind: 'vod',
      deliveryFormat: 'hls',
      paused: true,
    });
    media.fire('loadedmetadata');
    await opening;
    expect(hls.instances).toHaveLength(1);
    expect(hls.instances[0]!.config.loader).toBe(XhrLoader);
  });
});
