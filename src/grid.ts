// The step grid, shared by the dialog, the host and the tests so there is one
// place where "1/16" means 0.25 beats. Reachable from engines.ts, so no node:*
// and no DOM.

export interface GridOption {
  /** Beats per step. */
  beats: number;
  label: string;
  triplet: boolean;
}

/**
 * Every grid the generators offer, coarsest first.
 *
 * Triplets are limited to those with a whole number of steps per beat. 1/4T
 * would be 2/3 of a beat — 1.5 steps per beat — and both the drum velocity
 * accent and the accent grid's beat markers count steps per beat as an integer,
 * so it would land its "on the beat" marks in the wrong places. Live reporting
 * a quarter-note triplet grid maps to the nearest option instead.
 */
export const GRID_OPTIONS: GridOption[] = [
  { beats: 1, label: "1/4", triplet: false },
  { beats: 1 / 2, label: "1/8", triplet: false },
  { beats: 1 / 3, label: "1/8T", triplet: true },
  { beats: 1 / 4, label: "1/16", triplet: false },
  { beats: 1 / 6, label: "1/16T", triplet: true },
  { beats: 1 / 8, label: "1/32", triplet: false },
];

export const DEFAULT_GRID_BEATS = 1 / 4;

/**
 * The offered grid closest to `beats`, compared on subdivisions per beat so the
 * spacing is even — 1/8T sits between 1/8 and 1/16 by that measure, which is
 * where a musician would put it. Out-of-range input clamps to an end.
 */
export function nearestGrid(beats: number): GridOption {
  const first = GRID_OPTIONS[0] as GridOption;
  if (!(beats > 0) || !Number.isFinite(beats)) return nearestGrid(DEFAULT_GRID_BEATS);

  let best = first;
  let bestDist = Infinity;
  for (const opt of GRID_OPTIONS) {
    const dist = Math.abs(1 / opt.beats - 1 / beats);
    if (dist < bestDist) {
      bestDist = dist;
      best = opt;
    }
  }
  return best;
}

/** "1/16" for a known grid, "0.3 beats" for anything else. */
export function gridLabel(beats: number): string {
  for (const opt of GRID_OPTIONS) {
    if (Math.abs(opt.beats - beats) < 1e-9) return opt.label;
  }
  return `${Math.round(beats * 1000) / 1000} beats`;
}

/**
 * True when `x` is a whole number of `of`s. Used for metrical placement, where
 * "is this step on a beat" has to survive 1/3-beat steps accumulating float
 * error over a bar.
 */
export function isMultipleOf(x: number, of: number): boolean {
  const q = x / of;
  return Math.abs(q - Math.round(q)) < 1e-6;
}
