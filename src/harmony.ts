// Chord and progression layer: roman numerals to pitch-class sets, and a
// progression string to a list of timed harmonic segments.
//
// Ported from the Max/MSP prototype (mchains.js), re-expressed against the
// interval-offset scale representation this project already uses in engine.ts
// rather than the prototype's step patterns. Parse failures are returned as
// message strings for the dialog to display, replacing the prototype's post().
//
// Shared between the extension host and the webview; must stay free of DOM
// and Node dependencies.

export function mod12(n: number): number {
  return ((n % 12) + 12) % 12;
}

export const CHORD_QUALITIES: Record<string, number[]> = {
  major: [0, 4, 7],
  minor: [0, 3, 7],
  diminished: [0, 3, 6],
  augmented: [0, 4, 8],
  major7: [0, 4, 7, 11],
  minor7: [0, 3, 7, 10],
  dominant7: [0, 4, 7, 10],
  dim7: [0, 3, 6, 9],
  "half-dim7": [0, 3, 6, 10],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7],
};

const ROMAN_DEGREES: Record<string, number> = {
  I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7,
};

const ROMAN_SUFFIXES: Record<string, string> = {
  maj7: "major7", M7: "major7",
  m7: "minor7", min7: "minor7", "-7": "minor7",
  dom7: "dominant7",
  m: "minor", min: "minor",
  maj: "major", M: "major",
  dim: "diminished", o: "diminished",
  dim7: "dim7", o7: "dim7",
  m7b5: "half-dim7", "ø": "half-dim7", "ø7": "half-dim7",
  aug: "augmented", "+": "augmented",
  sus2: "sus2", sus4: "sus4",
};

/** Pitch class of a 1-based scale degree, wrapping past the octave. */
export function pcAtDegree(intervals: number[], root: number, degree: number): number {
  const n = intervals.length;
  if (n === 0) return mod12(root);
  const i = (((degree - 1) % n) + n) % n;
  return mod12(root + (intervals[i] ?? 0));
}

/** Stacked thirds built from the key scale itself, so quality follows the mode. */
export function diatonicChordIntervals(
  intervals: number[],
  root: number,
  degree: number,
  withSeventh: boolean,
): number[] {
  const chordRoot = pcAtDegree(intervals, root, degree);
  const out = [
    0,
    mod12(pcAtDegree(intervals, root, degree + 2) - chordRoot),
    mod12(pcAtDegree(intervals, root, degree + 4) - chordRoot),
  ];
  if (withSeventh) out.push(mod12(pcAtDegree(intervals, root, degree + 6) - chordRoot));
  return out;
}

export interface ParsedChord {
  rootPc: number;
  intervals: number[];
}

/**
 * Parse one roman-numeral token against a key. Leading accidentals shift the
 * root; case sets the quality only where there is no diatonic stack to read
 * (an accidental-shifted root has no scale degree of its own).
 * Returns a message string on failure.
 */
export function parseRomanToken(
  token: string,
  keyIntervals: number[],
  keyRoot: number,
  sevenths: boolean,
): ParsedChord | { error: string } {
  let s = String(token);
  let accidental = 0;
  while (s.length && (s[0] === "b" || s[0] === "♭")) {
    accidental--;
    s = s.substring(1);
  }
  while (s.length && (s[0] === "#" || s[0] === "♯")) {
    accidental++;
    s = s.substring(1);
  }

  let numeral = "";
  for (const len of [3, 2, 1]) {
    const cand = s.substring(0, len);
    if (cand && ROMAN_DEGREES[cand.toUpperCase()] !== undefined) {
      numeral = cand;
      s = s.substring(cand.length);
      break;
    }
  }
  if (!numeral) return { error: `Can't read the chord "${token}".` };

  const degree = ROMAN_DEGREES[numeral.toUpperCase()] as number;
  const isUpper = numeral === numeral.toUpperCase();
  const rootPc = mod12(pcAtDegree(keyIntervals, keyRoot, degree) + accidental);

  let intervals: number[] | undefined;
  if (s === "") {
    if (accidental === 0) {
      intervals = diatonicChordIntervals(keyIntervals, keyRoot, degree, sevenths);
    } else if (sevenths) {
      intervals = CHORD_QUALITIES[isUpper ? "major7" : "minor7"];
    } else {
      intervals = CHORD_QUALITIES[isUpper ? "major" : "minor"];
    }
  } else if (s === "7") {
    intervals = CHORD_QUALITIES[isUpper ? "dominant7" : "minor7"];
  } else if (ROMAN_SUFFIXES[s] !== undefined) {
    intervals = CHORD_QUALITIES[ROMAN_SUFFIXES[s] as string];
  } else {
    return { error: `Unknown chord suffix "${s}" in "${token}".` };
  }

  return { rootPc, intervals: intervals ?? [0, 4, 7] };
}

export interface Segment {
  /** Display label; empty for the implicit whole-clip segment. */
  token: string;
  startBeat: number;
  endBeat: number;
  /** Pitches the melody may use here: the key scale widened by the chord's own tones. */
  scalePcs: Set<number>;
  /** The chord's own tones, favoured by chordWeight and required by chordTonesOnly. */
  chordPcs: Set<number>;
}

export interface ProgressionOptions {
  sevenths?: boolean;
}

/** The single segment used when no progression is set: the plain key scale. */
export function wholeClipSegment(
  keyIntervals: number[],
  keyRoot: number,
  lengthBeats: number,
): Segment {
  const scalePcs = new Set(keyIntervals.map((iv) => mod12(keyRoot + iv)));
  // Degrees 1/3/5/7 of the key are the tonic chord — what chordWeight leans on
  // when the user has not named a progression.
  const chordPcs = new Set(
    [1, 3, 5, 7].map((d) => pcAtDegree(keyIntervals, keyRoot, d)),
  );
  return { token: "", startBeat: 0, endBeat: lengthBeats, scalePcs, chordPcs };
}

/**
 * Parse a progression string into timed segments covering [0, lengthBeats).
 *
 * Tokens are roman numerals, optionally suffixed with `:bars` — `ii7 V7 Imaj7`
 * or `Imaj7:2 V7:1 vi:1`. Bar counts are relative weights scaled to fill the
 * clip exactly, so a progression never leaves a gap or overruns the loop: four
 * unweighted chords in a 4-bar clip take a bar each, and three take 1⅓ bars.
 *
 * Returns a message string on failure; an empty string yields no segments so
 * the caller can fall back to wholeClipSegment.
 */
export function parseProgression(
  text: string,
  keyIntervals: number[],
  keyRoot: number,
  lengthBeats: number,
  options: ProgressionOptions = {},
): { segments: Segment[] } | { error: string } {
  const sevenths = options.sevenths ?? false;

  const tokens = String(text).trim().split(/[\s,|]+/).filter(Boolean);
  if (!tokens.length) return { segments: [] };
  if (!(lengthBeats > 0)) return { error: "Clip has no length." };

  const keyPcs = new Set(keyIntervals.map((iv) => mod12(keyRoot + iv)));

  const parsed: { token: string; bars: number; chordPcs: Set<number> }[] = [];
  for (const raw of tokens) {
    const colon = raw.lastIndexOf(":");
    let token = raw;
    let bars = 1;
    if (colon > 0) {
      const barsText = raw.substring(colon + 1);
      const value = Number(barsText);
      if (!Number.isFinite(value) || value <= 0) {
        return { error: `Bad bar count "${barsText}" in "${raw}".` };
      }
      bars = value;
      token = raw.substring(0, colon);
    }
    const chord = parseRomanToken(token, keyIntervals, keyRoot, sevenths);
    if ("error" in chord) return { error: chord.error };
    parsed.push({
      token,
      bars,
      chordPcs: new Set(chord.intervals.map((iv) => mod12(chord.rootPc + iv))),
    });
  }

  let totalBars = 0;
  for (const item of parsed) totalBars += item.bars;
  // Bar counts are ratios, not absolute lengths: rescaling to lengthBeats is
  // what guarantees the progression fills the loop exactly whatever the meter.
  const beatsPerBarUnit = lengthBeats / totalBars;

  const segments: Segment[] = [];
  let cursor = 0;
  parsed.forEach((item, i) => {
    const endBeat = i === parsed.length - 1 ? lengthBeats : cursor + item.bars * beatsPerBarUnit;
    const scalePcs = new Set(keyPcs);
    for (const pc of item.chordPcs) scalePcs.add(pc);
    segments.push({
      token: item.token,
      startBeat: cursor,
      endBeat,
      scalePcs,
      chordPcs: item.chordPcs,
    });
    cursor = endBeat;
  });

  return { segments };
}

/** The segment covering a beat; the last segment absorbs anything at or past the end. */
export function segmentAtBeat(segments: Segment[], beat: number): Segment {
  for (const seg of segments) {
    if (beat < seg.endBeat) return seg;
  }
  return segments[segments.length - 1] as Segment;
}

export interface Anchor {
  beat: number;
  pc: number;
}

const ANCHOR_NOTE_NAMES: Record<string, number> = {
  c: 0, "c#": 1, db: 1, d: 2, "d#": 3, eb: 3, e: 4, f: 5,
  "f#": 6, gb: 6, g: 7, "g#": 8, ab: 8, a: 9, "a#": 10, bb: 10, b: 11,
};

/**
 * Parse an anchor string: `1:C 3:G` pins a pitch class at the start of a bar.
 * Bars are 1-based to match Live's ruler. Returns a message string on failure.
 */
export function parseAnchors(
  text: string,
  lengthBeats: number,
  beatsPerBar = 4,
): { anchors: Anchor[] } | { error: string } {
  const tokens = String(text).trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) return { anchors: [] };

  const anchors: Anchor[] = [];
  for (const raw of tokens) {
    const colon = raw.indexOf(":");
    if (colon <= 0 || colon === raw.length - 1) {
      return { error: `Anchors look like "1:C" — can't read "${raw}".` };
    }
    const bar = Number(raw.substring(0, colon));
    if (!Number.isFinite(bar) || bar < 1) {
      return { error: `Bad bar "${raw.substring(0, colon)}" in "${raw}"; bars start at 1.` };
    }
    const noteText = raw.substring(colon + 1).toLowerCase();
    const pc = ANCHOR_NOTE_NAMES[noteText];
    if (pc === undefined) return { error: `Unknown note "${raw.substring(colon + 1)}" in "${raw}".` };

    const beat = (bar - 1) * beatsPerBar;
    if (beat >= lengthBeats) {
      return { error: `Anchor "${raw}" is past the end of the clip.` };
    }
    anchors.push({ beat, pc });
  }
  anchors.sort((a, b) => a.beat - b.beat);
  return { anchors };
}
