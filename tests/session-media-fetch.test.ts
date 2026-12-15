import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isGatewayMediaDelivery,
  sessionMediaFetch,
  sessionMediaRequest,
} from '../src/session-media-fetch';
import { BrowserCaptions } from '../src/captions';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('session media request fencing', () => {
  it('preserves the subtitle position header while dropping credentials and page headers', () => {
    const request = sessionMediaRequest(
      'https://api.example/media/playlist.m3u8',
      'https://api.example/media/subtitle-0.vtt',
      {
        headers: {
          'x-viptv-subtitle-position': '65',
          accept: 'text/vtt',
          authorization: 'Bearer secret',
          cookie: 'session=secret',
          referer: 'https://page.example/',
        },
      },
    );
    expect(request.headers.get('x-viptv-subtitle-position')).toBe('65');
    expect(request.headers.get('accept')).toBe('text/vtt');
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('referer')).toBeNull();
  });

  it('classifies gateway media deliveries and direct third-party media', () => {
    expect(isGatewayMediaDelivery(new URL('https://api.example/media/x.m3u8'))).toBe(true);
    expect(isGatewayMediaDelivery(new URL('https://api.example/playback/media/viewer/cap/x.m3u8'))).toBe(true);
    expect(isGatewayMediaDelivery(new URL('https://cdn.example/x.m3u8'))).toBe(false);
  });

  it('errors on gateway redirects but follows standard direct-media redirects', () => {
    expect(sessionMediaRequest('https://api.example/media/x.m3u8', 'https://api.example/media/seg.ts').redirect)
      .toBe('error');
    expect(sessionMediaRequest('https://gateway.example/playback/media/cap/x.m3u8', 'https://gateway.example/playback/media/cap/seg.ts').redirect)
      .toBe('error');
    expect(sessionMediaRequest('https://cdn.example/x.m3u8', 'https://cdn.example/seg.ts').redirect)
      .toBe('follow');
    expect(sessionMediaRequest('https://cdn.example/movie.mp4', 'https://cdn.example/movie.mp4').redirect)
      .toBe('follow');
  });

  it('passes the preserved header and direct redirect policy to fetch', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    const mediaFetch = sessionMediaFetch('https://cdn.example/movie.m3u8');
    await mediaFetch('https://cdn.example/subtitle-0.vtt', {
      headers: { 'x-viptv-subtitle-position': '120' },
    });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://cdn.example/subtitle-0.vtt');
    expect(new Headers(init.headers).get('x-viptv-subtitle-position')).toBe('120');
    expect(init.redirect).toBe('follow');
  });

  it('keeps gateway fetch redirects strict and follows direct redirects', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    const gateway = sessionMediaFetch('https://api.example/media/playlist.m3u8');
    await gateway('https://api.example/media/seg.ts');
    expect((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('error');
    const direct = sessionMediaFetch('https://cdn.example/movie.mp4');
    await direct('https://cdn.example/movie.mp4');
    expect((fetcher.mock.calls[1] as unknown as [string, RequestInit])[1].redirect).toBe('follow');
  });

  it('sends the subtitle position through BrowserCaptions block loads', async () => {
    class CapturingRequest {
      readonly url: string;
      readonly method: string;
      readonly headers: Headers;
      readonly signal: AbortSignal | undefined;
      readonly credentials: RequestCredentials;
      readonly redirect: RequestRedirect;
      readonly referrerPolicy: ReferrerPolicy;
      readonly mode: RequestMode;
      constructor(url: string, init: RequestInit = {}) {
        this.url = url;
        this.method = init.method ?? 'GET';
        this.headers = new Headers(init.headers);
        this.signal = init.signal ?? undefined;
        this.credentials = init.credentials ?? 'same-origin';
        this.redirect = init.redirect ?? 'follow';
        this.referrerPolicy = init.referrerPolicy ?? '';
        this.mode = init.mode ?? 'cors';
      }
    }
    vi.stubGlobal('Request', CapturingRequest);
    const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('tracks.json'))
        return new Response(JSON.stringify({
          subtitles: [{ input_index: 0, title: 'English', language: 'en', supported: true }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('WEBVTT\n\n', { status: 200, headers: { 'content-type': 'text/vtt' } });
    });
    vi.stubGlobal('fetch', fetcher);
    const captions = new BrowserCaptions('https://cdn.example/movie.m3u8', () => {});
    await captions.discover();
    await captions.select('subtitle:0', 125);
    const subtitleCall = fetcher.mock.calls.find(([input]) => String(input).endsWith('subtitle-0.vtt'));
    expect(subtitleCall).toBeDefined();
    const init = subtitleCall![1] as RequestInit;
    expect(new Headers(init.headers).get('x-viptv-subtitle-position')).toBe('125');
    expect(init.redirect).toBe('follow');
    captions.dispose();
  });
});
