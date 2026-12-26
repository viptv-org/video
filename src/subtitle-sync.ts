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
const MAX_CUES = 4096;
const MAX_ACTIVE = 32;
const MAX_VISITS = 128;
const MAX_SWAP_WAIT_SECONDS = 5;
const validIdentity = (value: string) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u0020\u007f]/.test(value);

export class SubtitleSyncView {
  private readonly cues: readonly CaptionCue[];
  private readonly prefixEnd: readonly number[];
  private record?: SubtitleSyncRecord;
  private seenRevision = 0;
  private identity?: { media: string; audio: string };
  private manualSeconds = 0;
  private frozen = false;
  private disposed = false;
  private pending?: SubtitleSyncRecord;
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
    if (record.manual) { this.frozen = true; this.pending = undefined; this.pendingAtSeconds = undefined; }
    if (this.frozen || record.state !== 'accepted' || !c) return false;
    if (!this.pending) this.pendingAtSeconds = this.lastTitleSeconds;
    this.pending = { ...record, correction: { ...c } };
    return true;
  }
  manualDelay(seconds: number): void {
    if (!Number.isFinite(seconds) || Math.abs(seconds) > 120) throw new Error('Invalid subtitle delay.');
    this.manualSeconds = seconds; this.frozen = true; this.pending = undefined; this.pendingAtSeconds = undefined;
  }
  resume(): void { this.frozen = false; }
  snapshot(): SubtitleSyncSnapshot {
    const timing = (record?: SubtitleSyncRecord): SubtitleSyncTiming => Object.freeze({
      revision: record?.revision ?? null,
      correction: record?.correction ? Object.freeze({ ...record.correction }) : null,
      manualSeconds: this.manualSeconds,
    });
    return Object.freeze({ active: timing(this.record), pending: this.pending ? timing(this.pending) : null, effectiveDelaySeconds: this.effectiveDelaySeconds, automaticPaused: this.frozen });
  }
  at(playerSeconds: number, originSeconds: number): SubtitleWindow {
    const titleSeconds = playerSeconds + originSeconds;
    if (this.disposed || !Number.isFinite(playerSeconds) || !Number.isFinite(originSeconds) || !Number.isFinite(titleSeconds)) return { texts: [], deferred: true };
    let result = this.lookup(this.subtitleTime(titleSeconds));
    if (this.pending) {
      if (this.pendingAtSeconds === undefined || (this.lastTitleSeconds !== undefined && titleSeconds < this.lastTitleSeconds)) this.pendingAtSeconds = titleSeconds;
      if ((!result.deferred && result.texts.length === 0) || titleSeconds - this.pendingAtSeconds >= MAX_SWAP_WAIT_SECONDS) {
        result = this.lookup(this.subtitleTime(titleSeconds, this.pending));
        if (!result.deferred) { this.record = this.pending; this.pending = undefined; this.pendingAtSeconds = undefined; }
      }
    }
    this.lastTitleSeconds = titleSeconds;
    if (!result.deferred) this.effectiveDelaySeconds = titleSeconds - this.subtitleTime(titleSeconds);
    return result;
  }
  private subtitleTime(titleSeconds: number, record = this.record): number {
    const c = record?.correction;
    return c ? c.anchorUs / 1e6 + (titleSeconds - c.anchorUs / 1e6 - c.offsetUs / 1e6 - this.manualSeconds) / c.scale : titleSeconds - this.manualSeconds;
  }
  private lookup(time: number): SubtitleWindow {
    let lo = 0, hi = this.cues.length;
    while (lo < hi) { const middle = (lo + hi) >>> 1; if (this.cues[middle].start <= time) lo = middle + 1; else hi = middle; }
    const texts: string[] = [];
    let visits = 0;
    for (let index = lo - 1; index >= 0 && this.prefixEnd[index] > time; index--) {
      if (++visits > MAX_VISITS) return { texts: [], deferred: true };
      const cue = this.cues[index];
      if (time < cue.end) { texts.push(cue.text); if (texts.length > MAX_ACTIVE) return { texts: [], deferred: true }; }
    }
    return { texts: texts.reverse(), deferred: false };
  }
  dispose(): void { this.disposed = true; this.pending = undefined; this.pendingAtSeconds = undefined; }
}
