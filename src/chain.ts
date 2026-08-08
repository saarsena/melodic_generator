// Alphabet-agnostic constrained non-homogeneous Markov machinery.
// The alphabet's meaning is opaque here: callers work in alphabet *indices*
// and supply the semantics through allowed() and weight().
//
// Ported from the Max/MSP prototype (mchain_core.js) with three changes:
// randomness is injected rather than taken from Math.random (the extension's
// seeds must stay reproducible), the alphabet is passed as a size, and an
// unsatisfiable model returns null for the caller to report.
//
// Shared between the extension host and the webview; must stay free of DOM
// and Node dependencies.

export interface ChainModel {
  /** Entry distribution over alphabet indices, normalized. */
  P0: Float64Array;
  /** MT[p][a] is the normalized row of transitions from index a at position p. */
  MT: Float64Array[][];
}

/** Array of alphabet indices permitted at position p; must be non-empty. */
export type AllowedFn = (p: number) => number[];

/**
 * Unnormalized weight of moving from index a to index b at position p.
 * `a === null` is the entry draw at position 0 with no predecessor, used for
 * P0 and for the cyclic wrap matrix.
 */
export type WeightFn = (a: number | null, b: number, p: number) => number;

/**
 * Build {P0, MT} for a cyclic constrained chain of length totalSteps over an
 * alphabet of `n` symbols. Returns null when no constraint-satisfying path
 * exists; the caller reports the rejection.
 */
export function buildModel(
  n: number,
  totalSteps: number,
  allowed: AllowedFn,
  weight: WeightFn,
): ChainModel | null {
  const L = totalSteps;
  if (n < 1 || L < 1) return null;
  const MT: Float64Array[][] = new Array(L);
  const P0 = new Float64Array(n);

  if (L === 1) {
    const allowed0 = allowed(0);
    let z0sum = 0;
    for (const a of allowed0) z0sum += weight(null, a, 0);
    if (!(z0sum > 0)) return null;
    for (const a of allowed0) P0[a] = weight(null, a, 0) / z0sum;
    const rows0: Float64Array[] = new Array(n);
    for (let a = 0; a < n; a++) {
      const row = new Float64Array(n);
      let s = 0;
      for (const b of allowed0) {
        const z = weight(a, b, 0);
        row[b] = z;
        s += z;
      }
      if (s > 0) for (const b of allowed0) row[b] = (row[b] as number) / s;
      rows0[a] = row;
    }
    MT[0] = rows0;
    return { P0, MT };
  }

  // Right-to-left renormalization: alphaNext[a] is the total probability mass
  // of all constraint-satisfying continuations from index a at position p-1.
  // This is what makes a constraint at a late position reshape the whole walk
  // leading up to it, instead of the walk painting itself into a corner.
  let alphaNext = new Float64Array(n);
  for (let p = L - 1; p >= 1; p--) {
    const allowedP = allowed(p);
    const rows: Float64Array[] = new Array(n);
    const alphaCur = new Float64Array(n);
    for (let a = 0; a < n; a++) {
      const row = new Float64Array(n);
      let s = 0;
      for (const b of allowedP) {
        const z = p === L - 1 ? weight(a, b, p) : (alphaNext[b] as number) * weight(a, b, p);
        row[b] = z;
        s += z;
      }
      if (s > 0) for (const b of allowedP) row[b] = (row[b] as number) / s;
      alphaCur[a] = s;
      rows[a] = row;
    }
    MT[p] = rows;
    alphaNext = alphaCur;
  }

  const allowed0 = allowed(0);
  let alpha0 = 0;
  for (const a of allowed0) alpha0 += (alphaNext[a] as number) * weight(null, a, 0);
  if (!(alpha0 > 0)) return null;
  for (const a of allowed0) {
    P0[a] = ((alphaNext[a] as number) * weight(null, a, 0)) / alpha0;
  }

  // Wrap matrix for cycle re-entry: transitions from the index at position
  // L-1 back into allowed(0), weighted by each entry's continuation mass.
  // The `s > 0` guard matters here and is absent in the Max original: a
  // predecessor with no weight into any entry state would otherwise fill its
  // row with NaN, which drawFrom cannot distinguish from a real distribution.
  const rowsWrap: Float64Array[] = new Array(n);
  for (let a = 0; a < n; a++) {
    const row = new Float64Array(n);
    let s = 0;
    for (const b of allowed0) {
      const z = (alphaNext[b] as number) * weight(a, b, 0);
      row[b] = z;
      s += z;
    }
    if (s > 0) for (const b of allowed0) row[b] = (row[b] as number) / s;
    rowsWrap[a] = row;
  }
  MT[0] = rowsWrap;

  return { P0, MT };
}

/**
 * Weighted sample from an unnormalized row; returns the drawn index, or -1 if
 * the row has no mass.
 */
export function drawFrom(row: ArrayLike<number>, rng: () => number): number {
  let total = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i] as number;
    if (v > 0) total += v;
  }
  if (!(total > 0)) return -1;
  const r = rng() * total;
  let acc = 0;
  let last = -1;
  for (let i = 0; i < row.length; i++) {
    const v = row[i] as number;
    if (!(v > 0)) continue;
    last = i;
    acc += v;
    if (r <= acc) return i;
  }
  return last;
}

/**
 * Roll against `chance` (0-100). On a hit, return a uniform random pick from
 * the most recent `lookback` entries of history — random-within-window rather
 * than always the newest, so repeats form short motifs instead of stutters.
 * On a miss, or with an empty history, return null: the caller does a fresh
 * draw.
 */
export function dejaVu<T>(
  history: readonly T[],
  chance: number,
  lookback: number,
  rng: () => number,
): T | null {
  if (!history.length || !(chance > 0)) return null;
  if (rng() * 100 >= chance) return null;
  const win = history.slice(-Math.max(1, lookback));
  return win[Math.floor(rng() * win.length)] ?? null;
}
