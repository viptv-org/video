import { Html5FallbackAdapter } from './html5-fallback';
import { TizenAvplayAdapter, type AvplayManager } from './tizen-avplay';
import { TauriNativeAdapter, resolveTauriVideoInvoker, type NativeVideoEngine } from './tauri-native';
import type { HtmlMediaLike } from './vizio-html5';
import { VizioHtml5Adapter } from './vizio-html5';
import type { Player, PlayerPlatform } from './types';
import { browserPlaybackPolicy } from './browser-policy';

export * from './types';
export * from './session';
export * from './tizen-avplay';
export * from './vizio-html5';
export * from './html5-fallback';
export * from './tauri-native';
export * from './platform-profiles';
export { parseWebVtt, type CaptionCue } from './captions';

export interface CreatePlayerOptions {
  readonly platform: PlayerPlatform;
  readonly video?: HtmlMediaLike;
  readonly canvas?: HTMLCanvasElement;
  readonly avplay?: AvplayManager;
  /** The native engine the desktop host requests; 'auto' follows the plugin's preference order. */
  readonly engine?: NativeVideoEngine;
}

/** One factory keeps the React UI independent of the TV's playback engine. */
export function createPlayer(options: CreatePlayerOptions): Player {
  switch (options.platform) {
    case 'tizen':
      return new TizenAvplayAdapter(options.avplay);
    case 'vizio':
      return browserPlaybackPolicy().localRemux
        ? new Html5FallbackAdapter(requireVideo(options.video), undefined, 'vizio')
        : new VizioHtml5Adapter(requireVideo(options.video));
    case 'html5':
      return new Html5FallbackAdapter(requireVideo(options.video), options.canvas);
    case 'tauri': {
      const anchor = requireVideo(options.video);
      if (!(anchor instanceof HTMLVideoElement)) {
        throw new Error('A video element is required for native Tauri playback.');
      }
      // The default invoker rejects outside the Tauri runtime, so a browser
      // that somehow requests this platform fails honestly at construction.
      return new TauriNativeAdapter(anchor, resolveTauriVideoInvoker(), { engine: options.engine });
    }
  }
}

function requireVideo(video: HtmlMediaLike | undefined): HtmlMediaLike {
  if (!video) throw new Error('A video element is required for HTML playback.');
  return video;
}

export * from './browser-capabilities';
export * from './browser-policy';

export {
  SubtitleSyncView, type SubtitleSyncRecord, type SubtitleSyncCorrection, type SubtitleSyncTiming,
  type SubtitleSyncSnapshot, type SubtitleSyncObservationState, type SubtitleWindow,
} from './subtitle-sync';
