// Drum pattern engine, built on the same constrained chain as the melody.
//
// Ported from the Max/MSP prototype (drum_chain.js). The alphabet is a bitmask
// over drum voices — index 5 means voices 0 and 2 fire together — so the chain
// walks through *combinations* of drums rather than treating each voice
// separately. That is what makes a kick and a snare interlock instead of just
// coexisting.
//
// The alphabet is 2^voices, and buildModel costs O(L * n^2) in time and memory,
// so the voice count is capped: 6 voices is 64 states and about 2 MB at 64
// steps, while a full 16-pad rack would be 65536 states and entirely out of
// reach. Pads past the cap are left alone.
//
// Shared between the extension host and the webview; must stay free of DOM and
// Node dependencies.

import { buildModel, dejaVu, drawFrom } from "./chain.js";
import { mulberry32, type GeneratedNote } from "./engine.js";
import { isMultipleOf } from "./grid.js";

/** Beyond this the joint model stops fitting in memory; see the header. */
export const MAX_DRUM_VOICES = 6;

/** General MIDI fallback, used when no Drum Rack can be read from the track. */
export const GM_DRUM_VOICES: { note: number; label: string }[] = [
  { note: 36, label: "Kick" },
  { note: 38, label: "Snare" },
  { note: 42, label: "Closed Hat" },
  { note: 46, label: "Open Hat" },
  { note: 39, label: "Clap" },
  { note: 51, label: "Ride" },
];

/**
 * Keyword buckets, in slot priority order. Densities are starting points
 * chosen by what the instrument does in a pattern, not by how loud it is:
 * a hat keeps time, a crash marks a boundary, so they are nowhere near
 * each other even though both are metal.
 */
const VOICE_ROLES: { patterns: RegExp; density: number }[] = [
  { patterns: /\b(kick|bd|bass ?drum)\b|^bd/i, density: 62 },
  // "rim" is deliberately absent: a rim shot is its own pad, and including it
  // let a low-numbered Rim outrank the actual snare for the snare slot.
  { patterns: /\b(snare|sd|sn)\b|^sd/i, density: 40 },
  { patterns: /closed.*hat|hat.*closed|\b(chh|closed hh)\b/i, density: 78 },
  { patterns: /open.*hat|hat.*open|\b(ohh)\b/i, density: 14 },
  { patterns: /\b(clap|cp|hand ?clap)\b/i, density: 22 },
  // A crash marks the top of a phrase — once a bar at most. Grouping it with
  // the ride gave it a timekeeper's density and it fired all over the bar.
  { patterns: /\b(crash)\b/i, density: 5 },
  { patterns: /\b(ride|cym|cymbal)\b/i, density: 50 },
  { patterns: /\b(tom|conga|bongo|perc)\b/i, density: 12 },
];

export interface DrumPad {
  note: number;
  label: string;
}

/**
 * Pick up to MAX_DRUM_VOICES pads for the joint model: recognisable kit roles
 * first, then the lowest remaining notes, which is where the core of a Drum
 * Rack normally sits. A plain "hat" that names neither open nor closed still
 * matches the closed-hat bucket via the generic fallback below.
 */
export function chooseVoices(pads: DrumPad[]): DrumPad[] {
  const remaining = [...pads].sort((a, b) => a.note - b.note);
  const chosen: DrumPad[] = [];
  for (const { patterns } of VOICE_ROLES) {
    if (chosen.length >= MAX_DRUM_VOICES) break;
    const i = remaining.findIndex((p) => patterns.test(p.label));
    if (i >= 0) chosen.push(...remaining.splice(i, 1));
  }
  // A generic "hat"/"hh" is common and should beat an arbitrary low pad.
  if (chosen.length < MAX_DRUM_VOICES) {
    const i = remaining.findIndex((p) => /\b(hat|hh)\b|hihat|hi-hat/i.test(p.label));
    if (i >= 0) chosen.push(...remaining.splice(i, 1));
  }
  while (chosen.length < MAX_DRUM_VOICES && remaining.length) {
    chosen.push(remaining.shift() as DrumPad);
  }
  return chosen.sort((a, b) => a.note - b.note);
}

/** Starting densities by role, so the first pattern already reads as a groove. */
export function defaultVoice(pad: DrumPad): DrumVoice {
  const role = VOICE_ROLES.find((r) => r.patterns.test(pad.label));
  const generic = /\b(hat|hh)\b|hihat|hi-hat/i.test(pad.label) ? 78 : 35;
  return { ...pad, density: role ? role.density : generic, probability: 100 };
}

export interface DrumVoice {
  /** MIDI note the pad receives. */
  note: number;
  label: string;
  /** 0-100. Shapes the pattern itself: a prior on how often this voice fires. */
  density: number;
  /** 0-100. Gates the output only; never touches the walk or the history. */
  probability: number;
}

export interface DrumParams {
  voices: DrumVoice[];
  /** Grid resolution in beats: 0.25 is a 1/16 note. */
  beatsPerStep: number;
  /** Cycle length. Shorter than the clip means the pattern repeats. */
  patternBeats: number;
  lengthBeats: number;
  /**
   * One string per voice, one character per step of the pattern:
   * "x" forces the voice on, "o" forces it off, anything else leaves it free.
   * Short strings are cycled, so "x..." fills a bar from one beat.
   */
  accents: string[];
  /** 0-100 tendency for consecutive steps to stay similar. */
  cohesion: number;
  /** 0-100 extra density over the final bar. */
  fillPct: number;
  /**
   * 0-100 pull toward the metrical grid. At 0 every step is equally likely,
   * which gives an even wash of hits; at 100 the beat hierarchy is fully
   * applied and hits cluster on downbeats. Default 70.
   */
  metricalPull?: number;
  /** 0-100 chance of repeating a recent hit state, forming motifs. */
  dejaVuChance: number;
  dejaVuLookback: number;
  /**
   * Note length as a percentage of one step: 100 fills the step exactly, and
   * over 100 lets a pad ring into the next one, which is what an open hat or a
   * long kick wants. Default 50 — that is what 0.4.0 wrote, and keeping it as
   * the default is what lets a clip generated then regenerate unchanged. The
   * dialog sends 95, so new patterns read as real note values in the piano roll.
   */
  gatePct?: number;
  /** 0-30 velocity humanization. */
  velHum: number;
  seed: number;
  /** Generate one cycle and tile it, rather than redrawing each repeat. */
  exactRepeat: boolean;
  /**
   * Roll each voice's probability gate now (deterministic, matches the
   * preview). When false the gate is written as NoteDescription.probability
   * and Live re-rolls it on every pass.
   */
  bakeProbability: boolean;
}

/** A generated note, plus the probability Live should roll when not baked. */
export interface DrumNote extends GeneratedNote {
  probability?: number;
}

export interface DrumResult {
  notes: DrumNote[];
  warning: string | null;
}

function popcount(x: number): number {
  let c = 0;
  let v = x;
  while (v) {
    c += v & 1;
    v >>>= 1;
  }
  return c;
}

/** Forced state of one voice at one step, read from the accent strings. */
const FREE = 0;
const FORCE_ON = 1;
const FORCE_OFF = 2;

function accentAt(accents: string[], voice: number, step: number): number {
  const row = accents[voice];
  if (!row || !row.length) return FREE;
  const ch = row[step % row.length];
  if (ch === "x" || ch === "X") return FORCE_ON;
  if (ch === "o" || ch === "O") return FORCE_OFF;
  return FREE;
}

function clampVoices(voices: DrumVoice[]): DrumVoice[] {
  return voices.slice(0, MAX_DRUM_VOICES);
}

export function generateDrumsDetailed(params: DrumParams): DrumResult {
  const warnings: string[] = [];
  const voices = clampVoices(params.voices ?? []);
  const k = voices.length;
  if (k === 0) return { notes: [], warning: "No drum voices selected." };
  if ((params.voices?.length ?? 0) > MAX_DRUM_VOICES) {
    warnings.push(
      `Only the first ${MAX_DRUM_VOICES} voices are used; the joint model grows as 2^voices.`,
    );
  }

  const beatsPerStep = params.beatsPerStep > 0 ? params.beatsPerStep : 0.25;
  const lengthBeats = params.lengthBeats > 0 ? params.lengthBeats : 4;
  const patternBeats = params.patternBeats > 0
    ? Math.min(params.patternBeats, lengthBeats)
    : lengthBeats;

  const patternSteps = Math.max(1, Math.round(patternBeats / beatsPerStep));
  const totalSteps = Math.max(1, Math.round(lengthBeats / beatsPerStep));
  const n = 1 << k;

  // Density priors, clamped away from 0 and 1 so a voice can never make a whole
  // state unreachable — that is what the accent grid is for.
  const density = voices.map((v) => {
    const d = Math.max(0, Math.min(100, v.density ?? 50)) / 100;
    return Math.max(0.01, Math.min(0.99, d));
  });

  // allowed(p): every state whose bits agree with the forced accents at p.
  // allowed(p): every state whose bits agree with the forced accents at p.
  // Each (voice, step) cell holds a single character, so a voice can never be
  // forced on and off at once — requiredOn and requiredOff are disjoint by
  // construction, and the state equal to requiredOn always qualifies. The list
  // is therefore never empty and buildModel cannot fail on accents alone.
  const allowedLists: number[][] = [];
  for (let p = 0; p < patternSteps; p++) {
    let requiredOn = 0;
    let requiredOff = 0;
    for (let i = 0; i < k; i++) {
      const a = accentAt(params.accents ?? [], i, p);
      if (a === FORCE_ON) requiredOn |= 1 << i;
      if (a === FORCE_OFF) requiredOff |= 1 << i;
    }
    const list: number[] = [];
    for (let s = 0; s < n; s++) {
      if ((s & requiredOn) !== requiredOn) continue;
      if ((s & requiredOff) !== 0) continue;
      list.push(s);
    }
    allowedLists.push(list);
  }

  // Fill: the tail of the pattern leans denser. Applied as a multiplier on the
  // odds of each voice firing, so it thickens without forcing anything. A
  // pattern of a bar or less gets its last quarter rather than its whole self.
  const fill = Math.max(0, Math.min(100, params.fillPct ?? 0)) / 100;
  const barSteps = Math.max(1, Math.round(4 / beatsPerStep));
  const fillSteps = patternSteps > barSteps ? barSteps : Math.max(1, Math.round(patternSteps / 4));
  const fillFromStep = fill > 0 ? Math.max(0, patternSteps - fillSteps) : patternSteps;

  // Metrical hierarchy. Without this the prior is i.i.d. across steps, which
  // spreads hits evenly over every sixteenth and reads as a wash rather than a
  // groove: density 70 literally means "fires on 70% of all steps". Scaling the
  // per-step odds by metrical strength is what makes a pattern land on beats.
  const pull = Math.max(0, Math.min(100, params.metricalPull ?? 70)) / 100;
  const metrical = new Float64Array(patternSteps);
  for (let p = 0; p < patternSteps; p++) {
    // Roughly exponential by tier. Gentler spacing (0.9 vs 0.55) barely bends
    // the odds and leaves placement looking random; this spread is what
    // actually puts hits on beats.
    //
    // Asked in beats rather than in step indices. The step-index form needed
    // stepsPerBeat to be a power of two to find the eighth and sixteenth tiers
    // at all, so on a triplet grid every off-beat step fell through to the
    // catch-all and the meter went flat. This form is exactly equivalent on
    // 1/8, 1/16 and 1/32 grids and correct on the rest.
    const beat = p * beatsPerStep;
    let strength;
    if (isMultipleOf(beat, 4)) strength = 1;            // bar
    else if (isMultipleOf(beat, 2)) strength = 0.8;     // half
    else if (isMultipleOf(beat, 1)) strength = 0.6;     // quarter
    else if (isMultipleOf(beat, 0.5)) strength = 0.25;  // eighth
    else if (isMultipleOf(beat, 0.25)) strength = 0.1;  // sixteenth
    else strength = 0.05;                               // finer, triplets included
    metrical[p] = 1 - pull * (1 - strength);
  }

  // Scale a probability by a factor on its *odds*, so no amount of boosting
  // can saturate a voice to "always on" — multiplying the probability directly
  // pins it at the clamp and turns a fill into a solid block of hits.
  const scaleOdds = (d: number, factor: number): number => {
    const odds = (d / (1 - d)) * factor;
    return Math.max(0.004, Math.min(0.985, odds / (1 + odds)));
  };

  const stateWeights: Float64Array[] = [];
  for (let p = 0; p < patternSteps; p++) {
    const factor = (metrical[p] as number) * (p >= fillFromStep ? 1 + 2 * fill : 1);
    const w = new Float64Array(n);
    for (let s = 0; s < n; s++) {
      let prod = 1;
      for (let i = 0; i < k; i++) {
        const d = scaleOdds(density[i] as number, factor);
        prod *= (s & (1 << i)) !== 0 ? d : 1 - d;
      }
      w[s] = prod;
    }
    stateWeights.push(w);
  }

  // Hamming cohesion, from the Max prototype: consecutive steps prefer to be
  // similar. Worth being clear about what this does at a fine grid — the chain
  // is first-order, so "similar to the previous step" means the previous
  // *sixteenth*, and high values give rolls and machine-gun runs rather than a
  // tighter groove. It is a texture control, not a groove control: metrical
  // pull places hits on beats, and déjà vu (with a lookback near the pattern
  // length) is what makes one bar echo another. Hence the low default.
  const cohesion = Math.max(0, Math.min(100, params.cohesion ?? 25));
  const hamming = new Float64Array(k + 1);
  for (let d = 0; d <= k; d++) {
    hamming[d] = cohesion === 0 ? 1 : Math.pow(1 / (d + 1), cohesion / 50);
  }

  const weight = (a: number | null, b: number, p: number): number => {
    const prior = (stateWeights[p] as Float64Array)[b] as number;
    if (a === null) return prior;
    return prior * (hamming[popcount(a ^ b)] as number);
  };

  const model = buildModel(n, patternSteps, (p) => allowedLists[p] as number[], weight);
  if (!model) {
    warnings.push("No pattern satisfies these settings.");
    return { notes: [], warning: warnings.join(" ") };
  }

  // Walk. p cycles, so at every pattern boundary the draw goes through MT[0] —
  // the cyclic wrap matrix, which is what makes a repeat continue the groove
  // rather than restart it.
  const rng = mulberry32(params.seed | 0);
  const dejaVuChance = Math.max(0, Math.min(100, params.dejaVuChance ?? 0));
  const lookback = Math.max(1, Math.floor(params.dejaVuLookback ?? 4));
  const walkSteps = params.exactRepeat ? patternSteps : totalSteps;

  const states: number[] = [];
  const history: number[] = [];
  let current = -1;

  for (let step = 0; step < walkSteps; step++) {
    const p = step % patternSteps;
    let idx = -1;

    const repeat = dejaVu(history, dejaVuChance, lookback, rng);
    if (repeat !== null && (allowedLists[p] as number[]).includes(repeat)) idx = repeat;
    const wasRepeat = idx >= 0;

    if (idx < 0) {
      const row = current < 0
        ? model.P0
        : ((model.MT[p] as Float64Array[])[current] as Float64Array);
      idx = drawFrom(row, rng);
    }
    if (idx < 0) break;

    current = idx;
    states.push(idx);
    // Only fresh draws enter the window, so a high déjà vu chance cannot
    // collapse the window into copies of one state.
    if (!wasRepeat) {
      history.push(idx);
      if (history.length > lookback) history.splice(0, history.length - lookback);
    }
  }

  if (params.exactRepeat) {
    // Tile the single cycle across the clip.
    const cycle = states.slice();
    while (states.length < totalSteps && cycle.length) {
      states.push(cycle[states.length % cycle.length] as number);
    }
  }

  // Emit. The probability gate is applied here and nowhere else: it never
  // touched the walk above, so thinning the output leaves the underlying
  // pattern intact — the two-layer behaviour from the Max prototype.
  const velHum = Math.max(0, Math.min(30, params.velHum ?? 0));
  // Note length, as a fraction of a step. See DrumParams.gatePct for why the
  // default is the 0.4.0 value rather than the one the dialog sends.
  const noteBeats = beatsPerStep * (Math.max(10, Math.min(150, params.gatePct ?? 50)) / 100);
  const notes: DrumNote[] = [];

  for (let step = 0; step < states.length && step < totalSteps; step++) {
    const state = states[step] as number;
    const startTime = step * beatsPerStep;
    if (startTime >= lengthBeats - 1e-9) break;

    for (let i = 0; i < k; i++) {
      if ((state & (1 << i)) === 0) continue;
      const voice = voices[i] as DrumVoice;
      const gate = Math.max(0, Math.min(100, voice.probability ?? 100));

      if (params.bakeProbability && gate < 100) {
        if (rng() * 100 >= gate) continue;
      }

      // Steps landing on a quarter-note pulse sit a little louder, which is
      // most of what makes a machine pattern read as a groove. Asked in beats
      // so a triplet grid finds its beats too.
      const base = isMultipleOf(startTime, 1) ? 108 : 92;
      const velocity = Math.min(127, Math.max(1,
        base + Math.round((rng() * 2 - 1) * velHum)));

      const note: DrumNote = {
        pitch: voice.note,
        startTime,
        duration: Math.min(noteBeats, lengthBeats - startTime),
        velocity,
      };
      if (!params.bakeProbability && gate < 100) note.probability = gate / 100;
      notes.push(note);
    }
  }

  return { notes, warning: warnings.length ? warnings.join(" ") : null };
}

export function generateDrums(params: DrumParams): DrumNote[] {
  return generateDrumsDetailed(params).notes;
}
