import { describe, expect, it } from 'vitest';
import { SubtitleSyncView, type SubtitleSyncRecord } from '../src/subtitle-sync';
const record = (revision = 1): SubtitleSyncRecord => ({ version: 1, playback_generation: 'generation', media_identity: 'session', audio_identity: 'audio', subtitle_hash: 'hash', algorithm_version: 'activity-offset-affine-v1', revision, state: 'accepted', manual: false, correction: { anchorUs: 600e6, offsetUs: 2e6, scale: 1.001 } });
describe('bounded subtitle correction', () => {
  it('uses canonical cues, affine anchor and the single effective origin through seeks', () => {
    const view = new SubtitleSyncView([{ start: 650, end: 651, text: 'dialogue' }], 'generation', 'hash');
    expect(view.accept(record())).toBe(true);
    view.at(580, 60);
    expect(view.at(592.05, 60).texts).toEqual(['dialogue']);
    expect(view.at(591.9, 60).texts).toEqual([]);
    expect(view.at(592.05, 60).texts).toEqual(['dialogue']);
    expect(view.at(650, 60).texts).toEqual([]);
  });
  it('waits for a cue gap, rejects stale identity and freezes manual changes', () => {
    const view = new SubtitleSyncView([{ start: 650, end: 651, text: 'dialogue' }], 'generation', 'hash');
    view.accept(record());
    expect(view.at(590.5, 60).texts).toEqual(['dialogue']);
    expect(view.accept(record())).toBe(false);
    view.at(589, 60);
    expect(view.accept({ ...record(2), audio_identity: 'dub' })).toBe(false);
    view.manualDelay(1);
    expect(view.accept(record(2))).toBe(false);
    expect(view.at(593.05, 60).texts).toEqual(['dialogue']);
    view.resume(); expect(view.accept(record(3))).toBe(true);
    view.dispose(); expect(view.accept(record(4))).toBe(false);
  });
  it('defers dense/adversarial tracks without scanning or mutating the full track', () => {
    const view = new SubtitleSyncView(Array.from({ length: 4096 }, (_, i) => ({ start: i, end: 5000, text: String(i) })), 'generation', 'hash');
    expect(view.at(4500, 0)).toEqual({ texts: [], deferred: true });
    expect(() => new SubtitleSyncView(Array.from({ length: 4097 }, () => ({ start: 0, end: 1, text: 'x' })), 'g', 'h')).toThrow();
  });
});

const fixed = (revision = 1, seconds = 2): SubtitleSyncRecord => ({ ...record(revision), correction: { anchorUs: 0, offsetUs: seconds * 1e6, scale: 1 } });
const continuous = (overlap = 0) => new SubtitleSyncView(Array.from({ length: 100 }, (_, i) => ({ start: i, end: i + 1 + overlap, text: String(i) })), 'generation', 'hash');

for (const overlap of [0, 0.25]) it(`applies an accepted correction within five content seconds with ${overlap ? 'overlapping' : 'back-to-back'} cues`, () => {
  const view = continuous(overlap);
  view.at(10.1, 0); expect(view.accept(fixed())).toBe(true);
  expect(view.at(15.099, 0).texts).toEqual(overlap ? ['14', '15'] : ['15']);
  expect(view.at(15.1, 0).texts).toEqual(overlap ? ['12', '13'] : ['13']);
});

it('coalescing accepted revisions does not restart the five-second swap bound', () => {
  const view = continuous(); view.at(10.25, 0); view.accept(fixed());
  expect(view.at(12.25, 0).texts).toEqual(['12']);
  expect(view.accept(fixed(2, 3))).toBe(true);
  expect(view.at(15.25, 0).texts).toEqual(['12']);
});

it('pause and origin-only rebasing do not advance content wait, while forward seeks retain valid mapping', () => {
  const view = continuous(); view.at(10, 60); view.accept(fixed());
  for (let tick = 0; tick < 100; tick++) expect(view.at(5, 65).texts).toEqual(['70']);
  expect(view.at(9.999, 65).texts).toEqual(['74']);
  expect(view.at(10, 65).texts).toEqual(['73']);
  expect(view.at(22.5, 65).texts).toEqual(['85']);
  const forward = continuous(); forward.at(10.25, 0); forward.accept(fixed());
  expect(forward.at(30.25, 0).texts).toEqual(['28']);
});

it('a backward seek reanchors an unapplied wait without discarding or multiplying the correction', () => {
  const view = continuous(); view.at(10.25, 0); view.accept(fixed()); view.at(12.25, 0);
  expect(view.at(3.25, 0).texts).toEqual(['3']);
  expect(view.at(8.249, 0).texts).toEqual(['8']);
  expect(view.at(8.25, 0).texts).toEqual(['6']);
  expect(view.at(30.25, 0).texts).toEqual(['28']);
});

it('manual freeze and disposal retire a pending timed swap', () => {
  const view = continuous(); view.at(10.25, 0); view.accept(fixed()); view.manualDelay(1);
  expect(view.at(20.25, 0).texts).toEqual(['19']);
  view.resume(); expect(view.at(30.25, 0).texts).toEqual(['29']);
  view.accept(fixed(2)); view.dispose();
  expect(view.at(40.25, 0)).toEqual({ texts: [], deferred: true });
  expect(view.accept(fixed(3))).toBe(false);
  const remote = continuous(); remote.at(10.25, 0); remote.accept(fixed());
  expect(remote.accept({ ...fixed(2), manual: true })).toBe(false);
  expect(remote.at(20.25, 0).texts).toEqual(['20']);
});

it('malformed accepted records cannot poison identity, revision or an existing pending correction', () => {
  for (const correction of [null, { anchorUs: 0, offsetUs: 31e6, scale: 1 }, { anchorUs: 0.5, offsetUs: 0, scale: 1 }, { anchorUs: 0, offsetUs: 0, scale: NaN }]) {
    const view = continuous();
    expect(view.accept({ ...fixed(99), media_identity: 'poison-media', audio_identity: 'poison-audio', correction })).toBe(false);
    expect(view.accept(fixed())).toBe(true);
  }
  const view = continuous(); view.at(10.25, 0); view.accept(fixed());
  expect(view.accept({ ...fixed(99), audio_identity: '' })).toBe(false);
  expect(view.accept({ ...fixed(99), correction: { anchorUs: 0, offsetUs: 0, scale: Infinity } })).toBe(false);
  expect(view.accept({ ...fixed(99), audio_identity: 'other-dub' })).toBe(false);
  expect(view.accept(fixed(2, 3))).toBe(true);
  expect(view.at(15.25, 0).texts).toEqual(['12']);
});

it('reports a received correction as pending until the cue projection uses it', () => {
  const view = new SubtitleSyncView([{ start: 0, end: 4, text: 'dialogue' }], 'generation', 'hash');
  expect(view.at(0.5, 0).texts).toEqual(['dialogue']);
  expect(view.accept(fixed())).toBe(true);
  const waiting = view.snapshot();
  expect(waiting.active.revision).toBeNull();
  expect(waiting.pending?.revision).toBe(1);
  expect(waiting.effectiveDelaySeconds).toBe(0);
  expect(view.at(1, 0).texts).toEqual(['dialogue']);
  expect(view.snapshot().active.revision).toBeNull();
  expect(view.at(4, 0).texts).toEqual(['dialogue']);
  const applied = view.snapshot();
  expect(applied.active.revision).toBe(1);
  expect(applied.pending).toBeNull();
  expect(applied.effectiveDelaySeconds).toBe(2);
  expect(waiting.active.revision).toBeNull();
  expect(Object.isFrozen(applied)).toBe(true);
  expect(Object.isFrozen(applied.active)).toBe(true);
  expect(Object.isFrozen(applied.active.correction)).toBe(true);
});

it('keeps a correction pending when its projected window exceeds rendering bounds', () => {
  const view = new SubtitleSyncView(Array.from({ length: 33 }, () => ({ start: 1, end: 2, text: 'dense' })), 'generation', 'hash');
  view.at(0, 0);
  view.accept(fixed(1, 2));
  expect(view.at(3.5, 0)).toEqual({ texts: [], deferred: false });
  expect(view.snapshot().active.revision).toBeNull();
  expect(view.snapshot().pending?.revision).toBe(1);
  expect(view.snapshot().effectiveDelaySeconds).toBe(0);
  expect(view.at(4, 0)).toEqual({ texts: [], deferred: false });
  expect(view.snapshot().active.revision).toBe(1);
});

it('retires a dense correction at its deadline and presents the still-valid mapping', () => {
  const cues = Array.from({ length: 33 }, () => ({ start: 1, end: 10, text: 'dense' }));
  const view = new SubtitleSyncView([...cues, { start: 11, end: 12, text: 'valid' }], 'generation', 'hash');
  view.at(0, 0);
  view.accept(fixed(1, 5));
  expect(view.at(11, 0, () => true).texts).toEqual(['valid']);
  expect(view.snapshot()).toMatchObject({
    active: { revision: null },
    pending: null,
    effectiveDelaySeconds: 0,
    applicationFailed: true,
  });
});

it('keeps the last applied mapping when the renderer rejects a projection', () => {
  const view = continuous();
  view.at(10.5, 0);
  view.accept(fixed(1, 2));
  view.at(15.5, 0);
  view.accept(fixed(2, 3));
  let presentedTexts: readonly string[] | undefined;
  let revisionAtPresentation: number | null | undefined;
  expect(view.at(20.5, 0, window => {
    presentedTexts = window.texts;
    revisionAtPresentation = view.snapshot().active.revision;
    return false;
  })).toEqual({ texts: [], deferred: true });
  expect(presentedTexts).toEqual(['17']);
  expect(revisionAtPresentation).toBe(1);
  expect(view.snapshot()).toMatchObject({
    active: { revision: 1 },
    pending: null,
    effectiveDelaySeconds: 2,
    applicationFailed: true,
  });
  expect(view.accept(fixed(2, 3))).toBe(false);
  expect(view.retry()).toBe(true);
  expect(view.at(25.5, 0, () => true).texts).toEqual(['22']);
  expect(view.snapshot()).toMatchObject({ active: { revision: 2 }, applicationFailed: false });
});

it('reports the acknowledged manual delay and affine correction at the last rendered playhead', () => {
  const view = new SubtitleSyncView([{ start: 650, end: 651, text: 'dialogue' }], 'generation', 'hash');
  expect(view.snapshot().effectiveDelaySeconds).toBeNull();
  view.accept(record());
  view.at(580, 60);
  expect(view.at(592.05, 60).texts).toEqual(['dialogue']);
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(2.05, 8);
  view.manualDelay(-0.1);
  expect(view.snapshot()).toMatchObject({
    active: { revision: 1, manualSeconds: 0 },
    pending: { revision: 1, manualSeconds: -0.1 },
    automaticPaused: true,
  });
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(2.05, 8);
  expect(view.at(591.95, 60).texts).toEqual(['dialogue']);
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(1.95, 8);
  view.at(100, 602.0);
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(2, 8);
  expect(view.snapshot()).toMatchObject({ active: { manualSeconds: -0.1 }, pending: null });
});

it('groups a held manual adjustment into one undo and fences its unapplied last tick', () => {
  const view = continuous();
  view.accept(fixed(1, 0.4));
  view.at(10.5, 0);
  view.at(15.5, 0);
  expect(view.snapshot().canUndo).toBe(false);
  view.beginGesture();
  view.manualDelay(-0.1);
  view.at(15.5, 0);
  view.manualDelay(-0.2);
  view.manualDelay(-0.3);
  view.endGesture();
  expect(view.snapshot().pending?.manualSeconds).toBe(-0.3);
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(0.3, 8);
  expect(view.undo()).toBe(true);
  expect(view.snapshot().canUndo).toBe(false);
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(0.3, 8);
  expect(view.undo()).toBe(false);
  view.at(15.5, 0);
  expect(view.snapshot()).toMatchObject({
    active: { revision: 1, manualSeconds: 0 },
    automaticPaused: false,
    canUndo: false,
    pending: null,
  });
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(0.4, 8);
});

it('resets and undoes only through projection and fences obsolete observation generations', () => {
  const view = continuous();
  const first = view.snapshot().observationGeneration;
  view.at(10.5, 0);
  view.accept(fixed(1, 0.4), first);
  view.at(15.5, 0);
  view.manualDelay(-0.1);
  view.at(15.5, 0);
  view.reset(false);
  const resetGeneration = view.snapshot().observationGeneration;
  expect(resetGeneration).not.toBe(first);
  expect(view.accept(fixed(99), first)).toBe(false);
  expect(view.snapshot()).toMatchObject({
    active: { revision: 1, manualSeconds: -0.1 },
    pending: { revision: null, manualSeconds: 0 },
    automaticPaused: true,
  });
  view.at(15.5, 0);
  expect(view.snapshot().effectiveDelaySeconds).toBe(0);
  expect(view.undo()).toBe(true);
  expect(view.snapshot().observationGeneration).not.toBe(resetGeneration);
  view.at(15.5, 0);
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(0.3, 8);
  expect(view.snapshot().automaticPaused).toBe(true);
  view.auto();
  const autoGeneration = view.snapshot().observationGeneration;
  expect(view.accept(fixed(2, 0.5), autoGeneration)).toBe(true);
  expect(view.accept(fixed(3), resetGeneration)).toBe(false);
  expect(view.snapshot().automaticPaused).toBe(false);
  view.at(15.5, 0);
  expect(view.snapshot()).toMatchObject({ active: { revision: null }, pending: { revision: 2 }, effectiveDelaySeconds: 0 });
  view.at(20.5, 0);
  expect(view.snapshot()).toMatchObject({ active: { revision: 2 }, effectiveDelaySeconds: 0.5, canUndo: true });
});

it('distinguishes original zero, observing, and an acknowledged zero correction', () => {
  const view = continuous();
  view.at(10.5, 0, () => false);
  expect(view.snapshot()).toMatchObject({ observationState: 'idle', effectiveDelaySeconds: null });
  view.at(10.5, 0);
  expect(view.snapshot()).toMatchObject({ observationState: 'idle', active: { revision: null }, effectiveDelaySeconds: 0 });
  expect(view.accept({ ...fixed(1), state: 'observing', correction: null })).toBe(false);
  expect(view.snapshot().observationState).toBe('observing');
  expect(view.accept({ ...fixed(99), algorithm_version: 'invalid' })).toBe(false);
  expect(view.accept(fixed(2, 0))).toBe(true);
  expect(view.snapshot()).toMatchObject({ observationState: 'observing', pending: { revision: 2 } });
  view.at(15.5, 0);
  expect(view.snapshot()).toMatchObject({ observationState: 'accepted', active: { revision: 2 }, effectiveDelaySeconds: 0 });
  expect(view.accept(fixed(3, 1))).toBe(true);
  expect(view.accept({ ...fixed(4), state: 'ambiguous', correction: null })).toBe(false);
  view.at(25.5, 0);
  expect(view.snapshot()).toMatchObject({ observationState: 'ambiguous', active: { revision: 2 }, pending: null });
});

it('retains the applied mapping and undo history when a manual projection throws', () => {
  const view = continuous();
  view.at(10.5, 0);
  view.manualDelay(-0.1);
  const generation = view.snapshot().observationGeneration;
  expect(view.at(10.5, 0, () => { throw new Error('Presentation failed'); }).deferred).toBe(true);
  expect(view.snapshot()).toMatchObject({
    active: { manualSeconds: 0 },
    pending: null,
    effectiveDelaySeconds: 0,
    automaticPaused: false,
    applicationFailed: true,
    canUndo: false,
  });
  expect(view.accept(fixed(1), generation)).toBe(false);
  const interimGeneration = view.snapshot().observationGeneration;
  expect(view.accept(fixed(1), interimGeneration)).toBe(true);
  expect(view.retry()).toBe(true);
  view.at(10.5, 0);
  expect(view.accept(fixed(2), interimGeneration)).toBe(false);
  view.at(20.5, 0);
  expect(view.snapshot()).toMatchObject({ effectiveDelaySeconds: -0.1, canUndo: true, applicationFailed: false });
});

it('keeps legacy resume compatible after a projection-only dense manual request fails', () => {
  const cues = Array.from({ length: 33 }, () => ({ start: 1, end: 2, text: 'dense' }));
  const view = new SubtitleSyncView(cues, 'generation', 'hash');
  view.at(4, 0);
  const before = view.snapshot().observationGeneration;
  view.manualDelay(2);
  view.at(3.5, 0);
  expect(view.snapshot().applicationFailed).toBe(true);
  view.resume();
  expect(view.accept(fixed(1), before)).toBe(false);
  expect(view.accept(fixed(1))).toBe(true);
  view.auto();
  expect(view.accept(fixed(2))).toBe(false);
  expect(view.accept(fixed(2), view.snapshot().observationGeneration)).toBe(true);
});

it('requires the current observation generation when a dense renderer request fails', () => {
  const cues = Array.from({ length: 33 }, () => ({ start: 1, end: 2, text: 'dense' }));
  const view = new SubtitleSyncView(cues, 'generation', 'hash');
  view.at(4, 0, () => true);
  const before = view.snapshot().observationGeneration;
  view.manualDelay(2);
  view.at(3.5, 0, () => true);
  view.resume();
  expect(view.accept(fixed(1), before)).toBe(false);
  expect(view.accept(fixed(1))).toBe(false);
  expect(view.accept(fixed(1), view.snapshot().observationGeneration)).toBe(true);
});

it('marks projection-only reads separately from renderer-acknowledged timing', () => {
  const view = continuous();
  expect(view.at(10.5, 0).texts).toEqual(['10']);
  expect(view.snapshot().rendererAcknowledged).toBe(false);
  view.at(10.5, 0, () => true);
  expect(view.snapshot().rendererAcknowledged).toBe(true);
  view.accept(fixed());
  view.at(15.5, 0);
  expect(view.snapshot()).toMatchObject({ active: { revision: 1 }, rendererAcknowledged: false });
});

it('does not acknowledge a projection superseded during the renderer callback', () => {
  const view = continuous();
  view.at(10.5, 0);
  view.accept(fixed());
  expect(view.at(15.5, 0, () => {
    view.manualDelay(-0.1);
    return true;
  }).deferred).toBe(true);
  expect(view.snapshot()).toMatchObject({
    active: { revision: null },
    pending: { revision: null, manualSeconds: -0.1 },
    automaticPaused: true,
    effectiveDelaySeconds: 0,
  });
  view.at(15.5, 0);
  expect(view.snapshot().effectiveDelaySeconds).toBe(-0.1);
});

it('binds a restarted observer once to a new server generation on the same scope', () => {
  const view = continuous();
  view.accept(fixed(5, 0.4));
  view.at(10.5, 0);
  view.at(15.5, 0);
  view.manualDelay(-0.1);
  view.at(15.5, 0);
  const previous = view.snapshot().observationGeneration;
  view.auto();
  const current = view.snapshot().observationGeneration;
  const first = { ...fixed(1), playback_generation: 'replacement', state: 'observing', correction: null } as const;
  expect(view.bindObservation(first, previous)).toBe(false);
  expect(view.bindObservation({ ...first, audio_identity: 'different-dub' }, current)).toBe(false);
  expect(view.bindObservation({ ...first, algorithm_version: 'invalid' }, current)).toBe(false);
  expect(view.accept(first, current)).toBe(false);
  expect(view.bindObservation(first, current)).toBe(true);
  expect(view.snapshot().observationState).toBe('observing');
  expect(view.bindObservation({ ...first, playback_generation: 'unrequested' }, current)).toBe(false);
  expect(view.accept(fixed(99), current)).toBe(false);
  expect(view.accept({ ...fixed(2, 0.5), playback_generation: 'replacement' }, current)).toBe(true);
  view.at(15.5, 0);
  view.at(20.5, 0);
  expect(view.snapshot()).toMatchObject({
    active: { playbackGeneration: 'replacement', revision: 2, manualSeconds: 0 },
    effectiveDelaySeconds: 0.5,
  });
  expect(view.undo()).toBe(true);
  view.at(20.5, 0);
  expect(view.snapshot()).toMatchObject({
    active: { playbackGeneration: 'generation', revision: 5, manualSeconds: -0.1 },
    automaticPaused: true,
  });
  expect(view.snapshot().effectiveDelaySeconds).toBeCloseTo(0.3, 8);
});
