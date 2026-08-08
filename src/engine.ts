// Markov melody engine, shared between the extension host (regenerate without
// a dialog) and the webview UI (build.ts bundles this file into interface.html
// as the global `MelodyEngine`). Must stay free of DOM and Node dependencies.
//
// Generation runs in three passes: rhythm decides where the notes are, the
// constrained chain in chain.ts is built over those onsets, then the walk picks
// pitches. The chain is what lets a chord progression or a pinned note reshape
// the whole melody rather than just the next step.

import { buildModel, dejaVu, drawFrom, type ChainModel } from "./chain.js";
import {
  mod12,
  parseAnchors,
  parseProgression,
  segmentAtBeat,
  wholeClipSegment,
  type Segment,
} from "./harmony.js";

export const NOTE_NAMES: string[] = [
  "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
];

export const SCALES: Record<string, number[]> = {
  "Major Pentatonic": [0, 2, 4, 7, 9],
  "Minor Pentatonic": [0, 3, 5, 7, 10],
  "Ionian": [0, 2, 4, 5, 7, 9, 11],
  "Dorian": [0, 2, 3, 5, 7, 9, 10],
  "Phrygian": [0, 1, 3, 5, 7, 8, 10],
  "Lydian": [0, 2, 4, 6, 7, 9, 11],
  "Mixolydian": [0, 2, 4, 5, 7, 9, 10],
  "Aeolian": [0, 2, 3, 5, 7, 8, 10],
  "Locrian": [0, 1, 3, 5, 6, 8, 10],
  "Harmonic Minor": [0, 2, 3, 5, 7, 8, 11],
  "Melodic Minor": [0, 2, 3, 5, 7, 9, 11],
  "Blues": [0, 3, 5, 6, 7, 10],
  "Chromatic": [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

export const SCALE_LABELS: Record<string, string> = {
  "Ionian": "Ionian (Major)",
  "Aeolian": "Aeolian (Minor)",
};

export function mapLiveScale(name: string): string {
  if (name === "Major") return "Ionian";
  if (name === "Minor") return "Aeolian";
  if (SCALES[name]) return name;
  if (/minor|phryg|locri|aeol|dorian/i.test(name)) return "Aeolian";
  return "Ionian";
}

export interface DurState {
  label: string;
  beats: number;
  defaultWeight: number;
}

export const DUR_STATES: DurState[] = [
  { label: "1/16", beats: 0.25, defaultWeight: 2 },
  { label: "1/8", beats: 0.5, defaultWeight: 6 },
  { label: "1/8·", beats: 0.75, defaultWeight: 1 },
  { label: "1/4", beats: 1, defaultWeight: 4 },
  { label: "1/4·", beats: 1.5, defaultWeight: 1 },
  { label: "1/2", beats: 2, defaultWeight: 1 },
];

function circDist(i: number, j: number, n: number): number {
  const d = Math.abs(i - j);
  return Math.min(d, n - d);
}

function makeMatrix(n: number, fn: (i: number, j: number) => number): number[][] {
  const m: number[][] = [];
  for (let i = 0; i < n; i++) {
    const row: number[] = [];
    for (let j = 0; j < n; j++) row.push(Math.round(fn(i, j) * 2) / 2);
    m.push(row);
  }
  return m;
}

export const PRESETS: Record<string, (n: number) => number[][]> = {
  Stepwise: (n) => makeMatrix(n, (i, j) => Math.max(0.5, 8 - 3 * circDist(i, j, n))),
  Arpeggiated: (n) => makeMatrix(n, (i, j) => {
    const d = circDist(i, j, n);
    const third = n >= 7 ? 2 : 1;
    const fifth = n >= 7 ? 4 : 2;
    if (d === third) return 8;
    if (d === fifth) return 6;
    if (d === 0) return 2;
    return 1;
  }),
  Jumpy: (n) => makeMatrix(n, (i, j) => {
    const d = circDist(i, j, n);
    return d === 0 ? 0.5 : 1 + 2 * d;
  }),
  Drone: (n) => makeMatrix(n, (i, j) => (i === j ? 8 : 0) + (j === 0 ? 6 : 0) + 1),
};

export function mulberry32(a: number): () => number {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function weightedChoice(weights: number[], rng: () => number): number {
  let total = 0;
  for (const w of weights) total += Math.max(0, w);
  if (total <= 0) return Math.floor(rng() * weights.length);
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= Math.max(0, weights[i] ?? 0);
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

export interface EngineParams {
  root: number;          // pitch class 0-11
  scale: string;         // key of SCALES
  matrix: number[][];    // degree-to-degree weights, 0-10
  durWeights: number[];  // one weight per DUR_STATES entry
  inertia: number;       // 0-100, bias toward repeating the same duration
  restPct: number;       // 0-50
  velHum: number;        // 0-30, velocity humanization
  octLow: number;        // Ableton convention: C3 = MIDI 60, C(o) = 12 * (o + 2)
  octHigh: number;
  seed: number;
  lengthBeats: number;

  // Everything below is optional and defaults to the pre-0.3.0 behaviour, so
  // settings stored by earlier versions keep working unchanged.

  /** Live's actual scale intervals; takes precedence over `scale` when present. */
  scaleIntervals?: number[];
  /** Roman-numeral progression, e.g. "ii7 V7 Imaj7" or "Imaj7:2 V7:1 vi:1". */
  progression?: string;
  /** Pinned pitch classes, e.g. "1:C 3:G" (bar:note, bars 1-based). */
  anchors?: string;
  /** Multiplier favouring the current chord's own tones. Default 3. */
  chordWeight?: number;
  /** Restrict the melody to chord tones outright rather than just favouring them. */
  chordTonesOnly?: boolean;
  /** Build bare roman numerals as sevenths. */
  sevenths?: boolean;
  /** 0-100 pull toward small melodic intervals. 0 disables; default 50. */
  voiceLeading?: number;
  /** 0-100 chance of repeating a recent pitch, forming motifs. Default 0. */
  dejaVuChance?: number;
  /** How many recent pitches déjà vu draws from. Default 4. */
  dejaVuLookback?: number;
  /**
   * Note length as a percentage of the drawn duration. Default 90, which is the
   * gap the engine has always left between consecutive notes.
   */
  gatePct?: number;
  /**
   * Shortest duration the rhythm may use, in beats. Any DUR_STATES entry below
   * it is dropped from the alphabet. Default 0, which disables the floor.
   *
   * This is how Live's grid reaches an engine that has no step grid of its own:
   * the melody is free-rhythm, so the grid can only say how fine it may cut.
   */
  minDurBeats?: number;
}

export interface GeneratedNote {
  pitch: number;
  startTime: number;
  duration: number;
  velocity: number;
}

/** Resolved key: Live's own intervals when supplied, else the named scale. */
export function keyIntervals(params: EngineParams): number[] {
  const custom = params.scaleIntervals;
  if (custom && custom.length > 0) {
    const seen = new Set<number>();
    for (const iv of custom) {
      if (Number.isFinite(iv)) seen.add(((iv % 12) + 12) % 12);
    }
    if (seen.size > 0) return Array.from(seen).sort((a, b) => a - b);
  }
  return SCALES[params.scale] ?? SCALES["Ionian"] ?? [0, 2, 4, 5, 7, 9, 11];
}
// ---- Pass 1: rhythm ---------------------------------------------------------

interface Onset {
  startTime: number;
  duration: number;
  velocity: number;
}

/**
 * Onsets, durations and velocities. Unchanged from the pre-chain engine, and
 * deliberately run off its own PRNG stream so that changing a harmony control
 * leaves the groove bit-identical — and changing the matrix leaves the rhythm
 * alone. Both streams derive from the single user-facing seed.
 */
function rhythmPass(params: EngineParams, rng: () => number): Onset[] {
  // Live's grid, if any, cuts the alphabet down before anything else looks at
  // it. Masking changes which state weightedChoice returns but adds and removes
  // no rng() calls, so the rhythm and pitch streams stay independent — the
  // invariant that keeps a harmony tweak from shifting the groove.
  const floor = Math.max(0, params.minDurBeats ?? 0);
  const durWeights = DUR_STATES.map((d, i) =>
    d.beats + 1e-9 < floor ? 0 : params.durWeights[i] ?? 0,
  );
  if (floor > 0 && durWeights.every((w) => w <= 0)) {
    // The floor cut away everything the user had weighted. Fall back to the
    // shortest surviving state rather than handing weightedChoice an all-zero
    // vector. Only guarded when a floor is set: with no floor an all-zero
    // vector is the user zeroing every slider, and that already has its own
    // long-standing behaviour in weightedChoice.
    let fallback = DUR_STATES.findIndex((d) => d.beats + 1e-9 >= floor);
    if (fallback < 0) fallback = DUR_STATES.length - 1;
    durWeights[fallback] = 1;
  }
  // Duration transition matrix: base weights + inertia bias on the diagonal
  const durMatrix = DUR_STATES.map((_, i) =>
    DUR_STATES.map((_, j) => (durWeights[j] ?? 0) + (i === j ? (params.inertia / 100) * 12 : 0)),
  );

  // Note length as a fraction of the drawn duration. Over 100% the notes
  // overlap into a legato line; the cursor still advances by the full duration,
  // so the gate never drifts the grid.
  const gate = Math.max(10, Math.min(150, params.gatePct ?? 90)) / 100;

  const out: Onset[] = [];
  let durIdx = weightedChoice(durWeights, rng);
  let t = 0;

  while (t < params.lengthBeats - 1e-6 && out.length < 4096) {
    const beats = DUR_STATES[durIdx]?.beats ?? 0.5;
    const dur = Math.min(beats, params.lengthBeats - t);

    if (rng() * 100 >= params.restPct) {
      out.push({
        startTime: t,
        duration: dur * gate,
        velocity: Math.min(127, Math.max(1, 96 + Math.round((rng() * 2 - 1) * params.velHum))),
      });
    }

    t += dur;
    durIdx = weightedChoice(durMatrix[durIdx] ?? durWeights, rng);
  }
  return out;
}

// ---- Pass 2: the constrained model ------------------------------------------

interface PitchModel {
  model: ChainModel;
  /** MIDI note numbers; the chain works in indices into this. */
  alphabet: number[];
  /** allowedSets[p] mirrors the chain's allowed(p), for the déjà vu check. */
  allowedSets: Set<number>[];
}

const PROXIMITY_MAX = 128;

/**
 * Build the constrained chain over an absolute-pitch alphabet. Working in real
 * MIDI notes rather than scale degrees is what lets register and voice leading
 * live inside the model instead of being snapped on afterwards.
 * Returns null when the constraints admit no melody at all.
 */
function buildPitchModel(
  params: EngineParams,
  intervals: number[],
  segments: Segment[],
  onsets: Onset[],
  anchorByOnset: Map<number, number>,
  chordTonesOnly: boolean,
): PitchModel | null {
  const lowBound = Math.max(0, 12 * (params.octLow + 2));
  const highBound = Math.min(127, 12 * (params.octHigh + 2) + 11);

  const usablePcs = new Set<number>();
  for (const seg of segments) for (const pc of seg.scalePcs) usablePcs.add(pc);

  const alphabet: number[] = [];
  for (let p = lowBound; p <= highBound; p++) {
    if (usablePcs.has(mod12(p))) alphabet.push(p);
  }
  const n = alphabet.length;
  if (n === 0) return null;

  // Scale degree of every alphabet entry; -1 for pitch classes outside the key,
  // which are the borrowed tones a chord brought in and which the degree matrix
  // has no row or column for.
  const degreeByPc = new Int8Array(12).fill(-1);
  intervals.forEach((iv, i) => {
    degreeByPc[mod12(params.root + iv)] = i;
  });
  const degreeOf = alphabet.map((pitch) => Number(degreeByPc[mod12(pitch)]));

  const chordWeight = Math.max(0, params.chordWeight ?? 3);
  const boostBySegment = new Map<Segment, Float64Array>();
  for (const seg of segments) {
    if (boostBySegment.has(seg)) continue;
    const boost = new Float64Array(n);
    for (let b = 0; b < n; b++) {
      boost[b] = seg.chordPcs.has(mod12(alphabet[b] as number)) ? chordWeight : 1;
    }
    boostBySegment.set(seg, boost);
  }
  const onsetSegments = onsets.map((o) => segmentAtBeat(segments, o.startTime));
  const boostAt = onsetSegments.map((seg) => boostBySegment.get(seg) as Float64Array);

  const allowedLists: number[][] = [];
  const allowedSets: Set<number>[] = [];
  for (let p = 0; p < onsets.length; p++) {
    const seg = onsetSegments[p] as Segment;
    const pcs = chordTonesOnly ? seg.chordPcs : seg.scalePcs;
    const anchorPc = anchorByOnset.get(p);
    const list: number[] = [];
    for (let a = 0; a < n; a++) {
      const pc = mod12(alphabet[a] as number);
      if (!pcs.has(pc)) continue;
      if (anchorPc !== undefined && pc !== anchorPc) continue;
      list.push(a);
    }
    if (!list.length) return null;
    allowedLists.push(list);
    allowedSets.push(new Set(list));
  }

  // Proximity picks the *octave*; the matrix picks the degree. A 1/(d+1) falloff
  // (what the Max prototype used, where there was no matrix to defer to) peaks
  // so hard at d=0 that it multiplies into any matrix diagonal and drones. A
  // Gaussian is nearly flat across a step or a third — leaving the degree choice
  // to the matrix — while still falling off sharply past an octave, which is
  // exactly the register cohesion that replaces the old nearest-octave snap.
  // Looked up rather than recomputed: weight() runs O(L*n^2) times.
  const voiceLeading = Math.max(0, Math.min(100, params.voiceLeading ?? 50));
  const sigma = 12 - 9 * (voiceLeading / 100);
  const proximity = new Float64Array(PROXIMITY_MAX);
  for (let d = 0; d < PROXIMITY_MAX; d++) {
    proximity[d] = voiceLeading === 0 ? 1 : Math.exp(-((d / sigma) ** 2));
  }

  const matrix = params.matrix;
  const weight = (a: number | null, b: number, p: number): number => {
    const boost = Number((boostAt[p] as Float64Array)[b]);
    // The entry draw has no predecessor, so neither the matrix nor voice
    // leading applies — only which notes the chord wants.
    if (a === null) return boost;
    const da = degreeOf[a] as number;
    const db = degreeOf[b] as number;
    const m = da >= 0 && db >= 0 ? matrix[da]?.[db] ?? 1 : 1;
    if (!(m > 0)) return 0;
    const d = Math.abs((alphabet[a] as number) - (alphabet[b] as number));
    return m * Number(proximity[Math.min(d, PROXIMITY_MAX - 1)]) * boost;
  };

  const model = buildModel(n, onsets.length, (p) => allowedLists[p] as number[], weight);
  if (!model) return null;
  return { model, alphabet, allowedSets };
}

// ---- Pass 3: the walk -------------------------------------------------------

export interface GenerateResult {
  notes: GeneratedNote[];
  /** User-facing explanation when a setting could not be honoured, else null. */
  warning: string | null;
}

export function generateDetailed(params: EngineParams): GenerateResult {
  const intervals = keyIntervals(params);
  const warnings: string[] = [];

  const onsets = rhythmPass(params, mulberry32(params.seed | 0));
  if (!onsets.length) return { notes: [], warning: null };

  let segments: Segment[] = [wholeClipSegment(intervals, params.root, params.lengthBeats)];
  const progressionText = (params.progression ?? "").trim();
  if (progressionText) {
    const parsed = parseProgression(progressionText, intervals, params.root, params.lengthBeats, {
      sevenths: params.sevenths ?? false,
    });
    if ("error" in parsed) warnings.push(parsed.error);
    else if (parsed.segments.length) segments = parsed.segments;
  }

  // Anchors are resolved to the first onset at or after their beat: onset
  // positions shift with the rhythm seed, so a step index would drift under
  // the user while a beat stays put.
  const anchorByOnset = new Map<number, number>();
  const anchorText = (params.anchors ?? "").trim();
  if (anchorText) {
    const parsed = parseAnchors(anchorText, params.lengthBeats);
    if ("error" in parsed) {
      warnings.push(parsed.error);
    } else {
      for (const anchor of parsed.anchors) {
        // Nearest onset, not the next one: with a sparse rhythm the following
        // onset can be a beat and a half late, which is audibly not the
        // downbeat the user pinned. The note just before it is closer.
        let idx = -1;
        let best = Infinity;
        for (let i = 0; i < onsets.length; i++) {
          const d = Math.abs((onsets[i] as Onset).startTime - anchor.beat);
          if (d < best) {
            best = d;
            idx = i;
          }
        }
        if (idx < 0) {
          warnings.push(`No note lands near the anchor at beat ${anchor.beat + 1}; it was ignored.`);
        } else {
          anchorByOnset.set(idx, anchor.pc);
        }
      }
    }
  }

  const chordTonesOnly = params.chordTonesOnly === true;
  let built = buildPitchModel(params, intervals, segments, onsets, anchorByOnset, chordTonesOnly);

  if (!built && (anchorByOnset.size > 0 || chordTonesOnly)) {
    // Say what could not be met, then relax it — an empty clip would be a
    // worse answer than an unconstrained melody plus an explanation.
    const blocked = [
      anchorByOnset.size > 0 ? "the anchors" : null,
      chordTonesOnly ? "chord tones only" : null,
    ].filter(Boolean).join(" and ");
    warnings.push(`These settings leave no possible melody; ${blocked} had to be relaxed.`);
    built = buildPitchModel(params, intervals, segments, onsets, new Map(), false);
  }

  if (!built) {
    warnings.push("No melody satisfies these settings.");
    return { notes: [], warning: warnings.join(" ") };
  }

  const { model, alphabet, allowedSets } = built;
  const rng = mulberry32((params.seed | 0) ^ 0x9e3779b9);
  const dejaVuChance = Math.max(0, Math.min(100, params.dejaVuChance ?? 0));
  const lookback = Math.max(1, Math.floor(params.dejaVuLookback ?? 4));

  const notes: GeneratedNote[] = [];
  const history: number[] = [];
  let current = -1;

  for (let p = 0; p < onsets.length; p++) {
    let idx = -1;

    // History holds pitches, not indices, so a repeat survives a rebuild. The
    // hit is only taken when that pitch is still legal at its new position,
    // which keeps a motif from dragging an out-of-chord note across a change.
    const repeat = dejaVu(history, dejaVuChance, lookback, rng);
    if (repeat !== null) {
      const candidate = alphabet.indexOf(repeat);
      if (candidate >= 0 && (allowedSets[p] as Set<number>).has(candidate)) idx = candidate;
    }
    const wasRepeat = idx >= 0;

    if (idx < 0) {
      const row = current < 0
        ? model.P0
        : ((model.MT[p] as Float64Array[])[current] as Float64Array);
      idx = drawFrom(row, rng);
    }
    if (idx < 0) break;

    current = idx;
    const pitch = alphabet[idx] as number;
    // Only fresh draws enter the window. Feeding repeats back in — as the Max
    // prototype does — lets the window fill with copies of one pitch, and a
    // high déjà vu chance then collapses into a drone instead of a motif.
    if (!wasRepeat) {
      history.push(pitch);
      if (history.length > lookback) history.splice(0, history.length - lookback);
    }

    const onset = onsets[p] as Onset;
    notes.push({
      pitch,
      startTime: onset.startTime,
      duration: onset.duration,
      velocity: onset.velocity,
    });
  }

  return { notes, warning: warnings.length ? warnings.join(" ") : null };
}

export function generate(params: EngineParams): GeneratedNote[] {
  return generateDetailed(params).notes;
}
