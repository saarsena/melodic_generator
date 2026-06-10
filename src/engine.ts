// Markov melody engine, shared between the extension host (regenerate without
// a dialog) and the webview UI (build.ts bundles this file into interface.html
// as the global `MarkovEngine`). Must stay free of DOM and Node dependencies.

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
}

export interface GeneratedNote {
  pitch: number;
  startTime: number;
  duration: number;
  velocity: number;
}

function midiForDegree(
  intervals: number[],
  root: number,
  degree: number,
  prevPitch: number,
  lowBound: number,
  highBound: number,
  rng: () => number,
): number {
  const pc = (root + (intervals[degree] ?? 0)) % 12;
  const candidates: number[] = [];
  for (let oct = -2; oct <= 8; oct++) {
    const p = 12 * (oct + 2) + pc;
    if (p >= lowBound && p <= highBound && p >= 0 && p <= 127) candidates.push(p);
  }
  if (candidates.length === 0) {
    const p = Math.round((lowBound + highBound) / 2 / 12) * 12 + pc;
    return Math.min(127, Math.max(0, p));
  }
  let best = candidates[0] ?? prevPitch;
  let bestDist = Infinity;
  for (const p of candidates) {
    const d = Math.abs(p - prevPitch);
    if (d < bestDist || (d === bestDist && rng() < 0.5)) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}

export function generate(params: EngineParams): GeneratedNote[] {
  const rng = mulberry32(params.seed | 0);
  const intervals = SCALES[params.scale] ?? SCALES["Ionian"] ?? [0, 2, 4, 5, 7, 9, 11];
  const n = intervals.length;
  const lowBound = 12 * (params.octLow + 2);
  const highBound = 12 * (params.octHigh + 2) + 11;

  const durWeights = DUR_STATES.map((_, i) => params.durWeights[i] ?? 0);
  // Duration transition matrix: base weights + inertia bias on the diagonal
  const durMatrix = DUR_STATES.map((_, i) =>
    DUR_STATES.map((_, j) => (durWeights[j] ?? 0) + (i === j ? (params.inertia / 100) * 12 : 0)),
  );

  const out: GeneratedNote[] = [];
  let degree = 0;
  let prevPitch = Math.round((lowBound + highBound) / 2);
  let durIdx = weightedChoice(durWeights, rng);
  let t = 0;

  while (t < params.lengthBeats - 1e-6 && out.length < 4096) {
    const beats = DUR_STATES[durIdx]?.beats ?? 0.5;
    const dur = Math.min(beats, params.lengthBeats - t);

    if (rng() * 100 >= params.restPct) {
      const pitch = midiForDegree(intervals, params.root, degree, prevPitch, lowBound, highBound, rng);
      const vel = Math.min(127, Math.max(1, 96 + Math.round((rng() * 2 - 1) * params.velHum)));
      out.push({ pitch, startTime: t, duration: dur * 0.9, velocity: vel });
      prevPitch = pitch;
    }

    t += dur;
    degree = weightedChoice(params.matrix[degree] ?? [], rng) % n;
    durIdx = weightedChoice(durMatrix[durIdx] ?? durWeights, rng);
  }
  return out;
}
