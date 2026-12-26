import type { CaptionCue } from './captions';

export interface SubtitleSyncCorrection { readonly anchorUs: number; readonly offsetUs: number; readonly scale: number; }
export interface SubtitleSyncTiming {
  readonly revision: number | null;
  readonly correction: SubtitleSyncCorrection | null;
  readonly manualSeconds: number;
}
export interface SubtitleSyncSnapshot {
  readonly active: SubtitleSyncTiming;
  readonly pending: SubtitleSyncTiming | null;
  readonly effectiveDelaySeconds: number | null;
  readonly automaticPaused: boolean;
  readonly applicationFailed: boolean;
  readonly canUndo: boolean;
}
export interface SubtitleSyncRecord {
  version: 1;
  playback_generation: string;
  media_identity: string;
  audio_identity: string;
  subtitle_hash: string;
  algorithm_version: string;
  revision: number;
  state: 'observing' | 'accepted' | 'ambiguous' | 'unavailable';
  manual: boolean;
  correction: { anchorUs: number; offsetUs: number; scale: number } | null;
  reason?: string | null;
  evidence?: Record<string, unknown> | null;
}
export interface SubtitleWindow { readonly texts: readonly string[]; readonly deferred: boolean; }
interface UndoPoint {
  readonly timing: SubtitleSyncTiming;
  readonly automaticPaused: boolean;
}
type TimingRequest =
  | { readonly kind: 'automatic'; readonly timing: SubtitleSyncTiming }
  | (UndoPoint & { readonly kind: 'gesture' | 'undo'; readonly before: UndoPoint });
const MAX_CUES = 4096;
const MAX_ACTIVE = 32;
const MAX_VISITS = 128;
const MAX_SWAP_WAIT_SECONDS = 5;
const DEFERRED_WINDOW: SubtitleWindow = Object.freeze({ texts: Object.freeze([]), deferred: true });
const ORIGINAL_TIMING: SubtitleSyncTiming = Object.freeze({ revision: null, correction: null, manualSeconds: 0 });
const validIdentity = (value: string) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u0020\u007f]/.test(value);

export class SubtitleSyncView {
  private readonly cues: readonly CaptionCue[];
  private readonly prefixEnd: readonly number[];
  private active = ORIGINAL_TIMING;
  private seenRevision = 0;
  private identity?: { media: string; audio: string };
  private frozen = false;
  private appliedAutomaticPaused = false;
  private heldPoint?: UndoPoint;
  private undoPoint?: UndoPoint;
  private disposed = false;
  private pending?: TimingRequest;
  private rejected?: TimingRequest;
  private pendingAtSeconds?: number;
  private lastTitleSeconds?: number;
  private effectiveDelaySeconds: number | null = null;

  constructor(cues: readonly CaptionCue[], private readonly generation: string, private readonly subtitleHash: string) {
    if (cues.length > MAX_CUES || cues.some(c => !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start || c.text.length > 4096) || cues.some((c, i) => i > 0 && c.start < cues[i - 1].start)) throw new Error('Subtitle window exceeds its supported bounds.');
    this.cues = cues.map(c => ({ ...c }));
    let end = -Infinity;
    this.prefixEnd = this.cues.map(c => end = Math.max(end, c.end));
  }
  accept(record: SubtitleSyncRecord): boolean {
    if (this.disposed || record.version !== 1 || record.playback_generation !== this.generation || record.subtitle_hash !== this.subtitleHash || record.algorithm_version !== 'activity-offset-affine-v1' || !Number.isSafeInteger(record.revision) || record.revision <= this.seenRevision) return false;
    if (!validIdentity(record.media_identity) || !validIdentity(record.audio_identity) || typeof record.manual !== 'boolean' || !['observing', 'accepted', 'ambiguous', 'unavailable'].includes(record.state)) return false;
    if (this.identity && (this.identity.media !== record.media_identity || this.identity.audio !== record.audio_identity)) return false;
    const c = record.correction;
    if (c !== null && (!c || typeof c !== 'object' || !Number.isSafeInteger(c.anchorUs) || !Number.isSafeInteger(c.offsetUs) || Math.abs(c.offsetUs) > 30_000_000 || !Number.isFinite(c.scale) || c.scale < 0.98 || c.scale > 1.02)) return false;
    if (record.state === 'accepted' && c === null) return false;
    this.seenRevision = record.revision;
    this.identity = { media: record.media_identity, audio: record.audio_identity };
    if (record.manual) {
      this.frozen = true;
      this.appliedAutomaticPaused = true;
      if (this.pending?.kind === 'automatic') this.pending = undefined;
      if (this.rejected?.kind === 'automatic') this.rejected = undefined;
    }
    if (this.frozen || record.state !== 'accepted' || !c) return false;
    if (this.pending?.kind !== 'automatic') this.pendingAtSeconds = this.lastTitleSeconds;
    this.pending = { kind: 'automatic', timing: Object.freeze({
      revision: record.revision,
      correction: Object.freeze({ anchorUs: c.anchorUs, offsetUs: c.offsetUs, scale: c.scale }),
      manualSeconds: this.pending?.timing.manualSeconds ?? this.active.manualSeconds,
    }) };
    this.rejected = undefined;
    return true;
  }
  manualDelay(seconds: number): void {
    if (!Number.isFinite(seconds) || Math.abs(seconds) > 120) throw new Error('Invalid subtitle delay.');
    if (this.disposed) return;
    const before = this.heldPoint ?? this.appliedPoint();
    this.frozen = true;
    this.pending = { kind: 'gesture', timing: Object.freeze({ ...this.active, manualSeconds: seconds }), automaticPaused: true, before };
    this.rejected = undefined;
  }
  beginGesture(): void {
    if (!this.disposed) this.heldPoint ??= this.appliedPoint();
  }
  endGesture(): void { this.heldPoint = undefined; }
  undo(): boolean {
    const point = this.undoTarget();
    if (!point) return false;
    this.endGesture();
    this.frozen = point.automaticPaused;
    this.pending = { kind: 'undo', ...point, before: this.appliedPoint() };
    this.rejected = undefined;
    return true;
  }
  private appliedPoint(): UndoPoint {
    return { timing: this.active, automaticPaused: this.appliedAutomaticPaused };
  }
  private undoTarget(): UndoPoint | undefined {
    if (this.disposed || this.pending?.kind === 'undo') return undefined;
    return this.pending?.kind === 'gesture' ? this.pending.before : this.undoPoint;
  }
  resume(): void {
    this.frozen = false;
    this.appliedAutomaticPaused = false;
  }
  retry(): boolean {
    if (this.disposed || !this.rejected) return false;
    if (this.rejected.kind === 'automatic') {
      if (this.frozen || this.rejected.timing.revision !== this.seenRevision) return false;
    } else {
      this.frozen = this.rejected.automaticPaused;
    }
    this.pending = this.rejected;
    this.rejected = undefined;
    this.pendingAtSeconds = this.lastTitleSeconds;
    return true;
  }
  snapshot(): SubtitleSyncSnapshot {
    return Object.freeze({
      active: this.active,
      pending: this.pending?.timing ?? null,
      effectiveDelaySeconds: this.effectiveDelaySeconds,
      automaticPaused: this.frozen,
      applicationFailed: this.rejected !== undefined,
      canUndo: this.undoTarget() !== undefined,
    });
  }
  at(playerSeconds: number, originSeconds: number, present?: (window: SubtitleWindow) => boolean | void): SubtitleWindow {
    const titleSeconds = playerSeconds + originSeconds;
    if (this.disposed || !Number.isFinite(playerSeconds) || !Number.isFinite(originSeconds) || !Number.isFinite(titleSeconds)) return DEFERRED_WINDOW;
    let timing = this.active;
    let subtitleSeconds = this.subtitleTime(titleSeconds, timing);
    let result = this.lookup(subtitleSeconds);
    let candidate: TimingRequest | undefined;
    const pending = this.pending;
    if (pending?.kind === 'automatic') {
      if (this.pendingAtSeconds === undefined || (this.lastTitleSeconds !== undefined && titleSeconds < this.lastTitleSeconds)) this.pendingAtSeconds = titleSeconds;
      if ((!result.deferred && result.texts.length === 0) || titleSeconds - this.pendingAtSeconds >= MAX_SWAP_WAIT_SECONDS) candidate = pending;
    } else {
      candidate = pending;
    }
    if (candidate) {
      timing = candidate.timing;
      subtitleSeconds = this.subtitleTime(titleSeconds, timing);
      result = this.lookup(subtitleSeconds);
    }
    this.lastTitleSeconds = titleSeconds;
    const correction = timing.correction;
    const alignment = (correction ? correction.offsetUs / 1e6 + (correction.scale - 1) * (subtitleSeconds - correction.anchorUs / 1e6) : 0) + timing.manualSeconds;
    if (result.deferred || !Number.isFinite(alignment)) return DEFERRED_WINDOW;
    let presented = false;
    try {
      const acknowledgement = present?.(result);
      presented = acknowledgement === true || acknowledgement === undefined;
    } catch {}
    if (this.disposed || pending !== this.pending) return DEFERRED_WINDOW;
    if (candidate) {
      this.pending = undefined;
      this.pendingAtSeconds = undefined;
      if (presented) {
        this.active = timing;
        if (candidate.kind !== 'automatic') {
          this.appliedAutomaticPaused = this.frozen;
          this.undoPoint = candidate.kind === 'gesture' ? candidate.before : undefined;
        }
      } else {
        this.rejected = candidate;
        this.frozen = this.appliedAutomaticPaused;
      }
    }
    if (!presented) return DEFERRED_WINDOW;
    this.effectiveDelaySeconds = alignment === 0 ? 0 : alignment;
    return result;
  }
  private subtitleTime(titleSeconds: number, timing: SubtitleSyncTiming): number {
    const c = timing.correction;
    return c ? c.anchorUs / 1e6 + (titleSeconds - c.anchorUs / 1e6 - c.offsetUs / 1e6 - timing.manualSeconds) / c.scale : titleSeconds - timing.manualSeconds;
  }
  private lookup(time: number): SubtitleWindow {
    let lo = 0, hi = this.cues.length;
    while (lo < hi) { const middle = (lo + hi) >>> 1; if (this.cues[middle].start <= time) lo = middle + 1; else hi = middle; }
    const texts: string[] = [];
    let visits = 0;
    for (let index = lo - 1; index >= 0 && this.prefixEnd[index] > time; index--) {
      if (++visits > MAX_VISITS) return DEFERRED_WINDOW;
      const cue = this.cues[index];
      if (time < cue.end) { texts.push(cue.text); if (texts.length > MAX_ACTIVE) return DEFERRED_WINDOW; }
    }
    return { texts: texts.reverse(), deferred: false };
  }
  dispose(): void {
    this.disposed = true;
    this.pending = undefined;
    this.rejected = undefined;
    this.pendingAtSeconds = undefined;
    this.heldPoint = undefined;
    this.undoPoint = undefined;
  }
}
