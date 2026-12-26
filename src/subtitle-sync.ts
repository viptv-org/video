import type { CaptionCue } from './captions';

export interface SubtitleSyncCorrection { readonly anchorUs: number; readonly offsetUs: number; readonly scale: number; }
export type SubtitleSyncObservationState = 'idle' | SubtitleSyncRecord['state'];
export interface SubtitleSyncTiming {
  readonly playbackGeneration: string | null;
  readonly revision: number | null;
  readonly correction: SubtitleSyncCorrection | null;
  readonly manualSeconds: number;
}
export interface SubtitleSyncSnapshot {
  readonly active: SubtitleSyncTiming;
  readonly pending: SubtitleSyncTiming | null;
  readonly effectiveDelaySeconds: number | null;
  readonly rendererAcknowledged: boolean;
  readonly automaticPaused: boolean;
  readonly applicationFailed: boolean;
  readonly canUndo: boolean;
  readonly observationGeneration: number;
  readonly observationState: SubtitleSyncObservationState;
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
  correction: SubtitleSyncCorrection | null;
  reason?: string | null;
  evidence?: Record<string, unknown> | null;
}
export interface SubtitleWindow { readonly texts: readonly string[]; readonly deferred: boolean; }
interface UndoPoint {
  readonly timing: SubtitleSyncTiming;
  readonly automaticPaused: boolean;
}
interface AutomaticRequest { readonly kind: 'automatic'; readonly timing: SubtitleSyncTiming; }
type ActionRequest = UndoPoint & (
  | { readonly kind: 'gesture'; readonly before: UndoPoint }
  | { readonly kind: 'undo' }
);
type TimingRequest = AutomaticRequest | ActionRequest;
const MAX_CUES = 4096;
const MAX_ACTIVE = 32;
const MAX_VISITS = 128;
const MAX_SWAP_WAIT_SECONDS = 5;
const DEFERRED_WINDOW: SubtitleWindow = Object.freeze({ texts: Object.freeze([]), deferred: true });
const ORIGINAL_TIMING: SubtitleSyncTiming = Object.freeze({ playbackGeneration: null, revision: null, correction: null, manualSeconds: 0 });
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
  private observationGeneration = 0;
  private requiresObservationGeneration = false;
  private observationState: SubtitleSyncObservationState = 'idle';
  private canBindObservation = false;
  private pendingAction?: ActionRequest;
  private pendingAutomatic?: AutomaticRequest;
  private rejected?: TimingRequest;
  private pendingAtSeconds?: number;
  private lastTitleSeconds?: number;
  private effectiveDelaySeconds: number | null = null;
  private rendererAcknowledged = false;
  private presenting = false;

  constructor(cues: readonly CaptionCue[], private playbackGeneration: string, private readonly subtitleHash: string) {
    if (cues.length > MAX_CUES || cues.some(c => !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start || c.text.length > 4096) || cues.some((c, i) => i > 0 && c.start < cues[i - 1].start)) throw new Error('Subtitle window exceeds its supported bounds.');
    this.cues = cues.map(c => ({ ...c }));
    let end = -Infinity;
    this.prefixEnd = this.cues.map(c => end = Math.max(end, c.end));
  }
  accept(record: SubtitleSyncRecord, observationGeneration?: number): boolean {
    const matchesObservation = observationGeneration === undefined
      ? !this.requiresObservationGeneration
      : observationGeneration === this.observationGeneration;
    if (this.disposed || !matchesObservation || record?.playback_generation !== this.playbackGeneration || !this.validRecord(record, this.seenRevision)) return false;
    return this.adopt(record);
  }
  bindObservation(record: SubtitleSyncRecord, observationGeneration: number): boolean {
    if (this.disposed || this.frozen || !this.canBindObservation || !this.identity || observationGeneration !== this.observationGeneration) return false;
    if (!record || record.manual || !validIdentity(record.playback_generation)) return false;
    const changed = record.playback_generation !== this.playbackGeneration;
    if (!this.validRecord(record, changed ? 0 : this.seenRevision)) return false;
    this.playbackGeneration = record.playback_generation;
    this.adopt(record);
    return true;
  }
  private validRecord(record: SubtitleSyncRecord, seenRevision: number): boolean {
    if (!record || record.version !== 1 || record.subtitle_hash !== this.subtitleHash || record.algorithm_version !== 'activity-offset-affine-v1' || !Number.isSafeInteger(record.revision) || record.revision <= seenRevision) return false;
    if (!validIdentity(record.media_identity) || !validIdentity(record.audio_identity) || typeof record.manual !== 'boolean' || !['observing', 'accepted', 'ambiguous', 'unavailable'].includes(record.state)) return false;
    if (this.identity && (this.identity.media !== record.media_identity || this.identity.audio !== record.audio_identity)) return false;
    const c = record.correction;
    if (c !== null && (!c || typeof c !== 'object' || !Number.isSafeInteger(c.anchorUs) || !Number.isSafeInteger(c.offsetUs) || Math.abs(c.offsetUs) > 30_000_000 || !Number.isFinite(c.scale) || c.scale < 0.98 || c.scale > 1.02)) return false;
    return record.state !== 'accepted' || c !== null;
  }
  private adopt(record: SubtitleSyncRecord): boolean {
    const c = record.correction;
    this.canBindObservation = false;
    this.seenRevision = record.revision;
    this.identity = { media: record.media_identity, audio: record.audio_identity };
    if (record.manual) {
      this.frozen = true;
      this.appliedAutomaticPaused = true;
      this.clearPendingAutomatic();
      if (this.rejected?.kind === 'automatic') this.rejected = undefined;
    }
    if (this.frozen) return false;
    if (record.state !== 'accepted') {
      this.observationState = record.state;
      this.clearPendingAutomatic();
      if (this.rejected?.kind === 'automatic') this.rejected = undefined;
      return false;
    }
    if (!c) return false;
    if (!this.pendingAutomatic) this.pendingAtSeconds = this.lastTitleSeconds;
    this.pendingAutomatic = { kind: 'automatic', timing: Object.freeze({
      playbackGeneration: record.playback_generation,
      revision: record.revision,
      correction: Object.freeze({ anchorUs: c.anchorUs, offsetUs: c.offsetUs, scale: c.scale }),
      manualSeconds: this.pendingAction?.timing.manualSeconds ?? this.active.manualSeconds,
    }) };
    if (this.rejected?.kind === 'automatic') this.rejected = undefined;
    return true;
  }
  manualDelay(seconds: number): void {
    if (!Number.isFinite(seconds) || Math.abs(seconds) > 120) throw new Error('Invalid subtitle delay.');
    if (this.disposed) return;
    const before = this.heldPoint ?? this.appliedPoint();
    this.frozen = true;
    this.canBindObservation = false;
    this.clearPendingAutomatic();
    this.pendingAction = { kind: 'gesture', timing: Object.freeze({ ...this.active, manualSeconds: seconds }), automaticPaused: true, before };
    this.rejected = undefined;
  }
  beginGesture(): void {
    if (!this.disposed) this.heldPoint ??= this.appliedPoint();
  }
  endGesture(): void { this.heldPoint = undefined; }
  auto(): void { this.reset(true); }
  reset(observeAutomatically: boolean): void {
    if (this.disposed) return;
    this.endGesture();
    this.restartObservation(observeAutomatically);
    this.frozen = !observeAutomatically;
    this.pendingAction = { kind: 'gesture', timing: ORIGINAL_TIMING, automaticPaused: this.frozen, before: this.appliedPoint() };
    this.rejected = undefined;
  }
  undo(): boolean {
    const point = this.undoTarget();
    if (!point) return false;
    this.endGesture();
    this.restartObservation(!point.automaticPaused);
    this.frozen = point.automaticPaused;
    this.pendingAction = { kind: 'undo', ...point };
    this.rejected = undefined;
    return true;
  }
  private appliedPoint(): UndoPoint {
    return { timing: this.active, automaticPaused: this.appliedAutomaticPaused };
  }
  private undoTarget(): UndoPoint | undefined {
    if (this.disposed || this.pendingAction?.kind === 'undo') return undefined;
    return this.pendingAction?.kind === 'gesture' ? this.pendingAction.before : this.undoPoint;
  }
  private clearPendingAutomatic(): void {
    this.pendingAutomatic = undefined;
    this.pendingAtSeconds = undefined;
  }
  private restartObservation(allowBinding = false, requireGeneration = true): void {
    this.observationGeneration++;
    this.requiresObservationGeneration ||= requireGeneration;
    this.observationState = 'idle';
    this.canBindObservation = allowBinding;
    this.clearPendingAutomatic();
  }
  resume(): void {
    if (this.disposed) return;
    this.frozen = false;
    this.appliedAutomaticPaused = false;
  }
  retry(): boolean {
    if (this.disposed || !this.rejected) return false;
    if (this.rejected.kind === 'automatic') {
      if (this.frozen || this.rejected.timing.revision !== this.seenRevision) return false;
      this.pendingAutomatic = this.rejected;
      this.pendingAtSeconds = this.lastTitleSeconds;
    } else {
      this.restartObservation(!this.rejected.automaticPaused);
      this.frozen = this.rejected.automaticPaused;
      this.pendingAction = this.rejected;
    }
    this.rejected = undefined;
    return true;
  }
  snapshot(): SubtitleSyncSnapshot {
    return Object.freeze({
      active: this.active,
      pending: this.pendingAction?.timing ?? this.pendingAutomatic?.timing ?? null,
      effectiveDelaySeconds: this.effectiveDelaySeconds,
      rendererAcknowledged: this.rendererAcknowledged,
      automaticPaused: this.frozen,
      applicationFailed: this.rejected !== undefined,
      canUndo: this.undoTarget() !== undefined,
      observationGeneration: this.observationGeneration,
      observationState: this.observationState,
    });
  }
  at(playerSeconds: number, originSeconds: number, present?: (window: SubtitleWindow) => boolean | void): SubtitleWindow {
    const titleSeconds = playerSeconds + originSeconds;
    if (this.disposed || this.presenting || !Number.isFinite(playerSeconds) || !Number.isFinite(originSeconds) || !Number.isFinite(titleSeconds)) return DEFERRED_WINDOW;
    let timing = this.active;
    let subtitleSeconds = this.subtitleTime(titleSeconds, timing);
    let result = this.lookup(subtitleSeconds);
    const automatic = this.pendingAutomatic;
    let candidate: TimingRequest | undefined = this.pendingAction;
    let deadlineReached = false;
    if (!candidate && automatic) {
      if (this.pendingAtSeconds === undefined || (this.lastTitleSeconds !== undefined && titleSeconds < this.lastTitleSeconds)) this.pendingAtSeconds = titleSeconds;
      deadlineReached = titleSeconds - this.pendingAtSeconds >= MAX_SWAP_WAIT_SECONDS;
      if (deadlineReached || (!result.deferred && result.texts.length === 0)) candidate = automatic;
    }
    if (candidate) {
      const candidateTime = this.subtitleTime(titleSeconds, candidate.timing);
      const candidateWindow = this.lookup(candidateTime);
      if (candidateWindow.deferred || !Number.isFinite(candidateTime)) {
        if (candidate.kind !== 'automatic' || deadlineReached) this.reject(candidate, present !== undefined);
        candidate = undefined;
      } else {
        timing = candidate.timing;
        subtitleSeconds = candidateTime;
        result = candidateWindow;
      }
    }
    this.lastTitleSeconds = titleSeconds;
    const correction = timing.correction;
    const alignment = (correction ? correction.offsetUs / 1e6 + (correction.scale - 1) * (subtitleSeconds - correction.anchorUs / 1e6) : 0) + timing.manualSeconds;
    if (result.deferred || !Number.isFinite(alignment)) return DEFERRED_WINDOW;
    const action = this.pendingAction;
    let presented = false;
    this.presenting = true;
    try {
      const acknowledgement = present?.(result);
      presented = acknowledgement === true || acknowledgement === undefined;
    } catch {
      presented = false;
    } finally {
      this.presenting = false;
    }
    if (this.disposed || action !== this.pendingAction || (candidate?.kind === 'automatic' && automatic !== this.pendingAutomatic)) return DEFERRED_WINDOW;
    if (candidate) {
      if (presented) this.acknowledge(candidate);
      else this.reject(candidate);
    }
    if (!presented) return DEFERRED_WINDOW;
    this.effectiveDelaySeconds = alignment === 0 ? 0 : alignment;
    this.rendererAcknowledged = present !== undefined;
    return result;
  }
  private acknowledge(candidate: TimingRequest): void {
    this.active = candidate.timing;
    if (candidate.kind === 'automatic') {
      this.clearPendingAutomatic();
      this.observationState = 'accepted';
    } else {
      this.pendingAction = undefined;
      this.appliedAutomaticPaused = this.frozen;
      this.undoPoint = candidate.kind === 'gesture' ? candidate.before : undefined;
    }
  }
  private reject(candidate: TimingRequest, requireGeneration = true): void {
    this.rejected = candidate;
    if (candidate.kind === 'automatic') {
      this.clearPendingAutomatic();
    } else {
      this.pendingAction = undefined;
      this.frozen = this.appliedAutomaticPaused;
      this.restartObservation(false, requireGeneration);
    }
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
    if (this.disposed) return;
    this.disposed = true;
    this.pendingAction = undefined;
    this.restartObservation();
    this.rejected = undefined;
    this.heldPoint = undefined;
    this.undoPoint = undefined;
  }
}
