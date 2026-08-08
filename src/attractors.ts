// Strange-attractor melody engine: orbits of chaotic dynamical systems mapped
// to notes (x → pitch, y → velocity, z / jump distance → rests + note length).
// Shared between the extension host and the webview like engine.ts; must stay
// free of DOM and Node dependencies.

import { SCALES, mulberry32, type GeneratedNote } from "./engine.js";

export type Vec3 = [number, number, number];

export interface AttractorDef {
  label: string;
  /** Iterations to discard so the orbit settles onto the attractor. */
  warmup: number;
  /** Integration sub-steps per emitted sample (decorrelates samples). */
  stride: number;
  /** Canonical starting point (jittered per seed). */
  start: Vec3;
  /** 2D maps get their gate channel from the jump distance between iterates. */
  isMap: boolean;
  step(v: Vec3): Vec3;
}

const euler = (v: Vec3, d: Vec3, dt: number): Vec3 => [
  v[0] + d[0] * dt,
  v[1] + d[1] * dt,
  v[2] + d[2] * dt,
];

export const ATTRACTORS: Record<string, AttractorDef> = {
  lorenz: {
    label: "Lorenz — two-lobe butterfly, dramatic flips",
    warmup: 600,
    stride: 30,
    start: [0.1, 0.0, 25.0],
    isMap: false,
    step: (v) =>
      euler(
        v,
        [10 * (v[1] - v[0]), v[0] * (28 - v[2]) - v[1], v[0] * v[1] - (8 / 3) * v[2]],
        0.004,
      ),
  },
  thomas: {
    label: "Thomas — slow spirals, smooth and lyrical",
    warmup: 400,
    stride: 20,
    start: [1.1, 1.1, -0.01],
    isMap: false,
    step: (v) =>
      euler(
        v,
        [
          Math.sin(v[1]) - 0.208186 * v[0],
          Math.sin(v[2]) - 0.208186 * v[1],
          Math.sin(v[0]) - 0.208186 * v[2],
        ],
        0.05,
      ),
  },
  rossler: {
    label: "Rössler — long coils with sudden ejections",
    warmup: 600,
    stride: 30,
    start: [0.1, 0.0, 0.0],
    isMap: false,
    step: (v) =>
      euler(v, [-v[1] - v[2], v[0] + 0.2 * v[1], 0.2 + v[2] * (v[0] - 5.7)], 0.02),
  },
  henon: {
    label: "Hénon map — jagged, percussive",
    warmup: 100,
    stride: 1,
    start: [0.1, 0.1, 0],
    isMap: true,
    step: (v) => [1 - 1.4 * v[0] * v[0] + v[1], 0.3 * v[0], 0],
  },
  dejong: {
    label: "De Jong map — scattered, pointillist",
    warmup: 100,
    stride: 1,
    start: [0.1, 0.1, 0],
    isMap: true,
    step: (v) => [
      Math.sin(-2.7 * v[1]) - Math.cos(-0.09 * v[0]),
      Math.sin(-0.86 * v[0]) - Math.cos(-2.2 * v[1]),
      0,
    ],
  },
};

function getDef(name: string): AttractorDef {
  return ATTRACTORS[name] ?? ATTRACTORS["lorenz"]!;
}

/** Seed-jittered initial conditions — sensitive dependence makes every seed a
 * genuinely different melody on the same attractor. */
export function attractorIcs(name: string, seed: number): Vec3 {
  const def = getDef(name);
  const rng = mulberry32(seed | 0);
  return def.start.map((x) => x + (rng() - 0.5) * 0.2) as Vec3;
}

/** Raw x/y orbit points for the dialog's preview canvas. */
export function orbitXY(
  name: string,
  seed: number,
  count: number,
): { pts: [number, number][]; isMap: boolean } {
  const def = getDef(name);
  let v = attractorIcs(name, seed);
  for (let i = 0; i < def.warmup; i++) v = def.step(v);
  const pts: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    v = def.step(v);
    pts.push([v[0], v[1]]);
  }
  return { pts, isMap: def.isMap };
}

function sampleOrbit(name: string, ics: Vec3, count: number): Vec3[] {
  const def = getDef(name);
  let v: Vec3 = [...ics];

  for (let i = 0; i < def.warmup; i++) v = def.step(v);

  const raw: Vec3[] = [];
  let prev = v;
  for (let i = 0; i < count; i++) {
    for (let s = 0; s < def.stride; s++) v = def.step(v);
    const c = def.isMap
      ? Math.hypot(v[0] - prev[0], v[1] - prev[1]) // map: jump distance
      : v[2]; //                                       flow: actual z
    raw.push([v[0], v[1], c]);
    prev = v;
  }

  // Normalize each channel to 0..1 over this orbit
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of raw)
    for (let k = 0; k < 3; k++) {
      if (p[k]! < lo[k]!) lo[k] = p[k]!;
      if (p[k]! > hi[k]!) hi[k] = p[k]!;
    }
  const normed = raw.map(
    (p) =>
      [0, 1, 2].map((k) => {
        const span = hi[k]! - lo[k]!;
        return span > 1e-12 ? (p[k]! - lo[k]!) / span : 0.5;
      }) as Vec3,
  );

  // Replace the gate channel with its percentile rank within this orbit, so
  // "density" sounds the same fraction of steps for every system regardless
  // of how its z-values are distributed. Rests still cluster where the
  // dynamics are quiet.
  const order = normed
    .map((p, i) => [p[2], i] as const)
    .sort((a, b) => a[0] - b[0]);
  const denom = Math.max(1, normed.length - 1);
  order.forEach(([, idx], rank) => {
    normed[idx]![2] = rank / denom;
  });
  return normed;
}

export interface AttractorParams {
  attractor: string;     // key of ATTRACTORS
  beatsPerStep: number;  // 1 = quarters, 0.5 = eighths, 0.25 = sixteenths…
  density: number;       // 10-100, gate threshold on the z-channel
  snapToScale: boolean;
  root: number;          // pitch class 0-11, used when snapping
  scale: string;         // key of SCALES, used when snapping
  octLow: number;        // Ableton convention: C3 = MIDI 60, C(o) = 12 * (o + 2)
  octHigh: number;
  seed: number;
  lengthBeats: number;
  /**
   * Scales the note length. Unlike the other two engines the attractor already
   * varies its gate from the z-channel, so this is a multiplier on that range
   * rather than the length itself. Default 100 leaves the 60%-150% spread as it
   * has always been.
   */
  gatePct?: number;
}

function buildSnapper(params: AttractorParams): (pitch: number) => number {
  if (!params.snapToScale) return (p) => p;
  const intervals = SCALES[params.scale] ?? SCALES["Ionian"] ?? [0, 2, 4, 5, 7, 9, 11];
  const allowed = new Set(intervals.map((i) => (params.root + i) % 12));
  return (pitch) => {
    for (let d = 0; d <= 6; d++) {
      if (allowed.has((((pitch - d) % 12) + 12) % 12)) return pitch - d;
      if (allowed.has((((pitch + d) % 12) + 12) % 12)) return pitch + d;
    }
    return pitch;
  };
}

export function attractorGenerate(params: AttractorParams): GeneratedNote[] {
  const steps = Math.max(1, Math.min(4096, Math.round(params.lengthBeats / params.beatsPerStep)));
  const ics = attractorIcs(params.attractor, params.seed);
  const orbit = sampleOrbit(params.attractor, ics, steps);
  const snap = buildSnapper(params);
  const restThreshold = 1 - params.density / 100;

  const gate = Math.max(10, Math.min(150, params.gatePct ?? 100)) / 100;

  const lo = 12 * (Math.min(params.octLow, params.octHigh) + 2);
  const hi = 12 * (Math.max(params.octLow, params.octHigh) + 2) + 11;

  const notes: GeneratedNote[] = [];
  for (let i = 0; i < steps; i++) {
    const [a, b, c] = orbit[i]!;
    if (c < restThreshold) continue; // the quiet lobe of the attractor → rests

    const pitch = Math.min(127, Math.max(0, snap(Math.round(lo + a * (hi - lo)))));
    const velocity = Math.round(30 + b * 90);
    // Gate length also rides the z-channel: 60%-150% of the grid, scaled by the
    // Gate control.
    const duration = Math.min(
      params.beatsPerStep * gate * (0.6 + 0.9 * c),
      params.lengthBeats - i * params.beatsPerStep,
    );
    notes.push({ pitch, startTime: i * params.beatsPerStep, duration, velocity });
  }
  return notes;
}
