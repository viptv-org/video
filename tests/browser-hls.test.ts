import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VizioHtml5Adapter } from '../src/vizio-html5';
import type { HtmlMediaLike } from '../src/vizio-html5';

const defaultUa = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
const defaultVendor = Object.getOwnPropertyDescriptor(Navigator.prototype, 'vendor');
function setBrowser(userAgent: string, vendor: string) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
  Object.defineProperty(navigator, 'vendor', { configurable: true, value: vendor });
}
function useAppleSafari() {
  setBrowser(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    'Apple Computer, Inc.',
  );
}
function restoreBrowser() {
  if (defaultUa) Object.defineProperty(navigator, 'userAgent', defaultUa);
  else delete (navigator as unknown as Record<string, unknown>).userAgent;
  if (defaultVendor) Object.defineProperty(navigator, 'vendor', defaultVendor);
  else delete (navigator as unknown as Record<string, unknown>).vendor;
}

const hls = vi.hoisted(() => ({ supported: true, instances: [] as Array<{ config: Record<string, unknown> & { fetchSetup: (context: { url: string }, init?: RequestInit) => Request }; destroy: ReturnType<typeof vi.fn>; loadSource: ReturnType<typeof vi.fn>; listeners: Record<string, (event: string, data: { fatal: boolean; type: string; details?: string; frag?: { type?: string }; response?: { code: number } }) => void> }> }));
vi.mock('hls.js', () => ({ FetchLoader: class FetchLoader {}, XhrLoader: class XhrLoader {}, default: class {
  static isSupported = () => hls.supported;
  static Events = { ERROR: 'error', LEVEL_UPDATED: 'levelUpdated', FRAG_LOADED: 'fragLoaded' };
  static ErrorTypes = { NETWORK_ERROR: 'network' };
  static ErrorDetails = { SUBTITLE_LOAD_ERROR: 'subtitleTrackLoadError', SUBTITLE_TRACK_LOAD_TIMEOUT: 'subtitleTrackLoadTimeOut' };
  destroy = vi.fn(); loadSource = vi.fn(); attachMedia = vi.fn();
  listeners: Record<string, (event: string, data: { fatal: boolean; type: string; details?: string; frag?: { type?: string }; response?: { code: number } }) => void> = {};
  constructor(readonly config: Record<string, unknown> & { fetchSetup: (context: { url: string }, init?: RequestInit) => Request }) { hls.instances.push(this); }
  on(event: string, callback: (event: string, data: { fatal: boolean; type: string; details?: string; frag?: { type?: string }; response?: { code: number } }) => void) { this.listeners[event] = callback; }
} }));
class Media implements HtmlMediaLike {
  src = ''; currentTime = 0; duration = 90; paused = true; ended = false; error: { code: number; message?: string } | null = null;
  nativeHls = false;
  events = new EventTarget();
  canPlayType = () => this.nativeHls ? 'probably' : '';
  play = vi.fn(async () => {}); pause = vi.fn(); load = vi.fn(() => { this.error = null; });
  removeAttribute = vi.fn(() => { this.src = ''; });
  addEventListener(event: string, listener: () => void) { this.events.addEventListener(event, listener); }
  removeEventListener(event: string, listener: () => void) { this.events.removeEventListener(event, listener); }
  emit(event: string) { this.events.dispatchEvent(new Event(event)); }
}
const url = () => `${window.location.origin}/media/session/cap/index.m3u8`;
beforeEach(() => { hls.supported = true; hls.instances.length = 0; restoreBrowser(); });
afterEach(() => { restoreBrowser(); });

it('accepts advancing native playback when the host reports frame APIs as unreliable', async () => {
 vi.useFakeTimers();useAppleSafari();const media=new Media();media.nativeHls=true;
 Object.defineProperties(media,{videoWidth:{value:0},videoHeight:{value:0},readyState:{value:4},getVideoPlaybackQuality:{value:()=>({totalVideoFrames:0})}});
 const player=new VizioHtml5Adapter(media,{unreliableFrameReporting:true});
 try{
  const opening=player.open({url:url(),kind:'vod'});media.emit('loadedmetadata');await opening;
  media.paused=false;media.emit('playing');
  await vi.advanceTimersByTimeAsync(250);
  media.currentTime=.75;await vi.advanceTimersByTimeAsync(750);media.emit('timeupdate');
  await vi.advanceTimersByTimeAsync(9000);
  expect(player.snapshot.state).toBe('playing');expect(hls.instances).toHaveLength(0);
  expect(player.snapshot.diagnostics).toMatchObject({videoFrames:0,presentationEvidence:'media-progress'});
 }finally{await player.dispose();vi.useRealTimers();}
});

it('does not accept metadata or a seek jump as native playback progress evidence', async () => {
 vi.useFakeTimers();const media=new Media();media.nativeHls=true;
 Object.defineProperties(media,{videoWidth:{value:0},readyState:{value:4},getVideoPlaybackQuality:{value:()=>({totalVideoFrames:0})}});
 const player=new VizioHtml5Adapter(media,{unreliableFrameReporting:true});
 try{
  const opening=player.open({url:url(),kind:'vod',startupBudgetMs:1000});media.emit('loadedmetadata');await opening;
  media.paused=false;media.emit('playing');media.emit('seeking');media.currentTime=30;media.emit('timeupdate');
  await vi.advanceTimersByTimeAsync(1001);
  expect(player.snapshot.state).toBe('error');expect(player.snapshot.diagnostics?.presentationEvidence).toBeUndefined();
 }finally{await player.dispose();vi.useRealTimers();}
});
it('recovers from coarse native clock updates without playing or ready-state reports', async () => {
 vi.useFakeTimers();const media=new Media();media.nativeHls=true;
 Object.defineProperties(media,{videoWidth:{value:0},readyState:{value:0},getVideoPlaybackQuality:{value:()=>({totalVideoFrames:0})}});
 const player=new VizioHtml5Adapter(media,{unreliableFrameReporting:true});
 try {
  const opening=player.open({url:url(),kind:'vod'});media.emit('loadedmetadata');await opening;
  media.paused=false;media.emit('play');media.emit('waiting');
  await vi.advanceTimersByTimeAsync(1000);
  // Native engines can report buffering between every segment without another
  // playing event. A timeupdate event is not required for the polling fallback.
  media.emit('waiting');media.currentTime=1;await vi.advanceTimersByTimeAsync(250);
  expect(player.snapshot.state).toBe('playing');
  expect(player.snapshot.diagnostics?.presentationEvidence).toBe('media-progress');
  await vi.advanceTimersByTimeAsync(9000);expect(player.snapshot.error).toBeNull();
 } finally {await player.dispose();vi.useRealTimers();}
});

it.each([false,true])('recovers stale buffering from decoded clock progress (paused=%s)',async paused=>{
 const media=new Media();Object.defineProperties(media,{videoWidth:{value:1920},readyState:{value:4},getVideoPlaybackQuality:{value:()=>({totalVideoFrames:10})}});
 const player=new VizioHtml5Adapter(media);
 try {
  const opening=player.open({url:url(),kind:'vod',paused});media.emit('loadedmetadata');await opening;
  media.paused=paused;media.emit('timeupdate');media.emit('waiting');media.currentTime=1;media.emit('timeupdate');
  expect(player.snapshot.state).toBe(paused?'paused':'playing');
 } finally {await player.dispose();}
});

it.each(['stalled','paused','jump','seek'] as const)('rejects %s clocks even with unreliable native frame APIs',async kind=>{
 vi.useFakeTimers();const media=new Media();media.nativeHls=true;hls.supported=false;
 Object.defineProperties(media,{videoWidth:{value:0},readyState:{value:4},getVideoPlaybackQuality:{value:()=>({totalVideoFrames:0})}});
 const player=new VizioHtml5Adapter(media,{unreliableFrameReporting:true});
 try {
  const opening=player.open({url:url(),kind:'vod',startupBudgetMs:2000});media.emit('loadedmetadata');await opening;
  media.paused=kind==='paused';media.emit('play');await vi.advanceTimersByTimeAsync(300);
  if(kind==='seek')await player.seek(60);
  if(kind==='jump')media.currentTime=60;
  await vi.advanceTimersByTimeAsync(2000);
  expect(player.snapshot.error?.message).toContain('did not produce a decoded video frame');
  expect(player.snapshot.diagnostics?.presentationEvidence).toBeUndefined();
 } finally {await player.dispose();vi.useRealTimers();}
});

describe('HTML HLS delivery', () => {
  it('bounds native HLS startup without metadata and retries the same URL only once on Apple Safari', async () => {
    vi.useFakeTimers();
    useAppleSafari();
    const media=new Media();media.nativeHls=true;
    const player=new VizioHtml5Adapter(media);
    try {
      const opening=player.open({url:url(),kind:'vod',paused:true,startAtSeconds:3});
      await vi.advanceTimersByTimeAsync(7999);
      expect(hls.instances).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(hls.instances).toHaveLength(1);
      expect(hls.instances[0].loadSource).toHaveBeenCalledWith(url());
      media.emit('loadedmetadata');await opening;
      expect(player.snapshot.state).toBe('paused');
      expect(media.currentTime).toBe(3);
      await vi.advanceTimersByTimeAsync(8000);
      expect(hls.instances).toHaveLength(1);
    } finally {await player.dispose();vi.useRealTimers();}
  });
  it('retries the same HLS URL when native video exposes no requested subtitle rendition on Apple Safari', async () => {
    vi.useFakeTimers();
    useAppleSafari();
    const media=new Media();media.nativeHls=true;media.currentTime=0;
    const player=new VizioHtml5Adapter(media);
    try {
      const opening=player.open({url:url(),kind:'vod',paused:true,preferredSubtitleLanguage:'en'});
      media.emit('loadedmetadata');await opening;
      media.currentTime=2;
      await vi.advanceTimersByTimeAsync(750);
      expect(hls.instances).toHaveLength(1);
      expect(hls.instances[0].loadSource).toHaveBeenCalledWith(url());
      media.emit('loadedmetadata');
      expect(player.snapshot.time.positionSeconds).toBe(2);
      expect(player.snapshot.state).toBe('paused');
      await player.stop();
      await vi.advanceTimersByTimeAsync(1000);
      expect(hls.instances).toHaveLength(1);
    } finally { await player.dispose();vi.useRealTimers(); }
  });
  it('prefers hls.js over bogus native HLS hints on Vizio/Chromium Smart TVs and uses low-memory buffers', async () => {
    setBrowser(
      'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/85.0.4183.121 Safari/537.36 VIZIO/1.0 SmartCast',
      'Google Inc.',
    );
    const media = new Media(); media.nativeHls = true;
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await opening;
    expect(media.src).toBe('');
    expect(hls.instances).toHaveLength(1);
    expect(hls.instances[0].loadSource).toHaveBeenCalledWith(url());
    expect(hls.instances[0].config).toMatchObject({
      enableWorker: true,
      lowLatencyMode: false,
      startFragPrefetch: true,
      maxBufferLength: 20,
      maxMaxBufferLength: 30,
      backBufferLength: 15,
      maxBufferSize: 60 * 1000 * 1000,
      maxBufferHole: 0.5,
      capLevelToPlayerSize: true,
      manifestLoadingTimeOut: 12000,
      manifestLoadingRetryDelay: 500,
      levelLoadingTimeOut: 12000,
      levelLoadingRetryDelay: 500,
      fragLoadingTimeOut: 20000,
      fragLoadingRetryDelay: 500,
    });
    await player.dispose();
  });
  it('keeps the desktop hls.js buffer budget on non-Smart-TV browsers', async () => {
    setBrowser('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36', 'Google Inc.');
    const media = new Media();
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await opening;
    expect(hls.instances[0].config).toMatchObject({
      maxBufferLength: 45,
      maxMaxBufferLength: 75,
      backBufferLength: 30,
    });
    await player.dispose();
  });
  it('prefers native HLS on genuine Apple Safari when MSE is available', async () => {
    useAppleSafari();
    const media = new Media(); media.nativeHls = true;
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await opening;
    expect(media.src).toBe(url()); expect(hls.instances).toHaveLength(0);
    await player.dispose();
  });
  it('falls back to native HLS when Hls.isSupported() is false', async () => {
    hls.supported = false;
    const media = new Media(); media.nativeHls = true;
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await opening;
    expect(media.src).toBe(url()); expect(hls.instances).toHaveLength(0);
    await player.dispose();
  });
  it('attaches progressive and gateway range-proxied MP4 files directly to <video> without hls.js', async () => {
    const media = new Media(); media.nativeHls = true;
    const player = new VizioHtml5Adapter(media);
    const mp4Url = `${window.location.origin}/media/session/cap/stream.mp4`;
    const opening = player.open({ url: mp4Url, kind: 'vod', deliveryFormat: 'mp4', paused: true });
    media.emit('loadedmetadata'); await opening;
    expect(media.src).toBe(mp4Url);
    expect(hls.instances).toHaveLength(0);
    expect(player.snapshot.diagnostics?.transport).toBe('file');
    await player.dispose();
  });
  it('uses hls.js when native HLS is unavailable and destroys it on replacement/stop', async () => {
    const media = new Media(); const player = new VizioHtml5Adapter(media);
    const first = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await first;
    expect(hls.instances[0].loadSource).toHaveBeenCalledWith(url());
    const second = player.open({ url: url(), kind: 'vod', paused: true });
    expect(hls.instances[0].destroy).toHaveBeenCalledOnce();
    media.emit('loadedmetadata'); await second;
    await player.stop(); expect(hls.instances[1].destroy).toHaveBeenCalledOnce();
  });
  it('keeps the server title duration while a managed HLS window grows', async () => {
    const media = new Media();
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true, timelineOffsetSeconds: 1800, timelineDurationSeconds: 5400, adoptEngineDuration: false });
    media.duration = 32;
    media.emit('loadedmetadata'); await opening;
    expect(player.snapshot.time).toEqual({ positionSeconds: 1800, durationSeconds: 5400 });
    media.duration = 96; media.emit('timeupdate');
    expect(player.snapshot.time.durationSeconds).toBe(5400);
    await player.dispose();
  });
  it('lets an original file raise, but never shrink, the server duration', async () => {
    const media = new Media();
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: `${window.location.origin}/media/session/cap/source.mp4`, kind: 'vod', paused: true, timelineDurationSeconds: 5400, adoptEngineDuration: true });
    media.duration = 5402; media.emit('loadedmetadata'); await opening;
    expect(player.snapshot.time.durationSeconds).toBe(5402);
    media.duration = 64; media.emit('timeupdate');
    expect(player.snapshot.time.durationSeconds).toBe(5402);
    await player.dispose();
  });
  it('rejects unsupported HLS without loading a URL', async () => {
    hls.supported = false;
    const media = new Media(); const player = new VizioHtml5Adapter(media);
    await expect(player.open({ url: url(), kind: 'vod' })).rejects.toMatchObject({ code: 'unsupported-format' });
    expect(media.load).not.toHaveBeenCalled();
  });
  it('accepts a selected external gateway but rejects other-origin and other-session resources', async () => {
    const media = new Media(); const player = new VizioHtml5Adapter(media);
    const delivery = 'https://gateway.example/base/media/session/cap/index.m3u8';
    const opening = player.open({ url: delivery, kind: 'vod', paused: true });
    const setup = hls.instances[0].config.fetchSetup;
    const request = setup({ url: 'https://gateway.example/base/media/session/cap/seg.ts' }, { headers: { Authorization: 'secret' } });
    expect(request.credentials).toBe('omit');
    expect(request.redirect).toBe('error');
    expect(request.headers.get('authorization')).toBeNull();
    expect(() => setup({ url: 'https://upstream.invalid/seg.ts' })).toThrow();
    expect(() => setup({ url: 'https://gateway.example/base/media/other/cap/seg.ts' })).toThrow();
    media.emit('loadedmetadata'); await opening; await player.dispose();
  });
  it('surfaces an explicit HLS media refusal immediately after playback starts', async () => {
    const media = new Media(), player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'live', paused: true });
    media.emit('loadedmetadata'); await opening;
    hls.instances[0].listeners.error('error', { fatal: false, type: 'network', response: { code: 406 } });
    expect(player.snapshot).toMatchObject({ state: 'error', error: { code: 'unsupported-format', reason: 'container' } });
    expect(hls.instances[0].destroy).toHaveBeenCalledOnce();
    await player.dispose();
  });
  it('surfaces fatal HLS errors and releases resources without unbounded recovery', async () => {
    const player = new VizioHtml5Adapter(new Media());
    const opening = player.open({ url: url(), kind: 'vod' });
    const rejection = expect(opening).rejects.toMatchObject({ code: 'connection-failed' });
    hls.instances[0].listeners.error('error', { fatal: true, type: 'network' });
    await rejection;
    expect(player.snapshot.state).toBe('error');
    expect(hls.instances[0].destroy).toHaveBeenCalledOnce();
  });
  it('escalates repeated non-fatal network errors after playback instead of stalling silently', async () => {
    const media = new Media(); const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await opening;
    const instance = hls.instances[0];
    // Transient non-fatal errors keep playing: no error state, nothing destroyed.
    instance.listeners.error('error', { fatal: false, type: 'network' });
    expect(player.snapshot.state).not.toBe('error');
    expect(instance.destroy).not.toHaveBeenCalled();
    // Three consecutive network failures with no intervening success escalate
    // to a classified, visible failure (recovery may replace the session).
    instance.listeners.error('error', { fatal: false, type: 'network' });
    instance.listeners.error('error', { fatal: false, type: 'network' });
    expect(player.snapshot).toMatchObject({ state: 'error', error: { code: 'connection-failed', reason: 'network' } });
    expect(instance.destroy).toHaveBeenCalledOnce();
    await player.dispose();
  });
  it('resets the consecutive-failure count after a successful segment load', async () => {
    const media = new Media(); const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await opening;
    const instance = hls.instances[0];
    instance.listeners.error('error', { fatal: false, type: 'network' });
    instance.listeners.error('error', { fatal: false, type: 'network' });
    // A successful manifest load resets the consecutive network failure count.
    instance.listeners.levelUpdated('levelUpdated', { fatal: false, type: 'network' });
    instance.listeners.error('error', { fatal: false, type: 'network' });
    expect(player.snapshot.state).not.toBe('error');
    await player.dispose();
  });
  it('retries a native HLS demux failure locally on the same session after metadata, preserving paused position', async () => {
    useAppleSafari();
    const media = new Media(); media.nativeHls = true;
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', startAtSeconds: 37, paused: true, timelineOffsetSeconds: 100 });
    media.emit('loadedmetadata'); await opening;
    const sessionId = player.snapshot.sessionId;
    media.error = { code: 4, message: 'PipelineStatus::DEMUXER_ERROR_COULD_NOT_PARSE' };
    media.emit('error');
    expect(hls.instances).toHaveLength(1);
    expect(hls.instances[0].loadSource).toHaveBeenCalledWith(url());
    expect(player.snapshot).toMatchObject({ sessionId, state: 'buffering', error: null });
    media.emit('loadedmetadata');
    expect(media.currentTime).toBe(37);
    expect(media.play).not.toHaveBeenCalled();
    expect(player.snapshot).toMatchObject({ sessionId, state: 'paused', time: { positionSeconds: 137 } });
    hls.instances[0].listeners.error('error', { fatal: true, type: 'media' });
    expect(player.snapshot).toMatchObject({ state: 'error', error: { code: 'unsupported-format' } });
    media.emit('pause');
    expect(player.snapshot.state).toBe('error');
    expect(hls.instances).toHaveLength(1);
    await player.dispose();
  });
  it('cancels pending native-to-MSE recovery when stopped', async () => {
    useAppleSafari();
    const media = new Media(); media.nativeHls = true;
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod' });
    media.error = { code: 3 };
    media.emit('error');
    expect(hls.instances).toHaveLength(1);
    await player.stop();
    await opening;
    media.emit('loadedmetadata');
    expect(media.play).not.toHaveBeenCalled();
    expect(player.snapshot.state).toBe('stopped');
    expect(hls.instances[0].destroy).toHaveBeenCalledOnce();
    await player.dispose();
  });

});

it('retries a silent native HLS stall despite metadata dimensions, then fails once if MSE also has no frames', async () => {
  vi.useFakeTimers();
  useAppleSafari();
  try {
    const media = new Media(); media.nativeHls = true;
    Object.defineProperty(media, 'videoWidth', { configurable: true, value: 1920 });
    Object.defineProperty(media, 'getVideoPlaybackQuality', { value: () => ({ totalVideoFrames: 0 }) });
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod' }); media.emit('loadedmetadata'); await opening;
    await vi.advanceTimersByTimeAsync(8000);
    expect(hls.instances).toHaveLength(1);
    expect(player.snapshot.state).not.toBe('error');
    media.emit('loadedmetadata');
    await vi.advanceTimersByTimeAsync(8000);
    expect(player.snapshot).toMatchObject({ state: 'error', error: { code: 'unsupported-format' } });
    expect(hls.instances).toHaveLength(1);
    await player.stop(); await vi.advanceTimersByTimeAsync(8000); expect(player.snapshot.state).toBe('stopped'); await player.dispose();
  } finally { vi.useRealTimers(); }
});
it('does not judge paused native HLS metadata as a failed decoder before play is requested', async () => {
  vi.useFakeTimers();
  useAppleSafari();
  try {
    const media = new Media(); media.nativeHls = true;
    Object.defineProperty(media, 'videoWidth', { value: 0 });
    Object.defineProperty(media, 'getVideoPlaybackQuality', { value: () => ({ totalVideoFrames: 0 }) });
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', paused: true });
    media.emit('loadedmetadata'); await opening;
    await vi.advanceTimersByTimeAsync(8000);
    expect(player.snapshot.state).toBe('paused');
    expect(hls.instances).toHaveLength(0);
    await player.play();
    await vi.advanceTimersByTimeAsync(8000);
    expect(hls.instances).toHaveLength(1);
    await player.dispose();
  } finally { vi.useRealTimers(); }
});
it('preserves a decoder failure when pending play rejects after first-frame cleanup', async () => {
  vi.useFakeTimers();
  try {
    const media = new Media();
    Object.defineProperty(media, 'videoWidth', { value: 0 });
    let rejectPlay!: (error: Error) => void;
    media.play = vi.fn(() => new Promise<void>((_, reject) => { rejectPlay = reject; }));
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod' });
    const rejected = expect(opening).rejects.toMatchObject({ code: 'unsupported-format' });
    media.emit('loadedmetadata');
    await vi.advanceTimersByTimeAsync(8000);
    rejectPlay(new DOMException('Playback interrupted by decoder cleanup.', 'AbortError'));
    await rejected;
    expect(player.snapshot.error?.code).toBe('unsupported-format');
    await player.dispose();
  } finally { vi.useRealTimers(); }
});

it('does not reject a decoded first frame or an explicitly audio-only source', async () => {
  vi.useFakeTimers();
  try {
    for (const expectedVideo of [true, false]) {
      const media = new Media(); media.nativeHls = true;
      Object.defineProperty(media, 'videoWidth', { configurable: true, value: 0 });
      const player = new VizioHtml5Adapter(media);
      const opening = player.open({ url: url(), kind: 'vod', expectedVideo, paused: true }); media.emit('loadedmetadata'); await opening;
      if (expectedVideo) { Object.defineProperty(media, 'videoWidth', { configurable: true, value: 1920 }); media.emit('timeupdate'); }
      await vi.advanceTimersByTimeAsync(8000); expect(player.snapshot.state).toBe('paused'); await player.dispose();
    }
  } finally { vi.useRealTimers(); }
});

it('publishes measured decoded frames separately from metadata readiness', async () => {
  const media = new Media(); media.nativeHls = true;
  let frames = 0;
  Object.defineProperty(media, 'videoWidth', { value: 1920 });
  Object.defineProperty(media, 'getVideoPlaybackQuality', { value: () => ({ totalVideoFrames: frames }) });
  const player = new VizioHtml5Adapter(media);
  const opening = player.open({ url: url(), kind: 'vod' });
  media.emit('loadedmetadata'); await opening;
  expect(player.snapshot.diagnostics?.videoFrames).toBe(0);
  frames = 3; media.emit('timeupdate');
  expect(player.snapshot.diagnostics?.videoFrames).toBe(3);
  await player.dispose();
});
it('keeps the caller startup deadline through metadata and first-frame waiting', async () => {
  vi.useFakeTimers();
  useAppleSafari();
  try {
    const media = new Media(); media.nativeHls = true;
    Object.defineProperty(media, 'videoWidth', { value: 1920 });
    Object.defineProperty(media, 'getVideoPlaybackQuality', { value: () => ({ totalVideoFrames: 0 }) });
    const player = new VizioHtml5Adapter(media);
    const opening = player.open({ url: url(), kind: 'vod', startupBudgetMs: 10_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    media.emit('loadedmetadata'); await opening;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(player.snapshot.state).not.toBe('error');
    await vi.advanceTimersByTimeAsync(1);
    expect(player.snapshot).toMatchObject({ state: 'error' });
    expect(hls.instances).toHaveLength(0);
    await player.dispose();
  } finally { vi.useRealTimers(); }
});


it('retires native frame callbacks before the same-session HLS-to-MSE handoff', async () => {
  vi.useFakeTimers();useAppleSafari();const media=new Media();media.nativeHls=true;
  Object.defineProperties(media,{videoWidth:{value:1920},getVideoPlaybackQuality:{value:()=>({totalVideoFrames:1})}});
  const callbacks:Array<(now:number,metadata:{mediaTime:number;presentedFrames:number})=>void>=[];
  const request=vi.fn((callback:(typeof callbacks)[number])=>{callbacks.push(callback);return callbacks.length;});
  const cancel=vi.fn();Object.assign(media,{requestVideoFrameCallback:request,cancelVideoFrameCallback:cancel});
  const player=new VizioHtml5Adapter(media,{unreliableFrameReporting:true});
  try {
    const opening=player.open({url:url(),kind:'vod',preferredSubtitleLanguage:'en'});media.emit('loadedmetadata');await opening;
    media.paused=false;media.emit('playing');callbacks[0](0,{mediaTime:.5,presentedFrames:3});media.emit('timeupdate');
    expect(player.snapshot.diagnostics?.presentedFrames).toBe(3);
    let finishPlay!:()=>void;media.play.mockImplementationOnce(()=>new Promise<void>(resolve=>{finishPlay=resolve;}));
    const pendingPlay=player.play();
    const retired=callbacks[1];await vi.advanceTimersByTimeAsync(750);
    expect(hls.instances).toHaveLength(1);expect(cancel).toHaveBeenCalled();
    finishPlay();await pendingPlay;expect(player.snapshot.state).toBe('buffering');
    media.emit('loadedmetadata');retired(0,{mediaTime:99,presentedFrames:999});media.emit('timeupdate');
    expect(player.snapshot.diagnostics?.presentedFrames).toBeUndefined();
    expect(player.snapshot.diagnostics?.presentationEvidence).toBeUndefined();
    media.emit('playing');callbacks[2](0,{mediaTime:1,presentedFrames:1});media.emit('timeupdate');
    expect(player.snapshot.diagnostics?.presentedFrames).toBe(1);
  } finally {await player.dispose();vi.useRealTimers();}
});

it('does not tear down active HLS video playback on non-fatal subtitle fragment errors', async () => {
  const media = new Media();
  Object.defineProperty(media, 'videoWidth', { value: 1920 });
  Object.defineProperty(media, 'getVideoPlaybackQuality', { value: () => ({ totalVideoFrames: 5 }) });
  const player = new VizioHtml5Adapter(media);
  try {
    const opening = player.open({ url: url(), kind: 'vod' });
    media.emit('loadedmetadata');
    await opening;
    media.paused = false;
    media.emit('playing');
    const instance = hls.instances[0];
    for (let i = 0; i < 4; i++) {
      instance.listeners.error('error', { fatal: false, type: 'network', frag: { type: 'subtitle' }, response: { code: 502 } });
    }
    expect(player.snapshot.state).toBe('playing');
    expect(player.snapshot.error).toBeNull();
  } finally {
    await player.dispose();
  }
});
